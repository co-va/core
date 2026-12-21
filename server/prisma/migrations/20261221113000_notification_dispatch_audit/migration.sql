-- Only non-delivery outcomes without an existing NotificationDelivery row.
CREATE TABLE "NotificationDispatchAudit" (
  "id" TEXT PRIMARY KEY,
  "tenantId" TEXT NOT NULL REFERENCES "Tenant"("id") ON DELETE CASCADE,
  "eventType" TEXT NOT NULL,
  "personId" TEXT REFERENCES "Person"("id") ON DELETE CASCADE,
  "channel" TEXT NOT NULL DEFAULT '',
  "reasonCode" TEXT NOT NULL,
  "dedupKey" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE UNIQUE INDEX "NotificationDispatchAudit_dedupe_idx"
  ON "NotificationDispatchAudit" ("tenantId", "dedupKey");
CREATE INDEX "NotificationDispatchAudit_tenant_date_idx"
  ON "NotificationDispatchAudit" ("tenantId", "createdAt" DESC, "id" DESC);
CREATE INDEX "NotificationDelivery_tenant_date_idx"
  ON "NotificationDelivery" ("tenantId", "createdAt" DESC, "id" DESC);

CREATE INDEX "Person_notification_log_phone_idx"
  ON "Person" ("tenantId", (regexp_replace("data"->>'phone', '[^0-9]', '', 'g')));
