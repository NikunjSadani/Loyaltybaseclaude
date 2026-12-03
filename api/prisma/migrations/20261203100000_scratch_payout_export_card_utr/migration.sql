-- Scratch payouts — UTR on the payment-file membership (owner 2026-12-03, Q4). TENANT-SCOPED module table only.
-- Additive: one nullable column + one index on "scratch_payout_export_cards" (scratch module; no other tenant's data).
-- PAID keeps its UTR here; a bank RETURN keeps the returned UTR on that membership, so the import can refuse a UTR that
-- is already recorded for another card, or one the bank returned for this card. No backfill (no prod data yet); the
-- import also reads scratch_cards.utr for live paid cards. Re-runnable (IF NOT EXISTS). Plain session SET of
-- lock_timeout (Prisma ignores SET LOCAL): a busy table makes the file FAIL FAST instead of queueing behind writes.
SET lock_timeout = '5s';

ALTER TABLE "scratch_payout_export_cards" ADD COLUMN IF NOT EXISTS "utr" TEXT;

CREATE INDEX IF NOT EXISTS "scratch_payout_export_cards_clientId_utr_idx" ON "scratch_payout_export_cards"("clientId", "utr");
