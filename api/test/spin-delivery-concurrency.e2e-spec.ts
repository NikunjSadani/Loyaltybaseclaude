/**
 * Spin-the-Wheel, claims and delivery × REAL Postgres: races that PGlite (one connection) cannot show, and a 5,000-row file
 * (SPIN-WHEEL-MODULE-PLAN.md §14.2 to §14.4, §15).
 *
 * HOW TO RUN, from api/:  npx jest --config ./test/jest-e2e.json spin-delivery --maxWorkers=1
 *
 * ⚠️ The same two databases as spin-play-concurrency: gifsy_spin_dev, and the throw-away e2e_shared_… of `npm run test:db`, both
 * on this machine. With any other address it is skipped. It works under its own new clients and removes only their rows.
 *
 * One server lets one client WRITE in one staff slot at a time (core/spin-gate.ts), so each racing call goes to another server.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { parseEnv } from 'node:util';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { HttpException, Logger } from '@nestjs/common';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient, type SpinClaimStatus } from '@prisma/client';
import { Pool } from 'pg';
import * as XLSX from 'xlsx';
import type { JwtPayload } from '../src/common/decorators/current-user.decorator';
import { istDateKey } from '../src/common/ist-date';
import type { PrismaService } from '../src/prisma/prisma.service';
import { SpinClaimDetailService } from '../src/spin/claims/claim-detail.service';
import { SpinClaimFilesService } from '../src/spin/claims/claim-files.service';
import { SpinClaimsService } from '../src/spin/claims/spin-claims.service';
import { SpinBusyError } from '../src/spin/core';
import { shownDay } from '../src/spin/delivery/delivery-rules';
import { SpinDeliveryUploadService } from '../src/spin/delivery/spin-delivery-upload.service';
import { SpinDeliveryService } from '../src/spin/delivery/spin-delivery.service';
import { SpinMessagesService } from '../src/spin/messages/spin-messages.service';
import { termsOf } from '../src/spin/play/play-rules';
import type { SpinActor } from '../src/spin/play/spin-actor';
import { SpinMessengerService } from '../src/spin/play/spin-messenger.service';
import { SpinPanService } from '../src/spin/play/spin-pan.service';
import { SpinPlayService } from '../src/spin/play/spin-play.service';
import { SpinSetupService } from '../src/spin/setup/spin-setup.service';

jest.setTimeout(600_000);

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
const SERVERS = 10;
const HOUR = 3_600_000;
const BULK_ROWS = 5_000;
const ago = (hours: number) => new Date(Date.now() - hours * HOUR);
const rid = () => randomBytes(4).toString('hex');
const TODAY = istDateKey(new Date());
const TERMS_HASH = termsOf({ terms: null, consentText: null }).termsHash;
const PHOTO = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4, 5, 6, 7, 8]);
const XLSX_ON = 'Sent on (DD-MM-YYYY)';

d('Spin wheel, claims and delivery × real Postgres', () => {
  const clientId = `spin${rid()}`;
  const otherClientId = `${clientId}b`;
  const staffOf = (client: string) => ({ sub: 'race-staff', role: 'GIFSY_ADMIN', clientId: client, assumed: true, phone: '', name: 'Staff' }) as unknown as JwtPayload;
  const staff = staffOf(clientId);
  const files = new Map<string, number>();
  const send = jest.fn(async () => ({ receiptId: null, requestId: 'r', error: null }));
  let pool: Pool;
  let prisma: PrismaClient;
  let created = false;
  let seq = 0;
  let turn = 0;
  let deadlocksBefore = 0;

  function newServer(max: number) {
    const own = new Pool({ connectionString: TEST_DB!.url, max });
    const db = new PrismaClient({ adapter: new PrismaPg(own) });
    const p = db as unknown as PrismaService;
    const storage = {
      uploadFile: async (b: Buffer, k: string) => void files.set(k, b.length),
      statObject: async (k: string) => (files.has(k) ? { size: files.get(k), contentType: 'image/jpeg' } : null),
      deleteFile: async (k: string) => void files.delete(k),
    } as never;
    const pan = new SpinPanService(storage);
    const messenger = new SpinMessengerService(p, { sendTrackedWhatsappTemplate: send } as never, { isWhatsappConfigured: () => true } as never);
    messenger.sweep = () => undefined; // it would also send waiting messages of other clients in this database
    const detail = new SpinClaimDetailService(p, pan, messenger);
    const delivery = new SpinDeliveryService(p, detail, messenger, pan);
    return {
      pool: own,
      db,
      detail,
      delivery,
      play: new SpinPlayService(p, pan, messenger),
      uploads: new SpinDeliveryUploadService(p, delivery, messenger),
      claims: new SpinClaimsService(p, pan, new SpinClaimFilesService(p, pan, storage, {} as never, {} as never), messenger, detail),
      messages: new SpinMessagesService(p, messenger),
      setup: new SpinSetupService(p, storage),
    };
  }
  type Server = ReturnType<typeof newServer>;
  const servers: Server[] = [];
  const server = () => servers[turn++ % servers.length];
  const deadlocks = async () => Number((await pool.query<{ n: string }>('SELECT deadlocks AS n FROM pg_stat_database WHERE datname = current_database()')).rows[0].n);

  beforeAll(async () => {
    pool = new Pool({ connectionString: TEST_DB!.url, max: 10 });
    const { rows } = await pool.query<{ db: string; ok: boolean }>(`SELECT current_database() AS db, to_regclass('public.spin_dispatches') IS NOT NULL AS ok`);
    if (rows[0].db !== TEST_DB!.name) throw new Error('Refusing to run: the server reports a different database');
    if (!rows[0].ok) throw new Error('Refusing to run: the wheel migrations are not applied');
    console.log(`Database: ${rows[0].db}`);
    prisma = new PrismaClient({ adapter: new PrismaPg(pool) });
    Logger.overrideLogger(['error', 'fatal']);
    for (let i = 0; i < SERVERS; i++) servers.push(newServer(5));
    deadlocksBefore = await deadlocks();
    await prisma.client.createMany({
      data: [clientId, otherClientId].map((id) => ({ id, internalName: id, status: 'ACTIVE' as const, onboardedAt: new Date(), features: { spinWheel: true }, branding: {}, approvalHierarchy: {}, notifications: {}, invoicing: {}, wallet: {} })),
    });
    created = true;
  });

  afterAll(async () => {
    // Children first, and only rows of this run's own clients.
    if (created) {
      const where = { clientId: { in: [clientId, otherClientId] } };
      await prisma.spinMessage.deleteMany({ where });
      await prisma.spinChange.deleteMany({ where });
      await prisma.spinDispatch.deleteMany({ where });
      await prisma.spinWin.deleteMany({ where });
      await prisma.spinPlay.deleteMany({ where });
      await prisma.spinSession.deleteMany({ where });
      await prisma.spinEntry.deleteMany({ where });
      await prisma.spinListUpload.deleteMany({ where });
      await prisma.spinPrize.deleteMany({ where });
      await prisma.spinRule.deleteMany({ where });
      await prisma.spinTier.deleteMany({ where });
      await prisma.spinCampaign.deleteMany({ where });
      await prisma.client.deleteMany({ where: { id: { in: [clientId, otherClientId] } } });
    }
    for (const s of servers) {
      await s.db.$disconnect();
      await s.pool.end();
    }
    await prisma?.$disconnect();
    await pool?.end();
  });

  // ── building blocks ─────────────────────────────────────────────────────────────────────────

  type World = Awaited<ReturnType<typeof world>>;
  async function world(o: { stocks?: number[]; client?: string } = {}) {
    const client = o.client ?? clientId;
    const c = await prisma.spinCampaign.create({
      data: {
        clientId: client, code: `c-${rid()}`, name: 'Race', status: 'LIVE', startAt: ago(200), endAt: ago(-2), templates: { dispatched: 'sent', sentBack: 'back', claimSubmitted: 'claim' },
        taxTreatment: 'test', taxRecordedAt: new Date(), createdById: 'u',
      },
    });
    const scope = { clientId: client, campaignId: c.id };
    const tier = await prisma.spinTier.create({ data: { ...scope, name: 'Gold', nameKey: 'GOLD' } });
    const rule = await prisma.spinRule.create({ data: { ...scope, tierId: tier.id, zoneName: 'North', zoneKey: 'NORTH', winChanceBp: 10_000, cap: 10_000 } });
    const gifts: string[] = [];
    for (const [i, stock] of (o.stocks ?? [BULK_ROWS * 2]).entries()) {
      gifts.push((await prisma.spinPrize.create({ data: { ...scope, tierId: tier.id, name: `Gift ${i}`, valuePaise: 100n, stock, sortOrder: i } })).id);
    }
    return { c, scope, tierId: tier.id, ruleId: rule.id, gifts };
  }

  /** Outlets that have not spun, each signed in. */
  async function outlets(w: World, n: number) {
    const list = Array.from({ length: n }, () => ({ id: randomUUID(), sessionId: randomUUID(), mobile: `9${String(100_000_000 + ++seq)}` }));
    await prisma.spinEntry.createMany({
      data: list.map((o) => ({ ...w.scope, id: o.id, outletKey: `M:${o.mobile}`, name: `Shop ${o.mobile}`, mobile: o.mobile, tierId: w.tierId, zoneName: 'North', zoneKey: 'NORTH', spinsTotal: 1, createdById: 'u', termsAcceptedAt: ago(150), termsHash: TERMS_HASH, termsMobile: o.mobile })),
    });
    await prisma.spinSession.createMany({ data: list.map((o) => ({ ...w.scope, id: o.sessionId, tokenHash: randomBytes(32).toString('hex'), otpCodeId: randomUUID(), mobile: o.mobile, expiresAt: ago(-1) })) });
    return list.map((o) => ({ ...o, actor: { door: 'LINK', ...w.scope, mobile: o.mobile, sessionId: o.sessionId } as SpinActor }));
  }

  type Parcel = 'NONE' | 'OPEN' | 'FAILED' | 'LOST';
  /** Winners of gift 0 in the wanted state, written straight to the tables, version 1. Raises the gift's own counters. */
  async function claims(w: World, n: number, status: Extract<SpinClaimStatus, 'SUBMITTED' | 'SENT_BACK' | 'CHECKED'> = 'CHECKED', parcel: Parcel = 'NONE') {
    const list = (await outlets(w, n)).map((o) => ({ ...o, winId: randomUUID(), playId: randomUUID(), name: `Shop ${o.mobile}` }));
    await prisma.spinEntry.updateMany({ where: { id: { in: list.map((x) => x.id) } }, data: { spinsUsed: 1 } });
    await prisma.spinPlay.createMany({ data: list.map((x) => ({ ...w.scope, id: x.playId, entryId: x.id, seq: 1, requestKey: 'k', result: 'WIN' as const, chanceBp: 1, door: 'LINK' as const, playedAt: ago(120) })) });
    await prisma.spinWin.createMany({
      data: list.map((x) => ({
        ...w.scope, id: x.winId, entryId: x.id, playId: x.playId, wonAt: ago(120), tierId: w.tierId, tierName: 'Gold', ruleId: w.ruleId, zoneKey: 'NORTH', zoneName: 'North', version: 1,
        claimStatus: status, prizeId: w.gifts[0], prizeName: 'Gift 0', prizeValuePaise: 100n, chosenAt: ago(119),
        claimantName: 'Asha', address: '1 Main Rd', city: 'Pune', state: 'MH', pincode: '011001', panNumber: 'ABCDE1234F', panImageKey: 'spin-private/race.jpg', panSource: 'OUTLET' as const, detailsSource: 'OUTLET' as const,
        submittedAt: ago(118), consentAt: ago(118), consentText: 'as ticked',
        ...(status === 'CHECKED' ? { checkedAt: ago(117), checkedById: 'u' } : {}),
        ...(status === 'SENT_BACK' ? { sentBackAt: ago(117), sentBackById: 'u', sentBackReason: 'unclear' } : {}),
        fulfilmentStatus: parcel === 'NONE' ? ('NOT_SENT' as const) : parcel === 'OPEN' ? ('DISPATCHED' as const) : ('FAILED' as const),
      })),
    });
    const lost = parcel === 'LOST';
    if (parcel !== 'NONE') {
      await prisma.spinDispatch.createMany({
        data: list.map((x) => ({
          ...w.scope, winId: x.winId, attemptNo: 1, prizeId: w.gifts[0], courier: 'BlueDart', trackingNumber: 'T1', dispatchedAt: ago(100), dispatchedById: 'u', recipientName: 'Asha', recipientMobile: x.mobile, recipientAddress: '1 Main Rd',
          ...(parcel === 'OPEN' ? {} : { outcome: 'FAILED' as const, outcomeAt: ago(80), outcomeNote: 'closed' }),
          ...(lost ? { failedParcel: 'LOST' as const, failedParcelAt: ago(79), failedParcelById: 'u' } : {}),
        })),
      });
    }
    await prisma.spinPrize.update({ where: { id: w.gifts[0] }, data: { reserved: { increment: n }, ...(lost ? { lostUnits: { increment: n } } : {}) } });
    return list;
  }

  const seen = { calls: 0, busy: 0 };
  /** What the web page does on "busy": the same request again. */
  async function page<T>(fn: () => Promise<T>): Promise<T> {
    for (let i = 0; ; i++) {
      seen.calls++;
      try {
        return await fn();
      } catch (e) {
        if (!(e instanceof SpinBusyError)) throw e;
        seen.busy++;
        if (i >= 20) throw e;
      }
    }
  }
  /** All at once. Anything that is not a clear refusal (a 4xx) fails the test: that would be a 500. */
  async function race<T>(calls: (() => Promise<T>)[]): Promise<{ saved: { i: number; value: T }[]; refused: { i: number; code: string; text: string }[] }> {
    const rs = await Promise.allSettled(calls.map((fn) => page(fn)));
    const out = { saved: [] as { i: number; value: T }[], refused: [] as { i: number; code: string; text: string }[] };
    rs.forEach((r, i) => {
      if (r.status === 'fulfilled') return void out.saved.push({ i, value: r.value });
      const e: unknown = r.reason;
      if (!(e instanceof HttpException) || e.getStatus() >= 500) throw e;
      out.refused.push({ i, code: (e.getResponse() as { details?: { code?: string } }).details?.code ?? String(e.getStatus()), text: e.message });
    });
    return out;
  }

  /** The totals that must hold whatever happened. */
  async function totals(w: World) {
    const [prizes, wins, parcels, messages] = await Promise.all([
      prisma.spinPrize.findMany({ where: w.scope }),
      prisma.spinWin.findMany({ where: w.scope }),
      prisma.spinDispatch.findMany({ where: w.scope, orderBy: { attemptNo: 'asc' } }),
      prisma.spinMessage.findMany({ where: w.scope }),
    ]);
    const byWin = new Map<string, typeof parcels>();
    for (const p of parcels) byWin.set(p.winId, [...(byWin.get(p.winId) ?? []), p]);
    for (const x of wins) {
      const mine = byWin.get(x.id) ?? [];
      const last = mine.at(-1);
      expect(mine.filter((p) => !p.outcome).length).toBeLessThanOrEqual(1);
      expect(mine.map((p) => p.attemptNo)).toEqual(mine.map((_, i) => i + 1));
      expect(x.fulfilmentStatus).toBe(!last ? 'NOT_SENT' : (last.outcome ?? 'DISPATCHED'));
      mine.slice(1).forEach((p, i) => expect(p.isReplacement).toBe(mine[i].failedParcel === 'LOST'));
    }
    let free = 0;
    for (const p of prizes) {
      // A winner whose last parcel is lost holds no unit until another is sent.
      const live = wins.filter((x) => x.prizeId === p.id && x.claimStatus !== 'CANCELLED' && byWin.get(x.id)?.at(-1)?.failedParcel !== 'LOST').length;
      expect({ gift: p.name, reserved: p.reserved, lostUnits: p.lostUnits }).toEqual({ gift: p.name, reserved: live + p.lostUnits, lostUnits: parcels.filter((x) => x.prizeId === p.id && x.failedParcel === 'LOST').length });
      expect(p.reserved).toBeLessThanOrEqual(p.stock);
      free += p.stock - p.reserved;
    }
    expect(free).toBeGreaterThanOrEqual(wins.filter((x) => x.claimStatus === 'WON').length);
    return { prizes, wins, parcels, messages, byWin };
  }
  const dispatchBody = (requestKey: string, version = 1) => ({ version, requestKey, courier: 'DTDC', trackingNumber: '007', dispatchedOn: TODAY });
  const historyOf = (winId: string) => prisma.spinChange.findMany({ where: { winId }, select: { action: true } });
  async function until(check: () => Promise<boolean>, ms = 60_000) {
    for (const end = Date.now() + ms; Date.now() < end; await new Promise((r) => setTimeout(r, 50))) if (await check()) return;
    throw new Error('Timed out');
  }

  // ── races ───────────────────────────────────────────────────────────────────────────────────

  it('double dispatch: one parcel, and one answer for one key; with other keys one parcel and clear refusals', async () => {
    for (let round = 0; round < 12; round++) {
      const w = await world();
      const [a, b] = await claims(w, 2);
      send.mockClear();
      const same = await race(Array.from({ length: 8 }, () => () => server().delivery.dispatch(staff, w.c.id, a.winId, dispatchBody('same-key-1'))));
      expect(same.refused).toEqual([]);
      // Only the message may differ: one answer can be read while it is still being sent.
      const answers = same.saved.map(({ value: { claim, warnings } }) => JSON.stringify({ ...claim, messages: claim.messages.length, lastMessage: claim.lastMessage?.kind, warnings }));
      expect(new Set(answers).size).toBe(1);
      expect(send).toHaveBeenCalledTimes(1);
      const other = await race(Array.from({ length: 8 }, (_, i) => () => server().delivery.dispatch(staff, w.c.id, b.winId, dispatchBody(`other-key-${i}`))));
      expect([other.saved.length, other.refused.map((r) => r.code)]).toEqual([1, Array(7).fill('STALE')]);
      const t = await totals(w);
      expect([t.parcels.length, t.messages.length, send.mock.calls.length]).toEqual([2, 2, 2]);
      expect(t.wins.map((x) => x.version)).toEqual([2, 2]);
      expect([(await historyOf(a.winId)).length, (await historyOf(b.winId)).length]).toEqual([1, 1]);
    }
  });

  it('lost parcels want the last units while outlets spin and choose: nothing is promised twice', async () => {
    const sum = { resent: 0, noUnit: 0, won: 0, choseFirst: 0, choseOther: 0 };
    for (let round = 0; round < 8; round++) {
      // Free at the start: 6 of the lost gift, 3 of the other, for 12 lost parcels and 12 outlets.
      const w = await world({ stocks: [18, 3] });
      const lost = await claims(w, 12, 'CHECKED', 'LOST');
      const visitors = await outlets(w, 12);
      const [resends, visits] = await Promise.all([
        race(lost.map((x, i) => async () => {
          // Slower each round, so sometimes the outlets reach the last units first.
          await new Promise((r) => setTimeout(r, i * round * 12));
          return server().delivery.dispatch(staff, w.c.id, x.winId, dispatchBody(`resend-${i}-x`));
        })),
        race(visitors.map((o) => async () => {
          const spin = await page(() => server().play.spin(o.actor, o.id, { requestKey: randomUUID(), termsHash: TERMS_HASH }));
          if (spin.result !== 'WIN') return 'LOSE';
          const first = await race([() => server().play.chooseGift(o.actor, o.id, w.gifts[0])]);
          if (first.saved.length) return 'FIRST';
          expect(first.refused[0].code).toBe('GIFT_GONE');
          // The promise to every winner: a gift is waiting.
          await page(() => server().play.chooseGift(o.actor, o.id, w.gifts[1]));
          return 'OTHER';
        })),
      ]);
      expect(visits.refused).toEqual([]);
      for (const r of resends.refused) expect([r.code, r.text]).toEqual(['REFUSED', expect.stringMatching(/Add stock first/)]);
      const t = await totals(w);
      expect(t.parcels).toHaveLength(12 + resends.saved.length);
      const got = visits.saved.map((x) => x.value);
      expect(t.prizes.reduce((n, p) => n + p.reserved, 0)).toBe(12 + resends.saved.length + got.filter((x) => x !== 'LOSE').length);
      sum.resent += resends.saved.length;
      sum.noUnit += resends.refused.length;
      sum.won += got.filter((x) => x !== 'LOSE').length;
      sum.choseFirst += got.filter((x) => x === 'FIRST').length;
      sum.choseOther += got.filter((x) => x === 'OTHER').length;
    }
    console.log(`Lost parcels against spins, 8 rounds: ${JSON.stringify(sum)}`);
    for (const n of Object.values(sum)) expect(n).toBeGreaterThan(0);
  });

  it('check, edit, send back, cancel and the outlet on one claim: one is saved each time', async () => {
    const won: Record<string, number> = {};
    const NEXT: Record<string, string> = { check: 'CHECKED', edit: 'SUBMITTED', sendBack: 'SENT_BACK', cancel: 'CANCELLED', outlet: 'SUBMITTED' };
    for (let round = 0; round < 40; round++) {
      const start = round % 2 ? 'SENT_BACK' : 'SUBMITTED';
      const w = await world();
      const [x] = await claims(w, 1, start);
      const at = [w.c.id, x.winId] as const;
      const steps: Record<string, () => Promise<unknown>> = {
        check: () => server().claims.check(staff, ...at, { version: 1 }),
        edit: () => server().claims.edit(staff, ...at, { version: 1, address: '2 New Rd', reason: 'phoned' } as never, {}),
        sendBack: () => server().claims.sendBack(staff, ...at, { version: 1, reason: 'unclear' }),
        cancel: () => server().claims.cancel(staff, ...at, { version: 1, reason: 'x', confirm: true }),
        outlet: () => server().play.submitClaim(x.actor, x.id, { version: '1', name: 'Asha', address: '3 Own Rd', panNumber: 'ABCDE1234F', termsHash: TERMS_HASH }, { buffer: PHOTO } as Express.Multer.File),
      };
      // Another order each round, each step twice. Some steps read more before they lock, so the first one gets a small start.
      const names = Object.keys(steps);
      const order = [...names.slice(round % 5), ...names.slice(0, round % 5)].flatMap((n) => [n, n]);
      const r = await race(order.map((n, i) => () => new Promise((go) => setTimeout(go, i < 2 ? 0 : round % 3 * 6)).then(steps[n])));
      expect({ start, saved: r.saved.map((s) => order[s.i]) }).toEqual({ start, saved: [expect.any(String)] });
      const winner = order[r.saved[0].i];
      won[`${start} ${winner}`] = (won[`${start} ${winner}`] ?? 0) + 1;
      const t = await totals(w);
      expect(t.wins[0]).toMatchObject({ version: 2, claimStatus: NEXT[winner] });
      expect(await historyOf(x.winId)).toHaveLength(1);
      expect(t.prizes[0].reserved).toBe(winner === 'cancel' ? 0 : 1);
      // The photos of refused submissions are gone.
      expect([...files.keys()].filter((k) => k.includes(x.winId))).toHaveLength(winner === 'outlet' ? 1 : 0);
    }
    console.log(`Who was first: ${JSON.stringify(won)}`);
    for (const step of Object.keys(NEXT)) expect(Object.keys(won).join()).toContain(` ${step}`);
  });

  it('undo-outcome against "lost": one is saved, and lost units agree', async () => {
    const won = { undo: 0, lost: 0 };
    for (let round = 0; round < 20; round++) {
      const w = await world();
      const [x] = await claims(w, 1, 'CHECKED', 'FAILED');
      const undo = () => server().delivery.undoOutcome(staff, w.c.id, x.winId, { version: 1, reason: 'mistake' });
      const lost = () => server().delivery.parcel(staff, w.c.id, x.winId, { version: 1, failedParcel: 'LOST' });
      const order = round % 2 ? [undo, lost, undo, lost, undo, lost] : [lost, undo, lost, undo, lost, undo];
      const r = await race(order);
      expect([r.saved.length, new Set(r.refused.map((y) => y.code))]).toEqual([1, new Set(['STALE'])]);
      const which = order[r.saved[0].i] === undo ? 'undo' : 'lost';
      won[which]++;
      const t = await totals(w);
      expect([t.prizes[0].lostUnits, t.wins[0].version, (await historyOf(x.winId)).length]).toEqual([which === 'lost' ? 1 : 0, 2, 1]);
    }
    console.log(`Undo against lost: ${JSON.stringify(won)}`);
  });

  it('closing the campaign against send-backs: each is saved before the stop, or refused', async () => {
    const sum = { saved: 0, refused: 0 };
    for (let round = 0; round < 10; round++) {
      const w = await world();
      const list = await claims(w, 18, 'SUBMITTED');
      const [r, closed] = await Promise.all([
        race(list.map((x, i) => async () => {
          await new Promise((ok) => setTimeout(ok, i * 6));
          return server().claims.sendBack(staff, w.c.id, x.winId, { version: 1, reason: 'unclear' });
        })),
        new Promise((ok) => setTimeout(ok, 10 + round * 10)).then(() => race([() => server().setup.closeCampaign(staff, w.c.id, { version: w.c.version, confirm: true, reason: 'test' }, true)])),
      ]);
      expect(closed.refused).toEqual([]);
      for (const x of r.refused) expect(x.text).toMatch(/campaign has stopped/);
      const { closedAt } = await prisma.spinCampaign.findUniqueOrThrow({ where: { id: w.c.id } });
      const { wins } = await totals(w);
      const back = wins.filter((x) => x.claimStatus === 'SENT_BACK');
      expect(back).toHaveLength(r.saved.length);
      for (const x of back) expect(x.sentBackAt!.getTime()).toBeLessThanOrEqual(closedAt!.getTime());
      for (const x of wins) if (x.claimStatus !== 'SENT_BACK') expect([x.claimStatus, x.version]).toEqual(['SUBMITTED', 1]);
      sum.saved += r.saved.length;
      sum.refused += r.refused.length;
    }
    console.log(`Send-backs against close: ${JSON.stringify(sum)}`);
    for (const n of Object.values(sum)) expect(n).toBeGreaterThan(0);
  });

  it('the same message sent again eight times at once: one new message', async () => {
    const w = await world();
    const list = await claims(w, 12);
    for (const x of list) {
      await server().delivery.dispatch(staff, w.c.id, x.winId, dispatchBody('first-send'));
      const first = await prisma.spinMessage.findFirstOrThrow({ where: { winId: x.winId } });
      expect(first.status).toBe('SENT');
      send.mockClear();
      const r = await race(Array.from({ length: 8 }, () => () => server().messages.resend(staff, w.c.id, first.id, {})));
      expect([r.saved.length, r.refused.length, send.mock.calls.length]).toEqual([1, 7, 1]);
      expect(await prisma.spinMessage.count({ where: { winId: x.winId } })).toBe(2);
      expect((await historyOf(x.winId)).filter((h) => h.action === 'MESSAGE_RESEND')).toHaveLength(1);
    }
    await totals(w);
  });

  /** The downloaded "to send" file with every row filled in. */
  function filled(buffer: Buffer): Buffer {
    const wb = XLSX.read(buffer);
    const rows = XLSX.utils.sheet_to_json<Record<string, string>>(wb.Sheets[wb.SheetNames[0]], { defval: '' });
    rows.forEach((r, i) => Object.assign(r, { Courier: 'DTDC', 'Tracking number': `00${i}`, [XLSX_ON]: shownDay(TODAY) }));
    const out = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(out, XLSX.utils.json_to_sheet(rows), 'S');
    return XLSX.write(out, { type: 'buffer', bookType: 'xlsx' }) as Buffer;
  }
  const asFile = (buffer: Buffer) => ({ buffer, originalname: 'sent.xlsx' }) as Express.Multer.File;

  it('a bulk confirm pressed three times, against single dispatches of the same claims: one parcel each', async () => {
    const sum = { file: 0, single: 0 };
    for (let round = 0; round < 6; round++) {
      const w = await world();
      const list = await claims(w, 40);
      send.mockClear();
      const { buffer } = await server().uploads.toSendFile(staff, w.c.id);
      const p = await server().uploads.preview(staff, w.c.id, 'DISPATCH', asFile(filled(buffer)));
      expect(p.counts.READY).toBe(40);
      const confirm = () => server().uploads.confirm(staff, w.c.id, p.id, []);
      const [bulk, single] = await Promise.all([
        race([confirm, confirm, confirm]),
        race(list.slice(10).map((x, i) => async () => {
          await new Promise((ok) => setTimeout(ok, i * 5));
          return server().delivery.dispatch(staff, w.c.id, x.winId, dispatchBody(`single-${i}-x`));
        })),
      ]);
      expect(bulk.refused).toEqual([]);
      for (const r of single.refused) expect(r.code).toBe('STALE');
      let view = await page(confirm);
      for (let i = 0; view.status === 'SAVING' && i < 20; i++) view = await page(confirm);
      expect(view.status).toBe('CONFIRMED');

      const t = await totals(w);
      expect(t.parcels).toHaveLength(40);
      const byFile = new Set(t.parcels.filter((x) => x.uploadId === p.id).map((x) => x.winId));
      expect(byFile.size + single.saved.length).toBe(40);
      expect(view.counts).toMatchObject({ READY: 0, SAVED: byFile.size, NOT_SAVED: single.saved.length });
      const all = await server().uploads.get(staff, w.c.id, p.id, { pageSize: 100 });
      for (const r of all.rows) expect([r.claimId, r.status]).toEqual([r.claimId, byFile.has(r.claimId) ? 'SAVED' : 'NOT_SAVED']);
      expect(t.wins.every((x) => x.version === 2)).toBe(true);
      expect(await prisma.spinChange.count({ where: { ...w.scope, action: 'DISPATCH_CREATE' } })).toBe(40);
      await until(async () => (await prisma.spinMessage.count({ where: { ...w.scope, status: 'SENT' } })) === 40);
      expect(send).toHaveBeenCalledTimes(40);
      sum.file += byFile.size;
      sum.single += single.saved.length;
    }
    console.log(`Saved by the file or alone: ${JSON.stringify(sum)}`);
    for (const n of Object.values(sum)) expect(n).toBeGreaterThan(0);
  });

  // ── size ────────────────────────────────────────────────────────────────────────────────────

  it(`a file of ${BULK_ROWS} rows on ONE server, with other people working on it`, async () => {
    const w = await world();
    for (let i = 0; i < BULK_ROWS; i += 1_000) await claims(w, 1_000);
    const mine = await world();
    const [edited] = await claims(mine, 1, 'CHECKED', 'OPEN');
    const visitors = await outlets(mine, 400);
    const other = await world({ client: otherClientId });
    const [neighbour] = await claims(other, 1, 'CHECKED', 'OPEN');
    send.mockClear();
    const quick = send.getMockImplementation()!;
    // About what the real sender takes.
    send.mockImplementation(() => new Promise((r) => setTimeout(r, 300)).then(quick));
    // As in production: pg's default of 10 connections.
    const s = newServer(10);
    const mb = (n: number) => Math.round(n / 1024 / 1024);
    const loop = monitorEventLoopDelay({ resolution: 10 });
    let peak = { rss: 0, heap: 0 };
    const watch = setInterval(() => {
      const m = process.memoryUsage();
      peak = { rss: Math.max(peak.rss, mb(m.rss)), heap: Math.max(peak.heap, mb(m.heapUsed)) };
    }, 50);
    setFlagsFromString('--expose_gc');
    const gc = runInNewContext('gc') as () => void;
    gc(); // without the leftovers of the tests above and of the compiler
    const base = process.memoryUsage();
    peak = { rss: mb(base.rss), heap: mb(base.heapUsed) };

    let phase = '';
    const others: Record<string, Record<string, number[]>> = {};
    const faults: string[] = [];
    const ask = async (what: string, fn: () => Promise<unknown>) => {
      const p = phase;
      const t = Date.now();
      try {
        await fn();
        ((others[p] ??= {})[what] ??= []).push(Date.now() - t);
      } catch (e) {
        faults.push(`${p} ${what}: ${e instanceof SpinBusyError ? 'BUSY' : String(e)}`);
      }
    };
    let working = true;
    const every = async (ms: number, what: string, fn: (i: number) => Promise<unknown>) => {
      for (let i = 0; working; i++) {
        await ask(what, () => fn(i));
        await new Promise((r) => setTimeout(r, ms));
      }
    };
    const edit = (client: string, c: string, winId: string) => async (i: number) => {
      const { version, dispatches } = await prisma.spinWin.findUniqueOrThrow({ where: { id: winId }, select: { version: true, dispatches: { select: { id: true } } } });
      return s.delivery.editDispatch(staffOf(client), c, winId, dispatches[0].id, { version, trackingNumber: `N${i}`, reason: 'typo' });
    };
    const timed: Record<string, number> = {};
    const maxLag: Record<string, number> = {};
    const step = async <T>(name: string, fn: () => Promise<T>): Promise<T> => {
      phase = name;
      loop.reset();
      const t = Date.now();
      const r = await fn();
      timed[name] = Date.now() - t;
      maxLag[name] = Math.round(loop.max / 1e6);
      return r;
    };
    loop.enable();
    const people = [
      every(200, 'claim detail', () => s.detail.detail(staff, mine.c.id, edited.winId)),
      every(200, 'plain query', () => s.db.client.findUnique({ where: { id: otherClientId } })),
      every(400, 'own client staff write', edit(clientId, mine.c.id, edited.winId)),
      every(400, 'other client staff write', edit(otherClientId, other.c.id, neighbour.winId)),
      every(400, 'outlet spin', (i) => (i < visitors.length ? s.play.spin(visitors[i].actor, visitors[i].id, { requestKey: randomUUID(), termsHash: TERMS_HASH }) : Promise.resolve())),
    ];
    const callMs: number[] = [];
    let kept = 0;
    try {
      const { buffer } = await step('download', () => s.uploads.toSendFile(staff, w.c.id));
      phase = 'filling in';
      const file = asFile(filled(buffer));
      const p = await step('preview', () => s.uploads.preview(staff, w.c.id, 'DISPATCH', file));
      expect(p.counts).toMatchObject({ READY: BULK_ROWS, REJECTED: 0 });
      const done = await step('confirm', async () => {
        for (;;) {
          const t = Date.now();
          const v = await s.uploads.confirm(staff, w.c.id, p.id, []);
          callMs.push(Date.now() - t);
          if (v.status !== 'SAVING') return v;
          if (callMs.length >= 40) throw new Error(`Still ${v.remaining} rows after 40 calls`);
        }
      });
      expect(done).toMatchObject({ status: 'CONFIRMED', counts: { SAVED: BULK_ROWS }, savedWithoutMessage: 0 });
      // Nothing is still being sent after the answer: a row is sent, or was never tried and waits for the sweep.
      const status = await prisma.spinMessage.groupBy({ by: ['status', 'attempts'], where: w.scope, _count: true });
      const countOf = (st: string, attempts: number) => status.find((x) => x.status === st && x.attempts === attempts)?._count ?? 0;
      const sums = { sentInCalls: countOf('SENT', 1), waiting: countOf('QUEUED', 0), sweptByAnotherServer: countOf('NOT_CONFIGURED', 1) };
      console.log(`Messages of ${BULK_ROWS} rows: ${JSON.stringify(sums)}`);
      expect(sums.sentInCalls).toBeGreaterThan(0);
      expect(send).toHaveBeenCalledTimes(sums.sentInCalls);
      // An API server that runs on this database without MSG91 sweeps old waiting rows of every client. This test cannot make that status.
      expect(sums.sentInCalls + sums.waiting + sums.sweptByAnotherServer).toBe(BULK_ROWS);
      working = false;
      await Promise.all(people);
      gc();
      kept = mb(process.memoryUsage().heapUsed);
      // The site's edge gives up on a request after 100 seconds.
      for (const ms of callMs) expect(ms).toBeLessThan(60_000);
      const report = Object.entries(others).map(([p2, kinds]) => [p2, Object.fromEntries(Object.entries(kinds).map(([k, ms]) => {
        const sorted = [...ms].sort((a, b) => a - b);
        return [k, { n: ms.length, median: sorted[Math.floor(ms.length / 2)], max: sorted.at(-1) }];
      }))]);
      console.log(
        `${BULK_ROWS} rows: ${JSON.stringify({ fileKb: Math.round(file.buffer.length / 1024), ms: timed, confirmCallMs: callMs, longestStandstillMs: maxLag, memoryMb: { before: { rss: mb(base.rss), heap: mb(base.heapUsed) }, peak, heapAfter: kept } })}\n` +
          `Others on the same server, ms: ${JSON.stringify(Object.fromEntries(report), null, 1)}\nNot answered: ${JSON.stringify(faults)}`,
      );
      expect(faults).toEqual([]);
      const t = await totals(w);
      expect(t.parcels).toHaveLength(BULK_ROWS);
    } finally {
      send.mockImplementation(quick);
      working = false;
      await Promise.all(people);
      clearInterval(watch);
      loop.disable();
      await s.db.$disconnect();
      await s.pool.end();
    }
  });

  // Keep last: it judges all tests above.
  it('no deadlock, and "busy, try again" stays rare', async () => {
    await new Promise((r) => setTimeout(r, 1_000)); // Postgres reports its counters with a delay
    const found = (await deadlocks()) - deadlocksBefore;
    console.log(`Busy answers: ${seen.busy} of ${seen.calls} calls; deadlocks in the database meanwhile: ${found}`);
    expect(found).toBe(0);
    expect(seen.busy).toBeLessThanOrEqual(seen.calls * 0.02);
  });
});
