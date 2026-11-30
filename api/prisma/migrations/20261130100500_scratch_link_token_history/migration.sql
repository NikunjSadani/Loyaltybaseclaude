-- Scratch cards — link-token history (security audit 2026-11-30, finding "unindexed public lookup").
-- SCRATCH-ONLY: one new table, nothing else touched.
--
-- Every link token ever issued for a redemption (sha256 hex only — never the token) is recorded here by the
-- redemption submit (REDEEM), the staff resend (RESEND) and the Gifsy hand-issued link (ROTATE). The public outlet
-- page resolves a token by the CURRENT hash on scratch_redemptions (unique index) and, if absent, by this table's
-- unique hash index → "replaced by a newer link". This replaces the old JSON-path scan over scratch_messages.
-- The (redemptionId, createdAt) index also serves the "5 resends per redemption per IST day" cap.

CREATE TABLE "scratch_link_tokens" (
    "id" TEXT NOT NULL,
    "hash" TEXT NOT NULL,
    "clientId" TEXT NOT NULL,
    "campaignId" TEXT NOT NULL,
    "redemptionId" TEXT NOT NULL,
    "source" TEXT NOT NULL,
    "createdById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "scratch_link_tokens_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "scratch_link_tokens_hash_key" ON "scratch_link_tokens"("hash");
CREATE INDEX "scratch_link_tokens_redemptionId_createdAt_idx" ON "scratch_link_tokens"("redemptionId", "createdAt");

-- Backfill (idempotent): current hashes, every hash a LINK / LINK_RESEND message carried, and hand-issued (Gifsy)
-- rotations, which only exist in the audit log. Shape-checked; duplicates collapse to the earliest sighting.
INSERT INTO "scratch_link_tokens" ("id", "hash", "clientId", "campaignId", "redemptionId", "source", "createdAt")
SELECT 'bf_' || md5(h."hash"), h."hash", h."clientId", h."campaignId", h."redemptionId", 'BACKFILL', h."at"
FROM (
  SELECT DISTINCT ON (x."hash") x."hash", x."clientId", x."campaignId", x."redemptionId", x."at"
  FROM (
    SELECT r."linkTokenHash" AS "hash", r."clientId", r."campaignId", r."id" AS "redemptionId", r."linkIssuedAt" AS "at"
    FROM "scratch_redemptions" r
    UNION ALL
    SELECT m."bodyVarsRef"->>'linkTokenHash', r."clientId", r."campaignId", r."id", m."createdAt"
    FROM "scratch_messages" m JOIN "scratch_redemptions" r ON r."id" = m."redemptionId"
    WHERE m."kind"::text IN ('LINK', 'LINK_RESEND')
    UNION ALL
    SELECT a."metadata"->>'linkTokenHash', r."clientId", r."campaignId", r."id", a."createdAt"
    FROM "audit_logs" a JOIN "scratch_redemptions" r ON r."id" = a."entityId"
    WHERE a."entityType" = 'ScratchRedemption' AND a."metadata" ? 'linkTokenHash'
  ) x
  WHERE x."hash" ~ '^[0-9a-f]{64}$'
  ORDER BY x."hash", x."at" ASC
) h
ON CONFLICT ("hash") DO NOTHING;
