import assert from 'node:assert/strict';
import fs from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';

// These are pure, executable pricing calculations; no DB or Nest instance is required.
const pureSource = stripTypeScriptTypes(fs.readFileSync('server/src/inventory/inventory-pricing.ts', 'utf8'));
const {
  effectiveSupplierOfferPrice,
  supplierOfferUnitPrice,
} = await import('data:text/javascript;base64,' + Buffer.from(pureSource).toString('base64'));

const standard = { offerId: 'main', supplier: 'Обычный поставщик', listPrice: 1000,
  discountPercent: 10, actualPrice: null, unitsPerOffer: 250 };
const onSale = { offerId: 'market', supplier: 'Маркетплейс', actualPrice: 770, unitsPerOffer: 250 };

assert.equal(effectiveSupplierOfferPrice(standard), 900, 'list price minus discount');
assert.equal(effectiveSupplierOfferPrice({ ...standard, actualPrice: 820 }), 820, 'actual offer cost overrides discounted price');
assert.equal(supplierOfferUnitPrice(standard), 3.6, 'one stocked ml costs 3.6');
assert.equal(supplierOfferUnitPrice(onSale), 3.08, 'secondary supplier retains its own cost');
const unknownSize = { offerId: 'catalog-sku', supplier: 'Поставщик из прайса',
  listPrice: 480, discountPercent: null, unitsPerOffer: null, agreementPriced: true };
assert.equal(effectiveSupplierOfferPrice(unknownSize), 480, 'Quoted price survives unknown pack size');
assert.equal(supplierOfferUnitPrice(unknownSize), null, 'Do not divide by a fictional one-unit pack');
assert.equal(effectiveSupplierOfferPrice({ actualPrice: 0, listPrice: 900 }), 0, 'explicit zero is not missing');
const inventoryPricing = fs.readFileSync('server/src/inventory/inventory-pricing.ts', 'utf8');
assert.doesNotMatch(inventoryPricing, /resolveInventoryBasePricing/, 'Core must not select the card purchase price');

const controller = fs.readFileSync('server/src/inventory/inventory.controller.ts', 'utf8');
for (const route of [
  "@Post('items/:itemId/offers')",
  "@Put('items/:itemId/offers/:offerId')",
  "@Delete('items/:itemId/offers/:offerId')",
  "@Put('items/:itemId/primary-offer')",
]) assert.ok(controller.includes(route), 'Missing supplier API: ' + route);
const service = fs.readFileSync('server/src/inventory/inventory.service.ts', 'utf8');
assert.match(service, /where: \{ tenantId, inventoryItemId: item\.id, offerId, isActive: true \}/,
  'supplier CRUD must be tenant- and product-scoped');
assert.match(service, /line\.unitCost \?\? offerUnitPrice/, 'explicit purchase price has precedence');
assert.match(service, /supplier: lotSupplier/, 'actual receipt supplier is captured in its historical lot');
assert.match(service, /data: \{ isActive: false \}/, 'offers must be archived, not physically deleted');
assert.match(service, /Единицу учёта нельзя менять после складских движений/,
  'historical quantities cannot be reinterpreted');
const schema = fs.readFileSync('server/prisma/schema.prisma', 'utf8');
assert.match(schema, /referencePrice\s+Decimal\?/);
assert.match(schema, /primaryOfferId\s+String\?/);
assert.match(schema, /unitsPerOffer\s+Decimal/);
const migration = fs.readFileSync('server/prisma/migrations/20261112183000_inventory_supplier_base_prices/migration.sql', 'utf8');
assert.match(migration, /ADD COLUMN "unitsPerOffer"/);
assert.doesNotMatch(migration, /DROP TABLE|DELETE FROM|TRUNCATE/, 'migration must preserve stock history');

console.log('Inventory supplier offers: normalized offer amounts, raw card pricing facts, archive and API contract: OK');
