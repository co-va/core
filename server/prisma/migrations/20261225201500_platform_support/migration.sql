CREATE TABLE "PlatformSupportThread" (
  "id" TEXT PRIMARY KEY,
  "accountId" TEXT UNIQUE REFERENCES "Account"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  "membershipId" TEXT UNIQUE REFERENCES "Membership"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "PlatformSupportThread_real_participant" CHECK (("accountId" IS NULL) <> ("membershipId" IS NULL))
);
CREATE INDEX "PlatformSupportThread_updatedAt_idx" ON "PlatformSupportThread"("updatedAt");

CREATE TABLE "PlatformSupportMessage" (
  "id" TEXT PRIMARY KEY,
  "threadId" TEXT NOT NULL REFERENCES "PlatformSupportThread"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  "adminId" TEXT REFERENCES "PlatformAdmin"("id") ON DELETE SET NULL ON UPDATE CASCADE,
  "clientMessageId" TEXT,
  "direction" TEXT NOT NULL CHECK ("direction" IN ('inbound','outbound')),
  "channel" TEXT NOT NULL DEFAULT 'IN_APP' CHECK ("channel" IN ('IN_APP','EMAIL')),
  "body" TEXT NOT NULL DEFAULT '',
  "attachments" JSONB NOT NULL DEFAULT '[]',
  "status" TEXT NOT NULL DEFAULT 'sent' CHECK ("status" IN ('processing','sent','unknown','failed','read')),
  "externalId" TEXT NOT NULL DEFAULT '',
  "recipientEmail" TEXT NOT NULL DEFAULT '',
  "readAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "PlatformSupportMessage_client_native" CHECK ("direction" <> 'inbound' OR ("channel"='IN_APP' AND "adminId" IS NULL))
);
CREATE UNIQUE INDEX "PlatformSupportMessage_threadId_direction_clientMessageId_key" ON "PlatformSupportMessage"("threadId","direction","clientMessageId");
CREATE INDEX "PlatformSupportMessage_threadId_createdAt_idx" ON "PlatformSupportMessage"("threadId","createdAt");
CREATE INDEX "PlatformSupportMessage_threadId_direction_channel_readAt_idx" ON "PlatformSupportMessage"("threadId","direction","channel","readAt");
