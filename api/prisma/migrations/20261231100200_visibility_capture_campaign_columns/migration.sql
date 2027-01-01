-- Visibility campaigns (platform/docs/plans/VISIBILITY-CAMPAIGNS-DESIGN.md — PLATFORM-WIDE, owner-approved 2026-12-31).
-- Additive only: NULLABLE columns with no default on three existing visibility tables (a metadata-only change in
-- Postgres — no table rewrite, no backfill) plus one plain index. Every existing row keeps NULL, which means
-- "not a campaign capture / not on hold / role not recorded" — exactly today's behaviour. lock_timeout because ADD COLUMN
-- and CREATE INDEX take a brief lock on visibility_captures.
--   visibility_captures            + campaignId, holdAt, holdByUserId, holdReason (+ index clientId, campaignId)
--   visibility_capture_submissions + campaignId
--   visibility_review_events       + actorRole
-- Body generated with `prisma migrate diff --from-schema <before> --to-schema prisma/schema.prisma --script`.
-- RETRY-SAFE (audit S8, 2027-01-01): ADD COLUMN IF NOT EXISTS / CREATE INDEX IF NOT EXISTS — a re-run is a no-op.
SET lock_timeout = '5s';

-- AlterTable
ALTER TABLE "visibility_captures" ADD COLUMN IF NOT EXISTS "campaignId" TEXT,
ADD COLUMN IF NOT EXISTS "holdAt" TIMESTAMP(3),
ADD COLUMN IF NOT EXISTS "holdByUserId" TEXT,
ADD COLUMN IF NOT EXISTS "holdReason" TEXT;

-- AlterTable
ALTER TABLE "visibility_capture_submissions" ADD COLUMN IF NOT EXISTS "campaignId" TEXT;

-- AlterTable
ALTER TABLE "visibility_review_events" ADD COLUMN IF NOT EXISTS "actorRole" TEXT;

-- CreateIndex
CREATE INDEX IF NOT EXISTS "visibility_captures_clientId_campaignId_idx" ON "visibility_captures"("clientId", "campaignId");

RESET lock_timeout;
