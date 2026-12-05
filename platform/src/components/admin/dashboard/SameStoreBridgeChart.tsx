'use client';

/**
 * Same-store growth bridge — a horizontal waterfall:
 *   previous total → − deactivated → − lost → ± same-store change → + started billing (or + newly onboarded
 *   + restarted when the client has a new-outlet cut-off) → current total
 *
 * Drawn in plain HTML/CSS (owner 2026-12-05: every bar shows its definition on hover, keyboard focus and tap — which a
 * canvas/SVG chart can't offer accessibly). Each row is ONE focusable button: the step name, the bar (positioned on a
 * shared scale from the running total; negatives supported), and the exact amount + its share of the CURRENT period's
 * sales ("−₹37,97,625 · 200.0% of Dec sales"; the current total = 100%; "—" when that total is ≤ 0). The definition
 * (backend `definitions`, same text as the Excel) is its accessible description and tooltip. Totals are neutral grey,
 * an increase green, a decrease red — colour is never the only carrier (sign + words on every row).
 */
import React from 'react';
import { fmtAchievedWithUnit } from '@/lib/target-display';
import { DefinitionTooltip } from './DefinitionTooltip';

export interface BridgeStep {
  key: string;
  label: string;
  /** Totals: the amount. Changes: signed (− = lowers the total). */
  value: number;
  total: boolean;
  /** Plain-English definition (tooltip + accessible description); null = none. */
  definition?: string | null;
  /** |value| ÷ the current period total × 100 (1 dp); null = no meaningful share (current total ≤ 0). */
  sharePct?: number | null;
}

export interface BridgeRow extends BridgeStep {
  /** Invisible lift (stacked under `size`) — kept for consumers that draw a stacked bar. */
  base: number;
  /** Visible bar length (≥ 0). */
  size: number;
  /** Running total before / after this step (a total: 0 → value). */
  start: number;
  end: number;
  /** Direct label: exact amount, signed for a change. */
  display: string;
  dir: 'total' | 'up' | 'down' | 'flat';
}

/** Neutral total / increase / decrease (the dashboard's emerald-700 / red-700 status inks, grey-500 for totals). */
export const BRIDGE_COLORS = { total: '#6b7280', up: '#15803d', down: '#b91c1c', flat: '#9ca3af' } as const;

/** An amount with the sign in front of the ₹ ("+₹1,200" / "−₹1,200"); 0 → "₹0". */
export function fmtSignedAmount(value: number, unit: string): string {
  const abs = fmtAchievedWithUnit(Math.abs(value), unit);
  if (value > 0) return `+${abs}`;
  if (value < 0) return `−${abs}`;
  return abs;
}

/** A share % at 1 decimal ("200.0%"), or null when there is none. */
export function fmtSharePct(pct: number | null | undefined): string | null {
  if (typeof pct !== 'number' || !Number.isFinite(pct)) return null;
  return `${Math.abs(pct).toLocaleString('en-IN', { minimumFractionDigits: 1, maximumFractionDigits: 1 })}%`;
}

/** Steps → chart rows (running total, base + size per bar, direct label). Pure — unit-tested. */
export function buildBridgeRows(steps: BridgeStep[], unit: string): BridgeRow[] {
  let running = 0;
  return steps.map((s) => {
    if (s.total) {
      running = s.value;
      return {
        ...s,
        base: Math.min(0, s.value),
        size: Math.abs(s.value),
        start: 0,
        end: s.value,
        display: fmtAchievedWithUnit(s.value, unit),
        dir: 'total' as const,
      };
    }
    const start = running;
    const end = running + s.value;
    running = end;
    return {
      ...s,
      base: Math.max(0, Math.min(start, end)),
      size: Math.abs(s.value),
      start,
      end,
      display: fmtSignedAmount(s.value, unit),
      dir: s.value > 0 ? 'up' as const : s.value < 0 ? 'down' as const : 'flat' as const,
    };
  });
}

/** Left / width of each bar as % of one shared scale (0 always included, so negatives sit left of it). */
export function bridgeGeometry(rows: BridgeRow[]): Array<{ left: number; width: number }> {
  const pts = rows.flatMap((r) => [r.start, r.end]);
  const lo = Math.min(0, ...pts);
  const hi = Math.max(0, ...pts);
  const span = hi - lo || 1;
  return rows.map((r) => {
    const a = Math.min(r.start, r.end);
    const w = (Math.abs(r.end - r.start) / span) * 100;
    // A non-zero step stays visible as a sliver even when tiny next to the totals — clamped so the bar never runs past
    // the track's right edge (left + width ≤ 100).
    const width = r.end !== r.start ? Math.min(100, Math.max(w, 0.6)) : 0;
    const left = Math.max(0, Math.min(((a - lo) / span) * 100, 100 - width));
    return { left, width };
  });
}

export function SameStoreBridgeChart({
  steps, unit, shareLabel,
}: {
  steps: BridgeStep[];
  unit: string;
  /** The current period's short name for "% of <shareLabel> sales" (e.g. "Dec", "1–5 Dec", "Q4"). */
  shareLabel: string;
}) {
  const rows = buildBridgeRows(steps, unit);
  const geo = bridgeGeometry(rows);
  return (
    <div className="min-w-0" data-testid="same-store-bridge">
      <ol className="space-y-0.5 text-xs" aria-label="Growth bridge" data-testid="same-store-bridge-list">
        {rows.map((r, i) => {
          const share = fmtSharePct(r.sharePct);
          return (
            <li key={r.key} className="min-w-0" data-testid={`same-store-bridge-${r.key}`}>
              <DefinitionTooltip
                definition={r.definition}
                testId={`same-store-bridge-${r.key}-def`}
                className="grid w-full grid-cols-[minmax(0,1fr)_auto] sm:grid-cols-[11rem_minmax(0,1fr)_auto] items-center gap-x-3 gap-y-1 rounded-md px-1.5 py-1.5 text-left hover:bg-gray-50"
              >
                <span className="flex items-center gap-1.5 min-w-0 text-gray-600">
                  <span className="w-2.5 h-2.5 rounded-sm shrink-0" style={{ backgroundColor: BRIDGE_COLORS[r.dir] }} aria-hidden="true" />
                  <span className="break-words">{r.label}<span className="sr-only">:</span></span>
                </span>{' '}
                <span aria-hidden="true" className="relative order-last col-span-2 h-3.5 sm:order-none sm:col-span-1 sm:h-5">
                  <span
                    className="absolute inset-y-0 rounded-sm"
                    style={{ left: `${geo[i].left}%`, width: `${geo[i].width}%`, backgroundColor: BRIDGE_COLORS[r.dir] }}
                    data-testid={`same-store-bridge-${r.key}-bar`}
                  />
                </span>
                <span className="text-right whitespace-nowrap">
                  <span className={`font-semibold ${r.total ? 'text-gray-900' : 'text-gray-800'}`}>{r.display}</span>
                  <span className="text-gray-500" data-testid={`same-store-bridge-${r.key}-share`}>
                    {' · '}
                    {share ? `${share} of ${shareLabel} sales` : '—'}
                    {!share && <span className="sr-only"> (no share — the {shareLabel} total is zero or below)</span>}
                  </span>
                </span>
              </DefinitionTooltip>
            </li>
          );
        })}
      </ol>
    </div>
  );
}

export default SameStoreBridgeChart;
