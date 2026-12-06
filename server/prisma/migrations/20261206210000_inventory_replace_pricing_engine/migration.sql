-- Replace the active pricing engine, not another repair layer.
-- Keep original price lists, supplier offers, records and physical quantities.
-- InventoryUnitCostPeriod is a derived, normalized timeline; baseUnitPrice
-- is only its latest-rate compatibility projection.
BEGIN;

DROP TRIGGER inventory_card_unit_cost ON "InventoryItem";
DROP FUNCTION inventory_refresh_card_unit_cost();
DROP TRIGGER inventory_offer_unit_cost ON "InventorySupplierOffer";
DROP TRIGGER inventory_materialized_record_cost ON "InventoryUnitCostPeriod";
DROP FUNCTION inventory_materialize_changed_cost_period();
DROP FUNCTION inventory_refresh_record_cost_interval(TEXT,TEXT,DATE);

CREATE OR REPLACE FUNCTION inventory_stock_unit_name(value TEXT)
RETURNS TEXT LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE
    WHEN lower(trim(coalesce(value,''))) IN ('г','гр','гр.','грамм','граммы','граммов') THEN 'г'
    WHEN lower(trim(coalesce(value,''))) IN ('мл','миллилитр','миллилитры','миллилитров') THEN 'мл'
    WHEN lower(trim(coalesce(value,''))) IN ('шт','шт.','штука','штуки','штук') THEN 'шт.'
    WHEN lower(trim(coalesce(value,''))) IN ('уп','уп.','упаковка','упаковки','упаковок','пачка','пачки') THEN 'уп.'
    ELSE lower(trim(coalesce(value,''))) END
$$;

-- Purchase price is for the receipt unit. The card defines its contents.
-- Supplier nominal quantity is never allowed to override known net contents.
CREATE OR REPLACE FUNCTION inventory_catalog_unit_rate(card "InventoryItem", purchase NUMERIC, supplied_units NUMERIC)
RETURNS NUMERIC LANGUAGE plpgsql IMMUTABLE AS $$
DECLARE
  stock TEXT := inventory_stock_unit_name(card."unit");
  receipt TEXT := inventory_stock_unit_name(card."receiptUnit");
  nominal TEXT := inventory_stock_unit_name(card."nominalUnit");
  contents NUMERIC;
  divisor NUMERIC;
BEGIN
  IF purchase IS NULL OR purchase<0 THEN RETURN NULL; END IF;
  IF receipt='' THEN
    receipt:=CASE WHEN stock='уп.' THEN 'уп.' ELSE 'шт.' END;
  END IF;
  contents:=CASE
    WHEN stock='г' AND card."grossWeight">0 THEN
      nullif(card."grossWeight"-coalesce(card."tareWeight",0),0)
    WHEN stock=nominal AND card."nominalQuantity">0 THEN card."nominalQuantity"
    ELSE NULL END;
  divisor:=CASE
    WHEN receipt='шт.' AND stock='шт.' THEN 1
    WHEN receipt='шт.' AND stock IN ('г','мл') THEN
      coalesce(contents,CASE WHEN card."packageQuantity">1 THEN card."packageQuantity" END,
                        CASE WHEN supplied_units>1 THEN supplied_units END)
    WHEN receipt='уп.' AND stock='уп.' THEN 1
    WHEN receipt='уп.' THEN coalesce(
      CASE WHEN card."packageQuantity">0 THEN card."packageQuantity" END,
      CASE WHEN supplied_units>0 THEN supplied_units END)
    ELSE coalesce(contents,
      CASE WHEN supplied_units>0 THEN supplied_units END,
      CASE WHEN card."packageQuantity">0 THEN card."packageQuantity" END)
  END;
  IF divisor>0 THEN RETURN round(purchase/divisor,4); END IF;
  RETURN NULL;
END $$;

-- One dated selection used for current card, quote, posting and saved costs.
-- effectiveTo is exclusive. The earliest known price extends backwards.
CREATE FUNCTION inventory_cost_period_at(account_id TEXT,item_id TEXT,expense_day DATE)
RETURNS TABLE("effectiveFrom" DATE,"effectiveTo" DATE,"unitCost" NUMERIC,"catalogId" TEXT)
LANGUAGE sql STABLE AS $$
  SELECT chosen."effectiveFrom",
    (SELECT min(next."effectiveFrom") FROM "InventoryUnitCostPeriod" next
      WHERE next."tenantId"=account_id AND next."inventoryItemId"=item_id
        AND next."unitCost" IS NOT NULL AND next."effectiveFrom">chosen."effectiveFrom"),
    chosen."unitCost",chosen."catalogId"
  FROM (
    SELECT p."effectiveFrom",p."unitCost",p."catalogId"
    FROM "InventoryUnitCostPeriod" p
    WHERE p."tenantId"=account_id AND p."inventoryItemId"=item_id AND p."unitCost" IS NOT NULL
    ORDER BY (p."effectiveFrom"<=expense_day) DESC,
      CASE WHEN p."effectiveFrom"<=expense_day THEN p."effectiveFrom" END DESC NULLS LAST,
      p."effectiveFrom" ASC LIMIT 1
  ) chosen
$$;

CREATE OR REPLACE FUNCTION inventory_cost_rate_at(account_id TEXT,item_id TEXT,expense_day DATE)
RETURNS NUMERIC LANGUAGE sql STABLE AS $$
  SELECT p."unitCost" FROM inventory_cost_period_at(account_id,item_id,expense_day) p
$$;

-- Existing name retained solely for old callers; it no longer computes a
-- different price from the current offer.
CREATE OR REPLACE FUNCTION inventory_current_unit_cost(card "InventoryItem")
RETURNS NUMERIC LANGUAGE sql STABLE AS $$
  SELECT inventory_cost_rate_at(card."tenantId",card."id",CURRENT_DATE)
$$;

-- Refresh only record-consumption money when the source timeline changes.
-- Acquisition prices, invoices, lots, payments and physical quantities are untouched.
CREATE FUNCTION inventory_refresh_record_costs(account_id TEXT,item_id TEXT)
RETURNS VOID LANGUAGE sql AS $$
  WITH affected AS MATERIALIZED (
    SELECT line."id",line."quantity",inventory_cost_rate_at(account_id,item_id,
      CASE WHEN coalesce(record."data"->>'date','') ~ '^\d{4}-\d{2}-\d{2}$'
        THEN (record."data"->>'date')::date ELSE movement."occurredAt"::date END) AS rate
    FROM "InventoryMovementLine" line
    JOIN "InventoryMovement" movement ON movement."id"=line."inventoryMovementId"
      AND movement."tenantId"=line."tenantId"
    LEFT JOIN "BusinessRecord" record ON record."tenantId"=movement."tenantId"
      AND record."recordId"=coalesce(nullif(movement."recordId",''),
        CASE WHEN movement."sourceType"='record-consumption' THEN nullif(movement."sourceId",'') END)
    WHERE line."tenantId"=account_id AND line."inventoryItemId"=item_id
      AND movement."status"='completed'
      AND (movement."recordId"<>'' OR (movement."sourceType"='record-consumption' AND movement."sourceId"<>''))
      AND ((movement."kind"='CONSUMPTION' AND line."direction"='OUT')
        OR (movement."kind"='CORRECTION' AND movement."sourceType"='record-consumption'))
  )
  UPDATE "InventoryMovementLine" line
    SET "unitCost"=coalesce(a.rate,0),"amount"=round(a."quantity"*coalesce(a.rate,0),4),
        "costKnown"=(a.rate IS NOT NULL)
    FROM affected a WHERE line."id"=a."id"
      AND (line."unitCost",line."amount",line."costKnown") IS DISTINCT FROM
        (coalesce(a.rate,0),round(a."quantity"*coalesce(a.rate,0),4),a.rate IS NOT NULL)
$$;

-- Replace the old incremental writer. Source price facts are normalized
-- once per affected item, ordered by effective date, and compressed into
-- consecutive price changes. Never read an old derived rate as price input.
CREATE OR REPLACE FUNCTION inventory_store_current_cost_period(card "InventoryItem")
RETURNS VOID LANGUAGE plpgsql AS $$
DECLARE
  current_card "InventoryItem"%ROWTYPE;
  primary_offer "InventorySupplierOffer"%ROWTYPE;
  linked "InventoryCounterpartyCatalogItem"%ROWTYPE;
  desired JSONB;
  manual_rate NUMERIC;
  manual_day DATE;
  changed INTEGER;
  inserted INTEGER;
BEGIN
  SELECT * INTO current_card FROM "InventoryItem"
    WHERE "tenantId"=card."tenantId" AND "id"=card."id" FOR UPDATE;
  IF NOT FOUND THEN RETURN; END IF;
  SELECT * INTO primary_offer FROM "InventorySupplierOffer"
    WHERE "tenantId"=current_card."tenantId" AND "inventoryItemId"=current_card."id"
      AND "offerId"=current_card."primaryOfferId" AND "isActive";
  SELECT * INTO linked FROM "InventoryCounterpartyCatalogItem"
    WHERE "tenantId"=current_card."tenantId" AND "id"=primary_offer."catalogItemId";

  manual_rate:=inventory_catalog_unit_rate(current_card,coalesce(
    inventory_catalog_purchase_price(primary_offer."listPrice",primary_offer."actualPrice",
      primary_offer."discountPercent",primary_offer."agreementPriced"),current_card."referencePrice"),
    primary_offer."unitsPerOffer");
  SELECT coalesce(min(p."effectiveFrom"),CURRENT_DATE) INTO manual_day
    FROM "InventoryUnitCostPeriod" p
    WHERE p."tenantId"=current_card."tenantId" AND p."inventoryItemId"=current_card."id"
      AND p."catalogId" IS NULL;

  WITH versions AS (
    SELECT v.*, EXISTS(SELECT 1 FROM "InventoryUnitCostPeriod" p
      WHERE p."tenantId"=current_card."tenantId" AND p."inventoryItemId"=current_card."id"
        AND p."catalogId"=v."id") AS previously_linked
    FROM "InventoryCounterpartyPriceList" v
    WHERE v."tenantId"=current_card."tenantId" AND v."parserStatus"='READY'
      AND ((linked."id" IS NOT NULL AND v."counterpartyId"=primary_offer."counterpartyId")
        OR v."id"=linked."priceListId"
        OR EXISTS(SELECT 1 FROM "InventoryUnitCostPeriod" p
          WHERE p."tenantId"=current_card."tenantId" AND p."inventoryItemId"=current_card."id"
            AND p."catalogId"=v."id"))
  ), matched AS (
    SELECT v."id" AS catalog_id,v."effectiveFrom" AS day,v."revision",
      v."counterpartyId"=primary_offer."counterpartyId" AS primary_supplier,
      article."id"=linked."id" AS exact_link,
      inventory_catalog_unit_rate(current_card,
        CASE WHEN article."id"=linked."id" THEN
          coalesce(inventory_catalog_purchase_price(primary_offer."listPrice",primary_offer."actualPrice",
            primary_offer."discountPercent",primary_offer."agreementPriced"),
            inventory_catalog_purchase_price(article."listPrice",article."actualPrice",article."discountPercent",FALSE))
        ELSE inventory_catalog_purchase_price(article."listPrice",article."actualPrice",article."discountPercent",FALSE) END,
        CASE WHEN article."id"=linked."id" THEN primary_offer."unitsPerOffer"
          WHEN inventory_stock_unit_name(article."unit")=inventory_stock_unit_name(current_card."unit")
            THEN article."packageQuantity" END) AS rate,
      count(*) OVER(PARTITION BY v."id") AS matches
    FROM versions v
    JOIN "InventoryCounterpartyCatalogItem" article ON article."tenantId"=v."tenantId"
      AND article."priceListId"=v."id"
    WHERE article."id"=linked."id"
      OR (
        v."id" IS DISTINCT FROM linked."priceListId"
        AND (
          (v."counterpartyId"=primary_offer."counterpartyId" AND linked."id" IS NOT NULL
            AND (trim(linked."supplierSku")='' OR trim(article."supplierSku")=''
              OR lower(trim(linked."supplierSku"))=lower(trim(article."supplierSku")))
            AND (trim(linked."barcode")='' OR trim(article."barcode")=''
              OR lower(trim(linked."barcode"))=lower(trim(article."barcode")))
            AND ((trim(linked."supplierSku")<>'' AND lower(trim(linked."supplierSku"))=lower(trim(article."supplierSku")))
              OR (trim(linked."barcode")<>'' AND lower(trim(linked."barcode"))=lower(trim(article."barcode")))))
          OR (v.previously_linked AND EXISTS (
            SELECT 1 FROM jsonb_array_elements(
              CASE WHEN jsonb_typeof(current_card."identifierPairs")='array' THEN current_card."identifierPairs"
                   ELSE '[]'::jsonb END
                || jsonb_build_array(jsonb_build_object('sku',current_card."sku",'barcode',current_card."barcode"))
            ) pair
            WHERE (coalesce(trim(pair->>'sku'),'')='' OR trim(article."supplierSku")=''
              OR lower(trim(pair->>'sku'))=lower(trim(article."supplierSku")))
              AND (coalesce(trim(pair->>'barcode'),'')='' OR trim(article."barcode")=''
              OR lower(trim(pair->>'barcode'))=lower(trim(article."barcode")))
              AND ((coalesce(trim(pair->>'sku'),'')<>'' AND lower(trim(pair->>'sku'))=lower(trim(article."supplierSku")))
                OR (coalesce(trim(pair->>'barcode'),'')<>'' AND lower(trim(pair->>'barcode'))=lower(trim(article."barcode"))))
          ))
        )
      )
  ), facts AS (
    SELECT day,catalog_id,rate,"revision",primary_supplier
    FROM matched WHERE (exact_link OR matches=1) AND rate IS NOT NULL
    UNION ALL
    SELECT manual_day,NULL::TEXT,manual_rate,0,TRUE
    WHERE manual_rate IS NOT NULL AND
      (linked."id" IS NULL OR NOT EXISTS(SELECT 1 FROM matched WHERE (exact_link OR matches=1) AND rate IS NOT NULL))
  ), dated AS (
    SELECT DISTINCT ON(day) day,catalog_id,rate
    FROM facts ORDER BY day,primary_supplier DESC NULLS LAST,"revision" DESC,catalog_id DESC NULLS LAST
  ), changes AS (
    SELECT day,catalog_id,rate,lag(rate) OVER(ORDER BY day) AS previous_rate FROM dated
  )
  SELECT coalesce(jsonb_agg(jsonb_build_object('day',day,'catalog',catalog_id,'rate',rate)),'[]'::jsonb)
    INTO desired FROM changes WHERE rate IS DISTINCT FROM previous_rate;

  DELETE FROM "InventoryUnitCostPeriod" p
    WHERE p."tenantId"=current_card."tenantId" AND p."inventoryItemId"=current_card."id"
      AND NOT EXISTS(SELECT 1 FROM jsonb_array_elements(desired) d WHERE (d->>'day')::DATE=p."effectiveFrom");
  GET DIAGNOSTICS changed=ROW_COUNT;
  INSERT INTO "InventoryUnitCostPeriod" ("id","tenantId","inventoryItemId","effectiveFrom","unitCost","catalogId")
    SELECT md5(current_card."id"||':'||(d->>'day')),current_card."tenantId",current_card."id",
      (d->>'day')::DATE,(d->>'rate')::NUMERIC,d->>'catalog'
    FROM jsonb_array_elements(desired) d
    ON CONFLICT ("tenantId","inventoryItemId","effectiveFrom") DO UPDATE SET
      "unitCost"=EXCLUDED."unitCost","catalogId"=EXCLUDED."catalogId"
    WHERE ("InventoryUnitCostPeriod"."unitCost","InventoryUnitCostPeriod"."catalogId")
      IS DISTINCT FROM (EXCLUDED."unitCost",EXCLUDED."catalogId");
  GET DIAGNOSTICS inserted=ROW_COUNT;
  UPDATE "InventoryItem" i SET "baseUnitPrice"=inventory_cost_rate_at(i."tenantId",i."id",CURRENT_DATE)
    WHERE i."id"=current_card."id" AND i."baseUnitPrice" IS DISTINCT FROM
      inventory_cost_rate_at(i."tenantId",i."id",CURRENT_DATE);
  IF changed+inserted>0 THEN
    PERFORM inventory_refresh_record_costs(current_card."tenantId",current_card."id");
  END IF;
END $$;

CREATE OR REPLACE FUNCTION inventory_capture_current_cost_period()
RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='UPDATE' THEN
    IF (NEW."unit",NEW."receiptUnit",NEW."nominalUnit",NEW."nominalQuantity",
      NEW."packageQuantity",NEW."grossWeight",NEW."tareWeight",NEW."referencePrice",
      NEW."primaryOfferId",NEW."sku",NEW."barcode",NEW."identifierPairs")
      IS NOT DISTINCT FROM
      (OLD."unit",OLD."receiptUnit",OLD."nominalUnit",OLD."nominalQuantity",
      OLD."packageQuantity",OLD."grossWeight",OLD."tareWeight",OLD."referencePrice",
      OLD."primaryOfferId",OLD."sku",OLD."barcode",OLD."identifierPairs")
    THEN RETURN NULL; END IF;
  END IF;
  PERFORM inventory_store_current_cost_period(NEW);
  RETURN NULL;
END $$;

CREATE OR REPLACE FUNCTION inventory_refresh_offer_unit_cost()
RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='UPDATE' THEN
    IF (NEW."tenantId",NEW."inventoryItemId",NEW."offerId",NEW."isActive",
      NEW."agreementPriced",NEW."listPrice",NEW."actualPrice",NEW."discountPercent",
      NEW."unitsPerOffer",NEW."catalogItemId",NEW."counterpartyId")
      IS NOT DISTINCT FROM
      (OLD."tenantId",OLD."inventoryItemId",OLD."offerId",OLD."isActive",
      OLD."agreementPriced",OLD."listPrice",OLD."actualPrice",OLD."discountPercent",
      OLD."unitsPerOffer",OLD."catalogItemId",OLD."counterpartyId") THEN RETURN NULL; END IF;
  END IF;
  IF TG_OP<>'DELETE' THEN
    PERFORM inventory_store_current_cost_period(i) FROM "InventoryItem" i
      WHERE i."tenantId"=NEW."tenantId" AND i."id"=NEW."inventoryItemId"
        AND i."primaryOfferId"=NEW."offerId";
  END IF;
  IF TG_OP='DELETE' OR (TG_OP='UPDATE' AND
    (OLD."tenantId",OLD."inventoryItemId",OLD."offerId") IS DISTINCT FROM
    (NEW."tenantId",NEW."inventoryItemId",NEW."offerId")) THEN
    PERFORM inventory_store_current_cost_period(i) FROM "InventoryItem" i
      WHERE i."tenantId"=OLD."tenantId" AND i."id"=OLD."inventoryItemId"
        AND i."primaryOfferId"=OLD."offerId";
  END IF;
  RETURN NULL;
END $$;
CREATE TRIGGER inventory_offer_unit_cost AFTER INSERT OR UPDATE OF
  "tenantId","inventoryItemId","offerId","isActive","agreementPriced","listPrice","actualPrice",
  "discountPercent","unitsPerOffer","catalogItemId","counterpartyId" OR DELETE
ON "InventorySupplierOffer" FOR EACH ROW EXECUTE FUNCTION inventory_refresh_offer_unit_cost();

-- Catalog import and explicit date correction invoke the same writer.
CREATE OR REPLACE FUNCTION inventory_capture_catalog_periods(account_id TEXT,list_id TEXT,target_item_id TEXT DEFAULT NULL)
RETURNS VOID LANGUAGE sql AS $$
  SELECT inventory_store_current_cost_period(i) FROM "InventoryItem" i
  WHERE i."tenantId"=account_id AND (target_item_id IS NULL OR i."id"=target_item_id)
    AND (EXISTS(SELECT 1 FROM "InventorySupplierOffer" offer
      JOIN "InventoryCounterpartyPriceList" v ON v."tenantId"=offer."tenantId"
        AND v."counterpartyId"=offer."counterpartyId"
      WHERE offer."tenantId"=account_id AND offer."inventoryItemId"=i."id"
        AND offer."offerId"=i."primaryOfferId" AND offer."isActive"
        AND offer."catalogItemId" IS NOT NULL AND v."id"=list_id AND v."parserStatus"='READY')
      OR EXISTS(SELECT 1 FROM "InventoryUnitCostPeriod" p
        WHERE p."tenantId"=account_id AND p."inventoryItemId"=i."id" AND p."catalogId"=list_id))
  ORDER BY i."id"
$$;

CREATE OR REPLACE FUNCTION inventory_capture_item_catalog_periods(account_id TEXT,item_id TEXT)
RETURNS VOID LANGUAGE sql AS $$
  SELECT inventory_store_current_cost_period(i) FROM "InventoryItem" i
    WHERE i."tenantId"=account_id AND i."id"=item_id
$$;

-- Rebuild the existing derived data from original business facts once.
-- Do not reuse the incorrect historical unit rates as inputs.
DO $$ DECLARE item "InventoryItem"%ROWTYPE; BEGIN
  FOR item IN SELECT * FROM "InventoryItem" ORDER BY "tenantId","id" LOOP
    PERFORM inventory_store_current_cost_period(item);
    -- A stale saved amount may predate a correct timeline. This final
    -- deployment-only pass updates it if and only if it differs.
    PERFORM inventory_refresh_record_costs(item."tenantId",item."id");
  END LOOP;
END $$;
COMMIT;
