-- Supplier-provided grams are independent of warehouse item weights.
ALTER TABLE "InventoryCounterpartyCatalogItem"
  ADD COLUMN "grossWeight" DECIMAL(14,3),
  ADD COLUMN "tareWeight" DECIMAL(14,3),
  ADD COLUMN "netWeight" DECIMAL(14,3);
