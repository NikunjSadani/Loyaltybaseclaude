// @vitest-environment node
/// <reference types="vitest/globals" />
import { describe, it, expect } from 'vitest';
import { scratchedFraction, SCRATCH_REVEAL_THRESHOLD } from '../scratch-canvas-maths';
import { gradientStyle, DEFAULT_GRADIENT } from '../../../app/sc/[token]/theme';
import { formatRupees } from '../scratch-public-api';

function rgba(w: number, h: number, clearIf: (x: number, y: number) => boolean): Uint8ClampedArray {
  const d = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) d[(y * w + x) * 4 + 3] = clearIf(x, y) ? 0 : 255;
  return d;
}

describe('scratchedFraction (sampled every 8 px)', () => {
  it('0 for an untouched surface, 1 for a fully cleared one', () => {
    expect(scratchedFraction(rgba(64, 64, () => false), 64, 64)).toBe(0);
    expect(scratchedFraction(rgba(64, 64, () => true), 64, 64)).toBe(1);
  });
  it('≈ the cleared share', () => {
    const f = scratchedFraction(rgba(80, 80, (x) => x < 40), 80, 80);
    expect(f).toBeCloseTo(0.5, 1);
  });
  it('threshold is 30 %', () => {
    expect(SCRATCH_REVEAL_THRESHOLD).toBe(0.3);
  });
  it('degenerate canvas ⇒ 0', () => {
    expect(scratchedFraction(new Uint8ClampedArray(0), 0, 0)).toBe(0);
  });
});

describe('gradientStyle (D23)', () => {
  it('uses the campaign colours', () => {
    expect(gradientStyle({ from: '#112233', to: '#445566' }).background).toBe('linear-gradient(135deg, #112233 0%, #445566 100%)');
  });
  it('falls back to pink → lavender for anything that is not #RRGGBB (no CSS injection)', () => {
    const d = `linear-gradient(135deg, ${DEFAULT_GRADIENT.from} 0%, ${DEFAULT_GRADIENT.to} 100%)`;
    expect(gradientStyle({ from: 'red;}body{x', to: '#445566' }).background).toBe(d);
    expect(gradientStyle(undefined).background).toBe(d);
  });
});

describe('formatRupees', () => {
  it('whole rupees in Indian grouping', () => {
    expect(formatRupees(50000)).toBe('₹500');
    expect(formatRupees(2050000)).toBe('₹20,500');
    expect(formatRupees(12345)).toBe('₹123.45');
  });
});
