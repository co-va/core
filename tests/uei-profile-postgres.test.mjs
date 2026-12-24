import test from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {readFileSync} from 'node:fs';
import {randomUUID} from 'node:crypto';

test('authenticated UEI writes preserve concurrent links and User profile data survives reload', {skip:process.env.UEI_PROFILE_TEST!=='isolated-postgres',timeout:60_000}, async()=>{
  const url=new URL(process.env.DATABASE_URL);
  assert.equal(url.hostname,'127.0.0.1');assert.equal(url.port,'54329');assert.equal(url.pathname,'/book_staging');
  const req=createRequire(new URL('../server/package.json',import.meta.url));
  const service=(file,name)=>req('./dist/'+file+'.js')[name];
  const PrismaService=service('prisma.service','PrismaService');
  const AccountRuntimeController=service('account/account-runtime.controller','AccountRuntimeController');
  const AccountGuard=service('account/account.guard','AccountGuard');
  const AccountMessengerController=service('account-contacts/account-messenger.controller','AccountMessengerController');
  const AccountContactsService=service('account-contacts/account-contacts.service','AccountContactsService');
  const SaasAccessService=service('saas-access/saas-access.service','SaasAccessService');
  const OnlineBookingController=service('online-booking/online-booking.controller','OnlineBookingController');
  const OnlineAccountGuard=service('online-booking/account.guard','AccountGuard');
  const CommunicationService=service('communication/communication.service','CommunicationService');
  const MessengerCoreService=service('communication/messenger-core.service','MessengerCoreService');
  const BusinessStateController=service('business-state/business-state.controller','BusinessStateController');
  const AccountApiUnreadController=service('account-unread/account-unread.controller','AccountApiUnreadController');
  const AccountUnreadService=service('account-unread/account-unread.service','AccountUnreadService');
  const NotificationService=service('notification/notification.service','NotificationService');
  const NotificationDeliveryLogService=service('notification/notification-delivery-log.service','NotificationDeliveryLogService');
  const WebPushService=service('notification/web-push.service','WebPushService');
  const JwtAuthGuard=service('auth/jwt-auth.guard','JwtAuthGuard');
  const BusinessStateService=service('business-state/business-state.service','BusinessStateService');
  const OnlineBookingService=service('online-booking/online-booking.service','OnlineBookingService');
  const PersonIdentityService=service('online-booking/person-identity.service','PersonIdentityService');
  const AccountDocumentService=service('document-registry/account-document.service','AccountDocumentService');
  const {deletePersonChainInTx}=req('./dist/business-state/person-deletion.js');
  const db=new PrismaService();
  const business=new BusinessStateService(db,{}, {});
  const identity=new PersonIdentityService(business,db);
  const documents={publicTerms:async()=>({key:'fixture-terms',version:1}),accept:async()=>{}};
  const online=new OnlineBookingService(db,{},documents,business,{}, {}, {},identity,{}, {}, {}, {assertRealOperationsAllowed:async()=>{}});
  const directNotices=[];
  const communications=new CommunicationService(db,business,{pushToTenantOwner:async(...args)=>{directNotices.push(args);}});
  const messenger=new MessengerCoreService(db,communications,{queueDirectChatPush:async()=>{}});
  const {Module}=req('@nestjs/common'),{NestFactory}=req('@nestjs/core'),{JwtModule,JwtService}=req('@nestjs/jwt');
  const stubs=[
    ['account/account-record.service','AccountRecordService'],['account/account-contact-record.service','AccountContactRecordService'],
    ['email-verification/email-verification.service','EmailVerificationService'],['notification/web-push.service','WebPushService'],
    ['history/history.service','HistoryService'],['event/event.service','EventService'],['note/note.service','NoteService'],
    ['notification/notification-event.service','NotificationEventService'],['profile/profile.service','ProfileService'],
    ['time/time.service','TimeService'],
    ['tenant-document-archive/consent-policy.service','ConsentPolicyService'],
  ];
  class FixtureApp {}
  Module({imports:[JwtModule.register({secret:randomUUID()})],controllers:[AccountRuntimeController,BusinessStateController,AccountApiUnreadController,AccountMessengerController,OnlineBookingController],providers:[AccountUnreadService,
    JwtAuthGuard,AccountGuard,OnlineAccountGuard,{provide:CommunicationService,useValue:communications},{provide:MessengerCoreService,useValue:messenger},
    {provide:PersonIdentityService,useValue:identity},{provide:NotificationService,useValue:{}},{provide:PrismaService,useValue:db},{provide:BusinessStateService,useValue:business},
    {provide:OnlineBookingService,useValue:online},{provide:AccountDocumentService,useValue:documents},
    {provide:AccountContactsService,useValue:new AccountContactsService(db,{accountConsentState:async()=>({consents:[]})},{},{},{})},
    {provide:SaasAccessService,useValue:{assertRealOperationsAllowed:async()=>{}}},
    ...stubs.map(([file,name])=>({provide:service(file,name),useValue:{}})),
  ]})(FixtureApp);
  const api=await NestFactory.create(FixtureApp,{logger:false,abortOnError:false,bodyParser:false});
  api.use(req('express').json({limit:'50mb'}));
  const tenants=[],platforms=[],accounts=[];
  try {
    await api.listen(0,'127.0.0.1');const jwt=api.get(JwtService);online.jwt=jwt;
    const base=await api.getUrl();
    const tenant=await db.tenant.create({data:{name:'Isolated UEI concurrency'}});tenants.push(tenant.id);
    const tid=tenant.id;
    const platform=await db.platformAccount.create({data:{email:randomUUID()+'@example.invalid',passwordHash:'fixture'}});platforms.push(platform.id);
    await db.membership.create({data:{tenantId:tid,platformAccountId:platform.id,role:'OWNER'}});
    const ownerHeaders={authorization:'Bearer '+await jwt.signAsync({sub:platform.id,tenantId:tid,role:'OWNER'}),'Content-Type':'application/json'};
    const get=async()=>{const r=await fetch(base+'/business-state',{headers:ownerHeaders});assert.equal(r.status,200);return (await r.json()).uei;};
    const save=(uei,expectedUEI)=>fetch(base+'/business-state/uei',{method:'PUT',headers:ownerHeaders,body:JSON.stringify({uei,expectedUEI})});
    const key1='linked-1',key2='linked-2';
    for(const key of [key1,key2])await db.person.create({data:{tenantId:tid,key,data:{key,name:key}}});
    const entity=(id,person)=>({uei:id,owner:{type:'person',id:person},members:['person:'+person],history:[],reserved:true});
    const empty=await get();
    const first={entities:{A001:entity('A001',key1)},relations:{['person:'+key1]:'A001'},revoked:[]};
    const second={entities:{B001:entity('B001',key2)},relations:{['person:'+key2]:'B001'},revoked:[]};
    const race=await Promise.all([save(first,empty),save(second,empty)]);
    assert.deepEqual(race.map(r=>r.status).sort(),[200,409]);
    const current=await get();
    const merged={entities:{...first.entities,...second.entities},relations:{...first.relations,...second.relations},revoked:[]};
    const retry=await save(merged,current);assert.equal(retry.status,200,await (retry.ok?Promise.resolve(''):retry.clone().text()));
    assert.deepEqual(await get(),merged);
    assert.equal((await save(empty,{})).status,400);
    assert.deepEqual(await get(),merged);
    // Explicit import writes the same UEI base; a tab with an earlier snapshot must not erase it.
    let imported,releaseImport,importReady;
    const importBarrier=new Promise(resolve=>releaseImport=resolve), ready=new Promise(resolve=>importReady=resolve);
    const importing=db.$transaction(async tx=>{
      imported=await business.importPerson(tid,{name:'Isolated imported person',uei:'C001'},'',tx);
      importReady();await importBarrier;
    });
    try {
      await Promise.race([ready,importing.then(()=>{throw Error('import exited before fixture barrier')})]);
      const stale=save(first,merged);
      await new Promise(resolve=>setTimeout(resolve,30));
      releaseImport(); await importing;
      assert.equal((await stale).status,409);
    } finally {releaseImport();await importing;}
    const withImport=await get();
    assert.equal(withImport.relations['person:'+imported],'C001');
    assert.equal(withImport.relations['person:'+key1],'A001');assert.equal(withImport.relations['person:'+key2],'B001');
    // Keep an unrelated exact link while deleting the imported person using actual deletion.
    let releaseDelete,deleteReady;
    const deleteBarrier=new Promise(resolve=>releaseDelete=resolve), deletedReady=new Promise(resolve=>deleteReady=resolve);
    const deleting=db.$transaction(async tx=>{
      await deletePersonChainInTx(tx,tid,imported,async()=>{throw Error('fixture has no visits')});
      deleteReady(); await deleteBarrier;
    });
    try {
      await Promise.race([deletedReady,deleting.then(()=>{throw Error('deletion exited before fixture barrier')})]);
      const stale=save(withImport,withImport);
      await new Promise(resolve=>setTimeout(resolve,30));
      releaseDelete(); await deleting;
      assert.equal((await stale).status,409);
    } finally {releaseDelete();await deleting;}
    const afterDelete=await get();
    assert.equal(afterDelete.relations['person:'+imported],undefined);
    assert.equal(afterDelete.relations['person:'+key1],'A001');assert.equal(afterDelete.relations['person:'+key2],'B001');
    assert.equal(await db.person.count({where:{tenantId:tid,key:imported}}),0);
    // User account profile round-trip preserves additional display-only Telegrams and exact photo.
    const realPhoto='data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jf5sAAAAASUVORK5CYII=';
    const tooBig='data:image/png;base64,'+'A'.repeat(5_000_000);
    const email=randomUUID()+'@example.invalid';
    const phone='+799'+String(parseInt(randomUUID().slice(0,8),16)%100000000).padStart(8,'0');
    const registration={email,phone,name:'Synthetic Profile',password:'isolated-password',accountTerms:{key:'fixture-terms',version:1,accepted:true},
      profileData:{photo:realPhoto,telegrams:['@fixture_one','@fixture_two','@fixture_one',42]}};
    const post=body=>fetch(base+'/account/register',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
    const forged=await post({...registration,telegramId:'987654321'});
    assert.equal(forged.status,400);assert.equal(await db.account.count({where:{email}}),0);
    assert.equal(await db.accountContact.count({where:{type:'TELEGRAM',value:'987654321'}}),0);
    const invalid=await post({...registration,profileData:{photo:tooBig}});
    assert.equal(invalid.status,400);assert.equal(await db.account.count({where:{email}}),0);
    const registered=await post(registration);
    assert.equal(registered.status,201,await (registered.ok?Promise.resolve(''):registered.clone().text()));
    const session=await registered.json();accounts.push(session.account.id);
    const accountId=session.account.id;
    const headers={authorization:'Bearer '+session.accessToken,'Content-Type':'application/json'};
    const me=async()=>{const r=await fetch(base+'/account/me',{headers});assert.equal(r.status,200);return r.json();};
    assert.deepEqual((await me()).profileData.telegrams,['@fixture_one','@fixture_two']);
    assert.equal((await me()).profileData.photo,realPhoto);
    await db.account.update({where:{id:accountId},data:{telegramId:'123456789'}});
    const update=body=>fetch(base+'/account/me',{method:'PUT',headers,body:JSON.stringify(body)});
    const saved=await update({telegramId:'123456789',profileData:{telegrams:['@extra_3','@extra_4'],photo:realPhoto}});
    assert.equal(saved.status,200,await (saved.ok?Promise.resolve(''):saved.clone().text()));
    assert.deepEqual((await saved.json()).profileData.telegrams,['@extra_3','@extra_4']);
    const actualContacts=await db.accountContact.findMany({where:{accountId},orderBy:{type:'asc'}});
    assert.deepEqual(actualContacts.filter(row=>row.type==='TELEGRAM').map(row=>row.value),['123456789']);
    const before=await me();
    assert.equal((await update({telegramId:'987654321',name:'Must Not Claim'})).status,400);
    assert.equal(await db.accountContact.count({where:{type:'TELEGRAM',value:'987654321'}}),0);
    assert.deepEqual(await me(),before);
    assert.equal((await update({name:'Must Not Change',profileData:{photo:tooBig,telegrams:['@must_not_change']}})).status,400);
    assert.deepEqual(await me(),before);
    assert.deepEqual(await db.accountContact.findMany({where:{accountId},orderBy:{type:'asc'}}),actualContacts);
    const unrelated=await update({name:'Synthetic Profile Updated'});
    assert.equal(unrelated.status,200);
    assert.deepEqual(await db.accountContact.findMany({where:{accountId},orderBy:{type:'asc'}}),actualContacts,'Unchanged phone/email keep original contact ID and ownership timestamps');
    assert.deepEqual((await me()).profileData.telegrams,['@extra_3','@extra_4']);
    assert.equal((await me()).profileData.photo,realPhoto);
    // Global profile and every explicitly linked Prof card are one save, not
    // a committed account followed by independent best-effort Person updates.
    const anotherTenant=await db.tenant.create({data:{name:'Second isolated linked professional'}});
    tenants.push(anotherTenant.id);
    const photo2='data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
    const linkedRows=[];
    for(const [tenantId,key] of [[tid,'profile-link-a'],[anotherTenant.id,'profile-link-b']]){
      linkedRows.push(await db.person.create({data:{tenantId,key,position:7,data:{key,name:'Independent '+key,
        note:'Keep note '+key,discountPercent:17,phones:[phone],emails:['independent@example.invalid'],
        photo:realPhoto,accounts:[accountId]}}}));
    }
    const unrelatedRow=await db.person.create({data:{tenantId:tid,key:'profile-unrelated',data:{key:'profile-unrelated',
      name:'Same phone but unrelated',phones:[phone],accounts:[],photo:'independent-photo',discountPercent:99}}});
    const readLinked=()=>Promise.all(linkedRows.map(row=>db.person.findUnique({where:{id:row.id}})));
    const priorLinked=await readLinked(),priorAccount=await me();
    const priorContacts=await db.accountContact.findMany({where:{accountId},orderBy:{type:'asc'}});
    const originalSync=identity.syncLinkedPeople.bind(identity);
    identity.syncLinkedPeople=async(...args)=>{await originalSync(...args);throw Error('Isolated failure after actual linked person updates');};
    const changedPhone='+798'+String(parseInt(randomUUID().slice(0,8),16)%100000000).padStart(8,'0');
    try{
      const failed=await update({phone:changedPhone,profileData:{photo:photo2}});
      assert.equal(failed.status,500);
      assert.deepEqual(await me(),priorAccount);
      assert.deepEqual(await readLinked(),priorLinked);
      assert.deepEqual(await db.accountContact.findMany({where:{accountId},orderBy:{type:'asc'}}),priorContacts);
    }finally{identity.syncLinkedPeople=originalSync;}
    const recovered=await update({phone:changedPhone,profileData:{photo:photo2}});
    assert.equal(recovered.status,200,await (recovered.ok?Promise.resolve(''):recovered.clone().text()));
    assert.equal((await me()).phone,changedPhone);
    const linkedAfter=await readLinked();
    linkedAfter.forEach((row,index)=>{
      assert.equal(row.data.photo,photo2);
      assert.equal(row.data.name,priorLinked[index].data.name);
      assert.equal(row.data.note,priorLinked[index].data.note);
      assert.equal(row.data.discountPercent,17);
      assert.ok(row.data.phones.some(value=>String(value).replace(/\D/g,'')===changedPhone.replace(/\D/g,'')));
      assert.ok(row.data.emails.includes('independent@example.invalid'));
    });
    assert.deepEqual(await db.person.findUnique({where:{id:unrelatedRow.id}}),unrelatedRow);
    // Concurrent disjoint patches merge against the locked latest profile.
    const parallel=await Promise.all([update({profileData:{birthDate:'1990-01-02'}}),
      update({profileData:{links:[{type:'site',url:'https://example.invalid'}]}})]);
    assert.deepEqual(parallel.map(r=>r.status),[200,200]);
    const combined=(await me()).profileData;
    assert.equal(combined.birthDate,'1990-01-02');
    assert.deepEqual(combined.links,[{type:'site',url:'https://example.invalid'}]);
    assert.equal(combined.photo,photo2);
    console.log('PASS: PostgreSQL linked User profile and explicit Professional contacts atomic rollback/retry, independent card preservation and disjoint concurrent patches');
    // Exact account notification ownership survives a genuine phone change,
    // even if another account later acquires that same old number.
    await db.accountTenantLink.create({data:{tenantId:tid,accountId}});
    const oldPhone=(await me()).phone,oldDigits=oldPhone.replace(/\D/g,'');
    const duplicateKey='older-unrelated-same-phone';
    await db.person.create({data:{tenantId:tid,key:duplicateKey,position:0,data:{key:duplicateKey,name:'Wrong older same-phone',
      phones:[oldPhone],accounts:[]}}});
    const aliasKey='explicit-linked-alias';
    await db.person.create({data:{tenantId:tid,key:aliasKey,position:9,data:{key:aliasKey,name:'Explicit linked alias',
      phones:[oldPhone],accounts:[accountId]}}});
    const priorUei=await get();
    const groupA={...entity('E001','profile-link-a'),members:['person:profile-link-a','person:'+aliasKey]};
    const routeUei={entities:{...priorUei.entities,E001:groupA,F001:entity('F001',duplicateKey)},
      relations:{...priorUei.relations,'person:profile-link-a':'E001',['person:'+aliasKey]:'E001',['person:'+duplicateKey]:'F001'},revoked:priorUei.revoked};
    assert.equal((await save(routeUei,priorUei)).status,200);
    for(const [code,chat,verifiedAt] of [['E001','1234002',new Date('2026-12-20T10:00:00Z')],
      ['F001','1234001',new Date('2026-12-21T10:00:00Z')],['E001','1234003',null]]){
      await db.$executeRaw`INSERT INTO "CommunicationIdentity"
        ("id","tenantId","personPhone","uei","channel","externalUserId","display","verifiedAt","createdAt","updatedAt")
        VALUES (${randomUUID()},${tid},${oldDigits},${code},'TELEGRAM',${chat},'fixture',${verifiedAt},CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)`;
    }
    const deliveryLog=new NotificationDeliveryLogService(db);
    const notifications=new NotificationService(db,{}, {},deliveryLog);
    const matched=await notifications.accountIdentity(tid,accountId);
    assert.equal(matched.personKey,'profile-link-a');assert.equal(matched.uei,'E001');assert.equal(matched.telegramId,'1234002');
    assert.equal(await notifications.resolveEventAccount(tid,{key:duplicateKey,phones:[oldPhone],accounts:[]}), '');
    await db.record.create({data:{tenantId:tid,recordId:'exact-record',data:{id:'exact-record',person:{key:'profile-link-a',accounts:[accountId]}}}});
    const exact1=await notifications.createInAppForAccount(tid,accountId,{type:'booking.reminder',purpose:'SERVICE',uei:'F001',
      title:'Exact private reminder',entityType:'record',entityId:'exact-record'});
    assert.equal(exact1.uei,'E001');
    const exact2=await notifications.createInAppForAccount(tid,accountId,{type:'booking.deleted',purpose:'SERVICE',
      title:'Exact private deletion',entityType:'record',entityId:'exact-deletion'});
    assert.equal((await db.$queryRaw`SELECT "accountId" FROM "Notification" WHERE id=${exact1.id}`)[0].accountId,accountId);
    const queue=async(channel,recipient)=>{
      const id=randomUUID();
      await db.$executeRaw`INSERT INTO "NotificationDelivery" ("id","tenantId","notificationId","channel","recipientKey","status")
        VALUES (${id},${tid},${exact1.id},${channel},${recipient},'created')`;
      return id;
    };
    const wrongMail=await queue('EMAIL','old-address@example.invalid'),rightMail=await queue('EMAIL',(await me()).email);
    assert.deepEqual(await notifications.emailDeliveryEligibility(tid,exact1.id,rightMail),{allowed:false,reason:'EMAIL_NOT_VERIFIED'});
    await db.$executeRaw`UPDATE "Account" SET "emailVerifiedAt"=CURRENT_TIMESTAMP WHERE id=${accountId}`;
    const wrongChat=await queue('TELEGRAM','1234001'),rightChat=await queue('TELEGRAM','1234002');
    assert.deepEqual(await notifications.emailDeliveryEligibility(tid,exact1.id,wrongMail),{allowed:false,reason:'RECIPIENT_CHANGED'});
    assert.deepEqual(await notifications.emailDeliveryEligibility(tid,exact1.id,rightMail),{allowed:true,reason:''});
    assert.deepEqual(await notifications.telegramDeliveryEligibility(tid,exact1.id,wrongChat),{allowed:false,reason:'RECIPIENT_CHANGED'});
    assert.deepEqual(await notifications.telegramDeliveryEligibility(tid,exact1.id,rightChat),{allowed:true,reason:''});
    await db.record.delete({where:{tenantId_recordId:{tenantId:tid,recordId:'exact-record'}}});
    assert.deepEqual(await notifications.emailDeliveryEligibility(tid,exact1.id,rightMail),{allowed:false,reason:'SOURCE_DELETED'});
    assert.deepEqual(await notifications.telegramDeliveryEligibility(tid,exact1.id,rightChat),{allowed:false,reason:'SOURCE_DELETED'});
    const inspected=await deliveryLog.list(tid,platform.id,{q:'Exact private reminder'});
    assert.equal(inspected.items[0].recipientName,'Independent profile-link-a');

    const legacy=async(recordId,createdAt)=>{
      const id=randomUUID();
      await db.$executeRaw`INSERT INTO "Notification" ("id","tenantId","personPhone","type","purpose","title","entityType","entityId","createdAt")
        VALUES (${id},${tid},${oldDigits},'booking.reminder','SERVICE','Legacy notice','record',${recordId},${createdAt})`;
      await db.$executeRaw`INSERT INTO "NotificationDelivery" ("id","tenantId","notificationId","channel","recipientKey","status","createdAt","deliveredAt")
        VALUES (${randomUUID()},${tid},${id},'IN_APP',${oldDigits},'delivered',${createdAt},${createdAt})`;
      return id;
    };
    const stableLegacy=await legacy('stable-legacy',new Date(Date.now()+50));
    const ambiguousLegacy=await legacy('ambiguous-legacy',new Date(Date.now()-86400000));
    const oldAccount=await db.account.findUnique({where:{id:accountId}});
    const delayedLegacy=await legacy('delayed-provenance',new Date(oldAccount.createdAt.getTime()+1));
    await db.$executeRaw`INSERT INTO "NotificationDelayedEventOutbox"
      ("id","tenantId","dedupeKey","audience","eventType","entityType","entityId","accountId","payload","scheduledFor","status","nextAttemptAt","notificationId")
      VALUES (${randomUUID()},${tid},${randomUUID()},'CLIENT','booking.reminder','record','delayed-provenance',${accountId},
        '{}'::jsonb,CURRENT_TIMESTAMP,'PROCESSED',CURRENT_TIMESTAMP,${delayedLegacy})`;
    const notificationIds=new Set([exact1.id,exact2.id,stableLegacy,delayedLegacy]);
    async function unreadFor(auth){
      const response=await fetch(base+'/account/service-unseen',{headers:auth});assert.equal(response.status,200);
      return new Set((await response.json()).items.map(row=>row.id));
    }
    assert.deepEqual(await unreadFor(headers),notificationIds);
    // Create an actual owner thread while A still holds the old phone. Do
    // not add the tenant link until the preceding notification count checks.
    const chatTenant=await db.tenant.create({data:{name:'Isolated old phone direct conversation'}});
    tenants.push(chatTenant.id);const chatTid=chatTenant.id;
    await db.person.create({data:{tenantId:chatTid,key:'old-chat-owner',data:{key:'old-chat-owner',id:'A001',
      name:'Old chat owner',accounts:[accountId],phones:[oldPhone],discountPercent:17,visits:3}}});
    const route='/account/contacts/'+chatTid+'/messenger/conversations';
    // Existing Professional message predates the new User contact chat.
    const aConversation=(await messenger.ensureDirect(chatTid,{accountId,phone:oldPhone})).id;
    const aMessage=await messenger.sendToConversation(chatTid,aConversation,'professional',{}, {body:'Private exact original account message'});
    // Replay the actual upgrade DML on populated synthetic pre-upgrade rows.
    // These are distinct from the subsequent profile-change pin fixture.
    const upgradeTenant=await db.tenant.create({data:{name:'Isolated populated communication upgrade'}});
    tenants.push(upgradeTenant.id);const upgradeTid=upgradeTenant.id;
    await db.person.create({data:{tenantId:upgradeTid,key:'upgrade-owner',data:{key:'upgrade-owner',accounts:[accountId],phones:[oldPhone]}}});
    const oldConversation=randomUUID(),unresolvedConversation=randomUUID();
    await db.$executeRaw`INSERT INTO "MessengerConversation" ("id","tenantId","type","personPhone","uei")
      VALUES (${oldConversation},${upgradeTid},'DIRECT',${oldDigits},''),(${unresolvedConversation},${upgradeTid},'DIRECT',${oldDigits},'UNPROVEN')`;
    await assert.rejects(()=>db.$executeRaw`INSERT INTO "MessengerConversation" ("id","tenantId","type","personPhone","uei")
      VALUES (${randomUUID()},${upgradeTid},'DIRECT',${oldDigits},'')`,error=>error?.meta?.code==='23505');
    const oldMessage=randomUUID(),unresolvedMessage=randomUUID();
    await db.$executeRaw`INSERT INTO "CommunicationMessage" ("id","tenantId","personPhone","uei","direction","kind","purpose","channel","body","status","conversationId","createdAt")
      VALUES (${oldMessage},${upgradeTid},${oldDigits},'','outbound','message','DIRECT','IN_APP','Existing proved row','sent',${oldConversation},CURRENT_TIMESTAMP),
             (${unresolvedMessage},${upgradeTid},${oldDigits},'UNPROVEN','outbound','message','DIRECT','IN_APP','Existing unresolved row','sent',${unresolvedConversation},CURRENT_TIMESTAMP)`;
    const communicationMigration=readFileSync(new URL('../server/prisma/migrations/20261222173300_direct_communication_account_owner/migration.sql',import.meta.url),'utf8');
    const exactConversationBackfill=communicationMigration.match(/UPDATE "MessengerConversation" c[\s\S]*?;/)?.[0];
    const exactMessageBackfill=communicationMigration.match(/UPDATE "CommunicationMessage" m[\s\S]*?;/)?.[0];
    assert.ok(exactConversationBackfill&&exactMessageBackfill);
    await db.$transaction(async tx=>{await tx.$executeRawUnsafe(exactConversationBackfill);await tx.$executeRawUnsafe(exactMessageBackfill);});
    const oldConversations=await db.$queryRaw`SELECT id,"accountId","recipientResolved" FROM "MessengerConversation" WHERE "tenantId"=${upgradeTid}`;
    const oldMessages=await db.$queryRaw`SELECT id,"accountId","recipientResolved" FROM "CommunicationMessage" WHERE "tenantId"=${upgradeTid}`;
    for(const [rows,positive,negative] of [[oldConversations,oldConversation,unresolvedConversation],[oldMessages,oldMessage,unresolvedMessage]]) {
      assert.deepEqual(rows.find(row=>row.id===positive),{id:positive,accountId,recipientResolved:true});
      assert.deepEqual(rows.find(row=>row.id===negative),{id:negative,accountId:null,recipientResolved:true});
    }
    await assert.rejects(()=>db.$executeRaw`INSERT INTO "MessengerConversation" ("id","tenantId","type","personPhone","uei","accountId","recipientResolved")
      VALUES (${randomUUID()},${upgradeTid},'DIRECT',${oldDigits},'',${accountId},TRUE)`,error=>error?.meta?.code==='23505');
    console.log('PASS: exact populated communication upgrade backfill, unresolved marker and unique bound/unbound dialog constraints');
    const legacyMessageId=randomUUID();
    await db.$executeRaw`INSERT INTO "CommunicationMessage" ("id","tenantId","personPhone","uei","direction","kind","purpose","channel","body","status","conversationId","createdAt")
      VALUES (${legacyMessageId},${chatTid},${oldDigits},'','outbound','message','DIRECT','IN_APP','Private stable legacy chat','sent',${aConversation},CURRENT_TIMESTAMP)`;
    assert.equal((await db.$queryRaw`SELECT communication_legacy_account_id(m."tenantId",m."personPhone",m."uei",m."createdAt") AS id FROM "CommunicationMessage" m WHERE m.id=${legacyMessageId}`)[0].id,accountId);
    const nextPhone='+797'+String(parseInt(randomUUID().slice(0,8),16)%100000000).padStart(8,'0');
    assert.equal((await update({phone:nextPhone})).status,200);
    assert.equal((await db.$queryRaw`SELECT "accountId" FROM "Notification" WHERE id=${stableLegacy}`)[0].accountId,accountId);
    const otherRegistration=await post({...registration,email:randomUUID()+'@example.invalid',phone:oldPhone,
      name:'Other account now owns old phone',profileData:{}});
    assert.equal(otherRegistration.status,201,await (otherRegistration.ok?Promise.resolve(''):otherRegistration.clone().text()));
    const otherSession=await otherRegistration.json();const otherId=otherSession.account.id;accounts.push(otherId);
    const otherHeaders={authorization:'Bearer '+otherSession.accessToken,'Content-Type':'application/json'};
    await db.accountTenantLink.create({data:{tenantId:tid,accountId:otherId}});
    // Execute the previous actual join against real PostgreSQL: it leaks
    // someone else's notices that were sent before phone reassignment.
    const oldJoin=await db.$queryRaw`SELECT n.id FROM "Notification" n
      JOIN "NotificationDelivery" d ON d."tenantId"=n."tenantId" AND d."notificationId"=n.id AND d."channel"='IN_APP'
      JOIN "AccountTenantLink" l ON l."accountId"=${otherId} AND l."tenantId"=n."tenantId"
      JOIN "AccountContact" c ON c."accountId"=${otherId} AND c."type"='PHONE' AND c."value"=d."recipientKey"
      WHERE n."purpose"='SERVICE' AND n."entityType"='record' AND d."readAt" IS NULL`;
    assert.ok(oldJoin.some(row=>row.id===exact1.id));assert.ok(oldJoin.some(row=>row.id===ambiguousLegacy));
    assert.deepEqual(await unreadFor(headers),notificationIds);
    assert.deepEqual(await unreadFor(otherHeaders),new Set());
    const deletionList=async auth=>(await (await fetch(base+'/account/deleted-record-history',{headers:auth})).json()).items.map(row=>row.id);
    assert.deepEqual(await deletionList(headers),[exact2.id]);assert.deepEqual(await deletionList(otherHeaders),[]);
    assert.deepEqual(new Set((await notifications.listForAccount(tid,accountId)).items.map(row=>row.id)),notificationIds);
    assert.deepEqual((await notifications.listForAccount(tid,otherId)).items,[]);
    await assert.rejects(()=>notifications.getForAccount(tid,otherId,stableLegacy),/Уведомление не найдено/);
    const push=new WebPushService(db);
    assert.equal(await push.globalUnreadCount(accountId),4);assert.equal(await push.globalUnreadCount(otherId),0);
    const seen=async auth=>(await (await fetch(base+'/account/service-unseen/seen',{method:'POST',headers:auth,
      body:JSON.stringify({tenantId:tid,recordIds:['exact-record','exact-deletion','stable-legacy','delayed-provenance','ambiguous-legacy']})})).json()).seen;
    assert.equal(await seen(otherHeaders),0);
    assert.equal((await db.$queryRaw`SELECT "readAt" FROM "NotificationDelivery" WHERE "notificationId"=${exact1.id} AND "channel"='IN_APP'`)[0].readAt,null);
    assert.equal(await seen(headers),4);
    assert.equal(await push.globalUnreadCount(accountId),0);
    // Professional audit keeps the historical unresolved fact, without exposing
    // it as the later phone owner's User notification.
    const audited=await deliveryLog.list(tid,platform.id,{q:'Legacy notice'});
    assert.ok(audited.items.some(row=>row.id==='n:'+ambiguousLegacy));
    // Old Person still carries its professional contact history. New holder
    // must not be added to that Person, acquire its pricing, or see its thread.
    await db.profile.create({data:{tenantId:chatTid,platformAccountId:platform.id,name:'Chat fixture',phones:[],emails:[],telegrams:[],customProfessions:[]}});
    assert.equal((await fetch(base+route,{headers:otherHeaders})).status,404,'Unlinked account cannot create or list a contact chat');
    // Simulate an explicit legitimate interaction via the existing first
    // access identity binder, rather than a side effect of GET chat list.
    await online.accountTenantContactContext(chatTid,otherId);
    await db.accountTenantLink.createMany({data:[{tenantId:chatTid,accountId},{tenantId:chatTid,accountId:otherId}]});
    const newB=await fetch(base+'/account/contacts/'+chatTid+'/messenger/direct',{headers:otherHeaders,method:'POST'});
    assert.equal(newB.status,201,await (newB.ok?Promise.resolve(''):newB.clone().text()));
    const bConversation=(await newB.json()).id;assert.notEqual(bConversation,aConversation);
    const otherConversations=await fetch(base+route,{headers:otherHeaders});
    assert.equal(otherConversations.status,200,await (otherConversations.ok?Promise.resolve(''):otherConversations.clone().text()));
    assert.deepEqual((await otherConversations.json()).map(row=>row.id),[bConversation]);
    assert.deepEqual((await db.person.findUnique({where:{tenantId_key:{tenantId:chatTid,key:'old-chat-owner'}}})).data.accounts,[accountId]);
    const bIdentity=await business.bookingIdentityForAccount(chatTid,otherId);
    assert.equal(bIdentity.matchedPerson.key,'account-'+otherId);
    assert.equal(bIdentity.matchedPerson.identityReview.status,'CONTACT_CONFLICT');
    assert.equal((await identity.pricePersonForBooking(chatTid,otherId)).discountPercent,0);
    assert.equal((await identity.personStats(chatTid,otherSession.account)).visits,0);
    assert.equal((await identity.pricePersonForBooking(chatTid,accountId)).discountPercent,17);
    const pinned=(await db.$queryRaw`SELECT "accountId" FROM "CommunicationMessage" WHERE id=${legacyMessageId}`)[0];
    assert.equal(pinned.accountId,accountId);
    const oldChatRows=await db.$queryRaw`SELECT m.id FROM "CommunicationMessage" m JOIN "AccountContact" c
      ON c."accountId"=${otherId} AND c."type"='PHONE' AND c."value"=m."personPhone" WHERE m."tenantId"=${chatTid}`;
    assert.ok(oldChatRows.some(row=>row.id===aMessage.id));
    const audit=async id=>(await db.$queryRaw`SELECT "status","deliveredAt","readAt","body","deletedAt" FROM "CommunicationMessage" WHERE id=${id}`)[0];
    const beforeForeign=await audit(aMessage.id),priorCount=(await db.$queryRaw`SELECT COUNT(*)::int count FROM "CommunicationMessage" WHERE "tenantId"=${chatTid}`)[0].count;
    const beforeNotices=directNotices.length;
    const request=(auth,path,method='GET',body)=>fetch(base+path,{method,headers:auth,...(body===undefined?{}:{body:JSON.stringify(body)})});
    assert.equal((await request(otherHeaders,route+'/'+aConversation+'/messages')).status,403);
    assert.equal((await request(otherHeaders,route+'/'+aConversation+'/messages','POST',{body:'Unauthorized foreign write'})).status,403);
    assert.equal((await request(otherHeaders,route+'/'+aConversation+'/read','POST',{})).status,403);
    const messageRoute='/account/contacts/'+chatTid+'/messenger/messages/';
    assert.equal((await request(otherHeaders,messageRoute+aMessage.id,'PUT',{body:'Foreign edit'})).status,403);
    assert.equal((await request(otherHeaders,messageRoute+aMessage.id,'DELETE')).status,403);
    assert.equal((await request(otherHeaders,messageRoute+aMessage.id+'/reactions','POST',{emoji:'👍'})).status,403);
    assert.deepEqual(await audit(aMessage.id),beforeForeign);
    assert.equal((await db.$queryRaw`SELECT COUNT(*)::int count FROM "CommunicationMessage" WHERE "tenantId"=${chatTid}`)[0].count,priorCount);
    assert.equal(directNotices.length,beforeNotices);
    // Exact cross-dialog reply validation before persistence and notification.
    assert.equal((await request(otherHeaders,route+'/'+bConversation+'/messages','POST',{body:'Invalid cross reply',replyToId:aMessage.id})).status,404);
    assert.equal((await db.$queryRaw`SELECT COUNT(*)::int count FROM "CommunicationMessage" WHERE "tenantId"=${chatTid}`)[0].count,priorCount);
    assert.equal(directNotices.length,beforeNotices);
    // A real transaction abort after message insert must not leave the orphan
    // or emit the owner notification.
    const transaction=db.$transaction.bind(db);
    db.$transaction=async(work,...args)=>transaction(async tx=>{
      const result=await work(tx);
      throw Error('Isolated message linkage transaction abort');
    },...args);
    try {
      await assert.rejects(()=>messenger.sendToConversation(chatTid,bConversation,'person',{phone:oldPhone,accountId:otherId},{body:'Aborted direct message'}),/transaction abort/);
    } finally {db.$transaction=transaction;}
    assert.equal((await db.$queryRaw`SELECT COUNT(*)::int count FROM "CommunicationMessage" WHERE "tenantId"=${chatTid}`)[0].count,priorCount);
    assert.equal(directNotices.length,beforeNotices);
    const ownWrite=await request(otherHeaders,route+'/'+bConversation+'/messages','POST',{body:'Valid own direct message'});
    assert.equal(ownWrite.status,201,await (ownWrite.ok?Promise.resolve(''):ownWrite.clone().text()));
    const bMessage=await ownWrite.json();assert.equal(bMessage.conversationId,bConversation);
    assert.ok(bMessage.authorParticipantId);assert.equal(directNotices.length,beforeNotices+1);
    assert.equal((await db.$queryRaw`SELECT "accountId" FROM "CommunicationMessage" WHERE id=${bMessage.id}`)[0].accountId,otherId);
    const ownerReply=await messenger.sendToConversation(chatTid,bConversation,'professional',{}, {body:'Own reply',replyToId:bMessage.id});
    assert.equal(ownerReply.replyToId,bMessage.id);
    const poll=await messenger.createPoll(chatTid,bConversation,'professional',{}, {question:'Existing direct poll?',options:['Yes','No']});
    assert.equal(poll.kind,'poll');assert.equal(poll.poll.options.length,2);
    const voted=await messenger.votePoll(chatTid,poll.id,'person',{accountId:otherId,phone:oldPhone},poll.poll.options[0].id);
    assert.equal(voted.poll.options[0].votes.length,1);
    const forward=await messenger.forwardMessage(chatTid,bMessage.id,'person',{accountId:otherId,phone:oldPhone},bConversation);
    assert.equal(forward.forwardedFromId,bMessage.id);
    const bSummary=await fetch(base+'/account/unread-summary',{headers:otherHeaders});assert.equal(bSummary.status,200);
    assert.equal((await bSummary.json()).total,2);
    assert.equal((await audit(aMessage.id)).readAt,null);assert.equal((await audit(aMessage.id)).deliveredAt,null);
    assert.equal(await push.globalUnreadCount(otherId),2);
    const bLegacy=await request(otherHeaders,'/online-booking/'+chatTid+'/account/chat');assert.equal(bLegacy.status,200);
    assert.ok(!(await bLegacy.json()).some(row=>row.id===aMessage.id||row.id===legacyMessageId));
    assert.equal((await audit(aMessage.id)).readAt,null);
    const ownRead=await request(headers,route+'/'+aConversation+'/messages');assert.equal(ownRead.status,200);
    assert.deepEqual(new Set((await ownRead.json()).map(row=>row.id)),new Set([aMessage.id,legacyMessageId]));
    assert.ok((await audit(aMessage.id)).readAt);
    const ownerList=await request(headers,route);assert.ok((await ownerList.json()).some(row=>row.id===aConversation));
    // Explicit UEI membership links Professional contact records, not distinct
    // Account identities. Ordinary groups retain their intentional membership.
    const sharedTenant=await db.tenant.create({data:{name:'Isolated explicit shared identity dialog'}});
    tenants.push(sharedTenant.id);const sharedTid=sharedTenant.id;
    for(const [key,id,label,phone] of [['shared-A',accountId,'A',nextPhone],['shared-B',otherId,'B',oldPhone]])
      await db.person.create({data:{tenantId:sharedTid,key,data:{key,name:label,accounts:[id],phones:[phone]}}});
    const sharedUEI='EXACT-SHARED';
    await db.ueiState.create({data:{tenantId:sharedTid,data:{entities:{[sharedUEI]:{uei:sharedUEI,owner:{type:'person',id:'shared-A'},
      members:['person:shared-A','person:shared-B']}},relations:{'person:shared-A':sharedUEI,'person:shared-B':sharedUEI},revoked:[]}}});
    await db.profile.create({data:{tenantId:sharedTid,platformAccountId:platform.id,name:'Shared fixture',phones:[],emails:[],telegrams:[],customProfessions:[]}});
    await db.accountTenantLink.createMany({data:[{tenantId:sharedTid,accountId},{tenantId:sharedTid,accountId:otherId}]});
    const sharedRoute='/account/contacts/'+sharedTid+'/messenger/conversations';
    const sharedA=await request(headers,'/account/contacts/'+sharedTid+'/messenger/direct','POST',{});assert.equal(sharedA.status,201);
    const sharedId=(await sharedA.json()).id;
    const sharedB=await request(otherHeaders,sharedRoute);assert.equal(sharedB.status,200);
    assert.ok(!(await sharedB.json()).some(row=>row.id===sharedId));
    const separateB=await request(otherHeaders,'/account/contacts/'+sharedTid+'/messenger/direct','POST',{});assert.equal(separateB.status,201);
    const separateId=(await separateB.json()).id;assert.notEqual(separateId,sharedId);
    const sharedNotice=await messenger.sendToConversation(sharedTid,sharedId,'professional',{}, {body:'Private direct notice for Account A'});
    const sharedRead=await request(otherHeaders,sharedRoute+'/'+sharedId+'/messages');assert.equal(sharedRead.status,403);
    const sharedOwnRead=await request(headers,sharedRoute+'/'+sharedId+'/messages');assert.equal(sharedOwnRead.status,200);
    assert.ok((await sharedOwnRead.json()).some(row=>row.id===sharedNotice.id));
    const separateRead=await request(otherHeaders,sharedRoute+'/'+separateId+'/messages');assert.equal(separateRead.status,200);
    assert.ok(!(await separateRead.json()).some(row=>row.id===sharedNotice.id));
    const ordinaryGroup=await messenger.createGroup(sharedTid,'Existing ordinary group',[{uei:sharedUEI,display:'Member'}]);
    const groupMessage=await messenger.sendToConversation(sharedTid,ordinaryGroup.id,'professional',{}, {body:'Existing ordinary group message'});
    const groupList=await request(otherHeaders,sharedRoute+'/'+ordinaryGroup.id+'/messages');assert.equal(groupList.status,200);
    assert.ok((await groupList.json()).some(row=>row.id===groupMessage.id));
    const oldWriter=await request(otherHeaders,'/online-booking/'+chatTid+'/account/chat/messages','POST',{body:'New message via existing legacy entry'});
    assert.equal(oldWriter.status,201,await (oldWriter.ok?Promise.resolve(''):oldWriter.clone().text()));
    const oldWriterMessage=await oldWriter.json();
    assert.equal(oldWriterMessage.conversationId,bConversation);
    assert.ok(oldWriterMessage.authorParticipantId);
    console.log('PASS legacy User writer uses the canonical conversation and never creates detached messages');
    console.log('PASS: PostgreSQL actual account Messenger/legacy chat routes reject foreign read/send/edit/delete/reaction on reused phone, exact owner retained, invalid reply and aborted message are atomic, valid direct reply/poll/vote/forward and badges');
    console.log('PASS: PostgreSQL previous phone-key route leaked on actual phone reuse; exact recipient Account, stable/outbox provenance, deleted history/seen and badge retain only rightful owner; verified Telegram/queued destination/forged ID protected');

    console.log('PASS: PostgreSQL owner UEI concurrent link, import and exact deletion CAS plus User account extra Telegram and lossless bounded photo');
  } finally {
    await api.close();
    if(tenants.length)await db.$executeRaw`DELETE FROM "MessengerConversation" WHERE "tenantId"=ANY(${tenants}::text[])`;
    if(tenants.length)await db.tenant.deleteMany({where:{id:{in:tenants}}});
    if(platforms.length)await db.platformAccount.deleteMany({where:{id:{in:platforms}}});
    if(accounts.length)await db.account.deleteMany({where:{id:{in:accounts}}});
    await db.$disconnect();
  }
});
