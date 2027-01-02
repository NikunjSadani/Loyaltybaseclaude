/**
 * Spin-the-Wheel — everything that must be in place before a campaign goes live or resumes
 * (SPIN-WHEEL-MODULE-PLAN.md §7.3, §10). Returns EVERY gap in plain words; an empty list = ready.
 */
import type { SpinCampaignTimes } from './campaign-state';
import { endIsAhead } from './campaign-state';
import { guaranteeHolds, tierStock, type PrizeStock } from './stock';

/** SpinCampaign.templates: message-template references by event. */
export interface SpinTemplates {
  otp?: string | null;
  claimSubmitted?: string | null;
  /** Phase 2; not needed to switch on. */
  sentBack?: string | null;
  /** Phase 2; not needed to switch on. */
  dispatched?: string | null;
}

const REQUIRED_TEMPLATES: ReadonlyArray<[keyof SpinTemplates, string]> = [
  ['otp', 'OTP'],
  ['claimSubmitted', 'claim submitted'],
];

export interface SwitchOnInput {
  campaign: SpinCampaignTimes & { terms: string | null; templates: SpinTemplates };
  tiers: ReadonlyArray<{ id: string; name: string }>;
  prizes: ReadonlyArray<PrizeStock & { tierId: string }>;
  rules: ReadonlyArray<{ tierId: string; zoneKey: string; cap: number }>;
  /** Each tier + zone that appears in the outlet list, once. */
  listPairs: ReadonlyArray<{ tierId: string; zoneKey: string; zoneName: string }>;
  /** Winners who have not chosen, by tier. Matters on resume; leave empty for a first switch-on. */
  unchosenByTier?: ReadonlyMap<string, number>;
  /** The edge proxy supplies a visitor IP we can trust (§10). */
  trustedVisitorIp: boolean;
  now: Date;
}

export function switchOnGaps(input: SwitchOnInput): string[] {
  const { campaign: c, now } = input;
  const gaps: string[] = [];

  if (c.closedAt != null) gaps.push('This campaign is closed.');
  if (c.startAt == null) gaps.push('Set a start date.');
  if (c.endAt == null) gaps.push('Set an end date.');
  else if (c.closedAt == null && !endIsAhead(c, now)) gaps.push('The end date has passed.');
  if (c.startAt != null && c.endAt != null && c.endAt.getTime() <= c.startAt.getTime()) gaps.push('The end must be after the start.');

  if (!c.terms?.trim()) gaps.push('Add the terms and conditions.');
  for (const [key, label] of REQUIRED_TEMPLATES) {
    if (!c.templates[key]?.trim()) gaps.push(`Add the "${label}" message template.`);
  }

  if (input.tiers.length === 0) gaps.push('Add at least one tier.');
  if (input.listPairs.length === 0) gaps.push('The outlet list is empty.');

  for (const tier of input.tiers) {
    const stock = tierStock(input.prizes.filter((p) => p.tierId === tier.id));
    const caps = input.rules.reduce((n, r) => (r.tierId === tier.id ? n + r.cap : n), 0);
    const unchosen = input.unchosenByTier?.get(tier.id) ?? 0;
    // A tier with no outlets and no cap can never give a gift, so it needs none.
    const used = caps > 0 || input.listPairs.some((p) => p.tierId === tier.id);
    if (used && stock.stock === 0) gaps.push(`Tier "${tier.name}" has no gift in stock.`);
    if (caps > stock.stock) gaps.push(`Tier "${tier.name}": the winner limits add up to ${caps}, but only ${stock.stock} gift(s) are in stock.`);
    if (!guaranteeHolds(stock.free, unchosen)) {
      gaps.push(`Tier "${tier.name}": ${unchosen} winner(s) have not chosen yet, but only ${stock.free} gift(s) are free.`);
    }
  }

  const ruled = new Set(input.rules.map((r) => pairKey(r.tierId, r.zoneKey)));
  const tierNames = new Map(input.tiers.map((t) => [t.id, t.name]));
  for (const p of input.listPairs) {
    if (!ruled.has(pairKey(p.tierId, p.zoneKey))) {
      gaps.push(`Set a win chance and winner limit for tier "${tierNames.get(p.tierId) ?? p.tierId}", zone "${p.zoneName}".`);
    }
  }

  if (!input.trustedVisitorIp) gaps.push("The visitor's IP address cannot be trusted on this site yet, so look-up limits would not work. Ask the technical team.");
  return gaps;
}

const pairKey = (tierId: string, zoneKey: string): string => JSON.stringify([tierId, zoneKey]);
