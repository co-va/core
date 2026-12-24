import test from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {randomUUID} from 'node:crypto';
import {readFileSync} from 'node:fs';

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
  const notices=[];
  const business=new BusinessStateService(db,{},{});
  const communications=new CommunicationService(db,business, {pushToTenantOwner:async(t,p)=>{notices.push([t,p]);return {sent:1,failed:0};}});
  const messenger=new MessengerCoreService(db,communications);
  const dispatch=new CommunicationDispatchService(communications,{},messenger,{},{isAvailable:async()=>false},access);
  const contacts=new AccountContactsService(db,{accountConsentState:async()=>({consents:[]})},{},{},{});
  const {Module}=req('@nestjs/common'),{NestFactory}=req('@nestjs/core'),{JwtModule,JwtService}=req('@nestjs/jwt');
  class FixtureApp {}
  Module({imports:[JwtModule.register({secret:randomUUID()})],controllers:[AccountMessengerController,CommunicationController,ProfessionalMessengerController],providers:[
    AccountGuard,JwtAuthGuard,{provide:PrismaService,useValue:db},{provide:AccountContactsService,useValue:contacts},
    {provide:SaasAccessService,useValue:access},{provide:BusinessStateService,useValue:business},{provide:CommunicationDispatchService,useValue:dispatch},{provide:MessengerCoreService,useValue:messenger},{provide:CommunicationService,useValue:communications},
    ...[['telegram-bot.service','TelegramBotService'],['professional-email.service','ProfessionalEmailService'],['communication-history.service','CommunicationHistoryService'],['communication-broadcast.service','CommunicationBroadcastService']].map(([file,name])=>({provide:service('communication/'+file,name),useValue:{}})),
  ]})(FixtureApp);
  const api=await NestFactory.create(FixtureApp,{logger:false,abortOnError:false});
  let tenant,platform;
  const clients=[];
  try {
    await api.listen(0,'127.0.0.1');
    const jwt=api.get(JwtService),base=await api.getUrl();
    tenant=await db.tenant.create({data:{name:'Isolated messenger '+randomUUID()}});
    const tenantId=tenant.id;
    await db.tenantAccess.create({data:{tenantId,status:'ACTIVE',commercialMode:'LIVE'}});
    platform=await db.platformAccount.create({data:{email:randomUUID()+'@example.invalid',passwordHash:'fixture'}});
    await db.profile.create({data:{tenantId,platformAccountId:platform.id,name:'Fixture',phones:[],emails:[],telegrams:[],customProfessions:[]}});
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
    assert.equal((await call(user+'/conversations/'+id+'/messages',b)).code,403);
    assert.deepEqual((await call(user+'/conversations',b)).data,[]);
    const fromUser=await call(pro+'/conversations/'+id+'/messages',prof);
    assert.equal(fromUser.code,200);assert.equal(fromUser.data[0].body,'Fixture from User');assert.ok(fromUser.data[0].readAt);
    const reply=await call(pro+'/conversations/'+id+'/messages',prof,'POST',{body:'Fixture from Professional'});
    assert.equal(reply.code,201,JSON.stringify(reply.data));
    const conversation=(await call(user+'/conversations',a)).data.find(row=>row.id===id);
    assert.equal(conversation.unreadCount,1);
    const history=await call(user+'/conversations/'+id+'/messages',a);
    assert.deepEqual(history.data.map(row=>row.body),['Fixture from User','Fixture from Professional']);
    assert.ok(history.data.every(row=>row.readAt));
    assert.equal((await call(user+'/conversations',a)).data.find(row=>row.id===id).unreadCount,0);
    assert.equal(notices.length,1,'Inbound test uses the fake notification transport only');

    // Existing Professional UI sent its direct message through the old chat
    // entry point named PUSH. Verify that this already persisted conversation
    // appears in User without copying, re-sending, or creating another one.
    const historic=await seed('D004',true);
    await db.ueiState.create({data:{tenantId,data:{relations:{'person:D004':'D004'},entities:{D004:{owner:{type:'person',id:'D004'},members:['person:D004']}}}}});
    const old=await call('/communications/chat/messages',prof,'POST',{channel:'PUSH',phone:phones.D004,uei:'D004',body:'Original Professional message'});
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

    console.log('PASS real isolated PostgreSQL/HTTP: User creates and sends, Professional reads and replies, User reads, same conversation, unauthorised contacts denied');
  } finally{
    if(tenant){await db.$executeRaw`DELETE FROM "CommunicationMessage" WHERE "tenantId"=${tenant.id}`;await db.$executeRaw`DELETE FROM "MessengerConversation" WHERE "tenantId"=${tenant.id}`;await db.tenant.delete({where:{id:tenant.id}});}
    if(clients.length)await db.account.deleteMany({where:{id:{in:clients}}});
    if(platform)await db.platformAccount.delete({where:{id:platform.id}});
    await api.close();
  }
});
