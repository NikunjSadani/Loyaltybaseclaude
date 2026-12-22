/**
 * Per-photo attempts history (owner 2026-12-22, platform-wide approved) — for ONE capture (one window), every photo a
 * field has held across the capture's versions, oldest → newest, each with the decision it got and why.
 *
 * Sources (all append-only, never rewritten):
 *  - `VisibilityCaptureSubmission.formValues` — each version's FROZEN answers (old photo keys stay; files are never
 *    deleted). An attempt = one distinct photo key of one field; a photo carried forward unchanged into a later
 *    version (an approved photo kept on a partial re-take) is the SAME attempt, attributed to the version that first
 *    held it.
 *  - `VisibilityReviewEvent` — AUTHORITATIVE for decisions + reasons: PHOTO_APPROVED / PHOTO_REJECTED (one field) and
 *    CAPTURE_APPROVED_ALL / CAPTURE_REJECTED_ALL (every photo the version held — a whole-capture rejection is mapped onto
 *    each photo, flagged `wholeCapture`). The newest decision of a version wins.
 *  - Fallback when a version has no decision event for a photo: that version's submission `photoReviews` snapshot
 *    (review writes mirror the live map onto the current version's row), then — for the CURRENT version only — the
 *    live capture `photoReviews`.
 *
 * Audience: 'admin' sees the reviewer's name; 'sales' sees only the role word ("Reviewer") — never a Gifsy name.
 * Pure — no Nest / Prisma.
 */
import { Prisma, VisibilityReviewAction } from '@prisma/client';
import { readMediaValue, readPhotoReviews, PhotoReview, VisibilityFormSchema } from './visibility-types';
import { reasonCodeLabel, reasonDisplayText } from './visibility-report-labels';
import { IMPORTED_REVIEW_ACTOR_LABEL } from './visibility-review-events';

/** The role word a sales viewer sees instead of the reviewer's name. */
export const SALES_REVIEWER_ROLE_LABEL = 'Reviewer';

export type PhotoAttemptDecision = 'APPROVED' | 'REJECTED' | 'PENDING' | 'REPLACED';

export interface PhotoAttempt {
  /** 1-based attempt number within this photo field (oldest = 1). */
  attempt: number;
  /** The version that first held this photo. */
  version: number;
  mediaKey: string;
  /** Auth-gated media stream path (`/v1/visibility/captures/media?key=…&c=<captureId>`) — never a public URL. */
  viewPath: string;
  /** When the version that first held this photo was submitted (ISO). */
  submittedAt: string | null;
  /** Who submitted that version (a sales user's name — already shown to sales as "Taken by"). */
  submittedBy: string | null;
  /**
   * APPROVED / REJECTED = the latest decision this photo got (in any version that held it); PENDING = the current photo,
   * not reviewed yet; REPLACED = an older photo superseded without a recorded decision.
   */
  decision: PhotoAttemptDecision;
  reasonCode: string | null;
  /** The reason code's label ("Photo is blurry / unclear"); null when no code. */
  reasonLabel: string | null;
  /** The reviewer's own words; null when none. */
  reason: string | null;
  /** One display string: "Label — words" / label / words (reasonDisplayText); null when not rejected / nothing recorded. */
  reasonText: string | null;
  /** The REJECTED decision came from a whole-capture reject (reject-all) — the same reason applies to every photo. */
  wholeCapture: boolean;
  /** admin: the reviewer's name (snapshot, else current name); sales: "Reviewer". null when undecided / unknown. */
  reviewer: string | null;
  reviewedAt: string | null;
  /** This is the photo the capture holds NOW (the live version's key). */
  current: boolean;
}

export interface PhotoAttemptHistory {
  fieldId: string;
  label: string;
  /** Oldest → newest. Always ≥ 1 entry. */
  attempts: PhotoAttempt[];
}

/** GET /v1/visibility/sales/captures/:captureId/history response. */
export interface SalesCaptureHistory {
  captureId: string;
  windowKey: string;
  currentVersion: number;
  status: string;
  photos: PhotoAttemptHistory[];
}

/**
 * One photo shown BESIDE a rejection reason on the sales surfaces (list row, outlet card, Tasks) — only sent when the
 * caller may view that capture's photos. `reason` null on a whole-capture reject (its reason is shown once).
 */
export interface RejectionPhoto {
  fieldId: string;
  label: string;
  reason: string | null;
  viewPath: string;
  /** Earlier photos of this field in this window (the "Previous attempts (N)" count; 0 = none). */
  previousAttempts: number;
}

/** A stored version (submission) row — the columns this helper reads. */
export interface HistorySubmissionRow {
  version: number;
  formValues: Prisma.JsonValue | null;
  photoReviews?: Prisma.JsonValue | null;
  createdAt: Date | null;
  submittedBy?: { user?: { name?: string | null } | null } | null;
  /** Legacy fallback (a version older than the events / snapshots): its own status + whole-capture reason columns. */
  status?: string | null;
  rejectionReason?: string | null;
  rejectionReasonCode?: string | null;
}

/** A review event row — the columns this helper reads. */
export interface HistoryEventRow {
  id: string;
  version: number;
  action: VisibilityReviewAction | string;
  fieldId: string | null;
  reasonCode: string | null;
  reason: string | null;
  actorUserId?: string | null;
  actorName: string | null;
  createdAt: Date;
}

export interface HistoryCaptureRow {
  id: string;
  currentVersion: number;
  formValues: Prisma.JsonValue | null;
  photoReviews: Prisma.JsonValue | null;
  receivedAt?: Date | null;
}

export interface BuildPhotoHistoryOpts {
  audience: 'admin' | 'sales';
  /** Admin: user id → current name, for a decision whose event has no name snapshot (or a photoReviews fallback). */
  userNames?: Map<string, string>;
  /** An imported old-app capture: the reviewer is always the old app (never the importing admin). */
  imported?: boolean;
}

/** The capture's CAMERA fields in form order: the given schemas in order, each id once (first label wins). */
export function cameraFieldsOf(schemas: Array<VisibilityFormSchema | null | undefined>): Array<{ id: string; label: string }> {
  const out: Array<{ id: string; label: string }> = [];
  const seen = new Set<string>();
  for (const s of schemas) {
    for (const f of s?.fields ?? []) {
      if (f.type !== 'CAMERA' || seen.has(f.id)) continue;
      seen.add(f.id);
      out.push({ id: f.id, label: (f.label ?? '').trim() || 'Photo' });
    }
  }
  return out;
}

export function mediaViewPath(key: string, captureId: string): string {
  return `/v1/visibility/captures/media?key=${encodeURIComponent(key)}&c=${encodeURIComponent(captureId)}`;
}

const iso = (d: Date | null | undefined): string | null =>
  d instanceof Date && !isNaN(d.getTime()) ? d.toISOString() : null;

const asRecord = (v: unknown): Record<string, unknown> =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};

/** Tie-break rank for same-timestamp events (a photo decision before the whole-capture one, like the review timeline). */
const RANK: Record<string, number> = {
  PHOTO_APPROVED: 1,
  PHOTO_REJECTED: 1,
  CAPTURE_APPROVED_ALL: 2,
  CAPTURE_REJECTED_ALL: 2,
};

interface Decision {
  status: 'APPROVED' | 'REJECTED';
  reasonCode: string | null;
  reason: string | null;
  wholeCapture: boolean;
  actorUserId: string | null;
  actorName: string | null;
  at: string | null;
}

/**
 * Build the per-photo attempts history of one capture. `cameraFields` = the capture's CAMERA fields in display order
 * (cameraFieldsOf over its form version + the submissions' versions); a field id with photos but missing from the list
 * is appended as 'Photo' (never dropped). Only fields that ever held a photo are returned.
 */
export function buildPhotoAttemptHistory(
  capture: HistoryCaptureRow,
  cameraFields: Array<{ id: string; label: string }>,
  submissions: HistorySubmissionRow[],
  events: HistoryEventRow[],
  opts: BuildPhotoHistoryOpts,
): PhotoAttemptHistory[] {
  const versions = [...submissions].sort((a, b) => a.version - b.version);
  // The live row is the current version's truth; a missing current submission row (never expected) is synthesised.
  if (!versions.some((s) => s.version === capture.currentVersion)) {
    versions.push({
      version: capture.currentVersion,
      formValues: capture.formValues,
      photoReviews: capture.photoReviews,
      createdAt: capture.receivedAt ?? null,
    });
  }
  const currentValues = asRecord(capture.formValues);
  const liveReviews = readPhotoReviews(capture.photoReviews);

  // Decision events grouped by version, newest first (deterministic: time, rank, id).
  const decisionEvents = events
    .filter((e) => RANK[e.action] !== undefined)
    .sort(
      (a, b) =>
        b.createdAt.getTime() - a.createdAt.getTime() ||
        (RANK[b.action] ?? 0) - (RANK[a.action] ?? 0) ||
        (a.id < b.id ? 1 : a.id > b.id ? -1 : 0),
    );

  /** The newest decision EVENT about `fieldId` made while version `v` was live. */
  const eventDecisionAt = (v: HistorySubmissionRow, fieldId: string): Decision | null => {
    const ev = decisionEvents.find(
      (e) =>
        e.version === v.version &&
        (e.action === 'CAPTURE_APPROVED_ALL' || e.action === 'CAPTURE_REJECTED_ALL' || e.fieldId === fieldId),
    );
    if (ev) {
      const rejected = ev.action === 'PHOTO_REJECTED' || ev.action === 'CAPTURE_REJECTED_ALL';
      return {
        status: rejected ? 'REJECTED' : 'APPROVED',
        reasonCode: rejected ? ev.reasonCode ?? null : null,
        reason: rejected ? ev.reason ?? null : null,
        wholeCapture: ev.action === 'CAPTURE_REJECTED_ALL',
        actorUserId: ev.actorUserId ?? null,
        actorName: ev.actorName ?? null,
        at: iso(ev.createdAt),
      };
    }
    return null;
  };

  /** Fallback when no event exists: version `v`'s photoReviews snapshot, then (current version only) the live row. */
  const snapshotDecisionAt = (v: HistorySubmissionRow, fieldId: string): Decision | null => {
    let r: PhotoReview | undefined = readPhotoReviews(v.photoReviews)[fieldId];
    if (!r && v.version === capture.currentVersion) r = liveReviews[fieldId];
    if (!r && v.status === 'REJECTED') {
      // Legacy version (before per-version snapshots / events): its own whole-capture rejection columns.
      return {
        status: 'REJECTED',
        reasonCode: v.rejectionReasonCode ?? null,
        reason: v.rejectionReason ?? null,
        wholeCapture: true,
        actorUserId: null,
        actorName: null,
        at: null,
      };
    }
    if (!r) return null;
    return {
      status: r.status,
      reasonCode: r.status === 'REJECTED' ? r.reasonCode ?? null : null,
      reason: r.status === 'REJECTED' ? r.reason ?? null : null,
      wholeCapture: false,
      actorUserId: r.reviewedByUserId || null,
      actorName: null,
      at: r.reviewedAt || null,
    };
  };

  const reviewerOf = (d: Decision): string | null => {
    if (opts.audience === 'sales') return SALES_REVIEWER_ROLE_LABEL;
    if (opts.imported) return IMPORTED_REVIEW_ACTOR_LABEL;
    return d.actorName?.trim() || (d.actorUserId ? opts.userNames?.get(d.actorUserId) ?? null : null);
  };

  // Field order: the given camera fields, then (admin only) any other field id that held a photo in some version. Sales
  // never gets such a field: the sales media check only serves keys of a known form CAMERA field, so its thumbnails
  // could never load.
  const order = [...cameraFields];
  const known = new Set(order.map((f) => f.id));
  const cameraIds = new Set(known);
  for (const v of opts.audience === 'admin' ? versions : []) {
    for (const [id, raw] of Object.entries(asRecord(v.formValues))) {
      if (known.has(id)) continue;
      // Only an object `{ key }` is safely a photo when the field is unknown (a bare string could be a text answer).
      if (raw && typeof raw === 'object' && !Array.isArray(raw) && readMediaValue(raw).key) {
        known.add(id);
        cameraIds.add(id);
        order.push({ id, label: 'Photo' });
      }
    }
  }

  const out: PhotoAttemptHistory[] = [];
  for (const f of order) {
    if (!cameraIds.has(f.id)) continue;
    const currentKey = readMediaValue(currentValues[f.id]).key;
    // key → the versions that held it (ascending).
    const byKey = new Map<string, HistorySubmissionRow[]>();
    for (const v of versions) {
      const key = readMediaValue(asRecord(v.formValues)[f.id]).key;
      if (!key) continue;
      const list = byKey.get(key) ?? [];
      list.push(v);
      byKey.set(key, list);
    }
    if (byKey.size === 0) continue;
    const attempts: PhotoAttempt[] = [];
    for (const [key, held] of byKey) {
      const first = held[0];
      // Events first across EVERY version that held this photo (newest version first) — a carried-forward approved
      // photo's live/snapshot entry is only a copy of the original event; snapshots only when no event exists at all.
      // An EARLIER version's decision carries forward only when it is an APPROVAL — exactly what resubmit carries (a
      // rejected photo re-sent unchanged into a later version is not re-reviewed there yet → pending, never "rejected").
      const last = held.length - 1;
      const carries = (i: number, d: Decision | null) => (d && (i === last || d.status === 'APPROVED') ? d : null);
      let decision: Decision | null = null;
      for (let i = last; i >= 0 && !decision; i--) decision = carries(i, eventDecisionAt(held[i], f.id));
      for (let i = last; i >= 0 && !decision; i--) decision = carries(i, snapshotDecisionAt(held[i], f.id));
      const isCurrent = key === currentKey;
      const status: PhotoAttemptDecision = decision ? decision.status : isCurrent ? 'PENDING' : 'REPLACED';
      const rejected = decision?.status === 'REJECTED';
      attempts.push({
        attempt: 0,
        version: first.version,
        mediaKey: key,
        viewPath: mediaViewPath(key, capture.id),
        submittedAt: iso(first.createdAt),
        submittedBy: first.submittedBy?.user?.name?.trim() || null,
        decision: status,
        reasonCode: rejected ? decision!.reasonCode : null,
        reasonLabel: rejected && decision!.reasonCode ? reasonCodeLabel(decision!.reasonCode) : null,
        reason: rejected ? decision!.reason?.trim() || null : null,
        reasonText: rejected ? reasonDisplayText(decision!.reason, decision!.reasonCode) || null : null,
        wholeCapture: rejected ? decision!.wholeCapture : false,
        reviewer: decision ? reviewerOf(decision) : null,
        reviewedAt: decision?.at ?? null,
        current: isCurrent,
      });
    }
    attempts.sort((a, b) => a.version - b.version || (a.current ? 1 : 0) - (b.current ? 1 : 0));
    attempts.forEach((a, i) => (a.attempt = i + 1));
    out.push({ fieldId: f.id, label: f.label, attempts });
  }
  return out;
}

/**
 * The photos to show BESIDE a sent-back capture's reason (sales list row / outlet card / Tasks), in form order:
 *  - CHANGES_REQUESTED: each photo whose review is REJECTED, with its own reason (null when none recorded — the app
 *    says "No reason recorded").
 *  - REJECTED (whole capture): every photo the capture holds; `reason` null unless it differs from the capture's reason
 *    (the capture's reason is shown once).
 *  - anything else: [].
 * A flagged field missing from the form is appended as 'Photo'. A field without a stored photo is skipped.
 */
export function buildRejectionPhotos(
  capture: {
    id: string;
    status: string | null;
    formValues: Prisma.JsonValue | null;
    photoReviews: Prisma.JsonValue | null;
    rejectionReason: string | null;
    rejectionReasonCode?: string | null;
  },
  schema: VisibilityFormSchema | null | undefined,
  submissions: Array<{ formValues: Prisma.JsonValue | null }>,
): RejectionPhoto[] {
  if (capture.status !== 'REJECTED' && capture.status !== 'CHANGES_REQUESTED') return [];
  const whole = capture.status === 'REJECTED';
  const values = asRecord(capture.formValues);
  const reviews = readPhotoReviews(capture.photoReviews);
  const captureReason = whole ? reasonDisplayText(capture.rejectionReason, capture.rejectionReasonCode) || null : null;
  const fields = cameraFieldsOf([schema]);
  const known = new Set(fields.map((f) => f.id));
  for (const id of Object.keys(reviews)) if (!known.has(id)) fields.push({ id, label: 'Photo' });
  const picked: Array<{ id: string; label: string; key: string; reason: string | null }> = [];
  for (const f of fields) {
    const key = readMediaValue(values[f.id]).key;
    if (!key) continue;
    const r = reviews[f.id];
    if (whole) {
      const own = r?.status === 'REJECTED' ? reasonDisplayText(r.reason, r.reasonCode) || null : null;
      picked.push({ id: f.id, label: f.label, key, reason: own && own !== captureReason ? own : null });
    } else if (r?.status === 'REJECTED') {
      picked.push({ id: f.id, label: f.label, key, reason: reasonDisplayText(r.reason, r.reasonCode) || null });
    }
  }
  const counts = previousAttemptCounts(capture.formValues, picked.map((p) => p.id), submissions);
  return picked.map((p) => ({
    fieldId: p.id,
    label: p.label,
    reason: p.reason,
    viewPath: mediaViewPath(p.key, capture.id),
    previousAttempts: counts.get(p.id) ?? 0,
  }));
}

/** How many EARLIER photos (attempts before the current one) each field has — the "Previous attempts (N)" count. */
export function previousAttemptCounts(
  currentValues: Prisma.JsonValue | null,
  fieldIds: string[],
  submissions: Array<{ formValues: Prisma.JsonValue | null }>,
): Map<string, number> {
  const cur = asRecord(currentValues);
  const out = new Map<string, number>();
  for (const id of fieldIds) {
    const currentKey = readMediaValue(cur[id]).key;
    const keys = new Set<string>();
    for (const s of submissions) {
      const k = readMediaValue(asRecord(s.formValues)[id]).key;
      if (k && k !== currentKey) keys.add(k);
    }
    out.set(id, keys.size);
  }
  return out;
}

/** A photo review as a SALES caller receives it: status / reason / date only — never the reviewer's user id. */
export interface SalesPhotoReview {
  status: 'APPROVED' | 'REJECTED';
  reasonCode?: string;
  reason?: string;
  reviewedAt: string;
}

/**
 * The capture's photoReviews map for a sales response (list row / outlet card): each entry reduced to status, reason
 * code, reason words and review date (owner 2026-12-22 — the reviewer id is admin-only). null / empty / garbage → null
 * (the same value the response carried before for "no reviews").
 */
export function salesPhotoReviews(v: Prisma.JsonValue | null | undefined): Record<string, SalesPhotoReview> | null {
  if (v === null || v === undefined) return null;
  const reviews = readPhotoReviews(v);
  const out: Record<string, SalesPhotoReview> = {};
  for (const [fieldId, r] of Object.entries(reviews)) {
    out[fieldId] = {
      status: r.status,
      ...(r.reasonCode !== undefined ? { reasonCode: r.reasonCode } : {}),
      ...(r.reason !== undefined ? { reason: r.reason } : {}),
      reviewedAt: r.reviewedAt,
    };
  }
  return out;
}
