/**
 * visibility-types.ts — Shared TypeScript contract for the Visibility (POSM)
 * feature (VISIBILITY-POSM-DESIGN.md §2/§5/§6). The FE mirror of the backend's
 * `api/src/visibility/visibility-types.ts` + `visibility-form.helper.ts` shapes.
 *
 * This is the single source of truth the canonical client (`lib/visibility.ts`), the
 * shared capture renderer (`components/visibility/VisibilityCaptureForm.tsx`), and the
 * admin + sales streams all code against.
 *
 * Cloned-and-adapted from the Scheme FE contract (`lib/scheme-types.ts`) — it does NOT
 * import from or depend on the scheme feature. Visibility is a deliberately TRIMMED
 * capture instrument: photos + geo + a few classification fields, NO reward / points /
 * calculation / lookup / consent-OTP surface.
 *
 * A handful of PURE form-logic helpers (visibility / conditional-required / validate)
 * live here too so the renderer + its tests can evaluate the exact same rules the
 * backend enforces on submit — no React, no network, unit-testable.
 */

import type { GuideResolution } from '@/lib/visibility-guide-types';

// ─────────────────────────────────────────────────────────────────────────────
// Field-type palette — mirrors FORM_FIELD_TYPES in api/.../visibility-types.ts
// ─────────────────────────────────────────────────────────────────────────────

export const FORM_FIELD_TYPES = [
  'TEXT',
  'TEXTAREA',
  'NUMBER',
  'DATE',
  'DROPDOWN',
  'MULTI_SELECT',
  'TOGGLE',
  'CAMERA',
  'GPS_POINT',
] as const;
export type VisibilityFormFieldType = (typeof FORM_FIELD_TYPES)[number];

/** Field types whose captured value is a stored GCS object key (media). Visibility = CAMERA only. */
export const MEDIA_FIELD_TYPES: ReadonlySet<VisibilityFormFieldType> =
  new Set<VisibilityFormFieldType>(['CAMERA']);

/** GPS capture trigger — when the location fix is taken. */
export const GPS_CAPTURE_TRIGGERS = ['ON_SUBMIT', 'ON_PHOTO', 'MANUAL'] as const;
export type GpsCaptureTrigger = (typeof GPS_CAPTURE_TRIGGERS)[number];

/** Clause operators — mirror of the api copy. `in` = "is one of" over the clause's `values` (normalised match). */
export const VISIBLE_WHEN_OPS = ['eq', 'neq', 'gt', 'lt', 'contains', 'in'] as const;
export type VisibleWhenOp = (typeof VISIBLE_WHEN_OPS)[number];

/** Max entries in an `in` clause's `values` list — mirror of the api CLAUSE_IN_MAX_VALUES. */
export const CLAUSE_IN_MAX_VALUES = 100;

/**
 * The `in` comparison key: trimmed, internal whitespace collapsed, lower-cased. MUST stay byte-identical with the api
 * copy (api/src/visibility/visibility-types.ts) — the phone and the server decide the same photo.
 */
export function normaliseClauseValue(s: string): string {
  return s.trim().replace(/\s+/g, ' ').toLowerCase();
}

// ─────────────────────────────────────────────────────────────────────────────
// Outlet-attribute condition sources (mirror of api/.../visibility-types.ts)
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Reserved synthetic condition fieldIds that resolve from the OUTLET (not the form) —
 * so a `visibleWhen` / `requiredWhen` clause can key on an outlet attribute such as its
 * Sub-Program. The capture renderer merges these into the values map before clause
 * evaluation (live show/hide + required-marker); the builder whitelists them as valid
 * clause sources. MUST stay in sync with the api copy
 * (`api/src/visibility/visibility-types.ts`) — the SAME ids.
 *
 * Extensible at ~zero cost: `__outletType__` would follow the same mechanism.
 * Currently exposed: `__subProgram__` (← `Outlet.programCategory`) and `__program__` (← `Outlet.programName`).
 */
export const OUTLET_CONTEXT_FIELD_IDS = ['__subProgram__', '__program__'] as const;
export type OutletContextFieldId = (typeof OUTLET_CONTEXT_FIELD_IDS)[number];

/** The outlet attributes exposed to conditional clauses, keyed by reserved id. */
export function outletContextValues(o: {
  programCategory?: string | null;
  programName?: string | null;
}): Record<string, string> {
  return {
    __subProgram__: (o.programCategory ?? '').trim(),
    __program__: (o.programName ?? '').trim(),
  };
}

/**
 * A single conditional clause: `values[fieldId] <op> value`. For op `in` the list is `values` (`value` unused, '');
 * every other op uses `value` and carries no `values` (the backend validator refuses a stray list).
 */
export interface VisibleWhen {
  fieldId: string;
  op: VisibleWhenOp;
  value: string;
  /** op `in` only — the accepted values ("is one of"). */
  values?: string[];
}

/** A single capture-form field — mirrors `FormField` in the backend visibility-types. */
export interface VisibilityFormField {
  id: string;
  type: VisibilityFormFieldType;
  label: string;
  required: boolean;
  placeholder?: string;
  helpText?: string;
  options?: string[];
  order: number;
  /** Show this field only while the clause evaluates true. */
  visibleWhen?: VisibleWhen;
  /** Make this field required only while the clause evaluates true (conditional-required). */
  requiredWhen?: VisibleWhen;
  /** GPS_POINT: when the location fix is captured. */
  captureTrigger?: GpsCaptureTrigger;
  /** GPS_POINT / geotag CAMERA: reject a fix whose reported accuracy (metres) exceeds this cap (D2); unset = no cap. */
  gpsMaxAccuracy?: number;
  /** CAMERA: suppress the gallery fallback — native camera capture only (D14). */
  noGallery?: boolean;
  /** CAMERA: capture a GPS fix at this photo's shutter time, embedded in the media value (per-photo geotag). */
  geotag?: boolean;
  /** CAMERA (visibility geo-fenced forms): this photo must be inside the geo-fence. Every fence-required photo with a fix must be inside; a fence-required photo with no fix → GEO_UNVERIFIABLE (flag, not a hard-fail). */
  geoFenceRequired?: boolean;
  /** CAMERA: what/how to shoot — shown to the rep at capture time (D9). */
  instruction?: string;
  /** CAMERA: a GCS key for a reference / sample image the rep can compare against (D16). */
  sampleImageKey?: string;
}

/**
 * The stored Visibility capture-form schema. `captureGpsOnSubmit` requires a
 * GPS_POINT field to store the fix into (enforced by validateFormSchema on the backend).
 */
export interface VisibilityFormSchema {
  captureGpsOnSubmit: boolean;
  fields: VisibilityFormField[];
}

/**
 * Whether a capture form actually PRODUCES a location the geo-fence can check (D10).
 * A form gives one in either of the server's two fence paths
 * (visibility-capture.service.ts):
 *   • PER-PHOTO path — at least one CAMERA field with `geotag` (the photo records its own
 *     shutter-time fix) AND `geoFenceRequired` (that fix is fence-checked). Each such photo
 *     carries its own location, so no separate GPS field is needed.
 *   • LEGACY path (no fence-required photo) — `captureGpsOnSubmit` (fills every GPS_POINT
 *     field on submit) or at least one GPS_POINT field.
 * A geotag-only photo (no `geoFenceRequired`) does NOT count: the server then takes the
 * legacy path and, with no GPS field, has nothing to fence (and refuses every capture on
 * tenants with an outlet reference). A `geoFenceRequired` photo without `geotag` records
 * no fix on most tenants, so it does not count either (the builder links the two boxes).
 * Used by the admin surfaces to warn/block when geo-fence is enabled but the form
 * would silently produce no location (defeating the fence — D10).
 */
export function formCapturesLocation(schema: VisibilityFormSchema | null | undefined): boolean {
  if (!schema) return false;
  const fields = schema.fields ?? [];
  if (fields.some((f) => f.type === 'CAMERA' && f.geotag === true && f.geoFenceRequired === true)) return true;
  if (schema.captureGpsOnSubmit === true) return true;
  return fields.some((f) => f.type === 'GPS_POINT');
}

/**
 * True when the form's location comes ONLY from photos that may not be taken: it has at least one
 * geotagged + fence-required CAMERA field, EVERY such photo is optional (not `required`) or
 * conditionally shown (`visibleWhen`), and there is no GPS_POINT field to fall back on. A capture
 * without those photos is saved with no location (flagged unverifiable when the geo-fence is on).
 * The builder shows a NON-blocking warning for it (the admin may intend it).
 */
export function fenceLocationMayBeMissing(schema: VisibilityFormSchema | null | undefined): boolean {
  if (!schema) return false;
  const fields = schema.fields ?? [];
  if (fields.some((f) => f.type === 'GPS_POINT')) return false;
  const fenced = fields.filter((f) => f.type === 'CAMERA' && f.geotag === true && f.geoFenceRequired === true);
  return fenced.length > 0 && fenced.every((f) => f.required !== true || f.visibleWhen != null);
}

/** A captured GPS fix (a GPS_POINT field's value). */
export interface GpsCapture {
  lat: number;
  lng: number;
  accuracy?: number;
  capturedAt?: string;
  /**
   * Milliseconds the FE spent acquiring this fix via the timed high-accuracy acquire
   * (geo-fence tenants only). Rides inside the stored media `geo` blob (persisted in
   * formValues JSON — no schema change). Absent on non-gated tenants' captures.
   */
  lockMs?: number;
}

/**
 * A stored media-field value: the legacy bare object-key string, OR a `{ key, geo? }`
 * object carrying that photo's own shutter-time GPS fix (per-photo geotag). Both shapes
 * are accepted everywhere for full backward-compat.
 */
export type MediaValue = string | { key: string; geo?: GpsCapture };

/**
 * Normalize a stored media-field value (bare key string OR `{key, geo}`) to a uniform
 * shape. Backward-compatible: a bare string yields `{ key, geo: undefined }`. Returns
 * `{ key: '' }` for empty/invalid input. A malformed `geo` is dropped (→ undefined)
 * rather than throwing.
 */
export function readMediaValue(v: unknown): { key: string; geo?: GpsCapture } {
  if (typeof v === 'string') return { key: v };
  if (v && typeof v === 'object' && typeof (v as { key?: unknown }).key === 'string') {
    return { key: (v as { key: string }).key, geo: normalizeGeo((v as { geo?: unknown }).geo) };
  }
  return { key: '' };
}

/** Loose geo validation: an object with numeric lat/lng → a GpsCapture; else undefined. */
function normalizeGeo(g: unknown): GpsCapture | undefined {
  if (!g || typeof g !== 'object' || Array.isArray(g)) return undefined;
  const o = g as Record<string, unknown>;
  if (typeof o.lat !== 'number' || typeof o.lng !== 'number') return undefined;
  return o as unknown as GpsCapture;
}

// ─────────────────────────────────────────────────────────────────────────────
// Per-tenant Visibility configuration (settings-backed)
// ─────────────────────────────────────────────────────────────────────────────

/** Geo-fence policy on capture (D10). */
export interface VisibilityGeoFence {
  enabled: boolean;
  radiusMeters: number;
}

/** Visibility (POSM) per-tenant capture configuration (D5/D6/D8/D10). */
export interface VisibilityConfig {
  /** Outlet scope = OutletType.code list (e.g. ["SSS","SSS_TOT"]); empty = none in scope yet. */
  outletScope: string[];
  /** Captures required per calendar month → windows. Integer 1..4. */
  frequencyPerMonth: number;
  /** SalesHierarchyLevel.code values that may capture (e.g. ["XSR","SO","ASM"]); empty = none. */
  allowedSalesLevels: string[];
  /** Geo-fence policy on capture (D10). */
  geoFence: VisibilityGeoFence;
  /** APPLIES-TO: narrow the in-scope outlets to these Outlet.programName values; empty/absent = every program. */
  programs?: string[];
  /** APPLIES-TO: narrow to these Outlet.programCategory (Sub-Program) values; empty/absent = every sub-program. */
  subPrograms?: string[];
  /**
   * Sales photo view (tenant-scoped): SalesHierarchyLevel.code values whose users see this month's capture photos of
   * their team's outlets in the sales app. Empty / absent = OFF.
   */
  salesPhotoViewLevels?: string[];
  /**
   * Approve-override (tenant-scoped): reviewers may approve a capture whose photo(s) were rejected. Present (true) only
   * when ON; absent = OFF.
   */
  allowApproveOverride?: boolean;
  /**
   * Override grace (tenant-scoped, owner 2027-01-01): "Approve anyway" stays allowed for this many whole IST days after a
   * window closes. Present only when 1–10; absent = 0 (no grace).
   */
  overrideGraceDays?: number;
  /**
   * Visibility campaigns (VISIBILITY-CAMPAIGNS-DESIGN.md): ADDITIVE (owner 2027-01-01) — the standing outlets stay, and
   * each live campaign adds its outlets for its months; the client Visibility Auditor reviews (standing + campaign). Present (true) only when ON; absent = OFF. Gifsy Admin only; needs frequencyPerMonth 1.
   */
  campaigns?: boolean;
}

// ─────────────────────────────────────────────────────────────────────────────
// Capture record + status + window-derived UI state
// ─────────────────────────────────────────────────────────────────────────────

/**
 * VisibilityCapture status enum (mirrors the Prisma enum).
 * `CHANGES_REQUESTED` (additive, per-photo-approval build) — some photos were REJECTED in
 * review, the window is NOT satisfied, and the rep must re-capture ONLY the flagged photos
 * (approved photos carry forward). `REJECTED` remains the whole-capture reject (re-shoot
 * everything) for back-compat.
 */
export const VISIBILITY_CAPTURE_STATUSES = [
  'SUBMITTED',
  'APPROVED',
  'REJECTED',
  'CHANGES_REQUESTED',
] as const;
export type VisibilityCaptureStatus = (typeof VISIBILITY_CAPTURE_STATUSES)[number];

/**
 * The per-outlet/per-window UI state derived by the backend (D7):
 *   due               — no capture yet, window open
 *   awaiting          — SUBMITTED, awaiting review
 *   approved          — APPROVED (window satisfied)
 *   rejected          — REJECTED (whole capture), re-opens the window (re-shoot all)
 *   changes_requested — CHANGES_REQUESTED (per-photo), re-opens the window (re-shoot the
 *                       flagged photos only). The backend may instead reuse `rejected`
 *                       here while setting the capture `status` to CHANGES_REQUESTED — the
 *                       FE derives the distinct label from either (see `isChangesRequested`).
 *   late              — window closed with no approval (missed / late)
 */
export type CaptureUiState =
  | 'due'
  | 'awaiting'
  | 'approved'
  | 'rejected'
  | 'changes_requested'
  | 'late';

/** Controlled reject-reason codes (D12) — mirrors VISIBILITY_REJECT_REASON_CODES. */
export const VISIBILITY_REJECT_REASON_CODES = [
  'BLURRY',
  'WRONG_OUTLET',
  'POSM_NOT_VISIBLE',
  'GEO_MISMATCH',
  'DUPLICATE_PHOTO',
  'INCORRECT_POSM',
  'MOBILE_SCREEN_PHOTO',
  'OTHER',
] as const;
export type VisibilityRejectReasonCode = (typeof VISIBILITY_REJECT_REASON_CODES)[number];

/** Human labels for the reject-reason codes (for the admin queue UI). */
export const VISIBILITY_REJECT_REASON_LABELS: Record<VisibilityRejectReasonCode, string> = {
  BLURRY: 'Photo is blurry / unclear',
  WRONG_OUTLET: 'Wrong outlet',
  POSM_NOT_VISIBLE: 'POSM not visible',
  GEO_MISMATCH: 'Location mismatch',
  DUPLICATE_PHOTO: 'Duplicate photo',
  INCORRECT_POSM: 'Incorrect POSM',
  MOBILE_SCREEN_PHOTO: 'Photo of a mobile screen',
  OTHER: 'Other',
};

/**
 * THE plain status words for Visibility (owner 2026-11-20) — the ONE place admin, sales and
 * partner UI (incl. the month report, lib/visibility-report.ts) take a status label from. Codes
 * stay in data; only the words shown change. The API mirror is `VISIBILITY_WORDS` in
 * api/src/visibility/visibility-report-labels.ts (Excel report, status report, digest) — the same
 * strings, pinned by a test on each side. Extra words:
 *   NOT_CAPTURED (no capture, window still open) · MISSED (window closed without a capture) ·
 *   NOT_STARTED (window not begun) · CLOSED_NOT_APPROVED (a re-take / rejection left when the window
 *   closed — a resubmit is refused, so it is final) · NOT_TRACKED (imported old-app month) ·
 *   PART_OLD_APP (closed window partly on the old app, no capture — never "Missed").
 */
export const VISIBILITY_STATUS_WORDS = {
  SUBMITTED: 'Waiting for review',
  APPROVED: 'Approved',
  CHANGES_REQUESTED: 'Needs re-take',
  REJECTED: 'Rejected',
  CLOSED_NOT_APPROVED: 'Not approved — window closed',
  NOT_CAPTURED: 'Not captured yet',
  MISSED: 'Missed',
  NOT_STARTED: 'Not started',
  NOT_TRACKED: 'Not tracked for imported months',
  PART_OLD_APP: 'No approved record — part of this window was on the old app',
} as const;

/** Short human label for a capture status (sales + admin surfaces). */
export const VISIBILITY_CAPTURE_STATUS_LABELS: Record<VisibilityCaptureStatus, string> = {
  SUBMITTED: VISIBILITY_STATUS_WORDS.SUBMITTED,
  APPROVED: VISIBILITY_STATUS_WORDS.APPROVED,
  REJECTED: VISIBILITY_STATUS_WORDS.REJECTED,
  CHANGES_REQUESTED: VISIBILITY_STATUS_WORDS.CHANGES_REQUESTED,
};

/**
 * Plain label for a capture status code; null/absent = no capture → "Not captured yet",
 * or "Missed" when `windowClosed`. With `windowClosed`, a CHANGES_REQUESTED / REJECTED capture
 * can no longer be resubmitted → "Not approved — window closed" (the API's plainStatusOf rule).
 * An APPROVED capture is "Approved" even after the window closes. An unknown code is shown
 * as-is (never blank).
 */
export function visibilityStatusLabel(
  status: VisibilityCaptureStatus | string | null | undefined,
  opts: { windowClosed?: boolean } = {},
): string {
  if (status == null || status === '') {
    return opts.windowClosed ? VISIBILITY_STATUS_WORDS.MISSED : VISIBILITY_STATUS_WORDS.NOT_CAPTURED;
  }
  if (opts.windowClosed && (status === 'CHANGES_REQUESTED' || status === 'REJECTED')) {
    return VISIBILITY_STATUS_WORDS.CLOSED_NOT_APPROVED;
  }
  return VISIBILITY_CAPTURE_STATUS_LABELS[status as VisibilityCaptureStatus] ?? status;
}

/** Plain label for a window-derived UI state (D7) — same words as the status labels. */
export const CAPTURE_UI_STATE_LABELS: Record<CaptureUiState, string> = {
  due: VISIBILITY_STATUS_WORDS.NOT_CAPTURED,
  awaiting: VISIBILITY_STATUS_WORDS.SUBMITTED,
  approved: VISIBILITY_STATUS_WORDS.APPROVED,
  rejected: VISIBILITY_STATUS_WORDS.REJECTED,
  changes_requested: VISIBILITY_STATUS_WORDS.CHANGES_REQUESTED,
  late: VISIBILITY_STATUS_WORDS.MISSED,
};

/**
 * Plain label for a row carrying a UI state AND (optionally) the capture status. The backend
 * maps CHANGES_REQUESTED to windowState 'rejected', so the status wins: a CHANGES_REQUESTED
 * capture reads "Needs re-take", never "Rejected".
 */
export function captureUiStateLabel(
  state: CaptureUiState,
  status?: VisibilityCaptureStatus | null,
): string {
  if (state === 'rejected' && status === 'CHANGES_REQUESTED') return VISIBILITY_STATUS_WORDS.CHANGES_REQUESTED;
  return CAPTURE_UI_STATE_LABELS[state] ?? state;
}

/**
 * Label for a row the rep can STILL act on (a task / a capture button). Owner rule: "Missed" only
 * once the window is closed for good — a `late` row that is still actionable is not missed yet,
 * so it reads by its capture status instead ("Not captured yet" / "Rejected" / "Needs re-take" /
 * "Waiting for review"). A non-actionable row keeps the normal state label.
 */
export function actionableStateLabel(
  state: CaptureUiState,
  status: VisibilityCaptureStatus | null | undefined,
  actionable: boolean,
): string {
  if (state === 'late' && actionable) return visibilityStatusLabel(status ?? null);
  return captureUiStateLabel(state, status ?? null);
}

/**
 * Plain words for the dashboard 5-bucket summary (`classifyVisibilityCapture`). `partial` =
 * a Needs re-take capture where some photos were already approved; `rejected` = rejected,
 * or Needs re-take with no photo approved yet.
 */
export const VISIBILITY_SUMMARY_BUCKET_LABELS: Record<VisibilitySummaryBucket, string> = {
  approved: VISIBILITY_STATUS_WORDS.APPROVED,
  partial: 'Partly approved',
  in_review: VISIBILITY_STATUS_WORDS.SUBMITTED,
  pending: VISIBILITY_STATUS_WORDS.NOT_CAPTURED,
  rejected: `${VISIBILITY_STATUS_WORDS.REJECTED} / ${VISIBILITY_STATUS_WORDS.CHANGES_REQUESTED}`,
};

// ─────────────────────────────────────────────────────────────────────────────
// Per-photo review (per CAMERA field) — the per-photo-approval build
// ─────────────────────────────────────────────────────────────────────────────

/**
 * A single photo (CAMERA field) review decision, as stored in
 * `VisibilityCapture.photoReviews[fieldId]` (keyed by CAMERA field id). A field ABSENT
 * from the map = not yet reviewed (pending). Mirrors the backend review shape.
 */
export interface VisibilityPhotoReview {
  status: 'APPROVED' | 'REJECTED';
  reasonCode?: VisibilityRejectReasonCode | string;
  reason?: string;
  reviewedAt: string;
  /** Admin responses only — the sales list / outlet card never carry the reviewer's id (owner 2026-12-22). */
  reviewedByUserId?: string;
}

/** Per-CAMERA-field review state, keyed by field id. */
export type VisibilityPhotoReviews = Record<string, VisibilityPhotoReview>;

/** The per-photo review decision for the per-photo endpoint. */
export type VisibilityPhotoDecision = 'APPROVED' | 'REJECTED';

/** True when any photo in the review map is REJECTED (→ whole-capture approve blocked). */
export function hasRejectedPhoto(reviews?: VisibilityPhotoReviews | null): boolean {
  if (!reviews) return false;
  return Object.values(reviews).some((r) => r?.status === 'REJECTED');
}

/** The CAMERA field ids the reviewer REJECTED (the rep re-captures only these). */
export function rejectedPhotoFieldIds(reviews?: VisibilityPhotoReviews | null): string[] {
  if (!reviews) return [];
  return Object.entries(reviews)
    .filter(([, r]) => r?.status === 'REJECTED')
    .map(([id]) => id);
}

/**
 * Why a field is offered on a partial re-capture (server `recaptureMissingFields`): ADDED to the form since the capture
 * (may be optional) · UNANSWERED earlier and now required · INVALID — the earlier answer no longer fits the field.
 */
export type VisibilityRecaptureReason = 'ADDED' | 'UNANSWERED' | 'INVALID';

/**
 * Partial re-capture: the fields a sent-back capture must (or, for an optional ADDED field, may) answer now. `fields`
 * are in form order. `clauseValues` = the fixed earlier answers the listed fields' visibleWhen / requiredWhen clauses
 * key on (already the exact value the server compares — a string, or a string ARRAY for a multi-select answer so
 * "is one of" keeps its any-element match), merged under the live values so show/hide + the required marker match
 * the server.
 */
export interface VisibilityRecaptureMissing {
  fields: Array<{ fieldId: string; reason: VisibilityRecaptureReason }>;
  clauseValues: Record<string, string | string[]>;
}

/** One photo flagged for re-take on a CHANGES_REQUESTED capture — resolved by the backend (display only). */
export interface VisibilityFlaggedPhoto {
  fieldId: string;
  /** The form field label ('Photo' when the field is no longer on the form). */
  label: string;
  /** The reviewer's words, else the reason code's label; null when nothing was recorded. */
  reason: string | null;
}

/** Shown when a capture / photo was sent back with neither words nor a reason code (never silence). */
export const VISIBILITY_NO_REASON = 'No reason recorded';

/** The reason words for a reason code (an unknown code is shown as-is; none → ''). */
export function visibilityReasonCodeLabel(code: string | null | undefined): string {
  if (!code) return '';
  return VISIBILITY_REJECT_REASON_LABELS[code as VisibilityRejectReasonCode] ?? code;
}

/**
 * A reviewer's reason in the rep-facing words (mirrors the API's reasonDisplayText): "Code label — words" when both
 * exist (the admin queue's format), the label alone (OTHER with no words → "Other (no details given)"), the words
 * alone, else ''.
 */
export function visibilityReasonDisplay(reason: string | null | undefined, code: string | null | undefined): string {
  const words = (reason ?? '').trim();
  const label = code === 'OTHER' && !words ? 'Other (no details given)' : visibilityReasonCodeLabel(code);
  if (label && words) return `${label} — ${words}`;
  return label || words;
}

/** The rep-facing rejection fields a capture row carries (sales list row / outlet-card window). */
export interface VisibilityRejectionFields {
  status?: VisibilityCaptureStatus | null;
  rejectionReason?: string | null;
  /** Backend-resolved: the reviewer's words, else the reason code's label (REJECTED only). */
  rejectionReasonText?: string | null;
  /** Backend-resolved flagged photos (CHANGES_REQUESTED only). */
  flaggedPhotos?: VisibilityFlaggedPhoto[] | null;
  photoReviews?: VisibilityPhotoReviews | null;
  /** The sent-back photo(s) to show BESIDE the reason — only when the caller may view this capture's photos. */
  rejectionPhotos?: VisibilityRejectionPhoto[] | null;
  /** The capture id (needed to load "Previous attempts"). */
  captureId?: string | null;
}

/** A sent-back photo shown beside its reason (sales list row / outlet card / Tasks). */
export interface VisibilityRejectionPhoto {
  fieldId: string;
  label: string;
  /** This photo's own reason; null on a whole-capture reject (the capture's reason is shown once). */
  reason: string | null;
  /** Backend auth-gated stream path — rewrite with rewriteMediaViewPath. */
  viewPath: string;
  /** Earlier photos of this field in this window (the "Previous attempts (N)" count). */
  previousAttempts: number;
}

/** One photo a field held this window (previous attempts history). */
export type VisibilityAttemptDecision = 'APPROVED' | 'REJECTED' | 'PENDING' | 'REPLACED';
export interface VisibilityPhotoAttempt {
  attempt: number;
  version: number;
  mediaKey: string;
  viewPath: string;
  submittedAt: string | null;
  submittedBy: string | null;
  decision: VisibilityAttemptDecision;
  reasonCode: string | null;
  reasonLabel: string | null;
  reason: string | null;
  reasonText: string | null;
  wholeCapture: boolean;
  /** Admin: the reviewer's name; sales: "Reviewer". */
  reviewer: string | null;
  reviewedAt: string | null;
  /** The photo the capture holds now. */
  current: boolean;
}
export interface VisibilityPhotoAttemptHistory {
  fieldId: string;
  label: string;
  /** Oldest → newest. */
  attempts: VisibilityPhotoAttempt[];
}
/** GET /visibility/sales/captures/:captureId/history */
export interface SalesCaptureHistory {
  captureId: string;
  windowKey: string;
  currentVersion: number;
  status: VisibilityCaptureStatus | string;
  photos: VisibilityPhotoAttemptHistory[];
}

/**
 * Why a whole capture was rejected, in words the rep can act on: the backend-resolved text, else the legacy free text,
 * else "No reason recorded" — never blank.
 */
export function visibilityRejectionText(o: VisibilityRejectionFields): string {
  const t = (o.rejectionReasonText ?? '').trim() || (o.rejectionReason ?? '').trim();
  return t || VISIBILITY_NO_REASON;
}

/**
 * The photos flagged for re-take on a CHANGES_REQUESTED capture: the backend list, else (an older payload) derived
 * from `photoReviews` with the shared label map (field labels unknown → "Photo").
 */
export function visibilityFlaggedPhotos(o: VisibilityRejectionFields): VisibilityFlaggedPhoto[] {
  if (Array.isArray(o.flaggedPhotos)) return o.flaggedPhotos;
  return Object.entries(o.photoReviews ?? {})
    .filter(([, r]) => r?.status === 'REJECTED')
    .map(([fieldId, r]) => ({
      fieldId,
      label: 'Photo',
      reason: visibilityReasonDisplay(r.reason, r.reasonCode) || null,
    }));
}

/** "Counter: Photo is blurry · Window 1: No reason recorded" — one compact line for a list row. */
export function visibilityFlaggedPhotosSummary(photos: ReadonlyArray<VisibilityFlaggedPhoto>): string {
  return photos.map((p) => `${p.label}: ${p.reason || VISIBILITY_NO_REASON}`).join(' · ');
}

/**
 * Whether a capture row is in the per-photo "changes requested" state (some photos
 * flagged for re-capture). Robust to EITHER backend mapping: the authoritative signal is
 * the capture `status === 'CHANGES_REQUESTED'`; we also honour a `windowState`/`state` of
 * `'changes_requested'` if the backend surfaces it that way.
 */
export function isChangesRequested(o: {
  status?: VisibilityCaptureStatus | null;
  windowState?: CaptureUiState | null;
}): boolean {
  return o.status === 'CHANGES_REQUESTED' || o.windowState === 'changes_requested';
}

// ─────────────────────────────────────────────────────────────────────────────
// Sales discovery — GET /sales/eligible
// ─────────────────────────────────────────────────────────────────────────────

/** One in-scope outlet in the rep's current-window eligible list (D8/D14). */
export interface SalesEligibleOutlet {
  outletId: string;
  outletCode: string;
  outletName: string;
  zone: string | null;
  state: string | null;
  outletType: { code: string; name: string } | null;
  /**
   * The rep this outlet is ASSIGNED to (login-User id) — the Team Member filter key. An
   * outlet matches a selected team member when its `assignedUserId` is in that member's
   * `submitterUserIds` sub-tree (same semantics as the Outlets-screen member filter).
   * Supplied by the backend's getSalesEligible; null when unassigned / unresolved.
   */
  assignedUserId?: string | null;
  /** The outlet's Program (`Outlet.programName`, e.g. Unnati/SAMT/BSC) — drives the sales
   *  Visibility list's Program filter. Supplied by the backend; absent/blank = unset. */
  programName?: string | null;
  /**
   * The outlet's Sub-Program (`Outlet.programCategory`) — drives outlet-context
   * conditional fields in the capture form (e.g. a 2nd photo required only for a given
   * sub-program). Supplied by the backend on the eligible payload; absent/blank = no
   * outlet-context condition fires.
   */
  programCategory?: string | null;
  /** The current capture row for this (outlet, window), when one exists. */
  captureId: string | null;
  status: VisibilityCaptureStatus | null;
  currentVersion: number | null;
  rejectionReason: string | null;
  /** Why the capture was rejected: the reviewer's words, else the reason code's label (REJECTED only; null otherwise). */
  rejectionReasonText?: string | null;
  /** CHANGES_REQUESTED: the flagged photos (form label + reason); [] otherwise. */
  flaggedPhotos?: VisibilityFlaggedPhoto[] | null;
  /**
   * Per-CAMERA-field review state of the current capture — present (from the backend) for a
   * CHANGES_REQUESTED row so the rep can see which photos were flagged (REJECTED, with
   * reasons) vs carried forward (APPROVED). Absent for a fresh / whole-capture-rejected row.
   */
  photoReviews?: VisibilityPhotoReviews | null;
  /** The sent-back photo(s) beside the reason (only when the caller may view this capture's photos). */
  rejectionPhotos?: VisibilityRejectionPhoto[] | null;
  /**
   * CHANGES_REQUESTED only, and only when non-empty (owner 2026-12-12): the current-form fields this capture has NO
   * answer for (e.g. a required field an admin added after it was taken). The partial re-capture shows them next to
   * the flagged photos; the server accepts answers for exactly these (never overwrites an earlier answer).
   */
  recaptureMissing?: VisibilityRecaptureMissing | null;
  /** Window-derived UI state (D7). */
  windowState: CaptureUiState;
  /** Whether THIS rep may capture (allowed level AND in-subtree). */
  canCapture: boolean;
  /**
   * Sales photo view: present (true) when the tenant has photo view on, the caller's level is NOT listed, and the caller
   * submitted this capture — they may still see their own capture's photos.
   */
  ownCapture?: true;
  /**
   * Visibility campaigns tenants ONLY (owner 2027-01-01 — TWO CAPTURE STREAMS): the list returns one row PER STREAM, so
   * a standing outlet that is also in a live campaign appears TWICE (same outletId). `campaignId` null = the STANDING
   * stream (tenant form); a string = that campaign's stream (campaign form). Absent (Bajaj, switch off) → one row per
   * outlet, exactly as before.
   */
  campaignId?: string | null;
  /** Stream key: `${outletId}` (standing) or `${outletId}:${campaignId}` (campaign). Campaigns tenants only. */
  rowKey?: string;
}

/**
 * The unique key of one sales list row: the server `rowKey` (campaigns tenants — one row per capture stream), else
 * `${outletId}:${campaignId}` / `${outletId}` when only `campaignId` came, else the outletId (Bajaj and every other
 * tenant — one row per outlet, the key of before).
 */
export function salesRowKey(o: Pick<SalesEligibleOutlet, 'outletId' | 'campaignId' | 'rowKey'>): string {
  if (typeof o.rowKey === 'string' && o.rowKey) return o.rowKey;
  return o.campaignId ? `${o.outletId}:${o.campaignId}` : o.outletId;
}

/** The campaign stream of a row (a string only for a CAMPAIGN row; undefined for standing / Bajaj rows). */
export function salesRowCampaignId(o: Pick<SalesEligibleOutlet, 'campaignId'>): string | undefined {
  return typeof o.campaignId === 'string' && o.campaignId ? o.campaignId : undefined;
}

/**
 * Whether an outlet row represents a RE-CAPTURE (resubmit) rather than a fresh capture
 * (D11). A rejected capture routes through the resubmit endpoint (its prior row already
 * occupies `@@unique([clientId, outletId, windowKey])`, so a fresh submitCapture 409s).
 *
 * Keys on the capture STATUS being REJECTED with a captureId present — NOT on
 * `windowState`, because a rejected capture whose window has since CLOSED surfaces as
 * `windowState:'late'` (not `'rejected'`) while still being a REJECTED row that must
 * resubmit. Falls back to `windowState ∈ {rejected, late}` + captureId when `status`
 * is absent (older payloads).
 */
export function isResubmitCapture(
  outlet: Pick<SalesEligibleOutlet, 'status' | 'captureId' | 'windowState'>,
): boolean {
  if (!outlet.captureId) return false;
  // CHANGES_REQUESTED (per-photo re-capture) routes through resubmit exactly like REJECTED.
  if (outlet.status != null) {
    return outlet.status === 'REJECTED' || outlet.status === 'CHANGES_REQUESTED';
  }
  return (
    outlet.windowState === 'rejected' ||
    outlet.windowState === 'changes_requested' ||
    outlet.windowState === 'late'
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// Sales dashboard — per-rep visibility summary of the CURRENT window (Bajaj card)
// ─────────────────────────────────────────────────────────────────────────────

/**
 * The five dashboard-summary buckets an in-scope outlet's current-window capture falls
 * into, derived from the capture `status` + per-photo `photoReviews`:
 *   approved  — capture fully APPROVED (window satisfied)
 *   partial   — a multi-photo capture with ≥1 photo APPROVED and ≥1 REJECTED (status
 *               CHANGES_REQUESTED with a MIXED review): some photos cleared, the rep must
 *               re-capture only the flagged one(s)
 *   in_review — SUBMITTED, awaiting review (nothing rejected yet; a photo may be approved
 *               with others still pending)
 *   pending   — no capture submitted yet for the window
 *   rejected  — the whole capture REJECTED, or CHANGES_REQUESTED with NO photo approved
 *
 * NOTE (deliberate): this keys off review STATUS only, not the window-closed "late" state —
 * a missed/late outlet with no capture still reads as `pending` (there is no "overdue"
 * bucket on this card by design).
 */
export type VisibilitySummaryBucket =
  | 'approved'
  | 'partial'
  | 'in_review'
  | 'pending'
  | 'rejected';

/** Classify one in-scope outlet's current-window capture into a summary bucket. */
export function classifyVisibilityCapture(o: {
  status?: VisibilityCaptureStatus | null;
  photoReviews?: VisibilityPhotoReviews | null;
}): VisibilitySummaryBucket {
  const status = o.status ?? null;
  if (status === null) return 'pending';
  if (status === 'APPROVED') return 'approved';
  if (status === 'SUBMITTED') return 'in_review';
  if (status === 'REJECTED') return 'rejected';
  // CHANGES_REQUESTED: at least one required photo was rejected. It is "partially approved"
  // only when another photo was actually APPROVED; otherwise it reads as a plain rejection.
  const anyApproved = Object.values(o.photoReviews ?? {}).some((r) => r?.status === 'APPROVED');
  return anyApproved ? 'partial' : 'rejected';
}

/** Per-bucket counts (+ total) for the dashboard visibility summary card. */
export interface VisibilitySummaryCounts {
  total: number;
  approved: number;
  partial: number;
  in_review: number;
  pending: number;
  rejected: number;
}

/** Aggregate the sales-eligible outlets of the CURRENT window into summary-bucket counts. */
export function summarizeVisibilityCaptures(
  outlets: ReadonlyArray<Pick<SalesEligibleOutlet, 'status' | 'photoReviews'>>,
): VisibilitySummaryCounts {
  const counts: VisibilitySummaryCounts = {
    total: outlets.length,
    approved: 0,
    partial: 0,
    in_review: 0,
    pending: 0,
    rejected: 0,
  };
  for (const o of outlets) counts[classifyVisibilityCapture(o)]++;
  return counts;
}

/**
 * One direct-report option for the Visibility list's Team Member filter. `submitterUserIds`
 * is that report's own login-User id PLUS their whole downline's — an outlet matches the
 * member when its `assignedUserId` is in this set. Mirrors the Outlets-screen member rows.
 */
export interface SalesEligibleMember {
  id: string;
  name: string;
  submitterUserIds: string[];
}

/** GET /sales/eligible response — the current window + its in-scope outlets. */
export interface SalesEligibleResponse {
  windowKey: string;
  window: { startDay: number; endDay: number };
  /** Whether the caller's sales level is in the tenant's allowedSalesLevels. */
  levelAllowed: boolean;
  /** The caller's DIRECT downline members (manager-only Team Member filter options); [] for a
   *  leaf rep with no downline, so the FE hides the filter. */
  members: SalesEligibleMember[];
  outlets: SalesEligibleOutlet[];
  /** Present (true) only when this tenant lets the caller's level view capture photos (salesPhotoViewLevels). */
  photoView?: true;
}

// ─────────────────────────────────────────────────────────────────────────────
// Sales photo view (tenant-scoped: visibilityConfig.salesPhotoViewLevels)
// ─────────────────────────────────────────────────────────────────────────────

/** One photo's review state in plain sales words: Approved / Needs re-take / Waiting. */
/** 'rejected' / 'replaced' are frontend-only — an EARLIER attempt shown in the full-screen viewer
 *  (already superseded, so it must not read "Needs re-take" / "Waiting"). The API never sends them. */
export type SalesPhotoStatus = 'approved' | 'needs_retake' | 'pending' | 'rejected' | 'replaced';

/** One photo of a capture's CURRENT version, as a sales manager sees it (never GPS coordinates). */
export interface SalesCapturePhoto {
  fieldId: string;
  /** Form field label — also the image alt text. */
  label: string;
  mediaKey: string;
  /** Backend auth-gated stream path (`/v1/visibility/captures/media?key=…`) — rewrite with rewriteMediaViewPath. */
  viewPath: string;
  status: SalesPhotoStatus;
  /** This photo's own re-take reason (a whole-capture reason is `captureReason`, shown once). */
  reason: string | null;
  /** When THIS photo was taken (shutter time, else when the version that first held it was submitted). */
  capturedAt: string | null;
  /** Who submitted the version that first held this photo (a carried-forward photo keeps its original submitter). */
  takenBy: string | null;
  /** Fence-required photos only. */
  fenceStatus?: PhotoFenceStatus;
}

/** A capture's current-version photos + who submitted it and when (sales photo view). */
export interface SalesCapturePhotos {
  captureId: string;
  windowKey: string;
  version: number;
  status: VisibilityCaptureStatus | string;
  /** Who submitted the CURRENT version, and when. */
  submittedBy: string | null;
  submittedAt: string | null;
  /** A whole-capture rejection reason (shown once); null otherwise. */
  captureReason: string | null;
  /** The window has closed — a never-reviewed photo reads "Not reviewed". */
  windowClosed: boolean;
  photos: SalesCapturePhoto[];
}

/** One window row of the outlet-view "Visibility — this period" card (D13). */
export interface OutletStatusWindow {
  windowKey: string;
  startDay: number;
  endDay: number;
  closed: boolean;
  captureId: string | null;
  status: VisibilityCaptureStatus | null;
  currentVersion: number | null;
  rejectionReason: string | null;
  /** Why the capture was rejected: the reviewer's words, else the reason code's label (REJECTED only; null otherwise). */
  rejectionReasonText?: string | null;
  /** CHANGES_REQUESTED: the flagged photos (form label + reason); [] otherwise. */
  flaggedPhotos?: VisibilityFlaggedPhoto[] | null;
  /** Per-CAMERA-field review state of this window's capture (present for CHANGES_REQUESTED). */
  photoReviews?: VisibilityPhotoReviews | null;
  /** The sent-back photo(s) beside the reason (only when the caller may view this capture's photos). */
  rejectionPhotos?: VisibilityRejectionPhoto[] | null;
  state: CaptureUiState;
  /** Sales photo view: this window's capture photos (present only when the feature is on for the caller). */
  photos?: SalesCapturePhotos | null;
}

/** GET /outlet/:outletId/status response (D13). */
export interface OutletStatusResponse {
  outlet: {
    outletId: string;
    outletCode: string;
    outletName: string;
    outletType: { code: string; name: string } | null;
  };
  /** In visibility scope by THE single rule (backend visibilityUniverseWhere — the one submit enforces). */
  inScope: boolean;
  /** Plain words why the outlet is not in scope (null / absent when it is). Shown instead of the capture button. */
  notInScopeReason?: string | null;
  /** Visibility never applies to this outlet (its type / programme is not covered) — the card is hidden. */
  notApplicable?: boolean;
  canCapture: boolean;
  windows: OutletStatusWindow[];
  /** Present (true) only when this tenant lets the caller's level view capture photos. */
  photoView?: true;
  /**
   * Visibility campaigns tenants ONLY (switch on — absent on Bajaj / every other tenant): the stream this response is
   * for (null = the STANDING stream), that stream's campaign card (null = standing), and EVERY live campaign of the
   * outlet this month — each is a capture stream of its own (`getOutletStatus(outletId, campaign.id)`).
   */
  campaignId?: string | null;
  campaign?: OutletStatusCampaign | null;
  campaigns?: OutletStatusCampaign[];
}

/** One live campaign card on the outlet status response (api `SalesCampaignCard`; only the fields the FE reads). */
export interface OutletStatusCampaign {
  id: string;
  name: string;
  startMonth?: string;
  endMonth?: string;
  instructions?: string | null;
  sampleImages?: Array<{ key: string; url: string }>;
}

// ─────────────────────────────────────────────────────────────────────────────
// Capture submit (POST /capture, POST /captures/:id/resubmit)
// ─────────────────────────────────────────────────────────────────────────────

/** A stored VisibilityCapture row (as returned in a submit / list result). */
export interface VisibilityCapture {
  id: string;
  clientId: string;
  outletId: string;
  outletCode: string;
  outletName: string;
  windowKey: string;
  status: VisibilityCaptureStatus;
  currentVersion: number;
  formVersion: number;
  formValues: Record<string, unknown> | null;
  captureLat: number | null;
  captureLng: number | null;
  captureAccuracy: number | null;
  geoFenceOk: boolean | null;
  distanceMeters: number | null;
  submittedBySalesUserId?: string | null;
  approvedByUserId?: string | null;
  /** When the current version was last reviewed (reset on a resubmit). */
  reviewedAt?: string | null;
  rejectionReasonCode?: VisibilityRejectReasonCode | string | null;
  rejectionReason?: string | null;
  /** Per-CAMERA-field review state (per-photo approval). Absent on legacy rows (= all pending). */
  photoReviews?: VisibilityPhotoReviews | null;
  capturedAt?: string | null;
  receivedAt?: string | null;
  createdAt?: string;
  updatedAt?: string;
}

/** The result of a successful submit / resubmit (POST /capture, /captures/:id/resubmit). */
export interface SubmitCaptureResult {
  capture: VisibilityCapture;
  version: number;
  geoFenceOk: boolean | null;
  distanceMeters: number | null;
  /** The radius the fence applied; null/absent when the fence did not apply (then no distance is shown to the rep). */
  fenceRadiusMeters?: number | null;
  /**
   * The distance (whole metres) the fence DECISION used — what the rep's success screen shows. Null when nothing was
   * judged. Distinct from `distanceMeters` (stored informational; the location gate may point it at another fix).
   */
  fenceDecisionDistanceMeters?: number | null;
  /** Server-side flags (e.g. "late", "geo-fence unverifiable"). LOW_ACCURACY is returned but hidden from the rep
   *  (REP_HIDDEN_FLAGS in VisibilityCaptureSheet) — reps never see phone-accuracy wording (owner 2026-11-28). */
  flags: string[];
  /** True when a submitted photo hash collides with an existing capture's photo. */
  duplicatePhoto: boolean;
}

// ─────────────────────────────────────────────────────────────────────────────
// Admin review queue (GET /captures, GET /captures/:id)
// ─────────────────────────────────────────────────────────────────────────────

export interface Pagination {
  page: number;
  limit: number;
  total: number;
  pages: number;
}

/** One shaped row in the admin review queue (GET /captures). */
export interface VisibilityCaptureRow {
  id: string;
  outletId: string;
  outletCode: string;
  outletName: string;
  windowKey: string;
  status: VisibilityCaptureStatus;
  currentVersion: number;
  geoFenceOk: boolean | null;
  distanceMeters: number | null;
  captureAccuracy: number | null;
  capturedAt: string | null;
  receivedAt: string | null;
  rejectionReasonCode: VisibilityRejectReasonCode | string | null;
  submittedBy: { id: string; employeeCode: string } | null;
  /** The outlet's programme (`Outlet.programName`, e.g. "Unnati"); null/absent when unset. */
  programName?: string | null;
  /** The outlet's sub-programme (`Outlet.programCategory`, e.g. "Elite"); null/absent when unset. */
  programCategory?: string | null;
  /** The outlet's State / Zone from the outlet master (reviewer context); null/absent when unset. */
  outletState?: string | null;
  outletZone?: string | null;
  /** The capture's window has closed (IST) — a re-take / rejection is then final ("Not approved — window closed"). */
  windowClosed?: boolean;
  /**
   * Visibility campaigns tenants (switch on, OR switched off with recorded campaign months): the capture's stream —
   * `campaignId` null = standing; `campaignName` = the campaign's name, or "Standing". Absent (Bajaj) → no stream label.
   */
  campaignId?: string | null;
  campaignName?: string | null;
}

export interface VisibilityCaptureListResponse {
  captures: VisibilityCaptureRow[];
  pagination: Pagination;
}

/**
 * Per-photo geo-fence status vs the outlet reference geo (mirrors the backend
 * `PhotoFenceStatus` in api/src/visibility/geo-fence.helper.ts). `unverifiable` =
 * the photo has no geo OR the outlet has no reference geo.
 */
export type PhotoFenceStatus = 'inside' | 'outside' | 'unverifiable';

/** A media ref surfaced in a capture detail (auth-gated view path). */
export interface VisibilityMediaRef {
  fieldId: string;
  label: string;
  type: string;
  key: string;
  /** Backend-provided auth-gated path (`/v1/...`); rewrite to `/api/...` for the browser. */
  viewPath: string;
  /** Per-photo shutter-time GPS fix (per-photo geotag), when this photo carries one. */
  geo?: GpsCapture;
  /** Per-photo fence status vs the outlet reference geo — set only for fence-required photos. */
  fenceStatus?: PhotoFenceStatus;
  /** This photo's review decision (per-photo approval); absent = not yet reviewed (pending). */
  review?: VisibilityPhotoReview | null;
}

/** A geo ref (a GPS_POINT field's captured value) in a capture detail. */
export interface VisibilityGeoRef {
  fieldId: string;
  label: string;
  value: unknown;
  /**
   * Whether the capture-level fence VERDICT (geoFenceOk) describes THIS GPS field (legacy single-GPS
   * path: the form has no fence-required photo and this is its first GPS field). `false` = an
   * informational GPS field (e.g. a separate "Geo tag" on a per-photo-fenced form) — the reviewer
   * must not see the photos' verdict as this pin's. Absent (older API) = treated as used.
   */
  usedForFence?: boolean;
  /**
   * This GPS field's OWN distance (m) to the fence reference; null = not measurable. Sent for every
   * GPS field (the fenced one too — the capture's STORED distance/location may describe a different
   * fix on location-gate tenants). Absent (older API) = fall back to the capture-level distance.
   */
  ownDistanceMeters?: number | null;
}

/** A submission snapshot in a capture's version history (append-only, D11). */
export interface VisibilityCaptureSubmission {
  id: string;
  clientId: string;
  captureId: string;
  outletId: string;
  windowKey: string;
  version: number;
  status: VisibilityCaptureStatus;
  formValues: Record<string, unknown> | null;
  formVersion: number;
  captureLat: number | null;
  captureLng: number | null;
  captureAccuracy: number | null;
  distanceMeters: number | null;
  geoFenceOk: boolean | null;
  submittedBySalesUserId?: string | null;
  /** Snapshot of the per-CAMERA-field review state at this version (history/trace). */
  photoReviews?: VisibilityPhotoReviews | null;
  createdAt: string;
}

/** A duplicate-photo match (another capture sharing an image hash). */
export interface VisibilityDuplicateMatch {
  hash: string;
  captureId: string;
  outletCode: string;
  windowKey: string;
  /** Campaign tenants only: the other capture's campaign (null = Standing). Absent on Bajaj payloads. */
  campaignId?: string | null;
  /** Campaign tenants only: "Standing" or the campaign name. Absent on Bajaj payloads → today's wording. */
  stream?: string;
}

/** Permanent review-history event kinds (mirrors the Prisma enum VisibilityReviewAction). */
export type VisibilityReviewAction =
  | 'SUBMITTED'
  | 'RESUBMITTED'
  | 'PHOTO_APPROVED'
  | 'PHOTO_REJECTED'
  | 'CAPTURE_APPROVED_ALL'
  | 'CAPTURE_REJECTED_ALL'
  | 'CHANGES_REQUESTED_RESULT'
  // Visibility campaigns (campaign tenants only): a client Visibility Auditor put the capture on hold for head office.
  | 'CAPTURE_ON_HOLD';

/** One permanent review-history event (append-only visibility_review_events). */
export interface VisibilityReviewEvent {
  id: string;
  version: number;
  action: VisibilityReviewAction;
  statusAfter: VisibilityCaptureStatus | null;
  fieldId: string | null;
  fieldLabel: string | null;
  reasonCode: string | null;
  reason: string | null;
  actorUserId: string | null;
  /** Name snapshot at the time (falls back to the user's current name); null = unknown. */
  actorName: string | null;
  /** Reconstructed from data that predates the history table (best-effort). */
  backfilled: boolean;
  createdAt: string;
}

/**
 * Who "reviewed" an imported old-app capture — the SAME text the API and the migration backfill use
 * (api/src/visibility/visibility-review-events.ts IMPORTED_REVIEW_ACTOR_LABEL). The row's approvedBy is
 * only the Gifsy admin who ran the import, so it is never shown as the reviewer.
 */
export const IMPORTED_REVIEW_ACTOR_LABEL = 'Imported — old app approval';

/**
 * Review-event marker (in the event's reasonCode) for an approval that OVERRODE an earlier rejection — the SAME string
 * as api/src/visibility/visibility-review.service.ts APPROVE_OVERRIDE_REASON_CODE. Never a reject-reason code.
 */
export const APPROVE_OVERRIDE_REASON_CODE = 'APPROVE_OVERRIDE';

/** Why "Approve anyway" is unavailable once the window closed — the SAME text as the API's 400 (owner 2026-12-23). */
export const OVERRIDE_WINDOW_CLOSED_TEXT =
  'This window has closed — a rejected photo can no longer be approved by override.';

/** 'YYYY-MM-DD' → "31 Dec" (pure calendar formatting, no timezone shift). */
function shortDayMonth(ymd: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(ymd);
  if (!m) return ymd;
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  return `${Number(m[3])} ${months[Number(m[2]) - 1] ?? m[2]}`;
}

/**
 * Footer text while the override GRACE is running (owner 2027-01-01) — the dates come from the API's `overrideGrace`
 * (IST), so the message always matches what the server enforces.
 */
export function overrideGraceText(g: { windowClosedOn: string; allowedUntil: string }): string {
  return `This window closed on ${shortDayMonth(g.windowClosedOn)} — override allowed until ${shortDayMonth(g.allowedUntil)}, 11:59 pm IST (grace period).`;
}

/**
 * Plain-words description of a review-history action. A backfilled whole-capture row is a SUMMARY of
 * the capture's outcome rebuilt from earlier records (not a known "approved all photos" click), so it
 * reads as the outcome only.
 */
export function reviewActionLabel(
  e: Pick<VisibilityReviewEvent, 'action' | 'version' | 'statusAfter'> & { backfilled?: boolean; reasonCode?: string | null },
): string {
  // Approve-override (tenant-scoped): an approval that overrode an earlier rejection is said so in plain words.
  if (e.reasonCode === APPROVE_OVERRIDE_REASON_CODE) {
    if (e.action === 'CAPTURE_APPROVED_ALL') {
      return e.statusAfter && e.statusAfter !== 'APPROVED'
        ? `Approved (overriding an earlier rejection; still ${visibilityStatusLabel(e.statusAfter).toLowerCase()})`
        : 'Approved (overriding an earlier rejection)';
    }
    if (e.action === 'PHOTO_APPROVED') return 'Approved a photo (overriding an earlier rejection)';
  }
  if (e.backfilled) {
    if (e.action === 'CAPTURE_APPROVED_ALL') return 'Approved';
    if (e.action === 'CAPTURE_REJECTED_ALL') return 'Rejected';
    if (e.action === 'CHANGES_REQUESTED_RESULT') return `Sent back — "${VISIBILITY_STATUS_WORDS.CHANGES_REQUESTED}"`;
  }
  switch (e.action) {
    case 'SUBMITTED': return 'Submitted photos';
    case 'RESUBMITTED': return `Re-took photos (version ${e.version})`;
    case 'PHOTO_APPROVED': return 'Approved a photo';
    case 'PHOTO_REJECTED': return 'Asked for a re-take of a photo';
    case 'CAPTURE_APPROVED_ALL':
      return e.statusAfter && e.statusAfter !== 'APPROVED'
        ? `Approved all photos (still ${visibilityStatusLabel(e.statusAfter).toLowerCase()})`
        : 'Approved all photos';
    case 'CAPTURE_REJECTED_ALL': return 'Rejected the whole capture';
    case 'CHANGES_REQUESTED_RESULT': return `Capture moved to "${VISIBILITY_STATUS_WORDS.CHANGES_REQUESTED}"`;
    case 'CAPTURE_ON_HOLD': return 'Put on hold for head office';
    default: return String(e.action);
  }
}

/** Single-capture detail (GET /captures/:id) — the admin approval drawer payload. */
export interface VisibilityCaptureDetail extends VisibilityCapture {
  /**
   * Visibility Guide (display only — VISIBILITY-GUIDE-DESIGN.md §3): the expected POSM for this capture's month. Present
   * ONLY for a client with an enabled guide; absent (Deoleo, …) → the review dialog renders nothing.
   */
  guide?: GuideResolution | null;
  /**
   * D-F3: true when the guide read FAILED for this detail (the guide is then omitted; the dialog says "Guide couldn't
   * load"). Absent otherwise — never sent for a client without a guide.
   */
  guideError?: boolean;
  /**
   * Approve-override (tenant-scoped): true ONLY when this tenant lets reviewers approve over a rejection — the dialog then
   * offers "Approve anyway". Absent for every other tenant (the dialog is unchanged).
   */
  allowApproveOverride?: boolean;
  /**
   * Override grace (tenant-scoped, owner 2027-01-01): present ONLY while the window has closed but the tenant's grace is
   * still running — "Approve anyway" then stays enabled. IST dates 'YYYY-MM-DD'. Absent otherwise.
   */
  overrideGrace?: { windowClosedOn: string; allowedUntil: string };
  /**
   * Visibility campaigns tenants ONLY (owner 2027-01-01): Gifsy is VIEW-ONLY on that tenant's visibility photos — the
   * client's own Visibility Auditor + head office decide. Present → the Gifsy review screen hides every approve / reject
   * / per-photo control and shows this text. Absent (Bajaj, every other tenant) → the review screen of before.
   */
  reviewReadOnlyReason?: string;
  /** Permanent review timeline, newest first (absent on an older API). */
  reviewHistory?: VisibilityReviewEvent[];
  /** Per photo field, every photo it held this window (oldest → newest) + decision / reason / reviewer. */
  photoHistory?: VisibilityPhotoAttemptHistory[];
  /** Imported old-app capture (photos under /vendor-import/) — reviewer = the old app, never an admin. */
  imported?: boolean;
  /** The capture's window has closed (IST) — a re-take / rejection is then final ("Not approved — window closed"). */
  windowClosed?: boolean;
  /** Latest review decision of the CURRENT version; null = not reviewed yet. */
  lastReview?: { actorName: string | null; actorUserId: string | null; at: string; action: VisibilityReviewAction } | null;
  media: VisibilityMediaRef[];
  geo: VisibilityGeoRef[];
  /**
   * formValues key → field label, resolved from the form version the values were validated against (then the
   * current form). A key absent here has no known label (the UI shows the raw id). Absent on an older API.
   */
  fieldLabels?: Record<string, string>;
  geoFence: {
    geoFenceOk: boolean | null;
    distanceMeters: number | null;
    captureLat: number | null;
    captureLng: number | null;
    captureAccuracy: number | null;
  };
  duplicateMatches: VisibilityDuplicateMatch[];
  submissions: VisibilityCaptureSubmission[];
  submittedBy: { id: string; employeeCode: string } | null;
  approvedBy: { id: string; name: string } | null;
  /** The outlet's programme (`Outlet.programName`); null/absent when unset. */
  programName?: string | null;
  /** The outlet's sub-programme (`Outlet.programCategory`); null/absent when unset. */
  programCategory?: string | null;
  /** The outlet's State / Zone from the outlet master (reviewer context); null/absent when unset. */
  outletState?: string | null;
  outletZone?: string | null;
}

// ─────────────────────────────────────────────────────────────────────────────
// Coverage report (GET /report, /report/tenant)
// ─────────────────────────────────────────────────────────────────────────────

// ─────────────────────────────────────────────────────────────────────────────
// PURE form-logic helpers — the SAME rules the backend enforces at submit
// (mirrors evaluateClause / evaluateVisibleWhen / isFieldRequired /
//  validateSubmittedValues in api/src/visibility/visibility-form.helper.ts)
// ─────────────────────────────────────────────────────────────────────────────

/** Evaluate a `{fieldId, op, value}` condition clause against the current values. */
export function evaluateClause(clause: VisibleWhen, values: Record<string, unknown>): boolean {
  const raw = values[clause.fieldId];
  const rawStr = raw !== null && raw !== undefined ? String(raw) : '';
  // `is` / `is not` on the NEW Programme (outlet) source compare normalised; every other source stays exact
  // (saved forms keep their meaning). Mirrors the api evaluateClause.
  const normEq = clause.fieldId === '__program__';
  switch (clause.op) {
    case 'eq':
      return normEq ? normaliseClauseValue(rawStr) === normaliseClauseValue(clause.value) : rawStr === clause.value;
    case 'neq':
      return normEq ? normaliseClauseValue(rawStr) !== normaliseClauseValue(clause.value) : rawStr !== clause.value;
    case 'gt': {
      const n = Number(rawStr);
      const cv = Number(clause.value);
      return !isNaN(n) && !isNaN(cv) && n > cv;
    }
    case 'lt': {
      const n = Number(rawStr);
      const cv = Number(clause.value);
      return !isNaN(n) && !isNaN(cv) && n < cv;
    }
    case 'contains':
      return rawStr.includes(clause.value);
    case 'in': {
      // "is one of" — normalised (trim / collapse spaces / case-insensitive); a blank source never matches.
      // An ARRAY source (a MULTI_SELECT answer) matches when ANY selected element is listed. Mirrors the api
      // evaluateClause byte-for-byte.
      if (!Array.isArray(clause.values)) return false;
      const listed = new Set(
        clause.values.filter((v): v is string => typeof v === 'string').map(normaliseClauseValue).filter((k) => k !== ''),
      );
      const candidates = Array.isArray(raw) ? raw : [raw];
      return candidates.some((el) => {
        const key = el !== null && el !== undefined ? normaliseClauseValue(String(el)) : '';
        return key !== '' && listed.has(key);
      });
    }
    default:
      return false;
  }
}

/** Whether a field is visible given the current values (no clause → always visible). */
export function isFieldVisible(
  field: VisibilityFormField,
  values: Record<string, unknown>,
): boolean {
  if (!field.visibleWhen) return true;
  return evaluateClause(field.visibleWhen, values);
}

/**
 * Whether a VISIBLE field must have a value on this submission. `required:true` is
 * always required; a `requiredWhen` clause makes it required only while true.
 */
export function isFieldRequired(
  field: VisibilityFormField,
  values: Record<string, unknown>,
): boolean {
  if (field.required) return true;
  if (field.requiredWhen) return evaluateClause(field.requiredWhen, values);
  return false;
}

/** Ordered, display-safe field list (sorted by `order`). */
export function orderedFields(schema: VisibilityFormSchema): VisibilityFormField[] {
  return [...(schema.fields ?? [])].sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
}

const TRUE_TOKENS = new Set(['true', '1', 'yes', 'on']);
const FALSE_TOKENS = new Set(['false', '0', 'no', 'off']);

function isBlank(v: unknown): boolean {
  return (
    v === null ||
    v === undefined ||
    (typeof v === 'string' && v.trim() === '') ||
    (Array.isArray(v) && v.length === 0)
  );
}

/**
 * Client-side mirror of the backend `validateSubmittedValues` — returns `{ errors }`
 * (empty = valid). Run BEFORE calling the capture endpoint so the common cases surface
 * inline; the backend remains the source of truth.
 *
 * Rules (mirroring the backend + the scheme validator's schema-integrity guard):
 *   - captureGpsOnSubmit is true but the form has no GPS_POINT field → error.
 *   - a visible required field (incl. a required GPS_POINT) with no value → error.
 *   - type checks: NUMBER / DATE / TOGGLE / DROPDOWN / MULTI_SELECT.
 *   - visibleWhen-hidden fields are neither validated nor required.
 */
export function validateVisibilityValues(
  schema: VisibilityFormSchema,
  values: Record<string, unknown>,
): { errors: string[] } {
  const errors: string[] = [];

  // Schema-integrity mirror: captureGpsOnSubmit promises a fix on submit, but with no
  // GPS_POINT field to hold it the flag is a silent no-op.
  if (schema.captureGpsOnSubmit === true && !schema.fields.some((f) => f.type === 'GPS_POINT')) {
    errors.push('Capture GPS on submit is enabled but the form has no GPS location field.');
  }

  for (const field of schema.fields ?? []) {
    if (!isFieldVisible(field, values)) continue;

    const raw = values[field.id];
    const empty = field.type === 'TOGGLE' ? raw === null || raw === undefined : isBlank(raw);

    if (isFieldRequired(field, values) && empty) {
      errors.push(`"${field.label}" is required.`);
      continue;
    }
    if (empty) continue;

    switch (field.type) {
      case 'NUMBER': {
        const n = Number(String(raw));
        if (!isFinite(n) || isNaN(n)) errors.push(`"${field.label}" must be a valid number.`);
        break;
      }
      case 'DATE': {
        if (isNaN(new Date(String(raw)).getTime()))
          errors.push(`"${field.label}" must be a valid date.`);
        break;
      }
      case 'TOGGLE': {
        const ok =
          typeof raw === 'boolean' ||
          TRUE_TOKENS.has(String(raw).toLowerCase()) ||
          FALSE_TOKENS.has(String(raw).toLowerCase());
        if (!ok) errors.push(`"${field.label}" must be yes/no.`);
        break;
      }
      case 'DROPDOWN': {
        if (Array.isArray(field.options) && field.options.length > 0) {
          if (!field.options.map(String).includes(String(raw))) {
            errors.push(`"${field.label}" has an invalid selection.`);
          }
        }
        break;
      }
      case 'MULTI_SELECT': {
        const arr = Array.isArray(raw)
          ? raw.map(String)
          : String(raw)
              .split(',')
              .map((s) => s.trim())
              .filter(Boolean);
        const allowed = new Set((field.options ?? []).map(String));
        const bad = arr.find((v) => !allowed.has(v));
        if (bad !== undefined) errors.push(`"${field.label}" contains an invalid option "${bad}".`);
        break;
      }
      default:
        break;
    }
  }

  return { errors };
}
