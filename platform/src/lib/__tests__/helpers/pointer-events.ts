/**
 * Test helper: jsdom (25.x) has no PointerEvent, so signature pads fall back to touch + mouse there. These helpers
 * install a minimal PointerEvent (a MouseEvent carrying pointerId / isPrimary / pointerType) BEFORE a pad mounts —
 * the pad picks its input path at mount — plus pointer-capture stubs, and dispatch pointer events on a canvas.
 */
import { vi } from 'vitest';
import { fireEvent } from '@testing-library/react';

interface PtrInit extends MouseEventInit {
  pointerId?: number;
  isPrimary?: boolean;
  pointerType?: string;
  coalesced?: Array<{ clientX: number; clientY: number }>;
}

class TestPointerEvent extends MouseEvent {
  pointerId: number;
  isPrimary: boolean;
  pointerType: string;
  private _coalesced?: Array<{ clientX: number; clientY: number }>;
  constructor(type: string, init: PtrInit = {}) {
    super(type, init);
    this.pointerId = init.pointerId ?? 1;
    this.isPrimary = init.isPrimary ?? true;
    this.pointerType = init.pointerType ?? 'touch';
    this._coalesced = init.coalesced;
  }
  getCoalescedEvents(): PointerEvent[] {
    return (this._coalesced ?? []) as unknown as PointerEvent[];
  }
}

const had = { pe: false, set: false, rel: false, has: false };
let saved: { pe?: unknown; set?: unknown; rel?: unknown; has?: unknown } = {};

/** Install PointerEvent + pointer-capture stubs. Returns the capture spies. */
export function installPointerEvents() {
  const w = window as unknown as Record<string, unknown>;
  const proto = HTMLElement.prototype as unknown as Record<string, unknown>;
  had.pe = 'PointerEvent' in w; saved.pe = w.PointerEvent;
  had.set = 'setPointerCapture' in proto; saved.set = proto.setPointerCapture;
  had.rel = 'releasePointerCapture' in proto; saved.rel = proto.releasePointerCapture;
  had.has = 'hasPointerCapture' in proto; saved.has = proto.hasPointerCapture;
  const captured = new Set<number>();
  const setPointerCapture = vi.fn((id: number) => { captured.add(id); });
  const releasePointerCapture = vi.fn((id: number) => { captured.delete(id); });
  const hasPointerCapture = vi.fn((id: number) => captured.has(id));
  w.PointerEvent = TestPointerEvent;
  proto.setPointerCapture = setPointerCapture;
  proto.releasePointerCapture = releasePointerCapture;
  proto.hasPointerCapture = hasPointerCapture;
  return { setPointerCapture, releasePointerCapture, hasPointerCapture };
}

export function uninstallPointerEvents() {
  const w = window as unknown as Record<string, unknown>;
  const proto = HTMLElement.prototype as unknown as Record<string, unknown>;
  if (had.pe) w.PointerEvent = saved.pe; else delete w.PointerEvent;
  if (had.set) proto.setPointerCapture = saved.set; else delete proto.setPointerCapture;
  if (had.rel) proto.releasePointerCapture = saved.rel; else delete proto.releasePointerCapture;
  if (had.has) proto.hasPointerCapture = saved.has; else delete proto.hasPointerCapture;
  saved = {};
}

/** Dispatch a pointer event (act-wrapped via fireEvent); returns false when a listener called preventDefault. */
export function pointer(target: Element, type: string, init: PtrInit = {}): boolean {
  return fireEvent(target, new TestPointerEvent(type, { bubbles: true, cancelable: true, button: 0, ...init }));
}

/** A full primary stroke: down at (5,5), moves through `points`, then up. */
export function pointerStroke(target: Element, points: Array<[number, number]> = [[30, 30], [60, 20]], pointerId = 1) {
  pointer(target, 'pointerdown', { pointerId, clientX: 5, clientY: 5 });
  for (const [x, y] of points) pointer(target, 'pointermove', { pointerId, clientX: x, clientY: y });
  pointer(target, 'pointerup', { pointerId, clientX: points.at(-1)?.[0] ?? 5, clientY: points.at(-1)?.[1] ?? 5 });
}
