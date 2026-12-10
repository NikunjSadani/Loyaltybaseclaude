// Overview /kpis — optional program filter + the approved-KYC scope (owner 2026-12-09 "approved only everywhere").
// The partner-grain figures are raw SQL joined to ONE approved-owner subquery (overview-kyc-scope.ts
// approvedPartnerIdsSql) — executed on real Postgres in dashboards/overview-kyc-scope.pglite.spec.ts; here the SQL
// shape / params are pinned with a marker-keyed $queryRaw mock.
// Run: npx jest src/admin-core/dashboard-kpis.program-filter.spec.ts
import { Test } from '@nestjs/testing';
import { BadRequestException } from '@nestjs/common';
import { AdminCoreService } from './admin-core.service';
import { PrismaService } from '../prisma/prisma.service';
import { TenantService } from '../tenant/tenant.service';
import { TenantSettingsService } from '../tenant/tenant-settings.service';
import { SalesNotificationsService } from '../notifications/sales-notifications.service';
import { JwtPayload } from '../common/decorators/current-user.decorator';
import { istMonthBounds, istMonthKey } from '../common/ist-date';
import { joinsApprovedOwners, kpiRawCall, kpiRawMock, type KpiRawRows } from './kpis-raw-mock-spec';

let rows: KpiRawRows = {};
const raw = kpiRawMock(() => rows);
const mockPrisma = {
  $queryRaw: raw,
  kycSubmission: { count: jest.fn() },
  outlet: { findMany: jest.fn() },
};
const mockTenantSettings = { getVisibilityEnabledUncached: jest.fn(), getEffectiveSettings: jest.fn() };
// These cases run as an AMOUNT_UPLOAD tenant (Deoleo-style) unless a describe says otherwise.
const mockTenant = { resolveClient: jest.fn(), resolveVisibilityCaptureMode: jest.fn().mockResolvedValue('AMOUNT_UPLOAD') };
const user: JwtPayload = { sub: 'ca', role: 'CLIENT_ADMIN', clientId: 'bajaj', phone: '', name: '' };

const BASE_ROWS: KpiRawRows = {
  activePartners: 7,
  pendingVisibility: 2,
  wallets: { pos: 900, neg: 0, negN: 0 },
  payoutSummary: [{ status: 'PAID', n: 4, amt: BigInt(12345) }],
  pendingPayouts: { n: 6, amt: BigInt(500) },
  // live outlets (in the program) = 10, of them owned by an approved partner = 4 → 6 not counted.
  kycNotApprovedOutlets: { total: 10, approved: 4 },
};

async function makeSvc(prismaOverride: Record<string, unknown> = {}, tenant = mockTenant) {
  const mod = await Test.createTestingModule({
    providers: [
      AdminCoreService,
      { provide: PrismaService, useValue: { ...mockPrisma, ...prismaOverride } },
      { provide: TenantService, useValue: tenant },
      { provide: TenantSettingsService, useValue: mockTenantSettings },
      { provide: SalesNotificationsService, useValue: {} },
    ],
  }).compile();
  return mod.get(AdminCoreService);
}

const PARTNER_GRAIN = ['activePartners', 'wallets', 'payoutSummary', 'pendingPayouts'] as const;

describe('AdminCoreService.dashboardKpis — program filter + approved-KYC scope', () => {
  let svc: AdminCoreService;

  beforeEach(async () => {
    jest.clearAllMocks();
    rows = { ...BASE_ROWS };
    mockPrisma.kycSubmission.count.mockResolvedValue(3);
    // Raw DISTINCT values as Postgres returns them — incl. whitespace variants and a blank.
    mockPrisma.outlet.findMany.mockResolvedValue([
      { programName: ' Gold' }, { programName: ' ' }, { programName: 'Gold' }, { programName: 'Gold ' }, { programName: 'Silver' },
    ]);
    mockTenantSettings.getVisibilityEnabledUncached.mockResolvedValue(true);
    mockTenant.resolveVisibilityCaptureMode.mockResolvedValue('AMOUNT_UPLOAD');
    svc = await makeSvc();
  });

  it('absent / blank program → numbers from the approved-only queries; no program clause; Pending KYC unscoped', async () => {
    for (const p of [undefined, '', '   ']) {
      jest.clearAllMocks();
      const res = await svc.dashboardKpis(user, p);
      expect(res).toMatchObject({
        activePartners: 7,
        pendingKyc: 3,
        pendingVisibility: 2,
        totalRedeemablePoints: 900,
        payoutSummary: { PAID: { count: 4, amountPaise: 12345 } },
        pendingPayouts: { count: 6, amountPaise: 500 },
        program: null,
        availablePrograms: ['Gold', 'Silver'],
        notProgramScoped: [],
        visibility: null,
        kycScope: 'APPROVED',
        notKycScoped: ['pendingKyc'],
        kycNotApprovedOutlets: 6,
      });
      for (const k of [...PARTNER_GRAIN, 'pendingVisibility']) {
        const q = kpiRawCall(raw, k)!;
        expect({ k, approved: joinsApprovedOwners(q.sql) }).toEqual({ k, approved: true });
        expect({ k, program: q.sql.includes('ANY(') }).toEqual({ k, program: false });
        // Tenant-scoped: the client id is bound (approved subquery + the figure's own where).
        expect(q.values.filter((v) => v === 'bajaj').length).toBeGreaterThanOrEqual(2);
      }
      // Active partners: non-parent, active, not removed (as before) — on top of the approved join.
      expect(kpiRawCall(raw, 'activePartners')!.sql).toContain('cp."isActive" = true AND cp."deletedAt" IS NULL AND cp."isParent" = false');
      // The not-approved note: live outlets (LEFT JOIN approved) — live = not deleted / deactivated / parked / not interested.
      const note = kpiRawCall(raw, 'kycNotApprovedOutlets')!;
      expect(note.sql).toContain('LEFT JOIN (SELECT acp."id"');
      expect(note.sql).toContain(`o."kycIntent"::text NOT IN ('NOT_INTERESTED', 'PARKED')`);
      // Pending KYC is the approval queue: exactly the pre-scope where (no partner / approved condition).
      expect(mockPrisma.kycSubmission.count.mock.calls[0][0].where).toEqual({
        user: { clientId: 'bajaj' },
        status: { in: expect.any(Array) },
      });
      // Dashboard month (default = the current IST month): payouts RAISED in the month.
      const { start, endExclusive } = istMonthBounds(istMonthKey(new Date()));
      expect(kpiRawCall(raw, 'payoutSummary')!.values).toEqual(expect.arrayContaining([start, endExclusive]));
    }
  });

  it('N5/N6 a program scopes every figure through LIVE outlet(s), matching every whitespace variant', async () => {
    const res = await svc.dashboardKpis(user, '  Gold ');
    expect(res.program).toBe('Gold');
    const variants = [' Gold', 'Gold', 'Gold '];
    for (const k of PARTNER_GRAIN) {
      const q = kpiRawCall(raw, k)!;
      // Partner owns ≥1 LIVE outlet in the program (partnerProgramScope, in SQL).
      expect(q.sql).toContain('EXISTS (SELECT 1 FROM "outlets" po WHERE po."partnerId" = cp."id" AND po."programName" = ANY(?)');
      expect(q.sql).toContain(`po."deletedAt" IS NULL AND po."deactivatedAt" IS NULL`);
      expect(q.values).toContainEqual(variants);
      expect(joinsApprovedOwners(q.sql)).toBe(true);
    }
    for (const k of ['pendingVisibility', 'kycNotApprovedOutlets']) {
      const q = kpiRawCall(raw, k)!;
      expect(q.sql).toContain('o."programName" = ANY(?)');
      expect(q.values).toContainEqual(variants);
    }
    // Pending KYC keeps its program scope (partner owns a live outlet in the program), not approved-scoped.
    const kw = mockPrisma.kycSubmission.count.mock.calls[0][0].where;
    expect(kw.user).toEqual({ clientId: 'bajaj' });
    expect(kw.partner.outlets.some.programName).toEqual({ in: variants });
    expect(kw.partner).not.toHaveProperty('id');
    // availablePrograms is the full tenant list, not narrowed by the filter.
    expect(mockPrisma.outlet.findMany.mock.calls[0][0].where).toEqual({ clientId: 'bajaj', deletedAt: null, programName: { not: null } });
    expect(res.availablePrograms).toEqual(['Gold', 'Silver']);
  });

  it('N6 an unknown program matches nothing (ANY of an empty list) — never an error', async () => {
    await svc.dashboardKpis(user, 'Platinum');
    expect(kpiRawCall(raw, 'activePartners')!.values).toContainEqual([]);
    expect(kpiRawCall(raw, 'pendingVisibility')!.values).toContainEqual([]);
  });

  it('rejects an over-long or repeated program param', async () => {
    await expect(svc.dashboardKpis(user, 'x'.repeat(201))).rejects.toBeInstanceOf(BadRequestException);
    await expect(svc.dashboardKpis(user, ['a', 'b'])).rejects.toBeInstanceOf(BadRequestException);
  });

  it('no approved-owner id list is ever sent — the approval is resolved in SQL', async () => {
    await svc.dashboardKpis(user, undefined);
    for (const c of raw.mock.calls) {
      for (const v of c.slice(1)) expect(Array.isArray(v) && v.length > 50).toBe(false);
    }
  });
});

describe('AdminCoreService.dashboardKpis — owner decisions D1/D2 (points owed, every tenant)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockPrisma.kycSubmission.count.mockResolvedValue(3);
    mockPrisma.outlet.findMany.mockResolvedValue([]);
    mockTenantSettings.getVisibilityEnabledUncached.mockResolvedValue(true);
  });

  it('liability = Σ positive balances; points owed = Σ |negative balances| + how many wallets, never netted', async () => {
    rows = { ...BASE_ROWS, wallets: { pos: 900, neg: -2986, negN: 2 }, payoutSummary: [], pendingPayouts: { n: 0, amt: 0 } };
    const res = await (await makeSvc()).dashboardKpis(user, undefined);
    expect(res).toMatchObject({ totalRedeemablePoints: 900, totalOwedPoints: 2986, owedWallets: 2 });
    const q = kpiRawCall(raw, 'wallets')!.sql;
    expect(q).toContain('FILTER (WHERE w."redeemablePoints" > 0)');
    expect(q).toContain('FILTER (WHERE w."redeemablePoints" < 0)');
  });

  it('a tenant with no negative wallet (Deoleo) → owed 0 / 0, liability unchanged', async () => {
    rows = { ...BASE_ROWS, wallets: { pos: 900, neg: 0, negN: 0 } };
    const res = await (await makeSvc()).dashboardKpis(user, undefined);
    expect(res).toMatchObject({ totalRedeemablePoints: 900, totalOwedPoints: 0, owedWallets: 0 });
  });
});

describe('AdminCoreService.dashboardKpis — Pending Visibility Approvals (PHOTO_APPROVAL, month-wise)', () => {
  let svc: AdminCoreService;
  const groupBy = jest.fn();

  beforeEach(async () => {
    jest.clearAllMocks();
    jest.useFakeTimers({ now: new Date('2026-11-20T06:30:00Z'), doNotFake: ['nextTick', 'setImmediate'] });
    rows = { ...BASE_ROWS, approvedOutletIds: ['o1'] };
    mockPrisma.kycSubmission.count.mockResolvedValue(3);
    mockPrisma.outlet.findMany.mockResolvedValue([{ programName: 'Gold' }, { programName: 'Silver' }]);
    // The month groupBy (status × window × outlet) vs the all-months waiting queue (window × outlet). o1 = an approved
    // owner's outlet; o2 = KYC not approved → never counted.
    groupBy.mockImplementation((args: any) =>
      Promise.resolve(
        args.by.includes('status')
          ? [
              { status: 'SUBMITTED', windowKey: '2026-11-P1', outletId: 'o1', _count: { _all: 5 } },
              { status: 'SUBMITTED', windowKey: '2026-11-P1', outletId: 'o2', _count: { _all: 50 } },
              { status: 'CHANGES_REQUESTED', windowKey: '2026-11-P1', outletId: 'o1', _count: { _all: 2 } },
              { status: 'APPROVED', windowKey: '2026-11-P1', outletId: 'o1', _count: { _all: 9 } },
            ]
          : [
              { windowKey: '2026-09-P1', outletId: 'o1', _count: { _all: 4 } },
              { windowKey: '2026-11-P1', outletId: 'o1', _count: { _all: 5 } },
              { windowKey: '2026-11-P1', outletId: 'o2', _count: { _all: 50 } },
            ],
      ),
    );
    mockTenantSettings.getVisibilityEnabledUncached.mockResolvedValue(true);
    mockTenantSettings.getEffectiveSettings.mockResolvedValue({
      visibilityConfig: { outletScope: ['SSS'], frequencyPerMonth: 1, programs: [], subPrograms: [] },
    });
    const tenant = { resolveClient: jest.fn(), resolveVisibilityCaptureMode: jest.fn().mockResolvedValue('PHOTO_APPROVAL') };
    svc = await makeSvc({ visibilityCapture: { groupBy } }, tenant);
  });
  afterEach(() => jest.useRealTimers());

  it('the tile counts EVERY capture still waiting (any month) of APPROVED owners\' outlets, with this month\'s share', async () => {
    const res = await svc.dashboardKpis(user, undefined, undefined);
    // 5 from November + 4 still waiting from September — the September ones are NOT dropped; o2's 50 are not approved.
    expect(res.pendingVisibility).toBe(9);
    expect(res.visibility).toEqual({
      month: '2026-11', waiting: 5, waitingAllMonths: 9, waitingEarlierMonths: 4,
      needsRetake: 2, rejected: 0, waitingOnReps: 2, closedNotApproved: 0,
    });
    // Grouped by outlet too (no id list sent), and the approved outlet ids came from the SQL subquery.
    expect(groupBy.mock.calls[0][0].by).toEqual(['status', 'windowKey', 'outletId']);
    expect(groupBy.mock.calls[1][0].by).toEqual(['windowKey', 'outletId']);
    expect(joinsApprovedOwners(kpiRawCall(raw, 'approvedOutletIds')!.sql)).toBe(true);
    const queueWhere = groupBy.mock.calls[1][0].where;
    expect(queueWhere).toMatchObject({ clientId: user.clientId, status: 'SUBMITTED' });
    expect(queueWhere.windowKey).toBeUndefined();
    const where = groupBy.mock.calls[0][0].where;
    expect(where.windowKey).toEqual({ startsWith: '2026-11-P' });
    expect(where.outlet).toMatchObject({ isActive: true, outletType: { code: { in: ['SSS'] } } });
    // The AMOUNT_UPLOAD count is NOT used for a photo tenant.
    expect(kpiRawCall(raw, 'pendingVisibility')).toBeUndefined();
  });

  it('a picked month (history incl. imported records) + the program filter ANDed onto the in-scope rule', async () => {
    const res = await svc.dashboardKpis(user, 'Gold', '2025-06');
    expect(res.visibility?.month).toBe('2025-06');
    const where = groupBy.mock.calls[0][0].where;
    expect(where.windowKey).toEqual({ startsWith: '2025-06-P' });
    expect(where.outlet.AND[1]).toEqual({ programName: { in: ['Gold'] } });
    expect(where.outlet.AND[0].isActive).toBe(true);
  });

  it('a malformed month → 400; visibility OFF → 0 and null (no approved-outlet read)', async () => {
    await expect(svc.dashboardKpis(user, undefined, '2026-13')).rejects.toBeInstanceOf(BadRequestException);
    mockTenantSettings.getVisibilityEnabledUncached.mockResolvedValue(false);
    const res = await svc.dashboardKpis(user, undefined, undefined);
    expect(res).toMatchObject({ pendingVisibility: 0, visibility: null });
    expect(groupBy).not.toHaveBeenCalled();
    expect(kpiRawCall(raw, 'approvedOutletIds')).toBeUndefined();
  });
});
