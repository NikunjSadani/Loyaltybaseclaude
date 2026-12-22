'use client';

/**
 * OutletTrendComparisonCard — the Bajaj single-outlet "Trend Comparison" card on the sales
 * OUTLET DETAIL page. It REPLACES the historical Target-vs-Achievement GRAPH (OutletTrendCard)
 * for the Bajaj tenant only; non-Bajaj tenants keep the graph.
 *
 * It mirrors the dashboard's TradeComparisonCard visual style (BarChart3 header, 3-bucket grid,
 * the shared formatByUnit / pctColor helpers) but is scoped to THIS ONE outlet, so it drops the
 * team-only pieces: NO team-member filter, NO program filter, and the dashboard card's team
 * "% of outlets achieving" (Width of achievement) row becomes a single-outlet "% achievement" (achieved ÷ target)
 * row — a DIFFERENT number, hence the different label.
 *
 * Buckets — derived from the outlet's own per-month trend series (chronological) returned by
 * GET /api/sales/target-trend?outlet=:
 *   • Current      = the last month in the series
 *   • Last month   = the second-to-last month
 *   • 3-mo avg     = a PER-MONTH average over the last 3 months INCLUDING the current one (mean achieved /
 *                     mean target over the months with both; the % is that pair's floored %). Labelled
 *                     "3-mo avg" with a footnote naming the span + any month left out (owner 2026-12-16).
 *
 * Gating (identical to OutletTrendCard, so this card appears/disappears together with the
 * per-month Target Achievement card): it fetches the current IST month's outlet-targets once and
 * renders nothing until the outlet has a target/achieved for some KPI this month. The KPI selector
 * (the only filter kept) drives the trend fetch, same as the graph it replaces.
 */

import React, { useEffect, useMemo, useState } from 'react';
import { BarChart3 } from 'lucide-react';
import { Card, CardHeader, CardTitle, CardContent } from '@/components/ui/card';
import { Spinner } from '@/components/ui/spinner';
import { fetchTargetTrend, type TargetTrendResult, type TargetTrendPoint } from '@/lib/sales-trend';
import { istMonthKey } from '@/lib/ist-date';
import { getOutletTargets } from '@/lib/cached-reads';
import { displayPct, formatTargetPair } from '@/lib/target-display';
import { BreakableFigure, FIGURE_CELL_CLASS } from '@/components/ui/breakable-figure';
import { shortMonth, threeMonthNote } from '@/lib/sales-trade-comparison';

/* Minimal shapes of the outlet-targets response (same fields the detail page reads) — used ONLY
 * for the show/hide gate + the KPI dropdown options. */
interface OutletKpiCol { code: string; name: string; unit: string; isPrimary: boolean; order?: number; rollup?: 'SUM' | 'OUTLET_COUNT'; }
interface OutletKpiVal { target: number | null; achieved: number | null; pace: number | null }
interface OutletTargetsResponse {
  kpiColumns: OutletKpiCol[];
  rows: { outletCode: string; kpis: Record<string, OutletKpiVal> }[];
}

/** One bucket's single-outlet figures (null when the bucket has no month). */
export interface OutletTrendBucket { achieved: number | null; target: number | null; pct: number | null }

/** Colour the % like the dashboard card: ≥100 emerald, ≥80 amber, ≥60 orange, else red; null → gray. */
function pctColor(pct: number | null): string {
  if (pct === null) return 'text-gray-400';
  if (pct >= 100) return 'text-emerald-600';
  if (pct >= 80) return 'text-amber-600';
  if (pct >= 60) return 'text-orange-500';
  return 'text-red-500';
}


/** This month's own achieved/target as a whole-number percent (floored — never 100 while short, never below
 *  0: the shared lib/target-display rule, owner 2026-11-27); null when there is no target. */
function monthPct(p: TargetTrendPoint): number | null {
  return p.target > 0 && p.achieved !== null ? displayPct(p.achieved, p.target) : null;
}

/**
 * Derive the three comparison buckets from a chronological per-month trend series.
 * current = last month, lastMonth = second-to-last, last3Months = mean of the last ≤3 months
 * (mean achieved / mean target over the months with both; pct = that pair's floored %). Buckets with no month
 * are all-null (rendered as "—"). PURE — exported for unit testing.
 */
export function deriveOutletTrendBuckets(trend: TargetTrendPoint[]): {
  current: OutletTrendBucket; lastMonth: OutletTrendBucket; last3Months: OutletTrendBucket;
} {
  const n = trend.length;
  const EMPTY: OutletTrendBucket = { achieved: null, target: null, pct: null };
  const bucketOf = (p?: TargetTrendPoint): OutletTrendBucket =>
    p ? { achieved: p.achieved, target: p.target, pct: monthPct(p) } : EMPTY;

  const current = bucketOf(trend[n - 1]);
  const lastMonth = bucketOf(trend[n - 2]);

  const last3 = trend.slice(-3);
  let last3Months = EMPTY;
  if (last3.length > 0) {
    // Achievement AND target averaged over the SAME months — those with both a target and sales data
    // (round-6 #5), so the pair is comparable; none → null ("—" / "No sales yet"), never a stated 0.
    const both = last3.filter((p) => p.target > 0 && p.achieved !== null);
    const meanAchieved = both.length ? both.reduce((s, p) => s + (p.achieved ?? 0), 0) / both.length : null;
    // No month has both → the target falls back to the mean of the TARGETED months (same rule as the API
    // trade comparison, round-9 #5), so the card shows "No sales yet · target X" instead of a bare "—".
    const targeted = last3.filter((p) => p.target > 0);
    const meanTarget = both.length
      ? both.reduce((s, p) => s + p.target, 0) / both.length
      : targeted.length ? targeted.reduce((s, p) => s + p.target, 0) / targeted.length : null;
    // round-10 F1: the % is the SHOWN pair's own floored % (displayPct of the averaged achievement vs the averaged
    // target) — never a mean of monthly %s, which can contradict the figures beside it.
    const pairPct = meanAchieved !== null && meanTarget !== null && meanTarget > 0
      ? displayPct(meanAchieved, meanTarget) : null;
    last3Months = { achieved: meanAchieved, target: meanTarget, pct: pairPct };
  }
  return { current, lastMonth, last3Months };
}

export function OutletTrendComparisonCard({ outletCode }: { outletCode: string }) {
  // Show/hide gate + KPI options, from the current IST month's outlet-targets (same source + gate
  // as the graph card this replaces, so the two cards appear/disappear together).
  const [kpiCols, setKpiCols] = useState<OutletKpiCol[] | null>(null);
  const [hasAny, setHasAny] = useState(false);

  // KPI selection ('' = primary default) drives the trend fetch — the only filter this card keeps.
  const [kpi, setKpi] = useState('');

  // The selected KPI's per-month series for THIS outlet (backend forces SUM for a single outlet).
  const [trend, setTrend] = useState<TargetTrendResult | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(false);

  useEffect(() => {
    if (!outletCode) { setKpiCols(null); return; }
    let cancelled = false;
    // Shared + de-duplicated with the detail page's Target Achievement card (lib/cached-reads.ts).
    getOutletTargets<OutletTargetsResponse>(istMonthKey(new Date()))
      .then((body) => {
        if (cancelled) return;
        if (!body?.success) { setKpiCols(null); return; }
        const data = body.data as OutletTargetsResponse;
        const row = (data.rows ?? []).find((x) => x.outletCode === outletCode);
        setKpiCols(data.kpiColumns ?? []);
        setHasAny(!!row && Object.values(row.kpis ?? {}).some((k) => k.target != null || k.achieved != null));
      })
      .catch(() => { if (!cancelled) setKpiCols(null); });
    return () => { cancelled = true; };
  }, [outletCode]);

  useEffect(() => {
    if (!outletCode) { setTrend(null); return; }
    let cancelled = false;
    setLoading(true);
    setError(false);
    setTrend(null);
    fetchTargetTrend(kpi || undefined, undefined, outletCode)
      .then((r) => {
        if (cancelled) return;
        if (r) setTrend(r); else setError(true);
      })
      .catch(() => { if (!cancelled) setError(true); })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [outletCode, kpi]);

  const unit = trend?.unit ?? '';
  const buckets = useMemo(() => deriveOutletTrendBuckets(trend?.trend ?? []), [trend]);
  // The months each column covers + the "3-mo avg" footnote (same averaged-month rule as deriveOutletTrendBuckets).
  const monthInfo = useMemo(() => {
    const t = trend?.trend ?? [];
    const last3 = t.slice(-3);
    const both = last3.filter((p) => p.target > 0 && p.achieved !== null);
    const used = (both.length ? both : last3.filter((p) => p.target > 0)).map((p) => p.month);
    return {
      current: shortMonth(t[t.length - 1]?.month),
      lastMonth: shortMonth(t[t.length - 2]?.month),
      last3Months: last3.length ? `${shortMonth(last3[0].month)}–${shortMonth(last3[last3.length - 1].month)}` : '',
      note: threeMonthNote({
        months: last3.map((p) => p.month),
        averagedMonths: used,
        // Per-month "left out" reason (audit 2026-12-16) + the no-sales fallback (never "counted" next to "No sales yet").
        targetedMonths: last3.filter((p) => p.target > 0).map((p) => p.month),
        noSales: both.length === 0,
      }),
    };
  }, [trend]);

  const columns = useMemo(
    () => [
      { key: 'current' as const, label: 'Current' },
      { key: 'lastMonth' as const, label: 'Last month' },
      // Owner 2026-12-16: same per-month AVERAGE as the dashboard card → same "3-mo avg" label + footnote.
      { key: 'last3Months' as const, label: '3-mo avg' },
    ],
    [],
  );

  // Gate: nothing until this outlet has a target/achieved this month (matches OutletTrendCard).
  if (!kpiCols || !hasAny) return null;

  const hasTrend = !!trend && (trend.trend?.length ?? 0) > 0;

  return (
    <Card data-testid="outlet-trend-comparison-card">
      <CardHeader className="pb-2">
        <div className="flex items-center justify-between gap-2">
          <CardTitle className="flex items-center gap-2 text-sm">
            <BarChart3 className="h-4 w-4 text-[var(--brand-primary)]" /> Trend Comparison
          </CardTitle>
          {/* KPI selector — '' = the primary default (unchanged initial view). */}
          <div className="relative shrink-0">
            <select
              aria-label="KPI"
              value={kpi}
              onChange={(e) => setKpi(e.target.value)}
              className={`appearance-none text-[11px] font-semibold border rounded-full pl-2.5 pr-6 py-1 bg-white focus:outline-none transition-colors cursor-pointer ${kpi !== '' ? 'border-[var(--brand-primary)] text-[var(--brand-primary)]' : 'border-gray-200 text-gray-600 focus:border-[var(--brand-primary)]'}`}
            >
              <option value="">Primary KPI</option>
              {kpiCols.map((c) => <option key={c.code} value={c.code}>{c.name}</option>)}
            </select>
            <svg className={`pointer-events-none absolute right-2 top-1/2 -translate-y-1/2 h-2.5 w-2.5 ${kpi !== '' ? 'text-[var(--brand-primary)]' : 'text-gray-400'}`} viewBox="0 0 10 6" fill="none" xmlns="http://www.w3.org/2000/svg">
              <path d="M1 1l4 4 4-4" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
          </div>
        </div>
      </CardHeader>

      <CardContent className="pt-0">
        {loading ? (
          <div className="flex items-center justify-center py-6"><Spinner size="md" /></div>
        ) : error ? (
          <p className="text-xs text-red-500 py-3 text-center">Couldn&apos;t load the trend. Pull to refresh.</p>
        ) : !hasTrend ? (
          <p className="text-xs text-gray-400 py-3 text-center">No target history yet for this outlet.</p>
        ) : (
          <div className="space-y-2">
            {/* Column header */}
            <div className="grid grid-cols-4 gap-1 items-end">
              <div />
              {columns.map((c) => (
                <div key={c.key} className="text-[10px] font-semibold text-gray-500 text-center leading-tight" data-testid={`otc-col-${c.key}`}>
                  {c.label}
                  {monthInfo[c.key] && <span className="block text-[9px] font-normal text-gray-400">{monthInfo[c.key]}</span>}
                </div>
              ))}
            </div>

            {/* Row: Achievement — this outlet's achieved value, formatted by the KPI's unit. */}
            <div className="grid grid-cols-4 gap-1 items-center py-1.5 border-t border-gray-50">
              <div className="text-[11px] font-medium text-gray-600">Achievement</div>
              {columns.map((c) => {
                const v = buckets[c.key].achieved;
                // Standard target display (round-5 #6): achievement ↓ / target ↑ as a PAIR (exact once met).
                return (
                  // Exact figures that wrap at digit groups at 375 px instead of overflowing (round-10 F2).
                  <div key={c.key} className={FIGURE_CELL_CLASS}>
                    {/* Target present but no data → "No sales yet" (round-7 #6); no bucket at all → "—". */}
                    {v === null
                      ? ((buckets[c.key].target ?? 0) > 0
                        ? <span className="text-xs font-semibold text-gray-400" data-testid={`otc-no-sales-${c.key}`}>No sales yet</span>
                        : '—')
                      : <BreakableFigure text={formatTargetPair(v, buckets[c.key].target, unit).achieved} />}
                  </div>
                );
              })}
            </div>

            {/* Row: Target — this outlet's target for the same bucket. */}
            <div className="grid grid-cols-4 gap-1 items-center py-1.5 border-t border-gray-50">
              <div className="text-[11px] font-medium text-gray-600">Target</div>
              {columns.map((c) => {
                const v = buckets[c.key].target;
                return (
                  <div key={c.key} className={FIGURE_CELL_CLASS}>
                    <BreakableFigure text={formatTargetPair(buckets[c.key].achieved, v, unit).target} />
                  </div>
                );
              })}
            </div>

            {/* Row: % achievement — the outlet's own achieved/target percent, colour-coded. Replaces
                the dashboard card's team "% of outlets achieving" row (meaningless for one outlet). */}
            <div className="grid grid-cols-4 gap-1 items-center py-1.5 border-t border-gray-50">
              <div className="text-[11px] font-medium text-gray-600">% achievement</div>
              {columns.map((c) => {
                const p = buckets[c.key].pct;
                return (
                  <div key={c.key} className="text-center">
                    <span className={`text-sm font-bold leading-tight ${pctColor(p)}`}>
                      {p === null ? '—' : `${p}%`}
                    </span>
                  </div>
                );
              })}
            </div>
            {monthInfo.note && <p className="text-[10px] text-gray-400 leading-tight" data-testid="otc-3mo-note">{monthInfo.note}</p>}
          </div>
        )}
      </CardContent>
    </Card>
  );
}
