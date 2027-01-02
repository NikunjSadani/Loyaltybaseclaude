/**
 * Spin-the-Wheel — the win decision (SPIN-WHEEL-MODULE-PLAN.md §7.1, §14.3). Pure: every number must be read AFTER the
 * locks. Nothing in the result except WIN / LOSE may reach the browser, the client or sales.
 */
import type { SpinLossReason } from '@prisma/client';
import { cryptoRng, type DrawRng } from '../../scratch/draw/pick-denominations';
import { isCount } from './rule-check';
import { canAffordWin } from './stock';

/** 10000 basis points = 100%. */
export const FULL_CHANCE_BP = 10_000;

export interface SpinDrawInput {
  /** The entry already has a SpinWin row, whatever its status. */
  alreadyWon: boolean;
  /** SpinEntry.winChanceBp: null = use the rule. 0 is a real 0. */
  ownChanceBp: number | null;
  /** SpinRule of the entry's tier + zone. */
  ruleChanceBp: number;
  cap: number;
  winners: number;
  /** `tierStock(prizes).free`. */
  free: number;
  /** Winners in the tier whose effective status is WON. */
  unchosen: number;
}

export type SpinDrawResult =
  | { result: 'WIN'; forcedLoss: false; lossReason: null; chanceBp: number }
  | { result: 'LOSE'; forcedLoss: boolean; lossReason: SpinLossReason; chanceBp: number };

export const isChanceBp = (bp: number): boolean => Number.isInteger(bp) && bp >= 0 && bp <= FULL_CHANCE_BP;

/** `rng` is for tests only; production uses node:crypto. */
export function decideSpin(input: SpinDrawInput, rng: DrawRng = cryptoRng): SpinDrawResult {
  const chanceBp = input.ownChanceBp ?? input.ruleChanceBp;
  if (!isChanceBp(chanceBp)) throw new Error(`Win chance ${chanceBp} is not between 0 and ${FULL_CHANCE_BP}`);
  if (![input.cap, input.winners, input.unchosen].every(isCount) || !Number.isInteger(input.free)) {
    throw new Error('Spin draw needs whole-number counts');
  }
  const lose = (lossReason: SpinLossReason): SpinDrawResult => ({
    result: 'LOSE',
    forcedLoss: lossReason === 'ALREADY_WON',
    lossReason,
    chanceBp,
  });
  if (input.alreadyWon) return lose('ALREADY_WON');
  if (input.winners >= input.cap) return lose('CAP_FULL');
  if (!canAffordWin(input.free, input.unchosen)) return lose('NO_STOCK');
  // randomInt is uniform on 0..9999: chance 0 can never win, chance 10000 always does.
  if (rng.randomInt(FULL_CHANCE_BP) >= chanceBp) return lose('CHANCE');
  return { result: 'WIN', forcedLoss: false, lossReason: null, chanceBp };
}
