import { Logger } from '@nestjs/common';
import type { KycDocumentType, Prisma } from '@prisma/client';
import { JwtPayload } from '../common/decorators/current-user.decorator';
import { platformWide } from '../common/tenant-scope';
import { GOV_REG_DOC_TYPES, GOV_REGISTRATION_FEATURE, isGovRegistrationEnabled } from '../common/gov-registration';
import type { TenantService } from '../tenant/tenant.service';

/**
 * KYC Government Registration Document — DB-backed scope helpers (KYC-GOV-REGISTRATION-DESIGN.md §4.2).
 * Step 0 — FROZEN; shared by Lane B (read surfaces) and Lane C (exports). Every read is ONE query.
 */

const logger = new Logger('GovRegistrationScope');

/** Typed (not cast): tsc fails here if a GOV_REG_DOC_TYPES literal is missing from the Prisma enum. */
const GOV_REG_PRISMA_TYPES: KycDocumentType[] = [...GOV_REG_DOC_TYPES];

type ClientReader = { client: Pick<Prisma.TransactionClient['client'], 'findMany'> };
type ClientScopeReader = { client: Pick<Prisma.TransactionClient['client'], 'findMany' | 'findUnique'> };
type DocReader = { kycDocument: Pick<Prisma.TransactionClient['kycDocument'], 'findMany'> };

/**
 * Whether the caller's KYC read scope carries the registration key / export columns at all. Same scope semantics as
 * `KycService.fastTrackInScope`:
 *   - `recordClientId` given (single record) → THAT record's tenant flag;
 *   - a tenant-pinned caller (assumed GIFSY / CLIENT_ADMIN / sales …) → their tenant's flag;
 *   - an un-assumed GIFSY (platform-wide read) → true iff ANY tenant has the flag.
 * On a read ERROR it warns and fails CLOSED (false) — unlike fast-track, never invents columns / keys, so a flag-OFF
 * scope (Deoleo) can never get a changed file or JSON from a transient failure.
 */
export async function govRegistrationInScope(
  prisma: ClientScopeReader,
  // Kept for the existing call sites; no longer read (round 3 #2: TenantService.resolveClient is cached and throws
  // Forbidden / NotFound for inactive / unknown clients — the flag comes from a FRESH client.features read instead,
  // the same source KycService.create uses).
  _tenant: Pick<TenantService, 'resolveClient'>,
  user: JwtPayload,
  recordClientId?: string | null,
): Promise<boolean> {
  const clientId = recordClientId || (platformWide(user) ? null : user.clientId);
  try {
    if (clientId) {
      const c = await prisma.client.findUnique({ where: { id: clientId }, select: { features: true } });
      return isGovRegistrationEnabled(c?.features);
    }
    const clients = await prisma.client.findMany({ select: { features: true } });
    return Array.isArray(clients) && clients.some((c) => isGovRegistrationEnabled(c.features));
  } catch (e) {
    logger.warn(
      `${GOV_REGISTRATION_FEATURE} scope check failed (${clientId ?? 'all tenants'}); treating as OFF. ` +
        (e instanceof Error ? e.message : String(e)),
    );
    return false;
  }
}

/** clientId → flag (ON iff features.kycGovRegistrationDoc === true), ONE query. Ids not found → false. */
export async function loadGovRegistrationFlags(
  prisma: ClientReader,
  clientIds: string[],
): Promise<Map<string, boolean>> {
  const ids = [...new Set((clientIds ?? []).filter((id): id is string => typeof id === 'string' && id.length > 0))];
  const out = new Map<string, boolean>();
  for (const id of ids) out.set(id, false);
  if (ids.length === 0) return out;
  const rows = await prisma.client.findMany({ where: { id: { in: ids } }, select: { id: true, features: true } });
  for (const r of rows ?? []) out.set(r.id, isGovRegistrationEnabled(r.features));
  return out;
}

/**
 * submissionId → its registration documents (types ∈ GOV_REG_DOC_TYPES, newest first, with metadata), ONE query.
 * Every requested id is present in the map (empty array when it has none).
 */
export async function loadGovRegistrationDocs(
  prisma: DocReader,
  submissionIds: string[],
): Promise<Map<string, { documentType: string; metadata: unknown; createdAt: Date }[]>> {
  const ids = [...new Set((submissionIds ?? []).filter((id): id is string => typeof id === 'string' && id.length > 0))];
  const out = new Map<string, { documentType: string; metadata: unknown; createdAt: Date }[]>();
  for (const id of ids) out.set(id, []);
  if (ids.length === 0) return out;
  const rows = await prisma.kycDocument.findMany({
    where: {
      kycSubmissionId: { in: ids },
      documentType: { in: GOV_REG_PRISMA_TYPES },
    },
    select: { kycSubmissionId: true, documentType: true, metadata: true, createdAt: true },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
  });
  for (const r of rows ?? []) {
    out.get(r.kycSubmissionId)?.push({ documentType: r.documentType, metadata: r.metadata, createdAt: r.createdAt });
  }
  return out;
}
