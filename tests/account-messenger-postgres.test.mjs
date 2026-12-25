import test from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {randomUUID} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {execFileSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {performance} from 'node:perf_hooks';

test('User and Professional share one direct conversation and exact read receipts', {skip:process.env.MESSENGER_TEST!=='isolated-postgres'}, async()=>{
  const url=new URL(process.env.DATABASE_URL);
  assert.equal(url.hostname,'127.0.0.1');assert.equal(url.port,'54329');assert.equal(url.pathname,'/book_staging');
  const req=createRequire(new URL('../server/package.json',import.meta.url));
  const service=(file,name)=>req('./dist/'+file+'.js')[name];
  const PrismaService=service('prisma.service','PrismaService');
  const AccountContactsService=service('account-contacts/account-contacts.service','AccountContactsService');
  const AccountMessengerController=service('account-contacts/account-messenger.controller','AccountMessengerController');
  const AccountGuard=service('account/account.guard','AccountGuard');
  const JwtAuthGuard=service('auth/jwt-auth.guard','JwtAuthGuard');
  const CommunicationController=service('communication/communication.controller','CommunicationController');
  const ProfessionalMessengerController=service('communication/professional-messenger.controller','ProfessionalMessengerController');
  const CommunicationService=service('communication/communication.service','CommunicationService');
  const CommunicationDispatchService=service('communication/communication-dispatch.service','CommunicationDispatchService');
  const BusinessStateService=service('business-state/business-state.service','BusinessStateService');
  const MessengerCoreService=service('communication/messenger-core.service','MessengerCoreService');
  const SaasAccessService=service('saas-access/saas-access.service','SaasAccessService');
  const db=new PrismaService();
  const access=new SaasAccessService(db);
  const notices=[],professionalPushes=[];
  const PlatformNoticeService=service('platform-notice/platform-notice.service','PlatformNoticeService');
  const platformNotices=new PlatformNoticeService(db,{send:async(id,payload)=>{professionalPushes.push([id,payload]);return {sent:1,failed:0};}});
  const business=new BusinessStateService(db,{},{});
  const communications=new CommunicationService(db,business, {pushToTenantOwner:async(t,p)=>{notices.push([t,p]);return platformNotices.pushToTenantOwner(t,p);}});
  const NotificationService=service('notification/notification.service','NotificationService');
  const NotificationDeliveryLogService=service('notification/notification-delivery-log.service','NotificationDeliveryLogService');
  const pushed=[];
  const notifications=new NotificationService(db,{},{
    listAccountEndpoints:async id=>['https://example.invalid/push/'+id],
    dispatchNotification:async(tenantId,id)=>{pushed.push([tenantId,id]);return {sent:1,failed:0};}
  },new NotificationDeliveryLogService(db));
  const messenger=new MessengerCoreService(db,communications,notifications);
  const CommunicationHistoryService=service('communication/communication-history.service','CommunicationHistoryService');
  const historyService=new CommunicationHistoryService(db);
  const dispatch=new CommunicationDispatchService(communications,historyService,messenger,{},{isAvailable:async()=>false},access);
  const contacts=new AccountContactsService(db,{accountConsentState:async()=>({consents:[]})},{},{},{});
  const PlatformSupportService=service('platform-support/platform-support.service','PlatformSupportService');
  const AccountSupportController=service('platform-support/platform-support.controller','AccountSupportController');
  const ProfessionalSupportController=service('platform-support/platform-support.controller','ProfessionalSupportController');
  const AdminSupportController=service('platform-support/platform-support.controller','AdminSupportController');
  const PlatformAdminGuard=service('saas-admin/platform-admin.guard','PlatformAdminGuard');
  const AccountUnreadService=service('account-unread/account-unread.service','AccountUnreadService');
  const WebPushService=service('notification/web-push.service','WebPushService');
  const supportMail=[],supportPush=[];
  const support=new PlatformSupportService(db,{send:async(id,p)=>{supportPush.push(['admin',id,p]);return {sent:1,failed:0};}},
    {dispatchSupportMessage:async(id,p)=>{supportPush.push(['user',id,p]);return {sent:1,failed:0};}},
    {configurationStatus:()=>({configured:true}),send:async input=>{supportMail.push(input);return {messageId:'support-fixture-mail'};}},platformNotices);
  const {Module}=req('@nestjs/common'),{NestFactory}=req('@nestjs/core'),{JwtModule,JwtService}=req('@nestjs/jwt');
  class FixtureApp {}
  Module({imports:[JwtModule.register({secret:randomUUID()})],controllers:[AccountMessengerController,CommunicationController,ProfessionalMessengerController,AccountSupportController,ProfessionalSupportController,AdminSupportController],providers:[
    AccountGuard,JwtAuthGuard,PlatformAdminGuard,{provide:PlatformSupportService,useValue:support},{provide:PrismaService,useValue:db},{provide:AccountContactsService,useValue:contacts},
    {provide:SaasAccessService,useValue:access},{provide:BusinessStateService,useValue:business},{provide:CommunicationDispatchService,useValue:dispatch},{provide:MessengerCoreService,useValue:messenger},{provide:CommunicationService,useValue:communications},{provide:CommunicationHistoryService,useValue:historyService},
    ...[['telegram-bot.service','TelegramBotService'],['professional-email.service','ProfessionalEmailService'],['communication-broadcast.service','CommunicationBroadcastService']].map(([file,name])=>({provide:service('communication/'+file,name),useValue:{}})),
  ]})(FixtureApp);
  const api=await NestFactory.create(FixtureApp,{logger:false,abortOnError:false});
  let tenant,platform,supportAdmin;
  const clients=[];
  try {
    await api.listen(0,'127.0.0.1');
    const jwt=api.get(JwtService),base=await api.getUrl();
    tenant=await db.tenant.create({data:{name:'Isolated messenger '+randomUUID()}});
    const tenantId=tenant.id;
    await db.tenantAccess.create({data:{tenantId,status:'ACTIVE',commercialMode:'LIVE'}});
    platform=await db.platformAccount.create({data:{email:randomUUID()+'@example.invalid',passwordHash:'fixture'}});
    await db.profile.create({data:{tenantId,platformAccountId:platform.id,name:'Fixture',phones:[],emails:[],telegrams:[],customProfessions:[]}});
    await db.membership.create({data:{tenantId,platformAccountId:platform.id,role:'OWNER'}});
    await platformNotices.createForTenantOwner(tenantId,{type:'booking.created',title:'Fixture booking'});
    assert.equal(professionalPushes.at(-1)[1].badgeCount,1);
    const phones={};
    const seed=async(key,link)=>{
      const phone='+799'+String(parseInt(randomUUID().slice(0,8),16)%100000000).padStart(8,'0');
      const account=await db.account.create({data:{email:randomUUID()+'@example.invalid',phone,name:key,passwordHash:'fixture'}});
      clients.push(account.id);phones[key]=phone;
      if(link){
        await db.accountTenantLink.create({data:{tenantId,accountId:account.id}});
        await db.person.create({data:{tenantId,key,data:{key,id:key,name:key,uei:key,phones:[phone],accounts:[account.id]}}});
      }
      return jwt.signAsync({sub:account.id,kind:'account'});
    };
    const a=await seed('A001',true),b=await seed('B002',true),stranger=await seed('C003',false);
    const prof=await jwt.signAsync({sub:platform.id,tenantId,role:'OWNER'});
    const user='/account/contacts/'+tenantId+'/messenger';
    const pro='/communications/messenger';
    async function call(path,token,method='GET',body){
      const response=await fetch(base+path,{method,headers:{authorization:'Bearer '+token,'Content-Type':'application/json'},...(body===undefined?{}:{body:JSON.stringify(body)})});
      return {code:response.status,data:await response.json()};
    }
    const rows=async()=>db.$queryRaw`SELECT id FROM "MessengerConversation" WHERE "tenantId"=${tenantId}`;
    assert.equal((await call(user+'/conversations','invalid')).code,401);
    assert.deepEqual((await call(user+'/conversations',a)).data,[]);
    assert.equal((await rows()).length,0,'Listing does not create conversations');
    assert.equal((await call(user+'/direct',stranger,'POST',{})).code,404);
    const created=await call(user+'/direct',a,'POST',{});assert.equal(created.code,201,JSON.stringify(created.data));
    const id=created.data.id;
    assert.equal((await call(user+'/direct',a,'POST',{})).data.id,id);
    assert.equal((await rows()).length,1);
    const sent=await call(user+'/conversations/'+id+'/messages',a,'POST',{body:'Fixture from User'});
    assert.equal(sent.code,201,JSON.stringify(sent.data));assert.equal(sent.data.conversationId,id);
    assert.equal(professionalPushes.at(-1)[0],platform.id);
    assert.equal(professionalPushes.at(-1)[1].badgeCount,2,'One unread direct message in addition to the service notice');
    assert.equal(await db.platformNotice.count({where:{tenantId,platformAccountId:platform.id}}),1,'No duplicated chat notice');
    assert.equal((await call(user+'/conversations/'+id+'/messages',b)).code,403);
    assert.deepEqual((await call(user+'/conversations',b)).data,[]);
    const fromUser=await call(pro+'/conversations/'+id+'/messages',prof);
    assert.equal(fromUser.code,200);assert.equal(fromUser.data[0].body,'Fixture from User');assert.ok(fromUser.data[0].readAt);
    await platformNotices.pushToTenantOwner(tenantId,{type:'FIXTURE_CHECK',title:'Fixture'});
    assert.equal(professionalPushes.at(-1)[1].badgeCount,1,'Reading chat clears its unread count, preserves service notice');
    console.log('PASS actual Professional push badge counts original unread chat message once, retains service badge and clears only after read');
    const reply=await call(pro+'/conversations/'+id+'/messages',prof,'POST',{body:'Fixture from Professional'});
    assert.equal(reply.code,201,JSON.stringify(reply.data));
    const noticeId='chat:'+reply.data.id;
    const queued=await db.$queryRaw`SELECT n."accountId",n."purpose",d."channel",d."recipientKey"
      FROM "Notification" n JOIN "NotificationDelivery" d ON d."notificationId"=n.id AND d."tenantId"=n."tenantId"
      WHERE n.id=${noticeId}`;
    assert.deepEqual(queued,[{accountId:clients[0],purpose:'DIRECT',channel:'PUSH',recipientKey:'https://example.invalid/push/'+clients[0]}]);
    assert.deepEqual(pushed,[[tenantId,noticeId]]);
    await notifications.queueDirectChatPush(tenantId,clients[0],reply.data.id);
    assert.deepEqual(pushed,[[tenantId,noticeId]],'No duplicate push for the same persisted message');
    assert.equal((await call('/communications/chat/messages',prof,'POST',{channel:'PUSH',phone:'+70000000000',body:'Unregistered recipient'})).code,404);
    console.log('PASS actual direct message queues one exact-recipient PUSH, no duplicate IN_APP, cannot send to unregistered contact');
    const conversation=(await call(user+'/conversations',a)).data.find(row=>row.id===id);
    assert.equal(conversation.unreadCount,1);
    const history=await call(user+'/conversations/'+id+'/messages',a);
    assert.deepEqual(history.data.map(row=>row.body),['Fixture from User','Fixture from Professional']);
    assert.ok(history.data.every(row=>row.readAt));
    assert.equal((await call(user+'/conversations',a)).data.find(row=>row.id===id).unreadCount,0);
    assert.equal(notices.length,1,'Inbound test uses the fake notification transport only');
    const pdf={name:'Документ.pdf',type:'application/pdf',size:8,dataUrl:'data:application/pdf;base64,JVBERi0xLjQ='};
    const file=await call(user+'/conversations/'+id+'/messages',a,'POST',{attachments:[pdf]});
    assert.equal(file.code,201);assert.deepEqual(file.data.attachments,[pdf]);
    const legacyRead=await call('/communications/chat/thread?phone='+encodeURIComponent(phones.A001),prof);
    assert.equal(legacyRead.code,200);assert.equal(legacyRead.data.at(-1).attachments[0].name,pdf.name);assert.ok(legacyRead.data.at(-1).readAt);
    assert.equal((await call(user+'/conversations/'+id+'/messages?limit=1',a)).data[0].id,file.data.id,'Newest messages are not hidden by the page limit');
    await db.contactNotificationOptOut.create({data:{tenantId,accountId:clients[0],channel:'PUSH'}});
    const muted=await call(pro+'/conversations/'+id+'/messages',prof,'POST',{body:'Push is disabled'});
    assert.equal(muted.code,201);
    assert.deepEqual(pushed,[[tenantId,noticeId]]);
    assert.equal((await db.$queryRaw`SELECT status FROM "NotificationDelivery" WHERE "notificationId"=${'chat:'+muted.data.id}`)[0].status,'skipped');
    const {notificationSourceGone}=req('./dist/notification/notification-account-owner.js');
    assert.equal((await db.$queryRaw`SELECT ${notificationSourceGone('n')} AS gone FROM "Notification" n WHERE n.id=${noticeId}`)[0].gone,false);
    await db.$executeRaw`UPDATE "CommunicationMessage" SET "deletedAt"=CURRENT_TIMESTAMP WHERE id=${reply.data.id}`;
    assert.equal((await db.$queryRaw`SELECT ${notificationSourceGone('n')} AS gone FROM "Notification" n WHERE n.id=${noticeId}`)[0].gone,true);
    console.log('PASS direct push obeys opt-out and cannot send a deleted message; PDF goes through the same actual message pipeline');

    // Existing Professional UI sent its direct message through the old chat
    // entry point named PUSH. Verify that this already persisted conversation
    // appears in User without copying, re-sending, or creating another one.
    const historic=await seed('D004',true);
    await db.ueiState.create({data:{tenantId,data:{relations:{'person:D004':'D004'},entities:{D004:{owner:{type:'person',id:'D004'},members:['person:D004']}}}}});
    const old=await call('/communications/chat/messages',prof,'POST',{channel:'PUSH',phone:phones.D004,uei:'D004',externalThreadId:'record-from-reminder-row',body:'Original Professional message'});
    assert.equal(old.code,201,JSON.stringify(old.data));assert.ok(old.data.conversationId);
    const oldList=await call(user+'/conversations',historic);
    assert.equal(oldList.code,200);assert.equal(oldList.data.length,1);
    assert.equal(oldList.data[0].id,old.data.conversationId);
    const priorHistory=await call(user+'/conversations/'+old.data.conversationId+'/messages',historic);
    assert.deepEqual(priorHistory.data.map(row=>[row.id,row.body]),[[old.data.id,'Original Professional message']]);
    assert.equal((await call(user+'/direct',historic,'POST',{})).data.id,old.data.conversationId);
    assert.equal((await rows()).length,2,'Opening an existing Professional chat does not duplicate it');
    assert.equal((await call(user+'/conversations/'+old.data.conversationId+'/messages',a)).code,403);
    console.log('PASS existing Professional PUSH/chat history appears in User under the original message and conversation ids; no duplicate');
    // Repeat the exact migration against populated historical fixtures:
    // an old User writer left native messages without conversation ids.
    const orphanToken=await seed('E005',true);
    const orphanOwner=clients.at(-1),orphanPhone=phones.E005;
    const detached=await communications.recordMessage(tenantId,{phone:orphanPhone,direction:'outbound',kind:'message',purpose:'DIRECT',channel:'IN_APP',body:'Original detached history',status:'sent'},{accountId:orphanOwner});
    const oldInbound=await communications.recordMessage(tenantId,{phone:orphanPhone,direction:'inbound',kind:'message',purpose:'DIRECT',channel:'IN_APP',body:'Original User reply',status:'sent'},{accountId:orphanOwner});
    const oldPush=await communications.recordMessage(tenantId,{phone:orphanPhone,direction:'outbound',kind:'message',purpose:'DIRECT',channel:'PUSH',body:'Original Push chat',status:'sent'},{accountId:orphanOwner});
    const existingDetached=await communications.recordMessage(tenantId,{phone:phones.D004,uei:'D004',direction:'inbound',kind:'message',purpose:'DIRECT',channel:'IN_APP',body:'Old reply in existing dialog',status:'sent'},{accountId:clients.at(-2)});
    const marketing=await communications.recordMessage(tenantId,{phone:orphanPhone,direction:'outbound',kind:'message',purpose:'MARKETING',channel:'IN_APP',body:'Not a conversation',status:'sent'},{accountId:orphanOwner});
    const unresolved=await communications.recordMessage(tenantId,{phone:orphanPhone,direction:'outbound',kind:'message',purpose:'DIRECT',channel:'IN_APP',body:'Unproved owner with same phone',status:'sent'});
    // A real historical conversation without resolved ownership may be
    // claimed only if all its native messages prove the exact same account.
    const claimedToken=await seed('F006',true),claimedOwner=clients.at(-1),claimedSeed=randomUUID();
    await db.$executeRaw`INSERT INTO "MessengerConversation" ("id","tenantId","type","personPhone","uei","recipientResolved") VALUES (${claimedSeed},${tenantId},'DIRECT',${phones.F006},'',TRUE)`;
    const claimMessage=await communications.recordMessage(tenantId,{phone:phones.F006,direction:'outbound',kind:'message',purpose:'DIRECT',channel:'IN_APP',body:'Proven original dialog',status:'sent'},{accountId:claimedOwner});
    await db.$executeRaw`UPDATE "CommunicationMessage" SET "conversationId"=${claimedSeed} WHERE id=${claimMessage.id}`;
    const mixedToken=await seed('G007',true),mixedOwner=clients.at(-1),mixedSeed=randomUUID();
    await db.$executeRaw`INSERT INTO "MessengerConversation" ("id","tenantId","type","personPhone","uei","recipientResolved") VALUES (${mixedSeed},${tenantId},'DIRECT',${phones.G007},'',TRUE)`;
    const safeMixed=await communications.recordMessage(tenantId,{phone:phones.G007,direction:'outbound',kind:'message',purpose:'DIRECT',channel:'IN_APP',body:'Only owned native history',status:'sent'},{accountId:mixedOwner});
    const unsafeMixed=await communications.recordMessage(tenantId,{phone:phones.G007,direction:'outbound',kind:'message',purpose:'DIRECT',channel:'IN_APP',body:'Unproved historical neighbour',status:'sent'});
    await db.$executeRaw`UPDATE "CommunicationMessage" SET "conversationId"=${mixedSeed} WHERE id=ANY(${[safeMixed.id,unsafeMixed.id]}::text[])`;
    const before=(await rows()).length;
    assert.deepEqual((await call(user+'/conversations',orphanToken)).data,[]);
    const originalIds=[detached.id,oldInbound.id,oldPush.id,existingDetached.id,marketing.id,unresolved.id,claimMessage.id,safeMixed.id,unsafeMixed.id];
    const original=await db.$queryRaw`SELECT id,body,"createdAt","readAt","status","channel" FROM "CommunicationMessage" WHERE id=ANY(${originalIds}::text[]) ORDER BY id`;
    const repair=readFileSync(new URL('../server/prisma/migrations/20261224062500_restore_native_direct_message_links/migration.sql',import.meta.url),'utf8');
    await db.$executeRawUnsafe(repair);
    await db.$executeRawUnsafe(repair); // idempotency
    assert.deepEqual(await db.$queryRaw`SELECT id,body,"createdAt","readAt","status","channel" FROM "CommunicationMessage" WHERE id=ANY(${originalIds}::text[]) ORDER BY id`,original);
    assert.equal((await rows()).length,before+2,'Only the orphan and mixed-but-proven history need new dialogues');
    const claimedRows=(await call(user+'/conversations',claimedToken)).data;
    assert.deepEqual(claimedRows.map(r=>r.id),[claimedSeed],'Verified existing dialog keeps its original ID');
    const mixedRows=(await call(user+'/conversations',mixedToken)).data;
    assert.equal(mixedRows.length,1);assert.notEqual(mixedRows[0].id,mixedSeed);
    assert.deepEqual((await call(user+'/conversations/'+mixedRows[0].id+'/messages',mixedToken)).data.map(r=>r.id),[safeMixed.id]);
    assert.deepEqual((await db.$queryRaw`SELECT "accountId" FROM "MessengerConversation" WHERE id=${mixedSeed}`)[0],{accountId:null});
    assert.equal((await db.$queryRaw`SELECT "conversationId" FROM "CommunicationMessage" WHERE id=${unsafeMixed.id}`)[0].conversationId,mixedSeed);
    const historicRows=(await call(user+'/conversations',historic)).data;
    assert.deepEqual(historicRows.map(r=>r.id),[old.data.conversationId]);
    assert.deepEqual(new Set((await call(user+'/conversations/'+old.data.conversationId+'/messages',historic)).data.map(r=>r.id)),new Set([old.data.id,existingDetached.id]));
    const recovered=(await call(user+'/conversations',orphanToken)).data;
    assert.equal(recovered.length,1);const restoredId=recovered[0].id;
    const recoveredHistory=await call(user+'/conversations/'+restoredId+'/messages',orphanToken);
    assert.equal(recoveredHistory.code,200,JSON.stringify(recoveredHistory.data));
    assert.deepEqual(new Set(recoveredHistory.data.map(row=>row.id)),new Set([detached.id,oldInbound.id,oldPush.id]));
    assert.ok(recoveredHistory.data.every(row=>row.conversationId===restoredId&&row.authorParticipantId));
    assert.ok(recoveredHistory.data.find(row=>row.id===oldPush.id).readAt);
    assert.equal((await call(user+'/conversations',orphanToken)).data[0].unreadCount,0);
    assert.equal((await call(user+'/conversations/'+restoredId+'/messages',a)).code,403);
    const untouched=await db.$queryRaw`SELECT id,"conversationId" FROM "CommunicationMessage" WHERE id=ANY(${[marketing.id,unresolved.id]}::text[])`;
    assert.ok(untouched.every(row=>row.conversationId===null));
    console.log('PASS repair links original native direct messages, keeps existing dialog ID, preserves text/time/status, isolates unproved and marketing, repeat creates no duplicate');

    // Native old messages can predate an unchanged contact recreated by a
    // profile save. The Account audit must cover the date, not just today's phone.
    const dates=await db.$queryRaw`SELECT
      (SELECT finished_at AT TIME ZONE 'UTC' FROM "_prisma_migrations" WHERE migration_name='20261106233000_account_owned_history' AND rolled_back_at IS NULL) AS "auditAt",
      (SELECT started_at AT TIME ZONE 'UTC' FROM "_prisma_migrations" WHERE migration_name='20261222173300_direct_communication_account_owner' AND rolled_back_at IS NULL) AS "ownerAt"`;
    const auditAt=dates[0].auditAt.getTime(),ownerAt=dates[0].ownerAt.getTime();
    assert.ok(ownerAt>auditAt+1);
    const oldAt=new Date(Math.floor((auditAt+ownerAt)/2));
    const earlier=new Date(oldAt.getTime()-1);
    const hToken=await seed('H008',true),hOwner=clients.at(-1),hPhone=phones.H008;
    await db.account.update({where:{id:hOwner},data:{createdAt:earlier}});
    await db.accountContact.create({data:{accountId:hOwner,type:'PHONE',value:hPhone.slice(1),isPrimary:true}});
    // User already opened a new empty canonical dialog before recovery.
    const empty=(await call(user+'/direct',hToken,'POST',{})).data.id;
    const former=randomUUID();
    await db.$executeRaw`INSERT INTO "MessengerConversation" ("id","tenantId","type","personPhone","uei","recipientResolved","createdAt","updatedAt")
      VALUES (${former},${tenantId},'DIRECT',${hPhone.slice(1)},'',TRUE,${oldAt},${oldAt})`;
    const historicMessage=randomUUID();
    await db.$executeRaw`INSERT INTO "CommunicationMessage" ("id","tenantId","personPhone","uei","direction","kind","purpose","channel","body","status","conversationId","recipientResolved","createdAt")
      VALUES (${historicMessage},${tenantId},${hPhone.slice(1)},'','inbound','message','DIRECT','IN_APP','Historical reply after unchanged profile edit','sent',${former},TRUE,${oldAt})`;
    // A changed phone after that date is NOT proof. Never leak a prior owner.
    const changedToken=await seed('I009',true),changedOwner=clients.at(-1);
    const changedPhone='+798'+String(parseInt(randomUUID().slice(0,8),16)%100000000).padStart(8,'0');
    await db.account.update({where:{id:changedOwner},data:{createdAt:earlier,phone:changedPhone}});
    await db.accountContact.create({data:{accountId:changedOwner,type:'PHONE',value:changedPhone.slice(1),isPrimary:true}});
    const oldNotice=randomUUID();
    await db.$executeRaw`INSERT INTO "Notification" ("id","tenantId","personPhone","purpose","type","title","body","createdAt")
      VALUES (${oldNotice},${tenantId},${hPhone.slice(1)},'SERVICE','booking.reminder','Historical notice','Original reminder',${oldAt})`;
    const unsafeHistory=randomUUID();
    await db.$executeRaw`INSERT INTO "CommunicationMessage" ("id","tenantId","personPhone","uei","direction","kind","purpose","channel","body","status","recipientResolved","createdAt")
      VALUES (${unsafeHistory},${tenantId},${changedPhone.slice(1)},'','inbound','message','DIRECT','IN_APP','Private older phone history','sent',TRUE,${oldAt})`;
    assert.equal((await call(user+'/conversations/'+empty+'/messages',hToken)).data.length,0);
    const auditedRepair=readFileSync(new URL('../server/prisma/migrations/20261224070500_preserve_direct_history_ownership/migration.sql',import.meta.url),'utf8');
    const repairStatements=auditedRepair.replace(/^BEGIN;\n/,'').replace(/\nCOMMIT;\s*$/,'')
      .split(/^(?=CREATE OR REPLACE FUNCTION|WITH proven AS|DO \$\$)/m)
      .filter(statement=>/^(CREATE OR REPLACE FUNCTION|WITH proven AS|DO \$\$)/.test(statement));
    assert.equal(repairStatements.length,6);
    const applyAuditedRepair=()=>db.$transaction(async tx=>{for(const sql of repairStatements)await tx.$executeRawUnsafe(sql);});
    await applyAuditedRepair();
    await applyAuditedRepair();
    const after=(await call(user+'/conversations',hToken)).data;
    assert.deepEqual(after.map(r=>r.id),[empty]);
    const oldRecovered=(await call(user+'/conversations/'+empty+'/messages',hToken)).data;
    assert.deepEqual(oldRecovered.map(r=>[r.id,r.body]),[[historicMessage,'Historical reply after unchanged profile edit']]);
    assert.deepEqual((await db.$queryRaw`SELECT "accountId","conversationId" FROM "CommunicationMessage" WHERE id=${unsafeHistory}`)[0],{accountId:null,conversationId:null});
    assert.deepEqual((await call(user+'/conversations',changedToken)).data,[]);
    assert.deepEqual((await db.$queryRaw`SELECT "accountId","body" FROM "Notification" WHERE id=${oldNotice}`)[0],{accountId:hOwner,body:'Original reminder'});
    assert.equal((await db.$queryRaw`SELECT COUNT(*)::int count FROM "NotificationDelivery" WHERE "notificationId"=${oldNotice}`)[0].count,0,'Recovery must never deliver old notifications again');
    console.log('PASS profile contact recreation does not orphan audited historical chat; existing empty canonical chat receives exact original ID, reassigned phone remains isolated, idempotent');
    // Existing external channels: provider transport is replaced, not the
    // real PostgreSQL/message/delivery/identity chain.
    const TelegramBotService=service('communication/telegram-bot.service','TelegramBotService');
    const bot=new TelegramBotService(db,communications,notifications);
    const connection={id:'fixture-bot-connection',tenantId,connectedAt:new Date(0)};
    bot.rowForTenant=async()=>connection;
    const externalA='1122334455',externalB='2233445566';
    const telegramDate=Math.floor(Date.now()/1000)-120;
    const update=(chat,updateId,body)=>({update_id:updateId,message:{message_id:42,date:telegramDate,text:body,
      from:{id:Number(chat),is_bot:false,username:'fixture_'+chat},chat:{id:Number(chat),type:'private'}}});
    const noticeBefore=notices.length;
    const peopleBefore=await db.person.count({where:{tenantId}});
    await bot.processUpdate(connection,update(externalA,1,'From Telegram A'));
    await bot.processUpdate(connection,update(externalB,2,'From Telegram B'));
    await bot.processUpdate(connection,update(externalA,1,'From Telegram A'));
    const extRows=await db.$queryRaw`SELECT id,"externalThreadId",body,"accountId","createdAt" FROM "CommunicationMessage"
      WHERE "tenantId"=${tenantId} AND "channel"='TELEGRAM' AND "externalMessageId"='42' ORDER BY "externalThreadId"`;
    assert.equal(extRows.length,2);assert.deepEqual(extRows.map(row=>row.externalThreadId),[externalA,externalB]);
    assert.ok(extRows.every(row=>row.accountId===null&&row.createdAt.getTime()===telegramDate*1000));
    assert.equal(notices.length,noticeBefore+2,'Repeated external update does not push a second time');
    assert.equal(await db.person.count({where:{tenantId}}),peopleBefore,'Plain Telegram does not invent a person/account binding');
    const threads=await historyService.listThreads(tenantId);
    assert.deepEqual(new Set(threads.filter(row=>row.channel==='TELEGRAM').map(row=>row.externalThreadId)),new Set([externalA,externalB]));
    assert.ok(threads.filter(row=>row.channel==='TELEGRAM').every(row=>row.unreadCount===1));
    let tgAttempts=0;
    bot.sendMessage=async(_tenant,peer,body)=>{tgAttempts++;assert.equal(peer,externalA);return {message_id:43};};
    const telegramSent=await bot.sendExternalThreadMessage(tenantId,{externalThreadId:externalA,body:'Telegram reply',purpose:'DIRECT'});
    assert.equal(telegramSent.status,'sent');assert.equal(telegramSent.externalMessageId,'43');
    bot.sendMessage=async()=>{tgAttempts++;throw Error('Provider response lost');};
    const telegramUnknown=await bot.sendExternalThreadMessage(tenantId,{externalThreadId:externalA,body:'Uncertain Telegram attempt',purpose:'DIRECT'});
    assert.equal(telegramUnknown.status,'unknown');assert.equal(tgAttempts,2);
    assert.equal((await db.$queryRaw`SELECT count(*)::int count FROM "CommunicationMessage" WHERE "tenantId"=${tenantId} AND body='Uncertain Telegram attempt'`)[0].count,1);
    const telegramHistory=await historyService.listThread(tenantId,{externalThreadId:externalA});
    assert.ok(telegramHistory.some(row=>row.id===telegramSent.id));assert.ok(!telegramHistory.some(row=>row.body==='From Telegram B'));
    const telegramUnread=(await historyService.listThreads(tenantId)).filter(row=>row.channel==='TELEGRAM');
    assert.equal(telegramUnread.find(row=>row.externalThreadId===externalA).unreadCount,0);assert.equal(telegramUnread.find(row=>row.externalThreadId===externalB).unreadCount,1);
    const originalFetch=globalThis.fetch;
    try{
      globalThis.fetch=async()=>new Response(JSON.stringify({ok:false,error_code:403,description:'Forbidden'}),{status:403});
      await assert.rejects(()=>bot.telegramApi('fixture','sendMessage',{}),error=>error.constructor.name==='TelegramRejectedError');
      globalThis.fetch=async()=>new Response(JSON.stringify({ok:false,error_code:502,description:'Unavailable'}),{status:502});
      await assert.rejects(()=>bot.telegramApi('fixture','sendMessage',{}),error=>error.constructor.name==='ServiceUnavailableException');
    }finally{globalThis.fetch=originalFetch;}
    let greetings=0;bot.publicBookingUrl=async()=>'';bot.decryptToken=()=> 'fixture-token';
    bot.telegramApi=async(_token,method,payload)=>{assert.equal(method,'sendMessage');assert.equal(String(payload.chat_id),externalA);greetings++;return {message_id:45};};
    const startUpdate=update(externalA,3,'/start');startUpdate.message.message_id=44;
    await bot.processUpdate(connection,startUpdate);await bot.processUpdate(connection,startUpdate);
    assert.equal(greetings,1,'Replayed /start must not send another greeting');
    const systemRows=await db.$queryRaw`SELECT id FROM "CommunicationMessage" WHERE "tenantId"=${tenantId} AND "channel"='TELEGRAM' AND "externalThreadId"=${externalA} AND "purpose"='SYSTEM'`;
    assert.equal(systemRows.length,2);
    console.log('PASS actual Telegram updates, per-peer message IDs, replay, original timestamp, external reply and unknown acceptance, no false contact link; bot system greeting is a single distinct event');

    const EmailChannelService=service('communication/email-channel.service','EmailChannelService');
    const ProfessionalEmailRejectedError=service('communication/professional-email.service','ProfessionalEmailRejectedError');
    const accountA=await db.account.findUnique({where:{id:clients[0]}});
    const emailA=accountA.email;
    await db.$executeRaw`UPDATE "Account" SET "emailVerifiedAt"=CURRENT_TIMESTAMP WHERE id=${clients[0]}`;
    await db.accountContact.create({data:{accountId:clients[0],type:'EMAIL',value:emailA,isPrimary:true}});
    await db.person.update({where:{tenantId_key:{tenantId,key:'A001'}},data:{data:{key:'A001',name:'A001',phones:[phones.A001],accounts:[clients[0]],emails:[emailA],uei:'A001'}}});
    await db.person.create({data:{tenantId,key:'WRONG_EMAIL',data:{key:'WRONG_EMAIL',name:'Wrong',phones:[phones.A001],emails:['wrong@example.invalid'],uei:'X999'}}});
    const prior=(await db.ueiState.findUnique({where:{tenantId}})).data;
    await db.ueiState.update({where:{tenantId},data:{data:{...prior,relations:{...prior.relations,'person:A001':'A001','person:WRONG_EMAIL':'X999'},
      entities:{...prior.entities,A001:{owner:{type:'person',id:'A001'},members:['person:A001']},X999:{owner:{type:'person',id:'WRONG_EMAIL'},members:['person:WRONG_EMAIL']}}}}});
    assert.equal((await communications.emailIdentity(tenantId,{phone:phones.A001,uei:'A001'})).externalUserId,emailA);
    assert.equal(await communications.emailIdentity(tenantId,{phone:phones.A001}),null);
    let emailAttempts=0;let emailMode='sent';
    const emailTransport={isConnected:async()=>true,send:async(_tenant,input)=>{
      emailAttempts++;assert.equal(input.to,emailA);
      if(emailMode==='unknown')throw Error('Lost SMTP response after DATA');
      if(emailMode==='rejected')throw new ProfessionalEmailRejectedError('Explicit rejection');
      return {messageId:'email-fixture-1'};
    }};
    const emailService=new EmailChannelService(db,communications,{canSendMarketing:async()=>false},notifications,emailTransport);
    const emailPayload={phone:phones.A001,uei:'A001',purpose:'DIRECT',body:'Email from professional'};
    const emailSent=await emailService.sendMessage(tenantId,emailPayload);
    assert.equal(emailSent.status,'sent');assert.equal(emailSent.externalMessageId,'email-fixture-1');
    assert.equal((await db.$queryRaw`SELECT "accountId" FROM "CommunicationMessage" WHERE id=${emailSent.id}`)[0].accountId,clients[0]);
    emailMode='unknown';
    const emailUnknown=await emailService.sendMessage(tenantId,{...emailPayload,body:'Uncertain email'});
    assert.equal(emailUnknown.status,'unknown');
    emailMode='rejected';
    const emailFailed=await emailService.sendMessage(tenantId,{...emailPayload,body:'Rejected email'});
    assert.equal(emailFailed.status,'failed');
    await assert.rejects(()=>emailService.sendMessage(tenantId,{...emailPayload,purpose:'MARKETING'}),/согласия/);
    await assert.rejects(()=>emailService.sendMessage(tenantId,{...emailPayload,expectedEmail:'wrong@example.invalid'}),/изменился/);
    assert.equal(emailAttempts,3);
    // Existing service history alone must be listed before and after the
    // explicit opening. No phantom conversation, no notification resend.
    const serviceOnlyToken=await seed('J010',true),serviceOnlyAccount=clients.at(-1);
    const serviceOnly=await notifications.createInAppForAccount(tenantId,serviceOnlyAccount,{purpose:'SERVICE',type:'booking.reminder',title:'Existing notice',body:'Original service-only dialog'});
    const beforeSummary=(await rows()).length;
    assert.deepEqual((await call(user+'/conversations',serviceOnlyToken)).data,[]);
    const pending=await call(user+'/conversations?includeHistorySummary=true',serviceOnlyToken);
    assert.equal(pending.code,200,JSON.stringify(pending.data));
    assert.deepEqual(pending.data.map(r=>[r.id,r.type,r.pendingDirect,r.body]),[[null,'DIRECT',true,'Existing notice\nOriginal service-only dialog']]);
    assert.ok(pending.data[0].lastMessageAt);
    assert.ok(!(await call(user+'/conversations?includeHistorySummary=true',b)).data.some(r=>r.body?.includes('Original service-only dialog')));
    assert.equal((await rows()).length,beforeSummary,'Reading service history summary must not create dialog');
    const opened=await call(user+'/direct',serviceOnlyToken,'POST',{});
    assert.equal(opened.code,201);
    const listAfterOpen=(await call(user+'/conversations',serviceOnlyToken)).data;
    assert.equal(listAfterOpen.length,1);
    assert.equal(listAfterOpen[0].id,opened.data.id);
    assert.equal(listAfterOpen[0].body,pending.data[0].body);
    assert.equal(listAfterOpen[0].lastMessageAt,pending.data[0].lastMessageAt);
    const serviceHistory=(await call(user+'/conversations/'+opened.data.id+'/messages',serviceOnlyToken)).data;
    assert.deepEqual(serviceHistory.map(r=>r.id),['notification:'+serviceOnly.id]);
    assert.equal((await call(user+'/conversations/'+opened.data.id+'/messages',b)).code,403);
    console.log('PASS real service-only history is in list before and after opening, same original fact, no fake dialog or foreign history');
    const systemNotice=await notifications.createInAppForAccount(tenantId,clients[0],{purpose:'SERVICE',type:'booking.reminder',title:'Reminder',body:'Actual service event'});
    const mergedHistory=(await call(user+'/conversations/'+id+'/messages',a)).data;
    assert.equal(mergedHistory.filter(row=>row.id==='notification:'+systemNotice.id&&row.direction==='system').length,1);
    assert.equal(mergedHistory.filter(row=>row.id===emailSent.id&&row.channel==='EMAIL').length,1);
    assert.ok(!mergedHistory.some(row=>row.id===emailUnknown.id||row.id===emailFailed.id||row.id==='notification:chat:'+reply.data.id));
    const unifiedList=(await call(user+'/conversations',a)).data.find(row=>row.id===id);
    assert.equal(unifiedList.lastMessageAt,mergedHistory.at(-1).createdAt);
    assert.equal(unifiedList.body,mergedHistory.at(-1).body);
    const emailSearch=await call(user+'/search?conversationId='+encodeURIComponent(id)+'&q=Email%20from',a);
    assert.deepEqual(emailSearch.data.map(row=>row.id),[emailSent.id]);
    assert.equal((await call(user+'/conversations/'+id+'/messages',b)).code,403);
    const ProfessionalEmailService=service('communication/professional-email.service','ProfessionalEmailService');
    const smtp=new ProfessionalEmailService(db);
    smtp.rowForTenant=async()=>({status:'active',email:'sender@example.invalid',provider:'fixture'});
    smtp.configurationReady=()=>true;smtp.accessToken=async()=> 'fixture-token';
    smtp.yandexTransport=()=>({sendMail:async()=>({messageId:'provider-ack',accepted:[emailA],rejected:[]})});
    assert.equal((await smtp.send(tenantId,{to:emailA,subject:'Test',html:'Test'})).messageId,'provider-ack');
    smtp.yandexTransport=()=>({sendMail:async()=>({messageId:'generated-only',accepted:[],rejected:[]})});
    await assert.rejects(()=>smtp.send(tenantId,{to:emailA,subject:'Test',html:'Test'}),error=>error.constructor.name==='ServiceUnavailableException');
    smtp.yandexTransport=()=>({sendMail:async()=>({messageId:'rejected',accepted:[],rejected:[emailA]})});
    await assert.rejects(()=>smtp.send(tenantId,{to:emailA,subject:'Test',html:'Test'}),error=>error instanceof ProfessionalEmailRejectedError);
    console.log('PASS exact EMAIL contact, consent, confirmed/unknown/rejected receipt, verified email and one service notification in unified account history, no push copy or foreign history; provider ACK and rejection classification');

    // Before the Account audit, the actual Professional Person audit already
    // recorded contact -> Account associations. Retiming isolated fixture
    // facts reproduces old rows from that writer without guessing by current UEI.
    const professionalDates=await db.$queryRaw`SELECT finished_at AT TIME ZONE 'UTC' as "professionalAt"
      FROM "_prisma_migrations" WHERE migration_name='20261019170000_professional_history' AND rolled_back_at IS NULL`;
    const personAuditAt=professionalDates[0].professionalAt.getTime();
    assert.ok(auditAt>personAuditAt+2);
    const legacyAt=new Date(Math.floor((personAuditAt+auditAt)/2)),associationAt=new Date(legacyAt.getTime()-1);
    const legacyToken=await seed('K011',true),legacyOwner=clients.at(-1),legacyPhone=phones.K011.slice(1);
    await db.account.update({where:{id:legacyOwner},data:{createdAt:associationAt}});
    await db.accountTenantLink.update({where:{accountId_tenantId:{accountId:legacyOwner,tenantId}},data:{createdAt:associationAt}});
    await db.accountContact.create({data:{accountId:legacyOwner,type:'PHONE',value:legacyPhone,isPrimary:true}});
    await db.$executeRaw`UPDATE "BusinessHistoryEvent" SET "recordedAt"=${associationAt}
      WHERE "tenantId"=${tenantId} AND "entityType"='person' AND "entityId"='K011' AND "eventType"='insert'`;
    const legacyMessage=randomUUID();
    await db.$executeRaw`INSERT INTO "CommunicationMessage" (id,"tenantId","personPhone","uei","direction","kind","purpose","channel","body","status","recipientResolved","createdAt")
      VALUES (${legacyMessage},${tenantId},${legacyPhone},'OLD-UEI','inbound','message','DIRECT','IN_APP','Historical Account message before Account audit','sent',TRUE,${legacyAt})`;
    assert.equal((await db.$queryRaw`SELECT chat_historical_person_owner(${tenantId},${legacyPhone},'OLD-UEI',(${legacyAt}::timestamptz AT TIME ZONE 'UTC')) AS owner`)[0].owner,legacyOwner);
    // A real conflicting historical contact bound to another Account precludes any claim.
    const conflictToken=await seed('L012',true),conflictOwner=clients.at(-1),conflictPhone=phones.L012.slice(1);
    await db.account.update({where:{id:conflictOwner},data:{createdAt:associationAt}});
    await db.accountTenantLink.update({where:{accountId_tenantId:{accountId:conflictOwner,tenantId}},data:{createdAt:associationAt}});
    await db.accountContact.create({data:{accountId:conflictOwner,type:'PHONE',value:conflictPhone,isPrimary:true}});
    await db.person.create({data:{tenantId,key:'CONFLICT_L012',data:{key:'CONFLICT_L012',name:'Conflicting historical link',phones:[phones.L012],accounts:[legacyOwner]}}});
    await db.$executeRaw`UPDATE "BusinessHistoryEvent" SET "recordedAt"=${associationAt}
      WHERE "tenantId"=${tenantId} AND "entityType"='person' AND "entityId" IN ('L012','CONFLICT_L012') AND "eventType"='insert'`;
    const conflictMessage=randomUUID();
    await db.$executeRaw`INSERT INTO "CommunicationMessage" (id,"tenantId","personPhone","uei","direction","kind","purpose","channel","body","status","recipientResolved","createdAt")
      VALUES (${conflictMessage},${tenantId},${conflictPhone},'','inbound','message','DIRECT','IN_APP','Unproved conflicting old message','sent',TRUE,${legacyAt})`;
    assert.equal((await db.$queryRaw`SELECT chat_historical_person_owner(${tenantId},${conflictPhone},'',(${legacyAt}::timestamptz AT TIME ZONE 'UTC')) AS owner`)[0].owner,null);
    // Reproduce pre-migration split conversations in the isolated database.
    const kOpen=await call(user+'/direct',legacyToken,'POST',{});assert.equal(kOpen.code,201);
    await db.$executeRawUnsafe('DROP INDEX "MessengerConversation_direct_account_key"');
    await db.$executeRawUnsafe('CREATE UNIQUE INDEX "MessengerConversation_direct_account_key" ON "MessengerConversation" ("tenantId","accountId","uei") WHERE "type"=\'DIRECT\' AND "accountId" IS NOT NULL');
    const duplicate=randomUUID();
    await db.$executeRaw`INSERT INTO "MessengerConversation" (id,"tenantId","type","personPhone","uei","accountId","recipientResolved","createdAt","updatedAt")
      VALUES (${duplicate},${tenantId},'DIRECT',${legacyPhone},'OTHER-UEI',${legacyOwner},TRUE,${legacyAt},${legacyAt})`;
    const existingOld=await communications.recordMessage(tenantId,{phone:legacyPhone,uei:'OTHER-UEI',direction:'outbound',kind:'message',purpose:'DIRECT',channel:'IN_APP',body:'Original second dialog',status:'sent'},{accountId:legacyOwner,conversationId:duplicate});
    const oldSnapshot=await db.$queryRaw`SELECT id,body,"createdAt",status FROM "CommunicationMessage" WHERE id IN (${legacyMessage},${existingOld.id}) ORDER BY id`;
    const migration=readFileSync(new URL('../server/prisma/migrations/20261224120000_direct_account_pair/migration.sql',import.meta.url),'utf8');
    const statements=migration.replace(/^BEGIN;\n/,'').replace(/\nCOMMIT;\s*$/,'')
      .split(/^(?=CREATE OR REPLACE FUNCTION|WITH proven AS|DO \$\$|WITH ranked AS|DROP INDEX|CREATE UNIQUE INDEX)/m)
      .filter(x=>/^(CREATE OR REPLACE FUNCTION|WITH proven AS|DO \$\$|WITH ranked AS|DROP INDEX|CREATE UNIQUE INDEX)/.test(x));
    assert.equal(statements.length,7);
    // Exercise the same pending migration command as the deployment startup,
    // with an isolated, populated, representative Professional history.
    // The local database guard at the beginning of this test is mandatory.
    const scaleToken=await seed('M013',true),scaleOwner=clients.at(-1),scalePhone=phones.M013.slice(1);
    await db.account.update({where:{id:scaleOwner},data:{createdAt:associationAt}});
    await db.accountTenantLink.update({where:{accountId_tenantId:{accountId:scaleOwner,tenantId}},data:{createdAt:associationAt}});
    await db.accountContact.create({data:{accountId:scaleOwner,type:'PHONE',value:scalePhone,isPrimary:true}});
    await db.person.createMany({data:Array.from({length:400},(_,i)=>({tenantId,key:'scale-'+i,data:{key:'scale-'+i,name:'Fixture '+i,phones:[],accounts:[]}}))});
    for(let i=0;i<5;i++)await db.$executeRaw`UPDATE "Person" SET data=jsonb_set(data,'{fixtureVersion}',to_jsonb(${i}::int)) WHERE "tenantId"=${tenantId} AND key LIKE 'scale-%'`;
    await db.$executeRaw`UPDATE "BusinessHistoryEvent" SET "recordedAt"=${associationAt}
      WHERE "tenantId"=${tenantId} AND "entityType"='person' AND "entityId"='M013' AND "eventType"='insert'`;
    const scalePrefix=randomUUID()+'-';
    await db.$executeRaw`INSERT INTO "CommunicationMessage" (id,"tenantId","personPhone","uei","direction","kind","purpose","channel","body","status","recipientResolved","createdAt")
       SELECT ${scalePrefix}||s::text,${tenantId},${scalePhone},'OLD-SCALE','inbound','message','DIRECT','IN_APP','Historical volume fixture','sent',TRUE,${legacyAt}::timestamptz AT TIME ZONE 'UTC'
       FROM generate_series(1,1500) s`;
    const auditVolume=(await db.$queryRaw`SELECT COUNT(*)::int n FROM "BusinessHistoryEvent" WHERE "tenantId"=${tenantId} AND "entityType"='person'`)[0].n;
    assert.ok(auditVolume>=2400,'Actual Professional history trigger populated the scale fixture');
    const removedMigration=await db.$executeRaw`DELETE FROM "_prisma_migrations"
      WHERE migration_name='20261224120000_direct_account_pair' AND finished_at IS NOT NULL AND rolled_back_at IS NULL`;
    assert.equal(removedMigration,1,'Isolated candidate migration was applied once before building the legacy fixture');
    const startMigration=performance.now();
    const cliOutput=execFileSync('npx',['--no-install','prisma','migrate','deploy'],{
      cwd:fileURLToPath(new URL('../server/',import.meta.url)),env:process.env,encoding:'utf8',timeout:45000
    });
    const elapsed=performance.now()-startMigration;
    assert.match(cliOutput,/20261224120000_direct_account_pair/);
    assert.ok(elapsed<45000,`Populated startup migration time: ${elapsed} ms`);
    const scaleRepaired=(await db.$queryRaw`SELECT COUNT(*)::int n,COUNT(DISTINCT "conversationId")::int dialogs
      FROM "CommunicationMessage" WHERE "tenantId"=${tenantId} AND id LIKE ${scalePrefix+'%'} AND "accountId"=${scaleOwner} AND "conversationId" IS NOT NULL`)[0];
    assert.deepEqual(scaleRepaired,{n:1500,dialogs:1});
    const scaleList=await call(user+'/conversations',scaleToken);assert.equal(scaleList.code,200);assert.equal(scaleList.data.length,1);
    console.log(`PASS actual startup Prisma deploy: 1500 legacy messages, ${auditVolume} Person history events, one exact Account conversation, ${Math.round(elapsed)} ms on isolated PostgreSQL`);
    const migrate=()=>db.$transaction(async tx=>{for(const sql of statements)await tx.$executeRawUnsafe(sql);},{timeout:45000});
    await migrate();
    const kList=(await call(user+'/conversations',legacyToken)).data;
    assert.equal(kList.length,1);
    assert.deepEqual(await db.$queryRaw`SELECT id,body,"createdAt",status FROM "CommunicationMessage" WHERE id IN (${legacyMessage},${existingOld.id}) ORDER BY id`,oldSnapshot);
    assert.deepEqual(new Set((await call(user+'/conversations/'+kList[0].id+'/messages',legacyToken)).data.map(r=>r.id)),new Set([legacyMessage,existingOld.id]));
    assert.deepEqual((await db.$queryRaw`SELECT "accountId","conversationId" FROM "CommunicationMessage" WHERE id=${conflictMessage}`)[0],{accountId:null,conversationId:null});
    assert.equal((await call(user+'/conversations/'+kList[0].id+'/messages',conflictToken)).code,403);
    assert.equal((await call(user+'/direct',legacyToken,'POST',{})).data.id,kList[0].id);
    // Professional may link records under a common UEI. Two technical Accounts are
    // still separate private chat participants, and changing UEI cannot split a chat.
    const shared=await db.ueiState.findUnique({where:{tenantId}});
    await db.ueiState.update({where:{tenantId},data:{data:{...shared.data,relations:{...shared.data.relations,'person:K011':'SHARED','person:L012':'SHARED','person:M013':'EXACT-M013'},entities:{...shared.data.entities,SHARED:{owner:{type:'person',id:'K011'},members:['person:K011','person:L012']},'EXACT-M013':{owner:{type:'person',id:'M013'},members:['person:M013']}}}}});
    assert.equal((await call(user+'/direct',legacyToken,'POST',{})).data.id,kList[0].id);
    assert.equal((await call(user+'/conversations/'+kList[0].id+'/messages',conflictToken)).code,403);
    const lOpen=await call(user+'/direct',conflictToken,'POST',{});assert.equal(lOpen.code,201);assert.notEqual(lOpen.data.id,kList[0].id);
    assert.deepEqual((await call(user+'/conversations/'+lOpen.data.id+'/messages',conflictToken)).data,[]);
    const refused=await call('/communications/chat/messages',prof,'POST',{channel:'PUSH',uei:'SHARED',body:'Must not choose an arbitrary Account'});
    assert.equal(refused.code,400);
    const wrongCount=(await db.$queryRaw`SELECT COUNT(*)::int n FROM "CommunicationMessage" WHERE "tenantId"=${tenantId}`)[0].n;
    const mismatched=await call('/communications/chat/messages',prof,'POST',{channel:'PUSH',phone:phones.L012,uei:'EXACT-M013',body:'Must not redirect mismatched phone'});
    assert.equal(mismatched.code,400);
    assert.equal((await db.$queryRaw`SELECT COUNT(*)::int n FROM "CommunicationMessage" WHERE "tenantId"=${tenantId}`)[0].n,wrongCount);
    const directed=await call('/communications/chat/messages',prof,'POST',{channel:'PUSH',phone:phones.L012,uei:'SHARED',body:'Exact technical Account'});
    assert.equal(directed.code,201,JSON.stringify(directed.data));
    assert.equal(directed.data.conversationId,lOpen.data.id);
    assert.equal((await call(user+'/conversations/'+kList[0].id+'/messages',conflictToken)).code,403);
    const professionalList=await call('/communications/chat/threads',prof);
    assert.equal(professionalList.code,200);
    assert.equal(professionalList.data.filter(row=>row.threadKey==='account:'+legacyOwner).length,1);
    assert.equal(professionalList.data.filter(row=>row.threadKey==='account:'+conflictOwner).length,1);
    const professionalK=await call('/communications/chat/thread?phone='+encodeURIComponent(phones.K011),prof);
    assert.equal(professionalK.code,200);
    assert.ok(professionalK.data.some(row=>row.id===legacyMessage));
    assert.ok(!professionalK.data.some(row=>row.id===directed.data.id||row.id===conflictMessage));
    const professionalL=await call('/communications/chat/thread?phone='+encodeURIComponent(phones.L012),prof);
    assert.ok(professionalL.data.some(row=>row.id===directed.data.id));
    assert.ok(!professionalL.data.some(row=>row.id===legacyMessage));
    console.log('PASS historical exact Account ownership from recorded Person association, conflicting old history isolated, one direct conversation per Account despite UEI changes and linked Professional cards');
    // Search the original persisted history, not the most recent page.
    const threadPath=params=>'/communications/chat/thread?'+new URLSearchParams(params);
    const oldSearchId=scalePrefix+'1',wildcardId=scalePrefix+'2',deletedSearchId=scalePrefix+'3';
    await db.$executeRaw`UPDATE "CommunicationMessage" SET body='Давний поиск 100%_', "createdAt"=${new Date('2010-01-01T00:00:00Z')}, "readAt"=NULL, status='sent' WHERE id=${oldSearchId}`;
    await db.$executeRaw`UPDATE "CommunicationMessage" SET body='Давний поиск 100AB' WHERE id=${wildcardId}`;
    await db.$executeRaw`UPDATE "CommunicationMessage" SET body='Давний поиск 100%_', "deletedAt"=CURRENT_TIMESTAMP WHERE id=${deletedSearchId}`;
    const recentPage=await call(threadPath({phone:phones.M013}),prof);
    assert.equal(recentPage.code,200);assert.equal(recentPage.data.length,300);
    assert.ok(!recentPage.data.some(row=>row.id===oldSearchId),'The old original is beyond the recent page');
    // Normal thread opening acknowledges unread messages; reset only the
    // isolated historical fixture so the read-only search is independently tested.
    await db.$executeRaw`UPDATE "CommunicationMessage" SET "readAt"=NULL,"deliveredAt"=NULL,status='sent' WHERE id=${oldSearchId}`;
    const foreignTenant=await db.tenant.create({data:{name:'Search isolation '+randomUUID()}});
    try{
      await db.$executeRaw`INSERT INTO "CommunicationMessage" (id,"tenantId","personPhone","uei","accountId","direction","kind","purpose","channel","body","status","recipientResolved","createdAt")
        VALUES (${randomUUID()},${foreignTenant.id},${scalePhone},'OLD-SCALE',${scaleOwner},'inbound','message','DIRECT','IN_APP','Давний поиск 100%_','sent',TRUE,CURRENT_TIMESTAMP)`;
      const beforeSearchReceipt=(await db.$queryRaw`SELECT "readAt","deliveredAt",status FROM "CommunicationMessage" WHERE id=${oldSearchId}`)[0];
      assert.deepEqual(beforeSearchReceipt,{readAt:null,deliveredAt:null,status:'sent'});
      const oldSearch=await call(threadPath({phone:phones.M013,limit:'1',q:'  ДАВНИЙ поиск 100%_  '}),prof);
      assert.equal(oldSearch.code,200,JSON.stringify(oldSearch.data));
      assert.equal(oldSearch.data.query,'ДАВНИЙ поиск 100%_');
      assert.deepEqual(oldSearch.data.messages.map(row=>row.id),[oldSearchId],'Search before the limit, literal wildcard characters, exact tenant, no deleted content');
      assert.deepEqual((await db.$queryRaw`SELECT "readAt","deliveredAt",status FROM "CommunicationMessage" WHERE id=${oldSearchId}`)[0],beforeSearchReceipt,'Searching does not change the stored receipt');
    }finally{
      await db.$executeRaw`DELETE FROM "CommunicationMessage" WHERE "tenantId"=${foreignTenant.id}`;
      await db.tenant.delete({where:{id:foreignTenant.id}});
    }
    const scopedSearch=await call(threadPath({phone:phones.K011,q:'historical account'}),prof);
    assert.deepEqual(scopedSearch.data.messages.map(row=>row.id),[legacyMessage]);
    assert.deepEqual((await call(threadPath({phone:phones.L012,uei:'SHARED',q:'historical account'}),prof)).data.messages,[]);
    assert.equal((await call(threadPath({uei:'SHARED',q:'historical account'}),prof)).code,400,'Ambiguous code never searches both accounts');
    assert.equal((await call(threadPath({uei:'0000',q:'historical account'}),prof)).code,400,'Universal unassigned code is not a contact identity');
    const emailThreadSearch=await call(threadPath({phone:phones.A001,uei:'A001',externalThreadId:emailA,q:'EMAIL FROM'}),prof);
    assert.deepEqual(emailThreadSearch.data.messages.map(row=>row.id),[emailSent.id]);
    const systemThreadSearch=await call(threadPath({phone:phones.A001,uei:'A001',q:'actual service event'}),prof);
    assert.deepEqual(systemThreadSearch.data.messages.map(row=>row.id),['notification:'+systemNotice.id]);
    const telegramThreadSearch=await call(threadPath({externalThreadId:externalB,q:'from telegram'}),prof);
    assert.deepEqual(telegramThreadSearch.data.messages.map(row=>row.id),[extRows.find(row=>row.externalThreadId===externalB).id]);
    assert.equal(telegramThreadSearch.data.messages[0].readAt,null,'Search is read-only for Telegram too');
    assert.deepEqual((await call(threadPath({phone:phones.M013,q:'no such message'}),prof)).data,{query:'no such message',messages:[]});
    assert.ok(Array.isArray((await call(threadPath({phone:phones.M013,limit:'1',q:' '}),prof)).data),'Existing blank-query protocol is unchanged');
    console.log('PASS Professional search: original old text before recent limit, literal case-insensitive match, exact tenant/account/peer, native/email/Telegram/system, read-only and deleted content hidden');
    console.log('PASS real isolated PostgreSQL/HTTP: User creates and sends, Professional reads and replies, User reads, same conversation, unauthorised contacts denied');
    // Support is an official platform dialogue, not a fabricated professional,
    // tenant or contact. Use the same real auth guards and a fake external transport.
    supportAdmin=await db.platformAccount.create({data:{email:randomUUID()+'@example.invalid',passwordHash:'fixture'}});
    await db.platformAdmin.create({data:{platformAccountId:supportAdmin.id}});
    const adminToken=await jwt.signAsync({sub:supportAdmin.id,tenantId,role:'OWNER'});
    const userSupport='/account/support',profSupport='/platform-support',adminSupport='/saas-admin/support';
    const originalTenants=await db.tenant.count(),originalPeople=await db.person.count({where:{tenantId}});
    assert.deepEqual((await call(userSupport,stranger)).data,{id:'support',title:'Поддержка',body:'',lastMessageAt:null,unreadCount:0});
    assert.equal(await db.platformSupportThread.count({where:{accountId:clients[2]}}),0);
    assert.deepEqual((await call(userSupport+'/messages',stranger)).data,[]);
    assert.equal((await call(profSupport,stranger)).code,401);
    assert.equal((await call(adminSupport,prof)).code,403);
    const forgedProf=await jwt.signAsync({sub:platform.id,tenantId:'foreign-tenant',role:'OWNER'});
    assert.equal((await call(profSupport,forgedProf)).code,403);
    const pngData='iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a/lwAAAAASUVORK5CYII=';
    const screenshot={name:'Экран.png',type:'image/png',size:Buffer.from(pngData,'base64').length,dataUrl:'data:image/png;base64,'+pngData};
    const requestBody={body:'Нужна помощь',attachments:[screenshot],clientMessageId:'same-support-request'};
    const [submission,retry]=await Promise.all([call(userSupport+'/messages',stranger,'POST',requestBody),call(userSupport+'/messages',stranger,'POST',requestBody)]);
    assert.equal(submission.code,201,JSON.stringify(submission.data));assert.equal(retry.code,201,JSON.stringify(retry.data));assert.equal(submission.data.id,retry.data.id);
    assert.equal(submission.data.conversationId,'support');assert.deepEqual(submission.data.attachments,[screenshot]);
    assert.equal(supportPush.filter(([kind,id])=>kind==='admin'&&id===supportAdmin.id).length,1,'One persisted message, one admin alert, no duplicate retry');
    assert.equal((await call(userSupport+'/messages',stranger,'POST',{...requestBody,body:'Другой текст'})).code,400);
    assert.equal((await call(userSupport+'/messages',stranger,'POST',{attachments:[{...screenshot,dataUrl:'data:image/png;base64,PGgxPkhlbGxvPC9oMT4='}]})).code,400);
    const earlyNotice=await platformNotices.createForTenantOwner(tenantId,{type:'ACCESS_STATUS_CHANGED',title:'Техническое уведомление до диалога'});
    assert.equal((await call(adminSupport,adminToken)).data.length,1,'Historic platform events never create an Admin incoming thread');
    assert.ok((await call(profSupport+'/messages',prof)).data.some(row=>row.id==='notice:'+earlyNotice.id));
    assert.equal((await call(profSupport+'/read',prof,'POST',{messageIds:['notice:'+earlyNotice.id]})).data.unreadCount,0);
    await db.tenantAccess.update({where:{tenantId},data:{status:'SUSPENDED'}});
    const profRequest=await call(profSupport+'/messages',prof,'POST',{body:'Поддержка профессионала',clientMessageId:'prof-request'});
    assert.equal(profRequest.code,201,JSON.stringify(profRequest.data));
    assert.equal(await db.tenant.count(),originalTenants);assert.equal(await db.person.count({where:{tenantId}}),originalPeople);
    const adminRows=(await call(adminSupport,adminToken)).data;
    assert.equal(adminRows.length,2);
    const clientRow=adminRows.find(row=>row.role==='USER'),profRow=adminRows.find(row=>row.role==='PROFESSIONAL');
    assert.equal(clientRow.unreadCount,1);assert.equal(profRow.unreadCount,1);
    const fromClient=await call(adminSupport+'/'+clientRow.id+'/messages',adminToken);
    assert.deepEqual(fromClient.data.map(row=>row.id),[submission.data.id]);assert.equal(fromClient.data[0].readAt,null);
    assert.equal((await call(adminSupport+'/'+clientRow.id+'/read',adminToken,'POST',{messageIds:[]})).data.unreadCount,1);
    assert.equal((await call(adminSupport+'/'+clientRow.id+'/read',adminToken,'POST',{messageIds:[profRequest.data.id]})).data.unreadCount,1);
    assert.equal((await call(adminSupport+'/'+clientRow.id+'/read',adminToken,'POST',{messageIds:[submission.data.id]})).data.unreadCount,0);
    const supportPdfBytes=Buffer.from('%PDF-1.4\n%%EOF\n');
    const supportPdf={name:'Документ.pdf',type:'application/pdf',size:supportPdfBytes.length,dataUrl:'data:application/pdf;base64,'+supportPdfBytes.toString('base64')};
    const screenHeader=Buffer.from('00000014667479706d703432000000006d703432','hex');
    const screenVideo={name:'Запись.mp4',type:'video/mp4',size:screenHeader.length,dataUrl:'data:video/mp4;base64,'+screenHeader.toString('base64')};
    const replyOne=await call(adminSupport+'/'+clientRow.id+'/messages',adminToken,'POST',{body:'Ответ поддержки 1',attachments:[supportPdf],clientMessageId:'support-reply-1'});
    const replyTwo=await call(adminSupport+'/'+clientRow.id+'/messages',adminToken,'POST',{body:'Ответ поддержки 2',attachments:[screenVideo],clientMessageId:'support-reply-2'});
    assert.equal(replyOne.code,201,JSON.stringify(replyOne.data));assert.equal(replyTwo.code,201);assert.deepEqual(replyOne.data.attachments,[supportPdf]);assert.deepEqual(replyTwo.data.attachments,[screenVideo]);
    assert.ok(supportPush.filter(([kind,id])=>kind==='user'&&id===clients[2]).length===2);
    assert.equal((await call(userSupport,b)).data.unreadCount,0);assert.deepEqual((await call(userSupport+'/messages',b)).data,[]);
    await call(userSupport+'/read',b,'POST',{messageIds:[replyOne.data.id]});
    assert.equal((await call(userSupport,stranger)).data.unreadCount,2);
    assert.deepEqual(await new AccountUnreadService(db).summary(clients[2]),{total:2,byTenant:[],supportUnreadCount:2});
    assert.equal(await new WebPushService(db).globalUnreadCount(clients[2]),2);
    assert.equal((await call(userSupport+'/read',stranger,'POST',{messageIds:[replyOne.data.id]})).data.unreadCount,1,'Only messages actually shown are acknowledged');
    const originalNotice=await platformNotices.createForTenantOwner(tenantId,{type:'CAPABILITY_CHANGED',title:'Изменились права'});
    const profReply=await call(adminSupport+'/'+profRow.id+'/messages',adminToken,'POST',{body:'Ответ профессионалу'});
    assert.equal(profReply.code,201);
    const adminContext=(await call(adminSupport+'/'+profRow.id+'/messages',adminToken)).data;
    assert.deepEqual(adminContext.filter(row=>row.direction==='system').map(row=>row.id),['notice:'+earlyNotice.id,'notice:'+originalNotice.id]);
    await call(adminSupport+'/'+profRow.id+'/read',adminToken,'POST',{messageIds:['notice:'+originalNotice.id]});
    assert.equal((await db.platformNotice.findUnique({where:{id:originalNotice.id}})).readAt,null,'Admin display never acknowledges on behalf of Professional');
    const profHistory=(await call(profSupport+'/messages',prof)).data;
    assert.ok(profHistory.some(row=>row.id==='notice:'+originalNotice.id&&row.direction==='system'));
    assert.equal(profHistory.filter(row=>row.id==='notice:'+originalNotice.id).length,1);
    assert.equal((await call(profSupport,prof)).data.unreadCount,2);
    assert.equal((await call(profSupport+'/read',prof,'POST',{messageIds:['notice:'+originalNotice.id]})).data.unreadCount,1);
    assert.ok((await db.platformNotice.findUnique({where:{id:originalNotice.id}})).readAt);
    assert.equal((await call(profSupport+'/read',prof,'POST',{messageIds:[profReply.data.id]})).data.unreadCount,0);
    assert.deepEqual((await call(adminSupport+'/'+clientRow.id+'/channels',adminToken)).data.channels,['IN_APP']);
    assert.equal((await call(adminSupport+'/'+clientRow.id+'/messages',adminToken,'POST',{body:'No external',channel:'EMAIL'})).code,400);
    await db.$executeRaw`UPDATE "PlatformAccount" SET "emailVerifiedAt"=CURRENT_TIMESTAMP WHERE id=${platform.id}`;
    await db.platformNotificationPreference.upsert({where:{tenantId_platformAccountId:{tenantId,platformAccountId:platform.id}},create:{tenantId,platformAccountId:platform.id,emailEnabled:false},update:{emailEnabled:false}});
    assert.deepEqual((await call(adminSupport+'/'+profRow.id+'/channels',adminToken)).data.channels,['IN_APP']);
    await db.platformNotificationPreference.update({where:{tenantId_platformAccountId:{tenantId,platformAccountId:platform.id}},data:{emailEnabled:true}});
    assert.deepEqual((await call(adminSupport+'/'+profRow.id+'/channels',adminToken)).data.channels,['IN_APP','EMAIL']);
    const mail=await call(adminSupport+'/'+profRow.id+'/messages',adminToken,'POST',{body:'Технический ответ',channel:'EMAIL',clientMessageId:'support-email'});
    assert.equal(mail.code,201,JSON.stringify(mail.data));assert.equal(mail.data.status,'sent');assert.equal(mail.data.channel,'EMAIL');
    assert.equal(supportMail.length,1);assert.equal(supportMail[0].to,platform.email);assert.equal((await call(profSupport,prof)).data.unreadCount,0);
    assert.equal((await call(adminSupport+'/'+profRow.id+'/messages',adminToken,'POST',{body:'Технический ответ',channel:'EMAIL',clientMessageId:'support-email'})).data.id,mail.data.id);
    assert.equal(supportMail.length,1);
    assert.equal((await call(adminSupport+'/'+profRow.id+'/messages',adminToken,'POST',{body:'Telegram',channel:'TELEGRAM'})).code,400);
    const supportSearch=(await call(userSupport+'/messages?q='+encodeURIComponent('ответ поддержки 1'),stranger)).data;
    assert.deepEqual(supportSearch.map(row=>row.id),[replyOne.data.id]);assert.equal((await call(userSupport,stranger)).data.unreadCount,1);
    console.log('PASS actual platform support HTTP/PostgreSQL: User without tenant, exact Professional membership while suspended, admin-only list/reply, screenshot validation, idempotency, exact unread/observed reads, original technical notice, truthful configured administrative email, push recipients and search');

  } finally{
    if(tenant){await db.$executeRaw`DELETE FROM "NotificationDelivery" WHERE "tenantId"=${tenant.id}`;await db.$executeRaw`DELETE FROM "Notification" WHERE "tenantId"=${tenant.id}`;await db.$executeRaw`DELETE FROM "CommunicationMessage" WHERE "tenantId"=${tenant.id}`;await db.$executeRaw`DELETE FROM "MessengerConversation" WHERE "tenantId"=${tenant.id}`;await db.tenant.delete({where:{id:tenant.id}});}
    if(clients.length)await db.account.deleteMany({where:{id:{in:clients}}});
    if(supportAdmin)await db.platformAccount.delete({where:{id:supportAdmin.id}});
    if(platform)await db.platformAccount.delete({where:{id:platform.id}});
    await api.close();
  }
});
