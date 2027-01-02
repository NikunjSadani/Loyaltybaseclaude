/**
 * "Campaign live" predicate (SCRATCH-CARD-MODULE-DESIGN.md §4.4) — TENANT-SCOPED.
 *
 *   live = features.scratchCards && redemptionOn && startsAt ≤ now ≤ endsAt
 *
 * Used by send-otp, submit, resend, link rotation, the SALES TEAM's allocation + retrieval (OQ-14), every public write, the public
 * reveal and the public GET. The tenant flag is part of it so switching the module off stops outlet links at once.
 * NOT used by approvals / payouts / UPI correction / 194R / reports (OQ-9) — those only need ScratchFeatureGuard.
 *
 * Head office / Gifsy may allocate + retrieve while it is off / not started too — `allocationClosedState` below (owner 2026-12-24).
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

/**
 * Reads the two Spin-the-Wheel flags (SPIN-WHEEL-MODULE-PLAN.md §9 P1) with the same strict rule. Kept separate from
 * `scratchFlagsOf` so everything that reads the scratch flags is unchanged.
 */
export function spinFlagsOf(features: unknown): { spinWheel: boolean; spinOnly: boolean } {
  const f = features && typeof features === 'object' && !Array.isArray(features) ? (features as Record<string, unknown>) : {};
  return { spinWheel: f.spinWheel === true, spinOnly: f.spinOnly === true };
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

/**
 * Why cards cannot be allocated / retrieved right now, or null = open. ⚠️ PLATFORM-WIDE rule, owner 2026-12-24 (changes
 * OQ-14): POOL operators (head office / assumed Gifsy) may move cards while the campaign is SWITCHED OFF or has NOT
 * STARTED (before launch, or after a later switch-off); everyone else needs it LIVE. ENDED stays closed for all — also when
 * the campaign is switched off as well (`campaignLiveState` reports the switch first, so the end date is checked here).
 */
export function allocationClosedState(
  actorKind: 'SALES' | 'ZONAL' | 'POOL' | 'READ',
  campaign: CampaignLiveFields,
  features: unknown,
  now: Date = new Date(),
): Exclude<CampaignLiveState, 'LIVE'> | null {
  const state = campaignLiveState(campaign, features, now);
  if (state === 'LIVE') return null;
  if (actorKind !== 'POOL' || state === 'MODULE_OFF') return state;
  return now.getTime() > campaign.endsAt.getTime() ? 'ENDED' : null;
}
