-- Existing claims are for historically unique stock items.
ALTER TABLE "InventorySupplierClaim" ADD COLUMN "orderLineId" TEXT;
