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
 const Log=get('notification/notification-delivery-log.service','NotificationDeliveryLogService'),log=new Log(db);
 const Notification=get('notification/notification.service','NotificationService');
 const fakePush={dispatchNotification:async()=>assert.fail('No push endpoint may be dispatched in this fixture')};
 const consent={canSendMarketing:async()=>false,accountConsentState:async()=>({consents:[]})};
 const notifications=new Notification(db,consent,fakePush,log);
 const EventNotification=get('notification/notification-event.service','NotificationEventService');
 const ownerNotices={createForTenantOwner:async()=>assert.fail('Unexpected owner notice in client-only fixture')};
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
 const OnlineController=get('online-booking/online-booking.controller','OnlineBookingController');
 class App{}
 Module({imports:[JwtModule.register({secret:randomUUID()})],controllers:[BusinessController,FinanceController,NotificationController,OnlineController],
 providers:[JwtGuard,AccountGuard,
  {provide:PrismaService,useValue:db},{provide:Access,useValue:access},{provide:Finance,useValue:finance},{provide:Time,useValue:time},
  {provide:Business,useValue:business},{provide:Payment,useValue:payments},{provide:Log,useValue:log},{provide:Notification,useValue:notifications},
  {provide:EventNotification,useValue:events},{provide:get('tenant-document-archive/consent-policy.service','ConsentPolicyService'),useValue:consent},{provide:get('notification/professional-service-notice.service','ProfessionalServiceNoticeService'),useValue:ownerNotices},
  ...[['event/event.service','EventService'],['note/note.service','NoteService'],['profile/profile.service','ProfileService'],
       ['online-booking/online-booking.service','OnlineBookingService'],['account/account-record.service','AccountRecordService'],
       ['document-registry/account-document.service','AccountDocumentService'],['communication/communication.service','CommunicationService'],
       ['online-booking/person-identity.service','PersonIdentityService']].map(([p,n])=>({provide:get(p,n),useValue:{}}))
 ]})(App);
 const api=await NestFactory.create(App,{logger:false,abortOnError:false});
 let tenant,platform;const clients=[];
 try{
  await api.listen(0,'127.0.0.1');const jwt=api.get(JwtService),base=await api.getUrl();
  tenant=await db.tenant.create({data:{name:'Record notification chain '+randomUUID()}});
  const tenantId=tenant.id;
  await db.tenantAccess.create({data:{tenantId,status:'ACTIVE',commercialMode:'LIVE'}});
  platform=await db.platformAccount.create({data:{email:randomUUID()+'@example.invalid',passwordHash:'fixture'}});
  await db.membership.create({data:{tenantId,platformAccountId:platform.id,role:'OWNER'}});
  const profile=await db.profile.create({data:{tenantId,platformAccountId:platform.id,name:'Fixture',phones:[],emails:[],telegrams:[],customProfessions:[]}});
  await db.workplace.create({data:{tenantId,profileId:profile.id,key:'studio',name:'Fixture',timeZone:'UTC',links:[]}});
  const first=new Date(Date.now()+7*86400000).toISOString().slice(0,10),second=new Date(Date.now()+8*86400000).toISOString().slice(0,10);
  await db.businessOperationalState.create({data:{tenantId,data:{days:[first,second].map(date=>({workplaceId:'studio',date,from:'09:00',to:'18:00'})),breaks:[],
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
  const created=await request('PUT',path,{record:draft});
  assert.equal(created.id,id);
  await checkType('booking.created',id);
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
  const expected=(await own()).items;
  assert.equal(expected.length,10,'five lifecycle + three reminders + payment + refund');
  const [send1,send2]=await Promise.all([mail.dispatchPendingNotifications(),new Email(db,{},consent,notifications,{send:async(t,b)=>{assert.match(b.to,/@example\.invalid$/);sent.push({tenantId:t,...b});}}).dispatchPendingNotifications()]);
  assert.equal(send1.sent+send2.sent,expected.length);
  assert.equal(sent.filter(x=>x.tenantId===tenantId).length,expected.length);
  assert.equal((await mail.dispatchPendingNotifications()).sent,0);
  const report=await request('GET','/notifications/delivery-log?limit=100');
  const noticeRows=report.items.filter(row=>expected.some(item=>row.id==='n:'+item.id));
  assert.equal(noticeRows.length,expected.length);
  const deletion=noticeRows.find(r=>r.id==='n:'+deleteNotice.id);
  assert.equal(deletion.deliveries.find(d=>d.channel==='IN_APP').status,'read');
  const email=deletion.deliveries.find(d=>d.channel==='EMAIL');
  assert.equal(email.status,'sent');assert.equal(email.deliveredAt,null);
  console.log('PASS actual record lifecycle → delay and three reminders → payment/refund/cancel/delete → User feed/read and Professional log → one fake Email send per notice, no false delivery confirmation');
 }finally{
  if(tenant)await db.tenant.delete({where:{id:tenant.id}});
  if(platform)await db.platformAccount.delete({where:{id:platform.id}});
  for(const id of clients)await db.account.delete({where:{id}});
  await api.close();await db.$disconnect();
 }
});
