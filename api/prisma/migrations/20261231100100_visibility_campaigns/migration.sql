-- Visibility campaigns (platform/docs/plans/VISIBILITY-CAMPAIGNS-DESIGN.md — PLATFORM-WIDE, owner-approved 2026-12-31).
-- Additive only: three NEW tables (campaigns, campaign × outlet memberships, append-only campaign history), their
-- indexes / FKs, and one partial unique index Prisma cannot model. No existing table, column or row is changed; the only
-- link to an existing table is the ON DELETE CASCADE foreign key FROM visibility_campaign_outlets to outlets, which takes
-- a brief lock on outlets while it is added — hence lock_timeout. Dormant unless a tenant turns visibilityConfig.campaigns on.
-- Body generated with `prisma migrate diff --from-schema <before> --to-schema prisma/schema.prisma --script`.
-- The partial unique index at the end is guarded by api/src/visibility/campaigns/visibility-campaigns.migration.spec.ts —
-- never drop it if `migrate diff` proposes it.
-- RETRY-SAFE (audit S8, 2027-01-01): every statement is IF NOT EXISTS / duplicate-tolerant, so re-running this file
-- after a partial apply is a no-op for what already exists. Prisma sends the file to Postgres as one script (an
-- implicit transaction — the reason CREATE INDEX CONCURRENTLY cannot be used in a Prisma migration), so a failure
-- normally leaves nothing behind; see the design doc cutover notes for the `migrate resolve` recovery.
SET lock_timeout = '5s';

-- CreateTable
CREATE TABLE IF NOT EXISTS "visibility_campaigns" (
    "id" TEXT NOT NULL,
    "clientId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "startMonth" TEXT NOT NULL,
    "endMonth" TEXT NOT NULL,
    "instructions" TEXT,
    "sampleImageKeys" JSONB NOT NULL DEFAULT '[]',
    "archivedAt" TIMESTAMP(3),
    "createdById" TEXT NOT NULL,
    "createdByRole" TEXT NOT NULL,
    "updatedById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "visibility_campaigns_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "visibility_campaign_outlets" (
    "id" TEXT NOT NULL,
    "clientId" TEXT NOT NULL,
    "campaignId" TEXT NOT NULL,
    "outletId" TEXT NOT NULL,
    "outletCode" TEXT NOT NULL,
    "fromMonth" TEXT NOT NULL,
    "toMonth" TEXT NOT NULL,
    "addedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "addedById" TEXT NOT NULL,
    "removedAt" TIMESTAMP(3),
    "removedById" TEXT,

    CONSTRAINT "visibility_campaign_outlets_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "visibility_campaign_events" (
    "id" TEXT NOT NULL,
    "clientId" TEXT NOT NULL,
    "campaignId" TEXT NOT NULL,
    "action" TEXT NOT NULL,
    "changes" JSONB NOT NULL,
    "outletCount" INTEGER,
    "outletCodes" JSONB,
    "actorUserId" TEXT NOT NULL,
    "actorName" TEXT NOT NULL,
    "actorRole" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "visibility_campaign_events_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX IF NOT EXISTS "visibility_campaigns_clientId_startMonth_idx" ON "visibility_campaigns"("clientId", "startMonth");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "visibility_campaign_outlets_clientId_outletId_idx" ON "visibility_campaign_outlets"("clientId", "outletId");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "visibility_campaign_outlets_campaignId_idx" ON "visibility_campaign_outlets"("campaignId");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "visibility_campaign_events_campaignId_createdAt_idx" ON "visibility_campaign_events"("campaignId", "createdAt");

-- AddForeignKey (retry-safe: Postgres has no ADD CONSTRAINT IF NOT EXISTS → skip when it already exists)
DO $$ BEGIN
  ALTER TABLE "visibility_campaign_outlets" ADD CONSTRAINT "visibility_campaign_outlets_campaignId_fkey" FOREIGN KEY ("campaignId") REFERENCES "visibility_campaigns"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

-- AddForeignKey
DO $$ BEGIN
  ALTER TABLE "visibility_campaign_outlets" ADD CONSTRAINT "visibility_campaign_outlets_outletId_fkey" FOREIGN KEY ("outletId") REFERENCES "outlets"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

-- ── Migration-only constraint (Prisma cannot model it) ─────────────────────────────────────────
-- At most one ACTIVE membership per (campaign, outlet); a removed membership (removedAt set) is history and may repeat.
CREATE UNIQUE INDEX IF NOT EXISTS "visibility_campaign_outlets_active_key" ON "visibility_campaign_outlets" ("campaignId", "outletId") WHERE "removedAt" IS NULL;

RESET lock_timeout;
