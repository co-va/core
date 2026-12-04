-- Restore the owner-confirmed default for future cards without rewriting existing stock.
ALTER TABLE "InventoryItem" ALTER COLUMN "unit" SET DEFAULT 'шт.';
