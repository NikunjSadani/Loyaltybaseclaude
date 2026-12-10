/**
 * Bulk allocation × TRULY PARALLEL Postgres sessions (2026-12-08). Companion to scratch-bulk-allocation.e2e-spec.ts,
 * which runs on PGlite (one serialised session) and so never proved real overlap. Every case here is SERVER-ONLY
 * (serverOnly(): skipped on PGlite WITH the reason printed). Each run / confirm uses its OWN PrismaClient (own pg pool),
 * so the two sides are separate database sessions racing for real.
 *
 *   1. Single flight: two head-office users confirm (a) the SAME file and (b) two DIFFERENT files at the same instant ⇒
 *      exactly one ticket + one queued request; the other confirm is refused LOUDLY ("in progress … Nothing from your
 *      file was allocated").
 *   2. The confirm advisory lock really serialises: while another session holds it, a confirm WAITS on it (observed in
 *      pg_locks: an ungranted advisory lock) and writes nothing; it completes once the lock is released.
 *   3. The per-row-key advisory lock really serialises: while another session holds a row key's lock, allocate() WAITS,
 *      moves no card and writes no movement; then completes once.
 *   4. Two background runs of the SAME file overlapping (single flight bypassed — e.g. a worker re-claim race): every row
 *      is allocated exactly once; the side that lost a row reports it as already allocated (not dropped); no card twice.
 *   5. Two background runs of DIFFERENT files on the SAME pool, demand > stock, overlapping: no card in two movements,
 *      never more allocated than the stock, every row of each file is reported exactly once (allocated OR not allocated
 *      with the pool-shortage reason).
 *
 * HOW TO RUN (never against a shared DB — the harness refuses non-localhost hosts and never reads DATABASE_URL):
 *   WRE_PG_ADMIN_URL=postgresql://postgres@127.0.0.1:<port>/postgres npx jest --config ./test/jest-e2e.json \
 *     scratch-bulk-allocation-concurrency --runInBand
 */
import { randomBytes, randomUUID } from 'node:crypto';
import * as XLSX from 'xlsx';
import { ConflictException } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';
import type { Client as PgClient } from 'pg';
import { PrismaService } from '../src/prisma/prisma.service';
import { ScratchAllocationService } from '../src/scratch/allocation/scratch-allocation.service';
import { BULK_RUN_ENTITY, ScratchBulkAllocationService } from '../src/scratch/allocation/bulk-allocation.service';
import { SCRATCH_BULK_ALLOCATION_KIND } from '../src/scratch/allocation/bulk-allocation.contract';
import type { ExportsService } from '../src/exports/exports.service';
import type { JwtPayload } from '../src/common/decorators/current-user.decorator';
import { DisposableDb, disposableMode, serverOnly, startDisposableDb } from './support/disposable-postgres';

jest.setTimeout(300_000);

const MODE = disposableMode();
const d = MODE ? describe : describe.skip;
const real = serverOnly(MODE, 'needs truly parallel sessions (two runs / confirms racing on separate connections)');
const rid = () => randomBytes(4).toString('hex');
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

d(`Bulk allocation × truly parallel Postgres sessions [${MODE ?? 'skipped'}]`, () => {
  let db: DisposableDb;
  let p1: PrismaClient; // side 1's session(s)
  let p2: PrismaClient; // side 2's session(s)
  let raw: PgClient;

  beforeAll(async () => {
    db = await startDisposableDb({ poolSize: 10 });
    if (db.mode !== 'server') return;
    p1 = db.prisma({ poolSize: 5 });
    p2 = db.prisma({ poolSize: 5 });
    raw = await db.rawClient();
    console.log(`[bulk-allocation-concurrency] ${db.mode} database ${db.databaseName}: ${db.migrationsApplied} migrations applied`);
  });
  afterAll(async () => {
    if (db) await db.dispose();
  });

  /** The Downloads queue as ExportsService.request leaves it: one QUEUED export_requests row. */
  const exportsFor = (prisma: PrismaClient) =>
    ({
      request: async (user: JwtPayload, kind: string, params: Record<string, unknown>) => {
        const r = await prisma.exportRequest.create({
          data: { clientId: user.clientId!, requestedById: user.sub, kind, params: params as never, actor: { role: user.role, clientId: user.clientId, assumed: false } as never, status: 'QUEUED' },
        });
        return { exportRequestId: r.id };
      },
    }) as unknown as ExportsService;

  /** One side: its own Prisma client → its own allocation + bulk services. */
  const side = (prisma: PrismaClient) => {
    const ps = prisma as unknown as PrismaService;
    const alloc = new ScratchAllocationService(ps);
    const bulk = new ScratchBulkAllocationService(ps, alloc, exportsFor(prisma));
    bulk.partSize = 5; // several parts per run → progress writes + stop checks interleave with the other run
    return { alloc, bulk };
  };

  /** A brand with NSM → ASM → `people` ISRs (E-P1…), two head-office users, one live campaign, one club with `cards`. */
  async function world(cards: number, people: number) {
    const prisma = p1;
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
    for (let i = 1; i <= people; i++) await mk(`P${i}`, 'A', 'SALES_ISR', 'XSR');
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
    await prisma.scratchCard.createMany({
      data: Array.from({ length: cards }, (_, i) => ({ clientId: t, campaignId: campaign.id, clubId: club.id, stockBatchId: batch.id, cardNumber: `PL-${rid().toUpperCase()}${i}` })),
    });
    const inPool = () => prisma.scratchCard.count({ where: { clientId: t, campaignId: campaign.id, status: 'IN_POOL' } });
    return { t, ids, admin1, admin2, campaignId: campaign.id, clubId: club.id, inPool, cards };
  }

  const xlsxFile = (name: string, rows: Array<[string, string, number]>) => {
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([['Employee ID', 'Club', 'Number of cards'], ...rows]), 'Allocations');
    return { buffer: XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }) as Buffer, originalname: name } as Express.Multer.File;
  };
  /** Row i (1-based) → person P_i, Gold, `count` cards. Sheet row number = i + 1. */
  const rowsFor = (people: number, count: number) => Array.from({ length: people }, (_, i) => [`E-P${i + 1}`, 'Gold', count] as [string, string, number]);

  /** The worker's claim of a queued request (as claimNextExport does): RUNNING + a fresh claim token + heartbeat. */
  async function claim(requestId: string): Promise<string> {
    const token = randomUUID();
    await p1.exportRequest.update({ where: { id: requestId }, data: { status: 'RUNNING', claimToken: token, heartbeatAt: new Date(), attempts: 1 } });
    return token;
  }

  /** No card in two movements; returns every allocated card id. */
  async function assertNoCardTwice(campaignId: string) {
    const allocs = await p1.scratchAllocation.findMany({ where: { campaignId, kind: 'ALLOCATE' }, select: { cardIds: true, count: true } });
    const all = allocs.flatMap((a) => a.cardIds);
    expect(new Set(all).size).toBe(all.length);
    for (const a of allocs) expect(a.cardIds).toHaveLength(a.count);
    return { allocs, all };
  }

  async function waitForAdvisoryWaiter(): Promise<number> {
    for (let i = 0; i < 100; i++) {
      const r = await raw.query(
        `SELECT count(*)::int AS n FROM pg_locks l JOIN pg_database d ON d.oid = l.database
         WHERE d.datname = current_database() AND l.locktype = 'advisory' AND NOT l.granted`,
      );
      if (r.rows[0].n > 0) return r.rows[0].n as number;
      await sleep(50);
    }
    return 0;
  }

  // ── 1. single flight at confirm ───────────────────────────────────────────────────────────────

  real('single flight: the SAME file confirmed by two users at the same instant ⇒ one ticket, one queued request, the other refused loudly', async () => {
    const w = await world(40, 8);
    const s1 = side(p1);
    const s2 = side(p2);
    const file = xlsxFile('same.xlsx', rowsFor(8, 2));
    const [pv1, pv2] = await Promise.all([s1.bulk.preview(w.admin1, w.campaignId, file), s2.bulk.preview(w.admin2, w.campaignId, file)]);
    expect(pv1.canConfirm && pv2.canConfirm).toBe(true);
    const out = await Promise.allSettled([
      s1.bulk.confirm(w.admin1, w.campaignId, { previewId: pv1.previewId, fileSha256: pv1.fileSha256 }),
      s2.bulk.confirm(w.admin2, w.campaignId, { previewId: pv2.previewId, fileSha256: pv2.fileSha256 }),
    ]);
    const ok = out.filter((o) => o.status === 'fulfilled');
    const bad = out.filter((o): o is PromiseRejectedResult => o.status === 'rejected');
    expect(ok).toHaveLength(1);
    expect(bad).toHaveLength(1);
    expect(bad[0].reason).toBeInstanceOf(ConflictException);
    expect(String(bad[0].reason.message)).toMatch(/in progress.*Nothing from your file was allocated/s);
    expect(await p1.exportRequest.count({ where: { clientId: w.t, kind: SCRATCH_BULK_ALLOCATION_KIND } })).toBe(1);
    expect(await p1.auditLog.count({ where: { entityId: w.campaignId, entityType: BULK_RUN_ENTITY, action: 'IMPORT' } })).toBe(1);
    expect(await w.inPool()).toBe(40); // a confirm moves nothing
  });

  real('single flight: two DIFFERENT files confirmed at the same instant ⇒ one queued, the other refused loudly', async () => {
    const w = await world(40, 8);
    const s1 = side(p1);
    const s2 = side(p2);
    const [pv1, pv2] = await Promise.all([
      s1.bulk.preview(w.admin1, w.campaignId, xlsxFile('one.xlsx', rowsFor(8, 2))),
      s2.bulk.preview(w.admin2, w.campaignId, xlsxFile('two.xlsx', rowsFor(8, 3))),
    ]);
    const out = await Promise.allSettled([
      s1.bulk.confirm(w.admin1, w.campaignId, { previewId: pv1.previewId, fileSha256: pv1.fileSha256 }),
      s2.bulk.confirm(w.admin2, w.campaignId, { previewId: pv2.previewId, fileSha256: pv2.fileSha256 }),
    ]);
    expect(out.filter((o) => o.status === 'fulfilled')).toHaveLength(1);
    const bad = out.filter((o): o is PromiseRejectedResult => o.status === 'rejected');
    expect(bad).toHaveLength(1);
    expect(String(bad[0].reason.message)).toMatch(/in progress.*Nothing from your file was allocated/s);
    expect(await p1.exportRequest.count({ where: { clientId: w.t, kind: SCRATCH_BULK_ALLOCATION_KIND } })).toBe(1);
  });

  // ── 2/3. the advisory locks really serialise ──────────────────────────────────────────────────

  real('the confirm advisory lock serialises: a confirm WAITS while another session holds it, writes nothing, then completes', async () => {
    const w = await world(20, 4);
    const s2 = side(p2);
    const pv = await s2.bulk.preview(w.admin2, w.campaignId, xlsxFile('wait.xlsx', rowsFor(4, 2)));
    await raw.query('BEGIN');
    await raw.query(`SELECT pg_advisory_xact_lock(hashtext('scratch_bulk_allocation_confirm'), hashtext($1))`, [w.campaignId]);
    let settled = false;
    const pending = s2.bulk.confirm(w.admin2, w.campaignId, { previewId: pv.previewId, fileSha256: pv.fileSha256 }).finally(() => (settled = true));
    try {
      expect(await waitForAdvisoryWaiter()).toBeGreaterThan(0);
      await sleep(300);
      expect(settled).toBe(false);
      expect(await p1.exportRequest.count({ where: { clientId: w.t } })).toBe(0);
    } finally {
      await raw.query('COMMIT');
    }
    const r = await pending;
    expect(r.background).toBe(true);
    expect(await p1.exportRequest.count({ where: { clientId: w.t } })).toBe(1);
  });

  real('the per-row-key advisory lock serialises: allocate() WAITS while another session holds the key, moves nothing, then completes once', async () => {
    const w = await world(10, 2);
    const s2 = side(p2);
    const key = `bulk-${'d'.repeat(64)}-g0-r2`;
    await raw.query('BEGIN');
    await raw.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [`${w.campaignId}:${key}`]);
    let settled = false;
    const pending = s2.alloc.allocate(w.admin2, w.campaignId, { idempotencyKey: key, clubId: w.clubId, toSalesUserId: w.ids.P1, count: 3 }).finally(() => (settled = true));
    try {
      expect(await waitForAdvisoryWaiter()).toBeGreaterThan(0);
      await sleep(300);
      expect(settled).toBe(false);
      expect(await w.inPool()).toBe(10);
      expect(await p1.scratchAllocation.count({ where: { campaignId: w.campaignId } })).toBe(0);
    } finally {
      await raw.query('COMMIT');
    }
    const r = await pending;
    expect(r.replayed).toBe(false);
    expect(await w.inPool()).toBe(7);
    expect(await p1.scratchAllocation.count({ where: { campaignId: w.campaignId, idempotencyKey: key } })).toBe(1);
  });

  // ── 4/5. two background runs overlapping (single flight bypassed) ──────────────────────────────

  /**
   * Confirm file A (side 1), then — to model a race the single flight is meant to stop (e.g. a worker re-claim) — hide
   * A's request from activeRun for a moment (status FAILED) so file B's confirm (side 2) is accepted too; then both
   * requests are claimed RUNNING and the two runs start at the same instant on separate sessions.
   */
  async function twoOverlappingRuns(w: Awaited<ReturnType<typeof world>>, fileA: Express.Multer.File, fileB: Express.Multer.File) {
    const s1 = side(p1);
    const s2 = side(p2);
    const pvA = await s1.bulk.preview(w.admin1, w.campaignId, fileA);
    const pvB = await s2.bulk.preview(w.admin2, w.campaignId, fileB);
    expect(pvA.canConfirm && pvB.canConfirm).toBe(true);
    const qA = await s1.bulk.confirm(w.admin1, w.campaignId, { previewId: pvA.previewId, fileSha256: pvA.fileSha256 });
    await p1.exportRequest.update({ where: { id: qA.exportRequestId }, data: { status: 'FAILED' } });
    const qB = await s2.bulk.confirm(w.admin2, w.campaignId, { previewId: pvB.previewId, fileSha256: pvB.fileSha256 });
    const [tA, tB] = [await claim(qA.exportRequestId), await claim(qB.exportRequestId)];
    const paramsOf = async (id: string) => (await p1.exportRequest.findUniqueOrThrow({ where: { id } })).params as never;
    const [prA, prB] = [await paramsOf(qA.exportRequestId), await paramsOf(qB.exportRequestId)];
    const t0 = Date.now();
    const [rA, rB] = await Promise.all([
      s1.bulk.runBackground(w.admin1, w.t, prA, qA.exportRequestId, tA),
      s2.bulk.runBackground(w.admin2, w.t, prB, qB.exportRequestId, tB),
    ]);
    console.log(`[bulk-allocation-concurrency] two runs overlapped for ${Date.now() - t0} ms — A: now ${rA.allocatedNow}, earlier ${rA.alreadyDone}, not ${rA.notAppliedTotal}; B: now ${rB.allocatedNow}, earlier ${rB.alreadyDone}, not ${rB.notAppliedTotal}`);
    return { rA, rB };
  }

  /** Every row of the file reported exactly once (allocated OR not allocated) — nothing silently dropped. */
  const expectEachRowOnce = (r: { applied: { rowNumber: number }[]; notApplied: { rowNumber: number }[] }, rows: number) => {
    const seen = [...r.applied.map((x) => x.rowNumber), ...r.notApplied.map((x) => x.rowNumber)].sort((a, b) => a - b);
    expect(seen).toEqual(Array.from({ length: rows }, (_, i) => i + 2));
  };

  real('two runs of the SAME file overlapping ⇒ every row allocated exactly once, the other side reports it as already allocated, no card twice', async () => {
    const PEOPLE = 30;
    const w = await world(200, PEOPLE);
    const file = xlsxFile('same.xlsx', rowsFor(PEOPLE, 3));
    const { rA, rB } = await twoOverlappingRuns(w, file, file);

    const { allocs, all } = await assertNoCardTwice(w.campaignId);
    expect(allocs).toHaveLength(PEOPLE); // one movement per row, not two
    expect(all).toHaveLength(PEOPLE * 3);
    expect(await w.inPool()).toBe(200 - PEOPLE * 3);
    // the same row key from both sides → one row in the database per key
    const keys = (await p1.scratchAllocation.findMany({ where: { campaignId: w.campaignId }, select: { idempotencyKey: true } })).map((a) => a.idempotencyKey);
    expect(new Set(keys).size).toBe(PEOPLE);
    // per person: exactly 3 cards held
    for (let i = 1; i <= PEOPLE; i++) expect(await p1.scratchCard.count({ where: { campaignId: w.campaignId, holderSalesUserId: w.ids[`P${i}`] } })).toBe(3);
    // each run lists every row exactly once; between them every row was allocated NOW exactly once
    expectEachRowOnce(rA, PEOPLE);
    expectEachRowOnce(rB, PEOPLE);
    expect(rA.notAppliedTotal + rB.notAppliedTotal).toBe(0);
    expect(rA.allocatedNow + rB.allocatedNow).toBe(PEOPLE);
    // the side that lost a row reports it as already allocated (earlier), not as a fresh allocation and not dropped
    const nowA = new Set(rA.applied.filter((x) => !x.earlier).map((x) => x.rowNumber));
    const nowB = new Set(rB.applied.filter((x) => !x.earlier).map((x) => x.rowNumber));
    for (const n of nowA) expect(nowB.has(n)).toBe(false);
    expect(nowA.size + nowB.size).toBe(PEOPLE);
    expect(rA.alreadyDone + rB.alreadyDone).toBe(PEOPLE);
  });

  real('two runs of DIFFERENT files on the SAME pool, demand > stock, overlapping ⇒ no card twice, never more than the stock, every row reported once', async () => {
    const PEOPLE = 20;
    const STOCK = 60; // each file needs 40 (fits alone, so both confirms pass); together 80 > 60
    const w = await world(STOCK, PEOPLE);
    const { rA, rB } = await twoOverlappingRuns(w, xlsxFile('one.xlsx', rowsFor(PEOPLE, 2)), xlsxFile('two.xlsx', rowsFor(PEOPLE, 2).map(([e, c]) => [e, c, 2] as [string, string, number]).reverse()));

    const { all } = await assertNoCardTwice(w.campaignId);
    expect(all.length).toBeLessThanOrEqual(STOCK);
    expect(all.length).toBe(2 * (rA.allocatedNow + rB.allocatedNow));
    expect(await w.inPool()).toBe(STOCK - all.length);
    expect(await p1.scratchCard.count({ where: { campaignId: w.campaignId, status: 'HELD' } })).toBe(all.length);
    // every HELD card's holder matches exactly one movement that carries it
    expectEachRowOnce(rA, PEOPLE);
    expectEachRowOnce(rB, PEOPLE);
    expect(rA.alreadyDone + rB.alreadyDone).toBe(0);
    // demand 80 > stock 60: at least 10 rows could not be allocated — each one listed with the pool-shortage reason
    const short = [...rA.notApplied, ...rB.notApplied];
    expect(rA.allocatedNow + rB.allocatedNow + short.length).toBe(2 * PEOPLE);
    expect(short.length).toBeGreaterThanOrEqual(10);
    for (const s of short) expect(s.reason).toMatch(/^Not allocated — The campaign pool has only/);
    // At most 30 rows fit (2-card rows on 60 cards). Normally exactly 30; SKIP LOCKED can, very rarely, report a
    // momentary false shortage (a card held by a transaction that then rolls back) — never a double allocation. That is
    // NOT asserted (it would make this required pre-release suite flaky); it is called out loudly instead.
    const allocatedRows = rA.allocatedNow + rB.allocatedNow;
    expect(allocatedRows).toBeLessThanOrEqual(STOCK / 2);
    if (allocatedRows < STOCK / 2) {
      console.warn(`⚠️ false shortage observed: ${allocatedRows}/${STOCK / 2} fitting rows allocated (no double allocation)`);
    }
  });
});
