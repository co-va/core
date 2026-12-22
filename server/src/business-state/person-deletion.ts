import { lockTenantUEIInTx } from './uei-lock';
import { ConflictException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { resolvePersonalAccountIdentity } from '../loyalty/personal-account-state';
import { deleteRecordRowsInTx } from './record-deletion-storage';

type Db = Prisma.TransactionClient;
const object = (value: unknown): Record<string, any> =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, any> : {};
const text = (value: unknown) => String(value ?? '').trim();
const list = (value: unknown): unknown[] => Array.isArray(value) ? value : [];
const unique = (values: string[]) => [...new Set(values.filter(Boolean))];
const accountsOf = (value: unknown) => {
  const data = object(value);
  return unique([text(data.accountId), ...list(data.accounts).map(text)]);
};
const personOf = (value: unknown) => {
  const data = object(value), person = object(data.person);
  return text(person.key || person.personKey || data.personKey || person.id);
};

/** Only the confirmed contact command may call this. Never use a contact-list diff as consent. */
export async function deletePersonChainInTx(
  tx: Db, tenantId: string, key: string, releaseStock: (recordId: string) => Promise<void>,
) {
  await lockTenantUEIInTx(tx, tenantId);
  const person = await tx.person.findUnique({ where: { tenantId_key: { tenantId, key } } });
  if (!person) return { deleted: 0 };
  const tenant = { tenantId };
  const identity = await resolvePersonalAccountIdentity(tx, tenantId, key);
  // UEI is the explicit identity link. Never widen by phone, display name, amount, or dates.
  const keys = unique([key, identity.primaryKey, ...identity.memberKeys]);
  const keySet = new Set(keys);
  const relatedPeople = await tx.person.findMany({ where: tenant, select: { key: true, data: true } });
  const retainedAccounts = new Set(relatedPeople.filter(item => !keySet.has(item.key)).flatMap(item => accountsOf(item.data)));
  const accountIds = unique(relatedPeople.filter(item => keySet.has(item.key)).flatMap(item => accountsOf(item.data)))
    .filter(id => !retainedAccounts.has(id));
  const historical = await tx.$queryRaw<Array<{recordId:string}>>`
    SELECT DISTINCT "recordId" FROM "BusinessHistoryEvent"
    WHERE "tenantId"=${tenantId} AND "entityType"='record'
      AND "personKey" IN (${Prisma.join(keys)}) AND "recordId" <> ''
  `;
  const visits = await tx.record.findMany({ where: tenant, select: { recordId: true, data: true } });
  const ownedVisits = visits.filter(item => {
    const owner = personOf(item.data);
    return owner ? keySet.has(owner) : accountsOf(item.data).some(id => accountIds.includes(id));
  });
  const retainedVisits = new Set(visits.filter(item => !ownedVisits.includes(item)).map(item => item.recordId));
  const recordIds = unique([...ownedVisits.map(item => item.recordId),
    ...historical.filter(item => !retainedVisits.has(item.recordId)).map(item => item.recordId)]);
  const recordSet = new Set(recordIds);
  const deposits = await tx.loyaltyDepositInstance.findMany({
    where: { ...tenant, personKey: { in: keys } }, select: { depositId: true },
  });
  const depositIds = deposits.map(item => item.depositId), depositSet = new Set(depositIds);

  const operations = await tx.financeOperation.findMany({ where: tenant, select: {
    operationId: true, originalOperationId: true, sourceType: true, sourceId: true, linkedRecordId: true, data: true,
  } });
  const operationIds = new Set<string>();
  for (const op of operations) {
    const owner = personOf(op.data);
    const directlyOwned = (op.sourceType === 'record' && recordSet.has(op.sourceId))
      || (op.sourceType === 'deposit' && depositSet.has(op.sourceId))
      || (op.sourceType === 'personal-account' && keySet.has(op.sourceId));
    if (directlyOwned && owner && !keySet.has(owner)) {
      throw new ConflictException('Связанные платежи принадлежат разным клиентам. Удаление не выполнено.');
    }
    if (directlyOwned || keySet.has(owner)) operationIds.add(op.operationId);
  }
  for (let changed = true; changed;) {
    changed = false;
    for (const op of operations) {
      if (!operationIds.has(op.operationId) && operationIds.has(op.originalOperationId)) {
        const owner = personOf(op.data);
        if (owner && !keySet.has(owner)) throw new ConflictException('Связанный возврат принадлежит другому клиенту. Удаление не выполнено.');
        operationIds.add(op.operationId);
        changed = true;
      }
    }
  }
  for (const op of operations) {
    const data = object(op.data);
    const referencesDeposit = [object(data.priceCondition).depositId, object(data.depositDiscount).depositId,
      ...list(data.depositAllocations).map(value => object(value).depositId ?? object(value).sourceId ?? object(value).id)]
      .some(value => depositSet.has(text(value)));
    const referencesVisit = recordSet.has(op.linkedRecordId) || recordSet.has(text(object(data.receiptCredit).recordId));
    if (!operationIds.has(op.operationId) && (referencesDeposit || referencesVisit)) {
      throw new ConflictException('Есть платёж вне цепочки клиента, связанный с его визитом или депозитом. Удаление не выполнено.');
    }
  }

  for (const visit of ownedVisits) await releaseStock(visit.recordId);
  for (const recordId of recordIds) await deleteRecordRowsInTx(tx, tenantId, recordId);
  if (operationIds.size) await tx.financeOperation.deleteMany({ where: { ...tenant, operationId: { in: [...operationIds] } } });
  await tx.financeSettlement.deleteMany({ where: { ...tenant, sourceType: 'personal-account', sourceId: { in: keys } } });
  if (depositIds.length) {
    await tx.financeSettlement.deleteMany({ where: { ...tenant, sourceType: 'deposit', sourceId: { in: depositIds } } });
    await tx.loyaltyDepositInstance.deleteMany({ where: { ...tenant, depositId: { in: depositIds } } });
  }
  await tx.$executeRaw`DELETE FROM "LoyaltyPersonalAccountDebt" WHERE "tenantId"=${tenantId} AND "personKey" IN (${Prisma.join(keys)})`;
  await tx.$executeRaw`DELETE FROM "LoyaltyPersonalAccountMovement" WHERE "tenantId"=${tenantId} AND "personKey" IN (${Prisma.join(keys)})`;
  await tx.$executeRaw`DELETE FROM "LoyaltyPersonalAccount" WHERE "tenantId"=${tenantId} AND "personKey" IN (${Prisma.join(keys)})`;

  if (recordIds.length) {
    await tx.accountJournalHiddenRecord.deleteMany({ where: { ...tenant, recordId: { in: recordIds } } });
    await tx.bookingRequest.deleteMany({ where: { ...tenant, importedRecordId: { in: recordIds } } });
    await tx.$executeRaw`DELETE FROM "Notification" WHERE "tenantId"=${tenantId} AND "entityType"='record'
      AND "entityId" IN (${Prisma.join(recordIds)})`;
  }
  if (accountIds.length) {
    // The account IDs here exclude any still-linked retained person. Remove
    // service history/future jobs for that exact account in this tenant only.
    await tx.$executeRaw`DELETE FROM "Notification" n WHERE n."tenantId"=${tenantId}
      AND COALESCE(n."accountId",notification_legacy_account_id(n."tenantId",n.id,n."personPhone",n."createdAt"))
        IN (${Prisma.join(accountIds)})`;
    await tx.$executeRaw`DELETE FROM "NotificationDelayedEventOutbox" WHERE "tenantId"=${tenantId}
      AND "accountId" IN (${Prisma.join(accountIds)})`;
    await tx.bookingRequest.deleteMany({ where: { ...tenant, accountId: { in: accountIds }, importedRecordId: '' } });
    await tx.contactNotificationOptOut.deleteMany({ where: { ...tenant, accountId: { in: accountIds } } });
    await tx.accountTenantLink.deleteMany({ where: { ...tenant, accountId: { in: accountIds } } });
  }
  await tx.note.deleteMany({ where: { ...tenant, targetType: 'person', targetId: { in: keys } } });
  await tx.contactImportRow.deleteMany({ where: { ...tenant, personKey: { in: keys } } });
  // An old import fact must not recreate this customer or expose its source data.
  await tx.dataTransferFact.deleteMany({ where: { ...tenant, OR: [
    { domain: 'people', targetId: { in: keys } },
    { domain: 'records', targetId: { in: recordIds } },
    { domain: 'deposits', targetId: { in: depositIds } },
    { domain: { in: ['payments', 'finance', 'accounts'] }, targetId: { in: [...operationIds] } },
  ] } });
  await tx.$executeRaw`DELETE FROM "Notification" WHERE "tenantId"=${tenantId} AND "entityType"='person'
    AND "entityId" IN (${Prisma.join(keys)})`;

  const uei = await tx.ueiState.findUnique({ where: tenant });
  if (uei) {
    const data = object(uei.data), relations = object(data.relations), entities = object(data.entities);
    const refs = new Set(keys.map(id => 'person:' + id));
    for (const ref of refs) delete relations[ref];
    for (const [code, raw] of Object.entries(entities)) {
      const entry = object(raw), owner = object(entry.owner), members = list(entry.members);
      const history = list(entry.history);
      const relatedEntry = members.some(ref => refs.has(text(ref))) || refs.has(text(owner.type)+':'+text(owner.id));
      const nextHistory = history.filter(value => !refs.has(text(object(value).key)) &&
        !refs.has(text(object(value).type)+':'+text(object(value).id)));
      if (!relatedEntry && nextHistory.length === history.length) continue;
      entry.history = nextHistory;
      entry.members = members.filter(ref => !refs.has(text(ref)));
      if (refs.has(text(owner.type)+':'+text(owner.id))) {
        const next = text(entry.members[0]), separator = next.indexOf(':');
        entry.owner = separator > 0 ? {type:next.slice(0,separator),id:next.slice(separator+1)} : null;
      }
      if (!entry.members.length && !entry.owner) delete entities[code];
    }
    data.revoked = list(data.revoked).filter(value => !refs.has(text(object(value).key)));
    data.entities = entities;
    data.relations = relations;
    await tx.ueiState.update({ where: tenant, data: { data: data as Prisma.InputJsonValue } });
  }
  const gone = await tx.person.deleteMany({ where: { ...tenant, key: { in: keys } } });
  // This is the full client chain, not the single-record action that keeps a deletion notification.
  await tx.$executeRaw`DELETE FROM "BusinessHistoryEvent" WHERE "tenantId"=${tenantId} AND (
    "personKey" IN (${Prisma.join(keys)})
    OR ("entityType"='person' AND "entityId" IN (${Prisma.join(keys)}))
    ${recordIds.length ? Prisma.sql`OR "recordId" IN (${Prisma.join(recordIds)})` : Prisma.empty}
    ${operationIds.size ? Prisma.sql`OR "financeOperationId" IN (${Prisma.join([...operationIds])})` : Prisma.empty}
    ${depositIds.length ? Prisma.sql`OR ("entityType"='deposit' AND "entityId" IN (${Prisma.join(depositIds)}))` : Prisma.empty}
  )`;
  return { deleted: gone.count, records: ownedVisits.length, deposits: depositIds.length };
}
