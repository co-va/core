import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { runInNewContext } from 'node:vm';
import { importProfessional, installProfessionalPlannerFixture } from './warehouse-planner-fixture.mjs';
import { createRequire } from 'node:module';
const { depositDiscountAccounting, depositRefundQuote } = await importProfessional('backend/finance/deposit-history-plan.mjs');
const { planDepositExpiry } = await importProfessional('backend/finance/deposit-lifecycle-plan.mjs');
const planProfessionalDepositExpiry = async (rows, now) => {
  const deposits = rows.map((row, i) => ({ ref: 'd' + i, state: 'active', termMode: row.terms.termMode, endDay: row.terms.termEndDate }));
  return planDepositExpiry({ today: now.toISOString().slice(0, 10), deposits }).expired.map(ref => rows[Number(ref.slice(1))]);
};
const { depositHistoricalLedger } = await importProfessional('backend/finance/deposit-net-ledger.mjs');
const { planDepositBalanceMovement } = await importProfessional('backend/finance/deposit-balance-plan.mjs');
const planProfessionalDepositActivity = async (mode,row,allocation,input) =>
  planDepositBalanceMovement({ mode,row:{ ...row, fundedDay:row.fundedAt?.toISOString().slice(0,10) || '' },
    allocation, eligibilityDay:(input.eligibilityAt??input.occurredAt).toISOString().slice(0,10),
    paymentDay:input.occurredAt.toISOString().slice(0,10),today:new Date().toISOString().slice(0,10),
    historical:input.historical,withdrawalPresent:input.withdrawalPresent,operations:input.operations });

const deposit = 'deposit-2024';
const terms = { benefitType: 'discount', benefitValue: 20 };
const op = (kind, at, amount, allocations = null) => ({
  kind, status: 'completed', occurredAt: at,
  sourceType: kind === 'deposit-funding' || kind === 'deposit-withdrawal' ? 'deposit' : 'record',
  sourceId: kind === 'deposit-funding' || kind === 'deposit-withdrawal' ? deposit : 'record-2024',
  data: allocations ? { depositAllocations: allocations } : { amount },
});
const used = (amount, principalAmount = amount, benefitAmount = 0) =>
  [{ depositId: deposit, amount, principalAmount, benefitAmount }];
const ops = [
  op('deposit-funding', '2024-01-02T12:00:00.000Z', 1000),
  op('deposit-funding', '2024-03-01T12:00:00.000Z', 500),
  op('payment', '2024-04-01T14:00:00.000Z', 300, used(300)),
  op('refund', '2024-05-01T14:00:00.000Z', 50, used(50)),
];
const run = (at, extra = 0, operations = ops, conditions = terms) =>
  depositHistoricalLedger(operations, deposit, conditions, new Date(at), extra);
assert.equal(run('2024-01-01T14:00:00.000Z').available, 0,
  'A 2024 visit cannot spend a deposit funded on a later day');
assert.equal(run('2024-02-01T14:00:00.000Z').available, 1000,
  'Current expired status does not erase the 2024 ledger');
assert.equal(run('2024-04-02T14:00:00.000Z').available, 1200,
  'Both funding events and an earlier service payment affect as-of balance');
assert.equal(run('2024-05-02T14:00:00.000Z').available, 1250,
  'Refund is recorded as a separate dated event');
assert.equal(run('2026-11-23T14:00:00.000Z').remaining, 1250,
  'Expiry retains the financial remainder instead of treating it as spent');
assert.equal(run('2026-11-23T14:00:00.000Z').remainingPrincipal, 1250,
  'Historical principal remains auditable after the deposit term');
assert.deepEqual(JSON.parse(JSON.stringify(run('2024-02-01T14:00:00.000Z', 750).allocation)),
  { amount: 750, principalAmount: 750, benefitAmount: 0 });
assert.throws(() => run('2024-02-01T14:00:00.000Z', 1000.01),
  /Недостаточно средств/, 'Never spend money before it was funded');
assert.throws(() => run('2024-02-01T14:00:00.000Z', 100, [
  op('deposit-funding', '2024-01-02T12:00:00.000Z', 1000),
  op('payment', '2024-04-01T14:00:00.000Z', 950, used(950)),
]), /последующих операций/,
'A new backdated payment cannot make a later confirmed service go negative');
const importedSpend = {
  kind: 'deposit-import-spend', status: 'completed',
  sourceType: 'deposit', sourceId: deposit,
  occurredAt: '2024-06-01T12:00:00.000Z',
  data: { amount: 200, depositAllocations: used(200) },
};
assert.equal(run('2026-11-23T14:00:00.000Z', 0, [...ops, importedSpend]).remaining, 1050,
  'Imported spending without a Journal Record must reduce the same canonical deposit ledger');
assert.throws(() => run('2024-02-01T14:00:00.000Z', 100, [
  op('deposit-funding', '2024-01-02T12:00:00.000Z', 1000),
  { ...importedSpend, occurredAt: '2024-04-01T14:00:00.000Z',
    data: { amount: 950, depositAllocations: used(950) } },
]), /последующих операций/,
  'A backdated spend must not overdraw a later imported spending event');
const accrual = { benefitType: 'accrual', benefitValue: 20 };
const accrualOps = [op('deposit-funding', '2024-01-02T12:00:00.000Z', 1000)];
assert.equal(run('2024-01-03T12:00:00.000Z', 0, accrualOps, accrual).available, 1200);
assert.deepEqual(JSON.parse(JSON.stringify(run('2024-01-03T12:00:00.000Z', 1100, accrualOps, accrual).allocation)),
  { amount: 1100, principalAmount: 1000, benefitAmount: 100 },
  'Accompanying bonus cannot be mistaken for the actual principal');
assert.equal(run('2024-02-01T12:00:00.000Z', 0, [
  ...ops, op('deposit-withdrawal', '2024-01-31T12:00:00.000Z', 700),
]).available, 0, 'Deposit withdrawal closes the old balance');

// Exercise the production expired-deposit allocation path, not just its pure
// ledger helper, with a transaction stub that forbids materialized writes.
const state = readFileSync(new URL('../server/src/loyalty/deposit-state.ts', import.meta.url), 'utf8');
const body = state.slice(state.indexOf('function objectValue('),
  state.indexOf('export async function restoreDepositAllocations(')).replaceAll('export ', '');
const { consumeDepositAllocations, expireDepositInstances } = runInNewContext(
  stripTypeScriptTypes(body, { mode: 'strip' }) + '\n({ consumeDepositAllocations, expireDepositInstances })',
  { planProfessionalDepositActivity, depositHistoricalLedger, planProfessionalDepositExpiry, Error, BadRequestException: class extends Error {} },
);
let updates = 0;
const autoExpiryWrites = [];
const oldDeposit = {
  id: deposit, depositId: deposit, status: 'active',
  terms: { ...terms, termMode: 'dated', termStartDate: '2024-01-01', termEndDate: '2025-01-31' },
  balance: 1250, principalBalance: 1250, benefitBalance: 0,
};
const expiryDb = {
  loyaltyDepositInstance: {
    findMany: async () => [oldDeposit],
    updateMany: async (value) => { autoExpiryWrites.push(value.data); },
  },
};
await expireDepositInstances(expiryDb, 'tenant-1', deposit);
assert.deepEqual(JSON.parse(JSON.stringify(autoExpiryWrites)), [{ status: 'expired' }],
  'On expiry Core must only change status, NEVER zero unused principal/benefit/balance');
autoExpiryWrites.length = 0;
await expireDepositInstances({
  loyaltyDepositInstance: {
    findMany: async () => [{
      ...oldDeposit,
      terms: { ...oldDeposit.terms, termStartDate: '2099-01-01', termEndDate: '2099-12-31' },
    }],
    updateMany: async (value) => { autoExpiryWrites.push(value.data); },
  },
}, 'tenant-1', deposit);
assert.equal(autoExpiryWrites.length, 0, 'A future start must not be confused with expiration');
const expired = {
  id: deposit, depositId: deposit, personKey: 'person-1', status: 'expired',
  terms: { ...terms, termMode: 'dated', termStartDate: '2024-01-01', termEndDate: '2025-01-31' },
  fundedAt: new Date('2024-01-02T12:00:00.000Z'),
  balance: 0, principalBalance: 0, benefitBalance: 0,
};
const tx = {
  loyaltyDepositInstance: {
    findUnique: async () => expired,
    update: async () => { updates += 1; throw new Error('Historical payment may not reopen deposit'); },
  },
  financeOperation: { findMany: async () => ops },
};
const receipt = await consumeDepositAllocations(tx, 'tenant-1',
  [{ depositId: deposit, amount: 200 }], 'person-1', new Date('2024-03-15T14:00:00Z'), true);
assert.equal(receipt.length, 1);
assert.equal(receipt[0].amount, 200);
assert.equal(receipt[0].principalAmount, 200);
assert.equal(updates, 0, 'Backfill never changes the expired status or materialized financial facts');
await assert.rejects(
  consumeDepositAllocations(tx, 'tenant-1', [{ depositId: deposit, amount: 100 }],
    'person-OTHER', new Date('2024-03-15T14:00:00Z'), true),
  /другому человеку|принадлежит/,
);
await assert.rejects(
  consumeDepositAllocations(tx, 'tenant-1', [{ depositId: deposit, amount: 100 }],
    'person-1', new Date('2025-02-01T14:00:00Z'), true),
  /недоступен/,
);

const currentViewSource = readFileSync(new URL('../server/src/loyalty/deposit.service.ts', import.meta.url), 'utf8');
assert.match(currentViewSource, /row.status === 'expired'\s*\? await planProfessionalDepositNet/,
  'Already-zeroed deposits must display their actual unused balance from FinanceOperation');
const paySource = readFileSync(new URL('../server/src/finance/payment-settlement.service.ts', import.meta.url), 'utf8');
assert.match(paySource, /occurredAt,\s*historicalRecordPayment,\s*recordVisitAt/,
  'Keep the actual payment date and visit-date entitlement separate');
const prematureTx = {
  ...tx,
  loyaltyDepositInstance: {
    ...tx.loyaltyDepositInstance,
    findUnique: async () => ({
      ...expired, terms: { ...expired.terms, termEndDate: '2099-12-31' },
    }),
  },
};
await assert.rejects(
  consumeDepositAllocations(prematureTx, 'tenant-1',
    [{ depositId: deposit, amount: 100 }], 'person-1',
    new Date('2024-03-15T14:00:00Z'), true),
  /недоступен/,
  'Manually ended assignment must not regain spendability through historical backfill',
);

 // An active deposit must not spend funding posted after an old service date,
 // even when the payment itself is entered later and today's balance is positive.
const activeTerms = {
  benefitType: 'discount', benefitValue: 20,
  termMode: 'dated', termStartDate: '2026-11-01', termEndDate: '2026-12-31',
};
const currentPaymentAt = new Date('2026-11-23T12:00:00.000Z');
const oldVisitAt = new Date('2026-11-10T12:00:00.000Z');
const futureVisitAt = new Date('2026-12-01T12:00:00.000Z');
const active = {
  ...expired, status: 'active', terms: activeTerms,
  fundedAt: new Date('2026-11-01T12:00:00.000Z'),
  principalBalance: 400, benefitBalance: 0, balance: 400,
};
const activeWrites = [];
let activeHistory = [
  op('deposit-funding', '2026-11-01T12:00:00.000Z', 100),
  op('deposit-funding', '2026-11-20T12:00:00.000Z', 300),
];
const activeTx = {
  loyaltyDepositInstance: {
    findMany: async () => [],
    findUnique: async () => active,
    update: async (entry) => { activeWrites.push(entry.data); },
  },
  financeOperation: { findMany: async () => activeHistory },
};
await assert.rejects(
  consumeDepositAllocations(activeTx, 'tenant-1',
    [{ depositId: deposit, amount: 200 }], 'person-1', currentPaymentAt, false, oldVisitAt),
  /Недостаточно средств/,
  'The Nov 20 top-up cannot fund the Nov 10 visit, even if payment is made Nov 23',
);
assert.equal(activeWrites.length, 0, 'Rejected later funding must not change the deposit');
activeHistory = [op('deposit-funding', '2026-11-20T12:00:00.000Z', 400)];
active.fundedAt = new Date('2026-11-20T12:00:00.000Z');
await assert.rejects(
  consumeDepositAllocations(activeTx, 'tenant-1',
    [{ depositId: deposit, amount: 50 }], 'person-1', currentPaymentAt, false, oldVisitAt),
  /недоступен|первого внесения/,
  'Initial funding after the visit is forbidden at Core, not only hidden by Professional',
);
active.fundedAt = new Date('2026-11-01T12:00:00.000Z');
activeHistory = [
  op('deposit-funding', '2026-11-01T12:00:00.000Z', 300),
  op('payment', '2026-11-20T12:00:00.000Z', 250, used(250)),
];
await assert.rejects(
  consumeDepositAllocations(activeTx, 'tenant-1',
    [{ depositId: deposit, amount: 100 }], 'person-1', currentPaymentAt, false, oldVisitAt),
  /последующих операций/,
  'A dated payment must not overdraw the deposit after a later confirmed payment',
);
activeHistory = [op('deposit-funding', '2026-11-01T12:00:00.000Z', 300)];
active.balance = 300;
active.principalBalance = 300;
const correct = await consumeDepositAllocations(activeTx, 'tenant-1',
  [{ depositId: deposit, amount: 100 }], 'person-1', currentPaymentAt, false, oldVisitAt);
assert.equal(correct[0].principalAmount, 100);
assert.equal(activeWrites.at(-1).balance, 200,
  'A valid old-visit payment reduces the present-day active materialized balance');
await assert.rejects(
  consumeDepositAllocations(activeTx, 'tenant-1',
    [{ depositId: deposit, amount: 100 }], 'person-1', currentPaymentAt, false,
    new Date('2027-01-01T12:00:00.000Z')),
  /недоступен/,
  'A future appointment after the end date cannot be prepaid from this deposit',
);
await assert.rejects(
  consumeDepositAllocations(activeTx, 'tenant-1',
    [{ depositId: deposit, amount: 50 }], 'person-1',
    new Date('2026-10-20T12:00:00.000Z'), true, futureVisitAt),
  /недоступен/,
  'Backdated payment before the first real funding cannot consume a future visit',
);

// A genuine dated backfill is still possible while the deposit is active.
activeHistory = [op('deposit-funding', '2026-11-01T12:00:00.000Z', 300)];
active.principalBalance = 300;
active.balance = 300;
const backdated = await consumeDepositAllocations(activeTx, 'tenant-1',
  [{ depositId: deposit, amount: 100 }], 'person-1',
  new Date('2026-11-15T12:00:00.000Z'), true, oldVisitAt);
assert.equal(backdated[0].amount, 100);
assert.equal(activeWrites.at(-1).balance, 200,
  'Dated backfill on an active program updates its current balance');
const prepaid = await consumeDepositAllocations(activeTx, 'tenant-1',
  [{ depositId: deposit, amount: 50 }], 'person-1', currentPaymentAt, false, futureVisitAt);
assert.equal(prepaid[0].amount, 50,
  'An eligible future appointment can be prepaid with money already received');

console.log('Historical deposit ledger: PASS');

// Zero principal is a valid explicit fact, not a missing value.
const restoreBody = state.slice(state.indexOf('function objectValue('), state.indexOf('export async function reconsumeDepositAllocations(')).replaceAll('export ', '');
const { restoreDepositAllocations } = runInNewContext(stripTypeScriptTypes(restoreBody,{mode:'strip'})+'\n({ restoreDepositAllocations })',{planProfessionalDepositActivity,depositHistoricalLedger,Error,BadRequestException:class extends Error{}});
let restored;
await restoreDepositAllocations({loyaltyDepositInstance:{
  findUnique:async()=>({id:deposit,status:'active',terms:{},principalBalance:0,benefitBalance:10}),
  update:async value=>{restored=value.data;},
}},'tenant-1',used(100,0,100),new Date('2026-11-27T12:00:00Z'));
assert.equal(restored.principalBalance,0,'Bonus-only refund must not mint cash principal');
assert.equal(restored.benefitBalance,110);
assert.equal(restored.balance,110);
const { planPaymentRefund } = await importProfessional('backend/finance/payment-funding-plan.mjs');
const plannedBonusRefund = planPaymentRefund({
  amount: 50, payment:{ serviceAmount: 100, depositAllocations: used(100,0,100) },
  priorRefunds:[{serviceAmount:20,depositAllocations:used(20,0,20)}],
});
assert.deepEqual(plannedBonusRefund.restoredDeposits, used(50,0,50),
  'Used Professional refund planner keeps an explicit zero principal');
assert.equal(plannedBonusRefund.cashRefund,0,'Bonus-only refund is never refunded as cash');

const require = createRequire(import.meta.url);
const { planProfessionalDepositDiscountPayment: depositDiscountForPayment, planProfessionalDepositDiscountRefund: depositDiscountForRefund } =
  require('../server/dist/finance/professional-payment-plan.js');
const resetPlanner = await installProfessionalPlannerFixture();
try {
const sourceCondition = {programType:'deposit',depositId:deposit,percent:20};
const discountSettlement = {planTotal:8000,pricePercentTotal:2000};
const discountPayment = await depositDiscountForPayment(sourceCondition,discountSettlement,8000);
assert.equal(discountPayment.grossAmount,10000);
assert.equal(discountPayment.benefitAmount,2000);
const pData={serviceAmount:8000,priceCondition:sourceCondition,settlement:discountSettlement,depositDiscount:discountPayment};
const pRow={operationId:'p1',kind:'payment',status:'completed',data:pData};
const quoted={depositId:deposit,terms,principalBalance:42000,benefitBalance:0,balance:42000};
assert.equal(depositRefundQuote(quoted,[pRow]).refundableAmount,40000);
assert.equal(depositRefundQuote(quoted,[pRow]).conditionalWrittenOff,2000);
const refundDiscount=await depositDiscountForRefund(pData,8000);
assert.equal(refundDiscount.grossAmount,10000);
assert.equal(refundDiscount.benefitAmount,2000);
assert.equal(refundDiscount.netAmount,8000);
const refundRow={kind:'refund',status:'completed',originalOperationId:'p1',data:{serviceAmount:8000,depositDiscount:refundDiscount}};
assert.equal(depositRefundQuote({...quoted,principalBalance:50000,balance:50000},[pRow,refundRow]).refundableAmount,50000);
assert.equal((await depositDiscountForRefund(pData,4000)).benefitAmount,1000);
assert.equal((await depositDiscountForRefund(pData,4000,4000)).benefitAmount,1000);
assert.equal((await depositDiscountForPayment(sourceCondition,discountSettlement,4000,4000)).benefitAmount,1000);
assert.equal(depositRefundQuote(quoted,[{...pRow,data:{...pData,depositDiscount:null}}]).refundableAmount,40000);
assert.equal(depositRefundQuote(quoted,[{...pRow,status:'cancelled'}]).refundableAmount,42000);
await assert.rejects(restoreDepositAllocations({
  loyaltyDepositInstance:{findUnique:async()=>({id:deposit,depositId:deposit,status:'closed',terms,principalBalance:0,benefitBalance:0}),update:async()=>{throw Error('must not reopen');}},
  financeOperation:{findFirst:async()=>({id:'terminated'})},
},'tenant-1',used(8000),new Date('2026-11-27T12:00:00Z')),/расторгнут/);

const funding={operationId:'fund',kind:'deposit-funding',status:'completed',sourceType:'deposit',sourceId:deposit,occurredAt:'2026-11-01T10:00:00Z',data:{amount:50000}};
const paidOp={...pRow,occurredAt:'2026-11-02T10:00:00Z',data:{...pData,depositAllocations:used(8000)}};
const project=depositDiscountAccounting([funding,paidOp],deposit);
assert.equal(project.complete,true);
assert.equal(project.realBalance,40000);
assert.equal(project.benefitBalance,2000);
assert.equal(project.entries.get('p1').realDelta,-10000);
assert.equal(project.entries.get('p1').benefitDelta,2000);
assert.equal(depositRefundQuote(quoted,[funding,paidOp]).accountingComplete,true);
assert.equal(depositRefundQuote(quoted,[funding,paidOp]).refundableAmount,40000);
const fullRefund={...refundRow,operationId:'r1',occurredAt:'2026-11-03T10:00:00Z',data:{...refundRow.data,depositAllocations:used(8000)}};
const returnedAccounting=depositDiscountAccounting([funding,paidOp,fullRefund],deposit);
assert.equal(returnedAccounting.realBalance,50000);
assert.equal(returnedAccounting.benefitBalance,0);
assert.equal(returnedAccounting.entries.get('r1').realDelta,10000);
assert.equal(returnedAccounting.entries.get('r1').benefitDelta,-2000);
const repeat=Array.from({length:5},(_,i)=>({...paidOp,operationId:'repeat-'+i,occurredAt:'2026-11-0'+(i+2)+'T10:00:00Z'}));
const fulfilled=depositDiscountAccounting([funding,...repeat],deposit);
assert.equal(fulfilled.realBalance,0);
assert.equal(fulfilled.benefitBalance,10000);
assert.equal(depositRefundQuote({...quoted,principalBalance:10000,balance:10000},[funding,...repeat]).refundableAmount,0);
const lastPay={...paidOp,operationId:'last',occurredAt:'2026-11-09T10:00:00Z'};
const afterBonusSpend=depositDiscountAccounting([funding,...repeat,lastPay],deposit);
assert.equal(afterBonusSpend.realBalance,0);
assert.equal(afterBonusSpend.benefitBalance,2000);
assert.equal(afterBonusSpend.entries.get('last').benefitUsed,10000);
const cashPayment={...paidOp,data:{...pData,depositAllocations:[]}};
assert.equal(depositRefundQuote({...quoted,principalBalance:50000,balance:50000},[funding,cashPayment]).refundableAmount,48000);

const topped={...funding,operationId:'top',occurredAt:'2026-11-03T10:00:00Z',data:{amount:5000}};
const toppedProjection=depositDiscountAccounting([funding,paidOp,topped],deposit);
assert.equal(toppedProjection.balances.get('top').realBalance,45000);
assert.equal(toppedProjection.balances.get('top').benefitBalance,2000);

} finally { resetPlanner(); }
