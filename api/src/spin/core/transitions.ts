/**
 * Spin-the-Wheel — allowed claim and delivery steps (SPIN-WHEEL-MODULE-PLAN.md §8, §8.0, §14.4). Pure.
 * Pass the win row and clock read AFTER the locks. The STORED claim status goes in; the effective one is worked out here.
 *
 *   Claim:    WON → CHOSEN → SUBMITTED → CHECKED; SENT_BACK; FORFEITED; CANCELLED
 *   Delivery: NOT_SENT → DISPATCHED → DELIVERED | FAILED → (returned / lost) → DISPATCHED
 */
import type { SpinClaimStatus, SpinFailedParcel, SpinFulfilmentStatus } from '@prisma/client';
import { effectiveCampaignState, isCampaignStopped, SPIN_CAMPAIGN_STATE_MESSAGES, type SpinCampaignTimes } from './campaign-state';
import { effectiveClaimStatus } from './claim-status';
import { refuse, type RuleCheck, type RuleRefusal } from './rule-check';

/** 'address' covers address, city, state and pincode. */
export type SpinDetailField = 'name' | 'address' | 'panNumber' | 'panImage' | 'otherImage';
/** Changing one of these after CHECKED sends the claim back to SUBMITTED. */
const RECHECK_FIELDS: readonly SpinDetailField[] = ['name', 'panNumber', 'panImage', 'otherImage'];

/** The four things a complete claim needs. */
export interface SpinClaimDetails {
  claimantName: string | null;
  address: string | null;
  panNumber: string | null;
  panImageKey: string | null;
}

/** Plain names of what is missing; empty = complete. */
export function missingClaimDetails(d: SpinClaimDetails): string[] {
  const missing: string[] = [];
  if (!d.claimantName?.trim()) missing.push('name');
  if (!d.address?.trim()) missing.push('address');
  if (!d.panNumber?.trim()) missing.push('PAN number');
  if (!d.panImageKey?.trim()) missing.push('PAN card photo');
  return missing;
}

interface ClaimBase {
  claimStatus: SpinClaimStatus;
  fulfilmentStatus: SpinFulfilmentStatus;
  campaign: SpinCampaignTimes;
  now: Date;
}

export type SpinClaimStep = ClaimBase &
  (
    | { action: 'OUTLET_CHOOSE'; wheelOn: boolean; spinsRemaining: number }
    /** `details` = as they will be after this save. */
    | { action: 'OUTLET_SUBMIT'; wheelOn: boolean; details: SpinClaimDetails }
    | { action: 'GIFSY_EDIT'; details: SpinClaimDetails; changed: readonly SpinDetailField[]; reason: string }
    | { action: 'GIFSY_CHECK'; details: SpinClaimDetails }
    | { action: 'GIFSY_SEND_BACK'; reason: string }
    /** `failedParcel` of the latest dispatch, null when none or not known yet. */
    | { action: 'GIFSY_CANCEL'; reason: string; failedParcel: SpinFailedParcel | null }
  );

export type SpinClaimOutcome = RuleCheck<{
  next: SpinClaimStatus;
  /** The gift's `reserved` must go down by one in the same transaction. */
  releasesUnit: boolean;
}>;

const FINAL_MESSAGES: Partial<Record<SpinClaimStatus, string>> = {
  FORFEITED: 'This claim was forfeited because no gift was chosen before the campaign stopped.',
  CANCELLED: 'This claim was cancelled.',
};

export function checkClaimStep(s: SpinClaimStep): SpinClaimOutcome {
  const status = effectiveClaimStatus(s.claimStatus, s.campaign, s.now);
  const go = (next: SpinClaimStatus, warnings: string[] = [], releasesUnit = false): SpinClaimOutcome => ({
    ok: true,
    warnings,
    next,
    releasesUnit,
  });

  if (s.action === 'OUTLET_CHOOSE' || s.action === 'OUTLET_SUBMIT') {
    const state = effectiveCampaignState(s.campaign, s.wheelOn, s.now);
    if (state !== 'LIVE') return refuse(SPIN_CAMPAIGN_STATE_MESSAGES[state]);
  }
  const final = FINAL_MESSAGES[status];
  if (final) return refuse(final);

  switch (s.action) {
    case 'OUTLET_CHOOSE':
      if (status !== 'WON' && status !== 'CHOSEN') return refuse('The gift cannot be changed after the details were submitted.');
      if (s.spinsRemaining > 0) return refuse('Complete your remaining spins to choose your gift.');
      return go('CHOSEN');

    case 'OUTLET_SUBMIT':
      if (status === 'WON') return refuse('Choose a gift first.');
      if (status !== 'CHOSEN' && status !== 'SENT_BACK') return refuse('The details were already submitted.');
      return incomplete(s.details) ?? go('SUBMITTED');

    case 'GIFSY_EDIT': {
      if (status === 'WON') return refuse('The outlet has not chosen a gift yet.');
      if (!s.reason.trim()) return refuse('A reason is needed.');
      // Sent back by mistake: Gifsy may confirm complete details as they are. The caller must make sure that is meant.
      const confirms = status === 'SENT_BACK' && missingClaimDetails(s.details).length === 0;
      if (s.changed.length === 0 && !confirms) return refuse('Nothing was changed.');
      const warnings =
        s.changed.includes('address') && s.fulfilmentStatus !== 'NOT_SENT'
          ? ['A parcel was already sent. The new address applies only if the gift is sent again.']
          : [];
      if (status === 'CHOSEN' || status === 'SENT_BACK') {
        return go(missingClaimDetails(s.details).length === 0 ? 'SUBMITTED' : status, warnings);
      }
      // SUBMITTED / CHECKED must stay complete.
      const gap = incomplete(s.details);
      if (gap) return gap;
      return go(status === 'CHECKED' && s.changed.some((f) => RECHECK_FIELDS.includes(f)) ? 'SUBMITTED' : status, warnings);
    }

    case 'GIFSY_CHECK':
      if (status !== 'SUBMITTED') return refuse('Only submitted details can be marked as checked.');
      return incomplete(s.details) ?? go('CHECKED');

    case 'GIFSY_SEND_BACK':
      if (isCampaignStopped(s.campaign, s.now)) return refuse('The campaign has stopped, so the outlet can no longer correct details. Edit them here instead.');
      if (status !== 'SUBMITTED') return refuse('Only submitted details can be sent back.');
      if (s.fulfilmentStatus !== 'NOT_SENT') return refuse('A parcel was already sent. Edit the details here instead.');
      if (!s.reason.trim()) return refuse('A reason is needed.');
      return go('SENT_BACK');

    case 'GIFSY_CANCEL': {
      if (status === 'WON') return refuse('The outlet has not chosen a gift yet, so there is nothing to cancel.');
      if (!s.reason.trim()) return refuse('A reason is needed.');
      const cameBack = s.fulfilmentStatus === 'FAILED' && s.failedParcel === 'RETURNED';
      if (s.fulfilmentStatus !== 'NOT_SENT' && !cameBack) {
        return refuse('A claim can be cancelled only before the gift is sent, or after a failed parcel has come back.');
      }
      return go('CANCELLED', [], true);
    }
  }
}

function incomplete(d: SpinClaimDetails): RuleRefusal | null {
  const missing = missingClaimDetails(d);
  return missing.length ? refuse(`Still needed: ${missing.join(', ')}.`) : null;
}

/** Details changed after a parcel went out, so they must be checked again. */
export const recheckNeeded = (w: { claimStatus: SpinClaimStatus; fulfilmentStatus: SpinFulfilmentStatus }): boolean =>
  w.claimStatus === 'SUBMITTED' && w.fulfilmentStatus !== 'NOT_SENT';

export type SpinFulfilmentAction = 'DISPATCH' | 'RESEND' | 'MARK_DELIVERED' | 'MARK_FAILED' | 'MARK_RETURNED' | 'MARK_LOST';

export type SpinFulfilmentOutcome = RuleCheck<{
  next: SpinFulfilmentStatus;
  /** Re-send after a loss: also run `checkReplacementUnit` and raise `reserved`. */
  needsNewUnit: boolean;
  /** Raise SpinPrize.lostUnits by one (`reserved` stays). */
  marksUnitLost: boolean;
}>;

/** Works the same before and after the stop: a chosen gift is never forfeited. */
export function checkFulfilmentStep(s: {
  action: SpinFulfilmentAction;
  claimStatus: SpinClaimStatus;
  fulfilmentStatus: SpinFulfilmentStatus;
  /** Of the latest dispatch; null when none or not known yet. */
  failedParcel: SpinFailedParcel | null;
  /** SpinCampaign.taxRecordedAt is set (§8.2). */
  taxRecorded: boolean;
}): SpinFulfilmentOutcome {
  const go = (next: SpinFulfilmentStatus, needsNewUnit = false, marksUnitLost = false): SpinFulfilmentOutcome => ({
    ok: true,
    warnings: [],
    next,
    needsNewUnit,
    marksUnitLost,
  });

  switch (s.action) {
    case 'DISPATCH':
    case 'RESEND': {
      const reasons: string[] = [];
      if (s.claimStatus !== 'CHECKED') reasons.push('The details must be checked before a gift is sent.');
      if (!s.taxRecorded) reasons.push("The campaign's tax decision must be recorded before a gift is sent.");
      if (s.action === 'DISPATCH' && s.fulfilmentStatus !== 'NOT_SENT') reasons.push('This gift was already sent.');
      if (s.action === 'RESEND') {
        if (s.fulfilmentStatus !== 'FAILED') reasons.push('Only a failed parcel can be sent again.');
        else if (s.failedParcel == null) reasons.push('First record if the failed parcel came back or is lost.');
      }
      return reasons.length ? refuse(...reasons) : go('DISPATCHED', s.action === 'RESEND' && s.failedParcel === 'LOST');
    }
    case 'MARK_DELIVERED':
    case 'MARK_FAILED':
      if (s.fulfilmentStatus !== 'DISPATCHED') return refuse('There is no parcel on its way.');
      return go(s.action === 'MARK_DELIVERED' ? 'DELIVERED' : 'FAILED');
    case 'MARK_RETURNED':
    case 'MARK_LOST':
      if (s.fulfilmentStatus !== 'FAILED') return refuse('You can record that a parcel came back or is lost only after it failed.');
      if (s.failedParcel != null) return refuse(`It is already recorded that this parcel ${s.failedParcel === 'LOST' ? 'is lost' : 'came back'}.`);
      return go('FAILED', false, s.action === 'MARK_LOST');
  }
}
