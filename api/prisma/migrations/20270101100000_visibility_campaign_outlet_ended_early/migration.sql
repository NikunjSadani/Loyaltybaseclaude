-- Visibility campaigns — audit fix S4 (2027-01-01): mark a membership that was ended EARLY (an outlet taken out of a
-- campaign after a capture: it stays this month / ended last month), so a later change of the campaign's end month never
-- extends it again. Additive only: two NULLABLE columns with no default on visibility_campaign_outlets (itself new in
-- 20261231100100, dormant unless a tenant turns visibilityConfig.campaigns on) — metadata-only, no rewrite, no backfill
-- (no campaign tenant exists yet). RETRY-SAFE: ADD COLUMN IF NOT EXISTS.
SET lock_timeout = '5s';

-- AlterTable
ALTER TABLE "visibility_campaign_outlets" ADD COLUMN IF NOT EXISTS "endedEarlyAt" TIMESTAMP(3),
ADD COLUMN IF NOT EXISTS "endedEarlyById" TEXT;

RESET lock_timeout;
