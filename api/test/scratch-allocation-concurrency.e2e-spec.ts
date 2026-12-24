/**
 * WP-W4 — scratch-card allocation / retrieval × REAL Postgres (SCRATCH-CARD-MODULE-DESIGN.md §4.5, §4.6, §9.2).
 * Proves on the real schema + SQL: per-card allocPath + hop rows, the OQ-2′ worked check, OQ-13 original-path
 * reversal after a re-parent (cards RECEIVED by the retrieving manager — OQ-2′), pool/per-user reconciliation, M3 retrieval from a removed rep + the removed-holders count, OQ-14 refusal, all-or-
 * nothing under parallel requests (FOR UPDATE SKIP LOCKED), and the idempotency re-check / P2002 replay.
 *
 * HOW TO RUN (never against a shared DB — the harness refuses non-localhost hosts and never reads DATABASE_URL):
 *   WRE_PG_ADMIN_URL=postgresql://…@localhost:55432/postgres npx jest --config ./test/jest-e2e.json scratch-allocation --maxWorkers=1
 * Neither WRE_PG_ADMIN_URL nor WRE_PG_EMBEDDED=pglite set → skipped.
 */
import { randomBytes } from 'node:crypto';
import { PrismaClient } from '@prisma/client';
import { PrismaService } from '../src/prisma/prisma.service';
import { ScratchAllocationService } from '../src/scratch/allocation/scratch-allocation.service';
import type { JwtPayload } from '../src/common/decorators/current-user.decorator';
import { DisposableDb, disposableMode, serverOnly, startDisposableDb } from './support/disposable-postgres';

jest.setTimeout(180_000);

const MODE = disposableMode();
const d = MODE ? describe : describe.skip;
const itServer = serverOnly(MODE, 'a true race / storm needs parallel sessions — PGlite runs one serialised session, so it would prove nothing');
const rid = () => randomBytes(4).toString('hex');

type Outcome = { ok: true; value: any } | { ok: false; error: Error }; // eslint-disable-line @typescript-eslint/no-explicit-any
const settle = (p: Promise<unknown>): Promise<Outcome> =>
  p.then((value) => ({ ok: true as const, value }), (error: Error) => ({ ok: false as const, error }));

d(`Scratch allocation × real Postgres (W4) [${MODE ?? 'skipped'}]`, () => {
  let db: DisposableDb;
  let prisma: PrismaClient;
  let svc: ScratchAllocationService;

  beforeAll(async () => {
    db = await startDisposableDb({ poolSize: 30 });
    prisma = db.prisma();
    svc = new ScratchAllocationService(prisma as unknown as PrismaService);
    console.log(`[W4] ${db.mode} database ${db.databaseName}: ${db.migrationsApplied} migrations applied`);
  });
  afterAll(async () => {
    if (db) await db.dispose();
  });

  /** A fresh tenant: N → Z → A → S → X, plus S2 → X2 under A; a live campaign with one club of `cards` pool cards. */
  async function world(cards = 40) {
    const t = `t${rid()}`;
    await prisma.client.create({
      data: {
        id: t, internalName: t, status: 'ACTIVE', onboardedAt: new Date(),
        branding: {}, features: { scratchCards: true }, approvalHierarchy: {}, notifications: {}, invoicing: {}, wallet: {},
      },
    });
    const level = await prisma.salesHierarchyLevel.create({ data: { clientId: t, code: 'L', name: 'Level', level: 1 } });
    const ids: Record<string, string> = {};
    const jwt: Record<string, JwtPayload> = {};
    const mk = async (key: string, parent: string | null, role = 'SALES_ASM') => {
      const userId = `u_${key}_${rid()}`;
      await prisma.user.create({ data: { id: userId, clientId: t, phone: `9${rid()}`, name: `Person ${key}`, role: role as never, status: 'ACTIVE' } });
      const su = await prisma.salesUser.create({
        data: { clientId: t, userId, hierarchyLevelId: level.id, employeeCode: `E-${key}`, reportingToId: parent ? ids[parent] : null },
      });
      ids[key] = su.id;
      jwt[key] = { sub: userId, role, clientId: t, phone: '', name: key };
    };
    await mk('N', null, 'SALES_HO');
    await mk('Z', 'N', 'SALES_STATE_HEAD');
    await mk('A', 'Z');
    await mk('S', 'A', 'SALES_SO');
    await mk('X', 'S', 'SALES_ISR');
    await mk('S2', 'A', 'SALES_SO');
    await mk('X2', 'S2', 'SALES_ISR');
    const adminId = `u_admin_${rid()}`;
    await prisma.user.create({ data: { id: adminId, clientId: t, phone: `8${rid()}`, name: 'HO', role: 'CLIENT_ADMIN', status: 'ACTIVE' } });
    const admin: JwtPayload = { sub: adminId, role: 'CLIENT_ADMIN', clientId: t, phone: '', name: 'HO' };
    const campaign = await prisma.scratchCampaign.create({
      data: {
        clientId: t, code: 'DIW', name: 'Diwali', cardPrefix: 'PL', createdById: adminId, redemptionOn: true,
        startsAt: new Date(Date.now() - 86_400_000), endsAt: new Date(Date.now() + 86_400_000),
      },
    });
    const club = await prisma.scratchClub.create({ data: { clientId: t, campaignId: campaign.id, name: 'Gold', sortOrder: 1, minCases: 1, capPerOutlet: 6, hasCards: true } });
    const batch = await prisma.scratchStockBatch.create({
      data: { clientId: t, campaignId: campaign.id, source: 'FORM', lines: [], cardCount: cards, totalPaise: BigInt(cards * 10_000), createdById: adminId },
    });
    await prisma.scratchCard.createMany({
      data: Array.from({ length: cards }, (_, i) => ({
        clientId: t, campaignId: campaign.id, clubId: club.id, stockBatchId: batch.id, cardNumber: `PL-${String(i).padStart(8, '0')}`,
      })),
    });
    return { t, ids, jwt, admin, campaignId: campaign.id, clubId: club.id, mk };
  }

  const key = () => `k-${rid()}-${rid()}`;
  type W = Awaited<ReturnType<typeof world>>;
  const bal = async (w: W, who: JwtPayload, id: string) => {
    const team = await svc.team(who, w.campaignId);
    const row = team.actor.me?.id === id ? team.actor.me : team.members.find((m) => m.id === id) ?? team.removedHolders.find((m) => m.id === id);
    return row!.balances[w.clubId];
  };
  const heldBy = (w: W, id: string) => prisma.scratchCard.count({ where: { campaignId: w.campaignId, status: 'HELD', holderSalesUserId: id } });

  it('pool → NSM → XSR, then retrieve 4: per-card path, hop rows, OQ-2′ worked check, audit rows', async () => {
    const w = await world();
    const p = await svc.allocate(w.admin, w.campaignId, { idempotencyKey: key(), clubId: w.clubId, toSalesUserId: w.ids.N, count: 20 });
    expect(p.hops.map((h) => [h.from?.id ?? null, h.to?.id])).toEqual([[null, w.ids.N]]);
    const a = await svc.allocate(w.jwt.N, w.campaignId, { idempotencyKey: key(), clubId: w.clubId, toSalesUserId: w.ids.X, count: 10 });
    expect(a.hops.map((h) => h.to!.id)).toEqual([w.ids.Z, w.ids.A, w.ids.S, w.ids.X]);
    const card = await prisma.scratchCard.findFirst({ where: { holderSalesUserId: w.ids.X } });
    expect(card!.allocPath).toEqual([w.ids.N, w.ids.Z, w.ids.A, w.ids.S, w.ids.X]);
    expect(card!.allocFromPool).toBe(true);

    const preview = await svc.previewRetrieval(w.jwt.N, w.campaignId, { clubId: w.clubId, fromSalesUserId: w.ids.X, count: 4 });
    expect(preview.levelsDropped.map((l) => l.person.id)).toEqual([w.ids.X, w.ids.S, w.ids.A, w.ids.Z]);
    const r = await svc.retrieve(w.jwt.N, w.campaignId, { idempotencyKey: key(), clubId: w.clubId, fromSalesUserId: w.ids.X, count: 4 });
    expect(r.to!.id).toBe(w.ids.N);
    expect(await heldBy(w, w.ids.N)).toBe(14);
    expect(await heldBy(w, w.ids.X)).toBe(6);
    for (const mid of ['Z', 'A', 'S']) expect(await bal(w, w.jwt.N, w.ids[mid])).toMatchObject({ received: 6, allocated: 6, held: 0 });
    expect(await bal(w, w.jwt.N, w.ids.X)).toMatchObject({ received: 6, allocated: 0, held: 6 });
    expect(await bal(w, w.jwt.N, w.ids.N)).toMatchObject({ received: 20, allocated: 6, held: 14 });
    const back = await prisma.scratchCard.findMany({ where: { holderSalesUserId: w.ids.N, allocPath: { has: w.ids.X } } });
    expect(back).toHaveLength(0); // retrieved cards' paths truncated at N
    expect(await prisma.auditLog.count({ where: { entityType: 'ScratchAllocation', metadata: { path: ['clientId'], equals: w.t } } })).toBe(3);
    await reconcile(w, 40);
  });

  /**
   * Pool / per-user reconciliation (audit MEDIUM 2026-11-30): for every sales user, Received − Allocated = Held +
   * Self-redeemed; for the pool, In-pool + Allocated-from-pool = cards in the club.
   */
  const reconcile = async (w: W, totalCards: number) => {
    const team = await svc.team(w.admin, w.campaignId);
    const pool = team.pool![w.clubId];
    expect(pool.inPool + pool.allocatedFromPool).toBe(totalCards);
    for (const m of [...team.members, ...team.removedHolders]) {
      const b = m.balances[w.clubId];
      expect({ id: m.id, net: b.received - b.allocated }).toEqual({ id: m.id, net: b.held + b.selfRedeemed });
    }
  };

  it('OQ-13 + OQ-2′: re-parent between allocation and retrieval — old path reversed to the meeting point, cards RECEIVED by the retriever', async () => {
    const w = await world();
    await svc.allocate(w.admin, w.campaignId, { idempotencyKey: key(), clubId: w.clubId, toSalesUserId: w.ids.N, count: 10 });
    await svc.allocate(w.jwt.N, w.campaignId, { idempotencyKey: key(), clubId: w.clubId, toSalesUserId: w.ids.X, count: 5 });
    await prisma.salesUser.update({ where: { id: w.ids.X }, data: { reportingToId: w.ids.S2 } }); // X moves under S2
    const preview = await svc.previewRetrieval(w.jwt.S2, w.campaignId, { clubId: w.clubId, fromSalesUserId: w.ids.X, count: 2 });
    expect(preview.levelsDropped.map((l) => l.person.id)).toEqual([w.ids.X, w.ids.S]);
    const r = await svc.retrieve(w.jwt.S2, w.campaignId, { idempotencyKey: key(), clubId: w.clubId, fromSalesUserId: w.ids.X, count: 2 });
    expect(r.levelsDropped.map((l) => l.person.id)).toEqual([w.ids.X, w.ids.S]);
    expect(r.hops.map((h) => [h.kind, h.from?.id ?? null, h.to?.id ?? null])).toEqual([
      ['RETRIEVE', w.ids.X, w.ids.S],
      ['RETRIEVE', w.ids.S, w.ids.A],
      ['ALLOCATE', w.ids.A, w.ids.S2],
    ]);
    expect(await heldBy(w, w.ids.S2)).toBe(2);
    const moved = await prisma.scratchCard.findMany({ where: { holderSalesUserId: w.ids.S2 } });
    expect(moved.every((c) => c.allocFromPool && c.allocPath.join() === [w.ids.N, w.ids.Z, w.ids.A, w.ids.S2].join())).toBe(true);
    for (const id of [w.ids.Z, w.ids.A]) expect(await bal(w, w.admin, id)).toMatchObject({ received: 5, allocated: 5 });
    expect(await bal(w, w.admin, w.ids.S)).toMatchObject({ received: 3, allocated: 3 });
    expect(await bal(w, w.admin, w.ids.X)).toMatchObject({ received: 3, held: 3 });
    expect(await bal(w, w.admin, w.ids.S2)).toMatchObject({ received: 2, allocated: 0, held: 2 }); // received by the retriever
    await reconcile(w, 40);
    // S2 can now pass them on — and retrieve them back on-path later
    await svc.allocate(w.jwt.S2, w.campaignId, { idempotencyKey: key(), clubId: w.clubId, toSalesUserId: w.ids.X2, count: 2 });
    const c = await prisma.scratchCard.findFirst({ where: { holderSalesUserId: w.ids.X2 } });
    expect(c!.allocPath).toEqual([w.ids.N, w.ids.Z, w.ids.A, w.ids.S2, w.ids.X2]);
    await reconcile(w, 40);
  });

  it('OQ-2′: re-parent under a manager with NO common live manager — via the pool, pool tile still reconciles', async () => {
    const w = await world();
    await w.mk('M', null, 'SALES_HO'); // a second top manager
    await svc.allocate(w.admin, w.campaignId, { idempotencyKey: key(), clubId: w.clubId, toSalesUserId: w.ids.X, count: 6 });
    await prisma.salesUser.update({ where: { id: w.ids.X }, data: { reportingToId: w.ids.M } });
    const r = await svc.retrieve(w.jwt.M, w.campaignId, { idempotencyKey: key(), clubId: w.clubId, fromSalesUserId: w.ids.X, count: 4 });
    expect(r.levelsDropped.map((l) => l.person.id)).toEqual([w.ids.X, w.ids.S, w.ids.A, w.ids.Z, w.ids.N]);
    expect(r.hops.at(-1)).toMatchObject({ kind: 'ALLOCATE', from: null, to: { id: w.ids.M } });
    expect(await bal(w, w.admin, w.ids.M)).toMatchObject({ received: 4, allocated: 0, held: 4 });
    const pool = (await svc.team(w.admin, w.campaignId)).pool![w.clubId];
    expect(pool).toEqual({ inPool: 34, allocatedFromPool: 6 });
    await reconcile(w, 40);
  });

  it('M3: cards on a REMOVED rep — counted on the tile, retrievable by a manager above and by HO (to the pool); never allocatable to them', async () => {
    const w = await world();
    await svc.allocate(w.admin, w.campaignId, { idempotencyKey: key(), clubId: w.clubId, toSalesUserId: w.ids.X, count: 6 });
    await prisma.salesUser.update({ where: { id: w.ids.X }, data: { deletedAt: new Date() } });
    const tileA = await svc.removedHolders(w.jwt.A, w.campaignId);
    expect(tileA.total).toBe(6);
    expect((await svc.removedHolders(w.jwt.S2, w.campaignId)).total).toBe(0); // other branch: out of scope
    const team = await svc.team(w.jwt.A, w.campaignId);
    expect(team.removedHolders.map((m) => m.id)).toEqual([w.ids.X]);
    expect(team.members.map((m) => m.id)).not.toContain(w.ids.X);

    await expect(
      svc.allocate(w.jwt.N, w.campaignId, { idempotencyKey: key(), clubId: w.clubId, toSalesUserId: w.ids.X, count: 1 }),
    ).rejects.toThrow(/removed/);
    await svc.retrieve(w.jwt.A, w.campaignId, { idempotencyKey: key(), clubId: w.clubId, fromSalesUserId: w.ids.X, count: 4 });
    expect(await heldBy(w, w.ids.A)).toBe(4);
    await svc.retrieve(w.admin, w.campaignId, { idempotencyKey: key(), clubId: w.clubId, fromSalesUserId: w.ids.X, count: 2 });
    expect((await svc.removedHolders(w.admin, w.campaignId)).total).toBe(0);
    const pooled = await prisma.scratchCard.count({ where: { campaignId: w.campaignId, status: 'IN_POOL', holderSalesUserId: null, allocPath: { isEmpty: true } } });
    expect(pooled).toBe(36); // 40 − 6 + 2
    expect(await heldBy(w, w.ids.X)).toBe(0);
    expect((await svc.team(w.admin, w.campaignId)).removedHolders).toEqual([]); // nothing left on removed reps
    // A: pool→N→Z→A→S→X (6); A retrieved 4 (segment X→S→A); HO retrieved 2 (whole path back to the pool).
    expect(await bal(w, w.admin, w.ids.A)).toMatchObject({ received: 4, allocated: 0, held: 4 });
    expect(await bal(w, w.admin, w.ids.N)).toMatchObject({ received: 4, allocated: 4, held: 0 });
    await reconcile(w, 40);
  });

  it('refusals: self, outside downline, short stock (nothing moves), OQ-14 closed, cross-tenant', async () => {
    const w = await world(5);
    await svc.allocate(w.admin, w.campaignId, { idempotencyKey: key(), clubId: w.clubId, toSalesUserId: w.ids.A, count: 3 });
    await expect(svc.allocate(w.jwt.A, w.campaignId, { idempotencyKey: key(), clubId: w.clubId, toSalesUserId: w.ids.A, count: 1 })).rejects.toThrow(/yourself/);
    await expect(svc.allocate(w.jwt.S, w.campaignId, { idempotencyKey: key(), clubId: w.clubId, toSalesUserId: w.ids.X2, count: 1 })).rejects.toThrow(/not in your team/);
    await expect(svc.retrieve(w.jwt.S, w.campaignId, { idempotencyKey: key(), clubId: w.clubId, fromSalesUserId: w.ids.A, count: 1 })).rejects.toThrow(/not in your team/);
    await expect(svc.allocate(w.jwt.A, w.campaignId, { idempotencyKey: key(), clubId: w.clubId, toSalesUserId: w.ids.X, count: 4 })).rejects.toThrow(/only 3 free Gold cards/);
    expect(await heldBy(w, w.ids.A)).toBe(3);
    expect(await prisma.scratchAllocation.count({ where: { campaignId: w.campaignId } })).toBe(1);

    const other = await world(1);
    await expect(svc.allocate(other.admin, w.campaignId, { idempotencyKey: key(), clubId: w.clubId, toSalesUserId: w.ids.X, count: 1 })).rejects.toThrow(/Campaign not found/);
    await expect(svc.team(other.jwt.N, w.campaignId)).rejects.toThrow(/Campaign not found/);

    await prisma.scratchCampaign.update({ where: { id: w.campaignId }, data: { redemptionOn: false } });
    await expect(svc.allocate(w.jwt.A, w.campaignId, { idempotencyKey: key(), clubId: w.clubId, toSalesUserId: w.ids.X, count: 1 })).rejects.toThrow(/closed: This campaign is switched off/);
    await expect(svc.retrieve(w.jwt.N, w.campaignId, { idempotencyKey: key(), clubId: w.clubId, fromSalesUserId: w.ids.A, count: 1 })).rejects.toThrow(/closed/);
    const salesView = await svc.team(w.jwt.A, w.campaignId);
    expect(salesView.actor.canMove).toBe(false);
    expect(salesView.campaign.closedMessage).toMatch(/switched off/);
    expect(salesView.campaign.openNote).toBeNull();
    // head office moves cards while it is off (owner 2026-12-24): out of A, back into the pool, and out again
    await svc.retrieve(w.admin, w.campaignId, { idempotencyKey: key(), clubId: w.clubId, fromSalesUserId: w.ids.A, count: 1 });
    expect(await heldBy(w, w.ids.A)).toBe(2);
    await svc.allocate(w.admin, w.campaignId, { idempotencyKey: key(), clubId: w.clubId, toSalesUserId: w.ids.A, count: 1 });
    expect(await heldBy(w, w.ids.A)).toBe(3);
    await prisma.scratchCampaign.update({ where: { id: w.campaignId }, data: { redemptionOn: true, endsAt: new Date(Date.now() - 1000) } });
    await expect(svc.allocate(w.jwt.A, w.campaignId, { idempotencyKey: key(), clubId: w.clubId, toSalesUserId: w.ids.X, count: 1 })).rejects.toThrow(/ended/);
    await prisma.scratchCampaign.update({ where: { id: w.campaignId }, data: { redemptionOn: false } });
    await expect(svc.retrieve(w.admin, w.campaignId, { idempotencyKey: key(), clubId: w.clubId, fromSalesUserId: w.ids.A, count: 1 })).rejects.toThrow(/ended/);
    expect(await heldBy(w, w.ids.A)).toBe(3);
  });

  it('parallel: two managers race for the same 10 held cards (6 each) — exactly one wins, no card moved twice', async () => {
    const w = await world(10);
    await svc.allocate(w.admin, w.campaignId, { idempotencyKey: key(), clubId: w.clubId, toSalesUserId: w.ids.A, count: 10 });
    const outs = await Promise.all([
      settle(svc.allocate(w.jwt.A, w.campaignId, { idempotencyKey: key(), clubId: w.clubId, toSalesUserId: w.ids.X, count: 6 })),
      settle(svc.allocate(w.jwt.A, w.campaignId, { idempotencyKey: key(), clubId: w.clubId, toSalesUserId: w.ids.X2, count: 6 })),
    ]);
    expect(outs.filter((o) => o.ok)).toHaveLength(1);
    const err = outs.find((o) => !o.ok) as { ok: false; error: Error };
    expect(err.error.message).toMatch(/Nothing was moved/);
    expect((await heldBy(w, w.ids.X)) + (await heldBy(w, w.ids.X2))).toBe(6);
    expect(await heldBy(w, w.ids.A)).toBe(4);
  });

  itServer('storm: 12 parallel single-card pool allocations against 5 pool cards — exactly 5 succeed', async () => {
    const w = await world(5);
    const outs = await Promise.all(
      Array.from({ length: 12 }, () => settle(svc.allocate(w.admin, w.campaignId, { idempotencyKey: key(), clubId: w.clubId, toSalesUserId: w.ids.N, count: 1 }))),
    );
    expect(outs.filter((o) => o.ok)).toHaveLength(5);
    expect(await heldBy(w, w.ids.N)).toBe(5);
    expect(await prisma.scratchAllocationHop.aggregate({ where: { clientId: w.t }, _sum: { count: true } })).toEqual({ _sum: { count: 5 } });
  });

  it('idempotency: the same key fired 6× in parallel ⇒ ONE movement; every call returns it', async () => {
    const w = await world(20);
    const k = key();
    const outs = await Promise.all(
      Array.from({ length: 6 }, () => settle(svc.allocate(w.admin, w.campaignId, { idempotencyKey: k, clubId: w.clubId, toSalesUserId: w.ids.N, count: 3 }))),
    );
    const bad = outs.filter((o) => !o.ok) as { ok: false; error: Error }[];
    expect(bad.map((b) => b.error.message)).toEqual([]);
    const ids = new Set(outs.map((o) => (o as { ok: true; value: { allocationId: string } }).value.allocationId));
    expect(ids.size).toBe(1);
    expect(await heldBy(w, w.ids.N)).toBe(3);
    expect(await prisma.scratchAllocation.count({ where: { campaignId: w.campaignId } })).toBe(1);
    await expect(
      svc.allocate(w.admin, w.campaignId, { idempotencyKey: k, clubId: w.clubId, toSalesUserId: w.ids.N, count: 4 }),
    ).rejects.toThrow(/already used for a different/);
  });

  it('team-redeemed / self-redeemed read from redemptions (team = everyone below)', async () => {
    const w = await world(4);
    await svc.allocate(w.admin, w.campaignId, { idempotencyKey: key(), clubId: w.clubId, toSalesUserId: w.ids.X, count: 4 });
    // A minimal redemption row by X for 2 cards (the redeem package owns the real flow).
    const outlet = await prisma.scratchOutlet.create({
      data: { clientId: w.t, campaignId: w.campaignId, outletCode: '12345', outletCodeKey: '12345', nameSource: 'NONE', inList: false },
    });
    await prisma.scratchRedemption.create({
      data: {
        clientId: w.t, campaignId: w.campaignId, outletId: outlet.id, clubId: w.clubId, ref: 'SC-DIW-000001',
        redeemedByUserId: w.jwt.X.sub, redeemedBySalesUserId: w.ids.X, zoneKey: 'UNZONED', outletMobile: '9999999999',
        casesBefore: 0, casesAfter: 5, cardCount: 2, totalAmountPaise: 0n, otpCodeId: `otp-${rid()}`, idempotencyKey: key(),
        linkTokenHash: `h-${rid()}`, linkIssuedAt: new Date(),
      },
    });
    expect(await bal(w, w.admin, w.ids.X)).toMatchObject({ selfRedeemed: 2, teamRedeemed: 0 });
    expect(await bal(w, w.admin, w.ids.A)).toMatchObject({ selfRedeemed: 0, teamRedeemed: 2 });
    expect(await bal(w, w.admin, w.ids.S2)).toMatchObject({ teamRedeemed: 0 });
  });
});
