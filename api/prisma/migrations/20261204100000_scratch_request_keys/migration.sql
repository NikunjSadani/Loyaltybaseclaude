-- Scratch request keys (owner decision 2026-12-04) — "lost reply on a bad connection" fixes. TENANT-SCOPED module tables
-- only; ADDITIVE (two nullable columns + two unique indexes); no data change; existing rows keep NULL.
--   scratch_cards.revealKey          — the outlet page's per-dialog reveal key: a repeat POST /reveal with the same key
--                                      returns the card that key revealed instead of revealing the next one.
--   scratch_stock_batches.requestKey — the Gifsy "Create cards" form's per-confirm key: a repeat returns the first batch.
-- Plain (non-partial) unique indexes: Postgres treats NULLs as distinct, so rows without a key never collide, and the
-- indexes match schema.prisma exactly (@@unique) — no drift in generated migrations.
-- Plain session SET of lock_timeout (Prisma ignores SET LOCAL): a busy table makes the migration FAIL FAST instead of
-- queueing behind writes. Re-runnable (IF NOT EXISTS).
SET lock_timeout = '5s';

ALTER TABLE "scratch_cards" ADD COLUMN IF NOT EXISTS "revealKey" TEXT;
ALTER TABLE "scratch_stock_batches" ADD COLUMN IF NOT EXISTS "requestKey" TEXT;

CREATE UNIQUE INDEX IF NOT EXISTS "scratch_cards_redemptionId_revealKey_key" ON "scratch_cards"("redemptionId", "revealKey");
CREATE UNIQUE INDEX IF NOT EXISTS "scratch_stock_batches_campaignId_requestKey_key" ON "scratch_stock_batches"("campaignId", "requestKey");
