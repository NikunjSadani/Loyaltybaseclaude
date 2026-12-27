/**
 * Spin-the-Wheel — loads everything `evaluateSpinList` needs in a fixed number of queries, whatever the row count (outlet
 * details in chunks of 1,000). Never one query per row.
 */
import type { Prisma, SpinCampaign, UserRole } from '@prisma/client';
import type { PrismaService } from '../../prisma/prisma.service';
import { isZonalLevel } from '../../sales/zonal';
import { SCRATCH_STAFF_ROLES } from '../../scratch/redeem/redeem.rules';
import { entryMobile, normaliseSpinMobile, outletMobile, SPIN_OUTLET_LINKS, type SpinOutletPhones } from '../core';
import type { ListedEntry, ListEmployee, RegisteredOutlet, SpinListContext, SpinSpinsMode } from './spin-list.evaluate';
import { bareDigits, cleanText, outletIdKey } from './spin-list.parse';

export type Db = PrismaService | Prisma.TransactionClient;

const CHUNK = 1_000;
export const chunksOf = <T>(items: readonly T[], size = CHUNK): T[][] =>
  Array.from({ length: Math.ceil(items.length / size) }, (_, i) => items.slice(i * size, (i + 1) * size));

const OUTLET_SELECT = { ...SPIN_OUTLET_LINKS, outletCode: true, name: true, isActive: true } as const satisfies Prisma.OutletSelect;
type OutletRow = Prisma.OutletGetPayload<{ select: typeof OUTLET_SELECT }>;

/** Every usable number on the outlet, its partner and the partner's login. */
function allMobiles(o: SpinOutletPhones): string[] {
  const found = [o.partner?.user?.phone, o.partner?.phone, o.phone].map((p) => normaliseSpinMobile(p));
  return [...new Set(found.flatMap((m) => ('mobile' in m ? [m.mobile] : [])))];
}

function toRegistered(o: OutletRow, clientId: string): RegisteredOutlet {
  const m = outletMobile(o, clientId);
  return {
    id: o.id,
    code: o.outletCode.trim(),
    name: o.name,
    state: o.state,
    partnerId: o.partnerId,
    mobile: m.state === 'HELD' ? m.mobile : null,
    blocked: m.state === 'BLOCKED' ? m.reason : null,
    knownMobiles: allMobiles(o),
    isActive: o.isActive,
  };
}

/** Registered outlets by ID; removed ones are left out. */
export async function loadOutlets(db: Db, clientId: string, ids: Iterable<string>): Promise<RegisteredOutlet[]> {
  const out: RegisteredOutlet[] = [];
  for (const part of chunksOf([...new Set(ids)])) {
    const rows = await db.outlet.findMany({ where: { id: { in: part }, clientId, deletedAt: null }, select: OUTLET_SELECT });
    out.push(...rows.map((o) => toRegistered(o, clientId)));
  }
  return out;
}

/**
 * IDs of registered outlets whose outlet ID has the same `outletIdKey`; with `orZeros` also those whose number differs only by
 * leading zeros. SQL compares only letters and digits, which finds them all and a few too many; the ONE normaliser then decides.
 */
export async function outletIdsByCode(db: Db, clientId: string, codes: Iterable<string>, orZeros = false): Promise<string[]> {
  const given = [...codes].filter((c) => cleanText(c));
  const keys = new Set(given.map(outletIdKey));
  const digits = new Set(orZeros ? given.flatMap((c) => bareDigits(c) ?? []) : []);
  if (keys.size === 0) return [];
  const loose = [...new Set([...keys].map((k) => k.slice('ID:'.length).replace(/[^A-Za-z0-9]/g, '').toUpperCase().replace(/^0+/, '')))];
  const rows = await db.$queryRaw<{ id: string; code: string }[]>`
    SELECT id, "outletCode" AS code FROM outlets
     WHERE "clientId" = ${clientId} AND "deletedAt" IS NULL AND ltrim(upper(regexp_replace("outletCode", '[^A-Za-z0-9]', '', 'g')), '0') = ANY(${loose})`;
  return rows.filter((r) => cleanText(r.code) && (keys.has(outletIdKey(r.code)) || digits.has(bareDigits(r.code) ?? ''))).map((r) => r.id);
}

/** Outlets where ANY of the three phones is one of these mobiles; the caller keeps those whose `knownMobiles` match. */
export async function outletIdsByMobile(db: Db, clientId: string, mobiles: Iterable<string>): Promise<string[]> {
  const list = [...new Set(mobiles)];
  if (list.length === 0) return [];
  const rows = await db.$queryRaw<{ id: string }[]>`
    SELECT o.id FROM outlets o
      LEFT JOIN channel_partners p ON p.id = o."partnerId"
      LEFT JOIN users u ON u.id = p."userId"
     WHERE o."clientId" = ${clientId} AND o."deletedAt" IS NULL
       AND (right(regexp_replace(o.phone, '[^0-9]', '', 'g'), 10) = ANY(${list})
         OR right(regexp_replace(p.phone, '[^0-9]', '', 'g'), 10) = ANY(${list})
         OR right(regexp_replace(u.phone, '[^0-9]', '', 'g'), 10) = ANY(${list}))`;
  return rows.map((r) => r.id);
}

/** Mobiles of this client's active staff logins (operators and sales, not outlets or vendors). */
export async function loadStaffMobiles(db: Db, clientId: string): Promise<Set<string>> {
  const users = await db.user.findMany({
    where: { clientId, status: 'ACTIVE', deletedAt: null, role: { in: SCRATCH_STAFF_ROLES as unknown as UserRole[] } },
    select: { phone: true },
  });
  return new Set(users.map((u) => normaliseSpinMobile(u.phone)).flatMap((m) => ('mobile' in m ? [m.mobile] : [])));
}

export async function loadEmployees(db: Db, clientId: string): Promise<ListEmployee[]> {
  const rows = await db.salesUser.findMany({
    where: { clientId },
    select: { id: true, employeeCode: true, isActive: true, deletedAt: true, hierarchyLevel: { select: { code: true } } },
  });
  return rows.map((r) => ({ id: r.id, code: r.employeeCode, isActive: r.isActive, removed: r.deletedAt != null, zonal: isZonalLevel(r.hierarchyLevel.code) }));
}

/** Mobiles each entry had before "Change mobile" or "Link to outlet", by entry ID. */
async function loadEarlierMobiles(db: Db, clientId: string, campaignId: string): Promise<Map<string, string[]>> {
  const rows = await db.spinChange.findMany({
    where: { clientId, campaignId, entityType: 'ENTRY', action: { in: ['ENTRY_MOBILE', 'ENTRY_LINK'] } },
    select: { entityId: true, before: true, after: true },
  });
  const out = new Map<string, string[]>();
  for (const r of rows) {
    for (const v of [r.before, r.after]) {
      const mobile = v && typeof v === 'object' && !Array.isArray(v) ? v.mobile : null;
      if (typeof mobile === 'string') out.set(r.entityId, [...(out.get(r.entityId) ?? []), mobile]);
    }
  }
  return out;
}

/** Every entry of the campaign with its current, stored and earlier mobiles. */
export async function loadEntries(db: Db, clientId: string, campaignId: string): Promise<ListedEntry[]> {
  const where = { clientId, campaignId };
  const rows = await db.spinEntry.findMany({ where });
  const won = new Set((await db.spinWin.findMany({ where, select: { entryId: true } })).map((w) => w.entryId));
  const earlier = await loadEarlierMobiles(db, clientId, campaignId);
  const outlets = new Map<string, SpinOutletPhones>();
  for (const part of chunksOf([...new Set(rows.flatMap((r) => r.outletId ?? []))])) {
    // Removed ones included: such an entry is blocked, and its numbers stay known.
    const found = await db.outlet.findMany({ where: { id: { in: part } }, select: SPIN_OUTLET_LINKS });
    found.forEach((o) => outlets.set(o.id, o));
  }
  return rows.map((r) => {
    const outlet = r.outletId ? (outlets.get(r.outletId) ?? null) : null;
    const m = entryMobile({ ...r, outlet });
    const registered = outlet ? allMobiles(outlet) : [];
    // Loyaltybase holds a usable number, so the uploaded one is only what this outlet had before. While blocked it stays its own.
    const stale = m.state === 'HELD' && !registered.includes(r.mobile);
    return {
      ...r,
      currentMobile: m.state === 'BLOCKED' ? null : m.mobile,
      blocked: m.state === 'BLOCKED' ? m.reason : null,
      heldMobiles: stale ? registered : [r.mobile, ...registered],
      earlierMobiles: [...(stale ? [r.mobile] : []), ...(earlier.get(r.id) ?? [])],
      cases: r.casesPurchased?.toFixed(2) ?? null,
      staffMobileAccepted: r.staffMobileAcceptedAt != null,
      hasWon: won.has(r.id),
    };
  });
}

/** What may change on an entry without the campaign's FOR UPDATE lock (spins and wins), and its version for the rest. */
export interface EntryMark {
  id: string;
  version: number;
  spinsUsed: number;
  hasWon: boolean;
}
export const loadEntryMarks = (db: Db, clientId: string, campaignId: string): Promise<EntryMark[]> => db.$queryRaw<EntryMark[]>`
  SELECT e.id, e.version, e."spinsUsed", (w.id IS NOT NULL) AS "hasWon"
    FROM spin_entries e LEFT JOIN spin_wins w ON w."entryId" = e.id
   WHERE e."clientId" = ${clientId} AND e."campaignId" = ${campaignId}`;

/**
 * One short text that changes when anything OUTSIDE the entries that the list rules read has changed: registered outlets with
 * their partners and logins, staff numbers, employees, and the campaign's tiers and rules. Keep it in step with
 * `loadListContext`.
 */
export async function loadListStamp(db: Db, clientId: string, campaignId: string): Promise<string> {
  const [row] = await db.$queryRaw<{ stamp: string }[]>`
    WITH x(part, h) AS (
      SELECT 'outlet', hashtextextended(ROW(o.id, o."clientId", o."outletCode", o.name, o.state, o."partnerId", o."isActive", o.phone, o."deletedAt",
                                            p."clientId", p.phone, p."deletedAt", u.id, u."clientId", u.phone, u.status, u."deletedAt")::text, 0)
        FROM outlets o LEFT JOIN channel_partners p ON p.id = o."partnerId" LEFT JOIN users u ON u.id = p."userId"
       WHERE o."clientId" = ${clientId}
      UNION ALL
      SELECT 'staff', hashtextextended(ROW(id, phone)::text, 0) FROM users
       WHERE "clientId" = ${clientId} AND status = 'ACTIVE' AND "deletedAt" IS NULL AND role::text = ANY(${[...SCRATCH_STAFF_ROLES]})
      UNION ALL
      SELECT 'employee', hashtextextended(ROW(s.id, s."employeeCode", s."isActive", s."deletedAt", l.code)::text, 0)
        FROM sales_users s JOIN sales_hierarchy_levels l ON l.id = s."hierarchyLevelId" WHERE s."clientId" = ${clientId}
      UNION ALL
      SELECT 'tier', hashtextextended(ROW(id, name, "nameKey")::text, 0) FROM spin_tiers WHERE "campaignId" = ${campaignId}
      UNION ALL
      SELECT 'rule', hashtextextended(ROW("tierId", "zoneKey", "zoneName")::text, 0) FROM spin_rules WHERE "campaignId" = ${campaignId}
    )
    SELECT coalesce(string_agg(part || ':' || n || ':' || total, '/' ORDER BY part), '') AS stamp
      FROM (SELECT part, count(*) AS n, sum(h::numeric) AS total FROM x GROUP BY part) t`;
  return row.stamp;
}

/** IDs of entries that are not linked. They may have been registered since, which decides what they may share. */
export const unlinkedCodes = (entries: readonly ListedEntry[]): string[] => entries.flatMap((e) => (!e.outletId && e.outletCode ? [e.outletCode] : []));

export async function loadListContext(
  db: Db,
  q: { campaign: SpinCampaign; now: Date; spinsMode: SpinSpinsMode; codes: readonly string[]; mobiles: readonly string[]; pickedIds: readonly string[] },
): Promise<SpinListContext> {
  const { clientId, id: campaignId } = q.campaign;
  const where = { clientId, campaignId };
  // One after the other: inside a transaction there is only one connection.
  const entries = await loadEntries(db, clientId, campaignId);
  const mobiles = new Set(q.mobiles);
  const ids = [
    ...q.pickedIds,
    ...(await outletIdsByCode(db, clientId, [...q.codes, ...unlinkedCodes(entries)], true)),
    ...(await outletIdsByMobile(db, clientId, mobiles)),
  ];
  return {
    campaign: q.campaign,
    now: q.now,
    spinsMode: q.spinsMode,
    entries,
    outlets: await loadOutlets(db, clientId, ids),
    tiers: (
      await db.spinTier.findMany({ where, select: { id: true, name: true, nameKey: true, prizes: { where: { retiredAt: null, stock: { gt: 0 } }, select: { id: true }, take: 1 } } })
    ).map(({ prizes, ...t }) => ({ ...t, hasStock: prizes.length > 0 })),
    rules: await db.spinRule.findMany({ where, select: { tierId: true, zoneKey: true, zoneName: true } }),
    staffMobiles: await loadStaffMobiles(db, clientId),
    employees: await loadEmployees(db, clientId),
  };
}
