/**
 * WP-W2 — ScratchOutletsService: access (GIFSY_ADMIN assumed for setup, SALES for lookup), tenant flag (404 when off),
 * tenant isolation (every query carries the caller's clientId), preview → confirm with the previewId + SHA stale-tab
 * guard, idempotent confirm, loud rejected / conflict rows, lookup masking.
 */
import * as XLSX from 'xlsx';
import { BadRequestException, ConflictException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { GUARDS_METADATA } from '@nestjs/common/constants';
import { ScratchOutletsService } from './scratch-outlets.service';
import { ScratchOutletsLookupController, ScratchOutletsSetupController } from './scratch-outlets.controller';
import { staffListMobileWarning, uploaderLabel } from './scratch-outlets.service';
import { ScratchOutletsModule } from './scratch-outlets.module';
import { ScratchFeatureGuard, SCRATCH_ASSUME_FIRST_MESSAGE, SCRATCH_MODULE_OFF_MESSAGE } from '../scratch-feature.guard';
import type { JwtPayload } from '../../common/decorators/current-user.decorator';

/* eslint-disable @typescript-eslint/no-explicit-any */

const GIFSY: JwtPayload = { sub: 'u-g', role: 'GIFSY_ADMIN', clientId: 'pladisindia', phone: '', name: 'G', assumed: true };
const SALES: JwtPayload = { sub: 'u-s', role: 'SALES_ISR', clientId: 'pladisindia', phone: '', name: 'S' };
/** The brand's own head-office admin (owner 2026-12-07: may maintain its outlet list). Never `assumed`. */
const CLIENT: JwtPayload = { sub: 'u-c', role: 'CLIENT_ADMIN', clientId: 'pladisindia', phone: '', name: 'C' };
const CAMPAIGN = { id: 'camp1', clientId: 'pladisindia', code: 'DIW', name: 'Diwali', outletIdPattern: '\\d{5,10}', outletIdMinLen: null, outletIdMaxLen: null };

function xlsx(rows: unknown[][]): Express.Multer.File {
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(rows), 'Outlets');
  const buffer = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }) as Buffer;
  return { buffer, originalname: 'outlets.xlsx', size: buffer.length } as Express.Multer.File;
}

function makePrisma() {
  const p: any = {
    scratchCampaign: { findFirst: jest.fn(async ({ where }: any) => (where.id === CAMPAIGN.id && where.clientId === CAMPAIGN.clientId ? CAMPAIGN : null)) },
    scratchOutlet: {
      findMany: jest.fn(async () => []),
      findFirst: jest.fn(async () => null),
      count: jest.fn(async () => 0),
      createMany: jest.fn(async ({ data }: any) => ({ count: data.length })),
      updateMany: jest.fn(async () => ({ count: 1 })),
    },
    outlet: { findMany: jest.fn(async () => []) },
    scratchOutletUpload: {
      create: jest.fn(async ({ data }: any) => ({ id: 'up1', ...data })),
      updateMany: jest.fn(async () => ({ count: 0 })),
      update: jest.fn(async ({ data }: any) => ({ id: 'up1', ...data })),
      findFirst: jest.fn(async () => null),
      findMany: jest.fn(async () => []),
    },
    auditLog: { create: jest.fn(async () => ({})), createMany: jest.fn(async ({ data }: any) => ({ count: data.length })) },
    user: { findMany: jest.fn(async () => []) },
    // Client features (tier-hiding + outlet-mapping switches): both OFF by default.
    client: { findUnique: jest.fn(async () => ({ features: { scratchCards: true } })) },
    $executeRaw: jest.fn(async () => 1),
    // Name-key fill (outlet-keys.ts): no pre-migration rows by default.
    $queryRaw: jest.fn(async () => []),
  };
  p.$transaction = jest.fn(async (fn: any) => fn(p));
  return p;
}

function makeService() {
  const prisma = makePrisma();
  return { svc: new ScratchOutletsService(prisma), prisma };
}

describe('ScratchOutletsService — access', () => {
  it('setup refuses MIS / SALES / GIFSY_STAFF and an un-assumed Gifsy admin (same "assume a brand" message as the guard)', async () => {
    const { svc } = makeService();
    for (const role of ['MIS_USER', 'SALES_ISR', 'SALES_HO', 'GIFSY_STAFF', 'PARTNER']) {
      await expect(svc.template({ ...GIFSY, role }, 'camp1')).rejects.toBeInstanceOf(ForbiddenException);
      await expect(svc.list({ ...CLIENT, role }, 'camp1', {})).rejects.toBeInstanceOf(ForbiddenException);
    }
    await expect(svc.template({ ...GIFSY, assumed: false }, 'camp1')).rejects.toBeInstanceOf(BadRequestException);
    await expect(svc.template({ ...GIFSY, assumed: false }, 'camp1')).rejects.toThrow(SCRATCH_ASSUME_FIRST_MESSAGE);
  });

  it('the tenant flag is the shared ScratchFeatureGuard on BOTH controllers (404 + "not switched on" when off)', () => {
    for (const ctrl of [ScratchOutletsSetupController, ScratchOutletsLookupController]) {
      expect(Reflect.getMetadata(GUARDS_METADATA, ctrl)).toEqual([ScratchFeatureGuard]);
    }
    // Outlet-list setup: Gifsy admin + the brand's CLIENT_ADMIN — never MIS_USER / GIFSY_STAFF (owner 2026-12-07).
    expect(Reflect.getMetadata('roles', ScratchOutletsSetupController)).toEqual(['GIFSY_ADMIN', 'CLIENT_ADMIN']);
  });

  it('outlet lookup is throttled at 60 per minute (per signed-in rep via IdentityThrottlerGuard — audit 2026-11-30)', () => {
    const handler = ScratchOutletsLookupController.prototype.lookup;
    expect(Reflect.getMetadata('THROTTLER:LIMITdefault', handler)).toBe(60);
    expect(Reflect.getMetadata('THROTTLER:TTLdefault', handler)).toBe(60_000);
  });

  it('the guard is resolvable in the outlets module (listed in its providers)', () => {
    const providers = Reflect.getMetadata('providers', ScratchOutletsModule) as unknown[];
    expect(providers).toContain(ScratchFeatureGuard);
  });

  it('flag off → the guard answers 404 with the shared message (the service no longer reads the flag itself)', async () => {
    const findUnique = jest.fn(async () => ({ features: {}, status: 'ACTIVE' }));
    const guard = new ScratchFeatureGuard({ client: { findUnique } } as any);
    const ctx = (user: JwtPayload) => ({ switchToHttp: () => ({ getRequest: () => ({ user }) }) }) as any;
    await expect(guard.canActivate(ctx(GIFSY))).rejects.toBeInstanceOf(NotFoundException);
    await expect(guard.canActivate(ctx(SALES))).rejects.toThrow(SCRATCH_MODULE_OFF_MESSAGE);
  });

  it("404 for another tenant's campaign (campaign loaded WHERE id AND clientId)", async () => {
    const { svc, prisma } = makeService();
    await expect(svc.lookup({ ...SALES, clientId: 'deoleo' }, 'camp1', '12345')).rejects.toBeInstanceOf(NotFoundException);
    expect(prisma.scratchCampaign.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 'camp1', clientId: 'deoleo' } }));
  });

  it('lookup is SALES-only', async () => {
    const { svc } = makeService();
    await expect(svc.lookup(GIFSY, 'camp1', '12345')).rejects.toBeInstanceOf(ForbiddenException);
  });
});

describe('ScratchOutletsService — CLIENT_ADMIN outlet list (owner 2026-12-07)', () => {
  const okFile = () => xlsx([['Outlet ID', 'Outlet name', 'Mobile'], ['12345', 'Sharma', '9876543210']]);

  it('a client admin can template / list / uploads / preview its OWN tenant — every read filtered by its JWT clientId', async () => {
    const { svc, prisma } = makeService();
    await expect(svc.template(CLIENT, 'camp1')).resolves.toMatchObject({ filename: 'scratch-outlets-DIW-template.xlsx' });
    await expect(svc.list(CLIENT, 'camp1', {})).resolves.toMatchObject({ total: 0 });
    await expect(svc.uploads(CLIENT, 'camp1')).resolves.toEqual([]);
    const res = await svc.preview(CLIENT, 'camp1', okFile());
    expect(res.counts.new).toBe(1);
    for (const c of prisma.scratchCampaign.findFirst.mock.calls) expect(c[0].where).toEqual({ id: 'camp1', clientId: 'pladisindia' });
    expect(prisma.scratchOutlet.count.mock.calls[0][0].where).toMatchObject({ clientId: 'pladisindia', campaignId: 'camp1' });
    expect(prisma.scratchOutletUpload.findMany.mock.calls[0][0].where).toMatchObject({ clientId: 'pladisindia', campaignId: 'camp1' });
    expect(prisma.scratchOutletUpload.create.mock.calls[0][0].data).toMatchObject({ clientId: 'pladisindia', uploadedById: 'u-c' });
  });

  it("a client admin of tenant A cannot touch tenant B's campaign: 404 on every action, nothing written", async () => {
    const { svc, prisma } = makeService();
    const other: JwtPayload = { ...CLIENT, sub: 'u-other', clientId: 'deoleo' };
    await expect(svc.template(other, 'camp1')).rejects.toBeInstanceOf(NotFoundException);
    await expect(svc.list(other, 'camp1', {})).rejects.toBeInstanceOf(NotFoundException);
    await expect(svc.uploads(other, 'camp1')).rejects.toBeInstanceOf(NotFoundException);
    await expect(svc.preview(other, 'camp1', okFile())).rejects.toBeInstanceOf(NotFoundException);
    await expect(svc.confirm(other, 'camp1', 'pv1', okFile())).rejects.toBeInstanceOf(NotFoundException);
    for (const c of prisma.scratchCampaign.findFirst.mock.calls) expect(c[0].where.clientId).toBe('deoleo');
    expect(prisma.scratchOutletUpload.create).not.toHaveBeenCalled();
    expect(prisma.scratchOutletUpload.updateMany).not.toHaveBeenCalled();
    expect(prisma.scratchOutlet.createMany).not.toHaveBeenCalled();
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('a client admin with no tenant (or the reports sentinel) is refused', async () => {
    const { svc } = makeService();
    await expect(svc.list({ ...CLIENT, clientId: '' }, 'camp1', {})).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('confirm by a client admin writes its own tenant only and the audit row names the client admin (actorId + actorRole)', async () => {
    const { svc, prisma } = makeService();
    const f = okFile();
    const sha = require('node:crypto').createHash('sha256').update(f.buffer).digest('hex');
    prisma.scratchOutletUpload.findFirst.mockResolvedValue({ id: 'up1', status: 'PREVIEWED', previewId: 'pv1', fileSha256: sha });
    prisma.scratchOutletUpload.updateMany.mockResolvedValue({ count: 1 });
    const res = await svc.confirm(CLIENT, 'camp1', 'pv1', f);
    expect(res).toMatchObject({ repeat: false, created: 1 });
    expect(prisma.scratchOutletUpload.findFirst.mock.calls[0][0].where).toMatchObject({ clientId: 'pladisindia', campaignId: 'camp1', previewId: 'pv1' });
    expect(prisma.scratchOutlet.createMany.mock.calls[0][0].data[0]).toMatchObject({ clientId: 'pladisindia', createdByUserId: 'u-c' });
    const audit = prisma.auditLog.create.mock.calls[0][0].data;
    expect(audit).toMatchObject({ actorId: 'u-c', action: 'IMPORT', entityType: 'ScratchOutletUpload' });
    expect(audit.metadata).toMatchObject({ clientId: 'pladisindia', actorRole: 'CLIENT_ADMIN', assumed: false });
  });

  it('an assumed Gifsy admin confirm is still attributed to the Gifsy admin (actorRole GIFSY_ADMIN, assumed true)', async () => {
    const { svc, prisma } = makeService();
    const f = okFile();
    const sha = require('node:crypto').createHash('sha256').update(f.buffer).digest('hex');
    prisma.scratchOutletUpload.findFirst.mockResolvedValue({ id: 'up1', status: 'PREVIEWED', previewId: 'pv1', fileSha256: sha });
    prisma.scratchOutletUpload.updateMany.mockResolvedValue({ count: 1 });
    await svc.confirm(GIFSY, 'camp1', 'pv1', f);
    const audit = prisma.auditLog.create.mock.calls[0][0].data;
    expect(audit.actorId).toBe('u-g');
    expect(audit.metadata).toMatchObject({ actorRole: 'GIFSY_ADMIN', assumed: true });
  });
});

describe('ScratchOutletsService — audit fixes (owner 2026-12-07)', () => {
  const existing = (over: Record<string, unknown> = {}) => ({
    id: 'so2', outletCode: '22222', outletCodeKey: '22222', name: 'Old', nameSource: 'UPLOAD', inList: true, uploadMobile: '9111111111', uploadZone: null,
    uploadExtra: null, matchedOutletId: null, matchedPartnerId: null, boundMobile: null, upiId: null, clubId: null, ...over,
  });
  const fileFor = () => xlsx([['Outlet ID', 'Outlet name', 'Mobile'], ['22222', 'Old', '9222222222'], ['12345', 'New one', '9876543210']]);
  const withExisting = (prisma: any, ex: any) =>
    prisma.scratchOutlet.findMany.mockImplementation(async ({ where }: any) =>
      where.outletCodeKey ? [ex].filter((e) => where.outletCodeKey.in.includes(e.outletCodeKey)) : [],
    );

  it('preview lists every list-mobile change loudly (old → new) and counts it', async () => {
    const { svc, prisma } = makeService();
    withExisting(prisma, existing());
    const res = await svc.preview(CLIENT, 'camp1', fileFor());
    expect(res.counts.mobileChanges).toBe(1);
    expect(res.mobileChanges).toEqual([{ rowNumber: 2, outletCode: '22222', name: 'Old', from: '9111111111', to: '9222222222' }]);
  });

  it('confirm writes ONE audit row per outlet whose list mobile changed — old → new, actor, role, assumed, upload id', async () => {
    const { svc, prisma } = makeService();
    withExisting(prisma, existing());
    const f = fileFor();
    const sha = require('node:crypto').createHash('sha256').update(f.buffer).digest('hex');
    prisma.scratchOutletUpload.findFirst.mockResolvedValue({ id: 'up1', status: 'PREVIEWED', previewId: 'pv1', fileSha256: sha });
    prisma.scratchOutletUpload.updateMany.mockResolvedValue({ count: 1 });
    const res = await svc.confirm(CLIENT, 'camp1', 'pv1', f);
    expect(res.mobileChanges).toHaveLength(1);
    expect(prisma.auditLog.createMany).toHaveBeenCalledTimes(1);
    const rows = prisma.auditLog.createMany.mock.calls[0][0].data;
    expect(rows).toEqual([
      {
        actorId: 'u-c', action: 'UPDATE', entityType: 'ScratchOutlet', entityId: 'so2',
        oldValues: { uploadMobile: '9111111111' }, newValues: { uploadMobile: '9222222222' },
        metadata: { reason: 'OUTLET_LIST_UPLOAD', clientId: 'pladisindia', campaignId: 'camp1', outletCode: '22222', uploadId: 'up1', actorRole: 'CLIENT_ADMIN', assumed: false },
      },
    ]);
    expect(prisma.auditLog.create.mock.calls[0][0].data.newValues).toMatchObject({ mobileChanges: 1 });
  });

  it('a mobile change whose conditional write misses (outlet redeemed meanwhile) is NOT audited as changed', async () => {
    const { svc, prisma } = makeService();
    withExisting(prisma, existing());
    const f = fileFor();
    const sha = require('node:crypto').createHash('sha256').update(f.buffer).digest('hex');
    prisma.scratchOutletUpload.findFirst.mockResolvedValue({ id: 'up1', status: 'PREVIEWED', previewId: 'pv1', fileSha256: sha });
    prisma.scratchOutletUpload.updateMany.mockResolvedValue({ count: 1 });
    prisma.scratchOutlet.updateMany.mockResolvedValue({ count: 0 });
    const res = await svc.confirm(CLIENT, 'camp1', 'pv1', f);
    expect(res.updated).toBe(0);
    expect(prisma.auditLog.createMany).not.toHaveBeenCalled();
  });

  it('no mobile change → no per-outlet audit rows', async () => {
    const { svc, prisma } = makeService();
    withExisting(prisma, existing({ uploadMobile: '9222222222', name: 'Older' }));
    const f = fileFor();
    const sha = require('node:crypto').createHash('sha256').update(f.buffer).digest('hex');
    prisma.scratchOutletUpload.findFirst.mockResolvedValue({ id: 'up1', status: 'PREVIEWED', previewId: 'pv1', fileSha256: sha });
    prisma.scratchOutletUpload.updateMany.mockResolvedValue({ count: 1 });
    await svc.confirm(GIFSY, 'camp1', 'pv1', f);
    expect(prisma.auditLog.createMany).not.toHaveBeenCalled();
  });

  it("warns when a list mobile is an ACTIVE staff phone of THIS tenant (same test as the redeem form's refusal)", async () => {
    const { svc, prisma } = makeService();
    prisma.user.findMany.mockResolvedValue([{ phone: '+919876543210' }]);
    const res = await svc.preview(CLIENT, 'camp1', fileFor());
    const where = prisma.user.findMany.mock.calls[0][0].where;
    expect(where).toMatchObject({ clientId: 'pladisindia', status: 'ACTIVE', deletedAt: null });
    expect(where.role.in).toEqual(expect.arrayContaining(['CLIENT_ADMIN', 'SALES_ISR', 'MIS_USER']));
    expect(where.phone.in).toEqual(expect.arrayContaining(['9876543210', '+919876543210']));
    const warned = res.warnings.find((w: any) => w.outletCode === '12345');
    expect(warned!.warnings).toContain(staffListMobileWarning('••••3210'));
    expect(res.counts.warnings).toBeGreaterThanOrEqual(1);
    expect(res.warnings.find((w: any) => w.outletCode === '22222')).toBeUndefined();
  });

  it('upload history names the uploader and says "Head office" / "Gifsy"', async () => {
    const { svc, prisma } = makeService();
    prisma.scratchOutletUpload.findMany.mockResolvedValue([
      { id: 'a', fileName: 'a.xlsx', rejectedRows: [], uploadedById: 'u-c' },
      { id: 'b', fileName: 'b.xlsx', rejectedRows: [], uploadedById: 'u-g' },
      { id: 'c', fileName: 'c.xlsx', rejectedRows: [], uploadedById: 'u-gone' },
    ]);
    prisma.user.findMany.mockResolvedValue([
      { id: 'u-c', name: 'Meera', role: 'CLIENT_ADMIN' },
      { id: 'u-g', name: 'Ops', role: 'GIFSY_ADMIN' },
    ]);
    const res = await svc.uploads(CLIENT, 'camp1');
    expect(res.map((u: any) => u.uploadedBy)).toEqual([
      { name: 'Meera', role: 'CLIENT_ADMIN', label: 'Head office' },
      { name: 'Ops', role: 'GIFSY_ADMIN', label: 'Gifsy' },
      null,
    ]);
    expect(uploaderLabel('GIFSY_STAFF')).toBe('Gifsy');
  });

  it('preview and confirm are throttled at 10 per minute per user', () => {
    for (const h of [ScratchOutletsSetupController.prototype.preview, ScratchOutletsSetupController.prototype.confirm]) {
      expect(Reflect.getMetadata('THROTTLER:LIMITdefault', h)).toBe(10);
      expect(Reflect.getMetadata('THROTTLER:TTLdefault', h)).toBe(60_000);
    }
  });
});

describe('ScratchOutletsService — preview', () => {
  it('classifies rows, lists every rejected row with its reason, discards older previews, stores a new previewId', async () => {
    const { svc, prisma } = makeService();
    prisma.outlet.findMany.mockResolvedValue([{ id: 'o1', outletCode: '12345', partnerId: 'p1' }]);
    const file = xlsx([
      ['Outlet ID', 'Outlet name', 'Mobile'],
      ['12345', 'Sharma', '9876543210'],
      ['ABC', 'Bad', ''],
      ['12346', 'Bad mobile', '123'],
    ]);
    const res = await svc.preview(GIFSY, 'camp1', file);
    expect(res.counts).toMatchObject({ new: 1, update: 0, unchanged: 0, rejected: 2, conflict: 0, kycLinked: 1 });
    expect(res.rejected.map((r: any) => r.rowNumber)).toEqual([3, 4]);
    expect(res.previewId).toMatch(/^pv/);
    // every DB read is tenant-filtered
    expect(prisma.outlet.findMany.mock.calls[0][0].where.clientId).toBe('pladisindia');
    for (const c of prisma.scratchOutlet.findMany.mock.calls) expect(c[0].where).toMatchObject({ clientId: 'pladisindia', campaignId: 'camp1' });
    expect(prisma.scratchOutletUpload.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ clientId: 'pladisindia', campaignId: 'camp1', status: 'PREVIEWED' }) }),
    );
    expect(prisma.scratchOutletUpload.create.mock.calls[0][0].data).toMatchObject({ status: 'PREVIEWED', rejectedCount: 2, fileSha256: res.fileSha256 });
  });

  it('shared list mobile (in the file + with an existing outlet) → those rows are REJECTED with reasons, counted and stored', async () => {
    const { svc, prisma } = makeService();
    const holder = {
      id: 'so7', outletCode: '77777', outletCodeKey: '77777', name: null, nameSource: 'UPLOAD', inList: true, uploadMobile: '9111111111',
      uploadZone: null, uploadExtra: null, matchedOutletId: null, matchedPartnerId: null, boundMobile: null, upiId: null, clubId: null,
    };
    prisma.scratchOutlet.findMany.mockImplementation(async ({ where }: any) => (where.OR ? [holder] : []));
    const file = xlsx([
      ['Outlet ID', 'Outlet name', 'Mobile'],
      ['11111', 'A', '9876543210'],
      ['22222', 'B', '9876543210'],
      ['33333', 'C', '9111111111'],
      ['44444', 'D', '9222222222'],
    ]);
    const res = await svc.preview(GIFSY, 'camp1', file);
    expect(res.counts).toMatchObject({ new: 1, rejected: 3, conflict: 0, warnings: 0 });
    expect(res.rejected.map((r: any) => r.rowNumber)).toEqual([2, 3, 4]);
    expect(res.rejected[0].reasons.join()).toMatch(/row 3 \(outlet 22222\)/);
    expect(res.rejected[2].reasons.join()).toMatch(/list mobile of outlet 77777/);
    expect(res.newRows.rows.map((r: any) => r.outletCode)).toEqual(['44444']);
    const stored = prisma.scratchOutletUpload.create.mock.calls[0][0].data;
    expect(stored.rejectedCount).toBe(3);
    expect(stored.rejectedRows.map((r: any) => [r.rowNumber, r.kind])).toEqual([[2, 'REJECTED'], [3, 'REJECTED'], [4, 'REJECTED']]);
  });

  it('a whole-file problem is a 400 with the reason (nothing stored)', async () => {
    const { svc, prisma } = makeService();
    await expect(svc.preview(GIFSY, 'camp1', xlsx([['Name'], ['x']]))).rejects.toThrow(/Outlet ID/);
    expect(prisma.scratchOutletUpload.create).not.toHaveBeenCalled();
  });
});

describe('ScratchOutletsService — confirm', () => {
  const file = () =>
    xlsx([
      ['Outlet ID', 'Outlet name', 'Mobile'],
      ['12345', 'Sharma', '9876543210'],
      ['22222', 'Existing', '9123456789'],
      ['33333', 'Redeemed elsewhere', '9000000000'],
      ['bad', 'x', ''],
    ]);

  it('stale previewId (a newer file was previewed / discarded) → 409, nothing written', async () => {
    const { svc, prisma } = makeService();
    prisma.scratchOutletUpload.findFirst.mockResolvedValue(null);
    await expect(svc.confirm(GIFSY, 'camp1', 'pvOLD', file())).rejects.toBeInstanceOf(ConflictException);
    expect(prisma.scratchOutlet.createMany).not.toHaveBeenCalled();
  });

  it('a different file than the one previewed → 400', async () => {
    const { svc, prisma } = makeService();
    prisma.scratchOutletUpload.findFirst.mockResolvedValue({ id: 'up1', status: 'PREVIEWED', previewId: 'pv1', fileSha256: 'f'.repeat(64) });
    await expect(svc.confirm(GIFSY, 'camp1', 'pv1', file())).rejects.toBeInstanceOf(BadRequestException);
  });

  it('a repeat confirm of an already-confirmed preview returns the stored result (idempotent, no writes)', async () => {
    const { svc, prisma } = makeService();
    prisma.scratchOutletUpload.findFirst.mockResolvedValue({
      id: 'up1', status: 'CONFIRMED', previewId: 'pv1', fileSha256: 'x', createdCount: 3, updatedCount: 1, rejectedCount: 1, rejectedRows: [{ rowNumber: 5 }], rowsInFile: 5,
    });
    const res = await svc.confirm(GIFSY, 'camp1', 'pv1', file());
    expect(res.repeat).toBe(true);
    expect(res.created).toBe(3);
    expect(prisma.scratchOutlet.createMany).not.toHaveBeenCalled();
  });

  it('writes new + updated outlets in one transaction, reports conflicts + rejects loudly, marks the upload CONFIRMED, audits', async () => {
    const { svc, prisma } = makeService();
    const f = file();
    const sha = require('node:crypto').createHash('sha256').update(f.buffer).digest('hex');
    prisma.scratchOutletUpload.findFirst.mockResolvedValue({ id: 'up1', status: 'PREVIEWED', previewId: 'pv1', fileSha256: sha });
    prisma.scratchOutletUpload.updateMany.mockResolvedValue({ count: 1 });
    const existing = {
      id: 'so2', outletCode: '22222', outletCodeKey: '22222', name: null, nameSource: 'REP', inList: false, uploadMobile: null, uploadZone: null,
      uploadExtra: null, matchedOutletId: null, matchedPartnerId: null, boundMobile: null, upiId: null, clubId: null,
    };
    const other = { ...existing, id: 'so9', outletCode: '99999', outletCodeKey: '99999', inList: true, boundMobile: '9000000000' };
    prisma.scratchOutlet.findMany.mockImplementation(async ({ where }: any) => {
      if (where.outletCodeKey) return [existing].filter((e) => where.outletCodeKey.in.includes(e.outletCodeKey));
      if (where.OR) return [other];
      return [];
    });
    // createMany lands; read-back of the keys we wrote shows them carrying this upload id
    const res = await svc.confirm(GIFSY, 'camp1', 'pv1', f);
    expect(prisma.$executeRaw).toHaveBeenCalled(); // campaign-level advisory lock
    expect(res).toMatchObject({ repeat: false, created: 1, updated: 1 });
    expect(res.conflicts.map((r: any) => r.outletCode)).toEqual(['33333']);
    expect(res.rejected.map((r: any) => r.rowNumber)).toEqual([5]);
    const created = prisma.scratchOutlet.createMany.mock.calls[0][0].data;
    expect(created[0]).toMatchObject({ clientId: 'pladisindia', campaignId: 'camp1', outletCode: '12345', outletCodeKey: '12345', inList: true, lastUploadId: 'up1' });
    const upd = prisma.scratchOutlet.updateMany.mock.calls[0][0];
    expect(upd.where).toMatchObject({ id: 'so2', clientId: 'pladisindia', campaignId: 'camp1', boundMobile: null });
    expect(upd.data).toMatchObject({ inList: true, name: 'Existing', nameSource: 'UPLOAD', uploadMobile: '9123456789', lastUploadId: 'up1' });
    const fin = prisma.scratchOutletUpload.update.mock.calls[0][0];
    expect(fin.data).toMatchObject({ createdCount: 1, updatedCount: 1, rejectedCount: 2 });
    expect(fin.data.rejectedRows).toHaveLength(2);
    expect(prisma.auditLog.create.mock.calls[0][0].data).toMatchObject({ action: 'IMPORT', entityType: 'ScratchOutletUpload', entityId: 'up1', actorId: 'u-g' });
  });

  it('confirm never writes rows that share a list mobile; they come back as rejected and are stored + audited', async () => {
    const { svc, prisma } = makeService();
    const f = xlsx([
      ['Outlet ID', 'Outlet name', 'Mobile'],
      ['11111', 'A', '9876543210'],
      ['22222', 'B', '9876543210'],
      ['44444', 'D', '9222222222'],
    ]);
    const sha = require('node:crypto').createHash('sha256').update(f.buffer).digest('hex');
    prisma.scratchOutletUpload.findFirst.mockResolvedValue({ id: 'up1', status: 'PREVIEWED', previewId: 'pv1', fileSha256: sha });
    prisma.scratchOutletUpload.updateMany.mockResolvedValue({ count: 1 });
    const res = await svc.confirm(GIFSY, 'camp1', 'pv1', f);
    expect(res).toMatchObject({ repeat: false, created: 1, updated: 0, notApplied: 2 });
    const created = prisma.scratchOutlet.createMany.mock.calls.flatMap((c: any) => c[0].data.map((d: any) => d.outletCode));
    expect(created).toEqual(['44444']);
    expect(res.rejected.map((r: any) => r.rowNumber)).toEqual([2, 3]);
    expect(res.rejected[0].reasons.join()).toMatch(/one outlet/);
    const fin = prisma.scratchOutletUpload.update.mock.calls[0][0];
    expect(fin.data).toMatchObject({ createdCount: 1, rejectedCount: 2 });
    expect(prisma.auditLog.create.mock.calls[0][0].data.newValues).toMatchObject({ rejected: 2, conflicts: 0 });
  });
});

describe('ScratchOutletsService — lookup (redeem form)', () => {
  it('returns name lock, FULL list / bound mobile (owner 2026-11-30, F-e), club + counts — filtered by clientId + campaign', async () => {
    const { svc, prisma } = makeService();
    prisma.scratchOutlet.findFirst.mockResolvedValue({
      outletCode: '12345', name: 'Sharma', nameSource: 'UPLOAD', inList: true, uploadMobile: '9876543210', boundMobile: '9876543211',
      cumulativeCases: { toString: () => '14.9' }, cardsIssued: 2, club: { id: 'c1', name: 'Gold', capPerOutlet: 4 },
    });
    const res = await svc.lookup(SALES, 'camp1', ' 12345 ');
    expect(prisma.scratchOutlet.findFirst.mock.calls[0][0].where).toEqual({ clientId: 'pladisindia', campaignId: 'camp1', outletCodeKey: '12345' });
    expect(res).toMatchObject({
      exists: true, inList: true, name: 'Sharma', nameLocked: true, hasListMobile: true, listMobile: '9876543210',
      boundMobile: '9876543211', club: { id: 'c1', name: 'Gold' }, capPerOutlet: 4, cumulativeCases: '14.9', cardsIssued: 2,
      format: { ok: true, hint: '5–10 digits' },
    });
    expect(JSON.stringify(res)).not.toContain('••••');
  });

  it('"Hide the tier" ON: an ISR gets no club and no cap (it would hint at the tier); an SO still gets both', async () => {
    const outlet = {
      outletCode: '12345', name: 'Sharma', nameSource: 'UPLOAD', inList: true, uploadMobile: '9876543210', boundMobile: null,
      cumulativeCases: { toString: () => '14.9' }, cardsIssued: 2, club: { id: 'c1', name: 'Gold', capPerOutlet: 4 },
    };
    const { svc, prisma } = makeService();
    prisma.client.findUnique.mockImplementation(async () => ({ features: { scratchCards: true, scratchHideTier: true } }));
    prisma.scratchOutlet.findFirst.mockResolvedValue(outlet);
    const isr = await svc.lookup(SALES, 'camp1', '12345');
    expect(isr).toMatchObject({ exists: true, club: null, capPerOutlet: null, cardsIssued: 2 });
    expect(JSON.stringify(isr)).not.toContain('Gold');
    const so = await svc.lookup({ ...SALES, role: 'SALES_SO' }, 'camp1', '12345');
    expect(so).toMatchObject({ club: { id: 'c1', name: 'Gold' }, capPerOutlet: 4 });
  });

  it('unknown outlet → exists:false, "not in list", with the format verdict', async () => {
    const { svc } = makeService();
    const res: any = await svc.lookup(SALES, 'camp1', 'AB1');
    expect(res).toMatchObject({ exists: false, inList: false, nameLocked: false, hasListMobile: false, format: { ok: false } });
    expect(res.format.reason).toMatch(/format/);
  });
});

describe('ScratchOutletsService — "Outlet beats + ISR mapping" switch (owner 2026-12-07, Pladis)', () => {
  // HO ← SO1 ← ISR1, ISR2 ;  HO ← SO2 ← ISR3.  The caller (SALES, sub u-s) is SO1.
  const team = [
    { id: 'su-ho', reportingToId: null, userId: 'u-ho', isActive: true, deletedAt: null, employeeCode: 'HO1', user: { name: 'Head', role: 'SALES_HO', status: 'ACTIVE', deletedAt: null } },
    { id: 'su-so1', reportingToId: 'su-ho', userId: 'u-s', isActive: true, deletedAt: null, employeeCode: 'SO1', user: { name: 'Sonu', role: 'SALES_SO', status: 'ACTIVE', deletedAt: null } },
    { id: 'su-isr1', reportingToId: 'su-so1', userId: 'u-i1', isActive: true, deletedAt: null, employeeCode: 'ISR1', user: { name: 'Ravi', role: 'SALES_ISR', status: 'ACTIVE', deletedAt: null } },
    { id: 'su-isr2', reportingToId: 'su-so1', userId: 'u-i2', isActive: false, deletedAt: null, employeeCode: 'ISR2', user: { name: 'Asha', role: 'SALES_ISR', status: 'ACTIVE', deletedAt: null } },
    { id: 'su-so2', reportingToId: 'su-ho', userId: 'u-so2', isActive: true, deletedAt: null, employeeCode: 'SO2', user: { name: 'Sam', role: 'SALES_SO', status: 'ACTIVE', deletedAt: null } },
    { id: 'su-isr3', reportingToId: 'su-so2', userId: 'u-i3', isActive: true, deletedAt: null, employeeCode: 'ISR3', user: { name: 'Isha', role: 'SALES_ISR', status: 'ACTIVE', deletedAt: null } },
  ];

  function mapped(on = true) {
    const { svc, prisma } = makeService();
    prisma.client = { findUnique: jest.fn(async () => ({ features: { scratchCards: true, scratchOutletMapping: on } })) };
    prisma.salesUser = {
      findFirst: jest.fn(async ({ where }: any) => team.find((t) => t.userId === where.userId && where.clientId === 'pladisindia') ?? null),
      findMany: jest.fn(async ({ where }: any) => {
        if (where.clientId !== 'pladisindia') return [];
        if (where.employeeCode) {
          const want = (where.employeeCode.in as string[]).map((c) => c.toUpperCase());
          return team.filter((t) => want.includes(t.employeeCode.toUpperCase()));
        }
        if (where.id) return team.filter((t) => where.id.in.includes(t.id));
        return team;
      }),
    };
    return { svc, prisma };
  }

  it('switch OFF: template has the old 4 columns, search works (campaign list), lookup response is the old shape', async () => {
    const { svc, prisma } = mapped(false);
    const t = await svc.template(GIFSY, 'camp1');
    const head = XLSX.utils.sheet_to_json<unknown[]>(XLSX.read(t.buffer).Sheets.Outlets, { header: 1 })[0];
    expect(head).toEqual(['Outlet ID', 'Outlet name', 'Mobile', 'Zone']);
    await expect(svc.search(SALES, 'camp1', 'sh')).resolves.toMatchObject({ mapping: false, rows: [] });
    prisma.scratchOutlet.findMany.mockClear();
    const res = await svc.lookup(SALES, 'camp1', '12345', 'some-id');
    expect(res).not.toHaveProperty('mapping');
    // outletId is ignored when off — looked up by the typed code as before.
    expect(prisma.scratchOutlet.findFirst.mock.calls[0][0].where).toEqual({ clientId: 'pladisindia', campaignId: 'camp1', outletCodeKey: '12345' });
  });

  it('template has Beat ID / Beat Name / ISR ID / New outlet ref when ON', async () => {
    const { svc } = mapped();
    const t = await svc.template(GIFSY, 'camp1');
    const head = XLSX.utils.sheet_to_json<unknown[]>(XLSX.read(t.buffer).Sheets.Outlets, { header: 1 })[0];
    expect(head).toEqual(['Outlet ID', 'Outlet name', 'Mobile', 'Zone', 'Beat ID', 'Beat Name', 'ISR ID', 'New outlet ref']);
  });

  it('preview: a live ISR maps; an inactive ISR, a non-ISR and an unknown code are REJECTED with reasons (tenant-scoped lookup)', async () => {
    const { svc, prisma } = mapped();
    const res: any = await svc.preview(
      CLIENT,
      'camp1',
      xlsx([
        ['Outlet ID', 'Outlet name', 'Beat Name', 'ISR ID'],
        ['11111', 'A', 'Mon', 'isr1'],
        ['22222', 'B', 'Mon', 'ISR2'],
        ['33333', 'C', 'Mon', 'SO1'],
        ['44444', 'D', 'Mon', 'NOPE'],
      ]),
    );
    expect(res.mappingEnabled).toBe(true);
    expect(res.counts).toMatchObject({ new: 1, rejected: 3 });
    expect(res.newRows.rows[0]).toMatchObject({ outletCode: '11111', beatName: 'Mon', isr: 'ISR1 · Ravi' });
    const why = Object.fromEntries(res.rejected.map((r: any) => [r.outletCode, r.reasons.join(' ')]));
    expect(why['22222']).toMatch(/not active/);
    expect(why['33333']).toMatch(/not an ISR/);
    expect(why['44444']).toMatch(/not a sales user of this brand/);
    const isrQuery = prisma.salesUser.findMany.mock.calls.find((c: any) => c[0].where.employeeCode)[0];
    expect(isrQuery.where.clientId).toBe('pladisindia');
  });

  it('confirm: ISR mapping change is written + audited per outlet', async () => {
    const { svc, prisma } = mapped();
    const f = xlsx([['Outlet ID', 'ISR ID'], ['11111', 'ISR1']]);
    const sha = require('node:crypto').createHash('sha256').update(f.buffer).digest('hex');
    prisma.scratchOutlet.findMany.mockImplementation(async ({ where }: any) =>
      where.outletCodeKey ? [{ id: 'so-1', outletCode: '11111', outletCodeKey: '11111', name: null, nameSource: 'NONE', inList: true, uploadMobile: null, uploadZone: null, uploadExtra: null, matchedOutletId: null, matchedPartnerId: null, boundMobile: null, upiId: null, clubId: null, beatId: null, beatName: null, mappedSalesUserId: 'su-isr3' }] : [],
    );
    prisma.scratchOutletUpload.findFirst.mockResolvedValue({ id: 'up1', status: 'PREVIEWED', previewId: 'pv1', fileSha256: sha });
    prisma.scratchOutletUpload.updateMany.mockResolvedValue({ count: 1 });
    const res = await svc.confirm(CLIENT, 'camp1', 'pv1', f);
    expect(res).toMatchObject({ created: 0, updated: 1 });
    expect(prisma.scratchOutlet.updateMany.mock.calls[0][0].data).toMatchObject({ mappedSalesUserId: 'su-isr1' });
    const audit = prisma.auditLog.createMany.mock.calls.flatMap((c: any) => c[0].data).find((d: any) => d.metadata.reason === 'OUTLET_LIST_UPLOAD_MAPPING');
    expect(audit).toMatchObject({ entityId: 'so-1', newValues: { mappedSalesUserId: 'su-isr1' } });
    expect(audit.metadata.changes.join()).toMatch(/ISR3 · Isha → ISR1 · Ravi/);
  });

  it('confirm: giving a blank-ID outlet its ID only updates while it still has no ID; a unique clash is a loud 409', async () => {
    const { svc, prisma } = mapped();
    const f = xlsx([['Outlet ID', 'New outlet ref'], ['55555', 'clnew0000000001']]);
    const sha = require('node:crypto').createHash('sha256').update(f.buffer).digest('hex');
    const blank = { id: 'clnew0000000001', outletCode: '', outletCodeKey: '~NO-ID~x', name: 'Ravi Kirana', nameSource: 'REP', inList: false, uploadMobile: null, uploadZone: null, uploadExtra: null, matchedOutletId: null, matchedPartnerId: null, boundMobile: '9000000001', upiId: null, clubId: 'c1', beatId: null, beatName: 'Mon', mappedSalesUserId: 'su-isr1' };
    prisma.scratchOutlet.findMany.mockImplementation(async ({ where }: any) => (where.id ? [blank] : []));
    prisma.scratchOutletUpload.findFirst.mockResolvedValue({ id: 'up1', status: 'PREVIEWED', previewId: 'pv1', fileSha256: sha });
    prisma.scratchOutletUpload.updateMany.mockResolvedValue({ count: 1 });
    // 194R carry-over (owner 2026-12-08): its NOID-<id> register rows + payee move to the new ID in the same transaction.
    const row = (id: string) => ({ id, outletCode: 'NOID-clnew0000000001', outletCodeKey: 'NOID-CLNEW0000000001', panNumber: null, portalPan: null, filePan: null, onPortalAtUpload: false, flags: [], paymentDate: new Date(), amountPaise: 100n });
    prisma.offPortalPayment = { findMany: jest.fn(async () => [row('r1'), row('r2')]), updateMany: jest.fn(async () => ({ count: 2 })) };
    prisma.offPortalPayee = {
      findMany: jest.fn(async ({ where }: any) => (where.outletCodeKey.in.includes('NOID-CLNEW0000000001') ? [{ id: 'pay1', outletCode: 'NOID-clnew0000000001', outletCodeKey: 'NOID-CLNEW0000000001', name: 'Ravi', phone: null, panNumber: null, bankAccountNumber: null, ifsc: null, upiId: null, createdById: null }] : [])),
      update: jest.fn(async () => ({})),
      delete: jest.fn(),
    };
    const res: any = await svc.confirm(CLIENT, 'camp1', 'pv1', f);
    expect(res).toMatchObject({ updated: 1, tdsCarriedOver: [{ outletCode: '55555', registerRows: 2, movedAmountPaise: '200', payee: 'MOVED', pan: 'NO_PAN', onPortal: false }] });
    const wheres = prisma.offPortalPayment.findMany.mock.calls.map((c: any) => c[0].where);
    // The confirm's re-analysis (preview warning) and the batched carry-over both read the NOID key, tenant-scoped.
    expect(wheres).toEqual([
      { clientId: 'pladisindia', outletCodeKey: { in: ['NOID-CLNEW0000000001'] } },
      { clientId: 'pladisindia', outletCodeKey: { in: ['NOID-CLNEW0000000001'] } },
    ]);
    expect(prisma.offPortalPayment.updateMany.mock.calls[0][0]).toMatchObject({ where: { clientId: 'pladisindia', id: { in: ['r1', 'r2'] } }, data: { outletCode: '55555', outletCodeKey: '55555' } });
    const call = prisma.scratchOutlet.updateMany.mock.calls[0][0];
    expect(call.where).toMatchObject({ id: blank.id, outletCode: '', boundMobile: '9000000001' });
    expect(call.data).toMatchObject({ outletCode: '55555', outletCodeKey: '55555', inList: true });

    const { Prisma } = require('@prisma/client');
    prisma.scratchOutlet.updateMany.mockRejectedValueOnce(new Prisma.PrismaClientKnownRequestError('dup', { code: 'P2002', clientVersion: 'x' }));
    prisma.scratchOutletUpload.findFirst.mockResolvedValue({ id: 'up1', status: 'PREVIEWED', previewId: 'pv1', fileSha256: sha });
    await expect(svc.confirm(CLIENT, 'camp1', 'pv1', f)).rejects.toBeInstanceOf(ConflictException);
  });

  it('list: beat, ISR label, blank-ID marker + ref; search matches the stored ID (never the synthetic key)', async () => {
    const { svc, prisma } = mapped();
    prisma.scratchOutlet.findMany.mockResolvedValue([
      { id: 'clnew0000000001', outletCode: '', name: 'Ravi Kirana', nameSource: 'REP', inList: false, uploadMobile: null, uploadZone: null, matchedOutletId: null, boundMobile: null, upiId: null, clubId: null, cardsIssued: 1, cumulativeCases: { toString: () => '3' }, updatedAt: new Date(), beatId: null, beatName: 'Mon', mappedSalesUserId: 'su-isr1' },
    ]);
    const res: any = await svc.list(CLIENT, 'camp1', { q: 'no-id' });
    expect(res.mappingEnabled).toBe(true);
    expect(res.rows[0]).toMatchObject({ outletCode: '', noIdYet: true, newOutletRef: 'clnew0000000001', beatName: 'Mon', isr: 'ISR1 · Ravi' });
    const where = prisma.scratchOutlet.count.mock.calls[0][0].where;
    expect(JSON.stringify(where)).not.toContain('outletCodeKey');
    expect(where.OR).toEqual(expect.arrayContaining([{ outletCode: { contains: 'no-id', mode: 'insensitive' } }, { beatName: { contains: 'no-id', mode: 'insensitive' } }]));
  });

  // Search rows by the query's where (the exact-name query, then the mine / open split of each part).
  const exactKeyOf = (where: any): string | undefined => where.OR?.find((c: any) => typeof c.nameKey === 'string')?.nameKey;
  const SHARMA = { id: 'o1', outletCode: 'A1', name: 'Sharma', nameKey: 'sharma', beatId: null, beatName: 'Mon', inList: true, mappedSalesUserId: 'su-isr1', uploadMobile: '9876543210', boundMobile: null, cumulativeCases: { toString: () => '2' }, cardsIssued: 1 };
  const SHARMA_NEW = { id: 'o2', outletCode: '', name: 'Sharma New', nameKey: 'sharma new', beatId: null, beatName: 'Tue', inList: false, mappedSalesUserId: null, uploadMobile: null, boundMobile: '9000000001', cumulativeCases: { toString: () => '0' }, cardsIssued: 0 };

  it('search (ON): only outlets mapped to the caller\'s downline, then unmapped ones — tenant + campaign scoped, ID prefix / canonical name, masked mobile hint only', async () => {
    const { svc, prisma } = mapped();
    prisma.scratchOutlet.findMany.mockImplementation(async ({ where }: any) => {
      if (exactKeyOf(where)) return []; // no exact-name match for "shar"
      return where.mappedSalesUserId === null ? [SHARMA_NEW] : [SHARMA];
    });
    const res: any = await svc.search(SALES, 'camp1', ' shar ', 2);
    const calls = prisma.scratchOutlet.findMany.mock.calls.map((c: any) => c[0]);
    const [exactMine, exactOpen, mineQ, openQ] = calls;
    // Exact = canonical key equal, or (key not filled yet) the name equal to q in any case.
    const exactOr = [{ nameKey: 'shar' }, { nameKey: null, name: { equals: 'shar', mode: 'insensitive' } }];
    expect(exactMine.where).toMatchObject({ clientId: 'pladisindia', campaignId: 'camp1', OR: exactOr });
    expect(exactOpen.where).toMatchObject({ clientId: 'pladisindia', campaignId: 'camp1', OR: exactOr, mappedSalesUserId: null });
    expect(mineQ.where).toMatchObject({ clientId: 'pladisindia', campaignId: 'camp1' });
    expect([...mineQ.where.mappedSalesUserId.in].sort()).toEqual(['su-isr1', 'su-isr2', 'su-so1']); // SO1's downline, not SO2 / ISR3 / HO
    expect(openQ.where).toMatchObject({ clientId: 'pladisindia', campaignId: 'camp1', mappedSalesUserId: null });
    expect(mineQ.where.OR).toEqual([
      { outletCode: { startsWith: 'shar', mode: 'insensitive' } },
      { nameKey: { contains: 'shar' } },
      { nameKey: null, name: { contains: 'shar', mode: 'insensitive' } },
    ]);
    expect(mineQ.take).toBe(3);
    expect(res.rows).toEqual([
      expect.objectContaining({ id: 'o1', outletId: 'o1', outletCode: 'A1', noIdYet: false, mapped: 'TEAM', tag: 'TEAM', beatName: 'Mon', mobileHint: '••••3210', exactNameMatch: false, cumulativeCases: '2', cardsIssued: 1 }),
      expect.objectContaining({ id: 'o2', outletId: 'o2', outletCode: null, noIdYet: true, mapped: 'UNMAPPED', tag: 'OPEN', mobileHint: '••••0001' }),
    ]);
    // Never a full mobile in the list (the lookup of the picked outlet returns it).
    expect(JSON.stringify(res)).not.toMatch(/9876543210|9000000001|uploadMobile|boundMobile/);
    expect(res).toMatchObject({ mapping: true, hasMore: false, exactNameMatch: false });
  });

  it('search (ON): the caller\'s own mapped outlet is tagged MINE; an exact canonical-name match comes FIRST', async () => {
    const { svc, prisma } = mapped();
    const mine = { ...SHARMA, id: 'o3', name: 'Sharma  Stores!', nameKey: 'sharma stores', mappedSalesUserId: 'su-so1' };
    prisma.scratchOutlet.findMany.mockImplementation(async ({ where }: any) => {
      if (exactKeyOf(where) === 'sharma stores') return where.mappedSalesUserId === null ? [] : [mine];
      if (where.id?.notIn) expect(where.id.notIn).toEqual(['o3']); // never twice
      return where.mappedSalesUserId === null ? [SHARMA_NEW] : [SHARMA];
    });
    const res: any = await svc.search(SALES, 'camp1', 'SHARMA-stores');
    expect(res.rows.map((r: any) => r.id)).toEqual(['o3', 'o1', 'o2']);
    expect(res.rows[0]).toMatchObject({ tag: 'MINE', mapped: 'YOU', exactNameMatch: true });
    expect(res.exactNameMatch).toBe(true);
  });

  it('search (ON): empty q still lists the rep\'s outlets (older dropdown); SALES-only, needs an active sales profile, limit clamped to 20', async () => {
    const { svc, prisma } = mapped();
    await expect(svc.search(GIFSY, 'camp1', 'a')).rejects.toBeInstanceOf(ForbiddenException);
    await expect(svc.search({ ...SALES, sub: 'u-nobody' }, 'camp1', 'a')).rejects.toBeInstanceOf(ForbiddenException);
    prisma.scratchOutlet.findMany.mockClear();
    await svc.search(SALES, 'camp1', 'a', 500);
    // exact-name query first (take 21), then the rest (take 21)
    expect(prisma.scratchOutlet.findMany.mock.calls.map((c: any) => c[0].take)).toEqual([21, 21, 21, 21]);
    prisma.scratchOutlet.findMany.mockClear();
    await svc.search(SALES, 'camp1', '');
    const q = prisma.scratchOutlet.findMany.mock.calls[0][0];
    expect(q.where).not.toHaveProperty('OR');
    expect(q.where).not.toHaveProperty('nameKey');
    expect(q.take).toBe(21);
  });

  it('search (OFF): any outlet of the campaign list WITH an ID — no hierarchy read, tenant + campaign scoped, tag null, empty q ⇒ no rows', async () => {
    const { svc, prisma } = mapped(false);
    prisma.scratchOutlet.findMany.mockImplementation(async ({ where }: any) =>
      exactKeyOf(where) === '1234' ? [] : [{ ...SHARMA, id: 'o9', outletCode: '12345', mappedSalesUserId: 'su-isr3' }],
    );
    const res: any = await svc.search(SALES, 'camp1', '1234', 5);
    const calls = prisma.scratchOutlet.findMany.mock.calls.map((c: any) => c[0]);
    expect(calls).toHaveLength(2); // exact + rest, no mine / open split
    for (const c of calls) {
      expect(c.where).toMatchObject({ clientId: 'pladisindia', campaignId: 'camp1', outletCode: { not: '' } });
      expect(c.where).not.toHaveProperty('mappedSalesUserId');
    }
    expect(calls[1].where.OR[0]).toEqual({ outletCode: { startsWith: '1234', mode: 'insensitive' } });
    expect(calls[1].take).toBe(6);
    // Mapped to ANOTHER ISR is fine when the switch is off (anyone may redeem any outlet) — and no hierarchy read.
    expect(prisma.salesUser.findMany).not.toHaveBeenCalled();
    expect(res).toMatchObject({ mapping: false, hasMore: false });
    // Data minimisation (owner 2026-12-09): no figures / mobile hint of other reps' outlets when the switch is OFF.
    expect(res.rows).toEqual([
      expect.objectContaining({ id: 'o9', outletId: 'o9', outletCode: '12345', name: 'Sharma', beatName: 'Mon', mapped: null, tag: null, mobileHint: null, cumulativeCases: null, cardsIssued: null }),
    ]);
    expect(JSON.stringify(res)).not.toMatch(/3210|"2"/);

    prisma.scratchOutlet.findMany.mockClear();
    await expect(svc.search(SALES, 'camp1', '   ')).resolves.toEqual({ q: '', mapping: false, measure: 'CASES', hasMore: false, exactNameMatch: false, rows: [] });
    expect(prisma.scratchOutlet.findMany).not.toHaveBeenCalled();
  });

  it('search: a row whose name key is NOT filled yet but whose name equals q (any case) is an exact match and comes first', async () => {
    const { svc, prisma } = mapped(false);
    const unkeyed = { ...SHARMA, id: 'o7', outletCode: '70007', name: 'RAM STORES', nameKey: null };
    const other = { ...SHARMA, id: 'o8', outletCode: '70008', name: 'Aaa Ram Stores Annexe', nameKey: 'aaa ram stores annexe' };
    prisma.scratchOutlet.findMany.mockImplementation(async ({ where }: any) => {
      if (exactKeyOf(where)) {
        expect(where.OR).toContainEqual({ nameKey: null, name: { equals: 'ram stores', mode: 'insensitive' } });
        return [unkeyed];
      }
      expect(where.id.notIn).toEqual(['o7']);
      return [other];
    });
    const res: any = await svc.search(SALES, 'camp1', 'ram stores');
    expect(res.rows.map((r: any) => [r.id, r.exactNameMatch])).toEqual([['o7', true], ['o8', false]]);
  });

  it('search (OFF): still SALES-only with an ACTIVE sales profile; another tenant\'s campaign ⇒ 404', async () => {
    const { svc } = mapped(false);
    await expect(svc.search(GIFSY, 'camp1', 'a')).rejects.toBeInstanceOf(ForbiddenException);
    await expect(svc.search({ ...SALES, sub: 'u-i2' }, 'camp1', 'a')).rejects.toBeInstanceOf(ForbiddenException); // ISR2 inactive
    await expect(svc.search({ ...SALES, clientId: 'other' }, 'camp1', 'a')).rejects.toBeInstanceOf(NotFoundException);
  });

  it('search (OFF): hasMore + limit; a punctuation-only q matches by ID prefix only (no name-key query)', async () => {
    const { svc, prisma } = mapped(false);
    prisma.scratchOutlet.findMany.mockResolvedValue([SHARMA, { ...SHARMA, id: 'o5' }, { ...SHARMA, id: 'o6' }]);
    const res: any = await svc.search(SALES, 'camp1', 'sha', 2);
    expect(res.rows).toHaveLength(2);
    expect(res.hasMore).toBe(true);
    prisma.scratchOutlet.findMany.mockClear();
    await svc.search(SALES, 'camp1', '--');
    const calls = prisma.scratchOutlet.findMany.mock.calls.map((c: any) => c[0]);
    expect(calls).toHaveLength(1); // no exact-name query
    expect(calls[0].where.OR).toEqual([{ outletCode: { startsWith: '--', mode: 'insensitive' } }, { nameKey: null, name: { contains: '--', mode: 'insensitive' } }]);
  });

  it('lookup: an outlet mapped OUTSIDE the caller\'s downline is refused with the plain message and no mobile / club', async () => {
    const { svc, prisma } = mapped();
    prisma.scratchOutlet.findFirst.mockResolvedValue({
      id: 'o9', outletCode: '12345', name: 'X', nameSource: 'UPLOAD', inList: true, uploadMobile: '9876543210', boundMobile: '9876543211',
      cumulativeCases: { toString: () => '9' }, cardsIssued: 2, beatId: null, beatName: 'Mon', mappedSalesUserId: 'su-isr3', club: { id: 'c1', name: 'Gold', capPerOutlet: 4 },
    });
    const res: any = await svc.lookup(SALES, 'camp1', '12345');
    // Audit 2026-12-08: ONLY the refusal — nothing about the outlet (no name, mobile, club, progress).
    expect(res).toEqual({ mapping: { allowed: false, refusal: 'This outlet is mapped to another ISR — only they or their managers can give it cards.', mappedToYou: false, mapped: true } });
  });

  it('lookup by outletId (dropdown pick) reaches a blank-ID outlet in the caller\'s downline; unknown id → 404', async () => {
    const { svc, prisma } = mapped();
    prisma.scratchOutlet.findFirst.mockResolvedValueOnce({
      id: 'o2', outletCode: '', name: 'Ravi Kirana', nameSource: 'REP', inList: false, uploadMobile: null, boundMobile: '9000000001',
      cumulativeCases: { toString: () => '4' }, cardsIssued: 1, beatId: null, beatName: 'Mon', mappedSalesUserId: 'su-isr1', club: null,
    });
    const res: any = await svc.lookup(SALES, 'camp1', undefined, 'o2');
    expect(prisma.scratchOutlet.findFirst.mock.calls[0][0].where).toEqual({ clientId: 'pladisindia', campaignId: 'camp1', id: 'o2' });
    expect(res).toMatchObject({ id: 'o2', outletCode: '', noIdYet: true, boundMobile: '9000000001', cumulativeCases: '4', format: { ok: true }, mapping: { allowed: true } });
    await expect(svc.lookup(SALES, 'camp1', undefined, 'nope')).rejects.toBeInstanceOf(NotFoundException);
  });

  it('search is throttled at 120 / min per rep', () => {
    const handler = ScratchOutletsLookupController.prototype.search;
    expect(Reflect.getMetadata('THROTTLER:LIMITdefault', handler)).toBe(120);
  });
});

describe('ScratchOutletsService — audit fixes 2026-12-08 (mapping switch)', () => {
  const ON = { features: { scratchCards: true, scratchOutletMapping: true } };
  const blank = { id: 'clnew0000000001', outletCode: '', outletCodeKey: '~NO-ID~x', name: 'Ravi Kirana', nameSource: 'REP', inList: false, uploadMobile: null, uploadZone: null, uploadExtra: null, matchedOutletId: null, matchedPartnerId: null, boundMobile: null, upiId: null, clubId: null, beatId: null, beatName: 'Mon', mappedSalesUserId: null, tdsSameAsOutletId: null };
  const on = () => {
    const { svc, prisma } = makeService();
    prisma.client.findUnique = jest.fn(async () => ON);
    return { svc, prisma };
  };

  it('preview: giving a no-ID outlet its ID warns "N 194R rows (₹X) will move" on that row', async () => {
    const { svc, prisma } = on();
    prisma.scratchOutlet.findMany.mockImplementation(async ({ where }: any) => (where.id ? [blank] : []));
    prisma.offPortalPayment = { findMany: jest.fn(async () => [{ outletCodeKey: 'NOID-CLNEW0000000001', amountPaise: 150_000n }]) };
    const res: any = await svc.preview(CLIENT, 'camp1', xlsx([['Outlet ID', 'New outlet ref'], ['55555', blank.id]]));
    expect(res.counts.update).toBe(1);
    expect(res.warnings[0].warnings.join()).toMatch(/1 194R row \(₹1,500\.00\) recorded for this new outlet in Off-portal payments will move to Outlet ID 55555/);
  });

  // "One redemption per outlet per campaign" (owner 2026-12-15): a WARNING (never a block) on an ID row that looks like
  // a rep-added no-ID outlet already given cards, uploaded without its New outlet ref.
  describe('one redemption per outlet: upload warns on a no-ID twin that already has cards', () => {
    const WARN = "Same name and beat as a rep-added outlet that already has cards — put its New outlet ref here if it's the same shop.";
    const twin = (features: Record<string, unknown>) => {
      const { svc, prisma } = makeService();
      prisma.client.findUnique = jest.fn(async () => ({ features }));
      prisma.scratchOutlet.findMany.mockImplementation(async ({ where }: any) =>
        where.outletCode === '' && where.redemptions ? [{ nameKey: 'ravi kirana', beatKey: 'b1' }] : [],
      );
      return { svc, prisma };
    };
    const FILE = () => xlsx([['Outlet ID', 'Outlet name', 'Beat Name'], ['900002', 'Ravi-Kirana', 'B1'], ['77777', 'Ravi Kirana', 'B2']]);

    it('switch ON: the same-name + beat row is WARNED (still applied as new); a different beat is not', async () => {
      const { svc, prisma } = twin({ scratchCards: true, scratchOutletMapping: true, scratchOneRedemptionPerOutlet: true });
      const res: any = await svc.preview(CLIENT, 'camp1', FILE());
      expect(res.counts.new).toBe(2);
      expect(res.counts.rejected).toBe(0);
      expect(res.warnings).toHaveLength(1);
      expect(res.warnings[0]).toMatchObject({ outletCode: '900002' });
      expect(res.warnings[0].warnings).toContain(WARN);
      const q = prisma.scratchOutlet.findMany.mock.calls.find((c: any) => c[0].where.redemptions)[0].where;
      expect(q).toEqual({ clientId: 'pladisindia', campaignId: 'camp1', outletCode: '', nameKey: { in: ['ravi kirana'] }, redemptions: { some: { deletedAt: null } } });
    });

    it('switch OFF: no warning and no twin query', async () => {
      const { svc, prisma } = twin({ scratchCards: true, scratchOutletMapping: true });
      const res: any = await svc.preview(CLIENT, 'camp1', FILE());
      expect(res.warnings).toHaveLength(0);
      expect(prisma.scratchOutlet.findMany.mock.calls.some((c: any) => c[0].where.redemptions)).toBe(false);
    });
  });

  it('upload: a ref of an outlet Gifsy marked "same shop" is REJECTED (undo first)', async () => {
    const { svc, prisma } = on();
    prisma.scratchOutlet.findMany.mockImplementation(async ({ where }: any) => (where.id ? [{ ...blank, tdsSameAsOutletId: 'x1' }] : []));
    const res: any = await svc.preview(CLIENT, 'camp1', xlsx([['Outlet ID', 'New outlet ref'], ['55555', blank.id]]));
    expect(res.rejected[0].reasons.join()).toMatch(/same shop as another outlet/);
  });

  it('same-shop / undo are Gifsy-only (head office refused) and need a reason', async () => {
    const { svc } = on();
    await expect(svc.sameShop(CLIENT, 'camp1', blank.id, { outletCode: '12345', reason: 'same shop' })).rejects.toBeInstanceOf(ForbiddenException);
    await expect(svc.undoId(CLIENT, 'camp1', blank.id, { reason: 'wrong id' })).rejects.toBeInstanceOf(ForbiddenException);
    await expect(svc.sameShop(GIFSY, 'camp1', blank.id, { outletCode: '12345', reason: 'x' })).rejects.toThrow(/reason/);
  });

  it('same-shop: moves its 194R to X (carry-over SAME_SHOP, audited) and links the outlet to X; refuses an outlet with an ID', async () => {
    const { svc, prisma } = on();
    prisma.scratchOutlet.findFirst = jest.fn(async ({ where }: any) => (where.id ? { id: blank.id, outletCode: '', name: 'Ravi', tdsSameAsOutletId: null } : { id: 'x1', outletCode: '12345', name: 'Sharma' }));
    prisma.scratchOutlet.update = jest.fn(async () => ({}));
    prisma.offPortalPayment = { findMany: jest.fn(async () => []), updateMany: jest.fn() };
    prisma.offPortalPayee = { findMany: jest.fn(async () => []) };
    const res: any = await svc.sameShop(GIFSY, 'camp1', blank.id, { outletCode: '12345', reason: 'same shop, owner confirmed' });
    expect(res).toMatchObject({ sameShopAs: { outletCode: '12345' }, tds: { registerRows: 0 } });
    expect(prisma.scratchOutlet.update).toHaveBeenCalledWith({ where: { id: blank.id }, data: { tdsSameAsOutletId: 'x1' } });
    const audit = prisma.auditLog.createMany.mock.calls.flatMap((c: any) => c[0].data).find((d: any) => d.entityType === 'ScratchOutletTdsCarryOver');
    expect(audit).toMatchObject({ newValues: { kind: 'SAME_SHOP', outletCode: '12345' }, metadata: { sameAsOutletId: 'x1', reason: 'same shop, owner confirmed', actorRole: 'GIFSY_ADMIN', assumed: true } });
    prisma.scratchOutlet.findFirst = jest.fn(async () => ({ id: blank.id, outletCode: '777', name: 'R', tdsSameAsOutletId: null }));
    await expect(svc.sameShop(GIFSY, 'camp1', blank.id, { outletCode: '12345', reason: 'same shop' })).rejects.toThrow(/already has Outlet ID 777/);
  });

  it('undo wrong ID: reverses the latest carry-over and makes the outlet a no-ID outlet again; refused when the ID changed since', async () => {
    const { svc, prisma } = on();
    prisma.scratchOutlet.findFirst = jest.fn(async () => ({ id: blank.id, outletCode: '55555', tdsSameAsOutletId: null }));
    prisma.scratchOutlet.update = jest.fn(async () => ({}));
    prisma.auditLog.findFirst = jest.fn(async () => ({ id: 'a1', entityType: 'ScratchOutletTdsCarryOver', oldValues: { rows: [], payee: null }, newValues: { kind: 'ID_GIVEN', outletCode: '55555', outletCodeKey: '55555', payee: 'NONE' } }));
    prisma.offPortalPayment = { findMany: jest.fn(async () => []), updateMany: jest.fn(), count: jest.fn(async () => 0) };
    prisma.offPortalPayee = { findUnique: jest.fn(async () => null) };
    prisma.scratchCard = { findMany: jest.fn(async () => []) };
    const res: any = await svc.undoId(GIFSY, 'camp1', blank.id, { reason: 'head office typed the wrong ID' });
    expect(res).toMatchObject({ kind: 'ID_GIVEN', removedOutletId: '55555' });
    const upd = prisma.scratchOutlet.update.mock.calls[0][0];
    expect(upd.data.outletCode).toBe('');
    expect(upd.data.outletCodeKey).toMatch(/^~NO-ID~/);
    prisma.scratchOutlet.findFirst = jest.fn(async () => ({ id: blank.id, outletCode: '66666', tdsSameAsOutletId: null }));
    await expect(svc.undoId(GIFSY, 'camp1', blank.id, { reason: 'head office typed the wrong ID' })).rejects.toThrow(/now 66666, not 55555/);
    prisma.auditLog.findFirst = jest.fn(async () => ({ id: 'u1', entityType: 'ScratchOutletTdsCarryOverUndo', oldValues: {}, newValues: {} }));
    await expect(svc.undoId(GIFSY, 'camp1', blank.id, { reason: 'again please' })).rejects.toThrow(/Nothing to undo/);
  });

  it('B1: undo is REFUSED while other new outlets are marked "same shop" as this outlet (naming them)', async () => {
    const { svc, prisma } = on();
    prisma.scratchOutlet.findFirst = jest.fn(async () => ({ id: 'x1', outletCode: '12345', tdsSameAsOutletId: null }));
    prisma.scratchOutlet.findMany.mockImplementation(async ({ where }: any) => (where.tdsSameAsOutletId === 'x1' ? [{ id: 'n1', name: 'Ravi Kirana' }, { id: 'n2', name: null }] : []));
    prisma.scratchOutlet.update = jest.fn();
    await expect(svc.undoId(GIFSY, 'camp1', 'x1', { reason: 'wrong ID typed' })).rejects.toThrow('undo "same shop" for Ravi Kirana, ref n2 first');
    expect(prisma.scratchOutlet.update).not.toHaveBeenCalled();
    expect(prisma.scratchOutlet.findMany.mock.calls.find((c: any) => c[0].where.tdsSameAsOutletId)[0].where).toEqual({ clientId: 'pladisindia', tdsSameAsOutletId: 'x1' });
  });

  it('possible duplicates: same beat + similar names listed (non-blocking); switch OFF ⇒ 404', async () => {
    const { svc, prisma } = on();
    prisma.scratchOutlet.findMany.mockResolvedValue([
      { id: 'a', outletCode: '111', name: 'Sharma General Stores', beatName: 'Mon' },
      { id: 'b', outletCode: '', name: 'sharma  general store', beatName: 'mon ' },
      { id: 'c', outletCode: '333', name: 'Sharma General Stores', beatName: 'Tue' },
    ]);
    const res: any = await svc.duplicates(CLIENT, 'camp1');
    expect(res.pairs).toHaveLength(2);
    expect(res.pairs[0]).toMatchObject({ why: 'NAME_INSIDE_OTHER', a: { id: 'a' }, b: { id: 'b', noIdYet: true, newOutletRef: 'b' } });
    expect(res.pairs[1]).toMatchObject({ why: 'SAME_NAME_OTHER_BEAT', a: { id: 'a' }, b: { id: 'c' } }); // same name, another beat
    expect(res).toMatchObject({ outletsWithoutBeat: 0, beatMax: 500 });
    const off = makeService();
    await expect(off.svc.duplicates(CLIENT, 'camp1')).rejects.toBeInstanceOf(NotFoundException);
  });
});

describe('ScratchOutletsService — search: head of sales sees every mapped outlet (audit 2026-12-08)', () => {
  it('SALES_HO: mapped outlets of ANY rep (orphaned subtrees included), not only the downline', async () => {
    const { svc, prisma } = makeService();
    prisma.client.findUnique = jest.fn(async () => ({ features: { scratchCards: true, scratchOutletMapping: true } }));
    prisma.salesUser = {
      findFirst: jest.fn(async () => ({ id: 'su-ho', isActive: true })),
      findMany: jest.fn(async () => [{ id: 'su-ho', reportingToId: null, userId: 'u-s', isActive: true, deletedAt: null }]),
    };
    await svc.search({ ...SALES, role: 'SALES_HO' }, 'camp1', '');
    expect(prisma.scratchOutlet.findMany.mock.calls[0][0].where.mappedSalesUserId).toEqual({ not: null });
  });
});

describe('ScratchOutletsService — the campaign measure (scratch/measure.ts, owner 2026-12-17)', () => {
  it('list / lookup / search say how cumulativeCases reads: VALUE_INR when the campaign measures ₹, CASES by default', async () => {
    const { svc, prisma } = makeService();
    prisma.scratchCampaign.findFirst = jest.fn(async () => ({ ...CAMPAIGN, settings: { measure: 'VALUE_INR' } }));
    prisma.salesUser = { findFirst: jest.fn(async () => ({ id: 'su-s', isActive: true })), findMany: jest.fn(async () => []) };
    await expect(svc.list(CLIENT, 'camp1', {})).resolves.toMatchObject({ measure: 'VALUE_INR' });
    await expect(svc.lookup(SALES, 'camp1', '12345')).resolves.toMatchObject({ measure: 'VALUE_INR', cumulativeCases: '0' });
    await expect(svc.search(SALES, 'camp1', '   ')).resolves.toMatchObject({ measure: 'VALUE_INR' });
    const d = makeService();
    await expect(d.svc.list(CLIENT, 'camp1', {})).resolves.toMatchObject({ measure: 'CASES' });
    await expect(d.svc.lookup(SALES, 'camp1', '12345')).resolves.toMatchObject({ measure: 'CASES' });
  });
});
