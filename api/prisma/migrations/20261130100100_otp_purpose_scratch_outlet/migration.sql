-- Scratch cards: outlet-mobile OTP purpose (D21' / D25-3 — PLATFORM-WIDE, owner-approved 2026-11-30).
-- Additive enum value ALONE in its own migration: a value added by ADD VALUE cannot be used in the same
-- transaction, so nothing else may live here. No existing OTP row or flow changes.
ALTER TYPE "OtpPurpose" ADD VALUE IF NOT EXISTS 'SCRATCH_OUTLET';
