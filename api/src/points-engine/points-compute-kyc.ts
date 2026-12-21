/**
 * Points Compute Engine — KYC GATE (owner decision 2026-12-02, platform-wide, always on, every client).
 *
 * The engine only gives points / payouts to outlets whose owner is PAYABLE — the canonical `isPartnerPayable`
 * predicate (kyc/kyc-eligibility.ts): the partner's CURRENT KYC (latest submission, createdAt → updatedAt → id desc)
 * is exactly APPROVED, AND the partner account is active and not deleted. An outlet with no partner linked = no KYC
 * (not started). `Outlet.isActive` is deliberately NOT used (imported outlets are live without KYC; a re-KYC keeps it
 * true).
 *
 * Scope: ONLY the compute engine (preview → credit-upload export / payout report / direct credit / payout tracker —
 * everything reading previewCompute). Credits upload, manual adjustments, visibility payouts etc. are untouched.
 *
 * "No silent pass-through": every withheld row stays on the preview as SKIP with `skipKind: 'KYC_NOT_APPROVED'` and a
 * plain-words reason (keeping awardType / fieldId / rule identity, so it stays in its points / payout report), and the
 * run carries a `kycExcluded` summary (counts + capped codes) shown loudly on the preview page.
 */

import { PrismaService } from '../prisma/prisma.service';
import { isPartnerPayable, resolveEffectiveKycStatus, type KycSubmissionCandidate } from '../kyc/kyc-eligibility';
import type { ComputePreviewRow, KycExcludedSummary } from './points-compute.types';

/** Max outlet codes listed in `kycExcluded.codes` (the counts are always complete). */
export const KYC_EXCLUDED_CODES_CAP = 50;

/** Outlet KYC/payability as the engine needs it (one per outlet of the run). */
export interface OutletPayability {
  payable: boolean;
  /** Plain-words reason when NOT payable ("KYC not approved (awaiting ASM approval)" / "Outlet owner account inactive"). */
  reason?: string;
}

/** The minimum outlet shape the loader reads (selected by previewCompute's outlet query). */
export interface OutletPartnerFacts {
  outletCode: string;
  partnerId: string | null;
  partner: { clientId: string; isActive: boolean | null; deletedAt: Date | null } | null;
}

/** The outlet relation select previewCompute adds to its outlet query (kept here so both stay in sync). */
export const OUTLET_PARTNER_SELECT = {
  partnerId: true,
  partner: { select: { clientId: true, isActive: true, deletedAt: true } },
} as const;

const STATUS_WORDS: Record<string, string> = {
  NOT_STARTED: 'no KYC submitted',
  DRAFT: 'draft, not submitted',
  SUBMITTED: 'submitted, awaiting review',
  UNDER_REVIEW: 'under review',
  PENDING_PENNY_DROP: 'awaiting bank verification',
  PENDING_AGREEMENT: 'awaiting agreement',
  PENDING_SO_APPROVAL: 'awaiting SO approval',
  PENDING_ASM_APPROVAL: 'awaiting ASM approval',
  PENDING_RSM_APPROVAL: 'awaiting RSM approval',
  PENDING_GIFSY: 'awaiting Gifsy approval',
  REJECTED: 'rejected',
  RE_UPLOAD_REQUIRED: 'documents to be re-uploaded',
  RESUBMISSION_REQUIRED: 'documents to be re-uploaded',
  RE_KYC_REQUIRED: 're-KYC required',
};

/** Reason for an outlet linked to a partner of ANOTHER client (data error — never payable here). */
export const OTHER_CLIENT_OWNER_REASON = 'Outlet owner belongs to another client';

/** The owner-account states the payout tracker reports next to KYC statuses (plain words). */
export const OWNER_STATE_WORDS: Record<string, string> = {
  OWNER_INACTIVE: 'owner account inactive',
  OWNER_REMOVED: 'owner account removed',
  OWNER_OTHER_CLIENT: 'owner belongs to another client',
};

/** Whole points, Indian digit grouping ("1,23,456 pts"). */
export function fmtPoints(n: number): string {
  return `${Math.round(n).toLocaleString('en-IN')} pts`;
}

/** Rupees, Indian digit grouping, at most 2 decimals ("₹1,23,456" / "₹12.5"). */
export function fmtRupees(n: number): string {
  return `₹${n.toLocaleString('en-IN', { maximumFractionDigits: 2 })}`;
}

/** A KYC status in plain words (unknown values fall back to the lower-cased code). */
export function kycStatusWords(status: string | null): string {
  const s = status ?? 'NOT_STARTED';
  return STATUS_WORDS[s] ?? s.toLowerCase().replace(/_/g, ' ');
}

/**
 * Pure: the payability of one outlet from its partner + that partner's KYC submissions. Mirrors `isPartnerPayable`
 * exactly, and names WHY it is not payable (account removed / inactive first — re-approving KYC would not help then).
 */
export function outletPayability(
  partner: { isActive: boolean | null | undefined; deletedAt: Date | null | undefined } | null,
  submissions: KycSubmissionCandidate[],
): OutletPayability {
  const effectiveKyc = partner ? resolveEffectiveKycStatus(submissions) : null;
  if (partner && isPartnerPayable({ isActive: partner.isActive, deletedAt: partner.deletedAt, effectiveKyc })) {
    return { payable: true };
  }
  if (partner && partner.deletedAt != null) return { payable: false, reason: 'Outlet owner account removed' };
  if (partner && partner.isActive === false) return { payable: false, reason: 'Outlet owner account inactive' };
  return { payable: false, reason: `KYC not approved (${kycStatusWords(effectiveKyc)})` };
}

/**
 * Load the payability of every outlet of the run in ONE kycSubmission query (N+1-free). Tenant-scoped: the outlets
 * come from the tenant's own outlet query, a partner of ANOTHER client is never payable here (reason
 * OTHER_CLIENT_OWNER_REASON) and is never queried, and the submissions are restricted to partners of this tenant.
 */
export async function loadOutletPayability(
  prisma: PrismaService,
  clientId: string,
  outlets: OutletPartnerFacts[],
): Promise<Map<string, OutletPayability>> {
  const partnerOf = (o: OutletPartnerFacts) => (o.partnerId && o.partner && o.partner.clientId === clientId ? o.partner : null);
  const otherClient = (o: OutletPartnerFacts) => !!(o.partnerId && o.partner && o.partner.clientId !== clientId);
  const partnerIds = [...new Set(outlets.filter((o) => partnerOf(o)).map((o) => o.partnerId as string))];
  const subs = partnerIds.length
    ? await prisma.kycSubmission.findMany({
        where: { partnerId: { in: partnerIds }, partner: { clientId } },
        select: { partnerId: true, status: true, createdAt: true, updatedAt: true, id: true },
      })
    : [];
  const byPartner = new Map<string, KycSubmissionCandidate[]>();
  for (const s of subs ?? []) {
    if (!s.partnerId) continue;
    let list = byPartner.get(s.partnerId);
    if (!list) byPartner.set(s.partnerId, (list = []));
    list.push({ status: String(s.status), createdAt: s.createdAt, updatedAt: s.updatedAt, id: s.id });
  }
  const out = new Map<string, OutletPayability>();
  for (const o of outlets) {
    if (otherClient(o)) {
      out.set(o.outletCode, { payable: false, reason: OTHER_CLIENT_OWNER_REASON });
      continue;
    }
    const p = partnerOf(o);
    out.set(o.outletCode, outletPayability(p, p ? byPartner.get(o.partnerId as string) ?? [] : []));
  }
  return out;
}

/**
 * Pure, in place (owner 2026-12-02; audit fix M2): every OK row of a NOT-payable outlet that would have paid a NON-ZERO
 * award → SKIP `KYC_NOT_APPROVED`, reason `<why> — not paid for <period>; the rule would have paid <amount>`.
 * points / payoutRupees / explanation are cleared (so totals, sourceKey, payoutKey, the credit-upload export and direct
 * credit — which all read OK rows only — exclude it); awardType / fieldId / fieldName / rule identity are KEPT (the row
 * stays in its points / payout report). An OK row that paid 0 stays OK (nothing is withheld) with its own reason
 * prefixed by the KYC reason, and is NOT counted. ERROR / NO_RULE / rule-SKIP rows are left as they are. An outlet
 * missing from the map is NOT payable (fail-closed). Returns the summary, or undefined when nothing was withheld.
 */
export function applyKycGate(
  rows: ComputePreviewRow[],
  payability: Map<string, OutletPayability>,
  periodLabel: string,
): KycExcludedSummary | undefined {
  const codes = new Set<string>();
  const reasonByCode = new Map<string, string>();
  let withheldRows = 0;
  let withheldPoints = 0;
  let withheldPayoutRupees = 0;
  let withheldDeductionPoints = 0;
  let withheldDeductionRows = 0;
  for (const r of rows) {
    if (r.status !== 'OK') continue;
    const p = payability.get(r.outletCode) ?? { payable: false, reason: 'KYC not approved (no KYC submitted)' };
    if (p.payable) continue;
    const isPayout = r.awardType === 'PAYOUT';
    const amount = isPayout ? r.payoutRupees ?? 0 : r.points ?? 0;
    const reason = p.reason ?? 'KYC not approved';
    if (amount === 0) {
      // Nothing withheld — keep the row (and its own reason) but say the outlet is not payable.
      r.reason = r.reason ? `${reason} — ${r.reason}` : `${reason} — the rule paid 0`;
      continue;
    }
    r.status = 'SKIP';
    r.skipKind = 'KYC_NOT_APPROVED';
    // A DEDUCTION row (negative points — returns exceeded sales, tenant opt-in 2026-12-21) of an outlet that is not paid
    // for the period is not charged either: withheld like a credit, named as a deduction, summed apart.
    r.reason =
      amount < 0
        ? `${reason} — deduction not applied for ${periodLabel}; the rule computed ${fmtPoints(amount)} (returns exceeded sales)`
        : `${reason} — not paid for ${periodLabel}; the rule would have paid ${isPayout ? fmtRupees(amount) : fmtPoints(amount)}`;
    r.withheldAmount = amount;
    r.points = undefined;
    r.payoutRupees = undefined;
    r.explanation = undefined;
    if (amount < 0) {
      // Audit N3: a withheld DEDUCTION is not a "not paid" outlet — counted apart (rows + points), never in the banner's
      // outlet / row counts or codes.
      withheldDeductionRows++;
      withheldDeductionPoints += -amount;
      continue;
    }
    withheldRows++;
    if (isPayout) withheldPayoutRupees += amount;
    else withheldPoints += amount;
    codes.add(r.outletCode);
    reasonByCode.set(r.outletCode, reason);
  }
  if (withheldRows === 0 && withheldDeductionRows === 0) return undefined;
  const reasonCounts = new Map<string, number>();
  for (const reason of reasonByCode.values()) reasonCounts.set(reason, (reasonCounts.get(reason) ?? 0) + 1);
  return {
    outlets: codes.size,
    rows: withheldRows,
    codes: [...codes].sort().slice(0, KYC_EXCLUDED_CODES_CAP),
    byReason: [...reasonCounts.entries()]
      .sort(([a, x], [b, y]) => y - x || a.localeCompare(b))
      .map(([reason, outlets]) => ({ reason, outlets })),
    withheldPoints,
    withheldPayoutRupees,
    ...(withheldDeductionRows > 0 ? { withheldDeductionPoints, withheldDeductionRows } : {}),
  };
}
