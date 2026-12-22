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
    const { itemId,name,unit,receiptUnit,packageQuantity,grossWeight,tareWeight,nominalQuantity,nominalUnit,conversionRules,balance,referencePrice,primaryOfferId } = item;
    const consumeUnit=item.consumeUnit||unit;
    const netPackageWeight=grossWeight==null?null:Math.max(0,Number(grossWeight)-Number(tareWeight??0));
    const supplierOffers=(item.supplierOffers||[]).filter((offer:Record<string,unknown>)=>offer.offerId===primaryOfferId);
    return { itemId,name,unit,receiptUnit,packageQuantity,grossWeight,tareWeight,netPackageWeight,nominalQuantity,nominalUnit,conversionRules,balance,
      referencePrice,primaryOfferId,consumeUnit,supplierOffers };
  }

  private async plan(tx: Prisma.TransactionClient, tenantId: string, input: GroupInput) {
    const itemIds = Array.isArray(input.itemIds) && input.itemIds.length <= 500
      ? input.itemIds.filter(id=>typeof id==='string').map(id=>id.trim()) : [];
    const stock = itemIds.length ? await tx.inventoryItem.findMany({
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
    const [facts,estimates]=await Promise.all([
      this.inventory.snapshot(tenantId),
      this.prisma.$queryRaw<Array<{groupId:string,unit:string,quantity:unknown}>>`
        WITH entries AS (
          SELECT n->>'groupId' AS "groupId", n->>'unit' AS unit,
            (n->>'quantity')::numeric AS quantity, r.data->>'date' AS day,n->>'occurredAt' AS occurred
          FROM "BusinessRecord" r
          CROSS JOIN LATERAL jsonb_array_elements(CASE
            WHEN jsonb_typeof(r.data->'consumptionGroupExpenses')='array'
              THEN r.data->'consumptionGroupExpenses' ELSE '[]'::jsonb END) n
          WHERE r."tenantId"=${tenantId} AND r.data->'consumablesPosted'='true'::jsonb
            AND jsonb_typeof(n->'quantity')='number'
        ), recounts AS (
          SELECT ig."groupId", max(m."occurredAt") AS at
          FROM "InventoryConsumptionGroup" ig
          JOIN "InventoryMovement" m ON m."tenantId"=ig."tenantId"
            AND m."sourceType"='inventory-count' AND m.kind='ADJUSTMENT' AND m.status='completed' AND m."occurredAt"<=now()
          JOIN "InventoryMovementLine" l ON l."tenantId"=ig."tenantId" AND l."inventoryMovementId"=m.id
            AND l."actualQuantity" IS NOT NULL
          JOIN "InventoryItem" i ON i.id=l."inventoryItemId" AND i."tenantId"=ig."tenantId"
            AND ig."itemIds" ? i."itemId"
          WHERE ig."tenantId"=${tenantId} AND ig."archivedAt" IS NULL
            AND EXISTS (SELECT 1 FROM entries e WHERE e."groupId"=ig."groupId")
          GROUP BY ig."groupId",m.id,ig."itemIds"
          HAVING count(DISTINCT i."itemId")=jsonb_array_length(ig."itemIds")
        ), checkpoints AS (
          SELECT "groupId",max(at) AS at FROM recounts GROUP BY "groupId"
        )
        SELECT e."groupId",e.unit,sum(e.quantity) AS quantity
        FROM entries e LEFT JOIN checkpoints c ON c."groupId"=e."groupId"
        WHERE c.at IS NULL OR CASE WHEN e.occurred IS NOT NULL THEN e.occurred::timestamptz>c.at
          ELSE e.day>=to_char(c.at AT TIME ZONE 'Europe/Moscow','YYYY-MM-DD') END
        GROUP BY e."groupId",e.unit ORDER BY e."groupId",e.unit
      `,
    ]);
    const plan = await planProfessionalPurchaseOrder('consumption-group-read', {
      groups, stock:facts.items.filter(item=>ids.has(item.itemId)).map(item=>this.stockFacts(item)),
      estimates:estimates.map(row=>({...row,quantity:Number(row.quantity)})),
    });
    if (!Array.isArray(plan.groups) || plan.groups.length !== groups.length)
      throw new BadRequestException('Некорректная проекция групп расхода.');
    return {groups:plan.groups};
  }

  async create(tenantId: string, body: GroupInput) {
    await this.assertAccess(tenantId);
    try {
      await this.prisma.$transaction(async tx => {
        await this.inventory.lockConsumptionMembership(tx,tenantId);
        const { name, unit, itemIds } = await this.plan(tx,tenantId,body);
        await tx.inventoryConsumptionGroup.create({
          data: { tenantId, groupId: randomUUID(), name, unit, itemIds },
        });
      },{timeout:30000});
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002')
        throw new ConflictException('Группа расхода с таким названием уже существует.');
      throw error;
    }
    return this.list(tenantId);
  }

  async update(tenantId: string, groupId: string, body: GroupInput) {
    await this.assertAccess(tenantId);
    try {
      await this.prisma.$transaction(async tx => {
        await this.inventory.lockConsumptionMembership(tx,tenantId);
        const existing = await tx.inventoryConsumptionGroup.findFirst({
          where: { tenantId, groupId, archivedAt: null },
        });
        if (!existing) throw new NotFoundException('Группа расхода не найдена.');
        if (body.archived === true) {
          await tx.inventoryConsumptionGroup.update({
            where: { id: existing.id }, data: { archivedAt: new Date() },
          });
          return;
        }
        const { name, unit, itemIds } = await this.plan(tx,tenantId,{
          name: body.name ?? existing.name,
          unit: body.unit ?? existing.unit,
          itemIds: body.itemIds ?? existing.itemIds,
        });
        await tx.inventoryConsumptionGroup.update({
          where: { id: existing.id }, data: { name, unit, itemIds },
        });
      },{timeout:30000});
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002')
        throw new ConflictException('Группа расхода с таким названием уже существует.');
      throw error;
    }
    return this.list(tenantId);
  }
}
