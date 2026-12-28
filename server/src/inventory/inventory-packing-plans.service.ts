import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma.service';
import { SaasAccessService } from '../saas-access/saas-access.service';

type Actor = { tenantId: string; platformAccountId: string };
type Row = Record<string, unknown>;
const fields = { id:true,name:true,workplaceId:true,storageLocationId:true,from:true,to:true,clients:true,extras:true,packed:true,createdAt:true,updatedAt:true } as const;

function object(value: unknown): Row {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new BadRequestException('Некорректные данные комплектации.');
  return value as Row;
}
function str(value: unknown, length: number, optional=false): string {
  if (optional && (value === undefined || value === null || value === '')) return '';
  if (typeof value !== 'string' || value.length > length || !value.trim() || /[\u0000-\u001f]/.test(value)) throw new BadRequestException('Некорректное поле комплектации.');
  return value.trim();
}
function list(value: unknown, limit: number): unknown[] {
  if (!Array.isArray(value) || value.length > limit) throw new BadRequestException('Некорректный список комплектации.');
  return value;
}
function quantity(value: unknown, allowZero=false): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value > 1e9 || (allowZero ? value < 0 : value <= 0))
    throw new BadRequestException('Некорректное количество.');
  return value;
}
function products(value: unknown, allowZero=false) {
  return list(value, 500).map(entry => {
    const row=object(entry);
    return {itemId:str(row.itemId,160),quantity:quantity(row.quantity,allowZero),unit:str(row.unit,40)};
  });
}
function recipeProducts(value: unknown) {
  return list(value, 500).map(entry => {
    const row=object(entry);
    const metadata: {groupName?: string; groupIndex?: number} = {};
    if (Object.hasOwn(row,'groupName')) {
      if (typeof row.groupName !== 'string' || row.groupName.length > 160 || /[\u0000-\u001f]/.test(row.groupName))
        throw new BadRequestException('Некорректное название группы рецепта.');
      metadata.groupName = row.groupName;
    }
    if (Object.hasOwn(row,'groupIndex')) {
      if (typeof row.groupIndex !== 'number' || !Number.isInteger(row.groupIndex) || row.groupIndex < 0 || row.groupIndex > 499)
        throw new BadRequestException('Некорректный номер группы рецепта.');
      metadata.groupIndex = row.groupIndex;
    }
    return {itemId:str(row.itemId,160,true),itemName:str(row.itemName,300,true),quantity:row.quantity==null?null:quantity(row.quantity),unit:str(row.unit,40,true),...metadata};
  });
}
function date(value: unknown) {
  const d=str(value,32,true);
  if (!d) return null;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(d) || !Number.isFinite(Date.parse(d)) || new Date(d).toISOString().slice(0,10)!==d)
    throw new BadRequestException('Некорректная дата комплектации.');
  return d;
}
function plan(value: unknown) {
  const body=object(value);
  if (JSON.stringify(body).length > 500000) throw new BadRequestException('План слишком большой.');
  const from=date(body.from), to=date(body.to);
  if (from && to && from > to) throw new BadRequestException('Проверьте даты.');
  const clients=list(body.clients,300).map(entry=>{
    const row=object(entry);
    return {key:str(row.key,160),personKey:str(row.personKey,160,true),personName:str(row.personName,300,true),
      procedureId:str(row.procedureId,160,true),procedureName:str(row.procedureName,300,true),
      recordId:str(row.recordId,160,true)||null,recipeRecordId:str(row.recipeRecordId,160,true)||null,
      recipeItems:recipeProducts(row.recipeItems)};
  });
  if (new Set(clients.map(row=>row.key)).size!==clients.length) throw new BadRequestException('Повторяющаяся строка плана.');
  return {name:str(body.name,160),workplaceId:str(body.workplaceId,160,true)||null,
    storageLocationId:str(body.storageLocationId,160,true)||null,from,to,clients,
    extras:products(body.extras),packed:products(body.packed,true)};
}
function id(value: unknown) {
  const result=str(value,36);
  if (!/^[\da-f]{8}-[\da-f]{4}-[1-8][\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/i.test(result))
    throw new BadRequestException('Некорректный номер плана.');
  return result.toLowerCase();
}
function revision(value: unknown) {
  const stamp=str(object(value).expectedUpdatedAt,40);
  const d=new Date(stamp);
  if (!Number.isFinite(d.getTime()) || stamp!==d.toISOString()) throw new BadRequestException('Не указана версия плана.');
  return d;
}
@Injectable()
export class InventoryPackingPlansService {
  constructor(private readonly db: PrismaService, private readonly access: SaasAccessService) {}
  private async authorize(actor: Actor) {
    if (!await this.db.membership.findUnique({where:{tenantId_platformAccountId:{tenantId:actor.tenantId,platformAccountId:actor.platformAccountId}}}))
      throw new ForbiddenException('Нет доступа к рабочему пространству.');
    const right=await this.access.resolveCapability(actor.tenantId,'inventory.packing.access');
    if (!right.enabled) throw new ForbiddenException('Комплектация недоступна для этого аккаунта.');
  }
  private async assertProducts(tenantId:string,data:ReturnType<typeof plan>) {
    if (data.workplaceId && !await this.db.workplace.findFirst({where:{tenantId,OR:[{key:data.workplaceId},{id:data.workplaceId}]},select:{id:true}}))
      throw new BadRequestException('Выберите своё рабочее пространство.');
    if (data.storageLocationId && data.storageLocationId !== 'primary' && !await this.db.inventoryStorageLocation.findFirst({where:{tenantId,OR:[{locationId:data.storageLocationId},{id:data.storageLocationId}]},select:{id:true}}))
      throw new BadRequestException('Выберите свой склад.');
    const ids=[...new Set([...data.extras,...data.packed].map(row=>row.itemId))];
    if (ids.length > 2000) throw new BadRequestException('Слишком много продуктов.');
    if (ids.length && await this.db.inventoryItem.count({where:{tenantId,itemId:{in:ids}}})!==ids.length)
      throw new BadRequestException('Выберите продукты из своего склада.');
  }
  async list(actor: Actor) {
    await this.authorize(actor);
    return {plans:await this.db.inventoryPackingPlan.findMany({where:{tenantId:actor.tenantId},select:fields,orderBy:{updatedAt:'desc'}})};
  }
  async create(actor: Actor, body: unknown) {
    await this.authorize(actor);
    const input=object(body), data=plan(input);
    const mode=await this.db.tenantAccess.findUnique({where:{tenantId:actor.tenantId},select:{commercialMode:true}});
    await this.assertProducts(actor.tenantId,data);
    const planId=input.id?id(input.id):randomUUID();
    try {
      return {plan:await this.db.inventoryPackingPlan.create({data:{...data,tenantId:actor.tenantId,id:planId,demoOrigin:mode?.commercialMode==='DEMO'},select:fields})};
    } catch (error) {
      if (!(error instanceof Prisma.PrismaClientKnownRequestError) || error.code!=='P2002') throw error;
      const existing=await this.db.inventoryPackingPlan.findUnique({where:{tenantId_id:{tenantId:actor.tenantId,id:planId}},select:fields});
      if (existing) {
        const {id:_id,createdAt:_created,updatedAt:_updated,...stored}=existing;
        if (isDeepStrictEqual(stored,data)) return {plan:existing};
      }
      throw new ConflictException('План уже существует с другими данными.');
    }
  }
  async update(actor: Actor, planId: string, body: unknown) {
    await this.authorize(actor);
    const key={tenantId:actor.tenantId,id:id(planId)}, expected=revision(body), data=plan(body);
    await this.assertProducts(actor.tenantId,data);
    return this.db.$transaction(async tx=>{
      const result=await tx.inventoryPackingPlan.updateMany({where:{...key,updatedAt:expected},
        data:{...data,updatedAt:new Date(Math.max(Date.now(),expected.getTime()+1))}});
      if (!result.count) {
        if (!await tx.inventoryPackingPlan.findUnique({where:{tenantId_id:key}})) throw new NotFoundException('План не найден.');
        throw new ConflictException('План был изменён. Обновите список.');
      }
      return {plan:await tx.inventoryPackingPlan.findUniqueOrThrow({where:{tenantId_id:key},select:fields})};
    });
  }
  async delete(actor: Actor, planId: string, body: unknown) {
    await this.authorize(actor);
    const key={tenantId:actor.tenantId,id:id(planId)}, expected=revision(body);
    const result=await this.db.inventoryPackingPlan.deleteMany({where:{...key,updatedAt:expected}});
    if (!result.count) {
      if (!await this.db.inventoryPackingPlan.findUnique({where:{tenantId_id:key}})) throw new NotFoundException('План не найден.');
      throw new ConflictException('План был изменён. Обновите список.');
    }
    return {id:key.id,deleted:true};
  }
}
