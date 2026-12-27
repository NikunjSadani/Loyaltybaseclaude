/**
 * Spin-the-Wheel — what a Gifsy admin should know before switching on, ending earlier or closing (SPIN-WHEEL-MODULE-PLAN.md
 * §7.3). Pure. For information: nothing here blocks an action (core/switch-on.ts does).
 */
import { tierStock, type PrizeStock } from '../core';

/** One tier + zone of the outlet list. */
export interface FactPair {
  tierId: string;
  zoneKey: string;
  outlets: number;
  spinsTotal: number;
  /** Outlets that have not won; of these: with their own chance above 0, and without an own chance. The rest has an own 0. */
  open: number;
  openOwn: number;
  openByRule: number;
  /** The same two, counting only outlets with a spin left. */
  ableOwn: number;
  ableByRule: number;
}

export interface FactsInput {
  stopped: boolean;
  tiers: ReadonlyArray<{ id: string; name: string }>;
  rules: ReadonlyArray<{ tierId: string; zoneKey: string; zoneName: string; winChanceBp: number; cap: number; winners: number }>;
  prizes: ReadonlyArray<PrizeStock & { tierId: string }>;
  pairs: readonly FactPair[];
  unchosenByTier: ReadonlyMap<string, number>;
  chosenNotSubmitted: number;
}

export interface SpinRunFacts {
  outlets: number;
  spinsTotal: number;
  /** The most outlets that could still win from now on. Never more than caps, gifts and outlets with a chance and a spin allow. */
  maxWinners: number;
  /** Units of active gifts that nobody has taken. Some may be waiting for winners who have not chosen. */
  freeGifts: number;
  /** Outlets that have not won and cannot win as things are set now. One reason per tier + zone. */
  unwinnable: { tierName: string; zoneName: string; outlets: number; why: 'CHANCE_ZERO' | 'CAP_ZERO' | 'NO_GIFT' }[];
  /** Winners who chose a gift and never sent details. After the stop they no longer can. */
  chosenNotSubmitted: number;
}

const add = (ns: number[]): number => ns.reduce((a, b) => a + b, 0);

export function runFacts(x: FactsInput): SpinRunFacts {
  const pairOf = new Map(x.pairs.map((p) => [JSON.stringify([p.tierId, p.zoneKey]), p]));
  const unwinnable: SpinRunFacts['unwinnable'] = [];
  let maxWinners = 0;
  let freeGifts = 0;
  for (const tier of x.tiers) {
    const { free } = tierStock(x.prizes.filter((p) => p.tierId === tier.id));
    freeGifts += free;
    // Every winner who has not chosen keeps a gift waiting (core/stock.ts).
    const gifts = Math.max(0, free - (x.unchosenByTier.get(tier.id) ?? 0));
    let inTier = 0;
    for (const rule of x.rules) {
      const p = rule.tierId === tier.id ? pairOf.get(JSON.stringify([tier.id, rule.zoneKey])) : undefined;
      if (!p) continue;
      inTier += Math.max(0, Math.min(rule.cap - rule.winners, p.ableOwn + (rule.winChanceBp > 0 ? p.ableByRule : 0)));
      // A zone that gave all the wins of its cap has finished: that is no mistake.
      if (p.open === 0 || (rule.cap > 0 && rule.winners >= rule.cap)) continue;
      const noChance = rule.winChanceBp === 0 ? p.open - p.openOwn : p.openOwn + p.openByRule === 0 ? p.open : 0;
      const [why, outlets] = rule.cap === 0 ? (['CAP_ZERO', p.open] as const) : gifts === 0 ? (['NO_GIFT', p.open] as const) : (['CHANCE_ZERO', noChance] as const);
      if (outlets > 0) unwinnable.push({ tierName: tier.name, zoneName: rule.zoneName, outlets, why });
    }
    maxWinners += Math.min(gifts, inTier);
  }
  return {
    outlets: add(x.pairs.map((p) => p.outlets)),
    spinsTotal: add(x.pairs.map((p) => p.spinsTotal)),
    maxWinners: x.stopped ? 0 : maxWinners,
    freeGifts,
    unwinnable: x.stopped ? [] : unwinnable,
    chosenNotSubmitted: x.chosenNotSubmitted,
  };
}
