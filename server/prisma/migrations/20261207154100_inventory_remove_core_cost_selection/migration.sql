BEGIN;
-- Current runtime readers use Professional. Historical migrations stay immutable.
DROP FUNCTION IF EXISTS inventory_current_unit_cost("InventoryItem") RESTRICT;
DROP FUNCTION inventory_cost_rate_at(TEXT,TEXT,DATE) RESTRICT;
DROP FUNCTION inventory_cost_period_at(TEXT,TEXT,DATE) RESTRICT;
DROP FUNCTION inventory_catalog_unit_rate("InventoryItem",NUMERIC,NUMERIC) RESTRICT;
COMMIT;
