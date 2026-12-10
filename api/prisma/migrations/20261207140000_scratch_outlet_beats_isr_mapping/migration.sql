-- Scratch outlets: "Outlet beats + ISR mapping" (owner 2026-12-07, Pladis — behind a per-client switch, default OFF).
-- TENANT-SCOPED module table only; ADDITIVE: three NULLABLE columns + one index on scratch_outlets. No existing column,
-- constraint, type or row is changed (outletCode stays NOT NULL — a rep-added outlet with no ID yet stores '' and a
-- synthetic outletCodeKey '~NO-ID~<random>', so @@unique(campaignId, outletCodeKey) still holds).
-- Plain session SET of lock_timeout (Prisma ignores SET LOCAL): fail fast instead of queueing. Re-runnable (IF NOT EXISTS).
SET lock_timeout = '5s';

ALTER TABLE "scratch_outlets" ADD COLUMN IF NOT EXISTS "beatId" TEXT;
ALTER TABLE "scratch_outlets" ADD COLUMN IF NOT EXISTS "beatName" TEXT;
ALTER TABLE "scratch_outlets" ADD COLUMN IF NOT EXISTS "mappedSalesUserId" TEXT;

CREATE INDEX IF NOT EXISTS "scratch_outlets_campaignId_mappedSalesUserId_idx" ON "scratch_outlets"("campaignId", "mappedSalesUserId");

RESET lock_timeout;
