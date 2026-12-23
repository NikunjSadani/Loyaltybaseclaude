-- Sub-Stockist KYC: the ASM-level signed declaration PDF document type (SUBSTOCKIST-KYC.md §5.4).
-- Additive enum value ALONE in its own migration. PLATFORM-WIDE additive schema, owner-approved 2026-12-23.
ALTER TYPE "KycDocumentType" ADD VALUE IF NOT EXISTS 'ASM_DECLARATION';
