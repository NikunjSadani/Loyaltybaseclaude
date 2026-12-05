'use client';

/**
 * Same-store growth bridge — a horizontal waterfall (recharts, the platform's chart library):
 *   previous total → − lost outlets → ± same-store change → + new outlets → current total
 *
 * Built as a stacked bar: an invisible "base" segment lifts each change bar to where the running total stands, the
 * visible "size" segment is the step. Totals are neutral grey; an increase green, a decrease red. Colour is never the
 * only carrier — every bar has a direct label with its sign and exact amount, the row names the step, and a
 * screen-reader list (the table view) repeats the exact figures. Exact amounts use the shared sales display rules
 * (₹ Indian grouping, rounded toward zero).
 */
import React from 'react';
import { Bar, BarChart, Cell, LabelList, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import { fmtAchievedWithUnit } from '@/lib/target-display';

export interface BridgeStep {
  key: string;
  label: string;
  /** Totals: the amount. Changes: signed (− = lowers the total). */
  value: number;
  total: boolean;
}

export interface BridgeRow extends BridgeStep {
  /** Invisible lift (stacked under `size`). */
  base: number;
  /** Visible bar length (≥ 0). */
  size: number;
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
      display: fmtSignedAmount(s.value, unit),
      dir: s.value > 0 ? 'up' as const : s.value < 0 ? 'down' as const : 'flat' as const,
    };
  });
}

function BridgeTooltip({ active, payload }: { active?: boolean; payload?: Array<{ payload?: BridgeRow }> }) {
  const row = active ? payload?.[0]?.payload : undefined;
  if (!row) return null;
  return (
    <div className="bg-white border border-gray-200 rounded-lg px-3 py-2 shadow-lg text-xs">
      <p className="font-semibold text-gray-800">{row.label}</p>
      <p className="text-gray-700">{row.display}</p>
    </div>
  );
}

export function SameStoreBridgeChart({ steps, unit }: { steps: BridgeStep[]; unit: string }) {
  const rows = buildBridgeRows(steps, unit);
  const height = rows.length * 40 + 16;
  return (
    <div className="min-w-0" data-testid="same-store-bridge">
      {/* The chart is the picture (sm and up); the list below is the accessible table view with the exact figures —
          read by screen readers everywhere and SHOWN instead of the chart on a phone, where bars would be too narrow. */}
      <div aria-hidden="true" className="hidden sm:block w-full" style={{ height }}>
        <ResponsiveContainer width="100%" height={height}>
          <BarChart data={rows} layout="vertical" margin={{ top: 4, right: 120, bottom: 4, left: 0 }} barCategoryGap={8}>
            <XAxis type="number" hide domain={[0, 'dataMax']} />
            <YAxis
              type="category"
              dataKey="label"
              width={130}
              tick={{ fontSize: 11, fill: '#4b5563' }}
              tickLine={false}
              axisLine={{ stroke: '#e5e7eb' }}
            />
            <Tooltip cursor={{ fill: '#f3f4f6' }} content={<BridgeTooltip />} />
            <Bar dataKey="base" stackId="bridge" fill="transparent" isAnimationActive={false} />
            <Bar dataKey="size" stackId="bridge" isAnimationActive={false} radius={[0, 4, 4, 0]}>
              {rows.map((r) => <Cell key={r.key} fill={BRIDGE_COLORS[r.dir]} />)}
              <LabelList dataKey="display" position="right" style={{ fontSize: 11, fill: '#111827' }} />
            </Bar>
          </BarChart>
        </ResponsiveContainer>
      </div>
      <ol className="space-y-1 text-xs sm:sr-only" aria-label="Growth bridge" data-testid="same-store-bridge-list">
        {rows.map((r) => (
          <li key={r.key} className="flex items-center justify-between gap-2 min-w-0" data-testid={`same-store-bridge-${r.key}`}>
            <span className="flex items-center gap-1.5 min-w-0 text-gray-600">
              <span className="w-2.5 h-2.5 rounded-sm shrink-0" style={{ backgroundColor: BRIDGE_COLORS[r.dir] }} aria-hidden="true" />
              <span className="break-words">{r.label}:</span>
            </span>{' '}
            <span className={`font-semibold whitespace-nowrap ${r.total ? 'text-gray-900' : 'text-gray-800'}`}>{r.display}</span>
          </li>
        ))}
      </ol>
    </div>
  );
}

export default SameStoreBridgeChart;
