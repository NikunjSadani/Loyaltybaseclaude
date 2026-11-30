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
import { ScratchOutletsModule } from './scratch-outlets.module';
import { ScratchFeatureGuard, SCRATCH_ASSUME_FIRST_MESSAGE, SCRATCH_MODULE_OFF_MESSAGE } from '../scratch-feature.guard';
import type { JwtPayload } from '../../common/decorators/current-user.decorator';

/* eslint-disable @typescript-eslint/no-explicit-any */

const GIFSY: JwtPayload = { sub: 'u-g', role: 'GIFSY_ADMIN', clientId: 'pladisindia', phone: '', name: 'G', assumed: true };
const SALES: JwtPayload = { sub: 'u-s', role: 'SALES_ISR', clientId: 'pladisindia', phone: '', name: 'S' };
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
    auditLog: { create: jest.fn(async () => ({})) },
    $executeRaw: jest.fn(async () => 1),
  };
  p.$transaction = jest.fn(async (fn: any) => fn(p));
  return p;
}

function makeService() {
  const prisma = makePrisma();
  return { svc: new ScratchOutletsService(prisma), prisma };
}

describe('ScratchOutletsService — access', () => {
  it('setup refuses a non-Gifsy role and an un-assumed Gifsy admin (same "assume a brand" message as the guard)', async () => {
    const { svc } = makeService();
    await expect(svc.template({ ...GIFSY, role: 'CLIENT_ADMIN' }, 'camp1')).rejects.toBeInstanceOf(ForbiddenException);
    await expect(svc.template({ ...GIFSY, assumed: false }, 'camp1')).rejects.toBeInstanceOf(BadRequestException);
    await expect(svc.template({ ...GIFSY, assumed: false }, 'camp1')).rejects.toThrow(SCRATCH_ASSUME_FIRST_MESSAGE);
  });

  it('the tenant flag is the shared ScratchFeatureGuard on BOTH controllers (404 + "not switched on" when off)', () => {
    for (const ctrl of [ScratchOutletsSetupController, ScratchOutletsLookupController]) {
      expect(Reflect.getMetadata(GUARDS_METADATA, ctrl)).toEqual([ScratchFeatureGuard]);
    }
    expect(Reflect.getMetadata('roles', ScratchOutletsSetupController)).toEqual(['GIFSY_ADMIN']);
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

  it('unknown outlet → exists:false, "not in list", with the format verdict', async () => {
    const { svc } = makeService();
    const res = await svc.lookup(SALES, 'camp1', 'AB1');
    expect(res).toMatchObject({ exists: false, inList: false, nameLocked: false, hasListMobile: false, format: { ok: false } });
    expect(res.format.reason).toMatch(/format/);
  });
});
