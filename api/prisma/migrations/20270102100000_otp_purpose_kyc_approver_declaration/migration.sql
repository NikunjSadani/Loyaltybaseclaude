-- Bajaj Sub-D ASM declaration: the signing approver's own-phone OTP (platform/docs/plans/SUBSTOCKIST-KYC.md §5).
-- Additive enum value ALONE in its own migration (a value added by ADD VALUE cannot be used in the same transaction).
-- PLATFORM-WIDE additive schema, owner-approved 2027-01-02. No existing OTP row or flow changes.
ALTER TYPE "OtpPurpose" ADD VALUE IF NOT EXISTS 'KYC_APPROVER_DECLARATION';
