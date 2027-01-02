import { remapRecordProcedure, remapRecordSettlement, remapRecordFinanceOperation } from './record-procedure-correction';
import { planProfessionalStock, requestedRecipeItems } from '../inventory/professional-record-stock-plan';
import { readProfessionalRecordStockFacts } from '../inventory/professional-record-stock-facts';
import { captureOwnedState, restoreOwnedState, TransferState } from '../data-transfer/restore-state';
import { zonedDateTimeToDate } from '../../../core/time/zone.js';
import { BadRequestException, ConflictException, Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import { PrismaService } from '../prisma.service';
import { FinanceService } from '../finance/finance.service';
import { resolveAccountRecordPriceCondition, resolveSelectedRecordProgramPricePercent, visitDatePriceMoment } from '../loyalty/price-condition';
import { ProcedureService } from '../procedure/procedure.service';
import { TimeService } from '../time/time.service';
import { InventoryService } from '../inventory/inventory.service';

type JsonObject = Record<string, any>;
type RecordCreatePlan = { record: JsonObject; event: JsonObject; settlement: JsonObject; position?: number;
  createHistory: boolean; publicBooking: boolean; historicalOwnerEntry: boolean };

function objectValue(value: unknown): JsonObject {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as JsonObject : {};
}

function arrayValue(value: unknown): any[] {
  return Array.isArray(value) ? value : [];
}

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value));
}

function text(value: unknown) {
  return String(value ?? '').trim();
}

function dateValue(value: unknown) {
  return text(value).slice(0, 10);
}

function json(value: unknown): Prisma.InputJsonValue {
  return clone(value) as Prisma.InputJsonValue;
}

function stable(value: any): any {
  if (Array.isArray(value)) return value.map(stable);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.keys(value).sort().map((key) => [key, stable(value[key])]));
}

function sameJson(left: unknown, right: unknown) {
  return JSON.stringify(stable(left)) === JSON.stringify(stable(right));
}

function nullableObject(value: unknown): JsonObject | null {
  const source = objectValue(value);
  return Object.keys(source).length ? clone(source) : null;
}

function groupCapacityFromProcedures(items: JsonObject[]) {
  if (!items.length) return 1;
  const capacities = items.map((item) => {
    const enabled = item?.groupBooking?.enabled === true;
    if (!enabled) return 1;
    return Math.max(2, Math.min(999, Math.floor(Number(item?.groupBooking?.capacity) || 2)));
  });
  return capacities.every((value) => value >= 2) ? Math.min(...capacities) : 1;
}

function normalizeGroup(value: unknown, fallbackPerson: unknown, allowedCapacity: number) {
  const capacity = Math.max(1, Math.floor(Number(allowedCapacity) || 1));
  if (capacity < 2) return null;
  const source = objectValue(value);
  const participants: JsonObject[] = [];
  const seen = new Set<string>();
  const push = (raw: unknown) => {
    if (participants.length >= capacity) return;
    const person = objectValue(raw);
    const key = text(person.key) || text(person.id);
    if (!key || seen.has(key)) return;
    seen.add(key);
    participants.push({
      key: text(person.key),
      id: text(person.id),
      name: text(person.name),
      surname: text(person.surname),
      phone: text(person.phone),
    });
  };
  arrayValue(source.participants).forEach(push);
  if (!participants.length) push(fallbackPerson);
  return { capacity, participants };
}

@Injectable()
export class RecordService {
  transferState(tx: Prisma.TransactionClient, tenantId: string) { return captureOwnedState(tx, tenantId, ['BusinessRecord', 'BusinessRecordEvent', 'BookingRequest']); }
  restoreTransfer(tx: Prisma.TransactionClient, tenantId: string, before: TransferState, after: TransferState, checkOnly = false) { return restoreOwnedState(tx,tenantId,['BusinessRecord', 'BusinessRecordEvent', 'BookingRequest'],before,after,checkOnly); }

  constructor(
    private readonly prisma: PrismaService,
    private readonly time: TimeService,
    private readonly finance: FinanceService,
    private readonly procedures: ProcedureService,
    private readonly inventory: InventoryService,
  ) {}

  private subject(person: JsonObject) {
    return {
      personId: text(person?.id),
      personKey: text(person?.key),
      name: text(person?.name),
      surname: text(person?.surname),
    };
  }

  private appointment(record: JsonObject) {
    return {
      date: dateValue(record?.date),
      workplaceId: text(record?.workplaceId),
      from: text(record?.from),
      to: text(record?.to),
    };
  }

  private settlementSources(procedures: JsonObject[], products: JsonObject[]): JsonObject[] {
    return [
      ...procedures.map((item) => ({ ...item, sourceType: 'procedure', sourceId: text(item?.id) })),
      ...products.map((item) => ({ ...item, sourceType: 'product', sourceId: text(item?.id) })),
    ];
  }

  private async pricePercent(tenantId: string, person: JsonObject, loyaltyProgram: unknown, visitDate: unknown) {
    return (await resolveSelectedRecordProgramPricePercent(
      this.prisma, tenantId, person, loyaltyProgram, visitDatePriceMoment(visitDate),
    )).percent;
  }

  async bookingSettlement(tenantId: string, person: JsonObject, visitDate: unknown, procedures: JsonObject[],
    products: JsonObject[] = [], loyaltyProgram: unknown = null, accountBooking = false) {
    const items = this.settlementSources(procedures, products);
    if (accountBooking && !text(objectValue(loyaltyProgram).type)) {
      const condition = await resolveAccountRecordPriceCondition(this.prisma, tenantId, person, visitDatePriceMoment(visitDate));
      // Personal percentages are per-item corrections, not locked program
      // percentages. Match the existing Professional Settlement contract.
      if (condition.source?.type === 'personal') {
        return this.finance.calculateSettlement(items.map(item => ({
          ...item, correctionMode: 'percent', correctionPercent: condition.percent,
        })), 0);
      }
      return this.finance.calculateSettlement(items, condition.percent);
    }
    return this.finance.calculateSettlement(items, await this.pricePercent(tenantId, person, loyaltyProgram, visitDate));
  }

  private async lockBookingSchedule(tx: Prisma.TransactionClient, tenantId: string, workplaceId: string, date: string) {
    // All ordinary record writers for a workplace/day share one transaction
    // lock. Recheck availability after acquiring it, not just before saving.
    await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtext(${tenantId}), hashtext(${'booking:'+workplaceId+':'+date}))::text`;
  }

  private async validateAvailability(
    tenantId: string,
    { date, workplaceId, from, to }: { date: string; workplaceId: string; from: string; to: string },
    { excludeRecordId = '', excludeRequestId = '', publicBooking = false } = {},
    db: PrismaService | Prisma.TransactionClient = this.prisma,
  ) {
    const operationalRow = await db.businessOperationalState.findUnique({ where: { tenantId } });
    const operational = objectValue(operationalRow?.data);
    const day = arrayValue(operational.days)
      .find((item) => text(item?.workplaceId) === workplaceId && dateValue(item?.date) === date);
    if (!day) throw new ConflictException('Эта дата больше не доступна');

    const workplace = await db.workplace.findUnique({ where: { tenantId_key: { tenantId, key: workplaceId } } });
    const planFrom = text(day?.from) || text(workplace?.from);
    const planTo = text(day?.to) || text(workplace?.to);

    const [records, events, pending, calendarEvents] = await Promise.all([
      db.record.findMany({ where: { tenantId } }),
      db.recordEvent.findMany({ where: { tenantId } }),
      db.bookingRequest.findMany({
        where: {
          tenantId,
          workplaceKey: workplaceId,
          date,
          status: 'PENDING',
          ...(excludeRequestId ? { id: { not: excludeRequestId } } : {}),
        },
        select: { id: true, from: true, to: true },
      }),
      publicBooking ? db.event.findMany({ where: { tenantId, workplaceId, date },
        select: { id: true, from: true, to: true } }) : Promise.resolve([]),
    ]);
    const cancelled = new Set(events
      .filter((row) => text(objectValue(row.data).type) === 'cancelled')
      .map((row) => row.recordId));

    const recordUsages = records
      .map((row) => objectValue(row.data))
      .filter((record) => {
        const id = text(record?.id);
        return id
          && id !== excludeRecordId
          && !cancelled.has(id)
          && !['Отменил','Удалена'].includes(text(record?.historicalAction))
          && text(record?.workplaceId) === workplaceId
          && dateValue(record?.date) === date;
      })
      .map((record) => ({ id: text(record.id), from: text(record.from), to: text(record.to) }));

    const breaks = arrayValue(operational.breaks)
      .filter((item) => text(item?.workplaceId) === workplaceId && dateValue(item?.date) === date)
      .map((item) => ({ id: text(item?.id), from: text(item?.from), to: text(item?.to) }));

    const pendingUsages = pending.map((item) => ({ id: `booking-request:${item.id}`, from: item.from, to: item.to }));
    const result = this.time.checkAvailability({
      planFrom,
      planTo,
      from,
      to,
      usages: [...recordUsages, ...breaks, ...pendingUsages, ...calendarEvents],
    });
    if (!result.ok) {
      if (result.reason === 'outside-working-time') throw new ConflictException('Время находится вне рабочего графика');
      throw new ConflictException('Это время уже занято');
    }
  }

  private async prepareCreate(tenantId: string, input: JsonObject, position?: number,
    { createHistory = true, allowDirectWorkplaceLink = false } = {}): Promise<{ existing: JsonObject | null; plan: RecordCreatePlan | null }> {
    const id = text(input.id) || randomUUID();
    const sourceRequestId = text(input.sourceRequestId);
    if (sourceRequestId) {
      const existingRows = await this.prisma.record.findMany({ where: { tenantId } });
      const existing = existingRows.find((row) => text(objectValue(row.data).sourceRequestId) === sourceRequestId);
      if (existing) return { existing: objectValue(existing.data), plan: null };
    }
    const existingId = await this.prisma.record.findUnique({ where: { tenantId_recordId: { tenantId, recordId: id } } });
    if (existingId) return { existing: objectValue(existingId.data), plan: null };

    const date = dateValue(input.date);
    const workplaceId = text(input.workplaceId);
    const from = text(input.from);

    const requestedProcedures = arrayValue(input.procedures);
    const procedureIds = [...new Set(arrayValue(input.procedureIds).map(text).filter(Boolean).length
      ? arrayValue(input.procedureIds).map(text).filter(Boolean)
      : requestedProcedures.map((item) => text(item?.id)).filter(Boolean))];
    // The public Account and guest paths must honor the same Service visibility
    // flags. Professional Journal creates internal Records without this filter.
    const publicBooking = text(input.source) === 'online-booking' || text(input.source) === 'account-journal';
    if (publicBooking) {
      const workplace = await this.prisma.workplace.findUnique({ where: { tenantId_key: { tenantId, key: workplaceId } } });
      if (!workplace || workplace.deletedAt || (workplace.visibleInPublicBooking === false
        && !(text(input.source) === 'online-booking' && allowDirectWorkplaceLink))) {
        throw new BadRequestException('Рабочее пространство недоступно для онлайн-записи');
      }
    }
    let procedureSnapshots = requestedProcedures.map((item) => clone(objectValue(item)));
    if (procedureIds.length) {
      const canonical = await this.procedures.snapshots(tenantId, workplaceId, procedureIds, publicBooking);
      const requestedById = new Map(requestedProcedures.map((item) => [text(item?.id), objectValue(item)]));
      procedureSnapshots = canonical.map((item) => {
        const requested = requestedById.get(item.id);
        const requestedDuration = Number(requested?.duration);
        return {
          ...item,
          duration: Number.isFinite(requestedDuration) && requestedDuration > 0 ? requestedDuration : item.duration,
        };
      });
    }

    const totalDuration = procedureSnapshots.reduce((sum, item) => sum + Math.max(0, Number(item?.duration || 0)), 0);
    const startMinutes = this.time.timeToMinutes(from);
    const derivedTo = totalDuration > 0 && startMinutes != null
      ? this.time.minutesToTime(startMinutes + totalDuration)
      : '';
    const to = derivedTo || text(input.to);
    // Professional Journal may recreate historical visits without today's
    // working schedule. Public booking still follows ordinary availability.
    const historicalOwnerEntry = !publicBooking && date < new Date().toISOString().slice(0, 10);
    if (!historicalOwnerEntry) {
      await this.validateAvailability(tenantId, { date, workplaceId, from, to }, { excludeRequestId: sourceRequestId, publicBooking });
    }

    const products = arrayValue(input.products).map((item) => clone(objectValue(item)));
    let person = clone(objectValue(input.person));
    const group = normalizeGroup(input.group, person, groupCapacityFromProcedures(procedureSnapshots));
    if (group?.participants?.length) person = clone(group.participants[0]);
    const loyaltyProgram = nullableObject(input.loyaltyProgram);
    const settlement = await this.bookingSettlement(tenantId, person, date, procedureSnapshots, products, loyaltyProgram,
      text(input.source) === 'account-journal');

    const preparedSettlement = await this.finance.prepareRecordSettlement(settlement);
    const now = new Date().toISOString();
    const createdAt = text(input.createdAt) || now;
    const actor = clone(objectValue(input.createdBy ?? input.actor));
    const record = {
      id,
      date,
      workplaceId,
      from,
      to,
      person,
      group,
      procedures: procedureSnapshots,
      products,
      loyaltyProgram,
      source: text(input.source) || 'manual',
      sourceRequestId,
      createdBy: actor,
      createdAt,
      updatedAt: text(input.updatedAt) || createdAt,
    };
    const event = {
      id: randomUUID(),
      recordId: id,
      type: 'created',
      category: 'action',
      at: createdAt,
      source: record.source,
      actor,
      subject: this.subject(person),
      payload: { appointment: this.appointment(record) },
    };

    return { existing: null, plan: { record, event, settlement: preparedSettlement,
      position, createHistory, publicBooking, historicalOwnerEntry } };
  }

  private async persistCreate(tx: Prisma.TransactionClient, tenantId: string, plan: RecordCreatePlan) {
    const { record, event, settlement, createHistory, publicBooking, historicalOwnerEntry } = plan;
    const { id, date, workplaceId, from, to, sourceRequestId, person, products } = record;
    if (!historicalOwnerEntry) await this.lockBookingSchedule(tx, tenantId, workplaceId, date);
    // Duplicate request IDs retain existing idempotence even if two requests
    // arrived before the first transaction committed.
    if (sourceRequestId) {
      const existingRows = await tx.record.findMany({ where: { tenantId } });
      const existing = existingRows.find(row => text(objectValue(row.data).sourceRequestId) === sourceRequestId);
      if (existing) return objectValue(existing.data);
    }
    const existingId = await tx.record.findUnique({ where: { tenantId_recordId: { tenantId, recordId: id } } });
    if (existingId) return objectValue(existingId.data);
    if (!historicalOwnerEntry) {
      await this.validateAvailability(tenantId, { date, workplaceId, from, to }, { excludeRequestId: sourceRequestId, publicBooking }, tx);
    }
    const resolvedPosition = Number.isInteger(plan.position)
      ? Number(plan.position) : (await tx.record.count({ where: { tenantId } }));
    await this.inventory.syncRecordSalesInTx(tx, tenantId, id, products, {
      personKey: text(person?.key), workplaceKey: workplaceId,
    });
    await tx.record.create({ data: { tenantId, recordId: id, position: resolvedPosition, data: json(record) } });
    if (createHistory) await tx.recordEvent.create({
      data: { tenantId, eventId: event.id, recordId: id, position: 0, data: json(event) },
    });
    await this.finance.persistPreparedRecordSettlement(tx, tenantId, id, settlement);
    return record;
  }

  async create(tenantId: string, input: JsonObject, position?: number,
    options: { createHistory?: boolean; allowDirectWorkplaceLink?: boolean } = {}) {
    const prepared = await this.prepareCreate(tenantId, input, position, options);
    if (!prepared.plan) return prepared.existing!;
    const plan = prepared.plan;
    return this.prisma.$transaction(tx => this.persistCreate(tx, tenantId, plan));
  }

  async createBookingGroup(tenantId: string, inputs: JsonObject[], options: { allowDirectWorkplaceLink?: boolean; preliminaryId?: string; preliminarySnapshot?: Prisma.InputJsonValue }) {
    // Resolve every participant's authoritative price before the transaction;
    // persistence for the entire booking succeeds or rolls back as one unit.
    const prepared: Array<{ existing: JsonObject | null; plan: RecordCreatePlan | null }> = [];
    for (const input of inputs) prepared.push(await this.prepareCreate(tenantId, input, undefined, options));
    return this.prisma.$transaction(async tx => {
      if(options.preliminaryId) {
        const claim=await tx.preliminaryBooking.updateMany({where:{tenantId,id:options.preliminaryId,convertedAt:null,snapshot:options.preliminarySnapshot!==undefined?{equals:options.preliminarySnapshot}:{path:['deletedAt'],equals:Prisma.AnyNull}},data:{convertedAt:new Date()}});
        if(!claim.count)throw new ConflictException('Предварительная запись уже подтверждена, удалена или изменена');
      }
      const records = [];
      for (const item of prepared)
        records.push(item.plan ? await this.persistCreate(tx, tenantId, item.plan) : item.existing!);
      if(options.preliminaryId)await tx.preliminaryBooking.updateMany({where:{tenantId,id:options.preliminaryId},data:{recordIds:records.map(r=>text(r.id))}});
      return records;
    });
  }

  // Historical input stays inside the Record owner, without current availability,
  // loyalty repricing, inferred duration, booking requests or notification delivery.
  async importHistorical(tenantId: string, input: JsonObject, targetId: string, tx: Prisma.TransactionClient) {
    let id = targetId || randomUUID();
    let existing = await tx.record.findUnique({ where: { tenantId_recordId: { tenantId, recordId: id } } });
    if (targetId && !existing) throw new ConflictException('Перенесённая запись не найдена');
    if(input.appendProcedures && !existing) {
      const rows=await tx.record.findMany({where:{tenantId}});
      const matches=rows.filter(row=>{const data=objectValue(row.data);return data.person?.key===input.person?.key && dateValue(data.date)===text(input.date) && data.workplaceId===input.workplaceId && (!input.from || text(data.from)===text(input.from));});
      if(matches.length>1)throw new ConflictException('Не удалось однозначно определить запись.');
      if(matches.length===1){existing=matches[0];id=existing.recordId;}
    }
    const previous = objectValue(existing?.data);
    const actionName=text(input.actionStatus);
    const visitName=text(input.visitStatus);
    const paymentName=text(input.paymentStatus);
    const actorName=text(input.bookedBy);
    const importedSource=text(input.integrationSource);
    const sourceName=({
      'Онлайн-запись':'online-booking','Приложение':'account-journal',
      'Журнал':'journal',
    } as Record<string,string>)[importedSource] || importedSource;
    if (actionName && !['Записался','Перенёс','Отменил','Удалена'].includes(actionName))
      throw new BadRequestException('Статус записи: выберите Записался, Перенёс или Отменил');
    if (visitName && !['Ожидает','Пришёл','Не пришёл'].includes(visitName))
      throw new BadRequestException('Посещение: выберите Ожидает, Пришёл или Не пришёл');
    if (paymentName && !['Не оплачено','Частично','Оплачено'].includes(paymentName))
      throw new BadRequestException('Оплата: выберите Не оплачено, Частично или Оплачено');
    if (actorName && !['Самостоятельно','Профессионал'].includes(actorName))
      throw new BadRequestException('Кто записал: выберите Самостоятельно или Профессионал');
    if (!targetId && !input.appendProcedures) {
      const rows = await tx.record.findMany({ where: { tenantId } });
      const matches = rows.map(row => objectValue(row.data)).filter(record => text(record.person?.key) === text(input.person?.key)
        && dateValue(record.date) === text(input.date) && record.workplaceId === input.workplaceId && text(record.from) === text(input.from)
        && sameJson(arrayValue(record.procedures).map(p => text(p.name)), arrayValue(input.procedures).map(p => text(p.name))));
      if (matches.length) throw new ConflictException('Запись уже существует. Укажите ID записи или ID переноса; автоматическое объединение запрещено.');
    }
    const incomingProcedures = arrayValue(input.procedures).map((raw, index): JsonObject => {
      const item = objectValue(raw);
      if (!text(item.name)) throw new ConflictException('Не указана процедура');
      return { ...item, id: text(item.id) || text(arrayValue(previous.procedures)[index]?.id) || randomUUID() };
    });
    if(input.appendProcedures && incomingProcedures.some(next=>arrayValue(previous.procedures).some(saved=>text(saved.name)===text(next.name) && saved.id!==next.id)))throw new ConflictException('В записи уже есть такая процедура. Для исправления используйте файл результата этого переноса.');
    const procedures=input.appendProcedures ? [...arrayValue(previous.procedures).filter(p=>!incomingProcedures.some(next=>next.id===p.id)),...incomingProcedures] : incomingProcedures;
    const record = { ...previous, id, date: text(input.date), workplaceId: text(input.workplaceId),
      from: input.from!==undefined?text(input.from):text(previous.from), to: input.to!==undefined?text(input.to):text(previous.to), person: clone(input.person), procedures,
      timePrecision: (input.from!==undefined?input.from:previous.from) ? 'minute' : 'date', historicalTransfer: true,
      ...(input.createdAt ? { createdAt: text(input.createdAt) } : {}),
      ...(input.creatorName ? { historicalCreatorName:text(input.creatorName) } : {}),
      ...(input.createdDate ? { historicalCreatedDate:text(input.createdDate),
        historicalCreatedTime:text(input.createdTime) } : {}),
      ...(input.changedBy ? { historicalChangedBy:text(input.changedBy) } : {}),
      ...(input.changedDate ? { historicalChangedDate:text(input.changedDate),
        historicalChangedTime:text(input.changedTime) } : {}),
      ...(input.quotedTotal !== undefined ? { historicalQuotedTotal:Number(input.quotedTotal) } : {}),
      ...(input.comment ? { historicalComment:text(input.comment) } : {}),
      ...(input.integrationSource ? { historicalIntegrationSource:text(input.integrationSource) } : {}),
      ...(sourceName ? { source:sourceName } : actorName
        ? { source:actorName==='Самостоятельно'?'online-booking':'journal' } : {}),
      ...(actionName ? { historicalAction: actionName } : {}),
      ...(visitName ? { historicalVisit: visitName } : {}),
      ...(paymentName ? { historicalPaymentStatus: paymentName } : {}),
    };
    if (input.createdDate && input.createdTime && !input.createdAt) {
      const workplace = await tx.workplace.findUnique({ where: { tenantId_key: { tenantId, key: text(input.workplaceId) } } });
      const createdAt=zonedDateTimeToDate(text(input.createdDate)+'T'+text(input.createdTime),workplace?.timeZone);
      if(!createdAt)throw new BadRequestException('Неверные дата или время создания записи');
      record.createdAt=createdAt.toISOString();
    }
    if (!input.createdDate && input.createdTime)
      throw new BadRequestException('Для времени создания укажите дату');
    if (!input.changedDate && input.changedTime)
      throw new BadRequestException('Для времени изменения укажите дату');
    if (input.from) {
      const workplace = await tx.workplace.findUnique({ where: { tenantId_key: { tenantId, key: text(input.workplaceId) } } });
      const occurredAt = zonedDateTimeToDate(`${input.date}T${input.from}`, workplace?.timeZone)?.toISOString();
      if (occurredAt) await tx.$queryRaw`SELECT set_config('co_va.transfer_time', ${occurredAt}, true)`;
    }
    await tx.record.upsert({ where: { tenantId_recordId: { tenantId, recordId: id } },
      create: { tenantId, recordId: id, position: await tx.record.count({ where: { tenantId } }), data: json(record) }, update: { data: json(record) } });
    await this.finance.importRecordSettlement(tenantId, id, procedures, tx);
    return id;
  }

  // Finance Excel links a payment to one existing appointment; it never
  // creates an appointment, changes its price or guesses between candidates.
  async matchFinancialRecord(tenantId:string,input:JsonObject,tx:Prisma.TransactionClient) {
    const norm=(value:unknown)=>text(value).toLocaleLowerCase('ru-RU')
      .replace(/ё/g,'е').replace(/\s+/g,' ').trim();
    const digits=(value:unknown)=>text(value).replace(/\D/g,'').slice(-10);
    const date=dateValue(input.date);
    const subject=norm(input.subject || input.procedure);
    const phone=digits(input.phone);
    const code=norm(input.uei);
    const participant=norm(input.participant || input.name);
    const personId=text(input.personKey);
    const workplaceId=text(input.workplaceId);
    const time=text(input.from);
    const sourceDoc=text(input.documentNumber);
    if(!date || !subject || ![personId,phone,code,participant].some(Boolean))
      throw new ConflictException('Для сопоставления записи нужны дата счёта, услуга и участник');
    const rows=await tx.record.findMany({where:{tenantId}});
    const relevant=rows.map(row=>({id:row.recordId,record:objectValue(row.data)}))
      .filter(({id,record})=>{
        if(['Отменил','Удалена'].includes(text(record.historicalAction)))return false;
        if(dateValue(record.date)!==date)return false;
        if(workplaceId && text(record.workplaceId)!==workplaceId)return false;
        if(time && text(record.from)!==time)return false;
        const person=objectValue(record.person);
        if(personId && text(person.key)!==personId)return false;
        if(phone && digits(person.phone)!==phone)return false;
        if(code && norm(person.uei)!==code && !personId)return false;
        if(participant){
          const full=norm([person.name,person.surname].filter(Boolean).join(' '));
          if(full!==participant && norm(person.name)!==participant)return false;
        }
        const services=arrayValue(record.procedures).map(p=>norm(p?.name)).filter(Boolean);
        const products=arrayValue(record.products).map(p=>norm(p?.name)).filter(Boolean);
        const claimed=subject.split(/[,;+]/).map(part=>part.trim()).filter(Boolean);
        return claimed.length>0 && claimed.every(name=>[...services,...products].includes(name));
      });
    // An explicit, previously verified import mapping is authoritative.
    // Do not ignore a contradictory date, person or service and match by guess.
    const linkedId=text(input.recordId);
    if(linkedId){
      const linked=relevant.filter(item=>item.id===linkedId);
      if(linked.length!==1)
        throw new ConflictException('Номер исходной записи найден, но дата, участник или услуга не совпадают.');
      return linked[0].record;
    }
    // An imported CRM invoice is not automatically a Record ID.
    const exact=sourceDoc?relevant.filter(item=>item.id===sourceDoc):[];
    const matches=exact.length?exact:relevant;
    if(matches.length!==1)throw new ConflictException(matches.length
      ? 'Найдено несколько записей. Уточните время или код клиента.'
      : 'Запись для оплаты не найдена. Проверьте участника, дату, услугу и рабочее пространство.');
    return matches[0].record;
  }

  async resolveTransferredRecord(tenantId: string, input: JsonObject, tx: Prisma.TransactionClient) {
    const rows = await tx.record.findMany({ where: { tenantId } });
    if (text(input.recordId)) {
      const found = rows.find(row => row.recordId === text(input.recordId));
      if (!found) throw new ConflictException('Не удалось определить запись');
      const record = objectValue(found.data);
      if (input.personKey && record.person?.key !== input.personKey || input.date && dateValue(record.date) !== input.date
        || input.workplaceId && record.workplaceId !== input.workplaceId || input.from && record.from !== input.from) throw new ConflictException('Данные не совпадают с указанной записью');
      if (text(input.procedure)) this.procedures.matchTransferredProcedure(record, input.procedure);
      return record;
    }
    if (!text(input.personKey) || !text(input.date)) throw new ConflictException('Для определения записи укажите человека и дату обслуживания');
    const base = rows.map(row => objectValue(row.data)).filter(record =>
      text(record.person?.key) === text(input.personKey) && dateValue(record.date) === input.date
      && (!input.workplaceId || text(record.workplaceId) === input.workplaceId)
      && (!input.from || text(record.from) === input.from));
    const named = input.procedure ? base.filter(record => arrayValue(record.procedures).some(p => text(p.name) === text(input.procedure))) : base;
    const matches = named.length ? named : base;
    if (matches.length !== 1) throw new ConflictException('Не удалось однозначно определить запись.');
    if (text(input.procedure)) this.procedures.matchTransferredProcedure(matches[0], input.procedure);
    return matches[0];
  }

  async publicOccupancy(tenantId: string) {
    const [rows, eventRows] = await Promise.all([
      this.prisma.record.findMany({ where: { tenantId }, orderBy: [{ position: 'asc' }, { createdAt: 'asc' }] }),
      this.prisma.recordEvent.findMany({ where: { tenantId } }),
    ]);
    const cancelled = new Set(eventRows
      .filter((row) => text(objectValue(row.data).type) === 'cancelled')
      .map((row) => row.recordId));
    return rows
      .map((row) => objectValue(row.data))
      .filter((record) => {
        const id = text(record.id);
        return id && !cancelled.has(id) && !['Отменил','Удалена'].includes(text(record?.historicalAction));
      })
      .map((record) => ({
        id: text(record.id),
        type: 'record',
        workplaceId: text(record.workplaceId),
        date: dateValue(record.date),
        from: text(record.from),
        to: text(record.to),
      }))
      .filter((item) => item.workplaceId && item.date && item.from && item.to);
  }

  projectLifecycle(record: JsonObject, events: JsonObject[]) {
    let status = ['Отменил','Удалена'].includes(text(record.historicalAction)) ? 'cancelled' : 'active';
    let confirmed = false;
    let attendance = text(record.historicalVisit)==='Пришёл' ? 'arrived'
      : text(record.historicalVisit)==='Не пришёл' ? 'no-show' : '';
    let confirmedAt = '';
    let attendanceAt = '';
    let cancelledAt = '';
    const ordered = events.slice().sort((left, right) => String(left?.at || '').localeCompare(String(right?.at || '')));
    for (const event of ordered) {
      const type = text(event?.type);
      const at = text(event?.at);
      if (type === 'confirmed') {
        confirmed = true;
        confirmedAt = at;
      } else if (type === 'unconfirmed') {
        confirmed = false;
        confirmedAt = at;
      } else if (type === 'arrived') {
        attendance = 'arrived';
        attendanceAt = at;
      } else if (type === 'no-show') {
        attendance = 'no-show';
        attendanceAt = at;
      } else if (type === 'attendance-cleared') {
        attendance = '';
        attendanceAt = at;
      } else if (type === 'cancelled') {
        status = 'cancelled';
        cancelledAt = at;
      }
    }
    return { status, confirmed, attendance, confirmedAt, attendanceAt, cancelledAt };
  }

  async listForPeople(tenantId:string,people:JsonObject[],authenticatedAccountId='') {
    const canonicalPhone = (value: unknown) => {
      const digits = text(value).replace(/\D/g, '');
      if (digits.length === 10) return `7${digits}`;
      if (digits.length === 11 && digits.startsWith('8')) return `7${digits.slice(1)}`;
      return digits;
    };
    const personKeys = new Set(people.map((person) => text(person?.key)).filter(Boolean));
    const personIds = new Set(people.map((person) => text(person?.id)).filter(Boolean));
    const personPhones = new Set(people.flatMap((person) => [person?.phone, ...arrayValue(person?.phones)])
      .map(canonicalPhone).filter(Boolean));
    const personEmails = new Set(people.flatMap((person) => [person?.email, ...arrayValue(person?.emails)])
      .map((value) => text(value).toLowerCase()).filter(Boolean));
    const accountIds=new Set([authenticatedAccountId,...people.flatMap(person=>arrayValue(person.accounts))].map(text).filter(Boolean));
    if(!personKeys.size&&!personIds.size&&!personPhones.size&&!personEmails.size&&!accountIds.size)return [];
    const [rows,eventRows,legacyCreatorRows]=await Promise.all([
      this.prisma.record.findMany({where:{tenantId},orderBy:[{position:'asc'},{createdAt:'asc'}]}),
      this.prisma.recordEvent.findMany({where:{tenantId},orderBy:[{position:'asc'},{createdAt:'asc'}]}),
      accountIds.size?this.prisma.$queryRaw<Array<{recordId:string}>>`
        SELECT b."recordId" FROM "RecordBookerOwnership" b WHERE b."tenantId"=${tenantId}
          AND b."accountId"=ANY(${[...accountIds]}::text[])
        UNION
        SELECT r."recordId" FROM "BusinessRecord" r
        WHERE r."tenantId"=${tenantId} AND NOT EXISTS(SELECT 1 FROM "RecordBookerOwnership" b
          WHERE b."tenantId"=r."tenantId" AND b."recordId"=r."recordId")
          AND record_legacy_booker_account_id(r."data",r."createdAt")=ANY(${[...accountIds]}::text[])`:[]
    ]);
    const legacyCreatorRecords=new Set(legacyCreatorRows.map(row=>row.recordId));
    const byRecord = new Map<string, JsonObject[]>();
    for (const row of eventRows) {
      const list = byRecord.get(row.recordId) || [];
      list.push(objectValue(row.data));
      byRecord.set(row.recordId, list);
    }

    let publicProfiles: Array<{ id: string; key: string; platformAccountId: string; name: string; surname: string }> | undefined;
    const result: JsonObject[] = [];
    for (const row of rows) {
      const record = objectValue(row.data);
      const person = objectValue(record.person);
      const directMatch = personKeys.has(text(person?.key)) || personIds.has(text(person?.id));
      const groupMatch = arrayValue(objectValue(record.group).participants)
        .map((participant) => objectValue(participant))
        .some((participant) => personKeys.has(text(participant?.key)) || personIds.has(text(participant?.id)));
      const recordedCreator=objectValue(record.createdBy);
      const booker=objectValue(recordedCreator.booker);
      const creatorIds=[...new Set([text(recordedCreator.accountId),text(booker.accountId)].filter(Boolean))];
      // Exact saved account ownership outranks mutable/reused contacts. Old
      // public/contact-only bookings require contact provenance from creation.
      const bookedByMatch=creatorIds.length
        ? creatorIds.length===1&&accountIds.has(creatorIds[0]!)
        : legacyCreatorRecords.has(row.recordId);
      if (!directMatch && !groupMatch && !bookedByMatch) continue;
      const events = byRecord.get(text(record.id)) || [];
      const lifecycle = this.projectLifecycle(record, events);
      const accountBooking = text(record.source) === 'account-journal';
      const fallbackSettlement = await this.bookingSettlement(tenantId, objectValue(record.person), record.date,
        arrayValue(record.procedures).map((item) => objectValue(item)),
        arrayValue(record.products).map((item) => objectValue(item)), record.loyaltyProgram, accountBooking);
      const pricePercent = fallbackSettlement.pricePercent ?? 0;
      const unknownPrice = record.historicalTransfer && (!arrayValue(record.procedures).length || arrayValue(record.procedures).some(item => item.cost == null || item.cost === ''));
      const storedSettlement = unknownPrice ? null : await this.finance.settlementForSource(
        tenantId,
        'record',
        text(record.id),
        fallbackSettlement,
      ) || fallbackSettlement;
      // Project unpaid bookings from the deposit terms valid at their visit
      // date. A newly funded deposit must appear, and an ended one must not
      // remain on a future booking. Never rewrite a paid historical snapshot.
      const storedPayment = await this.finance.recordSettlementPaymentState(
        tenantId, text(record.id), storedSettlement,
      );
      // Legacy self-booking snapshots could have no personal correction at all.
      // Preserve paid totals and any explicitly saved correction; seed only an
      // entirely uncorrected unpaid Account snapshot from the current quote.
      const repriceBase = accountBooking && storedSettlement && fallbackSettlement.correctionTotal > 0
        && arrayValue(storedSettlement.items).every(item => (!item.correctionMode || item.correctionMode === 'none'))
        ? fallbackSettlement : storedSettlement;
      const settlement = storedSettlement && storedPayment.paid <= 0.009
        ? await this.finance.repriceSettlement(
            this.settlementSources(
              arrayValue(record.procedures).map((item) => objectValue(item)),
              arrayValue(record.products).map((item) => objectValue(item)),
            ),
            repriceBase,
            pricePercent,
          )
        : storedSettlement;
      const payment = await this.finance.recordSettlementPaymentState(tenantId, text(record.id), settlement);
      // Legacy Journal records may retain the creator only on the creation
      // event. The actor of an edit, visit attendee, and assigned provider are
      // different facts. Never use any of them to guess the creator.
      const savedCreator = objectValue(record.createdBy);
      const roleOf = (actor: JsonObject) => text(actor.role || actor.kind || actor.type).toLowerCase();
      const idOf = (actor: JsonObject) => text(actor.platformAccountId || actor.accountId);
      const isAccountRole = (role: string) => ['self', 'account', 'user', 'client', 'customer', 'online', 'booking', 'system'].includes(role);
      const isProfessionalActor = (role: string, source: string) =>
        ['administrator', 'admin', 'professional', 'profile', 'owner', 'staff', 'employee', 'member'].includes(role)
        || (!role && ['journal', 'manual'].includes(source));
      const creation = events.filter((event) => text(event.type) === 'created')
        .sort((left, right) => (Date.parse(text(left.at)) || 0) - (Date.parse(text(right.at)) || 0))[0];
      const creationActor = objectValue(creation?.actor);
      const ownIds = Boolean(text(savedCreator.profileId) || idOf(savedCreator));
      const ownRole = roleOf(savedCreator);
      const useCreationActor = !ownIds && !isAccountRole(ownRole)
        && isProfessionalActor(roleOf(creationActor), text(creation?.source || record.source).toLowerCase());
      const creator = useCreationActor ? { ...savedCreator, ...creationActor } : savedCreator;
      const role = roleOf(creator);
      const profileId = text(creator.profileId);
      const platformAccountId = idOf(creator);
      let creatorName = '';
      if (!isAccountRole(ownRole) && (profileId || platformAccountId)
        && isProfessionalActor(role, text(record.source || creation?.source).toLowerCase())) {
        publicProfiles ??= await this.prisma.profile.findMany({
          where: { tenantId },
          select: { id: true, key: true, platformAccountId: true, name: true, surname: true },
        });
        const byId = profileId && publicProfiles.find((item) => item.id === profileId);
        const byAccount = platformAccountId && publicProfiles.find((item) => item.platformAccountId === platformAccountId);
        const byLegacyKey = profileId && !byId ? publicProfiles.filter((item) => item.key === profileId) : [];
        const byProfile = byId || (byLegacyKey.length === 1 ? byLegacyKey[0] : null);
        const profile = byId && byAccount && byId.id !== byAccount.id ? null : byAccount || byProfile;
        if (profile) creatorName = [profile.name, profile.surname].filter(Boolean).join(' ').trim();
      }
      result.push({
        ...record,
        ...(creatorName ? { createdBy: { ...creator, displayName: creatorName } } : {}),
        ...lifecycle,
        finance: settlement,
        payment,
        history: events,
      });
    }
    return result.sort((left, right) => {
      const a = `${dateValue(left?.date)}T${text(left?.from)}`;
      const b = `${dateValue(right?.date)}T${text(right?.from)}`;
      return b.localeCompare(a);
    });
  }

  async releaseRecordSalesInTx(tx: Prisma.TransactionClient, tenantId: string, recordId: string) {
    await tx.$queryRaw`SELECT id FROM "BusinessRecord" WHERE "tenantId" = ${tenantId} AND "recordId" = ${recordId} FOR UPDATE`;
    const facts=await readProfessionalRecordStockFacts(tx,tenantId,recordId,[]);
    if(facts?.movements.length){
      const plan=await planProfessionalStock('delete',facts);
      if(plan.recipe!==null)throw new ConflictException('Некорректный план возврата расхода.');
      await this.inventory.persistProfessionalRecordStockPlanInTx(tx,tenantId,recordId,[],plan,{allowSaleReturn:true});
      const remaining=await tx.$queryRaw<Array<{id:string}>>`
        SELECT line."inventoryItemId" AS id
        FROM "InventoryMovementLine" line JOIN "InventoryMovement" movement
          ON movement.id=line."inventoryMovementId" AND movement."tenantId"=line."tenantId"
        WHERE line."tenantId"=${tenantId} AND movement."sourceId"=${recordId}
          AND movement."sourceType" IN ('record-consumption','record-sale')
        GROUP BY line."inventoryItemId",movement."procedureKey",movement."sourceType"
        HAVING SUM(CASE WHEN line.direction='OUT' THEN line.quantity ELSE -line.quantity END)<>0
          OR SUM(COALESCE(line."containerDelta",0))<>0 LIMIT 1`;
      if(remaining.length)throw new ConflictException('Складской возврат неполный.');
      return;
    }
    await this.inventory.syncRecordSalesInTx(tx, tenantId, recordId, []);
  }

  async persistProfessionalRecipe(tenantId:string,recordId:string,input:unknown){
    const ids=requestedRecipeItems(input);
    const facts=await this.prisma.$transaction(tx=>readProfessionalRecordStockFacts(tx,tenantId,recordId,ids),
      {isolationLevel:'RepeatableRead'});
    if(!facts)throw new BadRequestException('Запись не найдена.');
    const plan=await planProfessionalStock('save',facts,input);
    const written=await this.prisma.$transaction(tx=>this.inventory.persistProfessionalRecordStockPlanInTx(tx,tenantId,recordId,ids,plan),
      {isolationLevel:'Serializable',timeout:12000});
    if(!written.recipe)throw new ConflictException('Professional не подтвердил сохранение рецепта.');
    return {recordId,...written.recipe};
  }

  /** The existing service selector owns the entire selected set. Retain the
   * performed visit, real money and real stock; only its service classification
   * and obligation change. The old one-for-one command remains compatible. */
  async correctProcedure(tenantId: string, recordId: string, body: unknown,
    actor: { platformAccountId: string; role: string }) {
    const input = objectValue(body);
    const id = text(recordId), oldId = text(input.fromProcedureId), nextId = text(input.toProcedureId);
    const requestId = text(input.requestId), setEdit = Array.isArray(input.procedureIds);
    const setIds = (value: unknown) => Array.isArray(value) ? value.map(text) : [];
    const expected = setIds(input.expectedProcedureIds), requested = setIds(input.procedureIds);
    const validIds = (ids: string[]) => ids.length > 0 && ids.length <= 100 && ids.every(Boolean) && new Set(ids).size === ids.length;
    if (!id || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(requestId) ||
      (setEdit ? !validIds(expected) || !validIds(requested) : !oldId || !nextId || oldId === nextId))
      throw new BadRequestException('Выберите хотя бы одну услугу и сохраните изменённый список.');
    return this.prisma.$transaction(async tx => {
      await tx.$queryRaw`SELECT id FROM "BusinessRecord" WHERE "tenantId"=${tenantId} AND "recordId"=${id} FOR UPDATE`;
      const where = { tenantId_recordId: { tenantId, recordId: id } };
      const row = await tx.record.findUnique({ where });
      if (!row) throw new BadRequestException('Запись не найдена.');
      const current = objectValue(row.data);
      const eventWhere = { tenantId_eventId: { tenantId, eventId: requestId } };
      const previous = await tx.recordEvent.findUnique({ where: eventWhere });
      const settlementWhere = { tenantId_sourceType_sourceId: { tenantId, sourceType: 'record', sourceId: id } };
      if (previous) {
        const event = objectValue(previous.data), payload = objectValue(event.payload);
        const matches = setEdit ? sameJson(payload.beforeProcedureIds, expected) && sameJson(payload.afterProcedureIds, requested)
          : text(payload.before?.id) === oldId && text(payload.after?.id) === nextId;
        if (previous.recordId !== id || event.type !== 'procedure-corrected' || !matches ||
            text(current.procedureCorrectionRevision) !== requestId)
          throw new ConflictException('Запись уже изменена. Обновите её.');
        const settlement = await tx.financeSettlement.findUnique({ where: settlementWhere });
        return { record: current, event, settlement: settlement?.data ?? null };
      }
      const events = await tx.recordEvent.findMany({ where: { tenantId, recordId: id } });
      const lifecycle = this.projectLifecycle(current, events.map(event => objectValue(event.data)));
      if (lifecycle.status === 'cancelled')
        throw new BadRequestException('Отменённую запись нельзя исправить.');
      const original = arrayValue(current.procedures).map(objectValue), originalIds = original.map(item => text(item.id));
      if (!validIds(originalIds) || (setEdit ? !sameJson(expected, originalIds) : !originalIds.includes(oldId) || originalIds.includes(nextId)))
        throw new ConflictException('Список услуг уже изменился. Обновите запись.');
      const selected = setEdit ? requested : originalIds.map(value => value === oldId ? nextId : value);
      const addedIds = selected.filter(value => !originalIds.includes(value));
      const removedIds = originalIds.filter(value => !selected.includes(value));
      if (!addedIds.length && !removedIds.length) throw new BadRequestException('Список услуг не изменён.');
      const catalog = addedIds.length ? await this.procedures.snapshots(tenantId, text(current.workplaceId), addedIds) : [];
      const catalogById = new Map(catalog.map(item => [text(item.id), item]));
      const recordedMovements = await tx.inventoryMovement.findMany({ where: { tenantId, sourceType: 'record-consumption',
        sourceId: id }, select: { procedureKey: true } });
      const movedIds = new Set(recordedMovements.map(item => text(item.procedureKey)));
      const archive = arrayValue(current.historicalProcedures).map(objectValue);
      const attached = (value: string) => movedIds.has(value) ||
        arrayValue(current.consumableTemplates).some(item => text(item.procedureId) === value) ||
        arrayValue(current.consumptionGroupExpenses).some(item => text(item.procedureId) === value);
      // A one-for-one choice is the previous exact correction contract.
      // Re-selecting an older archived service must not merge two recipes.
      const pair = removedIds.length === 1 && addedIds.length === 1 &&
        !archive.some(item => text(item.id) === addedIds[0]) && !attached(addedIds[0]);
      if (!setEdit && !pair) throw new ConflictException('У новой услуги уже есть сохранённый расход. Обновите запись.');
      let corrected: JsonObject = clone(current);
      const old = pair ? original.find(item => text(item.id) === removedIds[0]) : null;
      const target = pair ? catalogById.get(addedIds[0]) : null;
      const next = target ? { id: text(target.id), name: text(target.name) } : null;
      const settlementRow = await tx.financeSettlement.findUnique({ where: settlementWhere });
      const oldSettlement = settlementRow?.data ?? await this.bookingSettlement(tenantId, objectValue(current.person),
        current.date, original, arrayValue(current.products), current.loyaltyProgram, text(current.source) === 'account-journal');
      let linked = objectValue(oldSettlement);
      if (pair && old && next && target) {
        corrected = remapRecordProcedure(current, text(old.id), next);
        linked = objectValue(remapRecordSettlement(oldSettlement, text(old.id), next));
        const priorItem = arrayValue(linked.items).find(item =>
          text(item.sourceType || 'procedure') === 'procedure' && text(item.sourceId || item.id) === next.id);
        if (!priorItem) throw new ConflictException('Не удалось однозначно определить расчёт прежней услуги.');
        const catalogPrice = target.cost === '' || target.cost == null ? NaN : Number(target.cost);
        const price = Number.isFinite(catalogPrice) ? catalogPrice : priorItem.price;
        corrected.procedures = arrayValue(corrected.procedures).map(item => text(item.id) === next.id
          ? { ...item, cost: price, ...(Number.isFinite(catalogPrice) ? { priceText: target.priceText } : {}) } : item);
        const repriced = await this.finance.repriceSettlement([{ sourceType: 'procedure', sourceId: next.id,
          name: next.name, cost: price }], { ...linked, items: [priorItem] }, priorItem.pricePercent ?? 0);
        if (repriced.items?.length !== 1) throw new ConflictException('Не удалось пересчитать стоимость услуги.');
        linked = { ...linked, items: arrayValue(linked.items).map(item =>
          text(item.sourceType || 'procedure') === 'procedure' && text(item.sourceId || item.id) === next.id ? repriced.items[0] : item) };
      }
      const byId = new Map(arrayValue(corrected.procedures).map(item => [text(item.id), item]));
      const durations = objectValue(input.addedDurations);
      corrected.procedures = selected.map(value => {
        if (byId.has(value)) return byId.get(value);
        const item = catalogById.get(value);
        if (!item || !text(item.name)) throw new BadRequestException('Услуга не найдена.');
        const supplied = Object.hasOwn(durations, value) ? Number(durations[value]) : Number(item.duration);
        const duration = Number.isFinite(supplied) && supplied > 0 ? Math.round(supplied) : 0;
        if (!duration) throw new BadRequestException('Укажите длительность добавленной услуги.');
        return { ...item, duration };
      });
      // Actual receipts/recipes with no exact replacement remain attached to
      // the original visit under their old classification, never returned
      // by guesswork. They are not active, billable procedures.
      const historical = archive.filter(item => !selected.includes(text(item.id)));
      if (!pair) for (const item of original) if (removedIds.includes(text(item.id)) && attached(text(item.id)) &&
        !historical.some(saved => text(saved.id) === text(item.id))) historical.push({ ...item, removedAt: new Date().toISOString() });
      if (historical.length || Array.isArray(current.historicalProcedures)) corrected.historicalProcedures = historical;
      const currentSources = this.settlementSources(arrayValue(corrected.procedures), arrayValue(current.products));
      const savedItems = arrayValue(linked.items);
      const sourceKeyOf = (item: JsonObject) => text(item.sourceType || 'procedure') + ':' + text(item.sourceId || item.id);
      const savedByKey = new Map(savedItems.map(item => [sourceKeyOf(item), item]));
      const newSources = currentSources.filter(item => !savedByKey.has(sourceKeyOf(item)));
      let freshItems: JsonObject[] = [];
      if (newSources.length) {
        // A newly selected line gets the ordinary dated visit conditions; a
        // saved selected-program percentage remains authoritative on this visit.
        const programPercent = Number(linked.pricePercent);
        const defaultSettlement = Number.isFinite(programPercent) && programPercent > 0
          ? await this.finance.calculateSettlement(newSources, programPercent)
          : await this.bookingSettlement(tenantId, objectValue(current.person), current.date,
            newSources.filter(item => item.sourceType === 'procedure'), newSources.filter(item => item.sourceType === 'product'),
            current.loyaltyProgram, text(current.source) === 'account-journal');
        freshItems = arrayValue(defaultSettlement.items);
      }
      const freshByKey = new Map(freshItems.map(item => [sourceKeyOf(item), item]));
      const items = currentSources.map(item => savedByKey.get(sourceKeyOf(item)) ?? freshByKey.get(sourceKeyOf(item)));
      if (items.some(item => !item)) throw new ConflictException('Не удалось пересчитать состав услуг.');
      const settlement = await this.finance.prepareRecordSettlement({ ...linked, items });
      const operations = pair ? await tx.financeOperation.findMany({ where: { tenantId, sourceType: 'record', sourceId: id,
        kind: { in: ['payment', 'refund'] } } }) : [];
      const operationLinks = pair && old && next ? operations.map(operation => ({ operation,
        data: remapRecordFinanceOperation(operation.data, text(old.id), next) })) : [];
      const at = new Date().toISOString();
      const stored = { ...corrected, updatedAt: at, procedureCorrectionRevision: requestId,
        ...(!pair && setEdit ? { procedureSetCorrectionRevision: requestId } : {}) };
      const event = { id: requestId, recordId: id, type: 'procedure-corrected', category: 'action', at,
        source: 'professional', actor: { type: 'professional', accountId: actor.platformAccountId, profileId: '' },
        subject: this.subject(objectValue(current.person)),
        payload: { beforeProcedureIds: originalIds, afterProcedureIds: selected,
          removed: original.filter(item => removedIds.includes(text(item.id))),
          added: arrayValue(corrected.procedures).filter(item => addedIds.includes(text(item.id))),
          ...(pair && old && next ? { before: { id: text(old.id), name: text(old.name), price: old.cost ?? null },
            after: { ...next, price: arrayValue(corrected.procedures).find(item => text(item.id) === next.id)?.cost ?? null } } : {}) } };
      await tx.record.update({ where, data: { data: json(stored) } });
      await this.finance.persistPreparedRecordSettlement(tx, tenantId, id, settlement);
      const performed = lifecycle.attendance !== 'no-show' && (lifecycle.attendance === 'arrived' || events.some(entry => text(objectValue(entry.data).type) === 'completed'));
      await this.finance.reconcileExistingOperationDebt(tx, tenantId, 'record', id, new Date(at), performed ? stored : undefined);
      for (const { operation, data } of operationLinks) {
        if (!sameJson(operation.data, data))
          await tx.financeOperation.update({ where: { id: operation.id }, data: { data: json(data) } });
      }
      if (pair && old && next) await tx.inventoryMovement.updateMany({ where: { tenantId, sourceType: 'record-consumption',
        sourceId: id, procedureKey: text(old.id) }, data: { procedureKey: next.id } });
      await tx.recordEvent.create({ data: { tenantId, eventId: requestId, recordId: id,
        position: Math.max(0, ...events.map(entry => entry.position)) + 1, data: json(event) } });
      return { record: stored, event, settlement };
    }, { isolationLevel: 'Serializable', timeout: 12000 });
  }

  async upsertFromOwner(tenantId: string, recordId: string, body: unknown) {
    const source = objectValue(body);
    const incoming = clone(objectValue(source.record ?? source));
    const id = text(recordId);
    incoming.id = id;
    const existing = await this.prisma.record.findUnique({ where: { tenantId_recordId: { tenantId, recordId: id } } });
    if (!existing) return this.create(tenantId, incoming, Number(source.position), { createHistory: false });

    const current = objectValue(existing.data);
    const incomingWorkplaceId = text(incoming.workplaceId);
    const date = dateValue(incoming.date);
    const workplaceChanged = text(current.workplaceId) !== incomingWorkplaceId;
    const rawProceduresChanged = !sameJson(arrayValue(current.procedures), arrayValue(incoming.procedures));
    const productsChanged = !sameJson(arrayValue(current.products), arrayValue(incoming.products));
    const personChanged = !sameJson(objectValue(current.person), objectValue(incoming.person));
    const groupChanged = !sameJson(objectValue(current.group), objectValue(incoming.group));
    const programChanged = !sameJson(objectValue(current.loyaltyProgram), objectValue(incoming.loyaltyProgram));
    const refreshProcedures = workplaceChanged || rawProceduresChanged;

    let procedures = arrayValue(current.procedures).map((item) => clone(objectValue(item)));
    if (refreshProcedures) {
      const requested = rawProceduresChanged ? arrayValue(incoming.procedures) : arrayValue(current.procedures);
      // Existing Record items are facts of the booking, not references that
      // must still exist in the live catalog. Only newly added services need
      // catalog validation, even when the appointment is moved or edited.
      const savedById = new Map(arrayValue(current.procedures)
        .map((item) => [text(item?.id), objectValue(item)]));
      const ids = [...new Set(requested.map((item) => text(item?.id)).filter(Boolean))];
      const newIds = ids.filter((id) => !savedById.has(id));
      const canonical = newIds.length ? await this.procedures.snapshots(tenantId, incomingWorkplaceId, newIds) : [];
      const canonicalById = new Map(canonical.map((item) => [item.id, item]));
      const requestedById = new Map(requested.map((item) => [text(item?.id), objectValue(item)]));
      procedures = ids.map((id) => {
        const item = savedById.get(id) || canonicalById.get(id)!;
        const draft = requestedById.get(id);
        const requestedDuration = Number(draft?.duration);
        const rawCost = draft?.cost ?? draft?.price;
        const requestedCost = rawCost === '' || rawCost == null ? NaN : Number(rawCost);
        const changedCost = Number.isFinite(requestedCost) && requestedCost >= 0;
        return {
          ...item,
          duration: Number.isFinite(requestedDuration) && requestedDuration > 0 ? requestedDuration : item.duration,
          cost: changedCost ? requestedCost : item.cost,
          ...(changedCost && requestedCost !== Number(item.cost)
            ? { priceText: `${new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 2 }).format(requestedCost)} ₽` }
            : {}),
        };
      });
    }

    const from = text(incoming.from);
    const totalDuration = procedures.reduce((sum, item) => sum + Math.max(0, Number(item?.duration || 0)), 0);
    const startMinutes = this.time.timeToMinutes(from);
    const derivedTo = totalDuration > 0 && startMinutes != null
      ? this.time.minutesToTime(startMinutes + totalDuration)
      : '';
    // Correcting service membership must not silently shorten or extend the recorded visit on a later save.
    const suppliedTo = text(incoming.to);
    const to = text(current.procedureCorrectionRevision) && this.time.timeToMinutes(suppliedTo) != null ? suppliedTo : derivedTo || suppliedTo;

    const scheduleChanged = dateValue(current.date) !== date
      || workplaceChanged
      || text(current.from) !== from
      || text(current.to) !== to;
    const publicBooking = ['online-booking', 'account-journal'].includes(text(current.source));
    const historicalOwnerEntry = !publicBooking && date < new Date().toISOString().slice(0, 10);
    if (scheduleChanged) {
      if (!historicalOwnerEntry) {
        await this.validateAvailability(tenantId, {
          date,
          workplaceId: incomingWorkplaceId,
          from,
          to,
        }, { excludeRecordId: id, publicBooking });
      }
    }

    const products = productsChanged
      ? arrayValue(incoming.products).map((item) => clone(objectValue(item)))
      : arrayValue(current.products).map((item) => clone(objectValue(item)));
    let person = personChanged ? clone(objectValue(incoming.person)) : clone(objectValue(current.person));
    const groupSource = groupChanged ? incoming.group : current.group;
    const currentGroupCapacity = Math.max(
      1,
      Math.floor(Number(objectValue(current.group).capacity) || groupCapacityFromProcedures(arrayValue(current.procedures).map((item) => objectValue(item)))),
    );
    const allowedGroupCapacity = rawProceduresChanged ? groupCapacityFromProcedures(procedures) : currentGroupCapacity;
    const group = normalizeGroup(groupSource, person, allowedGroupCapacity);
    if (group?.participants?.length) person = clone(group.participants[0]);
    const loyaltyProgram = programChanged ? nullableObject(incoming.loyaltyProgram) : nullableObject(current.loyaltyProgram);

    const currentPerson = objectValue(current.person);
    const currentPricePercent = await this.pricePercent(tenantId, currentPerson, current.loyaltyProgram, current.date);
    const currentFallbackSettlement = await this.finance.calculateSettlement(
      this.settlementSources(
        arrayValue(current.procedures).map((item) => objectValue(item)),
        arrayValue(current.products).map((item) => objectValue(item)),
      ),
      currentPricePercent,
    );
    const currentSettlement = await this.finance.settlementForSource(
      tenantId,
      'record',
      id,
      currentFallbackSettlement,
    ) || currentFallbackSettlement;

    const nextSettlementSources = this.settlementSources(procedures, products);
    const nextPricePercent = await this.pricePercent(tenantId, person, loyaltyProgram, date);
    const visitPriceChanged = dateValue(current.date) !== date && nextPricePercent !== currentPricePercent;
    // A moved, unpaid visit is re-priced; a paid calculation remains history.
    const repriceUnpaidVisit = visitPriceChanged
      && (await this.finance.recordSettlementPaymentState(tenantId, id, currentSettlement)).paid <= 0.009;
    // The existing price editor saves the authoritative per-service settlement
    // before updating the Record snapshot. Duration and matching price writes
    // must not erase a saved historical discount or reprice an unrelated line.
    const priced = arrayValue(currentSettlement.items);
    const samePrices = priced.length === nextSettlementSources.length && nextSettlementSources.every(item =>
      priced.some(saved => text(saved.sourceType || 'procedure') === text(item.sourceType)
        && text(saved.sourceId || saved.id) === text(item.sourceId)
        && Number(saved.price) === Number(item.cost ?? item.price)));
    const settlement = personChanged
      ? await this.bookingSettlement(tenantId, person, date, procedures, products, loyaltyProgram, text(current.source) === 'account-journal')
      : ((refreshProcedures && !samePrices) || productsChanged || programChanged || repriceUnpaidVisit)
        ? await this.finance.repriceSettlement(nextSettlementSources, currentSettlement, nextPricePercent)
        : null;

    const preparedSettlement = settlement ? await this.finance.prepareRecordSettlement(settlement) : null;
    const { finance: _financeProjection, ...currentRecord } = current;
    const stored = {
      ...currentRecord,
      date,
      workplaceId: incomingWorkplaceId,
      from,
      to,
      person,
      group,
      procedures,
      products,
      loyaltyProgram,
      updatedAt: text(incoming.updatedAt) || new Date().toISOString(),
      createdAt: text(current.createdAt),
      createdBy: clone(objectValue(current.createdBy)),
      source: text(current.source),
      sourceRequestId: text(current.sourceRequestId),
    };

    await this.prisma.$transaction(async tx => {
      if (scheduleChanged && !historicalOwnerEntry) {
        await this.lockBookingSchedule(tx, tenantId, incomingWorkplaceId, date);
        await this.validateAvailability(tenantId, { date, workplaceId: incomingWorkplaceId, from, to }, { excludeRecordId: id, publicBooking }, tx);
      }
      await tx.$queryRaw`SELECT id FROM "BusinessRecord" WHERE "tenantId" = ${tenantId} AND "recordId" = ${id} FOR UPDATE`;
      const latest = await tx.record.findUnique({ where: { tenantId_recordId: { tenantId, recordId: id } } });
      const saved = objectValue(latest?.data);
      if (text(saved.procedureCorrectionRevision) && (text(incoming.procedureCorrectionRevision) !== text(saved.procedureCorrectionRevision) || text(current.procedureCorrectionRevision) !== text(saved.procedureCorrectionRevision)))
        throw new ConflictException('Услуга записи уже исправлена. Обновите запись.');
      if (Array.isArray(saved.consumableTemplates)) {
        const ids = new Set([...procedures, ...arrayValue(saved.historicalProcedures)].map(p => text(p.id)));
        if (saved.consumableTemplates.some((template: JsonObject) => !ids.has(text(template.procedureId))))
          throw new BadRequestException('Сначала удалите расход исключаемой услуги.');
        if (saved.consumableTemplates.length && personChanged)
          throw new BadRequestException('Сначала удалите индивидуальный расход перед сменой человека.');
        Object.assign(stored, { consumableTemplates: saved.consumableTemplates, consumablesPosted: saved.consumablesPosted === true });
      }
      // Preserve the note read under the same lock, even on an empty recipe.
      if (typeof saved.consumablesNote === 'string') Object.assign(stored, { consumablesNote: saved.consumablesNote });
      if (Array.isArray(saved.historicalProcedures)) Object.assign(stored, { historicalProcedures: saved.historicalProcedures });
      if (productsChanged) await this.inventory.syncRecordSalesInTx(tx, tenantId, id, products, {
        personKey: text(person.key), workplaceKey: incomingWorkplaceId,
      });
      await tx.record.update({
        where: { tenantId_recordId: { tenantId, recordId: id } },
        data: {
          position: Number.isInteger(Number(source.position)) ? Number(source.position) : existing.position,
          data: json(stored),
        },
      });
      if (preparedSettlement) await this.finance.persistPreparedRecordSettlement(tx, tenantId, id, preparedSettlement);
    });
    return stored;
  }
}
