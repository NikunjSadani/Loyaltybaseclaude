/**
 * Which months the admin credits upload page offers (owner 2026-12-16, all tenants).
 *
 * Server rule (api credits.service `assertWithinUploadWindow` + `assertWithinMonthsBack`, both in IST): a batch for a
 * month strictly before the current IST month is accepted only while today's IST day-of-month ≤ `monthCutoffDay`, and
 * (manual uploads) at most MAX_MONTHS_BACK months back; current/future months are never gated. The page only ever
 * uploads PRIOR months, so:
 *   - window open  → last month (the default, as before) + up to `MAX_MONTHS_BACK - 1` earlier months;
 *   - window closed → last month only (every prior month is refused; the page shows "Upload window closed").
 * Everything here reads IST wall-clock (the server's clock), not the browser's, so a non-IST browser or a tab left open
 * across month-end still offers what the server will accept. Callers recompute on every render (never freeze the list).
 */
export const MAX_MONTHS_BACK = 3;

const IST_OFFSET_MS = 330 * 60_000;

/** Today's IST calendar parts: year, month (0-based), day-of-month. */
export function istToday(now: Date = new Date()): { y: number; m: number; d: number } {
  const s = new Date(now.getTime() + IST_OFFSET_MS);
  return { y: s.getUTCFullYear(), m: s.getUTCMonth(), d: s.getUTCDate() };
}

/** `YYYY-MM` of the month `back` months before the current IST month. */
export function monthsBefore(now: Date, back: number): string {
  const { y, m } = istToday(now);
  const i = y * 12 + m - back;
  return `${Math.floor(i / 12)}-${String((i % 12) + 1).padStart(2, '0')}`;
}

/** Last calendar month in IST — the default upload period (unchanged behaviour). */
export function previousMonth(now: Date = new Date()): string {
  return monthsBefore(now, 1);
}

export function isUploadWindowOpen(cutoffDay: number, now: Date = new Date()): boolean {
  return istToday(now).d <= cutoffDay;
}

/** "October 2026" (a pure label of a 'YYYY-MM' key — no clock involved). */
export function monthLabel(yyyyMm: string): string {
  const [y, m] = yyyyMm.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, 1)).toLocaleDateString('en-IN', { month: 'long', year: 'numeric', timeZone: 'UTC' });
}

/** Periods to offer, newest first; the first is the default (last month). */
export function uploadablePeriods(cutoffDay: number, now: Date = new Date()): string[] {
  if (!isUploadWindowOpen(cutoffDay, now)) return [previousMonth(now)];
  return Array.from({ length: MAX_MONTHS_BACK }, (_, i) => monthsBefore(now, i + 1));
}

/** Indian financial year (Apr→Mar) of a 'YYYY-MM' month, as "2025-26". */
export function fyOf(yyyyMm: string): string {
  const [y, m] = yyyyMm.split('-').map(Number);
  const start = m >= 4 ? y : y - 1;
  return `${start}-${String((start + 1) % 100).padStart(2, '0')}`;
}

/** The current IST financial year, as "2026-27". */
export function currentFy(now: Date = new Date()): string {
  const { y, m } = istToday(now);
  return fyOf(`${y}-${String(m + 1).padStart(2, '0')}`);
}
