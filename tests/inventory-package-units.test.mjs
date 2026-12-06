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
const pricingJs=pricingSource.slice(pricingSource.indexOf('function validNumber'),pricingSource.indexOf('// Base price is always comparable'))
  .replace(/export function /g,'function ')
  .replace(/: PriceValue|: OfferPrice|: number \| null|: number/g,'');
const unitPrice=new Function(pricingJs+';return supplierOfferUnitPrice;')();

// The inventory snapshot must supply its single stock-unit rate even when
// the article's quote omits unitsPerOffer but the receipt contents are known.
const basePricingJs=pricingSource.slice(pricingSource.indexOf('function validNumber'))
  .replace(/export function /g,'function ')
  .replace(/: PriceValue|: OfferPrice\[\]|: OfferPrice|: ItemPrice|: number \| null|: number/g,'');
const basePricing=new Function('canonicalInventoryUnit',basePricingJs+';return resolveInventoryBasePricing;')(canonicalInventoryUnit);
const card={unit:'г',primaryOfferId:'linked',grossWeight:100,tareWeight:13};
const quote={offerId:'linked',actualPrice:1075.25};
assert.equal(basePricing(card,[quote]).baseUnitPrice,12.3592);
assert.equal(Math.round(basePricing(card,[quote]).baseUnitPrice*10*100)/100,123.59);
assert.equal(basePricing({...card,packageQuantity:85},[{...quote,actualPrice:1360}]).baseUnitPrice,16);
assert.equal(basePricing(card,[{...quote,unitsPerOffer:50}]).baseUnitPrice,21.505);
assert.equal(basePricing({unit:'г',primaryOfferId:'linked',nominalUnit:'мл',nominalQuantity:100},[quote]).baseUnitPrice,null);
assert.equal(basePricing({unit:'г',primaryOfferId:'linked'},[quote]).baseUnitPrice,null);
assert.equal(basePricing({unit:'мл',nominalUnit:'мл',nominalQuantity:250,referencePrice:500}).baseUnitPrice,2);
assert.equal(basePricing(card,[{...quote,listPrice:1740,discountPercent:20,agreementPriced:true}]).baseUnitPrice,16);
console.log('PASS: Core snapshot uses documented receipt contents and preserves unknown rates');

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

// Execute the actual historical recovery methods, including the saved 40800 -> 480 case.
const repairJs=readFileSync('server/src/inventory/inventory-cost-repair.ts','utf8')
  .replace(/^import .*;\n/m,'').replace(/^type Row = .*;\n/m,'')
  .replace(/export function /g,'function ').replace(/: Row\[\]|: Row|: unknown|: number/g,'')
  .replace(/ as const/g,'').replace(/\.packPrice!(?!=)|\.unitPrice!(?!=)/g,x=>x.slice(0,-1));
const repair=new Function('effectiveSupplierOfferPrice','supplierOfferUnitPrice',repairJs+';return historicalFallbackCostRepair;')(
  new Function(pricingJs+';return effectiveSupplierOfferPrice;')(),unitPrice);
const pack={offerId:'X7A',actualPrice:1360,unitsPerOffer:85,isActive:true};
const badLine={costKnown:true,direction:'OUT',quantity:30,unitCost:1360,amount:40800,allocations:[]};
const result=repair({},[pack],[],badLine);
assert.equal(result.reason,'candidate');
assert.equal(result.beforeAmount,40800);
assert.equal(result.afterAmount,480);
assert.equal(result.afterUnitCost,16);
assert.equal(repair({},[pack],[],{...badLine,amount:480,unitCost:16}).reason,'no-matching-quote');
const split=repair({},[pack],[{unitCost:1.5,costKnown:true}],{...badLine,amount:27215,unitCost:907.1667,
  allocations:[{quantity:10,unitCost:1.5,amount:15}]});
assert.equal(split.reason,'candidate');
assert.equal(split.afterAmount,335);
assert.equal(split.allocatedAmount,15);
assert.equal(split.remaining,20);
assert.equal(repair({},[{...pack,unitsPerOffer:null}],[],badLine).reason,'ambiguous-pack-conversion');
assert.equal(repair({},[{...pack,unitsPerOffer:1}],[],badLine).reason,'ambiguous-pack-conversion');
assert.equal(repair({lastPurchasePrice:1360},[pack],[],badLine).reason,'ambiguous-historical-source');
assert.equal(repair({},[pack],[{unitCost:1360,costKnown:true}],badLine).reason,'ambiguous-historical-source');
assert.equal(repair({},[pack],[],{...badLine,allocations:[{quantity:30,unitCost:1360,amount:40800}]}).reason,'allocated-pack-price');
assert.equal(repair({},[pack],[],{...badLine,allocations:[{quantity:30,unitCost:16,amount:480}],amount:480,unitCost:16}).reason,'fully-allocated');
assert.equal(repair({},[pack],[],{...badLine,costKnown:false}).reason,'unknown-cost');
assert.equal(repair({},[pack],[],{...badLine,direction:'IN'}).reason,'unknown-cost');
assert.equal(repair({},[pack],[],{...badLine,unitCost:1400}).reason,'inconsistent-saved-cost');
assert.equal(repair({},[pack,{offerId:'unconverted',actualPrice:700,unitsPerOffer:null}],[],badLine).reason,'ambiguous-pack-conversion');
assert.equal(repair({},[pack,{offerId:'small',actualPrice:200,unitsPerOffer:10}],[],badLine).afterAmount,600);
assert.equal(repair({},[{...pack,actualPrice:1355,unitsPerOffer:1000}],[],{...badLine,quantity:20,unitCost:1355,amount:27100}).afterAmount,27.1);
console.log('PASS: historical fallback recovery; 40800 -> 480, partial FIFO, existing valid cost, missing conversion, independent lot evidence, no blind rewrite');

const recoveryStart=costingSource.indexOf('  private async historicalCostRepairPlan(');
const recoveryEnd=costingSource.indexOf('  private async maxKnownUnitCostInTx(',recoveryStart);
assert.ok(recoveryStart>=0&&recoveryEnd>recoveryStart);
const recoveryJs=costingSource.slice(recoveryStart,recoveryEnd).replace('private async ','async ')
  .replace(/: \{ platformAccountId: string; role: string \}/g,'')
  .replace(/:\s*AnyRecord\[\]\[\]|:\s*AnyRecord\[\]|:\s*AnyRecord|: Tx|: string|: unknown/g,'')
  .replace(/new Map<string,AnyRecord\[\]>/g,'new Map');
const RepairOwner=new Function('historicalFallbackCostRepair','createHash','randomUUID','BadRequestException','ForbiddenException','Prisma','objectValue','text','decimalNumber',
  'return class {constructor(prisma){this.prisma=prisma;} '+recoveryJs+'}')(
  repair,createHashForTest,()=> 'correlation',Error,Error,{TransactionIsolationLevel:{RepeatableRead:'RepeatableRead',Serializable:'Serializable'}},
  x=>x||{},x=>String(x??'').trim(),Number);
const saved={...badLine,id:'internal-line',lineId:'line',inventoryItemId:'item',
  movement:{tenantId:'tenant',movementId:'movement',sourceId:'record',procedureKey:'service',kind:'CONSUMPTION',status:'completed'}};
const reversed={...saved,lineId:'reversed',movement:{...saved.movement,sourceId:'returned'}};
const correction={...reversed,id:'return',lineId:'return',direction:'IN',movement:{...reversed.movement,kind:'CORRECTION'}};
const records=[saved,reversed,correction];let writes=0,mode='';
let role='OWNER';
const actor={platformAccountId:'owner',role:'owner'};
const db={membership:{findUnique:async({where})=>{assert.equal(where.tenantId_platformAccountId.tenantId,'tenant');assert.equal(where.tenantId_platformAccountId.platformAccountId,'owner');return {role}}},inventoryMovementLine:{
  findMany:async({where})=>{assert.equal(where.tenantId,'tenant');assert.equal(where.movement.tenantId,'tenant');assert.equal(where.movement.sourceType,'record-consumption');return records.filter(x=>!where.movement.sourceId||x.movement.sourceId===where.movement.sourceId)},
  updateMany:async({where,data})=>{assert.equal(where.tenantId,'tenant');assert.equal(where.quantity,30);assert.equal(where.amount,40800);assert.equal(where.movement.sourceType,'record-consumption');assert.deepEqual(Object.keys(data).sort(),['amount','unitCost']);assert.equal(data.amount,480);assert.equal(data.unitCost,16);assert.equal(where.lineId,'line');Object.assign(saved,data);writes++;return {count:1}}
 },inventoryItem:{findMany:async({where})=>{assert.equal(where.tenantId,'tenant');return [{id:'item',itemId:'X7A',name:'X7A',unit:'г'}]}},
 inventorySupplierOffer:{findMany:async({where})=>{assert.equal(where.tenantId,'tenant');return [{...pack,inventoryItemId:'item'}]}},
 inventoryLot:{findMany:async({where})=>{assert.equal(where.tenantId,'tenant');return []}},
 $queryRaw:async()=>[]};
const recovery=new RepairOwner({$transaction:async(fn,options)=>{mode=options.isolationLevel;return fn(db)}});
const preview=await recovery.previewHistoricalCostRepair('tenant',{recordId:''},actor);
assert.equal(mode,'RepeatableRead');
assert.equal(writes,0,'Preview cannot write');
role='MEMBER';
await assert.rejects(recovery.previewHistoricalCostRepair('tenant',{},actor),/владельцу/);
await assert.rejects(recovery.applyHistoricalCostRepair('tenant',{token:preview.token},actor),/владельцу/);
role='OWNER';
assert.equal(preview.changes.length,1);
assert.equal(preview.unresolved[0].reason,'record-reversal');
assert.equal(preview.beforeAmount,40800);
assert.equal(preview.afterAmount,480);
await assert.rejects(recovery.applyHistoricalCostRepair('tenant',{token:'0'.repeat(64)},{platformAccountId:'owner',role:'owner'}),/изменились/);
assert.equal(writes,0,'Stale or fabricated plan cannot write');
const repaired=await recovery.applyHistoricalCostRepair('tenant',{token:preview.token},{platformAccountId:'owner',role:'owner'});
assert.equal(mode,'Serializable');
assert.equal(repaired.updatedCount,1);
assert.equal(writes,1);
assert.equal(saved.amount,480);
assert.equal(saved.quantity,30);
assert.equal(reversed.amount,40800);
await assert.rejects(recovery.applyHistoricalCostRepair('tenant',{token:preview.token},{platformAccountId:'owner',role:'owner'}),/изменились/);
assert.equal(writes,1,'Replay is rejected');
assert.equal((await recovery.previewHistoricalCostRepair('tenant',{recordId:'record'},actor)).changes.length,0);
console.log('PASS: actual recovery service preview, tenant scope, reversal guard, reviewed atomic cost-only update and stale/replay rejection');
