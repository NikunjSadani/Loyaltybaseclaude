/**
 * Overview "approved-KYC outlets only" scope (owner 2026-12-09, platform-wide, every client incl. Deoleo):
 * "show all the information as per the approved outlets only in the Overview".
 *
 * NO new definition — "approved" is the CANONICAL KYC gate the points engine and the payout tracker already use
 * (points-engine/points-compute-kyc.ts `loadOutletPayability` → kyc/kyc-eligibility.ts `isPartnerPayable` +
 * `resolveEffectiveKycStatus`): the outlet's owner's CURRENT KYC (latest submission, createdAt → updatedAt → id desc)
 * is exactly APPROVED (final Gifsy approval) AND the owner account is active and not removed. An outlet with no owner
 * linked = no KYC = not approved. An owner of ANOTHER client is never approved here. `Outlet.isActive` is NOT used.
 *
 * Applied ON THE SERVER (owner 2026-12-09 "approved only everywhere"): billing progress + its comparison + drill-downs
 * + Excel, same-store growth + Excel, the key-metric tiles (all but Pending KYC — the approval queue itself) + payout
 * summary, the Target vs Sales download launched from the Overview (`kycScope=APPROVED`), and the Daily Ops Digest's
 * billing block. Every excluded outlet is COUNTED and shown ("N outlets with KYC not yet
 * approved are not counted") — never silently dropped.
 */
import { BadRequestException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import type { PrismaService } from '../../prisma/prisma.service';
import { loadOutletPayability, type OutletPartnerFacts } from '../../points-engine/points-compute-kyc';

/** APPROVED = approved-KYC outlets only (the Overview); ALL = every live outlet (the pre-2026-12-09 behaviour). */
export type OverviewKycScope = 'APPROVED' | 'ALL';

/** The plain note shown on every Overview card / Excel About sheet. */
export const OVERVIEW_KYC_SCOPE_NOTE = 'Approved-KYC outlets only';

/** Longer form for the Excel About sheets. */
export const OVERVIEW_KYC_SCOPE_DEFINITION =
  'Only outlets whose KYC is currently approved by Gifsy are counted (the same rule as points and payouts: the ' +
  'owner’s latest KYC is approved and the owner account is active). Outlets still waiting for KYC approval, sent for ' +
  're-KYC, rejected, or with no KYC at all are left out and counted separately.';

/** "12 outlets with KYC not yet approved are not counted" (null when none). */
export function kycNotCountedWords(n: number): string | null {
  if (!(n > 0)) return null;
  return `${n.toLocaleString('en-IN')} ${n === 1 ? 'outlet' : 'outlets'} with KYC not yet approved ${n === 1 ? 'is' : 'are'} not counted`;
}

/** Validate an optional `kycScope` query value: absent / '' → `def`; APPROVED | ALL (case-insensitive). */
export function parseKycScope(raw: unknown, def: OverviewKycScope): OverviewKycScope {
  if (raw === undefined || raw === null) return def;
  if (typeof raw !== 'string') throw new BadRequestException('`kycScope` must be a single text value.');
  const v = raw.trim().toUpperCase();
  if (v === '') return def;
  if (v === 'APPROVED' || v === 'ALL') return v;
  throw new BadRequestException('`kycScope` must be APPROVED or ALL.');
}

/** The outlet relation select the approved check needs (= the engine's OUTLET_PARTNER_SELECT). */
export const APPROVED_OUTLET_SELECT = {
  partnerId: true,
  partner: { select: { clientId: true, isActive: true, deletedAt: true } },
} as const;

/**
 * The outlet codes (of `outlets`) whose KYC is approved — the engine's `loadOutletPayability` verbatim (ONE
 * kycSubmission read, tenant-scoped, N+1-free). Fail-closed: an outlet missing from the result is not approved.
 */
export async function loadApprovedOutletCodes(
  prisma: PrismaService,
  clientId: string,
  outlets: OutletPartnerFacts[],
): Promise<Set<string>> {
  if (outlets.length === 0) return new Set();
  const pay = await loadOutletPayability(prisma, clientId, outlets);
  const out = new Set<string>();
  for (const [code, p] of pay) if (p.payable) out.add(code);
  return out;
}

const LOWER = 'abcdefghijklmnopqrstuvwxyz';
const UPPER = LOWER.toUpperCase();

/**
 * SQL ORDER BY keys (ascending) that reproduce JavaScript `a.localeCompare(b)` (ICU, the resolver's id tie-break —
 * kyc-eligibility.ts `resolveEffectiveKycStatus`) for ids made of [A-Za-z0-9_-] (cuids, seed / import ids):
 *   1. primary  — case-insensitive, with ICU's punctuation order `_` < `-` < digits < letters: lower(id) with `_` / `-`
 *      mapped to chr(1) / chr(2), compared byte-wise ("C");
 *   2. tertiary — on a primary tie, lowercase sorts BEFORE uppercase (ICU default): id with the case swapped, byte-wise.
 * Proven against localeCompare on real Postgres (overview-kyc-scope.pglite.spec.ts, randomized + mixed-case ties).
 * Ids with other characters are outside this guarantee (none exist: ids are cuids or [A-Za-z0-9_-] imports).
 */
export function localeIdOrderSql(col: Prisma.Sql, dir: 'ASC' | 'DESC'): Prisma.Sql {
  const d = Prisma.raw(dir);
  return Prisma.sql`translate(lower(${col}), '_-', chr(1) || chr(2)) COLLATE "C" ${d}, translate(${col}, ${LOWER + UPPER}, ${UPPER + LOWER}) COLLATE "C" ${d}`;
}

/**
 * The tenant's APPROVED channel partners as ONE reusable SQL subquery (selects `"id"`) — the canonical
 * `isPartnerPayable(resolveEffectiveKycStatus(...))` rule evaluated in the database, for the partner-grain Overview
 * figures (/kpis): the partner's LATEST submission (createdAt → updatedAt → id, all DESC — the resolver's order, the id
 * tie-break via `localeIdOrderSql` = the resolver's localeCompare) is exactly APPROVED, the account is active
 * (`isActive` is NOT NULL, so `= true` ≡ the predicate's `!== false`) and not removed. Join it
 * (`JOIN (${approvedPartnerIdsSql(c)}) ap ON ap."id" = …`) — no id list is ever sent, nothing is loaded into Node.
 * Served by kyc_submissions(partnerId) + channel_partners(clientId).
 */
export function approvedPartnerIdsSql(clientId: string): Prisma.Sql {
  return Prisma.sql`SELECT acp."id" FROM "channel_partners" acp
    WHERE acp."clientId" = ${clientId} AND acp."deletedAt" IS NULL AND acp."isActive" = true
      AND (SELECT ks."status"::text FROM "kyc_submissions" ks WHERE ks."partnerId" = acp."id"
           ORDER BY ks."createdAt" DESC, ks."updatedAt" DESC, ${localeIdOrderSql(Prisma.sql`ks."id"`, 'DESC')} LIMIT 1) = 'APPROVED'`;
}

/** Ids of the tenant's outlets owned by an approved partner (resolved in the DB; ids only — the visibility counts). */
export async function loadApprovedOutletIds(prisma: PrismaService, clientId: string): Promise<Set<string>> {
  const rows = await prisma.$queryRaw<Array<{ id: string }>>`/* kpi:approvedOutletIds */
    SELECT o."id" FROM "outlets" o JOIN (${approvedPartnerIdsSql(clientId)}) ap ON ap."id" = o."partnerId"
    WHERE o."clientId" = ${clientId}`;
  return new Set((rows ?? []).map((r) => r.id));
}
