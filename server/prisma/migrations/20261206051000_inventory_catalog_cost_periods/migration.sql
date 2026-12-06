-- Effective catalog dates and saved unit rates; never rewrite existing movement money.
BEGIN;
ALTER TABLE "InventoryCounterpartyPriceList"
  ADD COLUMN "effectiveFrom" DATE,
  ADD COLUMN "historicalOnly" BOOLEAN NOT NULL DEFAULT FALSE;
UPDATE "InventoryCounterpartyPriceList" SET "effectiveFrom" = "createdAt"::date;
ALTER TABLE "InventoryCounterpartyPriceList" ALTER COLUMN "effectiveFrom" SET DEFAULT CURRENT_DATE,
  ALTER COLUMN "effectiveFrom" SET NOT NULL;

CREATE TABLE "InventoryUnitCostPeriod" (
  "id" TEXT PRIMARY KEY,
  "tenantId" TEXT NOT NULL,
  "inventoryItemId" TEXT NOT NULL,
  "effectiveFrom" DATE NOT NULL,
  "unitCost" DECIMAL(14,4),
  "catalogId" TEXT,
  CONSTRAINT "InventoryUnitCostPeriod_inventoryItemId_fkey" FOREIGN KEY ("inventoryItemId")
    REFERENCES "InventoryItem"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "InventoryUnitCostPeriod_item_date_key" UNIQUE ("tenantId","inventoryItemId","effectiveFrom")
);

CREATE FUNCTION inventory_store_current_cost_period(card "InventoryItem")
RETURNS VOID LANGUAGE plpgsql AS $$
DECLARE source_id TEXT;
BEGIN
  SELECT article."priceListId" INTO source_id FROM "InventorySupplierOffer" offer
  JOIN "InventoryCounterpartyCatalogItem" article
    ON article."id" = offer."catalogItemId" AND article."tenantId" = offer."tenantId"
  WHERE offer."tenantId" = card."tenantId" AND offer."inventoryItemId" = card."id"
    AND offer."offerId" = card."primaryOfferId" AND offer."isActive";
  INSERT INTO "InventoryUnitCostPeriod" ("id","tenantId","inventoryItemId","effectiveFrom","unitCost","catalogId")
  VALUES (md5(card."id" || ':' || CURRENT_DATE::text),card."tenantId",card."id",CURRENT_DATE,card."baseUnitPrice",source_id)
  ON CONFLICT ("tenantId","inventoryItemId","effectiveFrom")
  DO UPDATE SET "unitCost"=EXCLUDED."unitCost", "catalogId"=EXCLUDED."catalogId";
END $$;

CREATE FUNCTION inventory_capture_current_cost_period()
RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF NEW."baseUnitPrice" IS NOT DISTINCT FROM OLD."baseUnitPrice"
      AND NEW."primaryOfferId" IS NOT DISTINCT FROM OLD."primaryOfferId" THEN RETURN NULL; END IF;
  END IF;
  PERFORM inventory_store_current_cost_period(NEW);
  RETURN NULL;
END $$;
CREATE TRIGGER inventory_card_cost_period
AFTER INSERT OR UPDATE ON "InventoryItem" FOR EACH ROW EXECUTE FUNCTION inventory_capture_current_cost_period();

-- Exact, non-conflicting article identity only. Historical prices never use today's supplier discount.
CREATE FUNCTION inventory_capture_catalog_periods(account_id TEXT, list_id TEXT, target_item_id TEXT DEFAULT NULL)
RETURNS VOID LANGUAGE plpgsql AS $$
DECLARE catalog "InventoryCounterpartyPriceList"%ROWTYPE;
BEGIN
  SELECT * INTO catalog FROM "InventoryCounterpartyPriceList"
  WHERE "tenantId"=account_id AND "id"=list_id AND "parserStatus"='READY';
  IF NOT FOUND THEN RETURN; END IF;
  IF catalog."effectiveFrom" >= CURRENT_DATE THEN
    IF NOT catalog."historicalOnly" THEN
      PERFORM inventory_store_current_cost_period(card) FROM "InventoryItem" card
      JOIN "InventorySupplierOffer" offer ON offer."tenantId"=card."tenantId"
        AND offer."inventoryItemId"=card."id" AND offer."offerId"=card."primaryOfferId" AND offer."isActive"
      JOIN "InventoryCounterpartyCatalogItem" article ON article."id"=offer."catalogItemId"
        AND article."tenantId"=account_id AND article."priceListId"=list_id
      WHERE card."tenantId"=account_id AND (target_item_id IS NULL OR card."id"=target_item_id);
    END IF;
    RETURN;
  END IF;
  WITH matched AS (
    SELECT card."id" AS item_id, oldrow."id" AS row_id,
      count(*) OVER (PARTITION BY card."id") AS matches,
      count(*) OVER (PARTITION BY oldrow."id") AS item_matches
    FROM "InventoryItem" card
    JOIN "InventorySupplierOffer" offer ON offer."tenantId"=card."tenantId"
      AND offer."inventoryItemId"=card."id" AND offer."offerId"=card."primaryOfferId"
      AND offer."isActive" AND offer."counterpartyId"=catalog."counterpartyId"
    JOIN "InventoryCounterpartyCatalogItem" known ON known."id"=offer."catalogItemId"
      AND known."tenantId"=account_id
    JOIN "InventoryCounterpartyCatalogItem" oldrow ON oldrow."tenantId"=account_id
      AND oldrow."priceListId"=list_id AND oldrow."excludedAt" IS NULL
      AND (
        (trim(known."supplierSku")<>'' AND lower(trim(known."supplierSku"))=lower(trim(oldrow."supplierSku")))
        OR (trim(known."barcode")<>'' AND lower(trim(known."barcode"))=lower(trim(oldrow."barcode")))
      )
      AND (trim(known."supplierSku")='' OR trim(oldrow."supplierSku")=''
        OR lower(trim(known."supplierSku"))=lower(trim(oldrow."supplierSku")))
      AND (trim(known."barcode")='' OR trim(oldrow."barcode")=''
        OR lower(trim(known."barcode"))=lower(trim(oldrow."barcode")))
    WHERE card."tenantId"=account_id
  )
  INSERT INTO "InventoryUnitCostPeriod" ("id","tenantId","inventoryItemId","effectiveFrom","unitCost","catalogId")
  SELECT md5(card."id" || ':' || catalog."effectiveFrom"::text),account_id,card."id",catalog."effectiveFrom",
    inventory_catalog_unit_rate(card, inventory_catalog_purchase_price(oldrow."listPrice",oldrow."actualPrice",
      oldrow."discountPercent",FALSE),
      CASE WHEN inventory_stock_unit_name(oldrow."unit")=inventory_stock_unit_name(card."unit")
        THEN oldrow."packageQuantity" ELSE NULL END), list_id
  FROM matched
  JOIN "InventoryItem" card ON card."id"=matched.item_id
  JOIN "InventoryCounterpartyCatalogItem" oldrow ON oldrow."id"=matched.row_id
  WHERE matches=1 AND item_matches=1 AND (target_item_id IS NULL OR card."id"=target_item_id)
    -- Skip already materialized periods BEFORE invoking the normalization formula.
    AND NOT EXISTS (SELECT 1 FROM "InventoryUnitCostPeriod" saved
      LEFT JOIN "InventoryCounterpartyPriceList" previous ON previous."id"=saved."catalogId"
        AND previous."tenantId"=account_id
      WHERE saved."tenantId"=account_id AND saved."inventoryItemId"=card."id"
        AND saved."effectiveFrom"=catalog."effectiveFrom"
        AND NOT coalesce(previous."counterpartyId"=catalog."counterpartyId"
          AND previous."revision"<catalog."revision",FALSE))
  ON CONFLICT ("tenantId","inventoryItemId","effectiveFrom") DO UPDATE
    SET "unitCost"=EXCLUDED."unitCost","catalogId"=EXCLUDED."catalogId"
    WHERE "InventoryUnitCostPeriod"."catalogId" IS NOT NULL
      AND "InventoryUnitCostPeriod"."catalogId"<>EXCLUDED."catalogId"
      AND EXISTS (SELECT 1 FROM "InventoryCounterpartyPriceList" previous
        WHERE previous."id"="InventoryUnitCostPeriod"."catalogId" AND previous."tenantId"=account_id
          AND previous."counterpartyId"=catalog."counterpartyId" AND previous."revision"<catalog."revision");
END $$;

CREATE FUNCTION inventory_capture_item_catalog_periods(account_id TEXT, item_id TEXT)
RETURNS VOID LANGUAGE plpgsql AS $$
DECLARE version_id TEXT;
BEGIN
  FOR version_id IN SELECT version."id" FROM "InventoryCounterpartyPriceList" version
    JOIN "InventorySupplierOffer" offer ON offer."tenantId"=account_id
      AND offer."counterpartyId"=version."counterpartyId" AND offer."inventoryItemId"=item_id AND offer."isActive"
    JOIN "InventoryItem" card ON card."id"=item_id AND card."tenantId"=account_id
      AND card."primaryOfferId"=offer."offerId"
    WHERE version."tenantId"=account_id AND version."parserStatus"='READY'
      AND version."effectiveFrom"<CURRENT_DATE
      AND NOT EXISTS (SELECT 1 FROM "InventoryUnitCostPeriod" saved
        LEFT JOIN "InventoryCounterpartyPriceList" previous ON previous."id"=saved."catalogId"
          AND previous."tenantId"=account_id
        WHERE saved."tenantId"=account_id AND saved."inventoryItemId"=item_id
          AND saved."effectiveFrom"=version."effectiveFrom"
          AND NOT coalesce(previous."counterpartyId"=version."counterpartyId"
            AND previous."revision"<version."revision",FALSE))
    ORDER BY version."effectiveFrom", version."revision"
  LOOP
    PERFORM inventory_capture_catalog_periods(account_id,version_id,item_id);
  END LOOP;
END $$;

-- Existing versions have only their upload date; do not invent older effective dates.
DO $$ DECLARE version RECORD; BEGIN
  FOR version IN SELECT "tenantId","id" FROM "InventoryCounterpartyPriceList"
    WHERE "parserStatus"='READY' AND "effectiveFrom"<CURRENT_DATE ORDER BY "effectiveFrom","revision"
  LOOP PERFORM inventory_capture_catalog_periods(version."tenantId",version."id"); END LOOP;
END $$;
DO $$ DECLARE card "InventoryItem"%ROWTYPE; BEGIN
  FOR card IN SELECT * FROM "InventoryItem" LOOP PERFORM inventory_store_current_cost_period(card); END LOOP;
END $$;
COMMIT;
