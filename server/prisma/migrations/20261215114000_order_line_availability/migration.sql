ALTER TABLE "InventoryPurchaseOrderLine" ADD COLUMN "availability" TEXT NOT NULL DEFAULT 'active';
ALTER TABLE "InventoryPurchaseOrderLine" ADD CONSTRAINT "InventoryPurchaseOrderLine_availability_check"
  CHECK ("availability" IN ('active', 'deferred') OR CASE
    WHEN "availability" ~ '^deferred:[1-9][0-9]{0,9}$'
      THEN substring("availability" FROM 10)::bigint BETWEEN 2 AND 2147483647
    ELSE FALSE END);
