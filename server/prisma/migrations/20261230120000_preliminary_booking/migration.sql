CREATE TABLE "PreliminaryBooking" (
  "id" TEXT NOT NULL, "tenantId" TEXT NOT NULL, "workplaceKey" TEXT NOT NULL,
  "date" TEXT NOT NULL, "periodFrom" TEXT NOT NULL, "periodTo" TEXT NOT NULL,
  "personKey" TEXT NOT NULL, "requestKey" TEXT NOT NULL, "resumeToken" TEXT NOT NULL,
  "snapshot" JSONB NOT NULL, "knownDates" JSONB NOT NULL, "recordIds" JSONB,
  "receivedNotice" TEXT NOT NULL DEFAULT 'PENDING', "invitedNotice" TEXT NOT NULL DEFAULT 'PENDING',
  "invitedAt" TIMESTAMP(3), "convertedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "PreliminaryBooking_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "PreliminaryBooking_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "PreliminaryBooking_resumeToken_key" ON "PreliminaryBooking"("resumeToken");
CREATE UNIQUE INDEX "PreliminaryBooking_tenantId_requestKey_key" ON "PreliminaryBooking"("tenantId", "requestKey");
CREATE INDEX "PreliminaryBooking_tenantId_workplaceKey_date_idx" ON "PreliminaryBooking"("tenantId", "workplaceKey", "date");
CREATE INDEX "PreliminaryBooking_convertedAt_invitedNotice_receivedNotice_idx" ON "PreliminaryBooking"("convertedAt", "invitedNotice", "receivedNotice");
