-- Notification OUTBOX (incident 2026-12-23: a 1,300-outlet credit-batch confirm sent its per-outlet WhatsApp
-- sequentially inside the request → Cloudflare 524 after 125 s although the money committed in ~47 s).
-- ADDITIVE ONLY: one new enum + one new table + its indexes. No existing table, column, constraint or row changes.
-- Rows are written inside the confirm transaction and drained by the EXISTING push-drain scheduler / interval.
SET lock_timeout = '5s';

DO $$ BEGIN
  CREATE TYPE "NotificationOutboxStatus" AS ENUM ('QUEUED', 'PROCESSING', 'SENT', 'FAILED', 'SKIPPED');
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

CREATE TABLE IF NOT EXISTS "notification_outbox" (
    "id" TEXT NOT NULL,
    "clientId" TEXT NOT NULL,
    "sourceType" TEXT NOT NULL,
    "sourceId" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "dedupeKey" TEXT NOT NULL,
    "recipientLabel" TEXT,
    "recipientPhone" TEXT,
    "phoneLast4" TEXT,
    "payload" JSONB NOT NULL,
    "status" "NotificationOutboxStatus" NOT NULL DEFAULT 'QUEUED',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "nextAttemptAt" TIMESTAMP(3),
    "sendStartedAt" TIMESTAMP(3),
    "freeLegDone" BOOLEAN NOT NULL DEFAULT false,
    "outcome" JSONB,
    "failureReason" TEXT,
    "failureKind" TEXT,
    "note" TEXT,
    "claimedAt" TIMESTAMP(3),
    "processedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "notification_outbox_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "notification_outbox_sourceType_sourceId_kind_dedupeKey_key"
  ON "notification_outbox"("sourceType", "sourceId", "kind", "dedupeKey");
CREATE INDEX IF NOT EXISTS "notification_outbox_status_createdAt_idx"
  ON "notification_outbox"("status", "createdAt");
CREATE INDEX IF NOT EXISTS "notification_outbox_clientId_sourceType_sourceId_status_idx"
  ON "notification_outbox"("clientId", "sourceType", "sourceId", "status");
