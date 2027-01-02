/**
 * lib/visibility-campaigns.ts — typed client for Visibility CAMPAIGNS (VISIBILITY-CAMPAIGNS-DESIGN.md, "As built").
 *
 * Browser → same-origin `/api/visibility/campaigns/*` → backend `/v1/visibility/campaigns/*` (CLIENT_ADMIN of the
 * tenant, or an ASSUMED GIFSY_ADMIN). Every route 403s "Visibility campaigns are not turned on for this client." when
 * the tenant's `visibilityConfig.campaigns` switch is off, so nothing here can act on a tenant without it (Bajaj).
 *
 * Shapes mirror `api/src/visibility/campaigns/campaigns.contract.ts` (+ the Phase 2 additive fields `progress` and the
 * remove `outcomes`). User-facing copy comes from the SERVER (statusLabel, actionLabel, row messages, refusals) — this
 * file never re-types a backend message.
 */

import { api, type ApiResponse } from '@/lib/api-client';
import {
  readJsonSafe,
  responseErrorMessage,
  networkErrorMessage,
  serverErrorText,
  NOTHING_SAVED_NOTE,
  MAYBE_SAVED_NOTE,
  PHOTO_UPLOAD_RETRY_NOTE,
} from '@/lib/safe-response';
import { downloadOrQueue } from '@/lib/exports/download';
import type { VisibilityFormSchema } from '@/lib/visibility-types';
import { formatCampaignMonthRange, toBrowserPath, type ActorRef } from '@/lib/visibility-campaigns-shared';

export type { ActorRef };

const BASE = '/api/visibility/campaigns';

/* ─── Shapes (mirror of campaigns.contract.ts) ─────────────────────────────── */

export type CampaignStatus = 'SCHEDULED' | 'LIVE' | 'ENDED' | 'ARCHIVED';

export interface CampaignProgress {
  month: string;
  outletsThisMonth: number;
  submitted: number;
  onHold: number;
  approved: number;
  rejected: number;
  changesRequested: number;
}

export interface CampaignDto {
  id: string;
  name: string;
  startMonth: string;
  endMonth: string;
  instructions: string | null;
  sampleImageKeys: string[];
  sampleImageUrls: string[];
  status: CampaignStatus;
  statusLabel: string;
  archivedAt: string | null;
  outletCount: number;
  formVersion: number | null;
  createdAt: string;
  createdBy: ActorRef;
  updatedAt: string;
  updatedBy: ActorRef | null;
  /** List rows only (current IST month). */
  progress?: CampaignProgress;
}

export interface Pagination { page: number; limit: number; total: number; pages: number }

export interface CampaignListResponse { campaigns: CampaignDto[]; pagination: Pagination }
export interface CampaignResponse { campaign: CampaignDto }

export interface CampaignInput {
  name?: string;
  startMonth?: string;
  endMonth?: string;
  instructions?: string | null;
  sampleImageKeys?: string[];
}

export interface CampaignClash {
  outletId: string;
  outletCode: string;
  outletName: string | null;
  otherCampaignId: string;
  otherCampaignName: string;
  otherFromMonth: string;
  otherToMonth: string;
  fromMonth: string;
  toMonth: string;
}

export interface OutletFilter {
  states?: string[];
  zones?: string[];
  outletTypes?: string[];
  programs?: string[];
  subPrograms?: string[];
}

export type OutletPreviewStatus =
  | 'WILL_ADD' | 'ALREADY_IN' | 'UNKNOWN_CODE' | 'NOT_APPLICABLE' | 'NOT_CAPTURABLE_WARN' | 'DUPLICATE_IN_FILE' | 'CLASH';
/** Rows that ARE added on confirm (the warning row is added, with its warning shown). */
export const OUTLET_PREVIEW_ADDABLE: ReadonlySet<OutletPreviewStatus> = new Set(['WILL_ADD', 'NOT_CAPTURABLE_WARN']);

export interface OutletPreviewRow {
  rowNumber: number | null;
  outletCode: string;
  outletId: string | null;
  outletName: string | null;
  state: string | null;
  zone: string | null;
  status: OutletPreviewStatus;
  statusLabel: string;
  message: string | null;
  clash: CampaignClash | null;
}

export interface OutletPreviewResponse {
  previewId: string;
  fromMonth: string;
  toMonth: string;
  rows: OutletPreviewRow[];
  counts: Record<OutletPreviewStatus, number>;
  refusedDownloadUrl: string | null;
}

export interface OutletConfirmResponse {
  added: number;
  refused: OutletPreviewRow[];
  refusedDownloadUrl: string | null;
  campaign: CampaignDto;
}

export type CampaignRemoveOutcome = 'ENDS_AFTER_THIS_MONTH' | 'ENDED_LAST_MONTH' | 'REMOVED';
export interface CampaignRemoveOutcomeRow { outletId: string; outletCode: string; outcome: CampaignRemoveOutcome; message: string }
export interface OutletRemoveResponse {
  removed: number;
  endedAtPreviousMonth: number;
  endsAfterThisMonth: number;
  outcomes: CampaignRemoveOutcomeRow[];
  campaign: CampaignDto;
}

export interface CampaignOutletRow {
  membershipId: string;
  outletId: string;
  outletCode: string;
  outletName: string | null;
  state: string | null;
  zone: string | null;
  fromMonth: string;
  toMonth: string;
  addedAt: string;
  addedBy: ActorRef;
  removedAt: string | null;
  removedBy: ActorRef | null;
}
export interface CampaignOutletListResponse {
  outlets: CampaignOutletRow[];
  pagination: Pagination;
  /**
   * Active memberships matching the current `q` that "Remove" would act on (not removed AND still in the campaign this
   * month or later; ignores `includeRemoved`). Drives "Select all N matching outlets". Absent on an older server.
   */
  removableTotal?: number;
}

/** Remove by explicit ids, or every removable outlet matching the search (the server re-counts; 409 if it changed). */
export type OutletRemoveTarget = string[] | { matching: { q?: string }; expectedTotal: number };

/** The most outlets one "remove all matching" may act on (the server refuses more with a 400). */
export const REMOVE_MATCHING_MAX = 10_000;

/** GET /campaigns/switch-summary — what turning the campaigns switch on / off would touch (Gifsy, assumed). */
export interface CampaignSwitchSummary {
  campaignsOn: boolean;
  liveCampaigns: number;
  liveOutlets: number;
  heldCaptures: number;
}

export interface CampaignHistoryEvent {
  id: string;
  action: string;
  actionLabel: string;
  changes: Record<string, unknown>;
  outletCount: number | null;
  outletCodes: string[] | null;
  actor: { id: string; name: string; role: string };
  createdAt: string;
}
export interface CampaignHistoryResponse { events: CampaignHistoryEvent[] }

export interface CampaignFormResponse {
  campaignId: string;
  published: { formSchema: VisibilityFormSchema; version: number; publishedAt: string; publishedBy: ActorRef | null } | null;
  draft: { formSchema: VisibilityFormSchema; savedAt: string; savedBy: ActorRef | null } | null;
  copiedFromTenantVersion: number | null;
}

export interface SampleImageUploadResponse { key: string; viewUrl: string }

/** A failed write: the server's reason + (409 clash refusals) the clash list when the server sends one. */
export interface CampaignWriteFailure {
  success: false;
  error: string;
  status?: number;
  clashes?: CampaignClash[];
  totalClashes?: number;
}
export type CampaignWriteResult<T> = { success: true; data: T } | CampaignWriteFailure;

/* ─── Helpers ──────────────────────────────────────────────────────────────── */

/**
 * One clash in plain words (same sentence as the backend's campaignClashMessage, months worded the same way — the 409
 * `details` carry the clash list but no per-clash text).
 */
export function clashText(c: CampaignClash): string {
  const who = c.outletName ? `${c.outletCode} (${c.outletName})` : c.outletCode;
  return (
    `Outlet ${who} is already in the campaign "${c.otherCampaignName}" for ` +
    `${formatCampaignMonthRange(c.otherFromMonth, c.otherToMonth)}, which overlaps ${formatCampaignMonthRange(c.fromMonth, c.toMonth)}.`
  );
}

function qs(params: Record<string, unknown>): string {
  const parts: string[] = [];
  for (const [k, v] of Object.entries(params)) {
    if (v === undefined || v === null || v === '') continue;
    parts.push(`${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`);
  }
  return parts.length ? `?${parts.join('&')}` : '';
}

/** The 409 clash list — the server sends it under `details` (the global exception filter's only extras key). */
function clashListOf(body: unknown): { clashes?: CampaignClash[]; totalClashes?: number } {
  if (!body || typeof body !== 'object') return {};
  const b = body as { details?: { clashes?: unknown; totalClashes?: unknown } };
  const src = Array.isArray(b.details?.clashes) ? b.details : null;
  if (!src) return {};
  const clashes = src.clashes as CampaignClash[];
  return { clashes, totalClashes: typeof src.totalClashes === 'number' ? src.totalClashes : clashes.length };
}

/**
 * A JSON write that keeps the 409 clash list (the shared api-client drops every body field but `error`). Raw fetch,
 * same-origin — the proxy injects auth, exactly like the multipart helpers.
 */
async function writeJson<T>(method: 'POST' | 'PATCH' | 'PUT', url: string, body: unknown): Promise<CampaignWriteResult<T>> {
  let res: Response;
  try {
    res = await fetch(url, { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body ?? {}) });
  } catch {
    return { success: false, error: networkErrorMessage(MAYBE_SAVED_NOTE) };
  }
  const json = await readJsonSafe(res);
  if (!res.ok) {
    return { success: false, error: responseErrorMessage(res, json, MAYBE_SAVED_NOTE), status: res.status, ...clashListOf(json) };
  }
  if (!json) return { success: false, error: responseErrorMessage(res, json, MAYBE_SAVED_NOTE), status: res.status };
  return json as { success: true; data: T };
}

async function postFile<T>(url: string, file: File, note: string): Promise<CampaignWriteResult<T>> {
  const form = new FormData();
  form.append('file', file, file.name);
  let res: Response;
  try {
    res = await fetch(url, { method: 'POST', body: form });
  } catch {
    return { success: false, error: networkErrorMessage(note) };
  }
  const json = await readJsonSafe(res);
  if (!json) return { success: false, error: responseErrorMessage(res, json, note), status: res.status };
  if (!res.ok) return { success: false, error: serverErrorText(json) ?? res.statusText, status: res.status };
  return json as { success: true; data: T };
}

/* ─── The client ───────────────────────────────────────────────────────────── */

export const visibilityCampaignsApi = {
  list(q: { status?: CampaignStatus; q?: string; page?: number; limit?: number } = {}): Promise<ApiResponse<CampaignListResponse>> {
    return api.get<CampaignListResponse>(`${BASE}${qs(q)}`);
  },
  get(id: string) {
    return api.get<CampaignResponse>(`${BASE}/${encodeURIComponent(id)}`);
  },
  create(input: CampaignInput) {
    return writeJson<CampaignResponse>('POST', BASE, input);
  },
  /** Absent keys are unchanged. 409 = the edit would put outlets in two live campaigns (refused whole). */
  update(id: string, input: CampaignInput) {
    return writeJson<CampaignResponse>('PATCH', `${BASE}/${encodeURIComponent(id)}`, input);
  },
  endNow(id: string) {
    return writeJson<CampaignResponse>('POST', `${BASE}/${encodeURIComponent(id)}/end`, {});
  },
  archive(id: string) {
    return writeJson<CampaignResponse>('POST', `${BASE}/${encodeURIComponent(id)}/archive`, {});
  },
  unarchive(id: string) {
    return writeJson<CampaignResponse>('POST', `${BASE}/${encodeURIComponent(id)}/unarchive`, {});
  },
  uploadSampleImage(file: File) {
    return postFile<SampleImageUploadResponse>(`${BASE}/sample-images`, file, PHOTO_UPLOAD_RETRY_NOTE);
  },

  // Outlets
  previewOutletsFile(id: string, file: File) {
    return postFile<OutletPreviewResponse>(`${BASE}/${encodeURIComponent(id)}/outlets/preview`, file, NOTHING_SAVED_NOTE);
  },
  previewOutletsFilter(id: string, filter: OutletFilter) {
    return writeJson<OutletPreviewResponse>('POST', `${BASE}/${encodeURIComponent(id)}/outlets/preview`, filter);
  },
  confirmOutlets(id: string, previewId: string) {
    return writeJson<OutletConfirmResponse>('POST', `${BASE}/${encodeURIComponent(id)}/outlets/confirm`, { previewId });
  },
  listOutlets(id: string, q: { q?: string; includeRemoved?: boolean; page?: number; limit?: number } = {}) {
    return api.get<CampaignOutletListResponse>(
      `${BASE}/${encodeURIComponent(id)}/outlets${qs({ ...q, includeRemoved: q.includeRemoved ? 'true' : undefined })}`,
    );
  },
  /** `string[]` = those outlet ids; `{ matching, expectedTotal }` = every removable outlet matching the search. */
  removeOutlets(id: string, target: OutletRemoveTarget) {
    const body = Array.isArray(target) ? { outletIds: target } : { matching: target.matching, expectedTotal: target.expectedTotal };
    return writeJson<OutletRemoveResponse>('POST', `${BASE}/${encodeURIComponent(id)}/outlets/remove`, body);
  },
  /** What turning the switch on / off touches (numbers for the confirm). Works with the switch on or off. */
  switchSummary() {
    return api.get<CampaignSwitchSummary>(`${BASE}/switch-summary`);
  },
  /** Download the refused rows of a preview (`refusedDownloadUrl` from the server). */
  async downloadRefused(refusedDownloadUrl: string): Promise<{ success: true } | { success: false; error: string }> {
    const out = await downloadOrQueue(toBrowserPath(refusedDownloadUrl), { fallbackFileName: 'refused-outlets.xlsx' });
    if (out.kind === 'error') return { success: false, error: out.message };
    return { success: true };
  },

  history(id: string) {
    return api.get<CampaignHistoryResponse>(`${BASE}/${encodeURIComponent(id)}/history`);
  },

  // Per-campaign photo form (versioned: save draft → publish)
  getForm(id: string) {
    return api.get<CampaignFormResponse>(`${BASE}/${encodeURIComponent(id)}/form`);
  },
  saveFormDraft(id: string, formSchema: VisibilityFormSchema) {
    return writeJson<CampaignFormResponse>('PUT', `${BASE}/${encodeURIComponent(id)}/form/draft`, { formSchema });
  },
  publishForm(id: string) {
    return writeJson<CampaignFormResponse>('POST', `${BASE}/${encodeURIComponent(id)}/form/publish`, {});
  },
};
