import test from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {randomUUID} from 'node:crypto';

test('confirmed record deletion completes exact payment/deposit/account/stock/history chains',{skip:process.env.RECORD_DELETE_CHAIN_TEST!=='isolated-postgres',timeout:120_000},async()=>{
 const url=new URL(process.env.DATABASE_URL);
 assert.equal(url.hostname,'127.0.0.1');assert.equal(url.port,'54329');assert.equal(url.pathname,'/book_staging');
 const req=createRequire(new URL('../server/package.json',import.meta.url));
 const get=(file,name)=>req('./dist/'+file+'.js')[name];
 const PrismaService=get('prisma.service','PrismaService'),db=new PrismaService();
 const Access=get('saas-access/saas-access.service','SaasAccessService'),access=new Access(db);
 const Finance=get('finance/finance.service','FinanceService'),finance=new Finance(db,access);
 const Time=get('time/time.service','TimeService'),time=new Time();
 const Procedure=get('procedure/procedure.service','ProcedureService'),procedures=new Procedure(db);
 const Inventory=get('inventory/inventory.service','InventoryService'),inventory=new Inventory(db,finance,new (get('inventory/inventory-criteria.service','InventoryCriteriaService'))(db));
 const Record=get('record/record.service','RecordService'),records=new Record(db,time,finance,procedures,inventory);
 const Business=get('business-state/business-state.service','BusinessStateService'),business=new Business(db,records,procedures);
 const Payment=get('finance/payment-settlement.service','PaymentSettlementService'),payments=new Payment(db,finance,inventory);
 const Deposit=get('loyalty/deposit.service','DepositService'),deposits=new Deposit(db,finance);
 const PA=get('loyalty/personal-account.service','PersonalAccountService');
 const personal=new PA(db,new (get('finance/personal-account-finance.service','PersonalAccountFinanceService'))(db));
 const PersonIdentity=get('online-booking/person-identity.service','PersonIdentityService'),identity=new PersonIdentity(business,db);
 const Online=get('online-booking/online-booking.service','OnlineBookingService');
 const consent={accountConsentState:async()=>({pdnActive:true,consents:[]})};
 const online=new Online(db,{}, {},business,{},consent,{},identity,time,records,procedures,access);
 const Contacts=get('account-contacts/account-contacts.service','AccountContactsService'),contacts=new Contacts(db,consent,personal,deposits,records);
 const notices=[];
 const notification={createEventForPerson:async(...a)=>{notices.push(a);},createEventForTenantOwner:async()=>{},createEventForPersonKey:async()=>{}};
 const {Module}=req('@nestjs/common'),{NestFactory}=req('@nestjs/core'),{JwtModule,JwtService}=req('@nestjs/jwt');
 const JwtGuard=get('auth/jwt-auth.guard','JwtAuthGuard'),AccountGuard=get('account/account.guard','AccountGuard');
 const BusinessController=get('business-state/business-state.controller','BusinessStateController');
 const FinanceController=get('finance/finance.controller','FinanceController');
 const LoyaltyController=get('loyalty/loyalty.controller','LoyaltyController');
 const AccountController=get('account/account-runtime.controller','AccountRuntimeController');
 const ContactController=get('account-contacts/account-contacts.controller','AccountContactsController');
 class App{}
 Module({imports:[JwtModule.register({secret:randomUUID()})],controllers:[BusinessController,FinanceController,LoyaltyController,AccountController,ContactController],
  providers:[JwtGuard,AccountGuard,
   {provide:PrismaService,useValue:db},{provide:Access,useValue:access},{provide:Finance,useValue:finance},{provide:Time,useValue:time},
   {provide:Business,useValue:business},{provide:Payment,useValue:payments},{provide:Deposit,useValue:deposits},{provide:PA,useValue:personal},
   {provide:Online,useValue:online},{provide:Contacts,useValue:contacts},{provide:get('notification/notification-event.service','NotificationEventService'),useValue:notification},
   ...[['event/event.service','EventService'],['note/note.service','NoteService'],['profile/profile.service','ProfileService'],
    ['account/account-record.service','AccountRecordService'],['account/account-contact-record.service','AccountContactRecordService'],
    ['document-registry/account-document.service','AccountDocumentService'],['email-verification/email-verification.service','EmailVerificationService'],
    ['notification/web-push.service','WebPushService'],['history/history.service','HistoryService']].map(([p,n])=>({provide:get(p,n),useValue:{}}))
 ]})(App);
 const api=await NestFactory.create(App,{logger:false,abortOnError:false});
 let tenant,platform;const clients=[];
 try{
  await api.listen(0,'127.0.0.1');const jwt=api.get(JwtService),base=await api.getUrl();
  tenant=await db.tenant.create({data:{name:'Isolated complete record money chain '+randomUUID()}});
  const tenantId=tenant.id;
  await db.tenantAccess.create({data:{tenantId,status:'ACTIVE',commercialMode:'LIVE'}});
  platform=await db.platformAccount.create({data:{email:randomUUID()+'@example.invalid',passwordHash:'fixture'}});
  await db.membership.create({data:{tenantId,platformAccountId:platform.id,role:'OWNER'}});
  const profile=await db.profile.create({data:{tenantId,platformAccountId:platform.id,name:'Fixture',phones:[],emails:[],telegrams:[],customProfessions:[]}});
  await db.workplace.create({data:{tenantId,profileId:profile.id,key:'studio',name:'Fixture',timeZone:'UTC',links:[]}});
  const day=n=>new Date(Date.now()+(n+2)*86400000).toISOString().slice(0,10);
  const screenshotDay='2026-12-19',screenshotPayment='2026-12-19T19:15:00Z';
  await db.businessOperationalState.create({data:{tenantId,data:{days:[{workplaceId:'studio',date:screenshotDay,from:'09:00',to:'22:00'},...Array.from({length:80},(_,i)=>({workplaceId:'studio',date:day(i),from:'09:00',to:'18:00'}))],breaks:[],
    procedures:[{id:'haircut',name:'Стрижка',duration:60,cost:{mode:'amount',amount:7000},workplaces:[{workplaceId:'studio'}]}]}}});
  await db.businessAuxiliaryState.create({data:{tenantId,data:{wallets:[{id:'cash',name:'Касса'},{id:'card',name:'Карта'}]}}});
  const seed=async(key)=>{
   const phone='+799'+String(parseInt(randomUUID().slice(0,8),16)%100000000).padStart(8,'0');
   const account=await db.account.create({data:{email:randomUUID()+'@example.invalid',phone,name:'Fixture '+key,passwordHash:'fixture'}});
   clients.push(account.id);await db.accountTenantLink.create({data:{tenantId,accountId:account.id}});
   await db.accountContact.create({data:{accountId:account.id,type:'PHONE',value:phone.replace(/\D/g,''),isPrimary:true}});
   const person={id:key,key,name:account.name,accountId:account.id,accounts:[account.id],phone,phones:[phone],email:account.email,emails:[account.email]};
   await db.person.create({data:{tenantId,key,data:person}});
   return {account,person,token:await jwt.signAsync({sub:account.id,kind:'account'})};
  };
  const client=await seed('client'),other=await seed('other'),whole=await seed('whole'),cardOwner=await seed('card-owner');
  const ownerToken=await jwt.signAsync({sub:platform.id,tenantId,role:'OWNER'});
  const request=async(method,path,body,token=ownerToken,expected=null)=>{
   const response=await fetch(base+path,{method,headers:{authorization:'Bearer '+token,'Content-Type':'application/json'},...(body===undefined?{}:{body:JSON.stringify(body)})});
   const data=await response.json();if(expected!==null)assert.equal(response.status,expected,method+' '+path+' '+JSON.stringify(data));
   else assert.ok(response.ok,method+' '+path+' '+response.status+' '+JSON.stringify(data));
   return data;
  };
  const now=()=>new Date().toISOString();
  const programId='program-discount';
  await db.loyaltyDepositProgram.create({data:{tenantId,programId,data:{id:programId,name:'Депозит 20%',amount:75000,amountMode:'fixed',benefitType:'discount',benefitValue:20,
    termMode:'dated',termStartDate:'2000-01-01',termEndDate:'2099-12-31',showToAll:true,status:'active'}}});
  const fund=person=>request('POST','/loyalty/deposits/fund',{programId,person,amount:35000,walletId:'cash',walletName:'Касса',occurredAt:'2026-12-09T18:40:00Z'});
  const funded=await fund(client.person),untouchedDeposit=await fund(other.person),wholeDeposit=await fund(whole.person),cardDeposit=await fund(cardOwner.person);
  const paPath=person=>'/loyalty/personal-accounts/person/'+person.key;
  await request('POST',paPath(client.person)+'/fund',{amount:20000,walletId:'cash',walletName:'Касса',occurredAt:now()});
  await request('POST',paPath(other.person)+'/fund',{amount:1000,walletId:'cash',walletName:'Касса',occurredAt:now()});
  const depositPath=person=>'/loyalty/deposits/person/'+person.key;
  const getDeposit=async(person,id)=>(await request('GET',depositPath(person))).find(row=>row.depositId===id);
  const userDeposit=(person,id)=>request('GET','/account/contacts/'+tenantId+'/deposits/'+id,undefined,person.token);
  const userPA=person=>request('GET','/account/contacts/'+tenantId+'/personal-account',undefined,person.token);
  const pa=()=>request('GET',paPath(client.person));
  const balance=()=>getDeposit(client.person,funded.depositId);
  let slot=0;
  const create=async(person=client.person,extra={})=>{
   const id=randomUUID(),index=slot++*2;
   const record=await request('PUT','/business-state/records/'+id,{record:{id,date:day(index),from:'10:00',workplaceId:'studio',
     person,procedureIds:['haircut'],source:'manual',...extra}});
   assert.equal(record.id,id);const settlement=await db.financeSettlement.findUnique({where:{tenantId_sourceType_sourceId:{tenantId,sourceType:'record',sourceId:id}}});
   assert.ok(settlement?.data?.planTotal>0);return {id,index,record,settlement:settlement.data,person};
  };
  const pay=async(row,amounts={})=>{
   const total=amounts.serviceAmount??row.settlement.planTotal;
   const result=await request('POST','/finance/operations/payment',{source:{type:'record',id:row.id},person:row.person,workplace:'studio',occurredAt:now(),
     settlement:row.settlement,serviceAmount:total,...amounts});
   assert.ok(result.financePatch.operation.operationId);return result.financePatch.operation;
  };
  const refund=(op,amount)=>request('POST','/finance/operations/'+op.operationId+'/refund',{amount,walletId:'cash',walletName:'Касса',occurredAt:now()});
  const cancelMoney=(op)=>request('POST','/finance/operations/'+op.operationId+'/cancel',{occurredAt:now()});
  const facts=row=>db.financeOperation.findMany({where:{tenantId,sourceType:'record',sourceId:row.id},include:{ledgerEntries:true},orderBy:{operationId:'asc'}});
  const accountRecords=person=>request('GET','/account/records',undefined,person.token);
  const beforeMoney=async()=>({deposit:await balance(),account:await pa()});
  const moveCancel=async row=>{
   const prior=await facts(row),old=await beforeMoney();
   const moved=await request('PUT','/business-state/records/'+row.id,{record:{...row.record,date:day(row.index+1),from:'12:00'}});
   assert.equal(moved.id,row.id);assert.equal(moved.date,day(row.index+1));
   assert.deepEqual(await facts(row),prior);
   assert.equal((await balance()).balance,old.deposit.balance);assert.equal((await pa()).balance,old.account.balance);
   const id=randomUUID();await request('PUT','/business-state/record-events/'+id,{event:{id,recordId:row.id,type:'cancelled',at:now()}});
   assert.ok((await accountRecords(client)).some(item=>item.id===row.id&&item.status==='cancelled'));
   assert.deepEqual(await facts(row),prior);
  };
  const assertGone=async(row,expectedPerson=client)=>{
   assert.equal(await db.record.count({where:{tenantId,recordId:row.id}}),0);
   assert.equal(await db.recordEvent.count({where:{tenantId,recordId:row.id}}),0);
   assert.equal(await db.financeOperation.count({where:{tenantId,sourceType:'record',sourceId:row.id}}),0);
   assert.equal(await db.financeLedgerEntry.count({where:{tenantId,sourceType:'record',sourceId:row.id}}),0);
   assert.equal(await db.financeSettlement.count({where:{tenantId,sourceType:'record',sourceId:row.id}}),0);
   assert.equal((await db.$queryRaw`SELECT COUNT(*)::int count FROM "LoyaltyPersonalAccountMovement" WHERE "tenantId"=${tenantId} AND "sourceType"='record' AND "sourceId"=${row.id}`)[0].count,0);
   assert.equal((await db.$queryRaw`SELECT COUNT(*)::int count FROM "LoyaltyPersonalAccountDebt" WHERE "tenantId"=${tenantId} AND "sourceType"='record' AND "sourceId"=${row.id}`)[0].count,0);
   assert.ok(!(await accountRecords(expectedPerson)).some(item=>item.id===row.id));
   const snapshot=await request('GET','/finance');assert.ok(!snapshot.operations.some(op=>op.source?.type==='record'&&op.source?.id===row.id));
   assert.ok(!(await request('GET','/business-state')).records.some(record=>record.id===row.id));
  };
  const deleteRecord=async(row,expected,opts={})=>{
   const oldFacts=await facts(row);
   const ack=await request('DELETE','/business-state/records/'+row.id);
   assert.equal(ack.recordId,row.id);assert.equal(ack.deleted,1);assert.equal(ack.deletedFinanceOperations,oldFacts.length);
   assert.ok(ack.affectedPersonKeys.includes(row.person.key));assert.ok(Array.isArray(ack.affectedDepositIds));
   await assertGone(row,opts.person||client);
   if(expected){
    assert.equal((await balance()).balance,expected.deposit.balance);assert.equal((await pa()).balance,expected.account.balance);
    assert.deepEqual((await balance()).history,expected.deposit.history);
    assert.deepEqual((await pa()).movements,expected.account.movements);
    assert.deepEqual((await pa()).debts,expected.account.debts);
    assert.equal((await userDeposit(client,funded.depositId)).balance,expected.deposit.balance);
    assert.equal((await userPA(client)).balance,expected.account.balance);
   }
   const repeat=await request('DELETE','/business-state/records/'+row.id);
   assert.deepEqual(repeat,{recordId:row.id,deleted:0,deletedEvents:0,deletedFinanceOperations:0,deletedSettlements:0,affectedPersonKeys:[],affectedDepositIds:[],preservedNotes:0});
   return ack;
  };
  // Actual unrelated customer's paid visit and program must remain unchanged.
  const otherRecord=await create(other.person);
  await pay(otherRecord,{depositAllocations:[{depositId:untouchedDeposit.depositId,amount:otherRecord.settlement.planTotal}]});
  const otherFacts=await facts(otherRecord),otherBalance=await getDeposit(other.person,untouchedDeposit.depositId);
  const unaffected=async()=>{assert.deepEqual(await facts(otherRecord),otherFacts);assert.deepEqual(await getDeposit(other.person,untouchedDeposit.depositId),otherBalance);};
  // Primary user-reported path: a haircut paid from deposit with real prior refund.
  const initial=await beforeMoney(),first=await create(client.person,{date:screenshotDay,from:'19:15'});
  assert.equal(initial.deposit.fundedAmount,35000);assert.equal(Number(initial.deposit.terms.amount),75000);
  assert.equal(initial.deposit.balance,35000);assert.equal(Number(initial.deposit.terms.amount)-initial.deposit.fundedAmount,40000);
  assert.equal(first.settlement.planTotal,5600);assert.equal(first.settlement.pricePercentTotal,1400);
  const arrival=randomUUID();await request('PUT','/business-state/record-events/'+arrival,{event:{id:arrival,recordId:first.id,type:'arrived',at:screenshotPayment}});
  const paid=await pay(first,{occurredAt:screenshotPayment,depositAllocations:[{depositId:funded.depositId,amount:5600}]});
  const spent=await balance();assert.equal(spent.balance,29400);assert.equal(spent.fundedAmount,35000);
  assert.equal(Number(spent.terms.amount),75000);assert.equal(Number(spent.terms.amount)-spent.fundedAmount,40000);
  const benefit=spent.history.find(row=>row.operationId===paid.operationId);assert.equal(benefit.benefitGranted,1400);
  assert.equal((await userDeposit(client,funded.depositId)).balance,29400);
  const userReceipt=await request('GET','/account/contacts/'+tenantId+'/records/'+first.id,undefined,client.token);
  assert.equal(userReceipt.finance.planTotal,5600);
  const noteId=randomUUID(),globalNote=randomUUID();
  await db.note.create({data:{id:noteId,tenantId,ownerType:'profile',ownerId:profile.id,date:first.record.date,targetType:'record',targetId:first.id,text:'Preserve attached note',context:{untouched:'fact'}}});
  await db.note.create({data:{id:globalNote,ownerType:'account',ownerId:client.account.id,date:first.record.date,targetType:'record',targetId:first.id,text:'Global note',context:{private:'untouched'}}});
  await db.bookingRequest.create({data:{tenantId,accountId:client.account.id,workplaceKey:'studio',date:first.record.date,from:'10:00',to:'11:00',procedures:[{id:'haircut'}],status:'IMPORTED',importedRecordId:first.id}});
  await db.accountJournalHiddenRecord.create({data:{tenantId,accountId:client.account.id,recordId:first.id}});
  await db.dataTransferFact.createMany({data:[{id:randomUUID(),tenantId,domain:'records',sourceKey:randomUUID(),targetId:first.id,source:'fixture',input:{}},
    {id:randomUUID(),tenantId,domain:'payments',sourceKey:randomUUID(),targetId:paid.operationId,source:'fixture',input:{}}]});
  await db.$executeRaw`INSERT INTO "AccountPersonalRecordReminder" ("id","accountId","tenantId","recordId","enabled","offsetsMinutes","disabledOffsetsMinutes")
    VALUES (${randomUUID()},${client.account.id},${tenantId},${first.id},TRUE,'[60]'::jsonb,'[]'::jsonb)`;
  const delayedId=randomUUID();
  await db.$executeRaw`INSERT INTO "NotificationDelayedEventOutbox" ("id","tenantId","dedupeKey","audience","eventType","entityType","entityId","personKey","accountId","payload","scheduledFor","status","nextAttemptAt")
    VALUES (${delayedId},${tenantId},${randomUUID()},'CLIENT','booking.reminder','record',${first.id},${client.person.key},${client.account.id},'{}'::jsonb,CURRENT_TIMESTAMP+INTERVAL '1 day','PENDING',CURRENT_TIMESTAMP+INTERVAL '1 day')`;
  const notificationId=randomUUID(),deliveryId=randomUUID();
  await db.$executeRaw`INSERT INTO "Notification" ("id","tenantId","personPhone","accountId","type","purpose","title","entityType","entityId")
    VALUES (${notificationId},${tenantId},${client.person.phone.replace(/\D/g,'')},${client.account.id},'booking.reminder','SERVICE','Old scheduled notice','record',${first.id})`;
  await db.$executeRaw`INSERT INTO "NotificationDelivery" ("id","tenantId","notificationId","channel","recipientKey","status")
    VALUES (${deliveryId},${tenantId},${notificationId},'EMAIL',${client.account.email},'created')`;
  const beforeFailure={money:await beforeMoney(),ops:await facts(first),note:await db.note.findUnique({where:{id:noteId}}),global:await db.note.findUnique({where:{id:globalNote}})};
  const release=records.releaseRecordSalesInTx.bind(records);
  records.releaseRecordSalesInTx=async(...args)=>{await release(...args);throw Error('Isolated failure after money/stock restore');};
  try{await request('DELETE','/business-state/records/'+first.id,undefined,ownerToken,500);}
  finally{records.releaseRecordSalesInTx=release;}
  assert.deepEqual(await beforeMoney(),beforeFailure.money);assert.deepEqual(await facts(first),beforeFailure.ops);
  assert.deepEqual(await db.note.findUnique({where:{id:noteId}}),beforeFailure.note);
  assert.equal((await db.$queryRaw`SELECT status FROM "NotificationDelayedEventOutbox" WHERE id=${delayedId}`)[0].status,'PENDING');
  assert.equal((await db.$queryRaw`SELECT status FROM "NotificationDelivery" WHERE id=${deliveryId}`)[0].status,'created');
  const firstAck=await deleteRecord(first,initial);assert.equal(firstAck.preservedNotes,1);assert.ok(firstAck.affectedDepositIds.includes(funded.depositId));
  const note=await db.note.findUnique({where:{id:noteId}});assert.equal(note.text,'Preserve attached note');assert.equal(note.targetId,first.id);assert.equal(note.context.untouched,'fact');assert.equal(note.context.targetSnapshot.id,first.id);assert.equal(note.context.targetSnapshot.status,'active');
  assert.deepEqual(await db.note.findUnique({where:{id:globalNote}}),beforeFailure.global);
  assert.equal(await db.bookingRequest.count({where:{tenantId,importedRecordId:first.id}}),0);
  assert.equal(await db.accountJournalHiddenRecord.count({where:{tenantId,recordId:first.id}}),0);
  assert.equal(await db.dataTransferFact.count({where:{tenantId,targetId:{in:[first.id,paid.operationId]}}}),0);
  assert.equal((await db.$queryRaw`SELECT COUNT(*)::int count FROM "AccountPersonalRecordReminder" WHERE "tenantId"=${tenantId} AND "recordId"=${first.id}`)[0].count,0);
  assert.deepEqual((await db.$queryRaw`SELECT status,"lastError" FROM "NotificationDelayedEventOutbox" WHERE id=${delayedId}`)[0],{status:'SKIPPED',lastError:'SOURCE_DELETED'});
  assert.deepEqual((await db.$queryRaw`SELECT status,error FROM "NotificationDelivery" WHERE id=${deliveryId}`)[0],{status:'skipped',error:'SOURCE_DELETED'});
  const deletionAudit=await db.$queryRaw`SELECT "data" FROM "BusinessHistoryEvent" WHERE "tenantId"=${tenantId} AND "recordId"=${first.id} AND "entityType"='record' AND "entityId"=${first.id} AND "eventType"='delete'`;
  assert.equal(deletionAudit.length,1);assert.equal(deletionAudit[0].data.deleted.id,first.id);assert.equal(deletionAudit[0].data.actor.platformAccountId,platform.id);
  await unaffected();
  console.log('PASS: exact screenshot 19.12.26 19:15 haircut 7000 less 20%=5600, nominal 75000 funded 35000 balance 29400 → failed delete atomic → exact delete restores 35000/repeat, user/prof/deposit/ledger/note/debt/import/future reminder cleanup, unrelated person unchanged');
  const variants=[
    ['unpaid',()=>null],
    ['cash-full',row=>pay(row,{allocations:[{walletId:'cash',walletName:'Касса',amount:row.settlement.planTotal}]})],
    ['split-wallets',row=>pay(row,{allocations:[{walletId:'cash',walletName:'Касса',amount:2000},{walletId:'card',walletName:'Карта',amount:row.settlement.planTotal-2000}]})],
    ['partial-unpaid-debt',row=>pay(row,{serviceAmount:2000,allocations:[{walletId:'cash',walletName:'Касса',amount:2000}],finalizeDebt:true})],
    ['cash+deposit',row=>pay(row,{allocations:[{walletId:'cash',walletName:'Касса',amount:2000}],depositAllocations:[{depositId:funded.depositId,amount:row.settlement.planTotal-2000}]})],
    ['personal-account-full',row=>pay(row,{personalAccountAmount:row.settlement.planTotal})],
    ['cash+personal-account',row=>pay(row,{allocations:[{walletId:'cash',walletName:'Касса',amount:2000}],personalAccountAmount:row.settlement.planTotal-2000})],
    ['deposit+personal-account+cash',row=>pay(row,{allocations:[{walletId:'cash',walletName:'Касса',amount:2000}],personalAccountAmount:1000,depositAllocations:[{depositId:funded.depositId,amount:row.settlement.planTotal-3000}]})],
    ['partial-refunded-deposit',async row=>{const op=await pay(row,{depositAllocations:[{depositId:funded.depositId,amount:row.settlement.planTotal}]});await refund(op,1400);} ],
    ['full-refunded-deposit',async row=>{const op=await pay(row,{depositAllocations:[{depositId:funded.depositId,amount:row.settlement.planTotal}]});await refund(op,row.settlement.planTotal);} ],
  ];
  for(const [label,action] of variants){
   const initial=await beforeMoney(),row=await create();
   await action(row);
   await moveCancel(row);await deleteRecord(row,initial);await unaffected();
   console.log('PASS: actual full record chain '+label+' → move/cancel → delete/repeat; financial and User/Prof facts reconcile');
  }
  // Existing finance cancellation restores the exact personal-account movements
  // as cancellation facts (retained), and explicit deletion then removes them.
  const paBefore=await beforeMoney(),paRow=await create();
  const paOp=await pay(paRow,{personalAccountAmount:3000,serviceAmount:3000,finalizeDebt:true});
  await refund(paOp,500);assert.equal((await pa()).balance,paBefore.account.balance-2500);
  const debtBefore=(await pa()).debts.find(row=>row.sourceId===paRow.id);assert.ok(debtBefore);assert.equal(debtBefore.outstandingAmount,paRow.settlement.planTotal-2500);
  await cancelMoney(paOp);assert.equal((await pa()).balance,paBefore.account.balance);
  assert.equal((await pa()).debts.find(row=>row.sourceId===paRow.id).outstandingAmount,paRow.settlement.planTotal);
  const cancelledFacts=await facts(paRow);assert.ok(cancelledFacts.filter(row=>['payment','refund'].includes(row.kind)).every(row=>row.status==='cancelled'));
  const cancelHistory=(await pa()).movements;assert.ok(cancelHistory.some(row=>row.kind==='payment-cancelled'));assert.ok(cancelHistory.some(row=>row.kind==='refund-cancelled'));
  await cancelMoney(paOp);assert.deepEqual(await facts(paRow),cancelledFacts);assert.deepEqual((await pa()).movements,cancelHistory);
  await deleteRecord(paRow,paBefore);
  await request('POST',paPath(client.person)+'/pay',{source:{type:'record',id:paRow.id},amount:100,occurredAt:now(),person:client.person,settlement:paRow.settlement},ownerToken,400);
  assert.equal(await db.financeSettlement.count({where:{tenantId,sourceType:'record',sourceId:paRow.id}}),0);
  console.log('PASS: actual partial PA payment/refund/cancel twice → debt recalculated → hard delete, no orphan new PA payment');
  // Debt settlement is a real wallet payment of the same record.
  const debtInitial=await beforeMoney(),debtRow=await create();
  await pay(debtRow,{serviceAmount:1000,allocations:[{walletId:'cash',walletName:'Касса',amount:1000}],finalizeDebt:true});
  const debt=(await pa()).debts.find(row=>row.sourceId===debtRow.id);assert.ok(debt);
  await request('POST','/loyalty/personal-accounts/debts/'+debt.id+'/settle',{amount:1000,walletId:'card',walletName:'Карта',occurredAt:now()});
  assert.equal((await pa()).debts.find(row=>row.id===debt.id).outstandingAmount,debt.outstandingAmount-1000);
  await deleteRecord(debtRow,debtInitial);
  console.log('PASS: actual partial payment → personal debt → separate wallet debt settlement → record delete/repeat');
  // Existing split wallet editor removes one allocation without removing visit.
  // Existing debt must be recalculated from actual persisted service payment.
  const cashOwner=await seed('cash-correction-owner'),cashRow=await create(cashOwner.person);
  const ownPA=()=>request('GET',paPath(cashOwner.person));
  const split=await pay(cashRow,{serviceAmount:4000,allocations:[{walletId:'cash',walletName:'Касса',amount:2000},{walletId:'card',walletName:'Карта',amount:2000}],finalizeDebt:true});
  assert.equal((await ownPA()).debts.find(row=>row.sourceId===cashRow.id).outstandingAmount,cashRow.settlement.planTotal-4000);
  await request('PUT','/finance/operations/'+split.operationId,{allocations:[{walletId:'cash',walletName:'Касса',amount:2000}],serviceAmount:2000,occurredAt:now()});
  const corrected=(await facts(cashRow)).find(op=>op.operationId===split.operationId);
  assert.equal(corrected.data.serviceAmount,2000);assert.equal(corrected.ledgerEntries.length,1);assert.equal(corrected.ledgerEntries[0].walletId,'cash');
  assert.equal((await ownPA()).debts.find(row=>row.sourceId===cashRow.id).outstandingAmount,cashRow.settlement.planTotal-2000);
  assert.ok((await accountRecords(cashOwner)).some(row=>row.id===cashRow.id));
  await cancelMoney(split);assert.equal((await ownPA()).debts.find(row=>row.sourceId===cashRow.id).outstandingAmount,cashRow.settlement.planTotal);
  await deleteRecord(cashRow,null,{person:cashOwner});
  // Ordinary DDS hard-delete keeps the visit and unrelated payments but
  // removes the selected original/refund ledger and reprojects that debt.
  const ddsRow=await create(cashOwner.person);
  const ddsFirst=await pay(ddsRow,{serviceAmount:3000,allocations:[{walletId:'cash',walletName:'Касса',amount:3000}],finalizeDebt:true});
  await refund(ddsFirst,500);
  const ddsOther=await pay(ddsRow,{serviceAmount:1000,allocations:[{walletId:'card',walletName:'Карта',amount:1000}]});
  const ddsBefore=await facts(ddsRow),otherFact=ddsBefore.find(op=>op.operationId===ddsOther.operationId);
  assert.equal((await ownPA()).debts.find(row=>row.sourceId===ddsRow.id).outstandingAmount,ddsRow.settlement.planTotal-3500);
  await request('DELETE','/finance/operations/'+ddsFirst.operationId+'/hard');
  assert.deepEqual(await facts(ddsRow),[otherFact]);
  assert.equal((await ownPA()).debts.find(row=>row.sourceId===ddsRow.id).outstandingAmount,ddsRow.settlement.planTotal-1000);
  assert.ok((await accountRecords(cashOwner)).some(row=>row.id===ddsRow.id));
  await request('DELETE','/finance/operations/'+ddsFirst.operationId+'/hard');assert.deepEqual(await facts(ddsRow),[otherFact]);
  await cancelMoney(ddsOther);
  const cancelled=await facts(ddsRow),reversal=cancelled.find(op=>op.kind==='cancel');assert.ok(reversal);
  await request('DELETE','/finance/operations/'+reversal.operationId+'/hard',undefined,ownerToken,400);
  assert.deepEqual(await facts(ddsRow),cancelled);
  await request('DELETE','/finance/operations/'+ddsOther.operationId+'/hard');assert.deepEqual(await facts(ddsRow),[]);
  assert.equal((await ownPA()).debts.find(row=>row.sourceId===ddsRow.id).outstandingAmount,ddsRow.settlement.planTotal);
  await deleteRecord(ddsRow,null,{person:cashOwner});
  console.log('PASS: existing ordinary cash DDS hard-delete removes exact original/refund/reversal chain, not other payment or active visit; debt and repeat correct');
  // Direct use of the cash correction endpoint cannot erase a genuine PA
  // movement that the existing UI explicitly excludes from cash correction.
  await request('POST',paPath(cashOwner.person)+'/fund',{amount:5000,walletId:'cash',walletName:'Касса',occurredAt:now()});
  const ownBefore=await ownPA(),mixedRow=await create(cashOwner.person),mixed=await pay(mixedRow,{serviceAmount:2000,personalAccountAmount:1000,allocations:[{walletId:'cash',walletName:'Касса',amount:1000}]});
  const paidFacts=await facts(mixedRow),paidPA=await ownPA();
  await request('PUT','/finance/operations/'+mixed.operationId,{allocations:[{walletId:'cash',walletName:'Касса',amount:2000}],serviceAmount:2000,occurredAt:now()},ownerToken,400);
  assert.deepEqual(await facts(mixedRow),paidFacts);assert.deepEqual(await ownPA(),paidPA);
  await request('DELETE','/finance/operations/'+mixed.operationId+'/hard',undefined,ownerToken,400);
  assert.deepEqual(await facts(mixedRow),paidFacts);assert.deepEqual(await ownPA(),paidPA);
  await cancelMoney(mixed);assert.equal((await ownPA()).balance,ownBefore.balance);
  await deleteRecord(mixedRow,null,{person:cashOwner});
  const afterMixedDelete=await ownPA();
  assert.ok(afterMixedDelete.updatedAt>=ownBefore.updatedAt);
  assert.deepEqual({...afterMixedDelete,updatedAt:ownBefore.updatedAt},ownBefore);
  console.log('PASS: existing wallet split correction→exact debt/ledger/visit; direct unsupported PA rewrite rejected, actual cancel restores funds, then exact deletion');
  // Historical payment by account followed by later independent top-up: removing
  // the paid visit adjusts its later running balance, not the top-up amount.
  const paStart=await pa(),historyRow=await create();
  await pay(historyRow,{personalAccountAmount:2000,serviceAmount:2000});
  await request('POST',paPath(client.person)+'/fund',{amount:300,walletId:'cash',walletName:'Касса',occurredAt:now()});
  const top=(await pa()).movements.find(row=>row.kind==='funding'&&row.amount===300);assert.ok(top);
  await deleteRecord(historyRow,null);
  const retainedTop=(await pa()).movements.find(row=>row.id===top.id);
  assert.equal(retainedTop.amount,300);assert.equal(retainedTop.balanceAfter,paStart.balance+300);assert.equal((await pa()).balance,paStart.balance+300);
  console.log('PASS: exact PA historical running balance after deleting older paid visit, independent later top-up retained');
  // Record product stock and actual service recipe must be returned atomically.
  const product='record-sale-item',shampoo='record-consumption-item';
  await db.inventoryItem.create({data:{tenantId,itemId:product,name:'Товар',position:1,unit:'шт.',canSell:true,saleUnit:'шт.',salePrice:1000,saleQuantity:1}});
  await db.inventoryItem.create({data:{tenantId,itemId:shampoo,name:'Шампунь',position:2,unit:'г',canSell:false}});
  await db.$transaction(tx=>inventory.createMovementInTx(tx,tenantId,{kind:'RECEIPT',occurredAt:new Date(Date.now()-86400000).toISOString(),
    lines:[{itemId:product,quantity:3,unitCost:500},{itemId:shampoo,quantity:100,unitCost:10}]}),{timeout:30000});
  const stock=async item=>(await db.inventoryMovementLine.findMany({where:{tenantId,item:{itemId:item}},select:{direction:true,quantity:true}}))
    .reduce((sum,line)=>sum+(line.direction==='OUT'?-1:1)*Number(line.quantity),0);
  // Money deletion does not erase real consumption on a retained visit.
  // Removing the actual visit afterwards restores the physical stock exactly.
  const ddsStock=await create(cashOwner.person,{products:[{id:product,inventoryItemId:product,name:'Товар',quantity:1,unit:'шт.',price:1000,cost:1000}]});
  await request('PUT','/business-state/records/'+ddsStock.id+'/consumables',{templates:[{procedureId:'haircut',groups:[{name:'Расход',items:[{itemId:shampoo,quantity:10,unit:'г'}]}]}],note:'Retained record recipe'});
  const ddsStockPay=await pay(ddsStock,{allocations:[{walletId:'cash',walletName:'Касса',amount:ddsStock.settlement.planTotal}]});
  assert.equal(await stock(product),2);assert.equal(await stock(shampoo),90);
  await request('DELETE','/finance/operations/'+ddsStockPay.operationId+'/hard');
  assert.deepEqual(await facts(ddsStock),[]);assert.ok((await accountRecords(cashOwner)).some(row=>row.id===ddsStock.id));
  assert.equal(await stock(product),2);assert.equal(await stock(shampoo),90);
  await deleteRecord(ddsStock,null,{person:cashOwner});assert.equal(await stock(product),3);assert.equal(await stock(shampoo),100);
  const stockBefore=await beforeMoney(),stockRow=await create(client.person,{products:[{id:product,inventoryItemId:product,name:'Товар',quantity:1,unit:'шт.',price:1000,cost:1000}]});
  assert.equal(await stock(product),2);
  await request('PUT','/business-state/records/'+stockRow.id+'/consumables',{templates:[{procedureId:'haircut',groups:[{name:'Расход',items:[{itemId:shampoo,quantity:10,unit:'г'}]}]}],note:'Exact fixture recipe'});
  await pay(stockRow,{allocations:[{walletId:'cash',walletName:'Касса',amount:stockRow.settlement.planTotal}]});
  assert.equal(await stock(shampoo),90);
  await deleteRecord(stockRow,stockBefore);
  assert.equal(await stock(product),3);assert.equal(await stock(shampoo),100);
  await unaffected();
  const recipeBefore=await beforeMoney(),recipeRow=await create();
  await request('PUT','/business-state/records/'+recipeRow.id+'/consumables',{templates:[{procedureId:'haircut',groups:[{name:'Расход',items:[{itemId:shampoo,quantity:10,unit:'г'}]}]}],note:'Deposit paid recipe'});
  await pay(recipeRow,{depositAllocations:[{depositId:funded.depositId,amount:recipeRow.settlement.planTotal}]});
  assert.equal(await stock(shampoo),90);await deleteRecord(recipeRow,recipeBefore);assert.equal(await stock(shampoo),100);
  console.log('PASS: actual linked product sale and service recipe paid by cash, then separate recipe paid from deposit → exact stock return + money deletion');
  // A transferred receipt is independent program funding, not a lingering
  // payment of the deleted visit. Use the existing capability fixture for
  // this storage path (actual authorization is covered separately).
  const creditOwner=await seed('credit-owner'),creditProgram='credit-program';
  await db.loyaltyDepositProgram.create({data:{tenantId,programId:creditProgram,data:{id:creditProgram,name:'Credit program',status:'active',showToAll:true,amountMode:'fixed',amount:75000,benefitType:'none'}}});
  const oldCapability=access.resolveCapability.bind(access);
  access.resolveCapability=async(t,key)=>['loyalty.deposit.access','loyalty.personal_account.access'].includes(key)?{enabled:true}:oldCapability(t,key);
  const creditRow=await create(creditOwner.person);
  const firstCredit=await pay(creditRow,{paymentTiming:'prepayment',serviceAmount:2000,occurredAt:'2026-12-09T18:40:00Z',allocations:[{walletId:'cash',walletName:'Касса',amount:2000}]});
  const creditAck=await request('POST','/finance/payment-credits/'+firstCredit.operationId,{requestId:randomUUID(),destination:'program:deposit:'+creditProgram});assert.equal(creditAck.amount,2000);
  const secondCredit=await pay(creditRow,{paymentTiming:'prepayment',serviceAmount:1000,allocations:[{walletId:'card',walletName:'Карта',amount:1000}]});
  const secondAck=await request('POST','/finance/payment-credits/'+secondCredit.operationId,{requestId:randomUUID(),destination:'personal-account'});assert.equal(secondAck.amount,1000);
  access.resolveCapability=oldCapability;
  const creditOps=await db.financeOperation.findMany({where:{tenantId,operationId:{in:[firstCredit.operationId,secondCredit.operationId]}},include:{ledgerEntries:true},orderBy:{operationId:'asc'}});
  const creditDeposit=creditOps.find(op=>op.kind==='deposit-funding');assert.ok(creditDeposit);
  const creditDepositPath='/loyalty/deposits/'+creditDeposit.sourceId;
  const normalFund=await request('POST',creditDepositPath+'/fund',{amount:33000,walletId:'card',walletName:'Карта',occurredAt:'2026-12-19T12:00:00Z'});
  assert.equal(normalFund.fundedAmount,35000);assert.equal(normalFund.balance,35000);
  assert.equal(Number(normalFund.terms.amount)-normalFund.fundedAmount,40000);
  const normalId=normalFund.history.find(h=>h.kind==='deposit-funding'&&h.amount===33000).operationId;
  const normalFact=await db.financeOperation.findUnique({where:{tenantId_operationId:{tenantId,operationId:normalId}},include:{ledgerEntries:true}});
  const creditDeleted=await deleteRecord(creditRow,null,{person:creditOwner});
  assert.ok(creditDeleted.affectedDepositIds.includes(creditDeposit.sourceId));
  const detached=await db.financeOperation.findMany({where:{tenantId,operationId:{in:[firstCredit.operationId,secondCredit.operationId]}},include:{ledgerEntries:true},orderBy:{operationId:'asc'}});
  assert.deepEqual(detached.map(op=>[op.operationId,op.kind,op.sourceType,op.sourceId,op.data,op.ledgerEntries]),creditOps.map(op=>[op.operationId,op.kind,op.sourceType,op.sourceId,op.data,op.ledgerEntries]));
  assert.ok(detached.every(op=>op.linkedRecordId===''));
  assert.equal((await getDeposit(creditOwner.person,creditDeposit.sourceId)).balance,35000);
  assert.equal((await request('GET',paPath(creditOwner.person))).balance,1000);
  // Reproduce the reported action from the deposit history, after the source visit was deleted.
  const creditFundingPath=creditDepositPath+'/funding/'+firstCredit.operationId;
  await request('DELETE','/loyalty/deposits/'+untouchedDeposit.depositId+'/funding/'+firstCredit.operationId,undefined,ownerToken,404);
  const removedCredit=await request('DELETE',creditFundingPath);
  assert.equal(removedCredit.depositId,creditDeposit.sourceId);assert.equal(removedCredit.fundedAmount,33000);
  assert.equal(removedCredit.balance,33000);assert.equal(Number(removedCredit.terms.amount)-removedCredit.fundedAmount,42000);
  assert.ok(!removedCredit.history.some(h=>h.operationId===firstCredit.operationId));
  assert.equal(await db.financeOperation.count({where:{tenantId,operationId:firstCredit.operationId}}),0);
  assert.equal(await db.financeLedgerEntry.count({where:{tenantId,financeOperationId:creditDeposit.id}}),0);
  assert.deepEqual(await db.financeOperation.findUnique({where:{tenantId_operationId:{tenantId,operationId:normalId}},include:{ledgerEntries:true}}),normalFact);
  assert.equal((await userDeposit(creditOwner,creditDeposit.sourceId)).balance,33000);
  assert.equal((await request('GET',paPath(creditOwner.person))).balance,1000);
  assert.equal(await db.record.count({where:{tenantId,recordId:creditRow.id}}),0);
  assert.deepEqual(await request('DELETE',creditFundingPath),removedCredit);
  await unaffected();
  console.log('PASS actual deposit history: transferred 2000 + direct 33000 → delete transferred receipt after source visit removal → 33000 balance, 42000 due, one remaining exact ledger and User history, idempotent retry');
  await request('DELETE',creditDepositPath);
  assert.equal(await db.loyaltyDepositInstance.count({where:{tenantId,depositId:creditDeposit.sourceId}}),0);
  await request('POST',paPath(creditOwner.person)+'/withdraw',{amount:1000,walletId:'card',walletName:'Карта',occurredAt:now()});
  assert.equal((await request('GET',paPath(creditOwner.person))).balance,0);
  console.log('PASS: actual prepayment receipt reassigned to deposit and PA → visit delete keeps original incoming ledger and detaches live link → independent explicit card delete/PA withdrawal');
  // The same explicit correction/delete actions must work while the original visit still exists.
  const liveCreditOwner=await seed('live-credit-owner'),liveCreditRow=await create(liveCreditOwner.person);
  access.resolveCapability=async(t,key)=>['loyalty.deposit.access','loyalty.personal_account.access'].includes(key)?{enabled:true}:oldCapability(t,key);
  const liveCredit=await pay(liveCreditRow,{paymentTiming:'prepayment',serviceAmount:2000,allocations:[{walletId:'cash',walletName:'Касса',amount:1200},{walletId:'card',walletName:'Карта',amount:800}]});
  await request('POST','/finance/payment-credits/'+liveCredit.operationId,{requestId:randomUUID(),destination:'program:deposit:'+programId});
  const liveOp=await db.financeOperation.findUnique({where:{tenantId_operationId:{tenantId,operationId:liveCredit.operationId}},include:{ledgerEntries:true}});
  const livePath='/loyalty/deposits/'+liveOp.sourceId;
  await request('POST',livePath+'/fund',{amount:33000,walletId:'cash',walletName:'Касса',occurredAt:now()});
  const priorLiveRecord=await db.record.findUnique({where:{tenantId_recordId:{tenantId,recordId:liveCreditRow.id}}}),priorLiveFacts=await facts(liveCreditRow);
  const creditCorrection=await request('PUT',livePath+'/funding/'+liveCredit.operationId,{amount:2500,walletId:'card',walletName:'Карта',occurredAt:now()});
  assert.equal(creditCorrection.balance,35500);assert.equal(creditCorrection.fundedAmount,35500);
  const correctedOp=await db.financeOperation.findUnique({where:{tenantId_operationId:{tenantId,operationId:liveCredit.operationId}},include:{ledgerEntries:true}});
  assert.deepEqual(correctedOp.data.allocations,[{walletId:'card',walletName:'Карта',amount:2500}]);
  assert.equal(correctedOp.data.receiptCredit.recordId,liveCreditRow.id);assert.equal(correctedOp.ledgerEntries.length,1);assert.equal(Number(correctedOp.ledgerEntries[0].amount),2500);
  assert.equal((await request('DELETE',livePath+'/funding/'+liveCredit.operationId)).balance,33000);
  assert.deepEqual(await db.record.findUnique({where:{tenantId_recordId:{tenantId,recordId:liveCreditRow.id}}}),priorLiveRecord);
  assert.deepEqual(await facts(liveCreditRow),priorLiveFacts);
  // Whole card deletion is its own explicit command, not the source visit's deletion.
  const cardCreditOwner=await seed('card-credit-owner'),cardCreditRow=await create(cardCreditOwner.person);
  const cardCredit=await pay(cardCreditRow,{paymentTiming:'prepayment',serviceAmount:2000,allocations:[{walletId:'cash',walletName:'Касса',amount:2000}]});
  await request('POST','/finance/payment-credits/'+cardCredit.operationId,{requestId:randomUUID(),destination:'program:deposit:'+creditProgram});
  access.resolveCapability=oldCapability;
  const cardCreditOp=await db.financeOperation.findUnique({where:{tenantId_operationId:{tenantId,operationId:cardCredit.operationId}}});
  const cardRecordBefore=await db.record.findUnique({where:{tenantId_recordId:{tenantId,recordId:cardCreditRow.id}}});
  await request('DELETE','/loyalty/deposits/'+cardCreditOp.sourceId);
  assert.equal(await db.financeOperation.count({where:{tenantId,operationId:cardCredit.operationId}}),0);
  assert.equal(await db.financeLedgerEntry.count({where:{tenantId,financeOperationId:cardCreditOp.id}}),0);
  assert.deepEqual(await db.record.findUnique({where:{tenantId_recordId:{tenantId,recordId:cardCreditRow.id}}}),cardRecordBefore);
  assert.ok((await accountRecords(cardCreditOwner)).some(row=>row.id===cardCreditRow.id));
  await unaffected();
  console.log('PASS transferred split-wallet funding correction/deletion and whole deposit card deletion with source visit intact, no second payment or foreign changes');
  // Closed because it was completely spent is reversible; expired historical
  // allocation never invents a physical current balance.
  const closedOwner=await seed('closed-by-spend'),expiredOwner=await seed('expired-owner'),terminatedOwner=await seed('terminated-owner');
  for(const [id,amount,termEndDate] of [['closed-program',7000,'2099-12-31'],['expired-program',5000,'2026-12-20'],['terminated-program',10000,'2099-12-31']])
    await db.loyaltyDepositProgram.create({data:{tenantId,programId:id,data:{id,name:id,amount,amountMode:'fixed',benefitType:'none',status:'active',termMode:'dated',termStartDate:'2000-01-01',termEndDate,showToAll:true}}});
  const fundProgram=(person,programId,amount,occurredAt)=>request('POST','/loyalty/deposits/fund',{programId,person,amount,walletId:'cash',walletName:'Касса',occurredAt});
  const closedDeposit=await fundProgram(closedOwner.person,'closed-program',7000,now());
  const closedRow=await create(closedOwner.person);await pay(closedRow,{depositAllocations:[{depositId:closedDeposit.depositId,amount:7000}]});
  assert.equal((await getDeposit(closedOwner.person,closedDeposit.depositId)).status,'closed');
  await deleteRecord(closedRow,null,{person:closedOwner});
  assert.equal((await getDeposit(closedOwner.person,closedDeposit.depositId)).status,'active');
  assert.equal((await getDeposit(closedOwner.person,closedDeposit.depositId)).balance,7000);
  const expiredDeposit=await fundProgram(expiredOwner.person,'expired-program',5000,'2026-12-09T12:00:00Z');
  assert.equal(expiredDeposit.status,'expired');
  const expiredRow=await create(expiredOwner.person,{date:screenshotDay,from:'17:00'});
  const expiredPhysical=await db.loyaltyDepositInstance.findUnique({where:{tenantId_depositId:{tenantId,depositId:expiredDeposit.depositId}}});
  await pay(expiredRow,{occurredAt:'2026-12-19T17:00:00Z',serviceAmount:2000,depositAllocations:[{depositId:expiredDeposit.depositId,amount:2000}]});
  assert.equal((await getDeposit(expiredOwner.person,expiredDeposit.depositId)).balance,3000);
  await deleteRecord(expiredRow,null,{person:expiredOwner});
  const expiredAfter=await getDeposit(expiredOwner.person,expiredDeposit.depositId);
  assert.equal(expiredAfter.status,'expired');assert.equal(expiredAfter.balance,5000);
  assert.equal(Number((await db.loyaltyDepositInstance.findUnique({where:{tenantId_depositId:{tenantId,depositId:expiredDeposit.depositId}}})).balance),Number(expiredPhysical.balance));
  const terminatedDeposit=await fundProgram(terminatedOwner.person,'terminated-program',10000,now());
  const terminatedRow=await create(terminatedOwner.person);
  await pay(terminatedRow,{serviceAmount:2000,depositAllocations:[{depositId:terminatedDeposit.depositId,amount:2000}]});
  await request('POST','/loyalty/deposits/'+terminatedDeposit.depositId+'/withdraw',{amount:8000,walletId:'cash',walletName:'Касса',occurredAt:now()});
  const terminatedBefore=await getDeposit(terminatedOwner.person,terminatedDeposit.depositId),terminatedOps=await facts(terminatedRow);
  assert.equal(terminatedBefore.status,'closed');assert.equal(terminatedBefore.balance,0);
  await request('DELETE','/business-state/records/'+terminatedRow.id,undefined,ownerToken,400);
  assert.deepEqual(await facts(terminatedRow),terminatedOps);assert.deepEqual(await getDeposit(terminatedOwner.person,terminatedDeposit.depositId),terminatedBefore);
  assert.equal(await db.record.count({where:{tenantId,recordId:terminatedRow.id}}),1);
  console.log('PASS: spent-closed deposit reopened only by exact deleted spend, expired historical replay reconciles, actual terminated withdrawal refuses unsafe deletion atomically');
  // Removing the card itself removes only funded program/payment components,
  // not a different person's deposit or the active record itself.
  const cardRow=await create(cardOwner.person);
  await pay(cardRow,{depositAllocations:[{depositId:cardDeposit.depositId,amount:cardRow.settlement.planTotal}]});
  const cardAck=await request('DELETE','/loyalty/deposits/'+cardDeposit.depositId);assert.equal(cardAck.depositId,cardDeposit.depositId);
  assert.equal(await db.loyaltyDepositInstance.count({where:{tenantId,depositId:cardDeposit.depositId}}),0);
  assert.equal(await db.financeOperation.count({where:{tenantId,sourceType:'record',sourceId:cardRow.id,kind:'payment'}}),0);
  assert.ok((await accountRecords(cardOwner)).some(row=>row.id===cardRow.id));
  await deleteRecord(cardRow,null,{person:cardOwner});
  // Confirmed client chain deletes its record, deposit, payments and relations,
  // unlike the ordinary record-only action that keeps independent funding.
  const wholeRow=await create(whole.person);
  await pay(wholeRow,{depositAllocations:[{depositId:wholeDeposit.depositId,amount:wholeRow.settlement.planTotal}]});
  const wholeAck=await request('DELETE','/business-state/people/'+whole.person.key+'/chain');
  assert.equal(wholeAck.deleted,1);assert.equal(await db.loyaltyDepositInstance.count({where:{tenantId,depositId:wholeDeposit.depositId}}),0);
  assert.equal(await db.record.count({where:{tenantId,recordId:wholeRow.id}}),0);
  assert.equal(await db.financeOperation.count({where:{tenantId,OR:[{sourceId:wholeRow.id},{sourceId:wholeDeposit.depositId}]}}),0);
  assert.deepEqual(await accountRecords(whole),[]);
  await unaffected();
  console.log('PASS: actual paid deposit card delete and full client chain delete; unrelated client, deposit and receipt retained');

  // Historical procedure identity, corrected catalog price, same actual visit,
  // receipt date, amount and stock document. No duplicate cash/refund/consumption.
  const operational=await db.businessOperationalState.findUnique({where:{tenantId}});
  const color={id:'color-correction',name:'Окраска',duration:120,cost:{mode:'amount',amount:9000},workplaces:[{workplaceId:'studio'}]};
  const roots={id:'roots-correction',name:'Окраска корней',duration:60,cost:{mode:'amount',amount:7000},workplaces:[{workplaceId:'studio'}]};
  const premium={id:'premium-correction',name:'Окраска длинных волос',duration:180,cost:{mode:'amount',amount:11000},workplaces:[{workplaceId:'studio'}]};
  await db.businessOperationalState.update({where:{tenantId},data:{data:{...operational.data,procedures:[...operational.data.procedures,color,roots,premium]}}});
  const dye='procedure-correction-dye';
  await db.inventoryItem.create({data:{tenantId,itemId:dye,name:'Краситель',position:3,unit:'г',canSell:false}});
  await db.$transaction(tx=>inventory.createMovementInTx(tx,tenantId,{kind:'RECEIPT',occurredAt:'2026-10-01T10:00:00Z',
    lines:[{itemId:dye,quantity:100,unitCost:10}]}),{timeout:30000});
  const serviceRows=async id=>await db.inventoryMovement.findMany({where:{tenantId,sourceType:'record-consumption',sourceId:id},include:{lines:true},orderBy:{movementId:'asc'}});
  const physicalFacts=rows=>rows.map(({procedureKey,updatedAt,...row})=>row);
  const financialFacts=rows=>rows.map(({data,updatedAt,...row})=>({...row,amounts:{total:data.total,serviceAmount:data.serviceAmount,tips:data.tips,allocations:data.allocations,depositAllocations:data.depositAllocations,personalAccountAmount:data.personalAccountAmount}}));
  const addCompleted=async id=>{
    for(const type of ['arrived','completed']){
      const eventId=randomUUID();await request('PUT','/business-state/record-events/'+eventId,{event:{id:eventId,recordId:id,type,at:'2026-11-14T14:00:00Z'}});
    }
  };
  const makePast=async (person)=>create(person,{procedureIds:[color.id],date:'2026-11-14',from:'12:00'});
  const correction=async(row,to,requestId=randomUUID())=>request('PUT','/business-state/records/'+row.id+'/procedure-correction',
    {fromProcedureId:color.id,toProcedureId:to,requestId});
  for(const [target,expected] of [[roots,7000],[premium,11000]]){
    const row=await makePast(client.person);
    await request('PUT','/business-state/records/'+row.id+'/consumables',{templates:[{procedureId:color.id,groups:[{name:'Корни',items:[{itemId:dye,quantity:10,unit:'г'}]}]}],note:'Исторический рецепт'});
    const operation=await pay(row,{allocations:[{walletId:'cash',walletName:'Касса',amount:9000}]});
    await addCompleted(row.id);
    const beforeMoneyRows=await facts(row),beforeStockRows=await serviceRows(row.id),beforeQuantity=await stock(dye);
    assert.ok(beforeStockRows.length>0);
    const eventCount=await db.recordEvent.count({where:{tenantId,recordId:row.id}});
    const command=randomUUID(),receipt=await correction(row,target.id,command);
    assert.equal(receipt.record.date,row.record.date);assert.equal(receipt.record.from,row.record.from);assert.equal(receipt.record.to,row.record.to);
    assert.equal(receipt.record.procedures[0].duration,120);assert.equal(receipt.record.procedures[0].id,target.id);
    assert.equal(receipt.record.procedures[0].cost,expected);assert.equal(receipt.settlement.planTotal,expected);
    assert.equal(receipt.record.consumableTemplates[0].procedureId,target.id);assert.equal(receipt.record.consumablesNote,'Исторический рецепт');
    const afterMoneyRows=await facts(row),afterStockRows=await serviceRows(row.id);
    assert.deepEqual(financialFacts(afterMoneyRows),financialFacts(beforeMoneyRows));
    assert.deepEqual(physicalFacts(afterStockRows),physicalFacts(beforeStockRows));assert.equal(await stock(dye),beforeQuantity);
    assert.ok(afterStockRows.every(movement=>movement.procedureKey===target.id));
    const paidOp=afterMoneyRows.find(op=>op.operationId===operation.operationId);
    assert.equal(paidOp.data.settlement.items[0].sourceId,target.id);
    assert.ok(paidOp.data.positionMovements?.some(part=>part.positionId===target.id));
    assert.equal((await finance.recordSettlementPaymentState(tenantId,row.id,receipt.settlement)).paid,9000);
    assert.equal((await finance.recordSettlementPaymentState(tenantId,row.id,receipt.settlement)).due,Math.max(0,expected-9000));
    const debtRows=()=>db.$queryRaw`SELECT "id", "outstandingAmount", "closedAt" FROM "LoyaltyPersonalAccountDebt" WHERE "tenantId"=${tenantId} AND "sourceType"='record' AND "sourceId"=${row.id}`;
    const correctedDebt=await debtRows();
    assert.equal(correctedDebt.length,expected>9000?1:0);
    if(expected>9000)assert.equal(Number(correctedDebt[0].outstandingAmount),2000);
    const matching=(await accountRecords(client)).find(item=>item.id===row.id);
    assert.equal(matching.procedures[0].id,target.id);
    assert.equal(await db.recordEvent.count({where:{tenantId,recordId:row.id}}),eventCount+1);
    await correction(row,target.id,command);
    assert.equal(await db.recordEvent.count({where:{tenantId,recordId:row.id}}),eventCount+1);
    await request('PUT','/business-state/records/'+row.id,{record:row.record},ownerToken,409);
    await request('PUT','/finance/settlements/record/'+row.id,{settlement:row.settlement},ownerToken,409);
    const manual=await finance.calculateSettlement([{sourceType:'procedure',sourceId:target.id,name:target.name,price:6500}]);
    await request('PUT','/finance/settlements/record/'+row.id,{settlement:manual});
    await request('PUT','/business-state/records/'+row.id,{record:{...receipt.record,procedures:receipt.record.procedures.map(item=>({...item,cost:6500}))}});
    assert.equal((await db.financeSettlement.findUnique({where:{tenantId_sourceType_sourceId:{tenantId,sourceType:'record',sourceId:row.id}}})).data.planTotal,6500);
    assert.deepEqual(financialFacts(await facts(row)),financialFacts(beforeMoneyRows));
    const adjustedDebt=await debtRows();if(expected>9000){assert.equal(adjustedDebt.length,1);assert.equal(adjustedDebt[0].id,correctedDebt[0].id);assert.equal(Number(adjustedDebt[0].outstandingAmount),0);assert.ok(adjustedDebt[0].closedAt);}
    if(expected<9000){
      // Only after the explicit existing payment editor confirms: same
      // wallet, date, original amount; owner chooses to classify excess Tips.
      await request('PUT','/finance/operations/'+operation.operationId,{allocations:[{walletId:'cash',walletName:'Касса',amount:9000}],
        serviceAmount:6500,tips:2500,occurredAt:paidOp.occurredAt.toISOString()});
      const explicit=(await facts(row)).find(item=>item.operationId===operation.operationId);
      assert.equal(explicit.data.total,9000);assert.equal(explicit.data.serviceAmount,6500);assert.equal(explicit.data.tips,2500);
      assert.equal(explicit.ledgerEntries.reduce((sum,entry)=>sum+Number(entry.amount),0),9000);
      assert.equal(explicit.occurredAt.toISOString(),paidOp.occurredAt.toISOString());
      assert.equal(await db.financeOperation.count({where:{tenantId,sourceType:'record',sourceId:row.id}}),1);
    }

  }
  const freeRow=await makePast(other.person);
  const freeSettlement=await finance.calculateSettlement([{sourceType:'procedure',sourceId:color.id,name:color.name,price:9000,correctionMode:'percent',correctionPercent:100}]);
  await request('PUT','/finance/settlements/record/'+freeRow.id,{settlement:freeSettlement});
  await addCompleted(freeRow.id);
  const free=await correction(freeRow,roots.id);
  assert.equal(free.record.procedures[0].cost,7000);assert.equal(free.settlement.planTotal,0);
  assert.equal(free.settlement.items[0].correctionPercent,100);assert.equal((await facts(freeRow)).length,0);
  console.log('PASS: historical service 9000→7000 and 9000→11000, ledger/recipe/date intact, retry/stale input safe, manual price after payment, 100% discount without invented payment');

  // Owner's exact new reproduction: past UNPAID multi-service visit,
  // uncheck only one service in the gear selector and save same visit.
  const changeSet=(row,oldIds,newIds,requestId=randomUUID(),expected=null)=>request('PUT','/business-state/records/'+row.id+'/procedure-correction',
    {expectedProcedureIds:oldIds,procedureIds:newIds,requestId},ownerToken,expected);
  const oldUnpaid=await create(other.person,{procedureIds:[premium.id,color.id,roots.id],date:'2026-11-14',from:'12:00'});
  const requestId=randomUUID();
  const removed=await changeSet(oldUnpaid,[premium.id,color.id,roots.id],[color.id,roots.id],requestId);
  assert.equal(removed.record.id,oldUnpaid.id);assert.equal(removed.record.date,oldUnpaid.record.date);
  assert.equal(removed.record.from,oldUnpaid.record.from);assert.equal(removed.record.to,oldUnpaid.record.to);
  assert.deepEqual(removed.record.procedures.map(item=>item.id),[color.id,roots.id]);
  assert.equal(removed.settlement.planTotal,16000);assert.equal((await facts(oldUnpaid)).length,0);
  assert.equal((await changeSet(oldUnpaid,[premium.id,color.id,roots.id],[color.id,roots.id],requestId)).event.id,requestId);
  await changeSet(oldUnpaid,[premium.id,color.id,roots.id],[premium.id],randomUUID(),409);
  await changeSet(oldUnpaid,[color.id,roots.id],[],randomUUID(),400);
  const plus=await changeSet(oldUnpaid,[color.id,roots.id],[color.id,roots.id,premium.id]);
  assert.equal(plus.record.procedures[2].duration,180);assert.equal(plus.settlement.planTotal,27000);
  assert.equal(plus.record.to,oldUnpaid.record.to);assert.equal((await facts(oldUnpaid)).length,0);
  const noPayments=await db.financeOperation.count({where:{tenantId,sourceType:'record',sourceId:oldUnpaid.id}});assert.equal(noPayments,0);
  // Pure removal of a paid recipe: archive its actual template on the same
  // record, keep all old movement IDs and actual cash; no implied reassignment.
  const archivedPaid=await create(client.person,{procedureIds:[color.id,roots.id],date:'2026-11-14',from:'12:00'});
  await request('PUT','/business-state/records/'+archivedPaid.id+'/consumables',{templates:[{procedureId:roots.id,groups:[{name:'Корни',items:[{itemId:dye,quantity:10,unit:'г'}]}]}],note:'Исторический расход'});
  await pay(archivedPaid,{allocations:[{walletId:'cash',walletName:'Касса',amount:16000}]});
  await addCompleted(archivedPaid.id);
  const archivedStock=await serviceRows(archivedPaid.id),archivedMoney=await facts(archivedPaid),archivedQuantity=await stock(dye);
  assert.ok(archivedStock.length>0);
  const archived=await changeSet(archivedPaid,[color.id,roots.id],[color.id]);
  assert.equal(archived.record.to,archivedPaid.record.to);assert.equal(archived.record.procedures.length,1);
  assert.equal(archived.record.historicalProcedures[0].id,roots.id);
  assert.equal(archived.record.consumableTemplates[0].procedureId,roots.id);
  assert.equal(archived.settlement.planTotal,9000);assert.equal((await finance.recordSettlementPaymentState(tenantId,archivedPaid.id,archived.settlement)).paid,16000);
  assert.deepEqual(await serviceRows(archivedPaid.id),archivedStock);assert.deepEqual(await facts(archivedPaid),archivedMoney);
  // Even an older consumer saving no archive in its incoming template must
  // preserve the archive's actual data and physical documents.
  await request('PUT','/business-state/records/'+archivedPaid.id+'/consumables',{templates:[],note:'Исторический расход'});
  assert.deepEqual(await serviceRows(archivedPaid.id),archivedStock);
  const reopened=(await request('GET','/business-state/records')).records.find(item=>item.id===archivedPaid.id);
  assert.equal(reopened.historicalProcedures[0].id,roots.id);assert.equal(reopened.consumableTemplates[0].procedureId,roots.id);
  const savedAgain=await request('PUT','/business-state/records/'+archivedPaid.id,{record:reopened});
  assert.equal(savedAgain.to,archivedPaid.record.to);assert.equal(savedAgain.historicalProcedures[0].id,roots.id);
  // Add a new service: old actual payment covers the visit and the remaining
  // debt is paid by a new ordinary receipt; old positional data stays history.
  const expanded=await changeSet(archivedPaid,[color.id],[color.id,premium.id]);
  assert.equal(expanded.settlement.planTotal,20000);
  assert.equal((await finance.recordSettlementPaymentState(tenantId,archivedPaid.id,expanded.settlement)).due,4000);
  const more=await pay({...archivedPaid,settlement:expanded.settlement},{serviceAmount:4000,allocations:[{walletId:'cash',walletName:'Касса',amount:4000}],finalizeDebt:true});
  const allMoney=await facts(archivedPaid),addedPayment=allMoney.find(op=>op.operationId===more.operationId);
  assert.ok(addedPayment.data.positionMovements?.some(part=>part.positionId===premium.id&&part.amount===4000));
  assert.deepEqual(allMoney.find(op=>op.operationId===archivedMoney[0].operationId),archivedMoney[0]);
  assert.equal(await stock(dye),archivedQuantity);assert.deepEqual(await serviceRows(archivedPaid.id),archivedStock);
  const again=await changeSet(archivedPaid,[color.id,premium.id],[color.id,premium.id,roots.id]);
  assert.equal(again.record.historicalProcedures.length,0);assert.equal(again.record.consumableTemplates[0].procedureId,roots.id);
  assert.equal(again.record.to,archivedPaid.record.to);assert.deepEqual(await serviceRows(archivedPaid.id),archivedStock);
  console.log('PASS: old unpaid pure removal/addition, paid removal archives actual recipe and preserves stock/ledger, reopen/save, added service debt and subsequent payment with historical credit');

  // An owner can still use the ordinary receipt editor after a pure removal:
  // explicitly classifying the known cash overpayment as Tips preserves the
  // actual cash total, owner, receipt identity and original date.
  const payable=await create(client.person,{procedureIds:[color.id,roots.id],date:'2026-11-14',from:'12:00'});
  const paidReceipt=await pay(payable,{allocations:[{walletId:'cash',walletName:'Касса',amount:16000}]});
  await addCompleted(payable.id);
  const oldReceipt=(await facts(payable))[0];
  const reduced=await changeSet(payable,[color.id,roots.id],[color.id]);
  assert.equal(reduced.settlement.planTotal,9000);assert.deepEqual((await facts(payable))[0],oldReceipt);
  await request('PUT','/finance/operations/'+paidReceipt.operationId,{allocations:[{walletId:'cash',walletName:'Касса',amount:16000}],
    serviceAmount:9000,tips:7000,occurredAt:oldReceipt.occurredAt.toISOString()});
  const editedReceipt=(await facts(payable))[0];
  assert.equal(editedReceipt.id,oldReceipt.id);assert.equal(editedReceipt.operationId,oldReceipt.operationId);
  assert.equal(editedReceipt.occurredAt.toISOString(),oldReceipt.occurredAt.toISOString());assert.equal(editedReceipt.data.total,16000);
  assert.equal(editedReceipt.data.serviceAmount,9000);assert.equal(editedReceipt.data.tips,7000);
  assert.equal(editedReceipt.ledgerEntries.reduce((sum,entry)=>sum+Number(entry.amount),0),16000);
  assert.ok(editedReceipt.data.positionMovements.some(part=>part.positionId===color.id&&part.amount===9000));
  assert.ok(editedReceipt.data.positionMovements.some(part=>part.component==='tips'&&part.amount===7000));
  // Existing cash refund is explicitly authored by the owner after removing a
  // service. The original payment remains real; refund uses its original part
  // links and does not restore unrelated inventory or manufacture a new charge.
  const refundable=await create(client.person,{procedureIds:[roots.id,color.id],date:'2026-11-14',from:'12:00'});
  const refundSource=await pay(refundable,{allocations:[{walletId:'cash',walletName:'Касса',amount:16000}]});
  await addCompleted(refundable.id);
  const originalReceipt=(await facts(refundable))[0];
  const refundReduced=await changeSet(refundable,[roots.id,color.id],[color.id]);
  assert.equal(refundReduced.settlement.planTotal,9000);assert.deepEqual((await facts(refundable))[0],originalReceipt);
  await refund(refundSource,7000);
  const refunded=await facts(refundable),refundFact=refunded.find(item=>item.kind==='refund');
  assert.equal(refundFact.originalOperationId,originalReceipt.operationId);assert.equal(refundFact.data.total,7000);
  assert.ok(refundFact.data.positionMovements.some(part=>part.positionId===roots.id&&part.amount===7000));
  assert.deepEqual(refunded.find(item=>item.operationId===originalReceipt.operationId),originalReceipt);
  assert.equal((await finance.recordSettlementPaymentState(tenantId,refundable.id,refundReduced.settlement)).paid,9000);
  assert.equal((await finance.recordSettlementPaymentState(tenantId,refundable.id,refundReduced.settlement)).due,0);
  console.log('PASS: explicit existing cash correction and refund after pure removal preserve original receipt identity and amount; never automatic');



 }finally{
  await api.close();
  if(tenant){await db.inventoryMovement.deleteMany({where:{tenantId:tenant.id}});await db.inventoryItem.deleteMany({where:{tenantId:tenant.id}});
    await db.inventoryCostRefresh.deleteMany({where:{tenantId:tenant.id}});await db.inventoryCriteriaCatalog.deleteMany({where:{tenantId:tenant.id}});await db.inventoryClassificationGroup.deleteMany({where:{tenantId:tenant.id}});await db.tenant.delete({where:{id:tenant.id}});}
  if(clients.length)await db.account.deleteMany({where:{id:{in:clients}}});
  if(platform)await db.platformAccount.delete({where:{id:platform.id}});
  await db.$disconnect();
 }
});
