CREATE TABLE "AccountPersonalRecordReminder" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "accountId" TEXT NOT NULL REFERENCES "Account"("id") ON DELETE CASCADE,
  "tenantId" TEXT NOT NULL,
  "recordId" TEXT NOT NULL,
  "enabled" BOOLEAN NOT NULL DEFAULT FALSE,
  "offsetsMinutes" JSONB NOT NULL,
  "updatedAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE ("accountId", "tenantId", "recordId"),
  FOREIGN KEY ("tenantId", "recordId") REFERENCES "BusinessRecord"("tenantId", "recordId") ON DELETE CASCADE
);
CREATE INDEX "AccountPersonalRecordReminder_enabled"
  ON "AccountPersonalRecordReminder" ("id") WHERE "enabled";
ALTER TABLE "AccountPersonalReminderDelivery" ADD COLUMN "tenantId" TEXT NOT NULL DEFAULT '';
ALTER TABLE "AccountPersonalReminderDelivery" DROP CONSTRAINT "AccountPersonalReminderDelivery_schedule_key";
ALTER TABLE "AccountPersonalReminderDelivery"
  ADD CONSTRAINT "AccountPersonalReminderDelivery_schedule_key"
  UNIQUE ("accountId", "entityType", "entityId", "occurrenceAt", "offsetMinutes", "tenantId");
