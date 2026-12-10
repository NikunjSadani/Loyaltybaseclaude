-- Scratch approver grants (owner decision 2026-12-07): "MIS user + approve right". An MIS_USER of a tenant can be allowed
-- by head office (CLIENT_ADMIN) / an assumed Gifsy admin to use scratch Approvals (card by card + bulk Excel). TENANT-SCOPED
-- module table only; ADDITIVE (one new table + its indexes); no existing table, type or row is touched.
-- Plain session SET of lock_timeout (Prisma ignores SET LOCAL): fail fast instead of queueing. Re-runnable (IF NOT EXISTS).
SET lock_timeout = '5s';

CREATE TABLE IF NOT EXISTS "scratch_approver_grants" (
    "id" TEXT NOT NULL,
    "clientId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "grantedById" TEXT NOT NULL,
    "grantedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "revokedAt" TIMESTAMP(3),
    "revokedById" TEXT,
    "revokedReason" TEXT,

    CONSTRAINT "scratch_approver_grants_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "scratch_approver_grants_clientId_userId_key" ON "scratch_approver_grants"("clientId", "userId");
CREATE INDEX IF NOT EXISTS "scratch_approver_grants_userId_idx" ON "scratch_approver_grants"("userId");
