import 'reflect-metadata';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';

const require = createRequire(import.meta.url);
const { PrismaClient } = require('@prisma/client');
const { Module } = require('@nestjs/common');
const { NestFactory } = require('@nestjs/core');
const { JwtService } = require('@nestjs/jwt');
const ExcelJS = require('exceljs');
const { PrismaService } = require('../dist/prisma.service.js');
const { JwtAuthGuard } = require('../dist/auth/jwt-auth.guard.js');
const { InventoryController } = require('../dist/inventory/inventory.controller.js');
const { InventoryService } = require('../dist/inventory/inventory.service.js');
const { InventoryOrderExportService } = require('../dist/inventory/inventory-order-export.service.js');
const { InventoryCriteriaService } = require('../dist/inventory/inventory-criteria.service.js');
const { InventoryCriteriaRecoveryService } = require('../dist/inventory/inventory-criteria-recovery.service.js');
const { createProfessionalBackend } = await import(pathToFileURL(resolve(process.argv[2] || './professional-candidate/backend/server.mjs')).href);

const prisma = new PrismaClient();
const jwt = new JwtService({ secret: 'isolated-paired-export-smoke-' + randomUUID() });
const tenantId = 'export-smoke-' + randomUUID();
const otherTenantId = 'export-smoke-' + randomUUID();
const orderId = 'smoke-order';
const originalOrigin = process.env.PROFESSIONAL_SERVER_ORIGIN;
let core, professional;
let account, otherAccount;
class ExportTestModule {}
Module({
  controllers: [InventoryController],
  providers: [
    { provide: PrismaService, useValue: prisma },
    { provide: JwtService, useValue: jwt },
    JwtAuthGuard,
    { provide: InventoryService, useValue: {} },
    { provide: InventoryCriteriaService, useValue: {} },
    { provide: InventoryCriteriaRecoveryService, useValue: {} },
    { provide: InventoryOrderExportService, useValue: new InventoryOrderExportService(prisma) },
  ],
})(ExportTestModule);

try {
  await prisma.tenant.createMany({data:[{id:tenantId,name:'Paired export fixture'},{id:otherTenantId,name:'Foreign export fixture'}]});
  account = await prisma.platformAccount.create({data:{email:tenantId+'@fixture.invalid',passwordHash:'unused'}});
  otherAccount = await prisma.platformAccount.create({data:{email:otherTenantId+'@fixture.invalid',passwordHash:'unused'}});
  await prisma.membership.createMany({data:[{tenantId,platformAccountId:account.id,role:'OWNER'},{tenantId:otherTenantId,platformAccountId:otherAccount.id,role:'OWNER'}]});
  await prisma.inventoryItem.create({data:{tenantId,itemId:'item',name:'Current name',sku:'CURRENT',unit:'шт.',position:1}});
  await prisma.inventoryPurchaseOrder.create({data:{
    tenantId, orderId, createdAt:new Date('2026-12-06T00:00:00Z'),
    lines:{create:[
      {tenantId,itemId:'item',name:'',sku:'',unit:'шт.',packageSize:1,packages:2,packPrice:100,position:2},
      {tenantId,itemId:'item',name:'Сохранённое название',sku:'A001',unit:'шт.',packageSize:1,packages:5,packPrice:100,position:1},
      {tenantId,itemId:'item',name:'Резервный артикул',sku:null,unit:'шт.',packageSize:1,packages:1,packPrice:100,position:3},
    ]},
  }});
  core = await NestFactory.create(ExportTestModule,{logger:false,abortOnError:false});
  await core.listen(0,'127.0.0.1');
  const coreOrigin = 'http://127.0.0.1:' + core.getHttpServer().address().port;

  professional = createProfessionalBackend({coreOrigin});
  // Reproduce the existing Nginx prefix rewrite; no other Core routes are exposed.
  const [handler] = professional.listeners('request');
  professional.removeAllListeners('request');
  professional.on('request',(req,res)=>{
    if (!req.url.startsWith('/api/professional/inventory/')) {res.writeHead(404).end();return;}
    req.url = req.url.slice('/api/professional'.length);
    return handler(req,res);
  });
  await new Promise((ok,fail)=>{professional.once('error',fail);professional.listen(0,'127.0.0.1',ok);});
  process.env.PROFESSIONAL_SERVER_ORIGIN = 'http://127.0.0.1:' + professional.address().port;
  const auth = {headers:{Authorization:'Bearer '+await jwt.signAsync({sub:account.id,tenantId,role:'OWNER'})}};
  const foreign = {headers:{Authorization:'Bearer '+await jwt.signAsync({sub:otherAccount.id,tenantId:otherTenantId,role:'OWNER'})}};
  const base = coreOrigin+'/inventory/orders/'+orderId;
  assert.equal((await fetch(base+'/export-data')).status,401);
  assert.equal((await fetch(base+'/export/pdf')).status,401);
  assert.equal((await fetch(base+'/export-data',foreign)).status,404);
  assert.equal((await fetch(base+'/export/xlsx',foreign)).status,404);
  assert.equal((await fetch(base+'/export/pdf',{headers:{Authorization:'Bearer invalid'}})).status,401);
  const facts = await fetch(base+'/export-data',auth);
  assert.equal(facts.status,200);
  assert.deepEqual((await facts.json()).lines,[
    {article:'A001',name:'Сохранённое название',packages:5},
    {article:'',name:'',packages:2},
    {article:'CURRENT',name:'Резервный артикул',packages:1},
  ]);
  const x = await fetch(base+'/export/xlsx',auth);
  assert.equal(x.status,200,x.ok?undefined:await x.text());
  assert.equal(x.headers.get('content-type'),'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  assert.match(x.headers.get('content-disposition'),/zakaz_SMOKEORDER\.xlsx/);
  const book = new ExcelJS.Workbook();
  await book.xlsx.load(Buffer.from(await x.arrayBuffer()));
  const sheet = book.getWorksheet('Заказ');
  assert.equal(sheet.columnCount,3);
  assert.deepEqual(sheet.getRow(2).values.slice(1),['A001','Сохранённое название',5]);
  assert.equal(sheet.getCell('A3').value,null);
  assert.equal(sheet.getCell('B3').value,null);
  assert.equal(sheet.getCell('C3').value,2);
  assert.deepEqual(sheet.getRow(4).values.slice(1),['CURRENT','Резервный артикул',1]);
  const pdf = await fetch(base+'/export/pdf',auth);
  assert.equal(pdf.status,200,pdf.ok?undefined:await pdf.text());
  assert.equal(pdf.headers.get('content-type'),'application/pdf');
  assert.equal(Buffer.from(await pdf.arrayBuffer()).subarray(0,5).toString(),'%PDF-');
  assert.equal((await fetch(base+'/export/csv',auth)).status,400);
  assert.equal(await prisma.inventoryPurchaseOrderLine.count({where:{tenantId}}),3);
  console.log('PASS: paired Core PostgreSQL, actual JWT/controller, Professional PDF/XLSX, foreign tenant rejection, persisted order unchanged');
} finally {
  if (professional?.listening) await new Promise(ok=>professional.close(ok));
  if (core) await core.close();
  if (originalOrigin === undefined) delete process.env.PROFESSIONAL_SERVER_ORIGIN; else process.env.PROFESSIONAL_SERVER_ORIGIN=originalOrigin;
  await prisma.inventoryPurchaseOrder.deleteMany({where:{tenantId}});
  await prisma.inventoryItem.deleteMany({where:{tenantId}});
  await prisma.membership.deleteMany({where:{tenantId:{in:[tenantId,otherTenantId]}}});
  await prisma.platformAccount.deleteMany({where:{email:{in:[tenantId+'@fixture.invalid',otherTenantId+'@fixture.invalid']}}});
  await prisma.tenant.deleteMany({where:{id:{in:[tenantId,otherTenantId]}}});
  await prisma.$disconnect();
}
