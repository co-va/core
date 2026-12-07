import {installProfessionalPlannerFixture} from './warehouse-planner-fixture.mjs';
await installProfessionalPlannerFixture();
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
require('../server/node_modules/reflect-metadata');
const { InventoryService } = require('../server/dist/inventory/inventory.service.js');
const items=[{id:'db-a',itemId:'a',tenantId:'tenant',name:'Краска',unit:'г',archivedAt:null}];
const moves=[];
const lines=[{tenantId:'tenant',inventoryItemId:'db-a',storageLocationId:'A',direction:'IN',quantity:85}];
const db={
  $queryRaw:async (sql,...args)=>String(sql).includes('InventoryStorageLocation')
    ? args[1].values.filter(id=>['A','B'].includes(id)).map(locationId=>({locationId})) : [],
  $transaction:async fn=>fn(db),
  inventoryStorageLocation:{findMany:async({where})=>where.locationId.in.filter(id=>['A','B'].includes(id)).map(locationId=>({locationId}))},
  inventoryItem:{findMany:async({where})=>items.filter(x=>x.tenantId===where.tenantId&&where.itemId.in.includes(x.itemId))},
  inventoryMovement:{findFirst:async({where})=>moves.find(x=>x.tenantId===where.tenantId&&x.movementId===where.movementId),create:async({data})=>{const row={id:'m'+moves.length,...data};moves.push(row);return row;}},
  inventoryMovementLine:{groupBy:async({where})=>{
    const groups=new Map();
    for(const row of lines.filter(x=>x.tenantId===where.tenantId&&x.storageLocationId===where.storageLocationId&&where.inventoryItemId.in.includes(x.inventoryItemId))){
      const key=row.inventoryItemId+':'+row.direction;
      const value=groups.get(key)||{inventoryItemId:row.inventoryItemId,direction:row.direction,_sum:{quantity:0,containerDelta:0}};
      value._sum.quantity+=Number(row.quantity);
      value._sum.containerDelta+=Number(row.containerDelta||0);
      groups.set(key,value);
    }
    return [...groups.values()];
  },findMany:async({where})=>lines.filter(x=>x.tenantId===where.tenantId&&x.inventoryItemId===where.inventoryItemId&&x.storageLocationId===where.storageLocationId),create:async({data})=>{lines.push(data);return data;}},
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
// New weighted-transfer regression: nominal count or observed count + gross.
Object.assign(items[0],{consumeUnit:'г',receiptUnit:'шт.',grossWeight:100,tareWeight:15,packageQuantity:85,nominalQuantity:85,nominalUnit:'г'});
// Restore initial fixture with positive measured stock and physical tubes.
lines.length=0; moves.length=0;
lines.push({tenantId:'tenant',inventoryItemId:'db-a',storageLocationId:'A',direction:'IN',quantity:331,containerDelta:5});
const measured=(id,quantity,count,grossWeight)=>svc.transferStock('tenant',{transferId:id,fromLocationId:'A',toLocationId:'B',lines:[{itemId:'a',expectedStockQuantity:quantity,unit:'г',measurement:{count,...(grossWeight===undefined?{}:{grossWeight})}}]});
assert.deepEqual((await measured('sealed',85,1)).balances,{A:246,B:85});
assert.deepEqual((await measured('open',24,1,39)).balances,{A:222,B:109});
assert.deepEqual((await measured('mixed',137,2,167)).balances,{A:85,B:246});
assert.equal(lines.filter(x=>x.storageLocationId==='B').reduce((n,x)=>n+Number(x.containerDelta||0),0),4);
for(const [quantity,count,gross] of [[85,0,100],[24,1,38],[1,1,15],[100,1,115],[24,1.5,39],[24,2,54]])await assert.rejects(()=>measured('invalid-'+quantity+'-'+count,quantity,count,gross));
assert.equal(stock('A')+stock('B'),331);
assert.equal(moves.length,3);
await assert.rejects(()=>svc.transferStock('tenant',{fromLocationId:'A',toLocationId:'B',lines:[{itemId:'a',unit:'г',measurement:{count:1}}]}));
assert.equal(moves.length,3);
console.log('PASS physical transfers: positive quantity, source and destination, nominal units, weighed partials, tare, actual container counts, rejection and conserved total');

// Both mass shortage and physical-container shortage must direct to recount before any movement.
const beforeShortage=lines.length;
await assert.rejects(()=>measured('tare-shortage',24,2,54), /Сначала проведите инвентаризацию/); // Only one recorded container remains at A.
await assert.rejects(()=>measured('above-mass',425,5), /Сначала проведите инвентаризацию/);
await assert.rejects(()=>svc.transferStock('tenant',{transferId:'empty-origin',fromLocationId:'A',toLocationId:'B',lines:[{itemId:'a',quantity:180,unit:'г'}]}), /Сначала проведите инвентаризацию/);
assert.equal(lines.length,beforeShortage);assert.equal(moves.length,3);assert.equal(stock('A')+stock('B'),331);
console.log('PASS insufficient source stock or tare directs to inventory without writing movements');
