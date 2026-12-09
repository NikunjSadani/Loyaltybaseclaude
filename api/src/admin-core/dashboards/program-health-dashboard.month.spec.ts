// Program Health — the dashboard month (`month=YYYY-MM | all`, legacy `period`).
// Run: npx jest src/admin-core/dashboards/program-health-dashboard.month.spec.ts
import { Test } from '@nestjs/testing';
import { BadRequestException } from '@nestjs/common';
import { ProgramHealthDashboardService } from './program-health-dashboard.service';
import { PrismaService } from '../../prisma/prisma.service';
import { TenantService } from '../../tenant/tenant.service';
import { TenantSettingsService } from '../../tenant/tenant-settings.service';
import { JwtPayload } from '../../common/decorators/current-user.decorator';
import { istMonthBounds, istMonthKey } from '../../common/ist-date';
import { parseDashboardMonth } from './dashboard-month';

/** `YYYY-MM` shifted `delta` months from the current IST month (relative to today — never hardcoded). */
function shift(delta: number): string {
  const [y, m] = istMonthKey(new Date()).split('-').map(Number);
  const d = new Date(Date.UTC(y, m - 1 + delta, 1));
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
}

const mockPrisma = {
  outlet: { findMany: jest.fn() },
  // Outlet-type dropdown source (loadAvailableOutletTypes) — returns undefined → [] here.
  outletType: { findMany: jest.fn() },
  pointsLedger: { findMany: jest.fn(), aggregate: jest.fn() },
  wallet: { aggregate: jest.fn() },
  kpiDef: { findMany: jest.fn() },
  outletTarget: { findMany: jest.fn() },
  outletSalesRecord: { findMany: jest.fn() },
  redemptionOrder: { findMany: jest.fn(), groupBy: jest.fn() },
  walletTransaction: { findMany: jest.fn() },
};
const mockTenant = { resolveClient: jest.fn() };
const mockTenantSettings = { getConversionRate: jest.fn() };
const user: JwtPayload = { sub: 'a', role: 'GIFSY_ADMIN', clientId: 'deoleo', phone: '', name: '' };

/** The aggregate call for one ledger transaction type. */
const ledgerAgg = (type: string) =>
  mockPrisma.pointsLedger.aggregate.mock.calls.find((c) => c[0].where.transactionType === type)?.[0].where;

describe('ProgramHealthDashboardService — dashboard month', () => {
  let service: ProgramHealthDashboardService;

  beforeEach(async () => {
    jest.clearAllMocks();
    const mod = await Test.createTestingModule({
      providers: [
        ProgramHealthDashboardService,
        { provide: PrismaService, useValue: mockPrisma },
        { provide: TenantService, useValue: mockTenant },
        { provide: TenantSettingsService, useValue: mockTenantSettings },
      ],
    }).compile();
    service = mod.get(ProgramHealthDashboardService);
    mockTenant.resolveClient.mockResolvedValue({ slug: 'deoleo' });
    mockTenantSettings.getConversionRate.mockResolvedValue(10);
    mockPrisma.outlet.findMany.mockResolvedValue([]);
    mockPrisma.pointsLedger.findMany.mockResolvedValue([]);
    mockPrisma.pointsLedger.aggregate.mockResolvedValue({ _sum: { points: 0, remainingPoints: 0 } });
    mockPrisma.wallet.aggregate.mockResolvedValue({ _sum: { redeemablePoints: 0 }, _count: { _all: 0 } });
    mockPrisma.kpiDef.findMany.mockResolvedValue([]);
    mockPrisma.outletTarget.findMany.mockResolvedValue([]);
    mockPrisma.outletSalesRecord.findMany.mockResolvedValue([]);
    mockPrisma.redemptionOrder.findMany.mockResolvedValue([]);
    mockPrisma.redemptionOrder.groupBy.mockResolvedValue([]);
    mockPrisma.walletTransaction.findMany.mockResolvedValue([]);
  });

  it('a picked month: issued / redeemed / expired, targets and redemptions use that IST month', async () => {
    const m = shift(-4);
    const { start, endExclusive } = istMonthBounds(m);
    const range = { gte: start, lt: endExclusive };
    const res = await service.programHealth(user, m);
    for (const t of ['EARN', 'REDEEM', 'EXPIRE']) expect(ledgerAgg(t)?.createdAt).toEqual(range);
    expect(mockPrisma.outletTarget.findMany.mock.calls[0][0].where).toEqual({ clientId: 'deoleo', month: m });
    expect(mockPrisma.outletSalesRecord.findMany.mock.calls[0][0].where).toEqual({ clientId: 'deoleo', month: m });
    expect(mockPrisma.redemptionOrder.findMany.mock.calls[0][0].where.createdAt).toEqual(range);
    expect(mockPrisma.redemptionOrder.groupBy.mock.calls[0][0].where.createdAt).toEqual(range);
    // Redemption refunds: read from the month start onward (a month's orders can be refunded later); attributed by order month.
    expect(mockPrisma.walletTransaction.findMany.mock.calls[0][0].where.createdAt).toEqual({ gte: start });
    expect(res.scope.period).toBe(m);
    expect(res.monthFilter).toEqual({ month: m, currentMonth: istMonthKey(new Date()) });
    expect(res.pointsEconomy.period).toBe(m);
    expect(res.redemptions.period).toBe(m);
    expect(res.targetAchievement.period).toBe(m);
    expect(res.participation.month).toBe(m);
  });

  it('the Active Earners 6-month trend ENDS at the picked month (and counts earners per IST month)', async () => {
    const m = shift(-7);
    mockPrisma.outlet.findMany.mockImplementation((args: { select?: Record<string, unknown> }) =>
      Promise.resolve(
        args.select && 'partner' in args.select
          ? [{ id: 'o1', createdAt: new Date(0), partnerId: 'p1', partner: { id: 'p1', kycSubmissions: [], wallets: [], redemptionOrders: [] } }]
          : [],
      ),
    );
    // One EARN in the picked month (just after 00:00 IST on the 1st — still the previous UTC day).
    mockPrisma.pointsLedger.findMany.mockResolvedValue([
      { createdAt: new Date(istMonthBounds(m).start.getTime() + 60_000), wallet: { partnerId: 'p1' } },
    ]);
    const res = await service.programHealth(user, m);
    expect(res.participation.trend.map((t) => t.month)).toEqual([-12, -11, -10, -9, -8, -7].map(shift));
    expect(res.participation.trend[5]).toEqual({ month: m, activeEarners: 1 });
    expect(res.participation.activeEarnersThisMonth).toBe(1);
    // The EARN pull spans exactly the 6 trend months.
    const w = mockPrisma.pointsLedger.findMany.mock.calls[0][0].where.createdAt;
    expect(w).toEqual({ gte: istMonthBounds(shift(-12)).start, lt: istMonthBounds(m).endExclusive });
  });

  it('All time: issued / redeemed / breakage and redemptions are LIFETIME; monthly cards show the current month', async () => {
    mockPrisma.pointsLedger.aggregate.mockImplementation((args: { where: { transactionType?: unknown } }) =>
      Promise.resolve({
        _sum: {
          points: args.where.transactionType === 'EARN' ? 1000 : args.where.transactionType === 'EXPIRE' ? -100 : -300,
          remainingPoints: 0,
        },
      }),
    );
    mockPrisma.redemptionOrder.groupBy.mockImplementation((args: { by: string[]; where: { valuePaise?: unknown } }) => {
      if (args.by[0] === 'status') return Promise.resolve([{ status: 'DELIVERED', _count: { _all: 3 } }]);
      return Promise.resolve(
        args.where.valuePaise === null
          ? [{ redemptionMode: 'UPI', _count: { _all: 1 }, _sum: { pointsDeducted: 50 } }]
          : [{ redemptionMode: 'UPI', _count: { _all: 2 }, _sum: { pointsDeducted: 200, valuePaise: 2000n } }],
      );
    });
    const res = await service.programHealth(user, parseDashboardMonth('all'));
    for (const t of ['EARN', 'REDEEM', 'EXPIRE']) expect(ledgerAgg(t)?.createdAt).toBeUndefined();
    expect(res.pointsEconomy).toMatchObject({ period: 'all', issued: 1000, redeemed: 300, breakagePct: 10 });
    // Lifetime redemptions aggregated in the DB (no order rows read): ₹20 stored + 50 pts ÷ 10 = ₹5.
    expect(mockPrisma.redemptionOrder.findMany).not.toHaveBeenCalled();
    expect(res.redemptions.byMode).toEqual([{ mode: 'UPI', count: 3, points: 250, valueRupees: 25 }]);
    expect(res.redemptions.period).toBe('all');
    for (const c of mockPrisma.redemptionOrder.groupBy.mock.calls) expect(c[0].where.createdAt).toBeUndefined();
    // Monthly cards: the current IST month.
    const cur = istMonthKey(new Date());
    expect(res.monthFilter).toEqual({ month: 'all', currentMonth: cur });
    expect(res.targetAchievement.period).toBe(cur);
    expect(res.participation.month).toBe(cur);
    expect(res.participation.trend[5].month).toBe(cur);
    expect(mockPrisma.outletTarget.findMany.mock.calls[0][0].where.month).toBe(cur);
  });

  it('snapshots (liability, owed, expiring ≤30d, activation) run the same query for any month', async () => {
    const seen: unknown[] = [];
    for (const input of ['all', shift(0), shift(-9)]) {
      jest.clearAllMocks();
      await service.programHealth(user, input);
      seen.push([
        mockPrisma.wallet.aggregate.mock.calls.map((c) => c[0].where),
        mockPrisma.pointsLedger.aggregate.mock.calls.find((c) => c[0]._sum.remainingPoints)?.[0].where.transactionType,
        mockPrisma.outlet.findMany.mock.calls[0][0].where,
      ]);
    }
    expect(seen[1]).toEqual(seen[0]);
    expect(seen[2]).toEqual(seen[0]);
  });

  it('validation: invalid / future month → 400 (the old silent fall back to the current month is gone)', async () => {
    await expect(service.programHealth(user, '2026-13')).rejects.toBeInstanceOf(BadRequestException);
    await expect(service.programHealth(user, 'June')).rejects.toBeInstanceOf(BadRequestException);
    await expect(service.programHealth(user, shift(1))).rejects.toThrow(/future/);
    expect(mockPrisma.outlet.findMany).not.toHaveBeenCalled();
  });

  it('legacy `period` still works; absent → the current IST month', async () => {
    expect((await service.programHealth(user, parseDashboardMonth(undefined, { legacy: shift(-2), legacyName: 'period' }))).scope.period).toBe(shift(-2));
    expect((await service.programHealth(user)).scope.period).toBe(istMonthKey(new Date()));
  });
});
