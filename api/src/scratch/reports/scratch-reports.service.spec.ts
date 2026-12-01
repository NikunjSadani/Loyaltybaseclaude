/**
 * WP-W7 — ScratchReportsService with a mocked Prisma: masking proof (SALES never receive an unrevealed amount — list,
 * export and dashboard; HO / Gifsy / MIS do), scope (SALES = me + downline incl. removed reps; others = brand),
 * Excel only for ZNM / NSM SALES (OQ-19) + HO / Gifsy / MIS, loud export cap, tenant isolation, /me nav per role,
 * and the controller role matrix (MIS GET-only; no GIFSY_STAFF; ScratchFeatureGuard on every route).
 * The SQL aggregates are exercised against real Postgres in the local runtime check (see the W7 report).
 */
import { ForbiddenException, NotFoundException, UnprocessableEntityException } from '@nestjs/common';
import { GUARDS_METADATA, METHOD_METADATA } from '@nestjs/common/constants';
import { RequestMethod } from '@nestjs/common';
import { Global, Module } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { ScratchReportsService, SCRATCH_EXPORT_MAX_REDEMPTIONS } from './scratch-reports.service';
import { ScratchMeController, ScratchReportsController } from './scratch-reports.controller';
import { ScratchReportsModule } from './scratch-reports.module';
import { ScratchFeatureGuard } from '../scratch-feature.guard';
import { ROLES_KEY } from '../../common/decorators/roles.decorator';
import { PrismaService } from '../../prisma/prisma.service';
import type { JwtPayload } from '../../common/decorators/current-user.decorator';

/* eslint-disable @typescript-eslint/no-explicit-any */

const T = 'pladisindia';
const NOW = Date.now();
const u = (role: string, extra: Partial<JwtPayload> = {}): JwtPayload => ({ sub: `u-${role}`, role, clientId: T, phone: '', name: role, ...extra });
const CAMPAIGN = { id: 'camp1', name: 'Diwali', code: 'DIW', redemptionOn: true, startsAt: new Date(NOW - 86_400_000), endsAt: new Date(NOW + 86_400_000) };

// Hierarchy: Z (ZNM, me for ZNM tests) → A (ASM) → X (XSR, live) + R (XSR, REMOVED). N (NSM) above Z.
const EDGES = [
  { id: 'su-N', reportingToId: null, userId: 'u-N', isActive: true, deletedAt: null },
  { id: 'su-Z', reportingToId: 'su-N', userId: 'u-Z', isActive: true, deletedAt: null },
  { id: 'su-A', reportingToId: 'su-Z', userId: 'u-A', isActive: true, deletedAt: null },
  { id: 'su-X', reportingToId: 'su-A', userId: 'u-X', isActive: true, deletedAt: null },
  { id: 'su-R', reportingToId: 'su-A', userId: 'u-R', isActive: false, deletedAt: new Date(NOW - 1000) },
];
const LEVEL: Record<string, string> = { 'su-N': 'NSM', 'su-Z': 'ZNM', 'su-A': 'ASM', 'su-X': 'XSR' };
/** login → salesUser id */
const ME: Record<string, string> = { 'u-SALES_HO': 'su-N', 'u-SALES_STATE_HEAD': 'su-Z', 'u-SALES_ASM': 'su-A', 'u-SALES_ISR': 'su-X' };

const redemptionRow = (over: Record<string, any> = {}) => ({
  id: 'r1',
  ref: 'SC-DIW-000001',
  createdAt: new Date(NOW - 60_000),
  cardCount: 2,
  casesBefore: '0',
  casesAfter: '12.5',
  outletMobile: '9876543210',
  outletProgress: 'SCRATCHING',
  firstOpenedAt: new Date(NOW - 50_000),
  upiCapturedAt: new Date(NOW - 40_000),
  scratchCompletedAt: null,
  linkIssuedAt: new Date(NOW - 60_000),
  linkSendCount: 1,
  zoneKey: 'NORTH',
  redeemedBySalesUser: { id: 'su-R', employeeCode: 'E9', deletedAt: new Date(NOW - 1000), user: { name: 'Removed Rep' }, hierarchyLevel: { code: 'XSR', name: 'XSR' } },
  outlet: { outletCode: '123456', name: 'Sharma Stores', inList: false },
  club: { id: 'club1', name: 'Gold' },
  cards: [
    { id: 'c1', cardNumber: 'PL-AAAAAAAA', slot: 1, amountPaise: 5_000n, revealedAt: new Date(NOW - 30_000), approvalStatus: 'PENDING', payoutStatus: 'NONE' },
    { id: 'c2', cardNumber: 'PL-BBBBBBBB', slot: 2, amountPaise: 777_700n, revealedAt: null, approvalStatus: 'PENDING', payoutStatus: 'NONE' },
  ],
  messages: [
    { kind: 'LINK', channel: 'WHATSAPP', status: 'SENT', error: null, createdAt: new Date(NOW - 60_000), sentAt: new Date(NOW - 59_000), attemptedAt: new Date(NOW - 60_000) },
    { kind: 'LINK', channel: 'SMS', status: 'FAILED', error: 'DLT refused', createdAt: new Date(NOW - 60_000), sentAt: null, attemptedAt: new Date(NOW - 60_000) },
  ],
  ...over,
});

function makePrisma(opts: { count?: number; rows?: any[]; staff?: any[] } = {}) {
  const p: any = {
    user: { findMany: jest.fn(async () => opts.staff ?? []) },
    salesUser: {
      findFirst: jest.fn(async ({ where }: any) => {
        const id = ME[where.userId];
        if (!id || where.clientId !== T) return null;
        return { id, employeeCode: `E-${id}`, user: { name: id }, hierarchyLevel: { code: LEVEL[id], name: LEVEL[id] } };
      }),
      findMany: jest.fn(async ({ where }: any) => (where.clientId === T ? EDGES.map((e) => ({ ...e, zone: null })) : [])),
    },
    scratchCampaign: {
      findFirst: jest.fn(async ({ where }: any) => (where.id === CAMPAIGN.id && where.clientId === T ? CAMPAIGN : null)),
      findMany: jest.fn(async () => [{ ...CAMPAIGN, clubs: [{ id: 'club1', name: 'Gold', sortOrder: 1 }] }]),
    },
    client: { findUnique: jest.fn(async () => ({ features: { scratchCards: true }, status: 'ACTIVE' })) },
    scratchClub: { findMany: jest.fn(async () => [{ id: 'club1', name: 'Gold', sortOrder: 1 }]) },
    scratchCard: { groupBy: jest.fn(async () => [{ campaignId: 'camp1', clubId: 'club1', _count: { _all: 3 } }]) },
    scratchRedemption: {
      findMany: jest.fn(async () => opts.rows ?? [redemptionRow()]),
      findFirst: jest.fn(async () => ({ id: 'r1' })),
      count: jest.fn(async () => opts.count ?? 1),
      groupBy: jest.fn(async () => [{ outletProgress: 'SCRATCHING', _count: { _all: 1 }, _sum: { cardCount: 2 } }]),
      aggregate: jest.fn(async () => ({ _count: { _all: 0 }, _sum: { cardCount: null } })),
    },
    scratchOutlet: { count: jest.fn(async () => 1) },
    scratchMessage: { count: jest.fn(async () => 0) },
    auditLog: { create: jest.fn(async () => ({})) },
    $queryRaw: jest.fn(async () => []),
  };
  return p;
}

const allocation = (total = 0) => ({ removedHolders: jest.fn(async () => ({ total, byClub: [], rows: [] })) });
const svcOf = (p = makePrisma()) => new ScratchReportsService(p, allocation() as any);

describe('masking proof (D1′ scope) — transactions list', () => {
  it.each(['SALES_ISR', 'SALES_ASM', 'SALES_STATE_HEAD', 'SALES_HO'])('%s never receives the unrevealed amount', async (role) => {
    const p = makePrisma();
    const out = await svcOf(p).redemptions(u(role), 'camp1', {});
    const json = JSON.stringify(out);
    expect(json).not.toContain('777700');
    expect(out.seesAmounts).toBe(false);
    const row = out.items[0];
    expect(row.cards[0]).toMatchObject({ amountPaise: '5000', revealed: true, amountHidden: false });
    expect(row.cards[1]).toMatchObject({ amountPaise: null, revealed: false, amountHidden: true });
    expect(row.totalAmountPaise).toBeNull();
    expect(row.revealedAmountPaise).toBe('5000');
    // the redemption total column is never even selected
    expect(p.scratchRedemption.findMany.mock.calls[0][0].select.totalAmountPaise).toBeUndefined();
  });

  it.each([['CLIENT_ADMIN', {}], ['MIS_USER', {}], ['GIFSY_ADMIN', { assumed: true }]] as const)('%s sees every amount and the total', async (role, extra) => {
    const out = await svcOf().redemptions(u(role, extra), 'camp1', {});
    expect(out.seesAmounts).toBe(true);
    expect(out.items[0].cards.map((c: any) => c.amountPaise)).toEqual(['5000', '777700']);
    expect(out.items[0].totalAmountPaise).toBe('782700');
  });

  it('rows carry the loud bits: not-in-list, removed redeemer, per-channel delivery with the failure', async () => {
    const row = (await svcOf().redemptions(u('CLIENT_ADMIN'), 'camp1', {})).items[0];
    expect(row.inList).toBe(false);
    expect(row.redeemedBy).toMatchObject({ name: 'Removed Rep', removed: true });
    expect(row.deliveryProblem).toBe(true);
    expect(row.delivery.find((d: any) => d.channel === 'SMS')).toMatchObject({ status: 'FAILED', error: 'DLT refused', problem: true });
  });

  // Owner decision 2026-11-30 (plan §2): staff screens + exports show the outlet mobile IN FULL to every staff role.
  it.each([['SALES_ISR', {}], ['SALES_HO', {}], ['CLIENT_ADMIN', {}], ['MIS_USER', {}], ['GIFSY_ADMIN', { assumed: true }]] as const)(
    '%s sees the outlet mobile in full (list + export)',
    async (role, extra) => {
      const row = (await svcOf().redemptions(u(role, extra), 'camp1', {})).items[0];
      expect(row.outletMobile).toBe('9876543210');
      expect((row as any).maskedMobile).toBeUndefined();
      if (role !== 'SALES_ISR') {
        const ex = (await svcOf().exportRedemptions(u(role, extra), 'camp1', {})).items[0];
        expect(ex.outletMobile).toBe('9876543210');
      }
    },
  );
});

describe('scope + filters', () => {
  it('SALES default scope = me + everyone below me INCLUDING removed reps', async () => {
    const p = makePrisma();
    await svcOf(p).redemptions(u('SALES_ASM'), 'camp1', {});
    const where = p.scratchRedemption.findMany.mock.calls[0][0].where;
    const scope = where.AND.find((w: any) => w.redeemedBySalesUserId)?.redeemedBySalesUserId.in;
    expect(new Set(scope)).toEqual(new Set(['su-A', 'su-X', 'su-R']));
    expect(where.AND[0]).toEqual({ clientId: T, campaignId: 'camp1' });
  });
  it('SALES scope=mine is only me; scope=all is refused', async () => {
    const p = makePrisma();
    await svcOf(p).redemptions(u('SALES_ASM'), 'camp1', { scope: 'mine' });
    expect(p.scratchRedemption.findMany.mock.calls[0][0].where.AND[1]).toEqual({ redeemedBySalesUserId: { in: ['su-A'] } });
    await expect(svcOf().redemptions(u('SALES_ASM'), 'camp1', { scope: 'all' })).rejects.toBeInstanceOf(ForbiddenException);
  });
  it('HO / MIS see the brand — no rep filter; scope=team refused', async () => {
    const p = makePrisma();
    await svcOf(p).redemptions(u('MIS_USER'), 'camp1', {});
    expect(p.scratchRedemption.findMany.mock.calls[0][0].where.AND).toEqual([{ clientId: T, campaignId: 'camp1' }]);
    await expect(svcOf().redemptions(u('CLIENT_ADMIN'), 'camp1', { scope: 'team' })).rejects.toBeInstanceOf(ForbiddenException);
  });
  it('a SALES user filtering on someone outside their team is refused', async () => {
    await expect(svcOf().redemptions(u('SALES_ASM'), 'camp1', { redeemedBy: 'su-N' })).rejects.toThrow(/not in your team/);
  });
  it('unknown progress values are refused loudly', async () => {
    await expect(svcOf().redemptions(u('CLIENT_ADMIN'), 'camp1', { progress: 'LINK_SENT,BOGUS' })).rejects.toThrow(/BOGUS/);
  });
  it('another tenant’s campaign is a 404; un-assumed Gifsy and GIFSY_STAFF are refused', async () => {
    await expect(svcOf().redemptions(u('CLIENT_ADMIN', { clientId: 'deoleo' }), 'camp1', {})).rejects.toBeInstanceOf(NotFoundException);
    await expect(svcOf().redemptions(u('GIFSY_ADMIN', { assumed: false }), 'camp1', {})).rejects.toBeInstanceOf(ForbiddenException);
    await expect(svcOf().redemptions(u('GIFSY_STAFF', { assumed: true }), 'camp1', {})).rejects.toBeInstanceOf(ForbiddenException);
  });
  it('resend: MIS never; closed campaign never (with the reason); Gifsy may also rotate', async () => {
    const mis = (await svcOf().redemptions(u('MIS_USER'), 'camp1', {})).items[0];
    expect(mis).toMatchObject({ canResend: false, canRotateLink: false });
    expect(mis.resendBlockedReason).toMatch(/View only/);
    const g = (await svcOf().redemptions(u('GIFSY_ADMIN', { assumed: true }), 'camp1', {})).items[0];
    expect(g).toMatchObject({ canResend: true, canRotateLink: true });
    const p = makePrisma();
    p.scratchCampaign.findFirst = jest.fn(async () => ({ ...CAMPAIGN, redemptionOn: false }));
    const closed = (await svcOf(p).redemptions(u('SALES_ASM'), 'camp1', {})).items[0];
    expect(closed.canResend).toBe(false);
    expect(closed.resendBlockedReason).toMatch(/switched off/);
  });
});

describe('Excel export (OQ-19: SALES only at ZNM / NSM; masked)', () => {
  it.each(['SALES_ISR', 'SALES_ASM'])('%s is refused (403)', async (role) => {
    await expect(svcOf().exportRedemptions(u(role), 'camp1', {})).rejects.toBeInstanceOf(ForbiddenException);
  });
  it.each(['SALES_STATE_HEAD', 'SALES_HO'])('%s (ZNM / NSM) gets the rows — still masked — and the download is audited', async (role) => {
    const p = makePrisma();
    const out = await svcOf(p).exportRedemptions(u(role), 'camp1', {});
    expect(JSON.stringify(out)).not.toContain('777700');
    expect(out.items[0].cards[1].amountHidden).toBe(true);
    expect(p.auditLog.create.mock.calls[0][0].data).toMatchObject({ action: 'EXPORT', entityType: 'ScratchRedemptionExport', entityId: 'camp1' });
    expect(p.auditLog.create.mock.calls[0][0].data.metadata).toMatchObject({ clientId: T, amountsMasked: true });
  });
  it('HO / MIS get amounts', async () => {
    const out = await svcOf().exportRedemptions(u('MIS_USER'), 'camp1', {});
    expect(out.items[0].cards[1].amountPaise).toBe('777700');
  });
  it('over the cap ⇒ 422 with the count (never a silently short file)', async () => {
    const p = makePrisma({ count: SCRATCH_EXPORT_MAX_REDEMPTIONS + 1 });
    await expect(svcOf(p).exportRedemptions(u('CLIENT_ADMIN'), 'camp1', {})).rejects.toBeInstanceOf(UnprocessableEntityException);
    expect(p.scratchRedemption.findMany).not.toHaveBeenCalled();
  });
});

describe('GET /me', () => {
  it('SALES with a team: Allocate + Redeem, no Setup; held per club; export only for ZNM', async () => {
    const z = await svcOf().me(u('SALES_STATE_HEAD'));
    expect(z.nav).toEqual({ dashboard: true, allocate: true, redeem: true, transactions: true, setup: false });
    expect(z).toMatchObject({ kind: 'SALES', seesAmounts: false, canExport: true, readOnly: false });
    expect(z.sales).toMatchObject({ levelCode: 'ZNM', hasTeam: true });
    expect(z.campaigns[0]).toMatchObject({ id: 'camp1', live: true, liveState: 'LIVE' });
    expect(z.campaigns[0].clubs[0]).toEqual({ id: 'club1', name: 'Gold', sortOrder: 1, held: 3 });
  });
  it('a rep with nobody below: no Allocate; ASM export refused', async () => {
    const x = await svcOf().me(u('SALES_ISR'));
    expect(x.nav.allocate).toBe(false);
    expect(x.sales?.hasTeam).toBe(false);
    expect((await svcOf().me(u('SALES_ASM'))).canExport).toBe(false);
  });
  it('HO / Gifsy / MIS', async () => {
    expect((await svcOf().me(u('CLIENT_ADMIN'))).nav).toEqual({ dashboard: true, allocate: true, redeem: false, transactions: true, setup: false });
    expect((await svcOf().me(u('GIFSY_ADMIN', { assumed: true }))).nav.setup).toBe(true);
    const mis = await svcOf().me(u('MIS_USER'));
    expect(mis).toMatchObject({ readOnly: true, seesAmounts: true, canExport: true });
    expect(mis.nav).toEqual({ dashboard: true, allocate: false, redeem: false, transactions: true, setup: false });
    expect(mis.campaigns[0].clubs[0]).toEqual({ id: 'club1', name: 'Gold', sortOrder: 1 });
  });
  it('a SALES login with no profile is refused loudly', async () => {
    await expect(svcOf().me(u('SALES_SO'))).rejects.toThrow(/profile was not found/);
  });
});

describe('dashboard', () => {
  it('SALES: no created / pool / issued value / UNZONED / OTP figures; removed-holders tile from W4', async () => {
    const p = makePrisma();
    p.$queryRaw = jest.fn(async () => []);
    const alloc = allocation(4);
    const d = await new ScratchReportsService(p, alloc as any).dashboard(u('SALES_ASM'), 'camp1');
    expect(d.clubs[0]).toMatchObject({ created: null, inPool: null, issuedValuePaise: null });
    expect(d.zones).toBeNull();
    expect(d.messages.otpFailed).toBeNull();
    expect(d.removedHolders.total).toBe(4);
    expect(alloc.removedHolders).toHaveBeenCalledWith(expect.objectContaining({ role: 'SALES_ASM' }), 'camp1');
    expect(d.notInList).toEqual({ redemptions: 1, outlets: 1 });
    expect(d.redemptions).toMatchObject({ total: 1, pendingLinks: 1 });
  });
  it('HO: per-club stock + values, UNZONED + forced off-ratio, message counters + waiting', async () => {
    const p = makePrisma();
    p.$queryRaw = jest.fn(async (strings: TemplateStringsArray) => {
      const sql = strings.join('?');
      if (sql.includes('AS created')) return [{ clubId: 'club1', created: 10, inPool: 4, held: 3, issued: 3, revealed: 1, issuedPaise: '30000', revealedPaise: '5000' }];
      if (sql.includes('DISTINCT ON')) return [
        { kind: 'LINK', channel: 'SMS', status: 'FAILED', createdAt: new Date(NOW) },
        { kind: 'LINK', channel: 'WHATSAPP', status: 'QUEUED', createdAt: new Date(NOW - 600_000) },
      ];
      if (sql.includes('BOOL_OR')) return [{ pending: 2, approved: 0, settled: 0, paid: 0, approvalNotified: false, creditedNotified: false }];
      if (sql.includes('audit_logs')) return [{ n: 2 }];
      return [];
    });
    p.scratchRedemption.aggregate = jest.fn(async () => ({ _count: { _all: 5 }, _sum: { cardCount: 9 } }));
    const d = await svcOf(p).dashboard(u('CLIENT_ADMIN'), 'camp1');
    expect(d.clubs[0]).toMatchObject({ created: 10, inPool: 4, held: 3, issued: 3, revealed: 1, issuedValuePaise: '30000' });
    expect(d.zones).toEqual({ unzonedRedemptions: 5, unzonedCards: 9, forcedOffRatio: 2 });
    expect(d.messages).toMatchObject({ failed: 1, neverSent: 1, waiting: { total: 1, approval: 1, approvalCards: 2 } });
    expect(d.messages.otpFailed).toBe(0);
  });
});

describe('zones', () => {
  it('SALES refused; HO gets UNZONED users + draws', async () => {
    await expect(svcOf().zones(u('SALES_HO'), 'camp1')).rejects.toBeInstanceOf(ForbiddenException);
    const p = makePrisma();
    p.salesUser.findMany = jest.fn(async () => [
      { id: 'su-N', zone: null, reportingToId: null, deletedAt: null },
      { id: 'su-Z', zone: ' north  zone ', reportingToId: 'su-N', deletedAt: null },
      { id: 'su-A', zone: null, reportingToId: 'su-Z', deletedAt: null },
    ]);
    p.scratchRedemption.groupBy = jest.fn(async () => [{ zoneKey: 'UNZONED', _count: { _all: 2 }, _sum: { cardCount: 3 } }]);
    const z = await svcOf(p).zones(u('CLIENT_ADMIN'), 'camp1');
    expect(z.zones).toEqual([{ zoneKey: 'NORTH ZONE', salesUsers: 2, redemptions: 0, cards: 0 }]);
    expect(z.unzoned).toEqual({ salesUsers: 1, redemptions: 2, cards: 3 });
  });
});

describe('controllers — role matrix + guards', () => {
  const roles = (proto: object, name: string): string[] => Reflect.getMetadata(ROLES_KEY, (proto as any)[name]) ?? [];
  const sales = ['SALES_HO', 'SALES_STATE_HEAD', 'SALES_ASM', 'SALES_SO', 'SALES_ISR'];
  it('every route is a GET (MIS read-only, OQ-10); readers = SALES + HO + Gifsy + MIS; zones = HO + Gifsy + MIS; never GIFSY_STAFF', () => {
    expect(roles(ScratchMeController.prototype, 'me')).toEqual([...sales, 'CLIENT_ADMIN', 'GIFSY_ADMIN', 'MIS_USER']);
    for (const m of ['dashboard', 'redemptions', 'exportRedemptions']) {
      expect(roles(ScratchReportsController.prototype, m)).toEqual([...sales, 'CLIENT_ADMIN', 'GIFSY_ADMIN', 'MIS_USER']);
    }
    expect(roles(ScratchReportsController.prototype, 'zones')).toEqual(['CLIENT_ADMIN', 'GIFSY_ADMIN', 'MIS_USER']);
    for (const [proto, names] of [
      [ScratchMeController.prototype, ['me']],
      [ScratchReportsController.prototype, ['dashboard', 'redemptions', 'exportRedemptions', 'zones']],
    ] as const) {
      for (const n of names) {
        expect(Reflect.getMetadata(METHOD_METADATA, (proto as any)[n])).toBe(RequestMethod.GET);
        expect(roles(proto, n)).not.toContain('GIFSY_STAFF');
      }
    }
  });
  it('both controllers sit behind ScratchFeatureGuard', () => {
    expect(Reflect.getMetadata(GUARDS_METADATA, ScratchMeController)).toContain(ScratchFeatureGuard);
    expect(Reflect.getMetadata(GUARDS_METADATA, ScratchReportsController)).toContain(ScratchFeatureGuard);
  });
  it('the module wires up (DI)', async () => {
    @Global()
    @Module({ providers: [{ provide: PrismaService, useValue: {} }], exports: [PrismaService] })
    class FakeGlobals {}
    const mod = await Test.createTestingModule({ imports: [FakeGlobals, ScratchReportsModule] }).compile();
    expect(mod.get(ScratchReportsService)).toBeInstanceOf(ScratchReportsService);
    await mod.close();
  });
});

describe('self-dealing flags (audit 2026-11-30) — HO / Gifsy / MIS only', () => {
  const risky = () => [
    redemptionRow({ id: 'r1', redeemedBySalesUserId: 'su-X', outletId: 'o1', outletMobile: '9000000002', upiIdSnapshot: null, outlet: { outletCode: '111111', name: 'A', inList: true, upiId: null } }),
    redemptionRow({ id: 'r2', redeemedBySalesUserId: 'su-X', outletId: 'o2', outletMobile: '9111111112', upiIdSnapshot: 'ok@ybl', outlet: { outletCode: '222222', name: 'B', inList: true, upiId: 'ok@ybl' } }),
  ];
  const staff = [{ phone: '+919000000002', name: 'Old SO', status: 'INACTIVE', deletedAt: null }];

  it('HO / MIS / Gifsy rows carry the flags (inactive staff phone ⇒ STAFF_MOBILE); clean rows carry []', async () => {
    for (const [role, extra] of [['CLIENT_ADMIN', {}], ['MIS_USER', {}], ['GIFSY_ADMIN', { assumed: true }]] as const) {
      const out = await svcOf(makePrisma({ rows: risky(), staff })).redemptions(u(role, extra), 'camp1', {});
      const byId = Object.fromEntries(out.items.map((r: any) => [r.id, r.flags]));
      expect(byId.r1).toEqual([{ code: 'STAFF_MOBILE', message: expect.stringMatching(/Old SO \(inactive/) }]);
      expect(byId.r2).toEqual([]);
    }
  });

  it('staff of EVERY status is loaded for flags, only staff roles', async () => {
    const p = makePrisma({ rows: risky(), staff });
    await svcOf(p).redemptions(u('CLIENT_ADMIN'), 'camp1', {});
    const where = p.user.findMany.mock.calls[0][0].where;
    expect(where).toEqual({ clientId: T, role: { in: expect.arrayContaining(['SALES_ISR', 'CLIENT_ADMIN']) } });
  });

  it('SALES never receive flags (null) and cannot filter by them', async () => {
    const p = makePrisma({ rows: risky(), staff });
    const out = await svcOf(p).redemptions(u('SALES_HO'), 'camp1', {});
    expect(out.items.every((r: any) => r.flags === null)).toBe(true);
    expect(p.user.findMany).not.toHaveBeenCalled();
    await expect(svcOf(makePrisma()).redemptions(u('SALES_HO'), 'camp1', { flagged: 'true' })).rejects.toThrow(ForbiddenException);
  });

  it('flagged=true narrows the list + export to the flagged ids', async () => {
    const p = makePrisma({ rows: risky(), staff });
    await svcOf(p).redemptions(u('CLIENT_ADMIN'), 'camp1', { flagged: 'true' });
    const listCall = p.scratchRedemption.findMany.mock.calls.find((c: any[]) => c[0].take !== undefined)[0];
    expect(JSON.stringify(listCall.where)).toContain('"id":{"in":["r1"]}');
    const e = makePrisma({ rows: risky(), staff });
    const out = await svcOf(e).exportRedemptions(u('MIS_USER'), 'camp1', { flagged: 'true' });
    expect((out.items as any[]).find((r) => r.id === 'r1').flags[0].code).toBe('STAFF_MOBILE');
  });

  it('dashboard "Needs attention": counts per rule + the rules as text for HO; null for SALES', async () => {
    const d = await svcOf(makePrisma({ rows: risky(), staff })).dashboard(u('CLIENT_ADMIN'), 'camp1');
    expect(d.needsAttention.selfDealing).toMatchObject({
      redemptions: 1,
      byRule: { STAFF_MOBILE: 1, STAFF_UPI: 0, REP_MANY_NEW_OUTLETS: 0, REP_SHARED_UPI_NAME: 0 },
      rules: expect.arrayContaining([expect.stringMatching(/phone of a staff member/)]),
    });
    const s2 = await svcOf(makePrisma({ rows: risky(), staff })).dashboard(u('SALES_HO'), 'camp1');
    expect(s2.needsAttention.selfDealing).toBeNull();
  });
});
