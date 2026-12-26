import assert from 'node:assert/strict';
import test from 'node:test';
import {randomUUID} from 'node:crypto';
import {createRequire} from 'node:module';
import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {verifyJournalStockBrowser} from './professional-journal-stock-browser.mjs';
const root=process.env.CORE_RECIPE_TEST_ROOT,candidateRoot=process.env.PROFESSIONAL_PAYMENT_TEST_ROOT;
assert.ok(root&&candidateRoot);
const u=new URL(process.env.DATABASE_URL);
assert.equal(u.hostname,'127.0.0.1');assert.equal(u.port,'54329');assert.equal(u.pathname,'/book_staging');
for(const [file,removed] of [
  ['server/src/record/record.service.ts','async saveConsumables('],
  ['server/src/inventory/inventory.service.ts','syncRecordConsumptionInTx('],
  ['server/src/finance/payment-settlement.service.ts','syncRecordConsumptionInTx('],
])assert.equal(readFileSync(join(root,file),'utf8').includes(removed),false,removed);
const require=createRequire(join(root,'server/package.json'));
const {PrismaService}=require('./dist/prisma.service.js');
const {InventoryService}=require('./dist/inventory/inventory.service.js');
const {InventoryCriteriaService}=require('./dist/inventory/inventory-criteria.service.js');
const {FinanceService}=require('./dist/finance/finance.service.js');
const {PaymentSettlementService}=require('./dist/finance/payment-settlement.service.js');
const {BusinessStateController}=require('./dist/business-state/business-state.controller.js');
const {BusinessStateService}=require('./dist/business-state/business-state.service.js');
const {RecordService}=require('./dist/record/record.service.js');
const {EventService}=require('./dist/event/event.service.js');
const {NoteService}=require('./dist/note/note.service.js');
const {NotificationEventService}=require('./dist/notification/notification-event.service.js');
const {ProfileService}=require('./dist/profile/profile.service.js');
const {SaasAccessService}=require('./dist/saas-access/saas-access.service.js');
const {TimeService}=require('./dist/time/time.service.js');
const {JwtAuthGuard}=require('./dist/auth/jwt-auth.guard.js');
const {Module}=require('@nestjs/common'),{NestFactory}=require('@nestjs/core'),{JwtModule,JwtService}=require('@nestjs/jwt');

test('existing Journal URLs with physically removed Core planner and no new settings',async()=>{
  class Fixture {}
  Module({imports:[JwtModule.register({secret:randomUUID()})],controllers:[BusinessStateController],
    providers:[PrismaService,JwtAuthGuard,...[EventService,NoteService,NotificationEventService,ProfileService,SaasAccessService,TimeService]
      .map(provide=>({provide,useValue:{}})),
      {provide:InventoryService,inject:[PrismaService],useFactory:db=>new InventoryService(db,new FinanceService(db,null),new InventoryCriteriaService(db))},
      {provide:RecordService,inject:[PrismaService,InventoryService],useFactory:(db,inventory)=>new RecordService(db,null,new FinanceService(db,null),null,inventory)},
      {provide:BusinessStateService,inject:[PrismaService,RecordService],useFactory:(db,records)=>new BusinessStateService(db,records,null)},
      {provide:PaymentSettlementService,inject:[PrismaService,InventoryService],useFactory:(db,inventory)=>new PaymentSettlementService(db,new FinanceService(db,null),inventory)},
    ]})(Fixture);
  const api=await NestFactory.create(Fixture,{logger:false,abortOnError:false});
  const realFetch=globalThis.fetch;
  const financePlans=[];
  let professional;
  try{
    await api.listen(0,'127.0.0.1');
    const db=api.get(PrismaService),jwt=api.get(JwtService),inventory=api.get(InventoryService);
    const tenant=await db.tenant.create({data:{name:'Automatic recipe release '+randomUUID()}});
    const owner=await db.platformAccount.create({data:{email:randomUUID()+'@example.invalid',passwordHash:'fixture'}});
    await db.membership.create({data:{tenantId:tenant.id,platformAccountId:owner.id,role:'OWNER'}});
    const token=await jwt.signAsync({sub:owner.id,tenantId:tenant.id,role:'OWNER'});
    const recordId='release-recipe',itemId='release-colour',procedureId='colour-service',personKey='fixture';
    const date=days=>new Date(Date.now()+days*86400000).toISOString().slice(0,10),visit=date(-2);
    const template=quantity=>[{procedureId,groups:[{name:'Корни',items:[{itemId,unit:'г',quantity}]}]}];
    const record={id:recordId,person:{key:personKey},date:visit,from:'12:00',to:'13:00',
      procedures:[{id:procedureId,name:'Окрашивание',cost:1200}],consumableTemplates:template(10),consumablesNote:'Сохранить примечание'};
    await db.person.create({data:{tenantId:tenant.id,key:personKey,data:{key:personKey}}});
    await db.businessAuxiliaryState.create({data:{tenantId:tenant.id,data:{wallets:[{id:'cash',name:'Касса'}]}}});
    await db.record.create({data:{tenantId:tenant.id,recordId,data:record}});
    const colour=await db.inventoryItem.create({data:{tenantId:tenant.id,itemId,name:'Краситель',unit:'г',receiptUnit:'шт.',grossWeight:100,tareWeight:15,position:1}});
    await db.inventoryUnitCostPeriod.createMany({data:[
      {tenantId:tenant.id,inventoryItemId:colour.id,effectiveFrom:new Date(date(-4)),unitCost:16},
      {tenantId:tenant.id,inventoryItemId:colour.id,effectiveFrom:new Date(date(-1)),unitCost:20},
    ]});
    const {startProfessionalBackend}=await import(pathToFileURL(join(candidateRoot,'backend/server.mjs')).href);
    professional=await startProfessionalBackend({port:0});
    const professionalUrl='http://127.0.0.1:'+professional.address().port,directCoreUrl=await api.getUrl();
    const planned=[];
    let offline=false;
    globalThis.fetch=(input,init)=>{
      const url=String(input),prefix='https://prof.va-tools.ru/api/professional/inventory/';
      if(url==='https://prof.va-tools.ru/api/professional/finance/payment-plan'){
        const data=JSON.parse(init.body);
        assert.equal(new Headers(init.headers).has('authorization'),false);
        assert.doesNotMatch(init.body,/Касса|fixture|release-recipe|personKey|private-deposit|private-wallet|Private name|private-price|private-client|Private price|private-history/);
        for(const match of init.body.matchAll(/"walletName":"([^"]*)"/g))assert.match(match[1],/^(?:n[0-9]{6})?$/);
        financePlans.push(data.intent);
        return realFetch(professionalUrl+'/finance/payment-plan',init);
      }
      if(!url.startsWith(prefix))return realFetch(input,init);
      if(url===prefix+'purchase-order-plan')return realFetch(professionalUrl+'/inventory/purchase-order-plan',init);
      assert.equal(url,prefix+'record-stock-plan');
      const body=JSON.parse(init.body);
      assert.equal(init.redirect,'error');
      assert.equal(new Headers(init.headers).has('authorization'),false);
      assert.equal('personKey' in body.facts.record,false);
      planned.push(body.intent);
      if(offline)return Promise.resolve(new Response('{}',{status:503}));
      return realFetch(professionalUrl+'/inventory/record-stock-plan',init);
    };
    const {planProfessionalPaymentRefund,planProfessionalDepositDiscountPayment,planProfessionalDepositDiscountRefund}=require('./dist/finance/professional-payment-plan.js');
    const refund=await planProfessionalPaymentRefund({
      amount:60,walletId:'private-wallet',walletName:'Касса',
    },{serviceAmount:100,tips:0,personalAccountAmount:35,
      depositAllocations:[{depositId:'private-deposit',name:'Private name',amount:40,principalAmount:30,benefitAmount:10}],
    },[{serviceAmount:25,depositAllocations:[{depositId:'private-deposit',amount:25,principalAmount:25,benefitAmount:0}]}]);
    assert.deepEqual(refund.restoredDeposits,[{depositId:'private-deposit',name:'Private name',amount:15,principalAmount:5,benefitAmount:10}]);
    assert.deepEqual([refund.personalAccountRestored,refund.cashRefund],[35,10]);
    const granted=await planProfessionalDepositDiscountPayment({programType:'deposit',depositId:'private-deposit'},
      {planTotal:100,pricePercentTotal:30},50,20);
    assert.deepEqual([granted.depositId,granted.netAmount,granted.benefitAmount],['private-deposit',50,15]);
    const discountRefund=await planProfessionalDepositDiscountRefund({
      depositDiscount:{depositId:'private-deposit',netAmount:50,benefitAmount:15},
      priceCondition:{programType:'deposit',depositId:'different-old-deposit'},
    },20,10);
    assert.deepEqual([discountRefund.depositId,discountRefund.benefitAmount],['private-deposit',6]);
    const programTenant=await db.tenant.create({data:{name:'Isolated program selection '+randomUUID()}});
    await db.loyaltyDepositInstance.create({data:{
      id:'private-price-deposit',tenantId:programTenant.id,depositId:'private-price-deposit',programId:'private-price-program',
      programName:'Private price program',personKey:'private-client',person:{name:'Private price client'},
      terms:{termMode:'fixed',termStartDate:date(-5),termEndDate:date(-1),benefitType:'discount',benefitValue:12.5},
      initialAmount:100,principalBalance:100,benefitBalance:0,balance:100,fundedAt:new Date(date(-4)+'T14:00:00Z'),
      fundingOperationId:'private-funding-fact',
    }});
    const {resolvePersonPricePercent,resolveSelectedRecordProgramPricePercent,visitDatePriceMoment}=require('./dist/loyalty/price-condition.js');
    const before=visitDatePriceMoment(date(-5)), validAt=visitDatePriceMoment(visit), after=visitDatePriceMoment(date(0));
    const customer={key:'private-client'};
    assert.equal((await resolvePersonPricePercent(db,programTenant.id,customer,before)).percent,0);
    const chosen=await resolvePersonPricePercent(db,programTenant.id,customer,validAt);
    assert.deepEqual([chosen.source.depositId,chosen.percent],['private-price-deposit',12.5]);
    assert.deepEqual((await db.loyaltyDepositInstance.findUnique({where:{id:'private-price-deposit'}})).status,'expired');
    assert.equal((await resolvePersonPricePercent(db,programTenant.id,customer,after)).percent,0);
    assert.equal((await resolveSelectedRecordProgramPricePercent(db,programTenant.id,customer,{type:'club'},validAt)).percent,0);
    await assert.rejects(resolveSelectedRecordProgramPricePercent(db,programTenant.id,{key:'another-person'},
      {type:'deposit',assignmentId:'private-price-deposit'},validAt),/принадлежит другому человеку/);
    const {closeDepositForRefund,createDepositInstance,expireDepositInstances}=require('./dist/loyalty/deposit-state.js');
    const opened=await createDepositInstance(db,programTenant.id,{
      depositId:'private-price-opened',programId:'private-price-program',programName:'Private price program',
      person:{key:'private-client'},terms:{termMode:'fixed',termEndDate:date(-1),benefitType:'accrual',benefitValue:12.5},
      amount:500.17,occurredAt:validAt,fundingOperationId:'private-funding-fact-2',
    });
    assert.deepEqual([opened.initialAmount,opened.principalBalance,opened.benefitBalance,opened.balance].map(Number),
      [500.17,500.17,62.52,562.69]);
    await expireDepositInstances(db,programTenant.id,opened.depositId);
    const expired=await db.loyaltyDepositInstance.findUnique({where:{id:opened.id}});
    assert.deepEqual([expired.status,Number(expired.balance)],['expired',562.69]);
    const {DepositService}=require('./dist/loyalty/deposit.service.js');
    const cards=new DepositService(db,new FinanceService(db,null));
    await cards.fundExisting(programTenant.id,opened.depositId,{
      amount:10,walletId:'private-wallet',walletName:'Private name',occurredAt:validAt.toISOString(),
    });
    const stillExpired=await db.loyaltyDepositInstance.findUnique({where:{id:opened.id}});
    assert.deepEqual([stillExpired.status,Number(stillExpired.initialAmount),Number(stillExpired.balance)],['expired',510.17,562.69]);
    const historicTopUp=await db.financeOperation.findFirst({where:{tenantId:programTenant.id,kind:'deposit-funding',sourceId:opened.depositId}});
    assert.equal(Number(historicTopUp.data.amount),10);
    await assert.rejects(cards.deleteFunding(programTenant.id,opened.depositId,historicTopUp.operationId),/Последнее внесение/);
    const liveDeposit=await createDepositInstance(db,programTenant.id,{
      depositId:'private-price-live',programId:'private-price-program',programName:'Private price program',
      person:{key:'private-client'},terms:{termMode:'indefinite',benefitType:'accrual',benefitValue:20},
      amount:0,occurredAt:validAt,fundingOperationId:'private-funding-fact-3',
    });
    const fund=amount=>cards.fundExisting(programTenant.id,liveDeposit.depositId,{
      amount,walletId:'private-wallet',walletName:'Private name',occurredAt:new Date().toISOString(),
    });
    await fund(100);
    await fund(20);
    const change=await db.financeOperation.findFirst({where:{tenantId:programTenant.id,kind:'deposit-funding',sourceId:liveDeposit.depositId},
      orderBy:[{occurredAt:'desc'},{createdAt:'desc'}]});
    await cards.correctFunding(programTenant.id,liveDeposit.depositId,change.operationId,{
      amount:30,walletId:'private-wallet',walletName:'Private name',occurredAt:new Date().toISOString(),
    });
    const corrected=await db.loyaltyDepositInstance.findUnique({where:{id:liveDeposit.id}});
    assert.deepEqual([Number(corrected.initialAmount),Number(corrected.balance)],[130,156]);
    await cards.deleteFunding(programTenant.id,liveDeposit.depositId,change.operationId);
    const reverted=await db.loyaltyDepositInstance.findUnique({where:{id:liveDeposit.id}});
    assert.deepEqual([Number(reverted.initialAmount),Number(reverted.balance)],[100,120]);
    const withdrawalCard=await createDepositInstance(db,programTenant.id,{
      depositId:'private-history-card',programId:'private-price-program',programName:'Private price program',person:{key:'private-client'},
      terms:{termMode:'indefinite',benefitType:'discount',benefitValue:10},
      amount:100,occurredAt:validAt,fundingOperationId:'private-history-funding',
    });
    const insertHistory=(operationId,kind,sourceType,sourceId,data,originalOperationId='')=>db.financeOperation.create({
      data:{tenantId:programTenant.id,operationId,kind,status:'completed',sourceType,sourceId,occurredAt:new Date(validAt.getTime()+({payment:1000,refund:2000}[kind]||0)),data,originalOperationId},
    });
    await insertHistory('private-history-funding','deposit-funding','deposit',withdrawalCard.depositId,{amount:100});
    await insertHistory('private-history-paid','payment','record','private-history-record',{
      serviceAmount:36,depositAllocations:[{depositId:withdrawalCard.depositId,amount:36}],
      depositDiscount:{depositId:withdrawalCard.depositId,netAmount:36,benefitAmount:4},
    });
    await insertHistory('private-history-refund','refund','record','private-history-record',{
      serviceAmount:18,depositAllocations:[{depositId:withdrawalCard.depositId,amount:18}],
    },'private-history-paid');
    await db.loyaltyDepositInstance.update({where:{id:withdrawalCard.id},data:{principalBalance:82,balance:82}});
    await assert.rejects(db.$transaction(tx=>closeDepositForRefund(tx,programTenant.id,withdrawalCard.depositId,82,validAt)),/соответствовать остатку/);
    const stillOpen=await db.loyaltyDepositInstance.findUnique({where:{id:withdrawalCard.id}});
    assert.deepEqual([stillOpen.status,Number(stillOpen.balance)],['active',82]);
    const closed=await db.$transaction(tx=>closeDepositForRefund(tx,programTenant.id,withdrawalCard.depositId,80,validAt));
    assert.deepEqual([closed.refundableAmount,closed.conditionalWrittenOff],[80,2]);
    const afterClose=await db.loyaltyDepositInstance.findUnique({where:{id:withdrawalCard.id}});
    assert.deepEqual([afterClose.status,Number(afterClose.balance)],['closed',0]);
    const accountFns=require('./dist/loyalty/personal-account-state.js');
    await db.person.create({data:{tenantId:programTenant.id,key:'private-client',data:{key:'private-client',name:'Private name'}}});
    const accountParams={tenantId:programTenant.id,personKey:'private-client',sourceType:'record',sourceId:'private-history-account-record',occurredAt:validAt};
    const move=(direction,amount,extra={})=>db.$transaction(tx=>accountFns.applyPersonalAccountMovement(tx,
      {...accountParams,kind:'test-finance',eventId:'private-history-'+randomUUID(),direction,amount,...extra}));
    assert.equal((await move('IN',70)).balanceAfter,70);
    await db.$transaction(tx=>accountFns.updatePersonalAccountSettingsWith(tx,programTenant.id,'private-client',{spendLimitPercent:25.5}));
    const limits=await accountFns.personalAccountSpendAvailability(db,programTenant.id,'private-client',100);
    assert.deepEqual([limits.balance,limits.maxSpend],[70,25.5]);
    await assert.rejects(move('OUT',25.51,{chargeTotal:100,enforceSpendLimit:true}),/не более 25.5%/);
    const paid=await move('OUT',25.5,{chargeTotal:100,enforceSpendLimit:true});
    assert.equal(paid.balanceAfter,44.5);
    assert.equal((await move('IN',5.50)).balanceAfter,50);
    const debt=await db.$transaction(tx=>accountFns.syncPersonalAccountDebt(tx,{...accountParams,outstandingAmount:30}));
    await assert.rejects(db.$transaction(tx=>accountFns.reducePersonalAccountDebt(tx,programTenant.id,debt.id,30.01)),/превышает задолженность/);
    const part=await db.$transaction(tx=>accountFns.reducePersonalAccountDebt(tx,programTenant.id,debt.id,10));
    assert.deepEqual([part.status,part.outstandingAmount],['open',20]);
    const cleared=await db.$transaction(tx=>accountFns.reducePersonalAccountDebt(tx,programTenant.id,debt.id,20));
    assert.deepEqual([cleared.status,cleared.outstandingAmount],['closed',0]);
    const ahead='private-history-advance';
    await db.record.create({data:{tenantId:programTenant.id,recordId:ahead,data:{
      id:ahead,person:{key:'private-client'},date:date(2),from:'12:00',to:'13:00',
      procedures:[{id:'advance-service',name:'Service',cost:100}],
    }}});
    const prepareAdvance=(amount,paymentTiming='prepayment')=>api.get(PaymentSettlementService).recordPayment(programTenant.id,{
      source:{type:'record',id:ahead},person:{key:'private-client'},paymentTiming,
      settlement:{items:[{sourceType:'procedure',sourceId:'advance-service',price:100}]},
      allocations:[{walletId:'cash',walletName:'Private name',amount}],serviceAmount:amount,
      occurredAt:new Date().toISOString(),
    });
    await assert.rejects(prepareAdvance(100),/частичной оплатой/);
    await assert.rejects(prepareAdvance(30,'settlement'),/До начала визита/);
    const advance=await prepareAdvance(30);
    assert.deepEqual(advance.payment,{due:70,state:'partial'});
    const advanceLedger=await db.financeLedgerEntry.findFirst({where:{tenantId:programTenant.id,sourceId:ahead,economicType:'SERVICE_PREPAYMENT'}});
    assert.equal(Number(advanceLedger.amount),30);
    const operations=new FinanceService(db,null);
    const advanceOp=await db.financeOperation.findFirst({where:{tenantId:programTenant.id,kind:'payment',sourceId:ahead}});
    await assert.rejects(operations.correctOperation(programTenant.id,advanceOp.operationId,{
      allocations:[{walletId:'cash',walletName:'Private name',amount:101}],occurredAt:new Date().toISOString(),
    }),/превышает остаток/);
    await operations.correctOperation(programTenant.id,advanceOp.operationId,{
      allocations:[{walletId:'cash',walletName:'Private name',amount:25}],occurredAt:new Date().toISOString(),
    });
    const editedAdvance=await db.financeOperation.findUnique({where:{tenantId_operationId:{tenantId:programTenant.id,operationId:advanceOp.operationId}},include:{ledgerEntries:true}});
    assert.deepEqual(editedAdvance.ledgerEntries.map(entry=>[entry.economicType,entry.direction,Number(entry.amount)]),[['SERVICE_PREPAYMENT','IN',25]]);
    await operations.cancelOperation(programTenant.id,advanceOp.operationId,{occurredAt:new Date().toISOString()});
    const reversal=await db.financeOperation.findUnique({where:{tenantId_operationId:{tenantId:programTenant.id,operationId:'cancel-'+advanceOp.operationId}},include:{ledgerEntries:true}});
    assert.deepEqual(reversal.ledgerEntries.map(entry=>[entry.economicType,entry.direction,Number(entry.amount)]),[['REVERSAL','OUT',25]]);
    await operations.cancelOperation(programTenant.id,advanceOp.operationId,{occurredAt:new Date().toISOString()});
    assert.equal(await db.financeOperation.count({where:{tenantId:programTenant.id,originalOperationId:advanceOp.operationId,kind:'cancel'}}),1);
    const saleSource='private-history-sale';
    const settlementController=api.get(PaymentSettlementService);
    const saleResult=await settlementController.recordPayment(programTenant.id,{
      source:{type:'sale',id:saleSource},person:{key:'private-client'},
      settlement:{items:[
        { sourceType:'product',sourceId:'private-history-sale-item',name:'Private name',price:49.99,correctionMode:'percent',correctionPercent:10 },
        { sourceType:'procedure',sourceId:'private-history-sale-service',name:'Private price service',price:104.95,correctionMode:'money',correctionMoney:4.95 },
      ]},
      allocations:[{walletId:'cash',walletName:'Private name',amount:144.99}],serviceAmount:144.99,occurredAt:new Date().toISOString(),
    });
    assert.deepEqual(saleResult.payment,{due:0,state:'paid'});
    const saleOp=await db.financeOperation.findFirst({where:{tenantId:programTenant.id,kind:'payment',sourceId:saleSource}});
    assert.deepEqual(saleOp.data.settlement.items.map(row=>[row.sourceType,row.sourceId,row.planAmount]),[
      ['product','private-history-sale-item',44.99],['procedure','private-history-sale-service',100],
    ]);
    await settlementController.recordRefund(programTenant.id,saleOp.operationId,{
      amount:44.99,walletId:'cash',walletName:'Private name',occurredAt:new Date().toISOString(),
    });
    const saleRefund=await db.financeOperation.findFirst({where:{tenantId:programTenant.id,kind:'refund',originalOperationId:saleOp.operationId},include:{ledgerEntries:true}});
    assert.deepEqual(saleRefund.ledgerEntries.map(entry=>[entry.direction,Number(entry.amount)]),[['OUT',44.99]]);
    const manualArticle='private-history-manual';
    await db.financeArticle.create({data:{tenantId:programTenant.id,articleId:manualArticle,name:'Private name',
      direction:'OUT',economicType:'OPERATING_EXPENSE'}});
    const manual={direction:'OUT',articleId:manualArticle,requestId:'private-history-request-0001',occurredAt:new Date().toISOString(),
      lines:[{name:'Private name',quantity:2,unitPrice:12.50},{name:'Private price service',quantity:1,unitPrice:5.01}],
      allocations:[{walletId:'cash',walletName:'Private name',amount:10},{walletId:'cashless',walletName:'Private name',amount:20.01}],
    };
    const manualFinance=new FinanceService(db,null);
    await assert.rejects(manualFinance.recordManualOperation(programTenant.id,{...manual,allocations:[
      {walletId:'cash',amount:10},{walletId:'cash',amount:20.01},
    ]}),/разные кошельки/);
    await manualFinance.recordManualOperation(programTenant.id,manual);
    await manualFinance.recordManualOperation(programTenant.id,manual);
    const documents=await db.financeOperation.findMany({where:{tenantId:programTenant.id,sourceId:'manual-'+manual.requestId},orderBy:{operationId:'asc'},
      include:{ledgerEntries:true}});
    assert.deepEqual(documents.map(doc=>[doc.data.walletId,doc.data.total]),[['cash',10],['cashless',20.01]]);
    assert.equal(documents[0].ledgerEntries[0].data.positionQuantity,2);
    assert.deepEqual(documents[1].ledgerEntries.map(entry=>Number(entry.amount)).sort((a,b)=>a-b),[5.01,15]);
    const special=new FinanceService(db,null);
    const transfer={kind:'transfer',amount:12.34,fromWalletId:'cash',fromWalletName:'Private name',
      toWalletId:'cashless',toWalletName:'Private price service',occurredAt:new Date().toISOString()};
    await assert.rejects(special.recordSpecialOperation(programTenant.id,{...transfer,toWalletId:'cash'}),/разные кошельки/);
    await special.recordSpecialOperation(programTenant.id,transfer);
    const createdTransfer=await db.financeOperation.findFirst({where:{tenantId:programTenant.id,kind:'transfer'},include:{ledgerEntries:true}});
    const signature=row=>row.ledgerEntries.map(entry=>[entry.walletId,entry.direction,entry.economicType,Number(entry.amount)])
      .sort((a,b)=>a[0].localeCompare(b[0]));
    assert.deepEqual(signature(createdTransfer),[['cash','OUT','TRANSFER',12.34],['cashless','IN','TRANSFER',12.34]]);
    const reportSnapshot=await special.correctOperation(programTenant.id,createdTransfer.operationId,{amount:34.56});
    const editedTransfer=await db.financeOperation.findUnique({where:{tenantId_operationId:{tenantId:programTenant.id,
      operationId:createdTransfer.operationId}},include:{ledgerEntries:true}});
    assert.deepEqual(signature(editedTransfer),[['cash','OUT','TRANSFER',34.56],['cashless','IN','TRANSFER',34.56]]);
    const selectedOps=new Set([saleOp.operationId,saleRefund.operationId,advanceOp.operationId,reversal.operationId,
      createdTransfer.operationId,...documents.map(row=>row.operationId)]);
    const {hydrateFinanceFromServer}=await import(pathToFileURL(join(candidateRoot,'core/finance/data.js')).href);
    const {getZReport}=await import(pathToFileURL(join(candidateRoot,'core/finance/read.js')).href);
    const {getWalletBalance}=await import(pathToFileURL(join(candidateRoot,'core/finance/cash/data.js')).href);
    hydrateFinanceFromServer({
      operations:reportSnapshot.operations.filter(row=>selectedOps.has(row.operationId)),
      ledger:reportSnapshot.ledger.filter(row=>selectedOps.has(row.operationId)),
    });
    const report=getZReport();
    assert.deepEqual([report.totals.serviceRevenue,report.totals.productRevenue,report.totals.refunds],[100,44.99,44.99]);
    assert.deepEqual([report.totals.transferOut,report.totals.transferIn,report.totals.netCash],[34.56,34.56,69.99]);
    assert.deepEqual([getWalletBalance('cash'),getWalletBalance('cashless')],[55.44,14.55]);
    const {consumeDepositAllocations,restoreDepositAllocations,reconsumeDepositAllocations}=require('./dist/loyalty/deposit-state.js');
    const balanceAt=new Date();
    const spend=await db.$transaction(tx=>consumeDepositAllocations(tx,programTenant.id,
      [{depositId:liveDeposit.depositId,amount:110}],'private-client',balanceAt));
    assert.deepEqual(spend.map(a=>[a.principalAmount,a.benefitAmount]),[[100,10]]);
    const reduced=await db.loyaltyDepositInstance.findUnique({where:{id:liveDeposit.id}});
    assert.deepEqual([Number(reduced.principalBalance),Number(reduced.benefitBalance),Number(reduced.balance)],[0,10,10]);
    await db.$transaction(tx=>restoreDepositAllocations(tx,programTenant.id,spend,balanceAt));
    const restored=await db.loyaltyDepositInstance.findUnique({where:{id:liveDeposit.id}});
    assert.deepEqual([Number(restored.principalBalance),Number(restored.benefitBalance),Number(restored.balance)],[100,20,120]);
    await db.$transaction(tx=>reconsumeDepositAllocations(tx,programTenant.id,spend,'private-client',balanceAt));
    assert.equal(Number((await db.loyaltyDepositInstance.findUnique({where:{id:liveDeposit.id}})).balance),10);
    const prices=new FinanceService(db,null);
    const oldPrices=await prices.calculateSettlement([
      {sourceType:'product',sourceId:'private-history-reprice',name:'Private name',price:100,correctionMode:'money',correctionMoney:10},
    ]);
    const nextPrices=await prices.repriceSettlement([
      {sourceType:'product',sourceId:'private-history-reprice',name:'Private name',cost:120},
      {sourceType:'procedure',sourceId:'private-history-added',name:'Private price service',cost:45},
    ],oldPrices,0);
    assert.deepEqual(nextPrices.items.map(row=>[row.sourceId,row.planAmount]),[['private-history-reprice',110],['private-history-added',45]]);
    await db.$transaction(tx=>inventory.createMovementInTx(tx,tenant.id,{kind:'RECEIPT',occurredAt:date(-5)+'T10:00:00Z',
      lines:[{itemId,quantity:170,unitCost:12}]}),{timeout:30000});
    await verifyJournalStockBrowser({candidateRoot,browserTools:process.env.PROFESSIONAL_BROWSER_TOOLS,
      professionalUrl,directCoreUrl,token,record,item:{itemId,name:'Краситель',unit:'г',receiptUnit:'шт.',grossWeight:100,tareWeight:15}});
    const lineRows=()=>db.inventoryMovementLine.findMany({where:{tenantId:tenant.id,
      movement:{tenantId:tenant.id,sourceType:'record-consumption',sourceId:recordId}},orderBy:{quantity:'asc'}});
    const headers={authorization:'Bearer '+token,'content-type':'application/json'};
    const base=directCoreUrl+'/business-state/records/'+recordId;
    const pay=amount=>api.get(PaymentSettlementService).recordPayment(tenant.id,{
      source:{type:'record',id:recordId},person:{key:personKey},
      settlement:{items:[{sourceType:'procedure',sourceId:procedureId,name:'Окрашивание',price:1200}]},
      allocations:[{walletId:'cash',walletName:'Касса',amount}],serviceAmount:amount,paymentTiming:'settlement',
      occurredAt:new Date().toISOString(),
    });
    await pay(400);assert.deepEqual(await lineRows(),[]);
    offline=true;
    await assert.rejects(pay(800),/Professional не подтвердил план/);
    assert.deepEqual(await lineRows(),[]);
    assert.equal(await db.financeOperation.count({where:{tenantId:tenant.id,sourceId:recordId,kind:'payment'}}),1);
    offline=false;
    await pay(800);
    assert.deepEqual((await lineRows()).map(l=>[l.direction,Number(l.quantity),Number(l.unitCost),Number(l.amount)]),[['OUT',11,16,176]]);
    // Record is dated two days before today's observed count. The later edit
    // and deletion of that actual visit must never consume today's stock.
    const stockBeforeAudit=(await inventory.snapshot(tenant.id)).items.find(row=>row.itemId===itemId).balance;
    await db.$transaction(tx=>inventory.createMovementInTx(tx,tenant.id,{kind:'ADJUSTMENT',sourceType:'inventory-count',occurredAt:new Date().toISOString(),
      lines:[{itemId,quantity:0,expectedQuantity:stockBeforeAudit,actualQuantity:stockBeforeAudit}]}),{timeout:30000});
    const auditedStock=async()=> (await inventory.snapshot(tenant.id)).items.find(row=>row.itemId===itemId);
    const edit=await fetch(base+'/consumables',{method:'PUT',headers,body:JSON.stringify({templates:template(14)})});
    assert.equal(edit.status,200,await edit.clone().text());
    assert.equal((await edit.json()).note,'Сохранить примечание');
    assert.deepEqual((await lineRows()).map(l=>[l.direction,Number(l.quantity),Number(l.unitCost)]),[['OUT',3,16],['OUT',11,16]]);
    let checkedStock=await auditedStock();assert.equal(checkedStock.balance,stockBeforeAudit);assert.equal(checkedStock.stocktakeTotals.surplus,3);
    const remove=await fetch(base,{method:'DELETE',headers});assert.equal(remove.status,200,await remove.clone().text());
    assert.deepEqual((await lineRows()).map(l=>[l.direction,Number(l.quantity),Number(l.unitCost)]),[['OUT',3,16],['OUT',11,16],['IN',14,16]]);
    checkedStock=await auditedStock();assert.equal(checkedStock.balance,stockBeforeAudit);assert.equal(checkedStock.stocktakeTotals.shortage,11);assert.equal(checkedStock.stocktakeTotals.surplus,0);
    console.log('PASS actual Journal recipe edit/delete before observed checkpoint leaves current stock and price unchanged');
    await fetch(base,{method:'DELETE',headers});
    assert.equal((await lineRows()).length,3);
    assert.deepEqual(planned,['save','post','post','save','delete']);
    assert.equal(financePlans[0],'refund');
    assert.ok(financePlans.filter(intent=>intent==='funding').length>=3);
  }finally{globalThis.fetch=realFetch;if(professional)await new Promise(resolve=>professional.close(resolve));await api.close();}
});
