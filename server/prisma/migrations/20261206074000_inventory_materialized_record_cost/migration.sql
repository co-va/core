-- One price timeline, materialized expense amounts.
-- Reads never revisit the timeline. Only changed price periods or record dates
-- update affected record consumption lines; physical quantities/lots/receipts
-- and all purchase/cash documents are preserved.
BEGIN;

CREATE FUNCTION inventory_cost_rate_at(account_id TEXT, item_id TEXT, expense_day DATE)
RETURNS NUMERIC LANGUAGE sql STABLE AS $$
  SELECT COALESCE(
    (SELECT p."unitCost" FROM "InventoryUnitCostPeriod" p
      WHERE p."tenantId"=account_id AND p."inventoryItemId"=item_id
        AND p."unitCost" IS NOT NULL AND p."effectiveFrom"<=expense_day
      ORDER BY p."effectiveFrom" DESC LIMIT 1),
    (SELECT p."unitCost" FROM "InventoryUnitCostPeriod" p
      WHERE p."tenantId"=account_id AND p."inventoryItemId"=item_id
        AND p."unitCost" IS NOT NULL
      ORDER BY p."effectiveFrom" ASC LIMIT 1)
  )
$$;

-- Revalue one item and one affected interval; the first known price extends
-- to the beginning of time, and the next known price closes the interval.
CREATE FUNCTION inventory_refresh_record_cost_interval(account_id TEXT, item_id TEXT, boundary DATE)
RETURNS VOID LANGUAGE plpgsql AS $$
DECLARE start_day DATE;
  end_day DATE;
  rate NUMERIC;
BEGIN
  -- Serialize against posting of new expenses of this item.
  PERFORM 1 FROM "InventoryItem" WHERE "tenantId"=account_id AND "id"=item_id FOR UPDATE;
  IF NOT FOUND THEN RETURN; END IF;
  IF EXISTS(SELECT 1 FROM "InventoryUnitCostPeriod" p
      WHERE p."tenantId"=account_id AND p."inventoryItemId"=item_id
      AND p."unitCost" IS NOT NULL AND p."effectiveFrom"<boundary)
    THEN start_day:=boundary;
  ELSE start_day:=NULL; END IF;
  SELECT min(p."effectiveFrom") INTO end_day FROM "InventoryUnitCostPeriod" p
    WHERE p."tenantId"=account_id AND p."inventoryItemId"=item_id
      AND p."unitCost" IS NOT NULL AND p."effectiveFrom">boundary;
  rate:=inventory_cost_rate_at(account_id,item_id,boundary);

  UPDATE "InventoryMovementLine" line
    SET "unitCost"=coalesce(rate,0), "amount"=round(line."quantity"*coalesce(rate,0),4),
        "costKnown"=(rate IS NOT NULL)
    FROM "InventoryMovement" movement
    LEFT JOIN "BusinessRecord" record
      ON record."tenantId"=movement."tenantId"
      AND record."recordId"=coalesce(nullif(movement."recordId",''),
        CASE WHEN movement."sourceType"='record-consumption' THEN nullif(movement."sourceId",'') END)
    WHERE line."tenantId"=account_id AND line."inventoryItemId"=item_id
      AND movement."id"=line."inventoryMovementId" AND movement."tenantId"=account_id
      AND movement."status"='completed'
      AND (movement."recordId"<>'' OR (movement."sourceType"='record-consumption' AND movement."sourceId"<>''))
      AND ((movement."kind"='CONSUMPTION' AND line."direction"='OUT')
        OR (movement."kind"='CORRECTION' AND movement."sourceType"='record-consumption'))
      AND (start_day IS NULL OR coalesce(nullif(left(record."data"->>'date',10),''),movement."occurredAt"::date::text)>=start_day::text)
      AND (end_day IS NULL OR coalesce(nullif(left(record."data"->>'date',10),''),movement."occurredAt"::date::text)<end_day::text)
      AND (line."unitCost",line."amount",line."costKnown") IS DISTINCT FROM
        (coalesce(rate,0),round(line."quantity"*coalesce(rate,0),4),rate IS NOT NULL);
END $$;

CREATE FUNCTION inventory_materialize_changed_cost_period()
RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='UPDATE' THEN
    IF (NEW."tenantId",NEW."inventoryItemId",NEW."effectiveFrom",NEW."unitCost")
        IS NOT DISTINCT FROM (OLD."tenantId",OLD."inventoryItemId",OLD."effectiveFrom",OLD."unitCost")
      THEN RETURN NULL; END IF;
    IF (NEW."tenantId",NEW."inventoryItemId",NEW."effectiveFrom")
        IS DISTINCT FROM (OLD."tenantId",OLD."inventoryItemId",OLD."effectiveFrom")
      AND OLD."unitCost" IS NOT NULL
      THEN PERFORM inventory_refresh_record_cost_interval(OLD."tenantId",OLD."inventoryItemId",OLD."effectiveFrom"); END IF;
    IF NEW."unitCost" IS NOT NULL OR OLD."unitCost" IS NOT NULL
      THEN PERFORM inventory_refresh_record_cost_interval(NEW."tenantId",NEW."inventoryItemId",NEW."effectiveFrom"); END IF;
  ELSIF TG_OP='INSERT' THEN
    IF NEW."unitCost" IS NOT NULL
      THEN PERFORM inventory_refresh_record_cost_interval(NEW."tenantId",NEW."inventoryItemId",NEW."effectiveFrom"); END IF;
  ELSIF TG_OP='DELETE' THEN
    IF OLD."unitCost" IS NOT NULL
      THEN PERFORM inventory_refresh_record_cost_interval(OLD."tenantId",OLD."inventoryItemId",OLD."effectiveFrom"); END IF;
  END IF;
  RETURN NULL;
END $$;
CREATE TRIGGER inventory_materialized_record_cost
AFTER INSERT OR UPDATE OR DELETE ON "InventoryUnitCostPeriod"
FOR EACH ROW EXECUTE FUNCTION inventory_materialize_changed_cost_period();

-- If a saved visit is rescheduled, use its new date once at write time.
CREATE FUNCTION inventory_materialize_rescheduled_record_cost()
RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
  IF NEW."data"->>'date' IS NOT DISTINCT FROM OLD."data"->>'date' THEN RETURN NULL; END IF;
  IF coalesce(NEW."data"->>'date','') !~ '^\d{4}-\d{2}-\d{2}$' THEN RETURN NULL; END IF;
  PERFORM 1 FROM "InventoryItem" item WHERE item."tenantId"=NEW."tenantId"
    AND EXISTS (SELECT 1 FROM "InventoryMovementLine" line JOIN "InventoryMovement" movement
      ON movement."id"=line."inventoryMovementId" AND movement."tenantId"=line."tenantId"
      WHERE line."tenantId"=NEW."tenantId" AND line."inventoryItemId"=item."id"
        AND movement."recordId"=NEW."recordId"
        AND (movement."kind"='CONSUMPTION' OR (movement."kind"='CORRECTION' AND movement."sourceType"='record-consumption')))
    ORDER BY item."id" FOR UPDATE;
  WITH affected AS MATERIALIZED (
    SELECT line."id",line."quantity",inventory_cost_rate_at(line."tenantId",line."inventoryItemId",(NEW."data"->>'date')::date) AS rate
    FROM "InventoryMovementLine" line JOIN "InventoryMovement" movement ON movement."id"=line."inventoryMovementId"
    WHERE line."tenantId"=NEW."tenantId" AND movement."tenantId"=NEW."tenantId"
      AND movement."recordId"=NEW."recordId" AND movement."status"='completed'
      AND ((movement."kind"='CONSUMPTION' AND line."direction"='OUT') OR
        (movement."kind"='CORRECTION' AND movement."sourceType"='record-consumption'))
  )
  UPDATE "InventoryMovementLine" line SET "unitCost"=coalesce(a.rate,0),
    "amount"=round(a."quantity"*coalesce(a.rate,0),4),"costKnown"=(a.rate IS NOT NULL)
  FROM affected a WHERE line."id"=a."id" AND
    (line."unitCost",line."amount",line."costKnown") IS DISTINCT FROM
    (coalesce(a.rate,0),round(a."quantity"*coalesce(a.rate,0),4),a.rate IS NOT NULL);
  RETURN NULL;
END $$;
CREATE TRIGGER inventory_record_date_cost
AFTER UPDATE OF "data" ON "BusinessRecord"
FOR EACH ROW EXECUTE FUNCTION inventory_materialize_rescheduled_record_cost();

-- One-time repair of obsolete saved expense amounts. Only record-related
-- costs with a known price timeline are changed; original ledger quantities
-- and actual acquisitions are retained. The normal open path never repairs.
WITH affected AS MATERIALIZED (
  SELECT line."id",line."quantity",inventory_cost_rate_at(line."tenantId",line."inventoryItemId",
    CASE WHEN coalesce(record."data"->>'date','') ~ '^\d{4}-\d{2}-\d{2}$'
      THEN (record."data"->>'date')::date ELSE movement."occurredAt"::date END) AS rate
  FROM "InventoryMovementLine" line
  JOIN "InventoryMovement" movement ON movement."id"=line."inventoryMovementId" AND movement."tenantId"=line."tenantId"
  LEFT JOIN "BusinessRecord" record ON record."tenantId"=movement."tenantId"
    AND record."recordId"=coalesce(nullif(movement."recordId",''),
      CASE WHEN movement."sourceType"='record-consumption' THEN nullif(movement."sourceId",'') END)
  WHERE movement."status"='completed'
    AND (movement."recordId"<>'' OR (movement."sourceType"='record-consumption' AND movement."sourceId"<>''))
    AND ((movement."kind"='CONSUMPTION' AND line."direction"='OUT')
      OR (movement."kind"='CORRECTION' AND movement."sourceType"='record-consumption'))
)
UPDATE "InventoryMovementLine" line SET "unitCost"=a.rate,"amount"=round(a."quantity"*a.rate,4),"costKnown"=true
FROM affected a WHERE line."id"=a."id" AND a.rate IS NOT NULL
  AND (line."unitCost",line."amount",line."costKnown") IS DISTINCT FROM
    (a.rate,round(a."quantity"*a.rate,4),true);
COMMIT;
