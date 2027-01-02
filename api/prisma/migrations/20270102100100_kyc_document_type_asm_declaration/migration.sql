-- Bajaj Sub-D ASM declaration: the server-built signed PDF document type (platform/docs/plans/SUBSTOCKIST-KYC.md §5).
-- Additive enum value ALONE in its own migration. PLATFORM-WIDE additive schema, owner-approved 2027-01-02.
ALTER TYPE "KycDocumentType" ADD VALUE IF NOT EXISTS 'ASM_DECLARATION';
