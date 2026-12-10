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
import { joinsApprovedOwners, kpiRawCall, kpiRawMock } from './kpis-raw-mock-spec';

/** The IST month `back` months before the current one (relative to today — never hardcoded). */
function monthBack(back: number): string {
  const [y, m] = istMonthKey(new Date()).split('-').map(Number);
  const d = new Date(Date.UTC(y, m - 1 - back, 1));
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
}

const raw = kpiRawMock(() => ({
  activePartners: 7,
  pendingVisibility: 2,
  wallets: { pos: 900, neg: 0, negN: 0 },
  payoutSummary: [{ status: 'SUCCESS', n: 4, amt: BigInt(40000) }, { status: 'FAILED', n: 1, amt: BigInt(1000) }],
  pendingPayouts: { n: 6, amt: BigInt(77700) },
}));
const mockPrisma = {
  $queryRaw: raw,
  kycSubmission: { count: jest.fn() },
  outlet: { findMany: jest.fn() },
};
const mockTenantSettings = { getVisibilityEnabledUncached: jest.fn(), getEffectiveSettings: jest.fn() };
const mockTenant = { resolveClient: jest.fn(), resolveVisibilityCaptureMode: jest.fn() };
const user: JwtPayload = { sub: 'ca', role: 'CLIENT_ADMIN', clientId: 'bajaj', phone: '', name: '' };

describe('AdminCoreService.dashboardKpis — dashboard month', () => {
  let svc: AdminCoreService;

  beforeEach(async () => {
    jest.clearAllMocks();
    mockPrisma.kycSubmission.count.mockResolvedValue(3);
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
    const q = kpiRawCall(raw, 'payoutSummary')!;
    expect(q.sql).toContain('p."createdAt" >= ? AND p."createdAt" < ?');
    expect(q.values).toEqual(expect.arrayContaining([start, endExclusive]));
    expect(joinsApprovedOwners(q.sql)).toBe(true);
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
    expect(kpiRawCall(raw, 'payoutSummary')!.values).toContainEqual(istMonthBounds(m).start);
  });

  it('All time → no createdAt window (approved owners only)', async () => {
    const res = await svc.dashboardKpis(user, undefined, parseDashboardMonth('all'));
    const q = kpiRawCall(raw, 'payoutSummary')!;
    expect(q.sql).not.toContain('p."createdAt"');
    expect(joinsApprovedOwners(q.sql)).toBe(true);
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
        kpiRawCall(raw, 'pendingPayouts'),
        kpiRawCall(raw, 'activePartners'),
        mockPrisma.kycSubmission.count.mock.calls[0][0].where,
        kpiRawCall(raw, 'wallets'),
        kpiRawCall(raw, 'pendingVisibility'),
      ]);
    }
    expect(seen[1]).toEqual(seen[0]);
    expect(seen[2]).toEqual(seen[0]);
    const pending = (seen[0] as Array<{ sql: string; values: unknown[] }>)[0];
    expect(pending.sql).toContain('p."status"::text IN (?,?,?)');
    expect(pending.values).toEqual(expect.arrayContaining(['PENDING', 'INITIATED', 'PROCESSING']));
    expect(pending.sql).not.toContain('p."createdAt"');
    expect(joinsApprovedOwners(pending.sql)).toBe(true);
  });

  it('a future month / garbage → 400 (never a silent fall back)', async () => {
    const [y, m] = istMonthKey(new Date()).split('-').map(Number);
    const next = new Date(Date.UTC(y, m, 1));
    const future = `${next.getUTCFullYear()}-${String(next.getUTCMonth() + 1).padStart(2, '0')}`;
    await expect(svc.dashboardKpis(user, undefined, future)).rejects.toBeInstanceOf(BadRequestException);
    await expect(svc.dashboardKpis(user, undefined, 'last-month')).rejects.toBeInstanceOf(BadRequestException);
    expect(raw).not.toHaveBeenCalled();
  });
});
