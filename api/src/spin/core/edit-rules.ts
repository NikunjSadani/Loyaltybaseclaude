/**
 * Spin-the-Wheel — what Gifsy may change, and when (SPIN-WHEEL-MODULE-PLAN.md §4.2, §7.3, §14.1). Pure; the caller holds the
 * campaign row FOR UPDATE and passes numbers read after the locks. Every refusal lists all reasons in plain words.
 *
 * "The tier's caps <= the tier's stock" is enforced while the campaign is neither a draft (setup may be done in any order;
 * `switchOnGaps` catches it) nor stopped (no more wins are possible).
 */
import { FULL_CHANCE_BP, isChanceBp } from './draw';
import { isCampaignStopped, type SpinCampaignTimes, type SpinStopTimes } from './campaign-state';
import { isCount, refuse, type RuleCheck } from './rule-check';
import { guaranteeHolds, tierStock, type PrizeStock } from './stock';

const capsMustFit = (c: SpinCampaignTimes, now: Date): boolean => c.status !== 'DRAFT' && !isCampaignStopped(c, now);

/** Change a cap, or add a tier + zone rule (`currentCap: null`, `winners: 0`). */
export function checkCapEdit(input: {
  campaign: SpinCampaignTimes;
  now: Date;
  currentCap: number | null;
  newCap: number;
  winners: number;
  /** Sum of the caps of the tier's OTHER zones. */
  otherCaps: number;
  /** All gifts of the tier. */
  prizes: readonly PrizeStock[];
}): RuleCheck {
  const { newCap, winners, currentCap } = input;
  if (!isCount(newCap)) return refuse('The winner limit must be a whole number, 0 or more.');
  if (newCap < winners) return refuse(`The winner limit cannot go below the ${winners} outlet(s) that have already won.`);
  const raising = currentCap == null || newCap > currentCap;
  const { stock } = tierStock(input.prizes);
  if (raising && capsMustFit(input.campaign, input.now) && input.otherCaps + newCap > stock) {
    return refuse(`The tier's winner limits would add up to ${input.otherCaps + newCap}, but the tier has only ${stock} gift(s) in stock.`);
  }
  return { ok: true, warnings: [] };
}

/** Change a gift's `stock` (units ever supplied). Raising it is always allowed. A retired gift does not count for the tier. */
export function checkStockEdit(input: {
  campaign: SpinCampaignTimes;
  now: Date;
  /** All gifts of the tier, including the one being changed. */
  prizes: readonly PrizeStock[];
  prizeId: string;
  newStock: number;
  /** Sum of all the tier's caps. */
  tierCaps: number;
  unchosen: number;
}): RuleCheck {
  const p = input.prizes.find((x) => x.id === input.prizeId);
  if (!p) return refuse('This gift was not found.');
  if (!isCount(input.newStock)) return refuse('Stock must be a whole number, 0 or more.');
  if (input.newStock < p.reserved) return refuse(`Stock cannot go below the ${p.reserved} unit(s) already taken by winners.`);
  if (input.newStock >= p.stock || p.retiredAt != null) return { ok: true, warnings: [] };
  return checkTierAfter(input, input.prizes.map((x) => (x.id === p.id ? { ...x, stock: input.newStock } : x)));
}

/** Retire a gift. Winners who already chose it keep it. */
export function checkRetireGift(input: {
  campaign: SpinCampaignTimes;
  now: Date;
  prizes: readonly PrizeStock[];
  prizeId: string;
  tierCaps: number;
  unchosen: number;
}): RuleCheck {
  const p = input.prizes.find((x) => x.id === input.prizeId);
  if (!p) return refuse('This gift was not found.');
  if (p.retiredAt != null) return refuse('This gift is already retired.');
  return checkTierAfter(input, input.prizes.filter((x) => x.id !== p.id));
}

function checkTierAfter(
  input: { campaign: SpinCampaignTimes; now: Date; tierCaps: number; unchosen: number },
  after: readonly PrizeStock[],
): RuleCheck {
  const { stock, free } = tierStock(after);
  const reasons: string[] = [];
  if (!isCampaignStopped(input.campaign, input.now) && !guaranteeHolds(free, input.unchosen)) {
    reasons.push(`${input.unchosen} winner(s) have not chosen a gift yet, but only ${free} free gift(s) would be left in this tier.`);
  }
  if (capsMustFit(input.campaign, input.now) && input.tierCaps > stock) {
    reasons.push(`The tier's winner limits add up to ${input.tierCaps}, but only ${stock} gift(s) would be left in stock. Lower the winner limits first.`);
  }
  return reasons.length ? refuse(...reasons) : { ok: true, warnings: [] };
}

/** A win chance for a rule or an outlet. Null is allowed for an outlet only (= use the rule). */
export function checkChance(bp: number): RuleCheck {
  if (!isChanceBp(bp)) return refuse('The win chance must be between 0% and 100%, with at most 2 decimals.');
  return { ok: true, warnings: bp === FULL_CHANCE_BP ? ['A 100% chance means every spin wins while gifts and the winner limit last.'] : [] };
}

/**
 * Change the start or end. `shortens` = the end moves earlier: show the Close warning and forfeit count, and ask to confirm.
 * After the stop every date change is refused. A draft whose end has passed is not stopped, so it can get new dates.
 */
export function checkDatesEdit(input: {
  campaign: SpinCampaignTimes;
  newStartAt: Date | null;
  newEndAt: Date | null;
  now: Date;
}): RuleCheck<{ shortens: boolean }> {
  const { campaign: c, newStartAt, newEndAt, now } = input;
  if (isCampaignStopped(c, now)) return refuse('This campaign has stopped. Its dates can no longer be changed.');
  const same = (a: Date | null, b: Date | null) => (a?.getTime() ?? null) === (b?.getTime() ?? null);
  const reasons: string[] = [];
  const draft = c.status === 'DRAFT';
  if (!draft && (newStartAt == null || newEndAt == null)) reasons.push('A campaign that has been switched on needs a start and an end.');
  if (!draft && !same(newStartAt, c.startAt) && c.startAt != null && now.getTime() >= c.startAt.getTime()) {
    reasons.push('The campaign has already started, so its start cannot be changed.');
  }
  if (newEndAt != null && !same(newEndAt, c.endAt) && newEndAt.getTime() <= now.getTime()) reasons.push('The new end must be in the future.');
  if (newStartAt != null && newEndAt != null && newEndAt.getTime() <= newStartAt.getTime()) reasons.push('The end must be after the start.');
  if (reasons.length) return refuse(...reasons);
  return { ok: true, warnings: [], shortens: c.endAt != null && newEndAt != null && newEndAt.getTime() < c.endAt.getTime() };
}

/** "Add N" or "set total to N" spins. */
export function checkSpinsEdit(input: {
  campaign: SpinStopTimes;
  now: Date;
  mode: 'ADD' | 'SET';
  n: number;
  spinsTotal: number;
  spinsUsed: number;
  /** The entry has a SpinWin row, whatever its status. */
  hasWon: boolean;
}): RuleCheck<{ spinsTotal: number }> {
  if (isCampaignStopped(input.campaign, input.now)) return refuse('This campaign has stopped. Spins can no longer be changed.');
  const total = input.mode === 'ADD' ? input.spinsTotal + input.n : input.n;
  if (!isCount(input.n) || !isCount(total)) return refuse('Spins must be a whole number, 0 or more.');
  if (total < input.spinsUsed) return refuse(`Total spins cannot go below the ${input.spinsUsed} already used.`);
  if (total > input.spinsTotal && input.hasWon) return refuse('This outlet has already won, so spins cannot be added.');
  return { ok: true, warnings: [], spinsTotal: total };
}

/** Tier and zone are frozen after the first spin. */
export function checkTierZoneEdit(input: {
  spinsUsed: number;
  current: { tierId: string; zoneKey: string };
  next: { tierId: string; zoneKey: string };
}): RuleCheck {
  const changed = input.current.tierId !== input.next.tierId || input.current.zoneKey !== input.next.zoneKey;
  if (changed && input.spinsUsed > 0) return refuse('This outlet has already spun, so its tier and zone cannot be changed.');
  return { ok: true, warnings: [] };
}
