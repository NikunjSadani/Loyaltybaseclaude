'use client';

/**
 * Previous attempts (owner 2026-12-22) — the sales app's photo-beside-reason + per-photo attempt history.
 *
 *   - RejectionPhotoList   each sent-back photo as a FIXED 56 px thumbnail BESIDE its reason (tap → full screen), plus a
 *                          collapsible "Previous attempts (N)" when the field had earlier photos this window.
 *   - PreviousAttempts     the collapsible: loads GET /visibility/sales/captures/:id/history on first open (shared,
 *                          short-lived per-capture cache) and shows the earlier photos oldest → newest, each with a
 *                          decision chip + reason. States: loading skeleton (fixed height) · refusal (server words, no
 *                          Retry) · failure + Retry · "No earlier photos".
 *   - useCaptureHistory    the shared loader (also used by the re-capture sheet).
 *
 * Data only reaches these components when the backend decided the caller may view that capture's photos
 * (`rejectionPhotos` present / the history endpoint answers) — tenants without visibility never render any of this.
 * Images go through the auth-gated media stream (rewriteMediaViewPath), never a public URL.
 */

import React, { useCallback, useEffect, useId, useState } from 'react';
import { ChevronDown, ChevronRight, ImageOff, RefreshCw } from 'lucide-react';
import { rewriteMediaViewPath, visibilityApi } from '@/lib/visibility';
import { formatISTDateTime } from '@/lib/ist-date';
import {
  VISIBILITY_NO_REASON,
  type SalesCaptureHistory,
  type SalesCapturePhoto,
  type VisibilityAttemptDecision,
  type VisibilityPhotoAttempt,
  type VisibilityRejectionPhoto,
} from '@/lib/visibility-types';
import { SalesPhotoLightbox } from '@/components/visibility/SalesPhotoViewer';

export const HISTORY_LOADING = 'Loading earlier photos…';
export const HISTORY_FAILED = "Couldn't load earlier photos";
export const HISTORY_EMPTY = 'No earlier photos';

const DECISION: Record<VisibilityAttemptDecision, { word: string; cls: string }> = {
  APPROVED: { word: 'Approved', cls: 'bg-emerald-50 text-emerald-700 border-emerald-200' },
  REJECTED: { word: 'Rejected', cls: 'bg-red-50 text-red-700 border-red-200' },
  PENDING: { word: 'Waiting', cls: 'bg-blue-50 text-blue-700 border-blue-200' },
  REPLACED: { word: 'Replaced', cls: 'bg-gray-50 text-gray-600 border-gray-200' },
};

export function attemptDecisionWord(d: VisibilityAttemptDecision): string {
  return (DECISION[d] ?? DECISION.REPLACED).word;
}

/** "Attempt 2 — rejected: Photo is blurry / unclear" (the image alt text + the full-screen caption). */
export function attemptAlt(a: Pick<VisibilityPhotoAttempt, 'attempt' | 'decision' | 'reasonText' | 'reasonLabel'>): string {
  const word = attemptDecisionWord(a.decision).toLowerCase();
  const why = a.decision === 'REJECTED' ? (a.reasonText || a.reasonLabel || VISIBILITY_NO_REASON) : '';
  return `Attempt ${a.attempt} — ${word}${why ? `: ${why}` : ''}`;
}

export function DecisionChip({ decision, className = '' }: { decision: VisibilityAttemptDecision; className?: string }) {
  const d = DECISION[decision] ?? DECISION.REPLACED;
  return (
    <span
      data-testid={`attempt-chip-${decision.toLowerCase()}`}
      className={`inline-block text-[10px] font-semibold px-1.5 py-0.5 rounded-full border whitespace-nowrap ${d.cls} ${className}`}
    >
      {d.word}
    </span>
  );
}

/* ─── Shared loader (one request per capture, re-used for ~30 s) ──────────────── */

type HistoryOutcome = { ok: SalesCaptureHistory | null; error: string | null; retryable: boolean };
const HISTORY_TTL_MS = 30_000;
const historyCache = new Map<string, { at: number; p: Promise<HistoryOutcome> }>();

/** Test hook — forget every cached history. */
export function clearCaptureHistoryCache() {
  historyCache.clear();
}

function isDefiniteRefusal(status: number | undefined): boolean {
  return typeof status === 'number' && status >= 400 && status < 500 && status !== 408 && status !== 429;
}

function fetchHistory(captureId: string, force: boolean): Promise<HistoryOutcome> {
  const hit = historyCache.get(captureId);
  if (!force && hit && Date.now() - hit.at < HISTORY_TTL_MS) return hit.p;
  const p: Promise<HistoryOutcome> = Promise.resolve()
    .then(() => visibilityApi.getSalesCaptureHistory(captureId))
    .then((r) => {
      if (r.success && r.data && Array.isArray(r.data.photos)) return { ok: r.data, error: null, retryable: false };
      if (!r.success && isDefiniteRefusal(r.status)) return { ok: null, error: r.error?.trim() || HISTORY_FAILED, retryable: false };
      return { ok: null, error: HISTORY_FAILED, retryable: true };
    })
    .catch(() => ({ ok: null, error: HISTORY_FAILED, retryable: true }));
  // A failure is never cached (the next open / Retry asks again).
  p.then((o) => { if (!o.ok && historyCache.get(captureId)?.p === p) historyCache.delete(captureId); });
  historyCache.set(captureId, { at: Date.now(), p });
  return p;
}

export type CaptureHistoryState =
  | { kind: 'loading'; retry: () => void }
  | { kind: 'error'; error: string; retryable: boolean; retry: () => void }
  | { kind: 'ready'; data: SalesCaptureHistory; retry: () => void };

/** Loads one capture's attempts history while `enabled` (null when disabled / no capture id). */
export function useCaptureHistory(captureId: string | null | undefined, enabled: boolean): CaptureHistoryState | null {
  const [attempt, setAttempt] = useState(0);
  const [res, setRes] = useState<{ key: string; out: HistoryOutcome } | null>(null);
  const key = enabled && captureId ? `${captureId}#${attempt}` : '';
  useEffect(() => {
    if (!key || !captureId) return;
    let live = true;
    fetchHistory(captureId, attempt > 0).then((out) => { if (live) setRes({ key, out }); });
    return () => { live = false; };
  }, [key, captureId, attempt]);
  const retry = useCallback(() => setAttempt((a) => a + 1), []);
  if (!key) return null;
  if (!res || res.key !== key) return { kind: 'loading', retry };
  if (res.out.ok) return { kind: 'ready', data: res.out.ok, retry };
  return { kind: 'error', error: res.out.error ?? HISTORY_FAILED, retryable: res.out.retryable, retry };
}

/** The EARLIER attempts of one field (everything but the photo the capture holds now), oldest → newest. */
export function earlierAttempts(state: CaptureHistoryState | null, fieldId: string): VisibilityPhotoAttempt[] {
  if (!state || state.kind !== 'ready') return [];
  const field = state.data.photos.find((p) => p.fieldId === fieldId);
  return (field?.attempts ?? []).filter((a) => !a.current);
}

/* ─── Thumbnail (fixed size, never a broken image) ─────────────────────────────── */

const RETRY_CLS =
  'inline-flex items-center gap-1 text-[11px] font-semibold text-[var(--brand-primary)] rounded focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--brand-primary)]';

/**
 * A FIXED-size photo button (`box` = Tailwind size classes, e.g. "h-14 w-14"): tap → `onOpen`. A failed image shows a
 * placeholder in the same box and the tap retries it (cache-buster) instead of opening.
 */
export function PhotoThumb({
  viewPath, alt, onOpen, box = 'h-14 w-14', testId,
}: { viewPath: string; alt: string; onOpen: () => void; box?: string; testId: string }) {
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const base = rewriteMediaViewPath(viewPath);
  const src = attempt > 0 ? `${base}${base.includes('?') ? '&' : '?'}r=${attempt}` : base;
  const cls = `${box} shrink-0 rounded-lg border border-gray-200 overflow-hidden bg-gray-100 focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--brand-primary)]`;
  if (failed) {
    return (
      <button
        type="button"
        data-testid={`${testId}-error`}
        aria-label={`${alt} — photo couldn't load. Tap to retry`}
        onClick={() => { setFailed(false); setAttempt((n) => n + 1); }}
        className={`${cls} flex flex-col items-center justify-center text-gray-400`}
      >
        <ImageOff className="h-4 w-4" aria-hidden />
        <span className="text-[9px] font-semibold text-[var(--brand-primary)]">Retry</span>
      </button>
    );
  }
  return (
    <button type="button" data-testid={`${testId}-open`} aria-label={`${alt} — tap to enlarge`} onClick={onOpen} className={cls}>
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img
        key={attempt}
        src={src}
        alt={alt}
        data-testid={`${testId}-img`}
        loading="lazy"
        decoding="async"
        onError={() => setFailed(true)}
        className="h-full w-full object-cover"
      />
    </button>
  );
}

/* ─── Full-screen viewer adapter ───────────────────────────────────────────────── */

const LIGHTBOX_STATUS: Record<VisibilityAttemptDecision, SalesCapturePhoto['status']> = {
  APPROVED: 'approved',
  REJECTED: 'rejected',
  PENDING: 'pending',
  REPLACED: 'replaced',
};

/** Attempts as the shared full-screen viewer's photos (caption = "<label> · Attempt n — …"). */
export function attemptsAsViewerPhotos(label: string, attempts: VisibilityPhotoAttempt[]): SalesCapturePhoto[] {
  return attempts.map((a) => ({
    fieldId: `${a.mediaKey}#${a.attempt}`,
    label: `${label} · ${attemptAlt(a)}`,
    mediaKey: a.mediaKey,
    viewPath: a.viewPath,
    status: LIGHTBOX_STATUS[a.decision] ?? 'pending',
    reason: a.decision === 'REJECTED' ? a.reasonText || VISIBILITY_NO_REASON : null,
    capturedAt: a.submittedAt,
    takenBy: a.submittedBy,
  }));
}

/* ─── Previous attempts strip + collapsible ────────────────────────────────────── */

/** Earlier photos of one field, oldest → newest: thumbnail + decision chip + reason (+ when / who). */
export function PreviousAttemptsStrip({
  label, attempts, testId, onOpen,
}: { label: string; attempts: VisibilityPhotoAttempt[]; testId: string; onOpen: (index: number) => void }) {
  return (
    <ul className="flex gap-2 overflow-x-auto pb-1 -mx-1 px-1" aria-label={`Previous attempts: ${label}`} data-testid={testId}>
      {attempts.map((a, i) => {
        const alt = attemptAlt(a);
        return (
          <li key={`${a.mediaKey}#${a.attempt}`} className="shrink-0 w-24 space-y-1" data-testid={`${testId}-item-${a.attempt}`}>
            <PhotoThumb key={a.viewPath} viewPath={a.viewPath} alt={alt} box="h-16 w-16" onOpen={() => onOpen(i)} testId={`${testId}-thumb-${a.attempt}`} />
            <div className="flex items-center gap-1">
              <span className="text-[10px] text-gray-500">#{a.attempt}</span>
              <DecisionChip decision={a.decision} />
            </div>
            {a.decision === 'REJECTED' && (
              <p className="text-[10px] text-red-700 leading-tight line-clamp-3 break-words" data-testid={`${testId}-reason-${a.attempt}`}>
                {a.reasonText || VISIBILITY_NO_REASON}
              </p>
            )}
            {a.submittedAt && <p className="text-[10px] text-gray-400 leading-tight">Sent {formatISTDateTime(a.submittedAt)}</p>}
          </li>
        );
      })}
    </ul>
  );
}

/**
 * "Previous attempts (N)" — a disclosure button (aria-expanded) that loads the capture history on first open and shows
 * this field's earlier photos. `count` comes from the list payload so the label is right before anything loads.
 */
export function PreviousAttempts({
  captureId, fieldId, label, count, testId, defaultOpen = false,
}: {
  captureId: string;
  fieldId: string;
  label: string;
  count: number;
  testId: string;
  /** Start expanded (the re-capture sheet shows the earlier photos straight away). */
  defaultOpen?: boolean;
}) {
  const [open, setOpen] = useState(defaultOpen);
  const [viewer, setViewer] = useState<number | null>(null);
  const panelId = useId();
  const state = useCaptureHistory(captureId, open);
  if (count <= 0) return null;
  const earlier = earlierAttempts(state, fieldId);
  return (
    <div className="space-y-1" data-testid={testId}>
      <button
        type="button"
        aria-expanded={open}
        aria-controls={panelId}
        onClick={() => setOpen((o) => !o)}
        data-testid={`${testId}-toggle`}
        className="inline-flex items-center gap-1 min-h-[32px] text-[11px] font-semibold text-[var(--brand-primary)] rounded focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--brand-primary)]"
      >
        {open ? <ChevronDown className="h-3.5 w-3.5" aria-hidden /> : <ChevronRight className="h-3.5 w-3.5" aria-hidden />}
        Previous attempts ({count})
      </button>
      {open && (
        <div id={panelId} data-testid={`${testId}-panel`}>
          <p role="status" aria-live="polite" className="sr-only">{state?.kind === 'loading' ? HISTORY_LOADING : ''}</p>
          {state?.kind === 'loading' ? (
            <div className="flex gap-2" aria-hidden data-testid={`${testId}-loading`}>
              {Array.from({ length: Math.min(count, 3) }).map((_, i) => (
                <div key={i} className="h-16 w-16 rounded-lg bg-gray-100 animate-pulse" />
              ))}
            </div>
          ) : state?.kind === 'error' ? (
            <div className="flex flex-wrap items-center gap-2" data-testid={`${testId}-error`}>
              <p className="text-[11px] text-gray-700" role="alert">{state.error}</p>
              {state.retryable && (
                <button type="button" onClick={state.retry} className={RETRY_CLS} data-testid={`${testId}-retry`}>
                  <RefreshCw className="h-3 w-3" aria-hidden /> Retry
                </button>
              )}
            </div>
          ) : earlier.length === 0 ? (
            <p className="text-[11px] text-gray-500" data-testid={`${testId}-empty`}>{HISTORY_EMPTY}</p>
          ) : (
            <PreviousAttemptsStrip label={label} attempts={earlier} testId={`${testId}-strip`} onOpen={setViewer} />
          )}
        </div>
      )}
      {viewer !== null && earlier.length > 0 && (
        <SalesPhotoLightbox
          photos={attemptsAsViewerPhotos(label, earlier)}
          index={viewer}
          onIndexChange={setViewer}
          onClose={() => setViewer(null)}
        />
      )}
    </div>
  );
}

/* ─── Photo beside the reason ──────────────────────────────────────────────────── */

/**
 * The sent-back photo(s) of one capture, each a fixed thumbnail BESIDE its reason (tap → full screen), with
 * "Previous attempts (N)" under it when the field had earlier photos. A whole-capture reject passes `captureReason`
 * (shown once by the caller) — each photo then shows only its label unless it has a reason of its own.
 */
export function RejectionPhotoList({
  captureId, photos, compact = false, captureReason = null, testId,
}: {
  captureId: string | null | undefined;
  photos: VisibilityRejectionPhoto[];
  compact?: boolean;
  /** A whole-capture reject's reason — shown in the full-screen viewer for photos without one of their own. */
  captureReason?: string | null;
  testId: string;
}) {
  const [viewer, setViewer] = useState<number | null>(null);
  if (photos.length === 0) return null;
  const viewerPhotos: SalesCapturePhoto[] = photos.map((p) => ({
    fieldId: p.fieldId,
    label: p.label,
    mediaKey: '',
    viewPath: p.viewPath,
    status: 'needs_retake',
    reason: p.reason,
    capturedAt: null,
    takenBy: null,
  }));
  const box = compact ? 'h-12 w-12' : 'h-14 w-14';
  return (
    <>
    <ul className="mt-1 space-y-2" data-testid={testId}>
      {photos.map((p, i) => {
        const alt = p.reason ? `${p.label} — rejected: ${p.reason}` : `${p.label} — rejected`;
        return (
          <li key={p.fieldId} className="space-y-1" data-testid={`${testId}-${p.fieldId}`}>
            <div className="flex items-start gap-2.5 min-w-0">
              <PhotoThumb key={p.viewPath} viewPath={p.viewPath} alt={alt} box={box} onOpen={() => setViewer(i)} testId={`${testId}-${p.fieldId}-thumb`} />
              <p className={`min-w-0 flex-1 break-words ${compact ? 'text-[11px]' : 'text-xs'} text-orange-700`}>
                <span className="font-medium">{p.label}</span>
                {p.reason ? <>: {p.reason}</> : null}
              </p>
            </div>
            {captureId && p.previousAttempts > 0 && (
              <PreviousAttempts
                captureId={captureId}
                fieldId={p.fieldId}
                label={p.label}
                count={p.previousAttempts}
                testId={`${testId}-${p.fieldId}-prev`}
              />
            )}
          </li>
        );
      })}
    </ul>
    {viewer !== null && (
      <SalesPhotoLightbox
        photos={viewerPhotos}
        index={viewer}
        onIndexChange={setViewer}
        onClose={() => setViewer(null)}
        captureReason={captureReason}
      />
    )}
    </>
  );
}

/**
 * Whole-capture re-take (owner 2026-12-22): inline above ONE photo field of the full re-capture form — the rejected
 * photo ("Your last photo", tap → full screen, its own reason when it differs from the capture's) and that field's
 * earlier attempts (open by default) — the same layout the partial re-take uses.
 */
export function RejectedFieldHistory({
  captureId, photo, captureReason = null, testId,
}: { captureId: string; photo: VisibilityRejectionPhoto; captureReason?: string | null; testId: string }) {
  const [open, setOpen] = useState(false);
  const reason = photo.reason || captureReason;
  const alt = reason ? `Your last photo: ${photo.label} — rejected: ${reason}` : `Your last photo: ${photo.label} — rejected`;
  return (
    <div className="space-y-1.5" data-testid={testId}>
      <div className="flex items-center gap-3 min-w-0">
        <PhotoThumb key={photo.viewPath} viewPath={photo.viewPath} alt={alt} box="h-16 w-16" onOpen={() => setOpen(true)} testId={`${testId}-last`} />
        <div className="min-w-0 flex-1 space-y-0.5">
          <p className="text-xs font-medium text-gray-700">
            Your last photo <span className="font-normal text-gray-500">· {photo.label}</span>
          </p>
          {photo.reason && <p className="text-[11px] text-red-700 break-words">{photo.reason}</p>}
        </div>
      </div>
      {photo.previousAttempts > 0 && (
        <PreviousAttempts
          captureId={captureId}
          fieldId={photo.fieldId}
          label={photo.label}
          count={photo.previousAttempts}
          defaultOpen
          testId={`${testId}-prev`}
        />
      )}
      {open && (
        <SalesPhotoLightbox
          photos={[{
            fieldId: photo.fieldId, label: photo.label, mediaKey: '', viewPath: photo.viewPath,
            status: 'needs_retake', reason: photo.reason, capturedAt: null, takenBy: null,
          }]}
          index={0}
          onIndexChange={() => {}}
          onClose={() => setOpen(false)}
          captureReason={captureReason}
        />
      )}
    </div>
  );
}
