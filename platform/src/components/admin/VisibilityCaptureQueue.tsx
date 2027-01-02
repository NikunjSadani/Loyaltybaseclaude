'use client';

/**
 * VisibilityCaptureQueue — the REAL GIFSY_ADMIN approve/reject queue for Visibility
 * (POSM) captures (VISIBILITY-POSM-DESIGN.md D12). Replaces the dead fake photo queue.
 *
 * A filterable capture list (window / status / outlet; Program + Sub-Program column) + a
 * CENTRED review dialog (~90% viewport; full-screen on a phone; owner request 2026-11-19):
 *   - header: outlet name + code, Program (Outlet.programName) + Sub-Program
 *     (Outlet.programCategory), window, rep, geo-fence verdict, duplicate flag,
 *   - the photos LARGE (object-contain): two side by side (stacked on narrow screens),
 *     one large + centred; label + per-photo fence badge under each; click = full size,
 *   - the decision area BELOW the photos, then an explicit "Next capture" button,
 *   - then compact details: captured field values,
 *   - (photos are auth-gated via rewriteMediaViewPath),
 *   - a geo pin + geo-fence badge (distanceMeters + ok / outside / unverifiable),
 *   - duplicate-photo matches ("same photo also on outlet X / window Y"),
 *   - the append-only submission history,
 *   - approve, and reject-with-reason (controlled reason code + optional free text).
 *
 * It does NOT import the scheme feature.
 */

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import {
  ClipboardList, AlertCircle, X, Loader2, MapPin, ExternalLink, History,
  Image as ImageIcon, XCircle, CheckCircle2, Filter, Copy, Check, ChevronRight,
} from 'lucide-react';
import {
  visibilityApi, rewriteMediaViewPath,
} from '@/lib/visibility';
import { currentWindowKey } from '@/lib/visibility-window';
import type {
  AdminListCapturesQuery,
} from '@/lib/visibility';
import {
  VISIBILITY_REJECT_REASON_CODES,
  VISIBILITY_REJECT_REASON_LABELS,
  visibilityStatusLabel,
  reviewActionLabel,
  IMPORTED_REVIEW_ACTOR_LABEL,
  APPROVE_OVERRIDE_REASON_CODE,
  OVERRIDE_WINDOW_CLOSED_TEXT,
  overrideGraceText,
  hasRejectedPhoto,
  type Pagination,
  type PhotoFenceStatus,
  type VisibilityCaptureDetail,
  type VisibilityCaptureRow,
  type VisibilityCaptureStatus,
  type VisibilityGeoRef,
  type VisibilityMediaRef,
  type VisibilityPhotoAttempt,
  type VisibilityPhotoAttemptHistory,
  type VisibilityPhotoDecision,
  type VisibilityRejectReasonCode,
} from '@/lib/visibility-types';
import { attemptAlt, DecisionChip } from '@/components/visibility/PhotoAttempts';
import { formatISTDateTime } from '@/lib/ist-date';
import { formatDuplicateWhere } from '@/lib/visibility-campaigns-shared';
import type { GuideResolution } from '@/lib/visibility-guide-types';
import { GuideExpectation, GuidePhotoExpectation, guideExtraRem } from '@/components/visibility/GuideExpectation';

const STATUS_STYLES: Record<string, string> = {
  SUBMITTED: 'bg-amber-100 text-amber-700',
  APPROVED:  'bg-green-100 text-green-700',
  REJECTED:  'bg-red-100 text-red-600',
  CHANGES_REQUESTED: 'bg-orange-100 text-orange-700',
};

/**
 * Badge label for a capture status — the shared plain words (raw code for an unknown value). `windowClosed` (from the
 * API): a re-take / rejection left when the window closed reads "Not approved — window closed" (report + Excel words).
 */
function statusLabel(status: string, windowClosed?: boolean): string {
  return visibilityStatusLabel(status, { windowClosed: windowClosed === true });
}

/**
 * The next capture awaiting review (status SUBMITTED) in the loaded list, after `currentId`
 * in list order (wrapping to the top), excluding the current one. If the current capture
 * dropped out of the list after a decision (e.g. the default "Submitted" filter), the search
 * starts at the top — which is where the next one now sits. Only the loaded page is
 * considered; null = none on this page.
 */
function nextPendingId(rows: VisibilityCaptureRow[], currentId: string): string | null {
  const idx = rows.findIndex((r) => r.id === currentId);
  const ordered = idx < 0 ? rows : [...rows.slice(idx + 1), ...rows.slice(0, idx)];
  return ordered.find((r) => r.id !== currentId && r.status === 'SUBMITTED')?.id ?? null;
}

export function VisibilityCaptureQueue() {
  const [rows, setRows] = useState<VisibilityCaptureRow[]>([]);
  const [pagination, setPagination] = useState<Pagination | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [page, setPage] = useState(1);

  const [status, setStatus] = useState<VisibilityCaptureStatus | ''>('SUBMITTED');
  const [windowKey, setWindowKey] = useState('');
  const [outletCode, setOutletCode] = useState('');
  const [openId, setOpenId] = useState<string | null>(null);
  // Visibility campaigns tenants (switch on, or off with past campaign months): the server sends each capture's stream
  // (`campaignName`) → a Campaign column tells a standing capture from a campaign capture of the same outlet. No key
  // (Bajaj) → no column, the table of before.
  const showStream = rows.some((r) => Object.prototype.hasOwnProperty.call(r, 'campaignName'));

  const query = useMemo<AdminListCapturesQuery>(() => ({
    page,
    limit: 25,
    status: (status || undefined) as VisibilityCaptureStatus | undefined,
    windowKey: windowKey || undefined,
    outletCode: outletCode || undefined,
  }), [page, status, windowKey, outletCode]);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    const res = await visibilityApi.listCaptures(query);
    if (res.success) {
      setRows(res.data.captures);
      setPagination(res.data.pagination ?? null);
    } else {
      setError(res.error);
    }
    setLoading(false);
  }, [query]);

  // Quiet refresh after a review decision: the rows stay mounted (an inline "Refreshing…"
  // shows instead of the full-list spinner) so the row's Review button — the dialog's
  // focus-restore target — survives. A failed quiet refresh keeps the rows and says so.
  const [refreshing, setRefreshing] = useState(false);
  const [refreshError, setRefreshError] = useState<string | null>(null);
  const refresh = useCallback(async () => {
    setRefreshing(true);
    setRefreshError(null);
    const res = await visibilityApi.listCaptures(query);
    if (res.success) {
      setRows(res.data.captures);
      setPagination(res.data.pagination ?? null);
    } else {
      setRefreshError(res.error);
    }
    setRefreshing(false);
  }, [query]);

  // Focus restore when the review dialog closes and its opener is gone (the reviewed row
  // dropped out of the filtered list): that row's Review button if still listed, else the
  // list heading.
  const headingRef = useRef<HTMLHeadingElement>(null);
  const lastOpenIdRef = useRef<string | null>(null);
  useEffect(() => { if (openId) lastOpenIdRef.current = openId; }, [openId]);
  const restoreFocusFallback = useCallback(() => {
    const id = lastOpenIdRef.current;
    const btn = Array.from(document.querySelectorAll<HTMLButtonElement>('[data-review-id]'))
      .find((b) => b.dataset.reviewId === id);
    (btn ?? headingRef.current)?.focus();
  }, []);

  useEffect(() => { void load(); }, [load]);
  useEffect(() => { setPage(1); }, [status, windowKey, outletCode]);

  const hasFilters = !!(windowKey || outletCode || status);

  // Window filter example = TODAY's window (IST) for the tenant's capture frequency — never
  // a hardcoded date. Frequency comes from the visibility config; until it loads (or if it
  // can't), frequency 1 still gives a correctly formatted current key.
  const [frequency, setFrequency] = useState(1);
  useEffect(() => {
    let alive = true;
    visibilityApi.getConfig()
      .then((r) => { if (alive && r.success && r.data?.frequencyPerMonth) setFrequency(r.data.frequencyPerMonth); })
      .catch(() => {});
    return () => { alive = false; };
  }, []);
  const windowPlaceholder = useMemo(() => {
    try { return currentWindowKey(new Date(), frequency); } catch { return currentWindowKey(new Date(), 1); }
  }, [frequency]);

  return (
    <div className="space-y-4">
      {/* Filters */}
      <div className="bg-white border border-gray-200 rounded-xl p-3 flex flex-wrap items-end gap-3">
        <FilterField label="Status">
          <select value={status} onChange={(e) => setStatus(e.target.value as VisibilityCaptureStatus | '')} className={selCls}>
            <option value="">All</option>
            {(['SUBMITTED', 'CHANGES_REQUESTED', 'APPROVED', 'REJECTED'] as const).map((s) => (
              <option key={s} value={s}>{statusLabel(s)}</option>
            ))}
          </select>
        </FilterField>
        <FilterField label="Window (YYYY-MM-Pn)"><input value={windowKey} onChange={(e) => setWindowKey(e.target.value)} className={selCls} placeholder={windowPlaceholder} aria-label="Window" /></FilterField>
        <FilterField label="Outlet code"><input value={outletCode} onChange={(e) => setOutletCode(e.target.value)} className={selCls} placeholder="outlet code" /></FilterField>
        {hasFilters && (
          <button onClick={() => { setStatus(''); setWindowKey(''); setOutletCode(''); }}
            className="flex items-center gap-1 text-xs text-gray-500 hover:text-red-500 pb-1.5"><X className="w-3.5 h-3.5" /> Clear</button>
        )}
      </div>

      {/* List heading (also the focus-restore fallback) + quiet-refresh status */}
      <div className="flex flex-wrap items-center gap-2">
        <h2 ref={headingRef} tabIndex={-1} className="text-sm font-semibold text-gray-700 focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--brand-primary)] rounded">
          Captures{pagination ? ` (${pagination.total})` : ''}
        </h2>
        {refreshing && (
          <span className="inline-flex items-center gap-1 text-xs text-gray-500" role="status">
            <Loader2 className="w-3 h-3 animate-spin" /> Refreshing…
          </span>
        )}
        {refreshError && (
          <span className="inline-flex items-center gap-1 text-xs text-red-600" role="alert">
            <AlertCircle className="w-3 h-3" /> Couldn&apos;t refresh the list: {refreshError}
            <button onClick={() => void refresh()} className="ml-1 text-[var(--brand-primary)] hover:underline">Retry</button>
          </span>
        )}
      </div>

      {/* List */}
      {loading ? (
        <div className="flex items-center justify-center py-16"><Loader2 className="w-6 h-6 text-gray-300 animate-spin" aria-label="Loading" /></div>
      ) : error ? (
        <div className="py-16 text-center"><p className="text-sm text-red-500">{error}</p><button onClick={load} className="mt-3 text-xs text-[var(--brand-primary)] hover:underline">Retry</button></div>
      ) : rows.length === 0 ? (
        <div className="bg-white rounded-xl border border-gray-200 py-16 px-6 text-center">
          <div className="w-12 h-12 rounded-full bg-gray-50 flex items-center justify-center mx-auto mb-4"><ClipboardList className="w-6 h-6 text-gray-300" /></div>
          <p className="text-sm font-semibold text-gray-700">No captures{hasFilters ? ' match these filters' : ' yet'}</p>
          <p className="text-xs text-gray-500 mt-1">{hasFilters ? 'Adjust or clear the filters above.' : 'Captures appear here as reps submit them.'}</p>
        </div>
      ) : (
        <div className="bg-white border border-gray-200 rounded-xl overflow-hidden">
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead className="bg-gray-50 border-b border-gray-200">
                <tr>
                  {['Outlet', ...(showStream ? ['Campaign'] : []), 'Program', 'State / Zone', 'Window', 'Geo-fence', 'Rep', 'Status', ''].map((h) => (
                    <th key={h} className="px-4 py-2.5 text-left text-xs font-medium text-gray-500">{h}</th>
                  ))}
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-100">
                {rows.map((r) => (
                  <tr key={r.id} className="hover:bg-gray-50">
                    <td className="px-4 py-2.5">
                      <p className="font-medium text-gray-900">{r.outletName || <span className="text-gray-400 italic">Unnamed</span>}</p>
                      <p className="text-xs text-gray-400 font-mono">{r.outletCode}</p>
                    </td>
                    {/* Campaigns tenants: the capture's stream ("Standing" / the campaign) — one outlet can have both. */}
                    {showStream && (
                      <td className="px-4 py-2.5 text-xs text-gray-700" data-testid={`row-stream-${r.id}`}>
                        {r.campaignName || (r.campaignId ? 'Campaign' : 'Standing')}
                      </td>
                    )}
                    {/* Program (Outlet.programName) over Sub-Program (Outlet.programCategory) —
                        the same stacked layout as the Outlets list. */}
                    <td className="px-4 py-2.5" data-testid={`row-program-${r.id}`}>
                      <p className="text-xs font-medium text-gray-700">{r.programName || '—'}</p>
                      <p className="text-[11px] text-gray-500">{r.programCategory || '—'}</p>
                    </td>
                    {/* State over Zone (outlet master) — the same stacked layout as Program. */}
                    <td className="px-4 py-2.5" data-testid={`row-state-zone-${r.id}`}>
                      <p className="text-xs font-medium text-gray-700">{r.outletState || '—'}</p>
                      <p className="text-[11px] text-gray-500">{r.outletZone || '—'}</p>
                    </td>
                    <td className="px-4 py-2.5 text-xs text-gray-600 font-mono">{r.windowKey}</td>
                    <td className="px-4 py-2.5"><GeoBadge geoFenceOk={r.geoFenceOk} distanceMeters={r.distanceMeters} /></td>
                    <td className="px-4 py-2.5 text-xs text-gray-600 font-mono">{r.submittedBy?.employeeCode ?? '—'}</td>
                    <td className="px-4 py-2.5">
                      <span className={`text-xs px-2 py-0.5 rounded-full font-medium ${STATUS_STYLES[r.status] ?? 'bg-gray-100 text-gray-600'}`}>{statusLabel(r.status, r.windowClosed)}{r.currentVersion > 1 ? ` · v${r.currentVersion}` : ''}</span>
                    </td>
                    <td className="px-4 py-2.5 text-right">
                      <button onClick={() => setOpenId(r.id)} data-review-id={r.id} className="text-xs text-[var(--brand-primary)] font-medium hover:underline">Review</button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {pagination && pagination.pages > 1 && (
            <div className="flex items-center justify-between gap-3 flex-wrap text-xs text-gray-500 px-4 py-3 border-t border-gray-100">
              <span>Page <strong className="text-gray-700">{pagination.page}</strong> of <strong className="text-gray-700">{pagination.pages}</strong> · {pagination.total} total</span>
              <div className="flex items-center gap-2">
                <button onClick={() => setPage((p) => Math.max(1, p - 1))} disabled={pagination.page <= 1} className="px-3 py-1.5 border border-gray-200 rounded-lg hover:bg-gray-50 disabled:opacity-40">Previous</button>
                <button onClick={() => setPage((p) => p + 1)} disabled={pagination.page >= pagination.pages} className="px-3 py-1.5 border border-gray-200 rounded-lg hover:bg-gray-50 disabled:opacity-40">Next</button>
              </div>
            </div>
          )}
        </div>
      )}

      {openId && (
        <ReviewDialog onClose={() => setOpenId(null)} onRestoreFocusFallback={restoreFocusFallback}>
          {/* Keyed by capture so "Next capture" starts a fresh review (state reset) while the
              dialog shell — and its focus-restore target — stays mounted. */}
          <CaptureReview
            key={openId}
            captureId={openId}
            onClose={() => setOpenId(null)}
            onChanged={() => { void refresh(); }}
            nextId={nextPendingId(rows, openId)}
            onNext={(id) => setOpenId(id)}
          />
        </ReviewDialog>
      )}
    </div>
  );
}

const selCls = 'border border-gray-300 rounded-lg px-2.5 py-1.5 text-xs focus:outline-none focus:ring-2 focus:ring-[var(--brand-primary)]';

function FilterField({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div>
      <label className="block text-[10px] text-gray-500 mb-1 flex items-center gap-1"><Filter className="w-2.5 h-2.5" />{label}</label>
      {children}
    </div>
  );
}

/** Geo-fence badge: ok (green) / outside (red) / unverifiable (amber, null). */
function GeoBadge({ geoFenceOk, distanceMeters }: { geoFenceOk: boolean | null; distanceMeters: number | null }) {
  const dist = distanceMeters != null
    ? (distanceMeters >= 1000 ? `${(distanceMeters / 1000).toFixed(1)} km` : `${Math.round(distanceMeters)} m`)
    : null;
  if (geoFenceOk === true) {
    return <span className="text-xs px-2 py-0.5 rounded-full font-medium bg-green-50 text-green-700 border border-green-200">In fence{dist ? ` · ${dist}` : ''}</span>;
  }
  if (geoFenceOk === false) {
    return <span className="text-xs px-2 py-0.5 rounded-full font-medium bg-red-50 text-red-600 border border-red-200">Outside{dist ? ` · ${dist}` : ''}</span>;
  }
  return <span className="text-xs px-2 py-0.5 rounded-full font-medium bg-amber-50 text-amber-700 border border-amber-200">Unverifiable</span>;
}

/** Per-photo fence badge (per-photo geotag): inside / outside / unverifiable. */
function PhotoFenceBadge({ status }: { status: PhotoFenceStatus }) {
  if (status === 'inside') {
    return <span className="px-1.5 py-0.5 rounded-full font-medium bg-green-50 text-green-700 border border-green-200">In fence</span>;
  }
  if (status === 'outside') {
    return <span className="px-1.5 py-0.5 rounded-full font-medium bg-red-50 text-red-600 border border-red-200">Outside</span>;
  }
  return <span className="px-1.5 py-0.5 rounded-full font-medium bg-amber-50 text-amber-700 border border-amber-200">Unverifiable</span>;
}

// ── Per-photo card (image + geotag + per-photo review controls) ────────────────

/**
 * One photo in the capture-review dialog: the image shown LARGE (object-contain, so the
 * whole frame is judgeable without opening it; clicking opens it full-size in a new tab),
 * the field label + its per-photo geotag/fence badge UNDER it, and — for a MULTI-photo
 * capture — its own review state + Approve/Reject controls. For a single-photo capture
 * `showReview` is false and the decision lives on the whole-capture Approve/Reject below
 * the photos (identical behaviour to before).
 */
/**
 * Photo height, sized so header + photo(s) + caption (+ per-photo controls) + the sticky
 * decision bar fit inside the 90vh dialog on a 1366×768 laptop (90vh ≈ 691 px):
 *   - phone (< sm, full-screen dialog, photos stacked): a fixed share of the viewport;
 *   - sm+: 90vh minus the measured chrome (header ≈ 7.5rem, section title, caption,
 *     per-photo controls ≈ 3rem, decision bar ≈ 4rem, paddings), with a floor;
 *   - `tight` (duplicate-match flags or a rejection banner above the photos) takes
 *     another ~5rem off so the photos still end above the decision bar;
 *   - guide clients only (`guideExtraPx` > 0): the guide strip under the header + the tallest per-photo
 *     "Expected" line, MEASURED (ResizeObserver; the line-count estimate until layout is known), come off too —
 *     via a CSS variable (`photoHeightStyle`). 0 (no guide) → the classes below are byte-identical to before.
 * The decision bar is ALSO sticky, so it stays reachable whatever the content height.
 */
export function photoHeightClass(single: boolean, tight: boolean, guideExtraPx = 0): string {
  if (guideExtraPx > 0) {
    // Same phone height + floor; the sm+ height comes from --guide-photo-h (photoHeightStyle).
    return single
      ? 'h-[45vh] sm:h-[var(--guide-photo-h)] min-h-[12rem]'
      : 'h-[40vh] sm:h-[var(--guide-photo-h)] min-h-[10rem]';
  }
  if (single) {
    return tight
      ? 'h-[45vh] sm:h-[calc(90vh-24rem)] min-h-[12rem]'
      : 'h-[45vh] sm:h-[calc(90vh-19rem)] min-h-[12rem]';
  }
  return tight
    ? 'h-[40vh] sm:h-[calc(90vh-28rem)] min-h-[10rem]'
    : 'h-[40vh] sm:h-[calc(90vh-23rem)] min-h-[10rem]';
}

/** sm+ photo height for a guide client: the usual chrome (rem, as above) minus the guide's measured px. */
export function photoHeightStyle(single: boolean, tight: boolean, guideExtraPx = 0): CSSProperties | undefined {
  if (guideExtraPx <= 0) return undefined;
  const chromeRem = single ? (tight ? 24 : 19) : (tight ? 28 : 23);
  return { ['--guide-photo-h' as string]: `calc(90vh - ${chromeRem}rem - ${Math.ceil(guideExtraPx)}px)` } as CSSProperties;
}

/**
 * One earlier photo of a field (previous attempt): a FIXED 64 px thumbnail that opens full size in a new tab (the same
 * pattern as the current photo), never a broken image (a failed load shows a placeholder + "Retry").
 */
function AttemptThumbLink({ attempt: a, label, testId }: { attempt: VisibilityPhotoAttempt; label: string; testId: string }) {
  const [failed, setFailed] = useState(false);
  const [retry, setRetry] = useState(0);
  const base = rewriteMediaViewPath(a.viewPath);
  const src = retry > 0 ? `${base}${base.includes('?') ? '&' : '?'}r=${retry}` : base;
  const alt = attemptAlt(a);
  const box = 'h-16 w-16 shrink-0 rounded-md border border-gray-200 overflow-hidden bg-gray-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--brand-primary)]';
  if (failed) {
    return (
      <button
        type="button"
        data-testid={`${testId}-error`}
        aria-label={`${label}: ${alt} — photo couldn't load. Retry`}
        onClick={() => { setFailed(false); setRetry((n) => n + 1); }}
        className={`${box} flex flex-col items-center justify-center text-gray-400`}
      >
        <ImageIcon className="w-4 h-4" aria-hidden />
        <span className="text-[9px] font-semibold text-[var(--brand-primary)]">Retry</span>
      </button>
    );
  }
  return (
    <a href={base} target="_blank" rel="noopener noreferrer" title="Open full size in a new tab"
      aria-label={`Open ${label}: ${alt} full size`} className={`block ${box}`} data-testid={`${testId}-open`}>
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img key={retry} src={src} alt={alt} loading="lazy" decoding="async" data-testid={`${testId}-img`}
        onError={() => setFailed(true)} className="h-full w-full object-cover" />
    </a>
  );
}

/**
 * Previous attempts (owner 2026-12-22): this field's EARLIER photos this window, oldest → newest, so the reviewer can
 * compare them with the current one — thumbnail, decision, reason, "by <reviewer> · <when>". Nothing renders when the
 * field has no earlier photo (single-attempt captures are unchanged).
 */
function PreviousAttemptsPanel({ history, label }: { history: VisibilityPhotoAttemptHistory | null | undefined; label: string }) {
  const earlier = (history?.attempts ?? []).filter((a) => !a.current);
  if (!history || earlier.length === 0) return null;
  const tid = `photo-attempts-${history.fieldId}`;
  return (
    // data-attempts-panel: measured by the photo-height rule (the panel's height comes off the photo, never extra scroll).
    <div className="px-3 py-2 border-t border-gray-100 bg-gray-50/60" data-testid={tid} data-attempts-panel>
      <p className="text-[11px] font-semibold text-gray-600 mb-1.5">Previous attempts ({earlier.length})</p>
      <ul className="flex gap-3 overflow-x-auto pb-1" aria-label={`Previous attempts: ${label}`}>
        {earlier.map((a) => {
          const when = formatISTDateTime(a.reviewedAt);
          const by = a.reviewer
            ? `Reviewed by ${a.reviewer}${when ? ` · ${when}` : ''}`
            : when ? `Reviewed ${when}` : '';
          return (
            <li key={`${a.mediaKey}#${a.attempt}`} className="flex gap-2 min-w-[12rem] max-w-[16rem]" data-testid={`${tid}-item-${a.attempt}`}>
              <AttemptThumbLink attempt={a} label={label} testId={`${tid}-thumb-${a.attempt}`} />
              <div className="min-w-0 space-y-0.5 text-[11px]">
                <div className="flex items-center gap-1">
                  <span className="text-gray-500">Attempt {a.attempt}</span>
                  <DecisionChip decision={a.decision} />
                </div>
                {a.decision === 'REJECTED' && (
                  <p className="text-red-700 break-words line-clamp-3" data-testid={`${tid}-reason-${a.attempt}`}>
                    {a.reasonText || 'No reason recorded'}
                  </p>
                )}
                {by && <p className="text-gray-500 break-words" data-testid={`${tid}-by-${a.attempt}`}>{by}</p>}
              </div>
            </li>
          );
        })}
      </ul>
    </div>
  );
}

/** Estimated height (px) of one "Previous attempts" panel before layout is measured (title + 64 px row + paddings). */
export const ATTEMPTS_PANEL_EST_PX = 112;

/**
 * Fields that held photos earlier this window but hold NONE now (e.g. cleared on a re-take): no photo card exists for
 * them, so their earlier attempts are listed here, under the photos, labelled "no current photo".
 */
function OrphanAttempts({ histories }: { histories: VisibilityPhotoAttemptHistory[] }) {
  if (histories.length === 0) return null;
  return (
    <div className="mt-3 space-y-2" data-testid="photo-attempts-orphans" data-attempts-orphans>
      {histories.map((h) => (
        <div key={h.fieldId} className="rounded-lg border border-gray-200 overflow-hidden" data-testid={`photo-attempts-orphan-${h.fieldId}`}>
          <p className="px-3 pt-2 text-xs font-semibold text-gray-700">
            {h.label} <span className="font-normal text-gray-500">— no current photo</span>
          </p>
          <PreviousAttemptsPanel history={h} label={h.label} />
        </div>
      ))}
    </div>
  );
}

/**
 * A REJECTED photo's per-photo Approve (owner 2026-12-23): `hidden` = switch OFF (every tenant by default — the rep must
 * re-take it); `confirm` = switch ON + window open (opens the override confirm step); `blocked` = switch ON + window
 * closed (shown disabled with the reason).
 */
type RejectedApprove =
  | { mode: 'hidden' }
  | { mode: 'confirm'; onRequest: (fieldId: string) => void }
  | { mode: 'blocked'; reason: string };
const HIDDEN_REJECTED_APPROVE: RejectedApprove = { mode: 'hidden' };

function PhotoCard({
  media: m, outletName, single, tight, showReview, reviewable, busy, disabled, onReview, captureRejected = false,
  guide = null, guideExtraPx = 0, history = null, rejectedApprove = HIDDEN_REJECTED_APPROVE,
}: {
  media: VisibilityMediaRef;
  /** How a REJECTED photo's per-photo Approve behaves (owner 2026-12-23) — see RejectedApprove. */
  rejectedApprove?: RejectedApprove;
  /** Previous attempts (owner 2026-12-22): this field's photo history (earlier photos shown under the current one). */
  history?: VisibilityPhotoAttemptHistory | null;
  /** Visibility Guide (guide clients only): this photo's own "Expected" line, matched by fieldId. */
  guide?: GuideResolution | null;
  /** Space (px, measured) under the photo — guide lines + previous-attempts panels — taken off the photo height (0 = none → heights unchanged). */
  guideExtraPx?: number;
  /** The WHOLE capture was rejected (reject-all) → a rejected photo's chip reads "Rejected", not "Needs re-take". */
  captureRejected?: boolean;
  outletName: string;
  /** The only photo on the capture → shown larger and centred. */
  single: boolean;
  /** Extra content above the photos (duplicates / rejection banner) → shorter photos. */
  tight: boolean;
  showReview: boolean;
  reviewable: boolean;
  busy: boolean;
  disabled: boolean;
  onReview: (
    fieldId: string,
    decision: VisibilityPhotoDecision,
    reasonCode?: VisibilityRejectReasonCode,
    reason?: string,
  ) => void;
}) {
  const href = rewriteMediaViewPath(m.viewPath);
  const geo = m.geo;
  const imgHeight = photoHeightClass(single, tight, guideExtraPx);
  const imgStyle = photoHeightStyle(single, tight, guideExtraPx);
  return (
    <figure
      className={`border border-gray-200 rounded-lg overflow-hidden flex flex-col bg-white ${single ? 'w-full max-w-4xl mx-auto' : 'w-full'}`}
      data-testid={`photo-card-${m.fieldId}`}
    >
      <a href={href} target="_blank" rel="noopener noreferrer"
        title="Open full size in a new tab"
        aria-label={`Open ${m.label} full size`}
        className="block bg-gray-900/5 hover:bg-gray-900/10 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--brand-primary)]">
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img
          src={href}
          alt={`${m.label} — ${outletName || 'outlet'}`}
          data-testid={`photo-img-${m.fieldId}`}
          className={`w-full ${imgHeight} object-contain`}
          style={imgStyle}
        />
      </a>
      <figcaption className="px-3 py-2 flex flex-wrap items-center justify-between gap-x-3 gap-y-1 text-xs border-t border-gray-100">
        <span className="flex items-center gap-1 font-medium text-gray-700 min-w-0">
          <ImageIcon className="w-3.5 h-3.5 text-gray-400 shrink-0" />
          <span className="truncate">{m.label}</span>
          <a href={href} target="_blank" rel="noopener noreferrer" tabIndex={-1} aria-hidden
            className="text-gray-300 hover:text-[var(--brand-primary)]"><ExternalLink className="w-3 h-3" /></a>
        </span>
        {/* Per-photo geotag: this photo's own GPS + its fence status. Absent for a legacy
            bare-string photo (no geo, no per-photo status). */}
        {(geo || m.fenceStatus) && (
          <span className="flex items-center gap-2 text-[11px]">
            {geo && (
              <a
                href={`https://www.google.com/maps?q=${geo.lat},${geo.lng}`}
                target="_blank"
                rel="noopener noreferrer"
                title="Open in Google Maps"
                className="inline-flex items-center gap-0.5 text-[var(--brand-primary)] hover:underline rounded-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--brand-primary)] focus-visible:ring-offset-1"
              >
                <MapPin className="w-3 h-3" />
                {geo.lat.toFixed(5)}, {geo.lng.toFixed(5)}
              </a>
            )}
            {m.fenceStatus && (
              <span className="inline-flex items-center gap-1" data-testid={`photo-fence-${m.fieldId}`}>
                <span className="text-gray-600">this photo</span>
                <PhotoFenceBadge status={m.fenceStatus} />
              </span>
            )}
          </span>
        )}
      </figcaption>
      <PreviousAttemptsPanel history={history} label={m.label} />
      {guide && (
        <div data-guide-photo-line>
          <GuidePhotoExpectation guide={guide} fieldId={m.fieldId} className="px-3 pb-2" />
        </div>
      )}
      {showReview && (
        <PhotoReviewControls
          fieldId={m.fieldId}
          review={m.review ?? null}
          reviewable={reviewable}
          busy={busy}
          disabled={disabled}
          onReview={onReview}
          captureRejected={captureRejected}
          rejectedApprove={rejectedApprove}
        />
      )}
    </figure>
  );
}

/**
 * The per-photo review row: shows the current decision (approved ✓ / rejected + reason /
 * pending) and, while the capture is still reviewable, the Approve / Reject (with reason)
 * controls — each calling the per-photo endpoint.
 */
function PhotoReviewControls({
  fieldId, review, reviewable, busy, disabled, onReview, captureRejected = false, rejectedApprove = HIDDEN_REJECTED_APPROVE,
}: {
  fieldId: string;
  captureRejected?: boolean;
  rejectedApprove?: RejectedApprove;
  review: VisibilityMediaRef['review'];
  reviewable: boolean;
  busy: boolean;
  disabled: boolean;
  onReview: (
    fieldId: string,
    decision: VisibilityPhotoDecision,
    reasonCode?: VisibilityRejectReasonCode,
    reason?: string,
  ) => void;
}) {
  const [rejectOpen, setRejectOpen] = useState(false);
  const [reasonCode, setReasonCode] = useState<VisibilityRejectReasonCode>('BLURRY');
  const [reason, setReason] = useState('');

  const status = review?.status ?? null;
  const spin = busy;
  // A REJECTED photo's Approve (owner 2026-12-23): switch OFF → no Approve at all (the rep must re-take it); switch ON →
  // it opens the override confirm step, or shows disabled with the reason once the window has closed. A pending photo's
  // Approve and every Reject are unchanged.
  const isRejected = status === 'REJECTED';
  const approveHidden = isRejected && rejectedApprove.mode === 'hidden';
  const approveBlocked = isRejected && rejectedApprove.mode === 'blocked';
  const approveViaConfirm = isRejected && rejectedApprove.mode === 'confirm';
  const blockedReason = rejectedApprove.mode === 'blocked' ? rejectedApprove.reason : null;

  // Closing the reject form (Cancel / Escape) returns focus to its Reject trigger.
  const rejectBtnRef = useRef<HTMLButtonElement>(null);
  const wasOpen = useRef(false);
  useEffect(() => {
    if (wasOpen.current && !rejectOpen) rejectBtnRef.current?.focus();
    wasOpen.current = rejectOpen;
  }, [rejectOpen]);

  // Current-decision badge (always shown).
  const badge =
    status === 'APPROVED' ? (
      <span data-testid={`photo-review-${fieldId}`} className="inline-flex items-center gap-1 text-[11px] font-medium text-green-700">
        <Check className="w-3 h-3" /> Approved
      </span>
    ) : status === 'REJECTED' ? (
      <span data-testid={`photo-review-${fieldId}`} className="inline-flex items-center gap-1 text-[11px] font-medium text-red-600">
        <XCircle className="w-3 h-3" /> {visibilityStatusLabel(captureRejected ? 'REJECTED' : 'CHANGES_REQUESTED')}
        {review?.reasonCode ? ` · ${reasonLabel(review.reasonCode)}` : ''}
      </span>
    ) : (
      <span data-testid={`photo-review-${fieldId}`} className="text-[11px] font-medium text-gray-500">{visibilityStatusLabel('SUBMITTED')}</span>
    );

  if (!reviewable) {
    return <div className="px-2 py-2 border-t border-gray-100 bg-gray-50">{badge}</div>;
  }

  return (
    <div className="px-2 py-2 border-t border-gray-100 bg-gray-50 space-y-2" data-photo-controls={fieldId}>
      <div className="flex items-center justify-between gap-2">
        {badge}
        {review?.reason && (
          <span className="text-[10px] text-gray-500 truncate max-w-[55%]" title={review.reason}>{review.reason}</span>
        )}
      </div>

      {rejectOpen ? (
        <div className="space-y-1.5"
          // Escape inside the reject form closes only the form (the typed note is kept) —
          // never the whole dialog.
          onKeyDown={(e) => { if (e.key === 'Escape') { e.stopPropagation(); setRejectOpen(false); } }}>
          <select value={reasonCode} onChange={(e) => setReasonCode(e.target.value as VisibilityRejectReasonCode)}
            aria-label={`Reject reason for ${fieldId}`}
            className="w-full border border-gray-300 rounded-lg px-2 py-1.5 text-xs focus:outline-none focus:ring-2 focus:ring-red-400">
            {VISIBILITY_REJECT_REASON_CODES.map((c) => (
              <option key={c} value={c}>{VISIBILITY_REJECT_REASON_LABELS[c]}</option>
            ))}
          </select>
          <textarea value={reason} onChange={(e) => setReason(e.target.value)} rows={2}
            aria-label={`Reject detail for ${fieldId} (optional)`}
            placeholder="Optional detail — the rep re-captures only this photo."
            className="w-full border border-gray-300 rounded-lg px-2 py-1.5 text-xs focus:outline-none focus:ring-2 focus:ring-red-400 resize-none" />
          <div className="flex gap-2 justify-end">
            <button onClick={() => { setRejectOpen(false); }} className="px-2 py-1 text-[11px] border border-gray-200 rounded-lg text-gray-600 hover:bg-white">Cancel</button>
            <button
              onClick={() => { onReview(fieldId, 'REJECTED', reasonCode, reason.trim() || undefined); setRejectOpen(false); setReason(''); }}
              disabled={spin || disabled}
              className="flex items-center gap-1 px-2 py-1 text-[11px] font-medium bg-red-500 text-white rounded-lg hover:bg-red-600 disabled:opacity-60">
              {spin ? <Loader2 className="w-3 h-3 animate-spin" /> : <XCircle className="w-3 h-3" />} Reject photo
            </button>
          </div>
        </div>
      ) : (
        <div className="flex gap-2">
          {status !== 'APPROVED' && !approveHidden && (
            <button
              onClick={() => {
                if (approveViaConfirm && rejectedApprove.mode === 'confirm') rejectedApprove.onRequest(fieldId);
                else onReview(fieldId, 'APPROVED');
              }}
              disabled={spin || disabled || approveBlocked}
              title={approveBlocked ? blockedReason ?? undefined : undefined}
              aria-disabled={approveBlocked ? true : undefined}
              aria-describedby={approveBlocked ? `photo-override-closed-${fieldId}` : undefined}
              data-testid={approveViaConfirm ? `photo-approve-override-${fieldId}` : undefined}
              // Blocked → visibly disabled (grey, no hover, not-allowed cursor).
              className={`flex items-center gap-1 px-2 py-1 text-[11px] font-medium rounded-lg disabled:opacity-60 ${
                approveBlocked
                  ? 'bg-gray-200 text-gray-500 cursor-not-allowed'
                  : 'bg-green-600 text-white hover:bg-green-700 disabled:cursor-not-allowed'
              }`}>
              {spin ? <Loader2 className="w-3 h-3 animate-spin" /> : <Check className="w-3 h-3" />} {approveViaConfirm || approveBlocked ? 'Approve anyway' : 'Approve'}
            </button>
          )}
          {approveBlocked && (
            <span id={`photo-override-closed-${fieldId}`} className="text-[10px] text-gray-600 self-center" data-testid={`photo-override-closed-${fieldId}`}>
              {blockedReason}
            </span>
          )}
          {status !== 'REJECTED' && (
            <button
              ref={rejectBtnRef}
              onClick={() => setRejectOpen(true)}
              disabled={spin || disabled}
              className="flex items-center gap-1 px-2 py-1 text-[11px] font-medium border border-red-200 text-red-600 rounded-lg hover:bg-red-50 disabled:opacity-60">
              <XCircle className="w-3 h-3" /> Reject
            </button>
          )}
        </div>
      )}
    </div>
  );
}

// ── Review dialog (centred modal shell) ──────────────────────────────────────

const FOCUSABLE =
  'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

/**
 * Guard for closing the dialog while a rejection note is typed (whole-capture or per-photo
 * reject form): asks "Discard the rejection note?" — true = OK to close.
 */
function confirmDiscardNote(): boolean {
  const dialog = document.querySelector('[data-testid="capture-review-dialog"]');
  const dirty = !!dialog && Array.from(dialog.querySelectorAll('textarea')).some((t) => t.value.trim() !== '');
  return !dirty || window.confirm('Discard the rejection note?');
}

/**
 * The centred review modal: ~90% of the viewport on desktop, full-screen on a phone.
 * Accessibility: role=dialog + aria-modal, focus moves inside on open, Tab/Shift+Tab are
 * trapped inside, Escape closes (an Escape inside an open reject form closes only that
 * form; closing with a typed rejection note asks first), and focus returns to the element
 * that opened it (the row's "Review" button) — or, if that row left the list, to
 * `onRestoreFocusFallback`. The shell stays mounted across "Next capture" so the restore
 * target is the original opener.
 */
function ReviewDialog({ onClose, onRestoreFocusFallback, children }: {
  onClose: () => void;
  onRestoreFocusFallback: () => void;
  children: React.ReactNode;
}) {
  const panelRef = useRef<HTMLDivElement>(null);
  const onCloseRef = useRef(onClose);
  const fallbackRef = useRef(onRestoreFocusFallback);
  useEffect(() => { onCloseRef.current = onClose; fallbackRef.current = onRestoreFocusFallback; }, [onClose, onRestoreFocusFallback]);

  useEffect(() => {
    const opener = document.activeElement as HTMLElement | null;
    panelRef.current?.focus();
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      document.body.style.overflow = prevOverflow;
      if (opener && opener !== document.body && typeof opener.focus === 'function' && document.contains(opener)) opener.focus();
      else fallbackRef.current();
    };
  }, []);

  const requestClose = () => { if (confirmDiscardNote()) onCloseRef.current(); };

  // The Gifsy operator banner ("working in <brand>", sticky, z-60) sits above this z-50
  // overlay. Start the overlay BELOW it (measured — it wraps to two lines on a phone) so the
  // dialog header + close button are never covered, while the brand guardrail stays visible.
  const overlayRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const overlay = overlayRef.current;
    if (!overlay) return;
    const place = () => {
      const banner = document.querySelector<HTMLElement>('[data-operator-banner]');
      const bottom = banner ? Math.max(0, Math.round(banner.getBoundingClientRect().bottom)) : 0;
      overlay.style.top = `${bottom}px`;
    };
    place();
    window.addEventListener('resize', place);
    const banner = document.querySelector<HTMLElement>('[data-operator-banner]');
    const ro = banner && typeof ResizeObserver !== 'undefined' ? new ResizeObserver(place) : null;
    if (banner && ro) ro.observe(banner);
    return () => { window.removeEventListener('resize', place); ro?.disconnect(); };
  }, []);

  const onKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (e.key === 'Escape') {
      e.stopPropagation();
      requestClose();
      return;
    }
    if (e.key !== 'Tab' || !panelRef.current) return;
    const nodes = Array.from(panelRef.current.querySelectorAll<HTMLElement>(FOCUSABLE))
      .filter((n) => n.getAttribute('aria-hidden') !== 'true');
    if (nodes.length === 0) { e.preventDefault(); return; }
    const first = nodes[0];
    const last = nodes[nodes.length - 1];
    const active = document.activeElement;
    if (e.shiftKey && (active === first || active === panelRef.current)) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && active === last) {
      e.preventDefault();
      first.focus();
    }
  };

  return (
    <div ref={overlayRef} className="fixed inset-0 z-50 flex items-center justify-center sm:p-4" data-testid="capture-review-overlay">
      <div className="absolute inset-0 bg-black/50" onClick={requestClose} aria-hidden data-testid="capture-review-backdrop" />
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-label="Capture review"
        tabIndex={-1}
        onKeyDown={onKeyDown}
        data-testid="capture-review-dialog"
        className="relative bg-white shadow-2xl flex flex-col overflow-hidden w-full h-full sm:w-[90vw] sm:h-[90vh] sm:max-h-full sm:max-w-[1600px] sm:rounded-xl focus:outline-none"
      >
        {children}
      </div>
    </div>
  );
}

// ── Review content (header → photos → decision → details) ─────────────────────

function CaptureReview({
  captureId, onClose, onChanged, nextId, onNext,
}: {
  captureId: string;
  onClose: () => void;
  onChanged: () => void;
  /** The next SUBMITTED capture in the loaded list (null = none on this page). */
  nextId: string | null;
  onNext: (id: string) => void;
}) {
  const [detail, setDetail] = useState<VisibilityCaptureDetail | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  // Set once a decision in THIS dialog has moved the capture out of review → offer "Next capture".
  const [decided, setDecided] = useState(false);

  const [rejectOpen, setRejectOpen] = useState(false);
  const [reasonCode, setReasonCode] = useState<VisibilityRejectReasonCode>('BLURRY');
  const [reason, setReason] = useState('');
  // Closing the whole-capture reject form (Cancel / Escape) returns focus to "Reject".
  const rejectAllBtnRef = useRef<HTMLButtonElement>(null);
  const rejectWasOpen = useRef(false);
  useEffect(() => {
    if (rejectWasOpen.current && !rejectOpen) rejectAllBtnRef.current?.focus();
    rejectWasOpen.current = rejectOpen;
  }, [rejectOpen]);

  // The spinner shows only on the first load (this component is keyed per capture); a
  // reload after a decision refreshes in place so focus stays inside the dialog.
  const load = useCallback(async (): Promise<VisibilityCaptureDetail | null> => {
    setError(null);
    const res = await visibilityApi.getCapture(captureId);
    let fresh: VisibilityCaptureDetail | null = null;
    if (res.success) { fresh = res.data.capture; setDetail(fresh); }
    else setError(res.error);
    setLoading(false);
    return fresh;
  }, [captureId]);

  useEffect(() => { void load(); }, [load]);

  // After a decision the Approve/Reject buttons may unmount (e.g. APPROVED) — move focus to
  // "Next capture" (or the saved notice) so keyboard focus never falls out of the dialog.
  const nextBoxRef = useRef<HTMLDivElement>(null);
  const nextBtnRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (decided) (nextBtnRef.current ?? nextBoxRef.current)?.focus();
  }, [decided]);

  // Per-photo review (per CAMERA field). Tracks which field is mid-call so only that
  // card's controls disable. After each decision we reload the detail (the backend
  // recomputes the derived capture status) and refresh the list.
  const [photoBusy, setPhotoBusy] = useState<string | null>(null);

  const reviewPhoto = async (
    fieldId: string,
    decision: VisibilityPhotoDecision,
    reasonCode?: VisibilityRejectReasonCode,
    reason?: string,
  ) => {
    setPhotoBusy(fieldId);
    setActionError(null);
    const res = await visibilityApi.reviewPhoto(captureId, { fieldId, decision, reasonCode, reason });
    setPhotoBusy(null);
    if (res.success) {
      // Focus target for after the reload: the next still-pending photo's controls.
      focusAfterPhotoRef.current = fieldId;
      const fresh = await load();
      onChanged();
      // A per-photo decision completes the review only when NO photo is still pending —
      // rejecting photo 1 of 3 already derives CHANGES_REQUESTED server-side, but the
      // reviewer still has photos 2 and 3 to judge, so the review stays open.
      if (fresh && fresh.media.length > 0 && fresh.media.every((m) => m.review?.status)) setDecided(true);
    } else setActionError(res.error);
  };

  // After a per-photo decision re-renders the cards, move focus to the next pending photo's
  // first enabled control (in photo order, wrapping) so the reviewer can carry on by keyboard.
  const focusAfterPhotoRef = useRef<string | null>(null);
  useEffect(() => {
    const from = focusAfterPhotoRef.current;
    if (!from || !detail) return;
    focusAfterPhotoRef.current = null;
    const media = detail.media;
    const idx = media.findIndex((m) => m.fieldId === from);
    const ordered = [...media.slice(idx + 1), ...media.slice(0, Math.max(idx, 0))];
    const target = ordered.find((m) => !m.review?.status);
    if (!target) return; // all decided → the "Next capture" focus effect takes over
    const box = Array.from(document.querySelectorAll<HTMLElement>('[data-photo-controls]'))
      .find((n) => n.dataset.photoControls === target.fieldId);
    box?.querySelector<HTMLButtonElement>('button:not([disabled])')?.focus();
  }, [detail]);

  const approve = async () => {
    setBusy(true);
    setActionError(null);
    const res = await visibilityApi.approveCapture(captureId);
    setBusy(false);
    if (res.success) { await load(); onChanged(); setDecided(true); }
    else setActionError(res.error);
  };

  // Approve-override (tenant switch ON only): a confirm step, then the approve WITH exactly the view on screen (version,
  // updatedAt, rejected photo ids — the server refuses with 409 if anything changed since). Target = the whole capture
  // ("Approve anyway" in the footer) or ONE rejected photo (its per-photo "Approve anyway"). A ref guards against a
  // double submit before `busy` re-renders.
  const [overrideTarget, setOverrideTarget] = useState<{ kind: 'all' } | { kind: 'photo'; fieldId: string } | null>(null);
  const overrideOpen = overrideTarget != null;
  const overrideInFlight = useRef(false);
  const overrideBtnRef = useRef<HTMLButtonElement>(null);
  const overrideWasOpen = useRef(false);
  useEffect(() => {
    if (overrideWasOpen.current && !overrideOpen) overrideBtnRef.current?.focus();
    overrideWasOpen.current = overrideOpen;
  }, [overrideOpen]);
  const confirmOverride = async () => {
    if (!detail || !overrideTarget || overrideInFlight.current) return;
    overrideInFlight.current = true;
    setBusy(true);
    setActionError(null);
    const view = {
      expectedVersion: detail.currentVersion,
      expectedUpdatedAt: detail.updatedAt ?? '',
      expectedRejectedFieldIds: (detail.media ?? []).filter((m) => m.review?.status === 'REJECTED').map((m) => m.fieldId),
    };
    try {
      const res =
        overrideTarget.kind === 'all'
          ? await visibilityApi.approveCapture(captureId, view)
          : await visibilityApi.reviewPhoto(captureId, { fieldId: overrideTarget.fieldId, decision: 'APPROVED', ...view });
      if (res.success) {
        const wasAll = overrideTarget.kind === 'all';
        setOverrideTarget(null);
        const fresh = await load();
        onChanged();
        if (wasAll || (fresh && fresh.media.length > 0 && fresh.media.every((m) => m.review?.status === 'APPROVED'))) setDecided(true);
      } else if (res.status === 409 && !('identityChanged' in res && res.identityChanged)) {
        // The capture changed under the reviewer: close the confirm, show what is there NOW, and say why.
        setOverrideTarget(null);
        await load();
        setActionError(res.error);
      } else {
        setActionError(res.error);
      }
    } finally {
      overrideInFlight.current = false;
      setBusy(false);
    }
  };

  const submitReject = async () => {
    setBusy(true);
    setActionError(null);
    const res = await visibilityApi.rejectCapture(captureId, { reasonCode, reason: reason.trim() || undefined });
    setBusy(false);
    if (res.success) { setRejectOpen(false); setReason(''); await load(); onChanged(); setDecided(true); }
    else setActionError(res.error);
  };

  const captured = (detail?.formValues ?? {}) as Record<string, unknown>;
  const specialIds = new Set<string>([...(detail?.media ?? []).map((m) => m.fieldId), ...(detail?.geo ?? []).map((g) => g.fieldId)]);
  const capturedEntries = Object.entries(captured).filter(([k]) => !specialIds.has(k));

  // Per-photo review surface. `anyRejected` blocks the whole-capture Approve (a rejected
  // photo must be re-captured first). `multiPhoto` decides whether per-photo controls show:
  // a single-photo capture collapses to the whole-capture decision (identical to before).
  // `reviewable` = the capture is still open for review (not fully APPROVED).
  const anyRejected =
    hasRejectedPhoto(detail?.photoReviews) ||
    (detail?.media ?? []).some((m) => m.review?.status === 'REJECTED');
  const multiPhoto = (detail?.media?.length ?? 0) > 1;
  // Visibility campaigns tenants (owner 2027-01-01): Gifsy is VIEW-ONLY on that tenant's photos — the detail carries
  // `reviewReadOnlyReason` (the client's own reviewers decide). Present → no approve / reject / per-photo controls, the
  // reason shows in the footer instead. Absent (Bajaj, every other tenant) → the review screen of before.
  const reviewReadOnlyReason =
    typeof detail?.reviewReadOnlyReason === 'string' && detail.reviewReadOnlyReason.trim() !== ''
      ? detail.reviewReadOnlyReason
      : null;
  const reviewable = detail != null && detail.status !== 'APPROVED' && reviewReadOnlyReason == null;
  // Approve-override: offered ONLY when the tenant switch is ON (the detail carries allowApproveOverride) and the
  // capture has a rejected photo on a Needs re-take / Rejected version. Absent switch → nothing renders (unchanged UI).
  const canOverride =
    detail?.allowApproveOverride === true &&
    anyRejected &&
    (detail.status === 'CHANGES_REQUESTED' || detail.status === 'REJECTED');
  // Owner 2026-12-23: the override is allowed ONLY while the window is open — `windowClosed` is the API's own flag
  // (the same rule as "Not approved — window closed"). Closed → the button shows disabled with the reason.
  // Owner 2027-01-01: a tenant may have an override GRACE — the API sends `overrideGrace` ONLY while it is running (the
  // window closed but the override is still allowed), so the button state always matches what the server enforces.
  const overrideGrace = detail?.windowClosed === true ? detail.overrideGrace ?? null : null;
  const overrideBlocked = detail?.windowClosed === true && overrideGrace == null;
  const overrideWindowClosed = canOverride && overrideBlocked;
  // Per-photo Approve of a REJECTED photo (owner 2026-12-23): switch OFF → hidden; ON → behind the confirm step (or
  // disabled with the reason once the window — and any grace — closed).
  const rejectedApprove: RejectedApprove =
    detail?.allowApproveOverride !== true
      ? HIDDEN_REJECTED_APPROVE
      : overrideBlocked
        ? { mode: 'blocked', reason: OVERRIDE_WINDOW_CLOSED_TEXT }
        : { mode: 'confirm', onRequest: (fieldId: string) => { setActionError(null); setOverrideTarget({ kind: 'photo', fieldId }); } };
  // The confirm copy names what is being overridden: one photo → its label; a whole capture → the rejected photos.
  const rejectedMedia = (detail?.media ?? []).filter((m) => m.review?.status === 'REJECTED');
  const overrideTargetLabels =
    overrideTarget?.kind === 'photo'
      ? (detail?.media ?? []).filter((m) => m.fieldId === overrideTarget.fieldId).map((m) => m.label)
      : rejectedMedia.map((m) => m.label);
  const overrideConfirmText =
    overrideTargetLabels.length > 1
      ? `${overrideTargetLabels.length} photos were rejected (${overrideTargetLabels.join(', ')}). Approving now overrides those rejections and counts the visibility (payout follows as normal). Continue?`
      : `${overrideTargetLabels[0] ? `"${overrideTargetLabels[0]}"` : 'This photo'} was rejected. Approving it now overrides that rejection and counts the visibility (payout follows as normal). Continue?`;
  // Extra rows above the photos → shorter photos so the decision bar still fits (item: 1366×768).
  // Per-photo re-take remarks (Needs re-take): every photo the reviewer sent back, with its reason.
  const retakePhotos = detail?.status === 'CHANGES_REQUESTED'
    ? (detail.media ?? []).filter((m) => m.review?.status === 'REJECTED')
    : [];
  // Visibility Guide (display only, D1): present only for guide-enabled clients; absent → nothing rendered.
  const guide = detail?.guide ?? null;
  // Height the guide takes: MEASURED (strip + tallest per-photo line) once laid out; the line-count estimate before.
  const guideStripRef = useRef<HTMLDivElement>(null);
  const photosRef = useRef<HTMLDivElement>(null);
  const [guideMeasuredPx, setGuideMeasuredPx] = useState<number | null>(null);
  useLayoutEffect(() => {
    if (!guide || typeof ResizeObserver === 'undefined') return;
    const strip = guideStripRef.current;
    if (!strip) return;
    const lines = Array.from(photosRef.current?.querySelectorAll<HTMLElement>('[data-guide-photo-line]') ?? []);
    const measure = () => {
      const stripH = strip.getBoundingClientRect().height;
      if (!(stripH > 0)) return; // not laid out (hidden / no layout engine) → keep the estimate
      const lineH = lines.reduce((mx, l) => Math.max(mx, l.getBoundingClientRect().height), 0);
      // + the strip's own top margin (mt-2 = 8 px, collapses outside the wrapper).
      const total = Math.ceil(stripH + lineH + 8);
      setGuideMeasuredPx((prev) => (prev === total ? prev : total));
    };
    const ro = new ResizeObserver(measure); // fires once on observe → the first measurement
    ro.observe(strip);
    lines.forEach((l) => ro.observe(l));
    return () => ro.disconnect();
  }, [guide, detail]);
  const guideExtraPx = guide
    ? (guideMeasuredPx ?? guideExtraRem(guide, (detail?.media ?? []).map((m) => m.fieldId)) * 16)
    : 0;
  // Previous attempts (owner 2026-12-22): the tallest per-photo attempts panel + the "no current photo" block come off
  // the photo height too (MEASURED once laid out; an estimate before) — 0 when no field has an earlier photo, so the
  // heights stay byte-identical for single-attempt captures.
  const mediaIds = new Set((detail?.media ?? []).map((m) => m.fieldId));
  const histories = detail?.photoHistory ?? [];
  const cardsWithAttempts = histories.filter((h) => mediaIds.has(h.fieldId) && h.attempts.some((a) => !a.current)).length;
  const orphanHistories = histories.filter((h) => !mediaIds.has(h.fieldId) && h.attempts.some((a) => !a.current));
  const [attemptsMeasuredPx, setAttemptsMeasuredPx] = useState<number | null>(null);
  useLayoutEffect(() => {
    setAttemptsMeasuredPx(null);
    if (typeof ResizeObserver === 'undefined') return;
    const root = photosRef.current?.parentElement ?? null;
    if (!root) return;
    const panels = Array.from(photosRef.current?.querySelectorAll<HTMLElement>('[data-attempts-panel]') ?? []);
    const orphans = root.querySelector<HTMLElement>('[data-attempts-orphans]');
    if (panels.length === 0 && !orphans) return;
    const measure = () => {
      const panelH = panels.reduce((mx, el) => Math.max(mx, el.getBoundingClientRect().height), 0);
      // + the block's top margin (mt-3 = 12 px).
      const orphanH = orphans ? orphans.getBoundingClientRect().height + 12 : 0;
      if (!(panelH > 0) && !(orphanH > 12)) return; // not laid out (hidden / no layout engine) → keep the estimate
      const total = Math.ceil(panelH + orphanH);
      setAttemptsMeasuredPx((prev) => (prev === total ? prev : total));
    };
    const ro = new ResizeObserver(measure);
    panels.forEach((el) => ro.observe(el));
    if (orphans) ro.observe(orphans);
    return () => ro.disconnect();
  }, [detail]);
  const attemptsExtraPx =
    cardsWithAttempts === 0 && orphanHistories.length === 0
      ? 0
      : attemptsMeasuredPx ??
        (cardsWithAttempts > 0 ? ATTEMPTS_PANEL_EST_PX : 0) +
          (orphanHistories.length > 0 ? orphanHistories.length * (ATTEMPTS_PANEL_EST_PX + 32) + 12 : 0);
  // Everything measured below the photo that must come off its height (guide lines + attempts panels).
  const photoExtraPx = guideExtraPx + attemptsExtraPx;
  const tight = (detail?.duplicateMatches.length ?? 0) > 0 ||
    (detail?.status === 'REJECTED' && !!(detail.rejectionReason || detail.rejectionReasonCode)) ||
    retakePhotos.length > 0;

  const closeBtn = (
    <button onClick={() => { if (confirmDiscardNote()) onClose(); }} className="p-1.5 rounded-lg hover:bg-gray-100 text-gray-500 shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--brand-primary)]" aria-label="Close">
      <X className="w-5 h-5" />
    </button>
  );

  if (loading) {
    return (
      <>
        <div className="flex justify-end px-4 py-3 border-b border-gray-200">{closeBtn}</div>
        <div className="flex-1 flex items-center justify-center"><Loader2 className="w-6 h-6 text-gray-300 animate-spin" aria-label="Loading" /></div>
      </>
    );
  }
  if (error || !detail) {
    return (
      <>
        <div className="flex justify-end px-4 py-3 border-b border-gray-200">{closeBtn}</div>
        <div className="flex-1 flex items-center justify-center"><p className="text-sm text-red-500">{error ?? 'Not found'}</p></div>
      </>
    );
  }

  const receivedAt = detail.receivedAt ? formatIst(detail.receivedAt) : null;
  const reviewedLine = reviewedByLine(detail);

  return (
    <>
      {/* ── Header: outlet + code · Program / Sub-Program · window · rep · verdicts ── */}
      <header className="shrink-0 border-b border-gray-200 px-4 sm:px-6 py-3" data-testid="capture-review-header">
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
              <h2 className="text-base sm:text-lg font-bold text-gray-900 truncate">{detail.outletName || 'Outlet'}</h2>
              <span className="text-xs text-gray-500 font-mono">{detail.outletCode}</span>
              <span className={`text-xs px-2 py-0.5 rounded-full font-medium ${STATUS_STYLES[detail.status] ?? 'bg-gray-100 text-gray-600'}`}>{statusLabel(detail.status, detail.windowClosed)}</span>
            </div>
            <div className="mt-2 flex flex-wrap items-center gap-2" data-testid="capture-review-program">
              <span className="inline-flex items-center gap-1.5 rounded-lg bg-indigo-50 border border-indigo-200 px-2.5 py-1 text-sm">
                <span className="text-[11px] uppercase tracking-wide font-medium text-indigo-700">Program</span>
                <strong className="text-indigo-900">{detail.programName || '—'}</strong>
              </span>
              <span className="inline-flex items-center gap-1.5 rounded-lg bg-violet-50 border border-violet-200 px-2.5 py-1 text-sm">
                <span className="text-[11px] uppercase tracking-wide font-medium text-violet-700">Sub-Program</span>
                <strong className="text-violet-900">{detail.programCategory || '—'}</strong>
              </span>
              <span className="inline-flex items-center gap-1.5 rounded-lg bg-sky-50 border border-sky-200 px-2.5 py-1 text-sm" data-testid="capture-review-state">
                <span className="text-[11px] uppercase tracking-wide font-medium text-sky-700">State</span>
                <strong className="text-sky-900">{detail.outletState || '—'}</strong>
              </span>
              <span className="inline-flex items-center gap-1.5 rounded-lg bg-teal-50 border border-teal-200 px-2.5 py-1 text-sm" data-testid="capture-review-zone">
                <span className="text-[11px] uppercase tracking-wide font-medium text-teal-700">Zone</span>
                <strong className="text-teal-900">{detail.outletZone || '—'}</strong>
              </span>
            </div>
            {guide && (
              <div ref={guideStripRef} data-testid="guide-strip-measure">
                <GuideExpectation guide={guide} variant="reviewer" />
              </div>
            )}
            {!guide && detail.guideError === true && (
              // D-F3: the guide read failed server-side — say so (small, never blocks the review).
              <p role="status" data-testid="guide-review-load-error" className="mt-2 text-xs text-amber-700">
                Guide couldn&apos;t load — review as usual; reopen the capture to try again.
              </p>
            )}
            <p className="mt-2 text-xs text-gray-500 flex flex-wrap items-center gap-x-3 gap-y-1">
              <span>Window <span className="font-mono text-gray-700">{detail.windowKey}</span> · v{detail.currentVersion}</span>
              <span>Rep <span className="font-mono text-gray-700">{detail.submittedBy?.employeeCode ?? '—'}</span></span>
              {receivedAt && <span>{receivedAt}</span>}
              <span className="inline-flex items-center gap-1">
                <GeoBadge geoFenceOk={detail.geoFence.geoFenceOk} distanceMeters={detail.geoFence.distanceMeters} />
                {detail.geoFence.captureAccuracy != null && <span className="text-[11px] text-gray-600">±{Math.round(detail.geoFence.captureAccuracy)} m</span>}
              </span>
              {detail.duplicateMatches.length > 0 && (
                <span className="text-xs px-2 py-0.5 rounded-full font-medium bg-amber-50 text-amber-700 border border-amber-200 inline-flex items-center gap-1">
                  <Copy className="w-3 h-3" /> Duplicate photo
                </span>
              )}
            </p>
            {reviewedLine && (
              <p className="mt-1 text-xs text-gray-700" data-testid="capture-reviewed-by">{reviewedLine}</p>
            )}
          </div>
          {closeBtn}
        </div>
      </header>

      <div className="flex-1 overflow-y-auto px-4 sm:px-6 pt-4 space-y-5" data-testid="capture-review-scroll">
        {detail.status === 'REJECTED' && (detail.rejectionReason || detail.rejectionReasonCode) && (
          <div className="bg-red-50 border border-red-200 rounded-lg px-3 py-2 text-xs text-red-600">
            <strong>Rejected:</strong> {detail.rejectionReasonCode ? reasonLabel(detail.rejectionReasonCode) : ''}{detail.rejectionReason ? ` — ${detail.rejectionReason}` : ''}
          </div>
        )}

        {/* Needs re-take: the per-photo remarks (which photo, why) — previously only shown on the card. */}
        {retakePhotos.length > 0 && (
          <div className="bg-orange-50 border border-orange-200 rounded-lg px-3 py-2 text-xs text-orange-800" data-testid="capture-retake-remarks">
            <strong>{visibilityStatusLabel('CHANGES_REQUESTED')}:</strong>
            <ul className="mt-1 space-y-0.5">
              {retakePhotos.map((m) => (
                <li key={m.fieldId}>
                  <span className="font-medium">{m.label}</span>
                  {' — '}{m.review?.reasonCode ? reasonLabel(m.review.reasonCode) : 'No reason given'}
                  {m.review?.reason ? ` — ${m.review.reason}` : ''}
                </li>
              ))}
            </ul>
          </div>
        )}

        {/* Duplicate photo matches — a decision-relevant flag, so it sits above the photos. */}
        {detail.duplicateMatches.length > 0 && (
          <Section title={`Duplicate photo matches (${detail.duplicateMatches.length})`}>
            <div className="flex flex-wrap gap-1.5">
              {detail.duplicateMatches.map((d) => (
                <div key={d.captureId + d.hash} className="flex items-start gap-2 bg-amber-50 border border-amber-200 rounded-lg px-3 py-2 text-xs text-amber-700">
                  <Copy className="w-3.5 h-3.5 flex-shrink-0 mt-0.5" />
                  {d.stream ? (
                    // Campaign tenants: WHERE it was used before — outlet · stream · month (window).
                    <span data-testid="duplicate-match-where">Same photo as <strong>{formatDuplicateWhere({ outletCode: d.outletCode, windowKey: d.windowKey, stream: d.stream })}</strong></span>
                  ) : (
                    <span>Same photo also on outlet <strong className="font-mono">{d.outletCode}</strong> · window <strong className="font-mono">{d.windowKey}</strong></span>
                  )}
                </div>
              ))}
            </div>
          </Section>
        )}

        {/* ── Photos: large; two (or more) side by side on desktop, stacked on narrow
            screens; a single photo large + centred. A multi-photo capture gets per-photo
            Approve/Reject controls under each photo (keyed by CAMERA field id). ── */}
        {detail.media.length > 0 && (
          <Section title={`Photos (${detail.media.length})`}>
            <div
              ref={photosRef}
              data-testid="capture-review-photos"
              className={!multiPhoto ? 'flex justify-center' : detail.media.length >= 3 ? 'grid grid-cols-1 md:grid-cols-3 gap-4' : 'grid grid-cols-1 md:grid-cols-2 gap-4'}
            >
              {detail.media.map((m) => (
                <PhotoCard
                  key={m.fieldId + m.key}
                  media={m}
                  outletName={detail.outletName}
                  single={!multiPhoto}
                  tight={tight}
                  showReview={multiPhoto}
                  reviewable={reviewable}
                  busy={photoBusy === m.fieldId}
                  // A whole-capture call in flight (busy) locks every per-photo control too.
                  disabled={busy || (photoBusy != null && photoBusy !== m.fieldId)}
                  onReview={reviewPhoto}
                  captureRejected={detail.status === 'REJECTED'}
                  // A rejected photo's Approve: hidden (switch OFF) / confirm step (ON) / disabled with reason (ON, closed).
                  rejectedApprove={rejectedApprove}
                  guide={guide}
                  guideExtraPx={photoExtraPx}
                  history={detail.photoHistory?.find((h) => h.fieldId === m.fieldId) ?? null}
                />
              ))}
            </div>
            <OrphanAttempts histories={orphanHistories} />
          </Section>
        )}
        {/* No current photo at all, but earlier photos this window → still show them for comparison. */}
        {detail.media.length === 0 && orphanHistories.length > 0 && (
          <Section title="Earlier photos">
            <OrphanAttempts histories={orphanHistories} />
          </Section>
        )}

        {/* ── Details (inside the scroll area, above the footer) ── */}
        <div className="grid grid-cols-1 lg:grid-cols-3 gap-5 border-t border-gray-100 pt-4 pb-4">
          <Section title="Geo-fence">
            <div className="flex items-center gap-2 mb-2">
              <GeoBadge geoFenceOk={detail.geoFence.geoFenceOk} distanceMeters={detail.geoFence.distanceMeters} />
              {detail.geoFence.captureAccuracy != null && <span className="text-[11px] text-gray-600">±{Math.round(detail.geoFence.captureAccuracy)} m accuracy</span>}
            </div>
            {/* Plain-language gloss (first place the reviewer meets these verdicts). */}
            <p className="text-[11px] text-gray-600 mb-2 leading-relaxed" data-testid="geo-fence-gloss">
              In fence = the photo&apos;s location is within the outlet&apos;s allowed radius. Outside = it was taken too far away. Unverifiable = the phone couldn&apos;t confirm where the photo was taken.
            </p>
            <div className="space-y-2">
              {/* Each GPS pin shows its OWN distance. The capture's verdict dot goes only on the fenced fix
                  (legacy single-GPS forms) — the verdict IS from that field. Any other GPS field (a separate "Geo
                  tag" on a form whose photos carry their own location) is informational: plain label, no verdict
                  colour. The STORED capture location can be a different fix from the fenced field (location-gate
                  tenants store a representative fix: new tagged photo → submit-time fix → GPS field), so it gets
                  its own "Capture location" pin whenever no pin already shows it. */}
              {detail.geo.map((g) => (g.usedForFence === false ? (
                <GeoPin key={g.fieldId} geo={{ ...g, label: `${g.label} (not used for the geo-fence check)` }}
                  distanceMeters={g.ownDistanceMeters ?? null} geoFenceOk={null} informational />
              ) : (
                <GeoPin key={g.fieldId} geo={g}
                  distanceMeters={g.ownDistanceMeters !== undefined ? g.ownDistanceMeters : detail.geoFence.distanceMeters}
                  geoFenceOk={detail.geoFence.geoFenceOk} />
              )))}
              {(() => {
                // The stored columns are Prisma Decimals → they arrive as JSON STRINGS ("12.95000000"); coerce.
                const gf = detail.geoFence;
                if (gf.captureLat == null || gf.captureLng == null) return null;
                const captureLat = Number(gf.captureLat);
                const captureLng = Number(gf.captureLng);
                if (!Number.isFinite(captureLat) || !Number.isFinite(captureLng)) return null;
                const captureAccuracy = gf.captureAccuracy != null && Number.isFinite(Number(gf.captureAccuracy)) ? Number(gf.captureAccuracy) : undefined;
                const fenced = detail.geo.find((g) => g.usedForFence !== false);
                const submitPin = { fieldId: 'submit', label: 'Capture location', value: { lat: captureLat, lng: captureLng, accuracy: captureAccuracy } };
                // No fenced GPS field → the stored location carries the capture's verdict (as before).
                if (!fenced) return <GeoPin geo={submitPin} distanceMeters={detail.geoFence.distanceMeters} geoFenceOk={detail.geoFence.geoFenceOk} />;
                // The fenced field's pin already shows the stored location → nothing extra.
                if (isGps(fenced.value) && sameFix(fenced.value, { lat: captureLat, lng: captureLng })) return null;
                // A different fix was stored: show it with ITS distance, but no verdict dot (the verdict is the field's).
                return (
                  <GeoPin geo={{ ...submitPin, label: 'Capture location (saved with the capture; not used for the geo-fence check)' }}
                    distanceMeters={detail.geoFence.distanceMeters} geoFenceOk={null} informational />
                );
              })()}
            </div>
          </Section>

          <Section title="Captured values">
            {capturedEntries.length === 0 ? (
              <p className="text-xs text-gray-600">No text values captured.</p>
            ) : (
              <dl className="space-y-1.5">
                {capturedEntries.map(([k, v]) => (
                  <div key={k} className="flex justify-between gap-3 text-xs" data-testid={`captured-${k}`}>
                    {/* Label from the capture's own form version (API fieldLabels); raw id only when no form knows it. */}
                    {detail.fieldLabels?.[k] ? (
                      <dt className="text-gray-600 truncate">{detail.fieldLabels[k]}</dt>
                    ) : (
                      <dt className="text-gray-600 font-mono truncate">{k}</dt>
                    )}
                    <dd className="text-gray-800 font-medium text-right break-words">{formatValue(v)}</dd>
                  </div>
                ))}
              </dl>
            )}
          </Section>

          {detail.reviewHistory && detail.reviewHistory.length > 0 ? (
            <Section title={`Review history (${detail.reviewHistory.length})`}>
              <ol className="space-y-2" data-testid="capture-review-history">
                {detail.reviewHistory.map((e) => (
                  <li key={e.id} className="flex items-start gap-2 text-xs" data-testid={`history-${e.id}`}>
                    <History className="w-3.5 h-3.5 text-gray-400 mt-0.5 shrink-0" aria-hidden />
                    <div className="min-w-0">
                      <p className="text-gray-800">
                        <span className="font-medium">{e.actorName || 'Unknown user'}</span>
                        {' · '}{reviewActionLabel(e)}
                        {e.fieldLabel || e.fieldId ? <> · <span className="font-medium">{e.fieldLabel || e.fieldId}</span></> : null}
                      </p>
                      {e.reasonCode === APPROVE_OVERRIDE_REASON_CODE ? (
                        // Override approval: the marker code is not a reject reason — show only the plain-words detail.
                        e.reason ? <p className="text-gray-600" data-testid={`history-override-${e.id}`}>{e.reason}</p> : null
                      ) : (e.reasonCode || e.reason) && (
                        <p className="text-gray-600">
                          {e.reasonCode ? reasonLabel(e.reasonCode) : ''}{e.reasonCode && e.reason ? ' — ' : ''}{e.reason ?? ''}
                        </p>
                      )}
                      <p className="text-gray-500">
                        {formatIst(e.createdAt)} · v{e.version}
                        {e.backfilled && <span title="Rebuilt from records made before the history log existed"> · from earlier records</span>}
                      </p>
                    </div>
                  </li>
                ))}
              </ol>
            </Section>
          ) : detail.submissions.length > 0 && (
            <Section title={`Submission history (${detail.submissions.length})`}>
              <ul className="space-y-2">
                {detail.submissions.map((s) => (
                  <li key={s.id} className="flex items-start gap-2 text-xs">
                    <History className="w-3.5 h-3.5 text-gray-400 mt-0.5 shrink-0" aria-hidden />
                    <div>
                      <span className="font-medium text-gray-700">v{s.version}</span>
                      <span className="ml-2 text-gray-700">Submitted</span>
                      <span className="ml-2 text-gray-600">{formatIst(s.createdAt)}</span>
                    </div>
                  </li>
                ))}
              </ul>
            </Section>
          )}
        </div>
      </div>

      {/* ── Decision FOOTER: pinned to the bottom of the dialog, OUTSIDE the scroll area, so
          Approve / Reject are always on screen and never end up mid-dialog. Desktop: notes
          on the left, actions right-aligned (Approve = primary, rightmost; Reject beside it).
          Phone: full-width, Approve on top. ── */}
      {(detail.status !== 'APPROVED' || decided || actionError || reviewReadOnlyReason) && (
        <footer
          className="shrink-0 max-h-[50%] overflow-y-auto bg-white border-t border-gray-200 px-4 sm:px-6 py-3 space-y-3 shadow-[0_-6px_12px_-8px_rgba(0,0,0,0.2)]"
          data-testid="capture-review-decision"
        >
          {actionError && <p className="text-xs text-red-600 flex items-center gap-1" role="alert"><AlertCircle className="w-3 h-3" />{actionError}</p>}

          {reviewReadOnlyReason ? (
            // View-only (campaigns tenant): the reason replaces every decision control.
            <p role="status" data-testid="capture-review-readonly"
              className="text-xs text-gray-700 bg-gray-50 border border-gray-200 rounded-lg px-3 py-2 flex items-start gap-1.5">
              <AlertCircle className="w-3.5 h-3.5 text-gray-500 shrink-0 mt-0.5" aria-hidden />
              <span>{reviewReadOnlyReason}</span>
            </p>
          ) : detail.status !== 'APPROVED' && (
            rejectOpen ? (
              <div className="space-y-2 w-full sm:max-w-xl sm:ml-auto"
                // Escape inside the reject form closes only the form (the note is kept).
                onKeyDown={(e) => { if (e.key === 'Escape') { e.stopPropagation(); setRejectOpen(false); setActionError(null); } }}>
                <label className="block text-xs font-medium text-gray-700">Rejection reason</label>
                <select value={reasonCode} onChange={(e) => setReasonCode(e.target.value as VisibilityRejectReasonCode)}
                  aria-label="Rejection reason code"
                  className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-red-400">
                  {VISIBILITY_REJECT_REASON_CODES.map((c) => (
                    <option key={c} value={c}>{VISIBILITY_REJECT_REASON_LABELS[c]}</option>
                  ))}
                </select>
                <textarea value={reason} onChange={(e) => setReason(e.target.value)} rows={2}
                  aria-label="Rejection detail (optional)"
                  placeholder="Optional detail — the rep re-captures for this window (D11)."
                  className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-red-400 resize-none" />
                <div className="flex gap-2 justify-end">
                  <button onClick={() => { setRejectOpen(false); setActionError(null); }} className="px-3 py-1.5 text-xs border border-gray-200 rounded-lg text-gray-600 hover:bg-gray-50">Cancel</button>
                  <button onClick={submitReject} disabled={busy || photoBusy != null}
                    className="flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium bg-red-500 text-white rounded-lg hover:bg-red-600 disabled:opacity-60">
                    {busy ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <XCircle className="w-3.5 h-3.5" />} Reject capture
                  </button>
                </div>
              </div>
            ) : overrideOpen && canOverride && !overrideWindowClosed ? (
              <div className="space-y-2 w-full sm:max-w-xl sm:ml-auto" role="alertdialog" aria-labelledby="override-confirm-text"
                data-testid="capture-override-confirm"
                // Escape closes only the confirm step.
                onKeyDown={(e) => { if (e.key === 'Escape') { e.stopPropagation(); setOverrideTarget(null); setActionError(null); } }}>
                <p id="override-confirm-text" className="text-xs text-gray-800 flex items-start gap-1.5">
                  <AlertCircle className="w-3.5 h-3.5 text-orange-600 shrink-0 mt-0.5" />
                  {overrideConfirmText}
                </p>
                <div className="flex gap-2 justify-end">
                  <button onClick={() => { setOverrideTarget(null); setActionError(null); }} disabled={busy}
                    className="px-3 py-1.5 text-xs border border-gray-200 rounded-lg text-gray-600 hover:bg-gray-50 disabled:opacity-60">Cancel</button>
                  <button onClick={confirmOverride} disabled={busy || photoBusy != null} autoFocus
                    className="flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium bg-green-600 text-white rounded-lg hover:bg-green-700 disabled:opacity-60">
                    {busy ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <CheckCircle2 className="w-3.5 h-3.5" />} Confirm — approve anyway
                  </button>
                </div>
              </div>
            ) : (
              <div className="flex flex-col sm:flex-row sm:items-center gap-3" data-testid="capture-review-actions-row">
                <div className="flex-1 min-w-0">
                  {anyRejected && (
                    <p className="text-[11px] text-orange-700 flex items-center gap-1">
                      <AlertCircle className="w-3 h-3 shrink-0" />
                      Some photos are rejected — the rep must re-capture them before the capture can be approved.
                    </p>
                  )}
                  {canOverride && !overrideWindowClosed && (
                    <p className="text-[11px] text-gray-600 mt-0.5" data-testid="capture-override-hint">
                      Or use &quot;Approve anyway&quot; to override the rejection — it is recorded in the review history.
                    </p>
                  )}
                  {canOverride && overrideGrace && (
                    <p className="text-[11px] text-orange-700 mt-0.5" data-testid="capture-override-grace">
                      {overrideGraceText(overrideGrace)}
                    </p>
                  )}
                  {overrideWindowClosed && (
                    <p id="override-window-closed" className="text-[11px] text-gray-600 mt-0.5" data-testid="capture-override-closed">
                      {OVERRIDE_WINDOW_CLOSED_TEXT}
                    </p>
                  )}
                </div>
                {/* DOM order Reject → Approve: on sm+ (row, right-aligned) Approve is the
                    rightmost primary; on a phone (column-reverse) Approve sits on top. */}
                <div className="flex flex-col-reverse sm:flex-row sm:justify-end gap-2 shrink-0" data-testid="capture-review-actions">
                  <button ref={rejectAllBtnRef} onClick={() => setRejectOpen(true)} disabled={busy || photoBusy != null}
                    className="flex items-center justify-center gap-2 py-2.5 px-5 sm:min-w-[9rem] border border-red-200 text-red-600 rounded-lg text-sm font-semibold hover:bg-red-50 transition-colors disabled:opacity-60">
                    <XCircle className="w-4 h-4" /> {multiPhoto ? 'Reject all' : 'Reject'}
                  </button>
                  {canOverride && (
                    <button ref={overrideBtnRef} onClick={() => { setActionError(null); setOverrideTarget({ kind: 'all' }); }}
                      disabled={busy || photoBusy != null || overrideWindowClosed} data-testid="capture-approve-override"
                      title={overrideWindowClosed ? OVERRIDE_WINDOW_CLOSED_TEXT : undefined}
                      aria-disabled={overrideWindowClosed ? true : undefined}
                      aria-describedby={overrideWindowClosed ? 'override-window-closed' : undefined}
                      // Not allowed → visibly disabled (grey, no hover, not-allowed cursor), never a clickable-looking button.
                      className={`flex items-center justify-center gap-2 py-2.5 px-5 border rounded-lg text-sm font-semibold transition-colors disabled:opacity-60 ${
                        overrideWindowClosed
                          ? 'border-gray-200 bg-gray-100 text-gray-400 cursor-not-allowed'
                          : 'border-green-300 text-green-700 hover:bg-green-50 disabled:cursor-not-allowed'
                      }`}>
                      <CheckCircle2 className="w-4 h-4" /> Approve anyway (override rejection)
                    </button>
                  )}
                  <button onClick={approve} disabled={busy || photoBusy != null || anyRejected}
                    title={anyRejected ? 'Re-capture the flagged photos before approving the whole capture.' : undefined}
                    className="flex items-center justify-center gap-2 py-2.5 px-5 sm:min-w-[9rem] bg-green-600 text-white rounded-lg text-sm font-semibold hover:bg-green-700 transition-colors disabled:opacity-60 disabled:cursor-not-allowed">
                    {busy ? <Loader2 className="w-4 h-4 animate-spin" /> : <CheckCircle2 className="w-4 h-4" />} {multiPhoto ? 'Approve all' : 'Approve'}
                  </button>
                </div>
              </div>
            )
          )}

          {/* Reviewer speed: after a decision, an EXPLICIT button to the next pending
              capture in the loaded list (never automatic). */}
          {decided && (
            <div ref={nextBoxRef} tabIndex={-1} role="status"
              className="flex flex-wrap items-center justify-end gap-3 bg-gray-50 border border-gray-200 rounded-lg px-3 py-2 focus:outline-none" data-testid="capture-review-next">
              <span className="text-xs text-gray-700 mr-auto">Decision saved — {statusLabel(detail.status, detail.windowClosed)}.</span>
              {nextId ? (
                <button ref={nextBtnRef} onClick={() => onNext(nextId)}
                  className="flex items-center gap-1.5 px-4 py-2 text-sm font-semibold bg-[var(--brand-primary)] text-white rounded-lg hover:opacity-90">
                  Next capture <ChevronRight className="w-4 h-4" />
                </button>
              ) : (
                <span className="text-xs text-gray-600">No more submitted captures on this page of the list.</span>
              )}
            </div>
          )}
        </footer>
      )}
    </>
  );
}

/** A timestamp as date + time in IST ("20/11/2026, 3:05:10 pm IST"). */
function formatIst(at: string | Date): string {
  return `${new Date(at).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' })} IST`;
}

/** Plain label for a reject-reason code (raw code for an unknown one). */
function reasonLabel(code: string): string {
  return VISIBILITY_REJECT_REASON_LABELS[code as VisibilityRejectReasonCode] ?? code;
}

/**
 * "Reviewed by <name> on <date time IST>" for the CURRENT version — from the permanent history
 * (lastReview), else the legacy approver columns. null = not reviewed yet (the status badge
 * already says "Waiting for review"). Never a blank name: an unknown reviewer reads "Unknown user".
 */
function reviewedByLine(d: VisibilityCaptureDetail): string | null {
  // Imported old-app capture: the old app approved it — never name the admin who ran the import.
  if (d.imported) {
    const at = d.lastReview?.at ?? d.reviewedAt;
    return at ? `${IMPORTED_REVIEW_ACTOR_LABEL} on ${formatIst(at)}` : IMPORTED_REVIEW_ACTOR_LABEL;
  }
  if (d.lastReview) return `Reviewed by ${d.lastReview.actorName || 'Unknown user'} on ${formatIst(d.lastReview.at)}`;
  const at = d.reviewedAt;
  if (d.status !== 'SUBMITTED' && at) return `Reviewed by ${d.approvedBy?.name || 'Unknown user'} on ${formatIst(at)}`;
  return null;
}

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div>
      <p className="text-xs font-semibold text-gray-700 mb-2">{title}</p>
      {children}
    </div>
  );
}

function formatValue(v: unknown): string {
  if (v === null || v === undefined || v === '') return '—';
  if (Array.isArray(v)) return v.map((x) => String(x)).join(', ');
  if (typeof v === 'boolean') return v ? 'Yes' : 'No';
  if (typeof v === 'object') return JSON.stringify(v);
  return String(v);
}

// ── Geo pin (captured point + server distance) ────────────────────────────────

function isGps(v: unknown): v is { lat: number; lng: number; accuracy?: number } {
  return !!v && typeof v === 'object' && typeof (v as { lat: unknown }).lat === 'number' && typeof (v as { lng: unknown }).lng === 'number';
}

/** Same fix within ~1 cm (the stored columns are decimals; the form value is the raw float). */
function sameFix(a: { lat: number; lng: number }, b: { lat: number; lng: number }): boolean {
  return Math.abs(a.lat - b.lat) < 1e-7 && Math.abs(a.lng - b.lng) < 1e-7;
}

function GeoPin({ geo, distanceMeters, geoFenceOk, informational = false }: { geo: VisibilityGeoRef; distanceMeters: number | null; geoFenceOk: boolean | null; informational?: boolean }) {
  if (!isGps(geo.value)) return <p className="text-xs text-gray-600">{geo.label}: no fix captured.</p>;
  // The dot mirrors the fence verdict: green = in fence, red = outside, grey = unverifiable
  // (it used to be red unconditionally, which read as "problem" on in-fence captures).
  // An informational pin (not the fenced fix) carries NO verdict → no dot at all.
  const dot = informational ? null : geoFenceOk === true ? 'bg-green-500' : geoFenceOk === false ? 'bg-red-500' : 'bg-gray-400';
  const cap = geo.value;
  const osm = `https://www.openstreetmap.org/?mlat=${cap.lat}&mlon=${cap.lng}#map=17/${cap.lat}/${cap.lng}`;
  const dist = distanceMeters != null
    ? (distanceMeters >= 1000 ? `${(distanceMeters / 1000).toFixed(1)} km` : `${Math.round(distanceMeters)} m`)
    : null;
  return (
    <div className="border border-gray-200 rounded-lg overflow-hidden">
      <div className="px-3 py-2 bg-gray-50 border-b border-gray-100 flex items-center justify-between">
        <span className="text-xs font-medium text-gray-700 flex items-center gap-1"><MapPin className="w-3.5 h-3.5 text-gray-500" aria-hidden />{geo.label}</span>
        <a href={osm} target="_blank" rel="noopener noreferrer" className="text-[10px] text-[var(--brand-primary)] hover:underline flex items-center gap-0.5">Map <ExternalLink className="w-2.5 h-2.5" /></a>
      </div>
      <div className="px-3 py-2 text-[11px] text-gray-600 space-y-0.5">
        <p>{dot && <span className={`inline-block w-2 h-2 rounded-full mr-1 ${dot}`} aria-hidden data-testid={`geo-pin-dot-${geo.fieldId}`} />}Captured: {cap.lat.toFixed(6)}, {cap.lng.toFixed(6)}{cap.accuracy != null ? ` (±${Math.round(cap.accuracy)}m)` : ''}</p>
        {dist != null && <p className="text-gray-600">{dist} from the outlet&apos;s registered location</p>}
      </div>
    </div>
  );
}

export default VisibilityCaptureQueue;
