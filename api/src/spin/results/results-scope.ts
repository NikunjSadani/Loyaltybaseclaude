/**
 * Spin-the-Wheel results — who is asking and which list entries they may see (SPIN-WHEEL-MODULE-PLAN.md §3, §14.6).
 *
 * `visibleEntries(scope, campaignId)` is THE filter: every list, count, detail and export of this folder starts from it, so
 * a total always equals the rows the caller can open.
 *
 *   Sales         themselves + everyone below them (descendantSalesUserIds)
 *   Zonal admin   their zone (zoneMembers); an unusable zone sees nothing, with the reason
 *
 * An entry belongs to a member when its linked outlet has an active assignment to that member. Only when the entry is not
 * linked, or its outlet has no active assignment at all, does the employee from the upload decide. The free-text zone of
 * the wheel list is never used here. An assignment to (or an uploaded code of) a REMOVED employee counts as none.
 */
import { ForbiddenException } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import type { JwtPayload } from '../../common/decorators/current-user.decorator';
import { descendantSalesUserIds, type SalesUserEdge } from '../../sales/sales-hierarchy-access.helper';
import { isZonalLevel, loadZonalInfo, zoneMembers, ZONAL_ADMIN_ROLE, type ZoneStatus } from '../../sales/zonal';
import { SPIN_CLIENT_VIEW_ROLES, SPIN_GIFSY_ROLES, SPIN_SALES_ROLES } from '../access/spin-access.constants';

/** GIFSY = everything; CLIENT = client admin / MIS; FIELD = sales and zonal admin. Decides which fields are returned. */
export type SpinViewerKind = 'GIFSY' | 'CLIENT' | 'FIELD';

export interface SpinResultsScope {
  kind: SpinViewerKind;
  clientId: string;
  userId: string;
  role: string;
  /** Employees whose outlets are visible. Null = the whole client. */
  members: ReadonlySet<string> | null;
  info: SpinScopeInfo;
}

/** Sent with every reply, so the screen can say whose outlets these are and why a list is empty. */
export interface SpinScopeInfo {
  covers: 'CLIENT' | 'TEAM' | 'ZONE';
  zone: { label: string; status: ZoneStatus | 'NO_POSITION' } | null;
  notice: string | null;
}

export type SpinScopeReader = { salesUser: Pick<Prisma.TransactionClient['salesUser'], 'findFirst' | 'findMany'> };

const ZONE_NOTICES: Record<ZoneStatus, string | null> = {
  OK: null,
  NO_ZONE: 'Your zone is not set, so there are no outlets to show. Ask head office to set it on the Employee hierarchy page.',
  ZNM_INVALID: 'Your zone is not set up correctly, so there are no outlets to show. Ask head office to fix it on the Employee hierarchy page.',
  ZNM_INACTIVE: 'The manager position of your zone is vacant. Outlets of the team below it are shown.',
  ZNM_REMOVED: 'The manager position of your zone was removed. Outlets of the team below it are shown. Ask head office to set your zone again.',
};
export const NO_POSITION_NOTICE = 'Your position was not found in the employee hierarchy, so there are no outlets to show. Ask head office to add you.';

const includes = (roles: readonly string[], role: string) => roles.includes(role);

/** Client and person come from the signed-in user only. Any role without wheel results is refused. */
export async function loadResultsScope(db: SpinScopeReader, user: JwtPayload): Promise<SpinResultsScope> {
  const { clientId, sub: userId, role } = user;
  if (!clientId) throw new ForbiddenException('No brand on this session.');
  const base = { clientId, userId, role };
  const wholeClient = { members: null, info: { covers: 'CLIENT', zone: null, notice: null } as const };
  if (includes(SPIN_GIFSY_ROLES, role) && user.assumed === true) return { kind: 'GIFSY', ...base, ...wholeClient };
  if (includes(SPIN_CLIENT_VIEW_ROLES, role)) return { kind: 'CLIENT', ...base, ...wholeClient };
  const zonalRole = role === ZONAL_ADMIN_ROLE;
  if (!zonalRole && !includes(SPIN_SALES_ROLES, role)) throw new ForbiddenException('Your role cannot open wheel results.');

  const field = (covers: 'TEAM' | 'ZONE', members: ReadonlySet<string>, zone: SpinScopeInfo['zone'], notice: string | null): SpinResultsScope => ({
    kind: 'FIELD',
    ...base,
    members,
    info: { covers, zone, notice },
  });
  const me = await db.salesUser.findFirst({
    where: { userId, clientId, deletedAt: null },
    select: { id: true, hierarchyLevel: { select: { code: true } } },
  });
  // A sales login sitting on a zonal position is treated as zonal, never as the manager of a downline.
  const zonal = zonalRole || isZonalLevel(me?.hierarchyLevel.code);
  const info = me && zonal ? await loadZonalInfo(db, clientId, me.id) : null;
  if (!me || (zonal && !info)) {
    return field(zonal ? 'ZONE' : 'TEAM', new Set(), zonal ? { label: '', status: 'NO_POSITION' } : null, NO_POSITION_NOTICE);
  }

  // Removed people included, so the walk goes through them; the helpers never return them.
  const people = await db.salesUser.findMany({
    where: { clientId },
    select: { id: true, reportingToId: true, isActive: true, deletedAt: true, hierarchyLevel: { select: { code: true } } },
  });
  const edges: SalesUserEdge[] = people;
  if (!info) return field('TEAM', descendantSalesUserIds(me.id, edges), null, null);
  const levels = new Map(people.map((p) => [p.id, p.hierarchyLevel.code]));
  const members = zoneMembers(info.znmSalesUserId, edges, { levelCodeOf: (id) => levels.get(id) ?? null });
  return field('ZONE', members, { label: info.label, status: info.zoneStatus }, ZONE_NOTICES[info.zoneStatus]);
}

/** Someone still in this client's team. */
const present = (clientId: string) => ({ clientId, deletedAt: null }) satisfies Prisma.SalesUserWhereInput;

/** An outlet assignment that counts. */
export const activeAssignment = (clientId: string) =>
  ({ unassignedAt: null, salesUser: present(clientId) }) satisfies Prisma.SalesUserAssignmentWhereInput;

/** Not linked, or the linked outlet has no active assignment: only then does the uploaded employee decide. */
const uploadDecides = (clientId: string): Prisma.SpinEntryWhereInput => ({
  OR: [{ outletId: null }, { outlet: { salesAssignments: { none: activeAssignment(clientId) } } }],
});

/** THE visibility filter: the entries of one campaign this caller may see. */
export function visibleEntries(scope: SpinResultsScope, campaignId: string): Prisma.SpinEntryWhereInput {
  const { clientId, members } = scope;
  const own = { clientId, campaignId };
  if (!members) return own;
  const inTeam = { in: [...members] };
  return {
    ...own,
    OR: [
      { outlet: { salesAssignments: { some: { ...activeAssignment(clientId), salesUserId: inTeam } } } },
      { AND: [uploadDecides(clientId), { salesUserId: inTeam, salesUser: present(clientId) }] },
    ],
  };
}

/** Entries no employee is mapped to ("not mapped to anyone"). Add it to `visibleEntries`. */
export function notMappedToAnyone(clientId: string): Prisma.SpinEntryWhereInput {
  return { AND: [uploadDecides(clientId), { OR: [{ salesUserId: null }, { salesUser: { NOT: present(clientId) } }] }] };
}
