/** 2026-12-12 (prod, Bajaj, Android / TWA): the signature pad stayed blank — React touch listeners are passive, so
 *  their preventDefault was ignored. Every pad now draws through Pointer Events attached natively (shared engine
 *  lib/use-signature-canvas.ts). These tests run the POINTER path (a PointerEvent is installed before mount); the
 *  touch/mouse FALLBACK path (no PointerEvent) stays covered by signature-pad-stroke-end.test.tsx. */
import React, { createRef } from 'react';
import { render, fireEvent, act } from '@testing-library/react';
import { vi, describe, it, expect, beforeEach, afterEach } from 'vitest';
import { SignaturePad, type SignaturePadHandle } from '../signature-pad';
import { installPointerEvents, uninstallPointerEvents, pointer, pointerStroke } from '@/lib/__tests__/helpers/pointer-events';

const origGetContext = HTMLCanvasElement.prototype.getContext;
const ctxStub = { beginPath: vi.fn(), moveTo: vi.fn(), lineTo: vi.fn(), stroke: vi.fn(), clearRect: vi.fn(),
  lineWidth: 0, lineCap: '', strokeStyle: '' };
let capture: ReturnType<typeof installPointerEvents>;

beforeEach(() => {
  vi.clearAllMocks();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  HTMLCanvasElement.prototype.getContext = vi.fn(() => ctxStub) as any;
  capture = installPointerEvents();
});
afterEach(() => {
  HTMLCanvasElement.prototype.getContext = origGetContext;
  uninstallPointerEvents();
});

function mount(extra: Partial<React.ComponentProps<typeof SignaturePad>> = {}) {
  const onInked = vi.fn();
  const handle = createRef<SignaturePadHandle>();
  const utils = render(<SignaturePad ref={handle} onInkedChange={onInked} ariaLabel="pad" placeholder="sign" {...extra} />);
  const canvas = utils.container.querySelector('canvas')!;
  return { ...utils, canvas, onInked, handle };
}

describe('SignaturePad — Pointer Events input', () => {
  it('a pointer stroke inks the pad; "inked" is reported only on pointerup (SIG-2)', () => {
    const { canvas, onInked } = mount();
    expect(pointer(canvas, 'pointerdown', { pointerId: 7, clientX: 5, clientY: 5 })).toBe(false); // preventDefault
    expect(capture.setPointerCapture).toHaveBeenCalledWith(7);
    pointer(canvas, 'pointermove', { pointerId: 7, clientX: 30, clientY: 30 });
    pointer(canvas, 'pointermove', { pointerId: 7, clientX: 50, clientY: 10 });
    expect(ctxStub.stroke).toHaveBeenCalledTimes(2);
    expect(onInked).not.toHaveBeenCalled();
    pointer(canvas, 'pointerup', { pointerId: 7 });
    expect(onInked).toHaveBeenCalledTimes(1);
    expect(onInked).toHaveBeenCalledWith(true);
  });

  it('a tap (down + up, no move) is not a signature', () => {
    const { canvas, onInked } = mount();
    pointer(canvas, 'pointerdown', { clientX: 5, clientY: 5 });
    pointer(canvas, 'pointerup', {});
    expect(onInked).not.toHaveBeenCalled();
  });

  it('a second pointer during a stroke is ignored — it neither draws, restarts nor ends the stroke', () => {
    const onStrokeStart = vi.fn();
    const { canvas, onInked } = mount({ onStrokeStart });
    pointer(canvas, 'pointerdown', { pointerId: 1, clientX: 5, clientY: 5 });
    pointer(canvas, 'pointermove', { pointerId: 1, clientX: 30, clientY: 30 });
    expect(ctxStub.stroke).toHaveBeenCalledTimes(1);
    // palm / second finger: non-primary, different id
    expect(pointer(canvas, 'pointerdown', { pointerId: 2, isPrimary: false, clientX: 90, clientY: 40 })).toBe(true);
    pointer(canvas, 'pointermove', { pointerId: 2, clientX: 100, clientY: 50 });
    pointer(canvas, 'pointerup', { pointerId: 2 });
    expect(ctxStub.stroke).toHaveBeenCalledTimes(1);
    expect(onInked).not.toHaveBeenCalled();
    // a different PRIMARY pointer (e.g. a pen) mid-stroke is ignored too
    pointer(canvas, 'pointerdown', { pointerId: 3, pointerType: 'pen', clientX: 90, clientY: 40 });
    expect(onStrokeStart).toHaveBeenCalledTimes(1);
    pointer(canvas, 'pointermove', { pointerId: 1, clientX: 60, clientY: 20 });
    expect(ctxStub.stroke).toHaveBeenCalledTimes(2);
    pointer(canvas, 'pointerup', { pointerId: 1 });
    expect(onInked).toHaveBeenCalledWith(true);
    expect(onStrokeStart).toHaveBeenCalledTimes(1);
  });

  it('a non-primary pointer cannot start a stroke', () => {
    const { canvas, onInked } = mount();
    pointer(canvas, 'pointerdown', { pointerId: 4, isPrimary: false, clientX: 5, clientY: 5 });
    pointer(canvas, 'pointermove', { pointerId: 4, clientX: 30, clientY: 30 });
    pointer(canvas, 'pointerup', { pointerId: 4 });
    expect(ctxStub.stroke).not.toHaveBeenCalled();
    expect(onInked).not.toHaveBeenCalled();
  });

  it('mouse: only the left button draws', () => {
    const { canvas, onInked } = mount();
    pointer(canvas, 'pointerdown', { pointerType: 'mouse', button: 2, clientX: 5, clientY: 5 });
    pointer(canvas, 'pointermove', { pointerType: 'mouse', clientX: 30, clientY: 30 });
    pointer(canvas, 'pointerup', { pointerType: 'mouse' });
    expect(ctxStub.stroke).not.toHaveBeenCalled();
    pointerStroke(canvas);
    expect(onInked).toHaveBeenCalledWith(true);
  });

  it('pointercancel ends the stroke (ink drawn → counts; further moves draw nothing)', () => {
    const { canvas, onInked } = mount();
    pointer(canvas, 'pointerdown', { clientX: 5, clientY: 5 });
    pointer(canvas, 'pointermove', { clientX: 30, clientY: 30 });
    pointer(canvas, 'pointercancel', {});
    expect(onInked).toHaveBeenCalledWith(true);
    pointer(canvas, 'pointermove', { clientX: 60, clientY: 60 });
    expect(ctxStub.stroke).toHaveBeenCalledTimes(1);
  });

  it('lostpointercapture ends the stroke and the pad accepts the next stroke', () => {
    const onStrokeStart = vi.fn();
    const { canvas } = mount({ onStrokeStart });
    pointer(canvas, 'pointerdown', { clientX: 5, clientY: 5 });
    pointer(canvas, 'lostpointercapture', {});
    pointer(canvas, 'pointerdown', { pointerId: 9, clientX: 5, clientY: 5 });
    expect(onStrokeStart).toHaveBeenCalledTimes(2);
  });

  it('the same pointer pressing again (its up was lost) restarts instead of sticking', () => {
    const onStrokeStart = vi.fn();
    const { canvas, onInked } = mount({ onStrokeStart });
    pointer(canvas, 'pointerdown', { pointerType: 'mouse', clientX: 5, clientY: 5 });
    pointer(canvas, 'pointermove', { pointerType: 'mouse', clientX: 30, clientY: 30 });
    pointer(canvas, 'pointerdown', { pointerType: 'mouse', clientX: 5, clientY: 5 });
    expect(onStrokeStart).toHaveBeenCalledTimes(2);
    expect(onInked).toHaveBeenCalledWith(true); // the first stroke's ink still counted
  });

  it('touchstart / touchmove are preventDefault-ed (no scroll / pull-to-refresh) and never draw a second time', () => {
    const { canvas, onInked } = mount();
    expect(fireEvent.touchStart(canvas, { touches: [{ clientX: 5, clientY: 5 }] })).toBe(false);
    expect(fireEvent.touchMove(canvas, { touches: [{ clientX: 30, clientY: 30 }] })).toBe(false);
    fireEvent.touchEnd(canvas);
    fireEvent.mouseDown(canvas, { clientX: 5, clientY: 5 });
    fireEvent.mouseMove(canvas, { clientX: 30, clientY: 30 });
    fireEvent.mouseUp(canvas);
    expect(ctxStub.stroke).not.toHaveBeenCalled();
    expect(onInked).not.toHaveBeenCalled();
  });

  it('uses getCoalescedEvents when available (one segment per coalesced sample)', () => {
    const { canvas } = mount();
    pointer(canvas, 'pointerdown', { clientX: 5, clientY: 5 });
    pointer(canvas, 'pointermove', { clientX: 40, clientY: 40,
      coalesced: [{ clientX: 10, clientY: 10 }, { clientX: 25, clientY: 25 }, { clientX: 40, clientY: 40 }] });
    expect(ctxStub.stroke).toHaveBeenCalledTimes(3);
  });

  it('SIG-1: maps CSS px to the 600×120 bitmap', () => {
    const { canvas } = mount();
    canvas.getBoundingClientRect = () => ({ left: 10, top: 20, width: 300, height: 60, right: 310, bottom: 80,
      x: 10, y: 20, toJSON: () => ({}) }) as DOMRect;
    pointer(canvas, 'pointerdown', { clientX: 10, clientY: 20 });
    pointer(canvas, 'pointermove', { clientX: 160, clientY: 50 });
    expect(ctxStub.moveTo).toHaveBeenNthCalledWith(1, 0, 0);
    expect(ctxStub.lineTo).toHaveBeenCalledWith(300, 60);
  });

  it('clear empties the pad and a new stroke re-inks it', () => {
    const { canvas, onInked, handle } = mount();
    // native listeners → state updates outside React's event system: flush them with act()
    act(() => pointerStroke(canvas));
    expect(handle.current!.isEmpty()).toBe(false);
    act(() => handle.current!.clear());
    expect(ctxStub.clearRect).toHaveBeenCalled();
    expect(onInked).toHaveBeenLastCalledWith(false);
    expect(handle.current!.isEmpty()).toBe(true);
    expect(handle.current!.getDataUrl()).toBeNull();
    act(() => pointerStroke(canvas));
    expect(onInked).toHaveBeenLastCalledWith(true);
    expect(handle.current!.isEmpty()).toBe(false);
  });

  it('pen: the eraser (button 5 / buttons bit 32) and barrel button never draw; the tip does', () => {
    const { canvas, onInked } = mount();
    pointer(canvas, 'pointerdown', { pointerType: 'pen', button: 5, buttons: 32, clientX: 5, clientY: 5 });
    pointer(canvas, 'pointermove', { pointerType: 'pen', buttons: 32, clientX: 30, clientY: 30 });
    pointer(canvas, 'pointerup', { pointerType: 'pen' });
    pointer(canvas, 'pointerdown', { pointerType: 'pen', button: 0, buttons: 32, clientX: 5, clientY: 5 });
    pointer(canvas, 'pointerup', { pointerType: 'pen' });
    pointer(canvas, 'pointerdown', { pointerType: 'pen', button: 2, buttons: 2, clientX: 5, clientY: 5 });
    pointer(canvas, 'pointermove', { pointerType: 'pen', buttons: 2, clientX: 30, clientY: 30 });
    pointer(canvas, 'pointerup', { pointerType: 'pen' });
    expect(ctxStub.stroke).not.toHaveBeenCalled();
    pointer(canvas, 'pointerdown', { pointerType: 'pen', button: 0, buttons: 1, clientX: 5, clientY: 5 });
    pointer(canvas, 'pointermove', { pointerType: 'pen', buttons: 1, clientX: 30, clientY: 30 });
    pointer(canvas, 'pointerup', { pointerType: 'pen' });
    expect(ctxStub.stroke).toHaveBeenCalledTimes(1);
    expect(onInked).toHaveBeenCalledWith(true);
  });

  it('a stroke blurs a focused text field (the tap no longer does — keyboard must close before signing)', () => {
    const onInked = vi.fn();
    const { container } = render(<div><input aria-label="ifsc" /><SignaturePad onInkedChange={onInked} ariaLabel="pad" /></div>);
    const input = container.querySelector('input')!;
    const canvas = container.querySelector('canvas')!;
    input.focus();
    expect(document.activeElement).toBe(input);
    pointer(canvas, 'pointerdown', { clientX: 5, clientY: 5 });
    expect(document.activeElement).not.toBe(input);
  });

  it('a non-text focused element (a button) is left alone; a second finger never blurs anything', () => {
    const { container } = render(<div><button type="button">b</button><input aria-label="x" /><SignaturePad ariaLabel="pad" /></div>);
    const button = container.querySelector('button')!;
    const input = container.querySelector('input')!;
    const canvas = container.querySelector('canvas')!;
    button.focus();
    pointer(canvas, 'pointerdown', { pointerId: 1, clientX: 5, clientY: 5 });
    expect(document.activeElement).toBe(button);
    input.focus();
    pointer(canvas, 'pointerdown', { pointerId: 2, isPrimary: false, clientX: 9, clientY: 9 });
    expect(document.activeElement).toBe(input);
  });

  it('unmounting an inked pad tells the parent "not signed" (a remount is blank)', () => {
    const { canvas, onInked, unmount } = mount();
    pointerStroke(canvas);
    expect(onInked).toHaveBeenLastCalledWith(true);
    unmount();
    expect(onInked).toHaveBeenLastCalledWith(false);
  });

  it('unmounting a pad that was never inked reports nothing', () => {
    const { onInked, unmount } = mount();
    unmount();
    expect(onInked).not.toHaveBeenCalled();
  });

  it('listeners are removed on unmount', () => {
    const { canvas, unmount } = mount();
    unmount();
    pointerStroke(canvas);
    expect(ctxStub.stroke).not.toHaveBeenCalled();
  });
});

describe('SignaturePad — touch/mouse fallback (no PointerEvent) blurs a focused field too', () => {
  it('touchstart on the pad blurs a focused input', () => {
    uninstallPointerEvents();
    const { container } = render(<div><input aria-label="acct" /><SignaturePad ariaLabel="pad" /></div>);
    const input = container.querySelector('input')!;
    input.focus();
    fireEvent.touchStart(container.querySelector('canvas')!, { touches: [{ clientX: 5, clientY: 5 }] });
    expect(document.activeElement).not.toBe(input);
    installPointerEvents(); // afterEach uninstalls
  });
});
