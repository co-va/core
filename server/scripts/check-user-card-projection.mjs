import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { runInNewContext } from 'node:vm';

const source = readFileSync(new URL('../src/account-contacts/account-contacts.service.ts', import.meta.url), 'utf8');
const range = (first, last) => {
  const start = source.indexOf(first);
  const end = source.indexOf(last, start);
  assert.ok(start >= 0 && end > start, first);
  return source.slice(start, end);
};
const code = range('function publicCardAppearance(', 'function publicDiscountText(')
  + range('function publicProgramCard(', '// This is formatting only;');
const { publicContactCard, publicProgramCard, publicAssignedDepositCode } = runInNewContext(
  stripTypeScriptTypes(code, { mode: 'strip' }) + '\n({publicContactCard, publicProgramCard, publicAssignedDepositCode})',
  {
    objectValue: x => x && typeof x === 'object' && !Array.isArray(x) ? x : {},
    arrayValue: x => Array.isArray(x) ? x : [],
    text: x => String(x ?? '').trim(),
  },
);
const plain = x => JSON.parse(JSON.stringify(x));
const scope = 'loyalty-deposit';
const values = { uei: '0025 1156 0012', title: 'Карта', nominal: '30000 ₽', funded: '15000 ₽', metaRight: '15000 ₽', personPhone: 'PRIVATE' };
const template = [{
  scope,
  appearance: { lines: [{ field: 'title', zone: 'right' }, { field: 'metaRight' }] },
  photo: '/template.jpg',
  photoPosition: '30% 70%',
}];
for (const appearance of [{ lines: [] }, { gradient: { from: '#112233' } }, { lines: Array.from({ length: 9 }, () => ({ field: '' })) }]) {
  const card = plain(publicProgramCard(template, scope, values, { cardAppearance: appearance }));
  assert.deepEqual(card.appearance, appearance);
  assert.deepEqual(card.fields, []);
  assert.equal(card.photo, '');
  assert.equal(card.photoPosition, '50% 50%');
}
const authored = plain(publicProgramCard(template, scope, values, {
  cardAppearance: { lines: [{ field: 'uei' }, { field: 'funded' }, { field: 'personPhone' }, { field: 'metaRight' }] },
  photo: '/own.jpg', photoPosition: '20% 60%',
}));
assert.deepEqual(authored.fields.map(x => [x.value, x.text]), [['uei', values.uei], ['metaRight', values.nominal], ['funded', values.funded]]);
assert.equal(authored.appearance.lines[2].field, '');
assert.equal(authored.photo, '/own.jpg');
assert.equal(authored.photoPosition, '20% 60%');
const legacy = plain(publicProgramCard(template, scope, values, { cardAppearance: {} }));
assert.deepEqual(legacy.fields.map(x => [x.value, x.text]), [['title', values.title], ['metaRight', values.funded]]);
assert.equal(legacy.photo, '/template.jpg');
assert.equal(legacy.photoPosition, '30% 70%');
assert.equal(publicProgramCard(template, scope, values, { photo: '' }).photo, '');
assert.deepEqual(plain(publicProgramCard([], scope, values)), { appearance: {}, fields: [], photo: '', photoPosition: '50% 50%' });
for (const appearance of [{}, { lines: [] }]) {
  const contact = plain(publicContactCard(appearance, [{ value: 'name', label: 'Имя', text: 'Name' }], '', '30% 60%'));
  assert.deepEqual(contact.appearance, appearance);
  assert.deepEqual(contact.fields, []);
  assert.equal(contact.photo, '');
}
const codes = { 'loyalty-deposit-program:program': '0025', 'person:person': '1156' };
assert.equal(publicAssignedDepositCode(codes, { key: 'person' }, { programId: 'program', cardSequence: 12 }), values.uei);
assert.equal(publicAssignedDepositCode(codes, { key: 'person' }, { programId: 'program' }), '0025');
console.log('PASS published card projection: explicit empty shape, own media, saved template only when absent, field whitelist, factual deposit ID');
