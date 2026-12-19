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

const auxiliary = readFileSync(new URL('../src/auxiliary-state/auxiliary-state.service.ts', import.meta.url), 'utf8');
const initializeSource = auxiliary.slice(
  auxiliary.indexOf('  async initializeUnsetCardViews('), auxiliary.indexOf('  async updateDataset('),
);
const initialize = runInNewContext(stripTypeScriptTypes('({' + initializeSource + '}).initializeUnsetCardViews', { mode: 'strip' }), {
  objectValue: x => x && typeof x === 'object' && !Array.isArray(x) ? x : {},
  text: x => String(x ?? '').trim(), json: plain,
  normalize: x => ({ cardAppearanceTemplates: x?.cardAppearanceTemplates ?? [] }),
});
const layout = { lines: Array.from({ length: 9 }, (_, i) => ({
  cells: { left: { field: i === 5 ? 'title' : '' }, center: { field: '' }, right: { field: '' } },
})) };
const written = [];
const model = (table, items) => ({
  findUnique: async ({ where }) => {
    const key = where.tenantId_key?.key ?? where.tenantId_programId?.programId ?? 'profile';
    return items[key] ?? null;
  },
  updateMany: async (change) => {
    assert.equal(change.where.tenantId, 'tenant');
    assert.ok(change.where.updatedAt);
    written.push({ table, ...change });
    return { count: change.where.id === 'race' ? 0 : 1 };
  },
});
let common = [];
const db = {
  businessAuxiliaryState: { findUnique: async () => ({ data: { cardAppearanceTemplates: common } }) },
  profile: model('profile', { profile: { id: 'profile', updatedAt: 1, cardAppearance: {} } }),
  workplace: model('workplace', {
    visible: { id: 'visible', updatedAt: 2, cardAppearance: {} },
    empty: { id: 'empty', updatedAt: 2, cardAppearance: { lines: [] } },
    deleted: { id: 'deleted', updatedAt: 2, deletedAt: true },
  }),
  loyaltyDepositProgram: model('program', {
    unchanged: { id: 'unchanged', updatedAt: 3, data: { amount: 75000, showToAll: false } },
    race: { id: 'race', updatedAt: 3, data: {} },
    blank: { id: 'blank', updatedAt: 3, data: { cardAppearance: { lines: [] } } },
  }),
};
const candidates = {
  profile: layout,
  workplaces: ['visible', 'empty', 'deleted'].map(key => ({ key, appearance: layout })),
  depositPrograms: ['unchanged', 'race', 'blank'].map(key => ({ key, appearance: layout })),
};
const saved = await initialize.call({ prisma: db }, 'tenant', 'owner', candidates);
assert.deepEqual(plain(saved), { profile: 1, workplaces: 1, depositPrograms: 1 });
assert.deepEqual(written.map(x => x.where.id), ['profile', 'visible', 'unchanged', 'race']);
assert.deepEqual(written[2].data.data, { amount: 75000, showToAll: false, cardAppearance: layout });
assert.deepEqual(plain(publicProgramCard([], scope, values, written[2].data.data)).fields.map(x => x.value), ['title']);
common = [{ scope: 'loyalty-deposit', appearance: { lines: [] } }];
written.length = 0;
const noReplace = await initialize.call({ prisma: db }, 'tenant', 'owner', candidates);
assert.equal(noReplace.depositPrograms, 0);
assert.deepEqual(written.map(x => x.where.id), ['profile', 'visible']);
console.log('PASS Professional initialization stores exact views only once; blank, visibility, stale writes and shared appearance stay intact');

const initializedAccountViews = [];
const savedWallet = { id:'wallet', label:'Wallet' };
const accountProjectedView = { lines: layout.lines.map((row, i) => i === 8
  ? { cells: { ...row.cells, right: { field:'currentAmount' } } } : row) };
let accountMixedViews = [{scope:'loyalty-deposit',appearance:layout}];
const accountDb = { businessAuxiliaryState: {
  findUnique: async () => ({ data: { wallets:[savedWallet], cardAppearanceTemplates:accountMixedViews }, updatedAt: 8 }),
  updateMany: async (change) => { initializedAccountViews.push(change); accountMixedViews = change.data.data.cardAppearanceTemplates; },
} };
await initialize.call({prisma:accountDb},'tenant','owner',{personalAccount:accountProjectedView});
await initialize.call({prisma:accountDb},'tenant','owner',{personalAccount:layout});
assert.equal(initializedAccountViews.length,1);
assert.deepEqual(plain(initializedAccountViews[0].where),{tenantId:'tenant',updatedAt:8});
assert.deepEqual(initializedAccountViews[0].data.data.wallets,[savedWallet]);
const displayAccount = plain(publicProgramCard(accountMixedViews,'loyalty-personal-account',{title:'Name',currentAmount:'13400 ₽'}));
assert.deepEqual(displayAccount.fields.map(x=>x.text),['Name','13400 ₽']);
accountMixedViews = [{scope:'loyalty-personal-account',appearance:{lines:[]}}];
await initialize.call({prisma:accountDb},'tenant','owner',{personalAccount:layout});
assert.equal(initializedAccountViews.length,1,'An intentionally blank personal account view must not be overwritten');
console.log('PASS existing Professional Personal Account card is saved once without recreating its data');

const recordAuthor = readFileSync(new URL('../src/record/record.service.ts', import.meta.url), 'utf8');
const authorStart = recordAuthor.indexOf('      // Legacy Journal records may retain the creator');
const authorEnd = recordAuthor.indexOf('      result.push({', authorStart);
assert.ok(authorStart >= 0 && authorEnd > authorStart);
const projectName = runInNewContext(stripTypeScriptTypes(
  '(async (record, events, publicProfiles, tenantId) => {' +
  recordAuthor.slice(authorStart, authorEnd) + '\nreturn creatorName;})', { mode: 'strip' },
), {
  objectValue: x => (x && typeof x === 'object' && !Array.isArray(x)) ? x : {},
  text: x => String(x ?? '').trim(),
});
const names = [
  { id: 'target-profile', key: 'profile', platformAccountId: 'target', name: 'Мария', surname: 'Иванова' },
  { id: 'author-profile', key: 'profile', platformAccountId: 'author', name: 'Имя', surname: 'Автора' },
];
const first = { type: 'created', source: 'journal', at: '2026-12-18T18:49:00.000Z', actor: { type:'profile', accountId:'author' } };
const edit = { type: 'rescheduled', source: 'journal', at: '2026-12-18T19:00:00.000Z', actor: { type:'profile', accountId:'target' } };
assert.equal(await projectName({ source:'journal', createdBy:{} }, [first, edit], names, 'tenant'), 'Имя Автора');
assert.equal(await projectName({ source:'journal', createdBy:{type:'account',accountId:'user'} }, [first, edit], names, 'tenant'), '');
assert.equal(await projectName({ source:'journal', createdBy:{type:'profile',profileId:'profile'} }, [], names, 'tenant'), '');
assert.equal(await projectName({ source:'journal', createdBy:{} }, [edit], names, 'tenant'), '');
assert.equal(await projectName({ source:'journal', createdBy:{type:'profile',profileId:'author-profile'} }, [], names, 'tenant'), 'Имя Автора');
console.log('PASS client receipt uses the record creator, not an edit, assigned provider or guessed identity');

const ownerWriteStart = recordAuthor.indexOf('  async upsertFromOwner(');
const ownerWriteEnd = recordAuthor.indexOf('\n    const current =', ownerWriteStart);
const ownerWrite = runInNewContext(stripTypeScriptTypes('({' + recordAuthor.slice(ownerWriteStart, ownerWriteEnd) + '\n}}).upsertFromOwner'), {
  objectValue: x => x && typeof x === 'object' && !Array.isArray(x) ? x : {},
  clone: plain,
  text: x => String(x ?? '').trim(),
});
const fakeWriter = {
  prisma: { record: { findUnique: async () => null } },
  create: async (tenant, incoming) => incoming,
};
const fromJournal = await ownerWrite.call(fakeWriter,'tenant','record',{record:{source:'journal',createdBy:{name:'Untrusted display name'}}},'actual-signed-account');
assert.deepEqual(plain(fromJournal.createdBy),{type:'profile',platformAccountId:'actual-signed-account'});
const otherChannel = await ownerWrite.call(fakeWriter,'tenant','record',{record:{source:'online-booking',createdBy:{type:'account',accountId:'actual-client'}}},'unrelated-account');
assert.deepEqual(plain(otherChannel.createdBy),{type:'account',accountId:'actual-client'});
console.log('PASS authenticated Professional is recorded at creation, not guessed from request data or assigned provider');
