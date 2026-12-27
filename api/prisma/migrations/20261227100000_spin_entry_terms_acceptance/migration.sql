-- Spin-the-Wheel (SPIN-WHEEL-MODULE-PLAN.md §4.3): which terms were ticked, when, and by which mobile. Additive; wheel table only.
SET lock_timeout = '5s';
ALTER TABLE "spin_entries" ADD COLUMN "termsAcceptedAt" TIMESTAMP(3), ADD COLUMN "termsHash" TEXT, ADD COLUMN "termsMobile" TEXT;
RESET lock_timeout;
