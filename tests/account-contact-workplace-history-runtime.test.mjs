import assert from 'node:assert/strict';
const { AccountContactsService } = await import('../server/dist/account-contacts/account-contacts.service.js');

const context = {
  tenantId: 'fixture-professional',
  account: { id:'client-a', phone:'+79999990001', contacts:[{type:'PHONE',value:'79999990001'}] },
  person: { key:'person-a' },
  profile: { tenantId:'fixture-professional', name:'Имя' },
  link: {id:'linked'},
  records: [{ recordId:'active', data:{ workplaceId:'current' } }],
};
const available = ['current','past','unused'].map(key=>({ key, name:key }));
const storedHistory = {
  'fixture-professional': { 'client-a':['past','archived'], 'client-b':['private-other-client'] },
  'other-professional': { 'client-a':['private-other-professional'] },
};
const prisma = {
  businessAuxiliaryState:{ findUnique:async()=>null },
  workplace:{
    findMany:async ({where}) => {
      assert.deepEqual(where,{ tenantId:'fixture-professional', deletedAt:null });
      return available;
    },
    findFirst:async ({where}) => available.find(workplace=>workplace.key===where.key)||null,
  },
  $queryRaw:async (sql, tenantId, accountId) => {
    const scope = sql.join('?');
    assert.match(scope,/h\."tenantId" = \?/);
    assert.match(scope,/h\."eventType" = 'delete'/);
    assert.match(scope,/participant->>'accountId' = \?/);
    assert.match(scope,/COALESCE\(participant->>'accountId', ''\) = ''/);
    return (storedHistory[tenantId]?.[accountId]||[]).map(workplaceKey=>({workplaceKey}));
  },
};
const service = new AccountContactsService(prisma);
service.contactContext = async (_accountId, tenantId) => {
  if (tenantId !== context.tenantId) throw Error('Scope rejected');
  return context;
};
service.programSummaries = async()=>[];
service.accountDiscounts = async()=>new Map();
service.projectedRecords = async()=>[{ id:'active', workplaceId:'current', status:'completed', completed:true }];
const detail=await service.detail('client-a',context.tenantId);
assert.deepEqual(detail.workplaces.map(x=>x.key), ['current','past']);
assert.deepEqual(await service.workplaceHistory('client-a',context.tenantId,'past'),[]);
await assert.rejects(service.workplaceHistory('client-a',context.tenantId,'unused'),/не найдено/i);
await assert.rejects(service.workplaceHistory('client-a',context.tenantId,'archived'),/не найдено/i);
await assert.rejects(service.workplaceHistory('client-a','other-professional','past'),/scope rejected/i);
console.log('PASS: deleted interaction keeps the active workplace without restoring a booking or revealing unrelated workplaces');
