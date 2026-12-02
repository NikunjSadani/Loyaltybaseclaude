// The shared dashboard month parser (every admin dashboard endpoint).
// Run: npx jest src/admin-core/dashboards/dashboard-month.spec.ts
import { BadRequestException } from '@nestjs/common';
import { istMonthBounds, istMonthKey } from '../../common/ist-date';
import {
  effectiveMonth,
  monthEcho,
  monthRange,
  parseDashboardMonth,
  toDashboardMonth,
} from './dashboard-month';

/** `YYYY-MM` shifted `delta` months from the current IST month (relative to today — never hardcoded). */
function shift(delta: number, now = new Date()): string {
  const [y, m] = istMonthKey(now).split('-').map(Number);
  const d = new Date(Date.UTC(y, m - 1 + delta, 1));
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
}

describe('parseDashboardMonth', () => {
  const now = new Date();

  it('absent / blank → the current IST month with its IST bounds', () => {
    for (const raw of [undefined, null, '', '   ']) {
      const m = parseDashboardMonth(raw, { now });
      expect(m).toEqual({ kind: 'month', month: istMonthKey(now), ...istMonthBounds(istMonthKey(now)) });
    }
  });

  it('a valid past month (and the current month) → that month', () => {
    for (const month of [shift(0), shift(-1), shift(-30)]) {
      const m = parseDashboardMonth(month, { now });
      expect(m).toMatchObject({ kind: 'month', month });
      if (m.kind === 'month') {
        // 00:00 IST on the 1st = 18:30 UTC on the previous day.
        expect(m.start.toISOString()).toMatch(/T18:30:00\.000Z$/);
        expect(istMonthKey(m.start)).toBe(month);
        expect(istMonthKey(new Date(m.endExclusive.getTime() - 1))).toBe(month);
        expect(istMonthKey(m.endExclusive)).not.toBe(month);
      }
    }
  });

  it("'all' (any case, padded) → All time", () => {
    for (const raw of ['all', 'ALL', ' All ']) expect(parseDashboardMonth(raw, { now })).toEqual({ kind: 'all' });
  });

  it('malformed → 400 with a plain message naming the param', () => {
    for (const raw of ['2026-13', '2026-1', '26-11', 'nov', '2026-11-01']) {
      expect(() => parseDashboardMonth(raw, { now })).toThrow(BadRequestException);
    }
    expect(() => parseDashboardMonth('nope', { now })).toThrow(/`month` "nope" is not valid/);
  });

  it('a repeated param (array) → 400', () => {
    expect(() => parseDashboardMonth([shift(0), shift(-1)], { now })).toThrow(BadRequestException);
  });

  it('a future month → 400 naming the latest allowed month', () => {
    expect(() => parseDashboardMonth(shift(1), { now })).toThrow(BadRequestException);
    expect(() => parseDashboardMonth(shift(1), { now })).toThrow(new RegExp(`latest month you can pick is ${shift(0)}`));
  });

  it('legacy names: used only when `month` is blank; `month` wins; errors name the legacy param', () => {
    expect(parseDashboardMonth(undefined, { legacy: shift(-2), legacyName: 'period', now })).toMatchObject({ month: shift(-2) });
    expect(parseDashboardMonth('', { legacy: shift(-2), legacyName: 'period', now })).toMatchObject({ month: shift(-2) });
    expect(parseDashboardMonth(shift(-1), { legacy: shift(-2), legacyName: 'period', now })).toMatchObject({ month: shift(-1) });
    expect(parseDashboardMonth(undefined, { legacy: 'all', legacyName: 'visibilityMonth', now })).toEqual({ kind: 'all' });
    expect(() => parseDashboardMonth(undefined, { legacy: 'bad', legacyName: 'visibilityMonth', now })).toThrow(/`visibilityMonth`/);
  });

  it('a year before 2000 → 400 (Date.UTC would read 0050 as 1950 — a silently wrong window)', () => {
    for (const raw of ['0050-03', '0000-01', '1999-12']) {
      expect(() => parseDashboardMonth(raw, { now })).toThrow(BadRequestException);
    }
  });

  it('clock skew: minutes before 00:00 IST on the 1st, the NEXT month is tolerated (a fast browser); hours before, it is 400', () => {
    const next = shift(1);
    const { start } = istMonthBounds(next);
    expect(parseDashboardMonth(next, { now: new Date(start.getTime() - 5 * 60_000) })).toMatchObject({ month: next });
    expect(() => parseDashboardMonth(next, { now: new Date(start.getTime() - 60 * 60_000) })).toThrow(/future/);
  });

  it('IST month boundary: 00:10 IST on the 1st is already the new month (UTC still the previous day)', () => {
    const cur = istMonthKey(now);
    const { start } = istMonthBounds(cur);
    const justAfter = new Date(start.getTime() + 10 * 60_000);
    expect(parseDashboardMonth(undefined, { now: justAfter })).toMatchObject({ month: cur });
    // …so the current month is not "future" at that instant either.
    expect(parseDashboardMonth(cur, { now: justAfter })).toMatchObject({ month: cur });
  });
});

describe('dashboard-month helpers', () => {
  const now = new Date();

  it('monthRange: {gte,lt} for a month, undefined for All time', () => {
    const m = parseDashboardMonth(shift(-1), { now });
    const b = istMonthBounds(shift(-1));
    expect(monthRange(m)).toEqual({ gte: b.start, lt: b.endExclusive });
    expect(monthRange({ kind: 'all' })).toBeUndefined();
  });

  it('effectiveMonth: the picked month, or the current IST month under All time', () => {
    expect(effectiveMonth(parseDashboardMonth(shift(-3), { now }), now)).toBe(shift(-3));
    expect(effectiveMonth({ kind: 'all' }, now)).toBe(istMonthKey(now));
  });

  it('monthEcho', () => {
    expect(monthEcho({ kind: 'all' }, now)).toEqual({ month: 'all', currentMonth: istMonthKey(now) });
    expect(monthEcho(parseDashboardMonth(shift(-1), { now }), now)).toEqual({ month: shift(-1), currentMonth: istMonthKey(now) });
  });

  it('toDashboardMonth: passes a parsed value through, parses a raw one with the SAME rules', () => {
    const parsed = parseDashboardMonth(shift(-1), { now });
    expect(toDashboardMonth(parsed)).toBe(parsed);
    expect(toDashboardMonth({ kind: 'all' })).toEqual({ kind: 'all' });
    expect(toDashboardMonth(shift(-1))).toMatchObject({ kind: 'month', month: shift(-1) });
    expect(toDashboardMonth(undefined)).toMatchObject({ kind: 'month', month: istMonthKey(new Date()) });
    expect(() => toDashboardMonth(shift(1), 'period')).toThrow(/`period`/);
  });
});
