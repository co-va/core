import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';
const require = createRequire(import.meta.url);
const { PrismaClient } = require('@prisma/client');
const { InventoryService } = require('../dist/inventory/inventory.service.js');
const { InventoryCriteriaService } = require('../dist/inventory/inventory-criteria.service.js');
const prisma = new PrismaClient();
const service = new InventoryService(prisma, null, new InventoryCriteriaService(prisma));
const tenantId = 'unit-cost-smoke-' + randomUUID();
const rollback = new Error('rollback smoke fixture');
try {
  await prisma.$transaction(async tx => {
    await tx.tenant.create({data:{id:tenantId,name:'Isolated unit cost smoke'}});
    // Regression: a receipt of one physical tube must not be interpreted
    // as one gram of usable contents. The persisted/API rate is 16.35 ₽/g.
    const tube = await tx.inventoryItem.create({data:{tenantId,itemId:'receipt-piece-tube',name:'Receipt piece tube',position:10,unit:'г',receiptUnit:'шт.',packageQuantity:1,grossWeight:100,tareWeight:15,nominalQuantity:85,nominalUnit:'г',referencePrice:1389.75}});
    assert.equal(Number((await tx.inventoryItem.findUnique({where:{id:tube.id}})).baseUnitPrice),16.35);
    const tubeOffer=await tx.inventorySupplierOffer.create({data:{tenantId,inventoryItemId:tube.id,offerId:'receipt-piece-primary',supplier:'Supplier',listPrice:1635,discountPercent:15,agreementPriced:true}});
    await tx.inventoryItem.update({where:{id:tube.id},data:{primaryOfferId:tubeOffer.offerId}});
    assert.equal(Number((await tx.inventoryItem.findUnique({where:{id:tube.id}})).baseUnitPrice),16.35);
    const tubeQuote=await new InventoryService(tx,null,new InventoryCriteriaService(tx)).quoteConsumptionCosts(tenantId,{rows:[{itemId:'receipt-piece-tube',quantity:32,unit:'г'}]});
    assert.equal(tubeQuote.rows[0].unitCost,16.35);
    assert.equal(tubeQuote.rows[0].amount,523.2);
    const stockView = await new InventoryService(tx,null,new InventoryCriteriaService(tx)).snapshot(tenantId);
    const displayedTube = stockView.items.find(item => item.itemId === 'receipt-piece-tube');
    assert.ok(displayedTube);
    assert.equal(displayedTube.consumeUnitPrice, tubeQuote.rows[0].unitCost, 'Card and current expenses use the same rate');
    assert.equal(displayedTube.consumeUnitPrice, 16.35, 'One tube is not one gram');
    const tubeHistory=await new InventoryService(tx,null,new InventoryCriteriaService(tx)).itemCostHistory(tenantId,'receipt-piece-tube');
    assert.equal(tubeHistory.unitCost,displayedTube.consumeUnitPrice);
    assert.equal(tubeHistory.purchasePrice,1389.75);
    assert.equal(tubeHistory.contents,85);
    assert.equal(tubeHistory.net,85);
    assert.equal(tubeHistory.status,'known');
    assert.equal(tubeHistory.periods[0].unitCost,16.35);
    assert.equal(tubeHistory.periods[0].receiptEquivalent,1389.75);
    await assert.rejects(()=>new InventoryService(tx,null,new InventoryCriteriaService(tx)).itemCostHistory('other-tenant','receipt-piece-tube'),/Складская позиция не найдена/);

    await tx.inventorySupplierOffer.update({where:{id:tubeOffer.id},data:{unitsPerOffer:1}});
    assert.equal(Number((await tx.inventoryItem.findUnique({where:{id:tube.id}})).baseUnitPrice),16.35,'Legacy one piece is not one gram');
    const onePrice=await new InventoryService(tx,null,new InventoryCriteriaService(tx)).quoteConsumptionCosts(tenantId,{date:'2012-01-01',rows:[{itemId:'receipt-piece-tube',quantity:32,unit:'г'}]});
    assert.equal(onePrice.rows[0].amount,523.2,'First catalog rate extends backwards');
    const bottle=await tx.inventoryItem.create({data:{tenantId,itemId:'receipt-piece-bottle',name:'Bottle',position:11,unit:'мл',receiptUnit:'шт.',packageQuantity:1,nominalQuantity:250,nominalUnit:'мл',referencePrice:1000}});
    assert.equal(Number((await tx.inventoryItem.findUnique({where:{id:bottle.id}})).baseUnitPrice),4);
    const pieces=await tx.inventoryItem.create({data:{tenantId,itemId:'receipt-pack-pieces',name:'Pack',position:12,unit:'шт.',receiptUnit:'уп.',packageQuantity:12,referencePrice:1200}});
    assert.equal(Number((await tx.inventoryItem.findUnique({where:{id:pieces.id}})).baseUnitPrice),100);
    const unknownPiece=await tx.inventoryItem.create({data:{tenantId,itemId:'receipt-unknown-content',name:'Unknown contents',position:13,unit:'г',receiptUnit:'шт.',packageQuantity:1,referencePrice:1389.75}});
    assert.equal((await tx.inventoryItem.findUnique({where:{id:unknownPiece.id}})).baseUnitPrice,null);
    const unknownHistory=await new InventoryService(tx,null,new InventoryCriteriaService(tx)).itemCostHistory(tenantId,'receipt-unknown-content');
    assert.equal(unknownHistory.purchasePrice,1389.75);
    assert.equal(unknownHistory.unitCost,null);
    assert.equal(unknownHistory.status,'missing-period');
    assert.deepEqual(unknownHistory.periods,[]);

    // Explicit stock quantity on older cards is also known content, not a tube count.
    const packaged=await tx.inventoryItem.create({data:{tenantId,itemId:'documented-pack',name:'Documented pack',position:15,unit:'г',receiptUnit:'шт.',packageQuantity:85,referencePrice:1360}});
    assert.equal(Number((await tx.inventoryItem.findUnique({where:{id:packaged.id}})).baseUnitPrice),16);
    const packagedOffer=await tx.inventorySupplierOffer.create({data:{tenantId,inventoryItemId:packaged.id,offerId:'documented-primary',supplier:'Supplier',actualPrice:1360,unitsPerOffer:1}});
    await tx.inventoryItem.update({where:{id:packaged.id},data:{primaryOfferId:packagedOffer.offerId}});
    assert.equal(Number((await tx.inventoryItem.findUnique({where:{id:packaged.id}})).baseUnitPrice),16);
    const packagedQuote=await new InventoryService(tx,null,new InventoryCriteriaService(tx)).quoteConsumptionCosts(tenantId,{date:'2012-01-01',rows:[{itemId:'documented-pack',quantity:16,unit:'г'},{itemId:'receipt-unknown-content',quantity:16,unit:'г'}]});
    assert.equal(packagedQuote.rows[0].unitCost,16);
    assert.equal(packagedQuote.rows[0].amount,256);
    assert.equal(packagedQuote.rows[1].amount,null);
    // Reproduce corrupted derived data. Rebuild from the actual source
    // using the same single writer used by price import and correction.
    await tx.inventoryUnitCostPeriod.updateMany({where:{tenantId,inventoryItemId:packaged.id},data:{unitCost:1360}});
    await tx.$executeRaw`UPDATE "InventoryItem" SET "baseUnitPrice"=NULL WHERE "id"=${bottle.id}`;
    await tx.inventoryUnitCostPeriod.deleteMany({where:{tenantId,inventoryItemId:bottle.id}});
    for(const id of [packaged.id,bottle.id]){
      await tx.$queryRaw`SELECT 1 AS rebuilt FROM (SELECT inventory_capture_item_catalog_periods(${tenantId},${id})) AS rates`;
    }
    const repairedQuote=await new InventoryService(tx,null,new InventoryCriteriaService(tx)).quoteConsumptionCosts(tenantId,{date:'2012-01-01',rows:[{itemId:'documented-pack',quantity:16,unit:'г'},{itemId:'receipt-piece-bottle',quantity:10,unit:'мл'}]});
    assert.deepEqual(repairedQuote.rows.map(({unitCost,amount})=>({unitCost,amount})),[{unitCost:16,amount:256},{unitCost:4,amount:40}]);
    assert.equal(Number((await tx.inventoryItem.findUnique({where:{id:packaged.id}})).baseUnitPrice),16,'A correct purchase rate is not modified by repair');
    // A supplier's nominal quantity never overrides the known net contents of one tube.
    await tx.inventorySupplierOffer.update({where:{id:tubeOffer.id},data:{unitsPerOffer:170}});
    assert.equal(Number((await tx.inventoryItem.findUnique({where:{id:tube.id}})).baseUnitPrice),16.35);
    const card = await tx.inventoryItem.create({data:{tenantId,itemId:'tube',name:'Tube',position:1,unit:'г',receiptUnit:'шт.',grossWeight:100,tareWeight:15}});
    const load = () => tx.inventoryItem.findUnique({where:{id:card.id}});
    assert.equal((await load()).baseUnitPrice,null);
    const offer = await tx.inventorySupplierOffer.create({data:{tenantId,inventoryItemId:card.id,offerId:'primary',supplier:'Supplier',actualPrice:1360}});
    await tx.inventoryItem.update({where:{id:card.id},data:{primaryOfferId:offer.offerId}});
    assert.equal(Number((await load()).baseUnitPrice),16);
    await tx.inventoryItem.update({where:{id:card.id},data:{grossWeight:102}});
    assert.equal(Number((await load()).baseUnitPrice),15.6322);
    await tx.inventoryItem.update({where:{id:card.id},data:{grossWeight:100}});
    const old = new Date(Date.now()-86400000*5);
    // Archived catalog prices are independent of current purchase/discount.
    const supplier = await tx.inventoryCounterparty.create({data:{tenantId,name:'Catalog supplier'}});
    const makeCatalog = async (date,revision,price,historicalOnly) => {
      const list = await tx.inventoryCounterpartyPriceList.create({data:{tenantId,counterpartyId:supplier.id,
        revision,filename:'catalog.xlsx',format:'xlsx',sha256:'catalog-'+revision,sourceFile:Buffer.from('test'),
        effectiveFrom:new Date(date+'T00:00:00Z'),historicalOnly}});
      const row = await tx.inventoryCounterpartyCatalogItem.create({data:{tenantId,priceListId:list.id,
        position:1,name:'Tube',supplierSku:'same-article',actualPrice:price,unit:'г',packageQuantity:100}});
      return {list,row};
    };
    const current=await makeCatalog(new Date().toISOString().slice(0,10),1,1360,false);
    await tx.inventorySupplierOffer.update({where:{id:offer.id},data:{counterpartyId:supplier.id,catalogItemId:current.row.id,supplierSku:'same-article'}});
    const archive=await makeCatalog('2012-01-01',2,740,true);
    const archive2=await makeCatalog('2012-07-01',3,800,true);
    for(const version of [archive,archive2])
      await tx.$queryRaw`SELECT 1 AS saved FROM (SELECT inventory_capture_catalog_periods(${tenantId},${version.list.id})) AS periods`;
    assert.equal(Number((await load()).baseUnitPrice),16,'Archived imports cannot overwrite current card');
    const frozen=await tx.inventoryUnitCostPeriod.findMany({where:{tenantId,inventoryItemId:card.id,effectiveFrom:{lt:new Date('2013-01-01')}}});
    assert.deepEqual(frozen.sort((a,b)=>a.effectiveFrom-b.effectiveFrom).map(x=>Number(x.unitCost)),[8.7059,9.4118]);
    assert.equal(await service.consumptionUnitCostInTx(tx,tenantId,await load(),new Date('2012-06-30')),8.7059);
    assert.equal(await service.consumptionUnitCostInTx(tx,tenantId,await load(),new Date('2012-07-01')),9.4118);
    assert.equal(await service.consumptionUnitCostInTx(tx,tenantId,await load(),new Date('2011-12-31')),8.7059);
    const timelineHistory=await new InventoryService(tx,null,new InventoryCriteriaService(tx)).itemCostHistory(tenantId,'tube');
    assert.deepEqual(timelineHistory.periods.slice(0,2).map(p=>[p.effectiveFrom,p.effectiveTo,p.unitCost]),[
      ['2012-01-01','2012-07-01',8.7059],['2012-07-01',timelineHistory.periods[2].effectiveFrom,9.4118]]);
    assert.equal(timelineHistory.periods[0].counterpartyName,'Catalog supplier');
    assert.equal(timelineHistory.unitCost,16);

    const now = new Date();
    await service.createMovementInTx(tx,tenantId,{kind:'RECEIPT',occurredAt:old.toISOString(),lines:[{itemId:'tube',quantity:85,unitCost:10}]});
    const expense = (quantity, date) => service.createMovementInTx(tx,tenantId,{
      kind:'CONSUMPTION',occurredAt:date.toISOString(),lines:[{itemId:'tube',quantity}],
    });
    const lineFor = async movement => tx.inventoryMovementLine.findFirst({where:{tenantId,inventoryMovementId:movement.id}});
    const first = await expense(3,now);
    assert.equal(Number((await lineFor(first)).amount),48);
    assert.equal(Number((await lineFor(first)).unitCost),16);
    assert.equal(Number((await tx.inventoryLot.findFirst({where:{tenantId,inventoryItemId:card.id}})).quantityRemaining),82);
    await tx.inventorySupplierOffer.update({where:{id:offer.id},data:{actualPrice:1020}});
    assert.equal(Number((await load()).baseUnitPrice),12);
    const historicalImport=await service.importMovement(tenantId,{kind:'CONSUMPTION',itemId:'tube',quantity:3,occurredAt:'2012-03-01T12:00:00Z'},'',tx);
    const importedMovement=await tx.inventoryMovement.findFirst({where:{tenantId,movementId:historicalImport}});
    assert.equal(Number((await lineFor(importedMovement)).unitCost),8.7059);
    assert.equal(Number((await lineFor(importedMovement)).amount),26.1177);
    await tx.inventoryMovement.update({where:{id:importedMovement.id},data:{recordId:'old-visit',procedureKey:'dye'}});
    const transactionalService = new InventoryService(tx, null, new InventoryCriteriaService(tx));
    const historicalView=await transactionalService.recordConsumptionCosts(tenantId,'old-visit');
    assert.equal(historicalView.total,26.1177);
    assert.deepEqual(historicalView.rows.map(({quantity,unitCost,amount})=>({quantity,unitCost,amount})),[{quantity:3,unitCost:8.7059,amount:26.1177}]);
    const quote=await transactionalService.quoteConsumptionCosts(tenantId,{rows:[{itemId:'tube',quantity:3,unit:'г'},{itemId:'tube',unit:'г'}]});
    assert.equal(quote.total,36);
    assert.equal(quote.rows[0].unitCost,12);
    assert.equal(quote.rows[0].amount,36);
    assert.equal(quote.rows[1].amount,null);
    assert.equal(quote.complete,false);
    // A dated catalog changes valuation for that date, not the physical or acquisition ledger.
    const revised=await makeCatalog('2012-01-01',4,900,true);
    await tx.$queryRaw`SELECT 1 AS saved FROM (SELECT inventory_capture_catalog_periods(${tenantId},${revised.list.id})) AS periods`;
    assert.equal(Number((await lineFor(importedMovement)).amount),31.7646,'Changed period materializes affected saved expense');
    await service.importMovement(tenantId,{kind:'CONSUMPTION',itemId:'tube',quantity:3,occurredAt:'2012-03-01T12:00:00Z',recordId:'old-visit',procedureKey:'dye'},historicalImport,tx);
    assert.equal(Number((await lineFor(importedMovement)).amount),31.7646,'Repeat import preserves the materialized amount');
    assert.equal(Number((await load()).baseUnitPrice),12);
    assert.equal(await service.consumptionUnitCostInTx(tx,tenantId,await load(),new Date('2012-03-01')),10.5882);
    const revisedView=await transactionalService.recordConsumptionCosts(tenantId,'old-visit');
    assert.equal(revisedView.total,31.7646,'Saved visit uses the same corrected dated rate');
    const datedQuote=await transactionalService.quoteConsumptionCosts(tenantId,{date:'2012-03-01',rows:[{itemId:'tube',quantity:3,unit:'г'}]});
    assert.equal(datedQuote.rows[0].amount,31.7646);
    assert.equal(datedQuote.rows[0].pricePeriod.catalogId,revised.list.id);
    assert.equal(datedQuote.rows[0].pricePeriod.effectiveFrom,'2012-01-01');
    assert.equal(datedQuote.rows[0].pricePeriod.effectiveTo,'2012-07-01');
    assert.deepEqual(revisedView.rows[0].pricePeriod,datedQuote.rows[0].pricePeriod);
    const earliestQuote=await transactionalService.quoteConsumptionCosts(tenantId,{date:'2000-01-01',rows:[{itemId:'tube',quantity:3,unit:'г'}]});
    assert.equal(earliestQuote.rows[0].amount,31.7646);
    const nextPeriodQuote=await transactionalService.quoteConsumptionCosts(tenantId,{date:'2012-07-01',rows:[{itemId:'tube',quantity:3,unit:'г'}]});
    assert.equal(nextPeriodQuote.rows[0].amount,28.2354);
    const second=await expense(3,new Date(now.getTime()+1));
    assert.equal(Number((await lineFor(second)).amount),36);
    assert.equal(Number((await lineFor(first)).amount),48);
    const earlier=await expense(2,new Date(old.getTime()+1000));
    assert.equal(Number((await lineFor(earlier)).amount),18.8236,'The applicable July 2012 catalog rate is 800/85 until superseded');
    assert.equal(Number((await lineFor(first)).amount),48,'Physical chronology rebuild must not change saved movement ledger');
    assert.equal(Number((await lineFor(second)).amount),36);
    assert.equal(Number((await tx.inventoryLot.findFirst({where:{tenantId,inventoryItemId:card.id}})).quantityRemaining),77);
    await tx.inventoryItem.create({data:{tenantId,itemId:'unknown',name:'Unknown',position:2,unit:'г'}});
    const unpricedReceipt = await service.createMovementInTx(tx,tenantId,{kind:'RECEIPT',lines:[{itemId:'unknown',quantity:5}]});
    assert.equal((await lineFor(unpricedReceipt)).costKnown,false);
    assert.equal((await tx.inventoryItem.findUnique({where:{tenantId_itemId:{tenantId,itemId:'unknown'}}})).baseUnitPrice,null);
    const unknown=await service.createMovementInTx(tx,tenantId,{kind:'CONSUMPTION',lines:[{itemId:'unknown',quantity:3}]});
    assert.equal((await lineFor(unknown)).costKnown,false);
    const receiptOnly=await tx.inventoryItem.create({data:{tenantId,itemId:'receipt-only',name:'Receipt only',position:14,unit:'г'}});
    await service.createMovementInTx(tx,tenantId,{kind:'RECEIPT',lines:[{itemId:'receipt-only',quantity:20,unitCost:100}]});
    assert.equal(await tx.inventoryUnitCostPeriod.count({where:{tenantId,inventoryItemId:receiptOnly.id,unitCost:{not:null}}}),0,'An invoice receipt must not invent a price-list period');
    const receiptQuote=await transactionalService.quoteConsumptionCosts(tenantId,{rows:[{itemId:'receipt-only',unit:'г',quantity:1}]});
    assert.equal(receiptQuote.rows[0].amount,null);
    const datedRecord=await tx.record.create({data:{tenantId,recordId:'dated-visit',data:{date:'2012-03-01'}}});
    const authoritative=await transactionalService.quoteConsumptionCosts(tenantId,{recordId:datedRecord.recordId,date:'2099-01-01',rows:[{itemId:'tube',unit:'г',quantity:3}]});
    assert.equal(authoritative.rows[0].amount,31.7646,'Record date, not device date or current price, determines the quote');
    await tx.inventorySupplierOffer.update({where:{id:offer.id},data:{listPrice:1275,discountPercent:20,agreementPriced:true}});
    assert.equal(Number((await load()).baseUnitPrice),12);
    await tx.inventorySupplierOffer.update({where:{id:offer.id},data:{unitsPerOffer:170}});
    assert.equal(Number((await load()).baseUnitPrice),12);
    // A stored whole tube may be consumed in grams. Price must not round
    // the 1/85 physical conversion to three decimals before multiplication.
    const pieceTube=await tx.inventoryItem.create({data:{tenantId,itemId:'whole-piece-tube',name:'Whole piece tube',position:16,unit:'шт.',receiptUnit:'шт.',packageQuantity:1,grossWeight:100,tareWeight:15,nominalQuantity:85,nominalUnit:'г',consumeUnit:'г',referencePrice:1360,conversionRules:[{unit:'г',stockPerUnit:1/85}]}});
    const pieceQuote=await transactionalService.quoteConsumptionCosts(tenantId,{rows:[{itemId:pieceTube.itemId,quantity:16,unit:'г'}]});
    assert.equal(pieceQuote.rows[0].unitCost,16);
    assert.equal(pieceQuote.rows[0].amount,256);
    const pieceCard=(await transactionalService.snapshot(tenantId)).items.find(item=>item.itemId===pieceTube.itemId);
    assert.equal(pieceCard.consumeUnitPrice,16);

    // Exact user-reported card: 1075.25 for one 107g bottle, 20g tare.
    // Saved legacy conversion or a missing conversion must not set the price of one gram.
    const realTube=await tx.inventoryItem.create({data:{tenantId,itemId:'reported-liquid-11n',name:'Reported liquid 11N',position:17,unit:'шт.',receiptUnit:'шт.',packageQuantity:1,grossWeight:107,tareWeight:20,nominalQuantity:87,nominalUnit:'г',consumeUnit:'г',referencePrice:1075.25,conversionRules:[{unit:'г',stockPerUnit:1}]}});
    const reportedQuote=()=>transactionalService.quoteConsumptionCosts(tenantId,{date:'2012-01-01',rows:[{itemId:realTube.itemId,quantity:10,unit:'г'}]});
    for(const conversionRules of [[{unit:'г',stockPerUnit:1}],[]]){
      await tx.inventoryItem.update({where:{id:realTube.id},data:{conversionRules}});
      const actual=(await reportedQuote()).rows[0];
      assert.equal(actual.unitCost,12.3592);
      assert.equal(actual.amount,123.592);
      assert.equal((await transactionalService.snapshot(tenantId)).items.find(item=>item.itemId===realTube.itemId).consumeUnitPrice,12.3592);
    }

    // Owner's exact card: 1075.25 / (107 - 20). Both legacy shapes
    // must return the same rate and amount without editing the card.
    const realPiece=await tx.inventoryItem.create({data:{tenantId,itemId:'owner-card-87',name:'87 gram fixture',position:17,unit:'шт.',receiptUnit:'шт.',packageQuantity:1,grossWeight:107,tareWeight:20,nominalQuantity:87,nominalUnit:'г',consumeUnit:'г',referencePrice:1075.25,conversionRules:[{unit:'г',stockPerUnit:1}]}});
    for(const rules of [[{unit:'г',stockPerUnit:1}],[]]){
      await tx.inventoryItem.update({where:{id:realPiece.id},data:{conversionRules:rules}});
      const actual=await transactionalService.quoteConsumptionCosts(tenantId,{date:'2012-01-01',rows:[{itemId:realPiece.itemId,quantity:30,unit:'г'}]});
      assert.equal(actual.rows[0].unitCost,12.3592);
      assert.equal(actual.rows[0].amount,370.776);
      assert.equal((await transactionalService.snapshot(tenantId)).items.find(item=>item.itemId===realPiece.itemId).consumeUnitPrice,12.3592);
    }
    // Stale movement money is not an alternative price source.
    await tx.inventoryMovementLine.update({where:{id:(await lineFor(importedMovement)).id},data:{unitCost:1360,amount:4080}});
    assert.equal((await transactionalService.recordConsumptionCosts(tenantId,'old-visit')).total,31.7646);
    throw rollback;
  },{timeout:60000});
} catch(error) {
  if(error!==rollback) throw error;
} finally { await prisma.$disconnect(); }
console.log('PASS: PostgreSQL unified price timeline, corrected historical valuation, preserved physical quantities and acquisition ledger');
