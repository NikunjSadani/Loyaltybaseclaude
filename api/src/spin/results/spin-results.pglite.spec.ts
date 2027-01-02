/**
 * Wheel results over HTTP: real controller, guards, validation and services on an in-memory Postgres (PGlite) with the real
 * Prisma client. Only the login step and file storage are replaced.
 *
 * Team of client `a`:   N (NSM) → Z1 (ZNM) → A1 → X1        Zonal: T1 = zone Z1, T0 = no zone, TX = zone set to a non-ZNM
 *                                  Z1 → R (removed) → X3    RR = removed rep under A1
 *                       N → Z2 (ZNM) → X2
 */
import { Readable } from 'node:stream';
import { ExecutionContext, INestApplication, ValidationPipe } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { Reflector } from '@nestjs/core';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { Client as PgClient } from 'pg';
import request from 'supertest';
import * as XLSX from 'xlsx';
import { AllExceptionsFilter } from '../../common/filters/all-exceptions.filter';
import { RolesGuard } from '../../common/guards/roles.guard';
import { startPglitePrisma, type PglitePrisma } from '../../common/testing/pglite-prisma-testkit-spec';
import { PrismaService } from '../../prisma/prisma.service';
import { StorageService } from '../../storage/storage.service';
import { SPIN_ZONAL_READ_KEY } from '../access/spin-zonal-read.decorator';
import { holdStaffSlots, waitsForSlot } from '../setup/spin-setup-testkit-spec';
import { SpinResultsController } from './spin-results.controller';
import { SpinResultsModule } from './spin-results.module';

const NOW = Date.now();
const HOUR = 3_600_000;
const at = (hours: number) => new Date(NOW + hours * HOUR);
const PAN = 'ABCDE1234F';
const SECRET = 'test-secret';

type Login = { sub: string; role: string; clientId: string; assumed?: boolean };
const GIFSY: Login = { sub: 'gifsy', role: 'GIFSY_ADMIN', clientId: 'a', assumed: true };
const ADMIN: Login = { sub: 'u-admin', role: 'CLIENT_ADMIN', clientId: 'a' };
const MIS: Login = { sub: 'u-mis', role: 'MIS_USER', clientId: 'a' };
const sales = (id: string, role = 'SALES_ISR'): Login => ({ sub: `u-${id}`, role, clientId: 'a' });
const zonal = (id: string): Login => ({ sub: `u-${id}`, role: 'ZONAL_ADMIN', clientId: 'a' });

let pg: PglitePrisma;
let app: INestApplication;
let login: Login;
const openFile = jest.fn();

const get = (who: Login, path: string) => {
  login = who;
  return request(app.getHttpServer()).get(`/spin/results/${path}`);
};
const post = (who: Login, path: string) => {
  login = who;
  return request(app.getHttpServer()).post(`/spin/results/${path}`);
};
const ok = async (who: Login, path: string) => {
  const res = await get(who, path);
  if (res.status !== 200) throw new Error(`${path}: ${res.status} ${JSON.stringify(res.body)}`);
  return res.body;
};
const ids = (body: { items: { entryId: string }[] }) => body.items.map((i) => i.entryId).sort();

beforeAll(async () => {
  pg = await startPglitePrisma();
  await seed();
  const mod = await Test.createTestingModule({
    imports: [
      ConfigModule.forRoot({ isGlobal: true, ignoreEnvFile: true, load: [() => ({ JWT_SECRET: SECRET })] }),
      // Stands in for the app's global PrismaModule and StorageModule.
      {
        module: class Globals {},
        global: true,
        providers: [
          { provide: PrismaService, useValue: pg.prisma },
          { provide: StorageService, useValue: { openBoundedObject: openFile } },
        ],
        exports: [PrismaService, StorageService],
      },
      SpinResultsModule,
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
}, 240_000);

afterAll(async () => {
  await app?.close();
  await pg?.close();
}, 60_000);

async function seed(): Promise<void> {
  const p = pg.prisma;
  const client = (id: string, spinWheel: boolean) => ({
    id, internalName: id, status: 'ACTIVE' as const, onboardedAt: at(-1), branding: {}, features: { spinWheel }, approvalHierarchy: {}, notifications: {}, invoicing: {}, wallet: {},
  });
  await p.client.createMany({ data: [client('a', true), client('b', true), client('off', false)] });
  const LEVELS = { NSM: 1, ZNM: 2, ASM: 3, XSR: 6, ZONAL: 50 };
  await p.salesHierarchyLevel.createMany({ data: Object.entries(LEVELS).map(([code, level]) => ({ id: code, clientId: 'a', code, name: code === 'ZONAL' ? 'ZTMSE' : code, level })) });
  const PEOPLE: [id: string, level: keyof typeof LEVELS, manager: string | null, extra?: { removed?: boolean; zone?: string }][] = [
    ['N', 'NSM', null], ['Z1', 'ZNM', 'N'], ['A1', 'ASM', 'Z1'], ['X1', 'XSR', 'A1'], ['RR', 'XSR', 'A1', { removed: true }],
    ['R', 'ASM', 'Z1', { removed: true }], ['X3', 'XSR', 'R'], ['Z2', 'ZNM', 'N'], ['X2', 'XSR', 'Z2'],
    ['T1', 'ZONAL', 'N', { zone: 'Z1' }], ['T0', 'ZONAL', null], ['TX', 'ZONAL', null, { zone: 'A1' }],
  ];
  const user = (id: string, name: string, role: 'SALES_ISR' | 'ZONAL_ADMIN' | 'CLIENT_ADMIN' | 'MIS_USER' | 'GIFSY_ADMIN', i: number) => ({ id, clientId: 'a', name, role, phone: `90000000${10 + i}`, status: 'ACTIVE' as const });
  await p.user.createMany({
    data: [
      ...PEOPLE.map(([id, level], i) => user(`u-${id}`, `Name ${id}`, level === 'ZONAL' ? 'ZONAL_ADMIN' : 'SALES_ISR', i)),
      user('u-admin', 'Admin', 'CLIENT_ADMIN', 40), user('u-mis', 'Mis', 'MIS_USER', 41), user('gifsy', 'Gifsy', 'GIFSY_ADMIN', 42), user('u-none', 'No position', 'SALES_ISR', 43),
    ],
  });
  for (const [id, level, manager, x] of PEOPLE) {
    await p.salesUser.create({
      data: { id, clientId: 'a', userId: `u-${id}`, hierarchyLevelId: level, employeeCode: `E-${id}`, reportingToId: manager, zoneZnmId: x?.zone, deletedAt: x?.removed ? at(-5) : null, isActive: !x?.removed },
    });
  }
  await p.outletType.create({ data: { id: 'ot', code: 'R', name: 'Retail' } });
  await p.outlet.createMany({ data: ['o1', 'o3', 'o5', 'o6'].map((id) => ({ id, clientId: 'a', outletTypeId: 'ot', outletCode: id.toUpperCase(), name: id, city: 'Pune', state: 'MH' })) });
  await p.salesUserAssignment.createMany({
    data: [
      { salesUserId: 'X1', outletId: 'o1' },
      { salesUserId: 'X2', outletId: 'o3', unassignedAt: at(-3) },
      { salesUserId: 'X2', outletId: 'o5' },
      { salesUserId: 'RR', outletId: 'o6' },
    ],
  });

  const live = { startAt: at(-10), endAt: at(10), createdById: 'gifsy' };
  await p.spinCampaign.createMany({
    data: [
      { id: 'c1', clientId: 'a', code: 'diwali', name: 'Diwali', status: 'LIVE', ...live },
      { id: 'ended', clientId: 'a', code: 'ended', name: 'Ended', status: 'LIVE', ...live, endAt: at(-1) },
      { id: 'draft', clientId: 'a', code: 'draft', name: 'Draft', createdById: 'gifsy' },
      { id: 'big', clientId: 'a', code: 'big', name: 'Big', status: 'LIVE', ...live },
      { id: 'b1', clientId: 'b', code: 'diwali', name: 'Other client', status: 'LIVE', ...live },
    ],
  });
  for (const [campaignId, clientId] of [['c1', 'a'], ['ended', 'a'], ['big', 'a'], ['b1', 'b']]) {
    const own = { campaignId, clientId };
    await p.spinTier.createMany({
      data: [
        { id: `${campaignId}-gold`, ...own, name: 'Gold', nameKey: 'GOLD', sortOrder: 1 },
        { id: `${campaignId}-silver`, ...own, name: 'Silver', nameKey: 'SILVER', sortOrder: 2 },
      ],
    });
    for (const tier of ['gold', 'silver']) {
      await p.spinRule.create({ data: { id: `${campaignId}-${tier}-r`, ...own, tierId: `${campaignId}-${tier}`, zoneName: 'North', zoneKey: 'NORTH', winChanceBp: 5000, cap: 100 } });
      await p.spinPrize.create({ data: { id: `${campaignId}-${tier}-p`, ...own, tierId: `${campaignId}-${tier}`, name: 'Mixer', valuePaise: 250000n, stock: 100 } });
    }
  }

  let mobile = 9_876_500_000;
  const entry = (id: string, x: { campaignId?: string; clientId?: string; tier?: string; zone?: string; outletId?: string; salesUserId?: string; used?: number; name?: string }) => {
    const campaignId = x.campaignId ?? 'c1';
    const zoneName = x.zone ?? 'North';
    return {
      id, campaignId, clientId: x.clientId ?? 'a', outletKey: `ID:${id.toUpperCase()}`, outletCode: id.toUpperCase(), name: x.name ?? `Shop ${id}`, mobile: String(mobile++), email: `${id}@example.com`,
      tierId: `${campaignId}-${x.tier ?? 'gold'}`, zoneName, zoneKey: zoneName.toUpperCase(), casesPurchased: 12.5, spinsTotal: 3, spinsUsed: x.used ?? 0, winChanceBp: 700,
      outletId: x.outletId, salesUserId: x.salesUserId, employeeCode: x.salesUserId ? `E-${x.salesUserId}` : null, createdById: 'gifsy',
    };
  };
  await p.spinEntry.createMany({
    data: [
      entry('e1', { outletId: 'o1', salesUserId: 'X2', used: 3 }), // the assignment (X1) beats the upload (X2)
      entry('e2', { salesUserId: 'X1', used: 1 }), // not linked → the upload
      entry('e3', { outletId: 'o3', salesUserId: 'X1', tier: 'silver' }), // linked, only an ended assignment → the upload
      entry('e4', { name: '=HYPERLINK("http://evil","x")' }), // nobody
      entry('e5', { outletId: 'o5', salesUserId: 'X1', used: 3, zone: 'South' }), // assigned to X2, so X1 never sees it
      entry('e6', { outletId: 'o6', name: '50% Off_Shop' }), // assigned to a removed rep → nobody
      entry('e7', { salesUserId: 'X3', used: 2, tier: 'silver' }), // under a removed manager of zone Z1
      entry('e8', { salesUserId: 'RR' }), // uploaded employee removed → nobody
      entry('old1', { campaignId: 'ended', salesUserId: 'X1', used: 1 }),
      entry('old2', { campaignId: 'ended', salesUserId: 'X1', used: 1 }),
      entry('other', { campaignId: 'b1', clientId: 'b', used: 1 }),
    ],
  });

  const gift = (campaignId: string, tier = 'gold') => ({ prizeId: `${campaignId}-${tier}-p`, prizeName: 'Mixer', prizeValuePaise: 250000n, chosenAt: at(-2) });
  const details = { claimantName: 'Asha', address: '1 Main Rd', city: 'Pune', state: 'MH', pincode: '411001', panNumber: PAN, panImageKey: 'spin-private/a/pan.jpg' };
  const win = async (entryId: string, campaignId: string, clientId: string, extra: object, tier = 'gold', zoneName = 'North') => {
    const own = { campaignId, clientId, entryId };
    await p.spinPlay.create({ data: { id: `pl-${entryId}`, ...own, seq: 1, requestKey: 'k1', result: 'WIN', chanceBp: 700, door: 'LINK' } });
    await p.spinWin.create({
      data: { id: `w-${entryId}`, ...own, playId: `pl-${entryId}`, tierId: `${campaignId}-${tier}`, tierName: tier, ruleId: `${campaignId}-${tier}-r`, zoneKey: zoneName.toUpperCase(), zoneName, ...extra },
    });
  };
  await win('e1', 'c1', 'a', { claimStatus: 'WON' });
  await p.spinPlay.createMany({
    data: [2, 3].map((seq) => ({ clientId: 'a', campaignId: 'c1', entryId: 'e1', seq, requestKey: `k${seq}`, result: 'LOSE' as const, forcedLoss: true, lossReason: 'ALREADY_WON' as const, chanceBp: 0, door: 'LINK' as const })),
  });
  await win('e2', 'c1', 'a', { ...gift('c1'), ...details, claimStatus: 'SUBMITTED', fulfilmentStatus: 'DISPATCHED', submittedAt: at(-1) });
  await p.spinDispatch.create({
    data: { clientId: 'a', campaignId: 'c1', winId: 'w-e2', attemptNo: 1, prizeId: 'c1-gold-p', courier: 'BlueDart', trackingNumber: 'T1', dispatchedAt: at(-1), dispatchedById: 'gifsy', recipientName: 'Asha', recipientMobile: '9876543210', recipientAddress: '1 Main Rd' },
  });
  await win('e5', 'c1', 'a', { ...gift('c1'), claimStatus: 'CHOSEN' }, 'gold', 'South');
  await win('e7', 'c1', 'a', { ...gift('c1', 'silver'), claimStatus: 'SENT_BACK', sentBackAt: at(-1), sentBackReason: `PAN ${PAN.toLowerCase()} is unclear`, cancelReason: 'Card says ABCDE-1234-F or A B C D E 1234 F' }, 'silver');
  await win('old1', 'ended', 'a', { claimStatus: 'WON' });
  await win('old2', 'ended', 'a', { ...gift('ended'), claimStatus: 'CHOSEN' });
  await win('other', 'b1', 'b', { ...gift('b1'), ...details, claimStatus: 'SUBMITTED' });

  await pg.pool.query(`
    INSERT INTO spin_entries (id, "clientId", "campaignId", "outletKey", "outletCode", name, mobile, "tierId", "zoneName", "zoneKey", "spinsTotal", "salesUserId", "createdById", "updatedAt")
    SELECT 'big' || g, 'a', 'big', 'ID:B' || g, 'B' || g, 'Big ' || lpad(g::text, 5, '0'), (9000000000 + g)::text, 'big-gold', 'North', 'NORTH', 2, CASE WHEN g % 2 = 0 THEN 'X1' ELSE 'X2' END, 'gifsy', now()
      FROM generate_series(1, 5000) g`);
}

const ALL = ['e1', 'e2', 'e3', 'e4', 'e5', 'e6', 'e7', 'e8'];
const ZONE_1 = ['e1', 'e2', 'e3', 'e7'];
/** Every kind of reader and the entries of c1 they may see. */
const VISIBLE: [string, Login, string[]][] = [
  ['Gifsy admin', GIFSY, ALL],
  ['client admin', ADMIN, ALL],
  ['MIS', MIS, ALL],
  ['national head', sales('N', 'SALES_HO'), ['e1', 'e2', 'e3', 'e5', 'e7']],
  ['zone head, through a removed manager', sales('Z1', 'SALES_STATE_HEAD'), ZONE_1],
  ['rep', sales('X1'), ['e1', 'e2', 'e3']],
  ['rep whose uploaded outlet is assigned to someone else', sales('X2'), ['e5']],
  ['zonal admin', zonal('T1'), ZONE_1],
  ['zonal admin with no zone', zonal('T0'), []],
  ['zonal admin whose zone is not a ZNM', zonal('TX'), []],
  ['sales login without a position', sales('none'), []],
];

describe('visibility', () => {
  it.each(VISIBLE)('%s: list, winners, summary, breakdowns and detail all show the same outlets', async (_name, who, expected) => {
    const list = await ok(who, 'campaigns/c1/outlets');
    expect(ids(list)).toEqual(expected);
    expect(list.total).toBe(expected.length);

    const winners = await ok(who, 'campaigns/c1/winners');
    const winning = expected.filter((e) => ['e1', 'e2', 'e5', 'e7'].includes(e));
    expect(ids(winners)).toEqual(winning);
    expect(winners.total).toBe(winning.length);

    const { totals, byTier, byZone, byTierAndZone } = await ok(who, 'campaigns/c1/summary');
    const rows = list.items as { spinsTotal: number; spinsUsed: number; claimStatus: string | null }[];
    const count = (s: string) => rows.filter((r) => r.claimStatus === s).length;
    const sum = (f: (r: (typeof rows)[number]) => number) => rows.reduce((n, r) => n + f(r), 0);
    expect(totals).toMatchObject({
      outletsListed: expected.length,
      outletsSpun: rows.filter((r) => r.spinsUsed > 0).length,
      spinsTotal: sum((r) => r.spinsTotal),
      spinsUsed: sum((r) => r.spinsUsed),
      spinsUnused: sum((r) => r.spinsTotal - r.spinsUsed),
      wins: winning.length,
      notChosen: count('WON'),
      chosen: count('CHOSEN'),
      submitted: count('SUBMITTED'),
      sentBack: count('SENT_BACK'),
      forfeited: 0,
    });
    for (const part of [byTier, byZone, byTierAndZone]) {
      for (const key of ['outletsListed', 'spinsUsed', 'wins', 'submitted']) {
        expect(part.reduce((n: number, r: Record<string, number>) => n + r[key], 0)).toBe(totals[key]);
      }
    }
    for (const e of ALL) expect((await get(who, `campaigns/c1/outlets/${e}`)).status).toBe(expected.includes(e) ? 200 : 404);
  });

  it('"not mapped to anyone" is counted and listed for head office, and refused for the field', async () => {
    for (const who of [GIFSY, ADMIN, MIS]) {
      expect((await ok(who, 'campaigns/c1/summary')).totals.notMappedToAnyone).toBe(3);
      const list = await ok(who, 'campaigns/c1/outlets?mapping=none');
      expect(ids(list)).toEqual(['e4', 'e6', 'e8']);
      expect(list.items.map((i: { salesPerson: unknown }) => i.salesPerson)).toEqual([null, null, null]);
    }
    for (const who of [sales('X1'), zonal('T1')]) {
      expect((await ok(who, 'campaigns/c1/summary')).totals).not.toHaveProperty('notMappedToAnyone');
      expect((await get(who, 'campaigns/c1/outlets?mapping=none')).status).toBe(400);
    }
  });

  it('names the sales person by the same rule', async () => {
    const { items } = await ok(ADMIN, 'campaigns/c1/outlets');
    const person = Object.fromEntries(items.map((i: { entryId: string; salesPerson: { id: string; mappedBy: string } | null }) => [i.entryId, i.salesPerson && `${i.salesPerson.id} ${i.salesPerson.mappedBy}`]));
    expect(person).toEqual({ e1: 'X1 OUTLET', e2: 'X1 UPLOAD', e3: 'X1 UPLOAD', e4: null, e5: 'X2 OUTLET', e6: null, e7: 'X3 UPLOAD', e8: null });
  });

  it('an unusable zone or missing position gives an empty list with the reason', async () => {
    const scope = async (who: Login) => (await ok(who, 'campaigns/c1/outlets')).scope;
    expect(await scope(zonal('T1'))).toEqual({ covers: 'ZONE', zone: { label: 'ZTMSE', status: 'OK' }, notice: null });
    expect(await scope(zonal('T0'))).toEqual({ covers: 'ZONE', zone: { label: 'ZTMSE', status: 'NO_ZONE' }, notice: expect.stringContaining('zone is not set') });
    expect(await scope(zonal('TX'))).toEqual({ covers: 'ZONE', zone: { label: 'ZTMSE', status: 'ZNM_INVALID' }, notice: expect.stringContaining('not set up correctly') });
    expect(await scope(sales('none'))).toEqual({ covers: 'TEAM', zone: null, notice: expect.stringContaining('position was not found') });
    expect(await scope(ADMIN)).toEqual({ covers: 'CLIENT', zone: null, notice: null });
  });

  it("another client's campaign, outlet and winner are not found", async () => {
    const other = { ...ADMIN, clientId: 'b' };
    for (const path of ['campaigns/b1/summary', 'campaigns/b1/outlets', 'campaigns/b1/winners', 'campaigns/b1/outlets/other', 'campaigns/c1/outlets/other', 'campaigns/b1/export.xlsx']) {
      expect({ path, status: (await get(ADMIN, path)).status }).toEqual({ path, status: 404 });
    }
    expect((await post(GIFSY, 'campaigns/b1/winners/w-other/pan-photo-link')).status).toBe(404);
    expect((await get(other, 'campaigns/c1/outlets')).status).toBe(404);
    expect(ids(await ok(other, 'campaigns/b1/outlets'))).toEqual(['other']);
    expect((await get({ ...ADMIN, clientId: 'off' }, 'campaigns')).status).toBe(404); // the wheel is switched off there
  });

  it('a draft is visible to Gifsy only', async () => {
    const codes = async (who: Login) => (await ok(who, 'campaigns')).campaigns.map((c: { id: string }) => c.id).sort();
    expect(await codes(GIFSY)).toEqual(['big', 'c1', 'draft', 'ended']);
    for (const who of [ADMIN, sales('X1'), zonal('T1')]) expect(await codes(who)).toEqual(['big', 'c1', 'ended']);
    expect((await get(ADMIN, 'campaigns/draft/summary')).status).toBe(404);
    expect((await ok(GIFSY, 'campaigns/draft/summary')).totals.outletsListed).toBe(0);
  });
});

describe('role matrix', () => {
  const READS = ['campaigns', 'campaigns/c1/summary', 'campaigns/c1/outlets', 'campaigns/c1/outlets/e1', 'campaigns/c1/winners'];
  const FIELD = [sales('N', 'SALES_HO'), sales('Z1', 'SALES_STATE_HEAD'), sales('A1', 'SALES_ASM'), sales('A1', 'SALES_SO'), sales('X1'), zonal('T1')];

  it('reads: Gifsy, client admin, MIS, every sales role and the zonal admin; nobody else', async () => {
    for (const who of [GIFSY, ADMIN, MIS, ...FIELD]) for (const path of READS) expect({ role: who.role, path, status: (await get(who, path)).status }).toEqual({ role: who.role, path, status: 200 });
    for (const role of ['GIFSY_STAFF', 'CHANNEL_PARTNER', 'VENDOR']) for (const path of READS) expect((await get({ ...ADMIN, role, assumed: true }, path)).status).toBe(403);
    expect((await get({ ...GIFSY, assumed: undefined }, 'campaigns')).status).toBe(400);
  });

  it('Excel: Gifsy, client admin and MIS only', async () => {
    for (const who of [GIFSY, ADMIN, MIS]) expect((await get(who, 'campaigns/c1/export.xlsx')).status).toBe(200);
    for (const who of FIELD) expect((await get(who, 'campaigns/c1/export.xlsx')).status).toBe(403);
  });

  it('winners for the CA: Gifsy admin only', async () => {
    const file = await get(GIFSY, 'campaigns/c1/ca-winners.xlsx');
    expect([file.status, file.headers['cache-control']]).toEqual([200, 'private, no-store']);
    expect((await get(GIFSY, 'campaigns/b1/ca-winners.xlsx')).status).toBe(404);
    for (const who of [ADMIN, MIS, ...FIELD]) expect((await get(who, 'campaigns/c1/ca-winners.xlsx')).status).toBe(403);
  });

  it('PAN photo: Gifsy admin only', async () => {
    for (const who of [ADMIN, MIS, ...FIELD]) {
      expect((await post(who, 'campaigns/c1/winners/w-e2/pan-photo-link')).status).toBe(403);
      expect((await get(who, 'pan-photo?token=x')).status).toBe(403);
    }
  });

  it('exactly these handlers are open to a zonal admin', () => {
    const proto = SpinResultsController.prototype as unknown as Record<string, object>;
    const names = Object.getOwnPropertyNames(proto).filter((n) => n !== 'constructor');
    const zonalRole = names.filter((n) => (Reflect.getMetadata('roles', proto[n]) as string[]).includes('ZONAL_ADMIN'));
    expect(zonalRole.sort()).toEqual(['campaigns', 'outlet', 'outlets', 'summary', 'winners']);
    expect(names.filter((n) => Reflect.getMetadata(SPIN_ZONAL_READ_KEY, proto[n]) === true).sort()).toEqual(zonalRole);
  });
});

describe('fields per role', () => {
  const IDENTITY = ['entryId', 'linked', 'mobile', 'mobileProblem', 'name', 'outletCode', 'salesPerson', 'state', 'tier', 'zoneName'];
  const OUTLET = [...IDENTITY, 'claimStatus', 'fulfilmentStatus', 'prizeName', 'spinsTotal', 'spinsUnused', 'spinsUsed', 'won'];
  const CLAIM = ['winId', 'claimStatus', 'fulfilmentStatus', 'prizeName', 'wonAt', 'chosenAt', 'submittedAt', 'checkedAt', 'sentBackAt', 'sentBackReason', 'cancelledAt', 'cancelReason'];
  const CLIENT_CLAIM = [...CLAIM, 'prizeValuePaise', 'claimantName', 'address', 'city', 'addressState', 'pincode'];
  const GIFSY_CLAIM = [...CLIENT_CLAIM, 'panNumber', 'hasPanPhoto', 'panSource', 'detailsSource', 'panRemovedAt', 'recheckNeeded'];
  const PLAY = ['spinNo', 'result', 'playedAt'];
  const DELIVERY = ['attemptNo', 'courier', 'trackingNumber', 'dispatchedAt', 'outcome', 'outcomeAt'];
  const CLIENT_EXTRA = ['email', 'casesPurchased'];
  const EXPECTED = {
    FIELD: { outlet: OUTLET, claim: CLAIM, winner: [...IDENTITY, ...CLAIM], play: PLAY, delivery: DELIVERY },
    CLIENT: { outlet: [...OUTLET, ...CLIENT_EXTRA, 'employeeCode'], claim: CLIENT_CLAIM, winner: [...IDENTITY, ...CLIENT_CLAIM, ...CLIENT_EXTRA], play: PLAY, delivery: [...DELIVERY, 'outcomeNote', 'failedParcel'] },
    GIFSY: {
      outlet: [...OUTLET, ...CLIENT_EXTRA, 'employeeCode', 'ownWinChanceBp', 'forcedLosses'],
      claim: GIFSY_CLAIM,
      winner: [...IDENTITY, ...GIFSY_CLAIM, ...CLIENT_EXTRA],
      play: [...PLAY, 'forcedLoss', 'lossReason', 'winChanceBp', 'door'],
      delivery: [...DELIVERY, 'outcomeNote', 'failedParcel'],
    },
  };
  const keys = (o: object) => Object.keys(o).sort();
  const sorted = (list: string[]) => [...list].sort();

  it.each([['FIELD', sales('X1')], ['FIELD', zonal('T1')], ['CLIENT', ADMIN], ['CLIENT', MIS], ['GIFSY', GIFSY]] as const)('%s keys (%o)', async (kind, who) => {
    const want = EXPECTED[kind];
    const bodies = [
      await ok(who, 'campaigns'), await ok(who, 'campaigns/c1/summary'), await ok(who, 'campaigns/c1/outlets'),
      await ok(who, 'campaigns/c1/winners'), await ok(who, 'campaigns/c1/outlets/e2'), await ok(who, 'campaigns/c1/outlets/e1'),
    ];
    const [, summary, list, winners, e2, e1] = bodies;
    for (const item of [...list.items, e2.outlet]) expect(keys(item)).toEqual(sorted(want.outlet));
    for (const item of winners.items) expect(keys(item)).toEqual(sorted(want.winner));
    expect(keys(e2.claim)).toEqual(sorted([...want.claim, 'deliveries']));
    expect(keys(e2.claim.deliveries[0])).toEqual(sorted(want.delivery));
    expect(e1.plays).toHaveLength(3);
    for (const play of e1.plays) expect(keys(play)).toEqual(sorted(want.play));
    expect(keys(e2)).toEqual(['campaign', 'claim', 'outlet', 'plays', 'scope']);
    expect(keys(list)).toEqual(['campaign', 'items', 'limit', 'page', 'scope', 'total']);
    expect(keys(summary)).toEqual(['byTier', 'byTierAndZone', 'byZone', 'campaign', 'scope', 'totals']);
    const text = JSON.stringify(bodies);
    if (kind === 'GIFSY') expect(text).toContain(PAN);
    else {
      expect(text).not.toMatch(new RegExp(PAN, 'i')); // not even inside the reason Gifsy typed
      expect(text).not.toMatch(/1234.?F/i); // nor typed apart
      expect(text).not.toMatch(/chance|forced|lossReason|ALREADY_WON|panImageKey|spin-private/i);
    }
  });

  it('Gifsy sees the play history with forced losses, and a re-check flag', async () => {
    const e1 = await ok(GIFSY, 'campaigns/c1/outlets/e1');
    expect(e1.plays.map((p: { spinNo: number; result: string; forcedLoss: boolean; lossReason: string | null }) => [p.spinNo, p.result, p.forcedLoss, p.lossReason])).toEqual([
      [1, 'WIN', false, null], [2, 'LOSE', true, 'ALREADY_WON'], [3, 'LOSE', true, 'ALREADY_WON'],
    ]);
    expect(e1.outlet).toMatchObject({ forcedLosses: 2, ownWinChanceBp: 700, casesPurchased: 12.5 });
    expect((await ok(GIFSY, 'campaigns/c1/outlets/e2')).claim).toMatchObject({ panNumber: PAN, hasPanPhoto: true, recheckNeeded: true, prizeValuePaise: '250000' });
  });
});

describe('a stopped campaign with nothing stored as forfeited', () => {
  it('shows, counts, filters and exports the unchosen win as FORFEITED everywhere', async () => {
    expect((await pg.prisma.spinWin.findUniqueOrThrow({ where: { id: 'w-old1' } })).claimStatus).toBe('WON');
    for (const who of [GIFSY, ADMIN, sales('X1'), zonal('T1')]) {
      const summary = await ok(who, 'campaigns/ended/summary');
      expect(summary.campaign.state).toBe('STOPPED');
      expect(summary.totals).toMatchObject({ wins: 2, notChosen: 0, forfeited: 1, chosen: 1 });
      expect(ids(await ok(who, 'campaigns/ended/winners?claimStatus=FORFEITED'))).toEqual(['old1']);
      expect(ids(await ok(who, 'campaigns/ended/outlets?claimStatus=WON'))).toEqual([]);
      expect(ids(await ok(who, 'campaigns/ended/winners?claimStatus=WON,CHOSEN'))).toEqual(['old2']);
      expect((await ok(who, 'campaigns/ended/outlets/old1')).claim.claimStatus).toBe('FORFEITED');
    }
    const [, winners] = await sheets(ADMIN, 'campaigns/ended/export.xlsx');
    expect(winners.map((r) => r['Claim status'])).toEqual(['Forfeited (gift not chosen in time)', 'Gift chosen']);
  });
});

describe('search, filters and paging', () => {
  it.each([
    ['q=SHOP%20E1', ['e1']],
    ['q=e5', ['e5']],
    ['q=9876500001', ['e2']],
    ['q=%25', ['e6']], // % and _ are ordinary characters
    ['q=f_s', ['e6']],
    ['tierId=c1-silver', ['e3', 'e7']],
    ['zone=%20south%20', ['e5']],
    ['won=yes', ['e1', 'e2', 'e5', 'e7']],
    ['won=no', ['e3', 'e4', 'e6', 'e8']],
    ['spins=NOT_STARTED', ['e3', 'e4', 'e6', 'e8']],
    ['spins=UNUSED', ['e2', 'e3', 'e4', 'e6', 'e7', 'e8']],
    ['spins=FINISHED', ['e1', 'e5']],
    ['claimStatus=WON,CHOSEN,SENT_BACK', ['e1', 'e5', 'e7']],
    ['fulfilmentStatus=DISPATCHED', ['e2']],
    ['won=yes&zone=North&tierId=c1-gold', ['e1', 'e2']],
  ])('%s', async (query, expected) => {
    const list = await ok(ADMIN, `campaigns/c1/outlets?${query}`);
    expect(ids(list)).toEqual(expected);
    expect(list.total).toBe(expected.length);
  });

  it('refuses unknown values and unknown filters', async () => {
    for (const query of ['claimStatus=NOPE', 'claimStatus=toString', 'fulfilmentStatus=X', 'spins=ALL', 'limit=101', 'page=0', 'clientId=b']) {
      expect({ query, status: (await get(ADMIN, `campaigns/c1/outlets?${query}`)).status }).toEqual({ query, status: 400 });
    }
  });

  it('pages do not overlap and cover everything', async () => {
    const seen: string[] = [];
    for (const page of [1, 2, 3]) {
      const body = await ok(ADMIN, `campaigns/c1/outlets?limit=3&page=${page}`);
      expect(body).toMatchObject({ total: 8, page, limit: 3 });
      seen.push(...body.items.map((i: { entryId: string }) => i.entryId));
    }
    expect(seen.sort()).toEqual(ALL);
  });

  it('5,000 outlets: the number of database queries does not grow with the rows', async () => {
    const spy = jest.spyOn(PgClient.prototype, 'query');
    const queries = async (path: string) => {
      spy.mockClear();
      const body = await ok(sales('X1'), path);
      return { n: spy.mock.calls.length, body };
    };
    try {
      const small = await queries('campaigns/big/outlets?limit=2');
      const large = await queries('campaigns/big/outlets?limit=100&page=25');
      expect(small.n).toBeGreaterThan(0);
      expect([small.body.total, large.body.total, large.body.items.length]).toEqual([2500, 2500, 100]);
      expect(large.n).toBe(small.n);
      const summary = await queries('campaigns/big/summary');
      expect(summary.body.totals).toMatchObject({ outletsListed: 2500, spinsTotal: 5000 });
      expect(summary.n).toBeLessThan(20);
    } finally {
      spy.mockRestore();
    }
  });
});

type Sheet = Record<string, unknown>[];
async function sheets(who: Login, path: string): Promise<Sheet[]> {
  login = who;
  const res = await request(app.getHttpServer()).get(`/spin/results/${path}`).buffer(true).parse((r, done) => {
    const chunks: Buffer[] = [];
    r.on('data', (b: Buffer) => chunks.push(b));
    r.on('end', () => done(null, Buffer.concat(chunks)));
  });
  expect(res.status).toBe(200);
  const wb = XLSX.read(res.body as Buffer, { type: 'buffer' });
  expect(wb.SheetNames).toEqual(path.includes('ca-winners') ? ['Winners', 'About'] : ['Outlets', 'Winners', 'Summary', 'Gift stock', 'About']);
  return wb.SheetNames.map((n) => XLSX.utils.sheet_to_json<Record<string, unknown>>(wb.Sheets[n], { defval: null }));
}

describe('Excel', () => {
  it.each([['client admin', ADMIN], ['MIS', MIS]])('%s: same outlets and winners as the screen, no PAN, chance or forced loss', async (_n, who) => {
    const [outlets, winners, summary, stock, about] = await sheets(who, 'campaigns/c1/export.xlsx');
    expect(outlets.map((r) => r['Outlet ID']).sort()).toEqual(ALL.map((e) => e.toUpperCase()));
    expect(winners.map((r) => r['Outlet ID']).sort()).toEqual(['E1', 'E2', 'E5', 'E7']);
    expect(winners.find((r) => r['Outlet ID'] === 'E2')).toMatchObject({ 'Winner name': 'Asha', Address: '1 Main Rd', Gift: 'Mixer', 'Gift value (Rs)': 2500, 'Delivery status': 'Dispatched', 'Sales person': 'Name X1' });
    expect(about.find((r) => r.Item === 'Outlets in this file')?.Value).toBe(8);
    const text = JSON.stringify([outlets, winners, summary, stock, about]);
    expect(text).not.toMatch(new RegExp(PAN, 'i'));
    expect(text).not.toMatch(/1234.?F/i);
    expect(winners.find((r) => r['Outlet ID'] === 'E7')).toMatchObject({ 'Reason sent back': 'PAN [PAN hidden] is unclear', 'Reason cancelled': 'Card says [PAN hidden] or [PAN hidden]' });
    expect(Object.keys({ ...outlets[0], ...winners[0], ...summary[0], ...stock[0] }).join()).not.toMatch(/PAN|chance|Spins lost|winner limit|Re-check/i);
  });

  it('Gifsy: adds PAN number, own win chance and forced losses; a formula in a name is plain text; the download is audited', async () => {
    await pg.prisma.auditLog.deleteMany({});
    const [outlets, winners] = await sheets(GIFSY, 'campaigns/c1/export.xlsx');
    expect(winners.find((r) => r['Outlet ID'] === 'E2')).toMatchObject({ 'PAN number': PAN, 'PAN photo': 'Yes', 'Re-check needed': 'Yes' });
    expect(outlets.find((r) => r['Outlet ID'] === 'E1')).toMatchObject({ 'Own win chance (%)': 7, 'Spins lost because the outlet had already won': 2 });
    expect(outlets.find((r) => r['Outlet ID'] === 'E4')?.['Outlet name']).toBe(`'=HYPERLINK("http://evil","x")`);
    const log = await pg.prisma.auditLog.findMany();
    expect(log).toHaveLength(1);
    expect(log[0]).toMatchObject({ actorId: 'gifsy', action: 'EXPORT', entityType: 'SpinResultsExport', entityId: 'c1', newValues: { outlets: 8, winners: 4 }, metadata: { clientId: 'a', role: 'GIFSY_ADMIN', panNumbers: true } });
  });

  it('follows the filters, and says so when nothing matches', async () => {
    const [outlets, winners] = await sheets(ADMIN, 'campaigns/c1/export.xlsx?tierId=c1-silver');
    expect([outlets.length, winners.length]).toEqual([2, 1]);
    const [none] = await sheets(ADMIN, 'campaigns/c1/export.xlsx?q=nothing-like-this');
    expect(none.map((r) => r['Outlet ID'])).toEqual(['No outlets match these filters.']);
  });
});

describe('the current mobile', () => {
  beforeAll(async () => {
    const p = pg.prisma;
    await p.outlet.update({ where: { id: 'o1' }, data: { phone: '+91 98111-22001' } }); // e1: registered number changed
    // e3: the outlet's login is switched off, so nobody can sign in.
    await p.user.create({ data: { id: 'u-off', clientId: 'a', name: 'Off', role: 'SSS', phone: '9811122003', status: 'INACTIVE' } });
    await p.channelPartner.create({ data: { id: 'p-off', clientId: 'a', userId: 'u-off', partnerCode: 'OFF', businessName: 'Off', ownerName: 'Off', phone: '9811122003' } });
    await p.outlet.update({ where: { id: 'o3' }, data: { partnerId: 'p-off' } });
  });
  afterAll(async () => {
    await pg.prisma.outlet.updateMany({ where: { id: { in: ['o1', 'o3'] } }, data: { phone: null, partnerId: null } });
  });

  it.each([['Gifsy', GIFSY], ['client admin', ADMIN], ['MIS', MIS], ['rep', sales('X1')], ['zonal admin', zonal('T1')]])('%s: rows, detail and search use the registered number, with the reason when nobody can sign in', async (_n, who) => {
    const { items } = await ok(who, 'campaigns/c1/outlets');
    const shown = (id: string) => items.filter((i: { entryId: string }) => i.entryId === id).map((i: { mobile: string; mobileProblem: string | null }) => [i.mobile, i.mobileProblem])[0];
    expect(shown('e1')).toEqual(['9811122001', null]);
    expect(shown('e2')).toEqual(['9876500001', null]);
    expect(shown('e3')).toEqual(['', expect.stringMatching(/switched off/)]);
    expect((await ok(who, 'campaigns/c1/outlets/e1')).outlet.mobile).toBe('9811122001');
    expect((await ok(who, 'campaigns/c1/winners')).items.find((i: { entryId: string }) => i.entryId === 'e1').mobile).toBe('9811122001');
    for (const q of ['9811122001', '98111%2022001', '1122001']) {
      expect(ids(await ok(who, `campaigns/c1/outlets?q=${q}`))).toEqual(['e1']);
      expect(ids(await ok(who, `campaigns/c1/winners?q=${q}`))).toEqual(['e1']);
    }
    // The old uploaded number is no longer e1's, and a blocked outlet has none.
    for (const q of ['9876500000', '9811122003', '9876500002']) expect(ids(await ok(who, `campaigns/c1/outlets?q=${q}`))).toEqual([]);
  });

  it('Excel shows and finds the same number, and the reason', async () => {
    const [outlets, winners] = await sheets(ADMIN, 'campaigns/c1/export.xlsx');
    expect(outlets.find((r) => r['Outlet ID'] === 'E1')).toMatchObject({ Mobile: '9811122001', 'Mobile problem': null });
    expect(outlets.find((r) => r['Outlet ID'] === 'E3')?.['Mobile problem']).toMatch(/switched off/);
    expect(winners.find((r) => r['Outlet ID'] === 'E1')).toMatchObject({ Mobile: '9811122001' });
    expect((await sheets(ADMIN, 'campaigns/c1/export.xlsx?q=9811122001'))[0].map((r) => r['Outlet ID'])).toEqual(['E1']);
  });
});

describe('PAN photo', () => {
  const link = 'campaigns/c1/winners/w-e2/pan-photo-link';
  const views = () => pg.prisma.spinChange.findMany({ where: { action: 'PAN_PHOTO_VIEW' }, orderBy: { createdAt: 'asc' } });
  const pathOf = (url: string) => url.replace('/api/spin/results/', '');
  beforeEach(async () => {
    await pg.prisma.spinChange.deleteMany({});
    openFile.mockReset().mockImplementation(async () => ({ stream: Readable.from([Buffer.from('photo')]), size: 5, contentType: 'image/jpeg' }));
  });

  it('records each view, then returns a two-minute link that shows the photo', async () => {
    const before = Date.now();
    const res = await post(GIFSY, link);
    expect(res.status).toBe(200);
    expect(Object.keys(res.body).sort()).toEqual(['expiresAt', 'url']);
    expect(new Date(res.body.expiresAt).getTime() - before).toBeLessThanOrEqual(125_000);
    expect(await views()).toMatchObject([{ clientId: 'a', campaignId: 'c1', entityType: 'WIN', entityId: 'w-e2', winId: 'w-e2', actorUserId: 'gifsy', actorRole: 'GIFSY_ADMIN' }]);
    const photo = await get(GIFSY, pathOf(res.body.url));
    expect(photo.status).toBe(200);
    expect(photo.body.toString()).toBe('photo');
    expect(photo.headers).toMatchObject({ 'content-type': 'image/jpeg', 'content-disposition': 'inline', 'cache-control': 'private, no-store', 'x-content-type-options': 'nosniff' });
    expect(openFile).toHaveBeenCalledWith('spin-private/a/pan.jpg');
    await post(GIFSY, link);
    expect(await views()).toHaveLength(2);
  });

  it('no record, no link', async () => {
    const spy = jest.spyOn(pg.prisma, '$transaction').mockRejectedValueOnce(new Error('database down') as never);
    const res = await post(GIFSY, link);
    expect(res.status).toBe(500);
    expect(JSON.stringify(res.body)).not.toContain('token');
    spy.mockRestore();
    expect(await views()).toHaveLength(0);
  });

  it('refuses another login, another client, an expired link and any other token', async () => {
    const { url } = (await post(GIFSY, link)).body;
    expect((await get({ ...GIFSY, sub: 'someone-else' }, pathOf(url))).status).toBe(404);
    expect((await get({ ...GIFSY, clientId: 'b' }, pathOf(url))).status).toBe(404);
    const jwt = new JwtService({});
    const claims = { typ: 'spin-pan-photo', win: 'w-e2', clientId: 'a', by: 'gifsy' };
    const bad = [
      jwt.sign(claims, { secret: SECRET, expiresIn: -1 }),
      jwt.sign(claims, { secret: 'wrong', expiresIn: 60 }),
      jwt.sign({ ...claims, typ: 'docview' }, { secret: SECRET, expiresIn: 60 }),
      'rubbish',
    ];
    for (const token of bad) expect((await get(GIFSY, `pan-photo?token=${token}`)).status).toBe(404);
    expect(openFile).not.toHaveBeenCalled();
  });

  it('a winner without a photo gives no link and no record; an unsafe file is only ever downloaded', async () => {
    expect((await post(GIFSY, 'campaigns/c1/winners/w-e1/pan-photo-link')).status).toBe(404);
    expect((await post(GIFSY, 'campaigns/ended/winners/w-e2/pan-photo-link')).status).toBe(404); // wrong campaign
    expect(await views()).toHaveLength(0);
    openFile.mockResolvedValue({ stream: Readable.from([Buffer.from('<script>')]), size: 8, contentType: 'text/html' });
    const res = await get(GIFSY, pathOf((await post(GIFSY, link)).body.url));
    expect(res.headers).toMatchObject({ 'content-type': 'application/octet-stream', 'content-disposition': 'attachment; filename="pan-photo"' });
  });
});

describe('database slots', () => {
  const LINK = 'campaigns/c1/winners/w-e2/pan-photo-link';
  const REPORTS = ['summary', 'outlets', 'winners', 'outlets/e2', 'export.xlsx'];
  const busy = { success: false, error: expect.stringMatching(/busy right now and nothing was saved/), details: { code: 'BUSY' } };

  it.each(REPORTS)('%s waits for the slot for long work, then reads one snapshot', async (path) => {
    expect((await waitsForSlot(pg.prisma, 'long', () => get(ADMIN, `campaigns/c1/${path}`))).status).toBe(200);
  });

  it('a report is read-only on one REPEATABLE READ snapshot with 30 seconds', async () => {
    const spy = jest.spyOn(pg.prisma, '$transaction');
    await ok(ADMIN, 'campaigns/c1/summary');
    expect(spy.mock.calls.map((c) => c[1])).toEqual([expect.objectContaining({ isolationLevel: 'RepeatableRead', timeout: 30_000 })]);
    spy.mockRestore();
  });

  it('the PAN view waits for a staff slot, but not for a long report, and the link comes only after the record', async () => {
    await pg.prisma.spinChange.deleteMany({});
    const release = holdStaffSlots(pg.prisma, 'long');
    expect((await post(GIFSY, LINK)).status).toBe(200);
    await release();
    const before = Date.now();
    const res = await waitsForSlot(pg.prisma, 'all', () => post(GIFSY, LINK));
    expect(new Date(res.body.expiresAt).getTime() - before).toBeGreaterThanOrEqual(120_300); // two full minutes after the wait
    expect(await pg.prisma.spinChange.count({ where: { action: 'PAN_PHOTO_VIEW' } })).toBe(2);
  });

  it('BUSY reaches the screens in the normal shape; no link and no record', async () => {
    await pg.prisma.spinChange.deleteMany({});
    const release = holdStaffSlots(pg.prisma, 'all', true);
    const answers: request.Response[] = [];
    for (const path of REPORTS) answers.push(await get(ADMIN, `campaigns/c1/${path}`));
    answers.push(await post(GIFSY, LINK));
    await release();
    for (const res of answers) expect([res.status, res.body]).toEqual([409, busy]);
    expect(await pg.prisma.spinChange.count()).toBe(0);
  });

  it('a report that ran out of time never asks anyone to check whether it was saved', async () => {
    const spy = jest.spyOn(pg.prisma, '$transaction').mockRejectedValueOnce(Object.assign(new Error('Transaction not found'), { code: 'P2028' }) as never);
    const res = await get(ADMIN, 'campaigns/c1/summary');
    spy.mockRestore();
    expect([res.status, res.body]).toEqual([409, busy]);
  });
});

describe('the reports: deliveries, summary, gift stock and the winners for the CA', () => {
  const GIFT = { valuePaise: 250050n, sortOrder: 1 };
  const own = { campaignId: 'rep', clientId: 'a' };
  const day = (d: string) => new Date(`${d}T00:00:00+05:30`);
  /** [entry, tier, zone, claim, delivery, parcels, PAN] */
  type Case = [id: string, tier: string, zone: string, claim: string, delivery: string, parcels: object[], pan?: string | null];
  const failed = (failedParcel: 'LOST' | 'RETURNED' | null, outcomeNote: string) => ({ outcome: 'FAILED', outcomeAt: day('2026-10-05'), outcomeNote, failedParcel });
  const CASES: Case[] = [
    ['r1', 'gold', 'North', 'CHECKED', 'DELIVERED', [failed('LOST', `Shop shut, PAN ${PAN}`), { outcome: 'DELIVERED', outcomeAt: day('2026-10-09'), outcomeNote: 'Remark for Gifsy' }], PAN],
    ['r2', 'gold', 'north ', 'CHECKED', 'FAILED', [failed('LOST', 'Truck burnt')], PAN],
    ['r3', 'gold', 'South', 'SUBMITTED', 'NOT_SENT', [], null],
    ['r4', 'gold', 'South', 'CANCELLED', 'FAILED', [failed('RETURNED', 'Refused')], PAN],
    ['r8', 'gold', 'South', 'CANCELLED', 'FAILED', [failed('LOST', 'Stolen'), failed('RETURNED', 'Refused')], PAN],
    ['r5', 'gold', 'South', 'WON', 'NOT_SENT', []],
    ['r6', 'silver', 'South', 'CHECKED', 'DISPATCHED', [{}], PAN],
  ];

  beforeAll(async () => {
    const p = pg.prisma;
    await p.spinCampaign.create({ data: { id: 'rep', clientId: 'a', code: 'rep', name: 'Report', status: 'LIVE', startAt: at(-10), endAt: at(10), createdById: 'gifsy' } });
    // Silver is named so that A-Z would put it first: the campaign's own order must win.
    await p.spinTier.createMany({ data: [{ id: 'rep-gold', ...own, name: 'Gold', nameKey: 'GOLD', sortOrder: 1 }, { id: 'rep-silver', ...own, name: 'A silver', nameKey: 'A SILVER', sortOrder: 2 }] });
    for (const t of ['gold', 'silver']) await p.spinRule.create({ data: { id: `rep-${t}-r`, ...own, tierId: `rep-${t}`, zoneName: 'North', zoneKey: 'NORTH', winChanceBp: 5000, cap: 5 } });
    await p.spinPrize.createMany({
      data: [
        // Units taken: r1 twice (one lost), r2 (lost, not replaced), r3, r8 once (lost). What came back from r4 and r8 is free again.
        { id: 'rep-gold-p', ...own, ...GIFT, tierId: 'rep-gold', name: 'Mixer', stock: 10, reserved: 5, lostUnits: 3 },
        { id: 'rep-silver-p', ...own, ...GIFT, tierId: 'rep-silver', name: 'Lamp', stock: 3, reserved: 1 },
        { id: 'rep-silver-old', ...own, ...GIFT, sortOrder: 2, tierId: 'rep-silver', name: 'Old lamp', stock: 2, retiredAt: at(-1) },
      ],
    });
    let mobile = 9_700_000_000;
    for (const [id, tier, zoneName, claimStatus, fulfilmentStatus, parcels, panNumber] of [...CASES, ['r7', 'silver', 'North', '', '', []] as Case]) {
      await p.spinEntry.create({
        data: { id, ...own, outletKey: `ID:${id}`, outletCode: id.toUpperCase(), name: `Shop ${id}`, mobile: String(mobile++), tierId: `rep-${tier}`, zoneName, zoneKey: zoneName.trim().toUpperCase(), spinsTotal: 3, spinsUsed: claimStatus ? 2 : 0, createdById: 'gifsy' },
      });
      if (!claimStatus) continue;
      await p.spinPlay.create({ data: { id: `pl-${id}`, ...own, entryId: id, seq: 1, requestKey: 'k1', result: 'WIN', chanceBp: 700, door: 'LINK' } });
      await p.spinWin.create({
        data: {
          id: `w-${id}`, ...own, entryId: id, playId: `pl-${id}`, tierId: `rep-${tier}`, tierName: tier, ruleId: `rep-${tier}-r`, zoneKey: zoneName.trim().toUpperCase(), zoneName,
          claimStatus: claimStatus as 'WON', fulfilmentStatus: fulfilmentStatus as 'NOT_SENT', claimantName: `Winner ${id}`, panNumber, panSource: panNumber ? 'KYC' : null,
          ...(claimStatus === 'WON' ? {} : { prizeId: `rep-${tier}-p`, prizeName: tier === 'gold' ? 'Mixer' : 'Lamp', prizeValuePaise: GIFT.valuePaise, chosenAt: at(-2) }),
        },
      });
      for (const [i, x] of parcels.entries()) {
        await p.spinDispatch.create({
          data: { ...own, winId: `w-${id}`, attemptNo: i + 1, prizeId: `rep-${tier}-p`, courier: 'BlueDart', trackingNumber: `${id}-T${i + 1}`, dispatchedAt: day('2026-10-03'), dispatchedById: 'gifsy', recipientName: 'A', recipientMobile: '9876543210', recipientAddress: 'X', ...x },
        });
      }
    }
  }, 60_000);

  const row = (sheet: Sheet, id: string) => sheet.find((r) => r['Outlet ID'] === id)!;

  it('winners: the latest parcel, every failure with its reason, and no PAN for the client', async () => {
    const [, winners] = await sheets(ADMIN, 'campaigns/rep/export.xlsx');
    expect(row(winners, 'R1')).toMatchObject({
      'Delivery status': 'Delivered', 'Parcels sent': 2, 'Courier (latest parcel)': 'BlueDart', 'Tracking number (latest parcel)': 'r1-T2', 'Sent on (latest parcel)': '2026-10-03', 'Delivered on': '2026-10-09',
      'Failed deliveries and why': 'Parcel 1, 2026-10-05: Shop shut, PAN [PAN hidden] (parcel lost)',
    });
    expect(row(winners, 'R3')).toMatchObject({ 'Parcels sent': 0, 'Tracking number (latest parcel)': null, 'Delivered on': null, 'Failed deliveries and why': null });
    expect(row(winners, 'R6')).toMatchObject({ 'Delivery status': 'Dispatched', 'Delivered on': null });
    expect(JSON.stringify(winners)).not.toMatch(/ABCDE1234F|Remark for Gifsy/);
    const [, own] = await sheets(GIFSY, 'campaigns/rep/export.xlsx');
    expect(String(row(own, 'R1')['Failed deliveries and why'])).toContain(PAN);
  });

  it('the client reads the reason of a failure on screen, but not a remark on a delivered parcel; the field reads neither', async () => {
    const { claim } = await ok(ADMIN, 'campaigns/rep/outlets/r1');
    expect(claim.deliveries.map((d: { outcomeNote: string; failedParcel: string }) => [d.outcomeNote, d.failedParcel])).toEqual([['Shop shut, PAN [PAN hidden]', 'LOST'], [null, null]]);
  });

  it('summary: one zone however it was typed, the order of the campaign, and the same counts as the screen', async () => {
    const [, , summary] = await sheets(ADMIN, 'campaigns/rep/export.xlsx');
    expect(summary.map((r) => [r.Split, r.Tier, r.Zone])).toEqual([
      ['Total', 'All', 'All'], ['By tier', 'Gold', 'All'], ['By tier', 'A silver', 'All'], ['By zone', 'All', 'North'], ['By zone', 'All', 'South'],
      ['By tier and zone', 'Gold', 'North'], ['By tier and zone', 'Gold', 'South'], ['By tier and zone', 'A silver', 'North'], ['By tier and zone', 'A silver', 'South'],
    ]);
    expect(summary[0]).toMatchObject({
      Outlets: 8, 'Outlets that have spun': 7, 'Spins given': 24, 'Spins used': 14, 'Spins unused': 10, Winners: 7, Cancelled: 2, 'Winners sent a gift': 3, 'Gifts delivered': 1,
      'Value of gifts chosen (Rs)': 10002, 'Value of gifts delivered (Rs)': 2500.5,
    });
    const screen = await ok(ADMIN, 'campaigns/rep/summary');
    const same = (r: Record<string, unknown>, s: Record<string, number>) =>
      expect([r.Outlets, r['Outlets that have spun'], r['Spins given'], r['Spins used'], r.Winners, r['Won, gift not chosen'], r['Gift chosen'], r['Details submitted'], r.Checked, r['Sent back for correction'], r.Cancelled, r['Spins unused'], r['Forfeited (gift not chosen in time)']]).toEqual(
        [s.outletsListed, s.outletsSpun, s.spinsTotal, s.spinsUsed, s.wins, s.notChosen, s.chosen, s.submitted, s.checked, s.sentBack, s.cancelled, s.spinsUnused, s.forfeited],
      );
    same(summary[0], screen.totals);
    screen.byTier.forEach((s: Record<string, number>, i: number) => same(summary[1 + i], s));
    screen.byZone.forEach((s: Record<string, number>, i: number) => same(summary[3 + i], s));
    screen.byTierAndZone.forEach((s: Record<string, number>, i: number) => same(summary[5 + i], s));
    const [, , ended] = await sheets(ADMIN, 'campaigns/ended/export.xlsx');
    same(ended[0], (await ok(ADMIN, 'campaigns/ended/summary')).totals);
    expect(ended[0]['Forfeited (gift not chosen in time)']).toBe(1);
    const [, about] = await sheets(GIFSY, 'campaigns/ended/ca-winners.xlsx');
    expect(about.find((r) => r.Item === 'Left out: forfeited, gift not chosen in time')?.Value).toBe(1);
  });

  it('gift stock: always the whole campaign, and it adds up; the summary follows the filters', async () => {
    const [, , summary, stock, about] = await sheets(ADMIN, 'campaigns/rep/export.xlsx?tierId=rep-silver');
    expect(summary[0]).toMatchObject({ Outlets: 2, Winners: 1 });
    expect(about.find((r) => r.Item === 'Summary sheet')?.Value).toMatch(/filters apply/);
    expect(stock.map((r) => [r.Gift, r.Loaded, r.Won, r['Winners sent this gift'], r['On the way'], r.Delivered, r['Lost in delivery'], r['Winners waiting for a replacement'], r.Left])).toEqual([
      ['Mixer', 10, 3, 2, 0, 1, 3, 1, 5],
      ['Lamp', 3, 1, 1, 1, 0, 0, 0, 2],
      ['Old lamp', 2, 0, 0, 0, 0, 0, 0, 2],
    ]);
    for (const r of stock) expect(r.Loaded).toBe(Number(r.Won) + Number(r['Lost in delivery']) - Number(r['Winners waiting for a replacement']) + Number(r.Left));
    expect(stock.map((r) => r['Removed from the campaign'])).toEqual(['No', 'No', 'Yes']);
  });

  it('winners for the CA: every winner with a gift, a missing PAN in capitals, what was left out, and an audit row', async () => {
    await pg.prisma.auditLog.deleteMany({});
    const [winners, about] = await sheets(GIFSY, 'campaigns/rep/ca-winners.xlsx');
    expect(winners.map((r) => [r['Outlet ID'], r['PAN number'], r['PAN from'], r['Details checked by Gifsy'], r['Gift value (Rs)'], r['Delivered on']])).toEqual([
      ['R1', PAN, 'Approved KYC', 'Yes', 2500.5, '2026-10-09'],
      ['R2', PAN, 'Approved KYC', 'Yes', 2500.5, null],
      ['R3', 'MISSING', null, 'No', 2500.5, null],
      ['R6', PAN, 'Approved KYC', 'Yes', 2500.5, null],
    ]);
    const said = Object.fromEntries(about.map((r) => [r.Item, r.Value]));
    expect(said).toMatchObject({ 'Winners in this file': 4, 'Winners with NO PAN number': 1, 'Left out: gift not chosen yet': 1, 'Left out: cancelled claims': 2, 'Value of gifts delivered (Rs)': 2500.5 });
    expect(said.Tax).toMatch(/NOT calculated/);
    expect(await pg.prisma.auditLog.findMany()).toEqual([
      expect.objectContaining({ actorId: 'gifsy', action: 'EXPORT', entityType: 'SpinCaWinnersExport', entityId: 'rep', newValues: { winners: 4, panMissing: 1 }, metadata: expect.objectContaining({ clientId: 'a', panNumbers: true }) }),
    ]);
  });
});
