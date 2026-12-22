import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';
import {installProfessionalPlannerFixture,importProfessional} from '../../tests/warehouse-planner-fixture.mjs';

const db=new URL(process.env.DATABASE_URL);
assert.equal(db.hostname,'127.0.0.1');
assert.equal(db.port,'54329');
assert.equal(db.pathname,'/book_staging');
const restore=await installProfessionalPlannerFixture();
const require=createRequire(import.meta.url);
const {PrismaClient}=require('@prisma/client');
const {InventoryService}=require('../dist/inventory/inventory.service.js');
const {InventoryCriteriaService}=require('../dist/inventory/inventory-criteria.service.js');
const {flushProfessionalWarehouseCosts}=require('../dist/inventory/professional-warehouse-cost-storage.js');
const {readProfessionalRecordStockFacts}=require('../dist/inventory/professional-record-stock-facts.js');
const {quoteWarehousePurchase}=await importProfessional('core/inventory/warehouse-pricing.js');
const prisma=new PrismaClient();
const service=new InventoryService(prisma,null,new InventoryCriteriaService(prisma));
const tenantId='unit-cost-smoke-'+randomUUID(), rollback=new Error('rollback smoke fixture');
const day=delta=>new Date(Date.now()+delta*86400000).toISOString().slice(0,10);
try{
  await prisma.$transaction(async tx=>{
    await tx.tenant.create({data:{id:tenantId,name:'Isolated warehouse pricing'}});
    let position=0;
    const create=(itemId,patch)=>tx.inventoryItem.create({data:{tenantId,itemId,name:itemId,position:++position,unit:'г',...patch}});
    const fresh=item=>tx.inventoryItem.findUnique({where:{id:item.id}});
    const finish=async item=>{
      await flushProfessionalWarehouseCosts(tx,tenantId,[item.id],1);
      const data=await fresh(item);
      return data.baseUnitPrice===null?null:Number(data.baseUnitPrice);
    };
    const rate=(item,date=day(0))=>service.consumptionUnitCostInTx(tx,tenantId,item,new Date(date+'T12:00:00Z'));
    const tube=await create('receipt-piece-tube',{receiptUnit:'шт.',packageQuantity:1,grossWeight:100,tareWeight:15,
      nominalQuantity:85,nominalUnit:'г',referencePrice:1389.75});
    assert.equal((await fresh(tube)).baseUnitPrice,null,'Queue must own recalculation, not the old SQL calculator');
    assert.equal(await finish(tube),16.35);
    const tubeOffer=await tx.inventorySupplierOffer.create({data:{tenantId,inventoryItemId:tube.id,offerId:'tube-primary',
      supplier:'Supplier',listPrice:1635,discountPercent:15,agreementPriced:true}});
    await tx.inventoryItem.update({where:{id:tube.id},data:{primaryOfferId:tubeOffer.offerId}});
    for(const unitsPerOffer of [1,170]){
      await tx.inventorySupplierOffer.update({where:{id:tubeOffer.id},data:{unitsPerOffer}});
      assert.equal(await finish(tube),16.35,'Supplier container counts cannot replace the observed net weight');
    }
    const display=quoteWarehousePurchase(await fresh(tube),{purchasePrice:1389.75,receiptUnit:'шт.'},32,'г');
    assert.equal(display.unitCost,16.35);assert.equal(display.amount,523.2);
    assert.equal(await rate(tube),display.unitCost);
    assert.equal(await rate(tube,'2012-01-01'),16.35,'When no historical quote exists, use the known current price without inventing a historical period');
    assert.equal(await tx.inventoryUnitCostPeriod.count({where:{tenantId,inventoryItemId:tube.id,effectiveFrom:{lt:new Date('2013-01-01T00:00:00Z')}}}),0);
    const bottle=await create('bottle',{unit:'мл',receiptUnit:'шт.',packageQuantity:1,
      nominalQuantity:250,nominalUnit:'мл',referencePrice:1000});
    assert.equal(await finish(bottle),4);
    const pieces=await create('pieces',{unit:'шт.',receiptUnit:'уп.',packageQuantity:12,referencePrice:1200});
    assert.equal(await finish(pieces),100);
    const unknown=await create('unknown',{receiptUnit:'шт.',packageQuantity:1,referencePrice:1389.75});
    assert.equal(await finish(unknown),null);
    const pack=await create('pack',{receiptUnit:'шт.',packageQuantity:85,referencePrice:1360});
    assert.equal(await finish(pack),16);
    const packOffer=await tx.inventorySupplierOffer.create({data:{tenantId,inventoryItemId:pack.id,offerId:'pack-primary',supplier:'Supplier',actualPrice:1360,unitsPerOffer:1}});
    await tx.inventoryItem.update({where:{id:pack.id},data:{primaryOfferId:packOffer.offerId}});
    assert.equal(await finish(pack),16);
    await tx.inventoryUnitCostPeriod.updateMany({where:{tenantId,inventoryItemId:pack.id},data:{unitCost:1360}});
    await tx.inventoryUnitCostPeriod.deleteMany({where:{tenantId,inventoryItemId:bottle.id}});
    for(const item of [pack,bottle])await tx.$queryRaw`SELECT 1 AS queued FROM (SELECT inventory_capture_item_catalog_periods(${tenantId},${item.id})) AS pending`;
    assert.equal(await finish(pack),16);
    assert.equal(await finish(bottle),4);
    assert.equal(await rate(unknown),null);

    const card=await create('timeline',{receiptUnit:'шт.',grossWeight:100,tareWeight:15});
    assert.equal(await finish(card),null);
    const offer=await tx.inventorySupplierOffer.create({data:{tenantId,inventoryItemId:card.id,offerId:'historical-primary',supplier:'Historical',actualPrice:1360}});
    await tx.inventoryItem.update({where:{id:card.id},data:{primaryOfferId:offer.offerId}});
    assert.equal(await finish(card),16);
    await tx.inventoryItem.update({where:{id:card.id},data:{grossWeight:102}});
    assert.equal(await finish(card),15.6322);
    await tx.inventoryItem.update({where:{id:card.id},data:{grossWeight:100}});
    const supplier=await tx.inventoryCounterparty.create({data:{tenantId,name:'Historical catalog fixture'}});
    const version=async(date,revision,price)=>{
      // Seed the required source bytes; the pricing regression uses the parsed rows below.
      const list=await tx.inventoryCounterpartyPriceList.create({data:{tenantId,counterpartyId:supplier.id,
        revision,filename:'catalog.xlsx',format:'xlsx',sha256:'catalog-'+revision,parserStatus:'READY',sourceFile:Buffer.from('isolated catalog fixture'),
        effectiveFrom:new Date(date+'T00:00:00Z'),historicalOnly:revision!==1}});
      const row=await tx.inventoryCounterpartyCatalogItem.create({data:{tenantId,priceListId:list.id,
        position:1,name:'Timeline',supplierSku:'same-article',actualPrice:price,unit:'г',packageQuantity:100}});
      return {list,row};
    };
    const active=await version(day(0),1,1360);
    await tx.inventorySupplierOffer.update({where:{id:offer.id},data:{counterpartyId:supplier.id,catalogItemId:active.row.id,supplierSku:'same-article'}});
    await version('2012-01-01',2,740);
    await version('2012-07-01',3,800);
    assert.equal(await finish(card),16,'Archived imports cannot overwrite the current edition');
    assert.equal(await rate(card,'2011-12-31'),16,'Use known current quote only when no dated price is available');
    assert.equal(await rate(card,'2012-06-30'),8.7059);
    assert.equal(await rate(card,'2012-07-01'),9.4118);

    const receipt=await service.createMovementInTx(tx,tenantId,{kind:'RECEIPT',occurredAt:day(-5)+'T10:00:00Z',
      lines:[{itemId:card.itemId,quantity:85,unitCost:10}]});
    const byMovement=id=>tx.inventoryMovementLine.findFirst({where:{tenantId,inventoryMovementId:id}});
    const current=await service.createMovementInTx(tx,tenantId,{kind:'CONSUMPTION',occurredAt:day(0)+'T10:00:00Z',
      lines:[{itemId:card.itemId,quantity:3}]});
    assert.equal(Number((await byMovement(current.id)).amount),48);
    assert.equal(Number((await tx.inventoryLot.findFirst({where:{tenantId,inventoryItemId:card.id}})).quantityRemaining),82);
    await tx.inventorySupplierOffer.update({where:{id:offer.id},data:{actualPrice:1020}});
    assert.equal(await finish(card),12);
    const historicId=await service.importMovement(tenantId,{kind:'CONSUMPTION',itemId:card.itemId,quantity:3,
      occurredAt:'2012-03-01T12:00:00Z'},'',tx);
    const historical=await tx.inventoryMovement.findFirst({where:{tenantId,movementId:historicId}});
    assert.equal(Number((await byMovement(historical.id)).amount),26.1177);
    await tx.record.create({data:{tenantId,recordId:'old-visit',data:{date:'2012-03-01'}}});
    await tx.inventoryMovement.update({where:{id:historical.id},data:{recordId:'old-visit',sourceType:'record-consumption',sourceId:'old-visit',procedureKey:'dye'}});
    const corrected=await version('2012-01-01',4,900);
    await tx.$queryRaw`SELECT 1 AS queued FROM (SELECT inventory_capture_catalog_periods(${tenantId},${corrected.list.id})) AS pending`;
    assert.equal(await finish(card),12);
    assert.equal(await rate(card,'2012-03-01'),10.5882);
    assert.equal(Number((await byMovement(historical.id)).amount),31.7647);
    await service.importMovement(tenantId,{kind:'CONSUMPTION',itemId:card.itemId,quantity:3,occurredAt:'2012-03-01T12:00:00Z',
      recordId:'old-visit',procedureKey:'dye'},historicId,tx);
    assert.equal(Number((await byMovement(historical.id)).amount),31.7647,'Repeat import preserves the saved rate');
    const facts=await readProfessionalRecordStockFacts(tx,tenantId,'old-visit',[card.itemId]);
    assert.equal(facts.record.date,'2012-03-01');
    assert.equal(Number(facts.movements[0].lines[0].amount),31.7647);
    assert.equal(Number((await byMovement(receipt.id)).unitCost),10,'A price revision must never rewrite the purchase receipt');
    assert.equal(Number((await byMovement(current.id)).amount),48,'Physical chronology rebuild must not rewrite undated saved cost');
    // Import itself must flush a pending dated revision before reading the
    // authoritative existing line. The precise raw amount is not a second
    // multiplication of the rounded display rate.
    const queued=await version('2012-01-01',5,1050);
    await tx.$queryRaw`SELECT 1 AS queued FROM (SELECT inventory_capture_catalog_periods(${tenantId},${queued.list.id})) AS pending`;
    await service.importMovement(tenantId,{kind:'CONSUMPTION',itemId:card.itemId,quantity:3,occurredAt:'2012-03-01T12:00:00Z',
      recordId:'old-visit',procedureKey:'dye'},historicId,tx);
    const repriced=await byMovement(historical.id);
    assert.equal(Number(repriced.unitCost),12.3529);
    assert.equal(Number(repriced.amount),37.0588,'Queued historical raw price survives identical import without rounding drift');
    await service.importMovement(tenantId,{kind:'CONSUMPTION',itemId:card.itemId,quantity:3,occurredAt:'2012-03-01T12:00:00Z',
      recordId:'old-visit',procedureKey:'dye'},historicId,tx);
    assert.equal(Number((await byMovement(historical.id)).amount),37.0588);
    assert.equal(Number((await byMovement(receipt.id)).unitCost),10);
    assert.equal(Number((await byMovement(current.id)).amount),48);


    const unknownReceipt=await service.createMovementInTx(tx,tenantId,{kind:'RECEIPT',lines:[{itemId:unknown.itemId,quantity:5}]});
    assert.equal((await byMovement(unknownReceipt.id)).costKnown,false);
    const unknownIssue=await service.createMovementInTx(tx,tenantId,{kind:'CONSUMPTION',lines:[{itemId:unknown.itemId,quantity:3}]});
    assert.equal((await byMovement(unknownIssue.id)).costKnown,false);
    const receiptOnly=await create('receipt-only',{});
    await service.createMovementInTx(tx,tenantId,{kind:'RECEIPT',lines:[{itemId:receiptOnly.itemId,quantity:20,unitCost:100}]});
    assert.equal(await rate(receiptOnly),null,'A receipt cannot invent a catalog period');
    for(const rules of [[{unit:'г',stockPerUnit:1}],[]]){
      const weight={itemId:'owner-card',unit:'шт.',receiptUnit:'шт.',packageQuantity:1,grossWeight:107,tareWeight:20,
        nominalQuantity:87,nominalUnit:'г',consumeUnit:'г',conversionRules:rules};
      const actual=quoteWarehousePurchase(weight,{purchasePrice:1075.25,receiptUnit:'шт.'},30,'г');
      assert.equal(actual.unitCost,12.3592);
      assert.equal(actual.amount,370.7759);
      assert.equal(Number(actual.amount.toFixed(2)),Number((actual.unitCost*30).toFixed(2)));
    }
    throw rollback;
  },{timeout:60000});
} catch(error){ if(error!==rollback)throw error; }
finally{restore();await prisma.$disconnect();}
console.log('PASS: Professional historical prices, PostgreSQL queue, known and unknown stock units, and saved expense and receipt parity');
