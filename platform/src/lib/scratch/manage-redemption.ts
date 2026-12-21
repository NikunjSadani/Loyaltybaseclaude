/**
 * Gifsy admin fixes an UNPAID scratch-card redemption (owner-approved 2026-12-15): edit (outlet mobile / outlet) or
 * delete it (cards go back to the rep, the outlet's link stops working). Client types + fetch helpers for:
 *   GET  /api/scratch/campaigns/:campaignId/redemptions/:redemptionId/manage
 *   POST /api/scratch/campaigns/:campaignId/redemptions/:redemptionId/delete   { reason, requestId }
 *   POST /api/scratch/campaigns/:campaignId/redemptions/:redemptionId/edit     { reason, requestId, mobile?, outletId?, outletCode?, newOutletName?, newOutletBeat? }
 * proxied to backend /v1/…. The server owns every rule (GIFSY_ADMIN only, locked once a card is in a payment file,
 * idempotent on `requestId`) — this file never decides them. Never throws: every call returns a FundResult.
 */
import { call, type FundResult } from '@/lib/fund';
import type { ScratchMeasure } from '@/lib/scratch/measure';

export const MANAGE_REASON_MIN = 5;
export const MANAGE_REASON_MAX = 500;

export interface ManageRedemption {
  /** What the campaign measures outlets by (owner 2026-12-17) — absent = CASES. Use `measureOf`. */
  measure?: ScratchMeasure;
  redemption: {
    id: string;
    ref: string;
    createdAt: string;
    outlet: { id: string; outletCode: string; name: string | null; beatName: string | null; noIdYet: boolean; display: string };
    mobile: string;
    cardCount: number;
    club: { id: string; name: string };
    outletProgress: string;
    rep: { salesUserId: string; name: string; employeeCode: string | null };
    deleted: null | { at: string; by: string | null; reason: string };
  };
  locked: boolean;
  lockedMessage: string | null;
  paymentFiles: Array<{ code: string; createdAt: string }>;
  outletMapping: boolean;
  upiCorrection: { outletId: string; outletCode: string; upiId: string | null };
  /** Shown when the mobile is changed: the UPI entered through the old link will be cleared (owner 2026-12-15). */
  mobileEditUpiNotice?: string | null;
  /** What the redemption has done so far — the server builds `deletePreview.lines` from it. Absent from an older server. */
  impact?: {
    scratched: { cards: number; amountPaise: number };
    approved: { cards: number; amountPaise: number };
    rejected: { cards: number };
    bindingCleared: boolean;
    upiCleared: boolean;
  };
  /** `lines` = the EXACT confirm lines, built by the server (shown as a list); `text` is the fallback when absent. */
  deletePreview: { cardCount: number; repName: string; text: string; lines?: string[] };
}

export interface DeleteRedemptionResult {
  replayed: boolean;
  ref: string;
  cardsReturned: number;
  returnedTo: string;
  messagesCancelled: number;
  message: string;
}

export interface EditRedemptionBody {
  reason: string;
  requestId: string;
  mobile?: string;
  outletId?: string;
  outletCode?: string;
  newOutletName?: string;
  newOutletBeat?: string;
}

export interface EditRedemptionResult {
  replayed: boolean;
  ref: string;
  changed: { mobile?: { from: string; to: string }; outlet?: { from: string; to: string } };
  link: null | { channels: Array<'WHATSAPP' | 'SMS'>; allSent: boolean; failures: Array<{ channel: string; status: string; error: string | null }> };
  /** Set when no new link went out after a mobile change (then `link` is null); `message` already says why. */
  linkNotSent?: null | 'CAMPAIGN_CLOSED' | 'ALL_SCRATCHED';
  /** The new link was queued but its outcome is not known yet (replay during the send) — shown amber, never green. */
  linkPending?: boolean;
  /** Built by the server AFTER the link send — it never claims a send that failed. */
  message: string;
}

/** The redemption was deleted meanwhile (409): the row on screen is stale — the list must be refreshed. Pure. */
export function isAlreadyDeleted(r: { status?: number; message: string }): boolean {
  return r.status === 409 && r.message.trim().startsWith('This redemption was already deleted');
}

export const MOBILE_FIELD_ERROR = "Enter the outlet's 10-digit mobile number.";

/**
 * The outlet-mobile field as typed / pasted (pure). Non-digits are dropped. Up to 10 digits are kept as they are; more
 * than 10 → a "+91" (12 digits starting 91) or a leading "0" (11 digits) is stripped; anything else is kept IN FULL with
 * an error — never silently cut to 10 digits (a cut number would be a different, wrong outlet mobile).
 */
export function normalizeMobileInput(raw: string): { value: string; error: string | null } {
  const d = raw.replace(/\D/g, '');
  if (d.length <= 10) return { value: d, error: null };
  if (d.length === 12 && d.startsWith('91')) return { value: d.slice(2), error: null };
  if (d.length === 11 && d.startsWith('0')) return { value: d.slice(1), error: null };
  return { value: d, error: MOBILE_FIELD_ERROR };
}

/** The fields the server may point a refusal at (`details.field`). */
export type ManageField = 'mobile' | 'outlet' | 'newOutletName' | 'newOutletBeat' | 'reason';
const FIELDS: ManageField[] = ['mobile', 'outlet', 'newOutletName', 'newOutletBeat', 'reason'];

/** The field a refusal names (details.field), or null ⇒ show it at the top of the dialog. Pure. */
export function refusalField(details: Record<string, unknown> | undefined): ManageField | null {
  const f = details?.field;
  return typeof f === 'string' && (FIELDS as string[]).includes(f) ? (f as ManageField) : null;
}

/** Reason rule (5–500 characters, trimmed) — null when fine, else the plain-words problem. Pure. */
export function reasonProblem(reason: string): string | null {
  const n = reason.trim().length;
  if (n < MANAGE_REASON_MIN) return `Write the reason — at least ${MANAGE_REASON_MIN} characters.`;
  if (n > MANAGE_REASON_MAX) return `The reason can be at most ${MANAGE_REASON_MAX} characters.`;
  return null;
}

const enc = encodeURIComponent;
const R = (campaignId: string, redemptionId: string) => `/api/scratch/campaigns/${enc(campaignId)}/redemptions/${enc(redemptionId)}`;
const post = <T,>(url: string, body: unknown) => call<T>(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

export const manageRedemptionApi = {
  get: (campaignId: string, redemptionId: string): Promise<FundResult<ManageRedemption>> => call<ManageRedemption>(`${R(campaignId, redemptionId)}/manage`),
  remove: (campaignId: string, redemptionId: string, body: { reason: string; requestId: string }): Promise<FundResult<DeleteRedemptionResult>> =>
    post<DeleteRedemptionResult>(`${R(campaignId, redemptionId)}/delete`, body),
  edit: (campaignId: string, redemptionId: string, body: EditRedemptionBody): Promise<FundResult<EditRedemptionResult>> =>
    post<EditRedemptionResult>(`${R(campaignId, redemptionId)}/edit`, body),
};

/** A fresh idempotency key for one opened dialog (reused by its retries). */
export function newRequestId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  // Old browsers without randomUUID: still unique enough per dialog (the server only needs it stable across retries).
  return `req-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}-${Math.random().toString(36).slice(2)}`;
}
