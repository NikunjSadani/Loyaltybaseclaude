/**
 * WP7 — Wallet Reversal Engine × REAL Postgres concurrency (WALLET-REVERSAL-ENGINE-DESIGN.md §5, §6, §8, §13 WP7,
 * §15 T-e1..3 / T-pay3). MONEY code: every scenario ends by replaying the wallet's committed seq history through the
 * WP0 oracle (reversal-model.ts) and requiring an exact match (see support/wallet-oracle-check.ts).
 *
 * HOW TO RUN (never against a shared DB — the harness refuses non-localhost hosts and never reads DATABASE_URL):
 *   # real concurrency (the proof): any throw-away local Postgres ≥ 13, e.g.
 *   #   docker run --rm -d -p 55432:5432 -e POSTGRES_PASSWORD=wre postgres:16
 *   WRE_PG_ADMIN_URL=postgresql://postgres:wre@localhost:55432/postgres \
 *     npx jest --config ./test/jest-e2e.json wallet-reversal-concurrency --maxWorkers=1
 *   # suite self-check only (PGlite from node_modules in a child process, in-memory, SERIALISED — NOT concurrency evidence;
 *   #   storm + pool tests skip):
 *   WRE_PG_EMBEDDED=pglite npx jest --config ./test/jest-e2e.json wallet-reversal-concurrency --maxWorkers=1
 * Neither variable set → the whole suite is skipped.
 *
 * Races: with a real server each race is GATED — the test holds the wallet row lock (SELECT … FOR UPDATE on its own
 * connection), starts the operations one by one and waits until pg_stat_activity shows each blocked on a lock, then
 * releases. Every operation is therefore provably in flight at the same time, and the start order fixes the order
 * Postgres grants the lock, so both interleavings of every pair are exercised (and asserted to have happened).
 * Storm tests additionally fire many operations with no gate at all. On PGlite the same ops run serially in each order.
 *
 * One engine for every tenant since 2026-11-21 (the per-tenant LEGACY / SHADOW / V2 mode is retired). Scenarios run on
 * a plain tenant; the former LEGACY controls now run on a tenant that still carries a LEFTOVER
 * `program_settings.reversalEngine = 'LEGACY'` row, which must be ignored — same engine, same oracle-exact history.
 */
import { randomBytes } from 'node:crypto';
import { BadRequestException } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';
import type { Client } from 'pg';
import { PrismaService } from '../src/prisma/prisma.service';
import { TenantSettingsService } from '../src/tenant/tenant-settings.service';
import { WalletService } from '../src/wallet/wallet.service';
import { CreditsService } from '../src/credits/credits.service';
import { ReversalAction } from '../src/credits/dto/credits.dto';
import { SENT_TO_BANK_MESSAGE } from '../src/credits/payout-reversal-v2';
import type { JwtPayload } from '../src/common/decorators/current-user.decorator';
import {
  DisposableDb,
  disposableMode,
  serverOnly,
  startDisposableDb,
} from './support/disposable-postgres';
import {
  replayWalletThroughOracle,
  SEED_DEBT_REFERENCE,
} from './support/wallet-oracle-check';

jest.setTimeout(180_000);

const MODE = disposableMode();
const d = MODE ? describe : describe.skip;
/** Needs truly parallel sessions (real server) — a storm / pool test on serialised PGlite proves nothing. */
const itServer = serverOnly(MODE, 'a true race / storm needs parallel sessions — PGlite runs one serialised session, so it would prove nothing');

// ─── outcome helpers ────────────────────────────────────────────────────────────────────────────────────────────
type Outcome<T = unknown> =
  | { ok: true; value: T }
  | { ok: false; error: Error };
const settle = <T>(fn: () => Promise<T>): Promise<Outcome<T>> =>
  fn().then(
    (value) => ({ ok: true as const, value }),
    (error: Error) => ({ ok: false as const, error }),
  );
const oks = (os: Outcome[]) => os.filter((o) => o.ok).length;
const errs = (os: Outcome[]) =>
  os.filter((o): o is { ok: false; error: Error } => !o.ok).map((o) => o.error);
const rid = () => randomBytes(4).toString('hex');

d(
  `Wallet reversal engine × real Postgres concurrency (WP7) [${MODE ?? 'skipped'}]`,
  () => {
    let db: DisposableDb;
    let prisma: PrismaClient;
    let wallet: WalletService;
    let credits: CreditsService;
    let holder: Client | null = null; // holds the gate lock (server mode)
    let monitor: Client | null = null; // watches pg_stat_activity (server mode)

    beforeAll(async () => {
      db = await startDisposableDb({ poolSize: 40 }); // > any burst below: these scenarios test LOCKS, not pool size
      prisma = db.prisma();
      const ps = prisma as unknown as PrismaService;
      // The real TenantSettingsService in BOTH modes (reads program_settings — production behaviour). The credits
      // POINTS-reversal pause gate reads its switch through the CALLER's transaction (no nested pool connection), and
      // no wallet path reads a tenant setting any more (the engine mode is retired). See the pool test below.
      const tenantSettings = new TenantSettingsService(ps);
      wallet = new WalletService(ps, tenantSettings);
      // patchReversal (POINTS) only touches prisma + walletService; the other collaborators are never reached.
      credits = new CreditsService(
        ps,
        {} as never,
        {} as never,
        wallet,
        tenantSettings,
        {} as never,
        {} as never,
      );
      // The Gifsy approver every credits.service call acts as (gifsy() below) is a REAL user row: createReversal writes
      // the one-engine marker / payout audit rows with actorId = this user (audit_logs_actorId_fkey).
      await prisma.user.create({
        data: { id: 'wre-e2e-approver', clientId: 'gifsy', phone: '9000000001', name: 'WRE approver', role: 'GIFSY_ADMIN', status: 'ACTIVE' },
      });
      if (db.concurrent) {
        holder = await db.rawClient();
        monitor = await db.rawClient();
      }

      console.log(
        `[WP7] ${db.mode} database ${db.databaseName}: ${db.migrationsApplied} migrations applied`,
      );
    });

    afterAll(async () => {
      if (db) await db.dispose();
    });

    // ─── race machinery ────────────────────────────────────────────────────────────────────────────────────────────
    async function lockWaiters(): Promise<number> {
      const { rows } = await monitor!.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`,
      );
      return rows[0].n;
    }

    /**
     * Run `ops` against one wallet so that they genuinely overlap: hold the wallet row lock, start op i, wait until
     * i+1 sessions are blocked on a lock (minus ops that already finished — e.g. a pre-lock refusal), …, release.
     * PGlite (single session): run them serially in the given order.
     */
    async function race(
      walletId: string,
      ops: Array<() => Promise<unknown>>,
    ): Promise<Outcome[]> {
      if (!db.concurrent) {
        const out: Outcome[] = [];
        for (const op of ops) out.push(await settle(op));
        return out;
      }
      await holder!.query('BEGIN');
      await holder!.query('SELECT id FROM wallets WHERE id = $1 FOR UPDATE', [
        walletId,
      ]);
      const running: Promise<Outcome>[] = [];
      let done = 0;
      try {
        for (let i = 0; i < ops.length; i++) {
          running.push(
            settle(ops[i]).finally(() => {
              done += 1;
            }),
          );
          const deadline = Date.now() + 20_000;
          while ((await lockWaiters()) < i + 1 - done) {
            if (Date.now() > deadline)
              throw new Error(
                `race: op ${i} never blocked on a lock (waiters < ${i + 1 - done})`,
              );
            await new Promise((r) => setTimeout(r, 15));
          }
        }
      } finally {
        await holder!.query('COMMIT');
      }
      return Promise.all(running);
    }

    /** Ungated burst — real server only. */
    async function storm(
      ops: Array<() => Promise<unknown>>,
    ): Promise<Outcome[]> {
      return Promise.all(ops.map((op) => settle(op)));
    }

    // ─── fixtures ──────────────────────────────────────────────────────────────────────────────────────────────────
    /** 'V2' = a plain tenant; 'LEFTOVER_LEGACY' = one still carrying a retired reversalEngine='LEGACY' row (ignored). */
    type TenantKind = 'V2' | 'LEFTOVER_LEGACY';
    interface Tenant {
      clientId: string;
      kind: TenantKind;
      outletTypeId: string;
    }
    interface W {
      walletId: string;
      partnerId: string;
      outletCode: string;
    }
    interface Rev {
      id: string;
      batchId: string;
      points: number;
      fieldId: string;
      outletCode: string;
    }
    const FIELD = 'F-WRE';

    async function tenant(kind: TenantKind = 'V2'): Promise<Tenant> {
      const clientId = `wre-${kind.toLowerCase().replace('_', '-')}-${rid()}`;
      if (kind === 'LEFTOVER_LEGACY') {
        // a row written before the retirement — nothing may read it
        await prisma.programSetting.create({
          data: { clientId, settingKey: 'reversalEngine', settingValue: 'LEGACY' },
        });
      }
      const type = await prisma.outletType.create({
        data: { code: `WRE_${rid()}`, name: 'WRE e2e' },
      });
      return { clientId, kind, outletTypeId: type.id };
    }

    async function newWallet(
      t: Tenant,
      opts: { debt?: number } = {},
    ): Promise<W> {
      const outletCode = `O-${rid()}`;
      const partner = await prisma.channelPartner.create({
        data: {
          clientId: t.clientId,
          partnerCode: `P-${rid()}`,
          businessName: 'WRE',
          ownerName: 'WRE',
        },
      });
      const w = await prisma.wallet.create({ data: { partnerId: partner.id } });
      await prisma.outlet.create({
        data: {
          clientId: t.clientId,
          partnerId: partner.id,
          outletTypeId: t.outletTypeId,
          outletCode,
          name: outletCode,
          city: 'X',
          state: 'Y',
        },
      });
      if (opts.debt) await seedDebt(w.id, opts.debt);
      return { walletId: w.id, partnerId: partner.id, outletCode };
    }

    /**
     * A wallet as the WP6 backfill leaves a vendor-import negative wallet: seq 1 = the debt-creating debit,
     * B = −debt, D = debt (H = 0), movementSeq 1. (No runtime v2 path creates debt — only history does.)
     */
    async function seedDebt(walletId: string, debt: number): Promise<void> {
      await prisma.$transaction(async (tx) => {
        const lot = await tx.pointsLedger.create({
          data: {
            walletId,
            transactionType: 'ADJUST',
            points: -debt,
            remainingPoints: 0,
          },
        });
        await tx.walletTransaction.create({
          data: {
            walletId,
            transactionType: 'DEBIT_ADJUSTMENT',
            points: -debt,
            balanceBefore: 0,
            balanceAfter: -debt,
            balanceType: 'REDEEMABLE',
            referenceType: SEED_DEBT_REFERENCE,
            description: 'vendor import debt (seed)',
            seq: 1,
            pointsDelta: -debt,
            pointsLedgerId: lot.id,
          },
        });
        await tx.wallet.update({
          where: { id: walletId },
          data: { redeemablePoints: -debt, debtPoints: debt, movementSeq: 1 },
        });
      });
    }

    async function batch(
      t: Tenant,
      rows: Array<{ outletCode: string; amount: number }>,
    ): Promise<string> {
      const b = await prisma.creditBatch.create({
        data: {
          clientId: t.clientId,
          batchCode: `CB-${rid()}`,
          period: '2026-11',
          status: 'CONFIRMED',
          uploadedBy: 'wre-e2e',
          rows: rows.map((r) => ({
            outletId: r.outletCode,
            fieldId: FIELD,
            amount: r.amount,
            awardType: 'POINTS',
            status: 'OK',
          })),
        },
      });
      return b.id;
    }

    /** A credit-batch POINTS credit exactly as confirmBatch posts it (reversible → position on a tracked wallet). */
    function batchCredit(t: Tenant, w: W, batchId: string, amount: number) {
      return wallet.creditEarn(w.partnerId, t.clientId, amount, {
        referenceType: 'CREDIT_BATCH',
        referenceId: batchId,
        metadata: { fieldId: FIELD, outletCode: w.outletCode },
      });
    }

    /**
     * A CreditReversal row. NB: `credit_reversals_pending_unique` allows ONE PENDING_GIFSY reversal per (batch, outlet,
     * field) — a second one for the same credit must carry another status (the engine itself never reads the status).
     */
    async function reversal(
      t: Tenant,
      w: W,
      batchId: string,
      points: number,
      status: 'PENDING_GIFSY' | 'APPROVED' = 'PENDING_GIFSY',
    ): Promise<Rev> {
      const r = await prisma.creditReversal.create({
        data: {
          clientId: t.clientId,
          batchId,
          outletId: w.outletCode,
          outletName: w.outletCode,
          fieldId: FIELD,
          fieldName: 'WRE',
          period: '2026-11',
          awardType: 'POINTS',
          originalPaise: BigInt(points),
          requestedPaise: BigInt(points),
          requestedBy: 'wre-e2e',
          status,
          ...(status === 'APPROVED' ? { approvedPaise: BigInt(points) } : {}),
        },
      });
      return {
        id: r.id,
        batchId,
        points,
        fieldId: FIELD,
        outletCode: w.outletCode,
      };
    }

    /**
     * A POINTS reversal REQUESTED THE CURRENT WAY (one engine since 2026-11-21): CreditsService.createReversal →
     * createPointsReversalV2 — capped by the credit positions, and it writes the one-engine marker audit row that
     * patchReversal's approve REQUIRES (a reversal row without it is refused as "raised under the old reversal engine",
     * credits.service.ts RAISED_UNDER_OLD_ENGINE gate). Use this for every scenario that approves via credits.service;
     * `reversal()` (a bare row) is only for scenarios that drive the engine directly (engineApply / approve()).
     */
    async function raise(t: Tenant, w: W, batchId: string, points: number): Promise<Rev> {
      const r = await credits.createReversal(gifsy(t), batchId, {
        outletId: w.outletCode,
        outletName: w.outletCode,
        fieldId: FIELD,
        fieldName: 'WRE',
        awardType: 'POINTS',
        originalPaise: points,
        requestedPaise: points,
      });
      return { id: r.id, batchId, points, fieldId: FIELD, outletCode: w.outletCode };
    }

    /**
     * The §6 approve contract the credits service wraps around the engine: credit_batches row lock → guarded
     * PENDING_GIFSY → APPROVED flip (never twice) → reverseCreditBatchPoints (the one engine) → shortfall.
     */
    function approve(t: Tenant, r: Rev, opts: { batchLock?: boolean } = {}) {
      return prisma.$transaction(async (tx) => {
        if (opts.batchLock !== false)
          await tx.$queryRaw`SELECT id FROM credit_batches WHERE id = ${r.batchId} FOR UPDATE`;
        const claimed = await tx.creditReversal.updateMany({
          where: { id: r.id, status: 'PENDING_GIFSY' },
          data: {
            status: 'APPROVED',
            approvedPaise: BigInt(r.points),
            approvedBy: 'wre-e2e',
            approvedAt: new Date(),
          },
        });
        if (claimed.count !== 1)
          throw new BadRequestException('Reversal already processed');
        const res = await wallet.reverseCreditBatchPoints(tx, {
          clientId: t.clientId,
          batchId: r.batchId,
          outletCode: r.outletCode,
          fieldId: r.fieldId,
          creditReversalId: r.id,
          points: r.points,
        });
        if (res.shortfall > 0)
          await tx.creditReversal.update({
            where: { id: r.id },
            data: { shortfallPaise: BigInt(res.shortfall) },
          });
        return res;
      });
    }

    /** The v2 engine alone (no status flip), optionally under the credit_batches lock. */
    function engineApply(r: Rev, opts: { batchLock?: boolean } = {}) {
      return prisma.$transaction(async (tx) => {
        if (opts.batchLock)
          await tx.$queryRaw`SELECT id FROM credit_batches WHERE id = ${r.batchId} FOR UPDATE`;
        return wallet.applyCreditReversal(tx, {
          batchId: r.batchId,
          outletCode: r.outletCode,
          fieldId: r.fieldId,
          creditReversalId: r.id,
          points: r.points,
        });
      });
    }

    const gifsy = (t: Tenant): JwtPayload => ({
      sub: 'wre-e2e-approver',
      role: 'GIFSY_ADMIN',
      clientId: t.clientId,
      phone: '0',
      name: 'WRE',
    });
    const patchApprove = (t: Tenant, r: Rev) =>
      credits.patchReversal(gifsy(t), r.id, {
        action: ReversalAction.approve,
        approvedPaise: r.points,
      });

    function redeem(w: W, amount: number) {
      return wallet.debitRedeem(w.partnerId, amount, {
        referenceId: `RO-${rid()}`,
      });
    }

    /** Make the credit's own lot due, so the sweep picks it (no tenant has an expiry config → no other lot is due). */
    async function makeDue(ledgerId: string) {
      await prisma.pointsLedger.update({
        where: { id: ledgerId },
        data: { expiresAt: new Date(Date.now() - 60_000) },
      });
    }
    const sweep = () => wallet.expireDuePoints({ now: new Date() });

    // ─── state assertions ──────────────────────────────────────────────────────────────────────────────────────────
    async function expectOracle(walletId: string) {
      const rep = await replayWalletThroughOracle(prisma, walletId);
      expect(rep.mismatches).toEqual([]);
      return rep;
    }

    async function walletRow(walletId: string) {
      return prisma.wallet.findUniqueOrThrow({ where: { id: walletId } });
    }
    async function allocations(reversalId: string) {
      return prisma.creditReversalAllocation.findMany({
        where: { creditReversalId: reversalId },
      });
    }
    async function clawbackRows(walletId: string, reversalId: string) {
      return prisma.walletTransaction.findMany({
        where: {
          walletId,
          referenceType: 'CREDIT_REVERSAL',
          referenceId: reversalId,
        },
      });
    }
    async function minBalanceAfter(walletId: string) {
      const r = await prisma.walletTransaction.aggregate({
        where: { walletId },
        _min: { balanceAfter: true },
      });
      return r._min.balanceAfter ?? 0;
    }

    // ═══ T-e1 — concurrent credits on one wallet ══════════════════════════════════════════════════════════════════
    describe('T-e1 concurrent credits on one wallet', () => {
      const N = 12;
      const amounts = Array.from({ length: N }, (_, i) => 101 + i * 7); // distinct → the LEGACY chain is unambiguous

      it('V2, pristine wallet: seq 1..N contiguous, no gaps / dupes, B = Σ, one position per batch credit, = oracle', async () => {
        const t = await tenant('V2');
        const w = await newWallet(t);
        const b = await batch(t, [
          {
            outletCode: w.outletCode,
            amount: amounts.reduce((s, a) => s + a, 0),
          },
        ]);
        const out = await race(
          w.walletId,
          amounts.map(
            (a, i) => () =>
              i % 2 === 0
                ? batchCredit(t, w, b, a)
                : wallet.creditEarn(w.partnerId, t.clientId, a, {
                    description: 'manual',
                  }),
          ),
        );
        expect(errs(out)).toEqual([]);
        const rep = await expectOracle(w.walletId);
        const row = await walletRow(w.walletId);
        expect(row.movementSeq).toBe(N);
        expect(row.redeemablePoints).toBe(amounts.reduce((s, a) => s + a, 0));
        expect(row.debtPoints).toBe(0);
        expect(rep.kinds).toHaveLength(N);
        expect(
          await prisma.walletCreditPosition.count({
            where: { walletId: w.walletId },
          }),
        ).toBe(N / 2);
      });

      it('V2, wallet with debt 250: credits repay the debt first (Σ offsets = 250 whatever the order), = oracle', async () => {
        const t = await tenant('V2');
        const w = await newWallet(t, { debt: 250 });
        const b = await batch(t, [{ outletCode: w.outletCode, amount: 600 }]);
        const out = await race(
          w.walletId,
          Array.from({ length: 6 }, () => () => batchCredit(t, w, b, 100)),
        );
        expect(errs(out)).toEqual([]);
        await expectOracle(w.walletId);
        const row = await walletRow(w.walletId);
        expect([row.redeemablePoints, row.debtPoints, row.movementSeq]).toEqual(
          [350, 0, 7],
        );
        const pos = await prisma.walletCreditPosition.findMany({
          where: { walletId: w.walletId },
        });
        expect(pos.reduce((s, p) => s + p.offsetPoints, 0)).toBe(250);
        expect(pos.map((p) => p.offsetPoints).sort((a, b2) => a - b2)).toEqual([
          0, 0, 0, 50, 100, 100,
        ]);
      });

      itServer(
        'V2 storm: 30 ungated credits → seq contiguous, = oracle',
        async () => {
          const t = await tenant('V2');
          const w = await newWallet(t, { debt: 75 });
          const b = await batch(t, [
            { outletCode: w.outletCode, amount: 3000 },
          ]);
          const out = await storm(
            Array.from(
              { length: 30 },
              (_, i) => () => batchCredit(t, w, b, 50 + i),
            ),
          );
          expect(errs(out)).toEqual([]);
          await expectOracle(w.walletId);
          expect((await walletRow(w.walletId)).movementSeq).toBe(31);
        },
      );

      it('leftover reversalEngine=LEGACY row (ignored): the same engine — seq 1..N contiguous, B = Σ, one position per credit, = oracle', async () => {
        const t = await tenant('LEFTOVER_LEGACY');
        const w = await newWallet(t);
        const b = await batch(t, [
          {
            outletCode: w.outletCode,
            amount: amounts.reduce((s, a) => s + a, 0),
          },
        ]);
        const out = await race(
          w.walletId,
          amounts.map((a) => () => batchCredit(t, w, b, a)),
        );
        expect(errs(out)).toEqual([]);
        await expectOracle(w.walletId);
        const row = await walletRow(w.walletId);
        expect(row.redeemablePoints).toBe(amounts.reduce((s, a) => s + a, 0));
        expect(row.movementSeq).toBe(N);
        expect(
          await prisma.walletCreditPosition.count({ where: { walletId: w.walletId } }),
        ).toBe(N);
        if (db.concurrent) {
          const storm2 = await storm(
            amounts.map((a) => () => batchCredit(t, w, b, a + 1000)),
          );
          expect(errs(storm2)).toEqual([]);
          await expectOracle(w.walletId);
          expect((await walletRow(w.walletId)).movementSeq).toBe(2 * N);
        }
      });
    });

    // ═══ connection pool — production sizing ════════════════════════════════════════════════════════════════════
    describe('connection pool at production sizing', () => {
      /**
       * PrismaService builds `new Pool({ connectionString })` (pg default max 10) and Prisma's interactive-transaction
       * timeout defaults to 5 s. A read on `this.prisma` from inside a wallet transaction takes a SECOND pool
       * connection while the transaction (holding the wallet row lock) still holds its own; once ≥ pool-size wallet
       * transactions are in flight, the lock holder waits for a free connection that only its own lock-waiters can
       * release → every one of them times out (WP7 finding — it was the reversal-engine mode read). The mode is retired
       * (2026-11-21) and every wallet-path read goes through the caller's `tx` → expected GREEN; regression guard.
       */
      itServer(
        'pool 4, tx timeout 5 s: 6 concurrent credits on one wallet all complete',
        async () => {
          const small = db.prisma({ poolSize: 4, txTimeoutMs: 5_000 });
          const ps = small as unknown as PrismaService;
          const svc = new WalletService(ps, new TenantSettingsService(ps));
          const t = await tenant('LEFTOVER_LEGACY');
          const w = await newWallet(t);
          await holder!.query('BEGIN');
          await holder!.query(
            'SELECT id FROM wallets WHERE id = $1 FOR UPDATE',
            [w.walletId],
          );
          const running = Array.from({ length: 6 }, (_, i) =>
            settle(() =>
              svc.creditEarn(w.partnerId, t.clientId, 10 + i, {
                description: 'pool',
              }),
            ),
          );
          const deadline = Date.now() + 20_000;
          while ((await lockWaiters()) < 4 && Date.now() < deadline)
            await new Promise((r) => setTimeout(r, 15));
          await holder!.query('COMMIT'); // 4 transactions now hold all 4 connections, queued on the wallet lock
          const out = await Promise.all(running);
          expect(errs(out).map((e) => e.message)).toEqual([]);
          expect((await walletRow(w.walletId)).redeemablePoints).toBe(
            10 + 11 + 12 + 13 + 14 + 15,
          );
        },
      );
    });

    // ═══ T-e2 — reversal vs redemption racing ═════════════════════════════════════════════════════════════════════
    describe('T-e2 reversal vs redemption racing', () => {
      /**
       * T-c: −100, E +500 (B 400, O_E 100), then redeem 400 ∥ reverse E 500. Reversal first → B −100, D 100 (the redeem is
       * refused). Redeem first → the 400 were spent: owner decision 2026-11-19 books them as debt → B −500, D 500.
       */
      it.each([['redeem first'], ['reversal first']])(
        'V2 debt wallet (T-c), %s: = oracle; what was spent first is owed as debt (owner 2026-11-19)',
        async (order) => {
          const t = await tenant('V2');
          const w = await newWallet(t, { debt: 100 });
          const b = await batch(t, [{ outletCode: w.outletCode, amount: 500 }]);
          await batchCredit(t, w, b, 500);
          const r = await reversal(t, w, b, 500);
          const ops = [() => redeem(w, 400), () => approve(t, r)];
          const out = await race(
            w.walletId,
            order === 'redeem first' ? ops : [ops[1], ops[0]],
          );
          const [redeemOut, approveOut] =
            order === 'redeem first' ? out : [out[1], out[0]];

          expect(approveOut.ok).toBe(true); // the reversal always goes through (debt if needed)
          const rep = await expectOracle(w.walletId);
          const row = await walletRow(w.walletId);
          const [alloc] = await allocations(r.id);
          const redeemedFirst =
            rep.kinds.indexOf('REDEEM') >= 0 &&
            rep.kinds.indexOf('REDEEM') < rep.kinds.indexOf('REVERSAL');
          if (db.concurrent)
            expect(redeemedFirst).toBe(order === 'redeem first'); // the gate fixed the lock order
          if (redeemedFirst) {
            expect(redeemOut.ok).toBe(true);
            expect([row.redeemablePoints, row.debtPoints]).toEqual([-500, 500]);
            expect([
              alloc.debtRestored,
              alloc.recovered,
              alloc.owed,
              alloc.overReversalDebt,
              alloc.shortfall,
            ]).toEqual([100, 0, 400, true, 0]);
          } else {
            expect(redeemOut.ok).toBe(false); // B −100 < 400 — refused under the lock, never overdrawn
            expect([row.redeemablePoints, row.debtPoints]).toEqual([-100, 100]);
            expect([
              alloc.debtRestored,
              alloc.recovered,
              alloc.owed,
              alloc.overReversalDebt,
              alloc.shortfall,
            ]).toEqual([100, 400, 0, false, 0]);
          }
          // never below the no-new-debt floor −(D0 + O_E) = −100 except by the part owed
          expect(await minBalanceAfter(w.walletId)).toBeGreaterThanOrEqual(-100 - alloc.owed);
          const cr = await prisma.creditReversal.findUniqueOrThrow({
            where: { id: r.id },
          });
          expect(Number(cr.shortfallPaise)).toBe(0); // nothing written off
        },
      );

      it.each([['redeem first'], ['reversal first']])(
        'V2 never-negative wallet, %s: reversal first → B 0 (redeem refused); redeem first → the spent 400 owed as debt (owner 2026-11-19)',
        async (order) => {
          const t = await tenant('V2');
          const w = await newWallet(t);
          const b = await batch(t, [{ outletCode: w.outletCode, amount: 500 }]);
          await batchCredit(t, w, b, 500);
          const r = await reversal(t, w, b, 500);
          const ops = [() => redeem(w, 400), () => approve(t, r)];
          const out = await race(
            w.walletId,
            order === 'redeem first' ? ops : [ops[1], ops[0]],
          );
          expect(out.filter((o) => o.ok).length).toBeGreaterThanOrEqual(1);
          await expectOracle(w.walletId);
          const row = await walletRow(w.walletId);
          const [alloc] = await allocations(r.id);
          const redeemed = out.filter((o) => o.ok).length === 2;
          expect([row.redeemablePoints, row.debtPoints]).toEqual(redeemed ? [-400, 400] : [0, 0]);
          expect([alloc.recovered, alloc.owed, alloc.shortfall]).toEqual(redeemed ? [100, 400, 0] : [500, 0, 0]);
          if (db.concurrent) expect(redeemed).toBe(order === 'redeem first');
          expect(await minBalanceAfter(w.walletId)).toBeGreaterThanOrEqual(-alloc.owed);
        },
      );

      itServer(
        'V2 storm: 8 × redeem 100 ∥ reverse 1000 on a +1000 wallet → Σ redeemed + recovered = 1000, the redeemed part owed as debt (owner 2026-11-19), = oracle',
        async () => {
          const t = await tenant('V2');
          const w = await newWallet(t);
          const b = await batch(t, [
            { outletCode: w.outletCode, amount: 1000 },
          ]);
          await batchCredit(t, w, b, 1000);
          const r = await reversal(t, w, b, 1000);
          const out = await storm([
            ...Array.from({ length: 8 }, () => () => redeem(w, 100)),
            () => approve(t, r),
          ]);
          expect(out[8].ok).toBe(true);
          await expectOracle(w.walletId);
          const [alloc] = await allocations(r.id);
          expect(oks(out.slice(0, 8)) * 100 + alloc.recovered).toBe(1000);
          // what was redeemed before the reversal is owed; no redemption gets through after it (B ≤ 0)
          expect(alloc.owed).toBe(1000 - alloc.recovered);
          const row = await walletRow(w.walletId);
          expect([row.redeemablePoints, row.debtPoints]).toEqual([-alloc.owed, alloc.owed]);
          expect(await minBalanceAfter(w.walletId)).toBeGreaterThanOrEqual(-alloc.owed);
        },
      );

      it.each([['redeem first'], ['reversal first']])(
        'leftover-LEGACY-row tenant (ignored), never-negative wallet, %s: what was redeemed first is owed as debt — never written off; = oracle',
        async (order) => {
          const t = await tenant('LEFTOVER_LEGACY');
          const w = await newWallet(t);
          const b = await batch(t, [{ outletCode: w.outletCode, amount: 500 }]);
          await batchCredit(t, w, b, 500);
          const r = await reversal(t, w, b, 500);
          const ops = [() => redeem(w, 400), () => approve(t, r)];
          const out = await race(
            w.walletId,
            order === 'redeem first' ? ops : [ops[1], ops[0]],
          );
          const [redeemOut, approveOut] =
            order === 'redeem first' ? out : [out[1], out[0]];
          expect(approveOut.ok).toBe(true);
          await expectOracle(w.walletId);
          const row = await walletRow(w.walletId);
          const [alloc] = await allocations(r.id);
          if (redeemOut.ok) {
            // 400 spent before the reversal: 100 recovered, 400 owed (owner 2026-11-19), nothing written off
            expect([row.redeemablePoints, row.debtPoints]).toEqual([-400, 400]);
            expect([alloc.recovered, alloc.owed, alloc.shortfall]).toEqual([100, 400, 0]);
          } else {
            expect([row.redeemablePoints, row.debtPoints]).toEqual([0, 0]);
            expect([alloc.recovered, alloc.owed, alloc.shortfall]).toEqual([500, 0, 0]);
          }
          const cr = await prisma.creditReversal.findUniqueOrThrow({
            where: { id: r.id },
          });
          expect(Number(cr.shortfallPaise ?? 0n)).toBe(0);
          if (db.concurrent)
            expect(redeemOut.ok).toBe(order === 'redeem first');
        },
      );
    });

    // ═══ T-e3 — double approval of the same reversal ══════════════════════════════════════════════════════════════
    describe('T-e3 double approval of the same reversal → exactly one allocation', () => {
      it.each([['with the batch lock'], ['flip only (no batch lock)']])(
        'V2 debt wallet, 4 concurrent approvals %s',
        async (variant) => {
          const t = await tenant('V2');
          const w = await newWallet(t, { debt: 100 });
          const b = await batch(t, [{ outletCode: w.outletCode, amount: 500 }]);
          await batchCredit(t, w, b, 500);
          const r = await reversal(t, w, b, 300);
          const batchLock = variant === 'with the batch lock';
          const out = await race(
            w.walletId,
            Array.from({ length: 4 }, () => () => approve(t, r, { batchLock })),
          );
          expect(oks(out)).toBe(1);
          expect(
            errs(out).every((e) => /already processed/.test(e.message)),
          ).toBe(true);
          const allocs = await allocations(r.id);
          expect(allocs).toHaveLength(1);
          expect([
            allocs[0].debtRestored,
            allocs[0].recovered,
            allocs[0].shortfall,
          ]).toEqual([100, 200, 0]);
          expect(await clawbackRows(w.walletId, r.id)).toHaveLength(1);
          await expectOracle(w.walletId);
          expect([
            (await walletRow(w.walletId)).redeemablePoints,
            (await walletRow(w.walletId)).debtPoints,
          ]).toEqual([100, 100]);
        },
      );

      it('V2 engine alone (no status flip): 3 concurrent applyCreditReversal with one id → the (reversal, position) unique index admits one', async () => {
        const t = await tenant('V2');
        const w = await newWallet(t);
        const b = await batch(t, [{ outletCode: w.outletCode, amount: 500 }]);
        await batchCredit(t, w, b, 500);
        const r = await reversal(t, w, b, 200); // 3 × 200 > 500 would ALSO hit the cap; 200 + 200 fits — only the unique index stops #2
        const op = () =>
          prisma.$transaction((tx) =>
            wallet.applyCreditReversal(tx, {
              batchId: b,
              outletCode: w.outletCode,
              fieldId: FIELD,
              creditReversalId: r.id,
              points: 200,
            }),
          );
        const out = await race(w.walletId, [op, op, op]);
        expect(oks(out)).toBe(1);
        expect(await allocations(r.id)).toHaveLength(1);
        expect(await clawbackRows(w.walletId, r.id)).toHaveLength(1);
        await expectOracle(w.walletId);
        expect((await walletRow(w.walletId)).redeemablePoints).toBe(300);
      });

      it('leftover-LEGACY-row tenant (ignored), engine dispatcher: exactly one reversal, one allocation, = oracle', async () => {
        const t = await tenant('LEFTOVER_LEGACY');
        const w = await newWallet(t);
        const b = await batch(t, [{ outletCode: w.outletCode, amount: 500 }]);
        await batchCredit(t, w, b, 500);
        const r = await reversal(t, w, b, 300);
        const out = await race(
          w.walletId,
          Array.from({ length: 4 }, () => () => approve(t, r)),
        );
        expect(oks(out)).toBe(1);
        expect(await clawbackRows(w.walletId, r.id)).toHaveLength(1);
        expect(await allocations(r.id)).toHaveLength(1);
        await expectOracle(w.walletId);
        expect((await walletRow(w.walletId)).redeemablePoints).toBe(200);
      });

      it.each([['LEFTOVER_LEGACY'], ['V2']] as const)(
        'credits.service patchReversal, %s tenant (never-negative wallet): 3 concurrent approvals → exactly one',
        async (kind) => {
          const t = await tenant(kind);
          const w = await newWallet(t);
          const b = await batch(t, [{ outletCode: w.outletCode, amount: 500 }]);
          await batchCredit(t, w, b, 500);
          const r = await raise(t, w, b, 300); // requested the current way (marker) — approved via credits.service
          const out = await race(w.walletId, [
            () => patchApprove(t, r),
            () => patchApprove(t, r),
            () => patchApprove(t, r),
          ]);
          expect(oks(out)).toBe(1);
          expect(
            errs(out).every((e) =>
              /already (processed|APPROVED)/.test(e.message),
            ),
          ).toBe(true);
          expect(await clawbackRows(w.walletId, r.id)).toHaveLength(1);
          expect((await walletRow(w.walletId)).redeemablePoints).toBe(200);
          // one engine for every tenant: ρ + allocations in step, oracle-exact
          expect(await allocations(r.id)).toHaveLength(1);
          await expectOracle(w.walletId);
        },
      );

      // credits.service approve routes every POINTS reversal through the engine (the LEGACY debt refusal is gone).
      it('credits.service patchReversal, debt wallet (T-c): 3 concurrent approvals → one allocation, B −500 (the spent 400 owed — owner 2026-11-19)', async () => {
        const t = await tenant('V2');
        const w = await newWallet(t, { debt: 100 });
        const b = await batch(t, [{ outletCode: w.outletCode, amount: 500 }]);
        await batchCredit(t, w, b, 500);
        await redeem(w, 400);
        const r = await raise(t, w, b, 500); // requested the current way (marker) — approved via credits.service
        const out = await race(w.walletId, [
          () => patchApprove(t, r),
          () => patchApprove(t, r),
          () => patchApprove(t, r),
        ]);
        expect(errs(out).every((e) => /already (processed|APPROVED)/.test(e.message))).toBe(true);
        expect(oks(out)).toBe(1);
        const allocs = await allocations(r.id);
        expect(allocs).toHaveLength(1);
        expect([
          allocs[0].debtRestored,
          allocs[0].recovered,
          allocs[0].owed,
          allocs[0].shortfall,
        ]).toEqual([100, 0, 400, 0]);
        expect(
          Number(
            (
              await prisma.creditReversal.findUniqueOrThrow({
                where: { id: r.id },
              })
            ).shortfallPaise,
          ),
        ).toBe(0);
        await expectOracle(w.walletId);
        expect((await walletRow(w.walletId)).redeemablePoints).toBe(-500);
      });
    });

    // ═══ two reversals on the same credit at once (R5 cap) ══════════════════════════════════════════════════════
    // Production allows ONE pending reversal per (batch, outlet, field) (credit_reversals_pending_unique) and serialises
    // create/approve on the batch row, so two reversals of one credit meet as "approve R1 ∥ create R2" (credits.service).
    // Below that, the engine must still hold the cap on its own: two reversal ids applied at once, with and without the
    // batch lock (position + wallet locks alone).
    describe('two reversals of the same credit at once → cap a − ρ respected', () => {
      it.each([
        ['with the batch lock'],
        ['engine only (no batch lock — wallet + position locks alone)'],
      ])(
        'V2 engine, credit 500, reversals 300 ∥ 300 %s → exactly one, ρ 300',
        async (variant) => {
          const t = await tenant('V2');
          const w = await newWallet(t, { debt: 100 });
          const b = await batch(t, [{ outletCode: w.outletCode, amount: 500 }]);
          await batchCredit(t, w, b, 500);
          const r1 = await reversal(t, w, b, 300);
          const r2 = await reversal(t, w, b, 300, 'APPROVED');
          const batchLock = variant === 'with the batch lock';
          const out = await race(w.walletId, [
            () => engineApply(r1, { batchLock }),
            () => engineApply(r2, { batchLock }),
          ]);
          expect(oks(out)).toBe(1);
          expect(errs(out)[0].message).toMatch(
            /exceeds what is still reversible/,
          );
          const pos = await prisma.walletCreditPosition.findFirstOrThrow({
            where: { walletId: w.walletId },
          });
          expect(pos.reversedPoints).toBe(300);
          expect(
            await prisma.creditReversalAllocation.count({
              where: { positionId: pos.id },
            }),
          ).toBe(1);
          await expectOracle(w.walletId);
        },
      );

      it.each([['300 then 200'], ['200 then 300']])(
        'V2 engine, debt wallet, reversals %s at once → both, ρ 500, B −100 D 100 (R3)',
        async (order) => {
          const t = await tenant('V2');
          const w = await newWallet(t, { debt: 100 });
          const b = await batch(t, [{ outletCode: w.outletCode, amount: 500 }]);
          await batchCredit(t, w, b, 500);
          const r300 = await reversal(t, w, b, 300);
          const r200 = await reversal(t, w, b, 200, 'APPROVED');
          const pair = order === '300 then 200' ? [r300, r200] : [r200, r300];
          const out = await race(
            w.walletId,
            pair.map((r) => () => engineApply(r)),
          );
          expect(errs(out)).toEqual([]);
          const rep = await expectOracle(w.walletId);
          const row = await walletRow(w.walletId);
          expect([row.redeemablePoints, row.debtPoints]).toEqual([-100, 100]);
          expect(
            (
              await prisma.walletCreditPosition.findFirstOrThrow({
                where: { walletId: w.walletId },
              })
            ).reversedPoints,
          ).toBe(500);
          if (db.concurrent) {
            const firstRev = await prisma.walletTransaction.findFirstOrThrow({
              where: { id: rep.txIds[rep.kinds.indexOf('REVERSAL')] },
            });
            expect(firstRev.creditReversalId).toBe(pair[0].id);
          }
        },
      );

      it.each([['LEFTOVER_LEGACY'], ['V2']] as const)(
        'credits.service, %s tenant: approve R1 300 ∥ createReversal R2 (300 / 200) on credit 500 → Σ approved + pending ≤ 500',
        async (kind) => {
          for (const second of [300, 200]) {
            const t = await tenant(kind);
            const w = await newWallet(t);
            const b = await batch(t, [
              { outletCode: w.outletCode, amount: 500 },
            ]);
            await batchCredit(t, w, b, 500);
            const r1 = await raise(t, w, b, 300); // requested the current way (marker) — approved via credits.service
            const create = () =>
              credits.createReversal(gifsy(t), b, {
                outletId: w.outletCode,
                outletName: w.outletCode,
                fieldId: FIELD,
                fieldName: 'WRE',
                awardType: 'POINTS',
                originalPaise: 500,
                requestedPaise: second,
              });
            const out = await race(w.walletId, [
              () => patchApprove(t, r1),
              create,
            ]);
            expect(out[0].ok).toBe(true);
            const live = await prisma.creditReversal.findMany({
              where: {
                batchId: b,
                outletId: w.outletCode,
                fieldId: FIELD,
                status: { in: ['PENDING_GIFSY', 'APPROVED', 'PARTIAL'] },
              },
            });
            const committed = live.reduce(
              (s, x) =>
                s +
                Number(
                  x.status === 'PENDING_GIFSY'
                    ? x.requestedPaise
                    : (x.approvedPaise ?? 0n),
                ),
              0,
            );
            expect(committed).toBeLessThanOrEqual(500);
            if (second === 300) expect(out[1].ok).toBe(false); // 300 + 300 > 500, whichever order
            expect((await walletRow(w.walletId)).redeemablePoints).toBe(200);
            await expectOracle(w.walletId);
          }
        },
      );
    });

    // ═══ expiry sweep vs reversal ═══════════════════════════════════════════════════════════════════════════════
    describe('expiry sweep vs reversal', () => {
      // Owner decision 1 (2026-11-19): the reversed credit's OWN already-expired points count as already recovered —
      // never taken twice, never owed. So the order does not change the end state: B −100 / D 100 either way (the 100
      // of earlier debt the credit had repaid comes back). Expiry first: those 400 pts left as EXPIRY (lifetimeExpired
      // 400) and the allocation books them as alreadyExpired (q = 400), recovered 0, owed 0. Reversal first: the 400
      // are recovered from the balance and nothing is left to expire.
      it.each([['expiry first'], ['reversal first']])(
        'V2 debt wallet, %s → B −100 / D 100 either way; expiry first the expired 400 are alreadyExpired, never owed (owner decision 1, 2026-11-19); = oracle',
        async (order) => {
          const t = await tenant('V2');
          const w = await newWallet(t, { debt: 100 });
          const b = await batch(t, [{ outletCode: w.outletCode, amount: 500 }]);
          const c = await batchCredit(t, w, b, 500);
          await makeDue(c.ledgerId);
          const r = await reversal(t, w, b, 500);
          const ops = [() => sweep(), () => approve(t, r)];
          const out = await race(
            w.walletId,
            order === 'expiry first' ? ops : [ops[1], ops[0]],
          );
          expect(errs(out)).toEqual([]);
          const rep = await expectOracle(w.walletId);
          const row = await walletRow(w.walletId);
          const expiredFirst = rep.kinds.includes('EXPIRY');
          if (db.concurrent)
            expect(expiredFirst).toBe(order === 'expiry first');
          expect([row.redeemablePoints, row.debtPoints]).toEqual([-100, 100]);
          expect(row.lifetimeExpired).toBe(expiredFirst ? 400 : 0);
          const [alloc] = await allocations(r.id);
          expect([
            alloc.debtRestored,
            alloc.alreadyExpired,
            alloc.recovered,
            alloc.owed,
            alloc.shortfall,
          ]).toEqual(expiredFirst ? [100, 400, 0, 0, 0] : [100, 0, 400, 0, 0]);
          expect(await minBalanceAfter(w.walletId)).toBeGreaterThanOrEqual(
            -100 - alloc.owed,
          );
        },
      );

      it.each([['expiry first'], ['reversal first']])(
        'leftover-LEGACY-row tenant (ignored), never-negative wallet, %s → B 0, never negative, nothing owed; = oracle',
        async (order) => {
          const t = await tenant('LEFTOVER_LEGACY');
          const w = await newWallet(t);
          const b = await batch(t, [{ outletCode: w.outletCode, amount: 500 }]);
          const c = await batchCredit(t, w, b, 500);
          await makeDue(c.ledgerId);
          const r = await reversal(t, w, b, 500);
          const ops = [() => sweep(), () => approve(t, r)];
          const out = await race(
            w.walletId,
            order === 'expiry first' ? ops : [ops[1], ops[0]],
          );
          expect(errs(out)).toEqual([]);
          await expectOracle(w.walletId);
          const row = await walletRow(w.walletId);
          expect([row.redeemablePoints, row.debtPoints]).toEqual([0, 0]);
          expect(await minBalanceAfter(w.walletId)).toBeGreaterThanOrEqual(0);
          const [alloc] = await allocations(r.id);
          // each point leaves exactly once: expired (counted as alreadyExpired) or recovered by the reversal — never owed
          expect(alloc.owed).toBe(0);
          expect(row.lifetimeExpired + alloc.recovered).toBe(500);
          expect(alloc.alreadyExpired).toBe(row.lifetimeExpired);
          if (db.concurrent)
            expect(row.lifetimeExpired).toBe(
              order === 'expiry first' ? 500 : 0,
            );
        },
      );
    });

    // ═══ T-pay3 — payout reservations (§8, WP5) ═════════════════════════════════════════════════════════════════
    describe('T-pay3 payout reservation vs bank download (§8)', () => {
      async function payoutFixture() {
        const t = await tenant('V2');
        const w = await newWallet(t);
        const b = await prisma.creditBatch.create({
          data: {
            clientId: t.clientId,
            batchCode: `CB-${rid()}`,
            period: '2026-11',
            status: 'CONFIRMED',
            uploadedBy: 'wre-e2e',
            rows: [],
          },
        });
        const entry = await prisma.creditPayoutEntry.create({
          data: {
            clientId: t.clientId,
            batchId: b.id,
            outletId: w.outletCode,
            outletName: w.outletCode,
            fieldId: FIELD,
            fieldName: 'WRE',
            period: '2026-11',
            amountPaise: 50_000n,
          },
        });
        // Only one PENDING_GIFSY reversal per (batch, outlet, field) can exist (credit_reversals_pending_unique); the
        // second contender is an already-APPROVED one (e.g. a WP5 backfill of a legacy approval racing a new reservation).
        const mk = (status: 'PENDING_GIFSY' | 'APPROVED') =>
          prisma.creditReversal.create({
            data: {
              clientId: t.clientId,
              batchId: b.id,
              outletId: w.outletCode,
              outletName: w.outletCode,
              fieldId: FIELD,
              fieldName: 'WRE',
              period: '2026-11',
              awardType: 'PAYOUT',
              originalPaise: 50_000n,
              requestedPaise: 50_000n,
              requestedBy: 'wre-e2e',
              status,
            },
          });
        return {
          t,
          w,
          batchId: b.id,
          entry,
          r1: await mk('PENDING_GIFSY'),
          r2: await mk('APPROVED'),
        };
      }

      it('schema (WP1): two reversals reserving one entry at once → the live-state partial unique index admits one; RELEASED frees it', async () => {
        const { entry, r1, r2 } = await payoutFixture();
        const reserve = (crId: string) => () =>
          prisma.payoutReversalAllocation.create({
            data: {
              creditReversalId: crId,
              payoutEntryId: entry.id,
              amountPaise: 50_000n,
            },
          });
        const out = await Promise.all([
          settle(reserve(r1.id)),
          settle(reserve(r2.id)),
        ]);
        expect(oks(out)).toBe(1);
        expect(errs(out)[0].message).toMatch(/Unique constraint|unique/i);
        const live = await prisma.payoutReversalAllocation.findMany({
          where: { payoutEntryId: entry.id },
        });
        expect(live).toHaveLength(1);
        // reject → RELEASED: the entry becomes reservable again (P2)
        await prisma.payoutReversalAllocation.update({
          where: { id: live[0].id },
          data: { state: 'RELEASED' },
        });
        const loser = live[0].creditReversalId === r1.id ? r2.id : r1.id;
        await expect(reserve(loser)()).resolves.toBeTruthy();
      });

      // WP5 — PAYOUT reservation vs bank download (src/credits/payout-reversal-v2.ts, WALLET-REVERSAL-ENGINE-DESIGN.md §8).
      // The design (WALLET-REVERSAL-ENGINE-DESIGN.md line 306): "PROCESSING entries may be reserved (approval refused
      // until the UTR / failure is recorded)". So the money invariant is NOT "in the file XOR reserved" — an entry already
      // in a bank file CAN be reserved — it is: a payout is NEVER both in a bank file AND reversed. The guards:
      //  • reserve first  → the download leaves the RESERVED entry out of the file (P3/Q10, CreditsService.createPayoutDownload);
      //  • download first → the reservation may succeed, but APPROVING it is refused while the entry is PROCESSING
      //    (payout-reversal-v2.ts:611, SENT_TO_BANK_MESSAGE); once the bank FAILURE is recorded it approves (P4: FAILED →
      //    entry REVERSED, allocation APPLIED_CANCELLED).
      // Both orders run deterministically (serially) in every mode; the true race runs on a real server only.
      /**
       * WP5 setup — a payout the CURRENT services can both reserve and bank:
       *  • the batch's stored rows credit 50,000 paise PAYOUT to (outlet, field) → createReversal's amount cap allows it;
       *  • NO pre-existing reversal for that (batch, outlet, field) → the reservation is not refused as a duplicate;
       *  • the outlet's partner is KYC-APPROVED with bank details → the bank download does not hold it.
       */
      async function payableFixture() {
        const t = await tenant('V2');
        const w = await newWallet(t);
        const userId = `u_wre_${rid()}`;
        await prisma.user.create({
          data: { id: userId, clientId: t.clientId, phone: `9${Date.now() % 1e9}`, name: 'WRE payee', role: 'WHOLESALER', status: 'ACTIVE' },
        });
        await prisma.channelPartner.update({
          where: { id: w.partnerId },
          data: { userId, bankName: 'WRE Bank', bankAccountNumber: '000111222333', bankAccountHolder: 'WRE', ifscCode: 'WREB0000001' },
        });
        await prisma.kycSubmission.create({ data: { userId, partnerId: w.partnerId, status: 'APPROVED' } });
        const b = await prisma.creditBatch.create({
          data: {
            clientId: t.clientId,
            batchCode: `CB-${rid()}`,
            period: '2026-11',
            status: 'CONFIRMED',
            uploadedBy: 'wre-e2e',
            rows: [{ outletId: w.outletCode, fieldId: FIELD, amount: 50_000, awardType: 'PAYOUT', status: 'OK' }],
          },
        });
        const entry = await prisma.creditPayoutEntry.create({
          data: {
            clientId: t.clientId,
            batchId: b.id,
            outletId: w.outletCode,
            outletName: w.outletCode,
            fieldId: FIELD,
            fieldName: 'WRE',
            period: '2026-11',
            amountPaise: 50_000n,
          },
        });
        return { t, entry };
      }

      const reserveOp = (t: Tenant, entry: { batchId: string; outletId: string; outletName: string; fieldId: string; fieldName: string; id: string }) =>
        credits.createReversal(gifsy(t), entry.batchId, {
          outletId: entry.outletId,
          outletName: entry.outletName,
          fieldId: entry.fieldId,
          fieldName: entry.fieldName,
          awardType: 'PAYOUT',
          originalPaise: 50_000,
          requestedPaise: 50_000, // = the selected entry (a payout reversal covers whole entries)
          payoutEntryIds: [entry.id],
          remarks: 'wp7',
        });
      const downloadOp = (t: Tenant, period: string) =>
        credits.createPayoutDownload(gifsy(t), { period, groupType: 'STANDARD' } as never);
      const approvePayout = (t: Tenant, reversalId: string) =>
        credits.patchReversal(gifsy(t), reversalId, { action: ReversalAction.approve, approvedPaise: 50_000 });
      const entryRow = (id: string) => prisma.creditPayoutEntry.findUniqueOrThrow({ where: { id } });
      const allocationsOf = (entryId: string) =>
        prisma.payoutReversalAllocation.findMany({ where: { payoutEntryId: entryId }, orderBy: { id: 'asc' } });

      it('WP5 reserve first: the bank download leaves the RESERVED entry out of the file', async () => {
        const { t, entry } = await payableFixture();
        const rev = await reserveOp(t, entry);
        await expect(downloadOp(t, entry.period)).rejects.toThrow(/held out of bank files because a reversal request is pending/);
        const e = await entryRow(entry.id);
        expect([e.status, e.downloadId]).toEqual(['PENDING', null]); // NOT in any bank file
        const allocs = await allocationsOf(entry.id);
        expect(allocs.map((a) => [a.creditReversalId, a.state])).toEqual([[rev.id, 'RESERVED']]);
        expect(await prisma.creditPayoutDownload.count({ where: { clientId: t.clientId } })).toBe(0);
      });

      it('WP5 download first: the reservation may succeed, but approval is refused while the entry is with the bank; after the bank FAILURE is recorded it approves', async () => {
        const { t, entry } = await payableFixture();
        const dl = await downloadOp(t, entry.period);
        const inFile = await entryRow(entry.id);
        expect([inFile.status, inFile.downloadId]).toEqual(['PROCESSING', dl.downloadId]);

        // Design line 306: a PROCESSING entry may be reserved.
        const rev = await reserveOp(t, entry);
        expect((await allocationsOf(entry.id)).map((a) => a.state)).toEqual(['RESERVED']);

        // …but approving it is refused (payout-reversal-v2.ts:611) and NOTHING changes.
        await expect(approvePayout(t, rev.id)).rejects.toThrow(SENT_TO_BANK_MESSAGE);
        expect(await entryRow(entry.id)).toEqual(inFile); // payout NOT reversed, row untouched
        expect((await allocationsOf(entry.id)).map((a) => a.state)).toEqual(['RESERVED']);
        expect((await prisma.creditReversal.findUniqueOrThrow({ where: { id: rev.id } })).status).toBe('PENDING_GIFSY');
        expect(await prisma.tdsDeductionEntry.count({ where: { creditPayoutEntryId: entry.id } })).toBe(0);

        // The bank FAILURE recorded — the exact entry update CreditsService.uploadUtr's FAILED branch writes (PROCESSING → FAILED).
        const failed = await prisma.creditPayoutEntry.updateMany({
          where: { id: entry.id, status: 'PROCESSING' },
          data: { status: 'FAILED', paidAt: null, utr: null, tdsDeductedPaise: 0n, failureReason: 'Account closed', attemptedAt: null },
        });
        expect(failed.count).toBe(1);

        // P4: FAILED → the entry is REVERSED, the allocation APPLIED_CANCELLED, the reversal APPROVED.
        await approvePayout(t, rev.id);
        expect((await entryRow(entry.id)).status).toBe('REVERSED');
        expect((await allocationsOf(entry.id)).map((a) => a.state)).toEqual(['APPLIED_CANCELLED']);
        expect((await prisma.creditReversal.findUniqueOrThrow({ where: { id: rev.id } })).status).toBe('APPROVED');
      });

      itServer('WP5 race: createReversal ∥ createPayoutDownload, then approve → never both in a bank file AND reversed', async () => {
        for (let round = 0; round < 3; round++) {
          const { t, entry } = await payableFixture();
          const [r, d] = await storm([() => reserveOp(t, entry), () => downloadOp(t, entry.period)]);
          expect(r.ok || d.ok).toBe(true); // something always wins
          const e = await entryRow(entry.id);
          const inFile = e.status === 'PROCESSING';
          if (!inFile) {
            // the reservation won: the download left the entry out (or refused because nothing else was payable)
            expect(r.ok).toBe(true);
            expect(e.downloadId).toBeNull();
          }
          if (r.ok) {
            const id = (r as { ok: true; value: { id: string } }).value.id;
            const approved = await settle(() => approvePayout(t, id));
            if (inFile) {
              // the download won: the guard refuses the approval, nothing is reversed
              expect(approved.ok).toBe(false);
              expect((approved as { ok: false; error: Error }).error.message).toBe(SENT_TO_BANK_MESSAGE);
              expect((await entryRow(entry.id)).status).toBe('PROCESSING');
              expect((await allocationsOf(entry.id)).map((a) => a.state)).toEqual(['RESERVED']);
            } else {
              expect(approved.ok).toBe(true);
              expect((await entryRow(entry.id)).status).toBe('REVERSED');
            }
          }
          // The invariant in BOTH outcomes: never in a bank file AND reversed / allocation applied.
          const final = await entryRow(entry.id);
          const applied = (await allocationsOf(entry.id)).some((a) => a.state !== 'RESERVED' && a.state !== 'RELEASED');
          if (final.status === 'PROCESSING') expect(applied).toBe(false); // in a bank file ⇒ never applied
          if (applied) expect(final.downloadId === null || final.status !== 'PROCESSING').toBe(true);
        }
      });
    });
  },
);
