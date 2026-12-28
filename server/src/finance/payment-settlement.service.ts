import { assertCorrectedRecordSettlement } from '../record/record-procedure-correction';
import { serializableTransaction } from './serializable-transaction';
import { InventoryService } from '../inventory/inventory.service';
import { planProfessionalStock } from '../inventory/professional-record-stock-plan';
import { readProfessionalRecordStockFacts } from '../inventory/professional-record-stock-facts';
import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { createHash, randomUUID } from 'node:crypto';
import { PrismaService } from '../prisma.service';
import {
  consumeDepositAllocations,
  restoreDepositAllocations,
  assertDepositDiscountRefundAllowed,
} from '../loyalty/deposit-state';
import { resolvePersonPricePercent, resolveSelectedRecordProgramPricePercent, visitDatePriceMoment } from '../loyalty/price-condition';
import {
  applyPersonalAccountMovement,
  personalAccountMoney,
  personalAccountPaymentFacts,
  syncPersonalAccountDebt,
} from '../loyalty/personal-account-state';
import { FinanceService } from './finance.service';
import { planProfessionalCashComponents,
  planProfessionalDepositDiscountPayment,
  planProfessionalDepositDiscountRefund,
  planProfessionalPaymentFunding,
  planProfessionalPaymentRefund,
  planProfessionalSettlementExecution,
  planProfessionalCanonicalSettlement,
} from './professional-payment-plan';
import { zonedDateTimeToDate } from '../../../core/time/zone.js';

type JsonObject = Record<string, any>;
type Source = { type: string; id: string };

function objectValue(value: unknown): JsonObject {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as JsonObject : {};
}


function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value));
}

function json(value: unknown): Prisma.InputJsonValue {
  return clone(value) as Prisma.InputJsonValue;
}

function text(value: unknown) {
  return String(value ?? '').trim();
}

function numberValue(value: unknown) {
  const number = Number(String(value ?? '').replace(',', '.'));
  return Number.isFinite(number) ? number : 0;
}

function money(value: unknown) {
  return Math.round(Math.max(0, numberValue(value)) * 100) / 100;
}


function requiredOccurredAt(value: unknown) {
  const raw = text(value);
  if (!raw) throw new BadRequestException('Укажите фактическую дату и время операции');
  const date = value instanceof Date ? value : new Date(raw);
  if (!Number.isFinite(date.getTime())) throw new BadRequestException('Некорректная фактическая дата операции');
  return date;
}


function sourceValue(value: unknown): Source {
  const source = objectValue(value);
  return { type: text(source.type), id: text(source.id) };
}

function personKey(value: unknown) {
  const person = objectValue(value);
  return text(person.key ?? person.personKey ?? person.id);
}



@Injectable()
export class PaymentSettlementService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly finance: FinanceService,
    private readonly inventory: InventoryService,
  ) {}

  private async serializable<T>(work: (tx: Prisma.TransactionClient) => Promise<T>, timeout?: number) {
    return serializableTransaction(this.prisma,work,timeout);
  }

  private async serviceNet(tx: Prisma.TransactionClient, tenantId: string, source: Source) {
    const rows = await tx.financeOperation.findMany({
      where: {
        tenantId,
        sourceType: source.type,
        sourceId: source.id,
        status: 'completed',
        kind: { in: ['payment', 'refund'] },
      },
      select: { kind: true, data: true },
    });
    return money(rows.reduce((sum, row) => {
      const amount = money(objectValue(row.data).serviceAmount);
      return sum + (row.kind === 'refund' ? -amount : amount);
    }, 0));
  }

  private async personalAccountUsed(tx: Prisma.TransactionClient, tenantId: string, source: Source) {
    const rows = await tx.financeOperation.findMany({
      where: {
        tenantId,
        sourceType: source.type,
        sourceId: source.id,
        status: 'completed',
        kind: { in: ['payment', 'refund'] },
      },
      select: { kind: true, data: true },
    });
    return money(rows.reduce((sum, row) => {
      const data = objectValue(row.data);
      return sum + (row.kind === 'payment'
        ? money(data.personalAccountAmount)
        : -money(data.personalAccountRestored));
    }, 0));
  }

  private async saveSettlement(tx: Prisma.TransactionClient, tenantId: string, source: Source, settlement: JsonObject) {
    await tx.financeSettlement.upsert({
      where: { tenantId_sourceType_sourceId: { tenantId, sourceType: source.type, sourceId: source.id } },
      create: { tenantId, sourceType: source.type, sourceId: source.id, data: json(settlement) },
      update: { data: json(settlement) },
    });
  }

  private async createOperation(tx: Prisma.TransactionClient, tenantId: string, input: {
    operationId: string;
    kind: 'payment' | 'refund';
    source: Source;
    originalOperationId?: string;
    occurredAt: Date;
    data: JsonObject;
    entries: JsonObject[];
  }) {
    const operation = await tx.financeOperation.create({
      data: {
        tenantId,
        operationId: input.operationId,
        kind: input.kind,
        status: 'completed',
        sourceType: input.source.type,
        sourceId: input.source.id,
        originalOperationId: text(input.originalOperationId),
        occurredAt: input.occurredAt,
        data: json(input.data),
      },
    });
    for (const entry of input.entries) {
      await tx.financeLedgerEntry.create({
        data: {
          tenantId,
          financeOperationId: operation.id,
          entryId: randomUUID(),
          walletId: text(entry.walletId),
          direction: text(entry.direction),
          economicType: text(entry.economicType),
          amount: money(entry.amount),
          occurredAt: input.occurredAt,
          sourceType: input.source.type,
          sourceId: input.source.id,
          data: json({
            walletName: text(entry.walletName),
            component: text(entry.component),
          }),
        },
      });
    }
    await this.finance.savePositionMovementsInTx(tx,tenantId,operation);
    return operation;
  }

  async recordPayment(tenantId: string, body: unknown) {
    const input = objectValue(body);
    const source = sourceValue(input.source);
    if (!source.type || !source.id) throw new BadRequestException('У оплаты отсутствует источник');
    let person = clone(objectValue(input.person));
    const ownerKey = personKey(person);
    const { allocations, requestedDepositAllocations, personalAccountAmount, cashAllocated,
      depositAllocated, tips, cashServiceAmount, serviceAmount } = await planProfessionalPaymentFunding(input, Boolean(ownerKey));

    const occurredAt = requiredOccurredAt(input.occurredAt);
    const paymentTiming=text(input.paymentTiming);
    const standalone=source.type==='standalone-sale';
    const saleItems: JsonObject[]=standalone && Array.isArray(input.saleItems)?input.saleItems.map(objectValue):[];
    if (standalone && (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(source.id)
        || paymentTiming || tips || personalAccountAmount || depositAllocated || input.finalizeDebt
        || !saleItems.length || saleItems.length>100 ||
        new Set(saleItems.map(item=>text(item.inventoryItemId))).size!==saleItems.length ||
        saleItems.some(item=>!text(item.inventoryItemId)||!text(item.unit)||typeof item.quantity!=='number'||
          !Number.isFinite(item.quantity)||item.quantity<=0||typeof item.unitPrice!=='number'||
          !Number.isFinite(item.unitPrice)||item.unitPrice<0)))
      throw new BadRequestException('Некорректный состав продажи.');
    const operationId = standalone ? 'sale-'+source.id : randomUUID();
    const saleFingerprint=standalone ? createHash('sha256').update(JSON.stringify([
      saleItems.map(item=>[item.inventoryItemId,item.quantity,item.unit,item.unitPrice]),
      allocations.map(item=>[item.walletId,item.amount]),text(input.workplace),ownerKey,
    ])).digest('hex') : '';
    let remainingDue = 0;
    let fullyPaid = false;
    await this.serializable(async (tx) => {
      if (standalone) {
        await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtext(${tenantId+':sale:'+source.id}))::text`;
        const previous=await tx.financeOperation.findUnique({where:{tenantId_operationId:{tenantId,operationId}}});
        if(previous){
          if(previous.sourceType!==source.type||previous.sourceId!==source.id||previous.status!=='completed'||
              objectValue(previous.data).saleFingerprint!==saleFingerprint)
            throw new ConflictException('Продажа уже сохранена с другими данными. Не принимайте оплату повторно.');
          fullyPaid=true;
          return;
        }
        const workplace=await tx.workplace.findUnique({where:{tenantId_key:{tenantId,key:text(input.workplace)}}});
        if(!workplace||workplace.deletedAt)throw new BadRequestException('Выберите рабочее пространство.');
        if(ownerKey){
          const customer=await tx.person.findUnique({where:{tenantId_key:{tenantId,key:ownerKey}}});
          if(!customer)throw new BadRequestException('Клиент не найден.');
          person={...clone(objectValue(customer.data)),key:ownerKey};
        }else person={};
      }
      let condition;
      let visitStart: Date | null = null;
      let recordUnavailable = false;
      let recordFact: JsonObject | null = null;
      let recordVisitAt: Date | null = null;
      let visitDate='';
      if (source.type === 'record') {
        await tx.$queryRaw`SELECT id FROM "BusinessRecord" WHERE "tenantId" = ${tenantId} AND "recordId" = ${source.id} FOR UPDATE`;
        const recordRow = await tx.record.findUnique({
          where: { tenantId_recordId: { tenantId, recordId: source.id } },
        });
        if (!recordRow) throw new BadRequestException('Запись для оплаты не найдена');
        const record = objectValue(recordRow.data);
        recordFact = record;
        recordVisitAt = visitDatePriceMoment(record.date);
        const visitDay = text(record.date).slice(0, 10);
        visitDate=visitDay;
        if(paymentTiming){
          const workplace=await tx.workplace.findUnique({where:{tenantId_key:{tenantId,key:text(record.workplaceId)}}});
          visitStart=zonedDateTimeToDate(visitDay+'T'+text(record.from),workplace?.timeZone);
          if(paymentTiming==='prepayment'){
            const events=await tx.recordEvent.findMany({where:{tenantId,recordId:source.id},select:{data:true}});
            recordUnavailable=['Отменил','Удалена'].includes(text(record.historicalAction))||events.some(e=>['cancelled','completed'].includes(text(objectValue(e.data).type)));
          }
        }
        // The visit, not the money transfer, determines the deposit percent.
        condition = await resolveSelectedRecordProgramPricePercent(
          tx, tenantId, objectValue(record.person), record.loyaltyProgram,
          visitDatePriceMoment(record.date),
        );
      } else if (standalone) {
        condition = await resolvePersonPricePercent(tx, tenantId, {}, occurredAt);
      } else {
        condition = await resolvePersonPricePercent(tx, tenantId, person, occurredAt);
      }
      const settlement = await planProfessionalCanonicalSettlement(input.settlement, condition.percent);
      if (recordFact) assertCorrectedRecordSettlement(recordFact, settlement);
      if (standalone && (!Array.isArray(settlement.items) || settlement.items.length!==saleItems.length ||
        saleItems.some(sale=>!settlement.items.some((row:JsonObject)=>row.sourceType==='product'&&
          row.sourceId===sale.inventoryItemId&&money(row.planAmount)===money(sale.unitPrice*sale.quantity)))))
        throw new BadRequestException('Позиции продажи не совпадают с расчётом.');
      const paid = await this.serviceNet(tx, tenantId, source);
      const account = personalAccountAmount > 0 ? await personalAccountPaymentFacts(tx, tenantId, ownerKey) : null;
      const plan = await planProfessionalSettlementExecution({
        timing:paymentTiming, occurredAt, record:source.type==='record', visitDay:visitDate, visitStart, recordUnavailable,
        tips, depositAllocated, personalAccountAmount, finalizeDebt:input.finalizeDebt,
        containsProducts:settlement.items.some((i:any)=>i.sourceType==='product'),
        conditionalDepositBenefit:condition.source?.programType==='deposit'&&condition.percent>0,
        planTotal:settlement.planTotal, paid, serviceAmount, balance:account?.balance, spendLimitPercent:account?.spendLimitPercent,
        alreadyUsed:account ? await this.personalAccountUsed(tx, tenantId, source) : 0,
      });
      const { prepayment, historicalRecordPayment } = plan;
      const canonicalPersonKey = account?.personKey || ownerKey;
      remainingDue = plan.remainingDue;
      fullyPaid = plan.fullyPaid;
      if (standalone && (!fullyPaid || prepayment || serviceAmount<=0 || serviceAmount!==settlement.planTotal))
        throw new BadRequestException('Распределите всю сумму продажи по кошелькам.');
      if (standalone) await this.inventory.syncRecordSalesInTx(tx,tenantId,source.id,saleItems,{
        standalone:true,workplaceKey:text(input.workplace),personKey:ownerKey,occurredAt:occurredAt.toISOString(),
      });
      const depositAllocations = await consumeDepositAllocations(
        tx, tenantId, requestedDepositAllocations, ownerKey,
        // Keep the actual money-operation date separate from the visit date.
        // An older visit must never use funding received after that visit.
        occurredAt,
        historicalRecordPayment,
        recordVisitAt,
      );
      if (personalAccountAmount > 0) {
        await applyPersonalAccountMovement(tx, {
          eventId: `personal-account:${operationId}`,
          tenantId,
          personKey: canonicalPersonKey,
          kind: 'payment',
          direction: 'OUT',
          amount: personalAccountAmount,
          sourceType: source.type,
          sourceId: source.id,
          occurredAt,
          data: { operationId, workplace: text(input.workplace) },
        });
      }

      if (!prepayment && !historicalRecordPayment && source.type === 'record' && fullyPaid) {
        const row = await tx.record.findUnique({ where: { tenantId_recordId: { tenantId, recordId: source.id } } });
        const record = objectValue(row?.data);
        if (row && Array.isArray(record.consumableTemplates) && record.consumableTemplates.length) {
          const facts=await readProfessionalRecordStockFacts(tx,tenantId,source.id,[]);
          if(!facts)throw new ConflictException('Запись расхода изменилась.');
          const plan=await planProfessionalStock('post',facts);
          if(plan.recipe?.posted!==true)throw new ConflictException('Professional не подтвердил проведение расхода.');
          await this.inventory.persistProfessionalRecordStockPlanInTx(tx,tenantId,source.id,[],plan);
        }
      }
      await this.saveSettlement(tx, tenantId, source, settlement);
      const components = await planProfessionalCashComponents(allocations, cashServiceAmount, tips);
      await this.createOperation(tx, tenantId, {
        operationId,
        kind: 'payment',
        source,
        occurredAt,
        data: {
          workplace: text(input.workplace),
          person: { ...person, ...(canonicalPersonKey ? { key: canonicalPersonKey } : {}) },
          allocations,
          ...(standalone?{saleFingerprint,saleItems}:{}),
          depositAllocations,
          personalAccountAmount,
          priceCondition: condition.source ? clone(condition.source) : null,
          depositDiscount: prepayment ? null : await planProfessionalDepositDiscountPayment(condition.source, settlement, serviceAmount, paid),
          ...(paymentTiming?{paymentTiming,visitDate}:{}),
          ...(historicalRecordPayment ? { historicalBackfill: true } : {}),
          ...(text(recordFact?.procedureSetCorrectionRevision) ? { recordProcedureCorrection: true } : {}),
          cashTotal: cashAllocated,
          cashServiceAmount,
          total: money(serviceAmount + tips),
          serviceAmount,
          tips,
          settlement,
        },
        entries: components.map((entry) => ({
          ...entry,
          direction: 'IN',
          economicType: entry.component === 'tips' ? 'TIPS' : prepayment?'SERVICE_PREPAYMENT':'SERVICE_REVENUE',
        })),
      });

      const existingDebt=await tx.$queryRaw<Array<{personKey:string}>>`SELECT "personKey" FROM "LoyaltyPersonalAccountDebt"
        WHERE "tenantId"=${tenantId} AND "sourceType"=${source.type} AND "sourceId"=${source.id} FOR UPDATE`;
      const debtOwner=text(existingDebt[0]?.personKey)||canonicalPersonKey||ownerKey;
      if ((!prepayment&&input.finalizeDebt===true||existingDebt.length>0)&&debtOwner) {
        await syncPersonalAccountDebt(tx, {
          tenantId,personKey:debtOwner,sourceType:source.type,sourceId:source.id,
          outstandingAmount:remainingDue,occurredAt,
          data:{settlement,workplace:text(input.workplace),paymentOperationId:operationId},
        });
      }
    },(source.type==='record'||standalone)?12000:undefined);

    const [operation, settlementRow] = await Promise.all([
      this.prisma.financeOperation.findUnique({ where: { tenantId_operationId: { tenantId, operationId } } }),
      this.prisma.financeSettlement.findUnique({
        where: { tenantId_sourceType_sourceId: { tenantId, sourceType: source.type, sourceId: source.id } },
      }),
    ]);
    if (!operation || !settlementRow) throw new NotFoundException('Оплата сохранена, но результат операции не найден');

    return {
      financePatch: {
        settlement: {
          source: { type: settlementRow.sourceType, id: settlementRow.sourceId },
          settlement: clone(settlementRow.data),
          recordedAt: settlementRow.createdAt.toISOString(),
          updatedAt: settlementRow.updatedAt.toISOString(),
        },
        operation: {
          operationId: operation.operationId,
          kind: operation.kind,
          status: operation.status,
          source: { type: operation.sourceType, id: operation.sourceId },
          originalOperationId: text(operation.originalOperationId),
          occurredAt: operation.occurredAt.toISOString(),
          recordedAt: operation.createdAt.toISOString(),
          data: clone(operation.data),
        },
      },
      payment: { due: remainingDue, state: fullyPaid ? 'paid' : 'partial' },
    };
  }

  async recordRefund(tenantId: string, operationIdValue: string, body: unknown) {
    const operationId = text(operationIdValue);
    const refundFact = await this.serializable(async (tx) => {
    await tx.$queryRaw`SELECT id FROM "FinanceOperation" WHERE "tenantId"=${tenantId} AND "operationId"=${operationId} FOR UPDATE`;
    const payment = await tx.financeOperation.findUnique({
      where: { tenantId_operationId: { tenantId, operationId } },
    });
    if (!payment || payment.kind !== 'payment') throw new NotFoundException('Оплата не найдена');
    if (payment.status === 'cancelled') throw new BadRequestException('Отменённую оплату вернуть нельзя');

    const paymentData = objectValue(payment.data);
    await assertDepositDiscountRefundAllowed(tx,tenantId,paymentData);
    const refunds = await tx.financeOperation.findMany({
      where: { tenantId, kind: 'refund', originalOperationId: operationId, status: 'completed' },
    });
    // Read the amount already refunded; Professional applies the discount rule.
    const refundedService = money(refunds.reduce((sum, row) => sum + money(objectValue(row.data).serviceAmount), 0));
    const input = objectValue(body);
    const { serviceAmount, tips, restoredDeposits, personalAccountRestored,
      cashServiceAmount, cashRefund } = await planProfessionalPaymentRefund(input, paymentData, refunds.map(row => objectValue(row.data)));
    const walletId = text(input.walletId);
    const walletName = text(input.walletName);
    const occurredAt = requiredOccurredAt(input.occurredAt);
    const person = clone(objectValue(paymentData.person));
    const ownerKey = personKey(person);
    if(payment.sourceType==='standalone-sale'){
      if(refunds.length||serviceAmount!==money(paymentData.serviceAmount)||tips)
        throw new BadRequestException('Для продажи без записи доступен полный возврат с возвратом товаров.');
      await this.inventory.syncRecordSalesInTx(tx,tenantId,payment.sourceId,[],{
        standalone:true,workplaceKey:text(paymentData.workplace),personKey:ownerKey,occurredAt:occurredAt.toISOString(),
      });
    }
    const refundId = randomUUID();

      await restoreDepositAllocations(tx, tenantId, restoredDeposits, occurredAt);
      if (personalAccountRestored > 0) {
        if (!ownerKey) throw new BadRequestException('У оплаты отсутствует человек Личного счёта');
        await applyPersonalAccountMovement(tx, {
          eventId: `personal-account:${refundId}`,
          tenantId,
          personKey: ownerKey,
          kind: 'payment-refund',
          direction: 'IN',
          amount: personalAccountRestored,
          sourceType: payment.sourceType,
          sourceId: payment.sourceId,
          occurredAt,
          data: { operationId: refundId, originalOperationId: payment.operationId },
        });
      }

      await this.createOperation(tx, tenantId, {
        operationId: refundId,
        kind: 'refund',
        source: { type: payment.sourceType, id: payment.sourceId },
        originalOperationId: payment.operationId,
        occurredAt,
        data: {
          workplace: text(paymentData.workplace),
          person,
          walletId,
          walletName,
          total: money(serviceAmount + tips),
          cashTotal: cashRefund,
          cashServiceAmount,
          serviceAmount,
          tips,
          depositAllocations: restoredDeposits,
          personalAccountRestored,
          reason: text(input.reason),
          settlement: clone(objectValue(paymentData.settlement)),
          depositDiscount: await planProfessionalDepositDiscountRefund(paymentData, serviceAmount, refundedService),
          ...(paymentData.paymentTiming==='prepayment'?{refundOfPrepayment:true}:{}),
        },
        entries: [
          ...(cashServiceAmount > 0 ? [{ walletId, walletName, amount: cashServiceAmount, component: 'service', direction: 'OUT', economicType: 'SERVICE_REFUND' }] : []),
          ...(tips > 0 ? [{ walletId, walletName, amount: tips, component: 'tips', direction: 'OUT', economicType: 'TIPS_REFUND' }] : []),
        ],
      });

      const existingDebt=await tx.$queryRaw<Array<{personKey:string;data:unknown}>>`SELECT "personKey","data" FROM "LoyaltyPersonalAccountDebt"
        WHERE "tenantId"=${tenantId} AND "sourceType"=${payment.sourceType} AND "sourceId"=${payment.sourceId} FOR UPDATE`;
      const debtOwner=text(existingDebt[0]?.personKey)||ownerKey;
      if((input.finalizeDebt===true||existingDebt.length>0)&&debtOwner){
        const stored=await tx.financeSettlement.findUnique({where:{tenantId_sourceType_sourceId:{tenantId,sourceType:payment.sourceType,sourceId:payment.sourceId}}});
        const settlement=objectValue(stored?.data||paymentData.settlement||objectValue(existingDebt[0]?.data).settlement);
        if(settlement.planTotal==null)throw new ConflictException('Не удалось сверить сумму задолженности. Возврат не выполнен.');
        const net=await this.serviceNet(tx,tenantId,{type:payment.sourceType,id:payment.sourceId});
        const {remainingDue:due}=await planProfessionalSettlementExecution({planTotal:settlement.planTotal,paid:net,occurredAt});
        await syncPersonalAccountDebt(tx,{tenantId,personKey:debtOwner,sourceType:payment.sourceType,sourceId:payment.sourceId,
          outstandingAmount:due,occurredAt,data:{settlement,workplace:text(paymentData.workplace),refundOperationId:refundId}});
      }
      return { operationId: refundId, occurredAt: occurredAt.toISOString(), total: money(serviceAmount + tips), personalAccountRestored };
    });

    return { ...await this.finance.snapshot(tenantId), refundFact };
  }
}
