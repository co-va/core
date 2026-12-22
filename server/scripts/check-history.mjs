import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
const require = createRequire(import.meta.url);
const { PrismaClient } = require('@prisma/client');
const { deletePersonChainInTx } = require('../dist/business-state/person-deletion.js');
const { deleteRecordRowsInTx } = require('../dist/business-state/record-deletion-storage.js');
const { HistoryService } = require('../dist/history/history.service.js');
const { HistoryMembershipGuard } = require('../dist/history/history-membership.guard.js');

const prisma = new PrismaClient();
const id = randomUUID();
const tenantId = `history-tenant-${id}`;
const accountId = `history-account-${id}`;
const professionalId = `history-professional-${id}`;
const peerId = `history-peer-${id}`;
const revokedId = `history-revoked-${id}`;
const rollback = new Error('history-smoke-rolled-back');
try {
  try {
    await prisma.$transaction(async tx => {
      await tx.tenant.create({ data: { id: tenantId, name: 'Isolated History smoke' } });
      await tx.account.create({ data: {
        id: accountId, email: `history-${id}@example.invalid`,
        passwordHash: 'never-store-this-secret-in-history',
      } });

      for (const [platformAccountId, suffix] of [
        [professionalId,'owner'],[peerId,'peer'],[revokedId,'revoked'],
      ]) {
        await tx.platformAccount.create({ data: {
          id: platformAccountId, email: `history-${suffix}-${id}@example.invalid`,
          passwordHash: 'test-only',
        } });
      }
      await tx.membership.create({ data: {
        tenantId, platformAccountId: professionalId,
      } });
      await tx.membership.create({ data: {
        tenantId, platformAccountId: peerId,
      } });
      const profile = await tx.profile.create({ data: {
        tenantId, platformAccountId: professionalId,
        phones: [], emails: [], telegrams: [], customProfessions: [],
      } });
      await tx.profile.create({ data: {
        tenantId, platformAccountId: peerId,
        phones: [], emails: [], telegrams: [], customProfessions: [],
      } });
      await tx.person.create({ data: {
        tenantId, key: `history-person-${id}`, data: { name: 'History person' },
      } });
      await tx.$queryRaw`
        SELECT set_config('co_va.history_actor_id', ${professionalId}, true) AS actor,
               set_config('co_va.history_reason', 'owner-edited-person', true) AS reason,
               set_config('co_va.history_correlation_id', ${id}, true) AS correlation
      `;
      await tx.person.update({
        where: { tenantId_key: {tenantId, key: `history-person-${id}`} },
        data: { data: { name: 'Edited person' } },
      });
      const actorFacts = await tx.$queryRaw`
        SELECT "data" FROM "BusinessHistoryEvent"
        WHERE "tenantId"=${tenantId} AND "entityType"='person'
          AND "eventType"='update'
      `;
      assert.equal(actorFacts.length, 1, 'all original person triggers share the canonical writer');
      assert.equal(actorFacts[0].data.actor.platformAccountId, professionalId);
      assert.equal(actorFacts[0].data.reason, 'owner-edited-person');
      assert.equal(actorFacts[0].data.correlationId, id);

      await tx.ueiState.create({ data: {
        tenantId, data: {entities: {},relations: {}},
      } });
      const ueiFacts = await tx.$queryRaw`
        SELECT "data" FROM "BusinessHistoryEvent"
        WHERE "tenantId"=${tenantId} AND "entityType"='uei'
      `;
      assert.equal(ueiFacts.length, 1);
      assert.equal(ueiFacts[0].data.actor.platformAccountId, professionalId);

      await tx.accountJournalHiddenRecord.create({ data: {
        accountId, tenantId, recordId: `referenced-record-${id}`,
      } });
      const dismissalFacts = await tx.$queryRaw`
        SELECT "data","relations" FROM "AccountHistoryEvent"
        WHERE "accountId"=${accountId} AND "entityType"='record-dismissal'
      `;
      assert.equal(dismissalFacts.length, 1, 'User Record dismissal is a private reference');
      assert.equal(dismissalFacts[0].relations.referenceOnly, true);
      assert.equal(dismissalFacts[0].data.after.hidden, true);

      await tx.event.create({ data: {
        id: `tenant-event-${id}`, tenantId, ownerType: 'tenant', ownerId: tenantId,
        date: '2026-11-06', from: '12:00', to: '13:00', title: 'Tenant event',
      } });
      await tx.note.create({ data: {
        id: `tenant-note-${id}`, tenantId, ownerType: 'profile', ownerId: profile.id,
        date: '2026-11-06', title: 'Tenant note',
      } });
      await tx.event.create({ data: {
        id: `account-event-${id}`, tenantId: null, ownerType: 'account', ownerId: accountId,
        date: '2026-11-06', from: '14:00', to: '15:00', title: 'Account event',
      } });
      await tx.note.create({ data: {
        id: `account-note-${id}`, tenantId: null, ownerType: 'account', ownerId: accountId,
        date: '2026-11-06', title: 'Account note',
      } });

      // Technical login facts belong to PlatformActivityEvent only.
      await tx.platformActivityEvent.create({ data: {
        tenantId: null,
        subjectAccountId: accountId,
        platformAccountId: null,
        eventType: 'AUTH_LOGIN_SUCCEEDED',
        metadata: { scope: 'platform', entityType: 'authentication', result: 'success' },
      } });
      await tx.platformActivityEvent.create({ data: {
        tenantId: null,
        subjectAccountId: null,
        eventType: 'AUTH_LOGIN_DENIED',
        metadata: { scope: 'platform', entityType: 'authentication', result: 'denied' },
      } });
      const loginFacts = await tx.platformActivityEvent.findMany({
        where: { subjectAccountId: accountId },
      });
      assert.equal(loginFacts.length, 1, 'known User login has one platform-owned fact');

      const tenantEvents = await tx.$queryRaw`
        SELECT "entityType" FROM "BusinessHistoryEvent"
        WHERE "tenantId"=${tenantId} AND "entityType" IN ('event','note')
      `;
      const accountEvents = await tx.$queryRaw`
        SELECT "entityType" FROM "AccountHistoryEvent" WHERE "accountId"=${accountId}
      `;
      assert.equal(tenantEvents.length, 2, 'tenant events and notes stay in tenant History');
      assert.equal(accountEvents.length, 4, 'account signup, event, note and dismissal stay in account History');
      assert.ok(tenantEvents.some(v => v.entityType === 'event'));
      assert.ok(tenantEvents.some(v => v.entityType === 'note'));
      assert.ok(accountEvents.some(v => v.entityType === 'account'));
      assert.ok(accountEvents.some(v => v.entityType === 'event'));
      assert.ok(accountEvents.some(v => v.entityType === 'note'));
      assert.ok(accountEvents.some(v => v.entityType === 'record-dismissal'));

      const history = new HistoryService(tx);
      const visible = await history.list(tenantId, { entityType: 'note' }, professionalId);
      const hidden = await history.list(tenantId, { entityType: 'note' }, peerId);
      assert.equal(visible.length, 1, 'own Profile can see its Note History');
      assert.equal(hidden.length, 0, 'other Professional cannot read a profile Note');
      const future = new Date(Date.now() + 60000).toISOString();
      assert.ok(await history.asOf(tenantId, 'note', `tenant-note-${id}`, future, professionalId));
      assert.equal(await history.asOf(tenantId, 'note', `tenant-note-${id}`, future, peerId), null);

      const guard = new HistoryMembershipGuard(tx);
      const contextFor = platformAccountId => ({
        switchToHttp: () => ({ getRequest: () => ({
          auth: { platformAccountId, tenantId },
        }) }),
      });
      assert.equal(await guard.canActivate(contextFor(professionalId)), true);
      assert.equal(await guard.canActivate(contextFor(peerId)), true);
      await assert.rejects(
        () => guard.canActivate(contextFor(revokedId)),
        /Нет доступа к истории пространства/,
      );

      const userHistory = await history.listAccount(accountId);
      assert.ok(userHistory.some(fact => fact.scope === 'platform' && fact.entityType === 'authentication'));
      assert.ok(userHistory.some(fact => fact.scope === 'account' && fact.entityType === 'note'));
      assert.equal((await history.listAccount('another-account')).length, 0);

      await tx.event.delete({ where: { id: `tenant-event-${id}` } });
      await tx.note.delete({ where: { id: `account-note-${id}` } });
      const deletedTenant = await tx.$queryRaw`
        SELECT "data" FROM "BusinessHistoryEvent"
        WHERE "tenantId"=${tenantId} AND "entityType"='event' AND "eventType"='delete'
      `;
      const deletedAccount = await tx.$queryRaw`
        SELECT "data" FROM "AccountHistoryEvent"
        WHERE "accountId"=${accountId} AND "entityType"='note' AND "eventType"='delete'
      `;
      assert.equal(deletedTenant.length, 1, 'tenant deleted event retains audit snapshot');
      assert.equal(deletedAccount.length, 1, 'account deleted note retains audit snapshot');
      assert.equal(deletedTenant[0].data.deleted.title, 'Tenant event');
      assert.equal(deletedAccount[0].data.deleted.title, 'Account note');

      await tx.accountJournalHiddenRecord.delete({
        where: { accountId_tenantId_recordId: {
          accountId, tenantId, recordId: `referenced-record-${id}`,
        } },
      });
      const unhidden = await tx.$queryRaw`
        SELECT "data" FROM "AccountHistoryEvent"
        WHERE "accountId"=${accountId} AND "entityType"='record-dismissal' AND "eventType"='unhide'
      `;
      assert.equal(unhidden.length, 1, 'unhide is independently audited without deleting history');
      assert.equal(unhidden[0].data.after.hidden, false);

      const leak = await tx.$queryRaw`
        SELECT COUNT(*)::integer AS count FROM "AccountHistoryEvent"
        WHERE "accountId"=${accountId}
          AND ("data"::text LIKE '%never-store-this-secret-in-history%'
               OR "data"::text LIKE '%passwordHash%')
      `;
      assert.equal(leak[0].count, 0, 'credential values must never enter account History');
      // Exercise the real record deletion entry on PostgreSQL, never a UI filter.
      const target = `purge-${id}`, cancelled = `cancel-${id}`, absent = `missing-${id}`;
      const peerTenant = `debt-peer-${id}`;
      await tx.tenant.create({ data:{id:peerTenant,name:'Isolated debt peer'} });
      const visitData = {person:{key:`history-person-${id}`},date:'2026-11-06',from:'12:00',procedures:[]};
      for (const recordId of [target,cancelled]) {
        await tx.record.create({data:{tenantId,recordId,data:visitData}});
      }
      const createDebt = (name, tenant, type, record) => tx.$executeRaw`
        INSERT INTO "LoyaltyPersonalAccountDebt"
          ("id","tenantId","personKey","sourceType","sourceId","originalAmount","outstandingAmount","occurredAt","createdAt")
        VALUES (${name+'-'+id},${tenant},${'history-person-'+id},${type},${record},5000,5000,NOW(),NOW() - INTERVAL '1 day')
      `;
      const debtPresent = async name => (await tx.$queryRaw`
        SELECT "id" FROM "LoyaltyPersonalAccountDebt" WHERE "id"=${name+'-'+id}
      `).length === 1;
      await createDebt('deleted',tenantId,'record',target);
      await createDebt('manual',tenantId,'manual',target);
      await createDebt('cancelled',tenantId,'record',cancelled);
      await createDebt('no-proof',tenantId,'record',absent);
      await createDebt('peer',peerTenant,'record',target);
      await tx.financeOperation.create({data:{tenantId,operationId:`record-payment-${id}`,kind:'payment',
        sourceType:'record',sourceId:target,occurredAt:new Date(),data:{amount:5000}}});
      await tx.financeSettlement.create({data:{tenantId,sourceType:'record',sourceId:target,data:{planTotal:5000}}});
      await tx.record.update({where:{tenantId_recordId:{tenantId,recordId:cancelled}},
        data:{data:{...visitData,status:'cancelled',attendance:'no-show'}}});
      assert.equal(await debtPresent('cancelled'), true, 'Cancel and no-show updates do not purge debt');
      const removal=await deleteRecordRowsInTx(tx,tenantId,target);
      assert.equal(removal.deleted,1);
      assert.equal(removal.deletedFinanceOperations,1);
      assert.equal(removal.deletedSettlements,1);
      assert.equal(await debtPresent('deleted'), false, 'The underlying debt row is gone');
      for (const name of ['manual','cancelled','no-proof','peer']) assert.equal(await debtPresent(name),true);
      const deletedVisitFacts=await tx.$queryRaw`
        SELECT "data" FROM "BusinessHistoryEvent"
        WHERE "tenantId"=${tenantId} AND "recordId"=${target} AND "entityType"='record' AND "eventType"='delete'
      `;
      assert.equal(deletedVisitFacts[0]?.data?.deleted?.date,'2026-11-06',
        'Deletion details used by the client notification stay available');
      await createDebt('legacy',tenantId,'record',target);
      const migration = readFileSync(new URL('../prisma/migrations/20261220014500_purge_permanently_deleted_record_debt/migration.sql', import.meta.url),'utf8');
      const repair = migration.slice(migration.indexOf('DELETE FROM "LoyaltyPersonalAccountDebt" AS debt'), migration.lastIndexOf('COMMIT;')).trim().replace(/;$/, '');
      await tx.$executeRawUnsafe(repair); // Static checked-in migration, on this rolled-back fixture only.
      assert.equal(await debtPresent('legacy'),false,'Only the exact historical deletion repairs the old row');
      for (const name of ['manual','cancelled','no-proof','peer']) assert.equal(await debtPresent(name),true);
      const personToErase = `chain-person-${id}`, otherPerson = `chain-keep-${id}`;
      const eraseVisit = `chain-visit-${id}`, keepVisit = `chain-keep-visit-${id}`;
      const eraseDeposit = `chain-deposit-${id}`, keepDeposit = `chain-keep-deposit-${id}`;
      const makeChain = async (personKey, recordId, depositId, name) => {
        await tx.person.create({ data:{tenantId,key:personKey,data:{key:personKey,name:'Same name'}} });
        await tx.record.create({ data:{tenantId,recordId,data:{...visitData,person:{key:personKey}}} });
        await tx.loyaltyDepositInstance.create({ data:{ id:`deposit-row-${depositId}`,
          tenantId,depositId,programId:'shared-test-program',personKey,person:{key:personKey},terms:{},
          initialAmount:10000,principalBalance:10000,benefitBalance:0,balance:10000,fundedAt:new Date(),fundingOperationId:`${depositId}-funding` } });
        await tx.financeOperation.create({ data:{tenantId,operationId:`${depositId}-funding`,kind:'deposit-funding',
          sourceType:'deposit',sourceId:depositId,occurredAt:new Date(),data:{person:{key:personKey},walletId:'shared-wallet',amount:10000}} });
        await tx.financeOperation.create({ data:{tenantId,operationId:`${recordId}-payment`,kind:'payment',
          sourceType:'record',sourceId:recordId,occurredAt:new Date(),data:{person:{key:personKey},walletId:'shared-wallet',amount:5000}} });
        await tx.$executeRaw`
          INSERT INTO "LoyaltyPersonalAccount" ("id","tenantId","personKey","balance") VALUES (${name+'-account-'+id},${tenantId},${personKey},100)
        `;
        await tx.$executeRaw`
          INSERT INTO "LoyaltyPersonalAccountDebt" ("id","tenantId","personKey","sourceType","sourceId","originalAmount","outstandingAmount","occurredAt")
          VALUES (${name+'-debt-'+id},${tenantId},${personKey},'record',${recordId},5000,5000,NOW())
        `;
      };
      await makeChain(personToErase,eraseVisit,eraseDeposit,'erase');
      await makeChain(otherPerson,keepVisit,keepDeposit,'keep');
      // Both same-named contacts have notification history and future jobs.
      // Test actual PostgreSQL cascades and chain predicates, not a read-side filter.
      // These inserts are inside the existing always-rolled-back fixture.
      const noticeFacts = async (label, personKey, recordId) => {
        const person = await tx.person.findUniqueOrThrow({where:{tenantId_key:{tenantId,key:personKey}}});
        const noticeId=label+'-notice-'+id, attemptId=label+'-attempt-'+id;
        const auditId=label+'-audit-'+id, jobId=label+'-job-'+id;
        await tx.$executeRaw`INSERT INTO "Notification" ("id","tenantId","personPhone","type","purpose","title","entityType","entityId")
          VALUES (${noticeId},${tenantId},'79995550123','booking.reminder','SERVICE','Synthetic reminder','record',${recordId})`;
        await tx.$executeRaw`INSERT INTO "NotificationDelivery" ("id","tenantId","notificationId","channel","recipientKey","status","deliveredAt","error")
          VALUES (${attemptId},${tenantId},${noticeId},'IN_APP','79995550123','delivered',NOW(),'')`;
        await tx.$executeRaw`INSERT INTO "NotificationDispatchAudit" ("id","tenantId","personId","eventType","channel","reasonCode","dedupKey")
          VALUES (${auditId},${tenantId},${person.id},'booking.reminder','EMAIL','CONTACT_REQUIRED',${auditId})`;
        await tx.$executeRaw`INSERT INTO "NotificationDelayedEventOutbox"
          ("id","tenantId","dedupeKey","audience","eventType","entityType","entityId","personKey","payload","scheduledFor","nextAttemptAt")
          VALUES (${jobId},${tenantId},${jobId},'CLIENT','booking.reminder','record',${recordId},${personKey},'{}'::jsonb,NOW()+INTERVAL '1 day',NOW()+INTERVAL '1 day')`;
        return {noticeId,attemptId,auditId,jobId};
      };
      const erasedNotices=await noticeFacts('erase',personToErase,eraseVisit);
      const retainedNotices=await noticeFacts('keep',otherPerson,keepVisit);
      const notificationCounts = async facts => [
        (await tx.$queryRaw`SELECT "id" FROM "Notification" WHERE "tenantId"=${tenantId} AND "id"=${facts.noticeId}`).length,
        (await tx.$queryRaw`SELECT "id" FROM "NotificationDelivery" WHERE "tenantId"=${tenantId} AND "id"=${facts.attemptId}`).length,
        (await tx.$queryRaw`SELECT "id" FROM "NotificationDispatchAudit" WHERE "tenantId"=${tenantId} AND "id"=${facts.auditId}`).length,
        (await tx.$queryRaw`SELECT "id" FROM "NotificationDelayedEventOutbox" WHERE "tenantId"=${tenantId} AND "id"=${facts.jobId}`).length,
      ];
      assert.deepEqual(await notificationCounts(erasedNotices),[1,1,1,1]);
      assert.deepEqual(await notificationCounts(retainedNotices),[1,1,1,1]);
      const released = [];
      const removed = await deletePersonChainInTx(tx,tenantId,personToErase,async recordId => {released.push(recordId);});
      assert.deepEqual(removed,{deleted:1,records:1,deposits:1});
      assert.deepEqual(released,[eraseVisit]);
      assert.equal(await tx.person.count({where:{tenantId,key:personToErase}}),0);
      assert.equal(await tx.record.count({where:{tenantId,recordId:eraseVisit}}),0);
      assert.equal(await tx.loyaltyDepositInstance.count({where:{tenantId,depositId:eraseDeposit}}),0);
      assert.equal(await tx.financeOperation.count({where:{tenantId,sourceId:{in:[eraseVisit,eraseDeposit]}}}),0);
      assert.equal((await tx.$queryRaw`
        SELECT "id" FROM "BusinessHistoryEvent" WHERE "tenantId"=${tenantId}
          AND ("personKey"=${personToErase} OR "recordId"=${eraseVisit})
      `).length,0);
      assert.equal(await debtPresent('erase-debt'),false);
      assert.equal(await debtPresent('keep-debt'),true);
      assert.equal(await tx.person.count({where:{tenantId,key:otherPerson}}),1);
      assert.equal(await tx.record.count({where:{tenantId,recordId:keepVisit}}),1);
      assert.equal(await tx.loyaltyDepositInstance.count({where:{tenantId,depositId:keepDeposit}}),1);
      assert.equal(await tx.financeOperation.count({where:{tenantId,sourceId:{in:[keepVisit,keepDeposit]}}}),2);
      assert.deepEqual(await notificationCounts(erasedNotices),[0,0,0,0],
        'Permanent deletion removes the exact client notification, attempt, audit and pending job');
      assert.deepEqual(await notificationCounts(retainedNotices),[1,1,1,1],
        'Same-name and same-phone unrelated client notification facts remain');
      assert.deepEqual(await deletePersonChainInTx(tx,tenantId,personToErase,async()=>assert.fail('No stock on retry')),{deleted:0});
      throw rollback;
    }, {timeout:30000});
    assert.fail('History smoke transaction should always roll back');
  } catch (error) {
    if (error !== rollback) throw error;
  }
  assert.equal(await prisma.account.count({where:{id:accountId}}),0);
  assert.equal(await prisma.tenant.count({where:{id:tenantId}}),0);
  console.log('PASS: History owner separation, atomic deletion facts, credential minimization and rollback');
} finally {
  await prisma.$disconnect();
}
