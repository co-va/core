import 'reflect-metadata';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {randomUUID,randomBytes} from 'node:crypto';
import {pathToFileURL} from 'node:url';
import {resolve} from 'node:path';
const require=createRequire(import.meta.url);
const {PrismaClient}=require('@prisma/client');
const {Module}=require('@nestjs/common');
const {NestFactory}=require('@nestjs/core');
const {JwtService}=require('@nestjs/jwt');
const {PrismaService}=require('../dist/prisma.service.js');
const {JwtAuthGuard}=require('../dist/auth/jwt-auth.guard.js');
const {WarehouseStorageService}=require('../dist/warehouse-storage/warehouse-storage.service.js');
const {WarehouseStorageController}=require('../dist/warehouse-storage/warehouse-storage.controller.js');
const {startProfessionalBackend}=await import(pathToFileURL(resolve('./professional-candidate/backend/server.mjs')).href);
const prisma=new PrismaClient();
const jwt=new JwtService({secret:randomBytes(32).toString('hex')});
const key=randomBytes(32).toString('hex');
process.env.WAREHOUSE_STORAGE_ENABLED='1';
process.env.WAREHOUSE_STORAGE_KEY=key;
const tenantId='warehouse-smoke-'+randomUUID(), foreignId='warehouse-smoke-'+randomUUID();
const itemId='11N';
const triggerNames=['inventory_card_unit_cost','inventory_card_cost_period','inventory_offer_unit_cost','inventory_materialized_record_cost','inventory_record_date_cost'];
let core,professional,fixtureCreated=false,disabled=[];
class TestModule {}
Module({controllers:[WarehouseStorageController],providers:[
  {provide:PrismaService,useValue:prisma},{provide:JwtService,useValue:jwt},JwtAuthGuard,WarehouseStorageService,
]})(TestModule);
try {
  assert.equal(process.env.WAREHOUSE_ISOLATED_TEST,'1','Never run against a deployed database');
  const db=await prisma.$queryRawUnsafe("SELECT current_database() AS name");
  assert.equal(db[0].name,'book_staging');
  await prisma.tenant.createMany({data:[{id:tenantId,name:'Warehouse fixture'},{id:foreignId,name:'Foreign fixture'}]});
  fixtureCreated=true;
  const owner=await prisma.platformAccount.create({data:{email:tenantId+'@fixture.invalid',passwordHash:'unused'}});
  const stranger=await prisma.platformAccount.create({data:{email:foreignId+'@fixture.invalid',passwordHash:'unused'}});
  await prisma.membership.createMany({data:[{tenantId,platformAccountId:owner.id,role:'OWNER'},{tenantId:foreignId,platformAccountId:stranger.id,role:'OWNER'}]});
  await prisma.tenantAccess.createMany({data:[{tenantId,status:'ACTIVE'},{tenantId:foreignId,status:'ACTIVE'}]});
  const item=await prisma.inventoryItem.create({data:{tenantId,itemId,name:'11N',unit:'г',receiptUnit:'шт.',consumeUnit:'г',grossWeight:107,tareWeight:20,packageQuantity:1,referencePrice:1075.25,position:1}});
  core=await NestFactory.create(TestModule,{logger:false,abortOnError:false});
  await core.listen(0,'127.0.0.1');
  const coreOrigin='http://127.0.0.1:'+core.getHttpServer().address().port;
  professional=await startProfessionalBackend({port:0,coreOrigin,serviceKey:key});
  const origin='http://127.0.0.1:'+professional.address().port;
  const ownerToken=await jwt.signAsync({sub:owner.id,tenantId,role:'OWNER'});
  const foreignToken=await jwt.signAsync({sub:stranger.id,tenantId:foreignId,role:'OWNER'});
  const headers={Authorization:'Bearer '+ownerToken,'Content-Type':'application/json'};
  const directHeaders={...headers,'X-VA-Warehouse-Service-Key':key};
  const url=origin+'/inventory/items/'+itemId+'/unit-rules', direct=coreOrigin+'/warehouse-storage/items/'+itemId;
  assert.equal((await fetch(direct,{headers})).status,403);
  assert.equal((await fetch(url)).status,401);
  assert.equal((await fetch(url,{headers:{Authorization:'Bearer '+foreignToken}})).status,404);
  const old=await(await fetch(direct,{headers:directHeaders})).json();
  const blocked=await fetch(direct,{method:'PUT',headers:directHeaders,body:JSON.stringify({expectedVersion:old.version,patch:{grossWeight:107},periods:[],baseUnitPrice:1})});
  assert.equal(blocked.status,503,'Refuse writes while legacy trigger is active');

  // Only the disposable PostgreSQL instance may temporarily disable writers.
  const allowedTables=new Set(['InventoryItem','InventorySupplierOffer','InventoryUnitCostPeriod','BusinessRecord']);
  const rows=await prisma.$queryRawUnsafe("SELECT c.relname::text AS table,t.tgname::text AS name FROM pg_trigger t JOIN pg_class c ON c.oid=t.tgrelid WHERE NOT t.tgisinternal AND t.tgenabled <> 'D' AND t.tgname::text=ANY($1::text[])",triggerNames);
  assert.ok(rows.length>0);
  for(const row of rows){
    assert.ok(allowedTables.has(row.table)&&triggerNames.includes(row.name));
    await prisma.$executeRawUnsafe('ALTER TABLE "'+row.table+'" DISABLE TRIGGER "'+row.name+'"');
    disabled.push(row);
  }
  const today=new Date().toISOString().slice(0,10);
  await prisma.inventoryUnitCostPeriod.deleteMany({where:{tenantId,inventoryItemId:item.id}});
  await prisma.inventoryUnitCostPeriod.createMany({data:[
    {tenantId,inventoryItemId:item.id,effectiveFrom:new Date('2012-01-01T00:00:00Z'),unitCost:8},
    {tenantId,inventoryItemId:item.id,effectiveFrom:new Date(today+'T00:00:00Z'),unitCost:1075.25},
  ]});
  await prisma.inventoryItem.update({where:{id:item.id},data:{baseUnitPrice:1075.25}});
  const before=await(await fetch(url,{headers})).json();
  assert.equal(before.unitCost,1075.25);
  assert.equal(before.expected.stockUnitCost,12.3592);
  assert.equal(before.units.netWeight,87);
  const update=await fetch(url,{method:'PUT',headers,body:JSON.stringify({expectedVersion:before.version,patch:{grossWeight:107,tareWeight:20}})});
  assert.equal(update.status,200,update.ok?undefined:await update.text());
  const after=await update.json();
  assert.equal(after.unitCost,12.3592);
  assert.equal(after.consumeUnitPrice,12.3592);
  assert.equal(after.periods[0].unitCost,8);
  assert.equal(after.periods.at(-1).unitCost,12.3592);
  const persisted=await prisma.inventoryItem.findUnique({where:{id:item.id}});
  assert.equal(Number(persisted.baseUnitPrice),12.3592);
  assert.equal(Number(persisted.grossWeight),107);
  const rates=await prisma.inventoryUnitCostPeriod.findMany({where:{tenantId,inventoryItemId:item.id},orderBy:{effectiveFrom:'asc'}});
  assert.deepEqual(rates.map(x=>Number(x.unitCost)),[8,12.3592]);
  assert.equal((await fetch(url,{method:'PUT',headers,body:JSON.stringify({expectedVersion:before.version,patch:{grossWeight:108}})})).status,409);
  assert.equal((await fetch(direct,{method:'PUT',headers:directHeaders,body:JSON.stringify({expectedVersion:after.version,patch:{tenantId:foreignId},periods:[],baseUnitPrice:1})})).status,400);
  const invalid=await fetch(direct,{method:'PUT',headers:directHeaders,body:JSON.stringify({expectedVersion:after.version,patch:{grossWeight:108},periods:[{effectiveFrom:today,unitCost:1,catalogId:'not-owned'}],baseUnitPrice:1})});
  assert.equal(invalid.status,400);
  assert.equal(Number((await prisma.inventoryItem.findUnique({where:{id:item.id}})).grossWeight),107,'Rejected write is atomic');
  const empty=await fetch(url,{method:'PUT',headers,body:JSON.stringify({expectedVersion:after.version,patch:{referencePrice:null}})});
  assert.equal(empty.status,200,empty.ok?undefined:await empty.text());
  assert.equal((await empty.json()).unitCost,null);
  assert.equal((await prisma.inventoryItem.findUnique({where:{id:item.id}})).baseUnitPrice,null);
  assert.equal(Number((await prisma.inventoryUnitCostPeriod.findFirst({where:{tenantId,inventoryItemId:item.id,effectiveFrom:new Date('2012-01-01T00:00:00Z')}})).unitCost),8);
  console.log('PASS: isolated real PostgreSQL, actual Core auth/storage API, Professional calculation and atomic writes, no second trigger, history intact, zero/unknown and foreign/stale rejection');
}finally{
  if(professional?.listening)await new Promise(r=>professional.close(r));
  if(core)await core.close();
  if(fixtureCreated){
    await prisma.inventoryUnitCostPeriod.deleteMany({where:{tenantId}});
    await prisma.inventoryItem.deleteMany({where:{tenantId}});
    await prisma.tenantAccess.deleteMany({where:{tenantId:{in:[tenantId,foreignId]}}});
    await prisma.membership.deleteMany({where:{tenantId:{in:[tenantId,foreignId]}}});
    await prisma.platformAccount.deleteMany({where:{email:{in:[tenantId+'@fixture.invalid',foreignId+'@fixture.invalid']}}});
    await prisma.tenant.deleteMany({where:{id:{in:[tenantId,foreignId]}}});
  }
  for(const row of disabled)await prisma.$executeRawUnsafe('ALTER TABLE "'+row.table+'" ENABLE TRIGGER "'+row.name+'"');
  await prisma.$disconnect();
}
