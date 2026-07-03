-- Add posStatusLastCheckedAt to Order for POS status polling throttle
ALTER TABLE "Order"
  ADD COLUMN IF NOT EXISTS "posStatusLastCheckedAt" TIMESTAMP(3);
