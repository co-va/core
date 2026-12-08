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

async function calculate(intent: 'funding' | 'refund' | 'discount-payment' | 'discount-refund' | 'price-condition' | 'deposit-expiry' | 'deposit-opening' | 'deposit-funding' | 'deposit-history' | 'personal-account' | 'settlement-execution' | 'personal-refund' | 'operation-change' | 'canonical-settlement' | 'manual-finance' | 'special-finance' | 'deposit-activity' | 'deposit-net-replay' | 'cash-components' | 'position-movements' | 'position-deposit-details' | 'reprice-settlement' | 'stored-settlement' | 'imported-finance' | 'article-classification' | 'deposit-display' | 'deposit-excel-policy' | 'receipt-destinations', facts: unknown): Promise<Row | null> {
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
  if (response.ok && payload.revision === revision && payload.plan === null && intent.startsWith('discount-')) return null;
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
  if (!plan) throw unavailable();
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

export async function planProfessionalPaymentRefund(input: Row, paymentData: Row, priorRefunds: Row[], correction = false) {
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
    amount: optionalNumber(input.amount), hasRefundWallet: Boolean(text(input.walletId)), correction,
  });
  if (!plan) throw unavailable();
  const { serviceAmount, tips, personalAccountRestored, cashServiceAmount, cashRefund } = plan;
  if (![serviceAmount, tips, personalAccountRestored, cashServiceAmount, cashRefund].every(validMoney)) throw unavailable();
  return { serviceAmount, tips, personalAccountRestored, cashServiceAmount, cashRefund,
    restoredDeposits: aliases.decode(plan.restoredDeposits, new Set(original.map(row => row.depositId))) };
}

function discountFacts(condition: Row, settlement: Row, netAmount: unknown, paidBefore: unknown) {
  return {
    sourcePresent: Boolean(text(condition.depositId)),
    programType: condition.programType === 'deposit' ? 'deposit' : 'other',
    settlementTotal: num(settlement.planTotal), discountTotal: num(settlement.pricePercentTotal),
    netAmount: num(netAmount), paidBefore: num(paidBefore),
  };
}
function decodeDiscount(plan: Row | null, identities: ReadonlyMap<string,string>) {
  if (!plan) return null;
  const depositId = typeof plan.source === 'string' ? identities.get(plan.source) : undefined;
  const { netAmount, benefitAmount, grossAmount, articleId, articleName } = plan;
  if (!depositId || ![netAmount, benefitAmount, grossAmount].every(validMoney) ||
    typeof articleId !== 'string' || typeof articleName !== 'string') throw unavailable();
  return { depositId, netAmount, benefitAmount, grossAmount, articleId, articleName };
}

export async function planProfessionalDepositDiscountPayment(conditionValue: unknown, settlementValue: unknown, netAmount: unknown, paidBefore: unknown = 0) {
  const condition = obj(conditionValue);
  const depositId = text(condition.depositId);
  if (!depositId) return null; // No deposit identity to round-trip.
  const plan = await calculate('discount-payment', discountFacts(condition, obj(settlementValue), netAmount, paidBefore));
  return decodeDiscount(plan, new Map([['original', depositId]]));
}

export async function planProfessionalDepositDiscountRefund(paymentData: Row, netAmount: unknown, refundedBefore: unknown = 0) {
  const saved = obj(paymentData.depositDiscount), condition = obj(paymentData.priceCondition);
  const savedId = text(saved.depositId), originalId = text(condition.depositId);
  if (!savedId && !originalId) return null; // Neither a current nor a historical deposit reference exists.
  const plan = await calculate('discount-refund', {
    saved: { sourcePresent: Boolean(savedId), netAmount: num(saved.netAmount), benefitAmount: num(saved.benefitAmount) },
    original: discountFacts(condition, obj(paymentData.settlement), paymentData.serviceAmount, 0),
    netAmount: num(netAmount), refundedBefore: num(refundedBefore),
  });
  return decodeDiscount(plan, new Map([['saved', savedId], ['original', originalId]]));
}

function safeDay(value: unknown) {
  const day = value instanceof Date ? value.toISOString().slice(0, 10) : text(value).slice(0, 10);
  return /^\d{4}-\d{2}-\d{2}$/.test(day) ? day : '';
}
function safeKind(value: unknown) {
  const raw = text(value).toLowerCase();
  return /^[a-z-]{0,24}$/.test(raw) ? raw : '';
}

export async function planProfessionalPriceCondition(
  mode: 'automatic' | 'selected' | 'other' | 'account', at: Date,
  depositRows: Row[], extraRows: Row[] = [], personalRow: Row = {},
) {
  const identities = new Map<string, Row>();
  const deposits = depositRows.map((row, i) => {
    const ref = 'd' + i, terms = obj(row.terms);
    const fundedTimestamp = mode === 'account' ? safeTimestamp(row.fundedAt) : '';
    identities.set(ref, { type: 'program', programType: 'deposit', depositId: row.depositId,
      programId: row.programId, name: row.programName || 'Депозит' });
    return { ref, state: ['active','expired','withdrawn'].includes(row.status) ? row.status : 'other',
      fundedDay: safeDay(row.fundedAt),
      ...(mode === 'account' ? { fundedAt: fundedTimestamp ? Date.parse(fundedTimestamp) : null } : {}),
      startDay: safeDay(terms.termStartDate),
      endDay: safeDay(terms.termEndDate), termMode: safeKind(terms.termMode),
      benefitType: safeKind(terms.benefitType), percent: num(terms.benefitValue) };
  });
  const extra = extraRows.filter(row => row && typeof row === 'object').map((row, i) => {
    const ref = 'x' + i;
    identities.set(ref, { ...row, type: text(row.type) || 'program', name: text(row.name) || 'Программа' });
    return { ref, percent: num(row.percent) };
  });
  const manualPercent = mode === 'account' ? num(personalRow.discountPercent) : 0;
  let personal;
  if (manualPercent > 0) {
    const ref = 'x' + extra.length, assignedAt = safeTimestamp(personalRow.discountAssignedAt);
    identities.set(ref, { type: 'personal', id: 'personal', name: 'Личные условия' });
    personal = { ref, percent: manualPercent, assignedAt: assignedAt ? Date.parse(assignedAt) : null };
  }
  if (!deposits.length && !extra.length && !personal) return { percent: 0, conflict: false, unavailable: false, source: null, sources: [] };
  const plan = await calculate('price-condition', { mode, visitDay: safeDay(at), today: safeDay(new Date()), deposits, extra,
    ...(personal ? { personal } : {}) });
  if (!plan || !Array.isArray(plan.candidates) || typeof plan.conflict !== 'boolean' || typeof plan.unavailable !== 'boolean' ||
    typeof plan.percent !== 'number' || !Number.isFinite(plan.percent) || plan.percent < 0 || plan.percent > 100) throw unavailable();
  const byRef = new Map<string, Row>();
  for (const candidate of plan.candidates) {
    const {ref, percent} = obj(candidate), identity = typeof ref === 'string' ? identities.get(ref) : undefined;
    if (!identity || byRef.has(ref) || typeof percent !== 'number' || !Number.isFinite(percent) || percent <= 0 || percent > 100) throw unavailable();
    byRef.set(ref, { ...identity, percent });
  }
  const source = plan.selected === null ? null : byRef.get(plan.selected);
  if (source === undefined || (source ? source.percent !== plan.percent : plan.percent !== 0)) throw unavailable();
  return { percent: plan.percent, source, sources: [...byRef.values()], conflict: plan.conflict, unavailable: plan.unavailable };
}

export async function planProfessionalDepositOpening(initialAmount: unknown, termsValue: unknown) {
  const terms = obj(termsValue);
  const plan = await calculate('deposit-opening', { initialAmount: num(initialAmount),
    benefitType: safeKind(terms.benefitType), benefitValue: num(terms.benefitValue) });
  if (!plan) throw unavailable();
  const { initialAmount: principal, principalBalance, benefitBalance, balance } = plan;
  if (![principal, principalBalance, benefitBalance, balance].every(validMoney)) throw unavailable();
  return { initialAmount: principal, principalBalance, benefitBalance, balance };
}

export async function planProfessionalDepositExpiry<T extends { terms: unknown }>(activeRows: T[], today: Date): Promise<T[]> {
  const expired: T[] = [];
  for (let offset = 0; offset < activeRows.length; offset += 500) {
    const rows = activeRows.slice(offset, offset + 500);
    const deposits = rows.map((row, i) => {
      const terms = obj(row.terms);
      return { ref: 'd' + i, state: 'active', termMode: safeKind(terms.termMode), endDay: safeDay(terms.termEndDate) };
    });
    const plan = await calculate('deposit-expiry', { today: safeDay(today), deposits });
    if (!plan || !Array.isArray(plan.expired)) throw unavailable();
    const available = new Map(rows.map((row, i) => ['d' + i, row]));
    for (const ref of plan.expired) {
      const row = typeof ref === 'string' ? available.get(ref) : undefined;
      if (!row) throw unavailable();
      expired.push(row);
      available.delete(ref);
    }
  }
  return expired;
}

export async function planProfessionalDepositFunding(
  mode: 'add' | 'correct' | 'remove', row: Row,
  { contribution = 0, previous = 0, count = 0, occurredAt }: { contribution?: number; previous?: number; count?: number; occurredAt?: Date } = {},
) {
  const terms = obj(row.terms);
  const rawMode = text(terms.amountMode);
  const plan = await calculate('deposit-funding', {
    mode, contribution, previous, count, occurredAt: occurredAt?.getTime() ?? 0, now: Date.now(),
    row: {
      initialAmount: num(row.initialAmount), principalBalance: num(row.principalBalance),
      benefitBalance: num(row.benefitBalance), balance: num(row.balance),
      state: ['active','expired','withdrawn'].includes(row.status) ? row.status : 'other',
      fundedAt: row.fundedAt instanceof Date ? row.fundedAt.getTime() : 0,
      termMode: safeKind(terms.termMode), startDay: safeDay(terms.termStartDate), endDay: safeDay(terms.termEndDate),
      amountMode: /^[a-zA-Z-]{0,24}$/.test(rawMode) ? rawMode : 'other', target: num(terms.amount),
      benefitType: safeKind(terms.benefitType), benefitValue: num(terms.benefitValue),
    },
  });
  if (!plan || !validMoney(plan.initialAmount)) throw unavailable();
  if (mode === 'add' && Object.keys(plan).length === 1) return { initialAmount: plan.initialAmount };
  const { initialAmount, principalBalance, benefitBalance, balance, status } = plan;
  if (![principalBalance, benefitBalance, balance].every(validMoney) ||
    (mode === 'add' ? status !== 'active' : status !== undefined)) throw unavailable();
  return { initialAmount, principalBalance, benefitBalance, balance, ...(status === 'active' ? { status } : {}) };
}

function safeTimestamp(value: unknown) {
  if (!value) return '';
  const date = value instanceof Date ? value : new Date(String(value));
  return Number.isFinite(date.getTime()) ? date.toISOString() : '';
}

function depositHistoryPayload(row: Row, ledger: Row[], discountOnly: boolean, explicitAllocationId = false) {
  const depositId = text(row.depositId), terms = obj(row.terms);
  const links = new Map<string,string>(), originalIds = new Map<string,string>();
  const alias = (idValue: unknown) => {
    const id = text(idValue);
    if (!id) return '';
    let ref = links.get(id);
    if (!ref) {
      ref = 'o' + links.size;
      links.set(id, ref);
      originalIds.set(ref,id);
    }
    return ref;
  };
  const same = (value: unknown) => Boolean(depositId) && text(value) === depositId;
  const redactDeposit = (value: unknown) => same(value) ? 'd0' : '';
  const allocationId = (row: Row) => (discountOnly || explicitAllocationId) ? (row.depositId ?? row.sourceId ?? row.id) : (row.depositId || row.sourceId || row.id);
  const facts = (op: Row) => obj(op.data);
  const earlier = new Set(ledger.filter(op => {
    if (op.kind !== 'payment') return false;
    const data = facts(op);
    return same(obj(data.depositDiscount).depositId) || same(obj(data.priceCondition).depositId)
      || rows(data.depositAllocations).some(a => same(allocationId(a)));
  }).map(op => text(op.operationId)).filter(Boolean));
  const participates = (op: Row) => {
    if (op.kind === 'deposit-funding' || op.kind === 'deposit-withdrawal') return op.sourceType === 'deposit' && same(op.sourceId);
    if (op.kind === 'payment' && earlier.has(text(op.operationId))) return true;
    if (op.kind === 'refund' && earlier.has(text(op.originalOperationId))) return true;
    return ['payment','refund','deposit-import-spend'].includes(op.kind) &&
      rows(facts(op).depositAllocations).some(a => same(allocationId(a)));
  };
  const operations = discountOnly && safeKind(terms.benefitType) !== 'discount' ? [] : ledger.filter(participates).map(op => {
    const data = facts(op), discount = obj(data.depositDiscount), condition = obj(data.priceCondition), settlement = obj(data.settlement);
    // Keep presence of a different deposit (d1) distinct from no assigned
    // deposit, without sending its identity or linking it to this history.
    const distinct = (value: unknown) => redactDeposit(value) || (text(value) ? 'd1' : '');
    return {
      operationId: alias(op.operationId), originalOperationId: alias(op.originalOperationId),
      sourceId: redactDeposit(op.sourceId), sourceType: op.sourceType === 'deposit' ? 'deposit' : 'other',
      kind: safeKind(op.kind), status: safeKind(op.status),
      occurredAt: safeTimestamp(op.occurredAt), createdAt: safeTimestamp(op.createdAt),
      data: {
        amount: optionalNumber(data.amount), total: optionalNumber(data.total), serviceAmount: optionalNumber(data.serviceAmount),
        depositAllocations: rows(data.depositAllocations).filter(a => same(allocationId(a))).map(a => ({ depositId:'d0', amount:num(a.amount),
          principalAmount:optionalNumber(a.principalAmount), benefitAmount:optionalNumber(a.benefitAmount) })),
        depositDiscount: { depositId: distinct(discount.depositId), netAmount: optionalNumber(discount.netAmount), benefitAmount: optionalNumber(discount.benefitAmount) },
        priceCondition: { depositId: distinct(condition.depositId), programType: safeKind(condition.programType), type: text(condition.type) ? 'present' : '' },
        settlement: { planTotal: optionalNumber(settlement.planTotal), pricePercentTotal: optionalNumber(settlement.pricePercentTotal) },
      },
    };
  });
  const wireRow = { depositId:'d0', status: safeKind(row.status), fundedDay:safeDay(row.fundedAt),
    terms:{ benefitType:safeKind(terms.benefitType), benefitValue:num(terms.benefitValue), termMode:safeKind(terms.termMode),
      termStartDate:safeDay(terms.termStartDate), termEndDate:safeDay(terms.termEndDate) },
    principalBalance:num(row.principalBalance), benefitBalance:num(row.benefitBalance), balance:num(row.balance) };
  return { wireRow, operations, originalIds };
}

export async function planProfessionalDepositHistory(row: Row, ledger: Row[], withdrawal?: { amount: number; at: Date }) {
  const depositId=text(row.depositId);
  const { wireRow, operations, originalIds }=depositHistoryPayload(row,ledger,true);
  const result = await calculate('deposit-history', {
    row:wireRow, operations, withdrawal:withdrawal ? { amount:withdrawal.amount, day:safeDay(withdrawal.at) } : null,
  });
  if (!result) throw unavailable();
  const q = obj(result.quote);
  const { refundableAmount, conditionalBenefit, conditionalWrittenOff, benefitWrittenOff, balanceBefore,
    realBalance, conditionalBenefitBalance, accountingComplete } = q;
  if (![refundableAmount, conditionalBenefit, conditionalWrittenOff, benefitWrittenOff, balanceBefore].every(validMoney) ||
    ![realBalance,conditionalBenefitBalance].every(value=>value === null || validMoney(value)) ||
    typeof accountingComplete !== 'boolean') throw unavailable();
  const projection = result.projection === null ? null : obj(result.projection);
  const decode = (value:unknown) => {
    if (!Array.isArray(value)) throw unavailable();
    const decoded = new Map<string,Row>();
    for (const pair of value) {
      const id = Array.isArray(pair) && pair.length === 2 ? originalIds.get(pair[0]) : undefined;
      if (!id || decoded.has(id) || !pair[1] || typeof pair[1] !== 'object') throw unavailable();
      const entry = obj(pair[1]);
      decoded.set(id, { ...entry, ...(entry.depositId === 'd0' ? { depositId } : {}) });
    }
    return decoded;
  };
  return {
    quote: { refundableAmount, conditionalBenefit, conditionalWrittenOff, benefitWrittenOff, balanceBefore,
      realBalance, conditionalBenefitBalance, accountingComplete },
    projection: projection && { complete: projection.complete === true, entries: decode(projection.entries), balances: decode(projection.balances) },
  };
}

export async function mapProfessionalDepositPlans<T, R>(rows: T[], read: (row: T) => Promise<R>): Promise<R[]> {
  const result: R[] = [];
  for (let offset = 0; offset < rows.length; offset += 6) {
    result.push(...await Promise.all(rows.slice(offset, offset + 6).map(read)));
  }
  return result;
}

export async function planProfessionalAccountFields(input: Row) {
  const plan = await calculate('personal-account', {
    mode: input.mode,
    ...(input.direction ? { direction:input.direction } : {}),
    amount: num(input.amount), balance: num(input.balance), chargeTotal: num(input.chargeTotal),
    spendLimitPercent: input.spendLimitPercent === '' ? null : optionalNumber(input.spendLimitPercent),
    outstandingAmount: num(input.outstandingAmount), originalAmount: num(input.originalAmount),
    enforceSpendLimit: input.enforceSpendLimit === true, hasDebt: input.hasDebt === true,
  });
  const moneyKeys: Record<string,string[]> = {
    movement:['amount','balanceAfter'], availability:['balance','spendLimitPercent','maxSpend'],
    'record-debt':['outstandingAmount','originalAmount'], 'repay-debt':['outstandingAmount'],
  };
  if (!plan || !moneyKeys[input.mode]?.every(key => validMoney(plan[key]))) throw unavailable();
  if (input.mode === 'record-debt' && typeof plan.skip !== 'boolean') throw unavailable();
  if (['record-debt','repay-debt'].includes(input.mode) && typeof plan.closed !== 'boolean') throw unavailable();
  return plan;
}

export async function planProfessionalSettlementExecution(input: Row) {
  const rawTiming = text(input.timing);
  const plan = await calculate('settlement-execution', {
    timing: /^[a-z-]{0,20}$/.test(rawTiming) ? rawTiming : 'invalid',
    occurredAt: input.occurredAt instanceof Date ? input.occurredAt.getTime() : Date.now(),
    now: Date.now(), visitStart: input.visitStart instanceof Date ? input.visitStart.getTime() : null,
    visitDay: safeDay(input.visitDay), record: input.record === true, recordUnavailable: input.recordUnavailable === true,
    finalizeDebt: input.finalizeDebt === true, containsProducts: input.containsProducts === true,
    conditionalDepositBenefit: input.conditionalDepositBenefit === true, requirePositivePlan: input.requirePositivePlan === true,
    tips: num(input.tips), depositAllocated: num(input.depositAllocated), personalAccountAmount: num(input.personalAccountAmount),
    planTotal: num(input.planTotal), paid: num(input.paid), serviceAmount: num(input.serviceAmount),
    balance: num(input.balance), spendLimitPercent: optionalNumber(input.spendLimitPercent), alreadyUsed: num(input.alreadyUsed),
  });
  if (!plan || !validMoney(plan.remainingDue) || typeof plan.fullyPaid !== 'boolean' ||
    typeof plan.prepayment !== 'boolean' || typeof plan.historicalRecordPayment !== 'boolean') throw unavailable();
  return { remainingDue:plan.remainingDue, fullyPaid:plan.fullyPaid, prepayment:plan.prepayment, historicalRecordPayment:plan.historicalRecordPayment };
}

export async function planProfessionalPersonalRefund(original: unknown, restored: unknown, requested: unknown) {
  const plan = await calculate('personal-refund', { original:num(original), restored:num(restored), requested:optionalNumber(requested) });
  if (!plan || !validMoney(plan.amount) || plan.amount <= 0) throw unavailable();
  return plan.amount;
}

export async function planProfessionalOperationChange(input: Row) {
  const plan = await calculate('operation-change',{
    mode:input.mode, kind:safeKind(input.kind), status:safeKind(input.status), source:safeKind(input.source),
    related:input.related === true, depositLinked:input.depositLinked === true, wholeGroup:input.wholeGroup === true,
    groupPresent:input.groupPresent === true, prepayment:input.prepayment === true,
    planTotal:num(input.planTotal), otherPaid:num(input.otherPaid), serviceAmount:num(input.serviceAmount), tips:num(input.tips),
    occurredAt:input.occurredAt instanceof Date ? input.occurredAt.getTime() : 0, now:Date.now(),
  });
  if (!plan) throw unavailable();
  if (input.mode === 'cancel') {
    if (![plan.noop,plan.includeGroup,plan.includeRefunds].every(value=>typeof value === 'boolean')) throw unavailable();
  } else if (plan.accepted !== true || input.mode === 'payment-correction' && typeof plan.prepayment !== 'boolean') throw unavailable();
  return plan;
}

export async function planProfessionalReverseEntries<T extends { direction: string }>(source: T[]) {
  if (!source.length) return [];
  const entries = source.map((row,i)=>({ ref:'l'+i, direction:['IN','OUT'].includes(row.direction)?row.direction:'other' }));
  const plan=await calculate('operation-change',{mode:'reverse-entries',entries});
  if (!plan || !Array.isArray(plan.entries) || plan.entries.length!==entries.length) throw unavailable();
  const byRef = new Map(entries.map(({ref},i)=>[ref,source[i]]));
  return plan.entries.map(value=>{
    const row=obj(value);
    const original=typeof row.ref==='string'?byRef.get(row.ref):undefined;
    if (!original || !['IN','OUT'].includes(row.direction) || row.economicType!=='REVERSAL') throw unavailable();
    byRef.delete(row.ref);
    return { original, direction:row.direction as 'IN'|'OUT', economicType:'REVERSAL' };
  });
}

export async function planProfessionalCanonicalSettlement(value: unknown, pricePercent: number) {
  const identities = new Map<string,{ sourceType:string; sourceId:string; name:string }>();
  const items = rows(obj(value).items).map((row, i) => {
    const ref = 'i' + i, sourceType = text(row.sourceType) || 'procedure';
    identities.set(ref, { sourceType, sourceId:text(row.sourceId ?? row.id), name:text(row.name) });
    return { ref, kind:['procedure','product'].includes(sourceType) ? sourceType : 'other',
      price:num(row.price ?? row.cost),
      correctionMode:['percent','money','none'].includes(text(row.correctionMode)) ? text(row.correctionMode) : 'none',
      correctionPercent:num(row.correctionPercent), correctionMoney:num(row.correctionMoney) };
  });
  const result = await calculate('canonical-settlement', { items, pricePercent });
  return decodeProfessionalSettlement(result,identities,items.length);
}

function decodeProfessionalSettlement(result: Row | null, identities: Map<string,{sourceType:string;sourceId:string;name:string}>, count: number) {
  if (!result || !Array.isArray(result.items) || result.items.length !== count) throw unavailable();
  const stored = result.items.map(value => {
    const item = obj(value), identity = identities.get(item.ref);
    if (!identity || ![item.price,item.correctionMoney,item.correctedPrice,item.pricePercentMoney,item.planAmount].every(validMoney) ||
      ![item.pricePercent,item.correctionPercent].every(v=>typeof v==='number' && Number.isFinite(v) && v>=0 && v<=100) ||
      !['percent','money','none'].includes(item.correctionMode)) throw unavailable();
    identities.delete(item.ref);
    return { ...identity, price:item.price, correctionMode:item.correctionMode, correctionPercent:item.correctionPercent,
      correctionMoney:item.correctionMoney, correctedPrice:item.correctedPrice, pricePercent:item.pricePercent,
      pricePercentMoney:item.pricePercentMoney, planAmount:item.planAmount };
  });
  const { serviceTotal, correctionTotal, pricePercentTotal, planTotal } = result;
  if (![serviceTotal,correctionTotal,pricePercentTotal,planTotal].every(validMoney) ||
    !(result.pricePercent === null || typeof result.pricePercent === 'number' && Number.isFinite(result.pricePercent) &&
      result.pricePercent >= 0 && result.pricePercent <= 100)) throw unavailable();
  return { items:stored, serviceTotal, correctionTotal, pricePercentTotal, planTotal, pricePercent:result.pricePercent };
}

export async function planProfessionalManualFinance(lines: Row[], input: Row) {
  const identities = new Map<string,{ walletId:string; walletName:string }>();
  const aliases = new Map<string,string>();
  const alias = (wallet: Row) => {
    const walletId=text(wallet.walletId);
    if (!walletId) return '';
    let ref=aliases.get(walletId);
    if (!ref) {
      ref='w'+aliases.size;
      aliases.set(walletId,ref);
      identities.set(ref,{ walletId,walletName:text(wallet.walletName) });
    }
    return ref;
  };
  const defaultWallet = input.allocations == null ? alias(input) : '';
  const allocations = input.allocations == null ? null : rows(input.allocations).map(row=>{
    const amount=Number(row.amount);
    return { ref:alias(row), amount:Number.isFinite(amount) ? amount : null };
  });
  const result = await calculate('manual-finance',{
    lines:lines.map((row,i)=>({ ref:'i'+i, quantity:num(row.quantity ?? 1), unitPrice:num(row.unitPrice) })),
    allocations, defaultWallet,
  });
  if (!result || !validMoney(result.total) || !Array.isArray(result.documents)) throw unavailable();
  const documents=result.documents.map(value=>{
    const doc=obj(value);
    const wallet=typeof doc.ref==='string'?identities.get(doc.ref):undefined;
    if (!wallet || !validMoney(doc.total) || !Array.isArray(doc.lines)) throw unavailable();
    identities.delete(doc.ref);
    const parts=doc.lines.map(value=>{
      const row=obj(value);
      const original=Number.isInteger(row.positionIndex)&&row.ref==='i'+row.positionIndex ? lines[row.positionIndex] : undefined;
      if (!original || typeof row.quantity!=='number' || !Number.isFinite(row.quantity) || row.quantity<=0 ||
        ![row.unitPrice,row.total,row.positionTotal].every(validMoney) || typeof row.partial!=='boolean') throw unavailable();
      return { lineName:text(original.lineName), quantity:row.quantity, unitPrice:row.unitPrice, total:row.total,
        articleId:text(original.articleId), positionIndex:row.positionIndex, positionTotal:row.positionTotal, partial:row.partial };
    });
    return { ...wallet, total:doc.total, lines:parts };
  });
  return { documents, total:result.total };
}

export async function planProfessionalSpecialFinance(input: Row) {
  const role = text(input.role);
  const plan=await calculate('special-finance',{
    kind:safeKind(input.kind), amount:num(input.amount), correction:input.correction===true,
    fromPresent:input.fromPresent===true, toPresent:input.toPresent===true, sameWallet:input.sameWallet===true,
    walletPresent:input.walletPresent===true, role:['raise','external','self'].includes(role) ? role : null,
  });
  if (!plan || plan.kind !== safeKind(input.kind) || !validMoney(plan.amount) || plan.amount <= 0 ||
    typeof plan.systemKey !== 'string' || !/^[A-Z_]{1,60}$/.test(plan.systemKey)) throw unavailable();
  if (plan.kind === 'transfer') {
    if (!Array.isArray(plan.entries) || plan.entries.length!==2 ||
      new Set(plan.entries.map(row=>obj(row).side)).size!==2 || plan.entries.some(row=>
        !['from','to'].includes(obj(row).side) || !['IN','OUT'].includes(obj(row).direction) ||
        obj(row).economicType!=='TRANSFER' || !['transfer-out','transfer-in'].includes(obj(row).component))) throw unavailable();
  } else if (!['loan','investment'].includes(plan.entityType) || !['IN','OUT'].includes(plan.direction) ||
    plan.economicType!==plan.systemKey) throw unavailable();
  return plan;
}

export async function planProfessionalDepositNet(row: Row, ledger: Row[], at: Date, charge = 0) {
  const {wireRow,operations}=depositHistoryPayload(row,ledger,false);
  const result=await calculate('deposit-net-replay',{row:wireRow,operations,at:safeTimestamp(at),charge});
  if (!result || ![result.available,result.remaining,result.remainingPrincipal,result.remainingBenefit].every(validMoney)) throw unavailable();
  const a=result.allocation;
  if (a !== null && (!a || ![a.amount,a.principalAmount,a.benefitAmount].every(validMoney))) throw unavailable();
  return { available:result.available, remaining:result.remaining, remainingPrincipal:result.remainingPrincipal,
    remainingBenefit:result.remainingBenefit, allocation:a };
}

export async function planProfessionalDepositActivity(mode: 'consume'|'restore'|'reconsume', row: Row, request: Row, input: {
  occurredAt: Date; eligibilityAt?: Date; historical?: boolean; withdrawalPresent?: boolean; operations?: Row[];
}) {
  const {wireRow,operations}=depositHistoryPayload(row,input.operations||[],false);
  let result;
  try {
    result=await calculate('deposit-activity',{
      mode,row:wireRow,operations,eligibilityDay:safeDay(input.eligibilityAt??input.occurredAt),
      paymentDay:safeDay(input.occurredAt),today:safeDay(new Date()),historical:input.historical===true,
      withdrawalPresent:input.withdrawalPresent===true,
      allocation:{amount:num(request.amount),principalAmount:num(request.principalAmount),benefitAmount:num(request.benefitAmount)},
    });
  } catch (error) {
    if (error instanceof BadRequestException) {
      const label=text(row.programName)||'Депозит';
      if(error.message==='Депозит недоступен для оплаты')throw new BadRequestException(`Депозит «${label}» недоступен для оплаты`);
      if(error.message==='На депозите недостаточно средств')throw new BadRequestException(`На депозите «${label}» недостаточно средств`);
    }
    throw error;
  }
  if (!result) throw unavailable();
  let patch: { principalBalance:number; benefitBalance:number; balance:number; status:string } | null=null;
  if (result.patch !== null) {
    const { principalBalance,benefitBalance,balance,status }=obj(result.patch);
    if (![principalBalance,benefitBalance,balance].every(validMoney)||!['active','closed'].includes(status)) throw unavailable();
    patch={principalBalance,benefitBalance,balance,status};
  }
  const allocation=obj(result.allocation);
  if(mode==='consume'&&(![allocation.amount,allocation.principalAmount,allocation.benefitAmount].every(validMoney)||
    typeof result.historicalOnly !== 'boolean'|| !result.historicalOnly && !validMoney(result.available))) throw unavailable();
  return { patch, allocation, historicalOnly:result.historicalOnly===true, available:result.available };
}

export async function planProfessionalCashComponents(allocations: Row[], serviceAmount: number, tips: number) {
  const identities=new Map<string,{walletId:string;walletName:string}>();
  const result=await calculate('cash-components',{
    allocations:allocations.map((row,i)=>{
      const ref='w'+i, walletId=text(row.walletId);
      identities.set(ref,{walletId,walletName:text(row.walletName)});
      return {walletId:ref, amount:num(row.amount), systemCash:walletId==='cash'};
    }), serviceAmount,tips,
  });
  if(!result||!Array.isArray(result.entries))throw unavailable();
  return result.entries.map(value=>{
    const row=obj(value), wallet=identities.get(row.walletId);
    if(!wallet||!validMoney(row.amount)||row.amount<=0||!['service','tips'].includes(row.component))throw unavailable();
    return {...wallet,amount:row.amount,component:row.component};
  });
}

export async function requestProfessionalPositionPlan(intent:'position-movements'|'position-deposit-details', facts:unknown) {
  const plan=await calculate(intent,facts);
  if(!plan)throw unavailable();
  return plan;
}

export async function planProfessionalRepricedSettlement(mode:'calculate'|'reprice', value:unknown, pricePercent:unknown, previous?:unknown) {
  const identities=new Map<string,{sourceType:string;sourceId:string;name:string}>();
  const sourceIds=new Map<string,string>(),types=new Map<string,string>();
  const aliasId=(value:string)=>{
    if(!value)return '';
    let alias=sourceIds.get(value);
    if(!alias){alias='m'+sourceIds.size;sourceIds.set(value,alias);}
    return alias;
  };
  const aliasType=(value:string)=>{
    if(['procedure','product'].includes(value))return value;
    let alias=types.get(value);
    if(!alias){alias='t'+types.size;types.set(value,alias);}
    return alias;
  };
  const encode=(row:Row,i:number,store:boolean)=>{
    const sourceType=String(row.sourceType||'procedure'),sourceId=String(row.sourceId||row.id||''),ref='i'+i;
    if(store)identities.set(ref,{sourceType,sourceId,name:String(row.name||'')});
    return {ref,kind:aliasType(sourceType),matchId:aliasId(sourceId),
      price:optionalNumber(row.price),cost:optionalNumber(row.cost),pricePercent:optionalNumber(row.pricePercent),
      correctionMode:['none','money','percent'].includes(text(row.correctionMode))?text(row.correctionMode):'',
      correctionMoney:optionalNumber(row.correctionMoney),correctionPercent:optionalNumber(row.correctionPercent)};
  };
  const items=rows(value).map((row,i)=>encode(row,i,true)),old=obj(previous);
  const oldFacts=Array.isArray(old.items)&&Number.isFinite(Number(old.planTotal))?{
    pricePercent:optionalNumber(old.pricePercent), planTotal:num(old.planTotal),
    items:rows(old.items).map((row,i)=>encode(row,i,false)),
  }:null;
  const result=await calculate('reprice-settlement',{mode,items,pricePercent:optionalNumber(pricePercent),previous:oldFacts});
  return decodeProfessionalSettlement(result,identities,items.length);
}


export async function planProfessionalStoredSettlement(value: unknown) {
  const snapshot = obj(value);
  const items = rows(snapshot.items);
  if (!items.length) return { items:[], serviceTotal:0, correctionTotal:0, pricePercentTotal:0, planTotal:0, pricePercent:null };
  const identities = new Map<string,{sourceType:string;sourceId:string;name:string}>();
  const facts = items.map((item, index) => {
    const ref = 'i' + index;
    identities.set(ref, { sourceType:text(item.sourceType)||'procedure', sourceId:text(item.sourceId??item.id), name:text(item.name) });
    return { ref, price:optionalNumber(item.price), cost:optionalNumber(item.cost),
      correctionMode:['none','money','percent'].includes(text(item.correctionMode)) ? text(item.correctionMode) : '',
      correctionPercent:optionalNumber(item.correctionPercent), correctionMoney:optionalNumber(item.correctionMoney),
      correctedPrice:optionalNumber(item.correctedPrice), pricePercent:optionalNumber(item.pricePercent),
      pricePercentMoney:optionalNumber(item.pricePercentMoney), planAmount:optionalNumber(item.planAmount) };
  });
  const result = await calculate('stored-settlement',{ pricePercent:optionalNumber(snapshot.pricePercent),items:facts });
  return decodeProfessionalSettlement(result,identities,items.length);
}


export async function planProfessionalImportedFinance(input: {
  mode:'payment'|'refund'; total:unknown; tips:unknown; fromDeposit?:boolean; allocations?:Row[]; payment?:Row; priorRefunds?:Row[];
}) {
  const identities=new Map<string,{walletId:string;walletName:string}>();
  const allocations=(input.allocations||[]).map((row,i)=>{
    const ref='w'+i;
    identities.set(ref,{walletId:text(row.walletId),walletName:text(row.walletName)});
    return {walletId:ref,amount:num(row.amount)};
  });
  const fact=(row:Row)=>({serviceAmount:num(row.serviceAmount),tips:num(row.tips)});
  const sourceTotal=input.mode==='payment'?Number(input.total):num(input.total);
  const plan=await calculate('imported-finance',{mode:input.mode,total:Number.isFinite(sourceTotal)?sourceTotal:null,
    tips:num(input.tips),fromDeposit:input.fromDeposit===true,allocations,
    ...(input.payment?{payment:fact(input.payment),priorRefunds:(input.priorRefunds||[]).map(fact)}:{})});
  if(!plan||typeof plan.total!=='number'||!Number.isFinite(plan.total)||plan.total<=0||
    !validMoney(plan.tips)||!validMoney(plan.serviceAmount)||!Array.isArray(plan.entries))throw unavailable();
  const entries=plan.entries.map(value=>{
    const row=obj(value), wallet=identities.get(row.walletId);
    if(!wallet||!validMoney(row.amount)||row.amount<=0||!['service','tips'].includes(row.component))throw unavailable();
    return {...wallet,amount:row.amount,component:row.component};
  });
  return {total:plan.total,tips:plan.tips,serviceAmount:plan.serviceAmount,entries};
}


export async function requestProfessionalArticlePlan(facts:unknown) {
  const plan=await calculate('article-classification',facts);
  if(!plan)throw unavailable();
  return plan;
}


export async function planProfessionalDepositDisplay(row:Row,ledger:Row[],quote:Row,asOf:Date|null) {
  const {wireRow,operations,originalIds}=depositHistoryPayload(row,ledger,false,true);
  const terms=obj(row.terms);
  const plan=await calculate('deposit-display',{row:wireRow,operations,presentDay:safeDay(new Date()),
    asOf:safeTimestamp(asOf),fundedAt:safeTimestamp(row.fundedAt),nominal:num(terms.amount),amountMode:safeKind(terms.amountMode),
    refundableAmount:num(quote.refundableAmount),accountingComplete:quote.accountingComplete===true});
  if(!plan||!Array.isArray(plan.history)||!validMoney(plan.discountPercent)||plan.discountPercent>100||
    !validMoney(plan.refundableAmount)||typeof plan.canRefund!=='boolean'||(asOf&&!validMoney(plan.availableAt)))throw unavailable();
  const seen=new Set<string>();
  const history=plan.history.map(value=>{
    const row=obj(value), operationId=originalIds.get(row.ref);
    const kind=text(row.kind),key=operationId+':'+kind;
    if(!operationId||seen.has(key)||!['deposit-funding','deposit-benefit','deposit-withdrawal','deposit-import-spend','payment','refund'].includes(kind)||
      !['IN','OUT'].includes(row.direction)||![row.amount,row.principalAfter,row.benefitAfter,row.balanceAfter,row.fundedTotal].every(validMoney)||
      (row.dueToFund!==null&&!validMoney(row.dueToFund)))throw unavailable();
    seen.add(key);
    return {operationId,kind,amount:row.amount,direction:row.direction,principalAfter:row.principalAfter,
      benefitAfter:row.benefitAfter,balanceAfter:row.balanceAfter,fundedTotal:row.fundedTotal,dueToFund:row.dueToFund};
  });
  return {history,discountPercent:plan.discountPercent,refundableAmount:plan.refundableAmount,
    canRefund:plan.canRefund,availableAt:plan.availableAt};
}

export async function planProfessionalExcelDepositRules(mode:'term'|'funding',row:Row,date:Date,toAdd=0) {
  const terms=obj(row.terms);
  const plan=await calculate('deposit-excel-policy',{mode,status:safeKind(row.status),day:safeDay(date),
    terms:{benefitType:safeKind(terms.benefitType),benefitValue:num(terms.benefitValue),termMode:safeKind(terms.termMode),
      termStartDate:safeDay(terms.termStartDate),termEndDate:safeDay(terms.termEndDate)},
    initialAmount:num(row.initialAmount),toAdd,nominal:num(terms.amount),amountMode:safeKind(terms.amountMode)});
  if(!plan||!validMoney(plan.initialAmount))throw unavailable();
  return {initialAmount:plan.initialAmount};
}

export async function planProfessionalReceiptDestinations(amount: number, businessDay: string, eligible: boolean, programmes: Row[]) {
  const sources = programmes.map((row,index) => {
    const terms = obj(row.data), ref = 'd'+index;
    return { ref,
      status: (!text(terms.status) || terms.status === 'active') && !terms.archivedAt && terms.enabled !== false && !terms.depositId && !terms.person && !terms.personKey && text(terms.name) ? 'active' : 'other',
      termMode: safeKind(terms.termMode), termStartDate: safeDay(terms.termStartDate),
      termEndDate: safeDay(terms.termEndDate), amountMode: safeKind(terms.amountMode),
      amount: num(terms.amount),
    };
  });
  const result = await calculate('receipt-destinations',{amount,businessDay,eligible,programs:sources});
  if (!result || typeof result.personalAccount !== 'boolean' || !Array.isArray(result.programRefs)) throw unavailable();
  const byRef = new Map(sources.map((source,index)=>[source.ref,index]));
  if (new Set(result.programRefs).size !== result.programRefs.length ||
      result.programRefs.some((ref: unknown)=>typeof ref !== 'string'||!byRef.has(ref)) ||
      (!eligible && (result.personalAccount||result.programRefs.length))) throw unavailable();
  return { personalAccount:result.personalAccount, indexes:result.programRefs.map((ref: string)=>byRef.get(ref)!) as number[] };
}
