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
assert.equal(dbUrl.hostname,'127.0.0.1');
assert.equal(dbUrl.port,'54329');
assert.equal(dbUrl.pathname,'/book_staging');

const runtime=readFileSync(join(root,'server/src/inventory/inventory.service.ts'),'utf8');
assert.doesNotMatch(runtime,/async preparePurchaseOrderLines|resolveInventoryBasePricing|const chronological|normalizedMovementLines|function optionalSaleMarkup/);
const require=createRequire(join(root,'server/package.json'));
const { Test }=require('@nestjs/testing');
const { UnauthorizedException }=require('@nestjs/common');
const { PrismaService }=require('./dist/prisma.service.js');
const { InventoryService }=require('./dist/inventory/inventory.service.js');
const { InventoryController }=require('./dist/inventory/inventory.controller.js');
const { InventoryCounterpartyController }=require('./dist/inventory/inventory-counterparty.controller.js');
const { InventoryCounterpartyService }=require('./dist/inventory/inventory-counterparty.service.js');
const ExcelJS=require('exceljs');
const { InventoryCriteriaService }=require('./dist/inventory/inventory-criteria.service.js');
const { InventoryCriteriaRecoveryService }=require('./dist/inventory/inventory-criteria-recovery.service.js');
const { InventoryOrderExportService }=require('./dist/inventory/inventory-order-export.service.js');
const { JwtAuthGuard }=require('./dist/auth/jwt-auth.guard.js');
const { FinanceService }=require('./dist/finance/finance.service.js');
const { ProfessionalWarehouseCostWorker }=require('./dist/inventory/professional-warehouse-cost-worker.js');

test('historical order review rolls back and apply preserves dates, numbers, payment and stock',async()=>{
  const db=new PrismaService(), actualFetch=globalThis.fetch;
  let professional,core,worker;
  try {
    const tenantId=(await db.tenant.create({data:{name:'Warehouse acceptance '+randomUUID()}})).id;
    const foreignId=(await db.tenant.create({data:{name:'Unrelated isolated tenant '+randomUUID()}})).id;
    const fixtureToken=randomUUID();
    const finance=new FinanceService(db,null);
    const criteria=new InventoryCriteriaService(db), warehouse=new InventoryService(db,finance,criteria);
    const testModule=await Test.createTestingModule({
      controllers:[InventoryController,InventoryCounterpartyController],
      providers:[
        {provide:InventoryService,useValue:warehouse},
        {provide:InventoryCounterpartyService,useValue:new InventoryCounterpartyService(db,{resolveCapability:async()=>({enabled:true})})},
        {provide:InventoryCriteriaService,useValue:criteria},
        {provide:InventoryCriteriaRecoveryService,useValue:{}},
        {provide:InventoryOrderExportService,useValue:new InventoryOrderExportService(db)},
      ],
    }).overrideGuard(JwtAuthGuard).useValue({canActivate(context) {
      const request=context.switchToHttp().getRequest();
      if(request.headers.authorization!=='Bearer '+fixtureToken)throw new UnauthorizedException();
      request.auth={tenantId,platformAccountId:'local-test',role:'OWNER'};
      return true;
    }}).compile();
    core=testModule.createNestApplication({logger:false});
    await core.listen(0,'127.0.0.1');
    const endpoint=await core.getUrl();
    const {startProfessionalBackend}=await import(pathToFileURL(join(pro,'backend/server.mjs')).href);
    professional=await startProfessionalBackend({port:0,coreOrigin:endpoint});
    const host='http://127.0.0.1:'+professional.address().port;
    let down=null;
    const requests=[];
    globalThis.fetch=(input,init)=>{
      const url=String(input),prefix='https://prof.va-tools.ru/api/professional/inventory/';
      if(url==='https://prof.va-tools.ru/api/professional/finance/payment-plan')
        return actualFetch(host+'/finance/payment-plan',init);
      if(!url.startsWith(prefix))return actualFetch(input,init);
      if(url.includes('/orders/')&&url.includes('/export/')) {
        requests.push('order-export');
        assert.equal(new Headers(init.headers).get('authorization'),'Bearer '+fixtureToken);
        assert.equal(init.redirect,'error');
        return actualFetch(host+'/inventory/'+url.slice(prefix.length),init);
      }
      const body=JSON.parse(init.body);
      requests.push(body.intent);
      assert.equal(init.redirect,'error');
      assert.equal('tenantId' in body.facts,false,'Planner receives scoped domain facts, not tenant credentials');
      assert.equal(Object.keys(init.headers).some(key=>key.toLowerCase()==='authorization'),false);
      return down===body.intent?Promise.resolve(new Response('{}',{status:503}))
        :actualFetch(host+'/inventory/'+url.slice(prefix.length),init);
    };
    const call=async(method,path,body,error)=>{
      const response=await actualFetch(endpoint+'/inventory'+path,{
        method,headers:{authorization:'Bearer '+fixtureToken,...(body instanceof FormData?{}:{'content-type':'application/json'})},
        ...(body===undefined?{}:{body:body instanceof FormData?body:JSON.stringify(body)}),
      });
      const json=await response.json();
      if(error) { assert.ok(response.status>=400,JSON.stringify(json)); assert.match(String(json.message),error); }
      else assert.ok(response.ok,response.status+' '+JSON.stringify(json));
      return json;
    };
    assert.equal((await actualFetch(endpoint+'/inventory')).status,401);

    const party=(await db.inventoryCounterparty.create({data:{tenantId,name:'Поставка'}})).id;
    await call('POST','/items',{itemId:'colour',unit:'г',name:'Краситель',sku:'OLD',barcode:'123456789',
      manufacturer:'Тест',packageQuantity:85,receiptUnit:'шт.',consumeUnit:'г',grossWeight:95,tareWeight:10,
      containerCount:0,referencePrice:999,canSell:true,saleUnit:'г',minStock:0});
    const item=await db.inventoryItem.findUnique({where:{tenantId_itemId:{tenantId,itemId:'colour'}}});
    assert.ok(item);
    const a=await call('POST','/items/colour/offers',{supplier:'Поставка',actualPrice:765,unitsPerOffer:85,supplierSku:'OLD'});
    const offerId=a.items.find(row=>row.itemId==='colour').supplierOffers[0].offerId;
    await call('PUT','/items/colour/primary-offer',{offerId});
    const stockBefore=(await call('GET','')).items.find(row=>row.itemId==='colour');
    assert.equal(stockBefore.pricingPending,true);
    assert.equal(stockBefore.baseUnitPrice,null);
    assert.equal(Object.hasOwn(stockBefore,'basePrice'),false);
    assert.equal(Object.hasOwn(stockBefore.supplierOffers[0],'effectivePrice'),false);

    const foreign=await db.inventoryItem.create({data:{tenantId:foreignId,itemId:'private-other',name:'Foreign fixture',unit:'шт.',position:1}});

    const prefix='/orders/history-import';
    assert.deepEqual(await call('GET',prefix),{version:1});
    const {planHistoricalOrderRows}=await import(pathToFileURL(join(pro,'core/inventory/order-history-plan.js')));
    await db.inventoryItem.create({data:{tenantId,itemId:'promo',name:'Промопозиция',sku:'PROMO1',unit:'шт.',position:2}});
    const fileOrders=[{group:'1',date:'2024-11-02',paid:'2024-11-06',invoice:'00081',wallet:'Тестовая касса',
      supplier:'Поставка',note:'Из старого счёта',lines:[{article:'OLD',packages:2,price:139.75},{article:'OLD',packages:1,price:0},{article:'PROMO1',packages:1,price:1}]},
      {group:'2',date:'2024-11-03',supplier:'Поставка',invoice:'00082',lines:[{name:'Краситель',packages:1,price:null}]}];
    const input=planHistoricalOrderRows(fileOrders,{companies:[{id:party,name:'Поставка'}],
      items:[{itemId:'colour',name:'Краситель',supplierOffers:[{offerId,supplier:'Поставка',supplierSku:'OLD'}]},{itemId:'promo',name:'Промопозиция',sku:'PROMO1'}],
      wallets:[{id:'cash',name:'Тестовая касса'}],existing:[]});
    assert.deepEqual(input.issues,[]);
    const checkDb=async (orders,payments)=>{
      assert.equal(await db.inventoryPurchaseOrder.count({where:{tenantId}}),orders);
      assert.equal(await db.financeOperation.count({where:{tenantId}}),payments);
      assert.equal(await db.inventoryMovement.count({where:{tenantId}}),0);
      assert.equal(await db.inventoryLot.count({where:{tenantId}}),0);
    };
    const plan={orders:input.plan};
    assert.deepEqual(await call('POST',prefix+'/preview',plan),{created:2,existing:0,paid:1});
    await checkDb(0,0);
    assert.deepEqual(await call('POST',prefix+'/apply',plan),{created:2,existing:0,paid:1});
    await checkDb(2,1);
    const orders=await db.inventoryPurchaseOrder.findMany({where:{tenantId},orderBy:{displaySequence:'asc'},include:{lines:{orderBy:{position:'asc'}}}});
    assert.deepEqual(orders.map(o=>[o.displaySequence,o.supplierInvoiceNumber,o.status,o.createdAt.toISOString().slice(0,10)]),
      [[1,'00081','paid','2024-11-02'],[2,'00082','formed','2024-11-03']]);
    assert.deepEqual(orders.map(o=>o.lines.map(l=>[l.packages,Number(l.packPrice),l.invoicePriceExplicitZero,l.invoicePriceLocked])),[[[2,139.75,false,true],[1,0,true,true],[1,1,false,true]],[[1,0,false,true]]]);
    const after=(await call('GET','')).items.find(row=>row.itemId==='colour');
    assert.deepEqual(after.supplierOffers,stockBefore.supplierOffers,'invoice does not change current catalogue prices');
    assert.equal(orders[0].paidAt.toISOString().slice(0,10),'2024-11-06');
    assert.equal(orders[1].paidAt,null);
    const financeSaved=await db.financeOperation.findFirst({where:{tenantId,sourceId:orders[0].orderId},include:{ledgerEntries:true}});
    assert.deepEqual(financeSaved.ledgerEntries.map(entry=>[entry.walletId,entry.direction,Number(entry.amount)]).sort((a,b)=>a[2]-b[2]),[['cash','OUT',1],['cash','OUT',279.50]]);
    assert.deepEqual(await call('POST',prefix+'/apply',plan),{created:0,existing:2,paid:0});
    await checkDb(2,1);
    const more={orders:[{...input.plan[1],invoice:'00083'},{...input.plan[1],invoice:'00084',lines:[{itemId:foreign.itemId,packages:1,packPrice:100}]}]};
    const invalid=await actualFetch(endpoint+'/inventory'+prefix+'/apply',{method:'POST',
      headers:{authorization:'Bearer '+fixtureToken,'content-type':'application/json'},body:JSON.stringify(more)});
    assert.equal(invalid.ok,false);
    await checkDb(2,1);
    assert.ok(requests.includes('lines'),'Core used the paired Professional line planner');
  } finally {
    worker?.onModuleDestroy();
    globalThis.fetch=actualFetch;
    if(core)await core.close();
    if(professional)await new Promise(resolve=>professional.close(resolve));
    await db.$disconnect();
  }
});
