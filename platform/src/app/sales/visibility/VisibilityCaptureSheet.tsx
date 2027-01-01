'use client';

/**
 * VisibilityCaptureSheet — the SALES POSM photo-capture bottom sheet
 * (VISIBILITY-POSM-DESIGN.md §5 / D9 / D10 / D11).
 *
 * Cloned-and-adapted from `sales/tasks/SchemeEnrollSheet.tsx` — it does NOT import
 * from or depend on the scheme feature. Unlike the scheme sheet (which picks a target
 * first), the outlet + window are already chosen by the list, so this sheet is a plain
 * form → submit → read-back:
 *   1. loads the tenant's ACTIVE capture form schema,
 *   2. renders the SHARED `VisibilityCaptureForm` (mode SALES — it owns camera / GPS /
 *      compression / client validation),
 *   3. on submit calls `visibilityApi.submitCapture` for a fresh window, or
 *      `visibilityApi.resubmitCapture` when re-capturing a REJECTED window (D11),
 *   4. surfaces the server geo-fence BLOCK clearly (D10), any non-blocking flags
 *      (late / geo-unverifiable / duplicate), and a success read-back.
 *
 * FORM-SCHEMA READ: the sheet fetches the schema via `visibilityApi.getSalesForm()`
 * (the sales-reachable `GET /v1/visibility/sales/form` — GIFSY still owns AUTHORING via
 * the admin-only `GET /form`, but sales can READ the active form here). Three outcomes
 * are kept distinct so an outage never masquerades as "nothing configured":
 *   - the load REJECTS or returns `success:false` → a retryable ERROR state (with a
 *     "Retry" button that re-invokes the load),
 *   - `success:true` with a null/empty form  → a "No capture form configured yet" state,
 *   - `success:true` with a real schema       → the capture form.
 */

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  X, CheckCircle2, Loader2, AlertTriangle, MapPin, Camera, Info, RefreshCw,
} from 'lucide-react';
import { visibilityApi } from '@/lib/visibility';
import {
  isResubmitCapture,
  isChangesRequested,
  rejectedPhotoFieldIds,
  salesRowCampaignId,
  salesRowKey,
  visibilityRejectionText,
  VISIBILITY_NO_REASON,
  type CaptureUiState,
  type SalesEligibleOutlet,
  type VisibilityFormSchema,
  type SubmitCaptureResult,
} from '@/lib/visibility-types';
import { VisibilityCaptureForm } from '@/components/visibility/VisibilityCaptureForm';
import { useTenantFeatures } from '@/lib/tenant-features';
import { usePreciseGpsPreWarm } from '@/lib/use-precise-gps';
import { useLocationGate } from '@/lib/use-location-gate';
import { LocationGatePanel } from '@/components/location/LocationGatePanel';
import { SETTINGS_FAILED_LOCATION_NOTE, useLocationSetting } from '@/lib/use-location-setting';
import { distanceFromOutletLabel } from '@/lib/geo-distance';
import {
  fetchSalesOutletGuide, readGuideEnabledState, GUIDE_LOAD_FAILED_MESSAGE, type SalesGuideResult,
} from '@/lib/visibility-sales-guide';
import { getSalesMe } from '@/lib/cached-reads';
import { GuideRepNotice, guideShownFieldIds } from '@/components/visibility/GuideExpectation';
import { istMonthKey } from '@/lib/ist-date';
import { useLastCapturePhotos } from '@/components/visibility/RecapturePhotos';
import { useGifsySettings } from '@/lib/gifsy-settings';
import { isCampaignsOnFor } from '@/lib/visibility-campaigns-gate';
import { hasCampaignKey, type CampaignAwareOutlet } from '@/lib/visibility-campaign-capture';
import { SalesCampaignCard } from '@/components/visibility/SalesCampaignCard';

/** Human labels for the non-blocking server flags surfaced on a successful capture. */
const FLAG_LABELS: Record<string, string> = {
  LATE: 'Captured late — this window had already closed.',
  GEO_UNVERIFIABLE: 'Location could not be verified — your reviewer will check it.',
};

/**
 * Server flags NOT shown to the rep (owner 2026-11-28: reps never see phone-accuracy talk — they read it as the
 * distance from the outlet). The flag is still stored on the capture and shown to reviewers on the admin side.
 */
const REP_HIDDEN_FLAGS: ReadonlySet<string> = new Set(['LOW_ACCURACY']);

function flagLabel(flag: string): string {
  return FLAG_LABELS[flag] ?? flag.replace(/_/g, ' ').toLowerCase();
}

type View = 'form' | 'success';

type GuideState = { outletId: string; attempt: number; result: SalesGuideResult };

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
/** '2026-12' -> 'Dec 2026' (anything else unchanged). */
function guideMonthLabel(m: string): string {
  const x = /^(\d{4})-(\d{2})$/.exec(m);
  const i = x ? Number(x[2]) - 1 : -1;
  return x && i >= 0 && i < 12 ? `${MONTHS[i]} ${x[1]}` : m;
}

/**
 * VISIBILITY GUIDE (display only — D1/D2): the rep's guide for this outlet (current IST month — re-fetched each time
 * the sheet opens). D2a (owner 2026-12-09): no top "What to photograph this month" card — each camera field shows its
 * own "Expected: …" line + image + the campaign that can replace THAT photo; above the form only `GuideRepNotice`
 * (what no field can carry) + the loading / failure / "Guide updated" lines. Keyed on the outlet: switching outlet mid-fetch discards the old
 * answer (it can never show on another outlet). `result` null = loading. Never blocks the capture form.
 * Gated on /api/sales/me `visibilityGuideEnabled` (session-cached): `false` → NO guide request, nothing rendered;
 * `true` or absent (older API) / failed read → fetch as before.
 */
const GUIDE_OFF: SalesGuideResult = { kind: 'none' };

/**
 * The rep's guide + D-F6 month rollover: the guide is for the IST month it was fetched in. When the page comes back
 * (visibilitychange -> visible, window focus) or right before a submit, a guide whose month is no longer the current
 * IST month is re-fetched SILENTLY (the old card stays until the new answer lands) and the card then says
 * "Guide updated for <Mon YYYY>". Never blocks the capture.
 */
function useSalesOutletGuide(outletId: string) {
  const [attempt, setAttempt] = useState(0);
  const [state, setState] = useState<GuideState | null>(null);
  /** Silent re-fetch counter (month rollover) — unlike `attempt`, it does not blank the card while loading. */
  const [refresh, setRefresh] = useState(0);
  /** The month the card was updated to by a rollover re-fetch (shown as "Guide updated for …"). */
  const [updatedFor, setUpdatedFor] = useState<string | null>(null);
  // null = still reading sales/me; false = the flag said off; true = fetch the guide.
  const [shouldFetch, setShouldFetch] = useState<boolean | null>(null);
  useEffect(() => {
    let live = true;
    Promise.resolve()
      .then(() => getSalesMe())
      // Audit r2: absent key / false → off (no request, no wait); true / null / a failed read → ask the guide route.
      .then((env) => { if (live) setShouldFetch(readGuideEnabledState(env) !== 'off'); })
      .catch(() => { if (live) setShouldFetch(true); });
    return () => { live = false; };
  }, []);
  useEffect(() => {
    if (shouldFetch !== true) return;
    let live = true; // an answer for a previous outlet / attempt (or after close) is dropped
    Promise.resolve()
      .then(() => fetchSalesOutletGuide(outletId))
      .then((r) => { if (live) setState({ outletId, attempt, result: r }); })
      .catch(() => {
        if (live) setState({ outletId, attempt, result: { kind: 'error', error: GUIDE_LOAD_FAILED_MESSAGE } });
      });
    return () => { live = false; };
  }, [outletId, attempt, shouldFetch]);
  // Only THIS outlet's answer for THIS attempt counts; anything else reads as loading (null).
  const fetched = state && state.outletId === outletId && state.attempt === attempt ? state.result : null;
  const result = shouldFetch === false ? GUIDE_OFF : fetched;
  const retry = useCallback(() => { setUpdatedFor(null); setAttempt((a) => a + 1); }, []);
  const shownMonth = fetched?.kind === 'ok' ? fetched.guide.month : null;

  // D-F6 — silent re-fetch for a month rollover. Only a SUCCESSFUL answer replaces the card.
  useEffect(() => {
    if (refresh === 0 || shouldFetch !== true) return;
    let live = true;
    const before = shownMonth;
    Promise.resolve()
      .then(() => fetchSalesOutletGuide(outletId))
      .then((r) => {
        if (!live || r.kind !== 'ok') return;
        setState({ outletId, attempt, result: r });
        if (r.guide.month && r.guide.month !== before) setUpdatedFor(r.guide.month);
      })
      .catch(() => undefined); // the card keeps the guide it has; the next focus / submit checks again
    return () => { live = false; };
    // Only a new `refresh` tick starts this (the other values are read at that moment).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [refresh]);
  const shownMonthRef = useRef<string | null>(null);
  shownMonthRef.current = shownMonth;
  /** Re-fetch when the shown guide is for another month than the current IST month (a cheap no-op otherwise). */
  const recheckMonth = useCallback(() => {
    const m = shownMonthRef.current;
    if (m && m !== istMonthKey(new Date())) setRefresh((n) => n + 1);
  }, []);
  useEffect(() => {
    const onVisible = () => { if (document.visibilityState === 'visible') recheckMonth(); };
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('focus', recheckMonth);
    return () => {
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('focus', recheckMonth);
    };
  }, [recheckMonth]);
  // A note for another outlet / an older answer never shows.
  const updatedNote = updatedFor && shownMonth === updatedFor ? updatedFor : null;

  // While the flag is still being read nothing shows (a guide-off client never sees a loading line).
  // Settled = the sheet may show the form: the guide is off, or its first answer (ok / none / error) is in.
  const settled = shouldFetch === false || (shouldFetch === true && result !== null);
  return { result, retry, checking: shouldFetch === null, settled, recheckMonth, updatedNote };
}

/**
 * Audit r2 — the form waits at most this long for the guide; then it shows anyway (the guide, if it lands later, fills
 * the boxes — rare; a deliberate Retry may do the same).
 */
export const GUIDE_WAIT_CAP_MS = 4000;

/**
 * D2a (audit r2) — the guide lines ABOVE the form: failure (+ Retry, never blank), "Guide updated for …", and the guide
 * notice (what no camera field carries). Static once the form is shown (the form waits for the guide to settle).
 */
function SalesGuideNotice({ result, onRetry, updatedNote, shownFieldIds }: {
  result: SalesGuideResult | null; onRetry: () => void; updatedNote?: string | null; shownFieldIds: string[];
}) {
  if (!result || result.kind === 'none') return null;
  if (result.kind === 'error') {
    return (
      <div role="alert" data-testid="guide-card-error" className="mb-4 flex items-center gap-2 rounded-xl border border-amber-200 bg-amber-50 px-3 py-2.5 text-xs text-amber-800">
        <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-amber-500" aria-hidden />
        <span className="min-w-0">
          {GUIDE_LOAD_FAILED_MESSAGE}
          {/* The server's own reason (e.g. "This outlet is not within your team.") — never swallowed. */}
          {result.error && result.error !== GUIDE_LOAD_FAILED_MESSAGE ? ` — ${result.error}` : ''}
        </span>
        <span aria-hidden className="text-amber-400">·</span>
        <button
          type="button"
          onClick={onRetry}
          aria-label="Retry loading the guide"
          className="ml-auto inline-flex items-center gap-1 shrink-0 rounded-lg px-2 py-1 font-semibold text-[var(--brand-primary)] hover:bg-white/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--brand-primary)]"
        >
          <RefreshCw className="h-3.5 w-3.5" aria-hidden /> Retry
        </button>
      </div>
    );
  }
  return (
    <>
      {updatedNote && (
        <p role="status" data-testid="guide-card-updated" className="mb-2 text-xs font-medium text-[var(--brand-primary)]">
          Guide updated for {guideMonthLabel(updatedNote)}
        </p>
      )}
      <GuideRepNotice guide={result.guide} shownFieldIds={shownFieldIds} />
    </>
  );
}

export function VisibilityCaptureSheet({
  outlet,
  onCaptured,
  onClose,
}: {
  /** On a visibility campaigns tenant the row also carries its live `campaign` (see lib/visibility-campaign-capture). */
  outlet: SalesEligibleOutlet | CampaignAwareOutlet;
  /**
   * Called after a successful submit so the list can reflect the new window state. The key is the row's stream key
   * (`salesRowKey` — the outletId for Bajaj / standing rows, `${outletId}:${campaignId}` for a campaign row).
   */
  onCaptured: (rowKey: string, state: CaptureUiState) => void;
  onClose: () => void;
}) {
  const [view, setView] = useState<View>('form');
  // VISIBILITY CAMPAIGNS (switch on only): each campaign has its own photo form, so the form is asked for THIS outlet
  // (the server answers with the outlet's live campaign form when it is in one, else the tenant form for a standing
  // outlet — the one submit validates against). The row carries the
  // `campaign` key only on a campaigns tenant; the settings switch covers a row loaded just before it was turned on.
  // Every other tenant (Bajaj): campaignMode false → exactly the form request and screens of before.
  const campaignsSwitch = isCampaignsOnFor(useGifsySettings());
  const campaignMode = hasCampaignKey(outlet) || campaignsSwitch;
  const campaign = (outlet as CampaignAwareOutlet).campaign ?? null;
  // TWO CAPTURE STREAMS (owner 2027-01-01): a campaign row carries its `campaignId` — the form read + the fresh submit
  // name that campaign's stream. Standing rows / Bajaj: undefined → no campaignId is ever sent (the requests of before).
  const streamCampaignId = salesRowCampaignId(outlet);
  const rowKey = salesRowKey(outlet);
  // Geo-fence tenants (Bajaj, features.outletMasterGeo) use the timed high-accuracy acquire for
  // each photo's GPS fix; every other tenant (Deoleo) keeps the single getCurrentPosition call.
  const { features, loading: featuresLoading, error: featuresError, serverSkewMs, refetchClock } = useTenantFeatures('/api/sales/me', { clock: true });
  const preciseGps = features.outletMasterGeo;
  // LOCATION GATE (features.requireLocation; docs/plans/LOCATION-GATE.md). DEFAULT ON for every tenant (owner
  // 2026-11-21); explicit false (console emergency off) → the hook does nothing. ON → the capture form stays hidden
  // behind the location guide until location is allowed AND a fix arrives; submit re-checks first. The form stays
  // MOUNTED while hidden, so photos already taken are kept. OFF only when the setting LOADED as an explicit false: a
  // settings-load failure → ON + "location may be required" note; while loading → ON (camera held ≤ 5 s) unless the
  // last-known freshly-loaded value is false. The form is told requireLocation unless the LOADED value is off.
  const locationSetting = useLocationSetting(features.requireLocation, featuresLoading, featuresError);
  const locationGate = useLocationGate(locationSetting.gateEnabled, { serverSkewMs, recheckClock: refetchClock });
  // PRE-WARM: start the high-accuracy GPS watch as soon as the sheet opens (geo-fence tenants
  // only) so a precise fix is usually already in hand when the rep captures a photo.
  const gpsWatch = usePreciseGpsPreWarm(preciseGps);
  // undefined = loading; null = no form configured; schema = loaded. A load ERROR is
  // tracked SEPARATELY (`loadError`) so an outage is never shown as "nothing configured".
  const [schema, setSchema] = useState<VisibilityFormSchema | null | undefined>(undefined);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [result, setResult] = useState<SubmitCaptureResult | null>(null);
  // The non-blocking flags the rep sees (accuracy flags stay reviewer-only).
  const repFlags = (result?.flags ?? []).filter((f) => !REP_HIDDEN_FLAGS.has(f));
  // The success screen shows the distance the FENCE DECISION used (server `fenceDecisionDistanceMeters`, whole metres)
  // — never the stored informational `distanceMeters`, which the location gate may point at another fix. An accepted
  // capture never reads "outside": a decision distance above the radius (should be impossible) shows nothing.
  const successDistanceLabel =
    result && typeof result.fenceDecisionDistanceMeters === 'number' && typeof result.fenceRadiusMeters === 'number'
      ? distanceFromOutletLabel(result.fenceDecisionDistanceMeters, result.fenceRadiusMeters)
      : null;
  const successDistance = successDistanceLabel && !successDistanceLabel.outside ? successDistanceLabel : null;

  // A REJECTED / CHANGES_REQUESTED capture is re-captured through the resubmit endpoint
  // (D11); anything else is a fresh submit. Keyed on STATUS (not windowState) so a
  // rejected-then-late capture still resubmits instead of colliding on the window-unique
  // row (M3).
  const isResubmit = isResubmitCapture(outlet);

  // PARTIAL re-capture: a CHANGES_REQUESTED capture with per-photo review detail — the rep
  // re-shoots only the flagged photos. Needs the backend to surface `photoReviews` with ≥1
  // REJECTED photo on the outlet row; without it we fall back to a full re-capture.
  const changesRequested = isChangesRequested(outlet);
  const isPartial = changesRequested && rejectedPhotoFieldIds(outlet.photoReviews).length > 0;
  // Owner 2026-12-10 (every client): the partial re-capture shows the kept (approved) photos and each flagged photo as
  // thumbnails — loaded once when the sheet opens, in parallel with the form + guide; never blocks the capture.
  const lastPhotos = useLastCapturePhotos(outlet.captureId, isPartial);
  // Previous attempts (owner 2026-12-22): per flagged photo, how many earlier photos it had this window (list payload —
  // only present when the caller may view this capture). None → the sheet shows no history section.
  const previousAttempts = useMemo(() => {
    if (!isPartial || !outlet.captureId || !Array.isArray(outlet.rejectionPhotos)) return null;
    const counts: Record<string, number> = {};
    for (const p of outlet.rejectionPhotos) if (p.previousAttempts > 0) counts[p.fieldId] = p.previousAttempts;
    return Object.keys(counts).length > 0 ? { captureId: outlet.captureId, counts } : null;
  }, [isPartial, outlet.captureId, outlet.rejectionPhotos]);
  // Whole-capture re-take (owner 2026-12-22): each photo field shows its rejected photo + earlier attempts inline, like
  // the partial re-take. Only when the list row carried the photos (the caller may view this capture).
  const rejectedRetake = useMemo(() => {
    if (isPartial || outlet.status !== 'REJECTED' || !outlet.captureId) return null;
    const photos = Array.isArray(outlet.rejectionPhotos) ? outlet.rejectionPhotos : [];
    return photos.length > 0 ? { captureId: outlet.captureId, photos, captureReason: visibilityRejectionText(outlet) } : null;
  }, [isPartial, outlet]);

  // DISPLAY ONLY (owner 2026-11-28): the server fence's distance (whole metres) + radius for a photo's fix — the
  // "Distance from outlet" line. distanceMeters null = the fence doesn't apply (no outlet coordinates, fence off) →
  // plain "location captured". A FAILED check (offline / 429 / 403 / 5xx) REJECTS → "Couldn't check the distance…".
  const outletId = outlet.outletId;
  // Visibility Guide (guide-enabled clients only; every other client gets `none` → nothing rendered).
  const guideLoad = useSalesOutletGuide(outletId);
  const guide = guideLoad.result?.kind === 'ok' ? guideLoad.result.guide : null;
  // Audit r2: the form shows only once the guide has SETTLED (off, or its first answer in) or after GUIDE_WAIT_CAP_MS —
  // then nothing appears or disappears around the camera buttons. Latched: a later Retry never hides the form again.
  const [guideCapPassed, setGuideCapPassed] = useState(false);
  useEffect(() => {
    const t = setTimeout(() => setGuideCapPassed(true), GUIDE_WAIT_CAP_MS);
    return () => clearTimeout(t);
  }, []);
  const [formReleased, setFormReleased] = useState(false);
  if (!formReleased && (guideLoad.settled || guideCapPassed)) setFormReleased(true); // derived-state latch (render-time)
  const measureFenceDistance = useCallback(async (fix: { lat: number; lng: number; accuracy?: number }) => {
    const res = await visibilityApi.getFenceDistance({
      outletId,
      lat: fix.lat,
      lng: fix.lng,
      ...(typeof fix.accuracy === 'number' ? { accuracy: fix.accuracy } : {}),
    });
    if (!res.success) throw new Error(res.error || 'distance check failed');
    return {
      distanceMeters: typeof res.data?.distanceMeters === 'number' ? res.data.distanceMeters : null,
      radiusMeters: typeof res.data?.radiusMeters === 'number' ? res.data.radiusMeters : null,
    };
  }, [outletId]);

  // Load the active capture form; re-invocable so the error state can offer a Retry.
  const reqIdRef = useRef(0);
  const loadForm = useCallback(() => {
    const reqId = ++reqIdRef.current;
    setSchema(undefined);
    setLoadError(null);
    (campaignMode
      ? (streamCampaignId ? visibilityApi.getSalesForm(outletId, streamCampaignId) : visibilityApi.getSalesForm(outletId))
      : visibilityApi.getSalesForm())
      .then((r) => {
        if (reqId !== reqIdRef.current) return;
        if (r.success) {
          const s = r.data?.formSchema ?? null;
          setSchema(s && Array.isArray(s.fields) && s.fields.length > 0 ? s : null);
        } else {
          // A rejected promise OR success:false is an OUTAGE, not "nothing configured".
          setLoadError(r.error || 'Could not load the capture form.');
        }
      })
      .catch(() => {
        if (reqId !== reqIdRef.current) return;
        setLoadError('Could not load the capture form.');
      });
  }, [campaignMode, outletId, streamCampaignId]);

  useEffect(() => {
    loadForm();
    // Invalidate any in-flight load if the sheet unmounts.
    return () => { reqIdRef.current++; };
  }, [loadForm]);

  /**
   * Controlled-form submit handler. The shared renderer has already validated + built
   * `formValues` (photo keys + fields, hidden fields stripped) and captured GPS on
   * submit; we only route it to the right endpoint and surface the outcome. Throwing
   * here lets the renderer show the error inline (its `onSubmit` contract).
   */
  const handleSubmit = async (formValues: Record<string, unknown>) => {
    // D-F6: a guide from last month is refreshed (silently — never blocks this submit).
    guideLoad.recheckMonth();
    setSubmitting(true);
    try {
      // Location gate: a fresh check right before sending; its fix travels as this request's location (captureGeo),
      // which the server needs when no new location-tagged photo is in the request (e.g. a partial re-capture).
      let captureGeo: { lat: number; lng: number; accuracy: number; capturedAt: string } | undefined;
      if (locationGate.enabled) {
        const fix = await locationGate.recheck({ quiet: true });
        if (!fix) {
          // The guide replaces the form; this message waits under the form for when the rep comes back.
          throw new Error('Location is needed to submit. Follow the location steps, then submit again.');
        }
        captureGeo = { lat: fix.lat, lng: fix.lng, accuracy: fix.accuracy, capturedAt: new Date().toISOString() };
      }
      // clientNow: the phone's clock at submit — the server judges fix ages on it (bounded), so a phone whose clock is
      // off is not refused.
      const geoPart = captureGeo ? { captureGeo, clientNow: new Date().toISOString() } : {};
      const res = isResubmit
        ? await visibilityApi.resubmitCapture(outlet.captureId as string, { formValues, ...geoPart })
        : await visibilityApi.submitCapture({
            outletId: outlet.outletId,
            // Campaign stream rows only (never a standing / Bajaj row).
            ...(streamCampaignId ? { campaignId: streamCampaignId } : {}),
            formValues,
            ...geoPart,
          });
      if (!res.success) {
        // Surface the server message verbatim (geo-fence BLOCK, duplicate window,
        // scope/level 403, etc.) — the backend owns the exact wording.
        throw new Error(res.error);
      }
      setResult(res.data);
      // The list marks THIS stream's row (rowKey — the outletId on Bajaj / standing rows).
      onCaptured(rowKey, 'awaiting');
      setView('success');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex flex-col justify-end">
      <div className="absolute inset-0 bg-black/50 backdrop-blur-sm" onClick={onClose} />

      <div className="relative bg-white rounded-t-3xl max-h-[92dvh] flex flex-col overflow-hidden shadow-2xl">
        {/* ── Header ─────────────────────────────────────────────────────────── */}
        <div className="px-5 pt-5 pb-4 border-b border-gray-100 shrink-0">
          <div className="flex items-start justify-between gap-3">
            <div className="min-w-0">
              <p className="text-[10px] font-semibold text-[var(--brand-primary)] uppercase tracking-widest mb-0.5">
                Visibility Capture
              </p>
              <h2 className="text-base font-bold text-gray-900 leading-snug truncate">
                {outlet.outletName}
              </h2>
              <p className="text-[12px] text-gray-400 mt-0.5 truncate">
                {outlet.outletCode}
                {changesRequested ? ' · Re-capture flagged photos' : isResubmit ? ' · Re-capture after rejection' : ''}
              </p>
              {campaign && (
                <p data-testid="sheet-campaign-name" className="text-[12px] font-semibold text-[var(--brand-primary)] mt-0.5 break-words">
                  Campaign: {campaign.name}
                </p>
              )}
            </div>
            <button
              onClick={onClose}
              className="p-2 -mr-1 rounded-xl hover:bg-gray-100 text-gray-400 transition-colors shrink-0"
              aria-label="Close"
            >
              <X className="h-5 w-5" />
            </button>
          </div>
        </div>

        {/* ── VIEW: capture form ─────────────────────────────────────────────── */}
        {view === 'form' && (
          <div className="overflow-y-auto flex-1 px-5 pt-4 pb-8">
            {/* Visibility campaigns: what this campaign asks for (instructions + reference images), above the form. */}
            {campaign && (
              <div className="mb-4">
                <SalesCampaignCard campaign={campaign} testId="sheet-campaign-card" />
              </div>
            )}
            {/* CHANGES_REQUESTED banner: the per-photo partial form renders its own
                "re-capture only the marked photos" note, so here we only show a generic
                banner when we have no per-photo detail to drive the partial form. */}
            {changesRequested && !isPartial && (
              <div className="mb-4 flex items-start gap-2 bg-amber-50 border border-amber-200 rounded-xl px-3 py-2.5">
                <AlertTriangle className="h-3.5 w-3.5 text-amber-500 shrink-0 mt-0.5" />
                {/* Per-photo reasons live in the partial form (the single source). This banner only shows when the row
                    carries NO per-photo detail — so there is no reason to give, and we say so rather than nothing. */}
                <p data-testid="sheet-changes-requested" className="text-xs text-amber-700">
                  Some photos were flagged in review — please re-capture for this window. {VISIBILITY_NO_REASON}.
                </p>
              </div>
            )}
            {!changesRequested && isResubmit && (
              <div className="mb-4 flex items-start gap-2 bg-red-50 border border-red-200 rounded-xl px-3 py-2.5">
                <AlertTriangle className="h-3.5 w-3.5 text-red-500 shrink-0 mt-0.5" />
                <p data-testid="sheet-rejection-reason" className="text-xs text-red-700 break-words">
                  Previous capture was rejected: {visibilityRejectionText(outlet)}
                </p>
              </div>
            )}

            {locationGate.blocking && (
              <LocationGatePanel gate={locationGate} purpose="capture visibility" className="mb-4" />
            )}
            {locationSetting.settingsNote && (
              <p data-testid="location-settings-note" className="mb-3 text-[11px] text-amber-700 bg-amber-50 border border-amber-200 rounded-lg px-3 py-2">
                {SETTINGS_FAILED_LOCATION_NOTE}
              </p>
            )}
            {locationGate.submitChecking && (
              <p role="status" aria-live="polite" data-testid="visibility-checking-location" className="mb-3 text-xs font-semibold text-[var(--brand-primary)]">
                Checking location…
              </p>
            )}
            <div hidden={locationGate.blocking} data-testid="visibility-form-area">
            {loadError ? (
              // OUTAGE — the load failed. Distinct from "nothing configured": offer a retry.
              <div
                data-testid="visibility-form-error"
                className="flex flex-col items-center gap-3 py-12 text-center text-gray-500"
              >
                <AlertTriangle className="h-8 w-8 text-red-300" />
                <p className="text-sm font-medium text-gray-600">Couldn&apos;t load the capture form</p>
                <p className="text-xs text-gray-400 max-w-xs">{loadError}</p>
                <button
                  onClick={loadForm}
                  className="mt-1 flex items-center gap-1.5 text-xs font-semibold text-[var(--brand-primary)] px-3 py-1.5 rounded-lg border border-[var(--brand-primary)]/30 hover:bg-[var(--brand-primary)]/5 transition-colors"
                >
                  <RefreshCw className="h-3.5 w-3.5" /> Retry
                </button>
              </div>
            ) : schema === undefined || !formReleased ? (
              // Form schema and/or the guide still loading — one short loading state, then the whole form at once.
              <div role="status" aria-live="polite" data-testid="capture-form-loading"
                className="flex flex-col items-center justify-center gap-2 py-16 text-xs text-gray-500">
                <Loader2 className="h-6 w-6 animate-spin text-[var(--brand-primary)]" aria-hidden />
                Loading…
              </div>
            ) : schema === null ? (
              // Genuinely nothing configured (success:true + null/empty form).
              <div
                data-testid="visibility-form-unavailable"
                className="flex flex-col items-center gap-2 py-12 text-center text-gray-500"
              >
                <Camera className="h-8 w-8 text-gray-300" />
                <p className="text-sm font-medium text-gray-600">No capture form configured</p>
                <p className="text-xs text-gray-400 max-w-xs">
                  No capture form has been configured yet.
                </p>
              </div>
            ) : (
              <>
              <SalesGuideNotice result={guideLoad.result} onRetry={guideLoad.retry} updatedNote={guideLoad.updatedNote}
                shownFieldIds={guideShownFieldIds(schema, { programCategory: outlet.programCategory, programName: outlet.programName })} />
              <VisibilityCaptureForm
                schema={schema}
                mode="SALES"
                submitting={submitting}
                onSubmit={handleSubmit}
                // Outlet attributes (from the outlet master) that drive outlet-context
                // conditional fields (e.g. a 2nd photo required for a given sub-program).
                outletContext={{ subProgram: outlet.programCategory, program: outlet.programName }}
                // CHANGES_REQUESTED partial re-capture: re-shoot only the flagged photos,
                // carrying forward the approved ones (server-authoritative).
                photoReviews={outlet.photoReviews ?? undefined}
                partialRecapture={isPartial}
                // Fields the sent-back capture has no answer for (e.g. added to the form since) — shown to fill in.
                recaptureMissing={outlet.recaptureMissing ?? null}
                // Geo-fence tenants: timed high-accuracy per-photo GPS acquire (Bajaj only),
                // consuming the pre-warmed watch started when the sheet opened.
                preciseGps={preciseGps}
                gpsWatch={gpsWatch}
                // Location gate: a photo without a fix is not kept (requireLocation tenants only).
                requireLocation={locationSetting.requireForForm}
                // While the guide covers the form, live cameras are closed (no hidden stream); photos already taken stay.
                cameraPaused={locationGate.blocking}
                // Shutter held only for last-known "require location" reps, ≤ 5 s, while settings load (round-3 #4).
                captureHold={locationSetting.captureHold}
                // "Distance from outlet" under each fenced photo — the server fence's own number, never ±accuracy.
                measureFenceDistance={measureFenceDistance}
                // Visibility Guide (display only; null = no guide / off / failed): a guide box per mapped camera field (D2a).
                guide={guide}
                // Partial re-capture: the kept + flagged photos of the last submission as tap-to-enlarge thumbnails.
                lastPhotos={lastPhotos}
                previousAttempts={previousAttempts}
                rejectedRetake={rejectedRetake}
              />
              </>
            )}
            </div>
          </div>
        )}

        {/* ── VIEW: success read-back ────────────────────────────────────────── */}
        {view === 'success' && (
          <div className="overflow-y-auto flex-1 px-5 pt-10 pb-8">
            <div className="flex flex-col items-center gap-3">
              <div className="w-16 h-16 rounded-full bg-emerald-100 flex items-center justify-center">
                <CheckCircle2 className="h-9 w-9 text-emerald-600" />
              </div>
              <div className="text-center">
                <h3 className="text-lg font-bold text-gray-900">Capture submitted</h3>
                <p className="text-[13px] text-gray-500 mt-1">
                  {campaignMode ? (
                    // Campaigns: the client's own reviewers decide, once a month — never "Gifsy approval".
                    <>
                      <span className="font-semibold text-gray-700">{outlet.outletName}</span> is now
                      waiting for review for this month{campaign ? ` (${campaign.name})` : ''}.
                    </>
                  ) : (
                    <>
                      <span className="font-semibold text-gray-700">{outlet.outletName}</span> is now
                      awaiting Gifsy approval for this window.
                    </>
                  )}
                </p>
              </div>
            </div>

            {/* Geo distance read-back (informational) — the server's stored distance, same m / km wording + the
                at-the-radius rule. Shown ONLY when the fence applied (fenceRadiusMeters set) — the same rule as the
                capture-screen line (no outlet coordinates / fence off → no distance at all). */}
            {successDistance && (
              <div
                data-testid="visibility-success-distance"
                className="mt-5 flex items-center gap-2 text-[12px] text-gray-500 bg-gray-50 border border-gray-100 rounded-xl px-3 py-2.5"
              >
                <MapPin className="h-3.5 w-3.5 text-gray-400 shrink-0" />
                <span>
                  {successDistance.text}
                  {result?.geoFenceOk === true ? ' — within the allowed radius.' : ''}
                </span>
              </div>
            )}

            {/* Non-blocking server flags (late / geo-unverifiable / duplicate) */}
            {result && (repFlags.length > 0 || result.duplicatePhoto) && (
              <div className="mt-3 space-y-1.5">
                {repFlags.map((f) => (
                  <div
                    key={f}
                    className="flex items-start gap-2 bg-amber-50 border border-amber-200 rounded-xl px-3 py-2"
                  >
                    <Info className="h-3.5 w-3.5 text-amber-500 shrink-0 mt-0.5" />
                    <p className="text-[11px] text-amber-700">{flagLabel(f)}</p>
                  </div>
                ))}
                {result.duplicatePhoto && (
                  <div className="flex items-start gap-2 bg-amber-50 border border-amber-200 rounded-xl px-3 py-2">
                    <Info className="h-3.5 w-3.5 text-amber-500 shrink-0 mt-0.5" />
                    <p className="text-[11px] text-amber-700">
                      This photo matches an earlier capture — the reviewer will double-check it.
                    </p>
                  </div>
                )}
              </div>
            )}

            <button
              onClick={onClose}
              className="mt-8 w-full py-3 rounded-xl text-sm font-bold bg-[var(--brand-primary)] text-white active:opacity-90 transition-opacity"
            >
              Done
            </button>
          </div>
        )}
      </div>
    </div>
  );
}

export default VisibilityCaptureSheet;
