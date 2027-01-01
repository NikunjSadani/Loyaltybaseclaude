-- Visibility campaigns: the per-campaign photo form (platform/docs/plans/VISIBILITY-CAMPAIGNS-DESIGN.md — PLATFORM-WIDE,
-- owner-approved 2026-12-31, open Q4 "per-campaign form") + the add-outlets preview handoff. Additive only: three NEW
-- tables (the campaign form draft + published pointer, its immutable published versions, and the add-outlets
-- preview → confirm rows), their indexes and their ON DELETE CASCADE FKs to
-- visibility_campaigns (itself new in 20261231100100). The tenant visibility_forms / visibility_form_versions tables are
-- NOT touched. Dormant unless a tenant turns visibilityConfig.campaigns on.
-- Body in `prisma migrate diff --from-schema <before> --to-schema prisma/schema.prisma --script` form; its shape is
-- guarded by api/src/visibility/campaigns/visibility-campaigns.migration.spec.ts.
-- RETRY-SAFE (audit S8, 2027-01-01): IF NOT EXISTS + duplicate-tolerant FKs — a re-run is a no-op.
SET lock_timeout = '5s';

-- CreateTable
CREATE TABLE IF NOT EXISTS "visibility_campaign_forms" (
    "id" TEXT NOT NULL,
    "clientId" TEXT NOT NULL,
    "campaignId" TEXT NOT NULL,
    "draftSchema" JSONB,
    "publishedVersion" INTEGER,
    "copiedFromTenantVersion" INTEGER,
    "updatedById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "visibility_campaign_forms_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "visibility_campaign_form_versions" (
    "id" TEXT NOT NULL,
    "clientId" TEXT NOT NULL,
    "campaignId" TEXT NOT NULL,
    "version" INTEGER NOT NULL,
    "formSchema" JSONB NOT NULL,
    "publishedById" TEXT,
    "publishedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "visibility_campaign_form_versions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "visibility_campaign_outlet_previews" (
    "id" TEXT NOT NULL,
    "clientId" TEXT NOT NULL,
    "campaignId" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "input" JSONB NOT NULL,
    "rows" JSONB NOT NULL,
    "refusedRows" JSONB,
    "createdById" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "confirmedAt" TIMESTAMP(3),

    CONSTRAINT "visibility_campaign_outlet_previews_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "visibility_campaign_forms_campaignId_key" ON "visibility_campaign_forms"("campaignId");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "visibility_campaign_forms_clientId_idx" ON "visibility_campaign_forms"("clientId");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "visibility_campaign_form_versions_clientId_idx" ON "visibility_campaign_form_versions"("clientId");

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "visibility_campaign_form_versions_campaignId_version_key" ON "visibility_campaign_form_versions"("campaignId", "version");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "visibility_campaign_outlet_previews_campaignId_status_idx" ON "visibility_campaign_outlet_previews"("campaignId", "status");

-- AddForeignKey (retry-safe: skipped when it already exists)
DO $$ BEGIN
  ALTER TABLE "visibility_campaign_forms" ADD CONSTRAINT "visibility_campaign_forms_campaignId_fkey" FOREIGN KEY ("campaignId") REFERENCES "visibility_campaigns"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

-- AddForeignKey
DO $$ BEGIN
  ALTER TABLE "visibility_campaign_form_versions" ADD CONSTRAINT "visibility_campaign_form_versions_campaignId_fkey" FOREIGN KEY ("campaignId") REFERENCES "visibility_campaigns"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

-- AddForeignKey
DO $$ BEGIN
  ALTER TABLE "visibility_campaign_outlet_previews" ADD CONSTRAINT "visibility_campaign_outlet_previews_campaignId_fkey" FOREIGN KEY ("campaignId") REFERENCES "visibility_campaigns"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

RESET lock_timeout;
