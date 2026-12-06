import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { createHash, timingSafeEqual } from 'node:crypto';
import { PrismaService } from '../prisma.service';

type Db = PrismaService | Prisma.TransactionClient;
type Session = { platformAccountId: string; tenantId: string; role: string };
const FIELD_SELECT = {
  id: true, itemId: true, name: true, unit: true, receiptUnit: true, consumeUnit: true, saleUnit: true,
  nominalUnit: true, thresholdUnit: true, nominalQuantity: true, packageQuantity: true, grossWeight: true,
  tareWeight: true, consumeQuantity: true, saleQuantity: true, referencePrice: true, baseUnitPrice: true,
  canConsume: true, canSell: true, primaryOfferId: true, conversionRules: true, updatedAt: true,
} as const;
const STRINGS = new Set(['unit','receiptUnit','consumeUnit','saleUnit','nominalUnit','thresholdUnit']);
const QUANTITIES = new Set(['nominalQuantity','packageQuantity','grossWeight','tareWeight','consumeQuantity','saleQuantity']);
const BOOLS = new Set(['canConsume','canSell']);
const FIELD_NAMES = new Set([...STRINGS,...QUANTITIES,...BOOLS,'referencePrice','conversionRules']);
const LEGACY_PRICE_TRIGGERS = ['inventory_card_unit_cost','inventory_card_cost_period','inventory_offer_unit_cost','inventory_materialized_record_cost','inventory_record_date_cost'];
const plain = (value: any): value is Record<string,any> => !!value && typeof value === 'object' && !Array.isArray(value);
const own = (o: object,k: string) => Object.prototype.hasOwnProperty.call(o,k);
function decimal(value: unknown, precision: number, scale: number) {
  if(value===null)return null;
  if((typeof value!=='number'&&typeof value!=='string')||String(value).length>80)
    throw new BadRequestException('Некорректное десятичное значение.');
  let d: Prisma.Decimal;
  try { d=new Prisma.Decimal(value); } catch { throw new BadRequestException('Некорректное десятичное значение.'); }
  if(!d.isFinite()||d.isNegative()||d.decimalPlaces()>scale||d.gte(new Prisma.Decimal(10).pow(precision-scale)))
    throw new BadRequestException('Значение вне диапазона поля.');
  return d;
}
function date(value: unknown) {
  if(typeof value!=='string'||!/^\d{4}-\d{2}-\d{2}$/.test(value))throw new BadRequestException('Некорректная дата.');
  const result=new Date(value+'T00:00:00Z');
  if(!Number.isFinite(result.getTime())||result.toISOString().slice(0,10)!==value)throw new BadRequestException('Некорректная дата.');
  return result;
}
function text(value: unknown, limit: number, nullable=false) {
  if(value===null&&nullable)return null;
  if(typeof value!=='string'||!value.trim()||value.length>limit)throw new BadRequestException('Некорректное текстовое поле.');
  return value;
}
function patchFields(input: unknown) {
  if(!plain(input))throw new BadRequestException('Некорректный набор полей.');
  const patch: any={};
  for(const [key,value] of Object.entries(input)) {
    if(!FIELD_NAMES.has(key))throw new BadRequestException('Недопустимое поле хранения: '+key);
    if(STRINGS.has(key))patch[key]=text(value,24,key!=='unit');
    else if(QUANTITIES.has(key))patch[key]=decimal(value,14,3);
    else if(key==='referencePrice')patch[key]=decimal(value,14,4);
    else if(BOOLS.has(key)){
      if(typeof value!=='boolean')throw new BadRequestException('Некорректное логическое поле.');
      patch[key]=value;
    }else{
      if(value===null){patch[key]=Prisma.DbNull;continue;}
      if(!Array.isArray(value)||value.length>20)throw new BadRequestException('Некорректный формат массива.');
      patch[key]=value.map(r=>{
        if(!plain(r)||Object.keys(r).some(k=>!['unit','stockPerUnit'].includes(k))||
          typeof r.unit!=='string'||!r.unit.trim()||r.unit.length>24||
          typeof r.stockPerUnit!=='number'||!Number.isFinite(r.stockPerUnit)||r.stockPerUnit<=0)
          throw new BadRequestException('Некорректный формат записи.');
        return {unit:r.unit,stockPerUnit:r.stockPerUnit};
      });
    }
  }
  return patch;
}
function writeSet(input: unknown) {
  if(!plain(input)||Object.keys(input).some(k=>!['expectedVersion','patch','periods','baseUnitPrice'].includes(k))||
      typeof input.expectedVersion!=='string'||!/^[a-f0-9]{64}$/.test(input.expectedVersion)||
      !Array.isArray(input.periods)||input.periods.length>10000||!own(input,'baseUnitPrice'))
    throw new BadRequestException('Некорректный набор записей.');
  const patch=patchFields(input.patch), seen=new Set<string>();
  const periods=input.periods.map(p=>{
    if(!plain(p)||Object.keys(p).some(k=>!['effectiveFrom','unitCost','catalogId'].includes(k))||
      !own(p,'unitCost')||!own(p,'catalogId'))throw new BadRequestException('Некорректная запись периода.');
    const effectiveFrom=date(p.effectiveFrom);
    if(seen.has(p.effectiveFrom))throw new BadRequestException('Повтор ключа периода.');
    seen.add(p.effectiveFrom);
    return {effectiveFrom,unitCost:decimal(p.unitCost,14,4),catalogId:text(p.catalogId,200,true)};
  });
  return {expectedVersion:input.expectedVersion,patch,periods,baseUnitPrice:decimal(input.baseUnitPrice,14,4)};
}

// Persistence interface: no effective-price selection, unit conversion or business arithmetic.
@Injectable()
export class WarehouseStorageService {
  constructor(private readonly prisma: PrismaService) {}
  async authorize(session: Session, key: unknown) {
    const expected=process.env.WAREHOUSE_STORAGE_KEY;
    if(process.env.WAREHOUSE_STORAGE_ENABLED!=='1'||!expected||expected.length<32)
      throw new ServiceUnavailableException('Контур хранения не подключён.');
    const actual=typeof key==='string'?key:'';
    const a=Buffer.from(actual),b=Buffer.from(expected);
    if(a.length!==b.length||!timingSafeEqual(a,b))throw new ForbiddenException('Требуется серверный доступ.');
    if(!session?.tenantId||!session.platformAccountId)throw new ForbiddenException();
    const [membership,access]=await Promise.all([
      this.prisma.membership.findUnique({where:{tenantId_platformAccountId:{tenantId:session.tenantId,platformAccountId:session.platformAccountId}},select:{role:true}}),
      this.prisma.tenantAccess.findUnique({where:{tenantId:session.tenantId},select:{status:true}}),
    ]);
    if(membership?.role!=='OWNER'||access?.status!=='ACTIVE')throw new ForbiddenException('Рабочее пространство недоступно.');
  }
  private async facts(db: Db,tenantId: string,itemId: string) {
    const item=await db.inventoryItem.findFirst({where:{tenantId,itemId,archivedAt:null},select:FIELD_SELECT});
    if(!item)throw new NotFoundException('Складская позиция не найдена.');
    const [offers,periods,movementCount]=await Promise.all([
      db.inventorySupplierOffer.findMany({where:{tenantId,inventoryItemId:item.id,isActive:true},
        select:{offerId:true,supplier:true,counterpartyId:true,catalogItemId:true,listPrice:true,discountPercent:true,actualPrice:true,agreementPriced:true,unitsPerOffer:true,isActive:true},orderBy:{offerId:'asc'}}),
      db.inventoryUnitCostPeriod.findMany({where:{tenantId,inventoryItemId:item.id},
        select:{effectiveFrom:true,unitCost:true,catalogId:true},orderBy:{effectiveFrom:'asc'}}),
      db.inventoryMovementLine.count({where:{tenantId,inventoryItemId:item.id}}),
    ]);
    const linked=offers.find(o=>o.offerId===item.primaryOfferId)?.catalogItemId;
    const source=linked?await db.inventoryCounterpartyCatalogItem.findFirst({where:{tenantId,id:linked},select:{priceListId:true}}):null;
    const {id,...publicItem}=item;
    const data={item:publicItem,offers,periods,movementCount,linkedCatalogId:source?.priceListId??null};
    const version=createHash('sha256').update(JSON.stringify(data)).digest('hex');
    return {id,state:{...data,version}};
  }
  async read(tenantId: string,itemId: string) {
    return (await this.prisma.$transaction(tx=>this.facts(tx,tenantId,itemId),{isolationLevel:Prisma.TransactionIsolationLevel.RepeatableRead})).state;
  }
  async save(tenantId: string,itemId: string,input: unknown) {
    const command=writeSet(input);
    try {
      return await this.prisma.$transaction(async tx=>{
        // Fail closed until old price writers are retired.
        const triggers=await tx.$queryRawUnsafe<{name:string}[]>(
          "SELECT tgname::text AS name FROM pg_trigger WHERE NOT tgisinternal AND tgenabled <> 'D' AND tgname::text=ANY($1::text[])", LEGACY_PRICE_TRIGGERS);
        if(triggers.length)throw new ServiceUnavailableException('Старый механизм записи цен ещё активен.');
        await tx.$queryRawUnsafe("SELECT 1 AS locked FROM (SELECT pg_advisory_xact_lock(hashtext($1),hashtext($2))) AS guard",tenantId,'warehouse-storage:'+itemId);
        const before=await this.facts(tx,tenantId,itemId);
        if(before.state.version!==command.expectedVersion)throw new ConflictException('Карточка изменилась. Обновите данные.');
        const catalogIds=[...new Set(command.periods.map(p=>p.catalogId).filter((id):id is string=>id!==null))];
        if(catalogIds.length!==await tx.inventoryCounterpartyPriceList.count({where:{tenantId,id:{in:catalogIds}}}))
          throw new BadRequestException('Источник периода не принадлежит рабочему пространству.');
        await tx.inventoryItem.update({where:{id:before.id},data:{...command.patch,baseUnitPrice:command.baseUnitPrice}});
        await tx.inventoryUnitCostPeriod.deleteMany({where:{tenantId,inventoryItemId:before.id,
          effectiveFrom:{notIn:command.periods.map(p=>p.effectiveFrom)}}});
        for(const row of command.periods)await tx.inventoryUnitCostPeriod.upsert({
          where:{tenantId_inventoryItemId_effectiveFrom:{tenantId,inventoryItemId:before.id,effectiveFrom:row.effectiveFrom}},
          create:{tenantId,inventoryItemId:before.id,...row},
          update:{unitCost:row.unitCost,catalogId:row.catalogId},
        });
        return (await this.facts(tx,tenantId,itemId)).state;
      },{isolationLevel:Prisma.TransactionIsolationLevel.Serializable,timeout:20000});
    }catch(error){
      if(error instanceof Prisma.PrismaClientKnownRequestError&&error.code==='P2034')
        throw new ConflictException('Карточка изменилась. Повторите после обновления.');
      throw error;
    }
  }
}
