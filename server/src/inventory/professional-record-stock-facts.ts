import {flushProfessionalWarehouseCosts} from './professional-warehouse-cost-storage';
import { createHash } from 'node:crypto';
import { Prisma } from '@prisma/client';

const obj=(value:unknown):Record<string,unknown>=>value&&typeof value==='object'&&!Array.isArray(value)?value as Record<string,unknown>:{};
const arr=(value:unknown):unknown[]=>Array.isArray(value)?value:[];
const text=(value:unknown)=>typeof value==='string'?value.trim():'';

/** Read committed record and inventory facts from the same DB snapshot.
 * This boundary does not select a rate/date, compute a balance, or decide
 * whether a recipe should be posted. Decimal values remain decimal strings
 * when serialized. Both consumed and returned lines are sent unchanged. */
export async function readProfessionalRecordStockFacts(
  tx:Prisma.TransactionClient,tenantId:string,recordId:string,requestedIds:string[],
){
  const row=await tx.record.findUnique({
    where:{tenantId_recordId:{tenantId,recordId}},select:{data:true,updatedAt:true},
  });
  if(!row)return null;
  const record=obj(row.data),workplaceKey=text(record.workplaceId);
  const source={tenantId,sourceType:'record',sourceId:recordId};
  const recipeIds=arr(record.consumableTemplates).flatMap(template=>arr(obj(template).groups)
    .flatMap(group=>arr(obj(group).items).map(item=>text(obj(item).itemId))));
  const [present,posted]=await Promise.all([
    tx.inventoryItem.findMany({where:{tenantId,itemId:{in:[...requestedIds,...recipeIds]}},select:{id:true}}),
    tx.inventoryMovementLine.findMany({where:{tenantId,movement:{tenantId,sourceType:'record-consumption',sourceId:recordId}},
      select:{inventoryItemId:true},distinct:['inventoryItemId']}),
  ]);
  const pendingIds=[...new Set([...present.map(row=>row.id),...posted.map(row=>row.inventoryItemId)])];
  if(pendingIds.length)await flushProfessionalWarehouseCosts(tx,tenantId,pendingIds,Math.min(pendingIds.length,1200));
  const [events,movements,workplace,settlement,payments,salesMovements]=await Promise.all([
    tx.recordEvent.findMany({
      where:{tenantId,recordId},orderBy:[{position:'asc'},{createdAt:'asc'},{id:'asc'}],select:{data:true},
    }),
    tx.inventoryMovement.findMany({
      where:{tenantId,sourceId:recordId,sourceType:'record-consumption'},
      orderBy:[{occurredAt:'asc'},{createdAt:'asc'},{id:'asc'}],
      select:{movementId:true,kind:true,procedureKey:true,occurredAt:true,
        lines:{where:{tenantId,item:{tenantId}},orderBy:[{position:'asc'},{id:'asc'}],
          select:{lineId:true,storageLocationId:true,direction:true,quantity:true,unitCost:true,costKnown:true,amount:true,
            item:{select:{itemId:true}}}},
      },
    }),
    workplaceKey?tx.workplace.findUnique({
      where:{tenantId_key:{tenantId,key:workplaceKey}},select:{timeZone:true},
    }):null,
    tx.financeSettlement.findUnique({
      where:{tenantId_sourceType_sourceId:source},select:{data:true},
    }),
    tx.financeOperation.findMany({
      where:{...source,status:'completed',kind:{in:['payment','refund']}},
      orderBy:{operationId:'asc'},select:{kind:true,data:true},
    }),
    tx.inventoryMovement.findMany({where:{tenantId,sourceType:'record-sale',sourceId:recordId},
      orderBy:{movementId:'asc'},select:{movementId:true,lines:{where:{tenantId,item:{tenantId}},orderBy:[{position:'asc'},{id:'asc'}],
        select:{lineId:true,quantity:true,direction:true,containerDelta:true,item:{select:{itemId:true}}}}}}),
  ]);
  const savedIds=arr(record.consumableTemplates).flatMap(template=>arr(obj(template).groups)
    .flatMap(group=>arr(obj(group).items).map(item=>text(obj(item).itemId))));
  const itemIds=[...new Set([...requestedIds,...savedIds,...movements.flatMap(m=>m.lines.map(l=>l.item.itemId)),...salesMovements.flatMap(m=>m.lines.map(l=>l.item.itemId))])]
    .filter(Boolean).sort();
  const purchaseSource={
    referencePrice:true,primaryOfferId:true,
    supplierOffers:{where:{tenantId,isActive:true},orderBy:{offerId:'asc' as const},
      select:{offerId:true,listPrice:true,discountPercent:true,actualPrice:true,agreementPriced:true}},
  } as const;
  const items=itemIds.length?await tx.inventoryItem.findMany({
    where:{tenantId,itemId:{in:itemIds}},orderBy:{itemId:'asc'},
    select:{itemId:true,name:true,unit:true,receiptUnit:true,consumeUnit:true,nominalQuantity:true,nominalUnit:true,
      grossWeight:true,tareWeight:true,packageQuantity:true,conversionRules:true,containerMode:true,
      archivedAt:true,canConsume:true,lastPurchasePrice:true,updatedAt:true,...purchaseSource,
      unitCostPeriods:{where:{tenantId},orderBy:{effectiveFrom:'asc'},
        select:{effectiveFrom:true,unitCost:true,catalogId:true}},
    },
  }):[];
  const procedureIds=new Set(arr(record.procedures).map(p=>text(obj(p).id)).filter(Boolean));
  const operational=procedureIds.size?await tx.businessOperationalState.findUnique({where:{tenantId},select:{data:true}}):null;
  const previousNorms=arr(record.consumptionGroupExpenses);
  const procedureGroupNorms=arr(obj(operational?.data).procedures)
    .map(obj).filter(p=>procedureIds.has(text(p.id)))
    .map(p=>({procedureId:text(p.id),norms:arr(p.consumableGroupNorms).map(obj)
      .map(n=>({groupId:text(n.groupId),quantity:n.quantity,unit:text(n.unit)}))}))
    .filter(p=>p.norms.length||previousNorms.some(n=>text(obj(n).procedureId)===p.procedureId));
  for (const id of procedureIds) if (!procedureGroupNorms.some(p=>p.procedureId===id)
    &&previousNorms.some(n=>text(obj(n).procedureId)===id)) procedureGroupNorms.push({procedureId:id,norms:[]});
  const groupIds=[...new Set([...procedureGroupNorms.flatMap(p=>p.norms.map(n=>n.groupId)),...previousNorms.map(n=>text(obj(n).groupId))])].filter(Boolean).sort();
  const consumptionGroups=groupIds.length?await tx.inventoryConsumptionGroup.findMany({
    where:{tenantId,groupId:{in:groupIds}},orderBy:{groupId:'asc'},
    select:{groupId:true,name:true,unit:true,itemIds:true,archivedAt:true},
  }):[];
  const memberIds=[...new Set(consumptionGroups.filter(g=>!g.archivedAt)
    .flatMap(g=>arr(g.itemIds).map(text)))].filter(Boolean).sort();
  const memberItems=memberIds.length?await tx.inventoryItem.findMany({
    where:{tenantId,itemId:{in:memberIds},archivedAt:null},orderBy:{itemId:'asc'},
    select:{id:true,itemId:true,unit:true,receiptUnit:true,consumeUnit:true,nominalQuantity:true,nominalUnit:true,
      grossWeight:true,tareWeight:true,packageQuantity:true,conversionRules:true,...purchaseSource,
      unitCostPeriods:{where:{tenantId},orderBy:{effectiveFrom:'asc'},select:{effectiveFrom:true,unitCost:true}},
    },
  }):[];
  const visitDay=text(record.date).slice(0,10),timeZone=workplace?.timeZone||'Europe/Moscow';
  // This is a read of movements already committed, not a second balance
  // ledger or a guessed allocation to individual stock items.
  const quantityRows=memberItems.length&&/^\d{4}-\d{2}-\d{2}$/.test(visitDay)
    ?await tx.$queryRaw<Array<{id:string,balance:unknown}>>`
        SELECT l."inventoryItemId" AS id,
          sum(CASE WHEN l.direction='OUT' THEN -l.quantity ELSE l.quantity END) AS balance
        FROM "InventoryMovementLine" l JOIN "InventoryMovement" m
          ON m.id=l."inventoryMovementId" AND m."tenantId"=l."tenantId"
        WHERE l."tenantId"=${tenantId} AND l."inventoryItemId" IN (${Prisma.join(memberItems.map(i=>i.id))})
          AND m."occurredAt" < ((${visitDay}::date+1)::timestamp AT TIME ZONE ${timeZone})
        GROUP BY l."inventoryItemId" ORDER BY l."inventoryItemId"
      `: [];
  const groupBalances=new Map(quantityRows.map(row=>[row.id,row.balance]));
  const consumptionGroupStock=memberItems.map(({id,...item})=>({...item,balance:groupBalances.get(id)??0}));
  const payload={
    record:{id:recordId,date:record.date,from:record.from,workplaceId:workplaceKey,
      historicalVisit:record.historicalVisit,historicalAction:record.historicalAction,
      procedures:arr(record.procedures).map(p=>({id:obj(p).id})),
      personKey:text(obj(record.person).key)||text(obj(record.person).id),
      consumableTemplates:arr(record.consumableTemplates),consumablesPosted:record.consumablesPosted===true,
      consumablesNote:typeof record.consumablesNote==='string'?record.consumablesNote:'',
      consumptionGroupExpenses:previousNorms},
    procedureGroupNorms,consumptionGroups,consumptionGroupStock,
    events:events.map(event=>event.data),timeZone:workplace?.timeZone??null,items,movements,salesMovements,
    settlement:settlement?{planTotal:obj(settlement.data).planTotal}:null,
    payments:payments.map(p=>({kind:p.kind,serviceAmount:obj(p.data).serviceAmount})),
  };
  return {...payload,stockVersion:createHash('sha256').update(JSON.stringify([row.updatedAt,payload])).digest('hex')};
}
