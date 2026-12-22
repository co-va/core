import assert from 'node:assert/strict';
import test from 'node:test';
import {createRequire} from 'node:module';
import {randomUUID} from 'node:crypto';

test('calendar account scope, atomic reconnect, provider retry and local event/record synchronization',{skip:process.env.CALENDAR_RUNTIME_TEST!=='isolated-postgres'},async()=>{
  const dbUrl=new URL(process.env.DATABASE_URL);
  assert.equal(dbUrl.hostname,'127.0.0.1');
  assert.equal(dbUrl.port,'54329');
  assert.equal(dbUrl.pathname,'/book_staging');
  const req=createRequire(new URL('../server/package.json',import.meta.url));
  const service=(file,name)=>req('./dist/'+file+'.js')[name];
  const PrismaService=service('prisma.service','PrismaService');
  const Calendar=service('online-booking/account-calendar.service','AccountCalendarService');
  const Controller=service('online-booking/account-calendar.controller','AccountCalendarController');
  const Guard=service('online-booking/account.guard','AccountGuard');
  const Tool=service('saas-access/account-tool.service','AccountToolService');
  const {Module,ServiceUnavailableException}=req('@nestjs/common'),{NestFactory}=req('@nestjs/core'),{JwtModule,JwtService}=req('@nestjs/jwt');
  const secret=randomUUID(),jwt=new JwtService({secret});
  const db=new PrismaService();
  const events=new (service('event/event.service','EventService'))(db);
  const tools=new Tool(db);
  const fakeRemote={google:new Map(),yandex:new Map()};
  let googleRows=[{id:'google-main',name:'Fixture Google',primary:true,writable:true,timeZone:'UTC'}];
  let yandexRows=[{id:'yandex-main',name:'Fixture Yandex',primary:true,writable:true,timeZone:'UTC',collectionUrl:'https://fixture.invalid/yandex'}];
  let failGoogleDelete=false,recordRows=[];
  function stored(provider,externalId,input){
    const id=externalId||randomUUID();
    const row={...input,id,href:'https://fixture.invalid/'+id,etag:randomUUID(),updated:new Date().toISOString(),allDay:false,deleted:false};
    fakeRemote[provider].set(id,row);
    return row;
  }
  const google={
    available:()=>true,authorizationUrl:state=>'https://fixture.invalid/authorize?state='+encodeURIComponent(state),
    exchangeCode:async code=>({accessToken:code,refreshToken:'fixture-refresh'}),
    calendars:async()=>googleRows,
    events:async()=>({items:[...fakeRemote.google.values()],nextSyncToken:'fixture-token',fullSync:true}),
    upsertEvent:async(_credentials,_calendar,externalId,input)=>stored('google',externalId,input),
    deleteEvent:async(_credentials,_calendar,externalId)=>{
      if(failGoogleDelete)throw new ServiceUnavailableException('Isolated Google DELETE timeout');
      fakeRemote.google.delete(externalId);
    },
    watch:async()=>null,
  };
  const yandex={
    available:()=>true,calendars:async()=>yandexRows,
    events:async()=>({items:[...fakeRemote.yandex.values()]}),
    upsertEvent:async(_credentials,_collection,_href,externalId,input)=>stored('yandex',externalId,input),
    deleteEvent:async(_credentials,href)=>{
      const row=[...fakeRemote.yandex.values()].find(x=>x.href===href);
      if(row)fakeRemote.yandex.delete(row.id);
    },
  };
  const calendars=new Calendar(db,jwt,events,{globalAccountRecords:async()=>recordRows},google,yandex);
  class FixtureApp {}
  Module({imports:[JwtModule.register({secret})],controllers:[Controller],providers:[Guard,{provide:PrismaService,useValue:db},
    {provide:Calendar,useValue:calendars},{provide:Tool,useValue:tools}]})(FixtureApp);
  const api=await NestFactory.create(FixtureApp,{logger:false,abortOnError:false});
  const previous={ACCOUNT_CALENDAR_CREDENTIALS_KEY:process.env.ACCOUNT_CALENDAR_CREDENTIALS_KEY,PUBLIC_API_URL:process.env.PUBLIC_API_URL};
  const accounts=[];
  try{
    process.env.ACCOUNT_CALENDAR_CREDENTIALS_KEY=randomUUID();
    process.env.PUBLIC_API_URL='https://fixture.invalid';
    await api.listen(0,'127.0.0.1');
    const base=await api.getUrl()+'/account/calendar';
    const make=async()=>{
      const a=await db.account.create({data:{email:randomUUID()+'@example.invalid',passwordHash:'fixture'}});
      accounts.push(a.id);
      return {id:a.id,headers:{'Content-Type':'application/json',authorization:'Bearer '+await jwt.signAsync({sub:a.id,kind:'account'})}};
    };
    const owner=await make(),other=await make();
    const date=new Date(Date.now()+4*86400000).toISOString().slice(0,10);
    const localId=randomUUID(),recordId=randomUUID();
    await events.upsertOwned('account',owner.id,localId,{event:{title:'Fixture private event',date,from:'10:00',to:'11:00'}});
    recordRows=[{tenantId:'fixture-tenant',id:recordId,date,from:'12:00',to:'13:00',procedures:[{name:'Fixture visit'}],
      updatedAt:new Date().toISOString(),status:'active'}];
    const request=async(path,{method='GET',as=owner,body}={})=>{
      const response=await fetch(base+path,{method,headers:as?.headers||{'Content-Type':'application/json'},redirect:'manual',
        ...(body===undefined?{}:{body:JSON.stringify(body)})});
      return {status:response.status,data:await response.json().catch(()=>null),location:response.headers.get('location')};
    };
    const ok=async(path,options,status=200)=>{
      const value=await request(path,options);
      assert.equal(value.status,status,JSON.stringify(value.data));
      return value.data;
    };
    const state=async()=>new URL((await ok('/google/connect',{method:'POST'},201)).url).searchParams.get('state');
    const reconnectGoogle=async(code)=>request('/google/callback?code='+encodeURIComponent(code)+'&state='+encodeURIComponent(await state()));
    assert.equal((await request('',{as:null})).status,401);
    await tools.setEnabled('account.calendar.google',false);
    assert.equal((await request('/google/connect',{method:'POST'})).status,503);
    await tools.setEnabled('account.calendar.google',true);
    await tools.setEnabled('account.calendar.yandex',true);
    assert.equal((await request('/google/callback?code=x&state=bad')).status,400);
    assert.equal((await reconnectGoogle('fixture-code')).status,302);
    await ok('/yandex/connect',{method:'POST',body:{login:'fixture@example.invalid',password:'fake-app-password'}},201);
    const status=await ok('');
    assert.equal(status.google.connected,true);
    assert.equal(status.yandex.connected,true);
    assert.equal((await ok('',{as:other})).google.connected,false);
    assert.equal((await request('/google/export',{method:'PUT',as:other,body:{calendarId:'google-main'}})).status,400);
    assert.equal(fakeRemote.google.size,2);
    assert.equal(fakeRemote.yandex.size,2);
    const ownConnection=provider=>db.accountCalendarConnection.findUnique({where:{accountId_provider:{accountId:owner.id,provider}},
      include:{bindings:true,links:true}});
    const stableRecordKey=calendars.recordCalendarKey(recordRows[0]);
    const oldLink=(await ownConnection('google')).links.find(row=>row.localType==='record');
    assert.equal(oldLink.localId,stableRecordKey);
    // Migrate a real legacy raw-ID link in place, never duplicate the
    // external export. Its exact remote event ID is unchanged.
    await db.accountCalendarItemLink.update({where:{id:oldLink.id},data:{localId:recordId,
      payloadHash:calendars.payloadHash({...calendars.recordPayload(recordRows[0]),localId:recordId})}});
    fakeRemote.google.get(oldLink.externalId).localId=recordId;
    await ok('/sync',{method:'POST'},201);
    const migrated=(await ownConnection('google')).links.find(row=>row.localType==='record');
    assert.equal(migrated.localId,stableRecordKey);
    assert.equal(migrated.externalId,oldLink.externalId);
    assert.equal(fakeRemote.google.size,2);
    const originalGoogle=await ownConnection('google'),originalYandex=await ownConnection('yandex');
    assert.equal(originalGoogle.links.length,2);
    assert.equal(originalYandex.links.length,2);
    assert.notEqual(originalYandex.encryptedCredentials,'fake-app-password');
    assert.equal(JSON.stringify(status).includes('encryptedCredentials'),false);
    const oldGoogleRows=googleRows,oldYandexRows=yandexRows;
    googleRows=[];
    assert.equal((await reconnectGoogle('new-fixture-code')).status,400);
    assert.deepEqual(await ownConnection('google'),originalGoogle);
    googleRows=oldGoogleRows;
    yandexRows=[oldYandexRows[0],oldYandexRows[0]];
    assert.equal((await request('/yandex/connect',{method:'POST',body:{login:'changed',password:'not-saved'}})).status,400);
    assert.deepEqual(await ownConnection('yandex'),originalYandex);
    yandexRows=oldYandexRows;
    // Force a real DB transaction rollback after replacement rows have
    // been written, not just validation failure; old encrypted connection
    // and both link/binding sets must survive exactly.
    const faultDb=new Proxy(db,{get(target,key){
      if(key==='$transaction')return (fn,opts)=>db.$transaction(tx=>fn(new Proxy(tx,{get(txTarget,txKey){
        if(txKey==='accountCalendarBinding'){
          const delegate=Reflect.get(txTarget,txKey);
          return new Proxy(delegate,{get(model,mkey){
            if(mkey==='createMany')return async(...args)=>{await model.createMany(...args);throw new ServiceUnavailableException('Isolated binding write fault');};
            const value=Reflect.get(model,mkey);return typeof value==='function'?value.bind(model):value;
          }});
        }
        const value=Reflect.get(txTarget,txKey);return typeof value==='function'?value.bind(txTarget):value;
      }})),opts);
      const value=Reflect.get(target,key);return typeof value==='function'?value.bind(target):value;
    }});
    calendars.prisma=faultDb;
    try{
      const failure=await request('/yandex/connect',{method:'POST',body:{login:'changed',password:'not-saved'}});
      assert.equal(failure.status,503,JSON.stringify(failure.data));
    }finally{calendars.prisma=db;}
    assert.deepEqual(await ownConnection('yandex'),originalYandex);

    // Record deletion in VA Tools never turns into a personal event if
    // the external DELETE failed; exact link remains for retry.
    recordRows=[];failGoogleDelete=true;
    const failure=await ok('/sync',{method:'POST'},201);
    assert.equal(failure.errors.length,1);
    assert.equal(failure.errors[0].provider,'google');
    assert.ok((await ownConnection('google')).links.some(row=>row.localType==='record'&&row.localId===stableRecordKey));
    assert.equal((await ownConnection('yandex')).links.some(row=>row.localType==='record'),false);
    assert.ok((await ok('')).google.lastError.includes('timeout'));
    failGoogleDelete=false;
    const recovered=await ok('/sync',{method:'POST'},201);
    assert.deepEqual(recovered.errors,[]);
    assert.equal((await ownConnection('google')).links.some(row=>row.localType==='record'),false);
    assert.equal(fakeRemote.google.size,1);
    assert.equal((await events.listOwned('account',owner.id)).length,1);
    stored('google','stale-export',{localType:'record',localId:'missing-record',title:'Stale record',description:'Fixture',date,from:'14:00',to:'15:00'});
    await ok('/sync',{method:'POST'},201);
    assert.equal((await events.listOwned('account',owner.id)).length,1);
    assert.equal(fakeRemote.google.has('stale-export'),true); // no unknown remote deletion

    // Imported actual personal event updates and deletion stay distinct from
    // exported record facts, including no duplicate on repeated full sync.
    const imported=stored('google','external-event',{title:'Imported first',description:'Fixture',date,from:'16:00',to:'17:00'});
    await ok('/sync',{method:'POST'},201);
    await ok('/sync',{method:'POST'},201);
    const localImported=(await events.listOwned('account',owner.id)).find(row=>row.title==='Imported first');
    assert.ok(localImported);
    assert.equal((await events.listOwned('account',owner.id)).length,2);
    stored('google',imported.id,{...imported,title:'Imported updated'});
    await ok('/sync',{method:'POST'},201);
    assert.equal((await events.getOwned('account',owner.id,localImported.id)).title,'Imported updated');
    fakeRemote.google.delete(imported.id);
    await ok('/sync',{method:'POST'},201);
    assert.equal((await events.listOwned('account',owner.id)).length,1);
    await tools.setEnabled('account.calendar.google',false);
    assert.equal((await ok('')).google.available,false);
    assert.equal((await ownConnection('google')).status,'tool-disabled');
    await tools.setEnabled('account.calendar.google',true);
    assert.equal((await ownConnection('google')).status,'active');
    await ok('/yandex',{method:'DELETE'});
    assert.equal(await ownConnection('yandex'),null);
    assert.equal((await ok('')).google.connected,true);
    assert.equal((await events.listOwned('account',other.id)).length,0);

    // Two linked professionals may use the same raw Record ID. New exports
    // are separate opaque composite links, not a collapsed map entry.
    const shared=randomUUID();
    recordRows=[{tenantId:'tenant-X',id:shared,date,from:'12:00',to:'13:00',procedures:[{name:'Visit X'}],updatedAt:new Date().toISOString(),status:'active'},
      {tenantId:'tenant-Y',id:shared,date,from:'13:00',to:'14:00',procedures:[{name:'Visit Y'}],updatedAt:new Date().toISOString(),status:'active'}];
    await ok('/sync',{method:'POST'},201);
    let linked=(await ownConnection('google')).links.filter(row=>row.localType==='record');
    assert.equal(linked.length,2);
    const compositeX=calendars.recordCalendarKey(recordRows[0]),compositeY=calendars.recordCalendarKey(recordRows[1]);
    assert.deepEqual(new Set(linked.map(row=>row.localId)),new Set([compositeX,compositeY]));
    const x=linked.find(row=>row.localId===compositeX),y=linked.find(row=>row.localId===compositeY);
    // Simulate old ambiguous export: no stored payload evidence for deciding
    // which tenant owns this existing remote event. No remote/link modification.
    await db.accountCalendarItemLink.delete({where:{id:y.id}});
    fakeRemote.google.delete(y.externalId);
    await db.accountCalendarItemLink.update({where:{id:x.id},data:{localId:shared,payloadHash:''}});
    fakeRemote.google.get(x.externalId).localId=shared;
    const beforeAmbiguous=await db.accountCalendarItemLink.findMany({where:{connectionId:x.connectionId},orderBy:{id:'asc'}});
    const remoteBefore=structuredClone([...fakeRemote.google.entries()]);
    const ambiguous=await ok('/sync',{method:'POST'},201);
    assert.ok(ambiguous.errors[0].message.includes('Неоднозначная старая запись'));
    assert.deepEqual(await db.accountCalendarItemLink.findMany({where:{connectionId:x.connectionId},orderBy:{id:'asc'}}),beforeAmbiguous);
    assert.deepEqual([...fakeRemote.google.entries()],remoteBefore);
    // A precise historical payload hash identifies the old owner's export:
    // migrate that link and create only the previously omitted other record.
    await db.accountCalendarItemLink.update({where:{id:x.id},data:{
      payloadHash:calendars.payloadHash({...calendars.recordPayload(recordRows[0]),localId:shared}),
    }});
    const resolved=await ok('/sync',{method:'POST'},201);
    assert.deepEqual(resolved.errors,[]);
    linked=(await ownConnection('google')).links.filter(row=>row.localType==='record');
    assert.equal(linked.length,2);
    assert.equal(linked.find(row=>row.localId===compositeX).externalId,x.externalId);
    assert.equal(new Set(linked.map(row=>row.externalId)).size,2);
    assert.equal(fakeRemote.google.get(x.externalId).localId,compositeX);
    console.log('PASS: isolated calendar connect/reconnect rollback/account scope, failed remote deletion retry, event sync and provider enablement');
  }finally{
    for(const [key,value] of Object.entries(previous)){
      if(value===undefined)delete process.env[key];
      else process.env[key]=value;
    }
    await db.event.deleteMany({where:{ownerType:'account',ownerId:{in:accounts},tenantId:null}});
    await db.account.deleteMany({where:{id:{in:accounts}}});
    await api.close();
  }
});
