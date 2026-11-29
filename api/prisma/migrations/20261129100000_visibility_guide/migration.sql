-- VISIBILITY GUIDE (owner-approved 2026-11-29, platform-wide but DORMANT): per-client "what to photograph"
-- guide shown to the rep + reviewer (display only — never affects approval / eligibility / totals).
-- Active for a client only when its visibility_guides row exists AND enabled (Deoleo: no row → nothing changes).
-- Design: platform/docs/plans/VISIBILITY-GUIDE-DESIGN.md §2.
-- Additive only: three new tables + indexes. No FKs, no existing table touched. Re-runnable (IF NOT EXISTS).
SET lock_timeout = '5s';

CREATE TABLE IF NOT EXISTS "visibility_guides" (
    "id" TEXT NOT NULL,
    "clientId" TEXT NOT NULL,
    "enabled" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "updatedById" TEXT,

    CONSTRAINT "visibility_guides_pkey" PRIMARY KEY ("id")
);

CREATE TABLE IF NOT EXISTS "visibility_guide_versions" (
    "id" TEXT NOT NULL,
    "clientId" TEXT NOT NULL,
    "validFromMonth" TEXT NOT NULL,
    "grid" JSONB NOT NULL,
    "createdById" TEXT,
    "updatedById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "visibility_guide_versions_pkey" PRIMARY KEY ("id")
);

CREATE TABLE IF NOT EXISTS "visibility_guide_campaigns" (
    "id" TEXT NOT NULL,
    "clientId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "brandCode" TEXT,
    "brandLabel" TEXT NOT NULL,
    "startMonth" TEXT NOT NULL,
    "endMonth" TEXT NOT NULL,
    "states" JSONB NOT NULL DEFAULT '[]',
    "subPrograms" JSONB NOT NULL DEFAULT '[]',
    "images" JSONB NOT NULL DEFAULT '{}',
    "archivedAt" TIMESTAMP(3),
    "createdById" TEXT,
    "updatedById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "visibility_guide_campaigns_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "visibility_guides_clientId_key"
  ON "visibility_guides"("clientId");
CREATE UNIQUE INDEX IF NOT EXISTS "visibility_guide_versions_clientId_validFromMonth_key"
  ON "visibility_guide_versions"("clientId", "validFromMonth");
CREATE INDEX IF NOT EXISTS "visibility_guide_campaigns_clientId_startMonth_idx"
  ON "visibility_guide_campaigns"("clientId", "startMonth");

RESET lock_timeout;
