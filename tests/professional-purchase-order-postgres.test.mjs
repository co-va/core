import assert from 'node:assert/strict';
import test from 'node:test';
import {randomUUID} from 'node:crypto';
import {createRequire} from 'node:module';
import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';

const root=process.env.CORE_RECIPE_TEST_ROOT,pro=process.env.PROFESSIONAL_PAYMENT_TEST_ROOT;
assert.ok(root&&pro);
const dbUrl=new URL(process.env.DATABASE_URL);
assert.equal(dbUrl.hostname,'127.0.0.1');assert.equal(dbUrl.port,'54329');assert.equal(dbUrl.pathname,'/book_staging');
const runtime=readFileSync(join(root,'server/src/inventory/inventory.service.ts'),'utf8');
assert.doesNotMatch(runtime,/async preparePurchaseOrderLines|const plannedReceipts = receiptParts\.map/);
const require=createRequire(join(root,'server/package.json'));
const {PrismaService}=require('./dist/prisma.service.js');
const {InventoryService}=require('./dist/inventory/inventory.service.js');
const {FinanceService}=require('./dist/finance/finance.service.js');
const {InventoryCriteriaService}=require('./dist/inventory/inventory-criteria.service.js');

test('existing Core order operations persist only the plan from Professional',async()=>{
  const db=new PrismaService();
  const actualFetch=globalThis.fetch;
  let professional;
  try{
    const tenant=(await db.tenant.create({data:{name:'Paired order '+randomUUID()}})).id;
    const warehouse=new InventoryService(db,new FinanceService(db,null),new InventoryCriteriaService(db));
    const supplier=(await db.inventoryCounterparty.create({data:{tenantId:tenant,name:'Поставка'}})).id;
    const item=await db.inventoryItem.create({data:{tenantId:tenant,itemId:'colour',unit:'г',name:'Краситель',
      sku:'OLD',barcode:'123456789',manufacturer:'Тест',packageQuantity:85,referencePrice:999,primaryOfferId:'supplier-active',position:1}});
    await db.inventorySupplierOffer.create({data:{tenantId:tenant,inventoryItemId:item.id,offerId:'supplier-active',
      supplier:'Поставка',actualPrice:765,unitsPerOffer:85,supplierSku:'OLD'}});
    const {startProfessionalBackend}=await import(pathToFileURL(join(pro,'backend/server.mjs')).href);
    professional=await startProfessionalBackend({port:0});
    const host='http://127.0.0.1:'+professional.address().port;
    let offline=false;const requests=[];
    globalThis.fetch=(input,init)=>{
      if(String(input)!=='https://prof.va-tools.ru/api/professional/inventory/purchase-order-plan')return actualFetch(input,init);
      const body=JSON.parse(init.body);requests.push(body.intent);
      assert.equal(init.redirect,'error');
      assert.equal('tenantId' in body.facts,false,'Planner receives no tenant secret or credentials');
      return offline?Promise.resolve(new Response('{}',{status:503})):actualFetch(host+'/inventory/purchase-order-plan',init);
    };
    const products=packages=>[{itemId:'colour',packages,sku:'OLD',offerId:'supplier-active'}];
    const find=()=>db.inventoryPurchaseOrder.findFirst({where:{tenantId:tenant},include:{lines:true}});
    await warehouse.createPurchaseOrder(tenant,{lines:products(2)});
    let order=await find();
    assert.deepEqual(order.lines.map(x=>[x.name,x.offerId,x.packages,Number(x.packPrice),x.sku]),[['Краситель','supplier-active',2,765,'OLD']]);
    await warehouse.assignPurchaseOrderCounterparty(tenant,order.orderId,{counterpartyId:supplier});
    order=await find();assert.equal(order.supplier,'Поставка');
    await warehouse.updatePurchaseOrder(tenant,order.orderId,{supplier:'Поставка',note:'Проверка',lines:products(3)});
    order=await find();assert.deepEqual(order.lines.map(x=>[x.packages,Number(x.packPrice)]),[[3,765]]);
    await assert.rejects(warehouse.updatePurchaseOrder(tenant,order.orderId,{supplier:'Не тот поставщик',lines:products(1)}),/Поставщик не соответствует/);
    await assert.rejects(warehouse.updatePurchaseOrder(tenant,order.orderId,{supplier:'Поставка',lines:[...products(1),...products(1)]}),/повторяется/);
    offline=true;
    await assert.rejects(warehouse.updatePurchaseOrder(tenant,order.orderId,{supplier:'Поставка',note:'Не записывать',lines:products(1)}),/Professional не подтвердил/);
    order=await find();assert.equal(order.note,'Проверка');assert.equal(order.lines[0].packages,3);
    assert.deepEqual(requests,['lines','supplier','lines','lines','lines','lines']);
    offline=false;
    await db.inventoryPurchaseOrder.update({where:{id:order.id},data:{status:'paid',financeOperationId:'isolated-payment',paidAt:new Date()}});
    const receipt=packages=>({receivedAt:new Date().toISOString(),
      allocations:[{lineId:order.lines[0].id,itemId:item.itemId,storageLocationId:'primary',packages}],
      rejections:[{lineId:order.lines[0].id,itemId:item.itemId,packages:1,reason:'Брак упаковки'}],
    });
    await assert.rejects(warehouse.receivePurchaseOrder(tenant,order.orderId,receipt(1)),/точно совпадать/);
    assert.equal((await find()).status,'paid');
    await warehouse.receivePurchaseOrder(tenant,order.orderId,receipt(2));
    assert.equal((await find()).status,'received');
    await warehouse.receivePurchaseOrder(tenant,order.orderId,receipt(2));
    const moves=await db.inventoryMovement.findMany({where:{tenantId:tenant,sourceId:order.orderId,sourceType:'inventory-purchase-order'},include:{lines:true}});
    assert.equal(moves.length,1);
    assert.deepEqual(moves[0].lines.map(line=>[Number(line.quantity),Number(line.unitCost),line.containerDelta]),[[170,9,2]]);
    const claims=await db.inventorySupplierClaim.findMany({where:{tenantId:tenant,orderId:order.orderId}});
    assert.deepEqual(claims.map(claim=>[claim.packages,Number(claim.amount),claim.reason]),[[1,765,'Брак упаковки']]);
  }finally{globalThis.fetch=actualFetch;if(professional)await new Promise(resolve=>professional.close(resolve));await db.$disconnect();}
});
