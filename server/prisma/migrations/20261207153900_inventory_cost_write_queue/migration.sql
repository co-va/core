BEGIN;
CREATE TABLE "InventoryCostRefresh" (
  "tenantId" TEXT NOT NULL,
  "inventoryItemId" TEXT NOT NULL,
  "generation" INTEGER NOT NULL DEFAULT 1,
  "queuedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY ("tenantId","inventoryItemId")
);
CREATE INDEX "InventoryCostRefresh_tenantId_queuedAt_idx" ON "InventoryCostRefresh"("tenantId","queuedAt");

-- Existing triggers now preserve invalidation facts only. No amount or
-- effective date is selected in SQL.
CREATE OR REPLACE FUNCTION inventory_refresh_record_costs(account_id TEXT,item_id TEXT)
RETURNS VOID LANGUAGE sql AS $$
  INSERT INTO "InventoryCostRefresh" ("tenantId","inventoryItemId") VALUES (account_id,item_id)
  ON CONFLICT ("tenantId","inventoryItemId") DO UPDATE SET
    "generation"="InventoryCostRefresh"."generation"+1,"queuedAt"=CURRENT_TIMESTAMP
$$;
CREATE OR REPLACE FUNCTION inventory_store_current_cost_period(card "InventoryItem")
RETURNS VOID LANGUAGE sql AS $$
  SELECT inventory_refresh_record_costs(card."tenantId",card.id)
$$;
CREATE OR REPLACE FUNCTION inventory_materialize_rescheduled_record_cost()
RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
  IF NEW."data"->>'date' IS NOT DISTINCT FROM OLD."data"->>'date' THEN RETURN NULL; END IF;
  PERFORM inventory_refresh_record_costs(NEW."tenantId", affected.id)
    FROM (SELECT DISTINCT line."inventoryItemId" AS id
      FROM "InventoryMovementLine" line JOIN "InventoryMovement" movement
        ON movement.id=line."inventoryMovementId" AND movement."tenantId"=line."tenantId"
      WHERE line."tenantId"=NEW."tenantId" AND movement."recordId"=NEW."recordId"
        AND (movement.kind='CONSUMPTION' OR (movement.kind='CORRECTION' AND movement."sourceType"='record-consumption'))) affected;
  RETURN NULL;
END $$;
COMMIT;
