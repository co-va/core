import {BadRequestException,ConflictException} from '@nestjs/common';
import {normalizedDepositAllocations,restoreDepositAllocations,assertDepositDiscountRefundAllowed} from '../loyalty/deposit-state';
import {deleteRecordPersonalAccountMovementsInTx,resolvePersonalAccountIdentity} from '../loyalty/personal-account-state';
import type { Prisma } from '@prisma/client';

export async function setRecordHistoryActorInTx(tx:Prisma.TransactionClient,actor:{platformAccountId:string;role:string}){
  await tx.$queryRaw`SELECT set_config('co_va.history_actor_id', ${String(actor.platformAccountId??'').trim()}, true)`;
  await tx.$queryRaw`SELECT set_config('co_va.history_actor_role', ${String(actor.role??'').trim()}, true)`;
}

const object=(value:unknown):Record<string,any>=>value&&typeof value==='object'&&!Array.isArray(value)?value as Record<string,any>:{};
const text=(value:unknown)=>String(value??'').trim();
const cents=(value:number)=>Math.round(value*100);
const personKey=(value:unknown)=>{const p=object(value);return text(p.key||p.personKey||p.id);};

/** The ordinary single-record command removes exactly its accounting facts.
 * Program funding transferred out of the visit is independent real money;
 * never delete it or repay it as if it were a service payment. */
export async function restoreRecordMoneyInTx(tx:Prisma.TransactionClient,tenantId:string,recordId:string,recordData:unknown) {
  await tx.$queryRaw`SELECT id FROM "FinanceOperation" WHERE "tenantId"=${tenantId}
    AND (("sourceType"='record' AND "sourceId"=${recordId}) OR "linkedRecordId"=${recordId})
    ORDER BY "operationId" FOR UPDATE`;
  const operations=await tx.financeOperation.findMany({where:{tenantId,sourceType:'record',sourceId:recordId}});
  const directIds=operations.map(row=>row.operationId);
  if(directIds.length) {
    const external=await tx.financeOperation.findFirst({where:{tenantId,originalOperationId:{in:directIds},
      NOT:{sourceType:'record',sourceId:recordId}}});
    if(external)throw new ConflictException('Связанный возврат относится к другому источнику. Удаление не выполнено.');
  }
  const personKeys=new Set<string>(),depositIds=new Set<string>();
  const recordPerson=personKey(object(recordData).person);if(recordPerson)personKeys.add(recordPerson);
  const linked=await tx.financeOperation.findMany({where:{tenantId,linkedRecordId:recordId}});
  for(const row of linked) {
    if(row.sourceType==='record'&&row.sourceId===recordId)continue;
    const data=object(row.data),credit=object(data.receiptCredit);
    if((row.kind!=='deposit-funding'&&row.kind!=='personal-account-funding')||text(credit.recordId)!==recordId)
      throw new ConflictException('Связанный платёж относится к другому источнику. Удаление не выполнено.');
    // Preserve the actual reassigned funding and its immutable authorization
    // metadata, but detach the now permanently removed live visit link.
    await tx.financeOperation.update({where:{id:row.id},data:{linkedRecordId:''}});
    if(row.kind==='deposit-funding')depositIds.add(row.sourceId);
    const owner=personKey(data.person)||text(data.personKey);if(owner)personKeys.add(owner);
  }
  const totals=new Map<string,{name:string;principal:number;benefit:number;amount:number;personKeys:Set<string>}>();
  for(const op of operations) {
    const data=object(op.data),owner=personKey(data.person)||recordPerson;
    if(owner)personKeys.add(owner);
    const condition=object(data.priceCondition),discount=object(data.depositDiscount);
    const discountId=text(discount.depositId||condition.depositId);
    if(discountId)depositIds.add(discountId);
    if(op.status!=='completed'||(op.kind!=='payment'&&op.kind!=='refund'))continue;
    if(op.kind==='refund'&&op.originalOperationId&&!directIds.includes(op.originalOperationId))
      throw new ConflictException('Связанный возврат относится к другому источнику. Удаление не выполнено.');
    if(op.kind==='payment'&&discountId)await assertDepositDiscountRefundAllowed(tx,tenantId,data);
    const sign=op.kind==='payment'?1:-1;
    for(const allocation of normalizedDepositAllocations(data.depositAllocations)){
      depositIds.add(allocation.depositId);
      const total=totals.get(allocation.depositId)||{name:allocation.name,principal:0,benefit:0,amount:0,personKeys:new Set<string>()};
      total.principal+=sign*cents(allocation.principalAmount);
      total.benefit+=sign*cents(allocation.benefitAmount);
      total.amount+=sign*cents(allocation.amount);
      if(owner)total.personKeys.add(owner);
      totals.set(allocation.depositId,total);
    }
  }
  for(const id of [...totals.keys()].sort()){
    const total=totals.get(id)!;
    if(total.principal<0||total.benefit<0||total.amount<0||total.principal+total.benefit!==total.amount)
      throw new ConflictException('Движения депозита не совпадают с оплатой и возвратами. Удаление не выполнено.');
    if(!total.amount)continue;
    await tx.$queryRaw`SELECT id FROM "LoyaltyDepositInstance" WHERE "tenantId"=${tenantId} AND "depositId"=${id} FOR UPDATE`;
    const deposit=await tx.loyaltyDepositInstance.findUnique({where:{tenantId_depositId:{tenantId,depositId:id}}});
    if(!deposit)throw new BadRequestException('Депозит для возврата не найден');
    for(const owner of total.personKeys) {
      if(owner===deposit.personKey)continue;
      const identity=await resolvePersonalAccountIdentity(tx,tenantId,owner);
      if(![identity.primaryKey,...identity.memberKeys].includes(deposit.personKey))
        throw new ConflictException('Связанный депозит принадлежит другому клиенту. Удаление не выполнено.');
    }
    personKeys.add(deposit.personKey);
    await restoreDepositAllocations(tx,tenantId,[{depositId:id,name:total.name,amount:total.amount/100,
      principalAmount:total.principal/100,benefitAmount:total.benefit/100}],new Date());
  }
  for(const key of await deleteRecordPersonalAccountMovementsInTx(tx,tenantId,recordId))personKeys.add(key);
  // Active dependants must not survive the removed source. Preserve actual
  // historical notification/delivery facts and the immutable deletion audit.
  await tx.accountJournalHiddenRecord.deleteMany({where:{tenantId,recordId}});
  await tx.bookingRequest.deleteMany({where:{tenantId,importedRecordId:recordId}});
  await tx.dataTransferFact.deleteMany({where:{tenantId,OR:[{domain:'records',targetId:recordId},
    {domain:{in:['payments','finance','accounts']},targetId:{in:directIds}}]}});
  await tx.$executeRaw`DELETE FROM "AccountPersonalRecordReminder" WHERE "tenantId"=${tenantId} AND "recordId"=${recordId}`;
  await tx.$executeRaw`UPDATE "NotificationDelayedEventOutbox" SET "status"='SKIPPED',"lastError"='SOURCE_DELETED',
    "payload"='{}'::jsonb,"lockedUntil"=NULL,"updatedAt"=CURRENT_TIMESTAMP,"nextAttemptAt"=CURRENT_TIMESTAMP
    WHERE "tenantId"=${tenantId} AND "status" IN ('PENDING','RETRY') AND (
      ("entityType"='record' AND "entityId"=${recordId} AND "eventType"<>'booking.deleted')
      OR ("entityType"='finance-operation' AND "entityId"=ANY(${directIds}::text[])))`;
  await tx.$executeRaw`UPDATE "NotificationDelivery" d SET "status"='skipped',"error"='SOURCE_DELETED'
    FROM "Notification" n WHERE d."tenantId"=${tenantId} AND n."tenantId"=d."tenantId" AND n.id=d."notificationId"
      AND d."status"='created' AND d."channel" IN ('EMAIL','PUSH','TELEGRAM') AND (
      (n."entityType"='record' AND n."entityId"=${recordId} AND n."type"<>'booking.deleted')
      OR (n."entityType"='finance-operation' AND n."entityId"=ANY(${directIds}::text[])))`;
  return {affectedPersonKeys:[...personKeys].sort(),affectedDepositIds:[...depositIds].sort()};
}

/** Row deletion shared by both API entries. Stock must already have been
 * restored in the same transaction. The database writes the existing audit. */
export async function deleteRecordRowsInTx(tx:Prisma.TransactionClient,tenantId:string,recordId:string){
  const finance=await tx.financeOperation.deleteMany({where:{tenantId,sourceType:'record',sourceId:recordId}});
  const settlements=await tx.financeSettlement.deleteMany({where:{tenantId,sourceType:'record',sourceId:recordId}});
  const events=await tx.recordEvent.deleteMany({where:{tenantId,recordId}});
  const record=await tx.record.deleteMany({where:{tenantId,recordId}});
  return {deleted:record.count,deletedEvents:events.count,deletedFinanceOperations:finance.count,deletedSettlements:settlements.count};
}
