CREATE SEQUENCE "inventory_item_code_seq" AS BIGINT START WITH 100000;
ALTER TABLE "InventoryItem" ADD COLUMN "code" TEXT;
ALTER TABLE "InventoryItem" ADD COLUMN "identifierPairs" JSONB NOT NULL DEFAULT '[]';
ALTER TABLE "InventoryItem" ALTER COLUMN "code" SET DEFAULT (nextval('inventory_item_code_seq'::regclass))::text;
UPDATE "InventoryItem" SET "code" = (nextval('inventory_item_code_seq'::regclass))::text WHERE "code" IS NULL;
UPDATE "InventoryItem" SET "identifierPairs" = jsonb_build_array(jsonb_build_object('sku', "sku", 'barcode', "barcode"))
WHERE "sku" <> '' OR "barcode" <> '';
ALTER TABLE "InventoryItem" ALTER COLUMN "code" SET NOT NULL;
CREATE UNIQUE INDEX "InventoryItem_tenantId_code_key" ON "InventoryItem"("tenantId", "code");
