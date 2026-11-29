/// <reference types="vitest/globals" />
/**
 * round-10 F2 — exact crore figures wrap inside the 4-column comparison grids instead of overflowing at 375 px.
 */
import React from 'react';
import { render } from '@testing-library/react';
import { describe, it, expect } from 'vitest';
import { BreakableFigure, FIGURE_CELL_CLASS } from '../breakable-figure';

describe('BreakableFigure', () => {
  it('keeps the EXACT text and adds a break opportunity after every digit-group comma and before "/"', () => {
    const { container } = render(<div><BreakableFigure text="₹12,34,56,789" /></div>);
    const div = container.firstChild as HTMLElement;
    expect(div.textContent).toBe('₹12,34,56,789'); // never shortened (no K/L/Cr)
    expect(div.querySelectorAll('wbr')).toHaveLength(3);
    expect(div.innerHTML).toBe('₹12,<wbr>34,<wbr>56,<wbr>789');
    const pair = render(<div><BreakableFigure text="₹500/₹1,000" /></div>).container.firstChild as HTMLElement;
    expect(pair.innerHTML).toBe('₹500<wbr>/₹1,<wbr>000');
  });
  it('a figure cell may shrink in the grid, is smaller below sm, and uses tabular digits', () => {
    for (const c of ['min-w-0', 'text-xs', 'sm:text-sm', 'tabular-nums']) expect(FIGURE_CELL_CLASS.split(' ')).toContain(c);
  });
});
