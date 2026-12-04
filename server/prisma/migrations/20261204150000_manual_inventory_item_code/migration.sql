-- Previous API did not accept manual codes. Remove generated labels only.
-- Preserve itemId, supplier offers, identifier pairs, orders and movements.
ALTER TABLE "InventoryItem" ALTER COLUMN "code" DROP DEFAULT;
ALTER TABLE "InventoryItem" ALTER COLUMN "code" DROP NOT NULL;
UPDATE "InventoryItem" SET "code" = NULL
WHERE "code" ~ '^[1-9][0-9]{5,}$'
  AND CASE WHEN "code" ~ '^[1-9][0-9]{5,}$' THEN "code"::numeric
    BETWEEN 100000 AND (SELECT last_value FROM "inventory_item_code_seq") ELSE false END;
DROP SEQUENCE "inventory_item_code_seq";
-- Existing unique tenantId/code index permits multiple NULLs.
