import { BadRequestException } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { planProfessionalPurchaseOrder } from './professional-purchase-order-plan';

const text=(value:unknown)=>String(value??'').trim();
const object=(value:unknown):Record<string,unknown>=>value&&typeof value==='object'&&!Array.isArray(value)?value as Record<string,unknown>:{};

/** Storage projection: reference-scoped facts plus exact write-back. Core
 * does not choose the price, the effective period, or a new saved amount. */
export async function refreshProfessionalWarehouseCost(tx:Prisma.TransactionClient,tenantId:string,itemId:string){
  await tx.$queryRaw`SELECT id FROM "InventoryItem" WHERE "tenantId"=${tenantId} AND id=${itemId} FOR UPDATE`;
  const item=await tx.inventoryItem.findFirst({where:{tenantId,id:itemId,archivedAt:null},
    select:{unit:true,receiptUnit:true,nominalUnit:true,nominalQuantity:true,packageQuantity:true,
      grossWeight:true,tareWeight:true,referencePrice:true,sku:true,barcode:true,identifierPairs:true,primaryOfferId:true}});
  if(!item)return;
  const [periods,offer]=await Promise.all([
    tx.inventoryUnitCostPeriod.findMany({where:{tenantId,inventoryItemId:itemId},
      select:{effectiveFrom:true,unitCost:true,catalogId:true},orderBy:{effectiveFrom:'asc'}}),
    item.primaryOfferId?tx.inventorySupplierOffer.findFirst({where:{tenantId,inventoryItemId:itemId,offerId:item.primaryOfferId,isActive:true},
      select:{catalogItemId:true,counterpartyId:true,listPrice:true,actualPrice:true,discountPercent:true,agreementPriced:true,unitsPerOffer:true}}):null,
  ]);
  const linked=offer?.catalogItemId?await tx.inventoryCounterpartyCatalogItem.findFirst({
    where:{tenantId,id:offer.catalogItemId},select:{id:true,priceListId:true,supplierSku:true,barcode:true},
  }):null;
  const catalogIds=[...new Set(periods.map(row=>row.catalogId).filter((id):id is string=>Boolean(id)))];
  const lists=await tx.inventoryCounterpartyPriceList.findMany({
    where:{tenantId,OR:[{id:{in:catalogIds}},...(linked&&offer?.counterpartyId?[{counterpartyId:offer.counterpartyId}]:[]),
        ...(linked?[{id:linked.priceListId}]:[])]},
    select:{id:true,counterpartyId:true,revision:true,parserStatus:true,effectiveFrom:true},orderBy:{id:'asc'},
  });
  const pairs=[{sku:item.sku,barcode:item.barcode},{sku:linked?.supplierSku,barcode:linked?.barcode},
    ...(Array.isArray(item.identifierPairs)?item.identifierPairs.map(object):[])];
  const skus=[...new Set(pairs.map(v=>text(v.sku)).filter(Boolean))],barcodes=[...new Set(pairs.map(v=>text(v.barcode)).filter(Boolean))];
  const rows=lists.length&&(skus.length||barcodes.length||linked)?await tx.inventoryCounterpartyCatalogItem.findMany({
    where:{tenantId,priceListId:{in:lists.map(l=>l.id)},OR:[
      {supplierSku:{in:skus,mode:'insensitive'}},{barcode:{in:barcodes,mode:'insensitive'}},...(linked?[{id:linked.id}]:[]),
    ]},select:{id:true,priceListId:true,supplierSku:true,barcode:true,unit:true,packageQuantity:true,
      listPrice:true,actualPrice:true,discountPercent:true},orderBy:{id:'asc'},
  }):[];
  const byVersion=new Map<string,typeof rows>();
  for(const row of rows){const batch=byVersion.get(row.priceListId)??[];batch.push(row);byVersion.set(row.priceListId,batch);}
  const expenseFacts=await tx.$queryRaw<Array<{id:string;quantity:unknown;recordDate:string|null;occurredAt:Date;costKnown:boolean;unitCost:unknown;amount:unknown}>>`
    SELECT line.id,line.quantity,record."data"->>'date' AS "recordDate",movement."occurredAt",
      line."costKnown",line."unitCost",line.amount
    FROM "InventoryMovementLine" line JOIN "InventoryMovement" movement
      ON movement.id=line."inventoryMovementId" AND movement."tenantId"=line."tenantId"
    LEFT JOIN "BusinessRecord" record ON record."tenantId"=movement."tenantId"
      AND record."recordId"=coalesce(nullif(movement."recordId",''),
        CASE WHEN movement."sourceType"='record-consumption' THEN nullif(movement."sourceId",'') END)
    WHERE line."tenantId"=${tenantId} AND line."inventoryItemId"=${itemId}
      AND movement.status='completed'
      AND (movement."recordId"<>'' OR (movement."sourceType"='record-consumption' AND movement."sourceId"<>''))
      AND ((movement.kind='CONSUMPTION' AND line.direction='OUT')
        OR (movement.kind='CORRECTION' AND movement."sourceType"='record-consumption'))
    ORDER BY line.id`;
  const plan=await planProfessionalPurchaseOrder('warehouse-timeline',{
    item,offer,linked,versions:lists.map(list=>({...list,rows:byVersion.get(list.id)??[]})),periods,expenseFacts,
    today:new Date().toISOString().slice(0,10),
  });
  if(!Array.isArray(plan.periods)||!Array.isArray(plan.lines)||plan.lines.length!==expenseFacts.length||
      (plan.current!==null&&(!Number.isFinite(plan.current)||plan.current<0)))
    throw new BadRequestException('Некорректный план себестоимости.');
  const dates=new Set<string>(),allowedCatalogs=new Set([...catalogIds,...lists.map(l=>l.id)]);
  const next=plan.periods.map((row:any)=>{
    const date=new Date(String(row?.effectiveFrom)+'T00:00:00Z');
    if(!row||!Number.isFinite(date.getTime())||dates.has(row.effectiveFrom)||
      !Number.isFinite(row.unitCost)||row.unitCost<0||
      (row.catalogId!==null&&!allowedCatalogs.has(row.catalogId)))
      throw new BadRequestException('Некорректная запись истории себестоимости.');
    dates.add(row.effectiveFrom);
    return {tenantId,inventoryItemId:itemId,effectiveFrom:date,unitCost:row.unitCost,catalogId:row.catalogId};
  });
  const allowed=new Set(expenseFacts.map(line=>line.id));
  for(const line of plan.lines){
    const unknown=line?.unitCost===null&&line?.amount===null;
    const known=Number.isFinite(line?.unitCost)&&line.unitCost>=0&&Number.isFinite(line?.amount)&&line.amount>=0;
    if(!line||!allowed.delete(line.id)||!unknown&&!known)throw new BadRequestException('Некорректная запись стоимости расхода.');
  }
  await tx.inventoryUnitCostPeriod.deleteMany({where:{tenantId,inventoryItemId:itemId,
    effectiveFrom:{notIn:next.map((row:{effectiveFrom:Date})=>row.effectiveFrom)}}});
  for(const row of next)await tx.inventoryUnitCostPeriod.upsert({
    where:{tenantId_inventoryItemId_effectiveFrom:{tenantId,inventoryItemId:itemId,effectiveFrom:row.effectiveFrom}},
    create:row,update:{unitCost:row.unitCost,catalogId:row.catalogId},
  });
  await tx.inventoryItem.updateMany({where:{tenantId,id:itemId},data:{baseUnitPrice:plan.current}});
  for(const line of plan.lines)await tx.inventoryMovementLine.updateMany({
    where:{tenantId,inventoryItemId:itemId,id:line.id},
    data:{unitCost:line.unitCost??0,amount:line.amount??0,costKnown:line.unitCost!==null},
  });
}

export async function readProfessionalWarehouseRate(tx:Prisma.TransactionClient,tenantId:string,itemId:string,on:Date){
  const periods=await tx.inventoryUnitCostPeriod.findMany({where:{tenantId,inventoryItemId:itemId},
    select:{effectiveFrom:true,unitCost:true},orderBy:{effectiveFrom:'asc'}});
  if(!periods.length)return null;
  const plan=await planProfessionalPurchaseOrder('warehouse-rate',{periods,on:on.toISOString().slice(0,10)});
  if(plan.unitCost!==null&&(!Number.isFinite(plan.unitCost)||plan.unitCost<0))
    throw new BadRequestException('Некорректная себестоимость.');
  return plan.unitCost as number|null;
}

export async function flushProfessionalWarehouseCosts(tx:Prisma.TransactionClient,tenantId:string,itemIds:string[],limit=20) {
  const pending=await tx.inventoryCostRefresh.findMany({
    where:{tenantId,...(itemIds.length?{inventoryItemId:{in:itemIds}}:{})},
    orderBy:[{queuedAt:'asc'},{inventoryItemId:'asc'}],take:limit,
  });
  // Lock the material facts before removal; later writes can mark a higher
  // generation and won’t be accidentally acknowledged by this request.
  for(const entry of pending.sort((a,b)=>a.inventoryItemId.localeCompare(b.inventoryItemId))){
    await refreshProfessionalWarehouseCost(tx,tenantId,entry.inventoryItemId);
    await tx.inventoryCostRefresh.deleteMany({where:{tenantId,inventoryItemId:entry.inventoryItemId,generation:entry.generation}});
  }
}
