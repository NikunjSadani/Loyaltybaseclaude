-- Bajaj Sub-D ASM declaration: the immutable signed snapshot (platform/docs/plans/SUBSTOCKIST-KYC.md §5).
-- Additive NULLABLE column: every existing row (incl. LIVE Deoleo) stays NULL and behaves exactly as before.
-- PLATFORM-WIDE additive schema, owner-approved 2027-01-02.
ALTER TABLE "kyc_submissions" ADD COLUMN "approverDeclaration" JSONB;
