import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require=createRequire(new URL('../server/package.json',import.meta.url));
const {PreliminaryBookingService}=require('./dist/online-booking/preliminary-booking.service.js');
const {RecordService}=require('./dist/record/record.service.js');
const {BookingFlowService}=require('./dist/online-booking/booking-flow.service.js');
const {CommunicationService}=require('./dist/communication/communication.service.js');
const {EmailChannelService}=require('./dist/communication/email-channel.service.js');
const {TimeService}=require('./dist/time/time.service.js');
const tenantId='tenant-a';let row=null, schedule=[];const notices=[];
const workplace={key:'w',visibleInPublicBooking:true,from:'10:00',to:'18:00',timeZone:'Europe/Moscow',name:'Анапа'};
const whereMatches=where=>Object.entries(where).every(([key,value])=>row?.[key]===value);
const db={
 preliminaryBooking:{
  upsert:async ({create})=>row||(row={...create,convertedAt:null,invitedAt:null,receivedNotice:'PENDING',invitedNotice:'PENDING',createdAt:new Date('2026-12-30T12:00Z')}),
  findMany:async ({where})=>row&&row.tenantId===(where.tenantId||tenantId)&&!row.convertedAt?[row]:[],
  findFirst:async ({where})=>whereMatches(where)?row:null,
  updateMany:async ({where,data})=>{if(!whereMatches(where))return {count:0};Object.assign(row,data);return {count:1};},
 },
 person:{findFirst:async()=>({data:{name:'Клиент',phones:['+79990000001']}})},
 workplace:{findUnique:async()=>workplace},businessOperationalState:{findUnique:async()=>({data:{days:schedule}})},
};
const events={getPolicy:async()=>({enabled:true,titleTemplate:'Уведомление',bodyTemplate:'{{link}}'}),createEventForPerson:async(tenant,person,input)=>{assert.equal(tenant,tenantId);notices.push(input);return {notification:{id:input.factKey}};}};
const access={assertRealOperationsAllowed:async(id)=>{assert.equal(id,tenantId);}};
const service=new PreliminaryBookingService(db,events,{resolveEventAccount:async()=> 'account-a'}, {}, {},access);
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
await assert.rejects(service.resume(tenantId,row.resumeToken),/пока не открыты/);
service.scan=originalScan;
await service.scan(new Date('2026-12-30T12:00:00Z'));
assert.deepEqual(notices.map(v=>v.type),['booking.preliminary-created']);
assert.equal(row.invitedAt,null);
schedule=[{workplaceId:'w',date:'2027-02-01',from:'10:00',to:'18:00'}];
await service.scan(new Date('2026-12-30T12:01:00Z'));assert.equal(notices.length,1,'outside requested range cannot trigger the invitation');
schedule.push({workplaceId:'w',date:'2027-01-05',from:'10:00',to:'18:00'},{workplaceId:'w',date:'2027-01-07',from:'10:00',to:'18:00'});
await service.scan(new Date('2026-12-30T12:02:00Z'));
assert.deepEqual(notices.map(v=>v.type),['booking.preliminary-created','booking.preliminary-dates-opened']);
assert.match(notices[1].context.link,/#preliminary=/);
const resume=await service.resume(tenantId,row.resumeToken);
assert.deepEqual(resume.participants[0].procedureIds,['a']);assert.equal(resume.date,date);
await service.scan(new Date('2026-12-30T12:03:00Z'));assert.equal(notices.length,2,'repeat scans cannot invite twice');
// Production group creation uses one transaction with the preliminary row claim.
const records=Object.create(RecordService.prototype);let persistCount=0;
records.prepareCreate=async()=>({plan:{}});records.persistCreate=async()=>{persistCount++;return {id:'record-a'}};
records.prisma={$transaction:async fn=>{const before={...row};try{return await fn({preliminaryBooking:db.preliminaryBooking});}catch(e){row=before;throw e;}}};
await records.createBookingGroup(tenantId,[{}],{preliminaryId:created.id});
assert.equal(persistCount,1);assert.deepEqual(row.recordIds,['record-a']);assert.ok(row.convertedAt);
await assert.rejects(records.createBookingGroup(tenantId,[{}],{preliminaryId:created.id}),/уже подтверждена/);assert.equal(persistCount,1);
assert.deepEqual((await service.list(tenantId)).items,[]);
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
 Object.assign(flow,{businessState:business,resolvePerson:BookingFlowService.prototype.resolvePerson,personByKey:BookingFlowService.prototype.personByKey,ensureLegalState:BookingFlowService.prototype.ensureLegalState,time:new TimeService()});
 flow.time.isPastZonedStart=()=>false;
 flow.procedures.snapshots=async (_tenant,_workplace,ids)=>ids.map(id=>({id,name:id==='a'?'Стрижка':'Окраска',duration:60}));
 flow.records=records;
 communication.submitExternalMessage=async (_tenant,input,send)=>{attempts.push(input);const id=await send();return {status:'sent',externalMessageId:id};};
 const provider={send:async (_tenant,input)=>{inbox.push(input);return {messageId:'synthetic-'+inbox.length};}};
 const consent={contactPointConsentState:async()=>({allowed:true})};
 const notification={resolveEventAccount:async()=>null,getRoutingPolicy:async()=>({channels:['EMAIL']})};
 const channel=new EmailChannelService({},communication,consent,notification,provider);
 const guestEvents={getPolicy:async (_tenant,type)=>({enabled:true,titleTemplate:type,bodyTemplate:'{{person.name}} {{date}} {{link}}'})};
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
