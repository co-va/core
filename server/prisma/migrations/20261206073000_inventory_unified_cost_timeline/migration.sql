-- Make the existing per-item timeline authoritative, with price-source dates.
-- No mutation of records, quantities, movements, lot allocations or cash data.
BEGIN;
CREATE OR REPLACE FUNCTION inventory_catalog_unit_rate(card "InventoryItem", purchase NUMERIC, supplied_units NUMERIC)
RETURNS NUMERIC LANGUAGE plpgsql IMMUTABLE AS $$
DECLARE
  stock_unit TEXT := inventory_stock_unit_name(card."unit");
  nominal_unit TEXT := inventory_stock_unit_name(card."nominalUnit");
  receipt_unit TEXT := inventory_stock_unit_name(card."receiptUnit");
  measured NUMERIC;
  receipt_size NUMERIC;
BEGIN
  measured := CASE
    WHEN stock_unit='г' AND card."grossWeight">coalesce(card."tareWeight",0)
      THEN card."grossWeight"-coalesce(card."tareWeight",0)
    WHEN stock_unit<>'' AND nominal_unit=stock_unit AND card."nominalQuantity">0
      THEN card."nominalQuantity"
    ELSE NULL END;
  receipt_size := CASE
    -- A legacy 1 on a measured item means one physical container, not one gram.
    WHEN supplied_units>0 AND NOT (stock_unit IN ('г','мл') AND receipt_unit IN ('','шт.') AND supplied_units=1)
      THEN supplied_units
    WHEN stock_unit IN ('г','мл') AND receipt_unit IN ('','шт.') THEN measured
    WHEN card."packageQuantity">0 THEN card."packageQuantity"
    WHEN measured>0 THEN measured
    WHEN stock_unit='шт.' AND receipt_unit IN ('','шт.') THEN 1
    ELSE NULL END;
  IF receipt_size>0 AND purchase>=0 THEN RETURN round(round(purchase,4)/receipt_size,4); END IF;
  RETURN NULL;
END $$;

CREATE OR REPLACE FUNCTION inventory_store_current_cost_period(card "InventoryItem")
RETURNS VOID LANGUAGE plpgsql AS $$
DECLARE source_id TEXT;
  start_day DATE;
BEGIN
  -- An incomplete quote is not a new price period.
  IF card."baseUnitPrice" IS NULL THEN RETURN; END IF;
  SELECT article."priceListId", version."effectiveFrom" INTO source_id,start_day
  FROM "InventorySupplierOffer" offer
  JOIN "InventoryCounterpartyCatalogItem" article
    ON article."id"=offer."catalogItemId" AND article."tenantId"=offer."tenantId"
  JOIN "InventoryCounterpartyPriceList" version
    ON version."id"=article."priceListId" AND version."tenantId"=article."tenantId"
  WHERE offer."tenantId"=card."tenantId" AND offer."inventoryItemId"=card."id"
    AND offer."offerId"=card."primaryOfferId" AND offer."isActive"
    AND NOT version."historicalOnly";
  IF source_id IS NULL THEN
    -- Manual/reference price is a single initial price until a catalog exists.
    -- Physical receipts must not introduce new dated catalog periods.
    IF EXISTS (SELECT 1 FROM "InventoryUnitCostPeriod"
      WHERE "tenantId"=card."tenantId" AND "inventoryItemId"=card."id" AND "catalogId" IS NOT NULL AND "unitCost" IS NOT NULL)
      THEN RETURN; END IF;
    SELECT min("effectiveFrom") INTO start_day FROM "InventoryUnitCostPeriod"
      WHERE "tenantId"=card."tenantId" AND "inventoryItemId"=card."id" AND "catalogId" IS NULL;
    start_day:=coalesce(start_day,CURRENT_DATE);
  END IF;
  INSERT INTO "InventoryUnitCostPeriod" ("id","tenantId","inventoryItemId","effectiveFrom","unitCost","catalogId")
  VALUES (md5(card."id"||':'||start_day::text),card."tenantId",card."id",start_day,card."baseUnitPrice",source_id)
  ON CONFLICT ("tenantId","inventoryItemId","effectiveFrom")
  DO UPDATE SET "unitCost"=EXCLUDED."unitCost","catalogId"=EXCLUDED."catalogId";
END $$;

-- Existing current price is normalized once with the corrected formula.
-- Re-anchor each current catalog's saved rate at its actual effective date.
-- Remove only synthetic duplicate boundaries for that same catalog version,
-- not distinct catalog versions or any historical movement amounts.
DO $$ DECLARE card "InventoryItem"%ROWTYPE; BEGIN
  FOR card IN SELECT * FROM "InventoryItem" LOOP
    UPDATE "InventoryItem" AS current_card SET "baseUnitPrice"=inventory_current_unit_cost(current_card)
      WHERE current_card."id"=card."id"
      AND current_card."baseUnitPrice" IS DISTINCT FROM inventory_current_unit_cost(current_card);
    SELECT * INTO card FROM "InventoryItem" WHERE "id"=card."id";
    PERFORM inventory_store_current_cost_period(card);
  END LOOP;
END $$;
DELETE FROM "InventoryUnitCostPeriod" duplicate
USING "InventoryCounterpartyPriceList" version, "InventoryUnitCostPeriod" canonical
WHERE duplicate."catalogId"=version."id" AND duplicate."tenantId"=version."tenantId"
  AND canonical."catalogId"=version."id" AND canonical."tenantId"=duplicate."tenantId"
  AND canonical."inventoryItemId"=duplicate."inventoryItemId"
  AND canonical."effectiveFrom"=version."effectiveFrom"
  AND canonical."unitCost" IS NOT NULL AND duplicate."effectiveFrom"<>canonical."effectiveFrom";
COMMIT;
