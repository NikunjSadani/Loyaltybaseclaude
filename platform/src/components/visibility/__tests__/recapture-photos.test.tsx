/**
 * recapture-photos.test.tsx — owner 2026-12-10 (every client): the "Re-capture flagged photos" form shows the kept
 * (approved) photo itself and each flagged photo as "Your last photo", tap → full-screen viewer. Covers the loaded /
 * loading (fixed-size placeholder) / list-failed (+ Retry) / image-failed (+ Retry, cache-buster) / no-photo-on-record
 * states, several flagged photos, accessibility names, that capture is never blocked, and the useLastCapturePhotos
 * hook (loading → ready, failure → Retry, disabled → no request).
 */
import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, renderHook, act, within } from '@testing-library/react';

const getSalesCapturePhotos = vi.fn();
vi.mock('@/lib/visibility', () => ({
  visibilityApi: {
    uploadSalesMedia: vi.fn(),
    getSalesCapturePhotos: (id: string) => getSalesCapturePhotos(id),
  },
  mediaViewUrl: (key: string) => `/api/visibility/captures/media?key=${encodeURIComponent(key)}`,
  rewriteMediaViewPath: (p: string) => p.replace(/^\/v1\//, '/api/'),
}));

import { VisibilityCaptureForm } from '@/components/visibility/VisibilityCaptureForm';
import {
  useLastCapturePhotos, lastPhotoAlt, type LastPhotosState,
} from '@/components/visibility/RecapturePhotos';
import type { SalesCapturePhotos, VisibilityFormSchema } from '@/lib/visibility-types';

const SCHEMA: VisibilityFormSchema = {
  captureGpsOnSubmit: false,
  fields: [
    { id: 'p1', type: 'CAMERA', label: 'Photo 1', required: true, order: 0 },
    { id: 'p2', type: 'CAMERA', label: 'Photo 2', required: true, order: 1 },
    { id: 'p3', type: 'CAMERA', label: 'Photo 3', required: true, order: 2 },
  ],
};
const REVIEWS = {
  p1: { status: 'REJECTED' as const, reasonCode: 'BLURRY' as const, reviewedAt: 'x', reviewedByUserId: 'g' },
  p2: { status: 'APPROVED' as const, reviewedAt: 'x', reviewedByUserId: 'g' },
  p3: { status: 'REJECTED' as const, reason: 'Too dark', reviewedAt: 'x', reviewedByUserId: 'g' },
};
const photo = (fieldId: string, label: string, status: 'approved' | 'needs_retake', reason: string | null = null) => ({
  fieldId, label, mediaKey: `visibility-media/t1/2026-12/${fieldId}.jpg`,
  viewPath: `/v1/visibility/captures/media?key=visibility-media%2Ft1%2F2026-12%2F${fieldId}.jpg&c=cap1`,
  status, reason, capturedAt: null, takenBy: 'Ravi',
});
const DATA: SalesCapturePhotos = {
  captureId: 'cap1', windowKey: '2026-12-P1', version: 2, status: 'CHANGES_REQUESTED', submittedBy: 'Ravi',
  submittedAt: null, captureReason: null, windowClosed: false,
  photos: [photo('p1', 'Photo 1', 'needs_retake', 'POSM not visible'), photo('p2', 'Photo 2', 'approved'), photo('p3', 'Photo 3', 'needs_retake', 'Too dark')],
};
const ready = (data: SalesCapturePhotos = DATA, retry = vi.fn()): LastPhotosState => ({ kind: 'ready', data, retry });

function renderForm(lastPhotos: LastPhotosState | null) {
  return render(
    <VisibilityCaptureForm schema={SCHEMA} photoReviews={REVIEWS} partialRecapture onSubmit={vi.fn()} lastPhotos={lastPhotos} />,
  );
}

beforeEach(() => { getSalesCapturePhotos.mockReset(); document.body.style.overflow = ''; });
afterEach(() => vi.clearAllMocks());

describe('Re-capture form — last capture photos', () => {
  it('the kept photo shows its image (alt "Approved photo 2") beside the kept words; each flagged photo shows "Your last photo"', () => {
    renderForm(ready());
    const kept = screen.getByTestId('carried-forward-p2');
    expect(kept).toHaveTextContent('Approved — kept from your last submission');
    const img = within(kept).getByAltText('Approved photo 2');
    expect(img).toHaveAttribute('src', '/api/visibility/captures/media?key=visibility-media%2Ft1%2F2026-12%2Fp2.jpg&c=cap1');
    // Both flagged photos, each with its own small thumbnail.
    expect(screen.getByAltText('Your last photo 1')).toHaveAttribute('src', expect.stringContaining('p1.jpg'));
    expect(screen.getByAltText('Your last photo 3')).toHaveAttribute('src', expect.stringContaining('p3.jpg'));
    expect(screen.getAllByText('Your last photo')).toHaveLength(2);
    // The thumbnails are buttons with a clear name; capture is still offered for the flagged photos.
    expect(screen.getByRole('button', { name: 'Approved photo 2 — tap to enlarge' })).toBeInTheDocument();
    expect(screen.getByTestId('camera-p1-open')).toBeInTheDocument();
    expect(screen.getByTestId('camera-p3-open')).toBeInTheDocument();
  });

  it('tapping a thumbnail opens the shared full-screen viewer on THAT photo (with its reason); close returns', () => {
    renderForm(ready());
    fireEvent.click(screen.getByTestId('last-photo-p3-open'));
    const box = screen.getByTestId('photo-lightbox');
    expect(within(box).getByTestId('photo-lightbox-label')).toHaveTextContent('Photo 3');
    expect(within(box).getByTestId('photo-lightbox-reason')).toHaveTextContent('Too dark');
    expect(within(box).getByTestId('photo-lightbox-counter')).toHaveTextContent('3 / 3');
    fireEvent.click(within(box).getByRole('button', { name: 'Close photo' }));
    expect(screen.queryByTestId('photo-lightbox')).not.toBeInTheDocument();
    fireEvent.click(screen.getByTestId('kept-photo-p2-open'));
    expect(screen.getByTestId('photo-lightbox-label')).toHaveTextContent('Photo 2');
  });

  it('loading → a FIXED 64 px placeholder per photo (no layout jump) and the camera is not blocked', () => {
    renderForm({ kind: 'loading', retry: vi.fn() });
    for (const id of ['kept-photo-p2', 'last-photo-p1', 'last-photo-p3']) {
      expect(screen.getByTestId(`${id}-loading`).className).toMatch(/\bh-16\b.*\bw-16\b/);
    }
    expect(screen.getByTestId('camera-p1-open')).not.toBeDisabled();
    expect(screen.getByRole('button', { name: /submit re-capture/i })).toBeInTheDocument();
  });

  it('the photo list failed (e.g. offline) → "Couldn\'t load photo · Retry" on each row; Retry re-fetches', () => {
    const retry = vi.fn();
    renderForm({ kind: 'error', error: 'Network down', retry });
    expect(screen.getByTestId('kept-photo-p2')).toHaveTextContent("Couldn't load photo");
    expect(screen.getByTestId('kept-photo-p2')).toHaveTextContent('Approved — kept from your last submission');
    expect(screen.getByTestId('kept-photo-p2-error').className).toMatch(/\bh-16\b/);
    fireEvent.click(screen.getByRole('button', { name: "Your last photo 1 — couldn't load. Retry" }));
    expect(retry).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('camera-p1-open')).toBeInTheDocument();
  });

  it('one image fails to load → that row says "Couldn\'t load photo · Retry"; Retry reloads with a cache-buster', () => {
    renderForm(ready());
    fireEvent.error(screen.getByAltText('Approved photo 2'));
    expect(screen.queryByAltText('Approved photo 2')).not.toBeInTheDocument();
    expect(screen.getByTestId('kept-photo-p2')).toHaveTextContent("Couldn't load photo");
    // The other photos are unaffected.
    expect(screen.getByAltText('Your last photo 1')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('kept-photo-p2-retry'));
    expect(screen.getByAltText('Approved photo 2').getAttribute('src')).toMatch(/&r=1$/);
  });

  it('an older capture with no photo for a field → "No photo on record" (never a blank / broken box)', () => {
    renderForm(ready({ ...DATA, photos: [DATA.photos[0]] }));
    expect(screen.getByTestId('kept-photo-p2')).toHaveTextContent('No photo on record');
    expect(screen.getByTestId('last-photo-p3')).toHaveTextContent('No photo on record');
    expect(screen.getByAltText('Your last photo 1')).toBeInTheDocument();
  });

  it('without lastPhotos the rows are exactly as before (no thumbnails)', () => {
    renderForm(null);
    expect(screen.getByTestId('carried-forward-p2')).toHaveTextContent('Approved — kept from your last submission');
    expect(screen.queryByRole('img')).not.toBeInTheDocument();
    expect(screen.queryByText('Your last photo')).not.toBeInTheDocument();
  });

  it('alt text helper: "Photo 2" → "Approved photo 2"; other labels keep the label', () => {
    expect(lastPhotoAlt('Approved', 'Photo 2')).toBe('Approved photo 2');
    expect(lastPhotoAlt('Your last', 'Counter')).toBe('Your last photo: Counter');
    expect(lastPhotoAlt('Approved', '  ')).toBe('Approved photo');
  });
});

describe('useLastCapturePhotos', () => {
  it('loading → ready with the capture photos (one request for the capture id)', async () => {
    getSalesCapturePhotos.mockResolvedValue({ success: true, data: DATA });
    const { result } = renderHook(() => useLastCapturePhotos('cap1', true));
    expect(result.current?.kind).toBe('loading');
    await waitFor(() => expect(result.current?.kind).toBe('ready'));
    expect(getSalesCapturePhotos).toHaveBeenCalledWith('cap1');
    expect(getSalesCapturePhotos).toHaveBeenCalledTimes(1);
  });

  it('a failure (success:false or a throw) → error; retry re-fetches and recovers', async () => {
    getSalesCapturePhotos.mockResolvedValueOnce({ success: false, error: 'Forbidden' });
    getSalesCapturePhotos.mockRejectedValueOnce(new Error('offline'));
    getSalesCapturePhotos.mockResolvedValueOnce({ success: true, data: DATA });
    const { result } = renderHook(() => useLastCapturePhotos('cap1', true));
    await waitFor(() => expect(result.current?.kind).toBe('error'));
    act(() => result.current!.retry());
    await waitFor(() => expect(result.current?.kind).toBe('error'));
    act(() => result.current!.retry());
    await waitFor(() => expect(result.current?.kind).toBe('ready'));
    expect(getSalesCapturePhotos).toHaveBeenCalledTimes(3);
  });

  it('disabled or no capture id → null and no request', () => {
    expect(renderHook(() => useLastCapturePhotos('cap1', false)).result.current).toBeNull();
    expect(renderHook(() => useLastCapturePhotos(null, true)).result.current).toBeNull();
    expect(getSalesCapturePhotos).not.toHaveBeenCalled();
  });
});
