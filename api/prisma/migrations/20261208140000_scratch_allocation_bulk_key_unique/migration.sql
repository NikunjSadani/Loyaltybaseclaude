-- Scratch bulk allocation (owner 2026-12-08, re-audit B1): a bulk-allocation row key `bulk-<file>-g<gen>-r<row>` must be
-- used ONCE per campaign whoever applies it (the existing unique key is per actor). TENANT-SCOPED module table only;
-- ADDITIVE: one partial unique index over rows whose key starts with "bulk-". Bulk allocation is new in this release, so
-- no released code has written a "bulk-" key; from this release the API also refuses that prefix in the request ids the
-- screens send (single allocations / retrievals). The pre-check below refuses to build the index — loudly, nothing
-- changed — if duplicates exist anyway; find them with:
--   SELECT "campaignId", "idempotencyKey", count(*) FROM "scratch_allocations"
--   WHERE "idempotencyKey" LIKE 'bulk-%' GROUP BY 1, 2 HAVING count(*) > 1;
-- Not expressible in the Prisma schema (partial index) — see the ⚠️ note on ScratchAllocation; the API also takes a
-- per-key advisory lock before writing such a row.
-- Plain session SET of lock_timeout (Prisma ignores SET LOCAL): fail fast instead of queueing. Re-runnable (IF NOT EXISTS).
SET lock_timeout = '5s';

DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM "scratch_allocations" WHERE "idempotencyKey" LIKE 'bulk-%'
    GROUP BY "campaignId", "idempotencyKey" HAVING count(*) > 1
  ) THEN
    RAISE EXCEPTION 'scratch_allocations has duplicate bulk-%% keys per campaign — resolve them before this migration (see the SELECT in its header)';
  END IF;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS "scratch_allocations_campaignId_bulk_key_key"
  ON "scratch_allocations"("campaignId", "idempotencyKey")
  WHERE "idempotencyKey" LIKE 'bulk-%';

RESET lock_timeout;
