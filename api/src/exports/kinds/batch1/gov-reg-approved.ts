/**
 * Government Registration Document columns of the Outlet Master + KYC Status exports — APPROVED values only (owner
 * decision 2026-11-29). Flag-ON (`kycGovRegistrationDoc`) tenants only; flag-OFF callers never reach this file.
 *
 * Why: the latest submission may be a PENDING re-KYC (e.g. GST → FSSAI) whose document is not live yet, while the
 * "GST" / "PAN" columns show the live partner values. The registration columns therefore read the outlet partner's
 * latest LIVE-APPROVED submission (APPROVED, or an approved KYC Gifsy re-opened — RE_KYC_REQUIRED), and an in-progress
 * re-KYC is described in ONE trailing "Pending re-KYC" column instead (e.g. "FSSAI License (awaiting Gifsy)").
 *
 * Scale: ONE query per export page (≤ 2,000 outlets) for the approved submissions + their registration documents.
 */
import type { KycDocumentType, Prisma } from '@prisma/client';
import { GOV_REG_DOC_TYPES, govRegistrationFromDocs } from '../../../common/gov-registration';
import { LIVE_APPROVED_KYC_STATUSES } from '../../../common/group-gstin';

/** The trailing column (and kyc-status JSON key) — flag-ON tenants only. */
export const GOV_REG_PENDING_HEADER = 'Pending re-KYC';

const GOV_REG_PRISMA_TYPES: KycDocumentType[] = [...GOV_REG_DOC_TYPES];

export interface ApprovedRegDoc {
  id: string;
  documentType: string;
  metadata: unknown;
  createdAt: Date;
}

export interface ApprovedRegistration {
  submissionId: string;
  /** The approved submission's registration documents, newest first. */
  docs: ApprovedRegDoc[];
}

type SubmissionReader = { kycSubmission: Pick<Prisma.TransactionClient['kycSubmission'], 'findMany'> };

/**
 * partnerId → its latest LIVE-APPROVED submission (createdAt desc, id desc) + that submission's registration documents,
 * in ONE query. Partners with no approved submission are absent from the map.
 */
export async function loadApprovedGovRegistration(
  prisma: SubmissionReader,
  clientId: string,
  partnerIds: string[],
): Promise<Map<string, ApprovedRegistration>> {
  const ids = [...new Set((partnerIds ?? []).filter((p): p is string => typeof p === 'string' && p.length > 0))];
  const out = new Map<string, ApprovedRegistration>();
  if (ids.length === 0) return out;
  const rows = await prisma.kycSubmission.findMany({
    where: {
      partnerId: { in: ids },
      status: { in: [...LIVE_APPROVED_KYC_STATUSES] },
      partner: { clientId },
    },
    distinct: ['partnerId'],
    orderBy: [{ partnerId: 'asc' }, { createdAt: 'desc' }, { id: 'desc' }],
    select: {
      id: true,
      partnerId: true,
      documents: {
        where: { documentType: { in: GOV_REG_PRISMA_TYPES } },
        select: { id: true, documentType: true, metadata: true, createdAt: true },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      },
    },
  });
  // `distinct` already keeps the newest per partner; first-wins here keeps that true for any reader.
  for (const r of rows ?? []) {
    if (!r.partnerId || out.has(r.partnerId)) continue;
    out.set(r.partnerId, { submissionId: r.id, docs: (r.documents ?? []) as ApprovedRegDoc[] });
  }
  return out;
}

/**
 * The registration cells from APPROVED values: the approved submission's newest registration document (GST → the live
 * GSTIN; else its metadata number). An outlet whose KYC was never approved → blank (nothing approved to show); an
 * outlet with no KYC submission at all keeps the live-GSTIN fallback (GSTIN → GST Certificate). Legacy (approved, no
 * registration document, no GSTIN) → blank.
 */
export function approvedGovRegCells(
  approved: ApprovedRegistration | undefined,
  hasAnySubmission: boolean,
  liveGstNumber: string | null,
): { doc: ApprovedRegDoc | undefined; label: string; number: string } {
  if (!approved && hasAnySubmission) return { doc: undefined, label: '', number: '' };
  const docs = approved?.docs ?? [];
  const s = govRegistrationFromDocs(docs, liveGstNumber);
  return { doc: docs[0], label: s.label ?? '', number: s.number ?? '' };
}

/** Who a pending submission is waiting for — the same stages as the Outlet Master "Profile Status" labels. */
const PENDING_STAGE: Readonly<Record<string, string>> = {
  SUBMITTED: 'awaiting SO',
  UNDER_REVIEW: 'awaiting SO',
  PENDING_PENNY_DROP: 'awaiting SO',
  PENDING_AGREEMENT: 'awaiting SO',
  PENDING_SO_APPROVAL: 'awaiting SO',
  PENDING_ASM_APPROVAL: 'awaiting ASM',
  PENDING_RSM_APPROVAL: 'awaiting RSM',
  PENDING_GIFSY: 'awaiting Gifsy',
  RE_UPLOAD_REQUIRED: 'resubmission required',
  RESUBMISSION_REQUIRED: 'resubmission required',
};

/**
 * "Pending re-KYC" cell: blank unless the outlet HAS an approved KYC and its LATEST submission is a different one that
 * is still in progress; then "<registration document of that submission> (<stage>)", e.g. "FSSAI License (awaiting
 * Gifsy)". A pending submission without a registration document reads "Re-KYC (<stage>)".
 */
export function govRegPendingNote(
  latest: { id: string; status: string } | undefined,
  approved: ApprovedRegistration | undefined,
  latestRegDocs: { documentType: string; metadata?: unknown; createdAt?: Date | string }[] | undefined,
): string {
  if (!latest || !approved || latest.id === approved.submissionId) return '';
  const stage = PENDING_STAGE[latest.status];
  if (!stage) return '';
  const label = govRegistrationFromDocs(latestRegDocs ?? [], null).label ?? 'Re-KYC';
  return `${label} (${stage})`;
}
