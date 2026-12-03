'use client';

/**
 * The shared dashboard "Month" picker — ONE per admin dashboard page, next to the Program filter (owner decision
 * 2026-12-02). Pair with `useDashboardMonth()` (src/lib/dashboard-month.ts).
 *
 *  - Options: "All time", then the current IST month back 24 months, labelled "Dec 2026" (never a future month).
 *  - A labelled native <select> (keyboard + screen-reader friendly by default).
 *  - `droppedMonth` → a visible notice that a month from a link / an earlier page couldn't be used and the
 *    current month is shown instead (never a silent reset).
 *
 * Also exported here, so every page tags cards the same way:
 *  - `SnapshotTag`     — "As of today — not affected by the month" on a "right now" card.
 *  - `MonthlyCardNote` — on an inherently monthly card while "All time" is picked: "Showing <current month> —
 *                         this card is monthly".
 */
import React, { useMemo } from 'react';
import { CalendarDays, Info, X } from 'lucide-react';
import { dashboardMonthLabel, dashboardMonthOptions } from '@/lib/dashboard-month';

export interface MonthPickerProps {
  value: string;
  onChange: (month: string) => void;
  /** DOM id of the <select> (label target). */
  id: string;
  testId?: string;
  label?: string;
  disabled?: boolean;
  droppedMonth?: string | null;
  onDismissDropped?: () => void;
  className?: string;
}

export function MonthPicker({
  value,
  onChange,
  id,
  testId,
  label = 'Month',
  disabled,
  droppedMonth,
  onDismissDropped,
  className = '',
}: MonthPickerProps) {
  const options = useMemo(() => dashboardMonthOptions(), []);
  // The active value is always an option (e.g. the IST month rolled over while the page was open).
  const all = options.some((o) => o.value === value) ? options : [...options, { value, label: dashboardMonthLabel(value) }];
  return (
    <div className={`flex flex-col items-start sm:items-end gap-1 min-w-0 ${className}`}>
      <div className="flex items-center gap-2 min-w-0 max-w-full">
        <label htmlFor={id} className="flex items-center gap-1 text-xs font-medium text-gray-500 shrink-0">
          <CalendarDays className="w-3.5 h-3.5" aria-hidden="true" />
          {label}
        </label>
        <select
          id={id}
          data-testid={testId}
          value={value}
          disabled={disabled}
          onChange={(e) => onChange(e.target.value)}
          className="min-w-0 max-w-full border border-gray-200 rounded-lg px-3 py-1.5 text-sm text-gray-800 bg-white focus:outline-none focus:border-[var(--brand-primary)] focus:ring-2 focus:ring-[var(--brand-primary)]/30 disabled:opacity-60"
        >
          {all.map((o) => (
            <option key={o.value} value={o.value}>{o.label}</option>
          ))}
        </select>
      </div>
      {droppedMonth && (
        <p
          role="status"
          data-testid="month-picker-dropped"
          className="flex items-start gap-1.5 text-[11px] text-amber-800 bg-amber-50 border border-amber-200 rounded-md px-2 py-1 max-w-full"
        >
          <Info className="w-3.5 h-3.5 mt-px shrink-0" aria-hidden="true" />
          <span className="min-w-0 break-words">
            Month “{droppedMonth}” can&apos;t be shown (not a valid month, or in the future) — showing {dashboardMonthLabel(value)}.
          </span>
          {onDismissDropped && (
            <button
              type="button"
              onClick={onDismissDropped}
              aria-label="Dismiss month notice"
              className="shrink-0 opacity-60 hover:opacity-100"
            >
              <X className="w-3.5 h-3.5" aria-hidden="true" />
            </button>
          )}
        </p>
      )}
    </div>
  );
}

/** The ONE "right now" tag: the card shows today's value whatever month is picked. */
export function SnapshotTag({ className = '', testId = 'snapshot-tag' }: { className?: string; testId?: string }) {
  return (
    <span
      data-testid={testId}
      className={`inline-flex items-center gap-1 rounded-full border border-slate-200 bg-slate-50 px-2 py-0.5 text-[10px] font-medium text-slate-600 ${className}`}
    >
      <Info className="w-3 h-3 shrink-0" aria-hidden="true" />
      As of today — not affected by the month
    </span>
  );
}

/** Shown on an inherently monthly card while "All time" is picked: it shows the current month instead. */
export function MonthlyCardNote({
  month,
  className = '',
  testId = 'monthly-card-note',
}: {
  /** The month the card is actually showing (`YYYY-MM`). */
  month: string;
  className?: string;
  testId?: string;
}) {
  return (
    <p
      role="note"
      data-testid={testId}
      className={`flex items-start gap-1 text-[11px] text-amber-800 bg-amber-50 border border-amber-200 rounded-md px-2 py-1 ${className}`}
    >
      <Info className="w-3.5 h-3.5 mt-px shrink-0" aria-hidden="true" />
      <span>
        Showing {dashboardMonthLabel(month)} — this card is monthly, so it has no &ldquo;All time&rdquo; view. Pick a month above to see another.
      </span>
    </p>
  );
}
