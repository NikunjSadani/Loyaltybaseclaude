-- Scratch cards: Gifsy "Edit / Delete an unpaid redemption" (owner-approved 2026-12-15). TENANT-SCOPED module tables only;
-- ADDITIVE: three NULLABLE columns on scratch_redemptions (soft delete), one NULLABLE column on scratch_link_tokens, one new
-- enum + one new table (the change ledger / card-history source / idempotency keys) and their indexes. No existing column,
-- constraint or row changes; existing rows keep NULL (= not deleted / link not revoked).
-- Plain session SET of lock_timeout (Prisma ignores SET LOCAL): a busy table makes the migration FAIL FAST instead of
-- queueing behind writes. Re-runnable (IF NOT EXISTS; the enum is guarded).
SET lock_timeout = '5s';

ALTER TABLE "scratch_redemptions" ADD COLUMN IF NOT EXISTS "deletedAt" TIMESTAMP(3);
ALTER TABLE "scratch_redemptions" ADD COLUMN IF NOT EXISTS "deletedById" TEXT;
ALTER TABLE "scratch_redemptions" ADD COLUMN IF NOT EXISTS "deleteReason" TEXT;
CREATE INDEX IF NOT EXISTS "scratch_redemptions_campaignId_deletedAt_idx" ON "scratch_redemptions"("campaignId", "deletedAt");

ALTER TABLE "scratch_link_tokens" ADD COLUMN IF NOT EXISTS "revokedAt" TIMESTAMP(3);

DO $$ BEGIN
  CREATE TYPE "ScratchRedemptionChangeKind" AS ENUM ('DELETE', 'EDIT');
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

CREATE TABLE IF NOT EXISTS "scratch_redemption_changes" (
    "id" TEXT NOT NULL,
    "clientId" TEXT NOT NULL,
    "campaignId" TEXT NOT NULL,
    "redemptionId" TEXT NOT NULL,
    "kind" "ScratchRedemptionChangeKind" NOT NULL,
    "reason" TEXT NOT NULL,
    "actorUserId" TEXT NOT NULL,
    "requestKey" TEXT NOT NULL,
    "payloadHash" TEXT NOT NULL,
    "redeemedBySalesUserId" TEXT NOT NULL,
    "cardIds" TEXT[],
    "before" JSONB NOT NULL,
    "after" JSONB NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "scratch_redemption_changes_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "scratch_redemption_changes_campaignId_actorUserId_requestKey_key" ON "scratch_redemption_changes"("campaignId", "actorUserId", "requestKey");
CREATE INDEX IF NOT EXISTS "scratch_redemption_changes_redemptionId_createdAt_idx" ON "scratch_redemption_changes"("redemptionId", "createdAt");
CREATE INDEX IF NOT EXISTS "scratch_redemption_changes_campaignId_createdAt_idx" ON "scratch_redemption_changes"("campaignId", "createdAt");
CREATE INDEX IF NOT EXISTS "scratch_redemption_changes_cardIds_idx" ON "scratch_redemption_changes" USING GIN ("cardIds");

RESET lock_timeout;
