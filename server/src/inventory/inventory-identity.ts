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
export function linkStockIdentifiers(item: Card,sku: unknown,barcode: unknown) {
  const current = pair(item.sku,item.barcode), added = pair(sku,barcode);
  const identifierPairs = stockIdentifierPairs(item);
  if ((added.sku || added.barcode) && !identifierPairs.some(v=>same(v,added))) identifierPairs.push(added);
  const fill = (!current.sku && !current.barcode)
    || (!current.barcode && !!current.sku && equal(current.sku,added.sku) && !!added.barcode)
    || (!current.sku && !!current.barcode && equal(current.barcode,added.barcode) && !!added.sku);
  return {...(fill ? added : current),identifierPairs};
}
export function selectStockIdentifiers(item: Card,input: Card) {
  const current = pair(item.sku,item.barcode);
  const hasSku = Object.prototype.hasOwnProperty.call(input,'sku');
  const hasBarcode = Object.prototype.hasOwnProperty.call(input,'barcode');
  const sku = hasSku ? clean(input.sku) : current.sku;
  const barcode = hasBarcode ? clean(input.barcode) : current.barcode;
  const values = stockIdentifierPairs(item);
  const exact = values.find(v=>same(v,pair(sku,barcode)));
  let selected = exact || pair(sku,barcode);
  if (!exact && hasSku !== hasBarcode) {
    const changed = hasSku ? 'sku' : 'barcode';
    const value = hasSku ? sku : barcode;
    const matches = value ? values.filter(v=>equal(v[changed],value)) : [];
    if (matches.length > 1) throw new BadRequestException('Выберите точную пару артикула и штрихкода.');
    selected = matches[0] || (hasSku ? pair(sku,'') : pair('',barcode));
  } else if (!exact && hasSku && hasBarcode) {
    if (sku && barcode && values.some(v=>equal(v.sku,sku)) && values.some(v=>equal(v.barcode,barcode)))
      throw new BadRequestException('Артикул и штрихкод относятся к разным парам.');
  }
  return {...selected,identifierPairs:stockIdentifierPairs({...selected,identifierPairs:values})};
}
