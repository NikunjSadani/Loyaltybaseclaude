'use client';

/**
 * TradeComparisonCard — Bajaj sales-dashboard "Trade comparison" card (SO-and-above only;
 * the page gates rendering on hasTeamView(role)). Shows the primary KPI's Monthly sale (₹) and
 * Target met across three buckets — Current | Last month | 3-mo avg (per-month average, incl. this month) — for the selected
 * outlet type (the RLP/BSC toggle), with a Program filter and a team-member drill-down.
 *
 * Data sources:
 *   • GET /api/sales/trade-comparison — the three buckets (re-fetched on outletType/program/member).
 *   • GET /api/sales/team-view — reused ONCE for the filter OPTION lists (programs + the caller's
 *     direct reports), auth-scoped by the backend to the caller's subtree.
 *
 * last3Months renders ONLY the pct for "Target met" (per the owner's spec); current & lastMonth
 * additionally show the achieved/withTarget ratio.
 */

import React, { useEffect, useMemo, useState } from 'react';
import { BarChart3 } from 'lucide-react';
import { Card, CardHeader, CardTitle, CardContent } from '@/components/ui/card';
import { Spinner } from '@/components/ui/spinner';
import { fetchTradeComparison, shortMonth, threeMonthNote, type TradeComparisonResult, type TradeComparisonBucket, type TradeComparisonKpi } from '@/lib/sales-trade-comparison';
import { fetchTeamView } from '@/lib/sales-team';
import { swr, peekCached, DASHBOARD_REUSE_MS, DASH_PREFIX } from '@/lib/session-cache';
import { fmtAchievedWithUnit, formatTargetPair, hasDisplayedAmount } from '@/lib/target-display';
import { excludedNote, excludedFromMoney, SALES_TARGET_POPULATION, SALES_TARGET_POPULATION_TREND_NOTE } from '@/lib/sales-team';
import { BreakableFigure, FIGURE_CELL_CLASS } from '@/components/ui/breakable-figure';

interface MemberOption { id: string; name: string; roleLabel: string }

function pctColor(pct: number | null): string {
  if (pct === null) return 'text-gray-400';
  if (pct >= 100) return 'text-emerald-600';
  if (pct >= 80) return 'text-amber-600';
  if (pct >= 60) return 'text-orange-500';
  return 'text-red-500';
}


/** Shared select styling (mirrors the dashboard trend-filter pills). */
function FilterSelect({
  value, onChange, active, children, label,
}: { value: string; onChange: (v: string) => void; active: boolean; children: React.ReactNode; label: string }) {
  return (
    <div className="relative shrink-0">
      <select
        aria-label={label}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        className={`appearance-none text-[11px] font-semibold border rounded-full pl-2.5 pr-6 py-1 bg-white focus:outline-none transition-colors cursor-pointer ${active ? 'border-[var(--brand-primary)] text-[var(--brand-primary)]' : 'border-gray-200 text-gray-600 focus:border-[var(--brand-primary)]'}`}
      >
        {children}
      </select>
      <svg className={`pointer-events-none absolute right-2 top-1/2 -translate-y-1/2 h-2.5 w-2.5 ${active ? 'text-[var(--brand-primary)]' : 'text-gray-400'}`} viewBox="0 0 10 6" fill="none" xmlns="http://www.w3.org/2000/svg">
        <path d="M1 1l4 4 4-4" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
    </div>
  );
}

/** One "Target met" cell: ratio (current/lastMonth) above the pct, or pct-only (last3Months). */
function TargetMetCell({ bucket, pctOnly, saidAbove = false }: { bucket: TradeComparisonBucket; pctOnly: boolean; saidAbove?: boolean }) {
  const { achieved, withTarget, pct, noData } = bucket.targetMet;
  return (
    <div className="flex flex-col items-center">
      {!pctOnly && achieved !== null && withTarget !== null && (
        <span className="text-[10px] text-gray-400 leading-none">{achieved}/{withTarget}</span>
      )}
      {/* Targets exist but no achievement was imported → neutral "No sales yet", not "—" / 0% (round-6 #6). */}
      {/* round-9 #6: the pct-only 3-month bucket carries an explicit `noData` signal (no counts to infer from). */}
      {/* Said ONCE per column (round-10 F6): when the Achievement row above already says "No sales yet", this
          cell is a neutral "—". */}
      {pct === null && (noData === true || (achieved === null && (withTarget ?? 0) > 0)) ? (
        saidAbove
          ? <span className="text-sm font-bold leading-tight text-gray-400" data-testid="trade-no-sales-dash">—</span>
          : <span className="text-[11px] font-semibold text-gray-400 leading-tight" data-testid="trade-no-sales">No sales yet</span>
      ) : (
        <span className={`text-sm font-bold leading-tight ${pctColor(pct)}`}>
          {pct === null ? '—' : `${pct}%`}
        </span>
      )}
    </div>
  );
}

export function TradeComparisonCard({ outletType }: { outletType: string }) {
  const [data, setData] = useState<TradeComparisonResult | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(false);

  // Filter state + option lists (programs + direct reports), loaded once from team-view.
  const [program, setProgram] = useState('');
  const [memberId, setMemberId] = useState('');
  const [programOptions, setProgramOptions] = useState<string[]>([]);
  const [memberOptions, setMemberOptions] = useState<MemberOption[]>([]);

  // KPI selection ('' = the primary default → unchanged initial view). The selectable KPI list comes
  // from the comparison response's `kpis`; we keep it in its own state so it STAYS rendered while a
  // refetch clears `data`, and so it re-populates for the outlet type's applicable set on a toggle.
  const [kpi, setKpi] = useState('');
  const [kpiOptions, setKpiOptions] = useState<TradeComparisonKpi[]>([]);

  // Filter options — one team-view call, auth-scoped to the caller's subtree.
  useEffect(() => {
    let cancelled = false;
    // Reused for DASHBOARD_REUSE_MS on a return to the dashboard (lib/session-cache.ts — any write clears it).
    swr(`${DASH_PREFIX}team-view`, () => fetchTeamView({}), {
      maxAgeMs: DASHBOARD_REUSE_MS,
      shouldCache: (r) => r.success,
      onValue: (r) => {
        if (cancelled || !r.success) return;
        setProgramOptions(r.data.filterOptions.programs ?? []);
        setMemberOptions((r.data.members ?? []).map((m) => ({ id: m.id, name: m.name, roleLabel: m.roleLabel })));
      },
    })?.catch(() => { /* leave option lists empty — the dropdowns simply show "All" */ });
    return () => { cancelled = true; };
  }, []);

  // Buckets — re-fetch whenever the outletType toggle, program, or member changes. We CLEAR the
  // previous data at the start of every refetch so a failed/empty refetch can never silently keep
  // showing the previous outlet type's numbers (audit Finding 3: toggle RLP→BSC while the backend
  // errors must NOT leave RLP figures on screen under a "BSC" header).
  useEffect(() => {
    let cancelled = false;
    // Keyed by the EXACT filter set, so a cached answer is always this outletType/program/member/KPI's own numbers.
    // Not cached for this filter → clear + load as before (never keep the previous outlet type's figures).
    // Cached → shown at once; refreshed in the background only when older than DASHBOARD_REUSE_MS, and a failed
    // background refresh keeps the (correctly-keyed) cached figures.
    const key = `${DASH_PREFIX}trade:${outletType}|${program}|${memberId}|${kpi}`;
    const hadCache = peekCached(key) !== undefined;
    if (!hadCache) {
      setLoading(true);
      setError(false);
      setData(null);
    }
    swr(key, () => fetchTradeComparison(outletType, program || undefined, memberId || undefined, kpi || undefined), {
      maxAgeMs: DASHBOARD_REUSE_MS,
      shouldCache: (r) => r !== null,
      onValue: (r) => {
        if (cancelled) return;
        if (r) { setData(r); setKpiOptions(r.kpis ?? []); setError(false); }
        else if (!hadCache) setError(true);
        setLoading(false);
      },
    })?.catch(() => { if (!cancelled) { if (!hadCache) setError(true); setLoading(false); } });
    return () => { cancelled = true; };
  }, [outletType, program, memberId, kpi]);

  const columns = useMemo(
    () => [
      { key: 'current' as const, label: 'Current', pctOnly: false },
      { key: 'lastMonth' as const, label: 'Last month', pctOnly: false },
      // Owner 2026-12-16: a PER-MONTH AVERAGE over [m-2 … this month] — "Last 3 months" read as a total of the
      // three months before this one. The footnote names the span and any month left out.
      { key: 'last3Months' as const, label: '3-mo avg', pctOnly: true },
    ],
    [],
  );

  // Show the card whenever there is anything real to show (round-8 #1): sales, TARGETS (so "No sales yet" sits next
  // to a real target), untargeted sales, or a target-met ratio — never hide targets behind an empty state.
  const anyBucket = (f: (b: TradeComparisonBucket) => boolean) =>
    !!data && [data.buckets.current, data.buckets.lastMonth, data.buckets.last3Months].some(f);
  const hasAnyData =
    !!data &&
    (anyBucket((b) => (b.monthlySale ?? 0) > 0) ||
      anyBucket((b) => (b.monthlyTarget ?? 0) > 0) ||
      anyBucket((b) => (b.monthlySaleUntargeted ?? 0) > 0) ||
      data.buckets.current.targetMet.pct !== null ||
      data.buckets.lastMonth.targetMet.pct !== null);

  return (
    <Card data-testid="trade-comparison-card">
      <CardHeader className="pb-2">
        <div className="flex items-center justify-between gap-2">
          <CardTitle className="flex items-center gap-2 text-sm">
            <BarChart3 className="h-4 w-4 text-[var(--brand-primary)]" /> Trend Comparison
          </CardTitle>
          {/* KPI selector — replaces the old static KPI label. '' = the primary default (unchanged
              initial view); the options are the outlet type's applicable KPIs from the response. */}
          <FilterSelect label="KPI" value={kpi} onChange={setKpi} active={kpi !== ''}>
            <option value="">Primary KPI</option>
            {kpiOptions.map((k) => <option key={k.code} value={k.code}>{k.label}</option>)}
          </FilterSelect>
        </div>

        {/* Population (owner 2026-12-15): every figure below counts the SAME outlets as My Team. */}
        <p className="text-[11px] text-gray-400 mt-1" data-testid="trade-population" title={SALES_TARGET_POPULATION_TREND_NOTE}>
          {SALES_TARGET_POPULATION} · {SALES_TARGET_POPULATION_TREND_NOTE}
        </p>

        {/* Program + team-member filters */}
        <div className="flex items-center gap-1.5 mt-2 overflow-x-auto" style={{ scrollbarWidth: 'none' }}>
          <FilterSelect label="Program" value={program} onChange={setProgram} active={program !== ''}>
            <option value="">All programs</option>
            {programOptions.map((p) => <option key={p} value={p}>{p}</option>)}
          </FilterSelect>
          <FilterSelect label="Team member" value={memberId} onChange={setMemberId} active={memberId !== ''}>
            <option value="">My team</option>
            {memberOptions.map((m) => <option key={m.id} value={m.id}>{m.name}{m.roleLabel ? ` · ${m.roleLabel}` : ''}</option>)}
          </FilterSelect>
        </div>
      </CardHeader>

      <CardContent className="pt-0">
        {loading ? (
          <div className="flex items-center justify-center py-6"><Spinner size="md" /></div>
        ) : error ? (
          <p className="text-xs text-red-500 py-3 text-center">Couldn&apos;t load the comparison. Pull to refresh.</p>
        ) : !data || !data.kpiName ? (
          <p className="text-xs text-gray-400 py-3 text-center">No primary KPI applies to this outlet type.</p>
        ) : !hasAnyData ? (
          <p className="text-xs text-gray-400 py-3 text-center">No sales or target data for the selected filters yet.</p>
        ) : (
          <div className="space-y-2">
            {/* Column header */}
            <div className="grid grid-cols-4 gap-1 items-end">
              <div />
              {columns.map((c) => (
                <div key={c.key} className="text-[10px] font-semibold text-gray-500 text-center leading-tight" data-testid={`trade-col-${c.key}`}>
                  {c.label}
                  {/* The month each column covers (when the API says) — "Last month" alone hid that it is Nov. */}
                  {(() => {
                    const b = data.buckets[c.key];
                    const sub = c.key === 'last3Months'
                      ? (b.months?.length ? `${shortMonth(b.months[0])}–${shortMonth(b.months[b.months.length - 1])}` : '')
                      : shortMonth(b.month);
                    return sub ? <span className="block text-[9px] font-normal text-gray-400">{sub}</span> : null;
                  })()}
                </div>
              ))}
            </div>

            {/* Row: Achievement — the selected KPI's achieved value (₹ sold / count). The KPI name
                lives in the header selector, so this row reads plainly as "Achievement" rather than
                the KPI's own name (which for Bajaj is "Month Target" and misled as a target figure). */}
            <div className="grid grid-cols-4 gap-1 items-center py-1.5 border-t border-gray-50">
              <div className="text-[11px] font-medium text-gray-600">Achievement</div>
              {columns.map((c) => (
                // Exact figures that wrap at digit groups at 375 px instead of overflowing (round-10 F2).
                <div key={c.key} className={FIGURE_CELL_CLASS}>
                  {/* Formatted by the selected KPI's unit — INR → compact ₹ (K/L/Cr) so lakhs/crores
                      don't overflow the card; any other unit → compact value + unit suffix. */}
                  {/* A CARD of target-vs-achievement figures (round-4 #5) → the standard target display rules:
                      achievement rounded DOWN, target UP, full Indian grouping — not the chart-only compact K/L/Cr. */}
                  {/* A PAIR with the target below (round-5 #7): an exactly-met month shows equal exact figures. */}
                  {/* The shared met PAIR (round-7 #1/#2): no data → "No sales yet"; exact equal figures once met. */}
                  {/* "No sales yet" only when the column HAS a target (staging A2); no target + no data → "—". */}
                  {data.buckets[c.key].monthlySale === null
                    ? ((data.buckets[c.key].monthlyTarget ?? 0) > 0
                      ? <span className="text-xs font-semibold text-gray-400" data-testid={`trade-sale-no-data-${c.key}`}>No sales yet</span>
                      : <span className="text-gray-400" data-testid={`trade-sale-empty-${c.key}`}>—</span>)
                    : <BreakableFigure text={formatTargetPair(data.buckets[c.key].monthlySale, data.buckets[c.key].monthlyTarget, data.kpiUnit).achieved} />}
                  {/* Sales at outlets WITHOUT a target — never in the figure above (owner 2026-11-27). Same
                      compact style as this row, so no short / full mix in one row. */}
                  {/* Hidden only when it would DISPLAY as 0 (same rule as every "+X" line) — round-3 #6. */}
                  {/* Net RETURNS (negative) are shown too — never dropped (2026-12-15); rounded toward zero. */}
                  {hasDisplayedAmount(Math.abs(data.buckets[c.key].monthlySaleUntargeted ?? 0), data.kpiUnit) && (
                    <div className="text-[9px] font-medium text-gray-500 leading-tight" data-testid={`trade-untargeted-${c.key}`}>
                      {(data.buckets[c.key].monthlySaleUntargeted ?? 0) > 0 ? '+' : ''}{fmtAchievedWithUnit(data.buckets[c.key].monthlySaleUntargeted, data.kpiUnit)}{(data.buckets[c.key].monthlySaleUntargeted ?? 0) < 0 ? ' returns' : ''} no target
                    </div>
                  )}
                </div>
              ))}
            </div>

            {/* Row: Target — the ₹ target for the selected KPI, summed over the SAME outlet set as
                Achievement above (so the two rows are directly comparable). */}
            <div className="grid grid-cols-4 gap-1 items-center py-1.5 border-t border-gray-50">
              <div className="text-[11px] font-medium text-gray-600">Target</div>
              {columns.map((c) => (
                <div key={c.key} className={FIGURE_CELL_CLASS}>
                  {/* No target → "—", never a stated "₹0" target (round-5 #7). */}
                  <BreakableFigure text={formatTargetPair(data.buckets[c.key].monthlySale, data.buckets[c.key].monthlyTarget, data.kpiUnit).target} />
                </div>
              ))}
            </div>

            {/* Row: "Width of achievement" — outlets meeting target ÷ outlets with a target (the old "Target met").
                Labelled by WHAT the number is ("% of outlets achieving", staging 2026-12-21) so it can't be read as the
                "% achievement" (achieved ÷ target) row on the outlet page. The meaning is a VISIBLE helper line (not a
                hover-only tooltip) so phones and screen readers get it too (audit 2026-12-21). */}
            <div className="grid grid-cols-4 gap-1 items-center py-1.5 border-t border-gray-50">
              <div className="text-[11px] font-medium text-gray-600" data-testid="trade-width-label">
                % of outlets achieving
                <span className="block text-[10px] font-normal text-gray-400 leading-tight" data-testid="trade-width-help">
                  share of outlets that met their target
                </span>
              </div>
              {columns.map((c) => (
                <div key={c.key} className="text-center">
                  <TargetMetCell bucket={data.buckets[c.key]} pctOnly={c.pctOnly}
                    saidAbove={data.buckets[c.key].monthlySale === null && (data.buckets[c.key].monthlyTarget ?? 0) > 0} />
                </div>
              ))}
            </div>
            {(() => {
              const l3 = data.buckets.last3Months;
              // Same condition as the "+X no target" line above — the note mentions it only when it is shown.
              const note = threeMonthNote({ ...l3, untargetedShown: hasDisplayedAmount(Math.abs(l3.monthlySaleUntargeted ?? 0), data.kpiUnit) });
              return note ? <p className="text-[10px] text-gray-400 leading-tight" data-testid="trade-3mo-note">{note}</p> : null;
            })()}
          </div>
        )}
        {/* Targets the population leaves out — stated for this month, never silently dropped (also when the
            card has nothing else to show). */}
        {!loading && !error && data && (() => {
          const note = excludedNote(excludedFromMoney(data.buckets.current), { unit: data.kpiUnit, rollup: data.kpiRollup });
          return note ? (
            <p className="text-[10px] text-amber-700 leading-tight mt-2" data-testid="trade-excluded">This month · {note}</p>
          ) : null;
        })()}
      </CardContent>
    </Card>
  );
}
