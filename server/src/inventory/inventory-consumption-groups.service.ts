import { randomUUID } from 'node:crypto';
import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma.service';
import { SaasAccessService } from '../saas-access/saas-access.service';
import { planProfessionalPurchaseOrder } from './professional-purchase-order-plan';
import { InventoryService } from './inventory.service';

type GroupInput = Record<string, unknown>;
@Injectable()
export class InventoryConsumptionGroupsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: SaasAccessService,
    private readonly inventory: InventoryService,
  ) {}

  private async assertAccess(tenantId: string) {
    const right = await this.access.resolveCapability(tenantId, 'inventory.consumption_groups.access');
    if (!right.enabled) throw new ForbiddenException('Группы расхода недоступны для этого аккаунта.');
  }

  private stockFacts(item: Record<string, any>) {
    // The Professional's canonical quantity/price owner receives raw current
    // purchase and physical facts, not a derived unit rate stripped of its
    // source. The UI and server group projection therefore use one formula.
    const { itemId,name,unit,receiptUnit,consumeUnit,packageQuantity,grossWeight,tareWeight,nominalQuantity,nominalUnit,
      conversionRules,balance,referencePrice,primaryOfferId,supplierOffers } = item;
    return { itemId,name,unit,receiptUnit,consumeUnit,packageQuantity,grossWeight,tareWeight,nominalQuantity,nominalUnit,
      conversionRules,balance,referencePrice,primaryOfferId,supplierOffers };
  }

  private async plan(tenantId: string, input: GroupInput) {
    const itemIds = Array.isArray(input.itemIds) && input.itemIds.length <= 500
      ? input.itemIds.filter(id=>typeof id==='string').map(id=>id.trim()) : [];
    const stock = itemIds.length ? await this.prisma.inventoryItem.findMany({
      where: { tenantId, itemId: { in: itemIds }, archivedAt: null },
      select: { itemId:true,name:true,unit:true,receiptUnit:true,packageQuantity:true,grossWeight:true,tareWeight:true,
        nominalQuantity:true,nominalUnit:true,conversionRules:true },
    }) : [];
    const plan = await planProfessionalPurchaseOrder('consumption-group-edit', {
      body: { name:input.name,unit:input.unit,itemIds:input.itemIds }, stock,
    });
    const allowed = new Set(stock.map(item=>item.itemId));
    if (typeof plan.name!=='string' || typeof plan.unit!=='string' || !Array.isArray(plan.itemIds) ||
      plan.itemIds.length!==allowed.size || plan.itemIds.some((id:string)=>!allowed.delete(id)))
      throw new BadRequestException('Некорректный план группы расхода.');
    return {name:plan.name as string,unit:plan.unit as string,itemIds:plan.itemIds as string[]};
  }

  async list(tenantId: string) {
    await this.assertAccess(tenantId);
    const groups = await this.prisma.inventoryConsumptionGroup.findMany({
      where: { tenantId, archivedAt: null }, orderBy: [{ name: 'asc' }, { createdAt: 'asc' }],
      select: { groupId:true,name:true,unit:true,itemIds:true },
    });
    if (!groups.length) return { groups: [] };
    const ids = new Set<unknown>(groups.flatMap(group => Array.isArray(group.itemIds) ? group.itemIds : []));
    const facts = await this.inventory.snapshot(tenantId);
    const plan = await planProfessionalPurchaseOrder('consumption-group-read', {
      groups, stock:facts.items.filter(item=>ids.has(item.itemId)).map(item=>this.stockFacts(item)),
    });
    if (!Array.isArray(plan.groups) || plan.groups.length !== groups.length)
      throw new BadRequestException('Некорректная проекция групп расхода.');
    return {groups:plan.groups};
  }

  async create(tenantId: string, body: GroupInput) {
    await this.assertAccess(tenantId);
    const { name, unit, itemIds } = await this.plan(tenantId,body);
    try {
      await this.prisma.inventoryConsumptionGroup.create({
        data: { tenantId, groupId: randomUUID(), name, unit, itemIds },
      });
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002')
        throw new ConflictException('Группа расхода с таким названием уже существует.');
      throw error;
    }
    return this.list(tenantId);
  }

  async update(tenantId: string, groupId: string, body: GroupInput) {
    await this.assertAccess(tenantId);
    const existing = await this.prisma.inventoryConsumptionGroup.findFirst({
      where: { tenantId, groupId, archivedAt: null },
    });
    if (!existing) throw new NotFoundException('Группа расхода не найдена.');
    if (body.archived === true) {
      await this.prisma.inventoryConsumptionGroup.update({
        where: { id: existing.id }, data: { archivedAt: new Date() },
      });
      return this.list(tenantId);
    }
    const { name, unit, itemIds } = await this.plan(tenantId,{
      name: body.name ?? existing.name,
      unit: body.unit ?? existing.unit,
      itemIds: body.itemIds ?? existing.itemIds,
    });
    try {
      await this.prisma.inventoryConsumptionGroup.update({
        where: { id: existing.id }, data: { name, unit, itemIds },
      });
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002')
        throw new ConflictException('Группа расхода с таким названием уже существует.');
      throw error;
    }
    return this.list(tenantId);
  }
}
