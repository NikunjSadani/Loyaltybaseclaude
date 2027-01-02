/**
 * lib/visibility.ts — CANONICAL typed client for the Visibility (POSM) feature.
 *
 * Covers the entire §5/§6 API surface (VISIBILITY-POSM-DESIGN.md): admin config/form/
 * outlets/media, sales eligible/outlet-status/capture/resubmit, GIFSY review
 * list/get/approve/reject, and reports (GIFSY / tenant read-only / export). Every method
 * returns the shared `ApiResponse<T>` from api-client (`{ success, data }`), typed against
 * the backend response shapes mirrored in `lib/visibility-types.ts`.
 *
 * The browser calls same-origin `/api/visibility/*`, which the Next rewrite forwards to
 * the backend's `/v1/visibility/*` (see next.config.ts: `/api/:path*` → `/v1/:path*`).
 *
 * AUTH: the edge proxy injects the Bearer (from the httpOnly `token` cookie) and the
 * `x-active-partner-id` header on every `/api/*` request, and STRIPS any client-supplied
 * value first. The FE therefore CANNOT and MUST NOT set those headers.
 *
 * Cloned-and-adapted from `lib/schemes.ts` — it does NOT import from or depend on the
 * scheme feature.
 */

import { api, type ApiResponse } from '@/lib/api-client';
import {
  readJsonSafe,
  responseErrorMessage,
  networkErrorMessage,
  serverErrorText,
  MAYBE_SAVED_NOTE,
  PHOTO_UPLOAD_RETRY_NOTE,
} from '@/lib/safe-response';
import { downloadOrQueue } from '@/lib/exports/download';
import type {
  OutletStatusResponse,
  Pagination,
  SalesCapturePhotos,
  SalesCaptureHistory,
  SalesEligibleResponse,
  SubmitCaptureResult,
  VisibilityCapture,
  VisibilityCaptureDetail,
  VisibilityCaptureListResponse,
  VisibilityCaptureStatus,
  VisibilityConfig,
  VisibilityFormSchema,
  VisibilityPhotoDecision,
  VisibilityRejectReasonCode,
} from '@/lib/visibility-types';

const BASE = '/api/visibility';

/* ─── Multipart helper (FormData — cannot use api.post which forces JSON) ────── */

/**
 * POST a multipart/form-data body. We must NOT set Content-Type manually — the browser
 * adds the multipart boundary. Same-origin fetch carries the auth cookie, and the proxy
 * injects the Bearer, so no auth header is needed here. Returns the same `{ success, data }`
 * envelope shape as api-client.
 *
 * `failureNote` is appended when the outcome is unknown (network drop / unreadable response) and
 * must match what the request does. Every caller here is a photo/media upload → pass
 * PHOTO_UPLOAD_RETRY_NOTE (never "refresh", which would lose the rep's captured photos/GPS).
 */
export async function postMultipart<T>(
  url: string,
  form: FormData,
  failureNote: string = MAYBE_SAVED_NOTE,
): Promise<ApiResponse<T>> {
  let res: Response;
  try {
    res = await fetch(url, { method: 'POST', body: form });
  } catch {
    return { success: false, error: networkErrorMessage(failureNote) };
  }
  // Tolerant read: a non-JSON body (proxy truncation / plain-text 5xx / edge 413) must surface a
  // readable message, never a raw `SyntaxError: Unexpected token 'I'…`.
  const body = await readJsonSafe(res);
  if (!body) {
    return { success: false, error: responseErrorMessage(res, body, failureNote), status: res.status };
  }
  if (!res.ok) return { success: false, error: serverErrorText(body) ?? res.statusText };
  return body as ApiResponse<T>;
}

/* ─── Request payload / query shapes (§6) ────────────────────────────────────── */

/** PUT /config — the whole per-tenant visibility config (all fields required). */
export interface SetVisibilityConfigInput {
  outletScope: string[];
  frequencyPerMonth: number;
  allowedSalesLevels: string[];
  geoFence: { enabled: boolean; radiusMeters: number };
  /** APPLIES-TO (optional): program / sub-program narrowing; empty = all. An ABSENT key is carried over by the backend. */
  programs?: string[];
  subPrograms?: string[];
  /** Sales photo view (optional): levels that see team photos in the sales app; empty = OFF; ABSENT = carried over. */
  salesPhotoViewLevels?: string[];
  /** Approve-override (optional, tenant-scoped): reviewers may approve over a rejection; ABSENT = carried over. */
  allowApproveOverride?: boolean;
  /** Override grace (optional, tenant-scoped): whole IST days after a window closes, 0–10; ABSENT = carried over. */
  overrideGraceDays?: number;
  /** Visibility campaigns (optional, Gifsy Admin only, needs frequencyPerMonth 1); ABSENT = carried over. */
  campaigns?: boolean;
}

/** PUT /form — replace the versioned capture form. */
export interface UpsertVisibilityFormInput {
  formSchema: VisibilityFormSchema;
}

/** GET /outlets — admin outlet-in-scope listing filters. */
export interface ScopeOutletsQuery {
  q?: string;
  zone?: string;
  state?: string;
}

/** POST /capture — a rep submits a capture for one in-scope outlet. */
export interface SubmitCaptureInput {
  outletId: string;
  /**
   * Visibility campaigns tenants, a CAMPAIGN stream row ONLY: the campaign this capture is for. Never sent for a
   * standing row or on any other tenant (Bajaj) — the body of before.
   */
  campaignId?: string;
  formValues?: Record<string, unknown>;
  /** Location gate (requireLocation tenants): the phone's submit-time fix — this request's fresh location. */
  captureGeo?: { lat: number; lng: number; accuracy?: number; capturedAt?: string };
}

/** POST /captures/:id/resubmit — re-capture after a rejection. */
export interface ResubmitCaptureInput {
  formValues?: Record<string, unknown>;
  /** Location gate (requireLocation tenants): the phone's submit-time fix — this request's fresh location. */
  captureGeo?: { lat: number; lng: number; accuracy?: number; capturedAt?: string };
}

/** GET /captures — GIFSY review-queue filters. */
export interface AdminListCapturesQuery {
  windowKey?: string;
  status?: VisibilityCaptureStatus;
  outletCode?: string;
  page?: number;
  limit?: number;
}

/** POST /captures/:id/reject — controlled reason code + optional detail. */
export interface RejectCaptureInput {
  reasonCode: VisibilityRejectReasonCode;
  reason?: string;
}

/**
 * POST /captures/:id/photo-review — a per-photo (per CAMERA field) review decision.
 * A REJECTED decision carries a controlled reason code + optional detail; the backend
 * recomputes the derived capture status after each decision.
 */
export interface PhotoReviewInput extends Partial<OverrideView> {
  fieldId: string;
  decision: VisibilityPhotoDecision;
  reasonCode?: VisibilityRejectReasonCode;
  reason?: string;
}

/**
 * Approve-override: exactly what the reviewer was looking at — the server refuses (409 "This capture changed — reload
 * and review again") when the capture moved since (another review, a re-take). Sent only with an override.
 */
export interface OverrideView {
  expectedVersion: number;
  expectedUpdatedAt: string;
  expectedRejectedFieldIds: string[];
}

/* ─── Response payload shapes (§6) ───────────────────────────────────────────── */

export interface VisibilityConfigResult {
  visibilityConfig: VisibilityConfig;
}

/** The stored VisibilityForm row (current version); null until authored. */
export interface VisibilityFormRecord {
  id: string;
  clientId: string;
  version: number;
  formSchema: VisibilityFormSchema;
  createdAt: string;
  updatedAt: string;
}

export interface UpsertVisibilityFormResult {
  form: VisibilityFormRecord;
  formVersion: unknown;
}

/** One outlet row in the admin in-scope listing (GET /outlets). */
export interface ScopeOutletRow {
  id: string;
  outletCode: string;
  name: string;
  zone: string | null;
  state: string | null;
  outletType: { code: string; name: string } | null;
}

export interface ScopeOutletsResult {
  outlets: ScopeOutletRow[];
  outletScope: string[];
  total: number;
}

/** POST /media — the stored object key result. */
export interface MediaUploadResult {
  key: string;
  fileUrl: string;
  mimeType: string;
  fileSizeBytes: number;
}

/* ─── Media view-path helpers (auth-gated app route, NOT a signed URL) ───────── */

/** Build the browser-facing auth-gated media view URL for a stored object key. */
export function mediaViewUrl(key: string): string {
  return `${BASE}/captures/media?key=${encodeURIComponent(key)}`;
}

/**
 * Rewrite a backend-provided `viewPath` (`/v1/visibility/captures/media?key=…`) to the
 * browser-facing `/api/…` origin. Idempotent for already-`/api/` paths.
 */
export function rewriteMediaViewPath(viewPath: string): string {
  return viewPath.replace(/^\/v1\//, '/api/');
}

/* ─── The canonical client ───────────────────────────────────────────────────── */

export const visibilityApi = {
  // ── Admin authoring (GIFSY_ADMIN) ──────────────────────────────────────────
  getConfig() {
    return api.get<VisibilityConfig>(`${BASE}/config`);
  },
  /** The tenant's real sales levels (code + name) — the only codes offered for "who sees team photos". */
  getSalesLevels() {
    return api.get<{ levels: Array<{ code: string; name: string }> }>(`${BASE}/config/sales-levels`);
  },
  setConfig(input: SetVisibilityConfigInput) {
    return api.put<VisibilityConfigResult>(`${BASE}/config`, input);
  },
  getForm() {
    return api.get<VisibilityFormRecord | null>(`${BASE}/form`);
  },
  upsertForm(input: UpsertVisibilityFormInput) {
    return api.put<UpsertVisibilityFormResult>(`${BASE}/form`, input);
  },
  listOutlets(query: ScopeOutletsQuery = {}) {
    return api.get<ScopeOutletsResult>(`${BASE}/outlets${qs(query as Record<string, unknown>)}`);
  },
  /** GIFSY upload — admin form-builder sample/reference images (multipart `file` → key). */
  uploadMedia(file: File | Blob, filename?: string) {
    const form = new FormData();
    form.append('file', file, filename ?? (file instanceof File ? file.name : 'capture'));
    return postMultipart<MediaUploadResult>(`${BASE}/media`, form, PHOTO_UPLOAD_RETRY_NOTE);
  },

  // ── Sales capture (front-line sales roles) ─────────────────────────────────
  /** SALES upload — a rep's capture photo (multipart `file` → stored object key). */
  uploadSalesMedia(file: File | Blob, filename?: string) {
    const form = new FormData();
    form.append('file', file, filename ?? (file instanceof File ? file.name : 'capture'));
    return postMultipart<MediaUploadResult>(`${BASE}/sales/media`, form, PHOTO_UPLOAD_RETRY_NOTE);
  },
  /** In-scope downline outlets + current-window status (reach + level scoped). */
  getSalesEligible() {
    return api.get<SalesEligibleResponse>(`${BASE}/sales/eligible`);
  },
  /**
   * Sales-safe read of the ACTIVE capture form schema (GIFSY owns authoring). `outletId` — visibility campaigns tenants
   * ONLY (each campaign has its own form: the response is the outlet's live campaign form + its `campaignId` when the
   * outlet is in a live campaign, else the tenant form for a standing outlet). Every other tenant calls it without an
   * outlet — exactly the request of before.
   */
  getSalesForm(outletId?: string, campaignId?: string) {
    // `campaignId` (campaigns tenants, a CAMPAIGN stream row only): that campaign's form. Absent = the STANDING stream
    // (tenant form) — never sent for a standing / Bajaj row.
    return api.get<(VisibilityFormRecord & { campaignId?: string }) | null>(
      `${BASE}/sales/form${qs({ outletId: outletId || undefined, campaignId: campaignId || undefined })}`,
    );
  },
  /**
   * One outlet: all windows of the current month, each with its capture status (D13). `campaignId` (campaigns tenants
   * only, opened from a CAMPAIGN row): that campaign stream's status; absent = the standing stream / every other tenant.
   */
  getOutletStatus(outletId: string, campaignId?: string) {
    return api.get<OutletStatusResponse>(
      `${BASE}/outlet/${outletId}/status${qs({ campaignId: campaignId || undefined })}`,
    );
  },
  /** One capture's CURRENT photos (sales photo view — only when the tenant lets the caller's level see photos). */
  getSalesCapturePhotos(captureId: string) {
    return api.get<SalesCapturePhotos>(`${BASE}/sales/captures/${encodeURIComponent(captureId)}/photos`);
  },
  /** Previous attempts: every photo each field of this capture held this window + its decision (same access as the photos). */
  getSalesCaptureHistory(captureId: string) {
    return api.get<SalesCaptureHistory>(`${BASE}/sales/captures/${encodeURIComponent(captureId)}/history`);
  },
  /**
   * DISPLAY ONLY: the fence's own distance (metres) for one phone fix at this outlet + the radius it uses — the
   * rep's "Distance from outlet" line. Both null when the fence does not apply (no outlet coordinates / fence off).
   */
  getFenceDistance(input: { outletId: string; lat: number; lng: number; accuracy?: number }) {
    return api.post<{ distanceMeters: number | null; radiusMeters: number | null }>(`${BASE}/sales/fence-distance`, input);
  },
  /** Submit a capture (window-key + geo-fence computed server-side). */
  submitCapture(input: SubmitCaptureInput) {
    return api.post<SubmitCaptureResult>(`${BASE}/capture`, input);
  },
  /** Re-capture after a rejection (D11). */
  resubmitCapture(captureId: string, input: ResubmitCaptureInput) {
    return api.post<SubmitCaptureResult>(`${BASE}/captures/${captureId}/resubmit`, input);
  },

  // ── Review queue (GIFSY_ADMIN) ─────────────────────────────────────────────
  listCaptures(query: AdminListCapturesQuery = {}) {
    return api.get<VisibilityCaptureListResponse>(
      `${BASE}/captures${qs(query as Record<string, unknown>)}`,
    );
  },
  getCapture(captureId: string) {
    return api.get<{ capture: VisibilityCaptureDetail }>(`${BASE}/captures/${captureId}`);
  },
  /**
   * Approve-all. With `override` (tenant approve-override switch ON only — the backend refuses it otherwise) the capture
   * is approved over its rejected photo(s); `expectedVersion` = the version on screen (stale-page guard). Without it the
   * body is today's `{}`.
   */
  approveCapture(captureId: string, override?: OverrideView) {
    return api.post<{ capture: VisibilityCapture }>(
      `${BASE}/captures/${captureId}/approve`,
      override ? { overrideRejected: true, ...override } : {},
    );
  },
  rejectCapture(captureId: string, input: RejectCaptureInput) {
    return api.post<{ capture: VisibilityCapture }>(
      `${BASE}/captures/${captureId}/reject`,
      input,
    );
  },
  /**
   * Per-photo (per CAMERA field) review decision — approve/reject ONE photo. The backend
   * sets `photoReviews[fieldId]`, recomputes the derived capture status (any required photo
   * REJECTED → CHANGES_REQUESTED; all required APPROVED → APPROVED), and returns the row.
   */
  reviewPhoto(captureId: string, input: PhotoReviewInput) {
    return api.post<{ capture: VisibilityCapture }>(
      `${BASE}/captures/${captureId}/photo-review`,
      input,
    );
  },

  // ── Reports: the month report lives in lib/visibility-report.ts (visibilityReportApi); the Excel export here ──
  /**
   * Browser-facing URL of the xlsx Visibility report (auth-gated). `windowKey` = one window; `month` (`YYYY-MM`) = a
   * whole month; neither = the current month (server default).
   */
  exportUrl(windowKey?: string, month?: string, campaignId?: string): string {
    // `campaignId` (visibility campaigns tenants only) is dropped by qs() when absent → the URL of before.
    return `${BASE}/report/export${qs({ windowKey, month, campaignId })}`;
  },
  /**
   * Download the xlsx export: a small one saves straight away; a big one (HTTP 202) is prepared in
   * the background and returned as `queued` — the screen points the person to the Downloads page.
   */
  async downloadExport(
    windowKey?: string,
    month?: string,
    /** Visibility campaigns tenants only: the report's campaign filter (absent = every campaign, the file of before). */
    campaignId?: string,
  ): Promise<
    | { success: true; queued?: { message: string; exportRequestId: string } }
    | { success: false; error: string }
  > {
    const out = await downloadOrQueue(this.exportUrl(windowKey, month, campaignId), {
      fallbackFileName: `visibility_report${windowKey ? `_${windowKey}` : month ? `_${month}` : ''}.xlsx`,
    });
    if (out.kind === 'queued') return { success: true, queued: { message: out.message, exportRequestId: out.exportRequestId } };
    if (out.kind === 'error') return { success: false, error: out.message };
    return { success: true };
  },
};

export type { Pagination };

/* ─── Query-string builder (drops undefined/empty) ───────────────────────────── */

function qs(params: Record<string, unknown>): string {
  const parts: string[] = [];
  for (const [k, v] of Object.entries(params)) {
    if (v === undefined || v === null || v === '') continue;
    parts.push(`${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`);
  }
  return parts.length ? `?${parts.join('&')}` : '';
}
