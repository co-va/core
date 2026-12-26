import test from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {createHash,randomUUID} from 'node:crypto';

test('verified password recovery sends one usable subject ticket and preserves a previously delivered link on definite failure',
  {skip:process.env.PASSWORD_RECOVERY_TEST!=='isolated-postgres',timeout:60_000},async()=>{
  const url=new URL(process.env.DATABASE_URL);
  assert.equal(url.hostname,'127.0.0.1');assert.equal(url.port,'54329');assert.equal(url.pathname,'/book_staging');
  const req=createRequire(new URL('../server/package.json',import.meta.url));
  const service=(file,name)=>req('./dist/'+file+'.js')[name];
  const PrismaService=service('prisma.service','PrismaService');
  const PasswordResetService=service('password-reset/password-reset.service','PasswordResetService');
  const PasswordResetController=service('password-reset/password-reset.controller','PasswordResetController');
  const EmailVerificationService=service('email-verification/email-verification.service','EmailVerificationService');
  const ProfessionalVerificationController=service('online-booking/professional-account-email-verification.controller','ProfessionalAccountEmailVerificationController');
  const JwtAuthGuard=service('auth/jwt-auth.guard','JwtAuthGuard');
  const SaasAccessService=service('saas-access/saas-access.service','SaasAccessService');
  const {JwtService}=req('@nestjs/jwt');
  const jwt=new JwtService({secret:'isolated-password-recovery'});
  const TransactionalEmailService=service('transactional-email/transactional-email.service','TransactionalEmailService');
  const {Module,ServiceUnavailableException,BadGatewayException}=req('@nestjs/common'),{NestFactory}=req('@nestjs/core');
  const {compare,hash}=req('bcryptjs');
  const db=new PrismaService();
  const sha=x=>createHash('sha256').update(x).digest('hex');
  let mode='success',blocked;
  const attempted=[];
  const fake={send:async payload=>{
    const tokenUrl=new URL(payload.text.match(/https?:\/\/[^\s]+/)[0]);
    const entry={to:payload.to,token:tokenUrl.searchParams.get('token'),kind:tokenUrl.searchParams.get('kind'),path:tokenUrl.pathname};
    attempted.push(entry);
    if(mode==='blocked-definite'){const wait=blocked;wait.arrived();await wait.release;throw new ServiceUnavailableException('Isolated pre-SMTP unavailable');}
    if(mode==='definite')throw new ServiceUnavailableException('Isolated pre-SMTP unavailable');
    if(mode==='ambiguous')throw new BadGatewayException('Isolated unknown SMTP result');
    return {messageId:'synthetic'};
  }};
  const resets=new PasswordResetService(db,fake);
  class FixtureApp {}
  const verification=new EmailVerificationService(db,fake);
  Module({controllers:[PasswordResetController,ProfessionalVerificationController],providers:[
    {provide:PasswordResetService,useValue:resets},{provide:EmailVerificationService,useValue:verification},
    {provide:JwtService,useValue:jwt},{provide:PrismaService,useValue:db},JwtAuthGuard,
    {provide:SaasAccessService,useValue:new SaasAccessService(db)},
  ]})(FixtureApp);
  const api=await NestFactory.create(FixtureApp,{logger:false,abortOnError:false});
  const accounts=[],platforms=[],tenants=[];
  const oldProvider=process.env.TRANSACTIONAL_EMAIL_PROVIDER,oldOrigin=process.env.FRONTEND_ORIGIN,oldAccountUrl=process.env.ACCOUNT_APP_URL;
  process.env.FRONTEND_ORIGIN='https://prof.example.invalid';
  process.env.ACCOUNT_APP_URL='https://user.example.invalid';
  try {
    await api.listen(0,'127.0.0.1');
    const base=await api.getUrl();
    const makeEmail=()=>randomUUID()+'@example.invalid';
    const makePhone=()=>'+799'+String(parseInt(randomUUID().slice(0,8),16)%100000000).padStart(8,'0');
    const password=await hash('original-password',4);
    const account=await db.account.create({data:{email:makeEmail(),phone:makePhone(),passwordHash:password}});
    accounts.push(account.id);
    await db.$executeRaw`UPDATE "Account" SET "emailVerifiedAt"=CURRENT_TIMESTAMP WHERE "id"=${account.id}`;
    const secondary=makeEmail();
    await db.accountContact.createMany({data:[
      {accountId:account.id,type:'EMAIL',value:account.email,isPrimary:true},
      {accountId:account.id,type:'PHONE',value:account.phone,isPrimary:true},
      {accountId:account.id,type:'EMAIL',value:secondary,isPrimary:false},
    ]});
    const unverified=await db.account.create({data:{email:makeEmail(),phone:makePhone(),passwordHash:password}});
    accounts.push(unverified.id);
    await db.accountContact.create({data:{accountId:unverified.id,type:'EMAIL',value:unverified.email,isPrimary:true}});
    const platform=await db.platformAccount.create({data:{email:makeEmail(),passwordHash:password}});
    platforms.push(platform.id);
    await db.$executeRaw`UPDATE "PlatformAccount" SET "emailVerifiedAt"=CURRENT_TIMESTAMP WHERE "id"=${platform.id}`;
    const tenant=await db.tenant.create({data:{name:'Isolated password reset'}});
    tenants.push(tenant.id);
    await db.membership.create({data:{tenantId:tenant.id,platformAccountId:platform.id,role:'OWNER'}});
    await db.tenantAccess.upsert({where:{tenantId:tenant.id},update:{commercialMode:'LIVE',status:'ACTIVE'},create:{tenantId:tenant.id,commercialMode:'LIVE',status:'ACTIVE'}});
    await db.accountTenantLink.create({data:{tenantId:tenant.id,accountId:unverified.id}});
    await db.person.create({data:{tenantId:tenant.id,key:'legacy-client',data:{accounts:[unverified.id],emails:[unverified.email]}}});
    await db.person.create({data:{tenantId:tenant.id,key:'unrelated-client',data:{accounts:[account.id],emails:[account.email]}}});
    await db.person.create({data:{tenantId:tenant.id,key:'ambiguous-client',data:{accounts:[account.id,unverified.id]}}});
    const profPhone=makePhone();
    await db.profile.create({data:{tenantId:tenant.id,platformAccountId:platform.id,name:'Fixture professional',
      phone:profPhone,phones:[profPhone],emails:[],telegrams:[],customProfessions:[]}});
    const post=(path,body)=>fetch(base+path,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
    const request=(kind,identifier,surface='')=>post(kind==='ACCOUNT'?'/account/password-reset/request':'/auth/password-reset/request',{identifier,surface});
    const confirm=(kind,token,newPassword='isolated-new-password')=>post(kind==='ACCOUNT'?'/account/password-reset/confirm':'/auth/password-reset/confirm',{token,newPassword});
    const accepted=async(kind,identifier,surface='')=>{
      const r=await request(kind,identifier,surface);assert.equal(r.status,201);assert.deepEqual(await r.json(),{accepted:true});
    };
    const active=(type,id)=>db.$queryRaw`SELECT "id","tokenHash" FROM "PasswordResetTicket"
      WHERE "subjectType"=${type} AND "subjectId"=${id} AND "usedAt" IS NULL AND "expiresAt">CURRENT_TIMESTAMP`;
    const model=(kind)=>kind==='ACCOUNT'?db.account:db.platformAccount;
    assert.equal(attempted.length,0);
    await accepted('ACCOUNT',unverified.email);await accepted('ACCOUNT',makeEmail());await accepted('PLATFORM',makeEmail());
    assert.equal(attempted.length,0);
    assert.deepEqual(await active('ACCOUNT',unverified.id),[]);
    for(const [kind,subject,identifier] of [['ACCOUNT',account,secondary],['PLATFORM',platform,profPhone]]){
      const offset=attempted.length;
      await Promise.all([accepted(kind,identifier,kind==='PLATFORM'?'admin':''),accepted(kind,identifier,kind==='PLATFORM'?'admin':'')]);
      const attempts=attempted.slice(offset);assert.equal(attempts.length,2);
      for(const row of attempts)assert.equal(row.to,subject.email);
      assert.equal(attempts[0].kind,kind==='ACCOUNT'?'account':'platform');
      assert.equal(attempts[0].path,kind==='ACCOUNT'?'/reset-password.html':'/admin/reset-password.html');
      const current=await active(kind,subject.id);assert.equal(current.length,1);
      const usable=attempts.find(row=>sha(row.token)===current[0].tokenHash);
      const superseded=attempts.find(row=>row.token!==usable.token);
      assert.ok(usable);assert.ok(superseded);
      assert.equal((await confirm(kind,superseded.token)).status,400);
      assert.equal((await confirm(kind==='ACCOUNT'?'PLATFORM':'ACCOUNT',usable.token)).status,400);
      const result=await Promise.all([confirm(kind,usable.token,'confirmed-new-password'),confirm(kind,usable.token,'same-one-time-password')]);
      assert.deepEqual(result.map(r=>r.status).sort(),[201,400]);
      assert.deepEqual(await active(kind,subject.id),[]);
      const found=await model(kind).findUnique({where:{id:subject.id}});
      assert.equal(await compare('original-password',found.passwordHash),false);
      assert.equal(await compare(result[0].status===201?'confirmed-new-password':'same-one-time-password',found.passwordHash),true);

      await accepted(kind,identifier);const expired=attempted.at(-1);
      await db.$executeRaw`UPDATE "PasswordResetTicket" SET "expiresAt"=CURRENT_TIMESTAMP-INTERVAL '1 second' WHERE "tokenHash"=${sha(expired.token)}`;
      assert.equal((await confirm(kind,expired.token)).status,400);

      await accepted(kind,identifier);const valid=attempted.at(-1);
      // Actual delivery service recognizes a missing/unsupported provider before SMTP.
      resets.transactionalEmail=new TransactionalEmailService();
      process.env.TRANSACTIONAL_EMAIL_PROVIDER='isolated-unsupported';
      await accepted(kind,identifier);
      resets.transactionalEmail=fake;
      const restored=await active(kind,subject.id);
      assert.equal(restored.length,1);assert.equal(restored[0].tokenHash,sha(valid.token));
      assert.equal((await confirm(kind,valid.token,'restored-link-password')).status,201);
      // Uncertain provider delivery must not reactivate the previous token.
      await accepted(kind,identifier);const previous=attempted.at(-1);
      mode='ambiguous';await accepted(kind,identifier);const maybeReceived=attempted.at(-1);mode='success';
      assert.equal((await confirm(kind,previous.token)).status,400);
      assert.equal((await active(kind,subject.id))[0].tokenHash,sha(maybeReceived.token));
      assert.equal((await confirm(kind,maybeReceived.token,'uncertain-but-received')).status,201);

      // A late pre-SMTP error from an older request cannot invalidate a newer link.
      let resolveArrival,resolveRelease;
      const arrival=new Promise(resolve=>resolveArrival=resolve),release=new Promise(resolve=>resolveRelease=resolve);
      blocked={arrived:resolveArrival,release};mode='blocked-definite';
      const older=accepted(kind,identifier);
      try {
        await Promise.race([arrival,older.then(()=>{throw Error('older request exited before transport barrier')})]);
        mode='success';await accepted(kind,identifier);const newest=attempted.at(-1);
        resolveRelease();await older;
        const actual=await active(kind,subject.id);
        assert.equal(actual.length,1);assert.equal(actual[0].tokenHash,sha(newest.token));
        assert.equal((await confirm(kind,newest.token,'newer-link-password')).status,201);
      }finally{mode='success';resolveRelease();await older;}
    }
    // The existing Professional client card can now send the original confirmation,
    // never a password or a link to a replacement address controlled by Professional.
    const prefix='/online-booking/owner/people/';
    const profToken=await jwt.signAsync({sub:platform.id,tenantId:tenant.id,role:'OWNER'});
    const foreignToken=await jwt.signAsync({sub:'unrelated-owner',tenantId:tenant.id,role:'OWNER'});
    const professional=(person,method='GET',token=profToken)=>fetch(base+prefix+person+'/email-verification'+(method==='POST'?'/request':''),{
      method,headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},
      ...(method==='POST'?{body:JSON.stringify({email:'attacker@example.invalid',accountId:account.id})}:{})
    });
    const before=attempted.length;
    assert.deepEqual(await (await professional('legacy-client')).json(),{state:'pending',email:unverified.email});
    const statusList=async()=>await (await fetch(base+prefix+'email-verification',{headers:{Authorization:'Bearer '+profToken}})).json();
    assert.deepEqual(await statusList(),{statuses:[{personKey:'legacy-client',state:'pending'}]});
    assert.deepEqual(await (await professional('unrelated-client')).json(),{state:'unavailable'});
    assert.deepEqual(await (await professional('ambiguous-client')).json(),{state:'unavailable'});
    assert.equal((await professional('legacy-client','POST',foreignToken)).status,403);
    assert.equal((await professional('unrelated-client','POST')).status,400);
    assert.equal((await professional('ambiguous-client','POST')).status,400);
    assert.equal(attempted.length,before);
    const sent=await professional('legacy-client','POST');
    assert.equal(sent.status,201);assert.deepEqual(await sent.json(),{accepted:true,sent:true,throttled:false});
    assert.equal(attempted.length,before+1);
    const mail=attempted.at(-1);
    assert.equal(mail.to,unverified.email);assert.equal(mail.kind,'account');assert.equal(mail.path,'/verify-email.html');
    assert.equal(await compare('original-password',(await db.account.findUnique({where:{id:unverified.id}})).passwordHash),true);
    const repeated=await professional('legacy-client','POST');
    assert.deepEqual(await repeated.json(),{accepted:true,sent:false,throttled:true});
    assert.equal(attempted.length,before+1);
    await verification.confirmAccount(mail.token);
    assert.deepEqual(await (await professional('legacy-client')).json(),{state:'confirmed'});
    assert.deepEqual(await statusList(),{statuses:[{personKey:'legacy-client',state:'confirmed'}]});
    assert.deepEqual(await (await professional('legacy-client','POST')).json(),{accepted:true,alreadyVerified:true});
    assert.equal(attempted.length,before+1);
    await accepted('ACCOUNT',unverified.email);
    const restore=attempted.at(-1);
    assert.equal(restore.to,unverified.email);assert.equal(restore.path,'/reset-password.html');
    assert.equal((await confirm('ACCOUNT',restore.token,'legacy-new-password')).status,201);
    assert.equal(await compare('legacy-new-password',(await db.account.findUnique({where:{id:unverified.id}})).passwordHash),true);
    assert.ok(await db.person.findUnique({where:{tenantId_key:{tenantId:tenant.id,key:'legacy-client'}}}));
    assert.ok(await db.accountTenantLink.findUnique({where:{accountId_tenantId:{tenantId:tenant.id,accountId:unverified.id}}}));
    console.log('PASS: Professional sends original address only; current relationship and membership; recipient confirmation unlocks existing account reset, no new account');
    console.log('PASS: authenticated recovery target verified, one active ticket across concurrent requests, one consume, wrong-kind/expired/replay rejection, definite prior-link restore, uncertain/newer preserved');
  } finally {
    if(oldProvider===undefined)delete process.env.TRANSACTIONAL_EMAIL_PROVIDER;else process.env.TRANSACTIONAL_EMAIL_PROVIDER=oldProvider;
    if(oldOrigin===undefined)delete process.env.FRONTEND_ORIGIN;else process.env.FRONTEND_ORIGIN=oldOrigin;
    if(oldAccountUrl===undefined)delete process.env.ACCOUNT_APP_URL;else process.env.ACCOUNT_APP_URL=oldAccountUrl;
    for(const [type,ids] of [['ACCOUNT',accounts],['PLATFORM',platforms]])if(ids.length)
      await db.$executeRaw`DELETE FROM "PasswordResetTicket" WHERE "subjectType"=${type} AND "subjectId"=ANY(${ids}::text[])`;
    await api.close();
    if(tenants.length)await db.tenant.deleteMany({where:{id:{in:tenants}}});
    if(accounts.length)await db.account.deleteMany({where:{id:{in:accounts}}});
    if(platforms.length)await db.platformAccount.deleteMany({where:{id:{in:platforms}}});
    await db.$disconnect();
  }
});
