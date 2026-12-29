/**
 * Spin-the-Wheel — delivery rules that sit on top of core/transitions.ts and core/stock.ts (SPIN-WHEEL-MODULE-PLAN.md §14.4,
 * §15). Pure. The single step, the upload preview and the upload confirm all decide through these.
 */
import type { SpinClaimStatus, SpinDispatch, SpinFailedParcel, SpinFulfilmentStatus, SpinWin } from '@prisma/client';
import { istDateKey } from '../../common/ist-date';
import { checkFulfilmentStep, checkReplacementUnit, refuse, type PrizeStock, type ReservedChange, type RuleCheck } from '../core';

export const COURIER_MAX = 100;
export const TRACKING_MAX = 100;
export const NOTE_MAX = 500;

/** "2027-01-05" → the instant that India day starts; null when there is no such day. */
export function dayStart(day: string): Date | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return null;
  const d = new Date(`${day}T00:00:00+05:30`);
  return !Number.isNaN(d.getTime()) && istDateKey(d) === day ? d : null;
}

/** "2027-01-05" → "05-01-2027". */
export const shownDay = (day: string): string => day.split('-').reverse().join('-');

/** Null = fine. Days are India calendar days. */
function dayFault(what: string, day: string, now: Date, notBefore: { at: Date; event: string }): string | null {
  if (!dayStart(day)) return `${what} is not a real date.`;
  if (day > istDateKey(now)) return `${what} cannot be in the future.`;
  const first = istDateKey(notBefore.at);
  return day < first ? `${what} cannot be before ${notBefore.event} (${shownDay(first)}).` : null;
}

type WinIn = Pick<SpinWin, 'claimStatus' | 'fulfilmentStatus' | 'wonAt' | 'prizeId' | 'claimantName' | 'address'>;
type ParcelIn = Pick<SpinDispatch, 'dispatchedAt' | 'outcomeAt' | 'failedParcel'>;

export const dispatchActionOf = (status: SpinFulfilmentStatus): 'DISPATCH' | 'RESEND' => (status === 'FAILED' ? 'RESEND' : 'DISPATCH');

/** First sending, or sending again. `prizes` (the tier's) and `unchosen` are read only when a lost parcel needs another unit. */
export function checkDispatch(x: {
  win: WinIn;
  latest: ParcelIn | null;
  taxRecorded: boolean;
  courier: string;
  on: string;
  now: Date;
  prizes: readonly PrizeStock[];
  unchosen: number;
}): RuleCheck<{ isReplacement: boolean; changes: ReservedChange[] }> {
  const { win, latest } = x;
  const step = checkFulfilmentStep({ action: dispatchActionOf(win.fulfilmentStatus), ...win, failedParcel: latest?.failedParcel ?? null, taxRecorded: x.taxRecorded });
  const reasons = step.ok ? [] : [...step.reasons];
  if (!x.courier) reasons.push('Enter the courier.');
  const after = latest?.outcomeAt && latest.outcomeAt > win.wonAt ? { at: latest.outcomeAt, event: 'the last parcel failed' } : { at: win.wonAt, event: 'the outlet won' };
  const day = dayFault('The day it was sent', x.on, x.now, after);
  if (day) reasons.push(day);
  if (step.ok && (!win.prizeId || !win.claimantName?.trim() || !win.address?.trim())) reasons.push("The winner's name or address is missing.");
  const isReplacement = step.ok && step.needsNewUnit;
  let changes: ReservedChange[] = [];
  if (isReplacement && win.prizeId) {
    const unit = checkReplacementUnit({ prizes: x.prizes, prizeId: win.prizeId, unchosen: x.unchosen });
    if (unit.ok) changes = unit.changes;
    else reasons.push(...unit.reasons);
  }
  return reasons.length ? { ok: false, reasons } : { ok: true, warnings: [], isReplacement, changes };
}

export function checkOutcome(x: { win: WinIn; latest: ParcelIn | null; outcome: 'DELIVERED' | 'FAILED'; on: string; note: string | null; now: Date }): RuleCheck {
  const { win, latest } = x;
  const step = checkFulfilmentStep({ action: x.outcome === 'DELIVERED' ? 'MARK_DELIVERED' : 'MARK_FAILED', ...win, failedParcel: latest?.failedParcel ?? null, taxRecorded: true });
  const reasons = step.ok ? [] : [...step.reasons];
  if (x.outcome === 'FAILED' && !x.note) reasons.push('Write a note that says why the delivery failed.');
  const day = latest && dayFault('The outcome date', x.on, x.now, { at: latest.dispatchedAt, event: 'the parcel was sent' });
  if (day) reasons.push(day);
  return reasons.length ? { ok: false, reasons } : { ok: true, warnings: [] };
}

/**
 * Is a row of an outcome file about the claim's latest parcel? A gift that was sent again has more than one, and an old file must
 * not decide about the newer one. `parcelNo` undefined = the file has no such column.
 */
export function checkSameParcel(row: { parcelNo?: number | null; tracking: string | null; sentOn: string | null }, latest: Pick<SpinDispatch, 'attemptNo' | 'trackingNumber' | 'dispatchedAt'>): string[] {
  const again = 'Download the file again.';
  const numbered = row.parcelNo !== undefined;
  const reasons: string[] = [];
  if (row.parcelNo === null) reasons.push(`The Parcel number is missing or is not a number. ${again}`);
  else if (numbered && row.parcelNo !== latest.attemptNo) return [`This row is about parcel ${row.parcelNo}, but the latest parcel of this claim is parcel ${latest.attemptNo}. ${again}`];
  if (numbered ? row.tracking && row.tracking !== latest.trackingNumber : row.tracking !== latest.trackingNumber) {
    reasons.push(`The latest parcel of this claim has tracking number ${latest.trackingNumber ?? '(none)'}, not ${row.tracking ?? '(none)'}. ${again}`);
  }
  if (numbered) return reasons;
  const sentOn = istDateKey(latest.dispatchedAt);
  if (row.sentOn !== sentOn) reasons.push(`The latest parcel of this claim was sent on ${shownDay(sentOn)}, not ${row.sentOn ? shownDay(row.sentOn) : '(empty)'}. ${again}`);
  if (!reasons.length && !row.tracking && latest.attemptNo > 1) reasons.push(`This gift was sent more than once, and the row does not show which parcel it means. ${again}`);
  return reasons;
}

/** Correct the courier or tracking number. `isLatest` = it is the claim's newest parcel. Also used for `allowed.editParcel`. */
export function checkEditParcel(x: { claimStatus: SpinClaimStatus; isLatest: boolean }): RuleCheck {
  if (!x.isLatest) return refuse('Only the latest parcel can be corrected.');
  if (x.claimStatus === 'CANCELLED') return refuse('This claim was cancelled.');
  return { ok: true, warnings: [] };
}

/** Undoes a wrong outcome. After "returned" or "lost" it is refused: stock or a cancel may already depend on that. */
export function checkUndoOutcome(w: { fulfilmentStatus: SpinFulfilmentStatus; failedParcel: SpinFailedParcel | null }): RuleCheck {
  if (w.fulfilmentStatus !== 'DELIVERED' && w.fulfilmentStatus !== 'FAILED') return refuse('There is no outcome to undo.');
  if (w.failedParcel != null) return refuse(`It is already recorded that this parcel ${w.failedParcel === 'LOST' ? 'is lost' : 'came back'}, so its outcome can no longer be undone.`);
  return { ok: true, warnings: [] };
}
