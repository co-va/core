import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';

// Explicitly restricted to the isolated local Core test database.
const url = new URL(process.env.DATABASE_URL);
assert.equal(url.hostname, '127.0.0.1');
assert.equal(url.port, '54329');
assert.equal(url.pathname, '/book_staging');
const require = createRequire(new URL('../server/package.json', import.meta.url));
const { PrismaService } = require('./dist/prisma.service.js');
const { DepositService } = require('./dist/loyalty/deposit.service.js');
const { LoyaltyController } = require('./dist/loyalty/loyalty.controller.js');

test('assigning an unpaid program is durable, idempotent and adds no ledger entry', async () => {
  const db = new PrismaService();
  const deposits = new DepositService(db, null);
  const tenant = await db.tenant.create({ data: { name: 'Synthetic deposit assignment' } });
  const tenantId = tenant.id;
  const personKey = 'new-client';
  const programId = 'program-a';
  const input = { personKey, programId };
  const effective = { id: programId, name: 'Депозит 20%', amount: 2000, amountMode: 'fixed', benefitType: 'discount', benefitValue: 20 };
  const money = () => Promise.all([
    db.financeOperation.count({ where: { tenantId } }),
    db.financeLedgerEntry.count({ where: { tenantId } }),
  ]);
  try {
    await db.person.create({ data: { tenantId, key: personKey, data: { name: 'Клиент' } } });
    await db.loyaltyDepositProgram.createMany({ data: [
      { tenantId, programId, data: effective },
      { tenantId, programId: 'overlapping', data: { ...effective, id: 'overlapping', name: 'Скидка' } },
      { tenantId, programId: 'archived', data: { ...effective, id: 'archived', archivedAt: '2020-01-01' } },
    ] });
    const denied = new LoyaltyController(deposits, null, null, { resolveCapability: async () => ({ enabled: false }) });
    await assert.rejects(denied.assignDeposit({ auth: { tenantId } }, input), /недоступны/);
    await assert.rejects(deposits.assign(tenantId, { ...input, personKey: 'foreign-client' }), /Клиент не найден/);
    await assert.rejects(deposits.assign(tenantId, { ...input, programId: 'archived' }), /недоступна/);
    assert.deepEqual(await money(), [0, 0]);

    const [assigned, repeat] = await Promise.all([deposits.assign(tenantId, input), deposits.assign(tenantId, input)]);
    assert.equal(assigned.depositId, repeat.depositId);
    assert.equal(assigned.status, 'pending');
    assert.equal(assigned.discountPercent, 0);
    assert.equal(assigned.fundedAt, '');
    assert.equal(assigned.fundedAmount, 0);
    assert.equal(assigned.balance, 0);
    assert.deepEqual(assigned.history, []);
    assert.deepEqual(await money(), [0, 0]);
    assert.deepEqual((await deposits.list(tenantId, personKey)).map(row => row.status), ['pending']);
    await assert.rejects(deposits.assign(tenantId, { ...input, programId: 'overlapping' }), /на этот срок/i);

    const now = new Date();
    const actualFunding=deposits.createFundingOperation.bind(deposits);
    let attempts=0;const attemptedIds=new Set();
    deposits.createFundingOperation=async(...args)=>{
      attemptedIds.add(args[3]);
      await actualFunding(...args);
      attempts++;
      if(attempts<=2)throw Object.assign(Error('Isolated aborted serializable deposit funding after real ledger insert'),{code:'P2034'});
      if(attempts===3){
        // Exercise the real Prisma raw-query rejection shape. The preceding
        // ledger writes and this transaction must be rolled back, not retried
        // individually; PostgreSQL reports SQLSTATE 40001 in P2010.meta.code.
        try { await args[0].$executeRawUnsafe("DO $$ BEGIN RAISE EXCEPTION 'Isolated serialization abort' USING ERRCODE = '40001'; END; $$"); }
        catch(error){assert.equal(error.code,'P2010');assert.equal(error.meta?.code,'40001');throw error;}
        assert.fail('Expected PostgreSQL transaction abort');
      }
    };
    const funded = await deposits.fund(tenantId, { programId, person: { key: personKey },
      amount: 600, walletId: 'cash', walletName: 'Касса', occurredAt: now.toISOString() });
    deposits.createFundingOperation=actualFunding;
    assert.equal(attempts,4);assert.equal(attemptedIds.size,1);
    assert.equal(funded.depositId, assigned.depositId);
    assert.equal(funded.status, 'active');
    assert.equal(funded.fundedAt, now.toISOString());
    assert.equal(funded.fundedAmount, 600);
    assert.equal(funded.balance, 600);
    assert.deepEqual(await money(), [1, 1]);
    assert.equal((await deposits.assign(tenantId, input)).depositId, assigned.depositId);
    assert.deepEqual(await money(), [1, 1]);
    assert.equal(await db.loyaltyDepositInstance.count({ where: { tenantId, personKey } }), 1);
    // Two actual funding transactions can contend for the same deposit; each
    // independent accepted request must post once and no aborted extra ledger.
    const add={amount:100,walletId:'cash',walletName:'Касса',occurredAt:new Date().toISOString()};
    await Promise.all([deposits.fundExisting(tenantId,assigned.depositId,add),deposits.fundExisting(tenantId,assigned.depositId,add)]);
    const after=await deposits.get(tenantId,assigned.depositId);
    assert.equal(after.fundedAmount,800);assert.equal(after.balance,800);
    assert.deepEqual(await money(),[3,3]);
    await assert.rejects(()=>deposits.fundExisting(tenantId,assigned.depositId,{...add,amount:0}),/сумму пополнения/);
    assert.deepEqual(await money(),[3,3]);
  } finally {
    await db.tenant.delete({ where: { id: tenantId } });
    await db.$disconnect();
  }
});
