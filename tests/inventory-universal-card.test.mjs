import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {importProfessional} from './warehouse-planner-fixture.mjs';

const schema = readFileSync('server/prisma/schema.prisma','utf8');
const service = readFileSync('server/src/inventory/inventory.service.ts','utf8');
const controller = readFileSync('server/src/inventory/inventory.controller.ts','utf8');
const migration = readFileSync('server/prisma/migrations/20261116150000_inventory_universal_card_storage_resource/migration.sql','utf8');
for(const field of ['catalogName','nominalQuantity','nominalUnit','receiptUnit','containerMode','thresholdUnit','conversionRules','resourceLimit','resourceUnit','resourceStockQuantity','resourceExhaustionAction','serviceStartAt','serviceEndAt']) {
  assert.match(schema, new RegExp('\\b'+field+'\\b'));
  assert.match(service, new RegExp('\\b'+field+'\\b'));
}
for (const model of ['InventoryStorageLocation','InventoryResourceProgress','InventoryResourceEvent']) {
  assert.ok(schema.includes('model '+model));
  assert.ok(migration.includes('CREATE TABLE "'+model+'"'));
}
assert.match(schema,/storageLocationId\s+String/);
assert.match(service,/kind:\s*'TRANSFER'/);
assert.match(service,/kind: 'WRITE_OFF'/);
const {planResourceUse}=await importProfessional('backend/inventory/physical-movement-plan.mjs');
assert.deepEqual(planResourceUse({quantity:6,limit:10,unit:'ч',action:'WRITE_OFF',stockQuantity:1,progress:8,available:1}),
  {amount:6,remaining:4,writeOffQuantity:1,lineNote:'Использование: 6 ч'});
assert.match(service,/storageBalanceInTx/);
assert.match(service,/movement: \{ kind: \{ not: 'TRANSFER' \} \}/);
for(const route of ["@Post('storage-locations')","@Put('storage-locations/:locationId')","@Post('transfers')","@Post('resource-uses')"]) assert.ok(controller.includes(route));
const {stockQuantityForUnit}=await importProfessional('core/inventory/stock-movement-quantity.js');
assert.equal(stockQuantityForUnit({unit:'г',nominalUnit:'мл',nominalQuantity:100,packageQuantity:85},100,'мл'),85);
assert.equal(stockQuantityForUnit({unit:'г',nominalUnit:'мл',nominalQuantity:100,packageQuantity:85},1,'шт.'),85);
assert.equal(stockQuantityForUnit({unit:'шт.',packageQuantity:100},1,'уп.'),100);
assert.equal(stockQuantityForUnit({unit:'г'},2,'кг'),2000);
assert.equal(stockQuantityForUnit({unit:'шт.',conversionRules:[{unit:'пара',stockPerUnit:2}]},1,'пара'),2);
assert.throws(()=>stockQuantityForUnit({unit:'г',nominalUnit:'мл',nominalQuantity:100},100,'мл'),/Нельзя пересчитать/);
// 1.05 whole packages must be compared to 0.2 packages, not 20 pieces.
const thresholdFactor = stockQuantityForUnit({unit:'шт.',packageQuantity:100},1,'уп.');
assert.equal(thresholdFactor,100);
assert.equal(20/thresholdFactor,0.2);
assert.ok(20/thresholdFactor < 1.05);
const {projectStockItem}=await importProfessional('core/inventory/data.js');
assert.equal(projectStockItem({unit:'шт.',receiptUnit:'уп.',packageQuantity:100,balance:20}).balanceInThresholdUnit,0.2);
assert.equal(projectStockItem({unit:'г',balance:85,grossWeight:95,tareWeight:10}).thresholdStockFactor,85);
assert.equal(projectStockItem({unit:'г',balance:85,packageQuantity:1}).balanceInThresholdUnit,null);
console.log('PASS: universal inventory item, measured conversions, locations, resource ledger, transfer API');
