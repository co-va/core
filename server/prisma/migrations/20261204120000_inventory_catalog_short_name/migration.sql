-- Independent owner-entered short name; supplier original name and stock are unchanged.
ALTER TABLE "InventoryCounterpartyCatalogItem" ADD COLUMN "shortName" TEXT NOT NULL DEFAULT '';
