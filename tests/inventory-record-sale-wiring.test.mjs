import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
const inv = readFileSync('server/src/inventory/inventory.service.ts','utf8');
const rec = readFileSync('server/src/record/record.service.ts','utf8');
const core = readFileSync('server/src/business-state/business-state.service.ts','utf8');
const mod = readFileSync('server/src/record/record.module.ts','utf8');
assert.match(inv,/async syncRecordSalesInTx\(/);
assert.match(inv,/sourceType = 'record-sale'/);
assert.match(inv,/kind: 'SALE'/);
assert.match(inv,/kind: 'RETURN'/);
assert.match(inv,/FOR UPDATE/);
assert.match(inv,/Недостаточный остаток/);
assert.match(rec,/await this\.inventory\.syncRecordSalesInTx\(tx, tenantId, id, products/);
assert.match(rec,/async releaseRecordSalesInTx/);
assert.match(core,/await this\.records\.releaseRecordSalesInTx/);
assert.match(mod,/InventoryModule/);
console.log('PASS: atomic record-sale inventory synchronization wired');

 // Run the actual note-saving method with a minimal transactional fixture.
 const startNote=rec.indexOf('  async saveConsumables(');
 const endNote=rec.indexOf('  async upsertFromOwner(',startNote);
 assert.ok(startNote>=0&&endNote>startNote);
 const noteMethod=rec.slice(startNote,endNote).replace(/: string|: unknown/g,'');
 const NoteOwner=new Function('objectValue','text','json','BadRequestException',
   'return class {constructor(prisma,finance,inventory){this.prisma=prisma;this.finance=finance;this.inventory=inventory;} projectLifecycle(){return {status:"active"};} '+noteMethod+'}')(
   x=>x||{},x=>String(x??''),x=>JSON.parse(JSON.stringify(x)),Error);
 let saved={id:'visit',note:'Общее примечание',consumableTemplates:[],consumablesPosted:false};
 const tx={
   $queryRaw:async()=>[],
   record:{findUnique:async()=>({id:'row',data:saved}),update:async({data})=>{saved=data.data;}},
   recordEvent:{findMany:async()=>[]},financeSettlement:{findUnique:async()=>null}
 };
 const noteOwner=new NoteOwner({$transaction:async fn=>fn(tx)},
   {recordSettlementPaymentState:async()=>({state:'unpaid'})},
   {syncRecordConsumptionInTx:async(_tx,_tenant,_record,templates)=>templates});
 const body={templates:[]};
 const note='Корни: 40 г\nДлина: 20 г';
 assert.equal((await noteOwner.saveConsumables('tenant','visit',{...body,note})).note,note);
 assert.equal(saved.consumablesNote,note);
 assert.equal(saved.note,'Общее примечание');
 assert.equal((await noteOwner.saveConsumables('tenant','visit',body)).note,note,'Older client preserves note');
 await assert.rejects(noteOwner.saveConsumables('tenant','visit',{...body,note:{bad:true}}),/текстом/);
 assert.equal(saved.consumablesNote,note);
 assert.equal((await noteOwner.saveConsumables('tenant','visit',{...body,note:''})).note,'');
 assert.equal(saved.consumablesNote,'');
 assert.match(rec,/typeof saved\.consumablesNote === 'string'/);
 console.log('PASS: independent expense note, multiline save, legacy preservation, clear, record edit preservation');
