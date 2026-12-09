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
 * Applied ON THE SERVER to the Overview call paths only (billing progress + its comparison + drill-downs + Excel,
 * same-store growth + Excel, the key-metric tiles + payout summary, and the Target vs Sales download when launched
 * from the Overview with `kycScope=APPROVED`). Every excluded outlet is COUNTED and shown ("N outlets with KYC not yet
 * approved are not counted") — never silently dropped.
 */
import { BadRequestException } from '@nestjs/common';
import type { PrismaService } from '../../prisma/prisma.service';
import { isPartnerPayable, resolveEffectiveKycStatus, type KycSubmissionCandidate } from '../../kyc/kyc-eligibility';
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

/**
 * The tenant's APPROVED channel partners (owner grain — for the partner-level tiles: active partners, points liability,
 * payouts): `isPartnerPayable` over each partner's own submissions. Two reads (partners + their submissions).
 */
export async function loadApprovedPartnerIds(prisma: PrismaService, clientId: string): Promise<Set<string>> {
  const [partners, subs] = await Promise.all([
    prisma.channelPartner.findMany({ where: { clientId }, select: { id: true, isActive: true, deletedAt: true } }),
    prisma.kycSubmission.findMany({
      where: { partnerId: { not: null }, partner: { clientId } },
      select: { partnerId: true, status: true, createdAt: true, updatedAt: true, id: true },
    }),
  ]);
  const byPartner = new Map<string, KycSubmissionCandidate[]>();
  for (const s of subs ?? []) {
    if (!s.partnerId) continue;
    let list = byPartner.get(s.partnerId);
    if (!list) byPartner.set(s.partnerId, (list = []));
    list.push({ status: String(s.status), createdAt: s.createdAt, updatedAt: s.updatedAt, id: s.id });
  }
  const out = new Set<string>();
  for (const p of partners ?? []) {
    const effectiveKyc = resolveEffectiveKycStatus(byPartner.get(p.id) ?? []);
    if (isPartnerPayable({ isActive: p.isActive, deletedAt: p.deletedAt, effectiveKyc })) out.add(p.id);
  }
  return out;
}
