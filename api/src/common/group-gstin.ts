import type { Prisma } from '@prisma/client';

/**
 * The parent–child group's INVOICING GSTIN (KYC-GOV-REGISTRATION-DESIGN.md §4.3; Step 0 — frozen, used by Lane B
 * (classification / gstDetails guard) and Lane D (invoicing a non-GST child on the group GSTIN, money path).
 *
 * Source precedence (owner 2026-11-28, §14-3):
 *   1. the PARENT partner (`id = parentId`, `isParent`, approved = `onboardedAt != null`, not deleted) with a VALID
 *      gstNumber;
 *   2. else the APPROVED grouped sibling (`isParent = false`, not deleted, has an APPROVED KycSubmission, owns a live
 *      outlet in this group) with a VALID gstNumber, ordered [createdAt asc, id asc] (stable / deterministic);
 *   3. else null.
 * Tenant-scoped by clientId (never resolves across tenants). `pan` = gstin.slice(2, 12).
 */

/** Same pattern as `CreateKycDto.gstNumber` (api/src/kyc/dto/kyc.dto.ts). */
export const GSTIN_REGEX = /^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z]{1}[1-9A-Z]{1}Z[0-9A-Z]{1}$/;

export interface GroupGstin {
  gstin: string;
  pan: string;
  sourcePartnerId: string;
}

type Db = Pick<Prisma.TransactionClient, 'channelPartner'>;

/** Trim + upper-case, then the GSTIN pattern; null when blank / malformed. */
export function validGstinOrNull(v: string | null | undefined): string | null {
  if (typeof v !== 'string') return null;
  const g = v.trim().toUpperCase();
  return GSTIN_REGEX.test(g) ? g : null;
}

export async function resolveGroupGstin(db: Db, clientId: string, parentId: string): Promise<GroupGstin | null> {
  if (!clientId || !parentId) return null;

  const parent = await db.channelPartner.findFirst({
    where: { id: parentId, clientId, isParent: true, onboardedAt: { not: null }, deletedAt: null },
    select: { id: true, gstNumber: true },
  });
  const parentGstin = validGstinOrNull(parent?.gstNumber);
  if (parent && parentGstin) return { gstin: parentGstin, pan: parentGstin.slice(2, 12), sourcePartnerId: parent.id };

  // Few rows per group; fetch the ordered candidates and take the first VALID one (a malformed legacy value on the
  // earliest sibling must not hide a valid later one).
  const siblings = await db.channelPartner.findMany({
    where: {
      clientId,
      isParent: false,
      deletedAt: null,
      gstNumber: { not: null },
      kycSubmissions: { some: { status: 'APPROVED' } },
      outlets: { some: { parentId, deletedAt: null } },
    },
    select: { id: true, gstNumber: true },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
  });
  for (const s of siblings ?? []) {
    const g = validGstinOrNull(s.gstNumber);
    if (g) return { gstin: g, pan: g.slice(2, 12), sourcePartnerId: s.id };
  }
  return null;
}
