-- Visibility campaigns — owner decision 2027-01-01: a standing outlet that is ALSO in a live campaign for a month is
-- captured TWICE that month (one STANDING capture, campaignId NULL; one CAMPAIGN capture, campaignId set). The single
-- unique (clientId, outletId, windowKey) becomes one PER STREAM, as two PARTIAL unique indexes (Prisma cannot model them;
-- guarded by api/src/visibility/campaigns/visibility-campaigns.migration.spec.ts):
--   standing: (clientId, outletId, windowKey)             WHERE "campaignId" IS NULL      ← every existing row (Bajaj)
--   campaign: (clientId, outletId, windowKey, campaignId) WHERE "campaignId" IS NOT NULL
-- A tenant without campaigns keeps EXACTLY the old uniqueness (all its rows are standing). No column, no row changes.
-- ⚠️ Builds two unique indexes on visibility_captures (writes wait for the build) and drops the old one — run in the
-- migration QUIET WINDOW (see the design doc cutover notes). The new indexes are created BEFORE the old one is dropped,
-- so uniqueness is never unenforced. RETRY-SAFE: IF NOT EXISTS / IF EXISTS.
SET lock_timeout = '5s';

CREATE UNIQUE INDEX IF NOT EXISTS "visibility_captures_standing_window_key"
  ON "visibility_captures" ("clientId", "outletId", "windowKey") WHERE "campaignId" IS NULL;

CREATE UNIQUE INDEX IF NOT EXISTS "visibility_captures_campaign_window_key"
  ON "visibility_captures" ("clientId", "outletId", "windowKey", "campaignId") WHERE "campaignId" IS NOT NULL;

DROP INDEX IF EXISTS "visibility_captures_clientId_outletId_windowKey_key";

RESET lock_timeout;
