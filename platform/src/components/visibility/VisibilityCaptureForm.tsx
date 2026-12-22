'use client';

/**
 * VisibilityCaptureForm — the SHARED capture-form renderer for the Visibility (POSM)
 * feature. The sales Tasks capture sheet and the outlet-view capture redirect both
 * render this exact component; it owns field rendering, client-side validation
 * (mirroring the backend), photo/GPS capture, client-side image compression, and
 * assembling the submit payload.
 *
 * Cloned-and-adapted from `components/schemes/SchemeFormRenderer.tsx` — it does NOT
 * import from or depend on the scheme feature. Visibility is sales-captured only, so
 * this renderer is deliberately TRIMMED: no self-enroll modes, no target subject, no
 * PHONE_OTP / LOOKUP / CALCULATED. It is a CONTROLLED component — it validates + builds
 * `formValues` and hands them to `onSubmit`; the caller owns the outletId and which
 * endpoint (submitCapture vs resubmitCapture) and drives `submitting`.
 *
 * Renders every §5/§6 field type:
 *   TEXT · TEXTAREA · NUMBER · DATE · DROPDOWN · MULTI_SELECT · TOGGLE · CAMERA · GPS_POINT
 *
 * CAMERA fields (D9/D16): a TRUE in-app live camera (getUserMedia, via the shared
 * `CameraCapture` component) so the device GALLERY can NEVER open — camera-only is the
 * default (`noGallery !== false`); only an author-opted `noGallery === false` field keeps
 * the `<input type="file">` gallery fallback. Plus the per-field `instruction` text and a
 * `sampleImageKey` reference thumbnail (via the auth-gated media view URL) when present.
 * Photos are downscaled + re-encoded client-side
 * before upload to save the rep's mobile data + storage (best-practice #4), with a
 * graceful fallback to the original bytes if compression fails.
 */

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  AlertCircle, Camera, CheckCircle, Loader2, MapPin, MinusCircle,
} from 'lucide-react';
import { mediaViewUrl, visibilityApi } from '@/lib/visibility';
import { CameraCapture } from '@/components/ui/camera-capture';
import {
  isFieldRequired,
  isFieldVisible,
  orderedFields,
  outletContextValues,
  readMediaValue,
  rejectedPhotoFieldIds,
  validateVisibilityValues,
  visibilityReasonDisplay,
  VISIBILITY_NO_REASON,
  type GpsCapture,
  type VisibilityFormField,
  type VisibilityFormSchema,
  type VisibilityPhotoReview,
  type VisibilityPhotoReviews,
  type VisibilityRecaptureMissing,
  type VisibilityRecaptureReason,
  type VisibilityRejectionPhoto,
} from '@/lib/visibility-types';
import { acquirePreciseFix, GEO_ACQUIRE_PHOTO_MAX_MS, type PreciseWatchHandle } from '@/lib/geo-acquire';
import { distanceFromOutletLabel } from '@/lib/geo-distance';
import type { GuideResolution } from '@/lib/visibility-guide-types';
import { GuidePhotoBox } from '@/components/visibility/GuideExpectation';
import {
  LastPhotoRow, LastPhotosNotice, lastPhotoAlt, lastPhotoFor, type LastPhotosState,
} from '@/components/visibility/RecapturePhotos';
import { SalesPhotoLightbox } from '@/components/visibility/SalesPhotoViewer';
import { PreviousAttempts, RejectedFieldHistory } from '@/components/visibility/PhotoAttempts';

// ─────────────────────────────────────────────────────────────────────────────
// Props contract (implemented EXACTLY so the sales stream can code against it)
// ─────────────────────────────────────────────────────────────────────────────

export interface VisibilityCaptureFormProps {
  schema: VisibilityFormSchema;
  /** Prefill values keyed by field id (e.g. re-rendering a rejected capture for resubmit). */
  initialValues?: Record<string, unknown>;
  /**
   * Called with the assembled, validated `formValues` (hidden fields stripped). The
   * caller performs the actual submit (submitCapture / resubmitCapture) and drives
   * `submitting`; it may throw / return a rejected promise to surface an error inline.
   */
  onSubmit: (formValues: Record<string, unknown>) => void | Promise<void>;
  /** Whether a submit is in flight — disables the button + inputs. Caller-owned. */
  submitting?: boolean;
  /** Visibility is sales-captured only; kept explicit + extensible. */
  mode?: 'SALES';
  /**
   * Outlet attributes (from the outlet master, NOT rep-entered) exposed to conditional
   * `visibleWhen` / `requiredWhen` clauses via reserved ids (e.g. `__subProgram__`). These
   * drive live show/hide + the required marker only — they are NEVER submitted (reserved
   * keys are stripped from the payload). The backend re-derives the authoritative value on
   * submit, so a conditional photo requirement cannot be spoofed away by the client.
   */
  outletContext?: { subProgram?: string | null; program?: string | null };
  /**
   * Per-CAMERA-field review state of the prior capture (from the backend), keyed by field
   * id. Supplied for a CHANGES_REQUESTED re-entry so the form can show which photos were
   * REJECTED (with reasons) and which were APPROVED (carried forward). See `partialRecapture`.
   */
  photoReviews?: VisibilityPhotoReviews;
  /**
   * PARTIAL re-capture mode (a CHANGES_REQUESTED re-entry). When true (and `photoReviews`
   * has ≥1 REJECTED photo) the form shows ONLY the rejected CAMERA fields as editable +
   * required; APPROVED/pending photos render read-only (carried forward by the server) and
   * all non-camera fields are hidden. The submit payload contains ONLY the re-captured
   * (rejected) fields — the server merges them onto the carried-forward approved photos.
   * A fresh capture (or a whole-capture REJECTED re-shoot) leaves this false → unchanged.
   */
  partialRecapture?: boolean;
  /**
   * GEO-FENCE TENANTS (Bajaj, `features.outletMasterGeo`) only: when true, each photo's
   * shutter-time GPS fix is taken via the TIMED HIGH-ACCURACY acquire (watchPosition — keep
   * the best fix, early-accept a good one, cap at GEO_ACQUIRE_MAX_MS) and the fix carries its
   * `lockMs`. When false/undefined (every non-gated tenant, incl. Deoleo) the component keeps
   * its exact single `getCurrentPosition` call → byte-identical capture behaviour.
   */
  preciseGps?: boolean;
  /**
   * A PRE-WARMED GPS watch (started when the capture sheet opened) whose best fix is consumed
   * at capture time — so a precise fix is usually already in hand. Only meaningful with
   * `preciseGps`; when absent the component does a fresh one-shot acquire instead.
   */
  gpsWatch?: PreciseWatchHandle | null;
  /**
   * LOCATION GATE (tenant `features.requireLocation`; docs/plans/LOCATION-GATE.md): when true a location-tagged photo
   * taken WITHOUT a fix is not kept (the rep is told to turn location on and retake), and a submit-time GPS fill that
   * gets no fix stops the submit. False/undefined (Deoleo, every other tenant) → unchanged: no fix = saved + flagged.
   */
  requireLocation?: boolean;
  /** Location gate: while the location guide covers the form, live camera previews are closed (values are kept). */
  cameraPaused?: boolean;
  /** Audit #6: hold the shutter (camera button disabled) while the programme settings are still loading. */
  captureHold?: boolean;
  /**
   * DISPLAY ONLY (owner 2026-11-28): resolves the SERVER fence's distance (whole metres) + radius for a fix at this
   * outlet; `distanceMeters: null` when the fence does not apply (no outlet coordinates / fence off / a fix the fence
   * cannot place). REJECTS when the check itself failed (offline / 429 / 403 / 5xx). Drives the "Distance from
   * outlet: …" line under each FENCED photo (or the fenced GPS field on a GPS-point form). The phone's own ±accuracy is
   * never shown to the rep. Absent → no distance line.
   */
  measureFenceDistance?: (fix: GpsCapture) => Promise<FenceDistance>;
  /**
   * VISIBILITY GUIDE (display only — D1/D2; guide-enabled clients only): the resolved guide for this outlet. Each
   * CAMERA field mapped to a guide slot (by fieldId) shows its "Expected: …" line + reference thumbnail next to the
   * existing instruction / sample. Absent / null → nothing rendered (every other client unchanged). Never affects
   * validation or submit.
   */
  guide?: GuideResolution | null;
  /**
   * PARTIAL re-capture only (owner 2026-12-10, every client): the sent-back capture's current photos (loaded by the
   * sheet). Each kept photo shows its thumbnail and each flagged photo a small "Your last photo" thumbnail, both opening
   * the full-screen viewer. Display only — never affects validation or submit; absent → the plain kept / flagged rows.
   */
  lastPhotos?: LastPhotosState | null;
  /**
   * PARTIAL re-capture only (owner 2026-12-22): the sent-back capture's id + per flagged photo the number of EARLIER
   * photos this window (from the list row's `rejectionPhotos`). A flagged photo with ≥ 1 shows "Previous attempts (N)"
   * (open by default) under "Your last photo". Absent → nothing new. Display only.
   */
  previousAttempts?: { captureId: string; counts: Record<string, number> } | null;
  /**
   * WHOLE-capture re-take only (owner 2026-12-22): the rejected capture's photos (list row `rejectionPhotos`). Each
   * photo field of the full form shows its rejected photo + earlier attempts inline above the camera — the same layout
   * as the partial re-take. Absent → nothing new. Display only.
   */
  rejectedRetake?: { captureId: string; photos: VisibilityRejectionPhoto[]; captureReason: string | null } | null;
  /**
   * PARTIAL re-capture only (owner 2026-12-12, every client): the current-form fields the sent-back capture has NO
   * answer for (server-computed — e.g. a required field an admin added after the capture). They are shown editable next
   * to the flagged photos (in form order, honouring visibleWhen) and sent with them; the server accepts answers for
   * exactly these. Absent / empty → the partial form is unchanged.
   */
  recaptureMissing?: VisibilityRecaptureMissing | null;
}

/**
 * Rep-facing note on a field shown in a partial re-capture (why it is there). "please fill this in" only when the field
 * is required right now — an optional new field is offered softly, never as if mandatory.
 */
export const RECAPTURE_NEW_FIELD_NOTE = 'New on this form — please fill this in.';
export const RECAPTURE_NEW_OPTIONAL_FIELD_NOTE = 'New on this form (optional).';
export const RECAPTURE_UNANSWERED_FIELD_NOTE = 'Not answered in your last submission — please fill this in.';
export const RECAPTURE_UNANSWERED_OPTIONAL_FIELD_NOTE = 'Not answered in your last submission (optional).';
export const RECAPTURE_INVALID_FIELD_NOTE = 'Your last answer no longer fits this form — please answer again.';
export const RECAPTURE_INVALID_OPTIONAL_FIELD_NOTE = 'Your last answer no longer fits this form — answer again or leave it blank.';
export const RECAPTURE_INVALID_PHOTO_NOTE = 'Your last photo no longer fits this form — please take it again.';
export const RECAPTURE_INVALID_OPTIONAL_PHOTO_NOTE = 'Your last photo no longer fits this form — take it again or leave it out.';

/** The note for one offered field: why it is offered + whether it is required right now (+ photo wording). */
export function recaptureFieldNote(reason: VisibilityRecaptureReason, required: boolean, isPhoto = false): string {
  if (reason === 'INVALID') {
    if (isPhoto) return required ? RECAPTURE_INVALID_PHOTO_NOTE : RECAPTURE_INVALID_OPTIONAL_PHOTO_NOTE;
    return required ? RECAPTURE_INVALID_FIELD_NOTE : RECAPTURE_INVALID_OPTIONAL_FIELD_NOTE;
  }
  if (reason === 'UNANSWERED') return required ? RECAPTURE_UNANSWERED_FIELD_NOTE : RECAPTURE_UNANSWERED_OPTIONAL_FIELD_NOTE;
  return required ? RECAPTURE_NEW_FIELD_NOTE : RECAPTURE_NEW_OPTIONAL_FIELD_NOTE;
}

/** The server fence's answer for one fix (see `measureFenceDistance`). */
export interface FenceDistance {
  distanceMeters: number | null;
  radiusMeters: number | null;
}

/** Shown while the distance check is in flight. */
export const DISTANCE_CHECKING_MESSAGE = 'Checking distance…';
/** Shown when the distance check FAILED (never the same text as "no outlet coordinates"). */
export const DISTANCE_CHECK_FAILED_MESSAGE = "Couldn't check the distance — it will be checked when you submit";

type FenceDistanceState =
  | { kind: 'none' } // not a fenced field / no fix / fence does not apply → plain "location captured"
  | { kind: 'loading' }
  | { kind: 'error' }
  | { kind: 'distance'; meters: number; radius: number | null };

/**
 * The field ids whose fix the server fences — the ONLY ones that get a "Distance from outlet" line. Mirrors the
 * capture service's path choice: a form with ≥1 CAMERA `geoFenceRequired` field fences those photos (per-photo
 * path); otherwise the FIRST GPS_POINT field in schema order is fenced (legacy path, `extractCaptureGeo`).
 */
export function fenceMeasuredFieldIds(schema: VisibilityFormSchema): Set<string> {
  const all = schema.fields ?? [];
  const fence = all.filter((f) => f.type === 'CAMERA' && f.geoFenceRequired === true);
  if (fence.length > 0) return new Set(fence.map((f) => f.id));
  const gps = all.find((f) => f.type === 'GPS_POINT');
  return new Set(gps ? [gps.id] : []);
}

/**
 * The server fence distance for one stored fix. Keyed on the fix: a Retake / new fix discards an in-flight answer for
 * the old one (it can never show on the new photo).
 */
function useFenceDistance(
  geo: GpsCapture | null | undefined,
  measure: ((fix: GpsCapture) => Promise<FenceDistance>) | undefined,
): FenceDistanceState {
  const key = geo && measure && typeof geo.lat === 'number' && typeof geo.lng === 'number'
    ? `${geo.lat},${geo.lng},${geo.accuracy ?? ''}`
    : '';
  const [result, setResult] = useState<{ key: string; state: FenceDistanceState } | null>(null);
  useEffect(() => {
    if (!key || !measure || !geo) return;
    let live = true;
    Promise.resolve()
      .then(() => measure(geo))
      .then((r) => {
        if (!live) return;
        const m = r?.distanceMeters;
        setResult({
          key,
          state: typeof m === 'number' && Number.isFinite(m)
            ? { kind: 'distance', meters: m, radius: typeof r.radiusMeters === 'number' ? r.radiusMeters : null }
            : { kind: 'none' },
        });
      })
      .catch(() => { if (live) setResult({ key, state: { kind: 'error' } }); });
    return () => { live = false; };
  }, [key, measure, geo]);
  if (!key) return { kind: 'none' };
  return result && result.key === key ? result.state : { kind: 'loading' };
}

/** The rep's location line under a fenced fix: checking / failed / distance (outside = warning style) / captured. */
function FenceDistanceLine({ state, testId, className = '' }: { state: FenceDistanceState; testId: string; className?: string }) {
  if (state.kind === 'none') return null;
  if (state.kind === 'loading') {
    return (
      <p data-testid={testId} aria-live="polite" className={`flex items-center gap-1 text-xs text-gray-500 font-medium ${className}`}>
        <Loader2 className="h-3 w-3 shrink-0 animate-spin" />
        {DISTANCE_CHECKING_MESSAGE}
      </p>
    );
  }
  if (state.kind === 'error') {
    return (
      <p data-testid={testId} aria-live="polite" className={`flex items-center gap-1 text-xs text-amber-700 font-medium ${className}`}>
        <AlertCircle className="h-3 w-3 shrink-0" />
        {DISTANCE_CHECK_FAILED_MESSAGE}
      </p>
    );
  }
  const label = distanceFromOutletLabel(state.meters, state.radius);
  if (!label) return null;
  return (
    <p
      data-testid={testId}
      data-outside={label.outside ? 'true' : 'false'}
      aria-live="polite"
      className={`flex items-center gap-1 text-xs font-medium ${label.outside ? 'text-red-700' : 'text-gray-600'} ${className}`}
    >
      {label.outside ? <AlertCircle className="h-3 w-3 shrink-0 text-red-500" /> : <MapPin className="h-3 w-3 shrink-0" />}
      {label.text}
    </p>
  );
}

/** Shown when a photo had no location on a requireLocation tenant (the shot is not kept). */
export const LOCATION_REQUIRED_PHOTO_MESSAGE =
  "Couldn't get a location for this photo — move to open sky and retake. Location is required here.";
/** Shown when a submit-time location fill got no fix on a requireLocation tenant. */
export const LOCATION_REQUIRED_SUBMIT_MESSAGE =
  "Couldn't get your location — move to open sky and submit again. Location is required here.";

// ─────────────────────────────────────────────────────────────────────────────
// Client-side image compression (best-practice #4)
// Exposed via an indirection object so it can be spied in tests AND swapped later.
// ─────────────────────────────────────────────────────────────────────────────

const MAX_EDGE_PX = 1600;
const JPEG_QUALITY = 0.8;

async function loadBitmap(file: Blob): Promise<ImageBitmap | HTMLImageElement> {
  if (typeof createImageBitmap === 'function') {
    return createImageBitmap(file);
  }
  return new Promise<HTMLImageElement>((resolve, reject) => {
    const img = new Image();
    const url = URL.createObjectURL(file);
    img.onload = () => {
      URL.revokeObjectURL(url);
      resolve(img);
    };
    img.onerror = (e) => {
      URL.revokeObjectURL(url);
      reject(e);
    };
    img.src = url;
  });
}

function canvasToBlob(canvas: HTMLCanvasElement, quality: number): Promise<Blob | null> {
  return new Promise((resolve) => {
    if (typeof canvas.toBlob === 'function') {
      canvas.toBlob((b) => resolve(b), 'image/jpeg', quality);
    } else {
      resolve(null);
    }
  });
}

/**
 * Downscale an image to <= MAX_EDGE_PX on its longest edge and re-encode JPEG at
 * JPEG_QUALITY. Falls back to the ORIGINAL file whenever anything is unavailable /
 * fails (non-image, no canvas, decode error, or a larger result) — capture must never
 * be blocked by a failed optimisation.
 */
export async function compressImage(
  file: File,
  maxEdge = MAX_EDGE_PX,
  quality = JPEG_QUALITY,
): Promise<Blob> {
  try {
    if (!file.type || !file.type.startsWith('image/')) return file;
    const bitmap = await loadBitmap(file);
    const width = bitmap.width;
    const height = bitmap.height;
    if (!width || !height) return file;
    const scale = Math.min(1, maxEdge / Math.max(width, height));
    const targetW = Math.max(1, Math.round(width * scale));
    const targetH = Math.max(1, Math.round(height * scale));

    const canvas = document.createElement('canvas');
    canvas.width = targetW;
    canvas.height = targetH;
    const ctx = canvas.getContext('2d');
    if (!ctx) return file;
    ctx.drawImage(bitmap as CanvasImageSource, 0, 0, targetW, targetH);

    const blob = await canvasToBlob(canvas, quality);
    if (!blob || blob.size === 0) return file;
    // Only keep the compressed bytes if they are actually smaller than the original.
    return blob.size < file.size ? blob : file;
  } catch {
    return file;
  }
}

/** Indirection holder — tests spy on `imageCompression.compress`. */
export const imageCompression = { compress: compressImage };

// ─────────────────────────────────────────────────────────────────────────────
// Style tokens (match the shared partner/scheme renderers)
// ─────────────────────────────────────────────────────────────────────────────

const inputCls =
  'w-full border border-gray-200 rounded-xl px-3 py-2.5 text-sm ' +
  'focus:outline-none focus:ring-2 focus:ring-[var(--brand-primary)]/20 ' +
  'focus:border-[var(--brand-primary)] bg-white disabled:bg-gray-50 disabled:text-gray-400';
const labelCls = 'text-xs font-medium text-gray-700 block mb-1';
const helpCls = 'text-[11px] text-gray-400 mt-0.5';

function RequiredStar({ show }: { show: boolean }) {
  return show ? <span className="text-red-500 ml-0.5">*</span> : null;
}

// ─────────────────────────────────────────────────────────────────────────────
// Main component
// ─────────────────────────────────────────────────────────────────────────────

export function VisibilityCaptureForm({
  schema,
  initialValues,
  onSubmit,
  submitting = false,
  outletContext,
  photoReviews,
  partialRecapture = false,
  preciseGps = false,
  gpsWatch = null,
  requireLocation = false,
  cameraPaused = false,
  captureHold = false,
  measureFenceDistance,
  guide = null,
  lastPhotos = null,
  previousAttempts = null,
  rejectedRetake = null,
  recaptureMissing = null,
}: VisibilityCaptureFormProps) {
  // Full-screen viewer over the last capture's photos (partial re-capture thumbnails); index into its photo list.
  const [viewer, setViewer] = useState<number | null>(null);
  // The viewer's header uses the CURRENT form's label for each field (the row's label), falling back to the stored one.
  const viewerPhotos = useMemo(() => {
    if (lastPhotos?.kind !== 'ready') return null;
    const labels = new Map((schema?.fields ?? []).map((f) => [f.id, f.label]));
    return lastPhotos.data.photos.map((p) => {
      const label = labels.get(p.fieldId)?.trim();
      return label ? { ...p, label } : p;
    });
  }, [lastPhotos, schema]);
  const openLastPhoto = useCallback((fieldId: string) => {
    if (!viewerPhotos) return;
    const i = viewerPhotos.findIndex((p) => p.fieldId === fieldId);
    if (i >= 0) setViewer(i);
  }, [viewerPhotos]);
  const [values, setValues] = useState<Record<string, unknown>>(() => ({ ...(initialValues ?? {}) }));
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<string[]>([]);
  const [uploading, setUploading] = useState<Record<string, boolean>>({});
  // A geotag photo is only stored once BOTH its upload and its GPS fix are done. The upload
  // usually finishes first, so `uploading` alone re-enabled Submit while the photo was still
  // unstored → a tap in that gap reported '"<photo>" is required.' (owner, 2026-11-20). Each
  // CameraField marks itself pending across the whole capture so Submit stays blocked.
  const [capturePending, setCapturePending] = useState<Record<string, boolean>>({});
  const capturePendingRef = useRef<Record<string, boolean>>({});
  const markCapturePending = useCallback((id: string, pending: boolean) => {
    capturePendingRef.current = { ...capturePendingRef.current, [id]: pending };
    setCapturePending((p) => ({ ...p, [id]: pending }));
  }, []);
  const [busy, setBusy] = useState(false);
  // Geo-fence tenants only: true while Submit waits (up to 15 s) for the submit-time location fill, so the
  // button says "Getting location…" rather than "Submitting…". Never set on other tenants (Deoleo).
  const [submitLocating, setSubmitLocating] = useState(false);
  // Latest values, readable after an await inside handleSubmit (the closure's `values` is the
  // snapshot from the tap; a photo stored while the submit-time GPS fix was pending would be missed).
  const valuesRef = useRef(values);
  valuesRef.current = values;

  const fields = useMemo(() => orderedFields(schema), [schema]);
  const measuredIds = useMemo(() => fenceMeasuredFieldIds(schema), [schema]);

  // PARTIAL re-capture: the set of CAMERA field ids the reviewer REJECTED — the ONLY fields
  // the rep re-captures. Active only when partial mode is on AND at least one photo is
  // rejected (otherwise fall through to the normal full form, so nothing breaks if the
  // review map is missing).
  const rejectedIds = useMemo(
    () => new Set(partialRecapture ? rejectedPhotoFieldIds(photoReviews) : []),
    [partialRecapture, photoReviews],
  );
  const partial = partialRecapture && rejectedIds.size > 0;

  // PARTIAL re-capture: the fields offered now (server-computed — added since / unanswered + required / answer no longer
  // fits), fillable here. A flagged photo stays a flagged photo (never listed twice). fieldId → why it is offered.
  const missingAdded = useMemo(() => {
    const m = new Map<string, VisibilityRecaptureReason>();
    if (!partial) return m;
    for (const f of recaptureMissing?.fields ?? []) {
      if (f && typeof f.fieldId === 'string' && !rejectedIds.has(f.fieldId)) m.set(f.fieldId, f.reason ?? 'ADDED');
    }
    return m;
  }, [partial, recaptureMissing, rejectedIds]);
  // The fixed earlier answers those fields' clauses key on — partial mode only (never in a fresh capture).
  const clauseValues = useMemo<Record<string, unknown>>(
    () => (partial && missingAdded.size > 0 ? { ...(recaptureMissing?.clauseValues ?? {}) } : {}),
    [partial, missingAdded, recaptureMissing],
  );

  // Reserved outlet-context values (keyed by `__…__` id) resolved from the outlet master.
  // These are merged into the values map ONLY for clause evaluation (live show/hide +
  // required marker); they never live in `values`, so they are never submitted.
  const reservedValues = useMemo(
    () =>
      outletContextValues({
        programCategory: outletContext?.subProgram ?? null,
        programName: outletContext?.program ?? null,
      }),
    [outletContext?.subProgram, outletContext?.program],
  );
  // The map every conditional clause (visibleWhen / requiredWhen) is evaluated against:
  // the rep-entered values plus the reserved outlet-context values (plus, on a partial re-capture with missing fields,
  // the fixed earlier answers underneath — empty otherwise, so a fresh capture is unchanged).
  const evalValues = useMemo(
    () => ({ ...clauseValues, ...values, ...reservedValues }),
    [clauseValues, values, reservedValues],
  );
  // How many offered fields are actually ON SCREEN (in this form + visible right now) — the banner counts only these.
  const shownMissingCount = partial
    ? fields.filter((f) => missingAdded.has(f.id) && isFieldVisible(f, evalValues)).length
    : 0;

  const setValue = useCallback((id: string, value: unknown) => {
    setValues((prev) => ({ ...prev, [id]: value }));
  }, []);

  // ── Media upload (CAMERA) — compress then upload → store the object key ───────
  // Returns the uploaded object key (null on failure) so a geotag caller can attach a
  // per-photo GPS fix and store `{ key, geo }` itself. By default it also stores the bare
  // key string (unchanged behaviour for a non-geotag CAMERA); pass `{ store: false }` to
  // suppress that and take ownership of the stored shape.
  const uploadFile = useCallback(
    async (
      fieldId: string,
      file: File,
      opts?: { store?: boolean },
    ): Promise<string | null> => {
      setUploading((u) => ({ ...u, [fieldId]: true }));
      let res: Awaited<ReturnType<typeof visibilityApi.uploadSalesMedia>>;
      try {
        const optimised = await imageCompression.compress(file);
        res = await visibilityApi.uploadSalesMedia(optimised, `${fieldId}.jpg`);
      } catch {
        // A throw (compression / network) must not leave Submit stuck on "Uploading photo…".
        setSubmitError('The photo could not be uploaded — check your connection and retake it.');
        return null;
      } finally {
        setUploading((u) => ({ ...u, [fieldId]: false }));
      }
      if (res.success) {
        if (opts?.store !== false) setValue(fieldId, res.data.key);
        return res.data.key;
      }
      setSubmitError(res.error);
      return null;
    },
    [setValue],
  );

  // ── GPS capture ───────────────────────────────────────────────────────────
  const captureGps = useCallback((opts?: { maxMs?: number }): Promise<GpsCapture | null> => {
    // GEO-FENCE TENANTS (Bajaj): timed high-accuracy acquire — keep the best fix, early-accept
    // a good one, cap at GEO_ACQUIRE_MAX_MS (or the caller's `maxMs`: the photo shutter fix waits
    // GEO_ACQUIRE_PHOTO_MAX_MS) — and carry its accuracy + lock time.
    if (preciseGps) {
      // Consume the pre-warmed watch if present (instant when a good fix is already in hand);
      // else a fresh one-shot acquire. lockMs reflects time since the watch started.
      const capOpts = opts?.maxMs != null ? { maxMs: opts.maxMs } : undefined;
      const fixPromise = gpsWatch ? gpsWatch.acquire(capOpts) : acquirePreciseFix(capOpts);
      return fixPromise.then((fix) =>
        fix
          ? {
              lat: fix.lat,
              lng: fix.lng,
              accuracy: fix.accuracy,
              capturedAt: new Date().toISOString(),
              lockMs: fix.lockMs,
            }
          : null,
      );
    }
    // NON-GATED TENANTS (Deoleo / every other tenant): EXACT existing single-shot call.
    return new Promise((resolve) => {
      if (typeof navigator === 'undefined' || !navigator.geolocation) {
        resolve(null);
        return;
      }
      navigator.geolocation.getCurrentPosition(
        (pos) =>
          resolve({
            lat: pos.coords.latitude,
            lng: pos.coords.longitude,
            accuracy: Math.round(pos.coords.accuracy),
            capturedAt: new Date().toISOString(),
          }),
        () => resolve(null),
        // Location gate (switch-on tenants): same budget as the gate check — 20 s, a cached fix up to 30 s old
        // (audit #8). Switch-off tenants keep the exact existing options.
        requireLocation ? { enableHighAccuracy: true, timeout: 20_000, maximumAge: 30_000 } : { enableHighAccuracy: true, timeout: 10_000 },
      );
    });
  }, [preciseGps, gpsWatch, requireLocation]);

  // ── Submit ──────────────────────────────────────────────────────────────────
  const handleSubmit = useCallback(async () => {
    setSubmitError(null);
    setFieldErrors([]);

    // Submit-time GPS fill shared by both modes: fills every EMPTY field `toFill(vals)` returns with ONE fix. Returns
    // the (re-read) working values, or null when the submit must stop (a photo still saving / no fix under the gate).
    const fillSubmitGps = async (
      start: Record<string, unknown>,
      toFill: (vals: Record<string, unknown>) => VisibilityFormField[],
    ): Promise<Record<string, unknown> | null> => {
      let working = start;
      if (!toFill(working).some((f) => working[f.id] == null)) return working;
      // Submit stays disabled across the submit-time fix — no double-tap. Label: "Submitting…"; on
      // geo-fence tenants (a wait of up to 15 s) "Getting location…" so the rep knows what it waits for.
      setBusy(true);
      if (preciseGps) setSubmitLocating(true);
      let fix: GpsCapture | null;
      try {
        // Geo-fence tenants (preciseGps = features.outletMasterGeo, Bajaj): the submit-time fix waits up
        // to GEO_ACQUIRE_PHOTO_MAX_MS (15 s) like the photo — indoors 5 s is often not enough (owner
        // 2026-12-10). Gated on preciseGps, NOT requireLocation: the location gate defaults ON for every
        // tenant (incl. Deoleo), and `maxMs` only means anything on the timed path anyway. Every other
        // tenant: the exact existing call.
        fix = await (preciseGps ? captureGps({ maxMs: GEO_ACQUIRE_PHOTO_MAX_MS }) : captureGps());
      } finally {
        setBusy(false);
        if (preciseGps) setSubmitLocating(false);
      }
      // A photo started during that wait is still mid-capture: don't validate a half-stored form.
      if (Object.values(capturePendingRef.current).some(Boolean)) {
        setSubmitError('A photo is still being saved — wait for it to finish, then tap Submit again.');
        return null;
      }
      // Re-read the form AFTER the await: anything stored meanwhile (e.g. a photo whose own
      // fix landed during this wait) must count, not the snapshot taken at the tap.
      working = { ...valuesRef.current };
      // Visibility re-evaluated on the re-read form (an answer changed during the wait counts).
      const gpsToFill = toFill(working);
      if (fix) {
        for (const f of gpsToFill) if (working[f.id] == null) working[f.id] = fix;
      } else if (requireLocation && gpsToFill.some((f) => working[f.id] == null)) {
        // Location gate: no fix → nothing is sent (the server would refuse it anyway).
        setSubmitError(LOCATION_REQUIRED_SUBMIT_MESSAGE);
        return null;
      }
      return working;
    };
    // The GPS fields a submit-time fix fills: per-field ON_SUBMIT, or every GPS field under schema.captureGpsOnSubmit.
    const gpsOnSubmit = (list: VisibilityFormField[]) => {
      const gps = list.filter((f) => f.type === 'GPS_POINT');
      return schema.captureGpsOnSubmit ? gps : gps.filter((f) => (f.captureTrigger ?? 'MANUAL') === 'ON_SUBMIT');
    };

    // 0) PARTIAL re-capture (CHANGES_REQUESTED): only the REJECTED CAMERA fields are
    //    re-captured + validated + submitted. Each rejected photo must carry a fresh media
    //    key; the per-photo geotag (captured at shutter time) provides its location. Everything
    //    else (approved photos, earlier answers) is carried forward by the server and NOT in the
    //    payload — EXCEPT the fields the last submission has no answer for (missingAdded, e.g. added
    //    to the form since): those are filled now (an ON_SUBMIT GPS one auto-filled, as in a fresh
    //    capture), validated like a fresh capture, and sent with the photos.
    if (partial) {
      const missingFields = fields.filter((f) => missingAdded.has(f.id));
      const evalOf = (vals: Record<string, unknown>) => ({ ...clauseValues, ...vals, ...reservedValues });
      let working: Record<string, unknown> = { ...values };
      if (missingFields.length > 0) {
        const candidates = gpsOnSubmit(missingFields);
        const filled = await fillSubmitGps(working, (vals) => candidates.filter((f) => isFieldVisible(f, evalOf(vals))));
        if (!filled) return;
        working = filled;
      }
      const errors: string[] = [];
      const formValues: Record<string, unknown> = {};
      for (const f of fields) {
        if (f.type !== 'CAMERA' || !rejectedIds.has(f.id)) continue;
        const media = readMediaValue(working[f.id]);
        if (!media.key) {
          errors.push(`"${f.label}" must be re-captured.`);
          continue;
        }
        formValues[f.id] = working[f.id];
      }
      if (missingFields.length > 0) {
        const evalMap = evalOf(working);
        // Validate ONLY the missing fields (the rest are earlier, already-accepted answers the server keeps).
        const { errors: missingErrors } = validateVisibilityValues(
          { ...schema, captureGpsOnSubmit: false, fields: missingFields },
          evalMap,
        );
        errors.push(...missingErrors);
        for (const f of missingFields) {
          if (!isFieldVisible(f, evalMap)) continue; // hidden → never sent (mirrors the validator)
          const v = working[f.id];
          if (v !== undefined) formValues[f.id] = v;
          // An earlier answer that no longer fits, left empty: send an explicit null — "the rep saw it and cleared it"
          // (the server refuses an unsent one, which only an old phone build that never showed it would do).
          else if (missingAdded.get(f.id) === 'INVALID') formValues[f.id] = null;
        }
      }
      if (errors.length > 0) {
        setFieldErrors(errors);
        return;
      }
      setBusy(true);
      try {
        await onSubmit(formValues);
      } catch (err) {
        setSubmitError(err instanceof Error ? err.message : 'Submit failed');
      } finally {
        setBusy(false);
      }
      return;
    }

    // 1) capture GPS at submit into every empty GPS field. Two triggers fill a single
    //    fix: a field whose own captureTrigger === 'ON_SUBMIT', and the top-level
    //    schema.captureGpsOnSubmit flag (which fills EVERY empty GPS_POINT field).
    //    ONLY fields VISIBLE for this outlet count (mirrors the server,
    //    api/src/visibility/visibility-location.helper.ts): a GPS field hidden by `visibleWhen`
    //    (e.g. "Geo Tag 2" shown only for a Privilege outlet) is never filled, never submitted
    //    (step 3 drops it) and never blocks the submit when it is empty. No fix is requested at all
    //    when every visible GPS field to fill already has one (no needless wait).
    const gpsCandidates = gpsOnSubmit(fields);
    const filled = await fillSubmitGps({ ...values }, (vals) =>
      gpsCandidates.filter((f) => isFieldVisible(f, { ...vals, ...reservedValues })),
    );
    if (!filled) return;
    const working: Record<string, unknown> = filled;

    // 2) client-side validation (mirrors the backend) — evaluated against the merged map
    //    so a conditional field keyed on an outlet attribute (e.g. a 2nd photo required
    //    for a given sub-program) is enforced live.
    const workingEval = { ...working, ...reservedValues };
    const { errors } = validateVisibilityValues(schema, workingEval);
    if (errors.length > 0) {
      setFieldErrors(errors);
      return;
    }

    // 3) build the payload — drop fields hidden by a `visibleWhen` clause so a stale
    //    value from a now-hidden field is never submitted (mirrors the validator), using
    //    the merged map for the same reason as above.
    const formValues: Record<string, unknown> = {};
    for (const f of fields) {
      if (!isFieldVisible(f, workingEval)) continue;
      const v = working[f.id];
      if (v !== undefined) formValues[f.id] = v;
    }
    // Defensive: never submit a reserved outlet-context key (`__…__`) — they are
    // evaluation-only and the backend re-derives them authoritatively.
    for (const k of Object.keys(formValues)) {
      if (/^__.*__$/.test(k)) delete formValues[k];
    }

    setBusy(true);
    try {
      await onSubmit(formValues);
    } catch (err) {
      setSubmitError(err instanceof Error ? err.message : 'Submit failed');
    } finally {
      setBusy(false);
    }
  }, [values, fields, schema, captureGps, onSubmit, reservedValues, partial, rejectedIds, requireLocation, preciseGps, missingAdded, clauseValues]);

  // Block submit while ANY field is still uploading (L2): an optional CAMERA photo mid-
  // upload would otherwise be silently omitted from formValues by a submit that races it.
  const uploadingAny = Object.values(uploading).some(Boolean);
  const locatingAny = !uploadingAny && Object.values(capturePending).some(Boolean);
  const disabled = submitting || busy || uploadingAny || locatingAny;

  // ── Render ────────────────────────────────────────────────────────────────
  return (
    <div className="space-y-4">
      {partial && (
        <div data-testid="partial-recapture-note" className="flex items-start gap-2 bg-amber-50 border border-amber-200 rounded-xl px-3 py-2.5">
          <AlertCircle className="h-3.5 w-3.5 text-amber-500 shrink-0 mt-0.5" />
          <p className="text-xs text-amber-700">
            Some photos were flagged — re-capture only the photos marked below. Your approved
            photos are kept and don&apos;t need re-shooting.
            {shownMissingCount > 0 && (
              <span data-testid="partial-recapture-missing-note">
                {/* One JS string, never multi-line JSX text after an {expression}: Next's SWC (16.2.6) drops the
                    leading space of such text when it holds an entity (&apos;) → staging showed "a questionyour".
                    vitest (esbuild) keeps the space, so a test alone could not catch it. */}
                {shownMissingCount === 1
                  ? " The form also has a question your last submission didn't answer — see the field marked below."
                  : " The form also has questions your last submission didn't answer — see the fields marked below."}
              </span>
            )}
          </p>
        </div>
      )}
      {/* The last-photos list status, ONCE above the rows (one live region; a failure's message + at most one Retry). */}
      {partial && lastPhotos && <LastPhotosNotice state={lastPhotos} />}

      {fields.map((field) => {
        if (!isFieldVisible(field, evalValues)) return null;

        // PARTIAL mode: show ONLY CAMERA fields. Rejected ones are editable (re-capture);
        // approved/pending ones render read-only as "carried forward"; non-camera fields hide —
        // EXCEPT a field the last submission has no answer for (missingAdded): editable, with a note why.
        if (partial) {
          if (missingAdded.has(field.id)) {
            const reason = missingAdded.get(field.id) ?? 'ADDED';
            const noteId = `recapture-note-${field.id}`;
            return (
              <div
                key={field.id}
                data-testid={`recapture-missing-${field.id}`}
                // The note describes the whole field block (photo / location / choice controls) and, below, the input
                // itself (text / number / date / dropdown).
                role="group"
                aria-describedby={noteId}
                className="space-y-1.5"
              >
                <div className="flex items-start gap-2 bg-blue-50 border border-blue-200 rounded-xl px-3 py-2">
                  <AlertCircle className="h-3.5 w-3.5 text-blue-500 shrink-0 mt-0.5" aria-hidden />
                  <p id={noteId} className="text-[11px] text-blue-800">
                    {recaptureFieldNote(reason, isFieldRequired(field, evalValues), field.type === 'CAMERA')}
                  </p>
                </div>
                <FieldRenderer
                  describedBy={noteId}
                  field={field}
                  values={evalValues}
                  setValue={setValue}
                  uploading={Boolean(uploading[field.id])}
                  uploadFile={uploadFile}
                  captureGps={captureGps}
                  preciseGps={preciseGps}
                  requireLocation={requireLocation}
                  cameraPaused={cameraPaused}
                  captureHold={captureHold}
                  markCapturePending={markCapturePending}
                  measureDistance={measuredIds.has(field.id) ? measureFenceDistance : undefined}
                  guide={guide}
                />
              </div>
            );
          }
          if (field.type !== 'CAMERA') return null;
          if (rejectedIds.has(field.id)) {
            const rev = photoReviews?.[field.id];
            return (
              <div key={field.id} className="space-y-1.5">
                <div className="flex items-start gap-2 bg-red-50 border border-red-200 rounded-xl px-3 py-2">
                  <AlertCircle className="h-3.5 w-3.5 text-red-500 shrink-0 mt-0.5" />
                  <p className="text-[11px] text-red-700">
                    <span className="font-semibold">Flagged for re-capture</span>
                    {/* "Code label — words" (the shared rep-facing format); never a silent flag. */}
                    {` · ${visibilityReasonDisplay(rev?.reason, rev?.reasonCode) || VISIBILITY_NO_REASON}`}
                  </p>
                </div>
                {lastPhotos && (
                  // The flagged photo itself, small — so the rep sees what went wrong before re-shooting.
                  <LastPhotoRow
                    state={lastPhotos}
                    fieldId={field.id}
                    alt={lastPhotoAlt('Your last', field.label)}
                    caption={<p className="text-xs font-medium text-gray-700">Your last photo <span className="font-normal text-gray-500">· {field.label}</span></p>}
                    onOpen={openLastPhoto}
                    testId={`last-photo-${field.id}`}
                  />
                )}
                {previousAttempts && (previousAttempts.counts[field.id] ?? 0) > 0 && (
                  // Every earlier photo of this field this window (oldest → newest) with why each was sent back.
                  <PreviousAttempts
                    captureId={previousAttempts.captureId}
                    fieldId={field.id}
                    label={field.label}
                    count={previousAttempts.counts[field.id]}
                    defaultOpen
                    testId={`previous-attempts-${field.id}`}
                  />
                )}
                <FieldRenderer
                  field={field}
                  values={evalValues}
                  setValue={setValue}
                  uploading={Boolean(uploading[field.id])}
                  uploadFile={uploadFile}
                  captureGps={captureGps}
                  preciseGps={preciseGps}
                  requireLocation={requireLocation}
                  cameraPaused={cameraPaused}
                  captureHold={captureHold}
                  markCapturePending={markCapturePending}
                  measureDistance={measuredIds.has(field.id) ? measureFenceDistance : undefined}
                  guide={guide}
                />
              </div>
            );
          }
          return (
            <CarriedForwardPhoto
              key={field.id}
              field={field}
              review={photoReviews?.[field.id]}
              lastPhotos={lastPhotos}
              onOpen={openLastPhoto}
            />
          );
        }

        const retakePhoto =
          field.type === 'CAMERA' && rejectedRetake ? rejectedRetake.photos.find((p) => p.fieldId === field.id) : undefined;
        if (retakePhoto && rejectedRetake) {
          return (
            <div key={field.id} className="space-y-1.5">
              <RejectedFieldHistory
                captureId={rejectedRetake.captureId}
                photo={retakePhoto}
                captureReason={rejectedRetake.captureReason}
                testId={`retake-history-${field.id}`}
              />
              <FieldRenderer
                field={field}
                values={evalValues}
                setValue={setValue}
                uploading={Boolean(uploading[field.id])}
                uploadFile={uploadFile}
                captureGps={captureGps}
                preciseGps={preciseGps}
                requireLocation={requireLocation}
                cameraPaused={cameraPaused}
                captureHold={captureHold}
                markCapturePending={markCapturePending}
                measureDistance={measuredIds.has(field.id) ? measureFenceDistance : undefined}
                guide={guide}
              />
            </div>
          );
        }

        return (
          <FieldRenderer
            key={field.id}
            field={field}
            values={evalValues}
            setValue={setValue}
            uploading={Boolean(uploading[field.id])}
            uploadFile={uploadFile}
            captureGps={captureGps}
            preciseGps={preciseGps}
            requireLocation={requireLocation}
            cameraPaused={cameraPaused}
            captureHold={captureHold}
            markCapturePending={markCapturePending}
            measureDistance={measuredIds.has(field.id) ? measureFenceDistance : undefined}
            guide={guide}
          />
        );
      })}

      <button
        type="button"
        onClick={handleSubmit}
        disabled={disabled}
        // Geo-fence tenants only (undefined → no attribute → Deoleo's DOM byte-identical).
        data-testid={preciseGps ? 'visibility-submit' : undefined}
        className="w-full py-3 rounded-xl text-sm font-bold transition-all
          disabled:opacity-40 disabled:cursor-not-allowed
          bg-[var(--brand-primary)] text-white hover:bg-[var(--brand-primary-dark)]
          active:scale-[0.98] flex items-center justify-center gap-2"
      >
        {submitLocating ? (
          <>
            <Loader2 className="h-4 w-4 animate-spin" /> Getting location…
          </>
        ) : submitting || busy ? (
          <>
            <Loader2 className="h-4 w-4 animate-spin" /> Submitting…
          </>
        ) : uploadingAny ? (
          <>
            <Loader2 className="h-4 w-4 animate-spin" /> Uploading photo…
          </>
        ) : locatingAny ? (
          <>
            <Loader2 className="h-4 w-4 animate-spin" /> Getting location…
          </>
        ) : partial ? (
          'Submit re-capture'
        ) : (
          'Submit capture'
        )}
      </button>

      {fieldErrors.length > 0 && (
        <div role="alert" className="bg-red-50 border border-red-200 rounded-xl px-3 py-2.5 space-y-1">
          {fieldErrors.map((e, i) => (
            <p key={i} className="text-xs text-red-700 flex items-start gap-1.5">
              <AlertCircle className="h-3.5 w-3.5 text-red-500 shrink-0 mt-0.5" />
              {e}
            </p>
          ))}
        </div>
      )}

      {submitError && fieldErrors.length === 0 && (
        <div role="alert" className="flex items-start gap-2 bg-red-50 border border-red-200 rounded-xl px-3 py-2.5">
          <AlertCircle className="h-3.5 w-3.5 text-red-500 shrink-0 mt-0.5" />
          <p className="text-xs text-red-700">{submitError}</p>
        </div>
      )}

      {/* Portalled to <body> (like GuideImageViewer): the form sits inside the sheet's `hidden={locationGate.blocking}`
          area, and a viewer hidden there would keep the body scroll lock + focus trap with nothing on screen. */}
      {viewer !== null && viewerPhotos && typeof document !== 'undefined' &&
        createPortal(
          <SalesPhotoLightbox
            photos={viewerPhotos}
            index={viewer}
            onIndexChange={setViewer}
            onClose={() => setViewer(null)}
            windowClosed={lastPhotos?.kind === 'ready' ? lastPhotos.data.windowClosed : false}
            captureReason={lastPhotos?.kind === 'ready' ? lastPhotos.data.captureReason : null}
          />,
          document.body,
        )}
    </div>
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// Per-field renderer
// ─────────────────────────────────────────────────────────────────────────────

interface FieldRendererProps {
  field: VisibilityFormField;
  values: Record<string, unknown>;
  setValue: (id: string, v: unknown) => void;
  uploading: boolean;
  uploadFile: (fieldId: string, file: File, opts?: { store?: boolean }) => Promise<string | null>;
  captureGps: (opts?: { maxMs?: number }) => Promise<GpsCapture | null>;
  /** Geo-fence tenants (Bajaj): drives the "Getting a precise location…" capture label. */
  preciseGps: boolean;
  /** Location gate: a location-tagged photo without a fix is not kept. */
  requireLocation?: boolean;
  /** Location gate: the live camera preview is closed while the location guide covers the form. */
  cameraPaused?: boolean;
  /** Shutter held while the programme settings load. */
  captureHold?: boolean;
  /** Marks a photo as mid-capture (upload + GPS fix) so the form blocks Submit until it is stored. */
  markCapturePending?: (fieldId: string, pending: boolean) => void;
  /** Display only: the server fence distance for this field's fix (fenced fields only; see fenceMeasuredFieldIds). */
  measureDistance?: (fix: GpsCapture) => Promise<FenceDistance>;
  /** Visibility Guide (display only): drives this CAMERA field's guide box (D2a). */
  guide?: GuideResolution | null;
  /** Partial re-capture: id of the note explaining why this field is shown (aria-describedby on the input). */
  describedBy?: string;
}

function FieldRenderer(props: FieldRendererProps) {
  const { field, values, setValue, describedBy } = props;
  const val = values[field.id];
  const req = isFieldRequired(field, values);

  switch (field.type) {
    case 'CAMERA':
      return <CameraField {...props} req={req} />;

    case 'GPS_POINT':
      return <GpsField {...props} req={req} />;

    case 'NUMBER':
      return (
        <Labeled field={field} req={req}>
          <input
            id={field.id}
            type="number"
            aria-describedby={describedBy}
            className={inputCls}
            value={String(val ?? '')}
            placeholder={field.placeholder}
            onChange={(e) => setValue(field.id, e.target.value)}
          />
        </Labeled>
      );

    case 'DATE':
      return (
        <Labeled field={field} req={req}>
          <input
            id={field.id}
            type="date"
            aria-describedby={describedBy}
            className={inputCls}
            value={String(val ?? '')}
            onChange={(e) => setValue(field.id, e.target.value)}
          />
        </Labeled>
      );

    case 'TEXTAREA':
      return (
        <Labeled field={field} req={req}>
          <textarea
            id={field.id}
            rows={3}
            aria-describedby={describedBy}
            className={inputCls}
            value={String(val ?? '')}
            placeholder={field.placeholder}
            onChange={(e) => setValue(field.id, e.target.value)}
          />
        </Labeled>
      );

    case 'DROPDOWN':
      return (
        <Labeled field={field} req={req}>
          <select
            id={field.id}
            aria-describedby={describedBy}
            className={inputCls}
            value={String(val ?? '')}
            onChange={(e) => setValue(field.id, e.target.value)}
          >
            <option value="">Select…</option>
            {(field.options ?? []).map((opt) => (
              <option key={opt} value={opt}>
                {opt}
              </option>
            ))}
          </select>
        </Labeled>
      );

    case 'MULTI_SELECT': {
      const selected = Array.isArray(val) ? (val as string[]) : [];
      const toggle = (opt: string) => {
        const next = selected.includes(opt)
          ? selected.filter((o) => o !== opt)
          : [...selected, opt];
        setValue(field.id, next);
      };
      return (
        <Labeled field={field} req={req}>
          <div className="space-y-1.5">
            {(field.options ?? []).map((opt) => (
              <label key={opt} className="flex items-center gap-2 text-sm text-gray-700">
                <input
                  type="checkbox"
                  checked={selected.includes(opt)}
                  onChange={() => toggle(opt)}
                  aria-label={`${field.label}: ${opt}`}
                />
                {opt}
              </label>
            ))}
          </div>
        </Labeled>
      );
    }

    case 'TOGGLE': {
      const on = val === true || val === 'true' || val === 'yes' || val === '1';
      return (
        <Labeled field={field} req={req}>
          <label className="flex items-center gap-2 text-sm text-gray-700">
            <input
              type="checkbox"
              role="switch"
              checked={on}
              aria-label={field.label}
              onChange={(e) => setValue(field.id, e.target.checked)}
            />
            {on ? 'Yes' : 'No'}
          </label>
        </Labeled>
      );
    }

    // ── TEXT (default) ───────────────────────────────────────────────────────
    default:
      return (
        <Labeled field={field} req={req}>
          <input
            id={field.id}
            type="text"
            aria-describedby={describedBy}
            className={inputCls}
            value={String(val ?? '')}
            placeholder={field.placeholder}
            onChange={(e) => setValue(field.id, e.target.value)}
          />
        </Labeled>
      );
  }
}

// ── Shared label wrapper ──────────────────────────────────────────────────────

function Labeled({
  field, req, children,
}: {
  field: VisibilityFormField;
  req: boolean;
  children: React.ReactNode;
}) {
  return (
    <div>
      <label htmlFor={field.id} className={labelCls}>
        {field.label}
        <RequiredStar show={req} />
      </label>
      {children}
      {field.helpText && <p className={helpCls}>{field.helpText}</p>}
    </div>
  );
}

// ── Camera field (native rear-camera, instruction + sample thumbnail, D9/D16) ──

function CameraField({ field, values, setValue, uploading, uploadFile, captureGps, preciseGps, requireLocation = false, cameraPaused = false, captureHold = false, markCapturePending, measureDistance, guide = null, req }: FieldRendererProps & { req: boolean }) {
  const inputRef = useRef<HTMLInputElement>(null);
  // Read back through readMediaValue so BOTH a legacy bare-key string and a per-photo
  // `{ key, geo }` value resolve to the same shape (full backward-compat).
  const media = readMediaValue(values[field.id]);
  const key = media.key;
  const geo = media.geo;
  // The SERVER fence's distance for this photo's fix (fenced photos only) — never the phone's ±accuracy.
  const distance = useFenceDistance(key ? geo : null, measureDistance);
  // Gallery is suppressed by default for visibility (native camera only); an authoring
  // `noGallery === false` re-enables the gallery fallback.
  const cameraOnly = field.noGallery !== false;
  // Cap-violation message (D2) — a present-but-too-imprecise shutter fix rejects the shot.
  const [capError, setCapError] = useState('');
  // Local object-URL preview of the JUST-captured photo so the rep SEES what they shot (KYC-enrollment
  // parity). We show this local blob rather than the uploaded key — sales-side server read-back of the
  // media isn't guaranteed, so the local preview is the reliable source for "this is what you captured".
  const [localPreview, setLocalPreview] = useState('');
  const localPreviewRef = useRef('');
  const setPreviewFromFile = (file: File) => {
    if (localPreviewRef.current) { try { URL.revokeObjectURL(localPreviewRef.current); } catch { /* ignore */ } }
    let url = '';
    try { url = URL.createObjectURL(file); } catch { url = ''; }
    localPreviewRef.current = url;
    setLocalPreview(url);
  };
  // Revoke the object URL on unmount (no leak).
  useEffect(() => () => {
    if (localPreviewRef.current) { try { URL.revokeObjectURL(localPreviewRef.current); } catch { /* ignore */ } }
  }, []);
  // Busy across the WHOLE geotag capture (upload + GPS fix). `uploading` alone flips false the
  // instant the upload finishes, while `captureGps()` can still be pending up to 15–20 s — without
  // this the button re-enables mid-fix (double-capture race) with no "getting location" feedback.
  const [busy, setBusy] = useState(false);

  // Shared capture handler — fed IDENTICALLY by the live camera's `onCapture(file)`
  // (camera-only fields) and the gallery `<input onChange>` (noGallery === false). So the
  // preview thumbnail, per-photo geotag GPS, required validation, partial-recapture and the
  // submit payload all keep working regardless of how the File was obtained.
  const handleFile = async (file: File) => {
    setCapError('');
    // Location gate (switch-on tenants): a fence-required photo records its fix even without `geotag` — the server
    // requires a fix on every location-tagged photo (audit #2). Switch-off tenants: unchanged (geotag only).
    if (field.geotag || (requireLocation && field.geoFenceRequired === true)) {
      // Per-photo geotag: fetch a GPS fix AT SHUTTER TIME (the moment the photo is taken),
      // concurrently with the upload. `store: false` — this caller owns the stored shape.
      setBusy(true);
      markCapturePending?.(field.id, true);
      try {
        const [uploadedKey, fix] = await Promise.all([
          uploadFile(field.id, file, { store: false }),
          // Geo-fence tenants: the photo waits up to GEO_ACQUIRE_PHOTO_MAX_MS (15 s) for a fix — indoors a
          // cold GPS often needs >5 s. Early-accept still ends it at once with good signal. Ignored on the
          // non-gated single-shot path (its own getCurrentPosition timeout applies).
          captureGps({ maxMs: GEO_ACQUIRE_PHOTO_MAX_MS }),
        ]);
        if (!uploadedKey) return; // upload failed — error already surfaced (submitError)
        // Location gate (requireLocation tenants only): a location-tagged photo with NO fix is not kept.
        if (!fix && requireLocation) {
          setCapError(LOCATION_REQUIRED_PHOTO_MESSAGE);
          return; // photo NOT stored → the rep retakes once location works
        }
        // D2 accuracy cap: a PRESENT-but-too-imprecise fix rejects the shot. A missing fix
        // (denied / timed out) does NOT block — store `{ key }` and let the backend flag it
        // (geo-fence unverifiable).
        if (
          fix &&
          typeof field.gpsMaxAccuracy === 'number' &&
          typeof fix.accuracy === 'number' &&
          fix.accuracy > field.gpsMaxAccuracy
        ) {
          // No ±accuracy figure for the rep (owner 2026-11-28 — it reads as the distance from the outlet).
          setCapError('Location not precise enough — move to open sky and re-capture.');
          return; // photo NOT stored → field stays uncaptured, the rep can re-capture
        }
        setValue(field.id, fix ? { key: uploadedKey, geo: fix } : { key: uploadedKey });
        setPreviewFromFile(file); // show the shot back to the rep
      } finally {
        setBusy(false);
        markCapturePending?.(field.id, false);
      }
    } else {
      // Non-geotag CAMERA: uploadFile stores the bare key string.
      const uploadedKey = await uploadFile(field.id, file);
      if (uploadedKey) setPreviewFromFile(file); // show the shot back to the rep
    }
  };

  // Gallery path wrapper (noGallery === false): read the chosen File + reset the input
  // (so re-picking the SAME file fires onChange again) then run the shared handler.
  const onFileInput = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (inputRef.current) inputRef.current.value = '';
    if (!file) return;
    await handleFile(file);
  };

  // Clears a captured photo so the live camera (camera-only) re-mounts for a re-shoot.
  const clearCapture = () => {
    setCapError('');
    if (localPreviewRef.current) { try { URL.revokeObjectURL(localPreviewRef.current); } catch { /* ignore */ } localPreviewRef.current = ''; }
    setLocalPreview('');
    setValue(field.id, undefined);
  };

  return (
    <Labeled field={field} req={req}>
      {field.instruction && (
        <p data-testid={`camera-instruction-${field.id}`} className="text-xs text-gray-600 mb-1.5">
          {field.instruction}
        </p>
      )}
      {field.sampleImageKey && (
        <img
          data-testid={`camera-sample-${field.id}`}
          src={mediaViewUrl(field.sampleImageKey)}
          alt={`${field.label} — sample`}
          className="mb-2 h-24 w-auto rounded-lg border border-gray-200 object-cover"
        />
      )}
      {guide && <GuidePhotoBox guide={guide} fieldId={field.id} className="mb-2" />}
      {key ? (
        <div className="space-y-1.5">
          {/* Show the captured photo back to the rep (KYC-enrollment parity). Prefer the local blob
              (reliable); fall back to the uploaded media URL, hidden on a read-back error. */}
          {(localPreview || mediaViewUrl(key)) && (
            // eslint-disable-next-line @next/next/no-img-element
            <img
              src={localPreview || mediaViewUrl(key)}
              alt={`${field.label} — captured`}
              data-testid={`camera-${field.id}-captured-img`}
              className="w-full max-h-56 rounded-xl border border-gray-200 object-cover"
              onError={(e) => { (e.currentTarget as HTMLImageElement).style.display = 'none'; }}
            />
          )}
          <div className="flex items-center gap-2 px-3 py-2.5 bg-green-50 border border-green-200 rounded-xl">
            <CheckCircle className="h-3.5 w-3.5 text-green-500 shrink-0" />
            <span className="text-xs text-green-700 font-medium truncate">Photo captured</span>
            <button
              type="button"
              onClick={cameraOnly ? clearCapture : () => inputRef.current?.click()}
              className="ml-auto text-[10px] text-green-600 underline"
            >
              Retake
            </button>
          </div>
          {geo ? (
            // Neutral tone — a captured fix is NOT "inside the fence" (the client can't know the
            // verdict); avoid a green ✓ that reads as approval. No phone ±accuracy (owner 2026-11-28): a fenced photo
            // shows the server fence's distance instead; no distance known → just "location captured".
            distance.kind !== 'none' ? (
              <FenceDistanceLine state={distance} testId={`camera-${field.id}-distance`} />
            ) : (
              <p className="flex items-center gap-1 text-xs text-gray-500 font-medium">
                <MapPin className="h-3 w-3 shrink-0" />
                location captured
              </p>
            )
          ) : field.geotag ? (
            // Geotag requested but no fix obtained — tell the rep, since a fence-required photo
            // with no location gets flagged for review.
            <p className="flex items-center gap-1 text-xs text-amber-600 font-medium">
              <AlertCircle className="h-3 w-3 shrink-0" />
              saved without location — Retake to add it
            </p>
          ) : null}
        </div>
      ) : cameraOnly && cameraPaused ? (
        // Location gate: the guide covers the form — no live camera stream while hidden (it reopens on return).
        <p data-testid={`camera-${field.id}-paused`} className="text-xs text-gray-500">Camera paused until location is on.</p>
      ) : cameraOnly ? (
        // TRUE in-app live camera (getUserMedia) — the device gallery can NEVER open.
        // The captured File feeds the EXACT same handler the gallery input used.
        <div className="space-y-1">
          <CameraCapture
            onCapture={handleFile}
            disabled={uploading || busy || captureHold}
            facingMode="environment"
            testIdPrefix={`camera-${field.id}`}
            aria-label={field.label}
          />
          {(uploading || busy) && (
            <p className="flex items-center gap-1.5 text-xs text-gray-500">
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
              {busy ? (preciseGps ? 'Getting a precise location…' : 'Getting location…') : 'Uploading…'}
            </p>
          )}
        </div>
      ) : (
        <button
          type="button"
          onClick={() => inputRef.current?.click()}
          disabled={uploading || busy || captureHold}
          className="w-full flex items-center justify-center gap-2 py-2.5 border-2 border-dashed border-gray-200 rounded-xl text-sm text-gray-500 hover:border-[var(--brand-primary)] hover:text-[var(--brand-primary)] disabled:opacity-50 transition-colors"
        >
          {uploading || busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <Camera className="h-4 w-4" />}
          {busy ? (preciseGps ? 'Getting a precise location…' : 'Getting location…') : uploading ? 'Uploading…' : 'Capture photo'}
        </button>
      )}
      {capError && (
        <p className="text-xs text-red-600 flex items-start gap-1.5 mt-1.5 bg-red-50 border border-red-200 rounded-xl px-3 py-2.5">
          <AlertCircle className="h-3.5 w-3.5 text-red-500 shrink-0 mt-0.5" />
          {capError}
        </p>
      )}
      {/* Gallery fallback input — ONLY for an author-opted gallery field (noGallery === false).
          A camera-only field never renders this (no gallery can open); it uses CameraCapture. */}
      {!cameraOnly && (
        <input
          ref={inputRef}
          type="file"
          accept="image/*"
          className="hidden"
          aria-label={field.label}
          onChange={onFileInput}
        />
      )}
    </Labeled>
  );
}

// ── Carried-forward photo (partial re-capture, read-only) ──────────────────────

/**
 * A CAMERA field that was APPROVED (or left pending) in the prior review and is carried
 * forward by the server on a partial re-capture — shown read-only so the rep sees it is
 * kept and must NOT re-shoot it. With `lastPhotos` (owner 2026-12-10) the kept photo itself shows as a thumbnail
 * (tap → full-screen viewer) beside the same words; without it, just the status chip.
 */
function CarriedForwardPhoto({
  field, review, lastPhotos, onOpen,
}: {
  field: VisibilityFormField;
  review?: VisibilityPhotoReview;
  lastPhotos?: LastPhotosState | null;
  onOpen: (fieldId: string) => void;
}) {
  const approved = review?.status === 'APPROVED';
  // Once the last photos are known, a field with no photo on record must not claim a photo was "kept".
  const notInLast = lastPhotos?.kind === 'ready' && !lastPhotoFor(lastPhotos, field.id);
  const text = notInLast ? (
    <span className="flex items-start gap-1.5 text-xs text-gray-600 font-medium">
      <MinusCircle className="h-3.5 w-3.5 shrink-0 mt-px text-gray-400" aria-hidden />
      Not in your last submission
    </span>
  ) : (
    <span className="flex items-start gap-1.5 text-xs text-gray-600 font-medium">
      <CheckCircle className={`h-3.5 w-3.5 shrink-0 mt-px ${approved ? 'text-green-500' : 'text-gray-400'}`} />
      {approved ? 'Approved — kept from your last submission' : 'Kept from your last submission'}
    </span>
  );
  return (
    <div data-testid={`carried-forward-${field.id}`}>
      <label className={labelCls}>{field.label}</label>
      <div className="px-3 py-2.5 bg-gray-50 border border-gray-200 rounded-xl">
        {lastPhotos ? (
          <LastPhotoRow
            state={lastPhotos}
            fieldId={field.id}
            alt={lastPhotoAlt(approved ? 'Approved' : 'Your last', field.label)}
            caption={text}
            onOpen={onOpen}
            testId={`kept-photo-${field.id}`}
          />
        ) : (
          text
        )}
      </div>
    </div>
  );
}

// ── GPS field ─────────────────────────────────────────────────────────────────

/** Geo-fence tenants: a manual Re-capture that got no fix while an earlier location is still stored. */
export const GPS_RECAPTURE_KEPT_MESSAGE = "Couldn't refresh your location — your earlier location is kept.";

function GpsField({ field, values, setValue, captureGps, preciseGps, markCapturePending, measureDistance, req }: FieldRendererProps & { req: boolean }) {
  // Geo-fence tenants only (`preciseGps` = features.outletMasterGeo, i.e. Bajaj). NOT requireLocation: the
  // location gate defaults ON for every tenant incl. Deoleo, which must keep the exact existing call + copy.
  const gated = preciseGps;
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const v = values[field.id] as GpsCapture | undefined;
  // The SERVER fence's distance for this fix (the fenced GPS field of a GPS-point form only) — never ±accuracy.
  const distance = useFenceDistance(v && typeof v.lat === 'number' ? v : null, measureDistance);
  const auto = (field.captureTrigger ?? 'MANUAL') === 'ON_SUBMIT';

  const capture = async () => {
    setLoading(true);
    setError('');
    // Same Submit block as a photo: a manual location still being fetched is not yet stored.
    markCapturePending?.(field.id, true);
    let fix: GpsCapture | null = null;
    try {
      // Gated tenants: the manual capture waits up to GEO_ACQUIRE_PHOTO_MAX_MS (15 s), same as the photo.
      fix = await (gated ? captureGps({ maxMs: GEO_ACQUIRE_PHOTO_MAX_MS }) : captureGps());
    } finally {
      setLoading(false);
      markCapturePending?.(field.id, false);
    }
    if (fix) setValue(field.id, fix);
    else {
      // Say plainly when a failed RE-capture leaves the earlier stored location in place (gated tenants).
      // `v` = the value at tap time; a failed capture never clears it, so it is what stays stored.
      const hadEarlier = !!v && typeof v.lat === 'number';
      setError(gated && hadEarlier ? GPS_RECAPTURE_KEPT_MESSAGE : 'Could not get location. Please try again.');
    }
  };

  return (
    <Labeled field={field} req={req}>
      {v && typeof v.lat === 'number' ? (
        <div className="flex items-center gap-2 px-3 py-2.5 bg-green-50 border border-green-200 rounded-xl">
          <CheckCircle className="h-3.5 w-3.5 text-green-500 shrink-0" />
          <span className="text-xs text-green-700 font-medium">
            {v.lat.toFixed(6)}, {v.lng.toFixed(6)}
          </span>
          {gated ? (
            // Geo-fence tenants: the re-capture can wait up to 15 s — show it is working and block a
            // second tap (which would only join the same acquisition). Deoleo keeps the exact link below.
            <button
              type="button"
              onClick={capture}
              disabled={loading}
              aria-busy={loading}
              data-testid={`gps-${field.id}-recapture`}
              className="ml-auto inline-flex items-center gap-1 text-[10px] text-green-600 underline disabled:opacity-60 disabled:no-underline"
            >
              {loading && <Loader2 className="h-3 w-3 animate-spin" />}
              {loading ? 'Getting location…' : 'Re-capture'}
            </button>
          ) : (
            <button type="button" onClick={capture} className="ml-auto text-[10px] text-green-600 underline">
              Re-capture
            </button>
          )}
        </div>
      ) : (
        <button
          type="button"
          onClick={capture}
          disabled={loading}
          className="w-full flex items-center justify-center gap-2 py-2.5 border border-dashed border-green-300 bg-green-50 rounded-xl text-sm font-medium text-green-700 hover:bg-green-100 disabled:opacity-50 transition-colors"
        >
          {loading ? <Loader2 className="h-4 w-4 animate-spin" /> : <MapPin className="h-4 w-4" />}
          {loading ? 'Getting location…' : auto ? 'Capture (auto on submit)' : 'Capture location'}
        </button>
      )}
      {v && typeof v.lat === 'number' && (
        <FenceDistanceLine state={distance} testId={`gps-${field.id}-distance`} className="mt-1" />
      )}
      {error && <p className="text-xs text-red-500 mt-1">{error}</p>}
    </Labeled>
  );
}

export default VisibilityCaptureForm;
