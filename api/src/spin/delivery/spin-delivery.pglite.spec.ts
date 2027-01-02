/**
 * Sending gifts over real HTTP: the real module, guards, validation and Prisma client on an in-memory Postgres built by the real
 * migrations. Storage, MSG91 and the login are stand-ins. PGlite is ONE connection: a "race" here is two calls at once that the
 * connection puts in order, or another save that lands just before this one's transaction.
 */
import { ExecutionContext, Global, INestApplication, Logger, Module, ValidationPipe } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { Reflector } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import type { Prisma, UserRole } from '@prisma/client';
import request from 'supertest';
import * as XLSX from 'xlsx';
import { AllExceptionsFilter } from '../../common/filters/all-exceptions.filter';
import { RolesGuard } from '../../common/guards/roles.guard';
import { istDateKey } from '../../common/ist-date';
import type { PglitePrisma } from '../../common/testing/pglite-prisma-testkit-spec';
import { Msg91Service } from '../../notifications/msg91.service';
import { NotificationsService } from '../../notifications/notifications.service';
import { PrismaService } from '../../prisma/prisma.service';
import { StorageService } from '../../storage/storage.service';
import { SpinMessengerService } from '../play/spin-messenger.service';
import { SpinSetupService } from '../setup/spin-setup.service';
import { fromNow, gifsy, holdStaffSlots, HOUR, startSpinDb } from '../setup/spin-setup-testkit-spec';
import { shownDay } from './delivery-rules';
import { SpinDeliveryUploadService } from './spin-delivery-upload.service';
import { SpinDeliveryModule } from './spin-delivery.module';
import { SpinDeliveryService } from './spin-delivery.service';

jest.setTimeout(120_000);

const PAN = 'ABCDE1234F';
const JPG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4, 5, 6, 7, 8]);
const PDF = Buffer.from('%PDF-1.4 hello');
const day = (daysAgo = 0): string => istDateKey(fromNow(-daysAgo * 24 * HOUR));

let pg: PglitePrisma;
let app: INestApplication;
let login: object = gifsy();
let n = 0;
let whatsapp = true;
const logged: string[] = [];

const stored = new Map<string, { size: number; contentType: string }>();
const storage = {
  uploadFile: jest.fn(async (b: Buffer, k: string, contentType: string) => void stored.set(k, { size: b.length, contentType })),
  statObject: jest.fn(async (k: string) => stored.get(k) ?? null),
  deleteFile: jest.fn(async (k: string) => void stored.delete(k)),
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
  await pg.prisma.outlet.create({ data: { id: 'gone', clientId: 'a', outletTypeId: 'ot', outletCode: 'GONE', name: 'Gone', city: 'Pune', state: 'MH', phone: '9000000077', deletedAt: new Date() } });

  @Global()
  @Module({
    providers: [
      { provide: PrismaService, useValue: pg.prisma },
      { provide: StorageService, useValue: storage },
      { provide: Msg91Service, useValue: { isWhatsappConfigured: () => whatsapp } },
      { provide: NotificationsService, useValue: { sendTrackedWhatsappTemplate: send } },
    ],
    exports: [PrismaService, StorageService, Msg91Service, NotificationsService],
  })
  class Outside {}
  const mod = await Test.createTestingModule({
    imports: [ConfigModule.forRoot({ isGlobal: true, ignoreEnvFile: true, load: [() => ({ JWT_SECRET: 's' })] }), Outside, SpinDeliveryModule],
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
  const all = logged.join('\n');
  for (const secret of [PAN, '1 Main Rd', '98100000']) expect(all).not.toContain(secret);
}, 60_000);

beforeEach(() => {
  login = gifsy();
  whatsapp = true;
  jest.clearAllMocks();
});

// ── building blocks ─────────────────────────────────────────────────────────────────────────────────────────────────

type World = Awaited<ReturnType<typeof world>>;
/** `reserved` counts the winners made by `claim`: set it to the number of claims a test makes. */
async function world(o: { clientId?: string; stock?: number; reserved?: number; campaign?: Partial<Prisma.SpinCampaignUncheckedCreateInput> } = {}) {
  const id = ++n;
  const c = await pg.prisma.spinCampaign.create({
    data: {
      clientId: o.clientId ?? 'a', code: `camp-${id}`, name: `Campaign ${id}`, status: 'LIVE', startAt: fromNow(-200 * HOUR), endAt: fromNow(HOUR),
      templates: { dispatched: 'tpl-sent' }, taxTreatment: 'CA', taxRecordedAt: new Date(), createdById: 'u', version: 1, ...o.campaign,
    },
  });
  const scope = { clientId: c.clientId, campaignId: c.id };
  const tier = await pg.prisma.spinTier.create({ data: { ...scope, name: 'Gold', nameKey: 'GOLD' } });
  const rule = await pg.prisma.spinRule.create({ data: { ...scope, tierId: tier.id, zoneName: 'North', zoneKey: 'NORTH', winChanceBp: 10_000, cap: 50, winners: 5 } });
  const prize = await pg.prisma.spinPrize.create({ data: { ...scope, tierId: tier.id, name: 'Mixer', valuePaise: 250_000n, stock: o.stock ?? 50, reserved: o.reserved ?? 20 } });
  return { c, scope, tierId: tier.id, ruleId: rule.id, prizeId: prize.id };
}

async function claim(w: World, over: Partial<Prisma.SpinWinUncheckedCreateInput> = {}, entryOver: Partial<Prisma.SpinEntryUncheckedCreateInput> = {}) {
  const id = ++n;
  const entry = await pg.prisma.spinEntry.create({
    data: { ...w.scope, outletKey: `ID:S${id}`, outletCode: `S${id}`, name: `Shop ${id}`, mobile: `98100${String(10_000 + id)}`, tierId: w.tierId, zoneName: 'North', zoneKey: 'NORTH', spinsTotal: 1, spinsUsed: 1, createdById: 'u', ...entryOver },
  });
  const play = await pg.prisma.spinPlay.create({ data: { ...w.scope, entryId: entry.id, seq: 1, requestKey: 'k', result: 'WIN', chanceBp: 1, door: 'LINK' } });
  const win = await pg.prisma.spinWin.create({
    data: {
      ...w.scope, id: `w${id}`, entryId: entry.id, playId: play.id, wonAt: fromNow(-120 * HOUR), tierId: w.tierId, tierName: 'Gold', ruleId: w.ruleId, zoneKey: 'NORTH', zoneName: 'North', version: 1,
      claimStatus: 'CHECKED', prizeId: w.prizeId, prizeName: 'Mixer', prizeValuePaise: 250_000n, chosenAt: fromNow(-119 * HOUR),
      claimantName: 'Asha', address: '1 Main Rd', city: 'Pune', state: 'MH', pincode: '011001', panNumber: PAN, panImageKey: 'spin-private/x.jpg', panSource: 'OUTLET', detailsSource: 'OUTLET',
      submittedAt: fromNow(-118 * HOUR), consentAt: fromNow(-118 * HOUR), consentText: 'as ticked', checkedAt: fromNow(-117 * HOUR), checkedById: 'admin1', ...over,
    },
  });
  return { id: win.id, name: entry.name, mobile: entry.mobile, entryId: entry.id };
}

const http = () => request(app.getHttpServer());
const base = (w: World) => `/spin/delivery/campaigns/${w.c.id}`;
const row = (id: string) => pg.prisma.spinWin.findUniqueOrThrow({ where: { id } });
const parcels = (winId: string) => pg.prisma.spinDispatch.findMany({ where: { winId }, orderBy: { attemptNo: 'asc' } });
const changes = (winId: string) => pg.prisma.spinChange.findMany({ where: { winId }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] });
const gift = (w: World) => pg.prisma.spinPrize.findUniqueOrThrow({ where: { id: w.prizeId }, select: { stock: true, reserved: true, lostUnits: true } });
const messages = (w: World) => pg.prisma.spinMessage.findMany({ where: { campaignId: w.c.id } });
const okd = <T extends { status: number; body: unknown }>(r: T): T => {
  if (r.status !== 200) throw new Error(`${r.status} ${JSON.stringify(r.body)}`);
  return r;
};
const why = (r: { status: number; body: { details?: { code?: string; reasons?: string[] } } }) => [r.status, r.body.details?.code, (r.body.details?.reasons ?? []).join(' ')];

/** One step with the version the claim has now, unless `version` is given. */
async function step(w: World, winId: string, path: string, body: object, method: 'post' | 'patch' = 'post') {
  const { version } = await row(winId);
  return http()[method](`${base(w)}/wins/${winId}/${path}`).send({ version, ...body });
}
const dispatch = (w: World, winId: string, body: object = {}) => step(w, winId, 'dispatch', { requestKey: `key-${++n}-xxxx`, courier: 'BlueDart', trackingNumber: '00123', dispatchedOn: day(), ...body });
async function outcome(w: World, winId: string, fields: Record<string, string> = {}, files: [Buffer, string][] = []) {
  let r = http().post(`${base(w)}/wins/${winId}/outcome`);
  for (const [k, v] of Object.entries({ version: String((await row(winId)).version), outcome: 'DELIVERED', outcomeOn: day(), ...fields })) r = r.field(k, v);
  for (const [buf, name] of files) r = r.attach('proof', buf, name);
  return r;
}
const fail = (w: World, winId: string) => outcome(w, winId, { outcome: 'FAILED', note: 'Shop closed' });
async function lose(w: World, winId: string) {
  okd(await dispatch(w, winId));
  okd(await fail(w, winId));
  okd(await step(w, winId, 'parcel', { failedParcel: 'LOST' }));
}
/** `other` saves just before the next write takes its locks. */
function justBefore(other: () => Promise<unknown>) {
  const real = pg.prisma.$transaction.bind(pg.prisma) as (...a: unknown[]) => Promise<unknown>;
  const spy = jest.spyOn(pg.prisma, '$transaction').mockImplementationOnce((async (...a: unknown[]) => {
    await other();
    return real(...a);
  }) as never);
  return () => spy.mockRestore();
}
async function until(check: () => Promise<boolean>) {
  for (let i = 0; i < 200; i++) {
    if (await check()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error('Timed out');
}

// ── files ───────────────────────────────────────────────────────────────────────────────────────────────────────────

async function download(w: World, path: string): Promise<{ buf: Buffer; rows: Record<string, string>[] }> {
  const r = await http().get(`${base(w)}/${path}`).buffer(true).parse((res, done) => {
    const parts: Buffer[] = [];
    res.on('data', (d: Buffer) => parts.push(d));
    res.on('end', () => done(null, Buffer.concat(parts)));
  });
  if (r.status !== 200) throw new Error(`${r.status} ${String(r.body)}`);
  expect(r.headers['cache-control']).toBe('private, no-store');
  const buf = r.body as Buffer;
  const wb = XLSX.read(buf);
  return { buf, rows: XLSX.utils.sheet_to_json<Record<string, string>>(wb.Sheets[wb.SheetNames[0]], { defval: '' }) };
}
const C = { on: 'Sent on (DD-MM-YYYY)', outcome: 'Outcome (Delivered or Failed)', outcomeOn: 'Outcome date (DD-MM-YYYY)' };
function sheet(rows: Record<string, unknown>[]): Buffer {
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(rows), 'S');
  return XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }) as Buffer;
}
const upload = (w: World, type: 'DISPATCH' | 'OUTCOME', rows: Record<string, unknown>[] | Buffer) =>
  http().post(`${base(w)}/uploads`).field('type', type).attach('file', Buffer.isBuffer(rows) ? rows : sheet(rows), 'sent.xlsx');
const confirm = (w: World, id: string, acceptWarnings?: string[]) => http().post(`${base(w)}/uploads/${id}/confirm`).send(acceptWarnings ? { acceptWarnings } : {});
const RECIPIENT = { 'Recipient name': 'Asha', Address: '1 Main Rd', City: 'Pune', State: 'MH', Pincode: '011001' };
const sent = (c: { id: string; name: string; mobile: string }, over: object = {}) => ({ 'Claim ID': c.id, 'Outlet name': c.name, ...RECIPIENT, 'Recipient mobile': c.mobile, Courier: 'DTDC', 'Tracking number': `00${c.id}`, [C.on]: shownDay(day()), ...over });

// ── access ──────────────────────────────────────────────────────────────────────────────────────────────────────────

describe('access', () => {
  const calls = (w: World, id: string, uploadId: string, dispatchId = 'd'): [string, () => request.Test][] => [
    ['dispatch', () => http().post(`${base(w)}/wins/${id}/dispatch`).send({ version: 1, requestKey: 'abcdefgh', courier: 'x', dispatchedOn: day() })],
    ['edit', () => http().patch(`${base(w)}/wins/${id}/dispatches/${dispatchId}`).send({ version: 1, courier: 'x', reason: 'x' })],
    ['outcome', () => http().post(`${base(w)}/wins/${id}/outcome`).send({ version: 1, outcome: 'DELIVERED', outcomeOn: day() })],
    ['parcel', () => http().post(`${base(w)}/wins/${id}/parcel`).send({ version: 1, failedParcel: 'LOST' })],
    ['undo', () => http().post(`${base(w)}/wins/${id}/undo-outcome`).send({ version: 1, reason: 'x' })],
    ['tax', () => http().post(`${base(w)}/tax`).send({ version: 1, treatment: 'x', note: 'x', confirm: true })],
    ['to send', () => http().get(`${base(w)}/to-send.xlsx`)],
    ['on the way', () => http().get(`${base(w)}/on-the-way.xlsx`)],
    ['uploads', () => http().get(`${base(w)}/uploads`)],
    ['preview', () => upload(w, 'DISPATCH', [sent({ id, name: 'x', mobile: '' })])],
    ['upload', () => http().get(`${base(w)}/uploads/${uploadId}`)],
    ['confirm', () => confirm(w, uploadId)],
    ['discard', () => http().post(`${base(w)}/uploads/${uploadId}/discard`)],
    ['rejected', () => http().get(`${base(w)}/uploads/${uploadId}/rejected.xlsx`)],
  ];

  it('refuses every other role, an unchosen client, a client without the wheel, and another client, on every route', async () => {
    const w = await world();
    const c = await claim(w);
    const up = okd(await upload(w, 'DISPATCH', [sent(c)])).body as { id: string };
    const others: UserRole[] = ['CLIENT_ADMIN', 'MIS_USER', 'ZONAL_ADMIN', 'SALES_ISR', 'SALES_HO', 'SALES_STATE_HEAD', 'SSS', 'GIFSY_STAFF'];
    const all = async (status: number) => {
      for (const [name, call] of calls(w, c.id, up.id)) expect([name, (await call()).status]).toEqual([name, status]);
    };
    for (const role of others) {
      login = gifsy('a', { role });
      await all(403);
    }
    login = gifsy('a', { assumed: false });
    await all(400);
    login = gifsy('off');
    await all(404);
    login = gifsy('b');
    await all(404);
    expect((await row(c.id)).version).toBe(1);
    expect(await parcels(c.id)).toHaveLength(0);
    expect(stored.size).toBe(0);
  });

  it("another campaign's claim, parcel or upload is not found", async () => {
    const [w, other] = [await world(), await world()];
    const c = await claim(w);
    okd(await dispatch(w, c.id));
    const [p] = await parcels(c.id);
    const up = okd(await upload(w, 'OUTCOME', [{ 'Claim ID': c.id, 'Outlet name': c.name, 'Parcel number': 1, [C.outcome]: 'Delivered', [C.outcomeOn]: shownDay(day()), Note: '' }])).body as { id: string };
    const skip = ['tax', 'to send', 'on the way', 'uploads', 'preview'];
    for (const [name, call] of calls(other, c.id, up.id, p.id)) if (!skip.includes(name)) expect([name, (await call()).status]).toEqual([name, 404]);
  });

  it('checks the input', async () => {
    const w = await world();
    const c = await claim(w);
    for (const bad of [{ requestKey: 'upload:abc:def' }, { requestKey: 'short' }, { courier: '' }, { courier: null }, { dispatchedOn: '05-01-2027' }, { extra: 1 }]) expect((await dispatch(w, c.id, bad)).status).toBe(400);
    expect(why(await dispatch(w, c.id, { courier: '  ', dispatchedOn: '2027-02-30' }))).toEqual([422, 'REFUSED', expect.stringMatching(/courier.*not a real date/)]);
  });
});

// ── one claim ───────────────────────────────────────────────────────────────────────────────────────────────────────

describe('sending one gift', () => {
  it('saves the parcel with its own copy of the recipient, records it and tells the outlet once', async () => {
    const w = await world();
    const c = await claim(w);
    const r = okd(await dispatch(w, c.id, { requestKey: 'same-key-1' }));
    expect(r.body).toMatchObject({ claim: { fulfilmentStatus: 'DISPATCHED' }, warnings: [] });
    const [p] = await parcels(c.id);
    expect(p).toMatchObject({ attemptNo: 1, isReplacement: false, courier: 'BlueDart', trackingNumber: '00123', recipientName: 'Asha', recipientMobile: c.mobile, recipientAddress: '1 Main Rd', recipientPincode: '011001', dispatchedById: 'admin1' });
    expect(istDateKey(p.dispatchedAt)).toBe(day());
    expect(await row(c.id)).toMatchObject({ fulfilmentStatus: 'DISPATCHED', version: 2 });
    const [h] = await changes(c.id);
    expect(h).toMatchObject({ action: 'DISPATCH_CREATE', entityId: p.id, actorUserId: 'admin1' });
    expect(JSON.stringify(h)).not.toMatch(/Main Rd|Asha/);
    expect(send.mock.calls.map(([m]) => [m.phone, m.templateName, m.bodyValues])).toEqual([[c.mobile, 'tpl-sent', [c.name, 'Mixer', w.c.name, 'BlueDart', '00123']]]);
    // Same key, old version: the saved result, nothing new.
    okd(await dispatch(w, c.id, { requestKey: 'same-key-1', version: 1, courier: 'Other' }));
    expect(await parcels(c.id)).toEqual([p]);
    expect([(await row(c.id)).version, send.mock.calls.length, (await changes(c.id)).length]).toEqual([2, 1, 1]);
    // The address on the claim may change later; the parcel keeps where it went.
    await pg.prisma.spinWin.update({ where: { id: c.id }, data: { address: 'New' } });
    expect((await parcels(c.id))[0].recipientAddress).toBe('1 Main Rd');
  });

  it('is refused without a tax decision, without CHECKED, on a wrong day, on an old version', async () => {
    const noTax = await world({ campaign: { taxTreatment: null, taxRecordedAt: null } });
    const a = await claim(noTax, { claimStatus: 'SUBMITTED', checkedAt: null, checkedById: null });
    expect(why(await dispatch(noTax, a.id))[2]).toMatch(/must be checked.*tax decision must be recorded/);
    const w = await world();
    const c = await claim(w);
    expect(why(await dispatch(w, c.id, { dispatchedOn: day(-1) }))[2]).toMatch(/cannot be in the future/);
    expect(why(await dispatch(w, c.id, { dispatchedOn: day(6) }))[2]).toMatch(/cannot be before the outlet won/);
    expect(why(await dispatch(w, c.id, { version: 0 })).slice(0, 2)).toEqual([409, 'STALE']);
    expect(await parcels(c.id)).toHaveLength(0);
    // After the stop it still works, on the day of the win too.
    await pg.prisma.spinCampaign.update({ where: { id: w.c.id }, data: { endAt: fromNow(-HOUR) } });
    okd(await dispatch(w, c.id, { dispatchedOn: day(5), trackingNumber: undefined }));
    expect((await parcels(c.id))[0].trackingNumber).toBeNull();
  });

  it('a blocked mobile: the step is saved, no message is made, and the answer says so, also on a repeat', async () => {
    const w = await world();
    const c = await claim(w, {}, { outletId: 'gone' });
    const r = okd(await dispatch(w, c.id, { requestKey: 'blocked-1' }));
    expect(r.body.warnings).toEqual([expect.stringMatching(/^Saved, but the outlet gets no message\. .+/)]);
    expect(okd(await dispatch(w, c.id, { requestKey: 'blocked-1' })).body.warnings).toHaveLength(1);
    expect([await messages(w), send.mock.calls.length]).toEqual([[], 0]);
  });

  it('two at once: one parcel, whether the keys are the same or not', async () => {
    const w = await world();
    const [a, b] = [await claim(w), await claim(w)];
    const same = await Promise.all([1, 2].map(() => dispatch(w, a.id, { requestKey: 'double-click', version: 1 })));
    expect(same.map((r) => r.status)).toEqual([200, 200]);
    const two = await Promise.all([1, 2].map(() => dispatch(w, b.id, { version: 1 })));
    expect(two.map((r) => r.status).sort()).toEqual([200, 409]);
    expect([(await parcels(a.id)).length, (await parcels(b.id)).length, send.mock.calls.length]).toEqual([1, 1, 2]);
  });

  it('correcting courier and tracking: latest parcel only, with a reason, no new message', async () => {
    const w = await world();
    const c = await claim(w);
    okd(await dispatch(w, c.id));
    const [first] = await parcels(c.id);
    const edit = (id: string, body: object) => step(w, c.id, `dispatches/${id}`, { reason: 'Typing mistake', ...body }, 'patch');
    expect((await edit(first.id, { courier: 'x', reason: '' })).status).toBe(400);
    expect(why(await edit(first.id, { courier: 'x', reason: '  ' }))[2]).toMatch(/reason/);
    expect(why(await edit(first.id, { courier: 'BlueDart' }))[2]).toMatch(/Nothing was changed/);
    expect(why(await edit(first.id, { courier: 'x', version: 1 }))[1]).toBe('STALE');
    okd(await edit(first.id, { trackingNumber: '' }));
    expect((await parcels(c.id))[0]).toMatchObject({ courier: 'BlueDart', trackingNumber: null });
    expect((await changes(c.id)).at(-1)).toMatchObject({ action: 'DISPATCH_EDIT', before: { trackingNumber: '00123' }, after: { trackingNumber: null }, reason: 'Typing mistake' });
    expect(send).toHaveBeenCalledTimes(1);
    okd(await fail(w, c.id));
    okd(await step(w, c.id, 'parcel', { failedParcel: 'RETURNED' }));
    okd(await dispatch(w, c.id));
    expect(why(await edit(first.id, { courier: 'x' }))[2]).toMatch(/latest parcel/);
    expect((await edit('nope', { courier: 'x' })).status).toBe(404);
  });
});

describe('delivered, failed, returned, lost, undone', () => {
  it('delivered with proof files, then nothing more can happen except taking it back', async () => {
    const w = await world();
    const c = await claim(w);
    expect(why(await outcome(w, c.id))[2]).toMatch(/no parcel on its way/);
    okd(await dispatch(w, c.id, { dispatchedOn: day(1) }));
    expect(why(await outcome(w, c.id, { outcomeOn: day(2) }))[2]).toMatch(/cannot be before the parcel was sent/);
    expect(why(await outcome(w, c.id, { outcomeOn: day(-1) }))[2]).toMatch(/future/);
    okd(await outcome(w, c.id, {}, [[JPG, 'a.jpg'], [PDF, 'b.pdf']]));
    const [p] = await parcels(c.id);
    expect(p).toMatchObject({ outcome: 'DELIVERED', outcomeById: 'admin1' });
    expect(p.proofKeys).toEqual([expect.stringMatching(new RegExp(`^spin-private/a/${w.c.id}/proof/${c.id}/.+\\.jpg$`)), expect.stringMatching(/\.pdf$/)]);
    expect(p.proofKeys.every((k) => stored.has(k))).toBe(true);
    expect(why(await outcome(w, c.id))[0]).toBe(422);
    expect(why(await dispatch(w, c.id))[2]).toMatch(/already sent/);
    expect(why(await step(w, c.id, 'parcel', { failedParcel: 'LOST' }))[0]).toBe(422);

    const before = await gift(w);
    expect((await step(w, c.id, 'undo-outcome', {})).status).toBe(400);
    const r = okd(await step(w, c.id, 'undo-outcome', { reason: 'Wrong shop' }));
    expect(r.body.claim.fulfilmentStatus).toBe('DISPATCHED');
    expect((await parcels(c.id))[0]).toMatchObject({ outcome: null, outcomeAt: null, outcomeById: null, proofKeys: [] });
    const h = (await changes(c.id)).at(-1)!;
    expect(h).toMatchObject({ action: 'DISPATCH_EDIT', reason: 'Wrong shop', replacedFileKeys: p.proofKeys });
    expect(h.filesDeleteAfter!.getTime()).toBeGreaterThan(Date.now() + 7 * 365 * 24 * 3_600_000);
    expect(await gift(w)).toEqual(before);
    okd(await outcome(w, c.id));
  });

  it('proof files: at most three, right type, at most 5 MB; files of a refused step are removed', async () => {
    const w = await world();
    const c = await claim(w);
    okd(await dispatch(w, c.id));
    const kept = stored.size;
    const status = async (files: [Buffer, string][]) => (await outcome(w, c.id, {}, files)).status;
    expect(await status(Array.from({ length: 4 }, () => [JPG, 'a.jpg']))).toBe(400);
    expect(await status([[JPG, 'a.jpg'], [Buffer.from('<html>'), 'b.jpg']])).toBe(400);
    expect(await status([[Buffer.concat([JPG, Buffer.alloc(5 * 1024 * 1024)]), 'big.jpg']])).toBe(413);
    expect(storage.uploadFile).not.toHaveBeenCalled();
    expect((await outcome(w, c.id, { version: '1' }, [[JPG, 'a.jpg']])).status).toBe(409);
    expect((await outcome(w, c.id, { outcome: 'FAILED' }, [[JPG, 'a.jpg']])).status).toBe(422);
    expect(storage.uploadFile).toHaveBeenCalledTimes(2);
    storage.uploadFile.mockRejectedValueOnce(new Error('disk'));
    expect((await outcome(w, c.id, {}, [[JPG, 'a.jpg']])).status).toBe(502);
    expect([stored.size, (await parcels(c.id))[0].outcome]).toEqual([kept, null]);
  });

  it('proof files stay, and are listed for clean-up, when nobody knows whether the save happened', async () => {
    const w = await world();
    const c = await claim(w);
    okd(await dispatch(w, c.id));
    const undo = justBefore(() => Promise.reject(new Error('odd fault')));
    expect((await outcome(w, c.id, {}, [[JPG, 'a.jpg']])).status).toBe(500);
    undo();
    const h = (await changes(c.id)).at(-1)!;
    expect(h).toMatchObject({ action: 'CLAIM_FILE_KEPT', replacedFileKeys: [expect.stringContaining('/proof/')] });
    expect(stored.has(h.replacedFileKeys[0])).toBe(true);
  });

  it('returned: the same unit is sent again. Lost: another unit. Neither can be taken back', async () => {
    const w = await world({ stock: 5, reserved: 2 });
    const [a, b] = [await claim(w), await claim(w)];
    okd(await dispatch(w, a.id));
    expect(why(await fail(w, a.id).then(() => dispatch(w, a.id)))[2]).toMatch(/came back or is lost/);
    okd(await step(w, a.id, 'parcel', { failedParcel: 'RETURNED' }));
    expect(why(await step(w, a.id, 'parcel', { failedParcel: 'LOST' }))[2]).toMatch(/already recorded that this parcel came back/);
    expect(why(await step(w, a.id, 'undo-outcome', { reason: 'x' }))[2]).toMatch(/already recorded that this parcel came back/);
    okd(await dispatch(w, a.id));
    expect(await gift(w)).toEqual({ stock: 5, reserved: 2, lostUnits: 0 });

    await lose(w, b.id);
    expect(await gift(w)).toEqual({ stock: 5, reserved: 2, lostUnits: 1 });
    expect(why(await step(w, b.id, 'undo-outcome', { reason: 'x' }))[2]).toMatch(/already recorded that this parcel is lost/);
    okd(await dispatch(w, b.id));
    expect(await gift(w)).toEqual({ stock: 5, reserved: 3, lostUnits: 1 });
    expect((await parcels(b.id)).map((p) => [p.attemptNo, p.isReplacement])).toEqual([[1, false], [2, true]]);
    expect(await messages(w)).toHaveLength(4);
    // Nothing can be taken back from a parcel on its way.
    expect(why(await step(w, b.id, 'undo-outcome', { reason: 'x' }))[0]).toBe(422);
  });

  it('a re-send cannot be dated before the last parcel failed', async () => {
    const w = await world();
    const c = await claim(w);
    okd(await dispatch(w, c.id, { dispatchedOn: day(3) }));
    okd(await outcome(w, c.id, { outcome: 'FAILED', note: 'x', outcomeOn: day(1) }));
    okd(await step(w, c.id, 'parcel', { failedParcel: 'RETURNED' }));
    expect(why(await dispatch(w, c.id, { dispatchedOn: day(2) }))[2]).toMatch(/before the last parcel failed/);
    okd(await dispatch(w, c.id, { dispatchedOn: day(1) }));
  });

  it("two lost parcels want the last unit: one gets it, and a unit held for a winner who has not chosen is never used", async () => {
    const w = await world({ stock: 3, reserved: 2 });
    const [a, b] = [await claim(w), await claim(w)];
    await lose(w, a.id);
    await lose(w, b.id);
    const both = await Promise.all([dispatch(w, a.id), dispatch(w, b.id)]);
    expect(both.map((r) => r.status).sort()).toEqual([200, 422]);
    expect(why(both.find((r) => r.status === 422)!)[2]).toMatch(/Add stock first/);
    expect(await gift(w)).toEqual({ stock: 3, reserved: 3, lostUnits: 2 });

    const held = await world({ stock: 2, reserved: 1 });
    const c = await claim(held);
    await lose(held, c.id);
    const details = { claimantName: null, address: null, city: null, state: null, pincode: null, panNumber: null, panImageKey: null, panSource: null, detailsSource: null, submittedAt: null, consentAt: null, consentText: null };
    await claim(held, { claimStatus: 'WON', prizeId: null, prizeName: null, prizeValuePaise: null, chosenAt: null, checkedAt: null, checkedById: null, ...details });
    expect(why(await dispatch(held, c.id))[2]).toMatch(/held for winners who have not chosen/);
  });

  it('a retired gift: a lost parcel is refused without a unit; after adding units the re-send works', async () => {
    const w = await world({ stock: 1, reserved: 1 });
    const c = await claim(w);
    await lose(w, c.id);
    await pg.prisma.spinPrize.update({ where: { id: w.prizeId }, data: { retiredAt: new Date() } });
    expect(why(await dispatch(w, c.id))).toEqual([422, 'REFUSED', 'No free unit of this gift is left for a re-send. Add stock first.']);
    const { version } = await pg.prisma.spinPrize.findUniqueOrThrow({ where: { id: w.prizeId } });
    const setup = new SpinSetupService(pg.prisma as unknown as PrismaService, storage as unknown as StorageService);
    await setup.updatePrize(gifsy(), w.c.id, w.prizeId, { version, stock: 2 }, false);
    okd(await dispatch(w, c.id));
    expect(await gift(w)).toEqual({ stock: 2, reserved: 2, lostUnits: 1 });
  });

  it('undo against "lost", and "lost" against a re-send: the second is told the claim changed', async () => {
    const w = await world({ stock: 5, reserved: 1 });
    const c = await claim(w);
    okd(await dispatch(w, c.id));
    okd(await fail(w, c.id));
    const { version } = await row(c.id);
    const both = await Promise.all([step(w, c.id, 'undo-outcome', { version, reason: 'x' }), step(w, c.id, 'parcel', { version, failedParcel: 'LOST' })]);
    expect(both.map((r) => r.status).sort()).toEqual([200, 409]);
    const { fulfilmentStatus } = await row(c.id);
    expect((await gift(w)).lostUnits).toBe(fulfilmentStatus === 'DISPATCHED' ? 0 : 1);

    // Marked lost after the re-send looked, before its locks: it never goes out without another unit.
    const d = await claim(w);
    okd(await dispatch(w, d.id));
    okd(await fail(w, d.id));
    const was = (await row(d.id)).version;
    const restore = justBefore(async () => {
      await pg.prisma.spinDispatch.updateMany({ where: { winId: d.id }, data: { failedParcel: 'LOST', failedParcelAt: new Date(), failedParcelById: 'admin1' } });
      await pg.prisma.spinPrize.update({ where: { id: w.prizeId }, data: { lostUnits: { increment: 1 } } });
      await pg.prisma.spinWin.update({ where: { id: d.id }, data: { version: { increment: 1 } } });
    });
    expect(why(await dispatch(w, d.id, { version: was })).slice(0, 2)).toEqual([409, 'STALE']);
    restore();
    const again = await gift(w);
    okd(await dispatch(w, d.id));
    expect((await gift(w)).reserved).toBe(again.reserved + 1);
  });
});

describe('tax', () => {
  it('asks first, records text with who and when, can be changed later, and writes no tax entry', async () => {
    const w = await world({ campaign: { taxTreatment: null, taxRecordedAt: null } });
    const tax = (body: object) => http().post(`${base(w)}/tax`).send({ version: 1, treatment: '194R grossed up', note: 'CA mail of today', ...body });
    const ask = await tax({});
    expect(ask).toMatchObject({ status: 409, body: { details: { code: 'NEEDS_CONFIRMATION', confirm: 'confirm' } } });
    expect((await pg.prisma.spinCampaign.findUniqueOrThrow({ where: { id: w.c.id } })).taxRecordedAt).toBeNull();
    const r = okd(await tax({ confirm: true }));
    expect(r.body).toEqual({ version: 2, tax: { treatment: '194R grossed up', note: 'CA mail of today', recordedAt: expect.any(String), recordedByName: 'Gita Admin' }, warnings: [] });
    expect((await tax({ confirm: true })).status).toBe(409);
    expect(why(await tax({ version: 2, confirm: true }))[2]).toMatch(/Nothing was changed/);
    await pg.prisma.spinCampaign.update({ where: { id: w.c.id }, data: { endAt: fromNow(-HOUR) } });
    okd(await tax({ version: 2, note: 'Second mail', confirm: true }));
    const history = await pg.prisma.spinChange.findMany({ where: { campaignId: w.c.id, action: 'CAMPAIGN_TAX' }, orderBy: { createdAt: 'asc' } });
    expect(history.map((h) => [h.before, h.after])).toEqual([[expect.anything(), { treatment: '194R grossed up', note: 'CA mail of today' }], [{ note: 'CA mail of today' }, { note: 'Second mail' }]]);
    okd(await dispatch(w, (await claim(w)).id));
  });
});

// ── Excel ───────────────────────────────────────────────────────────────────────────────────────────────────────────

describe('Excel', () => {
  it('download, fill in, upload, confirm: gifts sent, then outcomes', async () => {
    const w = await world({ stock: 9, reserved: 4 });
    const [a, b, c, d] = [await claim(w), await claim(w), await claim(w), await claim(w)];
    await claim(w, { claimStatus: 'SUBMITTED', checkedAt: null, checkedById: null });
    await lose(w, c.id);
    okd(await dispatch(w, d.id));
    okd(await fail(w, d.id)); // not known yet what became of it: not to send
    send.mockClear();

    const file = await download(w, 'to-send.xlsx');
    expect(file.rows.map((r) => r['Claim ID']).sort()).toEqual([a.id, b.id, c.id].sort());
    expect(file.rows.find((r) => r['Claim ID'] === c.id)!['Last parcel']).toMatch(/Lost/);
    expect(file.rows[0]).toMatchObject({ Pincode: '011001', Address: '1 Main Rd', Courier: '' });
    expect(JSON.stringify(file.rows)).not.toContain(PAN);

    const filled = file.rows.map((r) => (r['Claim ID'] === b.id ? r : { ...r, Courier: 'DTDC', 'Tracking number': '000123456789012345', [C.on]: shownDay(day()) }));
    const p = okd(await upload(w, 'DISPATCH', filled)).body;
    expect(p).toMatchObject({ type: 'DISPATCH', fileName: 'sent.xlsx', status: 'PREVIEWED', rowsInFile: 3, ignoredColumns: [], counts: { READY: 2, NOT_FILLED: 1, REJECTED: 0 }, remaining: 2, warnings: [], canConfirm: true, canDiscard: true, total: 3 });
    expect(JSON.stringify(p)).not.toMatch(/Main Rd|cells|"version"/);
    expect(await parcels(a.id)).toHaveLength(0);
    const done = okd(await confirm(w, p.id)).body;
    expect(done).toMatchObject({ status: 'CONFIRMED', counts: { SAVED: 2, NOT_FILLED: 1 }, remaining: 0, canConfirm: false });
    expect((await parcels(a.id))[0]).toMatchObject({ trackingNumber: '000123456789012345', uploadId: p.id });
    expect((await parcels(c.id))[1]).toMatchObject({ isReplacement: true });
    expect(await gift(w)).toEqual({ stock: 9, reserved: 5, lostUnits: 1 });
    await until(async () => (await messages(w)).every((m) => m.status === 'SENT'));
    expect(send).toHaveBeenCalledTimes(2);
    // Pressed again: nothing new.
    okd(await confirm(w, p.id));
    expect([(await parcels(a.id)).length, send.mock.calls.length]).toEqual([1, 2]);
    expect(okd(await http().get(`${base(w)}/uploads`)).body.items).toMatchObject([{ id: p.id, type: 'DISPATCH', status: 'CONFIRMED', saved: 2, rejected: 0, uploadedByName: 'Gita Admin' }]);
    expect(okd(await http().get(`${base(w)}/uploads/${p.id}?status=SAVED&pageSize=1&page=2`)).body).toMatchObject({ total: 2, page: 2, rows: [{ status: 'SAVED' }] });

    const way = await download(w, 'on-the-way.xlsx');
    expect(way.rows.map((r) => [r['Claim ID'], r['Tracking number']]).sort()).toEqual([[a.id, '000123456789012345'], [c.id, '000123456789012345']].sort());
    const said = way.rows.map((r) => ({ ...r, ...(r['Claim ID'] === a.id ? { [C.outcome]: 'delivered' } : { [C.outcome]: 'Failed', Note: 'Refused' }), [C.outcomeOn]: shownDay(day()) }));
    const q = okd(await upload(w, 'OUTCOME', said)).body;
    expect(q).toMatchObject({ type: 'OUTCOME', counts: { READY: 2 }, rows: expect.arrayContaining([expect.objectContaining({ claimId: a.id, outcome: 'DELIVERED', courier: 'DTDC', on: day() })]) });
    expect(okd(await confirm(w, q.id)).body.counts.SAVED).toBe(2);
    expect([(await row(a.id)).fulfilmentStatus, (await row(c.id)).fulfilmentStatus]).toEqual(['DELIVERED', 'FAILED']);
    expect((await parcels(c.id))[1]).toMatchObject({ outcomeNote: 'Refused', outcomeById: 'admin1' });
  });

  it('good, bad and unknown rows together: each bad one says why, and comes back in the rejected file', async () => {
    const w = await world({ stock: 20, reserved: 20 });
    const other = await claim(await world());
    const foreign = await claim(await world({ clientId: 'b' }));
    const [good, twice, unchecked, late, noStock, wrongName] = [await claim(w), await claim(w), await claim(w, { claimStatus: 'SUBMITTED', checkedAt: null, checkedById: null }), await claim(w), await claim(w), await claim(w)];
    await lose(w, noStock.id);
    const p = okd(
      await upload(w, 'DISPATCH', [
        sent(good), sent(twice), sent(twice), sent(unchecked), sent(late, { [C.on]: shownDay(day(-2)) }), sent(noStock), sent(wrongName, { 'Outlet name': 'Someone else' }),
        sent(other), sent(foreign), sent(good, { 'Claim ID': 'nope', 'Tracking number': '1.2E+11' }),
      ]),
    ).body;
    expect(p.counts).toMatchObject({ READY: 1, REJECTED: 9 });
    const reasons = (p.rows as { reasons: string[] }[]).map((r) => r.reasons.join(' '));
    [/^$/, /rows 3, 4\. Keep one/, /rows 3, 4/, /must be checked/, /future/, /No free unit/, /belongs to outlet/, /No claim of this campaign/, /No claim of this campaign/, /shortened.*No claim/].forEach((re, i) => expect(reasons[i]).toMatch(re));
    expect(okd(await confirm(w, p.id)).body.counts).toMatchObject({ SAVED: 1, REJECTED: 9 });
    const { rows, buf } = await download(w, `uploads/${p.id}/rejected.xlsx`);
    expect(rows).toHaveLength(9);
    expect(rows[2]).toMatchObject({ 'Claim ID': unchecked.id, Courier: 'DTDC', 'Tracking number': `00${unchecked.id}`, Reason: expect.stringMatching(/must be checked/) });
    // Corrected, it can go straight back in.
    await pg.prisma.spinWin.update({ where: { id: unchecked.id }, data: { claimStatus: 'CHECKED', checkedAt: new Date(), checkedById: 'admin1' } });
    expect(okd(await upload(w, 'DISPATCH', buf)).body.counts).toMatchObject({ READY: 1, REJECTED: 8 });
  });

  it('a claim that changed after the preview is not saved and says so; the others are', async () => {
    const w = await world();
    const [a, b] = [await claim(w), await claim(w)];
    const p = okd(await upload(w, 'DISPATCH', [sent(a), sent(b)])).body;
    await pg.prisma.spinWin.update({ where: { id: a.id }, data: { version: 2 } });
    const done = okd(await confirm(w, p.id)).body;
    expect(done).toMatchObject({ status: 'CONFIRMED', counts: { SAVED: 1, NOT_SAVED: 1 } });
    expect(done.rows[0]).toMatchObject({ claimId: a.id, status: 'NOT_SAVED', reasons: [expect.stringMatching(/changed after the preview/)] });
    expect((await download(w, `uploads/${p.id}/rejected.xlsx`)).rows).toHaveLength(1);
  });

  it('two lost parcels, one unit: the preview promises it once', async () => {
    const w = await world({ stock: 3, reserved: 2 });
    const [a, b] = [await claim(w), await claim(w)];
    await lose(w, a.id);
    await lose(w, b.id);
    expect(okd(await upload(w, 'DISPATCH', [sent(a), sent(b)])).body.counts).toMatchObject({ READY: 1, REJECTED: 1 });
  });

  it('warnings: the same file again, and an address that changed since the download', async () => {
    const w = await world({ stock: 9, reserved: 1 });
    const c = await claim(w);
    const [r] = (await download(w, 'to-send.xlsx')).rows;
    const file = sheet([{ ...r, Courier: 'DTDC', 'Tracking number': 'T9', [C.on]: shownDay(day()) }]);
    await pg.prisma.spinWin.update({ where: { id: c.id }, data: { address: '2 New Rd', version: 2 } });
    const p = okd(await upload(w, 'DISPATCH', file)).body;
    expect(p.warnings).toMatchObject([{ code: 'ADDRESS_CHANGED', count: 1 }]);
    const no = await confirm(w, p.id);
    expect(no).toMatchObject({ status: 409, body: { details: { code: 'NEEDS_CONFIRMATION', confirm: 'acceptWarnings', warnings: [{ code: 'ADDRESS_CHANGED' }] } } });
    expect(await parcels(c.id)).toHaveLength(0);
    okd(await confirm(w, p.id, ['ADDRESS_CHANGED']));
    expect((await parcels(c.id))[0].recipientAddress).toBe('2 New Rd');
    expect((await pg.prisma.spinListUpload.findUniqueOrThrow({ where: { id: p.id } })).acceptedWarnings).toMatchObject([{ code: 'ADDRESS_CHANGED', acceptedById: 'admin1' }]);

    okd(await fail(w, c.id));
    okd(await step(w, c.id, 'parcel', { failedParcel: 'RETURNED' }));
    const q = okd(await upload(w, 'DISPATCH', file)).body;
    expect((q.warnings as { code: string }[]).map((x) => x.code)).toEqual(['REPEAT_FILE', 'ADDRESS_CHANGED']);
  });

  it('rejected rows keep the recipient of the file, so the next upload still sees that a name, mobile or address has changed', async () => {
    const w = await world();
    const cs = [await claim(w), await claim(w), await claim(w), await claim(w)];
    const { rows } = await download(w, 'to-send.xlsx');
    const fill = (r: Record<string, string>, on: string) => ({ ...r, Courier: 'DTDC', 'Tracking number': 'T1', [C.on]: on });
    const p = okd(await upload(w, 'DISPATCH', rows.map((r) => fill(r, 'soon')))).body;
    expect(p.counts.REJECTED).toBe(4);
    await pg.prisma.spinWin.update({ where: { id: cs[0].id }, data: { address: '2 New Rd', version: 2 } });
    await pg.prisma.spinWin.update({ where: { id: cs[1].id }, data: { claimantName: 'Ravi', version: 2 } });
    await pg.prisma.spinEntry.update({ where: { id: cs[2].entryId }, data: { mobile: '9700000001' } });

    const back = await download(w, `uploads/${p.id}/rejected.xlsx`);
    expect(back.rows.find((r) => r['Claim ID'] === cs[2].id)).toMatchObject({ ...RECIPIENT, 'Recipient mobile': cs[2].mobile });
    const q = okd(await upload(w, 'DISPATCH', back.rows.map((r) => fill(r, shownDay(day()))))).body;
    expect(q).toMatchObject({ ignoredColumns: [], counts: { READY: 4 }, warnings: [{ code: 'ADDRESS_CHANGED', count: 3 }] });
    const said = (id: string) => (q.rows as { claimId: string; warnings: string[] }[]).find((r) => r.claimId === id)!.warnings.join();
    expect(cs.map((c) => said(c.id))).toEqual([expect.stringMatching(/recipient's address/), expect.stringMatching(/recipient's name/), expect.stringMatching(/recipient's mobile number/), '']);
    expect(why(await confirm(w, q.id)).slice(0, 2)).toEqual([409, 'NEEDS_CONFIRMATION']);
    expect(await pg.prisma.spinDispatch.count({ where: w.scope })).toBe(0);
    okd(await confirm(w, q.id, ['ADDRESS_CHANGED']));
    // Saved rows never go into a rejected file again, so their recipient is not kept twice.
    const kept = await pg.prisma.spinListUpload.findUniqueOrThrow({ where: { id: q.id } });
    expect(JSON.stringify(kept.rows)).not.toMatch(/Main Rd|Asha|recipient(Name|Mobile)/);
  });

  it('a changed name or mobile is a warning of its own', async () => {
    const w = await world();
    const [a, b] = [await claim(w), await claim(w)];
    const p = okd(await upload(w, 'DISPATCH', [sent(a, { 'Recipient name': 'Ravi' }), sent(b, { 'Recipient mobile': '9700000002' })])).body;
    expect(p).toMatchObject({ counts: { READY: 2 }, warnings: [{ code: 'ADDRESS_CHANGED', count: 2, message: expect.stringMatching(/name, mobile number or address/) }] });
  });

  it('a file without the recipient columns: says that nothing could be compared', async () => {
    const w = await world();
    const c = await claim(w);
    const bare = { 'Claim ID': c.id, 'Outlet name': c.name, Courier: 'DTDC', 'Tracking number': 'T1' };
    const p = okd(await upload(w, 'DISPATCH', [{ ...bare, [C.on]: 'soon' }])).body;
    const back = await download(w, `uploads/${p.id}/rejected.xlsx`);
    expect(Object.keys(back.rows[0])).toEqual(['Claim ID', 'Outlet name', 'Courier', 'Tracking number', C.on, 'Reason']);
    const q = okd(await upload(w, 'DISPATCH', [{ ...back.rows[0], [C.on]: shownDay(day()) }])).body;
    expect(q).toMatchObject({ counts: { READY: 1 }, warnings: [{ code: 'ADDRESS_NOT_COMPARED', count: 1 }] });
    expect(why(await confirm(w, q.id)).slice(0, 2)).toEqual([409, 'NEEDS_CONFIRMATION']);
    okd(await confirm(w, q.id, ['ADDRESS_NOT_COMPARED']));
  });

  it('nothing to download: a plain reason, no empty file', async () => {
    const w = await world();
    expect(why(await http().get(`${base(w)}/to-send.xlsx`))).toEqual([422, 'REFUSED', expect.stringMatching(/No gift is waiting to be sent/)]);
    expect(why(await http().get(`${base(w)}/on-the-way.xlsx`))).toEqual([422, 'REFUSED', expect.stringMatching(/No parcel is on its way/)]);
    const c = await claim(w);
    okd(await dispatch(w, c.id));
    okd(await fail(w, c.id));
    expect(why(await http().get(`${base(w)}/to-send.xlsx`))[2]).toMatch(/came back or is lost/);
  });

  it('an old file never decides about a newer parcel, also when neither has a tracking number', async () => {
    const w = await world();
    const c = await claim(w);
    const plain = { trackingNumber: undefined };
    okd(await dispatch(w, c.id, plain));
    const [old] = (await download(w, 'on-the-way.xlsx')).rows;
    okd(await fail(w, c.id));
    okd(await step(w, c.id, 'parcel', { failedParcel: 'RETURNED' }));
    okd(await dispatch(w, c.id, plain));
    const result = (over: object) => ({ ...old, [C.outcome]: 'Delivered', [C.outcomeOn]: shownDay(day()), ...over });
    const reasonFor = async (r: Record<string, unknown>) => {
      const p = okd(await upload(w, 'OUTCOME', [r])).body;
      return [p.counts.READY, p.rows[0].reasons.join()];
    };
    expect(await reasonFor(result({}))).toEqual([0, expect.stringMatching(/about parcel 1, but the latest .* parcel 2/)]);
    expect(await reasonFor(result({ 'Parcel number': '' }))).toEqual([0, expect.stringMatching(/parcel number is missing/i)]);
    const { 'Parcel number': _no, ...unnumbered } = result({});
    expect(await reasonFor(unnumbered)).toEqual([0, expect.stringMatching(/does not show which parcel/)]);
    // The newest file is fine.
    expect(await reasonFor({ ...(await download(w, 'on-the-way.xlsx')).rows[0], [C.outcome]: 'Delivered', [C.outcomeOn]: shownDay(day()) })).toEqual([1, '']);
  });

  it('a file without parcel numbers must agree on the tracking number and the day it was sent', async () => {
    const w = await world();
    const [a, b, c] = [await claim(w), await claim(w), await claim(w)];
    okd(await dispatch(w, a.id));
    okd(await dispatch(w, b.id));
    okd(await dispatch(w, c.id, { trackingNumber: undefined }));
    const line = (x: { id: string; name: string }, tracking: string, ago = 0) => ({ 'Claim ID': x.id, 'Outlet name': x.name, 'Tracking number': tracking, 'Sent on': shownDay(day(ago)), [C.outcome]: 'Delivered', [C.outcomeOn]: shownDay(day()), Note: '' });
    const p = okd(await upload(w, 'OUTCOME', [line(a, ''), line(b, '00123', 1), line(c, '')])).body;
    expect((p.rows as { status: string; reasons: string[] }[]).map((r) => [r.status, r.reasons.join()])).toEqual([
      ['REJECTED', expect.stringMatching(/tracking number 00123, not \(none\)/)],
      ['REJECTED', expect.stringMatching(/was sent on/)],
      ['READY', ''],
    ]);
    const { 'Sent on': _on, ...noDay } = line(c, '');
    expect(why(await upload(w, 'OUTCOME', [noDay]))).toEqual([422, 'REFUSED', expect.stringMatching(/no "Parcel number" column/)]);
  });

  it('sends the messages before it answers, because the server may be paused right after', async () => {
    const w = await world();
    const cs = [await claim(w), await claim(w), await claim(w), await claim(w), await claim(w)];
    const p = okd(await upload(w, 'DISPATCH', cs.map((c) => sent(c)))).body;
    const real = send.getMockImplementation()!;
    send.mockImplementation(async (m) => {
      await new Promise((r) => setTimeout(r, 60));
      return real(m);
    });
    try {
      okd(await confirm(w, p.id));
      expect((await messages(w)).map((m) => m.status)).toEqual(Array(5).fill('SENT'));
    } finally {
      send.mockImplementation(real);
    }
  });

  it('an outcome for an older parcel is refused by its tracking number', async () => {
    const w = await world();
    const c = await claim(w);
    okd(await dispatch(w, c.id));
    const p = okd(await upload(w, 'OUTCOME', [{ 'Claim ID': c.id, 'Outlet name': c.name, 'Parcel number': 1, 'Tracking number': 'OLD', [C.outcome]: 'Delivered', [C.outcomeOn]: shownDay(day()), Note: '' }])).body;
    expect(p.rows[0].reasons[0]).toMatch(/tracking number 00123, not OLD/);
    expect(why(await confirm(w, p.id))[2]).toMatch(/No row of this upload can be saved/);
  });

  it('goes on where it stopped: out of time, busy, or a crash before the results were kept', async () => {
    const w = await world();
    const cs = [await claim(w), await claim(w), await claim(w)];
    const p = okd(await upload(w, 'DISPATCH', cs.map((c) => sent(c)))).body;
    const service = app.get(SpinDeliveryUploadService);
    service.batchMs = 0;
    expect(okd(await confirm(w, p.id)).body).toMatchObject({ status: 'SAVING', remaining: 2, canConfirm: true, canDiscard: false });
    expect((await http().post(`${base(w)}/uploads/${p.id}/discard`)).status).toBe(409);
    service.batchMs = 40_000;

    // The next claim is saved, then the server "stops" before the upload hears of it.
    const crash = jest.spyOn(service as unknown as { keepResults: () => Promise<void> }, 'keepResults').mockRejectedValueOnce(new Error('stopped'));
    expect((await confirm(w, p.id)).status).toBe(500);
    crash.mockRestore();
    expect((await parcels(cs[2].id)).length).toBe(1);
    expect(okd(await http().get(`${base(w)}/uploads/${p.id}`)).body.remaining).toBe(2);
    expect(okd(await confirm(w, p.id)).body).toMatchObject({ status: 'CONFIRMED', counts: { SAVED: 3 } });
    expect((await Promise.all(cs.map((c) => parcels(c.id)))).map((x) => x.length)).toEqual([1, 1, 1]);
    // The first call had no time left to send: its message waits for the sweep.
    expect((await messages(w)).map((m) => [m.status, m.attempts]).sort()).toEqual([['QUEUED', 0], ['SENT', 1], ['SENT', 1]]);
    await pg.prisma.spinMessage.updateMany({ where: { campaignId: w.c.id }, data: { createdAt: fromNow(-HOUR) } });
    await app.get(SpinMessengerService).drain(10);
    expect([(await messages(w)).every((m) => m.status === 'SENT'), send.mock.calls.length]).toEqual([true, 3]);
  });

  it('outcomes are safe to repeat after a crash too', async () => {
    const w = await world();
    const c = await claim(w);
    okd(await dispatch(w, c.id));
    const p = okd(await upload(w, 'OUTCOME', [{ 'Claim ID': c.id, 'Outlet name': c.name, 'Parcel number': 1, [C.outcome]: 'Delivered', [C.outcomeOn]: shownDay(day()), Note: '' }])).body;
    const service = app.get(SpinDeliveryUploadService);
    const crash = jest.spyOn(service as unknown as { keepResults: () => Promise<void> }, 'keepResults').mockRejectedValueOnce(new Error('stopped'));
    expect((await confirm(w, p.id)).status).toBe(500);
    crash.mockRestore();
    expect(okd(await confirm(w, p.id)).body).toMatchObject({ status: 'CONFIRMED', counts: { SAVED: 1 } });
    expect((await changes(c.id)).filter((h) => h.action === 'DISPATCH_OUTCOME')).toHaveLength(1);
  });

  it('two confirms at once save each claim once; one odd fault does not stop the others', async () => {
    const w = await world();
    const cs = [await claim(w), await claim(w)];
    const p = okd(await upload(w, 'DISPATCH', cs.map((c) => sent(c)))).body;
    const both = await Promise.all([confirm(w, p.id), confirm(w, p.id)]);
    expect(both.map((r) => r.status)).toEqual([200, 200]);
    expect(okd(await http().get(`${base(w)}/uploads/${p.id}`)).body).toMatchObject({ status: 'CONFIRMED', counts: { SAVED: 2 } });
    expect([(await parcels(cs[0].id)).length, (await parcels(cs[1].id)).length]).toEqual([1, 1]);

    const more = [await claim(w), await claim(w)];
    const q = okd(await upload(w, 'DISPATCH', more.map((c) => sent(c)))).body;
    const odd = jest.spyOn(app.get(SpinDeliveryService), 'saveDispatch').mockRejectedValueOnce(new Error(`boom ${PAN}`));
    expect(okd(await confirm(w, q.id)).body).toMatchObject({ status: 'CONFIRMED', counts: { SAVED: 1, NOT_SAVED: 1 }, rows: [{ reasons: [expect.stringMatching(/technical problem/)] }, {}] });
    odd.mockRestore();
  });

  it('a busy server saves nothing and loses nothing', async () => {
    const w = await world();
    const c = await claim(w);
    const p = okd(await upload(w, 'DISPATCH', [sent(c)])).body;
    const free = holdStaffSlots(pg.prisma, 'all', true);
    expect(why(await confirm(w, p.id)).slice(0, 2)).toEqual([409, 'BUSY']);
    await free();
    expect(okd(await confirm(w, p.id)).body.counts.SAVED).toBe(1);
  });

  it('counts the saved rows whose outlet gets no message, also when the row was saved before a crash', async () => {
    const w = await world();
    const cs = [await claim(w), await claim(w, {}, { outletId: 'gone' })];
    const p = okd(await upload(w, 'DISPATCH', cs.map((c) => sent(c)))).body;
    expect(p.savedWithoutMessage).toBe(0);
    const crash = jest.spyOn(app.get(SpinDeliveryUploadService) as unknown as { keepResults: () => Promise<void> }, 'keepResults').mockRejectedValueOnce(new Error('stopped'));
    expect((await confirm(w, p.id)).status).toBe(500);
    crash.mockRestore();
    const done = okd(await confirm(w, p.id)).body;
    expect(done).toMatchObject({ savedWithoutMessage: 1, counts: { SAVED: 2 }, rows: [{ warnings: [] }, { warnings: [expect.stringMatching(/gets no message/)] }] });
    expect(JSON.stringify(done.rows)).not.toContain('noMessage');
  });

  it('the preview already says which outlets will get no message', async () => {
    const w = await world();
    const [fine, blocked] = [await claim(w), await claim(w, {}, { outletId: 'gone' })];
    const p = okd(await upload(w, 'DISPATCH', [sent(fine), sent(blocked), sent(blocked, { 'Claim ID': 'nope' })])).body;
    // Not an address warning: nothing to accept.
    expect(p).toMatchObject({ readyWithoutMessage: 1, warnings: [], rows: [{ warnings: [] }, { warnings: [expect.stringMatching(/will get no message/)] }, { warnings: [] }] });
    expect(JSON.stringify(p)).not.toContain('messageProblem');
    const done = okd(await confirm(w, p.id)).body;
    expect(done).toMatchObject({ readyWithoutMessage: 0, savedWithoutMessage: 1 });
    expect(done.rows[1].warnings).toHaveLength(1);
    expect(done).toMatchObject({ messagesHeld: 0, readyMessagesHeld: 0, messagesHeldReason: null });
  });

  it.each([
    ['the template is missing', {}, true, /"dispatched" template is not set/],
    ['WhatsApp is not set up', { dispatched: 'tpl-sent' }, false, /WhatsApp is not set up/],
  ])('when %s, the messages wait untried, the upload says so, and they go out later', async (_name, templates, on, reason) => {
    whatsapp = on;
    const w = await world({ campaign: { templates } });
    const cs = [await claim(w), await claim(w), await claim(w, {}, { outletId: 'gone' })];
    const waits = { warnings: [expect.stringMatching(reason)] };
    const never = { warnings: [expect.stringMatching(/no message/)] };
    const p = okd(await upload(w, 'DISPATCH', cs.map((c) => sent(c)))).body;
    expect(p).toMatchObject({ readyWithoutMessage: 1, readyMessagesHeld: 2, messagesHeld: 0, messagesHeldReason: expect.stringMatching(reason), warnings: [], rows: [waits, waits, never] });

    const done = okd(await confirm(w, p.id)).body;
    expect(done).toMatchObject({ status: 'CONFIRMED', counts: { SAVED: 3 }, savedWithoutMessage: 1, readyMessagesHeld: 0, messagesHeld: 2, messagesHeldReason: expect.stringMatching(reason), rows: [waits, waits, never] });
    expect(done.rows[2].warnings.join()).not.toMatch(reason);
    expect(send).not.toHaveBeenCalled();
    expect((await messages(w)).map((m) => [m.status, m.attempts, m.attemptedAt])).toEqual([['QUEUED', 0, null], ['QUEUED', 0, null]]);

    whatsapp = true;
    await pg.prisma.spinCampaign.update({ where: { id: w.c.id }, data: { templates: { dispatched: 'tpl-sent' } } });
    expect(await app.get(SpinMessengerService).sendWaiting('a', w.c.id, ['DISPATCHED'])).toEqual({ tried: 2, sent: 2, failed: 0 });
    const after = okd(await http().get(`${base(w)}/uploads/${p.id}`)).body;
    expect(after).toMatchObject({ savedWithoutMessage: 1, messagesHeld: 0, messagesHeldReason: null, rows: [{ warnings: [] }, { warnings: [] }, never] });
  });

  it('while a confirm runs, a read shows how far it is; a failed progress note stops nothing', async () => {
    const w = await world();
    const cs = [await claim(w), await claim(w), await claim(w)];
    const p = okd(await upload(w, 'DISPATCH', cs.map((c) => sent(c)))).body;
    const service = app.get(SpinDeliveryUploadService) as unknown as { keepMs: number; keepResults: () => Promise<void> };
    const delivery = app.get(SpinDeliveryService);
    const real = delivery.saveDispatch.bind(delivery);
    const seen: unknown[] = [];
    const save = jest.spyOn(delivery, 'saveDispatch').mockImplementation(async (...a) => {
      const { status, remaining, counts } = okd(await http().get(`${base(w)}/uploads/${p.id}?pageSize=1`)).body;
      seen.push([status, remaining, counts.SAVED]);
      return real(...a);
    });
    const keepMs = service.keepMs;
    service.keepMs = 0;
    const note = jest.spyOn(service, 'keepResults').mockRejectedValueOnce(new Error('away'));
    try {
      expect(okd(await confirm(w, p.id)).body).toMatchObject({ status: 'CONFIRMED', counts: { SAVED: 3 } });
    } finally {
      service.keepMs = keepMs;
      note.mockRestore();
      save.mockRestore();
    }
    expect(seen).toEqual([['SAVING', 3, 0], ['SAVING', 3, 0], ['SAVING', 1, 2]]);
  });

  it("a linked outlet's mobile that changed after the preview: not saved, with a plain reason", async () => {
    const w = await world();
    const id = `o${++n}`;
    await pg.prisma.outlet.create({ data: { id, clientId: 'a', outletTypeId: 'ot', outletCode: id, name: id, city: 'Pune', state: 'MH', phone: '9810000501' } });
    const [moved, same] = [await claim(w, {}, { outletId: id }), await claim(w)];
    const p = okd(await upload(w, 'DISPATCH', [sent(moved, { 'Recipient mobile': '9810000501' }), sent(same)])).body;
    expect(p).toMatchObject({ warnings: [], counts: { READY: 2 } });
    expect(JSON.stringify(p)).not.toContain('mobileHash');
    await pg.prisma.outlet.update({ where: { id }, data: { phone: '9810000502' } });
    const done = okd(await confirm(w, p.id)).body;
    expect(done).toMatchObject({ status: 'CONFIRMED', counts: { SAVED: 1, NOT_SAVED: 1 }, rows: [{ status: 'NOT_SAVED', reasons: [expect.stringMatching(/mobile number changed after the preview/)] }, { status: 'SAVED' }] });
    expect(await parcels(moved.id)).toHaveLength(0);
    expect((await row(moved.id)).fulfilmentStatus).not.toBe('DISPATCHED');
    expect(JSON.stringify((await pg.prisma.spinListUpload.findUniqueOrThrow({ where: { id: p.id } })).rows)).not.toContain('mobileHash');
  });

  it('a message already sent is not called waiting when the template is removed later', async () => {
    const w = await world();
    const c = await claim(w);
    const p = okd(await upload(w, 'DISPATCH', [sent(c)])).body;
    okd(await confirm(w, p.id));
    await pg.prisma.spinCampaign.update({ where: { id: w.c.id }, data: { templates: {} } });
    expect(okd(await http().get(`${base(w)}/uploads/${p.id}`)).body).toMatchObject({ messagesHeld: 0, messagesHeldReason: null, rows: [{ warnings: [] }] });
  });

  it('one gift: without a template the message waits untried, and the answer says why, also when repeated', async () => {
    const w = await world({ campaign: { templates: {} } });
    const c = await claim(w);
    const body = { requestKey: `key-${++n}-xxxx` };
    for (let i = 0; i < 2; i++) {
      expect(okd(await dispatch(w, c.id, body)).body.warnings).toEqual([expect.stringMatching(/message to the outlet waits.*"dispatched" template is not set/)]);
    }
    expect(send).not.toHaveBeenCalled();
    expect(await messages(w)).toMatchObject([{ status: 'QUEUED', attempts: 0, attemptedAt: null }]);
    const blocked = await claim(w, {}, { outletId: 'gone' });
    expect(okd(await dispatch(w, blocked.id)).body.warnings).toEqual([expect.stringMatching(/gets no message/)]);
  });

  it('a discard is in the history once, and the names, mobiles and addresses of the file are dropped', async () => {
    const w = await world();
    const [good, bad] = [await claim(w), await claim(w)];
    const p = okd(await upload(w, 'DISPATCH', [sent(good), sent(bad, { [C.on]: 'soon' })])).body;
    const kept = async () => JSON.stringify((await pg.prisma.spinListUpload.findUniqueOrThrow({ where: { id: p.id } })).rows);
    expect(await kept()).toContain('Main Rd');
    const discard = () => http().post(`${base(w)}/uploads/${p.id}/discard`);
    okd(await discard());
    okd(await discard());
    for (const secret of ['Main Rd', 'Asha', good.mobile, bad.mobile]) expect(await kept()).not.toContain(secret);
    const history = await pg.prisma.spinChange.findMany({ where: { ...w.scope, action: 'UPLOAD_DISCARD' } });
    expect(history).toMatchObject([{ entityType: 'UPLOAD', entityId: p.id, actorUserId: 'admin1', after: { uploadType: 'DISPATCH', fileName: 'sent.xlsx', rowsInFile: 2 } }]);
    // The screen still shows its rows and reasons; the file is refused.
    expect(okd(await http().get(`${base(w)}/uploads/${p.id}`)).body).toMatchObject({ status: 'DISCARDED', counts: { READY: 1, REJECTED: 1 }, rows: [{ outletName: good.name }, { reasons: [expect.stringMatching(/not a date/)] }] });
    expect(why(await http().get(`${base(w)}/uploads/${p.id}/rejected.xlsx`))).toEqual([422, 'REFUSED', expect.stringMatching(/was discarded/)]);
  });

  it('discard, wrong file, no file', async () => {
    const w = await world();
    const c = await claim(w);
    const p = okd(await upload(w, 'DISPATCH', [sent(c)])).body;
    expect(okd(await http().post(`${base(w)}/uploads/${p.id}/discard`)).body).toMatchObject({ status: 'DISCARDED', remaining: 0, canConfirm: false });
    expect((await confirm(w, p.id)).status).toBe(409);
    expect(why(await http().get(`${base(w)}/uploads/${p.id}/rejected.xlsx`))[2]).toMatch(/was discarded/);
    expect(why(await upload(w, 'OUTCOME', [sent(c)]))[2]).toMatch(/On the way/);
    expect(why(await http().post(`${base(w)}/uploads`).field('type', 'DISPATCH'))[0]).toBe(422);
    expect((await upload(w, 'X' as 'DISPATCH', [sent(c)])).status).toBe(400);
  });
});
