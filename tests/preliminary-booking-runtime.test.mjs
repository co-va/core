import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require=createRequire(new URL('../server/package.json',import.meta.url));
const {PreliminaryBookingService}=require('./dist/online-booking/preliminary-booking.service.js');
const {RecordService}=require('./dist/record/record.service.js');
const {BookingFlowService}=require('./dist/online-booking/booking-flow.service.js');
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
