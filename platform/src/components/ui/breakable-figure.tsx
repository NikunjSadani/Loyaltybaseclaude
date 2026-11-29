import React from 'react';

/**
 * An EXACT figure that may wrap inside a narrow grid cell (round-10 F2): `<wbr>` break opportunities after each
 * digit-group comma and before a "/", so `₹12,34,56,789` wraps to two lines at 375 px instead of overflowing —
 * the digits are never shortened (the owner's rule is exact figures, never K/L/Cr in a card). The text content is
 * unchanged (a `<wbr>` adds no text), so copy / screen readers / tests read the plain figure.
 */
export function BreakableFigure({ text }: { text: string }) {
  const parts = text.split(/(?<=,)|(?=\/)/);
  return (
    <>
      {parts.map((p, i) => (
        <React.Fragment key={i}>
          {i > 0 && <wbr />}
          {p}
        </React.Fragment>
      ))}
    </>
  );
}

/** Classes for a figure cell in a 4-column comparison grid: may shrink (min-w-0), smaller below `sm`, tabular
 *  digits, and wraps only at the BreakableFigure opportunities (no mid-group breaks). */
export const FIGURE_CELL_CLASS = 'min-w-0 text-xs sm:text-sm font-bold text-gray-800 text-center tabular-nums leading-tight';
