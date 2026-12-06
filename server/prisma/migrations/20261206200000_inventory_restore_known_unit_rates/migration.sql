-- Restore the documented accounting quantity lost during timeline unification.
-- Existing correct current card rates, distinct historical catalogs, quantities,
-- invoice money and physical movements are not overwritten.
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
    WHEN stock_unit IN ('г','мл') AND receipt_unit IN ('','шт.') THEN
      coalesce(measured,CASE WHEN card."packageQuantity">1 THEN card."packageQuantity" END)
    WHEN card."packageQuantity">0 THEN card."packageQuantity"
    WHEN measured>0 THEN measured
    WHEN stock_unit='шт.' AND receipt_unit IN ('','шт.') THEN 1
    ELSE NULL END;
  IF receipt_size>0 AND purchase>=0 THEN RETURN round(round(purchase,4)/receipt_size,4); END IF;
  RETURN NULL;
END $$;

-- Refresh only cards for which the current source provides a known unit rate
-- and the stored rate is missing or is provably the unconverted pack price.
WITH facts AS MATERIALIZED (
  SELECT i."id",i."baseUnitPrice",
    inventory_current_unit_cost(i) AS normalized,
    coalesce(inventory_catalog_purchase_price(o."listPrice",o."actualPrice",
      o."discountPercent",o."agreementPriced"),i."referencePrice") AS purchase
  FROM "InventoryItem" i
  LEFT JOIN "InventorySupplierOffer" o ON o."tenantId"=i."tenantId"
    AND o."inventoryItemId"=i."id" AND o."offerId"=i."primaryOfferId" AND o."isActive"
  WHERE inventory_stock_unit_name(i."unit") IN ('г','мл')
    AND inventory_stock_unit_name(i."receiptUnit") IN ('','шт.')
)
UPDATE "InventoryItem" i SET "baseUnitPrice"=f.normalized
FROM facts f WHERE i."id"=f."id" AND f.normalized IS NOT NULL
  AND (f."baseUnitPrice" IS NULL OR
    (f."baseUnitPrice"=round(f.purchase,4) AND f.normalized<f."baseUnitPrice"));

-- The existing period writer is authoritative. Seed a missing initial
-- timeline from the already confirmed card, never from a guessed pack size.
SELECT inventory_store_current_cost_period(i) FROM "InventoryItem" i
WHERE i."baseUnitPrice" IS NOT NULL AND NOT EXISTS (
  SELECT 1 FROM "InventoryUnitCostPeriod" p
  WHERE p."tenantId"=i."tenantId" AND p."inventoryItemId"=i."id"
    AND p."unitCost" IS NOT NULL);

-- Repair a stale initial manual period or the current catalog's period only
-- where its rate is exactly today's unconverted pack price and today's
-- independently stored rate agrees with the existing normalization formula.
-- Other historical catalog versions remain untouched.
WITH current_facts AS MATERIALIZED (
  SELECT i."id",i."tenantId",i."baseUnitPrice",a."priceListId" AS source_id,
    coalesce(inventory_catalog_purchase_price(o."listPrice",o."actualPrice",
      o."discountPercent",o."agreementPriced"),i."referencePrice") AS purchase
  FROM "InventoryItem" i
  LEFT JOIN "InventorySupplierOffer" o ON o."tenantId"=i."tenantId"
    AND o."inventoryItemId"=i."id" AND o."offerId"=i."primaryOfferId" AND o."isActive"
  LEFT JOIN "InventoryCounterpartyCatalogItem" a ON a."id"=o."catalogItemId"
    AND a."tenantId"=i."tenantId"
  WHERE inventory_stock_unit_name(i."unit") IN ('г','мл')
    AND inventory_stock_unit_name(i."receiptUnit") IN ('','шт.')
    AND i."baseUnitPrice" IS NOT NULL
    AND i."baseUnitPrice"=inventory_current_unit_cost(i)
)
UPDATE "InventoryUnitCostPeriod" p SET "unitCost"=f."baseUnitPrice"
FROM current_facts f WHERE p."tenantId"=f."tenantId" AND p."inventoryItemId"=f."id"
  AND p."catalogId" IS NOT DISTINCT FROM f.source_id
  AND p."unitCost"=round(f.purchase,4) AND f."baseUnitPrice"<p."unitCost";
COMMIT;
