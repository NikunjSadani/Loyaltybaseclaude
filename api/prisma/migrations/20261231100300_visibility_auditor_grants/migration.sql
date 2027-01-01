-- Visibility campaigns: the client "Visibility Auditor" grant (platform/docs/plans/VISIBILITY-CAMPAIGNS-DESIGN.md —
-- PLATFORM-WIDE, owner-approved 2026-12-31). Same shape as scratch_approver_grants: one row per (clientId, userId).
-- Additive only: one NEW table + its indexes, no FKs (ids only), no existing table touched.
-- Body generated with `prisma migrate diff --from-schema <before> --to-schema prisma/schema.prisma --script`.
-- RETRY-SAFE (audit S8, 2027-01-01): CREATE … IF NOT EXISTS — a re-run is a no-op.
SET lock_timeout = '5s';

-- CreateTable
CREATE TABLE IF NOT EXISTS "visibility_auditor_grants" (
    "id" TEXT NOT NULL,
    "clientId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "grantedById" TEXT NOT NULL,
    "grantedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "revokedAt" TIMESTAMP(3),
    "revokedById" TEXT,
    "revokedReason" TEXT,

    CONSTRAINT "visibility_auditor_grants_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX IF NOT EXISTS "visibility_auditor_grants_userId_idx" ON "visibility_auditor_grants"("userId");

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "visibility_auditor_grants_clientId_userId_key" ON "visibility_auditor_grants"("clientId", "userId");

RESET lock_timeout;
