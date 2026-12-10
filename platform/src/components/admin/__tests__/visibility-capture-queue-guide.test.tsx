/// <reference types="vitest/globals" />
/**
 * VISQG — Visibility Guide in the review dialog (VISIBILITY-GUIDE-DESIGN.md §7; D1 display only).
 *
 * VISQG1: no `capture.guide` (Deoleo / client without a guide) → no strip, no per-photo line, heights unchanged
 * VISQG2: guide present → "Expected: …" strip under the Program / State chips + each photo card's own line (by fieldId)
 * VISQG3: the guide counts in the tight height rule — the line-count estimate before layout; VISQG3b the MEASURED
 *         strip + tallest per-photo line (ResizeObserver) once laid out, re-measured on wrap
 * VISQG4: non-OK guide → amber banner with the plain message; count warning shown
 * VISQG5: Escape in the reference-image viewer closes only the viewer, not the review dialog
 */
import React from 'react';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { vi, describe, it, expect, beforeEach } from 'vitest';

const listCaptures = vi.fn();
const getCapture = vi.fn();
vi.mock('@/lib/visibility', () => ({
  visibilityApi: {
    listCaptures: (...a: unknown[]) => listCaptures(...a),
    getCapture: (...a: unknown[]) => getCapture(...a),
    approveCapture: vi.fn(),
    rejectCapture: vi.fn(),
    reviewPhoto: vi.fn(),
    getConfig: () => Promise.resolve({ success: true, data: { frequencyPerMonth: 1 } }),
  },
  mediaViewUrl: (k: string) => `/api/visibility/captures/media?key=${k}`,
  rewriteMediaViewPath: (p: string) => p.replace(/^\/v1\//, '/api/'),
}));

import { VisibilityCaptureQueue } from '../VisibilityCaptureQueue';
import type { GuideResolution } from '@/lib/visibility-guide-types';

const ROW = {
  id: 'cap-1', outletId: 'o1', outletCode: 'OUT-1', outletName: 'Sharma Store', windowKey: '2026-12-P1',
  status: 'SUBMITTED' as const, currentVersion: 1, geoFenceOk: true, distanceMeters: 10, captureAccuracy: 12,
  capturedAt: null, receivedAt: '2026-12-02T08:00:00.000Z', rejectionReasonCode: null,
  submittedBy: { id: 'u1', employeeCode: 'XSR-9' },
};

const DETAIL = {
  ...ROW, clientId: 'c1', formVersion: 1, formValues: {},
  programName: 'SAMT', programCategory: 'Privilege', outletState: 'Delhi', outletZone: 'North',
  media: [
    { fieldId: 'wtk11hn', label: 'Photo 1', type: 'CAMERA', key: 'k1', viewPath: '/v1/visibility/captures/media?key=k1' },
    { fieldId: 'np9d0cc', label: 'Photo 2', type: 'CAMERA', key: 'k2', viewPath: '/v1/visibility/captures/media?key=k2' },
  ],
  geo: [],
  geoFence: { geoFenceOk: true, distanceMeters: 10, captureLat: 19.1, captureLng: 72.8, captureAccuracy: 12 },
  duplicateMatches: [],
  submissions: [],
  approvedBy: null,
};

const GUIDE: GuideResolution = {
  configured: true, month: '2026-12', versionId: 'v1', validFromMonth: '2026-12', status: 'OK', message: null,
  stateLabel: 'Delhi', programmeLabel: 'SAMT Privilege', posmType: 'SELF_TALKER',
  slots: [
    { slot: 1, fieldId: 'wtk11hn', fieldLabel: 'Photo 1', message: null, alternatives: [],
      expected: { posmType: 'SELF_TALKER', posmLabel: 'Self Talker', brandCode: 'ADHO', brandName: 'ADHO', imageKey: 'visibility-media/c1/guide/2026-12/a.jpg' } },
    { slot: 2, fieldId: 'np9d0cc', fieldLabel: 'Photo 2', message: null, alternatives: [],
      expected: { posmType: 'SELF_TALKER', posmLabel: 'Self Talker', brandCode: 'CNO_BLUE', brandName: 'CNO Blue', imageKey: null } },
  ],
  warnings: [],
};

async function openReview() {
  render(<VisibilityCaptureQueue />);
  fireEvent.click(await screen.findByRole('button', { name: /review/i }));
  return screen.findByTestId('capture-review-dialog');
}

beforeEach(() => {
  listCaptures.mockReset();
  getCapture.mockReset();
  listCaptures.mockResolvedValue({ success: true, data: { captures: [ROW], pagination: { page: 1, limit: 25, total: 1, pages: 1 } } });
});

describe('VISQG — guide in the review dialog', () => {
  it('VISQG1: no guide key → nothing rendered, heights unchanged', async () => {
    getCapture.mockResolvedValue({ success: true, data: { capture: DETAIL } });
    await openReview();
    await screen.findByTestId('photo-img-wtk11hn');
    expect(screen.queryByTestId('guide-strip')).not.toBeInTheDocument();
    expect(screen.queryByTestId('guide-photo-wtk11hn')).not.toBeInTheDocument();
    expect(screen.queryByText(/Expected:/)).not.toBeInTheDocument();
    const img = screen.getByTestId('photo-img-wtk11hn');
    expect(img.className).toMatch(/sm:h-\[calc\(90vh-23rem\)\]/);
    expect(img.getAttribute('style')).toBeNull();
  });

  it('VISQG6 (D-F3): guideError → a small "Guide couldn’t load" note, no strip; the review itself is unaffected', async () => {
    getCapture.mockResolvedValue({ success: true, data: { capture: { ...DETAIL, guideError: true } } });
    await openReview();
    const header = await screen.findByTestId('capture-review-header');
    expect(within(header).getByTestId('guide-review-load-error')).toHaveTextContent("Guide couldn't load");
    expect(screen.queryByTestId('guide-strip')).not.toBeInTheDocument();
    expect(await screen.findByTestId('photo-img-wtk11hn')).toBeInTheDocument();
    // Heights stay the non-guide ones (the note is one short line).
    expect(screen.getByTestId('photo-img-wtk11hn').getAttribute('style')).toBeNull();
  });

  it('VISQG6b: no guideError key → no note', async () => {
    getCapture.mockResolvedValue({ success: true, data: { capture: DETAIL } });
    await openReview();
    await screen.findByTestId('photo-img-wtk11hn');
    expect(screen.queryByTestId('guide-review-load-error')).not.toBeInTheDocument();
  });

  it('VISQG2: strip under the chips + each photo card shows its own expected line', async () => {
    getCapture.mockResolvedValue({ success: true, data: { capture: { ...DETAIL, guide: GUIDE } } });
    await openReview();
    const header = await screen.findByTestId('capture-review-header');
    const strip = within(header).getByTestId('guide-strip');
    // Sits after the Program / State chips.
    expect(within(header).getByTestId('capture-review-program').compareDocumentPosition(strip) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    // Audit r2 #9: the strip is a compact TEXT summary (no thumbnails); each photo card has the full line + image.
    expect(within(strip).getByTestId('guide-expected')).toHaveTextContent(/Expected:\s*Photo 1 Self Talker — ADHO · Photo 2 Self Talker — CNO Blue/);
    expect(within(strip).queryAllByRole('button')).toHaveLength(0);
    const c1 = screen.getByTestId('photo-card-wtk11hn');
    const c2 = screen.getByTestId('photo-card-np9d0cc');
    expect(within(c1).getByTestId('guide-photo-wtk11hn')).toHaveTextContent('Self Talker — ADHO');
    expect(within(c2).getByTestId('guide-photo-np9d0cc')).toHaveTextContent('Self Talker — CNO Blue');
    expect(within(c2).getByText('No reference image yet')).toBeInTheDocument();
  });

  it('VISQG3: the guide counts in the tight height rule (estimate before layout)', async () => {
    getCapture.mockResolvedValue({ success: true, data: { capture: { ...DETAIL, guide: GUIDE } } });
    await openReview();
    const img = await screen.findByTestId('photo-img-wtk11hn');
    expect(img.className).toMatch(/sm:h-\[var\(--guide-photo-h\)\]/);
    expect(img.className).toMatch(/min-h-\[10rem\]/);
    // estimate: strip 0.5 + one-line summary 1.25 + per-photo line 3 rem = 4.75 rem = 76 px off the 23 rem chrome.
    expect(img.style.getPropertyValue('--guide-photo-h')).toBe('calc(90vh - 23rem - 76px)');
  });

  it('VISQG3b: once laid out, the MEASURED strip + tallest per-photo line height is used', async () => {
    const heights: Record<string, number> = { strip: 150, line: 70 };
    const rect = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      const h = this.dataset.testid === 'guide-strip-measure' ? heights.strip : this.hasAttribute('data-guide-photo-line') ? heights.line : 0;
      return { height: h, width: 0, top: 0, left: 0, bottom: h, right: 0, x: 0, y: 0, toJSON: () => ({}) } as DOMRect;
    });
    const observers: Array<() => void> = [];
    const RO = vi.fn(function (this: unknown, cb: () => void) {
      observers.push(cb);
      return { observe: () => cb(), disconnect: () => {}, unobserve: () => {} };
    });
    vi.stubGlobal('ResizeObserver', RO);
    try {
      getCapture.mockResolvedValue({ success: true, data: { capture: { ...DETAIL, guide: GUIDE } } });
      await openReview();
      const img = await screen.findByTestId('photo-img-wtk11hn');
      // 150 + 70 + 8 (strip margin) = 228 px.
      await waitFor(() => expect(img.style.getPropertyValue('--guide-photo-h')).toBe('calc(90vh - 23rem - 228px)'));
      // A wrap (taller strip) re-measures.
      heights.strip = 200;
      observers.forEach((cb) => cb());
      await waitFor(() => expect(img.style.getPropertyValue('--guide-photo-h')).toBe('calc(90vh - 23rem - 278px)'));
    } finally {
      rect.mockRestore();
      vi.unstubAllGlobals();
    }
  });

  it('VISQG4: a non-OK guide shows the amber banner; a count warning shows', async () => {
    const g: GuideResolution = {
      ...GUIDE, status: 'PROGRAMME_NOT_IN_GUIDE', message: 'No guide yet for Delhi / Unnati Lite', slots: [],
      warnings: ['Guide expects 2 photos; this capture has 1'],
    };
    getCapture.mockResolvedValue({ success: true, data: { capture: { ...DETAIL, guide: g } } });
    await openReview();
    expect(await screen.findByTestId('guide-banner')).toHaveTextContent('No guide yet for Delhi / Unnati Lite');
    expect(screen.getByTestId('guide-warnings')).toHaveTextContent('Guide expects 2 photos; this capture has 1');
    expect(screen.queryByTestId('guide-photo-wtk11hn')).not.toBeInTheDocument();
  });

  it('VISQG5: Escape in the image viewer closes only the viewer', async () => {
    getCapture.mockResolvedValue({ success: true, data: { capture: { ...DETAIL, guide: GUIDE } } });
    await openReview();
    // The thumbnail lives on the photo card's own guide line (the strip is text only — audit r2 #9).
    const card = await screen.findByTestId('photo-card-wtk11hn');
    fireEvent.click(within(card).getByTestId('guide-photo-wtk11hn-expected-thumb'));
    const viewer = await screen.findByRole('dialog', { name: /Reference image/ });
    fireEvent.keyDown(within(viewer).getByRole('button', { name: /close/i }), { key: 'Escape' });
    await waitFor(() => expect(screen.queryByTestId('guide-image-viewer')).not.toBeInTheDocument());
    expect(screen.getByTestId('capture-review-dialog')).toBeInTheDocument();
  });
});
