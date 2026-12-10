import type { Prisma } from '@prisma/client';
import { HIERARCHY_MAX_HOPS, type SalesUserEdge } from './sales-hierarchy-access.helper';

/**
 * ZONAL ADMIN ("ZTMSE" at Pladis) — the ONE shared zone rule (owner decisions 2026-12-10, ⚠️ PLATFORM-WIDE).
 *
 * A zonal admin is a SIDE position in the Employee hierarchy: a SalesUser whose level has the internal code
 * 'ZONAL' (level number 50, display name = the client's label). It is NOT a rung of the 6-rung ladder
 * (HIERARCHY_RUNG_CODES), nobody reports to it, and it reports to the nearest NSM above its zone (or nobody).
 * Its login carries UserRole ZONAL_ADMIN.
 *
 * Its ZONE is stored on its own position: `SalesUser.zoneZnmId` → the ZNM whose team it covers. THE zone rule
 * (used by scratch cards in phase 1 and by the zone-limited admin portal in phase 2):
 *
 *     zone(ztmse) = the linked ZNM + every descendant of that ZNM (descendantSalesUserIds semantics:
 *                   removed middle managers are walked THROUGH, never returned unless includeDeleted)
 *
 * and it never contains a ZONAL-level id (a zonal admin is never a member of any zone, its own included).
 *
 * Nothing here writes. Pure functions take plain edge arrays (unit-testable); the loaders take any Prisma
 * client or transaction client.
 */

export const ZONAL_LEVEL_CODE = 'ZONAL' as const;
/** The `SalesHierarchyLevel.level` of the side level — far above the 1..6 ladder, never parked by a save. */
export const ZONAL_LEVEL_NUMBER = 50;
/** Every side-level code (not part of the reporting ladder). Today only ZONAL. */
export const SIDE_LEVEL_CODES: readonly string[] = [ZONAL_LEVEL_CODE];
/** The login role of a zonal admin. */
export const ZONAL_ADMIN_ROLE = 'ZONAL_ADMIN' as const;
/** The generic display label when a client has not named the level. */
export const ZONAL_DEFAULT_LABEL = 'Zonal admin';
/** The ladder rung a zone hangs from, and the rung a zonal admin reports to (internal codes, every tenant). */
export const ZNM_LEVEL_CODE = 'ZNM';
export const NSM_LEVEL_CODE = 'NSM';

function normCode(code: string | null | undefined): string {
  return typeof code === 'string' ? code.trim().toUpperCase() : '';
}

/** True for the zonal side level's code (trim + case-insensitive). */
export function isZonalLevel(code: string | null | undefined): boolean {
  return normCode(code) === ZONAL_LEVEL_CODE;
}

/** True for ANY side-level code — a position that is never part of the reporting chain. */
export function isSideLevel(code: string | null | undefined): boolean {
  const c = normCode(code);
  return c !== '' && SIDE_LEVEL_CODES.includes(c);
}

/**
 * OK            the linked ZNM is live, active and at the ZNM level
 * NO_ZONE       no ZNM linked
 * ZNM_INACTIVE  the ZNM position is inactive (e.g. vacant) — the zone still exists
 * ZNM_REMOVED   the ZNM position was removed (soft-deleted)
 * ZNM_INVALID   the link points at nobody in this tenant, or at someone who is not a ZNM
 */
export type ZoneStatus = 'OK' | 'NO_ZONE' | 'ZNM_INACTIVE' | 'ZNM_REMOVED' | 'ZNM_INVALID';

export interface ZonalInfo {
  /** The zonal admin's own SalesUser id. */
  salesUserId: string;
  /** The linked ZNM's SalesUser id; null for NO_ZONE and ZNM_INVALID (never hand out an unusable id). */
  znmSalesUserId: string | null;
  zoneStatus: ZoneStatus;
  /** The client's display label for the level (e.g. 'ZTMSE'). */
  label: string;
}

export function zoneStatusOf(
  znmId: string | null,
  znm: { deletedAt: Date | null; isActive: boolean; levelCode: string | null } | undefined,
): ZoneStatus {
  if (!znmId) return 'NO_ZONE';
  if (!znm) return 'ZNM_INVALID';
  if (normCode(znm.levelCode) !== ZNM_LEVEL_CODE) return 'ZNM_INVALID';
  if (znm.deletedAt != null) return 'ZNM_REMOVED';
  if (!znm.isActive) return 'ZNM_INACTIVE';
  return 'OK';
}

/** The znmSalesUserId a ZonalInfo carries for a status (null when the link is unusable). */
function usableZnmId(znmId: string | null, status: ZoneStatus): string | null {
  return status === 'NO_ZONE' || status === 'ZNM_INVALID' ? null : znmId;
}

/**
 * THE zone rule: the ZNM + every descendant (walking `reportingToId` down), exactly like
 * descendantSalesUserIds (sales-hierarchy-access.helper.ts): a REMOVED (soft-deleted) node is walked THROUGH —
 * its reports stay in the zone — but is itself returned only with `includeDeleted` (use that only to find
 * cards still held by removed people, never for membership). Cycle-safe.
 *
 * - Empty for a null znmId, an id not in `edges` (other tenant / unknown), or — when `levelCodeOf` is given —
 *   an id whose level is not ZNM.
 * - The ZNM itself is excluded when removed, unless `includeDeleted`.
 * - Never contains a ZONAL-level id (needs `levelCodeOf`), and the walk does not descend through a ZONAL node
 *   (nobody may report to a zonal admin; anything under one is corrupt data, never part of a zone).
 */
export function zoneMembers(
  znmId: string | null,
  edges: SalesUserEdge[],
  opts: { includeDeleted?: boolean; levelCodeOf?: (id: string) => string | null } = {},
): Set<string> {
  const out = new Set<string>();
  if (!znmId) return out;
  const byId = new Map<string, SalesUserEdge>();
  const childrenOf = new Map<string, string[]>();
  for (const e of edges) {
    byId.set(e.id, e);
    if (!e.reportingToId) continue;
    const arr = childrenOf.get(e.reportingToId) ?? [];
    arr.push(e.id);
    childrenOf.set(e.reportingToId, arr);
  }
  const root = byId.get(znmId);
  if (!root) return out;
  const levelOf = opts.levelCodeOf;
  const isZonal = (id: string) => (levelOf ? isZonalLevel(levelOf(id)) : false);
  if (levelOf && normCode(levelOf(znmId)) !== ZNM_LEVEL_CODE) return out;

  const keep = (id: string) => {
    const e = byId.get(id);
    return !!e && (e.deletedAt == null || !!opts.includeDeleted);
  };
  if (keep(znmId)) out.add(znmId);
  const visited = new Set<string>([znmId]);
  const queue: string[] = [znmId];
  while (queue.length > 0) {
    const current = queue.shift() as string;
    for (const child of childrenOf.get(current) ?? []) {
      if (visited.has(child)) continue; // cycle guard
      visited.add(child);
      if (isZonal(child)) continue; // never a member, never walked through
      if (keep(child)) out.add(child);
      queue.push(child);
    }
  }
  return out;
}

/**
 * The person a zonal admin reports to: the nearest NSM-level position ABOVE the linked ZNM (walking up
 * through removed / vacant managers; a removed NSM is skipped, a vacant one is a valid manager — the ladder
 * treats vacant positions the same way). null when there is no zone or no NSM above it. Bounded + cycle-safe.
 */
export function zonalReportingTargetId(
  znmId: string | null,
  edges: SalesUserEdge[],
  levelCodeOf: (id: string) => string | null,
): string | null {
  if (!znmId) return null;
  const byId = new Map(edges.map((e) => [e.id, e]));
  const seen = new Set<string>([znmId]);
  let cur = byId.get(znmId)?.reportingToId ?? null;
  for (let hops = 0; cur && hops < HIERARCHY_MAX_HOPS; hops++) {
    if (seen.has(cur)) return null;
    seen.add(cur);
    const node = byId.get(cur);
    if (!node) return null;
    if (normCode(levelCodeOf(cur)) === NSM_LEVEL_CODE && node.deletedAt == null) return cur;
    cur = node.reportingToId;
  }
  return null;
}

// ─── Loaders ──────────────────────────────────────────────────────────────────

export type ZonalReader = { salesUser: Pick<Prisma.TransactionClient['salesUser'], 'findFirst' | 'findMany'> };

const ZNM_STATE_SELECT = {
  id: true,
  isActive: true,
  deletedAt: true,
  hierarchyLevel: { select: { code: true } },
} as const;

type ZnmState = { id: string; isActive: boolean; deletedAt: Date | null; hierarchyLevel: { code: string } | null };

function znmShape(z: ZnmState | null | undefined) {
  return z ? { deletedAt: z.deletedAt, isActive: z.isActive, levelCode: z.hierarchyLevel?.code ?? null } : undefined;
}

async function infoFor(
  db: ZonalReader,
  clientId: string,
  row: { id: string; zoneZnmId: string | null; hierarchyLevel: { code: string; name: string } | null } | null,
): Promise<ZonalInfo | null> {
  if (!row || !isZonalLevel(row.hierarchyLevel?.code)) return null;
  const znm = row.zoneZnmId
    ? ((await db.salesUser.findFirst({
        where: { id: row.zoneZnmId, clientId },
        select: ZNM_STATE_SELECT,
      })) as ZnmState | null)
    : null;
  const zoneStatus = zoneStatusOf(row.zoneZnmId, znmShape(znm));
  return {
    salesUserId: row.id,
    znmSalesUserId: usableZnmId(row.zoneZnmId, zoneStatus),
    zoneStatus,
    label: row.hierarchyLevel?.name?.trim() || ZONAL_DEFAULT_LABEL,
  };
}

const ZONAL_ROW_SELECT = {
  id: true,
  zoneZnmId: true,
  hierarchyLevel: { select: { code: true, name: true } },
} as const;

/** The zonal info of one POSITION (any state, removed included). null ⇒ not a zonal position in this tenant. */
export async function loadZonalInfo(db: ZonalReader, clientId: string, salesUserId: string): Promise<ZonalInfo | null> {
  if (!salesUserId) return null;
  const row = await db.salesUser.findFirst({ where: { id: salesUserId, clientId }, select: ZONAL_ROW_SELECT });
  return infoFor(db, clientId, row as Parameters<typeof infoFor>[2]);
}

/** The zonal info of a LOGIN (User.id) — its live (non-removed) zonal position. null ⇒ not a zonal admin. */
export async function loadZonalByUser(db: ZonalReader, clientId: string, userId: string): Promise<ZonalInfo | null> {
  if (!userId) return null;
  const row = await db.salesUser.findFirst({
    where: { userId, clientId, deletedAt: null },
    select: ZONAL_ROW_SELECT,
  });
  return infoFor(db, clientId, row as Parameters<typeof infoFor>[2]);
}

/** Every zonal position of the tenant (removed ones included — callers filter), keyed by SalesUser id. */
export async function loadZonalMap(db: ZonalReader, clientId: string): Promise<Map<string, ZonalInfo>> {
  const rows = ((await db.salesUser.findMany({
    where: { clientId, hierarchyLevel: { code: ZONAL_LEVEL_CODE } },
    select: ZONAL_ROW_SELECT,
  })) ?? []) as Array<{ id: string; zoneZnmId: string | null; hierarchyLevel: { code: string; name: string } | null }>;
  const out = new Map<string, ZonalInfo>();
  const zonal = rows.filter((r) => isZonalLevel(r.hierarchyLevel?.code));
  if (zonal.length === 0) return out;
  const znmIds = [...new Set(zonal.map((r) => r.zoneZnmId).filter((x): x is string => !!x))];
  const znms = znmIds.length
    ? (((await db.salesUser.findMany({ where: { clientId, id: { in: znmIds } }, select: ZNM_STATE_SELECT })) ??
        []) as ZnmState[])
    : [];
  const znmById = new Map(znms.map((z) => [z.id, z]));
  for (const r of zonal) {
    const zoneStatus = zoneStatusOf(r.zoneZnmId, znmShape(r.zoneZnmId ? znmById.get(r.zoneZnmId) : undefined));
    out.set(r.id, {
      salesUserId: r.id,
      znmSalesUserId: usableZnmId(r.zoneZnmId, zoneStatus),
      zoneStatus,
      label: r.hierarchyLevel?.name?.trim() || ZONAL_DEFAULT_LABEL,
    });
  }
  return out;
}

/**
 * The outlets a listing counts as "assigned" (same filter as sales.service LISTED_OUTLET: not admin-PARKED —
 * the OR keeps kycIntent NULL rows — and not soft-deleted). Kept inline so this module never imports the sales
 * service; zonal.spec pins it equal to LISTED_OUTLET.
 */
export const ZONE_LISTED_OUTLET = {
  OR: [{ kycIntent: null }, { kycIntent: { not: 'PARKED' as const } }],
  deletedAt: null,
};

export type ZoneOutletReader = ZonalReader & {
  salesUserAssignment: Pick<Prisma.TransactionClient['salesUserAssignment'], 'findMany'>;
};

/**
 * PHASE-2-READY (unused in phase 1). The outlets of a zone = the outlets with an ACTIVE assignment
 * (`unassignedAt: null`) to a LIVE zone member (zoneMembers without includeDeleted), restricted to listed
 * outlets of this tenant. A zonal admin's own assignments never count (it is never a zone member). Sorted,
 * de-duplicated. Empty for an unusable zone (null / unknown / not-a-ZNM id).
 */
export async function zoneOutletIds(db: ZoneOutletReader, clientId: string, znmId: string): Promise<string[]> {
  if (!znmId) return [];
  const rows = ((await db.salesUser.findMany({
    where: { clientId },
    select: { id: true, reportingToId: true, isActive: true, deletedAt: true, hierarchyLevel: { select: { code: true } } },
  })) ?? []) as Array<SalesUserEdge & { hierarchyLevel: { code: string } | null }>;
  const levelById = new Map(rows.map((r) => [r.id, r.hierarchyLevel?.code ?? null]));
  const members = zoneMembers(znmId, rows, { levelCodeOf: (id) => levelById.get(id) ?? null });
  if (members.size === 0) return [];
  const assignments = ((await db.salesUserAssignment.findMany({
    where: {
      salesUserId: { in: [...members] },
      unassignedAt: null,
      outletId: { not: null },
      outlet: { clientId, ...ZONE_LISTED_OUTLET },
    },
    select: { outletId: true },
  })) ?? []) as Array<{ outletId: string | null }>;
  return [...new Set(assignments.map((a) => a.outletId).filter((x): x is string => !!x))].sort();
}
