'use client';

/**
 * VisibilityAuditDrawer — the review drawer of the client Visibility Audit (/admin/visibility-audit; Visibility
 * campaigns, VISIBILITY-CAMPAIGNS-DESIGN.md "Review"). Reads GET /api/visibility/audit/captures/:id and acts through
 * approve / reject / hold. What THIS caller may do comes from the server (canApprove / canReject / canHold +
 * readOnlyReason) — the drawer never decides permissions itself:
 *   - Visibility Auditor (MIS user + grant): approve / reject / put on hold a pending capture; a held one is read-only
 *     ("On hold — waiting for head office").
 *   - Head office (CLIENT_ADMIN) / assumed Gifsy: decide pending AND held captures (a decision clears the hold).
 *
 * Shows: photos (auth-gated audit media), each photo's own geotag + fence verdict, the capture's geo-fence verdict,
 * the form answers (labels from the capture's form version — API fieldLabels), for a CAMPAIGN capture the campaign's
 * rep instructions + reference images (a STANDING capture — `campaign` null — has no such block), the hold (who / when / why) and the review history (who decided, in what role, when).
 *
 * Races: one decision at a time (buttons disabled + a ref guard against a double click). A decision refused because
 * someone else already decided / held it (409, "already been reviewed", "already on hold", held-for-auditor) re-reads
 * the capture and says so plainly. Every server warning (e.g. "the rep can no longer re-take it") is shown loudly.
 * Keyboard: Radix dialog (focus moves in, Tab is trapped, Escape closes, focus returns to the row's Review button —
 * or the queue heading when the row left the list; the queue owns that via onCloseAutoFocus). After every decision
 * focus moves to the result line (the drawer stays on the same capture; it does not advance).
 * Typed text is never dropped silently: the close button, Escape and the backdrop ask "Discard what you typed?" while
 * a reject / hold form holds a reason or note.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import { CheckCircle2, Copy, History, Loader2, MapPin, PauseCircle, X, XCircle } from 'lucide-react';
import {
  actorLine,
  HOLD_REASON_MAX,
  isStaleDecision,
  mediaSrc,
  monthLabel,
  REJECT_DETAIL_MAX,
  visibilityAuditApi,
  type AuditCaptureDetail,
  type AuditMedia,
  type AuditReviewState,
} from '@/lib/visibility-audit';
import {
  VISIBILITY_REJECT_REASON_CODES,
  VISIBILITY_REJECT_REASON_LABELS,
  type VisibilityRejectReasonCode,
} from '@/lib/visibility-types';
import { formatISTDateTime } from '@/lib/ist-date';
import { formatCampaignCount, formatDuplicateWhere } from '@/lib/visibility-campaigns-shared';

export const STATE_STYLE: Record<AuditReviewState, string> = {
  PENDING: 'bg-amber-100 text-amber-800',
  ON_HOLD: 'bg-purple-100 text-purple-800',
  APPROVED: 'bg-green-100 text-green-800',
  REJECTED: 'bg-red-100 text-red-700',
  CHANGES_REQUESTED: 'bg-orange-100 text-orange-800',
};

/** Shown before a reject once the capture's month has ended (the server returns the same warning after). */
export const REJECT_FINAL_NOTE = 'The month for this capture has ended — the rep can no longer re-take it.';
export const REJECT_RETAKE_NOTE = 'The rep will be asked to take the photos again (they can re-take them until the month ends).';
export const STALE_PREFIX = 'Someone else has already acted on this capture — showing the latest.';

export function GeoFenceBadge({ ok }: { ok: boolean | null }) {
  if (ok === true) return <span className="text-xs px-2 py-0.5 rounded-full font-medium bg-green-50 text-green-700 border border-green-200">In fence</span>;
  if (ok === false) return <span className="text-xs px-2 py-0.5 rounded-full font-medium bg-red-50 text-red-700 border border-red-200">Outside fence</span>;
  return <span className="text-xs px-2 py-0.5 rounded-full font-medium bg-amber-50 text-amber-800 border border-amber-200">Unverifiable</span>;
}

function PhotoFence({ status }: { status: NonNullable<AuditMedia['fenceStatus']> }) {
  const words = status === 'inside' ? 'In fence' : status === 'outside' ? 'Outside fence' : 'Unverifiable';
  const cls =
    status === 'inside'
      ? 'bg-green-50 text-green-700 border-green-200'
      : status === 'outside'
        ? 'bg-red-50 text-red-700 border-red-200'
        : 'bg-amber-50 text-amber-800 border-amber-200';
  return <span className={`px-1.5 py-0.5 rounded-full border text-[11px] font-medium ${cls}`}>{words}</span>;
}

/** Metres as the Gifsy review shows them: "34 m" / "1.2 km". */
export function formatDistance(m: number): string {
  return m >= 1000 ? `${(m / 1000).toFixed(1)} km` : `${Math.round(m)} m`;
}

/** "Taken 34 m from the outlet (±20 m)" — null when the fence gave no distance (no outlet location / fence off). */
export function distanceLine(distanceMeters: number | null | undefined, accuracy: number | null | undefined): string | null {
  if (distanceMeters == null || !Number.isFinite(distanceMeters)) return null;
  const acc = accuracy != null && Number.isFinite(accuracy) ? ` (±${Math.round(accuracy)} m)` : '';
  return `Taken ${formatDistance(distanceMeters)} from the outlet${acc}`;
}

function reasonLabel(code: string | null | undefined): string {
  if (!code) return '';
  return VISIBILITY_REJECT_REASON_LABELS[code as VisibilityRejectReasonCode] ?? code;
}

function isGps(v: unknown): v is { lat: number; lng: number; accuracy?: number } {
  return !!v && typeof v === 'object' && typeof (v as { lat?: unknown }).lat === 'number' && typeof (v as { lng?: unknown }).lng === 'number';
}

function formatAnswer(v: unknown): string {
  if (v === null || v === undefined || v === '') return '—';
  if (Array.isArray(v)) return v.length ? v.map((x) => (typeof x === 'object' ? JSON.stringify(x) : String(x))).join(', ') : '—';
  if (typeof v === 'boolean') return v ? 'Yes' : 'No';
  if (isGps(v)) return `${v.lat.toFixed(6)}, ${v.lng.toFixed(6)}${v.accuracy != null ? ` (±${Math.round(v.accuracy)} m)` : ''}`;
  if (typeof v === 'object') return JSON.stringify(v);
  return String(v);
}

type Mode = 'idle' | 'reject' | 'hold';
type Notice = { tone: 'ok' | 'warn' | 'bad'; text: string } | null;

export function VisibilityAuditDrawer({
  captureId,
  onClose,
  onChanged,
  onCloseAutoFocus,
}: {
  captureId: string;
  onClose: () => void;
  /** A decision landed (or a stale refusal showed newer state) → the queue re-reads quietly. */
  onChanged: () => void;
  /** Where focus goes when the drawer closes (Radix default: the element focused before it opened). */
  onCloseAutoFocus?: (e: Event) => void;
}) {
  const [detail, setDetail] = useState<AuditCaptureDetail | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const inFlight = useRef(false);
  const [mode, setMode] = useState<Mode>('idle');
  const [notice, setNotice] = useState<Notice>(null);
  const [reasonCode, setReasonCode] = useState<VisibilityRejectReasonCode | ''>('');
  const [rejectDetail, setRejectDetail] = useState('');
  const [holdReason, setHoldReason] = useState('');
  const [formError, setFormError] = useState<string | null>(null);
  /** "Discard what you typed?" — 'form' closes just the form, 'drawer' closes the drawer. */
  const [confirmDiscard, setConfirmDiscard] = useState<'form' | 'drawer' | null>(null);
  const noticeRef = useRef<HTMLDivElement>(null);
  const keepEditingRef = useRef<HTMLButtonElement>(null);
  const seq = useRef(0);

  /** A reject / hold form with something typed or chosen in it. */
  const dirty =
    (mode === 'reject' && (!!reasonCode || rejectDetail.trim() !== '')) || (mode === 'hold' && holdReason.trim() !== '');

  useEffect(() => {
    if (confirmDiscard) keepEditingRef.current?.focus();
  }, [confirmDiscard]);

  /** Close (X / backdrop / Escape with no form open): asks first when typed text would be lost. */
  const requestClose = () => {
    if (busy) return;
    if (dirty) {
      setConfirmDiscard('drawer');
      return;
    }
    onClose();
  };

  const load = useCallback(async () => {
    const mine = ++seq.current;
    const r = await visibilityAuditApi.get(captureId);
    if (mine !== seq.current) return null;
    setLoading(false);
    if (r.ok) {
      setLoadError(null);
      setDetail(r.data.capture);
      return r.data.capture;
    }
    setLoadError(r.message);
    return null;
  }, [captureId]);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- fetch on open (repo pattern)
    void load();
  }, [load]);

  useEffect(() => {
    if (notice) noticeRef.current?.focus();
  }, [notice]);

  const resetForms = () => {
    setMode('idle');
    setReasonCode('');
    setRejectDetail('');
    setHoldReason('');
    setFormError(null);
    setConfirmDiscard(null);
  };

  const discardConfirmed = () => {
    const what = confirmDiscard;
    resetForms();
    if (what === 'drawer') onClose();
  };

  /** Run one decision; never two at once, whatever the clicks. */
  const decide = async (
    run: () => ReturnType<typeof visibilityAuditApi.approve>,
    okText: (warnings: string[]) => string,
  ) => {
    if (inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    setNotice(null);
    try {
      const r = await run();
      if (r.ok) {
        const warnings = r.data.warnings ?? [];
        resetForms();
        await load();
        onChanged();
        setNotice(warnings.length ? { tone: 'warn', text: `${okText(warnings)} ${warnings.join(' ')}` } : { tone: 'ok', text: okText(warnings) });
      } else if (isStaleDecision(r)) {
        resetForms();
        await load();
        onChanged();
        setNotice({ tone: 'bad', text: `${STALE_PREFIX} ${r.message}` });
      } else {
        setNotice({ tone: 'bad', text: `Nothing was changed: ${r.message}` });
      }
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  };

  const expected = detail?.currentVersion;

  const approve = () => decide(() => visibilityAuditApi.approve(captureId, expected), (w) => (w.length ? 'Saved.' : 'Approved.'));

  const submitReject = () => {
    if (!reasonCode) {
      setFormError('Choose a reason for the rejection.');
      return;
    }
    const detailText = rejectDetail.trim();
    void decide(
      () => visibilityAuditApi.reject(captureId, { reasonCode, ...(detailText ? { reason: detailText } : {}), ...(expected !== undefined ? { expectedVersion: expected } : {}) }),
      (w) => (w.length ? 'Rejected.' : 'Rejected — the rep has been asked to take the photos again.'),
    );
  };

  const submitHold = () => {
    const text = holdReason.trim();
    if (!text) {
      setFormError('Please give a reason for putting this capture on hold.');
      return;
    }
    void decide(
      () => visibilityAuditApi.hold(captureId, { reason: text, ...(expected !== undefined ? { expectedVersion: expected } : {}) }),
      () => 'Put on hold — head office has been told and will decide it.',
    );
  };

  const mediaIds = new Set((detail?.media ?? []).map((m) => m.fieldId));
  const answers = Object.entries(detail?.formValues ?? {}).filter(([k]) => !mediaIds.has(k));
  /** One line per other capture (a capture sharing two photo hashes arrives twice) — first occurrence wins. */
  const dupes = (() => {
    const seen = new Set<string>();
    return (detail?.duplicateMatches ?? []).filter((d) => (seen.has(d.captureId) ? false : (seen.add(d.captureId), true)));
  })();
  const actionsVisible = !!detail &&(detail.canApprove || detail.canReject || detail.canHold);

  return (
    <Dialog.Root
      open
      onOpenChange={(o) => {
        if (!o) requestClose();
      }}
    >
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-50 bg-black/40" />
        <Dialog.Content
          className="fixed inset-y-0 right-0 z-50 flex w-full max-w-3xl flex-col bg-white shadow-2xl focus:outline-none"
          data-testid="audit-drawer"
          aria-describedby={undefined}
          onCloseAutoFocus={onCloseAutoFocus}
          onEscapeKeyDown={(e) => {
            // Escape: never while a decision is saving; with the discard question up it answers "keep editing"; with a
            // reject / hold form open it closes only that form — asking first when something was typed.
            if (busy) {
              e.preventDefault();
              return;
            }
            if (confirmDiscard) {
              e.preventDefault();
              setConfirmDiscard(null);
              return;
            }
            if (mode !== 'idle') {
              e.preventDefault();
              if (dirty) setConfirmDiscard('form');
              else resetForms();
            }
          }}
          onPointerDownOutside={(e) => {
            // Backdrop: never mid-save; typed text → ask first (the drawer stays open meanwhile).
            if (busy) {
              e.preventDefault();
              return;
            }
            if (dirty) {
              e.preventDefault();
              setConfirmDiscard('drawer');
            }
          }}
        >
          <header className="shrink-0 border-b border-gray-200 px-4 py-3 sm:px-6">
            <div className="flex items-start justify-between gap-3">
              <div className="min-w-0">
                <Dialog.Title className="text-base font-bold text-gray-900 sm:text-lg">
                  {detail ? `${detail.outletName || 'Outlet'} · ${detail.outletCode}` : 'Capture review'}
                </Dialog.Title>
                {detail && (
                  <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-gray-600">
                    <span className={`rounded-full px-2 py-0.5 font-medium ${STATE_STYLE[detail.reviewState]}`} data-testid="drawer-state">
                      {detail.reviewLabel}
                    </span>
                    {detail.campaignId ? (
                      <span data-testid="drawer-campaign">
                        Campaign <strong className="text-gray-800">{detail.campaignName}</strong>
                      </span>
                    ) : (
                      // A STANDING capture (the tenant's normal visibility scope) — server label, e.g. 'Standing'.
                      <span data-testid="drawer-campaign">
                        <strong className="text-gray-800">{detail.campaignName || 'Standing'}</strong> (no campaign)
                      </span>
                    )}
                    <span>{monthLabel(detail.month)}</span>
                    <span>
                      {detail.state || '—'} / {detail.zone || '—'}
                    </span>
                    <span>
                      Rep {detail.submittedBy?.name || '—'}
                      {detail.submittedBy?.employeeCode ? ` (${detail.submittedBy.employeeCode})` : ''}
                    </span>
                    <span>Sent {formatISTDateTime(detail.receivedAt)}</span>
                    <GeoFenceBadge ok={detail.geoFence?.geoFenceOk ?? detail.geoFenceOk} />
                    {distanceLine(detail.geoFence?.distanceMeters, detail.geoFence?.captureAccuracy) && (
                      <span data-testid="drawer-distance">
                        {distanceLine(detail.geoFence?.distanceMeters, detail.geoFence?.captureAccuracy)}
                      </span>
                    )}
                  </div>
                )}
              </div>
              <button
                type="button"
                disabled={busy}
                aria-label="Close"
                onClick={requestClose}
                className="shrink-0 rounded-lg p-1.5 text-gray-500 hover:bg-gray-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--brand-primary)] disabled:opacity-50"
              >
                <X className="h-5 w-5" aria-hidden />
              </button>
            </div>
          </header>

          <div className="flex-1 space-y-5 overflow-y-auto px-4 py-4 sm:px-6">
            {notice && (
              <div
                ref={noticeRef}
                tabIndex={-1}
                role={notice.tone === 'ok' ? 'status' : 'alert'}
                data-testid="drawer-notice"
                className={`rounded-lg border px-3 py-2 text-sm focus:outline-none ${
                  notice.tone === 'ok'
                    ? 'border-emerald-200 bg-emerald-50 text-emerald-800'
                    : notice.tone === 'warn'
                      ? 'border-amber-300 bg-amber-50 text-amber-900'
                      : 'border-red-200 bg-red-50 text-red-800'
                }`}
              >
                {notice.text}
              </div>
            )}

            {loading ? (
              <div className="flex items-center justify-center gap-2 py-16 text-sm text-gray-500" role="status" aria-live="polite" data-testid="drawer-loading">
                <Loader2 className="h-6 w-6 animate-spin text-gray-300" aria-hidden /> <span>Loading the capture…</span>
              </div>
            ) : !detail ? (
              <div role="alert" className="rounded-lg border border-red-200 bg-red-50 px-3 py-3 text-sm text-red-800">
                Couldn&apos;t load this capture: {loadError}
                <button type="button" className="ml-2 underline" onClick={() => { setLoading(true); void load(); }}>
                  Retry
                </button>
              </div>
            ) : (
              <>
                {loadError && (
                  <p role="alert" className="text-xs text-red-700">
                    Couldn&apos;t refresh this capture: {loadError} What you see may be out of date.
                  </p>
                )}

                {detail.hold && (
                  <div className="rounded-lg border border-purple-200 bg-purple-50 px-3 py-2 text-sm text-purple-900" data-testid="drawer-hold">
                    <p className="flex items-center gap-1.5 font-semibold">
                      <PauseCircle className="h-4 w-4" aria-hidden /> On hold
                    </p>
                    <p className="mt-0.5">Reason: {detail.hold.reason || '—'}</p>
                    <p className="mt-0.5 text-xs text-purple-800">
                      Put on hold by {actorLine(detail.hold.heldBy.name, detail.hold.heldBy.role)} on {formatISTDateTime(detail.hold.heldAt)}
                    </p>
                  </div>
                )}

                {detail.readOnlyReason && (
                  <p role="status" className="rounded-lg border border-gray-200 bg-gray-50 px-3 py-2 text-sm text-gray-700" data-testid="drawer-readonly">
                    {detail.readOnlyReason}
                  </p>
                )}

                {/* S7: Approve is not offered because a photo was already rejected — said, never a silently missing button. */}
                {detail.approveBlockedReason && (
                  <p role="status" className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-900" data-testid="drawer-approve-blocked">
                    {detail.approveBlockedReason}
                  </p>
                )}

                {/* Duplicate photo — WHERE it was used before (outlet · stream · month). Above the photos: decision-relevant. */}
                {dupes.length > 0 && (
                  <section
                    aria-labelledby="audit-duplicates"
                    data-testid="drawer-duplicates"
                    className="rounded-lg border border-amber-300 bg-amber-50 px-3 py-2 text-sm text-amber-900"
                  >
                    <h3 id="audit-duplicates" className="flex items-center gap-1.5 font-semibold">
                      <Copy className="h-4 w-4" aria-hidden /> Duplicate photo
                    </h3>
                    <ul className="mt-1 space-y-0.5 text-xs">
                      {dupes.map((d) => (
                        <li key={d.captureId} data-testid="drawer-duplicate-match">
                          Same photo as <strong>{formatDuplicateWhere(d)}</strong>
                        </li>
                      ))}
                    </ul>
                  </section>
                )}

                <section aria-labelledby="audit-photos">
                  <h3 id="audit-photos" className="mb-2 text-xs font-semibold text-gray-700">
                    Photos ({formatCampaignCount(detail.media.length)})
                  </h3>
                  {detail.media.length === 0 ? (
                    <p className="text-sm text-amber-800">This capture has no photos.</p>
                  ) : (
                    <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                      {detail.media.map((m) => {
                        const src = mediaSrc(m.url);
                        const label = m.label || m.fieldId;
                        return (
                          <figure key={m.fieldId + m.key} className="overflow-hidden rounded-lg border border-gray-200" data-testid={`audit-photo-${m.fieldId}`}>
                            <a href={src} target="_blank" rel="noopener noreferrer" aria-label={`Open ${label} full size`} className="block bg-gray-900/5">
                              {/* eslint-disable-next-line @next/next/no-img-element */}
                              <img src={src} alt={`${label} — ${detail.outletName || 'outlet'}`} className="h-64 w-full object-contain" />
                            </a>
                            <figcaption className="space-y-1 border-t border-gray-100 px-3 py-2 text-xs">
                              <p className="font-medium text-gray-800">{label}</p>
                              {(m.geo || m.fenceStatus) && (
                                <p className="flex flex-wrap items-center gap-2 text-[11px] text-gray-600">
                                  {m.geo && isGps(m.geo) && (
                                    <a
                                      href={`https://www.google.com/maps?q=${m.geo.lat},${m.geo.lng}`}
                                      target="_blank"
                                      rel="noopener noreferrer"
                                      className="inline-flex items-center gap-0.5 text-[var(--brand-primary)] hover:underline"
                                    >
                                      <MapPin className="h-3 w-3" aria-hidden />
                                      {m.geo.lat.toFixed(5)}, {m.geo.lng.toFixed(5)}
                                      <span className="sr-only"> (opens the map)</span>
                                    </a>
                                  )}
                                  {m.fenceStatus && <PhotoFence status={m.fenceStatus} />}
                                </p>
                              )}
                              {m.review?.status === 'REJECTED' && (
                                <p className="text-red-700">
                                  Photo rejected{m.review.reasonCode ? ` · ${reasonLabel(m.review.reasonCode)}` : ''}
                                  {m.review.reason ? ` — ${m.review.reason}` : ''}
                                </p>
                              )}
                              {m.review?.status === 'APPROVED' && <p className="text-green-700">Photo approved</p>}
                            </figcaption>
                          </figure>
                        );
                      })}
                    </div>
                  )}
                  <p className="mt-2 text-[11px] text-gray-500">
                    In fence = taken within the outlet&apos;s allowed radius. Outside fence = taken too far away. Unverifiable = the phone
                    couldn&apos;t confirm where it was taken.
                  </p>
                </section>

                <section aria-labelledby="audit-answers">
                  <h3 id="audit-answers" className="mb-2 text-xs font-semibold text-gray-700">
                    Form answers <span className="font-normal text-gray-500">({detail.campaign ? 'campaign form' : 'form'} v{detail.formVersion})</span>
                  </h3>
                  {answers.length === 0 ? (
                    <p className="text-xs text-gray-600">No answers other than photos.</p>
                  ) : (
                    <dl className="space-y-1.5" data-testid="audit-answers">
                      {answers.map(([k, v]) => (
                        <div key={k} className="flex justify-between gap-3 text-xs">
                          <dt className={detail.fieldLabels[k] ? 'text-gray-600' : 'font-mono text-gray-600'}>{detail.fieldLabels[k] ?? k}</dt>
                          <dd className="break-words text-right font-medium text-gray-900">
                            {formatAnswer(v)}
                            {(() => {
                              const own = detail.geo?.find((g) => g.fieldId === k)?.ownDistanceMeters;
                              return own != null ? <span className="ml-1 font-normal text-gray-600">· {formatDistance(own)} from the outlet</span> : null;
                            })()}
                          </dd>
                        </div>
                      ))}
                    </dl>
                  )}
                </section>

                {/* Campaign instructions + reference images — campaign captures only (a standing capture has none). */}
                {detail.campaign && (detail.campaign.instructions || (detail.campaign.sampleImageUrls?.length ?? 0) > 0) && (
                  <section aria-labelledby="audit-campaign" data-testid="drawer-campaign-brief">
                    <h3 id="audit-campaign" className="mb-2 text-xs font-semibold text-gray-700">
                      What the rep was asked to photograph
                    </h3>
                    {detail.campaign.instructions && <p className="whitespace-pre-wrap text-xs text-gray-700">{detail.campaign.instructions}</p>}
                    {(detail.campaign.sampleImageUrls?.length ?? 0) > 0 && (
                      <ul className="mt-2 flex flex-wrap gap-2" aria-label="Reference images">
                        {detail.campaign.sampleImageUrls.map((u, i) => (
                          <li key={u}>
                            <a href={mediaSrc(u)} target="_blank" rel="noopener noreferrer" aria-label={`Open reference image ${i + 1}`} className="block h-20 w-20 overflow-hidden rounded-md border border-gray-200">
                              {/* eslint-disable-next-line @next/next/no-img-element */}
                              <img src={mediaSrc(u)} alt={`Reference image ${i + 1}`} className="h-full w-full object-cover" />
                            </a>
                          </li>
                        ))}
                      </ul>
                    )}
                  </section>
                )}

                <section aria-labelledby="audit-history">
                  <h3 id="audit-history" className="mb-2 text-xs font-semibold text-gray-700">
                    Review history ({formatCampaignCount(detail.reviewHistory.length)})
                  </h3>
                  {detail.reviewHistory.length === 0 ? (
                    <p className="text-xs text-gray-600">Nothing yet.</p>
                  ) : (
                    <ol className="space-y-2" data-testid="audit-history">
                      {detail.reviewHistory.map((e) => (
                        <li key={e.id} className="flex items-start gap-2 text-xs">
                          <History className="mt-0.5 h-3.5 w-3.5 shrink-0 text-gray-400" aria-hidden />
                          <div className="min-w-0">
                            <p className="text-gray-800">
                              <span className="font-medium">{actorLine(e.actorName, e.actorRole)}</span> · {e.actionLabel}
                            </p>
                            {(e.reasonCode || e.reason) && (
                              <p className="text-gray-600">
                                {reasonLabel(e.reasonCode)}
                                {e.reasonCode && e.reason ? ' — ' : ''}
                                {e.reason ?? ''}
                              </p>
                            )}
                            <p className="text-gray-500">{formatISTDateTime(e.createdAt)}</p>
                          </div>
                        </li>
                      ))}
                    </ol>
                  )}
                </section>
              </>
            )}
          </div>

          {actionsVisible && detail && (
            <footer className="shrink-0 space-y-3 border-t border-gray-200 px-4 py-3 sm:px-6" data-testid="audit-actions">
              {confirmDiscard && (
                <div
                  role="alert"
                  data-testid="drawer-discard-confirm"
                  className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-amber-300 bg-amber-50 px-3 py-2 text-sm text-amber-900"
                >
                  <span>
                    Discard what you typed?{' '}
                    {confirmDiscard === 'drawer' ? 'Closing the review loses the reason and note.' : 'Closing the form loses the reason and note.'}
                  </span>
                  <span className="flex gap-2">
                    <button
                      ref={keepEditingRef}
                      type="button"
                      onClick={() => setConfirmDiscard(null)}
                      className="rounded-lg border border-amber-300 bg-white px-3 py-1 text-sm font-medium text-amber-900 hover:bg-amber-100"
                    >
                      Keep editing
                    </button>
                    <button
                      type="button"
                      onClick={discardConfirmed}
                      className="rounded-lg bg-red-600 px-3 py-1 text-sm font-medium text-white hover:bg-red-700"
                    >
                      Discard
                    </button>
                  </span>
                </div>
              )}
              {mode === 'reject' ? (
                <div className="space-y-2">
                  <label htmlFor="audit-reject-code" className="block text-xs font-medium text-gray-700">
                    Reason for rejecting (required)
                  </label>
                  <select
                    id="audit-reject-code"
                    value={reasonCode}
                    onChange={(e) => {
                      setReasonCode(e.target.value as VisibilityRejectReasonCode | '');
                      setFormError(null);
                    }}
                    aria-invalid={formError != null && !reasonCode}
                    aria-describedby="audit-reject-note"
                    className="w-full rounded-lg border border-gray-300 px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-red-400"
                  >
                    <option value="">Choose a reason…</option>
                    {VISIBILITY_REJECT_REASON_CODES.map((c) => (
                      <option key={c} value={c}>
                        {VISIBILITY_REJECT_REASON_LABELS[c]}
                      </option>
                    ))}
                  </select>
                  <label htmlFor="audit-reject-detail" className="block text-xs font-medium text-gray-700">
                    Note for the rep (optional)
                  </label>
                  <textarea
                    id="audit-reject-detail"
                    value={rejectDetail}
                    maxLength={REJECT_DETAIL_MAX}
                    onChange={(e) => setRejectDetail(e.target.value)}
                    rows={2}
                    className="w-full resize-none rounded-lg border border-gray-300 px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-red-400"
                  />
                  <p id="audit-reject-note" className={`text-xs ${detail.monthEnded ? 'font-medium text-amber-800' : 'text-gray-600'}`} data-testid="audit-reject-note">
                    {detail.monthEnded ? REJECT_FINAL_NOTE : REJECT_RETAKE_NOTE}
                  </p>
                  {formError && (
                    <p role="alert" className="text-xs text-red-700">
                      {formError}
                    </p>
                  )}
                  <div className="flex justify-end gap-2">
                    <button type="button" onClick={resetForms} disabled={busy} className="rounded-lg border border-gray-200 px-3 py-1.5 text-sm text-gray-700 hover:bg-gray-50 disabled:opacity-60">
                      Cancel
                    </button>
                    <button
                      type="button"
                      onClick={submitReject}
                      disabled={busy}
                      className="flex items-center gap-1.5 rounded-lg bg-red-600 px-3 py-1.5 text-sm font-medium text-white hover:bg-red-700 disabled:opacity-60"
                    >
                      {busy ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden /> : <XCircle className="h-4 w-4" aria-hidden />} Reject capture
                    </button>
                  </div>
                </div>
              ) : mode === 'hold' ? (
                <div className="space-y-2">
                  <label htmlFor="audit-hold-reason" className="block text-xs font-medium text-gray-700">
                    Why put it on hold? (required)
                  </label>
                  <textarea
                    id="audit-hold-reason"
                    value={holdReason}
                    maxLength={HOLD_REASON_MAX}
                    onChange={(e) => {
                      setHoldReason(e.target.value);
                      setFormError(null);
                    }}
                    rows={3}
                    aria-invalid={formError != null && !holdReason.trim()}
                    aria-describedby="audit-hold-note"
                    className="w-full resize-none rounded-lg border border-gray-300 px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-purple-400"
                  />
                  <p id="audit-hold-note" className="text-xs text-gray-600">
                    Head office will be told and will approve or reject it. While it is on hold a Visibility Auditor can only view it.{' '}
                    {holdReason.length}/{HOLD_REASON_MAX}
                  </p>
                  {formError && (
                    <p role="alert" className="text-xs text-red-700">
                      {formError}
                    </p>
                  )}
                  <div className="flex justify-end gap-2">
                    <button type="button" onClick={resetForms} disabled={busy} className="rounded-lg border border-gray-200 px-3 py-1.5 text-sm text-gray-700 hover:bg-gray-50 disabled:opacity-60">
                      Cancel
                    </button>
                    <button
                      type="button"
                      onClick={submitHold}
                      disabled={busy}
                      className="flex items-center gap-1.5 rounded-lg bg-purple-700 px-3 py-1.5 text-sm font-medium text-white hover:bg-purple-800 disabled:opacity-60"
                    >
                      {busy ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden /> : <PauseCircle className="h-4 w-4" aria-hidden />} Put on hold
                    </button>
                  </div>
                </div>
              ) : (
                <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
                  {detail.canHold && (
                    <button
                      type="button"
                      onClick={() => { setNotice(null); setMode('hold'); }}
                      disabled={busy}
                      className="flex items-center justify-center gap-2 rounded-lg border border-purple-200 px-4 py-2 text-sm font-semibold text-purple-800 hover:bg-purple-50 disabled:opacity-60"
                    >
                      <PauseCircle className="h-4 w-4" aria-hidden /> Put on hold
                    </button>
                  )}
                  {detail.canReject && (
                    <button
                      type="button"
                      onClick={() => { setNotice(null); setMode('reject'); }}
                      disabled={busy}
                      className="flex items-center justify-center gap-2 rounded-lg border border-red-200 px-4 py-2 text-sm font-semibold text-red-700 hover:bg-red-50 disabled:opacity-60"
                    >
                      <XCircle className="h-4 w-4" aria-hidden /> Reject
                    </button>
                  )}
                  {detail.canApprove && (
                    <button
                      type="button"
                      onClick={() => void approve()}
                      disabled={busy}
                      className="flex items-center justify-center gap-2 rounded-lg bg-green-600 px-4 py-2 text-sm font-semibold text-white hover:bg-green-700 disabled:opacity-60"
                    >
                      {busy ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden /> : <CheckCircle2 className="h-4 w-4" aria-hidden />} Approve
                    </button>
                  )}
                </div>
              )}
            </footer>
          )}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

export default VisibilityAuditDrawer;
