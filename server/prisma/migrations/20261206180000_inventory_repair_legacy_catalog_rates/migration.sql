-- Repair only provably misnormalized historical catalog rates.
BEGIN;
WITH candidates AS (
 SELECT p."id", p."unitCost" AS old_rate,
 inventory_catalog_purchase_price(a."listPrice",a."actualPrice",a."discountPercent",FALSE) AS purchase,
 inventory_catalog_unit_rate(i,inventory_catalog_purchase_price(a."listPrice",a."actualPrice",a."discountPercent",FALSE),
 CASE WHEN inventory_stock_unit_name(a."unit")=inventory_stock_unit_name(i."unit") THEN a."packageQuantity" ELSE NULL END) AS corrected,
 count(*) OVER (PARTITION BY p."id") AS matches
 FROM "InventoryUnitCostPeriod" p
 JOIN "InventoryItem" i ON i."id"=p."inventoryItemId" AND i."tenantId"=p."tenantId"
 JOIN "InventoryCounterpartyPriceList" v ON v."id"=p."catalogId" AND v."tenantId"=p."tenantId"
 JOIN "InventorySupplierOffer" o ON o."inventoryItemId"=i."id" AND o."tenantId"=i."tenantId" AND o."offerId"=i."primaryOfferId" AND o."isActive" AND o."counterpartyId"=v."counterpartyId"
 JOIN "InventoryCounterpartyCatalogItem" k ON k."id"=o."catalogItemId" AND k."tenantId"=i."tenantId"
 JOIN "InventoryCounterpartyCatalogItem" a ON a."priceListId"=v."id" AND a."tenantId"=i."tenantId" AND a."excludedAt" IS NULL
 AND ((trim(k."supplierSku")<>'' AND lower(trim(k."supplierSku"))=lower(trim(a."supplierSku"))) OR (trim(k."barcode")<>'' AND lower(trim(k."barcode"))=lower(trim(a."barcode"))))
 AND (trim(k."supplierSku")='' OR trim(a."supplierSku")='' OR lower(trim(k."supplierSku"))=lower(trim(a."supplierSku")))
 AND (trim(k."barcode")='' OR trim(a."barcode")='' OR lower(trim(k."barcode"))=lower(trim(a."barcode")))
 WHERE v."parserStatus"='READY' AND inventory_stock_unit_name(i."unit") IN ('г','мл')
 AND inventory_stock_unit_name(i."receiptUnit") IN ('','шт.')
)
UPDATE "InventoryUnitCostPeriod" p SET "unitCost"=c.corrected
FROM candidates c WHERE p."id"=c."id" AND c.matches=1
AND c.old_rate=round(c.purchase,4) AND c.corrected>0 AND c.corrected<c.old_rate;
-- Existing period trigger materializes corrected record costs in the same transaction.
COMMIT;
