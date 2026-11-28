-- KYC Government Registration Document (owner-approved 2026-11-28). Additive only. New labels are not used in this
-- migration. The index only holds rows that carry a registration number (none until a tenant turns
-- kycGovRegistrationDoc ON).
SET lock_timeout = '5s';
ALTER TYPE "KycDocumentType" ADD VALUE IF NOT EXISTS 'GOVREG_FSSAI_LICENSE';
ALTER TYPE "KycDocumentType" ADD VALUE IF NOT EXISTS 'GOVREG_UDYAM_CERTIFICATE';
ALTER TYPE "KycDocumentType" ADD VALUE IF NOT EXISTS 'GOVREG_TRADE_LICENSE';
ALTER TYPE "KycDocumentType" ADD VALUE IF NOT EXISTS 'GOVREG_SHOP_ESTABLISHMENT';
ALTER TYPE "KycDocumentType" ADD VALUE IF NOT EXISTS 'GOVREG_OTHER';
CREATE INDEX IF NOT EXISTS "kyc_documents_govreg_number_idx"
  ON "kyc_documents" ("documentType", (("metadata"->>'govRegistrationNumber')))
  WHERE ("metadata" ? 'govRegistrationNumber');
RESET lock_timeout;
