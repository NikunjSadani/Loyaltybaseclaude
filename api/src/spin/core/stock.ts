/**
 * Spin-the-Wheel — gift stock arithmetic (SPIN-WHEEL-MODULE-PLAN.md §7.2, §14.3). Pure; read the rows under the locks.
 *
 *   stock    = units ever supplied
 *   reserved = units taken by winners, including lost ones
 *   free     = sum(stock - reserved) over the tier's ACTIVE gifts
 *   unchosen = winners in the tier whose effective status is WON
 *
 * Guarantee while the campaign is not stopped: free >= unchosen. A winning spin needs free > unchosen.
 */
import { refuse, type RuleCheck } from './rule-check';

export interface PrizeStock {
  id: string;
  stock: number;
  reserved: number;
  retiredAt: Date | null;
}

export interface TierStock {
  stock: number;
  reserved: number;
  free: number;
}

export const freeUnits = (p: Pick<PrizeStock, 'stock' | 'reserved'>): number => p.stock - p.reserved;

/** Totals over the ACTIVE gifts among `prizes` (pass one tier's rows). Retired gifts count for nothing. */
export function tierStock(prizes: readonly PrizeStock[]): TierStock {
  const t: TierStock = { stock: 0, reserved: 0, free: 0 };
  for (const p of prizes) {
    if (p.retiredAt != null) continue;
    t.stock += p.stock;
    t.reserved += p.reserved;
    t.free += freeUnits(p);
  }
  return t;
}

/** May one more outlet win? */
export const canAffordWin = (free: number, unchosen: number): boolean => free > unchosen;

/** Does every winner who has not chosen still have a gift waiting? */
export const guaranteeHolds = (free: number, unchosen: number): boolean => free >= unchosen;

/** Change to SpinPrize.reserved. Apply all of them in the same transaction as the win. */
export interface ReservedChange {
  prizeId: string;
  delta: 1 | -1;
}

const GIFT_GONE = 'This gift is no longer available. Please choose another.';

function takeable(prizes: readonly PrizeStock[], prizeId: string): boolean {
  const p = prizes.find((x) => x.id === prizeId);
  return p != null && p.retiredAt == null && freeUnits(p) >= 1;
}

/**
 * First choice, or a change before submission (`currentPrizeId`). `unchosen` is the count read under the locks; on a
 * first choice it still includes this winner.
 *
 * A first choice uses one free unit AND one unchosen winner, so it can never break the guarantee. A change can: moving off
 * a RETIRED gift takes a free unit without giving one back, so that case is checked against the other winners.
 */
export function checkChooseUnit(input: {
  prizes: readonly PrizeStock[];
  prizeId: string;
  currentPrizeId: string | null;
  unchosen: number;
}): RuleCheck<{ changes: ReservedChange[] }> {
  const { prizes, prizeId, currentPrizeId } = input;
  if (currentPrizeId === prizeId) return { ok: true, warnings: [], changes: [] };
  if (!takeable(prizes, prizeId)) return refuse(GIFT_GONE);
  const changes: ReservedChange[] = [{ prizeId, delta: 1 }];
  if (currentPrizeId != null) {
    changes.push({ prizeId: currentPrizeId, delta: -1 });
    if (!guaranteeHolds(tierStock(applyChanges(prizes, changes)).free, input.unchosen)) return refuse(GIFT_GONE);
  }
  return { ok: true, warnings: [], changes };
}

/**
 * A lost parcel's re-send takes ANOTHER unit of the same gift, never one that an unchosen winner is counting on. A RETIRED gift
 * may be used: retiring only stops new choices, and this winner chose it before. Its units are nobody else's.
 */
export function checkReplacementUnit(input: {
  prizes: readonly PrizeStock[];
  prizeId: string;
  unchosen: number;
}): RuleCheck<{ changes: ReservedChange[] }> {
  const { prizes, prizeId, unchosen } = input;
  const gift = prizes.find((p) => p.id === prizeId);
  if (!gift || freeUnits(gift) < 1) return refuse('No free unit of this gift is left for a re-send. Add stock first.');
  const changes: ReservedChange[] = [{ prizeId, delta: 1 }];
  if (gift.retiredAt == null && !guaranteeHolds(tierStock(applyChanges(prizes, changes)).free, unchosen)) {
    return refuse('The remaining gifts in this tier are held for winners who have not chosen yet. Add stock first.');
  }
  return { ok: true, warnings: [], changes };
}

/** The rows as they would be after `changes`. */
export function applyChanges<P extends PrizeStock>(prizes: readonly P[], changes: readonly ReservedChange[]): P[] {
  return prizes.map((p) => {
    const delta = changes.reduce((n, c) => (c.prizeId === p.id ? n + c.delta : n), 0);
    return delta === 0 ? p : { ...p, reserved: p.reserved + delta };
  });
}
