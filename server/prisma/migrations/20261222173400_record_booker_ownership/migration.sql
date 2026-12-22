-- Retain a proven historical creator without rewriting immutable visit JSON.
CREATE TABLE "RecordBookerOwnership" (
  "tenantId" TEXT NOT NULL,
  "recordId" TEXT NOT NULL,
  "accountId" TEXT REFERENCES "Account"(id) ON DELETE CASCADE, -- NULL is a proved-unresolved/ambiguous historical fact
  PRIMARY KEY ("tenantId","recordId"),
  FOREIGN KEY ("tenantId","recordId") REFERENCES "BusinessRecord"("tenantId","recordId") ON DELETE CASCADE
);
CREATE INDEX "RecordBookerOwnership_account_idx" ON "RecordBookerOwnership"("accountId","tenantId");

CREATE OR REPLACE FUNCTION record_booker_phone(raw TEXT) RETURNS TEXT IMMUTABLE LANGUAGE SQL AS $$
 SELECT CASE WHEN length(digits)=10 THEN '7'||digits
   WHEN length(digits)=11 AND left(digits,1)='8' THEN '7'||substring(digits FROM 2)
   ELSE digits END
 FROM (SELECT regexp_replace(COALESCE(raw,''),'[^0-9]','','g') AS digits) q
$$;
CREATE INDEX "BusinessRecord_legacy_booker_phone_idx"
  ON "BusinessRecord"(record_booker_phone("data"#>>'{createdBy,booker,phone}'))
  WHERE btrim(COALESCE("data"#>>'{createdBy,accountId}',''))=''
    AND btrim(COALESCE("data"#>>'{createdBy,booker,accountId}',''))='';
CREATE INDEX "BusinessRecord_legacy_booker_email_idx"
  ON "BusinessRecord"(lower(btrim(COALESCE("data"#>>'{createdBy,booker,email}',''))))
  WHERE btrim(COALESCE("data"#>>'{createdBy,accountId}',''))=''
    AND btrim(COALESCE("data"#>>'{createdBy,booker,accountId}',''))='';

CREATE OR REPLACE FUNCTION record_legacy_booker_account_id(record_data JSONB,created TIMESTAMP)
RETURNS TEXT STABLE LANGUAGE plpgsql AS $$
DECLARE v_phone TEXT; v_mail TEXT; owner_id TEXT; owners INTEGER;
BEGIN
  IF btrim(COALESCE(record_data#>>'{createdBy,accountId}',''))<>''
    OR btrim(COALESCE(record_data#>>'{createdBy,booker,accountId}',''))<>'' THEN RETURN NULL; END IF;
  v_phone=record_booker_phone(record_data#>>'{createdBy,booker,phone}');
  v_mail=lower(btrim(COALESCE(record_data#>>'{createdBy,booker,email}','')));
  IF v_phone='' AND v_mail='' THEN RETURN NULL; END IF;
  SELECT COUNT(DISTINCT a.id)::int,MIN(a.id) INTO owners,owner_id
  FROM "AccountContact" c JOIN "Account" a ON a.id=c."accountId"
  WHERE c."isPrimary" AND a."createdAt"<=created AND c."createdAt"<=created AND c."updatedAt"<=created
    AND ((c."type"='PHONE' AND v_phone<>'' AND c."value"=v_phone AND record_booker_phone(a."phone")=v_phone)
      OR (c."type"='EMAIL' AND v_mail<>'' AND c."value"=v_mail AND lower(btrim(a."email"))=v_mail
        AND a."emailVerifiedAt" IS NOT NULL AND a."emailVerifiedAt"<=created));
  IF owners=1 THEN RETURN owner_id; END IF;
  -- Conflicting contact owners are not evidence of who created the visit.
  RETURN NULL;
END;
$$;

INSERT INTO "RecordBookerOwnership"("tenantId","recordId","accountId")
SELECT r."tenantId",r."recordId",proven.owner
FROM "BusinessRecord" r
CROSS JOIN LATERAL (SELECT record_legacy_booker_account_id(r."data",r."createdAt") AS owner) proven
WHERE btrim(COALESCE(r."data"#>>'{createdBy,accountId}',''))=''
  AND btrim(COALESCE(r."data"#>>'{createdBy,booker,accountId}',''))=''
  AND (record_booker_phone(r."data"#>>'{createdBy,booker,phone}')<>'' OR btrim(COALESCE(r."data"#>>'{createdBy,booker,email}',''))<>'')
ON CONFLICT DO NOTHING;
