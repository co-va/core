// Identity-only corrections of an existing procedure: no price, payment or stock calculations.
import { ConflictException } from '@nestjs/common';

type Row = Record<string, any>;
const obj = (value: unknown): Row => value && typeof value === 'object' && !Array.isArray(value) ? value as Row : {};
const arr = (value: unknown): Row[] => Array.isArray(value) ? value.map(obj) : [];
const text = (value: unknown) => String(value ?? '').trim();
const fail = () => { throw new ConflictException('Связи услуг изменились. Обновите запись и повторите.'); };

export type ProcedureIdentity = { id: string; name: string };

export function remapRecordProcedure(record: Row, oldId: string, next: ProcedureIdentity) {
  const procedures = arr(record.procedures);
  const old = procedures.filter(row => text(row.id) === oldId);
  if (old.length !== 1 || procedures.some(row => text(row.id) === next.id)) fail();
  const result: Row = {
    ...record,
    procedures: procedures.map(row => text(row.id) === oldId ? { ...row, id: next.id, name: next.name } : row),
  };
  // Only the attachment key changes. Exact amounts, products, groups, notes and
  // posted state continue to describe the actual visit.
  for (const key of ['consumableTemplates', 'consumptionGroupExpenses']) {
    if (!Array.isArray(record[key])) continue;
    const rows = arr(record[key]);
    if (rows.some(row => text(row.procedureId) === next.id)) fail();
    result[key] = rows.map(row => text(row.procedureId) === oldId ? { ...row, procedureId: next.id } : row);
  }
  return result;
}

export function remapRecordSettlement(value: unknown, oldId: string, next: ProcedureIdentity) {
  const settlement = obj(value);
  if (!Array.isArray(settlement.items)) return value;
  const items = arr(settlement.items);
  const identity = (row: Row) => text(row.sourceType || 'procedure') === 'procedure' ? text(row.sourceId || row.id) : '';
  if (items.some(row => identity(row) === oldId) && items.some(row => identity(row) === next.id)) fail();
  return { ...settlement, items: items.map(row => identity(row) !== oldId ? row : {
    ...row, ...(text(row.sourceId) ? { sourceId: next.id } : { id: next.id, sourceId: next.id }), name: next.name,
  }) };
}

export function remapRecordFinanceOperation(value: unknown, oldId: string, next: ProcedureIdentity) {
  const data = obj(value);
  const result: Row = { ...data };
  if (data.settlement && typeof data.settlement === 'object') result.settlement = remapRecordSettlement(data.settlement, oldId, next);
  if (Array.isArray(data.positionMovements)) {
    const rows = arr(data.positionMovements);
    const isPosition = (row: Row, id: string) => text(row.positionType) === 'procedure' && text(row.positionId) === id;
    if (rows.some(row => isPosition(row, oldId)) && rows.some(row => isPosition(row, next.id))) fail();
    result.positionMovements = rows.map(row => {
      if (text(row.positionType) !== 'procedure') return row;
      let key: unknown;
      try { key = JSON.parse(text(row.positionKey)); } catch {}
      const keyMatches = Array.isArray(key) && key.length === 3 && key[0] === 'procedure' && key[1] === oldId && Number.isSafeInteger(key[2]);
      if (!keyMatches && !isPosition(row, oldId)) return row;
      if (!keyMatches || !isPosition(row, oldId)) fail();
      return { ...row, positionId: next.id, positionName: next.name, positionKey: JSON.stringify(['procedure',next.id,(key as any[])[2]]) };
    });
  }
  return result;
}

// A stale draft/pay command must not overwrite the identity after a correction.
export function assertCorrectedRecordSettlement(record: unknown, settlement: unknown) {
  const fact = obj(record);
  if (!text(fact.procedureCorrectionRevision)) return;
  const expected = arr(fact.procedures).map(row => text(row.id)).sort();
  const received = arr(obj(settlement).items).filter(row => text(row.sourceType || 'procedure') === 'procedure')
    .map(row => text(row.sourceId || row.id)).sort();
  if (JSON.stringify(expected) !== JSON.stringify(received)) fail();
}
