import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import {importProfessional,installProfessionalPlannerFixture,planWithProfessionalFixture} from './warehouse-planner-fixture.mjs';
await installProfessionalPlannerFixture();

const source = readFileSync('server/src/inventory/inventory.service.ts', 'utf8');

const uniquenessSource = source.slice(
  source.indexOf('  private async assertInventoryNameAvailable('),
  source.indexOf('  private async manualInventoryCode('),
);
assert.ok(uniquenessSource.includes('archivedAt: null'), 'Name uniqueness covers the active stock');
assert.ok(uniquenessSource.includes('tenantId, archivedAt: null'), 'Uniqueness is scoped to specialist account');
assert.ok(uniquenessSource.includes("toLocaleLowerCase('ru-RU')"), 'Case-insensitive short name');
assert.match(source, /await this\.assertInventoryNameAvailable\(tx, tenantId, name\)/,
  'Creating a product checks its short name');
assert.match(source, /await this\.assertInventoryNameAvailable\(owner,\s*tenantId,\s*data\.name,\s*current\.id\)/,
  'Renaming a product checks across all manufacturers');
const uniquenessRuntime = uniquenessSource
  .replace("private async assertInventoryNameAvailable(tx: Tx, tenantId: string, name: string, exceptId = '')",
    "async function assertInventoryNameAvailable(tx, tenantId, name, exceptId = '')")
  .replace('const normalized = (value: string) =>', 'const normalized = (value) =>')
  .replace('(item: {id: string; name: string}) =>', '(item) =>');
const assertInventoryNameAvailable = new Function('BadRequestException',
  uniquenessRuntime + '\nreturn assertInventoryNameAvailable;')(Error);
const activeNames = [
  { id: '1', name: 'Шампунь', manufacturer: 'CHI' },
  { id: '2', name: 'Кондиционер', manufacturer: 'Wella' },
];
const namesDB = {
  inventoryItem: { findMany: async ({ where }) => {
    assert.equal(where.tenantId, 'tenant');
    assert.equal(where.archivedAt, null);
    return activeNames;
  } },
};
await assert.rejects(() => assertInventoryNameAvailable(namesDB, 'tenant', 'ШАМПУНЬ'),
  /Такое короткое название/, 'Same short name under another manufacturer is forbidden');
await assert.rejects(() => assertInventoryNameAvailable(namesDB, 'tenant', '  шампунь '),
  /Такое короткое название/, 'Spacing and case cannot bypass uniqueness');
await assert.doesNotReject(() => assertInventoryNameAvailable(namesDB, 'tenant', 'Шампунь ромашка'));
await assert.doesNotReject(() => assertInventoryNameAvailable(namesDB, 'tenant', 'Шампунь', '1'),
  'Keeping the same name on the same card is allowed');
const controller=readFileSync('server/src/inventory/inventory.controller.ts','utf8');
for(const route of ["@Post('items/reorder')","@Post('items/positions/clear')","@Post('items/positions/repair')","@Post('items/archive-selection')"])
  assert.ok(controller.includes(route));
assert.match(source,/Обновите склад перед изменением номера/);
assert.match(source,/Порядок изменился в другом окне/);
assert.match(source,/pg_advisory_xact_lock/);
assert.match(source,/position: assignedPosition/);
assert.match(source,/if \(changedManufacturer \|\| source\.archived === true\)/);

const {applyInventorySnapshot}=await importProfessional('core/inventory/data.js');
globalThis.window={dispatchEvent:()=>true};
const sample=(amount,manufacturer,start=0)=>Array.from({length:amount},(_,i)=>({
  id:manufacturer+i,itemId:manufacturer+'-'+i,tenantId:'tenant',manufacturer,
  name:'Оттенок '+(i+1),position:start?start+i:0,balance:i+110,archivedAt:null,
}));
const all=[...sample(200,'CHI'),...sample(56,'Wella')];
all[201].position=1;all[15].position=3;all[110].position=25;
const sorted=applyInventorySnapshot({items:all}).items;
assert.deepEqual(sorted.slice(0,2).map(row=>row.itemId),['CHI-15','CHI-110']);
assert.equal(sorted.find(item=>item.manufacturer==='Wella').itemId,'Wella-1');
assert.equal(all.filter(item=>item.position>0).length,3);

const {planStockRanks}=await importProfessional('backend/inventory/stock-ranks-plan.mjs');
const numbered=sample(10,'CHI',1), related=sample(1,'Wella',4);
const insertion=planStockRanks({operation:'place',items:numbered,requested:4});
assert.equal(insertion.position,4);
assert.deepEqual(insertion.ranks.map(row=>row.position),[1,2,3,5,6,7,8,9,10,11]);
assert.equal(related[0].position,4);
assert.equal(planStockRanks({operation:'place',items:numbered,requested:0}).position,11);
assert.throws(()=>planStockRanks({operation:'place',items:numbered,requested:-1}),/целым/);
const five=numbered.slice(0,5),moved=planStockRanks({operation:'place',items:five,requested:4,existingId:five[1].id});
assert.equal(moved.position,4);
assert.deepEqual(moved.ranks.map(row=>row.position),[1,2,3,5]);

const methods=[
  source.slice(source.indexOf('  private async lockInventoryOrder('),source.indexOf('  private stockCardProposal(')),
  source.slice(source.indexOf('  private async unlinkArchivedConsumptionMembers('),source.indexOf('  async updateItem(')),
  source.slice(source.indexOf('  async repairItemPositions('),source.lastIndexOf('\n}')),
];
assert.ok(methods.every(text=>text.length>100));
const Prisma={sql:(strings,...values)=>({values}),join:(values)=>({joined:values})};
const stripped=stripTypeScriptTypes('class RankStorage {'+methods.join('\n')+'}');
const Engine=new Function('Prisma','objectValue','text','BadRequestException','planProfessionalPurchaseOrder',stripped+';return RankStorage;')(
  Prisma,value=>value&&typeof value==='object'?value:{},value=>String(value??'').trim(),Error,planWithProfessionalFixture);
function fixture(rows, offers=[], groups=[]){
  let writes=0,locks=0;
  const matches=(row,where)=>Object.entries(where).every(([key,value])=>value&&typeof value==='object'&&'in' in value
    ? value.in.includes(row[key]) : row[key]===value);
  const tx={
    $queryRaw:async()=>{locks++;return [];},
    inventoryItem:{
      findMany:async({where,select})=>rows.filter(row=>matches(row,where))
        .map(row=>select?Object.fromEntries(Object.keys(select).map(key=>[key,row[key]])):{...row}),
      updateMany:async({where,data})=>{const selected=rows.filter(row=>matches(row,where));
        selected.forEach(row=>Object.assign(row,data));return {count:selected.length};},
    },
    inventorySupplierOffer:{updateMany:async({where,data})=>{
      const selected=offers.filter(row=>matches(row,where));selected.forEach(row=>Object.assign(row,data));return {count:selected.length};
    }},
    $executeRaw:async (query,...parameters)=>{
      if(Array.isArray(query)&&query.join('').includes('UPDATE "InventoryConsumptionGroup"')){
        const [ids,tenantId]=parameters;
        for(const group of groups)if(group.tenantId===tenantId&&!group.archivedAt)
          group.itemIds=group.itemIds.filter(id=>!ids.values[0].joined.includes(id));
        return;
      }
      assert.equal(query.values[1],'tenant');
      for(const entry of query.values[0].joined){
        const [id,position]=entry.values;
        const row=rows.find(item=>item.id===id);
        assert.ok(row);
        row.position=position;
      }
      writes++;
    },
  };
  const engine=new Engine();
  engine.prisma={$transaction:async(fn,options)=>{assert.ok(options.timeout>=20000);return fn(tx);}};
  engine.snapshot=async()=>rows;
  engine.assertItemsCanBeArchived=async()=>{};
  return {engine,get writes(){return writes;},get locks(){return locks;}};
}
const reorderBody=(rows,manufacturer)=>{
  const desired=rows.filter(row=>row.manufacturer===manufacturer).slice().reverse();
  return {manufacturer,itemIds:desired.map(row=>row.itemId),previousPositions:desired.map(row=>row.position)};
};
const physical=fixture(all);
const chi=reorderBody(all,'CHI');
await physical.engine.reorderItems('tenant',chi);
assert.equal(physical.writes,1);
assert.deepEqual(chi.itemIds.map(id=>all.find(row=>row.itemId===id).position),Array.from({length:200},(_,i)=>i+1));
assert.equal(all[30].balance,140);
assert.equal(all[201].position,1);
await assert.rejects(physical.engine.reorderItems('tenant',chi),/Порядок изменён/);
assert.equal(physical.writes,1);
await assert.rejects(physical.engine.reorderItems('tenant',{...chi,itemIds:chi.itemIds.slice(1),previousPositions:chi.previousPositions.slice(1)}),/Список материалов изменился/);
const companies=[...sample(3,'CHI',1),...sample(3,'Wella',1)];
const both=fixture(companies),first=reorderBody(companies,'CHI'),second=reorderBody(companies,'Wella');
await assert.rejects(both.engine.reorderItems('tenant',{reorders:[first,{...second,previousPositions:[0,0,0]}]}),/Порядок изменён/);
assert.deepEqual(companies.map(row=>row.position),[1,2,3,1,2,3]);
assert.equal(both.writes,0,'Stale second manufacturer cannot partially write the first');
await both.engine.reorderItems('tenant',{reorders:[first,second]});
assert.deepEqual(companies.map(row=>row.position),[3,2,1,3,2,1]);
assert.equal(both.writes,1,'All changed companies are persisted in one atomic write');
const clearRows=[...sample(10,'CHI',1),...sample(1,'Wella',23)];
const clear=fixture(clearRows);
const request={items:[{itemId:'CHI-2',expectedPosition:3},{itemId:'CHI-6',expectedPosition:7}]};
const cleared=await clear.engine.clearItemPositions('tenant',request);
assert.deepEqual(clearRows.slice(0,10).map(row=>row.position),[1,2,9,3,4,5,10,6,7,8]);
assert.equal(clearRows[10].position,23);
assert.equal(cleared.positions.length,10);
assert.equal(clear.writes,1);
assert.equal(clear.locks,1);
await assert.rejects(clear.engine.clearItemPositions('tenant',request),/Порядок изменился/);
assert.equal(clear.writes,1);
clearRows[1].position=0;clearRows[2].position=0;clearRows[10].position=1;
const repaired=await clear.engine.repairItemPositions('tenant');
assert.deepEqual(repaired.repairedManufacturers,['CHI']);
assert.deepEqual(clearRows.slice(0,10).map(row=>row.position).sort((a,b)=>a-b),[1,2,3,4,5,6,7,8,9,10]);
assert.equal(clearRows[10].position,1);
assert.equal((await clear.engine.repairItemPositions('tenant')).positions.length,0);
assert.ok(clearRows.slice(0,10).every((row,i)=>row.balance===110+i));

const archiveRows=[...sample(5,'CHI',1),...sample(1,'Wella',1)];
const offers=[
  {tenantId:'tenant',inventoryItemId:'CHI1',isActive:true,catalogItemId:'historical'},
  {tenantId:'tenant',inventoryItemId:'CHI1',isActive:true,catalogItemId:null},
  {tenantId:'tenant',inventoryItemId:'Wella0',isActive:true},
  {tenantId:'foreign',inventoryItemId:'CHI1',isActive:true},
];
const groups=[
  {tenantId:'tenant',itemIds:['CHI-1','CHI-2']},
  {tenantId:'foreign',itemIds:['CHI-1']},
];
const archive=fixture(archiveRows,offers,groups);
const archived=await archive.engine.archiveSelectedItems('tenant',{itemIds:['CHI-1']});
assert.deepEqual(archived.archivedItemIds,['CHI-1']);
assert.deepEqual(archived.positions.map(row=>row.position),[1,2,3,4]);
assert.deepEqual(archiveRows.map(row=>row.position),[1,2,2,3,4,1]);
assert.ok(archiveRows[1].archivedAt instanceof Date);
assert.equal(archiveRows[0].balance,110);
assert.deepEqual(offers.map(row=>row.isActive),[false,false,true,true]);
assert.equal(offers[0].catalogItemId,'historical');
assert.deepEqual(groups.map(group=>group.itemIds),[['CHI-2'],['CHI-1']]);
offers[0].isActive=true;
assert.deepEqual((await archive.engine.archiveSelectedItems('tenant',{itemIds:['CHI-1']})).positions,[]);
assert.equal(offers[0].isActive,false);
console.log('PASS: Professional ordering and Core atomic storage preserve manufacturer scope and balances');
