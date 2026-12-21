ALTER TABLE "NotificationRoutingPolicy"
  ADD COLUMN "delayMinutes" INTEGER NOT NULL DEFAULT 0,
  ADD CONSTRAINT "NotificationRoutingPolicy_delayMinutes_check" CHECK ("delayMinutes" BETWEEN 0 AND 525600);

CREATE TABLE "NotificationDelayedEventOutbox" (
  "id" TEXT PRIMARY KEY,
  "tenantId" TEXT NOT NULL REFERENCES "Tenant"("id") ON DELETE CASCADE,
  "dedupeKey" TEXT NOT NULL UNIQUE,
  "audience" TEXT NOT NULL CHECK ("audience" IN ('CLIENT', 'OWNER')),
  "eventType" TEXT NOT NULL,
  "entityType" TEXT NOT NULL,
  "entityId" TEXT NOT NULL,
  "personKey" TEXT,
  "personPhone" TEXT,
  "recipientName" TEXT,
  "accountId" TEXT REFERENCES "Account"("id") ON DELETE CASCADE,
  FOREIGN KEY ("tenantId", "personKey") REFERENCES "Person"("tenantId", "key") ON DELETE CASCADE,
  "payload" JSONB NOT NULL,
  "scheduledFor" TIMESTAMP(3) NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "status" TEXT NOT NULL DEFAULT 'PENDING' CHECK ("status" IN ('PENDING','PROCESSING','RETRY','PROCESSED','SKIPPED','FAILED')),
  "nextAttemptAt" TIMESTAMP(3) NOT NULL,
  "lockedUntil" TIMESTAMP(3),
  "attempts" INTEGER NOT NULL DEFAULT 0,
  "notificationId" TEXT,
  "lastError" TEXT
);

CREATE INDEX "NotificationDelayedEventOutbox_ready_idx"
  ON "NotificationDelayedEventOutbox" ("nextAttemptAt", "createdAt") WHERE "status" IN ('PENDING', 'RETRY');
CREATE INDEX "NotificationDelayedEventOutbox_leases_idx"
  ON "NotificationDelayedEventOutbox" ("lockedUntil") WHERE "status" = 'PROCESSING';
CREATE INDEX "NotificationDelayedEventOutbox_tenant_created_idx"
  ON "NotificationDelayedEventOutbox" ("tenantId", "createdAt" DESC);
