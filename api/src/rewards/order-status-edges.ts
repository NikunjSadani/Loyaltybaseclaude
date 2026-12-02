/**
 * order-status-edges.ts — THE manual (admin / Gifsy console / bulk fulfilment sheet) status edge map.
 *
 * Plain strings (no Prisma import) so the pure fulfilment-sheet helpers can read it too. The guarded
 * `RewardsService.transitionOrder` enforces exactly this map, and the fulfilment sheet's "Read me" table
 * and the bulk upload's one-upload jump are derived from it — so the three can never disagree.
 *
 *   PENDING    → CANCELLED
 *   CONFIRMED  → PROCESSING | CANCELLED | RETURNED
 *   PROCESSING → DISPATCHED | FAILED | CANCELLED
 *   DISPATCHED → DELIVERED | RETURNED
 *   DELIVERED  → RETURNED   (Gifsy-only value reversal)
 */
export const MANUAL_ORDER_STATUS_EDGES: Readonly<Record<string, readonly string[]>> = {
  PENDING: ['CANCELLED'],
  CONFIRMED: ['PROCESSING', 'CANCELLED', 'RETURNED'],
  PROCESSING: ['DISPATCHED', 'FAILED', 'CANCELLED'],
  DISPATCHED: ['DELIVERED', 'RETURNED'],
  // DELIVERED→RETURNED (Gifsy-only) — the v1 value-reversal edge (§12).
  DELIVERED: ['RETURNED'],
};

/**
 * The main FORWARD chain. The bulk fulfilment upload may jump forward along it in one row (each step
 * still goes through the guarded transitionOrder); every other edge stays single-step.
 */
export const FORWARD_ORDER_CHAIN = ['CONFIRMED', 'PROCESSING', 'DISPATCHED', 'DELIVERED'] as const;

/** The statuses an order in `from` may be moved to by ONE manual transition. */
export function allowedNextStatuses(from: string): readonly string[] {
  return MANUAL_ORDER_STATUS_EDGES[from] ?? [];
}

/** The current statuses from which `to` is ONE manual transition away (for the "Read me" table). */
export function statusesAllowedInto(to: string): string[] {
  return Object.entries(MANUAL_ORDER_STATUS_EDGES)
    .filter(([, next]) => next.includes(to))
    .map(([from]) => from);
}
