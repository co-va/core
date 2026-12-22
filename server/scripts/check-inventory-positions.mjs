import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';

const require = createRequire(import.meta.url);
const { PrismaClient } = require('@prisma/client');
const { InventoryService } = require('../dist/inventory/inventory.service.js');
const { InventoryCriteriaService } = require('../dist/inventory/inventory-criteria.service.js');

const prisma = new PrismaClient();
const tenantId = 'stock-rank-smoke-' + randomUUID();
const service = new InventoryService(prisma, null, new InventoryCriteriaService(prisma));
const item = async (manufacturer, id, position) => service.createItem(tenantId, {
  itemId: id, manufacturer, name: id, ...(position === undefined ? {} : {position}),
});
const rows = manufacturer => prisma.inventoryItem.findMany({
  where: {tenantId,manufacturer,archivedAt:null},
  select: {itemId:true,position:true},
  orderBy:[{position:'asc'},{itemId:'asc'}],
});
const assertRanks = async (manufacturer, expectedIds) => {
  const list = await rows(manufacturer);
  assert.deepEqual(list.map(row=>row.itemId),expectedIds,
    manufacturer + ': stable requested item order');
  assert.deepEqual(list.map(row=>row.position),expectedIds.map((_,i)=>i+1),
    manufacturer + ': no duplicate, missing or zero rank');
};
const oldPositions = async (manufacturer, itemIds) => {
  const current = await rows(manufacturer);
  const ranks = new Map(current.map(row=>[row.itemId,row.position]));
  return itemIds.map(id=>ranks.get(id));
};
try {
  await prisma.tenant.create({data:{id:tenantId,name:'Isolated Stock Rank smoke'}});
  await item('CHI','A');      // 1
  await item('CHI','B');      // 2
  await item('CHI','C');      // 3
  await item('CHI','D');      // 4
  await assertRanks('CHI',['A','B','C','D']);

  // Explicit insertion shifts positions 2,3,4 and never overwrites them.
  await item('CHI','E',2);
  await assertRanks('CHI',['A','E','B','C','D']);

  // Single-card move from #1 to #4 compacts the vacated slot.
  await service.updateItem(tenantId,'A',{position:4,expectedPosition:1});
  await assertRanks('CHI',['E','B','C','A','D']);

  // Clearing a number is a move to the end, not a stored empty number.
  await service.updateItem(tenantId,'B',{position:0,expectedPosition:2});
  await assertRanks('CHI',['E','C','A','D','B']);

  // Several selected items move to the tail atomically, preserving order.
  await service.clearItemPositions(tenantId,{items:[
    {itemId:'E',expectedPosition:1},{itemId:'A',expectedPosition:3},
  ]});
  await assertRanks('CHI',['C','D','B','E','A']);

  await item('Wella','W1');
  await item('Wella','W2');
  await assertRanks('Wella',['W1','W2']);

  // One mass request to Core swaps two manufacturers in one transaction.
  const plans=[
    {manufacturer:'CHI',itemIds:['B','D','C','E','A']},
    {manufacturer:'Wella',itemIds:['W2','W1']},
  ];
  const before=await Promise.all(plans.map(async plan=>({
    ...plan,previousPositions:await oldPositions(plan.manufacturer,plan.itemIds),
  })));
  await service.reorderItems(tenantId,{reorders:before});
  await assertRanks('CHI',['B','D','C','E','A']);
  await assertRanks('Wella',['W2','W1']);

  // A stale second manufacturer must reject the WHOLE request.
  const stale=[
    {manufacturer:'CHI',itemIds:['A','D','C','E','B'],
      previousPositions:await oldPositions('CHI',['A','D','C','E','B'])},
    {manufacturer:'Wella',itemIds:['W1','W2'],previousPositions:[99,1]},
  ];
  await assert.rejects(()=>service.reorderItems(tenantId,{reorders:stale}),
    /Порядок изменён/);
  await assertRanks('CHI',['B','D','C','E','A']);
  await assertRanks('Wella',['W2','W1']);

  // Archiving rank #2 must shift all following items in the same transaction.
  const archived=await service.archiveSelectedItems(tenantId,{itemIds:['D']});
  assert.deepEqual(archived.archivedItemIds,['D']);
  await assertRanks('CHI',['B','C','E','A']);
  await assertRanks('Wella',['W2','W1']);
  assert.deepEqual(archived.positions.map(row=>row.position),[1,2,3,4]);

  // Simulate a legacy positive gap and repair it with the real Core
  // operation. Existing relative ordering is preserved automatically.
  await prisma.inventoryItem.update({
    where:{tenantId_itemId:{tenantId,itemId:'A'}},data:{position:9},
  });
  const repaired=await service.repairItemPositions(tenantId);
  assert.deepEqual(repaired.repairedManufacturers,['CHI']);
  await assertRanks('CHI',['B','C','E','A']);
  await assertRanks('Wella',['W2','W1']);

  // The database itself rejects a new invalid active rank.
  await assert.rejects(()=>prisma.inventoryItem.update({
    where:{tenantId_itemId:{tenantId,itemId:'B'}},data:{position:0},
  }));
  await assertRanks('CHI',['B','C','E','A']);

  // With no holes left, repair must be an idempotent no-op.
  const healthy=await service.repairItemPositions(tenantId);
  assert.deepEqual(healthy.repairedManufacturers,[]);
  assert.deepEqual(healthy.positions,[]);
  // A stocktake is the observed physical amount, not any arbitrary delta.
  await service.createItem(tenantId,{itemId:'COUNT',manufacturer:'COUNT',name:'COUNT',unit:'г'});
  const internal=(await prisma.inventoryItem.findUnique({where:{tenantId_itemId:{tenantId,itemId:'COUNT'}}})).id;
  const count=async(line)=>prisma.$transaction(tx=>service.createMovementInTx(tx,tenantId,{
    kind:'ADJUSTMENT',sourceType:'inventory-count',lines:[{itemId:'COUNT',...line}],occurredAt:new Date().toISOString(),
  }));
  const balance=async()=>{const lines=await prisma.inventoryMovementLine.findMany({where:{tenantId,inventoryItemId:internal}});
    return lines.reduce((sum,row)=>sum+(row.direction==='OUT'?-1:1)*Number(row.quantity),0);
  };
  await assert.rejects(()=>count({direction:'IN',expectedQuantity:0,actualQuantity:10,quantity:1}),/инвентаризац/i);
  await assert.rejects(()=>count({direction:'IN',expectedQuantity:0,actualQuantity:-1,quantity:1}),/инвентаризац/i);
  await assert.rejects(()=>count({direction:'OUT',expectedQuantity:0,actualQuantity:10,quantity:10}),/инвентаризац/i);
  assert.equal(await balance(),0);
  await count({direction:'IN',expectedQuantity:0,actualQuantity:10,quantity:10});
  assert.equal(await balance(),10);
  await count({direction:'OUT',expectedQuantity:10,actualQuantity:4,quantity:6});
  assert.equal(await balance(),4);
  await assert.rejects(()=>count({direction:'IN',expectedQuantity:0,actualQuantity:1,quantity:1}),/Учётные граммы изменились/);
  assert.equal(await balance(),4);
  const physicalCount=await prisma.inventoryMovement.findFirst({where:{tenantId,sourceType:'inventory-count'}});
  await assert.rejects(()=>service.correctMovement(tenantId,physicalCount.movementId,{lines:[{itemId:'COUNT',quantity:1,direction:'IN'}]}),/новой инвентаризацией/);
  assert.equal(await balance(),4);
  console.log('PASS: actual inventory stocktake persists observed balance and rejects malformed/stale counts');
  // Every correction changes the same original document to the new requested total.
  // Previously 10 → 12 → 13 wrote +2 and then +3, silently leaving 15.
  await service.createItem(tenantId,{itemId:'CORRECT',manufacturer:'CORRECT',name:'CORRECT',unit:'г'});
  const correctionItem=(await prisma.inventoryItem.findUnique({where:{tenantId_itemId:{tenantId,itemId:'CORRECT'}}})).id;
  const receiptId='original-receipt';
  await prisma.$transaction(tx=>service.createMovementInTx(tx,tenantId,{
    movementId:receiptId,kind:'RECEIPT',sourceType:'inventory-manual',occurredAt:new Date('2020-01-02T10:00:00Z').toISOString(),
    lines:[{itemId:'CORRECT',direction:'IN',quantity:10,unitCost:5}],
  }));
  const correctionBalance=async()=>{const lines=await prisma.inventoryMovementLine.findMany({where:{tenantId,inventoryItemId:correctionItem}});
    return lines.reduce((sum,row)=>sum+(row.direction==='OUT'?-1:1)*Number(row.quantity),0);
  };
  const correct=quantity=>service.correctMovement(tenantId,receiptId,{
    lines:[{itemId:'CORRECT',direction:'IN',quantity,unitCost:5}],
  });
  const corrections=()=>prisma.inventoryMovement.findMany({where:{tenantId,kind:'CORRECTION',sourceType:'inventory-correction'},
    include:{lines:true},orderBy:{createdAt:'asc'}});
  await correct(12); assert.equal(await correctionBalance(),12);
  await correct(13); assert.equal(await correctionBalance(),13);
  assert.deepEqual((await corrections()).map(move=>Number(move.lines[0].quantity)),[2,1]);
  await correct(13); assert.equal((await corrections()).length,2);
  // Same full request concurrently: the second sees the committed facts and is a no-op.
  await Promise.all([correct(14),correct(14)]);
  assert.equal(await correctionBalance(),14); assert.equal((await corrections()).length,3);
  await correct(10); assert.equal(await correctionBalance(),10);
  const first=(await corrections())[0];
  const beforeNested=await corrections();
  await assert.rejects(()=>service.correctMovement(tenantId,first.movementId,{
    lines:[{itemId:'CORRECT',quantity:3,direction:'IN',unitCost:5}],
  }),/Исправляйте исходное движение/);
  assert.equal((await corrections()).length,beforeNested.length);
  // Old linked correction documents remain immutable and are included in the root total.
  await prisma.$transaction(tx=>service.createMovementInTx(tx,tenantId,{
    kind:'CORRECTION',sourceType:'inventory-correction',sourceId:first.movementId,originalMovementId:first.movementId,
    occurredAt:new Date('2020-01-01T10:00:00Z').toISOString(),lines:[{itemId:'CORRECT',quantity:2,unitCost:5}],
  }));
  assert.equal(await correctionBalance(),12);
  await correct(13); assert.equal(await correctionBalance(),13);
  assert.equal((await corrections()).length,beforeNested.length+2);
  assert.equal(Number((await prisma.inventoryMovement.findUnique({where:{tenantId_movementId:{tenantId,movementId:receiptId}},include:{lines:true}})).lines[0].quantity),10);
  console.log('PASS: repeated and concurrent full movement corrections preserve original history and effective stock, including legacy nested facts');
  // Force the existing latest-600 movement table to exclude the root and a backdated
  // descendant. The exact existing GET query mode must still read the full chain.
  await prisma.inventoryMovement.createMany({data:Array.from({length:601},(_,i)=>({
    tenantId,movementId:'fixture-table-cutoff-'+i,kind:'ADJUSTMENT',occurredAt:new Date('2030-01-01T00:00:00Z'),
  }))});
  const limited=await service.snapshot(tenantId);
  assert.equal(limited.movements.length,600);
  assert.equal(limited.movements.some(row=>row.movementId===receiptId),false);
  const {InventoryController}=require('../dist/inventory/inventory.controller.js');
  const controller=new InventoryController(service,null,null,null);
  const exact=await controller.snapshot({auth:{tenantId}},first.movementId);
  assert.equal(exact.movementId,receiptId);
  assert.match(exact.revision,/^[0-9a-f]{64}$/);
  assert.equal(exact.facts.reduce((sum,row)=>sum+(row.direction==='OUT'?-row.quantity:row.quantity),0),13);
  assert.equal((await service.correctionFacts(tenantId,receiptId)).revision,exact.revision);
  const versioned=quantity=>service.correctMovement(tenantId,receiptId,{
    expectedCorrectionRevision:exact.revision,lines:[{itemId:'CORRECT',direction:'IN',quantity,unitCost:5}],
  });
  const exclusive=await Promise.allSettled([versioned(14),versioned(15)]);
  assert.equal(exclusive.filter(result=>result.status==='fulfilled').length,1);
  assert.equal(exclusive.find(result=>result.status==='rejected').reason.status,409);
  const accepted=exclusive.find(result=>result.status==='fulfilled').value.correction;
  assert.equal(accepted.rootMovementId,receiptId);assert.equal(accepted.applied,true);
  assert.ok(accepted.movementId);
  assert.notEqual(accepted.revision,exact.revision);
  assert.equal((await service.correctionFacts(tenantId,receiptId)).revision,accepted.revision);
  const beforeRevisionRetry=await corrections();
  const physical=await correctionBalance();
  const noOp=await service.correctMovement(tenantId,receiptId,{
    expectedCorrectionRevision:accepted.revision,lines:[{itemId:'CORRECT',direction:'IN',quantity:physical,unitCost:5}],
  });
  assert.deepEqual(noOp.correction,{rootMovementId:receiptId,movementId:null,applied:false,revision:accepted.revision});
  assert.equal((await corrections()).length,beforeRevisionRetry.length);
  console.log('PASS: exact correction root beyond latest 600, backdated facts, revision conflict and persisted/no-op acknowledgement');


  console.log('PASS: PostgreSQL inventory ranks create/insert/move/clear/mass/archive/constraint');
} finally {
  // Isolated tenant: no global mutations, no persisted test items.
  await prisma.inventoryMovement.deleteMany({where:{tenantId}});
  await prisma.inventoryItem.deleteMany({where:{tenantId}});
  await prisma.inventoryCostRefresh.deleteMany({where:{tenantId}});
  await prisma.inventoryClassificationGroup.deleteMany({where:{tenantId}});
  await prisma.inventoryCriteriaCatalog.deleteMany({where:{tenantId}});
  await prisma.tenant.deleteMany({where:{id:tenantId}});
  await prisma.$disconnect();
}
