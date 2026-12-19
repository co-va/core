CREATE TABLE "ContactNotificationOptOut" (
  "tenantId" TEXT NOT NULL REFERENCES "Tenant"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  "accountId" TEXT NOT NULL REFERENCES "Account"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  "channel" TEXT NOT NULL CHECK ("channel" IN ('PUSH', 'EMAIL')),
  CONSTRAINT "ContactNotificationOptOut_pkey" PRIMARY KEY ("tenantId", "accountId", "channel")
);

CREATE INDEX "ContactNotificationOptOut_accountId_idx" ON "ContactNotificationOptOut"("accountId");
