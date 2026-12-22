import assert from 'node:assert/strict';
import test from 'node:test';
import {createRequire} from 'node:module';
import {randomUUID} from 'node:crypto';

test('authenticated Admin access, readiness, documents, invitations and tariff/order persistence',{skip:process.env.ADMIN_RUNTIME_TEST!=='isolated-postgres'},async()=>{
  const url=new URL(process.env.DATABASE_URL);
  assert.equal(url.hostname,'127.0.0.1');
  assert.equal(url.port,'54329');
  assert.equal(url.pathname,'/book_staging');
  const req=createRequire(new URL('../server/package.json',import.meta.url));
  const service=(file,name)=>req('./dist/'+file+'.js')[name];
  const PrismaService=service('prisma.service','PrismaService');
  const {Module}=req('@nestjs/common'),{NestFactory}=req('@nestjs/core'),{JwtModule,JwtService}=req('@nestjs/jwt');
  const jwtModule=JwtModule.register({secret:randomUUID()});
  const db=new PrismaService();
  const access=new (service('saas-access/saas-access.service','SaasAccessService'))(db);
  const documents=new (service('document-registry/document-registry.service','DocumentRegistryService'))(db);
  const fakeEmails=[],fakePush=[];
  const email={send:async(data)=>{fakeEmails.push(data);return {provider:'fixture',messageId:randomUUID()}}};
  const PlatformNoticeService=service('platform-notice/platform-notice.service','PlatformNoticeService');
  const notices=new PlatformNoticeService(db,{send:async(...data)=>{fakePush.push(data);return {sent:0,failed:0}}});
  const TenantInvitationService=service('tenant-invitation/tenant-invitation.service','TenantInvitationService');
  const invitationModule=req('./dist/tenant-invitation/tenant-invitation.service.js');
  const registration=new (service('document-registry/registration-document.service','RegistrationDocumentService'))(db);
  const invitations=new TenantInvitationService(db,email,{},registration);
  const admin=new (service('saas-admin/saas-admin.service','SaasAdminService'))(db,access,invitations,documents,email,notices);
  const catalog=new (service('saas-admin/commercial-catalog.service','CommercialCatalogService'))(db);
  const commercial=new (service('saas-admin/commercial-tenant.service','CommercialTenantService'))(db,catalog,access,email,notices);
  const readiness=new (service('saas-admin/tool-readiness.service','ToolReadinessService'))(db);
  class FixtureApp {}
  Module({imports:[jwtModule],controllers:[
    service('saas-admin/saas-admin.controller','SaasAdminController'),
    service('saas-admin/commercial-catalog.controller','CommercialCatalogController'),
    service('saas-admin/commercial-catalog.controller','CommercialPublicController'),
    service('saas-admin/commercial-tenant.controller','CommercialTenantController'),
    service('saas-admin/tool-readiness.controller','ToolReadinessController'),
  ],providers:[
    service('auth/jwt-auth.guard','JwtAuthGuard'),service('saas-admin/platform-admin.guard','PlatformAdminGuard'),
    {provide:PrismaService,useValue:db},{provide:TenantInvitationService,useValue:invitations},
    {provide:service('saas-admin/saas-admin.service','SaasAdminService'),useValue:admin},
    {provide:service('saas-admin/commercial-catalog.service','CommercialCatalogService'),useValue:catalog},
    {provide:service('saas-admin/commercial-tenant.service','CommercialTenantService'),useValue:commercial},
    {provide:service('saas-admin/tool-readiness.service','ToolReadinessService'),useValue:readiness},
    {provide:service('history/history.service','HistoryService'),useValue:{}},
    {provide:service('saas-admin/commercial-receipt.service','CommercialReceiptService'),useValue:{}},
  ]})(FixtureApp);
  const api=await NestFactory.create(FixtureApp,{logger:false,abortOnError:false});
  try{
    await api.listen(0,'127.0.0.1');
    const jwt=api.get(JwtService),base=await api.getUrl();
    await invitations.ensureStarterPlan();
    const make=async(ownerBook=false,mode='DEMO')=>{
      const t=await db.tenant.create({data:{name:'Isolated Admin '+randomUUID()}});
      const a=await db.platformAccount.create({data:{email:randomUUID()+'@example.invalid',passwordHash:'fixture'}});
      await db.membership.create({data:{tenantId:t.id,platformAccountId:a.id,role:'OWNER'}});
      await db.tenantAccess.create({data:{tenantId:t.id,isOwnerBook:ownerBook,commercialMode:mode,status:'ACTIVE'}});
      if(ownerBook)await db.platformAdmin.create({data:{platformAccountId:a.id}});
      return {id:t.id,account:a,headers:{'Content-Type':'application/json',authorization:'Bearer '+await jwt.signAsync({sub:a.id,tenantId:t.id,role:'OWNER'})}};
    };
    const owner=await make(true,'LIVE'),client=await make(),paidTenant=await make(false,'LIVE');
    const adminId=(await db.platformAdmin.findUnique({where:{platformAccountId:owner.account.id}})).id;
    const request=async(path,{method='GET',as=owner,body}={})=>{
      const res=await fetch(base+path,{method,headers:as?.headers||{'Content-Type':'application/json'},...(body===undefined?{}:{body:JSON.stringify(body)})});
      const data=await res.json().catch(()=>null);
      return {status:res.status,data};
    };
    const ok=async(path,options,status=200)=>{
      const result=await request(path,options);
      assert.equal(result.status,status,JSON.stringify(result.data));
      return result.data;
    };
    const root='/saas-admin';
    assert.equal((await request(root+'/me',{as:null})).status,401);
    assert.equal((await request(root+'/me',{as:client})).status,403);
    assert.equal((await ok(root+'/me')).id,adminId);
    const target=root+'/tenants/'+client.id+'/access';
    assert.equal((await request(target,{method:'PUT',as:client,body:{status:'SUSPENDED'}})).status,403);
    const actual=()=>db.tenantAccess.findUnique({where:{tenantId:client.id}});
    const override=await db.capability.findFirst({where:{key:'people.access',isActive:true,valueType:'BOOLEAN'}});
    assert.ok(override);
    const auditCount=()=>db.platformActivityEvent.count({where:{tenantId:client.id,eventType:{in:['ACCESS_STATUS_CHANGED','TESTER_STATUS_CHANGED','CAPABILITY_CHANGED']}}});
    const noticeCount=()=>db.platformNotice.count({where:{tenantId:client.id}});
    const auditBefore=await auditCount(),noticesBefore=await noticeCount();
    assert.equal((await request(target,{method:'PUT',body:{status:'SUSPENDED',isTester:'not-a-boolean'}})).status,400);
    assert.equal((await actual()).status,'ACTIVE');
    assert.equal((await request(target,{method:'PUT',body:{status:'SUSPENDED',capabilities:[{key:override.key,enabled:true},{key:'fixture-unknown',enabled:true}]}})).status,400);
    assert.equal((await actual()).status,'ACTIVE');
    assert.equal(await db.tenantCapabilityOverride.count({where:{tenantId:client.id}}),0);
    assert.equal(await auditCount(),auditBefore);
    assert.equal(await noticeCount(),noticesBefore);
    await ok(target,{method:'PUT',body:{status:'SUSPENDED',isTester:true,capabilities:[{key:override.key,enabled:!override.defaultEnabled}]}});
    assert.equal((await actual()).status,'SUSPENDED');
    assert.equal((await actual()).isTester,true);
    assert.equal((await db.tenantCapabilityOverride.findUnique({where:{tenantId_capabilityId:{tenantId:client.id,capabilityId:override.id}}})).enabled,!override.defaultEnabled);
    assert.ok(await auditCount()>auditBefore);
    assert.ok(await noticeCount()>noticesBefore);
    await assert.rejects(()=>access.assertRealOperationsAllowed(client.id),/временно недоступно/);
    await ok(target,{method:'PUT',body:{status:'ACTIVE',isTester:false,capabilities:[{key:override.key,inherit:true}]}});
    assert.equal((await actual()).status,'ACTIVE');
    assert.equal(await db.tenantCapabilityOverride.count({where:{tenantId:client.id}}),0);
    assert.equal((await request(root+'/tenants/'+owner.id+'/access',{method:'PUT',body:{status:'SUSPENDED'}})).status,400);
    assert.equal((await request(root+'/tenants/'+owner.id,{method:'DELETE'})).status,400);
    // Readiness and entitlement are separate. Guarded API must not be usable by ordinary OWNER.
    const readinessPath=root+'/tool-readiness';
    const readinessKey='cabinet.people';
    assert.equal((await request(readinessPath+'/'+readinessKey,{method:'PUT',as:client,body:{status:'READY'}})).status,403);
    const changed=await ok(readinessPath+'/'+readinessKey,{method:'PUT',body:{status:'TESTING'}});
    assert.ok(changed.find(x=>x.key===readinessKey&&x.status==='TESTING'&&x.enforced===true));
    assert.equal((await db.adminToolReadiness.findUnique({where:{key:readinessKey}})).status,'TESTING');

    // Isolated optional working document; version 1 remains immutable after version 2.
    const docs=root+'/document-registry',key='admin-professional-'+randomUUID();
    const draft={key,application:'professional',title:'Fixture working document',type:'CUSTOM_WORKING',purpose:'REFERENCE',edition:'1',content:'Редакция 1\nFixture first content'};
    assert.equal((await request(docs+'/drafts',{method:'POST',as:client,body:draft})).status,403);
    await ok(docs+'/drafts',{method:'POST',body:draft},201);
    assert.equal((await ok(docs+'/current')).some(row=>row.key===key),false);
    assert.equal((await ok(docs+'/drafts/'+key+'/publish',{method:'POST'},201)).version,1);
    assert.equal((await ok(docs+'/current')).find(row=>row.key===key).content,draft.content);
    assert.equal((await request(docs+'/drafts',{method:'POST',body:{...draft,application:'user'}})).status,400);
    const next={...draft,edition:'2',content:'Редакция 2\nFixture second content'};
    await ok(docs+'/drafts',{method:'POST',body:next},201);
    assert.equal((await ok(docs+'/drafts/'+key+'/publish',{method:'POST'},201)).version,2);
    assert.equal((await ok(docs+'/current')).find(row=>row.key===key).content,next.content);
    assert.equal((await ok(docs+'/versions')).find(row=>row.documentKey===key&&row.documentVersion===1).documentContent,draft.content);

    // Registration link and pending invitation deletion are real but no email/network is used.
    const link=await ok(root+'/invitations/link',{method:'POST',body:{tools:[override.key]}},201);
    assert.ok(link.id&&link.tenantId&&new URL(link.url).searchParams.get('invite'));
    assert.equal((await db.tenantInvitation.findUnique({where:{id:link.id}})).status,'PENDING');
    assert.equal((await ok(root+'/invitations/'+link.id,{method:'DELETE'})).deleted,true);
    assert.equal(await db.tenant.findUnique({where:{id:link.tenantId}}),null);

    // Draft terms do not leak into public offer until explicit publish; an old
    // pending order preserves its quoted price and access days after another edition.
    const tariff='tariff.start-plus',tariffPath=root+'/commercial-catalog/tariffs';
    const publicOffers=async()=>(await ok('/saas-commercial-public/tariffs',{as:null})).professional.find(row=>row.key===tariff);
    const oldOffer=await publicOffers();
    const revisions=await db.$queryRaw`SELECT "revision" FROM "CommercialTariffDraft" WHERE "tariffKey"=${tariff}`;
    const revision=Number(revisions[0]?.revision||0);
    const config={free:false,priceMinor:100000,referencePriceMinor:150000,periods:[
      {months:1,giftDays:0,discountPercent:0,discountMinor:0},
      {months:6,giftDays:180,discountPercent:50,discountMinor:0},
      {months:12,giftDays:360,discountPercent:0,discountMinor:200000},
    ],campaign:{enabled:false,periodMonths:6,discountType:'percent',discountValue:0,giftDays:0,startsOn:'',endsOn:'',repeatEveryMonths:0,durationDays:1}};
    assert.equal((await request(tariffPath+'/draft',{method:'PUT',as:client,body:{tariffKey:tariff,expectedRevision:revision,configuration:config}})).status,403);
    await ok(tariffPath+'/draft',{method:'PUT',body:{tariffKey:tariff,expectedRevision:revision,configuration:config}});
    assert.deepEqual(await publicOffers(),oldOffer);
    assert.equal((await request(tariffPath+'/draft',{method:'PUT',body:{tariffKey:tariff,expectedRevision:revision,configuration:config}})).status,409);
    await ok(tariffPath+'/draft/publication',{method:'PUT',body:{tariffKey:tariff,expectedRevision:revision+1,published:true}});
    const offer=await publicOffers();
    assert.equal(offer.priceMinor,100000);
    assert.equal(offer.purchasable,true);
    assert.equal(offer.periods.find(p=>p.months===6).totalMinor,300000);
    assert.equal(Object.hasOwn(offer,'configuration'),false);
    // Both calls pass the original pending check before either begins its transaction.
    const realQuery=db.$queryRawUnsafe.bind(db);
    let arrive=0,release,timeout;
    const gate=new Promise(resolve=>{release=resolve;});
    const expire=new Promise((_,reject)=>{timeout=setTimeout(()=>reject(new Error('Both invoice checks did not arrive')),8000);});
    commercial.prisma=new Proxy(db,{get(target,key){
      if(key==='$queryRawUnsafe')return async(sql,...args)=>{
        const rows=await realQuery(sql,...args);
        if(sql.includes('SELECT "id","tariffKey","periodMonths" FROM "CommercialOrder"')&&args[0]===paidTenant.id&&arrive<2){
          if(++arrive===2)release();
          await Promise.race([gate,expire]);
        }
        return rows;
      };
      const value=Reflect.get(target,key);return typeof value==='function'?value.bind(target):value;
    }});
    let orders;
    try{orders=await Promise.all([commercial.createTariffOrder(paidTenant.id,tariff,6),commercial.createTariffOrder(paidTenant.id,tariff,6)]);}
    finally{clearTimeout(timeout);commercial.prisma=db;}
    assert.equal(arrive,2);
    const [order]=orders[0].filter(row=>row.status==='PENDING');
    assert.ok(order);
    assert.equal(orders[1].filter(row=>row.status==='PENDING').length,1);
    assert.equal(orders[1].find(row=>row.status==='PENDING').id,order.id);
    assert.equal(Number(order.totalMinor),300000);
    assert.equal(Number(order.accessDays),360);
    await assert.rejects(()=>commercial.createTariffOrder(paidTenant.id,tariff,1),/неоплаченный счёт/);
    const updatedConfig={...config,priceMinor:120000};
    await ok(tariffPath+'/draft',{method:'PUT',body:{tariffKey:tariff,expectedRevision:revision+1,configuration:updatedConfig}});
    await ok(tariffPath+'/draft/publication',{method:'PUT',body:{tariffKey:tariff,expectedRevision:revision+2,published:true}});
    assert.equal((await publicOffers()).priceMinor,120000);
    const prior=(await commercial.orderHistory(paidTenant.id)).find(row=>row.id===order.id);
    assert.equal(Number(prior.totalMinor),300000);
    assert.equal(Number(prior.accessDays),360);
    const complete=root+'/commercial-tenants/'+paidTenant.id+'/orders/'+order.id+'/complete-payment';
    const receiptUrl='https://example.invalid/fixture-receipt';
    const oldEmails=fakeEmails.length;
    const paid=await ok(complete,{method:'POST',body:{receiptUrl}},201);
    assert.equal(paid.order.status,'PAID');
    assert.equal(paid.order.payments.length,1);
    assert.equal(Number(paid.order.payments[0].amountMinor),300000);
    assert.equal(paid.receipt.sentNow,true);
    assert.equal(fakeEmails.length,oldEmails+1);
    const repeated=await ok(complete,{method:'POST',body:{receiptUrl}},201);
    assert.equal(repeated.order.payments.length,1);
    assert.equal(repeated.receipt.sentNow,false);
    assert.equal(fakeEmails.length,oldEmails+1);
    console.log('PASS: real Admin rights, readiness, immutable documents, invitations and exact tariff order/payment lifecycle');
  }finally{
    // All global tariff/readiness/document changes occur only inside the
    // disposable compose database, destroyed by the existing smoke job.
    await api.close();
  }
});
