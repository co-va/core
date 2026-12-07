import { BadRequestException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma.service';
import { planProfessionalDepositActivity, planProfessionalDepositExpiry, planProfessionalDepositHistory, planProfessionalDepositOpening } from '../finance/professional-payment-plan';

type JsonObject = Record<string, any>;
type Db = PrismaService | Prisma.TransactionClient;

type DepositAllocation = {
  depositId: string;
  name: string;
  amount: number;
  principalAmount: number;
  benefitAmount: number;
};

function objectValue(value: unknown): JsonObject {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as JsonObject : {};
}

function text(value: unknown) {
  return String(value ?? '').trim();
}

function numberValue(value: unknown) {
  const number = Number(String(value ?? '').replace(',', '.'));
  return Number.isFinite(number) ? number : 0;
}

export function depositMoney(value: unknown) {
  return Math.round(Math.max(0, numberValue(value)) * 100) / 100;
}

export function depositBenefitMode(value: unknown) {
  const terms = objectValue(value);
  const type = text(terms.benefitType).toLowerCase();
  if (type === 'discount') return 'discount';
  if (type === 'accrual') return 'accrual';
  return 'none';
}

export function depositBenefitRate(value: unknown) {
  const terms = objectValue(value);
  return Math.max(0, Math.min(100, numberValue(terms.benefitValue)));
}

// Price-condition benefit is a non-cash fact. Keep the existing net allocation
// contract: gross charge minus conditional benefit equals the actual payment.
export function depositDiscountForPayment(conditionValue: unknown, settlementValue: unknown, netValue: unknown, paidBeforeValue: unknown = 0) {
  const condition = objectValue(conditionValue);
  const settlement = objectValue(settlementValue);
  const depositId = text(condition.depositId);
  if (condition.programType !== 'deposit' || !depositId) return null;
  const netAmount = depositMoney(netValue);
  const total = depositMoney(settlement.planTotal);
  const benefit = depositMoney(settlement.pricePercentTotal);
  if (!total || !netAmount || !benefit) return null;
  const before = Math.min(total, depositMoney(paidBeforeValue));
  const after = Math.min(total, depositMoney(before + netAmount));
  const benefitAmount = depositMoney(depositMoney(benefit * after / total) - depositMoney(benefit * before / total));
  return { depositId, netAmount, benefitAmount, grossAmount: depositMoney(netAmount + benefitAmount),
    articleId: 'system-deposit-benefit-granted', articleName: 'Предоставление выгоды по депозиту' };
}

export function savedDepositDiscount(dataValue: unknown) {
  const data = objectValue(dataValue);
  const saved = objectValue(data.depositDiscount);
  if (text(saved.depositId)) {
    const netAmount = depositMoney(saved.netAmount);
    const benefitAmount = depositMoney(saved.benefitAmount);
    return { depositId: text(saved.depositId), netAmount, benefitAmount, grossAmount: depositMoney(netAmount + benefitAmount),
      articleId: 'system-deposit-benefit-granted', articleName: 'Предоставление выгоды по депозиту' };
  }
  // Old native payments already carry the server-selected source and settlement.
  // Never infer an assignment from an imported discount without a source ID.
  return depositDiscountForPayment(data.priceCondition, data.settlement, data.serviceAmount);
}

export function depositDiscountForRefund(paymentData: unknown, netValue: unknown, refundedBeforeValue: unknown = 0) {
  const original = savedDepositDiscount(paymentData);
  if (!original || !original.netAmount) return null;
  const before = Math.min(original.netAmount, depositMoney(refundedBeforeValue));
  const netAmount = Math.min(depositMoney(netValue), depositMoney(original.netAmount - before));
  if (!netAmount) return null;
  const after = depositMoney(before + netAmount);
  const benefitAmount = depositMoney(depositMoney(original.benefitAmount * after / original.netAmount)
    - depositMoney(original.benefitAmount * before / original.netAmount));
  return { depositId: original.depositId, netAmount, benefitAmount, grossAmount: depositMoney(netAmount + benefitAmount),
    articleId: 'system-deposit-benefit-reversed', articleName: 'Аннулирование выгоды по депозиту' };
}

export function depositTermActiveAt(value: unknown, at: Date) {
  const terms = objectValue(value);
  const mode = text(terms.termMode).toLowerCase();
  if (mode !== 'dated' && mode !== 'fixed') return true;
  const day = at.toISOString().slice(0, 10);
  const start = text(terms.termStartDate).slice(0, 10);
  const end = text(terms.termEndDate).slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(end)) return false;
  if (/^\d{4}-\d{2}-\d{2}$/.test(start) && day < start) return false;
  return day <= end;
}

// Historical visibility is based on effective date, not a present-day status.
// Materialized balances/status may have been cleared by expiry after the visit.
function depositWasFundedAt(row: { fundedAt?: Date | string }, at: Date) {
  const funded = row.fundedAt && typeof (row.fundedAt as Date).toISOString === 'function'
    ? (row.fundedAt as Date).toISOString() : text(row.fundedAt);
  return !funded || funded.slice(0, 10) <= at.toISOString().slice(0, 10);
}

function depositPriceEligibleAt(row: { status: string; fundedAt?: Date | string; terms: unknown }, at: Date) {
  const status = text(row.status);
  // A previously expired deposit is valid for pricing a PAST visit inside
  // its term, never for a visit today or in the future.
  const today = new Date().toISOString().slice(0, 10);
  const historical = at.toISOString().slice(0, 10) < today;
  const end = text(objectValue(row.terms).termEndDate).slice(0, 10);
  // A row expired before the end of its configured term is not a
  // historically valid discount just because its visit date is in the past.
  const naturallyExpired = /^\d{4}-\d{2}-\d{2}$/.test(end) && end < today;
  return (status === 'active' || (historical && status === 'expired' && naturallyExpired))
    && depositWasFundedAt(row, at)
    && depositTermActiveAt(row.terms, at);
}

export function depositPersonKey(value: unknown) {
  const person = objectValue(value);
  return text(person.key ?? person.personKey ?? person.id);
}

function normalizedDepositAllocations(values: unknown) {
  return (Array.isArray(values) ? values : [])
    .map((value) => {
      const row = objectValue(value);
      return {
        depositId: text(row.depositId ?? row.sourceId ?? row.id),
        name: text(row.name ?? row.label),
        amount: depositMoney(row.amount),
        principalAmount: row.principalAmount == null ? Math.max(0, depositMoney(depositMoney(row.amount) - depositMoney(row.benefitAmount))) : depositMoney(row.principalAmount),
        benefitAmount: row.benefitAmount == null ? Math.max(0, depositMoney(depositMoney(row.amount) - depositMoney(row.principalAmount == null ? row.amount : row.principalAmount))) : depositMoney(row.benefitAmount),
      };
    })
    .filter((row) => row.depositId && row.amount > 0);
}

export async function expireDepositInstances(db: Db, tenantId: string, depositId = '') {
  const rows = await db.loyaltyDepositInstance.findMany({
    where: { tenantId, status: 'active', ...(depositId ? { depositId } : {}) },
    select: { id: true, terms: true, updatedAt: true },
  });
  const expired = await planProfessionalDepositExpiry(rows, new Date());
  for (const row of expired) {
    // Update only the unchanged scoped row. A concurrent extension wins over
    // this old plan; expiration never erases balances.
    await db.loyaltyDepositInstance.updateMany({
      where: { tenantId, id: row.id, status: 'active', updatedAt: row.updatedAt },
      data: { status: 'expired' },
    });
  }
}

export async function createDepositInstance(db: Db, tenantId: string, input: {
  depositId: string;
  programId: string;
  programName: string;
  person: JsonObject;
  terms: JsonObject;
  amount: number;
  occurredAt: Date;
  fundingOperationId: string;
}) {
  const opening = await planProfessionalDepositOpening(input.amount, input.terms);
  return db.loyaltyDepositInstance.create({
    data: {
      id: input.depositId,
      tenantId,
      depositId: input.depositId,
      programId: input.programId,
      programName: input.programName,
      personKey: depositPersonKey(input.person),
      person: input.person as Prisma.InputJsonValue,
      terms: input.terms as Prisma.InputJsonValue,
      ...opening,
      status: 'active',
      fundedAt: input.occurredAt,
      fundingOperationId: input.fundingOperationId,
    },
  });
}

// One canonical projection of an active deposit into its price-condition source.
// Shared by settlement and batched /account/contacts reads; never use visibility
// flags here because a price condition is independent of deposit-card visibility.
export function depositPriceSourcesFromRows(
  rows: Array<{ personKey: string; status: string; fundedAt?: Date | string; terms: unknown; depositId: string; programId: string; programName: string }>,
  personKey: string,
  at: Date,
) {
  if (!personKey) return [];
  return rows
    .filter((row) => row.personKey === personKey
      && depositPriceEligibleAt(row, at)
      && depositBenefitMode(row.terms) === 'discount'
      && depositBenefitRate(row.terms) > 0)
    .map((row) => ({
      type: 'program',
      programType: 'deposit',
      depositId: row.depositId,
      programId: row.programId,
      name: row.programName || 'Депозит',
      percent: depositBenefitRate(row.terms),
    }));
}

export async function activeDepositPriceSources(db: Db, tenantId: string, personKey: string, at: Date) {
  if (!personKey) return [];
  await expireDepositInstances(db, tenantId);
  const historical = at.toISOString().slice(0, 10) < new Date().toISOString().slice(0, 10);
  const rows = await db.loyaltyDepositInstance.findMany({
    where: { tenantId, personKey, status: historical ? { in: ['active', 'expired'] } : 'active' },
    orderBy: [{ fundedAt: 'asc' }, { createdAt: 'asc' }],
  });
  return depositPriceSourcesFromRows(rows, personKey, at);
}

export async function selectedDepositPriceSource(
  db: Db,
  tenantId: string,
  personKey: string,
  depositId: string,
  at: Date,
) {
  const id = text(depositId);
  if (!id) return null;
  await expireDepositInstances(db, tenantId, id);
  const row = await db.loyaltyDepositInstance.findUnique({
    where: { tenantId_depositId: { tenantId, depositId: id } },
  });
  if (!row) throw new BadRequestException('Выбранный депозит не найден');
  if (personKey && row.personKey !== personKey) throw new BadRequestException('Выбранный депозит принадлежит другому человеку');
  if (!depositPriceEligibleAt(row, at)) {
    throw new BadRequestException(`Депозит «${row.programName || 'Депозит'}» недоступен`);
  }
  if (depositBenefitMode(row.terms) !== 'discount') return null;
  const rate = depositBenefitRate(row.terms);
  if (rate <= 0) return null;
  return {
    type: 'program',
    programType: 'deposit',
    depositId: row.depositId,
    programId: row.programId,
    name: row.programName || 'Депозит',
    percent: rate,
  };
}

export async function consumeDepositAllocations(
  db: Db, tenantId: string, values: unknown, expectedPersonKey: string,
  occurredAt: Date, historical = false, visitAt: Date | null = null,
) {
  const eligibilityAt = visitAt || occurredAt;
  // Read dated ledger facts only when the visit precedes today's UTC date.
  const requiresHistory = eligibilityAt.toISOString().slice(0,10) < new Date().toISOString().slice(0,10);
  const requested = normalizedDepositAllocations(values), seen = new Set<string>();
  const result: DepositAllocation[] = [];
  for (const request of requested) {
    if (seen.has(request.depositId)) throw new BadRequestException('Один депозит нельзя указать дважды');
    seen.add(request.depositId);
    if (!historical) await expireDepositInstances(db,tenantId,request.depositId);
    const row=await db.loyaltyDepositInstance.findUnique({where:{tenantId_depositId:{tenantId,depositId:request.depositId}}});
    if(!row)throw new BadRequestException('Депозит не найден');
    if(expectedPersonKey&&row.personKey!==expectedPersonKey)throw new BadRequestException('Депозит принадлежит другому человеку');
    const operations=requiresHistory?await db.financeOperation.findMany({
      where:{tenantId,kind:{in:['deposit-funding','deposit-withdrawal','payment','refund']}},
      orderBy:[{occurredAt:'asc'},{createdAt:'asc'}],
    }):[];
    const plan=await planProfessionalDepositActivity('consume',row,request,{occurredAt,eligibilityAt,historical,operations});
    if(plan.patch)await db.loyaltyDepositInstance.update({where:{id:row.id},data:plan.patch});
    result.push({
      depositId:row.depositId,
      name:request.name || (plan.historicalOnly ? (row.programName||'Депозит')+' · историческая оплата'
        : `${row.programName||'Депозит'} · остаток ${plan.available}`),
      amount:plan.allocation.amount,principalAmount:plan.allocation.principalAmount,benefitAmount:plan.allocation.benefitAmount,
    });
  }
  return result;
}

export async function restoreDepositAllocations(db: Db, tenantId:string, values:unknown, at:Date) {
  for(const allocation of normalizedDepositAllocations(values)){
    const row=await db.loyaltyDepositInstance.findUnique({where:{tenantId_depositId:{tenantId,depositId:allocation.depositId}}});
    if(!row)throw new BadRequestException('Депозит для возврата не найден');
    const withdrawalPresent=row.status==='closed'&&Boolean(await db.financeOperation.findFirst({
      where:{tenantId,kind:'deposit-withdrawal',sourceType:'deposit',sourceId:row.depositId,status:'completed'},select:{id:true},
    }));
    const plan=await planProfessionalDepositActivity('restore',row,allocation,{occurredAt:at,withdrawalPresent});
    if(plan.patch)await db.loyaltyDepositInstance.update({where:{id:row.id},data:plan.patch});
  }
}

export async function reconsumeDepositAllocations(db: Db,tenantId:string,values:unknown,expectedPersonKey:string,at:Date) {
  for(const allocation of normalizedDepositAllocations(values)){
    await expireDepositInstances(db,tenantId,allocation.depositId);
    const row=await db.loyaltyDepositInstance.findUnique({where:{tenantId_depositId:{tenantId,depositId:allocation.depositId}}});
    if(!row)throw new BadRequestException('Депозит для отмены возврата не найден');
    if(expectedPersonKey&&row.personKey!==expectedPersonKey)throw new BadRequestException('Депозит принадлежит другому человеку');
    const plan=await planProfessionalDepositActivity('reconsume',row,allocation,{occurredAt:at});
    if(plan.patch)await db.loyaltyDepositInstance.update({where:{id:row.id},data:plan.patch});
  }
}

export async function assertDepositDiscountRefundAllowed(db: Db, tenantId: string, paymentData: unknown) {
  const discount=savedDepositDiscount(paymentData);
  if(!discount) return;
  const withdrawal=await db.financeOperation.findFirst({where:{tenantId,kind:'deposit-withdrawal',sourceType:'deposit',
    sourceId:discount.depositId,status:'completed'},select:{data:true}});
  if(withdrawal&&depositMoney(objectValue(withdrawal.data).conditionalBenefitWrittenOff)>0)
    throw new BadRequestException('Депозит расторгнут с аннулированием выгоды. Для возврата услуги требуется сверка документа расторжения.');
}

export async function closeDepositForRefund(db: Db, tenantId: string, depositId: string, amount: number, at: Date) {
  await expireDepositInstances(db, tenantId, depositId);
  const row = await db.loyaltyDepositInstance.findUnique({
    where: { tenantId_depositId: { tenantId, depositId } },
  });
  if (!row) throw new BadRequestException('Депозит не найден');
  const operations = depositBenefitMode(row.terms) === 'discount'
    ? await db.financeOperation.findMany({ where: { tenantId, status: 'completed', kind: { in: ['deposit-funding','deposit-withdrawal','deposit-import-spend','payment','refund'] } } }) : [];
  const { quote } = await planProfessionalDepositHistory(row, operations, { amount, at });
  await db.loyaltyDepositInstance.update({
    where: { id: row.id },
    data: {
      principalBalance: 0,
      benefitBalance: 0,
      balance: 0,
      status: 'closed',
    },
  });
  return { ...row, ...quote };
}
