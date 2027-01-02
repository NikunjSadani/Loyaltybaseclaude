/**
 * Spin-the-Wheel, outlet side × REAL Postgres: races that PGlite (one connection) cannot show
 * (SPIN-WHEEL-MODULE-PLAN.md §7.1, §14.2).
 *
 * HOW TO RUN, from api/:  npx jest --config ./test/jest-e2e.json spin-play --maxWorkers=1
 *
 * ⚠️ Only two databases are allowed, both on this machine: gifsy_spin_dev, and the throw-away e2e_shared_… one that
 * scripts/db-tests.mjs (`npm run test:db`) makes for each suite. The address comes from DATABASE_URL, else api/.env. With any
 * other address it is skipped, and it stops before its first write unless current_database() is the same name. It creates no
 * database. It works under its own new clients and at the end removes only the rows it created.
 *
 * One API server lets only a few outlet writes into the database at once (core/spin-gate.ts), so the crowds here are spread over
 * SERVERS servers, each with its own connections, as on Cloud Run.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseEnv } from 'node:util';
import { HttpException, Logger } from '@nestjs/common';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';
import { Pool } from 'pg';
import type { PrismaService } from '../src/prisma/prisma.service';
import { lockSpinRows, readDbClock, SpinBusyError, withSpinTx } from '../src/spin/core';
import type { SpinActor } from '../src/spin/play/spin-actor';
import { SpinMessengerService } from '../src/spin/play/spin-messenger.service';
import { SpinPanService } from '../src/spin/play/spin-pan.service';
import { SpinPlayService } from '../src/spin/play/spin-play.service';
import { SPIN_LIMITS, termsOf } from '../src/spin/play/play-rules';
import { SpinRateLimitService } from '../src/spin/play/spin-rate-limit.service';
import { SpinSetupService } from '../src/spin/setup/spin-setup.service';

jest.setTimeout(300_000);

const ALLOWED_DB = /^(gifsy_spin_dev|e2e_shared_\d+_[0-9a-f]+)$/;

/** The address and its database name, or null when it is not an allowed one on this machine. Never print the address. */
function testDb(): { url: string; name: string } | null {
  const envFile = join(__dirname, '..', '.env');
  const raw = process.env.DATABASE_URL ?? (existsSync(envFile) ? parseEnv(readFileSync(envFile, 'utf8')).DATABASE_URL : undefined);
  if (!raw) return null;
  try {
    const u = new URL(raw);
    const name = u.pathname.slice(1);
    // pg lets ?host= / ?hostaddr= replace the host.
    const local = ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname) && !u.searchParams.has('host') && !u.searchParams.has('hostaddr');
    return local && ALLOWED_DB.test(name) ? { url: raw, name } : null;
  } catch {
    return null;
  }
}

const TEST_DB = testDb();
if (!TEST_DB) console.warn('SKIPPED: the wheel race tests run only on a local gifsy_spin_dev or e2e_shared_… database (DATABASE_URL).');
const d = TEST_DB ? describe : describe.skip;
const SERVERS = 12;
const rid = () => randomBytes(4).toString('hex');

d('Spin wheel, outlet side × real Postgres', () => {
  let pool: Pool;
  let prisma: PrismaClient;
  /** Staff work on connections of their own: behind the crowd in one pool, a stop would simply come last and prove nothing. */
  let staffPool: Pool;
  let staffDb: PrismaClient;
  /** Every call goes to the next server. */
  const servers: { pool: Pool; db: PrismaClient; play: SpinPlayService }[] = [];
  let turn = 0;
  const server = () => servers[turn++ % servers.length];
  const play = {
    spin: (...a: Parameters<SpinPlayService['spin']>) => server().play.spin(...a),
    chooseGift: (...a: Parameters<SpinPlayService['chooseGift']>) => server().play.chooseGift(...a),
    submitClaim: (...a: Parameters<SpinPlayService['submitClaim']>) => server().play.submitClaim(...a),
  };
  let newServer: (max?: number) => (typeof servers)[number];
  /** Stands in for storage: key → size. */
  const photos = new Map<string, number>();
  const clientId = `spin${rid()}`;
  const otherClientId = `${clientId}b`;
  let seq = 0;
  let created = false;

  beforeAll(async () => {
    pool = new Pool({ connectionString: TEST_DB!.url, max: 10 });
    const { rows } = await pool.query<{ db: string }>('SELECT current_database() AS db');
    if (rows[0].db !== TEST_DB!.name) throw new Error('Refusing to run: the server reports a different database');
    const { rows: t } = await pool.query<{ ok: boolean }>(`SELECT to_regclass('public.spin_messages') IS NOT NULL AS ok`);
    if (!t[0].ok) throw new Error('Refusing to run: the wheel migrations are not applied');
    prisma = new PrismaClient({ adapter: new PrismaPg(pool) });
    staffPool = new Pool({ connectionString: TEST_DB!.url, max: 4 });
    staffDb = new PrismaClient({ adapter: new PrismaPg(staffPool) });
    Logger.overrideLogger(['error', 'fatal']); // every claim here warns that no template is set
    const storage = {
      uploadFile: async (b: Buffer, k: string) => void photos.set(k, b.length),
      statObject: async (k: string) => (photos.has(k) ? { size: photos.get(k), contentType: 'image/jpeg' } : null),
      deleteFile: async (k: string) => void photos.delete(k),
    };
    newServer = (max) => {
      const own = new Pool({ connectionString: TEST_DB!.url, ...(max ? { max } : {}) });
      const db = new PrismaClient({ adapter: new PrismaPg(own) });
      const p = db as unknown as PrismaService;
      const messenger = new SpinMessengerService(p, { sendTrackedWhatsappTemplate: jest.fn() } as never, { isWhatsappConfigured: () => false } as never);
      return { pool: own, db, play: new SpinPlayService(p, new SpinPanService(storage as never), messenger) };
    };
    for (let i = 0; i < SERVERS; i++) servers.push(newServer(5));
    await prisma.client.createMany({
      data: [clientId, otherClientId].map((id) => ({ id, internalName: id, status: 'ACTIVE' as const, onboardedAt: new Date(), features: { spinWheel: true }, branding: {}, approvalHierarchy: {}, notifications: {}, invoicing: {}, wallet: {} })),
    });
    created = true;
  });

  afterAll(async () => {
    if (created) await cleanUp();
    for (const s of servers) {
      await s.db.$disconnect();
      await s.pool.end();
    }
    await staffDb?.$disconnect();
    await staffPool?.end();
    await prisma?.$disconnect();
    await pool?.end();
  });

  /** Only rows of this run's own clients, children first. */
  async function cleanUp() {
    const where = { clientId: { in: [clientId, otherClientId] } };
    await prisma.spinMessage.deleteMany({ where });
    await prisma.spinChange.deleteMany({ where });
    await prisma.spinWin.deleteMany({ where });
    await prisma.spinPlay.deleteMany({ where });
    await prisma.spinSession.deleteMany({ where });
    await prisma.spinRateLimit.deleteMany({ where });
    await prisma.spinEntry.deleteMany({ where });
    await prisma.spinPrize.deleteMany({ where });
    await prisma.spinRule.deleteMany({ where });
    await prisma.spinTier.deleteMany({ where });
    await prisma.spinCampaign.deleteMany({ where });
    await prisma.outlet.deleteMany({ where });
    await prisma.outletType.deleteMany({ where: { id: clientId } });
    await prisma.channelPartner.deleteMany({ where });
    await prisma.user.deleteMany({ where });
    await prisma.client.deleteMany({ where: { id: { in: [clientId, otherClientId] } } });
  }

  async function world(o: { cap?: number; stock?: number; gifts?: number; clientId?: string } = {}) {
    const client = o.clientId ?? clientId;
    const c = await prisma.spinCampaign.create({
      data: { clientId: client, code: `c-${rid()}`, name: 'Race', status: 'LIVE', startAt: new Date(Date.now() - 3_600_000), endAt: new Date(Date.now() + 3_600_000), createdById: 'u' },
    });
    const scope = { clientId: client, campaignId: c.id };
    const tier = await prisma.spinTier.create({ data: { ...scope, name: 'Gold', nameKey: 'GOLD' } });
    const rule = await prisma.spinRule.create({ data: { ...scope, tierId: tier.id, zoneName: 'North', zoneKey: 'NORTH', winChanceBp: 10_000, cap: o.cap ?? 100 } });
    const gifts: string[] = [];
    for (let i = 0; i < (o.gifts ?? 1); i++) {
      gifts.push((await prisma.spinPrize.create({ data: { ...scope, tierId: tier.id, name: `Gift ${i}`, valuePaise: 100n, stock: o.stock ?? 100 } })).id);
    }
    const outlet = async (spinsTotal = 1) => {
      const mobile = `98${String(10_000_000 + ++seq)}`;
      const e = await prisma.spinEntry.create({ data: { ...scope, outletKey: `M:${mobile}`, name: 'Shop', mobile, tierId: tier.id, zoneName: 'North', zoneKey: 'NORTH', spinsTotal, createdById: 'u' } });
      const s = await prisma.spinSession.create({ data: { ...scope, tokenHash: randomBytes(32).toString('hex'), otpCodeId: randomUUID(), mobile, expiresAt: new Date(Date.now() + 3_600_000) } });
      return { id: e.id, mobile, actor: { door: 'LINK', ...scope, mobile, sessionId: s.id } as SpinActor };
    };
    const outlets = (n: number, spins = 1) => Promise.all(Array.from({ length: n }, () => outlet(spins)));
    /** Stored counters always agree with the stored plays, wins and reservations. */
    const check = async () => {
      const [plays, wins, r, prizes, entries] = await Promise.all([
        prisma.spinPlay.findMany({ where: scope }),
        prisma.spinWin.findMany({ where: scope }),
        prisma.spinRule.findUniqueOrThrow({ where: { id: rule.id } }),
        prisma.spinPrize.findMany({ where: scope }),
        prisma.spinEntry.findMany({ where: scope }),
      ]);
      expect(r.winners).toBe(wins.length);
      expect(plays.filter((x) => x.result === 'WIN')).toHaveLength(wins.length);
      expect(wins.length).toBeLessThanOrEqual(r.cap);
      for (const e of entries) {
        const mine = plays.filter((x) => x.entryId === e.id);
        expect(mine.map((x) => x.seq).sort((a, b) => a - b)).toEqual(Array.from({ length: e.spinsUsed }, (_, i) => i + 1));
        expect(e.spinsUsed).toBeLessThanOrEqual(e.spinsTotal);
      }
      for (const p of prizes) {
        expect(p.reserved).toBe(wins.filter((w) => w.prizeId === p.id).length);
        expect(p.reserved).toBeLessThanOrEqual(p.stock);
      }
      return { plays, wins, prizes };
    };
    return { c, scope, ruleId: rule.id, gifts, outlet, outlets, check };
  }

  /** What the web page does on "busy": the same request again, with the same key. */
  async function untilNotBusy<T>(fn: () => Promise<T>): Promise<T> {
    for (let i = 0; ; i++) {
      busy.calls++;
      try {
        return await fn();
      } catch (e) {
        if (!(e instanceof SpinBusyError)) throw e;
        busy.errors++;
        if (i >= 20) throw e;
      }
    }
  }
  const busy = { calls: 0, errors: 0 };
  /** Starts `then` when `n` of the calls made through `count` have ended, so a change lands in the middle of the crowd. */
  function after<T>(n: number, then: () => Promise<T>) {
    let done = 0;
    let go!: () => void;
    const ready = new Promise<void>((ok) => (go = ok));
    const count = <R>(p: Promise<R>): Promise<R> => p.finally(() => ++done >= n && go());
    return { count, result: ready.then(then) };
  }
  /** All at once. The campaign queue (core/locks.ts) lets a stop or an edit in between. */
  const crowd = <A, R>(items: A[], fn: (a: A, i: number) => Promise<R>) => Promise.allSettled(items.map(fn));
  /** How long staff waited for the campaign lock, in ms, per round. */
  async function timed<T>(into: number[], fn: () => Promise<T>): Promise<T> {
    const t = Date.now();
    const r = await fn();
    into.push(Date.now() - t);
    return r;
  }
  const ok = (rs: PromiseSettledResult<unknown>[]) => rs.filter((r) => r.status === 'fulfilled').length;
  /** Ends the campaign the way Close does; returns the stop time. */
  const stopNow = (campaignId: string) =>
    withSpinTx(staffDb, async (tx) => {
      const l = await lockSpinRows(tx, { clientId, campaignId, mode: 'UPDATE' });
      await tx.spinCampaign.update({ where: { id: campaignId }, data: { status: 'CLOSED', closedAt: l.now } });
      return l.now;
    });
  /** The campaigns here have no terms of their own. */
  const TERMS_HASH = termsOf({ terms: null, consentText: null }).termsHash;
  const PHOTO = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4, 5, 6, 7, 8]);
  /** Submits the claim of an outlet that has chosen a gift. */
  const claim = (o: { id: string; actor: SpinActor }) =>
    untilNotBusy(() =>
      play.submitClaim(
        o.actor,
        o.id,
        { version: '1', name: 'Asha', address: '1 Main Road', panNumber: 'ABCDE1234F', termsHash: TERMS_HASH },
        { buffer: PHOTO } as Express.Multer.File,
      ),
    );
  const spin = (o: { id: string; actor: SpinActor }, key: string = randomUUID()) => untilNotBusy(() => play.spin(o.actor, o.id, { requestKey: key, termsHash: TERMS_HASH }));
  const codes = (rs: PromiseSettledResult<unknown>[]) =>
    rs.filter((r): r is PromiseRejectedResult => r.status === 'rejected').map((r) => (r.reason instanceof HttpException ? (r.reason.getResponse() as { details?: { code?: string } }).details?.code : String(r.reason)));

  it('50 outlets spin at once: exactly as many winners as the cap', async () => {
    const w = await world({ cap: 7 });
    const rs = await Promise.all((await w.outlets(50)).map((o) => spin(o)));
    expect(rs.filter((r) => r.result === 'WIN')).toHaveLength(7);
    const { plays } = await w.check();
    expect(plays).toHaveLength(50);
    expect(plays.filter((p) => p.lossReason === 'CAP_FULL')).toHaveLength(43);
  });

  it('50 outlets spin at once with 3 gifts: no gift is won twice', async () => {
    const w = await world({ stock: 3 });
    const rs = await Promise.all((await w.outlets(50)).map((o) => spin(o)));
    expect(rs.filter((r) => r.result === 'WIN')).toHaveLength(3);
    await w.check();
  });

  it('50 requests of ONE outlet with 5 spins: 5 plays, one win, 45 refusals', async () => {
    const w = await world();
    const o = await w.outlet(5);
    const rs = await Promise.allSettled(Array.from({ length: 50 }, () => spin(o)));
    expect(codes(rs)).toEqual(Array(45).fill('NO_SPINS'));
    const { plays, wins } = await w.check();
    expect([plays.length, wins.length]).toEqual([5, 1]);
  });

  it('50 first requests with ONE key: one spin and one answer', async () => {
    const w = await world();
    const o = await w.outlet(5);
    const key = randomUUID();
    const rs = await Promise.all(Array.from({ length: 50 }, () => spin(o, key)));
    expect(new Set(rs.map((r) => JSON.stringify(r)))).toEqual(new Set([JSON.stringify({ result: 'WIN', spinNumber: 1, spinsTotal: 5, spinsRemaining: 4, hasWon: true })]));
    expect((await w.check()).plays).toHaveLength(1);
  });

  it('both doors at once share the same spins and cannot both win', async () => {
    const w = await world();
    const mobile = `97${String(10_000_000 + ++seq)}`;
    await prisma.outletType.create({ data: { id: clientId, code: clientId, name: 'Wheel race test' } });
    const user = await prisma.user.create({ data: { clientId, phone: mobile, name: 'A', role: 'SSS', status: 'ACTIVE' } });
    const partner = await prisma.channelPartner.create({ data: { clientId, userId: user.id, partnerCode: rid(), businessName: 'Shop', ownerName: 'A', phone: mobile } });
    const outlet = await prisma.outlet.create({ data: { clientId, outletTypeId: clientId, outletCode: rid(), name: 'Shop', city: 'Pune', state: 'MH', partnerId: partner.id } });
    const o = await w.outlet(4);
    await prisma.spinEntry.update({ where: { id: o.id }, data: { outletId: outlet.id, outletCode: outlet.outletCode, outletKey: `ID:${outlet.outletCode.toUpperCase()}` } });
    const s = await prisma.spinSession.create({ data: { ...w.scope, tokenHash: randomBytes(32).toString('hex'), otpCodeId: randomUUID(), mobile, expiresAt: new Date(Date.now() + 3_600_000) } });
    const link: SpinActor = { door: 'LINK', ...w.scope, mobile, sessionId: s.id };
    const portal: SpinActor = { door: 'PORTAL', clientId, partnerId: partner.id, mobile, userId: user.id };
    const rs = await Promise.allSettled(Array.from({ length: 20 }, (_, i) => spin({ id: o.id, actor: i % 2 ? link : portal })));
    expect(codes(rs)).toEqual(Array(16).fill('NO_SPINS'));
    expect((await w.check()).wins).toHaveLength(1);
  });

  it('the last unit of a gift goes to one winner; the other can still take the other gift', async () => {
    for (let round = 0; round < 10; round++) {
      const w = await world({ stock: 1, gifts: 2 });
      const [a, b] = await w.outlets(2);
      expect([(await spin(a)).result, (await spin(b)).result]).toEqual(['WIN', 'WIN']);
      const rs = await Promise.allSettled([a, b].map((o) => untilNotBusy(() => play.chooseGift(o.actor, o.id, w.gifts[0]))));
      expect(codes(rs)).toEqual(['GIFT_GONE']);
      const late = rs[0].status === 'rejected' ? a : b;
      await play.chooseGift(late.actor, late.id, w.gifts[1]);
      const { prizes } = await w.check();
      expect(prizes.map((p) => p.reserved)).toEqual([1, 1]);
    }
  });

  it('spins and gift choices together never promise more gifts than there are', async () => {
    const w = await world({ stock: 5, gifts: 2 });
    const first = await w.outlets(6);
    for (const o of first) expect((await spin(o)).result).toBe('WIN');
    const more = await w.outlets(30);
    const [choices] = await Promise.all([
      Promise.allSettled(first.map((o, i) => untilNotBusy(() => play.chooseGift(o.actor, o.id, w.gifts[i % 2])))),
      Promise.all(more.map((o) => spin(o))),
    ]);
    expect(codes(choices)).toEqual([]);
    const { wins } = await w.check();
    expect(wins).toHaveLength(10);
  });

  it('a stop racing spins and choices: nothing is saved after the stop time', async () => {
    const seen = { spins: [0, 0], choices: [0, 0] }; // saved, refused
    const waits: number[] = [];
    for (let round = 0; round < 4; round++) {
      const w = await world({ gifts: 2 });
      const winners = await w.outlets(20);
      await Promise.all(winners.map((o) => spin(o)));
      const others = await w.outlets(60);
      const race = after(2 + round * 4, () => timed(waits, () => stopNow(w.c.id)));
      const [spins, choices, stoppedAt] = await Promise.all([
        crowd(others, (o) => race.count(spin(o))),
        // Half at once, half spread out: a choice is quicker than a spin, so all at once would all be saved before the stop.
        crowd(winners, (o, i) => new Promise((r) => setTimeout(r, Math.max(0, i - 9) * 40)).then(() => race.count(untilNotBusy(() => play.chooseGift(o.actor, o.id, w.gifts[i % 2]))))),
        race.result,
      ]);
      for (const code of [...codes(spins), ...codes(choices)]) expect(code).toBe('CAMPAIGN_STOPPED');
      const { plays, wins } = await w.check();
      expect(plays).toHaveLength(20 + ok(spins));
      // freshView can be refused only before the write, so every saved choice was answered.
      expect(wins.filter((x) => x.chosenAt)).toHaveLength(ok(choices));
      for (const p of plays) expect(p.playedAt.getTime()).toBeLessThanOrEqual(stoppedAt.getTime());
      for (const x of wins) if (x.chosenAt) expect(x.chosenAt.getTime()).toBeLessThanOrEqual(stoppedAt.getTime());
      for (const [k, rs] of [['spins', spins], ['choices', choices]] as const) {
        seen[k][0] += ok(rs);
        seen[k][1] += rs.length - ok(rs);
      }
    }
    console.log(`Stop against spins and choices [saved, refused]: ${JSON.stringify(seen)}; the stop took ${waits.join(', ')} ms`);
    for (const n of [...seen.spins, ...seen.choices]) expect(n).toBeGreaterThan(0);
  });

  it('a stop racing claims: each one is saved whole with its photo, or refused with nothing left behind', async () => {
    const seen = [0, 0];
    for (let round = 0; round < 4; round++) {
      const w = await world();
      const outlets = await w.outlets(40);
      await Promise.all(outlets.map((o) => spin(o)));
      await Promise.all(outlets.map((o) => untilNotBusy(() => play.chooseGift(o.actor, o.id, w.gifts[0]))));
      const stop = new Promise((r) => setTimeout(r, 40 + round * 60)).then(() => stopNow(w.c.id));
      const [claims, stoppedAt] = await Promise.all([crowd(outlets, claim), stop]);
      for (const code of codes(claims)) expect(code).toBe('CAMPAIGN_STOPPED');
      const { wins } = await w.check();
      const saved = wins.filter((x) => x.claimStatus === 'SUBMITTED');
      expect(saved).toHaveLength(ok(claims));
      for (const x of saved) {
        expect(x.submittedAt!.getTime()).toBeLessThanOrEqual(stoppedAt.getTime());
        expect([x.panNumber, x.claimantName, photos.has(x.panImageKey!)]).toEqual(['ABCDE1234F', 'Asha', true]);
      }
      for (const x of wins) if (x.claimStatus !== 'SUBMITTED') expect([x.claimStatus, x.panNumber, x.panImageKey, x.submittedAt]).toEqual(['CHOSEN', null, null, null]);
      expect([...photos.keys()].filter((k) => k.includes(w.c.id))).toHaveLength(saved.length);
      expect(await prisma.spinMessage.count({ where: { campaignId: w.c.id } })).toBe(saved.length);
      seen[0] += saved.length;
      seen[1] += claims.length - saved.length;
    }
    console.log(`Stop against claims [saved, refused]: ${JSON.stringify(seen)}`);
    for (const n of seen) expect(n).toBeGreaterThan(0);
  });

  it('requests that wait for a lock past the end time are refused, although they arrived before it', async () => {
    const w = await world({ gifts: 2 });
    const [chooser, claimer, ...spinners] = await w.outlets(12);
    for (const o of [chooser, claimer]) await spin(o);
    await play.chooseGift(claimer.actor, claimer.id, w.gifts[0]);
    const before = await w.check();
    const endAt = new Date((await readDbClock(prisma)).getTime() + 1_500);
    await prisma.spinCampaign.update({ where: { id: w.c.id }, data: { endAt } });

    let requests!: Promise<PromiseSettledResult<unknown>[]>;
    await staffDb.$transaction(
      async (tx) => {
        await lockSpinRows(tx, { clientId, campaignId: w.c.id, mode: 'UPDATE' });
        requests = Promise.allSettled([...spinners.map((o) => spin(o)), untilNotBusy(() => play.chooseGift(chooser.actor, chooser.id, w.gifts[1])), claim(claimer)]);
        // All of them must be waiting for this lock BEFORE the end, or the test proves nothing.
        const waiting = async () => {
          const [{ n }] = await staffDb.$queryRaw<{ n: number }[]>`
            SELECT count(*)::int AS n FROM pg_stat_activity
             WHERE datname = current_database() AND wait_event_type = 'Lock' AND query LIKE '%pg_advisory_xact_lock_shared%spin_campaign_queue%'`;
          return n;
        };
        while ((await waiting()) < 12) {
          if ((await readDbClock(staffDb)) >= endAt) throw new Error('The requests did not reach the lock before the end time');
          await new Promise((r) => setTimeout(r, 20));
        }
        while ((await readDbClock(tx)).getTime() < endAt.getTime() + 50) await new Promise((r) => setTimeout(r, 20));
      },
      { timeout: 15_000 },
    );
    expect(codes(await requests)).toEqual(Array(12).fill('CAMPAIGN_STOPPED'));
    const now = await w.check();
    expect(now.plays).toHaveLength(before.plays.length);
    const plain = (wins: typeof now.wins) => wins.map((x) => [x.id, x.version, x.claimStatus, x.prizeId, x.panNumber, x.panImageKey]).sort();
    expect(plain(now.wins)).toEqual(plain(before.wins));
    expect([...photos.keys()].filter((k) => k.includes(w.c.id))).toEqual([]);
  });

  it('the end time passing while spins arrive: no spin is dated at or after it', async () => {
    const seen = [0, 0];
    for (let round = 0; round < 3; round++) {
      const w = await world();
      const others = await w.outlets(50);
      const endAt = new Date((await readDbClock(prisma)).getTime() + 400);
      await prisma.spinCampaign.update({ where: { id: w.c.id }, data: { endAt } });
      const rs = await Promise.allSettled(others.map((o, i) => new Promise((r) => setTimeout(r, i * 16)).then(() => spin(o))));
      for (const code of codes(rs)) expect(code).toBe('CAMPAIGN_STOPPED');
      const { plays } = await w.check();
      expect(plays).toHaveLength(ok(rs));
      for (const p of plays) expect(p.playedAt.getTime()).toBeLessThan(endAt.getTime());
      seen[0] += ok(rs);
      seen[1] += rs.length - ok(rs);
    }
    console.log(`End time against spins [saved, refused]: ${JSON.stringify(seen)}`);
    for (const n of seen) expect(n).toBeGreaterThan(0);
  });

  it('Postgres: a later SHARED advisory lock waits behind a waiting exclusive one, while a FOR SHARE row lock passes it', async () => {
    const w = await world();
    const ID = [w.c.id];
    const locks = {
      advisory: [`SELECT pg_advisory_xact_lock_shared(hashtext('spin-race-test'), hashtext($1))`, `SELECT pg_advisory_xact_lock(hashtext('spin-race-test'), hashtext($1))`],
      row: ['SELECT 1 FROM spin_campaigns WHERE id = $1 FOR SHARE', 'SELECT 1 FROM spin_campaigns WHERE id = $1 FOR UPDATE'],
    };
    const latePasses: Record<string, boolean> = {};
    for (const [kind, [shared, exclusive]] of Object.entries(locks)) {
      const [running, staff, late] = await Promise.all([pool.connect(), pool.connect(), pool.connect()]);
      const pause = () => new Promise((r) => setTimeout(r, 150));
      try {
        for (const c of [running, staff, late]) await c.query('BEGIN');
        await running.query(shared, ID);
        let staffHas = false;
        let lateHas = false;
        const a = staff.query(exclusive, ID).then(() => (staffHas = true));
        await pause();
        const b = late.query(shared, ID).then(() => (lateHas = true));
        await pause();
        expect(staffHas).toBe(false);
        latePasses[kind] = lateHas;
        await running.query('COMMIT');
        if (lateHas) await late.query('COMMIT');
        await a;
        await staff.query('COMMIT');
        await b;
        if (kind === 'advisory') await late.query('COMMIT');
      } finally {
        for (const c of [running, staff, late]) c.release(true);
      }
    }
    expect(latePasses).toEqual({ advisory: false, row: true });
  });

  it('Close and Pause are prompt under steady traffic: they wait only for the writes already running', async () => {
    const setup = new SpinSetupService(staffDb as unknown as PrismaService, {} as never);
    const staff = { sub: 'staff', role: 'GIFSY_ADMIN', assumed: true, clientId, phone: '', name: 'Staff' } as never;
    const CROWD = 20;
    const took: Record<string, number[]> = { CLOSE: [], PAUSE: [] };
    const late: number[] = [];
    for (const action of ['CLOSE', 'PAUSE', 'CLOSE', 'PAUSE'] as const) {
      const w = await world();
      const outlets = await w.outlets(CROWD, 1_000);
      let saved = 0;
      const refusals: unknown[] = [];
      const giveUp = Date.now() + 6_000;
      const visitors = outlets.map(async (o) => {
        while (Date.now() < giveUp) {
          try {
            await spin(o);
            saved++;
          } catch (e) {
            refusals.push(...codes([{ status: 'rejected', reason: e }]));
            return;
          }
        }
      });
      await new Promise((r) => setTimeout(r, 700));
      const askedAt = await readDbClock(staffDb);
      const t = Date.now();
      if (action === 'CLOSE') await setup.closeCampaign(staff, w.c.id, { version: w.c.version, confirm: true, reason: 'test' }, true);
      else await setup.switchCampaign(staff, w.c.id, 'PAUSE', { version: w.c.version, reason: 'test' }, true);
      took[action].push(Date.now() - t);
      await Promise.all(visitors);

      const { plays } = await w.check();
      expect(plays).toHaveLength(saved);
      const c = await prisma.spinCampaign.findUniqueOrThrow({ where: { id: w.c.id } });
      const stoppedAt = (c.closedAt ?? c.pausedAt)!;
      for (const p of plays) expect(p.playedAt.getTime()).toBeLessThanOrEqual(stoppedAt.getTime());
      late.push(plays.filter((p) => p.playedAt > askedAt).length);
      if (refusals.length) expect(refusals).toEqual(Array(CROWD).fill(action === 'CLOSE' ? 'CAMPAIGN_STOPPED' : 'CAMPAIGN_PAUSED'));
      if (late.at(-1)! === 0) throw new Error('No spin was running when staff asked, so this proved nothing');
    }
    console.log(`Under steady traffic of ${CROWD} visitors: ${JSON.stringify(took)} ms; spins saved after staff asked: ${late.join(', ')}`);
    // At most the spins already running, plus those that started while the staff request was on its way.
    for (const n of late) expect(n).toBeLessThanOrEqual(CROWD * 2);
    for (const ms of [...took.CLOSE, ...took.PAUSE]) expect(ms).toBeLessThan(2_000);
  });

  /**
   * One server exactly as in production: pg's default pool, shared by every client. `before` is how it was without the slots:
   * each outlet write opens its transaction at once.
   */
  it('200 outlets wait behind a 6-second staff lock: ordinary queries of the same server stay fast', async () => {
    const measure = async (kind: 'before' | 'after') => {
      const w = await world({ cap: 300, stock: 300 });
      const other = await world({ clientId: otherClientId });
      const outlets = await w.outlets(200);
      const neighbour = await other.outlet();
      const s = newServer();
      const limits = new SpinRateLimitService(s.db as unknown as PrismaService);
      try {
        const queries: Promise<number>[] = [];
        const transactions: Promise<boolean>[] = [];
        let crowdDone!: Promise<PromiseSettledResult<unknown>[]>;
        let signIns!: Promise<PromiseSettledResult<unknown>[]>;
        let neighbourMs!: Promise<number>;
        let most = 0;
        await staffDb.$transaction(
          async (tx) => {
            await lockSpinRows(tx, { ...w.scope, mode: 'UPDATE' });
            const until = Date.now() + 6_000;
            if (kind === 'before') {
              const share = { ...w.scope, mode: 'SHARE' as const };
              crowdDone = Promise.allSettled(outlets.map((o) => s.db.$transaction((t) => lockSpinRows(t, { ...share, entryId: o.id }), { maxWait: 10_000, timeout: 15_000 })));
              signIns = Promise.resolve([]);
              neighbourMs = Promise.resolve(-1);
            } else {
              crowdDone = Promise.allSettled(outlets.map((o) => s.play.spin(o.actor, o.id, { requestKey: randomUUID(), termsHash: TERMS_HASH })));
              // Sign-ins wait for the same lock, through the foreign key of their counter.
              signIns = Promise.allSettled(Array.from({ length: 20 }, (_, i) => limits.take({ ...w.scope, scope: 'LOOKUP_IP', subject: `ip${i}`, limit: 5, windowMs: 60_000 })));
            }
            await new Promise((r) => setTimeout(r, 1_000)); // the crowd has arrived
            if (kind === 'after') {
              const t = Date.now();
              neighbourMs = s.play.spin(neighbour.actor, neighbour.id, { requestKey: randomUUID(), termsHash: TERMS_HASH }).then(() => Date.now() - t);
            }
            while (Date.now() < until) {
              const t = Date.now();
              queries.push(s.db.client.findUnique({ where: { id: otherClientId } }).then(() => Date.now() - t));
              // As other modules do it, with Prisma's default limits: 2 s to get a connection.
              transactions.push(s.db.$transaction((x) => x.client.count({ where: { id: otherClientId } })).then(() => true, () => false));
              if (kind === 'after') most = Math.max(most, s.pool.totalCount - s.pool.idleCount);
              await new Promise((r) => setTimeout(r, 100));
            }
          },
          { timeout: 20_000 },
        );
        const ms = (await Promise.all(queries)).sort((a, b) => a - b);
        const failed = (await Promise.all(transactions)).filter((x) => !x).length;
        const spins = await crowdDone;
        const hits = await signIns;
        const result = { queries: ms.length, medianMs: ms[Math.floor(ms.length / 2)], slowestMs: ms.at(-1)!, failedTransactions: failed, busy: spins.length - ok(spins), neighbourMs: await neighbourMs, most };
        console.log(`200 outlets behind a 6 s lock, ${kind}: ${JSON.stringify(result)}`);
        if (kind === 'after') {
          for (const c of [...codes(spins), ...codes(hits)]) expect(c).toBe('BUSY');
          expect((await w.check()).plays).toHaveLength(ok(spins));
          await other.check();
        }
        return result;
      } finally {
        await s.db.$disconnect();
        await s.pool.end();
      }
    };
    const before = await measure('before');
    const after = await measure('after');
    // Otherwise the crowd did not fill the pool and "after" proves nothing.
    expect(before.slowestMs).toBeGreaterThan(3_000);
    expect(before.failedTransactions).toBeGreaterThan(0);
    expect(after.failedTransactions).toBe(0);
    expect(after.most).toBeLessThan(10); // the pool was never full
    expect(after.slowestMs).toBeLessThan(500);
    expect(after.neighbourMs).toBeLessThan(1_000);
    expect(after.busy).toBeLessThanOrEqual(20);
  });

  it('caps and stock lowered by staff while outlets spin: never fewer than were won', async () => {
    const setup = new SpinSetupService(staffDb as unknown as PrismaService, {} as never);
    const staff = { sub: 'staff', role: 'GIFSY_ADMIN', assumed: true, clientId, phone: '', name: 'Staff' } as never;
    const seen = { edits: [0, 0], WIN: 0, LOSE: 0 };
    for (let round = 0; round < 4; round++) {
      const w = await world({ cap: 90, stock: 90 });
      const outlets = await w.outlets(90);
      const edit = async (what: 'cap' | 'stock', value: number) => {
        try {
          await untilNotBusy(async () => {
            if (what === 'cap') {
              const { version } = await staffDb.spinRule.findUniqueOrThrow({ where: { id: w.ruleId } });
              await setup.updateRule(staff, w.c.id, w.ruleId, { version, cap: value }, true);
            } else {
              const { version } = await staffDb.spinPrize.findUniqueOrThrow({ where: { id: w.gifts[0] } });
              await setup.updatePrize(staff, w.c.id, w.gifts[0], { version, stock: value }, true);
            }
          });
          seen.edits[0]++;
        } catch (e) {
          if (!(e instanceof HttpException)) throw e;
          seen.edits[1]++;
        }
      };
      const race = after(2 + round * 3, async () => {
        for (const n of [75, 60, 40, 20]) {
          await edit('cap', n);
          await edit('stock', n);
        }
      });
      const [settled] = await Promise.all([crowd(outlets, (o) => race.count(spin(o))), race.result]);
      expect(codes(settled)).toEqual([]);
      const spins = settled.flatMap((r) => (r.status === 'fulfilled' ? [r.value] : []));
      for (const r of spins) seen[r.result]++;
      const { wins, prizes } = await w.check();
      expect(wins).toHaveLength(spins.filter((r) => r.result === 'WIN').length);
      expect(prizes[0].stock - prizes[0].reserved).toBeGreaterThanOrEqual(wins.length); // nobody has chosen yet
    }
    console.log(`Cap and stock edits [saved, refused] against spins: ${JSON.stringify(seen)}`);
    for (const n of [...seen.edits, seen.WIN, seen.LOSE]) expect(n).toBeGreaterThan(0);
  });

  it('two servers find the same unsent message 20 times: it is sent once', async () => {
    const w = await world();
    const o = await w.outlet();
    await spin(o);
    await play.chooseGift(o.actor, o.id, w.gifts[0]);
    await claim(o); // its own message cannot go out: the template is not set yet
    await prisma.spinCampaign.update({ where: { id: w.c.id }, data: { templates: { claimSubmitted: 'tpl' } } });
    const win = await prisma.spinWin.findUniqueOrThrow({ where: { entryId: o.id } });
    const send = jest.fn(async () => ({ receiptId: null, requestId: 'r', error: null }));
    const server = () => new SpinMessengerService(prisma as unknown as PrismaService, { sendTrackedWhatsappTemplate: send } as never, { isWhatsappConfigured: () => true } as never);
    const servers = [server(), server()];
    const id = await servers[0].queue(prisma, { kind: 'CLAIM_SUBMITTED', ...w.scope, entryId: o.id, winId: win.id, eventId: 99, mobile: o.mobile });
    await Promise.all(Array.from({ length: 20 }, (_, i) => servers[i % 2].deliver(id)));
    expect(send).toHaveBeenCalledTimes(1);
    expect(await prisma.spinMessage.findUniqueOrThrow({ where: { id } })).toMatchObject({ status: 'SENT', attempts: 1 });
  });

  it('50 parallel hits on one counter: exactly the limit gets through', async () => {
    const w = await world();
    const counters = servers.map((s) => new SpinRateLimitService(s.db as unknown as PrismaService));
    const { limit, windowMs } = SPIN_LIMITS.OTP_GUESS_PAIR;
    const now = new Date();
    const rs = await Promise.allSettled(Array.from({ length: 50 }, (_, i) => counters[i % SERVERS].take({ ...w.scope, scope: 'OTP_GUESS_MOBILE', subject: 'x', limit, windowMs }, now)));
    expect(rs.filter((r) => r.status === 'fulfilled')).toHaveLength(limit);
    expect(new Set(codes(rs))).toEqual(new Set(['TOO_MANY']));
  });

  it('50 parallel sends at the change of a window: the wait lets exactly one through', async () => {
    const w = await world();
    const counters = servers.map((s) => new SpinRateLimitService(s.db as unknown as PrismaService));
    const { limit, windowMs } = SPIN_LIMITS.OTP_SEND_PAIR;
    const change = Math.floor(Date.now() / windowMs) * windowMs;
    const hit = { ...w.scope, scope: 'OTP_SEND_MOBILE' as const, subject: 'x', limit, windowMs, coolOffMs: 30_000 };
    const rs = await Promise.allSettled(Array.from({ length: 50 }, (_, i) => counters[i % SERVERS].take(hit, new Date(change + (i % 2 ? 5 : -5)))));
    expect(ok(rs)).toBe(1);
    expect(new Set(codes(rs))).toEqual(new Set(['TOO_MANY']));
  });

  // Keep last: it judges all tests above.
  it('"busy, try again" stays rare', () => {
    console.log(`Busy answers: ${busy.errors} of ${busy.calls} calls`);
    expect(busy.calls).toBeGreaterThan(500);
    expect(busy.errors).toBeLessThanOrEqual(busy.calls * 0.02);
  });
});
