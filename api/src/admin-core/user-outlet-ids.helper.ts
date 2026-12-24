import type { Prisma } from '@prisma/client';
import { normalizePhoneLast10 } from '../common/partner-group.helper';

/**
 * User Accounts "Outlet ID" column + outlet-ID search (GET /admin/users).
 *
 * Which outlets a login covers mirrors the OPERABLE-context rule of `resolveOperableContexts`
 * (common/partner-group.helper.ts) — the same rule the partner app uses for outlet switching:
 *   - the login's OWN partner: `userId = login`, same tenant, `deletedAt: null`, NOT a parent;
 *     its non-deleted outlets (primary = isPrimary desc, createdAt asc — the login/eligibility rule);
 *   - plus login-less SIBLING partners: same `groupId`, `userId: null`, NOT a parent, `deletedAt: null`,
 *     whose phone ends with the login's last-10-digit phone; only their ACTIVE non-deleted outlets
 *     (OPERABLE_OUTLET_SELECT — a sibling without an active outlet is not operable).
 * The displayed code is ALWAYS the login's own primary outlet; siblings only feed the "+N" count and
 * the search. Every query is tenant-pinned; everything is batched per page (never per row).
 *
 * The Session Report's "Outlet ID" / "Outlet Name" columns (reports.service sessionReport) list the SAME
 * outlets (resolveTenantLoginOutletLists — one tenant-wide read), assembled by the same `assemble`, so the
 * users page's "code +N" and the report's "; "-separated lists always describe the same set in the same order.
 */

type Db = Pick<Prisma.TransactionClient, 'channelPartner'>;

const PRIMARY_FIRST: Prisma.OutletOrderByWithRelationInput[] = [{ isPrimary: 'desc' }, { createdAt: 'asc' }];

/**
 * Escape LIKE metacharacters so a typed "%" or "_" (or "\") matches literally. Prisma 7.8 passes a
 * `startsWith` value straight into `ILIKE ($1 || '%')` WITHOUT escaping (verified against the
 * installed client's generated SQL), and Postgres' default LIKE escape character is the backslash.
 */
export function escapeLikePattern(s: string): string {
  return s.replace(/[\\%_]/g, (c) => `\\${c}`);
}

/** The partner filter shared by the column lookup and the search: tenant, not deleted, not a parent. */
function livePartner(clientId: string) {
  return { clientId, deletedAt: null, isParent: false } as const;
}

/** User-where branch: the login's OWN partner has a non-deleted outlet whose code starts with the prefix. */
export function ownOutletCodeSearchWhere(clientId: string, escapedPrefix: string): Prisma.UserWhereInput {
  return {
    channelPartner: {
      ...livePartner(clientId),
      outlets: {
        some: { clientId, deletedAt: null, outletCode: { startsWith: escapedPrefix, mode: 'insensitive' } },
      },
    },
  };
}

/**
 * Login ids that OPERATE a login-less sibling whose ACTIVE outlet code starts with the prefix. Two
 * batched queries regardless of result size (siblings by code, then the logins of those groups);
 * the phone match is the operable rule (sibling.phone ends with the login's last-10 digits).
 */
export async function loginIdsOperatingMatchingSiblings(
  db: Db,
  clientId: string,
  escapedPrefix: string,
): Promise<string[]> {
  const siblings = await db.channelPartner.findMany({
    where: {
      ...livePartner(clientId),
      userId: null,
      groupId: { not: null },
      outlets: {
        some: {
          clientId,
          isActive: true,
          deletedAt: null,
          outletCode: { startsWith: escapedPrefix, mode: 'insensitive' },
        },
      },
    },
    select: { groupId: true, phone: true },
  });
  const phonesByGroup = new Map<string, string[]>();
  for (const s of siblings) {
    if (!s.groupId || !s.phone) continue;
    const list = phonesByGroup.get(s.groupId) ?? [];
    list.push(s.phone);
    phonesByGroup.set(s.groupId, list);
  }
  if (phonesByGroup.size === 0) return [];

  const logins = await db.channelPartner.findMany({
    where: { ...livePartner(clientId), userId: { not: null }, groupId: { in: [...phonesByGroup.keys()] } },
    select: { userId: true, groupId: true, user: { select: { phone: true } } },
  });
  const ids = new Set<string>();
  for (const l of logins) {
    const last10 = normalizePhoneLast10(l.user?.phone);
    if (!l.userId || !l.groupId || !last10) continue;
    if ((phonesByGroup.get(l.groupId) ?? []).some((p) => p.endsWith(last10))) ids.add(l.userId);
  }
  return [...ids];
}

export interface LoginOutletIds {
  outletCode: string | null;
  additionalOutletCount: number;
}

/** One outlet a login operates: the client's outlet code + the outlet's own name (Outlet.name). */
export interface LoginOutlet {
  outletCode: string;
  name: string;
}

/**
 * Every outlet a login operates, in ONE stable order: own outlets first (primary first, then oldest, then id),
 * then each operable sibling partner (oldest partner first, then id) with its active outlets in the same order.
 * `ownCount` = how many of `outlets` are the login's own (the users page shows own[0] as the Outlet ID).
 */
export interface LoginOutletList {
  outlets: LoginOutlet[];
  ownCount: number;
}

/** Outlet order inside a partner — primary first (the login/eligibility rule), id as a deterministic tie-break. */
const OUTLET_ORDER: Prisma.OutletOrderByWithRelationInput[] = [...PRIMARY_FIRST, { id: 'asc' }];
/** Sibling-partner order — oldest first, id tie-break. */
const PARTNER_ORDER: Prisma.ChannelPartnerOrderByWithRelationInput[] = [{ createdAt: 'asc' }, { id: 'asc' }];
/** Selected per outlet. clientId + isActive feed the in-memory tenant / active re-check in `assemble`. */
const OUTLET_FIELDS = { outletCode: true, name: true, clientId: true, isActive: true } as const;

type OutletRow = { outletCode: string; name: string; clientId: string; isActive: boolean };
type OwnRow = { userId: string | null; groupId: string | null; clientId: string; outlets: OutletRow[] };
type SiblingRow = { groupId: string | null; phone: string | null; clientId: string; outlets: OutletRow[] };

/**
 * The ONE place the operable-context rule is applied to fetched rows (both fetch strategies below feed it, so the
 * users page and the Session Report can never disagree). Defence in depth: rows/outlets of another tenant are
 * dropped here even if a query ever returned them; sibling outlets must be ACTIVE (own outlets need only be live).
 */
function assemble(
  clientId: string,
  logins: { id: string; phone: string | null }[],
  owns: OwnRow[],
  siblings: SiblingRow[],
): Map<string, LoginOutletList> {
  const out = new Map<string, LoginOutletList>();
  const phoneById = new Map(logins.map((l) => [l.id, l.phone]));
  const toOutlet = (o: OutletRow): LoginOutlet => ({ outletCode: o.outletCode, name: o.name });

  const siblingsByGroup = new Map<string, SiblingRow[]>();
  for (const s of siblings) {
    if (s.clientId !== clientId || !s.groupId || !s.phone) continue;
    const list = siblingsByGroup.get(s.groupId) ?? [];
    list.push(s);
    siblingsByGroup.set(s.groupId, list);
  }

  for (const o of owns) {
    if (!o.userId || o.clientId !== clientId || !phoneById.has(o.userId)) continue;
    const own = o.outlets.filter((x) => x.clientId === clientId).map(toOutlet);
    const sib: LoginOutlet[] = [];
    const last10 = normalizePhoneLast10(phoneById.get(o.userId));
    if (o.groupId && last10) {
      for (const s of siblingsByGroup.get(o.groupId) ?? []) {
        if (!s.phone!.endsWith(last10)) continue;
        for (const x of s.outlets) if (x.clientId === clientId && x.isActive) sib.push(toOutlet(x));
      }
    }
    out.set(o.userId, { outlets: [...own, ...sib], ownCount: own.length });
  }
  return out;
}

/**
 * Per-PAGE fetch (users page): 1 query for the page's own partners, plus 1 for siblings only when a grouped login
 * is on the page. Non-partner logins are absent from the map.
 */
export async function resolveLoginOutletLists(
  db: Db,
  clientId: string,
  logins: { id: string; phone: string | null }[],
): Promise<Map<string, LoginOutletList>> {
  if (logins.length === 0) return new Map();

  const owns = await db.channelPartner.findMany({
    where: { ...livePartner(clientId), userId: { in: logins.map((l) => l.id) } },
    select: {
      userId: true,
      groupId: true,
      clientId: true,
      outlets: { where: { clientId, deletedAt: null }, select: OUTLET_FIELDS, orderBy: OUTLET_ORDER },
    },
  });

  // Siblings are only operable by a grouped login WITH a phone — skip the second read otherwise.
  const phoneById = new Map(logins.map((l) => [l.id, l.phone]));
  const groupIds = [
    ...new Set(
      owns
        .filter((o) => o.groupId && o.userId && normalizePhoneLast10(phoneById.get(o.userId)))
        .map((o) => o.groupId as string),
    ),
  ];
  const siblings =
    groupIds.length > 0
      ? await db.channelPartner.findMany({
          where: { ...livePartner(clientId), userId: null, groupId: { in: groupIds } },
          select: {
            groupId: true,
            phone: true,
            clientId: true,
            outlets: { where: { clientId, isActive: true, deletedAt: null }, select: OUTLET_FIELDS, orderBy: OUTLET_ORDER },
          },
          orderBy: PARTNER_ORDER,
        })
      : [];
  return assemble(clientId, logins, owns, siblings);
}

/**
 * TENANT-WIDE fetch (Session Report — every tenant user at once, ~10k for Bajaj): ONE channelPartner read for the
 * whole tenant (login partners + login-less grouped siblings), no per-row and no huge `userId IN (...)` list.
 * Same rule as resolveLoginOutletLists via `assemble`.
 */
export async function resolveTenantLoginOutletLists(
  db: Db,
  clientId: string,
  logins: { id: string; phone: string | null }[],
): Promise<Map<string, LoginOutletList>> {
  if (!clientId || logins.length === 0) return new Map();

  const rows = await db.channelPartner.findMany({
    where: {
      ...livePartner(clientId),
      OR: [{ userId: { not: null } }, { userId: null, groupId: { not: null } }],
    },
    select: {
      userId: true,
      groupId: true,
      phone: true,
      clientId: true,
      outlets: { where: { clientId, deletedAt: null }, select: OUTLET_FIELDS, orderBy: OUTLET_ORDER },
    },
    orderBy: PARTNER_ORDER,
  });
  const owns = rows.filter((r) => r.userId !== null);
  const siblings = rows.filter((r) => r.userId === null); // active-only is enforced in `assemble`
  return assemble(clientId, logins, owns, siblings);
}

/**
 * Users page "Outlet ID" + "+N": the login's own primary outlet code + how many MORE outlets it can operate
 * (own extra outlets + operable siblings' active outlets) — derived from resolveLoginOutletLists so it always
 * agrees with the Session Report's outlet lists.
 */
export async function resolveLoginOutletIds(
  db: Db,
  clientId: string,
  logins: { id: string; phone: string | null }[],
): Promise<Map<string, LoginOutletIds>> {
  const lists = await resolveLoginOutletLists(db, clientId, logins);
  const out = new Map<string, LoginOutletIds>();
  for (const [userId, l] of lists) {
    out.set(userId, {
      outletCode: l.ownCount > 0 ? l.outlets[0].outletCode : null,
      additionalOutletCount: l.outlets.length - (l.ownCount > 0 ? 1 : 0),
    });
  }
  return out;
}
