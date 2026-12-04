import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
require('../server/node_modules/reflect-metadata');
const { InventoryService } = require('../server/dist/inventory/inventory.service.js');
const items=[{id:'db-a',itemId:'a',tenantId:'tenant',name:'Краска',unit:'г',archivedAt:null}];
const moves=[];
const lines=[{tenantId:'tenant',inventoryItemId:'db-a',storageLocationId:'A',direction:'IN',quantity:85}];
const db={
  $queryRaw:async()=>[],
  $transaction:async fn=>fn(db),
  inventoryStorageLocation:{findMany:async({where})=>where.locationId.in.filter(id=>['A','B'].includes(id)).map(locationId=>({locationId}))},
  inventoryItem:{findMany:async({where})=>items.filter(x=>x.tenantId===where.tenantId&&where.itemId.in.includes(x.itemId))},
  inventoryMovement:{findFirst:async({where})=>moves.find(x=>x.tenantId===where.tenantId&&x.movementId===where.movementId),create:async({data})=>{const row={id:'m'+moves.length,...data};moves.push(row);return row;}},
  inventoryMovementLine:{findMany:async({where})=>lines.filter(x=>x.tenantId===where.tenantId&&x.inventoryItemId===where.inventoryItemId&&x.storageLocationId===where.storageLocationId),create:async({data})=>{lines.push(data);return data;}},
};
const svc=new InventoryService(db,{});
const stock=site=>Math.round(lines.filter(x=>x.storageLocationId===site).reduce((s,x)=>s+(x.direction==='OUT'?-1:1)*Number(x.quantity),0)*1000)/1000;
svc.snapshot=async()=>({items,balances:{A:stock('A'),B:stock('B')}});
const transfer=(id,quantity,from='A',to='B')=>svc.transferStock('tenant',{transferId:id,fromLocationId:from,toLocationId:to,lines:[{itemId:'a',quantity,unit:'г'}]});
await assert.rejects(()=>svc.transferStock('tenant',{fromLocationId:'A',toLocationId:'B',lines:[]}));
for(const quantity of [0,-1,0.0001,86])await assert.rejects(()=>transfer('invalid',quantity));
await assert.rejects(()=>transfer('same',2,'A','A'));
assert.equal(moves.length,0);
assert.deepEqual((await transfer('part',2)).balances,{A:83,B:2});
assert.deepEqual((await transfer('part',2)).balances,{A:83,B:2});
assert.deepEqual((await transfer('fraction',0.001)).balances,{A:82.999,B:2.001});
assert.deepEqual((await transfer('rest',82.999)).balances,{A:0,B:85});
assert.equal(moves.length,3);
assert.equal(lines.length,7);
assert.equal(items.length,1);
assert.equal(items[0].archivedAt,null);
assert.equal(typeof svc.unassignStorageItems,'undefined');
console.log('PASS physical transfers: strictly positive quantity, precision, insufficient stock, source and destination, idempotency, conserved total and independent catalog');
