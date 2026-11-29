import { flooredTargetPct, isTargetMet, roundAchievedForDisplay, roundTargetForDisplay, snap6, toQuanta, unitQuantum } from './target-math';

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

  describe('round-10 F4: integer quanta (paise for ₹, thousandths otherwise)', () => {
    it('₹1,245.8 crore exactly met with 0.0002 of summation noise → met, 100%', () => {
      const t = 12_458_000_000;
      expect(isTargetMet(t - 0.0002, t, 'INR')).toBe(true);
      expect(flooredTargetPct(t - 0.0002, t, Infinity, 'INR')).toBe(100);
      // the same noise without a unit (thousandths) is still folded
      expect(isTargetMet(t - 0.0002, t)).toBe(true);
    });
    it('a genuinely float-summed crore total that is exact to the paisa is met', () => {
      let sum = 0;
      for (let i = 0; i < 20000; i++) sum += 622_900.01; // 20,000 × ₹6.229 lakh = ₹1,245.8 cr + noise
      const t = 622_900.01 * 20000;
      expect(Math.abs(sum - t)).toBeGreaterThan(0); // the noise is real
      expect(isTargetMet(sum, Math.round(t * 100) / 100, 'INR')).toBe(true);
    });
    it('₹10 crore − ₹40 → not met, 99%', () => {
      expect(isTargetMet(1e8 - 40, 1e8, 'INR')).toBe(false);
      expect(flooredTargetPct(1e8 - 40, 1e8, Infinity, 'INR')).toBe(99);
    });
    it('₹1 short of ₹1 crore → not met, 99%; one PAISA short → not met', () => {
      expect(isTargetMet(1e7 - 1, 1e7, 'INR')).toBe(false);
      expect(flooredTargetPct(1e7 - 1, 1e7, Infinity, 'INR')).toBe(99);
      expect(isTargetMet(1e7 - 0.01, 1e7, 'INR')).toBe(false);
    });
    it('1,999,999 / 2,000,000 → 99 (count); 0.001 short of a volume is short', () => {
      expect(flooredTargetPct(1_999_999, 2_000_000)).toBe(99);
      expect(isTargetMet(99.999, 100, 'L')).toBe(false);
      expect(isTargetMet(99.9996, 100, 'L')).toBe(true); // < half a thousandth = noise
    });
    it('whole ratios are exact: 2000/1000 → 200, 1.15/1 → 115, 0/1000 → 0, negative → 0', () => {
      expect(flooredTargetPct(2000, 1000, Infinity, 'INR')).toBe(200);
      expect(flooredTargetPct(1.15, 1)).toBe(115);
      expect(flooredTargetPct(0, 1000)).toBe(0);
      expect(flooredTargetPct(-50, 1000)).toBe(0);
      expect(flooredTargetPct(5, 0)).toBe(0);
      expect(flooredTargetPct(NaN, 10)).toBe(0);
    });
    it('quanta + display rounding at crore scale never drift', () => {
      expect(unitQuantum('INR')).toBe(100);
      expect(unitQuantum('cases')).toBe(1000);
      expect(toQuanta(12.57, 'L')).toBe(12570);
      expect(roundAchievedForDisplay(12.57, 'L')).toBe(12.5);
      expect(roundTargetForDisplay(150.25, 'L')).toBe(150.3);
      expect(roundTargetForDisplay(12_458_000_000.0001, 'INR')).toBe(12_458_000_000);
      expect(roundTargetForDisplay(66_782.04, 'INR')).toBe(66_783);
      expect(roundAchievedForDisplay(65_999.1, 'INR')).toBe(65_999);
    });
  });
});
