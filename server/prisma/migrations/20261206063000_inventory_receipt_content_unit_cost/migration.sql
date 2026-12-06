-- Correct current receipt-to-stock normalization without rewriting historical
-- expenses, movement lines, FIFO allocations, or earlier catalog periods.
BEGIN;

CREATE OR REPLACE FUNCTION inventory_catalog_unit_rate(card "InventoryItem", purchase NUMERIC, supplied_units NUMERIC)
RETURNS NUMERIC LANGUAGE plpgsql IMMUTABLE AS $$
DECLARE
  stock_unit TEXT := inventory_stock_unit_name(card."unit");
  nominal_unit TEXT := inventory_stock_unit_name(card."nominalUnit");
  receipt_unit TEXT := inventory_stock_unit_name(card."receiptUnit");
  receipt_size NUMERIC;
BEGIN
  receipt_size := CASE
    -- Explicit supplier conversion is in the accounting unit, not the
    -- number of purchased tubes or packages.
    WHEN supplied_units > 0 THEN supplied_units
    -- One physical item may contain many grams or millilitres. The card's
    -- measured content takes precedence over the legacy purchase piece count.
    WHEN stock_unit = 'г' AND receipt_unit IN ('', 'шт.')
      AND card."grossWeight" > coalesce(card."tareWeight", 0)
      THEN card."grossWeight" - coalesce(card."tareWeight", 0)
    WHEN stock_unit IN ('г', 'мл') AND receipt_unit IN ('', 'шт.')
      AND nominal_unit = stock_unit AND card."nominalQuantity" > 0
      THEN card."nominalQuantity"
    -- A bare legacy value of 1 in a mass/volume item is not proof of
    -- one gram or millilitre of content in the purchased piece.
    WHEN stock_unit IN ('г', 'мл') AND receipt_unit IN ('', 'шт.')
      AND card."packageQuantity" = 1 THEN NULL
    -- Preserve documented accounting quantities for actual packs and
    -- legacy cards without measured contents.
    WHEN card."packageQuantity" > 0 THEN card."packageQuantity"
    WHEN stock_unit = 'г' AND card."grossWeight" > coalesce(card."tareWeight", 0)
      THEN card."grossWeight" - coalesce(card."tareWeight", 0)
    WHEN stock_unit <> '' AND nominal_unit = stock_unit AND card."nominalQuantity" > 0
      THEN card."nominalQuantity"
    WHEN stock_unit = 'шт.' AND receipt_unit IN ('', 'шт.') THEN 1
    ELSE NULL END;
  IF receipt_size > 0 AND purchase >= 0 THEN
    RETURN round(round(purchase, 4) / receipt_size, 4);
  END IF;
  RETURN NULL;
END $$;

-- Refresh only affected current rates. Existing trigger captures the current
-- date; older saved periods and posted movement amounts remain untouched.
UPDATE "InventoryItem" AS card
SET "baseUnitPrice" = inventory_current_unit_cost(card)
WHERE inventory_stock_unit_name(card."unit") IN ('г', 'мл')
  AND inventory_stock_unit_name(card."receiptUnit") IN ('', 'шт.')
  AND card."baseUnitPrice" IS DISTINCT FROM inventory_current_unit_cost(card);
COMMIT;
