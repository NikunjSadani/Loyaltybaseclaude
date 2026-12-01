/**
 * Scratch cards — redeem to an outlet (WP-W5): client types, fetch helpers and pure view helpers for
 *   GET  /api/scratch/redeem/campaigns                                 campaign picker + my held cards per club
 *   GET  /api/scratch/campaigns/:campaignId/outlets/lookup?code=       (W2 — see lib/scratch/outlets.ts)
 *   POST /api/scratch/campaigns/:campaignId/redeem/send-otp            {outletCode, mobile}
 *   POST /api/scratch/campaigns/:campaignId/redeem/verify-otp          {outletCode, mobile, otp} → {otpRef}
 *   POST /api/scratch/campaigns/:campaignId/redeem/quote               {outletCode, mobile, cumulativeCases}
 *   POST /api/scratch/campaigns/:campaignId/redeem                     {idempotencyKey, outletCode, outletName?, mobile, otpRef, cumulativeCases}
 *   GET  /api/scratch/campaigns/:campaignId/redemptions/mine           the rep's own redemptions (cursor)
 *   POST /api/scratch/redemptions/:redemptionId/resend                 {channels?} — new link, the old one stops
 * proxied to backend /v1/… (api/src/scratch/redeem). Never throws — every call returns a FundResult whose `message`
 * is the server's own wording. SALES never receive an amount or the outlet link (design §8.2).
 */
import { call, type FundResult } from '@/lib/fund';

export interface RedeemCampaignClub {
  id: string;
  name: string;
  minCases: string;
  capPerOutlet: number;
  held: number;
}

export interface RedeemCampaign {
  id: string;
  code: string;
  name: string;
  startsAt: string;
  endsAt: string;
  live: boolean;
  closedReason: string | null;
  outletIdHint: string | null;
  clubs: RedeemCampaignClub[];
}

export interface OtpSent {
  /** false on a test server (fixed test OTP): no SMS was sent — `testMode` + `message` say so. */
  sent: boolean;
  /** Test server (fixed test OTP, never prod): the SMS gateway was NOT called (audit 2026-11-30). */
  testMode?: boolean;
  /** The server's own wording for a test-server send, e.g. "Test server: no SMS was sent. Enter the fixed test OTP." */
  message?: string;
  /** In FULL — owner decision 2026-11-30 (walkthrough #2 F-e): staff see the outlet mobile unmasked. */
  mobile: string;
  expiresInSeconds: number;
  resendAfterSeconds: number;
}

export interface OtpVerified {
  verified: boolean;
  otpRef: string;
  /** In FULL — owner decision 2026-11-30 (walkthrough #2 F-e): staff see the outlet mobile unmasked. */
  mobile: string;
  validForSeconds: number;
}

export type QuoteRefusal =
  | 'CASES_DOWN'
  | 'BELOW_LOWEST_CLUB'
  | 'OTHER_CLUB'
  | 'NO_BAND'
  | 'OUTLET_CAP_REACHED'
  | 'MOBILE_CAP_REACHED'
  | 'NOTHING_NEW'
  | 'NOT_ENOUGH_CARDS';

export interface RedeemQuote {
  ok: boolean;
  code: QuoteRefusal | null;
  message: string | null;
  club: { id: string; name: string; capPerOutlet: number } | null;
  cardCount?: number;
  entitlement?: number;
  alreadyIssued?: number;
  mobileIssued?: number;
  limitedBy?: 'BAND' | 'OUTLET_CAP' | 'MOBILE_CAP';
  casesBefore?: string;
  casesAfter?: string;
  youHold?: number;
}

export type MessageStatus = 'QUEUED' | 'SENT' | 'FAILED' | 'NOT_CONFIGURED' | 'INVALID_RECIPIENT' | 'NEVER_SENT';
export type MessageChannel = 'WHATSAPP' | 'SMS';

export interface RedemptionDelivery {
  channel: MessageChannel;
  status: MessageStatus;
  error: string | null;
  at: string;
  neverSent: boolean;
}

export interface RedemptionView {
  id: string;
  ref: string;
  createdAt: string;
  outletCode: string;
  outletName: string | null;
  inList: boolean;
  /** In FULL — owner decision 2026-11-30 (walkthrough #2 F-e): staff see the outlet mobile unmasked. */
  mobile: string;
  club: { id: string; name: string };
  cardCount: number;
  casesBefore: string;
  casesAfter: string;
  outletProgress: 'LINK_SENT' | 'OPENED' | 'UPI_CAPTURED' | 'SCRATCHING' | 'SCRATCHED';
  linkIssuedAt: string;
  linkSendCount: number;
  delivery: RedemptionDelivery[];
}

export interface MessageOutcome {
  id: string | null;
  kind: string;
  channel: MessageChannel;
  status: MessageStatus;
  error: string | null;
}

export interface RedeemResult {
  replayed?: boolean;
  redemption: RedemptionView;
  messages: MessageOutcome[];
  allSent: boolean;
  anySent: boolean;
  failures: Array<{ channel: MessageChannel; status: MessageStatus; error: string | null }>;
}

export interface MyRedemptionsPage {
  items: RedemptionView[];
  nextCursor: string | null;
}

const enc = encodeURIComponent;
const post = <T>(url: string, body: unknown) =>
  call<T>(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

export const scratchRedeemApi = {
  campaigns: (): Promise<FundResult<{ campaigns: RedeemCampaign[] }>> => call(`/api/scratch/redeem/campaigns`),
  sendOtp: (campaignId: string, b: { outletCode: string; mobile: string }): Promise<FundResult<OtpSent>> =>
    post(`/api/scratch/campaigns/${enc(campaignId)}/redeem/send-otp`, b),
  verifyOtp: (campaignId: string, b: { outletCode: string; mobile: string; otp: string }): Promise<FundResult<OtpVerified>> =>
    post(`/api/scratch/campaigns/${enc(campaignId)}/redeem/verify-otp`, b),
  quote: (campaignId: string, b: { outletCode: string; mobile: string; cumulativeCases: string }): Promise<FundResult<RedeemQuote>> =>
    post(`/api/scratch/campaigns/${enc(campaignId)}/redeem/quote`, b),
  redeem: (
    campaignId: string,
    b: { idempotencyKey: string; outletCode: string; outletName?: string; mobile: string; otpRef: string; cumulativeCases: string },
  ): Promise<FundResult<RedeemResult>> => post(`/api/scratch/campaigns/${enc(campaignId)}/redeem`, b),
  mine: (campaignId: string, cursor?: string | null): Promise<FundResult<MyRedemptionsPage>> =>
    call(`/api/scratch/campaigns/${enc(campaignId)}/redemptions/mine${cursor ? `?cursor=${enc(cursor)}` : ''}`),
  resend: (redemptionId: string, channels?: MessageChannel[]): Promise<FundResult<Omit<RedeemResult, 'replayed'>>> =>
    post(`/api/scratch/redemptions/${enc(redemptionId)}/resend`, channels?.length ? { channels } : {}),
};

// ── pure helpers ──────────────────────────────────────────────────────────────────────────────────────────────────

/** Bare 10-digit Indian mobile (+91 / 0 / spaces tolerated) or null. Mirrors the server rule. */
export function normaliseMobile(raw: string): string | null {
  let d = (raw ?? '').replace(/[\s\-()]/g, '');
  d = d.replace(/^\+?91(?=\d{10}$)/, '').replace(/^0(?=\d{10}$)/, '');
  return /^[6-9]\d{9}$/.test(d) ? d : null;
}

/** null = OK; else the reason. Cases: up to 2 decimals, more than 0 (server re-checks). */
export function casesProblem(raw: string): string | null {
  const s = (raw ?? '').trim();
  if (!s) return 'Enter the cumulative cases sold so far.';
  if (!/^\d{1,8}(\.\d{1,2})?$/.test(s)) return 'Enter a number with up to 2 decimals, e.g. 14.5.';
  if (Number(s) <= 0) return 'Cumulative cases must be more than 0.';
  return null;
}

export const CHANNEL_LABEL: Record<MessageChannel, string> = { WHATSAPP: 'WhatsApp', SMS: 'SMS' };

export const STATUS_LABEL: Record<MessageStatus, string> = {
  QUEUED: 'Sending…',
  SENT: 'Sent',
  FAILED: 'Failed',
  NOT_CONFIGURED: 'Not set up',
  INVALID_RECIPIENT: 'Bad number',
  NEVER_SENT: 'Never sent',
};

/** A message status in plain words — an unknown code is spelled out, never shown raw. */
export function statusLabel(s: string): string {
  const known = (STATUS_LABEL as Record<string, string>)[s];
  if (known) return known;
  const words = s.replace(/[_-]+/g, ' ').trim().toLowerCase();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

export const PROGRESS_LABEL: Record<RedemptionView['outletProgress'], string> = {
  LINK_SENT: 'Link sent',
  OPENED: 'Opened',
  UPI_CAPTURED: 'UPI given',
  SCRATCHING: 'Scratching',
  SCRATCHED: 'Scratched',
};

/**
 * The result banner (design §6 rule 3): green ONLY when every channel really sent; amber when some sent; red when
 * none did. Every failure is named with its reason — nothing is summarised away.
 */
export function deliveryBanner(r: Pick<RedeemResult, 'messages' | 'allSent' | 'anySent'>): { tone: 'success' | 'warning' | 'error'; title: string; lines: string[] } {
  const lines = r.messages
    .filter((m) => m.status !== 'SENT')
    .map((m) => `${CHANNEL_LABEL[m.channel]}: ${statusLabel(m.status)}${m.error ? ` — ${m.error}` : ''}`);
  if (r.allSent) return { tone: 'success', title: 'The link was sent to the outlet on every channel.', lines: [] };
  if (r.anySent) return { tone: 'warning', title: 'The link reached the outlet on some channels only.', lines };
  return { tone: 'error', title: 'The cards are issued, but the link did NOT reach the outlet. Use “Send a new link”.', lines };
}

/** A redemption still needing attention: any channel not SENT while the outlet hasn't finished. */
export function needsResend(v: RedemptionView): boolean {
  return v.outletProgress !== 'SCRATCHED' && (v.delivery.length === 0 || v.delivery.some((d) => d.status !== 'SENT'));
}

export function newRequestKey(): string {
  const c = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto;
  if (c?.randomUUID) return c.randomUUID();
  return `k-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
}

const CAMPAIGN_KEY = 'scratch.redeem.campaign';

/** Remembered campaign choice — a per-viewer convenience only; every failure is ignored by design (never required). */
export function rememberedCampaign(): string | null {
  try {
    return globalThis.localStorage?.getItem(CAMPAIGN_KEY) ?? null;
  } catch {
    return null;
  }
}

export function rememberCampaign(id: string): void {
  try {
    globalThis.localStorage?.setItem(CAMPAIGN_KEY, id);
  } catch {
    /* storage blocked — the picker simply starts empty next time */
  }
}
