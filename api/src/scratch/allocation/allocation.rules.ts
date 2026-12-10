/**
 * Scratch cards — allocation / retrieval rules (WP-W4, SCRATCH-CARD-MODULE-DESIGN.md §2.3 + §4.6). TENANT-SCOPED.
 * PURE: no DB access, so the path maths (OQ-13), the hop chains (OQ-2′) and the balance figures are unit-tested
 * with plain arrays. The service loads the tenant's edge list with `loadSalesHierarchy` (soft-deleted nodes
 * included) and the locked card rows, then applies the plan these functions return.
 */
import { descendantSalesUserIds, managerChainOf, SalesUserEdge } from '../../sales/sales-hierarchy-access.helper';
import { ZNM_LEVEL_CODE, zoneMembers, type ZoneStatus } from '../../sales/zonal';

/** A refusal the service turns into a 4xx with this exact (user-facing) message. */
export class AllocationRuleError extends Error {
  constructor(
    readonly code:
      | 'NOT_IN_TEAM'
      | 'SELF'
      | 'TARGET_REMOVED'
      | 'TARGET_INACTIVE'
      | 'UNKNOWN_USER'
      | 'PATH_INCONSISTENT'
      | 'NOT_IN_ZONE'
      | 'NO_ZONE'
      | 'ZONE_BROKEN',
    message: string,
  ) {
    super(message);
  }
}

/**
 * A zonal admin (UserRole ZONAL_ADMIN — Pladis "ZTMSE"; side level code 'ZONAL', api/src/sales/zonal.ts): a HOLDER like
 * a SalesUser, but their reach is the ZONE (the linked ZNM + everyone below, `zoneMembers`) instead of a downline.
 * They give only from their own stock and take back from anyone in the zone; they never redeem or approve.
 */
export type ZonalActor = { kind: 'ZONAL'; salesUserId: string; znmId: string | null; zoneStatus: ZoneStatus };

/**
 * Who is moving cards: a SalesUser (manager / holder), a zonal admin (holder whose reach is their zone) or a pool
 * operator (CLIENT_ADMIN / assumed GIFSY_ADMIN).
 */
export type AllocationActor = { kind: 'SALES'; salesUserId: string } | ZonalActor | { kind: 'POOL' };

/** The holder an actor moves cards FROM / takes them back TO — the SalesUser id (SALES or ZONAL), null = the pool. */
export function holderIdOf(actor: AllocationActor): string | null {
  return actor.kind === 'POOL' ? null : actor.salesUserId;
}

/** One movement between two levels (null = the campaign pool). */
export interface HopSpec {
  from: string | null;
  to: string | null;
  count: number;
  /**
   * The hop's own kind when it differs from its movement's kind — a re-parent retrieval stores RETRIEVE hops (the
   * old path reversed) followed by ALLOCATE hops (down to the retrieving manager) under ONE RETRIEVE movement.
   * Omitted => the movement's kind.
   */
  kind?: 'ALLOCATE' | 'RETRIEVE';
}

interface EdgeNode extends SalesUserEdge {
  isActive?: boolean;
  /** The person's hierarchy-level code — only read for a ZONAL actor (another zonal admin is never in a zone). */
  levelCode?: string | null;
}

// ── Zonal admin (ZTMSE) rules ───────────────────────────────────────────────────────────────────────────────

export const ZONE_MESSAGES = {
  NO_ZONE: 'Your zone is not set — ask head office to pick your ZNM on the Employee hierarchy page.',
  ZNM_REMOVED: 'The ZNM of your zone has been removed — ask head office to pick your ZNM on the Employee hierarchy page.',
  NOT_IN_ZONE_GIVE: 'That person is not in your zone.',
  NOT_IN_ZONE_TAKE: 'That person is not in your zone — you can only take back cards from people in your zone.',
  ZONE_BROKEN: 'Your zone’s reporting lines are broken (you are inside your own zone) — ask head office to fix your zone on the Employee hierarchy page. Nothing was moved.',
  SELF_TAKE: 'You cannot take back cards from yourself.',
} as const;

/**
 * The zone a zonal admin reaches, by THE shared zone rule (`zoneMembers`, api/src/sales/zonal.ts):
 *   - GIVE: the zone must have a live ZNM (`OK`, or `ZNM_INACTIVE` — a vacant / inactive ZNM position is passed
 *     THROUGH exactly like an inactive manager on any allocation chain) — live members only (removed people never
 *     receive cards). A REMOVED ZNM ⇒ refused until head office picks the new ZNM.
 *   - TAKE: also works while the zone's ZNM is removed (so cards stuck in that zone can still come back) — members
 *     INCLUDING removed people (a removed rep's cards are retrievable, M3).
 * No ZNM / an invalid ZNM ⇒ NO_ZONE (422). The zonal admin found INSIDE their own zone (or linked to themselves) ⇒
 * ZONE_BROKEN (409) — their cards would pass through them twice, so nothing moves until head office fixes it.
 * Another zonal admin is never a member (`levelCodeOf` — edges carry `levelCode`).
 */
export function zonalZone(actor: ZonalActor, edges: EdgeNode[], purpose: 'GIVE' | 'TAKE'): Set<string> {
  const status = actor.zoneStatus;
  if (actor.znmId == null || status === 'NO_ZONE' || status === 'ZNM_INVALID') {
    throw new AllocationRuleError('NO_ZONE', ZONE_MESSAGES.NO_ZONE);
  }
  if (purpose === 'GIVE' && status === 'ZNM_REMOVED') throw new AllocationRuleError('NO_ZONE', ZONE_MESSAGES.ZNM_REMOVED);
  if (status !== 'OK' && status !== 'ZNM_REMOVED' && status !== 'ZNM_INACTIVE') {
    throw new AllocationRuleError('NO_ZONE', ZONE_MESSAGES.NO_ZONE); // an unknown status is never treated as usable
  }
  if (actor.znmId === actor.salesUserId) throw new AllocationRuleError('ZONE_BROKEN', ZONE_MESSAGES.ZONE_BROKEN);
  // The ZNM as the tree knows it NOW (review MINOR 4): gone from the tenant, or no longer at the ZNM level (when the
  // edges carry level codes) ⇒ the zone is not usable — NO_ZONE wording, never "not in your zone".
  const znmNode = edges.find((e) => e.id === actor.znmId);
  if (!znmNode) throw new AllocationRuleError('NO_ZONE', ZONE_MESSAGES.NO_ZONE);
  if (znmNode.levelCode !== undefined && (znmNode.levelCode ?? '').trim().toUpperCase() !== ZNM_LEVEL_CODE) {
    throw new AllocationRuleError('NO_ZONE', ZONE_MESSAGES.NO_ZONE);
  }
  // Loop check on the RAW walk (no level filter, removed included): the actor anywhere below their own ZNM.
  if (zoneMembers(actor.znmId, edges, { includeDeleted: true }).has(actor.salesUserId)) {
    throw new AllocationRuleError('ZONE_BROKEN', ZONE_MESSAGES.ZONE_BROKEN);
  }
  const levelOf = new Map(edges.map((e) => [e.id, e.levelCode ?? null]));
  const zone = zoneMembers(actor.znmId, edges, { includeDeleted: purpose === 'TAKE', levelCodeOf: (id) => levelOf.get(id) ?? null });
  zone.delete(actor.salesUserId); // belt and braces — never their own member
  return zone;
}

/** A zonal admin taking cards back from `fromId`: anyone in their zone (removed included), never themselves. */
export function assertZonalRetrievable(actor: ZonalActor, fromId: string, edges: EdgeNode[]): void {
  if (fromId === actor.salesUserId) throw new AllocationRuleError('SELF', ZONE_MESSAGES.SELF_TAKE);
  if (!zonalZone(actor, edges, 'TAKE').has(fromId)) throw new AllocationRuleError('NOT_IN_ZONE', ZONE_MESSAGES.NOT_IN_ZONE_TAKE);
}

/**
 * The ids a card passes through when allocated to `targetId`, TOP → BOTTOM, EXCLUDING the actor and ENDING at the
 * target. A SalesUser actor: the target must be in the actor's downline (and not the actor — self-allocation is
 * refused); the chain is today's reporting chain cut at the actor. A pool operator: the target's whole chain from
 * the top (every level above the target "receives and passes on" the cards, so each level's Received/Allocated
 * show the stock that went through them — design §4.6 "cut at the caller" with no caller in the chain).
 * Soft-deleted (vacant) managers between the two ends are walked THROUGH and get NO hop (a removed person holds
 * nothing and must not show movements). The target must be live (not deleted) and active.
 * A zonal admin (ZTMSE): the target must be in their zone (`zonalZone` GIVE); the cards PASS THROUGH the zone's ZNM
 * and every live level between the ZNM and the target (ZTMSE → ZNM → … → target), so every person's Received /
 * Allocated keep adding up exactly as for a manager's allocation.
 */
export function allocationChain(actor: AllocationActor, targetId: string, edges: EdgeNode[]): string[] {
  const byId = new Map(edges.map((e) => [e.id, e]));
  const target = byId.get(targetId);
  if (!target) throw new AllocationRuleError('UNKNOWN_USER', 'That person is not in this brand’s sales team.');
  if (actor.kind !== 'POOL' && actor.salesUserId === targetId) {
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
  } else if (actor.kind === 'ZONAL') {
    const zone = zonalZone(actor, edges, 'GIVE');
    if (!zone.has(targetId)) throw new AllocationRuleError('NOT_IN_ZONE', ZONE_MESSAGES.NOT_IN_ZONE_GIVE);
    if (targetId === actor.znmId) {
      cut = [];
    } else {
      const idx = above.indexOf(actor.znmId!);
      // In the zone but the ZNM is not on the (hop-bounded) chain above ⇒ a broken / too-deep line: never guessed.
      if (idx < 0) throw new AllocationRuleError('ZONE_BROKEN', ZONE_MESSAGES.ZONE_BROKEN);
      cut = above.slice(0, idx + 1); // up to AND including the ZNM
    }
  } else {
    cut = above;
  }
  const intermediates = cut.filter((id) => byId.get(id)?.deletedAt == null).reverse(); // top → bottom
  return [...intermediates, targetId];
}

/** Hops for an allocation: actor → chain[0] → … → target, all carrying `count`. Pool actor ⇒ first hop from null. */
export function allocationHops(actor: AllocationActor, chain: string[], count: number): HopSpec[] {
  const hops: HopSpec[] = [];
  let prev: string | null = holderIdOf(actor);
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
  /**
   * The hops for every card of this group: RETRIEVE hops (holder → … → caller, or the old stored path reversed up
   * to the meeting point) and — re-parent case only — ALLOCATE hops (meeting point → … → caller, `kind: 'ALLOCATE'`).
   */
  hops: HopSpec[];
  /** True when the caller is on the card's stored path (segment reversal), false for a re-parent / pool retrieval. */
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
 * OQ-13 + OQ-2′ — plan a retrieval from the cards' STORED paths, never today's reporting chain:
 * - SalesUser caller ON a card's path ⇒ reverse the segment holder → … → caller; path truncated to end at the caller.
 * - SalesUser caller NOT on the path (became the manager after a re-parent) ⇒ the cards still LAND WITH THE CALLER
 *   and are accounted as received by them (audit fix 2026-11-30). The "meeting point" is the deepest LIVE person on
 *   the stored path who is also above the caller today:
 *     · meeting point found ⇒ RETRIEVE hops reverse the stored path holder → … → meeting point, then ALLOCATE hops
 *       meeting point → (today's live chain) → caller. Path = stored path up to the meeting point + that chain.
 *     · none, card came from the pool ⇒ RETRIEVE the whole stored path into the pool, then ALLOCATE pool → caller's
 *       whole live chain from the top (exactly like a pool allocation to the caller). Path = that chain, fromPool.
 *     · none, card did NOT come from the pool (legacy rows only) ⇒ RETRIEVE up to path[0], then ALLOCATE
 *       path[0] → caller. Path = [path[0], caller].
 *   Invariants this keeps (asserted by the specs): per user per club, Received − Allocated = Held + Self-redeemed;
 *   pool: Allocated-from-pool = cards HELD + ISSUED, so In-pool + Allocated-from-pool = cards in the club.
 * - Pool operator ⇒ reverse the WHOLE stored path (plus the pool hop when `allocFromPool`); path reset to `[]`.
 * - Zonal admin (ZTMSE) caller ⇒ exactly the SalesUser rules with the ZTMSE as the caller: cards they gave have them
 *   on the path (segment reversal); cards the NSM / the pool / another ZTMSE put into the zone are a re-parent case
 *   (meeting point = the ZTMSE's NSM when that NSM is on the stored path; otherwise via the pool / path[0]).
 *   The caller's REACH (zone) is checked by `assertZonalRetrievable` before this runs.
 * `edges` (today's tree, deleted included) is required for the re-parent case.
 * Cards with identical hop sequences are grouped into ONE set of hop rows with the group's count.
 * A card whose stored path does not end at its holder is refused loudly (provenance broken — never guessed).
 */
export function planRetrieval(actor: AllocationActor, holderId: string, cards: RetrievalCard[], edges: EdgeNode[] = []): RetrievalPlan {
  const callerId = holderIdOf(actor); // SALES or ZONAL: the cards land with them (ZTMSE: meeting point = their NSM)
  const bad = cards.filter((c) => c.allocPath.length === 0 || c.allocPath[c.allocPath.length - 1] !== holderId);
  if (bad.length > 0) {
    throw new AllocationRuleError(
      'PATH_INCONSISTENT',
      `These cards have no consistent allocation record and were not moved: ${bad.map((c) => c.cardNumber).join(', ')}. Ask Gifsy to check them.`,
    );
  }
  const byId = new Map(edges.map((e) => [e.id, e]));
  const live = (id: string) => byId.has(id) && byId.get(id)!.deletedAt == null;
  /** Today's chain above the caller, direct manager first (deleted included — walked through). */
  const callerAbove = callerId ? managerChainOf(callerId, edges) : [];
  /** Live people strictly between `top` (exclusive; null = from the very top) and the caller, top → bottom, + caller. */
  const chainDownTo = (top: string | null): string[] => {
    const cut = top == null ? callerAbove : callerAbove.slice(0, callerAbove.indexOf(top));
    return [...cut.filter(live).reverse(), callerId!];
  };
  const reverse = (path: string[], downToIdx: number): HopSpec[] => {
    const hops: HopSpec[] = [];
    for (let i = path.length - 1; i > downToIdx; i--) hops.push({ from: path[i], to: path[i - 1], count: 1 });
    return hops;
  };
  const down = (from: string | null, chain: string[]): HopSpec[] => {
    const hops: HopSpec[] = [];
    let prev = from;
    for (const id of chain) {
      hops.push({ from: prev, to: id, count: 1, kind: 'ALLOCATE' });
      prev = id;
    }
    return hops;
  };

  const byKey = new Map<string, RetrievalGroup>();
  for (const c of cards) {
    const path = c.allocPath;
    const idx = callerId ? path.lastIndexOf(callerId) : -1;
    const onPath = idx >= 0 && idx < path.length - 1;
    let hops: HopSpec[];
    let newPath: string[];
    let newFromPool: boolean;
    if (onPath) {
      hops = reverse(path, idx);
      newPath = path.slice(0, idx + 1);
      newFromPool = c.allocFromPool;
    } else if (!callerId) {
      hops = reverse(path, 0);
      if (c.allocFromPool) hops.push({ from: path[0], to: null, count: 1 });
      newPath = [];
      newFromPool = false;
    } else {
      // Re-parent: the deepest live person on the stored path who is above the caller today.
      let meet = -1;
      for (let i = path.length - 2; i >= 0; i--) {
        if (live(path[i]) && callerAbove.includes(path[i])) {
          meet = i;
          break;
        }
      }
      if (meet >= 0) {
        const chain = chainDownTo(path[meet]);
        hops = [...reverse(path, meet), ...down(path[meet], chain)];
        newPath = [...path.slice(0, meet + 1), ...chain];
        newFromPool = c.allocFromPool;
      } else if (c.allocFromPool) {
        const chain = chainDownTo(null);
        hops = [...reverse(path, 0), { from: path[0], to: null, count: 1 }, ...down(null, chain)];
        newPath = chain;
        newFromPool = true;
      } else {
        hops = [...reverse(path, 0), ...down(path[0], [callerId])];
        newPath = [path[0], callerId];
        newFromPool = false;
      }
    }
    const key = `${onPath ? 1 : 0}|${newFromPool ? 1 : 0}|${newPath.join(',')}|${hops.map((h) => `${h.kind ?? ''}:${h.from}>${h.to}`).join(',')}`;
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
  for (const h of hops) if (h.from && h.kind !== 'ALLOCATE') dropped.set(h.from, (dropped.get(h.from) ?? 0) + h.count);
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
    const totals = teamRedeemedTotals(input.edges, input.redeemed);
    for (const u of teamFor) {
      const t = totals.get(u);
      if (t) for (const [club, n] of t) cell(u, club).teamRedeemed += n;
    }
  }
  return out;
}

/**
 * Team-redeemed for EVERY node in ONE bottom-up pass (O(people + redemption rows)) — replaces a per-user downline walk
 * that was quadratic in team size (it grew with staff turnover, since removed people are in the tree too).
 *
 * Same result as Σ selfRedeemed over `descendantSalesUserIds(u, edges, { includeDeleted: true }) \ {u}`, cycles included:
 * each person has ONE manager, so a reporting loop can only be the TOP of its group (nobody outside can report into a
 * loop member's slot above it). Everyone in a loop reaches the whole group → their team = group total − own; anyone
 * else gets their plain subtree. Every person is counted ONCE per total — never twice around a loop.
 * Dangling manager ids (reportingToId not in the list) are kept as nodes so their reports still roll up to them.
 * Returns userId → clubId → team-redeemed (only for nodes with at least one redemption row below them).
 */
export function teamRedeemedTotals(
  edges: SalesUserEdge[],
  redeemed: { salesUserId: string; clubId: string; count: number }[],
): Map<string, Map<string, number>> {
  const parentOf = new Map<string, string | null>();
  for (const e of edges) if (!parentOf.has(e.id)) parentOf.set(e.id, e.reportingToId ?? null);
  for (const e of edges) if (e.reportingToId && !parentOf.has(e.reportingToId)) parentOf.set(e.reportingToId, null);
  const childrenOf = new Map<string, string[]>();
  for (const [id, p] of parentOf) {
    if (!p) continue;
    const arr = childrenOf.get(p);
    if (arr) arr.push(id);
    else childrenOf.set(p, [id]);
  }

  // Loops: follow manager pointers; meeting the current path again closes a loop (functional graph, O(N)).
  const loopOf = new Map<string, string>(); // loop member → loop key (its first member found)
  const state = new Map<string, 1 | 2>(); // 1 = on the current path, 2 = done
  for (const start of parentOf.keys()) {
    if (state.has(start)) continue;
    const path: string[] = [];
    let cur: string | null = start;
    while (cur && parentOf.has(cur) && !state.has(cur)) {
      state.set(cur, 1);
      path.push(cur);
      cur = parentOf.get(cur) ?? null;
    }
    if (cur && state.get(cur) === 1) for (let i = path.indexOf(cur); i < path.length; i++) loopOf.set(path[i], cur);
    for (const id of path) state.set(id, 2);
  }

  // Own redemptions per node (only people in the list count — same as the downline walk). `rows` = how many
  // redemption rows the figure is made of, so a club with only zero-count rows below still gets its (0) entry.
  type Acc = Map<string, { n: number; rows: number }>;
  const self = new Map<string, Acc>();
  for (const r of redeemed) {
    if (!parentOf.has(r.salesUserId)) continue;
    let m = self.get(r.salesUserId);
    if (!m) self.set(r.salesUserId, (m = new Map()));
    const v = m.get(r.clubId) ?? { n: 0, rows: 0 };
    m.set(r.clubId, { n: v.n + r.count, rows: v.rows + 1 });
  }
  const add = (into: Map<string, Acc>, key: string, from: Acc | undefined) => {
    if (!from) return;
    let m = into.get(key);
    if (!m) into.set(key, (m = new Map()));
    for (const [c, v] of from) {
      const cur = m.get(c) ?? { n: 0, rows: 0 };
      m.set(c, { n: cur.n + v.n, rows: cur.rows + v.rows });
    }
  };

  // Subtree totals (incl. own) for non-loop nodes: breadth-first from the tops, then accumulate in reverse.
  const subtree = new Map<string, Acc>();
  const loopTotal = new Map<string, Acc>();
  const order: string[] = [];
  for (const [id, p] of parentOf) if (!loopOf.has(id) && (!p || !parentOf.has(p) || loopOf.has(p))) order.push(id);
  for (let i = 0; i < order.length; i++) for (const c of childrenOf.get(order[i]) ?? []) if (!loopOf.has(c)) order.push(c);
  for (const id of order) add(subtree, id, self.get(id));
  for (let i = order.length - 1; i >= 0; i--) {
    const id = order[i];
    const p = parentOf.get(id);
    if (!p || !parentOf.has(p)) continue;
    if (loopOf.has(p)) add(loopTotal, loopOf.get(p)!, subtree.get(id));
    else add(subtree, p, subtree.get(id));
  }
  for (const [id, key] of loopOf) add(loopTotal, key, self.get(id));

  // Team = (subtree, or the whole loop group) − own; an entry only where at least one row sits BELOW the person.
  const out = new Map<string, Map<string, number>>();
  for (const id of parentOf.keys()) {
    const total = loopOf.has(id) ? loopTotal.get(loopOf.get(id)!) : subtree.get(id);
    if (!total) continue;
    const own = self.get(id);
    const m = new Map<string, number>();
    for (const [c, v] of total) {
      const o = own?.get(c);
      if (v.rows - (o?.rows ?? 0) > 0) m.set(c, v.n - (o?.n ?? 0));
    }
    if (m.size) out.set(id, m);
  }
  return out;
}
