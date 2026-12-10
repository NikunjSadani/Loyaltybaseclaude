'use client';

/**
 * Re-capture photos (owner 2026-12-10, EVERY client — no flag): on the rep's "Re-capture flagged photos" sheet, each
 * kept (approved) photo shows the photo itself and each flagged photo shows "Your last photo" — small thumbnails, tap to
 * open the shared full-screen viewer (SalesPhotoLightbox). Read through the rep-authorised
 * GET /v1/visibility/sales/captures/:captureId/photos (the server grants it to whoever may resubmit the capture) and the
 * auth-gated media stream — never a public URL.
 *
 * Never blocks the capture. States:
 *   • loading → a fixed 64 px placeholder per row + ONE polite live region ("Loading your last photos…").
 *   • the list was refused (a 4xx: the server's own message, e.g. no longer re-capturable) → that message ONCE above
 *     the rows, no Retry (retrying cannot help).
 *   • the list failed (offline / 5xx / 408 / 429) → "Couldn't load your last photos" ONCE above the rows + ONE Retry.
 *   • one image failed → that row alone says "Couldn't load photo · Retry" (reloads that image with a cache-buster).
 *   • the capture holds no photo for a field → "No photo on record".
 */

import React, { useCallback, useEffect, useState } from 'react';
import { ImageOff, RefreshCw } from 'lucide-react';
import { rewriteMediaViewPath, visibilityApi } from '@/lib/visibility';
import type { SalesCapturePhoto, SalesCapturePhotos } from '@/lib/visibility-types';

export const LAST_PHOTO_LOAD_FAILED = "Couldn't load photo";
export const LAST_PHOTOS_LIST_FAILED = "Couldn't load your last photos";
export const LAST_PHOTOS_LOADING = 'Loading your last photos…';
export const LAST_PHOTO_NONE = 'No photo on record';

/** The capture's current-version photos for the re-capture sheet (null = not requested). */
export type LastPhotosState =
  | { kind: 'loading'; retry: () => void }
  /** `retryable` false = the server refused (4xx) — show `error` as-is, offer no Retry. */
  | { kind: 'error'; error: string; retryable: boolean; retry: () => void }
  | { kind: 'ready'; data: SalesCapturePhotos; retry: () => void };

/** A 4xx other than timeout / rate-limit is a definite answer from the server — retrying cannot change it. */
function isDefiniteRefusal(status: number | undefined): boolean {
  return typeof status === 'number' && status >= 400 && status < 500 && status !== 408 && status !== 429;
}

type Outcome = { key: string; ok: SalesCapturePhotos | null; error: string | null; retryable: boolean };

/**
 * Loads ONE capture's current photos once (on open) when `enabled`; `retry` re-fetches. An answer for another capture
 * id / an older attempt is dropped. Null when disabled or there is no capture id.
 */
export function useLastCapturePhotos(captureId: string | null | undefined, enabled: boolean): LastPhotosState | null {
  const [attempt, setAttempt] = useState(0);
  const [res, setRes] = useState<Outcome | null>(null);
  const key = enabled && captureId ? `${captureId}#${attempt}` : '';
  useEffect(() => {
    if (!key || !captureId) return;
    let live = true;
    Promise.resolve()
      .then(() => visibilityApi.getSalesCapturePhotos(captureId))
      .then((r) => {
        if (!live) return;
        if (r.success && r.data && Array.isArray(r.data.photos)) {
          setRes({ key, ok: r.data, error: null, retryable: false });
        } else if (!r.success && isDefiniteRefusal(r.status)) {
          setRes({ key, ok: null, error: r.error?.trim() || LAST_PHOTOS_LIST_FAILED, retryable: false });
        } else {
          setRes({ key, ok: null, error: LAST_PHOTOS_LIST_FAILED, retryable: true });
        }
      })
      .catch(() => { if (live) setRes({ key, ok: null, error: LAST_PHOTOS_LIST_FAILED, retryable: true }); });
    return () => { live = false; };
  }, [key, captureId]);
  const retry = useCallback(() => setAttempt((a) => a + 1), []);
  if (!key) return null;
  if (!res || res.key !== key) return { kind: 'loading', retry };
  if (res.ok) return { kind: 'ready', data: res.ok, retry };
  return { kind: 'error', error: res.error ?? LAST_PHOTOS_LIST_FAILED, retryable: res.retryable, retry };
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

const RETRY_CLS =
  'inline-flex items-center gap-1 text-[11px] font-semibold text-[var(--brand-primary)] rounded focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--brand-primary)]';

/**
 * The list-level status, shown ONCE above the photo rows: a single polite live region (always mounted, screen-reader
 * only — the rows' pulsing placeholders are the visual cue) that says "Loading your last photos…" while loading and
 * is empty once loaded, and the visible failure — the server's message (no Retry) or the generic "couldn't load" with
 * ONE Retry for the whole list. A fragment: when there is nothing to show it adds no gap to the form's spacing.
 */
export function LastPhotosNotice({ state }: { state: LastPhotosState }) {
  // Screen readers often skip text that is already inside a live region when the region itself appears, so the
  // region mounts EMPTY and the loading text is inserted on the next tick (after the region exists).
  const [armed, setArmed] = useState(false);
  useEffect(() => {
    const t = setTimeout(() => setArmed(true), 0);
    return () => clearTimeout(t);
  }, []);
  return (
    <>
      <p role="status" aria-live="polite" className="sr-only" data-testid="last-photos-status">
        {armed && state.kind === 'loading' ? LAST_PHOTOS_LOADING : ''}
      </p>
      {state.kind === 'error' && (
        <div
          className="flex flex-wrap items-center gap-x-2 gap-y-1 bg-gray-50 border border-gray-200 rounded-xl px-3 py-2"
          data-testid="last-photos-error"
        >
          <ImageOff className="h-3.5 w-3.5 text-gray-400 shrink-0" aria-hidden />
          <p className="text-xs text-gray-700" role="alert">{state.error}</p>
          {state.retryable && (
            <button type="button" onClick={state.retry} className={RETRY_CLS} data-testid="last-photos-retry">
              <RefreshCw className="h-3 w-3" aria-hidden /> Retry
            </button>
          )}
        </div>
      )}
    </>
  );
}

const BOX = 'h-16 w-16 shrink-0 rounded-lg border border-gray-200 overflow-hidden';

/**
 * One kept / flagged photo row: a FIXED 64 × 64 box (placeholder → thumbnail / unavailable / none — never a size
 * change) + the caption and a status line. Tapping a loaded thumbnail calls `onOpen`. List-level loading / failure is
 * announced once by LastPhotosNotice, not per row.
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

  let box: React.ReactNode;
  let status: React.ReactNode = null;
  if (state.kind === 'loading') {
    box = <div className={`${BOX} bg-gray-100 animate-pulse`} data-testid={`${testId}-loading`} aria-hidden />;
  } else if (state.kind === 'error') {
    // The reason is shown once above the rows (LastPhotosNotice) — the row keeps its fixed box only.
    box = (
      <div className={`${BOX} bg-gray-50 flex items-center justify-center text-gray-400`} data-testid={`${testId}-error`} aria-hidden>
        <ImageOff className="h-5 w-5" />
      </div>
    );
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
    status = (
      <button
        type="button"
        onClick={() => { setImgFailed(false); setAttempt((n) => n + 1); }}
        aria-label={`${alt} — couldn't load. Retry`}
        data-testid={`${testId}-retry`}
        className={RETRY_CLS}
      >
        <span className="text-gray-500 font-medium">{LAST_PHOTO_LOAD_FAILED}</span>
        <span aria-hidden className="text-gray-300">·</span>
        <RefreshCw className="h-3 w-3" aria-hidden /> Retry
      </button>
    );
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
          loading="lazy"
          decoding="async"
          onError={() => setImgFailed(true)}
          className="h-full w-full object-cover"
        />
      </button>
    );
    // The button's accessible name already says "tap to enlarge" — this visual hint is hidden from screen readers.
    status = <span className="text-[11px] text-gray-400" aria-hidden="true">Tap to enlarge</span>;
  }

  return (
    <div className="flex items-center gap-3 min-w-0" data-testid={testId}>
      {box}
      <div className="min-w-0 flex-1 space-y-0.5">
        {caption}
        {status && <div>{status}</div>}
      </div>
    </div>
  );
}
