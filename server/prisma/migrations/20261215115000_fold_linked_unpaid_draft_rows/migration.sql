BEGIN;

-- Storage migration only. Retain the exact discarded document and its row
-- keys as a private checkpoint; it is not an order or a statistical event.
CREATE TABLE IF NOT EXISTS "InventoryDraftListMigrationCheckpoint" (
  "tenantId" TEXT NOT NULL,
  "formerOrderId" TEXT NOT NULL,
  "orderId" TEXT NOT NULL,
  "document" JSONB NOT NULL,
  "lines" JSONB NOT NULL,
  PRIMARY KEY ("tenantId","formerOrderId")
);

CREATE TEMP TABLE draft_order_pairs ON COMMIT DROP AS
SELECT src.id AS source_pk, src."orderId" AS source_id, dst.id AS child_pk,
       dst."orderId" AS child_id, src."tenantId" AS tenant,
       COALESCE((SELECT MAX(l.position)+1 FROM "InventoryPurchaseOrderLine" l WHERE l."purchaseOrderId"=src.id),0) AS next_position
FROM "InventoryPurchaseOrder" src
JOIN "InventoryPurchaseOrder" dst ON dst."tenantId"=src."tenantId" AND dst."parentOrderId"=src."orderId"
WHERE src."parentOrderId" IS NULL AND src.supplier=dst.supplier
  AND src.status='formed' AND dst.status='formed'
  AND src."paidAt" IS NULL AND dst."paidAt" IS NULL
  AND src."receivedAt" IS NULL AND dst."receivedAt" IS NULL
  AND src."financeOperationId"='' AND dst."financeOperationId"=''
  AND src."receiptMovementId"='' AND dst."receiptMovementId"=''
  AND length(concat_ws(E'\n',NULLIF(src.note,''),NULLIF(dst.note,'')))<=4096
  AND NOT EXISTS (SELECT 1 FROM "InventoryPurchaseOrder" grandchild
                  WHERE grandchild."tenantId"=dst."tenantId" AND grandchild."parentOrderId"=dst."orderId")
  AND NOT EXISTS (SELECT 1 FROM "FinanceOperation" f
                  WHERE f."tenantId"=dst."tenantId" AND f."sourceType"='inventory-purchase-order' AND f."sourceId"=dst."orderId")
  AND NOT EXISTS (SELECT 1 FROM "InventoryMovement" m WHERE m."tenantId"=dst."tenantId" AND m."sourceId"=dst."orderId")
  AND NOT EXISTS (SELECT 1 FROM "InventorySupplierClaim" q WHERE q."tenantId"=dst."tenantId" AND q."orderId" IN (src."orderId",dst."orderId"))
  AND NOT EXISTS (SELECT 1 FROM "InventoryPurchaseOrderLine" a
                  JOIN "InventoryPurchaseOrderLine" b ON b."purchaseOrderId"=dst.id
                   AND a."itemId"=b."itemId" AND a."offerId"=b."offerId"
                  WHERE a."purchaseOrderId"=src.id);

INSERT INTO "InventoryDraftListMigrationCheckpoint" ("tenantId","formerOrderId","orderId","document","lines")
SELECT p.tenant,p.child_id,p.source_id,to_jsonb(dst),
       COALESCE((SELECT jsonb_agg(to_jsonb(l) ORDER BY l.position, l.id)
                 FROM "InventoryPurchaseOrderLine" l WHERE l."purchaseOrderId"=dst.id),'[]'::jsonb)
FROM draft_order_pairs p JOIN "InventoryPurchaseOrder" dst ON dst.id=p.child_pk;

UPDATE "InventoryPurchaseOrderLine" l
SET "purchaseOrderId"=p.source_pk, "availability"='deferred', position=p.next_position+l.position
FROM draft_order_pairs p WHERE l."purchaseOrderId"=p.child_pk AND l."tenantId"=p.tenant;

UPDATE "InventoryPurchaseOrder" src
SET note=concat_ws(E'\n',NULLIF(src.note,''),NULLIF(dst.note,'')), "updatedAt"=clock_timestamp()
FROM draft_order_pairs p JOIN "InventoryPurchaseOrder" dst ON dst.id=p.child_pk
WHERE src.id=p.source_pk;

DELETE FROM "InventoryPurchaseOrder" dst USING draft_order_pairs p WHERE dst.id=p.child_pk;

COMMIT;
