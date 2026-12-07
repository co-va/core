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
const { InventoryCriteriaService }=require('./dist/inventory/inventory-criteria.service.js');
const { InventoryCriteriaRecoveryService }=require('./dist/inventory/inventory-criteria-recovery.service.js');
const { InventoryOrderExportService }=require('./dist/inventory/inventory-order-export.service.js');
const { JwtAuthGuard }=require('./dist/auth/jwt-auth.guard.js');
const { FinanceService }=require('./dist/finance/finance.service.js');
const { ProfessionalWarehouseCostWorker }=require('./dist/inventory/professional-warehouse-cost-worker.js');

test('warehouse moves through the published Core HTTP contract using only the paired Professional planner',async()=>{
  const db=new PrismaService(), actualFetch=globalThis.fetch;
  let professional,core,worker;
  try {
    const tenantId=(await db.tenant.create({data:{name:'Warehouse acceptance '+randomUUID()}})).id;
    const foreignId=(await db.tenant.create({data:{name:'Unrelated isolated tenant '+randomUUID()}})).id;
    const fixtureToken=randomUUID();
    const finance=new FinanceService(db,null);
    const criteria=new InventoryCriteriaService(db), warehouse=new InventoryService(db,finance,criteria);
    const testModule=await Test.createTestingModule({
      controllers:[InventoryController],
      providers:[
        {provide:InventoryService,useValue:warehouse},
        {provide:InventoryCriteriaService,useValue:criteria},
        {provide:InventoryCriteriaRecoveryService,useValue:{}},
        {provide:InventoryOrderExportService,useValue:{}},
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
    professional=await startProfessionalBackend({port:0});
    const host='http://127.0.0.1:'+professional.address().port;
    let down=null;
    const requests=[];
    globalThis.fetch=(input,init)=>{
      const url=String(input),prefix='https://prof.va-tools.ru/api/professional/inventory/';
      if(!url.startsWith(prefix))return actualFetch(input,init);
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
        method,headers:{authorization:'Bearer '+fixtureToken,'content-type':'application/json'},
        ...(body===undefined?{}:{body:JSON.stringify(body)}),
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
    const products=packages=>[{itemId:'colour',packages,sku:'OLD',offerId}];
    const find=()=>db.inventoryPurchaseOrder.findFirst({where:{tenantId},include:{lines:true}});
    await call('POST','/orders',{lines:products(2)});
    let order=await find(), orderPath='/orders/'+order.orderId;
    assert.deepEqual(order.lines.map(x=>[x.name,x.offerId,x.packages,Number(x.packPrice),x.sku]),[['Краситель',offerId,2,765,'OLD']]);
    await call('POST',orderPath+'/counterparty',{counterpartyId:party});
    await call('PUT',orderPath,{supplier:'Поставка',note:'Проверка',lines:products(3)});
    await call('PUT',orderPath,{supplier:'Другой',lines:products(3)},/Поставщик не соответствует/);
    await call('PUT',orderPath,{supplier:'Поставка',lines:[...products(1),...products(1)]},/повторяется/);
    await call('PUT',orderPath,{supplier:'Поставка',lines:[{itemId:foreign.itemId,packages:1}]},/не найден|не\s?доступ|склад/i);
    down='lines';
    await call('PUT',orderPath,{supplier:'Поставка',note:'Не сохранять',lines:products(1)},/Professional не подтвердил/);
    down=null;
    order=await find();
    assert.equal(order.note,'Проверка');assert.equal(order.lines[0].packages,3);
    await call('POST',orderPath+'/receive',{receivedAt:new Date().toISOString(),allocations:[]},/только оплаченный заказ/i);
    const payment={walletId:'isolated-wallet',walletName:'Только тестовая проводка'};
    down='pay';
    await call('POST',orderPath+'/pay',payment,/Professional не подтвердил/);
    down=null;
    assert.equal((await find()).status,'formed');
    assert.equal(await db.financeOperation.count({where:{tenantId}}),0);
    await call('POST',orderPath+'/pay',payment);
    await call('POST',orderPath+'/pay',payment);
    assert.equal((await find()).status,'paid');
    const ledger=await db.financeOperation.findMany({where:{tenantId,sourceId:order.orderId},include:{ledgerEntries:true}});
    assert.equal(ledger.length,1);
    assert.deepEqual(ledger[0].ledgerEntries.map(entry=>[entry.walletId,entry.direction,Number(entry.amount)]),
      [['isolated-wallet','OUT',2295]]);
    await call('DELETE',orderPath,undefined,/только неоплаченный/);

    const now=new Date().toISOString();
    const lineId=order.lines[0].id;
    const receipt=packages=>({receivedAt:now,
      allocations:[{lineId,itemId:item.itemId,storageLocationId:'primary',packages}],
      rejections:[{lineId,itemId:item.itemId,packages:1,reason:'Брак упаковки'}],
    });
    await call('POST',orderPath+'/receive',receipt(1),/точно совпадать/);
    assert.equal((await find()).status,'paid');
    await call('POST',orderPath+'/receive',receipt(2));
    await call('POST',orderPath+'/receive',receipt(2));
    assert.equal((await find()).status,'received');
    const receipts=await db.inventoryMovement.findMany({where:{tenantId,sourceId:order.orderId,sourceType:'inventory-purchase-order'},include:{lines:true}});
    assert.equal(receipts.length,1);
    assert.deepEqual(receipts[0].lines.map(line=>[Number(line.quantity),Number(line.unitCost),line.containerDelta]),[[170,9,2]]);

    const requestReturn={returnId:'same-return',storageLocationId:'primary',occurredAt:now,
      lines:[{lineId,itemId:item.itemId,packages:1,reason:'Тест возврата'}]};
    await call('POST',orderPath+'/supplier-returns',requestReturn);
    await call('POST',orderPath+'/supplier-returns',requestReturn);
    const claims=await db.inventorySupplierClaim.findMany({where:{tenantId,orderId:order.orderId}});
    assert.deepEqual(claims.map(claim=>[claim.sourceKind,claim.packages,Number(claim.amount)]).sort(),
      [['receipt-rejection',1,765],['supplier-return',1,765]]);
    assert.equal(await db.inventoryMovement.count({where:{tenantId,kind:'SUPPLIER_RETURN'}}),1);

    const changedOffer=await call('PUT','/items/colour/offers/'+offerId,{actualPrice:850});
    const pending=changedOffer.items.find(entry=>entry.itemId==='colour');
    assert.equal(pending.pricingPending,true);
    assert.equal(pending.baseUnitPrice,null);
    worker=new ProfessionalWarehouseCostWorker(db);
    worker.onApplicationBootstrap();
    const start=Date.now();
    const key={tenantId,inventoryItemId:item.id};
    let queued=await db.inventoryCostRefresh.findUnique({where:{tenantId_inventoryItemId:key}});
    assert.ok(queued,'An offer change must enqueue durable recalculation');
    while(queued && Date.now()-start<20000){
      await new Promise(resolve=>setTimeout(resolve,200));
      queued=await db.inventoryCostRefresh.findUnique({where:{tenantId_inventoryItemId:key}});
    }
    assert.equal(queued,null,'The automatic pricing worker clears the item only after committing its refreshed rate');
    assert.equal(Number((await db.inventoryMovementLine.findFirst({where:{tenantId,inventoryMovementId:receipts[0].id}})).unitCost),9,
      'Supplier quote changes must not rewrite a receipt price');
    const read=await call('GET','');
    const row=read.items.find(entry=>entry.itemId==='colour');
    assert.equal(row.balance,85);
    assert.equal(row.containerCount,1);
    assert.equal(row.pricingPending,false);
    assert.equal(row.baseUnitPrice,10);
    const {projectStockItem}=await import(pathToFileURL(join(pro,'core/inventory/data.js')).href);
    const projection=projectStockItem(row);
    assert.equal(projection.basePrice,850);
    assert.equal(projection.balanceInThresholdUnit,1);
    assert.equal(projection.thresholdStockFactor,85);

    const location=(await call('POST','/storage-locations',{name:'Выезд'})).storageLocations.find(row=>row.name==='Выезд').locationId;
    await call('PUT','/items/colour/targets',{mode:'locations',locations:[{locationId:location,targetStock:2}]});
    await call('POST','/transfers',{transferId:'move-one',fromLocationId:'primary',toLocationId:location,
      lines:[{itemId:'colour',fullBalance:true}]});
    const afterMove=(await call('GET','')).items.find(entry=>entry.itemId==='colour');
    assert.equal(afterMove.balance,85);
    assert.equal(afterMove.locationBalances.find(row=>row.locationId===location).balance,85);
    await call('PUT','/storage-locations/'+location,{archived:true},/с остатками/);

    const prior=(await call('GET','/criteria')).find(row=>row.id==='manufacturer');
    assert.equal(prior.values[0].name,'Тест');
    const criterion=(await call('POST','/criteria',{name:'Тест группы',color:'none'})).find(row=>row.name==='Тест группы');
    assert.equal(criterion.color,'none');
    for(const expected of ['stock-card','stock-ranks','stock-supplier-offer','purchase-order-change','lines','supplier','pay','receipt',
        'return','lot-rebuild','warehouse-timeline','stock-targets','storage-location','transfer','inventory-criteria'])
      assert.ok(requests.includes(expected),'Missing Professional decision: '+expected);
  } finally {
    worker?.onModuleDestroy();
    globalThis.fetch=actualFetch;
    if(core)await core.close();
    if(professional)await new Promise(resolve=>professional.close(resolve));
    await db.$disconnect();
  }
});
