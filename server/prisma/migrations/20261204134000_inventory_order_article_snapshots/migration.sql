-- Existing historical rows retain NULL: their exact article was not captured.
ALTER TABLE "InventoryPurchaseOrderLine" ADD COLUMN "sku" TEXT, ADD COLUMN "barcode" TEXT;
