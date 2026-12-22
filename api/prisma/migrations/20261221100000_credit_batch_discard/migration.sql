-- Credits upload: "Discard batch" for a waiting (PENDING_CONFIRM) manual-upload batch (dual audit 2026-12-21).
-- ADDITIVE: one enum value + three NULLABLE columns on credit_batches. No existing column, constraint or row changes;
-- existing rows keep NULL (= not discarded). A DISCARDED batch is terminal (never confirmed, never credited).
-- ALTER TYPE ... ADD VALUE is not used by anything else in this migration, so it is safe in the migration transaction.
SET lock_timeout = '5s';

ALTER TYPE "CreditBatchStatus" ADD VALUE IF NOT EXISTS 'DISCARDED';

ALTER TABLE "credit_batches" ADD COLUMN IF NOT EXISTS "discardedAt" TIMESTAMP(3);
ALTER TABLE "credit_batches" ADD COLUMN IF NOT EXISTS "discardedBy" TEXT;
ALTER TABLE "credit_batches" ADD COLUMN IF NOT EXISTS "discardReason" TEXT;
