import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';

test('External notification claims and uncertain delivery are durable across workers', {skip:process.env.TELEGRAM_RUNTIME_TEST!=='isolated-postgres'}, async()=>{
  const dbUrl=new URL(process.env.DATABASE_URL);
  assert.equal(dbUrl.hostname,'127.0.0.1');
  assert.equal(dbUrl.port,'54329');
  assert.equal(dbUrl.pathname,'/book_staging');
  const req=createRequire(new URL('../server/package.json',import.meta.url));
  const {PrismaService}=req('./dist/prisma.service.js');
  const {NotificationService}=req('./dist/notification/notification.service.js');
  const {TelegramBotService}=req('./dist/communication/telegram-bot.service.js');
  const {EmailChannelService}=req('./dist/communication/email-channel.service.js');
  const {ProfessionalEmailRejectedError,ProfessionalEmailService}=req('./dist/communication/professional-email.service.js');
  const pushSender=req('web-push');
  const originalPush=pushSender.sendNotification;
  const {WebPushService}=req('./dist/notification/web-push.service.js');
  const {NotificationDeliveryLogService}=req('./dist/notification/notification-delivery-log.service.js');
  const db=new PrismaService();
  const ids=[],accounts=[],clientAccounts=[], originalFetch=globalThis.fetch;
  try {
    const tenants=await Promise.all([db.tenant.create({data:{name:'Isolated Telegram owner'}}),db.tenant.create({data:{name:'Unrelated isolated owner'}})]);
    ids.push(...tenants.map(t=>t.id));
    const tenantId=ids[0],other=ids[1];
    const account=await db.platformAccount.create({data:{email:randomUUID()+'@example.invalid',passwordHash:'fixture'}});
    accounts.push(account.id);
    await db.membership.create({data:{tenantId,platformAccountId:account.id,role:'OWNER'}});
    const recipient=await db.account.create({data:{email:randomUUID()+'@example.invalid',phone:'+79990000001',passwordHash:'fixture'}});
    clientAccounts.push(recipient.id);
    const seed=async(id=tenantId, channel='TELEGRAM', recipientKey='fixture-chat',recipientAccountId=recipient.id)=>{
      const n=randomUUID(),d=randomUUID();
      await db.$executeRaw`INSERT INTO "Notification" ("id","tenantId","accountId","personPhone","type","purpose","title")
        VALUES (${n},${id},${recipientAccountId},'79990000001','booking.reminder','SERVICE','Fixture notification')`;
      await db.$executeRaw`INSERT INTO "NotificationDelivery" ("id","tenantId","notificationId","channel","recipientKey","status")
        VALUES (${d},${id},${n},${channel},${recipientKey},'created')`;
      return {id:d,notificationId:n};
    };
    const get=async(d)=>(await db.$queryRaw`SELECT "status","processingAt","sentAt","failedAt","error"
      FROM "NotificationDelivery" WHERE "id"=${d.id}`)[0];
    const results=[];
    let fallback=0;
    let mode='success';
    globalThis.fetch=async(url, init)=>{
      assert.equal(String(url),'https://api.telegram.org/botfixture-token/sendMessage');
      assert.equal(JSON.parse(init.body).chat_id,'fixture-chat');
      results.push(mode);
      if(mode==='timeout')throw Error('fixture network timeout');
      if(mode==='reject')return new Response(JSON.stringify({ok:false,error_code:403,description:'bot was blocked'}),{status:403});
      if(mode==='incomplete')return new Response('unconfirmed gateway response',{status:502});
      return new Response(JSON.stringify({ok:true,result:{message_id:123}}));
    };
    const worker=()=>{
      const notifications=new NotificationService(db,{}, {},new NotificationDeliveryLogService(db));
      notifications.telegramDeliveryEligibility=async()=>({allowed:true,reason:''});
      notifications.accountIdentity=async()=>({accountId:recipient.id,email:'fixture-chat',telegramId:'fixture-chat'});
      notifications.queueFallbackAfter=async()=>{fallback++;return [];};
      const bot=new TelegramBotService(db,{},notifications);
      bot.rowForTenant=async()=>({});
      bot.decryptToken=()=> 'fixture-token';
      bot.logger={log(){},warn(){},error(){}};
      return {notifications,bot};
    };
    const d=await seed();
    const unrelated=await seed(other),wrongChannel=await seed(tenantId,'EMAIL');
    const a=worker(),b=worker();
    assert.equal(await a.notifications.claimTelegramDelivery(other,d.id),false);
    assert.equal(await a.notifications.claimTelegramDelivery(tenantId,wrongChannel.id),false);
    let arrive=0, release;
    const barrier=new Promise(resolve=>release=resolve);
    for(const entry of [a,b]){
      const pending=entry.notifications.pendingTelegramDeliveries.bind(entry.notifications);
      entry.notifications.pendingTelegramDeliveries=async(...args)=>{
        const rows=await pending(...args);
        assert.equal(rows.some(row=>row.deliveryId===d.id),true);
        if(++arrive===2)release();
        await barrier; return rows;
      };
    }
    const race=await Promise.all([a.bot.dispatchTenant(tenantId),b.bot.dispatchTenant(tenantId)]);
    assert.equal(race.reduce((sum,row)=>sum+row.sent,0),1);
    assert.deepEqual(results,['success']);
    const sent=await get(d);
    assert.equal(sent.status,'sent');assert.ok(sent.sentAt);assert.ok(sent.processingAt);
    assert.equal((await get(unrelated)).status,'created');
    assert.equal((await get(wrongChannel)).status,'created');
    assert.equal(fallback,0);
    const reject=await seed(); mode='reject';
    await worker().bot.dispatchTenant(tenantId);
    assert.equal((await get(reject)).status,'failed'); assert.equal(fallback,1);
    const pending=await seed(); mode='timeout';
    await worker().bot.dispatchTenant(tenantId);
    assert.equal((await get(pending)).status,'unknown');
    assert.equal((await get(pending)).sentAt,null);assert.equal((await get(pending)).failedAt,null);
    assert.equal(fallback,1);
    const incomplete=await seed(); mode='incomplete';
    await worker().bot.dispatchTenant(tenantId);
    assert.equal((await get(incomplete)).status,'unknown');
    const storedFail=await seed(); mode='success';
    const c=worker();
    c.notifications.markTelegramSent=async()=>{throw Error('fixture database fault after provider accepted')};
    await c.bot.dispatchTenant(tenantId);
    assert.equal((await get(storedFail)).status,'processing');
    const before=results.length;
    await worker().bot.dispatchTenant(tenantId);
    assert.equal((await get(storedFail)).status,'processing');
    assert.equal(results.length,before);
    // Simulate process death longer than the 10s provider request and safe 2m claim window.
    await db.$executeRaw`UPDATE "NotificationDelivery" SET "processingAt"=CURRENT_TIMESTAMP-INTERVAL '3 minutes' WHERE "id"=${storedFail.id}`;
    await worker().bot.dispatchTenant(tenantId);
    assert.equal((await get(storedFail)).status,'unknown');
    assert.equal(results.length,before); assert.equal(fallback,1);
    assert.equal(await worker().notifications.markTelegramFailed(tenantId,d.id,'late unrelated worker'),null);
    assert.equal((await get(d)).status,'sent');
    const log=new NotificationDeliveryLogService(db);
    const unknown=await log.list(tenantId,account.id,{channel:'TELEGRAM',status:'unknown',limit:100});
    assert.deepEqual(new Set(unknown.items.map(row=>row.id)),new Set([pending,incomplete,storedFail].map(row=>'n:'+row.notificationId)));
    for(const row of unknown.items)assert.equal(row.deliveries[0].reason,'Нет подтверждения результата отправки');
    console.log('PASS: PostgreSQL Telegram single external attempt, exact terminal status, explicit rejection, uncertain timeout, stale claim and no replay');
    // Verify actual SMTP adapter distinguishes a negative acknowledgement from no acknowledgement.
    const smtp=new ProfessionalEmailService(db);
    smtp.rowForTenant=async()=>({status:'active',email:'sender@example.invalid',provider:'yandex'});
    smtp.configurationReady=()=>true;smtp.accessToken=async()=> 'synthetic';
    smtp.logger={log(){},warn(){},error(){}};
    const input={to:'fixture@example.invalid',subject:'Fixture',html:'fixture'};
    smtp.yandexTransport=()=>({sendMail:async()=>{throw Object.assign(Error('negative SMTP reply'),{responseCode:550})}});
    await assert.rejects(()=>smtp.send(tenantId,input),ProfessionalEmailRejectedError);
    smtp.yandexTransport=()=>({sendMail:async()=>{throw Error('connection lost after DATA')}});
    await assert.rejects(()=>smtp.send(tenantId,input),error=>!(error instanceof ProfessionalEmailRejectedError));
    smtp.yandexTransport=()=>({sendMail:async()=>({messageId:'synthetic-message',accepted:[input.to],rejected:[]})});
    assert.equal((await smtp.send(tenantId,input)).messageId,'synthetic-message');
    // The existing Professional mail channel has the same durable claim, without touching
    // the separate owner-service Postbox outbox. Both workers read the same actual DB row.
    const mailEvents=[];let mailMode='success';
    const mailWorker=()=>{
      const notifications=worker().notifications;
      notifications.emailDeliveryEligibility=async()=>({allowed:true,reason:''});
      const mail=new EmailChannelService(db,{}, {},notifications,{
        send:async(_tenant,request)=>{
          mailEvents.push(mailMode);
          assert.equal(request.to,'fixture-chat');
          if(mailMode==='reject')throw new ProfessionalEmailRejectedError('Explicit SMTP rejection');
          if(mailMode==='uncertain')throw Error('fixture connection lost after submission');
          return {messageId:'synthetic accepted'};
        },
      });
      mail.logger={log(){},warn(){},error(){}};
      mail.pendingTenantIds=async()=>[tenantId];
      return {notifications,mail};
    };
    let mailArrive=0,mailRelease;
    const mailBarrier=new Promise(resolve=>mailRelease=resolve);
    const mailA=mailWorker(),mailB=mailWorker();
    for(const entry of [mailA,mailB]){
      const pending=entry.notifications.pendingEmailDeliveries.bind(entry.notifications);
      entry.notifications.pendingEmailDeliveries=async(...args)=>{
        const rows=await pending(...args);
        assert.equal(rows.some(row=>row.deliveryId===wrongChannel.id),true);
        if(++mailArrive===2)mailRelease();
        await mailBarrier;return rows;
      };
    }
    const mailRace=await Promise.all([mailA.mail.dispatchPendingNotifications(),mailB.mail.dispatchPendingNotifications()]);
    assert.equal(mailRace.reduce((sum,row)=>sum+row.sent,0),1);
    assert.deepEqual(mailEvents,['success']);assert.equal((await get(wrongChannel)).status,'sent');
    const mailReject=await seed(tenantId,'EMAIL');mailMode='reject';
    await mailWorker().mail.dispatchPendingNotifications();
    assert.equal((await get(mailReject)).status,'failed');assert.equal(fallback,2);
    const mailUnknown=await seed(tenantId,'EMAIL');mailMode='uncertain';
    await mailWorker().mail.dispatchPendingNotifications();
    assert.equal((await get(mailUnknown)).status,'unknown');assert.equal(fallback,2);
    const mailLost=await seed(tenantId,'EMAIL');mailMode='success';
    const lost=mailWorker();lost.notifications.markEmailSent=async()=>{throw Error('fixture lost DB acknowledgement')};
    await lost.mail.dispatchPendingNotifications();
    assert.equal((await get(mailLost)).status,'processing');
    const mailBefore=mailEvents.length;
    await db.$executeRaw`UPDATE "NotificationDelivery" SET "processingAt"=CURRENT_TIMESTAMP-INTERVAL '3 minutes' WHERE "id"=${mailLost.id}`;
    await mailWorker().mail.dispatchPendingNotifications();
    assert.equal((await get(mailLost)).status,'unknown');assert.equal(mailEvents.length,mailBefore);
    // Each distinct Push endpoint is an intentional independent delivery; two
    // replicas must each claim a row atomically, never repeat the same endpoint.
    const pushAccount=await db.account.create({data:{email:randomUUID()+'@example.invalid',passwordHash:'fixture'}});
    clientAccounts.push(pushAccount.id);
    const endpoint1='https://push.invalid/'+randomUUID(),endpoint2='https://push.invalid/'+randomUUID();
    for(const endpoint of [endpoint1,endpoint2])await db.$executeRaw`INSERT INTO "WebPushSubscription"
      ("id","accountId","endpoint","p256dh","auth","userAgent","createdAt","updatedAt")
      VALUES (${randomUUID()},${pushAccount.id},${endpoint},'fixture','fixture','fixture',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)`;
    const pushOne=await seed(tenantId,'PUSH',endpoint1,pushAccount.id),pushTwo={id:randomUUID(),notificationId:pushOne.notificationId};
    await db.$executeRaw`INSERT INTO "NotificationDelivery" ("id","tenantId","notificationId","channel","recipientKey","status")
      VALUES (${pushTwo.id},${tenantId},${pushOne.notificationId},'PUSH',${endpoint2},'created')`;
    const pushEvents=[];let pushMode='success';
    pushSender.sendNotification=async(subscription)=>{
      pushEvents.push(subscription.endpoint);
      if(pushMode==='reject')throw Object.assign(Error('Gone'),{statusCode:410});
      if(pushMode==='uncertain')throw Error('fixture network timeout');
      return {statusCode:201};
    };
    const pushWorker=(proxy=db)=>{
      const svc=new WebPushService(proxy);
      svc.vapid=()=>({enabled:true});svc.configureSender=()=>{};
      svc.globalUnreadCount=async()=>0;svc.targetUrl=()=>'/';svc.logger={log(){},warn(){},error(){}};
      return svc;
    };
    let pushArrive=0,pushRelease;const pushBarrier=new Promise(resolve=>pushRelease=resolve);
    const proxy=new Proxy(db,{get(target,key){
      if(key==='$queryRaw')return async(...args)=>{
        const result=await target.$queryRaw(...args);
        if(String(args[0]).includes('JOIN "WebPushSubscription"')){
          if(++pushArrive===2)pushRelease();await pushBarrier;
        }
        return result;
      };
      const v=target[key];return typeof v==='function'?v.bind(target):v;
    }});
    const pushRace=await Promise.all([pushWorker(proxy).dispatchNotification(tenantId,pushOne.notificationId),pushWorker(proxy).dispatchNotification(tenantId,pushOne.notificationId)]);
    assert.equal(pushRace.reduce((sum,row)=>sum+row.sent,0),2);
    assert.deepEqual([...pushEvents].sort(),[endpoint1,endpoint2].sort());
    assert.equal((await get(pushOne)).status,'sent');assert.equal((await get(pushTwo)).status,'sent');
    const pushUnknown=await seed(tenantId,'PUSH',endpoint1,pushAccount.id);pushMode='uncertain';
    await pushWorker().dispatchNotification(tenantId,pushUnknown.notificationId);
    assert.equal((await get(pushUnknown)).status,'unknown');
    const pushLost=await seed(tenantId,'PUSH',endpoint1,pushAccount.id);pushMode='success';
    const pushLostWorker=pushWorker();pushLostWorker.markSent=async()=>{throw Error('fixture lost DB acknowledgement')};
    await pushLostWorker.dispatchNotification(tenantId,pushLost.notificationId);
    assert.equal((await get(pushLost)).status,'processing');
    await db.$executeRaw`UPDATE "NotificationDelivery" SET "processingAt"=CURRENT_TIMESTAMP-INTERVAL '3 minutes' WHERE "id"=${pushLost.id}`;
    const stalePush=await log.list(tenantId,account.id,{channel:'PUSH',status:'unknown',limit:100});
    assert.ok(stalePush.items.some(row=>row.id==='n:'+pushLost.notificationId && row.deliveries[0].reason==='Нет подтверждения результата отправки'));
    const pushBefore=pushEvents.length;
    await pushWorker().dispatchNotification(tenantId,pushLost.notificationId);
    assert.equal((await get(pushLost)).status,'unknown');assert.equal(pushEvents.length,pushBefore);
    pushMode='reject';const pushReject=await seed(tenantId,'PUSH',endpoint2,pushAccount.id);
    await pushWorker().dispatchNotification(tenantId,pushReject.notificationId);
    assert.equal((await get(pushReject)).status,'failed');
    const reassigned=await seed(tenantId,'PUSH',endpoint1,pushAccount.id);
    await db.$executeRaw`UPDATE "WebPushSubscription" SET "accountId"=${recipient.id} WHERE endpoint=${endpoint1}`;
    const beforeReassigned=pushEvents.length;
    await pushWorker().dispatchNotification(tenantId,reassigned.notificationId);
    assert.equal(pushEvents.length,beforeReassigned);
    assert.equal((await get(reassigned)).status,'skipped');assert.equal((await get(reassigned)).error,'RECIPIENT_CHANGED');
    await db.$executeRaw`UPDATE "WebPushSubscription" SET "accountId"=${pushAccount.id} WHERE endpoint=${endpoint1}`;
    const staleMail=await seed(tenantId,'EMAIL');
    const beforeMailStale=mailEvents.length;
    const staleMailWorker=mailWorker();
    staleMailWorker.notifications.emailDeliveryEligibility=async()=>({allowed:false,reason:'RECIPIENT_CHANGED'});
    await staleMailWorker.mail.dispatchPendingNotifications();
    assert.equal(mailEvents.length,beforeMailStale);assert.equal((await get(staleMail)).status,'skipped');assert.equal((await get(staleMail)).error,'RECIPIENT_CHANGED');
    const staleTelegram=await seed(tenantId);
    const beforeTelegramStale=results.length;
    const staleTelegramWorker=worker();
    staleTelegramWorker.notifications.telegramDeliveryEligibility=async()=>({allowed:false,reason:'RECIPIENT_CHANGED'});
    await staleTelegramWorker.bot.dispatchTenant(tenantId);
    assert.equal(results.length,beforeTelegramStale);assert.equal((await get(staleTelegram)).status,'skipped');
    assert.equal((await get(staleTelegram)).error,'RECIPIENT_CHANGED');
    const remaining=await db.$queryRaw`SELECT endpoint FROM "WebPushSubscription" WHERE "accountId"=${pushAccount.id}`;
    assert.deepEqual(remaining.map(row=>row.endpoint),[endpoint1]);
    console.log('PASS: PostgreSQL Email and Push distinct endpoint single claims, definitive rejects, uncertain sends, worker crash/stale state and no replay');

  } finally {
    globalThis.fetch=originalFetch;
    pushSender.sendNotification=originalPush;
    if(ids.length)await db.tenant.deleteMany({where:{id:{in:ids}}});
    if(accounts.length)await db.platformAccount.deleteMany({where:{id:{in:accounts}}});
    if(clientAccounts.length)await db.account.deleteMany({where:{id:{in:clientAccounts}}});
    await db.$disconnect();
  }
});
