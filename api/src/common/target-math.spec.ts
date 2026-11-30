import { flooredTargetPct, isTargetMet, roundAchievedForDisplay, roundTargetForDisplay, snap6 } from './target-math';

describe('target-math (shared server-side met / % — round-3 #3)', () => {
  it('a float-summed exactly-met total is met and reads 100 (2.07 + 3.12 = 5.1899999… vs 5.19)', () => {
    const sum = 2.07 + 3.12;
    expect(sum).toBeLessThan(5.19); // the binary-noise trap
    expect(isTargetMet(sum, 5.19)).toBe(true);
    expect(flooredTargetPct(sum, 5.19)).toBe(100);
  });
  it('a REAL 3-dp shortfall stays short: 99.995 of 100 → 99, not met', () => {
    expect(isTargetMet(99.995, 100)).toBe(false);
    expect(flooredTargetPct(99.995, 100)).toBe(99);
  });
  it('floors, clamps at 0, caps; target ≤ 0 → 0 / not met', () => {
    expect(flooredTargetPct(66.67, 100)).toBe(66);
    expect(flooredTargetPct(-40, 100)).toBe(0);
    expect(flooredTargetPct(250, 100, 100)).toBe(100);
    expect(flooredTargetPct(5, 0)).toBe(0);
    expect(isTargetMet(5, 0)).toBe(false);
    expect(snap6(-0)).toBe(0);
  });
  it('round-4 #5: card rounding — achievement DOWN / target UP at the unit precision', () => {
    expect(roundAchievedForDisplay(65999.1, 'INR')).toBe(65999);
    expect(roundTargetForDisplay(66782.04, 'INR')).toBe(66783);
    expect(roundAchievedForDisplay(12.57, 'Litre')).toBe(12.5);
    expect(roundTargetForDisplay(150.25, 'Litre')).toBe(150.3);
    expect(roundAchievedForDisplay(7.9, 'lines')).toBe(7);
    expect(roundAchievedForDisplay(-1500.4, 'INR')).toBe(-1500); // toward zero
    expect(roundAchievedForDisplay(Math.round(105 * 0.7 * 10) / 10 / 1, '')).toBe(73); // unit-less = count
  });

  describe('round-11/12 — relative float-noise tolerance (eps = 1e-12 x max(1,|t|)); SAME table as the other helper', () => {
    // [achieved, target, unit (display only), met, pct]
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
    it.each(CASES)('%s of %s (%s) → met %s, %s%%', (a, t, _unit, met, pct) => {
      expect(isTargetMet(a, t)).toBe(met);
      expect(flooredTargetPct(a, t)).toBe(pct);
    });
    it('a real 20,000-term float sum equal to the target is met, 100%', () => {
      let sum = 0;
      for (let i = 0; i < 20000; i++) sum += 622_900.01;
      const t = 622_900.01 * 20000;
      expect(Math.abs(sum - t) / t).toBeLessThan(1e-12); // measured: ~3.0e-13 relative
      expect(isTargetMet(sum, t)).toBe(true);
      expect(flooredTargetPct(sum, t)).toBe(100);
    });
    it('a tiny target (0.0004) is a real target; rounds UP to one display step, never 0', () => {
      expect(isTargetMet(0.0004, 0.0004)).toBe(true);
      expect(isTargetMet(0.0003, 0.0004)).toBe(false);
      expect(flooredTargetPct(0.0002, 0.0004)).toBe(50);
      expect(roundTargetForDisplay(0.0004, 'L')).toBe(0.1);
      expect(roundTargetForDisplay(0.0004, 'lines')).toBe(1);
    });
    it('round-12 F1: display rounding floors achievements / ceils targets, never Math.round first (same as the UI)', () => {
      expect(roundAchievedForDisplay(99.995, 'INR')).toBe(99);
      expect(roundTargetForDisplay(100.004, 'INR')).toBe(101);
      expect(roundAchievedForDisplay(9.9995, 'L')).toBe(9.9);
      expect(roundTargetForDisplay(10.0004, 'L')).toBe(10.1);
      expect(roundAchievedForDisplay(9.9996, 'lines')).toBe(9);
      expect(roundAchievedForDisplay(12.6, 'L')).toBe(12.6);
      expect(roundTargetForDisplay(150.3, 'L')).toBe(150.3);
      expect(roundAchievedForDisplay(0.1 + 0.2, 'L')).toBe(0.3);
    });
    it('round-12 F3: nothing (or net returns) never meets a positive target, however tiny', () => {
      expect(isTargetMet(0, 1e-12)).toBe(false);
      expect(isTargetMet(-1, 10)).toBe(false);
      expect(flooredTargetPct(0, 1e-12)).toBe(0);
    });
    it('guards: no target / non-finite → 0; negative → 0; cap applies', () => {
      expect(flooredTargetPct(0, 1000)).toBe(0);
      expect(flooredTargetPct(-50, 1000)).toBe(0);
      expect(flooredTargetPct(5, 0)).toBe(0);
      expect(flooredTargetPct(NaN, 10)).toBe(0);
      expect(flooredTargetPct(300, 100, 100)).toBe(100);
    });
    it('display rounding (unit-based quanta) is unchanged at crore scale', () => {
      expect(roundAchievedForDisplay(12.57, 'L')).toBe(12.5);
      expect(roundTargetForDisplay(150.25, 'L')).toBe(150.3);
      expect(roundTargetForDisplay(12_458_000_000.0001, 'INR')).toBe(12_458_000_000);
      expect(roundTargetForDisplay(66_782.04, 'INR')).toBe(66_783);
      expect(roundAchievedForDisplay(65_999.1, 'INR')).toBe(65_999);
    });
  });
});
