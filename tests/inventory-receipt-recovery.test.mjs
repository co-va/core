import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {stripTypeScriptTypes} from 'node:module';
import {installProfessionalPlannerFixture,planWithProfessionalFixture} from './warehouse-planner-fixture.mjs';

await installProfessionalPlannerFixture();
const source=readFileSync('server/src/inventory/inventory.service.ts','utf8');
const read=(start,end)=>{
  const a=source.indexOf(start),b=source.indexOf(end,a);
  assert.ok(a>=0&&b>a);
  return source.slice(a,b);
};
const methods=read('  private purchaseLineFacts(', '  async deferPurchaseOrder(')
  +read('  async recoverPurchaseOrderReplacement(', '  async receivePurchaseOrder(');
const service=new Function('createHash','randomUUID','BadRequestException','ForbiddenException','objectValue',
  'text','decimalNumber','planProfessionalPurchaseOrder',stripTypeScriptTypes('class Subject {'+methods+'}')+';return new Subject();')(
    createHash,()=> 'test-child',Error,Error,value=>value&&typeof value==='object'?value:{},v=>String(v??'').trim(),Number,planWithProfessionalFixture);
const line={id:'old-line',itemId:'8G',name:'8G',unit:'г',packages:1,packPrice:100,packageSize:85,position:0};
const order={orderId:'origin',status:'received',supplier:'Synthetic',financeOperationId:'payment',receiptMovementId:'receipt',
  id:'db-origin',updatedAt:new Date('2026-12-10T12:00Z'),lines:[line]};
const receipt={movementId:'receipt',kind:'RECEIPT',status:'completed',sourceType:'inventory-purchase-order',sourceId:'origin',
  lines:[{direction:'IN',item:{itemId:'8G'}}]};
const payment={status:'completed',sourceType:'inventory-purchase-order',sourceId:'origin',data:{
  purchaseCorrections:[{id:'one',previousTotal:100,total:100,reason:'Вместо 8C получен 8G'}],
  previousPurchaseOrder:{supplier:'Synthetic',lines:[{...line,itemId:'8C',name:'8C'}]},
  purchaseReceiptCheckpoint:{receiptMovementId:'receipt'},
}};
const catalog=['8G','8C'].map(itemId=>({itemId,name:itemId,unit:'г',packageQuantity:85}));
let child=null, writes=[];
const tx={
  $queryRaw:async()=>[],
  inventoryPurchaseOrder:{findUnique:async({where})=>where.tenantId_parentOrderId?child:order,
    create:async({data})=>{writes.push('child');child={...data,updatedAt:new Date('2026-12-14T09:00Z')};return child;},
    update:async({data})=>{writes.push('receipt facts');Object.assign(order,data);}},
  inventoryPurchaseOrderLine:{update:async({data,where})=>{assert.equal(where.id,line.id);writes.push('source line');Object.assign(line,data);}},
  inventorySupplierClaim:{findFirst:async()=>null},
  inventoryMovement:{findUnique:async()=>receipt},
  financeOperation:{findUnique:async()=>payment},
  inventoryItem:{findMany:async()=>catalog},
};
let role='OWNER';
service.prisma={membership:{findUnique:async()=>({role})},$transaction:async fn=>fn(tx)};
service.snapshot=async()=>({orders:[order,child]});
const args=['test-tenant','origin','owner'];
await assert.rejects(service.recoverPurchaseOrderReplacement(...args,{revision:'changed'},true),/Заказ изменился/);
role='MANAGER';
await assert.rejects(service.recoverPurchaseOrderReplacement(...args,null),/владельцу/);
role='OWNER';
const preview=await service.recoverPurchaseOrderReplacement(...args,null);
assert.deepEqual([preview.missingName,preview.receivedName,preview.packages],['8C','8G',1]);
assert.deepEqual(writes,[]);
const beforeMoneyAndStock=JSON.stringify([payment,receipt]);
const after=await service.recoverPurchaseOrderReplacement(...args,{revision:preview.revision},true);
assert.equal(after.orders[1].parentOrderId,'origin');
assert.equal(after.orders[1].lines.create[0].itemId,'8C');
assert.equal(order.lines[0].itemId,'8C');
assert.equal(order.receiptDetails.actual[0].itemId,'8G');
assert.equal(order.receiptDetails.differences[0].kind,'shortage');
assert.deepEqual(writes,['child','source line','receipt facts']);
assert.equal(JSON.stringify([payment,receipt]),beforeMoneyAndStock);
await assert.rejects(service.recoverPurchaseOrderReplacement(...args,{revision:preview.revision},true),/Нет подходящей/);
assert.equal(writes.length,3);
console.log('PASS: owner-only preview, guarded apply, no repeated child, no writes to receipt movement or payment');
