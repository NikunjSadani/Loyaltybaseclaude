-- ZTMSE phase 1 (owner-approved ⚠️ PLATFORM-WIDE, 2026-12-10) — add the ZONAL_ADMIN login role (a zonal admin,
-- labelled per client, e.g. Pladis "ZTMSE"). Additive enum value only: no existing row, column or constraint
-- changes. Isolated migration so ADD VALUE is not mixed with other DDL (mirrors 20260821130000_gift_catalogue_vendor_role).
-- Plain session SET of lock_timeout (Prisma ignores SET LOCAL): fail fast instead of queueing. Re-runnable (IF NOT EXISTS).
SET lock_timeout = '5s';

ALTER TYPE "UserRole" ADD VALUE IF NOT EXISTS 'ZONAL_ADMIN';

RESET lock_timeout;
