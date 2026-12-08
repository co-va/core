
import assert from 'node:assert/strict';
import test from 'node:test';
import {randomUUID} from 'node:crypto';
import {createRequire} from 'node:module';

const root=new URL(process.env.DATABASE_URL);
assert.equal(root.hostname,'127.0.0.1');
assert.equal(root.port,'54329');
assert.equal(root.pathname,'/book_staging');
const require=createRequire(new URL('../server/package.json',import.meta.url));
const {PrismaService}=require('./dist/prisma.service.js');
const {InventoryService}=require('./dist/inventory/inventory.service.js');
const {InventoryCriteriaService}=require('./dist/inventory/inventory-criteria.service.js');
const {FinanceService}=require('./dist/finance/finance.service.js');
const {PaymentSettlementService}=require('./dist/finance/payment-settlement.service.js');
test('sale and stock commit together, with no synthetic appointment',async()=>{
 const db=new PrismaService();
 const finance=new FinanceService(db,null);
 const inv=new InventoryService(db,finance,new InventoryCriteriaService(db));
 const payments=new PaymentSettlementService(db,finance,inv);
 try {
 const tenant=await db.tenant.create({data:{name:'Synthetic sale'}});
 const tenantId=tenant.id, itemId='fixture-sale-shampoo', workplace='fixture-studio';
 const account=await db.platformAccount.create({data:{email:randomUUID()+'@example.invalid',passwordHash:'fixture'}});
 const profile=await db.profile.create({data:{tenantId,platformAccountId:account.id,key:'profile',
   phones:[],telegrams:[],emails:[],customProfessions:[]}});
 await db.workplace.create({data:{tenantId,profileId:profile.id,key:workplace,name:'Synthetic studio',links:[]}});
 await db.businessAuxiliaryState.create({data:{tenantId,data:{wallets:[{id:'cash',name:'Касса'},{id:'card',name:'Карта'}]}}});
 await db.inventoryItem.create({data:{tenantId,itemId,name:'Товар',position:1,unit:'шт.',canSell:true,saleUnit:'шт.',salePrice:1000,saleQuantity:1}});
 await db.$transaction(tx=>inv.createMovementInTx(tx,tenantId,{kind:'RECEIPT',occurredAt:new Date(Date.now()-86400000).toISOString(),
   lines:[{itemId,quantity:3,unitCost:500}]}),{timeout:30000});
 const saleId=randomUUID();
 const input=(id,quantity,received=quantity*1000)=>({
   source:{type:'standalone-sale',id},workplace,occurredAt:new Date().toISOString(),
   saleItems:[{inventoryItemId:itemId,quantity,unit:'шт.',unitPrice:1000}],
   settlement:{items:[{sourceType:'product',sourceId:itemId,name:'Товар',price:quantity*1000}],planTotal:quantity*1000},
   allocations:[{walletId:'cash',walletName:'Касса',amount:received}],serviceAmount:received,
 });
 const tried=async(id,job)=>{await assert.rejects(job);
   assert.equal(await db.financeOperation.count({where:{tenantId,sourceId:id}}),0);
   assert.equal(await db.inventoryMovement.count({where:{tenantId,sourceId:id}}),0);};
 const invalidItemId=randomUUID();const invalidItemSale=input(invalidItemId,1);
 invalidItemSale.saleItems[0].inventoryItemId='unknown-product';
 await tried(invalidItemId,payments.recordPayment(tenantId,invalidItemSale));
 const underpaid=randomUUID();await tried(underpaid,payments.recordPayment(tenantId,input(underpaid,2,1000)));
 const clientKey='fixture-client';
 await db.person.create({data:{tenantId,key:clientKey,data:{key:clientKey,name:'Тестовый клиент'}}});
 const noClient=input(randomUUID(),1), anonymous=await payments.recordPayment(tenantId,noClient);
 assert.equal(anonymous.payment.state,'paid');
 assert.deepEqual(anonymous.financePatch.operation.data.person,{});
 await payments.recordRefund(tenantId,anonymous.financePatch.operation.operationId,{amount:1000,walletId:'cash',walletName:'Касса',occurredAt:new Date().toISOString()});
 const badClient=randomUUID();
 await tried(badClient,payments.recordPayment(tenantId,{...input(badClient,1),person:{key:'unknown'}}));
 const shot={...input(saleId,2),person:{key:clientKey,name:'Неверное имя из запроса'},
   allocations:[{walletId:'cash',walletName:'Касса',amount:800},{walletId:'card',walletName:'Карта',amount:1200}]};
 const paid=await payments.recordPayment(tenantId,shot);
 assert.equal(paid.financePatch.operation.data.person.name,'Тестовый клиент');
 assert.equal(paid.payment.state,'paid');
 const receiptId=paid.financePatch.operation.operationId;
 const again=await payments.recordPayment(tenantId,shot);
 assert.equal(again.financePatch.operation.operationId,receiptId);
 assert.equal(await db.record.count({where:{tenantId}}),0);
 assert.equal(await db.financeOperation.count({where:{tenantId,sourceId:saleId,kind:'payment'}}),1);
 const walletRows=await db.financeLedgerEntry.findMany({where:{tenantId,sourceType:'standalone-sale',sourceId:saleId},orderBy:{walletId:'asc'}});
 assert.deepEqual(walletRows.map(row=>[row.walletId,Number(row.amount)]),[['card',1200],['cash',800]]);
 const movements=async()=>db.inventoryMovement.findMany({where:{tenantId,sourceType:'standalone-sale',sourceId:saleId},include:{lines:true}});
 assert.deepEqual((await movements()).map(row=>[row.kind,row.recordId,Number(row.lines[0].quantity)]),[['SALE','',2]]);
 await assert.rejects(payments.recordRefund(tenantId,receiptId,{amount:500,walletId:'cash',walletName:'Касса',occurredAt:new Date().toISOString()}),/полный возврат/);
 await payments.recordRefund(tenantId,receiptId,{amount:2000,walletId:'cash',walletName:'Касса',occurredAt:new Date().toISOString()});
 assert.deepEqual((await movements()).map(row=>[row.kind,Number(row.lines[0].quantity)]).sort(),[['RETURN',2],['SALE',2]]);
 assert.equal(await db.financeOperation.count({where:{tenantId,sourceId:saleId,kind:'refund'}}),1);
 } finally {await db.$disconnect();}
});
