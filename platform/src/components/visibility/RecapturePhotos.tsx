'use client';

/**
 * Re-capture photos (owner 2026-12-10, EVERY client — no flag): on the rep's "Re-capture flagged photos" sheet, each
 * kept (approved) photo shows the photo itself and each flagged photo shows "Your last photo" — small thumbnails, tap to
 * open the shared full-screen viewer (SalesPhotoLightbox). Read through the rep-authorised
 * GET /v1/visibility/sales/captures/:captureId/photos (the server grants it to the rep who may re-capture the capture)
 * and the auth-gated media stream — never a public URL.
 *
 * Never blocks the capture: loading = a fixed 64 px placeholder (no layout jump), a failed list / image load = a small
 * "Couldn't load photo · Retry", an older capture without a photo for a field = "No photo on record".
 */

import React, { useCallback, useEffect, useState } from 'react';
import { ImageOff, RefreshCw } from 'lucide-react';
import { rewriteMediaViewPath, visibilityApi } from '@/lib/visibility';
import type { SalesCapturePhoto, SalesCapturePhotos } from '@/lib/visibility-types';

export const LAST_PHOTO_LOAD_FAILED = "Couldn't load photo";
export const LAST_PHOTO_NONE = 'No photo on record';

/** The capture's current-version photos for the re-capture sheet (null = not requested). */
export type LastPhotosState =
  | { kind: 'loading'; retry: () => void }
  | { kind: 'error'; error: string; retry: () => void }
  | { kind: 'ready'; data: SalesCapturePhotos; retry: () => void };

/**
 * Loads ONE capture's current photos once (on open) when `enabled`; `retry` re-fetches. An answer for another capture
 * id / an older attempt is dropped. Null when disabled or there is no capture id.
 */
export function useLastCapturePhotos(captureId: string | null | undefined, enabled: boolean): LastPhotosState | null {
  const [attempt, setAttempt] = useState(0);
  const [res, setRes] = useState<{ key: string; ok: SalesCapturePhotos | null; error: string | null } | null>(null);
  const key = enabled && captureId ? `${captureId}#${attempt}` : '';
  useEffect(() => {
    if (!key || !captureId) return;
    let live = true;
    Promise.resolve()
      .then(() => visibilityApi.getSalesCapturePhotos(captureId))
      .then((r) => {
        if (!live) return;
        if (r.success && r.data && Array.isArray(r.data.photos)) setRes({ key, ok: r.data, error: null });
        else setRes({ key, ok: null, error: (!r.success && r.error) || LAST_PHOTO_LOAD_FAILED });
      })
      .catch(() => { if (live) setRes({ key, ok: null, error: LAST_PHOTO_LOAD_FAILED }); });
    return () => { live = false; };
  }, [key, captureId]);
  const retry = useCallback(() => setAttempt((a) => a + 1), []);
  if (!key) return null;
  if (!res || res.key !== key) return { kind: 'loading', retry };
  if (res.ok) return { kind: 'ready', data: res.ok, retry };
  return { kind: 'error', error: res.error ?? LAST_PHOTO_LOAD_FAILED, retry };
}

/** The photo of `fieldId` in a ready state (null when loading / failed / the capture holds no photo there). */
export function lastPhotoFor(state: LastPhotosState | null | undefined, fieldId: string): SalesCapturePhoto | null {
  if (!state || state.kind !== 'ready') return null;
  return state.data.photos.find((p) => p.fieldId === fieldId) ?? null;
}

/** "Approved photo 2" for a "Photo 2" field; "Approved photo: Counter" otherwise. */
export function lastPhotoAlt(prefix: 'Approved' | 'Your last', label: string): string {
  const l = (label ?? '').trim() || 'Photo';
  if (/^photo\b/i.test(l)) return `${prefix} ${l.charAt(0).toLowerCase()}${l.slice(1)}`;
  return `${prefix} photo: ${l}`;
}

const BOX = 'h-16 w-16 shrink-0 rounded-lg border border-gray-200 overflow-hidden';

/**
 * One kept / flagged photo row: a FIXED 64 × 64 box (placeholder → thumbnail / error / none — never a size change) +
 * the caption and a status line. Tapping a loaded thumbnail calls `onOpen`.
 */
export function LastPhotoRow({
  state, fieldId, alt, caption, onOpen, testId,
}: {
  state: LastPhotosState;
  fieldId: string;
  alt: string;
  caption: React.ReactNode;
  onOpen: (fieldId: string) => void;
  testId: string;
}) {
  const [imgFailed, setImgFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const photo = lastPhotoFor(state, fieldId);

  const retryButton = (onClick: () => void, label: string) => (
    <button
      type="button"
      onClick={onClick}
      aria-label={label}
      data-testid={`${testId}-retry`}
      className="inline-flex items-center gap-1 text-[11px] font-semibold text-[var(--brand-primary)] rounded focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--brand-primary)]"
    >
      <span className="text-gray-500 font-medium">{LAST_PHOTO_LOAD_FAILED}</span>
      <span aria-hidden className="text-gray-300">·</span>
      <RefreshCw className="h-3 w-3" aria-hidden /> Retry
    </button>
  );

  let box: React.ReactNode;
  let status: React.ReactNode;
  if (state.kind === 'loading') {
    box = <div className={`${BOX} bg-gray-100 animate-pulse`} data-testid={`${testId}-loading`} aria-hidden />;
    status = <span role="status" className="text-[11px] text-gray-400">Loading photo…</span>;
  } else if (state.kind === 'error') {
    box = (
      <div className={`${BOX} bg-gray-50 flex items-center justify-center text-gray-400`} data-testid={`${testId}-error`}>
        <ImageOff className="h-5 w-5" aria-hidden />
      </div>
    );
    status = retryButton(state.retry, `${alt} — couldn't load. Retry`);
  } else if (!photo) {
    box = (
      <div className={`${BOX} bg-gray-50 flex items-center justify-center text-gray-300`} data-testid={`${testId}-none`}>
        <ImageOff className="h-5 w-5" aria-hidden />
      </div>
    );
    status = <span className="text-[11px] text-gray-400">{LAST_PHOTO_NONE}</span>;
  } else if (imgFailed) {
    box = (
      <div className={`${BOX} bg-gray-50 flex items-center justify-center text-gray-400`} data-testid={`${testId}-error`}>
        <ImageOff className="h-5 w-5" aria-hidden />
      </div>
    );
    status = retryButton(() => { setImgFailed(false); setAttempt((n) => n + 1); }, `${alt} — couldn't load. Retry`);
  } else {
    const base = rewriteMediaViewPath(photo.viewPath);
    // A retry adds a cache-buster so the browser does not reuse the failed response.
    const src = attempt > 0 ? `${base}${base.includes('?') ? '&' : '?'}r=${attempt}` : base;
    box = (
      <button
        type="button"
        onClick={() => onOpen(fieldId)}
        aria-label={`${alt} — tap to enlarge`}
        data-testid={`${testId}-open`}
        className={`${BOX} bg-gray-100 focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--brand-primary)]`}
      >
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img
          key={attempt}
          src={src}
          alt={alt}
          data-testid={`${testId}-img`}
          decoding="async"
          onError={() => setImgFailed(true)}
          className="h-full w-full object-cover"
        />
      </button>
    );
    status = <span className="text-[11px] text-gray-400">Tap to enlarge</span>;
  }

  return (
    <div className="flex items-center gap-3 min-w-0" data-testid={testId}>
      {box}
      <div className="min-w-0 flex-1 space-y-0.5">
        {caption}
        <div>{status}</div>
      </div>
    </div>
  );
}
