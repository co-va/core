import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
require('../server/node_modules/reflect-metadata');
const { InventoryService } = require('../server/dist/inventory/inventory.service.js');
const items = [
  {id:'db-a',itemId:'a',tenantId:'tenant',storageLocationIds:['A','B'],location:'A',archivedAt:null},
  {id:'db-b',itemId:'b',tenantId:'tenant',storageLocationIds:['A'],location:'',archivedAt:null},
  {id:'db-c',itemId:'c',tenantId:'tenant',storageLocationIds:['A','B'],location:'B',archivedAt:null},
  {id:'db-d',itemId:'d',tenantId:'tenant',storageLocationIds:null,location:'A',archivedAt:null},
  {id:'db-e',itemId:'e',tenantId:'tenant',storageLocationIds:['A'],location:'',archivedAt:null},
  {id:'db-x',itemId:'x',tenantId:'other',storageLocationIds:['A'],location:'A',archivedAt:null},
];
const movements = [
  {tenantId:'tenant',inventoryItemId:'db-a',storageLocationId:'B',direction:'IN',quantity:50,containerDelta:1},
  {tenantId:'tenant',inventoryItemId:'db-b',storageLocationId:'A',direction:'IN',quantity:5,containerDelta:0},
  {tenantId:'tenant',inventoryItemId:'db-c',storageLocationId:'A',direction:'IN',quantity:0,containerDelta:1},
];
const db={
  $queryRaw:async()=>[],
  $transaction:async fn=>fn(db),
  inventoryStorageLocation:{
    findMany:async({where})=>where.tenantId==='tenant'&&where.locationId.in.includes('A')?[{locationId:'A'}]:[],
    findFirst:async({where})=>where.tenantId==='tenant'&&where.locationId==='A'?{locationId:'A',name:'A'}:null,
  },
  inventoryItem:{
    findMany:async({where})=>items.filter(x=>x.tenantId===where.tenantId&&where.itemId.in.includes(x.itemId)&&!x.archivedAt),
    update:async({where,data})=>Object.assign(items.find(x=>x.id===where.id),data),
  },
  inventoryMovementLine:{findMany:async({where})=>movements.filter(x=>x.tenantId===where.tenantId&&x.inventoryItemId===where.inventoryItemId&&x.storageLocationId===where.storageLocationId)},
  inventoryResourceProgress:{findFirst:async({where})=>where.inventoryItemId==='db-e'?{progress:1}:null},
};
const svc=new InventoryService(db,{});
svc.snapshot=async()=>({items:items.filter(x=>x.tenantId==='tenant')});
const before=JSON.stringify(movements);
const out=await svc.unassignStorageItems('tenant','A',{itemIds:['a','b','c','d','e','x']});
assert.deepEqual(out.storageUnassignment,{removedItemIds:['a','d'],retainedItemIds:['b','c','e','x']});
assert.deepEqual(items[0].storageLocationIds,['B']);
assert.equal(items[0].location,'');
assert.equal(items[3].location,'');
assert.deepEqual(items[1].storageLocationIds,['A']);
assert.deepEqual(items[2].storageLocationIds,['A','B']);
assert.deepEqual(items[4].storageLocationIds,['A']);
assert.deepEqual(items[5].storageLocationIds,['A']);
assert.equal(JSON.stringify(movements),before);
assert.equal(items.every(x=>!x.archivedAt),true);
assert.deepEqual((await svc.unassignStorageItems('tenant','A',{itemIds:['a']})).storageUnassignment.removedItemIds,['a']);
await assert.rejects(()=>svc.unassignStorageItems('tenant','A',{itemIds:['a','a']}));
await assert.rejects(()=>svc.unassignStorageItems('tenant','unknown',{itemIds:['a']}));
console.log('PASS warehouse unassignment: partial success, source-only balance, physical containers, resource, legacy labels, tenant isolation, repeat and unchanged movements');
