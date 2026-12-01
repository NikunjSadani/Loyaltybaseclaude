-- SCRATCH CARDS — core tables (TENANT-SCOPED; design SCRATCH-CARD-MODULE-DESIGN.md §2, work package F1).
-- Additive only: 15 new enums + 18 new scratch_* tables, their indexes / FKs, plus the constraints Prisma cannot
-- model (CHECKs + one partial unique index) appended at the end. No existing table, column or row is touched.
-- Body generated with `prisma migrate diff --from-config-datasource --to-schema prisma/schema.prisma --script`
-- against a DB at 20261129100000, with the unrelated pre-existing drift lines and the two shared changes removed
-- (the OtpPurpose value and the off-portal nullable column ship in their own migrations right after this one).
-- The migration-only constraints are guarded by api/src/scratch/scratch.schema-guard.spec.ts — never drop them
-- if `migrate diff` proposes it.
SET lock_timeout = '5s';

-- CreateEnum
CREATE TYPE "ScratchCardStatus" AS ENUM ('IN_POOL', 'HELD', 'ISSUED');

-- CreateEnum
CREATE TYPE "ScratchApprovalStatus" AS ENUM ('PENDING', 'APPROVED', 'REJECTED');

-- CreateEnum
CREATE TYPE "ScratchPayoutStatus" AS ENUM ('NONE', 'EXPORTED', 'PAID', 'FAILED');

-- CreateEnum
CREATE TYPE "ScratchOutletProgress" AS ENUM ('LINK_SENT', 'OPENED', 'UPI_CAPTURED', 'SCRATCHING', 'SCRATCHED');

-- CreateEnum
CREATE TYPE "ScratchMoveKind" AS ENUM ('ALLOCATE', 'RETRIEVE');

-- CreateEnum
CREATE TYPE "ScratchMessageKind" AS ENUM ('LINK', 'LINK_RESEND', 'AMOUNT_REVEALED', 'APPROVED', 'CREDITED', 'OTP', 'TEST');

-- CreateEnum
CREATE TYPE "ScratchMessageChannel" AS ENUM ('WHATSAPP', 'SMS');

-- CreateEnum
CREATE TYPE "ScratchMessageStatus" AS ENUM ('QUEUED', 'SENT', 'FAILED', 'NOT_CONFIGURED', 'INVALID_RECIPIENT');

-- CreateEnum
CREATE TYPE "ScratchOutletNameSource" AS ENUM ('UPLOAD', 'REP', 'NONE');

-- CreateEnum
CREATE TYPE "ScratchUpiCaptureMethod" AS ENUM ('QR', 'MANUAL', 'GIFSY_CORRECTION');

-- CreateEnum
CREATE TYPE "ScratchStockSource" AS ENUM ('FORM', 'EXCEL');

-- CreateEnum
CREATE TYPE "ScratchOutletUploadStatus" AS ENUM ('PREVIEWED', 'CONFIRMED', 'DISCARDED');

-- CreateEnum
CREATE TYPE "ScratchPayoutExportStatus" AS ENUM ('OPEN', 'RECONCILED');

-- CreateEnum
CREATE TYPE "ScratchPayoutOutcome" AS ENUM ('PAID', 'FAILED');

-- CreateEnum
CREATE TYPE "ScratchTdsEventKind" AS ENUM ('RECORDED', 'VOIDED', 'ALREADY_VOIDED', 'VOIDED_OUTSIDE');

-- CreateTable
CREATE TABLE "scratch_campaigns" (
    "id" TEXT NOT NULL,
    "clientId" TEXT NOT NULL,
    "code" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "startsAt" TIMESTAMP(3) NOT NULL,
    "endsAt" TIMESTAMP(3) NOT NULL,
    "redemptionOn" BOOLEAN NOT NULL DEFAULT false,
    "outletIdPattern" TEXT,
    "outletIdMinLen" INTEGER,
    "outletIdMaxLen" INTEGER,
    "cardPrefix" TEXT NOT NULL,
    "settings" JSONB NOT NULL DEFAULT '{}',
    "createdById" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "scratch_campaigns_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "scratch_clubs" (
    "id" TEXT NOT NULL,
    "clientId" TEXT NOT NULL,
    "campaignId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "sortOrder" INTEGER NOT NULL,
    "minCases" DECIMAL(10,2) NOT NULL,
    "capPerOutlet" INTEGER NOT NULL,
    "hasCards" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "scratch_clubs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "scratch_bands" (
    "id" TEXT NOT NULL,
    "clientId" TEXT NOT NULL,
    "clubId" TEXT NOT NULL,
    "minCases" DECIMAL(10,2) NOT NULL,
    "cards" INTEGER NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "scratch_bands_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "scratch_denominations" (
    "id" TEXT NOT NULL,
    "clientId" TEXT NOT NULL,
    "campaignId" TEXT NOT NULL,
    "clubId" TEXT NOT NULL,
    "amountPaise" BIGINT NOT NULL,
    "totalCount" INTEGER NOT NULL,
    "drawnCount" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "scratch_denominations_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "scratch_zone_draws" (
    "id" TEXT NOT NULL,
    "clientId" TEXT NOT NULL,
    "campaignId" TEXT NOT NULL,
    "clubId" TEXT NOT NULL,
    "zoneKey" TEXT NOT NULL,
    "amountPaise" BIGINT NOT NULL,
    "count" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "scratch_zone_draws_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "scratch_stock_batches" (
    "id" TEXT NOT NULL,
    "clientId" TEXT NOT NULL,
    "campaignId" TEXT NOT NULL,
    "source" "ScratchStockSource" NOT NULL,
    "fileName" TEXT,
    "fileSha256" TEXT,
    "lines" JSONB NOT NULL,
    "cardCount" INTEGER NOT NULL,
    "totalPaise" BIGINT NOT NULL,
    "createdById" TEXT NOT NULL,
    "cancelledAt" TIMESTAMP(3),
    "cancelledById" TEXT,
    "cancelReason" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "scratch_stock_batches_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "scratch_cards" (
    "id" TEXT NOT NULL,
    "clientId" TEXT NOT NULL,
    "campaignId" TEXT NOT NULL,
    "clubId" TEXT NOT NULL,
    "stockBatchId" TEXT NOT NULL,
    "cardNumber" TEXT NOT NULL,
    "status" "ScratchCardStatus" NOT NULL DEFAULT 'IN_POOL',
    "holderSalesUserId" TEXT,
    "allocPath" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "allocFromPool" BOOLEAN NOT NULL DEFAULT false,
    "redemptionId" TEXT,
    "slot" INTEGER,
    "amountPaise" BIGINT,
    "zoneKey" TEXT,
    "drawnAt" TIMESTAMP(3),
    "revealedAt" TIMESTAMP(3),
    "approvalStatus" "ScratchApprovalStatus",
    "approvedById" TEXT,
    "approvedAt" TIMESTAMP(3),
    "approvalRemark" TEXT,
    "approvalSubRemark" TEXT,
    "payoutStatus" "ScratchPayoutStatus" NOT NULL DEFAULT 'NONE',
    "currentExportId" TEXT,
    "utr" TEXT,
    "paidAt" TIMESTAMP(3),
    "payoutFailureReason" TEXT,
    "payoutUpdatedById" TEXT,
    "offPortalPaymentId" TEXT,
    "tdsRecordedAt" TIMESTAMP(3),
    "tdsVoidedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "scratch_cards_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "scratch_allocations" (
    "id" TEXT NOT NULL,
    "clientId" TEXT NOT NULL,
    "campaignId" TEXT NOT NULL,
    "clubId" TEXT NOT NULL,
    "kind" "ScratchMoveKind" NOT NULL,
    "fromSalesUserId" TEXT,
    "toSalesUserId" TEXT,
    "count" INTEGER NOT NULL,
    "cardIds" TEXT[],
    "actorUserId" TEXT NOT NULL,
    "idempotencyKey" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "scratch_allocations_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "scratch_allocation_hops" (
    "id" TEXT NOT NULL,
    "clientId" TEXT NOT NULL,
    "allocationId" TEXT NOT NULL,
    "kind" "ScratchMoveKind" NOT NULL,
    "seq" INTEGER NOT NULL,
    "fromSalesUserId" TEXT,
    "toSalesUserId" TEXT,
    "count" INTEGER NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "scratch_allocation_hops_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "scratch_outlet_uploads" (
    "id" TEXT NOT NULL,
    "clientId" TEXT NOT NULL,
    "campaignId" TEXT NOT NULL,
    "fileName" TEXT NOT NULL,
    "fileSha256" TEXT NOT NULL,
    "previewId" TEXT,
    "status" "ScratchOutletUploadStatus" NOT NULL DEFAULT 'PREVIEWED',
    "rowsInFile" INTEGER NOT NULL,
    "createdCount" INTEGER NOT NULL DEFAULT 0,
    "updatedCount" INTEGER NOT NULL DEFAULT 0,
    "rejectedCount" INTEGER NOT NULL DEFAULT 0,
    "rejectedRows" JSONB NOT NULL DEFAULT '[]',
    "uploadedById" TEXT NOT NULL,
    "confirmedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "scratch_outlet_uploads_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "scratch_outlets" (
    "id" TEXT NOT NULL,
    "clientId" TEXT NOT NULL,
    "campaignId" TEXT NOT NULL,
    "outletCode" TEXT NOT NULL,
    "outletCodeKey" TEXT NOT NULL,
    "name" TEXT,
    "nameSource" "ScratchOutletNameSource" NOT NULL DEFAULT 'NONE',
    "inList" BOOLEAN NOT NULL,
    "uploadMobile" TEXT,
    "uploadZone" TEXT,
    "uploadExtra" JSONB,
    "matchedOutletId" TEXT,
    "matchedPartnerId" TEXT,
    "boundMobile" TEXT,
    "upiId" TEXT,
    "upiKey" TEXT,
    "upiCaptureMethod" "ScratchUpiCaptureMethod",
    "upiCapturedAt" TIMESTAMP(3),
    "upiCorrectedAt" TIMESTAMP(3),
    "upiCorrectedById" TEXT,
    "upiCorrectionReason" TEXT,
    "upiPrevious" TEXT,
    "clubId" TEXT,
    "cumulativeCases" DECIMAL(10,2) NOT NULL DEFAULT 0,
    "cardsIssued" INTEGER NOT NULL DEFAULT 0,
    "lastUploadId" TEXT,
    "createdByUserId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "scratch_outlets_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "scratch_redemptions" (
    "id" TEXT NOT NULL,
    "clientId" TEXT NOT NULL,
    "campaignId" TEXT NOT NULL,
    "outletId" TEXT NOT NULL,
    "clubId" TEXT NOT NULL,
    "ref" TEXT NOT NULL,
    "redeemedByUserId" TEXT NOT NULL,
    "redeemedBySalesUserId" TEXT NOT NULL,
    "zoneKey" TEXT NOT NULL,
    "outletMobile" TEXT NOT NULL,
    "casesBefore" DECIMAL(10,2) NOT NULL,
    "casesAfter" DECIMAL(10,2) NOT NULL,
    "cardCount" INTEGER NOT NULL,
    "totalAmountPaise" BIGINT NOT NULL,
    "otpCodeId" TEXT NOT NULL,
    "idempotencyKey" TEXT NOT NULL,
    "linkTokenHash" TEXT NOT NULL,
    "linkIssuedAt" TIMESTAMP(3) NOT NULL,
    "linkSendCount" INTEGER NOT NULL DEFAULT 1,
    "outletProgress" "ScratchOutletProgress" NOT NULL DEFAULT 'LINK_SENT',
    "firstOpenedAt" TIMESTAMP(3),
    "upiCapturedAt" TIMESTAMP(3),
    "scratchCompletedAt" TIMESTAMP(3),
    "upiIdSnapshot" TEXT,
    "amountMessageSentAt" TIMESTAMP(3),
    "approvalNotifiedAt" TIMESTAMP(3),
    "creditedNotifiedAt" TIMESTAMP(3),
    "publicAttempts" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "scratch_redemptions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "scratch_messages" (
    "id" TEXT NOT NULL,
    "clientId" TEXT NOT NULL,
    "campaignId" TEXT NOT NULL,
    "redemptionId" TEXT,
    "cardId" TEXT,
    "kind" "ScratchMessageKind" NOT NULL,
    "channel" "ScratchMessageChannel" NOT NULL,
    "phoneMasked" TEXT NOT NULL,
    "phoneHash" TEXT NOT NULL,
    "templateRef" TEXT,
    "bodyVarsRef" JSONB NOT NULL DEFAULT '{}',
    "status" "ScratchMessageStatus" NOT NULL DEFAULT 'QUEUED',
    "attemptedAt" TIMESTAMP(3),
    "sentAt" TIMESTAMP(3),
    "providerRequestId" TEXT,
    "receiptId" TEXT,
    "error" TEXT,
    "triggeredByUserId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "scratch_messages_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "scratch_payout_exports" (
    "id" TEXT NOT NULL,
    "clientId" TEXT NOT NULL,
    "campaignId" TEXT NOT NULL,
    "seq" INTEGER NOT NULL,
    "cardCount" INTEGER NOT NULL,
    "totalPaise" BIGINT NOT NULL,
    "createdById" TEXT NOT NULL,
    "fileName" TEXT NOT NULL,
    "fileSha256" TEXT NOT NULL,
    "status" "ScratchPayoutExportStatus" NOT NULL DEFAULT 'OPEN',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "scratch_payout_exports_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "scratch_payout_export_cards" (
    "id" TEXT NOT NULL,
    "clientId" TEXT NOT NULL,
    "exportId" TEXT NOT NULL,
    "cardId" TEXT NOT NULL,
    "amountPaise" BIGINT NOT NULL,
    "upiSnapshot" TEXT NOT NULL,
    "outcome" "ScratchPayoutOutcome",
    "outcomeAt" TIMESTAMP(3),
    "importId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "scratch_payout_export_cards_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "scratch_payout_imports" (
    "id" TEXT NOT NULL,
    "clientId" TEXT NOT NULL,
    "campaignId" TEXT NOT NULL,
    "fileName" TEXT NOT NULL,
    "fileKey" TEXT,
    "fileSha256" TEXT NOT NULL,
    "rows" INTEGER NOT NULL,
    "applied" INTEGER NOT NULL,
    "skipped" INTEGER NOT NULL,
    "skippedRows" JSONB NOT NULL DEFAULT '[]',
    "totalPaise" BIGINT NOT NULL,
    "actorUserId" TEXT NOT NULL,
    "offPortalUploadId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "scratch_payout_imports_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "scratch_approval_imports" (
    "id" TEXT NOT NULL,
    "clientId" TEXT NOT NULL,
    "campaignId" TEXT NOT NULL,
    "fileName" TEXT NOT NULL,
    "fileKey" TEXT,
    "fileSha256" TEXT NOT NULL,
    "rows" INTEGER NOT NULL,
    "applied" INTEGER NOT NULL,
    "skipped" INTEGER NOT NULL,
    "skippedRows" JSONB NOT NULL DEFAULT '[]',
    "totalPaise" BIGINT NOT NULL,
    "actorUserId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "scratch_approval_imports_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "scratch_tds_events" (
    "id" TEXT NOT NULL,
    "clientId" TEXT NOT NULL,
    "cardId" TEXT NOT NULL,
    "kind" "ScratchTdsEventKind" NOT NULL,
    "offPortalPaymentId" TEXT NOT NULL,
    "importId" TEXT,
    "actorUserId" TEXT,
    "note" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "scratch_tds_events_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "scratch_campaigns_clientId_endsAt_idx" ON "scratch_campaigns"("clientId", "endsAt");

-- CreateIndex
CREATE UNIQUE INDEX "scratch_campaigns_clientId_code_key" ON "scratch_campaigns"("clientId", "code");

-- CreateIndex
CREATE INDEX "scratch_clubs_clientId_idx" ON "scratch_clubs"("clientId");

-- CreateIndex
CREATE UNIQUE INDEX "scratch_clubs_campaignId_name_key" ON "scratch_clubs"("campaignId", "name");

-- CreateIndex
CREATE UNIQUE INDEX "scratch_clubs_campaignId_sortOrder_key" ON "scratch_clubs"("campaignId", "sortOrder");

-- CreateIndex
CREATE UNIQUE INDEX "scratch_bands_clubId_minCases_key" ON "scratch_bands"("clubId", "minCases");

-- CreateIndex
CREATE INDEX "scratch_denominations_campaignId_idx" ON "scratch_denominations"("campaignId");

-- CreateIndex
CREATE UNIQUE INDEX "scratch_denominations_clubId_amountPaise_key" ON "scratch_denominations"("clubId", "amountPaise");

-- CreateIndex
CREATE INDEX "scratch_zone_draws_campaignId_idx" ON "scratch_zone_draws"("campaignId");

-- CreateIndex
CREATE UNIQUE INDEX "scratch_zone_draws_clubId_zoneKey_amountPaise_key" ON "scratch_zone_draws"("clubId", "zoneKey", "amountPaise");

-- CreateIndex
CREATE INDEX "scratch_stock_batches_clientId_idx" ON "scratch_stock_batches"("clientId");

-- CreateIndex
CREATE UNIQUE INDEX "scratch_stock_batches_campaignId_fileSha256_key" ON "scratch_stock_batches"("campaignId", "fileSha256");

-- CreateIndex
CREATE UNIQUE INDEX "scratch_cards_offPortalPaymentId_key" ON "scratch_cards"("offPortalPaymentId");

-- CreateIndex
CREATE INDEX "scratch_cards_campaignId_clubId_status_holderSalesUserId_idx" ON "scratch_cards"("campaignId", "clubId", "status", "holderSalesUserId");

-- CreateIndex
CREATE INDEX "scratch_cards_campaignId_approvalStatus_idx" ON "scratch_cards"("campaignId", "approvalStatus");

-- CreateIndex
CREATE INDEX "scratch_cards_campaignId_payoutStatus_idx" ON "scratch_cards"("campaignId", "payoutStatus");

-- CreateIndex
CREATE INDEX "scratch_cards_holderSalesUserId_idx" ON "scratch_cards"("holderSalesUserId");

-- CreateIndex
CREATE INDEX "scratch_cards_stockBatchId_idx" ON "scratch_cards"("stockBatchId");

-- CreateIndex
CREATE UNIQUE INDEX "scratch_cards_clientId_cardNumber_key" ON "scratch_cards"("clientId", "cardNumber");

-- CreateIndex
CREATE UNIQUE INDEX "scratch_cards_redemptionId_slot_key" ON "scratch_cards"("redemptionId", "slot");

-- CreateIndex
CREATE INDEX "scratch_allocations_campaignId_clubId_idx" ON "scratch_allocations"("campaignId", "clubId");

-- CreateIndex
CREATE UNIQUE INDEX "scratch_allocations_campaignId_actorUserId_idempotencyKey_key" ON "scratch_allocations"("campaignId", "actorUserId", "idempotencyKey");

-- CreateIndex
CREATE INDEX "scratch_allocation_hops_toSalesUserId_kind_idx" ON "scratch_allocation_hops"("toSalesUserId", "kind");

-- CreateIndex
CREATE INDEX "scratch_allocation_hops_fromSalesUserId_kind_idx" ON "scratch_allocation_hops"("fromSalesUserId", "kind");

-- CreateIndex
CREATE UNIQUE INDEX "scratch_allocation_hops_allocationId_seq_key" ON "scratch_allocation_hops"("allocationId", "seq");

-- CreateIndex
CREATE UNIQUE INDEX "scratch_outlet_uploads_previewId_key" ON "scratch_outlet_uploads"("previewId");

-- CreateIndex
CREATE INDEX "scratch_outlet_uploads_campaignId_createdAt_idx" ON "scratch_outlet_uploads"("campaignId", "createdAt");

-- CreateIndex
CREATE INDEX "scratch_outlets_clientId_idx" ON "scratch_outlets"("clientId");

-- CreateIndex
CREATE INDEX "scratch_outlets_matchedOutletId_idx" ON "scratch_outlets"("matchedOutletId");

-- CreateIndex
CREATE UNIQUE INDEX "scratch_outlets_campaignId_outletCodeKey_key" ON "scratch_outlets"("campaignId", "outletCodeKey");

-- CreateIndex
CREATE UNIQUE INDEX "scratch_outlets_campaignId_boundMobile_key" ON "scratch_outlets"("campaignId", "boundMobile");

-- CreateIndex
CREATE UNIQUE INDEX "scratch_outlets_campaignId_upiKey_key" ON "scratch_outlets"("campaignId", "upiKey");

-- CreateIndex
CREATE UNIQUE INDEX "scratch_redemptions_otpCodeId_key" ON "scratch_redemptions"("otpCodeId");

-- CreateIndex
CREATE UNIQUE INDEX "scratch_redemptions_linkTokenHash_key" ON "scratch_redemptions"("linkTokenHash");

-- CreateIndex
CREATE INDEX "scratch_redemptions_campaignId_createdAt_idx" ON "scratch_redemptions"("campaignId", "createdAt");

-- CreateIndex
CREATE INDEX "scratch_redemptions_redeemedBySalesUserId_idx" ON "scratch_redemptions"("redeemedBySalesUserId");

-- CreateIndex
CREATE INDEX "scratch_redemptions_outletId_idx" ON "scratch_redemptions"("outletId");

-- CreateIndex
CREATE INDEX "scratch_redemptions_campaignId_outletProgress_idx" ON "scratch_redemptions"("campaignId", "outletProgress");

-- CreateIndex
CREATE UNIQUE INDEX "scratch_redemptions_campaignId_ref_key" ON "scratch_redemptions"("campaignId", "ref");

-- CreateIndex
CREATE UNIQUE INDEX "scratch_redemptions_campaignId_redeemedByUserId_idempotency_key" ON "scratch_redemptions"("campaignId", "redeemedByUserId", "idempotencyKey");

-- CreateIndex
CREATE INDEX "scratch_messages_redemptionId_idx" ON "scratch_messages"("redemptionId");

-- CreateIndex
CREATE INDEX "scratch_messages_campaignId_status_createdAt_idx" ON "scratch_messages"("campaignId", "status", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "scratch_payout_exports_campaignId_seq_key" ON "scratch_payout_exports"("campaignId", "seq");

-- CreateIndex
CREATE INDEX "scratch_payout_export_cards_cardId_idx" ON "scratch_payout_export_cards"("cardId");

-- CreateIndex
CREATE UNIQUE INDEX "scratch_payout_export_cards_exportId_cardId_key" ON "scratch_payout_export_cards"("exportId", "cardId");

-- CreateIndex
CREATE UNIQUE INDEX "scratch_payout_imports_campaignId_fileSha256_key" ON "scratch_payout_imports"("campaignId", "fileSha256");

-- CreateIndex
CREATE INDEX "scratch_approval_imports_campaignId_createdAt_idx" ON "scratch_approval_imports"("campaignId", "createdAt");

-- CreateIndex
CREATE INDEX "scratch_tds_events_cardId_idx" ON "scratch_tds_events"("cardId");

-- CreateIndex
CREATE INDEX "scratch_tds_events_offPortalPaymentId_idx" ON "scratch_tds_events"("offPortalPaymentId");

-- AddForeignKey
ALTER TABLE "scratch_clubs" ADD CONSTRAINT "scratch_clubs_campaignId_fkey" FOREIGN KEY ("campaignId") REFERENCES "scratch_campaigns"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "scratch_bands" ADD CONSTRAINT "scratch_bands_clubId_fkey" FOREIGN KEY ("clubId") REFERENCES "scratch_clubs"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "scratch_denominations" ADD CONSTRAINT "scratch_denominations_campaignId_fkey" FOREIGN KEY ("campaignId") REFERENCES "scratch_campaigns"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "scratch_denominations" ADD CONSTRAINT "scratch_denominations_clubId_fkey" FOREIGN KEY ("clubId") REFERENCES "scratch_clubs"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "scratch_zone_draws" ADD CONSTRAINT "scratch_zone_draws_campaignId_fkey" FOREIGN KEY ("campaignId") REFERENCES "scratch_campaigns"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "scratch_zone_draws" ADD CONSTRAINT "scratch_zone_draws_clubId_fkey" FOREIGN KEY ("clubId") REFERENCES "scratch_clubs"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "scratch_stock_batches" ADD CONSTRAINT "scratch_stock_batches_campaignId_fkey" FOREIGN KEY ("campaignId") REFERENCES "scratch_campaigns"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "scratch_cards" ADD CONSTRAINT "scratch_cards_campaignId_fkey" FOREIGN KEY ("campaignId") REFERENCES "scratch_campaigns"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "scratch_cards" ADD CONSTRAINT "scratch_cards_clubId_fkey" FOREIGN KEY ("clubId") REFERENCES "scratch_clubs"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "scratch_cards" ADD CONSTRAINT "scratch_cards_stockBatchId_fkey" FOREIGN KEY ("stockBatchId") REFERENCES "scratch_stock_batches"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "scratch_cards" ADD CONSTRAINT "scratch_cards_holderSalesUserId_fkey" FOREIGN KEY ("holderSalesUserId") REFERENCES "sales_users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "scratch_cards" ADD CONSTRAINT "scratch_cards_redemptionId_fkey" FOREIGN KEY ("redemptionId") REFERENCES "scratch_redemptions"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "scratch_cards" ADD CONSTRAINT "scratch_cards_currentExportId_fkey" FOREIGN KEY ("currentExportId") REFERENCES "scratch_payout_exports"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "scratch_allocations" ADD CONSTRAINT "scratch_allocations_campaignId_fkey" FOREIGN KEY ("campaignId") REFERENCES "scratch_campaigns"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "scratch_allocations" ADD CONSTRAINT "scratch_allocations_clubId_fkey" FOREIGN KEY ("clubId") REFERENCES "scratch_clubs"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "scratch_allocation_hops" ADD CONSTRAINT "scratch_allocation_hops_allocationId_fkey" FOREIGN KEY ("allocationId") REFERENCES "scratch_allocations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "scratch_outlet_uploads" ADD CONSTRAINT "scratch_outlet_uploads_campaignId_fkey" FOREIGN KEY ("campaignId") REFERENCES "scratch_campaigns"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "scratch_outlets" ADD CONSTRAINT "scratch_outlets_campaignId_fkey" FOREIGN KEY ("campaignId") REFERENCES "scratch_campaigns"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "scratch_outlets" ADD CONSTRAINT "scratch_outlets_clubId_fkey" FOREIGN KEY ("clubId") REFERENCES "scratch_clubs"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "scratch_redemptions" ADD CONSTRAINT "scratch_redemptions_campaignId_fkey" FOREIGN KEY ("campaignId") REFERENCES "scratch_campaigns"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "scratch_redemptions" ADD CONSTRAINT "scratch_redemptions_outletId_fkey" FOREIGN KEY ("outletId") REFERENCES "scratch_outlets"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "scratch_redemptions" ADD CONSTRAINT "scratch_redemptions_clubId_fkey" FOREIGN KEY ("clubId") REFERENCES "scratch_clubs"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "scratch_redemptions" ADD CONSTRAINT "scratch_redemptions_redeemedByUserId_fkey" FOREIGN KEY ("redeemedByUserId") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "scratch_redemptions" ADD CONSTRAINT "scratch_redemptions_redeemedBySalesUserId_fkey" FOREIGN KEY ("redeemedBySalesUserId") REFERENCES "sales_users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "scratch_messages" ADD CONSTRAINT "scratch_messages_campaignId_fkey" FOREIGN KEY ("campaignId") REFERENCES "scratch_campaigns"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "scratch_messages" ADD CONSTRAINT "scratch_messages_redemptionId_fkey" FOREIGN KEY ("redemptionId") REFERENCES "scratch_redemptions"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "scratch_payout_exports" ADD CONSTRAINT "scratch_payout_exports_campaignId_fkey" FOREIGN KEY ("campaignId") REFERENCES "scratch_campaigns"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "scratch_payout_export_cards" ADD CONSTRAINT "scratch_payout_export_cards_exportId_fkey" FOREIGN KEY ("exportId") REFERENCES "scratch_payout_exports"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "scratch_payout_export_cards" ADD CONSTRAINT "scratch_payout_export_cards_cardId_fkey" FOREIGN KEY ("cardId") REFERENCES "scratch_cards"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "scratch_payout_imports" ADD CONSTRAINT "scratch_payout_imports_campaignId_fkey" FOREIGN KEY ("campaignId") REFERENCES "scratch_campaigns"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "scratch_approval_imports" ADD CONSTRAINT "scratch_approval_imports_campaignId_fkey" FOREIGN KEY ("campaignId") REFERENCES "scratch_campaigns"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "scratch_tds_events" ADD CONSTRAINT "scratch_tds_events_cardId_fkey" FOREIGN KEY ("cardId") REFERENCES "scratch_cards"("id") ON DELETE RESTRICT ON UPDATE CASCADE;


-- ── Migration-only constraints (Prisma cannot model these) ─────────────────────────────────────
-- D16: a club cap above 6 broke the old app's 6-card grid.
ALTER TABLE "scratch_clubs" ADD CONSTRAINT "scratch_clubs_cap_per_outlet_range" CHECK ("capPerOutlet" BETWEEN 1 AND 6);
ALTER TABLE "scratch_bands" ADD CONSTRAINT "scratch_bands_cards_positive" CHECK ("cards" >= 1);
ALTER TABLE "scratch_denominations" ADD CONSTRAINT "scratch_denominations_amount_positive" CHECK ("amountPaise" > 0);
ALTER TABLE "scratch_denominations" ADD CONSTRAINT "scratch_denominations_drawn_range" CHECK ("drawnCount" BETWEEN 0 AND "totalCount");
ALTER TABLE "scratch_zone_draws" ADD CONSTRAINT "scratch_zone_draws_count_nonneg" CHECK ("count" >= 0);
-- Card state invariants (§2.3 ScratchCard).
ALTER TABLE "scratch_cards" ADD CONSTRAINT "scratch_cards_held_has_holder" CHECK ("status" <> 'HELD' OR "holderSalesUserId" IS NOT NULL);
ALTER TABLE "scratch_cards" ADD CONSTRAINT "scratch_cards_issued_complete" CHECK ("status" <> 'ISSUED' OR ("redemptionId" IS NOT NULL AND "amountPaise" IS NOT NULL AND "slot" IS NOT NULL));
ALTER TABLE "scratch_cards" ADD CONSTRAINT "scratch_cards_approval_only_issued" CHECK ("status" = 'ISSUED' OR "approvalStatus" IS NULL);
ALTER TABLE "scratch_cards" ADD CONSTRAINT "scratch_cards_payout_needs_approval" CHECK ("payoutStatus" = 'NONE' OR "approvalStatus" = 'APPROVED');
ALTER TABLE "scratch_outlets" ADD CONSTRAINT "scratch_outlets_cards_issued_nonneg" CHECK ("cardsIssued" >= 0);
ALTER TABLE "scratch_redemptions" ADD CONSTRAINT "scratch_redemptions_card_count_range" CHECK ("cardCount" BETWEEN 1 AND 6);
-- B2: a card sits in at most ONE export whose outcome is still open (a FAILED card can be re-exported later).
CREATE UNIQUE INDEX "scratch_payout_export_cards_one_open" ON "scratch_payout_export_cards" ("cardId") WHERE "outcome" IS NULL;

RESET lock_timeout;
