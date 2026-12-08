import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';

const requireServer=createRequire(new URL('../server/package.json',import.meta.url));
const {PrismaClient}=requireServer('@prisma/client');
const {ReceiptCreditController}=requireServer('./dist/finance/receipt-credit.controller.js');
const {PrismaService}=requireServer('./dist/prisma.service.js');
const {JwtAuthGuard}=requireServer('./dist/auth/jwt-auth.guard.js');
const {Module}=requireServer('@nestjs/common');
const {NestFactory}=requireServer('@nestjs/core');
const {JwtModule,JwtService}=requireServer('@nestjs/jwt');

const url=new URL(process.env.DATABASE_URL);
assert.equal(url.hostname,'127.0.0.1','receipt credit proof is isolated');
assert.equal(url.port,'54329');
assert.equal(url.pathname,'/book_staging');
const amount=1000, occurredAt=new Date('2025-12-07T10:13:59.513Z');
const factsSnapshot=rows=>rows.map(row=>[
  row.id,row.entryId,row.walletId,String(row.amount),row.direction,row.occurredAt.toISOString(),
]).sort((a,b)=>a[0].localeCompare(b[0]));
test('Core persistence and Professional payment client preserve every wallet arrival',async()=>{
  const db=new PrismaClient();
  const suffix=randomUUID();
  const tenant=await db.tenant.create({data:{name:'Receipt credit proof '+suffix}});
  const account=await db.platformAccount.create({data:{email:suffix+'@example.invalid',passwordHash:'isolated-test'}});
  const tenantId=tenant.id, personKey='receipt-credit-person', recordId='proof-record';
  try {
    await db.membership.create({data:{tenantId,platformAccountId:account.id,role:'OWNER'}});
    await db.person.create({data:{tenantId,key:personKey,data:{key:personKey,name:'Fixture'}}});
    await db.record.create({data:{tenantId,recordId,data:{person:{key:personKey}}}});
    const program=await db.loyaltyDepositProgram.create({data:{tenantId,programId:'actual',data:{
      id:'actual',name:'Все услуги 20%',status:'active',amountMode:'fixed',amount:75000,benefitType:'discount',benefitValue:20,
    }}});
    for(const operationId of ['first-receipt','second-receipt','journal-receipt']){
      await db.financeOperation.create({data:{
        tenantId,operationId,kind:'payment',sourceType:'record',sourceId:recordId,occurredAt,
        data:{serviceAmount:amount,paymentTiming:operationId==='journal-receipt'?'settlement':'prepayment'},
        ledgerEntries:{create:[{tenantId,entryId:operationId+'-cash',walletId:'cash',direction:'IN',
          economicType:operationId==='journal-receipt'?'SERVICE_REVENUE':'SERVICE_PREPAYMENT',amount,occurredAt,sourceType:'record',sourceId:recordId,data:{walletName:'Касса'}}]},
      }});
    }
    const before=factsSnapshot(await db.financeLedgerEntry.findMany({where:{tenantId}}));
    class ReceiptTestApp {}
    Module({imports:[JwtModule.register({secret:randomUUID()})],
      controllers:[ReceiptCreditController],providers:[PrismaService,JwtAuthGuard]})(ReceiptTestApp);
    const app=await NestFactory.create(ReceiptTestApp,{logger:false,abortOnError:false});
    try {
      await app.listen(0,'127.0.0.1');
      const root=await app.getUrl();
      const jwt=app.get(JwtService);
      const token=await jwt.signAsync({sub:account.id,tenantId,role:'OWNER'});
      const headers={authorization:'Bearer '+token,'content-type':'application/json'};
      const path=id=>root+'/finance/payment-credits/'+id;
      const send=(id,body)=>fetch(path(id),{method:'POST',headers,body:JSON.stringify(body)});
      assert.equal((await fetch(path('first-receipt'))).status,401);
      assert.equal((await fetch(path('other-record'),{headers})).status,404);
      const list=await fetch(path('first-receipt'),{headers});
      assert.equal(list.status,200);
      assert.deepEqual((await list.json()).targets,[
        {value:'personal-account',label:'Личный счёт'},
        {value:'program:deposit:actual',label:'Все услуги 20%'},
      ]);
      assert.equal((await send('first-receipt',{requestId:randomUUID(),destination:'program:deposit:unknown'})).status,409);
      assert.equal((await send('first-receipt',{requestId:randomUUID(),destination:'personal-account',amount:10})).status,400);
      const deposit={requestId:randomUUID(),destination:'program:deposit:actual'};
      const first=await send('first-receipt',deposit);
      assert.ok(first.ok,await first.clone().text());
      assert.deepEqual(await first.json(),{operationId:'first-receipt',replayed:false});
      assert.deepEqual(await (await send('first-receipt',deposit)).json(),{operationId:'first-receipt',replayed:true});
      const personal={requestId:randomUUID(),destination:'personal-account'};
      const second=await send('second-receipt',personal);
      assert.ok(second.ok,await second.clone().text());
      assert.deepEqual(await second.json(),{operationId:'second-receipt',replayed:false});
      const third=await send('journal-receipt',{...deposit,requestId:randomUUID()});
      assert.ok(third.ok,await third.clone().text());
      const movements=await db.$queryRaw`SELECT "amount","occurredAt" FROM "LoyaltyPersonalAccountMovement" WHERE "tenantId"=${tenantId}`;
      assert.equal(movements.length,1);
      assert.equal(Number(movements[0].amount),1000);
      assert.equal(movements[0].occurredAt.toISOString(),occurredAt.toISOString());
    } finally { await app.close(); }
    const issuedInJournal=await db.loyaltyDepositInstance.findFirst({
      where:{tenantId,fundingOperationId:'journal-receipt'},
    });
    assert.equal(issuedInJournal.programId,'actual');
    assert.equal(Number(issuedInJournal.principalBalance),1000);
    assert.deepEqual(factsSnapshot(await db.financeLedgerEntry.findMany({where:{tenantId}})),before);
    assert.equal(await db.financeOperation.count({where:{tenantId,sourceType:'record',sourceId:recordId,kind:'payment'}}),0);
    assert.equal(await db.financeOperation.count({where:{tenantId}}),3);
  } finally { await db.$disconnect(); }
});
