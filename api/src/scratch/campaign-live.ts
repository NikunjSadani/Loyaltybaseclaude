/**
 * "Campaign live" predicate (SCRATCH-CARD-MODULE-DESIGN.md §4.4) — TENANT-SCOPED.
 *
 *   live = features.scratchCards && redemptionOn && startsAt ≤ now ≤ endsAt
 *
 * Used by send-otp, submit, resend, link rotation, allocation + retrieval (OQ-14), every public write, the public
 * reveal and the public GET. The tenant flag is part of it so switching the module off stops outlet links at once.
 * NOT used by approvals / payouts / UPI correction / 194R / reports (OQ-9) — those only need ScratchFeatureGuard.
 *
 * `campaignLiveState` names the reason so callers can refuse LOUDLY with `CAMPAIGN_LIVE_MESSAGES[state]`.
 */

export interface CampaignLiveFields {
  redemptionOn: boolean;
  startsAt: Date;
  endsAt: Date;
}

export type CampaignLiveState = 'LIVE' | 'MODULE_OFF' | 'SWITCHED_OFF' | 'NOT_STARTED' | 'ENDED';

export const CAMPAIGN_LIVE_MESSAGES: Record<Exclude<CampaignLiveState, 'LIVE'>, string> = {
  MODULE_OFF: 'Scratch cards are switched off for this brand.',
  SWITCHED_OFF: 'This campaign is switched off.',
  NOT_STARTED: 'This campaign has not started yet.',
  ENDED: 'This campaign has ended.',
};

/** Reads the two scratch flags from a raw `clients.features` blob — only an explicit boolean `true` counts. */
export function scratchFlagsOf(features: unknown): { scratchCards: boolean; scratchOnly: boolean } {
  const f = features && typeof features === 'object' && !Array.isArray(features) ? (features as Record<string, unknown>) : {};
  return { scratchCards: f.scratchCards === true, scratchOnly: f.scratchOnly === true };
}

export function campaignLiveState(
  campaign: CampaignLiveFields,
  features: unknown,
  now: Date = new Date(),
): CampaignLiveState {
  if (!scratchFlagsOf(features).scratchCards) return 'MODULE_OFF';
  if (!campaign.redemptionOn) return 'SWITCHED_OFF';
  const t = now.getTime();
  if (t < campaign.startsAt.getTime()) return 'NOT_STARTED';
  if (t > campaign.endsAt.getTime()) return 'ENDED';
  return 'LIVE';
}

export function isCampaignLive(campaign: CampaignLiveFields, features: unknown, now: Date = new Date()): boolean {
  return campaignLiveState(campaign, features, now) === 'LIVE';
}
