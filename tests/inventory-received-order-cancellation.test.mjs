import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';

function method(file,start,end){
  const source=readFileSync('server/src/'+file,'utf8');
  const a=source.indexOf('  async '+start+'('),b=source.indexOf('  async '+end+'(',a);
  assert(a>0&&b>a);
  return source.slice(a,b);
}
const Owner=new Function('objectValue','text','BadRequestException','NotFoundException','Prisma','decimalNumber',
  stripTypeScriptTypes('class Owner {'+
    method('inventory/inventory.service.ts','cancelReceivedPurchaseOrder','receivePurchaseOrder')+
    method('finance/finance.service.ts','deleteMistakenInventoryPurchaseExpenseInTx','inventoryPurchaseCorrectionAppliedInTx')+
  '}')+';return Owner;')(x=>x&&typeof x==='object'?x:{},x=>String(x??''),Error,Error,{join:x=>x},Number);

const receiptMovementId='receipt-one',financeOperationId='payment-one';
const command={receiptMovementId,financeOperationId};
const date=new Date('2026-12-10T12:00:00Z');
const fresh=()=>({
  order:{id:'db-order',orderId:'order',status:'received',receiptMovementId,financeOperationId,paidAt:date,receivedAt:date,supplierInvoiceNumber:'00001',note:'Keep note',lines:[{id:'unchanged',itemId:'item',packages:2}]},
  moves:[
    {id:'db-receipt',movementId:receiptMovementId,sourceId:'order',sourceType:'inventory-purchase-order',kind:'RECEIPT',status:'completed',createdAt:date},
    {id:'transfer',movementId:'transfer',originalMovementId:receiptMovementId,kind:'TRANSFER'},
    {id:'other',movementId:'unrelated-transfer',kind:'TRANSFER'},
    {id:'expense',movementId:'procedural-expense',kind:'CONSUMPTION',quantity:59},
  ],
  lines:[{id:'line',tenantId:'tenant',inventoryItemId:'item',direction:'IN',quantity:60,containerDelta:2,
    allocations:[{tenantId:'tenant',inventoryLotId:'lot',quantity:60,
      lot:{id:'lot',tenantId:'tenant',inventoryItemId:'item',quantityReceived:60,quantityRemaining:1}}]}],
  item:{id:'item',containerCount:1,lastPurchasePrice:10},
  payment:{id:'db-payment',kind:'manual-expense',sourceType:'inventory-purchase-order',sourceId:'order',status:'completed',
    ledgerEntries:[{direction:'OUT',walletId:'test',amount:100}],data:{}},
  claims:[],relatedPayment:null,usedLotLinks:['lot'],lots:['lot'],
  rebuilds:[],
});
function fixture(change=()=>{},refreshFails=false){
  let state=fresh();change(state);
  const owner=new Owner();
  owner.finance=owner;
  // This method-extraction fixture has no stocktake observations. The real
  // historical reproject and all lots are covered by warehouse PostgreSQL.
  owner.reconcileStocktakesInTx=async(_tx,tenant,ids)=>{assert.deepEqual([tenant,ids],['tenant',['item']]);return new Set();};
  owner.snapshot=()=>structuredClone(state);
  owner.rebuildItemCostingInTx=async(tx,tenant,id,preserve)=>{
    assert.deepEqual([tenant,id,preserve],['tenant','item',true]);
    tx.fixture.rebuilds.push(id);
    if(refreshFails)throw Error('Rebuild rejected');
  };
  owner.prisma={$transaction:async callback=>{
    const d=structuredClone(state);
    const tx={
      $queryRaw:async()=>[],
      inventoryPurchaseOrder:{
        findUnique:async({where})=>where.tenantId_orderId.tenantId==='tenant'&&where.tenantId_orderId.orderId==='order'?d.order:null,
        updateMany:async({where,data})=>{assert.equal(where.receiptMovementId,receiptMovementId);Object.assign(d.order,data);return{count:1};},
      },
      inventoryMovement:{
        findUnique:async({where})=>{
          const m=d.moves.find(x=>x.movementId===where.tenantId_movementId.movementId);
          return m?{...m,lines:d.lines}:null;
        },
        findMany:async({where})=>d.moves.filter(m=>m.kind===where.kind&&where.originalMovementId.in.includes(m.originalMovementId)),
        deleteMany:async({where})=>{d.moves=d.moves.filter(m=>!where.id.in.includes(m.id));d.lines=[];},
      },
      inventorySupplierClaim:{findFirst:async()=>d.claims[0]},
      inventoryItem:{findUnique:async()=>d.item,update:async({data})=>Object.assign(d.item,data)},
      inventoryMovementLine:{findMany:async()=>[]},
      inventoryMovementAllocation:{deleteMany:async({where})=>{d.usedLotLinks=d.usedLotLinks.filter(id=>!where.inventoryLotId.in.includes(id));}},
      inventoryLot:{deleteMany:async({where})=>{d.lots=d.lots.filter(id=>!where.id.in.includes(id));}},
      financeOperation:{
        findUnique:async({where})=>where.tenantId_operationId.operationId===financeOperationId?d.payment:null,
        findFirst:async()=>d.relatedPayment,
        delete:async()=>{d.payment=null;},
      },
      fixture:d,
    };
    await callback(tx);
    state=d;
  }};
  return owner;
}
const call=(owner,body=command)=>owner.cancelReceivedPurchaseOrder('tenant','order',body);
const original=fixture();
const initial=original.snapshot(),result=await call(original);
assert.deepEqual(result.order,{...initial.order,status:'formed',receiptMovementId:'',financeOperationId:'',
  paidAt:null,receivedAt:null,supplierInvoiceNumber:''});
assert.equal(result.payment,null);
assert.deepEqual(result.moves,initial.moves.slice(2));
assert.deepEqual(result.item,{...initial.item,containerCount:-1});
assert.deepEqual([result.lines,result.lots,result.usedLotLinks,result.claims],[[],[],[],[]]);
assert.deepEqual((await call(original)).rebuilds,['item']);
const verifiedPrice=fixture(s=>{s.payment.data.purchaseReceiptCheckpoint={receiptMovementId,prices:{item:{before:7,after:10}}};});
assert.equal((await call(verifiedPrice)).item.lastPurchasePrice,7);
for(const [change,body,error] of [
  [s=>s.claims.push({id:'claim'}),command,/возврат/],
  [s=>s.relatedPayment={id:'related'},command,/связанные/],
  [()=>{}, {...command,financeOperationId:'other'},/изменились/],
]){
  const o=fixture(change),before=o.snapshot();
  await assert.rejects(call(o,body),error);
  assert.deepEqual(o.snapshot(),before);
}
const unavailable=fixture(()=>{},true),initialUnavailable=unavailable.snapshot();
await assert.rejects(call(unavailable),/Rebuild rejected/);
assert.deepEqual(unavailable.snapshot(),initialUnavailable);
console.log('PASS: test receipt, payment and linked transfer removed; original order and actual expense remain');
