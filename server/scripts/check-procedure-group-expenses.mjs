import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {randomUUID} from 'node:crypto';
import {importProfessional} from '../../tests/warehouse-planner-fixture.mjs';

const url=new URL(process.env.DATABASE_URL);
assert.equal(url.hostname,'127.0.0.1');
assert.equal(url.port,'54329');
assert.equal(url.pathname,'/book_staging');
const {startProfessionalBackend}=await importProfessional('backend/server.mjs');
const professional=await startProfessionalBackend({port:0});
const origin='http://127.0.0.1:'+professional.address().port;
const fetchReal=globalThis.fetch;
globalThis.fetch=(input,init)=>{
  const prefix='https://prof.va-tools.ru/api/professional/',url=String(input);
  if(!url.startsWith(prefix))return fetchReal(input,init);
  assert.equal(init.redirect,'error');
  assert.equal(new Headers(init.headers).has('authorization'),false);
  return fetchReal(origin+'/'+url.slice(prefix.length),init);
};
const require=createRequire(import.meta.url);
const {PrismaClient}=require('@prisma/client');
const {InventoryService}=require('../dist/inventory/inventory.service.js');
const {InventoryCriteriaService}=require('../dist/inventory/inventory-criteria.service.js');
const {InventoryConsumptionGroupsService}=require('../dist/inventory/inventory-consumption-groups.service.js');
const {InventoryCounterpartyService}=require('../dist/inventory/inventory-counterparty.service.js');
const {refreshProfessionalWarehouseCost,flushProfessionalWarehouseCosts}=require('../dist/inventory/professional-warehouse-cost-storage.js');
const ExcelJS=createRequire(process.env.PROFESSIONAL_WAREHOUSE_ROOT+'/package.json')('exceljs');
const {RecordService}=require('../dist/record/record.service.js');
const {BusinessStateService}=require('../dist/business-state/business-state.service.js');
const {readProfessionalRecordStockFacts}=require('../dist/inventory/professional-record-stock-facts.js');
const {planProfessionalStock}=require('../dist/inventory/professional-record-stock-plan.js');
const db=new PrismaClient();
const tenantId='service-group-ci-'+randomUUID(),recordId='visit';
const inventory=new InventoryService(db,null,new InventoryCriteriaService(db));
const groups=new InventoryConsumptionGroupsService(db,{resolveCapability:async()=>({enabled:true})},inventory);
const records=new RecordService(db,null,null,null,inventory);
const business=new BusinessStateService(db,records,null);
const date='2026-05-10',oldDay='2026-05-09T12:00:00.000Z';
const recipe=(procedureId,itemId,quantity)=>({procedureId,groups:[{name:'Факт',items:[{itemId,quantity,unit:'г'}]}]});
async function post(input){
  const ids=(input?.templates||[]).flatMap(t=>t.groups.flatMap(g=>g.items.map(i=>i.itemId)));
  const facts=await db.$transaction(tx=>readProfessionalRecordStockFacts(tx,tenantId,recordId,ids),{isolationLevel:'RepeatableRead'});
  const plan=await planProfessionalStock(input?'save':'post',facts,input);
  return db.$transaction(tx=>inventory.persistProfessionalRecordStockPlanInTx(tx,tenantId,recordId,ids,plan),{isolationLevel:'Serializable',timeout:15000});
}
const groupBalance=async()=>{const p=(await groups.list(tenantId)).groups.find(g=>g.groupId==='shampoo');
  return [p.physicalBalance,p.estimatedBalance,p.estimatedUse];};
try{
  await db.tenant.create({data:{id:tenantId,name:'Isolated group material usage'}});
  for(const [index,item] of [{itemId:'shampoo-a',cost:2},{itemId:'shampoo-b',cost:3},{itemId:'dye',cost:5}].entries()){
    const row=await db.inventoryItem.create({data:{tenantId,itemId:item.itemId,name:item.itemId,unit:'г',position:index+1,baseUnitPrice:item.cost,referencePrice:item.cost,grossWeight:1,tareWeight:0,consumeUnit:'г'}});
    await db.inventoryUnitCostPeriod.create({data:{tenantId,inventoryItemId:row.id,effectiveFrom:new Date('2026-05-08'),unitCost:item.cost}});
  }
  await inventory.createMovement(tenantId,{kind:'RECEIPT',sourceType:'manual',occurredAt:oldDay,lines:[
    {itemId:'shampoo-a',quantity:600,unitCost:2,direction:'IN'},
    {itemId:'shampoo-b',quantity:400,unitCost:3,direction:'IN'},
    {itemId:'dye',quantity:100,unitCost:5,direction:'IN'},
  ]});
  await db.inventoryConsumptionGroup.createMany({data:[
    {tenantId,groupId:'shampoo',name:'Шампуни',unit:'г',itemIds:['shampoo-a','shampoo-b']},
    {tenantId,groupId:'dyes',name:'Красители',unit:'г',itemIds:['dye']},
  ]});
  await db.businessOperationalState.create({data:{tenantId,data:{procedures:[
    {id:'colour',consumableGroupNorms:[{groupId:'shampoo',quantity:20,unit:'г'},{groupId:'dyes',quantity:50,unit:'г'}]},
    {id:'haircut',consumableGroupNorms:[{groupId:'shampoo',quantity:120,unit:'г'}]},
  ]}}});
  await db.record.create({data:{tenantId,recordId,data:{id:recordId,person:{key:'fixture'},date,from:'12:00',
    procedures:[{id:'colour'},{id:'haircut'}],consumableTemplates:[recipe('colour','dye',20)]}}});
  await business.upsertRecordEvent(tenantId,'done',{event:{recordId,type:'completed',at:date+'T12:45:00.000Z'}});
  const first=(await db.record.findUniqueOrThrow({where:{tenantId_recordId:{tenantId,recordId}}})).data;
  const view=rows=>rows.map(r=>[r.procedureId,r.groupId,r.quantity,r.unitCost,r.amount]);
  assert.deepEqual(view(first.consumptionGroupExpenses),[['haircut','shampoo',120,2.4,288]]);
  assert.deepEqual(await groupBalance(),[1000,880,120]);
  await db.inventoryItem.updateMany({where:{tenantId,itemId:'shampoo-a'},data:{referencePrice:4}});
  assert.equal((await groups.list(tenantId)).groups.find(g=>g.groupId==='shampoo').averageUnitCost,3.6,
    'The current group price uses the same purchase facts as the stock card');
  await post();
  assert.deepEqual(await groupBalance(),[1000,880,120],'posting again adds no estimate');
  const historic=(await db.record.findUniqueOrThrow({where:{tenantId_recordId:{tenantId,recordId}}})).data;
  assert.deepEqual(view(historic.consumptionGroupExpenses),[['haircut','shampoo',120,2.4,288]],
    'A newer current price does not alter an already posted estimate');
  const actualDye=await db.inventoryMovement.count({where:{tenantId,sourceId:recordId,procedureKey:'colour',kind:'CONSUMPTION'}});
  assert.equal(actualDye,1,'posting again adds no concrete movement');
  const next=await records.persistProfessionalRecipe(tenantId,recordId,{templates:[recipe('colour','dye',20),recipe('haircut','shampoo-a',100)]});
  assert.deepEqual(next.consumptionGroupExpenses,[]);
  assert.deepEqual(await groupBalance(),[900,900,0],'concrete product changes both totals exactly once');
  const restored=await records.persistProfessionalRecipe(tenantId,recordId,{templates:[recipe('colour','dye',20)]});
  assert.deepEqual(view(restored.consumptionGroupExpenses),[['haircut','shampoo',120,2.4,288]]);
  assert.deepEqual(await groupBalance(),[1000,880,120],'undo restores actual product and exactly one estimate');
  console.log('PASS real database: concrete colour and haircut norm, 1000 → 880, replacement and repeat posting');
  const a=await db.inventoryItem.findUniqueOrThrow({where:{tenantId_itemId:{tenantId,itemId:'shampoo-a'}}});
  await db.inventoryUnitCostPeriod.create({data:{tenantId,inventoryItemId:a.id,effectiveFrom:new Date(date),unitCost:4}});
  const revised=await records.viewProfessionalGroupPrices(tenantId,recordId);
  assert.deepEqual(view(revised.consumptionGroupExpenses),[['haircut','shampoo',120,3.6,432]]);
  assert.deepEqual(await groupBalance(),[1000,880,120]);
  console.log('PASS a backdated price is reflected in the saved group view without changing stock');

  // Use the real dated upload and cost-refresh path: an older expense first
  // sees the current price, then receives the actual price for its period.
  const dye=await db.inventoryItem.findUniqueOrThrow({where:{tenantId_itemId:{tenantId,itemId:'dye'}}});
  await db.inventoryUnitCostPeriod.deleteMany({where:{tenantId,inventoryItemId:dye.id}});
  await db.inventoryItem.update({where:{id:dye.id},data:{sku:'DYE-CHECK'}});
  const company=await db.inventoryCounterparty.create({data:{tenantId,name:'Каталог проверяемого поставщика'}});
  const supplier=new InventoryCounterpartyService(db,{resolveCapability:async()=>({enabled:true})});
  const upload=async(price,effectiveFrom)=>{
    const workbook=new ExcelJS.Workbook();
    const sheet=workbook.addWorksheet('Прайс');
    sheet.addRow(['Артикул','Наименование','Цена']);
    sheet.addRow(['DYE-CHECK','Краситель',price]);
    const buffer=Buffer.from(await workbook.xlsx.writeBuffer());
    return supplier.import(tenantId,company.id,{buffer,size:buffer.length,originalname:'prices-'+price+'.xlsx'},false,effectiveFrom);
  };
  const latestList=await upload(15,'2026-06-01');
  assert.equal(latestList.parserStatus,'READY');
  const currentRow=await db.inventoryCounterpartyCatalogItem.findFirstOrThrow({where:{tenantId,priceListId:latestList.id}});
  const offerId='linked-dye';
  await db.inventorySupplierOffer.create({data:{tenantId,inventoryItemId:dye.id,offerId,supplier:company.name,
    counterpartyId:company.id,catalogItemId:currentRow.id,listPrice:15,actualPrice:15,isActive:true}});
  await db.inventoryItem.update({where:{id:dye.id},data:{primaryOfferId:offerId}});
  await db.$transaction(tx=>refreshProfessionalWarehouseCost(tx,tenantId,dye.id),{timeout:15000});
  const actualDyeLine=()=>db.inventoryMovementLine.findFirstOrThrow({where:{tenantId,inventoryItemId:dye.id,direction:'OUT',
    movement:{tenantId,sourceType:'record-consumption',recordId,procedureKey:'colour',kind:'CONSUMPTION'}}});
  assert.equal(Number((await actualDyeLine()).unitCost),15);
  const oldList=await upload(7,'2026-05-09');
  assert.equal(oldList.historicalOnly,true);
  assert.ok(await db.inventoryCostRefresh.findFirst({where:{tenantId,inventoryItemId:dye.id}}));
  await db.$transaction(tx=>flushProfessionalWarehouseCosts(tx,tenantId,[dye.id]),{timeout:15000});
  const correctedLine=await actualDyeLine();
  assert.equal(Number(correctedLine.unitCost),7);
  assert.equal(Number(correctedLine.amount),140);
  assert.equal(Number((await db.inventoryItem.findUniqueOrThrow({where:{id:dye.id}})).baseUnitPrice),15);
  assert.equal(Number(correctedLine.quantity),20);
  console.log('PASS a real backdated XLSX upload corrects the already-saved expense without changing the new period or grams');
  for (const [i,itemId] of ['zero-keep','archive-bulk','archive-single'].entries()) {
    await db.inventoryItem.create({data:{tenantId,itemId,name:itemId,unit:'г',position:10+i}});
  }
  await db.inventoryConsumptionGroup.create({data:{tenantId,groupId:'archive-test',name:'Archive test',
    unit:'г',itemIds:['dye','archive-bulk','zero-keep','archive-single']}});
  const members=async()=>(await db.inventoryConsumptionGroup.findUniqueOrThrow({
    where:{tenantId_groupId:{tenantId,groupId:'archive-test'}},
  })).itemIds;
  await inventory.archiveSelectedItems(tenantId,{itemIds:['archive-bulk']});
  assert.deepEqual(await members(),['dye','zero-keep','archive-single']);
  await inventory.updateItem(tenantId,'archive-single',{archived:true});
  assert.deepEqual(await members(),['dye','zero-keep']);
  await inventory.archiveSelectedItems(tenantId,{itemIds:['archive-bulk']});
  assert.deepEqual(await members(),['dye','zero-keep']);
  assert.equal((await db.record.findUniqueOrThrow({where:{tenantId_recordId:{tenantId,recordId}}})).data.consumptionGroupExpenses.length,1);
  console.log('PASS real database: archiving unlinks only removed items and preserves zero stock members and past consumption');
}finally{
  await db.$disconnect();
  globalThis.fetch=fetchReal;
  await new Promise(resolve=>professional.close(resolve));
}
