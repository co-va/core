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
    const now = new Date();
    await service.createMovementInTx(tx,tenantId,{kind:'RECEIPT',occurredAt:old.toISOString(),lines:[{itemId:'tube',quantity:85,unitCost:10}]});
    const expense = (quantity, date, historical=false) => service.createMovementInTx(tx,tenantId,{
      kind:'CONSUMPTION',occurredAt:date.toISOString(),lines:[{itemId:'tube',quantity}],
    },{historicalConsumption:historical});
    const lineFor = async movement => tx.inventoryMovementLine.findFirst({where:{tenantId,inventoryMovementId:movement.id}});
    const first = await expense(3,now);
    assert.equal(Number((await lineFor(first)).amount),48);
    assert.equal(Number((await lineFor(first)).unitCost),16);
    assert.equal(Number((await tx.inventoryLot.findFirst({where:{tenantId,inventoryItemId:card.id}})).quantityRemaining),82);
    await tx.inventorySupplierOffer.update({where:{id:offer.id},data:{actualPrice:1020}});
    assert.equal(Number((await load()).baseUnitPrice),12);
    const second=await expense(3,new Date(now.getTime()+1));
    assert.equal(Number((await lineFor(second)).amount),36);
    assert.equal(Number((await lineFor(first)).amount),48);
    const earlier=await expense(2,new Date(old.getTime()+1000),true);
    assert.equal(Number((await lineFor(earlier)).amount),20);
    assert.equal(Number((await lineFor(first)).amount),48,'Physical chronology rebuild must not change saved consumption');
    assert.equal(Number((await lineFor(second)).amount),36);
    assert.equal(Number((await tx.inventoryLot.findFirst({where:{tenantId,inventoryItemId:card.id}})).quantityRemaining),77);
    await tx.inventoryItem.create({data:{tenantId,itemId:'unknown',name:'Unknown',position:2,unit:'г'}});
    const unpricedReceipt = await service.createMovementInTx(tx,tenantId,{kind:'RECEIPT',lines:[{itemId:'unknown',quantity:5}]});
    assert.equal((await lineFor(unpricedReceipt)).costKnown,false);
    assert.equal((await tx.inventoryItem.findUnique({where:{tenantId_itemId:{tenantId,itemId:'unknown'}}})).baseUnitPrice,null);
    const unknown=await service.createMovementInTx(tx,tenantId,{kind:'CONSUMPTION',lines:[{itemId:'unknown',quantity:3}]});
    assert.equal((await lineFor(unknown)).costKnown,false);
    await tx.inventorySupplierOffer.update({where:{id:offer.id},data:{listPrice:1275,discountPercent:20,agreementPriced:true}});
    assert.equal(Number((await load()).baseUnitPrice),12);
    await tx.inventorySupplierOffer.update({where:{id:offer.id},data:{unitsPerOffer:170}});
    assert.equal(Number((await load()).baseUnitPrice),6);
    throw rollback;
  },{timeout:60000});
} catch(error) {
  if(error!==rollback) throw error;
} finally { await prisma.$disconnect(); }
console.log('PASS: PostgreSQL persisted unit cost, supplier edits, current and dated expenses, unchanged historical amounts and physical lots');
