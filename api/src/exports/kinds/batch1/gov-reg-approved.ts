/**
 * Government Registration Document columns of the Outlet Master + KYC Status exports — APPROVED values only (owner
 * decision 2026-11-29). Flag-ON (`kycGovRegistrationDoc`) tenants only; flag-OFF callers never reach this file.
 *
 * Why: the latest submission may be a PENDING re-KYC (e.g. GST → FSSAI) whose document is not live yet, while the
 * "GST" / "PAN" columns show the live partner values. The registration columns therefore read the outlet partner's
 * latest LIVE-APPROVED submission (APPROVED, or an approved KYC Gifsy re-opened — RE_KYC_REQUIRED), and an in-progress
 * re-KYC is described in ONE trailing "Pending re-KYC" column instead (e.g. "FSSAI License (Awaiting Gifsy Approval)").
 *
 * Scale (dual audit A9): per page of ≤ 2,000 partners, ONE `DISTINCT ON` query returns only the latest approved
 * submission id per partner (never every historical submission), then ONE documents query. Both "latest" and
 * "approved" are tenant-scoped through the PARTNER (A8) so a Gifsy / migration-created approved submission is never
 * mistaken for a pending one.
 */
import { Prisma, type KycDocumentType } from '@prisma/client';
import { GOV_REG_DOC_TYPES, govRegistrationFromDocs } from '../../../common/gov-registration';
import { LIVE_APPROVED_KYC_STATUSES } from '../../../common/group-gstin';
import { rungDisplayLabel } from '../../../common/hierarchy-labels';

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

type RawReader = { $queryRaw: Prisma.TransactionClient['$queryRaw'] };
type DocReader = { kycDocument: Pick<Prisma.TransactionClient['kycDocument'], 'findMany'> };

/**
 * partnerId → its latest submission id (createdAt desc, id desc), tenant-scoped through the PARTNER; `approvedOnly`
 * keeps only live-approved ones. ONE `DISTINCT ON` query (one row per partner). Partners without one are absent.
 */
export async function latestSubmissionIdsByPartner(
  prisma: RawReader,
  clientId: string,
  partnerIds: string[],
  opts: { approvedOnly?: boolean } = {},
): Promise<Map<string, string>> {
  const ids = [...new Set((partnerIds ?? []).filter((p): p is string => typeof p === 'string' && p.length > 0))];
  const out = new Map<string, string>();
  if (ids.length === 0) return out;
  const statusFilter = opts.approvedOnly
    ? Prisma.sql`AND s."status"::text IN (${Prisma.join([...LIVE_APPROVED_KYC_STATUSES])})`
    : Prisma.empty;
  const rows = await prisma.$queryRaw<Array<{ id: string; partnerId: string }>>(Prisma.sql`
    SELECT DISTINCT ON (s."partnerId") s."id", s."partnerId"
      FROM "kyc_submissions" s
      JOIN "channel_partners" p ON p."id" = s."partnerId"
     WHERE p."clientId" = ${clientId}
       ${statusFilter}
       AND s."partnerId" IN (${Prisma.join(ids)})
     ORDER BY s."partnerId", s."createdAt" DESC, s."id" DESC`);
  for (const r of rows ?? []) if (r.partnerId && !out.has(r.partnerId)) out.set(r.partnerId, r.id);
  return out;
}

/** submissionId → its registration documents (newest first, WITH the document id for links), ONE query. */
export async function loadRegDocsById(prisma: DocReader, submissionIds: string[]): Promise<Map<string, ApprovedRegDoc[]>> {
  const ids = [...new Set((submissionIds ?? []).filter((x): x is string => typeof x === 'string' && x.length > 0))];
  const out = new Map<string, ApprovedRegDoc[]>();
  for (const id of ids) out.set(id, []);
  if (ids.length === 0) return out;
  const rows = await prisma.kycDocument.findMany({
    where: { kycSubmissionId: { in: ids }, documentType: { in: GOV_REG_PRISMA_TYPES } },
    select: { id: true, kycSubmissionId: true, documentType: true, metadata: true, createdAt: true },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
  });
  for (const r of rows ?? []) {
    out.get(r.kycSubmissionId)?.push({ id: r.id, documentType: r.documentType, metadata: r.metadata, createdAt: r.createdAt });
  }
  return out;
}

/** partnerId → latest live-approved submission + its registration documents: TWO batched queries for the page. */
export async function loadApprovedGovRegistration(
  prisma: RawReader & DocReader,
  clientId: string,
  partnerIds: string[],
): Promise<Map<string, ApprovedRegistration>> {
  const approvedIds = await latestSubmissionIdsByPartner(prisma, clientId, partnerIds, { approvedOnly: true });
  const docs = await loadRegDocsById(prisma, [...approvedIds.values()]);
  const out = new Map<string, ApprovedRegistration>();
  for (const [partnerId, submissionId] of approvedIds) out.set(partnerId, { submissionId, docs: docs.get(submissionId) ?? [] });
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

/**
 * The stage a pending submission is in — the Outlet Master "Profile Status" wording ("Awaiting … Approval",
 * "Resubmission Required"), with the tenant's hierarchy display label for the sales rung (Bajaj RSM → "SM") — A7.
 */
function pendingStage(status: string, clientId: string): string | null {
  const awaiting = (rung: string) => `Awaiting ${rungDisplayLabel(clientId, rung)} Approval`;
  switch (status) {
    case 'SUBMITTED':
    case 'UNDER_REVIEW':
    case 'PENDING_PENNY_DROP':
    case 'PENDING_AGREEMENT':
    case 'PENDING_SO_APPROVAL':
      return awaiting('SO');
    case 'PENDING_ASM_APPROVAL':
      return awaiting('ASM');
    case 'PENDING_RSM_APPROVAL':
      return awaiting('RSM');
    case 'PENDING_GIFSY':
      return 'Awaiting Gifsy Approval';
    case 'RE_UPLOAD_REQUIRED':
    case 'RESUBMISSION_REQUIRED':
      return 'Resubmission Required';
    default:
      return null;
  }
}

/**
 * "Pending re-KYC" cell: blank unless the outlet HAS an approved KYC and its LATEST submission is a different one that
 * is still in progress; then "<registration document of that submission> (<stage>)", e.g. "FSSAI License (Awaiting
 * Gifsy Approval)". A pending submission without a registration document reads "Re-KYC (<stage>)".
 */
export function govRegPendingNote(
  latest: { id: string; status: string } | undefined,
  approved: ApprovedRegistration | undefined,
  latestRegDocs: { documentType: string; metadata?: unknown; createdAt?: Date | string }[] | undefined,
  clientId: string,
): string {
  if (!latest || !approved || latest.id === approved.submissionId) return '';
  const stage = pendingStage(latest.status, clientId);
  if (!stage) return '';
  const label = govRegistrationFromDocs(latestRegDocs ?? [], null).label ?? 'Re-KYC';
  return `${label} (${stage})`;
}
