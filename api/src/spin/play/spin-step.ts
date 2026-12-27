import type { SpinClaimStatus } from '@prisma/client';
import { effectiveClaimStatus, type SpinStopTimes } from '../core';

/**
 * What the outlet does next:
 *   SPIN · FINISHED (no win) · CHOOSE_GIFT · CLAIM (send or correct details; the gift can still change until the first
 *   submission) · THANK_YOU · CLOSED (the win was cancelled)
 */
export type SpinStep = 'SPIN' | 'FINISHED' | 'CHOOSE_GIFT' | 'CLAIM' | 'THANK_YOU' | 'CLOSED';

interface StepInput {
  spinsTotal: number;
  spinsUsed: number;
  campaign: SpinStopTimes;
  win: { claimStatus: SpinClaimStatus } | null;
}

/** THE only place that decides it, for the outlet's own page and for the outlet lists of both doors. */
export function stepOf(e: StepInput, now: Date): SpinStep {
  const status = e.win && effectiveClaimStatus(e.win.claimStatus, e.campaign, now);
  if (e.spinsUsed < e.spinsTotal && (!status || status === 'WON')) return 'SPIN';
  switch (status) {
    case null:
      return 'FINISHED';
    case 'WON':
      return 'CHOOSE_GIFT';
    case 'CHOSEN':
    case 'SENT_BACK':
      return 'CLAIM';
    case 'SUBMITTED':
    case 'CHECKED':
      return 'THANK_YOU';
    default:
      return 'CLOSED';
  }
}
