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
const orders=['paid-with-number','paid-without-number','payment-failed','split'].map(make);
const get=keys=>orders.find(row=>Object.entries(keys).every(([key,value])=>row[key]===value));
let expenses=0;
const receivedAllocations=new Map();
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
owner.finance={
  matchesInventoryPurchasePaymentInTx:async(_tx,_tenant,id,rows)=>JSON.stringify(receivedAllocations.get(id))===JSON.stringify(rows),
  recordInventoryPurchaseExpenseInTx:async(_tx,_tenant,id,_wallet,_name,_date,_lines,rows)=>{
    if(id==='payment-failed')throw Error('Payment not recorded');
    if(rows)receivedAllocations.set(id,rows);
    expenses++;return {id};
  },
};
owner.snapshot=async()=>({orders:structuredClone(orders)});
const [first,second,failed,split]=orders;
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

const rows=[{walletId:'cash',walletName:'Наличные',amount:125.05},{walletId:'cashless',walletName:'Карта',amount:74.95}];
const splitArgs={walletId:'cash',walletName:'Наличные',paymentAllocations:rows,expectedUpdatedAt:split.updatedAt.toISOString()};
await assert.rejects(()=>owner.payPurchaseOrder('tenant',split.id,{...splitArgs,expectedUpdatedAt:first.updatedAt.toISOString()}),/изменился/);
assert.equal(split.status,'formed');
await owner.payPurchaseOrder('tenant',split.id,splitArgs);
assert.equal(split.status,'paid');
assert.deepEqual(receivedAllocations.get(split.id),rows);
const afterSplit=expenses;
await owner.payPurchaseOrder('tenant',split.id,splitArgs);
await assert.rejects(()=>owner.payPurchaseOrder('tenant',split.id,{...splitArgs,paymentAllocations:[{...rows[0],amount:200}]}),/другими реквизитами/);
assert.equal(expenses,afterSplit,'Split retry cannot create a second expense');
assert.match(source,/paymentAllocationsSupported: true/);

const financeSource=readFileSync('server/src/finance/finance.service.ts','utf8');
const from=financeSource.indexOf('  private inventoryPurchaseWallets(');
const to=financeSource.indexOf('  async inventoryPurchaseCorrectionAppliedInTx(',from);
const compiledFinance=stripTypeScriptTypes('class PurchaseFinance {'+financeSource.slice(from,to)+'}');
const Finance=new Function('objectValue','arrayValue','text','money','BadRequestException',compiledFinance+';return PurchaseFinance;')(
  raw=>raw&&typeof raw==='object'?raw:{},raw=>Array.isArray(raw)?raw:[],raw=>String(raw??'').trim(),n=>Math.round(Number(n)*100)/100,Error);
const finance=new Finance();
const txFinance={financeArticle:{findFirst:async()=>({articleId:'materials',economicType:'MATERIALS'})}};
finance.ensureDefaultArticles=async()=>{};
finance.prepareManualDocuments=async(_tx,_tenant,command,direction)=>({
  total:200,
  documents:command.allocations.map(row=>({data:row,entries:[{walletId:row.walletId,walletName:row.walletName,
    articleId:command.articleId,direction,amount:row.amount}]})),
});
const operations=[];
finance.createOperationWithEntries=async(_tx,_tenant,operation)=>{operations.push(operation);return operation;};
const post=allocations=>finance.recordInventoryPurchaseExpenseInTx(txFinance,'tenant','split-order','cash','Наличные',new Date(),
  [{name:'Гель',packages:2,packPrice:100}],allocations);
await assert.rejects(()=>post([rows[0]]),/совпадать с итогом/);
await assert.rejects(()=>post([{...rows[0],amount:100},{...rows[0],amount:100}]),/Проверьте кошельки/);
await assert.rejects(()=>post([{...rows[0],amount:125.055},{...rows[1],amount:74.945}]),/Проверьте кошельки/);
assert.equal(operations.length,0);
await post(rows);
assert.equal(operations.length,1);
assert.deepEqual(operations[0].entries.map(row=>[row.walletId,row.amount,row.direction]),[['cash',125.05,'OUT'],['cashless',74.95,'OUT']]);
assert.equal(operations[0].operationId,'inventory-purchase-split-order');
assert.equal(operations[0].data.total,200);
assert.deepEqual(operations[0].data.purchasePaymentAllocations,rows);
await post(undefined);
assert.equal(operations[1].entries[0].amount,200,'Legacy one-wallet request remains compatible');
console.log('PASS: closed purchase allocation, exact wallet ledger sums, legacy payment, and idempotent retry');
