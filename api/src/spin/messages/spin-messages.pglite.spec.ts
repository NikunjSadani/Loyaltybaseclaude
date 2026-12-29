/**
 * Wheel messages and history over HTTP: real modules, guards, validation and Prisma client on an in-memory Postgres built by
 * the real migration. Only the login step, storage and MSG91 are stand-ins. PGlite is ONE connection: two clicks "at once"
 * run one after the other here, as the claim's row lock makes them do on a real server.
 */
import { ExecutionContext, INestApplication, Logger, ValidationPipe } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { Reflector } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import type { Prisma, SpinMessageStatus } from '@prisma/client';
import request from 'supertest';
import { AllExceptionsFilter } from '../../common/filters/all-exceptions.filter';
import { RolesGuard } from '../../common/guards/roles.guard';
import type { PglitePrisma } from '../../common/testing/pglite-prisma-testkit-spec';
import { Msg91Service } from '../../notifications/msg91.service';
import { NotificationsService } from '../../notifications/notifications.service';
import { PrismaService } from '../../prisma/prisma.service';
import { StorageService } from '../../storage/storage.service';
import { fileIdOf } from '../claims/claim-files';
import { SpinListModule } from '../list/spin-list.module';
import { SpinListService } from '../list/spin-list.service';
import { sha256 } from '../play/play-rules';
import { SpinMessengerService, type SpinOutletMessageKind } from '../play/spin-messenger.service';
import { SpinSetupModule } from '../setup/spin-setup.module';
import { SpinSetupService } from '../setup/spin-setup.service';
import { fromNow, gifsy, HOUR, startSpinDb } from '../setup/spin-setup-testkit-spec';
import { claimMessages } from './message-row';
import { SpinMessagesModule } from './spin-messages.module';

jest.setTimeout(120_000);

type Login = { sub: string; role: string; clientId: string; assumed?: boolean };
const GIFSY: Login = { sub: 'admin1', role: 'GIFSY_ADMIN', clientId: 'a', assumed: true };
const PAN = 'ABCDE1234F';

let pg: PglitePrisma;
let app: INestApplication;
let messenger: SpinMessengerService;
let login: Login = GIFSY;
let seq = 0;

const msg91 = { isWhatsappConfigured: jest.fn(() => true) };
const send = jest.fn(async (_p: { clientId: string; eventKey: string; phone: string; templateName: string; bodyValues: string[] }) => ({ receiptId: null as string | null, requestId: 'wa-1', error: null as string | null }));

const get = (path: string, who = GIFSY) => {
  login = who;
  return request(app.getHttpServer()).get(`/spin/${path}`);
};
const resend = (campaignId: string, id: string, body: object = {}, who = GIFSY) => {
  login = who;
  return request(app.getHttpServer()).post(`/spin/messages/campaigns/${campaignId}/${id}/resend`).send(body);
};

beforeAll(async () => {
  Logger.overrideLogger(false);
  pg = await startSpinDb();
  const client = (id: string, spinWheel: boolean) => ({ id, internalName: id, status: 'ACTIVE' as const, onboardedAt: fromNow(-HOUR), branding: {}, features: { spinWheel }, approvalHierarchy: {}, notifications: {}, invoicing: {}, wallet: {} });
  await pg.prisma.client.createMany({ data: [client('a', true), client('b', true), client('off', false), client('gifsy', false)] });
  await pg.prisma.user.create({ data: { id: 'admin1', clientId: 'gifsy', phone: '9000000001', name: 'Gita', role: 'GIFSY_ADMIN', status: 'ACTIVE' } });
  const mod = await Test.createTestingModule({
    imports: [
      ConfigModule.forRoot({ isGlobal: true, ignoreEnvFile: true }),
      {
        module: class Globals {},
        global: true,
        providers: [
          { provide: PrismaService, useValue: pg.prisma },
          { provide: StorageService, useValue: {} },
          { provide: Msg91Service, useValue: msg91 },
          { provide: NotificationsService, useValue: { sendTrackedWhatsappTemplate: send } },
        ],
        exports: [PrismaService, StorageService, Msg91Service, NotificationsService],
      },
      SpinMessagesModule,
      SpinSetupModule,
      SpinListModule,
    ],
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
  messenger = app.get(SpinMessengerService, { strict: false });
}, 240_000);

afterAll(async () => {
  await app?.close();
  await pg?.close();
}, 60_000);

beforeEach(() => {
  jest.clearAllMocks();
  msg91.isWhatsappConfigured.mockReturnValue(true);
});

// ── building blocks ─────────────────────────────────────────────────────────────────────────────────────────────────

async function world(o: { clientId?: string; campaign?: Partial<Prisma.SpinCampaignUncheckedCreateInput> } = {}) {
  const n = ++seq;
  const clientId = o.clientId ?? 'a';
  const c = await pg.prisma.spinCampaign.create({
    data: { clientId, code: `camp-${n}`, name: `Campaign ${n}`, status: 'LIVE', startAt: fromNow(-HOUR), endAt: fromNow(HOUR), createdById: 'u', templates: { claimSubmitted: 'tpl-claim', sentBack: 'tpl-back', dispatched: 'tpl-sent' }, ...o.campaign },
  });
  const scope = { clientId, campaignId: c.id };
  const tier = await pg.prisma.spinTier.create({ data: { ...scope, name: 'Gold', nameKey: 'GOLD' } });
  const rule = await pg.prisma.spinRule.create({ data: { ...scope, tierId: tier.id, zoneName: 'North', zoneKey: 'NORTH', winChanceBp: 500, cap: 5 } });
  const prize = await pg.prisma.spinPrize.create({ data: { ...scope, tierId: tier.id, name: 'Mixer', valuePaise: 250_000n, stock: 5 } });
  return { c, scope, tier, rule, prize };
}
type World = Awaited<ReturnType<typeof world>>;

async function claim(w: World, extra: Partial<Prisma.SpinWinUncheckedCreateInput> = {}) {
  const n = ++seq;
  const mobile = `98${String(10_000_000 + n)}`;
  const entry = await pg.prisma.spinEntry.create({ data: { ...w.scope, outletKey: `ID:S${n}`, outletCode: `S${n}`, name: `Shop ${n}`, mobile, tierId: w.tier.id, zoneName: 'North', zoneKey: 'NORTH', spinsTotal: 1, spinsUsed: 1, createdById: 'u' } });
  const play = await pg.prisma.spinPlay.create({ data: { ...w.scope, entryId: entry.id, seq: 1, requestKey: 'k', result: 'WIN', chanceBp: 500, door: 'LINK' } });
  const win = await pg.prisma.spinWin.create({
    data: {
      ...w.scope, entryId: entry.id, playId: play.id, tierId: w.tier.id, tierName: 'Gold', ruleId: w.rule.id, zoneKey: 'NORTH', zoneName: 'North',
      prizeId: w.prize.id, prizeName: 'Mixer', prizeValuePaise: 250_000n, chosenAt: fromNow(-1000), claimantName: 'Asha', address: '1 Main Rd', panNumber: PAN, panImageKey: 'spin-private/a/pan/1.jpg',
      submittedAt: fromNow(-1000), claimStatus: 'SUBMITTED', ...extra,
    },
  });
  const queue = (kind: SpinOutletMessageKind, o: { eventId?: string | number; dispatchId?: string } = {}) =>
    messenger.queue(pg.prisma, { kind, ...w.scope, entryId: entry.id, winId: win.id, eventId: o.eventId ?? 1, mobile, dispatchId: o.dispatchId });
  return { entry, win, mobile, queue };
}
type Claim = Awaited<ReturnType<typeof claim>>;

const sentBack = (w: World, reason = 'The photo is not clear') => claim(w, { claimStatus: 'SENT_BACK', sentBackAt: fromNow(-1000), sentBackById: 'admin1', sentBackReason: reason });
async function parcel(w: World, x: Claim, extra: Partial<Prisma.SpinDispatchUncheckedCreateInput> = {}) {
  await pg.prisma.spinWin.update({ where: { id: x.win.id }, data: { claimStatus: 'CHECKED', checkedAt: new Date(), checkedById: 'admin1', fulfilmentStatus: 'DISPATCHED' } });
  return pg.prisma.spinDispatch.create({
    data: { ...w.scope, winId: x.win.id, attemptNo: 1, prizeId: w.prize.id, courier: 'BlueDart', trackingNumber: 'T 1', dispatchedAt: fromNow(-1000), dispatchedById: 'admin1', recipientName: 'Asha', recipientMobile: x.mobile, recipientAddress: '1 Main Rd', ...extra },
  });
}
const row = (id: string) => pg.prisma.spinMessage.findUniqueOrThrow({ where: { id } });
const values = () => send.mock.calls.map(([p]) => p.bodyValues);

// ── the messenger ───────────────────────────────────────────────────────────────────────────────────────────────────

describe('messages about a claim sent back and a gift sent', () => {
  it('sent back: outlet, gift, campaign, then the reason on one line', async () => {
    const w = await world();
    const x = await sentBack(w, 'Photo  not\nclear');
    const id = await x.queue('SENT_BACK');
    await messenger.deliver(id);
    expect(send).toHaveBeenCalledWith({ clientId: 'a', eventKey: 'spin.sentBack', phone: x.mobile, templateName: 'tpl-back', bodyValues: [x.entry.name, 'Mixer', w.c.name, 'Photo not clear'] });
    expect(await row(id)).toMatchObject({ status: 'SENT', attempts: 1, templateRef: 'tpl-back', error: null });
  });

  it.each([`PAN ${PAN} is wrong`, 'PAN abcde1234f is wrong', 'PAN ABCDE 1234 F is wrong'])('hides a PAN in the reason: %s', async (reason) => {
    const x = await sentBack(await world(), reason);
    await messenger.deliver(await x.queue('SENT_BACK'));
    expect(values()[0][3]).toBe('PAN [PAN hidden] is wrong');
  });

  it('dispatched: outlet, gift, campaign, courier, tracking number; "-" when there is none', async () => {
    const w = await world();
    const x = await claim(w);
    const p = await parcel(w, x);
    await messenger.deliver(await x.queue('DISPATCHED', { eventId: p.id, dispatchId: p.id }));
    const y = await claim(w);
    const q = await parcel(w, y, { trackingNumber: null });
    await messenger.deliver(await y.queue('DISPATCHED', { eventId: q.id, dispatchId: q.id }));
    expect(send.mock.calls[0][0]).toMatchObject({ eventKey: 'spin.dispatched', templateName: 'tpl-sent' });
    expect(values()).toEqual([[x.entry.name, 'Mixer', w.c.name, 'BlueDart', 'T 1'], [y.entry.name, 'Mixer', w.c.name, 'BlueDart', '-']]);
  });

  const NOT_SENT: [string, SpinMessageStatus, RegExp, (w: World) => Promise<string>][] = [
    ['the claim was corrected meanwhile', 'FAILED', /no longer waiting for a correction/, async (w) => (await claim(w)).queue('SENT_BACK')],
    ['the campaign stopped meanwhile', 'FAILED', /campaign has stopped/, async (w) => {
      const x = await sentBack(w);
      await pg.prisma.spinCampaign.update({ where: { id: w.c.id }, data: { endAt: fromNow(-1000) } });
      return x.queue('SENT_BACK');
    }],
    ['the parcel arrived meanwhile', 'FAILED', /no longer on its way/, async (w) => {
      const x = await claim(w);
      const p = await parcel(w, x, { outcome: 'DELIVERED', outcomeAt: new Date(), outcomeById: 'admin1' });
      return x.queue('DISPATCHED', { dispatchId: p.id });
    }],
    ['the parcel belongs to another claim', 'FAILED', /parcel was not found/, async (w) => {
      const p = await parcel(w, await claim(w));
      return (await claim(w)).queue('DISPATCHED', { dispatchId: p.id });
    }],
    ['the "sent back" template is not set', 'NOT_CONFIGURED', /"sent back" template is not set/, async (w) => {
      await pg.prisma.spinCampaign.update({ where: { id: w.c.id }, data: { templates: { sentBack: ' ' } } });
      return (await sentBack(w)).queue('SENT_BACK');
    }],
    ['the "dispatched" template is not set', 'NOT_CONFIGURED', /"dispatched" template is not set/, async (w) => {
      await pg.prisma.spinCampaign.update({ where: { id: w.c.id }, data: { templates: {} } });
      const x = await claim(w);
      return x.queue('DISPATCHED', { dispatchId: (await parcel(w, x)).id });
    }],
    ['MSG91 is not configured', 'NOT_CONFIGURED', /MSG91 is not configured/, async (w) => {
      msg91.isWhatsappConfigured.mockReturnValue(false);
      return (await sentBack(w)).queue('SENT_BACK');
    }],
    ['the mobile changed meanwhile', 'INVALID_RECIPIENT', /missing or has changed/, async (w) => {
      const x = await sentBack(w);
      const id = await x.queue('SENT_BACK');
      await pg.prisma.spinEntry.update({ where: { id: x.entry.id }, data: { mobile: '9700000001' } });
      return id;
    }],
  ];
  it.each(NOT_SENT)('not sent when %s', async (_name, status, error, arrange) => {
    const id = await arrange(await world());
    await messenger.deliver(id);
    expect(send).not.toHaveBeenCalled();
    expect(await row(id)).toMatchObject({ status, error: expect.stringMatching(error), sentAt: null });
  });

  it('waiting rows of both kinds are sent later, once', async () => {
    const w = await world();
    const x = await sentBack(w);
    const y = await claim(w);
    const ids = [await x.queue('SENT_BACK'), await y.queue('DISPATCHED', { dispatchId: (await parcel(w, y)).id })];
    await messenger.drain(50);
    expect(send).not.toHaveBeenCalled(); // fresh: its own sender has it
    await pg.prisma.spinMessage.updateMany({ where: { id: { in: ids } }, data: { createdAt: fromNow(-5 * 60_000) } });
    await Promise.all([messenger.drain(50), messenger.drain(50)]);
    expect(send).toHaveBeenCalledTimes(2);
    for (const id of ids) expect((await row(id)).status).toBe('SENT');
  });
});

// ── list ────────────────────────────────────────────────────────────────────────────────────────────────────────────

const FIELDS = ['canResend', 'cannotResendReason', 'createdAt', 'deliveryStatus', 'entryId', 'error', 'id', 'kind', 'outletName', 'phoneMasked', 'sentAgain', 'sentAt', 'status', 'winId'];

describe('message list', () => {
  it('exactly the agreed fields, newest first, with counts, filters and pages', async () => {
    const w = await world();
    const x = await sentBack(w);
    const y = await claim(w);
    const first = await x.queue('SENT_BACK');
    await messenger.deliver(first);
    await y.queue('CLAIM_SUBMITTED');
    await pg.prisma.spinMessage.create({ data: { ...w.scope, kind: 'OTP', channel: 'SMS', phoneMasked: '••••••0000', phoneHash: sha256('x'), status: 'FAILED', error: 'No answer' } });
    const path = `messages/campaigns/${w.c.id}`;

    const all = (await get(path)).body;
    expect(all).toMatchObject({ page: 1, pageSize: 50, total: 3, counts: { QUEUED: 1, SENT: 1, FAILED: 1, NOT_CONFIGURED: 0, INVALID_RECIPIENT: 0 } });
    expect(all.items.map((m: { kind: string }) => m.kind)).toEqual(['OTP', 'CLAIM_SUBMITTED', 'SENT_BACK']);
    for (const m of all.items) expect(Object.keys(m).sort()).toEqual(FIELDS);
    expect(all.items[0]).toMatchObject({ outletName: null, entryId: null, canResend: false, cannotResendReason: expect.stringContaining('OTP'), error: 'No answer' });
    expect(all.items[2]).toMatchObject({ id: first, outletName: x.entry.name, entryId: x.entry.id, winId: x.win.id, phoneMasked: `••••••${x.mobile.slice(-4)}`, sentAgain: false, canResend: true, cannotResendReason: null, deliveryStatus: null });
    expect(JSON.stringify(all)).not.toContain(x.mobile);
    expect(JSON.stringify(all)).not.toContain(sha256(x.mobile));

    const failed = (await get(`${path}?status=FAILED`)).body;
    expect(failed).toMatchObject({ total: 1, counts: { QUEUED: 1, SENT: 1, FAILED: 1 } }); // the counts stay, so the tabs do
    expect((await get(`${path}?kind=SENT_BACK`)).body).toMatchObject({ total: 1, counts: { QUEUED: 0, SENT: 1, FAILED: 0 } });
    expect((await get(`${path}?winId=${y.win.id}`)).body.total).toBe(1);
    const pages = await Promise.all([1, 2, 3].map(async (n) => (await get(`${path}?page=${n}&pageSize=2`)).body));
    expect(pages.map((p) => p.items.length)).toEqual([2, 1, 0]);
    expect(pages.flatMap((p) => p.items.map((m: { id: string }) => m.id))).toEqual(all.items.map((m: { id: string }) => m.id));
    for (const bad of ['status=GONE', 'kind=X', 'page=0', 'pageSize=101', 'other=1']) expect((await get(`${path}?${bad}`)).status).toBe(400);

    // The claim page shows the same rows, oldest first.
    expect(JSON.parse(JSON.stringify(await claimMessages(pg.prisma as unknown as PrismaService, 'a', x.win.id)))).toEqual([all.items[2]]);
    expect(await claimMessages(pg.prisma as unknown as PrismaService, 'b', x.win.id)).toEqual([]);
  });

  it('the delivery status comes from the receipt of this client', async () => {
    const w = await world();
    const x = await sentBack(w);
    const id = await x.queue('SENT_BACK');
    const receipt = (rid: string, clientId: string) => pg.prisma.messageDeliveryReceipt.create({ data: { id: rid, clientId, channel: 'WHATSAPP', crqid: rid, status: 'FAILED', failureReason: `Number ${x.mobile} is not on WhatsApp` } });
    await receipt('r-a', 'a');
    await receipt('r-b', 'b');
    send.mockResolvedValueOnce({ receiptId: 'r-a', requestId: 'wa', error: null });
    await messenger.deliver(id);
    const shown = async () => (await get(`messages/campaigns/${w.c.id}`)).body.items[0];
    expect(await shown()).toMatchObject({ status: 'SENT', deliveryStatus: 'FAILED', error: 'It did not reach the phone: Number [hidden] is not on WhatsApp' });
    await pg.prisma.messageDeliveryReceipt.update({ where: { id: 'r-a' }, data: { status: 'READ' } });
    expect(await shown()).toMatchObject({ deliveryStatus: 'READ', error: null });
    await pg.prisma.spinMessage.update({ where: { id }, data: { receiptId: 'r-b' } });
    expect(await shown()).toMatchObject({ deliveryStatus: null, error: null });
  });
});

// ── send again ──────────────────────────────────────────────────────────────────────────────────────────────────────

describe('sending again', () => {
  it('makes a new message for the same event, to the present mobile, and records it', async () => {
    const w = await world();
    const x = await sentBack(w);
    const first = await x.queue('SENT_BACK', { eventId: 4 });
    await messenger.deliver(first);
    await pg.prisma.spinEntry.update({ where: { id: x.entry.id }, data: { mobile: '9700000002' } });
    send.mockClear();

    const r = await resend(w.c.id, first);
    expect(r.status).toBe(200);
    expect(Object.keys(r.body).sort()).toEqual(FIELDS);
    expect(r.body).toMatchObject({ kind: 'SENT_BACK', status: 'SENT', phoneMasked: '••••••0002', sentAgain: false, canResend: true });
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0][0].phone).toBe('9700000002');
    expect(await row(r.body.id)).toMatchObject({ dedupeKey: `SENT_BACK:${x.win.id}:4:again:1`, triggeredByUserId: 'admin1' });

    const [again, original] = (await get(`messages/campaigns/${w.c.id}`)).body.items;
    expect(again.id).toBe(r.body.id);
    expect(original).toMatchObject({ id: first, sentAgain: true, canResend: false, cannotResendReason: expect.stringContaining('already sent again') });

    const more = await resend(w.c.id, r.body.id);
    expect((await row(more.body.id)).dedupeKey).toBe(`SENT_BACK:${x.win.id}:4:again:2`);

    const history = (await get(`history/campaigns/${w.c.id}?group=MESSAGE`)).body;
    expect(history.total).toBe(2);
    expect(history.items[0]).toMatchObject({
      actionText: 'Message sent again', group: 'MESSAGE', winId: x.win.id, entryId: x.entry.id, byName: 'Gita', byRole: 'GIFSY_ADMIN',
      changes: [{ field: 'Message', before: null, after: 'Details sent back' }, { field: 'Sent to', before: null, after: '••••••0002' }],
    });
  });

  it('two clicks at once send once', async () => {
    const w = await world();
    const x = await sentBack(w);
    const id = await x.queue('SENT_BACK');
    await messenger.deliver(id);
    send.mockClear();
    const answers = await Promise.all([resend(w.c.id, id), resend(w.c.id, id), resend(w.c.id, id)]);
    expect(answers.map((r) => r.status).sort()).toEqual([200, 422, 422]);
    expect(send).toHaveBeenCalledTimes(1);
    expect(await pg.prisma.spinMessage.count({ where: { winId: x.win.id } })).toBe(2);
    expect(await pg.prisma.spinChange.count({ where: { winId: x.win.id } })).toBe(1);
  });

  it('a send without an answer asks first, because the outlet may have it', async () => {
    const w = await world();
    const x = await sentBack(w);
    const id = await x.queue('SENT_BACK');
    await pg.prisma.spinMessage.update({ where: { id }, data: { attemptedAt: fromNow(-10_000) } });
    expect((await resend(w.c.id, id, { confirm: true })).body.error).toContain('being sent right now');
    await pg.prisma.spinMessage.update({ where: { id }, data: { attemptedAt: fromNow(-5 * 60_000) } });
    const asked = await resend(w.c.id, id);
    expect([asked.status, asked.body.details]).toEqual([409, { code: 'NEEDS_CONFIRMATION', confirm: 'confirm' }]);
    for (const confirm of [false, 'true', null]) expect((await resend(w.c.id, id, { confirm })).status).toBe(400);
    expect(send).not.toHaveBeenCalled();
    expect((await resend(w.c.id, id, { confirm: true })).body.status).toBe('SENT');
    expect(send).toHaveBeenCalledTimes(1);
  });

  const REFUSED: [string, RegExp, (w: World) => Promise<string>][] = [
    ['it is still waiting', /still waiting/, async (w) => (await sentBack(w)).queue('SENT_BACK')],
    ['the claim was corrected', /no longer waiting for a correction/, async (w) => tried((await claim(w)).queue('SENT_BACK'))],
    ['the campaign stopped', /campaign has stopped/, async (w) => {
      const id = await tried((await sentBack(w)).queue('SENT_BACK'));
      await pg.prisma.spinCampaign.update({ where: { id: w.c.id }, data: { endAt: fromNow(-1000) } });
      return id;
    }],
    ['the claim is no longer submitted', /no longer submitted/, async (w) => tried((await sentBack(w)).queue('CLAIM_SUBMITTED'))],
    ['the parcel arrived', /no longer on its way/, async (w) => {
      const x = await claim(w);
      const p = await parcel(w, x, { outcome: 'DELIVERED', outcomeAt: new Date(), outcomeById: 'admin1' });
      return tried(x.queue('DISPATCHED', { dispatchId: p.id }));
    }],
    ['the claim was sent back once more', /newer message of this kind/, async (w) => {
      const x = await sentBack(w);
      const id = await tried(x.queue('SENT_BACK', { eventId: 1 }));
      await pg.prisma.spinMessage.update({ where: { id }, data: { createdAt: fromNow(-HOUR) } });
      await tried(x.queue('SENT_BACK', { eventId: 3 }));
      return id;
    }],
    ['the mobile cannot be used', /not a valid mobile/, async (w) => {
      const x = await sentBack(w);
      const id = await tried(x.queue('SENT_BACK'));
      // The database refuses a bad uploaded mobile, so it comes from a registered outlet.
      await pg.prisma.outletType.upsert({ where: { id: 'ot' }, update: {}, create: { id: 'ot', code: 'R', name: 'Retail' } });
      await pg.prisma.outlet.create({ data: { id: `o-${x.entry.id}`, clientId: 'a', outletTypeId: 'ot', outletCode: x.entry.outletCode!, name: 'Shop', phone: '12345', city: 'Pune', state: 'MH' } });
      await pg.prisma.spinEntry.update({ where: { id: x.entry.id }, data: { outletId: `o-${x.entry.id}` } });
      return id;
    }],
    ['it is an OTP', /OTP is sent only when/, async (w) => (await pg.prisma.spinMessage.create({ data: { ...w.scope, kind: 'OTP', channel: 'SMS', phoneMasked: 'x', phoneHash: 'x', status: 'FAILED', error: 'x' } })).id],
  ];
  async function tried(queued: Promise<string>): Promise<string> {
    const id = await queued;
    await pg.prisma.spinMessage.update({ where: { id }, data: { status: 'FAILED', attemptedAt: fromNow(-5 * 60_000), attempts: 1, error: 'No answer' } });
    return id;
  }
  it.each(REFUSED)('refused when %s, and the list says why beforehand', async (_name, why, arrange) => {
    const w = await world();
    const id = await arrange(w);
    const before = await pg.prisma.spinMessage.count();
    const r = await resend(w.c.id, id, { confirm: true });
    expect([r.status, r.body.details?.code]).toEqual([422, 'REFUSED']);
    expect(r.body.details.reasons).toEqual([expect.stringMatching(why)]);
    const listed = (await get(`messages/campaigns/${w.c.id}`)).body.items.find((m: { id: string }) => m.id === id);
    expect(listed).toMatchObject({ canResend: false, cannotResendReason: r.body.details.reasons[0] });
    expect(await pg.prisma.spinMessage.count()).toBe(before);
    expect(send).not.toHaveBeenCalled();
  });

  it('a failed resend is saved with its reason and can be tried again', async () => {
    const w = await world();
    const x = await sentBack(w);
    const id = await x.queue('SENT_BACK');
    await messenger.deliver(id);
    send.mockResolvedValueOnce({ receiptId: null, requestId: '', error: `Template refused for ${x.mobile}` });
    const r = await resend(w.c.id, id);
    expect(r.body).toMatchObject({ status: 'FAILED', error: 'Template refused for [hidden]', canResend: true });
    expect((await resend(w.c.id, r.body.id)).body.status).toBe('SENT');
  });
});

// ── history ─────────────────────────────────────────────────────────────────────────────────────────────────────────

describe('history', () => {
  type Item = { action: string; actionText: string; group: string; subject: string | null; byName: string | null; byRole: string | null; entryId: string | null; winId: string | null; fileIds: string[]; changes: { field: string; before: unknown; after: unknown }[] };
  const history = async (id: string, q = '') => {
    const r = await get(`history/campaigns/${id}${q}`);
    expect(r.status).toBe(200);
    return r.body as { items: Item[]; total: number; page: number; pageSize: number };
  };

  it('reads what setup and the outlet list really write', async () => {
    const setup = app.get(SpinSetupService, { strict: false });
    const list = app.get(SpinListService, { strict: false });
    const me = gifsy();
    const { campaign: c } = await setup.createCampaign(me, { name: 'Diwali', code: 'diwali', startAt: null, endAt: null }, true);
    const version = async () => (await pg.prisma.spinCampaign.findUniqueOrThrow({ where: { id: c.id } })).version;
    await setup.updateCampaign(me, c.id, { version: await version(), name: 'Diwali 2', endAt: fromNow(HOUR).toISOString(), colours: { main: '#aabbcc' }, templates: { otp: 'tpl' }, terms: 'Rules' }, true);
    await setup.createTier(me, c.id, { name: 'Gold' }, true);
    await setup.createTier(me, c.id, { name: 'Tin' }, true);
    const [gold, tin] = await pg.prisma.spinTier.findMany({ where: { campaignId: c.id }, orderBy: { name: 'asc' } });
    await setup.createPrize(me, c.id, gold.id, { name: 'Mixer', valuePaise: 250_000, stock: 5 }, true);
    await setup.createRule(me, c.id, gold.id, { zoneName: 'North', winChanceBp: 550, cap: 2 }, true);
    await setup.deleteTier(me, c.id, tin.id, tin.version, true);
    const gift = await pg.prisma.spinPrize.findFirstOrThrow({ where: { campaignId: c.id } });
    await setup.updatePrize(me, c.id, gift.id, { version: gift.version, stock: 7 }, true);
    const e = await pg.prisma.spinEntry.create({ data: { clientId: 'a', campaignId: c.id, outletKey: 'M:9811111191', name: 'Shop', mobile: '9811111191', tierId: gold.id, zoneName: 'North', zoneKey: 'NORTH', spinsTotal: 1, createdById: 'u' } });
    await list.spins(me, c.id, e.id, { version: 0, mode: 'ADD', n: 2, reason: 'Bonus' });
    await list.changeMobile(me, c.id, e.id, { version: 1, mobile: '9811111192', reason: 'New phone' });
    await list.update(me, c.id, e.id, { version: 2, winChanceBp: 0 });

    const { items } = await history(c.id);
    const said = items.map((i) => `${i.actionText} | ${i.subject} | ${i.changes.map((x) => `${x.field}: ${String(x.before)} > ${String(x.after)}`).join('; ')}`).reverse();
    expect(said).toEqual([
      'Campaign created | Diwali 2 | Campaign code: null > diwali; Name: null > Diwali',
      expect.stringMatching(/^Campaign dates changed \| Diwali 2 \| End: null > \d{4}-/),
      'Campaign changed | Diwali 2 | Name: Diwali > Diwali 2; Terms and conditions: null > Rules; Colour "Main": null > #AABBCC; Message template "OTP": null > tpl',
      'Tier added | Gold | Name: null > Gold; Position in the list: null > 0',
      'Tier added | Tin | Name: null > Tin; Position in the list: null > 0',
      'Gift added | Mixer | Name: null > Mixer; Position in the list: null > 0; Tier: null > Gold; Value: null > ₹2,500; Units: null > 5',
      'Win chance and winner limit added | Gold, North | Tier: null > Gold; Zone: null > North; Win chance: null > 5.5%; Winner limit: null > 2',
      expect.stringMatching(/^Tier deleted \| Tin \| /),
      'Gift changed | Mixer | Units: 5 > 7',
      'Spins changed | Shop | Spins: 1 > 3',
      'Mobile changed | Shop | Mobile: 9811111191 > 9811111192',
      'Outlet changed | Shop | Win chance: null > 0%',
    ]);
    expect(items[0]).toMatchObject({ byName: 'Gita', byRole: 'GIFSY_ADMIN', entryId: e.id, winId: null, group: 'LIST' });
  });

  it('claims: subject, files by opaque id, who; nothing secret leaves the server', async () => {
    const w = await world();
    const x = await claim(w);
    const p = await parcel(w, x);
    const log = (data: Omit<Prisma.SpinChangeUncheckedCreateInput, 'clientId' | 'campaignId'>) => pg.prisma.spinChange.create({ data: { ...w.scope, ...data } });
    const of = { entityType: 'WIN', entityId: x.win.id, winId: x.win.id };
    const key = 'spin-private/a/pan/old.jpg';
    const at = (m: number) => ({ createdAt: fromNow(-m * 60_000) });
    await log({ ...of, action: 'CLAIM_EDIT', reason: 'Corrected', before: { panNumber: 'AAAAA1111A', panImageKey: key, city: 'Pune' }, after: { panNumber: PAN, panImageKey: 'spin-private/a/pan/1.jpg', city: 'Pune' }, replacedFileKeys: [key], ...at(6) });
    await log({ ...of, action: 'CLAIM_FILE_KEPT', reason: 'Not saved', replacedFileKeys: [key], filesDeletedAt: new Date(), ...at(5) });
    await log({ entityType: 'ENTRY', entityId: x.entry.id, action: 'TERMS_REPLACED', reason: 'r', before: { termsMobile: '9812345678', termsHash: sha256('t'), termsAcceptedAt: '2026-12-01T00:00:00.000Z' }, after: { termsMobile: '9812345679', termsHash: sha256('u'), termsAcceptedAt: '2026-12-02T00:00:00.000Z' }, ...at(4) });
    await log({ entityType: 'DISPATCH', entityId: p.id, action: 'DISPATCH_EDIT', reason: 'Typo', before: { courier: 'X' }, after: { courier: 'BlueDart' }, actorUserId: 'gone', actorRole: 'GIFSY_ADMIN', ...at(3) });
    await log({ ...of, action: 'NEW_THING', reason: 'r', after: { wrap: { a: 1 } }, ...at(2) });
    const other = await claim(w);
    await log({ entityType: 'WIN', entityId: other.win.id, winId: other.win.id, action: 'CLAIM_CHECK', reason: 'r', ...at(1) });

    const { items, total } = await history(w.c.id, `?winId=${x.win.id}`);
    expect(total).toBe(4);
    const outlet = `${x.entry.name} (${x.entry.outletCode})`;
    expect(items.map((i) => [i.actionText, i.group, i.subject, i.byName, i.byRole, i.fileIds.length])).toEqual([
      ['New thing', 'SETUP', outlet, null, 'System', 0],
      ['Delivery details corrected', 'DELIVERY', outlet, 'A removed user', 'GIFSY_ADMIN', 0],
      ['A save did not go through; its files wait for clean-up', 'CLAIM', outlet, null, 'System', 0], // that file was cleaned up
      ['Claim details changed', 'CLAIM', outlet, null, 'Outlet', 1],
    ]);
    expect(items[3].fileIds).toEqual([fileIdOf(x.win.id, key)]); // the id the claim page opens it by
    expect(items[3].changes).toEqual([{ field: 'PAN number', before: 'AAAAA1111A', after: PAN }, { field: 'PAN card photo', before: 'Photo', after: 'Photo (changed)' }]);
    for (const i of items) expect([i.winId, i.entryId]).toEqual([x.win.id, x.entry.id]);

    const byEntry = await history(w.c.id, `?entryId=${x.entry.id}`);
    expect(byEntry.total).toBe(5); // the terms too
    const text = JSON.stringify(byEntry);
    for (const secret of ['spin-private', '9812345678', '9812345679', sha256('t'), 'termsMobile', '{\\"']) expect(text).not.toContain(secret);

    expect((await history(w.c.id, '?group=DELIVERY')).total).toBe(1);
    expect((await history(w.c.id, '?group=SETUP')).items.map((i) => i.action)).toEqual(['NEW_THING']);
    expect((await history(w.c.id, `?entryId=${x.entry.id}&winId=${other.win.id}`)).total).toBe(0);
    const all = await history(w.c.id);
    const pages = [await history(w.c.id, '?page=1&pageSize=4'), await history(w.c.id, '?page=2&pageSize=4')];
    expect(pages.map((q) => [q.items.length, q.total])).toEqual([[4, 6], [2, 6]]);
    expect(pages.flatMap((q) => q.items)).toEqual(all.items);
    expect((await get(`history/campaigns/${w.c.id}?group=OTHER`)).status).toBe(400);
  });
});

// ── access ──────────────────────────────────────────────────────────────────────────────────────────────────────────

describe('access', () => {
  it('Gifsy admin working inside the client only', async () => {
    const w = await world();
    const id = await (await sentBack(w)).queue('SENT_BACK');
    await messenger.deliver(id);
    const calls = (who: Login) => [get(`messages/campaigns/${w.c.id}`, who), get(`history/campaigns/${w.c.id}`, who), resend(w.c.id, id, {}, who)];
    const statuses = async (who: Login) => {
      const out: number[] = [];
      for (const make of [0, 1, 2]) out.push((await calls(who)[make]).status);
      return out;
    };
    send.mockClear();
    for (const role of ['GIFSY_STAFF', 'CLIENT_ADMIN', 'MIS_USER', 'ZONAL_ADMIN', 'SALES_HO', 'SALES_ISR', 'SSS', 'CHANNEL_PARTNER', 'VENDOR']) {
      expect([role, await statuses({ ...GIFSY, role })]).toEqual([role, [403, 403, 403]]);
    }
    expect(await statuses({ ...GIFSY, assumed: undefined })).toEqual([400, 400, 400]);
    expect(await statuses({ ...GIFSY, clientId: 'off' })).toEqual([404, 404, 404]);
    expect(send).not.toHaveBeenCalled();
  });

  it("another client's or another campaign's ids are not found", async () => {
    const [w, other, sibling] = [await world(), await world({ clientId: 'b' }), await world()];
    const x = await sentBack(other);
    const id = await x.queue('SENT_BACK');
    await messenger.deliver(id);
    const own = await (await sentBack(w)).queue('SENT_BACK');
    await messenger.deliver(own);
    send.mockClear();
    expect((await get(`messages/campaigns/${other.c.id}`)).status).toBe(404);
    expect((await get(`history/campaigns/${other.c.id}`)).status).toBe(404);
    for (const [c, m] of [[other.c.id, id], [w.c.id, id], [sibling.c.id, own], [w.c.id, 'none']]) expect((await resend(c, m)).status).toBe(404);
    expect((await get(`messages/campaigns/${w.c.id}?winId=${x.win.id}`)).body.total).toBe(0);
    expect((await get(`history/campaigns/${w.c.id}?winId=${x.win.id}`)).body.total).toBe(0);
    expect((await get(`history/campaigns/${w.c.id}?entryId=${x.entry.id}`)).body.total).toBe(0);
    expect(send).not.toHaveBeenCalled();
  });
});
