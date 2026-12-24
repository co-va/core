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
