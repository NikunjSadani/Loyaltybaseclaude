-- ZTMSE phase 1 (owner-approved ⚠️ PLATFORM-WIDE, 2026-12-10) — a zonal admin's zone link.
-- ADDITIVE: one NULLABLE self-FK column on sales_users (NULL for every existing row → no behaviour change for
-- Deoleo / Bajaj), one index, one FK (ON DELETE SET NULL — a hard-deleted ZNM leaves the zonal admin with
-- "zone not set"). No backfill. Plain session SET of lock_timeout (Prisma ignores SET LOCAL). Re-runnable.
SET lock_timeout = '5s';

ALTER TABLE "sales_users" ADD COLUMN IF NOT EXISTS "zoneZnmId" TEXT;

CREATE INDEX IF NOT EXISTS "sales_users_clientId_zoneZnmId_idx" ON "sales_users"("clientId", "zoneZnmId");

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'sales_users_zoneZnmId_fkey') THEN
    ALTER TABLE "sales_users" ADD CONSTRAINT "sales_users_zoneZnmId_fkey"
      FOREIGN KEY ("zoneZnmId") REFERENCES "sales_users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
  END IF;
END $$;

RESET lock_timeout;
