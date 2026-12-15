/**
 * Gifsy "Edit / Delete an unpaid redemption" (owner-approved 2026-12-15, TENANT-SCOPED — scratch module only). PURE rules.
 *
 * Who: an ASSUMED GIFSY_ADMIN only (not GIFSY_STAFF, head office, MIS or sales).
 * When: while NONE of the redemption's cards is in a bank payment file — no card exported, paid, or failed after an
 * export (any ScratchPayoutExportCard row ever), and no 194R / off-portal row for any card. Allowed after the outlet
 * scratched and after head office approved / rejected.
 * Delete is a SOFT delete (ScratchRedemption.deletedAt): the row stays for history, audit and the ref sequence
 * (`SC-<code>-<seq>` is count + 1 — a hard delete would make the next ref collide); every consumer that counts or lists
 * redemptions filters `deletedAt: null` (LIVE_REDEMPTION). The cards go back to the rep, unscratched, valueless (the
 * draw is undone: the value returns to the pool) and undecided.
 */
import type { Prisma } from '@prisma/client';
import { formatDateIST } from '../../common/ist-date';

/** Every consumer that counts or lists redemptions: `where: { ...LIVE_REDEMPTION }` (SQL: `r."deletedAt" IS NULL`). */
export const LIVE_REDEMPTION = { deletedAt: null } as const satisfies Prisma.ScratchRedemptionWhereInput;

export const REDEMPTION_ADMIN_ROLE = 'GIFSY_ADMIN' as const;
export const REDEMPTION_ADMIN_ROLE_MESSAGE = 'Only a Gifsy admin can edit or delete a redemption.';

export const REASON_MIN = 5;
export const REASON_MAX = 500;

/** The payouts writer lock (scratch-payouts.service.ts `lockKey`, taken with `pg_advisory_xact_lock(hashtext(key))`). */
export const scratchPayoutsLockKey = (campaignId: string): string => `scratch:payouts:${campaignId}`;

export type AdminField = 'mobile' | 'outlet' | 'newOutletName' | 'newOutletBeat' | 'reason' | null;

export function checkReason(raw: unknown): { reason: string } | { error: string } {
  const r = typeof raw === 'string' ? raw.trim() : '';
  if (r.length < REASON_MIN) return { error: `Give a reason (at least ${REASON_MIN} characters).` };
  if (r.length > REASON_MAX) return { error: `The reason is longer than ${REASON_MAX} characters.` };
  return { reason: r };
}

export const REQUEST_ID_RE = /^[A-Za-z0-9_-]{8,100}$/;
export const isRequestIdShaped = (v: unknown): v is string => typeof v === 'string' && REQUEST_ID_RE.test(v);

/** One card of the redemption, as the lock check reads it. */
export interface LockCardIn {
  id: string;
  payoutStatus: string;
  currentExportId: string | null;
  offPortalPaymentId: string | null;
  tdsRecordedAt: Date | null;
  tdsVoidedAt: Date | null;
  utr: string | null;
  paidAt: Date | null;
}

export interface PaymentFileIn {
  code: string;
  createdAt: Date;
}

export type LockVerdict =
  | { locked: false }
  | { locked: true; kind: 'PAYMENT_FILE'; message: string; files: PaymentFileIn[] }
  | { locked: true; kind: 'TDS'; message: string; files: PaymentFileIn[] };

export const TDS_LOCK_MESSAGE =
  'Locked — a 194R (TDS) record exists for card(s) of this redemption. It cannot be edited or deleted here; tell the Gifsy tech team.';

/**
 * The lock rule. `files` = every payment file any card of the redemption was ever in (membership rows, oldest first).
 * A card that is not NONE (EXPORTED / PAID / FAILED), or carries a payment trace (export, UTR, paidAt), or any
 * membership row ⇒ PAYMENT_FILE. Any 194R / off-portal trace (offPortalPaymentId, tdsRecordedAt, ScratchTdsEvent rows)
 * ⇒ TDS — 194R is only recorded when the bank-result import marks a card PAID, which this feature never reaches, so a
 * TDS row here means the data is not what the rule expects: refuse, never "undo" 194R.
 */
export function lockVerdict(cards: LockCardIn[], files: PaymentFileIn[], tdsEventCount: number): LockVerdict {
  const sorted = [...files].sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
  if (tdsEventCount > 0 || cards.some((c) => c.offPortalPaymentId != null || c.tdsRecordedAt != null || c.tdsVoidedAt != null)) {
    return { locked: true, kind: 'TDS', message: TDS_LOCK_MESSAGE, files: sorted };
  }
  const inPayment = cards.some((c) => c.payoutStatus !== 'NONE' || c.currentExportId != null || c.utr != null || c.paidAt != null);
  if (inPayment || sorted.length) {
    return { locked: true, kind: 'PAYMENT_FILE', message: paymentFileLockMessage(sorted), files: sorted };
  }
  return { locked: false };
}

export function paymentFileLockMessage(files: PaymentFileIn[]): string {
  const uniq = new Map<string, PaymentFileIn>();
  for (const f of files) if (!uniq.has(f.code)) uniq.set(f.code, f);
  const list = [...uniq.values()].map((f) => `${f.code} (${formatDateIST(f.createdAt)})`).join(', ');
  return `Locked — card(s) already in payment file ${list || '(a payment file)'}. A redemption can be edited or deleted only before any of its cards is in a payment file.`;
}

export function deletePreviewText(cardCount: number, repName: string): string {
  return `${cardCount} card${cardCount === 1 ? '' : 's'} go${cardCount === 1 ? 'es' : ''} back to ${repName}; the outlet's link stops working.`;
}

const rupees = (paise: number): string => `₹${(paise / 100).toLocaleString('en-IN', { maximumFractionDigits: 2 })}`;

/**
 * The Delete confirm, line by line (audit 2026-12-15) — says plainly what is destroyed: what the outlet already scratched
 * and saw, head office approvals that are discarded, what is cleared on the outlet, that the outlet gets NO message, and
 * that it cannot be undone.
 */
export function deleteConfirmLines(a: {
  cardCount: number;
  repName: string;
  scratched: { cards: number; amountPaise: number };
  approved: { cards: number; amountPaise: number };
  bindingCleared: boolean;
  upiCleared: boolean;
  /** null = the outlet can be given cards again; otherwise the plain reason it cannot (once-only / cap). */
  redeemAgainBlocked?: string | null;
}): string[] {
  const lines = [`${a.cardCount} card${a.cardCount === 1 ? '' : 's'} go${a.cardCount === 1 ? 'es' : ''} back to ${a.repName}; they can be given again.`];
  if (a.scratched.cards > 0) {
    lines.push(`The outlet already scratched and saw ${rupees(a.scratched.amountPaise)}.`);
  }
  if (a.approved.cards > 0) {
    lines.push(`Head office approved ${a.approved.cards} card${a.approved.cards === 1 ? '' : 's'} (${rupees(a.approved.amountPaise)}) — these approvals are discarded.`);
  }
  if (a.bindingCleared) lines.push(a.upiCleared ? "The outlet's UPI ID, club and mobile link are cleared." : "The outlet's club and mobile link are cleared.");
  lines.push("The outlet is NOT sent any message; its link will just say it's no longer valid.");
  lines.push(a.redeemAgainBlocked ? a.redeemAgainBlocked : 'The outlet can be given cards again.');
  lines.push('This cannot be undone.');
  return lines;
}

/** The fields a deleted redemption's card is reset to: back in the rep's hand, unscratched, valueless, undecided. */
export function cardResetData(repSalesUserId: string) {
  return {
    status: 'HELD' as const,
    holderSalesUserId: repSalesUserId,
    redemptionId: null,
    slot: null,
    amountPaise: null,
    zoneKey: null,
    drawnAt: null,
    revealedAt: null,
    revealKey: null,
    approvalStatus: null,
    approvedById: null,
    approvedAt: null,
    approvalRemark: null,
    approvalSubRemark: null,
  };
}

/**
 * The draw to give back: per (zoneKey, amountPaise) the number of cards — decremented from ScratchDenomination.drawnCount
 * and ScratchZoneDraw.count under the club's denomination lock.
 */
export function drawToUndo(cards: Array<{ amountPaise: bigint | null; zoneKey: string | null }>, fallbackZone: string): Array<{ zoneKey: string; amountPaise: bigint; count: number }> {
  const m = new Map<string, { zoneKey: string; amountPaise: bigint; count: number }>();
  for (const c of cards) {
    if (c.amountPaise == null) continue;
    const zoneKey = c.zoneKey ?? fallbackZone;
    const k = `${zoneKey}|${c.amountPaise}`;
    const cur = m.get(k) ?? { zoneKey, amountPaise: c.amountPaise, count: 0 };
    cur.count += 1;
    m.set(k, cur);
  }
  return [...m.values()];
}

/** The outlet's OTHER live redemptions (the one leaving excluded): how many, their largest cumulative cases, their cards. */
export interface RemainingRedemptions {
  count: number;
  maxCasesAfterCents: number | null;
  cards: number;
}

/**
 * The outlet after one of its redemptions leaves it (delete, or moved to another outlet) — ORDER-INDEPENDENT (audit
 * 2026-12-15): rebuilt from what remains, never by subtracting deltas.
 *  - no live redemption remains ⇒ cumulative cases 0, cards 0, club / bound mobile cleared (and the UPI its link gave);
 *  - else ⇒ cases = the LARGEST casesAfter among the remaining live redemptions (cases are cumulative), cards = their sum.
 */
export function outletAfterRemoval(remaining: RemainingRedemptions): { casesCents: number; cardsIssued: number; resetBinding: boolean } {
  if (remaining.count === 0) return { casesCents: 0, cardsIssued: 0, resetBinding: true };
  return { casesCents: Math.max(0, remaining.maxCasesAfterCents ?? 0), cardsIssued: Math.max(0, remaining.cards), resetBinding: false };
}

/** Advisory keys of an edit / delete: the outlet(s) + mobile(s) involved, the redeem submit's own key shapes, sorted. */
export function adminLockKeys(campaignId: string, outletKeys: string[], mobiles: string[], extra: string[] = []): string[] {
  const keys = new Set<string>();
  for (const k of outletKeys) if (k) keys.add(`scratch:o:${campaignId}:${k}`);
  for (const m of mobiles) if (m) keys.add(`scratch:m:${campaignId}:${m}`);
  for (const e of extra) if (e) keys.add(e);
  return [...keys].sort();
}
