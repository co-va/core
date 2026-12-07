-- inventory_replace_pricing_engine now reads the dated rate directly.
-- This compatibility alias no longer has a call site. Do not cascade,
-- change the live timeline, or touch previously recorded amounts.
DROP FUNCTION inventory_current_unit_cost("InventoryItem") RESTRICT;
