-- Payout Download → "Upload UTR Results": the APPLY runs as a BACKGROUND JOB in the sales-import worker (owner decision
-- 2027-01-01, Option B). ADDITIVE ONLY: one new table + indexes. No existing table, row or index is changed. Older code
-- ignores it. Rollback: mark QUEUED / RUNNING rows FAILED and set their "fileBytes" = NULL before deploying old code (the
-- old page applies synchronously). Finished rows never keep the file: DONE / FAILED / expired rows have "fileBytes" NULL,
-- so no purge job is needed for the bytes; the small finished rows themselves are kept as the apply history.

SET lock_timeout = '5s';

-- One row per "Apply UTR Results" click (read / written with raw SQL by UtrApplyJobsService).
CREATE TABLE "payout_utr_apply_jobs" (
    "id" TEXT NOT NULL,
    "clientId" TEXT NOT NULL,
    "downloadId" TEXT NOT NULL,               -- the CreditPayoutDownload being applied
    "downloadCode" TEXT NOT NULL,
    "requestId" TEXT,                         -- the page's per-click id (a lost start answer is found by it)
    "fileName" TEXT,
    "fileSha256" TEXT NOT NULL,
    "fileBytes" BYTEA,                        -- the uploaded file; cleared when the job ends (DONE / FAILED)
    "requestedById" TEXT NOT NULL,
    "requestedByName" TEXT NOT NULL,
    "requestedByRole" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'QUEUED',  -- QUEUED | RUNNING | DONE | FAILED
    "stage" TEXT NOT NULL DEFAULT 'QUEUED',   -- QUEUED | CHECKING | APPLYING | FINISHING | DONE
    "processed" INTEGER NOT NULL DEFAULT 0,
    "total" INTEGER NOT NULL DEFAULT 0,
    "claimToken" TEXT,
    "heartbeatAt" TIMESTAMP(3),
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "result" JSONB,                           -- DONE: the apply's answer (written in the apply's own transaction)
    "error" TEXT,                             -- FAILED: why
    "lastError" TEXT,                         -- the last retryable error (shown if the attempts run out)
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "queuedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, -- last time it became QUEUED (start / hand-back): expiry clock
    "startedAt" TIMESTAMP(3),
    "finishedAt" TIMESTAMP(3),

    CONSTRAINT "payout_utr_apply_jobs_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "payout_utr_apply_jobs_status_createdAt_idx" ON "payout_utr_apply_jobs"("status", "createdAt");
-- The expiry sweep / claim predicate: "status" = 'QUEUED' AND "queuedAt" <= / > now - 30 min.
CREATE INDEX "payout_utr_apply_jobs_status_queuedAt_idx" ON "payout_utr_apply_jobs"("status", "queuedAt");
CREATE INDEX "payout_utr_apply_jobs_clientId_downloadId_createdAt_idx" ON "payout_utr_apply_jobs"("clientId", "downloadId", "createdAt");
-- A resent start (same page click) maps to the same job.
CREATE UNIQUE INDEX "payout_utr_apply_jobs_clientId_requestId_key" ON "payout_utr_apply_jobs"("clientId", "requestId");
-- At most ONE queued / running apply per tenant × payout download (a second Start returns the running job).
-- Prisma can't express a partial index; do NOT drop it (UtrApplyJobsService maps its violation to "already running").
CREATE UNIQUE INDEX "payout_utr_apply_jobs_active_download_key" ON "payout_utr_apply_jobs"("clientId", "downloadId")
    WHERE "status" IN ('QUEUED', 'RUNNING');

RESET lock_timeout;
