-- Persist the exact recipient Account for notifications. Never infer ownership
-- from the current holder of a phone number that may have been reassigned.
ALTER TABLE "Notification" ADD COLUMN "accountId" TEXT;
ALTER TABLE "Notification" ADD CONSTRAINT "Notification_accountId_fkey"
  FOREIGN KEY ("accountId") REFERENCES "Account"("id") ON DELETE CASCADE ON UPDATE CASCADE;
CREATE INDEX "Notification_account_created_idx" ON "Notification" ("accountId","createdAt" DESC);
CREATE INDEX "Notification_legacy_phone_idx" ON "Notification" ("personPhone") WHERE "accountId" IS NULL;

-- Only explicit delayed-event recipient provenance, or a uniquely held primary
-- contact row already unchanged when the notice was created, can identify an
-- old recipient. Never use a contact acquired after the notification.
CREATE OR REPLACE FUNCTION notification_legacy_account_id(p_tenant TEXT,p_notice TEXT,p_phone TEXT,p_created TIMESTAMP)
RETURNS TEXT STABLE LANGUAGE plpgsql AS $$
DECLARE owners INTEGER; exact_owner TEXT;
BEGIN
  SELECT COUNT(DISTINCT j."accountId")::int, MIN(j."accountId") INTO owners,exact_owner
  FROM "NotificationDelayedEventOutbox" j
  WHERE j."tenantId"=p_tenant AND j."notificationId"=p_notice AND j."accountId" IS NOT NULL;
  IF owners > 0 THEN
    IF owners = 1 THEN RETURN exact_owner; END IF;
    RETURN NULL;
  END IF;
  IF p_phone IS NULL OR p_phone='' THEN RETURN NULL; END IF;
  SELECT c."accountId" INTO exact_owner
  FROM "AccountContact" c
  JOIN "Account" a ON a.id=c."accountId"
  WHERE c."type"='PHONE' AND c."isPrimary" AND c."value"=p_phone
    AND c."createdAt"<=p_created AND c."updatedAt"<=p_created AND a."createdAt"<=p_created
    AND CASE
      WHEN length(regexp_replace(a."phone",'[^0-9]','','g'))=10 THEN '7'||regexp_replace(a."phone",'[^0-9]','','g')
      WHEN length(regexp_replace(a."phone",'[^0-9]','','g'))=11 AND left(regexp_replace(a."phone",'[^0-9]','','g'),1)='8'
        THEN '7'||substring(regexp_replace(a."phone",'[^0-9]','','g') FROM 2)
      ELSE regexp_replace(a."phone",'[^0-9]','','g') END=p_phone
  LIMIT 1;
  RETURN exact_owner;
END;
$$;

WITH proven AS (
  SELECT n.id,notification_legacy_account_id(n."tenantId",n.id,n."personPhone",n."createdAt") AS owner
  FROM "Notification" n WHERE n."accountId" IS NULL
)
UPDATE "Notification" n SET "accountId"=p.owner FROM proven p WHERE n.id=p.id AND p.owner IS NOT NULL;
