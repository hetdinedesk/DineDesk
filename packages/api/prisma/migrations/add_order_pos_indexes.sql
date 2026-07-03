-- Add missing indexes on Order table for POS status worker performance
-- posOrderId: queried by pollPOSOrderStatuses to find orders with a POS counterpart
-- createdAt:  used in the 6-hour cutoff filter (Order.createdAt >= cutoff)

CREATE INDEX IF NOT EXISTS "Order_posOrderId_idx" ON "Order"("posOrderId");
CREATE INDEX IF NOT EXISTS "Order_createdAt_idx" ON "Order"("createdAt");
