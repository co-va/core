BEGIN;

-- Recover legacy ownership only from the Professional's recorded point-in-time
-- Person -> Account association, an existing tenant link, and the same exact
-- primary Account phone. UEI is not an authorization or conversation key.
CREATE OR REPLACE FUNCTION chat_historical_person_owner(p_tenant TEXT,p_phone TEXT,p_uei TEXT,p_created TIMESTAMP)
RETURNS TEXT STABLE LANGUAGE plpgsql AS $$
DECLARE owner_id TEXT; proof_count INTEGER; conflict_count INTEGER;
BEGIN
  IF COALESCE(p_phone,'')='' OR NOT EXISTS (
    SELECT 1 FROM "_prisma_migrations" x
    WHERE x.migration_name='20261019170000_professional_history' AND x.rolled_back_at IS NULL
      AND x.finished_at IS NOT NULL AND (x.finished_at AT TIME ZONE 'UTC')<=p_created
  ) THEN RETURN NULL; END IF;
  SELECT a.id INTO owner_id
  FROM "AccountContact" c JOIN "Account" a ON a.id=c."accountId"
  JOIN "AccountTenantLink" l ON l."accountId"=a.id AND l."tenantId"=p_tenant
  WHERE c."type"='PHONE' AND c."isPrimary" AND c."value"=p_phone
    AND a."createdAt"<=p_created AND l."createdAt"<=p_created
    AND COALESCE(a."profileData"->>'deletedAt','')=''
    AND CASE WHEN length(regexp_replace(a.phone,'[^0-9]','','g'))=10 THEN '7'||regexp_replace(a.phone,'[^0-9]','','g')
      WHEN length(regexp_replace(a.phone,'[^0-9]','','g'))=11 AND left(regexp_replace(a.phone,'[^0-9]','','g'),1)='8'
        THEN '7'||substring(regexp_replace(a.phone,'[^0-9]','','g') FROM 2)
      ELSE regexp_replace(a.phone,'[^0-9]','','g') END=p_phone;
  IF owner_id IS NULL THEN RETURN NULL; END IF;
  WITH events AS MATERIALIZED (
    SELECT h.id,h."entityId",h."recordedAt",h."eventType",h.data
      FROM "BusinessHistoryEvent" h
      WHERE h."tenantId"=p_tenant AND h."entityType"='person' AND h."sourceType"='person'
        AND h."eventType" IN ('created','insert','update','delete')
  ), earlier AS (
    SELECT DISTINCT ON ("entityId") "entityId",
      CASE WHEN "eventType"='delete' THEN NULL ELSE COALESCE(data->'after',data->'current') END AS row_data
    FROM events WHERE "recordedAt"<=p_created ORDER BY "entityId","recordedAt" DESC,id DESC
  ), later AS (
    SELECT DISTINCT ON (e."entityId") e."entityId",COALESCE(e.data->'before',e.data->'deleted') AS row_data
    FROM events e WHERE e."recordedAt">p_created AND NOT EXISTS(SELECT 1 FROM earlier b WHERE b."entityId"=e."entityId")
    ORDER BY e."entityId",e."recordedAt",e.id
  ), snapshots AS (
    SELECT row_data->'data' AS person FROM earlier UNION ALL SELECT row_data->'data' FROM later
  ), facts AS (
    SELECT person, EXISTS(SELECT 1 FROM jsonb_array_elements_text(
      CASE WHEN jsonb_typeof(person->'phones')='array' THEN person->'phones' ELSE '[]'::jsonb END) AS f(phone)
      WHERE CASE WHEN length(regexp_replace(f.phone,'[^0-9]','','g'))=10 THEN '7'||regexp_replace(f.phone,'[^0-9]','','g')
        WHEN length(regexp_replace(f.phone,'[^0-9]','','g'))=11 AND left(regexp_replace(f.phone,'[^0-9]','','g'),1)='8'
          THEN '7'||substring(regexp_replace(f.phone,'[^0-9]','','g') FROM 2)
        ELSE regexp_replace(f.phone,'[^0-9]','','g') END=p_phone) AS exact_phone,
      CASE WHEN jsonb_typeof(person->'accounts')='array' THEN person->'accounts' ELSE '[]'::jsonb END AS accounts
    FROM snapshots WHERE jsonb_typeof(person)='object'
  )
  SELECT COUNT(*) FILTER(WHERE exact_phone AND accounts ? owner_id AND jsonb_array_length(accounts)=1),
    COUNT(*) FILTER(WHERE (exact_phone OR (COALESCE(p_uei,'') NOT IN ('','0000') AND person->>'uei'=p_uei))
      AND jsonb_array_length(accounts)>0 AND (NOT (accounts ? owner_id) OR jsonb_array_length(accounts)<>1))
  INTO proof_count,conflict_count FROM facts;
  IF proof_count>0 AND conflict_count=0 THEN RETURN owner_id; END IF;
  RETURN NULL;
END;
$$;

-- Old authenticated messages did not persist Account.id. Do not infer from
-- names, current UEI membership, or the mere fact a number exists today.
WITH proven AS (
  SELECT m.id,chat_historical_person_owner(m."tenantId",m."personPhone",m."uei",m."createdAt") owner
  FROM "CommunicationMessage" m
  WHERE m."accountId" IS NULL AND m."recipientResolved" AND m."purpose"='DIRECT'
    AND m."channel" IN ('IN_APP','PUSH') AND m."direction" IN ('inbound','outbound')
    AND m."createdAt" < (SELECT MIN(x.started_at AT TIME ZONE 'UTC') FROM "_prisma_migrations" x
      WHERE x.migration_name='20261222173300_direct_communication_account_owner' AND x.rolled_back_at IS NULL AND x.finished_at IS NOT NULL)
    AND (m."conversationId" IS NULL OR EXISTS (SELECT 1 FROM "MessengerConversation" c
      WHERE c.id=m."conversationId" AND c."tenantId"=m."tenantId" AND c."type"='DIRECT'))
)
UPDATE "CommunicationMessage" m SET "accountId"=p.owner
FROM proven p WHERE m.id=p.id AND p.owner IS NOT NULL AND m."accountId" IS NULL
  AND NOT EXISTS (SELECT 1 FROM "MessengerConversation" c WHERE c.id=m."conversationId" AND c."accountId" IS NOT NULL AND c."accountId"<>p.owner);

-- The direct messenger is a pair (Professional tenant, Account.id).
-- Professional contact links may help address a message but never grant access
-- to another Account's private messages.
CREATE OR REPLACE FUNCTION communication_account_can_read(p_tenant TEXT,p_owner TEXT,p_uei TEXT,p_caller TEXT)
RETURNS BOOLEAN STABLE LANGUAGE SQL AS $$
  SELECT COALESCE(p_owner=p_caller AND p_caller<>'',FALSE)
$$;

-- Keep source message IDs, timestamps, attachments and status. Re-anchor
-- previously owned native messages to one real direct conversation per pair.
DO $$
DECLARE item RECORD; target TEXT; pp TEXT; personp TEXT; target_phone TEXT;
BEGIN
  FOR item IN
    SELECT owner."tenantId" tenant,owner."accountId" owner,MIN(owner."createdAt") first_at,MAX(owner."updatedAt") last_at
    FROM (
      SELECT c."tenantId",c."accountId",c."createdAt",c."updatedAt" FROM "MessengerConversation" c
        WHERE c."type"='DIRECT' AND c."accountId" IS NOT NULL
      UNION ALL
      SELECT m."tenantId",m."accountId",m."createdAt",m."createdAt" FROM "CommunicationMessage" m
        WHERE m."recipientResolved" AND m."accountId" IS NOT NULL AND m."purpose"='DIRECT'
          AND m."channel" IN ('IN_APP','PUSH') AND m."direction" IN ('inbound','outbound')
          AND (m."conversationId" IS NULL OR EXISTS(SELECT 1 FROM "MessengerConversation" c
            WHERE c.id=m."conversationId" AND c."type"='DIRECT' AND c."tenantId"=m."tenantId"))
    ) owner
    GROUP BY owner."tenantId",owner."accountId"
  LOOP
    target:=NULL;
    SELECT c.id INTO target FROM "MessengerConversation" c
      WHERE c."tenantId"=item.tenant AND c."accountId"=item.owner AND c."type"='DIRECT'
      ORDER BY EXISTS(SELECT 1 FROM "CommunicationMessage" m WHERE m."conversationId"=c.id
        AND m."accountId"=item.owner AND m."recipientResolved" AND m."purpose"='DIRECT' AND m."channel" IN ('IN_APP','PUSH')) DESC,
        c."createdAt",c.id LIMIT 1;
    IF target IS NULL THEN
      SELECT c.id INTO target FROM "MessengerConversation" c
      WHERE c."tenantId"=item.tenant AND c."accountId" IS NULL AND c."type"='DIRECT'
        AND EXISTS(SELECT 1 FROM "CommunicationMessage" m WHERE m."conversationId"=c.id
          AND m."purpose"='DIRECT' AND m."channel" IN ('IN_APP','PUSH') AND m."recipientResolved" AND m."accountId"=item.owner)
        AND NOT EXISTS(SELECT 1 FROM "CommunicationMessage" m WHERE m."conversationId"=c.id
          AND m."purpose"='DIRECT' AND m."channel" IN ('IN_APP','PUSH')
          AND (NOT m."recipientResolved" OR m."accountId" IS DISTINCT FROM item.owner))
      ORDER BY c."createdAt",c.id LIMIT 1;
      IF target IS NOT NULL THEN
        UPDATE "MessengerConversation" SET "accountId"=item.owner,"recipientResolved"=TRUE WHERE id=target;
      END IF;
    END IF;
    IF target IS NULL THEN
      SELECT CASE WHEN length(regexp_replace(a.phone,'[^0-9]','','g'))=10 THEN '7'||regexp_replace(a.phone,'[^0-9]','','g')
        WHEN length(regexp_replace(a.phone,'[^0-9]','','g'))=11 AND left(regexp_replace(a.phone,'[^0-9]','','g'),1)='8'
          THEN '7'||substring(regexp_replace(a.phone,'[^0-9]','','g') FROM 2)
        ELSE regexp_replace(a.phone,'[^0-9]','','g') END INTO target_phone FROM "Account" a WHERE a.id=item.owner;
      target:=md5(item.tenant||':native-direct-history:'||item.owner);
      INSERT INTO "MessengerConversation" (id,"tenantId","type","personPhone","uei","accountId","recipientResolved","createdAt","updatedAt")
        VALUES(target,item.tenant,'DIRECT',COALESCE(target_phone,''),'',item.owner,TRUE,item.first_at,item.last_at);
    END IF;
    UPDATE "MessengerConversation" SET "recipientResolved"=TRUE,"updatedAt"=GREATEST("updatedAt",item.last_at) WHERE id=target;
    INSERT INTO "MessengerParticipant" (id,"conversationId","kind","refId","role")
      VALUES(md5(target||':professional'),target,'PROFESSIONAL',item.tenant,'OWNER')
      ON CONFLICT ("conversationId","kind","refId") DO UPDATE SET "leftAt"=NULL;
    SELECT id INTO personp FROM "MessengerParticipant" WHERE "conversationId"=target AND "kind"='PERSON' AND "leftAt" IS NULL
      ORDER BY ("refId"=item.owner) DESC,"joinedAt",id LIMIT 1;
    IF personp IS NULL THEN
      INSERT INTO "MessengerParticipant" (id,"conversationId","kind","refId","role")
        VALUES(md5(target||':account:'||item.owner),target,'PERSON',item.owner,'MEMBER')
        ON CONFLICT ("conversationId","kind","refId") DO UPDATE SET "leftAt"=NULL
        RETURNING id INTO personp;
    END IF;
    SELECT id INTO pp FROM "MessengerParticipant" WHERE "conversationId"=target AND "kind"='PROFESSIONAL'
      AND "refId"=item.tenant AND "leftAt" IS NULL LIMIT 1;
    UPDATE "CommunicationMessage" m SET "conversationId"=target,
      "authorParticipantId"=CASE WHEN m."direction"='inbound' THEN personp ELSE pp END,
      "reactions"=CASE WHEN jsonb_typeof(m."reactions")='array' AND m."conversationId" IS DISTINCT FROM target THEN
        COALESCE((SELECT jsonb_agg(DISTINCT CASE WHEN p."kind"='PROFESSIONAL' THEN jsonb_set(r.value,'{participantId}',to_jsonb(pp))
          WHEN p."kind"='PERSON' THEN jsonb_set(r.value,'{participantId}',to_jsonb(personp)) ELSE r.value END)
          FROM jsonb_array_elements(m."reactions") r(value)
          LEFT JOIN "MessengerParticipant" p ON p.id=r.value->>'participantId' AND p."conversationId"=m."conversationId"),'[]'::jsonb)
        ELSE m."reactions" END,
      "poll"=CASE WHEN jsonb_typeof(m.poll->'options')='array' AND m."conversationId" IS DISTINCT FROM target THEN
        jsonb_set(m.poll,'{options}',COALESCE((SELECT jsonb_agg(
          CASE WHEN jsonb_typeof(o.value->'votes')='array' THEN jsonb_set(o.value,'{votes}',
            COALESCE((SELECT jsonb_agg(DISTINCT CASE WHEN p."kind"='PROFESSIONAL' THEN pp
              WHEN p."kind"='PERSON' THEN personp ELSE v.id END)
              FROM jsonb_array_elements_text(o.value->'votes') v(id)
              LEFT JOIN "MessengerParticipant" p ON p.id=v.id AND p."conversationId"=m."conversationId"),'[]'::jsonb))
            ELSE o.value END ORDER BY o.ord)
          FROM jsonb_array_elements(m.poll->'options') WITH ORDINALITY o(value,ord)),'[]'::jsonb))
        ELSE m.poll END
      WHERE m."tenantId"=item.tenant AND m."accountId"=item.owner AND m."recipientResolved"
        AND m."purpose"='DIRECT' AND m."channel" IN ('IN_APP','PUSH') AND m."direction" IN ('inbound','outbound')
        AND (m."conversationId" IS NULL OR EXISTS(SELECT 1 FROM "MessengerConversation" c
          WHERE c.id=m."conversationId" AND c."tenantId"=item.tenant AND c."type"='DIRECT'))
        AND (m."conversationId" IS DISTINCT FROM target OR m."authorParticipantId" IS NULL);
  END LOOP;
END $$;

-- Existing duplicate direct dialogs may only be removed when empty. Preserve
-- any still-unproven or external source message; it remains in legacy history.
-- If an old duplicate still has such messages, keep it as an unbound legacy
-- container rather than deleting the source history.
WITH ranked AS (
  SELECT c.id,c."accountId",c."tenantId",ROW_NUMBER() OVER(PARTITION BY c."tenantId",c."accountId"
    ORDER BY EXISTS(SELECT 1 FROM "CommunicationMessage" m WHERE m."conversationId"=c.id AND m."accountId"=c."accountId"
      AND m."recipientResolved" AND m."purpose"='DIRECT' AND m."channel" IN ('IN_APP','PUSH')) DESC,c."createdAt",c.id) AS rn
  FROM "MessengerConversation" c WHERE c."type"='DIRECT' AND c."accountId" IS NOT NULL
), duplicates AS (SELECT id FROM ranked WHERE rn>1), removed AS (
  DELETE FROM "MessengerConversation" c USING duplicates d
  WHERE c.id=d.id AND NOT EXISTS(SELECT 1 FROM "CommunicationMessage" m WHERE m."conversationId"=c.id)
    AND NOT EXISTS(SELECT 1 FROM "CommunicationMessage" m JOIN "MessengerParticipant" p ON p.id=m."authorParticipantId"
      WHERE p."conversationId"=c.id)
  RETURNING c.id
)
UPDATE "MessengerConversation" c SET "accountId"=NULL,"recipientResolved"=TRUE,"personPhone"='',"uei"=''
FROM duplicates d WHERE c.id=d.id AND NOT EXISTS(SELECT 1 FROM removed r WHERE r.id=c.id);
DROP INDEX "MessengerConversation_direct_account_key";
CREATE UNIQUE INDEX "MessengerConversation_direct_account_key"
ON "MessengerConversation" ("tenantId","accountId") WHERE "type"='DIRECT' AND "accountId" IS NOT NULL;

COMMIT;
