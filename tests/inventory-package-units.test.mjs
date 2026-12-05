import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

let code=readFileSync('server/src/inventory/inventory-usage.ts','utf8');
code=code.replace(/^export type InventoryAmountUnit = .*;\n/m,'')
  .replace(/export function /g,'function ')
  .replace(/value: unknown/g,'value')
  .replace(/\): InventoryAmountUnit \| null/g,')')
  .replace(/item: \{[\s\S]*?\}, quantity: number, enteredUnit: unknown\): number/g,
    'item, quantity, enteredUnit)');
const { canonicalInventoryUnit, stockQuantityForUnit } =
  new Function(code+';return {canonicalInventoryUnit,stockQuantityForUnit};')();

assert.equal(canonicalInventoryUnit('уп.'),'уп.');
assert.equal(canonicalInventoryUnit('пачка'),'уп.');
assert.equal(canonicalInventoryUnit('упаковка'),'уп.');
assert.equal(stockQuantityForUnit({unit:'шт.',packageQuantity:100},2,'уп.'),200);
assert.equal(stockQuantityForUnit({unit:'г',netPackageWeight:75},1,'уп.'),75);
assert.equal(stockQuantityForUnit({unit:'мл',packageQuantity:250},2,'уп.'),500);
assert.equal(stockQuantityForUnit({unit:'г',netPackageWeight:75},2,'шт.'),150);
assert.equal(stockQuantityForUnit({unit:'шт.',packageQuantity:100},3,'шт.'),3);
assert.throws(()=>stockQuantityForUnit({unit:'шт.',packageQuantity:null},1,'уп.'),/количество внутри упаковки/i);
assert.throws(()=>stockQuantityForUnit({unit:'шт.',packageQuantity:100},1.5,'уп.'),/целым/i);
assert.throws(()=>stockQuantityForUnit({unit:'г'},1,'мл'),/нельзя пересчитать/i);
assert.match(readFileSync('server/src/inventory/inventory.service.ts','utf8'),/\['шт\.', 'уп\.'\]\.includes\(requestedUnit\)/);
console.log('PASS: sale and consumption of whole packs, stock units and physical container counts');


// Exercise the actual Core fallback and the shared supplier pricing function.
// A quote for one pack must never be treated as a quote for a gram or ml.
const pricingSource=readFileSync('server/src/inventory/inventory-pricing.ts','utf8');
const pricingJs=pricingSource.slice(pricingSource.indexOf('function validNumber'),pricingSource.indexOf('// Base price is always comparable'))
  .replace(/export function /g,'function ')
  .replace(/: PriceValue|: OfferPrice|: number \| null|: number/g,'');
const unitPrice=new Function(pricingJs+';return supplierOfferUnitPrice;')();
const costingSource=readFileSync('server/src/inventory/inventory.service.ts','utf8');
const startCost=costingSource.indexOf('  private async maxKnownUnitCostInTx(');
const endCost=costingSource.indexOf('  private async rebuildItemCostingInTx(',startCost);
assert.ok(startCost>=0&&endCost>startCost);
const costingJs=costingSource.slice(startCost,endCost)
  .replace('private async ','async ')
  .replace(/: Tx|: string|: number| as AnyRecord\[\]/g,'');
const CostOwner=new Function('supplierOfferUnitPrice','decimalNumber','return class { '+costingJs+' }')(unitPrice,Number);
const owner=new CostOwner();
async function fallback(offers,lots=[],last=0){
  return owner.maxKnownUnitCostInTx({
    inventoryLot:{findMany:async()=>lots},
    inventorySupplierOffer:{findMany:async({where,select})=>{
      assert.equal(where.isActive,true);
      assert.equal(where.tenantId,'test-tenant');
      assert.equal(where.inventoryItemId,'test-item');
      assert.equal(select.unitsPerOffer,true);
      assert.equal(select.agreementPriced,true);
      return offers.map(row=>Object.fromEntries(Object.keys(select).map(key=>[key,row[key]])));
    }},
  },'test-tenant','test-item',last);
}
assert.equal(await fallback([{actualPrice:1360,unitsPerOffer:85}]),16);
assert.equal(30*await fallback([{actualPrice:1360,unitsPerOffer:85}]),480);
assert.equal(await fallback([{actualPrice:1355,unitsPerOffer:1000}]),1.355);
assert.equal(await fallback([{actualPrice:100,unitsPerOffer:1}]),100);
assert.equal(await fallback([{listPrice:1700,discountPercent:20,actualPrice:1500,agreementPriced:true,unitsPerOffer:85}]),16);
assert.equal(await fallback([{actualPrice:1360,unitsPerOffer:null}],[{unitCost:12}],10),12);
assert.equal(await fallback([{actualPrice:1360,unitsPerOffer:0}],[],8),8);
assert.equal(await fallback([{actualPrice:1360,unitsPerOffer:85}],[{unitCost:18}],10),18);
console.log('PASS: Core fallback uses normalized stock-unit prices (grams, ml, pieces, discounts, missing conversion, FIFO comparison)');
