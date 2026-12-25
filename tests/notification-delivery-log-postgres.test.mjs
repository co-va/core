import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';

const fixture = process.env.NOTIFICATION_DELIVERY_TEST === 'isolated-postgres';

test('authenticated Professional table returns tenant-scoped delivery facts over HTTP', {skip:!fixture},async () => {
  const dbUrl = new URL(process.env.DATABASE_URL);
  assert.equal(dbUrl.hostname,'127.0.0.1');
  assert.equal(dbUrl.port,'54329');
  assert.equal(dbUrl.pathname,'/book_staging');
  const req = createRequire(new URL('../server/package.json', import.meta.url));
  const {PrismaService} = req('./dist/prisma.service.js');
  const {NotificationDeliveryLogService} = req('./dist/notification/notification-delivery-log.service.js');
  const {NotificationController} = req('./dist/notification/notification.controller.js');
  const {NotificationEventService} = req('./dist/notification/notification-event.service.js');
  const {SaasAccessService} = req('./dist/saas-access/saas-access.service.js');
  const {ProfessionalServiceNoticeService} = req('./dist/notification/professional-service-notice.service.js');
  const {JwtAuthGuard} = req('./dist/auth/jwt-auth.guard.js');
  const {Module} = req('@nestjs/common');
  const {NestFactory} = req('@nestjs/core');
  const {JwtModule, JwtService} = req('@nestjs/jwt');
  class FixtureApp {}
  Module({
    imports:[JwtModule.register({secret:randomUUID()})], controllers:[NotificationController],
    providers:[PrismaService, JwtAuthGuard, NotificationDeliveryLogService, SaasAccessService,
      {provide:NotificationEventService,useValue:{}},{provide:ProfessionalServiceNoticeService,useValue:{}}],
  })(FixtureApp);
  const api = await NestFactory.create(FixtureApp,{logger:false,abortOnError:false});
  const tenantIds = [], accountIds = [];
  try {
    await api.listen(0,'127.0.0.1');
    const db = api.get(PrismaService), jwt = api.get(JwtService);
    const seed = async (label, status, channel, address, time) => {
      const t = await db.tenant.create({data:{name:'Delivery table test ' + randomUUID()}});
      tenantIds.push(t.id);
      const account = await db.platformAccount.create({data:{email:randomUUID()+'@example.invalid',passwordHash:'fixture'}});
      accountIds.push(account.id);
      await db.membership.create({data:{tenantId:t.id,platformAccountId:account.id,role:'OWNER'}});
      await db.person.create({data:{tenantId:t.id,key:'client',data:{name:label,phones:['+7 (999) 555-01-01','8 (999) 555-01-02']}}});
      const n = randomUUID();
      await db.$executeRaw`INSERT INTO "Notification" ("id","tenantId","personPhone","type","purpose","title","createdAt") VALUES
        (${n},${t.id},'79995550102','booking.reminder','SERVICE','Напоминание о записи',${time})`;
      await db.$executeRaw`INSERT INTO "NotificationDelivery" ("id","tenantId","notificationId","channel","recipientKey","status","createdAt","sentAt","deliveredAt","error") VALUES
        (${randomUUID()},${t.id},${n},${channel},${address},${status},${time},${time},NULL,'')`;
      return {id:t.id, accountId:account.id, notificationId:n};
    };
    const time = new Date('2026-12-21T11:24:00.193Z');
    const own = await seed('Вера','sent','PUSH','https://push.invalid/secret',time);
    const other = await seed('Чужая карточка','sent','EMAIL','unrelated@example.invalid',time);
    const service = api.get(NotificationDeliveryLogService);
    await service.recordSkipped(own.id, {eventType:'finance.payment', personKey:'client', reason:'EVENT_DISABLED', dedupKey:'test-1'});
    await service.recordSkipped(own.id, {eventType:'finance.payment', personKey:'client', reason:'EVENT_DISABLED', dedupKey:'test-1'});
    const url = await api.getUrl() + '/notifications/delivery-log';
    const token = (t, a) => jwt.signAsync({sub:a,tenantId:t,role:'OWNER'});
    const headers = {authorization:'Bearer '+await token(own.id,own.accountId)};
    assert.equal((await fetch(url)).status,401);
    const falseOwner = {authorization:'Bearer '+await token(own.id,other.accountId)};
    assert.equal((await fetch(url,{headers:falseOwner})).status,403);
    const first = await fetch(url+'?limit=1&q='+encodeURIComponent('Вера'),{headers});
    assert.equal(first.status,200,await (first.ok?Promise.resolve(''):first.clone().text()));
    const a = await first.json();
    assert.equal(a.items[0].status,'skipped');
    assert.match(a.items[0].reason,/выключен/);
    const b = await (await fetch(url+'?limit=1&cursor='+a.nextCursor,{headers})).json();
    assert.equal(b.items.length,1);
    assert.equal(b.items[0].status,'sent');
    assert.equal(b.items[0].deliveredAt,null);
    assert.equal(b.items[0].recipientName,'Вера');
    assert.equal(b.items[0].recipientResolved,true);
    assert.equal(b.items[0].recipientPhone,'••• 0102');
    assert.equal(b.items[0].recipientContact,'+79995550102');
    const exactPhone = await (await fetch(url+'?q='+encodeURIComponent('+7 (999) 555-01-02')+'&status=sent',{headers})).json();
    assert.equal(exactPhone.items[0].recipientName,'Вера');
    const dbDuplicate = await db.person.create({data:{tenantId:own.id,key:'duplicate',data:{name:'Другой клиент',phones:['+79995550102']}}});
    const ambiguous = await (await fetch(url+'?status=sent',{headers})).json();
    assert.equal(ambiguous.items[0].recipientName,'••• 0102');
    assert.equal(ambiguous.items[0].recipientResolved,false);
    await db.ueiState.create({data:{tenantId:own.id,data:{relations:{'person:client':'A001','person:duplicate':'A001'},entities:{A001:{owner:{type:'person',id:'client'},members:['person:client','person:duplicate']}}}}});
    await db.$executeRaw`UPDATE "Notification" SET "uei"='A001' WHERE "tenantId"=${own.id}`;
    const linked = await (await fetch(url+'?status=sent',{headers})).json();
    assert.equal(linked.items[0].recipientName,'Вера');
    assert.equal(linked.items[0].recipientResolved,true);
    assert.equal(linked.items[0].recipientCode,'A001');
    const byCode=await (await fetch(url+'?q=A001&status=sent',{headers})).json();
    assert.equal(byCode.items[0].recipientName,'Вера');
    await db.$executeRaw`UPDATE "Notification" SET "uei"='' WHERE "tenantId"=${own.id}`;
    await db.ueiState.delete({where:{tenantId:own.id}});
    await db.person.delete({where:{id:dbDuplicate.id}});
    assert.equal(b.nextCursor,null);
    assert.doesNotMatch(JSON.stringify(b),/secret|Чужая карточка|unrelated/);
    assert.deepEqual((await (await fetch(url+'?status=delivered',{headers})).json()).items,[]);
    const oldestFirst=await (await fetch(url+'?sort=oldest&limit=1',{headers})).json();
    assert.equal(oldestFirst.items[0].id,b.items[0].id);
    assert.ok(oldestFirst.nextCursor);
    const oldestNext=await (await fetch(url+'?sort=oldest&limit=1&cursor='+oldestFirst.nextCursor,{headers})).json();
    assert.equal(oldestNext.items[0].id,a.items[0].id);
    assert.equal(oldestNext.nextCursor,null);
    assert.equal((await fetch(url+'?sort=invalid',{headers})).status,400);
    const jobId=randomUUID();
    const later=new Date(Date.now()+3600_000);
    await db.$executeRaw`INSERT INTO "NotificationDelayedEventOutbox"
      ("id","tenantId","dedupeKey","audience","eventType","entityType","entityId","personKey","payload","scheduledFor","nextAttemptAt")
      VALUES (${jobId},${own.id},${'test:'+jobId},'CLIENT','finance.refund','finance','refund-a','client','{}'::jsonb,${later},${later})`;
    const pending = await (await fetch(url+'?status=pending',{headers})).json();
    assert.equal(pending.items.length,1);
    assert.equal(pending.items[0].eventType,'finance.refund');
    assert.equal(pending.items[0].recipientName,'Вера');
    assert.equal(pending.items[0].sentAt,null);
    assert.equal(new Date(pending.items[0].scheduledAt).getTime(),later.getTime());
    await db.$executeRaw`INSERT INTO "NotificationDelivery" ("id","tenantId","notificationId","channel","recipientKey","status","createdAt","sentAt","error") VALUES
      (${randomUUID()},${own.id},${own.notificationId},'EMAIL','daria@example.invalid','sent',${time},${time},'')`;
    const email = await (await fetch(url+'?q='+encodeURIComponent('daria@'),{headers})).json();
    assert.equal(email.items.length,1);
    assert.equal(email.items[0].recipientContact,'daria@example.invalid');
    assert.equal(email.items[0].id,'n:'+own.notificationId);
    assert.deepEqual(new Set(email.items[0].channels),new Set(['PUSH','EMAIL']));
    assert.equal(email.items[0].deliveries.length,2);
    // Same notification, several distinct delivery facts, including another push endpoint.
    await db.$executeRaw`INSERT INTO "NotificationDelivery" ("id","tenantId","notificationId","channel","recipientKey","status","createdAt","failedAt","error") VALUES
      (${randomUUID()},${own.id},${own.notificationId},'PUSH','https://push.invalid/secret-2','failed',${time},${time},'raw secret')`;
    await db.$executeRaw`INSERT INTO "NotificationDelivery" ("id","tenantId","notificationId","channel","recipientKey","status","createdAt","deliveredAt","error") VALUES
      (${randomUUID()},${own.id},${own.notificationId},'IN_APP','79995550102','delivered',${time},${time},'')`;
    // A report date is notification formation, even if delivery occurs the following day.
    const deliveredNextDay=new Date('2026-12-22T11:24:00.193Z');
    await db.$executeRaw`UPDATE "NotificationDelivery" SET "deliveredAt"=${deliveredNextDay} WHERE "notificationId"=${own.notificationId} AND "channel"='IN_APP'`;
    const group = await (await fetch(url+'?channel=PUSH&status=failed',{headers})).json();
    assert.equal(group.items.length,1);
    assert.equal(group.items[0].id,'n:'+own.notificationId);
    assert.equal(group.items[0].status,'mixed');
    assert.equal(group.items[0].deliveries.length,4);
    assert.equal(group.items[0].deliveries.find(d=>d.status==='failed').failedAt,time.toISOString());
    assert.equal(group.items[0].deliveries.find(d=>d.channel==='IN_APP').status,'delivered');
    const onCreated = await (await fetch(url+'?channel=IN_APP&status=delivered&dateFrom=2026-12-21T00:00:00.000Z&dateTo=2026-12-22T00:00:00.000Z',{headers})).json();
    assert.deepEqual(onCreated.items.map(row=>row.id),['n:'+own.notificationId]);
    assert.equal(onCreated.items[0].createdAt,time.toISOString());
    assert.equal(onCreated.items[0].deliveries.find(d=>d.channel==='IN_APP').deliveredAt,deliveredNextDay.toISOString());
    const onDelivered = await (await fetch(url+'?channel=IN_APP&status=delivered&dateFrom=2026-12-22T00:00:00.000Z&dateTo=2026-12-23T00:00:00.000Z',{headers})).json();
    assert.deepEqual(onDelivered.items,[]);
    assert.doesNotMatch(JSON.stringify(group),/secret|push\\.invalid/);
    // Free search addresses the notification as a whole; channel/status still
    // must describe the same delivery fact, not different channels.
    const emailSearchPushFailed=await (await fetch(url+'?q='+encodeURIComponent('daria@')+'&channel=PUSH&status=failed',{headers})).json();
    assert.deepEqual(emailSearchPushFailed.items.map(row=>row.id),['n:'+own.notificationId]);
    assert.equal(emailSearchPushFailed.items[0].deliveries.length,4);
    const unrelatedSearchPushFailed=await (await fetch(url+'?q='+encodeURIComponent('unrelated@')+'&channel=PUSH&status=failed',{headers})).json();
    assert.deepEqual(unrelatedSearchPushFailed.items,[]);
    const emailSearchWrongCombination=await (await fetch(url+'?q='+encodeURIComponent('daria@')+'&channel=EMAIL&status=failed',{headers})).json();
    assert.deepEqual(emailSearchWrongCombination.items,[]);
    const wrongCombination=await (await fetch(url+'?channel=EMAIL&status=failed',{headers})).json();
    assert.equal(wrongCombination.items.length,0);
    // Identical title, recipient and timestamp do not imply the same notification.
    const distinct=randomUUID();
    await db.$executeRaw`INSERT INTO "Notification" ("id","tenantId","personPhone","type","purpose","title","createdAt") VALUES
      (${distinct},${own.id},'79995550102','booking.reminder','SERVICE','Напоминание о записи',${time})`;
    await db.$executeRaw`INSERT INTO "NotificationDelivery" ("id","tenantId","notificationId","channel","recipientKey","status","createdAt","sentAt","error") VALUES
      (${randomUUID()},${own.id},${distinct},'PUSH','https://push.invalid/secret-3','sent',${time},${time},'')`;
    const firstGroup=await (await fetch(url+'?q='+encodeURIComponent('Вера')+'&channel=PUSH&limit=1',{headers})).json();
    const nextGroup=await (await fetch(url+'?q='+encodeURIComponent('Вера')+'&channel=PUSH&limit=1&cursor='+firstGroup.nextCursor,{headers})).json();
    assert.deepEqual(new Set([firstGroup.items[0].id,nextGroup.items[0].id]),new Set(['n:'+own.notificationId,'n:'+distinct]));
    assert.equal(nextGroup.nextCursor,null);
    assert.doesNotMatch(JSON.stringify(email),/unrelated|secret/);
    const params=new URLSearchParams({client:'Вера',eventType:'booking.reminder',dateFrom:'2026-12-21T11:24:00.000Z',dateTo:'2026-12-21T11:25:00.000Z',channel:'PUSH',status:'failed'});
    const filter=async p=>(await (await fetch(url+'?'+p,{headers})).json()).items;
    const filtered=await filter(params);
    assert.deepEqual(filtered.map(r=>r.id),['n:'+own.notificationId]);
    assert.equal(filtered[0].deliveries.length,4);
    for(const [name,value] of [['client','Чужая карточка'],['eventType','finance.payment'],['dateFrom','2026-12-21T11:24:01.000Z'],['dateTo','2026-12-21T11:24:00.100Z'],['channel','EMAIL']]){
      const other=new URLSearchParams(params);other.set(name,value);
      assert.deepEqual(await filter(other),[],name);
    }
    const byEmail=new URLSearchParams(params);byEmail.set('client','daria@example.invalid');
    assert.deepEqual((await filter(byEmail)).map(row=>row.id),['n:'+own.notificationId]);
    const invalid=await fetch(url+'?dateFrom=invalid',{headers});
    assert.equal(invalid.status,400);
    const nonexistent = await fetch(url+'?cursor=garbage',{headers});
    assert.equal(nonexistent.status,400);
  } finally {
    const db = api.get(PrismaService);
    for (const id of tenantIds) await db.tenant.delete({where:{id}});
    for (const id of accountIds) await db.platformAccount.delete({where:{id}});
    await api.close();
  }
});

test('User reads only the selected tenant record, even when both share one record ID',{skip:!fixture},async()=>{
  const dbUrl=new URL(process.env.DATABASE_URL);
  assert.equal(dbUrl.hostname,'127.0.0.1');
  assert.equal(dbUrl.port,'54329');
  assert.equal(dbUrl.pathname,'/book_staging');
  const req=createRequire(new URL('../server/package.json',import.meta.url));
  const {PrismaService}=req('./dist/prisma.service.js');
  const {AccountApiUnreadController}=req('./dist/account-unread/account-unread.controller.js');
  const {AccountUnreadService}=req('./dist/account-unread/account-unread.service.js');
  const {AccountGuard}=req('./dist/account/account.guard.js');
  const {Module}=req('@nestjs/common'),{NestFactory}=req('@nestjs/core'),{JwtModule,JwtService}=req('@nestjs/jwt');
  class FixtureApp {}
  Module({imports:[JwtModule.register({secret:randomUUID()})],controllers:[AccountApiUnreadController],
    providers:[PrismaService,AccountGuard,AccountUnreadService]})(FixtureApp);
  const api=await NestFactory.create(FixtureApp,{logger:false,abortOnError:false});
  const tenants=[];
  let account;
  try {
    await api.listen(0,'127.0.0.1');
    const db=api.get(PrismaService),jwt=api.get(JwtService);
    const phone='799'+String(parseInt(randomUUID().slice(0,8),16)%100000000).padStart(8,'0');
    account=await db.account.create({data:{email:randomUUID()+'@example.invalid',phone:'+'+phone,passwordHash:'fixture'}});
    await db.accountContact.create({data:{accountId:account.id,type:'PHONE',value:phone,isPrimary:true}});
    const seed=async(link=true)=>{
      const t=await db.tenant.create({data:{name:'Unread test '+randomUUID()}});
      tenants.push(t.id);
      if(link)await db.accountTenantLink.create({data:{tenantId:t.id,accountId:account.id}});
      return t.id;
    };
    const x=await seed(),y=await seed(),foreign=await seed(false);
    const shared=randomUUID(),unique=randomUUID();
    const notice=async(tenantId,recordId)=>{
      const id=randomUUID(),createdAt=new Date();
      await db.$executeRaw`INSERT INTO "Notification" ("id","tenantId","accountId","personPhone","type","purpose","title","entityType","entityId","createdAt")
        VALUES (${id},${tenantId},${account.id},${phone},'booking.reminder','SERVICE','Fixture','record',${recordId},${createdAt})`;
      await db.$executeRaw`INSERT INTO "NotificationDelivery" ("id","tenantId","notificationId","channel","recipientKey","status","createdAt","sentAt","error")
        VALUES (${randomUUID()},${tenantId},${id},'IN_APP',${phone},'sent',${createdAt},${createdAt},'')`;
      return id;
    };
    const recordWithoutNotice=randomUUID();
    const nx=await notice(x,shared),ny=await notice(y,shared),nf=await notice(foreign,shared),nu=await notice(y,unique);
    const nr=await notice(y,recordWithoutNotice);
    await db.record.create({data:{tenantId:x,recordId:recordWithoutNotice,data:{id:recordWithoutNotice}}});
    const url=await api.getUrl()+'/account/service-unseen';
    const headers={'Content-Type':'application/json',authorization:'Bearer '+await jwt.signAsync({sub:account.id,kind:'account'})};
    async function seen(data){
      const response=await fetch(url+'/seen',{method:'POST',headers,body:JSON.stringify(data)});
      assert.equal(response.status,201,await (response.ok?Promise.resolve(''):response.clone().text()));
      const result=await response.json();
      if(data.tenantId)assert.equal(result.tenantId,data.tenantId);
      assert.deepEqual(result.recordIds,data.recordIds);
      return result.seen;
    }
    const unread=async()=>new Set((await (await fetch(url,{headers})).json()).items.map(row=>row.id));
    assert.deepEqual(await unread(),new Set([nx,ny,nu,nr]));
    assert.equal(await seen({recordIds:[shared]}),0);
    assert.equal(await seen({tenantId:x,recordIds:[shared]}),1);
    assert.deepEqual(await unread(),new Set([ny,nu,nr]));
    assert.equal(await seen({recordIds:[shared]}),0);
    assert.equal((await fetch(url+'/seen',{method:'POST',headers,body:JSON.stringify({tenantId:foreign,recordIds:[shared]})})).status,403);
    assert.equal(await seen({recordIds:[unique]}),1);
    assert.equal(await seen({recordIds:[recordWithoutNotice]}),0);
    assert.equal(await seen({tenantId:y,recordIds:[recordWithoutNotice]}),1);
    assert.equal(await seen({tenantId:y,recordIds:[shared]}),1);
    assert.deepEqual(await unread(),new Set());
    const otherDelivery=await db.$queryRaw`SELECT "readAt" FROM "NotificationDelivery" WHERE "notificationId"=${nf}`;
    assert.equal(otherDelivery[0].readAt,null);
  } finally{
    const db=api.get(PrismaService);
    await db.tenant.deleteMany({where:{id:{in:tenants}}});
    if(account)await db.account.delete({where:{id:account.id}});
    await api.close();
  }
});

test('definite pre-SMTP configuration failure does not consume email verification resend cooldown',{skip:!fixture},async()=>{
  const dbUrl=new URL(process.env.DATABASE_URL);
  assert.equal(dbUrl.hostname,'127.0.0.1');
  assert.equal(dbUrl.port,'54329');
  assert.equal(dbUrl.pathname,'/book_staging');
  const req=createRequire(new URL('../server/package.json',import.meta.url));
  const {PrismaService}=req('./dist/prisma.service.js');
  const {EmailVerificationService}=req('./dist/email-verification/email-verification.service.js');
  const {TransactionalEmailService}=req('./dist/transactional-email/transactional-email.service.js');
  const {BadGatewayException}=req('@nestjs/common');
  const db=new PrismaService();
  const accounts=[],platformAccounts=[];
  const oldProvider=process.env.TRANSACTIONAL_EMAIL_PROVIDER;
  try{
    // Exercise actual known pre-SMTP exception, without any real external mail.
    process.env.TRANSACTIONAL_EMAIL_PROVIDER='isolated-unsupported-provider';
    const unavailable=new EmailVerificationService(db,new TransactionalEmailService());
    const delivered=[];
    const fakeSuccess=new EmailVerificationService(db,{send:async(data)=>{delivered.push(data.to);return {messageId:'fixture'};}});
    const uncertain=new EmailVerificationService(db,{send:async()=>{throw new BadGatewayException('Isolated uncertain SMTP result');}});
    for(const kind of ['ACCOUNT','PLATFORM']){
      const create=async()=>{
        const model=kind==='ACCOUNT'?db.account:db.platformAccount;
        const row=await model.create({data:{email:randomUUID()+'@example.invalid',passwordHash:'fixture'}});
        (kind==='ACCOUNT'?accounts:platformAccounts).push(row.id);
        return row;
      };
      const request=(service,id)=>kind==='ACCOUNT'?service.requestAccount(id):service.requestPlatform(id);
      const ticketCount=async(id)=>(await db.$queryRaw`SELECT COUNT(*)::int AS count FROM "EmailVerificationTicket"
        WHERE "subjectKind"=${kind} AND ("accountId"=${id} OR "platformAccountId"=${id}) AND "usedAt" IS NULL`)[0].count;
      const definite=await create();
      await assert.rejects(()=>request(unavailable,definite.id),/Неподдерживаемый провайдер/);
      assert.equal(await ticketCount(definite.id),0);
      assert.deepEqual(await request(fakeSuccess,definite.id),{accepted:true,sent:true,throttled:false});
      assert.equal(delivered.at(-1),definite.email);
      assert.equal(await ticketCount(definite.id),1);
      assert.deepEqual(await request(fakeSuccess,definite.id),{accepted:true,sent:false,throttled:true});
      const maybeSent=await create();
      await assert.rejects(()=>request(uncertain,maybeSent.id),/uncertain SMTP/);
      assert.equal(await ticketCount(maybeSent.id),1);
      assert.deepEqual(await request(fakeSuccess,maybeSent.id),{accepted:true,sent:false,throttled:true});
    }
    assert.equal(delivered.length,2);
  }finally{
    if(oldProvider===undefined)delete process.env.TRANSACTIONAL_EMAIL_PROVIDER;
    else process.env.TRANSACTIONAL_EMAIL_PROVIDER=oldProvider;
    if(accounts.length){
      await db.$executeRaw`DELETE FROM "EmailVerificationTicket" WHERE "accountId"=ANY(${accounts}::text[])`;
      await db.account.deleteMany({where:{id:{in:accounts}}});
    }
    if(platformAccounts.length){
      await db.$executeRaw`DELETE FROM "EmailVerificationTicket" WHERE "platformAccountId"=ANY(${platformAccounts}::text[])`;
      await db.platformAccount.deleteMany({where:{id:{in:platformAccounts}}});
    }
    await db.$disconnect();
  }
});
