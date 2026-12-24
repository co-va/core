import test from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {randomUUID} from 'node:crypto';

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
  const MessengerCoreService=service('communication/messenger-core.service','MessengerCoreService');
  const SaasAccessService=service('saas-access/saas-access.service','SaasAccessService');
  const db=new PrismaService();
  const access=new SaasAccessService(db);
  const notices=[];
  const communications=new CommunicationService(db,{}, {pushToTenantOwner:async(t,p)=>{notices.push([t,p]);return {sent:1,failed:0};}});
  const messenger=new MessengerCoreService(db,communications);
  const contacts=new AccountContactsService(db,{accountConsentState:async()=>({consents:[]})},{},{},{});
  const {Module}=req('@nestjs/common'),{NestFactory}=req('@nestjs/core'),{JwtModule,JwtService}=req('@nestjs/jwt');
  class FixtureApp {}
  Module({imports:[JwtModule.register({secret:randomUUID()})],controllers:[AccountMessengerController,CommunicationController,ProfessionalMessengerController],providers:[
    AccountGuard,JwtAuthGuard,{provide:PrismaService,useValue:db},{provide:AccountContactsService,useValue:contacts},
    {provide:SaasAccessService,useValue:access},{provide:MessengerCoreService,useValue:messenger},{provide:CommunicationService,useValue:communications},
    ...[['telegram-bot.service','TelegramBotService'],['professional-email.service','ProfessionalEmailService'],['communication-history.service','CommunicationHistoryService'],['communication-dispatch.service','CommunicationDispatchService'],['communication-broadcast.service','CommunicationBroadcastService']].map(([file,name])=>({provide:service('communication/'+file,name),useValue:{}})),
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
    const seed=async(key,link)=>{
      const phone='+799'+String(parseInt(randomUUID().slice(0,8),16)%100000000).padStart(8,'0');
      const account=await db.account.create({data:{email:randomUUID()+'@example.invalid',phone,name:key,passwordHash:'fixture'}});
      clients.push(account.id);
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
    console.log('PASS real isolated PostgreSQL/HTTP: User creates and sends, Professional reads and replies, User reads, same conversation, unauthorised contacts denied');
  } finally{
    if(tenant){await db.$executeRaw`DELETE FROM "CommunicationMessage" WHERE "tenantId"=${tenant.id}`;await db.$executeRaw`DELETE FROM "MessengerConversation" WHERE "tenantId"=${tenant.id}`;await db.tenant.delete({where:{id:tenant.id}});}
    if(clients.length)await db.account.deleteMany({where:{id:{in:clients}}});
    if(platform)await db.platformAccount.delete({where:{id:platform.id}});
    await api.close();
  }
});
