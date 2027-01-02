-- SPIN-THE-WHEEL — core tables (TENANT-SCOPED; design SPIN-WHEEL-MODULE-PLAN.md §6 + §14).
-- Additive only: new Spin* enums + spin_* tables, their indexes / FKs, plus the constraints Prisma cannot model
-- (CHECKs + partial unique indexes) appended at the end. No existing table, column or row is changed; the only links
-- to existing tables are three ON DELETE SET NULL foreign keys FROM spin_entries (outlets, channel_partners,
-- sales_users), which take a brief lock on those tables while they are added — hence lock_timeout.
-- Body generated with `prisma migrate diff --from-schema <before> --to-schema prisma/schema.prisma --script`; the
-- OtpPurpose value ships in its own migration right before this one.
-- The migration-only constraints are guarded by api/src/spin/core/spin.schema-guard.spec.ts — never drop them if
-- `migrate diff` proposes it.
SET lock_timeout = '5s';

-- CreateEnum
CREATE TYPE "SpinCampaignStatus" AS ENUM ('DRAFT', 'LIVE', 'PAUSED', 'CLOSED');

-- CreateEnum
CREATE TYPE "SpinPlayResult" AS ENUM ('WIN', 'LOSE');

-- CreateEnum
CREATE TYPE "SpinLossReason" AS ENUM ('ALREADY_WON', 'CAP_FULL', 'NO_STOCK', 'CHANCE');

-- CreateEnum
CREATE TYPE "SpinDoor" AS ENUM ('PORTAL', 'LINK');

-- CreateEnum
CREATE TYPE "SpinClaimStatus" AS ENUM ('WON', 'CHOSEN', 'SUBMITTED', 'CHECKED', 'SENT_BACK', 'FORFEITED', 'CANCELLED');

-- CreateEnum
CREATE TYPE "SpinFulfilmentStatus" AS ENUM ('NOT_SENT', 'DISPATCHED', 'DELIVERED', 'FAILED');

-- CreateEnum
CREATE TYPE "SpinDispatchOutcome" AS ENUM ('DELIVERED', 'FAILED');

-- CreateEnum
CREATE TYPE "SpinFailedParcel" AS ENUM ('RETURNED', 'LOST');

-- CreateEnum
CREATE TYPE "SpinDetailsSource" AS ENUM ('OUTLET', 'GIFSY', 'KYC');

-- CreateEnum
CREATE TYPE "SpinUploadKind" AS ENUM ('LIST', 'DISPATCH');

-- CreateEnum
CREATE TYPE "SpinUploadSource" AS ENUM ('EXCEL', 'PICKER');

-- CreateEnum
CREATE TYPE "SpinUploadStatus" AS ENUM ('PREVIEWED', 'CONFIRMED', 'DISCARDED');

-- CreateEnum
CREATE TYPE "SpinMessageKind" AS ENUM ('OTP', 'CLAIM_SUBMITTED', 'SENT_BACK', 'DISPATCHED', 'TEST');

-- CreateEnum
CREATE TYPE "SpinMessageChannel" AS ENUM ('WHATSAPP', 'SMS');

-- CreateEnum
CREATE TYPE "SpinMessageStatus" AS ENUM ('QUEUED', 'SENT', 'FAILED', 'NOT_CONFIGURED', 'INVALID_RECIPIENT');

-- CreateTable
CREATE TABLE "spin_campaigns" (
    "id" TEXT NOT NULL,
    "clientId" TEXT NOT NULL,
    "code" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "startAt" TIMESTAMP(3),
    "endAt" TIMESTAMP(3),
    "status" "SpinCampaignStatus" NOT NULL DEFAULT 'DRAFT',
    "liveAt" TIMESTAMP(3),
    "liveById" TEXT,
    "pausedAt" TIMESTAMP(3),
    "pausedById" TEXT,
    "closedAt" TIMESTAMP(3),
    "closedById" TEXT,
    "closeReason" TEXT,
    "closedForfeited" INTEGER,
    "look" JSONB NOT NULL DEFAULT '{}',
    "templates" JSONB NOT NULL DEFAULT '{}',
    "settings" JSONB NOT NULL DEFAULT '{}',
    "terms" TEXT,
    "consentText" TEXT,
    "taxTreatment" TEXT,
    "taxDetails" JSONB,
    "taxRecordedAt" TIMESTAMP(3),
    "taxRecordedById" TEXT,
    "version" INTEGER NOT NULL DEFAULT 0,
    "createdById" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "spin_campaigns_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "spin_tiers" (
    "id" TEXT NOT NULL,
    "clientId" TEXT NOT NULL,
    "campaignId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "nameKey" TEXT NOT NULL,
    "sortOrder" INTEGER NOT NULL DEFAULT 0,
    "colours" JSONB NOT NULL DEFAULT '{}',
    "version" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "spin_tiers_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "spin_rules" (
    "id" TEXT NOT NULL,
    "clientId" TEXT NOT NULL,
    "campaignId" TEXT NOT NULL,
    "tierId" TEXT NOT NULL,
    "zoneName" TEXT NOT NULL,
    "zoneKey" TEXT NOT NULL,
    "winChanceBp" INTEGER NOT NULL,
    "cap" INTEGER NOT NULL,
    "winners" INTEGER NOT NULL DEFAULT 0,
    "version" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "spin_rules_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "spin_prizes" (
    "id" TEXT NOT NULL,
    "clientId" TEXT NOT NULL,
    "campaignId" TEXT NOT NULL,
    "tierId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "description" TEXT,
    "imageKey" TEXT,
    "valuePaise" BIGINT NOT NULL,
    "stock" INTEGER NOT NULL,
    "reserved" INTEGER NOT NULL DEFAULT 0,
    "lostUnits" INTEGER NOT NULL DEFAULT 0,
    "sortOrder" INTEGER NOT NULL DEFAULT 0,
    "retiredAt" TIMESTAMP(3),
    "retiredById" TEXT,
    "version" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "spin_prizes_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "spin_entries" (
    "id" TEXT NOT NULL,
    "clientId" TEXT NOT NULL,
    "campaignId" TEXT NOT NULL,
    "outletKey" TEXT NOT NULL,
    "outletCode" TEXT,
    "name" TEXT NOT NULL,
    "mobile" TEXT NOT NULL,
    "tierId" TEXT NOT NULL,
    "zoneName" TEXT NOT NULL,
    "zoneKey" TEXT NOT NULL,
    "state" TEXT,
    "email" TEXT,
    "casesPurchased" DECIMAL(12,2),
    "spinsTotal" INTEGER NOT NULL,
    "spinsUsed" INTEGER NOT NULL DEFAULT 0,
    "winChanceBp" INTEGER,
    "outletId" TEXT,
    "partnerId" TEXT,
    "employeeCode" TEXT,
    "salesUserId" TEXT,
    "staffMobileAcceptedAt" TIMESTAMP(3),
    "staffMobileAcceptedBy" TEXT,
    "lastUploadId" TEXT,
    "createdById" TEXT NOT NULL,
    "version" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "spin_entries_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "spin_plays" (
    "id" TEXT NOT NULL,
    "clientId" TEXT NOT NULL,
    "campaignId" TEXT NOT NULL,
    "entryId" TEXT NOT NULL,
    "seq" INTEGER NOT NULL,
    "requestKey" TEXT NOT NULL,
    "result" "SpinPlayResult" NOT NULL,
    "forcedLoss" BOOLEAN NOT NULL DEFAULT false,
    "lossReason" "SpinLossReason",
    "chanceBp" INTEGER NOT NULL,
    "door" "SpinDoor" NOT NULL,
    "sessionId" TEXT,
    "actorUserId" TEXT,
    "playedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "spin_plays_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "spin_wins" (
    "id" TEXT NOT NULL,
    "clientId" TEXT NOT NULL,
    "campaignId" TEXT NOT NULL,
    "entryId" TEXT NOT NULL,
    "playId" TEXT NOT NULL,
    "wonAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "tierId" TEXT NOT NULL,
    "tierName" TEXT NOT NULL,
    "ruleId" TEXT NOT NULL,
    "zoneKey" TEXT NOT NULL,
    "zoneName" TEXT NOT NULL,
    "prizeId" TEXT,
    "prizeName" TEXT,
    "prizeImageKey" TEXT,
    "prizeValuePaise" BIGINT,
    "chosenAt" TIMESTAMP(3),
    "claimStatus" "SpinClaimStatus" NOT NULL DEFAULT 'WON',
    "fulfilmentStatus" "SpinFulfilmentStatus" NOT NULL DEFAULT 'NOT_SENT',
    "claimantName" TEXT,
    "address" TEXT,
    "city" TEXT,
    "state" TEXT,
    "pincode" TEXT,
    "panNumber" TEXT,
    "panImageKey" TEXT,
    "otherImages" JSONB NOT NULL DEFAULT '[]',
    "panSource" "SpinDetailsSource",
    "kycSubmissionId" TEXT,
    "detailsSource" "SpinDetailsSource",
    "detailsEnteredById" TEXT,
    "detailsUpdatedAt" TIMESTAMP(3),
    "consentAt" TIMESTAMP(3),
    "consentText" TEXT,
    "submittedAt" TIMESTAMP(3),
    "checkedAt" TIMESTAMP(3),
    "checkedById" TEXT,
    "sentBackAt" TIMESTAMP(3),
    "sentBackById" TEXT,
    "sentBackReason" TEXT,
    "forfeitedAt" TIMESTAMP(3),
    "cancelledAt" TIMESTAMP(3),
    "cancelledById" TEXT,
    "cancelReason" TEXT,
    "piiPurgedAt" TIMESTAMP(3),
    "version" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "spin_wins_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "spin_dispatches" (
    "id" TEXT NOT NULL,
    "clientId" TEXT NOT NULL,
    "campaignId" TEXT NOT NULL,
    "winId" TEXT NOT NULL,
    "attemptNo" INTEGER NOT NULL,
    "prizeId" TEXT NOT NULL,
    "isReplacement" BOOLEAN NOT NULL DEFAULT false,
    "courier" TEXT,
    "trackingNumber" TEXT,
    "dispatchedAt" TIMESTAMP(3) NOT NULL,
    "dispatchedById" TEXT NOT NULL,
    "recipientName" TEXT NOT NULL,
    "recipientMobile" TEXT NOT NULL,
    "recipientAddress" TEXT NOT NULL,
    "recipientCity" TEXT,
    "recipientState" TEXT,
    "recipientPincode" TEXT,
    "proofKeys" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "outcome" "SpinDispatchOutcome",
    "outcomeAt" TIMESTAMP(3),
    "outcomeById" TEXT,
    "outcomeNote" TEXT,
    "failedParcel" "SpinFailedParcel",
    "failedParcelAt" TIMESTAMP(3),
    "failedParcelById" TEXT,
    "uploadId" TEXT,
    "requestKey" TEXT,
    "piiPurgedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "spin_dispatches_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "spin_list_uploads" (
    "id" TEXT NOT NULL,
    "clientId" TEXT NOT NULL,
    "campaignId" TEXT NOT NULL,
    "kind" "SpinUploadKind" NOT NULL DEFAULT 'LIST',
    "source" "SpinUploadSource" NOT NULL DEFAULT 'EXCEL',
    "fileName" TEXT,
    "fileSha256" TEXT,
    "fileKey" TEXT,
    "pickerFilter" JSONB,
    "previewId" TEXT,
    "status" "SpinUploadStatus" NOT NULL DEFAULT 'PREVIEWED',
    "rowsInFile" INTEGER NOT NULL DEFAULT 0,
    "createdCount" INTEGER NOT NULL DEFAULT 0,
    "updatedCount" INTEGER NOT NULL DEFAULT 0,
    "rejectedCount" INTEGER NOT NULL DEFAULT 0,
    "heldCount" INTEGER NOT NULL DEFAULT 0,
    "rows" JSONB NOT NULL DEFAULT '[]',
    "rejectedRows" JSONB NOT NULL DEFAULT '[]',
    "heldRows" JSONB NOT NULL DEFAULT '[]',
    "warnings" JSONB NOT NULL DEFAULT '[]',
    "acceptedWarnings" JSONB NOT NULL DEFAULT '[]',
    "uploadedById" TEXT NOT NULL,
    "confirmedAt" TIMESTAMP(3),
    "confirmedById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "spin_list_uploads_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "spin_sessions" (
    "id" TEXT NOT NULL,
    "clientId" TEXT NOT NULL,
    "campaignId" TEXT NOT NULL,
    "tokenHash" TEXT NOT NULL,
    "mobile" TEXT NOT NULL,
    "otpCodeId" TEXT NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "revokedAt" TIMESTAMP(3),
    "revokedReason" TEXT,
    "lastSeenAt" TIMESTAMP(3),
    "ipHash" TEXT,
    "userAgent" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "spin_sessions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "spin_rate_limits" (
    "id" TEXT NOT NULL,
    "clientId" TEXT NOT NULL,
    "campaignId" TEXT NOT NULL,
    "scope" TEXT NOT NULL,
    "subject" TEXT NOT NULL,
    "windowStart" TIMESTAMP(3) NOT NULL,
    "count" INTEGER NOT NULL DEFAULT 0,
    "blockedUntil" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "spin_rate_limits_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "spin_messages" (
    "id" TEXT NOT NULL,
    "clientId" TEXT NOT NULL,
    "campaignId" TEXT NOT NULL,
    "entryId" TEXT,
    "winId" TEXT,
    "kind" "SpinMessageKind" NOT NULL,
    "channel" "SpinMessageChannel" NOT NULL,
    "phoneMasked" TEXT NOT NULL,
    "phoneHash" TEXT NOT NULL,
    "templateRef" TEXT,
    "bodyVarsRef" JSONB NOT NULL DEFAULT '{}',
    "status" "SpinMessageStatus" NOT NULL DEFAULT 'QUEUED',
    "dedupeKey" TEXT,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "attemptedAt" TIMESTAMP(3),
    "sentAt" TIMESTAMP(3),
    "providerRequestId" TEXT,
    "receiptId" TEXT,
    "error" TEXT,
    "triggeredByUserId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "spin_messages_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "spin_changes" (
    "id" TEXT NOT NULL,
    "clientId" TEXT NOT NULL,
    "campaignId" TEXT NOT NULL,
    "action" TEXT NOT NULL,
    "entityType" TEXT NOT NULL,
    "entityId" TEXT NOT NULL,
    "winId" TEXT,
    "reason" TEXT,
    "before" JSONB,
    "after" JSONB,
    "replacedFileKeys" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "filesDeleteAfter" TIMESTAMP(3),
    "filesDeletedAt" TIMESTAMP(3),
    "piiPurgedAt" TIMESTAMP(3),
    "actorUserId" TEXT,
    "actorRole" TEXT,
    "requestKey" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "spin_changes_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "spin_campaigns_clientId_endAt_idx" ON "spin_campaigns"("clientId", "endAt");

-- CreateIndex
CREATE UNIQUE INDEX "spin_campaigns_clientId_code_key" ON "spin_campaigns"("clientId", "code");

-- CreateIndex
CREATE UNIQUE INDEX "spin_campaigns_id_clientId_key" ON "spin_campaigns"("id", "clientId");

-- CreateIndex
CREATE INDEX "spin_tiers_clientId_idx" ON "spin_tiers"("clientId");

-- CreateIndex
CREATE UNIQUE INDEX "spin_tiers_campaignId_nameKey_key" ON "spin_tiers"("campaignId", "nameKey");

-- CreateIndex
CREATE UNIQUE INDEX "spin_tiers_id_campaignId_key" ON "spin_tiers"("id", "campaignId");

-- CreateIndex
CREATE INDEX "spin_rules_campaignId_idx" ON "spin_rules"("campaignId");

-- CreateIndex
CREATE INDEX "spin_rules_clientId_idx" ON "spin_rules"("clientId");

-- CreateIndex
CREATE UNIQUE INDEX "spin_rules_tierId_zoneKey_key" ON "spin_rules"("tierId", "zoneKey");

-- CreateIndex
CREATE UNIQUE INDEX "spin_rules_id_tierId_key" ON "spin_rules"("id", "tierId");

-- CreateIndex
CREATE INDEX "spin_prizes_tierId_idx" ON "spin_prizes"("tierId");

-- CreateIndex
CREATE INDEX "spin_prizes_campaignId_idx" ON "spin_prizes"("campaignId");

-- CreateIndex
CREATE INDEX "spin_prizes_clientId_idx" ON "spin_prizes"("clientId");

-- CreateIndex
CREATE UNIQUE INDEX "spin_prizes_id_tierId_key" ON "spin_prizes"("id", "tierId");

-- CreateIndex
CREATE UNIQUE INDEX "spin_prizes_id_campaignId_key" ON "spin_prizes"("id", "campaignId");

-- CreateIndex
CREATE INDEX "spin_entries_campaignId_mobile_idx" ON "spin_entries"("campaignId", "mobile");

-- CreateIndex
CREATE INDEX "spin_entries_campaignId_tierId_zoneKey_idx" ON "spin_entries"("campaignId", "tierId", "zoneKey");

-- CreateIndex
CREATE INDEX "spin_entries_tierId_idx" ON "spin_entries"("tierId");

-- CreateIndex
CREATE INDEX "spin_entries_clientId_idx" ON "spin_entries"("clientId");

-- CreateIndex
CREATE INDEX "spin_entries_outletId_idx" ON "spin_entries"("outletId");

-- CreateIndex
CREATE INDEX "spin_entries_partnerId_idx" ON "spin_entries"("partnerId");

-- CreateIndex
CREATE INDEX "spin_entries_salesUserId_idx" ON "spin_entries"("salesUserId");

-- CreateIndex
CREATE INDEX "spin_entries_lastUploadId_idx" ON "spin_entries"("lastUploadId");

-- CreateIndex
CREATE UNIQUE INDEX "spin_entries_campaignId_outletKey_key" ON "spin_entries"("campaignId", "outletKey");

-- CreateIndex
CREATE UNIQUE INDEX "spin_entries_campaignId_outletId_key" ON "spin_entries"("campaignId", "outletId");

-- CreateIndex
CREATE UNIQUE INDEX "spin_entries_id_campaignId_key" ON "spin_entries"("id", "campaignId");

-- CreateIndex
CREATE INDEX "spin_plays_campaignId_playedAt_idx" ON "spin_plays"("campaignId", "playedAt");

-- CreateIndex
CREATE INDEX "spin_plays_clientId_idx" ON "spin_plays"("clientId");

-- CreateIndex
CREATE UNIQUE INDEX "spin_plays_entryId_requestKey_key" ON "spin_plays"("entryId", "requestKey");

-- CreateIndex
CREATE UNIQUE INDEX "spin_plays_entryId_seq_key" ON "spin_plays"("entryId", "seq");

-- CreateIndex
CREATE UNIQUE INDEX "spin_plays_id_entryId_key" ON "spin_plays"("id", "entryId");

-- CreateIndex
CREATE UNIQUE INDEX "spin_wins_entryId_key" ON "spin_wins"("entryId");

-- CreateIndex
CREATE UNIQUE INDEX "spin_wins_playId_key" ON "spin_wins"("playId");

-- CreateIndex
CREATE INDEX "spin_wins_campaignId_claimStatus_idx" ON "spin_wins"("campaignId", "claimStatus");

-- CreateIndex
CREATE INDEX "spin_wins_campaignId_fulfilmentStatus_idx" ON "spin_wins"("campaignId", "fulfilmentStatus");

-- CreateIndex
CREATE INDEX "spin_wins_tierId_claimStatus_idx" ON "spin_wins"("tierId", "claimStatus");

-- CreateIndex
CREATE INDEX "spin_wins_campaignId_wonAt_idx" ON "spin_wins"("campaignId", "wonAt");

-- CreateIndex
CREATE INDEX "spin_wins_ruleId_idx" ON "spin_wins"("ruleId");

-- CreateIndex
CREATE INDEX "spin_wins_prizeId_idx" ON "spin_wins"("prizeId");

-- CreateIndex
CREATE INDEX "spin_wins_clientId_idx" ON "spin_wins"("clientId");

-- CreateIndex
CREATE UNIQUE INDEX "spin_wins_entryId_campaignId_key" ON "spin_wins"("entryId", "campaignId");

-- CreateIndex
CREATE UNIQUE INDEX "spin_wins_playId_entryId_key" ON "spin_wins"("playId", "entryId");

-- CreateIndex
CREATE UNIQUE INDEX "spin_wins_id_campaignId_key" ON "spin_wins"("id", "campaignId");

-- CreateIndex
CREATE INDEX "spin_dispatches_campaignId_outcome_idx" ON "spin_dispatches"("campaignId", "outcome");

-- CreateIndex
CREATE INDEX "spin_dispatches_campaignId_dispatchedAt_idx" ON "spin_dispatches"("campaignId", "dispatchedAt");

-- CreateIndex
CREATE INDEX "spin_dispatches_campaignId_trackingNumber_idx" ON "spin_dispatches"("campaignId", "trackingNumber");

-- CreateIndex
CREATE INDEX "spin_dispatches_prizeId_idx" ON "spin_dispatches"("prizeId");

-- CreateIndex
CREATE INDEX "spin_dispatches_uploadId_idx" ON "spin_dispatches"("uploadId");

-- CreateIndex
CREATE INDEX "spin_dispatches_clientId_idx" ON "spin_dispatches"("clientId");

-- CreateIndex
CREATE UNIQUE INDEX "spin_dispatches_winId_attemptNo_key" ON "spin_dispatches"("winId", "attemptNo");

-- CreateIndex
CREATE UNIQUE INDEX "spin_dispatches_winId_requestKey_key" ON "spin_dispatches"("winId", "requestKey");

-- CreateIndex
CREATE UNIQUE INDEX "spin_list_uploads_previewId_key" ON "spin_list_uploads"("previewId");

-- CreateIndex
CREATE INDEX "spin_list_uploads_campaignId_createdAt_idx" ON "spin_list_uploads"("campaignId", "createdAt");

-- CreateIndex
CREATE INDEX "spin_list_uploads_clientId_idx" ON "spin_list_uploads"("clientId");

-- CreateIndex
CREATE UNIQUE INDEX "spin_list_uploads_id_campaignId_key" ON "spin_list_uploads"("id", "campaignId");

-- CreateIndex
CREATE UNIQUE INDEX "spin_sessions_tokenHash_key" ON "spin_sessions"("tokenHash");

-- CreateIndex
CREATE UNIQUE INDEX "spin_sessions_otpCodeId_key" ON "spin_sessions"("otpCodeId");

-- CreateIndex
CREATE INDEX "spin_sessions_campaignId_mobile_idx" ON "spin_sessions"("campaignId", "mobile");

-- CreateIndex
CREATE INDEX "spin_sessions_expiresAt_idx" ON "spin_sessions"("expiresAt");

-- CreateIndex
CREATE INDEX "spin_sessions_clientId_idx" ON "spin_sessions"("clientId");

-- CreateIndex
CREATE INDEX "spin_rate_limits_windowStart_idx" ON "spin_rate_limits"("windowStart");

-- CreateIndex
CREATE INDEX "spin_rate_limits_clientId_idx" ON "spin_rate_limits"("clientId");

-- CreateIndex
CREATE UNIQUE INDEX "spin_rate_limits_campaignId_scope_subject_windowStart_key" ON "spin_rate_limits"("campaignId", "scope", "subject", "windowStart");

-- CreateIndex
CREATE INDEX "spin_messages_campaignId_status_createdAt_idx" ON "spin_messages"("campaignId", "status", "createdAt");

-- CreateIndex
CREATE INDEX "spin_messages_entryId_idx" ON "spin_messages"("entryId");

-- CreateIndex
CREATE INDEX "spin_messages_winId_idx" ON "spin_messages"("winId");

-- CreateIndex
CREATE INDEX "spin_messages_providerRequestId_idx" ON "spin_messages"("providerRequestId");

-- CreateIndex
CREATE INDEX "spin_messages_clientId_idx" ON "spin_messages"("clientId");

-- CreateIndex
CREATE UNIQUE INDEX "spin_messages_campaignId_dedupeKey_key" ON "spin_messages"("campaignId", "dedupeKey");

-- CreateIndex
CREATE INDEX "spin_changes_entityType_entityId_createdAt_idx" ON "spin_changes"("entityType", "entityId", "createdAt");

-- CreateIndex
CREATE INDEX "spin_changes_campaignId_createdAt_idx" ON "spin_changes"("campaignId", "createdAt");

-- CreateIndex
CREATE INDEX "spin_changes_winId_createdAt_idx" ON "spin_changes"("winId", "createdAt");

-- CreateIndex
CREATE INDEX "spin_changes_filesDeleteAfter_idx" ON "spin_changes"("filesDeleteAfter");

-- CreateIndex
CREATE INDEX "spin_changes_clientId_idx" ON "spin_changes"("clientId");

-- CreateIndex
CREATE UNIQUE INDEX "spin_changes_campaignId_requestKey_key" ON "spin_changes"("campaignId", "requestKey");

-- AddForeignKey
ALTER TABLE "spin_tiers" ADD CONSTRAINT "spin_tiers_campaignId_clientId_fkey" FOREIGN KEY ("campaignId", "clientId") REFERENCES "spin_campaigns"("id", "clientId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "spin_rules" ADD CONSTRAINT "spin_rules_campaignId_clientId_fkey" FOREIGN KEY ("campaignId", "clientId") REFERENCES "spin_campaigns"("id", "clientId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "spin_rules" ADD CONSTRAINT "spin_rules_tierId_campaignId_fkey" FOREIGN KEY ("tierId", "campaignId") REFERENCES "spin_tiers"("id", "campaignId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "spin_prizes" ADD CONSTRAINT "spin_prizes_campaignId_clientId_fkey" FOREIGN KEY ("campaignId", "clientId") REFERENCES "spin_campaigns"("id", "clientId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "spin_prizes" ADD CONSTRAINT "spin_prizes_tierId_campaignId_fkey" FOREIGN KEY ("tierId", "campaignId") REFERENCES "spin_tiers"("id", "campaignId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "spin_entries" ADD CONSTRAINT "spin_entries_campaignId_clientId_fkey" FOREIGN KEY ("campaignId", "clientId") REFERENCES "spin_campaigns"("id", "clientId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "spin_entries" ADD CONSTRAINT "spin_entries_tierId_campaignId_fkey" FOREIGN KEY ("tierId", "campaignId") REFERENCES "spin_tiers"("id", "campaignId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "spin_entries" ADD CONSTRAINT "spin_entries_outletId_fkey" FOREIGN KEY ("outletId") REFERENCES "outlets"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "spin_entries" ADD CONSTRAINT "spin_entries_partnerId_fkey" FOREIGN KEY ("partnerId") REFERENCES "channel_partners"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "spin_entries" ADD CONSTRAINT "spin_entries_salesUserId_fkey" FOREIGN KEY ("salesUserId") REFERENCES "sales_users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "spin_entries" ADD CONSTRAINT "spin_entries_lastUploadId_campaignId_fkey" FOREIGN KEY ("lastUploadId", "campaignId") REFERENCES "spin_list_uploads"("id", "campaignId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "spin_plays" ADD CONSTRAINT "spin_plays_campaignId_clientId_fkey" FOREIGN KEY ("campaignId", "clientId") REFERENCES "spin_campaigns"("id", "clientId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "spin_plays" ADD CONSTRAINT "spin_plays_entryId_campaignId_fkey" FOREIGN KEY ("entryId", "campaignId") REFERENCES "spin_entries"("id", "campaignId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "spin_wins" ADD CONSTRAINT "spin_wins_campaignId_clientId_fkey" FOREIGN KEY ("campaignId", "clientId") REFERENCES "spin_campaigns"("id", "clientId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "spin_wins" ADD CONSTRAINT "spin_wins_entryId_campaignId_fkey" FOREIGN KEY ("entryId", "campaignId") REFERENCES "spin_entries"("id", "campaignId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "spin_wins" ADD CONSTRAINT "spin_wins_playId_entryId_fkey" FOREIGN KEY ("playId", "entryId") REFERENCES "spin_plays"("id", "entryId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "spin_wins" ADD CONSTRAINT "spin_wins_tierId_campaignId_fkey" FOREIGN KEY ("tierId", "campaignId") REFERENCES "spin_tiers"("id", "campaignId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "spin_wins" ADD CONSTRAINT "spin_wins_ruleId_tierId_fkey" FOREIGN KEY ("ruleId", "tierId") REFERENCES "spin_rules"("id", "tierId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "spin_wins" ADD CONSTRAINT "spin_wins_prizeId_tierId_fkey" FOREIGN KEY ("prizeId", "tierId") REFERENCES "spin_prizes"("id", "tierId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "spin_dispatches" ADD CONSTRAINT "spin_dispatches_campaignId_clientId_fkey" FOREIGN KEY ("campaignId", "clientId") REFERENCES "spin_campaigns"("id", "clientId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "spin_dispatches" ADD CONSTRAINT "spin_dispatches_winId_campaignId_fkey" FOREIGN KEY ("winId", "campaignId") REFERENCES "spin_wins"("id", "campaignId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "spin_dispatches" ADD CONSTRAINT "spin_dispatches_prizeId_campaignId_fkey" FOREIGN KEY ("prizeId", "campaignId") REFERENCES "spin_prizes"("id", "campaignId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "spin_dispatches" ADD CONSTRAINT "spin_dispatches_uploadId_campaignId_fkey" FOREIGN KEY ("uploadId", "campaignId") REFERENCES "spin_list_uploads"("id", "campaignId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "spin_list_uploads" ADD CONSTRAINT "spin_list_uploads_campaignId_clientId_fkey" FOREIGN KEY ("campaignId", "clientId") REFERENCES "spin_campaigns"("id", "clientId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "spin_sessions" ADD CONSTRAINT "spin_sessions_campaignId_clientId_fkey" FOREIGN KEY ("campaignId", "clientId") REFERENCES "spin_campaigns"("id", "clientId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "spin_rate_limits" ADD CONSTRAINT "spin_rate_limits_campaignId_clientId_fkey" FOREIGN KEY ("campaignId", "clientId") REFERENCES "spin_campaigns"("id", "clientId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "spin_messages" ADD CONSTRAINT "spin_messages_campaignId_clientId_fkey" FOREIGN KEY ("campaignId", "clientId") REFERENCES "spin_campaigns"("id", "clientId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "spin_messages" ADD CONSTRAINT "spin_messages_entryId_campaignId_fkey" FOREIGN KEY ("entryId", "campaignId") REFERENCES "spin_entries"("id", "campaignId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "spin_messages" ADD CONSTRAINT "spin_messages_winId_campaignId_fkey" FOREIGN KEY ("winId", "campaignId") REFERENCES "spin_wins"("id", "campaignId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "spin_changes" ADD CONSTRAINT "spin_changes_campaignId_clientId_fkey" FOREIGN KEY ("campaignId", "clientId") REFERENCES "spin_campaigns"("id", "clientId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "spin_changes" ADD CONSTRAINT "spin_changes_winId_campaignId_fkey" FOREIGN KEY ("winId", "campaignId") REFERENCES "spin_wins"("id", "campaignId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- ── Migration-only constraints (Prisma cannot model these) ─────────────────────────────────────
-- A CHECK passes when it evaluates to NULL, so every nullable column below is tested with IS NULL / COALESCE.
-- Campaign.
ALTER TABLE "spin_campaigns" ADD CONSTRAINT "spin_campaigns_code_format" CHECK ("code" ~ '^[a-z0-9][a-z0-9-]{1,39}$');
ALTER TABLE "spin_campaigns" ADD CONSTRAINT "spin_campaigns_dates_order" CHECK ("startAt" IS NULL OR "endAt" IS NULL OR "endAt" > "startAt");
ALTER TABLE "spin_campaigns" ADD CONSTRAINT "spin_campaigns_live_has_dates" CHECK ("status" NOT IN ('LIVE', 'PAUSED') OR ("startAt" IS NOT NULL AND "endAt" IS NOT NULL));
ALTER TABLE "spin_campaigns" ADD CONSTRAINT "spin_campaigns_closed_consistent" CHECK (("status" = 'CLOSED') = ("closedAt" IS NOT NULL));
ALTER TABLE "spin_campaigns" ADD CONSTRAINT "spin_campaigns_tax_recorded" CHECK (("taxTreatment" IS NOT NULL) = ("taxRecordedAt" IS NOT NULL));
-- Rules and gifts.
ALTER TABLE "spin_rules" ADD CONSTRAINT "spin_rules_chance_range" CHECK ("winChanceBp" BETWEEN 0 AND 10000);
ALTER TABLE "spin_rules" ADD CONSTRAINT "spin_rules_winners_range" CHECK ("winners" BETWEEN 0 AND "cap");
ALTER TABLE "spin_prizes" ADD CONSTRAINT "spin_prizes_value_positive" CHECK ("valuePaise" > 0);
ALTER TABLE "spin_prizes" ADD CONSTRAINT "spin_prizes_stock_range" CHECK ("lostUnits" >= 0 AND "lostUnits" <= "reserved" AND "reserved" <= "stock");
-- List entries.
ALTER TABLE "spin_entries" ADD CONSTRAINT "spin_entries_spins_range" CHECK ("spinsUsed" BETWEEN 0 AND "spinsTotal");
ALTER TABLE "spin_entries" ADD CONSTRAINT "spin_entries_chance_range" CHECK ("winChanceBp" IS NULL OR "winChanceBp" BETWEEN 0 AND 10000);
ALTER TABLE "spin_entries" ADD CONSTRAINT "spin_entries_mobile_format" CHECK ("mobile" ~ '^[6-9][0-9]{9}$');
ALTER TABLE "spin_entries" ADD CONSTRAINT "spin_entries_cases_nonneg" CHECK ("casesPurchased" IS NULL OR "casesPurchased" >= 0);
ALTER TABLE "spin_entries" ADD CONSTRAINT "spin_entries_outlet_key_format" CHECK (("outletCode" IS NOT NULL AND "outletKey" LIKE 'ID:_%') OR ("outletCode" IS NULL AND "outletKey" = 'M:' || "mobile"));
ALTER TABLE "spin_entries" ADD CONSTRAINT "spin_entries_link_needs_id_key" CHECK ("outletId" IS NULL OR "outletKey" LIKE 'ID:%');
-- Plays.
ALTER TABLE "spin_plays" ADD CONSTRAINT "spin_plays_seq_positive" CHECK ("seq" >= 1);
ALTER TABLE "spin_plays" ADD CONSTRAINT "spin_plays_loss_reason" CHECK (("result" = 'WIN') = ("lossReason" IS NULL) AND "forcedLoss" = COALESCE("lossReason" = 'ALREADY_WON', false));
-- Wins. The gift is chosen exactly when the claim is past WON and was not forfeited.
ALTER TABLE "spin_wins" ADD CONSTRAINT "spin_wins_gift_when_chosen" CHECK (("claimStatus" IN ('WON', 'FORFEITED') AND "prizeId" IS NULL) OR ("claimStatus" NOT IN ('WON', 'FORFEITED') AND "prizeId" IS NOT NULL AND "prizeName" IS NOT NULL AND "prizeValuePaise" IS NOT NULL AND "chosenAt" IS NOT NULL));
ALTER TABLE "spin_wins" ADD CONSTRAINT "spin_wins_details_when_submitted" CHECK ("claimStatus" NOT IN ('SUBMITTED', 'CHECKED') OR "piiPurgedAt" IS NOT NULL OR (COALESCE(btrim("claimantName"), '') <> '' AND COALESCE(btrim("address"), '') <> '' AND "panNumber" IS NOT NULL AND COALESCE("panImageKey", '') <> ''));
ALTER TABLE "spin_wins" ADD CONSTRAINT "spin_wins_pan_format" CHECK ("panNumber" IS NULL OR "panNumber" ~ '^[A-Z]{5}[0-9]{4}[A-Z]$');
ALTER TABLE "spin_wins" ADD CONSTRAINT "spin_wins_fulfilment_needs_claim" CHECK ("fulfilmentStatus" = 'NOT_SENT' OR "claimStatus" IN ('SUBMITTED', 'CHECKED') OR ("fulfilmentStatus" = 'FAILED' AND "claimStatus" = 'CANCELLED'));
ALTER TABLE "spin_wins" ADD CONSTRAINT "spin_wins_cancel_has_reason" CHECK ("claimStatus" <> 'CANCELLED' OR ("cancelledAt" IS NOT NULL AND COALESCE(btrim("cancelReason"), '') <> ''));
-- Dispatches.
ALTER TABLE "spin_dispatches" ADD CONSTRAINT "spin_dispatches_attempt_positive" CHECK ("attemptNo" >= 1);
ALTER TABLE "spin_dispatches" ADD CONSTRAINT "spin_dispatches_outcome_complete" CHECK (("outcome" IS NOT NULL) = ("outcomeAt" IS NOT NULL));
ALTER TABLE "spin_dispatches" ADD CONSTRAINT "spin_dispatches_parcel_only_failed" CHECK ("failedParcel" IS NULL OR COALESCE("outcome" = 'FAILED', false));
-- Sessions, limits, history.
ALTER TABLE "spin_sessions" ADD CONSTRAINT "spin_sessions_token_is_hash" CHECK ("tokenHash" ~ '^[0-9a-f]{64}$');
ALTER TABLE "spin_rate_limits" ADD CONSTRAINT "spin_rate_limits_count_nonneg" CHECK ("count" >= 0);
ALTER TABLE "spin_changes" ADD CONSTRAINT "spin_changes_reason_required" CHECK ("action" NOT IN ('CLAIM_EDIT', 'CLAIM_CANCEL', 'CLAIM_SEND_BACK') OR COALESCE(btrim("reason"), '') <> '');
-- §14.7: at most one open delivery attempt per win.
CREATE UNIQUE INDEX "spin_dispatches_one_open" ON "spin_dispatches" ("winId") WHERE "outcome" IS NULL;
-- An outlet can win only once, whatever happens to the win row.
CREATE UNIQUE INDEX "spin_plays_one_win_per_entry" ON "spin_plays" ("entryId") WHERE "result" = 'WIN';

RESET lock_timeout;
