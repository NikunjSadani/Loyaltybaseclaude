/**
 * photo-attempts.test.tsx — owner 2026-12-22: the sent-back photo BESIDE its reason (sales list row / outlet card /
 * Tasks / capture sheet) + "Previous attempts (N)" per photo, and the re-capture sheet's earlier attempts.
 * Covers: thumbnail beside reason (alt text, rewritten auth-gated src, tap → full screen), whole-capture reject (reason
 * once, photos without a repeated reason), the collapsible (closed → no request; open → loading skeleton → strip
 * oldest → newest with decision chip + reason; refusal = server words, no Retry; failure + Retry; empty), one request
 * per capture shared across photos, broken image → retry box, no rejectionPhotos → the text note of before, and the
 * re-capture form's open-by-default earlier attempts.
 */
import React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';

const getSalesCaptureHistory = vi.fn();
vi.mock('@/lib/visibility', () => ({
  visibilityApi: {
    uploadSalesMedia: vi.fn(),
    getSalesCapturePhotos: vi.fn(),
    getSalesCaptureHistory: (id: string) => getSalesCaptureHistory(id),
  },
  mediaViewUrl: (key: string) => `/api/visibility/captures/media?key=${encodeURIComponent(key)}`,
  rewriteMediaViewPath: (p: string) => p.replace(/^\/v1\//, '/api/'),
}));

import {
  attemptAlt,
  attemptsAsViewerPhotos,
  clearCaptureHistoryCache,
  PreviousAttempts,
  RejectionPhotoList,
} from '@/components/visibility/PhotoAttempts';
import { VisibilityRejectionNote } from '@/components/visibility/VisibilityRejectionNote';
import { VisibilityCaptureForm } from '@/components/visibility/VisibilityCaptureForm';
import type { SalesCaptureHistory, VisibilityFormSchema, VisibilityPhotoAttempt, VisibilityRejectionPhoto } from '@/lib/visibility-types';

const vp = (k: string) => `/v1/visibility/captures/media?key=${k}&c=cap1`;
const RP: VisibilityRejectionPhoto = { fieldId: 'w2', label: 'Counter', reason: 'Photo is blurry / unclear', viewPath: vp('b3'), previousAttempts: 2 };
const attempt = (n: number, over: Partial<VisibilityPhotoAttempt> = {}): VisibilityPhotoAttempt => ({
  attempt: n, version: n, mediaKey: `b${n}`, viewPath: vp(`b${n}`), submittedAt: '2026-12-03T05:00:00.000Z', submittedBy: 'Ravi',
  decision: 'REJECTED', reasonCode: 'BLURRY', reasonLabel: 'Photo is blurry / unclear', reason: null,
  reasonText: 'Photo is blurry / unclear', wholeCapture: false, reviewer: 'Reviewer', reviewedAt: null, current: false, ...over,
});
const HISTORY: SalesCaptureHistory = {
  captureId: 'cap1', windowKey: '2026-12-P1', currentVersion: 3, status: 'CHANGES_REQUESTED',
  photos: [
    {
      fieldId: 'w2', label: 'Counter',
      attempts: [
        attempt(1, { reasonCode: 'POSM_NOT_VISIBLE', reasonLabel: 'POSM not visible', reasonText: 'POSM not visible' }),
        attempt(2),
        attempt(3, { current: true }),
      ],
    },
    { fieldId: 'w1', label: 'Window', attempts: [attempt(1, { mediaKey: 'a1', decision: 'APPROVED', reasonText: null, reasonCode: null, reasonLabel: null, current: true })] },
  ],
};

beforeEach(() => {
  clearCaptureHistoryCache();
  getSalesCaptureHistory.mockReset();
  getSalesCaptureHistory.mockResolvedValue({ success: true, data: HISTORY });
});

describe('attemptAlt', () => {
  it('"Attempt 2 — rejected: <reason>" / approved / no reason recorded', () => {
    expect(attemptAlt(attempt(2))).toBe('Attempt 2 — rejected: Photo is blurry / unclear');
    expect(attemptAlt(attempt(1, { decision: 'APPROVED' }))).toBe('Attempt 1 — approved');
    expect(attemptAlt(attempt(1, { reasonText: null, reasonLabel: null }))).toBe('Attempt 1 — rejected: No reason recorded');
  });
});

describe('RejectionPhotoList — photo beside the reason', () => {
  it('thumbnail BESIDE its reason, auth-gated src, tap → full-screen viewer with the reason', () => {
    render(<RejectionPhotoList captureId="cap1" photos={[RP]} testId="rp" />);
    const row = screen.getByTestId('rp-w2');
    const img = within(row).getByRole('img', { name: 'Counter — rejected: Photo is blurry / unclear' });
    expect(img.getAttribute('src')).toBe('/api/visibility/captures/media?key=b3&c=cap1');
    expect(row.textContent).toContain('Counter: Photo is blurry / unclear');
    fireEvent.click(screen.getByTestId('rp-w2-thumb-open'));
    expect(screen.getByTestId('photo-lightbox')).toBeTruthy();
    expect(screen.getByTestId('photo-lightbox-reason').textContent).toContain('Photo is blurry / unclear');
  });

  it('collapsed by default → "Previous attempts (2)", NO request until opened', () => {
    render(<RejectionPhotoList captureId="cap1" photos={[RP]} testId="rp" />);
    const toggle = screen.getByTestId('rp-w2-prev-toggle');
    expect(toggle.textContent).toContain('Previous attempts (2)');
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(getSalesCaptureHistory).not.toHaveBeenCalled();
  });

  it('opened → skeleton, then the earlier photos oldest → newest with chip + reason (never the current one)', async () => {
    let resolve!: (v: unknown) => void;
    getSalesCaptureHistory.mockReturnValue(new Promise((r) => { resolve = r; }));
    render(<RejectionPhotoList captureId="cap1" photos={[RP]} testId="rp" />);
    fireEvent.click(screen.getByTestId('rp-w2-prev-toggle'));
    expect(screen.getByTestId('rp-w2-prev-loading')).toBeTruthy();
    resolve({ success: true, data: HISTORY });
    const strip = await screen.findByTestId('rp-w2-prev-strip');
    const imgs = within(strip).getAllByRole('img');
    expect(imgs.map((i) => i.getAttribute('alt'))).toEqual([
      'Attempt 1 — rejected: POSM not visible',
      'Attempt 2 — rejected: Photo is blurry / unclear',
    ]);
    expect(within(strip).getAllByTestId('attempt-chip-rejected')).toHaveLength(2);
    expect(screen.getByTestId('rp-w2-prev-strip-reason-1').textContent).toBe('POSM not visible');
    expect(screen.getByTestId('rp-w2-prev-toggle').getAttribute('aria-expanded')).toBe('true');
    // Tap an earlier photo → full screen, captioned with the attempt.
    fireEvent.click(screen.getByTestId('rp-w2-prev-strip-thumb-1-open'));
    expect(screen.getByTestId('photo-lightbox-label').textContent).toBe('Counter · Attempt 1 — rejected: POSM not visible');
  });

  it('one request per capture, shared by several photos', async () => {
    const other: VisibilityRejectionPhoto = { ...RP, fieldId: 'w1', label: 'Window', previousAttempts: 1 };
    render(<RejectionPhotoList captureId="cap1" photos={[RP, other]} testId="rp" />);
    fireEvent.click(screen.getByTestId('rp-w2-prev-toggle'));
    fireEvent.click(screen.getByTestId('rp-w1-prev-toggle'));
    await screen.findByTestId('rp-w2-prev-strip');
    await screen.findByTestId('rp-w1-prev-empty'); // w1's only photo is the current one
    expect(getSalesCaptureHistory).toHaveBeenCalledTimes(1);
  });

  it('refused (4xx) → the server words, no Retry; failed (5xx) → generic + Retry that asks again', async () => {
    getSalesCaptureHistory.mockResolvedValueOnce({ success: false, status: 403, error: 'This outlet is not within your team.' });
    const { unmount } = render(<RejectionPhotoList captureId="cap1" photos={[RP]} testId="rp" />);
    fireEvent.click(screen.getByTestId('rp-w2-prev-toggle'));
    expect((await screen.findByTestId('rp-w2-prev-error')).textContent).toContain('This outlet is not within your team.');
    expect(screen.queryByTestId('rp-w2-prev-retry')).toBeNull();
    unmount();

    clearCaptureHistoryCache();
    getSalesCaptureHistory.mockResolvedValueOnce({ success: false, status: 503, error: 'x' });
    render(<RejectionPhotoList captureId="cap1" photos={[RP]} testId="rp" />);
    fireEvent.click(screen.getByTestId('rp-w2-prev-toggle'));
    expect((await screen.findByTestId('rp-w2-prev-error')).textContent).toContain("Couldn't load earlier photos");
    fireEvent.click(screen.getByTestId('rp-w2-prev-retry'));
    await screen.findByTestId('rp-w2-prev-strip');
    expect(getSalesCaptureHistory).toHaveBeenCalledTimes(3); // refused + failed + the Retry
  });

  it('a broken thumbnail keeps its box and offers a retry (never a broken image)', () => {
    render(<RejectionPhotoList captureId="cap1" photos={[RP]} testId="rp" />);
    fireEvent.error(screen.getByTestId('rp-w2-thumb-img'));
    const retry = screen.getByTestId('rp-w2-thumb-error');
    expect(retry.getAttribute('aria-label')).toContain("couldn't load");
    fireEvent.click(retry);
    expect(screen.getByTestId('rp-w2-thumb-img').getAttribute('src')).toContain('&r=1');
  });

  it('previousAttempts 0 → no "Previous attempts" at all', () => {
    render(<RejectionPhotoList captureId="cap1" photos={[{ ...RP, previousAttempts: 0 }]} testId="rp" />);
    expect(screen.queryByText(/Previous attempts/)).toBeNull();
  });

  it('PreviousAttempts count 0 renders nothing', () => {
    const { container } = render(<PreviousAttempts captureId="cap1" fieldId="w2" label="Counter" count={0} testId="pa" />);
    expect(container.innerHTML).toBe('');
  });
});

describe('VisibilityRejectionNote with rejectionPhotos', () => {
  it('CHANGES_REQUESTED → headline + photo beside each reason (replaces the text list, even with hidePhotoList)', () => {
    render(
      <VisibilityRejectionNote
        row={{ status: 'CHANGES_REQUESTED', captureId: 'cap1', flaggedPhotos: [{ fieldId: 'w2', label: 'Counter', reason: 'x' }], rejectionPhotos: [RP] }}
        hidePhotoList
        testId="note"
      />,
    );
    expect(screen.getByTestId('note').textContent).toContain('Some photos flagged');
    expect(screen.getByTestId('note-photos-w2')).toBeTruthy();
  });

  it('REJECTED → the reason ONCE, photos labelled without repeating it', () => {
    render(
      <VisibilityRejectionNote
        compact
        row={{ status: 'REJECTED', captureId: 'cap1', rejectionReasonText: 'Wrong outlet', rejectionPhotos: [{ ...RP, reason: null, previousAttempts: 0 }] }}
        testId="note"
      />,
    );
    const text = screen.getByTestId('note').textContent ?? '';
    expect(text.match(/Wrong outlet/g)).toHaveLength(1);
    expect(screen.getByRole('img', { name: 'Counter — rejected' })).toBeTruthy();
  });

  it('no rejectionPhotos → exactly the text note of before (no images)', () => {
    render(
      <VisibilityRejectionNote row={{ status: 'CHANGES_REQUESTED', flaggedPhotos: [{ fieldId: 'w2', label: 'Counter', reason: 'Blurry' }] }} testId="note" />,
    );
    expect(screen.getByTestId('note-photos').textContent).toContain('Counter: Blurry');
    expect(screen.queryByRole('img')).toBeNull();
  });
});

describe('re-capture sheet form — earlier attempts', () => {
  const SCHEMA: VisibilityFormSchema = {
    captureGpsOnSubmit: false,
    fields: [
      { id: 'w1', type: 'CAMERA', label: 'Window', required: true, order: 0 },
      { id: 'w2', type: 'CAMERA', label: 'Counter', required: true, order: 1 },
    ],
  };
  const REVIEWS = {
    w1: { status: 'APPROVED' as const, reviewedAt: 'x', reviewedByUserId: 'g' },
    w2: { status: 'REJECTED' as const, reasonCode: 'BLURRY' as const, reviewedAt: 'x', reviewedByUserId: 'g' },
  };

  it('a flagged photo with earlier attempts shows them OPEN by default; absent prop → nothing new', async () => {
    const { unmount } = render(
      <VisibilityCaptureForm
        schema={SCHEMA}
        photoReviews={REVIEWS}
        partialRecapture
        onSubmit={vi.fn()}
        previousAttempts={{ captureId: 'cap1', counts: { w2: 2 } }}
      />,
    );
    expect(screen.getByTestId('previous-attempts-w2-toggle').getAttribute('aria-expanded')).toBe('true');
    await screen.findByTestId('previous-attempts-w2-strip');
    expect(screen.queryByTestId('previous-attempts-w1')).toBeNull();
    unmount();
    render(<VisibilityCaptureForm schema={SCHEMA} photoReviews={REVIEWS} partialRecapture onSubmit={vi.fn()} />);
    expect(screen.queryByText(/Previous attempts/)).toBeNull();
  });
});

describe('Tasks — buildPhotoCaptureTaskItems carries the photos beside the reason', () => {
  it('sent-back row with rejectionPhotos → item.rejection; without → no key (text subtitle only)', async () => {
    const { buildPhotoCaptureTaskItems } = await import('@/lib/sales-tasks');
    const base = {
      outletCode: 'OC', outletName: 'Shop', zone: null, state: null, outletType: null, currentVersion: 2,
      rejectionReason: null, windowState: 'rejected' as const, canCapture: true,
    };
    const items = buildPhotoCaptureTaskItems({
      windowKey: '2026-12-P1', window: { startDay: 1, endDay: 31 }, levelAllowed: true, members: [],
      outlets: [
        { ...base, outletId: 'o1', captureId: 'cap1', status: 'REJECTED', rejectionReasonText: 'Wrong outlet', rejectionPhotos: [{ ...RP, reason: null }] },
        { ...base, outletId: 'o2', captureId: 'cap2', status: 'REJECTED', rejectionReasonText: 'Wrong outlet' },
      ],
    } as never);
    expect(items[0].rejection).toEqual({ captureId: 'cap1', photos: [{ ...RP, reason: null }], captureReason: 'Wrong outlet' });
    expect(items[1]).not.toHaveProperty('rejection');
  });
});

describe('whole-capture re-take form — inline earlier attempts per photo', () => {
  const SCHEMA: VisibilityFormSchema = {
    captureGpsOnSubmit: false,
    fields: [
      { id: 'w1', type: 'CAMERA', label: 'Window', required: true, order: 0 },
      { id: 'w2', type: 'CAMERA', label: 'Counter', required: true, order: 1 },
    ],
  };
  it('each photo field shows its rejected photo + earlier attempts (open) above the camera; absent → nothing new', async () => {
    const { unmount } = render(
      <VisibilityCaptureForm
        schema={SCHEMA}
        onSubmit={vi.fn()}
        rejectedRetake={{
          captureId: 'cap1',
          captureReason: 'Wrong outlet',
          photos: [
            { fieldId: 'w1', label: 'Window', reason: null, viewPath: vp('a2'), previousAttempts: 0 },
            { ...RP, reason: null },
          ],
        }}
      />,
    );
    expect(screen.getByRole('img', { name: 'Your last photo: Window — rejected: Wrong outlet' })).toBeTruthy();
    expect(screen.queryByTestId('retake-history-w1-prev')).toBeNull();
    expect(screen.getByTestId('retake-history-w2-prev-toggle').getAttribute('aria-expanded')).toBe('true');
    await screen.findByTestId('retake-history-w2-prev-strip');
    unmount();
    render(<VisibilityCaptureForm schema={SCHEMA} onSubmit={vi.fn()} />);
    expect(screen.queryByText(/Your last photo/)).toBeNull();
  });
});

describe('earlier attempts in the full-screen viewer (staging UI check 2026-12-22)', () => {
  it('a superseded REJECTED attempt reads "Rejected" (not "Needs re-take"); REPLACED reads "Replaced" (not "Waiting")', () => {
    const photos = attemptsAsViewerPhotos('Counter', [
      attempt(1),
      attempt(2, { decision: 'REPLACED', reasonText: null }),
      attempt(3, { decision: 'APPROVED', reasonText: null }),
    ]);
    expect(photos.map((p) => p.status)).toEqual(['rejected', 'replaced', 'approved']);
    expect(photos[0].reason).toBe('Photo is blurry / unclear');
    expect(photos[1].reason).toBeNull();
  });

  it('the strip labels the time as when the photo was sent', async () => {
    clearCaptureHistoryCache();
    render(<PreviousAttempts captureId="cap1" fieldId="w2" label="Counter" count={2} testId="pa-sent" />);
    fireEvent.click(screen.getByRole('button', { name: /Previous attempts/ }));
    const strip = await screen.findByTestId('pa-sent-strip');
    expect(within(strip).getAllByText(/^Sent /).length).toBeGreaterThan(0);
  });
});
