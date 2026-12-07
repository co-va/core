import { BadRequestException, ServiceUnavailableException } from '@nestjs/common';
import { createHash } from 'node:crypto';

type Row = Record<string, any>;
const obj = (value: unknown): Row => value && typeof value === 'object' && !Array.isArray(value) ? value as Row : {};
const rows = (value: unknown): Row[] => Array.isArray(value) ? value.map(obj) : [];
const text = (value: unknown) => String(value ?? '').trim();
const num = (value: unknown) => {
  const result = Number(String(value ?? '').replace(',', '.'));
  return Number.isFinite(result) ? result : 0;
};
const optionalNumber = (value: unknown) => value == null ? null : num(value);
const validMoney = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) &&
  value >= 0 && Number.isSafeInteger(Math.round(value * 100)) && Math.abs(value * 100 - Math.round(value * 100)) < 0.00001;
const unavailable = () => new ServiceUnavailableException('Professional не подтвердил расчёт. Финансовая операция не записана.');
const ENDPOINT = 'https://prof.va-tools.ru/api/professional/finance/payment-plan';

async function calculate(intent: 'funding' | 'refund', facts: unknown) {
  const revision = createHash('sha256').update(JSON.stringify([intent, facts])).digest('hex');
  let response: Response;
  try {
    response = await fetch(ENDPOINT, {
      method: 'POST', redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(3500),
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({ intent, revision, facts }),
    });
  } catch {
    throw unavailable();
  }
  const payload = obj(await response.json().catch(() => null));
  if (response.status === 400 && typeof payload.message === 'string' && payload.message.length <= 180) {
    throw new BadRequestException(payload.message);
  }
  if (!response.ok || payload.revision !== revision || !payload.plan || typeof payload.plan !== 'object') {
    throw unavailable();
  }
  return obj(payload.plan);
}

function depositAliases() {
  const byId = new Map<string, string>();
  const byAlias = new Map<string, { depositId: string; name: string }>();
  const encode = (value: unknown) => rows(value).flatMap(row => {
    const depositId = text(row.depositId ?? row.sourceId ?? row.id);
    if (!depositId) return [];
    let alias = byId.get(depositId);
    if (!alias) {
      alias = 'd' + byId.size;
      byId.set(depositId, alias);
      byAlias.set(alias, { depositId, name: text(row.name ?? row.label) });
    }
    return [{ depositId: alias, amount: num(row.amount), principalAmount: optionalNumber(row.principalAmount),
      benefitAmount: optionalNumber(row.benefitAmount) }];
  });
  const decode = (value: unknown, allowed: Set<string>) => {
    if (!Array.isArray(value)) throw unavailable();
    return value.map(value => {
      const row = obj(value);
      const id = typeof row.depositId === 'string' && allowed.has(row.depositId) ? byAlias.get(row.depositId) : null;
      if (!id || !validMoney(row.amount) || !validMoney(row.principalAmount) || !validMoney(row.benefitAmount)) {
        throw unavailable();
      }
      return { ...id, amount: row.amount, principalAmount: row.principalAmount, benefitAmount: row.benefitAmount };
    });
  };
  return { encode, decode };
}

export async function planProfessionalPaymentFunding(input: Row, hasAccountOwner: boolean) {
  const wallets = new Map<string, { walletId: string; walletName: string }>();
  const allocations = rows(input.allocations).flatMap(row => {
    const walletId = text(row.walletId);
    if (!walletId) return [];
    const alias = 'w' + wallets.size;
    wallets.set(alias, { walletId, walletName: text(row.walletName) });
    return [{ walletId: alias, amount: num(row.amount) }];
  });
  const aliases = depositAliases();
  const deposits = aliases.encode(input.depositAllocations);
  const plan = await calculate('funding', { allocations, depositAllocations: deposits, hasAccountOwner,
    personalAccountAmount: num(input.personalAccountAmount), tips: num(input.tips), serviceAmount: optionalNumber(input.serviceAmount) });
  const { cashAllocated, depositAllocated, personalAccountAmount, tips, cashServiceAmount, serviceAmount } = plan;
  if (!Array.isArray(plan.allocations) ||
    ![cashAllocated, depositAllocated, personalAccountAmount, tips, cashServiceAmount, serviceAmount].every(validMoney)) {
    throw unavailable();
  }
  const seen = new Set<string>();
  const persistedAllocations = plan.allocations.map(value => {
    const row = obj(value);
    const wallet = typeof row.walletId === 'string' ? wallets.get(row.walletId) : null;
    if (!wallet || seen.has(row.walletId) || !validMoney(row.amount)) throw unavailable();
    seen.add(row.walletId);
    return { ...wallet, amount: row.amount };
  });
  return { allocations: persistedAllocations,
    requestedDepositAllocations: aliases.decode(plan.depositAllocations, new Set(deposits.map(row => row.depositId))),
    cashAllocated, depositAllocated, personalAccountAmount, tips, cashServiceAmount, serviceAmount };
}

export async function planProfessionalPaymentRefund(input: Row, paymentData: Row, priorRefunds: Row[]) {
  const aliases = depositAliases();
  const original = aliases.encode(paymentData.depositAllocations);
  const financialFacts = (row: Row, allocations: ReturnType<typeof aliases.encode>) => ({
    serviceAmount: num(row.serviceAmount), tips: num(row.tips), depositAllocations: allocations,
  });
  const plan = await calculate('refund', {
    payment: { ...financialFacts(paymentData, original), personalAccountAmount: num(paymentData.personalAccountAmount) },
    priorRefunds: priorRefunds.map(row => ({
      ...financialFacts(row, aliases.encode(row.depositAllocations)), personalAccountRestored: num(row.personalAccountRestored),
    })),
    amount: optionalNumber(input.amount), hasRefundWallet: Boolean(text(input.walletId)),
  });
  const { serviceAmount, tips, personalAccountRestored, cashServiceAmount, cashRefund } = plan;
  if (![serviceAmount, tips, personalAccountRestored, cashServiceAmount, cashRefund].every(validMoney)) throw unavailable();
  return { serviceAmount, tips, personalAccountRestored, cashServiceAmount, cashRefund,
    restoredDeposits: aliases.decode(plan.restoredDeposits, new Set(original.map(row => row.depositId))) };
}
