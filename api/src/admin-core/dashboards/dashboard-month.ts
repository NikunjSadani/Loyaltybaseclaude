import { BadRequestException } from '@nestjs/common';
import { istMonthBounds, istMonthKey } from '../../common/ist-date';

/**
 * The ONE month filter shared by every admin dashboard endpoint (Overview `/kpis`, `/kyc`, `/program-health`,
 * `/operations`, `/finance`) — owner decision 2026-12-02 (platform-wide, every tenant incl. Deoleo).
 *
 *   `month=YYYY-MM` → that IST calendar month ([00:00 IST on the 1st, 00:00 IST on the 1st of the next month)).
 *   `month=all`     → All time (the cards that were lifetime before keep their exact old behaviour).
 *   absent / ''     → the CURRENT IST month (the new default).
 *
 * Legacy names keep working (an older page, a bookmarked link): `visibilityMonth` (Overview / Operations) and
 * `period` (Program Health) are read when `month` is absent. `month` wins when both are sent.
 *
 * Errors are LOUD (400 with a plain message), never a silent fall back to the current month:
 *   - malformed value (incl. a year before 2000), a repeated param (`?month=a&month=b`), or a month after the
 *     current IST month (with a FUTURE_MONTH_SKEW_MS tolerance at the month boundary for a fast browser clock).
 */

export const DASHBOARD_MONTH_ALL = 'all';
// Years 2000–2999 only: a 4-digit year below 100 would be read by Date.UTC as 19xx (a silently wrong window).
const MONTH_RE = /^(2\d{3})-(0[1-9]|1[0-2])$/;
/**
 * Clock-skew tolerance for the "future month" check: the browser computes the default month from ITS clock, so a few
 * minutes after 00:00 IST on the 1st a slightly-fast browser may ask for the new month while the server is still on
 * the last day of the old one. Within this window that month is accepted (it simply has no data yet) instead of
 * opening every dashboard on a 400.
 */
export const FUTURE_MONTH_SKEW_MS = 15 * 60_000;

export type DashboardMonth =
  | {
      kind: 'month';
      /** `YYYY-MM` (IST calendar month). */
      month: string;
      /** 00:00 IST on the 1st. */
      start: Date;
      /** 00:00 IST on the 1st of the NEXT month (exclusive). */
      endExclusive: Date;
    }
  | { kind: 'all' };

/** True when the raw param carries no value ('' / whitespace / absent). */
function isBlank(raw: unknown): boolean {
  return raw === undefined || raw === null || (typeof raw === 'string' && raw.trim() === '');
}

/**
 * Parse the dashboard month. `raw` = the `month` query value; `legacy` = the endpoint's old param
 * (`visibilityMonth` / `period`), used only when `month` is blank. `legacyName` names it in the error.
 */
export function parseDashboardMonth(
  raw: unknown,
  opts: { legacy?: unknown; legacyName?: string; now?: Date } = {},
): DashboardMonth {
  const now = opts.now ?? new Date();
  const useLegacy = isBlank(raw) && !isBlank(opts.legacy);
  const value = useLegacy ? opts.legacy : raw;
  const name = useLegacy ? opts.legacyName ?? 'month' : 'month';
  const current = istMonthKey(now);

  if (isBlank(value)) return monthFilter(current);
  if (typeof value !== 'string') {
    throw new BadRequestException(`\`${name}\` must be a single value: a month as YYYY-MM, or "all".`);
  }
  const v = value.trim();
  if (v.toLowerCase() === DASHBOARD_MONTH_ALL) return { kind: 'all' };
  if (!MONTH_RE.test(v)) {
    throw new BadRequestException(`\`${name}\` "${v}" is not valid — use a month as YYYY-MM (e.g. ${current}), or "all".`);
  }
  if (v > current && v > istMonthKey(new Date(now.getTime() + FUTURE_MONTH_SKEW_MS))) {
    throw new BadRequestException(`\`${name}\` ${v} is in the future — the latest month you can pick is ${current}.`);
  }
  return monthFilter(v);
}

/**
 * Services accept either an already-parsed DashboardMonth (from the controller) or a raw query value (older internal
 * callers / tests pass a 'YYYY-MM' string) — both end up through the SAME parser, so the rules can never drift.
 */
export function toDashboardMonth(input: unknown, legacyName = 'month', now?: Date): DashboardMonth {
  if (input && typeof input === 'object' && 'kind' in input) {
    const k = (input as { kind: unknown }).kind;
    if (k === 'all' || k === 'month') return input as DashboardMonth;
  }
  return parseDashboardMonth(undefined, { legacy: input, legacyName, now });
}

function monthFilter(month: string): DashboardMonth {
  const { start, endExclusive } = istMonthBounds(month);
  return { kind: 'month', month, start, endExclusive };
}

/** Prisma `{ gte, lt }` for the month, or `undefined` under All time (spread with `...(r ? { col: r } : {})`). */
export function monthRange(m: DashboardMonth): { gte: Date; lt: Date } | undefined {
  return m.kind === 'month' ? { gte: m.start, lt: m.endExclusive } : undefined;
}

/**
 * The month an INHERENTLY monthly card (target achievement, active earners, billing progress, visibility funnel)
 * shows: the picked month, or — under All time — the current IST month (the page says so on the card).
 */
export function effectiveMonth(m: DashboardMonth, now: Date = new Date()): string {
  return m.kind === 'month' ? m.month : istMonthKey(now);
}

/** The response echo every dashboard returns: what was applied, and the current IST month. */
export function monthEcho(m: DashboardMonth, now: Date = new Date()): { month: string; currentMonth: string } {
  return { month: m.kind === 'month' ? m.month : DASHBOARD_MONTH_ALL, currentMonth: istMonthKey(now) };
}
