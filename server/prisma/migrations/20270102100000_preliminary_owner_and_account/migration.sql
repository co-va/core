ALTER TABLE "PreliminaryBooking" ADD COLUMN "bookerAccountId" TEXT, ADD COLUMN "ownerNotice" TEXT NOT NULL DEFAULT 'PENDING';
CREATE INDEX "PreliminaryBooking_convertedAt_ownerNotice_idx" ON "PreliminaryBooking"("convertedAt", "ownerNotice");
CREATE INDEX "PreliminaryBooking_bookerAccountId_convertedAt_idx" ON "PreliminaryBooking"("bookerAccountId", "convertedAt");
