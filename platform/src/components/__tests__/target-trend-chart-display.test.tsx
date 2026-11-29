/// <reference types="vitest/globals" />
/** round-6 #2 — TargetTrendChart bar tooltips use the shared unit-aware target display rules. */
import React from 'react';
import { render, screen } from '@testing-library/react';
import { describe, it, expect } from 'vitest';
import { TargetTrendChart } from '../target-trend-chart';

describe('TargetTrendChart tooltips', () => {
  it('₹: full Indian grouping, target UP / achievement DOWN; target 0 → "—"; no data → "No sales yet"', () => {
    render(<TargetTrendChart unit="INR" trend={[
      { month: '2026-09', target: 66782.04, achieved: 65999.1 },
      { month: '2026-10', target: 0, achieved: 500 },
      { month: '2026-11', target: 100, achieved: null },
    ]} />);
    expect(screen.getByTestId('trend-target-2026-09').getAttribute('title')).toBe('Target ₹66,783');
    expect(screen.getByTestId('trend-achieved-2026-09').getAttribute('title')).toBe('Achieved ₹65,999');
    expect(screen.getByTestId('trend-target-2026-10').getAttribute('title')).toBe('Target —');
    expect(screen.getByTestId('trend-achieved-2026-11').getAttribute('title')).toBe('No sales yet');
  });
  it('volumes: 1 dp (target ↑ 150.3, achievement ↓ 12.5); counts whole', () => {
    const { unmount } = render(<TargetTrendChart unit="Litre" trend={[{ month: '2026-11', target: 150.25, achieved: 12.57 }]} />);
    expect(screen.getByTestId('trend-target-2026-11').getAttribute('title')).toBe('Target 150.3 Litre');
    expect(screen.getByTestId('trend-achieved-2026-11').getAttribute('title')).toBe('Achieved 12.5 Litre');
    unmount();
    render(<TargetTrendChart unit="lines" trend={[{ month: '2026-11', target: 10.2, achieved: 7.9 }]} />);
    expect(screen.getByTestId('trend-target-2026-11').getAttribute('title')).toBe('Target 11 lines');
    expect(screen.getByTestId('trend-achieved-2026-11').getAttribute('title')).toBe('Achieved 7 lines');
  });
  it('round-7 #1: an exactly-met month → bar titles are the exact equal pair', () => {
    render(<TargetTrendChart unit="INR" trend={[{ month: '2026-11', target: 66782.04, achieved: 66782.04 }]} />);
    expect(screen.getByTestId('trend-target-2026-11').getAttribute('title')).toBe('Target ₹66,782.04');
    expect(screen.getByTestId('trend-achieved-2026-11').getAttribute('title')).toBe('Achieved ₹66,782.04');
  });
});
