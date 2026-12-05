// @vitest-environment node
/// <reference types="vitest/globals" />
/**
 * TD — target / achievement display rules (owner 2026-11-27, display-only, all tenants).
 */
import { describe, it, expect } from 'vitest';
import {
  fmtTarget, fmtAchieved, fmtTargetWithUnit, fmtAchievedWithUnit, fmtSoFar, displayPct, targetStatus, isTargetMet, formatTargetPair, formatPairLine,
} from '../target-display';

describe('TD1 — rounding: targets UP, achievements DOWN, Indian grouping', () => {
  it('rupee target 66,782.04 → ₹66,783; achievement 65,999.10 → ₹65,999', () => {
    expect(fmtTarget(66782.04, 'INR')).toBe('₹66,783');
    expect(fmtAchieved(65999.1, 'INR')).toBe('₹65,999');
  });
  it('whole values are unchanged; large values get lakh grouping', () => {
    expect(fmtTarget(100, 'INR')).toBe('₹100');
    expect(fmtAchieved(100, 'INR')).toBe('₹100');
    expect(fmtTarget(1234567.01, 'INR')).toBe('₹12,34,568');
    expect(fmtAchieved(1234567.99, 'INR')).toBe('₹12,34,567');
  });
  it('float noise never lifts a whole target (100.0000000001 → 100)', () => {
    expect(fmtTarget(0.1 + 0.2 + 99.7, 'INR')).toBe('₹100');
  });
  it('counts (lines / outlets / SKU): whole — target up, achievement down', () => {
    expect(fmtTarget(10.2, 'lines')).toBe('11');
    expect(fmtAchieved(9.9, 'lines')).toBe('9');
    expect(fmtTarget(10.2, 'outlets')).toBe('11');
    expect(fmtAchieved(9.9, 'SKU')).toBe('9');
    expect(fmtAchievedWithUnit(9.9, 'INR')).toBe('₹9');
  });
  it('volumes (Litre, L, cases, Kg…): up to 1 decimal, same up/down rule (owner #11)', () => {
    expect(fmtAchieved(12.5, 'L')).toBe('12.5');
    expect(fmtTarget(150.25, 'Litre')).toBe('150.3');
    expect(fmtAchieved(12.57, 'Litre')).toBe('12.5');
    expect(fmtTargetWithUnit(10.2, 'cases')).toBe('10.2 cases');
    expect(fmtAchievedWithUnit(9.99, 'cases')).toBe('9.9 cases');
    expect(fmtTarget(150, 'Kg')).toBe('150');
  });
  it('once ACHIEVED, both values show EXACTLY (up to 2 dp) so a met tile never reads short (owner #3)', () => {
    expect(fmtTarget(66782.04, 'INR', 66782.04)).toBe('₹66,782.04');
    expect(fmtAchieved(66782.04, 'INR', 66782.04)).toBe('₹66,782.04');
    expect(fmtAchieved(70000.5, 'INR', 66782.04)).toBe('₹70,000.5');
    expect(fmtTargetWithUnit(150.25, 'Litre', 150.25)).toBe('150.25 Litre');
    expect(fmtAchieved(500, 'INR', 500)).toBe('₹500');
    // still short → the rounded display, never exact
    expect(fmtTarget(66782.04, 'INR', 66782.03)).toBe('₹66,783');
    expect(fmtAchieved(66782.03, 'INR', 66782.04)).toBe('₹66,782');
  });
  it('negative achievement floors away from zero, sign before ₹', () => {
    // Negatives round TOWARD zero (re-audit #6): never "-₹1,501" / "-₹1 so far" for −1,500.40 / −0.40.
    expect(fmtAchieved(-1500.5, 'INR')).toBe('-₹1,500');
    expect(fmtAchieved(-1500.4, 'INR')).toBe('-₹1,500');
    expect(fmtAchieved(-0.001, 'INR')).toBe('₹0');
    expect(fmtSoFar(-0.4, 'INR')).toBe('₹0 so far');
    expect(fmtAchieved(-12.57, 'L')).toBe('-12.5');
    expect(fmtAchieved(-0, 'INR')).toBe('₹0');
  });
  it('null / non-finite → — (em dash, the one empty mark)', () => {
    expect(fmtTarget(null, 'INR')).toBe('—');
    expect(fmtAchieved(undefined, 'INR')).toBe('—');
    expect(fmtAchieved(NaN, 'cases')).toBe('—');
  });
  it('so far: rounded down at the unit precision; no data → —', () => {
    expect(fmtSoFar(2755.12, 'INR')).toBe('₹2,755 so far');
    expect(fmtSoFar(2755.12, 'cases')).toBe('2,755.1 cases so far');
    expect(fmtSoFar(null, 'INR')).toBe('—');
  });
});

describe('TD2 — % from exact values, floored, never 100 when short', () => {
  it('99.99% → 99; exact equality → 100; over → floored', () => {
    expect(displayPct(9999, 10000)).toBe(99);
    expect(displayPct(65999.1, 66782.04)).toBe(98);
    expect(displayPct(66782.04, 66782.04)).toBe(100);
    expect(displayPct(1.15, 1)).toBe(115);
    expect(displayPct(7, 8)).toBe(87);
  });
  it('a hair short of target is 99, never 100', () => {
    expect(displayPct(66782.03, 66782.04)).toBe(99);
  });
  it('no target / zero target → 0; negative achievement → clamped at 0; cap 999', () => {
    expect(displayPct(500, 0)).toBe(0);
    expect(displayPct(500, null)).toBe(0);
    expect(displayPct(-50, 1000)).toBe(0);
    expect(displayPct(100000, 1)).toBe(999);
  });
});

describe('TD3 — "to go" / "✓ Achieved" status', () => {
  it('short: ₹X to go = ceil(target − achievement)', () => {
    expect(targetStatus(66782.04, 65999.1, 'INR')).toEqual({ kind: 'short', toGo: 783, label: '₹783 to go' });
    expect(targetStatus(10873.87, 0, 'INR')).toMatchObject({ label: '₹10,874 to go' });
    expect(targetStatus(100, 99.99, 'INR')).toMatchObject({ label: '₹1 to go' });
  });
  it('exact equality → ✓ Achieved (no "over")', () => {
    expect(targetStatus(66782.04, 66782.04, 'INR')).toEqual({ kind: 'achieved', over: 0, label: '✓ Achieved' });
    expect(targetStatus(100, 100.5, 'INR')).toMatchObject({ label: '✓ Achieved' });
  });
  it('over by ≥ 1 → ✓ Achieved · +₹X over (X = floor)', () => {
    expect(targetStatus(100, 250.9, 'INR')).toEqual({ kind: 'achieved', over: 150, label: '✓ Achieved · +₹150 over' });
  });
  it('negative achievement: to go = ceil(target − achievement)', () => {
    expect(targetStatus(1000, -50.5, 'INR')).toMatchObject({ label: '₹1,051 to go' });
  });
  it('no target / target 0 → none', () => {
    expect(targetStatus(null, 500, 'INR')).toEqual({ kind: 'none' });
    expect(targetStatus(0, 500, 'INR')).toEqual({ kind: 'none' });
  });
  it('counts use the KPI unit, or plain "N to go" without one', () => {
    expect(targetStatus(10, 7, 'lines')).toMatchObject({ label: '3 lines to go' });
    expect(targetStatus(10.2, 7, '')).toMatchObject({ label: '4 to go' });
    expect(targetStatus(8, 12, 'SKU')).toMatchObject({ label: '✓ Achieved · +4 SKU over' });
  });
  it('singular unit for a count of 1: "1 case to go", "1 line to go"; abbreviations unchanged', () => {
    expect(targetStatus(10, 9, 'cases')).toMatchObject({ label: '1 case to go' });
    expect(targetStatus(10, 9.5, 'lines')).toMatchObject({ label: '1 line to go' });
    expect(targetStatus(10, 11, 'outlets')).toMatchObject({ label: '✓ Achieved · +1 outlet over' });
    expect(targetStatus(10, 8, 'cases')).toMatchObject({ label: '2 cases to go' });
    expect(targetStatus(10, 9, 'cs')).toMatchObject({ label: '1 cs to go' });
    expect(targetStatus(10, 9, 'SKU')).toMatchObject({ label: '1 SKU to go' });
  });
  it('volumes: "to go" = exact gap rounded UP at 1 decimal; over rounded DOWN at 1 decimal', () => {
    expect(targetStatus(150.25, 12.57, 'Litre')).toMatchObject({ label: '137.7 Litre to go' });
    expect(targetStatus(10, 9.96, 'L')).toMatchObject({ label: '0.1 L to go' });
    expect(targetStatus(10, 12.57, 'L')).toMatchObject({ label: '✓ Achieved · +2.5 L over' });
    expect(targetStatus(10, 10.05, 'L')).toMatchObject({ label: '✓ Achieved' });
  });
  it('no sales data (achieved null) → "No sales yet", never a "to go" line', () => {
    expect(targetStatus(1000, null, 'INR')).toEqual({ kind: 'noData', label: 'No sales yet' });
    expect(targetStatus(1000, undefined, 'cases')).toEqual({ kind: 'noData', label: 'No sales yet' });
    expect(targetStatus(null, null, 'INR')).toEqual({ kind: 'none' });
  });
  it('audit #1: RAW comparison — 99.995 L of 100 L is SHORT (99%, 0.1 L to go), never "✓ Achieved 100%"', () => {
    expect(targetStatus(100, 99.995, 'L')).toMatchObject({ kind: 'short', label: '0.1 L to go' });
    expect(displayPct(99.995, 100)).toBe(99);
    expect(fmtAchieved(99.995, 'L', 100)).toBe('99.9'); // short → rounded down, not the exact "100"
    expect(fmtTarget(100, 'L', 99.995)).toBe('100');
    // ₹: even a half-paisa real shortfall is short (round-11: relative float-noise tolerance only).
    expect(targetStatus(66782.04, 66782.035, 'INR')).toMatchObject({ kind: 'short', label: '₹1 to go' });
    expect(displayPct(66782.035, 66782.04)).toBe(99);
    expect(targetStatus(100, 100, 'L')).toMatchObject({ kind: 'achieved', label: '✓ Achieved' });
    expect(displayPct(100.001, 100)).toBe(100);
  });
  it('audit #9: explicit singular map — never "1 boxe" / "1 Kg" by stripping; unknown units unchanged', () => {
    expect(targetStatus(10, 9, 'boxes')).toMatchObject({ label: '1 box to go' });
    expect(targetStatus(10, 9, 'pouches')).toMatchObject({ label: '1 pouch to go' });
    expect(targetStatus(10, 9, 'Kgs')).toMatchObject({ label: '1 Kg to go' });
    expect(targetStatus(10, 9, 'Cases')).toMatchObject({ label: '1 Case to go' });
    expect(targetStatus(10, 9, 'glass')).toMatchObject({ label: '1 glass to go' });
    expect(targetStatus(10, 9, 'boxs')).toMatchObject({ label: '1 boxs to go' }); // unknown → unchanged
  });
  it('audit #9: count units (pcs, pieces, units, bills, stores, nos) are whole, case-insensitive + trimmed', () => {
    for (const u of ['pcs', ' Pieces ', 'UNITS', 'bills', 'Stores', 'NOS']) {
      expect(fmtTarget(10.2, u)).toBe('11');
      expect(fmtAchieved(9.9, u)).toBe('9');
    }
    expect(fmtTarget(10.2, 'cases')).toBe('10.2'); // cases stay a volume (1 dp) per owner
  });
  it('re-audit #1: a SUM of 2,000 one-decimal values that exactly meets the target reads met, not "0.1 L to go · 99%"', () => {
    let seed = 7;
    const rnd = () => { seed = (seed * 16807) % 2147483647; return seed / 2147483647; };
    let misses = 0;
    for (let sim = 0; sim < 200; sim++) {
      const vals = Array.from({ length: 2000 }, () => Math.round(rnd() * 1000) / 10); // 0.0 – 100.0, 1 dp
      const total = vals.reduce((a, b) => a + b, 0);                                   // float-summed
      const exactTotal = vals.reduce((a, b) => a + Math.round(b * 10), 0) / 10;        // the true total
      const st = targetStatus(exactTotal, total, 'L');
      if (st.kind !== 'achieved' || displayPct(total, exactTotal) !== 100
          || fmtAchieved(total, 'L', exactTotal) !== fmtTarget(exactTotal, 'L', total)) misses++;
    }
    expect(misses).toBe(0);
    // …while a REAL 3-dp shortfall is still short.
    expect(targetStatus(100, 99.995, 'L')).toMatchObject({ kind: 'short', label: '0.1 L to go' });
  });
  it('round-4 #4: exported isTargetMet = the API rule (snapped)', () => {
    expect(isTargetMet(2.07 + 3.12, 5.19)).toBe(true);
    expect(isTargetMet(99.995, 100)).toBe(false);
    expect(isTargetMet(null, 100)).toBe(false);
    expect(isTargetMet(5, 0)).toBe(false);
  });
  it('float noise: summed values that meet the target are achieved', () => {
    expect(targetStatus(0.3, 0.1 + 0.2, 'INR')).toMatchObject({ kind: 'achieved' });
  });
  it('round-7 #1: formatTargetPair — short → ach ↓ / target ↑; met → exact equal; no data / no target', () => {
    expect(formatTargetPair(65999.1, 66782.04, 'INR')).toEqual({ achieved: '₹65,999', target: '₹66,783' });
    expect(formatTargetPair(66782.04, 66782.04, 'INR')).toEqual({ achieved: '₹66,782.04', target: '₹66,782.04' });
    expect(formatTargetPair(12.57, 150.25, 'Litre')).toEqual({ achieved: '12.5 Litre', target: '150.3 Litre' });
    expect(formatTargetPair(null, 100, 'INR')).toEqual({ achieved: 'No sales yet', target: '₹100' });
    expect(formatTargetPair(500, 0, 'INR')).toEqual({ achieved: '₹500', target: '—' });
    expect(formatTargetPair(12.57, 150.25, 'Litre', { withUnit: false })).toEqual({ achieved: '12.5', target: '150.3' });
  });
});

describe('round-11/12 — relative float-noise tolerance (eps = 1e-12 x max(1,|t|)); SAME table as the other helper', () => {
  // [achieved, target, unit, met, pct]
  const CASES: Array<[number, number, string | undefined, boolean, number]> = [
    [9.9995, 10, 'L', false, 99],
    [9.9996, 10, 'L', false, 99],
    [99.995, 100, 'INR', false, 99],
    // round-12 F2: 0.0002 BELOW a ₹1,245.8 cr target exceeds the 1e-4 absolute cap → short (errs toward short)
    [12_458_000_000 - 0.0002, 12_458_000_000, 'INR', false, 99],
    [12_458_000_000 + 0.0002, 12_458_000_000, 'INR', true, 100],
    [1e8 - 40, 1e8, 'INR', false, 99],
    [1e7 - 1, 1e7, 'INR', false, 99],
    [1_999_999, 2_000_000, undefined, false, 99],
    [2.07 + 3.12, 5.19, 'L', true, 100],
    [2000, 1000, 'INR', true, 200],
    [1.15, 1, undefined, true, 115],
    // round-12 F2: the tolerance is capped at 1e-4 absolute — a huge target never absorbs a real paisa
    [12_450_000_000 - 0.01, 12_450_000_000, 'INR', false, 99],
    [1e15 - 500, 1e15, undefined, false, 99],
    // round-12: ₹1,245.8 cr − ₹1 and ₹100 cr − 1 paisa are REAL shortfalls (tolerance ≈ ₹0.012 / ₹0.001)
    [12_458_000_000 - 1, 12_458_000_000, 'INR', false, 99],
    [1e9 - 0.01, 1e9, 'INR', false, 99],
  ];
  it.each(CASES)('%s of %s (%s) → met %s, %s%%', (a, t, unit, met, pct) => {
    expect(isTargetMet(a, t)).toBe(met);
    expect(displayPct(a, t)).toBe(pct);
    // the verdict never depends on a unit argument: status agrees with or without one
    expect(targetStatus(t, a, unit).kind).toBe(met ? 'achieved' : 'short');
    expect(targetStatus(t, a).kind).toBe(met ? 'achieved' : 'short');
  });
  it('a real 20,000-term float sum equal to the target is met, 100%', () => {
    let sum = 0;
    for (let i = 0; i < 20000; i++) sum += 622_900.01;
    const t = 622_900.01 * 20000;
    expect(Math.abs(sum - t) / t).toBeLessThan(1e-12); // measured: ~3.0e-13 relative
    expect(isTargetMet(sum, t)).toBe(true);
    expect(displayPct(sum, t)).toBe(100);
  });
  it('round-12 F1: a short pair is DISPLAYED short — achievement floored, target ceiled, never Math.round first', () => {
    const pair = (a: number, t: number, u?: string) => formatTargetPair(a, t, u, { withUnit: false });
    expect(pair(99.995, 100, 'INR')).toEqual({ achieved: '₹99', target: '₹100' });
    expect(pair(100, 100.004, 'INR')).toEqual({ achieved: '₹100', target: '₹101' });
    expect(pair(9.9995, 10, 'L')).toEqual({ achieved: '9.9', target: '10' });
    expect(pair(10, 10.0004, 'L')).toEqual({ achieved: '10', target: '10.1' });
    expect(pair(9.9996, 10, 'lines')).toEqual({ achieved: '9', target: '10' });
    expect(fmtAchieved(12.6, 'L')).toBe('12.6'); // 12.6 x 10 = 125.99999999999999 never drops a step
    expect(fmtTarget(150.3, 'L')).toBe('150.3'); // 150.3 x 10 = 1503.0000000000002 never lifts a step
    // exactly-equal sums with float noise → equal figures AND met
    expect(isTargetMet(0.1 + 0.2, 0.3)).toBe(true);
    expect(pair(0.1 + 0.2, 0.3, 'L')).toEqual({ achieved: '0.3', target: '0.3' });
    let sum = 0;
    for (let i = 0; i < 20000; i++) sum += 622_900.01;
    const t = 622_900.01 * 20000;
    expect(isTargetMet(sum, t)).toBe(true);
    expect(pair(sum, t, 'INR').achieved).toBe(pair(sum, t, 'INR').target);
  });

  it('short → still a non-zero "to go" (one display step)', () => {
    expect(targetStatus(10, 9.9995, 'L')).toMatchObject({ kind: 'short', label: '0.1 L to go' });
    expect(targetStatus(100, 99.995, 'INR')).toMatchObject({ kind: 'short', label: '₹1 to go' });
    expect(targetStatus(1e7, 1e7 - 1, 'INR')).toMatchObject({ kind: 'short', label: '₹1 to go' });
  });
  it('a tiny target (0.0004) is a REAL target: never "—", status not none, rounds UP to one step', () => {
    expect(targetStatus(0.0004, 0, 'L').kind).toBe('short');
    expect(fmtTarget(0.0004, 'L')).toBe('0.1');
    expect(fmtTarget(0.0004, 'cases')).not.toBe('—');
    expect(displayPct(0.0002, 0.0004)).toBe(50);
    expect(isTargetMet(0.0004, 0.0004)).toBe(true);
  });
  it('round-12 F3: nothing (or net returns) never meets a positive target, however tiny', () => {
    expect(isTargetMet(0, 1e-12)).toBe(false);
    expect(isTargetMet(-1, 10)).toBe(false);
    expect(displayPct(0, 1e-12)).toBe(0);
    expect(targetStatus(1e-12, 0, 'L').kind).toBe('short');
  });
  it('display rounding is unchanged: crore figures exact, volumes 1 dp', () => {
    expect(fmtTarget(12_458_000_000.0001, 'INR')).toBe('₹12,45,80,00,000');
    expect(fmtAchieved(12.57, 'L')).toBe('12.5');
    expect(fmtTarget(150.25, 'L')).toBe('150.3');
  });
});

describe('staging A1/B1 — formatPairLine never says "target —" or "/—"', () => {
  it('target > 0 + no data → "No sales yet · target X"; no target + no data → "—"; data + no target → "so far"', () => {
    expect(formatPairLine(null, 1000, 'INR')).toBe('No sales yet · target ₹1,000');
    expect(formatPairLine(null, null, 'INR')).toBe('—');
    expect(formatPairLine(null, 0, 'INR')).toBe('—');
    expect(formatPairLine(undefined, undefined, 'cases')).toBe('—');
    expect(formatPairLine(8640.7, null, 'INR')).toBe('₹8,640 so far');
    expect(formatPairLine(8640.7, 0, 'INR')).toBe('₹8,640 so far');
    expect(formatPairLine(12.57, null, 'cases')).toBe('12.5 cases so far');
    expect(formatPairLine(500, 1000, 'INR')).toBe('₹500/₹1,000');
  });
});
