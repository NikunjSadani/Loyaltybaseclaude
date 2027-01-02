/**
 * Spin-the-Wheel, outlet side, over real HTTP: the real module, guards, validation and Prisma client on an in-memory
 * Postgres built by the real migration. Only storage, MSG91 and the JWT check are stand-ins. PGlite is ONE connection, so
 * this proves rules and SQL, not races: those are in test/spin-play-concurrency.e2e-spec.ts.
 */
import { CanActivate, ExecutionContext, Global, INestApplication, Injectable, Logger, Module, UnauthorizedException, ValidationPipe, VersioningType } from '@nestjs/common';
import { APP_FILTER, APP_GUARD, APP_INTERCEPTOR, Reflector } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import type { Prisma, SpinCampaign } from '@prisma/client';
import request from 'supertest';
import { AllExceptionsFilter } from '../../common/filters/all-exceptions.filter';
import { RolesGuard } from '../../common/guards/roles.guard';
import { TransformInterceptor } from '../../common/interceptors/transform.interceptor';
import { migrationSql, startPglitePrisma, type PglitePrisma } from '../../common/testing/pglite-prisma-testkit-spec';
import { Msg91Service } from '../../notifications/msg91.service';
import { NotificationsService } from '../../notifications/notifications.service';
import { PrismaService } from '../../prisma/prisma.service';
import { StorageService } from '../../storage/storage.service';
import { Readable } from 'node:stream';
import { inSpinSlot } from '../core/spin-gate';
import { DEFAULT_CONSENT_TEXT, sha256, SPIN_LIMITS, termsOf } from './play-rules';
import { SpinMessengerService } from './spin-messenger.service';
import { SpinPlayModule } from './spin-play.module';
import { SpinRateLimitService } from './spin-rate-limit.service';

jest.setTimeout(120_000);

const HOUR = 3_600_000;
const EDGE = 'edge-secret-for-tests';
const JPG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4, 5, 6, 7, 8]);
const PAN = 'ABCDE1234F';

let pg: PglitePrisma;
let app: INestApplication;
let http: ReturnType<INestApplication['getHttpServer']>;
let seq = 0;
const next = () => ++seq;
const mobileNo = () => `98${String(10_000_000 + next())}`;
const key = () => `request-key-${String(next()).padStart(8, '0')}`;

const files = new Map<string, { size: number; contentType: string }>();
const storage = {
  uploadFile: jest.fn(async (b: Buffer, k: string, contentType: string) => void files.set(k, { size: b.length, contentType })),
  copyFile: jest.fn(async (from: string, to: string) => void files.set(to, files.get(from)!)),
  statObject: jest.fn(async (k: string) => files.get(k) ?? null),
  deleteFile: jest.fn(async (k: string) => void files.delete(k)),
  openBoundedObject: jest.fn(async (k: string, max: number) => {
    const f = files.get(k);
    return f && f.size <= max ? { ...f, stream: Readable.from([Buffer.alloc(f.size, 1)]) } : null;
  }),
};
const msg91 = { isWhatsappConfigured: jest.fn(() => true), sendOtp: jest.fn(async (..._a: unknown[]) => ({ requestId: 'otp-1' })) };
const notifications = {
  sendTrackedWhatsappTemplate: jest.fn(async (_p: { phone: string; templateName: string; bodyValues: string[] }) => ({ receiptId: null, requestId: 'wa-1', error: null as string | null })),
};

/** Stands in for the JWT check: a login is the JSON in x-test-user. */
@Injectable()
class FakeJwtGuard implements CanActivate {
  constructor(private readonly reflector: Reflector) {}
  canActivate(c: ExecutionContext): boolean {
    if (this.reflector.getAllAndOverride<boolean>('isPublic', [c.getHandler(), c.getClass()])) return true;
    const req = c.switchToHttp().getRequest<{ headers: Record<string, string>; user?: unknown }>();
    if (!req.headers['x-test-user']) throw new UnauthorizedException();
    req.user = JSON.parse(req.headers['x-test-user']);
    return true;
  }
}

beforeAll(async () => {
  process.env.EDGE_SECRET = EDGE;
  delete process.env.FIXED_OTP;
  pg = await startPglitePrisma();
  const sql = (t: string) => pg.pool.query(t);
  const { rows: tables } = await sql(`SELECT tablename FROM pg_tables WHERE tablename LIKE 'spin\\_%'`);
  await sql(`DROP TABLE ${tables.map((t: { tablename: string }) => `"${t.tablename}"`).join(', ')} CASCADE`);
  const { rows: types } = await sql(`SELECT typname FROM pg_type WHERE typname LIKE 'Spin%' AND typtype = 'e'`);
  await sql(`DROP TYPE ${types.map((t: { typname: string }) => `"${t.typname}"`).join(', ')}`);
  await sql(migrationSql('20261225100100_spin_wheel_core'));
  await sql(migrationSql('20261227100000_spin_entry_terms_acceptance'));

  for (const [id, features] of Object.entries({
    a: { spinWheel: true },
    b: { spinWheel: true },
    only: { spinWheel: true, spinOnly: true },
    scr: { spinWheel: true, scratchCards: true, scratchOnly: true },
  })) {
    await pg.prisma.client.create({
      data: { id, internalName: id, status: 'ACTIVE', onboardedAt: new Date(), features, branding: {}, approvalHierarchy: {}, notifications: {}, invoicing: {}, wallet: {} },
    });
  }
  await pg.prisma.outletType.create({ data: { id: 'ot', code: 'R', name: 'Retail' } });

  @Global()
  @Module({
    providers: [
      { provide: PrismaService, useValue: pg.prisma },
      { provide: StorageService, useValue: storage },
      { provide: Msg91Service, useValue: msg91 },
      { provide: NotificationsService, useValue: notifications },
    ],
    exports: [PrismaService, StorageService, Msg91Service, NotificationsService],
  })
  class Outside {}
  const mod = await Test.createTestingModule({
    imports: [Outside, SpinPlayModule],
    providers: [
      { provide: APP_GUARD, useClass: FakeJwtGuard },
      { provide: APP_GUARD, useClass: RolesGuard },
      { provide: APP_FILTER, useClass: AllExceptionsFilter },
      { provide: APP_INTERCEPTOR, useClass: TransformInterceptor },
    ],
  }).compile();
  app = mod.createNestApplication();
  app.enableVersioning({ type: VersioningType.URI, defaultVersion: '1' });
  app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true, transformOptions: { enableImplicitConversion: true } }));
  await app.init();
  http = app.getHttpServer();
}, 240_000);

afterAll(async () => {
  delete process.env.EDGE_SECRET;
  await app?.close();
  await pg?.close();
}, 60_000);

beforeEach(() => {
  jest.clearAllMocks();
  msg91.isWhatsappConfigured.mockReturnValue(true);
});

// ── building blocks ─────────────────────────────────────────────────────────────────────────────────────────────────

interface World {
  c: SpinCampaign;
  scope: { clientId: string; campaignId: string };
  tierId: string;
  ruleId: string;
  gift: string;
  gift2: string;
  ip: string;
  entry(o?: Partial<Prisma.SpinEntryUncheckedCreateInput>): Promise<{ id: string; mobile: string }>;
}

async function world(o: { clientId?: string; campaign?: Partial<Prisma.SpinCampaignUncheckedCreateInput>; rule?: object; stock?: number } = {}): Promise<World> {
  const n = next();
  const clientId = o.clientId ?? 'a';
  const c = await pg.prisma.spinCampaign.create({
    data: {
      clientId,
      code: `camp-${n}`,
      name: `Campaign ${n}`,
      status: 'LIVE',
      startAt: new Date(Date.now() - HOUR),
      endAt: new Date(Date.now() + HOUR),
      templates: { otp: 'tpl-otp', claimSubmitted: 'tpl-claim' },
      look: { logoKey: 'spin-public/a/x/y/z.png', colours: { main: '#112233' }, secretNote: 'chance is 10%' },
      createdById: 'u',
      ...o.campaign,
    },
  });
  const scope = { clientId, campaignId: c.id };
  const tier = await pg.prisma.spinTier.create({ data: { ...scope, name: 'Gold', nameKey: 'GOLD' } });
  const rule = await pg.prisma.spinRule.create({ data: { ...scope, tierId: tier.id, zoneName: 'North', zoneKey: 'NORTH', winChanceBp: 10_000, cap: 5, ...o.rule } });
  const prize = (name: string) => pg.prisma.spinPrize.create({ data: { ...scope, tierId: tier.id, name, valuePaise: 250_000n, stock: o.stock ?? 5 } });
  const [gift, gift2] = [await prize('Mixer'), await prize('Fan')];
  return {
    c,
    scope,
    tierId: tier.id,
    ruleId: rule.id,
    gift: gift.id,
    gift2: gift2.id,
    ip: `10.0.${Math.floor(n / 200)}.${(n % 200) + 1}`,
    entry: (e = {}) => {
      const mobile = (e.mobile as string) ?? mobileNo();
      return pg.prisma.spinEntry.create({
        data: { ...scope, outletKey: `M:${mobile}`, name: 'Shop', mobile, tierId: tier.id, zoneName: 'North', zoneKey: 'NORTH', spinsTotal: 1, createdById: 'u', ...e },
      });
    },
  };
}

/** A registered outlet with a partner login, linked to a new entry. */
async function linked(w: World, o: { login?: boolean; kyc?: 'APPROVED' | 'PENDING_GIFSY' | null; panFile?: boolean } = {}) {
  const n = next();
  const { clientId } = w.scope;
  const phone = mobileNo();
  const user = await pg.prisma.user.create({ data: { clientId, phone, name: 'Asha', role: 'SSS', status: 'ACTIVE' } });
  const partner = await pg.prisma.channelPartner.create({
    data: { clientId, userId: o.login === false ? null : user.id, partnerCode: `P${n}`, businessName: 'Shop', ownerName: 'Asha Rao', phone, panNumber: PAN },
  });
  const outlet = await pg.prisma.outlet.create({
    data: { clientId, outletTypeId: 'ot', outletCode: `O${n}`, name: 'Shop', partnerId: partner.id, addressLine1: '1 Main Rd', city: 'Pune', state: 'MH', pincode: '411001' },
  });
  if (o.kyc) {
    const fileKey = `kyc/${clientId}/pan-${n}.pdf`;
    if (o.panFile !== false) files.set(fileKey, { size: 77, contentType: 'application/pdf' });
    await pg.prisma.kycSubmission.create({
      data: { userId: user.id, partnerId: partner.id, outletId: outlet.id, status: o.kyc, documents: { create: { documentType: 'PAN_CARD', fileKey, fileUrl: 'x' } } },
    });
  }
  const entry = await w.entry({ outletKey: `ID:O${n}`, outletCode: `O${n}`, outletId: outlet.id, partnerId: partner.id, mobile: phone });
  const login = { sub: user.id, role: 'SSS', clientId, phone, name: 'Asha' };
  return { user, partner, outlet, entry, login, phone };
}

const edge = (ip: string) => ({ 'x-edge-secret': EDGE, 'x-edge-client-ip': ip });
const base = (w: World) => `/v1/public/spin/campaigns/${w.c.code}`;
const post = (url: string, w: World, body: object = {}, headers: Record<string, string> = {}) =>
  request(http).post(url).set({ 'x-tenant-slug': w.c.clientId, ...edge(w.ip), ...headers }).send(body);
const get = (url: string, w: World, headers: Record<string, string> = {}) => request(http).get(url).set({ 'x-tenant-slug': w.c.clientId, ...headers });
const refused = (r: request.Response) => ({ status: r.status, code: r.body.details?.code });

async function otpFor(w: World, mobile: string): Promise<{ otpRef: string; otp: string }> {
  const r = await post(`${base(w)}/otp`, w, { mobile });
  expect(r.status).toBe(200);
  const row = await pg.prisma.otpCode.findUniqueOrThrow({ where: { id: r.body.data.otpRef } });
  return { otpRef: row.id, otp: row.code };
}

/** Signs in at the link door; returns the headers of the wheel session. */
async function signIn(w: World, mobile: string): Promise<{ cookie: string }> {
  const r = await post(`${base(w)}/otp/verify`, w, { mobile, ...(await otpFor(w, mobile)) });
  expect(r.status).toBe(200);
  return { cookie: r.headers['set-cookie'][0].split(';')[0] };
}

/** The terms of `w.c` as ticked on the page. */
const ticked = (w: World): { termsHash?: string } => ({ termsHash: termsOf(w.c).termsHash });
const spin = (w: World, id: string, h: Record<string, string>, requestKey = key(), terms = ticked(w)) => post(`${base(w)}/outlets/${id}/spin`, w, { requestKey, ...terms }, h);
const choose = (w: World, id: string, h: Record<string, string>, prizeId = w.gift) => post(`${base(w)}/outlets/${id}/gift`, w, { prizeId }, h);
const state = (w: World, id: string, h: Record<string, string>) => get(`${base(w)}/outlets/${id}`, w, h);
const FORM = { name: 'Asha Rao', address: '1 Main Road', panNumber: PAN };
function claim(w: World, id: string, h: Record<string, string>, version: number, fields: Record<string, string | undefined> = {}, photo: Buffer | null = JPG) {
  const r = request(http).post(`${base(w)}/outlets/${id}/claim`).set({ 'x-tenant-slug': w.c.clientId, ...h });
  for (const [k, v] of Object.entries({ ...FORM, version: String(version), ...ticked(w), ...fields })) if (v !== undefined) void r.field(k, v);
  if (photo) void r.attach('panPhoto', photo, { filename: 'pan.html', contentType: 'text/html' });
  return r;
}
const win = (entryId: string) => pg.prisma.spinWin.findUniqueOrThrow({ where: { entryId } });
/** The claim as submitted, without its own message: only then is a waiting "claim submitted" message still true. */
const submitted = (winId: string) => pg.prisma.spinWin.update({ where: { id: winId }, data: { claimStatus: 'SUBMITTED', claimantName: 'Asha', address: '1 Main Rd', panNumber: PAN, panImageKey: 'spin-private/x.jpg', submittedAt: new Date() } });
const stop = (w: World) => pg.prisma.spinCampaign.update({ where: { id: w.c.id }, data: { endAt: new Date(Date.now() - 1000) } });

type RunTx = (fn: unknown, options: unknown) => Promise<unknown>;
/** Replaces how the next transactions run, in order, while `during` runs; later ones are normal. */
async function withTx(next: Array<(real: RunTx, fn: unknown, options: unknown) => Promise<unknown>>, during: () => Promise<void>): Promise<void> {
  const db = pg.prisma as unknown as { $transaction: RunTx };
  const original = db.$transaction;
  const real: RunTx = (fn, options) => original.call(pg.prisma, fn, options);
  db.$transaction = (fn, options) => (next.shift() ?? ((r: RunTx) => r(fn, options)))(real, fn, options);
  try {
    await during();
  } finally {
    db.$transaction = original;
  }
}
const beforeNextTx = (change: () => Promise<unknown>, during: () => Promise<void>) =>
  withTx([async (real, fn, options) => (await change(), real(fn, options))], during);
const p2028 = (message: string) => Object.assign(new Error(message), { code: 'P2028' });
const LOST = 'Transaction API error: Transaction not found. Transaction ID is invalid';

/** An outlet that has won and spun everything. */
async function winner(w: World) {
  const e = await w.entry();
  const h = await signIn(w, e.mobile);
  expect((await spin(w, e.id, h)).body.data.result).toBe('WIN');
  return { e, h };
}

// ── tests ───────────────────────────────────────────────────────────────────────────────────────────────────────────

describe('campaign look', () => {
  it('shows exactly the public fields, uncached', async () => {
    const w = await world();
    const r = await get(base(w), w);
    expect(r.status).toBe(200);
    expect(r.headers['cache-control']).toBe('private, no-store');
    expect(Object.keys(r.body.data).sort()).toEqual(['code', 'endAt', 'look', 'message', 'name', 'startAt', 'state', 'terms', 'termsHash']);
    expect(Object.keys(r.body.data.look).sort()).toEqual(['backgroundKey', 'colours', 'labels', 'logoKey']);
    expect(JSON.stringify(r.body)).not.toContain('chance');
  });

  it('is not found for another client, a missing host, an unknown code and a draft', async () => {
    const w = await world();
    const draft = await world({ campaign: { status: 'DRAFT' } });
    for (const r of [
      await request(http).get(base(w)).set('x-tenant-slug', 'b'),
      await request(http).get(base(w)),
      await get('/v1/public/spin/campaigns/no-such-code', w),
      await get(base(draft), draft),
    ]) {
      expect(refused(r)).toEqual({ status: 404, code: 'CAMPAIGN_NOT_FOUND' });
    }
  });
});

describe('public images', () => {
  const file = `${'0'.repeat(8)}-1111-4111-8111-${'2'.repeat(12)}-logo.png`;
  const good = `spin-public/a/camp1/2026-12/${file}`;
  const pan = 'spin-private/a/camp1/pan/win1/photo.jpg';
  const at = (path: string, host: string | null = 'a') => {
    const r = request(http).get(`/v1/public/spin/images/${path}`);
    return host ? r.set('x-tenant-slug', host) : r;
  };
  beforeAll(() => {
    files.set(good, { size: 9, contentType: 'image/png' });
    files.set(`spin-public/b/camp1/2026-12/${file}`, { size: 9, contentType: 'image/png' });
    files.set(pan, { size: 9, contentType: 'image/jpeg' });
    files.set('kyc/a/2026-12/x/pan.jpg', { size: 9, contentType: 'image/jpeg' });
  });

  it('serves a wheel image of the client of the host, without a login, and lets it be cached', async () => {
    const r = await at(good);
    expect(r.status).toBe(200);
    expect(r.headers).toMatchObject({
      'content-type': 'image/png',
      'content-length': '9',
      'content-disposition': 'inline',
      'x-content-type-options': 'nosniff',
      'cache-control': 'public, max-age=31536000, immutable',
    });
    expect(r.body).toEqual(Buffer.alloc(9, 1));
  });

  const ATTACKS: Array<[string, string, (string | null)?]> = [
    ["another client's image", `spin-public/b/camp1/2026-12/${file}`],
    ['this image on another host', good, 'b'],
    ['no host', good, null],
    ['an unknown client', `spin-public/ghost/camp1/2026-12/${file}`, 'ghost'],
    ['a PAN photo', pan],
    ['a PAN photo, five parts', 'spin-private/a/camp1/pan/photo.jpg'],
    ['a KYC file, five parts', 'kyc/a/2026-12/x/pan.jpg'],
    ['encoded slashes', encodeURIComponent(good)],
    ['encoded slashes inside a part', 'spin-public/a/camp1/2026-12/..%2F..%2F..%2F..%2Fspin-private%2Fa%2Fcamp1%2Fpan%2Fwin1%2Fphoto.jpg'],
    ['double-encoded slashes', 'spin-public/a/camp1/2026-12/%252e%252e%252f%252e%252e%252fphoto.jpg'],
    ['encoded dot segments', 'spin-public/a/%2e%2e/2026-12/photo.jpg'],
    ['encoded single dot', `spin-public/a/%2e/2026-12/${file}`],
    ['a dot segment to another client', `spin-public/a%2F..%2Fb/camp1/2026-12/${file}`],
    ['backslashes', 'spin-public/a/camp1/2026-12/..%5C..%5Cphoto.jpg'],
    ['a null byte', `spin-public/a/camp1/2026-12/${file}%00.jpg`],
    ['a line break', `spin-public/a/camp1/2026-12/${file}%0A`],
    ['another prefix', `Spin-public/a/camp1/2026-12/${file}`],
    ['too few parts', `spin-public/a/${file}`],
    ['too many parts', `spin-public/a/camp1/2026-12/x/${file}`],
  ];
  it.each(ATTACKS)('404 before storage is touched: %s', async (_n, path, host = 'a') => {
    const r = await at(path, host);
    expect(r.status).toBe(404);
    expect(r.headers['cache-control'] ?? '').not.toContain('public');
    expect(storage.openBoundedObject).not.toHaveBeenCalled();
  });

  it('dot segments sent as they are never reach a private file', async () => {
    // supertest resolves "..", so this goes through a raw request.
    const { get: rawGet } = await import('node:http');
    const server = app.getHttpServer();
    await new Promise<void>((ok) => server.listen(0, ok));
    try {
      const status = await new Promise((ok, fail) =>
        rawGet(
          { port: server.address().port, path: `/v1/public/spin/images/spin-public/a/../../${pan}`, headers: { 'x-tenant-slug': 'a' } },
          (r) => (r.resume(), ok(r.statusCode)),
        ).on('error', fail),
      );
      expect(status).toBe(404);
      expect(storage.openBoundedObject).not.toHaveBeenCalled();
    } finally {
      await new Promise((ok) => server.close(ok));
    }
  });

  it('404, not cached, for a missing, too large or non-image file', async () => {
    const dir = 'spin-public/a/camp1/2026-12';
    files.set(`${dir}/page.png`, { size: 9, contentType: 'text/html' });
    files.set(`${dir}/pic.svg`, { size: 9, contentType: 'image/svg+xml' });
    files.set(`${dir}/big.png`, { size: 5 * 1024 * 1024 + 1, contentType: 'image/png' });
    for (const f of ['page.png', 'pic.svg', 'big.png', 'missing.png']) {
      const r = await at(`${dir}/${f}`);
      expect([f, r.status, r.headers['cache-control']]).toEqual([f, 404, 'private, no-store']);
    }
  });
});

describe('campaign states', () => {
  const CASES: Array<[string, Partial<Prisma.SpinCampaignUncheckedCreateInput>, string]> = [
    ['paused', { status: 'PAUSED' }, 'PAUSED'],
    ['not started', { startAt: new Date(Date.now() + HOUR / 2) }, 'NOT_STARTED'],
    ['past its end', { endAt: new Date(Date.now() - 1000) }, 'STOPPED'],
    ['paused and past its end', { status: 'PAUSED', endAt: new Date(Date.now() - 1000) }, 'STOPPED'],
    ['closed early', { status: 'CLOSED', closedAt: new Date() }, 'STOPPED'],
  ];

  it.each(CASES)('%s: the look page says so, no OTP is sent and nothing can be done at either door', async (_n, campaign, expected) => {
    const w = await world();
    const { entry, login } = await linked(w);
    const h = await signIn(w, entry.mobile);
    await pg.prisma.spinCampaign.update({ where: { id: w.c.id }, data: campaign });
    jest.clearAllMocks();

    expect((await get(base(w), w)).body.data.state).toBe(expected);
    const no = { status: 409, code: `CAMPAIGN_${expected}` };
    expect(refused(await post(`${base(w)}/mobile`, w, { mobile: entry.mobile }))).toEqual(no);
    expect(refused(await post(`${base(w)}/otp`, w, { mobile: entry.mobile }))).toEqual(no);
    expect(refused(await get(`${base(w)}/outlets`, w, h))).toEqual(no);
    expect(refused(await state(w, entry.id, h))).toEqual(no);
    expect(refused(await spin(w, entry.id, h))).toEqual(no);
    expect(refused(await choose(w, entry.id, h))).toEqual(no);
    expect(refused(await claim(w, entry.id, h, 0))).toEqual(no);
    const portal = { 'x-test-user': JSON.stringify(login) };
    expect(refused(await post(`/v1/spin/partner/outlets/${entry.id}/spin`, w, { requestKey: key(), ...ticked(w) }, portal))).toEqual(no);
    const listed = (await get('/v1/spin/partner/outlets', w, portal)).body.data.outlets;
    expect(listed.map((x: { campaign: { state: string } }) => x.campaign.state)).toEqual(expected === 'STOPPED' ? [] : [expected]);
    expect(msg91.sendOtp).not.toHaveBeenCalled();
    expect(await pg.prisma.spinPlay.count({ where: { entryId: entry.id } })).toBe(0);
  });

  it('switching the client wheel off pauses the link door and closes the portal door', async () => {
    const w = await world();
    const { entry, login } = await linked(w);
    const h = await signIn(w, entry.mobile);
    await pg.prisma.client.update({ where: { id: 'a' }, data: { features: {} } });
    try {
      expect((await get(base(w), w)).body.data.state).toBe('PAUSED');
      expect(refused(await spin(w, entry.id, h))).toEqual({ status: 409, code: 'CAMPAIGN_PAUSED' });
      expect((await get('/v1/spin/partner/outlets', w, { 'x-test-user': JSON.stringify(login) })).status).toBe(404);
    } finally {
      await pg.prisma.client.update({ where: { id: 'a' }, data: { features: { spinWheel: true } } });
    }
  });
});

describe('mobile and OTP', () => {
  it('tells an unlisted number at once and sends nothing', async () => {
    const w = await world();
    const e = await w.entry();
    expect((await post(`${base(w)}/mobile`, w, { mobile: `+91 ${e.mobile}` })).body.data).toEqual({ listed: true });
    for (const path of ['mobile', 'otp']) {
      expect(refused(await post(`${base(w)}/${path}`, w, { mobile: mobileNo() }))).toEqual({ status: 404, code: 'NOT_LISTED' });
    }
    expect(refused(await post(`${base(w)}/mobile`, w, { mobile: '12345' }))).toEqual({ status: 400, code: 'MOBILE_INVALID' });
    expect(msg91.sendOtp).not.toHaveBeenCalled();
    expect(await pg.prisma.otpCode.count({ where: { referenceId: w.c.id } })).toBe(0);
  });

  it('finds an outlet whose number is stored with spaces or a country code, and only by its current number', async () => {
    const w = await world();
    const { entry, user, partner, phone } = await linked(w);
    const typed = async (stored: string) => {
      await pg.prisma.user.update({ where: { id: user.id }, data: { phone: stored } });
      return (await post(`${base(w)}/mobile`, w, { mobile: phone })).status;
    };
    expect(await typed(`${phone.slice(0, 5)} ${phone.slice(5)}`)).toBe(200);
    expect(await typed(`+91-${phone}`)).toBe(200);
    // The login's number counts; the partner still has the old one, and so does the list.
    expect(partner.phone).toBe(phone);
    expect(entry.mobile).toBe(phone);
    expect(await typed(mobileNo())).toBe(404);
  });

  it('refuses every sign-in step when the visitor IP is missing or not stamped by our edge', async () => {
    const w = await world();
    const e = await w.entry();
    const ref = await otpFor(w, e.mobile);
    for (const bad of [{}, { 'x-edge-client-ip': '1.2.3.4' }, { 'x-edge-secret': 'wrong', 'x-edge-client-ip': '1.2.3.4' }, { 'x-edge-secret': EDGE }, edge('abc:def')]) {
      for (const [path, body] of [['mobile', { mobile: e.mobile }], ['otp', { mobile: e.mobile }], ['otp/verify', { mobile: e.mobile, ...ref }]] as const) {
        const r = await request(http).post(`${base(w)}/${path}`).set({ 'x-tenant-slug': 'a', ...bad }).send(body);
        expect(refused(r)).toEqual({ status: 503, code: 'VISITOR_IP_MISSING' });
      }
    }
  });

  it('limits unlisted look-ups per network; listed numbers do not use the allowance', async () => {
    const w = await world();
    const e = await w.entry();
    const { limit, windowMs } = SPIN_LIMITS.LOOKUP_IP;
    for (let i = 0; i < 3; i++) await post(`${base(w)}/mobile`, w, { mobile: e.mobile });
    const row = await pg.prisma.spinRateLimit.findFirstOrThrow({ where: { campaignId: w.c.id, scope: 'LOOKUP_IP' } });
    expect(row.count).toBe(0);
    expect(row.subject).toMatch(/^[0-9a-f]{64}$/);
    await pg.prisma.spinRateLimit.updateMany({ where: { campaignId: w.c.id, scope: 'LOOKUP_IP' }, data: { count: limit } });
    // The next window too, in case this one ends during the test.
    await pg.prisma.spinRateLimit.create({
      data: { ...w.scope, scope: 'LOOKUP_IP', subject: row.subject, windowStart: new Date(row.windowStart.getTime() + windowMs), count: limit },
    });
    const r = await post(`${base(w)}/mobile`, w, { mobile: e.mobile });
    expect(refused(r)).toEqual({ status: 429, code: 'TOO_MANY' });
    expect(r.body.details.retryAfterSeconds).toBeGreaterThan(0);
    // The OTP route cannot be used to go around it; another network is not affected.
    expect((await post(`${base(w)}/otp`, w, { mobile: e.mobile })).status).toBe(429);
    expect((await post(`${base(w)}/mobile`, w, { mobile: e.mobile }, edge('172.16.0.9'))).status).toBe(200);
  });

  it.each(['LOOKUP_CAMPAIGN', 'OTP_SEND_CAMPAIGN'] as const)('%s holds for the whole campaign', async (scope) => {
    const w = await world();
    const e = await w.entry();
    const { limit, windowMs } = SPIN_LIMITS[scope];
    const now = Date.now();
    for (const at of [now, now + windowMs]) {
      await pg.prisma.spinRateLimit.create({ data: { ...w.scope, scope, subject: '*', windowStart: new Date(Math.floor(at / windowMs) * windowMs), count: limit } });
    }
    expect(refused(await post(`${base(w)}/otp`, w, { mobile: e.mobile }))).toEqual({ status: 429, code: 'TOO_MANY' });
    expect(msg91.sendOtp).not.toHaveBeenCalled();
  });

  it('a second OTP must wait, but a stranger on another network cannot make the outlet wait or cancel its OTP', async () => {
    const w = await world();
    const e = await w.entry();
    const mine = await otpFor(w, e.mobile);
    expect(refused(await post(`${base(w)}/otp`, w, { mobile: e.mobile }))).toEqual({ status: 429, code: 'TOO_MANY' });
    const stranger = edge('172.16.0.10');
    const theirs = await post(`${base(w)}/otp`, w, { mobile: e.mobile }, stranger);
    expect(theirs.status).toBe(200);
    for (let i = 0; i < 5; i++) {
      const r = await post(`${base(w)}/otp/verify`, w, { mobile: e.mobile, otpRef: theirs.body.data.otpRef, otp: '000000' }, stranger);
      expect(refused(r)).toEqual({ status: 400, code: 'OTP_WRONG' });
      expect(r.body.details.attemptsLeft).toBe(4 - i);
    }
    expect(refused(await post(`${base(w)}/otp/verify`, w, { mobile: e.mobile, otpRef: theirs.body.data.otpRef, otp: '000000' }, stranger)).code).toBe('OTP_EXPIRED');
    expect((await post(`${base(w)}/otp/verify`, w, { mobile: e.mobile, ...mine })).status).toBe(200);
  });

  it('an OTP works once, only for its own campaign and mobile, and not after it expires', async () => {
    const w = await world();
    const other = await world();
    const e = await w.entry();
    const e2 = await w.entry();
    await other.entry({ mobile: e.mobile });
    const ref = await otpFor(w, e.mobile);
    const gone = { status: 400, code: 'OTP_EXPIRED' };
    const wrong = { status: 400, code: 'OTP_WRONG' };
    expect(refused(await post(`${base(other)}/otp/verify`, other, { mobile: e.mobile, ...ref }))).toEqual(wrong);
    expect(refused(await post(`${base(w)}/otp/verify`, w, { mobile: e2.mobile, ...ref }))).toEqual(wrong);
    expect((await pg.prisma.otpCode.findUniqueOrThrow({ where: { id: ref.otpRef } })).attempts).toBe(0);
    expect((await post(`${base(w)}/otp/verify`, w, { mobile: e.mobile, ...ref })).status).toBe(200);
    expect(refused(await post(`${base(w)}/otp/verify`, w, { mobile: e.mobile, ...ref }))).toEqual(gone);
    const late = await otpFor(w, e2.mobile);
    await pg.prisma.otpCode.update({ where: { id: late.otpRef }, data: { expiresAt: new Date(Date.now() - 1000) } });
    expect(refused(await post(`${base(w)}/otp/verify`, w, { mobile: e2.mobile, ...late }))).toEqual(gone);
  });

  it('strangers with an invented otpRef cannot use up the guesses of the outlet, not even from its own network', async () => {
    const w = await world();
    const e = await w.entry();
    const mine = await otpFor(w, e.mobile);
    for (const ip of ['172.16.1.1', '172.16.1.2', '172.16.1.3', w.ip]) {
      for (let i = 0; i < 11; i++) {
        const r = await post(`${base(w)}/otp/verify`, w, { mobile: e.mobile, otpRef: 'invented000001', otp: '000000' }, edge(ip));
        expect(r.body.details.code).toMatch(/^(OTP_WRONG|OTP_EXPIRED|TOO_MANY)$/);
      }
    }
    expect((await post(`${base(w)}/otp/verify`, w, { mobile: e.mobile, ...mine })).status).toBe(200);
  });

  it('an unknown otpRef, and one of another mobile, are answered exactly like a wrong code, up to the last answer', async () => {
    const w = await world();
    const [a, b, c] = [await w.entry(), await w.entry(), await w.entry()];
    const other = await otpFor(w, c.mobile);
    const nets = ['172.16.2.1', '172.16.2.2', '172.16.2.3'];
    const real = async () => (await post(`${base(w)}/otp`, w, { mobile: a.mobile }, edge('172.16.3.' + next() % 250))).body.data.otpRef as string;
    // Three refs each, so the limit of one mobile from one network is passed too.
    const refs = {
      real: [await real(), await real(), await real()],
      invented: ['invented00000a', 'invented00000b', 'invented00000c'],
    };
    const answers = async (mobile: string, list: string[], ip: string) => {
      const out: unknown[] = [];
      for (const otpRef of list) for (let i = 0; i < 6; i++) {
        const r = await post(`${base(w)}/otp/verify`, w, { mobile, otpRef, otp: '000000' }, edge(ip));
        const { retryAfterSeconds: _t, ...details } = r.body.details;
        out.push([r.status, details, details.code === 'TOO_MANY' ? '' : r.body.error]);
      }
      return out;
    };
    const expected = await answers(a.mobile, refs.real, nets[0]);
    expect(expected.slice(0, 6).map((x) => (x as [number, { code: string }])[1].code)).toEqual([...Array(5).fill('OTP_WRONG'), 'OTP_EXPIRED']);
    expect(JSON.stringify(expected)).toContain('TOO_MANY');
    expect(await answers(b.mobile, refs.invented, nets[1])).toEqual(expected);
    expect(await answers(b.mobile, [other.otpRef], nets[2])).toEqual(expected.slice(0, 6));
    expect((await pg.prisma.otpCode.findUniqueOrThrow({ where: { id: other.otpRef } })).attempts).toBe(0);
  });

  it('guesses with invented refs still count for the network', async () => {
    const w = await world();
    const e = await w.entry();
    const { limit, windowMs } = SPIN_LIMITS.OTP_GUESS_IP;
    const guess = async (mobile: string) => refused(await post(`${base(w)}/otp/verify`, w, { mobile, otpRef: `invented${1000 + next()}`, otp: '000000' })).code;
    expect(await guess(e.mobile)).toBe('OTP_WRONG');
    const row = await pg.prisma.spinRateLimit.findFirstOrThrow({ where: { campaignId: w.c.id, scope: 'OTP_GUESS_IP' } });
    expect(row.count).toBe(1);
    await pg.prisma.spinRateLimit.update({ where: { id: row.id }, data: { count: limit } });
    await pg.prisma.spinRateLimit.create({ data: { ...w.scope, scope: 'OTP_GUESS_IP', subject: row.subject, windowStart: new Date(row.windowStart.getTime() + windowMs), count: limit } });
    expect([await guess(e.mobile), await guess(mobileNo())]).toEqual(['TOO_MANY', 'TOO_MANY']);
  });

  it('when the campaign look-up limit trips: one loud alert without the visitor, and listed numbers get their look-up back', async () => {
    const w = await world();
    const e = await w.entry();
    const { limit, windowMs } = SPIN_LIMITS.LOOKUP_CAMPAIGN;
    const now = Date.now();
    for (const at of [now, now + windowMs]) {
      await pg.prisma.spinRateLimit.create({ data: { ...w.scope, scope: 'LOOKUP_CAMPAIGN', subject: '*', windowStart: new Date(Math.floor(at / windowMs) * windowMs), count: limit } });
    }
    const error = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    const used = async () => (await pg.prisma.spinRateLimit.findMany({ where: { campaignId: w.c.id, scope: 'LOOKUP_IP' } })).reduce((n, r) => n + r.count, 0);
    try {
      const listed = await post(`${base(w)}/mobile`, w, { mobile: e.mobile });
      expect(refused(listed)).toEqual({ status: 429, code: 'TOO_MANY' });
      expect(await used()).toBe(0);
      const unlisted = await post(`${base(w)}/mobile`, w, { mobile: mobileNo() });
      expect([unlisted.status, unlisted.body.details.code]).toEqual([listed.status, listed.body.details.code]);
      expect(await used()).toBe(1);
      const alerts = error.mock.calls.map(([m]) => String(m)).filter((m) => m.includes('ALERT'));
      expect(alerts).toHaveLength(1);
      expect(alerts[0]).toContain(w.c.id);
      expect(alerts[0]).toContain('LOOKUP_CAMPAIGN');
      expect(alerts[0]).not.toContain(e.mobile.slice(-4));
      expect(alerts[0]).not.toContain(w.ip);
    } finally {
      error.mockRestore();
    }
  });

  it('an error during the look-up gives the look-up back', async () => {
    const w = await world();
    const e = await w.entry();
    const real = pg.prisma.spinEntry.findMany;
    pg.prisma.spinEntry.findMany = (() => Promise.reject(new Error('down'))) as never;
    try {
      expect((await post(`${base(w)}/mobile`, w, { mobile: e.mobile })).status).toBe(500);
    } finally {
      pg.prisma.spinEntry.findMany = real;
    }
    const rows = await pg.prisma.spinRateLimit.findMany({ where: { campaignId: w.c.id } });
    expect(rows.map((r) => [r.scope, r.count]).sort()).toEqual([['LOOKUP_CAMPAIGN', 0], ['LOOKUP_IP', 0]]);
  });

  it('the 30-second wait also holds when a new counting window starts', async () => {
    const w = await world();
    const limits = app.get(SpinRateLimitService);
    const windowMs = 600_000;
    const edgeOfWindow = Math.floor(Date.now() / windowMs) * windowMs;
    const take = (offset: number) =>
      limits.take({ ...w.scope, scope: 'OTP_SEND_MOBILE', subject: 'm|n', limit: 4, windowMs, coolOffMs: 30_000 }, new Date(edgeOfWindow + offset)).then(() => 'OK', (e) => e.code);
    expect(await take(-5_000)).toBe('OK');
    expect(await take(5_000)).toBe('TOO_MANY');
    expect(await take(26_000)).toBe('OK');
    await limits.cleanUp();
    expect(await take(30_000)).toBe('TOO_MANY');
  });

  it('a refused resend writes no message row, also when the OTP cannot be sent', async () => {
    const w = await world();
    const e = await w.entry();
    msg91.isWhatsappConfigured.mockReturnValue(false);
    expect(refused(await post(`${base(w)}/otp`, w, { mobile: e.mobile }))).toEqual({ status: 503, code: 'OTP_NOT_AVAILABLE' });
    expect(refused(await post(`${base(w)}/otp`, w, { mobile: e.mobile }))).toEqual({ status: 429, code: 'TOO_MANY' });
    expect(await pg.prisma.spinMessage.count({ where: { campaignId: w.c.id } })).toBe(1);
  });

  it('records a missing configuration and a failed send, without the number, the OTP or the provider text', async () => {
    const w = await world();
    const e = await w.entry();
    msg91.isWhatsappConfigured.mockReturnValue(false);
    expect(refused(await post(`${base(w)}/otp`, w, { mobile: e.mobile }))).toEqual({ status: 503, code: 'OTP_NOT_AVAILABLE' });
    msg91.isWhatsappConfigured.mockReturnValue(true);
    msg91.sendOtp.mockRejectedValueOnce(new Error(`bad number 91${e.mobile}`));
    const r = await post(`${base(w)}/otp`, w, { mobile: e.mobile }, edge('172.16.0.11'));
    expect(refused(r)).toEqual({ status: 502, code: 'OTP_NOT_SENT' });
    expect(JSON.stringify(r.body)).not.toContain(e.mobile);
    const rows = await pg.prisma.spinMessage.findMany({ where: { campaignId: w.c.id }, orderBy: { createdAt: 'asc' } });
    expect(rows.map((m) => m.status)).toEqual(['NOT_CONFIGURED', 'FAILED']);
    expect(JSON.stringify(rows)).not.toContain(e.mobile);
    expect(await pg.prisma.otpCode.count({ where: { referenceId: w.c.id, expiresAt: { gt: new Date() } } })).toBe(0);
  });
});

describe('wheel session', () => {
  it('the cookie is locked down, only its hash is stored, and it lasts 12 hours', async () => {
    const w = await world();
    const e = await w.entry();
    const r = await post(`${base(w)}/otp/verify`, w, { mobile: e.mobile, ...(await otpFor(w, e.mobile)) });
    expect(r.headers['set-cookie']).toEqual([
      expect.stringMatching(new RegExp(`^spin_session=[A-Za-z0-9_-]{43}; Path=/api/public/spin/campaigns/${w.c.code}; Max-Age=43200; HttpOnly; SameSite=Strict$`)),
    ]);
    expect(Object.keys(r.body.data).sort()).toEqual(['sessionExpiresAt', 'verified']);
    const s = await pg.prisma.spinSession.findFirstOrThrow({ where: { campaignId: w.c.id } });
    const token = r.headers['set-cookie'][0].slice(13, 56);
    expect(JSON.stringify([s, r.body])).not.toContain(token);
    expect(Math.abs(s.expiresAt.getTime() - Date.now() - 12 * HOUR)).toBeLessThan(60_000);
    expect(JSON.stringify(s)).not.toContain(w.ip);
  });

  it('no session, a bad one, an expired one, a logged-out one, another campaign and another client are all refused', async () => {
    const w = await world();
    const e = await w.entry();
    const other = await world();
    const oe = await other.entry({ mobile: e.mobile });
    const h = await signIn(w, e.mobile);
    const no = { status: 401, code: 'SESSION_ENDED' };
    const all = async (x: World, id: string, hd: Record<string, string>) => [
      await get(`${base(x)}/outlets`, x, hd),
      await state(x, id, hd),
      await spin(x, id, hd),
      await choose(x, id, hd),
      await claim(x, id, hd, 0),
    ];
    for (const r of [
      ...(await all(w, e.id, {})),
      ...(await all(w, e.id, { cookie: `spin_session=${'x'.repeat(43)}` })),
      ...(await all(other, oe.id, h)),
    ]) {
      expect(refused(r)).toEqual(no);
    }
    // Same code at another client.
    const twin = await world({ clientId: 'b', campaign: { code: w.c.code } });
    expect(refused(await get(`${base(twin)}/outlets`, twin, h))).toEqual(no);

    await pg.prisma.spinSession.updateMany({ where: { campaignId: w.c.id }, data: { expiresAt: new Date(Date.now() - 1000) } });
    for (const r of await all(w, e.id, h)) expect(refused(r)).toEqual(no);

    await pg.prisma.spinSession.updateMany({ where: { campaignId: w.c.id }, data: { expiresAt: new Date(Date.now() + HOUR) } });
    expect((await get(`${base(w)}/outlets`, w, h)).status).toBe(200);
    const out = await post(`${base(w)}/logout`, w, {}, h);
    expect(out.headers['set-cookie'][0]).toContain('Max-Age=0');
    for (const r of await all(w, e.id, h)) expect(refused(r)).toEqual(no);
    expect(await pg.prisma.spinPlay.count({ where: { entryId: { in: [e.id, oe.id] } } })).toBe(0);
  });

  it('is not a login for the portal', async () => {
    const w = await world();
    const e = await w.entry();
    const h = await signIn(w, e.mobile);
    expect((await get('/v1/spin/partner/outlets', w, h)).status).toBe(401);
  });

  it('a changed mobile stops the next read and every write, and ends the session', async () => {
    const w = await world();
    const { entry, user } = await linked(w);
    const h = await signIn(w, entry.mobile);
    await pg.prisma.user.update({ where: { id: user.id }, data: { phone: mobileNo() } });
    const no = { status: 404, code: 'OUTLET_NOT_FOUND' };
    expect(refused(await state(w, entry.id, h))).toEqual(no);
    expect(refused(await spin(w, entry.id, h))).toEqual(no);
    expect(refused(await choose(w, entry.id, h))).toEqual(no);
    expect(refused(await claim(w, entry.id, h, 0))).toEqual(no);
    expect((await get(`${base(w)}/outlets`, w, h)).status).toBe(401);
    expect((await pg.prisma.spinSession.findFirstOrThrow({ where: { campaignId: w.c.id } })).revokedReason).toBe('MOBILE_CHANGED');
  });

  it("another outlet's entry is refused on every route, and one mobile sees all its own outlets", async () => {
    const w = await world();
    const mobile = mobileNo();
    const mine = await w.entry({ mobile, outletKey: `ID:X${next()}`, outletCode: 'X1', name: 'A shop' });
    const mine2 = await w.entry({ mobile, outletKey: `ID:X${next()}`, outletCode: 'X2', name: 'B shop' });
    const theirs = await w.entry();
    const h = await signIn(w, mobile);
    const list = await get(`${base(w)}/outlets`, w, h);
    expect(list.body.data.outlets.map((o: { entryId: string }) => o.entryId)).toEqual([mine.id, mine2.id]);
    expect(Object.keys(list.body.data.outlets[0]).sort()).toEqual(['entryId', 'outletCode', 'outletName', 'spinsRemaining', 'step', 'termsAccepted', 'tierName']);
    for (const r of [await state(w, theirs.id, h), await spin(w, theirs.id, h), await choose(w, theirs.id, h), await claim(w, theirs.id, h, 0)]) {
      expect(refused(r)).toEqual({ status: 404, code: 'OUTLET_NOT_FOUND' });
    }
  });
});

describe('portal door', () => {
  const as = (login: object, extra: Record<string, string> = {}) => ({ 'x-test-user': JSON.stringify(login), ...extra });
  const url = (id: string, action = '') => `/v1/spin/partner/outlets/${id}${action}`;

  it('needs a partner login of this client', async () => {
    const w = await world();
    const { entry, login } = await linked(w);
    expect((await get('/v1/spin/partner/outlets', w)).status).toBe(401);
    for (const role of ['CLIENT_ADMIN', 'SALES_ISR', 'GIFSY_ADMIN', 'GIFSY_STAFF', 'ZONAL_ADMIN', 'MIS_USER']) {
      expect((await get(url(entry.id), w, as({ ...login, role, assumed: true }))).status).toBe(403);
    }
    // An assumed Gifsy admin passes the role check but may still not act as an outlet; without a brand it is a 400.
    const gifsy = { ...login, role: 'GIFSY_ADMIN' };
    expect(refused(await post(url(entry.id, '/spin'), w, { requestKey: key(), ...ticked(w) }, as({ ...gifsy, assumed: true })))).toEqual({ status: 403, code: 'PARTNER_ONLY' });
    expect((await get(url(entry.id), w, as(gifsy))).status).toBe(400);
    // The same person's id at another client reaches nothing.
    expect(refused(await get(url(entry.id), w, as({ ...login, clientId: 'b' })))).toEqual({ status: 404, code: 'OUTLET_NOT_FOUND' });
  });

  it('lists the partner outlets, and both doors use the same spins', async () => {
    const w = await world();
    const { entry, login } = await linked(w);
    const list = await get('/v1/spin/partner/outlets', w, as(login));
    expect(list.body.data.outlets.map((o: { entryId: string }) => o.entryId)).toEqual([entry.id]);
    expect(Object.keys(list.body.data.outlets[0]).sort()).toEqual(['campaign', 'entryId', 'outletCode', 'outletName', 'spinsRemaining', 'step', 'termsAccepted', 'tierName']);
    const k = key();
    const first = await post(url(entry.id, '/spin'), w, { requestKey: k, ...ticked(w) }, as(login));
    expect(first.body.data.result).toBe('WIN');
    const h = await signIn(w, entry.mobile);
    expect((await spin(w, entry.id, h, k)).body.data).toEqual(first.body.data);
    expect(refused(await spin(w, entry.id, h))).toEqual({ status: 409, code: 'NO_SPINS' });
    const play = await pg.prisma.spinPlay.findFirstOrThrow({ where: { entryId: entry.id } });
    expect(play).toMatchObject({ door: 'PORTAL', actorUserId: login.sub, sessionId: null });
  });

  it("refuses another partner's outlet on every route, and a made-up active-partner header", async () => {
    const w = await world();
    const mine = await linked(w);
    const theirs = await linked(w);
    const h = as(mine.login);
    const no = { status: 404, code: 'OUTLET_NOT_FOUND' };
    expect(refused(await get(url(theirs.entry.id), w, h))).toEqual(no);
    expect(refused(await post(url(theirs.entry.id, '/spin'), w, { requestKey: key(), ...ticked(w) }, h))).toEqual(no);
    expect(refused(await post(url(theirs.entry.id, '/gift'), w, { prizeId: w.gift }, h))).toEqual(no);
    expect(refused(await request(http).post(url(theirs.entry.id, '/claim')).set(h).field({ ...FORM, version: '0', ...ticked(w) }).attach('panPhoto', JPG, 'a.jpg'))).toEqual(no);
    const forged = as(mine.login, { 'x-active-partner-id': theirs.partner.id });
    expect(refused(await get(url(theirs.entry.id), w, forged))).toEqual({ status: 403, code: 'OUTLET_FORBIDDEN' });
  });

  it('refuses a login made before the mobile changed, and clients that use only the link', async () => {
    const w = await world();
    const { entry, login } = await linked(w);
    const old = as({ ...login, phone: mobileNo() });
    expect(refused(await post(url(entry.id, '/spin'), w, { requestKey: key(), ...ticked(w) }, old))).toEqual({ status: 404, code: 'OUTLET_NOT_FOUND' });
    expect(refused(await get('/v1/spin/partner/outlets', w, old))).toEqual({ status: 403, code: 'MOBILE_CHANGED' });
    for (const clientId of ['only', 'scr']) {
      expect(refused(await get('/v1/spin/partner/outlets', w, as({ ...login, clientId })))).toEqual({ status: 403, code: 'LINK_ONLY' });
    }
  });
});

describe("the owner's other shops in the portal list", () => {
  const LIST = '/v1/spin/partner/outlets';
  type Row = { entryId: string; step: string; campaign: { endAt: string } };
  type Lists = { outlets: Row[]; others: { partnerId: string; entries: Row[] }[] };
  const headers = (login: object, activePartner?: string) => ({ 'x-test-user': JSON.stringify(login), ...(activePartner ? { 'x-active-partner-id': activePartner } : {}) });

  /** An owner with a login, and a maker of further shops: each has its own partner without a login, by default in the same group. */
  async function owner(w: World, o: { grouped?: boolean } = {}) {
    const own = await linked(w);
    const parent = () => pg.prisma.channelPartner.create({ data: { clientId: 'a', partnerCode: `G${next()}`, businessName: 'Group', ownerName: 'Asha', phone: mobileNo(), isParent: true } });
    const groupId = o.grouped === false ? null : (await parent()).id;
    if (groupId) await pg.prisma.channelPartner.update({ where: { id: own.partner.id }, data: { groupId } });
    const shop = async (partner: Partial<Prisma.ChannelPartnerUncheckedCreateInput> = {}, outlet: Partial<Prisma.OutletUncheckedCreateInput> = {}, entry: Partial<Prisma.SpinEntryUncheckedCreateInput> = {}) => {
      const p = await pg.prisma.channelPartner.create({
        data: { clientId: 'a', userId: null, partnerCode: `P${next()}`, businessName: 'Shop', ownerName: 'Asha', phone: own.phone, groupId, ...partner },
      });
      return { partner: p, ...(await outletOf(p.id, outlet, entry)) };
    };
    const outletOf = async (partnerId: string, outlet: Partial<Prisma.OutletUncheckedCreateInput> = {}, entry: Partial<Prisma.SpinEntryUncheckedCreateInput> = {}) => {
      const code = `S${next()}`;
      const out = await pg.prisma.outlet.create({ data: { clientId: 'a', outletTypeId: 'ot', outletCode: code, name: 'Shop', city: 'Pune', state: 'MH', partnerId, ...outlet } });
      return { outletId: out.id, entry: await w.entry({ outletKey: `ID:${code}`, outletCode: code, outletId: out.id, mobile: own.phone, ...entry }) };
    };
    const lists = async (activePartner?: string): Promise<Lists> => {
      const r = await get(LIST, w, headers(own.login, activePartner));
      expect(r.status).toBe(200);
      return r.body.data as Lists;
    };
    return { ...own, groupId, parent, shop, outletOf, lists };
  }
  const steps = (l: Lists) => Object.fromEntries(l.others.map((o) => [o.partnerId, o.entries.map((e) => [e.entryId, e.step])]));

  it('shows each other shop with its step, in rows like the own ones, and switching swaps the lists', async () => {
    const w = await world({ stock: 20, rule: { cap: 20 } });
    const o = await owner(w);
    const [choosing, claiming, spinning] = [await o.shop(), await o.shop(), await o.shop()];
    const second = await o.outletOf(choosing.partner.id, {}, { name: 'Z second' });
    // The owner plays there after switching.
    for (const s of [choosing, claiming]) expect((await post(`${LIST}/${s.entry.id}/spin`, w, { requestKey: key(), ...ticked(w) }, headers(o.login, s.partner.id))).body.data.result).toBe('WIN');
    expect((await post(`${LIST}/${claiming.entry.id}/gift`, w, { prizeId: w.gift }, headers(o.login, claiming.partner.id))).status).toBe(200);

    const own = await o.lists();
    expect(Object.keys(own).sort()).toEqual(['others', 'outlets']);
    expect(own.outlets.map((r) => r.entryId)).toEqual([o.entry.id]);
    expect(steps(own)).toEqual({
      [choosing.partner.id]: [[choosing.entry.id, 'CHOOSE_GIFT'], [second.entry.id, 'SPIN']],
      [claiming.partner.id]: [[claiming.entry.id, 'CLAIM']],
      [spinning.partner.id]: [[spinning.entry.id, 'SPIN']],
    });
    for (const other of own.others) {
      expect(Object.keys(other).sort()).toEqual(['entries', 'partnerId']);
      for (const e of other.entries) {
        expect(Object.keys(e).sort()).toEqual(Object.keys(own.outlets[0]).sort());
        expect(e.campaign).toEqual(own.outlets[0].campaign);
      }
    }
    const wins = await pg.prisma.spinWin.findMany({ where: { campaignId: w.c.id } });
    for (const secret of ['Mixer', 'Fan', w.gift, 'chanceBp', 'lossReason', 'chance is', PAN, o.phone, ...wins.map((x) => x.id)]) expect(JSON.stringify(own)).not.toContain(secret);

    const switched = await o.lists(choosing.partner.id);
    expect(switched.outlets).toEqual(own.others.find((x) => x.partnerId === choosing.partner.id)!.entries);
    expect(switched.others.find((x) => x.partnerId === o.partner.id)!.entries).toEqual(own.outlets);
    expect(switched.others.map((x) => x.partnerId).sort()).toEqual([o.partner.id, claiming.partner.id, spinning.partner.id].sort());
  });

  it('leaves out every shop this login cannot operate, or cannot act for now', async () => {
    const w = await world();
    const o = await owner(w);
    const good = await o.shop();
    const elsewhere = await world({ clientId: 'b' });
    const otherUser = await pg.prisma.user.create({ data: { clientId: 'a', phone: mobileNo(), name: 'B', role: 'SSS', status: 'ACTIVE' } });
    await o.shop({ groupId: (await o.parent()).id }); // another group
    await o.shop({ groupId: null }); // no group
    await o.shop({ phone: mobileNo() }); // another phone
    await o.shop({ userId: otherUser.id }); // has a login of its own
    await o.shop({ deletedAt: new Date() });
    await o.shop({}, { isActive: false });
    await o.shop({}, { deletedAt: new Date() });
    await o.outletOf(good.partner.id, { isActive: false }); // beside an active one
    await o.outletOf(good.partner.id, { deletedAt: new Date() });
    // Another client, with everything else the same.
    const foreign = await pg.prisma.channelPartner.create({ data: { clientId: 'b', userId: null, partnerCode: `P${next()}`, businessName: 'S', ownerName: 'A', phone: o.phone, groupId: o.groupId } });
    const foreignOutlet = await pg.prisma.outlet.create({ data: { clientId: 'b', outletTypeId: 'ot', outletCode: `S${next()}`, name: 'S', city: 'Pune', state: 'MH', partnerId: foreign.id } });
    await elsewhere.entry({ outletKey: `ID:${foreignOutlet.outletCode}`, outletCode: foreignOutlet.outletCode, outletId: foreignOutlet.id, mobile: o.phone });
    // Operable, but nothing open: no entry, and only a campaign that has ended.
    await pg.prisma.spinEntry.delete({ where: { id: (await o.shop()).entry.id } });
    const ended = await world({ campaign: { endAt: new Date(Date.now() - 1000) } });
    const late = await o.shop();
    await pg.prisma.spinEntry.delete({ where: { id: late.entry.id } });
    await ended.entry({ outletKey: 'ID:ENDED1', outletCode: 'ENDED1', outletId: late.outletId, mobile: o.phone });

    const l = await o.lists();
    expect(l.outlets.map((r) => r.entryId)).toEqual([o.entry.id]);
    expect(steps(l)).toEqual({ [good.partner.id]: [[good.entry.id, 'SPIN']] });
  });

  it('a mobile that does not match hides only that shop, and the refusal for the active one stays', async () => {
    const w = await world();
    const o = await owner(w);
    // The operable rule compares the last 10 digits as text; the wheel refuses a number that is not a valid mobile.
    const odd = await o.shop({ phone: `99${o.phone}` });
    const good = await o.shop();
    expect(steps(await o.lists())).toEqual({ [good.partner.id]: [[good.entry.id, 'SPIN']] });
    expect(refused(await get(LIST, w, headers(o.login, odd.partner.id)))).toEqual({ status: 403, code: 'MOBILE_CHANGED' });
  });

  it('is empty for an owner with one shop, at the cost of one small read, and for a login without a partner', async () => {
    const w = await world();
    const o = await owner(w, { grouped: false });
    const reads = jest.spyOn(pg.pool, 'query');
    expect((await o.lists()).others).toEqual([]);
    const partnerReads = reads.mock.calls.filter((c) => JSON.stringify(c[0]).includes('FROM \\\"public\\\".\\\"channel_partners'));
    reads.mockRestore();
    // Active partner, its phone for the mobile check, and the one new read.
    expect(partnerReads).toHaveLength(3);

    const phone = mobileNo();
    const lone = await pg.prisma.user.create({ data: { clientId: 'a', phone, name: 'P', role: 'SSS', status: 'ACTIVE' } });
    await pg.prisma.channelPartner.create({ data: { clientId: 'a', partnerCode: `G${next()}`, businessName: 'Group', ownerName: 'P', phone, isParent: true } });
    const r = await get(LIST, w, headers({ sub: lone.id, role: 'SSS', clientId: 'a', phone, name: 'P' }));
    expect([r.status, r.body.data]).toEqual([200, { outlets: [], others: [] }]);
  });

  it('being listed gives no rights: another shop still needs the switch on every route', async () => {
    const w = await world();
    const o = await owner(w);
    const s = await o.shop();
    expect(steps(await o.lists())).toEqual({ [s.partner.id]: [[s.entry.id, 'SPIN']] });
    const h = headers(o.login);
    const no = { status: 404, code: 'OUTLET_NOT_FOUND' };
    expect(refused(await get(`${LIST}/${s.entry.id}`, w, h))).toEqual(no);
    expect(refused(await post(`${LIST}/${s.entry.id}/spin`, w, { requestKey: key(), ...ticked(w) }, h))).toEqual(no);
    expect(refused(await post(`${LIST}/${s.entry.id}/gift`, w, { prizeId: w.gift }, h))).toEqual(no);
    expect(refused(await request(http).post(`${LIST}/${s.entry.id}/claim`).set(h).field({ ...FORM, version: '0', ...ticked(w) }).attach('panPhoto', JPG, 'a.jpg'))).toEqual(no);
    expect(await pg.prisma.spinPlay.count({ where: { entryId: s.entry.id } })).toBe(0);
    expect((await post(`${LIST}/${s.entry.id}/spin`, w, { requestKey: key(), ...ticked(w) }, headers(o.login, s.partner.id))).status).toBe(200);
  });
});

describe('the step in the outlet lists', () => {
  it('both doors give every outlet the step of its own page, for own outlets only, and nothing about the gift', async () => {
    const w = await world({ stock: 20, rule: { cap: 20 } });
    const { login, partner, phone, entry: spinning } = await linked(w);
    const portal = { 'x-test-user': JSON.stringify(login) };
    const shop = async (name: string, e: Partial<Prisma.SpinEntryUncheckedCreateInput> = {}) => {
      const code = `S${next()}`;
      const outlet = await pg.prisma.outlet.create({ data: { clientId: 'a', outletTypeId: 'ot', outletCode: code, name, city: 'Pune', state: 'MH', partnerId: partner.id } });
      return w.entry({ outletKey: `ID:${code}`, outletCode: code, outletId: outlet.id, mobile: phone, name, ...e });
    };
    const h = await signIn(w, phone);
    const listUrls = [[`${base(w)}/outlets`, h], ['/v1/spin/partner/outlets', portal]] as const;
    const lists = async () => {
      const queries = jest.spyOn(pg.pool, 'query');
      const seen: { rows: { entryId: string; step: string }[]; text: string; queries: number }[] = [];
      for (const [url, headers] of listUrls) {
        queries.mockClear();
        const r = await get(url, w, headers);
        expect(r.status).toBe(200);
        seen.push({ rows: r.body.data.outlets, text: JSON.stringify(r.body.data.outlets), queries: queries.mock.calls.length });
      }
      queries.mockRestore();
      return seen;
    };
    const few = await lists();

    const expected: Record<string, string> = { [spinning.id]: 'SPIN' };
    const add = async (step: string, e: { id: string }, spins: number, more: () => Promise<unknown> = async () => undefined) => {
      for (let i = 0; i < spins; i++) expect((await spin(w, e.id, h)).status).toBe(200);
      await more();
      expected[e.id] = step;
    };
    const take = async (id: string) => expect((await choose(w, id, h)).status).toBe(200);
    const send = async (id: string) => {
      await take(id);
      expect((await claim(w, id, h, (await win(id)).version)).status).toBe(200);
    };
    const set = async (id: string, data: Prisma.SpinWinUncheckedUpdateInput) => pg.prisma.spinWin.update({ where: { entryId: id }, data });
    const [won, lost, choosing, claiming, sent, back, cancelled] = [
      await shop('Won, spins left', { spinsTotal: 2 }),
      await shop('Lost', { winChanceBp: 0 }),
      await shop('Must choose'),
      await shop('Must send details'),
      await shop('Sent'),
      await shop('Sent back'),
      await shop('Cancelled'),
    ];
    await add('SPIN', won, 1);
    await add('FINISHED', lost, 1);
    await add('CHOOSE_GIFT', choosing, 1);
    await add('CLAIM', claiming, 1, () => take(claiming.id));
    await add('THANK_YOU', sent, 1, () => send(sent.id));
    await add('CLAIM', back, 1, async () => (await send(back.id), await set(back.id, { claimStatus: 'SENT_BACK', sentBackReason: 'Photo not clear' })));
    await add('CLOSED', cancelled, 1, async () => (await take(cancelled.id), await set(cancelled.id, { claimStatus: 'CANCELLED', cancelledAt: new Date(), cancelReason: 'Not genuine' })));
    const stranger = await linked(w); // same campaign, another partner

    const many = await lists();
    const wins = await pg.prisma.spinWin.findMany({ where: { campaignId: w.c.id } });
    expect(wins).toHaveLength(6);
    for (const [i, list] of many.entries()) {
      expect(Object.fromEntries(list.rows.map((o) => [o.entryId, o.step]))).toEqual(expected);
      expect(list.text).not.toContain(stranger.entry.id);
      for (const secret of ['Mixer', 'Fan', w.gift, w.gift2, 'Photo not clear', 'Not genuine', 'chanceBp', 'lossReason', 'chance is', PAN, ...wins.map((x) => x.id)]) expect(list.text).not.toContain(secret);
      const extra = i === 1 ? ['campaign'] : [];
      for (const o of list.rows) expect(Object.keys(o).sort()).toEqual([...extra, 'entryId', 'outletCode', 'outletName', 'spinsRemaining', 'step', 'termsAccepted', 'tierName']);
      expect(few[i].queries).toBeGreaterThan(0);
      // Eight outlets cost what one does, but for the links Prisma loads only when a win exists.
      expect(list.queries).toBeLessThanOrEqual(few[i].queries + 1);
    }
    for (const id of Object.keys(expected)) {
      expect((await state(w, id, h)).body.data.step).toBe(expected[id]);
      expect((await get(`/v1/spin/partner/outlets/${id}`, w, portal)).body.data.step).toBe(expected[id]);
    }
    // The stranger's own lists hold only its own outlet.
    const theirs = await get('/v1/spin/partner/outlets', w, { 'x-test-user': JSON.stringify(stranger.login) });
    expect(theirs.body.data.outlets.map((o: { entryId: string; step: string }) => [o.entryId, o.step])).toEqual([[stranger.entry.id, 'SPIN']]);
  });
});

describe('terms and conditions', () => {
  const PORTAL = '/v1/spin/partner/outlets';
  const entryOf = (id: string) => pg.prisma.spinEntry.findUniqueOrThrow({ where: { id } });
  const change = (w: World, data: Prisma.SpinCampaignUpdateInput) => pg.prisma.spinCampaign.update({ where: { id: w.c.id }, data });

  it('are the terms of the campaign and then the PAN sentence, its own or the default one', async () => {
    const own = await world({ campaign: { terms: ' One gift.\nNo cash. ', consentText: ' My PAN line. ' } });
    const standard = await world({ campaign: { terms: 'One gift.', consentText: ' ' } });
    expect(DEFAULT_CONSENT_TEXT).toBe('If you win, your PAN number and PAN card photo will be used to check and deliver your prize and to meet tax rules.');
    for (const [w, text] of [[own, 'One gift.\nNo cash.\n\nMy PAN line.'], [standard, `One gift.\n\n${DEFAULT_CONSENT_TEXT}`]] as const) {
      expect((await get(base(w), w)).body.data).toMatchObject({ terms: text, termsHash: sha256(text) });
    }
  });

  it.each(['LINK', 'PORTAL'])('%s: no spin without the tick; one tick is remembered at both doors', async (door) => {
    const w = await world({ campaign: { terms: 'Rules.' } });
    const { entry, login, phone } = await linked(w);
    await pg.prisma.spinEntry.update({ where: { id: entry.id }, data: { spinsTotal: 4 } });
    const h = await signIn(w, phone);
    const portal = { 'x-test-user': JSON.stringify(login) };
    const doors = { LINK: [`${base(w)}/outlets`, h], PORTAL: [PORTAL, portal] } as const;
    const [url, headers] = doors[door as 'LINK' | 'PORTAL'];
    const go = (terms: object, u: string = url, hd: Record<string, string> = headers) => post(`${u}/${entry.id}/spin`, w, { requestKey: key(), ...terms }, hd);
    const accepted = async () => {
      const seen: boolean[] = [];
      for (const [u, hd] of Object.values(doors)) seen.push((await get(u, w, hd)).body.data.outlets[0].termsAccepted);
      return seen;
    };

    const none = await go({});
    expect(none.status).toBe(409);
    expect(none.body.details).toEqual({ code: 'TERMS_NOT_ACCEPTED', ...termsOf(w.c) });
    expect(refused(await go({ termsHash: sha256('other') }))).toEqual({ status: 409, code: 'TERMS_CHANGED' });
    expect((await go({ termsHash: 'short' })).status).toBe(400);
    expect(await entryOf(entry.id)).toMatchObject({ spinsUsed: 0, termsHash: null, termsAcceptedAt: null });
    expect(await pg.prisma.spinPlay.count({ where: { entryId: entry.id } })).toBe(0);
    expect(await accepted()).toEqual([false, false]);

    expect((await go(ticked(w))).status).toBe(200);
    const first = await entryOf(entry.id);
    const play = await pg.prisma.spinPlay.findFirstOrThrow({ where: { entryId: entry.id } });
    expect(first).toMatchObject({ spinsUsed: 1, termsHash: ticked(w).termsHash, termsAcceptedAt: play.playedAt });
    expect(await accepted()).toEqual([true, true]);
    for (const [u, hd] of Object.values(doors)) expect((await go({}, u, hd)).status).toBe(200);
    expect((await go(ticked(w))).status).toBe(200);
    expect(await entryOf(entry.id)).toMatchObject({ spinsUsed: 4, termsAcceptedAt: first.termsAcceptedAt });
  });

  it('changed terms ask again and save nothing, also when they change just before the lock', async () => {
    const w = await world({ campaign: { terms: 'Rules.' } });
    const e = await w.entry({ spinsTotal: 3 });
    const h = await signIn(w, e.mobile);
    expect((await spin(w, e.id, h)).status).toBe(200);
    const before = await entryOf(e.id);
    const now = `New rules.\n\n${DEFAULT_CONSENT_TEXT}`;
    await beforeNextTx(() => change(w, { terms: 'New rules.' }), async () => {
      const r = await spin(w, e.id, h);
      expect(r.status).toBe(409);
      expect(r.body.details).toEqual({ code: 'TERMS_CHANGED', terms: now, termsHash: sha256(now) });
      expect(r.body.error).toContain('changed');
    });
    expect(refused(await spin(w, e.id, h, key(), {}))).toEqual({ status: 409, code: 'TERMS_CHANGED' });
    expect((await get(`${base(w)}/outlets`, w, h)).body.data.outlets[0].termsAccepted).toBe(false);
    expect(await entryOf(e.id)).toEqual(before);
    expect((await spin(w, e.id, h, key(), { termsHash: sha256(now) })).status).toBe(200);
    expect((await entryOf(e.id)).termsHash).toBe(sha256(now));
    // The first spin was made under the old terms: that acceptance stays provable.
    const kept = await pg.prisma.spinChange.findMany({ where: { campaignId: w.c.id, action: 'TERMS_REPLACED' } });
    expect(kept).toHaveLength(1);
    expect(kept[0]).toMatchObject({ entityType: 'ENTRY', entityId: e.id, before: { termsHash: before.termsHash, termsMobile: e.mobile, termsAcceptedAt: before.termsAcceptedAt!.toISOString() }, after: { termsHash: sha256(now) } });
  });

  it("another outlet's tick never counts: same owner, same text, or another client", async () => {
    const w = await world({ campaign: { terms: 'Rules.' } });
    const mobile = mobileNo();
    const shop = (code: string) => w.entry({ mobile, outletKey: `ID:${code}`, outletCode: code, name: code });
    const [one, two] = [await shop('T1'), await shop('T2')];
    const h = await signIn(w, mobile);
    expect((await spin(w, one.id, h)).status).toBe(200);
    expect((await get(`${base(w)}/outlets`, w, h)).body.data.outlets.map((o: { termsAccepted: boolean }) => o.termsAccepted)).toEqual([true, false]);
    expect(refused(await spin(w, two.id, h, key(), {}))).toEqual({ status: 409, code: 'TERMS_NOT_ACCEPTED' });

    const other = await world({ clientId: 'b', campaign: { terms: 'Rules.' } });
    const theirs = await other.entry({ mobile });
    expect(refused(await spin(other, theirs.id, await signIn(other, mobile), key(), {}))).toEqual({ status: 409, code: 'TERMS_NOT_ACCEPTED' });
    for (const id of [two.id, theirs.id]) expect(await entryOf(id)).toMatchObject({ spinsUsed: 0, termsHash: null });
  });

  it('a repeated spin gets its saved result although the terms changed in between, and accepts nothing', async () => {
    const w = await world({ campaign: { terms: 'Rules.' } });
    const e = await w.entry({ spinsTotal: 2 });
    const h = await signIn(w, e.mobile);
    const k = key();
    const first = await spin(w, e.id, h, k);
    expect(first.status).toBe(200);
    const before = await entryOf(e.id);
    await change(w, { terms: 'New rules.' });
    for (const terms of [ticked(w), {}, { termsHash: sha256('other') }]) expect((await spin(w, e.id, h, k, terms)).body.data).toEqual(first.body.data);
    expect(await entryOf(e.id)).toEqual(before);
  });

  describe('belong to the person who ticked: a new mobile must tick for itself', () => {
    const portalOf = (login: object) => ({ 'x-test-user': JSON.stringify(login) });
    /** One way in: its list address, and the headers for a mobile. */
    type Way = { url: (w: World) => string; headers: (w: World, mobile: string) => Promise<Record<string, string>> };
    const link: Way = { url: (w) => `${base(w)}/outlets`, headers: signIn };
    const accepted = async (w: World, way: Way, h: Record<string, string>) => (await get(way.url(w), w, h)).body.data.outlets[0].termsAccepted;
    const send = (w: World, way: Way, id: string, h: Record<string, string>, terms: object) =>
      request(http).post(`${way.url(w)}/${id}/claim`).set({ 'x-tenant-slug': w.c.clientId, ...h }).field({ ...FORM, version: '1', ...terms }).attach('panPhoto', JPG, 'a.jpg');

    /** Spins and chooses with the first mobile, changes it, then claims with the new one. */
    async function changesHands(w: World, way: Way, e: { id: string; mobile: string }, to: (mobile: string) => Promise<unknown>) {
      const old = await way.headers(w, e.mobile);
      const k = key();
      const first = await post(`${way.url(w)}/${e.id}/spin`, w, { requestKey: k, ...ticked(w) }, old);
      expect(first.body.data.result).toBe('WIN');
      expect((await post(`${way.url(w)}/${e.id}/gift`, w, { prizeId: w.gift }, old)).status).toBe(200);
      expect(await accepted(w, way, old)).toBe(true);
      const at = new Date(Date.now() - 10 * 60_000);
      const before = await pg.prisma.spinEntry.update({ where: { id: e.id }, data: { termsAcceptedAt: at } });
      expect(before).toMatchObject({ termsMobile: e.mobile, termsHash: ticked(w).termsHash });

      const mobile = mobileNo();
      await to(mobile);
      const h = await way.headers(w, mobile);
      expect(await accepted(w, way, h)).toBe(false);
      const no = await send(w, way, e.id, h, {});
      expect(no.body.details).toEqual({ code: 'TERMS_NOT_ACCEPTED', ...termsOf(w.c) });
      expect((await post(`${way.url(w)}/${e.id}/spin`, w, { requestKey: k }, h)).body.data).toEqual(first.body.data);
      expect((await entryOf(e.id)).termsMobile).toBe(e.mobile);
      expect(await win(e.id)).toMatchObject({ claimStatus: 'CHOSEN', consentAt: null });

      expect((await send(w, way, e.id, h, ticked(w))).status).toBe(200);
      const after = await entryOf(e.id);
      const saved = await win(e.id);
      expect(after).toMatchObject({ termsMobile: mobile, termsHash: before.termsHash, termsAcceptedAt: saved.submittedAt });
      expect(after.termsAcceptedAt!.getTime()).toBeGreaterThan(at.getTime());
      expect(saved).toMatchObject({ consentAt: after.termsAcceptedAt, consentText: termsOf(w.c).terms });
      expect(await accepted(w, way, h)).toBe(true);
      expect(await pg.prisma.spinChange.findFirstOrThrow({ where: { entityId: e.id, action: 'TERMS_REPLACED' } })).toMatchObject({ before: { termsMobile: e.mobile, termsAcceptedAt: at.toISOString() }, after: { termsMobile: mobile } });
    }

    it.each(['link', 'portal'])('a registered outlet, through the %s', async (door) => {
      const w = await world({ campaign: { terms: 'Rules.' } });
      const { entry, user, login } = await linked(w);
      const portal: Way = { url: () => PORTAL, headers: async (_w, phone) => portalOf({ ...login, phone }) };
      await changesHands(w, door === 'link' ? link : portal, entry, (phone) => pg.prisma.user.update({ where: { id: user.id }, data: { phone } }));
    });

    it('an outlet that is not registered, when its listed mobile is changed', async () => {
      const w = await world({ campaign: { terms: 'Rules.' } });
      const e = await w.entry();
      await changesHands(w, link, e, (mobile) => pg.prisma.spinEntry.update({ where: { id: e.id }, data: { mobile, outletKey: `M:${mobile}` } }));
    });

    it('the next spin asks too, and the same mobile written differently does not', async () => {
      const w = await world({ campaign: { terms: 'Rules.' } });
      const { entry, user, login, phone } = await linked(w);
      await pg.prisma.spinEntry.update({ where: { id: entry.id }, data: { spinsTotal: 4 } });
      const go = (as: string, terms: object) => post(`${PORTAL}/${entry.id}/spin`, w, { requestKey: key(), ...terms }, portalOf({ ...login, phone: as }));
      expect((await go(phone, ticked(w))).status).toBe(200);
      for (const written of [`${phone.slice(0, 5)} ${phone.slice(5)}`, `+91-${phone}`]) {
        await pg.prisma.user.update({ where: { id: user.id }, data: { phone: written } });
        expect((await get(PORTAL, w, portalOf({ ...login, phone: written }))).body.data.outlets[0].termsAccepted).toBe(true);
        expect((await go(written, {})).status).toBe(200);
      }
      const before = await entryOf(entry.id);
      expect(before).toMatchObject({ spinsUsed: 3, termsMobile: phone });

      const mobile = mobileNo();
      await pg.prisma.user.update({ where: { id: user.id }, data: { phone: mobile } });
      expect(refused(await go(mobile, {}))).toEqual({ status: 409, code: 'TERMS_NOT_ACCEPTED' });
      expect(await entryOf(entry.id)).toEqual(before);
      expect((await go(mobile, ticked(w))).status).toBe(200);
      expect((await entryOf(entry.id)).termsMobile).toBe(mobile);
    });
  });

  it('choosing a gift needs no tick', async () => {
    const w = await world({ campaign: { terms: 'Rules.' } });
    const { e, h } = await winner(w);
    await change(w, { terms: 'New rules.' });
    expect((await choose(w, e.id, h)).status).toBe(200);
  });
});

describe('spin', () => {
  it('the same key returns the saved result and writes nothing, also after the stop', async () => {
    const w = await world();
    const e = await w.entry({ spinsTotal: 3 });
    const h = await signIn(w, e.mobile);
    const k = key();
    const first = await spin(w, e.id, h, k);
    expect(first.body.data).toEqual({ result: 'WIN', spinNumber: 1, spinsTotal: 3, spinsRemaining: 2, hasWon: true });
    const [a, b] = await Promise.all([spin(w, e.id, h, k), spin(w, e.id, h, k)]);
    expect([a.body.data, b.body.data]).toEqual([first.body.data, first.body.data]);
    await stop(w);
    expect((await spin(w, e.id, h, k)).body.data).toEqual(first.body.data);
    expect(refused(await spin(w, e.id, h))).toEqual({ status: 409, code: 'CAMPAIGN_STOPPED' });
    expect(await pg.prisma.spinPlay.count({ where: { entryId: e.id } })).toBe(1);
  });

  it('two first requests with one key at once make one spin', async () => {
    const w = await world();
    const e = await w.entry({ spinsTotal: 3 });
    const h = await signIn(w, e.mobile);
    const k = key();
    const rs = await Promise.all([spin(w, e.id, h, k), spin(w, e.id, h, k), spin(w, e.id, h, k)]);
    expect(new Set(rs.map((r) => JSON.stringify(r.body.data))).size).toBe(1);
    expect(await pg.prisma.spinEntry.findUniqueOrThrow({ where: { id: e.id } })).toMatchObject({ spinsUsed: 1 });
  });

  it("a key never shows another entry's result, even for the same visitor", async () => {
    const w = await world({ rule: { cap: 1 } });
    const mobile = mobileNo();
    const one = await w.entry({ mobile, outletKey: `ID:K${next()}`, outletCode: 'K1' });
    const two = await w.entry({ mobile, outletKey: `ID:K${next()}`, outletCode: 'K2' });
    const h = await signIn(w, mobile);
    const k = key();
    expect((await spin(w, one.id, h, k)).body.data.result).toBe('WIN');
    expect((await spin(w, two.id, h, k)).body.data.result).toBe('LOSE');
    expect(await pg.prisma.spinPlay.count({ where: { requestKey: k } })).toBe(2);
  });

  it('after a win every spin loses, cap and stock stay as they are, and the answer does not say why', async () => {
    const w = await world();
    const e = await w.entry({ spinsTotal: 3 });
    const h = await signIn(w, e.mobile);
    await spin(w, e.id, h);
    const r = await spin(w, e.id, h);
    expect(r.body.data).toEqual({ result: 'LOSE', spinNumber: 2, spinsTotal: 3, spinsRemaining: 1, hasWon: true });
    const play = await pg.prisma.spinPlay.findFirstOrThrow({ where: { entryId: e.id, seq: 2 } });
    expect(play).toMatchObject({ forcedLoss: true, lossReason: 'ALREADY_WON' });
    expect((await pg.prisma.spinRule.findUniqueOrThrow({ where: { id: w.ruleId } })).winners).toBe(1);
  });

  it('chance 0, a full cap and no free gift all give the same answer; the reason is stored only', async () => {
    const answers: unknown[] = [];
    const reasons: unknown[] = [];
    for (const o of [{ rule: { winChanceBp: 0 } }, { rule: { cap: 0 } }, { stock: 0 }]) {
      const w = await world(o);
      const e = await w.entry();
      const h = await signIn(w, e.mobile);
      answers.push((await spin(w, e.id, h)).body);
      reasons.push((await pg.prisma.spinPlay.findFirstOrThrow({ where: { entryId: e.id } })).lossReason);
      expect((await state(w, e.id, h)).body.data).toMatchObject({ step: 'FINISHED', hasWon: false, gifts: null, claim: null });
    }
    expect(reasons).toEqual(['CHANCE', 'CAP_FULL', 'NO_STOCK']);
    expect(answers[1]).toEqual(answers[0]);
    expect(answers[2]).toEqual(answers[0]);
    expect(Object.keys((answers[0] as { data: object }).data).sort()).toEqual(['hasWon', 'result', 'spinNumber', 'spinsRemaining', 'spinsTotal']);
  });

  it("the outlet's own chance wins over the rule, 0 included", async () => {
    const w = await world();
    const e = await w.entry({ winChanceBp: 0 });
    expect((await spin(w, e.id, await signIn(w, e.mobile))).body.data.result).toBe('LOSE');
  });

  it('an unchosen winner keeps its gift: the last free unit cannot be won again', async () => {
    const w = await world({ stock: 1 }); // two gifts, one unit each
    const results: string[] = [];
    for (let i = 0; i < 3; i++) {
      const e = await w.entry();
      results.push((await spin(w, e.id, await signIn(w, e.mobile))).body.data.result);
    }
    expect(results).toEqual(['WIN', 'WIN', 'LOSE']);
  });

  it('the state answer brings back the spins of this outlet only, at both doors, with nothing but number and result', async () => {
    const w = await world();
    const { entry, login } = await linked(w);
    await pg.prisma.spinEntry.update({ where: { id: entry.id }, data: { spinsTotal: 4 } });
    const h = await signIn(w, entry.mobile);
    const portal = { 'x-test-user': JSON.stringify(login) };
    const portalUrl = `/v1/spin/partner/outlets/${entry.id}`;
    expect((await state(w, entry.id, h)).body.data.spins).toEqual([]);
    const answers = [await spin(w, entry.id, h), await post(`${portalUrl}/spin`, w, { requestKey: key(), ...ticked(w) }, portal), await spin(w, entry.id, h)].map((r) => r.body.data);
    const other = await winner(w);

    const seen = await state(w, entry.id, await signIn({ ...w, ip: '172.16.4.1' }, entry.mobile)); // a new sign-in
    expect(seen.body.data.spins).toEqual(answers.map(({ spinNumber, result }) => ({ spinNumber, result })));
    expect(JSON.stringify(seen.body.data.spins)).toBe('[{"spinNumber":1,"result":"WIN"},{"spinNumber":2,"result":"LOSE"},{"spinNumber":3,"result":"LOSE"}]');
    expect((await get(portalUrl, w, portal)).body.data.spins).toEqual(seen.body.data.spins);
    expect((await state(w, other.e.id, other.h)).body.data.spins).toEqual([{ spinNumber: 1, result: 'WIN' }]);
    // Another outlet's history is not reachable at either door.
    const no = { status: 404, code: 'OUTLET_NOT_FOUND' };
    const refusals = [await state(w, entry.id, other.h), await state(w, other.e.id, h), await get(`/v1/spin/partner/outlets/${other.e.id}`, w, portal)];
    for (const r of refusals) {
      expect(refused(r)).toEqual(no);
      expect(JSON.stringify(r.body)).not.toContain('spinNumber');
    }
  });

  it('the win stores the tier name as it is after the locks, not as it was before them', async () => {
    const w = await world();
    const e = await w.entry();
    const h = await signIn(w, e.mobile);
    await beforeNextTx(() => pg.prisma.spinTier.update({ where: { id: w.tierId }, data: { name: 'Platinum' } }), async () => {
      expect((await spin(w, e.id, h)).body.data.result).toBe('WIN');
    });
    expect((await win(e.id)).tierName).toBe('Platinum');
  });

  it('rejects a missing or odd key', async () => {
    const w = await world();
    const e = await w.entry();
    const h = await signIn(w, e.mobile);
    for (const body of [{}, { requestKey: 'short' }, { requestKey: `${'a'.repeat(20)}'` }, { requestKey: key(), result: 'WIN' }]) {
      expect((await post(`${base(w)}/outlets/${e.id}/spin`, w, body, h)).status).toBe(400);
    }
  });
});

describe('database slots', () => {
  it('everything outlets do that may wait for a staff lock needs a slot of their own client; reads and other clients go on', async () => {
    const [w, other] = [await world(), await world({ clientId: 'b' })];
    const spinner = await w.entry({ spinsTotal: 2 });
    const h = await signIn(w, spinner.mobile);
    const [chooser, claimer] = [await winner(w), await winner(w)];
    expect((await choose(w, claimer.e.id, claimer.h)).status).toBe(200);
    const verifier = await w.entry();
    const otp = await otpFor(w, verifier.mobile);
    const elsewhere = await other.entry();
    const elsewhereLogin = await signIn(other, elsewhere.mobile);

    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    const holders = [1, 2].map(() => inSpinSlot(pg.prisma, { lane: 'OUTLET', clientId: 'a' }, 1_000, () => held));
    const done: string[] = [];
    const go = (name: string, r: PromiseLike<request.Response>) => Promise.resolve(r).then((x) => (done.push(name), x.status));
    const waiting = [
      go('spin', spin(w, spinner.id, h)),
      go('gift', choose(w, chooser.e.id, chooser.h)),
      go('claim', claim(w, claimer.e.id, claimer.h, (await win(claimer.e.id)).version)),
      go('mobile', post(`${base(w)}/mobile`, w, { mobile: verifier.mobile })),
      go('verify', post(`${base(w)}/otp/verify`, w, { mobile: verifier.mobile, ...otp })),
    ];
    try {
      expect((await spin(other, elsewhere.id, elsewhereLogin)).status).toBe(200);
      expect((await state(w, spinner.id, h)).status).toBe(200);
      await new Promise((r) => setTimeout(r, 300));
      expect(done).toEqual([]);
    } finally {
      release();
      await Promise.all(holders);
    }
    expect(await Promise.all(waiting)).toEqual([200, 200, 200, 200, 200]);
  });
});

describe('gift choice', () => {
  const reserved = async (id: string) => (await pg.prisma.spinPrize.findUniqueOrThrow({ where: { id } })).reserved;

  it('opens when no spins remain, reserves one unit, swaps, and repeats harmlessly', async () => {
    const w = await world();
    const e = await w.entry({ spinsTotal: 2 });
    const h = await signIn(w, e.mobile);
    expect(refused(await choose(w, e.id, h))).toEqual({ status: 409, code: 'NO_WIN' });
    await spin(w, e.id, h);
    expect(refused(await choose(w, e.id, h))).toEqual({ status: 409, code: 'SPINS_REMAIN' });
    expect((await state(w, e.id, h)).body.data).toMatchObject({ step: 'SPIN', hasWon: true, gifts: null, claim: null });
    await spin(w, e.id, h);

    const s = (await state(w, e.id, h)).body.data;
    expect(s.step).toBe('CHOOSE_GIFT');
    expect(s.gifts.map((g: object) => Object.keys(g).sort())).toEqual(Array(2).fill(['description', 'imageKey', 'name', 'prizeId']));

    expect((await choose(w, e.id, h)).body.data).toMatchObject({ step: 'CLAIM', claim: { giftName: 'Mixer', status: 'CHOSEN' } });
    await choose(w, e.id, h);
    expect([await reserved(w.gift), await reserved(w.gift2)]).toEqual([1, 0]);
    expect((await choose(w, e.id, h, w.gift2)).body.data.claim.giftName).toBe('Fan');
    expect([await reserved(w.gift), await reserved(w.gift2)]).toEqual([0, 1]);
    expect(await win(e.id)).toMatchObject({ prizeName: 'Fan', prizeValuePaise: 250_000n, claimStatus: 'CHOSEN' });
  });

  it('refuses a gift that is taken, retired, of another tier or campaign', async () => {
    const w = await world();
    const { e, h } = await winner(w);
    const gone = { status: 409, code: 'GIFT_GONE' };
    const tier2 = await pg.prisma.spinTier.create({ data: { ...w.scope, name: 'Silver', nameKey: 'SILVER' } });
    const otherTier = await pg.prisma.spinPrize.create({ data: { ...w.scope, tierId: tier2.id, name: 'Lamp', valuePaise: 1n, stock: 5 } });
    expect(refused(await choose(w, e.id, h, otherTier.id))).toEqual(gone);
    expect(refused(await choose(w, e.id, h, (await world()).gift))).toEqual(gone);
    await pg.prisma.spinPrize.update({ where: { id: w.gift }, data: { reserved: 5 } });
    expect(refused(await choose(w, e.id, h))).toEqual(gone);
    await pg.prisma.spinPrize.update({ where: { id: w.gift }, data: { reserved: 0, retiredAt: new Date() } });
    expect(refused(await choose(w, e.id, h))).toEqual(gone);
    expect((await state(w, e.id, h)).body.data.gifts.map((g: { name: string }) => g.name)).toEqual(['Fan']);
  });

  it('closes with the campaign', async () => {
    const w = await world();
    const { e, h } = await winner(w);
    await stop(w);
    expect(refused(await choose(w, e.id, h))).toEqual({ status: 409, code: 'CAMPAIGN_STOPPED' });
    expect(await win(e.id)).toMatchObject({ claimStatus: 'WON', prizeId: null });
  });
});

describe('claim', () => {
  async function chosen(w: World) {
    const x = await winner(w);
    expect((await choose(w, x.e.id, x.h)).status).toBe(200);
    return { ...x, version: (await win(x.e.id)).version };
  }

  it('saves the details, tells the outlet, and never repeats the PAN', async () => {
    const w = await world({ campaign: { consentText: 'I agree.' } });
    const { e, h, version } = await chosen(w);
    const before = (await state(w, e.id, h)).body.data;
    expect(Object.keys(before).sort()).toEqual([
      'casesPurchased', 'claim', 'entryId', 'gifts', 'hasWon', 'outletCode', 'outletName', 'spins', 'spinsRemaining', 'spinsTotal', 'spinsUsed', 'step', 'tierColours', 'tierName', 'zoneName',
    ]);
    expect(Object.keys(before.claim).sort()).toEqual([
      'details', 'detailsBy', 'giftImageKey', 'giftName', 'panNumberNeeded', 'panPhotoNeeded', 'prizeId', 'sentBackReason', 'status', 'submittedAt', 'version',
    ]);
    expect(before.claim).toMatchObject({ panNumberNeeded: true, panPhotoNeeded: true, version, detailsBy: null });

    const r = await claim(w, e.id, h, version, { panNumber: ' abcde1234f ', name: 'Asha\n Rao' });
    expect(r.status).toBe(200);
    expect(r.body.data).toMatchObject({ step: 'THANK_YOU', gifts: null, claim: { giftName: 'Mixer', status: 'SUBMITTED', details: null, detailsBy: 'OUTLET', version: version + 1 } });
    expect(JSON.stringify(r.body)).not.toContain(PAN);
    const saved = await win(e.id);
    expect(saved).toMatchObject({ claimStatus: 'SUBMITTED', claimantName: 'Asha Rao', panNumber: PAN, panSource: 'OUTLET', detailsSource: 'OUTLET', consentText: 'I agree.' });
    expect(saved.panImageKey).toMatch(new RegExp(`^spin-private/a/${w.c.id}/pan/${saved.id}/[0-9a-f-]{36}\\.jpg$`));
    expect(files.get(saved.panImageKey!)).toEqual({ size: JPG.length, contentType: 'image/jpeg' });

    const m = await pg.prisma.spinMessage.findFirstOrThrow({ where: { winId: saved.id } });
    expect(m).toMatchObject({ kind: 'CLAIM_SUBMITTED', status: 'SENT', attempts: 1, dedupeKey: `CLAIM_SUBMITTED:${saved.id}:${saved.version}` });
    expect(notifications.sendTrackedWhatsappTemplate).toHaveBeenCalledWith(
      expect.objectContaining({ phone: e.mobile, templateName: 'tpl-claim', bodyValues: ['Shop', 'Mixer', w.c.name] }),
    );
    expect(JSON.stringify(m)).not.toContain(e.mobile);

    // Final: no second submission and no other gift.
    expect(refused(await claim(w, e.id, h, saved.version))).toEqual({ status: 409, code: 'ALREADY_SUBMITTED' });
    expect(refused(await choose(w, e.id, h, w.gift2))).toEqual({ status: 409, code: 'ALREADY_SUBMITTED' });
  });

  it('refuses bad input, naming the problem, and stores nothing', async () => {
    const w = await world();
    const { e, h, version } = await chosen(w);
    const status = async (f: Record<string, string | undefined>, photo: Buffer | null = JPG) => refused(await claim(w, e.id, h, version, f, photo));
    expect((await status({ panNumber: 'ABC' })).status).toBe(400);
    expect((await status({ termsHash: 'x' })).status).toBe(400);
    expect((await status({ consent: 'true' })).status).toBe(400); // no longer part of the form
    expect((await status({ name: '  ' })).status).toBe(400);
    expect((await status({ claimStatus: 'CHECKED' })).status).toBe(400);
    expect(await status({ panNumber: undefined })).toEqual({ status: 400, code: 'DETAILS_MISSING' });
    const noPhoto = await claim(w, e.id, h, version, {}, null);
    expect(noPhoto.body.details).toEqual({ code: 'DETAILS_MISSING', missing: ['PAN card photo'] });
    expect(await status({}, Buffer.from('<html><script>1</script></html>'))).toEqual({ status: 400, code: 'PAN_PHOTO_INVALID' });
    expect(await status({}, Buffer.from('%PDF-1.7 something'))).toEqual({ status: 400, code: 'PAN_PHOTO_INVALID' });
    expect((await status({}, Buffer.concat([JPG, Buffer.alloc(5 * 1024 * 1024)]))).status).toBe(413);
    expect(refused(await claim(w, e.id, h, version - 1))).toEqual({ status: 409, code: 'DETAILS_CHANGED' });
    expect(storage.uploadFile).not.toHaveBeenCalled();
    expect((await win(e.id)).claimStatus).toBe('CHOSEN');
  });

  it('starts with a name the winner can change: the owner of a linked outlet, else the listed name', async () => {
    const w = await world();
    const [registered, ownerless] = [await linked(w), await linked(w)];
    for (const x of [registered, ownerless]) await pg.prisma.spinEntry.update({ where: { id: x.entry.id }, data: { name: 'Rao Stores' } });
    await pg.prisma.channelPartner.update({ where: { id: ownerless.partner.id }, data: { ownerName: ' ' } });
    const listed = await w.entry({ name: 'Rao Stores' });
    for (const [e, name] of [[listed, 'Rao Stores'], [registered.entry, 'Asha Rao'], [ownerless.entry, 'Rao Stores']] as const) {
      const h = await signIn(w, e.mobile);
      await spin(w, e.id, h);
      const { claim: c } = (await choose(w, e.id, h)).body.data;
      expect(c.details.name).toBe(name);
      expect((await claim(w, e.id, h, c.version, { name: 'Vikram Rao' })).status).toBe(200);
      expect((await win(e.id)).claimantName).toBe('Vikram Rao');
    }
  });

  it('needs a chosen gift first', async () => {
    const w = await world();
    const { e, h } = await winner(w);
    expect(refused(await claim(w, e.id, h, 0))).toEqual({ status: 409, code: 'CHOOSE_GIFT_FIRST' });
  });

  it('a photo that was not really stored is not claimed', async () => {
    const w = await world();
    const { e, h, version } = await chosen(w);
    storage.uploadFile.mockRejectedValueOnce(new Error('down'));
    expect(refused(await claim(w, e.id, h, version))).toEqual({ status: 502, code: 'UPLOAD_FAILED' });
    storage.uploadFile.mockResolvedValueOnce(undefined as never);
    expect(refused(await claim(w, e.id, h, version))).toEqual({ status: 502, code: 'UPLOAD_FAILED' });
    expect(await win(e.id)).toMatchObject({ claimStatus: 'CHOSEN', panImageKey: null });
    expect((await claim(w, e.id, h, version)).status).toBe(200);
  });

  it('a stop during the upload refuses the claim and removes the unused photo', async () => {
    const w = await world();
    const { e, h, version } = await chosen(w);
    storage.uploadFile.mockImplementationOnce(async (b, k, contentType) => {
      files.set(k, { size: b.length, contentType });
      await stop(w);
    });
    expect(refused(await claim(w, e.id, h, version))).toEqual({ status: 409, code: 'CAMPAIGN_STOPPED' });
    expect(storage.deleteFile).toHaveBeenCalledTimes(1);
    expect([...files.keys()].filter((k) => k.includes(w.c.id))).toEqual([]);
    expect(await win(e.id)).toMatchObject({ claimStatus: 'CHOSEN', panNumber: null, panImageKey: null });
    expect(notifications.sendTrackedWhatsappTemplate).not.toHaveBeenCalled();
  });

  describe('the database does not say whether the claim was saved', () => {
    const photosOf = (w: World) => [...files.keys()].filter((k) => k.includes(w.c.id));
    const unknown = { status: 409, code: 'MAYBE_SAVED' };

    it('not saved: the photo is kept and recorded with a clean-up date', async () => {
      const w = await world();
      const { e, h, version } = await chosen(w);
      await withTx([() => Promise.reject(p2028(LOST))], async () => {
        expect(refused(await claim(w, e.id, h, version))).toEqual(unknown);
      });
      const [photo] = photosOf(w);
      expect(storage.deleteFile).not.toHaveBeenCalled();
      const { id: winId, claimStatus } = await win(e.id);
      expect(claimStatus).toBe('CHOSEN');
      const [row, ...more] = await pg.prisma.spinChange.findMany({ where: { campaignId: w.c.id } });
      expect(more).toEqual([]);
      expect(row).toMatchObject({ action: 'CLAIM_FILE_KEPT', entityType: 'WIN', winId, replacedFileKeys: [photo], before: null, after: null, actorUserId: null });
      expect(row.reason).toContain('not saved');
      expect(row.filesDeleteAfter!.getTime()).toBeGreaterThan(Date.now());
      // The outlet can simply try again.
      expect((await claim(w, e.id, h, version)).status).toBe(200);
    });

    it('saved after all: the photo belongs to the claim, so nothing marks it for clean-up', async () => {
      const w = await world();
      const { e, h, version } = await chosen(w);
      await withTx([async (real, fn, options) => (await real(fn, options), Promise.reject(p2028(LOST)))], async () => {
        expect(refused(await claim(w, e.id, h, version))).toEqual(unknown);
      });
      expect(await win(e.id)).toMatchObject({ claimStatus: 'SUBMITTED', panImageKey: photosOf(w)[0] });
      expect(await pg.prisma.spinChange.count({ where: { campaignId: w.c.id } })).toBe(0);
      expect(storage.deleteFile).not.toHaveBeenCalled();
    });

    it('and it cannot be recorded either: the photo is kept and its name is in the error log', async () => {
      const w = await world();
      const { e, h, version } = await chosen(w);
      const error = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
      try {
        await withTx([() => Promise.reject(p2028(LOST)), () => Promise.reject(p2028(LOST))], async () => {
          expect(refused(await claim(w, e.id, h, version))).toEqual(unknown);
        });
        expect(storage.deleteFile).not.toHaveBeenCalled();
        const logged = error.mock.calls.map(([m]) => String(m)).filter((m) => m.includes(photosOf(w)[0]));
        expect(logged).toHaveLength(2);
        expect(logged.join()).not.toContain(PAN);
      } finally {
        error.mockRestore();
      }
    });

    it('surely not saved (busy): the unused photo is removed', async () => {
      const w = await world();
      const { e, h, version } = await chosen(w);
      await withTx([() => Promise.reject(p2028('Unable to start a transaction in the given time.'))], async () => {
        expect(refused(await claim(w, e.id, h, version))).toEqual({ status: 409, code: 'BUSY' });
      });
      expect(photosOf(w)).toEqual([]);
      expect(await pg.prisma.spinChange.count({ where: { campaignId: w.c.id } })).toBe(0);
    });
  });

  it('asks again when the terms changed, and the win keeps the full text and the time of the tick', async () => {
    const w = await world({ campaign: { terms: ' One gift per shop. ', consentText: ' I agree. ' } });
    const { e, h, version } = await chosen(w);
    const old = ticked(w).termsHash!;
    const first = await pg.prisma.spinEntry.findUniqueOrThrow({ where: { id: e.id } });
    expect(refused(await claim(w, e.id, h, version, { termsHash: sha256('Something else') }))).toEqual({ status: 409, code: 'TERMS_CHANGED' });
    expect(storage.uploadFile).not.toHaveBeenCalled();

    // Changed while the photo was being stored.
    const now = 'One gift per shop.\n\nI agree to more.';
    await beforeNextTx(() => pg.prisma.spinCampaign.update({ where: { id: w.c.id }, data: { consentText: 'I agree to more.' } }), async () => {
      const r = await claim(w, e.id, h, version);
      expect(r.status).toBe(409);
      expect(r.body.details).toEqual({ code: 'TERMS_CHANGED', terms: now, termsHash: sha256(now) });
    });
    expect([...files.keys()].filter((k) => k.includes(w.c.id))).toEqual([]);
    // Without a hash the earlier tick does not count, because it was for the old text.
    expect(refused(await claim(w, e.id, h, version, { termsHash: undefined }))).toEqual({ status: 409, code: 'TERMS_CHANGED' });
    expect(await win(e.id)).toMatchObject({ claimStatus: 'CHOSEN', consentAt: null, consentText: null });
    expect(await pg.prisma.spinEntry.findUniqueOrThrow({ where: { id: e.id } })).toEqual(first);
    expect(first.termsHash).toBe(old);

    expect((await claim(w, e.id, h, version, { termsHash: sha256(now) })).status).toBe(200);
    const saved = await win(e.id);
    const entry = await pg.prisma.spinEntry.findUniqueOrThrow({ where: { id: e.id } });
    expect(saved).toMatchObject({ consentText: now, consentAt: saved.submittedAt });
    expect(entry).toMatchObject({ termsHash: sha256(now), termsAcceptedAt: saved.consentAt });
  });

  it('needs no new tick when the terms are the same: the time of the first one is kept', async () => {
    const w = await world({ campaign: { terms: 'Rules.' } });
    const { e, h, version } = await chosen(w);
    const at = new Date(Date.now() - 10 * 60_000);
    await pg.prisma.spinEntry.update({ where: { id: e.id }, data: { termsAcceptedAt: at } });
    expect((await claim(w, e.id, h, version, { termsHash: undefined })).status).toBe(200);
    expect(await win(e.id)).toMatchObject({ consentAt: at, consentText: `Rules.\n\n${DEFAULT_CONSENT_TEXT}` });
    expect((await pg.prisma.spinEntry.findUniqueOrThrow({ where: { id: e.id } })).termsAcceptedAt).toEqual(at);
  });

  it('the history always has a clean-up date, also when only text was corrected', async () => {
    const w = await world();
    const { e, h, version } = await chosen(w);
    await claim(w, e.id, h, version);
    await pg.prisma.spinWin.update({ where: { entryId: e.id }, data: { claimStatus: 'SENT_BACK', sentBackReason: 'x', version: { increment: 1 } } });
    expect((await claim(w, e.id, h, version + 2, { panNumber: 'ABCDE1234G' }, null)).status).toBe(200);
    const change = await pg.prisma.spinChange.findFirstOrThrow({ where: { campaignId: w.c.id } });
    expect(change).toMatchObject({ replacedFileKeys: [], before: { panNumber: PAN } });
    expect(change.filesDeleteAfter!.getTime()).toBeGreaterThan(Date.now() + 7 * 365 * 24 * HOUR);
  });

  it('after "sent back" the outlet can correct one thing and keep the rest; the old photo stays in the history', async () => {
    const w = await world();
    const { e, h, version } = await chosen(w);
    await claim(w, e.id, h, version);
    const old = await win(e.id);
    await pg.prisma.spinWin.update({ where: { id: old.id }, data: { claimStatus: 'SENT_BACK', sentBackReason: 'Photo unclear', version: { increment: 1 } } });
    const s = (await state(w, e.id, h)).body.data;
    expect(s).toMatchObject({ step: 'CLAIM', gifts: null, claim: { status: 'SENT_BACK', sentBackReason: 'Photo unclear', panNumberNeeded: false, panPhotoNeeded: false, details: { name: 'Asha Rao' } } });
    expect(JSON.stringify(s)).not.toContain(PAN);
    expect(refused(await choose(w, e.id, h, w.gift2)).code).toBe('ALREADY_SUBMITTED');
    expect((await claim(w, e.id, h, s.claim.version, { panNumber: undefined })).status).toBe(200);
    const now = await win(e.id);
    expect(now).toMatchObject({ claimStatus: 'SUBMITTED', panNumber: PAN });
    expect(now.panImageKey).not.toBe(old.panImageKey);
    const change = await pg.prisma.spinChange.findFirstOrThrow({ where: { winId: old.id } });
    expect(change).toMatchObject({ action: 'CLAIM_EDIT', replacedFileKeys: [old.panImageKey], before: { consentAt: old.consentAt!.toISOString(), consentText: old.consentText } });
    // The agreement did not change, and the history must not look as if it was removed.
    expect(change.after).toMatchObject({ consentAt: now.consentAt!.toISOString(), consentText: now.consentText, panSource: 'OUTLET' });
    expect(change.filesDeleteAfter!.getTime()).toBeGreaterThan(Date.now() + 7 * 365 * 24 * HOUR);
    expect(files.has(old.panImageKey!)).toBe(true);
    expect(await pg.prisma.spinMessage.count({ where: { winId: old.id, status: 'SENT' } })).toBe(2);
  });

  it('a new PAN given after the clean-up will be cleaned up again later', async () => {
    const w = await world();
    const { e, h, version } = await chosen(w);
    await claim(w, e.id, h, version);
    await pg.prisma.spinWin.update({ where: { entryId: e.id }, data: { claimStatus: 'SENT_BACK', sentBackReason: 'x', piiPurgedAt: new Date(), panNumber: null, panImageKey: null } });
    const s = (await state(w, e.id, h)).body.data;
    expect(s.claim).toMatchObject({ panNumberNeeded: true, panPhotoNeeded: true });
    expect(refused(await claim(w, e.id, h, s.claim.version, { panNumber: undefined }, null)).code).toBe('DETAILS_MISSING');
    expect((await win(e.id)).piiPurgedAt).not.toBeNull();
    expect((await claim(w, e.id, h, s.claim.version)).status).toBe(200);
    expect(await win(e.id)).toMatchObject({ claimStatus: 'SUBMITTED', panNumber: PAN, piiPurgedAt: null });
  });

  it('tells whether the details that ended the claim were sent by the outlet or completed by Gifsy, and not by whom', async () => {
    const w = await world();
    const { e, h, version } = await chosen(w);
    await claim(w, e.id, h, version);
    const by = async (data: Prisma.SpinWinUpdateInput) => {
      await pg.prisma.spinWin.update({ where: { entryId: e.id }, data });
      return (await state(w, e.id, h)).body.data.claim.detailsBy;
    };
    expect(await by({ claimStatus: 'CHECKED' })).toBe('OUTLET');
    expect(await by({ claimStatus: 'SENT_BACK', sentBackReason: 'x' })).toBeNull();
    // Gifsy confirmed the earlier details as they were: the source stays, and the outlet's correction is not in them.
    const later = new Date((await win(e.id)).submittedAt!.getTime() + 1000);
    expect(await by({ claimStatus: 'SUBMITTED', submittedAt: later })).toBe('GIFSY');
    expect(await by({ detailsSource: 'GIFSY', detailsUpdatedAt: later })).toBe('GIFSY');
  });

  it('a cancelled win is closed', async () => {
    const w = await world();
    const { e, h, version } = await chosen(w);
    await pg.prisma.spinWin.update({ where: { entryId: e.id }, data: { claimStatus: 'CANCELLED', cancelledAt: new Date(), cancelReason: 'x' } });
    expect((await state(w, e.id, h)).body.data.step).toBe('CLOSED');
    expect(refused(await claim(w, e.id, h, version))).toEqual({ status: 409, code: 'CLAIM_CLOSED' });
  });

  describe('message', () => {
    const MESSAGE_CASES: Array<[string, (w: World) => unknown, string]> = [
      ['no template', (w) => pg.prisma.spinCampaign.update({ where: { id: w.c.id }, data: { templates: { otp: 'x' } } }), 'QUEUED'],
      ['no MSG91', () => msg91.isWhatsappConfigured.mockReturnValue(false), 'QUEUED'],
      ['a provider refusal', () => notifications.sendTrackedWhatsappTemplate.mockResolvedValueOnce({ receiptId: null, requestId: null as never, error: 'bad 919876543210' }), 'FAILED'],
      ['a crash in the sender', () => notifications.sendTrackedWhatsappTemplate.mockRejectedValueOnce(new Error('boom')), 'FAILED'],
    ];
    it.each(MESSAGE_CASES)('%s is recorded and the claim stands', async (_n, arrange, status) => {
      const w = await world();
      const { e, h, version } = await chosen(w);
      await arrange(w);
      expect((await claim(w, e.id, h, version)).body.data.step).toBe('THANK_YOU');
      const m = await pg.prisma.spinMessage.findFirstOrThrow({ where: { entryId: e.id } });
      expect(m.status).toBe(status);
      if (status === 'QUEUED') expect(m).toMatchObject({ attemptedAt: null, attempts: 0, error: null }); // it waits until that is repaired
      else expect(m.error).toBeTruthy();
      expect(String(m.error)).not.toContain('9876543210');
    });

    it('a message left waiting is sent later, once', async () => {
      const w = await world();
      const { e } = await chosen(w);
      const messenger = app.get(SpinMessengerService);
      const { id: winId } = await win(e.id);
      await submitted(winId);
      const id = await messenger.queue(pg.prisma, { kind: 'CLAIM_SUBMITTED', ...w.scope, entryId: e.id, winId, eventId: 9, mobile: e.mobile });
      await messenger.drain(50);
      expect(notifications.sendTrackedWhatsappTemplate).not.toHaveBeenCalled(); // still fresh: its own sender has it
      await pg.prisma.spinMessage.update({ where: { id }, data: { createdAt: new Date(Date.now() - 5 * 60_000) } });
      await Promise.all([messenger.drain(50), messenger.drain(50), messenger.deliver(id)]); // as two servers would
      await messenger.drain(50);
      expect(notifications.sendTrackedWhatsappTemplate).toHaveBeenCalledTimes(1);
      expect((await pg.prisma.spinMessage.findUniqueOrThrow({ where: { id } })).status).toBe('SENT');
    });
  });

  describe('messages without the timer', () => {
    /** A message saved 5 minutes ago that nobody tried to send. */
    async function leftBehind(w: World) {
      const a = await chosen(w);
      const { id: winId } = await win(a.e.id);
      await submitted(winId);
      const id = await app.get(SpinMessengerService).queue(pg.prisma, { kind: 'CLAIM_SUBMITTED', ...w.scope, entryId: a.e.id, winId, eventId: 9, mobile: a.e.mobile });
      await pg.prisma.spinMessage.update({ where: { id }, data: { createdAt: new Date(Date.now() - 5 * 60_000) } });
      return { ...a, id };
    }
    const untilSent = async (id: string) => {
      for (let i = 0; i < 100; i++) {
        if ((await pg.prisma.spinMessage.findUniqueOrThrow({ where: { id } })).status === 'SENT') return;
        await new Promise((r) => setTimeout(r, 20));
      }
      throw new Error('the left-over message was not sent');
    };

    it('the next claim sends one left behind, and its own answer does not wait for it', async () => {
      const w = await world();
      const a = await leftBehind(w);
      const b = await chosen(w);
      let release!: () => void;
      const slow = new Promise<void>((ok) => (release = ok));
      const ok = { receiptId: null, requestId: 'wa-1', error: null };
      notifications.sendTrackedWhatsappTemplate.mockImplementation(async (p) => (p.phone === a.e.mobile ? (await slow, ok) : ok));
      try {
        const answer = await Promise.race([claim(w, b.e.id, b.h, b.version).then((r) => r.status), new Promise((r) => setTimeout(() => r('waited'), 3_000))]);
        expect(answer).toBe(200);
      } finally {
        release();
      }
      await untilSent(a.id);
      expect(notifications.sendTrackedWhatsappTemplate.mock.calls.map(([p]) => p.phone).sort()).toEqual([a.e.mobile, b.e.mobile].sort());
      notifications.sendTrackedWhatsappTemplate.mockImplementation(async () => ok);
    });

    it('without another claim, any outlet page that is opened sends it', async () => {
      const w = await world();
      const a = await leftBehind(w);
      (app.get(SpinMessengerService) as unknown as { lastSweep: number }).lastSweep = 0;
      expect((await state(w, a.e.id, a.h)).status).toBe(200);
      await untilSent(a.id);
      expect(notifications.sendTrackedWhatsappTemplate).toHaveBeenCalledTimes(1);
    });

    it('one whose sender stopped half-way stays QUEUED and is never sent again', async () => {
      const w = await world();
      const { e } = await chosen(w);
      const messenger = app.get(SpinMessengerService);
      const { id: winId } = await win(e.id);
      await submitted(winId);
      const id = await messenger.queue(pg.prisma, { kind: 'CLAIM_SUBMITTED', ...w.scope, entryId: e.id, winId, eventId: 9, mobile: e.mobile });
      const old = new Date(Date.now() - 5 * 60_000);
      await pg.prisma.spinMessage.update({ where: { id }, data: { createdAt: old, attemptedAt: old } });
      await messenger.drain(50);
      await messenger.deliver(id);
      expect(notifications.sendTrackedWhatsappTemplate).not.toHaveBeenCalled();
      expect((await pg.prisma.spinMessage.findUniqueOrThrow({ where: { id } })).status).toBe('QUEUED');
    });
  });

  describe('PAN from an approved KYC', () => {
    async function linkedChosen(o: Parameters<typeof linked>[1]) {
      const w = await world();
      const l = await linked(w, o);
      const h = await signIn(w, l.entry.mobile);
      await spin(w, l.entry.id, h);
      const s = (await choose(w, l.entry.id, h)).body.data;
      return { w, l, h, s, version: s.claim.version as number };
    }

    it('is not asked again: the number and a separate copy of the file go on the claim', async () => {
      const { w, l, h, s, version } = await linkedChosen({ kyc: 'APPROVED' });
      expect(s.claim).toMatchObject({ panNumberNeeded: false, panPhotoNeeded: false, details: { name: 'Asha Rao', address: '1 Main Rd', city: 'Pune', state: 'MH', pincode: '411001' } });
      expect((await claim(w, l.entry.id, h, version, { panNumber: undefined }, null)).status).toBe(200);
      const saved = await win(l.entry.id);
      const doc = await pg.prisma.kycDocument.findFirstOrThrow({ where: { kycSubmission: { outletId: l.outlet.id } } });
      expect(saved).toMatchObject({ panNumber: PAN, panSource: 'KYC', kycSubmissionId: doc.kycSubmissionId });
      expect(saved.panImageKey).toMatch(/^spin-private\/.*\.pdf$/);
      expect(files.has(doc.fileKey) && files.has(saved.panImageKey!)).toBe(true);
    });

    it('a typed PAN or photo is never silently replaced by the approved one', async () => {
      const { w, l, h, version } = await linkedChosen({ kyc: 'APPROVED' });
      const no = { status: 409, code: 'DETAILS_CHANGED' };
      expect(refused(await claim(w, l.entry.id, h, version, { panNumber: 'ZZZZZ9999Z' }))).toEqual(no);
      expect(refused(await claim(w, l.entry.id, h, version, { panNumber: 'ZZZZZ9999Z' }, null))).toEqual(no);
      expect(refused(await claim(w, l.entry.id, h, version, { panNumber: undefined }))).toEqual(no);
      expect(storage.uploadFile).not.toHaveBeenCalled();
      expect(storage.copyFile).not.toHaveBeenCalled();
      expect((await claim(w, l.entry.id, h, version, { panNumber: undefined }, null)).status).toBe(200);
    });

    const ASKED: Array<[string, Parameters<typeof linked>[1], ((l: Awaited<ReturnType<typeof linked>>) => unknown)?]> = [
      ['no KYC', { kyc: null }],
      ['KYC still being checked', { kyc: 'PENDING_GIFSY' }],
      ['the file is gone', { kyc: 'APPROVED', panFile: false }],
      ['no PAN number', { kyc: 'APPROVED' }, (l) => pg.prisma.channelPartner.update({ where: { id: l.partner.id }, data: { panNumber: null } })],
      ['the PAN card was rejected', { kyc: 'APPROVED' }, (l) => pg.prisma.kycDocument.updateMany({ where: { kycSubmission: { outletId: l.outlet.id } }, data: { status: 'REJECTED' } })],
      ['Gifsy asked for the PAN again', { kyc: 'APPROVED' }, (l) => pg.prisma.outlet.update({ where: { id: l.outlet.id }, data: { reKycFlags: { panNumber: true } } })],
      ['a newer KYC is not approved', { kyc: 'APPROVED' }, (l) => pg.prisma.kycSubmission.create({ data: { userId: l.user.id, partnerId: l.partner.id, outletId: l.outlet.id, status: 'REJECTED', createdAt: new Date(Date.now() + 1000) } })],
    ];
    // Not it.each: with an optional last column jest passes its `done` callback in that place.
    for (const [name, o, change] of ASKED) it(`is asked when: ${name}`, async () => {
      const { w, l, h, version } = await linkedChosen(o);
      await change?.(l);
      expect((await state(w, l.entry.id, h)).body.data.claim).toMatchObject({ panNumberNeeded: true, panPhotoNeeded: true });
      expect(refused(await claim(w, l.entry.id, h, version, { panNumber: undefined }, null))).toEqual({ status: 400, code: 'DETAILS_MISSING' });
      expect((await claim(w, l.entry.id, h, version)).status).toBe(200);
      expect(await win(l.entry.id)).toMatchObject({ panSource: 'OUTLET', kycSubmissionId: null });
    });
  });
});
