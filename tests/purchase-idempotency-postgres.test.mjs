import test from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {randomUUID} from 'node:crypto';

test('purchase payment, supplier return and refund accept only exact repeated persisted commands',
  {skip:process.env.PURCHASE_RUNTIME_TEST!=='isolated-postgres'},async()=>{
  const url=new URL(process.env.DATABASE_URL);
  assert.equal(url.hostname,'127.0.0.1');assert.equal(url.port,'54329');assert.equal(url.pathname,'/book_staging');
  const req=createRequire(new URL('../server/package.json',import.meta.url));
  const service=(file,name)=>req('./dist/'+file+'.js')[name];
  const db=new (service('prisma.service','PrismaService'))();
  const access=new (service('saas-access/saas-access.service','SaasAccessService'))(db);
  const finance=new (service('finance/finance.service','FinanceService'))(db,access);
  const inventory=new (service('inventory/inventory.service','InventoryService'))(db,finance,
    new (service('inventory/inventory-criteria.service','InventoryCriteriaService'))(db));
  const tid='isolated-purchase-'+randomUUID();
  try{
    await db.tenant.create({data:{id:tid,name:'Isolated exact purchase retry'}});
    await db.tenantAccess.create({data:{tenantId:tid,status:'ACTIVE',commercialMode:'LIVE'}});
    await db.businessAuxiliaryState.create({data:{tenantId:tid,data:{wallets:[{id:'cash',name:'Касса'},{id:'bank',name:'Банк'}]}}});
    await db.inventoryStorageLocation.create({data:{tenantId:tid,locationId:'secondary',name:'Второй склад'}});
    await inventory.createItem(tid,{itemId:'ITEM',manufacturer:'FIXTURE',name:'Isolated item',unit:'шт.',packageQuantity:1,referencePrice:100});
    const itemInternal=(await db.inventoryItem.findUnique({where:{tenantId_itemId:{tenantId:tid,itemId:'ITEM'}}})).id;
    const stock=async()=>{
      const rows=await db.inventoryMovementLine.findMany({where:{tenantId:tid,inventoryItemId:itemInternal}});
      const b=new Map([['primary',0],['secondary',0]]);
      for(const row of rows)b.set(row.storageLocationId,(b.get(row.storageLocationId)||0)+(row.direction==='OUT'?-1:1)*Number(row.quantity));
      const snap=(await inventory.snapshot(tid)).items.find(x=>x.itemId==='ITEM');
      assert.equal(snap.balance,[...b.values()].reduce((a,v)=>a+v,0));
      for(const [locationId,balance] of b)assert.equal(snap.locationBalances.find(x=>x.locationId===locationId)?.balance??0,balance);
      return [...b.values()];
    };
    assert.deepEqual(await stock(),[0,0]);
    const create=async note=>{
      await inventory.createPurchaseOrder(tid,{supplier:'Fixture supplier',note,lines:[{itemId:'ITEM',packages:3,packPrice:100}]});
      const order=await db.inventoryPurchaseOrder.findFirst({where:{tenantId:tid,note},include:{lines:true}});
      assert.ok(order);return order;
    };
    const getOrder=id=>db.inventoryPurchaseOrder.findUnique({where:{tenantId_orderId:{tenantId:tid,orderId:id}}});
    const paidAt='2026-01-02T10:00:00.000Z',receivedAt='2026-01-03T10:00:00.000Z',returnedAt='2026-01-04T10:00:00.000Z';
    const paymentCount=orderId=>db.financeOperation.count({where:{tenantId:tid,sourceType:'inventory-purchase-order',sourceId:orderId,status:'completed'}});
    const conflicts=async fn=>assert.rejects(fn,error=>error?.status===409);
    const order=await create('unscoped');
    const payment={walletId:'cash',walletName:'Касса',paidAt,supplierInvoiceNumber:'A1',
      expectedUpdatedAt:order.updatedAt.toISOString(),paymentAllocations:[{walletId:'cash',walletName:'Касса',amount:300}]};
    await inventory.payPurchaseOrder(tid,order.orderId,payment);
    const paid=await getOrder(order.orderId);assert.ok(paid.financeOperationId);
    await inventory.payPurchaseOrder(tid,order.orderId,payment);
    await conflicts(()=>inventory.payPurchaseOrder(tid,order.orderId,{...payment,paidAt:'2026-01-02T11:00:00.000Z'}));
    await conflicts(()=>inventory.payPurchaseOrder(tid,order.orderId,{...payment,walletId:'bank'}));
    await conflicts(()=>inventory.payPurchaseOrder(tid,order.orderId,{...payment,supplierInvoiceNumber:'A2'}));
    assert.equal(await paymentCount(order.orderId),1);
    const receiptCommand={receivedAt,storageLocationId:'primary',financeOperationId:paid.financeOperationId};
    const firstReceipt=await inventory.receivePurchaseOrder(tid,order.orderId,receiptCommand);
    const received=await getOrder(order.orderId);assert.equal(received.status,'received');
    assert.deepEqual(await stock(),[3,0]);
    assert.deepEqual(firstReceipt.receipt,{orderId:order.orderId,stage:null,receivedAt,movementId:received.receiptMovementId,applied:true});
    const receiptOrder=firstReceipt.orders.find(row=>row.orderId===order.orderId);
    assert.equal(receiptOrder.receiptDetails,null);assert.ok(receiptOrder.receiptCommandSignature);
    assert.deepEqual((await inventory.receivePurchaseOrder(tid,order.orderId,receiptCommand)).receipt,{...firstReceipt.receipt,applied:false});
    for(const changed of [{...receiptCommand,receivedAt:'2026-01-03T11:00:00.000Z'},
      {...receiptCommand,storageLocationId:'secondary'},{...receiptCommand,allocations:[{itemId:'ITEM',packages:1}]},
      {...receiptCommand,discrepancies:[{lineId:order.lines[0].id}],expectedUpdatedAt:received.updatedAt.toISOString()}])
      await conflicts(()=>inventory.receivePurchaseOrder(tid,order.orderId,changed));
    // Legacy receipt without signature: confirm only exact ordinary movement facts.
    const {Prisma}=req('@prisma/client');
    await db.inventoryPurchaseOrder.update({where:{id:received.id},data:{receiptDetails:Prisma.DbNull}});
    assert.deepEqual((await inventory.receivePurchaseOrder(tid,order.orderId,receiptCommand)).receipt,{...firstReceipt.receipt,applied:false});
    await conflicts(()=>inventory.receivePurchaseOrder(tid,order.orderId,{...receiptCommand,receivedAt:'2026-01-03T11:00:00.000Z'}));
    await conflicts(()=>inventory.receivePurchaseOrder(tid,order.orderId,{...receiptCommand,storageLocationId:'secondary'}));
    await conflicts(()=>inventory.receivePurchaseOrder(tid,order.orderId,{...receiptCommand,allocations:[{itemId:'ITEM',packages:1}]}));
    assert.equal(await db.inventoryMovement.count({where:{tenantId:tid,sourceType:'inventory-purchase-order',sourceId:order.orderId}}),1);
    const command={returnId:'same-return',storageLocationId:'primary',receiptMovementId:received.receiptMovementId,
      occurredAt:returnedAt,note:'Fixture return',lines:[{lineId:order.lines[0].id,itemId:'ITEM',packages:1,reason:'Defective'}]};
    const returned=await inventory.returnPurchaseOrderToSupplier(tid,order.orderId,command);
    assert.deepEqual(returned.supplierReturn,{orderId:order.orderId,returnId:'same-return',movementId:'inventory-supplier-return-same-return',
      storageLocationId:'primary',claimIds:returned.supplierReturn.claimIds,applied:true});
    const retry=await inventory.returnPurchaseOrderToSupplier(tid,order.orderId,command);
    assert.deepEqual(retry.supplierReturn,{...returned.supplierReturn,applied:false});
    for(const changed of [
      {...command,storageLocationId:'secondary'},
      {...command,receiptMovementId:'unrelated-receipt'},
      {...command,occurredAt:'2026-01-04T11:00:00.000Z'},
      {...command,note:'Other note'},
      {...command,lines:[{...command.lines[0],packages:2}]},
      {...command,lines:[{...command.lines[0],reason:'Other reason'}]},
    ])await conflicts(()=>inventory.returnPurchaseOrderToSupplier(tid,order.orderId,changed));
    const claims=await db.inventorySupplierClaim.findMany({where:{tenantId:tid,orderId:order.orderId}});
    assert.equal(claims.length,1);const claim=claims[0];
    assert.equal(claim.claimId,returned.supplierReturn.claimIds[0]);assert.equal(claim.packages,1);
    const movement=await db.inventoryMovement.findUnique({where:{tenantId_movementId:{tenantId:tid,movementId:claim.movementId}},include:{lines:true}});
    assert.equal(movement.lines.length,1);assert.equal(Number(movement.lines[0].quantity),1);
    assert.equal(movement.lines[0].storageLocationId,'primary');
    assert.deepEqual(await stock(),[2,0]);

    const refund={settlementId:'same-refund',walletId:'cash',walletName:'Касса',amount:25,occurredAt:'2026-01-05T10:00:00.000Z'};
    await inventory.refundSupplierClaim(tid,claim.claimId,refund);
    await inventory.refundSupplierClaim(tid,claim.claimId,refund);
    for(const changed of [{...refund,walletId:'bank',walletName:'Банк'},{...refund,amount:30},
      {...refund,occurredAt:'2026-01-05T11:00:00.000Z'}])await conflicts(()=>inventory.refundSupplierClaim(tid,claim.claimId,changed));
    const refunds=await db.inventorySupplierClaimSettlement.findMany({where:{tenantId:tid,claimId:claim.claimId}});
    assert.equal(refunds.length,1);assert.equal(Number(refunds[0].amount),25);assert.equal(refunds[0].walletId,'cash');
    const operation=await db.financeOperation.findUnique({where:{tenantId_operationId:{tenantId:tid,operationId:refunds[0].financeOperationId}},include:{ledgerEntries:true}});
    assert.equal(operation.ledgerEntries.length,1);assert.equal(operation.ledgerEntries[0].walletId,'cash');
    assert.equal(Number(operation.ledgerEntries[0].amount),25);
    assert.equal(Number((await db.inventorySupplierClaim.findUnique({where:{tenantId_claimId:{tenantId:tid,claimId:claim.claimId}}})).settledAmount),25);

    // Stage payment and return use the same physical order identity and distinct list.
    const staged=await create('staged');
    const stagePay={...payment,stage:0,expectedUpdatedAt:staged.updatedAt.toISOString(),supplierInvoiceNumber:'S1'};
    await inventory.payPurchaseOrder(tid,staged.orderId,stagePay);
    await inventory.payPurchaseOrder(tid,staged.orderId,stagePay);
    await conflicts(()=>inventory.payPurchaseOrder(tid,staged.orderId,{...stagePay,paidAt:'2026-01-02T12:00:00.000Z'}));
    assert.equal(await paymentCount(staged.orderId),1);
    const paidStage=await getOrder(staged.orderId);
    const stageFact=paidStage.stageLifecycle.stages['0'];
    const stagedCommand={stage:0,expectedUpdatedAt:paidStage.updatedAt.toISOString(),
      financeOperationId:stageFact.financeOperationId,receivedAt,storageLocationId:'primary'};
    const stageAck=await inventory.receivePurchaseOrder(tid,staged.orderId,stagedCommand);
    const stagedReceipt=(await getOrder(staged.orderId)).stageLifecycle.stages['0'].receipt;
    assert.deepEqual(stageAck.receipt,{orderId:staged.orderId,stage:0,receivedAt,movementId:stagedReceipt.receiptMovementId,applied:true});
    assert.ok(stageAck.orders.find(row=>row.orderId===staged.orderId).stageLifecycle.find(row=>row.stage===0).receiptCommandSignature);
    assert.deepEqual((await inventory.receivePurchaseOrder(tid,staged.orderId,stagedCommand)).receipt,{...stageAck.receipt,applied:false});
    await conflicts(()=>inventory.receivePurchaseOrder(tid,staged.orderId,{...stagedCommand,receivedAt:'2026-01-03T11:00:00.000Z'}));
    const stageReturn={...command,returnId:'stage-return',stage:0,receiptMovementId:stagedReceipt.receiptMovementId,
      lines:[{...command.lines[0],lineId:staged.lines[0].id}]};
    const stagedDone=await inventory.returnPurchaseOrderToSupplier(tid,staged.orderId,stageReturn);
    assert.equal(stagedDone.supplierReturn.applied,true);
    assert.equal((await inventory.returnPurchaseOrderToSupplier(tid,staged.orderId,stageReturn)).supplierReturn.applied,false);
    await conflicts(()=>inventory.returnPurchaseOrderToSupplier(tid,staged.orderId,{...stageReturn,stage:1}));
    await conflicts(()=>inventory.returnPurchaseOrderToSupplier(tid,staged.orderId,{...stageReturn,receiptMovementId:received.receiptMovementId}));
    assert.equal(await db.inventorySupplierClaim.count({where:{tenantId:tid,orderId:staged.orderId}}),1);
    assert.deepEqual(await stock(),[4,0]);
    await conflicts(()=>inventory.refundSupplierClaim(tid,stagedDone.supplierReturn.claimIds[0],refund));
    // Historical callers without allocations must still match their actual sole wallet.
    const legacy=await create('legacy');
    const legacyPay={walletId:'cash',walletName:'Касса',paidAt};
    await inventory.payPurchaseOrder(tid,legacy.orderId,legacyPay);
    await inventory.payPurchaseOrder(tid,legacy.orderId,legacyPay);
    await conflicts(()=>inventory.payPurchaseOrder(tid,legacy.orderId,{...legacyPay,walletId:'bank',walletName:'Банк'}));
    await conflicts(()=>inventory.payPurchaseOrder(tid,legacy.orderId,{...legacyPay,paidAt:returnedAt}));
    assert.equal(await paymentCount(legacy.orderId),1);
    assert.deepEqual(await stock(),[4,0]);
    // Follow the same received/returned item from supplier facts through
    // observed stocktake, physical transfer, write-off and second count.
    // The payment and return ledger must not change with these movements.
    const allLedger=await db.financeOperation.findMany({where:{tenantId:tid},include:{ledgerEntries:true},orderBy:{operationId:'asc'}});
    const ledgerFacts=rows=>JSON.stringify(rows.map(o=>[o.operationId,o.kind,o.sourceId,o.ledgerEntries.map(e=>[e.entryId,e.walletId,e.direction,String(e.amount)]).sort()]));
    const count=async(movementId,locationId,expected,actual)=>{
      await inventory.createMovement(tid,{movementId,kind:'ADJUSTMENT',sourceType:'inventory-count',occurredAt:new Date().toISOString(),
        lines:[{itemId:'ITEM',storageLocationId:locationId,direction:actual>=expected?'IN':'OUT',expectedQuantity:expected,actualQuantity:actual,quantity:Math.abs(actual-expected)}]});
    };
    await count('observed-six','primary',4,6);assert.deepEqual(await stock(),[6,0]);
    await assert.rejects(()=>count('stale-six','primary',4,6),/изменил/i);
    assert.deepEqual(await stock(),[6,0]);
    const transfer={transferId:'exact-transfer',fromLocationId:'primary',toLocationId:'secondary',occurredAt:new Date().toISOString(),note:'Exact move',lines:[{itemId:'ITEM',quantity:2,unit:'шт.'}]};
    await inventory.transferStock(tid,transfer);
    assert.deepEqual(await stock(),[4,2]);
    await inventory.transferStock(tid,transfer);assert.deepEqual(await stock(),[4,2]);
    for(const changed of [{...transfer,lines:[{...transfer.lines[0],quantity:1}]},{...transfer,toLocationId:'primary'},{...transfer,note:'Different'},{...transfer,occurredAt:'2026-01-05T11:00:00.000Z'}])
      await conflicts(()=>inventory.transferStock(tid,changed));
    assert.deepEqual(await stock(),[4,2]);
    assert.equal(await db.inventoryMovement.count({where:{tenantId:tid,movementId:transfer.transferId}}),1);
    const savedTransfer=await db.inventoryMovement.findUnique({where:{tenantId_movementId:{tenantId:tid,movementId:transfer.transferId}}});
    assert.ok(savedTransfer.transferCommandSignature);
    // Existing legacy transfer may confirm its exact persisted ordinary facts;
    // changed or ambiguous full-balance requests cannot manufacture a new move.
    await db.inventoryMovement.update({where:{id:savedTransfer.id},data:{transferCommandSignature:null}});
    await inventory.transferStock(tid,transfer);assert.deepEqual(await stock(),[4,2]);
    await conflicts(()=>inventory.transferStock(tid,{...transfer,lines:[{...transfer.lines[0],quantity:1}]}));
    await conflicts(()=>inventory.transferStock(tid,{...transfer,lines:[{itemId:'ITEM',fullBalance:true}]}));
    assert.equal(await db.inventoryMovement.count({where:{tenantId:tid,movementId:transfer.transferId}}),1);
    // New aggregate observed count after transfer and an explicit stock write-off,
    // preserving the source stock and the exact purchasing money.
    // Existing stocktake is a physical observation of the aggregate
    // warehouse, not a second location-specific count mode. Verify the
    // total after transfer, and that the other storage facts stay intact.
    await assert.rejects(()=>count('unsupported-secondary','secondary',2,1),/общего склада/);
    assert.deepEqual(await stock(),[4,2]);
    await count('observed-total','primary',6,5);assert.deepEqual(await stock(),[3,2]);
    await inventory.createMovement(tid,{movementId:'manual-writeoff',kind:'WRITE_OFF',sourceType:'inventory-manual',occurredAt:new Date().toISOString(),
      lines:[{itemId:'ITEM',storageLocationId:'secondary',direction:'OUT',quantity:1}]});
    assert.deepEqual(await stock(),[3,1]);
    // The existing resource-usage chain accumulates a physical use and
    // writes off exactly one resource only when its configured limit is met.
    await inventory.updateItem(tid,'ITEM',{resourceLimit:10,resourceUnit:'цикл',resourceExhaustionAction:'WRITE_OFF',resourceStockQuantity:1});
    // These are older resource facts, deliberately before the observed count.
    const use=(eventId,quantity)=>({eventId,itemId:'ITEM',storageLocationId:'primary',quantity,occurredAt:'2026-12-22T11:00:00.000Z',note:'Resource chain'});
    const discrepancy=async()=>{const row=(await inventory.snapshot(tid)).items.find(item=>item.itemId==='ITEM').stocktakeTotals;return row.surplus-row.shortage;};
    const originalGap=await discrepancy();
    const progress=async()=>Number((await db.inventoryResourceProgress.findUnique({where:{tenantId_inventoryItemId_storageLocationId:{tenantId:tid,inventoryItemId:itemInternal,storageLocationId:'primary'}}})).progress);
    const firstUse=use('resource-first',6);
    await inventory.recordResourceUse(tid,firstUse);assert.deepEqual(await stock(),[3,1]);assert.equal(await progress(),6);
    await inventory.recordResourceUse(tid,firstUse);assert.equal(await progress(),6);
    for(const changed of [{...firstUse,quantity:7},{...firstUse,storageLocationId:'secondary'},{...firstUse,note:'Changed'}])
      await conflicts(()=>inventory.recordResourceUse(tid,changed));
    await inventory.recordResourceUse(tid,use('resource-exhaustion',4));assert.deepEqual(await stock(),[3,1]);assert.equal(await discrepancy(),originalGap+1);assert.equal(await progress(),0);
    const third=use('resource-concurrent',10);
    await Promise.all([inventory.recordResourceUse(tid,third),inventory.recordResourceUse(tid,third)]);
    assert.deepEqual(await stock(),[3,1]);assert.equal(await discrepancy(),originalGap+2);assert.equal(await progress(),0);
    assert.equal(await db.inventoryResourceEvent.count({where:{tenantId:tid,inventoryItemId:itemInternal}}),3);
    assert.equal(await db.inventoryMovement.count({where:{tenantId:tid,sourceType:'inventory-resource-usage'}}),2);
    await inventory.recordResourceUse(tid,{...use('resource-after-count',10),occurredAt:new Date(Date.now()+1000).toISOString()});
    assert.deepEqual(await stock(),[2,1]);assert.equal(await discrepancy(),originalGap+2);assert.equal(await progress(),0);
    assert.equal(await db.inventoryResourceEvent.count({where:{tenantId:tid,inventoryItemId:itemInternal}}),4);
    assert.equal(await db.inventoryMovement.count({where:{tenantId:tid,sourceType:'inventory-resource-usage'}}),3);
    assert.equal(ledgerFacts(await db.financeOperation.findMany({where:{tenantId:tid},include:{ledgerEntries:true},orderBy:{operationId:'asc'}})),ledgerFacts(allLedger));
    // The real Core consumption-group endpoint must forward the same raw
    // quantity and purchase facts that the Professional UI uses, not only
    // a stale derived baseUnitPrice. Exercise stock → group → current price
    // change → physical consumption → weighted result from the same API.
    await db.tenantAccess.update({where:{tenantId:tid},data:{isOwnerBook:true}});
    const measured=(itemId,referencePrice,conversionRules)=>({itemId,manufacturer:'FIXTURE',name:itemId,unit:'шт.',receiptUnit:'шт.',consumeUnit:'г',
      grossWeight:1000,tareWeight:150,referencePrice,conversionRules,quantity:1,occurredAt:'2026-01-03T10:00:00.000Z'});
    await inventory.createItem(tid,measured('MEASURE-A',8000,[{unit:'г',stockPerUnit:1}]));
    await inventory.createItem(tid,measured('MEASURE-B',12000,[]));
    const groups=new (service('inventory/inventory-consumption-groups.service','InventoryConsumptionGroupsService'))(db,access,inventory);
    const group=(await groups.create(tid,{name:'Linked weighted group',unit:'г',itemIds:['MEASURE-A','MEASURE-B']})).groups.find(row=>row.name==='Linked weighted group');
    assert.ok(group);assert.equal(group.physicalBalance,1700);assert.equal(group.knownStockValue,20000);assert.equal(group.averageUnitCost,11.7647);
    const readGroup=async()=>(await groups.list(tid)).groups.find(row=>row.groupId===group.groupId);
    await inventory.updateItem(tid,'MEASURE-A',{referencePrice:10000});
    let updatedGroup=await readGroup();assert.equal(updatedGroup.physicalBalance,1700);assert.equal(updatedGroup.knownStockValue,22000);assert.equal(updatedGroup.averageUnitCost,12.9412);
    await inventory.createMovement(tid,{movementId:'measured-consumption',kind:'CONSUMPTION',sourceType:'inventory-manual',occurredAt:'2026-01-06T10:00:00.000Z',
      lines:[{itemId:'MEASURE-A',direction:'OUT',quantity:1}]});
    updatedGroup=await readGroup();assert.equal(updatedGroup.physicalBalance,850);assert.equal(updatedGroup.knownStockValue,12000);assert.equal(updatedGroup.averageUnitCost,14.1176);
    console.log('PASS actual group stock → fresh reference quote → physical consumption → same weighted current projection');
    console.log('PASS actual supplier payment/receipt/return/refund → stocktake → exact location transfer/retry → recount/write-off/resource exhaustion → final stock and unchanged finance');
    console.log('PASS: PostgreSQL exact stage/unscoped purchase payment, receipt date/location/discrepancy and legacy facts, return location/packages/reason/stage identity and supplier wallet refund retries');
  }finally{
    await db.tenant.deleteMany({where:{id:tid}});
    await db.$disconnect();
  }
});
