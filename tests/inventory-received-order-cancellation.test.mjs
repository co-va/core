import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';

const service=readFileSync('server/src/inventory/inventory.service.ts','utf8');
const start=service.indexOf('  async cancelReceivedPurchaseOrder(');
const end=service.indexOf('  async receivePurchaseOrder(',start);
assert(start>0&&end>start);
const Owner=new Function('objectValue','text','BadRequestException','NotFoundException','Prisma','decimalNumber',
  stripTypeScriptTypes('class Owner {'+service.slice(start,end)+'}')+';return Owner;')(
  x=>x&&typeof x==='object'?x:{},x=>String(x??''),Error,Error,{join:x=>x},Number);

const receiptMovementId='receipt-one',financeOperationId='payment-one';
const command={receiptMovementId,financeOperationId};
const date=new Date('2026-12-10T12:00:00Z');
const fresh=()=>({
  order:{id:'db-order',orderId:'order',status:'received',receiptMovementId,financeOperationId,paidAt:date,receivedAt:date,supplierInvoiceNumber:'00001',note:'Keep note',lines:[{id:'unchanged',itemId:'item',packages:2}]},
  movement:{id:'db-receipt',movementId:receiptMovementId,sourceId:'order',sourceType:'inventory-purchase-order',kind:'RECEIPT',status:'completed',createdAt:date,occurredAt:date},
  lines:[{id:'line',tenantId:'tenant',inventoryItemId:'item',direction:'IN',quantity:60,containerDelta:2,costKnown:true,unitCost:10,
    allocations:[{tenantId:'tenant',inventoryLotId:'lot',quantity:60}]}],
  lots:[{id:'lot',tenantId:'tenant',inventoryItemId:'item',quantityReceived:60,quantityRemaining:60}],
  items:[{id:'item',name:'Краска',containerCount:4,lastPurchasePrice:10}],
  payment:{id:'db-payment',sourceType:'inventory-purchase-order',sourceId:'order',status:'completed',
    data:{purchaseReceiptCheckpoint:{receiptMovementId,prices:{item:{before:7,after:10}}}}},
  claims:[],otherMoves:[],otherAllocations:[],wallets:[700,20],reversals:0,
});
function fixture(change=()=>{},financeFailure=false){
  let state=fresh();change(state);
  const owner=new Owner();
  owner.snapshot=()=>structuredClone(state);
  owner.prisma={$transaction:async callback=>{
    const d=structuredClone(state);
    const tx={
      $queryRaw:async()=>[],
      inventoryPurchaseOrder:{
        findUnique:async({where})=>where.tenantId_orderId.tenantId==='tenant'&&where.tenantId_orderId.orderId==='order'?d.order:null,
        updateMany:async({where,data})=>{assert.equal(where.receiptMovementId,receiptMovementId);Object.assign(d.order,data);return{count:1};},
      },
      inventoryMovement:{
        findUnique:async({where})=>where.tenantId_movementId.movementId===receiptMovementId?{...d.movement,lines:d.lines.map(l=>({...l,allocations:l.allocations.map(a=>({...a,lot:d.lots.find(x=>x.id===a.inventoryLotId)}))}))}:null,
        update:async({data})=>Object.assign(d.movement,data),
      },
      inventorySupplierClaim:{findFirst:async()=>d.claims[0]},
      inventoryItem:{findMany:async()=>d.items,update:async({where,data})=>Object.assign(d.items.find(i=>i.id===where.id),data)},
      inventoryMovementLine:{findFirst:async({where})=>where.direction==='IN'?d.prior:d.otherMoves[0],
        deleteMany:async()=>{d.lines=[];}},
      inventoryMovementAllocation:{findFirst:async()=>d.otherAllocations[0]},
      inventoryLot:{deleteMany:async()=>{d.lots=[];}},
      financeOperation:{findUnique:async({where})=>where.tenantId_operationId.operationId===financeOperationId?d.payment:null,
        update:async({data})=>Object.assign(d.payment,data)},
      fixture:d,
    };
    await callback(tx);
    state=d;
  }};
  owner.finance={cancelInventoryPurchaseExpenseInTx:async(tx,tenant,order,op,retry)=>{
    assert.deepEqual([tenant,order,op],['tenant','order',financeOperationId]);
    const d=tx.fixture;if(retry){assert.equal(d.payment.status,'cancelled');return;}
    d.payment.status='cancelled';d.wallets[0]+=300;d.wallets[1]+=50;d.reversals++;
    if(financeFailure)throw Error('Finance rejected');
  }};
  return owner;
}
const call=(owner,body=command)=>owner.cancelReceivedPurchaseOrder('tenant','order',body);
const owner=fixture();
const initial=owner.snapshot(),result=await call(owner);
assert.deepEqual(result.order,{...initial.order,status:'formed',receiptMovementId:'',financeOperationId:'',
  paidAt:null,receivedAt:null,supplierInvoiceNumber:''});
assert.equal(result.payment.status,'cancelled');
assert.deepEqual(result.wallets,[1000,70]);
assert.deepEqual(result.items,[{id:'item',name:'Краска',containerCount:2,lastPurchasePrice:7}]);
assert.equal(result.movement.status,'cancelled');
assert.equal(result.payment.data.purchaseReceiptCancellation.lines[0].quantity,60);
assert.deepEqual([result.lines,result.lots,result.claims],[[],[],[]]);
assert.equal((await call(owner)).reversals,1);
await assert.rejects(call(owner,{...command,financeOperationId:'other'}),/изменились/);

for(const [change,error] of [
  [s=>s.claims.push({id:'claim'}),/возврат/],
  [s=>s.otherMoves.push({id:'transfer'}),/другие движения/],
  [s=>{s.lots[0].quantityRemaining=59;},/Партия/],
  [s=>s.otherAllocations.push({id:'alloc'}),/связана/],
  [s=>{s.payment.data={};},/подтвердить цену/],
  [s=>{s.items[0].containerCount=1;},/упаковок/],
]){
  const o=fixture(change),before=o.snapshot();
  await assert.rejects(call(o),error);
  assert.deepEqual(o.snapshot(),before);
}
const legacy=fixture(s=>{s.payment.data={};s.prior={unitCost:9};});
assert.equal((await call(legacy)).items[0].lastPurchasePrice,9);
const unavailable=fixture(()=>{},true),initialUnavailable=unavailable.snapshot();
await assert.rejects(call(unavailable),/Finance rejected/);
assert.deepEqual(unavailable.snapshot(),initialUnavailable);
console.log('PASS: atomic receipt/payment rollback keeps the order, restores lots, packages and price, and rejects stale or dependent facts');
