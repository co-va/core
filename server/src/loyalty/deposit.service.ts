import { mapProfessionalDepositPlans, planProfessionalDepositFunding, planProfessionalDepositHistory, planProfessionalDepositNet, planProfessionalDepositDisplay } from '../finance/professional-payment-plan';
import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import { PrismaService } from '../prisma.service';
import { FinanceService } from '../finance/finance.service';
import {
  depositBenefitMode,
  depositBenefitRate,
  expireDepositInstances,
} from './deposit-state';
import { resolvePersonPricePercent } from './price-condition';

type JsonObject = Record<string, any>;
type DepositRow = {
  id: string;
  depositId: string;
  programId: string;
  programName: string;
  personKey: string;
  person: unknown;
  terms: unknown;
  initialAmount: Prisma.Decimal;
  principalBalance: Prisma.Decimal;
  benefitBalance: Prisma.Decimal;
  balance: Prisma.Decimal;
  status: string;
  fundedAt: Date;
  fundingOperationId: string;
  createdAt: Date;
  updatedAt: Date;
};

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

@Injectable()
export class DepositService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly finance: FinanceService,
  ) {}

  private async rows(tenantId: string, personKeyValue = '') {
    await expireDepositInstances(this.prisma, tenantId);
    await this.ensureCardSequences(tenantId);
    return this.prisma.loyaltyDepositInstance.findMany({
      where: { tenantId, ...(personKeyValue ? { personKey: personKeyValue } : {}) },
      orderBy: [{ fundedAt: 'desc' }, { createdAt: 'desc' }],
    });
  }

  private async ensureCardSequences(tenantId: string) {
    const rows = await this.prisma.loyaltyDepositInstance.findMany({
      where: { tenantId },
      orderBy: [{ createdAt: 'asc' }, { depositId: 'asc' }],
    });
    const counters = new Map<string, number>();
    for (const row of rows) {
      const terms = objectValue(row.terms);
      const existing = Math.max(0, Math.trunc(numberValue(terms.cardSequence)));
      if (existing > 0) counters.set(row.programId, Math.max(counters.get(row.programId) || 0, existing));
    }
    for (const row of rows) {
      const terms = objectValue(row.terms);
      if (Math.max(0, Math.trunc(numberValue(terms.cardSequence))) > 0) continue;
      const next = (counters.get(row.programId) || 0) + 1;
      counters.set(row.programId, next);
      await this.prisma.loyaltyDepositInstance.update({
        where: { id: row.id },
        data: { terms: { ...clone(terms), cardSequence: next } as Prisma.InputJsonValue },
      });
    }
  }

  private async operations(tenantId: string) {
    return this.prisma.financeOperation.findMany({
      where: { tenantId, kind: { in: ['deposit-funding', 'deposit-withdrawal', 'payment', 'refund', 'deposit-import-spend'] } },
      orderBy: [{ occurredAt: 'asc' }, { createdAt: 'asc' }],
    });
  }

  private history(
    operations: any[],
    calculated: Awaited<ReturnType<typeof planProfessionalDepositDisplay>>['history'],
    discountAccounting: Awaited<ReturnType<typeof planProfessionalDepositHistory>>['projection'],
  ): JsonObject[] {
    const byOperation=new Map(operations.map(op=>[text(op.operationId),op]));
    const complete=discountAccounting?.complete===true;
    return calculated.map(line=>{
      const op=byOperation.get(line.operationId);
      if(!op)throw new NotFoundException('Операция депозита не найдена');
      const data=objectValue(op.data);
      const occurredAt=op.occurredAt instanceof Date?op.occurredAt:new Date(op.occurredAt);
      const isBonus=line.kind==='deposit-benefit';
      const hasWallet=['deposit-funding','deposit-withdrawal'].includes(line.kind);
      const accounting=complete?discountAccounting.entries.get(line.operationId):null;
      const split=complete?discountAccounting.balances.get(line.operationId):null;
      return {...line,
        operationId:isBonus?line.operationId+':benefit':line.operationId,
        occurredAt:occurredAt.toISOString(),
        recordedAt:op.createdAt instanceof Date?op.createdAt.toISOString():'',
        status:op.status,origin:text(op.origin)||'application',
        importBatchId:text(op.importBatchId),externalOperationId:text(op.externalOperationId),
        sourceRow:Number(op.sourceRow||0),walletResolution:text(op.walletResolution)||'resolved',
        reconciliationStatus:text(op.reconciliationStatus)||'not_applicable',
        recordId:text(op.linkedRecordId)||(op.sourceType==='record'?text(op.sourceId):''),
        description:text(data.description||data.note),source:{type:op.sourceType,id:op.sourceId},
        ...(hasWallet?{walletId:text(data.walletId),walletName:text(data.walletName)}:{}),
        ...(accounting?{grossAmount:accounting.grossAmount,benefitGranted:accounting.benefitGranted,benefitReversed:accounting.benefitReversed}:{}),
        principalAfter:split?split.realBalance:line.principalAfter,benefitAfter:split?split.benefitBalance:line.benefitAfter,
      };
    });
  }

  private async dto(row: DepositRow, operations: any[], asOf: Date | null = null) {
    if (row.status === 'pending') return this.pendingAssignmentDto(row, asOf);
    // Older Core versions irreversibly wrote zero balances at expiry.
    // Rebuild their displayed remainder from the canonical operation journal;
    // new expirations leave stored balances untouched.
    const history = row.status === 'expired'
      ? await planProfessionalDepositNet(row, operations, new Date())
      : null;
    const principalBalance = history ? history.remainingPrincipal : money(row.principalBalance);
    const benefitBalance = history ? history.remainingBenefit : money(row.benefitBalance);
    const balance = history ? history.remaining : money(row.balance);
    const terms = objectValue(row.terms);
    const mode = depositBenefitMode(terms);
    const presentation = objectValue(terms.presentation);
    const { quote, projection } = await planProfessionalDepositHistory({ ...row, principalBalance, benefitBalance, balance }, operations);
    const display = await planProfessionalDepositDisplay(row,operations,quote,asOf);
    return {
      depositId: row.depositId,
      programId: row.programId,
      programName: row.programName,
      person: objectValue(row.person),
      cardSequence: Math.max(0, Math.trunc(numberValue(terms.cardSequence))),
      visibleToPersonOverride: typeof presentation.visibleToPerson === 'boolean' ? presentation.visibleToPerson : null,
      fundedAmount: money(row.initialAmount),
      principalBalance,
      benefitBalance,
      refundableAmount: display.refundableAmount,
      conditionalBenefit: quote.conditionalBenefit,
      realBalance: quote.realBalance,
      conditionalBenefitBalance: quote.conditionalBenefitBalance,
      accountingComplete: quote.accountingComplete,
      conditionalWrittenOff: quote.conditionalWrittenOff,
      balance,
      // Expired funds are visible but can only be spent by a historic visit
      // that was inside the original term and has a sufficient as-of balance.
      expiredUnusedAmount: row.status === 'expired' ? balance : 0,
      ...(asOf ? { availableAt: display.availableAt } : {}),
      terms,
      benefitMode: mode,
      discountPercent: display.discountPercent,
      status: row.status,
      canRefund: display.canRefund,
      fundedAt: row.fundedAt.toISOString(),
      fundingOperationId: row.fundingOperationId,
      history: this.history(operations,display.history,projection),
    };
  }

  async list(tenantId: string, personKeyValue = '', asOfDateValue = '') {
    const day = text(asOfDateValue);
    if (day && !/^\d{4}-\d{2}-\d{2}$/.test(day)) throw new BadRequestException('Некорректная дата визита');
    const asOf = day ? new Date(day + 'T23:59:59.999Z') : null;
    if (asOf && (!Number.isFinite(asOf.getTime()) || asOf.toISOString().slice(0, 10) !== day)) {
      throw new BadRequestException('Некорректная дата визита');
    }
    const [rows, operations] = await Promise.all([
      this.rows(tenantId, text(personKeyValue)),
      this.operations(tenantId),
    ]);
    return mapProfessionalDepositPlans(rows, (row) => this.dto(row as DepositRow, operations, asOf));
  }

  async get(tenantId: string, depositId: string) {
    const id = text(depositId);
    await expireDepositInstances(this.prisma, tenantId, id);
    await this.ensureCardSequences(tenantId);
    const row = await this.prisma.loyaltyDepositInstance.findUnique({
      where: { tenantId_depositId: { tenantId, depositId: id } },
    });
    if (!row) throw new NotFoundException('Депозит не найден');
    return this.dto(row as DepositRow, await this.operations(tenantId));
  }

  private async selectableProgram(tx: Prisma.TransactionClient, tenantId: string, programId: string) {
    const row = await tx.loyaltyDepositProgram.findUnique({
      where: { tenantId_programId: { tenantId, programId } },
      select: { data: true },
    });
    const program = objectValue(row?.data);
    if (!row || text(program.archivedAt) || !['active', ''].includes(text(program.status))) {
      throw new BadRequestException('Депозитная программа сейчас недоступна для оформления');
    }
    return program;
  }

  private pendingAssignmentDto(row: DepositRow, asOf: Date | null = null) {
    const terms = objectValue(row.terms);
    const presentation = objectValue(terms.presentation);
    return {
      depositId: row.depositId,
      programId: row.programId,
      programName: row.programName,
      person: objectValue(row.person),
      terms,
      cardSequence: Math.max(0, Math.trunc(numberValue(terms.cardSequence))),
      visibleToPersonOverride: typeof presentation.visibleToPerson === 'boolean' ? presentation.visibleToPerson : null,
      fundedAmount: 0,
      principalBalance: 0,
      benefitBalance: 0,
      balance: 0,
      refundableAmount: 0,
      conditionalBenefit: false,
      realBalance: 0,
      conditionalBenefitBalance: 0,
      accountingComplete: true,
      conditionalWrittenOff: 0,
      expiredUnusedAmount: 0,
      ...(asOf ? { availableAt: 0 } : {}),
      benefitMode: depositBenefitMode(terms),
      discountPercent: 0,
      status: 'pending',
      assignedAt: row.createdAt.toISOString(),
      canRefund: false,
      fundedAt: '',
      fundingOperationId: '',
      history: [],
    };
  }

  async assign(tenantId: string, body: unknown) {
    const input = objectValue(body);
    const personKey = text(input.personKey);
    const programId = text(input.programId);
    if (!personKey || !programId) throw new BadRequestException('Выберите клиента и депозитную программу');
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        const assignment = await this.prisma.$transaction(async tx => {
          const [program, person, assignments] = await Promise.all([
            this.selectableProgram(tx, tenantId, programId),
            tx.person.findUnique({ where: { tenantId_key: { tenantId, key: personKey } }, select: { data: true } }),
            tx.loyaltyDepositInstance.findMany({ where: { tenantId, personKey, status: { in: ['active', 'pending'] } } }),
          ]);
          if (!person) throw new NotFoundException('Клиент не найден');
          const now = new Date();
          const today = now.toISOString().slice(0, 10);
          const validExisting = assignments.filter(row => {
            const terms = objectValue(row.terms);
            return !['dated', 'fixed'].includes(text(terms.termMode))
              || !text(terms.termEndDate) || text(terms.termEndDate).slice(0, 10) >= today;
          });
          const same = validExisting.find(row => row.programId === programId);
          if (same) return same;
          const client = objectValue(person.data);
          const incomingPercent = depositBenefitMode(program) === 'discount' ? depositBenefitRate(program) : 0;
          if (incomingPercent > 0) {
            // Reserve at most one overlapping percentage program, whether it
            // has been funded or only assigned. Neither personal pricing nor
            // the active Deposit planner treats a pending row as a benefit.
            const bounds = (terms: JsonObject): [string, string] => {
              if (!['dated','fixed'].includes(text(terms.termMode))) return [today, '9999-12-31'];
              const start = text(terms.termStartDate).slice(0, 10);
              return [start > today ? start : today, text(terms.termEndDate).slice(0, 10) || '9999-12-31'];
            };
            const [from, to] = bounds(program);
            if (validExisting.some(row => {
              const terms = objectValue(row.terms);
              const [oldFrom, oldTo] = bounds(terms);
              return depositBenefitMode(terms) === 'discount' && depositBenefitRate(terms) > 0
                && from <= oldTo && oldFrom <= to;
            })) throw new BadRequestException('На этот срок клиенту уже присвоена программа с процентной скидкой');
          }
          const existingCards = await tx.loyaltyDepositInstance.findMany({
            where: { tenantId, programId }, select: { terms: true },
          });
          const cardSequence = existingCards.reduce((max, row) =>
            Math.max(max, Math.trunc(numberValue(objectValue(row.terms).cardSequence))), 0) + 1;
          const id = randomUUID();
          return tx.loyaltyDepositInstance.create({ data: {
            id, tenantId, depositId: id, programId, programName: text(program.name) || 'Депозит',
            personKey,
            person: { key: personKey, name: text(client.name), surname: text(client.surname), uei: text(client.uei) },
            terms: { ...clone(program), cardSequence } as Prisma.InputJsonValue,
            initialAmount: 0, principalBalance: 0, benefitBalance: 0, balance: 0,
            status: 'pending',
            // This required physical timestamp is not presented as funding
            // while status is pending. The first receipt replaces it.
            fundedAt: now, fundingOperationId: '',
          } });
        }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
        return assignment.status === 'pending'
          ? this.pendingAssignmentDto(assignment)
          : { depositId: assignment.depositId, programId: assignment.programId, status: 'active' };
      } catch (error) {
        if ((error as { code?: string })?.code !== 'P2034' || attempt === 2) throw error;
      }
    }
    throw new BadRequestException('Не удалось присвоить программу');
  }

  async fund(tenantId: string, body: unknown) {
    const input = objectValue(body);
    const person = objectValue(input.person);
    const personKey = text(person.key ?? person.personKey ?? person.id);
    const programId = text(input.programId);
    if (personKey && programId) {
      const assignment = await this.prisma.loyaltyDepositInstance.findFirst({
        where: { tenantId, personKey, programId, status: 'pending' },
        orderBy: { createdAt: 'desc' },
        select: { depositId: true },
      });
      if (assignment) return this.fundExisting(tenantId, assignment.depositId, body);
    }
    const result = await this.finance.recordDepositFunding(tenantId, body);
    const depositId = text(objectValue(result).depositId);
    if (!depositId) throw new NotFoundException('Созданный депозит не найден');
    await this.ensureCardSequences(tenantId);
    return this.get(tenantId, depositId);
  }

  private async createFundingOperation(
    tx: Prisma.TransactionClient,
    tenantId: string,
    row: DepositRow,
    operationId: string,
    amount: number,
    walletId: string,
    walletName: string,
    occurredAt: Date,
  ) {
    const data = {
      depositId: row.depositId,
      programId: row.programId,
      programName: row.programName || 'Депозит',
      person: clone(objectValue(row.person)),
      amount,
      total: amount,
      walletId,
      walletName,
      terms: clone(objectValue(row.terms)),
    };
    const operation = await tx.financeOperation.create({
      data: {
        tenantId,
        operationId,
        kind: 'deposit-funding',
        status: 'completed',
        sourceType: 'deposit',
        sourceId: row.depositId,
        originalOperationId: '',
        occurredAt,
        data: data as Prisma.InputJsonValue,
      },
    });
    await tx.financeLedgerEntry.create({
      data: {
        tenantId,
        financeOperationId: operation.id,
        entryId: randomUUID(),
        walletId,
        direction: 'IN',
        economicType: 'DEPOSIT_RECEIVED',
        amount,
        occurredAt,
        sourceType: 'deposit',
        sourceId: row.depositId,
        data: {
          walletName,
          component: 'deposit-funding',
          relatedOperationId: '',
          articleId: 'system-deposit-received',
          articleName: 'Пополнение депозита',
          lineName: row.programName || 'Депозит',
          quantity: null,
          unitPrice: null,
          note: '',
        } as Prisma.InputJsonValue,
      },
    });
  }

  async fundExisting(tenantId: string, depositId: string, body: unknown) {
    const id = text(depositId);
    const input = objectValue(body);
    const amount = money(input.amount);
    const walletId = text(input.walletId);
    const walletName = text(input.walletName);
    const occurredAt = requiredOccurredAt(input.occurredAt);
    if (!id) throw new BadRequestException('Депозит не найден');
    if (amount <= 0) throw new BadRequestException('Введите сумму пополнения');
    if (!walletId) throw new BadRequestException('Выберите кошелёк, куда приняты деньги');
    const operationId = randomUUID();

    await this.prisma.$transaction(async (tx) => {
      await expireDepositInstances(tx, tenantId, id);
      const row = await tx.loyaltyDepositInstance.findUnique({
        where: { tenantId_depositId: { tenantId, depositId: id } },
      }) as DepositRow | null;
      if (!row) throw new NotFoundException('Депозит не найден');
      const isFirstFunding = row.status === 'pending';
      if (isFirstFunding) {
        await this.selectableProgram(tx, tenantId, row.programId);
        if (occurredAt.toISOString().slice(0, 10) < row.createdAt.toISOString().slice(0, 10)) {
          throw new BadRequestException('Дата внесения не может быть раньше назначения программы');
        }
        const percent = depositBenefitMode(row.terms) === 'discount' ? depositBenefitRate(row.terms) : 0;
        await resolvePersonPricePercent(tx, tenantId, row.person, occurredAt, percent > 0 ? [{
          type: 'program', programType: 'deposit', programId: row.programId, name: row.programName, percent,
        }] : []);
      }
      const funding = await planProfessionalDepositFunding('add', isFirstFunding
        ? { ...row, status: 'active' } : row, { contribution:amount, occurredAt });
      await tx.loyaltyDepositInstance.update({
        where: { id: row.id },
        data: isFirstFunding ? { ...funding, status: 'active', fundedAt: occurredAt, fundingOperationId: operationId } : funding,
      });
      await this.createFundingOperation(tx, tenantId, row, operationId, amount, walletId, walletName, occurredAt);
    }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });

    return this.get(tenantId, id);
  }

  private async fundingOperation(tx: Prisma.TransactionClient, tenantId: string, depositId: string, operationId: string) {
    const operation = await tx.financeOperation.findUnique({
      where: { tenantId_operationId: { tenantId, operationId } },
      include: { ledgerEntries: true },
    });
    if (!operation || operation.kind !== 'deposit-funding' || operation.sourceType !== 'deposit' || operation.sourceId !== depositId) {
      throw new NotFoundException('Внесение не найдено');
    }
    if (text(objectValue(objectValue(operation.data).receiptCredit).recordId)) {
      throw new BadRequestException('Измените перенесённую предоплату через исходный платёж записи');
    }
    return operation;
  }

  private async syncFundingHead(tx: Prisma.TransactionClient, tenantId: string, depositId: string) {
    const first = await tx.financeOperation.findFirst({
      where: { tenantId, kind: 'deposit-funding', sourceType: 'deposit', sourceId: depositId, status: 'completed' },
      orderBy: [{ occurredAt: 'asc' }, { createdAt: 'asc' }],
    });
    if (!first) return;
    await tx.loyaltyDepositInstance.update({
      where: { tenantId_depositId: { tenantId, depositId } },
      data: { fundedAt: first.occurredAt, fundingOperationId: first.operationId },
    });
  }

  async correctFunding(tenantId: string, depositId: string, operationId: string, body: unknown) {
    const id = text(depositId);
    const input = objectValue(body);
    const nextAmount = money(input.amount);
    const nextWalletId = text(input.walletId);
    const nextWalletName = text(input.walletName);
    const nextOccurredAt = requiredOccurredAt(input.occurredAt);
    if (nextAmount <= 0) throw new BadRequestException('Введите сумму внесения');
    if (!nextWalletId) throw new BadRequestException('Выберите кошелёк, куда приняты деньги');

    await this.prisma.$transaction(async (tx) => {
      const row = await tx.loyaltyDepositInstance.findUnique({
        where: { tenantId_depositId: { tenantId, depositId: id } },
      }) as DepositRow | null;
      if (!row) throw new NotFoundException('Депозит не найден');
      const operation = await this.fundingOperation(tx, tenantId, id, text(operationId));
      const previous = objectValue(operation.data);
      const previousAmount = money(previous.amount ?? previous.total);
      const funding = await planProfessionalDepositFunding('correct', row, { contribution:nextAmount, previous:previousAmount });
      await tx.loyaltyDepositInstance.update({ where: { id: row.id }, data: funding });
      await tx.financeLedgerEntry.deleteMany({ where: { tenantId, financeOperationId: operation.id } });
      await tx.financeOperation.update({
        where: { id: operation.id },
        data: {
          occurredAt: nextOccurredAt,
          walletResolution: 'resolved',
          data: {
            ...clone(previous), amount: nextAmount, total: nextAmount,
            walletId: nextWalletId, walletName: nextWalletName,
          } as Prisma.InputJsonValue,
        },
      });
      await tx.financeLedgerEntry.create({
        data: {
          tenantId,
          financeOperationId: operation.id,
          entryId: randomUUID(),
          walletId: nextWalletId,
          direction: 'IN',
          economicType: 'DEPOSIT_RECEIVED',
          amount: nextAmount,
          occurredAt: nextOccurredAt,
          sourceType: 'deposit',
          sourceId: id,
          data: {
            walletName: nextWalletName, component: 'deposit-funding', relatedOperationId: '',
            articleId: 'system-deposit-received', articleName: 'Пополнение депозита', lineName: row.programName || 'Депозит', quantity: null, unitPrice: null, note: '',
          } as Prisma.InputJsonValue,
        },
      });
      await this.syncFundingHead(tx, tenantId, id);
    }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
    return this.get(tenantId, id);
  }

  async deleteFunding(tenantId: string, depositId: string, operationId: string) {
    const id = text(depositId);
    await this.prisma.$transaction(async (tx) => {
      const row = await tx.loyaltyDepositInstance.findUnique({
        where: { tenantId_depositId: { tenantId, depositId: id } },
      }) as DepositRow | null;
      if (!row) throw new NotFoundException('Депозит не найден');
      const operation = await this.fundingOperation(tx, tenantId, id, text(operationId));
      const fundingCount = await tx.financeOperation.count({
        where: { tenantId, kind: 'deposit-funding', sourceType: 'deposit', sourceId: id, status: 'completed' },
      });
      const data = objectValue(operation.data);
      const funding = await planProfessionalDepositFunding('remove', row, { previous:money(data.amount ?? data.total), count:fundingCount });
      await tx.loyaltyDepositInstance.update({ where: { id: row.id }, data: funding });
      await tx.financeLedgerEntry.deleteMany({ where: { tenantId, financeOperationId: operation.id } });
      await tx.financeOperation.delete({ where: { id: operation.id } });
      await this.syncFundingHead(tx, tenantId, id);
    }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
    return this.get(tenantId, id);
  }

  async updateSettings(tenantId: string, depositId: string, body: unknown) {
    const id = text(depositId);
    const input = objectValue(body);
    const row = await this.prisma.loyaltyDepositInstance.findUnique({
      where: { tenantId_depositId: { tenantId, depositId: id } },
    });
    if (!row) throw new NotFoundException('Депозит не найден');
    const terms = objectValue(row.terms);
    const presentation = objectValue(terms.presentation);
    const nextPresentation = { ...clone(presentation) };
    if (input.visibleToPerson === null) delete nextPresentation.visibleToPerson;
    else if (typeof input.visibleToPerson === 'boolean') nextPresentation.visibleToPerson = input.visibleToPerson;
    await this.prisma.loyaltyDepositInstance.update({
      where: { id: row.id },
      data: { terms: { ...clone(terms), presentation: nextPresentation } as Prisma.InputJsonValue },
    });
    return this.get(tenantId, id);
  }

  async withdraw(tenantId: string, depositId: string, body: unknown) {
    const id = text(depositId);
    const current = await this.get(tenantId, id);
    if (current.accountingComplete === false) throw new BadRequestException('Невозможно подтвердить денежную и бонусную части исторических операций депозита. Возврат заблокирован до сверки.');
    if (!current.canRefund || current.refundableAmount <= 0.009) {
      throw new BadRequestException(current.status === 'expired'
        ? 'Срок депозита закончился. Возврат после окончания срока недоступен.'
        : 'У депозита нет реальных денег к возврату');
    }
    const input = objectValue(body);
    await this.finance.recordDepositWithdrawal(tenantId, id, {
      ...input,
      amount: current.refundableAmount,
    });
    return this.get(tenantId, id);
  }

  private async hardDeleteWith(tx: Prisma.TransactionClient, tenantId: string, depositId: string) {
    const id = text(depositId);
    if (!id) return;

    const row = await tx.loyaltyDepositInstance.findUnique({
      where: { tenantId_depositId: { tenantId, depositId: id } },
    });
    if (!row) return;

    const funding = await tx.financeOperation.findMany({
      where: { tenantId, sourceType: 'deposit', sourceId: id, kind: 'deposit-funding' },
      select: { data: true },
    });
    if (funding.some(entry => text(objectValue(objectValue(entry.data).receiptCredit).recordId))) {
      throw new BadRequestException('Сначала отмените перенос предоплаты в исходной записи');
    }
    const operations = await tx.financeOperation.findMany({
      where: { tenantId, kind: { in: ['payment', 'refund'] } },
      orderBy: [{ occurredAt: 'asc' }, { createdAt: 'asc' }],
    });

    for (const operation of operations) {
      const data = objectValue(operation.data);
      const allocations = arrayValue(data.depositAllocations).map((value) => clone(objectValue(value)));
      const removed = money(allocations.reduce((sum, allocation) => {
        const allocationId = text(allocation.depositId ?? allocation.sourceId ?? allocation.id);
        return sum + (allocationId === id ? money(allocation.amount) : 0);
      }, 0));
      if (removed <= 0.009) continue;

      const nextAllocations = allocations.filter((allocation) => text(allocation.depositId ?? allocation.sourceId ?? allocation.id) !== id);
      const nextService = Math.max(0, money(money(data.serviceAmount) - removed));
      const tips = money(data.tips);
      const nextData = {
        ...clone(data),
        depositAllocations: nextAllocations,
        serviceAmount: nextService,
        total: money(nextService + tips),
      };

      if (money(nextData.total) <= 0.009 && money(data.cashTotal) <= 0.009) {
        await tx.financeOperation.delete({ where: { id: operation.id } });
      } else {
        await tx.financeOperation.update({ where: { id: operation.id }, data: { data: nextData as Prisma.InputJsonValue } });
      }
    }

    await tx.financeOperation.deleteMany({
      where: {
        tenantId,
        sourceType: 'deposit',
        sourceId: id,
        kind: { in: ['deposit-funding', 'deposit-withdrawal'] },
      },
    });
    await tx.loyaltyDepositInstance.delete({ where: { id: row.id } });
  }

  async hardDelete(tenantId: string, depositId: string) {
    await this.prisma.$transaction(async (tx) => {
      await this.hardDeleteWith(tx, tenantId, depositId);
    }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
    return { deleted: true, depositId: text(depositId) };
  }

  async hardDeleteProgram(tenantId: string, programId: string) {
    const id = text(programId);
    if (!id) throw new BadRequestException('Депозитная программа не найдена');
    await this.prisma.$transaction(async (tx) => {
      const rows = await tx.loyaltyDepositInstance.findMany({
        where: { tenantId, programId: id },
        orderBy: { createdAt: 'asc' },
        select: { depositId: true },
      });
      for (const row of rows) await this.hardDeleteWith(tx, tenantId, row.depositId);
      await tx.loyaltyDepositProgram.deleteMany({ where: { tenantId, programId: id } });
    }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
    return { deleted: true, programId: id };
  }
}
