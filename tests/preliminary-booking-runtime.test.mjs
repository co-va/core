import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require=createRequire(new URL('../server/package.json',import.meta.url));
const {PreliminaryBookingService}=require('./dist/online-booking/preliminary-booking.service.js');
const {RecordService}=require('./dist/record/record.service.js');
const {BookingFlowService}=require('./dist/online-booking/booking-flow.service.js');
const {CommunicationService}=require('./dist/communication/communication.service.js');
const {EmailChannelService}=require('./dist/communication/email-channel.service.js');
const {TimeService}=require('./dist/time/time.service.js');
const tenantId='tenant-a';let row=null, schedule=[];const notices=[],ownerNotices=[];
const workplace={profile:{name:'Александр',surname:'Тест',photo:''},city:'Анапа',address:'',key:'w',visibleInPublicBooking:true,from:'10:00',to:'18:00',timeZone:'Europe/Moscow',name:'Анапа'};
const whereMatches=where=>Object.entries(where).every(([key,value])=>{
 if(key==='snapshot'&&value?.path)return !row?.snapshot?.deletedAt;
 if(key==='snapshot'&&value&&'equals' in value)return JSON.stringify(row?.snapshot)===JSON.stringify(value.equals);
 return row?.[key]===value;
});
const db={
 preliminaryBooking:{
  upsert:async ({create})=>row||(row={...create,convertedAt:null,invitedAt:null,receivedNotice:'PENDING',invitedNotice:'PENDING',ownerNotice:'PENDING',createdAt:new Date('2026-12-30T12:00Z')}),
  findMany:async ({where})=>row&&row.tenantId===(where.tenantId||tenantId)&&!row.convertedAt&&!row.snapshot?.deletedAt?[row]:[],
  findFirst:async ({where})=>whereMatches(where)?row:null,
  updateMany:async ({where,data})=>{if(!whereMatches(where))return {count:0};Object.assign(row,data);return {count:1};},
 },
 person:{findFirst:async()=>({data:{name:'Клиент',phones:['+79990000001']}})},
 accountTenantLink:{findMany:async({where})=>where.accountId==='account-a'?[{tenantId}]:[]},
 workplace:{findUnique:async()=>workplace},businessOperationalState:{findUnique:async()=>({data:{days:schedule}})},
};
const events={createEventForTenantOwner:async(tenant,input)=>{assert.equal(tenant,tenantId);ownerNotices.push(input);return {notice:{id:input.factKey}};},getPolicy:async()=>({enabled:true,titleTemplate:'Уведомление',bodyTemplate:'{{link}}'}),createEventForPerson:async(tenant,person,input)=>{assert.equal(tenant,tenantId);notices.push(input);return {notification:{id:input.factKey}};}};
const access={assertRealOperationsAllowed:async(id)=>{assert.equal(id,tenantId);}};
const service=new PreliminaryBookingService(db,events,{resolveEventAccount:async()=> 'account-a',bookingAccountForPerson:async()=>({accountId:'account-a',email:''})}, {}, {},access,{publicBookingCatalog:()=>[{id:'a',workplaces:[{bookingPrice:{minimum:4000,display:'от 4 000 ₽'}}]}]});
const originalScan=service.scan.bind(service);service.scan=async()=>{}; // Explicitly drive the worker; no actual timer or mail.
const date='2027-01-06', booker={name:'Клиент',phone:'+79990000001',email:'fixture@example.invalid'};
const participant={id:'booker',...booker,procedureIds:['a']};
const flow=Object.create(BookingFlowService.prototype);
Object.assign(flow,{access,online:{getContext:async()=>({workplaces:[workplace],days:schedule,settings:{workplaceRules:{w:{preliminaryEnabled:true,preliminaryFrom:'2027-01-05',preliminaryTo:'2027-01-16'}}},preliminaryDates:{w:[date]}})},
 procedures:{snapshots:async()=>[{id:'a',name:'Стрижка',duration:60}]},preliminary:service,
 resolvePerson:async()=>({key:'person-a'}),personByKey:async()=>({key:'person-a'}),ensureLegalState:async()=>{},
 records:{createBookingGroup:()=>{throw Error('Preliminary must not reserve time');}}});
const request={workplaceKey:'w',date,mode:'self',booker,participants:[participant],requestKey:'bbbbbbbb-bbbb-4bbb-bbbb-bbbbbbbbbbbb'};
const created=await flow.createPreliminary(tenantId,request);
assert.equal(created.preliminary,true);assert.equal((await flow.createPreliminary(tenantId,request)).id,created.id);
assert.equal((await service.list(tenantId)).items.length,1);
assert.equal(row.bookerAccountId,'account-a');
const accountView=await service.listForAccount('account-a',new Date('2027-01-02T09:00Z'));
assert.equal(accountView.items[0].id,created.id);
assert.equal(accountView.items[0].participants[0].procedures[0].name,'Стрижка');
assert.equal(accountView.items[0].participants[0].procedures[0].cost,4000);
assert.equal(accountView.items[0].participants[0].procedures[0].priceText,'от 4 000 ₽');
assert.equal(accountView.items[0].participants[0].finance.discountTotal,null);
assert.equal(accountView.items[0].participants[0].isBooker,true);
assert.ok(!JSON.stringify(accountView).includes(booker.phone));
assert.ok(!JSON.stringify(accountView).includes(row.resumeToken));
assert.deepEqual((await service.listForAccount('other-account')).items,[]);
await assert.rejects(service.resume(tenantId,row.resumeToken),/пока не открыты/);
service.scan=originalScan;
await service.scan(new Date('2026-12-30T12:00:00Z'));
assert.deepEqual(notices.map(v=>v.type),['booking.preliminary-created']);
assert.equal(row.invitedAt,null);
assert.equal(ownerNotices.length,1);assert.equal(ownerNotices[0].type,'booking.preliminary-received');assert.equal(ownerNotices[0].metadata.workplaceKey,'w');assert.equal(row.ownerNotice,'QUEUED');
schedule=[{workplaceId:'w',date:'2027-02-01',from:'10:00',to:'18:00'}];
await service.scan(new Date('2026-12-30T12:01:00Z'));assert.equal(notices.length,1,'outside requested range cannot trigger the invitation');
schedule.push({workplaceId:'w',date:'2027-01-05',from:'10:00',to:'18:00'},{workplaceId:'w',date:'2027-01-07',from:'10:00',to:'18:00'});
await service.scan(new Date('2026-12-30T12:02:00Z'));
assert.deepEqual(notices.map(v=>v.type),['booking.preliminary-created','booking.preliminary-dates-opened']);
assert.match(notices[1].context.link,/#preliminary=/);
const resume=await service.resume(tenantId,row.resumeToken);
assert.deepEqual(resume.participants[0].procedureIds,['a']);assert.equal(resume.date,date);
await service.scan(new Date('2026-12-30T12:03:00Z'));assert.equal(notices.length,2,'repeat scans cannot invite twice');assert.equal(ownerNotices.length,1,'owner notified only once');
// Production group creation uses one transaction with the preliminary row claim.
const records=Object.create(RecordService.prototype);let persistCount=0;
records.prepareCreate=async()=>({plan:{}});records.persistCreate=async()=>{persistCount++;return {id:'record-a'}};
records.prisma={$transaction:async fn=>{const before={...row};try{return await fn({preliminaryBooking:db.preliminaryBooking});}catch(e){row=before;throw e;}}};
await records.createBookingGroup(tenantId,[{}],{preliminaryId:created.id});
assert.equal(persistCount,1);assert.deepEqual(row.recordIds,['record-a']);assert.ok(row.convertedAt);
await assert.rejects(records.createBookingGroup(tenantId,[{}],{preliminaryId:created.id}),/уже подтверждена/);assert.equal(persistCount,1);
assert.deepEqual((await service.list(tenantId)).items,[]);assert.deepEqual((await service.listForAccount('account-a',new Date('2027-01-02T09:00Z'))).items,[]);
console.log('PASS: preliminary request, no time reservation, idempotency, notices, opening date range, resume and atomic conversion');

// Exercise actual recipient selection and Email channel with a synthetic outbox:
// no SMTP or external customer is contacted. The selected address must be the one
// the guest supplied, not a different first address on the same unique card.
for (const primaryAddress of ['fixture@example.invalid','old@example.invalid']) {
 row=null; schedule=[];
 const person={key:'person-a',name:'Existing private card name',phones:[booker.phone],emails:[primaryAddress],consentState:{pdnActive:true}};
 const people=[person]; const inbox=[]; const attempts=[];
 const business={get:async()=>({people}),upsertPerson:async (_tenant,key,{person:next})=>{assert.equal(key,person.key);Object.assign(person,next);}};
 const communication=new CommunicationService({},business,{});
 db.person.findFirst=async()=>({data:person});
 Object.assign(flow,{businessState:business,consentPolicy:{publicBookingConsentState:async()=>({pdnActive:true,marketingActive:false})},resolvePerson:BookingFlowService.prototype.resolvePerson,personByKey:BookingFlowService.prototype.personByKey,ensureLegalState:BookingFlowService.prototype.ensureLegalState,time:new TimeService()});
 flow.time.isPastZonedStart=()=>false;
 flow.procedures.snapshots=async (_tenant,_workplace,ids)=>ids.map(id=>({id,name:id==='a'?'Стрижка':'Окраска',duration:60}));
 flow.records=records;
 communication.submitExternalMessage=async (_tenant,input,send)=>{attempts.push(input);const id=await send();return {status:'sent',externalMessageId:id};};
 const provider={send:async (_tenant,input)=>{inbox.push(input);return {messageId:'synthetic-'+inbox.length};}};
 const consent={contactPointConsentState:async()=>({allowed:true})};
 const notification={bookingAccountForPerson:async()=>null,resolveEventAccount:async()=>null,getRoutingPolicy:async()=>({channels:['EMAIL']})};
 const channel=new EmailChannelService({},communication,consent,notification,provider);
 const guestEvents={createEventForTenantOwner:async()=>({notice:{id:'owner'}}),getPolicy:async (_tenant,type)=>({enabled:true,titleTemplate:type,bodyTemplate:'{{person.name}} {{date}} {{link}}'})};
 const guest=new PreliminaryBookingService(db,guestEvents,notification,channel,consent,access);
 const scan=guest.scan.bind(guest);guest.scan=async()=>{};flow.preliminary=guest;
 const result=await flow.createPreliminary(tenantId,request);guest.scan=scan;
 await guest.scan(new Date('2026-12-30T12:00Z'));
 assert.equal(inbox.length,1);assert.equal(inbox[0].to,booker.email);assert.equal(row.receivedNotice,'SENT');
 assert.ok(!inbox[0].text.includes(person.name),'do not leak the name on the saved card');
 schedule=[{workplaceId:'w',date:'2027-01-05',from:'10:00',to:'18:00'}];
 await guest.scan(new Date('2026-12-30T12:01Z'));await guest.scan(new Date('2026-12-30T12:02Z'));
 assert.equal(inbox.length,2);assert.equal(inbox[1].to,booker.email);assert.equal(row.invitedNotice,'SENT');
 const link=inbox[1].text.match(/https:\/\/[^\s]+/)[0];
 const receivedToken=new URL(link).hash.slice('#preliminary='.length);
 const resume=await guest.resume(tenantId,receivedToken);
 assert.deepEqual(resume.participants[0].procedureIds,['a']);
 const edited={...resume.participants[0],procedureIds:['a','b']};
 const before=persistCount;
 records.prepareCreate=async (_tenant,input)=>{assert.deepEqual(input.procedureIds,['a','b']);assert.equal(input.date,'2027-01-05');assert.equal(input.from,'10:00');assert.equal(input.to,'12:00');return {plan:{}};};
 const confirmation={...request,date:'2027-01-05',from:'10:00',participants:[edited],preliminaryToken:receivedToken};
 assert.equal((await flow.confirm(tenantId,confirmation)).records.length,1);
 assert.equal(persistCount,before+1);
 await assert.rejects(flow.confirm(tenantId,confirmation),/уже подтверждена/);
 assert.equal(persistCount,before+1);
 assert.equal((await guest.list(tenantId)).items.length,0);
 // No general identity change: primary remains intact and unlisted/mismatched addresses cannot be selected.
 assert.equal((await communication.emailIdentity(tenantId,{phone:booker.phone})).externalUserId,primaryAddress);
 await assert.rejects(channel.sendMessage(tenantId,{phone:booker.phone,body:'test',purpose:'SERVICE',expectedEmail:'removed@example.invalid'},{personKey:person.key,email:'removed@example.invalid'}));
 await assert.rejects(channel.sendMessage(tenantId,{phone:booker.phone,body:'test',purpose:'SERVICE',expectedEmail:booker.email},{personKey:'wrong-card',email:booker.email}));
 assert.equal(inbox.length,2);assert.equal(attempts.length,2);
}
console.log('PASS: guest acknowledgement and invitation via actual email routing, primary and alternate submitted addresses, received URL and conversion, recipient safety');

// The public link must recognize the account's existing consent across all
// workplaces for the same professional, with no synthetic consent writes.
const {ConsentPolicyService}=require('./dist/tenant-document-archive/consent-policy.service.js');
{
 const known={key:'person-a',name:booker.name,phones:[booker.phone],accounts:['account-a'],consentState:{pdnActive:false,marketingActive:false}};
 const people=[known];let version=1,events=[],writes=[];
 const now=new Date('2026-12-29T00:00:00Z');
 const phoneKey='PHONE:79990000001';
 const event=(tenant,subjectType,subjectKey,documentId,status,at,documentVersion=1)=>({id:subjectType+'-'+at,tenantId:tenant,subjectType,subjectKey,documentId,status,documentVersion,occurredAt:new Date(at),createdAt:new Date(at),acceptedAt:status==='accepted'?new Date(at):null,revokedAt:status==='revoked'?new Date(at):null,contactType:'',contactValue:'',source:'fixture'});
 const fixtureDB={accountContact:{findUnique:async({where})=>where.type_value.value==='79990000001'?{accountId:'account-a'}:null},
 $queryRaw:async (_strings,tenant,subjectType,subjectKey,documentId)=>events.filter(e=>e.tenantId===tenant&&e.subjectType===subjectType&&e.subjectKey===subjectKey&&e.documentId===documentId).sort((a,b)=>b.occurredAt-a.occurredAt).slice(0,1)};
 const policy=new ConsentPolicyService({get:async()=>({data:{documents:[{id:'pdn-consent',personConsent:true,version},{id:'messages-consent',personConsent:true,version}]}})},fixtureDB,{});
 policy.acceptContactPointConsent=async(...args)=>{writes.push(args);events.push(event(args[0],'CONTACT_POINT',phoneKey,args[3],'accepted','2026-12-31T12:00Z',version));};
 const publicFlow=Object.create(BookingFlowService.prototype);Object.assign(publicFlow,{businessState:{get:async()=>({people})},consentPolicy:policy,preliminary:{savedBookerEmail:async()=>''}});
 events.push(event(tenantId,'ACCOUNT','account-a','pdn-consent','accepted',now));
 assert.deepEqual((await publicFlow.bookingState(tenantId,booker)).legalState,{pdnActive:true,marketingActive:false});
 // The same server state is used by both preliminary and ordinary confirmation.
 await publicFlow.ensureLegalState(tenantId,known,booker.phone,[]);assert.equal(writes.length,0);
 assert.equal((await publicFlow.bookingState('another-professional',booker)).legalState.pdnActive,false);
 events.push(event(tenantId,'CONTACT_POINT',phoneKey,'pdn-consent','accepted','2026-12-29T01:00Z'));
 events.push(event(tenantId,'ACCOUNT','account-a','pdn-consent','revoked','2026-12-30T00:00Z'));
 assert.equal((await publicFlow.bookingState(tenantId,booker)).legalState.pdnActive,false);
 await assert.rejects(publicFlow.ensureLegalState(tenantId,known,booker.phone,[]),/согласие/);
 await publicFlow.ensureLegalState(tenantId,known,booker.phone,[{documentId:'pdn-consent',accepted:true}]);assert.equal(writes.length,1);assert.equal(writes[0][6],true);
 assert.equal((await publicFlow.bookingState(tenantId,booker)).legalState.pdnActive,true);
 version=2;assert.equal((await publicFlow.bookingState(tenantId,booker)).legalState.pdnActive,false);
 version=1;known.accounts=['other-account'];assert.equal((await publicFlow.bookingState(tenantId,booker)).legalState.pdnActive,false);
 known.accounts=[];people.push({key:'other-person',name:'Other',phones:[booker.phone],accounts:['account-a']});
 assert.equal((await publicFlow.bookingState(tenantId,booker)).legalState.pdnActive,false,'shared phone must not borrow a different card’s account consent');
}
console.log('PASS: professional-scoped account and public booking consent, other professional, revocation, current document version, conflicting identity and optional marketing');

// Single and joint requests reuse only the booker's existing address. The
// address stays internal, including the public lookup and invitation resume.
for(const mode of ['self','joint']){
 for(const scenario of ['card','account','missing']){
  row=null;schedule=[];
  const saved='stored@example.invalid';
  const person={key:'person-a',name:booker.name,phones:[booker.phone],emails:scenario==='card'?[saved]:[],accounts:scenario==='account'?['account-a']:[],consentState:{pdnActive:true}};
  const people=[person];const inbox=[],accountNotices=[];let writes=0;
  const business={get:async()=>({people}),upsertPerson:async(_tenant,key,{person:next})=>{assert.equal(key,person.key);writes++;Object.assign(person,next);}};
  const communication=new CommunicationService({},business,{});
  const provider={send:async(_tenant,input)=>{inbox.push(input);return {messageId:'synthetic-'+inbox.length};}};
  communication.submitExternalMessage=async(_tenant,_input,send)=>({status:'sent',externalMessageId:await send()});
  const consent={contactPointConsentState:async()=>({allowed:true})};
  const notification={
   bookingAccountForPerson:async()=>scenario==='account'?{accountId:'account-a',email:saved}:null,
   resolveEventAccount:async()=>scenario==='account'?'account-a':'',
   verifiedEmailForPerson:async()=>scenario==='account'?saved:'',
   getRoutingPolicy:async()=>({channels:['EMAIL','PUSH']}),
  };
  const notices={createEventForTenantOwner:async()=>({notice:{id:'owner'}}),getPolicy:async()=>({enabled:true,titleTemplate:'Уведомление',bodyTemplate:'{{date}} {{link}}'}),createEventForPerson:async(_tenant,_person,input)=>{accountNotices.push(input);return {notification:{id:input.factKey}};}};
  const channel=new EmailChannelService({},communication,consent,notification,provider);
  const guest=new PreliminaryBookingService(db,notices,notification,channel,consent,access);
  const scan=guest.scan.bind(guest);guest.scan=async()=>{};
  db.person.findFirst=async()=>({data:person});
  Object.assign(flow,{businessState:business,preliminary:guest,consentPolicy:{publicBookingConsentState:async()=>({pdnActive:true,marketingActive:false})}});
  const blankBooker={...booker,email:''};
  const participants=[{...participant,email:''},...(mode==='joint'?[{id:'other',name:'Другой участник',phone:'',email:'other@example.invalid',procedureIds:['b']}]:[])];
  const input={...request,booker:blankBooker,participants,mode};
  const lookup=await flow.bookingState(tenantId,blankBooker);
  assert.equal(lookup.savedEmailAvailable,scenario!=='missing');
  assert.ok(!JSON.stringify(lookup).includes(saved),'the public phone lookup must never return the address');
  if(scenario==='missing'){
   await assert.rejects(flow.createPreliminary(tenantId,input),/Укажите Email/);
   assert.equal(writes,0,'do not create/update a card just to ask for missing Email');assert.equal(row,null);
   input.booker={...blankBooker,email:'entered@example.invalid'};
  }
  const created=await flow.createPreliminary(tenantId,input);
  assert.equal(created.preliminary,true);
  assert.equal((await guest.list(tenantId)).items[0].participants.length,participants.length);
  assert.equal(row.snapshot.booker.email,scenario==='missing'?'entered@example.invalid':'');
  assert.equal(row.snapshot.deliveryEmail,scenario==='missing'?'entered@example.invalid':saved);
  assert.ok(!JSON.stringify(created).includes(saved));guest.scan=scan;
  await guest.scan(new Date('2026-12-30T12:00Z'));
  schedule=[{workplaceId:'w',date:'2027-01-05',from:'10:00',to:'18:00'}];
  await guest.scan(new Date('2026-12-30T12:01Z'));await guest.scan(new Date('2026-12-30T12:02Z'));
  if(scenario==='account'){
   assert.deepEqual(accountNotices.map(n=>n.type),['booking.preliminary-created','booking.preliminary-dates-opened']);
   assert.equal(inbox.length,0,'linked accounts keep existing Push/Email routing');
   assert.equal(row.receivedNotice,'QUEUED');assert.equal(row.invitedNotice,'QUEUED');
  }else{
   assert.equal(inbox.length,2);
   assert.ok(inbox.every(m=>m.to===(scenario==='missing'?'entered@example.invalid':saved)));
   assert.equal(row.receivedNotice,'SENT');assert.equal(row.invitedNotice,'SENT');
  }
  const resumed=await guest.resume(tenantId,row.resumeToken);
  assert.equal(resumed.booker.email,scenario==='missing'?'entered@example.invalid':'');
  assert.ok(!JSON.stringify(resumed).includes(saved),'stored delivery address is not a public field');
  assert.equal(resumed.participants.length,participants.length);
  assert.deepEqual(person.emails,scenario==='card'?[saved]:scenario==='missing'?['entered@example.invalid']:[]);
 }
}
console.log('PASS: single and joint preliminary booking uses private saved Email, prompts only when unavailable, and preserves account Push/Email routing');

// The resolver remains internal and accepts only the exact associated Person.
const {NotificationService}=require('./dist/notification/notification.service.js');
{
 const service=Object.create(NotificationService.prototype);
 service.resolveEventAccount=async()=> 'account-a';
 service.accountIdentity=async()=>({personKeys:['person-a'],email:'stored@example.invalid'});
 assert.equal(await service.verifiedEmailForPerson(tenantId,{key:'person-a'}),'stored@example.invalid');
 assert.equal(await service.verifiedEmailForPerson(tenantId,{key:'different-person'}),'');
 service.accountIdentity=async()=>({personKeys:['person-a'],email:''});
 assert.equal(await service.verifiedEmailForPerson(tenantId,{key:'person-a'}),'');
}
