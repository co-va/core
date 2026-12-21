BEGIN;

-- Debt belongs to the exact record, not to an amount, date, or displayed name.
-- Only a physical record deletion reaches this trigger; cancellation and
-- no-show are updates and retain their accounting and history.
CREATE FUNCTION "purge_deleted_record_personal_debt"()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  DELETE FROM "LoyaltyPersonalAccountDebt"
  WHERE "tenantId" = OLD."tenantId"
    AND "sourceType" = 'record'
    AND "sourceId" = OLD."recordId";
  RETURN OLD;
END;
$$;

CREATE TRIGGER "BusinessRecord_purge_personal_debt"
AFTER DELETE ON "BusinessRecord"
FOR EACH ROW EXECUTE FUNCTION "purge_deleted_record_personal_debt"();

-- Repair pre-existing rows only when the immutable history proves that
-- this exact record (in this tenant) was permanently deleted after the debt
-- was created and there is no current record with that ID.
DELETE FROM "LoyaltyPersonalAccountDebt" AS debt
WHERE debt."sourceType" = 'record'
  AND NOT EXISTS (
    SELECT 1
    FROM "BusinessRecord" AS live
    WHERE live."tenantId" = debt."tenantId"
      AND live."recordId" = debt."sourceId"
  )
  AND EXISTS (
    SELECT 1
    FROM "BusinessHistoryEvent" AS h
    WHERE h."tenantId" = debt."tenantId"
      AND h."recordId" = debt."sourceId"
      AND h."entityId" = debt."sourceId"
      AND h."entityType" = 'record'
      AND h."eventType" = 'delete'
      AND h."data" ? 'deleted'
      AND h."recordedAt" >= debt."createdAt"
  );

COMMIT;
