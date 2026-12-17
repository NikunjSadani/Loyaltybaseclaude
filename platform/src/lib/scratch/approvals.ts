/**
 * Scratch cards — head-office approvals (WP-B1): client types + fetch helpers for
 *   /api/scratch/campaigns/:campaignId/approvals[/export.xlsx|/import|/import/not-applied.xlsx|/import/confirm]
 *   /api/scratch/campaigns/:campaignId/approvals/imports/:importId/not-applied.xlsx
 *   /api/scratch/cards/:cardId/approve|reject   { redemptionId, remark? }
 * proxied to backend /v1/… (api/src/scratch/approvals). HO (CLIENT_ADMIN) + assumed Gifsy only. Never throws — every
 * call returns a FundResult.
 *
 * Bulk flow: download the Excel (Decision columns blank) → fill APPROVED / REJECTED → preview(file) → confirm(file,
 * preview.fileSha256, preview.previewId). Only card number + redemption ref + decision + decision remark are read;
 * every row that is not applied comes back counted, the first rows listed, and the FULL list as a server-built Excel.
 */
import { call, type FundResult } from '@/lib/fund';
import type { ScratchMeasure } from '@/lib/scratch/measure';

export type ApprovalStatus = 'PENDING' | 'APPROVED' | 'REJECTED';
export type ApprovalStatusFilter = ApprovalStatus | 'ALL';

/**
 * The outlet's "approved" WhatsApp with the §10A delivery report applied (server: approvals.rules approvedMessageView):
 * SENT = handed to the provider, waiting for the report; FAILED includes "Not delivered: …"; NEVER_SENT = the send
 * step started > 2 min ago and never finished; NO_REPORT = no report after 24 h.
 */
export interface ApprovalMessage {
  status:
    | 'QUEUED'
    | 'NEVER_SENT'
    | 'SENT'
    | 'SENT_UNTRACKED'
    | 'SENT_REPORT_GONE'
    | 'NO_REPORT'
    | 'DELIVERED'
    | 'READ'
    | 'FAILED'
    | 'NOT_CONFIGURED'
    | 'INVALID_RECIPIENT';
  error: string | null;
  createdAt: string;
  sentAt: string | null;
  /** true = the outlet did not / may not get it. */
  problem?: boolean;
  /** What can be done (e.g. "Gifsy can re-send it from Payments → Outlet messages."). */
  hint?: string | null;
}

export interface ApprovalRow {
  cardId: string;
  cardNumber: string;
  slot: number | null;
  cardCount: number;
  redemptionId: string;
  ref: string;
  redeemedAt: string;
  outletCode: string;
  outletName: string | null;
  inList: boolean;
  notInList: boolean;
  rep: { name: string; employeeCode: string; removed: boolean };
  club: { id: string; name: string };
  amountPaise: number | null;
  revealed: boolean;
  outletProgress: string;
  upiCaptured: boolean;
  approvalStatus: ApprovalStatus;
  approvalRemark: string | null;
  decidedAt: string | null;
  decidedBy: string | null;
  payoutStatus: string;
  approvedMessage: ApprovalMessage | null;
}

export interface ApprovalSummary {
  pending: { cards: number; amountPaise: number };
  approved: { cards: number; amountPaise: number };
  rejected: { cards: number; amountPaise: number };
  pendingNotInList: number;
}

export interface ApprovalPage {
  campaign: { id: string; code: string; name: string; measure?: ScratchMeasure };
  /** What the campaign measures outlets by (owner 2026-12-17) — absent = CASES. Use `measureOf`. */
  measure?: ScratchMeasure;
  /** null on a "Show more" page (the server does not recompute the tiles) — keep the first page's. */
  summary: ApprovalSummary | null;
  total: number;
  items: ApprovalRow[];
  nextCursor: string | null;
}

export interface ApprovalFilters {
  status?: ApprovalStatusFilter;
  inList?: '' | 'true' | 'false';
  clubId?: string;
  q?: string;
}

export interface MessageOutcome {
  id: string;
  kind: string;
  channel: string;
  status: string;
  error: string | null;
}

export interface DecisionResult {
  card: ApprovalRow;
  message: { state: 'WAITING' | 'NONE' | 'SENT' | 'FAILED' | 'QUEUED' | 'ALREADY_SENT'; text: string; outcomes: MessageOutcome[] };
}

export interface ApprovalSkippedRow {
  rowNumber: number;
  cardNumber: string;
  ref: string;
  decision: string;
  kind: 'REFUSED' | 'ALREADY_DONE';
  reason: string;
}

export interface ApprovalPreview {
  campaign: { id: string; code: string; name: string };
  /** The server-side preview record — required by confirm. */
  previewId: string;
  fileName: string;
  fileSha256: string;
  rowsInFile: number;
  blankRows: number;
  counts: { approve: number; reject: number; alreadyDone: number; refused: number; noDecision: number };
  totals: { approvePaise: number; rejectPaise: number };
  toApply: { rowNumber: number; cardNumber: string; ref: string; decision: 'APPROVED' | 'REJECTED'; remark: string | null; amountPaise: number }[];
  toApplyTruncated: boolean;
  /** The first rows only (the counts are complete; the full list is the not-applied Excel). */
  skipped: ApprovalSkippedRow[];
  skippedTotal: number;
  skippedTruncated: boolean;
  noDecision: { rowNumber: number; cardNumber: string }[];
  noDecisionTotal: number;
  noDecisionTruncated: boolean;
}

export interface ApprovalImportPart {
  part: number;
  redemptions: number;
  rows: number;
  applied: number;
  messagesQueued: number;
  ok: boolean;
  error: string | null;
}

export interface ApprovalConfirmResult {
  importId: string;
  rowsInFile: number;
  approved: number;
  rejected: number;
  approvedPaise: number;
  rejectedPaise: number;
  skipped: ApprovalSkippedRow[];
  skippedTotal: number;
  skippedTruncated: boolean;
  noDecision: { rowNumber: number; cardNumber: string }[];
  noDecisionTotal: number;
  noDecisionTruncated: boolean;
  /** The file is applied in parts; a failed part is listed (its rows are in "not applied"). */
  parts: ApprovalImportPart[];
  partsFailed: number;
  partsNote: string | null;
  messagesQueued: number;
  messageNote: string;
}

const enc = encodeURIComponent;
const base = (campaignId: string) => `/api/scratch/campaigns/${enc(campaignId)}/approvals`;
const post = <T,>(url: string, body: unknown) =>
  call<T>(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

export function approvalsQuery(f: ApprovalFilters, extra: { cursor?: string | null; limit?: number } = {}): string {
  const p = new URLSearchParams();
  if (f.status) p.set('status', f.status);
  if (f.inList) p.set('inList', f.inList);
  if (f.clubId) p.set('clubId', f.clubId);
  if (f.q?.trim()) p.set('q', f.q.trim());
  if (extra.cursor) p.set('cursor', extra.cursor);
  if (extra.limit) p.set('limit', String(extra.limit));
  const s = p.toString();
  return s ? `?${s}` : '';
}

async function failureText(res: Response): Promise<string> {
  try {
    const b = (await res.json()) as { error?: unknown; message?: unknown } | null;
    const raw = b?.error ?? b?.message;
    if (typeof raw === 'string' && raw.trim()) return raw;
    if (raw && typeof raw === 'object' && typeof (raw as { message?: unknown }).message === 'string') return (raw as { message: string }).message;
  } catch {
    /* not JSON */
  }
  if (res.status === 403) return "You don't have permission to download this.";
  return `The download failed (error ${res.status}). Please try again.`;
}

/** A server-built file as a Blob + its name, or the server's reason (never an error page saved as a file). */
async function blobOf(url: string, init: RequestInit | undefined, fallback: string): Promise<FundResult<{ blob: Blob; fileName: string }>> {
  let res: Response;
  try {
    res = await (init ? fetch(url, init) : fetch(url));
  } catch {
    return { ok: false, message: "Couldn't reach the server. Check your connection and try again." };
  }
  const type = res.headers?.get?.('content-type') ?? '';
  if (!res.ok || type.includes('application/json')) return { ok: false, status: res.status, message: await failureText(res) };
  const cd = res.headers?.get?.('content-disposition') ?? '';
  const m = /filename="?([^";]+)"?/i.exec(cd);
  return { ok: true, data: { blob: await res.blob(), fileName: m?.[1] ?? fallback } };
}

export const scratchApprovalsApi = {
  list: (campaignId: string, f: ApprovalFilters, cursor?: string | null, signal?: AbortSignal): Promise<FundResult<ApprovalPage>> => {
    const url = `${base(campaignId)}${approvalsQuery(f, { cursor, limit: 50 })}`;
    return signal ? call<ApprovalPage>(url, { signal }) : call<ApprovalPage>(url);
  },

  /**
   * `redemptionId` = the redemption the row on screen shows (required by the server): a card that was re-issued after a
   * Gifsy delete belongs to a NEW redemption, so a decision taken on the stale row is refused (409) instead of landing on
   * the new one.
   */
  approve: (cardId: string, redemptionId: string, remark: string): Promise<FundResult<DecisionResult>> =>
    post<DecisionResult>(`/api/scratch/cards/${enc(cardId)}/approve`, remark.trim() ? { redemptionId, remark: remark.trim() } : { redemptionId }),

  reject: (cardId: string, redemptionId: string, remark: string): Promise<FundResult<DecisionResult>> =>
    post<DecisionResult>(`/api/scratch/cards/${enc(cardId)}/reject`, { redemptionId, remark: remark.trim() }),

  /** The Excel file as a Blob + its file name (from Content-Disposition), or the server's reason. */
  exportXlsx: (campaignId: string, f: ApprovalFilters): Promise<FundResult<{ blob: Blob; fileName: string }>> =>
    blobOf(`${base(campaignId)}/export.xlsx${approvalsQuery({ ...f, status: f.status ?? 'ALL' })}`, undefined, 'scratch-approvals.xlsx'),

  preview: (campaignId: string, file: File): Promise<FundResult<ApprovalPreview>> => {
    const form = new FormData();
    form.append('file', file);
    return call<ApprovalPreview>(`${base(campaignId)}/import`, { method: 'POST', body: form });
  },

  confirm: (campaignId: string, file: File, fileSha256: string, previewId: string): Promise<FundResult<ApprovalConfirmResult>> => {
    const form = new FormData();
    form.append('file', file);
    form.append('fileSha256', fileSha256);
    form.append('previewId', previewId);
    return call<ApprovalConfirmResult>(`${base(campaignId)}/import/confirm`, { method: 'POST', body: form });
  },

  /** Preview step: EVERY row of this file that would not be applied, as an Excel built on the server. */
  previewNotAppliedXlsx: (campaignId: string, file: File): Promise<FundResult<{ blob: Blob; fileName: string }>> => {
    const form = new FormData();
    form.append('file', file);
    return blobOf(`${base(campaignId)}/import/not-applied.xlsx`, { method: 'POST', body: form }, 'scratch-approvals-not-applied.xlsx');
  },

  /** After an import: EVERY row it did not apply (from the stored import record). */
  importNotAppliedXlsx: (campaignId: string, importId: string): Promise<FundResult<{ blob: Blob; fileName: string }>> =>
    blobOf(`${base(campaignId)}/imports/${enc(importId)}/not-applied.xlsx`, undefined, 'scratch-approvals-not-applied.xlsx'),
};

// ── pure helpers ──────────────────────────────────────────────────────────────────────────────────────────────────

export const APPROVAL_STATUS_TEXT: Record<ApprovalStatus, string> = { PENDING: 'Awaiting approval', APPROVED: 'Approved', REJECTED: 'Rejected' };

/** The outlet's "approved" WhatsApp in plain words (delivery report applied), or null when none is due yet. A problem
 * (failed / not delivered / never sent / no report) is red and carries what can be done. */
export function approvedMessageLabel(m: ApprovalMessage | null): { text: string; tone: 'ok' | 'bad' | 'wait'; hint: string | null } | null {
  if (!m) return null;
  const bad = (text: string) => ({ text, tone: 'bad' as const, hint: m.hint ?? null });
  switch (m.status) {
    case 'DELIVERED':
      return { text: 'Approved message delivered', tone: 'ok', hint: null };
    case 'READ':
      return { text: 'Approved message read', tone: 'ok', hint: null };
    case 'SENT':
      return { text: 'Approved message sent — waiting for the delivery report', tone: 'wait', hint: null };
    case 'SENT_UNTRACKED':
      return { text: 'Approved message sent — delivery not tracked', tone: 'ok', hint: null };
    case 'SENT_REPORT_GONE':
      return { text: 'Approved message sent — delivery report no longer available', tone: 'ok', hint: null };
    case 'QUEUED':
      return { text: 'Approved message queued — goes out within a minute', tone: 'wait', hint: null };
    case 'NEVER_SENT':
      return bad(`Approved message never sent${m.error ? ` — ${m.error}` : ''}`);
    case 'NO_REPORT':
      return bad(`Approved message: no delivery report after 24 h${m.error ? ` — ${m.error}` : ''}`);
    case 'NOT_CONFIGURED':
      return bad(`Approved message NOT sent — ${m.error ?? 'not set up'}`);
    case 'INVALID_RECIPIENT':
      return bad(`Approved message NOT sent — ${m.error ?? 'bad mobile number'}`);
    default:
      return bad(`Approved message failed — ${m.error ?? 'unknown reason'}`);
  }
}

/** The "no decision" line — neutral (those cards are simply left as they are), never part of the red "not applied". */
export function noDecisionText(n: number): string {
  return `${n.toLocaleString('en-IN')} row${n === 1 ? '' : 's'} had no decision (left unchanged).`;
}

/** 409 on a single decision: the card was given out again after a Gifsy delete — the row is stale. Pure. */
export function isReissuedCard(r: { status?: number; message: string }): boolean {
  return r.status === 409 && r.message.trim().startsWith('This card was re-issued after a delete');
}
