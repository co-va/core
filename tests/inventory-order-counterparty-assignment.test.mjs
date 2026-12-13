import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
const source=readFileSync('server/src/inventory/inventory.service.ts','utf8');
const start=source.indexOf('  async assignPurchaseOrderCounterparty(');
const end=source.indexOf('  async deletePurchaseOrder(',start);
assert.ok(start>=0&&end>start);
const method=source.slice(start,end).replace(/: \{ name: string \}|: Tx\b|: string\b|: unknown\b/g,'');
const Owner=new Function('text','objectValue','BadRequestException','return class Owner {'+method+'}')(v=>String(v??'').trim(),v=>v&&typeof v==='object'?v:{},Error);
const owner=new Owner();
const lines=[{itemId:'original',name:'Историческое название',manufacturer:'Старый производитель',unit:'г',packageSize:60,packages:3,packPrice:100,offerId:'old-offer'}];
const order={tenantId:'tenant',orderId:'existing',status:'formed',supplier:'',note:'Сохранить',lines};
const companies=[{tenantId:'tenant',id:'ingeocom',name:'Ingeocom',archivedAt:null},{tenantId:'other',id:'foreign',name:'Foreign',archivedAt:null}];
let writes=0;
owner.prisma={$transaction:async fn=>fn({
  inventoryCounterparty:{findFirst:async({where})=>companies.find(c=>Object.entries(where).every(([k,v])=>c[k]===v)),findMany:async({where})=>companies.filter(c=>Object.entries(where).every(([k,v])=>c[k]===v))},
  inventoryPurchaseOrder:{updateMany:async({where,data})=>{assert.deepEqual(Object.keys(data),['supplier']);if(!Object.entries(where).every(([k,v])=>order[k]===v))return {count:0};Object.assign(order,data);writes++;return {count:1};}}
})};
owner.snapshot=async()=>structuredClone(order);
const before=structuredClone(order);
const result=await owner.assignPurchaseOrderCounterparty('tenant','existing',{counterpartyId:'ingeocom'});
assert.deepEqual(result,{...before,supplier:'Ingeocom'});
assert.strictEqual(order.lines,lines);
assert.equal(writes,1);
await assert.rejects(()=>owner.assignPurchaseOrderCounterparty('tenant','existing',{counterpartyId:'foreign'}));
await assert.rejects(()=>owner.assignPurchaseOrderCounterparty('other','existing',{counterpartyId:'foreign'}));
companies.push({tenantId:'tenant',id:'duplicate',name:' ingeocom ',archivedAt:null});
await assert.rejects(()=>owner.assignPurchaseOrderCounterparty('tenant','existing',{counterpartyId:'ingeocom'}));
companies.pop();
order.status='paid';
await assert.rejects(()=>owner.assignPurchaseOrderCounterparty('tenant','existing',{counterpartyId:'ingeocom'}));
assert.equal(writes,1);
assert.deepEqual(order.lines,before.lines);
console.log('PASS: assign only counterparty, preserve historical lines, tenant isolation, duplicate name, paid guard');
await import('./inventory-order-metadata.test.mjs');
