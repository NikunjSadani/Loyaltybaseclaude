'use client';

/**
 * A plain-English definition shown on HOVER, on keyboard FOCUS and on TAP / click (mobile) — an accessible tooltip,
 * not a `title` attribute. The trigger is a real <button> (reachable by Tab) whose `aria-describedby` points at the
 * definition, so a screen reader reads it with the control even while it is visually hidden.
 *
 * Behaviour (WCAG 1.4.13 — dismissible, persistent, hoverable):
 *   - ONE tooltip open at a time: opening one (hover / focus / tap) closes every other, pinned ones included;
 *   - Escape anywhere closes an open tooltip (hover-opened too) — a document listener while it is open;
 *   - a tap / click pins it open until the next tap on it, Escape, a tap outside, or another tooltip opening;
 *   - it never leaves the viewport: it is shifted left (and clamped at the left edge) so a right-hand card on a
 *     2-column phone grid or the right-most desktop card never widens the page.
 *
 * Used by the Same-store growth bridge bars and direction cards; the text comes from the backend `definitions`
 * (the same strings the Excel carries), never re-written here.
 */
import React, { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from 'react';

/** Fired on `document` when a tooltip opens (detail = its id) — every other open tooltip closes. */
export const TOOLTIP_OPEN_EVENT = 'lb:definition-tooltip-open';
/** Tooltip width: Tailwind w-72 (18rem = 288px), never wider than 85% of the viewport. */
export const TOOLTIP_MAX_PX = 288;
/** Gap kept between the tooltip and the viewport edges. */
export const VIEWPORT_MARGIN_PX = 8;

/**
 * Horizontal offset (px, relative to the trigger's left edge) that keeps a tooltip of the given width inside the
 * viewport: 0 when it fits; shifted left when it would cross the right edge; never past the left edge.
 */
export function tooltipShift(triggerLeft: number, viewportWidth: number, tipWidth: number, margin = VIEWPORT_MARGIN_PX): number {
  let shift = 0;
  const overflowRight = triggerLeft + tipWidth - (viewportWidth - margin);
  if (overflowRight > 0) shift = -overflowRight;
  if (triggerLeft + shift < margin) shift = margin - triggerLeft;
  return Math.round(shift);
}

export function DefinitionTooltip({
  definition,
  children,
  className = '',
  testId,
}: {
  /** The definition; empty / null → the children render as-is (no tooltip, no button). */
  definition: string | null | undefined;
  children: React.ReactNode;
  /** Classes for the trigger button (layout of the children). */
  className?: string;
  /** `<testId>` on the trigger, `<testId>-tip` on the tooltip. */
  testId?: string;
}) {
  const id = useId();
  const [open, setOpen] = useState(false);
  const [pinned, setPinned] = useState(false);
  const [shift, setShift] = useState(0);
  const wrapRef = useRef<HTMLDivElement>(null);

  const close = useCallback(() => {
    setOpen(false);
    setPinned(false);
  }, []);
  const show = useCallback(() => {
    setOpen(true);
    if (typeof document !== 'undefined') document.dispatchEvent(new CustomEvent(TOOLTIP_OPEN_EVENT, { detail: id }));
  }, [id]);

  // While open: another tooltip opening, Escape anywhere, or a tap outside closes this one.
  useEffect(() => {
    if (!open) return;
    const onOther = (e: Event) => { if ((e as CustomEvent<string>).detail !== id) close(); };
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') close(); };
    const onDown = (e: Event) => { if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) close(); };
    document.addEventListener(TOOLTIP_OPEN_EVENT, onOther);
    document.addEventListener('keydown', onKey);
    document.addEventListener('pointerdown', onDown);
    return () => {
      document.removeEventListener(TOOLTIP_OPEN_EVENT, onOther);
      document.removeEventListener('keydown', onKey);
      document.removeEventListener('pointerdown', onDown);
    };
  }, [open, id, close]);

  // Keep it inside the viewport (measured each time it opens).
  useLayoutEffect(() => {
    if (!open || !wrapRef.current || typeof window === 'undefined') return;
    const vw = window.innerWidth || document.documentElement.clientWidth || 0;
    if (!vw) return;
    const tipWidth = Math.min(TOOLTIP_MAX_PX, vw * 0.85);
    setShift(tooltipShift(wrapRef.current.getBoundingClientRect().left, vw, tipWidth));
  }, [open]);

  const text = typeof definition === 'string' ? definition.trim() : '';
  if (!text) return <div className={className}>{children}</div>;

  return (
    <div
      ref={wrapRef}
      className="relative"
      onMouseEnter={show}
      onMouseLeave={() => { if (!pinned) setOpen(false); }}
    >
      <button
        type="button"
        aria-describedby={id}
        data-testid={testId}
        className={`cursor-help focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--brand-primary)] ${className}`}
        onFocus={show}
        onBlur={() => { if (!pinned) setOpen(false); }}
        onClick={() => {
          if (pinned) close();
          else {
            setPinned(true);
            show();
          }
        }}
      >
        {children}
      </button>
      <div
        id={id}
        role="tooltip"
        hidden={!open}
        data-testid={testId ? `${testId}-tip` : undefined}
        style={{ left: shift }}
        className="absolute top-full z-20 mt-1 w-72 max-w-[85vw] rounded-lg border border-gray-200 bg-white px-3 py-2 text-left text-[11px] font-normal leading-snug text-gray-700 shadow-lg"
      >
        {text}
      </div>
    </div>
  );
}

export default DefinitionTooltip;
