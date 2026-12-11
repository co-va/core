import { BadRequestException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { createHash, randomUUID } from 'node:crypto';
import ExcelJS from 'exceljs';
import { PrismaService } from '../prisma.service';
import { SaasAccessService } from '../saas-access/saas-access.service';
import { effectiveSupplierOfferPrice } from './inventory-pricing';
import { assertStockBarcodeAvailable, stockIdentifierPairs, linkStockIdentifiers, sameSupplierArticle } from './inventory-identity';

export type SupplierFile = { originalname: string; buffer: Buffer; size: number };
type Row = {
  position: number; supplierSku: string; name: string; manufacturer: string;
  brand: string; category: string; supplierNote: string; sourceSheet: string; sourceRow: number | null;
  supplierAvailable: boolean | null; barcode: string; unit: string; packageQuantity: number | null;
  listPrice: number | null; retailPrice: number | null; suggestedOrderQuantity: number | null;
  actualPrice: number | null; discountPercent: number | null;
};
type Parsed = { format: 'xlsx' | 'pdf'; status: 'READY' | 'NEEDS_TEMPLATE'; rows: Row[]; errors: string[]; terms?: string; supplierName?: string };

const MAX_FILE = 8 * 1024 * 1024;
const MAX_ROWS = 10000;
const COLUMNS = [
  'supplierSku','name','manufacturer','brand','category','supplierNote',
  'supplierAvailable','listPrice','retailPrice','actualPrice','discountPercent',
  'unit','packageQuantity','barcode','suggestedOrderQuantity',
] as const;
type Column = typeof COLUMNS[number];
const HEADERS: Record<Column, string[]> = {
  supplierSku: ['артикул','артикул поставщика','код товара','код продукта','sku','article','item code'],
  name: ['наименование','наименование товара','название','название товара','номенклатура','товар','продукт','product','description','name'],
  manufacturer: ['производитель','manufacturer'],
  brand: ['бренд','марка','brand'],
  category: ['категория','группа','раздел','category'],
  supplierNote: ['комментарии','комментарий','примечание','описание','новинка','note'],
  supplierAvailable: ['есть нет на складе','наличие у поставщика','наличие','доступность','есть нет','availability','in stock'],
  listPrice: ['цена','прайс','прайсовая цена','цена прайс','цена руб','цена бцо','бцо','оптовая цена','base price','wholesale','price','list price'],
  retailPrice: ['ррц','цена ррц','розничная цена','рекомендованная розничная цена','retail price','msrp'],
  actualPrice: ['цена закупки','цена со скидкой','фактическая цена','закупочная цена','purchase price'],
  discountPercent: ['скидка','скидка %','discount','discount %'],
  unit: ['единица','ед изм','единица измерения','ед','unit'],
  packageQuantity: ['в упаковке','количество в упаковке','номинал','фасовка','упаковка','package quantity'],
  barcode: ['штрихкод','штрих код','ean','barcode'],
  suggestedOrderQuantity: ['кол во штук','количество заказа','количество штук','количество','qty','order quantity'],
};
const XLSX_MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

function plain(value: unknown): string {
  if (value == null) return '';
  if (typeof value === 'object') {
    const o = value as Record<string, unknown>;
    if (o.result != null) return plain(o.result);
    if (o.text != null) return plain(o.text);
    if (Array.isArray(o.richText)) return o.richText.map((p) => plain(p)).join('');
    return '';
  }
  return String(value).trim();
}
function catalogEffectiveDate(value: unknown): Date {
  const today = new Date().toISOString().slice(0,10);
  const day = plain(value);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) throw new BadRequestException('Укажите дату начала действия каталога.');
  const result = new Date(day + 'T00:00:00.000Z');
  if (!Number.isFinite(result.getTime()) || result.toISOString().slice(0,10)!==day || day>today)
    throw new BadRequestException('Некорректная дата начала действия каталога.');
  return result;
}
// Compare the actual pricing facts, not file hashes or availability.
function catalogPriceChanged(previous: {listPrice?:unknown;actualPrice?:unknown;discountPercent?:unknown}, next: Row) {
  const numeric=(value:unknown)=>value==null?null:Number(value);
  return numeric(previous.listPrice)!==numeric(next.listPrice)
    || numeric(previous.discountPercent)!==numeric(next.discountPercent)
    || (next.actualPrice!=null&&numeric(previous.actualPrice)!==numeric(next.actualPrice));
}
function catalogArticleIndex<T extends {supplierSku?:unknown;barcode?:unknown}>(rows:T[]) {
  const norm=(value:unknown)=>plain(value).toLocaleUpperCase('ru-RU');
  const bySku=new Map<string,T[]>(),byBarcode=new Map<string,T[]>();
  for(const row of rows)for(const [value,index] of [[norm(row.supplierSku),bySku],[norm(row.barcode),byBarcode]] as const){
    if(!value)continue;
    const items=index.get(value)||[];items.push(row);index.set(value,items);
  }
  const matches=(row:{supplierSku?:unknown;barcode?:unknown})=>[...new Set([
    ...(bySku.get(norm(row.supplierSku))||[]),...(byBarcode.get(norm(row.barcode))||[]),
  ])].filter(candidate=>sameSupplierArticle(row,candidate));
  return {matches,bySku,byBarcode,norm};
}
const catalogDateOrder=[{effectiveFrom:'desc' as const},{revision:'desc' as const}];
function normal(value: unknown) {
  return plain(value).toLocaleLowerCase('ru-RU').replace(/[.,:;()№*/\\-]/g, ' ').replace(/\s+/g, ' ').trim();
}
function amount(value: unknown, field: string, row: number, errors: string[], max = 1e12): number | null {
  const raw = plain(value).replace(/[\s\u00a0\u202f₽]/g, '').replace(/руб(?:лей|ля|\.)?/gi, '');
  if (!raw) return null;
  const s = raw.includes(',') ? raw.replace(/\./g, '').replace(',', '.') : raw;
  const n = Number(s);
  if (!Number.isFinite(n) || n < 0 || n > max) {
    errors.push('Строка ' + row + ': неверное значение «' + field + '»');
    return null;
  }
  return n;
}
function supplierAvailability(value: unknown): boolean | null {
  const raw = normal(value);
  if (['да','есть','в наличии','доступен','доступно','1','yes','true'].includes(raw)) return true;
  if (['нет','отсутствует','нет в наличии','нет на складе','0','no','false'].includes(raw)) return false;
  return null;
}

function mapRow(values: Record<Column, unknown>, position: number, errors: string[],
  meta: { brand?: string; category?: string; sourceSheet?: string; sourceRow?: number } = {}): Row | null {
  const name = plain(values.name).slice(0, 300);
  if (!name) { errors.push('Строка ' + position + ': нет наименования'); return null; }
  const size = amount(values.packageQuantity, 'В упаковке', position, errors);
  if (size !== null && size <= 0) errors.push('Строка ' + position + ': количество в упаковке должно быть больше нуля');
  return {
    position, name,
    supplierSku: plain(values.supplierSku).slice(0, 160),
    manufacturer: plain(values.manufacturer).slice(0, 160),
    brand: (plain(values.brand) || meta.brand || '').slice(0, 160),
    category: (plain(values.category) || meta.category || '').slice(0, 200),
    supplierNote: plain(values.supplierNote).slice(0, 2000),
    sourceSheet: (meta.sourceSheet || '').slice(0, 160),
    sourceRow: meta.sourceRow ?? null,
    supplierAvailable: supplierAvailability(values.supplierAvailable),
    barcode: plain(values.barcode).slice(0, 160),
    unit: plain(values.unit).slice(0, 24),
    packageQuantity: size && size > 0 ? size : null,
    listPrice: amount(values.listPrice, 'Цена БЦО/прайса', position, errors),
    retailPrice: normal(values.retailPrice) === 'не для продажи'
      ? null : amount(values.retailPrice, 'РРЦ', position, errors),
    suggestedOrderQuantity: amount(values.suggestedOrderQuantity, 'Количество для заказа', position, errors),
    actualPrice: amount(values.actualPrice, 'Моя закупочная цена', position, errors),
    discountPercent: amount(values.discountPercent, 'Скидка', position, errors, 100),
  };
}

function detectColumn(label: string): Column | null {
  if (/(?:^| )бцо(?: |$)|базов.*цен/i.test(label)) return 'listPrice';
  if (/(?:^| )ррц(?: |$)|рекомендованн.*рознич/i.test(label)) return 'retailPrice';
  for (const key of COLUMNS) if (HEADERS[key].some((name) => normal(name) === label)) return key;
  return null;
}

async function parseExcel(data: Buffer): Promise<Parsed> {
  const workbook = new ExcelJS.Workbook();
  try { await workbook.xlsx.load(data as any); }
  catch { return { format: 'xlsx', status: 'NEEDS_TEMPLATE', rows: [], errors: ['Не удалось прочитать Excel. Используйте шаблон .xlsx.'] }; }
  const rows: Row[] = [], errors: string[] = [], terms: string[] = [];
  const supplierNames = new Set<string>();
  // An order form can have hidden lookup/helper sheets. Choose the actual priced
  // supplier sheets, never import auxiliary SKU lists as additional products.
  const definitions = workbook.worksheets.map((sheet) => {
    let header = 0;
    let mapping: Partial<Record<Column, number>> = {};
    for (let n = 1; n <= Math.min(30, sheet.rowCount); n++) {
      const candidate: Partial<Record<Column, number>> = {};
      sheet.getRow(n).eachCell({ includeEmpty: false }, (cell, index) => {
        const key = detectColumn(normal(cell.value));
        if (key && candidate[key] == null) candidate[key] = index;
      });
      if (candidate.name && (candidate.listPrice || candidate.retailPrice || candidate.actualPrice || candidate.supplierSku)) {
        header = n; mapping = candidate; break;
      }
    }
    return { sheet, header, mapping, priced: Boolean(mapping.listPrice || mapping.retailPrice || mapping.actualPrice) };
  });
  const priced = definitions.some(d => d.header && d.priced);
  const eligible = definitions.filter(d => d.header && (!priced || d.priced));
  if (!eligible.length) {
    return { format: 'xlsx', status: 'NEEDS_TEMPLATE', rows: [], errors: [
      'Не найдены колонки наименования и цены/артикула. Перенесите данные в шаблон Excel.',
    ] };
  }
  for (const { sheet, header, mapping } of eligible) {
    let brand = '', category = '';
    let sheetSupplier = '';
    const headerCells = sheet.getRow(header);
    let supplierColumn = 0;
    headerCells.eachCell({ includeEmpty: false }, (cell, index) => {
      if (['контрагент', 'поставщик', 'supplier'].includes(normal(cell.value)))
        supplierColumn = index;
    });
    for (let n = 1; n < header; n++) {
      sheet.getRow(n).eachCell({ includeEmpty: false }, (cell) => {
        const phrase = plain(cell.value);
        if (/минимальн.*сумм.*заказ/i.test(phrase)) terms.push(sheet.name + ': ' + phrase.slice(0, 500));
        const inlineSupplier = phrase.match(/^(?:контрагент|поставщик|supplier)\s*[:：]\s*(.+)$/i);
        if (inlineSupplier) sheetSupplier = inlineSupplier[1].trim().slice(0, 160);
        else if (/^(?:контрагент|поставщик|supplier)\s*[:：]?$/i.test(phrase)) {
          const next = plain(sheet.getRow(n).getCell(cell.col + 1).value);
          if (next) sheetSupplier = next.slice(0, 160);
        }
      });
    }
    for (let n = header + 1; n <= sheet.rowCount; n++) {
      const source = sheet.getRow(n);
      if (supplierColumn) {
        const cellSupplier = plain(source.getCell(supplierColumn).value).slice(0, 160);
        if (cellSupplier) sheetSupplier = cellSupplier;
      }
      const values = Object.fromEntries(COLUMNS.map((key) =>
        [key, mapping[key] ? source.getCell(mapping[key]!).value : ''])) as Record<Column, unknown>;
      // Supplier's unlabeled helper column may mark a product as new.
      if (!values.supplierNote) {
        let newArrival = false;
        source.eachCell({ includeEmpty: false }, (cell) => {
          if (normal(cell.value) === 'новинка') newArrival = true;
        });
        if (newArrival) values.supplierNote = 'Новинка';
      }
      const name = plain(values.name);
      const sku = plain(values.supplierSku);
      const price = plain(values.listPrice) || plain(values.retailPrice) || plain(values.actualPrice);
      const barcode = plain(values.barcode);
      if (!name && !sku && !price && !barcode) continue;
      if (!barcode && !price && /^\d{1,3}[.)]\s*/.test(name)) {
        // Brand and numbered collection headings are not catalog items.
        if (sku) brand = sku.slice(0, 160);
        category = name.slice(0, 200);
        continue;
      }
      if (!sku && !barcode && !price) {
        // Text-only section heading, never an orderable product.
        if (name) category = name.slice(0, 200);
        continue;
      }
      if (!name) {
        errors.push('Лист «' + sheet.name + '», строка ' + n + ': отсутствует наименование');
        continue;
      }
      if (!sku && !barcode && !price) continue;
      const row = mapRow(values, rows.length + 1, errors, { brand, category, sourceSheet: sheet.name, sourceRow: n });
      if (row) {
        rows.push(row);
        if (sheetSupplier) supplierNames.add(sheetSupplier);
      }
      if (rows.length > MAX_ROWS) throw new BadRequestException('Слишком большой прайс: максимум 10 000 строк');
    }
  }
  if (!rows.length) errors.push('В файле нет строк товаров.');
  if (new Set([...supplierNames].map(value => normal(value))).size > 1)
    errors.push('В файле несколько поставщиков. Загрузите прайс каждого отдельно.');
  return { format: 'xlsx', status: errors.length ? 'NEEDS_TEMPLATE' : 'READY',
    rows: errors.length ? [] : rows, errors, terms: terms.join(' | ').slice(0, 3000),
    supplierName: supplierNames.size ? [...supplierNames][0] : '' };
}
async function parsePdf(data: Buffer): Promise<Parsed> {
  const parse: (data: Buffer, options?: Record<string, unknown>) => Promise<{ text: string; numpages: number }> = require('pdf-parse');
  let result: { text: string; numpages: number };
  try { result = await parse(data, { max: 100 }); }
  catch {
    // A scanned, unusual or extractor-incompatible PDF is still a valid
    // supplier original. Preserve it and request a structured Excel template;
    // never invent or silently drop catalog rows from a failed extraction.
    return { format: 'pdf', status: 'NEEDS_TEMPLATE', rows: [],
      errors: ['Не удалось извлечь таблицу из PDF. Оригинал будет сохранён; для каталога используйте шаблон Excel.'] };
  }
  if (result.numpages > 100) throw new BadRequestException('PDF: максимум 100 страниц');
  const errors: string[] = [], rows: Row[] = [];
  // PDF is not a table format. Parse only lines with a clearly separated final price.
  const lines = result.text.split(/\r?\n/).map((x) => x.trim()).filter(Boolean);
  for (let n = 0; n < lines.length; n++) {
    const match = lines[n].match(/^(?:(\S+)\s{2,})?(.{3,}?)\s{2,}(\d[\d\s.,]*)\s*(?:₽|руб\.?)?$/i);
    if (!match) continue;
    const row = mapRow({ supplierSku: match[1] || '', name: match[2], listPrice: match[3],
      manufacturer: '', brand: '', category: '', supplierNote: '', supplierAvailable: '',
      barcode: '', unit: '', packageQuantity: '', retailPrice: '', suggestedOrderQuantity: '',
      actualPrice: '', discountPercent: '' }, n + 1, errors);
    if (row) rows.push(row);
    if (rows.length > MAX_ROWS) throw new BadRequestException('Слишком большой прайс: максимум 10 000 строк');
  }
  // Never silently treat an OCR scan or ambiguous PDF layout as the complete catalog.
  const looksComplete = rows.length >= 1 && !errors.length && lines.length <= rows.length * 3 + 10;
  if (!looksComplete) return { format: 'pdf', status: 'NEEDS_TEMPLATE', rows: [], errors: [
    'PDF сохранится как оригинал. Таблицу невозможно надёжно распознать полностью: перенесите её в шаблон Excel.',
  ] };
  return { format: 'pdf', status: 'READY', rows, errors: [] };
}
function validFile(file: SupplierFile): 'xlsx' | 'pdf' {
  if (!file?.buffer || !file.size || file.size > MAX_FILE || file.buffer.length !== file.size) {
    throw new BadRequestException('Выберите файл Excel или PDF размером до 8 МБ');
  }
  const name = file.originalname.toLowerCase();
  if (name.endsWith('.xlsx') && file.buffer[0] === 0x50 && file.buffer[1] === 0x4b) return 'xlsx';
  if (name.endsWith('.pdf') && file.buffer.subarray(0, 5).toString('ascii') === '%PDF-') return 'pdf';
  throw new BadRequestException('Поддерживаются Excel .xlsx и PDF. Для .xls используйте шаблон .xlsx');
}

@Injectable()
export class InventoryCounterpartyService {
  constructor(private readonly prisma: PrismaService, private readonly access: SaasAccessService) {}

  private discount(value: unknown): number | null {
    if (value == null || String(value).trim() === '') return null;
    const result = Number(String(value).replace(',', '.'));
    if (!Number.isFinite(result) || result < 0 || result > 100)
      throw new BadRequestException('Скидка должна быть от 0 до 100%.');
    return Math.round(result * 10000) / 10000;
  }

  private nonnegativePrice(value: unknown): number | null {
    if (value == null || String(value).trim() === '') return null;
    const result = Number(String(value).replace(',', '.'));
    if (!Number.isFinite(result) || result < 0 || result > 1e9)
      throw new BadRequestException('Цена должна быть неотрицательной.');
    return Math.round((result + Number.EPSILON) * 100) / 100;
  }

  private appliedDiscount(row: {discountPercent?: unknown}, agreement: unknown): number {
    return Number(row.discountPercent ?? agreement ?? 0);
  }

  private catalogView<T extends {listPrice?: unknown;discountPercent?: unknown}>(row: T, agreement: unknown) {
    const discount = this.appliedDiscount(row, agreement);
    const discountSource = row.discountPercent != null ? 'product' : agreement != null ? 'agreement' : 'none';
    const price = row.listPrice == null ? null : Number(row.listPrice);
    return {
      ...row,
      appliedDiscountPercent: discountSource === 'none' ? null : discount,
      effectivePrice: price == null ? null : Math.round((price * (1 - discount / 100) + Number.EPSILON) * 100) / 100,
      discountSource,
    };
  }

  private async latestCatalogInTx(tx: any, tenantId: string, id: string) {
    const latest = await tx.inventoryCounterpartyPriceList.findFirst({
      where: { tenantId, counterpartyId: id, parserStatus: 'READY' },
      orderBy: catalogDateOrder, select: { id: true },
    });
    if (!latest) throw new NotFoundException('Ассортимент не найден.');
    return latest;
  }

  private async refreshOfferForRow(tx: any, tenantId: string, id: string,
    row: {id: string; supplierSku: string; listPrice: unknown; discountPercent: unknown}, agreement: unknown) {
    await tx.inventorySupplierOffer.updateMany({
      where: { tenantId, counterpartyId: id, catalogItemId: row.id, isActive: true },
      data: { listPrice: row.listPrice as any, supplierSku: row.supplierSku,
        discountPercent: row.discountPercent != null || agreement != null
          ? this.appliedDiscount(row, agreement) : null,
        agreementPriced: true },
    });
  }

  private async requireAccess(tenantId: string) {
    const right = await this.access.resolveCapability(tenantId, 'inventory.counterparties.access');
    if (!right.enabled) throw new ForbiddenException('Контрагенты недоступны для аккаунта');
  }
  private async company(tenantId: string, counterpartyId: string) {
    const value = await this.prisma.inventoryCounterparty.findFirst({
      where: { id: counterpartyId, tenantId, archivedAt: null },
    });
    if (!value) throw new NotFoundException('Контрагент не найден');
    return value;
  }
  async contactFields(tenantId: string) {
    await this.requireAccess(tenantId);
    return { multiple: true };
  }

  private contactChanges(input: Record<string, unknown>) {
    const changes: { extraPhones?: string[]; extraEmails?: string[]; extraLinks?: { type: string; url: string }[] } = {};
    for (const [key, maxLength] of [['extraPhones', 100], ['extraEmails', 254]] as const) {
      if (!Object.hasOwn(input, key)) continue;
      const values = input[key];
      if (!Array.isArray(values) || values.length > 50 ||
          values.some(value => typeof value !== 'string' || value.length > maxLength))
        throw new BadRequestException('Недопустимый список контактов');
      changes[key] = values;
    }
    if (Object.hasOwn(input, 'extraLinks')) {
      const values = input.extraLinks;
      if (!Array.isArray(values) || values.length > 50)
        throw new BadRequestException('Недопустимый список ссылок');
      changes.extraLinks = values.map(value => {
        if (!value || typeof value.type !== 'string' || !value.type || value.type.length > 40 ||
            typeof value.url !== 'string' || !value.url || value.url.length > 500)
          throw new BadRequestException('Недопустимая ссылка');
        return { type: value.type, url: value.url };
      });
    }
    return changes;
  }

  async list(tenantId: string) {
    await this.requireAccess(tenantId);
    const companies=await this.prisma.inventoryCounterparty.findMany({
      where: { tenantId, archivedAt: null }, orderBy: { name: 'asc' },
      include: { priceLists: { select: { id: true, revision: true, filename: true, format: true,
        parserStatus: true, createdAt: true, effectiveFrom: true, historicalOnly: true, _count: { select: { rows: true } } }, orderBy: catalogDateOrder } },
    });
    return companies.map(company=>{const latest=company.priceLists.find(list=>list.parserStatus==='READY');
      return {...company,priceLists:company.priceLists.map(list=>({...list,historicalOnly:list.parserStatus==='READY'&&list.id!==latest?.id}))};});
  }
  async create(tenantId: string, input: Record<string, unknown>) {
    await this.requireAccess(tenantId);
    const name = plain(input?.name).slice(0, 160);
    if (!name) throw new BadRequestException('Укажите название контрагента');
    const kinds = ['SUPPLIER','MANUFACTURER','DISTRIBUTOR','MARKETPLACE','STORE','OTHER'];
    const kind = plain(input?.kind).toUpperCase() || 'SUPPLIER';
    if (!kinds.includes(kind)) throw new BadRequestException('Неизвестный тип контрагента');
    return this.prisma.inventoryCounterparty.create({ data: { tenantId, name, kind,
      contactName: plain(input?.contactName).slice(0, 160),
      phone: plain(input?.phone).slice(0, 100), email: plain(input?.email).slice(0, 254),
      website: plain(input?.website).slice(0, 500), note: plain(input?.note).slice(0, 2000),
      discountPercent: this.discount(input?.discountPercent), ...this.contactChanges(input || {}) } });
  }
  async update(tenantId: string, id: string, input: Record<string, unknown>) {
    await this.requireAccess(tenantId);
    await this.company(tenantId, id);
    const allowed = ['name','kind','contactName','phone','email','website','note'] as const;
    const changes: Record<string, any> = this.contactChanges(input || {});
    for (const key of allowed) if (Object.prototype.hasOwnProperty.call(input || {}, key)) {
      changes[key] = plain(input[key]).slice(0, key === 'note' ? 2000 : key === 'website' ? 500 : 254);
    }
    if ('name' in changes && !changes.name) throw new BadRequestException('Название не может быть пустым');
    if ('kind' in changes) {
      changes.kind = changes.kind.toUpperCase();
      if (!['SUPPLIER','MANUFACTURER','DISTRIBUTOR','MARKETPLACE','STORE','OTHER'].includes(changes.kind)) throw new BadRequestException('Неизвестный тип');
    }
    if (Object.prototype.hasOwnProperty.call(input || {}, 'discountPercent')) {
      changes.discountPercent = this.discount(input.discountPercent);
    }
    if (!Object.prototype.hasOwnProperty.call(changes, 'discountPercent')) {
      await this.prisma.inventoryCounterparty.updateMany({ where: { tenantId, id, archivedAt: null }, data: changes });
      return this.company(tenantId, id);
    }
    // An agreement change affects future offers, not already-paid invoices or receipts.
    await this.prisma.$transaction(async tx => {
      await tx.$queryRaw`SELECT 1 AS locked FROM (SELECT pg_advisory_xact_lock(hashtext(${tenantId}),hashtext(${id}))) AS guard`;
      await tx.inventoryCounterparty.updateMany({ where: { tenantId, id, archivedAt: null }, data: changes });
      const latest = await tx.inventoryCounterpartyPriceList.findFirst({
        where: { tenantId, counterpartyId: id, parserStatus: 'READY' },
        orderBy: catalogDateOrder, select: { id: true },
      });
      if (!latest) return;
      const rows = await tx.inventoryCounterpartyCatalogItem.findMany({
        where: { tenantId, priceListId: latest.id, excludedAt: null },
        select: { id: true, discountPercent: true },
      });
      const grouped = new Map<number, string[]>();
      for (const row of rows) {
        const applied = this.appliedDiscount(row, changes.discountPercent);
        const ids = grouped.get(applied) || [];
        ids.push(row.id); grouped.set(applied, ids);
      }
      for (const [discountPercent, ids] of grouped) {
        await tx.inventorySupplierOffer.updateMany({
          where: { tenantId, counterpartyId: id, isActive: true, catalogItemId: { in: ids } },
          data: { discountPercent, agreementPriced: true },
        });
      }
    }, { timeout: 60000 });
    return this.company(tenantId, id);
  }
  async template(tenantId: string) {
    await this.requireAccess(tenantId);
    const book = new ExcelJS.Workbook();
    const sheet = book.addWorksheet('Прайс');
    sheet.addRow(['Контрагент','Артикул','Наименование','Производитель','Бренд','Категория','Есть/нет на складе','БЦО','РРЦ',
      'Цена закупки','Скидка %','Единица','В упаковке','Штрихкод','Новинка','Кол-во штук']);
    sheet.getRow(1).font = { bold: true };
    sheet.getRow(1).height = 28;
    sheet.views = [{ state: 'frozen', ySplit: 1 }];
    for (let n = 1; n <= 16; n++) sheet.getColumn(n).width = [28,23,48,28,22,24,20,18,18,20,16,16,18,25,16,18][n-1];
    return Buffer.from(await book.xlsx.writeBuffer());
  }
  private async parsed(file: SupplierFile): Promise<Parsed> {
    const format = validFile(file);
    return format === 'xlsx' ? parseExcel(file.buffer) : parsePdf(file.buffer);
  }
  async preview(tenantId: string, id: string, file: SupplierFile) {
    await this.requireAccess(tenantId);
    await this.company(tenantId, id);
    const parsed = await this.parsed(file);
    return { format: parsed.format, status: parsed.status, count: parsed.rows.length,
      sample: parsed.rows.slice(0, 30), errors: parsed.errors.slice(0, 30) };
  }
  // Only unambiguous identifiers allow excluded choices to survive a new file revision.
  // Ambiguous rows remain excluded in their original revision, never auto-excluded elsewhere.
  private excludedFromPrevious(previous: Array<{supplierSku: string; barcode: string; excludedAt: Date | null}>, current: Row[]) {
    const key = (value: unknown) => plain(value).toLocaleUpperCase('ru-RU');
    const counts = (values: string[]) => {
      const seen = new Map<string, number>();
      values.filter(Boolean).forEach(value => seen.set(value, (seen.get(value) || 0) + 1));
      return seen;
    };
    const oldSku = counts(previous.map(row => key(row.supplierSku)));
    const oldBarcode = counts(previous.map(row => key(row.barcode)));
    const newSku = counts(current.map(row => key(row.supplierSku)));
    const newBarcode = counts(current.map(row => key(row.barcode)));
    const bySku = new Map(previous.map(row => [key(row.supplierSku), row]));
    const byBarcode = new Map(previous.map(row => [key(row.barcode), row]));
    return current.map(row => {
      const sku = key(row.supplierSku), barcode = key(row.barcode);
      const candidates = new Set<typeof previous[number]>();
      if (sku && oldSku.get(sku) === 1 && newSku.get(sku) === 1)
        candidates.add(bySku.get(sku)!);
      if (barcode && oldBarcode.get(barcode) === 1 && newBarcode.get(barcode) === 1)
        candidates.add(byBarcode.get(barcode)!);
      if (candidates.size !== 1) return null;
      const old = [...candidates][0];
      // A changed barcode with unchanged SKU can mean an entirely different product.
      if (sku && key(old.supplierSku) === sku && barcode && old.barcode
        && key(old.barcode) !== barcode) return null;
      return old.excludedAt || null;
    });
  }

  async setExcluded(tenantId: string, id: string, body: { rowIds?: string[]; excluded?: boolean }) {
    await this.requireAccess(tenantId);
    await this.company(tenantId, id);
    const ids = Array.isArray(body?.rowIds) ? [...new Set(body.rowIds)] : [];
    if (!ids.length || ids.length > 10000 || ids.some(value => typeof value !== 'string' || !value.trim()))
      throw new BadRequestException('Выберите позиции ассортимента');
    if (typeof body?.excluded !== 'boolean')
      throw new BadRequestException('Не указано действие');
    return this.prisma.$transaction(async tx => {
      const latest = await tx.inventoryCounterpartyPriceList.findFirst({
        where: { tenantId, counterpartyId: id, parserStatus: 'READY' },
        orderBy: catalogDateOrder, select: { id: true },
      });
      if (!latest) throw new NotFoundException('Ассортимент не найден');
      const where = { tenantId, priceListId: latest.id, id: { in: ids } };
      const found = await tx.inventoryCounterpartyCatalogItem.count({ where });
      if (found !== ids.length) throw new BadRequestException('Выбор устарел. Обновите ассортимент.');
      await tx.inventoryCounterpartyCatalogItem.updateMany({
        where, data: { excludedAt: body.excluded ? new Date() : null },
      });
      return { updated: ids.length, excluded: body.excluded };
    });
  }

  private async refreshActiveCatalogInTx(tx:any,tenantId:string,id:string,
    company:{name:string;discountPercent?:unknown},listId:string,promotedHistorical=false) {
        const [catalogRows, linkedOffers] = await Promise.all([
          tx.inventoryCounterpartyCatalogItem.findMany({
            where: {tenantId,priceListId:listId,excludedAt:null},
          }),
          tx.inventorySupplierOffer.findMany({
            where:{tenantId,counterpartyId:id,isActive:true,catalogItemId:{not:null}},
          }),
        ]);
        const previousIds = [...new Set<string>(linkedOffers.map((offer:any)=>offer.catalogItemId).filter(Boolean))];
        const previousRows = previousIds.length ? await tx.inventoryCounterpartyCatalogItem.findMany({
          where:{tenantId,id:{in:previousIds}},
        }) : [];
        const byId = new Map<string,any>(previousRows.map((row:any)=>[row.id,row]));
        const {norm,byBarcode,matches:matchArticle}=catalogArticleIndex<any>(catalogRows);
        const targets = new Map<string,any[]>();
        for (const offer of linkedOffers) {
          const previous = byId.get(offer.catalogItemId);
          if (!previous) continue;
          const candidates=matchArticle(previous);
          if(candidates.length!==1) continue;
          const row=candidates[0], matches=targets.get(row.id)||[];
          matches.push({offer,row}); targets.set(row.id,matches);
        }
        const refreshedRows=new Set<string>();
        for(const matches of targets.values()) {
          if(matches.length!==1) continue;
          const {offer,row}=matches[0];
          if(offer.catalogItemId!==row.id){
            // Preserve the actual price of the previously active catalog,
            // not the latest agreement or a raw undivided unit rate.
            const previous=byId.get(offer.catalogItemId);
            const previousPrice=effectiveSupplierOfferPrice(offer);
            if(previous&&previousPrice!=null)
              await tx.inventoryCounterpartyCatalogItem.update({where:{id:previous.id},data:{actualPrice:previousPrice}});
            const historicalPrice=effectiveSupplierOfferPrice({...row,agreementPriced:false});
            await tx.inventorySupplierOffer.update({
              where:{id:offer.id},data:{
                catalogItemId:row.id,supplierSku:row.supplierSku,listPrice:row.listPrice,
                ...(promotedHistorical
                  ? {agreementPriced:false,actualPrice:historicalPrice,discountPercent:row.discountPercent}
                  : offer.agreementPriced
                    ? {discountPercent:this.appliedDiscount(row,company.discountPercent)}
                    : {actualPrice:row.actualPrice,agreementPriced:row.listPrice!=null,
                      discountPercent:this.appliedDiscount(row,company.discountPercent)}),
              },
            });
          }
          refreshedRows.add(row.id);
        }
        // Only a unique already-known physical barcode may create an automatic
        // new supplier offer. Name/SKU-only matches remain suggestions.
        const items=await tx.inventoryItem.findMany({where:{tenantId,archivedAt:null}});
        const stockBarcode=new Map<string,Set<any>>(),stockSku=new Map<string,Set<any>>();
        for(const item of items) for(const pair of stockIdentifierPairs(item)) {
          for(const [value,index] of [[norm(pair.barcode),stockBarcode],[norm(pair.sku),stockSku]] as const) {
            if(!value) continue;
            const set=index.get(value)||new Set();set.add(item);index.set(value,set);
          }
        }
        for(const row of catalogRows) {
          const barcode=norm(row.barcode),sku=norm(row.supplierSku);
          if(!barcode || refreshedRows.has(row.id) || targets.has(row.id) || byBarcode.get(barcode)?.length!==1) continue;
          const matching=stockBarcode.get(barcode);
          if(matching?.size!==1) continue;
          const item=[...matching][0],skuMatches=stockSku.get(sku);
          if(skuMatches && [...skuMatches].some(candidate=>candidate.id!==item.id)) continue;
          await this.linkCatalogRowInTx(tx,tenantId,id,company,row,item,undefined,true,true);
        }

  }

  private async saveParsedInTx(tx: any, tenantId: string, id: string,
    file: SupplierFile, parsed: Parsed, company: { name: string; discountPercent?: unknown }, effectiveFrom: Date) {
    const hash=createHash('sha256').update(file.buffer).digest('hex');
    const identityLock=`inventory-order:${tenantId}`;
    await tx.$queryRaw`SELECT 1 AS locked FROM pg_advisory_xact_lock(hashtext(${identityLock}))`;
    await tx.$queryRaw`SELECT 1 AS locked FROM (SELECT pg_advisory_xact_lock(hashtext(${tenantId}), hashtext(${id}))) AS guard`;
    const current=await tx.inventoryCounterpartyPriceList.findFirst({
      where:{tenantId,counterpartyId:id,parserStatus:'READY'},orderBy:catalogDateOrder,
    });
    const historicalOnly=Boolean(current&&effectiveFrom<current.effectiveFrom);
    const duplicate=await tx.inventoryCounterpartyPriceList.findFirst({
      where:{tenantId,counterpartyId:id,sha256:hash,effectiveFrom},
      select:{id:true,revision:true,parserStatus:true,effectiveFrom:true,historicalOnly:true},
    });
    if(duplicate)return {...duplicate,duplicate:true};
    const previousReady=parsed.status==='READY'?(historicalOnly
      ? await tx.inventoryCounterpartyPriceList.findFirst({
          where:{tenantId,counterpartyId:id,parserStatus:'READY',effectiveFrom:{lte:effectiveFrom}},orderBy:catalogDateOrder,
        }) : current) : null;
    const prior=previousReady?await tx.inventoryCounterpartyCatalogItem.findMany({
      where:{tenantId,priceListId:previousReady.id},
    }):[];
    const index=catalogArticleIndex<any>(prior);
    const incoming=catalogArticleIndex<Row>(parsed.rows);
    const matched=parsed.rows.map(row=>{
      const candidates=index.matches(row);
      if(candidates.length>1 || (candidates.length===1&&incoming.matches(candidates[0]).length!==1))
        throw new BadRequestException('Невозможно однозначно сопоставить товар «'+row.name+'» с предыдущим каталогом.');
      return {row,previous:candidates[0]};
    });
    const changed=matched.some(({row,previous})=>previous&&catalogPriceChanged(previous,row));
    let list:any;
    if(previousReady&&!changed){
      // Same price period: only availability/metadata and new positions.
      // Keep the confirmed price and effective date of each existing row.
      let position=prior.reduce((max:number,row:any)=>Math.max(max,Number(row.position)||0),0);
      const additions=[];
      for(const {row,previous} of matched){
        if(previous){
          const {position:_position,listPrice:_listPrice,actualPrice:_actualPrice,discountPercent:_discountPercent,...metadata}=row;
          await tx.inventoryCounterpartyCatalogItem.update({where:{id:previous.id},data:metadata});
        }else additions.push({...row,position:++position,tenantId,priceListId:previousReady.id});
      }
      for(let i=0;i<additions.length;i+=500)
        await tx.inventoryCounterpartyCatalogItem.createMany({data:additions.slice(i,i+500)});
      list=await tx.inventoryCounterpartyPriceList.update({where:{id:previousReady.id},data:{
        filename:file.originalname.slice(0,250),format:parsed.format,sha256:hash,
        terms:parsed.terms||'',sourceFile: Uint8Array.from(file.buffer),
      }});
    }else{
      const last=await tx.inventoryCounterpartyPriceList.findFirst({
        where:{tenantId,counterpartyId:id},orderBy:{revision:'desc'},select:{revision:true},
      });
      const inheritedExcluded=this.excludedFromPrevious(prior, parsed.rows);
      list=await tx.inventoryCounterpartyPriceList.create({data:{
        tenantId,counterpartyId:id,revision:(last?.revision||0)+1,
        filename:file.originalname.slice(0,250),format:parsed.format,sha256:hash,
        parserStatus:parsed.status,terms:parsed.terms||'',sourceFile: Uint8Array.from(file.buffer),
        effectiveFrom,historicalOnly,
      }});
      for(let i=0;i<parsed.rows.length;i+=500)
        await tx.inventoryCounterpartyCatalogItem.createMany({data:parsed.rows.slice(i,i+500).map((row,offset)=>({
          ...row,tenantId,priceListId:list.id,excludedAt:inheritedExcluded[i+offset],
        }))});
    }
    if(parsed.status==='READY'){
      if(!historicalOnly){
        await this.refreshActiveCatalogInTx(tx,tenantId,id,company,list.id);
        // Persist compatibility metadata only if the active period changed.
        if(current&&current.id!==list.id)
          await tx.inventoryCounterpartyPriceList.update({where:{id:current.id},data:{historicalOnly:true}});
      }
      // A new price date or new linked item is the only pricing mutation.
      if(!previousReady||changed||matched.some(entry=>!entry.previous))
        await tx.$queryRaw`SELECT 1 AS saved FROM (SELECT inventory_capture_catalog_periods(${tenantId}, ${list.id})) AS periods`;
    }
    return {id:list.id,revision:list.revision,parserStatus:list.parserStatus,
      effectiveFrom:list.effectiveFrom,historicalOnly,count:parsed.rows.length,errors:parsed.errors,
      updatedExisting:Boolean(previousReady&&!changed)};
  }

  async changeCatalogDate(tenantId:string,id:string,listId:string,value:unknown) {
    await this.requireAccess(tenantId);
    const company=await this.company(tenantId,id),effectiveFrom=catalogEffectiveDate(value);
    return this.prisma.$transaction(async tx=>{
      const identityLock=`inventory-order:${tenantId}`;
      await tx.$queryRaw`SELECT 1 AS locked FROM pg_advisory_xact_lock(hashtext(${identityLock}))`;
      await tx.$queryRaw`SELECT 1 AS locked FROM (SELECT pg_advisory_xact_lock(hashtext(${tenantId}),hashtext(${id}))) AS guard`;
      const source=await tx.inventoryCounterpartyPriceList.findFirst({where:{tenantId,counterpartyId:id,id:listId,parserStatus:'READY'}});
      if(!source)throw new NotFoundException('Каталог не найден.');
      if(source.effectiveFrom.getTime()===effectiveFrom.getTime())return source;
      const previous=await tx.inventoryCounterpartyPriceList.findFirst({
        where:{tenantId,counterpartyId:id,parserStatus:'READY'},orderBy:catalogDateOrder,
      });
      await tx.inventoryCounterpartyPriceList.update({where:{id:listId},data:{effectiveFrom}});
      const latest=await tx.inventoryCounterpartyPriceList.findFirst({
        where:{tenantId,counterpartyId:id,parserStatus:'READY'},orderBy:catalogDateOrder,
      });
      if(latest&&latest.id!==previous?.id){
        await this.refreshActiveCatalogInTx(tx,tenantId,id,company,latest.id,true);
        if(previous)await tx.inventoryCounterpartyPriceList.update({where:{id:previous.id},data:{historicalOnly:true}});
        await tx.inventoryCounterpartyPriceList.update({where:{id:latest.id},data:{historicalOnly:false}});
      }
      const updated=await tx.inventoryCounterpartyPriceList.update({where:{id:listId},data:{historicalOnly:latest?.id!==listId}});
      await tx.$queryRaw`SELECT 1 AS saved FROM (SELECT inventory_capture_catalog_periods(${tenantId}, ${listId})) AS periods`;
      return {id:updated.id,effectiveFrom:updated.effectiveFrom,historicalOnly:updated.historicalOnly};
    },{timeout:60000});
  }

  async previewGlobal(tenantId: string, file: SupplierFile) {
    await this.requireAccess(tenantId);
    const parsed = await this.parsed(file);
    const filename = file.originalname.replace(/\.(xlsx|pdf)$/i, '').trim().slice(0, 160);
    const hintNames = parsed.supplierName ? [parsed.supplierName]
      : [filename, ...new Set(parsed.rows.map(row => row.sourceSheet))].filter(value =>
        value && !/^(?:лист\s*\d+|sheet\s*\d+|прайс|catalog|каталог|supplier)$/i.test(value));
    const matches = new Map<string, { id: string; name: string }>();
    for (const hint of [...new Set(hintNames)].slice(0, 8)) {
      const found = await this.prisma.inventoryCounterparty.findMany({
        where: { tenantId, archivedAt: null, name: { equals: hint, mode: 'insensitive' } },
        select: { id: true, name: true },
      });
      found.forEach(company => matches.set(company.id, company));
    }
    const exact = [...matches.values()];
    const matched = exact.length === 1 ? exact[0] : null;
    return { format: parsed.format, status: parsed.status, count: parsed.rows.length,
      sample: parsed.rows.slice(0, 30), errors: parsed.errors.slice(0, 30),
      supplierName: parsed.supplierName || matched?.name || '',
      matchedCounterpartyId: matched?.id || null,
      ambiguousMatch: exact.length > 1 };
  }

  async importGlobal(tenantId: string, file: SupplierFile,
    options: { counterpartyId?: string; name?: string; confirmedPdf?: boolean; effectiveFrom?: string } = {}) {
    await this.requireAccess(tenantId);
    const parsed = await this.parsed(file);
    const selectedId = plain(options.counterpartyId);
    // Preserve an unrecognized original only under an explicitly selected existing
    // company. Never create an empty supplier or merge files containing multiple suppliers.
    const originalOnly = parsed.status !== 'READY' || !parsed.rows.length;
    if (originalOnly && (!selectedId ||
      parsed.errors.some(error => /несколько поставщиков/i.test(error))))
      throw new BadRequestException(parsed.errors[0] || 'Не удалось распознать прайс. Используйте шаблон Excel.');
    if (parsed.format === 'pdf' && parsed.status === 'READY' && !options.confirmedPdf)
      throw new BadRequestException('Подтвердите распознанный PDF перед загрузкой.');
    const name = (plain(options.name) || plain(parsed.supplierName)).slice(0, 160);
    if (!selectedId && !name)
      throw new BadRequestException('Укажите поставщика или выберите существующего.');
    return this.prisma.$transaction(async tx => {
      let company: { id: string; name: string; discountPercent?: unknown };
      let createdCompany = false;
      if (selectedId) {
        const found = await tx.inventoryCounterparty.findFirst({
          where: { id: selectedId, tenantId, archivedAt: null },
        });
        if (!found) throw new NotFoundException('Выбранный контрагент не найден.');
        company = found;
      } else {
        // Serialise matching names per account: simultaneous imports cannot create duplicates.
        const key = name.toLocaleLowerCase('ru-RU');
        await tx.$queryRaw`SELECT 1 AS locked FROM (SELECT pg_advisory_xact_lock(hashtext(${tenantId}), hashtext(${key}))) AS guard`;
        const found = await tx.inventoryCounterparty.findMany({
          where: { tenantId, archivedAt: null, name: { equals: name, mode: 'insensitive' } },
        });
        if (found.length > 1)
          throw new BadRequestException('Найдено несколько контрагентов с этим названием. Выберите нужного.');
        if (found.length) company = found[0];
        else {
          company = await tx.inventoryCounterparty.create({
            data: { tenantId, name, kind: 'SUPPLIER' },
          });
          createdCompany = true;
        }
      }
      if (parsed.supplierName && normal(company.name) !== normal(parsed.supplierName))
        throw new BadRequestException('В файле указан другой поставщик: ' + parsed.supplierName +
          '. Выберите его или исправьте файл.');
      const imported = await this.saveParsedInTx(tx, tenantId, company.id, file, parsed, company, catalogEffectiveDate(options.effectiveFrom));
      return { ...imported, counterpartyId: company.id, counterpartyName: company.name, createdCompany };
    }, { timeout: 60000 });
  }

  async import(tenantId: string, id: string, file: SupplierFile, confirmedPdf = false, effectiveFrom?: string) {
    await this.requireAccess(tenantId);
    const company = await this.company(tenantId, id);
    const parsed = await this.parsed(file);
    if (parsed.format === 'pdf' && parsed.status === 'READY' && !confirmedPdf)
      throw new BadRequestException('Перед импортом PDF проверьте распознанные строки в предпросмотре');
    return this.prisma.$transaction(tx =>
      this.saveParsedInTx(tx, tenantId, id, file, parsed, company, catalogEffectiveDate(effectiveFrom)), { timeout: 45000 });
  }
  async catalog(tenantId: string, id: string, search = '', skip = 0, excluded = false, requestedTake = 100, listId?: string) {
    await this.requireAccess(tenantId);
    const company = await this.company(tenantId, id);
    // The grouped catalog can request up to 500 rows at once. Search/picker
    // keep their existing 100-row default and old endpoints stay compatible.
    const take = Math.max(1, Math.min(500, Math.trunc(Number(requestedTake) || 100)));
    const list = await this.prisma.inventoryCounterpartyPriceList.findFirst({
      where: { tenantId, counterpartyId: id, parserStatus: 'READY', ...(listId?{id:listId}:{}) }, orderBy: catalogDateOrder,
      select: { id: true, revision: true, filename: true, createdAt: true, effectiveFrom: true },
    });
    if (!list) return { priceList: null, count: 0, items: [], pageSize: take };
    const condition = { tenantId, priceListId: list.id,
      excludedAt: excluded ? { not: null } : null,
      ...(search.trim() ? { OR: [
        { name: { contains: search.trim(), mode: 'insensitive' as const } },
        { supplierSku: { contains: search.trim(), mode: 'insensitive' as const } },
        { barcode: { contains: search.trim(), mode: 'insensitive' as const } },
        { manufacturer: { contains: search.trim(), mode: 'insensitive' as const } },
      ] } : {}),
    };
    const [count, items] = await Promise.all([
      this.prisma.inventoryCounterpartyCatalogItem.count({ where: condition }),
      this.prisma.inventoryCounterpartyCatalogItem.findMany({
        where: condition, orderBy: { position: 'asc' },
        skip: Math.max(0, Math.min(Number(skip)||0, 100000)), take,
      }),
    ]);
    return { priceList: list, count, pageSize: take,
      items: items.map(row => listId?{...row,effectivePrice:effectiveSupplierOfferPrice({...row,listPrice:row.listPrice?.toString(),actualPrice:row.actualPrice?.toString(),discountPercent:row.discountPercent?.toString(),agreementPriced:false})}:this.catalogView(row, company.discountPercent)) };
  }
  // Shared validation for individual and selected supplier catalog updates.
  private catalogRowChanges(input: Record<string, unknown>) {
    const changes: Record<string, any> = {};
    const fields: Record<string, number> = {
      name: 300, shortName: 300, manufacturer: 160, brand: 160, category: 200,
      supplierNote: 2000, supplierSku: 160, barcode: 160, unit: 24,
    };
    for (const [field, limit] of Object.entries(fields)) {
      if (Object.prototype.hasOwnProperty.call(input, field))
        changes[field] = plain(input[field]).slice(0, limit);
    }
    if ('name' in changes && !changes.name)
      throw new BadRequestException('Наименование поставщика не может быть пустым.');
    if (Object.prototype.hasOwnProperty.call(input, 'supplierAvailable')) {
      const value = input.supplierAvailable;
      if (value !== null && typeof value !== 'boolean')
        throw new BadRequestException('Наличие должно быть логическим значением.');
      changes.supplierAvailable = value;
    }
    if (Object.prototype.hasOwnProperty.call(input, 'listPrice'))
      changes.listPrice = this.nonnegativePrice(input.listPrice);
    if (Object.prototype.hasOwnProperty.call(input, 'retailPrice'))
      changes.retailPrice = this.nonnegativePrice(input.retailPrice);
    if (Object.prototype.hasOwnProperty.call(input, 'discountPercent'))
      changes.discountPercent = this.discount(input.discountPercent);
    if (Object.prototype.hasOwnProperty.call(input, 'packageQuantity')) {
      const raw = input.packageQuantity;
      const quantity = raw == null || raw === '' ? null : Number(String(raw).replace(',', '.'));
      if (quantity !== null && (!Number.isFinite(quantity) || quantity <= 0 || quantity > 1e9))
        throw new BadRequestException('Неверный номинал поставщика.');
      changes.packageQuantity = quantity;
    }
    if (!Object.keys(changes).length) throw new BadRequestException('Нет изменений.');
    return changes;
  }

  async editCatalogRow(tenantId: string, id: string, rowId: string, input: Record<string, unknown>) {
    await this.requireAccess(tenantId);
    const company = await this.company(tenantId, id);
    return this.prisma.$transaction(async tx => {
      await tx.$queryRaw`SELECT 1 AS locked FROM (SELECT pg_advisory_xact_lock(hashtext(${tenantId}),hashtext(${id}))) AS guard`;
      const latest = await this.latestCatalogInTx(tx, tenantId, id);
      const row = await tx.inventoryCounterpartyCatalogItem.findFirst({
        where: { tenantId, id: rowId, priceListId: latest.id, excludedAt: null },
      });
      if (!row) throw new NotFoundException('Позиция отсутствует в текущем прайсе.');
      const changes = this.catalogRowChanges(input);
      const updated = await tx.inventoryCounterpartyCatalogItem.update({
        where: { id: row.id }, data: changes,
      });
      if ('listPrice' in changes || 'discountPercent' in changes || 'supplierSku' in changes) {
        await this.refreshOfferForRow(tx, tenantId, id, updated, company.discountPercent);
      }
      return this.catalogView(updated, company.discountPercent);
    }, { timeout: 60000 });
  }

  async updateCatalogRowsBatch(tenantId: string, id: string, body: Record<string, unknown>) {
    await this.requireAccess(tenantId);
    const company = await this.company(tenantId, id);
    const rowIds = Array.isArray(body?.rowIds) ? body.rowIds.map(value => plain(value)) : [];
    if (!rowIds.length || rowIds.length > 100 || rowIds.some(value => !value)
        || new Set(rowIds).size !== rowIds.length)
      throw new BadRequestException('Выберите от 1 до 100 разных позиций прайса.');
    const field = plain(body?.field);
    const allowed = new Set(['name','shortName','manufacturer','brand','category','supplierNote',
      'supplierSku','barcode','unit','listPrice','retailPrice','discountPercent','packageQuantity','supplierAvailable']);
    if (!allowed.has(field)) throw new BadRequestException('Выберите характеристику прайса.');
    const changes = this.catalogRowChanges({ [field]: body?.value });
    return this.prisma.$transaction(async tx => {
      await tx.$queryRaw`SELECT 1 AS locked FROM (SELECT pg_advisory_xact_lock(hashtext(${tenantId}),hashtext(${id}))) AS guard`;
      const latest = await this.latestCatalogInTx(tx, tenantId, id);
      const where = { tenantId, priceListId: latest.id, excludedAt: null, id: { in: rowIds } };
      const found = await tx.inventoryCounterpartyCatalogItem.count({ where });
      if (found !== rowIds.length)
        throw new BadRequestException('Состав прайса изменился. Обновите список.');
      const updated = await tx.inventoryCounterpartyCatalogItem.updateMany({ where, data: changes });
      if (updated.count !== rowIds.length)
        throw new BadRequestException('Не все позиции прайса удалось изменить.');
      const rows = await tx.inventoryCounterpartyCatalogItem.findMany({ where, orderBy: { position: 'asc' } });
      // Supplier offer pricing remains owned by the existing canonical helper.
      if ('listPrice' in changes || 'discountPercent' in changes || 'supplierSku' in changes)
        for (const row of rows) await this.refreshOfferForRow(tx, tenantId, id, row, company.discountPercent);
      return { items: rows.map(row => this.catalogView(row, company.discountPercent)) };
    }, { timeout: 120000 });
  }

  async changeCatalogPrices(tenantId: string, id: string, input: {
    rowIds?: string[]; mode?: string; value?: number;
  }) {
    await this.requireAccess(tenantId);
    const company = await this.company(tenantId, id);
    const ids = Array.isArray(input?.rowIds) ? [...new Set(input.rowIds)] : [];
    if (!ids.length || ids.length > 1000 || ids.some(x => typeof x !== 'string' || !x))
      throw new BadRequestException('Выберите от 1 до 1000 позиций.');
    if (input.mode !== 'percent' && input.mode !== 'amount')
      throw new BadRequestException('Выберите изменение в процентах или рублях.');
    const value = Number(input.value);
    if (!Number.isFinite(value)
      || input.mode === 'percent' && (value < -100 || value > 1000)
      || input.mode === 'amount' && Math.abs(value) > 1e9)
      throw new BadRequestException('Проверьте размер изменения цены.');
    return this.prisma.$transaction(async tx => {
      await tx.$queryRaw`SELECT 1 AS locked FROM (SELECT pg_advisory_xact_lock(hashtext(${tenantId}),hashtext(${id}))) AS guard`;
      const latest = await this.latestCatalogInTx(tx, tenantId, id);
      const rows = await tx.inventoryCounterpartyCatalogItem.findMany({
        where: { tenantId, priceListId: latest.id, excludedAt: null, id: { in: ids } },
      });
      if (rows.length !== ids.length)
        throw new BadRequestException('Выбор устарел. Обновите ассортимент.');
      // Validate every price before changing any row; transaction rolls back on failure.
      const proposed = rows.map(row => {
        if (row.listPrice == null)
          throw new BadRequestException('У позиции «' + row.name + '» не указана цена.');
        const oldPrice = Number(row.listPrice);
        const changed = input.mode === 'percent' ? oldPrice * (1 + value / 100) : oldPrice + value;
        if (!Number.isFinite(changed) || changed < 0 || changed > 1e9)
          throw new BadRequestException('Некорректная новая цена: ' + row.name);
        return { row, price: Math.round((changed + Number.EPSILON) * 100) / 100 };
      });
      for (const { row, price } of proposed) {
        const updated = await tx.inventoryCounterpartyCatalogItem.update({
          where: { id: row.id }, data: { listPrice: price },
        });
        await this.refreshOfferForRow(tx, tenantId, id, updated, company.discountPercent);
      }
      return { updated: proposed.length };
    }, { timeout: 60000 });
  }

  // Canonical server-owned classification of supplier rows against working Stock.
  // Matching codes are suggestions only; only persisted offers are confirmed links.
  async linkStatuses(tenantId: string, id: string) {
    await this.requireAccess(tenantId);
    await this.company(tenantId, id);
    const latest = await this.prisma.inventoryCounterpartyPriceList.findFirst({
      where: { tenantId, counterpartyId: id, parserStatus: 'READY' },
      orderBy: catalogDateOrder, select: { id: true },
    });
    if (!latest) return { count: 0, statuses: [] };
    const [rows, items, offers] = await Promise.all([
      this.prisma.inventoryCounterpartyCatalogItem.findMany({
        where: { tenantId, priceListId: latest.id, excludedAt: null },
        select: { id: true, supplierSku: true, barcode: true },
      }),
      this.prisma.inventoryItem.findMany({
        where: { tenantId, archivedAt: null }, select: { id: true, itemId: true, code: true, name: true, sku: true, barcode: true, identifierPairs: true },
      }),
      this.prisma.inventorySupplierOffer.findMany({
        where: { tenantId, counterpartyId: id, isActive: true, catalogItemId: { not: null } },
        select: { catalogItemId: true, inventoryItemId: true },
      }),
    ]);
    const norm = (value: unknown) => plain(value).toLocaleUpperCase('ru-RU');
    const index = <T>(values: T[], selector: (entry: T) => string) => {
      const result = new Map<string, T[]>();
      for (const entry of values) {
        const key = selector(entry);
        if (!key) continue;
        const set = result.get(key) || [];
        set.push(entry);
        result.set(key, set);
      }
      return result;
    };
    const rowBySku = index(rows, row => norm(row.supplierSku));
    const rowByBarcode = index(rows, row => norm(row.barcode));
    const identityRows = items.flatMap(item => stockIdentifierPairs(item).map(pair => ({...item,...pair})));
    const itemBySku = index(identityRows, row => norm(row.sku));
    const itemByBarcode = index(identityRows, row => norm(row.barcode));
    const itemByDbId = new Map(items.map(row => [row.id, row]));
    const offerByRow = index(offers, row => row.catalogItemId || '');
    const itemByItemId = new Map(items.map(item => [item.itemId,item]));
    const linkedStatus = (catalogItemId: string,itemId: string,status: 'linked' | 'matched') => {
      const item = itemByItemId.get(itemId);
      return {catalogItemId,status,itemId,code:item?.code || '',shortName:item?.name || ''};
    };
    const statuses = rows.map(row => {
      const confirmed = [...new Set((offerByRow.get(row.id) || [])
        .map(offer => itemByDbId.get(offer.inventoryItemId)?.itemId).filter(Boolean))];
      if (confirmed.length === 1) return linkedStatus(row.id,confirmed[0]!, 'linked');
      if (confirmed.length > 1) return { catalogItemId: row.id,
        status: 'conflict', itemId: null };
      const candidates = new Set<string>();
      const sku = norm(row.supplierSku), barcode = norm(row.barcode);
      const skuIds = [...new Set((itemBySku.get(sku) || []).map(item=>item.itemId))];
      const barcodeIds = [...new Set((itemByBarcode.get(barcode) || []).map(item=>item.itemId))];
      if (sku && rowBySku.get(sku)?.length === 1 && skuIds.length === 1) candidates.add(skuIds[0]);
      if (barcode && rowByBarcode.get(barcode)?.length === 1 && barcodeIds.length === 1) candidates.add(barcodeIds[0]);
      if ((sku && skuIds.length > 1) || (barcode && barcodeIds.length > 1))
        return {catalogItemId:row.id,status:'conflict',itemId:null};
      if (candidates.size > 1) return { catalogItemId: row.id, status: 'conflict', itemId: null };
      if (candidates.size === 1) return linkedStatus(row.id,[...candidates][0],'matched');
      return { catalogItemId: row.id, status: 'unlinked', itemId: null };
    });
    return { count: statuses.length, statuses };
  }

  async original(tenantId: string, id: string, priceListId: string) {
    await this.requireAccess(tenantId);
    await this.company(tenantId, id);
    const list = await this.prisma.inventoryCounterpartyPriceList.findFirst({
      where: { tenantId, counterpartyId: id, id: priceListId },
    });
    if (!list) throw new NotFoundException('Прайс-лист не найден');
    return { filename: list.filename, mime: list.format === 'pdf' ? 'application/pdf' : XLSX_MIME,
      buffer: Buffer.from(list.sourceFile) };
  }
  async linkCompany(tenantId: string, id: string, itemId: string) {
    await this.requireAccess(tenantId);
    const company = await this.company(tenantId, id);
    return this.prisma.$transaction(async tx => {
      await tx.$queryRaw`SELECT 1 AS locked FROM (SELECT pg_advisory_xact_lock(hashtext(${tenantId}), hashtext(${id}))) AS guard`;
      const item = await tx.inventoryItem.findFirst({ where: { tenantId, itemId, archivedAt: null } });
      if (!item) throw new NotFoundException('Складская единица не найдена.');
      const existing = await tx.inventorySupplierOffer.findFirst({
        where: { tenantId, inventoryItemId: item.id, counterpartyId: id, isActive: true },
      });
      if (existing) return { offerId: existing.offerId, itemId };
      const offerId = randomUUID();
      await tx.inventorySupplierOffer.create({
        data: { tenantId, inventoryItemId: item.id, offerId, supplier: company.name,
          counterpartyId: id, unitsPerOffer: null, isActive: true },
      });
      return { offerId, itemId };
    });
  }
  // Confirm a manual source and its individual conditions in one transaction.
  // The selected stock identity and physical characteristics never change.
  async createManualOffer(tenantId: string, id: string, itemId: string, input: Record<string, unknown>) {
    await this.requireAccess(tenantId);
    const company = await this.company(tenantId, id);
    return this.prisma.$transaction(async tx => {
      await tx.$queryRaw`SELECT 1 AS locked FROM (SELECT pg_advisory_xact_lock(hashtext(${tenantId}), hashtext(${id}))) AS guard`;
      const item = await tx.inventoryItem.findFirst({ where: { tenantId, itemId, archivedAt: null } });
      if (!item) throw new NotFoundException('Складская единица не найдена.');
      const supplierSku = Object.prototype.hasOwnProperty.call(input, 'supplierSku')
        ? plain(input.supplierSku).slice(0, 160) : item.sku;
      const listPrice = this.nonnegativePrice(input.listPrice);
      const discountPercent = this.discount(input.discountPercent);
      const existing = await tx.inventorySupplierOffer.findFirst({
        where: { tenantId, inventoryItemId: item.id, counterpartyId: id, isActive: true },
      });
      if (existing) {
        const numeric = (value: unknown) => value == null ? null : Number(value);
        if (!existing.catalogItemId && existing.supplierSku === supplierSku &&
            numeric(existing.listPrice) === listPrice && numeric(existing.discountPercent) === discountPercent &&
            existing.actualPrice == null) return { itemId, offerId: existing.offerId };
        throw new BadRequestException('Контрагент уже связан с позицией. Откройте его мини-карту.');
      }
      const offerId = randomUUID();
      await tx.inventorySupplierOffer.create({
        data: { tenantId, inventoryItemId: item.id, offerId, supplier: company.name,
          counterpartyId: id, supplierSku, listPrice, discountPercent, actualPrice: null,
          unitsPerOffer: item.packageQuantity, isActive: true },
      });
      return { itemId, offerId };
    });
  }

  async link(tenantId: string, id: string, rowId: string, itemId: string, requestedUnits?: number, code?: string) {
    await this.requireAccess(tenantId);
    const company = await this.company(tenantId, id);
    return this.prisma.$transaction(async tx => {
      const identityLock = `inventory-order:${tenantId}`;
      await tx.$queryRaw`SELECT 1 AS locked FROM pg_advisory_xact_lock(hashtext(${identityLock}))`;
      await tx.$queryRaw`SELECT 1 AS locked FROM (SELECT pg_advisory_xact_lock(hashtext(${tenantId}), hashtext(${id}))) AS guard`;
      const latest = await tx.inventoryCounterpartyPriceList.findFirst({
        where: { tenantId, counterpartyId: id, parserStatus: 'READY' },
        orderBy: catalogDateOrder, select: { id: true },
      });
      if (!latest) throw new NotFoundException('Ассортимент не найден');
      const [row, item] = await Promise.all([
        tx.inventoryCounterpartyCatalogItem.findFirst({
          where: { id: rowId, tenantId, priceListId: latest.id, excludedAt: null },
        }),
        tx.inventoryItem.findFirst({ where: { tenantId, ...(code ? { code } : { itemId }), archivedAt: null } }),
      ]);
      if (!row) throw new NotFoundException('Позиция не найдена в действующем ассортименте');
      if (!item) throw new NotFoundException('Карточка склада не найдена');
      if (itemId && item.itemId !== itemId) throw new BadRequestException('Код не соответствует карточке склада.');
      return this.linkCatalogRowInTx(tx,tenantId,id,company,row,item,requestedUnits);
    });
  }

  async linkCatalogCodes(tenantId: string,id: string,body: Record<string, unknown>) {
    await this.requireAccess(tenantId);
    const company=await this.company(tenantId,id);
    const raw=Array.isArray(body?.links) ? body.links : [];
    const links=raw.map(value=>({rowId:plain(value?.rowId),code:plain(value?.code)}));
    if(!links.length || links.length>100 || links.some(value=>!value.rowId || !value.code)
      || new Set(links.map(value=>value.rowId)).size!==links.length)
      throw new BadRequestException('Выберите от 1 до 100 разных строк и коды позиций.');
    return this.prisma.$transaction(async tx=>{
      const identityLock=`inventory-order:${tenantId}`;
      await tx.$queryRaw`SELECT 1 AS locked FROM pg_advisory_xact_lock(hashtext(${identityLock}))`;
      await tx.$queryRaw`SELECT 1 AS locked FROM (SELECT pg_advisory_xact_lock(hashtext(${tenantId}),hashtext(${id}))) AS guard`;
      const latest=await this.latestCatalogInTx(tx,tenantId,id);
      const [rows,items]=await Promise.all([
        tx.inventoryCounterpartyCatalogItem.findMany({where:{tenantId,priceListId:latest.id,excludedAt:null,id:{in:links.map(value=>value.rowId)}}}),
        tx.inventoryItem.findMany({where:{tenantId,archivedAt:null,code:{in:[...new Set(links.map(value=>value.code))]}}}),
      ]);
      const rowById=new Map(rows.map(row=>[row.id,row])),itemByCode=new Map(items.map(item=>[item.code,item]));
      const result=[];
      for(const entry of links) {
        const row=rowById.get(entry.rowId),item=itemByCode.has(entry.code)?await tx.inventoryItem.findFirst({where:{tenantId,code:entry.code,archivedAt:null}}):null;
        if(!row || !item) throw new BadRequestException('Строка или код больше не доступны: '+entry.code);
        // A manually changed code explicitly corrects the catalog association.
        // Archive the former offer, preserving the old order/movement references.
        await tx.inventorySupplierOffer.updateMany({
          where:{tenantId,counterpartyId:id,catalogItemId:row.id,isActive:true,item:{archivedAt:{not:null}}},
          data:{isActive:false},
        });
        const previous=await tx.inventorySupplierOffer.findFirst({
          where:{tenantId,counterpartyId:id,catalogItemId:row.id,isActive:true},
        });
        if(previous && previous.inventoryItemId!==item.id){
          const old=await tx.inventoryItem.findFirst({where:{tenantId,id:previous.inventoryItemId,archivedAt:null}});
          if(!old)throw new BadRequestException('Предыдущая складская позиция недоступна.');
          // Never steal a barcode used by another catalog association or an
          // unrelated identifier pair. Only transfer this exact article pair.
          const same=(a:unknown,b:unknown)=>plain(a).toLocaleUpperCase('ru-RU')===plain(b).toLocaleUpperCase('ru-RU');
          const barcode=plain(row.barcode);
          const pairs=stockIdentifierPairs(old);
          if(barcode && pairs.some(pair=>same(pair.barcode,barcode))){
            const otherOffers=await tx.inventorySupplierOffer.findMany({where:{tenantId,inventoryItemId:old.id,isActive:true,id:{not:previous.id},catalogItemId:{not:null}}});
            const otherRows=otherOffers.length?await tx.inventoryCounterpartyCatalogItem.findMany({where:{tenantId,id:{in:otherOffers.flatMap(offer=>offer.catalogItemId?[offer.catalogItemId]:[])}}}):[];
            if(otherRows.some(other=>same(other.barcode,barcode))||pairs.some(pair=>same(pair.barcode,barcode)&&!same(pair.sku,row.supplierSku)))
              throw new BadRequestException('Штрихкод используется другой связью предыдущей позиции.');
            const remaining=pairs.filter(pair=>!(same(pair.barcode,barcode)&&same(pair.sku,row.supplierSku)));
            const primaryRemoved=same(old.barcode,barcode)&&same(old.sku,row.supplierSku);
            await tx.inventoryItem.update({where:{id:old.id},data:{
              identifierPairs:remaining,
              ...(primaryRemoved?{sku:remaining[0]?.sku??'',barcode:remaining[0]?.barcode??''}:{}),
              ...(old.primaryOfferId===previous.offerId?{primaryOfferId:null}:{}),
            }});
          }else if(old.primaryOfferId===previous.offerId){
            await tx.inventoryItem.update({where:{id:old.id},data:{primaryOfferId:null}});
          }
          await tx.inventorySupplierOffer.update({where:{id:previous.id},data:{isActive:false}});
        }
        result.push({rowId:row.id,...await this.linkCatalogRowInTx(tx,tenantId,id,company,row,item)});
      }
      return {links:result};
    },{timeout:120000});
  }

  private async linkCatalogRowInTx(tx: any,tenantId: string,id: string,company: any,row: any,item: any,
    requestedUnits?: number,barcodeChecked = false,preservePrimary = false) {
      // Legacy archived stock may still have active offers. Retire only those
      // offers, never a link to a different live stock item.
      await tx.inventorySupplierOffer.updateMany({
        where:{tenantId,counterpartyId:id,catalogItemId:row.id,isActive:true,item:{archivedAt:{not:null}}},
        data:{isActive:false},
      });
      const linkedRow = await tx.inventorySupplierOffer.findFirst({
        where: { tenantId, counterpartyId: id, catalogItemId: row.id, isActive: true },
      });
      if (linkedRow && linkedRow.inventoryItemId !== item.id)
        throw new BadRequestException('Эта позиция уже связана с другой карточкой склада.');
      if(!barcodeChecked) await assertStockBarcodeAvailable(tx,tenantId,row.barcode,item.id);

      // Reuse an exact catalog row or one unambiguous compatible manual
      // placeholder; never overwrite a different linked article.
      const manualCandidates = linkedRow ? [] : await tx.inventorySupplierOffer.findMany({
        where: { tenantId, inventoryItemId: item.id, counterpartyId: id,
          isActive: true, catalogItemId: null,
          OR: [{ supplierSku: row.supplierSku }, { supplierSku: '' }] },
        take: 2,
      });
      const existing = linkedRow || (manualCandidates.length === 1 ? manualCandidates[0] : null);
      const unit = (value: unknown) => plain(value).toLocaleLowerCase('ru-RU').replace(/\.$/, '');
      const supplierUnit = unit(row.unit), itemUnit = unit(item.unit);
      const explicit = requestedUnits == null ? null : Number(requestedUnits);
      if (explicit != null && (!Number.isFinite(explicit) || explicit <= 0 || explicit > 100000000))
        throw new BadRequestException('Количество учётных единиц в предложении должно быть положительным.');
      // Catalog identity is established by the selected exact SKU row and stock item,
      // regardless of packaging. A conversion exists only if explicitly given or
      // supported by a matching supplier unit and documented supplier quantity.
      // Missing data is NULL, not an invented 1 or a reason to refuse a link.
      const supplierSize = row.packageQuantity == null ? null : Number(row.packageQuantity);
      const size = explicit ?? (supplierUnit && supplierUnit === itemUnit
        && supplierSize != null && Number.isFinite(supplierSize) && supplierSize > 0
        ? supplierSize : null);
      const fields = { supplier: company.name, counterpartyId: id, catalogItemId: row.id,
        listPrice: row.listPrice, supplierSku: row.supplierSku,
        discountPercent: row.discountPercent != null || company.discountPercent != null
          ? this.appliedDiscount(row, company.discountPercent) : null,
        agreementPriced: row.listPrice != null,
        actualPrice: row.actualPrice,
        unitsPerOffer: size };
      const offerId = existing?.offerId || randomUUID();
      if (existing) {
        await tx.inventorySupplierOffer.update({
          where: { id: existing.id },
          data: { ...fields, unitsPerOffer: size ?? existing.unitsPerOffer },
        });
      } else {
        await tx.inventorySupplierOffer.create({
          data: { tenantId, inventoryItemId: item.id, offerId, ...fields },
        });
      }
      // Linking a catalog article is ONE operation: supplier identity, supplier's
      // full product name and its current discounted price become authoritative.
      // The owner's short item name, stock quantities and historical receipts stay intact.
      const currentPrice = effectiveSupplierOfferPrice({
        agreementPriced: row.listPrice != null,
        listPrice: row.listPrice == null ? null : Number(row.listPrice),
        actualPrice: row.actualPrice == null ? null : Number(row.actualPrice),
        discountPercent: fields.discountPercent,
      });
      const primary = item.primaryOfferId ? await tx.inventorySupplierOffer.findFirst({
        where: { tenantId, inventoryItemId: item.id, counterpartyId: id,
          offerId: item.primaryOfferId, isActive: true },
      }) : null;
      // Keep the explicitly selected primary when linking another article
      // from its supplier; the alternate retains its own price.
      const data={
        ...linkStockIdentifiers(item,row.supplierSku,row.barcode),
        ...((!primary && !(preservePrimary && item.primaryOfferId)) || primary?.offerId===offerId
          ? {primaryOfferId:offerId,supplier:company.name,catalogName:row.name,
            ...(currentPrice==null ? {} : {referencePrice:currentPrice})} : {}),
      };
      await tx.inventoryItem.update({where:{id:item.id},data});
      Object.assign(item,data);
      await tx.$queryRaw`SELECT 1 AS saved FROM (SELECT inventory_capture_item_catalog_periods(${tenantId}, ${item.id})) AS periods`;
      return {offerId,itemId:item.itemId,code:item.code};
  }
}
