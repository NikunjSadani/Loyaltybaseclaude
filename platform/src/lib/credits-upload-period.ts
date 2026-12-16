/**
 * Which months the admin credits upload page offers (owner 2026-12-16, all tenants).
 *
 * Server rule (api credits.service `assertWithinUploadWindow`): a batch for ANY month strictly before the current
 * month is accepted only while today's day-of-month ≤ `monthCutoffDay`; current/future months are never gated.
 * The page only ever uploads PRIOR months, so:
 *   - window open  → last month (the default, as before) + up to `MAX_MONTHS_BACK - 1` earlier months;
 *   - window closed → last month only (every prior month is refused; the page shows "Upload window closed").
 * The cap is a UI choice, not a server rule: credits has no tenant "first month" setting (the points-engine
 * `firstLiveMonth` marks months imported from an old system — using it as a floor would block a late upload for
 * exactly such a month), so three months back keeps a late file uploadable without inviting a typo'd year-old month.
 */
export const MAX_MONTHS_BACK = 3;

export function monthKey(d: Date): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
}

/** `YYYY-MM` of the month `back` months before `today`'s month (local wall-clock, like the rest of the page). */
export function monthsBefore(today: Date, back: number): string {
  return monthKey(new Date(today.getFullYear(), today.getMonth() - back, 1));
}

/** Last calendar month — the default upload period (unchanged behaviour). */
export function previousMonth(today: Date = new Date()): string {
  return monthsBefore(today, 1);
}

export function isUploadWindowOpen(cutoffDay: number, today: Date = new Date()): boolean {
  return today.getDate() <= cutoffDay;
}

/** "October 2026". */
export function monthLabel(yyyyMm: string): string {
  const [y, m] = yyyyMm.split('-').map(Number);
  return new Date(y, m - 1, 1).toLocaleDateString('en-IN', { month: 'long', year: 'numeric' });
}

/** Periods to offer, newest first; the first is the default (last month). */
export function uploadablePeriods(cutoffDay: number, today: Date = new Date()): string[] {
  if (!isUploadWindowOpen(cutoffDay, today)) return [previousMonth(today)];
  return Array.from({ length: MAX_MONTHS_BACK }, (_, i) => monthsBefore(today, i + 1));
}
