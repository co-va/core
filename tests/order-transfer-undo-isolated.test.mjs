import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { installProfessionalPlannerFixture } from './warehouse-planner-fixture.mjs';
const require=createRequire(import.meta.url);
require('../server/node_modules/reflect-metadata');
const {PrismaClient}=require('../server/node_modules/@prisma/client');
const {FinanceService}=require('../server/dist/finance/finance.service.js');
const {InventoryService}=require('../server/dist/inventory/inventory.service.js');
const restoreFetch=await installProfessionalPlannerFixture();
const db=new PrismaClient();
const tenantId='undo-order-test';
const service=new InventoryService(db,{cancelInventoryPurchaseExpenseInTx:async()=>{}});
service.snapshot=()=>db.inventoryPurchaseOrder.findMany({where:{tenantId},include:{lines:{orderBy:{position:'asc'}}}});
const lookup=orderId=>db.inventoryPurchaseOrder.findUnique({where:{tenantId_orderId:{tenantId,orderId}},include:{lines:{orderBy:{position:'asc'}}}});
const childFor=parentOrderId=>db.inventoryPurchaseOrder.findUnique({where:{tenantId_parentOrderId:{tenantId,parentOrderId}},include:{lines:true}});
const lines=[
  {tenantId,itemId:'a',name:'Оттенок',position:0,unit:'г',packages:2,packPrice:125.5,packageSize:85,offerId:'offer-a',sku:'A01'},
  {tenantId,itemId:'b',name:'Оксидант',position:1,unit:'мл',packages:1,packPrice:155,packageSize:100},
];
const open=async(orderId,displaySequence)=>{
  const order=await db.inventoryPurchaseOrder.create({data:{tenantId,orderId,displaySequence,supplier:'Тестовый поставщик',
    lines:{create:lines}} ,include:{lines:{orderBy:{position:'asc'}}}});
  await service.deferPurchaseOrder(tenantId,orderId,{expectedUpdatedAt:order.updatedAt.toISOString(),entries:[{lineId:order.lines[0].id,packages:2}]});
  return childFor(orderId);
};
const undo=(child,expected=child.updatedAt.toISOString())=>service.undoDeferredPurchaseOrderLine(tenantId,child.orderId,{
  lineId:child.lines[0].id,expectedUpdatedAt:expected,
});
const shape=order=>order.lines.map(row=>[row.itemId,row.packages,Number(row.packPrice),row.sku]);
try{
  const c1=await open('first',1);
  assert.equal(c1.deferredDetails[0].undoSource.packPrice,125.5);
  await assert.rejects(undo(c1,'2000-01-01T00:00:00.000Z'),/изменился/);
  await undo(c1);
  assert.deepEqual(shape(await lookup('first')),[['a',2,125.5,'A01'],['b',1,155,'']]);
  assert.equal(await childFor('first'),null);
  const c2=await open('second',2);
  await db.inventoryPurchaseOrder.update({where:{tenantId_orderId:{tenantId,orderId:'second'}},data:{status:'paid',financeOperationId:'test-payment'}});
  const paid=await lookup('second');
  await undo(c2);
  const stillPaid=await lookup('second');
  assert.deepEqual(shape(stillPaid),shape(paid),'Removing a follow-up item cannot change the paid order lines');
  assert.equal(stillPaid.status,'paid');
  assert.equal(stillPaid.financeOperationId,'test-payment');
  assert.equal(await childFor('second'),null);
  await service.cancelPurchaseOrderPayment(tenantId,'second',{financeOperationId:'test-payment'});
  const restoredSecond=await lookup('second');
  assert.equal(restoredSecond.status,'formed');
  assert.deepEqual(shape(restoredSecond),[['a',2,125.5,'A01'],['b',1,155,'']]);
  assert.equal(await childFor('second'),null,'The restored item belongs to the original, not a recreated child');
  assert.equal(restoredSecond.deferredDetails,null,'No pending or historical removal remains after payment cancellation');
  const c3=await open('third',3);
  await db.inventoryPurchaseOrder.update({where:{tenantId_orderId:{tenantId,orderId:'third'}},data:{status:'paid',financeOperationId:'test-cancel-payment'}});
  await service.cancelPurchaseOrderPayment(tenantId,'third',{financeOperationId:'test-cancel-payment'});
  const restoredThird=await lookup('third');
  const retainedChild=await childFor('third');
  assert.equal(restoredThird.status,'formed');
  assert.equal(retainedChild.orderId,c3.orderId,'Undoing payment leaves the linked order visible');
  assert.deepEqual(shape(restoredThird),[['b',1,155,'']],'Every item that remained in the original survives payment cancellation');
  assert.deepEqual(shape(retainedChild),shape(c3),'Every deferred item stays in the same linked order after payment cancellation');
  assert.equal(restoredThird.financeOperationId,'');
  assert.equal(await db.inventoryMovement.count({where:{tenantId}}),0);
  assert.equal(await db.inventorySupplierClaim.count({where:{tenantId}}),0);
  assert.equal(await db.financeOperation.count({where:{tenantId}}),0);
  console.log('PASS: database round trip, paid source preserved, no cancelled history, payment cancellation leaves the follow-up');

  // Use the real finance service here, not the stub used above to isolate
  // the single-line and concurrency cases. This DB is created for this CI job.
  await db.tenant.create({data:{id:tenantId,name:'Изолированный тест заказа'}});
  const real=new InventoryService(db,new FinanceService(db,undefined));
  real.snapshot=service.snapshot;
  const mixed=await db.inventoryPurchaseOrder.create({data:{tenantId,orderId:'mixed',displaySequence:4,supplier:'Тестовый поставщик',
    lines:{create:[...lines,{tenantId,itemId:'c',name:'Перчатки',position:2,unit:'шт',packages:1,packPrice:300,packageSize:1,sku:'C01'}]}},
    include:{lines:{orderBy:{position:'asc'}}}});
  await real.deferPurchaseOrder(tenantId,'mixed',{expectedUpdatedAt:mixed.updatedAt.toISOString(),
    entries:mixed.lines.slice(0,2).map(row=>({lineId:row.id,packages:row.packages}))});
  const mixedChild=await childFor('mixed');
  assert.equal(mixedChild.lines.length,2);
  await real.payPurchaseOrder(tenantId,'mixed',{walletId:'isolated-wallet',walletName:'Тестовый кошелёк'});
  const mixedPaid=await lookup('mixed');
  assert.equal(mixedPaid.status,'paid');
  assert.deepEqual(shape(mixedPaid),[['c',1,300,'C01']]);
  const financeOperationId=mixedPaid.financeOperationId;
  const ledger=()=>db.financeLedgerEntry.findMany({where:{tenantId,sourceType:'inventory-purchase-order',sourceId:'mixed'},orderBy:{direction:'asc'}});
  const shapeLedger=rows=>rows.map(row=>[row.walletId,row.direction,Number(row.amount)]);
  assert.deepEqual(shapeLedger(await ledger()),[['isolated-wallet','OUT',300]]);
  await real.undoDeferredPurchaseOrderLine(tenantId,mixedChild.orderId,{lineId:mixedChild.lines.find(row=>row.itemId==='a').id,
    expectedUpdatedAt:mixedChild.updatedAt.toISOString()});
  assert.deepEqual(shape(await lookup('mixed')),[['c',1,300,'C01']]);
  assert.deepEqual(shapeLedger(await ledger()),[['isolated-wallet','OUT',300]]);
  await real.cancelPurchaseOrderPayment(tenantId,'mixed',{financeOperationId});
  await real.cancelPurchaseOrderPayment(tenantId,'mixed',{financeOperationId});
  const finalMixed=await lookup('mixed'), finalChild=await childFor('mixed');
  assert.equal(finalMixed.status,'formed');
  assert.equal(finalMixed.deferredDetails,null);
  assert.deepEqual(shape(finalMixed),[['a',2,125.5,'A01'],['c',1,300,'C01']]);
  assert.equal(finalChild.orderId,mixedChild.orderId);
  assert.deepEqual(shape(finalChild),shape(mixedChild).filter(([itemId])=>itemId==='b'));
  assert.deepEqual(shapeLedger(await ledger()),[['isolated-wallet','IN',300],['isolated-wallet','OUT',300]]);
  console.log('PASS: mixed transfer and actual wallet cancellation, once, in PostgreSQL');

  // A supplier sent 8G instead of 8C: persist only what was actually delivered.
  await db.inventoryItem.createMany({data:[
    {tenantId,itemId:'8c',name:'8C',sku:'8C',unit:'г',packageQuantity:85,position:1},
    {tenantId,itemId:'8g',name:'8G',sku:'8G',unit:'г',packageQuantity:85,position:2},
  ]});
  await db.inventoryPurchaseOrder.create({data:{tenantId,orderId:'replacement',displaySequence:5,supplier:'Тестовый поставщик',
    lines:{create:[{tenantId,itemId:'8c',name:'8C',sku:'8C',unit:'г',packageSize:85,packages:1,packPrice:300,position:0}]}}});
  await real.payPurchaseOrder(tenantId,'replacement',{walletId:'isolated-wallet',walletName:'Тестовый кошелёк'});
  const replacementPaid=await lookup('replacement');
  const receivedAt=new Date().toISOString();
  await real.receivePurchaseOrder(tenantId,'replacement',{receivedAt,storageLocationId:'primary',
    expectedUpdatedAt:replacementPaid.updatedAt.toISOString(),
    discrepancies:[{lineId:replacementPaid.lines[0].id,packages:1,replacementItemId:'8g'}]});
  const replacementReceived=await lookup('replacement'), missing=await childFor('replacement');
  assert.equal(replacementReceived.status,'received');
  assert.deepEqual(replacementReceived.receiptDetails.actual.map(row=>[row.itemId,row.packages]),[['8g',1]]);
  assert.deepEqual(missing.lines.map(row=>[row.itemId,row.packages]),[['8c',1]]);
  const inbound=await db.inventoryMovement.findMany({where:{tenantId,sourceType:'inventory-purchase-order',sourceId:'replacement'},
    include:{lines:{include:{item:true}}}});
  assert.equal(inbound.length,1);
  assert.deepEqual(inbound[0].lines.map(row=>[row.item.itemId,row.storageLocationId,Number(row.quantity),row.direction]),
    [['8g','primary',85,'IN']]);
  assert.equal(await db.inventorySupplierClaim.count({where:{tenantId,orderId:'replacement'}}),0);
  console.log('PASS: actual 8G on the primary shelf; ordered 8C stays in the linked order');
}finally{restoreFetch();await db.$disconnect();}
