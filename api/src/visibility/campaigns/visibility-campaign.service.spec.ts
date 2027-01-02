/**
 * VisibilityCampaignService on an in-memory Postgres (PGlite) with the REAL Prisma client: access / role matrix,
 * CRUD rules, add-outlets preview → confirm (every status), the no-overlap rule under the advisory lock, remove,
 * history + AuditLog rows, the per-campaign form, and the refused-rows workbook.
 * Months are computed relative to the current IST month (never hardcoded).
 *
 * Run: npx jest src/visibility/campaigns/visibility-campaign.service.spec.ts
 */
import { BadRequestException, ConflictException, ForbiddenException, NotFoundException } from '@nestjs/common';
import * as XLSX from 'xlsx';
import { startPglitePrisma, type PglitePrisma } from '../../common/testing/pglite-prisma-testkit-spec';
import type { JwtPayload } from '../../common/decorators/current-user.decorator';
import { AllExceptionsFilter } from '../../common/filters/all-exceptions.filter';
import { VisibilityCampaignService } from './visibility-campaign.service';
import { resolveCampaignFormVersion } from './campaign-form.helper';
import { REFUSED_SHEET_NAME } from './campaign-outlets.logic';
import {
  CAMPAIGNS_OFF_MESSAGE,
  CAMPAIGN_ARCHIVE_ONLY_BEFORE_START_MESSAGE,
  CAMPAIGN_END_BEFORE_START_MESSAGE,
  CAMPAIGN_END_NOW_ONLY_LIVE_MESSAGE,
  CAMPAIGN_FORM_NOT_PUBLISHED_MESSAGE,
  CAMPAIGN_NAME_REQUIRED_MESSAGE,
  CAMPAIGN_NOT_FOUND_MESSAGE,
  CAMPAIGN_PREVIEW_EXPIRED_MESSAGE,
  CAMPAIGN_START_LOCKED_MESSAGE,
  CAMPAIGN_TOO_MANY_SAMPLE_IMAGES_MESSAGE,
  CAMPAIGN_UPLOAD_NO_CODE_COLUMN_MESSAGE,
  CAMPAIGN_AUDIT_ENTITY,
  currentIstMonth,
  formatCampaignMonth,
  shiftCampaignMonth,
} from './campaigns.contract';
import {
  CAMPAIGN_ASSUME_FIRST_MESSAGE,
  CAMPAIGN_FORM_DRAFT_UNCHANGED_MESSAGE,
  CAMPAIGN_ROLE_REFUSED_MESSAGE,
  CAMPAIGN_TENANT_FORM_MISSING_MESSAGE,
} from './campaign-messages';
import { campaignMonthInPastMessage as campaignMonthInPastMessageFor } from './campaigns.contract';

const ACTIVE_KEY_SQL =
  'CREATE UNIQUE INDEX "visibility_campaign_outlets_active_key" ON "visibility_campaign_outlets" ("campaignId", "outletId") WHERE "removedAt" IS NULL';

const CUR = currentIstMonth();
const PREV = shiftCampaignMonth(CUR, -1);
const M = (n: number) => shiftCampaignMonth(CUR, n);

const FORM = { captureGpsOnSubmit: false, fields: [{ id: 'photo', type: 'CAMERA', label: 'Shelf photo', required: true, order: 1 }] };

const cfgOn = { outletScope: ['SSS'], frequencyPerMonth: 1, allowedSalesLevels: [], geoFence: { enabled: false, radiusMeters: 50 }, programs: [], subPrograms: [], campaigns: true };
const CFG: Record<string, Record<string, unknown>> = {
  t1: cfgOn,
  t2: cfgOn,
  t3: { ...cfgOn, campaigns: undefined }, // switch off
  t4: cfgOn, // visibility disabled
  t5: cfgOn, // no tenant form
};
const ENABLED: Record<string, boolean> = { t1: true, t2: true, t3: true, t4: false, t5: true };

const CA1: JwtPayload = { sub: 'ca1', role: 'CLIENT_ADMIN', clientId: 't1', phone: '1', name: 'Head Office One' };
const CA2: JwtPayload = { sub: 'ca2', role: 'CLIENT_ADMIN', clientId: 't2', phone: '2', name: 'Head Office Two' };
const CA3: JwtPayload = { sub: 'ca3', role: 'CLIENT_ADMIN', clientId: 't3', phone: '3', name: 'HO Three' };
const CA4: JwtPayload = { sub: 'ca4', role: 'CLIENT_ADMIN', clientId: 't4', phone: '4', name: 'HO Four' };
const CA5: JwtPayload = { sub: 'ca5', role: 'CLIENT_ADMIN', clientId: 't5', phone: '5', name: 'HO Five' };
const GIFSY_T1: JwtPayload = { sub: 'g1', role: 'GIFSY_ADMIN', clientId: 't1', phone: '9', name: 'Gifsy Owner', assumed: true };
const GIFSY_HOME: JwtPayload = { sub: 'g1', role: 'GIFSY_ADMIN', clientId: 'gifsy', phone: '9', name: 'Gifsy Owner' };
const MIS_T1: JwtPayload = { sub: 'mis1', role: 'MIS_USER', clientId: 't1', phone: '6', name: 'MIS' };

let pg: PglitePrisma;
let svc: VisibilityCampaignService;

const msgOf = async (p: Promise<unknown>): Promise<{ type: string; message: string; body: unknown }> => {
  try {
    await p;
  } catch (e) {
    const err = e as { constructor: { name: string }; message: string; getResponse?: () => unknown };
    return { type: err.constructor.name, message: err.message, body: err.getResponse?.() };
  }
  throw new Error('expected a refusal');
};

function xlsxOf(rows: unknown[][]): Express.Multer.File {
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(rows), 'Sheet1');
  const buffer = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }) as Buffer;
  return { buffer, size: buffer.length, originalname: 'outlets.xlsx' } as Express.Multer.File;
}

let typeSss = '';
let typeWs = '';
async function outlet(clientId: string, code: string, over: Record<string, unknown> = {}): Promise<string> {
  const o = await pg.prisma.outlet.create({
    data: { clientId, outletCode: code, name: `Outlet ${code}`, outletTypeId: typeSss, city: 'Pune', state: 'Maharashtra', zone: 'West', ...over },
    select: { id: true },
  });
  return o.id;
}

beforeAll(async () => {
  pg = await startPglitePrisma([ACTIVE_KEY_SQL]);
  const p = pg.prisma;
  for (const [id, role, clientId] of [
    ['ca1', 'CLIENT_ADMIN', 't1'],
    ['ca2', 'CLIENT_ADMIN', 't2'],
    ['ca3', 'CLIENT_ADMIN', 't3'],
    ['ca4', 'CLIENT_ADMIN', 't4'],
    ['ca5', 'CLIENT_ADMIN', 't5'],
    ['g1', 'GIFSY_ADMIN', 'gifsy'],
    ['mis1', 'MIS_USER', 't1'],
  ] as const) {
    await p.user.create({ data: { id, role, clientId, phone: `p-${id}`, name: `User ${id}` } });
  }
  typeSss = (await p.outletType.create({ data: { code: 'SSS', name: 'SSS' } })).id;
  typeWs = (await p.outletType.create({ data: { code: 'WS', name: 'Wholesaler' } })).id;
  for (const c of ['t1', 't2', 't3', 't4']) {
    await p.visibilityForm.create({ data: { clientId: c, formSchema: FORM, version: 3 } });
  }
  const tenant = {
    resolveVisibilityEnabled: async (c: string) => ENABLED[c] === true,
    resolveVisibilityCaptureMode: async () => 'PHOTO_APPROVAL',
  };
  const settings = {
    invalidate: () => undefined,
    getEffectiveSettings: async (c: string) => ({ visibilityConfig: CFG[c] }),
  };
  svc = new VisibilityCampaignService(p as never, tenant as never, settings as never);
}, 240_000);

afterAll(async () => {
  await pg?.close();
}, 60_000);

let nameSeq = 0;
const newName = (base = 'Campaign') => `${base} ${++nameSeq}`;
const createLive = (user: JwtPayload = CA1, end = M(2), name = newName('Live')) =>
  svc.create(user, { name, startMonth: CUR, endMonth: end });
const createScheduled = (user: JwtPayload = CA1, start = M(1), end = M(3), name = newName('Sched')) =>
  svc.create(user, { name, startMonth: start, endMonth: end });

describe('access / role matrix', () => {
  it('CLIENT_ADMIN of the tenant and an ASSUMED GIFSY_ADMIN may manage campaigns', async () => {
    await expect(svc.access(CA1)).resolves.toMatchObject({ clientId: 't1' });
    await expect(svc.access(GIFSY_T1)).resolves.toMatchObject({ clientId: 't1' });
    const { campaign } = await createLive(GIFSY_T1);
    expect(campaign.createdBy).toMatchObject({ id: 'g1', role: 'GIFSY_ADMIN' });
  });

  it('un-assumed GIFSY_ADMIN → 400 "open a client first"; MIS / sales → 403', async () => {
    expect(await msgOf(svc.list(GIFSY_HOME, {}))).toMatchObject({ type: BadRequestException.name, message: CAMPAIGN_ASSUME_FIRST_MESSAGE });
    expect(await msgOf(svc.list(MIS_T1, {}))).toMatchObject({ type: ForbiddenException.name, message: CAMPAIGN_ROLE_REFUSED_MESSAGE });
    const rep = { ...CA1, role: 'SALES_SO' };
    expect(await msgOf(svc.list(rep, {}))).toMatchObject({ type: ForbiddenException.name, message: CAMPAIGN_ROLE_REFUSED_MESSAGE });
    const staff = { ...GIFSY_T1, role: 'GIFSY_STAFF' };
    expect(await msgOf(svc.list(staff, {}))).toMatchObject({ type: ForbiddenException.name });
  });

  it('campaigns switch off / visibility disabled → 403 with the contract message on every route', async () => {
    for (const u of [CA3, CA4]) {
      for (const call of [
        () => svc.list(u, {}),
        () => svc.create(u, { name: 'x', startMonth: CUR, endMonth: CUR }),
        () => svc.get(u, 'any'),
        () => svc.previewOutlets(u, 'any', undefined, {}),
        () => svc.confirmOutlets(u, 'any', 'p'),
        () => svc.removeOutlets(u, 'any', ['o']),
        () => svc.history(u, 'any'),
        () => svc.getForm(u, 'any'),
        () => svc.publishForm(u, 'any'),
      ]) {
        expect(await msgOf(call())).toMatchObject({ type: ForbiddenException.name, message: CAMPAIGNS_OFF_MESSAGE });
      }
    }
  });

  it('another tenant cannot see or change a campaign (404)', async () => {
    const { campaign } = await createLive(CA1);
    expect(await msgOf(svc.get(CA2, campaign.id))).toMatchObject({ type: NotFoundException.name, message: CAMPAIGN_NOT_FOUND_MESSAGE });
    expect(await msgOf(svc.update(CA2, campaign.id, { name: 'hijack' }))).toMatchObject({ type: NotFoundException.name });
    expect(await msgOf(svc.history(CA2, campaign.id))).toMatchObject({ type: NotFoundException.name });
    expect((await svc.list(CA2, {})).campaigns.find((c) => c.id === campaign.id)).toBeUndefined();
    expect(await resolveCampaignFormVersion(pg.prisma, 't2', campaign.id)).toBeNull();
  });
});

describe('create', () => {
  it('copies the tenant published form as the draft AND publishes it as v1; writes CREATED + FORM_PUBLISHED + AuditLog', async () => {
    const { campaign } = await svc.create(CA1, { name: '  Summer Shelf  ', startMonth: M(1), endMonth: M(2), instructions: ' Put the stand by the door ' });
    expect(campaign).toMatchObject({ name: 'Summer Shelf', status: 'SCHEDULED', statusLabel: 'Scheduled', formVersion: 1, outletCount: 0, instructions: 'Put the stand by the door' });
    const form = await svc.getForm(CA1, campaign.id);
    expect(form.published).toMatchObject({ version: 1, formSchema: FORM });
    expect(form.draft?.formSchema).toEqual(FORM);
    expect(form.copiedFromTenantVersion).toBe(3);
    expect(await resolveCampaignFormVersion(pg.prisma, 't1', campaign.id)).toEqual({ version: 1, formSchema: FORM });
    const { events } = await svc.history(CA1, campaign.id);
    expect(events.map((e) => e.action).sort()).toEqual(['CREATED', 'FORM_PUBLISHED']);
    const created = events.find((e) => e.action === 'CREATED')!;
    expect(created.changes).toMatchObject({ name: { before: null, after: 'Summer Shelf' }, startMonth: { before: null, after: M(1) } });
    expect(created.actor).toEqual({ id: 'ca1', name: 'Head Office One', role: 'CLIENT_ADMIN' });
    const audits = await pg.prisma.auditLog.findMany({ where: { entityType: CAMPAIGN_AUDIT_ENTITY, entityId: campaign.id } });
    expect(audits).toHaveLength(2);
    expect(audits.map((a) => a.action).sort()).toEqual(['CREATE', 'UPDATE']);
  });

  it('refuses when the tenant has no published form (nothing created)', async () => {
    const before = await pg.prisma.visibilityCampaign.count({ where: { clientId: 't5' } });
    expect(await msgOf(svc.create(CA5, { name: 'No form', startMonth: CUR, endMonth: CUR }))).toMatchObject({
      type: BadRequestException.name,
      message: CAMPAIGN_TENANT_FORM_MISSING_MESSAGE,
    });
    expect(await pg.prisma.visibilityCampaign.count({ where: { clientId: 't5' } })).toBe(before);
  });

  it('validates name / months / images with the contract messages', async () => {
    expect((await msgOf(svc.create(CA1, { name: '  ', startMonth: CUR, endMonth: CUR }))).message).toBe(CAMPAIGN_NAME_REQUIRED_MESSAGE);
    expect((await msgOf(svc.create(CA1, { name: 'x', startMonth: '2027-13', endMonth: CUR }))).message).toBe(
      'Use a month in the form YYYY-MM (for example 2027-01).',
    );
    expect((await msgOf(svc.create(CA1, { name: 'x', startMonth: PREV, endMonth: CUR }))).message).toBe(
      campaignMonthInPastMessageFor(CUR),
    );
    expect((await msgOf(svc.create(CA1, { name: 'x', startMonth: M(2), endMonth: M(1) }))).message).toBe(CAMPAIGN_END_BEFORE_START_MESSAGE);
    const k = (n: number) => `visibility-media/t1/guide/${CUR}/k${n}-guide.png`;
    expect((await msgOf(svc.create(CA1, { name: 'x', startMonth: CUR, endMonth: CUR, sampleImageKeys: [k(1), k(2), k(3), k(4)] }))).message).toBe(
      CAMPAIGN_TOO_MANY_SAMPLE_IMAGES_MESSAGE,
    );
    // Another tenant's key / a capture photo key is refused.
    expect((await msgOf(svc.create(CA1, { name: 'x', startMonth: CUR, endMonth: CUR, sampleImageKeys: ['visibility-media/t2/guide/a.png'] }))).type).toBe(
      BadRequestException.name,
    );
    const ok = await svc.create(CA1, { name: newName('Images'), startMonth: CUR, endMonth: CUR, sampleImageKeys: [k(1), k(2)] });
    expect(ok.campaign.sampleImageUrls[0]).toBe(`/v1/visibility/captures/media?key=${encodeURIComponent(k(1))}`);
  });

  it('name is unique per tenant ignoring case (another tenant may reuse it)', async () => {
    await svc.create(CA1, { name: 'Diwali Push', startMonth: CUR, endMonth: CUR });
    expect((await msgOf(svc.create(CA1, { name: 'diwali push', startMonth: CUR, endMonth: CUR }))).message).toBe(
      'A campaign named "diwali push" already exists for this client. Choose another name.',
    );
    await expect(svc.create(CA2, { name: 'Diwali Push', startMonth: CUR, endMonth: CUR })).resolves.toBeDefined();
  });
});

describe('edit / End now / archive', () => {
  it('a live campaign: start month locked; end month cannot go before the current month; edits are history events', async () => {
    const { campaign } = await createLive(CA1, M(3));
    expect((await msgOf(svc.update(CA1, campaign.id, { startMonth: M(1) }))).message).toBe(CAMPAIGN_START_LOCKED_MESSAGE);
    expect((await msgOf(svc.update(CA1, campaign.id, { endMonth: PREV }))).message).toBe(campaignMonthInPastMessageFor(CUR));
    const { campaign: after } = await svc.update(CA1, campaign.id, { endMonth: M(5), instructions: 'New words' });
    expect(after).toMatchObject({ endMonth: M(5), instructions: 'New words', updatedBy: { id: 'ca1' } });
    const ev = (await svc.history(CA1, campaign.id)).events[0];
    expect(ev).toMatchObject({ action: 'UPDATED', actionLabel: 'Changed the campaign' });
    expect(ev.changes).toEqual({ endMonth: { before: M(3), after: M(5) }, instructions: { before: null, after: 'New words' } });
  });

  it('End now sets the end month to the CURRENT month and clamps memberships; only a live campaign', async () => {
    const { campaign } = await createLive(CA1, M(4));
    const o = await outlet('t1', 'END-1');
    const pv = await svc.previewOutlets(CA1, campaign.id, xlsxOf([['Outlet code'], ['END-1']]), undefined);
    await svc.confirmOutlets(CA1, campaign.id, pv.previewId);
    const { campaign: ended } = await svc.endNow(CA1, campaign.id);
    expect(ended).toMatchObject({ endMonth: CUR, status: 'LIVE' });
    const m = await pg.prisma.visibilityCampaignOutlet.findFirst({ where: { campaignId: campaign.id, outletId: o } });
    expect(m).toMatchObject({ fromMonth: CUR, toMonth: CUR });
    expect((await svc.history(CA1, campaign.id)).events[0]).toMatchObject({ action: 'ENDED', changes: { endMonth: { before: M(4), after: CUR } } });
    const { campaign: sched } = await createScheduled();
    expect((await msgOf(svc.endNow(CA1, sched.id))).message).toBe(CAMPAIGN_END_NOW_ONLY_LIVE_MESSAGE);
  });

  it('archive only before start; archived is read-only; un-archive restores', async () => {
    const { campaign: live } = await createLive();
    expect((await msgOf(svc.archive(CA1, live.id))).message).toBe(CAMPAIGN_ARCHIVE_ONLY_BEFORE_START_MESSAGE);
    const { campaign: s } = await createScheduled();
    const { campaign: arch } = await svc.archive(CA1, s.id);
    expect(arch).toMatchObject({ status: 'ARCHIVED', statusLabel: 'Archived' });
    expect((await msgOf(svc.update(CA1, s.id, { name: 'z' }))).message).toBe('This campaign is archived — un-archive it first to change it.');
    expect((await svc.list(CA1, { status: 'ARCHIVED' })).campaigns.some((c) => c.id === s.id)).toBe(true);
    const { campaign: back } = await svc.unarchive(CA1, s.id);
    expect(back.status).toBe('SCHEDULED');
  });

  it('list derives status, filters by it, and reports this month\'s capture progress', async () => {
    const { campaign } = await createLive(CA1, M(1), newName('Progress'));
    const o1 = await outlet('t1', 'PR-1');
    const o2 = await outlet('t1', 'PR-2');
    const pv = await svc.previewOutlets(CA1, campaign.id, xlsxOf([['Outlet code'], ['PR-1'], ['PR-2']]), undefined);
    await svc.confirmOutlets(CA1, campaign.id, pv.previewId);
    const cap = { clientId: 't1', outletCode: 'x', outletName: 'x', windowKey: `${CUR}-P1`, formVersion: 1, campaignId: campaign.id };
    await pg.prisma.visibilityCapture.create({ data: { ...cap, outletId: o1, status: 'APPROVED' } });
    await pg.prisma.visibilityCapture.create({ data: { ...cap, outletId: o2, status: 'SUBMITTED', holdAt: new Date(), holdByUserId: 'mis1', holdReason: 'check' } });
    const live = await svc.list(CA1, { status: 'LIVE', q: 'progress' });
    const row = live.campaigns.find((c) => c.id === campaign.id)!;
    expect(row.progress).toEqual({ month: CUR, outletsThisMonth: 2, submitted: 1, onHold: 1, approved: 1, rejected: 0, changesRequested: 0 });
    expect(live.campaigns.every((c) => c.status === 'LIVE')).toBe(true);
    expect((await svc.list(CA1, { status: 'SCHEDULED' })).campaigns.every((c) => c.status === 'SCHEDULED')).toBe(true);
  });
});

describe('add outlets: preview → confirm', () => {
  let campA = '';
  let campB = '';
  beforeAll(async () => {
    campA = (await svc.create(CA1, { name: 'Clash A', startMonth: CUR, endMonth: M(2) })).campaign.id;
    campB = (await svc.create(CA1, { name: 'Clash B', startMonth: M(1), endMonth: M(3) })).campaign.id;
    await outlet('t1', 'A-OK');
    await outlet('t1', 'A-IN');
    await outlet('t1', 'A-CLASH');
    await outlet('t1', 'A-KYC', { isActive: false });
    await outlet('t1', 'A-PARK', { isActive: false, kycIntent: 'PARKED' });
    await outlet('t1', 'A-WS', { outletTypeId: typeWs });
    await outlet('t1', 'A-OFF', { isActive: false, deactivatedAt: new Date() });
    await outlet('t2', 'A-OTHER-TENANT');
    // A-IN already in campaign A; A-CLASH in campaign B (overlapping months).
    const pa = await svc.previewOutlets(CA1, campA, xlsxOf([['Outlet code'], ['A-IN']]), undefined);
    await svc.confirmOutlets(CA1, campA, pa.previewId);
    const pb = await svc.previewOutlets(CA1, campB, xlsxOf([['Outlet code'], ['A-CLASH']]), undefined);
    await svc.confirmOutlets(CA1, campB, pb.previewId);
  });

  it('classifies every row with the contract statuses, then confirm adds WILL_ADD + warned rows only', async () => {
    const file = xlsxOf([
      ['Region', 'Outlet code'],
      ['W', 'a-ok'], // case-insensitive match
      ['W', 'A-IN'],
      ['W', 'NOPE-1'],
      ['W', 'A-WS'],
      ['W', 'A-KYC'],
      ['W', 'A-PARK'],
      ['W', 'A-OK'], // duplicate
      ['W', 'A-CLASH'],
      ['W', 'A-OFF'],
      ['W', 'A-OTHER-TENANT'],
    ]);
    const pv = await svc.previewOutlets(CA1, campA, file, undefined);
    const by = Object.fromEntries(pv.rows.map((r) => [`${r.rowNumber}`, r]));
    expect(pv.fromMonth).toBe(CUR);
    expect(pv.toMonth).toBe(M(2));
    expect(by['2']).toMatchObject({ status: 'WILL_ADD', outletCode: 'A-OK', statusLabel: 'Will add' });
    expect(by['3']).toMatchObject({ status: 'ALREADY_IN', message: `This outlet is already in this campaign for ${formatCampaignMonth(CUR)} – ${formatCampaignMonth(M(2))}.` });
    expect(by['4']).toMatchObject({ status: 'UNKNOWN_CODE', message: 'No outlet with this code exists for this client.' });
    // Q3 (owner 2027-01-01, ADDITIVE campaigns): head office may add ANY active outlet — a type outside the standing
    // visibility programme (WS) is exactly what a campaign adds.
    expect(by['5']).toMatchObject({ status: 'WILL_ADD', outletCode: 'A-WS', message: null });
    expect(by['6']).toMatchObject({ status: 'NOT_CAPTURABLE_WARN', message: 'This outlet is not KYC-approved yet — visibility can be captured once its KYC is approved.' });
    expect(by['7']).toMatchObject({ status: 'NOT_CAPTURABLE_WARN', message: 'This outlet is marked Parked, so visibility cannot be captured for it.' });
    expect(by['8']).toMatchObject({ status: 'DUPLICATE_IN_FILE' });
    // Exact clash text: names the outlet, the other campaign and both month ranges.
    expect(by['9'].status).toBe('CLASH');
    expect(by['9'].message).toBe(
      `Outlet A-CLASH is already in the campaign "Clash B" for ${formatCampaignMonth(M(1))} – ${formatCampaignMonth(M(3))}, which overlaps ` +
        `${formatCampaignMonth(CUR)} – ${formatCampaignMonth(M(2))}. An outlet can be in only one live campaign at a time.`,
    );
    expect(by['9'].clash).toMatchObject({ otherCampaignId: campB, otherCampaignName: 'Clash B', otherFromMonth: M(1), otherToMonth: M(3) });
    expect(by['10']).toMatchObject({ status: 'NOT_APPLICABLE', message: 'This outlet is deactivated, so visibility cannot be captured for it.' });
    expect(by['11']).toMatchObject({ status: 'UNKNOWN_CODE' }); // another tenant's outlet is unknown here
    expect(pv.counts).toEqual({ WILL_ADD: 2, ALREADY_IN: 1, UNKNOWN_CODE: 2, NOT_APPLICABLE: 1, NOT_CAPTURABLE_WARN: 2, DUPLICATE_IN_FILE: 1, CLASH: 1 });
    expect(pv.refusedDownloadUrl).toBe(`/v1/visibility/campaigns/${campA}/outlets/preview/${pv.previewId}/refused.xlsx`);

    // Refused rows workbook (preview stage).
    const pre = await svc.refusedXlsx(CA1, campA, pv.previewId);
    const sheet = XLSX.read(pre.buffer, { type: 'buffer' }).Sheets[REFUSED_SHEET_NAME];
    const rows = XLSX.utils.sheet_to_json<Record<string, unknown>>(sheet);
    expect(rows).toHaveLength(6);
    expect(rows[0]).toEqual(expect.objectContaining({ 'Row in file': 3, 'Outlet code': 'A-IN', Status: 'Already in this campaign' }));

    const res = await svc.confirmOutlets(CA1, campA, pv.previewId);
    expect(res.added).toBe(4);
    expect(res.refused.map((r) => r.status).sort()).toEqual(['ALREADY_IN', 'CLASH', 'DUPLICATE_IN_FILE', 'NOT_APPLICABLE', 'UNKNOWN_CODE', 'UNKNOWN_CODE']);
    expect(res.campaign.outletCount).toBe(5);
    const codes = (await svc.listOutlets(CA1, campA, {})).outlets.map((o) => o.outletCode);
    expect(codes).toEqual(['A-IN', 'A-KYC', 'A-OK', 'A-PARK', 'A-WS']);
    const ev = (await svc.history(CA1, campA)).events[0];
    expect(ev).toMatchObject({ action: 'OUTLETS_ADDED', outletCount: 4, changes: expect.objectContaining({ addedWithWarning: 2, refused: 6 }) });
    expect(ev.outletCodes?.sort()).toEqual(['A-KYC', 'A-OK', 'A-PARK', 'A-WS']);
    // A preview is one-shot.
    expect((await msgOf(svc.confirmOutlets(CA1, campA, pv.previewId))).message).toBe(CAMPAIGN_PREVIEW_EXPIRED_MESSAGE);
    // After confirm, the download returns the rows refused AT confirm.
    const post = await svc.refusedXlsx(CA1, campA, pv.previewId);
    expect(XLSX.utils.sheet_to_json(XLSX.read(post.buffer, { type: 'buffer' }).Sheets[REFUSED_SHEET_NAME])).toHaveLength(6);
  });

  it('confirm RE-VALIDATES under the lock: a clash created after the preview is refused at confirm', async () => {
    await outlet('t1', 'RACE-1');
    const { campaign: c1 } = await svc.create(CA1, { name: newName('Race'), startMonth: M(5), endMonth: M(6) });
    const { campaign: c2 } = await svc.create(CA1, { name: newName('Race'), startMonth: M(6), endMonth: M(7) });
    const p1 = await svc.previewOutlets(CA1, c1.id, xlsxOf([['Outlet code'], ['RACE-1'], ['A-OK']]), undefined);
    expect(p1.rows.find((r) => r.outletCode === 'RACE-1')!.status).toBe('WILL_ADD');
    const p2 = await svc.previewOutlets(CA1, c2.id, xlsxOf([['Outlet code'], ['RACE-1']]), undefined);
    await svc.confirmOutlets(CA1, c2.id, p2.previewId);
    const res = await svc.confirmOutlets(CA1, c1.id, p1.previewId);
    expect(res.added).toBe(1); // A-OK only (its campaign A ends before M(5))
    expect(res.refused.find((r) => r.outletCode === 'RACE-1')).toMatchObject({ status: 'CLASH', clash: expect.objectContaining({ otherCampaignId: c2.id }) });
  });

  it('two simultaneous confirms adding the same outlet to overlapping campaigns → exactly one wins', async () => {
    await outlet('t1', 'CONC-1');
    const { campaign: x } = await svc.create(CA1, { name: newName('Conc'), startMonth: M(8), endMonth: M(9) });
    const { campaign: y } = await svc.create(CA1, { name: newName('Conc'), startMonth: M(9), endMonth: M(10) });
    const px = await svc.previewOutlets(CA1, x.id, xlsxOf([['Outlet code'], ['CONC-1']]), undefined);
    const py = await svc.previewOutlets(GIFSY_T1, y.id, xlsxOf([['Outlet code'], ['CONC-1']]), undefined);
    const results = await Promise.allSettled([svc.confirmOutlets(CA1, x.id, px.previewId), svc.confirmOutlets(GIFSY_T1, y.id, py.previewId)]);
    const ok = results.filter((r) => r.status === 'fulfilled');
    const refused = results.filter((r) => r.status === 'rejected');
    // The loser had nothing else to add → 400 "nothing to add" (its only row is now a CLASH).
    expect(ok).toHaveLength(1);
    expect(refused).toHaveLength(1);
    expect(((refused[0] as PromiseRejectedResult).reason as Error).message).toBe('None of these outlets can be added. See the reasons in the list.');
    const live = await pg.prisma.visibilityCampaignOutlet.findMany({ where: { outletCode: 'CONC-1', removedAt: null } });
    expect(live).toHaveLength(1);
  });

  it('filter preview: the client\'s active outlets narrowed by state / zone / type (no match → explicit 400)', async () => {
    await outlet('t1', 'F-1', { state: 'Kerala', zone: 'South' });
    await outlet('t1', 'F-2', { state: 'Kerala', zone: 'North' });
    await outlet('t1', 'F-3', { state: 'Kerala', zone: 'South', isActive: false });
    const { campaign } = await svc.create(CA1, { name: newName('Filter'), startMonth: M(11), endMonth: M(11) });
    const pv = await svc.previewOutlets(CA1, campaign.id, undefined, { states: ['kerala'], zones: ['SOUTH'], outletTypes: ['sss'] });
    // Q3 (owner 2027-01-01): any active outlet may be added — a KYC-pending one (F-3) is added WITH its warning.
    expect(pv.rows.map((r) => [r.rowNumber, r.outletCode, r.status])).toEqual([
      [null, 'F-1', 'WILL_ADD'],
      [null, 'F-3', 'NOT_CAPTURABLE_WARN'],
    ]);
    expect(pv.refusedDownloadUrl).toBeNull();
    expect((await msgOf(svc.previewOutlets(CA1, campaign.id, undefined, { states: ['Atlantis'] }))).message).toBe(
      'No active outlets of this client match this filter. Nothing to preview.',
    );
  });

  it('upload without an "Outlet code" column → the contract message', async () => {
    expect((await msgOf(svc.previewOutlets(CA1, campA, xlsxOf([['Code'], ['A-OK']]), undefined))).message).toBe(CAMPAIGN_UPLOAD_NO_CODE_COLUMN_MESSAGE);
  });

  it('a date edit that would create overlaps is refused WHOLE with the list + total (409)', async () => {
    // Campaign B (M1..M3) holds A-CLASH; a campaign ending at M0 that also holds A-CLASH cannot be stretched into M1.
    const { campaign } = await svc.create(CA1, { name: newName('Stretch'), startMonth: CUR, endMonth: CUR });
    const pv = await svc.previewOutlets(CA1, campaign.id, xlsxOf([['Outlet code'], ['A-CLASH']]), undefined);
    await svc.confirmOutlets(CA1, campaign.id, pv.previewId);
    const r = await msgOf(svc.update(CA1, campaign.id, { endMonth: M(1) }));
    expect(r.type).toBe(ConflictException.name);
    expect(r.body).toMatchObject({
      statusCode: 409,
      message: 'This change would put 1 outlet in two live campaigns at once. Nothing was changed.',
      details: {
        totalClashes: 1,
        clashes: [expect.objectContaining({ outletCode: 'A-CLASH', otherCampaignName: 'Clash B', fromMonth: CUR, toMonth: M(1) })],
      },
    });
    expect((await svc.get(CA1, campaign.id)).campaign.endMonth).toBe(CUR);
    // Through the real global filter: the envelope carries the list under `details` (what the screen reads).
    const sent: { status?: number; body?: unknown } = {};
    const res = { status: (s: number) => { sent.status = s; return { json: (b: unknown) => { sent.body = b; } }; } };
    const err = await svc.update(CA1, campaign.id, { endMonth: M(1) }).catch((e: unknown) => e);
    new AllExceptionsFilter().catch(err, { switchToHttp: () => ({ getResponse: () => res }) } as never);
    expect(sent.status).toBe(409);
    expect(sent.body).toMatchObject({
      success: false,
      error: 'This change would put 1 outlet in two live campaigns at once. Nothing was changed.',
      details: { totalClashes: 1, clashes: [expect.objectContaining({ outletCode: 'A-CLASH' })] },
    });
  });
});

describe('remove outlets', () => {
  it('three outcomes: captured THIS month → stays this month; captured only earlier → ends last month; never captured → removed', async () => {
    const { campaign } = await svc.create(CA1, { name: newName('Remove'), startMonth: CUR, endMonth: M(2) });
    // Memberships that began LAST month (data as a live campaign would have it).
    await pg.prisma.visibilityCampaign.update({ where: { id: campaign.id }, data: { startMonth: PREV } });
    const oNow = await outlet('t1', 'RM-NOW');
    const oCap = await outlet('t1', 'RM-CAP');
    const oFree = await outlet('t1', 'RM-FREE');
    const oOut = await outlet('t1', 'RM-OUT');
    const base = { clientId: 't1', campaignId: campaign.id, fromMonth: PREV, toMonth: M(2), addedById: 'ca1' };
    for (const [id, code] of [[oNow, 'RM-NOW'], [oCap, 'RM-CAP'], [oFree, 'RM-FREE']] as const) {
      await pg.prisma.visibilityCampaignOutlet.create({ data: { ...base, outletId: id, outletCode: code } });
    }
    const cap = { clientId: 't1', outletName: 'x', formVersion: 1, campaignId: campaign.id, status: 'APPROVED' as const };
    await pg.prisma.visibilityCapture.create({ data: { ...cap, outletId: oCap, outletCode: 'RM-CAP', windowKey: `${PREV}-P1` } });
    await pg.prisma.visibilityCapture.create({ data: { ...cap, outletId: oNow, outletCode: 'RM-NOW', windowKey: `${PREV}-P1` } });
    await pg.prisma.visibilityCapture.create({ data: { ...cap, outletId: oNow, outletCode: 'RM-NOW', windowKey: `${CUR}-P1`, status: 'SUBMITTED' } });
    // A capture under ANOTHER campaign does not count for this one.
    await pg.prisma.visibilityCapture.create({ data: { ...cap, outletId: oFree, outletCode: 'RM-FREE', windowKey: `${M(-5)}-P1`, campaignId: 'other' } });

    expect((await msgOf(svc.removeOutlets(CA1, campaign.id, [oCap, oOut]))).message).toBe(
      '1 of the selected outlets is not in this campaign any more. Nothing was changed. Refresh the list and try again.',
    );
    const res = await svc.removeOutlets(CA1, campaign.id, [oNow, oCap, oFree]);
    expect(res).toMatchObject({ removed: 1, endedAtPreviousMonth: 1, endsAfterThisMonth: 1 });
    expect(res.outcomes).toEqual([
      { outletId: oCap, outletCode: 'RM-CAP', outcome: 'ENDED_LAST_MONTH', message: 'Removed from this month — its photos from earlier months stay in the campaign.' },
      { outletId: oFree, outletCode: 'RM-FREE', outcome: 'REMOVED', message: 'Removed from the campaign.' },
      { outletId: oNow, outletCode: 'RM-NOW', outcome: 'ENDS_AFTER_THIS_MONTH', message: 'Removed from next month — a photo was already taken this month.' },
    ]);
    const rows = await pg.prisma.visibilityCampaignOutlet.findMany({ where: { campaignId: campaign.id } });
    expect(rows.find((r) => r.outletCode === 'RM-NOW')).toMatchObject({ toMonth: CUR, removedAt: null });
    expect(rows.find((r) => r.outletCode === 'RM-CAP')).toMatchObject({ toMonth: PREV, removedAt: null });
    expect(rows.find((r) => r.outletCode === 'RM-FREE')?.removedAt).not.toBeNull();
    // RM-NOW is still in the campaign this month; RM-CAP is ended (toMonth < current month) → not removable again.
    expect((await msgOf(svc.removeOutlets(CA1, campaign.id, [oCap]))).type).toBe(BadRequestException.name);
    expect((await svc.listOutlets(CA1, campaign.id, {})).outlets.map((o) => o.outletCode)).toEqual(['RM-CAP', 'RM-NOW']);
    expect((await svc.listOutlets(CA1, campaign.id, { includeRemoved: true })).outlets).toHaveLength(3);
    const ev = (await svc.history(CA1, campaign.id)).events[0];
    expect(ev).toMatchObject({
      action: 'OUTLETS_REMOVED',
      outletCodes: ['RM-CAP', 'RM-FREE', 'RM-NOW'],
      changes: expect.objectContaining({
        removed: 1,
        endedAtPreviousMonth: 1,
        endsAfterThisMonth: 1,
        outcomes: expect.arrayContaining([{ outletCode: 'RM-NOW', outcome: 'ENDS_AFTER_THIS_MONTH', message: 'Removed from next month — a photo was already taken this month.' }]),
      }),
    });
    // Put back (ended last month / ending this month) → the same membership is extended to the end (no second row).
    const pv = await svc.previewOutlets(CA1, campaign.id, xlsxOf([['Outlet code'], ['RM-CAP'], ['RM-NOW']]), undefined);
    expect(pv.rows.map((r) => r.status)).toEqual(['WILL_ADD', 'WILL_ADD']);
    await svc.confirmOutlets(CA1, campaign.id, pv.previewId);
    for (const id of [oCap, oNow]) {
      const back = await pg.prisma.visibilityCampaignOutlet.findMany({ where: { campaignId: campaign.id, outletId: id } });
      expect(back).toHaveLength(1);
      expect(back[0]).toMatchObject({ fromMonth: PREV, toMonth: M(2) });
    }
  });
});

describe('campaign photo form', () => {
  it('save draft (same validation as the tenant form) → publish v2; unchanged publish refused; capture helper sees v2', async () => {
    const { campaign } = await createLive();
    expect((await msgOf(svc.saveFormDraft(CA1, campaign.id, { captureGpsOnSubmit: false, fields: [] }))).message).toContain('Form validation failed:');
    const v2 = { ...FORM, fields: [...FORM.fields, { id: 'note', type: 'TEXT', label: 'Note', required: false, order: 2 }] };
    const saved = await svc.saveFormDraft(GIFSY_T1, campaign.id, v2);
    expect(saved.draft?.formSchema).toEqual(v2);
    expect(saved.published?.version).toBe(1);
    expect(await resolveCampaignFormVersion(pg.prisma, 't1', campaign.id)).toEqual({ version: 1, formSchema: FORM });
    const pub = await svc.publishForm(CA1, campaign.id);
    expect(pub.published).toMatchObject({ version: 2, formSchema: v2, publishedBy: { id: 'ca1' } });
    expect((await svc.get(CA1, campaign.id)).campaign.formVersion).toBe(2);
    expect(await resolveCampaignFormVersion(pg.prisma, 't1', campaign.id)).toEqual({ version: 2, formSchema: v2 });
    expect((await msgOf(svc.publishForm(CA1, campaign.id))).message).toBe(CAMPAIGN_FORM_DRAFT_UNCHANGED_MESSAGE);
    const ev = (await svc.history(CA1, campaign.id)).events[0];
    expect(ev).toMatchObject({ action: 'FORM_PUBLISHED', changes: { version: { before: 1, after: 2 } } });
    // The tenant form is untouched.
    expect(await pg.prisma.visibilityForm.findUnique({ where: { clientId: 't1' } })).toMatchObject({ version: 3, formSchema: FORM });
    expect(await pg.prisma.visibilityFormVersion.count({ where: { clientId: 't1' } })).toBe(0);
    // The capture lane's message for an unpublished form stays in the contract.
    expect(CAMPAIGN_FORM_NOT_PUBLISHED_MESSAGE).toContain('no published photo form');
  });
});
