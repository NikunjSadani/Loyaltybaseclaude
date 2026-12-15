// Achievement-only KPIs (KpiDef.achievementOnly — e.g. Bajaj 'BSC CASES' / 'FB1 CASES' / 'FB2 CASES', filled by Sales
// Import, never targeted) are NEVER shown on a SALES surface (owner, platform-wide, 2026-11-27). Every case pairs a
// tenant WITH an achievement-only KPI against the same tenant WITHOUT one (Deoleo-like) proving the output is unchanged.
// Run: npx jest --no-coverage src/sales/sales.service.achievement-only.spec.ts
import { Test, TestingModule } from '@nestjs/testing';
import { SalesService } from './sales.service';
import { PrismaService } from '../prisma/prisma.service';
import { TenantService } from '../tenant/tenant.service';
import { TenantSettingsService } from '../tenant/tenant-settings.service';
import { VisibilityGuideService } from '../visibility/visibility-guide.service';
import { JwtPayload } from '../common/decorators/current-user.decorator';
import { currentMonthKey, isSalesVisibleKpi, salesVisibleKpis, achievementOnlyCodes } from '../targets/targets.helpers';

const mockPrisma = {
  salesUser: { findFirst: jest.fn(), findMany: jest.fn() },
  salesUserAssignment: { findMany: jest.fn() },
  outletTarget: { findFirst: jest.fn(), findMany: jest.fn() },
  outletSalesRecord: { findFirst: jest.fn(), findMany: jest.fn() },
  kpiDef: { findMany: jest.fn() },
  salesHierarchyLevel: { findFirst: jest.fn(), findMany: jest.fn() },
  outlet: { findFirst: jest.fn(), findMany: jest.fn() },
  visibilityCapture: { findMany: jest.fn() },
};
const mockTenant = { resolveClient: jest.fn(), resolveVisibilityEnabled: jest.fn() };
const mockTenantSettings = { getEffectiveSettings: jest.fn() };
const caller: JwtPayload = { sub: 'user-mgr', role: 'SALES', clientId: 'bajaj', phone: '', name: '' };

const unscoped = { outletType: null, outletTypes: [], programs: [], subPrograms: [] };
type KpiFixture = {
  code: string; label: string; unit: string; isPrimary: boolean; order: number; rollup: string; enabled: boolean;
  achievementOnly?: boolean; outletType: null; outletTypes: string[]; programs: string[]; subPrograms: string[];
};
const kpi = (code: string, extra: Partial<KpiFixture> = {}): KpiFixture => ({
  code, label: `KPI ${code}`, unit: '', isPrimary: false, order: 1, rollup: 'SUM', enabled: true, ...unscoped, ...extra,
});
/** The tenant WITH an achievement-only KPI (order 0 → it would sort FIRST and be the no-primary fallback). */
const withCases = (flag: boolean) => [
  kpi('BSC CASES', { order: 0, achievementOnly: flag }),
  kpi('SALES', { isPrimary: true, order: 1, achievementOnly: false }),
  kpi('LINES', { order: 2, achievementOnly: false }),
];
const codesOf = (xs: Array<{ code: string }>) => xs.map((x) => x.code);

describe('targets.helpers — sales-visible KPI rule', () => {
  it('only achievementOnly === true hides a KPI (missing / null / false → visible)', () => {
    expect(isSalesVisibleKpi({ achievementOnly: true })).toBe(false);
    expect(isSalesVisibleKpi({ achievementOnly: false })).toBe(true);
    expect(isSalesVisibleKpi({ achievementOnly: null })).toBe(true);
    expect(isSalesVisibleKpi({})).toBe(true);
    expect(isSalesVisibleKpi(undefined)).toBe(true);
    expect(codesOf(salesVisibleKpis(withCases(true)))).toEqual(['SALES', 'LINES']);
    expect(salesVisibleKpis(withCases(false))).toEqual(withCases(false));
    expect([...achievementOnlyCodes(withCases(true))]).toEqual(['BSC CASES']);
    expect(achievementOnlyCodes(withCases(false)).size).toBe(0);
  });
});

describe('SalesService — achievement-only KPIs hidden on sales surfaces', () => {
  let service: SalesService;
  const cur = currentMonthKey();
  const approved = { partner: { clientId: 'bajaj', kycSubmissions: [{ status: 'APPROVED' }] } };
  const assignments = [
    { salesUserId: 'isr1', outlet: { id: 'o1', outletCode: 'O1', isActive: true, programName: 'RLP', programCategory: null, outletType: { code: 'SSS', name: 'Retailer' }, ...approved } },
  ];

  beforeEach(async () => {
    jest.clearAllMocks();
    mockTenant.resolveVisibilityEnabled.mockResolvedValue(false);
    mockTenantSettings.getEffectiveSettings.mockResolvedValue({ visibilityConfig: null });
    mockPrisma.visibilityCapture.findMany.mockResolvedValue([]);
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        SalesService,
        { provide: PrismaService, useValue: mockPrisma },
        { provide: TenantService, useValue: mockTenant },
        { provide: TenantSettingsService, useValue: mockTenantSettings },
        // SalesService's 4th dependency (Visibility Guide — /sales/me hint only); mocked as "no guide".
        { provide: VisibilityGuideService, useValue: { isGuideEnabled: jest.fn().mockResolvedValue(false) } },
      ],
    }).compile();
    service = module.get(SalesService);
  });

  function primeData() {
    mockPrisma.outletTarget.findMany.mockResolvedValue([
      { outletCode: 'O1', month: cur, targetValues: { SALES: 100, LINES: 10, NO_DEF: 1 } },
    ]);
    mockPrisma.outletSalesRecord.findMany.mockResolvedValue([
      { outletCode: 'O1', month: cur, kpiValues: { SALES: 50, LINES: 5, 'BSC CASES': 9 } },
    ]);
  }
  function primeTeam(kpis: unknown[]) {
    mockPrisma.salesUser.findFirst.mockResolvedValue({
      id: 'root', user: { name: 'Root', phone: '' }, hierarchyLevel: { code: 'ASM', name: 'ASM', level: 3 },
      subordinates: [{ id: 'isr1', employeeCode: 'I1', user: { name: 'ISR', phone: '' }, hierarchyLevel: { code: 'ISR', name: 'ISR' }, _count: { subordinates: 0 } }],
    });
    mockPrisma.salesUser.findMany.mockResolvedValue([{ id: 'root', reportingToId: null }, { id: 'isr1', reportingToId: 'root' }]);
    mockPrisma.kpiDef.findMany.mockResolvedValue(kpis);
    mockPrisma.salesUserAssignment.findMany.mockResolvedValue(assignments);
    primeData();
  }
  function primeSubtree(kpis: unknown[]) {
    mockPrisma.salesUser.findFirst.mockResolvedValue({ id: 'su1' });
    mockPrisma.salesUser.findMany.mockResolvedValue([{ id: 'su1', reportingToId: null }]);
    mockPrisma.salesUserAssignment.findMany.mockResolvedValue(assignments.map((a) => ({ outlet: a.outlet })));
    mockPrisma.kpiDef.findMany.mockResolvedValue(kpis);
    primeData();
  }

  describe('getTeamView', () => {
    it('no tile / dropdown entry / overview score for the achievement-only KPI', async () => {
      primeTeam(withCases(true));
      const res: any = await service.getTeamView(caller, {});
      expect(codesOf(res.kpis)).toEqual(['SALES', 'LINES']);
      expect(codesOf(res.filterOptions.kpis)).toEqual(['SALES', 'LINES']);
      expect(Object.keys(res.members[0].kpiPercents)).not.toContain('BSC CASES');
    });
    it('a request for the achievement-only KPI falls back to OVERVIEW', async () => {
      primeTeam(withCases(true));
      const res: any = await service.getTeamView(caller, { kpi: 'BSC CASES' });
      expect(res.mode).toBe('OVERVIEW');
    });
    it('no primary flagged → the fallback default is the first VISIBLE KPI, never the achievement-only one', async () => {
      primeTeam(withCases(true).map((k) => ({ ...k, isPrimary: false })));
      const res: any = await service.getTradeComparison(caller, {});
      expect(res.kpiCode).toBe('SALES');
    });
    it('Deoleo-like (no achievement-only KPI): output identical with / without the flag column', async () => {
      primeTeam(withCases(false).map(({ achievementOnly, ...k }) => k));
      const without: any = await service.getTeamView(caller, {});
      primeTeam(withCases(false));
      const flagged: any = await service.getTeamView(caller, {});
      expect(flagged).toEqual(without);
      expect(codesOf(without.kpis)).toEqual(['BSC CASES', 'SALES', 'LINES']);
    });
  });

  describe('getTradeComparison', () => {
    it('the selectable list drops the achievement-only KPI; requesting it → the primary', async () => {
      primeTeam(withCases(true));
      const res: any = await service.getTradeComparison(caller, { kpi: 'BSC CASES' });
      expect(codesOf(res.kpis)).toEqual(['SALES', 'LINES']);
      expect(res.kpiCode).toBe('SALES');
    });
    it('Deoleo-like: identical', async () => {
      primeTeam(withCases(false).map(({ achievementOnly, ...k }) => k));
      const a: any = await service.getTradeComparison(caller, {});
      primeTeam(withCases(false));
      const b: any = await service.getTradeComparison(caller, {});
      expect(b).toEqual(a);
      expect(codesOf(a.kpis)).toEqual(['BSC CASES', 'SALES', 'LINES']);
    });
  });

  describe('getTargets (hero card)', () => {
    it('drops a stored achievement-only key; keeps every other key incl. one with no KpiDef', async () => {
      primeSubtree(withCases(true));
      const res: any = await service.getTargets(caller, cur);
      expect(codesOf(res.kpis).sort()).toEqual(['LINES', 'NO_DEF', 'SALES']);
    });
    it('Deoleo-like: identical, and the achievement-only-shaped key surfaces as before', async () => {
      primeSubtree(withCases(false).map(({ achievementOnly, ...k }) => k));
      const a: any = await service.getTargets(caller, cur);
      primeSubtree(withCases(false));
      const b: any = await service.getTargets(caller, cur);
      expect(b).toEqual(a);
      expect(codesOf(a.kpis)).toContain('BSC CASES');
    });
  });

  describe('getOutletTargets (outlets table) + getMemberOutletTargets', () => {
    it('no column and no cell for the achievement-only KPI', async () => {
      primeSubtree(withCases(true));
      const res: any = await service.getOutletTargets(caller, cur);
      expect(codesOf(res.kpiColumns)).toEqual(['SALES', 'LINES']);
      expect(Object.keys(res.rows[0].kpis).sort()).toEqual(['LINES', 'NO_DEF', 'SALES']);
    });
    it('the team-member drill-down applies the same rule', async () => {
      mockPrisma.salesUser.findFirst.mockResolvedValue({ id: 'su1' });
      mockPrisma.salesUser.findMany.mockResolvedValue([{ id: 'su1', reportingToId: null }, { id: 'm1', reportingToId: 'su1' }]);
      mockPrisma.salesUserAssignment.findMany.mockResolvedValue(assignments.map((a) => ({ outlet: a.outlet })));
      mockPrisma.kpiDef.findMany.mockResolvedValue(withCases(true));
      primeData();
      const res: any = await service.getMemberOutletTargets(caller, 'm1', cur);
      expect(codesOf(res.kpiColumns)).toEqual(['SALES', 'LINES']);
      expect(Object.keys(res.rows[0].kpis)).not.toContain('BSC CASES');
    });
    it('Deoleo-like: identical', async () => {
      primeSubtree(withCases(false).map(({ achievementOnly, ...k }) => k));
      const a: any = await service.getOutletTargets(caller, cur);
      primeSubtree(withCases(false));
      const b: any = await service.getOutletTargets(caller, cur);
      expect(b).toEqual(a);
      expect(codesOf(a.kpiColumns)).toEqual(['BSC CASES', 'SALES', 'LINES']);
    });
  });

  describe('getTargetTrend', () => {
    it('never trends the achievement-only KPI (explicit request or no-primary fallback)', async () => {
      primeSubtree(withCases(true));
      expect((await service.getTargetTrend(caller, 'BSC CASES')).kpiCode).toBe('SALES');
      primeSubtree(withCases(true).map((k) => ({ ...k, isPrimary: false })));
      expect((await service.getTargetTrend(caller)).kpiCode).toBe('SALES');
    });
    it('Deoleo-like: an explicit request is honoured as before', async () => {
      primeSubtree(withCases(false));
      expect((await service.getTargetTrend(caller, 'BSC CASES')).kpiCode).toBe('BSC CASES');
    });
  });

  describe('getLeaderboard primary', () => {
    function wire(kpis: unknown[]) {
      mockPrisma.salesUser.findFirst.mockResolvedValue({ id: 'me', userId: 'user-mgr', reportingToId: 'mgr', hierarchyLevelId: 'L1', region: 'N' });
      mockPrisma.salesUser.findMany.mockResolvedValue([
        { id: 'me', userId: 'user-mgr', reportingToId: 'mgr', hierarchyLevelId: 'L1', region: 'N', zone: null, isActive: true, user: { name: 'Me' } },
        { id: 'mgr', userId: 'user-boss', reportingToId: null, hierarchyLevelId: 'L2', region: 'N', zone: null, isActive: true, user: { name: 'Boss' } },
      ]);
      mockPrisma.salesHierarchyLevel.findFirst.mockResolvedValue(null);
      mockPrisma.salesHierarchyLevel.findMany.mockResolvedValue([]);
      mockPrisma.salesUserAssignment.findMany.mockResolvedValue([
        { salesUserId: 'me', outlet: { outletCode: 'O1', isActive: true, partner: { clientId: 'bajaj', kycSubmissions: [{ status: 'APPROVED' }] }, programName: 'RLP', programCategory: null, outletType: { code: 'SSS' } } },
      ]);
      mockPrisma.kpiDef.findMany.mockResolvedValue(kpis);
      // 'A CASES' sorts first by code: as an unflagged fallback it would score 9/9 = 100%; SALES scores 50/100.
      mockPrisma.outletTarget.findMany.mockResolvedValueOnce([{ outletCode: 'O1', targetValues: { SALES: 100, 'A CASES': 9 } }]).mockResolvedValueOnce([]);
      mockPrisma.outletSalesRecord.findMany.mockResolvedValueOnce([{ outletCode: 'O1', kpiValues: { SALES: 50, 'A CASES': 9 } }]).mockResolvedValueOnce([]);
    }
    const defs = (flag: boolean) => [
      { code: 'A CASES', isPrimary: false, achievementOnly: flag, ...unscoped },
      { code: 'SALES', isPrimary: false, achievementOnly: false, ...unscoped },
    ];
    it('no flagged primary → the fallback skips the achievement-only KPI', async () => {
      wire(defs(true));
      const res = await service.getLeaderboard(caller, undefined, '2026-06');
      expect(res.entries[0]).toMatchObject({ achievementPct: 50 });
    });
    it('Deoleo-like: the first-by-code fallback is unchanged', async () => {
      wire(defs(false));
      const res = await service.getLeaderboard(caller, undefined, '2026-06');
      expect(res.entries[0]).toMatchObject({ achievementPct: 100 });
    });
  });
});
