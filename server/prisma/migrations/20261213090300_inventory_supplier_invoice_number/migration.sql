-- Supplier invoice identifiers are independent of internal order IDs and notes.
ALTER TABLE "InventoryPurchaseOrder" ADD COLUMN "supplierInvoiceNumber" TEXT NOT NULL DEFAULT '';
