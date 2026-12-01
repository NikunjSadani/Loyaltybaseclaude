/**
 * "Copy scheme" — POST /v1/schemes/:id/copy (SchemeAdminService.copy + scheme-copy.helper).
 *
 * Covers: copy fidelity (deep config comparison with FRESH field ids, every reference
 * remapped, editing the copy leaves the source untouched), excluded data (no roster /
 * enrollments / submissions / broadcasts / history), DRAFT status + name de-duplication,
 * date adjustment with notes, invalid parts left out with notes, one transaction + an audit
 * row naming the source, tenant scoping (another tenant → 404; writes pinned to the caller's
 * tenant), and the access matrix through the REAL RolesGuard + PermissionGuard.
 * Dates are computed relative to `new Date()`. Prisma is fully mocked.
 *
 * Run: npx jest src/schemes/scheme-copy.spec.ts
 */
import { ExecutionContext, ForbiddenException, NotFoundException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { SchemeAdminService } from './scheme-admin.service';
import { SchemeAdminController } from './scheme-admin.controller';
import { PrismaService } from '../prisma/prisma.service';
import { Msg91Service } from '../notifications/msg91.service';
import { JwtPayload } from '../common/decorators/current-user.decorator';
import { ROLES_KEY } from '../common/decorators/roles.decorator';
import { PERMISSION_KEY } from '../common/decorators/require-permission.decorator';
import { RolesGuard } from '../common/guards/roles.guard';
import { PermissionGuard } from '../common/guards/permission.guard';
import { TenantService } from '../tenant/tenant.service';
import { GifsyRoleService } from '../common/rbac/gifsy-role.service';
import { validateFormSchema } from './enrollment-form.helper';
import {
  cloneFormSchemaWithFreshIds,
  dedupeCopyName,
  planCopyDates,
  remapWhatsappConfirm,
} from './scheme-copy.helper';
import { istDateKey } from '../common/ist-date';

const DAY = 24 * 60 * 60 * 1000;
const dayKey = (d: Date) => d.toISOString().slice(0, 10);
/** UTC midnight of the IST day `offsetDays` from today — the instant the date inputs store. */
const istDay = (offsetDays: number) =>
  new Date(new Date(`${istDateKey(new Date())}T00:00:00.000Z`).getTime() + offsetDays * DAY);

// ── A richly-configured source scheme ────────────────────────────────────────

const SOURCE_FORM = {
  captureGpsOnSubmit: true,
  requireOtp: false,
  fields: [
    { id: 'sec', type: 'SECTION', label: 'Shop', required: false, order: 0 },
    { id: 'shop', type: 'TEXT', label: 'Shop name', required: true, order: 1, prefillKey: 'Shop', locked: true, placeholder: 'Name', helpText: 'As on board' },
    { id: 'owner', type: 'TEXT', label: 'Owner', required: false, order: 2, outletField: 'ownerName' },
    { id: 'kind', type: 'DROPDOWN', label: 'Kind', required: true, order: 3, options: ['Kirana', 'Chemist'] },
    { id: 'tier', type: 'LOOKUP', label: 'Tier', required: false, order: 4, lookupSourceFieldId: 'kind', lookupMap: { Kirana: 'A', Chemist: 'B' } },
    { id: 'lic', type: 'TEXT', label: 'Licence no', required: false, order: 5, visibleWhen: { fieldId: 'kind', op: 'eq', value: 'Chemist' }, requiredWhen: { fieldId: 'kind', op: 'eq', value: 'Chemist' } },
    { id: 'qty', type: 'NUMBER', label: 'Qty', required: true, order: 6 },
    { id: 'rate', type: 'NUMBER', label: 'Rate', required: true, order: 7 },
    { id: 'total', type: 'CALCULATED', label: 'Total', required: false, order: 8, formula: '{qty} * {rate} + 0' },
    { id: 'brands', type: 'MULTI_SELECT', label: 'Brands', required: false, order: 9, options: ['X', 'Y', 'Z'] },
    { id: 'mob', type: 'PHONE_OTP', label: 'Mobile', required: true, order: 10, otpRequired: true },
    { id: 'pic', type: 'CAMERA', label: 'Shop photo', required: true, order: 11, noGallery: true, geotag: true },
    { id: 'gps', type: 'GPS_POINT', label: 'Location', required: true, order: 12, captureTrigger: 'ON_SUBMIT', gpsMaxAccuracy: 50 },
  ],
};

const SOURCE_WHATSAPP = {
  enabled: true,
  templateName: 'scheme_thanks',
  recipient: { source: 'FORM_FIELD', formFieldId: 'mob' },
  variables: [{ token: 'OWNER_NAME' }, { token: 'FORM_FIELD', formFieldId: 'shop' }, { token: 'SCHEME_NAME' }],
};

const SOURCE_AUDIENCE = {
  mode: 'FILTER',
  selfEnrollAllowed: true,
  frozen: false,
  allowEnrollerEdit: true,
  filter: { zones: ['North'], states: ['UP'], kycApprovedOnly: true },
};

function makeSource(over: Record<string, unknown> = {}) {
  return {
    id: 'src1',
    clientId: 't1',
    code: 'DIWALI_AUDIT_X',
    name: 'Diwali Audit',
    description: 'Collect shop photos',
    schemeType: 'PURCHASE_INCENTIVE',
    status: 'ACTIVE',
    startDate: istDay(-10),
    endDate: istDay(20),
    holdingPeriodDays: 30,
    rewardType: 'POINTS',
    budgetPaise: null,
    spentPaise: 0,
    termsAndConditions: null,
    isStackable: false,
    priority: 0,
    imageUrl: 'https://cdn.example/banner.png',
    metadata: { whatsappConfirm: SOURCE_WHATSAPP, theme: 'gold' },
    audienceConfig: SOURCE_AUDIENCE,
    createdByUserId: 'someone',
    deletedAt: null,
    enrollmentForm: { id: 'form1', schemeId: 'src1', campaignType: 'MIXED', formSchema: SOURCE_FORM, version: 4 },
    _count: { roster: 120, enrollments: 80, submissions: 95, broadcasts: 2, eligibility: 0, formVersions: 4 },
    ...over,
  };
}

// ── Prisma mock (the tx client is the same mock) ─────────────────────────────

const mockPrisma = {
  scheme: { findFirst: jest.fn(), findMany: jest.fn(), create: jest.fn(), update: jest.fn() },
  schemeEnrollmentForm: { findUnique: jest.fn(), create: jest.fn(), upsert: jest.fn() },
  schemeEnrollmentFormVersion: { create: jest.fn() },
  schemeOutlet: { createMany: jest.fn(), upsert: jest.fn(), findMany: jest.fn() },
  schemeEnrollment: { create: jest.fn(), createMany: jest.fn() },
  schemeSubmission: { create: jest.fn(), createMany: jest.fn() },
  schemeBroadcast: { create: jest.fn() },
  pointExpiryConfig: { count: jest.fn() },
  auditLog: { create: jest.fn() },
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  $transaction: jest.fn((arg: any) => (Array.isArray(arg) ? Promise.all(arg) : arg(mockPrisma))),
};

const ADMIN: JwtPayload = { sub: 'op1', role: 'GIFSY_ADMIN', clientId: 't1', phone: '9', name: 'Op', assumed: true };

function service() {
  return new SchemeAdminService(mockPrisma as unknown as PrismaService, {} as Msg91Service);
}

beforeEach(() => {
  jest.clearAllMocks();
  mockPrisma.scheme.findFirst.mockResolvedValue(makeSource());
  mockPrisma.scheme.findMany.mockResolvedValue([]);
  mockPrisma.scheme.create.mockImplementation(({ data }) => Promise.resolve({ id: 'copy1', ...data }));
  mockPrisma.pointExpiryConfig.count.mockResolvedValue(0);
});

/** Run a copy and return everything it wrote. */
async function runCopy(user: JwtPayload = ADMIN) {
  const res = await service().copy(user, 'src1');
  const schemeData = mockPrisma.scheme.create.mock.calls[0]?.[0]?.data;
  const formData = mockPrisma.schemeEnrollmentForm.create.mock.calls[0]?.[0]?.data;
  const versionData = mockPrisma.schemeEnrollmentFormVersion.create.mock.calls[0]?.[0]?.data;
  const auditData = mockPrisma.auditLog.create.mock.calls[0]?.[0]?.data;
  return { res, schemeData, formData, versionData, auditData };
}

/** Map every field id back through the inverse of the copy's id map. */
function unmapIds(form: typeof SOURCE_FORM, idMap: Map<string, string>) {
  const back = new Map([...idMap].map(([o, n]) => [n, o]));
  const r = (id: unknown) => (typeof id === 'string' && back.has(id) ? back.get(id) : id);
  const clone = JSON.parse(JSON.stringify(form));
  for (const f of clone.fields) {
    f.id = r(f.id);
    if (f.visibleWhen) f.visibleWhen.fieldId = r(f.visibleWhen.fieldId);
    if (f.requiredWhen) f.requiredWhen.fieldId = r(f.requiredWhen.fieldId);
    if (f.lookupSourceFieldId) f.lookupSourceFieldId = r(f.lookupSourceFieldId);
    if (f.formula) f.formula = f.formula.replace(/\{([^}]+)\}/g, (_: string, x: string) => `{${r(x)}}`);
  }
  return clone;
}

// ─────────────────────────────────────────────────────────────────────────────

describe('Copy scheme — fidelity', () => {
  it('copies every setup field; the form is identical except for FRESH, fully-remapped field ids', async () => {
    const sourceSnapshot = JSON.parse(JSON.stringify(makeSource()));
    const { schemeData, formData, versionData } = await runCopy();

    expect(schemeData.description).toBe('Collect shop photos');
    expect(schemeData.imageUrl).toBe('https://cdn.example/banner.png');
    expect(schemeData.startDate.toISOString()).toBe(sourceSnapshot.startDate);
    expect(schemeData.endDate.toISOString()).toBe(sourceSnapshot.endDate);
    expect(schemeData.metadata.theme).toBe('gold');
    expect(schemeData.audienceConfig).toEqual(SOURCE_AUDIENCE);
    expect(formData.campaignType).toBe('MIXED');
    expect(formData.version).toBe(1);
    expect(versionData).toEqual({ schemeId: 'copy1', version: 1, campaignType: 'MIXED', formSchema: formData.formSchema });

    const copiedForm = formData.formSchema as typeof SOURCE_FORM;
    const srcIds = SOURCE_FORM.fields.map((f) => f.id);
    const newIds = copiedForm.fields.map((f) => f.id);
    // Fresh ids: none shared with the source, all unique.
    expect(newIds.filter((id) => srcIds.includes(id))).toEqual([]);
    expect(new Set(newIds).size).toBe(newIds.length);
    // Deep comparison: mapping the ids back yields the source form EXACTLY.
    const idMap = new Map(srcIds.map((id, i) => [id, newIds[i]]));
    expect(unmapIds(copiedForm, idMap)).toEqual(SOURCE_FORM);
    // Every reference points at a copied field (never a source id), and the copy is valid.
    const byOld = (id: string) => idMap.get(id);
    const lic = copiedForm.fields[5] as { visibleWhen: { fieldId: string }; requiredWhen: { fieldId: string } };
    expect(lic.visibleWhen.fieldId).toBe(byOld('kind'));
    expect(lic.requiredWhen.fieldId).toBe(byOld('kind'));
    expect((copiedForm.fields[4] as { lookupSourceFieldId: string }).lookupSourceFieldId).toBe(byOld('kind'));
    expect((copiedForm.fields[8] as { formula: string }).formula).toBe(`{${byOld('qty')}} * {${byOld('rate')}} + 0`);
    expect(validateFormSchema(copiedForm)).toEqual([]);

    // WhatsApp confirmation copied (still enabled) with its FORM_FIELD refs remapped.
    expect(schemeData.metadata.whatsappConfirm).toEqual({
      enabled: true,
      templateName: 'scheme_thanks',
      recipient: { source: 'FORM_FIELD', formFieldId: byOld('mob') },
      variables: [{ token: 'OWNER_NAME' }, { token: 'FORM_FIELD', formFieldId: byOld('shop') }, { token: 'SCHEME_NAME' }],
    });

    // The source object was never mutated.
    expect(JSON.parse(JSON.stringify(makeSource()))).toEqual(sourceSnapshot);
  });

  it("editing the copy's form never touches the source form or its rows", async () => {
    const { formData } = await runCopy();
    const sourceBefore = JSON.stringify(SOURCE_FORM);
    // Mutate the copied schema in place (as an edit would) — the source is a separate object.
    (formData.formSchema as typeof SOURCE_FORM).fields[1].label = 'EDITED';
    (formData.formSchema as typeof SOURCE_FORM).fields.pop();
    expect(JSON.stringify(SOURCE_FORM)).toBe(sourceBefore);

    // A real form save on the COPY addresses only the copy's rows.
    jest.clearAllMocks();
    mockPrisma.scheme.findFirst.mockResolvedValue({ id: 'copy1', clientId: 't1', deletedAt: null });
    mockPrisma.schemeEnrollmentForm.findUnique.mockResolvedValue({ version: 1 });
    await service().upsertEnrollmentForm(ADMIN, 'copy1', { campaignType: 'MIXED', formSchema: formData.formSchema });
    const touched = [
      mockPrisma.schemeEnrollmentForm.upsert.mock.calls[0][0].where.schemeId,
      mockPrisma.schemeEnrollmentFormVersion.create.mock.calls[0][0].data.schemeId,
    ];
    expect(touched).toEqual(['copy1', 'copy1']);
    expect(JSON.stringify(SOURCE_FORM)).toBe(sourceBefore);
  });

  it('cloneFormSchemaWithFreshIds leaves values that look like ids (options, lookup keys, prefill keys) alone', () => {
    const { formSchema, idMap } = cloneFormSchemaWithFreshIds({
      captureGpsOnSubmit: false,
      requireOtp: false,
      fields: [
        { id: 'kind', type: 'DROPDOWN', label: 'K', required: true, order: 0, options: ['kind', 'qty'] },
        { id: 'qty', type: 'LOOKUP', label: 'L', required: false, order: 1, lookupSourceFieldId: 'kind', lookupMap: { kind: 'qty' }, prefillKey: 'kind' },
      ],
    });
    const f = formSchema.fields as Array<Record<string, unknown>>;
    expect(f[0].options).toEqual(['kind', 'qty']);
    expect(f[1].lookupMap).toEqual({ kind: 'qty' });
    expect(f[1].prefillKey).toBe('kind');
    expect(f[1].lookupSourceFieldId).toBe(idMap.get('kind'));
  });
});

describe('Copy scheme — excluded data', () => {
  it('writes NO roster, enrollment, submission, broadcast or extra form-version rows', async () => {
    const { res } = await runCopy();
    expect(mockPrisma.schemeOutlet.createMany).not.toHaveBeenCalled();
    expect(mockPrisma.schemeOutlet.upsert).not.toHaveBeenCalled();
    expect(mockPrisma.schemeEnrollment.create).not.toHaveBeenCalled();
    expect(mockPrisma.schemeEnrollment.createMany).not.toHaveBeenCalled();
    expect(mockPrisma.schemeSubmission.create).not.toHaveBeenCalled();
    expect(mockPrisma.schemeSubmission.createMany).not.toHaveBeenCalled();
    expect(mockPrisma.schemeBroadcast.create).not.toHaveBeenCalled();
    expect(mockPrisma.schemeEnrollmentFormVersion.create).toHaveBeenCalledTimes(1);

    const msgs = res.notes.map((n) => n.message);
    expect(msgs.some((m) => /^Outlet roster not copied/.test(m) && /120 roster outlets/.test(m))).toBe(true);
    expect(msgs.some((m) => /80 enrollments, 95 submissions with their photos and files, 2 broadcasts/.test(m))).toBe(true);
    expect(msgs.some((m) => /Form version history not copied.*version 4/.test(m))).toBe(true);
  });

  it('roster guidance follows the audience type (EXCEL / frozen FILTER / live FILTER / none)', async () => {
    const cases: Array<[unknown, RegExp]> = [
      [{ mode: 'EXCEL', selfEnrollAllowed: false, frozen: false }, /upload a roster for this scheme/],
      [{ ...SOURCE_AUDIENCE, frozen: true }, /save the audience to take a fresh outlet list/],
      [SOURCE_AUDIENCE, /picks matching outlets when they enroll/],
      [null, /set the audience and roster/],
    ];
    for (const [audienceConfig, re] of cases) {
      jest.clearAllMocks();
      mockPrisma.scheme.findFirst.mockResolvedValue(makeSource({ audienceConfig }));
      mockPrisma.scheme.findMany.mockResolvedValue([]);
      mockPrisma.scheme.create.mockImplementation(({ data }) => Promise.resolve({ id: 'copy1', ...data }));
      mockPrisma.pointExpiryConfig.count.mockResolvedValue(0);
      const { res } = await runCopy();
      expect(res.notes.find((n) => n.message.startsWith('Outlet roster not copied'))?.message).toMatch(re);
    }
  });

  it('does not report collected data or history when the source has none', async () => {
    mockPrisma.scheme.findFirst.mockResolvedValue(
      makeSource({
        _count: { roster: 0, enrollments: 0, submissions: 0, broadcasts: 0, eligibility: 0, formVersions: 1 },
        enrollmentForm: { ...makeSource().enrollmentForm, version: 1 },
      }),
    );
    const { res } = await runCopy();
    expect(res.notes.map((n) => n.message)).toEqual([
      'Outlet roster not copied — the audience filter was copied and picks matching outlets when they enroll, so no upload is needed.',
    ]);
  });

  it('legacy reward-era settings are not copied and are called out', async () => {
    mockPrisma.scheme.findFirst.mockResolvedValue(makeSource({ budgetPaise: 50000, termsAndConditions: 'T&C', priority: 3 }));
    const { schemeData, res } = await runCopy();
    expect(schemeData.budgetPaise).toBeUndefined();
    expect(schemeData.termsAndConditions).toBeUndefined();
    expect(schemeData.priority).toBeUndefined();
    expect(res.notes.some((n) => /Legacy reward settings not copied/.test(n.message))).toBe(true);
  });
});

describe('Copy scheme — draft status + name', () => {
  it('is ALWAYS a DRAFT (source ACTIVE), with inert reward columns, a fresh code and the caller as creator', async () => {
    const { schemeData, res } = await runCopy();
    expect(schemeData.status).toBe('DRAFT');
    expect(schemeData.schemeType).toBe('PURCHASE_INCENTIVE');
    expect(schemeData.rewardType).toBe('POINTS');
    expect(schemeData.createdByUserId).toBe('op1');
    expect(schemeData.code).not.toBe('DIWALI_AUDIT_X');
    expect(schemeData.code).toMatch(/^COPY_OF_DIWALI_AUDIT_[A-Z0-9]+$/);
    expect(res.scheme.status).toBe('DRAFT');
  });

  it('names the copy "Copy of <name>", then "(2)", "(3)"… against live tenant names', async () => {
    let r = await runCopy();
    expect(r.schemeData.name).toBe('Copy of Diwali Audit');
    const q = mockPrisma.scheme.findMany.mock.calls[0][0].where;
    expect(q).toEqual({ clientId: 't1', deletedAt: null, name: { startsWith: 'Copy of Diwali Audit', mode: 'insensitive' } });

    jest.clearAllMocks();
    mockPrisma.scheme.findFirst.mockResolvedValue(makeSource());
    mockPrisma.scheme.create.mockImplementation(({ data }) => Promise.resolve({ id: 'copy2', ...data }));
    mockPrisma.pointExpiryConfig.count.mockResolvedValue(0);
    mockPrisma.scheme.findMany.mockResolvedValue([{ name: 'copy of diwali audit' }, { name: 'Copy of Diwali Audit (2)' }]);
    r = await runCopy();
    expect(r.schemeData.name).toBe('Copy of Diwali Audit (3)');
  });

  it('dedupeCopyName fills the first free number', () => {
    expect(dedupeCopyName(' X ', [])).toBe('Copy of X');
    expect(dedupeCopyName('X', ['Copy of X', 'Copy of X (3)'])).toBe('Copy of X (2)');
  });
});

describe('Copy scheme — dates', () => {
  it('keeps dates that are still valid (incl. a start already in the past)', () => {
    const s = istDay(-5);
    const e = istDay(5);
    const p = planCopyDates(s, e);
    expect(p).toEqual({ startDate: s, endDate: e });
  });

  it('keeps an end date of TODAY (the window has not ended yet)', () => {
    const p = planCopyDates(istDay(-3), istDay(0));
    expect(p.note).toBeUndefined();
  });

  it('moves an ENDED window to start today with the same length, with a note', async () => {
    mockPrisma.scheme.findFirst.mockResolvedValue(makeSource({ startDate: istDay(-40), endDate: istDay(-10) }));
    const { schemeData, res } = await runCopy();
    expect(dayKey(schemeData.startDate)).toBe(dayKey(istDay(0)));
    expect(dayKey(schemeData.endDate)).toBe(dayKey(istDay(30)));
    const note = res.notes.find((n) => n.kind === 'ADJUSTED' && /Dates changed/.test(n.message));
    expect(note?.message).toContain(`${dayKey(istDay(-40))} → ${dayKey(istDay(-10))}`);
    expect(note?.message).toContain(`${dayKey(istDay(0))} → ${dayKey(istDay(30))}`);
    expect(note?.message).toMatch(/already ended/);
  });

  it('repairs an end-not-after-start window (create would refuse it), with a note', () => {
    const p = planCopyDates(istDay(3), istDay(3));
    expect(p.endDate.getTime()).toBeGreaterThan(p.startDate.getTime());
    expect(dayKey(p.startDate)).toBe(dayKey(istDay(3)));
    expect(dayKey(p.endDate)).toBe(dayKey(istDay(33)));
    expect(p.note?.message).toMatch(/not after its start date/);
  });
});

describe('Copy scheme — parts create would refuse are left out, loudly', () => {
  it('an invalid stored form is not copied (note), and an enabled WhatsApp config that needs it is switched off', async () => {
    const badForm = { ...SOURCE_FORM, fields: [{ id: 'mob', type: 'NOPE', label: '', required: true, order: 0 }] };
    mockPrisma.scheme.findFirst.mockResolvedValue(
      makeSource({ enrollmentForm: { ...makeSource().enrollmentForm, formSchema: badForm } }),
    );
    const { schemeData, formData, res } = await runCopy();
    expect(formData).toBeUndefined();
    expect(mockPrisma.schemeEnrollmentFormVersion.create).not.toHaveBeenCalled();
    expect(res.notes.some((n) => /^Enrollment form not copied/.test(n.message))).toBe(true);
    const wa = schemeData.metadata.whatsappConfirm;
    expect(wa.enabled).toBe(false);
    expect(wa.recipient).toEqual({ source: 'FORM_FIELD' });
    expect(res.notes.some((n) => n.kind === 'ADJUSTED' && /switched OFF/.test(n.message))).toBe(true);
  });

  it('an invalid stored WhatsApp config is not copied (note)', async () => {
    mockPrisma.scheme.findFirst.mockResolvedValue(
      makeSource({ metadata: { whatsappConfirm: { enabled: true, templateName: '', recipient: { source: 'PARTNER_PHONE' }, variables: [] } } }),
    );
    const { schemeData, res } = await runCopy();
    expect(schemeData.metadata).toBeUndefined();
    expect(res.notes.some((n) => /^WhatsApp confirmation not copied/.test(n.message))).toBe(true);
  });

  it('an audience setAudience would refuse (garbage / filter that does not narrow) is not copied (note)', async () => {
    for (const bad of [{}, { mode: 'FILTER', selfEnrollAllowed: true, frozen: true, filter: { kycApprovedOnly: false } }, { ...SOURCE_AUDIENCE, rogue: 1 }]) {
      jest.clearAllMocks();
      mockPrisma.scheme.findFirst.mockResolvedValue(makeSource({ audienceConfig: bad }));
      mockPrisma.scheme.findMany.mockResolvedValue([]);
      mockPrisma.scheme.create.mockImplementation(({ data }) => Promise.resolve({ id: 'copy1', ...data }));
      mockPrisma.pointExpiryConfig.count.mockResolvedValue(0);
      const { schemeData, res } = await runCopy();
      expect(schemeData.audienceConfig).toBeUndefined();
      expect(res.notes.some((n) => /^Audience not copied/.test(n.message))).toBe(true);
    }
  });

  it('remapWhatsappConfirm reports references it cannot map', () => {
    const { config, dangling } = remapWhatsappConfirm(SOURCE_WHATSAPP, new Map([['mob', 'fNEW']]));
    expect(dangling).toEqual(['shop']);
    expect((config.recipient as { formFieldId: string }).formFieldId).toBe('fNEW');
  });
});

describe('Copy scheme — transaction + audit', () => {
  it('writes scheme + form + version + audit row inside ONE transaction; the audit row names the source', async () => {
    const { auditData, res } = await runCopy();
    expect(mockPrisma.$transaction).toHaveBeenCalledTimes(1);
    expect(auditData).toMatchObject({
      actorId: 'op1',
      action: 'CREATE',
      entityType: 'SCHEME',
      entityId: 'copy1',
      metadata: {
        event: 'SCHEME_COPY',
        clientId: 't1',
        gifsyAssumed: true,
        copiedFromSchemeId: 'src1',
        copiedFromSchemeName: 'Diwali Audit',
        copiedFromSchemeCode: 'DIWALI_AUDIT_X',
      },
    });
    expect(auditData.metadata.notes).toEqual(res.notes.map((n) => n.message));
    expect(res.sourceSchemeId).toBe('src1');
  });

  it('a failure mid-transaction propagates (nothing partial is reported as success)', async () => {
    mockPrisma.auditLog.create.mockRejectedValueOnce(new Error('db down'));
    await expect(service().copy(ADMIN, 'src1')).rejects.toThrow('db down');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Access — tenant scoping (service) + the real guards (controller metadata)
// ─────────────────────────────────────────────────────────────────────────────

describe('Copy scheme — tenant scoping', () => {
  it("a scheme in ANOTHER tenant is a 404 (lookup pinned to the caller's tenant), nothing written", async () => {
    mockPrisma.scheme.findFirst.mockResolvedValue(null);
    await expect(service().copy({ ...ADMIN, clientId: 't2' }, 'src1')).rejects.toBeInstanceOf(NotFoundException);
    expect(mockPrisma.scheme.findFirst.mock.calls[0][0].where).toEqual({ id: 'src1', clientId: 't2', deletedAt: null });
    expect(mockPrisma.$transaction).not.toHaveBeenCalled();
    expect(mockPrisma.auditLog.create).not.toHaveBeenCalled();
  });

  it('an ASSUMED GIFSY admin copies within the assumed tenant only', async () => {
    const { schemeData } = await runCopy({ ...ADMIN, clientId: 'bajaj', assumed: true });
    expect(mockPrisma.scheme.findFirst.mock.calls[0][0].where.clientId).toBe('bajaj');
    expect(schemeData.clientId).toBe('bajaj');
  });

  it("an UN-ASSUMED GIFSY admin is scoped to its home tenant → a client's scheme is a 404", async () => {
    mockPrisma.scheme.findFirst.mockResolvedValue(null);
    const home: JwtPayload = { sub: 'op1', role: 'GIFSY_ADMIN', clientId: 'gifsy', phone: '9', name: 'Op' };
    await expect(service().copy(home, 'src1')).rejects.toBeInstanceOf(NotFoundException);
    expect(mockPrisma.scheme.findFirst.mock.calls[0][0].where.clientId).toBe('gifsy');
  });

  it('a soft-deleted source is a 404', async () => {
    mockPrisma.scheme.findFirst.mockResolvedValue(null);
    await expect(service().copy(ADMIN, 'src1')).rejects.toBeInstanceOf(NotFoundException);
    expect(mockPrisma.scheme.findFirst.mock.calls[0][0].where.deletedAt).toBeNull();
  });
});

describe('Copy scheme — who may copy (exactly who may create)', () => {
  const copyHandler = SchemeAdminController.prototype.copy;
  const createHandler = SchemeAdminController.prototype.create;

  it('carries the SAME role + permission gate as create', () => {
    expect(Reflect.getMetadata(ROLES_KEY, copyHandler)).toEqual(Reflect.getMetadata(ROLES_KEY, createHandler));
    expect(Reflect.getMetadata(PERMISSION_KEY, copyHandler)).toEqual(Reflect.getMetadata(PERMISSION_KEY, createHandler));
    expect(Reflect.getMetadata(PERMISSION_KEY, copyHandler)).toBe('schemes:write');
  });

  const ctxFor = (user: Partial<JwtPayload> & { gifsyRoleId?: string }) =>
    ({
      switchToHttp: () => ({ getRequest: () => ({ user }) }),
      getHandler: () => copyHandler,
      getClass: () => SchemeAdminController,
    }) as unknown as ExecutionContext;

  const gifsyRoles = {
    getPermissions: jest.fn(async (roleId?: string | null) =>
      new Set(roleId === 'ops' ? ['schemes:read', 'schemes:write'] : roleId === 'viewer' ? ['schemes:read'] : []),
    ),
  };
  const tenant = { isFeatureEnabled: jest.fn().mockResolvedValue(true) };
  const roles = new RolesGuard(new Reflector());
  const perms = new PermissionGuard(new Reflector(), tenant as unknown as TenantService, gifsyRoles as unknown as GifsyRoleService);

  /** Both guards in order, as the app runs them. */
  async function admitted(user: Partial<JwtPayload> & { gifsyRoleId?: string }) {
    try {
      roles.canActivate(ctxFor(user));
      return await perms.canActivate(ctxFor(user));
    } catch (e) {
      if (e instanceof ForbiddenException) return false;
      throw e;
    }
  }

  it('GIFSY_ADMIN (assumed or not) is admitted', async () => {
    expect(await admitted({ role: 'GIFSY_ADMIN', clientId: 't1', assumed: true })).toBe(true);
    expect(await admitted({ role: 'GIFSY_ADMIN', clientId: 'gifsy' })).toBe(true);
  });

  it('GIFSY_STAFF is admitted only with schemes:write', async () => {
    expect(await admitted({ role: 'GIFSY_STAFF', clientId: 't1', gifsyRoleId: 'ops' })).toBe(true);
    expect(await admitted({ role: 'GIFSY_STAFF', clientId: 't1', gifsyRoleId: 'viewer' })).toBe(false);
    expect(await admitted({ role: 'GIFSY_STAFF', clientId: 't1' })).toBe(false);
  });

  it('CLIENT_ADMIN is refused — same as create (scheme authoring is a Gifsy-operator capability)', async () => {
    expect(await admitted({ role: 'CLIENT_ADMIN', clientId: 't1' })).toBe(false);
    // …and create refuses them identically.
    const createCtx = {
      switchToHttp: () => ({ getRequest: () => ({ user: { role: 'CLIENT_ADMIN', clientId: 't1' } }) }),
      getHandler: () => createHandler,
      getClass: () => SchemeAdminController,
    } as unknown as ExecutionContext;
    expect(() => roles.canActivate(createCtx)).toThrow(ForbiddenException);
  });

  it.each(['MIS_USER', 'SALES_HO', 'SALES_ASM', 'SALES_SO', 'SALES_ISR', 'SSS', 'WHOLESALER', 'SUB_STOCKIST', 'VENDOR'])(
    '%s (member / sales / vendor) is refused',
    async (role) => {
      expect(await admitted({ role, clientId: 't1' })).toBe(false);
    },
  );
});
