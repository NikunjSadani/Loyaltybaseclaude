-- Sub-Stockist KYC: the ASM-level approver's own-phone declaration OTP (SUBSTOCKIST-KYC.md §5.3).
-- Additive enum value ALONE in its own migration (a value added by ADD VALUE cannot be used in the same transaction).
-- PLATFORM-WIDE additive schema, owner-approved 2026-12-23. No existing OTP row or flow changes.
ALTER TYPE "OtpPurpose" ADD VALUE IF NOT EXISTS 'KYC_APPROVER_DECLARATION';
