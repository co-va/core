-- Warehouse presence derives from actual quantities only.
-- Remove virtual catalog membership; preserve inventory movement and stock data.
ALTER TABLE "InventoryItem" DROP COLUMN IF EXISTS "storageLocationIds";
