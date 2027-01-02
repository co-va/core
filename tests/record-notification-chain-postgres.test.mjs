import test from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {randomUUID} from 'node:crypto';

test('actual record, payment, delete and reminder routing reaches scoped User feed and Professional delivery audit',{skip:process.env.RECORD_NOTIFICATION_CHAIN_TEST!=='isolated-postgres'},async()=>{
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
 const PA=get('loyalty/personal-account.service','PersonalAccountService'),personal=new PA(db,new (get('finance/personal-account-finance.service','PersonalAccountFinanceService'))(db));
 const Log=get('notification/notification-delivery-log.service','NotificationDeliveryLogService'),log=new Log(db);
 const Notification=get('notification/notification.service','NotificationService');
 const fakePush={listAccountEndpoints:async()=>[],dispatchNotification:async()=>assert.fail('No push endpoint may be dispatched in this fixture')};
 const consent={canSendMarketing:async()=>false,accountConsentState:async()=>({consents:[]})};
 const notifications=new Notification(db,consent,fakePush,log);
 const EventNotification=get('notification/notification-event.service','NotificationEventService');
 const ownerPush=[];
 const ownerNotices=new (get('notification/professional-service-notice.service','ProfessionalServiceNoticeService'))(db,{send:async(_owner,notice)=>{ownerPush.push(notice);return {sent:1,failed:0};}});
 const events=new EventNotification(db,notifications,ownerNotices,log);
 const Worker=get('notification/notification-delayed-event.worker','NotificationDelayedEventWorker'),worker=new Worker(db,events);
 const Reminder=get('notification/notification-reminder.service','NotificationReminderService'),reminder=new Reminder(db,events);
 const Email=get('communication/email-channel.service','EmailChannelService');
 const sent=[];
 const mail=new Email(db,{},consent,notifications,{send:async(tenantId,body)=>{assert.match(body.to,/@example\.invalid$/);sent.push({tenantId,...body});}});
 const {Module}=req('@nestjs/common'),{NestFactory}=req('@nestjs/core'),{JwtModule,JwtService}=req('@nestjs/jwt');
 const JwtGuard=get('auth/jwt-auth.guard','JwtAuthGuard'),AccountGuard=get('online-booking/account.guard','AccountGuard');
 const BusinessController=get('business-state/business-state.controller','BusinessStateController');
 const FinanceController=get('finance/finance.controller','FinanceController');
 const NotificationController=get('notification/notification.controller','NotificationController');
 const LoyaltyController=get('loyalty/loyalty.controller','LoyaltyController');
 const OnlineController=get('online-booking/online-booking.controller','OnlineBookingController');
 class App{}
 Module({imports:[JwtModule.register({secret:randomUUID()})],controllers:[BusinessController,FinanceController,NotificationController,OnlineController,LoyaltyController],
 providers:[JwtGuard,AccountGuard,
  {provide:PrismaService,useValue:db},{provide:Access,useValue:access},{provide:Finance,useValue:finance},{provide:Time,useValue:time},
  {provide:Business,useValue:business},{provide:Payment,useValue:payments},{provide:Deposit,useValue:deposits},{provide:PA,useValue:personal},{provide:Log,useValue:log},{provide:Notification,useValue:notifications},
  {provide:EventNotification,useValue:events},{provide:get('tenant-document-archive/consent-policy.service','ConsentPolicyService'),useValue:consent},{provide:get('notification/professional-service-notice.service','ProfessionalServiceNoticeService'),useValue:ownerNotices},
  ...[['event/event.service','EventService'],['note/note.service','NoteService'],['profile/profile.service','ProfileService'],
       ['online-booking/online-booking.service','OnlineBookingService'],['account/account-record.service','AccountRecordService'],
       ['document-registry/account-document.service','AccountDocumentService'],['communication/communication.service','CommunicationService'],
       ['communication/messenger-core.service','MessengerCoreService'],
       ['online-booking/person-identity.service','PersonIdentityService']].map(([p,n])=>({provide:get(p,n),useValue:{}}))
 ]})(App);
 const api=await NestFactory.create(App,{logger:false,abortOnError:false});
 let tenant,platform;const clients=[],readinessBefore=[],createdCapabilities=[];
 try{
  await api.listen(0,'127.0.0.1');const jwt=api.get(JwtService),base=await api.getUrl();
  tenant=await db.tenant.create({data:{name:'Record notification chain '+randomUUID()}});
  const tenantId=tenant.id;
  await db.tenantAccess.create({data:{tenantId,status:'ACTIVE',commercialMode:'LIVE'}});
  platform=await db.platformAccount.create({data:{email:randomUUID()+'@example.invalid',passwordHash:'fixture'}});
  await db.membership.create({data:{tenantId,platformAccountId:platform.id,role:'OWNER'}});
  const profile=await db.profile.create({data:{tenantId,platformAccountId:platform.id,name:'Fixture',phones:[],emails:[],telegrams:[],customProfessions:[]}});
  await db.workplace.create({data:{tenantId,profileId:profile.id,key:'studio',name:'Fixture',timeZone:'UTC',links:[]}});
  const first=new Date(Date.now()+7*86400000).toISOString().slice(0,10),second=new Date(Date.now()+8*86400000).toISOString().slice(0,10),past=new Date(Date.now()-86400000).toISOString().slice(0,10);
  await db.businessOperationalState.create({data:{tenantId,data:{days:[first,second,past].map(date=>({workplaceId:'studio',date,from:'09:00',to:'18:00'})),breaks:[],
    procedures:[{id:'haircut',name:'Haircut',duration:60,cost:{mode:'amount',amount:7000},workplaces:[{workplaceId:'studio'}]}]}}});
  await db.businessAuxiliaryState.create({data:{tenantId,data:{wallets:[{id:'cash',name:'Касса'}]}}});
  const seed=async(key)=>{
   const phone='+799'+String(parseInt(randomUUID().slice(0,8),16)%100000000).padStart(8,'0');
   const account=await db.account.create({data:{email:randomUUID()+'@example.invalid',phone,name:'Fixture '+key,passwordHash:'fixture'}});
   clients.push(account.id);await db.$executeRaw`UPDATE "Account" SET "emailVerifiedAt"=CURRENT_TIMESTAMP WHERE id=${account.id}`;await db.accountTenantLink.create({data:{tenantId,accountId:account.id}});
   await db.accountContact.createMany({data:[{accountId:account.id,type:'PHONE',value:phone.replace(/\D/g,''),isPrimary:true},{accountId:account.id,type:'EMAIL',value:account.email,isPrimary:true}]});
   const person={id:key,key,name:account.name,phone,phones:[phone],email:account.email,emails:[account.email],accounts:[account.id]};
   await db.person.create({data:{tenantId,key,data:person}});
   return {account,person,token:await jwt.signAsync({sub:account.id,kind:'account'})};
  };
  const client=await seed('client'),other=await seed('other');
  const ownerToken=await jwt.signAsync({sub:platform.id,tenantId,role:'OWNER'});
  const request=async(method,path,body,token=ownerToken)=>{
   const response=await fetch(base+path,{method,headers:{authorization:'Bearer '+token,'Content-Type':'application/json'},...(body===undefined?{}:{body:JSON.stringify(body)})});
   const data=await response.json();assert.ok(response.ok,method+' '+path+' '+response.status+' '+JSON.stringify(data));return data;
  };
  const policy=(type,body)=>request('PUT','/notifications/routing/'+type,body);
  await events.savePolicy(tenantId,'investment.participation',{enabled:true});
  const visiblePolicies=await request('PUT','/notifications/routing',{enabled:false});
  assert.ok(!visiblePolicies.some(row=>row.eventType==='investment.participation'));
  assert.equal((await events.getPolicy(tenantId,'investment.participation')).enabled,true,'Bulk update preserves inaccessible rules');
  await events.savePolicy(tenantId,'investment.participation',{enabled:false});
  await policy('__delivery__',{mode:'always',channels:['EMAIL']});
  for(const type of ['booking.created','booking.confirmed','booking.rescheduled','booking.cancelled','booking.deleted','finance.payment','finance.refund'])
    await policy(type,{enabled:true,delayMinutes:type==='booking.rescheduled'?2:0});
  await policy('booking.reminder',{enabled:true,reminderMinutes:[1440,180,60]});
  const feed=token=>request('GET','/online-booking/'+tenantId+'/account/notifications',undefined,token);
  const own=()=>feed(client.token);
  const checkType=async(type,entityId,count=1)=>{
   const feedData=await own();const matches=feedData.items.filter(x=>x.type===type&&x.entityId===entityId);
   assert.equal(matches.length,count,type+' '+entityId+' '+JSON.stringify(feedData.items.map(x=>[x.type,x.entityId])));
   return matches;
  };
  const id=randomUUID(),path='/business-state/records/'+id;
  const draft={id,date:first,workplaceId:'studio',from:'10:00',person:client.person,procedureIds:['haircut'],source:'manual'};
  const [created,concurrentCreate]=await Promise.all([request('PUT',path,{record:draft}),request('PUT',path,{record:draft})]);
  assert.equal(concurrentCreate.id,id);
  assert.equal(created.id,id);
  await checkType('booking.created',id);
  const ownerFact={type:'booking.created',entityType:'record',entityId:id,factKey:'record:'+id,context:{date:first,time:'10:00',workplace:'Fixture'}};
  await Promise.all([events.createEventForTenantOwner(tenantId,ownerFact),events.createEventForTenantOwner(tenantId,ownerFact)]);
  assert.equal(ownerPush.length,1);
  const ownerRows=await db.$queryRaw`SELECT n.id,q."noticeId" FROM "ProfessionalServiceNotice" n JOIN "ProfessionalServiceEmailOutbox" q ON q."noticeId"=n.id WHERE n."tenantId"=${tenantId}`;
  assert.equal(ownerRows.length,1);
  await request('PUT',path,{record:created});await checkType('booking.created',id);
  const moved=await request('PUT',path,{record:{...created,date:second,from:'12:00'}});
  assert.equal(moved.id,id);assert.equal(moved.date,second);
  await checkType('booking.rescheduled',id,0);
  const delayed=await db.$queryRaw`SELECT id,"status","scheduledFor","accountId" FROM "NotificationDelayedEventOutbox" WHERE "tenantId"=${tenantId} AND "entityId"=${id}`;
  assert.equal(delayed.length,1);assert.equal(delayed[0].status,'PENDING');assert.equal(delayed[0].accountId,client.account.id);
  await request('PUT',path,{record:moved});
  const future=new Date(new Date(delayed[0].scheduledFor).getTime()+1000);
  await Promise.all([worker.scan(future),new Worker(db,events).scan(future)]);
  await checkType('booking.rescheduled',id);
  await worker.scan(future);
  await checkType('booking.rescheduled',id);
  const confirmed=randomUUID(),eventPath='/business-state/record-events/'+confirmed;
  const confirmation={id:confirmed,recordId:id,type:'confirmed',occurredAt:new Date().toISOString()};
  await request('PUT',eventPath,{event:confirmation});await request('PUT',eventPath,{event:confirmation});
  await checkType('booking.confirmed',id);
  const startsAt=new Date(second+'T12:00:00Z').getTime();
  for(const offset of [1440,180,60]){
    const due=new Date(startsAt-offset*60_000+1000);
    await Promise.all([reminder.scan(due),new Reminder(db,events).scan(due)]);
  }
  await checkType('booking.reminder',id,3);
  const settlement=await db.financeSettlement.findUnique({where:{tenantId_sourceType_sourceId:{tenantId,sourceType:'record',sourceId:id}}});
  assert.equal(settlement.data.planTotal,7000);
  const payment=await request('POST','/finance/operations/payment',{source:{type:'record',id},person:client.person,workplace:'studio',occurredAt:new Date().toISOString(),
    paymentTiming:'prepayment',settlement:settlement.data,allocations:[{walletId:'cash',walletName:'Касса',amount:1000}],serviceAmount:1000});
  const paymentId=payment.financePatch.operation.operationId;
  assert.ok(paymentId);await checkType('finance.payment',paymentId);
  const refund=await request('POST','/finance/operations/'+paymentId+'/refund',{occurredAt:new Date().toISOString(),walletId:'cash',walletName:'Касса',amount:200});
  assert.ok(refund.refundOperationId);await checkType('finance.refund',refund.refundOperationId);
  const firstDelivery=await mail.dispatchPendingNotifications();
  assert.equal(firstDelivery.sent,8,'each committed, live fact queues one actual fake-transport email');
  assert.equal((await mail.dispatchPendingNotifications()).sent,0);
  const cancellation=randomUUID(),cancelPath='/business-state/record-events/'+cancellation;
  const cancel={id:cancellation,recordId:id,type:'cancelled',occurredAt:new Date().toISOString()};
  await request('PUT',cancelPath,{event:cancel});await request('PUT',cancelPath,{event:cancel});
  await checkType('booking.cancelled',id);
  await reminder.scan(new Date(startsAt-60*60_000+1000));await checkType('booking.reminder',id,3);
  const deleted=await request('DELETE',path);assert.equal(deleted.deleted,1);
  assert.equal(await db.record.count({where:{tenantId,recordId:id}}),0);
  assert.equal(await db.financeOperation.count({where:{tenantId,sourceType:'record',sourceId:id}}),0);
  const [deleteNotice]=await checkType('booking.deleted',id);
  const repeated=await request('DELETE',path);assert.equal(repeated.deleted,0);
  await checkType('booking.deleted',id);
  assert.equal((await feed(other.token)).items.length,0);
  const readPath='/online-booking/'+tenantId+'/account/notifications/'+deleteNotice.id+'/read';
  const foreign=await fetch(base+readPath,{method:'POST',headers:{authorization:'Bearer '+other.token}});
  assert.equal(foreign.status,404);
  const read=await request('POST',readPath,undefined,client.token);assert.equal(read.read,true);
  await request('POST',readPath,undefined,client.token);
  // A reschedule job already claimed before deletion may not create a
  // stale message after deletion. Keep its explicit skipped audit entry.
  const secondId=randomUUID(),secondPath='/business-state/records/'+secondId;
  const secondRecord=await request('PUT',secondPath,{record:{...draft,id:secondId,from:'14:00'}});
  await request('PUT',secondPath,{record:{...secondRecord,date:second,from:'15:00'}});
  const pendingSecond=await db.$queryRaw`SELECT id,"scheduledFor" FROM "NotificationDelayedEventOutbox" WHERE "tenantId"=${tenantId} AND "entityId"=${secondId}`;
  assert.equal(pendingSecond.length,1);
  const claimedAt=new Date(new Date(pendingSecond[0].scheduledFor).getTime()+1000);
  const claimed=await worker.claim(claimedAt);assert.equal(claimed.id,pendingSecond[0].id);
  await request('DELETE',secondPath);
  const blocked=await events.deliverDelayed(claimed);assert.equal(blocked.blocked,'SOURCE_DELETED');
  await worker.finish(claimed,claimedAt,'SKIPPED',null,blocked.blocked);
  await worker.scan(claimedAt);
  await checkType('booking.rescheduled',secondId,0);
  await checkType('booking.deleted',secondId);
  await reminder.scan(new Date(startsAt-60*60_000+1000));await checkType('booking.reminder',id,3);
  const expected=(await own()).items;
  assert.equal(expected.length,12,'first chain ten + second created/deleted, no late reschedule');
  const [send1,send2]=await Promise.all([mail.dispatchPendingNotifications(),new Email(db,{},consent,notifications,{send:async(t,b)=>{assert.match(b.to,/@example\.invalid$/);sent.push({tenantId:t,...b});}}).dispatchPendingNotifications()]);
  // Pending external deliveries referring to deleted visits/removed money
  // are not sent late. Only deletion notices remain eligible. The audit is
  // retained and explicitly distinguishes skipped from sent/read.
  const expectedExternal=expected.filter(x=>x.type==='booking.deleted').length;
  assert.equal(send1.sent+send2.sent,expectedExternal);
  assert.equal(sent.filter(x=>x.tenantId===tenantId).length,8+expectedExternal);
  assert.equal((await mail.dispatchPendingNotifications()).sent,0);
  const report=await request('GET','/notifications/delivery-log?limit=100');
  const noticeRows=report.items.filter(row=>expected.some(item=>row.id==='n:'+item.id));
  assert.equal(noticeRows.length,expected.length);
  const skipped=report.items.find(r=>r.eventType==='booking.rescheduled'&&r.status==='skipped'&&String(r.reason).includes('удален'));
  assert.ok(skipped,'Delayed deleted-source audit remains visible');
  const deletion=noticeRows.find(r=>r.id==='n:'+deleteNotice.id);
  assert.equal(deletion.deliveries.find(d=>d.channel==='IN_APP').status,'read');
  const email=deletion.deliveries.find(d=>d.channel==='EMAIL');
  assert.equal(email.status,'sent');assert.equal(email.deliveredAt,null);
  console.log('PASS actual record lifecycle → delay and three reminders → payment/refund/cancel/delete → User feed/read and Professional log → no duplicate or late fake Email, no false delivery confirmation');
  // The actual existing loyalty and Personal Account controllers must publish
  // their configured events, and actual finance operations preserve distinct
  // causation when an account payment and refund are delivered.
  // This real isolated tenant has an explicit grant to the optional tools.
  for(const [key,readiness] of [['loyalty.deposit.access','cabinet.loyalty.deposit'],['loyalty.personal_account.access','cabinet.loyalty.personal-account']]){
    let capability=await db.capability.findUnique({where:{key}});
    if(!capability){capability=await db.capability.create({data:{key,groupKey:'loyalty',name:key,valueType:'BOOLEAN'}});createdCapabilities.push(capability.id);}
    await db.tenantCapabilityOverride.create({data:{tenantId,capabilityId:capability.id,enabled:true}});
    const prior=(await db.$queryRaw`SELECT "status","updatedAt" FROM "AdminToolReadiness" WHERE "key"=${readiness}`)[0];
    readinessBefore.push({key:readiness,prior});
    await db.$executeRaw`INSERT INTO "AdminToolReadiness" ("key","status","updatedAt") VALUES (${readiness},'READY',CURRENT_TIMESTAMP) ON CONFLICT ("key") DO UPDATE SET "status"='READY'`;
  }
  const available=await request('GET','/notifications/catalog');
  assert.ok(available.some(event=>event.type==='loyalty.changed'));
  assert.ok(available.some(event=>event.type==='personal-account.changed'));
  assert.ok(!available.some(event=>event.type==='investment.participation'));
  assert.ok(!(await request('GET','/notifications/routing')).some(event=>event.eventType==='investment.participation'));
  const denied=await fetch(base+'/notifications/routing/investment.participation',{method:'PUT',headers:{authorization:'Bearer '+ownerToken,'Content-Type':'application/json'},body:JSON.stringify({enabled:true})});
  assert.equal(denied.status,403);
  await policy('loyalty.changed',{enabled:true,delayMinutes:0});
  await policy('personal-account.changed',{enabled:true,delayMinutes:0});
  const programId='notify-deposit-'+randomUUID();
  await db.loyaltyDepositProgram.create({data:{tenantId,programId,data:{id:programId,name:'Fixture program',status:'active',amountMode:'fixed',amount:12000,benefitType:'none',termMode:'dated',termStartDate:'2000-01-01',termEndDate:'2099-12-31',showToAll:true}}});
  const deposit=await request('POST','/loyalty/deposits/fund',{programId,person:client.person,amount:6000,walletId:'cash',walletName:'Касса',occurredAt:past+'T08:00:00Z'});
  assert.equal(deposit.balance,6000);assert.ok(deposit.fundingOperationId);
  const [depositNotice]=await checkType('loyalty.changed',deposit.depositId);
  const paPath='/loyalty/personal-accounts/person/'+client.person.key;
  const account=await request('POST',paPath+'/fund',{amount:5000,walletId:'cash',walletName:'Касса',occurredAt:past+'T08:15:00Z'});
  assert.equal(account.balance,5000);
  const [fundNotice]=await checkType('personal-account.changed',client.person.key);
  const liveFunding=await mail.dispatchPendingNotifications();assert.equal(liveFunding.sent,2);
  assert.equal((await mail.dispatchPendingNotifications()).sent,0);
  const paidId=randomUUID(),paidPath='/business-state/records/'+paidId;
  await request('PUT',paidPath,{record:{...draft,id:paidId,date:past,from:'10:00'}});
  await checkType('booking.created',paidId,0); // Backdated visits do not send a new appointment alert.
  const paidSettlement=await db.financeSettlement.findUnique({where:{tenantId_sourceType_sourceId:{tenantId,sourceType:'record',sourceId:paidId}}});
  const paid=await request('POST','/finance/operations/payment',{source:{type:'record',id:paidId},person:client.person,workplace:'studio',occurredAt:new Date().toISOString(),paymentTiming:'settlement',
    settlement:paidSettlement.data,serviceAmount:2000,personalAccountAmount:1000,depositAllocations:[{depositId:deposit.depositId,amount:1000}]});
  const paidOperation=paid.financePatch.operation.operationId;
  const [paidNotice]=await checkType('personal-account.changed',paidOperation);
  await checkType('finance.payment',paidOperation);
  assert.equal((await request('GET',paPath)).balance,4000);
  const paidRefund=await request('POST','/finance/operations/'+paidOperation+'/refund',{occurredAt:new Date().toISOString(),walletId:'cash',walletName:'Касса',amount:500});
  const [refundNotice]=await checkType('personal-account.changed',paidRefund.refundOperationId);
  await checkType('finance.refund',paidRefund.refundOperationId);
  assert.ok(paidNotice.id!==refundNotice.id);
  const paidLive=await mail.dispatchPendingNotifications();assert.equal(paidLive.sent,4,'Two actual finance events and two PA events, no backdated creation alert');
  assert.equal((await mail.dispatchPendingNotifications()).sent,0);
  const paidReport=await request('GET','/notifications/delivery-log?limit=100');
  for(const entry of [depositNotice,fundNotice,paidNotice,refundNotice]){
    const exact=paidReport.items.find(row=>row.id==='n:'+entry.id);assert.ok(exact);
    assert.equal(exact.deliveries.find(d=>d.channel==='EMAIL').status,'sent');
    assert.equal(exact.deliveries.find(d=>d.channel==='IN_APP').status,'delivered');
  }
  // An actual delayed PA notification associated with an exact finance payment
  // cannot be sent after that visit and its payment are permanently deleted.
  await policy('personal-account.changed',{enabled:true,delayMinutes:2});
  const nextPaid=await request('POST','/finance/operations/payment',{source:{type:'record',id:paidId},person:client.person,workplace:'studio',occurredAt:new Date().toISOString(),paymentTiming:'settlement',
    settlement:paidSettlement.data,serviceAmount:1000,personalAccountAmount:1000});
  const nextOperation=nextPaid.financePatch.operation.operationId;
  await checkType('personal-account.changed',nextOperation,0);
  const nextDelayed=await db.$queryRaw`SELECT id,"scheduledFor","status" FROM "NotificationDelayedEventOutbox" WHERE "tenantId"=${tenantId} AND "entityId"=${nextOperation} AND "eventType"='personal-account.changed'`;
  assert.equal(nextDelayed.length,1);assert.equal(nextDelayed[0].status,'PENDING');
  await request('DELETE',paidPath);
  const nextDue=new Date(new Date(nextDelayed[0].scheduledFor).getTime()+1000);
  await worker.scan(nextDue);await checkType('personal-account.changed',nextOperation,0);
  assert.deepEqual((await db.$queryRaw`SELECT "status","lastError" FROM "NotificationDelayedEventOutbox" WHERE id=${nextDelayed[0].id}`)[0],{status:'SKIPPED',lastError:'SOURCE_DELETED'});
  assert.equal((await request('GET',paPath)).balance,5000);
  const depositAfter=(await request('GET','/loyalty/deposits/person/'+client.person.key)).find(row=>row.depositId===deposit.depositId);
  assert.equal(depositAfter.balance,6000);
  assert.equal((await feed(other.token)).items.length,0);
  const deletedPaid=await checkType('booking.deleted',paidId);assert.equal(deletedPaid.length,1);
  assert.equal((await mail.dispatchPendingNotifications()).sent,1);
  assert.equal((await mail.dispatchPendingNotifications()).sent,0);
  console.log('PASS actual deposit and PA funding → distinct paid/refund service events → fake Email and Professional audit, delayed PA payment skipped on exact permanent deletion with both balances restored and foreign User untouched');

  {
  // Both the User unread API and a Push delivered while the PWA is closed
  // count the very same preliminary service notices. Use the existing exact
  // notice read route, not a synthetic timed Record or a new table.
  const unread=new (get('account-unread/account-unread.service','AccountUnreadService'))(db);
  const push=new (get('notification/web-push.service','WebPushService'))(db);
  const baseline=(await unread.serviceUnseen(client.account.id)).total;
  const baselinePush=await push.globalUnreadCount(client.account.id);
  const foreignBaseline=await push.globalUnreadCount(other.account.id);
  const preId=randomUUID();
  await db.preliminaryBooking.create({data:{id:preId,tenantId,workplaceKey:'studio',date:first,periodFrom:first,periodTo:second,personKey:client.person.key,requestKey:randomUUID(),resumeToken:randomUUID(),knownDates:[],snapshot:{participants:[]},bookerAccountId:client.account.id}});
  for(const type of ['booking.preliminary-created','booking.preliminary-dates-opened']){
    await events.savePolicy(tenantId,type,{enabled:true,delayMinutes:0});
    await events.createEventForPerson(tenantId,client.person,{type,entityType:'preliminary-booking',entityId:preId,factKey:'fixture:'+type,context:{date:first,link:'https://example.invalid/fixture'}});
  }
  const unseen=await unread.serviceUnseen(client.account.id);
  const preliminaryNotices=unseen.items.filter(item=>item.entityType==='preliminary-booking'&&item.entityId===preId);
  assert.equal(preliminaryNotices.length,2);
  assert.equal(unseen.total,baseline+2);
  assert.equal(await push.globalUnreadCount(client.account.id),baselinePush+2);
  assert.equal(await push.globalUnreadCount(other.account.id),foreignBaseline);
  assert.ok(preliminaryNotices.every(item=>item.date===first&&item.recordIds.length===0));
  const foreignRead=await unread.markPreliminaryNoticesSeen(other.account.id,[preliminaryNotices[0].id],tenantId);
  assert.deepEqual(foreignRead.notificationIds,[]);
  const read=await unread.markPreliminaryNoticesSeen(client.account.id,[preliminaryNotices[0].id],tenantId);
  assert.deepEqual(read.notificationIds,[preliminaryNotices[0].id]);
  assert.equal((await unread.serviceUnseen(client.account.id)).total,baseline+1);
  assert.equal(await push.globalUnreadCount(client.account.id),baselinePush+1);
  await db.preliminaryBooking.update({where:{id:preId},data:{convertedAt:new Date()}});
  assert.equal((await unread.serviceUnseen(client.account.id)).total,baseline);
  assert.equal(await push.globalUnreadCount(client.account.id),baselinePush);
  console.log('PASS preliminary service notice exact organizer unread API, background Push badge, exact read and conversion');
  }

  {
    const Preliminary=get('online-booking/preliminary-booking.service','PreliminaryBookingService');
    const preliminary=new Preliminary(db,events,notifications,mail,consent,access,procedures);
    const id=randomUUID(),token=Buffer.from(randomUUID()+randomUUID()).toString('base64url').slice(0,43);
    const requestKey=randomUUID(),firstMember={id:'booker',name:'Organizer',phone:client.account.phone,email:client.account.email,procedures:[{id:'haircut',name:'Haircut',duration:60,cost:7000,priceText:'7 000 ₽'}]};
    const secondMember={id:'recipient-1',name:'Guest',phone:'',email:'',procedures:[{id:'haircut',name:'Haircut',duration:60,cost:7000,priceText:'7 000 ₽'}]};
    const snapshot={mode:'joint',booker:{name:client.account.name,phone:client.account.phone,email:client.account.email},participants:[firstMember,secondMember]};
    await db.preliminaryBooking.create({data:{id,tenantId,workplaceKey:'studio',date:first,periodFrom:first,periodTo:second,personKey:client.person.key,requestKey,resumeToken:token,snapshot,knownDates:[],bookerAccountId:client.account.id,invitedAt:new Date()}});
    await ownerNotices.createForTenantOwner(tenantId,{type:'booking.preliminary-received',title:'Fixture pending',metadata:{entityId:id,entityType:'preliminary-booking',workplaceKey:'studio'}});
    assert.equal((await preliminary.list(tenantId)).items.find(v=>v.id===id).participants.length,2);
    assert.equal((await preliminary.listForAccount(client.account.id)).items.find(v=>v.id===id).participants.length,2);
    await assert.rejects(preliminary.removeParticipant(tenantId,id,'not-participant'),/не найден/);
    const a=await preliminary.removeParticipant(tenantId,id,'recipient-1');
    assert.deepEqual(a,{id,participantId:'recipient-1',remaining:1,deleted:false});
    assert.deepEqual(await preliminary.removeParticipant(tenantId,id,'recipient-1'),a,'same exact delete is idempotent');
    assert.deepEqual((await preliminary.list(tenantId)).items.find(v=>v.id===id).participants.map(v=>v.id),['booker']);
    assert.equal((await preliminary.resume(tenantId,token)).mode,'self');
    assert.deepEqual((await preliminary.listForAccount(client.account.id)).items.find(v=>v.id===id).participants.map(v=>v.id),['booker']);
    await assert.rejects(records.createBookingGroup(tenantId,[],{preliminaryId:id,preliminarySnapshot:snapshot}),/изменена/);
    const b=await preliminary.removeParticipant(tenantId,id,'booker');
    assert.deepEqual(b,{id,participantId:'booker',remaining:0,deleted:true});
    assert.deepEqual(await preliminary.removeParticipant(tenantId,id,'booker'),b);
    assert.ok(!(await preliminary.list(tenantId)).items.some(v=>v.id===id));
    assert.ok(!(await preliminary.listForAccount(client.account.id)).items.some(v=>v.id===id));
    await assert.rejects(preliminary.resume(tenantId,token),/удалена/);
    await assert.rejects(records.createBookingGroup(tenantId,[],{preliminaryId:id}),/удалена/);
    const saved=await db.preliminaryBooking.findUnique({where:{id}});
    assert.equal(saved.convertedAt,null,'Deletion is not conversion or actual Record creation');
    assert.ok(saved.snapshot.deletedAt);
    const notice=await db.$queryRaw`SELECT "readAt" FROM "ProfessionalServiceNotice" WHERE "tenantId"=${tenantId} AND "metadata"->>'entityId'=${id}`;
    assert.ok(notice[0]?.readAt,'Deleted request no longer contributes to Professional unread indicator');
    assert.equal(await ownerNotices.createForTenantOwner(tenantId,{type:'booking.preliminary-received',title:'Stale fixture',metadata:{entityId:id,entityType:'preliminary-booking'}}),null,'No new unread owner notice after deletion');
    console.log('PASS preliminary exact participant removal, remaining mode, active User/Professional lists, stale conversion rejected, tombstone and owner notice');
  }

 }finally{
  for(const {key,prior} of readinessBefore){
    if(prior)await db.$executeRaw`UPDATE "AdminToolReadiness" SET "status"=${prior.status},"updatedAt"=${prior.updatedAt} WHERE "key"=${key}`;
    else await db.$executeRaw`DELETE FROM "AdminToolReadiness" WHERE "key"=${key}`;
  }
  if(tenant)await db.tenant.delete({where:{id:tenant.id}});
  for(const id of createdCapabilities)await db.capability.delete({where:{id}});
  if(platform)await db.platformAccount.delete({where:{id:platform.id}});
  for(const id of clients)await db.account.delete({where:{id}});
  await api.close();await db.$disconnect();
 }
});
