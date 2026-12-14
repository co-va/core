ALTER TABLE "InventoryPurchaseOrder"
  ADD COLUMN "displaySequence" INTEGER,
  ADD COLUMN "parentOrderId" TEXT,
  ADD COLUMN "receiptDetails" JSONB,
  ADD COLUMN "deferredDetails" JSONB;
ALTER TABLE "InventoryMovement" ADD COLUMN "orderReturnSequence" INTEGER;

WITH ranked AS (
  SELECT id, row_number() OVER (PARTITION BY "tenantId" ORDER BY "createdAt", "orderId")::integer AS n
  FROM "InventoryPurchaseOrder"
)
UPDATE "InventoryPurchaseOrder" AS o SET "displaySequence"=ranked.n FROM ranked WHERE o.id=ranked.id;

WITH ranked AS (
  SELECT id, (row_number() OVER (PARTITION BY "tenantId", "sourceId" ORDER BY "createdAt", "movementId")+1)::integer AS n
  FROM "InventoryMovement" WHERE "sourceType"='inventory-supplier-return' AND "kind"='SUPPLIER_RETURN'
)
UPDATE "InventoryMovement" AS m SET "orderReturnSequence"=ranked.n FROM ranked WHERE m.id=ranked.id;

CREATE TABLE "InventoryPurchaseOrderCounter" (
  "tenantId" TEXT NOT NULL PRIMARY KEY,
  "nextSequence" INTEGER NOT NULL
);
INSERT INTO "InventoryPurchaseOrderCounter" ("tenantId", "nextSequence")
SELECT "tenantId", MAX("displaySequence")+1 FROM "InventoryPurchaseOrder" GROUP BY "tenantId";

CREATE UNIQUE INDEX "InventoryPurchaseOrder_tenantId_displaySequence_key" ON "InventoryPurchaseOrder"("tenantId", "displaySequence");
CREATE UNIQUE INDEX "InventoryPurchaseOrder_tenantId_parentOrderId_key" ON "InventoryPurchaseOrder"("tenantId", "parentOrderId");
CREATE UNIQUE INDEX "InventoryMovement_tenantId_sourceId_orderReturnSequence_key" ON "InventoryMovement"("tenantId", "sourceId", "orderReturnSequence");
