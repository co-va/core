import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { stripTypeScriptTypes } from 'node:module';
import { createHash, randomUUID } from 'node:crypto';
import { runInNewContext } from 'node:vm';

const root = new URL('../server/src/notification/', import.meta.url);

async function source(name, exported, globals = {}) {
  const ts = (await readFile(new URL(name, root), 'utf8'))
    .replace(/^import .*\n/gm, '')
    .replace(/^@.*\n/gm, '')
    .replace(/^  @.*\n/gm, '')
    .replace(/@(Req|Body|Param|Query)\([^)]*\) /g, '')
    .replace(/^export /gm, '');
  return runInNewContext(stripTypeScriptTypes(ts, {mode:'transform'}) + '\n' + exported, {
    createHash, randomUUID, Error, Date,
    BadRequestException: Error, NotFoundException: Error, ForbiddenException: Error,
    Logger: class {},
    ...globals,
  });
}

const catalog = await source('notification-events.ts', '({ NOTIFICATION_EVENT_CATALOG, NOTIFICATION_EVENT_TYPES, notificationEventDefinition, notificationCatalogForCapabilities })');
const delay = await source('transactional-notification-delay.ts','transactionalDelayMinutes');
const Controller = await source('notification.controller.ts', 'NotificationController', catalog);
const Service = await source('notification-event.service.ts','NotificationEventService', catalog);
const Worker = await source('notification-delayed-event.worker.ts', 'NotificationDelayedEventWorker');

const tenantId = 'tenant-a';
const ownerReq = { auth: { tenantId, platformAccountId:'owner', role:'OWNER' } };
const eventType = 'booking.created';
const booking = {type:eventType, entityType:'record', entityId:'record-a', factKey:'session-a',
  context:{date:'2026-12-24',time:'10:00', workplace:'studio', password:'discard'}};

test('routing GET/PUT, delayed client and owner, tenant relationship, dedup and booking reminders', async () => {
  const policy = {enabled:true, delayMinutes:0, reminderMinutes:[1440,180,60]};
  const rows = new Map(), sent = [];
  let bound = true, optedOut = false;
  const adapter = {
    person: {findUnique: async ({where}) => bound && where.tenantId_key.tenantId===tenantId && where.tenantId_key.key==='person-a'
      ? { key:'person-a',data:{accountId:'user-a',name:'Мария'} } : null },
    record: {findUnique: async () => ({data:{person:{key:'person-a'}}})},
    $queryRaw: async () => [{enabled:policy.enabled, eventType}],
    $executeRaw: async (segments, ...values) => {
      const sql = segments.join('?');
      assert.match(sql, /ON CONFLICT \("dedupeKey"\) DO NOTHING/);
      const [id, tenant, key, audience, type, entityType, entityId, personKey, accountId, payload, minutes] = values;
      assert.equal(tenant, tenantId);
      assert.equal(minutes, 90);
      if (!rows.has(key)) rows.set(key, {id, tenantId:tenant,audience,eventType:type,entityType,entityId,personKey,accountId,payload:JSON.parse(payload),attempts:1});
      return 1;
    },
  };
  const n = {
    listRoutingPolicies: async () => [{eventType,delayMinutes:policy.delayMinutes}],
    getRoutingPolicy: async (_tenant,type) => type==='booking.reminder' ? {reminderMinutes:policy.reminderMinutes} : {delayMinutes:policy.delayMinutes},
    saveRoutingPolicy: async (_tenant,_type,patch) => { policy.delayMinutes=delay(patch.delayMinutes); },
    delayedClientStillAllowed: async () => !optedOut,
    resolveEventAccount: async (_tenant,person) => person.accountId,
    createEventForPerson: async (_tenant,person,input) => {
      sent.push({recipient:person.accountId,...input});
      return {notification:{id:input.delayedNotificationId || 'immediate'}};
    },
  };
  const owner = {createForTenantOwner: async (_tenant,input) => {
    sent.push({recipient:'owner',...input});
    return {id:input.delayedNotificationId || 'immediate-owner'};
  }};
  const srv = new Service(adapter,n,owner);
  const api = new Controller(srv,owner,undefined,{resolveTenantAccess:async()=>({capabilities:[]})});
  assert.equal((await api.routingPolicy(ownerReq,eventType)).delayMinutes,0);
  assert.equal((await srv.createEventForPerson(tenantId,{accountId:'user-a'},booking)).notification.id,'immediate');
  assert.equal(sent.length,1);
  assert.equal((await api.saveRouting(ownerReq,eventType,{delayMinutes:90})).delayMinutes,90);
  assert.equal((await api.routing(ownerReq)).find(x=>x.eventType===eventType).delayMinutes,90);
  assert.deepEqual((await api.routingPolicy(ownerReq,'booking.reminder')).reminderMinutes,[1440,180,60]);
  await assert.rejects(() => api.saveRouting(ownerReq,eventType,{delayMinutes:1.5}),/целым/);
  await srv.createEventForPerson(tenantId,{accountId:'user-a'},booking);
  await srv.createEventForPerson(tenantId,{accountId:'user-a'},booking);
  await srv.createEventForTenantOwner(tenantId,booking);
  assert.equal(rows.size,2);
  assert.equal(sent.length,1);
  const [customer,professional] = [...rows.values()];
  assert.equal(customer.personKey,'person-a');
  assert.equal(customer.payload.context.password,undefined);
  bound=false;
  assert.equal((await srv.deliverDelayed(customer)).blocked,'RECIPIENT_CHANGED');
  bound=true;
  policy.enabled=false;
  assert.equal((await srv.deliverDelayed(customer)).blocked,'EVENT_DISABLED');
  policy.enabled=true;
  optedOut=true;
  assert.equal((await srv.deliverDelayed(customer)).blocked,'RECIPIENT_OPTED_OUT');
  optedOut=false;
  assert.equal((await srv.deliverDelayed(customer)).notificationId,customer.id);
  assert.equal((await srv.deliverDelayed(professional)).notificationId,professional.id);
  assert.equal(sent.length,3);
  assert.equal(sent[1].recipient,'user-a');
  assert.equal(sent[2].recipient,'owner');
  assert.equal((await srv.createEventForPerson(tenantId,{accountId:'user-a'},{...booking,type:'booking.reminder',reminderKey:'unchanged'})).notification.id,'immediate');
  assert.equal(sent.at(-1).reminderKey,'unchanged');
  await srv.createEventForPerson(tenantId,{accountId:'user-a'},{...booking,factKey:undefined});
  await srv.createEventForPerson(tenantId,{accountId:'user-a'},{...booking,factKey:undefined});
  assert.equal(rows.size,4,'identical text does not erase distinct facts without explicit ids');
  for (const v of [-1,0.5,'1',525601,null]) assert.throws(() => delay(v),/целым/);
});

test('worker does not claim future jobs, one replica processes a due job, journal receives actual id', async () => {
  const due = new Date('2026-12-21T13:00:00Z');
  const job = {id:'job',tenantId,audience:'CLIENT',eventType,attempts:0,payload:{}};
  const outcomes = [];
  let deliveries=0;
  let state='PENDING';
  const adapter = {
    $queryRaw: async (segments, ...params) => {
      const sql=segments.join('?');
      assert.match(sql,/FOR UPDATE SKIP LOCKED/);
      if (params[1]<due || state!=='PENDING') return [];
      state='PROCESSING'; job.attempts++;
      return [job];
    },
    $executeRaw: async (segments,...values) => {
      if (/SET "status" = \?/.test(segments.join('?'))) { state=values[0]; outcomes.push(values.slice(0,3)); }
      return 1;
    },
  };
  const dispatch = {deliverDelayed:async row => { deliveries++; return {notificationId:row.id}; }};
  const first=new Worker(adapter,dispatch), second=new Worker(adapter,dispatch);
  assert.equal((await first.scan(new Date(due.getTime()-1))).processed,0);
  await Promise.all([first.scan(due),second.scan(due)]);
  assert.equal(deliveries,1);
  assert.deepEqual(outcomes,[['PROCESSED','job',null]]);
});

test('optional paid tools scope notification catalog, reads and writes to resolved rights', async () => {
  let capabilities=[];
  const persisted=new Map(catalog.NOTIFICATION_EVENT_TYPES.map(type=>[type,false]));
  const service={
    catalog:()=>catalog.NOTIFICATION_EVENT_CATALOG,
    listPolicies:async(_tenant,types)=>types.map(eventType=>({eventType,enabled:persisted.get(eventType)})),
    getPolicy:async(_tenant,eventType)=>({eventType,enabled:persisted.get(eventType)}),
    savePolicy:async(_tenant,eventType,input)=>{persisted.set(eventType,input.enabled);return {eventType,enabled:input.enabled};},
    setAllEnabled:async(_tenant,enabled,types)=>{for(const type of types)persisted.set(type,enabled);return service.listPolicies(_tenant,types);},
  };
  const api=new Controller(service,{},undefined,{resolveTenantAccess:async tenant=>{assert.equal(tenant,tenantId);return {capabilities};}});
  const types=async()=>Array.from(await api.catalog(ownerReq),event=>event.type);
  for(const type of ['loyalty.changed','personal-account.changed','investment.participation']){
    assert.ok(!(await types()).includes(type));
    await assert.rejects(()=>api.routingPolicy(ownerReq,type),/Нет доступа/);
    await assert.rejects(()=>api.saveRouting(ownerReq,type,{enabled:true}),/Нет доступа/);
  }
  assert.ok((await types()).includes('booking.created'));
  capabilities=[{key:'finance.special.access',enabled:true}];
  assert.ok(!(await types()).includes('investment.participation'),'Loan access does not imply investment access');
  capabilities=[{key:'finance.investment.raise.access',enabled:true},{key:'loyalty.deposit.access',enabled:true},{key:'loyalty.personal_account.access',enabled:false}];
  assert.ok((await types()).includes('investment.participation'));
  assert.ok((await types()).includes('loyalty.changed'));
  assert.ok(!(await types()).includes('personal-account.changed'));
  await api.saveRouting(ownerReq,'investment.participation',{enabled:true});
  capabilities=[{key:'finance.investment.raise.access',enabled:false}];
  assert.ok(!(await types()).includes('investment.participation'));
  assert.ok(!(await api.routing(ownerReq)).some(row=>row.eventType==='investment.participation'));
  await api.setAllRouting(ownerReq,{enabled:false});
  assert.equal(persisted.get('investment.participation'),true,'Bulk cannot change inaccessible saved rules');
  capabilities=[{key:'finance.investment.raise.access',enabled:true}];
  assert.equal((await api.routingPolicy(ownerReq,'investment.participation')).enabled,true);
});
