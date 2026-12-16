/**
 * Scratch cards — redeem to an outlet (WP-W5): client types, fetch helpers and pure view helpers for
 *   GET  /api/scratch/redeem/campaigns                                 campaign picker + my held cards per club
 *   GET  /api/scratch/campaigns/:campaignId/outlets/lookup?code=       (W2 — see lib/scratch/outlets.ts)
 *   POST /api/scratch/campaigns/:campaignId/redeem/send-otp            {outletCode, mobile}
 *   POST /api/scratch/campaigns/:campaignId/redeem/verify-otp          {outletCode, mobile, otp} → {otpRef}
 *   POST /api/scratch/campaigns/:campaignId/redeem/quote               {outletCode, mobile, cumulativeCases}
 *   POST /api/scratch/campaigns/:campaignId/redeem                     {idempotencyKey, <target>, outletName?, mobile, otp | otpRef, cumulativeCases}
 * Every 400/409/422 from send-otp / quote / redeem carries `details.field` (see `errorField`).
 *   GET  /api/scratch/campaigns/:campaignId/redemptions/mine           the rep's own redemptions (cursor)
 *   POST /api/scratch/redemptions/:redemptionId/resend                 {channels?} — new link, the old one stops
 * proxied to backend /v1/… (api/src/scratch/redeem). Never throws — every call returns a FundResult whose `message`
 * is the server's own wording. SALES never receive an amount or the outlet link (design §8.2).
 */
import { call, type FundResult } from '@/lib/fund';
import { recallCampaign, rememberPortalCampaign } from '@/lib/scratch/me';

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
  /** Empty when the tier is hidden from this rep (`tierHidden`) — use `cardsInHand`. */
  clubs: RedeemCampaignClub[];
  /** Every card the rep holds in this campaign, all clubs together. */
  cardsInHand?: number;
  /** "Hide the tier from reps and outlets" (owner 2026-12-07): no club name / per-club figure for this rep. */
  tierHidden?: boolean;
  /** "Outlet beats + ISR mapping" ON (owner 2026-12-07): pick the outlet from the search list; new outlets have no ID. */
  outletMapping?: boolean;
  /** "Outlet name is free text" ON (owner 2026-12-16, Pladis): any characters, up to 100 (present only when ON). */
  freeOutletName?: boolean;
}

/**
 * Which outlet a redeem step is about: the typed ID (always), or — mapping switch ON — the picked outlet's internal id,
 * or a NEW outlet's name + beat (no ID yet). Exactly one of the three.
 */
export type RedeemOutletTarget = { outletCode: string } | { outletId: string } | { newOutletName: string; newOutletBeat: string };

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
  | 'NOT_ENOUGH_CARDS'
  // Tier hidden from the rep (owner 2026-12-07): codes that would name a club are replaced by these neutral ones.
  | 'TOO_FEW_CASES'
  | 'WRONG_CARDS';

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
  /**
   * Tier hidden from the rep: no club, cap, per-club entitlement / holding or per-mobile count is sent — only the cards
   * for this outlet now (`cardCount`) and the rep's TOTAL cards in hand (all clubs together).
   */
  cardsInHand?: number;
}

/**
 * The EFFECTIVE delivery status from the server (api/src/scratch/redeem/scratch-delivery-status.ts, design §10A):
 * SENT = MSG91 accepted it, waiting for the delivery report · NO_REPORT = still no report after 24 h (a problem) ·
 * SENT_UNTRACKED = accepted, delivery reports were off · SENT_REPORT_GONE = accepted, its report has since been
 * removed · DELIVERED / READ / FAILED (incl. "accepted but not delivered") come from the delivery receipt.
 */
export type MessageStatus =
  | 'QUEUED'
  | 'SENT'
  | 'NO_REPORT'
  | 'SENT_UNTRACKED'
  | 'SENT_REPORT_GONE'
  | 'DELIVERED'
  | 'READ'
  | 'FAILED'
  | 'NOT_CONFIGURED'
  | 'INVALID_RECIPIENT'
  | 'NEVER_SENT';
export type MessageChannel = 'WHATSAPP' | 'SMS';

export interface RedemptionDelivery {
  channel: MessageChannel;
  status: MessageStatus;
  error: string | null;
  at: string;
  neverSent: boolean;
  /** true = MSG91 accepted it but reported it NOT delivered. */
  deliveryFailed?: boolean;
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
  /** null when the tier is hidden from this rep (owner 2026-12-07). */
  club: { id: string; name: string } | null;
  cardCount: number;
  casesBefore: string;
  casesAfter: string;
  outletProgress: 'LINK_SENT' | 'OPENED' | 'UPI_CAPTURED' | 'SCRATCHING' | 'SCRATCHED';
  linkIssuedAt: string;
  linkSendCount: number;
  /**
   * null for SALES — owner 2026-12-07: "we dont need to show whatsapp and sms delivery status to the sales team"; the
   * server never sends it to them. HO / Gifsy get the per-channel delivery (resend reply only).
   */
  delivery: RedemptionDelivery[] | null;
}

export interface MessageOutcome {
  id: string | null;
  kind: string;
  channel: MessageChannel;
  status: MessageStatus;
  error: string | null;
}

/** A per-channel send outcome (HO / Gifsy resend reply only — never to SALES). */
export interface DeliveryOutcome {
  messages: MessageOutcome[];
  allSent: boolean;
  anySent: boolean;
  failures: Array<{ channel: MessageChannel; status: MessageStatus; error: string | null }>;
}

/** Submit reply — redeem is SALES-only, so it carries NO delivery outcome (owner 2026-12-07): only the channels used. */
export interface RedeemResult {
  replayed?: boolean;
  redemption: RedemptionView;
  channels: MessageChannel[];
  deliveryHidden: true;
}

/** Resend reply: SALES get only the channel(s) the new link went to; HO / Gifsy also get the per-channel outcome. */
export type ResendReply =
  | { redemption: RedemptionView; channels: MessageChannel[]; deliveryHidden: true }
  | ({ redemption: RedemptionView; channels: MessageChannel[]; deliveryHidden: false } & DeliveryOutcome);

/** "WhatsApp and SMS" / "SMS" — the channels a link went to, in plain words. */
export function channelsText(channels: readonly MessageChannel[]): string {
  const names = (['WHATSAPP', 'SMS'] as const).filter((c) => channels.includes(c)).map((c) => (c === 'WHATSAPP' ? 'WhatsApp' : 'SMS'));
  return names.length ? names.join(' and ') : 'no channel';
}

export interface MyRedemptionsPage {
  items: RedemptionView[];
  nextCursor: string | null;
}

/** Submit body: the outlet target + the redemption, proven by EITHER the OTP itself (`otp`) or a verify-otp `otpRef`. */
export type RedeemBody = RedeemOutletTarget & {
  idempotencyKey: string;
  outletName?: string;
  mobile: string;
  cumulativeCases: string;
} & ({ otp: string; otpRef?: never } | { otpRef: string; otp?: never });

/**
 * Which box a server refusal belongs to (`details.field` on every 400/409/422 from send-otp, quote and redeem —
 * one-screen contract 2026-12-09). `campaign` / null = not one box (shown above Submit).
 */
export type RedeemField = 'outlet' | 'newOutletName' | 'newOutletBeat' | 'mobile' | 'otp' | 'cases' | 'campaign';
const REDEEM_FIELDS: readonly RedeemField[] = ['outlet', 'newOutletName', 'newOutletBeat', 'mobile', 'otp', 'cases', 'campaign'];

/** `details.field` of a failed call when it names a known box; `undefined` = not sent (older server); null = general. */
export function errorField(r: { details?: Record<string, unknown> }): RedeemField | null | undefined {
  const f = r.details?.field;
  if (f === undefined) return undefined;
  return typeof f === 'string' && (REDEEM_FIELDS as readonly string[]).includes(f) ? (f as RedeemField) : null;
}

const enc = encodeURIComponent;
const post = <T>(url: string, body: unknown) =>
  call<T>(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

export const scratchRedeemApi = {
  campaigns: (): Promise<FundResult<{ campaigns: RedeemCampaign[] }>> => call(`/api/scratch/redeem/campaigns`),
  sendOtp: (campaignId: string, b: RedeemOutletTarget & { mobile: string }): Promise<FundResult<OtpSent>> =>
    post(`/api/scratch/campaigns/${enc(campaignId)}/redeem/send-otp`, b),
  verifyOtp: (campaignId: string, b: RedeemOutletTarget & { mobile: string; otp: string }): Promise<FundResult<OtpVerified>> =>
    post(`/api/scratch/campaigns/${enc(campaignId)}/redeem/verify-otp`, b),
  quote: (campaignId: string, b: RedeemOutletTarget & { mobile: string; cumulativeCases: string }): Promise<FundResult<RedeemQuote>> =>
    post(`/api/scratch/campaigns/${enc(campaignId)}/redeem/quote`, b),
  /**
   * Exactly ONE of `otp` (one-screen Redeem, owner 2026-12-09: the server verifies the OTP and redeems in one go) or
   * `otpRef` (the older verify-otp path, kept for other callers).
   */
  redeem: (campaignId: string, b: RedeemBody): Promise<FundResult<RedeemResult>> =>
    post(`/api/scratch/campaigns/${enc(campaignId)}/redeem`, b),
  mine: (campaignId: string, cursor?: string | null): Promise<FundResult<MyRedemptionsPage>> =>
    call(`/api/scratch/campaigns/${enc(campaignId)}/redemptions/mine${cursor ? `?cursor=${enc(cursor)}` : ''}`),
  resend: (redemptionId: string, channels?: MessageChannel[]): Promise<FundResult<ResendReply>> =>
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

/** Plain words — "Sent" never implies delivered: only a delivery report says Delivered / Read. */
export const STATUS_LABEL: Record<MessageStatus, string> = {
  QUEUED: 'Sending…',
  SENT: 'Sent — waiting for delivery report',
  NO_REPORT: 'No delivery report after 24 h',
  SENT_UNTRACKED: 'Sent — delivery not tracked',
  SENT_REPORT_GONE: 'Sent — delivery report no longer available',
  DELIVERED: 'Delivered',
  READ: 'Read',
  FAILED: 'Failed',
  NOT_CONFIGURED: 'Not set up',
  INVALID_RECIPIENT: 'Bad number',
  NEVER_SENT: 'Never sent',
};

/**
 * Statuses where MSG91 took the message and nothing says it went wrong. NO_REPORT is deliberately NOT here: 24 h with
 * no delivery report is a problem (Needs attention / Resend), even though the send itself was accepted.
 */
export const ACCEPTED_STATUSES: readonly string[] = ['SENT', 'SENT_UNTRACKED', 'SENT_REPORT_GONE', 'DELIVERED', 'READ'];

/** Accepted, but no delivery report can ever confirm it here (tracking was off, or the report was removed). */
const NO_REPORT_POSSIBLE = ['SENT_UNTRACKED', 'SENT_REPORT_GONE'];

/** Every message went out with delivery tracking off — never promise "the delivery report will arrive" then. */
export function untrackedOnly(statuses: string[]): boolean {
  return statuses.length > 0 && statuses.every((s) => NO_REPORT_POSSIBLE.includes(s));
}

export const UNTRACKED_NOTE = "Delivery reports are not switched on, so delivery can't be confirmed here.";

/** A message status in plain words — an unknown code is spelled out, never shown raw. */
export function statusLabel(s: string): string {
  const known = (STATUS_LABEL as Record<string, string>)[s];
  if (known) return known;
  const words = s.replace(/[_-]+/g, ' ').trim().toLowerCase();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

/** Status + reason in one line: "Delivered", "Failed — Not delivered: Number blocked", "Sent — waiting for delivery report". */
export function deliveryText(d: { status: string; error?: string | null }): string {
  const label = statusLabel(d.status);
  return d.error && ['FAILED', 'NOT_CONFIGURED', 'INVALID_RECIPIENT', 'NO_REPORT'].includes(d.status) ? `${label} — ${d.error}` : label;
}

/** Badge colour: green only when delivery is CONFIRMED; blue while waiting; amber while sending; red on any problem. */
export function deliveryTone(status: string | undefined): 'success' | 'info' | 'warning' | 'danger' | 'default' {
  if (!status) return 'default';
  if (status === 'DELIVERED' || status === 'READ') return 'success';
  if (status === 'SENT' || status === 'SENT_UNTRACKED' || status === 'SENT_REPORT_GONE') return 'info';
  if (status === 'QUEUED') return 'warning';
  return 'danger';
}

export const PROGRESS_LABEL: Record<RedemptionView['outletProgress'], string> = {
  LINK_SENT: 'Link sent',
  OPENED: 'Opened',
  UPI_CAPTURED: 'UPI given',
  SCRATCHING: 'Scratching',
  SCRATCHED: 'Scratched',
};

/**
 * The result banner (design §6 rule 3): green ONLY when MSG91 accepted every channel; amber when some; red when none.
 * "Accepted" is not "delivered" — the title says so, and each channel's line gives its real delivery status. Every
 * failure is named with its reason — nothing is summarised away.
 */
export function deliveryBanner(r: Pick<DeliveryOutcome, 'messages' | 'allSent' | 'anySent'>): { tone: 'success' | 'warning' | 'error'; title: string; lines: string[] } {
  const lines = r.messages.map((m) => `${CHANNEL_LABEL[m.channel]}: ${deliveryText(m)}`);
  const failed = r.messages.filter((m) => !ACCEPTED_STATUSES.includes(m.status)).map((m) => `${CHANNEL_LABEL[m.channel]}: ${deliveryText(m)}`);
  if (r.allSent) {
    const allDelivered = r.messages.length > 0 && r.messages.every((m) => m.status === 'DELIVERED' || m.status === 'READ');
    return {
      tone: 'success',
      title: allDelivered
        ? 'The link was delivered to the outlet on every channel.'
        : untrackedOnly(r.messages.map((m) => m.status))
          ? `The link was sent on every channel. ${UNTRACKED_NOTE}`
          : 'The link was sent on every channel. Delivery is confirmed only when the delivery report arrives — check “My redemptions”.',
      lines,
    };
  }
  if (r.anySent) return { tone: 'warning', title: 'The link went out on some channels only.', lines: failed };
  return { tone: 'error', title: 'The cards are issued, but the link did NOT reach the outlet. Use “Send a new link”.', lines: failed };
}

/** A redemption still needing attention: any channel failed / not sent / not delivered while the outlet hasn't finished. */
export function needsResend(v: RedemptionView): boolean {
  if (!v.delivery) return false; // SALES: no delivery status (owner 2026-12-07) — nothing to judge it by
  return v.outletProgress !== 'SCRATCHED' && (v.delivery.length === 0 || v.delivery.some((d) => !ACCEPTED_STATUSES.includes(d.status)));
}

export function newRequestKey(): string {
  const c = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto;
  if (c?.randomUUID) return c.randomUUID();
  return `k-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
}

/**
 * One row of "My redemptions" in ONE plain status (old-vs-new §3 R9, owner 2026-12-07) — derived only from the data
 * the row already has (per-channel delivery + the outlet's progress). Honest by construction:
 *  - "Reached the outlet" ONLY on a confirmed delivery (a DELIVERED / READ report on some channel) or when the outlet
 *    has since opened the link (that proves it arrived). "Sent" is never "reached".
 *  - tracking off (SENT_UNTRACKED / SENT_REPORT_GONE) → "Sent — delivery can't be confirmed", with UNTRACKED_NOTE when
 *    every channel went out untracked.
 *  - no message at all, every channel failed / never sent, or no report after 24 h → red, "send a new link".
 * The per-channel detail is still shown under it by the page — a failed channel is never hidden by this summary.
 */
export interface RowStatus {
  tone: 'success' | 'info' | 'warning' | 'danger';
  label: string;
  /** Extra plain-words note (e.g. UNTRACKED_NOTE) or null. */
  note: string | null;
}

const CONFIRMED = ['DELIVERED', 'READ'];

export function rowStatus(
  v: Pick<RedemptionView, 'delivery' | 'outletProgress'>,
  opts: { closed?: boolean } = {},
): RowStatus {
  // SALES (delivery null, owner 2026-12-07): the outlet's progress only — never a WhatsApp / SMS word.
  if (!v.delivery) return { tone: v.outletProgress === 'SCRATCHED' ? 'success' : 'info', label: PROGRESS_LABEL[v.outletProgress] ?? v.outletProgress, note: null };
  const st = rowStatusRaw(v);
  // A closed campaign can't send links any more — never tell the rep to "send a new link" then.
  const label = opts.closed ? st.label.replace(/ — send a new link$/, '') : st.label;
  // A green / blue status with a channel that failed (e.g. WhatsApp delivered, SMS failed) says so — the status must
  // never contradict the per-channel detail or the "Send a new link" button.
  let note = st.note;
  if (v.outletProgress === 'LINK_SENT' && (st.tone === 'success' || st.tone === 'info')) {
    const failed = (v.delivery ?? []).filter((d) => deliveryTone(d.status) === 'danger').map((d) => `${CHANNEL_LABEL[d.channel]} failed`);
    if (failed.length) note = [failed.join(', '), note].filter(Boolean).join(' · ');
  }
  return { ...st, label, note };
}

function rowStatusRaw(v: Pick<RedemptionView, 'delivery' | 'outletProgress'>): RowStatus {
  const statuses = (v.delivery ?? []).map((d) => d.status as string);
  if (v.outletProgress !== 'LINK_SENT') return { tone: 'success', label: 'Reached the outlet', note: `The outlet has ${v.outletProgress === 'SCRATCHED' ? 'scratched the cards' : 'opened the link'}.` };
  if (statuses.length === 0) return { tone: 'danger', label: 'No message recorded — send a new link', note: null };
  if (statuses.some((s) => CONFIRMED.includes(s))) return { tone: 'success', label: 'Reached the outlet', note: null };
  if (statuses.includes('QUEUED')) return { tone: 'warning', label: 'Sending…', note: null };
  if (statuses.includes('SENT')) return { tone: 'info', label: 'Waiting for delivery report', note: null };
  if (statuses.some((s) => NO_REPORT_POSSIBLE.includes(s))) {
    return { tone: 'info', label: "Sent — delivery can't be confirmed", note: untrackedOnly(statuses) ? UNTRACKED_NOTE : null };
  }
  if (statuses.includes('NO_REPORT')) return { tone: 'danger', label: 'No delivery report — send a new link', note: null };
  return { tone: 'danger', label: 'Not delivered — send a new link', note: null };
}

/** Plain words for "too many checks" (HTTP 429 on look-up / card check — the rate limits are per rep). */
export function tooManyChecks(button: 'Look up' | 'Check cards'): string {
  return `Too many checks — wait a minute, then press ${button}.`;
}

/** The old, Redeem-only key (before 2026-12-07). Read once and migrated to the portal-wide key, then removed. */
export const LEGACY_REDEEM_CAMPAIGN_KEY = 'scratch.redeem.campaign';

/**
 * Remembered campaign choice — the SAME portal-wide memory every scratch page uses (lib/scratch/me.ts), so a campaign
 * picked anywhere is the one Redeem shows. One-time fallback: if only the old Redeem key exists, it is used and moved
 * to the portal key. A per-viewer convenience only; every storage failure is ignored by design (never required).
 */
export function rememberedCampaign(): string | null {
  const portal = recallCampaign();
  let legacy: string | null = null;
  try {
    legacy = globalThis.localStorage?.getItem(LEGACY_REDEEM_CAMPAIGN_KEY) ?? null;
    if (legacy !== null) globalThis.localStorage?.removeItem(LEGACY_REDEEM_CAMPAIGN_KEY);
  } catch {
    legacy = null;
  }
  if (portal) return portal;
  if (legacy) {
    rememberPortalCampaign(legacy);
    return legacy;
  }
  return null;
}

export function rememberCampaign(id: string): void {
  rememberPortalCampaign(id);
}
