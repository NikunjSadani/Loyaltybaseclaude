/**
 * recapture-photos.test.tsx — owner 2026-12-10 (every client): the "Re-capture flagged photos" form shows the kept
 * (approved) photo itself and each flagged photo as "Your last photo", tap → full-screen viewer. Covers the loaded /
 * loading (fixed-size placeholder + ONE live region) / list refused (4xx: the server's message once, no Retry) / list
 * failed (offline / 5xx: one Retry for the list) / image-failed (+ per-image Retry, cache-buster) / no-photo-on-record
 * ("Not in your last submission") states, several flagged photos, accessibility names, the viewer (portalled, current
 * form labels), that capture is never blocked, and the useLastCapturePhotos hook (loading → ready, 4xx vs 5xx, a stale
 * answer for an earlier capture id is dropped, disabled → no request).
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

  it('loading → a FIXED 64 px placeholder per photo (no layout jump), ONE live region, and the camera is not blocked', async () => {
    renderForm({ kind: 'loading', retry: vi.fn() });
    for (const id of ['kept-photo-p2', 'last-photo-p1', 'last-photo-p3']) {
      expect(screen.getByTestId(`${id}-loading`).className).toMatch(/\bh-16\b.*\bw-16\b/);
    }
    // One polite status for the whole list — never one per row. It mounts EMPTY and the text is inserted after
    // (screen readers skip text already present when a live region appears).
    const live = screen.getAllByRole('status');
    expect(live).toHaveLength(1);
    expect(live[0]).toHaveTextContent('');
    await waitFor(() => expect(live[0]).toHaveTextContent('Loading your last photos…'), { timeout: 3000 });
    expect(screen.getByTestId('camera-p1-open')).not.toBeDisabled();
    expect(screen.getByRole('button', { name: /submit re-capture/i })).toBeInTheDocument();
  });

  it('the list was REFUSED (4xx) → the server message ONCE above the rows, no Retry anywhere', () => {
    renderForm({ kind: 'error', error: 'This capture can no longer be re-captured.', retryable: false, retry: vi.fn() });
    expect(screen.getAllByText('This capture can no longer be re-captured.')).toHaveLength(1);
    expect(screen.getByTestId('last-photos-error')).toBeVisible();
    expect(screen.queryByRole('button', { name: /retry/i })).not.toBeInTheDocument();
    // Rows keep their fixed box; the kept words are unchanged; capture is still offered.
    expect(screen.getByTestId('kept-photo-p2-error').className).toMatch(/\bh-16\b/);
    expect(screen.getByTestId('kept-photo-p2')).toHaveTextContent('Approved — kept from your last submission');
    expect(screen.getByTestId('kept-photo-p2')).not.toHaveTextContent("Couldn't load");
    expect(screen.getByTestId('camera-p1-open')).toBeInTheDocument();
  });

  it('the list FAILED (offline / 5xx) → "Couldn\'t load your last photos" once + ONE Retry for the list', () => {
    const retry = vi.fn();
    renderForm({ kind: 'error', error: "Couldn't load your last photos", retryable: true, retry });
    expect(screen.getAllByText("Couldn't load your last photos")).toHaveLength(1);
    const buttons = screen.getAllByRole('button', { name: /retry/i });
    expect(buttons).toHaveLength(1);
    fireEvent.click(buttons[0]);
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

  it('a carried-forward field with no photo on record → "Not in your last submission" (never "kept")', () => {
    renderForm(ready({ ...DATA, photos: [DATA.photos[0]] }));
    const kept = screen.getByTestId('carried-forward-p2');
    expect(kept).toHaveTextContent('Not in your last submission');
    expect(kept).not.toHaveTextContent(/kept from your last submission/i);
  });

  it('a kept photo that exists keeps "Approved — kept from your last submission"; while loading the words are unchanged', () => {
    const { unmount } = renderForm(ready());
    expect(screen.getByTestId('carried-forward-p2')).toHaveTextContent('Approved — kept from your last submission');
    unmount();
    renderForm({ kind: 'loading', retry: vi.fn() });
    expect(screen.getByTestId('carried-forward-p2')).toHaveTextContent('Approved — kept from your last submission');
  });

  it('thumbnails load lazily + decode async; the visual "Tap to enlarge" is hidden from screen readers', () => {
    renderForm(ready());
    const img = screen.getByAltText('Approved photo 2');
    expect(img).toHaveAttribute('loading', 'lazy');
    expect(img).toHaveAttribute('decoding', 'async');
    for (const hint of screen.getAllByText('Tap to enlarge')) expect(hint).toHaveAttribute('aria-hidden', 'true');
  });

  it('the viewer header uses the CURRENT form label (matching the row), not the stored one', () => {
    const renamed = { ...DATA, photos: DATA.photos.map((p) => (p.fieldId === 'p3' ? { ...p, label: 'Old label' } : p)) };
    render(
      <VisibilityCaptureForm
        schema={{ ...SCHEMA, fields: SCHEMA.fields.map((f) => (f.id === 'p3' ? { ...f, label: 'Shelf strip' } : f)) }}
        photoReviews={REVIEWS}
        partialRecapture
        onSubmit={vi.fn()}
        lastPhotos={ready(renamed)}
      />,
    );
    fireEvent.click(screen.getByTestId('last-photo-p3-open'));
    expect(screen.getByTestId('photo-lightbox-label')).toHaveTextContent('Shelf strip');
    expect(screen.getByTestId('photo-lightbox-label')).not.toHaveTextContent('Old label');
  });

  it('the viewer is portalled to <body> — it stays visible even when the form area is hidden (location gate)', () => {
    const { container } = render(
      <div hidden data-testid="gate-hidden-area">
        <VisibilityCaptureForm schema={SCHEMA} photoReviews={REVIEWS} partialRecapture onSubmit={vi.fn()} lastPhotos={ready()} />
      </div>,
    );
    fireEvent.click(screen.getByTestId('kept-photo-p2-open'));
    const box = screen.getByTestId('photo-lightbox');
    expect(container.contains(box)).toBe(false);
    expect(box.parentElement).toBe(document.body);
    expect(screen.getByTestId('gate-hidden-area').contains(box)).toBe(false);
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

describe('Re-capture form + useLastCapturePhotos together', () => {
  function Harness({ id }: { id: string }) {
    const state = useLastCapturePhotos(id, true);
    return <VisibilityCaptureForm schema={SCHEMA} photoReviews={REVIEWS} partialRecapture onSubmit={vi.fn()} lastPhotos={state} />;
  }

  it('5xx → one Retry; tapping it refetches the list exactly once and shows the photos', async () => {
    getSalesCapturePhotos.mockResolvedValueOnce({ success: false, error: 'Bad Gateway', status: 502 });
    getSalesCapturePhotos.mockResolvedValueOnce({ success: true, data: DATA });
    render(<Harness id="cap1" />);
    const retry = await screen.findByRole('button', { name: /retry/i });
    expect(screen.getAllByRole('button', { name: /retry/i })).toHaveLength(1);
    fireEvent.click(retry);
    expect(await screen.findByAltText('Approved photo 2')).toBeInTheDocument();
    expect(getSalesCapturePhotos).toHaveBeenCalledTimes(2);
  });

  it('403 → the server message once, no Retry', async () => {
    getSalesCapturePhotos.mockResolvedValueOnce({ success: false, error: 'Your role cannot view visibility photos.', status: 403 });
    render(<Harness id="cap1" />);
    expect(await screen.findByText('Your role cannot view visibility photos.')).toBeVisible();
    expect(screen.getAllByText('Your role cannot view visibility photos.')).toHaveLength(1);
    expect(screen.queryByRole('button', { name: /retry/i })).not.toBeInTheDocument();
    expect(getSalesCapturePhotos).toHaveBeenCalledTimes(1);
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

  it('a 4xx → error with the SERVER message, not retryable', async () => {
    getSalesCapturePhotos.mockResolvedValueOnce({ success: false, error: 'Your role cannot view visibility photos.', status: 403 });
    const { result } = renderHook(() => useLastCapturePhotos('cap1', true));
    await waitFor(() => expect(result.current?.kind).toBe('error'));
    expect(result.current).toMatchObject({ kind: 'error', error: 'Your role cannot view visibility photos.', retryable: false });
  });

  it('a 5xx / a throw (offline) → the generic message, retryable; retry refetches ONCE per tap and recovers', async () => {
    getSalesCapturePhotos.mockResolvedValueOnce({ success: false, error: 'Internal Server Error', status: 500 });
    getSalesCapturePhotos.mockRejectedValueOnce(new Error('offline'));
    getSalesCapturePhotos.mockResolvedValueOnce({ success: true, data: DATA });
    const { result } = renderHook(() => useLastCapturePhotos('cap1', true));
    await waitFor(() => expect(result.current?.kind).toBe('error'));
    expect(result.current).toMatchObject({ error: "Couldn't load your last photos", retryable: true });
    act(() => result.current!.retry());
    await waitFor(() => expect(getSalesCapturePhotos).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(result.current).toMatchObject({ kind: 'error', retryable: true }));
    act(() => result.current!.retry());
    await waitFor(() => expect(result.current?.kind).toBe('ready'));
    expect(getSalesCapturePhotos).toHaveBeenCalledTimes(3);
  });

  it('a 408 / 429 / a status-less failure are retryable (not a definite refusal)', async () => {
    for (const r of [
      { success: false, error: 'Request Timeout', status: 408 },
      { success: false, error: 'Too Many Requests', status: 429 },
      { success: false, error: 'The server’s reply was cut off' },
    ]) {
      getSalesCapturePhotos.mockReset();
      getSalesCapturePhotos.mockResolvedValueOnce(r);
      const { result, unmount } = renderHook(() => useLastCapturePhotos('cap1', true));
      await waitFor(() => expect(result.current?.kind).toBe('error'));
      expect(result.current).toMatchObject({ error: "Couldn't load your last photos", retryable: true });
      unmount();
    }
  });

  it('a stale answer (the capture id changed mid-flight) is ignored — only the current capture photos are shown', async () => {
    let resolveFirst!: (v: unknown) => void;
    getSalesCapturePhotos.mockImplementationOnce(() => new Promise((r) => { resolveFirst = r; }));
    const second = { ...DATA, captureId: 'cap2', photos: [photo('p2', 'Photo 2', 'approved')] };
    getSalesCapturePhotos.mockResolvedValueOnce({ success: true, data: second });
    const { result, rerender } = renderHook(({ id }) => useLastCapturePhotos(id, true), { initialProps: { id: 'cap1' } });
    await waitFor(() => expect(getSalesCapturePhotos).toHaveBeenCalledWith('cap1'));
    rerender({ id: 'cap2' });
    await waitFor(() => expect(result.current?.kind).toBe('ready'));
    expect(result.current).toMatchObject({ kind: 'ready', data: { captureId: 'cap2' } });
    // The earlier capture's answer lands late → dropped.
    await act(async () => { resolveFirst({ success: true, data: DATA }); });
    expect(result.current).toMatchObject({ kind: 'ready', data: { captureId: 'cap2' } });
    expect(getSalesCapturePhotos).toHaveBeenCalledTimes(2);
  });

  it('disabled or no capture id → null and no request', () => {
    expect(renderHook(() => useLastCapturePhotos('cap1', false)).result.current).toBeNull();
    expect(renderHook(() => useLastCapturePhotos(null, true)).result.current).toBeNull();
    expect(getSalesCapturePhotos).not.toHaveBeenCalled();
  });
});
