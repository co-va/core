BEGIN;
-- The original ownership migration used AccountContact row timestamps.
-- Updating a profile used to replace unchanged contacts and reset those dates.
-- Repair ONLY pre-ownership native direct history with temporal audit proof.
-- One temporal phone proof for direct messages and service notices.
CREATE OR REPLACE FUNCTION historical_primary_account_id(p_phone TEXT,p_created TIMESTAMP)
RETURNS TEXT STABLE LANGUAGE plpgsql AS $$
DECLARE owner_id TEXT;
BEGIN
  IF p_phone IS NULL OR p_phone='' THEN RETURN NULL; END IF;
  SELECT c."accountId" INTO owner_id
  FROM "AccountContact" c JOIN "Account" a ON a.id=c."accountId"
  WHERE c."type"='PHONE' AND c."isPrimary" AND c."value"=p_phone
    AND a."createdAt"<=p_created AND COALESCE(a."profileData"->>'deletedAt','')=''
    AND ((c."createdAt"<=p_created AND c."updatedAt"<=p_created) OR (
      -- A profile save used to delete/recreate every AccountContact. The
      -- primary phone remains proven only if the immutable Account audit
      -- covered the message date and records no phone change since.
      EXISTS (SELECT 1 FROM "_prisma_migrations" x
        WHERE x.migration_name='20261106233000_account_owned_history'
          AND x.rolled_back_at IS NULL AND x.finished_at IS NOT NULL
          AND (x.finished_at AT TIME ZONE 'UTC')<=p_created)
      AND NOT EXISTS (SELECT 1 FROM "AccountHistoryEvent" h
        WHERE h."accountId"=a.id AND h."entityType"='account'
          AND h."occurredAt">=p_created AND h."data"->'changedFields' ? 'phone')
    ))
    AND CASE WHEN length(regexp_replace(a."phone",'[^0-9]','','g'))=10 THEN '7'||regexp_replace(a."phone",'[^0-9]','','g')
      WHEN length(regexp_replace(a."phone",'[^0-9]','','g'))=11 AND left(regexp_replace(a."phone",'[^0-9]','','g'),1)='8'
        THEN '7'||substring(regexp_replace(a."phone",'[^0-9]','','g') FROM 2)
      ELSE regexp_replace(a."phone",'[^0-9]','','g') END=p_phone;
  RETURN owner_id;
END;
$$;

CREATE OR REPLACE FUNCTION communication_legacy_account_id(p_tenant TEXT,p_phone TEXT,p_uei TEXT,p_created TIMESTAMP)
RETURNS TEXT STABLE LANGUAGE plpgsql AS $$
DECLARE owner_id TEXT;
BEGIN
  IF p_phone IS NULL OR p_phone='' THEN RETURN NULL; END IF;
  owner_id:=historical_primary_account_id(p_phone,p_created);
  IF owner_id IS NULL THEN RETURN NULL; END IF;
  IF COALESCE(p_uei,'')<>'' THEN
    IF NOT EXISTS (SELECT 1 FROM "Person" p JOIN "UeiState" s ON s."tenantId"=p."tenantId"
      WHERE p."tenantId"=p_tenant AND p."data"->'accounts' ? owner_id
        AND s."data"->'relations'->>('person:'||p."key")=p_uei
        AND s."data"->'entities'->p_uei->'members' ? ('person:'||p."key")) THEN RETURN NULL; END IF;
  ELSE
    IF EXISTS (SELECT 1 FROM "Person" p,
      LATERAL jsonb_array_elements_text(CASE WHEN jsonb_typeof(p."data"->'phones')='array'
        THEN p."data"->'phones' ELSE '[]'::jsonb END) AS phone(value)
      WHERE p."tenantId"=p_tenant AND p."data"->'accounts' IS NOT NULL
        AND jsonb_array_length(CASE WHEN jsonb_typeof(p."data"->'accounts')='array' THEN p."data"->'accounts' ELSE '[]'::jsonb END)>0
        AND NOT (p."data"->'accounts' ? owner_id)
        AND CASE WHEN length(regexp_replace(phone.value,'[^0-9]','','g'))=10 THEN '7'||regexp_replace(phone.value,'[^0-9]','','g')
          WHEN length(regexp_replace(phone.value,'[^0-9]','','g'))=11 AND left(regexp_replace(phone.value,'[^0-9]','','g'),1)='8'
            THEN '7'||substring(regexp_replace(phone.value,'[^0-9]','','g') FROM 2)
          ELSE regexp_replace(phone.value,'[^0-9]','','g') END=p_phone) THEN RETURN NULL; END IF;
  END IF;
  RETURN owner_id;
END;
$$;

WITH proven AS (
  SELECT m.id, communication_legacy_account_id(m."tenantId",m."personPhone",m."uei",m."createdAt") owner
  FROM "CommunicationMessage" m
  WHERE m."accountId" IS NULL AND m."recipientResolved"
    AND m."purpose"='DIRECT' AND m."channel" IN ('IN_APP','PUSH')
    AND m."direction" IN ('inbound','outbound')
    AND m."createdAt" < (SELECT MIN(x.started_at AT TIME ZONE 'UTC') FROM "_prisma_migrations" x
      WHERE x.migration_name='20261222173300_direct_communication_account_owner' AND x.rolled_back_at IS NULL AND x.finished_at IS NOT NULL)
    AND (m."conversationId" IS NULL OR EXISTS (SELECT 1 FROM "MessengerConversation" c
      WHERE c.id=m."conversationId" AND c."type"='DIRECT' AND c."tenantId"=m."tenantId"))
)
UPDATE "CommunicationMessage" m SET "accountId"=p.owner
FROM proven p WHERE m.id=p.id AND p.owner IS NOT NULL AND m."accountId" IS NULL
  AND NOT EXISTS(SELECT 1 FROM "MessengerConversation" c WHERE c.id=m."conversationId" AND c."accountId" IS NOT NULL AND c."accountId"<>p.owner);

-- Apply the exact native ownership-based link restoration after the above
-- proof step; prior migrations cannot be edited once released.
-- Restore the canonical relation of existing native direct messages.
-- Only stored immutable account ownership is sufficient. Do not infer it
-- from a current phone, display name, or newly assigned contact.
DO $$
DECLARE
  item RECORD;
  target TEXT;
  target_phone TEXT;
  target_uei TEXT;
  professional_participant TEXT;
  person_participant TEXT;
BEGIN
  FOR item IN
    SELECT m."tenantId" tenant, m."accountId" owner,
      MIN(m."createdAt") first_at, MAX(m."createdAt") last_at
    FROM "CommunicationMessage" m JOIN "Account" a ON a.id=m."accountId"
    WHERE m."recipientResolved" AND m."accountId" IS NOT NULL
      AND COALESCE(a."profileData"->>'deletedAt','')=''
      AND m."purpose"='DIRECT' AND m."channel" IN ('IN_APP','PUSH')
      AND m."direction" IN ('inbound','outbound')
      AND (m."conversationId" IS NULL OR EXISTS(
        SELECT 1 FROM "MessengerConversation" c WHERE c.id=m."conversationId"
          AND c."tenantId"=m."tenantId" AND c."type"='DIRECT'
          AND NOT communication_account_can_read(c."tenantId",c."accountId",c."uei",m."accountId")))
    GROUP BY m."tenantId",m."accountId"
  LOOP
    target := NULL;
    SELECT CASE WHEN COUNT(DISTINCT s."data"->'relations'->>('person:'||p."key"))=1
      THEN MIN(s."data"->'relations'->>('person:'||p."key")) ELSE '' END
      INTO target_uei
    FROM "Person" p JOIN "UeiState" s ON s."tenantId"=p."tenantId"
    WHERE p."tenantId"=item.tenant AND p."data"->'accounts' ? item.owner
      AND s."data"->'entities'->(s."data"->'relations'->>('person:'||p."key"))->'members' ? ('person:'||p."key");
    target_uei := COALESCE(target_uei,'');
    -- Prefer the same real dialog; do not generate a second bound dialog
    -- simply because an old message did not have conversationId.
    SELECT c.id INTO target FROM "MessengerConversation" c
      WHERE c."tenantId"=item.tenant AND c."type"='DIRECT' AND c."accountId"=item.owner
      ORDER BY (c."uei"=target_uei) DESC,c."updatedAt" DESC,c.id LIMIT 1;
    IF target IS NULL THEN
      -- A previous dialog can be claimed only when ALL its native direct
      -- messages carry this exact proven owner; ambiguity remains untouched.
      SELECT c.id INTO target FROM "MessengerConversation" c
        WHERE c."tenantId"=item.tenant AND c."type"='DIRECT' AND c."accountId" IS NULL
          AND EXISTS(SELECT 1 FROM "CommunicationMessage" m WHERE m."conversationId"=c.id
            AND m."purpose"='DIRECT' AND m."channel" IN ('IN_APP','PUSH')
            AND m."recipientResolved" AND m."accountId"=item.owner)
          AND NOT EXISTS(SELECT 1 FROM "CommunicationMessage" m WHERE m."conversationId"=c.id
            AND m."purpose"='DIRECT' AND m."channel" IN ('IN_APP','PUSH')
            AND (NOT m."recipientResolved" OR m."accountId" IS DISTINCT FROM item.owner))
        ORDER BY c."updatedAt" DESC,c.id LIMIT 1;
      IF target IS NOT NULL THEN
        UPDATE "MessengerConversation" SET "accountId"=item.owner,"recipientResolved"=TRUE WHERE id=target;
      END IF;
    END IF;
    IF target IS NULL THEN
      SELECT CASE
        WHEN length(regexp_replace("phone",'[^0-9]','','g'))=10 THEN '7'||regexp_replace("phone",'[^0-9]','','g')
        WHEN length(regexp_replace("phone",'[^0-9]','','g'))=11 AND left(regexp_replace("phone",'[^0-9]','','g'),1)='8'
          THEN '7'||substring(regexp_replace("phone",'[^0-9]','','g') FROM 2)
        ELSE regexp_replace("phone",'[^0-9]','','g') END INTO target_phone FROM "Account" WHERE id=item.owner;
      target := md5(item.tenant||':native-direct-history:'||item.owner);
      INSERT INTO "MessengerConversation" ("id","tenantId","type","personPhone","uei","accountId","recipientResolved","createdAt","updatedAt")
        VALUES (target,item.tenant,'DIRECT',COALESCE(target_phone,''),target_uei,item.owner,TRUE,item.first_at,item.last_at);
    END IF;

    INSERT INTO "MessengerParticipant" ("id","conversationId","kind","refId","role")
      VALUES (md5(target||':professional'),target,'PROFESSIONAL',item.tenant,'OWNER')
      ON CONFLICT ("conversationId","kind","refId") DO NOTHING;
    INSERT INTO "MessengerParticipant" ("id","conversationId","kind","refId","role")
      SELECT md5(target||':restored-person'),target,'PERSON',
        COALESCE(NULLIF(c."uei",''),NULLIF(c."personPhone",''),item.owner),'MEMBER'
      FROM "MessengerConversation" c WHERE c.id=target
        AND NOT EXISTS(SELECT 1 FROM "MessengerParticipant" p WHERE p."conversationId"=target
          AND p."kind"='PERSON' AND p."leftAt" IS NULL)
      ON CONFLICT ("conversationId","kind","refId") DO NOTHING;
    SELECT id INTO professional_participant FROM "MessengerParticipant"
      WHERE "conversationId"=target AND "kind"='PROFESSIONAL' AND "leftAt" IS NULL LIMIT 1;
    SELECT id INTO person_participant FROM "MessengerParticipant"
      WHERE "conversationId"=target AND "kind"='PERSON' AND "leftAt" IS NULL LIMIT 1;

    UPDATE "CommunicationMessage" m
      SET "conversationId"=target,
        "authorParticipantId"=CASE WHEN m."direction"='inbound' THEN person_participant ELSE professional_participant END
      WHERE m."tenantId"=item.tenant AND m."accountId"=item.owner AND m."recipientResolved"
        AND m."purpose"='DIRECT' AND m."channel" IN ('IN_APP','PUSH')
        AND m."direction" IN ('inbound','outbound')
        AND (m."conversationId" IS NULL OR EXISTS(
          SELECT 1 FROM "MessengerConversation" c WHERE c.id=m."conversationId"
            AND c."tenantId"=m."tenantId" AND c."type"='DIRECT'
            AND NOT communication_account_can_read(c."tenantId",c."accountId",c."uei",m."accountId")));
    -- A claimed existing dialog retains its id and its messages; only fill
    -- missing author links, just as the original author migration did.
    UPDATE "CommunicationMessage" m
      SET "authorParticipantId"=CASE WHEN m."direction"='inbound' THEN person_participant ELSE professional_participant END
      WHERE m."conversationId"=target AND m."tenantId"=item.tenant
        AND m."accountId"=item.owner AND m."recipientResolved" AND m."authorParticipantId" IS NULL
        AND m."purpose"='DIRECT' AND m."channel" IN ('IN_APP','PUSH') AND m."direction" IN ('inbound','outbound');
    UPDATE "MessengerConversation" SET "updatedAt"=GREATEST("updatedAt",item.last_at) WHERE id=target;
  END LOOP;
END $$;

-- Service history uses the same unchanged-phone proof. No delivery is created
-- or retried here; the existing notice ID, channel statuses and delivery rows
-- are left intact.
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
  RETURN historical_primary_account_id(p_phone,p_created);
END;
$$;

WITH proven AS (
  SELECT n.id,notification_legacy_account_id(n."tenantId",n.id,n."personPhone",n."createdAt") owner
  FROM "Notification" n WHERE n."accountId" IS NULL
)
UPDATE "Notification" n SET "accountId"=p.owner FROM proven p WHERE n.id=p.id AND p.owner IS NOT NULL;

COMMIT;
