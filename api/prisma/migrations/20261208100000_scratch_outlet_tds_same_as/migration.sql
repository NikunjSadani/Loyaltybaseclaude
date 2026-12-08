-- Scratch outlets: Gifsy "This new outlet is the same shop as X" (owner 2026-12-08, "Outlet beats + ISR mapping" —
-- Pladis). TENANT-SCOPED module table only; ADDITIVE: one NULLABLE column. No existing column, constraint or row changes.
-- Plain session SET of lock_timeout (Prisma ignores SET LOCAL): fail fast instead of queueing. Re-runnable (IF NOT EXISTS).
SET lock_timeout = '5s';

ALTER TABLE "scratch_outlets" ADD COLUMN IF NOT EXISTS "tdsSameAsOutletId" TEXT;

RESET lock_timeout;
