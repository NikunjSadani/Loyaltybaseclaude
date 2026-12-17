'use client';

/**
 * The "Outlet type" dropdown for the admin KYC and Program Health dashboards. Pair with `useDashboardOutletType()`
 * (src/lib/dashboard-outlet-type.ts); sits next to the Program filter + Month picker (one filter place).
 *
 *  - Options = the endpoint's `availableOutletTypes` (the tenant's distinct live outlet types).
 *  - Hidden when the tenant has no outlet types listed — EXCEPT while a type is selected: then it always shows (even
 *    after a failed load) so the person can see what the screen is filtered by and switch back.
 *  - '' = "All outlet types".
 *  - `droppedOutletType` → a visible notice that a type from a link isn't available here (never a silent reset).
 */
import React from 'react';
import { Info, X } from 'lucide-react';
import { ALL_OUTLET_TYPES } from '@/lib/dashboard-outlet-type';
import { useOutletTypeLabels } from '@/lib/platform/use-outlet-type-labels';

export interface OutletTypeFilterProps {
  outletTypes: readonly string[] | null | undefined;
  value: string;
  onChange: (outletType: string) => void;
  /** DOM id of the <select> (label target). */
  id: string;
  testId?: string;
  disabled?: boolean;
  droppedOutletType?: string | null;
  onDismissDropped?: () => void;
}

export function OutletTypeFilter({
  outletTypes,
  value,
  onChange,
  id,
  testId,
  disabled,
  droppedOutletType,
  onDismissDropped,
}: OutletTypeFilterProps) {
  // Options/values are outlet-type CODES; show the tenant's display name (Bajaj SSS→"RLP"), else the code (Deoleo unchanged).
  const { label: outletTypeLabel } = useOutletTypeLabels();
  const listed = outletTypes ?? [];
  // The active type is always an option (it may be missing from a failed / stale list).
  const options = value && !listed.includes(value) ? [value, ...listed] : listed;
  const showSelect = listed.length > 0 || !!value;
  if (!showSelect && !droppedOutletType) return null;

  return (
    <div className="flex flex-col items-start sm:items-end gap-1 min-w-0">
      {showSelect && (
        <div className="flex items-center gap-2 min-w-0 max-w-full">
          <label htmlFor={id} className="text-xs font-medium text-gray-500 shrink-0">
            Outlet type
          </label>
          <select
            id={id}
            data-testid={testId}
            aria-label="Outlet type"
            value={value}
            disabled={disabled}
            onChange={(e) => onChange(e.target.value)}
            className="min-w-0 max-w-full sm:max-w-[16rem] border border-gray-200 rounded-lg px-3 py-1.5 text-sm text-gray-800 bg-white focus:outline-none focus:border-[var(--brand-primary)] disabled:opacity-60"
          >
            <option value={ALL_OUTLET_TYPES}>All outlet types</option>
            {options.map((t) => (
              <option key={t} value={t}>{outletTypeLabel(t, t)}</option>
            ))}
          </select>
        </div>
      )}
      {droppedOutletType && (
        <p
          role="status"
          data-testid="outlet-type-filter-dropped"
          className="flex items-start gap-1.5 text-[11px] text-amber-800 bg-amber-50 border border-amber-200 rounded-md px-2 py-1 max-w-full"
        >
          <Info className="w-3.5 h-3.5 mt-px shrink-0" aria-hidden="true" />
          <span className="min-w-0 break-words">
            Outlet type “{outletTypeLabel(droppedOutletType, droppedOutletType)}” isn&apos;t available here — showing all outlet types.
          </span>
          {onDismissDropped && (
            <button
              type="button"
              onClick={onDismissDropped}
              aria-label="Dismiss outlet type notice"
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

/** Small visible note on a section the backend could NOT split by the selected outlet type. */
export function NotOutletTypeScopedNote({ className = '' }: { className?: string }) {
  return (
    <p data-testid="not-outlet-type-scoped-note" className={`text-[10px] font-medium text-amber-700 ${className}`}>
      All outlet types — not split by outlet type
    </p>
  );
}

/**
 * Shown while an outlet type is selected (audit 2026-12-04): partner-level figures (points, liability, redemptions,
 * re-uploads, rejections …) count a partner that owns outlets of several types under EACH of those types — the same
 * rule as the Program filter — so per-type figures can add up to more than the all-types total.
 */
export function PartnerTotalsNote({ what, className = '' }: { what: string; className?: string }) {
  return (
    <p data-testid="partner-totals-note" className={`w-full text-right text-[11px] text-amber-700 ${className}`}>
      {what} are partner totals: a partner with outlets of several types counts under each type, so per-type figures can
      add up to more than the total.
    </p>
  );
}
