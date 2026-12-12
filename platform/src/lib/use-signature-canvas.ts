'use client';

/* ─── useSignatureCanvas — the ONE draw-to-sign input engine for every signature pad ──────────────────────────────
 *
 * Why (prod, Bajaj, 2026-12-12): a field rep on an Android phone could not draw the outlet owner's signature — the pad
 * stayed blank. The pads used React `onTouchStart/onTouchMove` + mouse props and called `e.preventDefault()`, but React
 * registers touch listeners as PASSIVE, so that preventDefault is ignored; only CSS `touch-action: none` kept the page
 * from claiming the gesture, which some Android WebViews / the installed TWA do not honour reliably (the browser starts
 * a scroll / pull-to-refresh and fires `touchcancel`/`pointercancel`, so no ink lands).
 *
 * Design (industry standard — szimek `signature_pad`):
 *  - POINTER EVENTS when `window.PointerEvent` exists. One code path for finger, pen and mouse. Only the PRIMARY pointer
 *    starts a stroke (`isPrimary`), the mouse only with the left button; while a stroke is active every event of a
 *    different `pointerId` (second finger / palm) is ignored. `setPointerCapture` on down so moves outside the canvas
 *    keep tracking and `pointerup` always arrives; `pointercancel` / `lostpointercapture` end the stroke.
 *    `getCoalescedEvents()` (when present) draws every intermediate sample for smoother fast strokes.
 *  - ALL listeners are attached NATIVELY (`addEventListener`, `{ passive: false }`) through a callback ref — not React
 *    props — so `preventDefault()` is honoured and the listeners follow the canvas when a step mounts/unmounts it.
 *  - Belt and braces for older WebViews / TWA: non-passive native `touchstart`/`touchmove` listeners that ONLY call
 *    `preventDefault()` (no drawing — the pointer path draws, so nothing is drawn twice). CSS `touch-none` stays too.
 *  - Those preventDefaults also suppress the tap's compat mousedown/click, so a focused input would no longer blur:
 *    a stroke start blurs a focused input/textarea/select/contenteditable itself (keyboard closes before signing).
 *  - FALLBACK when `PointerEvent` is missing: the previous touch + mouse handlers (now also native + non-passive).
 *    A touch `preventDefault()` on touchstart suppresses the compatibility mouse events, so no double stroke there.
 *
 * Behaviour every pad keeps (SIG-1 / SIG-2):
 *  - SIG-1: the bitmap is a fixed size stretched by CSS, so the point is mapped from CSS px into bitmap px per axis
 *    (`canvas.width / rect.width`, `canvas.height / rect.height`) — coordinates only, never the context.
 *  - SIG-2: drawing state lives in refs (never React state), `onStrokeStart` fires once per stroke (the KYC page pins
 *    its height there), and `onStrokeEnd(drew)` reports whether the stroke laid ink — parents flip "inked" THEN, never
 *    mid-stroke. A tap without movement is not ink.
 */

import { useCallback, useLayoutEffect, useRef, type RefObject } from 'react';

export interface SignatureStrokeStyle {
  color: string;
  width: number;
  /** Omit to leave the context's default cap. */
  cap?: CanvasLineCap;
  /** true = keep extending one path and re-stroke it (the scheme-enroll pad's original look); false (default) =
   *  stroke each segment on its own (the KYC pads' look). */
  continuousPath?: boolean;
}

export interface UseSignatureCanvasOptions {
  /** Optional object ref kept in sync with the canvas (pages read it for export / blank checks). */
  canvasRef?: RefObject<HTMLCanvasElement | null>;
  style: SignatureStrokeStyle;
  /** A stroke begins (once per stroke). */
  onStrokeStart?: () => void;
  /** The first segment of a stroke was drawn (fires once per stroke). */
  onFirstSegment?: () => void;
  /** The stroke ended (up / cancel / capture lost / mouse leave); `drew` = it laid at least one segment. */
  onStrokeEnd?: (drew: boolean) => void;
}

export interface UseSignatureCanvasResult {
  /** Attach as the canvas's `ref`. Stable across renders. */
  ref: (node: HTMLCanvasElement | null) => (() => void) | void;
  /** A stroke is in progress. */
  drawingRef: RefObject<boolean>;
  /** The in-progress stroke has drawn at least one segment. */
  strokeDrewRef: RefObject<boolean>;
}

type Pt = { x: number; y: number };

/** CSS-px client point → bitmap px (SIG-1). Exported for tests. */
export function toBitmapPoint(canvas: HTMLCanvasElement, clientX: number, clientY: number): Pt {
  const rect = canvas.getBoundingClientRect();
  const sx = rect.width ? canvas.width / rect.width : 1;
  const sy = rect.height ? canvas.height / rect.height : 1;
  return { x: (clientX - rect.left) * sx, y: (clientY - rect.top) * sy };
}

/** A stroke's preventDefault (pointerdown / touchstart) suppresses the compat mousedown + click, so a focused form field
 *  would NOT blur when the rep taps the pad: the soft keyboard stays open over the pad and its later close shifts the
 *  viewport mid-signing (the SIG-2 jump). Blur a focused text-entry field ourselves when a stroke begins. */
function blurFocusedField(canvas: HTMLCanvasElement) {
  if (typeof document === 'undefined') return;
  const a = document.activeElement;
  if (!a || a === canvas || !(a instanceof HTMLElement)) return;
  if (a.matches('input, textarea, select') || a.isContentEditable || a.getAttribute('contenteditable') === 'true') a.blur();
}

export function useSignatureCanvas(options: UseSignatureCanvasOptions): UseSignatureCanvasResult {
  // Latest options, read at event time — the native listeners are attached once per canvas node.
  const optsRef = useRef(options);
  useLayoutEffect(() => { optsRef.current = options; });

  const drawingRef = useRef(false);
  const strokeDrewRef = useRef(false);
  const activePointerRef = useRef<number | null>(null);

  const ref = useCallback((canvas: HTMLCanvasElement | null) => {
    const ext = optsRef.current.canvasRef;
    if (ext) (ext as { current: HTMLCanvasElement | null }).current = canvas;
    if (!canvas) return;

    const ctxOf = () => canvas.getContext('2d');

    const begin = (clientX: number, clientY: number): boolean => {
      const ctx = ctxOf();
      if (!ctx) return false;
      optsRef.current.onStrokeStart?.();
      blurFocusedField(canvas);
      drawingRef.current = true;
      strokeDrewRef.current = false;
      const p = toBitmapPoint(canvas, clientX, clientY);
      ctx.beginPath();
      ctx.moveTo(p.x, p.y);
      return true;
    };

    /** Draw one move's samples (several when coalesced). Segment mode strokes each sample on its own; continuous-path
     *  mode extends the path through every sample and re-strokes it ONCE per move (not once per sample). */
    const segment = (samples: Array<{ clientX: number; clientY: number }>) => {
      if (!drawingRef.current || samples.length === 0) return;
      const ctx = ctxOf();
      if (!ctx) return;
      const { style } = optsRef.current;
      ctx.lineWidth = style.width;
      if (style.cap) ctx.lineCap = style.cap;
      ctx.strokeStyle = style.color;
      for (const s of samples) {
        const p = toBitmapPoint(canvas, s.clientX, s.clientY);
        ctx.lineTo(p.x, p.y);
        if (!style.continuousPath) {
          ctx.stroke();
          ctx.beginPath();
          ctx.moveTo(p.x, p.y);
        }
      }
      if (style.continuousPath) ctx.stroke();
      if (!strokeDrewRef.current) {
        strokeDrewRef.current = true;
        optsRef.current.onFirstSegment?.();
      }
    };

    const finish = () => {
      if (!drawingRef.current) return;
      const drew = strokeDrewRef.current;
      drawingRef.current = false;
      strokeDrewRef.current = false;
      activePointerRef.current = null;
      optsRef.current.onStrokeEnd?.(drew);
    };

    const usePointer = typeof window !== 'undefined' && typeof window.PointerEvent === 'function';
    const nonPassive: AddEventListenerOptions = { passive: false };
    const listeners: Array<[string, EventListener, AddEventListenerOptions | undefined]> = [];
    const on = <E extends Event>(type: string, fn: (e: E) => void, opts?: AddEventListenerOptions) => {
      listeners.push([type, fn as EventListener, opts]);
      canvas.addEventListener(type, fn as EventListener, opts);
    };

    if (usePointer) {
      on<PointerEvent>('pointerdown', (e) => {
        // The SAME pointer pressing again means its up was lost (never delivered): close that stroke, start fresh —
        // otherwise the pad would stay stuck "drawing" and ignore every later stroke.
        if (drawingRef.current && e.pointerId === activePointerRef.current) finish();
        // Second finger / palm (non-primary) or any other pointer while a stroke is active: ignore.
        if (drawingRef.current || activePointerRef.current !== null) return;
        if (!e.isPrimary) return;
        // Mouse: left button only. Pen: tip contact only — the eraser (button 5 / buttons bit 32) and barrel button
        // never draw. Touch always reports button 0.
        if (e.button !== 0 || (e.buttons & 32) !== 0) return;
        e.preventDefault(); // no text selection / compat mouse events
        if (!begin(e.clientX, e.clientY)) return;
        activePointerRef.current = e.pointerId;
        try { canvas.setPointerCapture?.(e.pointerId); } catch { /* capture unsupported — up still ends on canvas */ }
      }, nonPassive);
      on<PointerEvent>('pointermove', (e) => {
        if (!drawingRef.current || e.pointerId !== activePointerRef.current) return;
        e.preventDefault();
        const coalesced = typeof e.getCoalescedEvents === 'function' ? e.getCoalescedEvents() : [];
        segment(coalesced.length > 0 ? coalesced : [e]);
      }, nonPassive);
      const endPointer = (e: PointerEvent) => {
        if (e.pointerId !== activePointerRef.current) return;
        try {
          if (canvas.hasPointerCapture?.(e.pointerId)) canvas.releasePointerCapture(e.pointerId);
        } catch { /* already released */ }
        finish();
      };
      on<PointerEvent>('pointerup', endPointer);
      on<PointerEvent>('pointercancel', endPointer);
      on<PointerEvent>('lostpointercapture', endPointer);
      // Older WebViews / TWA: stop the browser claiming the touch for scroll / pull-to-refresh. No drawing here.
      const blockTouch = (e: TouchEvent) => { if (e.cancelable) e.preventDefault(); };
      on<TouchEvent>('touchstart', blockTouch, nonPassive);
      on<TouchEvent>('touchmove', blockTouch, nonPassive);
    } else {
      // Fallback: no Pointer Events — touch + mouse, native and non-passive.
      on<TouchEvent>('touchstart', (e) => {
        if (e.cancelable) e.preventDefault();
        // A second finger / palm while a stroke is in progress is ignored (it must not reset the stroke).
        if (drawingRef.current || e.touches.length > 1 || e.touches.length === 0) return;
        begin(e.touches[0].clientX, e.touches[0].clientY);
      }, nonPassive);
      on<TouchEvent>('touchmove', (e) => {
        if (e.cancelable) e.preventDefault();
        if (!drawingRef.current || e.touches.length === 0) return;
        segment([e.touches[0]]);
      }, nonPassive);
      on<TouchEvent>('touchend', () => finish());
      on<TouchEvent>('touchcancel', () => finish());
      on<MouseEvent>('mousedown', (e) => {
        if (e.button !== 0 || drawingRef.current) return;
        e.preventDefault();
        begin(e.clientX, e.clientY);
      });
      on<MouseEvent>('mousemove', (e) => {
        if (!drawingRef.current) return;
        e.preventDefault();
        segment([e]);
      });
      on<MouseEvent>('mouseup', () => finish());
      on<MouseEvent>('mouseleave', () => finish());
    }

    return () => {
      for (const [type, fn, opts] of listeners) canvas.removeEventListener(type, fn, opts);
      // Unmounted mid-stroke: drop the stroke without reporting it.
      drawingRef.current = false;
      strokeDrewRef.current = false;
      activePointerRef.current = null;
      if (ext && ext.current === canvas) (ext as { current: HTMLCanvasElement | null }).current = null;
    };
  }, []);

  return { ref, drawingRef, strokeDrewRef };
}
