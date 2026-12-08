import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash, randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { join } from 'node:path';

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
const secret=randomUUID();
process.env.INTERNAL_PAYMENT_CREDIT_KEY=secret;
process.env.INTERNAL_PAYMENT_CREDIT_TIME_ZONE='Europe/Moscow';

const amount=1000, occurredAt=new Date('2025-12-07T10:13:59.513Z');
const factsSnapshot=rows=>rows.map(row=>[
  row.id,row.entryId,row.walletId,String(row.amount),row.direction,row.occurredAt.toISOString(),
]).sort((a,b)=>a[0].localeCompare(b[0]));

function plan(snapshot,destination,requestId=randomUUID()) {
  const {tenantId,record,receipt,ledger}=snapshot;
  const facts={tenantId,recordId:record.id,personKey:record.personKey,receiptId:receipt.id,amount,
    occurredAt:receipt.occurredAt,revisionAt:receipt.revisionAt,
    ledger:ledger.map(e=>({id:e.id,walletId:e.walletId,amount:Number(e.amount),occurredAt:e.occurredAt}))
      .sort((a,b)=>a.id.localeCompare(b.id))};
  return {requestId,receipt:{...facts,expectedFingerprint:createHash('sha256').update(JSON.stringify(facts)).digest('hex')},
    destination,preserveOriginalCash:true,newCashReceipt:null,visitSettlement:null};
}

test('Core persistence and Professional payment client preserve every wallet arrival',async()=>{
  const db=new PrismaClient();
  const controller=new ReceiptCreditController(db);
  const suffix=randomUUID();
  const tenant=await db.tenant.create({data:{name:'Receipt credit proof '+suffix}});
  const account=await db.platformAccount.create({data:{email:suffix+'@example.invalid',passwordHash:'isolated-test'}});
  const tenantId=tenant.id, personKey='receipt-credit-person', recordId='proof-record';
  const req={auth:{tenantId,platformAccountId:account.id}};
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
        data:{serviceAmount:amount,paymentTiming:'prepayment'},
        ledgerEntries:{create:[{tenantId,entryId:operationId+'-cash',walletId:'cash',direction:'IN',
          economicType:'SERVICE_PREPAYMENT',amount,occurredAt,sourceType:'record',sourceId:recordId,data:{walletName:'Касса'}}]},
      }});
    }
    const before=factsSnapshot(await db.financeLedgerEntry.findMany({where:{tenantId}}));
    await assert.rejects(controller.read(req,'invalid','first-receipt'),e=>e.getStatus()===404);
    const snap=await controller.read(req,secret,'first-receipt');
    assert.equal(snap.programs[0].name,'Все услуги 20%');
    const proposed=plan(snap,{kind:'deposit-program',programId:'actual'});
    const commands={plan:proposed,expectedProgramRevisionAt:program.updatedAt.toISOString()};
    await assert.rejects(controller.commit(req,secret,'first-receipt',
      {...commands,plan:{...proposed,receipt:{...proposed.receipt,expectedFingerprint:'0'.repeat(64)}}}),
      e=>e.getStatus()===409);
    assert.equal(await db.loyaltyDepositInstance.count({where:{tenantId}}),0);
    const saved=await controller.commit(req,secret,'first-receipt',commands);
    assert.equal(saved.replayed,false);
    assert.equal((await controller.commit(req,secret,'first-receipt',commands)).replayed,true);
    const cards=await db.loyaltyDepositInstance.findMany({where:{tenantId}});
    assert.equal(cards.length,1);
    assert.equal(cards[0].programName,'Все услуги 20%');
    assert.equal(Number(cards[0].principalBalance),1000);
    assert.equal(cards[0].fundingOperationId,'first-receipt');
    const second=await controller.read(req,secret,'second-receipt');
    const payload={plan:plan(second,{kind:'personal-account',personKey})};
    await controller.commit(req,secret,'second-receipt',payload);
    assert.equal((await controller.commit(req,secret,'second-receipt',payload)).replayed,true);
    const acct=await db.$queryRaw`SELECT "balance" FROM "LoyaltyPersonalAccount" WHERE "tenantId"=${tenantId}`;
    const movements=await db.$queryRaw`SELECT "amount","occurredAt" FROM "LoyaltyPersonalAccountMovement" WHERE "tenantId"=${tenantId}`;
    assert.equal(Number(acct[0].balance),1000);
    assert.equal(movements.length,1);
    assert.equal(movements[0].occurredAt.toISOString(),occurredAt.toISOString());
    const candidateRoot=process.env.PROFESSIONAL_PAYMENT_TEST_ROOT;
    assert.ok(candidateRoot,'Expected a pinned Professional checkout for the release integration');
    const importProfessional=path=>import(pathToFileURL(join(candidateRoot,path)).href);
    const {createCoreReceiptCreditStore}=await importProfessional('backend/finance/core-receipt-credit-store.mjs');
    const {startProfessionalBackend}=await importProfessional('backend/server.mjs');

    class IsolatedReceiptCreditApp {}
    Module({imports:[JwtModule.register({secret:randomUUID()})],
      controllers:[ReceiptCreditController],providers:[PrismaService,JwtAuthGuard]})(IsolatedReceiptCreditApp);
    const app=await NestFactory.create(IsolatedReceiptCreditApp,{logger:false,abortOnError:false});
    let professional;
    const nativeFetch=globalThis.fetch;
    try {
      await app.listen(0,'127.0.0.1');
      const jwt=app.get(JwtService);
      const token=await jwt.signAsync({sub:account.id,tenantId,role:'OWNER'});
      professional=await startProfessionalBackend({port:0,paymentCreditStore:createCoreReceiptCreditStore({
        origin:await app.getUrl(),key:secret,fetchImpl:nativeFetch,
      })});
      const proUrl='http://127.0.0.1:'+professional.address().port;
      const actualGet=await nativeFetch(proUrl+'/finance/payment-credits/journal-receipt');
      assert.equal(actualGet.status,401);
      const slot=Object.getOwnPropertyDescriptor(globalThis,'localStorage');
      try {
        Object.defineProperty(globalThis,'localStorage',{configurable:true,value:{getItem:()=>token}});
        globalThis.fetch=(path,opts)=>{
          if(typeof path==='string' && path.startsWith('/api/professional/finance/payment-credits/')) {
            return nativeFetch(proUrl+path.replace('/api/professional',''),opts);
          }
          if (path === 'https://prof.va-tools.ru/api/professional/finance/payment-plan') return nativeFetch(path,opts); // Intercepted by the isolated planner bootstrap.
          throw new Error('Tests may not open external URLs');
        };
        const {paymentCreditChoices,savePaymentCredit}=await importProfessional('core/payment/receipt-credit-client.js');
        const choices=await paymentCreditChoices('journal-receipt');
        assert.deepEqual(choices,[{value:'personal-account',label:'Личный счёт'},
          {value:'program:deposit:actual',label:'Все услуги 20%'}]);
        const choice={destination:choices[1].value,requestId:randomUUID()};
        assert.deepEqual(await savePaymentCredit('journal-receipt',choice),
          {operationId:'journal-receipt',replayed:false});
        assert.deepEqual(await savePaymentCredit('journal-receipt',choice),
          {operationId:'journal-receipt',replayed:true});
      } finally {
        globalThis.fetch=nativeFetch;
        if(slot)Object.defineProperty(globalThis,'localStorage',slot);else delete globalThis.localStorage;
      }
    } finally {
      if(professional)await new Promise(resolve=>professional.close(resolve));
      await app.close();
    }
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
