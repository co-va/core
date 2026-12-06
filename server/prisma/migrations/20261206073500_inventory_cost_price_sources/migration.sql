-- Unit prices come only from explicit catalog/offer or reference price facts.
-- Physical receipts and invoice costs remain independent acquisition facts.
BEGIN;
CREATE OR REPLACE FUNCTION inventory_current_unit_cost(card "InventoryItem")
RETURNS NUMERIC LANGUAGE plpgsql AS $$
DECLARE
  quote "InventorySupplierOffer"%ROWTYPE;
  purchase NUMERIC;
BEGIN
  IF card."primaryOfferId" IS NOT NULL THEN
    SELECT * INTO quote FROM "InventorySupplierOffer"
    WHERE "tenantId"=card."tenantId" AND "inventoryItemId"=card."id"
      AND "offerId"=card."primaryOfferId" AND "isActive"=TRUE;
    IF FOUND THEN
      purchase:=inventory_catalog_purchase_price(quote."listPrice",quote."actualPrice",
        quote."discountPercent",quote."agreementPriced");
      IF purchase IS NOT NULL THEN
        RETURN inventory_catalog_unit_rate(card,purchase,quote."unitsPerOffer");
      END IF;
    END IF;
  END IF;
  IF card."referencePrice" IS NOT NULL THEN
    RETURN inventory_catalog_unit_rate(card,card."referencePrice",NULL);
  END IF;
  RETURN NULL;
END $$;
-- Refresh only the current cache. Previously known timeline periods are
-- retained; a missing price is not a new period and cannot erase history.
UPDATE "InventoryItem" AS card SET "baseUnitPrice"=inventory_current_unit_cost(card)
WHERE card."baseUnitPrice" IS DISTINCT FROM inventory_current_unit_cost(card);
COMMIT;
