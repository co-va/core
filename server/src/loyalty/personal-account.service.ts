import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PersonalAccountFinanceService } from '../finance/personal-account-finance.service';
import { PrismaService } from '../prisma.service';
import { clientPaymentReceipt } from './client-payment-receipt';
import {
  listPersonalAccountsWithActivity,
  personalAccountSnapshot,
  resolvePersonalAccountIdentity,
  updatePersonalAccountSettingsWith,
} from './personal-account-state';

function objectValue(value: unknown): Record<string, any> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, any> : {};
}

function text(value: unknown) {
  return String(value ?? '').trim();
}

function money(value: unknown) {
  const number = Number(value);
  return Number.isFinite(number) ? Math.round(Math.max(0, number) * 100) / 100 : 0;
}

function percent(value: unknown) {
  const number = Number(value);
  return Number.isFinite(number) ? Math.max(0, Math.min(100, Math.round(number * 100) / 100)) : 100;
}

function isRetryableTransactionError(error: unknown) {
  const code = text(objectValue(error).code);
  return code === 'P2034' || code === '40001';
}

@Injectable()
export class PersonalAccountService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly finance: PersonalAccountFinanceService,
  ) {}

  private async serializable<T>(work: (tx: Prisma.TransactionClient) => Promise<T>) {
    let lastError: unknown = null;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        return await this.prisma.$transaction(work, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
      } catch (error) {
        lastError = error;
        if (!isRetryableTransactionError(error) || attempt === 2) throw error;
      }
    }
    throw lastError;
  }

  list(tenantId: string) {
    return listPersonalAccountsWithActivity(this.prisma, tenantId);
  }

  get(tenantId: string, personKey: string) {
    return personalAccountSnapshot(this.prisma, tenantId, personKey);
  }

  updateSettings(tenantId: string, personKey: string, body: unknown) {
    return this.serializable((tx) => updatePersonalAccountSettingsWith(tx, tenantId, personKey, body));
  }

  fund(tenantId: string, personKey: string, body: unknown) {
    return this.finance.fund(tenantId, { ...objectValue(body), personKey });
  }

  withdraw(tenantId: string, personKey: string, body: unknown) {
    return this.finance.withdraw(tenantId, { ...objectValue(body), personKey });
  }

  pay(tenantId: string, personKey: string, body: unknown) {
    return this.finance.pay(tenantId, { ...objectValue(body), personKey });
  }

  refundPayment(tenantId: string, paymentOperationId: string, body: unknown) {
    return this.finance.refundPayment(tenantId, paymentOperationId, body);
  }

  finalizeDebt(tenantId: string, personKey: string, body: unknown) {
    return this.finance.finalizeDebt(tenantId, { ...objectValue(body), personKey });
  }

  settleDebt(tenantId: string, debtId: string, body: unknown) {
    return this.finance.settleDebt(tenantId, debtId, body);
  }

  async endUserSummary(tenantId: string, personKeyValue: string) {
    const identity = await resolvePersonalAccountIdentity(this.prisma, tenantId, personKeyValue).catch(() => null);
    if (!identity?.primaryKey) return null;
    const personKey = identity.primaryKey;
    const rows = await this.prisma.$queryRaw<Array<{
      balance: unknown;
      spendLimitPercent: unknown;
      visibleToEndUser: boolean;
    }>>`
      SELECT "balance", "spendLimitPercent", "visibleToEndUser"
      FROM "LoyaltyPersonalAccount"
      WHERE "tenantId" = ${tenantId} AND "personKey" = ${personKey}
      LIMIT 1
    `;
    const row = rows[0];
    if (!row || !row.visibleToEndUser) return null;
    const debts = await this.prisma.$queryRaw<Array<{ total: unknown }>>`
      SELECT COALESCE(SUM("outstandingAmount"), 0) AS "total"
      FROM "LoyaltyPersonalAccountDebt"
      WHERE "tenantId" = ${tenantId} AND "personKey" = ${personKey}
    `;
    return {
      balance: money(row.balance),
      debtTotal: money(debts[0]?.total),
      spendLimitPercent: percent(row.spendLimitPercent),
    };
  }

  async endUserView(tenantId: string, personKey: string) {
    const snapshot = await personalAccountSnapshot(this.prisma, tenantId, personKey);
    if (!snapshot.visibleToEndUser) return null;
    const movements = Array.isArray(snapshot.movements) ? snapshot.movements : [];
    const movementOperationIds = [...new Set(movements
      .filter(movement => ['funding', 'withdrawal'].includes(movement.kind) && !text(movement.data.walletId))
      .map(movement => text(movement.data.operationId)).filter(Boolean))];
    // Older flow links wallet facts through the recorded operation ID, not through the name.
    const operations = movementOperationIds.length ? await this.prisma.financeOperation.findMany({
      where: {
        tenantId, operationId: { in: movementOperationIds },
        kind: { in: ['personal-account-funding', 'personal-account-withdrawal'] }, status: 'completed',
      },
      select: { operationId: true, data: true },
    }) : [];
    const paymentByOperation = new Map(operations.map(operation => [operation.operationId, operation.data]));
    return {
      balance: snapshot.balance,
      debtTotal: snapshot.debtTotal,
      spendLimitPercent: snapshot.spendLimitPercent,
      movements: movements.map(movement => ({
        id: movement.id,
        kind: movement.kind,
        direction: movement.direction,
        amount: movement.amount,
        occurredAt: movement.occurredAt,
        recordedAt: movement.recordedAt,
        balanceAfter: movement.balanceAfter,
        ...(['funding', 'withdrawal'].includes(movement.kind)
          ? clientPaymentReceipt(text(movement.data.walletId) ? movement.data
            : paymentByOperation.get(text(movement.data.operationId)))
          : {}),
      })),
      debts: Array.isArray(snapshot.debts) ? snapshot.debts.map((debt: Record<string, any>) => ({
        id: debt.id,
        originalAmount: debt.originalAmount,
        outstandingAmount: debt.outstandingAmount,
        occurredAt: debt.occurredAt,
        closedAt: debt.closedAt,
        status: debt.status,
      })) : [],
    };
  }
}
