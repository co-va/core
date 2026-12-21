-- Durable source changes are retried across restarts. Rows processed by
-- Professional stay hidden as unconfirmed until their generation commits.
CREATE INDEX "InventoryCostRefresh_queuedAt_tenant_item_idx"
  ON "InventoryCostRefresh"("queuedAt","tenantId","inventoryItemId");
INSERT INTO "InventoryCostRefresh" ("tenantId","inventoryItemId")
SELECT "tenantId",id FROM "InventoryItem" WHERE "archivedAt" IS NULL
ON CONFLICT ("tenantId","inventoryItemId") DO NOTHING;
