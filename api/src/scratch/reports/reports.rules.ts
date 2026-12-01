/**
 * Scratch cards — pure rules for the staff screens (WP-W7, SCRATCH-CARD-MODULE-DESIGN.md §5.2, §6 rule 4, §7.1,
 * §8.2, plan §2 D1′ scope + OQ-10 + OQ-19). TENANT-SCOPED, no DB access — unit-tested in reports.rules.spec.ts.
 *
 *  - Viewer kinds: SALES (5 sales roles) · HO (CLIENT_ADMIN) · GIFSY (assumed GIFSY_ADMIN) · MIS (MIS_USER, read-only).
 *  - Amounts (D1′ scope): HO, Gifsy and MIS see every amount; SALES (every rung) NEVER receive an unrevealed amount —
 *    masked here, server-side, before anything leaves the API.
 *  - Excel (OQ-19): HO / Gifsy / MIS always; SALES only at the ZNM and NSM levels (masked like the screen).
 *  - Message counters (§6 rule 4): computed from the LATEST message of each (redemption, channel, kind group) —
 *    a failed link that a resend later replaced is not counted twice. QUEUED older than 2 min = "never sent".
 */
import { SCRATCH_NEVER_SENT_AFTER_MS } from '../redeem/redeem.rules';
import { SCRATCH_SALES_ROLES } from '../scratch.types';

export type ScratchViewerKind = 'SALES' | 'HO' | 'GIFSY' | 'MIS';

/** SALES levels that may download Excel (OQ-19 — ZNM and NSM). Hierarchy level CODES (machine ids, every tenant). */
export const SALES_EXPORT_LEVEL_CODES = ['ZNM', 'NSM'] as const;

export function viewerKindOf(role: string, assumed: boolean): ScratchViewerKind | null {
  if ((SCRATCH_SALES_ROLES as readonly string[]).includes(role)) return 'SALES';
  if (role === 'CLIENT_ADMIN') return 'HO';
  if (role === 'MIS_USER') return 'MIS';
  if (role === 'GIFSY_ADMIN' && assumed) return 'GIFSY';
  return null;
}

export const seesAmounts = (kind: ScratchViewerKind): boolean => kind !== 'SALES';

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
}

/**
 * Which /scratch menu items apply. Allocate: pool operators (HO, Gifsy) and SALES with anyone below them (incl. a
 * removed rep still holding cards — retrieval). Redeem: SALES only (OQ-3). Setup: Gifsy only (OQ-4). MIS: read-only.
 */
export function navFor(kind: ScratchViewerKind, opts: { hasTeam: boolean }): ScratchNav {
  return {
    dashboard: true,
    allocate: kind === 'HO' || kind === 'GIFSY' || (kind === 'SALES' && opts.hasTeam),
    redeem: kind === 'SALES',
    transactions: true,
    setup: kind === 'GIFSY',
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
const FAILED_STATUSES = ['FAILED', 'NOT_CONFIGURED', 'INVALID_RECIPIENT'];

export interface MessageIn {
  kind: string;
  channel: string;
  status: string;
  error: string | null;
  createdAt: Date;
  sentAt: Date | null;
  attemptedAt: Date | null;
}

export interface DeliveryOut {
  channel: 'WHATSAPP' | 'SMS';
  /** SENT / QUEUED (sending) / FAILED / NOT_CONFIGURED / INVALID_RECIPIENT / NEVER_SENT */
  status: string;
  error: string | null;
  at: Date;
  neverSent: boolean;
  /** true = the outlet did not get the current link on this channel (failed or never sent). */
  problem: boolean;
}

const isNeverSent = (status: string, createdAt: Date, now: number) =>
  status === 'QUEUED' && now - createdAt.getTime() > SCRATCH_NEVER_SENT_AFTER_MS;

/** The current link's delivery per channel (the newest LINK / LINK_RESEND row of each channel). */
export function deliveryOf(messages: MessageIn[], now: number = Date.now()): DeliveryOut[] {
  const out: DeliveryOut[] = [];
  for (const ch of ['WHATSAPP', 'SMS'] as const) {
    const m = messages
      .filter((x) => x.channel === ch && LINK_KINDS.includes(x.kind))
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())[0];
    if (!m) continue;
    const neverSent = isNeverSent(m.status, m.createdAt, now);
    out.push({
      channel: ch,
      status: neverSent ? 'NEVER_SENT' : m.status,
      error: neverSent ? 'Never sent (the send step did not finish). Use Resend to send a new link.' : m.error,
      at: m.sentAt ?? m.attemptedAt ?? m.createdAt,
      neverSent,
      problem: neverSent || FAILED_STATUSES.includes(m.status),
    });
  }
  return out;
}

export interface MessageCountIn {
  kind: string;
  channel: string;
  status: string;
  createdAt: Date;
}

export interface MessageCounter {
  failed: number;
  neverSent: number;
  sending: number;
  sent: number;
}

/** Counters over the LATEST message of each (redemption, channel, kind group) — the caller's SQL picks those rows. */
export function countMessages(rows: MessageCountIn[], now: number = Date.now()): MessageCounter & { byChannel: Record<'WHATSAPP' | 'SMS', MessageCounter> } {
  const zero = (): MessageCounter => ({ failed: 0, neverSent: 0, sending: 0, sent: 0 });
  const total = zero();
  const byChannel = { WHATSAPP: zero(), SMS: zero() };
  for (const r of rows) {
    const key: keyof MessageCounter = FAILED_STATUSES.includes(r.status)
      ? 'failed'
      : r.status === 'QUEUED'
        ? isNeverSent(r.status, r.createdAt, now)
          ? 'neverSent'
          : 'sending'
        : 'sent';
    total[key]++;
    const ch = r.channel === 'SMS' ? 'SMS' : 'WHATSAPP';
    byChannel[ch][key]++;
  }
  return { ...total, byChannel };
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
