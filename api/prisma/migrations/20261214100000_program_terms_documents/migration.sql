-- Programme Terms & Conditions PDF per tenant (owner request 2026-12-14). ADDITIVE ONLY: 1 new table + 2 indexes.
-- No existing table is touched -> every tenant (incl. Deoleo) is unchanged until a Gifsy admin uploads a document.
-- Idempotent (IF NOT EXISTS), so a re-run after a partial apply is safe. See platform/docs/plans/PROGRAM-TERMS.md.
SET lock_timeout = '5s';

-- CreateTable
CREATE TABLE IF NOT EXISTS "program_terms_documents" (
    "id" TEXT NOT NULL,
    "clientId" TEXT NOT NULL,
    "versionLabel" TEXT NOT NULL,
    "fileKey" TEXT NOT NULL,
    "originalName" TEXT NOT NULL,
    "sizeBytes" INTEGER NOT NULL,
    "sha256" TEXT NOT NULL,
    "uploadedById" TEXT NOT NULL,
    "uploadedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "program_terms_documents_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "program_terms_documents_clientId_versionLabel_key" ON "program_terms_documents"("clientId", "versionLabel");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "program_terms_documents_clientId_uploadedAt_idx" ON "program_terms_documents"("clientId", "uploadedAt");

RESET lock_timeout;
