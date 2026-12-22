import test from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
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
  const notice={createEventForTenantOwner:async()=>{},createEventForPerson:async()=>{}};
  const consent=new (service('tenant-document-archive/consent-policy.service','ConsentPolicyService'))(
    {get:async()=>({data:{documents:[{id:'pdn-consent',version:1,personConsent:true,required:true}],history:[]}})},db,business);
  const accountRecords=new AccountRecordService({}, {}, notice,db,consent);
  const contact=new AccountContactRecordService(accountRecords,notice,db,records,procedures,time,access,identity);
  const refundNotices=[];
  const payment=new (service('finance/payment-settlement.service','PaymentSettlementService'))(db,finance,inventory);
  const refundController=new (service('finance/finance.controller','FinanceController'))(finance,payment,
    {createEventForPerson:async(_tenant,_person,event)=>{refundNotices.push(event)}},db);
  const {Module,ServiceUnavailableException}=req('@nestjs/common'),{NestFactory}=req('@nestjs/core'),{JwtModule,JwtService}=req('@nestjs/jwt');
  const OnlineBookingService=service('online-booking/online-booking.service','OnlineBookingService');
  const online=new OnlineBookingService(db,{}, {},business,{},consent,{},identity,time,records,procedures,access);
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
    tenant=await db.tenant.create({data:{name:'Isolated quote '+randomUUID()}});
    const tenantId=tenant.id;
    await db.tenantAccess.create({data:{tenantId,status:'ACTIVE',commercialMode:'LIVE'}});
    platform=await db.platformAccount.create({data:{email:randomUUID()+'@example.invalid',passwordHash:'fixture'}});
    const profile=await db.profile.create({data:{tenantId,platformAccountId:platform.id,name:'Fixture',phones:[],emails:[],telegrams:[],customProfessions:[]}});
    await db.workplace.create({data:{tenantId,profileId:profile.id,key:'studio',name:'Fixture',links:[]}});
    await db.businessOperationalState.create({data:{tenantId,data:{days:[{workplaceId:'studio',date,from:'09:00',to:'18:00'}],breaks:[],
      procedures:[{id:'haircut',name:'Haircut',duration:60,cost:{mode:'amount',amount:7000},workplaces:[{workplaceId:'studio'}]}]}}});
    await db.businessAuxiliaryState.create({data:{tenantId,data:{wallets:[{id:'cash',name:'Касса'}]}}});
    const seed=async(key,link=true)=>{
      const account=await db.account.create({data:{email:randomUUID()+'@example.invalid',name:'Fixture '+key,passwordHash:'fixture'}});
      clients.push(account.id);
      if(link){
        await db.accountTenantLink.create({data:{tenantId,accountId:account.id}});
        await db.$executeRaw`INSERT INTO "TenantConsentEvent" ("id","tenantId","subjectType","subjectKey","contactType","contactValue","documentId","documentVersion","status","acceptedAt","source","occurredAt","createdAt")
          VALUES (${randomUUID()},${tenantId},'ACCOUNT',${account.id},'','','pdn-consent',1,'accepted',NOW(),'isolated-fixture',NOW(),NOW())`;
        await db.person.create({data:{tenantId,key,data:{key,id:key,name:account.name,email:account.email,emails:[account.email],accounts:[account.id],discountPercent:10}}});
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
