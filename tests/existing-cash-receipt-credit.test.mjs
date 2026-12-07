import assert from 'node:assert/strict';
import test from 'node:test';
import { persistExistingCashReceiptCredit as apply } from '../server/src/finance/existing-cash-receipt-credit.ts';

const at=new Date('2026-12-07T10:13:59.513Z');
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
  }],balances:{},rejectLedger:false,refund:false };
  const db={$transaction: async (cb,opts)=>{
    assert.equal(opts.isolationLevel,'Serializable');
    const draft=structuredClone(seed), receipt=draft.receipts[0];
    const tx={
      balances:draft.balances,$queryRaw:async()=>[],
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
