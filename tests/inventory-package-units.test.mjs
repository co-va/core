import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createHash as createHashForTest } from 'node:crypto';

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
const pricingJs=pricingSource.slice(pricingSource.indexOf('function validNumber'),pricingSource.indexOf('// The current stock-unit rate'))
  .replace(/export function /g,'function ')
  .replace(/: PriceValue|: OfferPrice|: number \| null|: number/g,'');
const unitPrice=new Function(pricingJs+';return supplierOfferUnitPrice;')();

// Reading the card does not calculate the stored rate; current consumption
// has no dependency on receipts, quotes or the price of an entire pack.
const basePricingJs=pricingSource.slice(pricingSource.indexOf('function validNumber'))
  .replace(/export function /g,'function ')
  .replace(/: PriceValue|: OfferPrice\[\]|: OfferPrice|: ItemPrice|: number \| null|: number/g,'');
const basePricing=new Function(basePricingJs+';return resolveInventoryBasePricing;')();
const card={unit:'г',primaryOfferId:'linked',baseUnitPrice:12.3592};
const quote={offerId:'linked',actualPrice:1075.25};
assert.equal(basePricing(card,[quote]).baseUnitPrice,12.3592);
assert.equal(basePricing(card,[{...quote,actualPrice:9999}]).baseUnitPrice,12.3592,'Reads do not reprice');
assert.equal(basePricing({...card,baseUnitPrice:null},[quote]).baseUnitPrice,null);
assert.equal(basePricing({...card,baseUnitPrice:0},[quote]).baseUnitPrice,0);
const costingSource=readFileSync('server/src/inventory/inventory.service.ts','utf8');
const startCost=costingSource.indexOf('  private async consumptionUnitCostInTx(');
const endCost=costingSource.indexOf('  // Allocate physical lots only.',startCost);
assert.ok(startCost>=0&&endCost>startCost);
const costingJs=costingSource.slice(startCost,endCost).replace('private async ','async ')
  .replace(/: Tx|: string|: AnyRecord|: Date|: boolean/g,'');
const CostOwner=new Function('return class { '+costingJs+' }')();
const owner=new CostOwner();
let historicalReads=0;
let periods=[{date:'2012-01-01',unitCost:7.4},{date:'2012-07-01',unitCost:8},{date:'2026-12-06',unitCost:12}];
const dbCost={inventoryUnitCostPeriod:{findMany:async({where,orderBy})=>{
  historicalReads++;
  assert.equal(where.tenantId,'test-tenant');
  assert.equal(where.inventoryItemId,'test-item');
  assert.deepEqual(where.unitCost,{not:null});
  assert.equal(orderBy.effectiveFrom,'asc');
  return periods.filter(x=>x.unitCost!=null).map(x=>({effectiveFrom:new Date(x.date+'T00:00:00Z'),unitCost:x.unitCost}));
}}};
const rate=(value,historical=false,date='2012-03-01')=>owner.consumptionUnitCostInTx(dbCost,'test-tenant',{id:'test-item',baseUnitPrice:value},new Date(date+'T00:00:00Z'),historical);
assert.equal(await rate(99,false,'2026-12-07'),12);
assert.equal(await rate(99,true,'2012-03-01'),7.4);
assert.equal(await rate(99,true,'2012-06-30'),7.4);
assert.equal(await rate(99,true,'2012-07-01'),8);
assert.equal(await rate(99,true,'2012-12-31'),8);
assert.equal(await rate(99,true,'2011-12-31'),7.4,'First known rate covers all earlier dates');
assert.equal(await rate(99,false,'2050-12-31'),12,'Latest known rate extends forward');
periods=[{date:'2026-12-06',unitCost:16}];
assert.equal(await rate(1360,true,'2012-01-01'),16,'One price applies before its import');
assert.equal(30*await rate(1360,false,'2026-12-06'),480);
periods.push({date:'2026-12-07',unitCost:null});
assert.equal(await rate(1360,false,'2026-12-08'),16,'Missing price does not end a known period');
periods=[];
assert.equal(await rate(null),null);
assert.equal(await rate(99),null,'No second pricing source without a stored period');
periods=[{date:'2026-12-06',unitCost:0}];
assert.equal(await rate(99),0);
assert.doesNotMatch(costingSource,/maxKnownUnitCostInTx/);
assert.match(costingSource,/const keepSavedCost = preserveCosts \|\| movement.kind === 'CONSUMPTION'/);
console.log('PASS: one price timeline for every date, earliest and latest extension, missing and zero rates');

// Old deployed clients may still ask for a recovery preview. It must not
// scan, calculate or mutate expense history after timeline unification.
const compatibilityStart=costingSource.indexOf('  async previewHistoricalCostRepair(');
const compatibilityEnd=costingSource.indexOf('  // Every expense uses one known rate',compatibilityStart);
const compatibilityJs=costingSource.slice(compatibilityStart,compatibilityEnd)
  .replace(/: \{ platformAccountId: string; role: string \}/g,'')
  .replace(/: AnyRecord\[\]|: string|: unknown/g,'');
const LegacyOwner=new Function('createHash','ForbiddenException','BadRequestException','objectValue','text',
  'return class {constructor(prisma){this.prisma=prisma;} '+compatibilityJs+'}')(
  createHashForTest,Error,Error,x=>x||{},x=>String(x??'').trim());
let role='OWNER';
const legacy=new LegacyOwner({membership:{findUnique:async({where})=>{
  assert.equal(where.tenantId_platformAccountId.tenantId,'tenant');return {role};
}}});
const actor={platformAccountId:'owner',role:'owner'};
const empty=await legacy.previewHistoricalCostRepair('tenant',{recordId:'visit',explicit:true},actor);
assert.equal(empty.scannedCount,0);
assert.deepEqual(empty.changes,[]);
assert.deepEqual(empty.unresolved,[]);
await assert.rejects(legacy.applyHistoricalCostRepair('tenant',{recordId:'visit',token:empty.token},actor),/по прайсу/);
role='MEMBER';
await assert.rejects(legacy.previewHistoricalCostRepair('tenant',{},actor),/владельцу/);
assert.doesNotMatch(costingSource,/historicalFallbackCostRepair|historicalCostRepairPlan/);
console.log('PASS: retired recovery endpoints cannot calculate or rewrite history');
