/// <reference types="vitest/globals" />
/**
 * VISQ-ATT — previous attempts in the admin review dialog (owner 2026-12-22): each photo card shows that field's
 * EARLIER photos (oldest → newest) with alt text, decision chip, reason and "Reviewed by <reviewer> · <when>"; a field with no
 * earlier photo (or no photoHistory at all) renders nothing new; a broken thumbnail shows a Retry placeholder.
 */
import React from 'react';
import { render, screen, fireEvent, within } from '@testing-library/react';
import { vi, describe, it, expect, beforeEach } from 'vitest';

const listCaptures = vi.fn();
const getCapture = vi.fn();
const getConfig = vi.fn();

vi.mock('@/lib/visibility', () => ({
  visibilityApi: {
    listCaptures: (...a: unknown[]) => listCaptures(...a),
    getCapture: (...a: unknown[]) => getCapture(...a),
    approveCapture: vi.fn(),
    rejectCapture: vi.fn(),
    reviewPhoto: vi.fn(),
    getConfig: (...a: unknown[]) => getConfig(...a),
  },
  mediaViewUrl: (k: string) => `/api/visibility/captures/media?key=${k}`,
  rewriteMediaViewPath: (p: string) => p.replace(/^\/v1\//, '/api/'),
}));

import { VisibilityCaptureQueue, ATTEMPTS_PANEL_EST_PX } from '../VisibilityCaptureQueue';

const ROW = {
  id: 'cap-1', outletId: 'o1', outletCode: 'OUT-1', outletName: 'Sharma Store', windowKey: '2026-07-P2',
  status: 'SUBMITTED' as const, currentVersion: 3, geoFenceOk: true, distanceMeters: 10, captureAccuracy: 12,
  capturedAt: null, receivedAt: '2026-07-20T08:00:00.000Z', rejectionReasonCode: null,
  submittedBy: { id: 'u1', employeeCode: 'XSR-9' },
};

const vp = (k: string) => `/v1/visibility/captures/media?key=${k}&c=cap-1`;
const attempt = (over: Record<string, unknown>) => ({
  attempt: 1, version: 1, mediaKey: 'k1', viewPath: vp('k1'), submittedAt: '2026-07-18T08:00:00.000Z', submittedBy: 'Ravi',
  decision: 'REJECTED', reasonCode: 'BLURRY', reasonLabel: 'Photo is blurry / unclear', reason: null,
  reasonText: 'Photo is blurry / unclear', wholeCapture: false, reviewer: 'Asha Reviewer',
  reviewedAt: '2026-07-18T09:00:00.000Z', current: false, ...over,
});

const DETAIL = {
  ...ROW,
  clientId: 'c1', formVersion: 1, formValues: {}, captureLat: 19.1, captureLng: 72.8,
  media: [
    { fieldId: 'ph1', label: 'Front photo', type: 'CAMERA', key: 'a', viewPath: '/v1/visibility/captures/media?key=a' },
    { fieldId: 'ph2', label: 'Shelf photo', type: 'CAMERA', key: 'k3', viewPath: vp('k3') },
  ],
  geo: [],
  geoFence: { geoFenceOk: true, distanceMeters: 10, captureLat: 19.1, captureLng: 72.8, captureAccuracy: 12 },
  duplicateMatches: [],
  submissions: [],
  approvedBy: null,
  photoHistory: [
    { fieldId: 'ph1', label: 'Front photo', attempts: [attempt({ mediaKey: 'a', viewPath: vp('a'), decision: 'APPROVED', reasonText: null, current: true })] },
    {
      fieldId: 'ph2', label: 'Shelf photo', attempts: [
        attempt({}),
        attempt({ attempt: 2, version: 2, mediaKey: 'k2', viewPath: vp('k2'), reasonCode: 'OTHER', reasonText: 'Other — Shelf empty', reviewer: 'Bala Reviewer' }),
        attempt({ attempt: 3, version: 3, mediaKey: 'k3', viewPath: vp('k3'), decision: 'PENDING', reasonText: null, reviewer: null, reviewedAt: null, current: true }),
      ],
    },
  ],
};

beforeEach(() => {
  listCaptures.mockReset();
  getCapture.mockReset();
  getConfig.mockReset();
  getConfig.mockResolvedValue({ success: true, data: { frequencyPerMonth: 2 } });
  listCaptures.mockResolvedValue({ success: true, data: { captures: [ROW], pagination: { page: 1, limit: 25, total: 1, pages: 1 } } });
  getCapture.mockResolvedValue({ success: true, data: { capture: DETAIL } });
});

async function openReview() {
  render(<VisibilityCaptureQueue />);
  fireEvent.click(await screen.findByRole('button', { name: /review/i }));
  await screen.findByTestId('photo-card-ph2');
}

describe('VISQ-ATT — previous attempts in the review dialog', () => {
  it('shows earlier photos oldest → newest with alt text, chip, reason and reviewer — beside the current photo', async () => {
    await openReview();
    const panel = within(screen.getByTestId('photo-card-ph2')).getByTestId('photo-attempts-ph2');
    expect(within(panel).getByText('Previous attempts (2)')).toBeInTheDocument();
    const imgs = within(panel).getAllByRole('img');
    expect(imgs.map((i) => i.getAttribute('alt'))).toEqual([
      'Attempt 1 — rejected: Photo is blurry / unclear',
      'Attempt 2 — rejected: Other — Shelf empty',
    ]);
    expect(imgs[0].getAttribute('src')).toBe('/api/visibility/captures/media?key=k1&c=cap-1');
    expect(within(panel).getAllByTestId('attempt-chip-rejected')).toHaveLength(2);
    expect(within(panel).getByTestId('photo-attempts-ph2-reason-2')).toHaveTextContent('Other — Shelf empty');
    expect(within(panel).getByTestId('photo-attempts-ph2-by-1')).toHaveTextContent(/^Reviewed by Asha Reviewer · /);
    expect(within(panel).getByTestId('photo-attempts-ph2-by-2')).toHaveTextContent(/Bala Reviewer/);
    // Opens full size in a new tab, like the current photo.
    const link = within(panel).getByRole('link', { name: /Open Shelf photo: Attempt 1 — rejected/ });
    expect(link).toHaveAttribute('target', '_blank');
    // The current photo is NOT repeated in the strip.
    expect(within(panel).queryByText(/Attempt 3/)).toBeNull();
  });

  it('a field whose only photo is the current one renders no "Previous attempts"', async () => {
    await openReview();
    expect(within(screen.getByTestId('photo-card-ph1')).queryByText(/Previous attempts/)).toBeNull();
    expect(screen.queryByTestId('photo-attempts-ph1')).toBeNull();
  });

  it('no photoHistory at all (older payload) → nothing new renders', async () => {
    const { photoHistory: _omit, ...rest } = DETAIL;
    void _omit;
    getCapture.mockResolvedValue({ success: true, data: { capture: rest } });
    await openReview();
    expect(screen.queryByText(/Previous attempts/)).toBeNull();
  });

  it('a broken thumbnail shows a Retry placeholder (never a broken image); Retry reloads it', async () => {
    await openReview();
    const img = screen.getByTestId('photo-attempts-ph2-thumb-1-img');
    fireEvent.error(img);
    const retry = await screen.findByRole('button', { name: /Attempt 1 — rejected.*couldn't load\. Retry/ });
    fireEvent.click(retry);
    expect(screen.getByTestId('photo-attempts-ph2-thumb-1-img').getAttribute('src')).toContain('&r=1');
  });
  it('photo-height rule: the attempts panel comes off the photo height (no extra scroll); none → classes unchanged', async () => {
    await openReview();
    const img = screen.getByTestId('photo-img-ph2');
    expect(img.className).toContain('sm:h-[var(--guide-photo-h)]');
    // Before layout is measured (jsdom) the estimate is used.
    expect(img.getAttribute('style') ?? '').toContain(`- ${ATTEMPTS_PANEL_EST_PX}px`);
  });

  it('no earlier photo anywhere → the photo height classes are exactly the old ones (no CSS variable)', async () => {
    const { photoHistory: _omit, ...rest } = DETAIL;
    void _omit;
    getCapture.mockResolvedValue({ success: true, data: { capture: rest } });
    await openReview();
    const img = screen.getByTestId('photo-img-ph2');
    expect(img.className).not.toContain('--guide-photo-h');
    expect(img.getAttribute('style')).toBeNull();
  });

  it('a field with earlier photos but NO current photo still shows them ("no current photo")', async () => {
    getCapture.mockResolvedValue({
      success: true,
      data: {
        capture: {
          ...DETAIL,
          photoHistory: [
            ...DETAIL.photoHistory,
            { fieldId: 'ph9', label: 'Counter photo', attempts: [attempt({ mediaKey: 'z1', viewPath: vp('z1'), reasonText: 'Wrong outlet' })] },
          ],
        },
      },
    });
    await openReview();
    const block = screen.getByTestId('photo-attempts-orphan-ph9');
    expect(block).toHaveTextContent('Counter photo');
    expect(block).toHaveTextContent('no current photo');
    expect(within(block).getByRole('img', { name: 'Attempt 1 — rejected: Wrong outlet' })).toBeInTheDocument();
  });
});
