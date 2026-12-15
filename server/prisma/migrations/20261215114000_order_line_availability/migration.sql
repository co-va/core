ALTER TABLE "InventoryPurchaseOrderLine" ADD COLUMN "availability" TEXT NOT NULL DEFAULT 'active';
ALTER TABLE "InventoryPurchaseOrderLine" ADD CONSTRAINT "InventoryPurchaseOrderLine_availability_check"
  CHECK ("availability" IN ('active', 'deferred'));
