// @vitest-environment node
/// <reference types="vitest/globals" />
/**
 * Outlet-page gradient readability (UI/UX audit H): any saved gradient keeps the text on it readable.
 * Run: npx vitest run "src/app/sc/[token]/__tests__/theme.test.ts"
 */
import { describe, it, expect } from 'vitest';
import { DEFAULT_GRADIENT, MIN_TEXT_CONTRAST, contrastRatio, gradientReadability, gradientStyle, safeGradient } from '../theme';

describe('outlet gradient theme', () => {
  it('only #RRGGBB reaches the CSS; anything else is the default gradient', () => {
    expect(gradientStyle({ from: 'red', to: '#000000' }).background).toContain(DEFAULT_GRADIENT.from);
    expect(gradientStyle({ from: '#112233', to: '#445566' }).background).toContain('#112233');
    expect(safeGradient(null)).toEqual(DEFAULT_GRADIENT);
  });

  it('contrast ratio follows WCAG (black on white = 21)', () => {
    expect(contrastRatio('#000000', '#FFFFFF')).toBeCloseTo(21, 1);
  });

  it('light gradient (the default) ⇒ dark text, readable', () => {
    const r = gradientReadability(DEFAULT_GRADIENT);
    expect(r.tone).toBe('dark');
    expect(r.ratio).toBeGreaterThanOrEqual(MIN_TEXT_CONTRAST);
  });

  it('dark gradient ⇒ white text', () => {
    const r = gradientReadability({ from: '#1A237E', to: '#4A148C' });
    expect(r.tone).toBe('light');
    expect(r.ratio).toBeGreaterThanOrEqual(MIN_TEXT_CONTRAST);
  });

  it('the old dark red → purple default is flagged as hard to read', () => {
    const r = gradientReadability({ from: '#E53935', to: '#8E24AA' });
    expect(r.tone).toBe('light');
    expect(r.ratio).toBeLessThan(MIN_TEXT_CONTRAST);
  });
});
