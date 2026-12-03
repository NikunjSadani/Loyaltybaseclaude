/**
 * Scratch cards — 194R recorder pure rules (WP-B5b; SCRATCH-CARD-MODULE-DESIGN.md §6A.2, §6A.3, §6A.6). TENANT-SCOPED.
 * No DB access here: payee / PAN resolution of one card from its portal matches (same rules as the register's own
 * upload, `off-portal-payments.service.ts` analyse()), the narration tag, the per-card 194R status and the plain-words
 * notes shown in the payout-import preview / result and on the payments screen.
 */
import { formatDateIST } from '../../common/ist-date';
import { formatINR } from '../../common/money';
import { isNoPanCell, normalisePan } from '../../tds/tds-194r.shared';
import type { PortalOutletMatch } from '../../off-portal-payments/off-portal-payments.service';

const plural = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString('en-IN')} ${n === 1 ? one : many}`;

/** Flags every scratch register row carries (labelled in the register — OFF_PORTAL_SYSTEM_FLAG_LABEL). */
export const SCRATCH_ROW_FLAGS = ['SCRATCH_PRIZE', 'TDS_METHOD_PENDING'] as const;

/** The register upload's `fileName` for a scratch import (≤ 255, the column has no other limit in practice). */
export function scratchUploadFileName(campaignCode: string, importFileName: string): string {
  return `scratch:${campaignCode}:${importFileName}`.slice(0, 255);
}

/** The narration tag M8 and the "one live row per card" backstop rely on — card number is always the 2nd word. */
export function scratchNarration(p: { cardNumber: string; ref: string; exportCode: string; utr: string }): string {
  return `SCRATCH ${p.cardNumber} · ${p.ref} · ${p.exportCode} · UTR ${p.utr}`.slice(0, 500);
}

/** The register's own wording for an ambiguous outlet code (codes differing only in case) — the confirm is refused. */
export function ambiguousOutletText(outletCode: string, matches: number): string {
  return `Outlet ID "${outletCode}" matches ${matches} portal outlets that differ only in upper / lower case — fix the outlet codes first`;
}

export interface ScratchPayeeResolution {
  onPortal: boolean;
  /** The portal's spelling when on the portal, else the scratch outlet code. */
  outletCode: string;
  portalPan: string | null;
  panNumber: string | null;
  /** Resolution flags (register categories): NEW_PAYEE / PORTAL_PAN_USED / NO_PAN. */
  flags: Array<'NEW_PAYEE' | 'PORTAL_PAN_USED' | 'NO_PAN'>;
}

/**
 * §6A.2 for ONE card: 0 portal matches ⇒ not on the portal (NEW_PAYEE, no PAN); 1 ⇒ on the portal, the portal owner's
 * PAN unless it is a "no PAN" cell (PORTAL_PAN_USED); no PAN ⇒ NO_PAN. Scratch collects no PAN (filePan = null), so
 * panNumber = portalPan. > 1 match ⇒ `{ ambiguous }` (the caller refuses the whole confirm).
 */
export function resolveScratchPayee(outletCode: string, matches: PortalOutletMatch[]): ScratchPayeeResolution | { ambiguous: string } {
  if (matches.length > 1) return { ambiguous: ambiguousOutletText(outletCode, matches.length) };
  const o = matches[0] ?? null;
  const portalPan = o?.partner && !isNoPanCell(o.partner.panNumber) ? normalisePan(o.partner.panNumber!) : null;
  const flags: ScratchPayeeResolution['flags'] = [];
  if (!o) flags.push('NEW_PAYEE');
  if (portalPan) flags.push('PORTAL_PAN_USED');
  else flags.push('NO_PAN');
  return { onPortal: !!o, outletCode: o?.outletCode ?? outletCode, portalPan, panNumber: portalPan, flags };
}

// ── per-card 194R status (payments screen + history report) ───────────────────────────────────────────────────────

export type ScratchTdsStatus = 'NOT_PAID' | 'RECORDED' | 'VOIDED' | 'ALREADY_VOIDED' | 'VOIDED_OUTSIDE' | 'PAID_NOT_RECORDED' | 'LIVE_NOT_PAID';

export const SCRATCH_TDS_STATUS_TEXT: Record<ScratchTdsStatus, string> = {
  NOT_PAID: 'Not yet paid',
  RECORDED: 'Recorded in Off-portal payments (TDS method not yet recorded)',
  VOIDED: 'Voided (bank return)',
  ALREADY_VOIDED: 'Already voided in the register (bank return)',
  VOIDED_OUTSIDE: '194R row voided outside scratch — the card is still paid',
  PAID_NOT_RECORDED: 'Paid but NOT recorded in Off-portal payments (paid before 194R recording) — record it by hand',
  LIVE_NOT_PAID: '194R row is live but the card is not paid — check Off-portal payments',
};

/**
 * One card's 194R state from its own columns + a read-time look at its register row (§6A.6): the live row voided in the
 * register while the card is still PAID = VOIDED_OUTSIDE (OQ-18 A: flagged, fixed by hand). `lastVoidKind` = the
 * card's latest VOIDED / ALREADY_VOIDED event.
 */
export function scratchTdsStatusOf(c: {
  payoutStatus: string;
  offPortalPaymentId: string | null;
  registerVoidedAt: Date | null;
  tdsVoidedAt: Date | null;
  lastVoidKind: string | null;
}): ScratchTdsStatus {
  if (c.payoutStatus === 'PAID') {
    if (!c.offPortalPaymentId) return 'PAID_NOT_RECORDED';
    return c.registerVoidedAt ? 'VOIDED_OUTSIDE' : 'RECORDED';
  }
  if (c.offPortalPaymentId) return 'LIVE_NOT_PAID';
  if (c.tdsVoidedAt) return c.lastVoidKind === 'ALREADY_VOIDED' ? 'ALREADY_VOIDED' : 'VOIDED';
  return 'NOT_PAID';
}

export const voidedOutsideText = (n: number) => `194R row voided outside scratch: ${n.toLocaleString('en-IN')}`;

// ── notes (preview / result) ─────────────────────────────────────────────────────────────────────────────────────

/** M8 wording — a bank return whose register row an admin already voided in Off-portal payments. */
export function alreadyVoidedText(cardNumber: string, a: { voidedAt: Date | string; by: string; reason: string | null }): string {
  const at = typeof a.voidedAt === 'string' ? new Date(a.voidedAt) : a.voidedAt;
  return `${cardNumber}: 194R row already voided in the register on ${formatDateIST(at)} by ${a.by} (${a.reason?.trim() || 'no reason given'}) — nothing more to void`;
}

/** §6A.6 Loudness — the preview's headline 194R line. */
export function previewHeadline(p: { paid: number; paidPaise: bigint; toVoid: number; alreadyVoided: number }): string {
  return (
    `194R: ${plural(p.paid, 'prize')} (${formatINR(p.paidPaise)}) will be recorded in Off-portal payments with TDS method not yet recorded; ` +
    `${plural(p.toVoid, 'register row')} will be voided; ${p.alreadyVoided.toLocaleString('en-IN')} already voided.`
  );
}

export const SCRATCH_CHECKS_NOT_RUN_NOTE =
  "The register's duplicate / paid-on-portal / legacy-TDS checks are not run for scratch prizes: each card is recorded once (by card number) and never paid through the portal.";

export function noRowToVoidText(n: number): string {
  return `${plural(n, 'bank-returned card')} ${n === 1 ? 'has' : 'have'} no 194R row to void (paid before 194R recording) — nothing is voided for ${n === 1 ? 'it' : 'them'}.`;
}

export function panSummaryText(p: { withPan: number; noPan: number; notOnPortal: number }): string {
  const parts = [`${plural(p.withPan, 'prize')} under the outlet owner's portal PAN`, `${plural(p.noPan, 'prize')} with no PAN (no-PAN rate)`];
  if (p.notOnPortal) parts.push(`${plural(p.notOnPortal, 'prize')} to outlets not on the portal (added as off-portal payees)`);
  return `194R payee: ${parts.join('; ')}.`;
}

export function recordedResultText(n: number, paise: bigint): string {
  return `194R: ${plural(n, 'prize')} (${formatINR(paise)}) recorded in Off-portal payments with TDS method not yet recorded.`;
}

export function voidedResultText(n: number): string {
  return `194R: ${plural(n, 'register row')} voided for the bank returns.`;
}
