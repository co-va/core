CREATE TABLE "AccountPersonalReminderDelivery" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "accountId" TEXT NOT NULL REFERENCES "Account"("id") ON DELETE CASCADE,
  "entityType" TEXT NOT NULL CHECK ("entityType" IN ('event', 'note', 'record')),
  "entityId" TEXT NOT NULL,
  "occurrenceAt" TIMESTAMPTZ NOT NULL,
  "offsetMinutes" INTEGER NOT NULL,
  "scheduledFor" TIMESTAMPTZ NOT NULL,
  "title" TEXT NOT NULL,
  "body" TEXT NOT NULL,
  "createdAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "readAt" TIMESTAMPTZ,
  CONSTRAINT "AccountPersonalReminderDelivery_schedule_key" UNIQUE
    ("accountId", "entityType", "entityId", "occurrenceAt", "offsetMinutes")
);
CREATE INDEX "AccountPersonalReminderDelivery_account_recent"
  ON "AccountPersonalReminderDelivery" ("accountId", "createdAt" DESC);
CREATE INDEX "AccountPersonalReminderDelivery_account_unread"
  ON "AccountPersonalReminderDelivery" ("accountId") WHERE "readAt" IS NULL;
