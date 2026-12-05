/// <reference types="vitest/globals" />
/**
 * DefinitionTooltip (Same-store growth bars + cards): stays inside the viewport, only one open at a time, Escape
 * closes any open one (hover-opened too). Also the bridge bar clamp (left + width ≤ 100).
 */
import React from 'react';
import { render, screen, fireEvent } from '@testing-library/react';
import { describe, it, expect, afterEach, vi } from 'vitest';
import { DefinitionTooltip, tooltipShift, TOOLTIP_MAX_PX } from '../DefinitionTooltip';
import { bridgeGeometry, buildBridgeRows } from '../SameStoreBridgeChart';

const ORIGINAL_WIDTH = window.innerWidth;
afterEach(() => {
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: ORIGINAL_WIDTH });
  vi.restoreAllMocks();
});

function three() {
  return render(
    <div>
      <DefinitionTooltip definition="Def A" testId="a"><span>A</span></DefinitionTooltip>
      <DefinitionTooltip definition="Def B" testId="b"><span>B</span></DefinitionTooltip>
      <DefinitionTooltip definition="Def C" testId="c"><span>C</span></DefinitionTooltip>
    </div>,
  );
}

describe('DefinitionTooltip — viewport', () => {
  it('tooltipShift: 0 when it fits; shifted left near the right edge; never past the left edge', () => {
    expect(tooltipShift(10, 1200, 288)).toBe(0);
    expect(tooltipShift(1000, 1200, 288)).toBe(-(1000 + 288 - 1192)); // −96
    expect(tooltipShift(200, 375, 288)).toBe(-(200 + 288 - 367)); // phone, right-hand card: −121
    expect(tooltipShift(2, 300, 255)).toBe(6); // clamped to the left margin
  });

  it('a right-hand card on a phone opens shifted left so it ends inside the viewport', () => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 375 });
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({
      left: 200, right: 360, top: 0, bottom: 40, width: 160, height: 40, x: 200, y: 0, toJSON: () => ({}),
    } as DOMRect);
    render(<DefinitionTooltip definition="Lost = …" testId="card"><span>Lost</span></DefinitionTooltip>);
    fireEvent.focus(screen.getByTestId('card'));
    const tip = screen.getByTestId('card-tip');
    expect(tip).toBeVisible();
    const width = Math.min(TOOLTIP_MAX_PX, 375 * 0.85);
    const left = parseFloat(tip.style.left);
    expect(200 + left + width).toBeLessThanOrEqual(375 - 8);
    expect(200 + left).toBeGreaterThanOrEqual(8);
  });

  it('a left-side trigger is not shifted', () => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1280 });
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({
      left: 40, right: 200, top: 0, bottom: 40, width: 160, height: 40, x: 40, y: 0, toJSON: () => ({}),
    } as DOMRect);
    render(<DefinitionTooltip definition="Growing = …" testId="g"><span>Growing</span></DefinitionTooltip>);
    fireEvent.mouseEnter(screen.getByTestId('g').parentElement!);
    expect(screen.getByTestId('g-tip').style.left).toBe('0px');
  });
});

describe('DefinitionTooltip — one at a time + Escape (WCAG 1.4.13)', () => {
  it('opening another (hover, focus or tap) closes the open one — a pinned one too', () => {
    three();
    fireEvent.click(screen.getByTestId('a')); // pinned
    expect(screen.getByTestId('a-tip')).toBeVisible();
    fireEvent.focus(screen.getByTestId('b')); // focus moves to another trigger
    expect(screen.getByTestId('b-tip')).toBeVisible();
    expect(screen.getByTestId('a-tip')).not.toBeVisible();
    fireEvent.mouseEnter(screen.getByTestId('c').parentElement!);
    expect(screen.getByTestId('c-tip')).toBeVisible();
    expect(screen.getByTestId('b-tip')).not.toBeVisible();
    expect(screen.getAllByRole('tooltip', { hidden: true }).filter((t) => !t.hidden)).toHaveLength(1);
  });

  it('Escape anywhere closes a hover-opened tooltip, and a pinned one', () => {
    three();
    fireEvent.mouseEnter(screen.getByTestId('a').parentElement!);
    expect(screen.getByTestId('a-tip')).toBeVisible();
    fireEvent.keyDown(document.body, { key: 'Escape' }); // focus is NOT on the trigger
    expect(screen.getByTestId('a-tip')).not.toBeVisible();
    fireEvent.click(screen.getByTestId('b'));
    expect(screen.getByTestId('b-tip')).toBeVisible();
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.getByTestId('b-tip')).not.toBeVisible();
  });

  it('a tap outside closes a pinned tooltip', () => {
    three();
    fireEvent.click(screen.getByTestId('a'));
    fireEvent.pointerDown(document.body);
    expect(screen.getByTestId('a-tip')).not.toBeVisible();
  });
});

describe('bridgeGeometry clamp', () => {
  it('a tiny step at the far right keeps left + width ≤ 100', () => {
    const rows = buildBridgeRows(
      [
        { key: 'P', label: 'P', value: 1_000_000, total: true },
        { key: 'N', label: 'N', value: 1, total: false }, // runs to the very top of the scale; sliver width 0.6
        { key: 'C', label: 'C', value: 1_000_001, total: true },
      ],
      'INR',
    );
    for (const g of bridgeGeometry(rows)) {
      expect(g.left + g.width).toBeLessThanOrEqual(100 + 1e-9);
      expect(g.left).toBeGreaterThanOrEqual(0);
    }
    expect(bridgeGeometry(rows)[1].width).toBe(0.6);
  });
});
