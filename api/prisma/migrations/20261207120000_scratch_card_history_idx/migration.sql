-- Scratch cards — Card History "All actions" feed indexes (2026-12-07, audit S2). TENANT-SCOPED module tables only;
-- additive (indexes only); no data change. Each part of the feed walks one of these newest-first and stops after one page
-- (api/src/scratch/history/card-history.service.ts `actions`), instead of sorting the whole campaign on every page.
-- Already covered: scratch_redemptions (campaignId, createdAt). Declared in schema.prisma (@@index) so a generated
-- migration never drops them. Re-runnable (IF NOT EXISTS). Plain session SET of lock_timeout (Prisma ignores SET LOCAL):
-- a busy table makes the migration FAIL FAST instead of queueing behind writes.
SET lock_timeout = '5s';

CREATE INDEX IF NOT EXISTS "scratch_cards_campaignId_revealedAt_idx" ON "scratch_cards"("campaignId", "revealedAt");
CREATE INDEX IF NOT EXISTS "scratch_cards_campaignId_approvedAt_idx" ON "scratch_cards"("campaignId", "approvedAt");
CREATE INDEX IF NOT EXISTS "scratch_allocations_campaignId_createdAt_idx" ON "scratch_allocations"("campaignId", "createdAt");
CREATE INDEX IF NOT EXISTS "scratch_stock_batches_campaignId_createdAt_idx" ON "scratch_stock_batches"("campaignId", "createdAt");
CREATE INDEX IF NOT EXISTS "scratch_payout_export_cards_exportId_createdAt_idx" ON "scratch_payout_export_cards"("exportId", "createdAt");
CREATE INDEX IF NOT EXISTS "scratch_payout_export_cards_exportId_outcomeAt_idx" ON "scratch_payout_export_cards"("exportId", "outcomeAt");
