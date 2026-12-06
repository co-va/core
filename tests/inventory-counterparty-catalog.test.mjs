import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const read = path => readFileSync(path, 'utf8');
const schema = read('server/prisma/schema.prisma');
const migration = read('server/prisma/migrations/20261116220000_inventory_counterparty_catalog/migration.sql');
const exclusionMigration = read('server/prisma/migrations/20261118093000_inventory_catalog_exclusion/migration.sql');
const optionalUnitsMigration = read('server/prisma/migrations/20261120090000_inventory_supplier_offer_optional_units/migration.sql');
const controller = read('server/src/inventory/inventory-counterparty.controller.ts');
const service = read('server/src/inventory/inventory-counterparty.service.ts');
const admin = read('admin/commercial-catalog.js');
const readiness = read('server/src/saas-access/readiness-policy.ts');
const catalog = read('server/src/tenant-invitation/tenant-invitation.service.ts');
const inventory = read('server/src/inventory/inventory.service.ts');
for (const model of ['InventoryCounterparty', 'InventoryCounterpartyPriceList', 'InventoryCounterpartyCatalogItem']) {
  assert.ok(schema.includes('model ' + model + ' {'), 'Missing model ' + model);
  assert.ok(migration.includes('CREATE TABLE "' + model + '"'), 'Missing table ' + model);
}
assert.doesNotMatch(migration, /DROP TABLE|TRUNCATE|DELETE FROM/i);
assert.match(schema, /model InventoryCounterpartyCatalogItem \{[\s\S]*?excludedAt DateTime\?/);
assert.match(exclusionMigration, /ADD COLUMN "excludedAt"/);
assert.doesNotMatch(exclusionMigration, /DELETE FROM|DROP TABLE|TRUNCATE/i);
assert.match(migration, /ALTER TABLE "InventorySupplierOffer" ADD COLUMN "counterpartyId"/);
assert.match(admin, /cabinet\.inventory\.counterparties/);
assert.match(readiness, /'cabinet\.inventory\.counterparties': \['inventory\.counterparties\.access'\]/);
assert.match(catalog, /'inventory\.counterparties\.access'/);
assert.match(inventory, /catalogItemId: offer\.catalogItemId/);
for (const route of ["@Get('template/xlsx')","@Post(':id/pricelists/preview')","@Post(':id/pricelists')","@Get(':id/pricelists/:listId/download')","@Get(':id/catalog')","@Post(':id/catalog/selection')","@Post(':id/catalog/:rowId/link')","@Post(':id/link-item')"]) {
  assert.ok(controller.includes(route), 'Missing route ' + route);
}
assert.match(service, /ExcelJS\.Workbook/);
assert.match(service, /parseExcel\(file\.buffer\)/);
assert.match(service, /parsePdf\(file\.buffer\)/);
assert.match(service, /sheet\.getRow\(n\)/);
assert.match(service, /MAX_ROWS = 10000/);
assert.match(service, /format === 'pdf'/);
assert.match(service, /NEEDS_TEMPLATE/);
assert.match(service, /sourceFile: Uint8Array\.from\(file\.buffer\)/);
assert.match(service, /async setExcluded\(/);
assert.match(service, /excludedAt: excluded \? \{ not: null \} : null/);
assert.match(service, /this\.excludedFromPrevious\(prior, parsed\.rows\)/);
assert.match(service, /async linkCompany\(/);
assert.match(service, /async link\(/);
assert.match(service, /this\.access\.resolveCapability\(tenantId, 'inventory\.counterparties\.access'\)/);
assert.doesNotMatch(service, /inventoryMovement\.(create|update|delete)/);
assert.match(optionalUnitsMigration, /ALTER COLUMN "unitsPerOffer" DROP NOT NULL/);
assert.match(schema, /unitsPerOffer\s+Decimal\?/);
assert.match(service, /const size = explicit \?\?/);
assert.doesNotMatch(service, /Укажите unitsPerOffer для безопасной привязки/);
assert.match(service, /catalogItemId: row\.id/);
console.log('PASS: independent supplier catalog, permissions, PDF/Excel/template, import and links');

const shortNameMigration = read('server/prisma/migrations/20261204120000_inventory_catalog_short_name/migration.sql');
assert.match(schema, /model InventoryCounterpartyCatalogItem \{[\s\S]*?shortName String @default\(""\)/);
assert.match(shortNameMigration, /ADD COLUMN "shortName" TEXT NOT NULL DEFAULT ''/);
assert.doesNotMatch(shortNameMigration, /DROP|DELETE|TRUNCATE/i);
assert.match(service, /name: 300, shortName: 300/);
assert.match(service, /new Set\(\['name','shortName','manufacturer'/);
// Execute the actual validation method without a database; independent patches
// must not require or generate other fields.
const patchSource = service.slice(service.indexOf('  private catalogRowChanges('), service.indexOf('  async editCatalogRow(')).replace('private catalogRowChanges(input: Record<string, unknown>)', 'catalogRowChanges(input)').replaceAll('Record<string, any>', 'Object').replaceAll(': Object', '').replace('fields: Record<string, number>', 'fields');
const Validator = new Function('plain','BadRequestException','return class {' + patchSource + '}')(value => String(value ?? '').trim(), Error);
const validator = new Validator();
assert.deepEqual(validator.catalogRowChanges({shortName:'Кр-1N'}), {shortName:'Кр-1N'});
assert.deepEqual(validator.catalogRowChanges({unit:'шт.'}), {unit:'шт.'});
assert.deepEqual(validator.catalogRowChanges({packageQuantity:2}), {packageQuantity:2});
assert.deepEqual(validator.catalogRowChanges({shortName:''}), {shortName:''});
assert.deepEqual(validator.catalogRowChanges({supplierAvailable:true}),{supplierAvailable:true});
assert.deepEqual(validator.catalogRowChanges({supplierAvailable:false}),{supplierAvailable:false});
assert.throws(()=>validator.catalogRowChanges({supplierAvailable:'false'}),/логическим/);
console.log('PASS: independent catalog fields without creating stock cards');

 // Regression: two catalog rows of the same supplier can link to one stock
 // identity without changing the existing primary or duplicating the exact row.
const identitySource = read('server/src/inventory/inventory-identity.ts');
const identityJs = identitySource.replace(/^import[^\n]+\n/,'').replace(/^type[^\n]+\n/gm,'')
  .replaceAll('export function ','function ').replaceAll('export async function ','async function ').replaceAll(': unknown','').replaceAll(': string','').replaceAll(': any','').replaceAll(': {supplierSku?; barcode?}','')
  .replaceAll(': Pair[]','').replaceAll(': Pair','').replaceAll(': Card','');
const identity = new Function('BadRequestException',identityJs + '\nreturn {stockIdentifierPairs,linkStockIdentifiers,selectStockIdentifiers,assertStockBarcodeAvailable,sameSupplierArticle}')(Error);
const linkMethod = service.slice(service.indexOf('  async link(tenantId: string'),service.lastIndexOf('\n}'))
  .replace(/private async /g,'async ')
  .replace(/:\s*Record<string, unknown>|\?:\s*number|\?:\s*string|:\s*(string|unknown|any)\b/g,'')
  .replaceAll('const result=[]','const result=[]');
let offerSequence = 0;
const LinkOwner = new Function('plain','BadRequestException','NotFoundException','randomUUID','effectiveSupplierOfferPrice','linkStockIdentifiers','assertStockBarcodeAvailable','stockIdentifierPairs','catalogDateOrder',
  'return class {' + linkMethod + '}')(value => String(value ?? '').trim(), Error, Error, () => 'offer-' + (++offerSequence), value => value.listPrice,identity.linkStockIdentifiers,identity.assertStockBarcodeAvailable,identity.stockIdentifierPairs,[{effectiveFrom:'desc'},{revision:'desc'}]);
const linkOwner = new LinkOwner();
linkOwner.latestCatalogInTx=async()=>({id:'list'});
linkOwner.requireAccess = async () => {};
linkOwner.company = async () => ({name:'Ingeacom',discountPercent:null});
linkOwner.appliedDiscount = () => null;
const stock = [{id:'db-10G',itemId:'10G',code:'CHI-10G',unit:'г',primaryOfferId:null}, {id:'db-other',itemId:'other',code:'5 Volt',unit:'г',primaryOfferId:null}];
const supplierRows = [{id:'old',supplierSku:'A',barcode:'01',name:'10G old',unit:'г',packageQuantity:60,listPrice:500,discountPercent:null,actualPrice:null},
  {id:'new',supplierSku:'B',barcode:'02',name:'10G new',unit:'г',packageQuantity:60,listPrice:550,discountPercent:null,actualPrice:null}];
const offers = [];
const matchesWhere = (row, where) => Object.entries(where).every(([key,value]) => key === 'OR' ? value.some(part => matchesWhere(row,part)) : value && typeof value==='object' && 'not' in value ? (row[key]??null)!==value.not : row[key] === value);
const linkTx = {
  $queryRaw: async () => [],
  inventoryCounterpartyPriceList: {findFirst:async () => ({id:'list'})},
  inventoryCounterpartyCatalogItem: {findFirst:async ({where}) => supplierRows.find(row => row.id === where.id),
    findMany:async ({where})=>supplierRows.filter(row=>!where.id?.in || where.id.in.includes(row.id))},
  inventoryItem: {
    findFirst:async ({where}) => stock.find(row => where.code ? row.code === where.code : where.id ? row.id === where.id : row.itemId === where.itemId),
    findMany:async ()=>stock.filter(row=>!row.archivedAt),
    update:async ({where,data}) => Object.assign(stock.find(row => row.id === where.id),data),
  },
  inventorySupplierOffer: {
    findFirst:async ({where}) => offers.find(row => matchesWhere(row,where)),
    findMany:async ({where,take}) => offers.filter(row => matchesWhere(row,where)).slice(0,take??offers.length),
    create:async ({data}) => offers.push({id:data.offerId,isActive:true,...data}),
    update:async ({where,data}) => Object.assign(offers.find(row => row.id === where.id),data),
    updateMany:async ({where,data})=>{const {item,...filter}=where;const targets=offers.filter(o=>matchesWhere(o,filter)&&(!item||stock.some(s=>s.id===o.inventoryItemId&&s.archivedAt)));targets.forEach(o=>Object.assign(o,data));return {count:targets.length};},
  },
};
linkOwner.prisma = {$transaction:async fn => fn(linkTx)};
const firstLink = await linkOwner.link('tenant','supplier','old','10G');
const alternateLink = await linkOwner.link('tenant','supplier','new','',undefined,'CHI-10G');
const repeatedLink = await linkOwner.link('tenant','supplier','new','10G');
assert.equal(offers.length,2);
assert.notEqual(firstLink.offerId,alternateLink.offerId);
assert.equal(repeatedLink.offerId,alternateLink.offerId);
assert.equal(stock[0].primaryOfferId,firstLink.offerId);
assert.equal(stock[0].referencePrice,500);
assert.equal(offers[1].listPrice,550);
await assert.rejects(() => linkOwner.link('tenant','supplier','new','other'), /другой карточкой/);
console.log('PASS: independent catalog offers, stable primary, idempotent link, cross-item conflict');

assert.equal(stock[0].identifierPairs.length,2);
assert.equal(identity.selectStockIdentifiers(stock[0],{barcode:'02'}).sku,'B');
assert.equal(identity.selectStockIdentifiers(stock[0],{sku:'B'}).barcode,'02');
assert.throws(()=>identity.selectStockIdentifiers(stock[0],{sku:'A',barcode:'02'}));
assert.equal(alternateLink.code,'CHI-10G');
console.log('PASS: code linkage and synchronized identifier pairs');

assert.equal(identity.sameSupplierArticle({supplierSku:'A',barcode:'01'},{supplierSku:'A',barcode:'02'}),false);
assert.equal(identity.sameSupplierArticle({supplierSku:'A',barcode:'01'},{supplierSku:'A',barcode:'01'}),true);
assert.equal(identity.sameSupplierArticle({supplierSku:'A'},{supplierSku:'A',barcode:'01'}),true);
await assert.rejects(()=>identity.assertStockBarcodeAvailable(linkTx,'tenant','02','db-other'), /другой складской/);
console.log('PASS: cross-card historical barcode conflict and compatible catalog pair');

const batch=await linkOwner.linkCatalogCodes('tenant','supplier',{links:[{rowId:'old',code:'CHI-10G'},{rowId:'new',code:'CHI-10G'}]});
assert.equal(batch.links.length,2);
assert.equal(offers.length,2);
console.log('PASS: batch code links reuse existing supplier offers');
const corrected=await linkOwner.linkCatalogCodes('tenant','supplier',{links:[{rowId:'new',code:'5 Volt'}]});
assert.equal(corrected.links[0].itemId,'other');
assert.equal(offers.find(o=>o.offerId===alternateLink.offerId).isActive,false);
assert.equal(stock[0].identifierPairs.some(p=>p.barcode==='02'),false);
assert.equal(stock[0].identifierPairs.some(p=>p.barcode==='01'),true);
assert.equal(stock[1].barcode,'02');
assert.equal((await linkOwner.linkCatalogCodes('tenant','supplier',{links:[{rowId:'new',code:'5 Volt'}]})).links[0].offerId,corrected.links[0].offerId);
console.log('PASS: corrected code retains old offer history, other pairs and idempotence');
const oldOffer=offers.find(o=>o.offerId===corrected.links[0].offerId);
stock[1].archivedAt=new Date(); // Existing production data before this fix.
const replacement={id:'replacement-db',itemId:'replacement',code:'NEW',unit:'г',primaryOfferId:null};
stock.push(replacement);
const restored=await linkOwner.link('tenant','supplier','new','replacement');
assert.equal(restored.itemId,'replacement');
assert.equal(oldOffer.isActive,false);
assert.equal(oldOffer.inventoryItemId,'db-other');
assert.equal(replacement.barcode,'02');
assert.notEqual(restored.offerId,oldOffer.offerId);
assert.equal((await linkOwner.link('tenant','supplier','new','replacement')).offerId,restored.offerId);
replacement.archivedAt=new Date();
const restoredByCode={id:'replacement-db-2',itemId:'replacement-2',code:'NEW2',unit:'г',primaryOfferId:null};
stock.push(restoredByCode);
const again=await linkOwner.linkCatalogCodes('tenant','supplier',{links:[{rowId:'new',code:'NEW2'}]});
assert.equal(again.links[0].itemId,'replacement-2');
assert.equal(offers.find(o=>o.offerId===restored.offerId).isActive,false);
assert.equal(offers.filter(o=>o.catalogItemId==='new'&&o.isActive).length,1);
console.log('PASS: repeated archive and catalog add retires stale offers without changing history');

const manualSource=inventory.slice(inventory.indexOf('  private async manualInventoryCode('),inventory.indexOf('  private inventoryPosition('))
  .replace('private async','async').replace(/:\s*(Tx|string|unknown)\b/g,'');
const ManualCode=new Function('BadRequestException','return class {'+manualSource+'}')(Error);
const manual=new ManualCode();
const codes=[{id:'one',tenantId:'tenant',code:'CHI-10G'},{id:'two',tenantId:'other',code:'005'}];
const codeDb={inventoryItem:{findFirst:async({where})=>codes.find(row=>row.tenantId===where.tenantId&&row.code===where.code&&row.id!==where.id?.not)}};
assert.equal(await manual.manualInventoryCode(codeDb,'tenant',undefined),null);
assert.equal(await manual.manualInventoryCode(codeDb,'tenant','  '),null);
assert.equal(await manual.manualInventoryCode(codeDb,'tenant',' 005 '),'005');
assert.equal(await manual.manualInventoryCode(codeDb,'tenant','Краска 10G'),'Краска 10G');
assert.equal(await manual.manualInventoryCode(codeDb,'tenant','CHI-10G','one'),'CHI-10G');
await assert.rejects(()=>manual.manualInventoryCode(codeDb,'tenant','CHI-10G','other'),/уже присвоен/);
assert.match(schema,/code\s+String\?/);
assert.doesNotMatch(schema,/code\s+String\s+@default\(dbgenerated/);
assert.match(inventory,/code=await this\.manualInventoryCode\(tx,tenantId,source\.code\)/);
assert.match(inventory,/data\.code=await this\.manualInventoryCode\(owner,tenantId,source\.code,current\.id\)/);
console.log('PASS: optional personal codes, exact leading zeros and text, tenant uniqueness');
