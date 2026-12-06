import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createHash as createHashForTest } from 'node:crypto';

let code=readFileSync('server/src/inventory/inventory-usage.ts','utf8');
code=code.replace(/^export type InventoryAmountUnit = .*;\n/m,'')
  .replace(/export function /g,'function ')
  .replace(/value: unknown/g,'value').replace(/value: number/g,'value')
  .replace(/\): InventoryAmountUnit \| null/g,')')
  .replace(/item: \{[\s\S]*?\}, quantity: number, enteredUnit: unknown, roundToStockPrecision = true\): number/g,
    'item, quantity, enteredUnit, roundToStockPrecision = true)');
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
assert.equal(stockQuantityForUnit({unit:'шт.',conversionRules:[{unit:'г',stockPerUnit:1/85}]},1,'г',false),1/85);
assert.equal(stockQuantityForUnit({unit:'шт.',conversionRules:[{unit:'г',stockPerUnit:1/85}]},1,'г'),0.012);
assert.throws(()=>stockQuantityForUnit({unit:'шт.',packageQuantity:null},1,'уп.'),/количество внутри упаковки/i);
assert.throws(()=>stockQuantityForUnit({unit:'шт.',packageQuantity:100},1.5,'уп.'),/целым/i);
assert.throws(()=>stockQuantityForUnit({unit:'г'},1,'мл'),/нельзя пересчитать/i);
assert.match(readFileSync('server/src/inventory/inventory.service.ts','utf8'),/\['шт\.', 'уп\.'\]\.includes\(requestedUnit\)/);
console.log('PASS: sale and consumption of whole packs, stock units and physical container counts');

 // Known physical contents override a stale or missing conversion on a piece card.
const actualTube={unit:'шт.',receiptUnit:'шт.',packageQuantity:1,netPackageWeight:87,nominalQuantity:87,nominalUnit:'г'};
assert.equal(stockQuantityForUnit({...actualTube,conversionRules:[{unit:'г',stockPerUnit:1}]},1,'г',false),1/87);
assert.equal(stockQuantityForUnit({...actualTube,conversionRules:[]},1,'г',false),1/87);
assert.equal(stockQuantityForUnit({unit:'г',receiptUnit:'шт.',packageQuantity:1,netPackageWeight:87},2,'шт.'),174);
assert.equal(stockQuantityForUnit({unit:'шт.',receiptUnit:'шт.',netPackageWeight:900},30,'г',false),30/900);
assert.equal(stockQuantityForUnit({unit:'шт.',receiptUnit:'шт.',nominalUnit:'мл',nominalQuantity:100},5,'мл',false),0.05);
assert.equal(stockQuantityForUnit({unit:'шт.',receiptUnit:'уп.',packageQuantity:100},2,'уп.'),200);
assert.throws(()=>stockQuantityForUnit({unit:'г',receiptUnit:'шт.',packageQuantity:1},1,'шт.'),/содержимое/);
assert.equal(Math.round(1075.25*stockQuantityForUnit(actualTube,1,'г',false)*10000)/10000,12.3592);

// Exercise the actual Core pooled-material implementation, not a second formula.
const groupSource=readFileSync('server/src/inventory/inventory-consumption-groups.service.ts','utf8');
const factorSource=groupSource.slice(groupSource.indexOf('const rounded ='),groupSource.indexOf('@Injectable()'))
  .replace(/value: number/g,'value').replace(/value: unknown/g,'value')
  .replace(/item: Record<string, any>, unit: string\): number \| null/g,'item, unit)');
const listSource=groupSource.slice(groupSource.indexOf('  async list(tenantId:'),groupSource.indexOf('  private validate('))
  .replace(/tenantId: string/g,'tenantId').replace(/\(id\): id is string =>/g,'(id) =>').replace(/: string\[\]/g,'');
const GroupOwner=new Function('stockQuantityForUnit',factorSource+';return class {'+listSource+'}')(stockQuantityForUnit);
const groupOwner=new GroupOwner();
groupOwner.assertAccess=async()=>{};
groupOwner.prisma={inventoryConsumptionGroup:{findMany:async()=>[{groupId:'pooled',name:'Общий материал',unit:'г',itemIds:['a','b']}]}};
groupOwner.inventory={snapshot:async()=>({items:[
  {itemId:'a',unit:'шт.',receiptUnit:'шт.',balance:1,grossWeight:1000,tareWeight:150,baseUnitPrice:8000,conversionRules:[{unit:'г',stockPerUnit:1}]},
  {itemId:'b',unit:'шт.',receiptUnit:'шт.',balance:1,grossWeight:1000,tareWeight:150,baseUnitPrice:12000,conversionRules:[]}
]})};
const pooled=(await groupOwner.list('tenant')).groups[0];
assert.equal(pooled.physicalBalance,1700);
assert.equal(pooled.knownStockValue,20000);
assert.equal(pooled.averageUnitCost,11.7647);
assert.equal(pooled.costComplete,true);
console.log('PASS: pooled material 20000 / (2000 - 300) = 11.7647 per gram');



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
// The contract is numerical, not a particular query, cache or trigger.
 // Card/dated expense parity and historical boundaries are exercised against
 // actual PostgreSQL by server/scripts/check-inventory-unit-cost.mjs.
 // Do not prohibit sharing a resolver or pin the read/write implementation.
assert.doesNotMatch(costingSource,/maxKnownUnitCostInTx/);
assert.match(costingSource,/const keepSavedCost = preserveCosts \|\| movement.kind === 'CONSUMPTION'/);
console.log('PASS: inventory price and quantity invariants; dated amounts covered by PostgreSQL smoke');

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
