/**
 * Scratch cards — dashboard + transactions (WP-W7): client types, fetch helpers and pure view helpers for
 *   GET  /api/scratch/campaigns/:id/dashboard
 *   GET  /api/scratch/campaigns/:id/redemptions?scope=&progress=&clubId=&from=&to=&q=&inList=&delivery=&flagged=&cursor=&limit=
 *   GET  /api/scratch/campaigns/:id/redemptions/export   (same filters; SALES only at ZNM / NSM — OQ-19)
 *   GET  /api/scratch/campaigns/:id/zones                (HO / Gifsy / MIS)
 *   POST /api/scratch/redemptions/:rid/resend            (new link — the old one stops working, OQ-7)
 *   POST /api/scratch/campaigns/:id/redemptions/:rid/link (Gifsy: new link shown once, M6)
 * proxied to backend /v1/… (api/src/scratch/reports + redeem). Money from the API is integer PAISE as a string.
 *
 * D1′ scope: the SERVER masks unrevealed amounts for SALES (`amountPaise: null`, `amountHidden: true`); this file only
 * renders that as "Hidden until scratched" — in the table AND in the Excel file. It never computes an amount itself.
 *
 * Self-dealing flags (security audit 2026-11-30, api/src/scratch/reports/risk-flags.ts): HO / Gifsy / MIS get `flags`
 * per row (SALES get `flags: null` — nothing is shown to them), may filter `flagged=true` (the API refuses SALES with a
 * 403, so the filter is never offered to them) and see a "Flags to check" column in the Excel file. The rules
 * are the server's; this file only turns each rule code into plain words.
 */
import * as XLSX from 'xlsx';
import { call, type FundResult } from '@/lib/fund';
import { measureOf, type ScratchMeasure } from '@/lib/scratch/measure';
import { jsonToSheetSafe } from '@/lib/xlsx-safe';
import { formatInrPaise } from '@/lib/money-format';
import type { ScratchLiveState } from '@/lib/scratch/setup';
import { deliveryText, statusLabel, type MessageChannel } from '@/lib/scratch/redeem';
import { outletIdLabel } from './outlet-id';

export type ScratchProgress = 'LINK_SENT' | 'OPENED' | 'UPI_CAPTURED' | 'SCRATCHING' | 'SCRATCHED';
export const SCRATCH_PROGRESS: ScratchProgress[] = ['LINK_SENT', 'OPENED', 'UPI_CAPTURED', 'SCRATCHING', 'SCRATCHED'];

export interface ScratchTxCard {
  id: string;
  cardNumber: string;
  slot: number | null;
  revealed: boolean;
  revealedAt: string | null;
  amountPaise: string | null;
  amountHidden: boolean;
  approvalStatus: string | null;
  payoutStatus: string;
}

export interface ScratchTxDelivery {
  channel: MessageChannel;
  /** Effective delivery status (see MessageStatus in lib/scratch/redeem.ts). */
  status: string;
  error: string | null;
  at: string;
  neverSent: boolean;
  /** true = MSG91 accepted it but reported it NOT delivered. */
  deliveryFailed?: boolean;
  problem: boolean;
}

export type RiskFlagCode = 'STAFF_MOBILE' | 'STAFF_UPI' | 'REP_MANY_NEW_OUTLETS' | 'REP_SHARED_UPI_NAME';

/** One self-dealing flag on a redemption: the rule + the server's plain-language reason. */
export interface RiskFlag {
  code: RiskFlagCode;
  message: string;
}

export interface ScratchTxRow {
  id: string;
  ref: string;
  createdAt: string;
  outletCode: string;
  outletName: string | null;
  inList: boolean;
  /** In full — owner decision 2026-11-30 (plan §2): staff see the outlet mobile unmasked. */
  outletMobile: string;
  /** null when the tier is hidden from the caller (SALES_ISR + "Hide the tier", owner 2026-12-07). */
  club: { id: string; name: string } | null;
  cardCount: number;
  casesBefore: string;
  casesAfter: string;
  outletProgress: ScratchProgress;
  firstOpenedAt: string | null;
  upiCaptured: boolean;
  scratchCompletedAt: string | null;
  linkIssuedAt: string;
  linkSendCount: number;
  /** The rep's Zonal Manager (ZNM) SalesUser id, or 'UNZONED'. */
  zoneKey: string;
  /** Server label: "Name · CODE" of the ZNM (vacant ⇒ code), "No zone" for UNZONED. */
  zoneLabel?: string;
  redeemedBy: { id: string; name: string; employeeCode: string; levelCode: string | null; removed: boolean };
  cards: ScratchTxCard[];
  totalAmountPaise: string | null;
  revealedAmountPaise: string;
  /**
   * null for SALES (owner 2026-12-07: "we dont need to show whatsapp and sms delivery status to the sales team") — the
   * server never sends it to them; HO / Gifsy / MIS get it per channel.
   */
  delivery: ScratchTxDelivery[] | null;
  deliveryProblem: boolean | null;
  /**
   * The current link was handed over by Gifsy ("Get link") — no WhatsApp / SMS message carries it. NOT a delivery
   * problem (audit 2026-12-08): shown as "Link handed over by Gifsy (no message with the current link)".
   */
  linkHandedOver?: boolean;
  canResend: boolean;
  resendBlockedReason: string | null;
  canRotateLink: boolean;
  /** Self-dealing flags — null for SALES (never shown to them); [] = nothing flagged. */
  flags: RiskFlag[] | null;
  /** "Outlet beats + ISR mapping" switch ON only (owner 2026-12-08): the outlet's beat + mapped ISR ("Name · CODE" / "Unmapped"). */
  beatName?: string | null;
  mappedIsr?: string;
}

export interface ScratchCampaignRef {
  /** What the campaign measures outlets by (owner 2026-12-17) — absent = CASES. Use `measureOf`. */
  measure?: ScratchMeasure;
  id: string;
  name: string;
  code: string;
  liveState: ScratchLiveState;
  live: boolean;
  closedReason: string | null;
}

export interface ScratchTxPage {
  campaign: ScratchCampaignRef;
  /** What the campaign measures outlets by (owner 2026-12-17) — absent = CASES. Use `measureOf`. */
  measure?: ScratchMeasure;
  scope: 'mine' | 'team' | 'all';
  seesAmounts: boolean;
  canExport: boolean;
  total: number;
  items: ScratchTxRow[];
  nextCursor: string | null;
  /** true when the client's "Outlet beats + ISR mapping" switch is on (absent when off). */
  mappingEnabled?: boolean;
}

export interface ScratchTxExport {
  campaign: { id: string; name: string; code: string; measure?: ScratchMeasure };
  /** What the campaign measures outlets by (owner 2026-12-17) — absent = CASES. Use `measureOf`. */
  measure?: ScratchMeasure;
  scope: 'mine' | 'team' | 'all';
  seesAmounts: boolean;
  generatedAt: string;
  total: number;
  items: ScratchTxRow[];
  /** true when the client's "Outlet beats + ISR mapping" switch is on (absent when off). */
  mappingEnabled?: boolean;
}

export interface ScratchTxFilters {
  scope?: 'mine' | 'team' | 'all';
  progress?: ScratchProgress | '';
  clubId?: string;
  from?: string;
  to?: string;
  q?: string;
  inList?: '' | 'true' | 'false';
  delivery?: '' | 'problem';
  /** `true` = only redemptions with a self-dealing flag (HO / Gifsy / MIS — the API refuses SALES). */
  flagged?: '' | 'true';
}

interface Counter {
  /** Send failed OR MSG91 reported not delivered. */
  failed: number;
  /** Of `failed`: accepted by MSG91, then reported NOT delivered. */
  deliveryFailed: number;
  neverSent: number;
  sending: number;
  /** Accepted by MSG91, tracked, waiting for the delivery report (< 24 h). */
  sent: number;
  /** Accepted, tracked, still no delivery report after 24 h — a problem. */
  noReport: number;
  /** Accepted, delivery reports were off when it was sent. */
  untracked: number;
  /** Accepted, tracked, but the delivery report has since been removed. */
  reportGone: number;
  /** Delivered or read. */
  delivered: number;
}

export interface ScratchDashboard {
  campaign: ScratchCampaignRef & { startsAt: string; endsAt: string };
  kind: 'SALES' | 'HO' | 'GIFSY' | 'MIS';
  scope: 'team' | 'all';
  seesAmounts: boolean;
  clubs: {
    id: string;
    name: string;
    created: number | null;
    inPool: number | null;
    held: number;
    heldByTeam: number | null;
    issued: number;
    revealed: number;
    issuedValuePaise: string | null;
    revealedValuePaise: string;
  }[];
  redemptions: { total: number; pendingLinks: number; byProgress: { progress: ScratchProgress; redemptions: number; cards: number }[] };
  /** null for SALES (owner 2026-12-07 — no WhatsApp / SMS delivery status for the sales team). */
  messages: null | (Counter & {
    byChannel: Record<MessageChannel, Counter>;
    /** The outlet's LINK messages only — what `?delivery=problem` lists. */
    link: Counter;
    /** The other outlet messages (amount / approved / credited) — the link is not affected. */
    other: Counter;
    waiting: { total: number; approval: number; payment: number; approvalCards: number; unpaidCards: number };
    otpFailed: number | null;
  });
  notInList: { redemptions: number; outlets: number };
  /** `zoneLevelLabel` = the tenant's name for the ZNM rung (Bajaj: "ZH") — copy never hardcodes "ZNM". */
  zones: null | { unzonedRedemptions: number; unzonedCards: number; forcedOffRatio: number; zoneLevelLabel: string };
  removedHolders: {
    total: number;
    byClub: { clubId: string; clubName: string; count: number }[];
    rows: { salesUserId: string; name: string; employeeCode: string | null; clubId: string; clubName: string; count: number }[];
  };
  /** `selfDealing` is null for SALES (never shown to them). */
  needsAttention: {
    selfDealing: null | { redemptions: number; byRule: Record<RiskFlagCode, number>; rules: string[] };
  };
  /** Rates, people / zone tables, chart series (owner 2026-12-09) — counts only. Absent from an older server. */
  insights?: ScratchInsights;
}

/** count ÷ of; `pct` (1 decimal) is null when there is nothing to divide by — shown as "—". */
export interface ScratchRate {
  count: number;
  of: number;
  pct: number | null;
}

export interface ScratchRateFigures {
  received: number;
  redeemed: number;
  scratched: number;
  /** redeemed ÷ received */
  redeemedRate: ScratchRate;
  /** scratched ÷ redeemed */
  scratchedRate: ScratchRate;
}

export interface ScratchPersonRateRow extends ScratchRateFigures {
  salesUserId: string;
  name: string;
  employeeCode: string | null;
  levelCode: string | null;
  levelName: string | null;
  removed: boolean;
  inactive: boolean;
  /** A removed manager's own cards only (its team is in the rows of the people promoted in its place). */
  ownOnly?: boolean;
  /** The viewer's own cards (kept + own redemptions) — "You — own cards"; the rows then add up to the Rates card. */
  self?: boolean;
  /**
   * Zonal admin viewer only (ZTMSE, 2026-12-10): the ZNM's own cards — "<name> — own cards". In any table a zonal admin's
   * own row is `ownOnly` while it is live too (its gifts are already in the ZNM's row).
   */
  zoneHead?: boolean;
}

/** By the zone STORED on each redemption only (a card has no zone until it is redeemed) — no received / redeemed %. */
export interface ScratchZoneRateRow {
  zoneKey: string;
  zoneLabel: string;
  redeemed: number;
  scratched: number;
  /** scratched ÷ redeemed */
  scratchedRate: ScratchRate;
}

export interface ScratchInsights {
  /** BRAND = HO / Gifsy / MIS; TEAM = a manager and everyone below; SELF = a rep with nobody below. */
  basis: 'BRAND' | 'TEAM' | 'SELF';
  scope: ScratchRateFigures;
  /** TOP = one row per top-of-brand person; DIRECT = one row per direct report. null for a rep. */
  people: null | { level: 'TOP' | 'DIRECT'; rows: ScratchPersonRateRow[] };
  /** HO / Gifsy / MIS only. */
  zones: null | { zoneLevelLabel: string; rows: ScratchZoneRateRow[] };
  /** Cards redeemed per IST day (YYYY-MM-DD), the campaign's last `maxDays` days at most; `capped` = it ran longer. */
  daily: {
    days: { day: string; cards: number; redemptions: number }[];
    capped: boolean;
    maxDays: number;
    /** Started and not yet ended — the period ends today ("Campaign so far"). */
    running?: boolean;
    /** The period shown — the last `maxDays` days of the campaign up to today / its end; null before it starts. */
    from?: string | null;
    to?: string | null;
  };
  /** null when the tier (club) is hidden from this login. */
  clubs: null | { id: string; name: string; allocated: number; redeemed: number; scratched: number }[];
}

/** "62%" / "66.7%"; "—" when there is nothing to divide by. Pure. */
export function pctLabel(r: Pick<ScratchRate, 'pct'>): string {
  return r.pct == null ? '—' : `${r.pct.toLocaleString('en-IN', { maximumFractionDigits: 1 })}%`;
}

/** "62% — 310 of 500"; "— (none yet)" when there is nothing to divide by. Pure. */
export function rateLabel(r: ScratchRate): string {
  return r.pct == null ? '— (none yet)' : `${pctLabel(r)} — ${r.count.toLocaleString('en-IN')} of ${r.of.toLocaleString('en-IN')}`;
}

export type ZoneBreakReason = 'DANGLING' | 'CYCLE' | 'TOO_DEEP';

export interface ScratchZones {
  campaign: { id: string; name: string; code: string };
  /** The tenant's name for the ZNM rung (Bajaj: "ZH"). */
  zoneLevelLabel: string;
  /** `salesUsers` = ACTIVE, not-removed people in the zone, managers included. */
  zones: { zoneKey: string; zoneLabel?: string; salesUsers: number; redemptions: number; cards: number }[];
  /** salesUsers = active people with genuinely no ZNM above; redemptions / cards = every draw stored with no zone. */
  unzoned: { salesUsers: number; redemptions: number; cards: number };
  /** Active people whose reporting chain is broken (loop / missing manager / too deep) — drawn with no zone. */
  brokenChains: {
    total: number;
    items: { salesUserId: string; person: string; reason: ZoneBreakReason; detail: string }[];
    truncated: boolean;
  };
  forcedOffRatio: number;
}


/**
 * Resend reply: SALES get only the channel(s) the new link went to (`deliveryHidden: true`, owner 2026-12-07); HO /
 * Gifsy also get the real per-channel outcome.
 */
export type ScratchResendResult =
  | { channels: MessageChannel[]; deliveryHidden: true }
  | {
      channels: MessageChannel[];
      deliveryHidden: false;
      allSent: boolean;
      anySent: boolean;
      failures: { channel: MessageChannel; status: string; error: string | null }[];
      messages: { channel: MessageChannel; status: string; error: string | null }[];
    };

const enc = encodeURIComponent;
const C = (campaignId: string) => `/api/scratch/campaigns/${enc(campaignId)}`;
const post = <T>(url: string, body: unknown) =>
  call<T>(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

/** Query string for the list / export (blank filters dropped). Pure. */
export function txQuery(f: ScratchTxFilters, extra: { cursor?: string | null; limit?: number } = {}): string {
  const p = new URLSearchParams();
  const set = (k: string, v: string | undefined | null) => {
    if (v != null && String(v).trim() !== '') p.set(k, String(v).trim());
  };
  set('scope', f.scope);
  set('progress', f.progress);
  set('clubId', f.clubId);
  set('from', f.from);
  set('to', f.to);
  set('q', f.q);
  set('inList', f.inList);
  set('delivery', f.delivery);
  set('flagged', f.flagged);
  set('cursor', extra.cursor ?? undefined);
  if (extra.limit) set('limit', String(extra.limit));
  const s = p.toString();
  return s ? `?${s}` : '';
}

export const scratchReportsApi = {
  dashboard: (campaignId: string): Promise<FundResult<ScratchDashboard>> => call(`${C(campaignId)}/dashboard`),
  redemptions: (campaignId: string, f: ScratchTxFilters, cursor?: string | null): Promise<FundResult<ScratchTxPage>> =>
    call(`${C(campaignId)}/redemptions${txQuery(f, { cursor, limit: 25 })}`),
  exportRows: (campaignId: string, f: ScratchTxFilters): Promise<FundResult<ScratchTxExport>> =>
    call(`${C(campaignId)}/redemptions/export${txQuery(f)}`),
  zones: (campaignId: string): Promise<FundResult<ScratchZones>> => call(`${C(campaignId)}/zones`),
  resend: (redemptionId: string, channels?: MessageChannel[]): Promise<FundResult<ScratchResendResult>> =>
    post(`/api/scratch/redemptions/${enc(redemptionId)}/resend`, channels?.length ? { channels } : {}),
  rotateLink: (campaignId: string, redemptionId: string): Promise<FundResult<{ link: string; warning: string }>> =>
    post(`${C(campaignId)}/redemptions/${enc(redemptionId)}/link`, {}),
};

// ── pure helpers ──────────────────────────────────────────────────────────────────────────────────────────────────

export const HIDDEN_AMOUNT_LABEL = 'Hidden until scratched';

/** An amount cell: the server's value, or "Hidden until scratched" when the server masked it (D1′). */
export function amountLabel(c: Pick<ScratchTxCard, 'amountPaise' | 'amountHidden'>): string {
  if (c.amountHidden || c.amountPaise == null) return HIDDEN_AMOUNT_LABEL;
  return formatInrPaise(c.amountPaise);
}

/** The redemption total: shown only when the server sent it (SALES: once every card is revealed). */
export function totalLabel(r: Pick<ScratchTxRow, 'totalAmountPaise' | 'revealedAmountPaise' | 'cards'>): string {
  if (r.totalAmountPaise != null) return formatInrPaise(r.totalAmountPaise);
  const revealed = r.cards.filter((c) => c.revealed).length;
  return revealed > 0 ? `${formatInrPaise(r.revealedAmountPaise)} revealed so far (${revealed} of ${r.cards.length})` : HIDDEN_AMOUNT_LABEL;
}

/** Plain words for a status code the screen has no label for yet ("PAYMENT_ON_HOLD" → "Payment on hold") — never a raw enum. */
export function humanEnum(code: string | null | undefined): string {
  if (!code) return '';
  const words = code.replace(/[_-]+/g, ' ').trim().toLowerCase();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

/**
 * The draw zone in plain words (zone = the Zonal Manager above the rep): the server's label ("Name · CODE") when
 * given; the "UNZONED" bucket is "No zone"; otherwise the stored key as-is (never hidden).
 */
export function zoneLabel(zoneKey: string | null | undefined, serverLabel?: string | null): string {
  if (!zoneKey || zoneKey === 'UNZONED') return 'No zone';
  return serverLabel?.trim() || zoneKey;
}

export const approvalLabel = (s: string): string => APPROVAL_LABEL[s] ?? humanEnum(s);
export const payoutLabel = (s: string): string => PAYOUT_LABEL[s] ?? humanEnum(s);

export const APPROVAL_LABEL: Record<string, string> = { PENDING: 'Awaiting approval', APPROVED: 'Approved', REJECTED: 'Rejected' };
export const PAYOUT_LABEL: Record<string, string> = { NONE: 'Not paid', EXPORTED: 'In a payment file', PAID: 'Paid', FAILED: 'Payment failed' };

/** A link Gifsy handed over by hand ("Get link") — no message carries it; not a delivery problem (audit 2026-12-08). */
export const HANDED_OVER_TEXT = 'Link handed over by Gifsy (no message with the current link)';

/** The delivery status in plain words (shared with the redeem screen) — "Sent" never implies delivered (§10A). */
export function deliveryLabel(d: Pick<ScratchTxDelivery, 'status'> | undefined): string {
  if (!d) return 'No message';
  return statusLabel(d.status);
}

/** Status + reason: "Failed — Not delivered: Number blocked" (Excel cells, failure lines). */
export function deliveryCell(d: Pick<ScratchTxDelivery, 'status' | 'error'> | undefined): string {
  if (!d) return 'No message';
  return deliveryText(d);
}

const PROGRESS_TEXT: Record<ScratchProgress, string> = {
  LINK_SENT: 'Link sent',
  OPENED: 'Opened',
  UPI_CAPTURED: 'UPI given',
  SCRATCHING: 'Scratching',
  SCRATCHED: 'Scratched',
};
export const progressLabel = (p: string): string => PROGRESS_TEXT[p as ScratchProgress] ?? humanEnum(p);

const RISK_FLAG_TEXT: Record<RiskFlagCode, string> = {
  STAFF_MOBILE: 'Outlet mobile is a staff phone',
  STAFF_UPI: 'UPI looks like a staff phone',
  REP_MANY_NEW_OUTLETS: 'Rep has many not-in-list outlets',
  REP_SHARED_UPI_NAME: "Shares a UPI name with this rep's other outlets",
};
/** A self-dealing rule in plain words (badge text) — never the code. */
export const riskFlagLabel = (code: string): string => RISK_FLAG_TEXT[code as RiskFlagCode] ?? humanEnum(code);
export const RISK_FLAG_CODES: RiskFlagCode[] = ['STAFF_MOBILE', 'STAFF_UPI', 'REP_MANY_NEW_OUTLETS', 'REP_SHARED_UPI_NAME'];
/**
 * The rules that point at the rep paying themselves / staff — the ONLY ones shown red as "possible self-dealing"
 * (dashboard, transactions). Any other code (incl. a future one) is shown amber "to check" (audit 2026-12-04).
 */
export const SELF_DEALING_CODES: readonly RiskFlagCode[] = ['STAFF_MOBILE', 'STAFF_UPI', 'REP_SHARED_UPI_NAME'];
export const isSelfDealingCode = (code: string): boolean => (SELF_DEALING_CODES as readonly string[]).includes(code);

/** ISO → "1 Dec 2026, 3:04 pm" in IST. */
export function istDateTime(iso: string | null | undefined): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', day: 'numeric', month: 'short', year: 'numeric', hour: 'numeric', minute: '2-digit' });
}

/**
 * Excel rows — ONE ROW PER CARD (the redemption repeated on each). Amounts come straight from the server's masked
 * values: a hidden amount is written as the text "Hidden until scratched", never a number. Pure.
 */
/** A ₹ value for an Excel cell: a number when it is one, else the text as sent (never a made-up 0). */
const inrCell = (v: string | number | null | undefined): string | number => {
  const n = typeof v === 'number' ? v : v === null || v === undefined || String(v).trim() === '' ? NaN : Number(v);
  return Number.isFinite(n) ? n : (v ?? '') as string | number;
};

export function exportSheetRows(items: ScratchTxRow[], mapping = false, measure: ScratchMeasure = 'CASES'): Record<string, string | number>[] {
  // Purchase-value campaigns (owner 2026-12-17) name the two columns in rupees; CASES files are exactly as before.
  const [beforeCol, afterCol] = measure === 'VALUE_INR' ? ['Purchase value before (₹)', 'Purchase value after (₹)'] : ['Cases before', 'Cases after'];
  const rows: Record<string, string | number>[] = [];
  // The flags column exists only when the server sent flags (HO / Gifsy / MIS); SALES files never carry it.
  const withFlags = items.some((r) => r.flags != null);
  // Delivery columns only when the server sent delivery (HO / Gifsy / MIS); SALES files never carry them (owner 2026-12-07).
  const withDelivery = items.some((r) => r.delivery != null);
  for (const r of items) {
    const wa = r.delivery?.find((d) => d.channel === 'WHATSAPP');
    const sms = r.delivery?.find((d) => d.channel === 'SMS');
    const base = {
      'Redemption ref': r.ref,
      'Redeemed on (IST)': istDateTime(r.createdAt),
      'Outlet ID': outletIdLabel(r.outletCode),
      'Outlet name': r.outletName ?? '',
      // "Outlet beats + ISR mapping" ON only (owner 2026-12-08) — off, the file is exactly as before.
      ...(mapping ? { 'Beat name': r.beatName ?? '', 'Mapped ISR': r.mappedIsr ?? 'Unmapped' } : {}),
      'In outlet list': r.inList ? 'Yes' : 'NOT IN LIST',
      'Outlet mobile': r.outletMobile,
      Club: r.club?.name ?? '',
      // ₹ files carry real numbers (sortable / summable in Excel); CASES cells exactly as before.
      [beforeCol]: measure === 'VALUE_INR' ? inrCell(r.casesBefore) : r.casesBefore,
      [afterCol]: measure === 'VALUE_INR' ? inrCell(r.casesAfter) : r.casesAfter,
      'Outlet progress': progressLabel(r.outletProgress),
      'Redeemed by': `${r.redeemedBy.name}${r.redeemedBy.removed ? ' (removed)' : ''}`,
      'Employee code': r.redeemedBy.employeeCode,
      Level: r.redeemedBy.levelCode ?? '',
      Zone: zoneLabel(r.zoneKey, r.zoneLabel),
      ...(withDelivery
        ? r.linkHandedOver && !wa && !sms
          ? { 'WhatsApp link': HANDED_OVER_TEXT, 'SMS link': HANDED_OVER_TEXT }
          : { 'WhatsApp link': deliveryCell(wa), 'SMS link': deliveryCell(sms) }
        : {}),
      'Links sent': r.linkSendCount,
      ...(withFlags
        ? { 'Flags to check': r.flags?.length ? r.flags.map((f) => `${riskFlagLabel(f.code)} — ${f.message}`).join(' | ') : 'None' }
        : {}),
    };
    const cards = r.cards.length ? r.cards : [null];
    for (const c of cards) {
      rows.push({
        ...base,
        'Card number': c?.cardNumber ?? '',
        'Card slot': c?.slot ?? '',
        Amount: c ? amountLabel(c) : '',
        'Scratched on (IST)': c?.revealedAt ? istDateTime(c.revealedAt) : c ? 'Not yet' : '',
        Approval: c?.approvalStatus ? approvalLabel(c.approvalStatus) : '',
        Payout: c ? payoutLabel(c.payoutStatus) : '',
      });
    }
  }
  return rows;
}

/** Workbook bytes (formula-injection safe via jsonToSheetSafe). Pure. */
/** `fallbackMeasure`: the campaign's measure as the page knows it, used when the export payload does not carry one. */
export function buildTransactionsWorkbook(data: ScratchTxExport, fallbackMeasure?: ScratchMeasure): Uint8Array {
  const wb = XLSX.utils.book_new();
  const rows = exportSheetRows(data.items, data.mappingEnabled === true, measureOf(data.measure ?? data.campaign.measure ?? fallbackMeasure));
  const ws = rows.length ? jsonToSheetSafe(rows) : jsonToSheetSafe([{ Note: 'No redemptions match these filters.' }]);
  XLSX.utils.book_append_sheet(wb, ws, 'Redemptions');
  const about = jsonToSheetSafe([
    { Item: 'Campaign', Value: `${data.campaign.name} (${data.campaign.code})` },
    { Item: 'Downloaded (IST)', Value: istDateTime(data.generatedAt) },
    { Item: 'Redemptions', Value: data.total },
    { Item: 'Cards', Value: data.items.reduce((n, r) => n + r.cards.length, 0) },
    { Item: 'Scope', Value: data.scope === 'all' ? 'Whole brand' : data.scope === 'team' ? 'You and your team' : 'Your own' },
    { Item: 'Amounts', Value: data.seesAmounts ? 'Shown' : `${HIDDEN_AMOUNT_LABEL} — only scratched cards show an amount` },
  ]);
  XLSX.utils.book_append_sheet(wb, about, 'About');
  const out = XLSX.write(wb, { type: 'array', bookType: 'xlsx' }) as ArrayBuffer;
  return new Uint8Array(out);
}

export function exportFileName(code: string, now: Date = new Date()): string {
  const d = now.toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
  return `scratch-redemptions-${code}-${d}.xlsx`;
}
