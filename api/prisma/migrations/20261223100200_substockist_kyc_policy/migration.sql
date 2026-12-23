-- Sub-Stockist KYC policy (SUBSTOCKIST-KYC.md §10). All additive: NOT NULL columns carry a STANDARD default and the
-- nullable ones start NULL, so every existing row (incl. LIVE Deoleo) behaves exactly as before. Nothing is seeded.
-- PLATFORM-WIDE additive schema, owner-approved 2026-12-23.

CREATE TYPE "OutletKycPolicy" AS ENUM ('STANDARD', 'SUBSTOCKIST_ASM_DECLARATION');

ALTER TABLE "outlet_type_client_configs"
  ADD COLUMN "kycPolicy" "OutletKycPolicy" NOT NULL DEFAULT 'STANDARD',
  ADD COLUMN "approverDeclarationTemplate" TEXT;

ALTER TABLE "kyc_submissions"
  ADD COLUMN "kycPolicy" "OutletKycPolicy" NOT NULL DEFAULT 'STANDARD',
  ADD COLUMN "approverDeclaration" JSONB;
