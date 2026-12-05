'use client';

/**
 * Shared wallet-statement MONTH-RANGE picker (From month / To month, Reset / Apply) + the month
 * helpers behind it. Used by the shared <OutletWalletView> (partner wallet + sales outlet ledger)
 * AND the admin Outlet Wallet page, so all three screens pick a statement period with the same
 * control, the same bounds and the same validation (owner-approved, platform-wide, 2026-12-05).
 *
 * Bounds rule (statementPickerBounds): the picker always allows up to the current month even when
 * the latest activity is older, and its lower bound never sits past the current month. From is
 * capped by the pending To and To by the pending From, so an inverted range can't be applied.
 */

import React, { useEffect, useId, useState } from 'react';
import { Calendar, X } from 'lucide-react';
import { istMonthKey } from '@/lib/ist-date';

/* ─── Month helpers (YYYY-MM month-input values ⇄ YYYYMM numeric keys) ────────── */

export function monthInputToKey(val: string): number { const [yr, mo] = val.split('-'); return parseInt(yr, 10) * 100 + parseInt(mo, 10); }
export function monthKeyToInput(key: number): string { const yr = Math.floor(key / 100); const mo = key % 100; return `${yr}-${String(mo).padStart(2, '0')}`; }
/** A row's statement month (YYYYMM) — its IST calendar month, the SAME bucketing the downloaded
 *  statement uses (backend istMonthBounds) and the date column shows (TransactionItem → IST). */
export function toMonthKey(d: Date): number { return monthInputToKey(istMonthKey(d)); }
const MONTH_SHORT = ['', 'Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
function mkLabel(key: number) { return `${MONTH_SHORT[key % 100]} ${Math.floor(key / 100)}`; }
/** "Apr 2026" for one month, else "Apr 2026 – Jun 2026". */
export function rangeLabel(from: string, to: string): string {
  const fk = monthInputToKey(from); const tk = monthInputToKey(to);
  return fk === tk ? mkLabel(fk) : `${mkLabel(fk)} – ${mkLabel(tk)}`;
}

/** Current calendar month as a `YYYY-MM` month-input value, computed from `new Date()` in IST —
 *  the SAME clock the row months use (toMonthKey) and the download uses, so "this month" and a row's
 *  month can never disagree on a non-IST device near a month edge (deliberate, 2026-11-19).
 *  Never a hardcoded date, so the wallet opens on "today", not a fixed past month. */
export function currentMonthInput(): string {
  return istMonthKey(new Date());
}

/** Picker bounds from the activity range [minMonth..maxMonth] (`YYYY-MM` strings order lexically). */
export function statementPickerBounds(minMonth: string, maxMonth: string): { pickerMin: string; pickerMax: string } {
  const currentMonth = currentMonthInput();
  return {
    pickerMin: minMonth < currentMonth ? minMonth : currentMonth,
    pickerMax: maxMonth > currentMonth ? maxMonth : currentMonth,
  };
}

/* ─── The picker ──────────────────────────────────────────────────────────────── */

export interface StatementPeriodPickerProps {
  /** The period currently in effect (shown on the button; seeds the inputs when opened). */
  activeFrom: string;
  activeTo:   string;
  pickerMin:  string;
  pickerMax:  string;
  /** Apply the pending [from..to]. */
  onApply: (from: string, to: string) => void;
  /** Reset to the default period. */
  onReset: () => void;
  /** Values the inputs show after Reset (the default period). */
  resetFrom: string;
  resetTo:   string;
  disabled?: boolean;
}

export function StatementPeriodPicker({
  activeFrom, activeTo, pickerMin, pickerMax, onApply, onReset, resetFrom, resetTo, disabled = false,
}: StatementPeriodPickerProps) {
  const [pendingFrom, setPendingFrom] = useState<string>(activeFrom);
  const [pendingTo,   setPendingTo]   = useState<string>(activeTo);
  const [calOpen,     setCalOpen]     = useState(false);

  /* Escape closes the period popover. */
  useEffect(() => {
    if (!calOpen) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setCalOpen(false); };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [calOpen]);

  const idBase   = useId();
  const fromId   = `${idBase}-from`;
  const toId     = `${idBase}-to`;
  const dialogId = `${idBase}-period`;

  const periodDisp = rangeLabel(activeFrom, activeTo);
  /* A cleared or typed-in inverted month can't be applied (inputs' min/max don't stop typing). */
  const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;
  const pendingValid = MONTH_RE.test(pendingFrom) && MONTH_RE.test(pendingTo) && pendingFrom <= pendingTo;

  return (
    <div className="relative">
      <button
        type="button"
        data-testid="period-picker-btn"
        aria-haspopup="dialog"
        aria-expanded={calOpen}
        aria-controls={calOpen ? dialogId : undefined}
        disabled={disabled}
        onClick={() => { setPendingFrom(activeFrom); setPendingTo(activeTo); setCalOpen(o => !o); }}
        className={`flex items-center gap-1.5 px-2.5 py-1.5 rounded-xl text-xs font-semibold border transition-all disabled:opacity-40 disabled:cursor-not-allowed ${
          calOpen
            ? 'bg-[var(--brand-primary)] text-white border-[var(--brand-primary)]'
            : 'bg-white text-gray-600 border-gray-200 hover:border-gray-300'
        }`}
      >
        <Calendar className="h-3.5 w-3.5" />
        {periodDisp}
      </button>

      {calOpen && (
        <>
          <div className="fixed inset-0 z-10" onClick={() => setCalOpen(false)} />
          <div id={dialogId} role="dialog" aria-label="Select period" className="absolute top-full right-0 mt-2 bg-white rounded-2xl border border-gray-100 shadow-xl p-4 z-20 w-64">
            <div className="flex items-center justify-between mb-3">
              <p className="text-xs font-bold text-gray-800">Select Period</p>
              <button type="button" onClick={() => setCalOpen(false)} aria-label="Close period picker" className="p-1 rounded-full hover:bg-gray-100 text-gray-400">
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
            <div className="space-y-3">
              <div>
                <label htmlFor={fromId} className="text-[10px] font-semibold text-gray-400 uppercase tracking-wide block mb-1">From</label>
                <input id={fromId} type="month" value={pendingFrom} min={pickerMin} max={pendingTo}
                  onChange={e => setPendingFrom(e.target.value)}
                  className="w-full px-3 py-2 border border-gray-200 rounded-xl text-sm text-gray-700 focus:outline-none focus:border-[var(--brand-primary)] focus:ring-1 focus:ring-[var(--brand-primary)]/20"
                />
              </div>
              <div>
                <label htmlFor={toId} className="text-[10px] font-semibold text-gray-400 uppercase tracking-wide block mb-1">To</label>
                <input id={toId} type="month" value={pendingTo} min={pendingFrom} max={pickerMax}
                  onChange={e => setPendingTo(e.target.value)}
                  className="w-full px-3 py-2 border border-gray-200 rounded-xl text-sm text-gray-700 focus:outline-none focus:border-[var(--brand-primary)] focus:ring-1 focus:ring-[var(--brand-primary)]/20"
                />
              </div>
            </div>
            <div className="flex gap-2 mt-4">
              <button
                type="button"
                onClick={() => { setPendingFrom(resetFrom); setPendingTo(resetTo); onReset(); setCalOpen(false); }}
                className="flex-1 py-2 border border-gray-200 text-gray-500 rounded-xl text-xs font-semibold hover:bg-gray-50 transition-colors"
              >
                Reset
              </button>
              <button
                type="button"
                disabled={!pendingValid}
                onClick={() => { if (!pendingValid) return; onApply(pendingFrom, pendingTo); setCalOpen(false); }}
                className="flex-1 py-2 bg-[var(--brand-primary)] text-white rounded-xl text-xs font-semibold hover:bg-[var(--brand-primary-dark)] transition-colors disabled:opacity-40 disabled:cursor-not-allowed"
              >
                Apply
              </button>
            </div>
          </div>
        </>
      )}
    </div>
  );
}

export default StatementPeriodPicker;
