/**
 * Scratch cards — allocation / retrieval rules (WP-W4, SCRATCH-CARD-MODULE-DESIGN.md §2.3 + §4.6). TENANT-SCOPED.
 * PURE: no DB access, so the path maths (OQ-13), the hop chains (OQ-2′) and the balance figures are unit-tested
 * with plain arrays. The service loads the tenant's edge list with `loadSalesHierarchy` (soft-deleted nodes
 * included) and the locked card rows, then applies the plan these functions return.
 */
import { descendantSalesUserIds, managerChainOf, SalesUserEdge } from '../../sales/sales-hierarchy-access.helper';

/** A refusal the service turns into a 4xx with this exact (user-facing) message. */
export class AllocationRuleError extends Error {
  constructor(
    readonly code: 'NOT_IN_TEAM' | 'SELF' | 'TARGET_REMOVED' | 'TARGET_INACTIVE' | 'UNKNOWN_USER' | 'PATH_INCONSISTENT',
    message: string,
  ) {
    super(message);
  }
}

/** Who is moving cards: a SalesUser (manager / holder) or a pool operator (CLIENT_ADMIN / assumed GIFSY_ADMIN). */
export type AllocationActor = { kind: 'SALES'; salesUserId: string } | { kind: 'POOL' };

/** One movement between two levels (null = the campaign pool). */
export interface HopSpec {
  from: string | null;
  to: string | null;
  count: number;
}

interface EdgeNode extends SalesUserEdge {
  isActive?: boolean;
}

/**
 * The ids a card passes through when allocated to `targetId`, TOP → BOTTOM, EXCLUDING the actor and ENDING at the
 * target. A SalesUser actor: the target must be in the actor's downline (and not the actor — self-allocation is
 * refused); the chain is today's reporting chain cut at the actor. A pool operator: the target's whole chain from
 * the top (every level above the target "receives and passes on" the cards, so each level's Received/Allocated
 * show the stock that went through them — design §4.6 "cut at the caller" with no caller in the chain).
 * Soft-deleted (vacant) managers between the two ends are walked THROUGH and get NO hop (a removed person holds
 * nothing and must not show movements). The target must be live (not deleted) and active.
 */
export function allocationChain(actor: AllocationActor, targetId: string, edges: EdgeNode[]): string[] {
  const byId = new Map(edges.map((e) => [e.id, e]));
  const target = byId.get(targetId);
  if (!target) throw new AllocationRuleError('UNKNOWN_USER', 'That person is not in this brand’s sales team.');
  if (actor.kind === 'SALES' && actor.salesUserId === targetId) {
    throw new AllocationRuleError('SELF', 'You cannot allocate cards to yourself — pick someone in your team.');
  }
  if (target.deletedAt != null) {
    throw new AllocationRuleError('TARGET_REMOVED', 'That person has been removed from the sales team — cards cannot be allocated to them.');
  }
  if (target.isActive === false) {
    throw new AllocationRuleError('TARGET_INACTIVE', 'That person is inactive — cards cannot be allocated to them.');
  }
  const above = managerChainOf(targetId, edges); // direct manager first, then upward (deleted included)
  let cut: string[];
  if (actor.kind === 'SALES') {
    if (!descendantSalesUserIds(actor.salesUserId, edges).has(targetId)) {
      throw new AllocationRuleError('NOT_IN_TEAM', 'That person is not in your team — you can only allocate to people below you.');
    }
    const idx = above.indexOf(actor.salesUserId);
    if (idx < 0) throw new AllocationRuleError('NOT_IN_TEAM', 'That person is not in your team — you can only allocate to people below you.');
    cut = above.slice(0, idx);
  } else {
    cut = above;
  }
  const intermediates = cut.filter((id) => byId.get(id)?.deletedAt == null).reverse(); // top → bottom
  return [...intermediates, targetId];
}

/** Hops for an allocation: actor → chain[0] → … → target, all carrying `count`. Pool actor ⇒ first hop from null. */
export function allocationHops(actor: AllocationActor, chain: string[], count: number): HopSpec[] {
  const hops: HopSpec[] = [];
  let prev: string | null = actor.kind === 'SALES' ? actor.salesUserId : null;
  for (const id of chain) {
    hops.push({ from: prev, to: id, count });
    prev = id;
  }
  return hops;
}

/** A locked card row as the retrieval planner needs it. */
export interface RetrievalCard {
  id: string;
  cardNumber: string;
  allocPath: string[];
  allocFromPool: boolean;
}

export interface RetrievalGroup {
  cardIds: string[];
  /** The card's allocPath after the retrieval (ends at the retrieving manager; empty when back in the pool). */
  newPath: string[];
  newFromPool: boolean;
  /** The reverse hops for every card of this group (holder → … → caller, or the whole stored path → pool). */
  hops: HopSpec[];
  /** True when the caller is on the card's stored path (segment reversal), false for a whole-path reversal. */
  callerOnPath: boolean;
}

export interface RetrievalPlan {
  groups: RetrievalGroup[];
  /** Aggregated, ordered hop rows to store (one row per distinct segment per group — design §4.6). */
  hops: HopSpec[];
  /** Every SalesUser whose Received drops (= each `from` of a RETRIEVE hop), with the number of cards. */
  levelsDropped: { salesUserId: string; count: number }[];
}

/**
 * OQ-13 — plan a retrieval from the cards' STORED paths, never today's reporting chain:
 * - SalesUser caller ON a card's path ⇒ reverse the segment holder → … → caller; path truncated to end at the caller.
 * - caller NOT on the path (became the manager after a re-parent) or a pool operator ⇒ reverse the WHOLE stored path
 *   (plus the pool hop when `allocFromPool`); path reset to `[caller]` (SalesUser) or `[]` (pool).
 * Cards with identical reversal segments are grouped into ONE set of hop rows with the group's count.
 * A card whose stored path does not end at its holder is refused loudly (provenance broken — never guessed).
 */
export function planRetrieval(actor: AllocationActor, holderId: string, cards: RetrievalCard[]): RetrievalPlan {
  const callerId = actor.kind === 'SALES' ? actor.salesUserId : null;
  const bad = cards.filter((c) => c.allocPath.length === 0 || c.allocPath[c.allocPath.length - 1] !== holderId);
  if (bad.length > 0) {
    throw new AllocationRuleError(
      'PATH_INCONSISTENT',
      `These cards have no consistent allocation record and were not moved: ${bad.map((c) => c.cardNumber).join(', ')}. Ask Gifsy to check them.`,
    );
  }
  const byKey = new Map<string, RetrievalGroup>();
  for (const c of cards) {
    const path = c.allocPath;
    const idx = callerId ? path.lastIndexOf(callerId) : -1;
    const onPath = idx >= 0 && idx < path.length - 1;
    let hops: HopSpec[];
    let newPath: string[];
    let newFromPool: boolean;
    if (onPath) {
      hops = [];
      for (let i = path.length - 1; i > idx; i--) hops.push({ from: path[i], to: path[i - 1], count: 1 });
      newPath = path.slice(0, idx + 1);
      newFromPool = c.allocFromPool;
    } else {
      hops = [];
      for (let i = path.length - 1; i > 0; i--) hops.push({ from: path[i], to: path[i - 1], count: 1 });
      if (c.allocFromPool) hops.push({ from: path[0], to: null, count: 1 });
      newPath = callerId ? [callerId] : [];
      newFromPool = false;
    }
    const key = `${onPath ? 1 : 0}|${newFromPool ? 1 : 0}|${newPath.join(',')}|${hops.map((h) => `${h.from}>${h.to}`).join(',')}`;
    const g = byKey.get(key);
    if (g) {
      g.cardIds.push(c.id);
      for (const h of g.hops) h.count++;
    } else {
      byKey.set(key, { cardIds: [c.id], newPath, newFromPool, hops, callerOnPath: onPath });
    }
  }
  const groups = [...byKey.values()];
  const hops = groups.flatMap((g) => g.hops.map((h) => ({ ...h })));
  const dropped = new Map<string, number>();
  for (const h of hops) if (h.from) dropped.set(h.from, (dropped.get(h.from) ?? 0) + h.count);
  return { groups, hops, levelsDropped: [...dropped.entries()].map(([salesUserId, count]) => ({ salesUserId, count })) };
}

/**
 * Card choice for a retrieval (design §4.6): cards whose stored path contains the caller first, then by card
 * number. Exported so the preview (no locks) and the locked claim agree on the order.
 */
export function retrievalOrder<T extends { cardNumber: string; allocPath: string[] }>(cards: T[], callerId: string | null): T[] {
  return [...cards].sort((a, b) => {
    const ia = callerId && a.allocPath.slice(0, -1).includes(callerId) ? 0 : 1;
    const ib = callerId && b.allocPath.slice(0, -1).includes(callerId) ? 0 : 1;
    if (ia !== ib) return ia - ib;
    return a.cardNumber < b.cardNumber ? -1 : a.cardNumber > b.cardNumber ? 1 : 0;
  });
}

// ── Balances (derived, never stored — design §2.3) ────────────────────────────────────────────────────────────

export interface HopAggregate {
  clubId: string;
  kind: 'ALLOCATE' | 'RETRIEVE';
  from: string | null;
  to: string | null;
  count: number;
}

export interface ClubBalance {
  received: number;
  allocated: number;
  held: number;
  selfRedeemed: number;
  teamRedeemed: number;
}

export const EMPTY_BALANCE: Readonly<ClubBalance> = Object.freeze({ received: 0, allocated: 0, held: 0, selfRedeemed: 0, teamRedeemed: 0 });

/**
 * Per user, per club:
 *   Received = Σ ALLOCATE hops TO user − Σ RETRIEVE hops FROM user
 *   Allocated = Σ ALLOCATE hops FROM user − Σ RETRIEVE hops TO user
 *   Held = cards HELD by the user (exact, from card rows)
 *   Self-redeemed = cards on redemptions submitted by the user
 *   Team-redeemed = Σ Self-redeemed of everyone BELOW the user in today's tree (removed reps included)
 * The pool is keyed `null` → stored under the key POOL_KEY ('' ) — Received/Allocated from the pool's side.
 */
export const POOL_KEY = '';

export function computeBalances(input: {
  hops: HopAggregate[];
  held: { salesUserId: string; clubId: string; count: number }[];
  redeemed: { salesUserId: string; clubId: string; count: number }[];
  edges: SalesUserEdge[];
  /** Users to compute team-redeemed for (others get selfRedeemed only). Default: every user seen. */
  teamFor?: Iterable<string>;
}): Map<string, Map<string, ClubBalance>> {
  const out = new Map<string, Map<string, ClubBalance>>();
  const cell = (u: string, club: string): ClubBalance => {
    let m = out.get(u);
    if (!m) out.set(u, (m = new Map()));
    let b = m.get(club);
    if (!b) m.set(club, (b = { ...EMPTY_BALANCE }));
    return b;
  };
  for (const h of input.hops) {
    const from = h.from ?? POOL_KEY;
    const to = h.to ?? POOL_KEY;
    if (h.kind === 'ALLOCATE') {
      cell(to, h.clubId).received += h.count;
      cell(from, h.clubId).allocated += h.count;
    } else {
      cell(from, h.clubId).received -= h.count;
      cell(to, h.clubId).allocated -= h.count;
    }
  }
  for (const r of input.held) cell(r.salesUserId, r.clubId).held += r.count;
  for (const r of input.redeemed) cell(r.salesUserId, r.clubId).selfRedeemed += r.count;
  const teamFor = input.teamFor ? [...input.teamFor] : [...out.keys()].filter((k) => k !== POOL_KEY);
  if (input.redeemed.length > 0) {
    for (const u of teamFor) {
      const below = descendantSalesUserIds(u, input.edges, { includeDeleted: true });
      below.delete(u);
      for (const r of input.redeemed) if (below.has(r.salesUserId)) cell(u, r.clubId).teamRedeemed += r.count;
    }
  }
  return out;
}
