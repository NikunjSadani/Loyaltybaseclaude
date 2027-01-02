/**
 * Claim checking over real HTTP: the real module, guards, validation and Prisma client on an in-memory Postgres built by the
 * real migrations. Storage, MSG91 and the login are stand-ins. PGlite is ONE connection: a "race" here is another save that
 * lands just before this one's transaction, or two calls at once that the connection puts in order.
 */
import { Readable } from 'node:stream';
import { ExecutionContext, Global, INestApplication, Logger, Module, ValidationPipe } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { Reflector } from '@nestjs/core';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import type { Prisma, UserRole } from '@prisma/client';
import request from 'supertest';
import { AllExceptionsFilter } from '../../common/filters/all-exceptions.filter';
import { RolesGuard } from '../../common/guards/roles.guard';
import type { PglitePrisma } from '../../common/testing/pglite-prisma-testkit-spec';
import { Msg91Service } from '../../notifications/msg91.service';
import { NotificationsService } from '../../notifications/notifications.service';
import { PrismaService } from '../../prisma/prisma.service';
import { StorageService } from '../../storage/storage.service';
import { sha256, termsOf } from '../play/play-rules';
import { SpinPlayService } from '../play/spin-play.service';
import type { SpinActor } from '../play/spin-actor';
import { SpinDeliveryModule } from '../delivery/spin-delivery.module';
import { SpinPlayModule } from '../play/spin-play.module';
import { istDateKey } from '../../common/ist-date';
import { fromNow, gifsy, HOUR, startSpinDb } from '../setup/spin-setup-testkit-spec';
import { fileIdOf } from './claim-files';
import { SpinClaimFilesService } from './claim-files.service';
import { CLAIM_VIEWS } from './claim-rows';
import { SpinClaimsModule } from './spin-claims.module';

jest.setTimeout(120_000);

const SECRET = 'test-secret';
const PAN = 'ABCDE1234F';
const NEW_PAN = 'PQRSX9876K';
const JPG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4, 5, 6, 7, 8]);
const PDF = Buffer.from('%PDF-1.4 hello');

let pg: PglitePrisma;
let app: INestApplication;
let login: object = gifsy();
let n = 0;
const logged: string[] = [];

const stored = new Map<string, { size: number; contentType: string }>();
const storage = {
  uploadFile: jest.fn(async (b: Buffer, k: string, contentType: string) => void stored.set(k, { size: b.length, contentType })),
  copyFile: jest.fn(async (from: string, to: string) => void stored.set(to, stored.get(from)!)),
  statObject: jest.fn(async (k: string) => stored.get(k) ?? null),
  deleteFile: jest.fn(async (k: string) => void stored.delete(k)),
  openBoundedObject: jest.fn(async (k: string) => {
    const f = stored.get(k);
    return f ? { ...f, stream: Readable.from([Buffer.alloc(f.size, 1)]) } : null;
  }),
};
const send = jest.fn(async (_p: { phone: string; templateName: string; bodyValues: string[] }) => ({ receiptId: null, requestId: 'wa-1', error: null as string | null }));

beforeAll(async () => {
  for (const level of ['log', 'warn', 'error', 'debug'] as const) {
    jest.spyOn(Logger.prototype, level).mockImplementation((...a: unknown[]) => void logged.push(a.map((x) => (x instanceof Error ? `${x.message} ${x.stack}` : String(x))).join(' ')));
  }
  pg = await startSpinDb();
  for (const [id, spinWheel] of [['a', true], ['b', true], ['off', false]] as const) {
    await pg.prisma.client.create({
      data: { id, internalName: id, status: 'ACTIVE', onboardedAt: new Date(), features: { spinWheel }, branding: {}, approvalHierarchy: {}, notifications: {}, invoicing: {}, wallet: {} },
    });
  }
  await pg.prisma.user.create({ data: { id: 'admin1', clientId: 'b', phone: '9000000001', name: 'Gita Admin', role: 'GIFSY_ADMIN', status: 'ACTIVE' } });
  await pg.prisma.outletType.create({ data: { id: 'ot', code: 'R', name: 'Retail' } });

  @Global()
  @Module({
    providers: [
      { provide: PrismaService, useValue: pg.prisma },
      { provide: StorageService, useValue: storage },
      { provide: Msg91Service, useValue: { isWhatsappConfigured: () => true } },
      { provide: NotificationsService, useValue: { sendTrackedWhatsappTemplate: send } },
    ],
    exports: [PrismaService, StorageService, Msg91Service, NotificationsService],
  })
  class Outside {}
  const mod = await Test.createTestingModule({
    imports: [ConfigModule.forRoot({ isGlobal: true, ignoreEnvFile: true, load: [() => ({ JWT_SECRET: SECRET })] }), Outside, SpinPlayModule, SpinClaimsModule, SpinDeliveryModule],
  }).compile();
  app = mod.createNestApplication();
  const roles = new RolesGuard(app.get(Reflector));
  app.useGlobalGuards({
    canActivate: (ctx: ExecutionContext) => {
      ctx.switchToHttp().getRequest().user = login;
      return roles.canActivate(ctx);
    },
  });
  app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true, transformOptions: { enableImplicitConversion: true } }));
  app.useGlobalFilters(new AllExceptionsFilter());
  await app.init();
}, 240_000);

afterAll(async () => {
  await app?.close();
  await pg?.close();
}, 60_000);

beforeEach(() => {
  login = gifsy();
  jest.clearAllMocks();
});
// Every test in this file adds to the same log.
afterAll(() => {
  const all = logged.join('\n');
  expect(all).not.toContain(PAN);
  expect(all).not.toContain(NEW_PAN);
});

// ── building blocks ─────────────────────────────────────────────────────────────────────────────────────────────────

type World = Awaited<ReturnType<typeof world>>;
async function world(o: { clientId?: string; campaign?: Partial<Prisma.SpinCampaignUncheckedCreateInput> } = {}) {
  const id = ++n;
  const c = await pg.prisma.spinCampaign.create({
    data: {
      clientId: o.clientId ?? 'a', code: `camp-${id}`, name: `Campaign ${id}`, status: 'LIVE', startAt: fromNow(-10 * HOUR), endAt: fromNow(HOUR), terms: 'Rules.',
      templates: { claimSubmitted: 'tpl-claim', sentBack: 'tpl-back' }, taxTreatment: 'CA', taxRecordedAt: new Date(), createdById: 'u', ...o.campaign,
    },
  });
  const scope = { clientId: c.clientId, campaignId: c.id };
  const tier = await pg.prisma.spinTier.create({ data: { ...scope, name: 'Gold', nameKey: 'GOLD' } });
  const rule = await pg.prisma.spinRule.create({ data: { ...scope, tierId: tier.id, zoneName: 'North', zoneKey: 'NORTH', winChanceBp: 10_000, cap: 50, winners: 5 } });
  const prize = await pg.prisma.spinPrize.create({ data: { ...scope, tierId: tier.id, name: 'Mixer', valuePaise: 250_000n, stock: 50, reserved: 20 } });
  return { c, scope, tierId: tier.id, ruleId: rule.id, prizeId: prize.id };
}

type Status = 'WON' | 'CHOSEN' | 'SUBMITTED' | 'CHECKED' | 'SENT_BACK' | 'FORFEITED' | 'CANCELLED';
/** A win in the wanted state, with everything that state needs. */
async function claim(w: World, status: Status, over: Partial<Prisma.SpinWinUncheckedCreateInput> = {}, entryOver: Partial<Prisma.SpinEntryUncheckedCreateInput> = {}) {
  const id = ++n;
  const mobile = `98${String(10_000_000 + id)}`;
  const entry = await pg.prisma.spinEntry.create({
    data: {
      ...w.scope, outletKey: `ID:S${id}`, outletCode: `S${id}`, name: `Shop ${id}`, mobile, tierId: w.tierId, zoneName: 'North', zoneKey: 'NORTH', spinsTotal: 1, spinsUsed: 1, createdById: 'u',
      termsAcceptedAt: fromNow(-3 * HOUR), termsHash: termsOf(w.c).termsHash, termsMobile: mobile, ...entryOver,
    },
  });
  const play = await pg.prisma.spinPlay.create({ data: { ...w.scope, entryId: entry.id, seq: 1, requestKey: 'k', result: 'WIN', chanceBp: 1, door: 'LINK' } });
  const panImageKey = `spin-private/${w.scope.clientId}/${w.scope.campaignId}/pan/w${id}/old.jpg`;
  const chosen = { prizeId: w.prizeId, prizeName: 'Mixer', prizeValuePaise: 250_000n, chosenAt: fromNow(-2 * HOUR) };
  const details = { claimantName: 'Asha', address: '1 Main Rd', city: 'Pune', state: 'MH', pincode: '411001', panNumber: PAN, panImageKey, panSource: 'OUTLET', detailsSource: 'OUTLET', submittedAt: fromNow(-HOUR), consentAt: fromNow(-HOUR), consentText: 'as ticked' } as const;
  const win = await pg.prisma.spinWin.create({
    data: {
      ...w.scope, id: `w${id}`, entryId: entry.id, playId: play.id, wonAt: fromNow(-3 * HOUR), tierId: w.tierId, tierName: 'Gold', ruleId: w.ruleId, zoneKey: 'NORTH', zoneName: 'North', version: 3,
      claimStatus: status,
      ...(status === 'WON' || status === 'FORFEITED' ? {} : chosen),
      ...(['SUBMITTED', 'CHECKED', 'SENT_BACK', 'CANCELLED'].includes(status) ? details : {}),
      ...(status === 'CHECKED' ? { checkedAt: fromNow(-HOUR / 2), checkedById: 'admin1' } : {}),
      ...(status === 'SENT_BACK' ? { sentBackAt: fromNow(-HOUR / 2), sentBackReason: 'Photo unclear' } : {}),
      ...(status === 'CANCELLED' ? { cancelledAt: new Date(), cancelReason: 'x' } : {}),
      ...over,
    },
  });
  if (win.panImageKey) stored.set(win.panImageKey, { size: 5, contentType: 'image/jpeg' });
  return win;
}

const parcel = (w: World, winId: string, over: Partial<Prisma.SpinDispatchUncheckedCreateInput> = {}) =>
  pg.prisma.spinDispatch.create({
    data: { ...w.scope, winId, attemptNo: 1, prizeId: w.prizeId, courier: 'BlueDart', trackingNumber: 'T1', dispatchedAt: fromNow(-HOUR), dispatchedById: 'admin1', recipientName: 'Asha', recipientMobile: '9876543210', recipientAddress: '1 Main Rd', ...over },
  });
/** Outcome fields of a failed parcel. */
const failed = (failedParcel: 'RETURNED' | 'LOST' | null) => ({ outcome: 'FAILED' as const, outcomeAt: new Date(), outcomeNote: 'closed', failedParcel });

const http = () => request(app.getHttpServer());
const url = (w: World, winId = '', step = '') => `/spin/claims/campaigns/${w.c.id}/wins${winId && `/${winId}`}${step && `/${step}`}`;
const post = (w: World, winId: string, step: string, body: object) => http().post(url(w, winId, step)).send(body);
function edit(w: World, winId: string, fields: Record<string, string | number>, files: Record<string, Buffer> = {}) {
  let r = http().patch(url(w, winId));
  for (const [k, v] of Object.entries({ version: 3, reason: 'Phoned the outlet', ...fields })) r = r.field(k, v);
  for (const [k, v] of Object.entries(files)) r = r.attach(k, v, 'x.jpg');
  return r;
}
const row = (id: string) => pg.prisma.spinWin.findUniqueOrThrow({ where: { id } });
const changes = (winId: string) => pg.prisma.spinChange.findMany({ where: { winId }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] });
const reserved = async (w: World) => (await pg.prisma.spinPrize.findUniqueOrThrow({ where: { id: w.prizeId } })).reserved;
const okd = <T extends { status: number; body: unknown }>(r: T): T => {
  if (r.status !== 200) throw new Error(`${r.status} ${JSON.stringify(r.body)}`);
  return r;
};
const code = (r: { body: { details?: { code?: string } } }) => r.body.details?.code;

/** `other` saves just before the next write takes its locks: after this request has already read the claim. */
function justBefore(other: () => Promise<unknown>) {
  const real = pg.prisma.$transaction.bind(pg.prisma) as (...a: unknown[]) => Promise<unknown>;
  const spy = jest.spyOn(pg.prisma, '$transaction').mockImplementationOnce((async (...a: unknown[]) => {
    await other();
    return real(...a);
  }) as never);
  return () => spy.mockRestore();
}

// ── access ──────────────────────────────────────────────────────────────────────────────────────────────────────────

describe('access', () => {
  const calls = (w: World, id: string): [string, () => request.Test][] => [
    ['list', () => http().get(url(w))],
    ['detail', () => http().get(url(w, id))],
    ['edit', () => edit(w, id, { address: 'x' })],
    ['check', () => post(w, id, 'check', { version: 3 })],
    ['send back', () => post(w, id, 'send-back', { version: 3, reason: 'x' })],
    ['cancel', () => post(w, id, 'cancel', { version: 3, reason: 'x', confirm: true })],
    ['file link', () => post(w, id, 'file-link', { fileId: 'x' })],
  ];

  it('refuses every other role on every route', async () => {
    const w = await world();
    const { id } = await claim(w, 'SUBMITTED');
    const others: UserRole[] = ['CLIENT_ADMIN', 'MIS_USER', 'ZONAL_ADMIN', 'SALES_ISR', 'SALES_HO', 'SALES_STATE_HEAD', 'SSS', 'GIFSY_STAFF'];
    for (const role of others) {
      login = gifsy('a', { role });
      for (const [name, call] of [...calls(w, id), ['file', () => http().get('/spin/claims/file?token=x')] as const]) expect([role, name, (await call()).status]).toEqual([role, name, 403]);
    }
    expect((await row(id)).version).toBe(3);
  });

  it('needs a chosen client with the wheel on', async () => {
    const w = await world();
    const { id } = await claim(w, 'SUBMITTED');
    login = gifsy('a', { assumed: false });
    for (const [, call] of calls(w, id)) expect((await call()).status).toBe(400);
    login = gifsy('off');
    for (const [, call] of calls(w, id)) expect((await call()).status).toBe(404);
  });

  it("another client's or campaign's ids are not found", async () => {
    const w = await world();
    const { id } = await claim(w, 'SUBMITTED');
    login = gifsy('b');
    for (const [name, call] of calls(w, id)) expect([name, (await call()).status]).toEqual([name, 404]);
    login = gifsy('a');
    const other = await world();
    for (const [name, call] of calls(other, id).slice(1)) expect([name, (await call()).status]).toEqual([name, 404]);
    expect((await row(id)).version).toBe(3);
  });
});

// ── list and detail ─────────────────────────────────────────────────────────────────────────────────────────────────

describe('queue', () => {
  it('puts every claim in exactly one view, with matching counts, before and after the stop', async () => {
    const w = await world();
    const expected: Record<string, string[]> = Object.fromEntries(CLAIM_VIEWS.map((v) => [v, []]));
    const add = async (view: string, status: Status, fulfilmentStatus: 'NOT_SENT' | 'DISPATCHED' | 'DELIVERED' | 'FAILED' = 'NOT_SENT', out?: object) => {
      const { id } = await claim(w, status, { fulfilmentStatus });
      if (out) await parcel(w, id, out);
      expected[view].push(id);
      expected.ALL.push(id);
      return id;
    };
    const delivered = { outcome: 'DELIVERED', outcomeAt: new Date() };
    await add('TO_CHECK', 'SUBMITTED');
    await add('TO_CHECK', 'SUBMITTED', 'DISPATCHED', {});
    await add('TO_CHECK', 'SUBMITTED', 'FAILED', failed(null));
    await add('WAITING_OUTLET', 'CHOSEN');
    await add('WAITING_OUTLET', 'SENT_BACK');
    await add('TO_SEND', 'CHECKED');
    await add('TO_SEND', 'CHECKED', 'FAILED', failed('RETURNED'));
    await add('TO_SEND', 'CHECKED', 'FAILED', failed('LOST'));
    const again = await add('ON_THE_WAY', 'CHECKED', 'DISPATCHED', failed('LOST'));
    await parcel(w, again, { attemptNo: 2, trackingNumber: 'T2', isReplacement: true });
    await add('FAILED', 'CHECKED', 'FAILED', failed(null));
    await add('DELIVERED', 'CHECKED', 'DELIVERED', delivered);
    const won = await add('NO_GIFT_CHOSEN', 'WON');
    await add('FORFEITED', 'FORFEITED');
    await add('CANCELLED', 'CANCELLED');
    await add('CANCELLED', 'CANCELLED', 'FAILED', failed('RETURNED'));

    const verify = async () => {
      for (const view of CLAIM_VIEWS) {
        const { body } = okd(await http().get(`${url(w)}?view=${view}&pageSize=100`));
        const ids = body.items.map((i: { winId: string }) => i.winId);
        expect([view, [...ids].sort(), body.total]).toEqual([view, [...expected[view]].sort(), expected[view].length]);
        expect(body.counts).toEqual(Object.fromEntries(CLAIM_VIEWS.map((v) => [v, expected[v].length])));
      }
    };
    await verify();
    const { body } = okd(await http().get(`${url(w)}?view=ON_THE_WAY`));
    expect(body.items[0]).toMatchObject({ winId: again, courier: 'BlueDart', trackingNumber: 'T2', recheckNeeded: false });

    await pg.prisma.spinCampaign.update({ where: { id: w.c.id }, data: { endAt: fromNow(-1000) } });
    expected.NO_GIFT_CHOSEN = [];
    expected.FORFEITED.push(won);
    await verify();
    const { campaign } = okd(await http().get(url(w))).body;
    expect(campaign).toEqual({ id: w.c.id, name: w.c.name, code: w.c.code, state: 'STOPPED', endAt: expect.any(String), closedAt: null, stopped: true, taxRecorded: true });
  });

  it('shows the longest waiting first, pages, and searches by outlet, mobile and zone with the counts', async () => {
    const w = await world();
    const late = await claim(w, 'SUBMITTED', { submittedAt: fromNow(-1000) }, { name: '50% Off' });
    const early = await claim(w, 'SUBMITTED', { submittedAt: fromNow(-5 * HOUR) });
    const mid = await claim(w, 'SUBMITTED', { submittedAt: fromNow(-2 * HOUR), zoneKey: 'SOUTH', zoneName: 'South' });
    await claim(w, 'CHOSEN');
    const ids = async (q: string) => okd(await http().get(`${url(w)}?${q}`)).body.items.map((i: { winId: string }) => i.winId);
    expect(await ids('view=TO_CHECK')).toEqual([early.id, mid.id, late.id]);
    expect(await ids('view=TO_CHECK&page=2&pageSize=2')).toEqual([late.id]);
    expect(await ids('q=50%25')).toEqual([late.id]);
    expect(await ids('zone=south')).toEqual([mid.id]);
    expect(await ids('tierId=nope')).toEqual([]);
    const { mobile } = await pg.prisma.spinEntry.findUniqueOrThrow({ where: { id: mid.entryId } });
    const { body } = okd(await http().get(`${url(w)}?q=${mobile}`));
    expect(body.items).toHaveLength(1);
    expect(body.counts).toMatchObject({ TO_CHECK: 1, WAITING_OUTLET: 0, ALL: 1 });
    expect((await http().get(`${url(w)}?view=NOPE`)).status).toBe(400);
  });

  it('orders parcels on their way by the date they left', async () => {
    const w = await world();
    const a = await claim(w, 'CHECKED', { fulfilmentStatus: 'DISPATCHED' });
    const b = await claim(w, 'CHECKED', { fulfilmentStatus: 'DISPATCHED' });
    await parcel(w, a.id, { dispatchedAt: fromNow(-HOUR) });
    await parcel(w, b.id, { dispatchedAt: fromNow(-3 * HOUR) });
    const { body } = okd(await http().get(`${url(w)}?view=ON_THE_WAY`));
    expect(body.items.map((i: { winId: string }) => i.winId)).toEqual([b.id, a.id]);
  });

  const idsIn = (r: { body: { items: { winId: string }[] } }) => r.body.items.map((i) => i.winId);
  const mins = (m: number) => fromNow(-m * 60_000);

  it('waitingSince is the date the view sorts by; a sent-back claim waits from the send-back', async () => {
    const w = await world();
    const late = await claim(w, 'SENT_BACK', { chosenAt: mins(500), sentBackAt: mins(10) });
    const chosen = await claim(w, 'CHOSEN', { chosenAt: mins(60) });
    const early = await claim(w, 'SENT_BACK', { chosenAt: mins(400), sentBackAt: mins(90) });
    const submitted = await claim(w, 'SUBMITTED', { sentBackAt: mins(300) });
    const checked = await claim(w, 'CHECKED');
    const away = await claim(w, 'CHECKED', { fulfilmentStatus: 'DISPATCHED' });
    const p = await parcel(w, away.id, { dispatchedAt: mins(20) });
    const lost = await claim(w, 'CHECKED', { fulfilmentStatus: 'FAILED' });
    const q = await parcel(w, lost.id, failed(null));
    const again = await claim(w, 'CHECKED', { fulfilmentStatus: 'FAILED' });
    await parcel(w, again.id, failed('RETURNED'));
    const seen = async (view: string) => okd(await http().get(`${url(w)}?view=${view}`)).body.items.map((i: { winId: string; waitingSince: string }) => [i.winId, i.waitingSince]);
    expect(await seen('WAITING_OUTLET')).toEqual([[early.id, early.sentBackAt!.toISOString()], [chosen.id, chosen.chosenAt!.toISOString()], [late.id, late.sentBackAt!.toISOString()]]);
    expect(await seen('TO_CHECK')).toEqual([[submitted.id, submitted.submittedAt!.toISOString()]]);
    expect(await seen('TO_SEND')).toEqual([[checked.id, checked.checkedAt!.toISOString()], [again.id, again.checkedAt!.toISOString()]]);
    expect(await seen('ON_THE_WAY')).toEqual([[away.id, p.dispatchedAt.toISOString()]]);
    expect(await seen('FAILED')).toEqual([[lost.id, q.outcomeAt!.toISOString()]]);
    expect((await seen('ALL'))[0][1]).toBe(late.wonAt.toISOString());

    // pages of the two merged lists
    const paged = async (page: number) => idsIn(okd(await http().get(`${url(w)}?view=WAITING_OUTLET&pageSize=1&page=${page}`)));
    expect([await paged(1), await paged(2), await paged(3), await paged(4)]).toEqual([[early.id], [chosen.id], [late.id], []]);

    // the row's other new fields, and the same on the claim page
    const items = okd(await http().get(`${url(w)}?view=ALL`)).body.items as { winId: string; sentBackAt: string | null; failedParcel: string | null }[];
    const of = (id: string) => items.find((i) => i.winId === id);
    expect(of(late.id)).toMatchObject({ sentBackAt: late.sentBackAt!.toISOString(), failedParcel: null });
    expect(of(submitted.id)).toMatchObject({ sentBackAt: null });
    expect(of(again.id)).toMatchObject({ failedParcel: 'RETURNED' });
    expect(okd(await http().get(url(w, late.id))).body.waitingSince).toBe(late.sentBackAt!.toISOString());
    expect(okd(await http().get(url(w, lost.id))).body.waitingSince).toBe(q.outcomeAt!.toISOString());
  });

  it('the delivery status of the last message, of this client only, with one query for the page', async () => {
    const w = await world();
    const wins = [await claim(w, 'SUBMITTED'), await claim(w, 'SUBMITTED'), await claim(w, 'SUBMITTED')];
    for (const [i, x] of wins.entries()) {
      const rid = `rcp-${x.id}`;
      await pg.prisma.messageDeliveryReceipt.create({ data: { id: rid, clientId: i === 1 ? 'b' : 'a', channel: 'WHATSAPP', crqid: rid, status: 'FAILED' } });
      if (i < 2) await pg.prisma.spinMessage.create({ data: { ...w.scope, entryId: x.entryId, winId: x.id, kind: 'SENT_BACK', channel: 'WHATSAPP', status: 'SENT', dedupeKey: rid, phoneMasked: 'x', phoneHash: 'x', receiptId: rid, attemptedAt: i === 0 ? new Date() : null } });
    }
    const spy = jest.spyOn(pg.prisma.messageDeliveryReceipt, 'findMany');
    const { body } = okd(await http().get(url(w)));
    expect(spy.mock.calls.length).toBeLessThanOrEqual(1);
    spy.mockRestore();
    expect(body.items.map((i: { lastMessage: unknown }) => i.lastMessage)).toMatchObject([{ kind: 'SENT_BACK', status: 'SENT', tried: true, waitingFor: null, waitingReason: null, deliveryStatus: 'FAILED' }, { kind: 'SENT_BACK', status: 'SENT', tried: false, waitingFor: null, waitingReason: null, deliveryStatus: null }, null]);
    expect(okd(await http().get(url(w, wins[0].id))).body.lastMessage).toMatchObject({ deliveryStatus: 'FAILED' });
  });

  describe('the next claim', () => {
    const next = (w: World, view: string, x: { winId: string; waitingSince?: string }, more = '') =>
      http().get(`${url(w)}?view=${view}&pageSize=1&after=${x.winId}${x.waitingSince ? `&afterSince=${x.waitingSince}` : ''}${more}`);
    const MAKE: Record<string, (w: World, at: Date) => Promise<{ id: string }>> = {
      TO_CHECK: (w, at) => claim(w, 'SUBMITTED', { submittedAt: at }),
      WAITING_OUTLET: (w, at) => (n % 2 ? claim(w, 'CHOSEN', { chosenAt: at }) : claim(w, 'SENT_BACK', { sentBackAt: at })),
      TO_SEND: (w, at) => claim(w, 'CHECKED', { checkedAt: at }),
      ON_THE_WAY: async (w, at) => {
        const x = await claim(w, 'CHECKED', { fulfilmentStatus: 'DISPATCHED' });
        await parcel(w, x.id, { dispatchedAt: at });
        return x;
      },
      FAILED: async (w, at) => {
        const x = await claim(w, 'CHECKED', { fulfilmentStatus: 'FAILED' });
        await parcel(w, x.id, { ...failed(null), outcomeAt: at });
        return x;
      },
      ALL: (w, at) => claim(w, 'CHOSEN', { wonAt: at }),
    };

    it.each(Object.keys(MAKE))('%s: walks the whole view in its order, also past equal dates, and ends', async (view) => {
      const w = await world();
      for (const m of [30, 20, 20, 20, 20, 10]) await MAKE[view](w, new Date(Math.floor(Date.now() / 60_000) * 60_000 - m * 60_000));
      const list = okd(await http().get(`${url(w)}?view=${view}`)).body.items as { winId: string; waitingSince: string }[];
      expect(list).toHaveLength(6);
      for (const [i, x] of list.entries()) {
        const { body } = okd(await next(w, view, x));
        expect([view, idsIn({ body })]).toEqual([view, list.slice(i + 1, i + 2).map((y) => y.winId)]);
        expect(body.total).toBe(6);
        expect(idsIn(okd(await next(w, view, { winId: x.winId })))).toEqual(idsIn({ body })); // the server finds the place itself
      }
    });

    it('goes on from the old place after the claim left the view, with the filters', async () => {
      const w = await world();
      const [a, b, c] = [await claim(w, 'SUBMITTED', { submittedAt: mins(30) }), await claim(w, 'SUBMITTED', { submittedAt: mins(20) }), await claim(w, 'SUBMITTED', { submittedAt: mins(10) })];
      const rows = okd(await http().get(url(w))).body.items as { winId: string; waitingSince: string }[];
      okd(await post(w, b.id, 'check', { version: 3 }));
      expect(idsIn(okd(await next(w, 'TO_CHECK', rows[1])))).toEqual([c.id]);
      expect(idsIn(okd(await next(w, 'TO_CHECK', { winId: b.id })))).toEqual([c.id]);
      expect(idsIn(okd(await next(w, 'TO_CHECK', rows[2])))).toEqual([]);
      const { outletCode } = await pg.prisma.spinEntry.findUniqueOrThrow({ where: { id: c.entryId } });
      expect(idsIn(okd(await next(w, 'TO_CHECK', { winId: a.id }, `&q=${outletCode}`)))).toEqual([c.id]);
    });

    it('refuses an unknown place, a foreign claim, and a mix with pages', async () => {
      const w = await world();
      const never = await claim(w, 'CHOSEN');
      const foreign = await claim(await world({ clientId: 'b' }), 'SUBMITTED');
      expect((await next(w, 'TO_CHECK', { winId: never.id })).status).toBe(422);
      expect((await next(w, 'TO_CHECK', { winId: foreign.id })).status).toBe(404);
      expect((await next(w, 'TO_CHECK', { winId: never.id }, '&page=2')).status).toBe(400);
      for (const waitingSince of ['yesterday', '2026-12-29T10Z', '2026-W52-2T10:00:00Z', '2026-363T10:00:00Z', '2026-02-30T10:00:00Z', '2026-12-29T23:59:60Z', '2026-12-29']) {
        expect([waitingSince, (await next(w, 'TO_CHECK', { winId: never.id, waitingSince })).status]).toEqual([waitingSince, 400]);
      }
      expect((await http().get(`${url(w)}?afterSince=${new Date().toISOString()}`)).status).toBe(400);
    });
  });
});

describe('detail', () => {
  const ALLOWED: [Status, string, object | null, string[]][] = [
    ['WON', 'NOT_SENT', null, []],
    ['CHOSEN', 'NOT_SENT', null, ['edit', 'cancel']],
    ['SUBMITTED', 'NOT_SENT', null, ['edit', 'check', 'sendBack', 'cancel']],
    ['SENT_BACK', 'NOT_SENT', null, ['edit', 'confirmUnchanged', 'cancel']],
    ['CHECKED', 'NOT_SENT', null, ['edit', 'cancel', 'dispatch']],
    ['CHECKED', 'DISPATCHED', {}, ['edit', 'markDelivered', 'markFailed', 'editParcel']],
    ['CHECKED', 'DELIVERED', { outcome: 'DELIVERED', outcomeAt: new Date() }, ['edit', 'undoOutcome', 'editParcel']],
    ['CHECKED', 'FAILED', failed(null), ['edit', 'markReturned', 'markLost', 'undoOutcome', 'editParcel']],
    ['CHECKED', 'FAILED', failed('RETURNED'), ['edit', 'cancel', 'resend', 'editParcel']],
    ['CHECKED', 'FAILED', failed('LOST'), ['edit', 'resend', 'editParcel']],
    ['SUBMITTED', 'DISPATCHED', {}, ['edit', 'check', 'markDelivered', 'markFailed', 'editParcel']],
    ['FORFEITED', 'NOT_SENT', null, []],
    ['CANCELLED', 'NOT_SENT', null, []],
    ['CANCELLED', 'FAILED', failed('RETURNED'), []],
  ];
  it.each(ALLOWED)('%s / %s: allowed steps come from the real rules', async (status, fulfilmentStatus, out, expected) => {
    const w = await world();
    const { id } = await claim(w, status, { fulfilmentStatus: fulfilmentStatus as 'NOT_SENT' });
    if (out) await parcel(w, id, out);
    const { body } = okd(await http().get(url(w, id)));
    const allowed = body.allowed as Record<string, { ok: boolean; reasons: string[] }>;
    expect(Object.keys(allowed).filter((k) => allowed[k].ok).sort()).toEqual([...expected].sort());
    for (const a of Object.values(allowed)) expect(a.reasons.length > 0).toBe(!a.ok);
    // The delivery part must give the same answers.
    const parcelId = body.dispatches.at(-1)?.id;
    if (parcelId) {
      const r = await http().patch(`/spin/delivery/campaigns/${w.c.id}/wins/${id}/dispatches/${parcelId}`).send({ version: 3, courier: 'DTDC', reason: 'Typing mistake' });
      expect([r.status, r.body.details?.reasons ?? []]).toEqual([allowed.editParcel.ok ? 200 : 422, allowed.editParcel.reasons]);
      const undone = await http().post(`/spin/delivery/campaigns/${w.c.id}/wins/${id}/undo-outcome`).send({ version: (await row(id)).version, reason: 'x' });
      expect([200, 201].includes(undone.status)).toBe(allowed.undoOutcome.ok);
    }
  });

  it('after the clean-up the PAN counts as deleted, not as missing', async () => {
    const w = await world();
    const purged = { piiPurgedAt: new Date(), panNumber: null, panImageKey: null };
    const win = await claim(w, 'SUBMITTED', purged);
    const { body } = okd(await http().get(url(w, win.id)));
    expect(body).toMatchObject({ panRemovedAt: purged.piiPurgedAt.toISOString(), panNumber: null, missing: [], files: [] });
    const said = [expect.stringMatching(/PAN details .* were deleted/)];
    expect([body.allowed.edit, body.allowed.check]).toEqual([{ ok: false, reasons: said }, { ok: false, reasons: said }]);
    expect((await post(w, win.id, 'check', { version: 3 })).body.details).toEqual({ code: 'REFUSED', reasons: said });
    expect((await edit(w, win.id, { address: 'x' })).body.details).toEqual({ code: 'REFUSED', reasons: said });
    expect((await edit(w, win.id, { panNumber: PAN }, { panPhoto: JPG })).body.details.reasons).toEqual(said);
    expect(storage.uploadFile).not.toHaveBeenCalled();
    // The gift can still be sent.
    const checked = await claim(w, 'CHECKED', purged);
    expect(okd(await http().get(url(w, checked.id))).body.allowed.dispatch.ok).toBe(true);
    const cancelled = await claim(w, 'CANCELLED', purged);
    expect(okd(await http().get(url(w, cancelled.id))).body.allowed.edit.reasons).toEqual(['This claim was cancelled.']);
  });

  it('a lost parcel: resend says beforehand when no unit is left', async () => {
    const w = await world();
    const win = await claim(w, 'CHECKED', { fulfilmentStatus: 'FAILED' });
    await parcel(w, win.id, failed('LOST'));
    const resend = async () => okd(await http().get(url(w, win.id))).body.allowed.resend;
    expect(await resend()).toEqual({ ok: true, reasons: [] });
    // One unit left, held for a winner who has not chosen yet.
    await pg.prisma.spinPrize.update({ where: { id: w.prizeId }, data: { stock: 21 } });
    const waiting = await claim(w, 'WON');
    expect(await resend()).toEqual({ ok: false, reasons: [expect.stringMatching(/held for winners/)] });
    const refused = await http().post(`/spin/delivery/campaigns/${w.c.id}/wins/${win.id}/dispatch`).send({ version: 3, requestKey: 'request-key-1234567', courier: 'DTDC', dispatchedOn: istDateKey(new Date()) });
    expect([refused.status, refused.body.details.reasons]).toEqual([422, (await resend()).reasons]);
    await pg.prisma.spinWin.update({ where: { id: waiting.id }, data: { claimStatus: 'FORFEITED' } });
    expect((await resend()).ok).toBe(true);
    await pg.prisma.spinPrize.update({ where: { id: w.prizeId }, data: { stock: 20 } });
    expect(await resend()).toEqual({ ok: false, reasons: [expect.stringMatching(/No free unit/)] });
    // A parcel that came back needs no other unit.
    await pg.prisma.spinDispatch.updateMany({ where: { winId: win.id }, data: { failedParcel: 'RETURNED' } });
    expect((await resend()).ok).toBe(true);
  });

  it('holds everything the contract names, and no storage key', async () => {
    const w = await world();
    const win = await claim(w, 'CHECKED', { fulfilmentStatus: 'DELIVERED', otherImages: [{ key: `spin-private/a/${w.c.id}/other/x/1.png`, label: 'Shop board' }], detailsEnteredById: 'admin1' });
    await parcel(w, win.id, { outcome: 'DELIVERED', outcomeAt: new Date(), proofKeys: [`spin-private/a/${w.c.id}/proof/x/1.pdf`] });
    const res = okd(await http().get(url(w, win.id)));
    expect(Object.keys(res.body).sort()).toEqual(
      ('winId version entryId outletCode outletName mobile mobileProblem tierName zoneName giftName claimStatus fulfilmentStatus claimantName wonAt submittedAt checkedAt detailsSource recheckNeeded courier ' +
        'trackingNumber dispatchedAt failedParcel waitingSince lastMessage campaignId giftValuePaise address city state pincode panNumber panSource panRemovedAt kycPan endAt closedAt chosenAt sentBackAt sentBackReason cancelledAt cancelReason checkedByName ' +
        'detailsEnteredByName termsAgreedAt termsText missing files allowed dispatches messages').split(' ').sort(),
    );
    expect(res.body).toMatchObject({ giftValuePaise: '250000', panNumber: PAN, checkedByName: 'Gita Admin', detailsEnteredByName: 'Gita Admin', termsText: 'as ticked', missing: [], messages: [], panRemovedAt: null, closedAt: null, endAt: w.c.endAt!.toISOString() });
    expect(res.body.files.map((f: { kind: string; label: string; isImage: boolean }) => [f.kind, f.label, f.isImage])).toEqual([
      ['PAN', 'PAN card photo', true],
      ['OTHER', 'Shop board', true],
      ['PROOF', 'Proof for parcel 1', false],
    ]);
    expect(res.body.dispatches[0]).toMatchObject({ attemptNo: 1, giftName: 'Mixer', recipientName: 'Asha', outcome: 'DELIVERED', failedParcel: null });
    expect(res.text).not.toContain('spin-private');
  });
});

// ── edit ────────────────────────────────────────────────────────────────────────────────────────────────────────────

describe('edit', () => {
  it('a corrected PAN on a checked claim must be checked again; old values stay in the history', async () => {
    const w = await world();
    const win = await claim(w, 'CHECKED', { panSource: 'KYC', kycSubmissionId: 'kyc1' });
    const { body } = okd(await edit(w, win.id, { panNumber: ' pqrsx 9876k ' }));
    expect(body.claim).toMatchObject({ claimStatus: 'SUBMITTED', version: 4, panNumber: NEW_PAN, panSource: 'GIFSY', detailsSource: 'GIFSY', detailsEnteredByName: 'Gita Admin', checkedAt: null, checkedByName: null });
    expect(body.warnings).toEqual(['The details must be checked again.']);
    expect(await row(win.id)).toMatchObject({ kycSubmissionId: null, submittedAt: win.submittedAt, consentText: 'as ticked' });
    const [c] = await changes(win.id);
    expect(c).toMatchObject({ action: 'CLAIM_EDIT', reason: 'Phoned the outlet', actorUserId: 'admin1', before: { panNumber: PAN, panSource: 'KYC', claimStatus: 'CHECKED' }, after: { panNumber: NEW_PAN, panSource: 'GIFSY', claimStatus: 'SUBMITTED' }, replacedFileKeys: [] });
    expect(c.filesDeleteAfter!.getTime()).toBeGreaterThan(fromNow(7 * 365 * 24 * HOUR).getTime());
  });

  it('an address edit keeps CHECKED, and warns once a parcel has left', async () => {
    const w = await world();
    const a = await claim(w, 'CHECKED');
    expect(okd(await edit(w, a.id, { address: '2 New Rd', city: '' })).body).toMatchObject({ claim: { claimStatus: 'CHECKED', address: '2 New Rd', city: null }, warnings: [] });
    const b = await claim(w, 'CHECKED', { fulfilmentStatus: 'DISPATCHED' });
    const p = await parcel(w, b.id);
    const { body } = okd(await edit(w, b.id, { address: '2 New Rd' }));
    expect(body.warnings[0]).toMatch(/already sent/);
    expect((await pg.prisma.spinDispatch.findUniqueOrThrow({ where: { id: p.id } })).recipientAddress).toBe('1 Main Rd');
  });

  it("completing a chosen claim submits it with the outlet's own agreement, also after the stop", async () => {
    const w = await world({ campaign: { endAt: fromNow(-1000) } });
    const win = await claim(w, 'CHOSEN');
    const part = okd(await edit(w, win.id, { claimantName: 'Asha', address: '1 Main Rd' }));
    expect(part.body.claim).toMatchObject({ claimStatus: 'CHOSEN', submittedAt: null, termsAgreedAt: null, missing: ['PAN number', 'PAN card photo'] });
    const { body } = okd(await edit(w, win.id, { version: 4, panNumber: PAN }, { panPhoto: JPG }));
    const entry = await pg.prisma.spinEntry.findUniqueOrThrow({ where: { id: win.entryId } });
    expect(body.claim).toMatchObject({ claimStatus: 'SUBMITTED', version: 5, missing: [], termsAgreedAt: entry.termsAcceptedAt!.toISOString(), termsText: termsOf(w.c).terms });
    expect(body.claim.submittedAt).not.toBeNull();
    expect((await row(win.id)).panImageKey).toMatch(new RegExp(`^spin-private/a/${w.c.id}/pan/${win.id}/`));
  });

  it('leaves the terms text empty when the outlet agreed to an earlier version', async () => {
    const w = await world();
    const win = await claim(w, 'CHOSEN', {}, { termsHash: sha256('older') });
    const { body } = okd(await edit(w, win.id, { claimantName: 'A', address: 'B', panNumber: PAN }, { panPhoto: JPG }));
    expect(body.claim.termsText).toBeNull();
    expect(body.claim.termsAgreedAt).not.toBeNull();
  });

  it('details of a sent-back claim can be confirmed as they are, also after the stop; other empty edits are refused', async () => {
    const w = await world({ campaign: { endAt: fromNow(-1000) } });
    const win = await claim(w, 'SENT_BACK');
    const refusedWith = async (fields: Record<string, string>, text: string) => {
      const r = await edit(w, win.id, fields);
      expect([r.status, JSON.stringify(r.body)]).toEqual([422, expect.stringContaining(text)]);
    };
    await refusedWith({}, 'Nothing was changed.');
    await refusedWith({ confirmUnchanged: 'true', address: 'New road' }, 'Not both');
    expect((await edit(w, win.id, { confirmUnchanged: 'true', reason: ' ' })).status).toBeGreaterThanOrEqual(400);
    expect((await row(win.id)).version).toBe(3);

    const { body } = okd(await edit(w, win.id, { confirmUnchanged: 'true', reason: 'The photo was fine' }));
    expect(body.claim).toMatchObject({ claimStatus: 'SUBMITTED', version: 4, panNumber: PAN, detailsSource: 'OUTLET', sentBackAt: null });
    const [c] = await changes(win.id);
    expect(c).toMatchObject({ action: 'CLAIM_EDIT', reason: 'Details confirmed unchanged: The photo was fine', before: { claimStatus: 'SENT_BACK' }, after: { claimStatus: 'SUBMITTED' } });
    okd(await post(w, win.id, 'check', { version: 4 }));

    for (const status of ['CHOSEN', 'SUBMITTED', 'CHECKED'] as const) expect((await edit(w, (await claim(w, status)).id, { confirmUnchanged: 'true' })).status).toBe(422);
    expect((await edit(w, (await claim(w, 'SENT_BACK', { address: null })).id, { confirmUnchanged: 'true' })).status).toBe(422);
  });

  it('a replaced photo stays in the history and can still be opened', async () => {
    const w = await world();
    const win = await claim(w, 'SUBMITTED');
    const { body } = okd(await edit(w, win.id, {}, { panPhoto: JPG }));
    const now = await row(win.id);
    expect(now.panImageKey).not.toBe(win.panImageKey);
    expect((await changes(win.id))[0].replacedFileKeys).toEqual([win.panImageKey]);
    expect(stored.has(win.panImageKey!)).toBe(true);
    expect(body.claim.files.map((f: { kind: string; label: string }) => [f.kind, f.label])).toEqual([['PAN', 'PAN card photo'], ['OLD', 'Earlier PAN card photo']]);
    okd(await post(w, win.id, 'file-link', { fileId: body.claim.files[1].fileId }));
    // Once cleaned up it is no longer offered.
    await pg.prisma.spinChange.updateMany({ where: { winId: win.id, action: 'CLAIM_EDIT' }, data: { filesDeletedAt: new Date() } });
    expect(okd(await http().get(url(w, win.id))).body.files).toHaveLength(1);
  });

  it('adds, labels and removes other images, five at most', async () => {
    const w = await world();
    const win = await claim(w, 'SUBMITTED');
    let version = 3;
    for (let i = 1; i <= 5; i++) okd(await edit(w, win.id, { version: version++, otherImageLabel: `Photo ${i}` }, { otherImage: JPG }));
    const puts = storage.uploadFile.mock.calls.length;
    const full = await edit(w, win.id, { version }, { otherImage: JPG });
    expect([full.status, full.body.details.reasons[0]]).toEqual([422, 'A claim can hold 5 other images. Remove one first.']);
    expect(storage.uploadFile).toHaveBeenCalledTimes(puts); // refused before anything was stored

    const files = okd(await http().get(url(w, win.id))).body.files as { fileId: string; label: string; kind: string }[];
    const second = files.find((f) => f.label === 'Photo 2')!;
    const swapped = okd(await edit(w, win.id, { version: version++, removeOtherImage: second.fileId, otherImageLabel: 'Photo 6' }, { otherImage: JPG, panPhoto: JPG }));
    const shown = swapped.body.claim.files as { kind: string; label: string }[];
    expect(shown.filter((f) => f.kind === 'OTHER').map((f) => f.label)).toEqual(['Photo 1', 'Photo 3', 'Photo 4', 'Photo 5', 'Photo 6']);
    expect(shown.filter((f) => f.kind === 'OLD').map((f) => f.label).sort()).toEqual(['Earlier PAN card photo', 'Earlier other image']);
    const now = await row(win.id);
    expect(now.panImageKey).toContain('/pan/');
    expect((now.otherImages as { key: string }[])[4].key).toContain('/other/');
    expect((await edit(w, win.id, { version, removeOtherImage: second.fileId })).status).toBe(422);
    // The PAN photo is not an "other image".
    expect((await edit(w, win.id, { version, removeOtherImage: fileIdOf(win.id, now.panImageKey!) })).status).toBe(422);
  });

  it.each<[string, Record<string, string>, number]>([
    ['no reason', { address: 'x', reason: ' ' }, 422],
    ['nothing changed', { address: '1 Main Rd' }, 422],
    ['a needed detail cleared', { panNumber: '' }, 422],
    ['a label without an image', { address: 'x', otherImageLabel: 'Board' }, 422],
    ['a wrong pincode', { pincode: '4110' }, 400],
    ['a wrong PAN', { panNumber: 'ABC' }, 400],
    ['an unknown field', { claimStatus: 'CHECKED' }, 400],
  ])('refuses %s', async (_name, fields, status) => {
    const w = await world();
    const win = await claim(w, 'SUBMITTED');
    expect((await edit(w, win.id, fields)).status).toBe(status);
    expect(await row(win.id)).toEqual(win);
    expect(await changes(win.id)).toEqual([]);
  });

  it('refuses files that are not images, and files over 5 MB', async () => {
    const w = await world();
    const win = await claim(w, 'SUBMITTED');
    expect((await edit(w, win.id, {}, { panPhoto: PDF })).status).toBe(400);
    const bad = await edit(w, win.id, {}, { otherImage: PDF, panPhoto: JPG });
    expect([bad.status, bad.body.details.field]).toEqual([400, 'otherImage']);
    expect((await edit(w, win.id, {}, { otherImage: Buffer.concat([JPG, Buffer.alloc(5 * 1024 * 1024)]) })).status).toBe(413);
    expect(storage.uploadFile).not.toHaveBeenCalled();
  });

  it.each<Status>(['WON', 'FORFEITED', 'CANCELLED'])('refuses a %s win', async (status) => {
    const w = await world();
    const win = await claim(w, status);
    expect(code(await edit(w, win.id, { address: 'x' }))).toBe('REFUSED');
  });
});

// ── PAN from the KYC ────────────────────────────────────────────────────────────────────────────────────────────────

describe('the approved KYC PAN', () => {
  const KYC_PAN = 'KYCPA1234Z';
  async function outletWithKyc(status: 'APPROVED' | 'PENDING_GIFSY' = 'APPROVED') {
    const id = ++n;
    const phone = `97${String(10_000_000 + id)}`;
    const user = await pg.prisma.user.create({ data: { clientId: 'a', phone, name: 'Asha', role: 'SSS', status: 'ACTIVE' } });
    const partner = await pg.prisma.channelPartner.create({ data: { clientId: 'a', userId: user.id, partnerCode: `P${id}`, businessName: 'Shop', ownerName: 'Asha Rao', phone, panNumber: KYC_PAN } });
    const outlet = await pg.prisma.outlet.create({ data: { clientId: 'a', outletTypeId: 'ot', outletCode: `K${id}`, name: 'Shop', partnerId: partner.id, city: 'Pune', state: 'MH' } });
    const fileKey = `kyc/a/pan-${id}.pdf`;
    stored.set(fileKey, { size: 77, contentType: 'application/pdf' });
    const kyc = await pg.prisma.kycSubmission.create({
      data: { userId: user.id, partnerId: partner.id, outletId: outlet.id, status, documents: { create: { documentType: 'PAN_CARD', fileKey, fileUrl: 'x' } } },
    });
    return { outletId: outlet.id, kycId: kyc.id, fileKey };
  }
  const rest = { claimantName: 'Asha', address: '1 Main Rd', useKycPan: 'true' };

  it('is offered without the number, and used on request: number, own copy of the file, source', async () => {
    const w = await world();
    const { outletId, kycId, fileKey } = await outletWithKyc();
    const win = await claim(w, 'CHOSEN', {}, { outletId });
    const before = okd(await http().get(url(w, win.id)));
    expect(before.body.kycPan).toEqual({ available: true });
    expect(before.text).not.toContain(KYC_PAN);
    storage.statObject.mockClear();
    okd(await http().get(`${url(w)}?view=ALL`));
    expect(storage.statObject).not.toHaveBeenCalled(); // never for a list

    const { body } = okd(await edit(w, win.id, rest, { otherImage: JPG }));
    expect(body.claim).toMatchObject({ claimStatus: 'SUBMITTED', panNumber: KYC_PAN, panSource: 'KYC', detailsSource: 'GIFSY', kycPan: null, missing: [] });
    const saved = await row(win.id);
    expect(saved).toMatchObject({ kycSubmissionId: kycId, panImageKey: expect.stringMatching(new RegExp(`^spin-private/a/${w.c.id}/pan/${win.id}/.+\\.pdf$`)) });
    expect(stored.get(saved.panImageKey!)?.size).toBe(77);
    expect(stored.has(fileKey)).toBe(true);
    expect((saved.otherImages as { key: string }[])[0].key).toContain('/other/');
    expect(logged.join()).not.toContain(KYC_PAN);
  });

  it('also completes a claim that has only a number', async () => {
    const w = await world();
    const { outletId } = await outletWithKyc();
    const win = await claim(w, 'SENT_BACK', { panImageKey: null }, { outletId });
    const { body } = okd(await edit(w, win.id, { useKycPan: 'true' }));
    expect(body.claim).toMatchObject({ claimStatus: 'SUBMITTED', panNumber: KYC_PAN, panSource: 'KYC' });
    expect((await changes(win.id))[0].before).toMatchObject({ panNumber: PAN });
  });

  it.each([['SENT_BACK', 'NOT_SENT', 'SUBMITTED'], ['SUBMITTED', 'NOT_SENT', 'SUBMITTED'], ['CHECKED', 'NOT_SENT', 'SUBMITTED'], ['CHECKED', 'DISPATCHED', 'SUBMITTED']] as const)(
    'replaces a wrong PAN on a claim that is %s and %s, also after the stop',
    async (status, fulfilmentStatus, next) => {
      const w = await world({ campaign: { endAt: fromNow(-1000) } });
      const { outletId, kycId } = await outletWithKyc();
      const win = await claim(w, status, { fulfilmentStatus, panSource: 'GIFSY' }, { outletId });
      if (fulfilmentStatus === 'DISPATCHED') await parcel(w, win.id);
      expect(okd(await http().get(url(w, win.id))).body.kycPan).toEqual({ available: true });
      expect((await edit(w, win.id, { useKycPan: 'true', reason: ' ' })).status).toBeGreaterThanOrEqual(400);

      const { body } = okd(await edit(w, win.id, { useKycPan: 'true' }));
      expect(body.claim).toMatchObject({ claimStatus: next, fulfilmentStatus, panNumber: KYC_PAN, panSource: 'KYC', kycPan: null, checkedAt: null });
      if (status === 'CHECKED') expect(body.warnings).toContain('The details must be checked again.');
      expect(await row(win.id)).toMatchObject({ kycSubmissionId: kycId, panImageKey: expect.stringContaining(`/pan/${win.id}/`) });
      expect((await changes(win.id))[0]).toMatchObject({
        before: { panNumber: PAN, panSource: 'GIFSY', panImageKey: win.panImageKey }, after: { panNumber: KYC_PAN, panSource: 'KYC' }, replacedFileKeys: [win.panImageKey],
      });
      expect(stored.has(win.panImageKey!)).toBe(true); // the old photo stays until its clean-up date
    },
  );

  it('is offered again after another PAN was typed, or when a newer KYC was approved', async () => {
    const w = await world();
    const { outletId, kycId } = await outletWithKyc();
    const win = await claim(w, 'SUBMITTED', { panSource: 'KYC', kycSubmissionId: kycId }, { outletId });
    const offered = async (id: string) => okd(await http().get(url(w, id))).body.kycPan;
    expect(await offered(win.id)).toBeNull();
    okd(await edit(w, win.id, { panNumber: NEW_PAN }));
    expect(await offered(win.id)).toEqual({ available: true });
    okd(await edit(w, win.id, { version: 4, useKycPan: 'true' }));
    expect(await row(win.id)).toMatchObject({ panNumber: KYC_PAN, kycSubmissionId: kycId });
    const other = await world(); // an outlet is only once in a campaign
    const older = await claim(other, 'SUBMITTED', { panSource: 'KYC', kycSubmissionId: 'older' }, { outletId });
    expect(okd(await http().get(url(other, older.id))).body.kycPan).toEqual({ available: true });
  });

  it('is not offered, and is refused, when there is none or the claim cannot take it', async () => {
    const w = await world();
    const cases: [string, { id: string }][] = [
      ['not linked', await claim(w, 'CHOSEN')],
      ['not approved', await claim(w, 'CHOSEN', {}, { outletId: (await outletWithKyc('PENDING_GIFSY')).outletId })],
      ['no gift chosen', await claim(w, 'WON', {}, { outletId: (await outletWithKyc()).outletId })],
      ['PAN deleted by the clean-up', await claim(w, 'SUBMITTED', { panNumber: null, panImageKey: null, piiPurgedAt: new Date() }, { outletId: (await outletWithKyc()).outletId })],
      ['cancelled', await claim(w, 'CANCELLED', { panNumber: null }, { outletId: (await outletWithKyc()).outletId })],
    ];
    const same = await outletWithKyc();
    cases.push(['the same KYC PAN is there', await claim(w, 'CHECKED', { panSource: 'KYC', kycSubmissionId: same.kycId }, { outletId: same.outletId })]);
    const noFile = await outletWithKyc();
    stored.delete(noFile.fileKey);
    cases.push(['file gone', await claim(w, 'CHOSEN', {}, { outletId: noFile.outletId })]);
    for (const [name, { id }] of cases) {
      expect([name, okd(await http().get(url(w, id))).body.kycPan]).toEqual([name, null]);
      const r = await edit(w, id, rest);
      expect([name, r.status, code(r)]).toEqual([name, 422, 'REFUSED']);
      expect((await row(id)).version).toBe(3);
    }
    expect(storage.copyFile).not.toHaveBeenCalled();
  });

  it('is refused together with a typed PAN or a photo', async () => {
    const w = await world();
    const win = await claim(w, 'CHOSEN', {}, { outletId: (await outletWithKyc()).outletId });
    expect((await edit(w, win.id, { ...rest, panNumber: PAN })).status).toBe(422);
    expect((await edit(w, win.id, rest, { panPhoto: JPG })).status).toBe(422);
    expect((await edit(w, win.id, { ...rest, useKycPan: 'yes' })).status).toBe(400);
    expect((await row(win.id)).version).toBe(3);
  });

  it('a KYC that changes just before the save is not used, and the copy is removed', async () => {
    const w = await world();
    const { outletId, kycId, fileKey } = await outletWithKyc();
    const win = await claim(w, 'CHOSEN', {}, { outletId });
    const undo = justBefore(() => pg.prisma.kycSubmission.update({ where: { id: kycId }, data: { status: 'REJECTED' } }));
    const r = await edit(w, win.id, rest);
    undo();
    expect([r.status, r.body.details.reasons[0]]).toEqual([422, expect.stringMatching(/KYC changed/)]);
    expect(storage.deleteFile.mock.calls).toEqual([[expect.stringContaining('/pan/')]]);
    expect(stored.has(fileKey)).toBe(true);
    expect(await row(win.id)).toMatchObject({ version: 3, panNumber: null, panImageKey: null });
  });
});

// ── files and unclear saves ─────────────────────────────────────────────────────────────────────────────────────────

describe('stored files', () => {
  it('a file of a save refused under the lock is removed', async () => {
    const w = await world();
    const win = await claim(w, 'SUBMITTED');
    const undo = justBefore(() => pg.prisma.spinWin.update({ where: { id: win.id }, data: { version: 4 } }));
    const r = await edit(w, win.id, {}, { panPhoto: JPG, otherImage: JPG });
    undo();
    expect([r.status, code(r)]).toEqual([409, 'STALE']);
    expect(storage.deleteFile).toHaveBeenCalledTimes(2);
    expect((await row(win.id)).panImageKey).toBe(win.panImageKey);
  });

  it('when storing the second file fails, the first is removed and nothing is saved', async () => {
    const w = await world();
    const win = await claim(w, 'SUBMITTED');
    storage.uploadFile.mockImplementationOnce(async (b, k, contentType) => void stored.set(k, { size: b.length, contentType })).mockRejectedValueOnce(new Error('down'));
    expect((await edit(w, win.id, {}, { panPhoto: JPG, otherImage: JPG })).status).toBe(502);
    expect(storage.deleteFile).toHaveBeenCalledTimes(2); // the stored one, and the failed one in case it arrived after all
    expect((await row(win.id)).version).toBe(3);
  });

  it.each([['was not saved', false], ['was saved', true]])('an unknown outcome keeps the file: the change %s', async (_n, commits) => {
    const w = await world();
    const win = await claim(w, 'SUBMITTED');
    const real = pg.prisma.$transaction.bind(pg.prisma) as (...a: unknown[]) => Promise<unknown>;
    const spy = jest.spyOn(pg.prisma, '$transaction').mockImplementationOnce((async (...a: unknown[]) => {
      if (commits) await real(...a);
      throw new Error(`connection lost near ${NEW_PAN}`);
    }) as never);
    const r = await edit(w, win.id, { panNumber: NEW_PAN }, { panPhoto: JPG });
    spy.mockRestore();
    expect(r.status).toBe(500);
    expect(r.text).not.toContain(NEW_PAN);
    expect(storage.deleteFile).not.toHaveBeenCalled();
    const kept = (await changes(win.id)).filter((c) => c.action === 'CLAIM_FILE_KEPT');
    expect(kept).toHaveLength(commits ? 0 : 1);
    if (!commits) expect(kept[0]).toMatchObject({ replacedFileKeys: [expect.stringContaining('/pan/')], filesDeleteAfter: expect.any(Date) });
  });

  it('a link is recorded first, shows the file, and works for this login and this claim only', async () => {
    const w = await world();
    const win = await claim(w, 'SUBMITTED');
    const other = await claim(w, 'SUBMITTED');
    const fileId = fileIdOf(win.id, win.panImageKey!);
    const { body } = okd(await post(w, win.id, 'file-link', { fileId }));
    expect(await changes(win.id)).toEqual([expect.objectContaining({ action: 'PAN_PHOTO_VIEW', actorUserId: 'admin1', after: { kind: 'PAN', label: 'PAN card photo' } })]);
    const path = body.url.replace('/api', '');
    const token = decodeURIComponent(path.split('token=')[1]);
    expect(JSON.stringify(app.get(JwtService, { strict: false }).decode(token))).not.toContain('spin-private');
    const file = okd(await http().get(path));
    expect(file.headers).toMatchObject({ 'cache-control': 'private, no-store', 'content-type': 'image/jpeg', 'x-content-type-options': 'nosniff', 'content-disposition': 'inline' });

    login = gifsy('a', { sub: 'admin2' });
    expect((await http().get(path)).status).toBe(404);
    login = gifsy('b');
    expect((await http().get(path)).status).toBe(404);
    login = gifsy();
    expect((await http().get(`${path}x`)).status).toBe(404);
    // A file id of another claim, or of a made-up one, opens nothing and records nothing.
    expect((await post(w, other.id, 'file-link', { fileId })).status).toBe(404);
    expect(await changes(other.id)).toEqual([]);
  });

  it('never offers a file outside the wheel folder of this client', async () => {
    const w = await world();
    const win = await claim(w, 'SUBMITTED', { otherImages: [{ key: 'kyc/a/pan.jpg', label: 'x' }, { key: 'spin-private/b/c/pan/w/1.jpg', label: 'y' }] });
    expect(okd(await http().get(url(w, win.id))).body.files).toHaveLength(1);
    expect((await post(w, win.id, 'file-link', { fileId: fileIdOf(win.id, 'kyc/a/pan.jpg') })).status).toBe(404);
  });

  it('stores delivery proofs, PDFs too, for the delivery part', async () => {
    const w = await world();
    const win = await claim(w, 'CHECKED');
    const keys = await app.get(SpinClaimFilesService).withFiles(gifsy(), { campaignId: w.c.id, winId: win.id }, [{ kind: 'proof', photo: { bytes: PDF, mime: 'application/pdf', ext: 'pdf' } }], async (k) => k);
    expect(keys).toEqual([expect.stringMatching(new RegExp(`^spin-private/a/${w.c.id}/proof/${win.id}/.+\\.pdf$`))]);
  });
});

// ── check, send back, cancel ────────────────────────────────────────────────────────────────────────────────────────

describe('check', () => {
  it('marks submitted details as checked, once', async () => {
    const w = await world();
    const win = await claim(w, 'SUBMITTED');
    const { body } = okd(await post(w, win.id, 'check', { version: 3 }));
    expect(body).toMatchObject({ claim: { claimStatus: 'CHECKED', version: 4, checkedByName: 'Gita Admin' }, warnings: [] });
    expect(await changes(win.id)).toEqual([expect.objectContaining({ action: 'CLAIM_CHECK', actorUserId: 'admin1' })]);
    expect(code(await post(w, win.id, 'check', { version: 3 }))).toBe('STALE');
    expect(code(await post(w, win.id, 'check', { version: 4 }))).toBe('REFUSED');
  });

  it.each<Status>(['WON', 'CHOSEN', 'SENT_BACK', 'CHECKED', 'FORFEITED', 'CANCELLED'])('refuses %s', async (status) => {
    const w = await world();
    const win = await claim(w, status);
    expect(code(await post(w, win.id, 'check', { version: 3 }))).toBe('REFUSED');
  });
});

describe('send back', () => {
  it('saves the reason, tells the outlet, and never sends a PAN typed in it', async () => {
    const w = await world();
    const win = await claim(w, 'SUBMITTED');
    const { body } = okd(await post(w, win.id, 'send-back', { version: 3, reason: `Card says ${PAN}` }));
    expect(body.claim).toMatchObject({ claimStatus: 'SENT_BACK', version: 4, sentBackReason: `Card says ${PAN}`, lastMessage: { kind: 'SENT_BACK', status: 'SENT' } });
    expect(body.claim.messages).toHaveLength(1);
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0][0].templateName).toBe('tpl-back');
    expect(JSON.stringify(send.mock.calls)).not.toContain(PAN);
  });

  it('a provider failure does not undo it and is shown on the claim', async () => {
    const w = await world();
    const win = await claim(w, 'SUBMITTED');
    send.mockRejectedValueOnce(new Error('down'));
    expect(okd(await post(w, win.id, 'send-back', { version: 3, reason: 'x' })).body.claim).toMatchObject({ claimStatus: 'SENT_BACK', lastMessage: { status: 'FAILED' } });
  });

  it('without the template the message waits, and the answer, the claim page and the queue say why', async () => {
    const w = await world();
    await pg.prisma.spinCampaign.update({ where: { id: w.c.id }, data: { templates: {} } });
    const win = await claim(w, 'SUBMITTED');
    const { body } = okd(await post(w, win.id, 'send-back', { version: 3, reason: 'x' }));
    const waits = { kind: 'SENT_BACK', status: 'QUEUED', tried: false, waitingFor: 'TEMPLATE', waitingReason: expect.stringContaining('"sent back" template is not set') };
    expect(body.claim).toMatchObject({ claimStatus: 'SENT_BACK', lastMessage: waits, messages: [waits] });
    expect(body.warnings).toEqual([expect.stringMatching(/has not got the message yet.*"sent back" template is not set/)]);
    expect(okd(await http().get(`${url(w)}?view=ALL`)).body.items[0].lastMessage).toMatchObject(waits);
    expect(send).not.toHaveBeenCalled();
  });

  it('with a blocked mobile it is saved without a message, and says so', async () => {
    const w = await world();
    const outlet = await pg.prisma.outlet.create({ data: { clientId: 'a', outletTypeId: 'ot', outletCode: `O${++n}`, name: 'Gone', city: 'Pune', state: 'MH', deletedAt: new Date() } });
    const win = await claim(w, 'SUBMITTED', {}, { outletId: outlet.id });
    const { body } = okd(await post(w, win.id, 'send-back', { version: 3, reason: 'x' }));
    expect(body.claim).toMatchObject({ claimStatus: 'SENT_BACK', mobile: '', mobileProblem: expect.stringContaining('removed'), lastMessage: null });
    expect(body.warnings).toEqual([expect.stringContaining('no message could be sent')]);
    expect(await pg.prisma.spinMessage.count({ where: { winId: win.id } })).toBe(0);
  });

  it('is refused without a reason, after the stop, after a parcel left, and in every other state', async () => {
    const w = await world();
    const win = await claim(w, 'SUBMITTED');
    expect(code(await post(w, win.id, 'send-back', { version: 3, reason: ' ' }))).toBe('REFUSED');
    const sent = await claim(w, 'SUBMITTED', { fulfilmentStatus: 'DISPATCHED' });
    expect(code(await post(w, sent.id, 'send-back', { version: 3, reason: 'x' }))).toBe('REFUSED');
    for (const status of ['WON', 'CHOSEN', 'SENT_BACK', 'CHECKED', 'FORFEITED', 'CANCELLED'] as const) {
      expect([status, code(await post(w, (await claim(w, status)).id, 'send-back', { version: 3, reason: 'x' }))]).toEqual([status, 'REFUSED']);
    }
    await pg.prisma.spinCampaign.update({ where: { id: w.c.id }, data: { endAt: fromNow(-1000) } });
    const stopped = await post(w, win.id, 'send-back', { version: 3, reason: 'x' });
    expect(stopped.body.details.reasons[0]).toMatch(/has stopped/);
    expect(send).not.toHaveBeenCalled();
  });
});

describe('cancel', () => {
  it('asks first, then gives the unit back; the winner count stays', async () => {
    const w = await world();
    const win = await claim(w, 'CHECKED');
    const ask = await post(w, win.id, 'cancel', { version: 3, reason: 'Fraud' });
    expect([ask.status, ask.body.details]).toEqual([409, { code: 'NEEDS_CONFIRMATION', confirm: 'confirm' }]);
    expect([await reserved(w), (await row(win.id)).version]).toEqual([20, 3]);
    const { body } = okd(await post(w, win.id, 'cancel', { version: 3, reason: 'Fraud', confirm: true }));
    expect(body.claim).toMatchObject({ claimStatus: 'CANCELLED', cancelReason: 'Fraud', version: 4 });
    expect(await reserved(w)).toBe(19);
    expect((await pg.prisma.spinRule.findUniqueOrThrow({ where: { id: w.ruleId } })).winners).toBe(5);
  });

  it.each<[string, Status, 'NOT_SENT' | 'DISPATCHED' | 'DELIVERED' | 'FAILED', object | null, boolean]>([
    ['chosen', 'CHOSEN', 'NOT_SENT', null, true],
    ['sent back', 'SENT_BACK', 'NOT_SENT', null, true],
    ['parcel came back', 'CHECKED', 'FAILED', failed('RETURNED'), true],
    ['parcel lost', 'CHECKED', 'FAILED', failed('LOST'), false],
    ['parcel not decided', 'CHECKED', 'FAILED', failed(null), false],
    ['on its way', 'CHECKED', 'DISPATCHED', {}, false],
    ['delivered', 'CHECKED', 'DELIVERED', { outcome: 'DELIVERED', outcomeAt: new Date() }, false],
    ['nothing chosen', 'WON', 'NOT_SENT', null, false],
    ['forfeited', 'FORFEITED', 'NOT_SENT', null, false],
    ['already cancelled', 'CANCELLED', 'NOT_SENT', null, false],
  ])('%s', async (_name, status, fulfilmentStatus, out, allowed) => {
    const w = await world();
    const win = await claim(w, status, { fulfilmentStatus });
    if (out) await parcel(w, win.id, out);
    const r = await post(w, win.id, 'cancel', { version: 3, reason: 'x', confirm: true });
    expect([r.status, await reserved(w)]).toEqual(allowed ? [200, 19] : [422, 20]);
  });

  it('works for a retired gift, and needs a reason', async () => {
    const w = await world();
    const win = await claim(w, 'CHOSEN');
    await pg.prisma.spinPrize.update({ where: { id: w.prizeId }, data: { retiredAt: new Date() } });
    expect(code(await post(w, win.id, 'cancel', { version: 3, reason: '', confirm: true }))).toBe('REFUSED');
    okd(await post(w, win.id, 'cancel', { version: 3, reason: 'x', confirm: true }));
    expect(await reserved(w)).toBe(19);
  });
});

// ── two people at once ──────────────────────────────────────────────────────────────────────────────────────────────

describe('at the same time', () => {
  const both = async (a: PromiseLike<request.Response>, b: PromiseLike<request.Response>) => (await Promise.all([a, b])).map((r) => r.status).sort();

  it('two edits: one is saved, the other must reload', async () => {
    const w = await world();
    const win = await claim(w, 'SUBMITTED');
    expect(await both(edit(w, win.id, { address: 'A' }), edit(w, win.id, { address: 'B' }))).toEqual([200, 409]);
    expect((await row(win.id)).version).toBe(4);
    expect(await changes(win.id)).toHaveLength(1);
  });

  it('check and edit: never a checked claim with details nobody saw', async () => {
    const w = await world();
    const win = await claim(w, 'SUBMITTED');
    const undo = justBefore(() => pg.prisma.spinWin.update({ where: { id: win.id }, data: { panNumber: NEW_PAN, version: { increment: 1 } } }));
    const r = await post(w, win.id, 'check', { version: 3 });
    undo();
    expect(code(r)).toBe('STALE');
    expect((await row(win.id)).claimStatus).toBe('SUBMITTED');
    const other = await claim(w, 'SUBMITTED');
    expect(await both(post(w, other.id, 'check', { version: 3 }), edit(w, other.id, { panNumber: NEW_PAN }))).toEqual([200, 409]);
  });

  it('cancel twice gives one unit back', async () => {
    const w = await world();
    const win = await claim(w, 'CHECKED');
    const go = () => post(w, win.id, 'cancel', { version: 3, reason: 'x', confirm: true });
    expect(await both(go(), go())).toEqual([200, 409]);
    expect(await reserved(w)).toBe(19);
  });

  it("the outlet's correction and Gifsy's edit: the later save is refused, whoever it is", async () => {
    const play = app.get(SpinPlayService, { strict: false });
    const w = await world();
    const correct = async (win: { entryId: string }) => {
      const { mobile } = await pg.prisma.spinEntry.findUniqueOrThrow({ where: { id: win.entryId } });
      const id = `sess${++n}`;
      const session = await pg.prisma.spinSession.create({ data: { id, ...w.scope, mobile, otpCodeId: id, tokenHash: sha256(id), expiresAt: fromNow(HOUR) } });
      const actor: SpinActor = { door: 'LINK', ...w.scope, mobile, sessionId: session.id };
      return play.submitClaim(actor, win.entryId, { version: '3', name: 'Outlet', address: 'Outlet Rd' } as never);
    };
    const first = await claim(w, 'SENT_BACK');
    const undo = justBefore(() => correct(first));
    const late = await edit(w, first.id, { address: 'Gifsy Rd' }, { panPhoto: JPG });
    undo();
    expect(code(late)).toBe('STALE');
    expect(await row(first.id)).toMatchObject({ address: 'Outlet Rd', claimStatus: 'SUBMITTED', panImageKey: first.panImageKey });

    const second = await claim(w, 'SENT_BACK');
    okd(await edit(w, second.id, { address: 'Gifsy Rd' }));
    await expect(correct(second)).rejects.toMatchObject({ status: 409 });
    expect(await row(second.id)).toMatchObject({ address: 'Gifsy Rd', claimStatus: 'SUBMITTED', detailsSource: 'GIFSY' });
  });
});
