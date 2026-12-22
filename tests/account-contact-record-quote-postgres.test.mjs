import test from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {readFileSync} from 'node:fs';
import {randomUUID} from 'node:crypto';

test('User contact quote is the persisted visit and settlement and lawful prepayment', {skip:process.env.BOOKING_QUOTE_TEST!=='isolated-postgres'}, async(t)=>{
  const url = new URL(process.env.DATABASE_URL);
  assert.equal(url.hostname,'127.0.0.1');
  assert.equal(url.port,'54329');
  assert.equal(url.pathname,'/book_staging');
  const req = createRequire(new URL('../server/package.json',import.meta.url));
  const service=(file,name)=>req('./dist/'+file+'.js')[name];
  const PrismaService=service('prisma.service','PrismaService');
  const AccountRuntimeController=service('account/account-runtime.controller','AccountRuntimeController');
  const AccountGuard=service('account/account.guard','AccountGuard');
  const AccountRecordService=service('account/account-record.service','AccountRecordService');
  const AccountContactRecordService=service('account/account-contact-record.service','AccountContactRecordService');
  const db=new PrismaService();
  const access=new (service('saas-access/saas-access.service','SaasAccessService'))(db);
  const finance=new (service('finance/finance.service','FinanceService'))(db,access);
  const time=new (service('time/time.service','TimeService'))();
  const procedures=new (service('procedure/procedure.service','ProcedureService'))(db);
  const inventory=new (service('inventory/inventory.service','InventoryService'))(db,finance,
    new (service('inventory/inventory-criteria.service','InventoryCriteriaService'))(db));
  const records=new (service('record/record.service','RecordService'))(db,time,finance,procedures,inventory);
  const business=new (service('business-state/business-state.service','BusinessStateService'))(db,records,procedures);
  const identity=new (service('online-booking/person-identity.service','PersonIdentityService'))(business,db);
  const bookingNotices=[];
  const notice={createEventForTenantOwner:async(_t,event)=>bookingNotices.push(event),createEventForPerson:async(_t,_p,event)=>bookingNotices.push(event)};
  const consent=new (service('tenant-document-archive/consent-policy.service','ConsentPolicyService'))(
    {get:async()=>({data:{documents:[{id:'pdn-consent',version:1,personConsent:true,required:true}],history:[]}})},db,business);
  const OnlineBookingService=service('online-booking/online-booking.service','OnlineBookingService');
  const online=new OnlineBookingService(db,{}, {},business,{publicDocuments:async()=>[]},consent,{},identity,time,records,procedures,access);
  const BookingFlowService=service('online-booking/booking-flow.service','BookingFlowService');
  const flow=new BookingFlowService(online,business,consent,records,procedures,time,access);
  const accountRecords=new AccountRecordService(online,flow,notice,db,consent);
  const contact=new AccountContactRecordService(accountRecords,notice,db,records,procedures,time,access,identity);
  const refundNotices=[];
  const payment=new (service('finance/payment-settlement.service','PaymentSettlementService'))(db,finance,inventory);
  const refundController=new (service('finance/finance.controller','FinanceController'))(finance,payment,
    {createEventForPerson:async(_tenant,_person,event)=>{refundNotices.push(event)}},db);
  const {Module,ServiceUnavailableException}=req('@nestjs/common'),{NestFactory}=req('@nestjs/core'),{JwtModule,JwtService}=req('@nestjs/jwt');
  class FixtureApp {}
  Module({imports:[JwtModule.register({secret:randomUUID()})],controllers:[AccountRuntimeController],providers:[
    AccountGuard,{provide:PrismaService,useValue:db},{provide:AccountRecordService,useValue:accountRecords},
    {provide:AccountContactRecordService,useValue:contact},{provide:OnlineBookingService,useValue:online},
    ...[['document-registry/account-document.service','AccountDocumentService'],
      ['email-verification/email-verification.service','EmailVerificationService'],['notification/web-push.service','WebPushService'],
      ['history/history.service','HistoryService']].map(([file,name])=>({provide:service(file,name),useValue:{}})),
  ]})(FixtureApp);
  const api=await NestFactory.create(FixtureApp,{logger:false,abortOnError:false});
  let tenant,platform,disabledTenant;
  const clients=[];
  try {
    await api.listen(0,'127.0.0.1');
    const jwt=api.get(JwtService);
    const date=new Date(Date.now()+7*86400000).toISOString().slice(0,10);
    const collisionDate=new Date(Date.now()+8*86400000).toISOString().slice(0,10);
    const jointDate=new Date(Date.now()+9*86400000).toISOString().slice(0,10);
    tenant=await db.tenant.create({data:{name:'Isolated quote '+randomUUID()}});
    const tenantId=tenant.id;
    await db.tenantAccess.create({data:{tenantId,status:'ACTIVE',commercialMode:'LIVE'}});
    platform=await db.platformAccount.create({data:{email:randomUUID()+'@example.invalid',passwordHash:'fixture'}});
    const profile=await db.profile.create({data:{tenantId,platformAccountId:platform.id,name:'Fixture',phones:[],emails:[],telegrams:[],customProfessions:[]}});
    await db.workplace.create({data:{tenantId,profileId:profile.id,key:'studio',name:'Fixture',links:[]}});
    await db.businessOperationalState.create({data:{tenantId,data:{days:[date,collisionDate,jointDate].map(date=>({workplaceId:'studio',date,from:'09:00',to:'18:00'})),breaks:[],
      procedures:[{id:'haircut',name:'Haircut',duration:60,cost:{mode:'amount',amount:7000},workplaces:[{workplaceId:'studio'}]}]}}});
    await db.businessAuxiliaryState.create({data:{tenantId,data:{wallets:[{id:'cash',name:'Касса'}]}}});
    const seed=async(key,link=true)=>{
      const phone='+799'+String(parseInt(randomUUID().slice(0,8),16)%100000000).padStart(8,'0');
      const account=await db.account.create({data:{email:randomUUID()+'@example.invalid',phone,name:'Fixture '+key,passwordHash:'fixture'}});
      clients.push(account.id);
      if(link){
        await db.accountTenantLink.create({data:{tenantId,accountId:account.id}});
        await db.$executeRaw`INSERT INTO "TenantConsentEvent" ("id","tenantId","subjectType","subjectKey","contactType","contactValue","documentId","documentVersion","status","acceptedAt","source","occurredAt","createdAt")
          VALUES (${randomUUID()},${tenantId},'ACCOUNT',${account.id},'','','pdn-consent',1,'accepted',NOW(),'isolated-fixture',NOW(),NOW())`;
        await db.person.create({data:{tenantId,key,data:{key,id:key,name:account.name,email:account.email,emails:[account.email],phones:[account.phone],accounts:[account.id],discountPercent:10}}});
      }
      return {key,account,headers:{'Content-Type':'application/json',authorization:'Bearer '+await jwt.signAsync({sub:account.id,kind:'account'})}};
    };
    const manual=await seed('manual'),deposit=await seed('deposit'),stranger=await seed('stranger',false);
    await db.loyaltyDepositInstance.create({data:{id:randomUUID(),tenantId,depositId:randomUUID(),programId:'fixture-deposit',personKey:deposit.key,
      person:{key:deposit.key},terms:{termMode:'dated',termStartDate:'2000-01-01',termEndDate:'2099-12-31',benefitType:'discount',benefitValue:20},
      initialAmount:10000,principalBalance:10000,benefitBalance:0,balance:10000,status:'active',fundedAt:new Date(),fundingOperationId:randomUUID()}});
    await db.event.create({data:{id:randomUUID(),tenantId,ownerType:'professional',ownerId:platform.id,workplaceId:'studio',
      date,from:'14:00',to:'15:00',title:'Fixture planned event'}});
    const base=await api.getUrl()+'/account/contacts/'+tenantId;
    const body={workplaceKey:'studio',date,procedureIds:['haircut']};
    const post=async(path,client,data=body)=>{
      const response=await fetch(base+path,{method:'POST',headers:client?.headers||{'Content-Type':'application/json'},body:JSON.stringify(data)});
      return {status:response.status,body:await response.json()};
    };
    assert.equal((await post('/record-quote',null)).status,401);
    assert.equal((await post('/record-quote',stranger)).status,403);
    const blocked=await post('/records',manual,{...body,from:'14:30'});
    assert.equal(blocked.status,409,JSON.stringify(blocked.body));
    assert.equal(await db.record.count({where:{tenantId}}),0);
    for(const [client,from,total,discount] of [[manual,'10:00',6300,700],[deposit,'12:00',5600,1400]]){
      const quote=await post('/record-quote',client);
      assert.equal(quote.status,201,JSON.stringify(quote.body));
      assert.deepEqual(quote.body,{planTotal:total,discountTotal:discount});
      const created=await post('/records',client,{...body,from});
      assert.equal(created.status,201,JSON.stringify(created.body));
      const id=created.body.recordId;
      assert.ok(id);
      const persisted=await db.financeSettlement.findUnique({where:{tenantId_sourceType_sourceId:{tenantId,sourceType:'record',sourceId:id}}});
      assert.equal(persisted.data.planTotal,total);
      const history=await records.listForPeople(tenantId,[{key:client.key,id:client.key}]);
      const row=history.find(x=>x.id===id);
      assert.equal(row.finance.planTotal,total);
      const pay=(serviceAmount,paymentTiming,occurredAt=new Date().toISOString())=>payment.recordPayment(tenantId,{source:{type:'record',id},person:{key:client.key},
        workplace:'studio',occurredAt,paymentTiming,settlement:row.finance,allocations:[{walletId:'cash',walletName:'Касса',amount:serviceAmount}],serviceAmount});
      let remaining=total;
      if(client===manual){
        await assert.rejects(pay(total,'prepayment'),/Предоплата должна быть частичной оплатой/);
        await pay(1000,'prepayment',new Date(Date.now()-10800000).toISOString());
        const paid=await db.financeOperation.findMany({where:{tenantId,sourceType:'record',sourceId:id,kind:'payment'}});
        assert.equal(paid.length,1);
        assert.equal(paid[0].data.serviceAmount,1000);
        const original=paid[0];
        const first=await refundController.refund({auth:{tenantId}},original.operationId,
          {occurredAt:new Date(Date.now()-3600000).toISOString(),walletId:'cash',walletName:'Касса',amount:100});
        const second=await refundController.refund({auth:{tenantId}},original.operationId,
          {occurredAt:new Date(Date.now()-7200000).toISOString(),walletId:'cash',walletName:'Касса',amount:200});
        assert.ok(second.refundOperationId);
        assert.notEqual(first.refundOperationId,second.refundOperationId);
        const exact=await db.financeOperation.findUnique({where:{tenantId_operationId:{tenantId,operationId:second.refundOperationId}}});
        assert.equal(exact.originalOperationId,original.operationId);
        assert.equal(exact.sourceId,id);
        assert.equal(exact.data.serviceAmount,200);
        assert.equal(refundNotices.at(-1).entityId,second.refundOperationId);
        remaining=total-700;
      }else{
        await assert.rejects(pay(1000,'prepayment'),/Предоплата должна быть частичной оплатой/);
      }
      // Move only the test clock beyond the actual booked visit. Do not
      // weaken the Professional policy or change the persisted visit date.
      t.mock.timers.enable({apis:['Date'],now:new Date(date+'T15:00:00Z')});
      try{
        await pay(remaining,'settlement');
        const final=await db.financeOperation.findMany({where:{tenantId,sourceType:'record',sourceId:id,kind:'payment'}});
        assert.equal(final.reduce((sum,o)=>sum+o.data.serviceAmount,0),client===manual?total+300:total);
        assert.equal((await records.listForPeople(tenantId,[{key:client.key,id:client.key}])).find(x=>x.id===id).finance.planTotal,total);
      }finally{t.mock.timers.reset();}
    }

    // Exercise the real record + stock + settlement persistence transaction.
    await inventory.createItem(tenantId,{itemId:'ATOMIC-PRODUCT',manufacturer:'Fixture',name:'Fixture Sale Product',unit:'шт.',canSell:true,
      saleUnit:'шт.',receiptUnit:'шт.',quantity:3,lastPurchasePrice:10,occurredAt:new Date().toISOString()});
    await db.person.create({data:{tenantId,key:'atomic-person',data:{key:'atomic-person',name:'Fixture'}}});
    const atomicId=randomUUID();
    const sale={id:atomicId,date,workplaceId:'studio',from:'16:00',person:{key:'atomic-person',name:'Fixture'},
      procedureIds:['haircut'],products:[{id:'p1',inventoryItemId:'ATOMIC-PRODUCT',quantity:1,unit:'шт.',cost:100}],source:'manual'};
    const actualPersist=finance.persistVerifiedSettlement.bind(finance);
    const fault=async(fn)=>{
      finance.persistVerifiedSettlement=async(...args)=>{
        await actualPersist(...args);
        throw new ServiceUnavailableException('Isolated settlement persistence fault');
      };
      try{await assert.rejects(fn,/Isolated settlement persistence fault/);}
      finally{finance.persistVerifiedSettlement=actualPersist;}
    };
    const exactStock=async()=>await db.inventoryMovement.count({where:{tenantId,sourceType:'record-sale',sourceId:atomicId}});
    const exactRecord=async()=>await db.record.findUnique({where:{tenantId_recordId:{tenantId,recordId:atomicId}}});
    const exactSettlement=async()=>await db.financeSettlement.findUnique({where:{tenantId_sourceType_sourceId:{tenantId,sourceType:'record',sourceId:atomicId}}});
    await fault(()=>records.create(tenantId,sale));
    assert.equal(await exactRecord(),null);
    assert.equal(await exactSettlement(),null);
    assert.equal(await db.recordEvent.count({where:{tenantId,recordId:atomicId}}),0);
    assert.equal(await exactStock(),0);
    await records.create(tenantId,sale);
    assert.equal(await db.recordEvent.count({where:{tenantId,recordId:atomicId}}),1);
    assert.equal(await exactStock(),1);
    const beforeRecord=(await exactRecord()).data;
    const beforeSettlement=(await exactSettlement()).data;
    const changed={...beforeRecord,products:[{...beforeRecord.products[0],quantity:2,cost:200}]};
    await fault(()=>records.upsertFromOwner(tenantId,atomicId,changed));
    assert.deepEqual((await exactRecord()).data,beforeRecord);
    assert.deepEqual((await exactSettlement()).data,beforeSettlement);
    assert.equal(await exactStock(),1);
    await records.upsertFromOwner(tenantId,atomicId,changed);
    assert.equal((await exactRecord()).data.products[0].quantity,2);
    assert.equal(await exactStock(),2);
    assert.notEqual((await exactSettlement()).data.planTotal,beforeSettlement.planTotal);
    // A real unpaid record's debt remains visible on recovery; a legacy
    // removed-person entry is intentionally excluded only for that reason.
    const {syncPersonalAccountDebt,listPersonalAccountsWithActivity}=req('./dist/loyalty/personal-account-state.js');
    const latestSettlement=(await exactSettlement()).data;
    const due=latestSettlement.planTotal;
    await db.$transaction(tx=>syncPersonalAccountDebt(tx,{tenantId,personKey:'atomic-person',sourceType:'record',sourceId:atomicId,
      outstandingAmount:due,occurredAt:new Date(),data:{settlement:latestSettlement}}));
    let outage=false;
    const scopedDb={person:db.person,ueiState:db.ueiState,$executeRaw:db.$executeRaw.bind(db),$queryRaw:async(...args)=>{
      const sql=String(args[0]);
      if(outage&&sql.includes('SELECT * FROM "LoyaltyPersonalAccountDebt"'))throw new ServiceUnavailableException('Isolated debt read fault');
      const result=await db.$queryRaw(...args);
      return sql.includes('SELECT account.*')?[...result,{personKey:'fixture-legacy-removed'}]:result;
    }};
    const list=()=>listPersonalAccountsWithActivity(scopedDb,tenantId);
    assert.equal((await list()).find(row=>row.personKey==='atomic-person').debtTotal,due);
    outage=true;
    await assert.rejects(list,/Isolated debt read fault/);
    outage=false;
    assert.equal((await list()).find(row=>row.personKey==='atomic-person').debtTotal,due);

    // Global history must fail visibly on projection outage, never replace
    // the UI's prior data with a false empty array; access-denied tenant
    // exclusion still works through the real SaasAccess service.
    disabledTenant=await db.tenant.create({data:{name:'Unavailable linked professional '+randomUUID()}});
    await db.tenantAccess.create({data:{tenantId:disabledTenant.id,status:'ACTIVE',commercialMode:'DEMO'}});
    await db.accountTenantLink.create({data:{tenantId:disabledTenant.id,accountId:manual.account.id}});
    const globalUrl=await api.getUrl()+'/account/records';
    const before=await fetch(globalUrl,{headers:manual.headers});
    assert.equal(before.status,200,await (before.ok?Promise.resolve(''):before.clone().text()));
    const known=await before.json();
    assert.equal(known.length,1);
    assert.equal(known[0].tenantId,tenantId);
    const originalList=records.listForPeople.bind(records);
    records.listForPeople=async()=>{throw new ServiceUnavailableException('Isolated projection outage');};
    try{
      const failure=await fetch(globalUrl,{headers:manual.headers});
      assert.equal(failure.status,503,await failure.text());
    }finally{records.listForPeople=originalList;}
    const recovered=await fetch(globalUrl,{headers:manual.headers});
    assert.equal(recovered.status,200);
    assert.deepEqual((await recovered.json()).map(row=>[row.tenantId,row.id]),known.map(row=>[row.tenantId,row.id]));
    // Exact authenticated HTTP race: force both requests past their
    // initial availability read before either is allowed to persist.
    const realAvailability=records.validateAvailability.bind(records);
    let arrived=0,release,timeout;
    const gate=new Promise(resolve=>{release=resolve;});
    const expire=new Promise((_,reject)=>{timeout=setTimeout(()=>reject(new Error('Both requests did not reach availability gate')),8000);});
    records.validateAvailability=async(...args)=>{
      await realAvailability(...args);
      if(args[1]?.date===collisionDate && args.length===3){
        if(++arrived===2)release();
        await Promise.race([gate,expire]);
      }
    };
    let race;
    try{
      race=await Promise.all([post('/records',manual,{...body,date:collisionDate,from:'10:00'}),
        post('/records',deposit,{...body,date:collisionDate,from:'10:00'})]);
    }finally{
      clearTimeout(timeout);
      records.validateAvailability=realAvailability;
    }
    assert.equal(arrived,2);
    assert.deepEqual(race.map(row=>row.status).sort(),[201,409],JSON.stringify(race));
    const onDay=async(day)=>(await db.record.findMany({where:{tenantId}})).filter(row=>row.data.date===day);
    assert.equal((await onDay(collisionDate)).length,1);
    // Professional owner edits still use the same overlap policy and the
    // destination schedule lock, without changing unrelated dates or IDs.
    const movedOwner=await records.create(tenantId,{date:jointDate,workplaceId:'studio',from:'16:00',
      person:{key:'move-fixture'},procedureIds:['haircut'],source:'manual'});
    await assert.rejects(()=>records.upsertFromOwner(tenantId,movedOwner.id,{...movedOwner,date:collisionDate,from:'10:00'}),/занято/);
    const notMoved=await db.record.findUnique({where:{tenantId_recordId:{tenantId,recordId:movedOwner.id}}});
    assert.equal(notMoved.data.date,jointDate);
    await records.upsertFromOwner(tenantId,movedOwner.id,{...movedOwner,date:collisionDate,from:'11:00'});
    assert.equal((await db.record.findUnique({where:{tenantId_recordId:{tenantId,recordId:movedOwner.id}}})).data.date,collisionDate);
    assert.equal((await onDay(jointDate)).length,0);

    // Independent concurrent payments on the same record serialize against
    // its actual balance. Both lawful partials persist; overpayment cannot.
    const moveSettlement=(await db.financeSettlement.findUnique({where:{tenantId_sourceType_sourceId:{tenantId,sourceType:'record',sourceId:movedOwner.id}}})).data;
    const concurrentPay=amount=>payment.recordPayment(tenantId,{source:{type:'record',id:movedOwner.id},workplace:'studio',
      occurredAt:new Date().toISOString(),paymentTiming:'prepayment',settlement:moveSettlement,allocations:[{walletId:'cash',walletName:'Касса',amount}],serviceAmount:amount});
    await Promise.all([concurrentPay(1000),concurrentPay(1000)]);
    const overpaid=await Promise.allSettled([concurrentPay(4000),concurrentPay(4000)]);
    assert.equal(overpaid.filter(x=>x.status==='fulfilled').length,1);
    const rejected=overpaid.find(x=>x.status==='rejected');
    assert.match(String(rejected.reason?.message),/Оплата превышает остаток/);
    const concurrentOps=await db.financeOperation.findMany({where:{tenantId,sourceType:'record',sourceId:movedOwner.id,kind:'payment'}});
    assert.equal(concurrentOps.length,3);
    assert.equal(concurrentOps.reduce((sum,row)=>sum+row.data.serviceAmount,0),6000);
    // Force three known-aborted real DB transactions after their payment
    // writes. The fourth retry must commit once, not duplicate its ledger.
    let attempts=0;
    const retryDb=new Proxy(db,{get(target,key){
      if(key==='$transaction')return (fn,opts)=>db.$transaction(async tx=>{
        const result=await fn(tx);
        if(++attempts<=3)throw Object.assign(new Error('Isolated serialization conflict'),{code:'P2034'});
        return result;
      },opts);
      const value=Reflect.get(target,key);return typeof value==='function'?value.bind(target):value;
    }});
    const retryPayment=new (service('finance/payment-settlement.service','PaymentSettlementService'))(retryDb,finance,inventory);
    await retryPayment.recordPayment(tenantId,{source:{type:'record',id:movedOwner.id},workplace:'studio',occurredAt:new Date().toISOString(),
      paymentTiming:'prepayment',settlement:moveSettlement,allocations:[{walletId:'cash',walletName:'Касса',amount:100}],serviceAmount:100});
    assert.equal(attempts,4);
    const retriedOps=await db.financeOperation.findMany({where:{tenantId,sourceType:'record',sourceId:movedOwner.id,kind:'payment'}});
    assert.equal(retriedOps.length,4);
    assert.equal(retriedOps.reduce((sum,row)=>sum+row.data.serviceAmount,0),6100);

    const oldBookerPhone=manual.account.phone,oldBookerDigits=oldBookerPhone.replace(/\D/g,'');
    await db.accountContact.upsert({where:{type_value:{type:'PHONE',value:oldBookerDigits}},create:{accountId:manual.account.id,type:'PHONE',value:oldBookerDigits,isPrimary:true},update:{isPrimary:true}});
    const jointUrl=await api.getUrl()+'/account/professionals/'+tenantId+'/records';
    const jointInput={workplaceKey:'studio',date:jointDate,from:'10:00',mode:'joint',participants:[
      {id:'self',name:manual.account.name,phone:manual.account.phone,email:manual.account.email,procedureIds:['haircut']},
      {id:'guest',name:deposit.account.name,phone:deposit.account.phone,email:deposit.account.email,procedureIds:['haircut']},
    ]};
    const postJoint=async()=>{
      const response=await fetch(jointUrl,{method:'POST',headers:manual.headers,body:JSON.stringify(jointInput)});
      return {status:response.status,body:await response.json()};
    };
    const persistGroup=finance.persistPreparedRecordSettlement.bind(finance);
    const failedIds=[],priorNotices=bookingNotices.length;
    const oldDelete=business.deleteRecord.bind(business);
    let compensations=0;
    finance.persistPreparedRecordSettlement=async(...args)=>{
      await persistGroup(...args);
      failedIds.push(args[2]);
      if(failedIds.length===2)throw new ServiceUnavailableException('Isolated second joint member persistence fault');
    };
    business.deleteRecord=async()=>{compensations++;throw new Error('Isolated cleanup unavailable');};
    try{
      const failure=await postJoint();
      assert.equal(failure.status,503,JSON.stringify(failure.body));
      assert.equal(failedIds.length,2);
      assert.equal(compensations,0);
      assert.equal((await onDay(jointDate)).length,0);
      assert.equal(await db.recordEvent.count({where:{tenantId,recordId:{in:failedIds}}}),0);
      assert.equal(await db.financeSettlement.count({where:{tenantId,sourceType:'record',sourceId:{in:failedIds}}}),0);
      assert.equal(bookingNotices.length,priorNotices);
    }finally{
      finance.persistPreparedRecordSettlement=persistGroup;
      business.deleteRecord=oldDelete;
    }
    const successful=await postJoint();
    assert.equal(successful.status,201,JSON.stringify(successful.body));
    assert.equal(successful.body.recordIds.length,2);
    const jointRows=await onDay(jointDate);
    assert.equal(jointRows.length,2);
    assert.deepEqual(jointRows.map(row=>row.data.from).sort(),['10:00','11:00']);
    assert.equal(await db.recordEvent.count({where:{tenantId,recordId:{in:successful.body.recordIds}}}),2);
    assert.equal(await db.financeSettlement.count({where:{tenantId,sourceType:'record',sourceId:{in:successful.body.recordIds}}}),2);
    assert.equal(bookingNotices.length,priorNotices+2);

    // Actual third-party visit retains the exact booker account, independent
    // of a later owner of the old phone. A legacy contact-only booking can be
    // projected only from proven primary contact ownership at its creation.
    const manualPerson=await business.bookingIdentityForAccount(tenantId,manual.account.id);
    const guestRow=jointRows.find(row=>row.data.person.key!==manual.key);
    assert.ok(guestRow);assert.equal(guestRow.data.createdBy.accountId,manual.account.id);
    await db.accountContact.upsert({where:{type_value:{type:'EMAIL',value:deposit.account.email}},create:{accountId:deposit.account.id,type:'EMAIL',value:deposit.account.email,isPrimary:true},update:{isPrimary:true}});
    await db.$executeRaw`UPDATE "Account" SET "emailVerifiedAt"=CURRENT_TIMESTAMP WHERE id=${deposit.account.id}`;
    // Exercise the exact historical migration INSERT against populated data,
    // preserving the subsequent separate rows for profile/email-change pin.
    const upgradeLegacyId=randomUUID(),upgradeAmbiguousId=randomUUID();
    const upgradeRows=[
      [upgradeLegacyId,{type:'booking',booker:{phone:oldBookerPhone}}],
      [upgradeAmbiguousId,{type:'booking',booker:{phone:oldBookerPhone,email:deposit.account.email}}],
    ];
    for(const [id,createdBy] of upgradeRows) await db.record.create({data:{tenantId,recordId:id,data:{...guestRow.data,id,createdBy}}});
    const beforeUpgrade=await db.record.findMany({where:{tenantId,recordId:{in:[upgradeLegacyId,upgradeAmbiguousId]}},orderBy:{recordId:'asc'}});
    const bookerMigration=readFileSync(new URL('../server/prisma/migrations/20261222173400_record_booker_ownership/migration.sql',import.meta.url),'utf8');
    const backfill=bookerMigration.slice(bookerMigration.indexOf('INSERT INTO "RecordBookerOwnership"'));
    assert.ok(backfill.startsWith('INSERT INTO "RecordBookerOwnership"'));
    await db.$transaction(tx=>tx.$executeRawUnsafe(backfill));
    const provedUpgrade=await db.$queryRaw`SELECT "recordId","accountId" FROM "RecordBookerOwnership" WHERE "tenantId"=${tenantId} AND "recordId"=ANY(${[upgradeLegacyId,upgradeAmbiguousId]}::text[])`;
    assert.equal(provedUpgrade.find(row=>row.recordId===upgradeLegacyId).accountId,manual.account.id);
    assert.equal(provedUpgrade.find(row=>row.recordId===upgradeAmbiguousId).accountId,null);
    assert.deepEqual(await db.record.findMany({where:{tenantId,recordId:{in:[upgradeLegacyId,upgradeAmbiguousId]}},orderBy:{recordId:'asc'}}),beforeUpgrade);
    console.log('PASS: exact populated record creator migration backfill and conflicting ownership marker without changing historical visits');
    const legacyId=randomUUID(),ambiguousId=randomUUID(),emailLegacyId=randomUUID();
    const oldDepositEmail=deposit.account.email;
    await db.record.create({data:{tenantId,recordId:legacyId,data:{...guestRow.data,id:legacyId,
      createdBy:{type:'booking',booker:{phone:oldBookerPhone}}}}});
    await db.record.create({data:{tenantId,recordId:ambiguousId,data:{...guestRow.data,id:ambiguousId,
      createdBy:{type:'booking',booker:{phone:oldBookerPhone,email:deposit.account.email}}}}});
    const ownRow=jointRows.find(row=>row.recordId!==guestRow.recordId);
    await db.record.create({data:{tenantId,recordId:emailLegacyId,data:{...ownRow.data,id:emailLegacyId,
      createdBy:{type:'booking',booker:{email:oldDepositEmail}}}}});
    const dpIdentity=await business.bookingIdentityForAccount(tenantId,deposit.account.id);
    assert.ok((await records.listForPeople(tenantId,dpIdentity.memberPeople,deposit.account.id)).some(row=>row.id===emailLegacyId));
    let verificationMessage;
    const emailService=new (service('email-verification/email-verification.service','EmailVerificationService'))(db,{send:async message=>{verificationMessage=message;}});
    const newDepositEmail=randomUUID()+'@example.invalid';
    assert.equal((await emailService.changeAccount(deposit.account.id,newDepositEmail)).sent,true);
    const verificationToken=verificationMessage.text.match(/token=([A-Za-z0-9_-]+)/)?.[1];assert.ok(verificationToken);
    assert.equal((await emailService.confirmAccount(verificationToken)).verified,true);
    assert.equal((await db.$queryRaw`SELECT "accountId" FROM "RecordBookerOwnership" WHERE "tenantId"=${tenantId} AND "recordId"=${emailLegacyId}`)[0].accountId,deposit.account.id);
    assert.ok((await records.listForPeople(tenantId,dpIdentity.memberPeople,deposit.account.id)).some(row=>row.id===emailLegacyId));
    const laterEmail=await db.account.create({data:{email:oldDepositEmail,phone:'+796'+String(parseInt(randomUUID().slice(0,8),16)%100000000).padStart(8,'0'),name:'Different verified email owner',passwordHash:'fixture'}});
    clients.push(laterEmail.id);
    await db.accountContact.create({data:{accountId:laterEmail.id,type:'EMAIL',value:oldDepositEmail,isPrimary:true}});
    await db.$executeRaw`UPDATE "Account" SET "emailVerifiedAt"=CURRENT_TIMESTAMP WHERE id=${laterEmail.id}`;
    await db.accountTenantLink.create({data:{tenantId,accountId:laterEmail.id}});
    const laterEmailHistory=await fetch(globalUrl,{headers:{authorization:'Bearer '+await jwt.signAsync({sub:laterEmail.id,kind:'account'})}});
    assert.equal(laterEmailHistory.status,200);assert.deepEqual(await laterEmailHistory.json(),[]);
    const oldHistory=await records.listForPeople(tenantId,manualPerson.memberPeople,manual.account.id);
    assert.ok(oldHistory.some(row=>row.id===guestRow.recordId));
    assert.ok(oldHistory.some(row=>row.id===legacyId));
    assert.ok(!oldHistory.some(row=>row.id===ambiguousId));
    const newBookerPhone='+798'+String(parseInt(randomUUID().slice(0,8),16)%100000000).padStart(8,'0');
    await online.updateGlobalAccount(manual.account.id,{phone:newBookerPhone});
    const later=await db.account.create({data:{email:randomUUID()+'@example.invalid',phone:oldBookerPhone,name:'Different owner of old phone',passwordHash:'fixture'}});
    clients.push(later.id);
    await db.accountContact.create({data:{accountId:later.id,type:'PHONE',value:oldBookerDigits,isPrimary:true}});
    await db.accountTenantLink.create({data:{tenantId,accountId:later.id}});
    const laterHeaders={'Content-Type':'application/json',authorization:'Bearer '+await jwt.signAsync({sub:later.id,kind:'account'})};
    const laterHistory=await fetch(globalUrl,{headers:laterHeaders});assert.equal(laterHistory.status,200,await (laterHistory.ok?Promise.resolve(''):laterHistory.clone().text()));
    assert.deepEqual(await laterHistory.json(),[]);
    const laterIdentity=await business.bookingIdentityForAccount(tenantId,later.id);
    assert.equal(laterIdentity.matchedPerson.key,'account-'+later.id);
    assert.equal(laterIdentity.matchedPerson.discountPercent,0);
    assert.equal(laterIdentity.matchedPerson.identityReview.status,'CONTACT_CONFLICT');
    const exactHistory=await fetch(globalUrl,{headers:manual.headers});assert.equal(exactHistory.status,200);
    const exactIds=(await exactHistory.json()).map(row=>row.id);
    assert.ok(successful.body.recordIds.every(id=>exactIds.includes(id)));
    assert.ok(exactIds.includes(legacyId));assert.ok(exactIds.includes(upgradeLegacyId));
    assert.ok(!exactIds.includes(upgradeAmbiguousId)); // previously proved legacy creator stays the same.
    const retained=(await db.$queryRaw`SELECT "accountId" FROM "RecordBookerOwnership" WHERE "tenantId"=${tenantId} AND "recordId"=${legacyId}`)[0];
    assert.equal(retained.accountId,manual.account.id);
    assert.equal((await db.$queryRaw`SELECT "accountId" FROM "RecordBookerOwnership" WHERE "tenantId"=${tenantId} AND "recordId"=${ambiguousId}`)[0].accountId,null);
    await db.record.delete({where:{tenantId_recordId:{tenantId,recordId:legacyId}}});
    assert.equal((await db.$queryRaw`SELECT COUNT(*)::int count FROM "RecordBookerOwnership" WHERE "tenantId"=${tenantId} AND "recordId"=${legacyId}`)[0].count,0);
    assert.ok(await db.record.findUnique({where:{tenantId_recordId:{tenantId,recordId:guestRow.recordId}}}));
    console.log('PASS: actual account history/booking quote never transfers exact creator, joint/other visit or legacy contact-only booking to a later phone owner');

  } finally{
    if(disabledTenant)await db.tenant.delete({where:{id:disabledTenant.id}});
    if(tenant){
      await db.inventoryMovement.deleteMany({where:{tenantId:tenant.id}});
      await db.inventoryItem.deleteMany({where:{tenantId:tenant.id}});
      await db.inventoryCostRefresh.deleteMany({where:{tenantId:tenant.id}});
      await db.inventoryClassificationGroup.deleteMany({where:{tenantId:tenant.id}});
      await db.inventoryCriteriaCatalog.deleteMany({where:{tenantId:tenant.id}});
      await db.tenant.delete({where:{id:tenant.id}});
    }
    if(clients.length)await db.account.deleteMany({where:{id:{in:clients}}});
    if(platform)await db.platformAccount.delete({where:{id:platform.id}});
    await api.close();
  }
});
