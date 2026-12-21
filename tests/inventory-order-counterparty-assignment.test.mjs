import assert from 'node:assert/strict';
import { InventoryService } from '../server/dist/inventory/inventory.service.js';
import {installProfessionalPlannerFixture} from './warehouse-planner-fixture.mjs';
await installProfessionalPlannerFixture();

const lines=[{itemId:'original',name:'Историческое название',manufacturer:'Старый производитель',unit:'г',packageSize:60,packages:3,packPrice:100,offerId:'old-offer'}];
const order={id:'internal-order',tenantId:'tenant',orderId:'existing',status:'formed',supplier:'',note:'Сохранить',lines};
const companies=[{tenantId:'tenant',id:'ingeocom',name:'Ingeocom',archivedAt:null},{tenantId:'other',id:'foreign',name:'Foreign',archivedAt:null}];
let writes=0;
const db={
  $queryRaw:async()=>[],
  inventoryCounterparty:{findFirst:async({where})=>companies.find(c=>Object.entries(where).every(([k,v])=>c[k]===v)),findMany:async({where})=>companies.filter(c=>Object.entries(where).every(([k,v])=>c[k]===v))},
  inventoryPurchaseOrder:{
    findUnique:async({where:{tenantId_orderId:filter}})=>Object.entries(filter).every(([key,value])=>order[key]===value)?order:null,
    update:async({where,data})=>{assert.deepEqual(where,{id:order.id});assert.deepEqual(Object.keys(data),['supplier']);Object.assign(order,data);writes++;return order;},
  }
};
db.$transaction=async fn=>fn(db);
const owner=new InventoryService(db,{},{});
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
