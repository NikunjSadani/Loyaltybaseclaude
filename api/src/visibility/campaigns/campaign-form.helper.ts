/**
 * Per-campaign photo form (owner 2026-12-31, open Q4) — storage helpers over VisibilityCampaignForm (draft + published
 * pointer) and VisibilityCampaignFormVersion (immutable published snapshots). The tenant VisibilityForm /
 * VisibilityFormVersion tables are only READ here (copy source), never written.
 *
 * `resolveCampaignFormVersion` is THE read the capture service (Lane A) uses to validate a campaign capture and stamp
 * its formVersion. Everything here takes a Prisma client OR a transaction client.
 */
import type { Prisma } from '@prisma/client';

type Db = Pick<Prisma.TransactionClient, 'visibilityCampaignForm' | 'visibilityCampaignFormVersion' | 'visibilityForm'>;

/**
 * The campaign's CURRENT PUBLISHED form version, or null when the campaign has no published form yet (the capture
 * service must then refuse with CAMPAIGN_FORM_NOT_PUBLISHED_MESSAGE). Tenant-pinned: a campaign of another client → null.
 */
export async function resolveCampaignFormVersion(
  tx: Pick<Prisma.TransactionClient, 'visibilityCampaignForm' | 'visibilityCampaignFormVersion'>,
  clientId: string,
  campaignId: string,
): Promise<{ version: number; formSchema: unknown } | null> {
  const form = await tx.visibilityCampaignForm.findUnique({
    where: { campaignId },
    select: { clientId: true, publishedVersion: true },
  });
  if (!form || form.clientId !== clientId || form.publishedVersion == null) return null;
  const snap = await tx.visibilityCampaignFormVersion.findUnique({
    where: { campaignId_version: { campaignId, version: form.publishedVersion } },
    select: { version: true, formSchema: true },
  });
  return snap ? { version: snap.version, formSchema: snap.formSchema } : null;
}

/** A specific published version of a campaign form (rendering an older capture). Tenant-pinned; null if absent. */
export async function getCampaignFormVersion(
  tx: Pick<Prisma.TransactionClient, 'visibilityCampaignFormVersion'>,
  clientId: string,
  campaignId: string,
  version: number,
): Promise<{ version: number; formSchema: unknown } | null> {
  const snap = await tx.visibilityCampaignFormVersion.findUnique({
    where: { campaignId_version: { campaignId, version } },
    select: { clientId: true, version: true, formSchema: true },
  });
  return snap && snap.clientId === clientId ? { version: snap.version, formSchema: snap.formSchema } : null;
}

// ─────────────────────────────────────────────────────────────────────────────
// Reading the form a STORED capture was taken against (capture / review / audit / export / fraud flags).
// A capture taken under a campaign (campaignId set) stores the CAMPAIGN form's version number — it must be looked up
// in VisibilityCampaignFormVersion, never in the tenant VisibilityFormVersion table (same number, different form).
// campaignId is only ever set on a campaigns tenant, so every other capture (Bajaj) keeps its existing tenant read.
// ─────────────────────────────────────────────────────────────────────────────

/** True when a stored capture / submission was taken under a campaign. */
export function isCampaignCaptureRef(c: { campaignId?: string | null }): boolean {
  return typeof c.campaignId === 'string' && c.campaignId.length > 0;
}

/** Map key for a campaign form version: "<campaignId>:<version>". */
export function campaignFormKey(campaignId: string, version: number): string {
  return `${campaignId}:${version}`;
}

/**
 * Batched campaign form snapshots — ONE read for every (campaignId, version) pair, tenant-pinned. Keyed by
 * campaignFormKey; a pair with no snapshot is simply absent (the caller decides — never a tenant-form fallback).
 * No pairs → no read.
 */
export async function loadCampaignFormSchemas(
  tx: Pick<Prisma.TransactionClient, 'visibilityCampaignFormVersion'>,
  clientId: string,
  pairs: ReadonlyArray<{ campaignId: string; version: number }>,
): Promise<Map<string, Prisma.JsonValue>> {
  const out = new Map<string, Prisma.JsonValue>();
  const valid = pairs.filter((p) => typeof p.campaignId === 'string' && p.campaignId && typeof p.version === 'number');
  if (valid.length === 0) return out;
  const snaps = await tx.visibilityCampaignFormVersion.findMany({
    where: {
      clientId,
      campaignId: { in: [...new Set(valid.map((p) => p.campaignId))] },
      version: { in: [...new Set(valid.map((p) => p.version))] },
    },
    select: { campaignId: true, version: true, formSchema: true },
  });
  for (const s of snaps ?? []) out.set(campaignFormKey(s.campaignId, s.version), s.formSchema);
  return out;
}

/** The tenant's current published photo form (the copy source), or null when it has none. Read-only. */
export async function tenantPublishedForm(
  tx: Pick<Prisma.TransactionClient, 'visibilityForm'>,
  clientId: string,
): Promise<{ version: number; formSchema: Prisma.JsonValue } | null> {
  const form = await tx.visibilityForm.findUnique({ where: { clientId }, select: { version: true, formSchema: true } });
  return form ? { version: form.version, formSchema: form.formSchema } : null;
}

/**
 * Seed a NEW campaign's form from the tenant's published form: draft = the copy AND published as v1 (so reps can capture
 * from day one). Caller has already checked the tenant form exists (campaign create refuses otherwise).
 */
export async function seedCampaignFormFromTenant(
  tx: Db,
  args: { clientId: string; campaignId: string; actorId: string; tenantForm: { version: number; formSchema: Prisma.JsonValue } },
): Promise<{ version: number }> {
  const schema = args.tenantForm.formSchema as Prisma.InputJsonValue;
  await tx.visibilityCampaignForm.create({
    data: {
      clientId: args.clientId,
      campaignId: args.campaignId,
      draftSchema: schema,
      publishedVersion: 1,
      copiedFromTenantVersion: args.tenantForm.version,
      updatedById: args.actorId,
    },
  });
  await tx.visibilityCampaignFormVersion.create({
    data: { clientId: args.clientId, campaignId: args.campaignId, version: 1, formSchema: schema, publishedById: args.actorId },
  });
  return { version: 1 };
}
