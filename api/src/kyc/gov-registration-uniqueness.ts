import { BadRequestException } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import {
  GOV_REG_META_NUMBER,
  govRegDisplayLabel,
  normalizeGovRegNumber,
  type GovRegistrationDocType,
} from '../common/gov-registration';

/**
 * Government Registration Document — registration-number uniqueness (KYC-GOV-REGISTRATION-DESIGN.md §5.3, owner
 * decision 4). Lane B. Only flag-ON tenants ever reach this (create() / approval call it only for a non-GST
 * registration number); GST numbers keep their own partial unique index + group-aware check.
 *
 *  - Scope: (tenant, documentType, normalized number) — for Others (GOVREG_OTHER) also the normalized document NAME
 *    (owner decision: name + number together; a blank name is its own "no name" bucket).
 *  - Holder: a NON-deleted partner of this tenant whose LATEST KycSubmission (createdAt desc) — only while it is live:
 *    not REJECTED / SUSPENDED / NOT_INTERESTED, and a DRAFT only within 48h (round 3 #7) — OR whose
 *    latest ACCEPTED submission (APPROVED / RE_KYC_REQUIRED — the live approved state, audit round 2 #3) carries a
 *    document of that type with `metadata->>'govRegistrationNumber' = number`. So a live approved number stays
 *    protected while that outlet's re-KYC draft is in flight, while an abandoned draft is freed by the 48h cleanup.
 *  - Allowed: the holder is this outlet's own partner, or a partner in the SAME group
 *    (`holder.groupId IS NOT NULL AND holder.groupId = effectiveGroupId`; effectiveGroupId = the outlet's parentId,
 *    null on a group departure — the same isDeparture rule PAN uses), or the group's PARENT partner itself
 *    (`holder.id = effectiveGroupId` — a parent anchors its own group, as in checkGroupUniqueness).
 *  - Race-proofing: callers run `assertGovRegistrationUnique` INSIDE their `$transaction` (create: before creating the
 *    registration KycDocument row in that SAME transaction; approval: re-check under the same lock); the xact
 *    advisory lock serializes concurrent writers of the same key so the second sees the first's committed row.
 */

type RawTx = Pick<Prisma.TransactionClient, '$executeRaw' | '$queryRaw'>;
type OutletReader = { outlet: Pick<Prisma.TransactionClient['outlet'], 'findFirst'> };
export type GovRegUniquenessTx = RawTx & OutletReader;

/**
 * The submission statuses that are a partner's ACCEPTED (live approved) KYC state: APPROVED, and RE_KYC_REQUIRED (an
 * approved KYC Gifsy re-opened — `KycService.reKyc` flips the approved row's status). Shared by the holder check here,
 * KycService.planGovRegistration's prior lookup and SalesService's existingKyc pre-fill.
 */
export const GOV_REG_ACCEPTED_KYC_STATUSES = ['APPROVED', 'RE_KYC_REQUIRED'] as const;

/**
 * The "last accepted submission" filter (planGovRegistration's prior rule): an APPROVED / RE_KYC_REQUIRED submission,
 * or a bounced continuation (RE_UPLOAD_REQUIRED / RESUBMISSION_REQUIRED) whose GST_DOCUMENT the reviewer APPROVED.
 * Callers order by [createdAt desc, id desc] and fall back to the latest submission when none matches.
 */
export function govRegAcceptedSubmissionWhere(): Prisma.KycSubmissionWhereInput {
  return {
    OR: [
      { status: { in: [...GOV_REG_ACCEPTED_KYC_STATUSES] } },
      {
        status: { in: ['RE_UPLOAD_REQUIRED', 'RESUBMISSION_REQUIRED'] },
        verificationItems: { some: { fieldKey: 'GST_DOCUMENT', decision: 'APPROVED' } },
      },
    ],
  };
}

export interface GovRegUniquenessArgs {
  clientId: string;
  type: GovRegistrationDocType;
  /** Already normalized (normalizeGovRegNumber). */
  number: string;
  /** Others only: the document name (normalized here exactly like the number; blank = the "no name" bucket). */
  name?: string | null;
  /** This outlet's own partner (re-KYC) — never a clash with itself. Null for a brand-new outlet. */
  exceptPartnerId: string | null;
  /** The outlet's group key (Outlet.parentId); null when ungrouped OR departing the group. */
  effectiveGroupId: string | null;
}

/** The literal JSON key the raw SQL below hard-codes (must equal the contract constant). */
export const GOV_REG_META_NUMBER_SQL = 'govRegistrationNumber';
if (GOV_REG_META_NUMBER_SQL !== GOV_REG_META_NUMBER) {
  throw new Error('gov-registration-uniqueness: SQL metadata key drifted from GOV_REG_META_NUMBER');
}

/** The Others name as compared (same normalization as the number: trim, collapse spaces, upper-case; blank → ''). */
export function govRegNameKey(type: string, name: string | null | undefined): string | null {
  return type === 'GOVREG_OTHER' ? (normalizeGovRegNumber(name ?? null) ?? '') : null;
}

/**
 * The advisory-lock key (spec: 'GOVREG|'||clientId||'|'||type||'|'||number); Others append '|'||<normalized name>
 * (empty for a blank name) so different names never contend and the same name + number always does.
 */
export function govRegLockKey(clientId: string, type: string, number: string, name?: string | null): string {
  const nameKey = govRegNameKey(type, name);
  return nameKey === null ? `GOVREG|${clientId}|${type}|${number}` : `GOVREG|${clientId}|${type}|${number}|${nameKey}`;
}

/** Transaction-scoped advisory lock on (tenant, type, number[, name]). Auto-released at commit / rollback. */
export async function lockGovRegistrationNumber(
  tx: RawTx,
  args: Pick<GovRegUniquenessArgs, 'clientId' | 'type' | 'number' | 'name'>,
): Promise<void> {
  const key = govRegLockKey(args.clientId, args.type, args.number, args.name);
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${key}, 0))`;
}

/**
 * The first OTHER partner (outside this outlet's group) whose latest — or latest accepted — submission holds the
 * number (and, for Others, the same normalized name), or null. Uses the §2.2 partial expression index
 * (documentType, metadata->>'govRegistrationNumber') WHERE metadata ? key.
 */
export async function findGovRegistrationHolder(
  tx: RawTx,
  args: GovRegUniquenessArgs,
): Promise<{ partnerId: string } | null> {
  // The JSON keys are written as SQL LITERALS (not bind parameters) on purpose: the planner can only match the
  // §2.2 expression index (("metadata"->>'govRegistrationNumber')) and prove its partial predicate
  // ("metadata" ? 'govRegistrationNumber') against literal text. GOV_REG_META_NUMBER_SQL is asserted equal to the
  // contract constant above. The Others name is normalized in SQL exactly like normalizeGovRegNumber (trim, collapse
  // inner whitespace, upper-case); POSIX classes avoid backslash escapes in the template.
  const nameKey = govRegNameKey(args.type, args.name) ?? '';
  const rows = await tx.$queryRaw<Array<{ partnerId: string }>>`
    SELECT cp.id AS "partnerId"
      FROM kyc_documents d
      JOIN kyc_submissions s ON s.id = d."kycSubmissionId"
      JOIN channel_partners cp ON cp.id = s."partnerId"
     WHERE d."documentType" = ${args.type}::"KycDocumentType"
       AND (d."metadata" ? 'govRegistrationNumber')
       AND (d."metadata"->>'govRegistrationNumber') = ${args.number}
       AND (${args.type}::text <> 'GOVREG_OTHER'
            OR upper(regexp_replace(regexp_replace(coalesce(d."metadata"->>'govRegistrationName', ''),
                 '^[[:space:]]+|[[:space:]]+$', '', 'g'), '[[:space:]]+', ' ', 'g')) = ${nameKey})
       AND cp."clientId" = ${args.clientId}
       AND cp."deletedAt" IS NULL
       AND (${args.exceptPartnerId}::text IS NULL OR cp.id <> ${args.exceptPartnerId}::text)
       AND (${args.effectiveGroupId}::text IS NULL OR cp."groupId" IS NULL OR cp."groupId" <> ${args.effectiveGroupId}::text)
       -- the group's PARENT partner anchors its own group (mirrors partner-group.helper checkGroupUniqueness)
       AND (${args.effectiveGroupId}::text IS NULL OR cp.id <> ${args.effectiveGroupId}::text)
       AND ((s.id = (
             SELECT s2.id FROM kyc_submissions s2
              WHERE s2."partnerId" = cp.id
              ORDER BY s2."createdAt" DESC, s2.id DESC
              LIMIT 1)
            -- round 3 #7: the latest submission holds ONLY while live — a REJECTED / suspended / not-interested one
            -- never holds, and a DRAFT only within the 48h abandonment window (the stale-draft cleanup's cutoff)
            AND s."status"::text NOT IN ('REJECTED', 'SUSPENDED', 'NOT_INTERESTED')
            AND (s."status"::text <> 'DRAFT' OR s."createdAt" > now() - interval '48 hours'))
            -- the live approved state keeps holding while a re-KYC draft is in flight (audit round 2 #3)
            OR s.id = (
             SELECT s3.id FROM kyc_submissions s3
              WHERE s3."partnerId" = cp.id
                AND s3."status"::text IN ('APPROVED', 'RE_KYC_REQUIRED')
              ORDER BY s3."createdAt" DESC, s3.id DESC
              LIMIT 1))
     ORDER BY cp."createdAt" ASC, cp.id ASC
     LIMIT 1`;
  const r = Array.isArray(rows) ? rows[0] : undefined;
  return r?.partnerId ? { partnerId: r.partnerId } : null;
}

/** §5.3 error wording (Others show "Others — <name>"). */
export function govRegDuplicateMessage(
  number: string,
  type: GovRegistrationDocType,
  outletCode: string,
  outletName: string,
  name?: string | null,
): string {
  return (
    `Registration No. ${number} (${govRegDisplayLabel(type, name)}) is already used by outlet ${outletCode} (${outletName}). ` +
    'Each outlet needs its own registration unless they are in the same group.'
  );
}

/**
 * The §5.3 refusal message when another outlet holds the number, else null — WITHOUT taking the lock (round 3 #3:
 * verifyField's non-authoritative pre-check, so the reviewer's decision is held, not rolled back).
 */
export async function govRegistrationHolderMessage(
  tx: GovRegUniquenessTx,
  args: GovRegUniquenessArgs,
): Promise<string | null> {
  const holder = await findGovRegistrationHolder(tx, args);
  if (!holder) return null;
  const outlet =
    (await tx.outlet.findFirst({
      where: { partnerId: holder.partnerId, deletedAt: null },
      orderBy: [{ isPrimary: 'desc' }, { createdAt: 'asc' }],
      select: { outletCode: true, name: true },
    })) ??
    (await tx.outlet.findFirst({
      where: { partnerId: holder.partnerId },
      orderBy: [{ isPrimary: 'desc' }, { createdAt: 'asc' }],
      select: { outletCode: true, name: true },
    }));
  return govRegDuplicateMessage(
    args.number,
    args.type,
    outlet?.outletCode ?? 'unknown',
    outlet?.name ?? 'name not on file',
    args.type === 'GOVREG_OTHER' ? args.name : null,
  );
}

/**
 * Lock + check (call INSIDE the transaction, BEFORE creating the registration document row in that same
 * transaction). Throws a 400 naming the holder's primary outlet (isPrimary desc, createdAt asc).
 * Lock order (round 3 #4): ALWAYS after the identity advisory locks of the same transaction (partner row →
 * identity → registration number) — create and approval both follow it.
 */
export async function assertGovRegistrationUnique(tx: GovRegUniquenessTx, args: GovRegUniquenessArgs): Promise<void> {
  await lockGovRegistrationNumber(tx, args);
  const message = await govRegistrationHolderMessage(tx, args);
  if (message) throw new BadRequestException(message);
}
