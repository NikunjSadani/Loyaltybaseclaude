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
