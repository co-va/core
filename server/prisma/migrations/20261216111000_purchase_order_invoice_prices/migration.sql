ALTER TABLE "InventoryPurchaseOrderLine"
  ADD COLUMN "invoicePriceExplicitZero" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "invoicePriceLocked" BOOLEAN NOT NULL DEFAULT false;
