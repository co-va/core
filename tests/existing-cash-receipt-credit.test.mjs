import assert from 'node:assert/strict';
import test from 'node:test';
import { registerHooks } from 'node:module';
import { existsSync } from 'node:fs';
import { persistExistingCashReceiptCredit as apply } from '../server/src/finance/existing-cash-receipt-credit.ts';

const hook = registerHooks({ resolve(specifier, context, next) {
  if (specifier.startsWith('.') && context.parentURL?.startsWith('file:')) {
    const file = new URL(specifier + '.ts', context.parentURL);
    if (existsSync(file)) return next(file.href,context);
  }
  return next(specifier,context);
}});
const { storeExistingReceiptInDeposit, storeExistingReceiptInPersonalAccount } =
  await import('../server/src/finance/receipt-credit-destinations.ts');
hook.deregister();

const at=new Date('2025-12-07T10:13:59.513Z');
const command={ tenantId:'tenant',actorId:'staff',operationId:'original',recordId:'visit',personKey:'client',
  expectedRevisionAt:at.toISOString(),expectedReceivedAt:at.toISOString(),expectedAmount:1000,
  destination:'deposit',expectedTarget:'program',requestId:'request-01' };
function fixture() {
  const seed={ receipts: [{
    id:'stored',tenantId:'tenant',operationId:'original',sourceType:'record',sourceId:'visit',kind:'payment',status:'completed',
    occurredAt:at, updatedAt:at, data:{serviceAmount:1000,paymentTiming:'prepayment'},ledgerEntries:[
      {id:'a',tenantId:'tenant',sourceType:'record',sourceId:'visit',walletId:'cash',direction:'IN',amount:400,economicType:'SERVICE_PREPAYMENT',occurredAt:at,data:{}},
      {id:'b',tenantId:'tenant',sourceType:'record',sourceId:'visit',walletId:'card',direction:'IN',amount:600,economicType:'SERVICE_PREPAYMENT',occurredAt:at,data:{}},
    ],
  }],balances:{},deposits:[],movements:[],account:null,rejectLedger:false,refund:false };
  const db={$transaction: async (cb,opts)=>{
    assert.equal(opts.isolationLevel,'Serializable');
    const draft=structuredClone(seed), receipt=draft.receipts[0];
    const tx={
      balances:draft.balances,
      $queryRaw:async ([sql])=>{
        if(sql.includes('SELECT * FROM "LoyaltyPersonalAccountMovement"')) return draft.movements;
        if(sql.includes('SELECT * FROM "LoyaltyPersonalAccount"')) return draft.account ? [draft.account] : [];
        return [];
      },
      $executeRaw:async ([sql], ...args)=>{
        if(sql.includes('INSERT INTO "LoyaltyPersonalAccount"')) {
          draft.account ??= {id:args[0],tenantId:args[1],personKey:args[2],balance:0,spendLimitPercent:100,createdAt:at,updatedAt:at};
        } else if(sql.includes('UPDATE "LoyaltyPersonalAccount"')) {
          draft.account.balance=args[0];
        } else if(sql.includes('INSERT INTO "LoyaltyPersonalAccountMovement"')) {
          draft.movements.push({id:args[0],amount:args[5],occurredAt:args[8],balanceAfter:args[9]});
        } else throw new Error('Unexpected SQL '+sql);
      },
      person:{findMany:async()=>[{key:'client',data:{key:'client'}}]},
      ueiState:{findUnique:async()=>null},
      loyaltyDepositProgram:{findUnique:async({where})=>{
        assert.deepEqual(where.tenantId_programId,{tenantId:'tenant',programId:'program'});
        return {updatedAt:at,data:{name:'Все услуги 20%',benefitType:'discount',benefitValue:20}};
      }},
      loyaltyDepositInstance:{create:async({data})=>{draft.deposits.push(data);return data;}},
      record:{findUnique:async()=>({data:{person:{key:'client'}}})},
      financeOperation:{
        findUnique:async()=>structuredClone(receipt),
        findFirst:async()=>draft.refund ? {} : null,
        updateMany:async ({data})=>{Object.assign(receipt,data);return {count:1};},
      },
      financeLedgerEntry:{updateMany:async({where,data})=>{
        if(draft.rejectLedger)return {count:0};
        const entry=receipt.ledgerEntries.find(e=>e.id===where.id); Object.assign(entry,data); return {count:1};
      }},
    };
    const r=await cb(tx);
    Object.assign(seed,draft);
    return r;
  }};
  const credit=(targetKey,sourceId)=>async(tx,original)=>{
    tx.balances[sourceId]=(tx.balances[sourceId]||0)+original.amount;
    return {personKey:original.personKey,targetKey,sourceId};
  };
  return {seed,db,credit};
}
function cashFacts(seed){
  return seed.receipts.flatMap(r=>r.ledgerEntries.map(l=>[l.id,l.walletId,l.direction,l.amount,l.occurredAt.toISOString()]));
}
test('deposit credit keeps both original wallet entries and original timestamp',async()=>{
  const {db,seed,credit}=fixture(), before=cashFacts(seed);
  assert.deepEqual(await apply(db,command,credit('program','deposit-id')),{operationId:'original',sourceId:'deposit-id',amount:1000,replayed:false});
  assert.deepEqual(cashFacts(seed),before);
  assert.equal(seed.balances['deposit-id'],1000);
  assert.equal(seed.receipts[0].kind,'deposit-funding');
  assert.equal(seed.receipts[0].data.receiptCredit.recordId,'visit');
  const replay=await apply(db,command,credit('program','deposit-id'));
  assert.equal(replay.replayed,true);
  assert.equal(seed.balances['deposit-id'],1000);
});
test('personal account credit uses same immutable cash facts and no new receipt',async()=>{
  const {db,seed,credit}=fixture(),before=cashFacts(seed);
  await apply(db,{...command,destination:'personal-account',expectedTarget:'client'},credit('client','client'));
  assert.deepEqual(cashFacts(seed),before);
  assert.equal(seed.balances.client,1000);
  assert.equal(seed.receipts[0].kind,'personal-account-funding');
});
test('failure writing destination classification rolls back balance and all cash facts',async()=>{
  const {db,seed,credit}=fixture(),before=cashFacts(seed);
  seed.rejectLedger=true;
  await assert.rejects(apply(db,command,credit('program','deposit-id')),/RECEIPT_LEDGER_CHANGED/);
  assert.deepEqual(seed.balances,{});
  assert.equal(seed.receipts[0].kind,'payment');
  assert.deepEqual(cashFacts(seed),before);
});
test('refund, wrong client or changed amount cannot be credited',async()=>{
  const {db,seed,credit}=fixture();
  await assert.rejects(apply(db,{...command,personKey:'other'},credit('program','deposit-id')),/RECEIPT_WRONG_CLIENT/);
  await assert.rejects(apply(db,{...command,expectedAmount:500},credit('program','deposit-id')),/RECEIPT_CHANGED/);
  seed.refund=true;
  await assert.rejects(apply(db,command,credit('program','deposit-id')),/RECEIPT_HAS_DEPENDENCIES/);
  assert.deepEqual(seed.balances,{});
});

test('native deposit writer creates a funded card from one existing receipt',async()=>{
  const {db,seed}=fixture(), before=cashFacts(seed);
  const c={...command,expectedProgramRevisionAt:at.toISOString()};
  await assert.rejects(storeExistingReceiptInDeposit(db,{...c,expectedProgramRevisionAt:'outdated'}),/CREDIT_PROGRAM_CHANGED/);
  assert.equal(seed.deposits.length,0);
  const saved=await storeExistingReceiptInDeposit(db,c);
  assert.equal(seed.deposits.length,1);
  assert.equal(seed.deposits[0].depositId,saved.sourceId);
  assert.equal(seed.deposits[0].principalBalance,1000);
  assert.equal(seed.deposits[0].fundingOperationId,'original');
  assert.equal(seed.receipts[0].data.programName,'Все услуги 20%');
  assert.equal(seed.receipts[0].ledgerEntries[0].data.articleId,'system-deposit-received');
  assert.equal((await storeExistingReceiptInDeposit(db,c)).replayed,true);
  assert.equal(seed.deposits.length,1);
  assert.deepEqual(cashFacts(seed),before);
});
test('native personal account writer tops up only after redistribution and not twice',async()=>{
  const {db,seed}=fixture(),before=cashFacts(seed);
  const c={...command,destination:'personal-account',expectedTarget:'client'};
  assert.equal(seed.account,null);
  await storeExistingReceiptInPersonalAccount(db,c);
  assert.equal(seed.account.balance,1000);
  assert.equal(seed.movements[0].occurredAt.toISOString(),at.toISOString());
  assert.equal(seed.receipts[0].ledgerEntries[0].data.articleId,'system-personal-account-funding');
  assert.equal((await storeExistingReceiptInPersonalAccount(db,c)).replayed,true);
  assert.equal(seed.account.balance,1000);
  assert.equal(seed.movements.length,1);
  assert.deepEqual(cashFacts(seed),before);
});
