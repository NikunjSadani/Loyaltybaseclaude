-- Spin-the-Wheel: OTP purpose for the wheel's link door (P6 — PLATFORM-WIDE, owner-approved for building 2026-12-25).
-- Additive enum value ALONE in its own migration: a value added by ADD VALUE cannot be used in the same
-- transaction, so nothing else may live here. No existing OTP row or flow changes.
ALTER TYPE "OtpPurpose" ADD VALUE IF NOT EXISTS 'SPIN_OUTLET';
