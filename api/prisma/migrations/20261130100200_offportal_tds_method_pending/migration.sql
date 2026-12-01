-- Off-portal payments register: "TDS method pending" (B1 — PLATFORM-WIDE, owner-approved 2026-11-30;
-- SCRATCH-CARD-MODULE-DESIGN.md §2.1 / §6A.4). tdsMethodology becomes nullable; NULL means "TDS method pending"
-- and is allowed ONLY on 194R INCENTIVE CASH rows (scratch-card prizes, until Phase 2 applies the client's method).
-- No data change: every existing row keeps its non-null value and the register's own upload still always writes
-- one, so Deoleo / Bajaj rows stay byte-identical. The CHECK is validated against existing rows (all non-null).
-- (The design text writes snake_case column names; this table's real columns are camelCase — see the
--  20261125140000_off_portal_payments migration — so the quoted camelCase names below are the correct ones.)
SET lock_timeout = '5s';

ALTER TABLE "off_portal_payments" ALTER COLUMN "tdsMethodology" DROP NOT NULL;
ALTER TABLE "off_portal_payments" ADD CONSTRAINT "off_portal_payments_method_pending_scope" CHECK ("tdsMethodology" IS NOT NULL OR ("tdsSection" = 'SEC_194R' AND "payoutStream" = 'INCENTIVE' AND "paymentMode" = 'CASH'));

RESET lock_timeout;
