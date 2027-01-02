-- Bajaj Sub-D ASM declaration: bind the approver's OTP to the exact declaration text it confirms (SHA-256 of the text
-- shown when the OTP was requested; platform/docs/plans/SUBSTOCKIST-KYC.md §5.6). Additive NULLABLE column: every
-- existing OTP row and every other purpose stays NULL and behaves exactly as before.
-- PLATFORM-WIDE additive schema, owner-approved 2027-01-02.
ALTER TABLE "otp_codes" ADD COLUMN "contextHash" TEXT;
