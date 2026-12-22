import test from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {randomUUID} from 'node:crypto';

test('authenticated UEI writes preserve concurrent links and User profile data survives reload', {skip:process.env.UEI_PROFILE_TEST!=='isolated-postgres',timeout:60_000}, async()=>{
  const url=new URL(process.env.DATABASE_URL);
  assert.equal(url.hostname,'127.0.0.1');assert.equal(url.port,'54329');assert.equal(url.pathname,'/book_staging');
  const req=createRequire(new URL('../server/package.json',import.meta.url));
  const service=(file,name)=>req('./dist/'+file+'.js')[name];
  const PrismaService=service('prisma.service','PrismaService');
  const AccountRuntimeController=service('account/account-runtime.controller','AccountRuntimeController');
  const AccountGuard=service('account/account.guard','AccountGuard');
  const BusinessStateController=service('business-state/business-state.controller','BusinessStateController');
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
  const online=new OnlineBookingService(db,{},documents,business,{}, {}, {},identity,{}, {}, {}, {});
  const {Module}=req('@nestjs/common'),{NestFactory}=req('@nestjs/core'),{JwtModule,JwtService}=req('@nestjs/jwt');
  const stubs=[
    ['account/account-record.service','AccountRecordService'],['account/account-contact-record.service','AccountContactRecordService'],
    ['email-verification/email-verification.service','EmailVerificationService'],['notification/web-push.service','WebPushService'],
    ['history/history.service','HistoryService'],['event/event.service','EventService'],['note/note.service','NoteService'],
    ['notification/notification-event.service','NotificationEventService'],['profile/profile.service','ProfileService'],
    ['saas-access/saas-access.service','SaasAccessService'],['time/time.service','TimeService'],
  ];
  class FixtureApp {}
  Module({imports:[JwtModule.register({secret:randomUUID()})],controllers:[AccountRuntimeController,BusinessStateController],providers:[
    JwtAuthGuard,AccountGuard,{provide:PrismaService,useValue:db},{provide:BusinessStateService,useValue:business},
    {provide:OnlineBookingService,useValue:online},{provide:AccountDocumentService,useValue:documents},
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
    const saved=await update({profileData:{telegrams:['@extra_3','@extra_4'],photo:realPhoto}});
    assert.equal(saved.status,200,await (saved.ok?Promise.resolve(''):saved.clone().text()));
    assert.deepEqual((await saved.json()).profileData.telegrams,['@extra_3','@extra_4']);
    const actualContacts=await db.accountContact.findMany({where:{accountId},orderBy:{type:'asc'}});
    assert.deepEqual(actualContacts.filter(row=>row.type==='TELEGRAM').map(row=>row.value),['123456789']);
    const before=await me();
    assert.equal((await update({name:'Must Not Change',profileData:{photo:tooBig,telegrams:['@must_not_change']}})).status,400);
    assert.deepEqual(await me(),before);
    assert.deepEqual(await db.accountContact.findMany({where:{accountId},orderBy:{type:'asc'}}),actualContacts);
    const unrelated=await update({name:'Synthetic Profile Updated'});
    assert.equal(unrelated.status,200);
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
      assert.ok(row.data.phones.some(value=>String(value).replace(/\\D/g,'')===changedPhone.replace(/\\D/g,'')));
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
    console.log('PASS: PostgreSQL owner UEI concurrent link, import and exact deletion CAS plus User account extra Telegram and lossless bounded photo');
  } finally {
    await api.close();
    if(tenants.length)await db.tenant.deleteMany({where:{id:{in:tenants}}});
    if(platforms.length)await db.platformAccount.deleteMany({where:{id:{in:platforms}}});
    if(accounts.length)await db.account.deleteMany({where:{id:{in:accounts}}});
    await db.$disconnect();
  }
});
