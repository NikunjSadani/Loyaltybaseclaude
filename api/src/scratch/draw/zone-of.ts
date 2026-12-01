import type { Prisma } from '@prisma/client';
import { HIERARCHY_MAX_HOPS } from '../../sales/sales-hierarchy-access.helper';
import { UNZONED } from './pick-denominations';

/**
 * Zone of a scratch rep (SCRATCH-CARD-MODULE-DESIGN.md §3.2 — owner decision 2026-12-01): the nearest SalesUser AT or
 * ABOVE the rep (walking `reportingToId`, THROUGH soft-deleted / inactive nodes) whose hierarchy level CODE is `ZNM`.
 *  - zone KEY   = that ZNM SalesUser's id (stable — what the draw tallies and the redemption/card rows store);
 *  - zone LABEL = the ZNM's name · employee code; a vacant ZNM position (deleted / inactive) still IS a zone and is
 *    labelled by its employee code alone.
 * No ZNM at/above (an NSM, a rep straight under the NSM) ⇒ 'UNZONED' ("No zone"). A BROKEN chain (loop / manager not
 * in the tenant / > HIERARCHY_MAX_HOPS) is also 'UNZONED', but `zoneWalk` reports why — callers must surface it.
 * `SalesUser.zone` (free text nothing writes) is deliberately NOT read — single source = the hierarchy.
 * Level CODE, never the display label: tenants rename labels (Bajaj), the code stays ZNM.
 */
export const ZONE_LEVEL_CODE = 'ZNM';
export const NO_ZONE_LABEL = 'No zone';

/**
 * Everything an in-memory zone walk needs — load the WHOLE tenant (deleted nodes included; never filter `deletedAt`),
 * then pass every row through `tenantScopedWalkNode` so a level row of ANOTHER tenant never counts (the draw's
 * recursive query joins levels by clientId — both must agree).
 */
export const ZONE_WALK_SELECT = {
  id: true,
  reportingToId: true,
  hierarchyLevel: { select: { code: true, clientId: true } },
} as const satisfies Prisma.SalesUserSelect;

export interface ZoneWalkNode {
  id: string;
  reportingToId: string | null;
  hierarchyLevel: { code: string } | null;
}

/** Drops a hierarchy level that belongs to another tenant (corrupt data): such a person is no ZNM here. */
export function tenantScopedWalkNode<N extends { hierarchyLevel: { code: string; clientId?: string } | null }>(node: N, clientId: string): N {
  return node.hierarchyLevel && node.hierarchyLevel.clientId !== clientId ? { ...node, hierarchyLevel: null } : node;
}

export function isZoneLevel(code: string | null | undefined): boolean {
  return (code ?? '').trim().toUpperCase() === ZONE_LEVEL_CODE;
}

/**
 * Why a walk gave up before reaching a ZNM or a natural top. The broken EDGE is `from → to`:
 *  - DANGLING: `to` is not a SalesUser of this tenant (deleted row gone / foreign tenant). `from` null ⇒ the rep itself.
 *  - CYCLE:    `from` reports to `to`, who is already below them in this walk (a reporting loop).
 *  - TOO_DEEP: more than HIERARCHY_MAX_HOPS managers above the rep; `from` is the last one followed, `to` its manager.
 */
export type ZoneBreakReason = 'DANGLING' | 'CYCLE' | 'TOO_DEEP';
export interface ZoneBreak {
  reason: ZoneBreakReason;
  from: string | null;
  to: string | null;
}
export interface ZoneWalk {
  key: string;
  /** null ⇒ the walk ended cleanly (found a ZNM, or reached a person with no manager). */
  broken: ZoneBreak | null;
}

/**
 * The rep's zone: the id of the nearest ZNM at/above them, else 'UNZONED' — and, when UNZONED because the chain is
 * BROKEN (not merely "no ZNM above"), why. Follows at most HIERARCHY_MAX_HOPS managers above the rep (the same bound
 * as `managerChainOf`: the rep + up to MAX_HOPS ancestors).
 */
export function zoneWalk(salesUserId: string, byId: ReadonlyMap<string, ZoneWalkNode>): ZoneWalk {
  const seen = new Set<string>([salesUserId]);
  let cur = salesUserId;
  let from: string | null = null;
  for (let hops = 0; ; hops++) {
    const node = byId.get(cur);
    if (!node) return { key: UNZONED, broken: { reason: 'DANGLING', from, to: cur } };
    if (isZoneLevel(node.hierarchyLevel?.code)) return { key: node.id, broken: null };
    const up = node.reportingToId;
    if (!up) return { key: UNZONED, broken: null }; // natural top — genuinely no ZNM above
    if (seen.has(up)) return { key: UNZONED, broken: { reason: 'CYCLE', from: cur, to: up } };
    if (hops >= HIERARCHY_MAX_HOPS) return { key: UNZONED, broken: { reason: 'TOO_DEEP', from: cur, to: up } };
    seen.add(up);
    from = cur;
    cur = up;
  }
}

/** The rep's zone key only (see `zoneWalk`). */
export function zoneKeyOf(salesUserId: string, byId: ReadonlyMap<string, ZoneWalkNode>): string {
  return zoneWalk(salesUserId, byId).key;
}

/** A broken chain in plain words. `who(id)` names a person ("Name · CODE") or returns null when unknown. */
export function describeZoneBreak(b: ZoneBreak, who: (id: string | null) => string | null): string {
  const name = (id: string | null) => who(id) ?? 'someone';
  switch (b.reason) {
    case 'DANGLING':
      return b.from == null
        ? "This person is not in this company's hierarchy"
        : `${name(b.from)} reports to someone who is not in this company's hierarchy`;
    case 'CYCLE':
      return `Reporting loop: ${name(b.from)} reports to ${name(b.to)}, who is below them`;
    case 'TOO_DEEP':
      return `More than ${HIERARCHY_MAX_HOPS} levels of managers above this person (stopped at ${name(b.from)})`;
  }
}

/** Fields for a zone label. */
export const ZONE_LABEL_SELECT = {
  id: true,
  employeeCode: true,
  isActive: true,
  deletedAt: true,
  user: { select: { name: true } },
} as const satisfies Prisma.SalesUserSelect;

export interface ZoneLabelNode {
  employeeCode: string;
  isActive: boolean;
  deletedAt: Date | null;
  user: { name: string | null } | null;
}

/** "Name · CODE" for a filled ZNM; the code alone for a vacant ZNM position (or a nameless one). */
export function zoneLabelOf(znm: ZoneLabelNode): string {
  const code = znm.employeeCode.trim();
  const name = znm.user?.name?.trim();
  if (znm.deletedAt == null && znm.isActive && name) return `${name} · ${code}`;
  return code;
}

/**
 * Label for a STORED zone key: 'UNZONED' ⇒ "No zone"; a ZNM id ⇒ its label; anything else (a pre-2026-12-01 free-text
 * key, a ZNM row that no longer exists) ⇒ the key itself, never hidden.
 */
export function labelForZoneKey(zoneKey: string | null | undefined, znmById: ReadonlyMap<string, ZoneLabelNode>): string {
  if (!zoneKey || zoneKey === UNZONED) return NO_ZONE_LABEL;
  const znm = znmById.get(zoneKey);
  return znm ? zoneLabelOf(znm) : zoneKey;
}
