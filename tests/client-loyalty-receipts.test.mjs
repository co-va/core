import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { clientDepositReceiptHistory, clientPaymentReceipt } from '../server/src/loyalty/client-payment-receipt.ts';

assert.deepEqual(clientPaymentReceipt({ walletId: 'cash', walletName:'Имя кассы' }), { paymentMethod:'cash' });
assert.deepEqual(clientPaymentReceipt({ walletId: 'cashless', walletName:'Имя эквайринга' }), { paymentMethod:'cashless' });
assert.deepEqual(clientPaymentReceipt({ walletId: 'wallet-internal-934', walletName:'Мой Сбер' }), {
  paymentMethod:'transfer', paymentDestination:'Мой Сбер',
});
assert.deepEqual(clientPaymentReceipt({ walletId:'another' }), { paymentMethod:'transfer' });
assert.deepEqual(clientPaymentReceipt({ walletName:'Запись без привязки' }), {});
const [movement] = clientDepositReceiptHistory([{
  kind:'deposit-funding', amount:2000, direction:'IN', occurredAt:'2026-12-09T15:40:00Z', balanceAfter:2000,
  walletName:'Мой Сбер', walletId:'wallet-internal-934', description:'Заметка Professional', operationId:'internal-ref',
  data:{ providerPaymentId:'internal-provider' },
}]);
assert.equal(movement.paymentDestination,'Мой Сбер');
assert.equal(movement.amount,2000);
assert.equal(movement.occurredAt,'2026-12-09T15:40:00Z');
for (const key of ['walletId','walletName','description','data','operationId']) assert.ok(!(key in movement));
const read = p => readFileSync(new URL('../' + p, import.meta.url),'utf8');
for (const path of ['server/src/account-contacts/account-contacts.service.ts','server/src/online-booking/account-deposit.controller.ts']) assert.match(read(path), /history: clientDepositReceiptHistory\(deposit\.history\)/);
const personal = read('server/src/loyalty/personal-account.service.ts');
assert.match(personal, /tenantId, operationId: \{ in: movementOperationIds \}/);
assert.match(personal, /paymentByOperation\.get\(text\(movement\.data\.operationId\)\)/);
console.log('Client loyalty receipts: exact transfer destination, no raw wallet credentials, owned historical links: PASS');
