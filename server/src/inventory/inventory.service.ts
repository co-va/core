import { flushProfessionalWarehouseCosts,readProfessionalWarehouseRate } from './professional-warehouse-cost-storage';
import { planProfessionalPurchaseOrder } from './professional-purchase-order-plan';
import { Prisma } from '@prisma/client';
import { readProfessionalRecordStockFacts } from './professional-record-stock-facts';
import { captureOwnedState, restoreOwnedState, TransferState } from '../data-transfer/restore-state';
import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { createHash, randomUUID } from 'node:crypto';
import { InventoryCriteriaService } from './inventory-criteria.service';
import { PrismaService } from '../prisma.service';
import { FinanceService } from '../finance/finance.service';
import { assertStockBarcodeAvailable, stockIdentifierPairs } from './inventory-identity';

type AnyRecord = Record<string, any>;
type PurchaseOrderWithLines = Prisma.InventoryPurchaseOrderGetPayload<{include:{lines:true}}>;
type Tx = AnyRecord;
const PRIMARY_STORAGE = 'primary';
function purchaseListStage(availability: string): number | undefined {
  if(availability==='active')return 0;
  if(availability==='deferred')return 1;
  if(!/^deferred:[1-9]\d{0,9}$/.test(availability))return undefined;
  const stage=Number(availability.slice(9));
  return stage>=2&&stage<=2147483647?stage:undefined;
}

type PreparedLine = {
  itemId: string;
  quantity: number;
  storageLocationId: string;
  // Only when explicitly supplied; legacy movements already use stock units.
  quantityUnit: string;
  direction: 'IN' | 'OUT';
  unitCost: number | null;
  expectedQuantity: number | null;
  actualQuantity: number | null;
  containerDelta: number | null;
  expectedContainerCount: number | null;
  actualContainerCount: number | null;
  supplier: string;
  offerId: string;
  listPrice: number | null;
  discountPercent: number | null;
  note: string;
};

const EPSILON = 0.000001;

function objectValue(value: unknown): AnyRecord {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as AnyRecord : {};
}

function text(value: unknown): string {
  return String(value ?? '').trim();
}

function optionalText(value: unknown): string {
  return text(value);
}

function numberValue(value: unknown, fallback = 0): number {
  const parsed = Number(String(value ?? '').replace(',', '.'));
  return Number.isFinite(parsed) ? parsed : fallback;
}

function nonNegative(value: unknown, fallback = 0): number {
  return Math.max(0, numberValue(value, fallback));
}

function nullableNonNegative(value: unknown): number | null {
  if (value == null || value === '') return null;
  const parsed = numberValue(value, NaN);
  return Number.isFinite(parsed) ? Math.max(0, parsed) : null;
}

function optionalOfferAmount(value: unknown, label: string, maximum = Infinity): number | null {
  if (value == null || String(value).trim() === '') return null;
  const parsed = Number(String(value).replace(',', '.'));
  if (!Number.isFinite(parsed) || parsed < 0 || parsed > maximum) {
    throw new BadRequestException(`${label}: неверное значение`);
  }
  return parsed;
}

function offerPackSize(value: unknown): number {
  const result = optionalOfferAmount(value, 'Количество в предложении');
  if (result === null || result <= 0) {
    throw new BadRequestException('Количество в предложении должно быть больше нуля');
  }
  return result;
}

function dateValue(value: unknown, fallback = new Date()): Date {
  if (!value) return fallback;
  // Internal movement callers pass a Date; String(Date) loses milliseconds.
  // Preserve the actual timestamp for chronological checkpoints and replay.
  const parsed = value instanceof Date ? new Date(value.getTime()) : new Date(String(value));
  return Number.isNaN(parsed.getTime()) ? fallback : parsed;
}

function optionalDate(value: unknown, title: string): Date | null {
  if (value == null || value === '') return null;
  const result = new Date(String(value));
  if (Number.isNaN(result.getTime())) throw new BadRequestException(title + ': неверная дата.');
  return result;
}
function decimalNumber(value: unknown): number {
  const parsed = Number(value ?? 0);
  return Number.isFinite(parsed) ? parsed : 0;
}

@Injectable()
export class InventoryService {
  transferState(tx: Prisma.TransactionClient, tenantId: string) { return captureOwnedState(tx, tenantId, ['InventoryClassificationGroup', 'InventoryItem', 'InventorySupplierOffer', 'InventoryLot', 'InventoryMovement', 'InventoryMovementLine', 'InventoryMovementAllocation', 'InventoryPurchaseOrder', 'InventoryPurchaseOrderLine']); }
  restoreTransfer(tx: Prisma.TransactionClient, tenantId: string, before: TransferState, after: TransferState, checkOnly = false) { return restoreOwnedState(tx,tenantId,['InventoryClassificationGroup', 'InventoryItem', 'InventorySupplierOffer', 'InventoryLot', 'InventoryMovement', 'InventoryMovementLine', 'InventoryMovementAllocation', 'InventoryPurchaseOrder', 'InventoryPurchaseOrderLine'],before,after,checkOnly); }

  constructor(private readonly prisma: PrismaService, private readonly finance: FinanceService,
    private readonly criteria: InventoryCriteriaService) {}

  private async storageGroupFacts(tx: Tx, tenantId: string) {
    await tx.$queryRaw`SELECT 1 AS locked FROM (SELECT pg_advisory_xact_lock(hashtext(${tenantId}), hashtext('inventory-classification'))) AS guard`;
    return tx.inventoryClassificationGroup.findMany({
      where: { tenantId }, select: { groupId: true, parentGroupId: true, name: true, position: true, archivedAt: true },
      orderBy: { id: 'asc' },
    });
  }

  private async writeStorageGroupPlan(tx: Tx, tenantId: string, facts: AnyRecord[], plan: AnyRecord, newIds: string[]) {
    const known = new Set(facts.map(row => row.groupId)), proposed = new Set(newIds), written = new Set<string>();
    const actions = plan.actions;
    if (!Array.isArray(actions) || actions.length > Math.max(1, newIds.length))
      throw new BadRequestException('Некорректный план группы склада.');
    for (const row of actions) {
      if (typeof row?.groupId !== 'string' || written.has(row.groupId) ||
          (row.action === 'create' ? !proposed.delete(row.groupId)
            : !['restore','update','archive'].includes(row.action) || !known.has(row.groupId)) ||
          (['create','update'].includes(row.action) && (!row.name || typeof row.name !== 'string' ||
            typeof row.parentGroupId !== 'string' || (row.parentGroupId && !known.has(row.parentGroupId)))) ||
          (row.action === 'update' && (!Number.isSafeInteger(row.position) || row.position < 0)))
        throw new BadRequestException('Некорректный план группы склада.');
      written.add(row.groupId);
      known.add(row.groupId);
    }
    for (const row of actions) {
      if (row.action === 'create') {
        await tx.inventoryClassificationGroup.create({
          data: { tenantId, groupId: row.groupId, parentGroupId: row.parentGroupId, name: row.name },
        });
        continue;
      }
      const data = row.action === 'restore' ? { archivedAt: null } : row.action === 'archive' ? { archivedAt: new Date() }
        : { name: row.name, parentGroupId: row.parentGroupId, position: row.position };
      await tx.inventoryClassificationGroup.updateMany({ where: { tenantId, groupId: row.groupId }, data });
    }
  }

  private async resolveItemGroup(owner: Tx, tenantId: string, raw: AnyRecord, current?: AnyRecord) {
    if (current && !['classificationGroupId','manufacturer','category','productType'].some(key => key in raw)) return undefined;
    const groups = await this.storageGroupFacts(owner, tenantId);
    const newIds = [randomUUID(),randomUUID(),randomUUID()];
    const onlyGroups = (source: AnyRecord) => Object.fromEntries(
      ['classificationGroupId','manufacturer','category','productType'].filter(key => key in source).map(key => [key,source[key]]));
    const plan = await planProfessionalPurchaseOrder('classification-group', {
      operation: 'resolve', input: onlyGroups(raw), prior: current ? onlyGroups(current) : null, groups, newIds,
    });
    if (plan.groupId !== null && !groups.some((row: AnyRecord) => row.groupId === plan.groupId) &&
        !newIds.includes(plan.groupId))
      throw new BadRequestException('Некорректная группа складской позиции.');
    await this.writeStorageGroupPlan(owner, tenantId, groups, plan, newIds);
    return plan.groupId;
  }

  async listClassificationGroups(tenantId: string) {
    const rows = await this.prisma.inventoryClassificationGroup.findMany({
      where: { tenantId, archivedAt: null },
      orderBy: [{ position: 'asc' }, { name: 'asc' }],
    });
    return rows.map(row => ({
      groupId: row.groupId, parentGroupId: row.parentGroupId, name: row.name, position: row.position,
    }));
  }

  async createClassificationGroup(tenantId: string, body: unknown) {
    const source = objectValue(body);
    await this.prisma.$transaction(async (tx: Tx) => {
      const groups = await this.storageGroupFacts(tx, tenantId), newIds = [randomUUID()];
      const plan = await planProfessionalPurchaseOrder('classification-group', {
        operation: 'create', input: { name: source.name, parentGroupId: source.parentGroupId }, groups, newIds,
      });
      await this.writeStorageGroupPlan(tx, tenantId, groups, plan, newIds);
    }, { timeout: 15000 });
    return this.listClassificationGroups(tenantId);
  }

  async updateClassificationGroup(tenantId: string, groupId: string, body: unknown) {
    const source = objectValue(body);
    await this.prisma.$transaction(async (tx: Tx) => {
      const groups = await this.storageGroupFacts(tx, tenantId);
      const group = groups.find((row: AnyRecord) => row.groupId === groupId && !row.archivedAt);
      if (!group) throw new NotFoundException('Группа не найдена.');
      const member = source.archived === true ? await tx.inventoryItem.findFirst({
        where: { tenantId, classificationGroupId: groupId }, select: { id: true },
      }) : null;
      const input = Object.fromEntries(['name','position','parentGroupId','archived'].filter(key => key in source)
        .map(key => [key, source[key]]));
      const plan = await planProfessionalPurchaseOrder('classification-group', {
        operation: 'update', input, groupId, groups, member: Boolean(member),
      });
      await this.writeStorageGroupPlan(tx, tenantId, groups, plan, []);
    }, { timeout: 15000 });
    return this.listClassificationGroups(tenantId);
  }

  // Recipe entry must not query balances, lots, orders or movement history.
  // Read only the catalogue facts needed to identify the product and its unit.
  async consumptionCatalog(tenantId: string, pricing = false) {
    if (pricing) {
      const {items} = await this.snapshot(tenantId, [], true);
      return {items: items.map(({balance, locationBalances, locationContainerCounts, stocktakeTotals, ...item}) => item)};
    }
    const items = await this.prisma.inventoryItem.findMany({
      where: {tenantId, archivedAt: null},
      orderBy: [{manufacturer: 'asc'}, {position: 'asc'}, {name: 'asc'}],
      select: {itemId: true, name: true, manufacturer: true, sku: true, barcode: true,
        code: true, identifierPairs: true, position: true, unit: true, consumeUnit: true, canConsume: true},
    });
    return {items: items.map(item => ({...item, identifierPairs: stockIdentifierPairs(item)}))};
  }

  async snapshot(tenantId: string, acknowledgedMovementIds:string[] = [], catalogOnly = false) {
    // Read the price pair first, before other warehouse queries occupy pool
    // connections. Bound parallel reads; the snapshot is still exact and no
    // failed section is silently replaced by an empty warehouse.
    const priceSnapshot = await this.prisma.$transaction([
      this.prisma.inventoryItem.findMany({
        where: { tenantId, archivedAt: null },
        orderBy: [{ manufacturer: 'asc' }, { position: 'asc' }, { name: 'asc' }],
      }),
      this.prisma.inventoryCostRefresh.findMany({ where: { tenantId }, select: { inventoryItemId: true } }),
    ], { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead });
    const [supplierOffers, classificationGroups] = await Promise.all([
      this.prisma.inventorySupplierOffer.findMany({
        where: { tenantId, isActive: true },
        orderBy: [{ supplier: 'asc' }, { updatedAt: 'desc' }],
      }),
      this.prisma.inventoryClassificationGroup.findMany({
        where: { tenantId, archivedAt: null }, orderBy: [{ position: 'asc' }, { name: 'asc' }],
      }),
    ]);
    const [lots, recentMovements, movementTotals] = await Promise.all([
      catalogOnly ? [] : this.prisma.inventoryLot.findMany({
        where: { tenantId, quantityRemaining: { gt: 0 } },
        orderBy: [{ receivedAt: 'asc' }, { createdAt: 'asc' }],
      }),
      catalogOnly ? [] : this.prisma.inventoryMovement.findMany({
        where: { tenantId, sourceType: { not: 'inventory-purchase-order-cancelled' } },
        orderBy: [{ occurredAt: 'desc' }, { createdAt: 'desc' }],
        take: 600,
      }),
      catalogOnly ? [] : this.prisma.inventoryMovementLine.groupBy({
        by: ['inventoryItemId', 'storageLocationId', 'direction'],
        where: { tenantId },
        _sum: { quantity: true, containerDelta: true },
      }),
    ]);
    const [orders, storageLocations, resourceProgress] = await Promise.all([
      catalogOnly ? [] : this.prisma.inventoryPurchaseOrder.findMany({
        where: { tenantId },
        include: { lines: { orderBy: { position: 'asc' } } },
        orderBy: [{ createdAt: 'desc' }, { orderId: 'asc' }],
      }),
      catalogOnly ? [] : this.prisma.inventoryStorageLocation.findMany({ where: { tenantId }, orderBy: { name: 'asc' } }),
      catalogOnly ? [] : this.prisma.inventoryResourceProgress.findMany({ where: { tenantId } }),
    ]);
    const [resourceEvents, locationTargets, supplierClaims] = await Promise.all([
      catalogOnly ? [] : this.prisma.inventoryResourceEvent.findMany({ where: { tenantId }, orderBy: { occurredAt: 'desc' }, take: 200 }),
      catalogOnly ? [] : this.prisma.inventoryLocationTarget.findMany({ where: { tenantId } }),
      catalogOnly ? [] : this.prisma.inventorySupplierClaim.findMany({ where: { tenantId }, orderBy: { createdAt: 'desc' } }),
    ]);
    const [claimSettlements, stocktakeTotals] = await Promise.all([
      catalogOnly ? [] : this.prisma.inventorySupplierClaimSettlement.findMany({ where: { tenantId }, orderBy: { occurredAt: 'desc' } }),
      catalogOnly ? [] : this.prisma.inventoryMovementLine.groupBy({by:['inventoryItemId','direction'],where:{tenantId,storageLocationId:PRIMARY_STORAGE,actualQuantity:{not:null},movement:{kind:'ADJUSTMENT'}},_sum:{quantity:true,containerDelta:true},_count:{_all:true,actualContainerCount:true}}),
    ]);

    // A just-written old document may fall outside the recent history window.
    // Return its exact acknowledgement without limiting historical posting.
    const movements = [...recentMovements];
    const missingAcknowledgements=acknowledgedMovementIds.filter(id=>!movements.some(movement=>movement.movementId===id));
    if(missingAcknowledgements.length)movements.push(...await this.prisma.inventoryMovement.findMany({where:{tenantId,movementId:{in:missingAcknowledgements}}}));
    const [items, pendingPrices] = priceSnapshot;
    const pending = new Set(pendingPrices.map(row=>row.inventoryItemId));

    // The UI requests only the latest 600 movements. Fetch line details
    // for those movements alone; old lines were already counted above.
    const lines = movements.length ? await this.prisma.inventoryMovementLine.findMany({
      where: { tenantId, inventoryMovementId: { in: movements.map(movement => movement.id) } },
      orderBy: { position: 'asc' },
    }) : [];

    // Receipt supplier is a historical fact on the originating lot, not the
    // item's current supplier. Read exact inbound allocations, including fully
    // consumed lots, for the visible receipt documents only.
    const receiptIds = new Set(movements.filter(movement => movement.kind === 'RECEIPT').map(movement => movement.id));
    const receiptLines = lines.filter(line => receiptIds.has(line.inventoryMovementId) && line.direction === 'IN' && decimalNumber(line.quantity) > 0);
    const receiptAllocations = receiptLines.length
      ? await this.prisma.inventoryMovementAllocation.findMany({
        where: { tenantId, inventoryMovementLineId: { in: receiptLines.map(line => line.id) }, lot: { tenantId } },
        select: { inventoryMovementLineId: true, lot: { select: { supplier: true, inventoryItemId: true } } },
      }) : [];
    const allocationsByLine = new Map<string, AnyRecord[]>();
    for (const allocation of receiptAllocations) {
      const group = allocationsByLine.get(allocation.inventoryMovementLineId) || [];
      group.push(allocation.lot);
      allocationsByLine.set(allocation.inventoryMovementLineId, group);
    }
    const suppliersByMovement = new Map<string, Set<string>>();
    const incompleteReceipts = new Set<string>();
    for (const line of receiptLines) {
      const linked = allocationsByLine.get(line.id) || [];
      if (!linked.length || linked.some(lot => lot.inventoryItemId !== line.inventoryItemId || !text(lot.supplier))) {
        incompleteReceipts.add(line.inventoryMovementId);
        continue;
      }
      const names = suppliersByMovement.get(line.inventoryMovementId) || new Set<string>();
      for (const lot of linked) names.add(text(lot.supplier));
      suppliersByMovement.set(line.inventoryMovementId, names);
    }

    const balances = new Map<string, number>();
    const byStorage = new Map<string, Map<string, number>>();
    const byStorageContainers = new Map<string, Map<string, number>>();
    movementTotals.forEach((line: AnyRecord) => {
      const quantity = decimalNumber(line._sum.quantity);
      const signed = line.direction === 'OUT' ? -quantity : quantity;
      balances.set(line.inventoryItemId, (balances.get(line.inventoryItemId) || 0) + signed);
      const site = line.storageLocationId || PRIMARY_STORAGE;
      const perItem = byStorage.get(line.inventoryItemId) || new Map<string, number>();
      perItem.set(site, (perItem.get(site) || 0) + signed);
      byStorage.set(line.inventoryItemId, perItem);
      if (line._sum.containerDelta != null) {
        const units = byStorageContainers.get(line.inventoryItemId) || new Map<string, number>();
        units.set(site, (units.get(site) || 0) + Number(line._sum.containerDelta));
        byStorageContainers.set(line.inventoryItemId, units);
      }
    });
    const stocktakeByItem=new Map<string,{surplus:number;shortage:number;observations:number;containerDiscrepancy:number;containerObservations:number}>();
    for(const row of stocktakeTotals as AnyRecord[]){
      const value=stocktakeByItem.get(row.inventoryItemId)||{surplus:0,shortage:0,observations:0,containerDiscrepancy:0,containerObservations:0};
      if(row.direction==='OUT')value.shortage+=decimalNumber(row._sum?.quantity);
      else value.surplus+=decimalNumber(row._sum?.quantity);
      value.observations+=Number(row._count?._all)||0;
      value.containerObservations+=Number(row._count?.actualContainerCount)||0;
      value.containerDiscrepancy+=Number(row._sum?.containerDelta)||0;
      stocktakeByItem.set(row.inventoryItemId,value);
    }
    const resourceByItem = new Map<string, AnyRecord[]>();
    for (const progress of resourceProgress as AnyRecord[]) {
      const list = resourceByItem.get(progress.inventoryItemId) || [];
      list.push({ storageLocationId: progress.storageLocationId, progress: decimalNumber(progress.progress) });
      resourceByItem.set(progress.inventoryItemId, list);
    }

    // Each supplier mini-card needs the name of ITS linked catalog row,
    // not the primary supplier name kept on the inventory item itself.
    const supplierCatalogIds = [...new Set(supplierOffers
      .map(offer => offer.catalogItemId).filter((id): id is string => Boolean(id)))];
    const supplierCatalogRows = supplierCatalogIds.length
      ? await this.prisma.inventoryCounterpartyCatalogItem.findMany({
        where: { tenantId, id: { in: supplierCatalogIds } },
        select: { id: true, name: true, retailPrice: true, barcode: true },
      }) : [];
    const supplierCatalogNames = new Map(supplierCatalogRows.map(row => [row.id, row.name]));
    const supplierCatalogRetail = new Map(supplierCatalogRows.map(row => [row.id, row.retailPrice]));
    const supplierCatalogBarcodes = new Map(supplierCatalogRows.map(row => [row.id,row.barcode]));

    const itemByInternal = new Map(items.map((item: AnyRecord) => [item.id, item]));
    const offersByItem = new Map<string, AnyRecord[]>();
    supplierOffers.forEach((offer: AnyRecord) => {
      const rows = offersByItem.get(offer.inventoryItemId) || [];
      rows.push({
        offerId: offer.offerId,
        supplier: offer.supplier,
        counterpartyId: offer.counterpartyId || null,
        catalogItemId: offer.catalogItemId || null,
        catalogName: offer.catalogItemId ? supplierCatalogNames.get(offer.catalogItemId) || '' : '',
        catalogRetailPrice: offer.catalogItemId && supplierCatalogRetail.get(offer.catalogItemId) != null ? decimalNumber(supplierCatalogRetail.get(offer.catalogItemId)) : null,
        listPrice: offer.listPrice == null ? null : decimalNumber(offer.listPrice),
        discountPercent: offer.discountPercent == null ? null : decimalNumber(offer.discountPercent),
        actualPrice: offer.actualPrice == null ? null : decimalNumber(offer.actualPrice),
        unitsPerOffer: offer.unitsPerOffer == null ? null : decimalNumber(offer.unitsPerOffer),
        agreementPriced: offer.agreementPriced === true,
        supplierSku: offer.supplierSku,
        barcode: supplierCatalogBarcodes.get(offer.catalogItemId) || '',
        note: offer.note,
      });
      offersByItem.set(offer.inventoryItemId, rows);
    });

    const movementById = new Map(movements.map(movement=>[movement.id,movement]));
    const linesByMovement = new Map<string, AnyRecord[]>();
    lines.forEach((line: AnyRecord) => {
      const group = linesByMovement.get(line.inventoryMovementId) || [];
      const item = itemByInternal.get(line.inventoryItemId) as AnyRecord | undefined;
      const movement = movementById.get(line.inventoryMovementId);
      const refreshing = pending.has(line.inventoryItemId) && Boolean(movement?.recordId || movement?.sourceType==='record-consumption') &&
        ((movement?.kind==='CONSUMPTION' && line.direction==='OUT') ||
          (movement?.kind==='CORRECTION' && movement.sourceType==='record-consumption'));
      group.push({
        lineId: line.lineId,
        itemId: item?.itemId || '',
        name: item?.name || '',
        manufacturer: item?.manufacturer || '',
        unit: item?.unit || '',
        direction: line.direction,
        quantity: decimalNumber(line.quantity),
        unitCost: refreshing || line.costKnown === false ? null : decimalNumber(line.unitCost),
        amount: refreshing || line.costKnown === false ? null : decimalNumber(line.amount),
        expectedQuantity: line.expectedQuantity == null ? null : decimalNumber(line.expectedQuantity),
        actualQuantity: line.actualQuantity == null ? null : decimalNumber(line.actualQuantity),
        containerDelta: line.containerDelta == null ? null : Number(line.containerDelta),
        storageLocationId: line.storageLocationId || PRIMARY_STORAGE,
        expectedContainerCount: line.expectedContainerCount == null ? null : Number(line.expectedContainerCount),
        actualContainerCount: line.actualContainerCount == null ? null : Number(line.actualContainerCount),
        note: line.note,
      });
      linesByMovement.set(line.inventoryMovementId, group);
    });

    const targetsByItem = new Map<string, AnyRecord[]>();
    for (const row of locationTargets as AnyRecord[]) {
      const values = targetsByItem.get(row.inventoryItemId) || [];
      values.push({ locationId: row.locationId, targetStock: decimalNumber(row.targetStock) });
      targetsByItem.set(row.inventoryItemId, values);
    }
    const classificationById = new Map((classificationGroups as AnyRecord[])
      .map(row => [row.groupId, row]));
    const pathFor = (id: string): string[] => {
      const values: string[] = [], visited = new Set<string>();
      while (id && !visited.has(id) && values.length < 64) {
        visited.add(id);
        const row = classificationById.get(id) as AnyRecord | undefined;
        if (!row) break;
        values.unshift(row.name);
        id = row.parentGroupId || '';
      }
      return values;
    };
    const returnDocuments=orders.length?await this.prisma.inventoryMovement.findMany({
      where:{tenantId,sourceType:'inventory-supplier-return',kind:'SUPPLIER_RETURN',orderReturnSequence:{not:null}},
      select:{movementId:true,sourceId:true,orderReturnSequence:true,occurredAt:true},orderBy:{orderReturnSequence:'asc'},
    }):[];
    const returnsByRoot=new Map<string,typeof returnDocuments>();
    for(const doc of returnDocuments){
      const group=returnsByRoot.get(doc.sourceId)||[];
      group.push(doc);returnsByRoot.set(doc.sourceId,group);
    }
    const orderById=new Map<string,AnyRecord>((orders as AnyRecord[]).map(order=>[order.orderId,order]));
    const childByRoot=new Map<string,string>((orders as AnyRecord[]).filter(order=>order.parentOrderId)
      .map(order=>[order.parentOrderId,order.orderId]));
    const shortNumber=(order:AnyRecord|undefined)=>order?.displaySequence?String(order.displaySequence).padStart(3,'0'):'';
    const lineKey=(line:AnyRecord)=>JSON.stringify([text(line.itemId),text(line.offerId),text(line.sku),text(line.barcode)]);
    const undoIds=(order:AnyRecord)=>{
      const parent=orderById.get(order.parentOrderId);
      if(order.status!=='formed'||parent?.status!=='formed'||parent.supplier!==order.supplier)return [];
      const details=Array.isArray(order.deferredDetails)?order.deferredDetails.filter((row:unknown)=>row && typeof row==='object' && !Array.isArray(row)):[];
      const recorded=new Set(details.filter((row:AnyRecord)=>row.kind==='unavailable'&&row.undoSource)
        .map((row:AnyRecord)=>lineKey(row.undoSource)));
      return order.lines.filter((line:AnyRecord)=>recorded.has(lineKey(line))).map((line:AnyRecord)=>line.id);
    };
    return {
      classificationGroups: (classificationGroups as AnyRecord[]).map(row => ({
        groupId: row.groupId, parentGroupId: row.parentGroupId,
        name: row.name, position: row.position,
      })),
      items: items.map((item: AnyRecord) => {
        const grossWeight = item.grossWeight == null ? null : decimalNumber(item.grossWeight);
        const tareWeight = item.tareWeight == null ? null : decimalNumber(item.tareWeight);
        const itemOffers = offersByItem.get(item.id) || [];
        return {
          itemId: item.itemId,
          code: item.code,
          identifierPairs: stockIdentifierPairs(item),
          position: item.position,
          classificationGroupId: item.classificationGroupId || null,
          criteriaValues: item.criteriaValues || {},
          classificationPath: pathFor(item.classificationGroupId || ''),

          name: item.name,
          catalogName: item.catalogName || '',
          nominalQuantity: item.nominalQuantity == null ? null : decimalNumber(item.nominalQuantity),
          nominalUnit: item.nominalUnit,
          receiptUnit: item.receiptUnit,
          containerMode: item.containerMode,
          thresholdUnit: item.thresholdUnit,
          conversionRules: item.conversionRules || [],
          resourceLimit: item.resourceLimit == null ? null : decimalNumber(item.resourceLimit),
          resourceUnit: item.resourceUnit,
          resourceStockQuantity: item.resourceStockQuantity == null ? null : decimalNumber(item.resourceStockQuantity),
          resourceExhaustionAction: item.resourceExhaustionAction,
          serviceStartAt: item.serviceStartAt,
          serviceEndAt: item.serviceEndAt,
          resourceProgress: resourceByItem.get(item.id) || [],
          locationBalances: [...(byStorage.get(item.id) || new Map([[PRIMARY_STORAGE, 0]])).entries()].map(([locationId, balance]) => ({ locationId, balance: Math.round(balance * 1000) / 1000 })),
          locationContainerCounts: [...(byStorageContainers.get(item.id) || new Map()).entries()].map(
            ([locationId, containers]) => ({ locationId, containers }),
          ),
          manufacturer: item.manufacturer,
          productType: item.productType,
          unit: item.unit,
          category: item.category,
          sku: item.sku,
          barcode: item.barcode,
          location: item.location,
          supplier: item.supplier,
          minStock: item.minStock == null ? null : decimalNumber(item.minStock),
          targetStock: item.targetStock == null ? null : decimalNumber(item.targetStock),
          targetStockMode: item.targetStockMode === 'locations' ? 'locations' : 'overall',
          locationTargets: targetsByItem.get(item.id) || [],
          packageQuantity: item.packageQuantity == null ? null : decimalNumber(item.packageQuantity),
          containerCount: item.containerCount == null ? null : Number(item.containerCount),
          stocktakeTotals: stocktakeByItem.get(item.id)??null,
          grossWeight,
          tareWeight,
          referencePrice: item.referencePrice == null ? null : decimalNumber(item.referencePrice),
          primaryOfferId: item.primaryOfferId || null,
          baseUnitPrice: pending.has(item.id) || item.baseUnitPrice == null ? null : decimalNumber(item.baseUnitPrice),
          pricingPending: pending.has(item.id),
          lastPurchasePrice: item.lastPurchasePrice == null ? null : decimalNumber(item.lastPurchasePrice),
          supplierOffers: itemOffers,
          trackLots: item.trackLots,
          canConsume: item.canConsume,
          canSell: item.canSell,
          consumeUnit: item.consumeUnit,
          consumeQuantity: item.consumeQuantity == null ? null : decimalNumber(item.consumeQuantity),
          saleUnit: item.saleUnit,
          saleQuantity: item.saleQuantity == null ? null : decimalNumber(item.saleQuantity),
          saleMarkupMode: item.saleMarkupMode || 'percent',
          saleMarkupValue: item.saleMarkupValue == null ? null : decimalNumber(item.saleMarkupValue),
          salePrice: item.salePrice == null ? null : decimalNumber(item.salePrice),
          balance: balances.get(item.id) || 0,
          createdAt: item.createdAt,
          updatedAt: item.updatedAt,
        };
      }),
      storageLocations: [
        { locationId: PRIMARY_STORAGE, name: 'Основное', archivedAt: null, isPrimary: true },
        ...(storageLocations as AnyRecord[]).map((row) => ({ locationId: row.locationId, name: row.name, archivedAt: row.archivedAt, isPrimary: false })),
      ],
      resourceEvents: (resourceEvents as AnyRecord[]).map((row) => ({
        eventId: row.eventId, itemId: itemByInternal.get(row.inventoryItemId)?.itemId || '',
        storageLocationId: row.storageLocationId, quantity: decimalNumber(row.quantity),
        resourceUnit: row.resourceUnit, writeOffMovementId: row.writeOffMovementId,
        occurredAt: row.occurredAt, note: row.note,
      })),
      supplierClaims: (supplierClaims as AnyRecord[]).map(row => ({
        claimId: row.claimId, orderId: row.orderId, itemId: row.itemId, orderLineId: row.orderLineId || '',
        sourceKind: row.sourceKind, packages: row.packages,
        amount: decimalNumber(row.amount), settledAmount: decimalNumber(row.settledAmount),
        outstanding: Math.round((decimalNumber(row.amount) - decimalNumber(row.settledAmount)) * 100) / 100,
        reason: row.reason, movementId: row.movementId, createdAt: row.createdAt,
      })),
      supplierClaimSettlements: (claimSettlements as AnyRecord[]).map(row => ({
        settlementId: row.settlementId, claimId: row.claimId, kind: row.kind,
        amount: decimalNumber(row.amount), walletId: row.walletId,
        occurredAt: row.occurredAt, financeOperationId: row.financeOperationId,
      })),
      orders: orders.map((order: AnyRecord) => ({
        orderId: order.orderId,
        displayNumber: order.parentOrderId?shortNumber(orderById.get(order.parentOrderId))+'-01':shortNumber(order),
        parentOrderId: order.parentOrderId||'',
        followUpOrderId: childByRoot.get(order.orderId)||'',
        draftListSupported: !order.parentOrderId&&order.status==='formed'&&!childByRoot.has(order.orderId),
        stageLifecycleSupported: !order.parentOrderId&&order.status==='formed'&&!childByRoot.has(order.orderId),
        stageLifecycle: Object.entries(objectValue(objectValue(order.stageLifecycle).stages)).map(([key,value])=>{
          const stage=objectValue(value),receipt=objectValue(stage.receipt);
          return {stage:Number(key),status:stage.status,paidAt:stage.paidAt,financeOperationId:stage.financeOperationId,
            supplierInvoiceNumber:stage.supplierInvoiceNumber,receivedAt:receipt.receivedAt,receiptMovementId:receipt.receiptMovementId,
            receiptTargetStage:receipt.targetStage,receiptCommandSignature:text(receipt.signature),receiptDetails:stage.status==='received'?{actual:receipt.actual,differences:receipt.differences}:null};
        }),
        returnDocuments: (returnsByRoot.get(order.orderId)||[]).map(doc=>({movementId:doc.movementId,occurredAt:doc.occurredAt,
          displayNumber:shortNumber(order.parentOrderId?orderById.get(order.parentOrderId):order)+'-'+String(doc.orderReturnSequence).padStart(2,'0')})),
        receiptCommandSignature:text(objectValue(order.receiptDetails).signature),
        receiptDetails: order.receiptDetails && (Array.isArray(objectValue(order.receiptDetails).actual)||Array.isArray(objectValue(order.receiptDetails).differences))
          ? {actual:objectValue(order.receiptDetails).actual,differences:objectValue(order.receiptDetails).differences} : null,
        deferredDetails: (Array.isArray(order.deferredDetails)?order.deferredDetails.filter((row:unknown)=>row && typeof row==='object' && !Array.isArray(row)):[]).map(({undoSource:_,...row}:AnyRecord)=>row),
        linkedOrderActionsSupported: Boolean(order.parentOrderId&&order.status==='formed'&&orderById.has(order.parentOrderId)),
        undoTransferLineIds: undoIds(order),
        reconciliationSupported: true,
        status: order.status,
        supplier: order.supplier,
        note: order.note,
        supplierInvoiceNumber: order.supplierInvoiceNumber,
        paymentAllocationsSupported: true,
        paymentCancellationSupported: true,
        receivedOrderCancellationSupported: true,
        financeOperationId: order.financeOperationId,
        receiptMovementId: order.receiptMovementId,
        paidAt: order.paidAt,
        receivedAt: order.receivedAt,
        createdAt: order.createdAt,
        updatedAt: order.updatedAt,
        total: Math.round((order.lines || []).reduce((sum: number, line: AnyRecord) =>
          sum + Number(line.packages) * decimalNumber(line.packPrice), 0) * 100) / 100,
        lines: (order.lines || []).map((line: AnyRecord) => ({
          lineId: line.id,
          availability: line.availability,
          sku: line.sku,
          barcode: line.barcode,
          itemId: line.itemId,
          name: line.name,
          manufacturer: line.manufacturer,
          unit: line.unit,
          packageSize: decimalNumber(line.packageSize),
          packages: line.packages,
          packPrice: decimalNumber(line.packPrice),
          offerId: line.offerId,
        })),
      })),
      lots: lots.map((lot: AnyRecord) => ({
        lotId: lot.lotId,
        itemId: (itemByInternal.get(lot.inventoryItemId) as AnyRecord | undefined)?.itemId || '',
        quantityReceived: decimalNumber(lot.quantityReceived),
        quantityRemaining: decimalNumber(lot.quantityRemaining),
        unitCost: lot.costKnown === false ? null : decimalNumber(lot.unitCost),
        listPrice: lot.listPrice == null ? null : decimalNumber(lot.listPrice),
        discountPercent: lot.discountPercent == null ? null : decimalNumber(lot.discountPercent),
        receivedAt: lot.receivedAt,
        expiresAt: lot.expiresAt,
        supplier: lot.supplier,
        note: lot.note,
      })),
      movements: movements.map((movement: AnyRecord) => ({
        movementId: movement.movementId,
        kind: movement.kind,
        status: movement.status,
        sourceType: movement.sourceType,
        sourceId: movement.sourceId,
        originalMovementId: movement.originalMovementId,
        personKey: movement.personKey,
        personUei: movement.personUei,
        recordId: movement.recordId,
        procedureKey: movement.procedureKey,
        workplaceKey: movement.workplaceKey,
        supplier: incompleteReceipts.has(movement.id) ? '' : [...(suppliersByMovement.get(movement.id) || [])].sort().join(', '),
        note: movement.note,
        occurredAt: movement.occurredAt,
        recordedAt: movement.createdAt,
        lines: linesByMovement.get(movement.id) || [],
      })),
    };
  }


  // Purchase orders are stored independently of movements. Only receiving one
  // paid order posts a canonical RECEIPT, inside the same database transaction.
  private async planPurchaseOrderStorageRows(tx: Tx, tenantId:string, body:unknown, supplier:string='', currentLines:AnyRecord[]|null=null) {
    // Limit the payload, fetch tenant-scoped facts, and check references
    // before storage. Supplier/price/pack selection belongs to Professional.
    const input=Array.isArray(body)?body.map(row=>{
      const value=objectValue(row);
      return {itemId:text(value.itemId),offerId:value.offerId,sku:value.sku,barcode:value.barcode,
        packages:value.packages,packPrice:value.packPrice,...(currentLines&&text(value.lineId)?{lineId:text(value.lineId)}:{})};
    }):[];
    if(input.length>500)throw new BadRequestException('Слишком много позиций заказа.');
    const ids=[...new Set(input.map(row=>row.itemId).filter(Boolean))].sort();
    const items=ids.length?await tx.inventoryItem.findMany({where:{tenantId,itemId:{in:ids},archivedAt:null},
      select:{id:true,itemId:true,name:true,manufacturer:true,unit:true,packageQuantity:true,primaryOfferId:true,
        sku:true,barcode:true,referencePrice:true,supplier:true},orderBy:{itemId:'asc'}}):[];
    const itemById=new Map<string,string>(items.map((item:AnyRecord)=>[item.id,item.itemId]));
    const active=itemById.size?await tx.inventorySupplierOffer.findMany({where:{tenantId,inventoryItemId:{in:[...itemById.keys()]},isActive:true},
      select:{inventoryItemId:true,offerId:true,supplier:true,catalogItemId:true,supplierSku:true,listPrice:true,
        actualPrice:true,discountPercent:true,agreementPriced:true,unitsPerOffer:true},orderBy:{offerId:'asc'}}):[];
    const catalogIds=[...new Set<string>(active.map((offer:AnyRecord)=>text(offer.catalogItemId)).filter(Boolean))];
    const catalog=catalogIds.length?await tx.inventoryCounterpartyCatalogItem.findMany({
      where:{tenantId,id:{in:catalogIds}},select:{id:true,barcode:true},
    }):[];
    const barcodes=new Map<string,string>(catalog.map((row:AnyRecord)=>[row.id,text(row.barcode)]));
    const offers=active.map(({inventoryItemId,catalogItemId,...offer}:AnyRecord)=>({
      ...offer,itemId:itemById.get(inventoryItemId),catalogBarcode:barcodes.get(catalogItemId)||'',
    }));
    const rows=await planProfessionalPurchaseOrder('lines',{lines:input,items:items.map(({id,...item}:AnyRecord)=>item),offers,supplier,...(currentLines?{currentLines:currentLines.map(row=>this.purchaseLineFacts(row))}:{})});
    if(!Array.isArray(rows)||rows.length!==input.length)throw new BadRequestException('Неполный план заказа.');
    const activeOffers=new Map<string,string>(offers.map((offer:AnyRecord)=>[offer.offerId,offer.itemId]));
    return rows.map((row:AnyRecord,position:number)=>{
      if(!row||row.itemId!==input[position].itemId||![...itemById.values()].includes(row.itemId)||
        row.position!==position||(row.offerId&&activeOffers.get(row.offerId)!==row.itemId)||
        typeof row.name!=='string'||typeof row.manufacturer!=='string'||typeof row.unit!=='string'||
        typeof row.sku!=='string'||typeof row.barcode!=='string'||typeof row.offerId!=='string'||
        !Number.isSafeInteger(row.packages)||row.packages<1||row.packages>100000||
        !Number.isFinite(row.packPrice)||row.packPrice<0||row.packPrice>100000000||
        !Number.isFinite(row.packageSize)||row.packageSize<0)
        throw new BadRequestException('Некорректный план позиции заказа.');
      const {itemId,name,manufacturer,unit,packageSize,packages,packPrice,offerId,sku,barcode}=row;
      return {tenantId,itemId,name,manufacturer,unit,packageSize,packages,packPrice,offerId,sku,barcode,position};
    });
  }

  private async planPurchaseOrderSupplier(tx:Tx,tenantId:string,id:string){
    const companies=await tx.inventoryCounterparty.findMany({where:{tenantId,archivedAt:null},
      select:{id:true,name:true},orderBy:{id:'asc'}});
    const plan=await planProfessionalPurchaseOrder('supplier',{companies,id});
    const result=companies.find((row:{id:string;name:string})=>row.id===id);
    if(!plan||plan.id!==id||!result||result.name!==plan.supplier)throw new BadRequestException('Некорректный контрагент.');
    return result.name;
  }

  // Data-only adapter for the Professional transfer/receipt plan.
  private purchaseLineFacts(line: AnyRecord) {
    return {id:line.id,itemId:line.itemId,name:line.name,manufacturer:line.manufacturer,
      unit:line.unit,packages:line.packages,packPrice:decimalNumber(line.packPrice),
      packageSize:decimalNumber(line.packageSize),offerId:line.offerId,sku:line.sku,barcode:line.barcode};
  }

  private linkedOrderFacts(order: AnyRecord | null) {
    return order?{orderId:order.orderId,parentOrderId:order.parentOrderId,supplier:order.supplier,status:order.status,
      financeOperationId:order.financeOperationId,lines:order.lines.map((line:AnyRecord)=>this.purchaseLineFacts(line))}:null;
  }

  private lockLinkedPurchaseOrder(tx:Tx,tenantId:string,parentOrderId:string) {
    return tx.inventoryPurchaseOrder.findUnique({where:{tenantId_parentOrderId:{tenantId,parentOrderId}},
      include:{lines:{orderBy:{position:'asc'}}}});
  }

  private purchasePlanRows(value:unknown,allowed:Set<string>) {
    if(!Array.isArray(value)||value.length>500)throw new BadRequestException('Некорректный состав заказа.');
    const seen=new Set<string>();
    return value.map((row:AnyRecord,position:number)=>{
      const itemId=text(row?.itemId),offerId=text(row?.offerId);
      const identity=JSON.stringify([itemId,offerId,text(row?.sku),text(row?.barcode)]);
      if(!allowed.has(itemId)||seen.has(identity)||!Number.isSafeInteger(row?.packages)||row.packages<1||row.packages>100000||
        !Number.isFinite(row.packPrice)||row.packPrice<0||row.packPrice>100000000||
        !Number.isFinite(row.packageSize)||row.packageSize<0||!text(row.unit)||!text(row.name))
        throw new BadRequestException('Некорректная строка заказа.');
      seen.add(identity);
      return {itemId,offerId,name:text(row.name),manufacturer:text(row.manufacturer),unit:text(row.unit),
        sku:text(row.sku),barcode:text(row.barcode),packages:row.packages,packPrice:row.packPrice,packageSize:row.packageSize,position};
    });
  }

  private async persistLinkedPurchaseOrder(tx:Tx,tenantId:string,order:AnyRecord,child:AnyRecord|null,decision:AnyRecord) {
    const next=objectValue(decision.followUp);
    if(order.parentOrderId||next.parentOrderId!==order.orderId||next.supplier!==order.supplier||
      (next.orderId||null)!==(child?.orderId||null)||child&&child.status!=='formed')
      throw new BadRequestException('Допзаказ изменился. Обновите список.');
    const allowed=new Set<string>([...order.lines,...(child?.lines||[])].map((line:AnyRecord)=>line.itemId));
    const lines=this.purchasePlanRows(next.lines,allowed);
    if(!lines.length||!Array.isArray(decision.differences))throw new BadRequestException('Пустой допзаказ.');
    const previous=Array.isArray(child?.deferredDetails)?child.deferredDetails:[];
    const packed=new Map<string,AnyRecord>(),recorded:AnyRecord[]=[];
    for(const row of [...previous,...decision.differences] as AnyRecord[]){
      if(!allowed.has(text(row.itemId))||!['unavailable','shortage'].includes(text(row.kind))||
        !Number.isSafeInteger(row.packages)||row.packages<1||!Number.isFinite(row.amount)||row.amount<0)
        throw new BadRequestException('Некорректная отметка недовоза.');
      if(row.kind==='unavailable'&&row.undoSource){
        const source=objectValue(row.undoSource);
        if(source.itemId!==row.itemId||source.packages!==row.packages||!Number.isSafeInteger(source.position)||source.position<0||
          !Number.isFinite(source.packPrice)||source.packPrice<0)throw new BadRequestException('Некорректная исходная позиция.');
        recorded.push({itemId:row.itemId,kind:row.kind,packages:row.packages,amount:row.amount,undoSource:source});
        continue;
      }
      const key=JSON.stringify([row.itemId,row.kind]);
      const old=packed.get(key);
      packed.set(key,{itemId:row.itemId,kind:row.kind,packages:(old?.packages||0)+row.packages,
        amount:Math.round(((old?.amount||0)+row.amount)*100)/100});
    }
    const before=child?{lines:child.lines.map((line:AnyRecord)=>this.purchaseLineFacts(line)),deferredDetails:previous}:null;
    const deferredDetails=[...packed.values(),...recorded] as Prisma.InputJsonValue;
    if(child){
      const changed=await tx.inventoryPurchaseOrder.updateMany({where:{id:child.id,tenantId,status:'formed',updatedAt:child.updatedAt},
        data:{deferredDetails}});
      if(changed.count!==1)throw new BadRequestException('Допзаказ изменился. Обновите список.');
      await tx.inventoryPurchaseOrderLine.deleteMany({where:{tenantId,purchaseOrderId:child.id}});
      await tx.inventoryPurchaseOrderLine.createMany({data:lines.map(row=>({...row,tenantId,purchaseOrderId:child.id}))});
      const saved=await tx.inventoryPurchaseOrder.findUniqueOrThrow({where:{id:child.id}});
      return {orderId:saved.orderId,updatedAt:saved.updatedAt.toISOString(),before};
    }
    const saved=await tx.inventoryPurchaseOrder.create({data:{
      tenantId,orderId:randomUUID(),parentOrderId:order.orderId,supplier:order.supplier,deferredDetails,
      lines:{create:lines.map(row=>({...row,tenantId}))},
    }});
    return {orderId:saved.orderId,updatedAt:saved.updatedAt.toISOString(),before};
  }

  async deferPurchaseOrder(tenantId:string,orderId:string,body:unknown,preview=false) {
    const command=objectValue(body),expected=new Date(text(command.expectedUpdatedAt));
    if(!Number.isFinite(expected.getTime())||!Array.isArray(command.entries)||command.entries.length>500)
      throw new BadRequestException('Откройте заказ заново перед переносом.');
    await this.prisma.$transaction(async(tx:Tx)=>{
      await tx.$queryRaw`SELECT id FROM "InventoryPurchaseOrder" WHERE "tenantId"=${tenantId} AND "orderId"=${orderId} FOR UPDATE`;
      const order=await tx.inventoryPurchaseOrder.findUnique({where:{tenantId_orderId:{tenantId,orderId}},
        include:{lines:{orderBy:{position:'asc'}}}});
      if(!order||order.status!=='formed'||order.stageLifecycle||order.updatedAt.getTime()!==expected.getTime()||
        order.lines.some((line:AnyRecord)=>line.availability&&line.availability!=='active'))
        throw new BadRequestException('Заказ изменился. Откройте его заново.');
      const child=await this.lockLinkedPurchaseOrder(tx,tenantId,orderId);
      const plan=await planProfessionalPurchaseOrder('purchase-order-deferral',{
        stage:'before-payment',order:this.linkedOrderFacts(order),followUp:this.linkedOrderFacts(child),entries:command.entries,
      },{preview});
      const remaining=this.purchasePlanRows(plan.remaining,new Set<string>(order.lines.map((line:AnyRecord)=>line.itemId)));
      await this.persistLinkedPurchaseOrder(tx,tenantId,order,child,plan);
      await tx.inventoryPurchaseOrderLine.deleteMany({where:{tenantId,purchaseOrderId:order.id}});
      if(remaining.length)await tx.inventoryPurchaseOrderLine.createMany({data:remaining.map(row=>({...row,tenantId,purchaseOrderId:order.id}))});
      await tx.inventoryPurchaseOrder.update({where:{id:order.id},data:{updatedAt:new Date()}});
    },{timeout:20000,maxWait:10000});
    return this.snapshot(tenantId);
  }

  async adjustLinkedPurchaseOrder(tenantId:string,orderId:string,body:unknown,preview=false) {
    const raw=objectValue(body), parentId=text(raw.parentOrderId), expected=new Date(text(raw.expectedUpdatedAt));
    if(!parentId||orderId===parentId||!Number.isFinite(expected.getTime())||!Array.isArray(raw.lineIds)||
      !raw.lineIds.length||raw.lineIds.length>500||!['restore','remove'].includes(text(raw.mode)))
      throw new BadRequestException('Откройте допзаказ заново.');
    await this.prisma.$transaction(async(tx:Tx)=>{
      // Same parent-then-child lock order as receipt cancellation.
      await tx.$queryRaw`SELECT id FROM "InventoryPurchaseOrder" WHERE "tenantId"=${tenantId} AND "orderId"=${parentId} FOR UPDATE`;
      await tx.$queryRaw`SELECT id FROM "InventoryPurchaseOrder" WHERE "tenantId"=${tenantId} AND "orderId"=${orderId} FOR UPDATE`;
      const root=await tx.inventoryPurchaseOrder.findUnique({where:{tenantId_orderId:{tenantId,orderId:parentId}},
        include:{lines:{orderBy:{position:'asc'}}}});
      const child=await this.lockLinkedPurchaseOrder(tx,tenantId,parentId);
      if(!root||root.parentOrderId||!child||child.orderId!==orderId||child.status!=='formed'||
        child.updatedAt.getTime()!==expected.getTime()||child.financeOperationId||child.receiptMovementId||
        (raw.mode==='restore'&&(root.status!=='formed'||root.financeOperationId||root.receiptMovementId)))
        throw new ConflictException('Допзаказ изменился. Откройте его заново.');
      const plan=await planProfessionalPurchaseOrder('purchase-order-deferral',{
        stage:'adjust-follow-up',mode:raw.mode,order:this.linkedOrderFacts(root),followUp:this.linkedOrderFacts(child),
        entries:raw.lineIds.map((lineId:unknown)=>({lineId:text(lineId)})),details:child.deferredDetails||[],
      },{preview});
      if(!plan||plan.restoreOriginal!==(raw.mode==='restore')||!Array.isArray(plan.deferredDetails))
        throw new BadRequestException('Некорректный план изменения допзаказа.');
      type PurchaseRow={itemId:string};
      const childFacts=child.lines as PurchaseRow[], rootFacts=root.lines as PurchaseRow[];
      const childRows=this.purchasePlanRows(plan.followUpLines,new Set(childFacts.map(line=>line.itemId)));
      if(plan.restoreOriginal){
        const rootRows=this.purchasePlanRows(plan.remaining,new Set([...rootFacts,...childFacts].map(line=>line.itemId)));
        await tx.inventoryPurchaseOrderLine.deleteMany({where:{tenantId,purchaseOrderId:root.id}});
        if(rootRows.length)await tx.inventoryPurchaseOrderLine.createMany({data:rootRows.map(row=>({...row,tenantId,purchaseOrderId:root.id}))});
        await tx.inventoryPurchaseOrder.update({where:{id:root.id},data:{updatedAt:new Date()}});
      }
      if(childRows.length){
        await tx.inventoryPurchaseOrderLine.deleteMany({where:{tenantId,purchaseOrderId:child.id}});
        await tx.inventoryPurchaseOrderLine.createMany({data:childRows.map(row=>({...row,tenantId,purchaseOrderId:child.id}))});
        await tx.inventoryPurchaseOrder.update({where:{id:child.id},data:{deferredDetails:plan.deferredDetails as Prisma.InputJsonValue}});
      }else await tx.inventoryPurchaseOrder.delete({where:{id:child.id}});
    },{timeout:20000,maxWait:10000});
    return this.snapshot(tenantId);
  }

  async createPurchaseOrder(tenantId: string, body: unknown) {
    const raw = objectValue(body);
    const orderId = randomUUID();
    await this.prisma.$transaction(async (tx: Tx) => {
      const lines = await this.planPurchaseOrderStorageRows(tx, tenantId, raw.lines, optionalText(raw.supplier));
      const counter=await tx.inventoryPurchaseOrderCounter.upsert({where:{tenantId},
        create:{tenantId,nextSequence:2},update:{nextSequence:{increment:1}}});
      await tx.inventoryPurchaseOrder.create({
        data: {
          tenantId, orderId, displaySequence:counter.nextSequence-1, supplier: optionalText(raw.supplier), note: optionalText(raw.note),
          lines: { create: lines },
        },
      });
    },{timeout:12000});
    return this.snapshot(tenantId);
  }

  private async lockPurchaseOrder(tx: Tx, tenantId: string, orderId: string) {
    await tx.$queryRaw`SELECT id FROM "InventoryPurchaseOrder" WHERE "tenantId"=${tenantId} AND "orderId"=${orderId} FOR UPDATE`;
    return tx.inventoryPurchaseOrder.findUnique({
      where: { tenantId_orderId: { tenantId, orderId } },
      select: { id: true, status: true, updatedAt: true, stageLifecycle:true },
    });
  }

  private async approvePurchaseOrderChange(action: string, order: AnyRecord | null, expected?: Date) {
    if(Object.keys(objectValue(objectValue(order?.stageLifecycle).stages)).length)
      throw new ConflictException('Откройте нужный неоплаченный список заказа.');
    const plan = await planProfessionalPurchaseOrder('purchase-order-change', {
      action, status: order?.status ?? null,
      ...(expected ? { expectedAt: expected, updatedAt: order?.updatedAt, received: Boolean(order?.receiptMovementId) } : {}),
    });
    if (plan.accept !== true || !order)
      throw new BadRequestException('Некорректный план изменения заказа.');
    return order;
  }

  async updatePurchaseOrder(tenantId: string, orderId: string, body: unknown) {
    const raw = objectValue(body);
    if(Object.hasOwn(raw,'stage'))return this.updatePurchaseOrderStage(tenantId,orderId,raw);
    await this.prisma.$transaction(async (tx: Tx) => {
      const current = await this.lockPurchaseOrder(tx, tenantId, orderId);
      if(raw.expectedUpdatedAt!=null&&(!current||current.updatedAt.getTime()!==Date.parse(text(raw.expectedUpdatedAt))))
        throw new ConflictException('Заказ изменился. Откройте его заново.');
      const order = await this.approvePurchaseOrderChange('edit', current);
      const before=await tx.inventoryPurchaseOrderLine.findMany({where:{tenantId,purchaseOrderId:order.id}});
      const ids=new Map<string,AnyRecord>(before.map((row:AnyRecord)=>[text(row.id),row]));
      const hasDeferred=before.some((row:AnyRecord)=>row.availability&&row.availability!=='active');
      const lines = await this.planPurchaseOrderStorageRows(tx, tenantId, raw.lines, optionalText(raw.supplier));
      const requested=Array.isArray(raw.lines)?raw.lines:[];
      const used=new Set<string>();
      const planned=lines.map((line,index)=>{
        const requestedId=text(objectValue(requested[index]).lineId);
        const stored=requestedId?ids.get(requestedId):undefined;
        if(requestedId&&(!stored||used.has(requestedId)))
          throw new ConflictException('Список заказа изменился. Откройте его заново.');
        if(stored)used.add(requestedId);
        const requestedAvailability=text(objectValue(requested[index]).availability);
        if(!stored&&requestedAvailability&&purchaseListStage(requestedAvailability)==null)
          throw new BadRequestException('Некорректное состояние позиции.');
        const availability=stored?.availability||(requestedAvailability||'active');
        return {...line,availability,...(stored?{id:requestedId}:{})};
      });
      if(hasDeferred&&!requested.some((row:unknown)=>text(objectValue(row).lineId)))
        throw new ConflictException('Обновите Professional перед редактированием списка.');
      await tx.inventoryPurchaseOrder.update({
        where: { id: order.id }, data: { supplier: optionalText(raw.supplier), note: optionalText(raw.note) },
      });
      await tx.inventoryPurchaseOrderLine.deleteMany({ where: { tenantId, purchaseOrderId: order.id } });
      await tx.inventoryPurchaseOrderLine.createMany({ data: planned.map(line => ({ ...line, purchaseOrderId: order.id })) });
    }, { timeout: 20000 });
    return this.snapshot(tenantId);
  }

  async updateOrderLineAvailability(tenantId:string,orderId:string,body:unknown) {
    const raw=objectValue(body),expected=new Date(text(raw.expectedUpdatedAt));
    if(!Number.isFinite(expected.getTime())||!Array.isArray(raw.changes)||!raw.changes.length||raw.changes.length>500)
      throw new BadRequestException('Обновите список заказа.');
    const selected=new Map<string,string>();
    for(const value of raw.changes){
      const row=objectValue(value),id=text(row.lineId),availability=text(row.availability);
      if(!id||selected.has(id)||purchaseListStage(availability)==null)
        throw new BadRequestException('Некорректное состояние позиции.');
      selected.set(id,availability);
    }
    await this.prisma.$transaction(async(tx:Tx)=>{
      const order=await this.lockPurchaseOrder(tx,tenantId,orderId);
      if(!order||order.status!=='formed'||order.updatedAt.getTime()!==expected.getTime()||
        await this.lockLinkedPurchaseOrder(tx,tenantId,orderId))
        throw new ConflictException('Заказ изменился. Откройте его заново.');
      const record=await tx.inventoryPurchaseOrder.findUniqueOrThrow({where:{id:order.id},select:{parentOrderId:true}});
      if(record.parentOrderId)throw new ConflictException('Откройте исходный заказ.');
      const before=await tx.inventoryPurchaseOrderLine.findMany({
        where:{tenantId,purchaseOrderId:order.id,id:{in:[...selected.keys()]}},
        select:{id:true,availability:true},
      });
      if(before.length!==selected.size)throw new ConflictException('Список заказа изменился.');
      const batches=new Map<string,string[]>();
      for(const line of before){
        const target=selected.get(line.id)!;
        const fromStage=purchaseListStage(line.availability),toStage=purchaseListStage(target);
        const stages=objectValue(objectValue(order.stageLifecycle).stages);
        if(fromStage==null||toStage==null||Math.abs(toStage-fromStage)!==1)
          throw new ConflictException('Список заказа изменился. Откройте его заново.');
        if(stages[String(fromStage)]||stages[String(toStage)])
          throw new ConflictException('Перенос возможен только между неоплаченными списками.');
        batches.set(target,[...(batches.get(target)||[]),line.id]);
      }
      for(const [availability,ids] of batches){
        const changed=await tx.inventoryPurchaseOrderLine.updateMany({
          where:{tenantId,purchaseOrderId:order.id,id:{in:ids}},data:{availability},
        });
        if(changed.count!==ids.length)throw new ConflictException('Список заказа изменился.');
      }
      await tx.inventoryPurchaseOrder.update({where:{id:order.id},data:{updatedAt:new Date(Math.max(Date.now(),order.updatedAt.getTime()+1))}});
    },{timeout:12000});
    return this.snapshot(tenantId);
  }

  async updatePurchaseOrderNote(tenantId: string, orderId: string, body: unknown) {
    const raw=objectValue(body);
    const expected=new Date(text(raw.expectedUpdatedAt));
    if(typeof raw.note!=='string'||raw.note.length>4096||!Number.isFinite(expected.getTime()))
      throw new BadRequestException('Проверьте примечание и обновите заказ.');
    const note=raw.note.trim();
    await this.prisma.$transaction(async(tx:Tx)=>{
      await tx.$queryRaw`SELECT id FROM "InventoryPurchaseOrder" WHERE "tenantId"=${tenantId} AND "orderId"=${orderId} FOR UPDATE`;
      const order=await tx.inventoryPurchaseOrder.findUnique({
        where:{tenantId_orderId:{tenantId,orderId}},select:{id:true,note:true,updatedAt:true},
      });
      if(!order)throw new NotFoundException('Заказ не найден.');
      if(order.note===note)return;
      if(order.updatedAt.getTime()!==expected.getTime())throw new BadRequestException('Заказ изменился. Откройте его заново.');
      await tx.inventoryPurchaseOrder.update({where:{id:order.id},data:{note}});
    },{timeout:15000});
    return this.snapshot(tenantId);
  }

  async assignPurchaseOrderCounterparty(tenantId: string, orderId: string, body: unknown) {
    const id = text(objectValue(body).counterpartyId);
    if (!id) throw new BadRequestException('Выберите контрагента');
    await this.prisma.$transaction(async (tx: Tx) => {
      const current = await this.lockPurchaseOrder(tx, tenantId, orderId);
      const order = await this.approvePurchaseOrderChange('assign', current);
      const supplier = await this.planPurchaseOrderSupplier(tx, tenantId, id);
      await tx.inventoryPurchaseOrder.update({ where: { id: order.id }, data: { supplier } });
    }, { timeout: 20000 });
    return this.snapshot(tenantId);
  }

  async deletePurchaseOrder(tenantId: string, orderId: string) {
    await this.prisma.$transaction(async (tx: Tx) => {
      const current = await this.lockPurchaseOrder(tx, tenantId, orderId);
      const order = await this.approvePurchaseOrderChange('delete', current);
      await tx.inventoryPurchaseOrder.delete({ where: { id: order.id } });
    }, { timeout: 15000 });
    return this.snapshot(tenantId);
  }

  private async updatePurchaseOrderStage(tenantId:string,orderId:string,raw:AnyRecord){
    const stage=this.purchaseStageIndex(raw.stage),expected=Date.parse(text(raw.expectedUpdatedAt));
    if(!Number.isFinite(expected)||!Array.isArray(raw.lines)||raw.lines.length>500||raw.note!=null&&(typeof raw.note!=='string'||raw.note.length>4096))
      throw new BadRequestException('Откройте список заново.');
    await this.prisma.$transaction(async(tx:Tx)=>{
      const order=await this.lockPurchaseOrderStage(tx,tenantId,orderId);
      const lifecycle=objectValue(order.stageLifecycle), stages=objectValue(lifecycle.stages);
      if(order.updatedAt.getTime()!==expected||stages[String(stage)])
        throw new ConflictException('Изменять можно только актуальный неоплаченный список.');
      const current=order.lines.filter(row=>purchaseListStage(row.availability)===stage);
      if(stage!==0&&!current.length)throw new ConflictException('Список больше не существует.');
      if(raw.supplier!=null&&optionalText(raw.supplier)!==order.supplier)
        throw new ConflictException('Поставщик меняется только для заказа в целом.');
      const byId=new Map(current.map(row=>[row.id,row]));
      const seen=new Set<string>(),unchanged=new Set<string>();
      const lines=raw.lines.length?await this.planPurchaseOrderStorageRows(tx,tenantId,raw.lines,order.supplier,current):[];
      const allocation=stage===0?'active':stage===1?'deferred':'deferred:'+stage;
      const at=Math.max(-1,...order.lines.map(row=>row.position))+1;
      const upsert=lines.map((row,index)=>{
        const input=objectValue(raw.lines[index]), id=text(input.lineId),old=byId.get(id);
        if(id&&(!old||seen.has(id)))throw new ConflictException('Позиция не принадлежит выбранному списку.');
        if(old){
          seen.add(id);
          if(text(input.itemId)===old.itemId&&Number(input.packages)===old.packages&&
            decimalNumber(input.packPrice)===decimalNumber(old.packPrice)&&
            ['offerId','sku','barcode'].every(key=>text(input[key])===text(objectValue(old)[key])))
            unchanged.add(id);
        }
        return {...row,availability:allocation,position:old?old.position:at+index,...(id?{id}:{})};
      });
      const incoming=Object.values(stages).flatMap(value=>{
        const receipt=objectValue(objectValue(value).receipt);
        return Array.isArray(receipt.carry)?receipt.carry.map((row:AnyRecord)=>row.id):[];
      });
      if(current.some(row=>incoming.includes(row.id)&&!seen.has(row.id)))
        throw new ConflictException('Недовоз нужно отменить на этапе приёмки.');
      const replaceIds=current.filter(row=>!unchanged.has(row.id)).map(row=>row.id);
      if(replaceIds.length)await tx.inventoryPurchaseOrderLine.deleteMany({
        where:{tenantId,purchaseOrderId:order.id,id:{in:replaceIds}},
      });
      const written=upsert.filter(row=>!row.id||!unchanged.has(row.id));
      if(written.length)await tx.inventoryPurchaseOrderLine.createMany({data:written.map(row=>({...row,purchaseOrderId:order.id}))});
      await tx.inventoryPurchaseOrder.update({where:{id:order.id},data:{...(typeof raw.note==='string'?{note:raw.note.trim()}:{}),updatedAt:new Date(Math.max(Date.now(),order.updatedAt.getTime()+1))}});
    },{timeout:20000,maxWait:10000});
    return this.snapshot(tenantId);
  }

  private purchaseStageIndex(value:unknown){
    if(typeof value!=='number'||!Number.isSafeInteger(value)||value<0||value>2147483647)
      throw new BadRequestException('Некорректный этап заказа.');
    return value;
  }

  private async lockPurchaseOrderStage(tx:Tx, tenantId:string, orderId:string):Promise<PurchaseOrderWithLines>{
    await tx.$queryRaw`SELECT id FROM "InventoryPurchaseOrder" WHERE "tenantId"=${tenantId} AND "orderId"=${orderId} FOR UPDATE`;
    const order=await tx.inventoryPurchaseOrder.findUnique({
      where:{tenantId_orderId:{tenantId,orderId}},include:{lines:{orderBy:{position:'asc'}}},
    });
    if(!order||order.status!=='formed'||order.parentOrderId||order.financeOperationId||order.receiptMovementId||
      await this.lockLinkedPurchaseOrder(tx,tenantId,orderId))
      throw new ConflictException('Откройте актуальный список заказа.');
    return order;
  }

  private async payPurchaseOrderStage(tenantId:string,orderId:string,raw:AnyRecord){
    const stage=this.purchaseStageIndex(raw.stage);
    const expected=Date.parse(text(raw.expectedUpdatedAt)),supplierInvoiceNumber=text(raw.supplierInvoiceNumber);
    if(!Number.isFinite(expected)||!Array.isArray(raw.paymentAllocations)||!raw.paymentAllocations.length||
      raw.supplierInvoiceNumber!=null&&(typeof raw.supplierInvoiceNumber!=='string'||raw.supplierInvoiceNumber.length>128))
      throw new BadRequestException('Проверьте реквизиты оплаты и откройте заказ заново.');
    const clock=new Date().toISOString();
    await this.prisma.$transaction(async(tx:Tx)=>{
      const order=await this.lockPurchaseOrderStage(tx,tenantId,orderId);
      const lifecycle=objectValue(order.stageLifecycle);
      const stages=objectValue(lifecycle.stages),current=objectValue(stages[String(stage)]);
      const lines=order.lines.filter(row=>purchaseListStage(row.availability)===stage);
      if(!lines.length||!text(order.supplier))throw new BadRequestException('В выбранном списке нет позиций или поставщика.');
      const planned=await planProfessionalPurchaseOrder('pay',{
        command:{walletId:raw.walletId,walletName:raw.walletName,paidAt:raw.paidAt},clock,
        order:{status:current.status||'formed',lines:lines.map(row=>({name:row.name,packages:row.packages,packPrice:row.packPrice}))},
      });
      if(planned.noop===true&&current.financeOperationId){
        if(current.supplierInvoiceNumber!==supplierInvoiceNumber||
           !await this.finance.matchesInventoryPurchasePaymentInTx(tx as Prisma.TransactionClient,tenantId,orderId,current.financeOperationId,raw.paymentAllocations,raw.walletId,raw.paidAt))
          throw new ConflictException('Список уже оплачен с другими реквизитами.');
        return;
      }
      if(order.updatedAt.getTime()!==expected)throw new ConflictException('Заказ изменился. Откройте оплату заново.');
      const paidAt=new Date(String(planned.paidAt));
      if(planned.noop!==false||!Number.isFinite(paidAt.getTime())||!Array.isArray(planned.lines)||
        planned.lines.length!==lines.length||!text(planned.walletId))
        throw new BadRequestException('Некорректный план оплаты списка заказа.');
      const operation=await this.finance.recordInventoryPurchaseExpenseInTx(
        tx as Prisma.TransactionClient,tenantId,orderId,text(planned.walletId),text(planned.walletName),paidAt,
        planned.lines.map((l:AnyRecord)=>({name:text(l.name),packages:l.packages,packPrice:l.packPrice})),raw.paymentAllocations,stage,
      );
      if(!operation?.operationId)throw new BadRequestException('Финансы не подтвердили расход.');
      stages[String(stage)]={status:'paid',financeOperationId:operation.operationId,supplierInvoiceNumber,
        paidAt:paidAt.toISOString(),lineIds:lines.map(row=>row.id)};
      await tx.inventoryPurchaseOrder.update({where:{id:order.id},data:{stageLifecycle:{...lifecycle,stages} as Prisma.InputJsonValue,updatedAt:new Date(Math.max(Date.now(),order.updatedAt.getTime()+1))}});
    },{timeout:60000,maxWait:10000});
    return this.snapshot(tenantId);
  }

  private async cancelPurchaseOrderStagePayment(tenantId:string,orderId:string,raw:AnyRecord){
    const stage=this.purchaseStageIndex(raw.stage);
    const expected=Date.parse(text(raw.expectedUpdatedAt)),operationId=text(raw.financeOperationId);
    if(!operationId||!Number.isFinite(expected))throw new BadRequestException('Обновите список перед отменой оплаты.');
    await this.prisma.$transaction(async(tx:Tx)=>{
      const order=await this.lockPurchaseOrderStage(tx,tenantId,orderId);
      const lifecycle=objectValue(order.stageLifecycle),stages=objectValue(lifecycle.stages);
      const current=objectValue(stages[String(stage)]);
      if(!current.financeOperationId){
        if(objectValue(objectValue(lifecycle.undone)[String(stage)]).financeOperationId===operationId)return;
        throw new ConflictException('Оплата списка изменилась.');
      }
      if(current.financeOperationId!==operationId||order.updatedAt.getTime()!==expected||!['paid','received'].includes(current.status))
        throw new ConflictException('Оплата или приёмка списка изменилась. Откройте заказ заново.');
      if(current.status==='received'){
        const receipt=objectValue(current.receipt);
        if(Array.isArray(receipt.returnIds)&&receipt.returnIds.length)
          throw new ConflictException('Сначала отмените возврат поставщику по этому списку.');
        const carry=Array.isArray(receipt.carry)?receipt.carry:[];
        if(carry.length){
          if(stages[String(receipt.targetStage)])throw new ConflictException('Сначала отмените оплату следующего списка.');
          const currentById=new Map(order.lines.map(row=>[row.id,row]));
          if(carry.some((row:AnyRecord)=>{
            const stored=currentById.get(row.id);
            return !stored||JSON.stringify(this.purchaseLineFacts(stored))!==JSON.stringify(this.purchaseLineFacts(objectValue(row.facts)))||
              purchaseListStage(stored.availability)!==receipt.targetStage;
          }))throw new ConflictException('Сначала отмените дальнейшие изменения позиций недовоза.');
          await tx.inventoryPurchaseOrderLine.deleteMany({where:{tenantId,purchaseOrderId:order.id,id:{in:carry.map((row:AnyRecord)=>row.id)}}});
        }
        const claims=Array.isArray(receipt.claimIds)?receipt.claimIds:[];
        if(claims.length){
          const stored=await tx.inventorySupplierClaim.findMany({where:{tenantId,orderId,claimId:{in:claims}}});
          if(stored.length!==claims.length||stored.some((row:AnyRecord)=>decimalNumber(row.settledAmount)!==0)||
            await tx.inventorySupplierClaimSettlement.findFirst({where:{tenantId,claimId:{in:claims}}}))
            throw new ConflictException('Сначала отмените расчёты по недовозу.');
          await tx.inventorySupplierClaim.deleteMany({where:{tenantId,orderId,claimId:{in:claims}}});
        }
        const receiptMovementId=text(receipt.receiptMovementId);
        if(receiptMovementId)await this.reversePurchaseReceiptMovement(tx,tenantId,orderId,operationId,receiptMovementId,false);
        else if(Array.isArray(receipt.actual)&&!receipt.actual.length)
          await this.finance.deleteMistakenInventoryPurchaseExpenseInTx(tx as Prisma.TransactionClient,tenantId,orderId,operationId);
        else throw new ConflictException('Приход по списку не найден.');
      }else await this.finance.deleteMistakenInventoryPurchaseExpenseInTx(tx as Prisma.TransactionClient,tenantId,orderId,operationId);
      delete stages[String(stage)];
      const undone={...objectValue(lifecycle.undone),[String(stage)]:{financeOperationId:operationId}};
      await tx.inventoryPurchaseOrder.update({where:{id:order.id},data:{stageLifecycle:{...lifecycle,stages,undone} as Prisma.InputJsonValue,updatedAt:new Date(Math.max(Date.now(),order.updatedAt.getTime()+1))}});
    },{timeout:60000,maxWait:10000});
    return this.snapshot(tenantId);
  }

  async payPurchaseOrder(tenantId: string, orderId: string, body: unknown) {
    const raw=objectValue(body);
    if(Object.hasOwn(raw,'stage'))return this.payPurchaseOrderStage(tenantId,orderId,raw);
    if(raw.supplierInvoiceNumber!=null&&(typeof raw.supplierInvoiceNumber!=='string'||raw.supplierInvoiceNumber.length>128))
      throw new BadRequestException('Номер счёта должен быть не длиннее 128 символов.');
    const supplierInvoiceNumber=text(raw.supplierInvoiceNumber);
    const explicit=Object.hasOwn(raw,'paymentAllocations');
    if(explicit&&(!Array.isArray(raw.paymentAllocations)||!raw.paymentAllocations.length))
      throw new BadRequestException('Укажите кошельки и суммы оплаты.');
    const expected=explicit?new Date(text(raw.expectedUpdatedAt)):null;
    if(expected&&!Number.isFinite(expected.getTime()))
      throw new BadRequestException('Откройте оплату заново.');
    const clock=new Date().toISOString();
    await this.prisma.$transaction(async(tx:Tx)=>{
      await tx.$queryRaw`SELECT id FROM "InventoryPurchaseOrder" WHERE "tenantId"=${tenantId} AND "orderId"=${orderId} FOR UPDATE`;
      const order=await tx.inventoryPurchaseOrder.findUnique({
        where:{tenantId_orderId:{tenantId,orderId}},include:{lines:{orderBy:{position:'asc'}}},
      });
      // The single-list formation phase must never send deferred rows to the older payment path.
      if(order?.stageLifecycle||order?.status==='formed'&&order.lines.some((line:AnyRecord)=>line.availability&&line.availability!=='active'))
        throw new BadRequestException('Оплата для заказа с отложенными позициями пока недоступна.');
      const plan=await planProfessionalPurchaseOrder('pay',{
        command:{walletId:raw.walletId,walletName:raw.walletName,paidAt:raw.paidAt},clock,
        order:order?{status:order.status,lines:order.lines.map((l:AnyRecord)=>({name:l.name,packages:l.packages,packPrice:l.packPrice}))}:null,
      });
      if(plan.noop===true&&order&&['paid','received'].includes(order.status)){
        if((explicit||Object.hasOwn(raw,'supplierInvoiceNumber'))&&order.supplierInvoiceNumber!==supplierInvoiceNumber||
          !await this.finance.matchesInventoryPurchasePaymentInTx(tx as Prisma.TransactionClient,tenantId,orderId,order.financeOperationId,
            explicit?raw.paymentAllocations:undefined,raw.walletId,raw.paidAt))
          throw new ConflictException('Заказ уже оплачен с другими реквизитами. Обновите заказ.');
        return;
      }
      if(expected&&order?.updatedAt.getTime()!==expected.getTime())
        throw new BadRequestException('Заказ изменился. Откройте оплату заново.');
      const paidAt=new Date(String(plan.paidAt));
      if(!order||plan.noop!==false||!Number.isFinite(paidAt.getTime())||!Array.isArray(plan.lines)||
        plan.lines.length!==order.lines.length||!text(plan.walletId))
        throw new BadRequestException('Некорректный план оплаты заказа.');
      const claimed=await tx.inventoryPurchaseOrder.updateMany({
        where:{tenantId,orderId,status:'formed'},data:{status:'paid',paidAt,supplierInvoiceNumber},
      });
      if(claimed.count!==1)throw new BadRequestException('Заказ изменился.');
      // Existing finance contract; its accounting migration is separate.
      const operation=await this.finance.recordInventoryPurchaseExpenseInTx(
        tx as Prisma.TransactionClient,tenantId,orderId,text(plan.walletId),text(plan.walletName),paidAt,
        plan.lines.map((l:AnyRecord)=>({name:text(l.name),packages:l.packages,packPrice:l.packPrice})),
        explicit?raw.paymentAllocations:undefined,
      );
      if(!operation?.operationId)throw new BadRequestException('Финансы не подтвердили расход');
      await tx.inventoryPurchaseOrder.update({where:{id:order.id},data:{financeOperationId:operation.operationId}});
    },{timeout:60000,maxWait:10000});
    return this.snapshot(tenantId);
  }

  async cancelPurchaseOrderPayment(tenantId: string, orderId: string, body: unknown) {
    const raw=objectValue(body);
    if(Object.hasOwn(raw,'stage'))return this.cancelPurchaseOrderStagePayment(tenantId,orderId,raw);
    const operationId=text(raw.financeOperationId);
    if(!operationId)throw new BadRequestException('Обновите заказ перед отменой оплаты.');
    await this.prisma.$transaction(async(tx:Tx)=>{
      await tx.$queryRaw`SELECT id FROM "InventoryPurchaseOrder" WHERE "tenantId"=${tenantId} AND "orderId"=${orderId} FOR UPDATE`;
      const order=await tx.inventoryPurchaseOrder.findUnique({where:{tenantId_orderId:{tenantId,orderId}}});
      if(!order)throw new NotFoundException('Заказ не найден.');
      if(order.stageLifecycle)throw new BadRequestException('Откройте нужный список, чтобы отменить оплату.');
      if(order.status==='received'||order.receivedAt||order.receiptMovementId)
        throw new BadRequestException('После приёмки оплату нельзя отменить отдельно.');
      const alreadyFormed=order.status==='formed'&&!order.financeOperationId;
      if(!alreadyFormed&&(order.status!=='paid'||order.financeOperationId!==operationId))
        throw new BadRequestException('Оплата изменилась. Обновите заказ.');
      await this.finance.cancelInventoryPurchaseExpenseInTx(tx as Prisma.TransactionClient,tenantId,orderId,operationId,alreadyFormed);
      if(alreadyFormed)return;
      const updated=await tx.inventoryPurchaseOrder.updateMany({
        where:{tenantId,orderId,status:'paid',financeOperationId:operationId},
        data:{status:'formed',paidAt:null,financeOperationId:'',supplierInvoiceNumber:''},
      });
      if(updated.count!==1)throw new BadRequestException('Заказ изменился.');
    },{timeout:60000,maxWait:10000});
    return this.snapshot(tenantId);
  }


  // Remove a mistaken receipt and its bookkeeping payment, not a supplier refund.
  private async restorePurchaseReceiptLinks(tx:Tx,tenantId:string,order:AnyRecord) {
    const details=objectValue(order.receiptDetails), linked=objectValue(details.linked);
    await tx.$queryRaw`SELECT id FROM "InventorySupplierClaim" WHERE "tenantId"=${tenantId} AND "orderId"=${order.orderId} ORDER BY id FOR UPDATE`;
    const claims=await tx.inventorySupplierClaim.findMany({where:{tenantId,orderId:order.orderId}});
    if(claims.some((claim:AnyRecord)=>claim.sourceKind!=='receipt-shortage'||decimalNumber(claim.settledAmount)!==0))
      throw new BadRequestException('Уже оформлен возврат или использован долг поставщика.');
    const linkedId=text(linked.orderId);
    if(linkedId){
      await tx.$queryRaw`SELECT id FROM "InventoryPurchaseOrder" WHERE "tenantId"=${tenantId} AND "orderId"=${linkedId} FOR UPDATE`;
      const child=await this.lockLinkedPurchaseOrder(tx,tenantId,order.orderId);
      if(!child||child.orderId!==linkedId||child.status!=='formed'||child.updatedAt.toISOString()!==text(linked.updatedAt))
        throw new BadRequestException('Допзаказ уже изменён. Отмена не должна стирать эти изменения.');
      if(linked.before){
        const before=objectValue(linked.before);
        const facts=Array.isArray(before.lines)?before.lines:[];
        const rows=this.purchasePlanRows(facts,new Set(facts.map((line:AnyRecord)=>text(line.itemId))));
        await tx.inventoryPurchaseOrderLine.deleteMany({where:{tenantId,purchaseOrderId:child.id}});
        if(rows.length)await tx.inventoryPurchaseOrderLine.createMany({data:rows.map(row=>({...row,tenantId,purchaseOrderId:child.id}))});
        await tx.inventoryPurchaseOrder.update({where:{id:child.id},data:{deferredDetails:before.deferredDetails as Prisma.InputJsonValue}});
      }else await tx.inventoryPurchaseOrder.delete({where:{id:child.id}});
    }
    if(claims.length){
      const ids=claims.map((claim:AnyRecord)=>claim.claimId);
      if(await tx.inventorySupplierClaimSettlement.findFirst({where:{tenantId,claimId:{in:ids}}}))
        throw new BadRequestException('Долг поставщика уже использован.');
      await tx.inventorySupplierClaim.deleteMany({where:{tenantId,claimId:{in:ids}}});
    }
  }

  async cancelReceivedPurchaseOrder(tenantId: string, orderId: string, body: unknown) {
    const raw=objectValue(body),financeOperationId=text(raw.financeOperationId),receiptMovementId=text(raw.receiptMovementId);
    if(!financeOperationId)throw new BadRequestException('Обновите полученный заказ.');
    await this.prisma.$transaction(async(tx:Tx)=>{
      await tx.$queryRaw`SELECT id FROM "InventoryPurchaseOrder" WHERE "tenantId"=${tenantId} AND "orderId"=${orderId} FOR UPDATE`;
      const order=await tx.inventoryPurchaseOrder.findUnique({where:{tenantId_orderId:{tenantId,orderId}}});
      if(!order)throw new NotFoundException('Заказ не найден.');
      if(order.stageLifecycle)throw new ConflictException('Для отмены приёмки откройте нужный полученный список.');
      if(order.status==='formed'&&!order.financeOperationId&&!order.receiptMovementId)return;
      if(order.status!=='received'||order.financeOperationId!==financeOperationId||order.receiptMovementId!==receiptMovementId)
        throw new BadRequestException('Получение или оплата изменились. Обновите заказ.');
      if(order.receiptDetails&&(Array.isArray(objectValue(order.receiptDetails).actual)||Array.isArray(objectValue(order.receiptDetails).differences)||Object.keys(objectValue(objectValue(order.receiptDetails).linked)).length))
        await this.restorePurchaseReceiptLinks(tx,tenantId,order);
      if(!receiptMovementId&&order.receiptDetails&&objectValue(order.receiptDetails).actual?.length===0){
        await this.finance.deleteMistakenInventoryPurchaseExpenseInTx(tx as Prisma.TransactionClient,tenantId,orderId,financeOperationId);
        await tx.inventoryPurchaseOrder.update({where:{id:order.id},data:{
          status:'formed',paidAt:null,receivedAt:null,financeOperationId:'',supplierInvoiceNumber:'',receiptDetails:Prisma.DbNull,
        }});
        return;
      }
      await this.reversePurchaseReceiptMovement(tx,tenantId,orderId,financeOperationId,receiptMovementId,true);
      const updated=await tx.inventoryPurchaseOrder.updateMany({
        where:{tenantId,orderId,status:'received',financeOperationId,receiptMovementId},
        data:{status:'formed',paidAt:null,receivedAt:null,financeOperationId:'',receiptMovementId:'',supplierInvoiceNumber:'',
          ...(order.receiptDetails?{receiptDetails:Prisma.DbNull}:{})},
      });
      if(updated.count!==1)throw new BadRequestException('Заказ изменился.');
    },{timeout:60000,maxWait:10000});
    return this.snapshot(tenantId);
  }

  private async reversePurchaseReceiptMovement(tx:Tx,tenantId:string,orderId:string,financeOperationId:string,receiptMovementId:string,checkWholeOrderClaims:boolean){
    await tx.$queryRaw`SELECT id FROM "InventoryMovement" WHERE "tenantId"=${tenantId} AND "movementId"=${receiptMovementId} FOR UPDATE`;
    const movementKey={tenantId_movementId:{tenantId,movementId:receiptMovementId}};
    const movement=await tx.inventoryMovement.findUnique({where:movementKey,
      include:{lines:{select:{inventoryItemId:true}}}});
    if(!movement||movement.sourceId!==orderId||movement.sourceType!=='inventory-purchase-order'||
      movement.kind!=='RECEIPT'||movement.status!=='completed'||!movement.lines.length)
      throw new BadRequestException('Приход по заказу не найден.');
    if(checkWholeOrderClaims&&await tx.inventorySupplierClaim.findFirst({where:{tenantId,orderId},select:{id:true}}))
      throw new BadRequestException('По заказу уже оформлен возврат или расхождение.');
    const itemIds=[...new Set<string>(movement.lines.map((line:AnyRecord)=>line.inventoryItemId))];
    await tx.$queryRaw`SELECT id FROM "InventoryItem" WHERE "tenantId"=${tenantId}
      AND id IN (${Prisma.join(itemIds)}) ORDER BY id FOR UPDATE`;
    const source=await tx.inventoryMovement.findUnique({where:movementKey,
      include:{lines:{include:{allocations:{include:{lot:true}}}}}});
    if(!source||source.lines.length!==movement.lines.length||
      source.lines.some((line:AnyRecord)=>!itemIds.includes(line.inventoryItemId)))
      throw new BadRequestException('Изменились исходные строки прихода.');
    const lotIds=new Set<string>(),containers=new Map<string,number>(),usedItems=new Set<string>();
    for(const line of source.lines as AnyRecord[]){
      const quantity=decimalNumber(line.quantity),count=line.containerDelta??0;
      if(line.tenantId!==tenantId||line.direction!=='IN'||quantity<0||!Number.isSafeInteger(count)||count<0||
        line.allocations.length!==(quantity>0?1:0))
        throw new BadRequestException('Изменились исходные строки прихода.');
      for(const row of line.allocations){
        if(row.tenantId!==tenantId||row.lot?.tenantId!==tenantId||row.lot.inventoryItemId!==line.inventoryItemId||
          lotIds.has(row.inventoryLotId)||decimalNumber(row.quantity)!==quantity)
          throw new BadRequestException('Не удалось однозначно определить партии прихода.');
        lotIds.add(row.inventoryLotId);
        if(decimalNumber(row.lot.quantityRemaining)<quantity)usedItems.add(line.inventoryItemId);
      }
      containers.set(line.inventoryItemId,(containers.get(line.inventoryItemId)||0)+count);
    }
    // Only explicit provenance can identify somebody's transfer as part of this test.
    const linked=new Map<string,string>([[receiptMovementId,movement.id]]);
    let frontier=[receiptMovementId];
    while(frontier.length){
      const moves=await tx.inventoryMovement.findMany({where:{tenantId,kind:'TRANSFER',originalMovementId:{in:frontier},
        lines:{every:{tenantId,inventoryItemId:{in:itemIds}}}},select:{id:true,movementId:true}});
      frontier=[];
      for(const row of moves as AnyRecord[])if(!linked.has(row.movementId)){
        linked.set(row.movementId,row.id);frontier.push(row.movementId);
      }
    }
    const payment=await this.finance.deleteMistakenInventoryPurchaseExpenseInTx(tx as Prisma.TransactionClient,tenantId,orderId,financeOperationId);
    const saved=objectValue(objectValue(payment).purchaseReceiptCheckpoint);
    const prices=saved.receiptMovementId===receiptMovementId?objectValue(saved.prices):{};
    const later=Object.keys(prices).length?await tx.inventoryMovementLine.findMany({
      where:{tenantId,inventoryItemId:{in:itemIds},inventoryMovementId:{not:movement.id},direction:'IN',costKnown:true,
        movement:{tenantId,kind:'RECEIPT',status:'completed',createdAt:{gte:movement.createdAt}}},
      distinct:['inventoryItemId'],select:{inventoryItemId:true},
    }):[];
    const newer=new Set(later.map((row:AnyRecord)=>row.inventoryItemId));
    if(lotIds.size)await tx.inventoryMovementAllocation.deleteMany({where:{tenantId,inventoryLotId:{in:[...lotIds]}}});
    await tx.inventoryMovement.deleteMany({where:{tenantId,id:{in:[...linked.values()]}}});
    if(lotIds.size)await tx.inventoryLot.deleteMany({where:{tenantId,id:{in:[...lotIds]}}});
    for(const itemId of itemIds){
      const item=await tx.inventoryItem.findUnique({where:{id:itemId},select:{containerCount:true,lastPurchasePrice:true}});
      if(!item)throw new BadRequestException('Складская позиция не найдена.');
      const actual=item.lastPurchasePrice==null?null:decimalNumber(item.lastPurchasePrice);
      const price=Object.hasOwn(prices,itemId)?objectValue(prices[itemId]):null;
      const count=containers.get(itemId)||0;
      const data={
        ...(count&&item.containerCount!=null && {containerCount:item.containerCount-count}),
        ...(price&&!newer.has(itemId)&&actual===price.after ? {lastPurchasePrice:price.before as number|null} : {}),
      };
      if(Object.keys(data).length)await tx.inventoryItem.update({where:{id:itemId},data});
      // Reallocate physical lots only. The actual expense and its stored price stay intact.
      const reconciled=await this.reconcileStocktakesInTx(tx,tenantId,[itemId]);
      if(usedItems.has(itemId)||reconciled.has(itemId))await this.rebuildItemCostingInTx(tx,tenantId,itemId,true);
    }
  }

  private async matchesLegacyUnscopedReceipt(tx:Tx, tenantId:string, order:AnyRecord, raw:AnyRecord) {
    // Older ordinary receipts did not persist the command. Confirm only facts
    // we can prove from the actual movement and order, never infer a complex
    // split/rejection/correction from a matching date or total.
    const details=objectValue(order.receiptDetails);
    const receivedAt=order.receivedAt as Date|null;
    if(!receivedAt||!order.receiptMovementId||
      (raw.receivedAt!=null&&raw.receivedAt!==''&&Date.parse(text(raw.receivedAt))!==receivedAt.getTime())||
      (text(raw.financeOperationId)&&text(raw.financeOperationId)!==order.financeOperationId)||
      Array.isArray(details.actual)||Array.isArray(details.differences)||
      [raw.allocations,raw.rejections,raw.discrepancies].some(value=>value!=null&&(!Array.isArray(value)||value.length>0)))return false;
    const movement=await tx.inventoryMovement.findFirst({where:{tenantId,movementId:order.receiptMovementId},include:{lines:true}});
    if(!movement||movement.sourceType!=='inventory-purchase-order'||movement.sourceId!==order.orderId||
      movement.kind!=='RECEIPT'||movement.status!=='completed'||movement.occurredAt.getTime()!==receivedAt.getTime()||
      !movement.lines.length||movement.lines.some((row:AnyRecord)=>row.direction!=='IN'||
        (row.storageLocationId||PRIMARY_STORAGE)!==(text(raw.storageLocationId)||PRIMARY_STORAGE)))return false;
    return !await tx.inventorySupplierClaim.findFirst({where:{tenantId,orderId:order.orderId,sourceKind:{in:['receipt-shortage','receipt-rejection']}}});
  }

  async receivePurchaseOrder(tenantId: string, orderId: string, body: unknown, preview=false) {
    const raw=objectValue(body);
    const stage=Object.hasOwn(raw,'stage')?this.purchaseStageIndex(raw.stage):null;
    const reconcile=Array.isArray(raw.discrepancies)&&raw.discrepancies.length>0;
    const expected=reconcile||stage!==null?new Date(text(raw.expectedUpdatedAt)):null;
    if(reconcile&&raw.discrepancies.length>500||expected&&!Number.isFinite(expected.getTime()))
      throw new BadRequestException('Откройте приёмку заново.');
    const receipt=await this.prisma.$transaction(async(tx:Tx)=>{
      await tx.$queryRaw`SELECT id FROM "InventoryPurchaseOrder" WHERE "tenantId"=${tenantId} AND "orderId"=${orderId} FOR UPDATE`;
      const row:PurchaseOrderWithLines|null=stage===null?await tx.inventoryPurchaseOrder.findUnique({
        where:{tenantId_orderId:{tenantId,orderId}},include:{lines:{orderBy:{position:'asc'}}},
      }):await this.lockPurchaseOrderStage(tx,tenantId,orderId);
      const lifecycle=objectValue(row?.stageLifecycle),stages=objectValue(lifecycle.stages);
      const scoped=stage===null?null:objectValue(stages[String(stage)]);
      if(stage===null&&row?.stageLifecycle)throw new ConflictException('Для приёмки откройте нужный оплаченный список.');
      const order=stage===null?row:row&&{
        ...row,status:text(scoped?.status),financeOperationId:text(scoped?.financeOperationId),
        lines:row.lines.filter(line=>purchaseListStage(line.availability)===stage),
      };
      const signature=JSON.stringify([text(raw.receivedAt),text(raw.storageLocationId),raw.allocations??null,raw.rejections??null,raw.discrepancies??null]);
      if(stage===null&&text(raw.financeOperationId)&&text(raw.financeOperationId)!==text(order?.financeOperationId))
        throw new ConflictException('Оплата заказа изменилась. Откройте приёмку заново.');
      if(stage!==null){
        const original=Array.isArray(scoped?.lineIds)?scoped.lineIds:[];
        if(!order||!order.financeOperationId||order.financeOperationId!==text(raw.financeOperationId)||
          original.length!==order.lines.length||order.lines.some(line=>!original.includes(line.id)))
          throw new ConflictException('Состав оплаченного списка изменился.');
        if(order.status==='received'){
          const receipt=objectValue(scoped?.receipt);
          if(receipt.signature===signature)return {orderId,stage,receivedAt:text(receipt.receivedAt),
            movementId:text(receipt.receiptMovementId),applied:false};
          throw new ConflictException('Список уже принят с другими данными. Обновите заказ.');
        }
      }
      if(stage===null&&order?.status==='received'){
        const details=objectValue(order.receiptDetails);
        const exact=text(details.signature)?details.signature===signature&&(!text(raw.financeOperationId)||text(raw.financeOperationId)===order.financeOperationId)
          :await this.matchesLegacyUnscopedReceipt(tx,tenantId,order,raw);
        if(!exact||!order.receivedAt)throw new ConflictException('Заказ уже принят с другими данными. Обновите заказ.');
        return {orderId,stage,receivedAt:order.receivedAt.toISOString(),movementId:text(order.receiptMovementId),applied:false};
      }
      if(expected&&order?.status!=='received'&&order?.updatedAt.getTime()!==expected.getTime())
        throw new BadRequestException('Заказ изменился. Откройте его заново.');
      const child=stage===null&&reconcile?await this.lockLinkedPurchaseOrder(tx,tenantId,orderId):null;
      const requestedItems=reconcile?raw.discrepancies.map((row:AnyRecord)=>text(row?.replacementItemId)).filter(Boolean):[];
      const ids=[...new Set<string>([...(order?.lines||[]).map((line:AnyRecord)=>line.itemId),...requestedItems])];
      const items=ids.length?await tx.inventoryItem.findMany({where:{tenantId,itemId:{in:ids},archivedAt:null},
        select:{itemId:true,name:true,unit:true,packageQuantity:true,grossWeight:true,tareWeight:true,sku:true,barcode:true}}):[];
      const decision=await planProfessionalPurchaseOrder('receipt',{order:this.linkedOrderFacts(order),items,command:{
        receivedAt:raw.receivedAt,allocations:raw.allocations,rejections:raw.rejections,discrepancies:raw.discrepancies,
        storageLocationId:raw.storageLocationId,
      },followUp:this.linkedOrderFacts(child)},{preview:preview&&reconcile});
      if(decision.noop===true)throw new ConflictException('Заказ уже принят. Обновите заказ.');
      if(!order||decision.noop!==false||!Array.isArray(decision.lines)||!Array.isArray(decision.claims))
        throw new BadRequestException('Некорректный план приёмки.');
      if(reconcile&&(!decision.followUp||!Array.isArray(decision.actual)||!Array.isArray(decision.differences)))
        throw new BadRequestException('Professional не подтвердил недовоз. Приёмка не сохранена.');
      const receiptMetadata=reconcile?{actual:decision.actual,differences:decision.differences}:null;
      if(reconcile&&!decision.lines.length&&!await tx.financeOperation.findFirst({
        where:{tenantId,operationId:order.financeOperationId,sourceType:'inventory-purchase-order',sourceId:orderId,status:'completed'},
        select:{id:true},
      }))throw new BadRequestException('Оплата заказа не найдена.');
      if(reconcile&&decision.actual.some((row:AnyRecord)=>!text(row.id)||!items.some((item:AnyRecord)=>item.itemId===row.itemId)||
        !Number.isSafeInteger(row.packages)||row.packages<=0||!Number.isFinite(Number(row.packPrice))||Number(row.packPrice)<0))
        throw new BadRequestException('Некорректные данные фактической приёмки.');
      const receivedAt=new Date(String(decision.receivedAt));
      if(!Number.isFinite(receivedAt.getTime()))throw new BadRequestException('Некорректная дата поступления.');
      const orderLineById=new Map<string,AnyRecord>(order.lines.map((line:AnyRecord)=>[line.id,line]));
      for(const row of decision.lines){
        if(!row||!ids.includes(row.itemId)||!text(row.storageLocationId)||!Number.isFinite(row.quantity)||row.quantity<0||
          (row.unitCost!==null&&(!Number.isFinite(row.unitCost)||row.unitCost<0))||
          (row.containerDelta!==null&&(!Number.isSafeInteger(row.containerDelta)||row.containerDelta<=0)))
          throw new BadRequestException('Некорректная строка прихода.');
      }
      for(const row of decision.claims){
        if(!row||orderLineById.get(row.lineId)?.itemId!==row.itemId||!Number.isSafeInteger(row.packages)||row.packages<=0||
          !Number.isFinite(row.packPrice)||row.packPrice<0||!Number.isFinite(row.amount)||row.amount<0||!text(row.reason))
          throw new BadRequestException('Некорректная строка возврата.');
      }
      await this.assertStorageLocations(tx,tenantId,decision.lines.map((row:AnyRecord)=>row.storageLocationId));
      const linked=stage===null&&receiptMetadata?await this.persistLinkedPurchaseOrder(tx,tenantId,order,child,decision):null;
      const carry:AnyRecord[]=[];
      const targetStage=stage!==null&&receiptMetadata?stage+1:null;
      if(targetStage!==null){
        if(targetStage>2147483647||stages[String(targetStage)])
          throw new ConflictException('Для недовоза нужен следующий неоплаченный список.');
        if((row?.lines.length??0)+decision.differences.length>500)
          throw new BadRequestException('В допзаказе слишком много строк.');
        const used=new Set<string>();
        let position=Math.max(-1,...(row?.lines||[]).map(line=>line.position))+1;
        for(const difference of decision.differences as AnyRecord[]){
          const source=orderLineById.get(text(difference.lineId));
          if(!source||source.itemId!==difference.itemId||used.has(source.id)||difference.kind!=='shortage'||
            !Number.isSafeInteger(difference.packages)||difference.packages<1||difference.packages>source.packages)
            throw new ConflictException('Не подтверждена исходная позиция недовоза.');
          used.add(source.id);
          const {id:_originalId,...facts}=this.purchaseLineFacts(source);
          const created=await tx.inventoryPurchaseOrderLine.create({data:{
            ...facts,tenantId,purchaseOrderId:order.id,position:position++,
            packages:difference.packages,packPrice:0,availability:targetStage===1?'deferred':'deferred:'+targetStage,
          }});
          carry.push({id:created.id,facts:this.purchaseLineFacts(created)});
        }
      }
      if(stage===null){
        const claimed=await tx.inventoryPurchaseOrder.updateMany({
          where:{tenantId,orderId,status:'paid',financeOperationId:{not:''}},data:{status:'received',receivedAt},
        });
        if(claimed.count!==1)throw new BadRequestException('Заказ изменился. Обновите список.');
      }
      const movementId='inventory-order-receipt-'+orderId+'-'+randomUUID();
      if(stage===null&&await tx.inventoryMovement.findFirst({where:{tenantId,sourceType:'inventory-purchase-order',sourceId:orderId}}))
        throw new BadRequestException('По этому заказу приход уже был создан');
      if(decision.lines.length){
        const receiptItems=[...new Set<string>(decision.lines.map((line:AnyRecord)=>line.itemId))];
        await tx.$queryRaw`SELECT id FROM "InventoryItem" WHERE "tenantId"=${tenantId}
          AND "itemId" IN (${Prisma.join(receiptItems)}) ORDER BY id FOR UPDATE`;
        const select={id:true,lastPurchasePrice:true};
        const before=await tx.inventoryItem.findMany({where:{tenantId,itemId:{in:receiptItems}},select});
        await this.createMovementInTx(tx,tenantId,{
          movementId,kind:'RECEIPT',sourceType:'inventory-purchase-order',sourceId:orderId,occurredAt:receivedAt,
          supplier:order.supplier,note:'Приход по заказу',lines:decision.lines.map((row:AnyRecord)=>({
            itemId:row.itemId,quantity:row.quantity,unitCost:row.unitCost,containerDelta:row.containerDelta,
            storageLocationId:row.storageLocationId,supplier:order.supplier,offerId:'',note:text(row.note),
          })),
        },{allowPurchaseOrderReceipt:true});
        const after=await tx.inventoryItem.findMany({where:{tenantId,itemId:{in:receiptItems}},select});
        await tx.$queryRaw`SELECT id FROM "FinanceOperation" WHERE "tenantId"=${tenantId} AND "operationId"=${order.financeOperationId} FOR UPDATE`;
        const payment=await tx.financeOperation.findUnique({where:{tenantId_operationId:{tenantId,operationId:order.financeOperationId}}});
        if(!payment||payment.sourceType!=='inventory-purchase-order'||payment.sourceId!==orderId||payment.status!=='completed')
          throw new BadRequestException('Оплата заказа не найдена.');
        const price=(row:AnyRecord|undefined)=>row?.lastPurchasePrice==null?null:decimalNumber(row.lastPurchasePrice);
        const afterById=new Map<string,AnyRecord>(after.map((row:AnyRecord)=>[row.id,row]));
        const prices=Object.fromEntries(before.map((row:AnyRecord)=>[row.id,{before:price(row),after:price(afterById.get(row.id))}]));
        await tx.financeOperation.update({where:{id:payment.id},data:{data:{
          ...objectValue(payment.data),purchaseReceiptCheckpoint:{receiptMovementId:movementId,prices},
        }}});
      }
      const claimIds:string[]=[];
      for(const claim of decision.claims){
        const claimId=randomUUID();
        await tx.inventorySupplierClaim.create({data:{
          tenantId,claimId,orderId,itemId:claim.itemId,orderLineId:claim.lineId,
          sourceKind:reconcile?'receipt-shortage':'receipt-rejection',packages:claim.packages,packPrice:claim.packPrice,amount:claim.amount,reason:claim.reason,
        }});
        claimIds.push(claimId);
      }
      const receiptMovementId=decision.lines.length?movementId:'';
      if(stage===null)await tx.inventoryPurchaseOrder.update({where:{id:order.id},data:{receiptMovementId,
        receiptDetails:{...(receiptMetadata?{...receiptMetadata,linked}:{}),signature} as Prisma.InputJsonValue}});
      else{
        const receipt={receivedAt:receivedAt.toISOString(),receiptMovementId,targetStage,carry,claimIds,signature,
          actual:receiptMetadata?.actual??(decision.lines.length?null:[]),differences:receiptMetadata?.differences??[]};
        stages[String(stage)]={...scoped,status:'received',receipt};
        await tx.inventoryPurchaseOrder.update({where:{id:order.id},data:{stageLifecycle:{...lifecycle,stages} as Prisma.InputJsonValue,updatedAt:new Date(Math.max(Date.now(),order.updatedAt.getTime()+1))}});
      }
      return {orderId,stage,receivedAt:receivedAt.toISOString(),movementId:receiptMovementId,applied:true};
    },{timeout:60000,maxWait:10000});
    return {...await this.snapshot(tenantId),receipt};
  }

  // An accepted purchase can be returned to its supplier. This is a separate
  // OUT movement, never an ordinary RETURN (which means goods coming IN).
  private async matchesStoredSupplierReturn(tx: Tx, tenantId: string, orderId: string, previous: AnyRecord,
    source: AnyRecord, locationId:string, stage:number|null) {
    if (previous.kind!=='SUPPLIER_RETURN'||previous.sourceType!=='inventory-supplier-return'||
      previous.sourceId!==orderId||previous.status!=='completed') return null;
    const requested=Array.isArray(source.lines)?source.lines.map(objectValue):[];
    if(!requested.length||requested.length>100||
      (source.occurredAt!=null&&source.occurredAt!==''&&Date.parse(text(source.occurredAt))!==previous.occurredAt.getTime())||
      (text(source.note)||'Возврат товара поставщику')!==previous.note) return null;
    const [claims,lines,order]=await Promise.all([
      tx.inventorySupplierClaim.findMany({where:{tenantId,orderId,sourceKind:'supplier-return',movementId:previous.movementId}}),
      tx.inventoryMovementLine.findMany({where:{tenantId,inventoryMovementId:previous.id}}),
      tx.inventoryPurchaseOrder.findFirst({where:{tenantId,orderId},include:{lines:true}}),
    ]);
    if(!order||claims.length!==requested.length||lines.length!==claims.length||
      lines.some((row:AnyRecord)=>row.direction!=='OUT'||row.storageLocationId!==locationId))return null;
    // Match persisted claim identity, not current prices/balances or a similar title.
    const allStages=objectValue(objectValue(order.stageLifecycle).stages);
    const claimIds=new Set<string>(claims.map((row:AnyRecord)=>row.claimId));
    const linkedStages=Object.entries(allStages).filter(([,state])=>{
      const ids=objectValue(objectValue(state).receipt).returnIds;
      return Array.isArray(ids)&&ids.some(id=>claimIds.has(id));
    });
    let orderLines=order.lines;
    if(stage!==null){
      if(linkedStages.length!==1||linkedStages[0][0]!==String(stage))return null;
      const receipt=objectValue(objectValue(linkedStages[0][1]).receipt);
      if(text(source.receiptMovementId)!==text(receipt.receiptMovementId)||
        !Array.isArray(receipt.returnIds)||[...claimIds].some(id=>!receipt.returnIds.includes(id)))return null;
      orderLines=Array.isArray(receipt.actual)?receipt.actual:order.lines.filter((row:AnyRecord)=>purchaseListStage(row.availability)===stage);
    }else{
      if(linkedStages.length)return null;
      const receipt=objectValue(order.receiptDetails);
      if(text(source.receiptMovementId)&&text(source.receiptMovementId)!==text(receipt.receiptMovementId||order.receiptMovementId))return null;
      if(Array.isArray(receipt.actual))orderLines=receipt.actual;
    }
    const matched=new Set<string>();
    for(const row of requested){
      const itemId=text(row.itemId),lineId=text(row.lineId);
      const possible=orderLines.filter((line:AnyRecord)=>lineId?text(line.id)===lineId&&(!itemId||line.itemId===itemId):line.itemId===itemId);
      if(possible.length!==1)return null;
      const exact=claims.filter((claim:AnyRecord)=>claim.itemId===possible[0].itemId&&
        (claim.orderLineId?claim.orderLineId===possible[0].id:true));
      if(exact.length!==1||matched.has(exact[0].claimId)||Number(row.packages)!==exact[0].packages||
        text(row.reason)!==exact[0].reason)return null;
      matched.add(exact[0].claimId);
    }
    return matched.size===claimIds.size?[...matched]:null;
  }

  async returnPurchaseOrderToSupplier(tenantId: string, orderId: string, body: unknown) {
    const source=objectValue(body),locationId=text(source.storageLocationId),returnId=text(source.returnId);
    if(!returnId||returnId.length>128)throw new BadRequestException('Не указан идентификатор возврата.');
    if(!locationId)throw new BadRequestException('Выберите склад возврата.');
    const stage=Object.hasOwn(source,'stage')?this.purchaseStageIndex(source.stage):null;
    const clock=new Date().toISOString();
    const supplierReturn=await this.prisma.$transaction(async(tx:Tx)=>{
      await tx.$queryRaw`SELECT 1 AS locked FROM (SELECT pg_advisory_xact_lock(hashtext(${tenantId}), hashtext(${orderId})) ) AS guard`;
      // Serialize claims with cancellation of the originating receipt.
      await tx.$queryRaw`SELECT id FROM "InventoryPurchaseOrder" WHERE "tenantId"=${tenantId} AND "orderId"=${orderId} FOR UPDATE`;
      await tx.$queryRaw`SELECT 1 AS locked FROM (SELECT pg_advisory_xact_lock(hashtext(${tenantId}), 1462701)) AS guard`;
      const movementId='inventory-supplier-return-'+returnId;
      const previous=await tx.inventoryMovement.findFirst({where:{tenantId,movementId}});
      if(previous){
        const claimIds=await this.matchesStoredSupplierReturn(tx,tenantId,orderId,previous,source,locationId,stage);
        if(claimIds)return {orderId,returnId,movementId,storageLocationId:locationId,claimIds,applied:false};
        throw new ConflictException('Идентификатор возврата уже использован с другими данными. Обновите заказ.');
      }
      const row:PurchaseOrderWithLines|null=await tx.inventoryPurchaseOrder.findFirst({where:{tenantId,orderId},include:{lines:true}});
      const lifecycle=objectValue(row?.stageLifecycle),stages=objectValue(lifecycle.stages);
      const scoped=stage===null?null:objectValue(stages[String(stage)]);
      const relevant=objectValue(scoped?.receipt);
      if(stage===null&&text(source.receiptMovementId)&&text(source.receiptMovementId)!==text(row?.receiptMovementId))
        throw new ConflictException('Откройте актуальный полученный список.');
      if(stage!==null&&(scoped?.status!=='received'||text(source.receiptMovementId)!==text(relevant.receiptMovementId)))
        throw new ConflictException('Откройте актуальный полученный список.');
      const order=stage===null?row:row&&{...row,status:text(scoped?.status),receiptDetails:relevant,
        lines:row.lines.filter(line=>purchaseListStage(line.availability)===stage)};
      // Reconciled receipts retain what was ordered, but only what actually
      // arrived can be returned. Old receipts keep their original contract.
      const savedActual=objectValue(order?.receiptDetails).actual;
      const actual=Array.isArray(savedActual);
      const orderLines=actual?savedActual:order?.lines||[],ids=[...new Set<string>(orderLines.map((l:AnyRecord)=>l.itemId))];
      const inventory=ids.length?await tx.inventoryItem.findMany({where:{tenantId,itemId:{in:ids},archivedAt:null},
        select:{id:true,itemId:true,unit:true,grossWeight:true,tareWeight:true,packageQuantity:true}}):[];
      const ref=new Map<string,string>(inventory.map((item:AnyRecord)=>[item.id,item.itemId]));
      const balances=ref.size?await tx.inventoryMovementLine.groupBy({
        by:['inventoryItemId','direction'],where:{tenantId,storageLocationId:locationId,inventoryItemId:{in:[...ref.keys()]}},
        _sum:{quantity:true,containerDelta:true},
      }):[];
      const claims=await tx.inventorySupplierClaim.findMany({where:{tenantId,orderId},select:{orderLineId:true,itemId:true,packages:true,sourceKind:true}});
      const previousReturns=actual?claims.filter((c:AnyRecord)=>c.sourceKind!=='receipt-shortage'):claims;
      const plan=await planProfessionalPurchaseOrder('return',{
        command:{returnId,storageLocationId:locationId,lines:source.lines,occurredAt:source.occurredAt,note:source.note},clock,
        order:order?{status:order.status,lines:orderLines.map((l:AnyRecord)=>({id:l.id,itemId:l.itemId,packageSize:l.packageSize,packages:l.packages,packPrice:l.packPrice}))}:null,
        items:inventory.map(({id,...item}:AnyRecord)=>item),claims:previousReturns,
        balances:balances.map((row:AnyRecord)=>({itemId:ref.get(row.inventoryItemId),direction:row.direction,
          quantity:row._sum.quantity,containerDelta:row._sum.containerDelta})),
      });
      if(!order||!Array.isArray(plan.lines)||!Array.isArray(plan.claims)||plan.lines.length<1||plan.lines.length!==plan.claims.length)
        throw new BadRequestException('Некорректный план возврата.');
      const occurredAt=new Date(String(plan.occurredAt));
      if(!Number.isFinite(occurredAt.getTime()))throw new BadRequestException('Некорректная дата возврата.');
      await this.assertStorageLocations(tx,tenantId,[locationId]);
      const byId=new Map<string,AnyRecord>(orderLines.map((row:AnyRecord)=>[row.id,row]));
      for(const row of plan.lines){
        if(!row||!ids.includes(row.itemId)||row.direction!=='OUT'||row.storageLocationId!==locationId||
          !Number.isFinite(row.quantity)||row.quantity<0||
          (row.containerDelta!==undefined&&(!Number.isSafeInteger(row.containerDelta)||row.containerDelta>=0)))
          throw new BadRequestException('Некорректная складская строка возврата.');
      }
      for(const row of plan.claims){
        if(!row||!ids.includes(row.itemId)||(row.orderLineId!=null&&byId.get(row.orderLineId)?.itemId!==row.itemId)||
          !Number.isSafeInteger(row.packages)||row.packages<=0||!Number.isFinite(row.packPrice)||row.packPrice<0||
          !Number.isFinite(row.amount)||row.amount<0||!text(row.reason))
          throw new BadRequestException('Некорректная претензия поставщику.');
      }
      await this.createMovementInTx(tx,tenantId,{
        movementId,kind:'SUPPLIER_RETURN',sourceType:'inventory-supplier-return',sourceId:orderId,occurredAt,
        note:text(plan.note),lines:plan.lines.map((l:AnyRecord)=>({itemId:l.itemId,quantity:l.quantity,direction:'OUT',
          storageLocationId:locationId,containerDelta:l.containerDelta,note:text(l.note)})),
      },{allowSupplierReturn:true});
      const rootId=order.parentOrderId||orderId;
      const childId=order.parentOrderId?orderId:(await this.lockLinkedPurchaseOrder(tx,tenantId,rootId))?.orderId;
      const sequence=await tx.inventoryMovement.aggregate({where:{tenantId,sourceId:{in:childId?[rootId,childId]:[rootId]},sourceType:'inventory-supplier-return'},
        _max:{orderReturnSequence:true}});
      await tx.inventoryMovement.update({where:{tenantId_movementId:{tenantId,movementId}},data:{
        orderReturnSequence:(sequence._max.orderReturnSequence||1)+1,
      }});
      const returnIds:string[]=[];
      for(const c of plan.claims){
        const claimId=randomUUID();
        await tx.inventorySupplierClaim.create({data:{
          tenantId,claimId,orderId,itemId:c.itemId,orderLineId:c.orderLineId,
          sourceKind:'supplier-return',packages:c.packages,packPrice:c.packPrice,amount:c.amount,reason:text(c.reason),movementId,
        }});
        returnIds.push(claimId);
      }
      if(stage!==null){
        const prior=Array.isArray(relevant.returnIds)?relevant.returnIds:[];
        stages[String(stage)]={...scoped,receipt:{...relevant,returnIds:[...prior,...returnIds]}};
        await tx.inventoryPurchaseOrder.update({where:{id:order.id},data:{stageLifecycle:{...lifecycle,stages} as Prisma.InputJsonValue,
          updatedAt:new Date(Math.max(Date.now(),order.updatedAt.getTime()+1))}});
      }
      return {orderId,returnId,movementId,storageLocationId:locationId,claimIds:returnIds,applied:true};
    },{timeout:60000,maxWait:10000});
    return {...await this.snapshot(tenantId),supplierReturn};
  }

  // The claim exists before money moves. A reimbursement is posted atomically
  // to Finance's canonical wallet ledger, never as a fabricated sale.
  async refundSupplierClaim(tenantId: string, claimId: string, body: unknown) {
    const source=objectValue(body),settlementId=text(source.settlementId),clock=new Date().toISOString();
    if(!settlementId||settlementId.length>128)throw new BadRequestException('Не указан идентификатор погашения.');
    await this.prisma.$transaction(async(tx:Tx)=>{
      await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtext(${tenantId}), hashtext(${'supplier-claim-settlement:'+settlementId}))::text`;
      await tx.$queryRaw`SELECT 1 AS locked FROM (SELECT pg_advisory_xact_lock(hashtext(${tenantId}), hashtext(${claimId}))) AS guard`;
      const previous=await tx.inventorySupplierClaimSettlement.findFirst({where:{tenantId,settlementId},select:{claimId:true,amount:true,walletId:true,walletName:true,occurredAt:true}});
      if(previous&&(previous.claimId!==claimId||decimalNumber(previous.amount)!==Number(String(source.amount??'').replace(',','.'))||
        previous.walletId!==text(source.walletId)||previous.walletName!==text(source.walletName)||
        (source.occurredAt!=null&&source.occurredAt!==''&&Date.parse(text(source.occurredAt))!==previous.occurredAt.getTime())))
        throw new ConflictException('Идентификатор погашения уже использован с другими данными. Обновите заказ.');
      const claim=await tx.inventorySupplierClaim.findFirst({where:{tenantId,claimId},select:{id:true,amount:true,settledAmount:true}});
      const plan=await planProfessionalPurchaseOrder('claim-settlement',{
        command:{settlementId,walletId:source.walletId,walletName:source.walletName,amount:source.amount,occurredAt:source.occurredAt},
        clock,claimId,claim:claim?{amount:claim.amount,settledAmount:claim.settledAmount}:null,previous,
      });
      if(plan.noop===true&&previous?.claimId===claimId)return;
      const occurredAt=new Date(String(plan.occurredAt));
      if(!claim||previous||plan.noop!==false||plan.settlementId!==settlementId||!text(plan.walletId)||
        !Number.isFinite(plan.amount)||plan.amount<=0||!Number.isFinite(plan.nextAmount)||!Number.isFinite(occurredAt.getTime()))
        throw new BadRequestException('Некорректный план погашения претензии.');
      const walletId=text(plan.walletId),walletName=text(plan.walletName);
      await this.finance.recordInventorySupplierRefundInTx(
        tx as Prisma.TransactionClient,tenantId,claimId,settlementId,walletId,walletName,plan.amount,occurredAt,
      );
      await tx.inventorySupplierClaimSettlement.create({data:{
        tenantId,settlementId,claimId,kind:'refund',amount:plan.amount,walletId,walletName,
        financeOperationId:'inventory-supplier-refund-'+settlementId,occurredAt,
      }});
      await tx.inventorySupplierClaim.update({where:{id:claim.id},data:{settledAmount:plan.nextAmount}});
    },{timeout:60000,maxWait:10000});
    return this.snapshot(tenantId);
  }

  // The short working name is entered by the specialist, not supplied by an
  // external price list. It must identify exactly one active item per tenant.
  private async assertInventoryNameAvailable(tx: Tx, tenantId: string, name: string, exceptId = '') {
    const normalized = (value: string) => value.trim().replace(/\s+/g, ' ').toLocaleLowerCase('ru-RU');
    const key = normalized(name);
    const existing = await tx.inventoryItem.findMany({
      where: { tenantId, archivedAt: null },
      select: { id: true, name: true },
    });
    if (existing.some((item: {id: string; name: string}) =>
      item.id !== exceptId && normalized(item.name) === key))
      throw new BadRequestException('Такое короткое название уже есть на складе. Укажите другое.');
  }

  private async manualInventoryCode(tx: Tx, tenantId: string, value: unknown, exceptId = '') {
    if (value == null || value === '') return null;
    if (typeof value !== 'string') throw new BadRequestException('Код должен быть текстом.');
    const code = value.trim();
    if (!code) return null;
    if (code.length > 128) throw new BadRequestException('Код не должен превышать 128 символов.');
    const existing = await tx.inventoryItem.findFirst({
      where: {tenantId,code,...(exceptId ? {id:{not:exceptId}} : {})},
      select:{id:true},
    });
    if (existing) throw new BadRequestException('Этот код уже присвоен другой складской карточке. Свяжите товар с ней.');
    return code;
  }

  private async lockInventoryOrder(tx: Tx, tenantId: string) {
    const key = `inventory-order:${tenantId}`;
    await tx.$queryRaw`SELECT 1 AS locked FROM pg_advisory_xact_lock(hashtext(${key}))`;
  }

  private stockRankFacts(tx: Tx, tenantId: string, manufacturer?: string) {
    return tx.inventoryItem.findMany({
      where: { tenantId, archivedAt: null, ...(manufacturer === undefined ? {} : { manufacturer }) },
      select: { id: true, itemId: true, position: true, name: true, manufacturer: true },
      orderBy: [{ manufacturer: 'asc' }, { position: 'asc' }, { id: 'asc' }],
    });
  }

  private async writeStockRanks(tx: Tx, tenantId: string, facts: AnyRecord[], ranks: unknown) {
    const known = new Map(facts.map(row => [row.id, row])), seen = new Set<string>();
    if (!Array.isArray(ranks) || ranks.length > known.size)
      throw new BadRequestException('Некорректный план нумерации складских позиций.');
    const changes: AnyRecord[] = [];
    const positions: {itemId: string; position: number}[] = [];
    for (const rank of ranks) {
      const row = known.get(rank?.id);
      if (!row || seen.has(rank.id) || !Number.isSafeInteger(rank.position) || rank.position < 1 || rank.position > 2147483647)
        throw new BadRequestException('Некорректный план нумерации складских позиций.');
      seen.add(rank.id);
      if (Number(row.position) !== rank.position) changes.push(rank);
      positions.push({ itemId: row.itemId, position: rank.position });
    }
    for (let offset = 0; offset < changes.length; offset += 4000) {
      const batch = changes.slice(offset, offset + 4000);
      const cases = batch.map(row => Prisma.sql`WHEN ${row.id} THEN ${row.position}`);
      await tx.$executeRaw(Prisma.sql`
        UPDATE "InventoryItem" SET "position" = CASE "id" ${Prisma.join(cases, ' ')} ELSE "position" END
        WHERE "tenantId" = ${tenantId} AND "id" IN (${Prisma.join(batch.map(row => row.id))})
      `);
    }
    return positions;
  }

  private async compactInventoryPositions(tx: Tx, tenantId: string, manufacturer: string,
    clearItemIds: Set<string> = new Set()): Promise<{ itemId: string; position: number }[]> {
    const items = await this.stockRankFacts(tx, tenantId, manufacturer);
    if (!items.length) return [];
    const plan = await planProfessionalPurchaseOrder('stock-ranks', { operation: 'compact', items, moved: [...clearItemIds] });
    return this.writeStockRanks(tx, tenantId, items, plan.ranks);
  }

  private async placeStockItem(tx: Tx, tenantId: string, manufacturer: string, requested: unknown, existingId?: string) {
    const items = await this.stockRankFacts(tx, tenantId, manufacturer);
    const plan = await planProfessionalPurchaseOrder('stock-ranks', { operation: 'place', items, requested, existingId });
    if (!Number.isSafeInteger(plan.position) || plan.position < 1 || plan.position > 2147483647)
      throw new BadRequestException('Некорректный порядковый номер.');
    await this.writeStockRanks(tx, tenantId, items, plan.ranks);
    return plan.position;
  }

  // "Clear number" means MOVE TO END. Every selected item is numbered
  // after the remaining items; all affected manufacturer ranks stay 1..N.
  async clearItemPositions(tenantId: string, body: unknown) {
    const source = objectValue(body);
    const raw = Array.isArray(source.items) ? source.items : [];
    if (!raw.length || raw.length > 10000)
      throw new BadRequestException('Выберите от 1 до 10000 товаров.');
    const selected = raw.map((entry: unknown) => {
      const value = objectValue(entry);
      const itemId = text(value.itemId);
      const expectedPosition = value.expectedPosition;
      if (!itemId || !Number.isSafeInteger(expectedPosition)
        || expectedPosition < 0 || expectedPosition > 2147483647)
        throw new BadRequestException('Обновите склад перед очисткой номеров.');
      return { itemId, expectedPosition };
    });
    const ids = selected.map(row => row.itemId);
    if (new Set(ids).size !== ids.length)
      throw new BadRequestException('Повторяющаяся позиция.');
    const previous = new Map(selected.map(row => [row.itemId, row.expectedPosition]));
    const positions: { itemId: string; position: number }[] = [];
    await this.prisma.$transaction(async (tx: Tx) => {
      await this.lockInventoryOrder(tx, tenantId);
      const targets: AnyRecord[] = await tx.inventoryItem.findMany({
        where: { tenantId, archivedAt: null, itemId: { in: ids } },
        select: { itemId: true, position: true, manufacturer: true },
      });
      if (targets.length !== ids.length
        || targets.some(row => Number(row.position) !== previous.get(String(row.itemId))))
        throw new BadRequestException('Порядок изменился. Обновите склад и повторите.');
      const manufacturers = [...new Set(targets.map(row => String(row.manufacturer || '')))].sort();
      const toClear = new Set(ids);
      for (const manufacturer of manufacturers) {
        positions.push(...await this.compactInventoryPositions(tx, tenantId, manufacturer, toClear));
      }
    }, { maxWait: 10000, timeout: 120000 });
    return { clearedItemIds: ids, positions };
  }

  // Every reorder is a permutation of complete manufacturer-local lists.
  // One request may include several manufacturers; ALL are validated and
  // committed together under the same tenant order lock. Item ranks are 1..N
  // after commit, including legacy rows with no previous number.
  async reorderItems(tenantId: string, body: unknown) {
    const source = objectValue(body);
    const raw = Array.isArray(source.reorders) ? source.reorders : [source];
    if (!raw.length || raw.length > 100)
      throw new BadRequestException('Выберите от 1 до 100 групп перестановки.');
    const plans = raw.map(input => {
      const row = objectValue(input);
      const manufacturer = text(row.manufacturer);
      const itemIds = Array.isArray(row.itemIds) ? row.itemIds.map(text) : [];
      const previousPositions = Array.isArray(row.previousPositions)
        ? row.previousPositions : [];
      if (!itemIds.length || itemIds.length > 10000
        || new Set(itemIds).size !== itemIds.length || itemIds.some(id=>!id))
        throw new BadRequestException('Некорректный список материалов.');
      if (previousPositions.length !== itemIds.length
        || previousPositions.some(value=>!Number.isSafeInteger(value) || value<0))
        throw new BadRequestException('Список изменился. Обновите склад перед перемещением.');
      return { manufacturer, itemIds, previousPositions };
    });
    if (new Set(plans.map(plan=>plan.manufacturer)).size !== plans.length)
      throw new BadRequestException('Повторяющийся производитель в перестановке.');

    await this.prisma.$transaction(async (tx: Tx) => {
      await this.lockInventoryOrder(tx, tenantId);
      const items = await tx.inventoryItem.findMany({
        where: { tenantId, archivedAt: null, manufacturer: { in: plans.map(plan => plan.manufacturer) } },
        select: { id: true, itemId: true, manufacturer: true, position: true },
      });
      const result = await planProfessionalPurchaseOrder('stock-ranks', { operation: 'reorder', items, plans });
      await this.writeStockRanks(tx, tenantId, items, result.ranks);
    }, { maxWait:10000, timeout:120000 });
    return this.snapshot(tenantId);
  }

  private stockCardProposal(raw:unknown) {
    const plan=objectValue(raw);
    const allowed=new Set(['catalogName','nominalQuantity','nominalUnit','receiptUnit','thresholdUnit','containerMode',
      'conversionRules','resourceLimit','resourceStockQuantity','resourceUnit','resourceExhaustionAction','serviceStartAt','serviceEndAt',
      'name','unit','manufacturer','productType','category','location','supplier','minStock','targetStock','packageQuantity',
      'grossWeight','tareWeight','lastPurchasePrice','referencePrice','sku','barcode','identifierPairs','targetStockMode',
      'containerCount','trackLots','canConsume','canSell','consumeUnit','consumeQuantity','saleUnit','saleQuantity',
      'saleMarkupMode','saleMarkupValue','salePrice']);
    if(Object.keys(plan).some(key=>!allowed.has(key)))throw new BadRequestException('Некорректная карточка склада.');
    return plan;
  }

  async createItem(tenantId: string, body: unknown, db?: Tx) {
    const source=objectValue(body);
    const card=this.stockCardProposal(await planProfessionalPurchaseOrder('stock-card',{input:source,create:true}));
    const {name,unit,lastPurchasePrice:purchasePrice}=card;
    const itemId=text(source.itemId)||randomUUID();
    const initialQuantity=nonNegative(source.quantity);
    const work = async (tx: Tx) => {
      await this.lockInventoryOrder(tx, tenantId);
      await this.assertInventoryNameAvailable(tx, tenantId, name);
      await assertStockBarcodeAvailable(tx,tenantId,card.barcode);
      const code=await this.manualInventoryCode(tx,tenantId,source.code);
      const manufacturer = optionalText(source.manufacturer);
      const assignedPosition = await this.placeStockItem(tx, tenantId, manufacturer, source.position);
      const classificationGroupId = await this.resolveItemGroup(tx, tenantId, source);
      const criteriaValues = 'criteriaValues' in source
        ? await this.criteria.validateSelections(tx as Prisma.TransactionClient, tenantId, source.criteriaValues)
        : undefined;
      await tx.inventoryItem.create({
        data: {
          tenantId,
          itemId,
          code,
          name,
          classificationGroupId,
          ...(criteriaValues === undefined ? {} : { criteriaValues }),
          ...card,
          unit,
          position: assignedPosition,
        },
      });

      if (initialQuantity > 0) {
        await this.createMovementInTx(tx, tenantId, {
          kind: 'RECEIPT',
          sourceType: 'initial-stock',
          sourceId: itemId,
          occurredAt: source.occurredAt,
          note: 'Начальный остаток',
          lines: [{
            itemId,
            quantity: initialQuantity,
            unitCost: purchasePrice,
            supplier: source.supplier,
            listPrice: source.listPrice,
            discountPercent: source.discountPercent,
          }],
        });
      }
    };
    if (db) await work(db); else await this.prisma.$transaction(work,{timeout:30000});

    return db ? { itemId } : this.snapshot(tenantId);
  }

  // Archiving only changes the active catalog flag. Inventory history is never
  // rewritten and no full /inventory snapshot is reconstructed for this action.
  private async assertItemsCanBeArchived(tx: Tx, tenantId: string, items: AnyRecord[]) {
    if (!items.length) return;
    const ids = items.map(item => item.id);
    // SQL produces facts only. Professional decides whether these facts allow archive.
    const [totals, orders] = await Promise.all([
      tx.inventoryMovementLine.groupBy({
        by: ['inventoryItemId', 'storageLocationId', 'direction'],
        where: { tenantId, inventoryItemId: { in: ids } },
        _sum: { quantity: true, containerDelta: true },
      }),
      tx.$queryRaw`SELECT DISTINCT ord.status FROM "InventoryPurchaseOrderLine" AS line
        JOIN "InventoryPurchaseOrder" AS ord ON ord.id=line."purchaseOrderId" AND ord."tenantId"=line."tenantId"
        WHERE line."tenantId"=${tenantId} AND line."itemId" IN (${Prisma.join(items.map(item => item.itemId))})`,
    ]);
    const result = await planProfessionalPurchaseOrder('archive-stock-items', {
      items: items.map(item => ({ id: item.id, name: item.name, containerCount: item.containerCount })),
      totals: totals.map((row: AnyRecord) => ({ inventoryItemId: row.inventoryItemId,
        storageLocationId: row.storageLocationId, direction: row.direction,
        quantity: row._sum.quantity, containerDelta: row._sum.containerDelta })),
      orderStatuses: orders.map((row: AnyRecord) => row.status),
    });
    if (result.archive !== true) throw new BadRequestException('Некорректный план архива товаров.');
  }

  // One server request for selected product characteristics; no N repeated full
  // inventory snapshots. Physical movements and purchase history are untouched.
  async updateItemsBatch(tenantId: string, body: unknown) {
    const source = objectValue(body);
    const raw = Array.isArray(source.updates) ? source.updates : [];
    if (!raw.length || raw.length > 100)
      throw new BadRequestException('Выберите от 1 до 100 позиций для изменения.');
    const allowed = new Set([
      'category', 'productType', 'name', 'manufacturer', 'code', 'sku', 'barcode',
      'supplier', 'referencePrice', 'unit', 'packageQuantity',
      'grossWeight', 'tareWeight', 'minStock', 'targetStock',
      'canConsume', 'canSell',
    ]);
    const updates = raw.map((value: unknown) => {
      const input = objectValue(value);
      const itemId = text(input.itemId);
      const patch = objectValue(input.patch);
      const keys = Object.keys(patch);
      if (!itemId || !keys.length || keys.some(key => !allowed.has(key)))
        throw new BadRequestException('Выберите товар и допустимые поля изменения.');
      return { itemId, patch };
    });
    const ids = updates.map(row => row.itemId);
    if (new Set(ids).size !== ids.length)
      throw new BadRequestException('Повторяющаяся позиция в изменениях.');
    await this.prisma.$transaction(async (tx: Tx) => {
      await this.lockInventoryOrder(tx, tenantId);
      const existing = await tx.inventoryItem.findMany({
        where: { tenantId, itemId: { in: ids }, archivedAt: null },
        select: { id: true, itemId: true },
      });
      if (existing.length !== ids.length)
        throw new BadRequestException('Состав товаров изменился. Обновите остатки.');
      // Lock once in deterministic order. Existing updateItem remains the sole
      // owner of every field validation and classification rule.
      await tx.$queryRaw`SELECT id FROM "InventoryItem"
        WHERE id IN (${Prisma.join(existing.map((item: AnyRecord) => item.id))})
        ORDER BY id FOR UPDATE`;
      for (const update of updates) {
        await this.updateItem(tenantId, update.itemId, update.patch, tx);
      }
    }, { maxWait: 10000, timeout: 120000 });
    return { updatedItemIds: ids };
  }

  async archiveSelectedItems(tenantId: string, body: unknown) {
    const source = objectValue(body);
    const ids = Array.isArray(source.itemIds) ? source.itemIds.map(text) : [];
    if (!ids.length || ids.length > 500 || ids.some(id => !id) || new Set(ids).size !== ids.length)
      throw new BadRequestException('Выберите от 1 до 500 разных товаров.');
    const positions: { itemId: string; position: number }[] = [];
    await this.prisma.$transaction(async (tx: Tx) => {
      await this.lockInventoryOrder(tx, tenantId);
      const items = await tx.inventoryItem.findMany({
        where: { tenantId, itemId: { in: ids } },
      });
      if (items.length !== ids.length)
        throw new BadRequestException('Одна из позиций не найдена. Обновите остатки.');
      const active = items.filter((item: AnyRecord) => !item.archivedAt);
      if (!active.length) {
        // Repair legacy archived rows on an idempotent retry, without deleting history.
        await tx.inventorySupplierOffer.updateMany({where:{tenantId,inventoryItemId:{in:items.map((item: AnyRecord)=>item.id)},isActive:true},data:{isActive:false}});
        return;
      }
      // Lock the selected items with one query, rather than one per product.
      await tx.$queryRaw`SELECT id FROM "InventoryItem"
        WHERE id IN (${Prisma.join(active.map((item: AnyRecord) => item.id))})
        ORDER BY id FOR UPDATE`;
      const lockedItems = await tx.inventoryItem.findMany({ where: { tenantId, id: { in: active.map((row: AnyRecord) => row.id) } } });
      await this.assertItemsCanBeArchived(tx, tenantId, lockedItems);
      const updated = await tx.inventoryItem.updateMany({
        where: { tenantId, itemId: { in: active.map((item: AnyRecord) => item.itemId) }, archivedAt: null },
        data: { archivedAt: new Date() },
      });
      if (updated.count !== active.length)
        throw new BadRequestException('Состав товаров изменился. Повторите операцию.');
      await tx.inventorySupplierOffer.updateMany({where:{tenantId,inventoryItemId:{in:items.map((item: AnyRecord)=>item.id)},isActive:true},data:{isActive:false}});
      // Removing a numbered product must never leave a gap in its company.
      // The archive flag and rank compaction commit in the SAME transaction.
      for (const manufacturer of [...new Set<string>(active.map((item: AnyRecord) =>
        String(item.manufacturer || '')))].sort()) {
        positions.push(...await this.compactInventoryPositions(tx, tenantId, manufacturer));
      }
    }, { maxWait: 10000, timeout: 120000 });
    // Compact confirmation lets Professional update the in-memory order
    // without an extra full inventory snapshot.
    return { archivedItemIds: ids, positions };
  }

  async updateItem(tenantId: string, itemId: string, body: unknown, db?: Tx) {
    const source = objectValue(body);
    // Public manual number writes must carry the last visible value. Internal
    // transfer/import transactions may pass their own DB context instead.
    if (!db && 'position' in source && !('expectedPosition' in source))
      throw new BadRequestException('Обновите склад перед изменением номера.');
    if (!db) {
      await this.prisma.$transaction(async (tx: Tx) => {
        await this.updateItem(tenantId, itemId, body, tx);
      }, { maxWait: 10000, timeout: 60000 });
      return this.snapshot(tenantId);
    }
    const owner = db || this.prisma;
    if (db && ('code' in source || 'sku' in source || 'barcode' in source || 'name' in source || 'position' in source || 'manufacturer' in source || source.archived === true))
      await this.lockInventoryOrder(owner, tenantId);
    await owner.$queryRaw`SELECT id FROM "InventoryItem" WHERE "tenantId"=${tenantId} AND "itemId"=${itemId} FOR UPDATE`;
    const current = await owner.inventoryItem.findFirst({ where: { tenantId, itemId, archivedAt: null } });
    if (!current) throw new NotFoundException('Позиция склада не найдена');
    if ('position' in source && 'expectedPosition' in source
      && (!Number.isSafeInteger(source.expectedPosition)
        || Number(source.expectedPosition) !== Number(current.position))) {
      throw new BadRequestException('Порядок изменился в другом окне. Обновите склад.');
    }

    const [existingMovement,targets,ownerOffer]=await Promise.all([
      'unit' in source?owner.inventoryMovementLine.findFirst({where:{tenantId,inventoryItemId:current.id},select:{id:true}}):null,
      'targetStock' in source?owner.inventoryLocationTarget.findMany({where:{tenantId,inventoryItemId:current.id},select:{targetStock:true}}):[],
      'referencePrice' in source&&current.primaryOfferId?owner.inventorySupplierOffer.findFirst({
        where:{tenantId,inventoryItemId:current.id,offerId:current.primaryOfferId,isActive:true},
      }):null,
    ]);
    const data=this.stockCardProposal(await planProfessionalPurchaseOrder('stock-card',{
      input:source,create:false,
      current:{unit:current.unit,nominalQuantity:current.nominalQuantity,nominalUnit:current.nominalUnit,
        grossWeight:current.grossWeight,tareWeight:current.tareWeight,resourceLimit:current.resourceLimit,
        resourceUnit:current.resourceUnit,resourceExhaustionAction:current.resourceExhaustionAction,
        resourceStockQuantity:current.resourceStockQuantity,serviceStartAt:current.serviceStartAt,serviceEndAt:current.serviceEndAt,
        targetStock:current.targetStock,targetStockMode:current.targetStockMode,
        sku:current.sku,barcode:current.barcode,identifierPairs:current.identifierPairs},
      hasMovements:Boolean(existingMovement),targets,
      offer:ownerOffer?{listPrice:ownerOffer.listPrice,actualPrice:ownerOffer.actualPrice,
        discountPercent:ownerOffer.discountPercent,agreementPriced:ownerOffer.agreementPriced}:null,
    }));
    const classificationGroupId=db?await this.resolveItemGroup(db,tenantId,source,current):undefined;
    if(classificationGroupId!==undefined)data.classificationGroupId=classificationGroupId;
    if('criteriaValues' in source)data.criteriaValues=await this.criteria.validateSelections(
      owner as Prisma.TransactionClient,tenantId,source.criteriaValues,current.criteriaValues);
    if('name' in data)await this.assertInventoryNameAvailable(owner,tenantId,data.name,current.id);
    if('code' in source)data.code=await this.manualInventoryCode(owner,tenantId,source.code,current.id);
    if ('barcode' in data && data.barcode !== current.barcode)
      await assertStockBarcodeAvailable(owner,tenantId,data.barcode,current.id);
    const manufacturer = 'manufacturer' in data ? data.manufacturer : current.manufacturer;
    const changedManufacturer = manufacturer !== current.manufacturer;
    const positionSpecified = 'position' in source;
    if (positionSpecified || changedManufacturer) data.position = await this.placeStockItem(
      owner, tenantId, manufacturer, positionSpecified ? source.position : null, changedManufacturer ? undefined : current.id,
    );
    if (source.archived === true) {
      if (!db) throw new BadRequestException('Для удаления требуется транзакция.');
      await this.assertItemsCanBeArchived(db, tenantId, [current]);
      data.archivedAt = new Date();
      await db.inventorySupplierOffer.updateMany({where:{tenantId,inventoryItemId:current.id,isActive:true},data:{isActive:false}});
    }

    await owner.inventoryItem.update({ where: { id: current.id }, data });
    // Any removal from the original company (archive or transfer) must close
    // the vacated rank. Never leave a missing ordinal after an item is hidden.
    if (changedManufacturer || source.archived === true)
      await this.compactInventoryPositions(owner, tenantId, String(current.manufacturer || ''));
    return db ? { itemId } : this.snapshot(tenantId);
  }

  async correctPurchaseOrder(tenantId: string,orderId: string,body: unknown) {
    const raw=objectValue(body);
    const correctionId=text(raw.correctionId), expected=new Date(text(raw.expectedUpdatedAt));
    if(!correctionId || correctionId.length>128 || !Number.isFinite(expected.getTime()))
      throw new BadRequestException('Обновите заказ перед исправлением.');
    const signature=createHash('sha256').update(JSON.stringify([raw.counterpartyId||'',raw.note??null,raw.lines,
      raw.actualPaidTotal??null,raw.expectedUpdatedAt,raw.reason||''])).digest('hex');
    await this.prisma.$transaction(async(tx:Tx)=>{
      await tx.$queryRaw`SELECT id FROM "InventoryPurchaseOrder" WHERE "tenantId"=${tenantId} AND "orderId"=${orderId} FOR UPDATE`;
      const order=await tx.inventoryPurchaseOrder.findUnique({
        where:{tenantId_orderId:{tenantId,orderId}},include:{lines:{orderBy:{position:'asc'}}},
      });
      if(!order || !order.financeOperationId) throw new BadRequestException('Оплаченный заказ не найден.');
      if(await this.finance.inventoryPurchaseCorrectionAppliedInTx(tx as Prisma.TransactionClient,tenantId,order.financeOperationId,orderId,correctionId,signature)) return;
      await this.approvePurchaseOrderChange('correct', order, expected);
      let supplier=text(order.supplier);
      const counterpartyId=text(raw.counterpartyId);
      if(counterpartyId) supplier=await this.planPurchaseOrderSupplier(tx,tenantId,counterpartyId);
      if(!supplier) throw new BadRequestException('Выберите контрагента.');
      const lines=await this.planPurchaseOrderStorageRows(tx,tenantId,raw.lines,supplier);
      const note=raw.note==null?order.note:optionalText(raw.note);
      await this.finance.correctInventoryPurchaseExpenseInTx(tx as Prisma.TransactionClient,tenantId,order.financeOperationId,orderId,
        lines.map(line=>({name:line.name,packages:line.packages,packPrice:line.packPrice})),
        {id:correctionId,signature,actualPaidTotal:raw.actualPaidTotal,reason:text(raw.reason),
          beforeOrder:{supplier:order.supplier,note:order.note,lines:order.lines.map((line:AnyRecord)=>({
            itemId:line.itemId,name:line.name,offerId:line.offerId,sku:line.sku,barcode:line.barcode,
            packages:line.packages,packPrice:decimalNumber(line.packPrice),packageSize:decimalNumber(line.packageSize),
          }))}},
      );
      await tx.inventoryPurchaseOrderLine.deleteMany({where:{tenantId,purchaseOrderId:order.id}});
      await tx.inventoryPurchaseOrderLine.createMany({data:lines.map(line=>({...line,purchaseOrderId:order.id}))});
      await tx.inventoryPurchaseOrder.update({where:{id:order.id},data:{supplier,note}});
    },{timeout:60000,maxWait:10000});
    return this.snapshot(tenantId);
  }

  private async findCatalogItem(owner: Tx | PrismaService, tenantId: string, itemId: string) {
    const item = await owner.inventoryItem.findFirst({ where: { tenantId, itemId, archivedAt: null } });
    if (!item) throw new NotFoundException('Продукт не найден');
    return item;
  }

  private async lockSupplierOfferItem(tx: Tx, tenantId: string, itemId: string) {
    await tx.$queryRaw`SELECT id FROM "InventoryItem" WHERE "tenantId"=${tenantId} AND "itemId"=${itemId} FOR UPDATE`;
    return this.findCatalogItem(tx, tenantId, itemId);
  }

  private stockOfferFields(raw: unknown) {
    const data = objectValue(raw);
    const numbers = new Set(['listPrice','discountPercent','actualPrice','unitsPerOffer']);
    const strings = new Set(['supplier','supplierSku','note']);
    if (Object.entries(data).some(([key,value]) =>
      numbers.has(key) ? value !== null && (typeof value !== 'number' || value < 0 || !Number.isFinite(value))
        : strings.has(key) ? typeof value !== 'string' : key !== 'isActive' || value !== false))
      throw new BadRequestException('Некорректный план предложения поставщика.');
    return data;
  }

  private stockOfferItemFields(raw: unknown, offerId: string | null) {
    const data = objectValue(raw);
    if (Object.entries(data).some(([key,value]) => key === 'primaryOfferId' ? value !== offerId
      : key === 'referencePrice' ? typeof value !== 'number' || value < 0 || !Number.isFinite(value)
      : ['supplier','catalogName'].includes(key) ? typeof value !== 'string' : true))
      throw new BadRequestException('Некорректный план основной цены.');
    return data;
  }

  private offerInput(body: unknown) {
    const source = objectValue(body);
    return Object.fromEntries(['supplier','supplierSku','listPrice','discountPercent','actualPrice','unitsPerOffer','note']
      .filter(key => key in source).map(key => [key, source[key]]));
  }

  async createSupplierOffer(tenantId: string, itemId: string, body: unknown) {
    await this.prisma.$transaction(async (tx: Tx) => {
      const item = await this.lockSupplierOfferItem(tx, tenantId, itemId);
      const plan = await planProfessionalPurchaseOrder('stock-supplier-offer', { operation: 'create', input: this.offerInput(body) });
      await tx.inventorySupplierOffer.create({
        data: { ...this.stockOfferFields(plan.offer), tenantId, inventoryItemId: item.id, offerId: randomUUID(), isActive: true },
      });
    }, { timeout: 15000 });
    return this.snapshot(tenantId);
  }

  async updateSupplierOffer(tenantId: string, itemId: string, offerId: string, body: unknown) {
    await this.prisma.$transaction(async (tx: Tx) => {
      const item = await this.lockSupplierOfferItem(tx, tenantId, itemId);
      const offer = await tx.inventorySupplierOffer.findFirst({
        where: { tenantId, inventoryItemId: item.id, offerId, isActive: true }, select: { id: true },
      });
      if (!offer) throw new NotFoundException('Предложение поставщика не найдено');
      const plan = await planProfessionalPurchaseOrder('stock-supplier-offer', {
        operation: 'update', input: this.offerInput(body), primaryOfferId: item.primaryOfferId, offerId,
      });
      await tx.inventorySupplierOffer.update({ where: { id: offer.id }, data: this.stockOfferFields(plan.offer) });
      const patch = this.stockOfferItemFields(plan.item, item.primaryOfferId);
      if (Object.keys(patch).length) await tx.inventoryItem.update({ where: { id: item.id }, data: patch });
    }, { timeout: 15000 });
    return this.snapshot(tenantId);
  }

  async archiveSupplierOffer(tenantId: string, itemId: string, offerId: string) {
    await this.prisma.$transaction(async (tx: Tx) => {
      const item = await this.lockSupplierOfferItem(tx, tenantId, itemId);
      const offer = await tx.inventorySupplierOffer.findFirst({
        where: { tenantId, inventoryItemId: item.id, offerId, isActive: true }, select: { id: true },
      });
      if (!offer) throw new NotFoundException('Предложение поставщика не найдено');
      const plan = await planProfessionalPurchaseOrder('stock-supplier-offer', {
        operation: 'archive', primaryOfferId: item.primaryOfferId, offerId,
      });
      await tx.inventorySupplierOffer.update({ where: { id: offer.id }, data: this.stockOfferFields(plan.offer) });
      const data = this.stockOfferItemFields(plan.item, null);
      if (Object.keys(data).length) await tx.inventoryItem.update({ where: { id: item.id }, data });
    }, { timeout: 15000 });
    return this.snapshot(tenantId);
  }

  async setPrimarySupplierOffer(tenantId: string, itemId: string, body: unknown) {
    const source = objectValue(body);
    if (!('offerId' in source)) throw new BadRequestException('Укажите предложение поставщика');
    const offerId = text(source.offerId);
    await this.prisma.$transaction(async (tx: Tx) => {
      const item = await this.lockSupplierOfferItem(tx, tenantId, itemId);
      const offer = offerId ? await tx.inventorySupplierOffer.findFirst({
        where: { tenantId, inventoryItemId: item.id, offerId, isActive: true },
        select: { supplier: true, catalogItemId: true, listPrice: true, actualPrice: true, discountPercent: true, agreementPriced: true },
      }) : null;
      if (offerId && !offer) throw new NotFoundException('Предложение поставщика не найдено');
      const catalog = offer?.catalogItemId ? await tx.inventoryCounterpartyCatalogItem.findFirst({
        where: { id: offer.catalogItemId, tenantId }, select: { name: true },
      }) : null;
      const plan = await planProfessionalPurchaseOrder('stock-supplier-offer', {
        operation: 'primary', offerId, offer, catalogName: catalog?.name,
      });
      await tx.inventoryItem.update({ where: { id: item.id }, data: this.stockOfferItemFields(plan.item, offerId || null) });
    }, { timeout: 15000 });
    return this.snapshot(tenantId);
  }

  // This is called INSIDE the Record owner's transaction. A stock sale is a
  // movement fact owned by Inventory; Service stores no duplicate product row.
  // Always compare the desired totals with previous SALE/RETURN movements.
  // Retried record writes become no-ops; quantity edits create only the delta.
  async syncRecordSalesInTx(
    tx: Tx, tenantId: string, recordId: string, products: AnyRecord[],
    context: { personKey?: string; workplaceKey?: string; standalone?: boolean; occurredAt?: string } = {},
  ) {
    let sourceType = 'record-sale';
    if (context.standalone) sourceType = 'standalone-sale';
    const requested = (Array.isArray(products) ? products : []).filter(row => text(row?.inventoryItemId))
      .map(row => ({ inventoryItemId: text(row.inventoryItemId), quantity: row.quantity, unit: row.unit }));
    const previousScope = { tenantId, movement: { tenantId, sourceType, sourceId: recordId } };
    const previousSelect = { item: { select: { itemId: true } }, direction: true, quantity: true, containerDelta: true };
    const initial = await tx.inventoryMovementLine.findMany({ where: previousScope, select: previousSelect });
    const ids = [...new Set<string>([...requested.map(row => row.inventoryItemId),
      ...initial.map((row: AnyRecord) => row.item.itemId)])].filter(Boolean).sort();
    if (!ids.length) return;
    await tx.$queryRaw`SELECT id FROM "InventoryItem" WHERE "tenantId"=${tenantId}
      AND "itemId" IN (${Prisma.join(ids)}) ORDER BY id FOR UPDATE`;
    const [catalog, previous] = await Promise.all([
      tx.inventoryItem.findMany({
        where: { tenantId, itemId: { in: ids } },
        select: { id: true, itemId: true, unit: true, saleUnit: true, receiptUnit: true, name: true, canSell: true,
          archivedAt: true, packageQuantity: true, grossWeight: true, tareWeight: true, nominalQuantity: true,
          nominalUnit: true, conversionRules: true },
      }),
      tx.inventoryMovementLine.findMany({ where: previousScope, select: previousSelect }),
    ]);
    if (catalog.length !== ids.length) throw new BadRequestException('Складская позиция продажи не найдена');
    const internalIds = catalog.map((row: AnyRecord) => row.id);
    const balanceRows = await tx.$queryRaw`SELECT "inventoryItemId" AS id,
      sum(CASE WHEN direction='OUT' THEN -quantity ELSE quantity END) AS balance
      FROM "InventoryMovementLine" WHERE "tenantId"=${tenantId}
      AND "inventoryItemId" IN (${Prisma.join(internalIds)}) GROUP BY "inventoryItemId"`;
    const balances = new Map<string, unknown>(balanceRows.map((row: AnyRecord) => [row.id, row.balance]));
    const items = catalog.map(({ id, ...row }: AnyRecord) => ({ ...row, balance: balances.get(id) ?? 0 }));
    const plan = await planProfessionalPurchaseOrder('record-sale-stock', {
      ids, items, requested, previous: previous.map(({ item, ...row }: AnyRecord) => ({ ...row, itemId: item.itemId })),
    });
    for (const lines of [plan.sale, plan.returns]) {
      const allowed = new Set(ids);
      if (!Array.isArray(lines) || lines.some((row: AnyRecord) => !row || !allowed.delete(row.itemId) ||
        !Number.isFinite(row.quantity) || row.quantity < 0 ||
        (row.containerDelta != null && !Number.isSafeInteger(row.containerDelta))))
        throw new BadRequestException('Некорректный план складской части продажи.');
    }
    const metadata = { sourceType, sourceId: recordId, ...(context.standalone ? {} : { recordId }),
      ...(context.occurredAt ? {occurredAt:context.occurredAt} : {}),
      personKey: text(context.personKey), workplaceKey: text(context.workplaceKey) };
    if (plan.returns.length) await this.createMovementInTx(tx, tenantId, {
      ...metadata, kind: 'RETURN', lines: plan.returns, note: context.standalone ? 'Возврат продажи' : 'Корректировка продажи по записи',
    }, { allowRecordSale: true });
    if (plan.sale.length) await this.createMovementInTx(tx, tenantId, {
      ...metadata, kind: 'SALE', lines: plan.sale, note: context.standalone ? 'Продажа' : 'Продажа по записи',
    }, { allowRecordSale: true });
  }

  /** Persist an already resolved, service-authenticated stock plan. The
   * orchestration caller owns the surrounding serializable transaction
   * (including Journal/financial facts). This method does not choose rates,
   * convert units, decide posting state or infer compensating movements. */
  async persistProfessionalRecordStockPlanInTx(tx: Prisma.TransactionClient, tenantId: string,
    recordId: string, requestedIds: string[], input: unknown, { allowSaleReturn = false } = {}) {
    const plan = objectValue(input), documents = plan.movements;
    if (plan.recordId !== recordId || !/^[a-f0-9]{64}$/.test(text(plan.stockVersion)) ||
      !Array.isArray(documents) || documents.length > 200 ||
      !Array.isArray(requestedIds) || requestedIds.length > 1200)
      throw new BadRequestException('Некорректный документ расхода.');
    await tx.$queryRaw`SELECT id FROM "BusinessRecord"
      WHERE "tenantId"=${tenantId} AND "recordId"=${recordId} FOR UPDATE`;
    const initial = await readProfessionalRecordStockFacts(tx, tenantId, recordId, requestedIds);
    if (!initial || initial.stockVersion !== plan.stockVersion)
      throw new ConflictException('Склад или запись изменились. Обновите Журнал.');
    // Lock every input, including a product the user just removed. Use the
    // same ordered locks as the existing inventory writers.
    for (const item of initial.items)
      await tx.$queryRaw`SELECT id FROM "InventoryItem"
        WHERE "tenantId"=${tenantId} AND "itemId"=${item.itemId} FOR UPDATE`;
    const current = await readProfessionalRecordStockFacts(tx, tenantId, recordId, requestedIds);
    if (!current || current.stockVersion !== plan.stockVersion)
      throw new ConflictException('Склад или запись изменились. Обновите Журнал.');
    const ids = new Set(current.items.map(item => item.itemId));
    const procedures = new Set([
      ...current.record.procedures.map(proc => text(proc.id)),
      ...current.movements.map(movement => movement.procedureKey),
    ]);
    const prepared = documents.map(inputDoc => {
      const doc = objectValue(inputDoc), kind = text(doc.kind), procedureKey = text(doc.procedureKey);
      const time = typeof doc.occurredAt === 'string' ? Date.parse(doc.occurredAt) : NaN;
      const direction = kind === 'CORRECTION' ? 'IN' : 'OUT';
      if (!procedures.has(procedureKey) || !['CORRECTION','CONSUMPTION'].includes(kind) ||
        !Number.isFinite(time) || !Array.isArray(doc.lines) || !doc.lines.length || doc.lines.length > ids.size)
        throw new BadRequestException('Некорректный документ расхода.');
      const seen = new Set<string>();
      const lines = doc.lines.map((value: unknown) => {
        const line = objectValue(value), itemId = text(line.itemId), quantity = line.quantity, rate = line.unitCost;
        if (!ids.has(itemId) || seen.has(itemId) || line.direction !== direction ||
          typeof quantity !== 'number' || !Number.isFinite(quantity) || quantity <= 0 ||
          quantity >= 100000000000 || Math.abs(quantity * 1000 - Math.round(quantity * 1000)) > 1e-4 ||
          (rate !== null && (typeof rate !== 'number' || !Number.isFinite(rate) || rate < 0 || rate >= 10000000000)))
          throw new BadRequestException('Некорректная строка расхода.');
        seen.add(itemId);
        return { itemId, direction, quantity, unitCost: rate };
      });
      return { kind, procedureKey, occurredAt: new Date(time).toISOString(), lines };
    });
    let recipe: { templates: unknown[]; posted: boolean; note: string } | null = null;
    if (plan.recipe !== null) {
      const value = objectValue(plan.recipe);
      if (!Array.isArray(value.templates) || value.templates.length > 100 ||
        typeof value.posted !== 'boolean' || typeof value.note !== 'string')
        throw new BadRequestException('Некорректный шаблон расхода.');
      recipe = { templates: value.templates, posted: value.posted, note: value.note };
    }
    if (plan.saleReturn != null) {
      if (!allowSaleReturn || recipe !== null) throw new BadRequestException('Некорректный возврат продажи.');
      const returned=objectValue(plan.saleReturn), time=typeof returned.occurredAt==='string'?Date.parse(returned.occurredAt):NaN;
      const saleIds=new Set(current.salesMovements.flatMap(movement=>movement.lines.map(line=>line.item.itemId)));
      if(!Number.isFinite(time)||!Array.isArray(returned.lines)||!returned.lines.length||returned.lines.length>saleIds.size)
        throw new BadRequestException('Некорректный возврат продажи.');
      const seen=new Set<string>();
      const lines=returned.lines.map((value:unknown)=>{
        const line=objectValue(value), itemId=text(line.itemId), quantity=line.quantity, containers=line.containerDelta, rate=line.unitCost;
        if(!saleIds.has(itemId)||seen.has(itemId)||typeof quantity!=='number'||!Number.isFinite(quantity)||quantity<0||
          quantity>=100000000000||Math.abs(quantity*1000-Math.round(quantity*1000))>1e-4||
          !Number.isSafeInteger(containers)||containers<0||containers>2147483647||(!quantity&&!containers)||
          (rate!==null&&(typeof rate!=='number'||!Number.isFinite(rate)||rate<0||rate>=10000000000)))
          throw new BadRequestException('Некорректная строка возврата.');
        seen.add(itemId);
        return {itemId,quantity,containerDelta:containers,unitCost:rate};
      });
      await this.createMovementInTx(tx,tenantId,{
        kind:'RETURN', sourceType:'record-sale',sourceId:recordId,recordId,lines,occurredAt:new Date(time).toISOString(),
        note:'Корректировка продажи по записи',
      },{allowRecordSale:true,explicitMovementPrices:true});
    }
    for (const doc of prepared) {
      await this.createMovementInTx(tx, tenantId, {
        ...doc, sourceType: 'record-consumption', sourceId: recordId, recordId,
        personKey: current.record.personKey, workplaceKey: current.record.workplaceId,
        note: doc.kind === 'CORRECTION' ? 'Корректировка расхода по записи' : 'Расход по записи',
      }, { allowRecordConsumption: true, explicitMovementPrices: true });
    }
    if (recipe) {
      const where = { tenantId_recordId: { tenantId, recordId } };
      const row = await tx.record.findUniqueOrThrow({ where });
      await tx.record.update({
        where,
        data: { data: { ...objectValue(row.data), consumableTemplates: recipe.templates,
          consumablesPosted: recipe.posted, consumablesNote: recipe.note } as Prisma.InputJsonValue },
      });
    }
    return { recordId, recipe };
  }

  private async assertStorageLocations(tx: Tx, tenantId: string, locations: string[]) {
    const selected = [...new Set(locations.filter((id) => id && id !== PRIMARY_STORAGE))];
    if (!selected.length) return;
    const rows = await tx.$queryRaw`SELECT "locationId" FROM "InventoryStorageLocation"
      WHERE "tenantId"=${tenantId} AND "locationId" IN (${Prisma.join(selected)}) AND "archivedAt" IS NULL
      ORDER BY "locationId" FOR SHARE`;
    if (rows.length !== selected.length) throw new BadRequestException('Место хранения не найдено или закрыто.');
  }

  private async storageBalanceInTx(tx: Tx, tenantId: string, inventoryItemId: string, locationId: string) {
    const rows = await tx.inventoryMovementLine.findMany({
      where: { tenantId, inventoryItemId, storageLocationId: locationId },
      select: { direction: true, quantity: true },
    });
    return rows.reduce((sum: number, row: AnyRecord) =>
      sum + (row.direction === 'OUT' ? -1 : 1) * decimalNumber(row.quantity), 0);
  }

  async updateStockTargets(tenantId: string, itemId: string, body: unknown) {
    await this.prisma.$transaction(async (tx: Tx) => {
      await tx.$queryRaw`SELECT id FROM "InventoryItem"
        WHERE "tenantId" = ${tenantId} AND "itemId" = ${itemId} FOR UPDATE`;
      const item = await tx.inventoryItem.findFirst({
        where: { tenantId, itemId, archivedAt: null },
        select: { id: true, minStock: true },
      });
      if (!item) throw new NotFoundException('Товар не найден.');
      const source = objectValue(body);
      const input = {
        mode: source.mode, targetStock: source.targetStock,
        locations: Array.isArray(source.locations) && source.locations.length <= 100
          ? source.locations.map(value => {
            const row = objectValue(value);
            return { locationId: row.locationId, targetStock: row.targetStock };
          }) : null,
      };
      const plan = await planProfessionalPurchaseOrder('stock-targets', { input, minStock: item.minStock });
      const { mode, targetStock, locations } = plan;
      const allowedIds = new Set((input.locations ?? []).map(row => text(row.locationId)));
      if ((mode !== 'locations' && mode !== 'overall') || (targetStock !== null && !Number.isFinite(targetStock))
          || !Array.isArray(locations) || locations.length > 100
          || locations.some((row: AnyRecord) => !row || !allowedIds.delete(row.locationId) || !Number.isFinite(row.targetStock)))
        throw new BadRequestException('Некорректный план желаемого остатка.');
      await this.assertStorageLocations(tx, tenantId, locations.map((row: AnyRecord) => row.locationId));
      await tx.inventoryLocationTarget.deleteMany({ where: { tenantId, inventoryItemId: item.id } });
      if (locations.length) {
        await tx.inventoryLocationTarget.createMany({
          data: locations.map((row: AnyRecord) => ({
            tenantId, inventoryItemId: item.id, locationId: row.locationId, targetStock: row.targetStock,
          })),
        });
      }
      await tx.inventoryItem.update({
        where: { id: item.id }, data: { targetStockMode: mode, targetStock },
      });
    }, { timeout: 20000 });
    return this.snapshot(tenantId);
  }

  async createStorageLocation(tenantId: string, body: unknown) {
    const source = objectValue(body);
    await this.prisma.$transaction(async (tx: Tx) => {
      await tx.$queryRaw`SELECT 1 AS locked FROM (SELECT pg_advisory_xact_lock(hashtext(${tenantId}), hashtext('inventory-storage'))) AS guard`;
      const locations = await tx.inventoryStorageLocation.findMany({
        where: { tenantId, archivedAt: null }, select: { name: true },
      });
      const plan = await planProfessionalPurchaseOrder('storage-location', {
        operation: 'rename', name: source.name, otherNames: locations.map((row: AnyRecord) => row.name),
      });
      if (typeof plan.name !== 'string' || !plan.name || plan.name.length > 120)
        throw new BadRequestException('Некорректный план места хранения.');
      await tx.inventoryStorageLocation.create({
        data: { tenantId, locationId: randomUUID(), name: plan.name },
      });
    }, { timeout: 15000 });
    return this.snapshot(tenantId);
  }

  async updateStorageLocation(tenantId: string, locationId: string, body: unknown) {
    if (!locationId || locationId === PRIMARY_STORAGE) throw new BadRequestException('Основное место нельзя изменять.');
    const source = objectValue(body);
    await this.prisma.$transaction(async (tx: Tx) => {
      await tx.$queryRaw`SELECT 1 AS locked FROM (SELECT pg_advisory_xact_lock(hashtext(${tenantId}), hashtext('inventory-storage'))) AS guard`;
      const locked = await tx.$queryRaw`SELECT id FROM "InventoryStorageLocation"
        WHERE "tenantId"=${tenantId} AND "locationId"=${locationId} AND "archivedAt" IS NULL FOR UPDATE`;
      const location = locked[0];
      if (!location) throw new NotFoundException('Место хранения не найдено.');
      if (source.archived === true) {
        const [balances, unfinished] = await Promise.all([
          tx.$queryRaw`SELECT sum(CASE WHEN direction='OUT' THEN -quantity ELSE quantity END) AS balance
            FROM "InventoryMovementLine" WHERE "tenantId"=${tenantId} AND "storageLocationId"=${locationId}
            GROUP BY "inventoryItemId"`,
          tx.inventoryResourceProgress.findFirst({ where: { tenantId, storageLocationId: locationId, progress: { gt: 0 } }, select: { progress: true } }),
        ]);
        const plan = await planProfessionalPurchaseOrder('storage-location', {
          operation: 'archive', balances: balances.map((row: AnyRecord) => row.balance), unfinished: Boolean(unfinished),
        });
        if (plan.archive !== true) throw new BadRequestException('Некорректный план закрытия места хранения.');
        await tx.inventoryStorageLocation.update({ where: { id: location.id }, data: { archivedAt: new Date() } });
      } else if ('name' in source) {
        const otherLocations = await tx.inventoryStorageLocation.findMany({
          where: { tenantId, archivedAt: null, id: { not: location.id } }, select: { name: true },
        });
        const plan = await planProfessionalPurchaseOrder('storage-location', {
          operation: 'rename', name: source.name, otherNames: otherLocations.map((row: AnyRecord) => row.name),
        });
        if (typeof plan.name !== 'string' || !plan.name || plan.name.length > 120)
          throw new BadRequestException('Некорректный план места хранения.');
        await tx.inventoryStorageLocation.update({ where: { id: location.id }, data: { name: plan.name } });
      }
    }, { timeout: 15000 });
    return this.snapshot(tenantId);
  }

  // One atomic move; paired storage lines cancel globally and do not touch FIFO lots.
  async transferStock(tenantId: string, body: unknown) {
    const source=objectValue(body),from=text(source.fromLocationId)||PRIMARY_STORAGE,to=text(source.toLocationId)||PRIMARY_STORAGE;
    const movementId=text(source.transferId)||randomUUID(),clock=new Date().toISOString();
    const requested=Array.isArray(source.lines)?source.lines.map(objectValue):[];
    const normalizedDate=source.occurredAt?new Date(String(source.occurredAt)):null;
    const signature=createHash('sha256').update(JSON.stringify([
      from,to,normalizedDate&&Number.isFinite(normalizedDate.getTime())?normalizedDate.toISOString():text(source.occurredAt)||null,text(source.note),
      requested.map(row=>{
        const measurement=row.measurement==null?null:objectValue(row.measurement);
        const full=row.fullBalance===true;
        return [text(row.itemId),full,full?null:numberValue(measurement?row.expectedStockQuantity:row.quantity,NaN),
          text(row.unit),measurement?[numberValue(measurement.count,NaN),measurement.grossWeight==null?null:numberValue(measurement.grossWeight,NaN)]:null];
      }).sort((a,b)=>String(a[0]).localeCompare(String(b[0]))),
    ])).digest('hex');
    await this.prisma.$transaction(async(tx:Tx)=>{
      await tx.$queryRaw`SELECT 1 AS locked FROM (SELECT pg_advisory_xact_lock(hashtext(${tenantId}), hashtext('inventory-storage'))) AS guard`;
      const existing=await tx.inventoryMovement.findFirst({where:{tenantId,movementId},include:{lines:{include:{item:true}}}});
      if(existing){
        const mismatch=()=>new ConflictException('Перемещение уже сохранено с другими данными. Обновите склад.');
        if(existing.kind!=='TRANSFER'||existing.sourceType!=='inventory-storage-transfer')throw mismatch();
        if(existing.transferCommandSignature){
          if(existing.transferCommandSignature!==signature)throw mismatch();
          return;
        }
        // Older transfers have no command signature. Confirm only a provable
        // ordinary persisted movement, never guess a prior full-balance claim.
        const outgoing=existing.lines.filter((row:AnyRecord)=>row.direction==='OUT');
        const incoming=existing.lines.filter((row:AnyRecord)=>row.direction==='IN');
        if(!outgoing.length||outgoing.length!==incoming.length||requested.some(row=>row.fullBalance===true)
          ||outgoing.some((row:AnyRecord)=>row.storageLocationId!==from)||incoming.some((row:AnyRecord)=>row.storageLocationId!==to)
          ||text(existing.note)!==text(source.note))throw mismatch();
        const matchFacts=outgoing.every((row:AnyRecord)=>incoming.some((other:AnyRecord)=>
          other.inventoryItemId===row.inventoryItemId&&Number(other.quantity)===Number(row.quantity)
          &&(row.containerDelta==null?other.containerDelta==null:Number(other.containerDelta)===-Number(row.containerDelta))));
        if(!matchFacts)throw mismatch();
        let plan;
        try{
          plan=await planProfessionalPurchaseOrder('transfer',{
            source:{fromLocationId:from,toLocationId:to,lines:requested,occurredAt:source.occurredAt,note:source.note},
            clock:existing.occurredAt.toISOString(),items:outgoing.map((row:AnyRecord)=>row.item),
            balances:outgoing.map((row:AnyRecord)=>({itemId:row.item.itemId,direction:'IN',quantity:row.quantity,
              containerDelta:row.containerDelta==null?0:-Number(row.containerDelta)})),
          });
        }catch{throw mismatch();}
        if(plan.from!==from||plan.to!==to||new Date(String(plan.occurredAt)).getTime()!==existing.occurredAt.getTime()
          ||text(plan.note)!==text(existing.note)||!Array.isArray(plan.lines)||plan.lines.length!==outgoing.length
          ||!plan.lines.every((row:AnyRecord)=>outgoing.some((old:AnyRecord)=>row.itemId===old.item.itemId
            &&Number(row.quantity)===Number(old.quantity)&&(row.containers===null?old.containerDelta==null:row.containers===-Number(old.containerDelta)))))throw mismatch();
        return;
      }
      if(requested.length>500)throw new BadRequestException('За один раз можно выбрать не более 500 позиций.');
      const ids=[...new Set<string>(requested.map((row:AnyRecord)=>text(row.itemId)).filter(Boolean))].sort();
      const items=ids.length?await tx.inventoryItem.findMany({where:{tenantId,itemId:{in:ids},archivedAt:null},
        select:{id:true,itemId:true,name:true,unit:true,receiptUnit:true,consumeUnit:true,packageQuantity:true,
          tareWeight:true,grossWeight:true,nominalQuantity:true,nominalUnit:true,conversionRules:true}}):[];
      for(const row of [...items].sort((a:AnyRecord,b:AnyRecord)=>String(a.id).localeCompare(String(b.id))))
        await tx.$queryRaw`SELECT id FROM "InventoryItem" WHERE id=${row.id} AND "tenantId"=${tenantId} FOR UPDATE`;
      const byId=new Map<string,string>(items.map((item:AnyRecord)=>[item.itemId,item.id]));
      const reverse=new Map<string,string>(items.map((item:AnyRecord)=>[item.id,item.itemId]));
      const balances=items.length?await tx.inventoryMovementLine.groupBy({
        by:['inventoryItemId','direction'],where:{tenantId,inventoryItemId:{in:[...byId.values()]},storageLocationId:from},
        _sum:{quantity:true,containerDelta:true},
      }):[];
      const plan=await planProfessionalPurchaseOrder('transfer',{
        source:{fromLocationId:from,toLocationId:to,lines:requested,occurredAt:source.occurredAt,note:source.note},clock,
        items:items.map(({id,...item}:AnyRecord)=>item),balances:balances.map((row:AnyRecord)=>({itemId:reverse.get(row.inventoryItemId),
          direction:row.direction,quantity:row._sum.quantity,containerDelta:row._sum.containerDelta})),
      });
      const occurredAt=new Date(String(plan.occurredAt));
      if(plan.from!==from||plan.to!==to||from===to||!Number.isFinite(occurredAt.getTime())||
        !Array.isArray(plan.lines)||!plan.lines.length||plan.lines.length!==ids.length)
        throw new BadRequestException('Некорректный план перемещения.');
      const seen=new Set<string>();
      for(const row of plan.lines){
        if(!row||!byId.has(row.itemId)||seen.has(row.itemId)||!Number.isFinite(row.quantity)||row.quantity<=0||
          (row.containers!==null&&(!Number.isSafeInteger(row.containers)||row.containers<=0)))
          throw new BadRequestException('Некорректная строка перемещения.');
        seen.add(row.itemId);
      }
      await this.assertStorageLocations(tx,tenantId,[from,to]);
      const movement=await tx.inventoryMovement.create({data:{
        tenantId,movementId,kind:'TRANSFER',status:'completed',sourceType:'inventory-storage-transfer',sourceId:movementId,
        note:text(plan.note),occurredAt,transferCommandSignature:signature,
      }});
      let position=0;
      for(const row of plan.lines)for(const [direction,locationId] of [['OUT',from],['IN',to]] as const){
        await tx.inventoryMovementLine.create({data:{
          tenantId,inventoryMovementId:movement.id,inventoryItemId:byId.get(row.itemId),
          lineId:randomUUID(),position:position++,direction,storageLocationId:locationId,
          quantity:row.quantity,costKnown:false,unitCost:0,amount:0,
          containerDelta:row.containers===null?null:(direction==='OUT'?-1:1)*row.containers,note:'',
        }});
      }
    },{maxWait:10000,timeout:120000});
    return this.snapshot(tenantId);
  }

  // Use can be counted in procedures, cycles, hours or distance. A disposable
  // unit is removed only on resource exhaustion; equipment can request review.
  async recordResourceUse(tenantId: string, body: unknown) {
    const source = objectValue(body);
    const itemId = text(source.itemId);
    const locationId = text(source.storageLocationId) || PRIMARY_STORAGE;
    const eventId = text(source.eventId) || randomUUID();
    if (!itemId) throw new BadRequestException('Укажите позицию и количество использования.');
    await this.prisma.$transaction(async (tx: Tx) => {
      // Two retries of the same event must read the same committed facts.
      // No changed item, place, time or amount can be acknowledged as a prior use.
      await tx.$queryRaw`SELECT 1 AS locked FROM (SELECT pg_advisory_xact_lock(hashtext(${tenantId}),hashtext(${'inventory-resource-event:'+eventId}))) AS guard`;
      const old = await tx.inventoryResourceEvent.findFirst({ where: { tenantId, eventId },include:{item:{select:{itemId:true}}} });
      if (old) {
        const amount=numberValue(source.quantity,NaN),occurred=optionalDate(source.occurredAt,'Дата использования');
        if(old.item.itemId!==itemId||old.storageLocationId!==locationId||!Number.isFinite(amount)||amount<=0||
          Math.abs(Math.round(amount*1000)/1000-Number(old.quantity))>EPSILON||text(old.note)!==optionalText(source.note)||
          occurred&&occurred.getTime()!==old.occurredAt.getTime())
          throw new ConflictException('Использование уже сохранено с другими данными. Обновите склад.');
        return;
      }
      await this.assertStorageLocations(tx, tenantId, [locationId]);
      await tx.$queryRaw`SELECT id FROM "InventoryItem" WHERE "tenantId" = ${tenantId} AND "itemId" = ${itemId} FOR UPDATE`;
      const item = await tx.inventoryItem.findFirst({
        where: { tenantId, itemId, archivedAt: null },
        select: { id: true, resourceLimit: true, resourceUnit: true, resourceExhaustionAction: true, resourceStockQuantity: true },
      });
      if (!item) throw new NotFoundException('Позиция склада не найдена.');
      const progress = await tx.inventoryResourceProgress.findUnique({
        where: { tenantId_inventoryItemId_storageLocationId: { tenantId, inventoryItemId: item.id, storageLocationId: locationId } },
      });
      const available = await this.storageBalanceInTx(tx, tenantId, item.id, locationId);
      const plan = await planProfessionalPurchaseOrder('resource-use', {
        quantity: source.quantity, limit: item.resourceLimit, unit: item.resourceUnit,
        action: item.resourceExhaustionAction, stockQuantity: item.resourceStockQuantity,
        progress: progress?.progress ?? 0, available,
      });
      const { amount, remaining, writeOffQuantity, lineNote } = plan;
      if (!Number.isFinite(amount) || amount <= 0 || !Number.isFinite(remaining) || remaining < 0 ||
          (writeOffQuantity !== null && (!Number.isFinite(writeOffQuantity) || writeOffQuantity < 0)) ||
          typeof lineNote !== 'string')
        throw new BadRequestException('Некорректный план учёта ресурса.');
      let writeOffMovementId: string | null = null;
      if (writeOffQuantity !== null) {
        const movement = await this.createMovementInTx(tx, tenantId, {
          kind: 'WRITE_OFF', sourceType: 'inventory-resource-usage', sourceId: eventId,
          occurredAt: source.occurredAt,
          note: 'Списание по исчерпанию ресурса',
          lines: [{ itemId, quantity: writeOffQuantity,
            storageLocationId: locationId, note: lineNote }],
        });
        writeOffMovementId = movement.movementId;
      }
      await tx.inventoryResourceProgress.upsert({
        where: { tenantId_inventoryItemId_storageLocationId: { tenantId, inventoryItemId: item.id, storageLocationId: locationId } },
        create: { tenantId, inventoryItemId: item.id, storageLocationId: locationId, progress: remaining },
        update: { progress: remaining },
      });
      await tx.inventoryResourceEvent.create({ data: {
        tenantId, eventId, inventoryItemId: item.id, storageLocationId: locationId,
        quantity: amount, resourceUnit: item.resourceUnit, writeOffMovementId,
        note: optionalText(source.note), occurredAt: optionalDate(source.occurredAt, 'Дата использования') || new Date(),
      } });
    }, { timeout: 20000 });
    return this.snapshot(tenantId);
  }
  async createMovement(tenantId: string, body: unknown) {
    const movement=await this.prisma.$transaction(async (tx: Tx) => this.createMovementInTx(tx, tenantId, objectValue(body)), { timeout: 30000 });
    return this.snapshot(tenantId,[movement.movementId]);
  }

  async createMovements(tenantId: string, bodies: unknown[]) {
    const sources = (Array.isArray(bodies) ? bodies : []).map(objectValue);
    if (!sources.length) return this.snapshot(tenantId);
    const ids=await this.prisma.$transaction(async (tx: Tx) => {
      const created:string[]=[];
      for (const source of sources)created.push((await this.createMovementInTx(tx, tenantId, source)).movementId);
      return created;
    }, { timeout: 30000 });
    return this.snapshot(tenantId,ids);
  }

  private async correctionDocument(tx: Tx, tenantId: string, movementId: string): Promise<AnyRecord | null> {
    return tx.inventoryMovement.findFirst({
      where: { tenantId, movementId },
      include: { lines: { include: { item: { select: { itemId: true } } }, orderBy: [{position:'asc'},{id:'asc'}] } },
    });
  }

  private assertCorrectionRoot(original: AnyRecord) {
    if (original.sourceType === 'inventory-purchase-order-cancelled') throw new BadRequestException('Этот приход уже отменён.');
    if (original.kind === 'CORRECTION' || original.sourceType === 'inventory-correction')
      throw new BadRequestException('Исправляйте исходное движение.');
    if (original.sourceType === 'inventory-count' || original.lines.some((row: AnyRecord) => row.expectedQuantity != null && row.actualQuantity != null))
      throw new BadRequestException('Физическую инвентаризацию корректируйте новой инвентаризацией.');
  }

  private async correctionLineage(tx: Tx, tenantId: string, original: AnyRecord) {
    this.assertCorrectionRoot(original);
    const lineage = new Set([original.movementId]);
    const documents: AnyRecord[] = [original];
    let frontier = [original.movementId];
    while (frontier.length) {
      const corrections: AnyRecord[] = await tx.inventoryMovement.findMany({
        where: { tenantId, kind: 'CORRECTION', sourceType: 'inventory-correction',
          status: 'completed', originalMovementId: { in: frontier } },
        orderBy: [{createdAt:'asc'},{movementId:'asc'}],
        include: { lines: { include: { item: { select: { itemId: true } } }, orderBy: [{position:'asc'},{id:'asc'}] } },
      });
      frontier = [];
      for (const correction of corrections) {
        if (correction.sourceId !== correction.originalMovementId || lineage.has(correction.movementId))
          throw new BadRequestException('Не удалось однозначно определить историю корректировок.');
        lineage.add(correction.movementId);
        frontier.push(correction.movementId);
        documents.push(correction);
      }
    }
    const lines: AnyRecord[] = documents.flatMap(document=>document.lines);
    const facts = lines.map(row=>({
      itemId: row.item.itemId, direction: row.direction, quantity: decimalNumber(row.quantity), unitCost: decimalNumber(row.unitCost),
      storageLocationId: row.storageLocationId, containerDelta: row.containerDelta, actualContainerCount: row.actualContainerCount,
      expectedQuantity: row.expectedQuantity == null ? null : decimalNumber(row.expectedQuantity),
      actualQuantity: row.actualQuantity == null ? null : decimalNumber(row.actualQuantity),
    }));
    // A revision is storage identity, not pricing/quantity mathematics. Include
    // all persisted facts with stable document/line ordering for exact stale checks.
    const revision = createHash('sha256').update(JSON.stringify(documents.slice().sort((a,b)=>a.movementId.localeCompare(b.movementId))
      .map(document=>[document.movementId,document.kind,document.sourceType,document.sourceId,document.status,document.occurredAt,document.updatedAt,
        document.lines.slice().sort((a:AnyRecord,b:AnyRecord)=>a.id.localeCompare(b.id)).map((row:AnyRecord)=>[
          row.id,row.item.itemId,row.direction,String(row.quantity),String(row.unitCost),row.storageLocationId,row.containerDelta,
          row.expectedQuantity == null ? null : String(row.expectedQuantity),row.actualQuantity == null ? null : String(row.actualQuantity),
          row.actualContainerCount,row.expectedContainerCount,row.costKnown,
        ])
      ]))).digest('hex');
    return {lines, facts, revision};
  }

  // Existing GET inventory query mode: resolve the exact root even when it is
  // outside the latest-600 movement table. Never substitute partial snapshot data.
  async correctionFacts(tenantId: string, clickedId: string) {
    const id=text(clickedId);
    if (!id) throw new BadRequestException('Движение не выбрано.');
    return this.prisma.$transaction(async (tx: Tx) => {
      let root=await this.correctionDocument(tx,tenantId,id);
      const traversed=new Set<string>();
      while (root && (root.kind === 'CORRECTION' || root.sourceType === 'inventory-correction')) {
        if (root.kind !== 'CORRECTION' || root.sourceType !== 'inventory-correction'
          || root.status !== 'completed' || !root.originalMovementId || root.sourceId !== root.originalMovementId
          || traversed.has(root.movementId))
          throw new BadRequestException('Не удалось однозначно определить исходное движение.');
        traversed.add(root.movementId);
        root=await this.correctionDocument(tx,tenantId,root.originalMovementId);
      }
      if (!root) throw new NotFoundException('Движение не найдено');
      const movementId=text(root.movementId);
      await tx.$queryRaw`SELECT id FROM "InventoryMovement"
        WHERE "tenantId"=${tenantId} AND "movementId"=${movementId} FOR UPDATE`;
      const original=await this.correctionDocument(tx,tenantId,movementId);
      if (!original) throw new NotFoundException('Движение не найдено');
      const {facts,revision}=await this.correctionLineage(tx,tenantId,original);
      return { movementId,kind:original.kind,sourceType:original.sourceType,status:original.status,
        occurredAt:original.occurredAt,note:original.note,facts,revision };
    }, {timeout:30000});
  }

  async correctMovement(tenantId: string, movementId: string, body: unknown) {
    const source = objectValue(body);
    const correction = await this.prisma.$transaction(async (tx: Tx) => {
      await tx.$queryRaw`SELECT id FROM "InventoryMovement"
        WHERE "tenantId"=${tenantId} AND "movementId"=${movementId} FOR UPDATE`;
      const original = await this.correctionDocument(tx,tenantId,movementId);
      if (!original) throw new NotFoundException('Движение не найдено');
      const {lines:effectiveLines,facts,revision}=await this.correctionLineage(tx,tenantId,original);
      if (Object.hasOwn(source,'expectedCorrectionRevision') && source.expectedCorrectionRevision !== revision)
        throw new ConflictException('Движение изменилось. Обновите данные и повторите корректировку.');
      const requestedIds = [...new Set<string>((Array.isArray(source.lines) ? source.lines : [])
        .map((row: AnyRecord) => text(row?.itemId)).filter(Boolean))];
      const touched = [...new Set<string>([...requestedIds, ...effectiveLines.map((row: AnyRecord) => row.item.itemId)])];
      if (touched.length) await tx.$queryRaw`SELECT id FROM "InventoryItem" WHERE "tenantId"=${tenantId}
        AND "itemId" IN (${Prisma.join(touched)}) ORDER BY id FOR UPDATE`;
      const desiredItems = await tx.inventoryItem.findMany({
        where: { tenantId, itemId: { in: requestedIds }, archivedAt: null },
        select: { itemId: true, unit: true, receiptUnit: true, grossWeight: true, tareWeight: true,
          packageQuantity: true, nominalQuantity: true, nominalUnit: true, conversionRules: true },
      });
      const planned = await planProfessionalPurchaseOrder('movement-correction', {
        kind: original.kind, sourceType: original.sourceType, facts, rows: source.lines, items: desiredItems,
      });
      const allowed = new Set(touched);
      if (!Array.isArray(planned.lines) || planned.lines.some((row: AnyRecord) =>
        !row || !allowed.delete(row.itemId) || !Number.isFinite(row.quantity) ||
        (row.containerDelta != null && !Number.isSafeInteger(row.containerDelta)) ||
        (row.unitCost !== null && (!Number.isFinite(row.unitCost) || row.unitCost < 0))))
        throw new BadRequestException('Некорректный план корректировки.');
      if (!planned.lines.length) return {rootMovementId:movementId,movementId:null,applied:false,revision};
      const created = await this.createMovementInTx(tx, tenantId, {
        kind: 'CORRECTION',
        sourceType: 'inventory-correction',
        sourceId: movementId,
        originalMovementId: movementId,
        personKey: original.personKey,
        personUei: original.personUei,
        recordId: original.recordId,
        procedureKey: original.procedureKey,
        workplaceKey: original.workplaceKey,
        occurredAt: source.occurredAt || original.occurredAt,
        note: optionalText(source.note) || 'Корректировка движения',
        lines: planned.lines,
      });
      const next = await this.correctionLineage(tx,tenantId,original);
      return {rootMovementId:movementId,movementId:created.movementId,applied:true,revision:next.revision};
    }, { timeout: 30000 });

    return {...await this.snapshot(tenantId), correction};
  }

  async resolveTransferredItem(tenantId: string, input: AnyRecord, tx: Tx) {
    const rows = await tx.inventoryItem.findMany({ where: { tenantId, archivedAt: null,
      ...(text(input.itemId) ? { itemId: text(input.itemId) } : { name: text(input.material || input.name) }) } });
    const plan = await planProfessionalPurchaseOrder('warehouse-import', {
      operation:'match', item:{manufacturer:input.manufacturer,unit:input.unit},
      rows:rows.map((row:AnyRecord)=>({id:row.id,manufacturer:row.manufacturer,unit:row.unit})),
    });
    const selected = rows.find((row: AnyRecord) => row.id===plan.id);
    if(!selected) throw new BadRequestException('Некорректный выбор импортируемой позиции.');
    return selected;
  }

  async importOffer(tenantId:string,input:AnyRecord,targetId:string,tx:Tx) {
    const item=await this.resolveTransferredItem(tenantId,input,tx);
    const existing=await tx.inventorySupplierOffer.findMany({
      where:{tenantId,inventoryItemId:item.id,supplier:text(input.supplier)}, select:{offerId:true},
    });
    const draftId=randomUUID();
    const plan=await planProfessionalPurchaseOrder('warehouse-import',{
      operation:'offer', input:Object.fromEntries(['supplier','listPrice','actualPrice','supplierDiscount','supplierSku','note']
        .filter(key=>key in input).map(key=>[key,input[key]])), candidates:existing,targetId,draftId,
    });
    if(![draftId,targetId,...existing.map((row:AnyRecord)=>row.offerId)].includes(plan.id)||
        !plan.patch||Object.keys(plan.patch).some(key=>!['supplier','listPrice','actualPrice','discountPercent','supplierSku','note'].includes(key)))
      throw new BadRequestException('Некорректный план импорта предложения.');
    const data={...plan.patch,inventoryItemId:item.id};
    await tx.inventorySupplierOffer.upsert({where:{tenantId_offerId:{tenantId,offerId:plan.id}},
      create:{tenantId,offerId:plan.id,...data},update:data});
    return plan.id;
  }

  async importItem(tenantId: string, input: AnyRecord, targetId: string, tx: Tx) {
    const matches = !targetId && !input.itemId ? await tx.inventoryItem.findMany({
      where:{tenantId,archivedAt:null,name:text(input.name),unit:text(input.unit),
        ...(input.manufacturer?{manufacturer:text(input.manufacturer)}:{})}, select:{itemId:true},
    }) : [];
    const draftId=randomUUID();
    const plan=await planProfessionalPurchaseOrder('warehouse-import',{
      operation:'item',item:{name:input.name,unit:input.unit,itemId:input.itemId},targetId,candidates:matches,draftId,
    });
    const itemId=plan.id;
    if(typeof itemId!=='string'||!itemId||![draftId,targetId,text(input.itemId),...matches.map((row:AnyRecord)=>row.itemId)].includes(itemId))
      throw new BadRequestException('Некорректный план импорта карточки.');
    const existing = await tx.inventoryItem.findFirst({ where: { tenantId, itemId } });
    if (targetId && !existing) throw new NotFoundException('Перенесённая позиция склада не найдена');
    if (existing) await this.updateItem(tenantId, itemId, input, tx);
    else await this.createItem(tenantId, { ...input, itemId, quantity: 0 }, tx);
    return itemId;
  }

  async importMovement(tenantId: string, input: AnyRecord, targetId: string, tx: Tx, initialStock = false) {
    const movementId = targetId || randomUUID();
    const item = await this.resolveTransferredItem(tenantId, input, tx);
    await tx.$queryRaw`SELECT id FROM "InventoryItem" WHERE "tenantId"=${tenantId} AND id=${item.id} FOR UPDATE`;
    // A queued catalog revision may reprice this existing line; give the
    // planner the actual saved post-revision amount and rate.
    await flushProfessionalWarehouseCosts(tx as Prisma.TransactionClient,tenantId,[item.id],1);
    const existing = await tx.inventoryMovement.findFirst({ where: { tenantId,movementId }, include: { lines:true } });
    if (!existing && targetId && !initialStock) throw new NotFoundException('Перенесённое складское движение не найдено');
    // Keep source credentials and all person/record fields out of the planner.
    const current = existing && {
      kind:existing.kind, occurredAt:existing.occurredAt, lines:existing.lines.map((line:AnyRecord)=>({
        id:line.id,inventoryItemId:line.inventoryItemId,direction:line.direction,quantity:line.quantity,
        unitCost:line.unitCost,amount:line.amount,costKnown:line.costKnown,
      })),
    };
    const priorLine = current?.lines.length===1 ? current.lines[0] : null;
    const inbound = priorLine?.direction==='IN' ? await tx.inventoryMovementAllocation.findMany({
      where:{tenantId,inventoryMovementLineId:priorLine.id,lot:{tenantId,inventoryItemId:item.id}},
      select:{id:true,inventoryLotId:true,lot:{select:{quantityRemaining:true}}},
    }) : [];
    const periods=await tx.inventoryUnitCostPeriod.findMany({
      where:{tenantId,inventoryItemId:item.id}, select:{effectiveFrom:true,unitCost:true},
    });
    const plan=await planProfessionalPurchaseOrder('warehouse-import',{
      operation:'movement',item:{id:item.id},
      input:{kind:input.kind,direction:input.direction,occurredAt:input.occurredAt,quantity:input.quantity,unitCost:input.unitCost},
      current,periods,inbound,
    });
    const occurredAt=new Date(plan.occurredAt);
    const {quantity,unitCost,amount,costKnown}=plan;
    if(!Number.isFinite(occurredAt.getTime())||!Number.isFinite(quantity)||quantity<=0||
        !Number.isFinite(unitCost)||unitCost<0||!Number.isFinite(amount)||amount<0||typeof costKnown!=='boolean'||
        !Array.isArray(plan.lots))
      throw new BadRequestException('Некорректный план складского импорта.');
    if (!existing) {
      await this.createMovementInTx(tx,tenantId,{...input,movementId,occurredAt,historicalTransfer:true,lines:[{
        itemId:item.itemId,quantity,unitCost:costKnown?unitCost:null,listPrice:input.listPrice,
        discountPercent:input.discountPercent,supplier:input.supplier,direction:input.direction,
        expectedQuantity:input.expectedQuantity,actualQuantity:input.actualQuantity,containerDelta:input.containerDelta,
        expectedContainerCount:input.expectedContainerCount,actualContainerCount:input.actualContainerCount,
      }]},{explicitMovementPrices:true});
    } else {
      if(!priorLine||priorLine.inventoryItemId!==item.id)
        throw new BadRequestException('Позиция или тип движения не совпадает с ID переноса');
      const allowed=new Map<string,string>(inbound.map((row:AnyRecord)=>[row.id,row.inventoryLotId]));
      if(plan.lots.length!==allowed.size||plan.lots.some((row:AnyRecord)=>!row||allowed.get(row.allocationId)!==row.lotId||
        !allowed.delete(row.allocationId)||!Number.isFinite(row.quantityRemaining)||row.quantityRemaining<0))
        throw new BadRequestException('Некорректные партии складского импорта.');
      await tx.inventoryMovement.update({where:{id:existing.id},data:{occurredAt,
        personKey:text(input.personKey),personUei:text(input.personUei),recordId:text(input.recordId),
        procedureKey:text(input.procedureKey),workplaceKey:text(input.workplaceKey),note:text(input.note)}});
      await tx.inventoryMovementLine.update({where:{id:priorLine.id},data:{quantity,costKnown,unitCost,amount}});
      for(const row of plan.lots){
        await tx.inventoryMovementAllocation.update({where:{id:row.allocationId},data:{quantity,unitCost,amount}});
        await tx.inventoryLot.updateMany({where:{tenantId,inventoryItemId:item.id,id:row.lotId},data:{
          quantityReceived:quantity,quantityRemaining:row.quantityRemaining,costKnown,unitCost,receivedAt:occurredAt,
        }});
      }
    }
    await this.reconcileStocktakesInTx(tx,tenantId,[item.id]);
    await this.rebuildItemCostingInTx(tx,tenantId,item.id,true);
    return movementId;
  }

  // Compatibility for the deployed pre-timeline client only. No competing
  // historical recovery calculation or write remains. Remove these routes
  // after older clients are retired.
  async previewHistoricalCostRepair(tenantId: string, body: unknown, actor: { platformAccountId: string; role: string }) {
    const recordId=text(objectValue(body).recordId);
    const membership=await this.prisma.membership.findUnique({where:{tenantId_platformAccountId:{tenantId,platformAccountId:actor.platformAccountId}}});
    if(membership?.role!=='OWNER')throw new ForbiddenException('Восстановление себестоимости доступно владельцу.');
    const changes: AnyRecord[]=[],unresolved: AnyRecord[]=[];
    const token=createHash('sha256').update(JSON.stringify({tenantId,recordId,changes,unresolved})).digest('hex');
    return {recordId,token,changes,unresolved,scannedCount:0,beforeAmount:0,afterAmount:0};
  }

  async applyHistoricalCostRepair(_tenantId: string, _body: unknown, _actor: { platformAccountId: string; role: string }) {
    throw new BadRequestException('Себестоимость определяется по прайсу на дату расхода.');
  }

  // Every expense uses one known rate on its effective date.
  private async consumptionUnitCostInTx(tx: Tx, tenantId: string, item: AnyRecord, occurredAt: Date) {
    await flushProfessionalWarehouseCosts(tx as Prisma.TransactionClient,tenantId,[item.id],1);
    return readProfessionalWarehouseRate(tx as Prisma.TransactionClient,tenantId,item.id,occurredAt);
  }

  private validLotAllocation(row: AnyRecord) {
    return row && Number.isFinite(row.quantity) && row.quantity > 0 &&
      Number.isFinite(row.unitCost) && row.unitCost >= 0 && Number.isFinite(row.amount) && row.amount >= 0;
  }

  private async allocateCurrentConsumptionInTx(tx: Tx, tenantId: string, itemId: string, lineId: string, quantity: number, occurredAt: Date) {
    const lots = await tx.inventoryLot.findMany({
      where: { tenantId, inventoryItemId: itemId, quantityRemaining: { gt: 0 }, receivedAt: { lte: occurredAt } },
      select: { id: true, quantityRemaining: true, unitCost: true },
      orderBy: [{ receivedAt: 'asc' }, { createdAt: 'asc' }, { id: 'asc' }],
    });
    if (!lots.length) return;
    const plan = await planProfessionalPurchaseOrder('lot-append', { quantity, lots });
    const allowed = new Map<string, number>(lots.map((lot: AnyRecord) => [lot.id, decimalNumber(lot.quantityRemaining)]));
    if (!Array.isArray(plan.allocations) || plan.allocations.some((row: AnyRecord) =>
      !this.validLotAllocation(row) || !allowed.has(row.lotId) || row.quantity > (allowed.get(row.lotId) ?? 0) + EPSILON ||
      !allowed.delete(row.lotId)) || plan.allocations.reduce((sum: number, row: AnyRecord) => sum + row.quantity, 0) > quantity + EPSILON)
      throw new BadRequestException('Некорректный план списания партий.');
    if (plan.allocations.length) await tx.inventoryMovementAllocation.createMany({ data: plan.allocations.map((row: AnyRecord) => ({
      tenantId, inventoryMovementLineId: lineId, inventoryLotId: row.lotId, allocationId: randomUUID(),
      quantity: row.quantity, unitCost: row.unitCost, amount: row.amount,
    })) });
    for (const row of plan.allocations) await tx.inventoryLot.updateMany({
      where: { tenantId, inventoryItemId: itemId, id: row.lotId }, data: { quantityRemaining: { decrement: row.quantity } },
    });
  }

  // Professional resolves chronology. Core only locks, validates and stores
  // the derived adjustment and its physical lots; the measured value/date
  // are immutable facts. All real receipts, expenses and prices stay intact.
  private async reconcileStocktakesInTx(tx: Tx, tenantId: string, ids: string[], from?: Date): Promise<Set<string>> {
    const changed=new Set<string>();
    if(!ids.length)return changed;
    const counted=await tx.inventoryMovementLine.findMany({
      where:{tenantId,inventoryItemId:{in:ids},storageLocationId:PRIMARY_STORAGE,actualQuantity:{not:null},
        movement:{kind:'ADJUSTMENT',...(from?{occurredAt:{gte:from}}:{})}},
      distinct:['inventoryItemId'],select:{inventoryItemId:true},
    });
    const wanted=counted.map((row:AnyRecord)=>row.inventoryItemId).sort();
    if(!wanted.length)return changed;
    for(const id of wanted)await tx.$queryRaw`SELECT id FROM "InventoryItem" WHERE "tenantId"=${tenantId} AND id=${id} FOR UPDATE`;
    for(let offset=0;offset<wanted.length;offset+=40){
      const batch=wanted.slice(offset,offset+40);
      const [items,rows,lotTotals]=await Promise.all([
        tx.inventoryItem.findMany({where:{tenantId,id:{in:batch}},select:{id:true,containerCount:true}}),
        tx.inventoryMovementLine.findMany({where:{tenantId,inventoryItemId:{in:batch}},
          select:{id:true,inventoryItemId:true,position:true,direction:true,quantity:true,storageLocationId:true,
            costKnown:true,unitCost:true,amount:true,expectedQuantity:true,actualQuantity:true,expectedContainerCount:true,actualContainerCount:true,containerDelta:true,
            movement:{select:{id:true,kind:true,sourceType:true,occurredAt:true,createdAt:true}}}}),
        tx.inventoryLot.groupBy({by:['inventoryItemId'],where:{tenantId,inventoryItemId:{in:batch}},_sum:{quantityRemaining:true}}),
      ]);
      const quantitiesByItem=new Map<string,number>(lotTotals.map((row:AnyRecord)=>[row.inventoryItemId,Number(row._sum?.quantityRemaining)||0]));
      const facts=rows.map((row:AnyRecord)=>({...row,quantity:Number(row.quantity),
        expectedQuantity:row.expectedQuantity==null?null:Number(row.expectedQuantity),
        actualQuantity:row.actualQuantity==null?null:Number(row.actualQuantity)}));
      const plan=await planProfessionalPurchaseOrder('stocktake-reconciliation',{items,rows:facts});
      const countedRows=new Map<string,AnyRecord>(facts.filter((row:AnyRecord)=>row.storageLocationId===PRIMARY_STORAGE&&
        row.movement.kind==='ADJUSTMENT'&&row.actualQuantity!=null&&(row.movement.sourceType==='inventory-count'||row.expectedQuantity!=null))
        .map((row:AnyRecord)=>[row.id,row]));
      const seen=new Set<string>(),summaries=new Set<string>();
      if(!Array.isArray(plan.checkpoints)||!Array.isArray(plan.summaries)||plan.checkpoints.length!==countedRows.size)
        throw new BadRequestException('Некорректный план сверки склада.');
      for(const row of plan.checkpoints){
        const original=countedRows.get(row.id);
        const integerOrNull=(value:unknown)=>value===null||Number.isSafeInteger(value)&&Math.abs(Number(value))<=2147483647;
        if(!original||seen.has(row.id)||original.inventoryItemId!==row.itemId||!['IN','OUT'].includes(row.direction)||
          !Number.isFinite(row.expectedQuantity)||Math.abs(row.expectedQuantity)>=100000000000||
          !Number.isFinite(row.quantity)||row.quantity<0||row.quantity>=100000000000||
          Math.abs((row.direction==='OUT'?-row.quantity:row.quantity)-(original.actualQuantity-row.expectedQuantity))>EPSILON||
          !integerOrNull(row.expectedContainerCount)||!integerOrNull(row.containerDelta)||
          (original.actualContainerCount!=null&&row.expectedContainerCount!=null&&row.containerDelta!==original.actualContainerCount-row.expectedContainerCount))
          throw new BadRequestException('Некорректная строка сверки склада.');
        seen.add(row.id);
        const quantityChanged=original.direction!==row.direction||Math.abs(original.quantity-row.quantity)>EPSILON;
        if(!quantityChanged&&original.expectedQuantity===row.expectedQuantity&&
          original.expectedContainerCount===row.expectedContainerCount&&original.containerDelta===row.containerDelta)continue;
        if(quantityChanged){
          changed.add(row.itemId);
          // An inbound adjustment owns exactly one synthetic lot. Remove
          // only allocations from that lot, never the actual purchase lot.
          const links=original.direction==='IN'&&original.quantity>0?await tx.inventoryMovementAllocation.findMany({
            where:{tenantId,inventoryMovementLineId:row.id},select:{inventoryLotId:true}}):[];
          if(links.length>1)throw new BadRequestException('Неоднозначная партия инвентаризации.');
          const linked=links[0]?.inventoryLotId;
          if(linked) {
            const lot=await tx.inventoryLot.findFirst({where:{tenantId,inventoryItemId:row.itemId,id:linked},
              select:{id:true,quantityReceived:true}});
            if(!lot||Math.abs(Number(lot.quantityReceived)-original.quantity)>EPSILON)
              throw new BadRequestException('Партия инвентаризации не соответствует замеру.');
          }
          await tx.inventoryMovementAllocation.deleteMany({where:{tenantId,inventoryMovementLineId:row.id}});
          if(linked){
            await tx.inventoryMovementAllocation.deleteMany({where:{tenantId,inventoryLotId:linked}});
            await tx.inventoryLot.deleteMany({where:{tenantId,inventoryItemId:row.itemId,id:linked}});
          }
          // Deliberately unknown cost: a counted surplus is not a purchase.
          if(row.direction==='IN'&&row.quantity>0){
            const lot=await tx.inventoryLot.create({data:{tenantId,inventoryItemId:row.itemId,lotId:randomUUID(),
              quantityReceived:row.quantity,quantityRemaining:row.quantity,costKnown:false,unitCost:0,
              receivedAt:original.movement.occurredAt,note:'Фактический остаток при инвентаризации'}});
            await tx.inventoryMovementAllocation.create({data:{tenantId,inventoryMovementLineId:row.id,
              inventoryLotId:lot.id,allocationId:randomUUID(),quantity:row.quantity,unitCost:0,amount:0}});
          }
        }
        await tx.inventoryMovementLine.updateMany({where:{tenantId,id:row.id,inventoryItemId:row.itemId},
          data:{direction:row.direction,quantity:row.quantity,expectedQuantity:row.expectedQuantity,
            expectedContainerCount:row.expectedContainerCount,containerDelta:row.containerDelta,
            ...(quantityChanged?{costKnown:false,unitCost:0,amount:0}:{})}});
      }
      for(const row of plan.summaries){
        if(!batch.includes(row.itemId)||summaries.has(row.itemId)||!Number.isFinite(row.balance)||
          (Object.hasOwn(row,'containerCount')&&row.containerCount!==null&&(!Number.isSafeInteger(row.containerCount)||row.containerCount<0||row.containerCount>2147483647)))
          throw new BadRequestException('Некорректный итог сверки склада.');
        summaries.add(row.itemId);
        if(Object.hasOwn(row,'containerCount')&&items.find((item:AnyRecord)=>item.id===row.itemId)?.containerCount!==row.containerCount){
          await tx.inventoryItem.updateMany({where:{tenantId,id:row.itemId},data:{containerCount:row.containerCount}});
        }
        // A zero-difference observation is still authoritative. Existing
        // unallocated earlier expenses can leave excess lots although ledger
        // quantity matches. Rebuild only these mismatches (not 500 unchanged
        // count rows), leaving physical container-only edits independent.
        if(Math.abs((quantitiesByItem.get(row.itemId)||0)-Math.max(0,row.balance))>EPSILON)changed.add(row.itemId);
      }
      if(summaries.size!==new Set([...countedRows.values()].map(row=>row.inventoryItemId)).size)
        throw new BadRequestException('Неполный итог сверки склада.');
    }
    return changed;
  }

  async reconcileStocktakeHistory(tenantId:string){
    await this.prisma.$transaction(async(tx:Tx)=>{
      const rows=await tx.inventoryMovementLine.findMany({where:{tenantId,storageLocationId:PRIMARY_STORAGE,
        actualQuantity:{not:null},movement:{kind:'ADJUSTMENT'}},distinct:['inventoryItemId'],select:{inventoryItemId:true}});
      const ids=rows.map((row:AnyRecord)=>row.inventoryItemId).sort();
      const changed=await this.reconcileStocktakesInTx(tx,tenantId,ids);
      for(const id of changed)await this.rebuildItemCostingInTx(tx,tenantId,id,true);
    },{timeout:120000});
    return this.snapshot(tenantId);
  }

  private async rebuildItemCostingInTx(tx: Tx, tenantId: string, inventoryItemId: string, preserveCosts = false) {
    await tx.$queryRaw`SELECT id FROM "InventoryItem" WHERE "tenantId"=${tenantId} AND id=${inventoryItemId} FOR UPDATE`;
    const item = await tx.inventoryItem.findFirst({ where: { tenantId, id: inventoryItemId }, select: { id: true } });
    if (!item) return;
    const lines = await tx.inventoryMovementLine.findMany({
      where: { tenantId, inventoryItemId, movement: { kind: { not: 'TRANSFER' } } },
      select: { id: true, inventoryMovementId: true, direction: true, position: true, quantity: true, costKnown: true, actualQuantity:true,expectedQuantity:true,storageLocationId:true },
    });
    if (!lines.length) return;
    const movementIds = [...new Set((lines as AnyRecord[]).map(line => line.inventoryMovementId))];
    const inIds = (lines as AnyRecord[]).filter(line => line.direction === 'IN').map(line => line.id);
    const outIds = (lines as AnyRecord[]).filter(line => line.direction === 'OUT').map(line => line.id);
    const [movements, lots, inbound] = await Promise.all([
      tx.inventoryMovement.findMany({ where: { tenantId, id: { in: movementIds } },
        select: { id: true, occurredAt: true, createdAt: true, kind: true, sourceType:true } }),
      tx.inventoryLot.findMany({ where: { tenantId, inventoryItemId },
        select: { id: true, receivedAt: true, createdAt: true, quantityReceived: true, unitCost: true, costKnown: true },
        orderBy: [{ receivedAt: 'asc' }, { createdAt: 'asc' }, { id: 'asc' }] }),
      tx.inventoryMovementAllocation.findMany({ where: { tenantId, inventoryMovementLineId: { in: inIds } },
        select: { inventoryMovementLineId: true, inventoryLotId: true }, orderBy: { id: 'asc' } }),
    ]);
    const currentUnitCost = preserveCosts ? null : await this.consumptionUnitCostInTx(tx, tenantId, item, new Date());
    const plan = await planProfessionalPurchaseOrder('lot-rebuild', { lines, movements, lots, inbound, preserveCosts, currentUnitCost });
    const lotIds = new Set<string>(lots.map((row: AnyRecord) => row.id)), outSet = new Set(outIds);
    const balances = new Set(lotIds), prices = new Set(outIds);
    if (!Array.isArray(plan.allocations) || !Array.isArray(plan.balances) || !Array.isArray(plan.prices)
        || plan.allocations.some((row: AnyRecord) => !this.validLotAllocation(row) || !lotIds.has(row.lotId) || !outSet.has(row.lineId))
        || plan.balances.length !== lotIds.size || plan.balances.some((row: AnyRecord) =>
          !row || !balances.delete(row.lotId) || !Number.isFinite(row.quantityRemaining) || row.quantityRemaining < 0)
        || plan.prices.some((row: AnyRecord) => !row || preserveCosts || !prices.delete(row.lineId) ||
          !Number.isFinite(row.unitCost) || row.unitCost < 0 || !Number.isFinite(row.amount) || row.amount < 0)
        || (plan.lastPurchasePrice !== null && (preserveCosts || !Number.isFinite(plan.lastPurchasePrice) || plan.lastPurchasePrice < 0)))
      throw new BadRequestException('Некорректный план пересчёта партий.');
    if (outIds.length) await tx.inventoryMovementAllocation.deleteMany({
      where: { tenantId, inventoryMovementLineId: { in: outIds } },
    });
    for (let offset = 0; offset < plan.allocations.length; offset += 1000)
      await tx.inventoryMovementAllocation.createMany({ data: plan.allocations.slice(offset, offset + 1000).map((row: AnyRecord) => ({
        tenantId, inventoryMovementLineId: row.lineId, inventoryLotId: row.lotId, allocationId: randomUUID(),
        quantity: row.quantity, unitCost: row.unitCost, amount: row.amount,
      })) });
    for (const row of plan.prices) await tx.inventoryMovementLine.updateMany({
      where: { tenantId, inventoryItemId, id: row.lineId }, data: { unitCost: row.unitCost, amount: row.amount },
    });
    for (const row of plan.balances) await tx.inventoryLot.updateMany({
      where: { tenantId, inventoryItemId, id: row.lotId }, data: { quantityRemaining: row.quantityRemaining },
    });
    if (plan.lastPurchasePrice !== null) await tx.inventoryItem.updateMany({
      where: { tenantId, id: item.id }, data: { lastPurchasePrice: plan.lastPurchasePrice },
    });
  }

  private async createMovementInTx(tx: Tx, tenantId: string, raw: AnyRecord,
    options: { allowPurchaseOrderReceipt?: boolean; allowRecordSale?: boolean; allowRecordConsumption?: boolean; allowSupplierReturn?: boolean; consumptionDay?: string; explicitMovementPrices?: boolean } = {}) {
    // The generic movement endpoint cannot impersonate a purchase receipt.
    // The Purchase Order owner alone authorizes this source in its transaction.
    if (text(raw.sourceType)==='inventory-purchase-order-cancelled' ||
      text(raw.sourceType)==='inventory-purchase-order' && !options.allowPurchaseOrderReceipt) {
      throw new BadRequestException('Приход по заказу создаётся только при получении заказа');
    }
    if (text(raw.kind) === 'SUPPLIER_RETURN' && !options.allowSupplierReturn)
      throw new BadRequestException('Возврат поставщику оформляется только из полученного заказа.');
    if (['record-sale','standalone-sale'].includes(text(raw.sourceType)) && !options.allowRecordSale) {
      throw new BadRequestException('Продажа из записи создаётся только при сохранении записи');
    }
    if (text(raw.sourceType) === 'record-consumption' && !options.allowRecordConsumption)
      throw new BadRequestException('Расход изменяется в записи.');
    const kind = text(raw.kind).toUpperCase();
    const requestedIds=[...new Set<string>((Array.isArray(raw.lines)?raw.lines:[]).map((row:AnyRecord)=>text(row.itemId)).filter(Boolean))];
    const scope={tenantId,itemId:{in:requestedIds},
      ...((options.allowRecordSale&&kind==='RETURN')||(options.allowRecordConsumption&&kind==='CORRECTION')?{}:{archivedAt:null})};
    const initial=await tx.inventoryItem.findMany({where:scope,select:{id:true},orderBy:{id:'asc'}});
    for(const row of initial)await tx.$queryRaw`SELECT id FROM "InventoryItem" WHERE id=${row.id} AND "tenantId"=${tenantId} FOR UPDATE`;
    const items=await tx.inventoryItem.findMany({where:scope});
    const itemById=new Map<string,AnyRecord>(items.map((item:AnyRecord)=>[item.itemId,item]));
    const plan=await planProfessionalPurchaseOrder('physical-movement',{
      kind,sourceType:text(raw.sourceType),historical:Boolean(raw.historicalTransfer),rows:raw.lines,
      items:items.map((item:AnyRecord)=>({itemId:item.itemId,unit:item.unit,receiptUnit:item.receiptUnit,
        grossWeight:item.grossWeight,tareWeight:item.tareWeight,packageQuantity:item.packageQuantity,nominalQuantity:item.nominalQuantity,
        nominalUnit:item.nominalUnit,conversionRules:item.conversionRules,containerCount:item.containerCount})),
    });
    if(!Array.isArray(plan.lines)||!plan.lines.length)throw new BadRequestException('Добавьте хотя бы одну позицию');
    const lines: Array<PreparedLine & { beforeContainers:number|null; nextContainers:number|null;plannedContainerDelta:number|null }> = plan.lines;
    for(const line of lines){
      if(!line||!itemById.has(line.itemId)||!['IN','OUT'].includes(line.direction)||
        !Number.isFinite(line.quantity)||line.quantity<0||!text(line.storageLocationId)||
        (line.unitCost!==null&&(!Number.isFinite(line.unitCost)||line.unitCost<0))||
        (line.nextContainers!==null&&(!Number.isSafeInteger(line.nextContainers)||line.nextContainers<0))||
        (line.plannedContainerDelta!==null&&!Number.isSafeInteger(line.plannedContainerDelta)))
        throw new BadRequestException('Некорректный план движения.');
    }
    // The Professional count planner receives exact stocktake facts. Before
    // persisting, verify the returned movement describes the observed count.
    // Generic and historical movements keep their established contract.
    if(kind==='ADJUSTMENT'&&text(raw.sourceType)==='inventory-count'&&!raw.historicalTransfer){
      // The existing Professional inventory count is an aggregate warehouse
      // observation; a location-only adjustment is a different operation and
      // must not be interpreted as a total count.
      if(lines.some(line=>line.storageLocationId!==PRIMARY_STORAGE))throw new BadRequestException('Инвентаризация доступна для общего склада.');
      const requested=Array.isArray(raw.lines)?raw.lines:[];
      const byId=new Map<string,AnyRecord>(requested.map((row:AnyRecord)=>[text(row?.itemId),row]));
      const finite=(value:unknown)=>value!=null&&String(value).trim()!==''&&Number.isFinite(numberValue(value,NaN));
      if(byId.size!==requested.length||lines.length!==requested.length||
        new Set(lines.map(line=>line.itemId)).size!==lines.length||
        lines.some(line=>{
          const row=byId.get(line.itemId);
          if(!row||!finite(row.expectedQuantity)||!finite(row.actualQuantity)||!finite(row.quantity)||
            !Number.isFinite(line.expectedQuantity)||!Number.isFinite(line.actualQuantity)||Number(line.actualQuantity)<0||
            Math.abs(numberValue(row.expectedQuantity)-Number(line.expectedQuantity))>EPSILON||
            Math.abs(numberValue(row.actualQuantity)-Number(line.actualQuantity))>EPSILON) return true;
          const observedDelta=Math.round((Number(line.actualQuantity)-Number(line.expectedQuantity))*1000)/1000;
          return Math.abs(observedDelta-(line.direction==='OUT'?-line.quantity:line.quantity))>EPSILON;
        }))throw new BadRequestException('Некорректный план инвентаризации.');
    }
    const pricedConsumption=kind==='CONSUMPTION'&&!raw.historicalTransfer;
    await this.assertStorageLocations(tx, tenantId, lines.map((line) => line.storageLocationId));
    // Protect named locations against negative stock, including multiple lines
    // for the same item in one movement. Legacy primary behaviour is unchanged.
    const outByLocation = new Map<string, number>();
    for (const line of lines) if (line.direction === 'OUT' && line.storageLocationId !== PRIMARY_STORAGE) {
      const item = itemById.get(line.itemId) as AnyRecord;
      const key = item.id + ':' + line.storageLocationId;
      outByLocation.set(key, (outByLocation.get(key) || 0) + line.quantity);
    }
    for (const [key, outgoing] of outByLocation) {
      const index = key.indexOf(':');
      const itemId = key.slice(0, index);
      const locationId = key.slice(index + 1);
      const available = await this.storageBalanceInTx(tx, tenantId, itemId, locationId);
      if (outgoing > available + EPSILON) throw new BadRequestException('Недостаточный остаток в месте хранения.');
    }

    // Check expected gram balances inside the same transaction before
    // adjusting either grams or physical tubes (not only in the UI).
    if (kind === 'ADJUSTMENT' && lines.some(line => line.expectedQuantity !== null)) {
      const previous = await tx.inventoryMovementLine.findMany({
        where: { tenantId, inventoryItemId: { in: items.map((item: AnyRecord) => item.id) } },
        select: { inventoryItemId: true, direction: true, quantity: true },
      });
      const totals = new Map<string, number>();
      for (const row of previous as AnyRecord[]) {
        const amount = (row.direction === 'OUT' ? -1 : 1) * decimalNumber(row.quantity);
        totals.set(row.inventoryItemId, (totals.get(row.inventoryItemId) || 0) + amount);
      }
      for (const line of lines) {
        if (line.expectedQuantity === null) continue;
        const item = itemById.get(line.itemId) as AnyRecord;
        if (Math.abs((totals.get(item.id) || 0) - line.expectedQuantity) > EPSILON)
          throw new BadRequestException('Учётные граммы изменились. Повторите инвентаризацию.');
      }
    }

    const occurredAt = dateValue(raw.occurredAt);
    const inbound = lines.flatMap((line, position) => line.quantity > 0 && line.direction === 'IN' ? [position] : []);
    const inboundByPosition = new Map<number, AnyRecord>();
    if (inbound.length) {
      const inventoryItemIds = [...new Set(inbound.map(position => itemById.get(lines[position].itemId)?.id))];
      const offerIds = raw.historicalTransfer ? [] : [...new Set(inbound.map(position => lines[position].offerId).filter(Boolean))];
      const [offers, laterOut, laterReceipts] = await Promise.all([
        offerIds.length ? tx.inventorySupplierOffer.findMany({
          where: { tenantId, inventoryItemId: { in: inventoryItemIds }, offerId: { in: offerIds }, isActive: true },
          select: { offerId: true, inventoryItemId: true, listPrice: true, actualPrice: true, agreementPriced: true,
            discountPercent: true, unitsPerOffer: true, supplier: true },
        }) : [],
        kind === 'RECEIPT' && !raw.historicalTransfer ? tx.inventoryMovementLine.findMany({
          where: { tenantId, inventoryItemId: { in: inventoryItemIds }, direction: 'OUT',
            movement: { tenantId, occurredAt: { gte: occurredAt } } },
          distinct: ['inventoryItemId'], select: { inventoryItemId: true },
        }) : [],
        kind === 'RECEIPT' && !raw.historicalTransfer ? tx.inventoryMovementLine.findMany({
          where: { tenantId, inventoryItemId: { in: inventoryItemIds }, direction: 'IN', costKnown: true,
            movement: { tenantId, kind: 'RECEIPT', occurredAt: { gt: occurredAt } } },
          distinct: ['inventoryItemId'], select: { inventoryItemId: true },
        }) : [],
      ]);
      const outs = new Set(laterOut.map((row: AnyRecord) => row.inventoryItemId));
      const receipts = new Set(laterReceipts.map((row: AnyRecord) => row.inventoryItemId));
      const result = await planProfessionalPurchaseOrder('movement-inbound-cost', {
        lines: lines.map((row, position) => ({
          position, inventoryItemId: itemById.get(row.itemId)?.id, direction: row.direction, quantity: row.quantity,
          ...(row.direction === 'IN' ? { offerId: row.offerId, unitCost: row.unitCost, listPrice: row.listPrice,
            discountPercent: row.discountPercent, supplier: row.supplier } : {}),
        })),
        items: items.map((row: AnyRecord) => ({ id: row.id, supplier: row.supplier, lastPurchasePrice: row.lastPurchasePrice,
          laterOut: outs.has(row.id), laterReceipt: receipts.has(row.id) })),
        offers, kind, historical: Boolean(raw.historicalTransfer), explicitPrices: Boolean(options.explicitMovementPrices),
        supplier: optionalText(raw.supplier),
      });
      const expected = new Set(inbound);
      if (!Array.isArray(result.decisions) || result.decisions.length !== expected.size ||
          result.decisions.some((row: AnyRecord) => !row || !expected.delete(row.position) ||
            typeof row.known !== 'boolean' || typeof row.skipRebuild !== 'boolean' ||
            !Number.isFinite(row.unitCost) || row.unitCost < 0 || !Number.isFinite(row.amount) || row.amount < 0 ||
            (row.listPrice !== null && !Number.isFinite(row.listPrice)) ||
            (row.discountPercent !== null && !Number.isFinite(row.discountPercent)) ||
            (row.nextPurchasePrice !== null && (!Number.isFinite(row.nextPurchasePrice) || row.nextPurchasePrice < 0)) ||
            typeof row.supplier !== 'string'))
        throw new BadRequestException('Некорректный план цены складского движения.');
      for (const row of result.decisions) inboundByPosition.set(row.position, row);
    }

    const movement = await tx.inventoryMovement.create({
      data: {
        tenantId,
        movementId: text(raw.movementId) || randomUUID(),
        kind,
        status: 'completed',
        sourceType: optionalText(raw.sourceType),
        sourceId: optionalText(raw.sourceId),
        originalMovementId: optionalText(raw.originalMovementId),
        personKey: optionalText(raw.personKey),
        personUei: optionalText(raw.personUei),
        recordId: optionalText(raw.recordId),
        procedureKey: optionalText(raw.procedureKey),
        workplaceKey: optionalText(raw.workplaceKey),
        note: optionalText(raw.note),
        occurredAt,
      },
    });

    const affectedInternalIds = new Set<string>();
    for (let position = 0; position < lines.length; position += 1) {
      const line = lines[position];
      const item = itemById.get(line.itemId) as AnyRecord;
      const beforeContainers=item.containerCount==null?null:Number(item.containerCount);
      if(beforeContainers!==line.beforeContainers)
        throw new BadRequestException('Количество тюбиков изменилось. Повторите операцию.');
      if(line.nextContainers!==beforeContainers){
        await tx.inventoryItem.update({where:{id:item.id},data:{containerCount:line.nextContainers}});
        item.containerCount=line.nextContainers;
      }
      const physical={containerDelta:line.plannedContainerDelta,expectedContainerCount:line.expectedContainerCount,
        actualContainerCount:line.actualContainerCount};
      if (line.quantity === 0) {
        // Tube-only stocktake changes no mass, lot, purchase cost, or allocation.
        await tx.inventoryMovementLine.create({ data: {
          tenantId, inventoryMovementId: movement.id, inventoryItemId: item.id,
          lineId: randomUUID(), position, direction: line.direction,
          quantity: 0, costKnown: false, unitCost: 0, amount: 0,
          expectedQuantity: line.expectedQuantity, actualQuantity: line.actualQuantity,
          storageLocationId: line.storageLocationId,
          ...physical, note: line.note,
        } });
        continue;
      }
      affectedInternalIds.add(item.id);

      if (line.direction === 'IN') {
        const planned = inboundByPosition.get(position) as AnyRecord;
        const { unitCost, known: knownReceiptRate, amount, listPrice: lotListPrice, discountPercent: lotDiscount,
          supplier: lotSupplier, nextPurchasePrice, skipRebuild } = planned;
        const lineRow = await tx.inventoryMovementLine.create({
          data: {
            tenantId,
            inventoryMovementId: movement.id,
            inventoryItemId: item.id,
            lineId: randomUUID(),
            position,
            direction: 'IN',
            storageLocationId: line.storageLocationId,
            costKnown: knownReceiptRate,
            quantity: line.quantity,
            unitCost,
            amount,
            expectedQuantity: line.expectedQuantity,
            actualQuantity: line.actualQuantity,
            ...physical,
            note: line.note,
          },
        });
        const lot = await tx.inventoryLot.create({
          data: {
            tenantId,
            lotId: randomUUID(),
            inventoryItemId: item.id,
            costKnown: knownReceiptRate,
            quantityReceived: line.quantity,
            quantityRemaining: line.quantity,
            unitCost,
            listPrice: lotListPrice,
            discountPercent: lotDiscount,
            receivedAt: movement.occurredAt,
            expiresAt: raw.expiresAt ? dateValue(raw.expiresAt) : null,
            supplier: lotSupplier,
            note: line.note,
          },
        });
        await tx.inventoryMovementAllocation.create({
          data: {
            tenantId,
            inventoryMovementLineId: lineRow.id,
            inventoryLotId: lot.id,
            allocationId: randomUUID(),
            quantity: line.quantity,
            unitCost,
            amount,
          },
        });
        if (nextPurchasePrice !== null) {
          await tx.inventoryItem.update({ where: { id: item.id }, data: { lastPurchasePrice: nextPurchasePrice } });
          item.lastPurchasePrice = nextPurchasePrice;
        }
        if (skipRebuild) affectedInternalIds.delete(item.id);
        continue;
      }

      const consumptionRate = pricedConsumption
        ? (options.explicitMovementPrices || options.allowRecordConsumption && line.unitCost != null ? line.unitCost : await this.consumptionUnitCostInTx(tx, tenantId, item, options.consumptionDay ? new Date(options.consumptionDay + 'T00:00:00.000Z') : movement.occurredAt))
        : null;
      const outgoingRate = raw.historicalTransfer ? line.unitCost : consumptionRate;
      const out = await tx.inventoryMovementLine.create({
        data: {
          tenantId,
          inventoryMovementId: movement.id,
          inventoryItemId: item.id,
          lineId: randomUUID(),
          position,
          direction: 'OUT',
          storageLocationId: line.storageLocationId,
          quantity: line.quantity,
          costKnown: pricedConsumption || raw.historicalTransfer ? outgoingRate != null : true,
          unitCost: outgoingRate ?? 0,
          amount: line.quantity * (outgoingRate ?? 0),
          expectedQuantity: line.expectedQuantity,
          actualQuantity: line.actualQuantity,
          ...physical,
          note: line.note,
        },
      });
      if (pricedConsumption) {
        // A later physical OUT can require chronological reallocation.
        // On the ordinary append path there is no history scan or repricing.
        const later = await tx.inventoryMovementLine.findFirst({
          where: { tenantId, inventoryItemId: item.id, direction: 'OUT',
            movement: { tenantId, occurredAt: { gt: movement.occurredAt } } },
          select: { id: true },
        });
        if (!later) {
          await this.allocateCurrentConsumptionInTx(tx, tenantId, item.id, out.id, line.quantity, movement.occurredAt);
          affectedInternalIds.delete(item.id);
        }
      }
    }

    if (!raw.historicalTransfer){
      const reconciled=await this.reconcileStocktakesInTx(tx,tenantId,items.map((item:AnyRecord)=>item.id),occurredAt);
      for(const inventoryItemId of reconciled)affectedInternalIds.add(inventoryItemId);
      for(const inventoryItemId of affectedInternalIds)
        await this.rebuildItemCostingInTx(tx,tenantId,inventoryItemId,reconciled.has(inventoryItemId));
    }

    return movement;
  }
  // Explicit, tenant-scoped repair for historical incomplete numbering.
  // It does not run during GET/snapshot. Within a single transaction, keep
  // each manufacturer's relative order and assign 1..N only if needed.
  // No stock quantity, movement, price or item association is modified.
  async repairItemPositions(tenantId: string) {
    return this.prisma.$transaction(async (tx: Tx) => {
      await this.lockInventoryOrder(tx, tenantId);
      const items = await this.stockRankFacts(tx, tenantId);
      if (!items.length) return { repairedManufacturers: [], positions: [] };
      const result = await planProfessionalPurchaseOrder('stock-ranks', { operation: 'repair', items });
      const allowed = new Set(items.map((row: AnyRecord) => row.manufacturer));
      if (!Array.isArray(result.manufacturers) || result.manufacturers.some((name: string) => !allowed.delete(name)))
        throw new BadRequestException('Некорректный план восстановления номеров.');
      return { repairedManufacturers: result.manufacturers, positions: await this.writeStockRanks(tx, tenantId, items, result.ranks) };
    }, { maxWait: 10000, timeout: 120000 });
  }

}
