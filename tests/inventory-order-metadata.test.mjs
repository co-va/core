import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';

const source=readFileSync('server/src/inventory/inventory.service.ts','utf8');
const inventoryMethod=(name,next)=>source.slice(source.indexOf('  async '+name+'('),source.indexOf('  async '+next+'('));
const compiled=stripTypeScriptTypes('class PurchaseOrderMetadata {'+
  inventoryMethod('updatePurchaseOrderNote','assignPurchaseOrderCounterparty')+
  inventoryMethod('payPurchaseOrder','receivePurchaseOrder')+'}');
const Owner=new Function('objectValue','text','decimalNumber','BadRequestException','NotFoundException','planProfessionalPurchaseOrder',compiled+'; return PurchaseOrderMetadata;')(
  raw=>raw&&typeof raw==='object'?raw:{},raw=>String(raw??'').trim(),Number,Error,Error,
  async (_kind,{order,command,clock})=>order&&['paid','received'].includes(order.status)?{noop:true}:{noop:false,walletId:command.walletId,walletName:command.walletName,paidAt:command.paidAt||clock,lines:order.lines});
const make=id=>({id,orderId:id,tenantId:'tenant',status:'formed',note:'',supplierInvoiceNumber:'',updatedAt:new Date('2026-12-13T09:00:00Z'),
  lines:[{id:id+'-line',packages:2,packPrice:100,name:'Сохранённое название',offerId:'Такой артикул'}]});
const orders=['paid-with-number','paid-without-number','payment-failed'].map(make);
const get=keys=>orders.find(row=>Object.entries(keys).every(([key,value])=>row[key]===value));
let expenses=0;
const owner=new Owner();
const tx={
  $queryRaw:async()=>[],
  inventoryPurchaseOrder:{
    findUnique:async({where})=>get(where.tenantId_orderId)||null,
    updateMany:async({where,data})=>{const row=get(where);if(row)Object.assign(row,data);return {count:Number(Boolean(row))};},
    update:async({where,data})=>Object.assign(get(where),data,{updatedAt:new Date('2026-12-13T09:10:00Z')}),
  },
};
owner.prisma={$transaction:async fn=>{
  const before=structuredClone(orders);
  try{return await fn(tx);}catch(error){orders.forEach((row,index)=>Object.assign(row,before[index]));throw error;}
}};
owner.finance={recordInventoryPurchaseExpenseInTx:async(_tx,_tenant,id)=>{
  if(id==='payment-failed')throw Error('Payment not recorded');
  expenses++;return {id};
}};
owner.snapshot=async()=>({orders:structuredClone(orders)});
const [first,second,failed]=orders;
const originalLines=first.lines;
await assert.rejects(()=>owner.updatePurchaseOrderNote('other',first.id,{note:'Запрещено',expectedUpdatedAt:first.updatedAt.toISOString()}),/не найден/);
await assert.rejects(()=>owner.updatePurchaseOrderNote('tenant',first.id,{note:'Протухшие данные',expectedUpdatedAt:'2026-12-12T09:00:00Z'}),/изменился/);
const beforeNoteLines=first.lines;
await owner.updatePurchaseOrderNote('tenant',first.id,{note:'  Поставка после 18:00  ',expectedUpdatedAt:first.updatedAt.toISOString()});
assert.equal(first.note,'Поставка после 18:00');
assert.strictEqual(first.lines,beforeNoteLines);
assert.equal(expenses,0);
const args={walletId:'wallet',walletName:'Cash'};
await owner.payPurchaseOrder('tenant',first.id,{...args,supplierInvoiceNumber:'  0007/Б-26  '});
assert.equal(first.supplierInvoiceNumber,'0007/Б-26');
assert.equal(first.note,'Поставка после 18:00');
await owner.payPurchaseOrder('tenant',first.id,{...args,supplierInvoiceNumber:'Новый не должен заменить старый'});
assert.equal(first.supplierInvoiceNumber,'0007/Б-26');
await owner.updatePurchaseOrderNote('tenant',first.id,{note:'',expectedUpdatedAt:first.updatedAt.toISOString()});
assert.equal(first.note,'');
assert.equal(first.supplierInvoiceNumber,'0007/Б-26');
assert.equal(expenses,1,'A note change and a payment retry never create another expense');
await owner.payPurchaseOrder('tenant',second.id,args);
assert.equal(second.supplierInvoiceNumber,'','Invoice number is optional');
assert.equal(second.status,'paid');
await assert.rejects(()=>owner.payPurchaseOrder('tenant',failed.id,{...args,supplierInvoiceNumber:'NO-SAVE'}),/Payment not recorded/);
assert.equal(failed.status,'formed');
assert.equal(failed.supplierInvoiceNumber,'');
assert.match(source,/supplierInvoiceNumber: order\.supplierInvoiceNumber/);
console.log('PASS: invoice identifiers are optional, atomic and independent of note, payment retry and order lines');
