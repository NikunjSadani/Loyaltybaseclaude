-- PROOF-OF-DELIVERY FILES (owner-approved 2026-11-30, PLATFORM-WIDE incl. Deoleo): PDF / JPG / PNG uploads per
-- redemption order (≤ 10 MB each, ≤ 5 live per order). The legacy typed "redemption_orders"."podUrl" is untouched.
-- Additive only: one new (empty) table + two indexes + one FK to "redemption_orders".
-- The FK takes a brief SHARE ROW EXCLUSIVE lock on "redemption_orders" (the only live table this file touches); the
-- new table is empty, so it validates instantly. ON DELETE RESTRICT: POD is audit evidence — never silently dropped.
-- Re-runnable (IF NOT EXISTS / guarded DO). Plain session SET of lock_timeout (Prisma ignores SET LOCAL): a busy
-- table makes the file FAIL FAST instead of queueing behind live writes.
SET lock_timeout = '5s';

CREATE TABLE IF NOT EXISTS "redemption_order_pods" (
    "id" TEXT NOT NULL,
    "orderId" TEXT NOT NULL,
    "clientId" TEXT NOT NULL,
    "objectKey" TEXT NOT NULL,
    "fileName" TEXT NOT NULL,
    "contentType" TEXT NOT NULL,
    "sizeBytes" INTEGER NOT NULL,
    "uploadedByUserId" TEXT,
    "uploadedByVendorId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "removedAt" TIMESTAMP(3),
    "removedByUserId" TEXT,

    CONSTRAINT "redemption_order_pods_pkey" PRIMARY KEY ("id")
);

CREATE INDEX IF NOT EXISTS "redemption_order_pods_orderId_idx" ON "redemption_order_pods"("orderId");

CREATE INDEX IF NOT EXISTS "redemption_order_pods_clientId_idx" ON "redemption_order_pods"("clientId");

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'redemption_order_pods_orderId_fkey') THEN
    ALTER TABLE "redemption_order_pods" ADD CONSTRAINT "redemption_order_pods_orderId_fkey" FOREIGN KEY ("orderId") REFERENCES "redemption_orders"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
  END IF;
END $$;

RESET lock_timeout;
