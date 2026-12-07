import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { runInNewContext } from 'node:vm';
import { importProfessional } from './warehouse-planner-fixture.mjs';
const { planFinancePriceCondition } = await importProfessional('backend/finance/price-condition-plan.mjs');

const read = (path) => readFileSync(new URL('../' + path, import.meta.url), 'utf8');
const price = read('server/src/loyalty/price-condition.ts');
const record = read('server/src/record/record.service.ts');
const payment = read('server/src/finance/payment-settlement.service.ts');
const depositState = read('server/src/loyalty/deposit-state.ts');

const priceSource = price.slice(price.indexOf('function objectValue(')).replaceAll('export ', '');
assert.ok(priceSource.includes('function visitDatePriceMoment('));
const depositSource = depositState.slice(
  depositState.indexOf('function objectValue('),
  depositState.indexOf('export function depositPersonKey('),
).replaceAll('export ', '');

const depositRules = runInNewContext(
  stripTypeScriptTypes(depositSource, { mode: 'strip' }) + '\n({ depositTermActiveAt })',
);
const rows = [{
  personKey: 'person-1', depositId: 'deposit-1', status: 'active',
  terms: { termMode: 'dated', termStartDate: '2026-11-01', termEndDate: '2026-11-30',
    benefitType: 'discount', benefitValue: 20 },
}];
const planProfessionalPriceCondition = async (mode, at, selected, extra = []) => {
  const deposits = selected.map((row,i)=>({ref:'d'+i,state:row.status,
    termMode:row.terms.termMode,startDay:row.terms.termStartDate,endDay:row.terms.termEndDate,
    fundedDay:row.fundedAt?.toISOString().slice(0,10) || '',benefitType:row.terms.benefitType,percent:row.terms.benefitValue}));
  return planFinancePriceCondition({mode,visitDay:at.toISOString().slice(0,10),today:'2026-12-07',deposits,extra});
};
const pricing = runInNewContext(
  stripTypeScriptTypes(priceSource, { mode: 'strip' })
    + '\n({ visitDatePriceMoment, resolveSelectedRecordProgramPricePercent })',
  {
    BadRequestException: class BadRequestException extends Error {},
    planProfessionalPriceCondition,
    expireDepositInstances: async () => {},
    describePriceConditionConflict: () => 'Две программы',
    depositPersonKey: (person) => String(person?.key || person?.id || ''),
  },
);
const effective = async (date, selection = null) =>
  (await pricing.resolveSelectedRecordProgramPricePercent(
    { loyaltyDepositInstance: {
      findMany: async ({where}) => rows.filter(row => row.personKey === where.personKey),
      findUnique: async ({where}) => rows.find(row=>row.depositId===where.tenantId_depositId.depositId),
    } }, 'tenant-1', { key: 'person-1', discountPercent: 20 }, selection,
    pricing.visitDatePriceMoment(date),
  )).percent;
assert.equal(await effective('2026-11-29'), 20);
assert.equal(await effective('2026-11-30'), 20, 'End date in the "По" field is included');
assert.equal(await effective('2026-12-01'), 0, 'From the next day the deposit has no price benefit');
assert.equal(await effective('2026-12-05'), 0);
assert.equal(await effective('2026-11-30', { type: 'deposit', assignmentId: 'deposit-1' }), 20);
await assert.rejects(effective('2026-12-01', { type: 'deposit', assignmentId: 'deposit-1' }), /недоступен/);
assert.equal(await effective('2026-11-30', { type: 'certificate' }), 0);
assert.throws(() => pricing.visitDatePriceMoment('2026-02-30'), /Некорректная дата визита/);
rows.push({
  personKey: 'person-1', depositId: 'deposit-2', status: 'active',
  terms: { termMode: 'dated', termStartDate: '2026-12-04', termEndDate: '2027-01-31',
    benefitType: 'discount', benefitValue: 30 },
});
assert.equal(await effective('2026-12-05'), 30, 'A new deposit applies its own rate');

// Historical records must price a previously expired deposit as of the VISIT,
// not according to its status in the present-day materialized balance.
const pastTerms = {
  termMode: 'dated', termStartDate: '2024-01-01', termEndDate: '2025-01-31',
  benefitType: 'discount', benefitValue: 20,
};
const historicExpired = {
  personKey: 'person-1', depositId: 'historic-1', status: 'expired',
  fundedAt: new Date('2024-01-02T12:00:00.000Z'), terms: pastTerms,
};
const historicalProjectionSource = depositState.slice(
  depositState.indexOf('function objectValue('),
  depositState.indexOf('export async function activeDepositPriceSources('),
).replaceAll('export ', '');
const historicalProjection = runInNewContext(
  stripTypeScriptTypes(historicalProjectionSource, { mode: 'strip' }) +
    '\n({ depositPriceSourcesFromRows })',
);
const historicRate = (day) => historicalProjection.depositPriceSourcesFromRows(
  [historicExpired], 'person-1', pricing.visitDatePriceMoment(day),
).map(item => item.percent);
assert.deepEqual(Array.from(historicRate('2024-01-01')), [], 'Cannot discount before funding');
assert.deepEqual(Array.from(historicRate('2024-01-15')), [20], 'Expired now, but valid on past visit');
assert.deepEqual(Array.from(historicRate('2025-01-31')), [20], 'Past end date is inclusive');
assert.deepEqual(Array.from(historicRate('2025-02-01')), [], 'Past day after term is excluded');
assert.match(record, /historicalOwnerEntry = !publicBooking/,
  'Manual historic Journal entries do not require an old configured working day');
assert.match(record, /if \(!historicalOwnerEntry\) \{/,
  'Past owner Record edits bypass only the workday availability check');

assert.match(record, /visitDatePriceMoment\(visitDate\)/,
  'Record must price by its actual service date');
assert.match(record, /repriceUnpaidVisit/,
  'Rescheduling an unpaid Record must update the deposit condition');
assert.match(record, /storedPayment.paid <= 0.009/,
  'Unpaid Record display must follow newly issued/expired program terms');
assert.match(record, /this.finance.repriceSettlement\(/,
  'Record display must use the shared Settlement repricer');
assert.match(payment, /visitDatePriceMoment\(record\.date\)/,
  'Record prepayment must use the canonical visit date');
assert.match(payment, /source\.type === 'record'[\s\S]*?recordRow = await tx\.record\.findUnique/,
  'Payment must look up the Record, not trust a date supplied by the payer');
assert.match(payment, /resolvePersonPricePercent\(tx, tenantId, person, occurredAt\)/,
  'Non-Record payments still use actual operation dates');
console.log('Deposit visit date pricing: PASS');
