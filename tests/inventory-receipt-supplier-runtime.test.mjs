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
