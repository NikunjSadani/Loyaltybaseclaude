/**
 * Bulk allocation from the pool × REAL Postgres (re-audit B1, 2026-12-08). On the fully migrated schema:
 *   1. the partial unique index `scratch_allocations_campaignId_bulk_key_key` exists and is enforced (a second row with
 *      the same campaign + `bulk-` key is refused by the database even when the service is bypassed);
 *   2. two DIFFERENT actors allocating the SAME `bulk-` key at once (Promise.all) ⇒ exactly one movement, the pool
 *      drops once, the other call replays it;
 *   3. a bulk-key allocation (key lock → campaign FOR SHARE) and an ordinary single allocation (campaign FOR SHARE)
 *      running at the same time both finish (no deadlock);
 *   4. a whole small bulk run through the service — preview → confirm (real ExportRequest row) → the export KIND's run
 *      as the Downloads worker does it — allocates every row once; another user's later confirm of the same file is
 *      refused as already allocated and a direct allocate with the same row key replays (nothing moves twice).
 *
 * PGlite (WRE_PG_EMBEDDED=pglite) is ONE serialised session: (2) and (3) then run one after the other, so they prove the
 * campaign-wide replay + no hang, NOT real overlap — the same cases run truly in parallel in server mode
 * (WRE_PG_ADMIN_URL=postgresql://…@localhost:…/postgres). Each case says which mode it ran in.
 *
 * HOW TO RUN (never against a shared DB — the harness refuses non-localhost hosts and never reads DATABASE_URL):
 *   WRE_PG_EMBEDDED=pglite npx jest --config ./test/jest-e2e.json scratch-bulk-allocation --maxWorkers=1
 */
import { randomBytes, randomUUID } from 'node:crypto';
import { PassThrough } from 'node:stream';
import * as XLSX from 'xlsx';
import { PrismaClient } from '@prisma/client';
import type { ModuleRef } from '@nestjs/core';
import { PrismaService } from '../src/prisma/prisma.service';
import { ScratchAllocationService } from '../src/scratch/allocation/scratch-allocation.service';
import { ScratchBulkAllocationService } from '../src/scratch/allocation/bulk-allocation.service';
import { SCRATCH_BULK_ALLOCATION_EXPORT_KIND } from '../src/scratch/allocation/bulk-allocation.kind';
import { SCRATCH_BULK_ALLOCATION_KIND } from '../src/scratch/allocation/bulk-allocation.contract';
import { createXlsxStreamWriter } from '../src/common/xlsx-stream';
import type { ExportsService } from '../src/exports/exports.service';
import type { JwtPayload } from '../src/common/decorators/current-user.decorator';
import { DisposableDb, disposableMode, startDisposableDb } from './support/disposable-postgres';

jest.setTimeout(240_000);

const MODE = disposableMode();
const d = MODE ? describe : describe.skip;
const rid = () => randomBytes(4).toString('hex');
const SHA = (c: string) => c.repeat(64);

d(`Bulk allocation × real Postgres [${MODE ?? 'skipped'}]`, () => {
  let db: DisposableDb;
  let prisma: PrismaClient;
  let alloc: ScratchAllocationService;

  beforeAll(async () => {
    db = await startDisposableDb({ poolSize: 10 });
    prisma = db.prisma();
    alloc = new ScratchAllocationService(prisma as unknown as PrismaService);
    console.log(`[bulk-allocation] ${db.mode} database ${db.databaseName}: ${db.migrationsApplied} migrations applied`);
  });
  afterAll(async () => {
    if (db) await db.dispose();
  });

  /** A brand with N → A → X (+ Y under A), two head-office users, one live campaign, one club with `cards` pool cards. */
  async function world(cards = 10) {
    const t = `t${rid()}`;
    await prisma.client.create({
      data: {
        id: t, internalName: t, status: 'ACTIVE', onboardedAt: new Date(),
        branding: {}, features: { scratchCards: true }, approvalHierarchy: {}, notifications: {}, invoicing: {}, wallet: {},
      },
    });
    const lvl: Record<string, string> = {};
    for (const [i, code] of ['XSR', 'ASM', 'NSM'].entries()) {
      lvl[code] = (await prisma.salesHierarchyLevel.create({ data: { clientId: t, code, name: code, level: i + 1 } })).id;
    }
    const ids: Record<string, string> = {};
    const mk = async (key: string, parent: string | null, role: string, code: string) => {
      const userId = `u_${key}_${rid()}`;
      await prisma.user.create({ data: { id: userId, clientId: t, phone: `9${rid()}`, name: `Person ${key}`, role: role as never, status: 'ACTIVE' } });
      ids[key] = (await prisma.salesUser.create({ data: { clientId: t, userId, hierarchyLevelId: lvl[code], employeeCode: `E-${key}`, reportingToId: parent ? ids[parent] : null } })).id;
    };
    await mk('N', null, 'SALES_HO', 'NSM');
    await mk('A', 'N', 'SALES_ASM', 'ASM');
    await mk('X', 'A', 'SALES_ISR', 'XSR');
    await mk('Y', 'A', 'SALES_ISR', 'XSR');
    const ho = async (name: string): Promise<JwtPayload> => {
      const id = `u_ho_${rid()}`;
      await prisma.user.create({ data: { id, clientId: t, phone: `8${rid()}`, name, role: 'CLIENT_ADMIN', status: 'ACTIVE' } });
      return { sub: id, role: 'CLIENT_ADMIN', clientId: t, phone: '', name };
    };
    const admin1 = await ho('Hema');
    const admin2 = await ho('Ravi');
    const campaign = await prisma.scratchCampaign.create({
      data: {
        clientId: t, code: 'DIW', name: 'Diwali', cardPrefix: 'PL', createdById: admin1.sub, redemptionOn: true,
        startsAt: new Date(Date.now() - 86_400_000), endsAt: new Date(Date.now() + 86_400_000),
      },
    });
    const club = await prisma.scratchClub.create({ data: { clientId: t, campaignId: campaign.id, name: 'Gold', sortOrder: 1, minCases: 1, capPerOutlet: 6, hasCards: true } });
    const batch = await prisma.scratchStockBatch.create({
      data: { clientId: t, campaignId: campaign.id, source: 'EXCEL', fileName: 'cards.xlsx', lines: [], cardCount: cards, totalPaise: 0n, createdById: admin1.sub },
    });
    for (let i = 0; i < cards; i++) {
      await prisma.scratchCard.create({ data: { clientId: t, campaignId: campaign.id, clubId: club.id, stockBatchId: batch.id, cardNumber: `PL-${rid().toUpperCase()}${i}` } });
    }
    const inPool = () => prisma.scratchCard.count({ where: { clientId: t, campaignId: campaign.id, status: 'IN_POOL' } });
    return { t, ids, admin1, admin2, campaignId: campaign.id, clubId: club.id, inPool };
  }

  it('the partial unique index on (campaignId, idempotencyKey) WHERE key LIKE bulk-% exists and is enforced by the database', async () => {
    const idx = await prisma.$queryRaw<{ indexdef: string }[]>`SELECT indexdef FROM pg_indexes WHERE indexname = 'scratch_allocations_campaignId_bulk_key_key'`;
    expect(idx).toHaveLength(1);
    expect(idx[0].indexdef).toMatch(/UNIQUE INDEX/);
    expect(idx[0].indexdef).toMatch(/WHERE .*idempotencyKey.* ~~ 'bulk-%'/);

    const w = await world(4);
    const key = `bulk-${SHA('a')}-g0-r2`;
    await alloc.allocate(w.admin1, w.campaignId, { idempotencyKey: key, clubId: w.clubId, toSalesUserId: w.ids.X, count: 1 });
    // Bypass the service: a second row with the same campaign + bulk key from ANOTHER actor is refused by the index.
    await expect(
      prisma.scratchAllocation.create({
        data: { clientId: w.t, campaignId: w.campaignId, clubId: w.clubId, kind: 'ALLOCATE', toSalesUserId: w.ids.Y, count: 1, cardIds: [], actorUserId: w.admin2.sub, idempotencyKey: key },
      }),
    ).rejects.toMatchObject({ code: 'P2002' });
    // An ordinary (non-bulk) key is still per actor: the same key by another actor is allowed.
    const plain = `k-${randomUUID()}`;
    await alloc.allocate(w.admin1, w.campaignId, { idempotencyKey: plain, clubId: w.clubId, toSalesUserId: w.ids.X, count: 1 });
    await alloc.allocate(w.admin2, w.campaignId, { idempotencyKey: plain, clubId: w.clubId, toSalesUserId: w.ids.X, count: 1 });
    expect(await prisma.scratchAllocation.count({ where: { campaignId: w.campaignId, idempotencyKey: plain } })).toBe(2);
  });

  it(`two actors, the SAME bulk key, at once ⇒ exactly one movement, pool −count once, the other replays [${MODE}${MODE === 'pglite' ? ': serialised — proves the campaign-wide replay, not overlap' : ': truly parallel'}]`, async () => {
    const w = await world(10);
    const key = `bulk-${SHA('b')}-g0-r7`;
    const dto = { idempotencyKey: key, clubId: w.clubId, toSalesUserId: w.ids.X, count: 3 };
    const [r1, r2] = await Promise.all([alloc.allocate(w.admin1, w.campaignId, dto), alloc.allocate(w.admin2, w.campaignId, dto)]);
    expect([r1.replayed, r2.replayed].sort()).toEqual([false, true]);
    expect(r1.allocationId).toBe(r2.allocationId);
    expect(await prisma.scratchAllocation.count({ where: { campaignId: w.campaignId, idempotencyKey: key } })).toBe(1);
    expect(await w.inPool()).toBe(7);
    expect(await prisma.scratchCard.count({ where: { campaignId: w.campaignId, holderSalesUserId: w.ids.X } })).toBe(3);
  });

  it(`a bulk-key allocation (key lock → campaign lock) beside an ordinary allocation (campaign lock) — both finish, no deadlock [${MODE}]`, async () => {
    const w = await world(10);
    const runs = await Promise.all([
      alloc.allocate(w.admin1, w.campaignId, { idempotencyKey: `bulk-${SHA('c')}-g0-r2`, clubId: w.clubId, toSalesUserId: w.ids.X, count: 2 }),
      alloc.allocate(w.admin2, w.campaignId, { idempotencyKey: `k-${randomUUID()}`, clubId: w.clubId, toSalesUserId: w.ids.Y, count: 2 }),
      alloc.allocate(w.admin2, w.campaignId, { idempotencyKey: `bulk-${SHA('c')}-g0-r3`, clubId: w.clubId, toSalesUserId: w.ids.Y, count: 1 }),
      alloc.allocate(w.admin1, w.campaignId, { idempotencyKey: `k-${randomUUID()}`, clubId: w.clubId, toSalesUserId: w.ids.X, count: 1 }),
    ]);
    expect(runs.every((r) => !r.replayed)).toBe(true);
    expect(await w.inPool()).toBe(4);
  });

  it('B1 (only warn) on the real query: a row whose person + club already got cards from ANOTHER bulk file is listed — cards before, when, by whom — and stays allocatable', async () => {
    const w = await world(10);
    await alloc.allocate(w.admin1, w.campaignId, { idempotencyKey: `bulk-${SHA('e')}-g0-r2`, clubId: w.clubId, toSalesUserId: w.ids.X, count: 2 });
    await alloc.allocate(w.admin2, w.campaignId, { idempotencyKey: `bulk-${SHA('f')}-g0-r9`, clubId: w.clubId, toSalesUserId: w.ids.X, count: 1 });
    await alloc.allocate(w.admin1, w.campaignId, { idempotencyKey: `k-${randomUUID()}`, clubId: w.clubId, toSalesUserId: w.ids.Y, count: 1 }); // a screen allocation — not a bulk file
    const bulk = new ScratchBulkAllocationService(prisma as unknown as PrismaService, alloc, {} as ExportsService);
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([['Employee ID', 'Club', 'Number of cards'], ['E-X', 'Gold', 1], ['E-Y', 'Gold', 1]]), 'Allocations');
    const file = { buffer: XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }) as Buffer, originalname: 'more.xlsx' } as Express.Multer.File;
    const pv = await bulk.preview(w.admin1, w.campaignId, file);
    expect(pv.priorBulk.total).toBe(1);
    expect(pv.priorBulk.rows[0]).toMatchObject({ rowNumber: 2, employeeCode: 'E-X', clubName: 'Gold', cardsBefore: 3, lastBy: 'Ravi' });
    expect(pv.priorBulkWarning).toMatch(/WILL be allocated again/);
    expect(pv.canConfirm).toBe(true);
  });

  it('a whole bulk run: preview → confirm (real ExportRequest) → the export kind’s run ⇒ each row once; another user’s later confirm is refused and a direct allocate with the row key replays', async () => {
    const w = await world(20);
    const ps = prisma as unknown as PrismaService;
    // The Downloads queue, as ExportsService.request leaves it: one QUEUED export_requests row.
    const exportsSvc = {
      request: async (user: JwtPayload, kind: string, params: Record<string, unknown>) => {
        const r = await prisma.exportRequest.create({
          data: { clientId: user.clientId!, requestedById: user.sub, kind, params: params as never, actor: { role: user.role, clientId: user.clientId, assumed: false } as never, status: 'QUEUED' },
        });
        return { exportRequestId: r.id };
      },
    } as unknown as ExportsService;
    const bulk = new ScratchBulkAllocationService(ps, alloc, exportsSvc);
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(
      wb,
      XLSX.utils.aoa_to_sheet([
        ['Employee ID', 'Employee name (optional)', 'Club', 'Number of cards'],
        ['E-X', 'Person X', 'Gold', 4],
        ['e-y', '', 'gold', 3],
        ['E-NOPE', '', 'Gold', 1],
      ]),
      'Allocations',
    );
    const file = { buffer: XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }) as Buffer, originalname: 'alloc.xlsx' } as Express.Multer.File;

    const pv = await bulk.preview(w.admin1, w.campaignId, file);
    expect(pv.counts).toMatchObject({ ok: 2, rejected: 1, cards: 7, toAllocate: 2 });
    expect(pv.canConfirm).toBe(true);
    const q = await bulk.confirm(w.admin1, w.campaignId, { previewId: pv.previewId, fileSha256: pv.fileSha256 });
    expect(q.background).toBe(true);
    expect(await w.inPool()).toBe(20); // nothing moved by the request

    // The worker claims the request (as claimNextExport does) and runs the KIND.
    const token = randomUUID();
    await prisma.exportRequest.update({ where: { id: q.exportRequestId }, data: { status: 'RUNNING', claimToken: token, heartbeatAt: new Date(), attempts: 1 } });
    const req = await prisma.exportRequest.findUniqueOrThrow({ where: { id: q.exportRequestId } });
    const sink = new PassThrough();
    sink.resume();
    const out = createXlsxStreamWriter(sink);
    const params = SCRATCH_BULK_ALLOCATION_EXPORT_KIND.parseParams(req.params, w.admin1);
    const ran = await SCRATCH_BULK_ALLOCATION_EXPORT_KIND.run(
      { prisma: ps, moduleRef: { get: () => bulk } as unknown as ModuleRef, clientId: w.t, user: w.admin1, now: new Date(), requestId: req.id, claimToken: token },
      params,
      out,
    );
    await out.finish();
    expect(ran.rowCount).toBe(3); // 2 allocated + 1 not allocated
    expect(await w.inPool()).toBe(13);
    const keys = (await prisma.scratchAllocation.findMany({ where: { campaignId: w.campaignId }, select: { idempotencyKey: true } })).map((a) => a.idempotencyKey).sort();
    expect(keys).toHaveLength(2);
    expect(keys.every((k) => /^bulk-[0-9a-f]{64}-g0-r[23]$/.test(k))).toBe(true);
    const ticket = await prisma.auditLog.findUniqueOrThrow({ where: { id: q.runId } });
    expect(ticket.newValues).toMatchObject({ state: 'DONE', allocatedNow: 2, cardsAllocatedNow: 7, notApplied: 1 });

    // The request ends (the engine marks it READY), then ANOTHER head-office user uploads the same file.
    await prisma.exportRequest.update({ where: { id: req.id }, data: { status: 'READY' } });
    const pv2 = await bulk.preview(w.admin2, w.campaignId, file);
    expect(pv2.counts).toMatchObject({ toAllocate: 0, alreadyDone: 2 });
    expect(pv2.canConfirm).toBe(false);
    await expect(bulk.confirm(w.admin2, w.campaignId, { previewId: pv2.previewId, fileSha256: pv2.fileSha256 })).rejects.toThrow(/already allocated by an earlier run/);
    // …and a direct allocate with one of the run's row keys (another actor) replays — nothing moves twice.
    const again = await alloc.allocate(w.admin2, w.campaignId, { idempotencyKey: keys[0], clubId: w.clubId, toSalesUserId: w.ids.X, count: 4 });
    expect(again.replayed).toBe(true);
    expect(await w.inPool()).toBe(13);
    expect(await prisma.exportRequest.count({ where: { clientId: w.t, kind: SCRATCH_BULK_ALLOCATION_KIND } })).toBe(1);
  });
});
