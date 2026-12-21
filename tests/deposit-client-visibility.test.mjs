import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { runInNewContext } from 'node:vm';

function source(path) {
  return readFileSync(new URL('../server/src/' + path, import.meta.url), 'utf8');
}
function between(file, first, last) {
  const start = file.indexOf(first);
  const end = file.indexOf(last, start);
  assert.ok(start >= 0 && end > start, first);
  return file.slice(start, end);
}
const aux = source('auxiliary-state/auxiliary-state.service.ts');
const client = source('account-contacts/account-contacts.service.ts');
class BadRequestException extends Error {}
class ConflictException extends Error {}
class NotFoundException extends Error {}
const contract = runInNewContext(stripTypeScriptTypes(
  between(aux, 'function stable(', 'function json(') +
  between(aux, 'const DEPOSIT_MUTABLE_FIELDS', '@Injectable()') +
  '({' + between(aux, 'private protectDepositPrograms(', '  private async assertInvestmentMutationAllowed(').replace('private ', '') +
  ',' + between(client, 'private async visibleDepositSummaries(', '  private async programSummaries(').replace('private ', '') +
  ',' + between(client, 'async depositDetail(', '  async consentState(') + '})',
), {
  objectValue: value => value && typeof value === 'object' && !Array.isArray(value) ? value : {},
  clone: structuredClone,
  text: value => String(value ?? '').trim(),
  BadRequestException,
  ConflictException,
  NotFoundException,
});
const olderProgram = {id:'old', status:'closed', archivedAt:'2026-01-01', amount:50000, benefitValue:20, termEndDate:'2025-12-31', updatedAt:'2025-01-01'};
const [manualOnly] = contract.protectDepositPrograms([olderProgram], [{...olderProgram, showToAll:false}]);
assert.deepEqual(manualOnly, {...olderProgram, showToAll:false});
const [show] = contract.protectDepositPrograms([manualOnly], [{...manualOnly, showToAll:true}]);
assert.deepEqual(show, {...olderProgram, showToAll:true});
for (const edit of [{amount:20000},{benefitValue:10},{termEndDate:'2026-12-31'}]) {
  assert.throws(() => contract.protectDepositPrograms([olderProgram], [{...olderProgram, showToAll:false, ...edit}]), ConflictException);
}
assert.throws(() => contract.protectDepositPrograms([olderProgram], [{...olderProgram, showToAll:'false'}]), BadRequestException);

const rows = [
  { depositId:'old-shown', programId:'old', status:'expired', terms:{presentation:{visibleToPerson:true}} },
  { depositId:'old-hidden', programId:'old', status:'expired', terms:{presentation:{visibleToPerson:false}} },
  { depositId:'new-card', programId:'old', status:'pending', terms:{} },
];
const mock = program => ({
  deposits: {list: async () => rows},
  prisma: {loyaltyDepositProgram:{findMany: async () => [{programId:'old', data:program}]}},
});
const visibleIds = async program => Array.from(await contract.visibleDepositSummaries.call(mock(program),'staging-tenant','staging-client'), card=>card.depositId);
assert.deepEqual(await visibleIds(olderProgram), ['old-shown','new-card']);
assert.deepEqual(await visibleIds(manualOnly), ['old-shown']);
rows[0].terms.presentation.visibleToPerson = false;
assert.deepEqual(await visibleIds(manualOnly), []);
rows[0].terms.presentation.visibleToPerson = true;
assert.deepEqual(await visibleIds(manualOnly), ['old-shown']);
console.log('PASS: visibility of old and new deposits changes independently of protected terms');

let allowedReads = [];
let requestedQueries = [];
const details = {
  'visible-pending': { programId: 'old', terms: { presentation: { visibleToPerson: true } } },
  'inherited': { programId: 'old', terms: {} },
  'blocked': { programId: 'old', terms: { presentation: { visibleToPerson: false } } },
  'other-owner': { programId: 'old', terms: {} },
};
const detailContext = {
  contactContext: async () => ({ tenantId: 'shop', person: { key: 'person-a' } }),
  prisma: {
    loyaltyDepositInstance: { findFirst: async ({ where }) => {
      requestedQueries.push([where.tenantId, where.personKey, where.depositId]);
      if (where.tenantId !== 'shop' || where.personKey !== 'person-a' || where.depositId === 'other-owner') return null;
      return details[where.depositId] || null;
    }},
    loyaltyDepositProgram: { findUnique: async ({ where: { tenantId_programId } }) => {
      assert.equal(tenantId_programId.tenantId, 'shop');
      assert.equal(tenantId_programId.programId, 'old');
      return { data: { showToAll: false } };
    }},
  },
  deposits: {
    list: () => { throw new Error('Opening one deposit must not project other deposits'); },
    get: async (tenantId, depositId) => { allowedReads.push([tenantId, depositId]); return depositId; },
  },
};
assert.equal(await contract.depositDetail.call(detailContext, 'account', 'shop', 'visible-pending'), 'visible-pending');
for (const id of ['inherited', 'blocked', 'other-owner', 'missing']) {
  await assert.rejects(() => contract.depositDetail.call(detailContext, 'account', 'shop', id), NotFoundException);
}
assert.deepEqual(allowedReads, [['shop', 'visible-pending']]);
assert.ok(requestedQueries.every(([tenantId, personKey]) => tenantId === 'shop' && personKey === 'person-a'));
console.log('PASS: only the owned and published assignment is projected; detail does not list all deposits');
