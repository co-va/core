import test from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {randomUUID} from 'node:crypto';
test('Authenticated stock and independent recipe catalogue preserve real data',async()=>{
 const url=new URL(process.env.DATABASE_URL);
 assert.equal(url.hostname,'127.0.0.1');assert.equal(url.port,'54329');assert.equal(url.pathname,'/book_staging');
 const req=createRequire(new URL('../server/package.json',import.meta.url));
 const get=(file,name)=>req('./dist/'+file+'.js')[name];
 const Prisma=get('prisma.service','PrismaService'),db=new Prisma();
 const Service=get('inventory/inventory.service','InventoryService');
 const Controller=get('inventory/inventory.controller','InventoryController');
 const Docs=get('inventory/inventory-order-export.service','InventoryOrderExportService');
 const Criteria=get('inventory/inventory-criteria.service','InventoryCriteriaService');
 const Recovery=get('inventory/inventory-criteria-recovery.service','InventoryCriteriaRecoveryService');
 const Guard=get('auth/jwt-auth.guard','JwtAuthGuard');
 const {Module}=req('@nestjs/common'),{NestFactory}=req('@nestjs/core'),{JwtModule,JwtService}=req('@nestjs/jwt');
 const inventory=new Service(db,{},{});
 class App{}
 Module({imports:[JwtModule.register({secret:randomUUID()})],controllers:[Controller],
 providers:[Guard,{provide:Prisma,useValue:db},{provide:Service,useValue:inventory},
 {provide:Docs,useValue:{}},{provide:Criteria,useValue:{}},{provide:Recovery,useValue:{}}]})(App);
 const app=await NestFactory.create(App,{logger:false,abortOnError:false});
 try{
 await app.listen(0,'127.0.0.1');const base=await app.getUrl(),jwt=app.get(JwtService);
 const actor=async()=>{const t=await db.tenant.create({data:{name:'recipe fixture'}});return {tenantId:t.id,token:await jwt.signAsync({sub:randomUUID(),tenantId:t.id,role:'OWNER'})};};
 const own=await actor(),other=await actor();
 const item=await db.inventoryItem.create({data:{tenantId:own.tenantId,itemId:'dye',name:'8RB',manufacturer:'CHI',position:1,unit:'г',consumeUnit:'г',referencePrice:1200,packageQuantity:60}});
 await db.inventoryItem.create({data:{tenantId:other.tenantId,itemId:'foreign',name:'Foreign',position:1,unit:'г'}});
 await db.inventoryItem.create({data:{tenantId:own.tenantId,itemId:'archived',name:'Archived',position:2,unit:'г',archivedAt:new Date()}});
 const move=await db.inventoryMovement.create({data:{tenantId:own.tenantId,movementId:'count',kind:'ADJUSTMENT',occurredAt:new Date('2026-12-27T09:00:00Z')}});
 await db.inventoryMovementLine.create({data:{tenantId:own.tenantId,inventoryMovementId:move.id,inventoryItemId:item.id,lineId:'count-1',quantity:45,direction:'IN',unitCost:0,amount:0,actualQuantity:45,expectedQuantity:0,actualContainerCount:1,containerDelta:1}});
 await db.inventoryPurchaseOrder.create({data:{tenantId:own.tenantId,orderId:'parent',supplier:'Supplier'}});
 await db.inventoryPurchaseOrder.create({data:{tenantId:own.tenantId,orderId:'child',parentOrderId:'parent',supplier:'Supplier',deferredDetails:[null,{kind:'unavailable'}]}});
 const call=async (a,suffix='')=>{const response=await fetch(base+'/inventory'+suffix,{headers:{...(a?{Authorization:'Bearer '+a.token}:{})}});return {status:response.status,data:await response.json()};};
 assert.equal((await call(null,'/consumables-catalog')).status,401);
 let result=await call(own);assert.equal(result.status,200,JSON.stringify(result.data));assert.equal(result.data.items[0].balance,45);assert.equal(result.data.orders.length,2);
 result=await call(own,'/consumables-catalog');assert.equal(result.status,200);assert.deepEqual(result.data.items.map(x=>[x.itemId,x.name,x.consumeUnit]),[['dye','8RB','г']]);assert.equal('balance' in result.data.items[0],false);assert.equal('orders' in result.data,false);
 result=await call(own,'/consumables-catalog?pricing=1');assert.equal(result.status,200);assert.equal(result.data.items[0].referencePrice,1200);assert.equal('balance' in result.data.items[0],false);
 assert.deepEqual((await call(other,'/consumables-catalog')).data.items.map(x=>x.itemId),['foreign']);
 assert.equal(await db.inventoryMovement.count({where:{tenantId:own.tenantId}}),1);
 assert.equal(await db.inventoryMovementLine.count({where:{tenantId:own.tenantId}}),1);
 assert.equal(await db.inventoryPurchaseOrder.count({where:{tenantId:own.tenantId}}),2);
 console.log('PASS authenticated 200 stock, factual 45g and history intact, catalogue excludes foreign/archived, pricing read independent, no mutations');
 }finally{await app.close();await db.$disconnect();}
});
