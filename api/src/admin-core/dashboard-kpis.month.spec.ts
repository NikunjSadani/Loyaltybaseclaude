// Overview /kpis — the dashboard month (Payout Summary follows it; Pending payouts + the tiles are snapshots).
// Run: npx jest src/admin-core/dashboard-kpis.month.spec.ts
import { Test } from '@nestjs/testing';
import { BadRequestException } from '@nestjs/common';
import { AdminCoreService } from './admin-core.service';
import { PrismaService } from '../prisma/prisma.service';
import { TenantService } from '../tenant/tenant.service';
import { TenantSettingsService } from '../tenant/tenant-settings.service';
import { SalesNotificationsService } from '../notifications/sales-notifications.service';
import { JwtPayload } from '../common/decorators/current-user.decorator';
import { istMonthBounds, istMonthKey } from '../common/ist-date';
import { parseDashboardMonth } from './dashboards/dashboard-month';

/** The IST month `back` months before the current one (relative to today — never hardcoded). */
function monthBack(back: number): string {
  const [y, m] = istMonthKey(new Date()).split('-').map(Number);
  const d = new Date(Date.UTC(y, m - 1 - back, 1));
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
}

const mockPrisma = {
  // Approved-KYC scope (2026-12-09): one approved owner.
  channelPartner: { count: jest.fn(), findMany: jest.fn(async () => [{ id: 'cp1', isActive: true, deletedAt: null }]) },
  kycSubmission: {
    count: jest.fn(),
    findMany: jest.fn(async () => [{ id: 'k1', partnerId: 'cp1', status: 'APPROVED', createdAt: new Date(1), updatedAt: new Date(1) }]),
  },
  visibilityCapture: { count: jest.fn() },
  wallet: { aggregate: jest.fn() },
  payoutTransaction: { groupBy: jest.fn(), aggregate: jest.fn() },
  outlet: { findMany: jest.fn(), count: jest.fn(async () => 0) },
};
const mockTenantSettings = { getVisibilityEnabledUncached: jest.fn(), getEffectiveSettings: jest.fn() };
const mockTenant = { resolveClient: jest.fn(), resolveVisibilityCaptureMode: jest.fn() };
const user: JwtPayload = { sub: 'ca', role: 'CLIENT_ADMIN', clientId: 'bajaj', phone: '', name: '' };

describe('AdminCoreService.dashboardKpis — dashboard month', () => {
  let svc: AdminCoreService;

  beforeEach(async () => {
    jest.clearAllMocks();
    mockPrisma.channelPartner.count.mockResolvedValue(7);
    mockPrisma.kycSubmission.count.mockResolvedValue(3);
    mockPrisma.visibilityCapture.count.mockResolvedValue(2);
    mockPrisma.wallet.aggregate.mockResolvedValue({ _sum: { redeemablePoints: 900 }, _count: { _all: 0 } });
    mockPrisma.payoutTransaction.groupBy.mockResolvedValue([
      { status: 'SUCCESS', _count: { id: 4 }, _sum: { netAmountPaise: BigInt(40000) } },
      { status: 'FAILED', _count: { id: 1 }, _sum: { netAmountPaise: BigInt(1000) } },
    ]);
    mockPrisma.payoutTransaction.aggregate.mockResolvedValue({ _count: { id: 6 }, _sum: { netAmountPaise: BigInt(77700) } });
    mockPrisma.outlet.findMany.mockResolvedValue([]);
    mockTenantSettings.getVisibilityEnabledUncached.mockResolvedValue(true);
    mockTenant.resolveVisibilityCaptureMode.mockResolvedValue('AMOUNT_UPLOAD');
    const mod = await Test.createTestingModule({
      providers: [
        AdminCoreService,
        { provide: PrismaService, useValue: mockPrisma },
        { provide: TenantService, useValue: mockTenant },
        { provide: TenantSettingsService, useValue: mockTenantSettings },
        { provide: SalesNotificationsService, useValue: {} },
      ],
    }).compile();
    svc = mod.get(AdminCoreService);
  });

  it('a picked month → payouts RAISED in that IST month (createdAt window); echoes the month', async () => {
    const m = monthBack(2);
    const { start, endExclusive } = istMonthBounds(m);
    const res = await svc.dashboardKpis(user, undefined, parseDashboardMonth(m));
    expect(mockPrisma.payoutTransaction.groupBy.mock.calls[0][0].where.createdAt).toEqual({ gte: start, lt: endExclusive });
    expect(res.payoutSummary).toEqual({
      SUCCESS: { count: 4, amountPaise: 40000 },
      FAILED: { count: 1, amountPaise: 1000 },
    });
    expect(res.monthFilter).toEqual({ month: m, currentMonth: istMonthKey(new Date()) });
  });

  it('a raw legacy visibilityMonth string still works (same parser)', async () => {
    const m = monthBack(1);
    const res = await svc.dashboardKpis(user, undefined, m);
    expect(res.monthFilter.month).toBe(m);
    expect(mockPrisma.payoutTransaction.groupBy.mock.calls[0][0].where.createdAt.gte).toEqual(istMonthBounds(m).start);
  });

  it('All time → the exact pre-month payout query (no createdAt)', async () => {
    const res = await svc.dashboardKpis(user, undefined, parseDashboardMonth('all'));
    // Approved-KYC owners only (2026-12-09) — otherwise the exact pre-month query.
    expect(mockPrisma.payoutTransaction.groupBy.mock.calls[0][0].where).toEqual({ partner: { clientId: 'bajaj', id: { in: ['cp1'] } } });
    expect(res.monthFilter.month).toBe('all');
  });

  it('Pending payouts + every snapshot tile run the SAME query whatever the month (incl. All time)', async () => {
    const seen: unknown[] = [];
    for (const input of ['all', monthBack(0), monthBack(5)]) {
      jest.clearAllMocks();
      const res = await svc.dashboardKpis(user, undefined, parseDashboardMonth(input));
      expect(res.pendingPayouts).toEqual({ count: 6, amountPaise: 77700 });
      expect(res.activePartners).toBe(7);
      expect(res.pendingKyc).toBe(3);
      expect(res.pendingVisibility).toBe(2);
      expect(res.totalRedeemablePoints).toBe(900);
      seen.push([
        mockPrisma.payoutTransaction.aggregate.mock.calls[0][0].where,
        mockPrisma.channelPartner.count.mock.calls[0][0].where,
        mockPrisma.kycSubmission.count.mock.calls[0][0].where,
        mockPrisma.wallet.aggregate.mock.calls[0][0].where,
        mockPrisma.visibilityCapture.count.mock.calls[0][0].where,
      ]);
    }
    expect(seen[1]).toEqual(seen[0]);
    expect(seen[2]).toEqual(seen[0]);
    expect((seen[0] as unknown[])[0]).toEqual({
      partner: { clientId: 'bajaj', id: { in: ['cp1'] } },
      status: { in: ['PENDING', 'INITIATED', 'PROCESSING'] },
    });
  });

  it('a future month / garbage → 400 (never a silent fall back)', async () => {
    const [y, m] = istMonthKey(new Date()).split('-').map(Number);
    const next = new Date(Date.UTC(y, m, 1));
    const future = `${next.getUTCFullYear()}-${String(next.getUTCMonth() + 1).padStart(2, '0')}`;
    await expect(svc.dashboardKpis(user, undefined, future)).rejects.toBeInstanceOf(BadRequestException);
    await expect(svc.dashboardKpis(user, undefined, 'last-month')).rejects.toBeInstanceOf(BadRequestException);
    expect(mockPrisma.payoutTransaction.groupBy).not.toHaveBeenCalled();
  });
});
