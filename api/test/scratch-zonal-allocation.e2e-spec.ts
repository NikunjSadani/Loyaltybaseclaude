/**
 * ZTMSE phase 1 (owner 2026-12-10) — a zonal admin's card moves × REAL Postgres (allocation.rules.ts zonal rules,
 * scratch-allocation.service.ts ZONAL actor, api/src/sales/zonal.ts THE zone rule).
 * Proves on the real schema + SQL, balances read back from the DB after EVERY step:
 *   - pool → NSM → ZTMSE → XSR: stored paths + hop rows; the cards pass THROUGH the ZNM;
 *   - a ZTMSE taking back: cards it gave (on-path), cards the NSM gave (meeting point = NSM), cards another ZTMSE gave,
 *     pool cards with a top-level ZTMSE (via the pool), cards on a removed rep in the zone;
 *   - refusals (outside the zone 403, no zone 422, ZNM → ZTMSE 403, self) move nothing;
 *   - a bulk-allocation row naming a ZTMSE (pool actor, campaign-wide key) + idempotent replay;
 *   - invariants: per person + club Received − Allocated = Held + Self-redeemed (Held counted from the card rows, not
 *     from the balance code), pool In-pool + Allocated-from-pool = cards in the club.
 *   - real-server only: races between the ZTMSE and the NSM / two gives from the same ZTMSE stock.
 *
 * HOW TO RUN (never against a shared DB — the harness refuses non-localhost hosts and never reads DATABASE_URL):
 *   WRE_PG_EMBEDDED=pglite node api/node_modules/jest/bin/jest.js --config api/test/jest-e2e.json scratch-zonal-allocation --runInBand
 *   WRE_PG_ADMIN_URL=postgresql://…@localhost:55432/postgres …same…   (also runs the real-server race cases)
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
const itServer = serverOnly(MODE, 'a true race needs parallel sessions — PGlite runs one serialised session, so it would prove nothing');
const rid = () => randomBytes(4).toString('hex');

type Outcome = { ok: true; value: any } | { ok: false; error: Error }; // eslint-disable-line @typescript-eslint/no-explicit-any
const settle = (p: Promise<unknown>): Promise<Outcome> =>
  p.then((value) => ({ ok: true as const, value }), (error: Error) => ({ ok: false as const, error }));

d(`Scratch allocation — ZTMSE (zonal admin) × real Postgres [${MODE ?? 'skipped'}]`, () => {
  let db: DisposableDb;
  let prisma: PrismaClient;
  let svc: ScratchAllocationService;

  beforeAll(async () => {
    db = await startDisposableDb({ poolSize: 30 });
    prisma = db.prisma();
    svc = new ScratchAllocationService(prisma as unknown as PrismaService);
    console.log(`[ZTMSE] ${db.mode} database ${db.databaseName}: ${db.migrationsApplied} migrations applied`);
  });
  afterAll(async () => {
    if (db) await db.dispose();
  });

  /*
   *   N (NSM) ─┬─ Z (ZNM) ── R (RSM) ─┬─ X (XSR)
   *            │                      └─ X2 (XSR)
   *            ├─ Z2 (ZNM) ── Y (XSR)          ← another zone
   *            ├─ T  (ZTMSE, zone Z)  ├─ T2 (ZTMSE, zone Z)
   *   ZT (ZNM, reports to nobody — no NSM above) ── W (XSR)
   *   T3 (ZTMSE, zone ZT, reports to nobody — consistent with the re-sync rule: its ZNM has no NSM above)
   */
  async function world(cards = 60) {
    const t = `t${rid()}`;
    await prisma.client.create({
      data: {
        id: t, internalName: t, status: 'ACTIVE', onboardedAt: new Date(),
        branding: {}, features: { scratchCards: true }, approvalHierarchy: {}, notifications: {}, invoicing: {}, wallet: {},
      },
    });
    const lvl: Record<string, string> = {};
    for (const [code, name, level] of [['NSM', 'NSM', 1], ['ZNM', 'ZNM', 2], ['RSM', 'RSM', 3], ['XSR', 'XSR', 5], ['ZONAL', 'ZTMSE', 50]] as const) {
      lvl[code] = (await prisma.salesHierarchyLevel.create({ data: { clientId: t, code, name, level } })).id;
    }
    const ids: Record<string, string> = {};
    const jwt: Record<string, JwtPayload> = {};
    const mk = async (key: string, parent: string | null, level: string, role: string, zone?: string) => {
      const userId = `u_${key}_${rid()}`;
      await prisma.user.create({ data: { id: userId, clientId: t, phone: `9${rid()}`, name: `Person ${key}`, role: role as never, status: 'ACTIVE' } });
      const su = await prisma.salesUser.create({
        data: {
          clientId: t, userId, hierarchyLevelId: lvl[level], employeeCode: `E-${key}`, reportingToId: parent ? ids[parent] : null,
          ...(zone ? { zoneZnmId: ids[zone] } : {}),
        },
      });
      ids[key] = su.id;
      jwt[key] = { sub: userId, role, clientId: t, phone: '', name: key };
    };
    await mk('N', null, 'NSM', 'SALES_HO');
    await mk('Z', 'N', 'ZNM', 'SALES_STATE_HEAD');
    await mk('R', 'Z', 'RSM', 'SALES_ASM');
    await mk('X', 'R', 'XSR', 'SALES_ISR');
    await mk('X2', 'R', 'XSR', 'SALES_ISR');
    await mk('Z2', 'N', 'ZNM', 'SALES_STATE_HEAD');
    await mk('Y', 'Z2', 'XSR', 'SALES_ISR');
    await mk('T', 'N', 'ZONAL', 'ZONAL_ADMIN', 'Z');
    await mk('T2', 'N', 'ZONAL', 'ZONAL_ADMIN', 'Z');
    await mk('ZT', null, 'ZNM', 'SALES_STATE_HEAD');
    await mk('W', 'ZT', 'XSR', 'SALES_ISR');
    await mk('T3', null, 'ZONAL', 'ZONAL_ADMIN', 'ZT');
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
    return { t, ids, jwt, admin, cards, campaignId: campaign.id, clubId: club.id };
  }
  type W = Awaited<ReturnType<typeof world>>;

  const key = () => `k-${rid()}-${rid()}`;
  const give = (w: W, who: JwtPayload, to: string, count: number) =>
    svc.allocate(who, w.campaignId, { idempotencyKey: key(), clubId: w.clubId, toSalesUserId: w.ids[to], count });
  const take = (w: W, who: JwtPayload, from: string, count: number) =>
    svc.retrieve(who, w.campaignId, { idempotencyKey: key(), clubId: w.clubId, fromSalesUserId: w.ids[from], count });
  const heldBy = (w: W, k: string) => prisma.scratchCard.count({ where: { campaignId: w.campaignId, status: 'HELD', holderSalesUserId: w.ids[k] } });
  const pathsOf = async (w: W, k: string) =>
    (await prisma.scratchCard.findMany({ where: { campaignId: w.campaignId, status: 'HELD', holderSalesUserId: w.ids[k] }, orderBy: { cardNumber: 'asc' } })).map(
      (c) => c.allocPath.map((id) => Object.keys(w.ids).find((k2) => w.ids[k2] === id)).join('>'),
    );
  /** Balances as the HO screen shows them (removed people included). */
  const balOf = async (w: W, k: string) => {
    const team = await svc.team(w.admin, w.campaignId);
    const row = [...team.members, ...(team.removedPeople ?? [])].find((m) => m.id === w.ids[k]);
    return row?.balances[w.clubId];
  };

  /**
   * THE invariants, from the DB: per person (everyone in the tenant, removed included) Received − Allocated = cards
   * HELD (counted from the card rows) + Self-redeemed; Received, Allocated ≥ 0; pool In-pool + Allocated-from-pool =
   * cards in the club; every held card's stored path ends at its holder.
   */
  const reconcile = async (w: W) => {
    const team = await svc.team(w.admin, w.campaignId);
    const pool = team.pool![w.clubId];
    expect(pool.inPool).toBe(await prisma.scratchCard.count({ where: { campaignId: w.campaignId, status: 'IN_POOL' } }));
    expect(pool.inPool + pool.allocatedFromPool).toBe(w.cards);
    const rows = new Map([...team.members, ...(team.removedPeople ?? [])].map((m) => [m.id, m]));
    for (const [k, id] of Object.entries(w.ids)) {
      const held = await prisma.scratchCard.count({ where: { campaignId: w.campaignId, status: 'HELD', holderSalesUserId: id } });
      const b = rows.get(id)?.balances[w.clubId] ?? { received: 0, allocated: 0, held: 0, selfRedeemed: 0 };
      expect({ k, net: b.received - b.allocated, held: b.held, nonNeg: b.received >= 0 && b.allocated >= 0 }).toEqual({ k, net: held + b.selfRedeemed, held, nonNeg: true });
    }
    const cards = await prisma.scratchCard.findMany({ where: { campaignId: w.campaignId, status: 'HELD' }, select: { holderSalesUserId: true, allocPath: true } });
    for (const c of cards) {
      expect(c.allocPath[c.allocPath.length - 1]).toBe(c.holderSalesUserId);
      expect(new Set(c.allocPath).size).toBe(c.allocPath.length);
    }
  };

  it('pool → NSM → ZTMSE → XSR: the cards pass THROUGH the ZNM; hop rows + paths + balances add up', async () => {
    const w = await world();
    await give(w, w.admin, 'N', 30);
    const toT = await give(w, w.jwt.N, 'T', 12);
    expect(toT.hops.map((h) => [h.from?.id, h.to?.id])).toEqual([[w.ids.N, w.ids.T]]);
    const r = await give(w, w.jwt.T, 'X', 5);
    expect(r.hops.map((h) => [h.from?.id, h.to?.id])).toEqual([
      [w.ids.T, w.ids.Z],
      [w.ids.Z, w.ids.R],
      [w.ids.R, w.ids.X],
    ]);
    expect(r.message).toMatch(/5 Gold cards allocated from Person T to Person X/);
    expect(await pathsOf(w, 'X')).toEqual(Array(5).fill('N>T>Z>R>X'));
    expect(await heldBy(w, 'T')).toBe(7);
    expect(await balOf(w, 'T')).toMatchObject({ received: 12, allocated: 5, held: 7 });
    expect(await balOf(w, 'Z')).toMatchObject({ received: 5, allocated: 5, held: 0 });
    expect(await balOf(w, 'N')).toMatchObject({ received: 30, allocated: 12, held: 18 });
    // the ZTMSE's own screen shows the same figures (actor.me) and its zone
    const mine = await svc.team(w.jwt.T, w.campaignId);
    expect(mine.actor).toMatchObject({ kind: 'ZONAL', me: { id: w.ids.T, isZonal: true }, zone: { znm: { id: w.ids.Z }, status: 'OK', label: 'ZTMSE' } });
    expect(mine.actor.me!.balances[w.clubId]).toMatchObject({ received: 12, allocated: 5, held: 7 });
    expect(mine.members.map((m) => m.id).sort()).toEqual([w.ids.Z, w.ids.R, w.ids.X, w.ids.X2].sort());
    expect(await prisma.auditLog.count({ where: { entityType: 'ScratchAllocation', metadata: { path: ['clientId'], equals: w.t } } })).toBe(3);
    await reconcile(w);
  });

  it('pool → ZTMSE with and without an NSM above; a bulk row naming a ZTMSE (pool actor) + idempotent replay', async () => {
    const w = await world();
    const a = await give(w, w.admin, 'T', 4);
    expect(a.hops.map((h) => h.to?.id)).toEqual([w.ids.N, w.ids.T]);
    const b = await give(w, w.admin, 'T3', 3);
    expect(b.hops.map((h) => [h.from, h.to?.id])).toEqual([[null, w.ids.T3]]);
    const bulkKey = `bulk-${'b'.repeat(64)}-g0-r2`;
    const first = await svc.allocate(w.admin, w.campaignId, { idempotencyKey: bulkKey, clubId: w.clubId, toSalesUserId: w.ids.T2, count: 6 });
    const again = await svc.allocate(w.admin, w.campaignId, { idempotencyKey: bulkKey, clubId: w.clubId, toSalesUserId: w.ids.T2, count: 6 });
    expect(again).toMatchObject({ allocationId: first.allocationId, replayed: true });
    expect(await heldBy(w, 'T2')).toBe(6);
    // a ZTMSE's own replay too
    const k = key();
    const g1 = await svc.allocate(w.jwt.T2, w.campaignId, { idempotencyKey: k, clubId: w.clubId, toSalesUserId: w.ids.X, count: 2 });
    const g2 = await svc.allocate(w.jwt.T2, w.campaignId, { idempotencyKey: k, clubId: w.clubId, toSalesUserId: w.ids.X, count: 2 });
    expect(g2).toMatchObject({ allocationId: g1.allocationId, replayed: true });
    expect(await heldBy(w, 'X')).toBe(2);
    await reconcile(w);
  });

  it('take back by a ZTMSE: cards it gave, cards the NSM gave, cards another ZTMSE gave, pool cards for a top-level ZTMSE, a removed rep', async () => {
    const w = await world();
    await give(w, w.admin, 'N', 20);
    await give(w, w.jwt.N, 'T', 10);
    await give(w, w.jwt.T, 'X', 6); // T → Z → R → X
    await give(w, w.jwt.N, 'X2', 5); // N → Z → R → X2
    await give(w, w.admin, 'T2', 6);
    await give(w, w.jwt.T2, 'R', 6); // T2 → Z → R
    await reconcile(w);

    const own = await take(w, w.jwt.T, 'X', 4); // on-path
    expect(own.levelsDropped.map((l) => l.person.id)).toEqual([w.ids.X, w.ids.R, w.ids.Z]);
    expect(await pathsOf(w, 'T')).toEqual(Array(8).fill('N>T'));
    await reconcile(w);

    const fromNsm = await take(w, w.jwt.T, 'X2', 2); // meeting point = N
    expect(fromNsm.hops.map((h) => [h.kind, h.from?.id, h.to?.id])).toEqual([
      ['RETRIEVE', w.ids.X2, w.ids.R],
      ['RETRIEVE', w.ids.R, w.ids.Z],
      ['RETRIEVE', w.ids.Z, w.ids.N],
      ['ALLOCATE', w.ids.N, w.ids.T],
    ]);
    expect(await balOf(w, 'T')).toMatchObject({ received: 12, allocated: 2, held: 10 });
    await reconcile(w);

    const fromT2 = await take(w, w.jwt.T, 'R', 3); // T2's cards — T2's figures drop, T receives
    expect(fromT2.levelsDropped.map((l) => l.person.id)).toEqual(expect.arrayContaining([w.ids.R, w.ids.Z, w.ids.T2]));
    expect(await balOf(w, 'T2')).toMatchObject({ received: 3, allocated: 3, held: 0 });
    await reconcile(w);

    await give(w, w.admin, 'Y', 2);
    await give(w, w.admin, 'W', 3); // pool → ZT → W (a zone with no NSM above)
    const top = await take(w, w.jwt.T3, 'W', 3); // T3 has no NSM above ⇒ via the pool
    expect(top.hops.at(-1)).toMatchObject({ kind: 'ALLOCATE', from: null, to: { id: w.ids.T3 } });
    expect(await pathsOf(w, 'T3')).toEqual(Array(3).fill('T3'));
    await reconcile(w);

    await prisma.salesUser.update({ where: { id: w.ids.X }, data: { deletedAt: new Date() } }); // X leaves holding 2
    expect((await svc.removedHoldersInternal(w.jwt.T, w.campaignId)).total).toBe(2);
    const removedTile = await svc.team(w.jwt.T, w.campaignId);
    expect(removedTile.removedHolders.map((m) => m.id)).toEqual([w.ids.X]);
    await take(w, w.jwt.T, 'X', 2);
    expect(await heldBy(w, 'X')).toBe(0);
    await reconcile(w);
  });

  it('refusals move nothing: outside the zone 403, another ZTMSE 403, ZNM → ZTMSE 403, self 422, no zone 422', async () => {
    const w = await world(20);
    await give(w, w.admin, 'T', 5);
    await give(w, w.admin, 'Y', 2);
    await give(w, w.admin, 'T2', 2);
    const before = await prisma.scratchAllocation.count({ where: { campaignId: w.campaignId } });
    const status = (p: Promise<unknown>) => p.then(() => 0, (e: { getStatus?: () => number }) => e.getStatus?.() ?? -1);
    expect(await status(give(w, w.jwt.T, 'Y', 1))).toBe(403);
    expect(await status(give(w, w.jwt.T, 'T2', 1))).toBe(403);
    expect(await status(take(w, w.jwt.T, 'Y', 1))).toBe(403);
    expect(await status(take(w, w.jwt.T, 'T2', 1))).toBe(403);
    expect(await status(give(w, w.jwt.Z, 'T', 1))).toBe(403);
    expect(await status(give(w, w.jwt.T, 'T', 1))).toBe(422);
    await prisma.salesUser.update({ where: { id: w.ids.T }, data: { zoneZnmId: null } });
    const err = await give(w, w.jwt.T, 'X', 1).catch((e) => e);
    expect(err.getStatus()).toBe(422);
    expect(err.message).toBe('Your zone is not set — ask head office to pick your ZNM on the Employee hierarchy page.');
    const noZone = await svc.team(w.jwt.T, w.campaignId);
    expect(noZone.members).toEqual([]);
    expect(noZone.actor.zone).toMatchObject({ znm: null, status: 'NO_ZONE' });
    expect(await prisma.scratchAllocation.count({ where: { campaignId: w.campaignId } })).toBe(before);
    expect(await heldBy(w, 'T')).toBe(5);
    await reconcile(w);
  });

  it('the NSM / ZNM / HO taking back cards a ZTMSE gave: the ZTMSE’s figures drop exactly', async () => {
    const w = await world(30);
    await give(w, w.admin, 'N', 20);
    await give(w, w.jwt.N, 'T', 10);
    await give(w, w.jwt.T, 'X', 10);
    await take(w, w.jwt.Z, 'X', 3); // ZNM on the path ⇒ back to the ZNM
    await take(w, w.jwt.N, 'X', 4); // NSM on the path ⇒ X → R → Z → T → N
    expect(await balOf(w, 'T')).toMatchObject({ received: 6, allocated: 6, held: 0 });
    await take(w, w.admin, 'X', 3); // HO ⇒ into the pool
    expect(await heldBy(w, 'X')).toBe(0);
    await reconcile(w);
  });

  it('zone changed while holding cards: held cards stay, gives only into the NEW zone, old-zone cards come back via the old managers', async () => {
    const w = await world(30);
    await give(w, w.admin, 'T', 12);
    await give(w, w.jwt.T, 'X', 3);
    await give(w, w.jwt.T, 'X2', 4);
    await reconcile(w);
    await prisma.salesUser.update({ where: { id: w.ids.T }, data: { zoneZnmId: w.ids.Z2 } }); // head office: zone Z → Z2 (same NSM)
    expect(await heldBy(w, 'T')).toBe(5); // own stock untouched
    await reconcile(w);
    const status = (p: Promise<unknown>) => p.then(() => 0, (e: { getStatus?: () => number }) => e.getStatus?.() ?? -1);
    expect(await status(give(w, w.jwt.T, 'X', 1))).toBe(403); // the old zone is out of reach now
    expect(await status(take(w, w.jwt.T, 'X', 1))).toBe(403);
    const toY = await give(w, w.jwt.T, 'Y', 2);
    expect(toY.hops.map((h) => h.to?.id)).toEqual([w.ids.Z2, w.ids.Y]);
    expect(await pathsOf(w, 'Y')).toEqual(Array(2).fill('N>T>Z2>Y'));
    await reconcile(w);
    const view = await svc.team(w.jwt.T, w.campaignId);
    expect(view.actor.zone).toMatchObject({ znm: { id: w.ids.Z2 }, status: 'OK' });
    expect(view.members.map((m) => m.id).sort()).toEqual([w.ids.Z2, w.ids.Y].sort());
    // the cards T put into the OLD zone: the old ZNM takes back on-path, the NSM takes back through T
    await take(w, w.jwt.Z, 'X', 1);
    expect(await heldBy(w, 'Z')).toBe(1);
    await reconcile(w);
    const viaT = await take(w, w.jwt.N, 'X2', 4);
    expect(viaT.levelsDropped.map((l) => l.person.id)).toEqual([w.ids.X2, w.ids.R, w.ids.Z, w.ids.T]);
    expect(await balOf(w, 'T')).toMatchObject({ received: 8, allocated: 5, held: 3 });
    await reconcile(w);
  });

  it('removed ZNM: giving into the zone is refused (says why); taking back from the zone still works', async () => {
    const w = await world(20);
    await give(w, w.admin, 'T', 8);
    await give(w, w.jwt.T, 'X', 5);
    await prisma.salesUser.update({ where: { id: w.ids.Z }, data: { deletedAt: new Date() } });
    const err = await give(w, w.jwt.T, 'X2', 1).catch((e) => e);
    expect(err.getStatus()).toBe(422);
    expect(err.message).toMatch(/ZNM of your zone has been removed/);
    expect((await svc.team(w.jwt.T, w.campaignId)).actor.zone).toMatchObject({ status: 'ZNM_REMOVED', znm: { id: w.ids.Z, removed: true } });
    await reconcile(w);
    const back = await take(w, w.jwt.T, 'X', 3);
    expect(back.levelsDropped.map((l) => l.person.id)).toEqual([w.ids.X, w.ids.R, w.ids.Z]);
    expect(await heldBy(w, 'T')).toBe(6);
    await reconcile(w);
  });

  it('vacant (inactive) ZNM: giving still passes THROUGH it like any inactive manager; giving TO it is refused', async () => {
    const w = await world(20);
    await give(w, w.admin, 'T', 8);
    await prisma.salesUser.update({ where: { id: w.ids.Z }, data: { isActive: false } });
    const r = await give(w, w.jwt.T, 'X', 3);
    expect(r.hops.map((h) => h.to?.id)).toEqual([w.ids.Z, w.ids.R, w.ids.X]);
    expect(await balOf(w, 'Z')).toMatchObject({ received: 3, allocated: 3, held: 0 });
    await reconcile(w);
    const toZnm = await give(w, w.jwt.T, 'Z', 1).catch((e) => e);
    expect(toZnm.getStatus()).toBe(422);
    expect(toZnm.message).toMatch(/inactive/);
    expect((await svc.team(w.jwt.T, w.campaignId)).actor.zone).toMatchObject({ status: 'ZNM_INACTIVE' });
    await take(w, w.jwt.T, 'X', 2);
    await reconcile(w);
  });

  itServer('race: the ZTMSE and the NSM take back the same 8 cards at once — every card moves once', async () => {
    const w = await world(20);
    await give(w, w.admin, 'N', 10);
    await give(w, w.jwt.N, 'T', 10);
    await give(w, w.jwt.T, 'X', 8);
    const outs = await Promise.all([settle(take(w, w.jwt.T, 'X', 6)), settle(take(w, w.jwt.N, 'X', 6))]);
    expect(outs.filter((o) => o.ok)).toHaveLength(1);
    expect((outs.find((o) => !o.ok) as { error: Error }).error.message).toMatch(/Nothing was moved/);
    expect(await heldBy(w, 'X')).toBe(2);
    expect((await heldBy(w, 'T')) + (await heldBy(w, 'N'))).toBe(8);
    await reconcile(w);
  });

  itServer('race: two gives from the same ZTMSE stock (10 cards, 6 each) — exactly one wins', async () => {
    const w = await world(10);
    await give(w, w.admin, 'T', 10);
    const outs = await Promise.all([settle(give(w, w.jwt.T, 'X', 6)), settle(give(w, w.jwt.T, 'X2', 6))]);
    expect(outs.filter((o) => o.ok)).toHaveLength(1);
    expect((await heldBy(w, 'X')) + (await heldBy(w, 'X2'))).toBe(6);
    expect(await heldBy(w, 'T')).toBe(4);
    await reconcile(w);
  });

  itServer('storm: the same ZTMSE request id fired 6× in parallel ⇒ ONE movement', async () => {
    const w = await world(10);
    await give(w, w.admin, 'T', 10);
    const k = key();
    const outs = await Promise.all(
      Array.from({ length: 6 }, () => settle(svc.allocate(w.jwt.T, w.campaignId, { idempotencyKey: k, clubId: w.clubId, toSalesUserId: w.ids.X, count: 3 }))),
    );
    expect(outs.filter((o) => !o.ok).map((o) => (o as { error: Error }).error.message)).toEqual([]);
    expect(new Set(outs.map((o) => (o as { value: { allocationId: string } }).value.allocationId)).size).toBe(1);
    expect(await heldBy(w, 'X')).toBe(3);
    await reconcile(w);
  });

  // Tight stock (6 × 3 > 10): before the key lock, a twin skipped the winner's locked cards and failed "holds only …".
  itServer('storm: the same ZTMSE take-back request id fired 6× in parallel ⇒ ONE movement', async () => {
    const w = await world(10);
    await give(w, w.admin, 'T', 10);
    await give(w, w.jwt.T, 'X', 10);
    const k = key();
    const outs = await Promise.all(
      Array.from({ length: 6 }, () => settle(svc.retrieve(w.jwt.T, w.campaignId, { idempotencyKey: k, clubId: w.clubId, fromSalesUserId: w.ids.X, count: 3 }))),
    );
    expect(outs.filter((o) => !o.ok).map((o) => (o as { error: Error }).error.message)).toEqual([]);
    expect(new Set(outs.map((o) => (o as { value: { allocationId: string } }).value.allocationId)).size).toBe(1);
    expect(await heldBy(w, 'X')).toBe(7);
    await reconcile(w);
  });
});
