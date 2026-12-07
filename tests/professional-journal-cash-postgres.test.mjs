import assert from 'node:assert/strict';
import test from 'node:test';
import {randomUUID} from 'node:crypto';
import {createRequire} from 'node:module';
import {pathToFileURL} from 'node:url';
import {join} from 'node:path';
import {readFileSync} from 'node:fs';

assert.doesNotMatch(readFileSync('server/src/record/record.service.ts','utf8'), /async saveConsumables\(/);
assert.doesNotMatch(readFileSync('server/src/business-state/business-state.service.ts','utf8'), /async saveRecordConsumables\(/);
assert.doesNotMatch(readFileSync('server/src/business-state/business-state.controller.ts','utf8'), /@Put\('records\/:recordId\/consumables'\)/);

const dbUrl=new URL(process.env.DATABASE_URL);
assert.equal(dbUrl.hostname,'127.0.0.1');
assert.equal(dbUrl.port,'54329');
assert.equal(dbUrl.pathname,'/book_staging');
const candidateRoot=process.env.PROFESSIONAL_PAYMENT_TEST_ROOT;
assert.ok(candidateRoot);
const req=createRequire(new URL('../server/package.json',import.meta.url));
const {PrismaService}=req('./dist/prisma.service.js');
const {RecordService}=req('./dist/record/record.service.js');
const {FinanceService}=req('./dist/finance/finance.service.js');
const {PaymentSettlementService}=req('./dist/finance/payment-settlement.service.js');
const {InventoryService}=req('./dist/inventory/inventory.service.js');
const {InventoryCriteriaService}=req('./dist/inventory/inventory-criteria.service.js');
const {readProfessionalRecordStockFacts}=req('./dist/inventory/professional-record-stock-facts.js');
const {JwtAuthGuard}=req('./dist/auth/jwt-auth.guard.js');
const {ProfessionalJournalCashController}=req('./dist/finance/professional-journal-cash.controller.js');
const {Module}=req('@nestjs/common');
const {NestFactory}=req('@nestjs/core');
const {JwtModule,JwtService}=req('@nestjs/jwt');

test('Professional decides a first ordinary Journal payment; Core persists the supplied facts once',async()=>{
  const secret=randomUUID();
  process.env.INTERNAL_JOURNAL_CASH_KEY=secret;
  class FixtureApp {}
  Module({imports:[JwtModule.register({secret:randomUUID()})],
    controllers:[ProfessionalJournalCashController],providers:[PrismaService,JwtAuthGuard,{
      provide:InventoryService,inject:[PrismaService],
      useFactory:db=>new InventoryService(db,new FinanceService(db,null),new InventoryCriteriaService(db)),
    }]})(FixtureApp);
  const api=await NestFactory.create(FixtureApp,{logger:false,abortOnError:false});
  let professional;
  try {
    await api.listen(0,'127.0.0.1');
    const db=api.get(PrismaService),jwt=api.get(JwtService);
    const inventory=api.get(InventoryService);
    const seedLegacySale=inventory.syncRecordSalesInTx.bind(inventory);
    inventory.syncRecordSalesInTx=()=>{throw Error('Legacy Core sale policy is disabled for this HTTP fixture');};
    inventory.syncRecordConsumptionInTx=()=>{throw Error('Legacy Core expense policy is disabled for this HTTP fixture');};
    const s=randomUUID();
    const tenant=await db.tenant.create({data:{name:'Ordinary Journal cash proof '+s}});
    const actor=await db.platformAccount.create({data:{email:s+'@example.invalid',passwordHash:'fixture'}});
    await db.membership.create({data:{tenantId:tenant.id,platformAccountId:actor.id,role:'OWNER'}});
    const token=await jwt.signAsync({sub:actor.id,tenantId:tenant.id,role:'OWNER'});
    const personKey='person-cash';
    await db.person.create({data:{tenantId:tenant.id,key:personKey,data:{key:personKey}}});
    const recordId='visit-cash';
    await db.record.create({data:{tenantId:tenant.id,recordId,data:{
      person:{key:personKey},date:'2026-12-07',from:'12:00',to:'14:00',
      procedures:[{id:'p1',name:'Окрашивание',cost:1200},{id:'p2',name:'Стрижка',cost:1800}],
    }}});
    await db.businessAuxiliaryState.create({data:{tenantId:tenant.id,data:{wallets:[
      {id:'cash',name:'Касса'},{id:'card',name:'Карта'},
    ]}}});
    const m=async file=>import(pathToFileURL(join(candidateRoot,file)).href);
    const {startProfessionalBackend}=await m('backend/server.mjs');
    const {createJournalCashStore}=await m('backend/finance/journal-cash-store.mjs');
    const now=new Date('2026-12-07T10:00:00Z');
    let clockNow=now;
    professional=await startProfessionalBackend({port:0,clock:()=>clockNow,
      journalCashStore:createJournalCashStore({origin:await api.getUrl(),key:secret})});
    const privateStock=await api.getUrl()+'/internal/professional/journal-cash/'+recordId+'/stock-facts';
    const stockRead=(key,ids=[])=>fetch(privateStock,{method:'POST',
      headers:{authorization:'Bearer '+token,'content-type':'application/json','x-professional-journal-key':key},
      body:JSON.stringify({itemIds:ids})});
    assert.equal((await stockRead('untrusted')).status,404);
    assert.equal((await stockRead(secret,[' '])).status,400);
    const rawStock=await stockRead(secret);
    assert.equal(rawStock.status,201);
    const rawView=await rawStock.json();
    assert.deepEqual(rawView.record.procedures,[{id:'p1'},{id:'p2'}]);
    assert.deepEqual(rawView.items,[]);
    const url='http://127.0.0.1:'+professional.address().port+'/finance/journal-cash/'+recordId;
    assert.equal((await fetch(url)).status,401);
    const headers={'authorization':'Bearer '+token,'content-type':'application/json'};
    assert.deepEqual(await (await fetch(url,{headers})).json(),{available:true,due:3000});
    const payment={requestId:randomUUID(),serviceAmount:3000,tips:200,allocations:[
      {walletId:'card',amount:2000},{walletId:'cash',amount:1200},
    ]};
    const post=p=>fetch(url,{method:'POST',headers,body:JSON.stringify(p)});
    assert.equal((await post({...payment,serviceAmount:3100})).status,409);
    assert.equal(await db.financeOperation.count({where:{tenantId:tenant.id}}),0);
    const attempts=await Promise.all([post(payment),post(payment)]);
    const outcomes=await Promise.all(attempts.map(async response=>({status:response.status,body:await response.json()})));
    const committed=outcomes.filter(item=>item.status===200&&item.body.replayed===false);
    assert.equal(committed.length,1,JSON.stringify(outcomes));
    assert.ok(outcomes.every(item=>item.status===200||item.status===409),JSON.stringify(outcomes));
    const receipt=committed[0].body;
    assert.deepEqual(await (await post(payment)).json(),{operationId:receipt.operationId,replayed:true,due:0});
    assert.equal((await post({...payment,tips:190})).status,409);
    assert.equal(await db.financeOperation.count({where:{tenantId:tenant.id}}),1);
    const rows=await db.financeLedgerEntry.findMany({where:{tenantId:tenant.id},orderBy:{entryId:'asc'}});
    assert.deepEqual(rows.map(e=>[e.walletId,e.economicType,Number(e.amount)]),
      [['card','SERVICE_REVENUE',2000],['cash','SERVICE_REVENUE',1000],['cash','TIPS',200]]);
    const operation=await db.financeOperation.findUnique({where:{tenantId_operationId:{tenantId:tenant.id,operationId:receipt.operationId}}});
    assert.equal(operation.data.serviceAmount,3000);
    assert.deepEqual(operation.data.positionMovements.filter(x=>x.component==='position').map(x=>[x.positionId,x.amount]),
      [['p1',1200],['p2',800],['p2',1000]]);


    const refundUrl=url+'/refunds/'+encodeURIComponent(receipt.operationId);
    assert.deepEqual(await (await fetch(refundUrl,{headers})).json(),{available:true,remaining:3200});
    const refundBody={requestId:randomUUID(),amount:1300,walletId:'cash',occurredAt:now.toISOString(),reason:'Test refund'};
    const doRefund=body=>fetch(refundUrl,{method:'POST',headers,body:JSON.stringify(body)});
    const refunded=await doRefund(refundBody);
    assert.equal(refunded.status,200,await (refunded.ok?Promise.resolve(''):refunded.clone().text()));
    const refundResult=await refunded.json();
    assert.equal(refundResult.due,1300);
    assert.deepEqual(await (await doRefund(refundBody)).json(),{...refundResult,replayed:true});
    const refundOperation=await db.financeOperation.findUnique({where:{tenantId_operationId:{tenantId:tenant.id,operationId:refundResult.operationId}},include:{ledgerEntries:true}});
    assert.equal(refundOperation.originalOperationId,receipt.operationId);
    assert.deepEqual(refundOperation.ledgerEntries.map(e=>[e.walletId,e.direction,e.economicType,Number(e.amount)]),[['cash','OUT','SERVICE_REFUND',1300]]);
    assert.equal((await doRefund({...refundBody,requestId:randomUUID(),amount:1901})).status,409);

    const partialId='visit-partial';
    await db.record.create({data:{tenantId:tenant.id,recordId:partialId,data:{
      person:{key:personKey},date:'2026-12-07',from:'12:00',to:'14:00',
      procedures:[{id:'p1',name:'Окрашивание',cost:1200},{id:'p2',name:'Стрижка',cost:1800}],
    }}});
    const partialUrl=url.replace(/visit-cash$/,partialId);
    const postPart=payment=>fetch(partialUrl,{method:'POST',headers,body:JSON.stringify(payment)});
    const firstAmount=await postPart({requestId:randomUUID(),serviceAmount:1000,expectedDue:3000,finalizeDebt:true,
      allocations:[{walletId:'cash',amount:1000}]});
    assert.equal(firstAmount.status,200,await (firstAmount.ok?Promise.resolve(''):firstAmount.clone().text()));
    assert.equal((await firstAmount.json()).due,2000);
    const due=()=>db.$queryRaw`SELECT "outstandingAmount" FROM "LoyaltyPersonalAccountDebt" WHERE "tenantId"=${tenant.id} AND "sourceId"=${partialId}`;
    assert.equal(Number((await due())[0].outstandingAmount),2000);
    assert.deepEqual(await (await fetch(partialUrl,{headers})).json(),{available:true,due:2000});
    const rest=await postPart({requestId:randomUUID(),serviceAmount:2000,expectedDue:2000,
      allocations:[{walletId:'card',amount:2000}]});
    assert.equal(rest.status,200,await (rest.ok?Promise.resolve(''):rest.clone().text()));
    assert.equal((await rest.json()).due,0);
    assert.equal(Number((await due())[0].outstandingAmount),0);
    assert.equal(await db.financeOperation.count({where:{tenantId:tenant.id,sourceId:partialId,kind:'payment'}}),2);
    const advanceId='visit-advance';
    await db.record.create({data:{tenantId:tenant.id,recordId:advanceId,data:{
      person:{key:personKey},date:'2026-12-07',from:'14:00',to:'15:00',
      procedures:[{id:'advance-service',name:'Окрашивание',cost:3000}],
    }}});
    const advanceUrl=url.replace(/visit-cash$/,advanceId);
    const postAdvance=body=>fetch(advanceUrl,{method:'POST',headers,body:JSON.stringify(body)});
    const advanceInput={requestId:randomUUID(),serviceAmount:1000,expectedDue:3000,paymentTiming:'prepayment',
      allocations:[{walletId:'cash',amount:1000}]};
    assert.equal((await postAdvance({...advanceInput,serviceAmount:3000,allocations:[{walletId:'cash',amount:3000}]})).status,409);
    assert.equal(await db.financeOperation.count({where:{tenantId:tenant.id,sourceId:advanceId}}),0);
    const advance=await postAdvance(advanceInput);
    assert.equal(advance.status,200,advance.ok?undefined:await advance.clone().text());
    const advanceReceipt=await advance.json();
    assert.equal(advanceReceipt.due,2000);
    assert.deepEqual(await (await postAdvance(advanceInput)).json(),{...advanceReceipt,replayed:true});
    const advances=await db.financeOperation.findMany({where:{tenantId:tenant.id,sourceId:advanceId},include:{ledgerEntries:true}});
    assert.equal(advances.length,1);
    assert.equal(advances[0].data.paymentTiming,'prepayment');
    assert.deepEqual(advances[0].ledgerEntries.map(e=>[e.economicType,Number(e.amount)]),[['SERVICE_PREPAYMENT',1000]]);
    assert.equal(Number((await db.$queryRaw`SELECT count(*) AS count FROM "LoyaltyPersonalAccountDebt" WHERE "tenantId"=${tenant.id} AND "sourceId"=${advanceId}`)[0].count),0);
    clockNow=new Date('2026-12-07T15:00:00Z');
    const balance=await postAdvance({...advanceInput,requestId:randomUUID(),paymentTiming:'settlement',
      serviceAmount:2000,expectedDue:2000,allocations:[{walletId:'card',amount:2000}]});
    assert.equal(balance.status,200,balance.ok?undefined:await balance.clone().text());
    const balanceReceipt=await balance.json();
    assert.equal(balanceReceipt.due,0);
    const balanceOperation=await db.financeOperation.findUnique({where:{tenantId_operationId:{tenantId:tenant.id,operationId:balanceReceipt.operationId}},include:{ledgerEntries:true}});
    assert.deepEqual(balanceOperation.ledgerEntries.map(e=>[e.economicType,Number(e.amount)]),[['SERVICE_REVENUE',2000]]);
    assert.equal(await db.financeOperation.count({where:{tenantId:tenant.id,sourceId:advanceId}}),2);
    clockNow=now;
    const uiRecord={id:'visit-browser',person:{key:personKey,name:'Browser fixture'},date:'2026-12-07',
      from:'12:00',to:'14:00',procedures:[{id:'ui-procedure',name:'Стрижка',cost:1200}]};
    await db.record.create({data:{tenantId:tenant.id,recordId:uiRecord.id,data:uiRecord}});
    const {verifyJournalCashBrowser}=await import('./professional-journal-cash-browser.mjs');
    await verifyJournalCashBrowser({
      candidateRoot,browserTools:process.env.PROFESSIONAL_BROWSER_TOOLS,professionalUrl:url.split('/finance/')[0],
      token,record:uiRecord,wallets:[{id:'cash',name:'Касса'},{id:'card',name:'Карта'}],
      financeSnapshot:async()=>{
        const [operations,settlements]=await Promise.all([
          db.financeOperation.findMany({where:{tenantId:tenant.id,sourceId:uiRecord.id}}),
          db.financeSettlement.findMany({where:{tenantId:tenant.id,sourceId:uiRecord.id}}),
        ]);
        return {operations:operations.map(item=>({...item,source:{type:item.sourceType,id:item.sourceId}})),
          settlements:settlements.map(item=>({source:{type:item.sourceType,id:item.sourceId},settlement:item.data})),ledger:[]};
      },
    });
    const recorded=await db.financeOperation.findMany({where:{tenantId:tenant.id,sourceId:uiRecord.id,kind:'payment'},include:{ledgerEntries:true}});
    assert.equal(recorded.length,1);
    assert.equal(recorded[0].data.serviceAmount,1200);
    assert.deepEqual(recorded[0].ledgerEntries.map(e=>[e.walletId,Number(e.amount)]),[['cash',1200]]);

    // Same Professional-owned HTTP process, authorized Core bridge, and database.
    // Save first, pay against stored facts, then edit the existing recipe.
    const expenseId='visit-stock-http',stockId='http-colour',procedureId='colour-service';
    const visitDate='2026-12-07';
    await db.record.create({data:{tenantId:tenant.id,recordId:expenseId,data:{id:expenseId,
      person:{key:personKey},date:visitDate,from:'12:00',to:'13:00',
      procedures:[{id:procedureId,name:'Окрашивание',cost:1200}]}}});
    const item=await db.inventoryItem.create({data:{tenantId:tenant.id,itemId:stockId,name:'Краситель',position:1,
      unit:'г',grossWeight:100,tareWeight:15,receiptUnit:'шт.'}});
    await db.inventoryUnitCostPeriod.createMany({data:[
      {tenantId:tenant.id,inventoryItemId:item.id,effectiveFrom:new Date('2026-12-06'),unitCost:16},
      {tenantId:tenant.id,inventoryItemId:item.id,effectiveFrom:new Date('2026-12-08'),unitCost:20},
    ]});
    const httpExpense=url.split('/finance/')[0]+'/records/'+expenseId+'/consumables';
    const saveExpense=(quantity,note)=>fetch(httpExpense,{method:'PUT',headers,body:JSON.stringify({
      templates:[{procedureId,groups:[{name:'Корни',items:[{itemId:stockId,unit:'г',quantity}]}]}],
      ...(note!==undefined?{note}:{}),
    })});
    const stockLines=()=>db.inventoryMovementLine.findMany({where:{tenantId:tenant.id,
      movement:{tenantId:tenant.id,sourceType:'record-consumption',sourceId:expenseId}},
      include:{movement:true},orderBy:{quantity:'asc'}});
    const draftResponse=await saveExpense(10,'Из Professional');
    assert.equal(draftResponse.status,200,await draftResponse.clone().text());
    assert.equal((await draftResponse.json()).posted,false);
    assert.deepEqual(await stockLines(),[]);
    const chargeUrl=url.replace('/'+recordId,'/'+expenseId);
    const chargeBody=(amount,requestId=randomUUID())=>({requestId,serviceAmount:amount,
      allocations:[{walletId:'cash',amount}]});
    const charge=p=>fetch(chargeUrl,{method:'POST',headers,body:JSON.stringify(p)});
    const partialExpense=await charge(chargeBody(400));
    assert.equal(partialExpense.status,200,await partialExpense.clone().text());
    assert.equal((await partialExpense.json()).due,800);
    assert.deepEqual(await stockLines(),[],'Partial settlement must not post materials');
    const command=chargeBody(800);
    const finalExpense=await charge(command);
    assert.equal(finalExpense.status,200,await finalExpense.clone().text());
    assert.equal((await finalExpense.json()).due,0);
    assert.deepEqual((await stockLines()).map(l=>[l.direction,Number(l.quantity),Number(l.unitCost),Number(l.amount)]),
      [['OUT',10,16,160]],'Full settlement must create the expense in the same commit, before any recipe resave');
    const repeatedExpense=await charge(command);
    assert.equal(repeatedExpense.status,200);
    assert.equal((await repeatedExpense.json()).replayed,true);
    assert.equal((await stockLines()).length,1);
    const postedResponse=await saveExpense(10);
    assert.equal(postedResponse.status,200,await postedResponse.clone().text());
    assert.deepEqual(await postedResponse.json(),{recordId:expenseId,posted:true,note:'Из Professional',
      templates:[{procedureId,groups:[{name:'Корни',items:[{itemId:stockId,unit:'г',quantity:10}]}]}]});
    assert.equal((await saveExpense(10)).status,200);
    assert.equal((await stockLines()).length,1);
    assert.equal((await saveExpense(14)).status,200);
    assert.deepEqual((await stockLines()).map(l=>[l.direction,Number(l.quantity),Number(l.unitCost),Number(l.amount)]),
      [['OUT',4,16,64],['OUT',10,16,160]]);
    assert.ok((await stockLines()).every(l=>l.movement.occurredAt.toISOString().slice(0,10)===visitDate));
    const retailId='stock-http-retail';
    await db.inventoryItem.create({data:{tenantId:tenant.id,itemId:retailId,name:'Товар',position:2,
      unit:'г',grossWeight:100,tareWeight:15,saleUnit:'шт.',canSell:true,containerCount:0}});
    await db.$transaction(async tx=>{
      await inventory.createMovementInTx(tx,tenant.id,{kind:'RECEIPT',occurredAt:'2026-12-01T10:00:00Z',
        lines:[{itemId:retailId,quantity:170,containerDelta:2,unitCost:12.1}]});
      await seedLegacySale(tx,tenant.id,expenseId,[{inventoryItemId:retailId,unit:'шт.',quantity:1}]);
    });
    const readReturns=()=>db.inventoryMovementLine.findMany({where:{tenantId:tenant.id,
      movement:{tenantId:tenant.id,sourceType:'record-sale',sourceId:expenseId,kind:'RETURN'}}});
    assert.deepEqual(await readReturns(),[]);
    const removeUrl=httpExpense.replace(/\/consumables$/,'');
    assert.equal((await fetch(removeUrl,{method:'DELETE'})).status,401);
    const removed=await fetch(removeUrl,{method:'DELETE',headers});
    assert.equal(removed.status,200,await removed.clone().text());
    assert.equal((await removed.json()).deleted,1);
    assert.equal(await db.record.findUnique({where:{tenantId_recordId:{tenantId:tenant.id,recordId:expenseId}}}),null);
    assert.deepEqual((await stockLines()).map(l=>[l.direction,Number(l.quantity),Number(l.unitCost),Number(l.amount)]),
      [['OUT',4,16,64],['OUT',10,16,160],['IN',14,16,224]]);
    assert.equal((await fetch(removeUrl,{method:'DELETE',headers})).status,404);
    assert.equal((await stockLines()).length,3);
    const returns=await readReturns();
    assert.deepEqual(returns.map(l=>[l.direction,Number(l.quantity),l.containerDelta,Number(l.unitCost)]),[['IN',85,1,12.1]]);
    assert.equal((await db.inventoryItem.findUnique({where:{tenantId_itemId:{tenantId:tenant.id,itemId:retailId}}})).containerCount,2);

    // Validated Professional product edit of a separate unpaid record.
    const saleRecord='visit-sale-edit';
    await db.record.create({data:{tenantId:tenant.id,recordId:saleRecord,data:{id:saleRecord,
      person:{key:personKey},date:visitDate,from:'12:00',to:'13:00',
      procedures:[{id:'cut',name:'Стрижка',cost:1200}]}}});
    const saleUrl=url.split('/finance/')[0]+'/records/'+saleRecord+'/products';
    const sell=quantity=>fetch(saleUrl,{method:'PUT',headers,body:JSON.stringify({products:quantity?[{
      id:retailId,inventoryItemId:retailId,name:'Товар',unit:'шт.',quantity,cost:300*quantity,
    }]:[]})});
    const editDocs=()=>db.inventoryMovementLine.findMany({where:{tenantId:tenant.id,
      movement:{tenantId:tenant.id,sourceType:'record-sale',sourceId:saleRecord}},include:{movement:true}});
    const one=await sell(1);
    assert.equal(one.status,200,await one.clone().text());
    assert.equal((await one.json()).settlement.planTotal,1500);
    assert.equal((await sell(1)).status,200);
    assert.equal((await editDocs()).length,1);
    const two=await sell(2);
    assert.equal(two.status,200,await two.clone().text());
    assert.equal((await two.json()).settlement.planTotal,1800);
    assert.deepEqual((await editDocs()).map(l=>[l.direction,Number(l.quantity),l.containerDelta]),
      [['OUT',85,-1],['OUT',85,-1]]);
    const oversell=await sell(3);
    assert.equal(oversell.status,409,await oversell.clone().text());
    const rowAfterReject=await db.record.findUniqueOrThrow({where:{tenantId_recordId:{tenantId:tenant.id,recordId:saleRecord}}});
    assert.equal(rowAfterReject.data.products[0].quantity,2);
    const persistedSettlement=await db.financeSettlement.findUniqueOrThrow({where:{tenantId_sourceType_sourceId:{
      tenantId:tenant.id,sourceType:'record',sourceId:saleRecord}}});
    assert.equal(persistedSettlement.data.planTotal,1800);
    const drop=await sell(0);
    assert.equal(drop.status,200,await drop.clone().text());
    assert.equal((await drop.json()).settlement.planTotal,1200);

    const uiStock={id:'visit-browser-stock',person:{key:personKey},date:visitDate,from:'12:00',to:'13:00',
      procedures:[{id:procedureId,name:'Окрашивание',cost:1200}],
      consumableTemplates:[{procedureId,groups:[{name:'Корни',items:[{itemId:stockId,unit:'г',quantity:10}]}]}]};
    await db.record.create({data:{tenantId:tenant.id,recordId:uiStock.id,data:uiStock}});
    const {verifyJournalStockBrowser}=await import('./professional-journal-stock-browser.mjs');
    await verifyJournalStockBrowser({candidateRoot,browserTools:process.env.PROFESSIONAL_BROWSER_TOOLS,
      professionalUrl:url.split('/finance/')[0],token,record:uiStock,item:{
        itemId:stockId,name:'Краситель',unit:'г',receiptUnit:'шт.',grossWeight:100,tareWeight:15,
      }});
    const uiStockSaved=await db.record.findUniqueOrThrow({where:{tenantId_recordId:{tenantId:tenant.id,recordId:uiStock.id}}});
    assert.equal(uiStockSaved.data.consumableTemplates[0].groups[0].items[0].quantity,11);
    assert.equal(uiStockSaved.data.consumablesPosted,false);

    assert.deepEqual((await editDocs()).filter(l=>l.direction==='IN').map(l=>[Number(l.quantity),l.containerDelta]),[[170,2]]);

    const salePayRecord='visit-mixed-wallet';
    await db.record.create({data:{tenantId:tenant.id,recordId:salePayRecord,data:{id:salePayRecord,
      person:{key:personKey},date:visitDate,from:'12:00',to:'13:00',
      procedures:[{id:'cut',name:'Стрижка',cost:1200}]}}});
    const salePayEdit=saleUrl.replace('/'+saleRecord+'/','/'+salePayRecord+'/');
    const saleSaved=await fetch(salePayEdit,{method:'PUT',headers,body:JSON.stringify({products:[{
      id:retailId,inventoryItemId:retailId,name:'Товар',unit:'шт.',quantity:1,cost:300,
    }]})});
    assert.equal(saleSaved.status,200,await saleSaved.clone().text());
    const mixedCount=()=>db.inventoryMovement.count({where:{tenantId:tenant.id,sourceId:salePayRecord,sourceType:'record-sale'}});
    assert.equal(await mixedCount(),1);
    const mixedUrl=url.split('/finance/')[0]+'/finance/journal-cash/'+salePayRecord;
    const mixedCharge=await fetch(mixedUrl,{method:'POST',headers,body:JSON.stringify(chargeBody(1500))});
    assert.equal(mixedCharge.status,200,await mixedCharge.clone().text());
    const mixedReceipt=await mixedCharge.json();
    assert.equal(mixedReceipt.due,0);
    const storedMixed=await db.financeOperation.findUniqueOrThrow({where:{tenantId_operationId:{
      tenantId:tenant.id,operationId:mixedReceipt.operationId}}});
    assert.deepEqual(storedMixed.data.positionMovements.map(p=>[p.positionType,p.route,p.amount]),[
      ['procedure','SERVICE_REVENUE',1200],['product','PRODUCT_REVENUE',300],
    ]);
    const mixedRefund=await fetch(mixedUrl+'/refunds/'+encodeURIComponent(mixedReceipt.operationId),{method:'POST',headers,
      body:JSON.stringify({requestId:randomUUID(),amount:1500,walletId:'cash',occurredAt:now.toISOString(),reason:'Test mixed'})});
    assert.equal(mixedRefund.status,200,await mixedRefund.clone().text());
    const storedRefund=await db.financeOperation.findUniqueOrThrow({where:{tenantId_operationId:{
      tenantId:tenant.id,operationId:(await mixedRefund.json()).operationId}}});
    assert.deepEqual(storedRefund.data.positionMovements.map(p=>[p.positionType,p.route,p.amount]),[
      ['procedure','SERVICE_REFUND',1200],['product','PRODUCT_REFUND',300],
    ]);
    assert.equal(await mixedCount(),1,'Money refund is not a physical return');
  }finally{
    if(professional)await new Promise(resolve=>professional.close(resolve));
    await api.close();
  }
});

test('remaining legacy payment and deletion plus explicit storage facts preserve the dated ledger',async()=>{
  const db=new PrismaService();
  try {
    const tenant=await db.tenant.create({data:{name:'Paired recipe lifecycle '+randomUUID()}});
    const tenantId=tenant.id,recordId='recipe-lifecycle',itemId='lifecycle-colour',procedureId='dye',personKey='lifecycle-client';
    const finance=new FinanceService(db,null);
    const inventory=new InventoryService(db,finance,new InventoryCriteriaService(db));
    const records=new RecordService(db,null,finance,null,inventory);
    const settlement=new PaymentSettlementService(db,finance,inventory);
    const now=new Date();
    const dated=days=>new Date(now.getTime()-days*86400000).toISOString().slice(0,10);
    const visitDay=dated(2);
    await db.person.create({data:{tenantId,key:personKey,data:{key:personKey}}});
    await db.businessAuxiliaryState.create({data:{tenantId,data:{wallets:[{id:'cash',name:'Касса'}]}}});
    const record={id:recordId,person:{key:personKey},date:visitDay,from:'12:00',to:'13:00',
      procedures:[{id:procedureId,name:'Окрашивание',cost:1200}]};
    await db.record.create({data:{tenantId,recordId,data:record}});
    const item=await db.inventoryItem.create({data:{tenantId,itemId,name:'Окрашивание',position:1,
      unit:'г',receiptUnit:'шт.',consumeUnit:'г',grossWeight:100,tareWeight:15,nominalQuantity:85,nominalUnit:'г'}});
    const previousSupplier=await db.inventoryCounterparty.create({data:{tenantId,name:'Старый поставщик'}});
    const oldList=await db.inventoryCounterpartyPriceList.create({data:{tenantId,counterpartyId:previousSupplier.id,
      revision:1,filename:'old-x.csv',format:'csv',sha256:'proof',sourceFile:Buffer.from('fixture'),
      effectiveFrom:new Date(visitDay+'T00:00:00Z')}});
    await db.inventoryUnitCostPeriod.createMany({data:[
      {tenantId,inventoryItemId:item.id,effectiveFrom:new Date(visitDay+'T00:00:00Z'),unitCost:16,catalogId:oldList.id},
      {tenantId,inventoryItemId:item.id,effectiveFrom:new Date(dated(1)+'T00:00:00Z'),unitCost:20},
    ]});
    await db.$transaction(tx=>inventory.createMovementInTx(tx,tenantId,{kind:'RECEIPT',occurredAt:dated(3)+'T12:00:00Z',
      lines:[{itemId,quantity:100,unitCost:12}]}));
    const source={tenantId,sourceType:'record-consumption',sourceId:recordId};
    const savedLines=()=>db.inventoryMovementLine.findMany({
      where:{tenantId,movement:source},include:{movement:true},orderBy:[{createdAt:'asc'},{id:'asc'}],
    });
    const templates=quantity=>[{procedureId,groups:[{name:'Корни',items:[{itemId,unit:'г',quantity}]}]}];
    const net=async()=> (await savedLines()).reduce((sum,row)=>sum+pDirection(row)*Number(row.quantity),0);
    const pDirection=row=>row.direction==='OUT'?1:-1;
    // Seed a previously saved recipe. The public Core editor was removed;
    // the real Professional browser editor is verified in the test above.
    await db.record.update({where:{tenantId_recordId:{tenantId,recordId}},data:{data:{
      ...record,consumableTemplates:templates(10),consumablesNote:'Сохранить примечание',consumablesPosted:false,
    }}});
    assert.deepEqual(await savedLines(),[],'Unpaid draft does not touch stock');
    await settlement.recordPayment(tenantId,{
      source:{type:'record',id:recordId},person:{key:personKey},
      settlement:{items:[{sourceType:'procedure',sourceId:procedureId,name:'Окрашивание',price:1200}]},
      allocations:[{walletId:'cash',walletName:'Касса',amount:1200}],serviceAmount:1200,paymentTiming:'settlement',
      occurredAt:now.toISOString(),
    });
    // Expose the confirmed source even though the item has no current
    // supplier relationship to that catalog.
    const snapshot=await inventory.snapshot(tenantId);
    assert.deepEqual(snapshot.items.find(row=>row.itemId===itemId).purchaseCatalogIds,[oldList.id]);
    const stockFacts=()=>db.$transaction(tx=>readProfessionalRecordStockFacts(tx,tenantId,recordId,[]),
      {isolationLevel:'RepeatableRead'});
    const stockFirst=await stockFacts();
    assert.deepEqual(stockFirst.items[0].unitCostPeriods.map(p=>String(p.unitCost)),['16','20']);
    assert.equal(stockFirst.record.consumablesNote,'Сохранить примечание');
    assert.deepEqual(stockFirst.movements[0].lines.map(l=>[l.direction,String(l.quantity),String(l.unitCost)]),[['OUT','10','16']]);
    assert.equal((await stockFacts()).stockVersion,stockFirst.stockVersion);
    const first=await savedLines();
    assert.equal(first.length,1);
    assert.deepEqual([first[0].movement.kind,first[0].direction,Number(first[0].quantity),Number(first[0].unitCost),Number(first[0].amount)],
      ['CONSUMPTION','OUT',10,16,160]);
    assert.equal(first[0].movement.occurredAt.toISOString().slice(0,10),visitDay);
    await db.$transaction(tx=>records.releaseRecordSalesInTx(tx,tenantId,recordId));
    assert.equal(await net(),0);
    const afterRelease=await savedLines();
    assert.equal(afterRelease.length,2);
    const reversed=afterRelease.find(row=>row.direction==='IN');
    assert.deepEqual([reversed.movement.kind,Number(reversed.quantity),Number(reversed.unitCost),Number(reversed.amount)],['CORRECTION',10,16,160]);
    await db.$transaction(tx=>records.releaseRecordSalesInTx(tx,tenantId,recordId));
    assert.equal((await savedLines()).length,2,'Repeated reversal must be a no-op');

    // Exercise the new storage primitive with an explicit unknown rate for
    // an older visit. The legacy selector would have used the future first rate.
    const delegated='recipe-delegated',early=dated(4);
    await db.record.create({data:{tenantId,recordId:delegated,data:{...record,id:delegated,date:early}}});
    const factsFor=()=>db.$transaction(tx=>readProfessionalRecordStockFacts(tx,tenantId,delegated,[itemId]),
      {isolationLevel:'RepeatableRead'});
    const commit=p=>db.$transaction(tx=>inventory.persistProfessionalRecordStockPlanInTx(tx,tenantId,delegated,[itemId],p),
      {isolationLevel:'Serializable'});
    const facts=await factsFor();
    const planned={recordId:delegated,stockVersion:facts.stockVersion,
      recipe:{templates:templates(3),posted:true,note:'Атомарно'},
      movements:[{kind:'CONSUMPTION',procedureKey:procedureId,occurredAt:early+'T12:00:00Z',
        lines:[{itemId,quantity:3,direction:'OUT',unitCost:null}]}]};
    await commit(planned);
    await assert.rejects(commit(planned),/Склад или запись изменились/);
    const saved=await factsFor();
    assert.equal(saved.record.consumablesNote,'Атомарно');
    assert.equal(saved.movements.length,1);
    assert.deepEqual(saved.movements[0].lines.map(l=>[l.direction,l.costKnown,String(l.unitCost),String(l.amount)]),
      [['OUT',false,'0','0']]);
    await commit({recordId:delegated,stockVersion:saved.stockVersion,recipe:null,
      movements:[{...planned.movements[0],kind:'CORRECTION',
        lines:[{itemId,quantity:3,direction:'IN',unitCost:null}]}]});
    const undone=await factsFor();
    assert.equal(undone.record.consumablesNote,'Атомарно');
    assert.deepEqual(undone.movements.flatMap(m=>m.lines).map(l=>[l.direction,l.costKnown]).sort(),
      [['IN',false],['OUT',false]]);
  } finally {
    await db.$disconnect();
  }
});
