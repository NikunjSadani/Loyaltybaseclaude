/**
 * Bulk allocation from the pool by Excel — service with an in-memory Prisma fake + a fake single-allocation service that
 * records movements under their idempotency keys like the real one (unique per campaign + actor + key, replay on reuse).
 * The real single-allocation SQL is proven on Postgres in test/scratch-allocation-concurrency.e2e-spec.ts.
 * Covers: roles + tenant, preview records, confirm → queued background run (single flight per campaign), the run
 * (S2 re-check, pool drained mid-run, closed mid-run, claim lost, requester gone, start window), B1 (cut-off →
 * re-preview → confirm: nothing double-allocated; deliberate re-apply only with the preview's token), progress, the
 * result workbook, and the export-kind wiring.
 */
import { ConflictException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { GUARDS_METADATA } from '@nestjs/common/constants';
import * as XLSX from 'xlsx';
import { PassThrough } from 'node:stream';
import {
  BULK_PREVIEW_ENTITY,
  BULK_RUN_ENTITY,
  ScratchBulkAllocationService,
} from './bulk-allocation.service';
import { ScratchBulkAllocationController } from './bulk-allocation.controller';
import { ScratchFeatureGuard } from '../scratch-feature.guard';
import { ROLES_KEY } from '../../common/decorators/roles.decorator';
import type { JwtPayload } from '../../common/decorators/current-user.decorator';
import { parseBulkAllocationSheet } from './bulk-allocation.rules';
import { SCRATCH_BULK_ALLOCATION_EXPORT_KIND, writeBulkAllocationWorkbook } from './bulk-allocation.kind';
import { parseBulkAllocationParams, SCRATCH_BULK_ALLOCATION_KIND } from './bulk-allocation.contract';
import { EXPORT_KINDS } from '../../exports/kinds';
import { EXPORT_WORKER_FEATURE_MODULES } from '../../exports/worker-feature-modules';
import { ScratchBulkAllocationWorkerModule } from './bulk-allocation-worker.module';
import { createXlsxStreamWriter } from '../../common/xlsx-stream';
import { setScratchApplyStopForTests } from '../payouts/scratch-apply-stop';

/* eslint-disable @typescript-eslint/no-explicit-any */

const T = 'pladisindia';
const u = (role: string, extra: Partial<JwtPayload> = {}): JwtPayload => ({ sub: `u-${role}`, role, clientId: T, phone: '', name: role, ...extra });
const ADMIN = u('CLIENT_ADMIN');
const NOW = Date.now();
const LIVE = { id: 'camp1', name: 'Diwali', code: 'DIW', redemptionOn: true, startsAt: new Date(NOW - 86_400_000), endsAt: new Date(NOW + 86_400_000) };
const HEAD = ['Employee ID', 'Employee name (optional)', 'Club', 'Number of cards'];

function xlsxBuf(rows: unknown[][]): Buffer {
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(rows), 'Allocations');
  return XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }) as Buffer;
}
const fileOf = (rows: unknown[][]) => ({ buffer: xlsxBuf(rows), originalname: 'alloc.xlsx' }) as Express.Multer.File;
const GOOD = [HEAD, ['E1', 'Asha', 'Gold', 5], ['e2', '', 'gold', 3], ['NOPE', '', 'Gold', 1]];

interface World {
  campaign: typeof LIVE;
  pool: number;
  audits: any[];
  allocations: { id: string; clientId: string; campaignId: string; actorUserId: string; idempotencyKey: string; clubId: string; toSalesUserId: string; count: number; createdAt: Date }[];
  exportRequests: any[];
  people: any[];
  users: Record<string, { status: string; role: string; clientId: string; name: string }>;
}

function makeWorld(): World {
  return {
    campaign: LIVE,
    pool: 100,
    audits: [],
    allocations: [],
    exportRequests: [],
    people: [
      { id: 'top', employeeCode: 'TOP', reportingToId: null, isActive: true, deletedAt: null, userId: 'x', user: { name: 'Top' } },
      { id: 'u1', employeeCode: 'E1', reportingToId: 'top', isActive: true, deletedAt: null, userId: 'y', user: { name: 'Asha' } },
      { id: 'u2', employeeCode: 'E2', reportingToId: 'u1', isActive: true, deletedAt: null, userId: 'z', user: { name: 'Bala' } },
    ],
    users: {
      'u-CLIENT_ADMIN': { status: 'ACTIVE', role: 'CLIENT_ADMIN', clientId: T, name: 'Head Office' },
      'u-GIFSY_ADMIN': { status: 'ACTIVE', role: 'GIFSY_ADMIN', clientId: 'gifsy', name: 'Gifsy Ops' },
      other: { status: 'ACTIVE', role: 'CLIENT_ADMIN', clientId: T, name: 'Other HO' },
    },
  };
}

const jsonPathOk = (row: any, w: any): boolean => {
  if (!w) return true;
  if (w.AND) return w.AND.every((x: any) => jsonPathOk(row, x));
  if (w.metadata?.path) return (row.metadata ?? {})[w.metadata.path[0]] === w.metadata.equals;
  return true;
};

function makePrisma(world: World) {
  let seq = 0;
  const auditMatch = (a: any, where: any) =>
    (!where.id || a.id === where.id) &&
    (!where.entityType || a.entityType === where.entityType) &&
    (!where.entityId || a.entityId === where.entityId) &&
    (!where.action || a.action === where.action) &&
    (!where.actorId || a.actorId === where.actorId) &&
    (!where.createdAt?.gte || a.createdAt >= where.createdAt.gte) &&
    jsonPathOk(a, where);
  const p: any = {
    scratchCampaign: { findFirst: jest.fn(async ({ where }: any) => (where.id === world.campaign.id && where.clientId === T ? world.campaign : null)) },
    client: { findUnique: jest.fn(async ({ where }: any) => (where.id === T ? { features: { scratchCards: true }, status: 'ACTIVE' } : null)) },
    scratchClub: { findMany: jest.fn(async ({ where }: any) => (where.clientId === T ? [{ id: 'c1', name: 'Gold' }, { id: 'c2', name: 'Silver' }] : [])) },
    scratchCard: { groupBy: jest.fn(async ({ where }: any) => (where.clientId === T ? [{ clubId: 'c1', _count: { _all: world.pool } }, { clubId: 'c2', _count: { _all: world.pool } }] : [])) },
    salesUser: {
      findMany: jest.fn(async ({ where }: any) => {
        if (where.clientId !== T) return [];
        if (where.employeeCode?.in) return world.people.filter((a) => where.employeeCode.in.map((s: string) => s.toUpperCase()).includes(a.employeeCode.toUpperCase()));
        if (where.id?.in) return world.people.filter((a) => where.id.in.includes(a.id));
        return world.people;
      }),
    },
    user: {
      findUnique: jest.fn(async ({ where }: any) => world.users[where.id] ?? null),
      findMany: jest.fn(async ({ where }: any) => (where.id.in as string[]).filter((id) => world.users[id]).map((id) => ({ id, name: world.users[id].name }))),
    },
    scratchAllocation: {
      findMany: jest.fn(async ({ where }: any) =>
        world.allocations
          .filter((a) => a.clientId === where.clientId && a.campaignId === where.campaignId && a.idempotencyKey.startsWith(where.idempotencyKey.startsWith))
          .map((a) => ({ ...a, club: { name: a.clubId === 'c1' ? 'Gold' : 'Silver' } })),
      ),
    },
    exportRequest: {
      findMany: jest.fn(async () => world.exportRequests),
      findFirst: jest.fn(async ({ where }: any) =>
        [...world.exportRequests].reverse().find(
          (r) =>
            (!where.id || r.id === where.id) &&
            (!where.clientId || r.clientId === where.clientId) &&
            (!where.kind || r.kind === where.kind) &&
            (!where.status || r.status === where.status) &&
            (!where.heartbeatAt?.gte || (r.heartbeatAt && r.heartbeatAt >= where.heartbeatAt.gte)) &&
            (!where.params?.path || r.params?.[where.params.path[0]] === where.params.equals),
        ) ?? null),
      findUnique: jest.fn(async ({ where }: any) => world.exportRequests.find((r) => r.id === where.id) ?? null),
    },
    auditLog: {
      create: jest.fn(async ({ data }: any) => {
        const row = { id: `aud${++seq}`, createdAt: new Date(), ...data };
        world.audits.push(row);
        return { id: row.id };
      }),
      findFirst: jest.fn(async ({ where, orderBy }: any) => {
        const hits = world.audits.filter((a) => auditMatch(a, where));
        return (orderBy ? hits.reverse() : hits)[0] ?? null;
      }),
      findUnique: jest.fn(async ({ where }: any) => world.audits.find((a) => a.id === where.id) ?? null),
      findMany: jest.fn(async ({ where }: any) => world.audits.filter((a) => auditMatch(a, where)).reverse()),
    },
    $queryRaw: jest.fn(async (strings: TemplateStringsArray, ...vals: any[]) => {
      const sql = strings.join('?');
      if (!sql.includes('FROM audit_logs a')) return [];
      const [entityType, entityId, clientId, fileKey] = vals;
      return world.audits
        .filter((a) => a.entityType === entityType && a.entityId === entityId && a.action === 'IMPORT' && a.metadata?.clientId === clientId && a.metadata?.fileKey === fileKey)
        .reverse()
        .map((a) => ({ id: a.id, at: a.createdAt, state: a.newValues?.state ?? null, generation: a.metadata?.generation != null ? String(a.metadata.generation) : null, cards: a.newValues?.cardsAllocatedNow != null ? String(a.newValues.cardsAllocatedNow) : null, exportRequestId: a.metadata?.exportRequestId ?? null }));
    }),
    $executeRaw: jest.fn(async (strings: TemplateStringsArray, ...vals: any[]) => {
      const sql = strings.join('?');
      if (sql.includes('"newValues" = COALESCE')) {
        const a = world.audits.find((x) => x.id === vals[1]);
        if (sql.includes('EXISTS (SELECT 1 FROM export_requests')) {
          const r = world.exportRequests.find((x) => x.id === vals[3]);
          if (!(r && r.status === 'RUNNING' && r.claimToken === vals[4])) return 0;
        }
        if (a) a.newValues = { ...(a.newValues ?? {}), ...JSON.parse(vals[0]) };
        return a ? 1 : 0;
      } else if (sql.includes("- 'rows' - 'ok'")) {
        for (const a of world.audits) if (a.entityType === vals[0] && a.entityId === vals[1] && a.createdAt < vals[2] && a.newValues?.rows) {
          const { rows: _r, ok: _o, ...rest } = a.newValues;
          a.newValues = rest;
        }
      } else if (sql.includes("'{exportRequestId}'")) {
        const a = world.audits.find((x) => x.id === vals[1]);
        if (a && a.metadata.exportRequestId == null) a.metadata = { ...a.metadata, exportRequestId: vals[0] };
      }
      return 1;
    }),
  };
  p.$transaction = jest.fn(async (fn: any) => fn(p));
  return p;
}

/** A single-allocation fake with the real key semantics (unique campaign+actor+key; replay on reuse). */
function makeAlloc(world: World) {
  let n = 0;
  return {
    allocate: jest.fn(async (user: JwtPayload, campaignId: string, dto: any) => {
      // Real semantics: a `bulk-` key is campaign-wide (any actor — re-audit B1); others are per user.
      const prior = world.allocations.find(
        (a) => a.campaignId === campaignId && a.idempotencyKey === dto.idempotencyKey && (dto.idempotencyKey.startsWith('bulk-') || a.actorUserId === user.sub),
      );
      if (prior) return { allocationId: prior.id, replayed: true, count: prior.count };
      if (world.pool < dto.count) throw new ConflictException(`The campaign pool has only ${world.pool} free Gold cards right now — ${dto.count} requested. Nothing was moved.`);
      world.pool -= dto.count;
      const a = { id: `al${++n}`, clientId: T, campaignId, actorUserId: user.sub, idempotencyKey: dto.idempotencyKey, clubId: dto.clubId, toSalesUserId: dto.toSalesUserId, count: dto.count, createdAt: new Date() };
      world.allocations.push(a);
      return { allocationId: a.id, replayed: false, count: dto.count };
    }),
  } as any;
}

/** The Downloads queue: request() records an export request (QUEUED); `claim` marks it RUNNING with a token. */
function makeExports(world: World) {
  let n = 0;
  return {
    request: jest.fn(async (user: JwtPayload, kind: string, params: any) => {
      parseBulkAllocationParams(params, user);
      const r = { id: `exp${++n}`, clientId: user.clientId, kind, params, status: 'QUEUED', claimToken: null as string | null, heartbeatAt: null as Date | null, createdAt: new Date(), error: null };
      world.exportRequests.push(r);
      return { exportRequestId: r.id };
    }),
  } as any;
}
const claim = (world: World, id: string, token = 'tok1') => {
  const r = world.exportRequests.find((x) => x.id === id)!;
  Object.assign(r, { status: 'RUNNING', claimToken: token, heartbeatAt: new Date() });
  return r;
};

function setup(world = makeWorld()) {
  FK_WORLD = world;
  const prisma = makePrisma(world);
  const alloc = makeAlloc(world);
  const exportsSvc = makeExports(world);
  const svc = new ScratchBulkAllocationService(prisma, alloc, exportsSvc);
  return { world, prisma, alloc, exportsSvc, svc };
}

async function previewConfirmRun(s: ReturnType<typeof setup>, rows = GOOD, user = ADMIN, accept?: string) {
  const pv = await s.svc.preview(user, 'camp1', fileOf(rows));
  const q = await s.svc.confirm(user, 'camp1', { previewId: pv.previewId, fileSha256: pv.fileSha256, ...(accept ? { acceptRepeatToken: accept } : {}) });
  const req = claim(s.world, q.exportRequestId);
  const params = req.params;
  const token = req.claimToken as string; // THIS attempt's claim
  return { pv, q, req, params, run: () => s.svc.runBackground(user, T, params, req.id, token) };
}

afterEach(() => setScratchApplyStopForTests(false));
let FK_WORLD: World | null = null;
/** The file identity the preview recorded (row keys use it, not the raw bytes' SHA). */
const fk = (pv: { previewId: string }) => FK_WORLD!.audits.find((a) => a.id === pv.previewId)!.metadata.fileKey as string;

describe('access + tenant', () => {
  it('only CLIENT_ADMIN / assumed GIFSY_ADMIN; MIS, SALES, GIFSY_STAFF, un-assumed Gifsy refused before any read', async () => {
    const s = setup();
    for (const user of [u('MIS_USER'), u('SALES_ASM'), u('GIFSY_STAFF', { assumed: true }), u('GIFSY_ADMIN')]) {
      await expect(s.svc.preview(user, 'camp1', fileOf(GOOD))).rejects.toBeInstanceOf(ForbiddenException);
      await expect(s.svc.template(user, 'camp1')).rejects.toBeInstanceOf(ForbiddenException);
      await expect(s.svc.confirm(user, 'camp1', { previewId: 'x', fileSha256: 'a'.repeat(64) })).rejects.toBeInstanceOf(ForbiddenException);
      await expect(s.svc.latest(user, 'camp1')).rejects.toBeInstanceOf(ForbiddenException);
    }
    expect(s.prisma.scratchCampaign.findFirst).not.toHaveBeenCalled();
    await expect(s.svc.preview(u('GIFSY_ADMIN', { assumed: true }), 'camp1', fileOf(GOOD))).resolves.toHaveProperty('previewId');
  });

  it('another tenant’s campaign / preview / run is never found', async () => {
    const s = setup();
    const other = u('CLIENT_ADMIN', { clientId: 'othertenant' });
    await expect(s.svc.preview(other, 'camp1', fileOf(GOOD))).rejects.toBeInstanceOf(NotFoundException);
    const pv = await s.svc.preview(ADMIN, 'camp1', fileOf(GOOD));
    s.world.audits[0].metadata.clientId = 'othertenant';
    await expect(s.svc.confirm(ADMIN, 'camp1', { previewId: pv.previewId, fileSha256: pv.fileSha256 })).rejects.toThrow(/not previewed here/);
    s.world.audits.push({ id: 'run-x', entityType: BULK_RUN_ENTITY, entityId: 'camp1', action: 'IMPORT', createdAt: new Date(), metadata: { clientId: 'othertenant' }, newValues: {} });
    await expect(s.svc.progress(ADMIN, 'camp1', 'run-x')).rejects.toBeInstanceOf(NotFoundException);
  });

  it('controller: ScratchFeatureGuard + pool-operator roles on every route; the export kind is registered + its worker module loaded', () => {
    expect(Reflect.getMetadata(GUARDS_METADATA, ScratchBulkAllocationController)).toContain(ScratchFeatureGuard);
    for (const m of ['template', 'preview', 'previewNotApplied', 'confirm', 'latest', 'progress'] as const) {
      expect(Reflect.getMetadata(ROLES_KEY, (ScratchBulkAllocationController.prototype as any)[m])).toEqual(['CLIENT_ADMIN', 'GIFSY_ADMIN']);
    }
    expect(EXPORT_KINDS.get(SCRATCH_BULK_ALLOCATION_KIND)).toBe(SCRATCH_BULK_ALLOCATION_EXPORT_KIND);
    expect(SCRATCH_BULK_ALLOCATION_EXPORT_KIND.access).toEqual({ roles: ['CLIENT_ADMIN', 'GIFSY_ADMIN'] }); // no permission ⇒ GIFSY_STAFF never
    expect(SCRATCH_BULK_ALLOCATION_EXPORT_KIND.isHeavy({} as any)).toBe(true);
    expect(EXPORT_WORKER_FEATURE_MODULES).toContain(ScratchBulkAllocationWorkerModule);
    expect(() => parseBulkAllocationParams({ campaignId: 'c', previewId: 'p', ticketId: 't', fileSha256: 'a'.repeat(64) }, u('GIFSY_ADMIN'))).toThrow();
    expect(() => parseBulkAllocationParams({ campaignId: 'c' }, ADMIN)).toThrow(/Allocate page/);
  });
});

describe('template', () => {
  it('Allocations sheet with the headers + a non-matching example row; How to fill; Clubs with pool stock', async () => {
    const { svc } = setup();
    const { buffer, filename } = await svc.template(ADMIN, 'camp1');
    expect(filename).toMatch(/^scratch-bulk-allocation-template-DIW-/);
    const wb = XLSX.read(buffer, { type: 'buffer' });
    expect(wb.SheetNames).toEqual(['Allocations', 'How to fill', 'Clubs']);
    const rows = XLSX.utils.sheet_to_json<unknown[]>(wb.Sheets.Allocations, { header: 1 });
    expect(rows[0]).toEqual(HEAD);
    expect(rows[1]).toEqual(['EXAMPLE-DELETE-ME', 'Example - delete this row', 'Gold', 10]);
    expect(XLSX.utils.sheet_to_json<unknown[]>(wb.Sheets.Clubs, { header: 1 })).toEqual([['Club', 'Cards in the pool now'], ['Gold', 100], ['Silver', 100]]);
    expect(parseBulkAllocationSheet(buffer).rows).toHaveLength(1);
  });

  it('every text the template writes is plain ASCII — no "�" (U+FFFD), em dash, curly apostrophe or arrow in any viewer', async () => {
    const { svc } = setup();
    const { buffer } = await svc.template(ADMIN, 'camp1');
    const wb = XLSX.read(buffer, { type: 'buffer' });
    const help = XLSX.utils.sheet_to_json<string[]>(wb.Sheets['How to fill'], { header: 1 }).map((r) => r[0]);
    expect(help).toHaveLength(12);
    expect(help[1]).toBe("1. One row per person and club. Employee ID = the person's ERP / employee code in the sales team, typed exactly as on record.");
    expect(help[2]).toBe('2. Employee name is optional - it is only checked against the record (a different name is shown as a warning).');
    expect(help[3]).toBe(`3. Club must be one of this campaign's clubs (see the "Clubs" sheet): Gold, Silver.`);
    expect(help[6]).toBe('6. The same person + club on two rows is refused (all such rows) - put one row with the total. Hidden or filtered rows are refused - unhide or delete them.');
    expect(help[7]).toBe('7. Delete the example row before uploading. Upload -> check the preview -> confirm within an hour. Nothing moves until you confirm.');
    for (const name of wb.SheetNames) {
      for (const row of XLSX.utils.sheet_to_json<unknown[]>(wb.Sheets[name], { header: 1 })) {
        for (const cell of row) if (typeof cell === 'string') expect(cell).toMatch(/^[\x20-\x7e]*$/);
      }
    }
  });
});

describe('preview', () => {
  it('classifies, stores the rows + OK set (actor, role, counts), moves nothing; warnings are their own list', async () => {
    const s = setup();
    const pv = await s.svc.preview(ADMIN, 'camp1', fileOf([...GOOD, ['E1', 'Somebody', 'Silver', 1]]));
    expect(pv.counts).toMatchObject({ ok: 3, rejected: 1, warnings: 1, cards: 9, toAllocate: 3, alreadyDone: 0 });
    expect(pv.canConfirm).toBe(true);
    expect(pv.previewValidMinutes).toBe(60);
    expect(pv.rejected[0]).toMatchObject({ rowNumber: 4, employeeCode: 'NOPE' });
    expect(pv.warnings).toEqual([expect.objectContaining({ rowNumber: 5, warning: expect.stringMatching(/differs/) })]);
    expect(pv.warningsTotal).toBe(1);
    expect(pv.repeat).toBeNull();
    const rec = s.world.audits[0];
    expect(rec).toMatchObject({ entityType: BULK_PREVIEW_ENTITY, entityId: 'camp1', actorId: 'u-CLIENT_ADMIN', metadata: { clientId: T, actorRole: 'CLIENT_ADMIN', generation: 0 } });
    expect(rec.newValues.ok).toEqual([
      { r: 2, u: 'u1', c: 'c1', n: 5 },
      { r: 3, u: 'u2', c: 'c1', n: 3 },
      { r: 5, u: 'u1', c: 'c2', n: 1 },
    ]);
    expect(s.alloc.allocate).not.toHaveBeenCalled();
  });

  it('pool shortage / closed campaign ⇒ cannot confirm, with the numbers', async () => {
    const s = setup();
    s.world.pool = 6;
    const pv = await s.svc.preview(ADMIN, 'camp1', fileOf(GOOD));
    expect(pv.canConfirm).toBe(false);
    expect(pv.blockers.join(' ')).toMatch(/Gold needs 8, the pool has 6 \(short by 2\)/);
    s.world.pool = 100;
    s.world.campaign = { ...LIVE, redemptionOn: false, endsAt: new Date(NOW - 1000) };
    const pc = await s.svc.preview(ADMIN, 'camp1', fileOf(GOOD));
    expect(pc.blockers[0]).toMatch(/Allocation and retrieval are closed: This campaign has ended/);
  });

  it('owner 2026-12-24: a switched-off campaign can be previewed, confirmed and run', async () => {
    const s = setup();
    s.world.campaign = { ...LIVE, redemptionOn: false };
    const pv = await s.svc.preview(ADMIN, 'camp1', fileOf(GOOD));
    expect(pv.blockers).toEqual([]);
    expect(pv.canConfirm).toBe(true);
    const { run } = await previewConfirmRun(s);
    await run();
    expect(s.alloc.allocate).toHaveBeenCalled();
  });
});

describe('confirm → background run', () => {
  it('confirm queues ONE background run (ticket QUEUED, 202 shape); nothing allocated by the request itself', async () => {
    const s = setup();
    const pv = await s.svc.preview(ADMIN, 'camp1', fileOf(GOOD));
    const q = await s.svc.confirm(ADMIN, 'camp1', { previewId: pv.previewId, fileSha256: pv.fileSha256 });
    expect(q).toMatchObject({ background: true, rowsToAllocate: 2 });
    expect(s.exportsSvc.request).toHaveBeenCalledWith(ADMIN, SCRATCH_BULK_ALLOCATION_KIND, expect.objectContaining({ campaignId: 'camp1', previewId: pv.previewId, ticketId: q.runId }));
    expect(s.alloc.allocate).not.toHaveBeenCalled();
    const ticket = s.world.audits.find((a) => a.id === q.runId);
    expect(ticket).toMatchObject({ action: 'IMPORT', entityType: BULK_RUN_ENTITY, newValues: { state: 'QUEUED' }, metadata: { exportRequestId: q.exportRequestId, generation: 0, actorRole: 'CLIENT_ADMIN' } });
  });

  it('S1: a second confirm on the campaign while one is queued / running is refused (409, honest text)', async () => {
    const s = setup();
    const pv = await s.svc.preview(ADMIN, 'camp1', fileOf(GOOD));
    await s.svc.confirm(ADMIN, 'camp1', { previewId: pv.previewId, fileSha256: pv.fileSha256 });
    const pv2 = await s.svc.preview(ADMIN, 'camp1', fileOf([HEAD, ['E1', '', 'Silver', 1]]));
    await expect(s.svc.confirm(ADMIN, 'camp1', { previewId: pv2.previewId, fileSha256: pv2.fileSha256 })).rejects.toThrow(/in progress .* may already have allocated rows/);
  });

  it('the run allocates every row through allocate() with file-stable keys; rejected rows listed; ticket DONE with counts', async () => {
    const s = setup();
    const { pv, q, run } = await previewConfirmRun(s);
    const r = await run();
    expect(s.alloc.allocate.mock.calls.map((c: any[]) => c[2])).toEqual([
      { idempotencyKey: `bulk-${fk(pv)}-g0-r2`, clubId: 'c1', toSalesUserId: 'u1', count: 5 },
      { idempotencyKey: `bulk-${fk(pv)}-g0-r3`, clubId: 'c1', toSalesUserId: 'u2', count: 3 },
    ]);
    expect(r).toMatchObject({ state: 'DONE', allocatedNow: 2, cardsAllocatedNow: 8, alreadyDone: 0 });
    expect(r.notApplied).toEqual([expect.objectContaining({ rowNumber: 4 })]);
    const p = await s.svc.progress(ADMIN, 'camp1', q.runId);
    expect(p).toMatchObject({ state: 'DONE', allocatedNow: 2, cardsAllocatedNow: 8, notAppliedTotal: 1 });
  });

  it('B1: a run cut off part-way → preview the same file again → confirm continues it; NOTHING is allocated twice', async () => {
    const s = setup();
    s.svc.partSize = 1;
    const rows = [HEAD, ['E1', '', 'Gold', 5], ['E2', '', 'Gold', 3], ['E1', '', 'Silver', 2]];
    const first = await previewConfirmRun(s, rows);
    // The claim is taken over after the first part ⇒ the run stops cleanly.
    let calls = 0;
    const orig = s.alloc.allocate.getMockImplementation();
    s.alloc.allocate.mockImplementation(async (...a: any[]) => {
      const res = await orig(...a);
      if (++calls === 1) first.req.claimToken = 'someone-else';
      return res;
    });
    const r1 = await first.run();
    expect(r1.state).toBe('STOPPED');
    expect(r1.allocatedNow).toBe(1);
    expect(r1.notApplied.filter((x) => /stopped \(it was taken over or stopped\)/.test(x.reason))).toHaveLength(2);
    first.req.status = 'FAILED'; // the attempt ended

    // Re-preview the SAME file: it says it was cut off, and only the remaining rows are to allocate.
    const pv2 = await s.svc.preview(ADMIN, 'camp1', fileOf(rows));
    expect(pv2.earlierRunsWarning).toMatch(/stopped part-way .*: 1 row already allocated/);
    expect(pv2.counts).toMatchObject({ toAllocate: 2, alreadyDone: 1 });
    expect(pv2.repeat).not.toBeNull();
    const q2 = await s.svc.confirm(ADMIN, 'camp1', { previewId: pv2.previewId, fileSha256: pv2.fileSha256 });
    const req2 = claim(s.world, q2.exportRequestId, 'tok2');
    const r2 = await s.svc.runBackground(ADMIN, T, req2.params, req2.id);
    expect(r2).toMatchObject({ state: 'DONE', allocatedNow: 2, alreadyDone: 1 });
    // Every row exactly once.
    expect(s.world.allocations.map((a) => a.idempotencyKey).sort()).toEqual([2, 3, 4].map((n) => `bulk-${fk(pv2)}-g0-r${n}`));
    expect(s.world.pool).toBe(100 - 10);
  });

  it('B1: a finished file confirmed again (another user too) allocates nothing; only the preview’s explicit token re-applies it', async () => {
    const s = setup();
    const first = await previewConfirmRun(s);
    await first.run();
    first.req.status = 'READY';
    const before = s.world.allocations.length;
    const other = u('CLIENT_ADMIN', { sub: 'other' });
    const pv = await s.svc.preview(other, 'camp1', fileOf(GOOD));
    expect(pv.earlierRunsWarning).toMatch(/already allocated .* allocates nothing more/);
    expect(pv.canConfirm).toBe(false);
    await expect(s.svc.confirm(other, 'camp1', { previewId: pv.previewId, fileSha256: pv.fileSha256 })).rejects.toThrow(/already allocated by an earlier run/);
    expect(s.world.allocations.length).toBe(before);
    // A made-up / stale token is refused.
    await expect(s.svc.confirm(other, 'camp1', { previewId: pv.previewId, fileSha256: pv.fileSha256, acceptRepeatToken: 'g1.0000000000000000' })).rejects.toThrow(/since your preview/);
    // The preview's own token: a NEW generation — allocated again, on purpose.
    const again = await s.svc.confirm(other, 'camp1', { previewId: pv.previewId, fileSha256: pv.fileSha256, acceptRepeatToken: pv.repeat!.token });
    const req = claim(s.world, again.exportRequestId, 'tok3');
    const r = await s.svc.runBackground(other, T, req.params, req.id);
    expect(r).toMatchObject({ state: 'DONE', generation: 1, allocatedNow: 2 });
    expect(s.world.allocations.slice(before).map((a) => a.idempotencyKey)).toEqual([`bulk-${fk(pv)}-g1-r2`, `bulk-${fk(pv)}-g1-r3`]);
    // The old token cannot be used twice.
    req.status = 'READY';
    await expect(s.svc.confirm(other, 'camp1', { previewId: pv.previewId, fileSha256: pv.fileSha256, acceptRepeatToken: pv.repeat!.token })).rejects.toThrow(/since your preview/);
  });

  it('B1: two actors running the SAME file + generation at once ⇒ every row allocated exactly once', async () => {
    const s = setup();
    const other = u('CLIENT_ADMIN', { sub: 'other' });
    const a = await previewConfirmRun(s);
    // A second confirm would be refused while the first is queued — simulate the race the guard must survive anyway:
    a.req.status = 'FAILED';
    const pvB = await s.svc.preview(other, 'camp1', fileOf(GOOD));
    const qB = await s.svc.confirm(other, 'camp1', { previewId: pvB.previewId, fileSha256: pvB.fileSha256 });
    a.req.status = 'RUNNING';
    const reqB = claim(s.world, qB.exportRequestId, 'tokB');
    const [ra, rb] = await Promise.all([a.run(), s.svc.runBackground(other, T, reqB.params, reqB.id)]);
    expect(s.world.allocations.map((x) => x.idempotencyKey).sort()).toEqual([`bulk-${fk(a.pv)}-g0-r2`, `bulk-${fk(a.pv)}-g0-r3`]);
    expect(s.world.pool).toBe(100 - 8);
    expect(ra.allocatedNow + rb.allocatedNow).toBe(2);
  });

  it('S1 (file identity): the same rows re-saved (different bytes, other names) are recognised as the same file', async () => {
    const s = setup();
    const first = await previewConfirmRun(s);
    await first.run();
    first.req.status = 'READY';
    const resaved = [HEAD, ['E1', 'Asha R.', 'GOLD', '5'], ['E2', 'Bala', 'gold', 3], ['NOPE', 'x', 'Gold', 1]];
    const pv = await s.svc.preview(ADMIN, 'camp1', fileOf(resaved));
    expect(pv.fileSha256).not.toBe(first.pv.fileSha256);
    expect(fk(pv)).toBe(fk(first.pv));
    expect(pv.counts).toMatchObject({ toAllocate: 0, alreadyDone: 2 });
    expect(pv.earlierRunsWarning).toMatch(/already allocated/);
  });

  it('S1: a stale worker (heartbeat lapsed, reclaimed) cannot mark the run STOPPED, and the campaign stays blocked while the new attempt beats', async () => {
    const s = setup();
    const { req, run, q } = await previewConfirmRun(s);
    // The engine reclaims the request for a new attempt (new token, fresh heartbeat) before the old worker runs on.
    Object.assign(req, { claimToken: 'tok-new', heartbeatAt: new Date() });
    // The OLD attempt (token tok1): its first write is refused, so it stops before allocating anything.
    await expect(run()).rejects.toThrow(/took over — this attempt made no changes/);
    expect(s.alloc.allocate).not.toHaveBeenCalled();
    const ticket = s.world.audits.find((a) => a.id === q.runId);
    expect(ticket.newValues.state).toBe('QUEUED'); // the stale attempt wrote nothing
    // Even if a ticket said STOPPED, a beating request of the campaign blocks the next confirm.
    ticket.newValues.state = 'STOPPED';
    const pv = await s.svc.preview(ADMIN, 'camp1', fileOf([HEAD, ['E1', '', 'Silver', 1]]));
    await expect(s.svc.confirm(ADMIN, 'camp1', { previewId: pv.previewId, fileSha256: pv.fileSha256 })).rejects.toThrow(/in progress/);
  });

  it('confirm timeout path: the ticket is written through the locked transaction — a timed-out transaction queues nothing', async () => {
    const s = setup();
    const pv = await s.svc.preview(ADMIN, 'camp1', fileOf(GOOD));
    const base = s.prisma.$transaction;
    s.prisma.$transaction = jest.fn(async (fn: any) => {
      // The transaction timed out: every statement through `tx` now fails, while the callback carries on.
      const dead = new Proxy(s.prisma, {
        get: (target, prop) =>
          prop === 'auditLog'
            ? { ...target.auditLog, create: jest.fn(async () => { throw new Error('Transaction already closed: timeout'); }) }
            : (target as any)[prop],
      });
      return fn(dead);
    });
    const before = s.world.audits.length;
    await expect(s.svc.confirm(ADMIN, 'camp1', { previewId: pv.previewId, fileSha256: pv.fileSha256 })).rejects.toThrow(/Transaction already closed/);
    expect(s.exportsSvc.request).not.toHaveBeenCalled();
    expect(s.world.audits.length).toBe(before); // no ticket
    s.prisma.$transaction = base;
  });

  it('S5: progress applies the start window (QUEUED past it ⇒ NOT_STARTED) and names who confirmed it', async () => {
    const s = setup();
    const pv = await s.svc.preview(ADMIN, 'camp1', fileOf(GOOD));
    const q = await s.svc.confirm(ADMIN, 'camp1', { previewId: pv.previewId, fileSha256: pv.fileSha256 });
    const t = s.world.audits.find((a) => a.id === q.runId);
    t.metadata.ticketExpiresAt = new Date(Date.now() - 1000).toISOString();
    // N1: while its export request is still QUEUED it is waiting — never "nothing was allocated".
    expect((await s.svc.progress(ADMIN, 'camp1', q.runId)).state).toBe('QUEUED');
    s.world.exportRequests.find((r) => r.id === q.exportRequestId)!.status = 'EXPIRED';
    s.world.exportRequests.find((r) => r.id === q.exportRequestId)!.error = null;
    const v = await s.svc.progress(u('CLIENT_ADMIN', { sub: 'other' }), 'camp1', q.runId);
    expect(v).toMatchObject({ state: 'NOT_STARTED', confirmedBy: 'Head Office', mine: false });
    expect(v.error).toMatch(/did not start within 60 minutes|stopped on an error/);
  });

  it('B1 (only warn): rows whose person + club already got cards from ANOTHER bulk file are listed (cards before, when, by whom) — and still allocated', async () => {
    const s = setup();
    const first = await previewConfirmRun(s, [HEAD, ['E1', '', 'Gold', 5]]);
    await first.run();
    first.req.status = 'READY';
    // A DIFFERENT file (edited + re-uploaded) naming E1/Gold again, plus a new row.
    const pv = await s.svc.preview(u('CLIENT_ADMIN', { sub: 'other' }), 'camp1', fileOf([HEAD, ['E1', '', 'Gold', 2], ['E2', '', 'Gold', 1]]));
    expect(pv.earlierRunsWarning).toBeNull(); // not the same file
    expect(pv.priorBulk.total).toBe(1);
    expect(pv.priorBulk.rows[0]).toMatchObject({ rowNumber: 2, employeeCode: 'E1', clubName: 'Gold', cardsBefore: 5, lastBy: 'Head Office' });
    expect(pv.priorBulkWarning).toMatch(/1 row of this file name someone who ALREADY received cards .* WILL be allocated again .* upload only the remaining rows/);
    expect(pv.canConfirm).toBe(true); // a warning, never a block
    const q = await s.svc.confirm(u('CLIENT_ADMIN', { sub: 'other' }), 'camp1', { previewId: pv.previewId, fileSha256: pv.fileSha256 });
    const req = claim(s.world, q.exportRequestId, 'tokP');
    const r = await s.svc.runBackground(u('CLIENT_ADMIN', { sub: 'other' }), T, req.params, req.id, 'tokP');
    expect(r.allocatedNow).toBe(2);
    expect(s.world.allocations.filter((a) => a.toSalesUserId === 'u1')).toHaveLength(2);
  });

  it('S1: an over-long count cell ("10 (for festival season)") is rejected with a reason and the file still confirms (no preview/confirm loop)', async () => {
    const s = setup();
    const pv = await s.svc.preview(ADMIN, 'camp1', fileOf([HEAD, ['E1', '', 'Gold', '10 (for festival season)'], ['E2', '', 'Gold', 2], ['X'.repeat(70), '', 'Gold', 1]]));
    expect(pv.rejected.find((x) => x.rowNumber === 2)!.reason).toMatch(/not a whole number/);
    expect(pv.rejected.find((x) => x.rowNumber === 4)!.reason).toMatch(/longer than 64 characters/);
    await expect(s.svc.confirm(ADMIN, 'camp1', { previewId: pv.previewId, fileSha256: pv.fileSha256 })).resolves.toHaveProperty('background', true);
  });

  it('S2: a RESUMED run counts rows its own earlier attempt allocated as THIS run’s, not as an "earlier run"', async () => {
    const s = setup();
    s.svc.partSize = 1;
    const { req, run, q } = await previewConfirmRun(s, [HEAD, ['E1', '', 'Gold', 5], ['E2', '', 'Gold', 3]]);
    let calls = 0;
    const orig = s.alloc.allocate.getMockImplementation();
    s.alloc.allocate.mockImplementation(async (...a: any[]) => {
      const res = await orig(...a);
      if (++calls === 1) req.claimToken = 'tok-resume'; // reclaimed after the first row
      return res;
    });
    await run(); // first attempt stops after row 2 (its writes after the claim loss are refused)
    const t = s.world.audits.find((a) => a.id === q.runId);
    expect(t.newValues.state).toBe('RUNNING');
    const r2 = await s.svc.runBackground(ADMIN, T, req.params, req.id, 'tok-resume');
    expect(r2).toMatchObject({ state: 'DONE', allocatedNow: 2, cardsAllocatedNow: 8, alreadyDone: 0 });
    expect(r2.applied.every((x) => !x.earlier)).toBe(true);
  });

  it('N1: a QUEUED export request of the campaign blocks the next confirm even when its ticket says otherwise', async () => {
    const s = setup();
    const pv = await s.svc.preview(ADMIN, 'camp1', fileOf(GOOD));
    const q = await s.svc.confirm(ADMIN, 'camp1', { previewId: pv.previewId, fileSha256: pv.fileSha256 });
    s.world.audits.find((a) => a.id === q.runId).newValues.state = 'DONE';
    const pv2 = await s.svc.preview(ADMIN, 'camp1', fileOf([HEAD, ['E1', '', 'Silver', 1]]));
    await expect(s.svc.confirm(ADMIN, 'camp1', { previewId: pv2.previewId, fileSha256: pv2.fileSha256 })).rejects.toThrow(/in progress/);
  });

  it('a run whose attempt FAILED before allocating anything neither blocks the campaign nor marks the file as allocated', async () => {
    const s = setup();
    const { req } = await previewConfirmRun(s);
    req.status = 'FAILED'; // ticket still QUEUED / RUNNING, nothing allocated
    const pv = await s.svc.preview(ADMIN, 'camp1', fileOf(GOOD));
    expect(pv.earlierRunsWarning).toBeNull();
    expect(pv.repeat).toBeNull();
    expect(pv.canConfirm).toBe(true);
    await expect(s.svc.confirm(ADMIN, 'camp1', { previewId: pv.previewId, fileSha256: pv.fileSha256 })).resolves.toHaveProperty('background', true);
  });

  it('S2: a row that changed since the preview is not allocated (listed); a newly-OK row is not allocated either', async () => {
    const s = setup();
    const { run } = await previewConfirmRun(s);
    s.world.people.find((p) => p.id === 'u2')!.isActive = false;
    s.world.people.push({ id: 'u9', employeeCode: 'NOPE', reportingToId: 'top', isActive: true, deletedAt: null, userId: 'q', user: { name: 'New' } });
    const r = await run();
    expect(r.allocatedNow).toBe(1);
    expect(r.notApplied.find((x) => x.rowNumber === 3)!.reason).toMatch(/^Changed since the preview: .*inactive/);
    expect(r.notApplied.find((x) => x.rowNumber === 4)!.reason).toMatch(/^Changed since the preview — not allocated/);
  });

  it('pool drained by a concurrent move mid-run: that row is listed with the server reason, the others apply', async () => {
    const s = setup();
    const { run } = await previewConfirmRun(s);
    s.world.pool = 6; // someone else took cards after the confirm
    const r = await run();
    expect(r.allocatedNow).toBe(1); // row 2 (5 cards) fits; row 3 (3 cards) does not
    expect(r.notApplied.find((x) => x.rowNumber === 3)!.reason).toMatch(/^Not allocated — The campaign pool has only 1 free Gold cards/);
  });

  it('campaign closing mid-run stops the rest loudly (STOPPED)', async () => {
    const s = setup();
    const { run } = await previewConfirmRun(s);
    s.alloc.allocate.mockImplementationOnce(async () => {
      throw new ConflictException('Allocation and retrieval are closed: This campaign is switched off.');
    });
    const r = await run();
    expect(s.alloc.allocate).toHaveBeenCalledTimes(1);
    expect(r).toMatchObject({ state: 'STOPPED', allocatedNow: 0 });
    expect(r.stoppedReason).toMatch(/Stopped — Allocation and retrieval are closed/);
    expect(r.notApplied.map((x) => x.rowNumber)).toEqual([2, 3, 4]);
  });

  it('worker shutting down before the first part ⇒ nothing allocated, STOPPED with the reason', async () => {
    const s = setup();
    const { run } = await previewConfirmRun(s);
    setScratchApplyStopForTests(true);
    const r = await run();
    expect(s.alloc.allocate).not.toHaveBeenCalled();
    expect(r.state).toBe('STOPPED');
    expect(r.notApplied.find((x) => x.rowNumber === 2)!.reason).toMatch(/shutting down/);
  });

  it('refusals: forged / other-tenant params, requester no longer active, run past its start window', async () => {
    const s = setup();
    const { params, req, q } = await previewConfirmRun(s);
    await expect(s.svc.runBackground(ADMIN, T, { ...params, previewId: 'other' }, req.id)).rejects.toThrow(/Allocate page/);
    await expect(s.svc.runBackground(u('CLIENT_ADMIN', { clientId: 'x' }), 'x', params, req.id)).rejects.toThrow();
    s.world.users['u-CLIENT_ADMIN'].status = 'INACTIVE';
    await expect(s.svc.runBackground(ADMIN, T, params, req.id)).rejects.toThrow(/can no longer allocate/);
    expect(s.alloc.allocate).not.toHaveBeenCalled();
    s.world.users['u-CLIENT_ADMIN'].status = 'ACTIVE';
    const t = s.world.audits.find((a) => a.id === q.runId);
    t.newValues.state = 'QUEUED';
    t.metadata.ticketExpiresAt = new Date(Date.now() - 1000).toISOString();
    await expect(s.svc.runBackground(ADMIN, T, params, req.id)).rejects.toThrow(/did not start within 60 minutes/);
  });

  it('a retry of a FINISHED run rebuilds the result — never allocates again', async () => {
    const s = setup();
    const { run } = await previewConfirmRun(s);
    await run();
    s.alloc.allocate.mockClear();
    const r = await run();
    expect(s.alloc.allocate).not.toHaveBeenCalled();
    expect(r).toMatchObject({ state: 'DONE', allocatedNow: 2 });
    expect(r.applied.map((x) => x.rowNumber)).toEqual([2, 3]);
  });

  it('refuses at confirm: expired preview, wrong file, shortage, closed', async () => {
    const s = setup();
    const pv = await s.svc.preview(ADMIN, 'camp1', fileOf(GOOD));
    await expect(s.svc.confirm(ADMIN, 'camp1', { previewId: pv.previewId, fileSha256: 'f'.repeat(64) })).rejects.toThrow(/not previewed here/);
    s.world.pool = 7;
    await expect(s.svc.confirm(ADMIN, 'camp1', { previewId: pv.previewId, fileSha256: pv.fileSha256 })).rejects.toThrow(/short by 1/);
    s.world.pool = 100;
    s.world.campaign = { ...LIVE, endsAt: new Date(NOW - 1000) };
    await expect(s.svc.confirm(ADMIN, 'camp1', { previewId: pv.previewId, fileSha256: pv.fileSha256 })).rejects.toThrow(/closed: This campaign has ended/);
    s.world.campaign = LIVE;
    s.world.audits[0].createdAt = new Date(Date.now() - 61 * 60_000);
    await expect(s.svc.confirm(ADMIN, 'camp1', { previewId: pv.previewId, fileSha256: pv.fileSha256 })).rejects.toThrow(/more than an hour old/);
    expect(s.exportsSvc.request).not.toHaveBeenCalled();
  });

  it('latest run after a reload; an export request that FAILED is shown as stopped, never "running"', async () => {
    const s = setup();
    const { q, req } = await previewConfirmRun(s);
    req.status = 'FAILED';
    req.error = 'The worker crashed.';
    const l = await s.svc.latest(ADMIN, 'camp1');
    expect(l.run).toMatchObject({ runId: q.runId, state: 'NOT_STARTED', error: 'The worker crashed.' });
  });
});

describe('result workbook', () => {
  it('Summary · Allocated · Not allocated — formula-like cells escaped', async () => {
    const sink = new PassThrough();
    const chunks: Buffer[] = [];
    sink.on('data', (b: Buffer) => chunks.push(b));
    const ended = new Promise((r) => sink.on('end', r));
    const out = createXlsxStreamWriter(sink);
    const n = await writeBulkAllocationWorkbook(
      {
        runId: 'r',
        campaign: { id: 'c', code: 'DIW', name: 'Diwali' },
        fileName: 'f.xlsx',
        state: 'DONE',
        generation: 0,
        rowsInFile: 2,
        allocatedNow: 1,
        cardsAllocatedNow: 5,
        alreadyDone: 0,
        stoppedReason: null,
        applied: [{ rowNumber: 2, employeeCode: 'E1', employeeName: 'Asha', clubName: 'Gold', count: 5, earlier: false }],
        notApplied: [{ rowNumber: 3, employeeCode: '=HYPERLINK("x")', employeeName: null, clubName: 'Gold', count: 1, reason: 'No one' }],
        notAppliedTotal: 2500,
      },
      out,
      new Date(),
    );
    await out.finish();
    await ended;
    expect(n).toBe(2);
    const wb = XLSX.read(Buffer.concat(chunks), { type: 'buffer' });
    expect(wb.SheetNames).toEqual(['Summary', 'Allocated', 'Not allocated']);
    const na = XLSX.utils.sheet_to_json<unknown[]>(wb.Sheets['Not allocated'], { header: 1 });
    expect(na[1][1]).toBe(`'=HYPERLINK("x")`);
    // S2: the Summary uses the stored COUNT and says the list was truncated.
    const sum = XLSX.utils.sheet_to_json<{ Item: string; Value: unknown }>(wb.Sheets.Summary);
    expect(sum.find((r) => r.Item === 'Rows not allocated')!.Value).toBe(2500);
    expect(String(sum.find((r) => r.Item === 'Not-allocated list')!.Value)).toMatch(/List truncated — .*2,499 more/);
  });
});
