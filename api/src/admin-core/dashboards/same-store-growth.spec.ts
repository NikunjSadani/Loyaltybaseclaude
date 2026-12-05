// Same-store sales growth — definitions (active = value ≠ 0, same / new / lost / deactivated, signed flat band), bridge,
// period maths (QOQ / YOY incl. year boundaries), complete-month rule, in-progress like-for-like (same day both sides,
// outlets missing from day data) + comparable:false, filters incl. manager downline + labels, tenant isolation,
// hasData / hasKpi, the export kind (rows + formula-injection guard), the service.
// Run: npx jest src/admin-core/dashboards/same-store-growth.spec.ts
//
// Dates: every month / "now" is computed RELATIVE to the real current IST month (never a hard-coded future date).
import { BadRequestException } from '@nestjs/common';
import { PassThrough } from 'node:stream';
import ExcelJS from 'exceljs';
import type { PrismaService } from '../../prisma/prisma.service';
import type { JwtPayload } from '../../common/decorators/current-user.decorator';
import { istMonthKey } from '../../common/ist-date';
import { createXlsxStreamWriter } from '../../common/xlsx-stream';
import { monthLabel } from '../../sales-import/months/month-state';
import { daysInMonthOf } from './billing-progress';
import { shiftMonth } from './billing-comparison';
import {
  classifySameStore,
  comparePeriods,
  FLAT_BAND_PCT,
  fromScaled,
  loadSameStoreGrowth,
  parseSameStoreFilters,
  periodLabel,
  planPositions,
  quarterMonths,
  type SameStoreFilters,
  type SameStoreGrowthOptions,
  toScaled,
} from './same-store-growth';
import { SameStoreGrowthDashboardService } from './same-store-growth-dashboard.service';
import { EXPORT_KINDS } from '../../exports/kinds';
import { SAME_STORE_GROWTH_KIND } from '../../exports/kinds/batch2/same-store-growth.kind';

const T = 'bajaj';
const CUR = istMonthKey(new Date());
const m = (delta: number) => shiftMonth(CUR, delta);
/** 12:00 IST on `day` of `month`. */
const at = (month: string, day: number) => {
  const [y, mm] = month.split('-').map(Number);
  return new Date(Date.UTC(y, mm - 1, day, 6, 30));
};
const SHORT = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const dayWords = (month: string, d: number) => `${d} ${SHORT[Number(month.slice(5)) - 1]} ${month.slice(0, 4)}`;
const OPTS: SameStoreGrowthOptions = { dayDataStartMonth: m(-60), retentionMonths: 4 };

interface O {
  code: string;
  name?: string;
  program?: string | null;
  type?: string;
  reps?: string[];
  oldReps?: string[];
  removed?: 'deleted' | 'deactivated' | 'parked';
  clientId?: string;
}
interface Rec { clientId?: string; outletCode: string; month: string; kpiValues: Record<string, unknown>; updatedAt: Date }
interface DayRow { clientId?: string; outletCode: string; month: string; day: number; mtdValues: Record<string, unknown> }
interface World {
  kpis: Array<Record<string, unknown>>;
  outlets: O[];
  records: Rec[];
  salesUsers: Array<{ id: string; reportingToId: string | null; level: number; code: string; name: string; clientId?: string }>;
  sets: Array<{ clientId?: string; month: string; lastDay: number; sourceImportId: string }>;
  imports: Array<{ clientId?: string; id: string; createdAt: Date; monthSummaries: Array<{ month: string; lastDate?: string }> }>;
  applies: Array<{ clientId?: string; month: string; importId: string; createdAt: Date; definitionsSnapshot: Array<{ kpiCode: string }> }>;
  days: DayRow[];
}

function world(p: Partial<World> = {}): World {
  return {
    kpis: [{ clientId: T, code: 'TOTAL', label: 'Total sales', unit: 'INR', isPrimary: true, enabled: true, order: 0 }],
    outlets: [],
    records: [],
    salesUsers: [],
    sets: [],
    imports: [],
    applies: [],
    days: [],
    ...p,
  };
}
/** A monthly record; by default uploaded after its month ended (a complete month). */
const rec = (code: string, month: string, v: number | null, clientId?: string, updatedAt = at(shiftMonth(month, 1), 2)): Rec => ({
  outletCode: code, month, kpiValues: v === null ? { OTHER: 1 } : { TOTAL: v }, updatedAt, ...(clientId ? { clientId } : {}),
});
const day = (code: string, month: string, d: number, v: number): DayRow => ({ outletCode: code, month, day: d, mtdValues: { TOTAL: v } });
function fullSet(w: World, month: string) {
  const id = `imp-${month}`;
  w.sets.push({ month, lastDay: daysInMonthOf(month), sourceImportId: id });
  w.imports.push({ id, createdAt: at(shiftMonth(month, 1), 2), monthSummaries: [{ month }] });
}
function partialSet(w: World, month: string, lastDay: number) {
  const id = `imp-${month}-p`;
  w.sets.push({ month, lastDay, sourceImportId: id });
  w.imports.push({ id, createdAt: at(month, Math.min(lastDay + 1, daysInMonthOf(month))), monthSummaries: [{ month }] });
}

function makePrisma(w: World) {
  const tenantOf = (r: { clientId?: string }) => r.clientId ?? T;
  return {
    kpiDef: {
      findMany: jest.fn(async ({ where }: { where: { clientId: string } }) =>
        w.kpis
          .filter((k) => k.clientId === where.clientId && k.enabled !== false)
          .map((k) => ({ outletType: null, outletTypes: [], programs: [], subPrograms: [], unit: '', isPrimary: false, ...k })),
      ),
    },
    outlet: {
      findMany: jest.fn(async ({ where, distinct }: { where: { clientId: string }; distinct?: string[] }) => {
        const mine = w.outlets.filter((o) => tenantOf(o) === where.clientId);
        if (distinct) return [...new Set(mine.map((o) => o.program).filter((x): x is string => !!x))].sort().map((programName) => ({ programName }));
        return mine.map((o) => ({
          outletCode: o.code,
          name: o.name ?? `Outlet ${o.code}`,
          programName: o.program ?? null,
          programCategory: null,
          deletedAt: o.removed === 'deleted' ? new Date() : null,
          deactivatedAt: o.removed === 'deactivated' ? new Date() : null,
          kycIntent: o.removed === 'parked' ? 'PARKED' : null,
          outletType: { code: o.type ?? 'RETAIL' },
          salesAssignments: [
            ...(o.reps ?? []).map((salesUserId) => ({ salesUserId, unassignedAt: null })),
            ...(o.oldReps ?? []).map((salesUserId) => ({ salesUserId, unassignedAt: new Date() })),
          ],
        }));
      }),
    },
    salesUser: {
      findMany: jest.fn(async ({ where }: { where: { clientId: string } }) =>
        w.salesUsers.filter((u) => (u.clientId ?? T) === where.clientId).map((u) => ({
          id: u.id, reportingToId: u.reportingToId, isActive: true, deletedAt: null, employeeCode: u.id, user: { name: u.name },
          hierarchyLevel: { code: u.code, name: u.code, level: u.level },
        })),
      ),
    },
    salesHierarchyLevel: { findMany: jest.fn(async () => [{ level: 1 }, { level: 2 }, { level: 3 }, { level: 4 }]) },
    outletSalesRecord: {
      findMany: jest.fn(async ({ where }: { where: { clientId: string; month: { in: string[] } } }) =>
        w.records.filter((r) => tenantOf(r) === where.clientId && where.month.in.includes(r.month)),
      ),
      findFirst: jest.fn(async ({ where }: { where: { clientId: string } }) => {
        const r = w.records.find((x) => tenantOf(x) === where.clientId);
        return r ? { id: 'r' } : null;
      }),
    },
    salesImportApply: {
      findFirst: jest.fn(async () => null),
      findMany: jest.fn(async ({ where }: { where: { clientId: string; month: { in: string[] } } }) =>
        w.applies
          .filter((a) => tenantOf(a) === where.clientId && where.month.in.includes(a.month))
          .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime()),
      ),
    },
    salesImport: {
      findFirst: jest.fn(async () => null),
      findMany: jest.fn(async ({ where }: { where: { clientId: string; id: { in: string[] } } }) =>
        w.imports.filter((i) => tenantOf(i) === where.clientId && where.id.in.includes(i.id)),
      ),
    },
    salesDaySet: {
      findMany: jest.fn(async ({ where }: { where: { clientId: string; month: { gte: string } } }) =>
        w.sets.filter((s) => tenantOf(s) === where.clientId && s.month >= where.month.gte),
      ),
    },
    $queryRaw: jest.fn(async (strings: TemplateStringsArray, ...values: unknown[]) => {
      const sql = strings.join('?');
      if (sql.includes('"outlet_sales_records"')) {
        const [clientId, code] = values as [string, string];
        return [{ any: w.records.some((r) => tenantOf(r) === clientId && code in r.kpiValues) }];
      }
      expect(sql).toContain('FROM "outlet_sales_days"');
      if (sql.includes('jsonb_exists')) {
        const [clientId, month, , , code] = values as [string, string, string, string, string];
        const inMonth = w.days.filter((r) => tenantOf(r) === clientId && r.month === month);
        return [{ anyRow: inMonth.length > 0, withKey: inMonth.some((r) => code in r.mtdValues) }];
      }
      const [code, clientId, month, d] = values as [string, string, string, number];
      const latest = new Map<string, DayRow>();
      for (const r of w.days) {
        if (tenantOf(r) !== clientId || r.month !== month || r.day > d) continue;
        const c = latest.get(r.outletCode);
        if (!c || r.day > c.day) latest.set(r.outletCode, r);
      }
      return [...latest.values()].map((r) => ({ outletCode: r.outletCode, v: code in r.mtdValues ? String(r.mtdValues[code]) : null }));
    }),
  };
}

const F = (over: Partial<SameStoreFilters> = {}): SameStoreFilters => ({
  compare: 'MOM', month: null, program: null, outletType: null, managerId: null, ...over,
});
async function load(w: World, f: SameStoreFilters, now = at(CUR, 5), clientId = T) {
  const prisma = makePrisma(w);
  const d = await loadSameStoreGrowth(prisma as unknown as PrismaService, clientId, f, now, OPTS);
  return { d, prisma };
}
const dayReads = (prisma: ReturnType<typeof makePrisma>) =>
  prisma.$queryRaw.mock.calls.filter((c) => (c[0] as TemplateStringsArray).join('?').includes('DISTINCT ON'));

// ─── Pure helpers ───────────────────────────────────────────────────────────────────────────────

describe('period maths', () => {
  it('calendar quarters', () => {
    expect(quarterMonths('2026-01')).toEqual(['2026-01', '2026-02', '2026-03']);
    expect(quarterMonths('2026-05')).toEqual(['2026-04', '2026-05', '2026-06']);
    expect(quarterMonths('2026-12')).toEqual(['2026-10', '2026-11', '2026-12']);
  });

  it('MOM / QOQ / YOY incl. year boundaries', () => {
    expect(comparePeriods('MOM', '2026-01')).toEqual({ current: ['2026-01'], previous: ['2025-12'] });
    expect(comparePeriods('QOQ', '2026-02')).toEqual({ current: ['2026-01', '2026-02', '2026-03'], previous: ['2025-10', '2025-11', '2025-12'] });
    expect(comparePeriods('QOQ', '2026-11').previous).toEqual(['2026-07', '2026-08', '2026-09']);
    expect(comparePeriods('YOY', '2026-03')).toEqual({ current: ['2026-03'], previous: ['2025-03'] });
    expect(comparePeriods('YOY', '2026-01').previous).toEqual(['2025-01']);
  });

  it('labels', () => {
    expect(periodLabel('MOM', ['2026-12'])).toBe('December 2026');
    expect(periodLabel('QOQ', ['2026-10', '2026-11', '2026-12'])).toBe('Q4 2026 (Oct–Dec)');
    expect(periodLabel('QOQ', ['2025-01', '2025-02', '2025-03'])).toBe('Q1 2025 (Jan–Mar)');
  });

  it('positions: past = FULL, current IST month = TO_DAY, later months of the quarter = NOT_YET', () => {
    expect(planPositions('QOQ', '2026-11', '2026-11').map((p) => p.mode)).toEqual(['FULL', 'TO_DAY', 'NOT_YET']);
    expect(planPositions('QOQ', '2026-10', '2026-12').map((p) => p.mode)).toEqual(['FULL', 'FULL', 'TO_DAY']);
    expect(planPositions('MOM', '2026-09', '2026-12').map((p) => p.mode)).toEqual(['FULL']);
    expect(planPositions('YOY', '2026-12', '2026-12')).toEqual([{ current: '2026-12', previous: '2025-12', mode: 'TO_DAY' }]);
  });
});

describe('definitions (owner 2026-12-05: active = value ≠ 0; deactivated vs lost)', () => {
  it('same / new / lost / deactivated', () => {
    expect(classifySameStore(100, 150)).toBe('GROWING');
    expect(classifySameStore(0, 150)).toBe('NEW');
    expect(classifySameStore(0, -5)).toBe('NEW'); // returns only — still active
    expect(classifySameStore(100, 0)).toBe('LOST');
    expect(classifySameStore(-5, 0)).toBe('LOST');
    expect(classifySameStore(100, 0, false)).toBe('DEACTIVATED');
    expect(classifySameStore(100, 150, false)).toBe('GROWING'); // removed but active in both → same store
    expect(classifySameStore(0, 0)).toBeNull();
    expect(classifySameStore(0, 0, false)).toBeNull();
  });

  it('direction from the change, band = 2% of |previous|: negative → positive is growing, positive → negative declining', () => {
    expect(classifySameStore(-2000, 5000)).toBe('GROWING');
    expect(classifySameStore(5000, -100)).toBe('DECLINING');
    expect(classifySameStore(-1000, -1020)).toBe('FLAT'); // |−20| ≤ 2% of 1000
    expect(classifySameStore(-1000, -1021)).toBe('DECLINING');
    expect(classifySameStore(-1000, -979)).toBe('GROWING');
  });

  it(`flat band = within ±${FLAT_BAND_PCT}% inclusive, exact at the edge`, () => {
    const s = (v: number) => toScaled(v);
    expect(classifySameStore(s(1000), s(1020))).toBe('FLAT');
    expect(classifySameStore(s(1000), s(980))).toBe('FLAT');
    expect(classifySameStore(s(1000), s(1020.0001))).toBe('GROWING');
    expect(classifySameStore(s(1000), s(979.9999))).toBe('DECLINING');
    expect(classifySameStore(s(1000), s(1000))).toBe('FLAT');
  });

  it('fixed 4-dp arithmetic', () => {
    expect(toScaled(0.1) + toScaled(0.2)).toBe(toScaled(0.3));
    expect(fromScaled(toScaled(1.005))).toBe(1.005);
    expect(toScaled(-2.5)).toBe(-25000);
    expect(toScaled(NaN)).toBe(0);
  });
});

describe('parseSameStoreFilters', () => {
  const now = at(CUR, 5);
  it('defaults + normalisation', () => {
    expect(parseSameStoreFilters({}, now)).toEqual(F());
    expect(parseSameStoreFilters({ compare: 'qoq', month: 'all', program: ' Gold ', outletType: '', managerId: ' su-1 ' }, now)).toEqual(
      F({ compare: 'QOQ', program: 'Gold', managerId: 'su-1' }),
    );
    expect(parseSameStoreFilters({ month: m(-1) }, now).month).toBe(m(-1));
  });
  it('400s: bad compare, bad / future month, repeated filter', () => {
    expect(() => parseSameStoreFilters({ compare: 'WOW' }, now)).toThrow(BadRequestException);
    expect(() => parseSameStoreFilters({ month: '2026-13' }, now)).toThrow(BadRequestException);
    expect(() => parseSameStoreFilters({ month: m(2) }, now)).toThrow(BadRequestException);
    expect(() => parseSameStoreFilters({ program: ['a', 'b'] }, now)).toThrow(BadRequestException);
    expect(() => parseSameStoreFilters({ compare: ['MOM', 'QOQ'] }, now)).toThrow(BadRequestException);
  });
});

// ─── Loader ─────────────────────────────────────────────────────────────────────────────────────

const PM = m(-2);
const PP = m(-3);
const users: World['salesUsers'] = [
  { id: 'zsm1', reportingToId: null, level: 4, code: 'ZSM', name: 'Zed' },
  { id: 'asm1', reportingToId: 'zsm1', level: 3, code: 'ASM', name: 'Asha' },
  { id: 'so1', reportingToId: 'asm1', level: 2, code: 'SO', name: 'Sonu' },
  { id: 'isr1', reportingToId: 'so1', level: 1, code: 'ISR', name: 'Isha' },
  { id: 'zsm2', reportingToId: null, level: 4, code: 'ZSM', name: 'Zara' },
  { id: 'so2', reportingToId: 'zsm2', level: 2, code: 'SO', name: 'Sid' },
];
function base(): World {
  return world({
    salesUsers: users,
    outlets: [
      { code: 'A', program: 'Gold', reps: ['isr1'] }, // 100 → 150 growing
      { code: 'B', program: 'Gold', reps: ['so2'] }, // 1000 → 1020 flat (exactly +2%)
      { code: 'B2', program: 'Silver' }, // 1000 → 979.99 declining
      { code: 'C', program: 'Silver', type: 'WHOLESALE' }, // 0 → 0.1 new
      { code: 'D', program: 'Silver', type: 'WHOLESALE' }, // — → 0.2 new
      { code: 'E', program: 'Gold', removed: 'deleted', oldReps: ['so1'] }, // 300 → — DEACTIVATED (removed)
      { code: 'F' }, // 0 → 0 (not active)
      { code: 'G', program: 'Silver' }, // −50 (returns) → 70: same store, growing, no %
      { code: 'H' }, // only another KPI
      { code: 'L' }, // 40 → — LOST (live)
      { code: 'N' }, // 200 → −30 declining
    ],
    records: [
      rec('A', PP, 100), rec('A', PM, 150),
      rec('B', PP, 1000), rec('B', PM, 1020),
      rec('B2', PP, 1000), rec('B2', PM, 979.99),
      rec('C', PP, 0), rec('C', PM, 0.1),
      rec('D', PM, 0.2),
      rec('E', PP, 300),
      rec('F', PP, 0), rec('F', PM, 0),
      rec('G', PP, -50), rec('G', PM, 70),
      rec('H', PP, null), rec('H', PM, null),
      rec('L', PP, 40),
      rec('N', PP, 200), rec('N', PM, -30),
      rec('X', PP, 5), rec('X', PM, 7), // not in the outlet master
    ],
  });
}

describe('loadSameStoreGrowth — past MOM (full vs full)', () => {
  it('totals incl. negatives, same / new / lost / deactivated, distribution, exact bridge', async () => {
    const { d } = await load(base(), F({ month: PM }));
    expect(d).toMatchObject({ hasData: true, hasKpi: true, comparable: true, reason: null, inProgress: false, month: PM });
    expect(d.periods.current).toEqual({ label: monthLabel(PM), months: [PM], monthsCompared: [PM], partial: null });
    expect(d.periods.previous.months).toEqual([PP]);
    expect(d.kpi).toEqual({ code: 'TOTAL', label: 'Total sales', unit: 'INR' });
    // prev: 100+1000+1000+300−50+40+200 = 2590 · cur: 150+1020+979.99+0.1+0.2+70−30 = 2190.29
    expect(d.totals).toEqual({ previous: 2590, current: 2190.29 });
    expect(d.sameStore).toEqual({ outlets: 5, previous: 2250, current: 2189.99, change: -60.01, growthPct: -2.7 });
    expect(d.new).toEqual({ outlets: 2, value: 0.3 });
    expect(d.lost).toEqual({ outlets: 1, value: 40 });
    expect(d.deactivated).toEqual({ outlets: 1, value: 300 });
    expect(d.distribution).toEqual({ growing: 2, flat: 1, declining: 2, flatBandPct: FLAT_BAND_PCT });
    expect(d.bridge.map((b) => [b.key, b.value])).toEqual([
      ['PREVIOUS_TOTAL', 2590], ['DEACTIVATED', -300], ['LOST', -40], ['SAME_STORE_CHANGE', -60.01], ['NEW', 0.3], ['CURRENT_TOTAL', 2190.29],
    ]);
    const s = d.bridge.map((b) => toScaled(b.value));
    expect(s[0] + s[1] + s[2] + s[3] + s[4]).toBe(s[5]); // exact, negatives included
    expect(d.notCounted).toEqual({
      notInOutletMaster: { outlets: 1, previous: 5, current: 7 },
      outsideKpiScope: { outlets: 0, previous: 0, current: 0 },
      notInDayData: { outlets: 0, previous: 0, current: 0 },
    });
    expect(d.notCounted).not.toHaveProperty('netNegative');
    expect(d.notes).toEqual([]);
    expect(d.breakdownNotes).toContain(
      'An outlet with reps under several managers is counted under each of them, so manager rows can add up to more than the total.',
    );
    expect(Object.keys(d.definitions)).toEqual(expect.arrayContaining(['active', 'sameStore', 'new', 'lost', 'deactivated', 'flat', 'growthPct', 'totals', 'complete']));
    expect(d.definitions.totals).toContain('net-negative values are included in totals');
    expect(d.definitions.growthPct).toContain('zero or negative');
  });

  it('a negative-only change bridge stays exact', async () => {
    const w = world({ outlets: [{ code: 'A' }, { code: 'B' }, { code: 'C', removed: 'parked' }], records: [rec('A', PP, -10.5), rec('A', PM, -3.25), rec('B', PM, -7), rec('C', PP, -1.1)] });
    const { d } = await load(w, F({ month: PM }));
    expect(d.totals).toEqual({ previous: -11.6, current: -10.25 });
    expect(d.sameStore).toMatchObject({ outlets: 1, previous: -10.5, current: -3.25, growthPct: null });
    expect(d.deactivated).toEqual({ outlets: 1, value: -1.1 });
    const s = d.bridge.map((b) => toScaled(b.value));
    expect(s[0] + s[1] + s[2] + s[3] + s[4]).toBe(s[5]);
  });

  it('rows: one per counted outlet, sorted declining → flat → growing → new → lost → deactivated', async () => {
    const { d } = await load(base(), F({ month: PM }));
    expect(d.rows.map((r) => [r.outletCode, r.status])).toEqual([
      ['N', 'DECLINING'], ['B2', 'DECLINING'], ['B', 'FLAT'], ['A', 'GROWING'], ['G', 'GROWING'], ['C', 'NEW'], ['D', 'NEW'], ['L', 'LOST'], ['E', 'DEACTIVATED'],
    ]);
    const byCode = Object.fromEntries(d.rows.map((r) => [r.outletCode, r]));
    expect(byCode.E).toMatchObject({ live: false, previous: 300, current: 0, change: -300, changePct: -100, managerChain: 'Zed › Asha › Sonu' });
    expect(byCode.L).toMatchObject({ live: true, status: 'LOST', changePct: -100 });
    expect(byCode.A).toMatchObject({ live: true, changePct: 50, managerChain: 'Zed › Asha › Sonu › Isha' });
    expect(byCode.G).toMatchObject({ previous: -50, current: 70, change: 120, changePct: null }); // previous ≤ 0 → no %
    expect(byCode.N).toMatchObject({ change: -230, changePct: -115 });
    expect(byCode.B2.change).toBe(-20.01);
  });

  it('breakdowns by outlet type / program / top-level manager (deactivated counted separately)', async () => {
    const { d } = await load(base(), F({ month: PM }));
    expect(d.breakdown.outletType.find((r) => r.key === 'RETAIL')).toEqual({
      key: 'RETAIL', label: 'RETAIL', sameStoreOutlets: 5, previous: 2250, current: 2189.99, change: -60.01, growthPct: -2.7,
      newOutlets: 0, lostOutlets: 1, deactivatedOutlets: 1,
    });
    expect(d.breakdown.outletType.find((r) => r.key === 'WHOLESALE')).toMatchObject({ sameStoreOutlets: 0, newOutlets: 2, growthPct: null });
    expect(d.breakdown.program.find((r) => r.key === 'Gold')).toMatchObject({ sameStoreOutlets: 2, previous: 1100, current: 1170, lostOutlets: 0, deactivatedOutlets: 1 });
    expect(d.breakdown.manager.map((r) => r.key)).toEqual(['zsm2', 'zsm1', '']);
    expect(d.breakdown.manager.find((r) => r.key === 'zsm1')).toMatchObject({ label: 'Zed (ZSM)', sameStoreOutlets: 1, deactivatedOutlets: 1 });
    expect(d.breakdown.manager.find((r) => r.key === '')!.label).toBe('Not under a listed manager');
    expect(d.availableManagers.map((x) => x.id)).toEqual(['zsm2', 'zsm1', 'asm1', 'so2', 'so1']);
    expect(d.availablePrograms).toEqual(['Gold', 'Silver']);
    expect(d.availableOutletTypes).toEqual(['RETAIL', 'WHOLESALE']); // live roster only
  });

  it('filters: program, outlet type, manager downline (removed outlet by its last assignment); "Directly under <name>"', async () => {
    expect((await load(base(), F({ month: PM, program: 'Gold' }))).d.totals).toEqual({ previous: 1400, current: 1170 });
    expect((await load(base(), F({ month: PM, outletType: 'WHOLESALE' }))).d.new).toEqual({ outlets: 2, value: 0.3 });
    const mgr = (await load(base(), F({ month: PM, managerId: 'zsm1' }))).d;
    expect(mgr.rows.map((r) => r.outletCode).sort()).toEqual(['A', 'E']);
    expect(mgr.managerName).toBe('Zed');
    expect(mgr.breakdown.manager.map((r) => [r.key, r.sameStoreOutlets, r.lostOutlets, r.deactivatedOutlets])).toEqual([['asm1', 1, 0, 1]]);

    const w = base();
    w.outlets.push({ code: 'K', reps: ['asm1'] }); // assigned directly to the ASM
    w.records.push(rec('K', PP, 10), rec('K', PM, 12));
    const asm = (await load(w, F({ month: PM, managerId: 'asm1' }))).d;
    expect(asm.breakdown.manager.map((r) => [r.key, r.label])).toEqual([['so1', 'Sonu (SO)'], ['', 'Directly under Asha']]);

    const none = (await load(base(), F({ month: PM, managerId: 'ghost' }))).d;
    expect(none.totals).toEqual({ previous: 0, current: 0 });
    expect(none.breakdown.manager).toEqual([]);
  });

  it('outlets outside the KPI applies-to scope are counted separately, never in the totals', async () => {
    const w = base();
    w.kpis[0].outletTypes = ['RETAIL'];
    const { d } = await load(w, F({ month: PM }));
    expect(d.notCounted!.outsideKpiScope).toEqual({ outlets: 2, previous: 0, current: 0.3 });
    expect(d.new!.outlets).toBe(0);
  });

  it('a full month with no upload for the KPI → MONTH_NOT_UPLOADED, no numbers', async () => {
    const w = base();
    w.records = w.records.filter((r) => r.month !== PP);
    const { d } = await load(w, F({ month: PM }));
    expect(d).toMatchObject({ hasData: true, comparable: false, reasonCode: 'MONTH_NOT_UPLOADED', totals: null, sameStore: null, deactivated: null, bridge: [] });
    expect(d.reason).toBe(`No sales (Total sales) have been uploaded for ${monthLabel(PP)}, so ${monthLabel(PM)} can’t be compared with ${monthLabel(PP)}.`);
  });

  describe('audit #1: a past month must be COMPLETE', () => {
    it('manual upload made during the month → MONTH_INCOMPLETE with the upload date', async () => {
      const w = base();
      w.records = w.records.map((r) => (r.month === PP ? { ...r, updatedAt: at(PP, 20) } : r));
      const { d } = await load(w, F({ month: PM }));
      expect(d).toMatchObject({ comparable: false, reasonCode: 'MONTH_INCOMPLETE', totals: null });
      expect(d.reason).toBe(
        `${monthLabel(PP)} sales (Total sales) were last uploaded on ${dayWords(PP, 20)}, before the month ended, so ${monthLabel(PM)} can’t be compared with ${monthLabel(PP)}.`,
      );
    });

    it('importer-owned KPI: file taken before the month ended → "only uploaded up to <last invoice day>"', async () => {
      const w = base();
      w.applies.push({ month: PM, importId: 'i1', createdAt: at(PM, 28), definitionsSnapshot: [{ kpiCode: 'TOTAL' }] });
      w.imports.push({ id: 'i1', createdAt: at(PM, 28), monthSummaries: [{ month: PM, lastDate: `${PM}-27` }] });
      const { d, prisma } = await load(w, F({ month: PM }));
      expect(d.reasonCode).toBe('MONTH_INCOMPLETE');
      expect(d.reason).toBe(
        `${monthLabel(PM)} sales (Total sales) are only uploaded up to ${dayWords(PM, 27)} (the last sales file was taken before the month ended), so ${monthLabel(PM)} can’t be compared with ${monthLabel(PP)}.`,
      );
      expect(prisma.salesImportApply.findMany).toHaveBeenCalledTimes(1); // one read for every month
    });

    it('importer file taken after the month ended → complete; an apply that does not own the KPI → manual rule', async () => {
      const w = base();
      w.applies.push({ month: PM, importId: 'i2', createdAt: at(shiftMonth(PM, 1), 1), definitionsSnapshot: [{ kpiCode: 'TOTAL' }] });
      w.imports.push({ id: 'i2', createdAt: at(shiftMonth(PM, 1), 1), monthSummaries: [{ month: PM, lastDate: `${PM}-30` }] });
      expect((await load(w, F({ month: PM }))).d.comparable).toBe(true);

      const w2 = base();
      w2.applies.push({ month: PP, importId: 'i3', createdAt: at(PP, 10), definitionsSnapshot: [{ kpiCode: 'OTHER' }] });
      w2.imports.push({ id: 'i3', createdAt: at(PP, 10), monthSummaries: [{ month: PP }] });
      expect((await load(w2, F({ month: PM }))).d.comparable).toBe(true); // records uploaded after PP ended
    });
  });

  it('YOY past + QOQ past (sum of the quarter’s months)', async () => {
    const y = world({ outlets: [{ code: 'A' }], records: [rec('A', m(-13), 40), rec('A', m(-1), 50)] });
    const yy = (await load(y, F({ compare: 'YOY', month: m(-1) }))).d;
    expect(yy.periods.previous.months).toEqual([m(-13)]);
    expect(yy.sameStore).toMatchObject({ previous: 40, current: 50, growthPct: 25 });

    const q = quarterMonths(m(-6));
    const pq = q.map((x) => shiftMonth(x, -3));
    const w = world({ outlets: [{ code: 'A' }, { code: 'B' }], records: [] });
    q.forEach((x, i) => w.records.push(rec('A', x, 10 * (i + 1)), rec('B', x, 1)));
    pq.forEach((x) => w.records.push(rec('A', x, 20)));
    const { d, prisma } = await load(w, F({ compare: 'QOQ', month: q[1] }));
    expect(d.periods.current.monthsCompared).toEqual(q);
    expect(d.sameStore).toMatchObject({ outlets: 1, previous: 60, current: 60, growthPct: 0 });
    expect(d.new).toEqual({ outlets: 1, value: 3 });
    expect(d.distribution).toMatchObject({ flat: 1 });
    expect(prisma.outletSalesRecord.findMany).toHaveBeenCalledTimes(1);
    expect([...prisma.outletSalesRecord.findMany.mock.calls[0][0].where.month.in].sort()).toEqual([...pq, ...q].sort());
  });
});

describe('loadSameStoreGrowth — current period in progress (like-for-like to the same day)', () => {
  const now = at(CUR, 20);
  const inProg = () => {
    const w = world({
      outlets: [{ code: 'A' }, { code: 'B' }],
      records: [rec('A', CUR, 999, undefined, now), rec('A', m(-1), 500), rec('B', m(-1), 80)], // full-month values must NOT be used
      days: [day('A', CUR, 10, 200), day('A', CUR, 18, 999), day('A', m(-1), 15, 100), day('A', m(-1), 25, 500), day('B', m(-1), 3, 40)],
    });
    partialSet(w, CUR, 15);
    fullSet(w, m(-1));
    return w;
  };

  it('MOM: both months read to the same day from day data', async () => {
    const { d } = await load(inProg(), F(), now);
    expect(d).toMatchObject({ comparable: true, inProgress: true });
    expect(d.periods.current.partial).toEqual({ month: CUR, toDay: 15 });
    expect(d.periods.previous.partial).toEqual({ month: m(-1), toDay: 15 });
    expect(d.sameStore).toMatchObject({ outlets: 1, previous: 100, current: 200, growthPct: 100 });
    expect(d.lost).toEqual({ outlets: 1, value: 40 });
    expect(d.totals).toEqual({ previous: 140, current: 200 });
  });

  it('audit #2: both periods to day = min(D, length of the earlier month)', async () => {
    const lenCur = daysInMonthOf(CUR);
    const lenPrev = daysInMonthOf(m(-1));
    const same = Math.min(lenCur, lenPrev);
    const w = world({
      outlets: [{ code: 'A' }],
      records: [rec('A', CUR, 1000, undefined, at(CUR, lenCur))],
      days: [day('A', CUR, 1, 10), day('A', CUR, lenCur, 1000), day('A', m(-1), lenPrev, 50)],
    });
    fullSet(w, CUR); // covers the whole month (data reaches month end)
    fullSet(w, m(-1));
    const { d, prisma } = await load(w, F(), at(CUR, lenCur));
    expect(d.periods.current.partial).toEqual({ month: CUR, toDay: same });
    expect(d.periods.previous.partial).toEqual({ month: m(-1), toDay: same });
    expect(d.sameStore!.current).toBe(lenCur > lenPrev ? 10 : 1000);
    // The two like-for-like reads (the next two are the presence reads at day 31).
    expect(dayReads(prisma).slice(0, 2).map((c) => [c[3], c[4]])).toEqual([[CUR, same], [m(-1), same]]);
  });

  it('D is capped at today', async () => {
    const w = inProg();
    w.sets = w.sets.filter((s) => s.month !== CUR);
    partialSet(w, CUR, 25);
    const { d } = await load(w, F(), at(CUR, 12));
    expect(d.periods.current.partial).toEqual({ month: CUR, toDay: 12 });
    expect(d.periods.previous.partial).toEqual({ month: m(-1), toDay: 12 });
    expect(d.new).toEqual({ outlets: 1, value: 200 });
    expect(d.lost).toEqual({ outlets: 1, value: 40 });
  });

  it('audit #3: outlets with monthly sales but no day rows (removed outlets) are left out and counted, never fallen back to', async () => {
    const w = inProg();
    w.outlets.push({ code: 'R', removed: 'deleted' }, { code: 'S' });
    w.records.push(rec('R', m(-1), 500), rec('S', CUR, 50, undefined, now));
    const { d } = await load(w, F(), now);
    expect(d.comparable).toBe(true);
    expect(d.notCounted!.notInDayData).toEqual({ outlets: 2, previous: 500, current: 50 });
    expect(d.rows.map((r) => r.outletCode).sort()).toEqual(['A', 'B']);
    expect(d.deactivated).toEqual({ outlets: 0, value: 0 }); // R is NOT a fake "deactivated 500"
    expect(d.notes.some((n) => n.startsWith('2 outlets with monthly sales but no day-by-day sales'))).toBe(true);
  });

  it('audit #6: codes not in the outlet master are counted for completed months only (+ a note)', async () => {
    const w = inProg();
    w.records.push(rec('X', CUR, 9, undefined, now), rec('X', m(-1), 9));
    const { d } = await load(w, F(), now);
    expect(d.notCounted!.notInOutletMaster).toEqual({ outlets: 0, previous: 0, current: 0 });
    expect(d.notes.some((n) => n.includes('counted for completed months only'))).toBe(true);
  });

  it('current month without day data → comparable:false (never partial-vs-full)', async () => {
    const w = inProg();
    w.sets = w.sets.filter((s) => s.month !== CUR);
    const { d } = await load(w, F(), now);
    expect(d).toMatchObject({ hasData: true, comparable: false, reasonCode: 'DAY_DATA_UNAVAILABLE', totals: null });
    expect(d.reason).toBe(
      `${monthLabel(CUR)} is still in progress, so it can only be compared like-for-like (both periods up to the same day of the month) — but there are no day-by-day sales for ${monthLabel(CUR)} yet.`,
    );
  });

  it('YOY in progress: last year’s day data is beyond retention → comparable:false with the reason', async () => {
    const { d } = await load(inProg(), F({ compare: 'YOY' }), now);
    expect(d).toMatchObject({ comparable: false, reasonCode: 'DAY_DATA_UNAVAILABLE', sameStore: null });
    expect(d.reason).toContain(`day-by-day sales are kept for 4 months, and ${monthLabel(m(-12))} is older than that`);
  });

  it('previous month’s day data does not reach the day → comparable:false', async () => {
    const w = inProg();
    w.sets = w.sets.filter((s) => s.month !== m(-1));
    partialSet(w, m(-1), 9);
    const { d } = await load(w, F(), now);
    expect(d.comparable).toBe(false);
    expect(d.reason).toContain(`${monthLabel(m(-1))}'s day-by-day sales only go up to day 9`);
  });

  it('QOQ in progress: earlier months full vs full, the current month to the same day, later months left out', async () => {
    const positions = planPositions('QOQ', CUR, CUR);
    const w = world({ outlets: [{ code: 'A' }] });
    for (const p of positions) {
      if (p.mode === 'FULL') w.records.push(rec('A', p.current, 30), rec('A', p.previous, 20));
      if (p.mode === 'NOT_YET') w.records.push(rec('A', p.previous, 1_000_000)); // must not count
    }
    const toDay = positions.find((p) => p.mode === 'TO_DAY')!;
    w.days.push(day('A', toDay.current, 5, 7), day('A', toDay.previous, 5, 3), day('A', toDay.previous, 9, 99));
    partialSet(w, toDay.current, 5);
    fullSet(w, toDay.previous);
    const nFull = positions.filter((p) => p.mode === 'FULL').length;
    const { d } = await load(w, F({ compare: 'QOQ' }), now);
    expect(d.comparable).toBe(true);
    expect(d.sameStore).toMatchObject({ previous: 20 * nFull + 3, current: 30 * nFull + 7 });
    expect(d.periods.current.monthsCompared).toEqual(positions.filter((p) => p.mode !== 'NOT_YET').map((p) => p.current));
    expect(d.periods.previous.partial).toEqual({ month: toDay.previous, toDay: 5 });
  });
});

describe('loadSameStoreGrowth — no data / no KPI / isolation', () => {
  it('no sales records for the KPI (Deoleo) → hasData:false, nothing fabricated', async () => {
    const w = world({ outlets: [{ code: 'A', clientId: 'deoleo' }], kpis: [{ clientId: 'deoleo', code: 'VOL', label: 'Volume', enabled: true, order: 0 }] });
    const { d, prisma } = await load(w, F({ month: PM }), at(CUR, 5), 'deoleo');
    expect(d).toMatchObject({ hasData: false, hasKpi: true, comparable: false, reasonCode: 'NO_SALES_DATA', totals: null, sameStore: null, distribution: null, notCounted: null });
    expect(d.reason).toBe('No sales (Volume) have been uploaded for this client, so sales growth can’t be shown.');
    expect(d.bridge).toEqual([]);
    expect(prisma.$queryRaw.mock.calls[0].slice(1)).toEqual(['deoleo', 'VOL']);
  });

  it('records only in OTHER months still count as data (probe) → MONTH_NOT_UPLOADED, not hasData:false', async () => {
    const w = world({ outlets: [{ code: 'A' }], records: [rec('A', m(-20), 5)] });
    const { d } = await load(w, F({ month: PM }));
    expect(d).toMatchObject({ hasData: true, comparable: false, reasonCode: 'MONTH_NOT_UPLOADED' });
  });

  it('audit #5: no enabled KPI → NO_KPI with hasKpi:false; hasData still means "has sales records"', async () => {
    const w = base();
    w.kpis = [];
    expect((await load(w, F({ month: PM }))).d).toMatchObject({ hasKpi: false, hasData: true, comparable: false, reasonCode: 'NO_KPI', kpi: null });
    const empty = world({ kpis: [] });
    expect((await load(empty, F({ month: PM }))).d).toMatchObject({ hasKpi: false, hasData: false, reasonCode: 'NO_KPI' });
  });

  it('tenant isolation: another tenant’s rows never count; every read is tenant-scoped', async () => {
    const w = base();
    w.records.push(rec('A', PP, 1_000_000, 'deoleo'), rec('A', PM, 1, 'deoleo'));
    w.outlets.push({ code: 'Z', clientId: 'deoleo' });
    w.records.push(rec('Z', PM, 77, 'deoleo'));
    w.applies.push({ clientId: 'deoleo', month: PM, importId: 'd1', createdAt: at(PM, 3), definitionsSnapshot: [{ kpiCode: 'TOTAL' }] });
    const { d, prisma } = await load(w, F({ month: PM }));
    expect(d.totals).toEqual({ previous: 2590, current: 2190.29 });
    expect(d.comparable).toBe(true); // Deoleo's incomplete apply never applies to Bajaj
    expect(d.rows.some((r) => r.outletCode === 'Z')).toBe(false);
    for (const k of ['outletSalesRecord', 'outlet', 'salesUser', 'kpiDef', 'salesImportApply'] as const) {
      for (const c of prisma[k].findMany.mock.calls) expect((c[0] as { where: { clientId: string } }).where.clientId).toBe(T);
    }
  });
});

// ─── Service ────────────────────────────────────────────────────────────────────────────────────

describe('SameStoreGrowthDashboardService', () => {
  const user = { sub: 'u', role: 'CLIENT_ADMIN', clientId: T, phone: '', name: '' } as JwtPayload;
  it('summary = the loader minus the internal rows, scoped to user.clientId; 400 on bad params', async () => {
    const prisma = makePrisma(base());
    const svc = new SameStoreGrowthDashboardService(prisma as unknown as PrismaService);
    svc.options = OPTS;
    const s = await svc.summary(user, { month: PM });
    expect(s).not.toHaveProperty('rows');
    expect(s.sameStore?.outlets).toBe(5);
    expect(s.deactivated).toEqual({ outlets: 1, value: 300 });
    expect(prisma.outletSalesRecord.findMany.mock.calls[0][0].where.clientId).toBe(T);
    await expect(svc.summary(user, { compare: 'X' })).rejects.toBeInstanceOf(BadRequestException);
  });
});

// ─── Export kind ────────────────────────────────────────────────────────────────────────────────

describe('same-store-growth export kind', () => {
  it('is registered with the dashboard’s access; params / name / summary', () => {
    expect(EXPORT_KINDS.get('same-store-growth')).toBe(SAME_STORE_GROWTH_KIND);
    expect(SAME_STORE_GROWTH_KIND.access).toEqual({ roles: ['GIFSY_ADMIN', 'CLIENT_ADMIN', 'MIS_USER'], permission: 'reports:read' });
    const p = SAME_STORE_GROWTH_KIND.parseParams({ compare: 'qoq', month: '2026-10', program: ' Gold ' }, {} as JwtPayload);
    expect(p).toEqual(F({ compare: 'QOQ', month: '2026-10', program: 'Gold' }));
    expect(SAME_STORE_GROWTH_KIND.isHeavy(p)).toBe(false);
    expect(SAME_STORE_GROWTH_KIND.describeParams(p)).toBe('Same-store growth — Quarter on quarter — Oct 2026 · Program: Gold');
    expect(SAME_STORE_GROWTH_KIND.fileName(p, new Date())).toBe('same-store-growth-qoq-2026-10.xlsx');
    expect(() => SAME_STORE_GROWTH_KIND.parseParams({ compare: 'nope' }, {} as JwtPayload)).toThrow(BadRequestException);
  });

  function sink() {
    const sheets: Array<{ name: string; headers: string[]; rows: unknown[][] }> = [];
    const out = {
      addSheet: async (name: string, h: string[]) => {
        const sh = { name, headers: h, rows: [] as unknown[][] };
        sheets.push(sh);
        return { addRow: async (r: unknown[]) => void sh.rows.push(r), rowCount: 0 };
      },
    };
    return { sheets, out };
  }
  const ctx = (w: World) => ({ prisma: makePrisma(w), clientId: T, now: at(CUR, 5), user: {} as JwtPayload, moduleRef: {} }) as never;

  it('writes one row per counted outlet, exactly the card’s rows', async () => {
    const { sheets, out } = sink();
    const p = SAME_STORE_GROWTH_KIND.parseParams({ month: PM }, {} as JwtPayload);
    const res = await SAME_STORE_GROWTH_KIND.run(ctx(base()), p, out as never);
    expect(res.rowCount).toBe(9);
    expect(sheets.map((s) => s.name)).toEqual(['About', 'Outlets']);
    expect(sheets[1].headers).toEqual([
      'Outlet Code', 'Outlet Name', 'Outlet Type', 'Program', 'Sales chain (top → rep)', 'Outlet status',
      'Previous (₹)', 'Current (₹)', 'Change (₹)', 'Change %', 'Status',
    ]);
    const rows = Object.fromEntries(sheets[1].rows.map((r) => [r[0], r]));
    expect(rows.A).toEqual(['A', 'Outlet A', 'RETAIL', 'Gold', 'Zed › Asha › Sonu › Isha', 'Live', 100, 150, 50, 50, 'Same store – growing']);
    expect(rows.E).toEqual(['E', 'Outlet E', 'RETAIL', 'Gold', 'Zed › Asha › Sonu', 'Removed', 300, 0, -300, -100, 'Deactivated']);
    expect(rows.L[10]).toBe('Lost');
    expect(rows.G.slice(6)).toEqual([-50, 70, 120, '', 'Same store – growing']);
    expect(rows.C[9]).toBe('');
    expect(rows.C[10]).toBe('New');
    expect(rows.B[10]).toBe('Same store – flat');
    const about = Object.fromEntries(sheets[0].rows.map((r) => [r[0], r[1]]));
    expect(about.Status).toBe('Compared');
    expect(about['Previous total']).toBe('2590');
    expect(about['Deactivated outlets']).toBe('1 outlets: 300');
  });

  it('not comparable → About says why (the card’s text), no rows', async () => {
    const w = base();
    w.records = w.records.filter((r) => r.month !== PP);
    const { sheets, out } = sink();
    const res = await SAME_STORE_GROWTH_KIND.run(ctx(w), SAME_STORE_GROWTH_KIND.parseParams({ month: PM }, {} as JwtPayload), out as never);
    expect(res.rowCount).toBe(0);
    const about = Object.fromEntries(sheets[0].rows.map((r) => [r[0], r[1]]));
    expect(about.Status).toContain(`No sales (Total sales) have been uploaded for ${monthLabel(PP)}`);
  });

  it('formula-injection safe: a hostile outlet name is written as text', async () => {
    const w = base();
    w.outlets[0].name = '=HYPERLINK("http://x","y")';
    const dest = new PassThrough();
    const chunks: Buffer[] = [];
    dest.on('data', (c: Buffer) => chunks.push(c));
    const done = new Promise((r) => dest.on('end', r));
    const writer = createXlsxStreamWriter(dest);
    await SAME_STORE_GROWTH_KIND.run(ctx(w), SAME_STORE_GROWTH_KIND.parseParams({ month: PM }, {} as JwtPayload), writer);
    await writer.finish();
    await done;
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(Buffer.concat(chunks) as never);
    const ws = wb.getWorksheet('Outlets')!;
    const names: unknown[] = [];
    ws.eachRow((row) => names.push(row.getCell(2).value));
    expect(names).toContain(`'=HYPERLINK("http://x","y")`);
    expect(names.some((v) => typeof v === 'object' && v !== null && 'formula' in (v as object))).toBe(false);
  });
});
