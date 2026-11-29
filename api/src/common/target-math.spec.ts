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
});
