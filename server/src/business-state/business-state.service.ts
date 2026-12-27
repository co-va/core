import {serializableTransaction} from '../finance/serializable-transaction';
import { lockTenantUEIInTx } from './uei-lock';
// Core checks imported contact identity; deposit discount conflicts use Professional policy.
import { deleteRecordRowsInTx, restoreRecordMoneyInTx, setRecordHistoryActorInTx } from './record-deletion-storage';
import { deletePersonChainInTx } from './person-deletion';
import { captureOwnedState, restoreOwnedState, TransferState } from '../data-transfer/restore-state';
import { normalizeUEI as normalizeUEIValue } from '../../../core/uei-format.js';
import { normalizePhone } from '../../../core/phone/index.js';
import { randomUUID } from 'node:crypto';
import { resolveTransferredPerson } from './person-transfer';
import { resolveActiveDepositPriceCondition } from '../loyalty/price-condition';
import { BadRequestException, ConflictException, Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma.service';
import { HistoryActor, withTenantHistoryActor } from '../history/history-actor';
import { ProcedureService } from '../procedure/procedure.service';
import { RecordService } from '../record/record.service';

type JsonObject = Record<string, any>;
type BusinessBundle = {
  people: JsonObject[];
  uei: { entities: JsonObject; relations: JsonObject; revoked: any[] };
  records: JsonObject[];
  recordEvents: JsonObject[];
};

type OperationalBundle = {
  days: JsonObject[];
  procedures: JsonObject[];
  procedureHistory: JsonObject[];
  bookingSettings: JsonObject | null;
};

const OPERATIONAL_DATASETS = new Set(['days', 'procedures', 'procedureHistory', 'bookingSettings']);

function objectValue(value: unknown): JsonObject {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as JsonObject : {};
}

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value));
}

function text(value: unknown) {
  return String(value ?? '').trim();
}

function positionValue(value: unknown) {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed >= 0 ? parsed : 0;
}

function normalizeRows(value: unknown, key: string, label: string): JsonObject[] {
  const rows = (Array.isArray(value) ? value : []).map((item) => clone(objectValue(item)));
  const ids = rows.map((row) => text(row[key]));
  if (ids.some((id) => !id)) throw new BadRequestException(`${label}: отсутствует ${key}`);
  if (new Set(ids).size !== ids.length) throw new BadRequestException(`${label}: дублирующийся ${key}`);
  rows.forEach((row, index) => { row[key] = ids[index]; });
  return rows;
}

function normalizeUEI(value: unknown) {
  const source = objectValue(value);
  return {
    entities: clone(objectValue(source.entities)),
    relations: clone(objectValue(source.relations)),
    revoked: Array.isArray(source.revoked) ? clone(source.revoked) : [],
  };
}

function normalizeBundle(value: unknown): BusinessBundle {
  const source = objectValue(value);
  return {
    people: normalizeRows(source.people, 'key', 'Люди'),
    uei: normalizeUEI(source.uei),
    records: normalizeRows(source.records, 'id', 'Записи'),
    recordEvents: normalizeRows(source.recordEvents, 'id', 'История записей'),
  };
}

function normalizeOperational(value: unknown): OperationalBundle {
  const source = objectValue(value);
  const bookingSettings = source.bookingSettings && typeof source.bookingSettings === 'object' && !Array.isArray(source.bookingSettings)
    ? clone(objectValue(source.bookingSettings))
    : null;
  return {
    days: (Array.isArray(source.days) ? source.days : []).map((item) => clone(objectValue(item))),
    procedures: (Array.isArray(source.procedures) ? source.procedures : []).map((item) => clone(objectValue(item))),
    procedureHistory: (Array.isArray(source.procedureHistory) ? source.procedureHistory : []).map((item) => clone(objectValue(item))),
    bookingSettings,
  };
}

function stable(value: any): any {
  if (Array.isArray(value)) return value.map(stable);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.keys(value).sort().map((key) => [key, stable(value[key])]));
}

function canonical(value: BusinessBundle) {
  return JSON.stringify(stable(value));
}

function canonicalJson(value: unknown) {
  return JSON.stringify(stable(value));
}

function canonicalOperational(value: OperationalBundle) {
  return JSON.stringify(stable(value));
}

function json(value: unknown): Prisma.InputJsonValue {
  return clone(value) as Prisma.InputJsonValue;
}

function uniqueStrings(values: unknown[]) {
  return [...new Set(values.map((value) => text(value)).filter(Boolean))];
}

function accountIdsFromPerson(person: JsonObject) {
  return uniqueStrings(Array.isArray(person.accounts) ? person.accounts : []);
}

function phoneDigits(value: unknown) {
  return text(value).replace(/\D/g, '');
}

function phonesMatch(left: unknown, right: unknown) {
  const a = phoneDigits(left);
  const b = phoneDigits(right);
  if (!a || !b) return false;
  if (a === b) return true;
  return a.length === 11 && b.length === 11 && a.slice(1) === b.slice(1)
    && ((a.startsWith('7') && b.startsWith('8')) || (a.startsWith('8') && b.startsWith('7')));
}

function personHasPhone(person: JsonObject, phone: unknown) {
  return (Array.isArray(person.phones) ? person.phones : []).some((value) => phonesMatch(value, phone));
}

@Injectable()
export class BusinessStateService {
  async transferState(tx: Prisma.TransactionClient, tenantId: string) {
    await lockTenantUEIInTx(tx, tenantId);
    return captureOwnedState(tx, tenantId, ['Person', 'UeiState', 'BusinessOperationalState']);
  }
  async restoreTransfer(tx: Prisma.TransactionClient, tenantId: string, before: TransferState, after: TransferState, checkOnly = false) {
    await lockTenantUEIInTx(tx, tenantId);
    return restoreOwnedState(tx,tenantId,['Person', 'UeiState', 'BusinessOperationalState'],before,after,checkOnly);
  }

  constructor(
    private readonly prisma: PrismaService,
    private readonly records: RecordService,
    private readonly procedures: ProcedureService,
  ) {}

  private async bundle(tenantId: string) {
    const [people, identity, records, recordEvents] = await Promise.all([
      this.prisma.person.findMany({ where: { tenantId }, orderBy: [{ position: 'asc' }, { createdAt: 'asc' }] }),
      this.prisma.ueiState.findUnique({ where: { tenantId } }),
      this.prisma.record.findMany({ where: { tenantId }, orderBy: [{ position: 'asc' }, { createdAt: 'asc' }] }),
      this.prisma.recordEvent.findMany({ where: { tenantId }, orderBy: [{ position: 'asc' }, { createdAt: 'asc' }] }),
    ]);
    return {
      people: people.map((row) => clone(row.data)),
      uei: normalizeUEI(identity?.data || {}),
      records: records.map((row) => clone(row.data)),
      recordEvents: recordEvents.map((row) => clone(row.data)),
    };
  }

  async get(tenantId: string) {
    return this.bundle(tenantId);
  }

  async upsertPerson(tenantId: string, key: string, body: unknown, actor?: HistoryActor) {
    return withTenantHistoryActor(this.prisma, actor, tx=>this.upsertPersonInTx(tx,tenantId,key,body));
  }

  async upsertPersonInTx(tx: Prisma.TransactionClient, tenantId: string, key: string, body: unknown) {
    const source = objectValue(body);
    const person = clone(objectValue(source.person ?? source));
    const normalizedKey = text(key);
    if (!normalizedKey) throw new BadRequestException('У Person отсутствует key');
    person.key = normalizedKey;
    const stored = await tx.person.findUnique({ where: { tenantId_key: { tenantId, key: normalizedKey } } });
    const previous = objectValue(stored?.data);
    const legacy = { import: 'import', manual: 'added', registration: 'registered' };
    const previousStatus = text(previous.contactStatus)
      || legacy[text(previous.creationSource) as keyof typeof legacy] || '';
    const requested = text(person.contactStatus)
      || legacy[text(person.creationSource) as keyof typeof legacy] || '';
    const linked = (Array.isArray(person.accounts) && person.accounts.some(Boolean))
      || (Array.isArray(previous.accounts) && previous.accounts.some(Boolean));
    // Registration upgrades both imported and added contacts. Subsequent
    // edits or imports cannot downgrade a registered person.
    person.contactStatus = linked || previousStatus === 'registered'
      ? 'registered'
      : stored ? (previousStatus || 'added')
        : requested === 'import' ? 'import' : 'added';
    delete person.creationSource;
    await tx.person.upsert({
      where: { tenantId_key: { tenantId, key: normalizedKey } },
      create: { tenantId, key: normalizedKey, position: positionValue(source.position), data: json(person) },
      update: { position: positionValue(source.position), data: json(person) },
    });
    return person;
  }

  async importPerson(tenantId: string, input: JsonObject, targetId: string, tx: Prisma.TransactionClient, ownership: JsonObject = {}) {
    await lockTenantUEIInTx(tx, tenantId);
    input={...input,...(input.birthday!==undefined?{birthDate:input.birthday}:{})};
    if(input.gender){
      const genders:JsonObject={'М':'male','м':'male','Мужской':'male','мужской':'male',
        'Ж':'female','ж':'female','Женский':'female','женский':'female',
        male:'male',female:'female'};
      const mapped=genders[text(input.gender)];
      if(!mapped)throw new BadRequestException('Пол: укажите М, Ж, Мужской или Женский');
      input.gender=mapped;
    }
    const rows = await tx.person.findMany({ where: { tenantId } });
    const identityRow = await tx.ueiState.findUnique({ where: { tenantId } });
    const identity = normalizeUEI(identityRow?.data || {});
    const savedUei = text(identity.relations[`person:${targetId}`]);
    const mayCorrectUei = !!targetId && ownership.uei && ownership.uei === savedUei;
    const resolved = resolveTransferredPerson(rows.map(row => objectValue(row.data)), identity,
      mayCorrectUei ? { ...input, uei: undefined } : input, targetId);
    if (!text(input.name) && !resolved.person) throw new BadRequestException('Не указано имя');
    const previous = resolved.person;
    const key = previous?.key || randomUUID();
    const person: JsonObject = {
      ...(previous || {}), key,
      // Import only labels a NEW contact; existing contact status is preserved.
      ...(!previous ? { contactStatus: 'import' } : {}),
    };
    for (const field of ['name', 'surname', 'createdAt','birthDate','gender','note']) {
      if (input[field] === undefined) continue;
      const value = text(input[field]); const current = text(previous?.[field]);
      const ownsCurrent = ownership[field] !== undefined && ownership[field] === current;
      if (previous && current && current !== value && !ownsCurrent) throw new ConflictException(`Нельзя изменить ${field === 'name' ? 'имя' : field === 'surname' ? 'фамилию' : field === 'note' ? 'примечание' : 'поле'}: значение не принадлежит этому переносу. Проверьте данные.`);
      person[field] = value;
      if (!previous || !current || ownsCurrent) ownership[field] = value;
      else delete ownership[field];
    }
    for (const [field, collection] of [['phone', 'phones'], ['email', 'emails']]) {
      if (input[field] === undefined) continue;
      const normalize = field === 'phone' ? normalizePhone : text;
      const value = normalize(input[field]);
      const values: any[] = Array.isArray(previous?.[collection]) ? previous[collection] : [];
      const owned = text(ownership[field]);
      const retained = values.filter(item => !owned || normalize(item) !== owned);
      const independent = retained.some(item => normalize(item) === value);
      if (value && !independent) retained.push(value);
      person[collection] = retained;
      if (value && !independent) ownership[field] = value; else delete ownership[field];
    }
    // Secondary contacts use the same arrays as the Q editor. The upload
    // only adds its own values, preserving independently entered contacts.
    for(const [field,collection] of [
      ['additionalEmail','emails'],['telegram','telegrams'],
      ['additionalTelegram','telegrams'],
    ] as const){
      if(input[field]===undefined)continue;
      const incoming=text(input[field]);
      if(!incoming)continue;
      if(collection==='emails' && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(incoming))
        throw new BadRequestException('Проверьте Email');
      const values=Array.isArray(person[collection])?[...person[collection]]:[];
      const own=text(ownership[field]);
      const next=values.filter((entry:unknown)=>!own||text(entry)!==own);
      if(!next.some((entry:unknown)=>text(entry)===incoming)){
        next.push(incoming);
        ownership[field]=incoming;
      }else delete ownership[field];
      person[collection]=next;
    }
    if(input.discountPercent!==undefined){
      const percent=Number(input.discountPercent);
      if(!Number.isFinite(percent)||percent<0||percent>100)
        throw new BadRequestException('Скидка должна быть от 0 до 100%');
      const existing=Number(previous?.discountPercent||0);
      const owns=ownership.discountPercent!==undefined && Number(ownership.discountPercent)===existing;
      if(previous && existing!==percent && existing>0 && !owns)
        throw new ConflictException('У человека уже есть личная скидка. Измените её в карточке.');
      if(percent>0 && existing!==percent){
        const {sources}=await resolveActiveDepositPriceCondition(tx,tenantId,key,new Date());
        if(sources.length)
          throw new ConflictException('Личная скидка пересекается со скидкой программы. Проверьте условия в карточке.');
      }
      person.discountPercent=percent;
      if(existing!==percent){
        person.discountAssignedAt=percent>0?new Date().toISOString():'';
      }
      ownership.discountPercent=percent;
    }
    if (mayCorrectUei && input.uei !== undefined) {
      const next = text(input.uei) ? normalizeUEIValue(input.uei) : '';
      if (next === '0000') throw new ConflictException('0000 не является действительным UEI');
      const used = identity.entities[next];
      if (next && used && (used.members || []).some((member: string) => member !== `person:${key}`)) throw new ConflictException('UEI конфликтует с уже сохранённым UEI');
      if (next !== savedUei) {
        const old = identity.entities[savedUei];
        if (old && (old.members || []).some((member: string) => member !== `person:${key}`)) throw new ConflictException('UEI имеет независимые связи. Проверьте данные.');
        delete identity.entities[savedUei]; delete identity.relations[`person:${key}`];
      }
      resolved.uei = next;
      ownership.uei = next;
    }
    if (resolved.uei && !identity.relations[`person:${key}`]) {
      const used = identity.entities[resolved.uei];
      if (used && (used.members || []).some((member: string) => member !== `person:${key}`)) throw new ConflictException('UEI конфликтует с уже сохранённым UEI');
      identity.entities[resolved.uei] = used || { uei: resolved.uei, owner: { type: 'person', id: key }, members: [`person:${key}`], history: [], reserved: true };
      identity.relations[`person:${key}`] = resolved.uei;
      ownership.uei = resolved.uei;
    }
    if(input.additionalPhone!==undefined) {
      const additional=normalizePhone(input.additionalPhone);if(!additional)throw new BadRequestException('Неверный формат дополнительного телефона');
      const existingRows=rows.map(row=>objectValue(row.data));
      if(previous){
        resolveTransferredPerson(existingRows,identity,{phone:input.additionalPhone},key);
      }else if(existingRows.some(item=>(Array.isArray(item.phones)?item.phones:[])
        .some((phone:unknown)=>normalizePhone(phone)===additional))){
        throw new ConflictException('Дополнительный телефон уже принадлежит другому человеку');
      }
      const values=Array.isArray(person.phones)?person.phones:[];const previousAdditional=text(ownership.additionalPhone);
      const phones=values.filter((value:unknown)=>!previousAdditional || normalizePhone(value)!==previousAdditional);
      if(!phones.some((value:unknown)=>normalizePhone(value)===additional)){phones.push(additional);ownership.additionalPhone=additional;}else delete ownership.additionalPhone;
      person.phones=phones;
    }
    // A verified Email supplied by the person in User always precedes CRM
    // values. The earlier addresses stay available as secondary Emails.
    const linkedAccounts=(Array.isArray(person.accounts)?person.accounts:[])
      .map((value:unknown)=>text(value)).filter(Boolean);
    if(linkedAccounts.length){
      const verifiedRows=await tx.$queryRaw<Array<{ email:string }>>(
        Prisma.sql`SELECT "email" FROM "Account"
          WHERE "id" IN (${Prisma.join(linkedAccounts)}) AND "emailVerifiedAt" IS NOT NULL LIMIT 1`
      );
      const verifiedEmail=text(verifiedRows[0]?.email).toLowerCase();
      if(verifiedEmail){
        const emails=Array.isArray(person.emails)?person.emails:[];
        person.emails=[verifiedEmail,...[...new Set(emails.map((v:unknown)=>text(v).toLowerCase())
          .filter(Boolean))].filter(value=>value!==verifiedEmail)];
      }
    }
    await tx.person.upsert({ where: { tenantId_key: { tenantId, key } },
      create: { tenantId, key, position: rows.length, data: json(person) }, update: { data: json(person) } });
    await tx.ueiState.upsert({ where: { tenantId }, create: { tenantId, data: json(identity) }, update: { data: json(identity) } });
    return key;
  }

  async resolveTransferPerson(tenantId: string, input: JsonObject, tx: Prisma.TransactionClient) {
    const rows = await tx.person.findMany({ where: { tenantId } });
    const identityRow = await tx.ueiState.findUnique({ where: { tenantId } });
    const resolved = resolveTransferredPerson(rows.map(row => objectValue(row.data)), normalizeUEI(identityRow?.data || {}), input);
    if (!resolved.person) throw new BadRequestException('Не удалось однозначно определить человека');
    return resolved.person;
  }

  async importSchedule(tenantId: string, input: JsonObject, targetId: string, tx: Prisma.TransactionClient) {
    const row = await tx.businessOperationalState.findUnique({ where: { tenantId } });
    const bundle = normalizeOperational(row?.data || {});
    const existing = bundle.days.filter(day => text(day.workplaceId) === text(input.workplaceId) && text(day.date).slice(0, 10) === input.date);
    if (!targetId && existing.length) throw new ConflictException('График на эту дату уже существует. Укажите ID переноса для корректировки.');
    const id = targetId || randomUUID();
    const day = { ...input, id };
    const position = bundle.days.findIndex(day => day.id === id);
    if (targetId && position < 0) throw new BadRequestException('Перенесённый день графика не найден');
    if (position < 0) bundle.days.push(day); else bundle.days[position] = day;
    await tx.businessOperationalState.upsert({ where: { tenantId }, create: { tenantId, data: json(bundle) }, update: { data: json(bundle) } });
    return id;
  }

  async deletePersonChain(tenantId: string, key: string, actor: { platformAccountId: string; role: string }) {
    const id = text(key);
    if (!id) throw new BadRequestException('Клиент не выбран');
    return this.prisma.$transaction(async tx => {
      await setRecordHistoryActorInTx(tx, actor);
      return deletePersonChainInTx(tx, tenantId, id, recordId => this.records.releaseRecordSalesInTx(tx, tenantId, recordId));
    }, { isolationLevel: 'Serializable', timeout: 60000 });
  }

  async updateUEI(tenantId: string, body: unknown, actor?: HistoryActor) {
    const source = objectValue(body);
    const uei = normalizeUEI(source.uei ?? source);
    const hasExpected = Object.hasOwn(source, 'expectedUEI');
    const expected = source.expectedUEI;
    if (hasExpected && (!expected || typeof expected !== 'object' || Array.isArray(expected)
      || !expected.entities || typeof expected.entities !== 'object' || Array.isArray(expected.entities)
      || !expected.relations || typeof expected.relations !== 'object' || Array.isArray(expected.relations)
      || !Array.isArray(expected.revoked))) throw new BadRequestException('Некорректная исходная версия связей.');
    await withTenantHistoryActor(this.prisma, actor, async tx => {
      await lockTenantUEIInTx(tx, tenantId);
      const current = await tx.ueiState.findUnique({ where: { tenantId } });
      if (hasExpected && canonicalJson(normalizeUEI(current?.data)) !== canonicalJson(normalizeUEI(expected)))
        throw new ConflictException('Связи изменились. Обновите данные и повторите действие.');
      return tx.ueiState.upsert({
        where: { tenantId },
        create: { tenantId, data: json(uei) },
        update: { data: json(uei) },
      });
    });
    return uei;
  }

  async saveRecordConsumables(tenantId:string,recordId:string,body:unknown){
    return this.records.persistProfessionalRecipe(tenantId,text(recordId),body);
  }

  async correctRecordProcedure(tenantId: string, recordId: string, body: unknown, actor: { platformAccountId: string; role: string }) {
    return this.records.correctProcedure(tenantId, recordId, body, actor);
  }

  async upsertRecord(tenantId: string, recordId: string, body: unknown) {
    const id = text(recordId);
    if (!id) throw new BadRequestException('У записи отсутствует id');
    return this.records.upsertFromOwner(tenantId, id, body);
  }

  async deleteRecord(
    tenantId:string,recordId:string,
    actor:{platformAccountId:string;role:string}={platformAccountId:'',role:''},
  ) {
    const id=text(recordId);
    return serializableTransaction(this.prisma,async tx=>{
      // Record -> Finance -> loyalty/stock is the same lock order as payment.
      await tx.$queryRaw`SELECT id FROM "BusinessRecord" WHERE "tenantId"=${tenantId} AND "recordId"=${id} FOR UPDATE`;
      const existing=await tx.record.findUnique({where:{tenantId_recordId:{tenantId,recordId:id}}});
      if(!existing)return {recordId:id,deleted:0,deletedEvents:0,deletedFinanceOperations:0,deletedSettlements:0,
        affectedPersonKeys:[],affectedDepositIds:[],preservedNotes:0};
      await setRecordHistoryActorInTx(tx, actor);
      const affected=await restoreRecordMoneyInTx(tx,tenantId,id,existing.data);
      const record=objectValue(existing.data),person=objectValue(record.person);
      const events=await tx.recordEvent.findMany({where:{tenantId,recordId:id},select:{data:true}});
      const lifecycle=this.records.projectLifecycle(record,events.map(row=>objectValue(row.data)));
      const targetSnapshot={type:'record',id,date:text(record.date).slice(0,10),from:text(record.from).slice(0,5),to:text(record.to).slice(0,5),
        workplaceId:text(record.workplaceId),status:text(lifecycle.status||record.status),person:{id:text(person.id),key:text(person.key),uei:text(person.uei),name:text(person.name),surname:text(person.surname)}};
      const preservedNotes=await tx.$executeRaw`UPDATE "Note" SET "context"=CASE WHEN jsonb_typeof("context")='object' THEN "context" ELSE '{}'::jsonb END
        || jsonb_build_object('targetSnapshot',${JSON.stringify(targetSnapshot)}::jsonb),"updatedAt"=CURRENT_TIMESTAMP
        WHERE "tenantId"=${tenantId} AND "ownerType"='profile' AND "targetType"='record' AND "targetId"=${id}`;
      await this.records.releaseRecordSalesInTx(tx,tenantId,id);
      const facts=await deleteRecordRowsInTx(tx, tenantId, id);
      return {recordId:id,...facts,...affected,preservedNotes};
    },12000);
  }

  async deleteRecordEvents(tenantId: string, recordId: string) {
    const result = await this.prisma.recordEvent.deleteMany({ where: { tenantId, recordId: text(recordId) } });
    return { deleted: result.count };
  }

  async upsertRecordEvent(tenantId: string, eventId: string, body: unknown) {
    const source = objectValue(body);
    const event = clone(objectValue(source.event ?? source));
    const id = text(eventId);
    const recordId = text(event.recordId);
    if (!id || !recordId) throw new BadRequestException('У события записи отсутствует id или recordId');
    event.id = id;
    event.recordId = recordId;
    const existing = await this.prisma.recordEvent.findUnique({ where: { tenantId_eventId: { tenantId, eventId: id } } });
    if (existing) {
      const sameRecord = existing.recordId === recordId;
      const sameData = canonicalJson(objectValue(existing.data)) === canonicalJson(event);
      if (!sameRecord || !sameData) throw new ConflictException('Событие Record неизменяемо и не может быть переписано');
      return clone(objectValue(existing.data));
    }
    if (text(event.type) === 'created') {
      const recordEvents = await this.prisma.recordEvent.findMany({ where: { tenantId, recordId } });
      const created = recordEvents.find((row) => text(objectValue(row.data).type) === 'created');
      if (created) return clone(objectValue(created.data));
    }
    await this.prisma.recordEvent.create({ data: { tenantId, eventId: id, recordId, position: positionValue(source.position), data: json(event) } });
    return event;
  }

  private async ensureOperationalState(tenantId: string) {
    return this.prisma.businessOperationalState.upsert({
      where: { tenantId },
      create: { tenantId, data: json(normalizeOperational({})) },
      update: {},
    });
  }

  private async operationalBundle(tenantId: string) {
    const row = await this.ensureOperationalState(tenantId);
    return normalizeOperational(row.data);
  }

  async getOperational(tenantId: string) {
    return this.operationalBundle(tenantId);
  }

  async updateOperationalDataset(tenantId: string, dataset: string, body: unknown) {
    const key = text(dataset);
    if (!OPERATIONAL_DATASETS.has(key)) throw new BadRequestException('Неизвестный набор рабочих данных');
    const row = await this.ensureOperationalState(tenantId);
    const current = normalizeOperational(row.data);
    const source = objectValue(body);
    const value = source.value;
    if (key === 'bookingSettings') current.bookingSettings = value && typeof value === 'object' && !Array.isArray(value) ? clone(objectValue(value)) : null;
    else (current as any)[key] = Array.isArray(value) ? clone(value) : [];
    await this.prisma.businessOperationalState.update({ where: { tenantId }, data: { data: json(current) } });
    return current;
  }

  async publicOperational(tenantId: string) {
    const row = await this.ensureOperationalState(tenantId);
    const current = normalizeOperational(row.data);
    const workplaceIds = uniqueStrings(current.procedures.flatMap((procedure) =>
      (Array.isArray(procedure.workplaces) ? procedure.workplaces : [])
        .map((assignment) => assignment?.workplaceId ?? assignment?.key ?? assignment?.id),
    ));
    return {
      ...current,
      procedures: this.procedures.publicBookingCatalog(current.procedures, workplaceIds),
    };
  }

  async bookingIdentityForAccount(tenantId: string, accountId: string) {
    const id = text(accountId);
    const [rows, identityRow] = await Promise.all([
      this.prisma.person.findMany({ where: { tenantId }, orderBy: [{ position: 'asc' }, { createdAt: 'asc' }] }),
      this.prisma.ueiState.findUnique({ where: { tenantId } }),
    ]);
    const people = rows.map((row) => ({ row, person: objectValue(row.data) }));
    const matched = people.find(({ person }) => accountIdsFromPerson(person).includes(id)) || null;
    if (!matched) return { person: null, matchedPerson: null, uei: '', memberPeople: [], accountIds: id ? [id] : [] };

    const identity = normalizeUEI(identityRow?.data || {});
    const matchedKey = text(matched.person.key || matched.row.key);
    const uei = text(identity.relations[`person:${matchedKey}`]);
    const entity = uei ? objectValue(identity.entities[uei]) : {};
    const memberKeys = uei
      ? uniqueStrings((Array.isArray(entity.members) ? entity.members : [])
          .map((value) => text(value))
          .filter((value) => value.startsWith('person:'))
          .map((value) => value.slice(7)))
      : [matchedKey];
    const memberPeople = people.filter(({ row, person }) => memberKeys.includes(text(person.key || row.key)));
    const ownerKey = objectValue(entity.owner).type === 'person' ? text(objectValue(entity.owner).id) : '';
    const primary = memberPeople.find(({ row, person }) => text(person.key || row.key) === ownerKey) || matched;
    const accountIds = uniqueStrings(memberPeople.flatMap(({ person }) => accountIdsFromPerson(person)));
    return {
      person: primary.person,
      matchedPerson: matched.person,
      uei,
      memberPeople: memberPeople.map(({ person }) => person),
      accountIds: accountIds.length ? accountIds : [id],
    };
  }

  async accountIdsForIdentity(tenantId: string, phoneValue: unknown, ueiValue: unknown) {
    const phone = text(phoneValue);
    const requestedUei = text(ueiValue);
    if (!phone && !requestedUei) return [];
    const [rows, identityRow] = await Promise.all([
      this.prisma.person.findMany({ where: { tenantId }, orderBy: [{ position: 'asc' }, { createdAt: 'asc' }] }),
      this.prisma.ueiState.findUnique({ where: { tenantId } }),
    ]);
    const people = rows.map((row) => ({ row, person: objectValue(row.data) }));
    const identity = normalizeUEI(identityRow?.data || {});
    const memberKeys = new Set<string>();
    const addUeiMembers = (uei: string) => {
      const entity = objectValue(identity.entities[uei]);
      for (const member of Array.isArray(entity.members) ? entity.members : []) {
        const value = text(member);
        if (value.startsWith('person:')) memberKeys.add(value.slice(7));
      }
    };
    if (requestedUei) addUeiMembers(requestedUei);
    if (phone) {
      for (const { row, person } of people) {
        if (!personHasPhone(person, phone)) continue;
        const key = text(person.key || row.key);
        if (!key) continue;
        memberKeys.add(key);
        const linkedUei = text(identity.relations[`person:${key}`]);
        if (linkedUei) addUeiMembers(linkedUei);
      }
    }
    return uniqueStrings(
      people
        .filter(({ row, person }) => memberKeys.has(text(person.key || row.key)))
        .flatMap(({ person }) => accountIdsFromPerson(person)),
    );
  }
}
