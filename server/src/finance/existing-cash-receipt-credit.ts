import { createHash } from 'node:crypto';
import type { Prisma } from '@prisma/client';

type Obj = Record<string, unknown>;
type Destination = 'deposit' | 'personal-account';
type ExistingCashReceiptCredit = {
  tenantId: string;
  actorId: string;
  operationId: string;
  recordId: string;
  personKey: string;
  expectedRevisionAt: string;
  expectedReceivedAt: string;
  expectedAmount: number;
  expectedFingerprint?: string;
  destination: Destination;
  expectedTarget: string;
  requestId: string;
};
type StorageReceipt = {
  operationId: string;
  recordId: string;
  personKey: string;
  person: Obj;
  amount: number;
  occurredAt: Date;
  assignedAt: Date;
  wallets: { walletId: string; walletName: string; amount: number }[];
};
type AppliedCredit = { sourceId: string; personKey: string; targetKey: string;
  deposit?: { programName: string; terms: Obj };
};
type AtomicDatabase = {
  $transaction: <T>(work: (tx: Prisma.TransactionClient) => Promise<T>,
    options: { isolationLevel: 'Serializable' }) => Promise<T>;
};
type ApplyDestination = (tx: Prisma.TransactionClient, receipt: StorageReceipt) => Promise<AppliedCredit>;

const obj = (v: unknown): Obj => v && typeof v === 'object' && !Array.isArray(v) ? v as Obj : {};
const text = (v: unknown) => String(v ?? '').trim();
const json = (v: Obj) => v as Prisma.InputJsonValue;
function cents(v: unknown) {
  const num = Number(v);
  if (!Number.isFinite(num) || num < 0 || !Number.isSafeInteger(Math.round(num * 100)) ||
    Math.abs(num * 100 - Math.round(num * 100)) > 1e-5) throw new RangeError('INVALID_CASH_AMOUNT');
  return Math.round(num * 100);
}

/**
 * Core persistence only; call from a trusted Professional command after
 * authorizing the actor and resolving a live destination. The callback
 * writes the client/deposit balance with the supplied transaction; it must
 * never write a new wallet receipt for the cash returned here.
 */
export async function persistExistingCashReceiptCredit(
  db: AtomicDatabase, command: ExistingCashReceiptCredit, applyDestination: ApplyDestination,
) {
  const { tenantId, actorId, operationId, recordId, personKey, destination, expectedTarget, requestId } = command;
  if (![tenantId,actorId,operationId,recordId,personKey,expectedTarget,requestId].every(v => text(v)) ||
      !['deposit','personal-account'].includes(destination)) throw new Error('INVALID_RECEIPT_CREDIT');
  const expectedAmount = cents(command.expectedAmount);
  if (!expectedAmount) throw new Error('INVALID_RECEIPT_CREDIT');
  const assignedAt = new Date();
  const kind = destination === 'deposit' ? 'deposit-funding' : 'personal-account-funding';
  const economicType = destination === 'deposit' ? 'DEPOSIT_RECEIVED' : 'PERSONAL_ACCOUNT_LIABILITY_IN';
  return db.$transaction(async tx => {
    await tx.$queryRaw`SELECT id FROM "FinanceOperation" WHERE "tenantId" = ${tenantId} AND "operationId" = ${operationId} FOR UPDATE`;
    const receipt = await tx.financeOperation.findUnique({
      where: { tenantId_operationId: { tenantId, operationId } }, include: { ledgerEntries: true },
    });
    if (!receipt || receipt.tenantId !== tenantId) throw new Error('RECEIPT_NOT_AVAILABLE');
    const before = obj(receipt.data);
    const previous = obj(before.receiptCredit);
    if (text(previous.requestId)) {
      if (previous.requestId !== requestId || previous.destination !== destination || previous.targetKey !== expectedTarget ||
          previous.recordId !== recordId || previous.personKey !== personKey ||
          cents(previous.amount) !== expectedAmount || receipt.kind !== kind || receipt.sourceType !== destination)
        throw new Error('RECEIPT_ALREADY_CREDITED');
      return { operationId, sourceId: receipt.sourceId, amount: expectedAmount/100, replayed: true };
    }

    if (receipt.kind !== 'payment' || receipt.status !== 'completed' || receipt.sourceType !== 'record' ||
      receipt.sourceId !== recordId || receipt.updatedAt.toISOString() !== command.expectedRevisionAt ||
      receipt.occurredAt.toISOString() !== command.expectedReceivedAt ||
      cents(before.serviceAmount) !== expectedAmount || cents(before.tips ?? 0) > 0 ||
      cents(before.personalAccountAmount ?? 0) > 0 ||
      (Array.isArray(before.depositAllocations) && before.depositAllocations.length))
      throw new Error('RECEIPT_CHANGED');
    const record = await tx.record.findUnique({ where: { tenantId_recordId: { tenantId, recordId } } });
    const person = obj(obj(record?.data).person);
    if ((text(person.key) || text(person.personKey) || text(person.id)) !== personKey) throw new Error('RECEIPT_WRONG_CLIENT');
    if (await tx.financeOperation.findFirst({ where: { tenantId, originalOperationId: operationId } }))
      throw new Error('RECEIPT_HAS_DEPENDENCIES');

    const entries = receipt.ledgerEntries.slice().sort((a,b) => a.id.localeCompare(b.id));
    const wallets = entries.map(entry => {
      if (entry.tenantId !== tenantId || entry.direction !== 'IN' ||
          !['SERVICE_PREPAYMENT','SERVICE_REVENUE'].includes(entry.economicType) ||
          entry.sourceType !== 'record' || entry.sourceId !== recordId ||
          entry.occurredAt.getTime() !== receipt.occurredAt.getTime() ||
          !text(entry.walletId) || !cents(entry.amount)) throw new Error('INVALID_RECEIPT_LEDGER');
      return { walletId: entry.walletId, walletName: text(obj(entry.data).walletName), amount: cents(entry.amount)/100 };
    });
    if (!wallets.length || wallets.reduce((n, w) => n + cents(w.amount), 0) !== expectedAmount)
      throw new Error('INVALID_RECEIPT_LEDGER');

    if (command.expectedFingerprint) {
      const facts = { tenantId, recordId, personKey, receiptId:operationId, amount:expectedAmount/100,
        occurredAt:receipt.occurredAt.toISOString(), revisionAt:receipt.updatedAt.toISOString(),
        ledger:entries.map((entry,i) => ({ id:entry.id, walletId:wallets[i].walletId,
          amount:wallets[i].amount, occurredAt:entry.occurredAt.toISOString() })) };
      const actual = createHash('sha256').update(JSON.stringify(facts)).digest('hex');
      if (command.expectedFingerprint !== actual) throw new Error('RECEIPT_CHANGED');
    }
    if (assignedAt < receipt.occurredAt) throw new Error('CREDIT_BEFORE_RECEIPT');
    const target = await applyDestination(tx, { operationId, recordId, personKey, person, amount:expectedAmount/100,
      occurredAt:receipt.occurredAt, assignedAt, wallets });
    if (!text(target?.sourceId) || target.personKey !== personKey || target.targetKey !== expectedTarget)
      throw new Error('CREDIT_DESTINATION_CHANGED');
    const sourceId = target.sourceId;
    const updated = await tx.financeOperation.updateMany({
      where: { id:receipt.id, tenantId, updatedAt:receipt.updatedAt },
      data: { kind, sourceType:destination, sourceId, data:json({
        person, personKey:destination === 'personal-account' ? sourceId : personKey,
        wallets, amount:expectedAmount/100, total:expectedAmount/100,
        ...(wallets.length === 1 ? { walletId:wallets[0].walletId, walletName:wallets[0].walletName } : {}),
        ...(destination === 'deposit' ? { depositId:sourceId, programId:expectedTarget, ...target.deposit } : {}),
        receiptCredit: { requestId, destination, sourceId, targetKey:expectedTarget, recordId, personKey,
          amount:expectedAmount/100, originalPaymentTiming:text(before.paymentTiming), actorId,
          changedAt:assignedAt.toISOString(), originalPayment:before },
      }) },
    });
    if (updated.count !== 1) throw new Error('RECEIPT_CHANGED');
    for (const entry of receipt.ledgerEntries) {
      const ledger = await tx.financeLedgerEntry.updateMany({
        where: { id:entry.id, tenantId, financeOperationId:receipt.id, direction:'IN' },
        data: { sourceType:destination, sourceId, economicType,
          data:json({ ...obj(entry.data), component:kind, originalRecordId:recordId,
            articleId:destination === 'deposit' ? 'system-deposit-received' : 'system-personal-account-funding',
            articleName:destination === 'deposit' ? 'Пополнение депозита' : 'Пополнение личного счёта',
            lineName:destination === 'deposit' ? target.deposit?.programName || '' : 'Личный счёт',
          }) },
      });
      if (ledger.count !== 1) throw new Error('RECEIPT_LEDGER_CHANGED');
    }
    return { operationId, sourceId, amount:expectedAmount/100, replayed:false };
  }, { isolationLevel:'Serializable' });
}
