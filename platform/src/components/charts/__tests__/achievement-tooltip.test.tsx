/// <reference types="vitest/globals" />
/** round-5 #9 — the chart tooltip uses the shared floored % and never shows a red 0% for "no sales yet". */
import React from 'react';
import { render, screen } from '@testing-library/react';
import { describe, it, expect } from 'vitest';
import { MonthlyTooltip } from '../achievement-chart';

const pay = (target: number, achieved: number | null) => [
  { color: '#ccc', name: 'Target', value: target },
  { color: '#0a0', name: 'Achieved', value: achieved },
];

describe('achievement chart tooltip', () => {
  it('floors the snapped % — 99.95 of 100 reads 99%, never 100%', () => {
    render(<MonthlyTooltip active payload={pay(100, 99.95)} label="Nov" unit="cases" />);
    expect(screen.getByTestId('chart-tooltip-pct').textContent).toBe('99% achievement');
  });
  it('a float-summed exactly-met month reads 100%', () => {
    render(<MonthlyTooltip active payload={pay(5.19, 2.07 + 3.12)} label="Nov" unit="cases" />);
    expect(screen.getByTestId('chart-tooltip-pct').textContent).toBe('100% achievement');
  });
  it('no sales data → neutral "No sales yet", no red 0%', () => {
    render(<MonthlyTooltip active payload={pay(100, null)} label="Nov" unit="cases" />);
    const el = screen.getByTestId('chart-tooltip-pct');
    expect(el.textContent).toBe('No sales yet');
    expect(el.innerHTML).not.toMatch(/red|0%/);
  });
  it('round-6 #2: values use the shared unit-aware formatters (₹ grouping, target ↑, achievement ↓, 0 → "—")', () => {
    render(<MonthlyTooltip active payload={[
      { color: '#ccc', name: 'Target', value: 66782.04 },
      { color: '#0a0', name: 'Achieved', value: 65999.1 },
    ]} label="Nov" unit="INR" />);
    expect(screen.getByText('₹66,783')).toBeInTheDocument();
    expect(screen.getByText('₹65,999')).toBeInTheDocument();
  });
  it('round-6 #2: volume 1 dp; null achievement → "No sales yet"; target 0 → "—"', () => {
    render(<MonthlyTooltip active payload={[
      { color: '#ccc', name: 'Target', value: 0 },
      { color: '#0a0', name: 'Achieved', value: null },
    ]} label="Nov" unit="Litre" />);
    expect(screen.getByText('—')).toBeInTheDocument();
    expect(screen.getAllByText('No sales yet').length).toBeGreaterThan(0);
  });
  it('round-7 #1: an exactly-met month shows the met PAIR (exact equal figures)', () => {
    render(<MonthlyTooltip active payload={[
      { color: '#ccc', name: 'Target', value: 66782.04 },
      { color: '#0a0', name: 'Achieved', value: 66782.04 },
    ]} label="Nov" unit="INR" />);
    expect(screen.getAllByText('₹66,782.04')).toHaveLength(2);
  });
});
