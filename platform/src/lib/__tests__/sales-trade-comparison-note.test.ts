/**
 * threeMonthNote — the "3-mo avg" footnote (owner 2026-12-16; audit 2026-12-16):
 *  - each left-out month carries ITS OWN reason: "no target" vs "no sales yet" (current month) / "no sales" (past);
 *  - the no-sales-anywhere fallback never says "only … counted" next to "No sales yet";
 *  - an older payload without targetedMonths keeps the combined wording.
 */
import { describe, it, expect } from 'vitest';
import { threeMonthNote } from '@/lib/sales-trade-comparison';

const MONTHS = ['2026-10', '2026-11', '2026-12'];
const BASE = '3-mo avg = average per month over Oct–Dec (includes this month)';

describe('threeMonthNote', () => {
  it('every month counted → just the definition', () => {
    expect(threeMonthNote({ months: MONTHS, averagedMonths: MONTHS, targetedMonths: MONTHS, monthlySale: 10 })).toBe(BASE);
  });

  it('a past month without a target → "Nov: no target"', () => {
    expect(threeMonthNote({ months: MONTHS, averagedMonths: ['2026-10', '2026-12'], targetedMonths: ['2026-10', '2026-12'], monthlySale: 10 }))
      .toBe(`${BASE} · only Oct, Dec counted (Nov: no target)`);
  });

  it('the CURRENT month has a target but no sales yet (early in the month) → "Dec: no sales against target yet"', () => {
    expect(threeMonthNote({ months: MONTHS, averagedMonths: ['2026-10', '2026-11'], targetedMonths: MONTHS, monthlySale: 10 }))
      .toBe(`${BASE} · only Oct, Nov counted (Dec: no sales against target yet)`);
  });

  it('mixed reasons, each per month: a past targeted month without sales → "no sales"; another → "no target"', () => {
    expect(threeMonthNote({ months: MONTHS, averagedMonths: ['2026-12'], targetedMonths: ['2026-10', '2026-12'], monthlySale: 10 }))
      .toBe(`${BASE} · only Dec counted (Oct: no sales against target; Nov: no target)`);
  });

  it('no sales anywhere (column says "No sales yet") → never "only … counted"; says which months\' targets were averaged', () => {
    const note = threeMonthNote({ months: MONTHS, averagedMonths: ['2026-10', '2026-12'], targetedMonths: ['2026-10', '2026-12'], monthlySale: null });
    expect(note).toBe(`${BASE} · no sales yet — target averaged over Oct, Dec (Nov: no target)`); // no "+X no target" line → no clause
    expect(note).not.toContain('counted');
    // The outlet card passes the flag explicitly.
    expect(threeMonthNote({ months: MONTHS, averagedMonths: ['2026-10', '2026-12'], targetedMonths: ['2026-10', '2026-12'], noSales: true }))
      .toBe(note);
  });

  it('no sales anywhere + a "+X no target" line → the note says that figure is averaged over the same months', () => {
    const withUntargeted = threeMonthNote({ months: MONTHS, averagedMonths: ['2026-10', '2026-12'], targetedMonths: ['2026-10', '2026-12'], monthlySale: null, monthlySaleUntargeted: 1200 });
    expect(withUntargeted).toBe(
      `${BASE} · no sales yet — target averaged over Oct, Dec (Nov: no target); the "no target" sales are averaged over the same months`,
    );
    // Returns (negative) are shown too → same clause.
    expect(threeMonthNote({ months: MONTHS, averagedMonths: ['2026-10'], monthlySale: null, monthlySaleUntargeted: -50 })).toContain('averaged over the same months');
    // The card's explicit "not shown" (rounds to nothing) wins over the non-zero default.
    expect(threeMonthNote({ months: MONTHS, averagedMonths: ['2026-10'], monthlySale: null, monthlySaleUntargeted: 0.001, untargetedShown: false })).not.toContain('same months');
    // Only the no-sales note gets the clause; a normal "counted" note is unchanged.
    expect(threeMonthNote({ months: MONTHS, averagedMonths: ['2026-10', '2026-12'], targetedMonths: ['2026-10', '2026-12'], monthlySale: 10, monthlySaleUntargeted: 1200 }))
      .toBe(`${BASE} · only Oct, Dec counted (Nov: no target)`);
  });

  it('older payload (no targetedMonths) → the previous combined wording', () => {
    expect(threeMonthNote({ months: MONTHS, averagedMonths: ['2026-10', '2026-12'], monthlySale: 10 }))
      .toBe(`${BASE} · only Oct, Dec counted — Nov had no target with sales`);
  });

  it('no window → null', () => {
    expect(threeMonthNote({})).toBeNull();
  });
});
