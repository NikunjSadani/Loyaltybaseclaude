/**
 * The manual edge map moved out of RewardsService.transitionOrder into order-status-edges.ts (fulfilment
 * sheet v2). This pins it to the PREVIOUS inline map exactly, so the move changed no behaviour.
 */
import { RedemptionStatus } from '@prisma/client';
import { allowedNextStatuses, MANUAL_ORDER_STATUS_EDGES, statusesAllowedInto } from './order-status-edges';
import { REFUND_TARGET_STATUSES } from './order-status-transition';

describe('order-status-edges — identical to the previous inline transitionOrder map', () => {
  const PREVIOUS_INLINE_MAP: Record<string, string[]> = {
    PENDING: ['CANCELLED'],
    CONFIRMED: ['PROCESSING', 'CANCELLED', 'RETURNED'],
    PROCESSING: ['DISPATCHED', 'FAILED', 'CANCELLED'],
    DISPATCHED: ['DELIVERED', 'RETURNED'],
    DELIVERED: ['RETURNED'],
  };

  it('has exactly the same keys and edges (same order)', () => {
    expect(Object.keys(MANUAL_ORDER_STATUS_EDGES).sort()).toEqual(Object.keys(PREVIOUS_INLINE_MAP).sort());
    for (const [from, to] of Object.entries(PREVIOUS_INLINE_MAP)) expect([...allowedNextStatuses(from)]).toEqual(to);
  });

  it('every other status (final ones) allows nothing', () => {
    for (const s of Object.values(RedemptionStatus)) {
      if (!(s in PREVIOUS_INLINE_MAP)) expect(allowedNextStatuses(s)).toEqual([]);
    }
  });

  it('statusesAllowedInto is the inverse of the map', () => {
    expect(statusesAllowedInto('RETURNED')).toEqual(['CONFIRMED', 'DISPATCHED', 'DELIVERED']);
    expect(statusesAllowedInto('CANCELLED')).toEqual(['PENDING', 'CONFIRMED', 'PROCESSING']);
  });

  it('REFUND_TARGET_STATUSES is exactly { CANCELLED, RETURNED, FAILED }', () => {
    expect([...REFUND_TARGET_STATUSES].sort()).toEqual(['CANCELLED', 'FAILED', 'RETURNED']);
  });
});
