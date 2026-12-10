/**
 * Scratch cards — pure rules for the staff screens (WP-W7, SCRATCH-CARD-MODULE-DESIGN.md §5.2, §6 rule 4, §7.1,
 * §8.2, plan §2 D1′ scope + OQ-10 + OQ-19). TENANT-SCOPED, no DB access — unit-tested in reports.rules.spec.ts.
 *
 *  - Viewer kinds: SALES (5 sales roles + the zonal admin ZONAL_ADMIN — a ZNM-like viewer of their zone that never
 *    redeems / approves) · HO (CLIENT_ADMIN) · GIFSY (assumed GIFSY_ADMIN) · MIS (MIS_USER, read-only).
 *  - Amounts (D1′ scope): HO, Gifsy and MIS see every amount; SALES (every rung) NEVER receive an unrevealed amount —
 *    masked here, server-side, before anything leaves the API.
 *  - Excel (OQ-19): HO / Gifsy / MIS always; SALES only at the ZNM and NSM levels (masked like the screen).
 *  - Message counters (§6 rule 4): computed from the LATEST message of each (redemption, channel, kind group) —
 *    a failed link that a resend later replaced is not counted twice. QUEUED older than 2 min = "never sent".
 *    SENT only means MSG91 accepted it — the delivery receipt decides delivered / read / failed (§10A,
 *    scratch-delivery-status.ts).
 */
import { SCRATCH_NEVER_SENT_AFTER_MS } from '../redeem/redeem.rules';
import { effectiveDelivery, SCRATCH_FAILED_STATUSES, SCRATCH_PROBLEM_STATUSES, type ScratchReceiptState } from '../redeem/scratch-delivery-status';
import { SCRATCH_SALES_ROLES, SCRATCH_ZONAL_ROLES } from '../scratch.types';

export type ScratchViewerKind = 'SALES' | 'HO' | 'GIFSY' | 'MIS';

/**
 * SALES levels that may download Excel (OQ-19 — ZNM and NSM; ZTMSE 2026-12-10 — the zonal side level 'ZONAL', whose
 * scope is its zone, the same as the ZNM's). Hierarchy level CODES (machine ids, every tenant).
 */
export const SALES_EXPORT_LEVEL_CODES = ['ZNM', 'NSM', 'ZONAL'] as const;

/** The zonal admin login (ZTMSE). Reads like a SALES manager scoped to its zone; never redeems, never approves. */
export const isZonalRole = (role: string): boolean => (SCRATCH_ZONAL_ROLES as readonly string[]).includes(role);

export function viewerKindOf(role: string, assumed: boolean): ScratchViewerKind | null {
  if ((SCRATCH_SALES_ROLES as readonly string[]).includes(role)) return 'SALES';
  if (isZonalRole(role)) return 'SALES';
  if (role === 'CLIENT_ADMIN') return 'HO';
  if (role === 'MIS_USER') return 'MIS';
  if (role === 'GIFSY_ADMIN' && assumed) return 'GIFSY';
  return null;
}

export const seesAmounts = (kind: ScratchViewerKind): boolean => kind !== 'SALES';

/**
 * WhatsApp / SMS delivery status (per channel, message counters, "link not delivered") — head office, Gifsy and MIS
 * only. Owner 2026-12-07: "we dont need to show whatsapp and sms delivery status to the sales team. It will create
 * confusion." SALES see only the outlet's progress; the server never sends them delivery fields.
 */
export const seesDelivery = (kind: ScratchViewerKind): boolean => kind !== 'SALES';
export const DELIVERY_REFUSED_MESSAGE = 'Delivery status is shown to head office, Gifsy and MIS only.';

export function canExport(kind: ScratchViewerKind, levelCode: string | null | undefined): boolean {
  if (kind !== 'SALES') return true;
  const code = (levelCode ?? '').trim().toUpperCase();
  return (SALES_EXPORT_LEVEL_CODES as readonly string[]).includes(code);
}

export interface ScratchNav {
  dashboard: boolean;
  allocate: boolean;
  redeem: boolean;
  transactions: boolean;
  setup: boolean;
  /** 1b B3 — the redemption-history Excel: only roles that may download (canExport: HO / Gifsy / MIS / ZNM / NSM). */
  reports: boolean;
  /** 1b B4 — the unclaimed-links list: every staff reader (SALES team-scoped). */
  unclaimed: boolean;
  /** 1b B1 — card approvals: HO + Gifsy, and an MIS user head office allowed to approve (owner 2026-12-07). */
  approvals: boolean;
  /** Card history: HO / Gifsy / MIS; SALES only with someone below them (a manager with no team has nothing to see). */
  cardHistory: boolean;
}

export interface ScratchNavOpts {
  hasTeam: boolean;
  canExport?: boolean;
  canApprove?: boolean;
  /**
   * The caller is the zonal admin (ZTMSE, owner 2026-12-10): Allocate (give / take back in the zone) and Reports (zone
   * Excel) always; Card history once the zone has anyone in it; NEVER Redeem, NEVER Approvals.
   */
  zonal?: boolean;
}

/**
 * Which /scratch menu items apply. Allocate: pool operators (HO, Gifsy) and SALES with anyone below them (incl. a
 * removed rep still holding cards — retrieval). Redeem: SALES only (OQ-3). Setup: Gifsy only (OQ-4). MIS: read-only,
 * except Approvals when head office gave them "Can approve scratch cards" (`canApprove` — a live approver grant).
 * Reports (history Excel): HO / Gifsy / MIS + SALES at ZNM / NSM only (OQ-19). Unclaimed: every reader.
 * Zonal admin (`opts.zonal`): see ScratchNavOpts.zonal.
 */
export function navFor(kind: ScratchViewerKind, opts: ScratchNavOpts): ScratchNav {
  if (opts.zonal) {
    return {
      dashboard: true,
      allocate: true,
      redeem: false,
      transactions: true,
      setup: false,
      reports: true,
      unclaimed: true,
      approvals: false,
      cardHistory: opts.hasTeam,
    };
  }
  return {
    dashboard: true,
    allocate: kind === 'HO' || kind === 'GIFSY' || (kind === 'SALES' && opts.hasTeam),
    redeem: kind === 'SALES',
    transactions: true,
    setup: kind === 'GIFSY',
    reports: kind !== 'SALES' || opts.canExport === true,
    unclaimed: true,
    approvals: kind === 'HO' || kind === 'GIFSY' || (kind === 'MIS' && opts.canApprove === true),
    cardHistory: kind !== 'SALES' || opts.hasTeam,
  };
}

export type ScratchTxScope = 'mine' | 'team' | 'all';

export class ScopeError extends Error {}

/**
 * The redemption scope. SALES: `team` (default) = me + everyone below me incl. removed reps (owner: "team = everyone
 * currently below the person, incl. removed reps"), `mine` = only me; `all` refused. Others: the whole brand only.
 */
export function resolveScope(
  kind: ScratchViewerKind,
  asked: string | undefined,
  sales: { me: string; team: Set<string> } | null,
): { scope: ScratchTxScope; salesUserIds: string[] | null } {
  if (kind === 'SALES') {
    if (!sales) throw new ScopeError('Your sales-team profile was not found in this brand.');
    const s = asked ?? 'team';
    if (s === 'mine') return { scope: 'mine', salesUserIds: [sales.me] };
    if (s === 'team') return { scope: 'team', salesUserIds: [...sales.team] };
    throw new ScopeError('You can see your own redemptions and your team’s — not the whole brand.');
  }
  const s = asked ?? 'all';
  if (s !== 'all') throw new ScopeError('You see the whole brand — use scope "all".');
  return { scope: 'all', salesUserIds: null };
}

export interface CardIn {
  id: string;
  cardNumber: string;
  slot: number | null;
  amountPaise: bigint | null;
  revealedAt: Date | null;
  approvalStatus: string | null;
  payoutStatus: string;
}

export interface CardOut {
  id: string;
  cardNumber: string;
  slot: number | null;
  revealed: boolean;
  revealedAt: Date | null;
  /** Paise as a string; null when hidden from this viewer (SALES + not yet revealed). */
  amountPaise: string | null;
  amountHidden: boolean;
  approvalStatus: string | null;
  payoutStatus: string;
}

/** D1′ scope — the ONLY place a card amount is turned into output for the staff screens / export. */
export function maskCards(
  cards: CardIn[],
  showAll: boolean,
): { cards: CardOut[]; totalAmountPaise: string | null; revealedAmountPaise: string } {
  const sorted = [...cards].sort((a, b) => (a.slot ?? 99) - (b.slot ?? 99) || a.cardNumber.localeCompare(b.cardNumber));
  let total = 0n;
  let revealedTotal = 0n;
  let allRevealed = sorted.length > 0;
  const out = sorted.map((c) => {
    const revealed = c.revealedAt != null;
    if (!revealed) allRevealed = false;
    if (c.amountPaise != null) {
      total += c.amountPaise;
      if (revealed) revealedTotal += c.amountPaise;
    }
    const visible = showAll || revealed;
    return {
      id: c.id,
      cardNumber: c.cardNumber,
      slot: c.slot,
      revealed,
      revealedAt: c.revealedAt,
      amountPaise: visible && c.amountPaise != null ? c.amountPaise.toString() : null,
      amountHidden: !visible,
      approvalStatus: c.approvalStatus,
      payoutStatus: c.payoutStatus,
    };
  });
  return {
    cards: out,
    totalAmountPaise: showAll || allRevealed ? total.toString() : null,
    revealedAmountPaise: revealedTotal.toString(),
  };
}

export const LINK_KINDS = ['LINK', 'LINK_RESEND'];

export interface MessageIn {
  kind: string;
  channel: string;
  status: string;
  error: string | null;
  createdAt: Date;
  sentAt: Date | null;
  attemptedAt: Date | null;
  /** MessageDeliveryReceipt id (no FK) — the real delivery outcome lives there (§10A). */
  receiptId?: string | null;
  /** The message's bodyVarsRef — a link message carries the `linkTokenHash` of the link it was sent with. */
  bodyVarsRef?: unknown;
}

/**
 * True when this link message carried the redemption's CURRENT link: its `bodyVarsRef.linkTokenHash` equals the
 * redemption's `linkTokenHash` (the same test the messenger uses to refuse a stale send). Every resend / Gifsy "Get
 * link" rotates the hash, so after an SMS-only resend the earlier WhatsApp message (now a dead link) is NOT the
 * current link's delivery (owner 2026-12-07 channel choice). Exact match — no timestamps (DB vs app clocks differ).
 */
export function carriesCurrentLink(bodyVarsRef: unknown, currentLinkHash: string): boolean {
  if (!bodyVarsRef || typeof bodyVarsRef !== 'object' || Array.isArray(bodyVarsRef)) return false;
  return (bodyVarsRef as Record<string, unknown>).linkTokenHash === currentLinkHash;
}

export interface DeliveryOut {
  channel: 'WHATSAPP' | 'SMS';
  /** Effective status (scratch-delivery-status.ts): SENT (waiting for report) / SENT_UNTRACKED / DELIVERED / READ /
   *  QUEUED (sending) / FAILED (send failed or not delivered) / NOT_CONFIGURED / INVALID_RECIPIENT / NEVER_SENT */
  status: string;
  error: string | null;
  at: Date;
  neverSent: boolean;
  /** true = MSG91 accepted the message but reported it NOT delivered. */
  deliveryFailed: boolean;
  /** true = the outlet did not get the current link on this channel (failed, not delivered or never sent). */
  problem: boolean;
}

const isNeverSent = (status: string, createdAt: Date, now: number) =>
  status === 'QUEUED' && now - createdAt.getTime() > SCRATCH_NEVER_SENT_AFTER_MS;

/**
 * The current link's delivery per channel (the newest LINK / LINK_RESEND row of each channel that carried the
 * CURRENT link — `currentLinkHash`, see carriesCurrentLink), with the delivery receipt applied. A channel with no
 * message for the current link is left out (the screens say "no message with the current link"). `receipts` = the
 * batch-loaded receipt map (loadReceiptStates); absent ⇒ SENT reads "no report".
 */
export function deliveryOf(
  messages: MessageIn[],
  now: number,
  receipts: Map<string, ScratchReceiptState>,
  currentLinkHash: string,
): DeliveryOut[] {
  const out: DeliveryOut[] = [];
  for (const ch of ['WHATSAPP', 'SMS'] as const) {
    const m = messages
      .filter((x) => x.channel === ch && LINK_KINDS.includes(x.kind) && carriesCurrentLink(x.bodyVarsRef, currentLinkHash))
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())[0];
    if (!m) continue;
    const neverSent = isNeverSent(m.status, m.createdAt, now);
    const eff = effectiveDelivery(m, m.receiptId ? receipts.get(m.receiptId) : null, now);
    out.push({
      channel: ch,
      status: neverSent ? 'NEVER_SENT' : eff.status,
      error: neverSent ? 'Never sent (the send step did not finish). Use Resend to send a new link.' : eff.error,
      at: m.sentAt ?? m.attemptedAt ?? m.createdAt,
      neverSent,
      deliveryFailed: eff.deliveryFailed,
      problem: neverSent || SCRATCH_PROBLEM_STATUSES.includes(eff.status),
    });
  }
  return out;
}

export interface MessageCountIn {
  kind: string;
  channel: string;
  status: string;
  createdAt: Date;
  sentAt?: Date | null;
  /** The scratch row's own error — recognises a PERSISTED "Not delivered: …" after its receipt was deleted. */
  error?: string | null;
  /** The message's receiptId and that receipt's status (SQL LEFT JOIN, tenant-scoped) — null when none. */
  receiptId?: string | null;
  receiptStatus?: string | null;
}

export interface MessageCounter {
  /** Send failed OR MSG91 reported not delivered. */
  failed: number;
  /** Of `failed`: accepted by MSG91, then reported NOT delivered. */
  deliveryFailed: number;
  neverSent: number;
  sending: number;
  /** Accepted by MSG91, tracked, waiting for the delivery report (< 24 h). */
  sent: number;
  /** Accepted, tracked, but still no delivery report after 24 h — a PROBLEM. */
  noReport: number;
  /** Accepted, delivery NOT tracked (delivery reports switched off when it was sent). */
  untracked: number;
  /** Accepted, was tracked, but the delivery report has since been removed (receipt retention). */
  reportGone: number;
  /** Delivered or read. */
  delivered: number;
}

export type MessageCounts = MessageCounter & {
  byChannel: Record<'WHATSAPP' | 'SMS', MessageCounter>;
  /** Only LINK / LINK_RESEND — the outlet's link (Needs attention "link" cards + `?delivery=problem`). */
  link: MessageCounter;
  /** Only the other kinds (AMOUNT_REVEALED / APPROVED / CREDITED) — the link is not affected. */
  other: MessageCounter;
};

/** Counters over the LATEST message of each (redemption, channel, kind group) — the caller's SQL picks those rows. */
export function countMessages(rows: MessageCountIn[], now: number = Date.now()): MessageCounts {
  const zero = (): MessageCounter => ({
    failed: 0,
    deliveryFailed: 0,
    neverSent: 0,
    sending: 0,
    sent: 0,
    noReport: 0,
    untracked: 0,
    reportGone: 0,
    delivered: 0,
  });
  const total = zero();
  const byChannel = { WHATSAPP: zero(), SMS: zero() };
  const link = zero();
  const other = zero();
  for (const r of rows) {
    const eff = effectiveDelivery(
      { status: r.status, error: r.error ?? null, receiptId: r.receiptId ?? null, sentAt: r.sentAt ?? null, createdAt: r.createdAt },
      r.receiptId && r.receiptStatus ? { status: r.receiptStatus, failureReason: null } : null,
      now,
    );
    const key: Exclude<keyof MessageCounter, 'deliveryFailed'> = SCRATCH_FAILED_STATUSES.includes(eff.status)
      ? 'failed'
      : eff.status === 'QUEUED'
        ? isNeverSent(r.status, r.createdAt, now)
          ? 'neverSent'
          : 'sending'
        : eff.status === 'DELIVERED' || eff.status === 'READ'
          ? 'delivered'
          : eff.status === 'NO_REPORT'
            ? 'noReport'
            : eff.status === 'SENT_UNTRACKED'
              ? 'untracked'
              : eff.status === 'SENT_REPORT_GONE'
                ? 'reportGone'
                : 'sent';
    const ch = r.channel === 'SMS' ? 'SMS' : 'WHATSAPP';
    const group = LINK_KINDS.includes(r.kind) ? link : other;
    for (const c of [total, byChannel[ch], group]) {
      c[key]++;
      if (eff.deliveryFailed) c.deliveryFailed++;
    }
  }
  return { ...total, byChannel, link, other };
}

export interface WaitingIn {
  /** cards of the redemption still PENDING approval */
  pending: number;
  /** cards APPROVED */
  approved: number;
  /** APPROVED cards whose payout is PAID or FAILED */
  settled: number;
  /** APPROVED cards PAID */
  paid: number;
  approvalNotified: boolean;
  creditedNotified: boolean;
}

/**
 * "Waiting" messages (§6 rule 4, M9): the APPROVED message waits while any card of the redemption is PENDING; the
 * CREDITED message waits (no PENDING, ≥ 1 APPROVED) while an APPROVED card is not yet PAID/FAILED. Already-notified
 * redemptions are not waiting.
 */
export function waitingOf(rows: WaitingIn[]): { total: number; approval: number; payment: number; approvalCards: number; unpaidCards: number } {
  let approval = 0;
  let payment = 0;
  let approvalCards = 0;
  let unpaidCards = 0;
  for (const r of rows) {
    if (r.pending > 0 && !r.approvalNotified) {
      approval++;
      approvalCards += r.pending;
    } else if (r.pending === 0 && r.approved > 0 && (r.settled < r.approved || r.paid === 0) && !r.creditedNotified) {
      // CREDITED needs every APPROVED card PAID/FAILED AND at least one PAID (all failed ⇒ waits for re-payment).
      payment++;
      unpaidCards += r.approved - r.paid;
    }
  }
  return { total: approval + payment, approval, payment, approvalCards, unpaidCards };
}
