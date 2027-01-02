-- Visibility campaigns + client Visibility Auditor (platform/docs/plans/VISIBILITY-CAMPAIGNS-DESIGN.md — PLATFORM-WIDE,
-- owner-approved 2026-12-31). Review-history event for "put on hold for head office".
-- Additive enum value ALONE in its own migration: a value added by ADD VALUE cannot be used in the same transaction,
-- so nothing else may live here. No existing review event or flow changes (dormant unless visibilityConfig.campaigns).
ALTER TYPE "VisibilityReviewAction" ADD VALUE IF NOT EXISTS 'CAPTURE_ON_HOLD';
