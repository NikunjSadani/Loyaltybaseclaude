/**
 * TargetTrendChart — a 6-month target-vs-achieved bar chart. Shared by the sales dashboard
 * (across the rep's outlets / roll-up aware) and the outlet-detail page (a single outlet, raw).
 * Pure presentational: pass any `{ month, target, achieved }[]` series + the display unit.
 */

import { formatTargetPair } from '@/lib/target-display';

export interface TrendPoint {
  month: string;
  target: number;
  /** null = no sales data that month — no bar, tooltip "No sales yet" (never a stated 0). */
  achieved: number | null;
}

export function TargetTrendChart({
  trend, unit, emptyText = 'No target history yet for your outlets.',
}: { trend: TrendPoint[]; unit: string; emptyText?: string }) {
  const hasData = trend.some((t) => t.target > 0 || (t.achieved ?? 0) > 0);
  if (!hasData) {
    return <p className="text-xs text-gray-400 text-center py-6">{emptyText}</p>;
  }
  const max = Math.max(1, ...trend.map((t) => Math.max(t.target, t.achieved ?? 0)));
  // Bar tooltips follow the shared target display rules (round-6 #2): ₹ Indian grouping, volumes 1 dp,
  // counts whole — a target rounds UP (0 → "—"), an achievement rounds toward zero (null → "No sales yet").

  return (
    <div className="flex items-end justify-between gap-2 h-40 px-1 pt-2">
      {trend.map((t) => {
        // Target + achievement as a MET PAIR (round-7 #1): exact equal figures once met.
        const pair = formatTargetPair(t.achieved, t.target, unit);
        const label = new Date(`${t.month}-01T00:00:00`).toLocaleDateString('en-IN', { month: 'short' });
        return (
          <div key={t.month} className="flex-1 flex flex-col items-center gap-1 min-w-0">
            <div className="flex items-end gap-0.5 h-32 w-full justify-center">
              <div className="w-2.5 bg-gray-200 rounded-t" style={{ height: `${(t.target / max) * 100}%` }} title={`Target ${pair.target}`} data-testid={`trend-target-${t.month}`} />
              <div className="w-2.5 bg-[var(--brand-primary)] rounded-t" style={{ height: `${(Math.max(0, t.achieved ?? 0) / max) * 100}%` }}
                title={t.achieved === null ? 'No sales yet' : `Achieved ${pair.achieved}`} data-testid={`trend-achieved-${t.month}`} />
            </div>
            <span className="text-[9px] text-gray-400">{label}</span>
          </div>
        );
      })}
    </div>
  );
}
