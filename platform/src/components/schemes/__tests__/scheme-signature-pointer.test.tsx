/// <reference types="vitest/globals" />
/** 2026-12-12: the scheme-enroll SIGNATURE field draws through the shared Pointer-Events engine
 *  (lib/use-signature-canvas.ts) — same as the KYC pads. Pointer path + touch/mouse fallback path. */
import React from 'react';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { vi, describe, it, expect, beforeEach, afterEach } from 'vitest';
import { installPointerEvents, uninstallPointerEvents, pointer, pointerStroke } from '@/lib/__tests__/helpers/pointer-events';

const uploadMedia = vi.fn();
vi.mock('@/lib/schemes', () => ({
  schemeApi: {
    uploadMedia: (...a: unknown[]) => uploadMedia(...a),
    sendOtp: vi.fn(), verifyOtp: vi.fn(), enroll: vi.fn(),
  },
}));

import { SchemeFormRenderer, type SchemeFormContext } from '../SchemeFormRenderer';
import type { EnrollmentFormSchema } from '@/lib/scheme-types';

const schema: EnrollmentFormSchema = {
  captureGpsOnSubmit: false, requireOtp: false,
  fields: [{ id: 'sig', type: 'SIGNATURE', label: 'Owner signature', required: true, order: 0 }],
};
const ctx: SchemeFormContext = { schemeId: 's1', mode: 'SELF', outletApproved: false };

const origGetContext = HTMLCanvasElement.prototype.getContext;
const origToBlob = HTMLCanvasElement.prototype.toBlob;
const ctxStub = { beginPath: vi.fn(), moveTo: vi.fn(), lineTo: vi.fn(), stroke: vi.fn(), clearRect: vi.fn(),
  lineWidth: 0, lineCap: '', strokeStyle: '' };

beforeEach(() => {
  vi.clearAllMocks();
  uploadMedia.mockResolvedValue({ success: true, data: { key: 'scheme-media/c/sig.png' } });
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  HTMLCanvasElement.prototype.getContext = vi.fn(() => ctxStub) as any;
  HTMLCanvasElement.prototype.toBlob = function toBlob(cb: BlobCallback) { cb(new Blob(['x'], { type: 'image/png' })); };
});
afterEach(() => {
  HTMLCanvasElement.prototype.getContext = origGetContext;
  HTMLCanvasElement.prototype.toBlob = origToBlob;
});

describe('Scheme SIGNATURE field — Pointer Events path', () => {
  beforeEach(() => { installPointerEvents(); });
  afterEach(() => { uninstallPointerEvents(); });

  it('a pointer stroke draws (one continuous path), and Save uploads it', async () => {
    render(<SchemeFormRenderer schema={schema} context={ctx} onSubmitted={vi.fn()} />);
    const canvas = screen.getByLabelText('Owner signature') as HTMLCanvasElement;
    fireEvent.click(screen.getByRole('button', { name: /save signature/i }));
    expect(screen.getByText(/Draw your signature above first/i)).toBeInTheDocument();
    expect(pointer(canvas, 'pointerdown', { clientX: 5, clientY: 5 })).toBe(false);
    pointer(canvas, 'pointermove', { clientX: 30, clientY: 30 });
    pointer(canvas, 'pointermove', { clientX: 60, clientY: 20 });
    pointer(canvas, 'pointerup', {});
    expect(ctxStub.stroke).toHaveBeenCalledTimes(2);
    expect(ctxStub.beginPath).toHaveBeenCalledTimes(1); // continuous path, as before
    expect(screen.queryByText(/Draw your signature above first/i)).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /save signature/i }));
    await waitFor(() => expect(uploadMedia).toHaveBeenCalledTimes(1));
  });

  it('coalesced samples extend the one path and re-stroke it ONCE per move', () => {
    render(<SchemeFormRenderer schema={schema} context={ctx} onSubmitted={vi.fn()} />);
    const canvas = screen.getByLabelText('Owner signature') as HTMLCanvasElement;
    pointer(canvas, 'pointerdown', { clientX: 5, clientY: 5 });
    pointer(canvas, 'pointermove', { clientX: 40, clientY: 40,
      coalesced: [{ clientX: 10, clientY: 10 }, { clientX: 25, clientY: 25 }, { clientX: 40, clientY: 40 }] });
    expect(ctxStub.lineTo).toHaveBeenCalledTimes(3);
    expect(ctxStub.stroke).toHaveBeenCalledTimes(1);
  });

  it('a second finger mid-stroke does not draw', () => {
    render(<SchemeFormRenderer schema={schema} context={ctx} onSubmitted={vi.fn()} />);
    const canvas = screen.getByLabelText('Owner signature') as HTMLCanvasElement;
    pointer(canvas, 'pointerdown', { pointerId: 1, clientX: 5, clientY: 5 });
    pointer(canvas, 'pointerdown', { pointerId: 2, isPrimary: false, clientX: 80, clientY: 80 });
    pointer(canvas, 'pointermove', { pointerId: 2, clientX: 90, clientY: 90 });
    expect(ctxStub.stroke).not.toHaveBeenCalled();
    pointer(canvas, 'pointermove', { pointerId: 1, clientX: 30, clientY: 30 });
    expect(ctxStub.stroke).toHaveBeenCalledTimes(1);
    pointerStroke(canvas); // pad still usable after the first stroke ends
  });
});

describe('Scheme SIGNATURE field — touch/mouse fallback (no PointerEvent)', () => {
  it('a mouse stroke draws and enables Save', async () => {
    render(<SchemeFormRenderer schema={schema} context={ctx} onSubmitted={vi.fn()} />);
    const canvas = screen.getByLabelText('Owner signature') as HTMLCanvasElement;
    fireEvent.mouseDown(canvas, { clientX: 5, clientY: 5 });
    fireEvent.mouseMove(canvas, { clientX: 30, clientY: 30 });
    fireEvent.mouseUp(canvas);
    expect(ctxStub.stroke).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button', { name: /save signature/i }));
    await waitFor(() => expect(uploadMedia).toHaveBeenCalledTimes(1));
  });
});
