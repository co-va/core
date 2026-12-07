import type { Prisma } from '@prisma/client';

export async function setRecordHistoryActorInTx(tx:Prisma.TransactionClient,actor:{platformAccountId:string;role:string}){
  await tx.$queryRaw`SELECT set_config('co_va.history_actor_id', ${String(actor.platformAccountId??'').trim()}, true)`;
  await tx.$queryRaw`SELECT set_config('co_va.history_actor_role', ${String(actor.role??'').trim()}, true)`;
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
