-- One stored current unit rate, maintained only when its input facts change.
-- No historical quantity, movement, allocation or money is deleted or rewritten.
BEGIN;
ALTER TABLE "InventoryItem" ADD COLUMN "baseUnitPrice" DECIMAL(14,4);

-- Single formula shared by current and archived catalog prices.
CREATE FUNCTION inventory_stock_unit_name(value TEXT)
RETURNS TEXT LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE
    WHEN lower(trim(coalesce(value, ''))) IN ('г','гр','гр.','грамм','граммы','граммов') THEN 'г'
    WHEN lower(trim(coalesce(value, ''))) IN ('мл','миллилитр','миллилитры','миллилитров') THEN 'мл'
    WHEN lower(trim(coalesce(value, ''))) IN ('шт','шт.','штука','штуки','штук') THEN 'шт.'
    ELSE lower(trim(coalesce(value, ''))) END
$$;

CREATE FUNCTION inventory_catalog_unit_rate(card "InventoryItem", purchase NUMERIC, supplied_units NUMERIC)
RETURNS NUMERIC LANGUAGE plpgsql IMMUTABLE AS $$
DECLARE
  stock_unit TEXT := inventory_stock_unit_name(card."unit");
  nominal_unit TEXT := inventory_stock_unit_name(card."nominalUnit");
  receipt_unit TEXT := inventory_stock_unit_name(card."receiptUnit");
  receipt_size NUMERIC;
BEGIN
  receipt_size := CASE WHEN supplied_units > 0 THEN supplied_units
    WHEN card."packageQuantity" > 0 THEN card."packageQuantity"
    WHEN stock_unit = 'г' AND card."grossWeight" > coalesce(card."tareWeight", 0)
      THEN card."grossWeight" - coalesce(card."tareWeight", 0)
    WHEN stock_unit <> '' AND nominal_unit = stock_unit AND card."nominalQuantity" > 0
      THEN card."nominalQuantity"
    WHEN stock_unit = 'шт.' AND receipt_unit IN ('', 'шт.') THEN 1
    ELSE NULL END;
  IF receipt_size > 0 AND purchase >= 0 THEN RETURN round(round(purchase, 4) / receipt_size, 4); END IF;
  RETURN NULL;
END $$;

CREATE FUNCTION inventory_catalog_purchase_price(list_price NUMERIC, actual_price NUMERIC, discount NUMERIC, agreement BOOLEAN)
RETURNS NUMERIC LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE
    WHEN agreement AND list_price IS NOT NULL THEN list_price * (1 - least(coalesce(discount, 0), 100) / 100)
    WHEN actual_price IS NOT NULL THEN actual_price
    WHEN list_price IS NOT NULL THEN list_price * (1 - least(coalesce(discount, 0), 100) / 100)
    ELSE NULL END
$$;

CREATE FUNCTION inventory_current_unit_cost(card "InventoryItem")
RETURNS NUMERIC LANGUAGE plpgsql AS $$
DECLARE
  quote "InventorySupplierOffer"%ROWTYPE;
  purchase NUMERIC;
BEGIN
  IF card."primaryOfferId" IS NOT NULL THEN
    SELECT * INTO quote FROM "InventorySupplierOffer"
    WHERE "tenantId" = card."tenantId" AND "inventoryItemId" = card."id"
      AND "offerId" = card."primaryOfferId" AND "isActive" = TRUE;
    IF FOUND THEN
      purchase := inventory_catalog_purchase_price(quote."listPrice", quote."actualPrice",
        quote."discountPercent", quote."agreementPriced");
      IF purchase IS NOT NULL THEN
        RETURN inventory_catalog_unit_rate(card, purchase, quote."unitsPerOffer");
      END IF;
    END IF;
  END IF;
  IF card."referencePrice" IS NOT NULL THEN
    RETURN inventory_catalog_unit_rate(card, card."referencePrice", NULL);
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
