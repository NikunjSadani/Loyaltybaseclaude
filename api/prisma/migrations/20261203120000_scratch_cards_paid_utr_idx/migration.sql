-- Scratch payouts — UTR lookup index (audit 2026-12-03, G). TENANT-SCOPED module table only; additive; no data change.
-- The payout import checks, under the per-client UTR lock, whether a file's PAID UTRs are already recorded on a LIVE paid
-- card of the tenant (scratch_cards.utr, stored normalised: spaces removed, upper-case). Without this index that lookup
-- reads every card of the tenant once per part. Partial (PAID cards with a UTR only) so it stays small.
-- ⚠️ Prisma cannot express partial indexes — it is NOT in schema.prisma. Do NOT drop it in a generated migration.
-- Re-runnable (IF NOT EXISTS). Plain session SET of lock_timeout (Prisma ignores SET LOCAL): a busy table makes the
-- migration FAIL FAST instead of queueing behind writes.
SET lock_timeout = '5s';

CREATE INDEX IF NOT EXISTS "scratch_cards_clientId_utr_paid_idx" ON "scratch_cards"("clientId", "utr") WHERE "payoutStatus" = 'PAID' AND "utr" IS NOT NULL;
