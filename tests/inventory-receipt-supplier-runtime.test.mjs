import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
require('../server/node_modules/reflect-metadata');
const { InventoryService } = require('../server/dist/inventory/inventory.service.js');

const tenantId = 'tenant';
const movement = (id, kind = 'RECEIPT') => ({ id, movementId: id, kind });
const movements = ['old', 'mixed', 'partial', 'unknown', 'foreign', 'mismatch', 'no-lines'].map(id => movement(id));
movements.push(movement('writeoff', 'WRITE_OFF'));
const line = (id, movementId, item = 'item-a', direction = 'IN') =>
  ({ id, inventoryMovementId: movementId, inventoryItemId: item, direction, quantity: 1 });
const lines = [
  line('a', 'old'), line('b', 'old'), line('c', 'mixed'), line('d', 'mixed', 'item-b'),
  line('e', 'partial'), line('f', 'partial'), line('g', 'unknown'), line('h', 'foreign'),
  line('i', 'mismatch'), line('j', 'writeoff', 'item-a', 'OUT'),
];
const allocation = (id, supplier, item = 'item-a', tenant = tenantId) => ({
  tenantId: tenant, inventoryMovementLineId: id,
  lot: { tenantId: tenant, inventoryItemId: item, supplier, quantityRemaining: 0 },
});
const allocations = [
  allocation('a', 'Исторический'), allocation('b', 'Исторический'),
  allocation('c', 'Б'), allocation('d', 'А', 'item-b'), allocation('e', 'А'),
  allocation('g', ''), allocation('h', 'Чужой', 'item-a', 'other'),
  allocation('i', 'Неверная партия', 'item-b'), allocation('j', 'Не приход'),
];
const empty = { findMany: async () => [] };
let queries = 0;
const db = {
  inventoryCostRefresh: empty, $transaction: async (operations)=>Promise.all(operations),
  inventoryItem: empty, inventoryLot: empty, inventorySupplierOffer: empty,
  inventoryPurchaseOrder: empty, inventoryStorageLocation: empty,
  inventoryResourceProgress: empty, inventoryResourceEvent: empty,
  inventoryClassificationGroup: empty, inventoryLocationTarget: empty,
  inventorySupplierClaim: empty, inventorySupplierClaimSettlement: empty,
  inventoryMovement: { findMany: async ({ where, take }) => {
    assert.equal(where.tenantId, tenantId); assert.equal(take, 600); return movements;
  }},
  inventoryMovementLine: {
    groupBy: async () => [],
    findMany: async ({ where }) => {
      assert.equal(where.tenantId, tenantId);
      return lines.filter(row => where.inventoryMovementId.in.includes(row.inventoryMovementId));
    },
  },
  inventoryMovementAllocation: { findMany: async ({ where, select }) => {
    queries++;
    assert.equal(where.tenantId, tenantId);
    assert.equal(where.lot.tenantId, tenantId);
    assert.equal('quantityRemaining' in where.lot, false);
    assert.deepEqual(where.inventoryMovementLineId.in, ['a','b','c','d','e','f','g','h','i']);
    assert.equal(select.lot.select.supplier, true);
    return allocations.filter(row => row.tenantId === where.tenantId &&
      row.lot.tenantId === where.lot.tenantId &&
      where.inventoryMovementLineId.in.includes(row.inventoryMovementLineId));
  }},
};
const service = new InventoryService(db, {});
const snapshot = await service.snapshot(tenantId);
assert.deepEqual(Object.fromEntries(snapshot.movements.map(m => [m.movementId, m.supplier])), {
  old: 'Исторический', mixed: 'А, Б', partial: '', unknown: '', foreign: '',
  mismatch: '', 'no-lines': '', writeoff: '',
});
assert.equal(queries, 1);
assert.deepEqual(snapshot.lots, []); // consumed historical lots still identify the receipt
movements.splice(0, movements.length, movement('writeoff', 'WRITE_OFF'));
const noReceipts = await service.snapshot(tenantId);
assert.equal(noReceipts.movements[0].supplier, '');
assert.equal(queries, 1); // no extra query without receipt lines
console.log('PASS receipt supplier: exact inbound allocation, exhausted lot, duplicate names, mixed suppliers, incomplete and foreign data, non-receipt, batched read');

// A real-stock read has multiple independent sections. Simulate a constrained
// connection pool, a historical malformed optional order entry, and an
// unavailable full warehouse. The product catalogue is independent of them.
let active=0,maximum=0,blocked=false;
const item={id:'internal-dye',itemId:'dye',name:'8RB',manufacturer:'CHI',unit:'г',consumeUnit:'г',position:1,referencePrice:1200,packageQuantity:60,sku:'8RB',barcode:'123'};
const read=(rows,warehouse=false)=>async ({where}={})=>{
 assert.equal(where?.tenantId,tenantId);
 if(warehouse&&blocked)throw new Error('Warehouse document read failed');
 active++;maximum=Math.max(active,maximum);
 try{await new Promise(r=>setTimeout(r,5));if(active>3)throw new Error('Pool exhausted');return rows;}finally{active--;}
};
const q=(rows=[],warehouse=false)=>({findMany:read(rows,warehouse)});
const bounded={
 $transaction:async ops=>Promise.all(ops),
 inventoryItem:q([item]),inventoryCostRefresh:q(),inventorySupplierOffer:q(),inventoryClassificationGroup:q(),
 inventoryLot:q([],true),inventoryMovement:q([],true),
 inventoryMovementLine:{groupBy:read([],true),findMany:read([],true)},
 inventoryPurchaseOrder:q([{orderId:'old',status:'formed',parentOrderId:'parent',supplier:'A',lines:[],deferredDetails:[null,{kind:'unavailable'}]},{orderId:'parent',status:'formed',supplier:'A',lines:[]}],true),
 inventoryStorageLocation:q([],true),inventoryResourceProgress:q([],true),inventoryResourceEvent:q([],true),
 inventoryLocationTarget:q([],true),inventorySupplierClaim:q([],true),inventorySupplierClaimSettlement:q([],true)
};
const catalogService=new InventoryService(bounded,{});
const boundedSnapshot=await catalogService.snapshot(tenantId);
assert.equal(boundedSnapshot.items[0].itemId,'dye');
assert.equal(boundedSnapshot.orders.length,2);
assert.ok(maximum<=3);
blocked=true;
await assert.rejects(catalogService.snapshot(tenantId),/Warehouse document read failed/);
const catalogue=await catalogService.consumptionCatalog(tenantId);
assert.equal(catalogue.items[0].name,'8RB');
assert.equal(catalogue.items[0].consumeUnit,'г');
const prices=await catalogService.consumptionCatalog(tenantId,true);
assert.equal(prices.items[0].referencePrice,1200);
assert.equal('balance' in prices.items[0],false);
assert.equal('orders' in prices,false);
console.log('PASS bounded warehouse reads; independent catalogue and pricing survive failing movement and order reads');
