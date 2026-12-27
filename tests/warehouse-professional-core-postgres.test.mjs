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
    const products=packages=>[{itemId:'colour',packages,sku:'OLD',offerId}];
    const find=()=>db.inventoryPurchaseOrder.findFirst({where:{tenantId},include:{lines:true}});
    await call('POST','/orders',{lines:products(2)});
    let order=await find(), orderPath='/orders/'+order.orderId;
    assert.deepEqual(order.lines.map(x=>[x.name,x.offerId,x.packages,Number(x.packPrice),x.sku]),[['Краситель',offerId,2,765,'OLD']]);
    const csvScope=await call('GET',orderPath+'/export-data');
    assert.deepEqual(csvScope.lines,[{article:'OLD',name:'Краситель',packages:2}]);
    for(const format of ['xlsx','pdf']){
      const response=await actualFetch(endpoint+'/inventory'+orderPath+'/export/'+format,{
        headers:{authorization:'Bearer '+fixtureToken},
      });
      assert.equal(response.status,200,await response.clone().text());
      assert.equal(response.headers.get('cache-control'),'private, no-store');
      const bytes=Buffer.from(await response.arrayBuffer());
      if(format==='pdf')assert.equal(bytes.subarray(0,5).toString(),'%PDF-');
      else {
        const workbook=new ExcelJS.Workbook();
        await workbook.xlsx.load(bytes);
        const sheet=workbook.getWorksheet('Заказ');
        assert.equal(sheet.getCell('A2').value,'OLD');
        assert.equal(sheet.getCell('B2').value,'Краситель');
        assert.equal(sheet.getCell('C2').value,2);
        assert.equal(sheet.columnCount,3,'Export must not leak stock or prices');
      }
    }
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
    const readOrderRows=async()=> (await call('GET','')).orders;
    const initialList=(await readOrderRows()).find(row=>row.orderId===order.orderId);
    assert.equal(initialList.draftListSupported,true);
    const frozenLine=initialList.lines[0],availabilityPath=orderPath+'/line-availability';
    await call('PATCH',availabilityPath,{expectedUpdatedAt:initialList.updatedAt,changes:[
      {lineId:frozenLine.lineId,availability:'deferred'},{lineId:'unrelated-line',availability:'active'},
    ]},/изменился/);
    assert.equal((await readOrderRows()).find(row=>row.orderId===order.orderId).lines[0].availability,'active');
    await call('PATCH',availabilityPath,{expectedUpdatedAt:initialList.updatedAt,changes:[{lineId:frozenLine.lineId,availability:'deferred'}]});
    const postponed=(await readOrderRows()).find(row=>row.orderId===order.orderId);
    assert.equal(postponed.orderId,initialList.orderId);
    assert.equal(postponed.followUpOrderId,'');
    assert.deepEqual(postponed.lines,[{...frozenLine,availability:'deferred'}]);
    await call('POST',orderPath+'/pay',{walletId:'isolated-wallet'},/отложенными/);
    const transfer=async(expected,availability)=> {
      await call('PATCH',availabilityPath,{expectedUpdatedAt:expected.updatedAt,changes:[{lineId:frozenLine.lineId,availability}]});
      const rows=await readOrderRows(),updated=rows.find(row=>row.orderId===order.orderId);
      assert.equal(rows.length,1);
      assert.equal(updated.followUpOrderId,'');
      assert.deepEqual(updated.lines,[{...frozenLine,availability}]);
      return updated;
    };
    await call('PATCH',availabilityPath,{expectedUpdatedAt:postponed.updatedAt,changes:[
      {lineId:frozenLine.lineId,availability:'deferred:3'},
    ]},/изменился/);
    const second=await transfer(postponed,'deferred:2');
    const third=await transfer(second,'deferred:3');
    const backSecond=await transfer(third,'deferred:2');
    const backFirst=await transfer(backSecond,'deferred');
    await transfer(backFirst,'active');
    assert.equal(await db.financeOperation.count({where:{tenantId}}),0);
    assert.equal(await db.inventoryMovement.count({where:{tenantId}}),0);
    const restored=(await readOrderRows()).find(row=>row.orderId===order.orderId);
    await call('POST',orderPath+'/defer',{entries:[
      {lineId:frozenLine.lineId,packages:1},
    ],expectedUpdatedAt:restored.updatedAt},/Неизвестный этап/);
    const finalRows=await readOrderRows();
    assert.equal(finalRows.length,1);
    assert.deepEqual(finalRows[0].lines,[frozenLine]);
    order=await find();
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
    // Change a dated supplier catalogue through the real multipart HTTP API.
    // The historical edition must not become today's price and the linked
    // stock card may not lose its short, specialist-owned name.
    const vendor=await call('POST','/counterparties',{name:'Supply Sheet',discountPercent:10});
    const vendorPath='/counterparties/'+vendor.id;
    await call('POST','/items',{itemId:'catalog-colour',unit:'г',name:'Короткое имя',manufacturer:'Лаборатория',
      sku:'SKU-22',barcode:'1234567890123',code:'SKU22',packageQuantity:100,receiptUnit:'шт.'});
    const day=offset=>new Date(Date.now()+offset*86400000).toISOString().slice(0,10);
    const upload=async(rawPrice,offset)=>{
      const workbook=new ExcelJS.Workbook(),sheet=workbook.addWorksheet('Supplier');
      sheet.addRow(['Артикул','Наименование','Производитель','Цена','Единица','В упаковке','Штрихкод']);
      sheet.addRow(['SKU-22','Длинное имя из прайса','Лаборатория',rawPrice,'г',100,'1234567890123']);
      const multipart=new FormData();
      multipart.append('file',new Blob([await workbook.xlsx.writeBuffer()],{type:'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'}),'price-list.xlsx');
      multipart.append('effectiveFrom',day(offset));
      return call('POST',vendorPath+'/pricelists',multipart);
    };
    const recent=await upload(1000,-2);
    const older=await upload(800,-6);
    assert.equal(recent.parserStatus,'READY');assert.equal(older.parserStatus,'READY');
    assert.equal(older.historicalOnly,true);
    const catalog=await call('GET',vendorPath+'/catalog');
    assert.equal(catalog.priceList.id,recent.id);
    assert.equal(catalog.items[0].effectivePrice,900);
    const rowId=catalog.items[0].id;
    const link=await call('POST',vendorPath+'/catalog/'+rowId+'/link',{itemId:'catalog-colour'});
    assert.equal(link.itemId,'catalog-colour');
    const status=await call('GET',vendorPath+'/catalog/link-status');
    assert.equal(status.statuses[0].status,'linked');
    assert.equal(status.statuses[0].shortName,'Короткое имя');
    await call('POST',vendorPath+'/catalog/prices',{rowIds:[rowId],mode:'percent',value:10});
    assert.equal((await call('GET',vendorPath+'/catalog')).items[0].effectivePrice,990);
    const historical=await call('GET',vendorPath+'/pricelists/'+older.id);
    assert.equal(historical.items[0].effectivePrice,800);
    assert.equal((await db.inventoryItem.findUnique({where:{tenantId_itemId:{tenantId,itemId:'catalog-colour'}}})).name,'Короткое имя');

    // One order ID and three V2 formation numbers: only stage 0 is paid,
    // a substituted receipt does not create another purchase order, and undo
    // restores the exact pre-payment lines while leaving the other order intact.
    const realAssertOrderRows=(await readOrderRows()).length;
    for(const [itemId,name] of [['colour-10b','10B'],['colour-10g','10G'],['separate-deferred','Отложенная краска'],['deeper-deferred','Другая краска']]){
      await call('POST','/items',{itemId,unit:'г',name,packageQuantity:85,grossWeight:95,tareWeight:10,
        containerCount:0,receiptUnit:'шт.',consumeUnit:'г'});
    }
    const staged=await db.inventoryPurchaseOrder.create({data:{
      tenantId,orderId:randomUUID(),displaySequence:101,supplier:'Поставка',
      lines:{create:[
        {tenantId,itemId:'colour-10b',name:'10B',unit:'г',sku:'10B-SKU',barcode:'1234567890123',packages:1,packPrice:100,packageSize:85,position:0,availability:'active'},
        {tenantId,itemId:'separate-deferred',name:'Отложенная краска',unit:'г',packages:2,packPrice:200,packageSize:85,position:1,availability:'deferred'},
        {tenantId,itemId:'deeper-deferred',name:'Другая краска',unit:'г',packages:1,packPrice:300,packageSize:85,position:2,availability:'deferred'},
        {tenantId,itemId:'colour-10b',name:'10B',unit:'г',sku:'10B-SKU',barcode:'1234567890123',packages:2,packPrice:120,packageSize:85,position:3,availability:'deferred'},
      ]},
    }});
    const {orderListEntries,orderListDocument,matchesOrderListStatus}=await import(pathToFileURL(join(pro,'core/inventory/order-list-formation.js')).href);
    const stagedPath='/orders/'+staged.orderId;
    const stagedRow=async()=> (await readOrderRows()).find(row=>row.orderId===staged.orderId);
    let list=await stagedRow();
    const deeper=list.lines.find(row=>row.itemId==='deeper-deferred').lineId;
    await call('PATCH',stagedPath+'/line-availability',{expectedUpdatedAt:list.updatedAt,changes:[{lineId:deeper,availability:'deferred:2'}]});
    list=await stagedRow();
    const originalLines=structuredClone(list.lines);
    const names=(row)=>orderListEntries(row,'000101').map(x=>[x.number,x.status]);
    assert.deepEqual(names(list),[['000101','formed'],['000101-01','formed'],['000101-02','formed']]);
    const scopedPay={stage:0,paidAt:now,walletId:'cash',walletName:'Тестовая касса',
      paymentAllocations:[{walletId:'cash',walletName:'Тестовая касса',amount:100}],supplierInvoiceNumber:'Тест 10B',expectedUpdatedAt:list.updatedAt};
    await call('POST',stagedPath+'/pay',scopedPay);
    await call('POST',stagedPath+'/pay',scopedPay);
    list=await stagedRow();
    const paid=orderListDocument(list,0);
    assert.deepEqual(orderListEntries(list,'000101').filter(row=>matchesOrderListStatus(row,'unpaid')).map(x=>x.number),['000101-01','000101-02']);
    assert.equal(paid.supplierInvoiceNumber,'Тест 10B');
    const stageOperations=()=>db.financeOperation.findMany({where:{tenantId,sourceId:staged.orderId},include:{ledgerEntries:true}});
    const movements=()=>db.inventoryMovement.findMany({where:{tenantId,sourceId:staged.orderId},include:{lines:{include:{item:true}}}});
    assert.deepEqual((await stageOperations()).flatMap(row=>row.ledgerEntries.map(entry=>[entry.walletId,entry.direction,Number(entry.amount)])),[['cash','OUT',100]]);
    await call('PATCH',stagedPath+'/line-availability',{
      expectedUpdatedAt:list.updatedAt,changes:[{lineId:originalLines[0].lineId,availability:'deferred'}],
    },/неоплаченными/);
    const documented=await call('GET',stagedPath+'/export-data?stage=1');
    assert.deepEqual(documented.lines.map(row=>row.name),['Отложенная краска','10B']);
    const supplementPay={...scopedPay,stage:1,supplierInvoiceNumber:'Тест допзаказа',expectedUpdatedAt:list.updatedAt,
      paymentAllocations:[{walletId:'cash',walletName:'Тестовая касса',amount:640}]};
    await call('POST',stagedPath+'/pay',supplementPay);
    list=await stagedRow();
    const supplementPaid=orderListDocument(list,1);
    assert.deepEqual(names(list),[['000101','paid'],['000101-01','paid'],['000101-02','formed']]);
    assert.notEqual(supplementPaid.financeOperationId,paid.financeOperationId);
    assert.equal((await stageOperations()).length,2);
    await call('POST',stagedPath+'/cancel-payment',{stage:1,financeOperationId:supplementPaid.financeOperationId,expectedUpdatedAt:list.updatedAt});
    list=await stagedRow();
    assert.equal(orderListDocument(list,0).status,'paid');
    assert.equal(orderListDocument(list,1).status,'formed');
    assert.equal((await stageOperations()).length,1);
    const receiptStage={stage:0,financeOperationId:paid.financeOperationId,expectedUpdatedAt:list.updatedAt,
      receivedAt:now,storageLocationId:'primary',discrepancies:[{lineId:originalLines[0].lineId,packages:1,replacementItemId:'colour-10g'}]};
    await call('POST',stagedPath+'/receive',receiptStage);
    await call('POST',stagedPath+'/receive',receiptStage);
    list=await stagedRow();
    assert.deepEqual(names(list),[['000101','received'],['000101-01-01','formed'],['000101-02','formed']]);
    assert.equal((await readOrderRows()).length,realAssertOrderRows+1,'No separate purchase order was created');
    const supplemental=orderListDocument(list,1).lines;
    assert.deepEqual(supplemental.map(row=>[row.itemId,row.packages,row.packPrice]),
      [['separate-deferred',2,200],['colour-10b',2,120],['colour-10b',1,0]]);
    const supplementalIds=supplemental.map(row=>row.lineId);
    const editSupplement={stage:1,supplier:'Поставка',expectedUpdatedAt:list.updatedAt,
      lines:supplemental.map(row=>({lineId:row.lineId,itemId:row.itemId,offerId:row.offerId,sku:row.sku,barcode:row.barcode,
        packages:row.packages,packPrice:row.packPrice}))};
    await call('PUT',stagedPath,{...editSupplement,lines:[...editSupplement.lines,
      {itemId:'colour-10b',sku:'10B-SKU',barcode:'1234567890123',packages:1,packPrice:120}]},/повторяется/);
    await call('PUT',stagedPath,editSupplement);
    list=await stagedRow();
    assert.deepEqual(orderListDocument(list,1).lines.map(row=>row.lineId),supplementalIds,'Existing identical articles keep separate IDs after saving');
    assert.deepEqual(orderListDocument(list,1).lines.map(row=>[row.packages,row.packPrice]),[[2,200],[2,120],[1,0]]);
    assert.equal((await stageOperations()).length,1,'Saving the supplement creates no extra payment');
    const receiptsForStage=await movements();
    assert.equal(receiptsForStage.length,1);
    assert.deepEqual(receiptsForStage[0].lines.map(line=>[line.item.itemId,Number(line.quantity)]),[['colour-10g',85]]);
    const cancel={stage:0,financeOperationId:paid.financeOperationId,expectedUpdatedAt:list.updatedAt};
    await call('POST',stagedPath+'/cancel-payment',cancel);
    await call('POST',stagedPath+'/cancel-payment',cancel);
    list=await stagedRow();
    assert.deepEqual(names(list),[['000101','formed'],['000101-01','formed'],['000101-02','formed']]);
    assert.deepEqual(list.lines,originalLines,'Undo restores the original article and the existing supplement');
    assert.equal((await stageOperations()).length,0);
    assert.equal((await movements()).length,0);
    assert.equal((await readOrderRows()).length,realAssertOrderRows+1);
    assert.ok((await readOrderRows()).some(row=>row.orderId===order.orderId));


    // Exact dated stocktake, including a zero-difference observation, is a
    // persistent physical checkpoint rather than another purchase.
    await call('POST','/items',{itemId:'audit-checkpoint',name:'Контрольный товар',manufacturer:'Тест',unit:'шт.',canConsume:true});
    const observed=()=>call('GET','').then(x=>x.items.find(row=>row.itemId==='audit-checkpoint'));
    const move=(kind,occurredAt,quantity,extra={})=>call('POST','/movements',{kind,occurredAt,lines:[{itemId:'audit-checkpoint',quantity,...extra}],...(kind==='ADJUSTMENT'?{sourceType:'inventory-count'}:{})});
    await move('ADJUSTMENT','2026-12-25T10:00:00Z',10,{expectedQuantity:0,actualQuantity:10});
    await move('CONSUMPTION','2026-12-26T10:00:00Z',1);
    let measured=await observed();assert.equal(measured.balance,9);assert.equal(measured.stocktakeTotals.surplus,10);
    await move('CONSUMPTION','2026-12-24T10:00:00Z',1);
    measured=await observed();assert.equal(measured.balance,9);assert.equal(measured.stocktakeTotals.surplus,11);
    await move('RECEIPT','2026-12-23T10:00:00Z',10,{unitCost:5});
    measured=await observed();assert.equal(measured.balance,9);assert.equal(measured.stocktakeTotals.surplus,1);
    await move('RECEIPT','2026-12-23T11:00:00Z',1,{unitCost:5});
    measured=await observed();assert.equal(measured.balance,9);assert.equal(measured.stocktakeTotals.surplus,0);
    const auditItem=await db.inventoryItem.findUnique({where:{tenantId_itemId:{tenantId,itemId:'audit-checkpoint'}}});
    const lotsBefore=await db.inventoryLot.findMany({where:{tenantId,inventoryItemId:auditItem.id}});
    assert.equal(lotsBefore.reduce((n,row)=>n+Number(row.quantityRemaining),0),9);
    await move('ADJUSTMENT','2026-12-26T12:00:00Z',0,{expectedQuantity:9,actualQuantity:9});
    measured=await observed();assert.equal(measured.stocktakeTotals.observations,2);
    await move('CONSUMPTION','2026-12-26T11:00:00Z',1);
    measured=await observed();assert.equal(measured.balance,9);assert.equal(measured.stocktakeTotals.surplus,1);
    const auditHistory=await db.inventoryMovementLine.findMany({where:{tenantId,inventoryItemId:auditItem.id,movement:{kind:'ADJUSTMENT'}},include:{movement:true}});
    assert.deepEqual(auditHistory.sort((a,b)=>a.movement.occurredAt-b.movement.occurredAt).map(row=>[Number(row.actualQuantity),Number(row.expectedQuantity),Number(row.quantity)]),[[10,10,0],[9,8,1]]);
    await call('POST','/stocktake/reconcile',{});
    assert.equal((await observed()).balance,9);
    console.log('PASS actual Core HTTP + database: stocktake checkpoints, backdated consumption/receipts, zero difference, lots and live reconciliation');
    const checkpointOffer=(await call('POST','/items/audit-checkpoint/offers',{supplier:'Поставка',actualPrice:5,unitsPerOffer:1})).items.find(row=>row.itemId==='audit-checkpoint').supplierOffers[0];
    await call('POST','/orders',{lines:[{itemId:'audit-checkpoint',packages:1,offerId:checkpointOffer.offerId}]});
    const oldOrder=await db.inventoryPurchaseOrder.findFirst({where:{tenantId,lines:{some:{itemId:'audit-checkpoint'}}},include:{lines:true}});
    const oldOrderPath='/orders/'+oldOrder.orderId;
    await call('POST',oldOrderPath+'/counterparty',{counterpartyId:party});
    await call('POST',oldOrderPath+'/pay',{walletId:'isolated-wallet',walletName:'Только тестовая проводка',paidAt:'2026-12-23T12:00:00Z'});
    await call('POST',oldOrderPath+'/receive',{receivedAt:'2026-12-23T13:00:00Z',allocations:[{lineId:oldOrder.lines[0].id,itemId:'audit-checkpoint',storageLocationId:'primary',packages:1}]});
    measured=await observed();assert.equal(measured.balance,9);assert.equal(measured.stocktakeTotals.surplus,1);assert.equal(measured.stocktakeTotals.shortage,1);
    const receivedOld=await db.inventoryPurchaseOrder.findUnique({where:{tenantId_orderId:{tenantId,orderId:oldOrder.orderId}}});
    await call('POST',oldOrderPath+'/cancel-receipt-and-payment',{receiptMovementId:receivedOld.receiptMovementId,financeOperationId:receivedOld.financeOperationId});
    measured=await observed();assert.equal(measured.balance,9);assert.equal(measured.stocktakeTotals.surplus,1);assert.equal(measured.stocktakeTotals.shortage,0);
    console.log('PASS actual historical purchase receipt and its cancellation reconcile prior discrepancy without changing current stock');
    await call('POST','/items',{itemId:'audit-tubes',name:'Тюбики для сверки',manufacturer:'Тест',unit:'г',receiptUnit:'шт.',grossWeight:100,tareWeight:15,packageQuantity:85,containerCount:0});
    const tubeMove=(kind,occurredAt,quantity,extra={})=>call('POST','/movements',{kind,occurredAt,lines:[{itemId:'audit-tubes',quantity,...extra}],...(kind==='ADJUSTMENT'?{sourceType:'inventory-count'}:{})});
    const tubeStock=()=>call('GET','').then(x=>x.items.find(row=>row.itemId==='audit-tubes'));
    await tubeMove('ADJUSTMENT','2026-12-25T10:00:00Z',850,{expectedQuantity:0,actualQuantity:850,expectedContainerCount:0,actualContainerCount:10});
    await tubeMove('RECEIPT','2026-12-23T10:00:00Z',850,{containerDelta:10,unitCost:5});
    await tubeMove('CONSUMPTION','2026-12-26T10:00:00Z',85,{containerDelta:-1});
    await tubeMove('CONSUMPTION','2026-12-24T10:00:00Z',85,{containerDelta:-1});
    let tubes=await tubeStock();assert.deepEqual([tubes.balance,tubes.containerCount,tubes.stocktakeTotals.surplus,tubes.stocktakeTotals.containerDiscrepancy],[765,9,85,1]);
    assert.equal(tubes.locationContainerCounts.reduce((sum,row)=>sum+row.containers,0),9);
    await tubeMove('RECEIPT','2026-12-23T11:00:00Z',85,{containerDelta:1,unitCost:5});
    tubes=await tubeStock();assert.deepEqual([tubes.balance,tubes.containerCount,tubes.stocktakeTotals.surplus,tubes.stocktakeTotals.containerDiscrepancy],[765,9,0,0]);
    assert.equal(tubes.locationContainerCounts.reduce((sum,row)=>sum+row.containers,0),9);
    console.log('PASS actual grams and physical tube count reconciled independently');
    await call('POST','/items',{itemId:'audit-zero-lot',name:'Нулевой фактический остаток',manufacturer:'Тест',unit:'шт.'});
    const zeroMove=(kind,occurredAt,quantity,extra={})=>call('POST','/movements',{kind,occurredAt,lines:[{itemId:'audit-zero-lot',quantity,...extra}],...(kind==='ADJUSTMENT'?{sourceType:'inventory-count'}:{})});
    await zeroMove('CONSUMPTION','2026-12-23T09:00:00Z',2);
    await zeroMove('RECEIPT','2026-12-24T09:00:00Z',2,{unitCost:5});
    await zeroMove('ADJUSTMENT','2026-12-25T09:00:00Z',0,{expectedQuantity:0,actualQuantity:0});
    const emptyFact=(await call('GET','')).items.find(row=>row.itemId==='audit-zero-lot');
    assert.equal(emptyFact.balance,0);assert.equal(emptyFact.stocktakeTotals.observations,1);
    const zeroItem=await db.inventoryItem.findUnique({where:{tenantId_itemId:{tenantId,itemId:'audit-zero-lot'}}});
    assert.equal((await db.inventoryLot.findMany({where:{tenantId,inventoryItemId:zeroItem.id}})).reduce((n,row)=>n+Number(row.quantityRemaining),0),0);
    console.log('PASS matching zero count also reconciles unallocated earlier expense lots');




    for(const expected of ['stock-card','stock-ranks','stock-supplier-offer','purchase-order-change','lines','supplier','pay','receipt',
        'return','lot-rebuild','warehouse-timeline','stock-targets','storage-location','transfer','inventory-criteria',
        'order-export','catalog-file','catalog-link','catalog-period','supplier-catalog-date','supplier-catalog-prices-read','supplier-catalog-edit'])
      assert.ok(requests.includes(expected),'Missing Professional decision: '+expected);
  } finally {
    worker?.onModuleDestroy();
    globalThis.fetch=actualFetch;
    if(core)await core.close();
    if(professional)await new Promise(resolve=>professional.close(resolve));
    await db.$disconnect();
  }
});
