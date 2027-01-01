/// <reference types="vitest/globals" />
/**
 * VISQ-RO — Gifsy review screen (VisibilityCaptureQueue) on a visibility CAMPAIGNS tenant (owner 2027-01-01, Q4):
 * Gifsy is VIEW-ONLY on that tenant's visibility photos. The capture detail carries `reviewReadOnlyReason`.
 *
 * RO1: a single-photo capture with the reason → no Approve / Reject, the reason is shown, nothing is called
 * RO2: a multi-photo capture with the reason → no per-photo Approve / Reject (decision badges only), no Approve all /
 *      Reject all, the reason is shown
 * RO3: Bajaj (no key) → the decision controls of before
 */

import React from 'react';
import { render, screen, fireEvent, within } from '@testing-library/react';
import { vi, describe, it, expect, beforeEach } from 'vitest';

const listCaptures = vi.fn();
const getCapture = vi.fn();
const approveCapture = vi.fn();
const rejectCapture = vi.fn();
const reviewPhoto = vi.fn();
const getConfig = vi.fn();

vi.mock('@/lib/visibility', () => ({
  visibilityApi: {
    listCaptures: (...a: unknown[]) => listCaptures(...a),
    getCapture: (...a: unknown[]) => getCapture(...a),
    approveCapture: (...a: unknown[]) => approveCapture(...a),
    rejectCapture: (...a: unknown[]) => rejectCapture(...a),
    reviewPhoto: (...a: unknown[]) => reviewPhoto(...a),
    getConfig: (...a: unknown[]) => getConfig(...a),
  },
  mediaViewUrl: (k: string) => `/api/visibility/captures/media?key=${k}`,
  rewriteMediaViewPath: (p: string) => p.replace(/^\/v1\//, '/api/'),
}));

import { VisibilityCaptureQueue } from '../VisibilityCaptureQueue';

const REASON = 'View only — visibility decisions for this client are made by its Visibility Auditors and head office.';

const ROW = {
  id: 'cap-1', outletId: 'o1', outletCode: 'OUT-1', outletName: 'Sharma Store', windowKey: '2027-01-P1',
  status: 'SUBMITTED' as const, currentVersion: 1, geoFenceOk: true, distanceMeters: 10, captureAccuracy: 5,
  capturedAt: null, receivedAt: '2027-01-01T08:00:00.000Z', rejectionReasonCode: null,
  submittedBy: { id: 'u1', employeeCode: 'XSR-9' },
};

const DETAIL = {
  ...ROW,
  clientId: 'c1', formVersion: 1, formValues: {},
  media: [{ fieldId: 'ph', label: 'Cooler photo', type: 'CAMERA', key: 'k/x.jpg', viewPath: '/v1/visibility/captures/media?key=x' }],
  geo: [],
  geoFence: { geoFenceOk: true, distanceMeters: 10, captureLat: null, captureLng: null, captureAccuracy: null },
  duplicateMatches: [], submissions: [], approvedBy: null,
};

const MULTI = {
  ...DETAIL,
  media: [
    { fieldId: 'ph1', label: 'Front photo', type: 'CAMERA', key: 'k/a.jpg', viewPath: '/v1/visibility/captures/media?key=a' },
    { fieldId: 'ph2', label: 'Shelf photo', type: 'CAMERA', key: 'k/b.jpg', viewPath: '/v1/visibility/captures/media?key=b' },
  ],
};

beforeEach(() => {
  [listCaptures, getCapture, approveCapture, rejectCapture, reviewPhoto, getConfig].forEach((f) => f.mockReset());
  getConfig.mockResolvedValue({ success: true, data: { frequencyPerMonth: 1 } });
  listCaptures.mockResolvedValue({ success: true, data: { captures: [ROW], pagination: { page: 1, limit: 25, total: 1, pages: 1 } } });
});

const open = async () => {
  render(<VisibilityCaptureQueue />);
  fireEvent.click(await screen.findByRole('button', { name: /review/i }));
};

describe('VISQ-RO — Gifsy view-only on a campaigns tenant', () => {
  it('RO1: single photo + reason → no Approve / Reject; the reason shows', async () => {
    getCapture.mockResolvedValue({ success: true, data: { capture: { ...DETAIL, reviewReadOnlyReason: REASON } } });
    await open();
    expect(await screen.findByTestId('capture-review-readonly')).toHaveTextContent(REASON);
    const dialog = screen.getByTestId('capture-review-dialog');
    expect(within(dialog).queryByRole('button', { name: /approve/i })).toBeNull();
    expect(within(dialog).queryByRole('button', { name: /reject/i })).toBeNull();
    expect(screen.queryByTestId('capture-review-actions')).toBeNull();
    expect(approveCapture).not.toHaveBeenCalled();
    expect(rejectCapture).not.toHaveBeenCalled();
  });

  it('RO2: multi photo + reason → no per-photo controls, no Approve all / Reject all; badges + reason show', async () => {
    getCapture.mockResolvedValue({ success: true, data: { capture: { ...MULTI, reviewReadOnlyReason: REASON } } });
    await open();
    expect(await screen.findByTestId('capture-review-readonly')).toHaveTextContent(REASON);
    const dialog = screen.getByTestId('capture-review-dialog');
    expect(within(dialog).queryByRole('button', { name: /approve/i })).toBeNull();
    expect(within(dialog).queryByRole('button', { name: /reject/i })).toBeNull();
    // Each photo still shows its decision badge (view only).
    expect(screen.getByTestId('photo-review-ph1')).toBeInTheDocument();
    expect(screen.getByTestId('photo-review-ph2')).toBeInTheDocument();
    expect(document.querySelector('[data-photo-controls]')).toBeNull();
    expect(reviewPhoto).not.toHaveBeenCalled();
  });

  it('RO3: Bajaj (no reviewReadOnlyReason) → the decision controls of before', async () => {
    getCapture.mockResolvedValue({ success: true, data: { capture: MULTI } });
    await open();
    expect(await screen.findByRole('button', { name: /^Approve all$/i })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /^Reject all$/i })).toBeInTheDocument();
    expect(document.querySelector('[data-photo-controls="ph1"]')).not.toBeNull();
    expect(screen.queryByTestId('capture-review-readonly')).toBeNull();
  });
});
