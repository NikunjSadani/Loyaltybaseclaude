-- Visibility campaigns (platform/docs/plans/VISIBILITY-CAMPAIGNS-DESIGN.md — PLATFORM-WIDE, owner-approved 2026-12-31).
-- Additive only: NULLABLE columns with no default on three existing visibility tables (a metadata-only change in
-- Postgres — no table rewrite, no backfill) plus one plain index. Every existing row keeps NULL, which means
-- "not a campaign capture / not on hold / role not recorded" — exactly today's behaviour. lock_timeout because ADD COLUMN
-- and CREATE INDEX take a brief lock on visibility_captures.
--   visibility_captures            + campaignId, holdAt, holdByUserId, holdReason (+ index clientId, campaignId)
--   visibility_capture_submissions + campaignId
--   visibility_review_events       + actorRole
-- Body generated with `prisma migrate diff --from-schema <before> --to-schema prisma/schema.prisma --script`.
SET lock_timeout = '5s';

-- AlterTable
ALTER TABLE "visibility_captures" ADD COLUMN     "campaignId" TEXT,
ADD COLUMN     "holdAt" TIMESTAMP(3),
ADD COLUMN     "holdByUserId" TEXT,
ADD COLUMN     "holdReason" TEXT;

-- AlterTable
ALTER TABLE "visibility_capture_submissions" ADD COLUMN     "campaignId" TEXT;

-- AlterTable
ALTER TABLE "visibility_review_events" ADD COLUMN     "actorRole" TEXT;

-- CreateIndex
CREATE INDEX "visibility_captures_clientId_campaignId_idx" ON "visibility_captures"("clientId", "campaignId");

RESET lock_timeout;
