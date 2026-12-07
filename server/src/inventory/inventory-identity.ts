import { BadRequestException } from '@nestjs/common';
type Pair = { sku: string; barcode: string };
type Card = { sku?: unknown; barcode?: unknown; identifierPairs?: unknown };
const clean = (value: unknown) => String(value ?? '').trim();
const equal = (a: string,b: string) => a.toLocaleUpperCase('ru-RU') === b.toLocaleUpperCase('ru-RU');
const pair = (sku: unknown,barcode: unknown): Pair => ({sku:clean(sku),barcode:clean(barcode)});
const same = (a: Pair,b: Pair) => equal(a.sku,b.sku) && equal(a.barcode,b.barcode);
export function stockIdentifierPairs(item: Card): Pair[] {
  const values = Array.isArray(item.identifierPairs) ? item.identifierPairs : [];
  const result: Pair[] = [];
  for (const raw of [pair(item.sku,item.barcode),...values.map(v=>pair(v?.sku,v?.barcode))])
    if ((raw.sku || raw.barcode) && !result.some(v=>same(v,raw))) result.push(raw);
  return result;
}
export async function assertStockBarcodeAvailable(tx: any,tenantId: string,barcode: unknown,exceptId = '') {
  const value = clean(barcode);
  if (!value) return;
  const items = await tx.inventoryItem.findMany({
    where:{tenantId,archivedAt:null,...(exceptId ? {id:{not:exceptId}} : {})},
    select:{id:true,sku:true,barcode:true,identifierPairs:true},
  });
  if (items.some((item: any)=>item.id !== exceptId &&
      stockIdentifierPairs(item).some(entry=>equal(entry.barcode,value))))
    throw new BadRequestException('Штрихкод уже связан с другой складской позицией.');
}

// Supplier SKU has meaning only within this supplier. A known conflicting
// barcode is never overridden simply because a supplier reused the SKU.
export function sameSupplierArticle(previous: {supplierSku?: unknown; barcode?: unknown}, next: {supplierSku?: unknown; barcode?: unknown}) {
  const oldSku=clean(previous.supplierSku), newSku=clean(next.supplierSku);
  const oldBarcode=clean(previous.barcode), newBarcode=clean(next.barcode);
  if (oldSku && newSku && !equal(oldSku,newSku)) return false;
  if (oldBarcode && newBarcode && !equal(oldBarcode,newBarcode)) return false;
  return !!((oldSku && newSku && equal(oldSku,newSku))
    || (oldBarcode && newBarcode && equal(oldBarcode,newBarcode)));
}
