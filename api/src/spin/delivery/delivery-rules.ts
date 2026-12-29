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
  const day = dayFault('The dispatch date', x.on, x.now, after);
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

/** Correct the courier or tracking number. `isLatest` = it is the claim's newest parcel. Also used for `allowed.editParcel`. */
export function checkEditParcel(x: { claimStatus: SpinClaimStatus; isLatest: boolean }): RuleCheck {
  if (!x.isLatest) return refuse('Only the latest parcel can be corrected.');
  if (x.claimStatus === 'CANCELLED') return refuse('This win was cancelled.');
  return { ok: true, warnings: [] };
}

/** Takes a wrong outcome back. After "returned" or "lost" it is refused: stock or a cancel may already depend on that. */
export function checkUndoOutcome(w: { fulfilmentStatus: SpinFulfilmentStatus; failedParcel: SpinFailedParcel | null }): RuleCheck {
  if (w.fulfilmentStatus !== 'DELIVERED' && w.fulfilmentStatus !== 'FAILED') return refuse('There is no delivery outcome to take back.');
  if (w.failedParcel != null) return refuse(`This parcel was already marked as ${w.failedParcel.toLowerCase()}, so its outcome can no longer be taken back.`);
  return { ok: true, warnings: [] };
}
