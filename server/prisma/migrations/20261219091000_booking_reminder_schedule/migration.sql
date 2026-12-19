-- Professional visit reminders: keep settings separate from routing channels.
ALTER TABLE "NotificationRoutingPolicy" ADD COLUMN "reminderMinutes" JSONB;

-- NULL on all historical/non-scheduled notifications; duplicate scheduled
-- scans must never generate a second notification for the same visit slot.
ALTER TABLE "Notification" ADD COLUMN "reminderKey" TEXT;
CREATE UNIQUE INDEX "Notification_tenantId_reminderKey_key"
  ON "Notification"("tenantId", "reminderKey");
