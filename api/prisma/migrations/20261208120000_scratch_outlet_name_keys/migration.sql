-- Scratch outlets: canonical name / beat keys for the "already in the list" check and the possible-duplicates list
-- (audit 2026-12-08, "Outlet beats + ISR mapping" — Pladis). TENANT-SCOPED module table only; ADDITIVE: two NULLABLE
-- columns + one index. No existing column, constraint or row is changed. The keys follow ONE rule written in the API
-- (outlet-mapping.ts outletTextKey: NFKC, punctuation/symbols stripped, Unicode spaces collapsed, lower-case) — so
-- existing rows are NOT backfilled here in SQL (a second, slightly different rule would split matches); the API fills
-- the keys of a campaign's older rows lazily, in JS, before every check that reads them, and on every name/beat write.
-- Plain session SET of lock_timeout (Prisma ignores SET LOCAL): fail fast instead of queueing. Re-runnable (IF NOT EXISTS).
SET lock_timeout = '5s';

ALTER TABLE "scratch_outlets" ADD COLUMN IF NOT EXISTS "nameKey" TEXT;
ALTER TABLE "scratch_outlets" ADD COLUMN IF NOT EXISTS "beatKey" TEXT;

CREATE INDEX IF NOT EXISTS "scratch_outlets_campaignId_nameKey_idx" ON "scratch_outlets"("campaignId", "nameKey");

RESET lock_timeout;
