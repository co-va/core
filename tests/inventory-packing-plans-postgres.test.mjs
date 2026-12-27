import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';

test('Packing E: PostgreSQL HTTP CRUD, readiness, tenant isolation, concurrent edits and no stock writes',
 {skip: process.env.PACKING_PLAN_TEST !== 'isolated-postgres',timeout:120_000},async()=>{
 const url=new URL(process.env.DATABASE_URL);
 assert.equal(url.hostname,'127.0.0.1');assert.equal(url.port,'54329');assert.equal(url.pathname,'/book_staging');
 const req=createRequire(new URL('../server/package.json',import.meta.url));
 const get=(file,name)=>req('./dist/'+file+'.js')[name];
 const Prisma=get('prisma.service','PrismaService'),db=new Prisma();
 const Access=get('saas-access/saas-access.service','SaasAccessService'),access=new Access(db);
 const Plans=get('inventory/inventory-packing-plans.service','InventoryPackingPlansService');
 const Controller=get('inventory/inventory-packing-plans.controller','InventoryPackingPlansController');
 const Guard=get('auth/jwt-auth.guard','JwtAuthGuard');
 const {Module}=req('@nestjs/common'),{NestFactory}=req('@nestjs/core'),{JwtModule,JwtService}=req('@nestjs/jwt');
 class App{}
 Module({imports:[JwtModule.register({secret:randomUUID()})],controllers:[Controller],
 providers:[Guard,Plans,{provide:Prisma,useValue:db},{provide:Access,useValue:access}]})(App);
 const app=await NestFactory.create(App,{logger:false,abortOnError:false});
 const tenants=[],accounts=[];
 try{
 await app.listen(0,'127.0.0.1');const base=await app.getUrl(),jwt=app.get(JwtService);
 assert.equal((await db.adminToolReadiness.findUnique({where:{key:'cabinet.inventory.packing'}})).status,'TESTING');
 assert.equal((await db.capability.findUnique({where:{key:'inventory.packing.access'}})).defaultEnabled,false);
 const actor=async owner=>{
 const t=await db.tenant.create({data:{name:'Packing fixture'}});tenants.push(t.id);
 const a=await db.platformAccount.create({data:{email:randomUUID()+'@example.invalid',passwordHash:'fixture'}});accounts.push(a.id);
 await db.membership.create({data:{tenantId:t.id,platformAccountId:a.id,role:'OWNER'}});
 await db.tenantAccess.create({data:{tenantId:t.id,status:'ACTIVE',commercialMode:'LIVE',isOwnerBook:owner}});
 await db.inventoryItem.create({data:{tenantId:t.id,itemId:'dye',name:'8RB',position:1,unit:'г',canSell:false}});
 return {tenantId:t.id,accountId:a.id,token:await jwt.signAsync({sub:a.id,tenantId:t.id,role:'OWNER'})};
 };
 const own=await actor(true),other=await actor(true),regular=await actor(false);
 const call=async (a,method='GET',suffix='',body)=>{
  const response=await fetch(base+'/inventory/packing-plans'+suffix,{method,headers:{Authorization:'Bearer '+a.token,'Content-Type':'application/json'},...(body===undefined?{}:{body:JSON.stringify(body)})});
  return {status:response.status,data:await response.json()};
 };
 const moves=await db.inventoryMovement.count({where:{tenantId:own.tenantId}});
 const recipe={itemId:'dye',quantity:25,unit:'г'};
 const data={name:'Анапа',workplaceId:null,storageLocationId:null,from:'2026-12-29',to:'2027-01-03',
 clients:[{key:'one',personKey:'client',personName:'Клиент',procedureId:'color',procedureName:'Окраска',recipeItems:[recipe,{itemId:'',itemName:'Исторический продукт',quantity:null,unit:''}]}],extras:[recipe],packed:[]};
 assert.equal((await call(regular)).status,403);
 assert.equal((await call(own)).data.plans.length,0);
 assert.equal((await call(own,'POST','',{...data,extras:[{...recipe,itemId:'nonexistent'}]})).status,400);
 assert.equal((await call(own,'POST','',{...data,workplaceId:'foreign'})).status,400);
 assert.equal((await call(own,'POST','',{...data,storageLocationId:'foreign'})).status,400);
 const suppliedId=randomUUID();
 const created=await call(own,'POST','',{...data,id:suppliedId});assert.equal(created.status,201);
 const p=created.data.plan;assert.equal(p.name,data.name);assert.equal(p.clients[0].recipeItems[0].quantity,25);
 assert.equal((await call(own,'POST','',{...data,id:suppliedId})).data.plan.id,p.id);
 assert.equal((await call(own,'POST','',{...data,id:suppliedId,name:'Другой'})).status,409);
 assert.equal(p.clients[0].recipeItems[1].quantity,null);
 assert.equal(p.clients[0].recipeItems[1].itemName,'Исторический продукт');
 assert.equal((await call(other)).data.plans.length,0);
 assert.equal((await call(other,'PUT','/'+p.id,{...data,expectedUpdatedAt:p.updatedAt})).status,404);
 const updated=await call(own,'PUT','/'+p.id,{...data,packed:[recipe],expectedUpdatedAt:p.updatedAt});
 assert.equal(updated.status,200);assert.equal(updated.data.plan.packed[0].quantity,25);assert.notEqual(updated.data.plan.updatedAt,p.updatedAt);
 assert.equal((await call(own,'PUT','/'+p.id,{...data,expectedUpdatedAt:p.updatedAt})).status,409);
 assert.equal((await call(own,'DELETE','/'+p.id,{expectedUpdatedAt:p.updatedAt})).status,409);
 assert.equal((await call(other,'DELETE','/'+p.id,{expectedUpdatedAt:updated.data.plan.updatedAt})).status,404);
 assert.equal((await call(own)).data.plans[0].packed[0].quantity,25);
 const livePlan=await db.inventoryPackingPlan.create({data:{...data,tenantId:regular.tenantId,id:randomUUID()}});
 await db.tenantAccess.update({where:{tenantId:regular.tenantId},data:{commercialMode:'DEMO'}});
 assert.equal((await call(regular,'POST','',data)).status,201);
 assert.equal((await call(regular)).data.plans.length,2);
 await access.requestLive(regular.tenantId,regular.accountId);
 assert.equal(await db.inventoryPackingPlan.count({where:{tenantId:regular.tenantId}}),1);
 assert.equal((await db.inventoryPackingPlan.findFirst({where:{tenantId:regular.tenantId}})).id,livePlan.id);
 assert.equal(await db.inventoryPackingPlan.count({where:{tenantId:own.tenantId}}),1);
 assert.equal(await db.inventoryMovement.count({where:{tenantId:own.tenantId}}),moves);
 assert.equal((await call(own,'DELETE','/'+p.id,{expectedUpdatedAt:updated.data.plan.updatedAt})).status,200);
 assert.equal((await call(own)).data.plans.length,0);
 }finally{
 await app.close();for(const id of tenants)await db.tenant.delete({where:{id}});
 for(const id of accounts)await db.platformAccount.delete({where:{id}});
 await db.$disconnect();
 }
});
