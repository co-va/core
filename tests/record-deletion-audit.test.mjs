import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const read = (path) => readFileSync(path, 'utf8');
const originalTrigger = read('server/prisma/migrations/20261019170000_professional_history/migration.sql');
const actorMigration = read('server/prisma/migrations/20261106225000_record_history_delete_actor/migration.sql');
const business = read('server/src/business-state/business-state.service.ts');
const deletion = read('server/src/business-state/record-deletion-storage.ts');
const controller = read('server/src/business-state/business-state.controller.ts');
const history = read('server/src/account-unread/account-unread.service.ts');
const schema = read('server/prisma/schema.prisma');

// Canonical history has recorded the complete OLD record since October.
assert.match(originalTrigger, /CREATE TABLE IF NOT EXISTS "BusinessHistoryEvent"/);
assert.match(originalTrigger, /'record', entity_id, lower\(TG_OP\)/);
assert.match(originalTrigger, /WHEN TG_OP = 'DELETE' THEN jsonb_build_object\('deleted', OLD\."data"\)/);

// An actual delete is a source action, not a cancellation or analytics state.
assert.match(business, /deleteRecordRowsInTx\(tx, tenantId, id\)/);
assert.match(deletion, /const record\s*=\s*await tx\.record\.deleteMany/);
assert.match(deletion, /await tx\.recordEvent\.deleteMany/);
assert.doesNotMatch(business, /deletedRecordSnapshot|type: 'deleted'[\s\S]*payload: \{ snapshot \}/);
assert.doesNotMatch(schema, /model DeletedRecordSnapshot/);

// Actor and actual deletion time are captured by the existing History trigger.
assert.match(controller, /platformAccountId: request\.auth!\.platformAccountId/);
assert.match(business, /setRecordHistoryActorInTx\(tx, actor\)/);
assert.match(deletion, /set_config\('co_va\.history_actor_id'/);
assert.match(actorMigration, /clock_timestamp\(\) AT TIME ZONE 'UTC'/);
assert.match(actorMigration, /'deleted', OLD\."data"/);
assert.match(actorMigration, /current_setting\('co_va\.history_actor_id', true\)/);

// User history is authorized by the recipient's notification, and resolves
// the existing immutable Record deletion fact (no duplicate snapshot table).
assert.match(history, /FROM "BusinessHistoryEvent" h/);
assert.match(history, /h\."data"->'deleted' AS "data"/);
assert.match(history, /h\."entityType" = 'record'/);
assert.match(history, /h\."eventType" = 'delete'/);
assert.match(history, /notificationAccountOwner\(\x27n\x27\).*?= \$\{accountId\}/);
assert.match(read("server/src/notification/notification-account-owner.ts"), /notification_legacy_account_id/);
assert.doesNotMatch(history.slice(history.indexOf("async deletedRecordHistory")), /d\."recipientKey" = c\."value"/);
assert.match(history, /procedures,/);
assert.doesNotMatch(history, /FROM "DeletedRecordSnapshot"/);

console.log('PASS: canonical Record deletion history retains full OLD record, actor and actual time without duplicate storage');

const debtCleanup = read('server/prisma/migrations/20261220014500_purge_permanently_deleted_record_debt/migration.sql');
assert.match(debtCleanup, /AFTER DELETE ON "BusinessRecord"/);
assert.doesNotMatch(debtCleanup, /AFTER UPDATE ON "BusinessRecord"/);
assert.match(debtCleanup, /DELETE FROM "LoyaltyPersonalAccountDebt"\s+WHERE "tenantId" = OLD\."tenantId"\s+AND "sourceType" = 'record'\s+AND "sourceId" = OLD\."recordId"/);
assert.match(debtCleanup, /live\."tenantId" = debt\."tenantId"/);
assert.match(debtCleanup, /live\."recordId" = debt\."sourceId"/);
assert.match(debtCleanup, /h\."tenantId" = debt\."tenantId"/);
assert.match(debtCleanup, /h\."recordId" = debt\."sourceId"/);
assert.match(debtCleanup, /h\."eventType" = 'delete'/);
assert.match(debtCleanup, /h\."recordedAt" >= debt\."createdAt"/);
assert.doesNotMatch(debtCleanup, /DELETE FROM "(?:BusinessHistoryEvent|Notification|FinanceOperation|LoyaltyDepositInstance)"/);
console.log('PASS: hard deletion removes exact visit debt and repairs only provably deleted visits');
