/**
 * Same-store sales growth — are the SAME outlets growing? (admin Overview; owner-approved platform-wide 2026-12-05).
 * Shared by GET /v1/admin/dashboard/same-store-growth and the 'same-store-growth' export kind (screen and Excel can
 * never disagree). Plain functions over PrismaService (no Nest DI) so the export worker can run it.
 *
 * REUSE (never re-derived here): the report KPI (`pickReportKpi`, values read with `billingKpiValue`), data freshness
 * (`reportKpiAsOf`), the program / outlet-type / manager-downline filters (`outletPassesBillingFilters`,
 * `resolveBillingManagerScope`), the dropdown sources (`billingAvailableManagers`, `loadAvailablePrograms`, live-roster
 * outlet types), the KPI applies-to scope (`kpiOutletPredicate`) and — for an in-progress period — the billing card's
 * day-level reads and month-coverage rules (billing-comparison.ts: `loadDaySets`, `priorStatus`, `loadMtdByOutlet`).
 *
 * Periods: MOM = month vs the month before · QOQ = the calendar quarter containing `month` vs the quarter before
 * (sum of its months) · YOY = month vs the same month a year earlier. Months are aligned by POSITION (1st month of
 * the quarter vs 1st month of the previous quarter, …):
 *   - a position before the current IST month → FULL vs FULL (monthly sales records);
 *   - the current IST month → both sides read to the SAME day D from the day-by-day data (D = how far the current
 *     month's day data reaches, capped at today; the earlier month at min(D, its length)) — like-for-like;
 *   - a position after the current IST month (later months of an in-progress quarter) → left out on BOTH sides.
 *   If any month needed can't be read honestly (no upload for a full month, or no usable day data for the
 *   like-for-like read) → `comparable:false` + a plain reason, and NO numbers (never partial-vs-full).
 *
 * Universe = EVERY outlet in the tenant's outlet master, INCLUDING removed ones (deleted / deactivated / parked /
 * not interested), so an outlet taken out of the program shows as LOST instead of silently vanishing from last
 * period's total. A removed outlet with no current assignment is attributed (manager filter / breakdown) to its most
 * recent assignment. Nothing is dropped silently: sales rows for codes NOT in the outlet master, outlets outside the
 * KPI's applies-to scope, and net-negative (returns) periods are counted in `notCounted`.
 *
 * Numbers: per outlet × period value = Σ over the period's months; same store = > 0 in BOTH periods, new = > 0 in
 * current only, lost = > 0 in previous only. All sums are done in FIXED 4-DECIMAL INTEGER arithmetic (value × 10⁴,
 * rounded per outlet-month cell), so totals and the bridge add up exactly; output numbers are converted back once.
 *
 * Queries: ≤ 8 in parallel (KPIs, outlet master + assignments, sales users, levels, programs, the period's sales
 * records in ONE `month IN (…)` read, last applied import, day sets) + ≤ 2 day reads (current period in progress)
 * + a 1-row probe only when no loaded record carries the KPI. None per outlet.
 */
import { BadRequestException } from '@nestjs/common';
import type { PrismaService } from '../../prisma/prisma.service';
import { istDateKey, istMonthKey } from '../../common/ist-date';
import { kpiOutletPredicate } from '../../sales/outlet-kpi-scope.helper';
import { HIERARCHY_MAX_HOPS } from '../../sales/sales-hierarchy-access.helper';
import { loadLastApplied } from '../../sales-import/apply/last-applied';
import { historyCutoffMonth, historyRetentionMonths } from '../../sales-import/retention-window';
import { monthLabel } from '../../sales-import/months/month-state';
import { isLiveOutletRow, loadAvailablePrograms, normalizeFilterParam } from './dashboard-program-filter';
import { parseDashboardMonth } from './dashboard-month';
import {
  billingAvailableManagers,
  billingKpiValue,
  outletPassesBillingFilters,
  pickReportKpi,
  reportKpiAsOf,
  resolveBillingManagerScope,
} from './billing-progress';
import {
  coveredTo,
  DAY_DATA_START_MONTH,
  deltaPct,
  loadDaySets,
  loadMtdByOutlet,
  missingMonthReason,
  type MonthContext,
  monthReasonClause,
  priorStatus,
  shiftMonth,
} from './billing-comparison';

// ─── Constants ──────────────────────────────────────────────────────────────────────────────────

export const SAME_STORE_COMPARES = ['MOM', 'QOQ', 'YOY'] as const;
export type SameStoreCompare = (typeof SAME_STORE_COMPARES)[number];

/** A same store is FLAT when its change is within ±this % of its previous value (inclusive). */
export const FLAT_BAND_PCT = 2;

/** Fixed-point scale: values are summed as integers of 1/10 000 of the KPI unit (4 decimals). */
export const VALUE_SCALE = 10_000;

const SHORT_MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

// ─── Filters ────────────────────────────────────────────────────────────────────────────────────

export interface SameStoreFilters {
  compare: SameStoreCompare;
  /** YYYY-MM; null = the current IST month (from `all` / absent — resolved against `now` at read time). */
  month: string | null;
  program: string | null;
  outletType: string | null;
  managerId: string | null;
}

/**
 * Validate + normalise the query (or stored export params). `month` follows the dashboard month picker
 * (parseDashboardMonth: YYYY-MM | all | absent; malformed / future → 400); `all` / absent → the current IST month.
 * program / outletType / managerId: the billing card's rules (normalizeFilterParam: trimmed, '' → none, repeated /
 * over-long → 400). `compare`: MOM | QOQ | YOY, case-insensitive, default MOM.
 */
export function parseSameStoreFilters(raw: unknown, now: Date = new Date()): SameStoreFilters {
  const q = (raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}) as Record<string, unknown>;
  // Absent / blank → null like `all` (resolved against the read time, so a queued export uses its request time).
  const blank = q.month === undefined || q.month === null || (typeof q.month === 'string' && q.month.trim() === '');
  const dm = blank ? ({ kind: 'all' } as const) : parseDashboardMonth(q.month, { now });
  const c = normalizeFilterParam(q.compare, 'compare');
  const compare = (c ?? 'MOM').toUpperCase();
  if (!(SAME_STORE_COMPARES as readonly string[]).includes(compare)) {
    throw new BadRequestException(`\`compare\` must be one of ${SAME_STORE_COMPARES.join(', ')}.`);
  }
  return {
    compare: compare as SameStoreCompare,
    month: dm.kind === 'month' ? dm.month : null,
    program: normalizeFilterParam(q.program, 'program'),
    outletType: normalizeFilterParam(q.outletType, 'outletType'),
    managerId: normalizeFilterParam(q.managerId, 'managerId'),
  };
}

// ─── Period maths ───────────────────────────────────────────────────────────────────────────────

/** The calendar quarter (Jan–Mar, Apr–Jun, Jul–Sep, Oct–Dec) containing `month`, as its 3 month keys. */
export function quarterMonths(month: string): string[] {
  const [y, m] = month.split('-').map(Number);
  const first = Math.floor((m - 1) / 3) * 3 + 1;
  return [0, 1, 2].map((i) => `${y}-${String(first + i).padStart(2, '0')}`);
}

/** Current + previous period months (same length, aligned by position). */
export function comparePeriods(compare: SameStoreCompare, month: string): { current: string[]; previous: string[] } {
  if (compare === 'QOQ') {
    const current = quarterMonths(month);
    return { current, previous: current.map((m) => shiftMonth(m, -3)) };
  }
  return { current: [month], previous: [shiftMonth(month, compare === 'YOY' ? -12 : -1)] };
}

/** "December 2026" (MOM / YOY) or "Q4 2026 (Oct–Dec)" (QOQ). */
export function periodLabel(compare: SameStoreCompare, months: readonly string[]): string {
  if (compare !== 'QOQ') return monthLabel(months[0]);
  const [y, m] = months[0].split('-').map(Number);
  const last = Number(months[months.length - 1].split('-')[1]);
  return `Q${Math.floor((m - 1) / 3) + 1} ${y} (${SHORT_MONTHS[m - 1]}–${SHORT_MONTHS[last - 1]})`;
}

/** FULL = past month (full vs full) · TO_DAY = the current IST month (like-for-like to day D) · NOT_YET = after it. */
export type PositionMode = 'FULL' | 'TO_DAY' | 'NOT_YET';

export interface PeriodPosition {
  current: string;
  previous: string;
  mode: PositionMode;
}

export function planPositions(compare: SameStoreCompare, month: string, currentMonth: string): PeriodPosition[] {
  const { current, previous } = comparePeriods(compare, month);
  return current.map((c, i) => ({
    current: c,
    previous: previous[i],
    mode: c < currentMonth ? 'FULL' : c === currentMonth ? 'TO_DAY' : 'NOT_YET',
  }));
}

// ─── Fixed-point values ─────────────────────────────────────────────────────────────────────────

/** A KPI value → integer 1/10 000ths (half away from zero). */
export function toScaled(v: number): number {
  if (!Number.isFinite(v) || v === 0) return 0;
  const s = Math.sign(v) * Math.round(Math.abs(v) * VALUE_SCALE);
  return Object.is(s, -0) ? 0 : s;
}

export function fromScaled(n: number): number {
  if (!Number.isSafeInteger(n)) throw new Error('Same-store growth: a total is too large to add up exactly.');
  const v = n / VALUE_SCALE;
  return Object.is(v, -0) ? 0 : v;
}

export type SameStoreStatus = 'GROWING' | 'FLAT' | 'DECLINING' | 'NEW' | 'LOST';

/** Where one outlet lands, from its (scaled) previous / current values. null = billed in neither period. */
export function classifySameStore(prev: number, cur: number): SameStoreStatus | null {
  if (prev > 0 && cur > 0) {
    // |cur − prev| ≤ 2% of prev, in exact integer maths (no float edge at exactly 2%).
    if (Math.abs(cur - prev) * 100 <= FLAT_BAND_PCT * prev) return 'FLAT';
    return cur > prev ? 'GROWING' : 'DECLINING';
  }
  if (cur > 0) return 'NEW';
  if (prev > 0) return 'LOST';
  return null;
}

export const STATUS_LABEL: Record<SameStoreStatus, string> = {
  GROWING: 'Same store – growing',
  FLAT: 'Same store – flat',
  DECLINING: 'Same store – declining',
  NEW: 'New',
  LOST: 'Lost',
};

// ─── Shapes ─────────────────────────────────────────────────────────────────────────────────────

export interface SameStorePeriod {
  label: string;
  /** Every month of the period. */
  months: string[];
  /** The months actually read (a later, not-yet-started month of an in-progress quarter is left out on both sides). */
  monthsCompared: string[];
  /** The month read only up to a day (like-for-like); null = every compared month is read in full. */
  partial: { month: string; toDay: number } | null;
}

export interface SameStoreBreakdownRow {
  key: string;
  label: string;
  sameStoreOutlets: number;
  previous: number;
  current: number;
  change: number;
  growthPct: number | null;
  newOutlets: number;
  lostOutlets: number;
}

export interface SameStoreOutletRow {
  outletCode: string;
  outletName: string;
  outletType: string | null;
  program: string | null;
  /** The live sales chain of the outlet's (first) rep, top-down down to the rep ("Zonal › Area › SO › ISR"); '' when unassigned. */
  managerChain: string;
  /** False = removed from the program (deleted / deactivated / parked / not interested). */
  live: boolean;
  previous: number;
  current: number;
  change: number;
  /** null for a NEW outlet (no base). */
  changePct: number | null;
  status: SameStoreStatus;
}

export type SameStoreReasonCode = 'NO_KPI' | 'NO_SALES_DATA' | 'MONTH_NOT_UPLOADED' | 'DAY_DATA_UNAVAILABLE';

export interface SameStoreGrowthData {
  compare: SameStoreCompare;
  month: string;
  hasData: boolean;
  comparable: boolean;
  reasonCode: SameStoreReasonCode | null;
  /** Plain-words reason when there is nothing to show / it can't be compared (shown verbatim on screen + Excel). */
  reason: string | null;
  /** True when the current period contains the current IST month (compared like-for-like). */
  inProgress: boolean;
  periods: { current: SameStorePeriod; previous: SameStorePeriod };
  asOf: string | null;
  kpi: { code: string; label: string; unit: string } | null;
  totals: { previous: number; current: number } | null;
  sameStore: { outlets: number; previous: number; current: number; change: number; growthPct: number | null } | null;
  new: { outlets: number; value: number } | null;
  lost: { outlets: number; value: number } | null;
  bridge: Array<{ key: 'PREVIOUS_TOTAL' | 'LOST' | 'SAME_STORE_CHANGE' | 'NEW' | 'CURRENT_TOTAL'; label: string; value: number }>;
  distribution: { growing: number; flat: number; declining: number; flatBandPct: number } | null;
  breakdown: { outletType: SameStoreBreakdownRow[]; program: SameStoreBreakdownRow[]; manager: SameStoreBreakdownRow[] };
  notCounted: {
    /** Sales rows whose outlet code is not in the outlet master (tenant-wide — they can't match any filter). */
    notInOutletMaster: { outlets: number; previous: number; current: number };
    /** Outlets in the filters outside the KPI's applies-to scope (not counted for this KPI by design). */
    outsideKpiScope: { outlets: number; previous: number; current: number };
    /** Outlets in the filters with a NET NEGATIVE period (returns > sales) — those period values are left out. */
    netNegative: { outlets: number; previous: number; current: number };
  } | null;
  definitions: Record<string, string>;
  managerName: string | null;
  availablePrograms: string[];
  availableOutletTypes: string[];
  availableManagers: Array<{ id: string; name: string; levelCode: string; levelName: string }>;
  /** Internal: one row per counted outlet (same / new / lost) — the Excel. Stripped from the JSON summary. */
  rows: SameStoreOutletRow[];
}

export function sameStoreDefinitions(compare: SameStoreCompare, kpiLabel: string | null): Record<string, string> {
  const kpi = kpiLabel ?? 'the report KPI';
  return {
    period:
      compare === 'QOQ'
        ? 'The calendar quarter (Jan–Mar, Apr–Jun, Jul–Sep, Oct–Dec) containing the picked month, compared with the quarter before it. Each quarter is the sum of its months.'
        : compare === 'YOY'
          ? 'The picked month compared with the same month one year earlier.'
          : 'The picked month compared with the month before it.',
    inProgress:
      'If the current period is still running, both periods are read only up to the same day of the month using day-by-day sales (like-for-like). If that day-by-day data does not exist for the earlier period, no comparison is shown.',
    value: `An outlet's value is its ${kpi} added up over the period's months, as uploaded.`,
    sameStore: 'An outlet that billed (value above 0) in BOTH periods.',
    new: 'An outlet that billed in the current period but not in the previous one.',
    lost: 'An outlet that billed in the previous period but not in the current one — including outlets since removed from the program.',
    flat: `A same store whose change is within ±${FLAT_BAND_PCT}% of its previous value. Growing = more than ${FLAT_BAND_PCT}% up; declining = more than ${FLAT_BAND_PCT}% down.`,
    growthPct: 'Same-store growth % = (same stores now − same stores before) ÷ same stores before × 100, to 1 decimal.',
    totals: 'Totals add up the outlets that billed (value above 0) in that period. A period where an outlet’s returns exceeded its sales is left out and shown separately.',
    bridge: 'Previous total − lost outlets + change at same stores + new outlets = current total (exact).',
    universe:
      'Every outlet in the outlet master, including outlets since removed (deleted, deactivated, parked, not interested). Sales for codes not in the outlet master, and outlets outside the KPI’s scope, are not counted and are shown separately.',
    arithmetic: `Values are added in fixed 4-decimal arithmetic (exact to 1/${VALUE_SCALE} of the unit), so every total and the bridge add up exactly.`,
  };
}

/** JSON response (drops the internal per-outlet rows). */
export function summarizeSameStoreGrowth(d: SameStoreGrowthData): Omit<SameStoreGrowthData, 'rows'> {
  const { rows: _rows, ...rest } = d;
  return rest;
}

// ─── Loader ─────────────────────────────────────────────────────────────────────────────────────

export interface SameStoreGrowthOptions {
  /** Override of DAY_DATA_START_MONTH (tests). */
  dayDataStartMonth?: string;
  /** Override of the retention window length (default: the sales-import setting). */
  retentionMonths?: number;
}

interface Acc {
  label: string;
  sameStoreOutlets: number;
  prev: number;
  cur: number;
  newOutlets: number;
  lostOutlets: number;
}

function addTo(map: Map<string, Acc>, key: string, label: string, status: SameStoreStatus, prev: number, cur: number): void {
  let a = map.get(key);
  if (!a) {
    a = { label, sameStoreOutlets: 0, prev: 0, cur: 0, newOutlets: 0, lostOutlets: 0 };
    map.set(key, a);
  }
  if (status === 'NEW') a.newOutlets++;
  else if (status === 'LOST') a.lostOutlets++;
  else {
    a.sameStoreOutlets++;
    a.prev += prev;
    a.cur += cur;
  }
}

function breakdownRows(map: Map<string, Acc>): SameStoreBreakdownRow[] {
  return [...map.entries()]
    .map(([key, a]) => ({
      key,
      label: a.label,
      sameStoreOutlets: a.sameStoreOutlets,
      previous: fromScaled(a.prev),
      current: fromScaled(a.cur),
      change: fromScaled(a.cur - a.prev),
      growthPct: deltaPct(a.cur, a.prev),
      newOutlets: a.newOutlets,
      lostOutlets: a.lostOutlets,
      _sort: a.prev,
    }))
    .sort((x, y) => (x.key === '') !== (y.key === '') ? (x.key === '' ? 1 : -1) : y._sort - x._sort || x.label.localeCompare(y.label))
    .map(({ _sort, ...r }) => r);
}

function hasKey(values: unknown, code: string): boolean {
  return !!values && typeof values === 'object' && !Array.isArray(values) && Object.prototype.hasOwnProperty.call(values, code);
}

export async function loadSameStoreGrowth(
  prisma: PrismaService,
  clientId: string,
  f: SameStoreFilters,
  now: Date,
  opts: SameStoreGrowthOptions = {},
): Promise<SameStoreGrowthData> {
  const currentMonth = istMonthKey(now);
  const month = f.month ?? currentMonth;
  const positions = planPositions(f.compare, month, currentMonth);
  const inProgress = positions.some((p) => p.mode === 'TO_DAY');
  const compared = positions.filter((p) => p.mode !== 'NOT_YET');
  const fullMonths = positions.filter((p) => p.mode === 'FULL').flatMap((p) => [p.current, p.previous]);
  // Freshness = the latest compared month of the current period (the billing card's rule for that month).
  const asOfMonth = compared.length ? compared[compared.length - 1].current : month;
  const recordMonths = [...new Set([...fullMonths, asOfMonth])].sort();

  const retentionMonths = opts.retentionMonths ?? historyRetentionMonths();
  const ctx: MonthContext = {
    currentMonth,
    cutoff: historyCutoffMonth(currentMonth, retentionMonths),
    startMonth: opts.dayDataStartMonth ?? DAY_DATA_START_MONTH,
    retentionMonths,
  };

  const [kpiRows, outlets, salesUsers, levels, availablePrograms, records, lastApplied, daySets] = await Promise.all([
    prisma.kpiDef.findMany({
      where: { clientId, enabled: true },
      orderBy: [{ order: 'asc' }, { code: 'asc' }],
      select: {
        code: true, label: true, unit: true, isPrimary: true,
        outletType: true, outletTypes: true, programs: true, subPrograms: true,
      },
    }),
    // The WHOLE outlet master (removed outlets included — they are the "lost" ones) with every assignment.
    prisma.outlet.findMany({
      where: { clientId },
      select: {
        outletCode: true,
        name: true,
        programName: true,
        programCategory: true,
        deletedAt: true,
        deactivatedAt: true,
        kycIntent: true,
        outletType: { select: { code: true } },
        salesAssignments: {
          orderBy: { assignedAt: 'desc' },
          select: { salesUserId: true, unassignedAt: true },
        },
      },
    }),
    // Soft-deleted users INCLUDED (the billing card's G3 rule: walks pass THROUGH a resigned manager).
    prisma.salesUser.findMany({
      where: { clientId },
      select: {
        id: true,
        reportingToId: true,
        isActive: true,
        deletedAt: true,
        employeeCode: true,
        user: { select: { name: true } },
        hierarchyLevel: { select: { code: true, name: true, level: true } },
      },
    }),
    prisma.salesHierarchyLevel.findMany({ where: { clientId }, select: { level: true } }),
    loadAvailablePrograms(prisma, clientId),
    // ONE read for every month needed (≤ 6 + the freshness month).
    prisma.outletSalesRecord.findMany({
      where: { clientId, month: { in: recordMonths } },
      select: { outletCode: true, month: true, kpiValues: true, updatedAt: true },
    }),
    loadLastApplied(prisma, clientId, asOfMonth),
    inProgress ? loadDaySets(prisma, clientId, ctx.cutoff) : Promise.resolve(null),
  ]);

  // ── dropdowns + manager scope (billing card semantics) ──
  const availableManagers = billingAvailableManagers(salesUsers, levels);
  const { downline, managerName } = resolveBillingManagerScope(salesUsers, f.managerId);
  const availableOutletTypes = [
    ...new Set(
      outlets
        .filter((o) => isLiveOutletRow(o))
        .map((o) => o.outletType?.code)
        .filter((c): c is string => !!c && c.trim().length > 0),
    ),
  ].sort((a, b) => a.localeCompare(b));

  const kpiDef = pickReportKpi(kpiRows ?? []);
  const kpi = kpiDef ? { code: kpiDef.code, label: kpiDef.label, unit: kpiDef.unit ?? '' } : null;
  const curMonths = positions.map((p) => p.current);
  const prevMonths = positions.map((p) => p.previous);
  const period = (months: string[], comparedMonths: string[], partial: SameStorePeriod['partial']): SameStorePeriod => ({
    label: periodLabel(f.compare, months),
    months,
    monthsCompared: comparedMonths,
    partial,
  });
  const base: SameStoreGrowthData = {
    compare: f.compare,
    month,
    hasData: false,
    comparable: false,
    reasonCode: null,
    reason: null,
    inProgress,
    periods: {
      current: period(curMonths, compared.map((p) => p.current), null),
      previous: period(prevMonths, compared.map((p) => p.previous), null),
    },
    asOf: null,
    kpi,
    totals: null,
    sameStore: null,
    new: null,
    lost: null,
    bridge: [],
    distribution: null,
    breakdown: { outletType: [], program: [], manager: [] },
    notCounted: null,
    definitions: sameStoreDefinitions(f.compare, kpi?.label ?? null),
    managerName,
    availablePrograms,
    availableOutletTypes,
    availableManagers,
    rows: [],
  };
  const notComparable = (reasonCode: SameStoreReasonCode, reason: string): SameStoreGrowthData => ({ ...base, reasonCode, reason });

  if (!kpiDef || !kpi) {
    return notComparable('NO_KPI', 'No enabled KPI — there is nothing to measure sales growth with.');
  }
  const code = kpiDef.code;

  // ── monthly records → per month, per outlet code (scaled) ──
  const byMonth = new Map<string, Map<string, number>>();
  const monthsWithKey = new Set<string>();
  for (const r of records ?? []) {
    if (hasKey(r.kpiValues, code)) monthsWithKey.add(r.month);
    let m = byMonth.get(r.month);
    if (!m) byMonth.set(r.month, (m = new Map()));
    m.set(r.outletCode, (m.get(r.outletCode) ?? 0) + toScaled(billingKpiValue(r.kpiValues, code)));
  }

  // ── has this tenant EVER had sales for the KPI? (a 1-row probe only when the loaded months have none) ──
  let hasData = monthsWithKey.size > 0;
  if (!hasData) {
    const probe = await prisma.$queryRaw<Array<{ any: boolean }>>`
      SELECT EXISTS (SELECT 1 FROM "outlet_sales_records" r
                     WHERE r."clientId" = ${clientId} AND jsonb_exists(r."kpiValues", ${code})) AS "any"`;
    hasData = !!probe?.[0]?.any;
  }
  base.hasData = hasData;
  if (!hasData) {
    return notComparable('NO_SALES_DATA', `No ${kpi.label} sales have been uploaded for this program, so sales growth can’t be shown.`);
  }
  base.asOf = reportKpiAsOf(code, lastApplied, (records ?? []).filter((r) => r.month === asOfMonth), now);

  // ── full months: every one must have an upload carrying the KPI (else partial-vs-full) ──
  for (const p of positions) {
    if (p.mode !== 'FULL') continue;
    for (const m of [p.previous, p.current]) {
      if (!monthsWithKey.has(m)) {
        return notComparable(
          'MONTH_NOT_UPLOADED',
          `No ${kpi.label} sales have been uploaded for ${monthLabel(m)}, so ${base.periods.current.label} can’t be compared with ${base.periods.previous.label}.`,
        );
      }
    }
  }

  // ── the in-progress month: like-for-like to the same day from the day-by-day data ──
  const toDay = positions.find((p) => p.mode === 'TO_DAY');
  let dayCur: Map<string, number> | null = null;
  let dayPrev: Map<string, number> | null = null;
  if (toDay) {
    const sets = daySets ?? new Map();
    const lead = `${base.periods.current.label} is still in progress, so it can only be compared like-for-like (both periods up to the same day of the month)`;
    const missing = missingMonthReason(sets, toDay.current, ctx);
    if (missing) {
      return notComparable('DAY_DATA_UNAVAILABLE', `${lead} — but ${monthReasonClause(missing, toDay.current, ctx, { kpiLabel: kpi.label })}.`);
    }
    let D = Math.min(coveredTo(sets.get(toDay.current)!, toDay.current), Number(istDateKey(now).slice(8, 10)));
    D = Math.max(1, D);
    const ps = priorStatus(sets, toDay.previous, D, ctx);
    if (!ps.available) {
      return notComparable(
        'DAY_DATA_UNAVAILABLE',
        `${lead} — but ${monthReasonClause(ps.reason!, toDay.previous, ctx, { coveredTo: ps.coveredTo, kpiLabel: kpi.label })}.`,
      );
    }
    const [rc, rp] = await Promise.all([
      loadMtdByOutlet(prisma, clientId, toDay.current, D, code),
      loadMtdByOutlet(prisma, clientId, toDay.previous, ps.day, code),
    ]);
    for (const [r, m] of [[rc, toDay.current], [rp, toDay.previous]] as const) {
      if (r.hasKey === false) {
        return notComparable('DAY_DATA_UNAVAILABLE', `${lead} — but ${monthReasonClause('KPI_NOT_IN_DAY_DATA', m, ctx, { kpiLabel: kpi.label })}.`);
      }
    }
    const scale = (src: Map<string, number>) => new Map([...src].map(([k, v]) => [k, toScaled(v)]));
    dayCur = scale(rc.byCode);
    dayPrev = scale(rp.byCode);
    base.periods.current.partial = { month: toDay.current, toDay: D };
    base.periods.previous.partial = { month: toDay.previous, toDay: ps.day };
  }

  /** Scaled value of an outlet code over one side of the compared positions. */
  const valueOf = (outletCode: string, side: 'current' | 'previous'): number => {
    let s = 0;
    for (const p of compared) {
      if (p.mode === 'TO_DAY') s += (side === 'current' ? dayCur : dayPrev)?.get(outletCode) ?? 0;
      else s += byMonth.get(p[side])?.get(outletCode) ?? 0;
    }
    return s;
  };

  // ── hierarchy helpers (memoised per sales user; cycle-safe, bounded) ──
  const userById = new Map(salesUsers.map((u) => [u.id, u]));
  const nameOf = (u: (typeof salesUsers)[number]) => u.user?.name || u.employeeCode;
  const chainCache = new Map<string, string>();
  const managerChain = (repId: string | undefined): string => {
    if (!repId) return '';
    const hit = chainCache.get(repId);
    if (hit !== undefined) return hit;
    const names: string[] = [];
    const seen = new Set<string>();
    let cur = userById.get(repId);
    while (cur && !seen.has(cur.id) && seen.size < HIERARCHY_MAX_HOPS) {
      seen.add(cur.id);
      if (cur.deletedAt == null) names.push(nameOf(cur));
      cur = cur.reportingToId ? userById.get(cur.reportingToId) : undefined;
    }
    const s = names.reverse().join(' › ');
    chainCache.set(repId, s);
    return s;
  };

  // Manager breakdown groups: the TOP-LEVEL managers of the dropdown list (no manager-list ancestor); under a manager
  // filter, the dropdown-list managers directly below the selected one (or the selected manager itself when none).
  const listed = new Map(availableManagers.map((m) => [m.id, m]));
  const parentListed = (id: string): string | null => {
    const seen = new Set<string>([id]);
    let cur = userById.get(id)?.reportingToId ?? null;
    while (cur && !seen.has(cur) && seen.size <= HIERARCHY_MAX_HOPS) {
      if (listed.has(cur)) return cur;
      seen.add(cur);
      cur = userById.get(cur)?.reportingToId ?? null;
    }
    return null;
  };
  let groupIds: string[] = [];
  if (!f.managerId) groupIds = availableManagers.filter((m) => parentListed(m.id) === null).map((m) => m.id);
  else if (downline && downline.size > 0) {
    groupIds = availableManagers.filter((m) => m.id !== f.managerId && parentListed(m.id) === f.managerId).map((m) => m.id);
    if (groupIds.length === 0) groupIds = [f.managerId];
  }
  const groupSet = new Set(groupIds);
  const groupLabel = (id: string) => {
    const m = listed.get(id);
    if (m) return `${m.name} (${m.levelName})`;
    const u = userById.get(id);
    return u ? nameOf(u) : id;
  };
  const groupCache = new Map<string, string[]>();
  const groupsOfRep = (repId: string): string[] => {
    const hit = groupCache.get(repId);
    if (hit) return hit;
    const out: string[] = [];
    const seen = new Set<string>();
    let cur: string | null = repId;
    while (cur && !seen.has(cur) && seen.size < HIERARCHY_MAX_HOPS) {
      seen.add(cur);
      if (groupSet.has(cur)) out.push(cur);
      cur = userById.get(cur)?.reportingToId ?? null;
    }
    groupCache.set(repId, out);
    return out;
  };

  // ── per outlet ──
  const appliesTo = kpiOutletPredicate(kpiDef);
  const rosterCodes = new Set<string>();
  const rows: SameStoreOutletRow[] = [];
  const byType = new Map<string, Acc>();
  const byProgram = new Map<string, Acc>();
  const byManager = new Map<string, Acc>();
  let samePrev = 0, sameCur = 0, sameN = 0, newN = 0, newV = 0, lostN = 0, lostV = 0;
  let growing = 0, flat = 0, declining = 0;
  const outsideScope = { outlets: 0, previous: 0, current: 0 };
  const netNeg = { outlets: 0, previous: 0, current: 0 };

  for (const o of outlets) {
    rosterCodes.add(o.outletCode);
    const type = o.outletType?.code ?? null;
    const live = isLiveOutletRow(o);
    const currentReps = o.salesAssignments.filter((a) => a.unassignedAt == null).map((a) => a.salesUserId);
    // A removed outlet usually lost its assignment when it was removed → its most recent assignment.
    const reps = currentReps.length > 0 || live ? currentReps : o.salesAssignments.slice(0, 1).map((a) => a.salesUserId);
    if (!outletPassesBillingFilters({ programName: o.programName ?? null, outletType: type, repIds: reps }, f, downline)) continue;

    const prev = valueOf(o.outletCode, 'previous');
    const cur = valueOf(o.outletCode, 'current');
    if (prev === 0 && cur === 0) continue;

    if (appliesTo && !appliesTo({ outletType: type, program: o.programName ?? null, subProgram: o.programCategory ?? null })) {
      outsideScope.outlets++;
      outsideScope.previous += Math.max(0, prev);
      outsideScope.current += Math.max(0, cur);
      continue;
    }
    if (prev < 0 || cur < 0) {
      netNeg.outlets++;
      netNeg.previous += Math.min(0, prev);
      netNeg.current += Math.min(0, cur);
    }
    const status = classifySameStore(prev, cur);
    if (!status) continue;
    const p = Math.max(0, prev);
    const c = Math.max(0, cur);
    if (status === 'NEW') {
      newN++;
      newV += c;
    } else if (status === 'LOST') {
      lostN++;
      lostV += p;
    } else {
      sameN++;
      samePrev += p;
      sameCur += c;
      if (status === 'GROWING') growing++;
      else if (status === 'FLAT') flat++;
      else declining++;
    }

    const program = o.programName?.trim() || null;
    addTo(byType, type ?? '', type ?? 'No outlet type', status, p, c);
    addTo(byProgram, program ?? '', program ?? 'No program', status, p, c);
    const groups = [...new Set(reps.flatMap(groupsOfRep))];
    if (groups.length === 0) addTo(byManager, '', 'Not under a listed manager', status, p, c);
    for (const g of groups) addTo(byManager, g, groupLabel(g), status, p, c);

    rows.push({
      outletCode: o.outletCode,
      outletName: o.name,
      outletType: type,
      program,
      managerChain: managerChain(reps[0]),
      live,
      previous: fromScaled(p),
      current: fromScaled(c),
      change: fromScaled(c - p),
      changePct: status === 'NEW' ? null : deltaPct(c, p),
      status,
    });
  }

  // Sales rows for codes not in the outlet master (tenant-wide; can't match any filter, never counted).
  const strayCodes = new Set<string>();
  for (const p of compared) {
    const maps = p.mode === 'TO_DAY' ? [dayCur, dayPrev] : [byMonth.get(p.current), byMonth.get(p.previous)];
    for (const m of maps) for (const k of m?.keys() ?? []) if (!rosterCodes.has(k)) strayCodes.add(k);
  }
  const stray = { outlets: 0, previous: 0, current: 0 };
  for (const k of strayCodes) {
    const sp = Math.max(0, valueOf(k, 'previous'));
    const sc = Math.max(0, valueOf(k, 'current'));
    if (sp === 0 && sc === 0) continue;
    stray.outlets++;
    stray.previous += sp;
    stray.current += sc;
  }

  const order: Record<SameStoreStatus, number> = { DECLINING: 0, FLAT: 1, GROWING: 2, NEW: 3, LOST: 4 };
  rows.sort((a, b) => order[a.status] - order[b.status] || a.change - b.change || a.outletCode.localeCompare(b.outletCode));

  const totalPrev = samePrev + lostV;
  const totalCur = sameCur + newV;
  const unscale = (x: { outlets: number; previous: number; current: number }) => ({
    outlets: x.outlets,
    previous: fromScaled(x.previous),
    current: fromScaled(x.current),
  });

  return {
    ...base,
    comparable: true,
    totals: { previous: fromScaled(totalPrev), current: fromScaled(totalCur) },
    sameStore: {
      outlets: sameN,
      previous: fromScaled(samePrev),
      current: fromScaled(sameCur),
      change: fromScaled(sameCur - samePrev),
      growthPct: deltaPct(sameCur, samePrev),
    },
    new: { outlets: newN, value: fromScaled(newV) },
    lost: { outlets: lostN, value: fromScaled(lostV) },
    bridge: [
      { key: 'PREVIOUS_TOTAL', label: `${base.periods.previous.label} total`, value: fromScaled(totalPrev) },
      { key: 'LOST', label: `Lost outlets (${lostN})`, value: fromScaled(-lostV) },
      { key: 'SAME_STORE_CHANGE', label: `Change at same stores (${sameN})`, value: fromScaled(sameCur - samePrev) },
      { key: 'NEW', label: `New outlets (${newN})`, value: fromScaled(newV) },
      { key: 'CURRENT_TOTAL', label: `${base.periods.current.label} total`, value: fromScaled(totalCur) },
    ],
    distribution: { growing, flat, declining, flatBandPct: FLAT_BAND_PCT },
    breakdown: { outletType: breakdownRows(byType), program: breakdownRows(byProgram), manager: breakdownRows(byManager) },
    notCounted: { notInOutletMaster: unscale(stray), outsideKpiScope: unscale(outsideScope), netNegative: unscale(netNeg) },
    rows,
  };
}
