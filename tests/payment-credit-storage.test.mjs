import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';

const root = new URL(process.env.DATABASE_URL);
assert.equal(root.hostname, '127.0.0.1');
assert.equal(root.port, '54329');
assert.equal(root.pathname, '/book_staging');
const require = createRequire(new URL('../server/package.json', import.meta.url));
const { PrismaService } = require('./dist/prisma.service.js');
const { FinanceService } = require('./dist/finance/finance.service.js');

test('existing receipt is reclassified once, keeping the cash lines and other prepayment', async () => {
  const db = new PrismaService();
  let tenantId = '';
  let depositEnabled = false;
  const finance = new FinanceService(db, { resolveCapability: async (_tenant, key) => ({
    enabled: key === 'loyalty.deposit.access' ? depositEnabled : key === 'loyalty.personal_account.access',
  }) });
  try {
    tenantId = (await db.tenant.create({ data: { name: 'Synthetic receipt credit' } })).id;
    const person = { key: 'credit-person', name: 'Тестовый клиент' };
    const recordId = randomUUID();
    await db.person.create({ data: { tenantId, key: person.key, data: person } });
    await db.record.create({ data: { tenantId, recordId, data: { id: recordId, person, date: '2099-12-01', from: '12:00' } } });
    const good = { id: 'deposit-active', name: 'Действующий депозит', status: 'active', amountMode: 'fixed', amount: 75000, benefitType: 'none' };
    for (const program of [good,
      { ...good, id: 'deposit-small', name: 'Малый депозит', amount: 1999 },
      { ...good, id: 'deposit-disabled', name: 'Недоступный депозит', status: 'inactive' },
      { ...good, id: 'deposit-expired', name: 'Истёкший депозит', termMode: 'dated', termEndDate: '2000-01-01' },
    ]) {
      await db.loyaltyDepositProgram.create({ data: { tenantId, programId: program.id, data: program } });
    }
    const now = new Date();
    const pendingId = randomUUID();
    await db.loyaltyDepositInstance.create({ data: {
      id: pendingId, tenantId, depositId: pendingId, programId: good.id, programName: good.name, personKey: person.key,
      person, terms: good, initialAmount: 0, principalBalance: 0, benefitBalance: 0, balance: 0,
      status: 'pending', fundedAt: now, fundingOperationId: '',
    } });
    const createReceipt = async (allocations, metadata = {}) => {
      const receiptId = randomUUID();
      const serviceAmount = allocations.reduce((sum, item) => sum + item.amount, 0);
      const operation = await db.financeOperation.create({ data: {
        tenantId, operationId: receiptId, kind: 'payment', sourceType: 'record', sourceId: recordId, occurredAt: now,
        data: { person, paymentTiming: 'prepayment', serviceAmount, total: serviceAmount, allocations, tips: 0, ...metadata },
      } });
      for (const item of allocations) {
        await db.financeLedgerEntry.create({ data: {
          tenantId, financeOperationId: operation.id, entryId: randomUUID(), walletId: item.walletId,
          direction: 'IN', economicType: 'SERVICE_PREPAYMENT', amount: item.amount, occurredAt: now,
          sourceType: 'record', sourceId: recordId, data: { component: 'service', walletName: item.walletId },
        } });
      }
      return operation;
    };
    const primary = await createReceipt([{ walletId: 'cash', amount: 400 }, { walletId: 'cashless', amount: 1600 }]);
    const other = await createReceipt([{ walletId: 'cash', amount: 250 }]);
    const entries = id => db.financeLedgerEntry.findMany({ where: { tenantId, financeOperationId: id }, orderBy: { walletId: 'asc' } });
    const walletFacts = rows => rows.map(row => [row.id, row.walletId, Number(row.amount), row.direction, row.occurredAt.toISOString()]);
    const original = walletFacts(await entries(primary.id));
    const operationId = primary.operationId;
    assert.deepEqual((await finance.listPaymentCreditTargets(tenantId, operationId)).targets.map(t => t.value), ['personal-account']);
    const requestId = randomUUID(), destination = 'program:deposit:'+good.id;
    await assert.rejects(() => finance.reassignPaymentCredit(tenantId, operationId, { requestId, destination }));
    assert.equal((await db.loyaltyDepositInstance.findUnique({ where: { id: pendingId } })).status, 'pending');
    depositEnabled = true;
    assert.deepEqual((await finance.listPaymentCreditTargets(tenantId, operationId)).targets.map(t => t.value), ['personal-account', destination]);
    await assert.rejects(() => finance.reassignPaymentCredit(tenantId, operationId, { requestId, destination: 'program:deposit:deposit-small' }));
    const first = await finance.reassignPaymentCredit(tenantId, operationId, { requestId, destination });
    assert.deepEqual(first, { operationId, destination, amount: 2000 });
    assert.deepEqual(await finance.reassignPaymentCredit(tenantId, operationId, { requestId, destination }), first);
    await assert.rejects(() => finance.reassignPaymentCredit(tenantId, operationId, { requestId: randomUUID(), destination: 'personal-account' }));
    const deposit = await db.loyaltyDepositInstance.findUnique({ where: { id: pendingId } });
    assert.equal(deposit.status, 'active');
    assert.equal(Number(deposit.principalBalance), 2000);
    assert.equal(deposit.fundingOperationId, operationId);
    assert.equal(await db.loyaltyDepositInstance.count({ where: { tenantId, personKey: person.key, programId: good.id } }), 1);
    const moved = await db.financeOperation.findUnique({ where: { id: primary.id } });
    assert.deepEqual([moved.kind, moved.sourceType, moved.sourceId, moved.linkedRecordId], ['deposit-funding', 'deposit', pendingId, recordId]);
    assert.deepEqual(walletFacts(await entries(primary.id)), original);
    assert.ok((await entries(primary.id)).every(row => row.economicType === 'DEPOSIT_RECEIVED' && row.sourceId === pendingId));
    assert.deepEqual(await db.financeOperation.findMany({
      where: { tenantId, sourceType: 'record', sourceId: recordId }, select: { operationId: true },
    }), [{ operationId: other.operationId }]);
    assert.equal(await db.financeOperation.count({ where: { tenantId } }), 2);
    assert.equal(await db.financeLedgerEntry.count({ where: { tenantId } }), 3);
    await assert.rejects(() => finance.hardDeleteOperation(tenantId, operationId));
    const paid = await finance.reassignPaymentCredit(tenantId, other.operationId, { requestId: randomUUID(), destination: 'personal-account' });
    assert.equal(paid.amount, 250);
    assert.equal(await db.financeOperation.count({ where: { tenantId } }), 2);
    assert.equal((await entries(other.id))[0].economicType, 'PERSONAL_ACCOUNT_LIABILITY_IN');
    const balance = await db.$queryRaw`SELECT balance FROM "LoyaltyPersonalAccount" WHERE "tenantId"=${tenantId} AND "personKey"=${person.key}`;
    assert.equal(Number(balance[0].balance), 250);
  } finally {
    if (tenantId) await db.tenant.delete({ where: { id: tenantId } });
    await db.$disconnect();
  }
});
