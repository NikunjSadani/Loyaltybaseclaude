-- Sub-Stockist KYC policy (platform/docs/plans/SUBSTOCKIST-KYC.md §7). All additive: both columns are NOT NULL with a
-- STANDARD default, so every existing row (incl. LIVE Deoleo) behaves exactly as before. Nothing is seeded.
-- PLATFORM-WIDE additive schema, owner-approved 2026-12-23 (reduced 2026-12-24: no declaration columns / enum values).

CREATE TYPE "OutletKycPolicy" AS ENUM ('STANDARD', 'SUBSTOCKIST');

ALTER TABLE "outlet_type_client_configs"
  ADD COLUMN "kycPolicy" "OutletKycPolicy" NOT NULL DEFAULT 'STANDARD';

ALTER TABLE "kyc_submissions"
  ADD COLUMN "kycPolicy" "OutletKycPolicy" NOT NULL DEFAULT 'STANDARD';
