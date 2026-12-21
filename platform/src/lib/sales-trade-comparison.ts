/**
 * sales-trade-comparison.ts — typed client for GET /api/sales/trade-comparison.
 *
 * Powers the Bajaj sales-dashboard "Trade comparison" card (SO-and-above). For the caller's
 * subtree (or a drilled-into `memberId`), scoped by `outletType` (RLP = SSS / BSC = WHOLESALER)
 * and an optional `program`, returns the primary-KPI monthly-sale + target-met roll-up for three
 * buckets: current month, last month, and the 3-month average.
 *
 * NOTE on last3Months: the backend surfaces rounded averages of achieved/withTarget there, but the
 * owner's spec renders ONLY the pct for that bucket — the card therefore ignores its achieved/
 * withTarget. They are typed nullable here to match that render contract.
 *
 * The browser calls same-origin `/api/sales/trade-comparison`, which the Next rewrite forwards to
 * the backend `/v1/...`. Returns null on any failure so the caller can show an honest error state.
 */

export interface TradeTargetMet {
  achieved: number | null;
  withTarget: number | null;
  pct: number | null;
  /** last3Months only: targeted outlets existed but no month had sales data → "No sales yet" (round-9 #6). */
  noData?: boolean;
}

export interface TradeComparisonBucket {
  /** current / lastMonth: the YYYY-MM covered (2026-12-16; optional for older payloads). */
  month?: string;
  /** last3Months only: the window [m-2, m-1, current] — it INCLUDES the current month. */
  months?: string[];
  /** last3Months only: the months actually averaged (with a target + sales; else the targeted months). */
  averagedMonths?: string[];
  /** last3Months only: the window's months that HAVE a target (audit 2026-12-16) — the per-month "left out" reason.
   *  Optional for older payloads. */
  targetedMonths?: string[];
  /** null = no sales data imported for the covered outlets ("No sales yet", round-7 #2). Exact (unrounded). */
  monthlySale: number | null;
  /** Sales at in-scope outlets WITHOUT a target for the KPI — never in monthlySale (shown apart). Optional
   *  for older API payloads. */
  monthlySaleUntargeted?: number;
  /** The ₹ TARGET summed over the same outlet set as monthlySale (the "Target" row). */
  monthlyTarget: number;
  targetMet: TradeTargetMet;
  /** Target on in-filter outlets that aren't KYC-approved + active — not counted, stated (2026-12-15; optional). */
  excludedTarget?: number;
  excludedOutlets?: number;
  excludedSales?: number;
  excludedSalesOutlets?: number;
  excludedReasons?: Record<string, number>;
}

/** One selectable KPI for the card's KPI dropdown (from the response's `kpis` list). */
export interface TradeComparisonKpi {
  code: string;
  label: string;
  unit: string;
}

export interface TradeComparisonResult {
  outletType: string | null;
  program: string | null;
  kpiCode: string | null;
  kpiName: string | null;
  /** The selected KPI's unit (drives value formatting — INR → compact ₹, else the unit suffix). */
  kpiUnit: string | null;
  /** The selected KPI's roll-up (2026-12-15; optional for older payloads) — OUTLET_COUNT notes read in outlets. */
  kpiRollup?: 'SUM' | 'OUTLET_COUNT';
  /** The selectable KPI set for this outlet type (shared + type-specific) — populates the dropdown. */
  kpis: TradeComparisonKpi[];
  member?: { id: string; name: string; roleLabel: string };
  buckets: {
    current: TradeComparisonBucket;
    lastMonth: TradeComparisonBucket;
    last3Months: TradeComparisonBucket;
  };
}

/** 'YYYY-MM' → 'Nov' (short month name); anything malformed → ''. */
export function shortMonth(key: string | undefined): string {
  const m = /^(\d{4})-(0[1-9]|1[0-2])$/.exec(key ?? '');
  if (!m) return '';
  // A fixed table, not toLocaleString — en-IN renders September as "Sept" and ICU data varies by runtime.
  return SHORT_MONTHS[Number(m[2]) - 1];
}
const SHORT_MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/**
 * The "3-mo avg" footnote (owner 2026-12-16): what the column is (a PER-MONTH AVERAGE, not a total), which months
 * the window spans (it includes this month), and — loudly — any month left out of the average, WITH ITS OWN REASON
 * (audit 2026-12-16): "no target", or — a month that has a target — "no sales against target yet" (the current
 * month, early on) / "no sales against target" (a past month). `targetedMonths` absent (older payload) → the reason can't be told apart → the old
 * combined wording.
 *
 * `noSales` (the column says "No sales yet": no month has sales against a target) → the figures are only the
 * targeted months' TARGET average, so the note never claims months were "counted" for sales next to "No sales yet";
 * it says which months' targets were averaged instead. Defaults to `monthlySale === null` for a trade bucket.
 * null when the payload predates the fields.
 */
export function threeMonthNote(b: {
  months?: string[];
  averagedMonths?: string[];
  targetedMonths?: string[];
  monthlySale?: number | null;
  noSales?: boolean;
  /** The bucket's "+X no target" sales (trade card) — non-zero ⇒ the no-sales note says it is averaged likewise. */
  monthlySaleUntargeted?: number;
  /** Whether the card actually SHOWS the "+X no target" line (overrides the non-zero default — rounding). */
  untargetedShown?: boolean;
}): string | null {
  if (!b.months || b.months.length === 0) return null;
  const span = `${shortMonth(b.months[0])}–${shortMonth(b.months[b.months.length - 1])}`;
  const base = `3-mo avg = average per month over ${span} (includes this month)`;
  const used = b.averagedMonths ?? [];
  if (used.length === 0 || used.length === b.months.length) return base;
  const leftOut = b.months.filter((m) => !used.includes(m));
  const noSales = b.noSales ?? b.monthlySale === null;
  if (noSales) {
    // Fallback: used = the targeted months; every left-out month simply had no target. The "+X no target" line is
    // averaged over the SAME months (backend `untargetedMonths` = averagedMonths) — said so when that line is shown.
    const untargetedShown = b.untargetedShown ?? (b.monthlySaleUntargeted ?? 0) !== 0;
    const untargetedClause = untargetedShown ? '; the "no target" sales are averaged over the same months' : '';
    return `${base} · no sales yet — target averaged over ${used.map(shortMonth).join(', ')} (${leftOut.map(shortMonth).join(', ')}: no target)${untargetedClause}`;
  }
  const targeted = b.targetedMonths;
  if (!targeted) {
    return `${base} · only ${used.map(shortMonth).join(', ')} counted — ${leftOut.map(shortMonth).join(', ')} had no target with sales`;
  }
  const current = b.months[b.months.length - 1];
  const reasons = leftOut.map((m) => {
    // A targeted month left out had no sales AGAINST its target (sales at untargeted outlets may still exist).
    const why = !targeted.includes(m) ? 'no target' : m === current ? 'no sales against target yet' : 'no sales against target';
    return `${shortMonth(m)}: ${why}`;
  });
  return `${base} · only ${used.map(shortMonth).join(', ')} counted (${reasons.join('; ')})`;
}

/**
 * Fetch the trade comparison for one outlet type (required — the toggle's RLP/BSC code), optionally
 * narrowed to a program, a KPI (`kpi` — a KpiDef code; omitted → the primary default) and/or drilled
 * into a direct report (`memberId`). Returns null on failure.
 */
export async function fetchTradeComparison(
  outletType: string,
  program?: string,
  memberId?: string,
  kpi?: string,
): Promise<TradeComparisonResult | null> {
  const qs = new URLSearchParams();
  qs.set('outletType', outletType);
  qs.set('program', program ?? '');
  if (memberId) qs.set('memberId', memberId);
  if (kpi) qs.set('kpi', kpi);
  try {
    const res = await fetch(`/api/sales/trade-comparison?${qs.toString()}`);
    const body = await res.json();
    if (!res.ok || !body?.success) return null;
    return body.data as TradeComparisonResult;
  } catch {
    return null;
  }
}
