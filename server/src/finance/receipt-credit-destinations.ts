import { createHash, randomUUID } from 'node:crypto';
import { createDepositInstance } from '../loyalty/deposit-state';
import { applyPersonalAccountMovement } from '../loyalty/personal-account-state';
import { persistExistingCashReceiptCredit } from './existing-cash-receipt-credit';

type Database = Parameters<typeof persistExistingCashReceiptCredit>[0];
type Command = Parameters<typeof persistExistingCashReceiptCredit>[1];
type DepositCommand = Command & { destination: 'deposit'; expectedProgramRevisionAt: string };
type AccountCommand = Command & { destination: 'personal-account' };

// Professional authorizes the operation and selects the current catalogue entry.
// Core checks its persisted revision under lock and reuses the ordinary writer.
export function storeExistingReceiptInDeposit(db: Database, command: DepositCommand) {
  return persistExistingCashReceiptCredit(db, command, async (tx, receipt) => {
    const { tenantId, expectedTarget: programId, expectedProgramRevisionAt } = command;
    await tx.$queryRaw`SELECT id FROM "LoyaltyDepositProgram" WHERE "tenantId" = ${tenantId} AND "programId" = ${programId} FOR UPDATE`;
    const program = await tx.loyaltyDepositProgram.findUnique({
      where: { tenantId_programId: { tenantId, programId } },
    });
    if (!program || program.updatedAt.toISOString() !== expectedProgramRevisionAt ||
      !program.data || typeof program.data !== 'object' || Array.isArray(program.data))
      throw new Error('CREDIT_PROGRAM_CHANGED');
    const terms = program.data;
    const programName = typeof terms.name === 'string' ? terms.name.trim() : '';
    if (!programName) throw new Error('CREDIT_PROGRAM_CHANGED');
    const depositId = randomUUID();
    await createDepositInstance(tx, tenantId, {
      depositId, programId, programName, terms,
      person: { ...receipt.person, key: receipt.personKey },
      amount: receipt.amount, occurredAt: receipt.assignedAt, fundingOperationId: receipt.operationId,
    });
    return { sourceId: depositId, personKey: receipt.personKey, targetKey: programId, deposit: { programName, terms } };
  });
}

// No second cash receipt. The movement keeps the original receipt time and
// the separate reclassification time.
export function storeExistingReceiptInPersonalAccount(db: Database, command: AccountCommand) {
  if (command.expectedTarget !== command.personKey) throw new Error('CREDIT_DESTINATION_CHANGED');
  return persistExistingCashReceiptCredit(db, command, async (tx, receipt) => {
    const eventKey = createHash('sha256').update(JSON.stringify([command.tenantId, receipt.operationId])).digest('hex');
    const movement = await applyPersonalAccountMovement(tx, {
      eventId: `receipt-credit:${eventKey}`,
      tenantId: command.tenantId, personKey: receipt.personKey, kind: 'funding', direction: 'IN',
      amount: receipt.amount, sourceType: 'finance-operation', sourceId: receipt.operationId,
      occurredAt: receipt.occurredAt,
      data: { recordId: receipt.recordId, assignedAt: receipt.assignedAt.toISOString(), wallets: receipt.wallets },
    });
    const sourceId = 'personKey' in movement && typeof movement.personKey === 'string' ? movement.personKey : '';
    return { sourceId, personKey: receipt.personKey, targetKey: command.expectedTarget };
  });
}
