-- One stored current unit rate, maintained only when its input facts change.
-- No historical quantity, movement, allocation or money is deleted or rewritten.
BEGIN;
ALTER TABLE "InventoryItem" ADD COLUMN "baseUnitPrice" DECIMAL(14,4);

CREATE FUNCTION inventory_current_unit_cost(card "InventoryItem")
RETURNS NUMERIC LANGUAGE plpgsql AS $$
DECLARE
  quote "InventorySupplierOffer"%ROWTYPE;
  stock_unit TEXT := lower(trim(coalesce(card."unit", '')));
  nominal_unit TEXT := lower(trim(coalesce(card."nominalUnit", '')));
  receipt_unit TEXT := lower(trim(coalesce(card."receiptUnit", '')));
  receipt_size NUMERIC;
  purchase NUMERIC;
BEGIN
  IF stock_unit IN ('гр','гр.','грамм','граммы','граммов') THEN stock_unit := 'г'; END IF;
  IF nominal_unit IN ('гр','гр.','грамм','граммы','граммов') THEN nominal_unit := 'г'; END IF;
  IF stock_unit IN ('миллилитр','миллилитры','миллилитров') THEN stock_unit := 'мл'; END IF;
  IF nominal_unit IN ('миллилитр','миллилитры','миллилитров') THEN nominal_unit := 'мл'; END IF;
  IF stock_unit IN ('шт','штука','штуки','штук') THEN stock_unit := 'шт.'; END IF;
  IF nominal_unit IN ('шт','штука','штуки','штук') THEN nominal_unit := 'шт.'; END IF;
  IF receipt_unit IN ('шт','штука','штуки','штук') THEN receipt_unit := 'шт.'; END IF;

  receipt_size := CASE WHEN card."packageQuantity" > 0 THEN card."packageQuantity"
    WHEN stock_unit = 'г' AND card."grossWeight" > coalesce(card."tareWeight", 0)
      THEN card."grossWeight" - coalesce(card."tareWeight", 0)
    WHEN stock_unit <> '' AND nominal_unit = stock_unit AND card."nominalQuantity" > 0
      THEN card."nominalQuantity"
    WHEN stock_unit = 'шт.' AND receipt_unit IN ('', 'шт.') THEN 1
    ELSE NULL END;

  IF card."primaryOfferId" IS NOT NULL THEN
    SELECT * INTO quote FROM "InventorySupplierOffer"
    WHERE "tenantId" = card."tenantId" AND "inventoryItemId" = card."id"
      AND "offerId" = card."primaryOfferId" AND "isActive" = TRUE;
    IF FOUND THEN
      purchase := CASE
        WHEN quote."agreementPriced" AND quote."listPrice" IS NOT NULL
          THEN quote."listPrice" * (1 - least(coalesce(quote."discountPercent", 0), 100) / 100)
        WHEN quote."actualPrice" IS NOT NULL THEN quote."actualPrice"
        WHEN quote."listPrice" IS NOT NULL
          THEN quote."listPrice" * (1 - least(coalesce(quote."discountPercent", 0), 100) / 100)
        ELSE NULL END;
      IF purchase IS NOT NULL THEN
        IF quote."unitsPerOffer" > 0 THEN receipt_size := quote."unitsPerOffer"; END IF;
        IF receipt_size > 0 AND purchase >= 0 THEN RETURN round(round(purchase, 4) / receipt_size, 4); END IF;
        RETURN NULL;
      END IF;
    END IF;
  END IF;
  IF card."referencePrice" IS NOT NULL THEN
    IF receipt_size > 0 AND card."referencePrice" >= 0 THEN
      RETURN round(card."referencePrice" / receipt_size, 4);
    END IF;
    RETURN NULL;
  END IF;
  -- Actual receipt rate is already in the accounting unit, not a pack price.
  RETURN CASE WHEN card."lastPurchasePrice" >= 0 THEN card."lastPurchasePrice" ELSE NULL END;
END $$;

CREATE FUNCTION inventory_refresh_card_unit_cost()
RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF (NEW."unit", NEW."receiptUnit", NEW."nominalUnit", NEW."nominalQuantity",
      NEW."packageQuantity", NEW."grossWeight", NEW."tareWeight", NEW."referencePrice",
      NEW."primaryOfferId", NEW."lastPurchasePrice")
      IS NOT DISTINCT FROM
      (OLD."unit", OLD."receiptUnit", OLD."nominalUnit", OLD."nominalQuantity",
      OLD."packageQuantity", OLD."grossWeight", OLD."tareWeight", OLD."referencePrice",
      OLD."primaryOfferId", OLD."lastPurchasePrice") THEN
      NEW."baseUnitPrice" := OLD."baseUnitPrice";
      RETURN NEW;
    END IF;
  END IF;
  NEW."baseUnitPrice" := inventory_current_unit_cost(NEW);
  RETURN NEW;
END $$;

CREATE TRIGGER inventory_card_unit_cost
BEFORE INSERT OR UPDATE OF "unit", "receiptUnit", "nominalUnit", "nominalQuantity",
  "packageQuantity", "grossWeight", "tareWeight", "referencePrice", "primaryOfferId", "lastPurchasePrice"
ON "InventoryItem" FOR EACH ROW EXECUTE FUNCTION inventory_refresh_card_unit_cost();

CREATE FUNCTION inventory_refresh_offer_unit_cost()
RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF (NEW."tenantId", NEW."inventoryItemId", NEW."offerId", NEW."isActive",
      NEW."agreementPriced", NEW."listPrice", NEW."actualPrice", NEW."discountPercent", NEW."unitsPerOffer")
      IS NOT DISTINCT FROM
      (OLD."tenantId", OLD."inventoryItemId", OLD."offerId", OLD."isActive",
      OLD."agreementPriced", OLD."listPrice", OLD."actualPrice", OLD."discountPercent", OLD."unitsPerOffer") THEN
      RETURN NULL;
    END IF;
  END IF;
  IF TG_OP <> 'INSERT' THEN
    UPDATE "InventoryItem" AS card
      SET "baseUnitPrice" = inventory_current_unit_cost(card)
      WHERE card."tenantId" = OLD."tenantId" AND card."id" = OLD."inventoryItemId"
        AND card."primaryOfferId" = OLD."offerId";
  END IF;
  IF TG_OP <> 'DELETE' THEN
    IF TG_OP = 'UPDATE' THEN
      IF (NEW."tenantId", NEW."inventoryItemId", NEW."offerId")
        IS NOT DISTINCT FROM (OLD."tenantId", OLD."inventoryItemId", OLD."offerId") THEN RETURN NULL; END IF;
    END IF;
    UPDATE "InventoryItem" AS card
      SET "baseUnitPrice" = inventory_current_unit_cost(card)
      WHERE card."tenantId" = NEW."tenantId" AND card."id" = NEW."inventoryItemId"
        AND card."primaryOfferId" = NEW."offerId";
  END IF;
  RETURN NULL;
END $$;

CREATE TRIGGER inventory_offer_unit_cost
AFTER INSERT OR UPDATE OF "tenantId", "inventoryItemId", "offerId", "isActive",
  "agreementPriced", "listPrice", "actualPrice", "discountPercent", "unitsPerOffer" OR DELETE
ON "InventorySupplierOffer" FOR EACH ROW EXECUTE FUNCTION inventory_refresh_offer_unit_cost();

-- Populate only the new field for existing cards; preserve every historical fact.
UPDATE "InventoryItem" AS card SET "baseUnitPrice" = inventory_current_unit_cost(card);
COMMIT;
