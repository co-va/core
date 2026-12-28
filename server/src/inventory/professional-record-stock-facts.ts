import {flushProfessionalWarehouseCosts} from './professional-warehouse-cost-storage';
import { createHash } from 'node:crypto';
import type { Prisma } from '@prisma/client';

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
  const items=itemIds.length?await tx.inventoryItem.findMany({
    where:{tenantId,itemId:{in:itemIds}},orderBy:{itemId:'asc'},
    select:{itemId:true,name:true,unit:true,receiptUnit:true,consumeUnit:true,nominalQuantity:true,nominalUnit:true,
      grossWeight:true,tareWeight:true,packageQuantity:true,conversionRules:true,containerMode:true,
      archivedAt:true,canConsume:true,lastPurchasePrice:true,updatedAt:true,
      unitCostPeriods:{where:{tenantId},orderBy:{effectiveFrom:'asc'},
        select:{effectiveFrom:true,unitCost:true,catalogId:true}},
    },
  }):[];
  const payload={
    record:{id:recordId,date:record.date,from:record.from,workplaceId:workplaceKey,
      historicalVisit:record.historicalVisit,historicalAction:record.historicalAction,
      procedures:[...arr(record.procedures),...arr(record.historicalProcedures)].map(p=>({id:obj(p).id})),
      historicalProcedureIds:arr(record.historicalProcedures).map(p=>text(obj(p).id)),
      personKey:text(obj(record.person).key)||text(obj(record.person).id),
      consumableTemplates:arr(record.consumableTemplates),consumptionGroupExpenses:arr(record.consumptionGroupExpenses),consumablesPosted:record.consumablesPosted===true,
      consumablesNote:typeof record.consumablesNote==='string'?record.consumablesNote:''},
    events:events.map(event=>event.data),timeZone:workplace?.timeZone??null,items,movements,salesMovements,
    settlement:settlement?{planTotal:obj(settlement.data).planTotal}:null,
    payments:payments.map(p=>({kind:p.kind,serviceAmount:obj(p.data).serviceAmount})),
  };
  return {...payload,stockVersion:createHash('sha256').update(JSON.stringify([row.updatedAt,payload])).digest('hex')};
}
