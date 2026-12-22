-- One durable claim per external notification/device. Existing terminal/created rows are unchanged.
ALTER TABLE "NotificationDelivery" ADD COLUMN "processingAt" TIMESTAMP(3);
CREATE INDEX "NotificationDelivery_external_processing_idx"
  ON "NotificationDelivery" ("tenantId", "channel", "processingAt")
  WHERE "channel" IN ('EMAIL','PUSH','TELEGRAM') AND "status"='processing';
