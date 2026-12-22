import { BadRequestException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma.service';
import { describePriceConditionConflict } from '../../../core/loyalty/price-condition.js';
import { depositPersonKey, expireDepositInstances } from './deposit-state';
import { planProfessionalPriceCondition } from '../finance/professional-payment-plan';

type JsonObject = Record<string, any>;
type Db = PrismaService | Prisma.TransactionClient;

function objectValue(value: unknown): JsonObject {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as JsonObject : {};
}

function text(value: unknown) {
  return String(value ?? '').trim();
}

// Deposit terms are calendar dates, not payment-operation timestamps.
export function visitDatePriceMoment(value: unknown): Date {
  const day = text(value).slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) throw new BadRequestException('Некорректная дата визита');
  const at = new Date(day + 'T12:00:00.000Z');
  if (Number.isNaN(at.getTime()) || at.toISOString().slice(0, 10) !== day) {
    throw new BadRequestException('Некорректная дата визита');
  }
  return at;
}

export async function resolveActiveDepositPriceCondition(
  db: Db, tenantId: string, key: string, at: Date, extraSources: JsonObject[] = [],
) {
  if (key) await expireDepositInstances(db, tenantId);
  const deposits = key ? await db.loyaltyDepositInstance.findMany({
    where: { tenantId, personKey: key },
    orderBy: [{ fundedAt: 'asc' }, { createdAt: 'asc' }],
    select: { depositId: true, programId: true, programName: true, fundedAt: true, status: true, terms: true },
  }) : [];
  return planProfessionalPriceCondition('automatic', at, deposits, extraSources);
}

// The account's assigned personal discount is the existing Professional
// Account price condition. Resolve it from the tenant-owned Person, never
// from a request's percentage, and leave the arithmetic to Professional.
export async function resolveAccountRecordPriceCondition(db: Db, tenantId: string, personValue: unknown, at: Date) {
  const key = depositPersonKey(personValue);
  const [person, deposits] = key ? await Promise.all([
    db.person.findUnique({ where: { tenantId_key: { tenantId, key } }, select: { data: true } }),
    db.loyaltyDepositInstance.findMany({ where: { tenantId, personKey: key },
      orderBy: [{ fundedAt: 'asc' }, { createdAt: 'asc' }],
      select: { depositId: true, programId: true, programName: true, fundedAt: true, status: true, terms: true } }),
  ]) : [null, []] as const;
  const condition = await planProfessionalPriceCondition('account', at, [...deposits], [], objectValue(person?.data));
  if (condition.conflict) {
    throw new BadRequestException(`Программная процентная скидка задваивается: ${describePriceConditionConflict(condition)}. Оставьте один программный источник процентного условия.`);
  }
  return condition;
}

export async function resolvePersonPricePercent(
  db: Db,
  tenantId: string,
  personValue: unknown,
  at = new Date(),
  extraSources: JsonObject[] = [],
) {
  const condition = await resolveActiveDepositPriceCondition(db,tenantId,depositPersonKey(personValue),at,extraSources);
  if (condition.conflict) {
    throw new BadRequestException(`Программная процентная скидка задваивается: ${describePriceConditionConflict(condition)}. Оставьте один программный источник процентного условия.`);
  }
  return condition;
}

export async function resolveSelectedRecordProgramPricePercent(
  db: Db,
  tenantId: string,
  personValue: unknown,
  selectedProgramValue: unknown,
  at = new Date(),
) {
  const selected = objectValue(selectedProgramValue);
  // An assigned deposit is automatic unless an explicit different program
  // selection overrides it. Only one active percentage source is permitted.
  if (!text(selected.type)) return resolvePersonPricePercent(db, tenantId, personValue, at);
  if (text(selected.type) !== 'deposit') return planProfessionalPriceCondition('other', at, []);
  const personKey = depositPersonKey(personValue);
  const id = text(selected.assignmentId);
  if (!personKey || !id) return planProfessionalPriceCondition('selected', at, []);
  await expireDepositInstances(db, tenantId, id);
  const row = await db.loyaltyDepositInstance.findUnique({
    where: { tenantId_depositId: { tenantId, depositId: id } },
    select: { depositId: true, programId: true, programName: true, personKey: true, fundedAt: true, status: true, terms: true },
  });
  if (!row) throw new BadRequestException('Выбранный депозит не найден');
  if (row.personKey !== personKey) throw new BadRequestException('Выбранный депозит принадлежит другому человеку');
  const condition = await planProfessionalPriceCondition('selected', at, [row]);
  if (condition.unavailable) throw new BadRequestException(`Депозит «${row.programName || 'Депозит'}» недоступен`);
  return condition;
}
