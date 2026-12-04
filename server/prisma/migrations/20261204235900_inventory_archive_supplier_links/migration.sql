-- Retain historical offer IDs and catalog references, but stop exposing
-- archived stock as an active supplier association.
UPDATE "InventorySupplierOffer" AS offer
SET "isActive" = FALSE, "updatedAt" = CURRENT_TIMESTAMP
FROM "InventoryItem" AS item
WHERE offer."inventoryItemId" = item."id"
  AND offer."tenantId" = item."tenantId"
  AND item."archivedAt" IS NOT NULL
  AND offer."isActive" = TRUE;
