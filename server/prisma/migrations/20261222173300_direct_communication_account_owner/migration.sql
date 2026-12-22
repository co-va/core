-- Direct-dialog ownership is immutable account provenance, not a mutable phone.
ALTER TABLE "MessengerConversation" ADD COLUMN "accountId" TEXT REFERENCES "Account"(id) ON DELETE CASCADE,
 ADD COLUMN "recipientResolved" BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE "CommunicationMessage" ADD COLUMN "accountId" TEXT REFERENCES "Account"(id) ON DELETE CASCADE,
 ADD COLUMN "recipientResolved" BOOLEAN NOT NULL DEFAULT FALSE;

-- This is intentionally conservative: a newly acquired phone cannot prove an
-- older message; an explicit conflicting Person account also cannot be merged.
CREATE OR REPLACE FUNCTION communication_legacy_account_id(p_tenant TEXT,p_phone TEXT,p_uei TEXT,p_created TIMESTAMP)
RETURNS TEXT STABLE LANGUAGE plpgsql AS $$
DECLARE owner_id TEXT;
BEGIN
  IF p_phone IS NULL OR p_phone='' THEN RETURN NULL; END IF;
  SELECT c."accountId" INTO owner_id
  FROM "AccountContact" c JOIN "Account" a ON a.id=c."accountId"
  WHERE c."type"='PHONE' AND c."isPrimary" AND c."value"=p_phone
    AND c."createdAt"<=p_created AND c."updatedAt"<=p_created AND a."createdAt"<=p_created
    AND CASE WHEN length(regexp_replace(a."phone",'[^0-9]','','g'))=10 THEN '7'||regexp_replace(a."phone",'[^0-9]','','g')
      WHEN length(regexp_replace(a."phone",'[^0-9]','','g'))=11 AND left(regexp_replace(a."phone",'[^0-9]','','g'),1)='8'
        THEN '7'||substring(regexp_replace(a."phone",'[^0-9]','','g') FROM 2)
      ELSE regexp_replace(a."phone",'[^0-9]','','g') END=p_phone;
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

UPDATE "MessengerConversation" c
SET "accountId"=communication_legacy_account_id(c."tenantId",c."personPhone",c."uei",c."createdAt"),"recipientResolved"=TRUE
WHERE c."type"='DIRECT' AND c."accountId" IS NULL;
UPDATE "CommunicationMessage" m
SET "accountId"=communication_legacy_account_id(m."tenantId",m."personPhone",m."uei",m."createdAt"),"recipientResolved"=TRUE
WHERE m."purpose"='DIRECT' AND m."accountId" IS NULL AND (m."conversationId" IS NULL OR EXISTS(
  SELECT 1 FROM "MessengerConversation" c WHERE c.id=m."conversationId" AND c."type"='DIRECT'));

-- Keep original phone/UEI uniqueness for genuinely unbound historical
-- conversations. Two different accounts that held the same phone are distinct.
DROP INDEX "MessengerConversation_direct_identity_key";
CREATE UNIQUE INDEX "MessengerConversation_direct_unbound_identity_key"
ON "MessengerConversation" ("tenantId",COALESCE(NULLIF("uei",''),NULLIF("personPhone",'')))
WHERE "type"='DIRECT' AND "accountId" IS NULL AND ("uei"<>'' OR "personPhone"<>'');
CREATE UNIQUE INDEX "MessengerConversation_direct_account_key"
ON "MessengerConversation" ("tenantId","accountId","uei")
WHERE "type"='DIRECT' AND "accountId" IS NOT NULL;
CREATE INDEX "CommunicationMessage_account_direct_idx"
ON "CommunicationMessage" ("accountId","tenantId","createdAt" DESC) WHERE "purpose"='DIRECT';

-- Intentional Professional UEI links may share an already-owned thread, but
-- neither a raw phone nor an unverified caller-provided UEI grants access.
CREATE OR REPLACE FUNCTION communication_account_can_read(p_tenant TEXT,p_owner TEXT,p_uei TEXT,p_caller TEXT)
RETURNS BOOLEAN STABLE LANGUAGE SQL AS $$
 SELECT COALESCE(p_owner=p_caller,FALSE) OR (
  p_owner IS NOT NULL AND COALESCE(p_uei,'')<>'' AND
  EXISTS(SELECT 1 FROM "UeiState" s WHERE s."tenantId"=p_tenant
    AND EXISTS(SELECT 1 FROM "Person" p WHERE p."tenantId"=p_tenant AND p."data"->'accounts' ? p_owner
      AND s."data"->'relations'->>('person:'||p."key")=p_uei
      AND s."data"->'entities'->p_uei->'members' ? ('person:'||p."key"))
    AND EXISTS(SELECT 1 FROM "Person" p WHERE p."tenantId"=p_tenant AND p."data"->'accounts' ? p_caller
      AND s."data"->'relations'->>('person:'||p."key")=p_uei
      AND s."data"->'entities'->p_uei->'members' ? ('person:'||p."key"))))
$$;
