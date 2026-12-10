-- VISIBILITY GUIDE — per-campaign "Can replace" photo (owner-approved 2026-12-09; shared code, only Bajaj has a guide).
-- A campaign POSM used to be an alternative on EVERY photo (D5 "any photo"). It now names the ONE photo slot it can
-- replace (1..N) — or NULL = any photo. DISPLAY ONLY (D1): never affects approval / eligibility / totals.
-- Design: platform/docs/plans/VISIBILITY-GUIDE-DESIGN.md D5 (amended) + D5a.
--
-- EXISTING ROWS → 1 ("Photo 1"; owner: the live "ADHO Abhyanga Snan" campaign must replace only Photo 1). Done by the
-- column's constant DEFAULT 1, which Postgres applies to every existing row as the column is added — atomically and
-- without a separate UPDATE, so a RE-RUN is a true no-op (IF NOT EXISTS) and can never reset a later deliberate
-- "any photo" (NULL) back to 1. The default stays: a row inserted without the column also means "Photo 1".
-- Additive only: one NULLABLE column on a guide table; no other table/column/row touched. Plain session lock_timeout.
SET lock_timeout = '5s';

ALTER TABLE "visibility_guide_campaigns" ADD COLUMN IF NOT EXISTS "replaceSlot" INTEGER DEFAULT 1;

RESET lock_timeout;
