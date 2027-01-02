/**
 * Visibility campaigns — the client VISIBILITY AUDIT (queue + review drawer) and the "Auditor access" screen. The queue
 * lists ALL the tenant's visibility captures: STANDING ones (campaignId null, campaignName 'Standing') and campaign ones
 * (campaigns are additive, owner 2027-01-01).
 * Typed fetch helpers for /api/visibility/audit/* → backend /v1/visibility/audit/* (api/src/visibility/campaigns/
 * audit.controller.ts). Shapes mirror api/src/visibility/campaigns/campaigns.contract.ts (AuditQueueRow,
 * AuditCaptureDetail, AuditorGrantRow …) — keep the two in step. Every user-facing refusal comes from the SERVER
 * (the words live in the contract); this file only carries the labels the screen needs before any reply exists.
 *
 * DORMANT: every route 403s ("Visibility campaigns are not turned on for this client.") unless the tenant has the
 * campaigns switch on — a tenant without it (Bajaj) sees that plain refusal and nothing else. Never throws.
 */
import { call, type FundResult } from '@/lib/fund';
import { formatCampaignMonth, toBrowserPath, type ActorRef, type CampaignOption } from '@/lib/visibility-campaigns-shared';

export type { ActorRef, CampaignOption };

/** Page routes (the navigation lane wires these into the admin menu for campaign tenants only). */
export const VISIBILITY_AUDIT_ROUTE = '/admin/visibility-audit';
/** Head office / assumed Gifsy only: who is a Visibility Auditor. */
export const VISIBILITY_AUDITOR_ACCESS_ROUTE = '/admin/visibility-audit/access';

export type AuditReviewState ='PENDING' | 'ON_HOLD' | 'APPROVED' | 'REJECTED' | 'CHANGES_REQUESTED';

/** Same words as the contract's AUDIT_REVIEW_STATE_LABEL (the server also sends `reviewLabel` on every row). */
export const AUDIT_STATE_LABEL: Record<AuditReviewState, string> = {
  PENDING: 'Waiting for review',
  ON_HOLD: 'On hold',
  APPROVED: 'Approved',
  REJECTED: 'Rejected',
  CHANGES_REQUESTED: 'Needs re-take',
};
export const AUDIT_STATES: readonly AuditReviewState[] = ['PENDING', 'ON_HOLD', 'APPROVED', 'CHANGES_REQUESTED', 'REJECTED'];

/** Contract HOLD_REASON_MAX — the server refuses longer (its own message); the box stops at it too. */
export const HOLD_REASON_MAX = 500;
/** Reject detail max (AuditRejectDto @MaxLength(500)). */
export const REJECT_DETAIL_MAX = 500;

export interface HoldInfo {
  heldAt: string;
  heldBy: ActorRef;
  reason: string;
}

export interface AuditQueueRow {
  id: string;
  outletId: string;
  outletCode: string;
  outletName: string;
  state: string | null;
  zone: string | null;
  windowKey: string;
  month: string;
  /** null = a STANDING capture (the tenant's normal visibility scope, no campaign) — the queue lists both. */
  campaignId: string | null;
  /** Server-provided label: the campaign's name, or 'Standing' for a standing capture. */
  campaignName: string;
  status: string;
  reviewState: AuditReviewState;
  reviewLabel: string;
  hold: HoldInfo | null;
  capturedAt: string | null;
  receivedAt: string;
  geoFenceOk: boolean | null;
  submittedBy: { name: string | null; employeeCode: string | null } | null;
}

export interface AuditQueueResponse {
  captures: AuditQueueRow[];
  counts: Record<AuditReviewState, number>;
  pagination: { page: number; limit: number; total: number; pages: number };
  /**
   * Every held visibility capture of the tenant (standing + campaign), REGARDLESS of the filters / month — head office's "N on hold — waiting
   * for you" badge. Optional only so an older reply still renders (the screen then falls back to counts.ON_HOLD).
   */
  heldTotal?: number;
}

/** Campaign-filter value for the STANDING captures (no campaign) — sent as `campaignId=STANDING` (one shared copy). */
export { STANDING_CAMPAIGN_FILTER, STANDING_CAMPAIGN_OPTION_LABEL } from '@/lib/visibility-campaigns-shared';

export interface AuditQueueQuery {
  month?: string;
  /** A campaign id, or STANDING_CAMPAIGN_FILTER for the standing captures; omitted = all. */
  campaignId?: string;
  state?: string;
  zone?: string;
  status?: AuditReviewState;
  q?: string;
  page?: number;
  limit?: number;
}

export interface AuditMedia {
  fieldId: string;
  key: string;
  /** Auth-gated audit media path (`/v1/visibility/audit/captures/media?key=…`) — see mediaSrc(). */
  url: string;
  label?: string;
  type?: string;
  /** Per-photo shutter-time GPS fix, when the photo carries one. */
  geo?: { lat: number; lng: number; accuracy?: number | null } | null;
  fenceStatus?: 'inside' | 'outside' | 'unverifiable';
  review?: { status?: 'APPROVED' | 'REJECTED' | null; reasonCode?: string | null; reason?: string | null } | null;
}

export interface AuditHistoryEvent {
  id: string;
  action: string;
  actionLabel: string;
  reasonCode: string | null;
  reason: string | null;
  actorName: string | null;
  actorRole: string | null;
  createdAt: string;
}

export interface AuditCaptureDetail extends AuditQueueRow {
  formVersion: number;
  formValues: Record<string, unknown> | null;
  fieldLabels: Record<string, string>;
  media: AuditMedia[];
  photoReviews: Record<string, unknown>;
  reviewHistory: AuditHistoryEvent[];
  /** null for a STANDING capture (no campaign) → the drawer shows no campaign instructions / reference block. */
  campaign: { id: string; name: string; instructions: string | null; sampleImageUrls: string[] } | null;
  canApprove: boolean;
  canReject: boolean;
  canHold: boolean;
  readOnlyReason: string | null;
  /** Why Approve is not offered although the capture is otherwise decidable (a photo already rejected) — S7. */
  approveBlockedReason?: string | null;
  monthEnded: boolean;
  /**
   * The capture version on screen — every decision sends it back as `expectedVersion`; a re-take meanwhile → 409 and
   * the drawer re-reads. Always sent by the API (optional only so an older reply still renders).
   */
  currentVersion?: number;
  /** GPS fields with their own distance to the outlet (same as the Gifsy review). */
  geo?: Array<{ fieldId: string; label: string; value: unknown; usedForFence: boolean; ownDistanceMeters: number | null }>;
  /** Capture-level fence verdict + distance / accuracy (same as the Gifsy review). */
  geoFence?: {
    geoFenceOk: boolean | null;
    distanceMeters: number | null;
    captureLat: number | null;
    captureLng: number | null;
    captureAccuracy: number | null;
  };
  /**
   * Other captures sharing a photo hash (owner sign-off 2027-01-01: say WHERE it was used before — outlet, stream,
   * month). One row per (hash, capture); the drawer dedupes by captureId. Absent / empty → no warning.
   */
  duplicateMatches?: Array<{
    hash: string;
    captureId: string;
    outletCode: string;
    windowKey: string;
    campaignId: string | null;
    stream: string;
  }>;
}

/** GET /v1/visibility/audit/me — the SAME gate every audit route runs, as a yes/no (never a 403 for the 3 roles). */
export interface AuditSelfCheck {
  canAudit: boolean;
  role: string;
  reason?: string;
}

export interface AuditDecisionResponse {
  capture: AuditQueueRow;
  warnings: string[];
  retakePossible?: boolean;
}

export interface AuditorGrantRow {
  userId: string;
  name: string | null;
  phone: string | null;
  email: string | null;
  active: boolean;
  grantedAt: string;
  grantedBy: ActorRef | null;
  revokedAt: string | null;
  revokedBy: ActorRef | null;
  revokedReason: string | null;
  revokedText: string | null;
}

export interface AuditorEligibleUser {
  userId: string;
  name: string | null;
  phone: string | null;
  email: string | null;
}

export interface AuditorGrantListResponse {
  grants: AuditorGrantRow[];
  eligibleUsers: AuditorEligibleUser[];
}

const BASE = '/api/visibility/audit';

function qs(q: Record<string, unknown>): string {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(q)) {
    if (v === undefined || v === null || v === '') continue;
    p.set(k, String(v));
  }
  const s = p.toString();
  return s ? `?${s}` : '';
}

const jsonInit = (method: 'POST' | 'DELETE', body: unknown): RequestInit => ({
  method,
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(body ?? {}),
});

/** The browser path of an audit media URL (`/v1/…` → same-origin `/api/…`). */
export const mediaSrc = toBrowserPath;

export const visibilityAuditApi = {
  /** May I open the visibility audit? (nav + page role gate) */
  me: (): Promise<FundResult<AuditSelfCheck>> => call<AuditSelfCheck>(`${BASE}/me`),
  list: (q: AuditQueueQuery): Promise<FundResult<AuditQueueResponse>> =>
    call<AuditQueueResponse>(`${BASE}/captures${qs(q as Record<string, unknown>)}`),
  get: (id: string): Promise<FundResult<{ capture: AuditCaptureDetail }>> =>
    call<{ capture: AuditCaptureDetail }>(`${BASE}/captures/${encodeURIComponent(id)}`),
  approve: (id: string, expectedVersion?: number): Promise<FundResult<AuditDecisionResponse>> =>
    call<AuditDecisionResponse>(
      `${BASE}/captures/${encodeURIComponent(id)}/approve`,
      jsonInit('POST', expectedVersion !== undefined ? { expectedVersion } : {}),
    ),
  reject: (
    id: string,
    body: { reasonCode: string; reason?: string; expectedVersion?: number },
  ): Promise<FundResult<AuditDecisionResponse>> =>
    call<AuditDecisionResponse>(`${BASE}/captures/${encodeURIComponent(id)}/reject`, jsonInit('POST', body)),
  hold: (id: string, body: { reason: string; expectedVersion?: number }): Promise<FundResult<AuditDecisionResponse>> =>
    call<AuditDecisionResponse>(`${BASE}/captures/${encodeURIComponent(id)}/hold`, jsonInit('POST', body)),

  /** Campaign names for the filter — every audit caller (auditor included); this tenant, archived left out. */
  campaigns: (): Promise<FundResult<{ campaigns: CampaignOption[] }>> =>
    call<{ campaigns: CampaignOption[] }>(`${BASE}/campaigns`),

  grants: (): Promise<FundResult<AuditorGrantListResponse>> => call<AuditorGrantListResponse>(`${BASE}/grants`),
  grant: (userId: string): Promise<FundResult<{ grant: AuditorGrantRow }>> =>
    call<{ grant: AuditorGrantRow }>(`${BASE}/grants`, jsonInit('POST', { userId })),
  revoke: (userId: string, reason?: string): Promise<FundResult<{ grant: AuditorGrantRow }>> =>
    call<{ grant: AuditorGrantRow }>(
      `${BASE}/grants/${encodeURIComponent(userId)}`,
      jsonInit('DELETE', reason && reason.trim() ? { reason: reason.trim() } : {}),
    ),
};

/**
 * A decision refused because someone else got there first (or the capture changed): 409 (lost update / changed),
 * 400 "already been reviewed" / "already on hold" / "only … waiting for review", 403 "on hold — only head office".
 * The drawer then re-reads the capture and shows the server's words.
 */
export function isStaleDecision(r: { ok: false; status?: number; message: string }): boolean {
  if (r.status === 409) return true;
  if (r.status === 400 || r.status === 403) {
    return /already been reviewed|already on hold|waiting for review can be put on hold|only head office can approve/i.test(r.message);
  }
  return false;
}

/** Plain words for a role code in "who did it" lines. */
export function roleWord(role: string | null | undefined): string {
  switch (role) {
    case 'MIS_USER':
      return 'Visibility Auditor';
    case 'CLIENT_ADMIN':
      return 'Head office';
    case 'GIFSY_ADMIN':
      return 'Gifsy';
    default:
      return '';
  }
}

/** "Name (role)" — never blank. */
export function actorLine(name: string | null | undefined, role: string | null | undefined): string {
  const who = name && name.trim() ? name.trim() : 'Unknown user';
  const r = roleWord(role);
  return r ? `${who} (${r})` : who;
}

/**
 * A phone shown as "ending 3210". The server already sends it masked to the last 4 digits ("XXXXXX3210"); this reads
 * the digits that are there, so either form shows the same.
 */
export function phoneEnding(phone: string | null | undefined): string | null {
  const digits = (phone ?? '').replace(/\D/g, '');
  return digits.length >= 4 ? `ending ${digits.slice(-4)}` : null;
}

/** 'YYYY-MM' → "January 2027" (the shared campaign month wording). */
export const monthLabel = formatCampaignMonth;
