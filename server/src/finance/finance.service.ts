import { assertCorrectedRecordSettlement } from '../record/record-procedure-correction';
import {serializableTransaction} from './serializable-transaction';
import { planProfessionalCashComponents,
  mapProfessionalDepositPlans, planProfessionalDepositHistory, planProfessionalOperationChange,
  planProfessionalReceiptDestinations, planProfessionalDepositOpening,
  planProfessionalPaymentFunding, planProfessionalPaymentRefund, planProfessionalReverseEntries, planProfessionalManualFinance,
  planProfessionalSpecialFinance, planProfessionalRepricedSettlement, planProfessionalStoredSettlement,
  planProfessionalDepositDiscountPayment, planProfessionalDepositDiscountRefund, planProfessionalImportedFinance,planProfessionalSettlementExecution,
} from './professional-payment-plan';
import { captureOwnedState, restoreOwnedState, TransferState } from '../data-transfer/restore-state';
import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import { PrismaService } from '../prisma.service';
import { SaasAccessService } from '../saas-access/saas-access.service';
import {
  closeDepositForRefund,
  consumeDepositAllocations,
  createDepositInstance,
  depositBenefitMode,
  expireDepositInstances,
  depositBenefitRate,
  paymentDepositDiscountId,
  restoreDepositAllocations,
  reconsumeDepositAllocations,
} from '../loyalty/deposit-state';
import { applyPersonalAccountMovement, syncPersonalAccountDebt } from '../loyalty/personal-account-state';
import { zonedDateTimeParts } from '../../../core/time/zone.js';
import { resolvePersonPricePercent } from '../loyalty/price-condition';
import { articleIdentityForRoute, planArticleSnapshot, planManualArticle, RETIRED_SYSTEM_ARTICLE_KEYS } from './article-catalog';
import { planProfessionalPositionMovements,planProfessionalDepositPositionDetails } from './professional-position-plan';

type JsonObject = Record<string, any>;
type Db = PrismaService | Prisma.TransactionClient;

function objectValue(value: unknown): JsonObject {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as JsonObject : {};
}

function arrayValue(value: unknown): any[] {
  return Array.isArray(value) ? value : [];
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

function isRetryableTransactionError(error: unknown) {
  const code = text(objectValue(error).code);
  return code === 'P2034' || code === '40001';
}

async function validSettlement(value: unknown) {
  const settlement = await planProfessionalStoredSettlement(value);
  return settlement.items.length > 0 ? settlement : null;
}

function allocationsValue(value: unknown) {
  return arrayValue(value)
    .map((entry) => {
      const row = objectValue(entry);
      return {
        walletId: text(row.walletId),
        walletName: text(row.walletName),
        amount: money(row.amount),
      };
    })
    .filter((entry) => entry.walletId && entry.amount > 0);
}

function depositAllocationsValue(value: unknown) {
  return arrayValue(value)
    .map((entry) => {
      const row = objectValue(entry);
      return {
        depositId: text(row.depositId ?? row.sourceId ?? row.id),
        name: text(row.name ?? row.label),
        amount: money(row.amount),
        principalAmount: row.principalAmount == null ? Math.max(0, money(money(row.amount) - money(row.benefitAmount))) : money(row.principalAmount),
        benefitAmount: row.benefitAmount == null ? Math.max(0, money(money(row.amount) - money(row.principalAmount == null ? row.amount : row.principalAmount))) : money(row.benefitAmount),
      };
    })
    .filter((entry) => entry.depositId && entry.amount > 0);
}

function personKey(value: unknown) {
  const person = objectValue(value);
  return text(person.key ?? person.personKey ?? person.id);
}

const DEFAULT_FINANCE_ARTICLES = [
  { articleId: 'system-income', parentArticleId: '', name: 'Доходы', direction: 'IN', economicType: 'GROUP', systemKey: 'INCOME_ROOT', position: 10 },
  { articleId: 'system-service-revenue', parentArticleId: 'system-income', name: 'Услуги', direction: 'IN', economicType: 'OPERATING_REVENUE', systemKey: 'SERVICE_REVENUE', position: 20 },
  { articleId: 'system-product-revenue', parentArticleId: 'system-income', name: 'Продажа товаров', direction: 'IN', economicType: 'PRODUCT_REVENUE', systemKey: 'PRODUCT_REVENUE', position: 30 },
  { articleId: 'system-other-income', parentArticleId: 'system-income', name: 'Прочие доходы', direction: 'IN', economicType: 'OPERATING_REVENUE', systemKey: 'OTHER_INCOME', position: 40 },
  { articleId: 'system-tips', parentArticleId: 'system-income', name: 'Чаевые', direction: 'IN', economicType: 'TIPS', systemKey: 'TIPS', position: 50 },
  { articleId: 'system-loan-received', parentArticleId: 'system-income', name: 'Займ', direction: 'IN', economicType: 'LOAN_RECEIVED', systemKey: 'LOAN_RECEIVED', position: 60 },
  { articleId: 'system-investment-received', parentArticleId: 'system-income', name: 'Инвестиции', direction: 'IN', economicType: 'INVESTMENT_RECEIVED', systemKey: 'INVESTMENT_RECEIVED', position: 70 },
  { articleId: 'system-investment-capital-return', parentArticleId: 'system-income', name: 'Возврат капитала', direction: 'IN', economicType: 'INVESTMENT_CAPITAL_RETURN', systemKey: 'INVESTMENT_CAPITAL_RETURN', position: 72 },
  { articleId: 'system-investment-income', parentArticleId: 'system-income', name: 'Доход инвестиции', direction: 'IN', economicType: 'INVESTMENT_INCOME', systemKey: 'INVESTMENT_INCOME', position: 74 },
  { articleId: 'system-deposit-received', parentArticleId: 'system-income', name: 'Пополнение депозита', direction: 'IN', economicType: 'DEPOSIT_RECEIVED', systemKey: 'DEPOSIT_RECEIVED', position: 76 },
  { articleId: 'system-personal-account-funding', parentArticleId: 'system-income', name: 'Пополнение личного счёта', direction: 'IN', economicType: 'PERSONAL_ACCOUNT_LIABILITY_IN', systemKey: 'PERSONAL_ACCOUNT_LIABILITY_IN', position: 78 },
  { articleId: 'system-expense', parentArticleId: '', name: 'Расходы', direction: 'OUT', economicType: 'GROUP', systemKey: 'EXPENSE_ROOT', position: 100 },
  { articleId: 'system-materials', parentArticleId: 'system-expense', name: 'Материалы', direction: 'OUT', economicType: 'OPERATING_EXPENSE', systemKey: 'MATERIALS', position: 110 },
  { articleId: 'system-rent', parentArticleId: 'system-expense', name: 'Аренда', direction: 'OUT', economicType: 'OPERATING_EXPENSE', systemKey: 'RENT', position: 120 },
  { articleId: 'system-tax', parentArticleId: 'system-expense', name: 'Налог', direction: 'OUT', economicType: 'TAX', systemKey: 'TAX', position: 130 },
  { articleId: 'system-other-expense', parentArticleId: 'system-expense', name: 'Прочие расходы', direction: 'OUT', economicType: 'OPERATING_EXPENSE', systemKey: 'OTHER_EXPENSE', position: 140 },
  { articleId: 'system-refund', parentArticleId: 'system-expense', name: 'Возврат', direction: 'OUT', economicType: 'REFUND', systemKey: 'REFUND', position: 150 },
  { articleId: 'system-loan-repayment', parentArticleId: 'system-expense', name: 'Возврат займа', direction: 'OUT', economicType: 'LOAN_REPAYMENT', systemKey: 'LOAN_REPAYMENT', position: 160 },
  { articleId: 'system-investment-return', parentArticleId: 'system-expense', name: 'Возврат инвестиций', direction: 'OUT', economicType: 'INVESTMENT_RETURN', systemKey: 'INVESTMENT_RETURN', position: 170 },
  { articleId: 'system-investment-contribution', parentArticleId: 'system-expense', name: 'Вложение', direction: 'OUT', economicType: 'INVESTMENT_CONTRIBUTION', systemKey: 'INVESTMENT_CONTRIBUTION', position: 172 },
  { articleId: 'system-investment-expense', parentArticleId: 'system-expense', name: 'Расход инвестиции', direction: 'OUT', economicType: 'INVESTMENT_EXPENSE', systemKey: 'INVESTMENT_EXPENSE', position: 174 },
  { articleId: 'system-investment-income-payment', parentArticleId: 'system-expense', name: 'Выплата дохода инвестору', direction: 'OUT', economicType: 'INVESTMENT_INCOME_PAYMENT', systemKey: 'INVESTMENT_INCOME_PAYMENT', position: 176 },
  { articleId: 'system-deposit-return', parentArticleId: 'system-expense', name: 'Возврат депозита', direction: 'OUT', economicType: 'DEPOSIT_RETURN', systemKey: 'DEPOSIT_RETURN', position: 178 },
  { articleId: 'system-personal-account-withdrawal', parentArticleId: 'system-expense', name: 'Возврат с личного счёта', direction: 'OUT', economicType: 'PERSONAL_ACCOUNT_LIABILITY_OUT', systemKey: 'PERSONAL_ACCOUNT_LIABILITY_OUT', position: 180 },
  { articleId: 'system-deposit-spend', parentArticleId: '', name: 'Списание с депозита', direction: 'TRANSFER', economicType: 'DEPOSIT_SPEND', systemKey: 'DEPOSIT_SPEND', position: 203 },
  { articleId: 'system-deposit-payment-refund', parentArticleId: '', name: 'Возврат на депозит', direction: 'TRANSFER', economicType: 'DEPOSIT_PAYMENT_REFUND', systemKey: 'DEPOSIT_PAYMENT_REFUND', position: 204 },
  { articleId: 'system-deposit-benefit-granted', parentArticleId: '', name: 'Предоставление выгоды по депозиту', direction: 'TRANSFER', economicType: 'DEPOSIT_BENEFIT_GRANTED', systemKey: 'DEPOSIT_BENEFIT_GRANTED', position: 201 },
  { articleId: 'system-deposit-benefit-reversed', parentArticleId: '', name: 'Аннулирование выгоды по депозиту', direction: 'TRANSFER', economicType: 'DEPOSIT_BENEFIT_REVERSED', systemKey: 'DEPOSIT_BENEFIT_REVERSED', position: 202 },
  { articleId: 'system-transfer', parentArticleId: '', name: 'Перевод между кошельками', direction: 'TRANSFER', economicType: 'TRANSFER', systemKey: 'TRANSFER', position: 200 },
] as const;

const ARTICLE_DIRECTIONS = new Set(['IN', 'OUT', 'TRANSFER']);
const ARTICLE_ECONOMIC_TYPES = new Set([
  'GROUP', 'OPERATING_REVENUE', 'PRODUCT_REVENUE', 'OPERATING_EXPENSE', 'TAX', 'TIPS', 'REFUND',
  'LOAN_RECEIVED', 'LOAN_REPAYMENT', 'INVESTMENT_RECEIVED', 'INVESTMENT_RETURN', 'INVESTMENT_CONTRIBUTION',
  'INVESTMENT_CAPITAL_RETURN', 'INVESTMENT_INCOME', 'INVESTMENT_EXPENSE', 'INVESTMENT_INCOME_PAYMENT', 'TRANSFER',
  'DEPOSIT_RECEIVED', 'DEPOSIT_RETURN', 'PERSONAL_ACCOUNT_LIABILITY_IN', 'PERSONAL_ACCOUNT_LIABILITY_OUT',
]);


@Injectable()
export class FinanceService {
  transferState(tx: Prisma.TransactionClient, tenantId: string) { return captureOwnedState(tx, tenantId, ['FinanceArticle', 'FinanceSettlement', 'FinanceOperation', 'FinanceLedgerEntry', 'LoyaltyDepositInstance']); }
  restoreTransfer(tx: Prisma.TransactionClient, tenantId: string, before: TransferState, after: TransferState, checkOnly = false) { return restoreOwnedState(tx,tenantId,['FinanceArticle', 'FinanceSettlement', 'FinanceOperation', 'FinanceLedgerEntry', 'LoyaltyDepositInstance'],before,after,checkOnly); }

  async finishHistoricalDeposits(tx:Prisma.TransactionClient,tenantId:string,ids:string[]){for(const id of ids)await expireDepositInstances(tx,tenantId,id);}

  async importArticle(tenantId:string,input:JsonObject,targetId:string,tx:Prisma.TransactionClient) {
    const name=text(input.article);const direction=input.articleDirection==='Доход'?'IN':input.articleDirection==='Расход'?'OUT':text(input.articleDirection);
    if(!name || !['IN','OUT'].includes(direction))throw new BadRequestException('Укажите название и направление статьи');
    const rows=await tx.financeArticle.findMany({where:{tenantId,name,archivedAt:null}});
    if(!targetId && rows.length>1)throw new BadRequestException('Не удалось однозначно определить статью');
    const id=targetId || rows[0]?.articleId || randomUUID();
    const current=await tx.financeArticle.findUnique({where:{tenantId_articleId:{tenantId,articleId:id}}});
    if(current && (current.name!==name || current.direction!==direction))throw new BadRequestException('Статья конфликтует с сохранённой');
    const types:JsonObject={'Услуги':'OPERATING_REVENUE','Товары':'PRODUCT_REVENUE','Чаевые':'TIPS','Прочий доход':'OPERATING_REVENUE','Операционные расходы':'OPERATING_EXPENSE'};
    const economicType=types[text(input.articleEconomicType)]||text(input.articleEconomicType);
    if(!ARTICLE_ECONOMIC_TYPES.has(economicType)||economicType==='GROUP')throw new BadRequestException('Уточните тип статьи');
    if(!current)await tx.financeArticle.create({data:{tenantId,articleId:id,name,direction,economicType}});
    return id;
  }
  async resolveHistoricalDeposit(tenantId:string,input:JsonObject,tx:Prisma.TransactionClient) {
    const rows=await tx.loyaltyDepositInstance.findMany({where:{tenantId,personKey:text(input.personKey),programName:text(input.deposit || input.program)}});
    if(rows.length!==1)throw new BadRequestException('Не удалось однозначно определить депозит');return rows[0];
  }
  async importDeposit(tenantId:string,input:JsonObject,targetId:string,tx:Prisma.TransactionClient) {
    const id=targetId || randomUUID();const amount=money(input.depositAmount);const occurredAt=requiredOccurredAt(input.occurredAt);
    if(amount<=0 || !input.person?.key || !input.walletId)throw new BadRequestException('Укажите человека, кошелёк и сумму операции депозита');
    if(input.depositAction==='Возврат') {
      if(targetId && await tx.financeOperation.findUnique({where:{tenantId_operationId:{tenantId,operationId:id}}}))throw new BadRequestException('Возврат уже выполнен. Есть зависимые данные.');
      const deposit=await this.resolveHistoricalDeposit(tenantId,{...input,personKey:input.person.key},tx);
      const closed = await closeDepositForRefund(tx,tenantId,deposit.depositId,amount,occurredAt);
      await this.createOperationWithEntries(tx,tenantId,{operationId:id,kind:'deposit-withdrawal',source:{type:'deposit',id:deposit.depositId},occurredAt,data:{depositId:deposit.depositId,programName:deposit.programName,person:input.person,amount,total:amount,benefitWrittenOff:closed.benefitWrittenOff,conditionalBenefitWrittenOff:closed.conditionalWrittenOff,balanceBefore:closed.balanceBefore,benefitArticleId:'system-deposit-benefit-reversed',benefitArticleName:'Аннулирование выгоды по депозиту',benefitWriteOffReason:closed.conditionalWrittenOff>0?'Досрочное расторжение депозитного договора до расходования внесённых средств':'',walletId:input.walletId,walletName:input.walletName},entries:[{walletId:input.walletId,walletName:input.walletName,direction:'OUT',economicType:'DEPOSIT_RETURN',amount,component:'deposit-withdrawal'}]});return id;
    }
    if(input.depositAction!=='Пополнение')throw new BadRequestException('Уточните операцию депозита');
    const programs=await this.depositProgramsWith(tx,tenantId);const found=programs.filter(p=>text(p.name)===text(input.program || input.deposit));
    if(found.length!==1)throw new BadRequestException('Не удалось однозначно определить программу депозита');
    const program=found[0];
    if(targetId && await tx.loyaltyDepositInstance.findUnique({where:{tenantId_depositId:{tenantId,depositId:id}}}))throw new BadRequestException('Депозит уже создан. Есть зависимые данные.');
    await createDepositInstance(tx,tenantId,{depositId:id,programId:program.id,programName:program.name,person:input.person,terms:clone(program),amount,occurredAt,fundingOperationId:id});
    await this.createOperationWithEntries(tx,tenantId,{operationId:id,kind:'deposit-funding',source:{type:'deposit',id},occurredAt,data:{depositId:id,programId:program.id,programName:program.name,person:input.person,amount,total:amount,walletId:input.walletId,walletName:input.walletName,terms:clone(program)},entries:[{walletId:input.walletId,walletName:input.walletName,direction:'IN',economicType:'DEPOSIT_RECEIVED',amount,component:'deposit-funding'}]});return id;
  }
  // Historical wallet refunds stay inside the same Finance transaction as
  // their source payment. Deposit-funded refunds belong to Deposits Excel.
  async cancelImportedFinanceOperation(tenantId:string,operationId:string,when:unknown,tx:Prisma.TransactionClient){
    const current=await tx.financeOperation.findUnique({
      where:{tenantId_operationId:{tenantId,operationId}},
    });
    if(!current)throw new BadRequestException('Операция для отмены не найдена');
    if(current.status==='cancelled')return;
    if(['deposit-funding','deposit-withdrawal'].includes(current.kind)
      || depositAllocationsValue(objectValue(current.data).depositAllocations).length)
      throw new BadRequestException('Отмену депозита выполните в разделе «Депозиты»');
    const occurredAt=requiredOccurredAt(when);
    if(occurredAt.getTime()<current.occurredAt.getTime())
      throw new BadRequestException('Дата отмены не может быть раньше исходной операции');
    await this.createReversalFor(tx,tenantId,operationId,'Отменено в исходной истории',occurredAt);
    await tx.financeOperation.update({where:{id:current.id},data:{status:'cancelled'}});
  }

  async importHistoricalRefund(tenantId:string,input:JsonObject,targetId:string,tx:Prisma.TransactionClient){
    const originalId=text(input.originalPayment);
    if(!originalId)throw new BadRequestException('Для возврата укажите исходную оплату');
    const payment=await tx.financeOperation.findUnique({
      where:{tenantId_operationId:{tenantId,operationId:originalId}},
    });
    if(!payment||payment.kind!=='payment'||payment.status==='cancelled')
      throw new BadRequestException('Исходная оплата не найдена или отменена');
    const paid=objectValue(payment.data);
    if(depositAllocationsValue(paid.depositAllocations).length)
      throw new BadRequestException('Возврат депозита загрузите в разделе «Депозиты»');
    const prior=await tx.financeOperation.findMany({
      where:{tenantId,kind:'refund',status:'completed',originalOperationId:originalId},
    });
    const { total:amount,tips,serviceAmount }=await planProfessionalImportedFinance({
      mode:'refund',total:input.financeAmount,tips:input.tips,payment:paid,
      priorRefunds:prior.map(row=>objectValue(row.data)),
    });
    const wallet=await this.resolveTransferredWallet(tenantId,input,tx);
    const occurredAt=requiredOccurredAt(input.occurredAt);
    if(targetId)throw new BadRequestException('Изменение связанного возврата выполняется через ДДС');
    const id=randomUUID();
    await this.createOperationWithEntries(tx,tenantId,{
      operationId:id,kind:'refund',source:{type:payment.sourceType,id:payment.sourceId},
      originalOperationId:payment.operationId,occurredAt,
      data:{
        workplace:text(paid.workplace),person:clone(objectValue(paid.person)),
        walletId:wallet.id,walletName:wallet.name,total:amount,
        cashTotal:amount,cashServiceAmount:serviceAmount,
        serviceAmount,tips,depositAllocations:[],reason:text(input.note),settlement:clone(objectValue(paid.settlement)),
      },
      entries:[
        ...(serviceAmount>0?[{walletId:wallet.id,walletName:wallet.name,amount:serviceAmount,
          component:'service',direction:'OUT',economicType:'SERVICE_REFUND'}]:[]),
        ...(tips>0?[{walletId:wallet.id,walletName:wallet.name,amount:tips,
          component:'tips',direction:'OUT',economicType:'TIPS_REFUND'}]:[]),
      ],
    });
    return id;
  }

  async importFinancialOperation(tenantId:string,input:JsonObject,targetId:string,tx:Prisma.TransactionClient) {
    if(text(input.financeKind)==='Возврат оплаты')
      return this.importHistoricalRefund(tenantId,input,targetId,tx);
    const operationId=targetId || randomUUID();const amount=money(input.financeAmount);const occurredAt=requiredOccurredAt(input.occurredAt);
    if(amount<=0)throw new BadRequestException('Укажите сумму финансовой операции');
    if(!text(input.walletId))throw new BadRequestException('Укажите кошелёк финансовой операции');
    const names:JsonObject={'Получение займа':'loan-received','Возврат займа':'loan-repayment','Получение инвестиций':'investment-received','Возврат инвестиций':'investment-return','Вклад в инвестицию':'investment-contribution','Возврат капитала':'investment-capital-return','Доход инвестиции':'investment-income','Расход инвестиции':'investment-expense','Выплата дохода инвестору':'investment-income-payment'};
    const kind=names[text(input.financeKind)]||text(input.financeKind);let entries:JsonObject[]=[];let data:JsonObject={...input,total:amount};
    if(kind==='Перевод') {
      const to=await this.resolveTransferredWallet(tenantId,{wallet:input.toWallet},tx);
      if(to.id===input.walletId)throw new BadRequestException('Для перевода нужны разные кошельки');
      entries=[{walletId:input.walletId,direction:'OUT',economicType:'TRANSFER',amount},{walletId:to.id,direction:'IN',economicType:'TRANSFER',amount}];
      data={...data,fromWalletId:input.walletId,toWalletId:to.id};
    } else if(['Доход','Расход'].includes(kind)) {
      await this.ensureDefaultArticles(tenantId,tx);
      const articles=await tx.financeArticle.findMany({where:{tenantId,name:text(input.article),archivedAt:null}});
      if(articles.length!==1)throw new BadRequestException('Не удалось однозначно определить статью');
      const direction=kind==='Доход'?'IN':'OUT';if(articles[0].direction!==direction || articles[0].economicType==='GROUP')throw new BadRequestException('Статья не соответствует операции');
      entries=[{walletId:input.walletId,walletName:input.walletName,direction,economicType:articles[0].economicType,articleId:articles[0].articleId,articleName:articles[0].name,amount}];
    } else {
      const definition=await planProfessionalSpecialFinance({kind,amount,walletPresent:Boolean(input.walletId)});
      if(definition.kind==='transfer')throw new BadRequestException('Уточните вид финансовой операции');
      const state=await tx.businessAuxiliaryState.findUnique({where:{tenantId}});const entities=arrayValue(objectValue(state?.data)[definition.entityType==='loan'?'loans':'investments']);
      const found=entities.filter(p=>text(p.name)===text(input.loan || input.investment));if(found.length!==1)throw new BadRequestException('Не удалось однозначно определить займ или инвестицию');
      if(definition.entityType==='investment'){
        const role=text(found[0].investmentTerms?.role)||'raise';
        if(!['raise','external','self'].includes(role))throw new BadRequestException('Операция не соответствует роли инвестиции');
        await planProfessionalSpecialFinance({kind,amount,role,walletPresent:true});
        await this.assertInvestmentRoleAllowed(tenantId,role);
      }
      data={...data,financeEntityType:definition.entityType,financeEntityId:found[0].id,financeEntityName:found[0].name};
      entries=[{walletId:input.walletId,walletName:input.walletName,direction:definition.direction,economicType:definition.economicType,amount}];
    }
    const current=await tx.financeOperation.findUnique({where:{tenantId_operationId:{tenantId,operationId}}});
    if(current)await this.replaceOperationWithEntries(tx,tenantId,current,occurredAt,data,entries);
    else await this.createOperationWithEntries(tx,tenantId,{operationId,kind:kind==='Перевод'?'transfer':kind==='Доход'?'manual-income':kind==='Расход'?'manual-expense':kind,source:{type:kind==='Доход'||kind==='Расход'?'manual':'finance',id:operationId},occurredAt,data,entries});
    return operationId;
  }

  constructor(
    private readonly prisma: PrismaService,
    private readonly access: SaasAccessService,
  ) {}

  calculateSettlement(items: JsonObject[], pricePercent: unknown = 0) {
    return planProfessionalRepricedSettlement('calculate',items,pricePercent);
  }

  repriceSettlement(items: JsonObject[], current: unknown, pricePercent: unknown = 0) {
    return planProfessionalRepricedSettlement('reprice',items,pricePercent,current);
  }

  private async serializable<T>(work: (tx: Prisma.TransactionClient) => Promise<T>, timeout?: number) {
    let lastError: unknown = null;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        return await this.prisma.$transaction(work, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable, ...(timeout ? { timeout } : {}) });
      } catch (error) {
        lastError = error;
        if (!isRetryableTransactionError(error) || attempt === 2) throw error;
      }
    }
    throw lastError;
  }

  private async saveSettlementWith(db: Db, tenantId: string, sourceType: string, sourceId: string, value: unknown) {
    const settlement = await validSettlement(value);
    if (!settlement) throw new BadRequestException('Расчёт не содержит суммы');
    return this.persistVerifiedSettlement(db,tenantId,sourceType,sourceId,settlement);
  }

  private async persistVerifiedSettlement<T extends JsonObject>(db: Db, tenantId: string, sourceType: string, sourceId: string, settlement: T) {
    const type = text(sourceType);
    const id = text(sourceId);
    if (!type || !id) throw new BadRequestException('У расчёта отсутствует источник');
    await db.financeSettlement.upsert({
      where: { tenantId_sourceType_sourceId: { tenantId, sourceType: type, sourceId: id } },
      create: { tenantId, sourceType: type, sourceId: id, data: json(settlement) },
      update: { data: json(settlement) },
    });
    return settlement;
  }

  // Record-write owner prepares the authoritative snapshot before opening
  // its transaction, then persists it with the Record/stock/history facts.
  // Never perform an independent settlement write after a Record commits.
  async prepareRecordSettlement(value: unknown) {
    const settlement = await validSettlement(value);
    if (!settlement) throw new BadRequestException('Расчёт не содержит суммы');
    return settlement;
  }

  async persistPreparedRecordSettlement(tx: Prisma.TransactionClient, tenantId: string, recordId: string, settlement: JsonObject) {
    return this.persistVerifiedSettlement(tx, tenantId, 'record', recordId, settlement);
  }

  async upsertSettlement(tenantId: string, sourceType: string, sourceId: string, value: unknown) {
    return this.saveSettlementWith(this.prisma, tenantId, sourceType, sourceId, value);
  }

  async settlementForSource(tenantId: string, sourceType: string, sourceId: string, fallback: unknown = null) {
    const type = text(sourceType);
    const id = text(sourceId);
    const row = await this.prisma.financeSettlement.findUnique({ where: { tenantId_sourceType_sourceId: { tenantId, sourceType: type, sourceId: id } } });
    if (row) return planProfessionalStoredSettlement(row.data);
    if (type === 'record') {
      const recordRow = await this.prisma.record.findUnique({ where: { tenantId_recordId: { tenantId, recordId: id } } });
      const record = objectValue(recordRow?.data);
      if (record.historicalTransfer && (!arrayValue(record.procedures).length || arrayValue(record.procedures).some(item => item.cost == null || item.cost === ''))) return null;
    }
    const settlement = await validSettlement(fallback);
    if (!settlement) return null;
    return this.persistVerifiedSettlement(this.prisma, tenantId, type, id, settlement);
  }

  async saveSettlement(tenantId: string, sourceType: string, sourceId: string, value: unknown) {
    const settlement = await validSettlement(value);
    if (!settlement) throw new BadRequestException('Расчёт не содержит суммы');
    const type = text(sourceType);
    const id = text(sourceId);
    if (!type || !id) throw new BadRequestException('У расчёта отсутствует источник');
    await this.serializable(async (tx) => {
      let performedRecord: JsonObject | undefined;
      if (type === 'record') {
        await tx.$queryRaw`SELECT id FROM "BusinessRecord" WHERE "tenantId"=${tenantId} AND "recordId"=${id} FOR UPDATE`;
        const record = await tx.record.findUnique({ where: { tenantId_recordId: { tenantId, recordId: id } } });
        assertCorrectedRecordSettlement(record?.data, settlement);
        if (record) {
          const fact = objectValue(record.data);
          const events = await tx.recordEvent.findMany({ where: { tenantId, recordId: id }, orderBy: [{ position: 'asc' }, { createdAt: 'asc' }] });
          let arrived = text(fact.historicalVisit) === 'Пришёл', cancelled = ['Отменил','Удалена'].includes(text(fact.historicalAction));
          for (const entry of events) {
            const event = text(objectValue(entry.data).type);
            if (event === 'arrived' || event === 'completed') arrived = true;
            if (event === 'no-show' || event === 'attendance-cleared') arrived = false;
            if (event === 'cancelled') cancelled = true;
          }
          if (arrived && !cancelled) performedRecord = fact;
        }
      }
      const paid = Math.max(0, await this.serviceNet(tx, tenantId, type, id));
      // Record price correction is an obligation change, not a money movement.
      // A lower total is a real overpayment; non-Record sources retain the old guard.
      if (type !== 'record' && money(settlement.planTotal) + 0.009 < paid) throw new BadRequestException('Расчёт нельзя уменьшить ниже уже оплаченной суммы. Сначала выполните возврат или отмените ошибочную оплату.');
      await this.persistVerifiedSettlement(tx, tenantId, type, id, settlement);
      if (type === 'record') await this.reconcileExistingOperationDebt(tx, tenantId, type, id, new Date(), performedRecord);
    });
    return this.snapshot(tenantId);
  }

  private async serviceNet(db: Db, tenantId: string, sourceType: string, sourceId: string, excludeOperationId = '') {
    const rows = await db.financeOperation.findMany({
      where: {
        tenantId,
        sourceType,
        sourceId,
        status: 'completed',
        kind: { in: ['payment', 'refund'] },
        ...(excludeOperationId ? { operationId: { not: excludeOperationId } } : {}),
      },
      select: { kind: true, data: true },
    });
    return money(rows.reduce((sum, row) => {
      const amount = money(objectValue(row.data).serviceAmount);
      return sum + (row.kind === 'refund' ? -amount : amount);
    }, 0));
  }

  private async depositProgramsWith(db: Db, tenantId: string) {
    const rows = await db.loyaltyDepositProgram.findMany({
      where: { tenantId },
      orderBy: [{ createdAt: 'asc' }, { programId: 'asc' }],
    });
    return rows.map((row) => clone(objectValue(row.data)));
  }

  private async depositProgramWith(db: Db, tenantId: string, programId: string) {
    const id = text(programId);
    const program = (await this.depositProgramsWith(db, tenantId)).find((item) => text(item.id) === id && !text(item.archivedAt));
    if (!program) throw new BadRequestException('Депозитная программа не найдена');
    if (!['active', ''].includes(text(program.status))) throw new BadRequestException('Депозитная программа сейчас недоступна для оформления');
    return program;
  }

  private async canonicalDepositWith(db: Db, tenantId: string, depositId: string) {
    const id = text(depositId);
    const row = await db.loyaltyDepositInstance.findUnique({
      where: { tenantId_depositId: { tenantId, depositId: id } },
    });
    if (!row) throw new BadRequestException('Депозит не найден или отменён');
    return {
      depositId: row.depositId,
      programId: row.programId,
      programName: row.programName,
      personKey: row.personKey,
      person: clone(objectValue(row.person)),
      terms: clone(objectValue(row.terms)),
      fundedAmount: money(row.initialAmount),
      principalBalance: money(row.principalBalance),
      benefitBalance: money(row.benefitBalance),
      balance: money(row.balance),
      status: text(row.status),
      fundedAt: row.fundedAt.toISOString(),
      fundingOperationId: row.fundingOperationId,
    };
  }

  async listDeposits(tenantId: string, personId = '') {
    const key = text(personId);
    const rows = await this.prisma.loyaltyDepositInstance.findMany({
      where: { tenantId, ...(key ? { personKey: key } : {}) },
      orderBy: [{ fundedAt: 'desc' }, { createdAt: 'desc' }],
    });
    const operations = await this.prisma.financeOperation.findMany({ where: { tenantId, status: 'completed', kind: { in: ['deposit-funding','deposit-withdrawal','deposit-import-spend','payment', 'refund'] } } });
    return mapProfessionalDepositPlans(rows, async (row) => {
      const { quote } = await planProfessionalDepositHistory(row, operations);
      return {
      depositId: row.depositId,
      programId: row.programId,
      programName: row.programName,
      person: clone(objectValue(row.person)),
      fundedAmount: money(row.initialAmount),
      principalBalance: money(row.principalBalance),
      benefitBalance: money(row.benefitBalance),
      refundableAmount: row.status === 'active' && quote.accountingComplete ? quote.refundableAmount : 0,
      realBalance:quote.realBalance,conditionalBenefitBalance:quote.conditionalBenefitBalance,
      conditionalBenefit:quote.conditionalBenefit,conditionalWrittenOff:quote.conditionalWrittenOff,accountingComplete:quote.accountingComplete,
      balance: money(row.balance),
      terms: clone(objectValue(row.terms)),
      status: row.status,
      fundedAt: row.fundedAt.toISOString(),
      fundingOperationId: row.fundingOperationId,
    }; });
  }

  private async paymentCreditCapabilities(tenantId: string) {
    const [personal, deposit] = await Promise.all([
      this.access.resolveCapability(tenantId, 'loyalty.personal_account.access'),
      this.access.resolveCapability(tenantId, 'loyalty.deposit.access'),
    ]);
    return { personal: personal.enabled === true, deposit: deposit.enabled === true };
  }

  private async paymentCreditOptions(
    db: Db, tenantId: string, operationId: string,
    caps: { personal: boolean; deposit: boolean }, now: Date,
  ) {
    const operation = await db.financeOperation.findUnique({
      where: { tenantId_operationId: { tenantId, operationId } }, include: { ledgerEntries: true },
    });
    const data = objectValue(operation?.data);
    const person = objectValue(data.person);
    const ownerKey = personKey(person);
    const amount = money(data.serviceAmount);
    if (!operation || operation.kind !== 'payment' || operation.sourceType !== 'record'
      || operation.status !== 'completed' || operation.origin !== 'application' || data.receiptCredit
      || data.paymentTiming !== 'prepayment' || data.historicalBackfill === true
      || operation.walletResolution !== 'resolved' || !ownerKey || amount <= 0
      || money(data.tips) || money(data.personalAccountAmount) || depositAllocationsValue(data.depositAllocations).length) return null;
    const entries = operation.ledgerEntries;
    if (!entries.length || entries.some(entry =>
      entry.tenantId !== tenantId || entry.sourceType !== 'record' || entry.sourceId !== operation.sourceId
      || !text(entry.walletId) || entry.direction !== 'IN' || entry.economicType !== 'SERVICE_PREPAYMENT'
      || objectValue(entry.data).component !== 'service' || money(entry.amount) <= 0
      || entry.occurredAt.getTime() !== operation.occurredAt.getTime())
      || entries.reduce((sum, entry) => sum + Math.round(money(entry.amount) * 100), 0) !== Math.round(amount * 100)) return null;

    const [record, linked, events, customer] = await Promise.all([
      db.record.findUnique({ where: { tenantId_recordId: { tenantId, recordId: operation.sourceId } } }),
      db.financeOperation.findFirst({ where: { tenantId, originalOperationId: operationId }, select: { id: true } }),
      db.recordEvent.findMany({ where: { tenantId, recordId: operation.sourceId }, select: { data: true } }),
      db.person.findUnique({ where: { tenantId_key: { tenantId, key: ownerKey } }, select: { key: true } }),
    ]);
    const booking = objectValue(record?.data);
    if (!record || !customer || linked || personKey(booking.person) !== ownerKey
      || ['Отменил','Удалена'].includes(text(booking.historicalAction))
      || events.some(event => ['cancelled','completed'].includes(text(objectValue(event.data).type)))) return null;

    const workplaceId = text(booking.workplaceId);
    const workplace = workplaceId ? await db.workplace.findUnique({
      where: { tenantId_key: { tenantId, key: workplaceId } }, select: { timeZone: true },
    }) : null;
    const businessDay = zonedDateTimeParts(now, workplace?.timeZone).date;
    const programRows = caps.deposit ? await db.loyaltyDepositProgram.findMany({
      where: { tenantId }, orderBy: [{ createdAt: 'asc' }, { programId: 'asc' }],
    }) : [];
    const candidates = programRows.map(row => ({ id: row.programId, terms: objectValue(row.data) }))
      .filter(({ id, terms }) => Boolean(id && text(terms.name) && text(terms.id) === id
        && !text(terms.depositId) && !text(terms.personKey) && !terms.person && !text(terms.archivedAt)));
    const pending = candidates.length ? await db.loyaltyDepositInstance.findMany({
      where: { tenantId, personKey: ownerKey, status: 'pending', programId: { in: candidates.map(row => row.id) } },
      orderBy: { depositId: 'asc' },
    }) : [];
    const inputTerms = candidates.map(row => row.terms);
    const pendingIndexes = new Map<string, number>();
    for (const row of pending) {
      pendingIndexes.set(row.depositId, inputTerms.length);
      const terms = objectValue(row.terms);
      inputTerms.push({ ...terms, status: 'active' });
    }
    const plan = caps.personal || inputTerms.length
      ? await planProfessionalReceiptDestinations(amount, businessDay, inputTerms)
      : { personalAccount: false, indexes: new Set<number>() };
    const targets = new Map<string, { label: string; handler: 'personal-account' | 'deposit'; programId?: string;
      terms?: JsonObject; pendingId?: string }>();
    if (caps.personal && plan.personalAccount)
      targets.set('personal-account', { label: 'Личный счёт', handler: 'personal-account' });
    candidates.forEach((candidate, index) => {
      if (!plan.indexes.has(index)) return;
      const matches = pending.filter(row => row.programId === candidate.id);
      if (matches.length > 1) return; // Cannot infer which existing assignment the receipt belongs to.
      const [assignment] = matches;
      if (assignment) {
        const assignmentIndex = pendingIndexes.get(assignment.depositId);
        if (assignmentIndex == null || !plan.indexes.has(assignmentIndex) || text(assignment.fundingOperationId)
          || [assignment.initialAmount, assignment.principalBalance, assignment.benefitBalance, assignment.balance].some(value => money(value) > 0)) return;
      }
      targets.set('program:deposit:'+encodeURIComponent(candidate.id), {
        label: text(candidate.terms.name), handler: 'deposit', programId: candidate.id,
        terms: assignment ? objectValue(assignment.terms) : candidate.terms,
        ...(assignment ? { pendingId: assignment.depositId } : {}),
      });
    });
    return { operation, entries, data, person: { ...person, key: ownerKey }, ownerKey, amount, targets };
  }

  async listPaymentCreditTargets(tenantId: string, operationId: string) {
    const id = text(operationId);
    const caps = await this.paymentCreditCapabilities(tenantId);
    const context = await this.paymentCreditOptions(this.prisma, tenantId, id, caps, new Date());
    return { operationId: id, targets: Array.from(context?.targets || []).map(([value, target]) => ({ value, label: target.label })) };
  }

  async reassignPaymentCredit(tenantId: string, operationId: string, body: unknown) {
    const id = text(operationId);
    const input = objectValue(body);
    const destination = text(input.destination);
    const requestId = text(input.requestId);
    if (!destination || destination.length > 256 || !/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(requestId))
      throw new BadRequestException('Укажите назначение платежа');
    const caps = await this.paymentCreditCapabilities(tenantId);

    return this.serializable(async tx => {
      // Match the Record → Finance lock order used when posting a visit payment.
      const before = await tx.financeOperation.findUnique({
        where: { tenantId_operationId: { tenantId, operationId: id } },
        select: { sourceType: true, sourceId: true },
      });
      if (!before) throw new NotFoundException('Платёж не найден');
      if (before.sourceType === 'record') {
        await tx.$queryRaw`SELECT id FROM "BusinessRecord" WHERE "tenantId"=${tenantId} AND "recordId"=${before.sourceId} FOR UPDATE`;
      }
      await tx.$queryRaw`SELECT id FROM "FinanceOperation" WHERE "tenantId"=${tenantId} AND "operationId"=${id} FOR UPDATE`;
      const latest = await tx.financeOperation.findUnique({
        where: { tenantId_operationId: { tenantId, operationId: id } }, select: { data: true },
      });
      if (!latest) throw new NotFoundException('Платёж не найден');
      const prior = objectValue(objectValue(latest.data).receiptCredit);
      if (prior.requestId) {
        if (prior.requestId === requestId && prior.destination === destination)
          return { operationId: id, destination, amount: money(prior.amount) };
        throw new ConflictException('Назначение платежа уже изменено');
      }
      const now = new Date();
      const context = await this.paymentCreditOptions(tx, tenantId, id, caps, now);
      const target = context?.targets.get(destination);
      if (!context || !target) throw new ConflictException('Платёж или программа больше недоступны');

      const { operation, entries, data, person, ownerKey, amount } = context;
      const alloc = entries.map(entry => ({ walletId: entry.walletId, walletName: text(objectValue(entry.data).walletName), amount: money(entry.amount) }));
      const receiptCredit = { requestId, destination, amount, recordId: operation.sourceId, changedAt: now.toISOString() };
      const wallet = alloc.length === 1 ? { walletId: alloc[0].walletId, walletName: alloc[0].walletName } : {};
      let sourceType: string, sourceId: string, kind: string, economicType: string, nextData: JsonObject;
      if (target.handler === 'deposit') {
        const programId = target.programId!;
        const terms = target.terms!;
        const depositId = target.pendingId || randomUUID();
        const incomingPercent = depositBenefitMode(terms) === 'discount' ? depositBenefitRate(terms) : 0;
        await resolvePersonPricePercent(tx, tenantId, person, now, incomingPercent > 0 ? [{
          type: 'program', programType: 'deposit', programId, name: target.label, percent: incomingPercent,
        }] : []);
        if (target.pendingId) {
          const opening = await planProfessionalDepositOpening(amount, terms);
          const changed = await tx.loyaltyDepositInstance.updateMany({
            where: { tenantId, depositId, personKey: ownerKey, programId, status: 'pending', fundingOperationId: '' },
            data: { ...opening, status: 'active', fundedAt: operation.occurredAt, fundingOperationId: id },
          });
          if (changed.count !== 1) throw new ConflictException('Назначенный депозит уже изменён');
        } else {
          await createDepositInstance(tx, tenantId, {
            depositId, programId, programName: target.label, person, terms, amount,
            occurredAt: operation.occurredAt, fundingOperationId: id,
          });
        }
        sourceType = 'deposit'; sourceId = depositId; kind = 'deposit-funding'; economicType = 'DEPOSIT_RECEIVED';
        nextData = { depositId, programId, programName: target.label, terms, person };
      } else {
        const movement = await applyPersonalAccountMovement(tx, {
          eventId: `personal-account:${tenantId}:${id}`, tenantId, personKey: ownerKey,
          kind: 'funding', direction: 'IN', amount, sourceType: 'finance-operation', sourceId: id,
          occurredAt: operation.occurredAt, data: { ...wallet, allocations: alloc, receiptCredit },
        });
        sourceType = 'personal-account'; sourceId = text((movement as JsonObject).personKey) || ownerKey;
        kind = 'personal-account-funding'; economicType = 'PERSONAL_ACCOUNT_LIABILITY_IN';
        nextData = { personKey: sourceId, person };
      }
      const article = DEFAULT_FINANCE_ARTICLES.find(row => row.systemKey === economicType);
      // Reclassify the one existing receipt and its exact incoming wallet rows. Do not book a second inflow.
      await tx.financeOperation.update({
        where: { id: operation.id },
        data: { kind, sourceType, sourceId, linkedRecordId: operation.sourceId,
          data: json({ ...nextData, ...wallet, allocations: alloc, amount, total: amount,
            workplace: text(data.workplace), receiptCredit }) },
      });
      for (const entry of entries) {
        await tx.financeLedgerEntry.update({
          where: { id: entry.id },
          data: { sourceType, sourceId, economicType, data: json({ ...objectValue(entry.data), component: kind,
            articleId: article?.articleId || '', articleName: article?.name || '', lineName: target.label }) },
        });
      }
      return { operationId: id, destination, amount };
    }, 12000);
  }

  async recordDepositFunding(tenantId: string, body: unknown) {
    const input = objectValue(body);
    const programId = text(input.programId);
    const person = clone(objectValue(input.person));
    const ownerKey = personKey(person);
    const amount = money(input.amount);
    const walletId = text(input.walletId);
    const walletName = text(input.walletName);
    if (!programId) throw new BadRequestException('Выберите депозитную программу');
    if (!ownerKey) throw new BadRequestException('Выберите человека');
    if (amount <= 0) throw new BadRequestException('Введите сумму депозита');
    if (!walletId) throw new BadRequestException('Выберите кошелёк, куда приняты деньги');
    const occurredAt = requiredOccurredAt(input.occurredAt);
    const depositId = randomUUID();

    await this.serializable(async (tx) => {
      const program = await this.depositProgramWith(tx, tenantId, programId);
      const incomingPercent = depositBenefitMode(program) === 'discount' ? depositBenefitRate(program) : 0;
      await resolvePersonPricePercent(tx, tenantId, person, occurredAt, incomingPercent > 0 ? [{
        type: 'program', programType: 'deposit', programId, name: text(program.name) || 'Депозит', percent: incomingPercent,
      }] : []);
      await createDepositInstance(tx, tenantId, {
        depositId,
        programId,
        programName: text(program.name) || 'Депозит',
        person,
        terms: clone(program),
        amount,
        occurredAt,
        fundingOperationId: depositId,
      });
      await this.createOperationWithEntries(tx, tenantId, {
        operationId: depositId,
        kind: 'deposit-funding',
        source: { type: 'deposit', id: depositId },
        occurredAt,
        data: {
          depositId,
          programId,
          programName: text(program.name) || 'Депозит',
          person,
          amount,
          total: amount,
          walletId,
          walletName,
          terms: clone(program),
        },
        entries: [{
          walletId,
          walletName,
          direction: 'IN',
          economicType: 'DEPOSIT_RECEIVED',
          amount,
          component: 'deposit-funding',
          lineName: text(program.name) || 'Депозит',
          note: ownerKey,
        }],
      });
    });
    return this.canonicalDepositWith(this.prisma, tenantId, depositId);
  }

  async recordDepositWithdrawal(tenantId: string, depositId: string, body: unknown) {
    const id = text(depositId);
    const input = objectValue(body);
    const amount = money(input.amount);
    const walletId = text(input.walletId);
    const walletName = text(input.walletName);
    const occurredAt = requiredOccurredAt(input.occurredAt);
    if (!id) throw new BadRequestException('Депозит не найден');
    if (amount <= 0) throw new BadRequestException('Введите сумму возврата');
    if (!walletId) throw new BadRequestException('Выберите кошелёк возврата');
    const operationId = randomUUID();

    await this.serializable(async (tx) => {
      const deposit = await this.canonicalDepositWith(tx, tenantId, id);
      const closed = await closeDepositForRefund(tx, tenantId, id, amount, occurredAt);
      await this.createOperationWithEntries(tx, tenantId, {
        operationId,
        kind: 'deposit-withdrawal',
        source: { type: 'deposit', id },
        occurredAt,
        data: {
          depositId: id,
          programId: deposit.programId,
          programName: deposit.programName,
          person: deposit.person,
          amount,
          total: amount,
          benefitWrittenOff: closed.benefitWrittenOff,
          conditionalBenefitWrittenOff: closed.conditionalWrittenOff,
          balanceBefore: closed.balanceBefore,
          benefitArticleId: 'system-deposit-benefit-reversed',
          benefitArticleName: 'Аннулирование выгоды по депозиту',
          benefitWriteOffReason: closed.conditionalWrittenOff>0?'Досрочное расторжение депозитного договора до расходования внесённых средств':'',
          walletId,
          walletName,
          reason: text(input.reason),
        },
        entries: [{
          walletId,
          walletName,
          direction: 'OUT',
          economicType: 'DEPOSIT_RETURN',
          amount,
          component: 'deposit-withdrawal',
          lineName: deposit.programName || 'Депозит',
          note: text(input.reason),
        }],
      });
    });
    return this.canonicalDepositWith(this.prisma, tenantId, id);
  }

  private async financeEntity(tenantId: string, type: string, id: string) {
    const entityType = text(type);
    const entityId = text(id);
    if (!['loan', 'investment'].includes(entityType) || !entityId) throw new BadRequestException('Выберите финансовую сущность');
    const row = await this.prisma.businessAuxiliaryState.findUnique({ where: { tenantId } });
    const data = objectValue(row?.data);
    const values = entityType === 'loan' ? arrayValue(data.loans) : arrayValue(data.investments);
    const entity = values.map((value) => objectValue(value)).find((value) => text(value.id) === entityId && !text(value.deletedAt));
    if (!entity) throw new BadRequestException(entityType === 'loan' ? 'Займ не найден' : 'Инвестиция не найдена');
    const investmentTerms = objectValue(entity.investmentTerms);
    const investmentRole = ['self', 'raise', 'external'].includes(text(investmentTerms.role)) ? text(investmentTerms.role) : 'raise';
    return { type: entityType, id: entityId, name: text(entity.name), role: entityType === 'investment' ? investmentRole : '' };
  }

  private async assertInvestmentRoleAllowed(tenantId: string, roleValue: string) {
    const role = text(roleValue);
    const capabilityKey = role === 'self' ? 'finance.investment.self.access' : role === 'external' ? 'finance.investment.external.access' : 'finance.investment.raise.access';
    const capability = await this.access.resolveCapability(tenantId, capabilityKey);
    if (capability.enabled !== true) throw new ForbiddenException('Этот режим инвестиций недоступен');
  }

  async recordSettlementPaymentState(tenantId: string, recordId: string, settlement: JsonObject | null, db: Db = this.prisma) {
    const paid = Math.max(0, await this.serviceNet(db, tenantId, 'record', text(recordId)));
    if (!settlement) return { state: 'unknown', paid, due: null };
    const total = money(settlement?.planTotal);
    const due = Math.max(0, money(total - paid));
    return { state: due <= 0.009 ? 'paid' : paid > 0.009 ? 'partial' : 'unpaid', paid, due };
  }

  // Persist position links in the same transaction, not as new ledger rows.
  async savePositionMovementsInTx(db: Db,tenantId:string,operation:{id:string;operationId:string;kind:string;sourceType:string;sourceId:string}) {
    if(!['payment','refund'].includes(operation.kind))return;
    const rows=await db.financeOperation.findMany({where:{tenantId,sourceType:operation.sourceType,sourceId:operation.sourceId,kind:{in:['payment','refund']}},include:{ledgerEntries:true}});
    const movements=(await planProfessionalPositionMovements(rows,rows.flatMap(row=>row.ledgerEntries),operation.id)).get(operation.operationId);
    const current=rows.find(row=>row.id===operation.id);
    if(!current)return;
    const data=clone(objectValue(current.data));
    if(movements)data.positionMovements=movements;else delete data.positionMovements;
    await db.financeOperation.update({where:{id:operation.id},data:{data:json(data)}});
  }

  private async createOperationWithEntries(db: Db, tenantId: string, {
    operationId, kind, status = 'completed', source, originalOperationId = '', occurredAt, data, entries,
  }: {
    operationId: string; kind: string; status?: string; source: { type: string; id: string };
    originalOperationId?: string; occurredAt: Date; data: JsonObject; entries: JsonObject[];
  }) {
    const existing = await db.financeOperation.findUnique({ where: { tenantId_operationId: { tenantId, operationId } }, include: { ledgerEntries: true } });
    if (existing) return existing;
    const operation = await db.financeOperation.create({
      data: { tenantId, operationId, kind, status, sourceType: source.type, sourceId: source.id, originalOperationId, occurredAt, data: json(data) },
    });
    for (const entry of entries) {
      const systemArticle=DEFAULT_FINANCE_ARTICLES.find(a=>a.systemKey===entry.economicType&&['DEPOSIT_RECEIVED','DEPOSIT_RETURN','PERSONAL_ACCOUNT_LIABILITY_IN','PERSONAL_ACCOUNT_LIABILITY_OUT'].includes(a.systemKey));
      await db.financeLedgerEntry.create({
        data: {
          tenantId,
          financeOperationId: operation.id,
          entryId: text(entry.entryId) || randomUUID(),
          walletId: text(entry.walletId),
          direction: text(entry.direction),
          economicType: text(entry.economicType),
          amount: money(entry.amount),
          occurredAt,
          sourceType: source.type,
          sourceId: source.id,
          data: json({
            walletName: text(entry.walletName), component: text(entry.component), relatedOperationId: text(entry.relatedOperationId),
            articleId: text(entry.articleId)||systemArticle?.articleId||'', articleName: text(entry.articleName)||systemArticle?.name||'', lineName: text(entry.lineName),
            ...(entry.articleClass?{articleClass:entry.articleClass}:{}), ...(entry.positionIndex!=null?{positionIndex:entry.positionIndex,positionTotal:entry.positionTotal,positionQuantity:entry.positionQuantity,partial:entry.partial===true}:{}),
            quantity: entry.quantity == null ? null : numberValue(entry.quantity),
            unitPrice: entry.unitPrice == null ? null : money(entry.unitPrice), note: entry.economicType==='DEPOSIT_RECEIVED'?'':text(entry.note),
          }),
        },
      });
    }
    await this.savePositionMovementsInTx(db,tenantId,operation);
    return db.financeOperation.findUnique({ where: { tenantId_operationId: { tenantId, operationId } }, include: { ledgerEntries: true } });
  }

  private async replaceOperationWithEntries(db: Db, tenantId: string, operation: { id: string; operationId:string; kind:string; sourceType: string; sourceId: string }, occurredAt: Date, data: JsonObject, entries: JsonObject[]) {
    await db.financeLedgerEntry.deleteMany({ where: { tenantId, financeOperationId: operation.id } });
    await db.financeOperation.update({ where: { id: operation.id }, data: { occurredAt, data: json(data) } });
    for (const entry of entries) {
      await db.financeLedgerEntry.create({
        data: {
          tenantId, financeOperationId: operation.id, entryId: randomUUID(), walletId: text(entry.walletId), direction: text(entry.direction),
          economicType: text(entry.economicType), amount: money(entry.amount), occurredAt, sourceType: operation.sourceType, sourceId: operation.sourceId,
          data: json({
            walletName: text(entry.walletName), component: text(entry.component), relatedOperationId: text(entry.relatedOperationId),
            articleId: text(entry.articleId), articleName: text(entry.articleName), lineName: text(entry.lineName),
            ...(entry.articleClass?{articleClass:entry.articleClass}:{}), ...(entry.positionIndex!=null?{positionIndex:entry.positionIndex,positionTotal:entry.positionTotal,positionQuantity:entry.positionQuantity,partial:entry.partial===true}:{}),
            quantity: entry.quantity == null ? null : numberValue(entry.quantity), unitPrice: entry.unitPrice == null ? null : money(entry.unitPrice), note: text(entry.note),
          }),
        },
      });
    }
    await this.savePositionMovementsInTx(db,tenantId,operation);
  }

  private async createReversalFor(db: Db, tenantId: string, originalOperationId: string, reason: string, occurredAt: Date) {
    const original = await db.financeOperation.findUnique({ where: { tenantId_operationId: { tenantId, operationId: originalOperationId } }, include: { ledgerEntries: true } });
    if (!original) return null;
    const reversalId = `cancel-${originalOperationId}`;
    const reversed = await planProfessionalReverseEntries(original.ledgerEntries);
    return this.createOperationWithEntries(db, tenantId, {
      operationId: reversalId,
      kind: 'cancel',
      source: { type: original.sourceType, id: original.sourceId },
      originalOperationId: original.operationId,
      occurredAt,
      data: { reason, cancelledOperationId: original.operationId },
      entries: reversed.map(({ original: entry, direction, economicType }) => ({
        walletId: entry.walletId, walletName: text(objectValue(entry.data).walletName), amount: numberValue(entry.amount),
        component: text(objectValue(entry.data).component), direction, economicType, relatedOperationId: original.operationId,
      })),
    });
  }

  private async ensureDefaultArticles(tenantId: string, db: Db = this.prisma) {
    const existing = await db.financeArticle.findMany({ where: { tenantId, systemKey: { not: '' } }, select: { systemKey: true } });
    const keys = new Set(existing.map((row) => row.systemKey));
    for (const item of DEFAULT_FINANCE_ARTICLES) {
      if (keys.has(item.systemKey) || RETIRED_SYSTEM_ARTICLE_KEYS.has(item.systemKey)) continue;
      await db.financeArticle.create({ data: { tenantId, ...item } });
    }
  }

  private articleDto(row: any) {
    return { articleId: row.articleId, parentArticleId: row.parentArticleId, name: row.name, direction: row.direction, economicType: row.economicType, systemKey: row.systemKey, position: row.position, archivedAt: row.archivedAt ? row.archivedAt.toISOString() : '' };
  }

  async listArticles(tenantId: string) {
    await this.ensureDefaultArticles(tenantId);
    const rows = await this.prisma.financeArticle.findMany({ where: { tenantId, archivedAt: null }, orderBy: [{ position: 'asc' }, { createdAt: 'asc' }] });
    return rows.filter(row=>!RETIRED_SYSTEM_ARTICLE_KEYS.has(row.systemKey)).map((row) => this.articleDto(row));
  }

  async createArticle(tenantId: string, body: unknown) {
    await this.ensureDefaultArticles(tenantId);
    await this.serializable(async tx => {
      const input = objectValue(body);
      const name = text(input.name);
      if (!name) throw new BadRequestException('Введите название статьи');
      const parentArticleId = text(input.parentArticleId);
      const parent = parentArticleId ? await tx.financeArticle.findUnique({ where: { tenantId_articleId: { tenantId, articleId: parentArticleId } } }) : null;
      if (parentArticleId && (!parent || parent.archivedAt)) throw new BadRequestException('Родительская статья не найдена');
      const direction = text(input.direction || parent?.direction);
      if(direction==='TRANSFER') throw new BadRequestException('Статьи транзакций создаются системными механизмами');
      const economicType = text(input.economicType || parent?.economicType);
      if (!ARTICLE_DIRECTIONS.has(direction)) throw new BadRequestException('Некорректное направление статьи');
      if (!ARTICLE_ECONOMIC_TYPES.has(economicType) || economicType === 'GROUP') throw new BadRequestException('Выберите конечную статью, а не группу');
      if (parent && parent.direction !== direction) throw new BadRequestException('Направление дочерней статьи должно совпадать с родительской');
      const max = await tx.financeArticle.aggregate({ where: { tenantId, parentArticleId }, _max: { position: true } });
      await tx.financeArticle.create({ data: { tenantId, articleId: randomUUID(), parentArticleId, name, direction, economicType, position: (max._max.position || 0) + 10 } });
    });
    return this.snapshot(tenantId);
  }

  async updateArticle(tenantId: string, articleId: string, body: unknown) {
    await this.ensureDefaultArticles(tenantId);
    await this.serializable(async tx => {
      const id = text(articleId);
      const current = await tx.financeArticle.findUnique({ where: { tenantId_articleId: { tenantId, articleId: id } } });
      if (!current || current.archivedAt) throw new NotFoundException('Статья не найдена');
      const input = objectValue(body);
      const name = text(input.name || current.name);
      if (!name) throw new BadRequestException('Введите название статьи');
      const parentArticleId = input.parentArticleId == null ? current.parentArticleId : text(input.parentArticleId);
      if (parentArticleId === id) throw new BadRequestException('Статья не может быть родителем самой себе');
      const parent = parentArticleId ? await tx.financeArticle.findUnique({ where: { tenantId_articleId: { tenantId, articleId: parentArticleId } } }) : null;
      if (parentArticleId && (!parent || parent.archivedAt)) throw new BadRequestException('Родительская статья не найдена');
      let ancestor = parent;
      let depthGuard = 0;
      while (ancestor && depthGuard < 100) {
        if (ancestor.articleId === id) throw new BadRequestException('Нельзя создать цикл в дереве статей');
        ancestor = ancestor.parentArticleId ? await tx.financeArticle.findUnique({ where: { tenantId_articleId: { tenantId, articleId: ancestor.parentArticleId } } }) : null;
        depthGuard += 1;
      }
      if (input.direction != null && text(input.direction) !== current.direction) throw new BadRequestException('Направление статьи нельзя изменить после создания');
      if (input.economicType != null && text(input.economicType) !== current.economicType) throw new BadRequestException('Экономический тип статьи нельзя изменить после создания');
      if (current.systemKey && (name !== current.name || parentArticleId !== current.parentArticleId)) throw new BadRequestException('Системную статью нельзя изменить');
      const direction = current.direction;
      const economicType = current.economicType;
      if (!ARTICLE_DIRECTIONS.has(direction) || !ARTICLE_ECONOMIC_TYPES.has(economicType)) throw new BadRequestException('Некорректный экономический характер статьи');
      if (parent && parent.direction !== direction) throw new BadRequestException('Направление дочерней статьи должно совпадать с родительской');
      await tx.financeArticle.update({ where: { id: current.id }, data: { name, parentArticleId, direction, economicType } });
    });
    return this.snapshot(tenantId);
  }

  async archiveArticle(tenantId: string, articleId: string) {
    await this.ensureDefaultArticles(tenantId);
    const id = text(articleId);
    await this.serializable(async tx => {
      // Read the entire tenant tree, including archived ancestors, so active
      // descendants cannot survive an archived group. Never touch the ledger.
      const rows = await tx.financeArticle.findMany({ where: { tenantId }, select: { articleId: true, parentArticleId: true, systemKey: true, archivedAt: true } });
      const current = rows.find(row => row.articleId === id);
      if (!current || current.archivedAt) return;
      const children = new Map<string, typeof rows>();
      for (const row of rows) {
        const members = children.get(row.parentArticleId) || [];
        members.push(row);
        children.set(row.parentArticleId, members);
      }
      const visited = new Set<string>();
      const activeIds: string[] = [];
      const queue = [current];
      for (let index = 0; index < queue.length; index += 1) {
        const row = queue[index];
        if (visited.has(row.articleId)) continue;
        visited.add(row.articleId);
        if (row.systemKey) throw new BadRequestException('Системную статью удалить нельзя');
        if (!row.archivedAt) activeIds.push(row.articleId);
        queue.push(...(children.get(row.articleId) || []));
      }
      await tx.financeArticle.updateMany({ where: { tenantId, articleId: { in: activeIds }, archivedAt: null, systemKey: '' }, data: { archivedAt: new Date() } });
    });
    return this.snapshot(tenantId);
  }

  // Reuse Finance's canonical ledger and MATERIALS article for a purchase order.
  // Storage guard: persist exactly the closed allocation supplied by Professional.
  // Never create a second expense or infer the missing wallet.
  private inventoryPurchaseWallets(raw: unknown) {
    if(!Array.isArray(raw)||!raw.length||raw.length>100)
      throw new BadRequestException('Укажите кошельки и суммы оплаты.');
    const ids=new Set<string>();
    return raw.map(value=>{
      const row=objectValue(value), walletId=text(row.walletId), walletName=text(row.walletName);
      const cents=Math.round(Number(row.amount)*100);
      if(!walletId||ids.has(walletId)||typeof row.amount!=='number'||!Number.isSafeInteger(cents)
        ||cents<=0||Math.abs(row.amount-cents/100)>0.000001)
        throw new BadRequestException('Проверьте кошельки и суммы оплаты.');
      ids.add(walletId);
      return {walletId,walletName,amount:cents/100};
    });
  }

  async matchesInventoryPurchasePaymentInTx(tx: Prisma.TransactionClient,tenantId:string,orderId:string,operationId:string,
    requested:unknown,walletId?:unknown,paidAt?:unknown){
    if(!operationId)return false;
    const current=await tx.financeOperation.findUnique({
      where:{tenantId_operationId:{tenantId,operationId}},include:{ledgerEntries:true},
    });
    if(!current||current.sourceType!=='inventory-purchase-order'||current.sourceId!==orderId||current.status!=='completed'||
      (paidAt!=null&&paidAt!==''&&Date.parse(text(paidAt))!==current.occurredAt.getTime()))return false;
    const signature=(rows:ReturnType<FinanceService['inventoryPurchaseWallets']>)=>
      JSON.stringify(rows.map(row=>[row.walletId,row.amount]).sort((a,b)=>String(a[0]).localeCompare(String(b[0]))));
    const data=objectValue(current.data),stored=arrayValue(data.purchasePaymentAllocations);
    if(requested!==undefined){
      const allocations=this.inventoryPurchaseWallets(requested);
      return stored.length>0&&allocations[0].walletId===text(walletId)&&signature(this.inventoryPurchaseWallets(stored))===signature(allocations);
    }
    // Legacy single-wallet callers may omit allocations, but they must still
    // identify the same actual wallet, not silently accept a different payment.
    const physicalWallet=text(walletId);
    if(!physicalWallet||!current.ledgerEntries.length||
      current.ledgerEntries.some(row=>row.walletId!==physicalWallet||row.direction!=='OUT'))return false;
    return !stored.length||stored.length===1&&text(objectValue(stored[0]).walletId)===physicalWallet;
  }

  // This runs in the very same transaction that moves the order to "paid".
  private async prepareInventoryPurchaseExpense(
    tx: Prisma.TransactionClient, tenantId: string, walletId: string, walletName: string,
    lines: { name: string; packages: number; packPrice: number }[], requested?: unknown,
  ) {
    if (!text(walletId)) throw new BadRequestException('Выберите кошелёк для оплаты заказа');
    if (!lines.length || lines.some(line =>
      !Number.isSafeInteger(line.packages) || line.packages <= 0
      || !Number.isFinite(line.packPrice) || line.packPrice <= 0)) {
      throw new BadRequestException('Для оплаты заказа у всех позиций должна быть цена');
    }
    await this.ensureDefaultArticles(tenantId, tx);
    const article = await tx.financeArticle.findFirst({
      where: { tenantId, systemKey: 'MATERIALS', direction: 'OUT', archivedAt: null },
    });
    if (!article) throw new BadRequestException('Статья расходов «Материалы» не найдена');
    const prepared = lines.map(line => ({
      name: line.name, packages: line.packages, packPrice: money(line.packPrice),
      total: money(line.packages * line.packPrice),
    }));
    const total = money(prepared.reduce((sum, line) => sum + line.total, 0));
    const orderLines=prepared.map(line=>({lineName:line.name,quantity:line.packages,
      unitPrice:line.packPrice,total:line.total,articleId:article.articleId}));
    const note='Оплата заказа на материалы';
    if(requested!==undefined){
      const allocations=this.inventoryPurchaseWallets(requested);
      const cents=(value:number)=>Math.round(value*100);
      if(allocations[0].walletId!==walletId||allocations.reduce((sum,row)=>sum+cents(row.amount),0)!==cents(total))
        throw new BadRequestException('Суммы по кошелькам должны совпадать с итогом заказа.');
      // The same Professional allocation planner as ordinary expenses builds the
      // wallet rows. Core persists them as ONE purchase expense, atomically.
      const planned=await this.prepareManualDocuments(tx,tenantId,{articleId:article.articleId,
        lines:orderLines,allocations,note},'OUT');
      const entries=planned.documents.flatMap(doc=>doc.entries);
      const saved=new Map<string,number>();
      for(const row of entries){
        saved.set(row.walletId,(saved.get(row.walletId)||0)+cents(row.amount));
      }
      if(planned.total!==total||saved.size!==allocations.length||
        allocations.some(row=>saved.get(row.walletId)!==cents(row.amount))||
        entries.some(row=>row.articleId!==article.articleId||row.direction!=='OUT'))
        throw new BadRequestException('Финансы не подтвердили суммы по кошелькам.');
      return {data:{direction:'OUT',articleId:article.articleId,
        walletId:allocations.length===1?walletId:'',walletName:allocations.length===1?walletName:'',
        note,total,lines:orderLines,allocations,purchasePaymentAllocations:allocations},entries};
    }
    return {
      data: { direction: 'OUT', articleId: article.articleId, walletId, walletName,
        note, total, lines: orderLines },
      entries: prepared.map(line => ({
        walletId, walletName, direction: 'OUT', economicType: article.economicType,
        amount: line.total, component: 'manual', articleId: article.articleId,
        articleName: article.name, lineName: line.name, quantity: line.packages,
        unitPrice: line.packPrice, note: 'Закупочный заказ',
      })),
    };
  }

  async recordInventoryPurchaseExpenseInTx(
    tx: Prisma.TransactionClient, tenantId: string,
    orderId: string, walletId: string, walletName: string,
    paidAt: Date, lines: { name: string; packages: number; packPrice: number }[], requested?: unknown,
    purchaseStage?: number,
  ) {
    if(purchaseStage!==undefined&&(!Number.isSafeInteger(purchaseStage)||purchaseStage<0||purchaseStage>2147483647))
      throw new BadRequestException('Некорректный этап оплаты.');
    const document = await this.prepareInventoryPurchaseExpense(tx,tenantId,walletId,walletName,lines,requested);
    const baseId=`inventory-purchase-${orderId}`+(purchaseStage===undefined?'':`-stage-${purchaseStage}`);
    const previous=await tx.financeOperation.findUnique({where:{tenantId_operationId:{tenantId,operationId:baseId}}});
    if(previous&&(previous.status!=='cancelled'||previous.sourceType!=='inventory-purchase-order'||previous.sourceId!==orderId))
      throw new BadRequestException('По заказу уже существует оплата.');
    return this.createOperationWithEntries(tx, tenantId, {
      operationId: previous?`${baseId}-${randomUUID()}`:baseId,
      kind: 'manual-expense',
      source: { type: 'inventory-purchase-order', id: orderId },
      occurredAt: paidAt,
      ...document,
      ...(purchaseStage===undefined?{}:{data:{...document.data,purchaseStage}}),
    });
  }

  async cancelInventoryPurchaseExpenseInTx(tx: Prisma.TransactionClient,tenantId:string,
    orderId:string,operationId:string,retryOnly:boolean) {
    await tx.$queryRaw`SELECT id FROM "FinanceOperation" WHERE "tenantId"=${tenantId} AND "operationId"=${operationId} FOR UPDATE`;
    const current=await tx.financeOperation.findUnique({where:{tenantId_operationId:{tenantId,operationId}},include:{ledgerEntries:true}});
    if(!current||current.sourceType!=='inventory-purchase-order'||current.sourceId!==orderId||current.kind!=='manual-expense')
      throw new BadRequestException('Оплата заказа не найдена.');
    if(retryOnly&&current.status==='cancelled')return;
    if(retryOnly||current.status!=='completed'||!current.ledgerEntries.length||
      current.ledgerEntries.some(row=>row.direction!=='OUT'||!row.walletId))
      throw new BadRequestException('Оплата заказа не подлежит отмене.');
    if(await tx.financeOperation.findFirst({where:{tenantId,originalOperationId:operationId}}))
      throw new BadRequestException('У оплаты есть связанные операции.');
    const reversal=await this.createReversalFor(tx,tenantId,operationId,'Ошибочная оплата заказа',current.occurredAt);
    if(!reversal)throw new BadRequestException('Финансы не подтвердили отмену оплаты.');
    await tx.financeOperation.update({where:{id:current.id},data:{status:'cancelled'}});
  }

  async deleteMistakenInventoryPurchaseExpenseInTx(
    tx: Prisma.TransactionClient,tenantId:string,orderId:string,operationId:string,
  ) {
    await tx.$queryRaw`SELECT id FROM "FinanceOperation" WHERE "tenantId"=${tenantId} AND "operationId"=${operationId} FOR UPDATE`;
    const current=await tx.financeOperation.findUnique({where:{tenantId_operationId:{tenantId,operationId}},
      include:{ledgerEntries:true}});
    if(!current||current.sourceType!=='inventory-purchase-order'||current.sourceId!==orderId||
      current.kind!=='manual-expense'||current.status!=='completed'||!current.ledgerEntries.length||
      current.ledgerEntries.some(row=>row.direction!=='OUT'||!row.walletId))
      throw new BadRequestException('Оплата заказа изменилась.');
    if(await tx.financeOperation.findFirst({where:{tenantId,originalOperationId:operationId}}))
      throw new BadRequestException('У оплаты есть связанные операции.');
    // Entries cascade with this operation; no new wallet entry is written.
    await tx.financeOperation.delete({where:{id:current.id}});
    return current.data;
  }

  async inventoryPurchaseCorrectionAppliedInTx(
    tx: Prisma.TransactionClient,tenantId: string,operationId: string,
    orderId: string,correctionId: string,signature: string,
  ) {
    const current=await tx.financeOperation.findUnique({
      where:{tenantId_operationId:{tenantId,operationId}},
    });
    if (!current || current.sourceType!=='inventory-purchase-order' || current.sourceId!==orderId)
      throw new BadRequestException('Оплата заказа не найдена.');
    const previous=arrayValue(objectValue(current.data).purchaseCorrections).find(value=>value.id===correctionId);
    if (!previous) return false;
    if (previous.signature!==signature) throw new BadRequestException('Идентификатор исправления уже использован.');
    return true;
  }

  // The order owns the correction transaction and holds the order row lock.
  // Reuse the canonical Finance replacement, not a compensating cash flow.
  async correctInventoryPurchaseExpenseInTx(
    tx: Prisma.TransactionClient,tenantId: string,operationId: string,orderId: string,
    lines: {name:string;packages:number;packPrice:number}[],
    correction: {id:string;signature:string;actualPaidTotal:unknown;beforeOrder:JsonObject;reason:string},
  ) {
    const current=await tx.financeOperation.findUnique({
      where:{tenantId_operationId:{tenantId,operationId}},include:{ledgerEntries:true},
    });
    if (!current || current.sourceType!=='inventory-purchase-order' || current.sourceId!==orderId
      || current.kind!=='manual-expense' || current.status!=='completed')
      throw new BadRequestException('Оплата заказа не подлежит исправлению.');
    if (await tx.financeOperation.findFirst({where:{tenantId,originalOperationId:operationId}}))
      throw new BadRequestException('У оплаты есть связанные операции.');
    const oldData=objectValue(current.data);
    const stored=arrayValue(oldData.purchasePaymentAllocations);
    const allocations=stored.length?this.inventoryPurchaseWallets(stored):null;
    const walletId=allocations?.[0].walletId||text(oldData.walletId);
    const walletName=allocations?.[0].walletName||text(oldData.walletName);
    const oldTotal=money(oldData.total);
    const ledgerTotal=money(current.ledgerEntries.reduce((sum,row)=>sum+numberValue(row.amount),0));
    const walletTotals=new Map<string,number>();
    for(const row of current.ledgerEntries)walletTotals.set(row.walletId,
      (walletTotals.get(row.walletId)||0)+Math.round(numberValue(row.amount)*100));
    if(!walletId||!current.ledgerEntries.length||ledgerTotal!==oldTotal||
      current.ledgerEntries.some(row=>row.direction!=='OUT')||
      (allocations?walletTotals.size!==allocations.length||allocations.some(row=>walletTotals.get(row.walletId)!==Math.round(row.amount*100)):walletTotals.size!==1||!walletTotals.has(walletId)))
      throw new BadRequestException('Оплата не совпадает с зарегистрированными проводками.');
    const revised=money(lines.reduce((sum,line)=>sum+money(line.packages*line.packPrice),0));
    if(allocations&&allocations.length>1&&revised!==oldTotal)
      throw new BadRequestException('Сумма заказа оплачена из нескольких кошельков. Нельзя изменить итог без нового распределения.');
    const document=await this.prepareInventoryPurchaseExpense(tx,tenantId,walletId,walletName,lines,
      allocations&&allocations.length===1? [{...allocations[0],amount:revised}] : allocations??undefined);
    const nextTotal=document.data.total;
    const confirmed=correction.actualPaidTotal;
    if (nextTotal!==oldTotal &&
      (confirmed==null || confirmed==='' || !Number.isFinite(Number(confirmed)) || Number(confirmed)!==nextTotal))
      throw new BadRequestException('Подтвердите фактически уплаченную сумму: '+nextTotal);
    const previous=arrayValue(oldData.purchaseCorrections);
    await this.replaceOperationWithEntries(tx,tenantId,current,current.occurredAt,{
      ...oldData,...document.data,
      purchaseCorrections:[...previous,{id:correction.id,signature:correction.signature,
        previousTotal:oldTotal,total:nextTotal,reason:correction.reason,recordedAt:new Date().toISOString()}],
      previousPurchaseOrder:correction.beforeOrder,
    },document.entries);
  }

  // Reimburse a purchase into a wallet, reversing material expense economically.
  // This is not sales revenue. The claim is settled by Inventory in the same tx.
  async recordInventorySupplierRefundInTx(
    tx: Prisma.TransactionClient, tenantId: string,
    claimId: string, settlementId: string, walletId: string, walletName: string,
    amount: number, occurredAt: Date,
  ) {
    if (!text(walletId) || !(amount > 0)) throw new BadRequestException('Укажите кошелёк и сумму возврата.');
    await this.ensureDefaultArticles(tenantId, tx);
    const article = await tx.financeArticle.findFirst({
      where: { tenantId, systemKey: 'MATERIALS', direction: 'OUT', archivedAt: null },
    });
    if (!article) throw new BadRequestException('Статья закупки материалов не найдена.');
    return this.createOperationWithEntries(tx, tenantId, {
      operationId: 'inventory-supplier-refund-' + settlementId,
      kind: 'inventory-supplier-refund',
      source: { type: 'inventory-supplier-claim', id: claimId },
      occurredAt,
      data: { direction: 'IN', walletId, walletName, amount: money(amount),
        note: 'Возврат денег поставщиком за закупку', claimId },
      entries: [{ walletId, walletName, direction: 'IN',
        economicType: article.economicType, amount: money(amount),
        component: 'materials-refund', articleId: article.articleId,
        articleName: article.name, lineName: 'Возврат поставщика',
        quantity: 1, unitPrice: money(amount), note: 'Возврат стоимости материалов' }],
    });
  }

  private async prepareManualDocuments(db: Db, tenantId: string, input: JsonObject, direction: string) {
    const raw = await db.financeArticle.findMany({ where: { tenantId } });
    const byId = new Map(raw.map(a=>[a.articleId,a]));
    const explicit=text(input.canonicalArticleId);
    const {selected,status}=await planManualArticle(raw,explicit,text(input.articleValueId),direction);
    if(explicit&&!selected)throw new BadRequestException('Статья или значение недоступны для ручной операции');
    const operationArticleId=selected?.rawId||text(input.articleId);
    const rawLines=arrayValue(input.lines);
    const lines=rawLines.length?rawLines.map((value,index)=>{
      const row=objectValue(value);
      return {lineName:text(row.name??row.lineName)||`Позиция ${index+1}`,quantity:row.quantity??1,unitPrice:row.unitPrice??row.price,
        articleId:explicit?operationArticleId:text(row.articleId||operationArticleId)};
    }):[{lineName:text(input.name),quantity:1,unitPrice:input.amount,articleId:operationArticleId}];
    const { documents:planned, total } = await planProfessionalManualFinance(lines,input);
    for(const line of lines){
      const eligibility=status.get(line.articleId);
      if(!eligibility||eligibility==='unavailable')throw new BadRequestException('Статья не найдена или не соответствует типу операции');
      if(eligibility==='mechanism')throw new BadRequestException('Используйте соответствующий механизм операции');
    }
    // Prevent new split payments from referring to a permanently removed wallet.
    if(input.allocations!=null){
      const state=objectValue((await db.businessAuxiliaryState.findUnique({where:{tenantId}}))?.data);
      const removed=new Set(arrayValue(state.walletDeletedIds).map(text));
      const wallets=new Set(['cash','cashless',...arrayValue(state.wallets).map(w=>text(w.id))]);
      if(planned.some(w=>removed.has(w.walletId)||!wallets.has(w.walletId)))throw new BadRequestException('Кошелёк не найден');
    }
    const note=text(input.note);
    const documents=planned.map(doc=>{
      const data={direction,articleId:operationArticleId,walletId:doc.walletId,walletName:doc.walletName,note,total:doc.total,lines:doc.lines,
        ...(selected?{manualArticleClass:selected.identity}:{}),
        ...(planned.length>1?{manualSplit:true}:{}),
      };
      const entries=doc.lines.map(line=>{
        const article=byId.get(line.articleId)!;
        return {walletId:doc.walletId,walletName:doc.walletName,direction,economicType:article.economicType,amount:line.total,component:'manual',articleId:article.articleId,articleName:article.name,
          ...(selected?{articleClass:selected.identity}:{}),lineName:line.lineName,quantity:line.partial?null:line.quantity,unitPrice:line.unitPrice,note,
          positionIndex:line.positionIndex,positionTotal:line.positionTotal,positionQuantity:line.quantity,partial:line.partial};
      });
      return {data,entries};
    });
    return {documents,total};
  }

  async recordManualOperation(tenantId: string, body: unknown) {
    await this.ensureDefaultArticles(tenantId);
    const input=objectValue(body),direction=text(input.direction);
    if(!['IN','OUT'].includes(direction))throw new BadRequestException('Для ручной операции выберите доход или расход');
    const occurredAt=requiredOccurredAt(input.occurredAt);
    const requestId=text(input.requestId);
    if((input.allocations!=null||requestId)&&!(/^[a-zA-Z0-9_-]{16,80}$/.test(requestId)))throw new BadRequestException('Укажите уникальный идентификатор расчёта');
    const groupId=requestId?'manual-'+requestId:randomUUID();
    await this.serializable(async tx=>{
      if(requestId)await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtext(${tenantId+':'+groupId}))::text`;
      const {documents}=await this.prepareManualDocuments(tx,tenantId,input,direction);
      const signature=JSON.stringify({occurredAt:occurredAt.toISOString(),documents});
      const previous=requestId?await tx.financeOperation.findMany({where:{tenantId,sourceType:'manual',sourceId:groupId,kind:{in:['manual-income','manual-expense']}}}):[];
      if(previous.length){
        if(previous.length!==documents.length||previous.some(o=>objectValue(o.data).manualRequestSignature!==signature))throw new BadRequestException('Идентификатор расчёта уже использован для другой операции');
        return;
      }
      for(const [index,doc] of documents.entries()){
        const operationId=documents.length===1?groupId:groupId+'-'+(index+1);
        await this.createOperationWithEntries(tx,tenantId,{operationId,kind:direction==='IN'?'manual-income':'manual-expense',source:{type:'manual',id:groupId},occurredAt,
          data:{...doc.data,...(requestId?{manualGroupId:groupId,manualDocumentIndex:index,manualRequestSignature:signature}:{})},entries:doc.entries});
      }
    });
    return this.snapshot(tenantId);
  }

  private async prepareSpecialFinance(tenantId: string, input: JsonObject, current: JsonObject = {}, correction = false) {
    const kind = text(input.kind), note = text(input.note ?? current.note);
    const walletId=text(input.walletId ?? current.walletId), walletName=text(input.walletName ?? current.walletName);
    const fromWalletId=text(input.fromWalletId ?? current.fromWalletId), fromWalletName=text(input.fromWalletName ?? current.fromWalletName);
    const toWalletId=text(input.toWalletId ?? current.toWalletId), toWalletName=text(input.toWalletName ?? current.toWalletName);
    const preliminary={kind,correction,amount:input.amount ?? current.total,walletPresent:Boolean(walletId),
      fromPresent:Boolean(fromWalletId),toPresent:Boolean(toWalletId),sameWallet:fromWalletId===toWalletId};
    const plan=await planProfessionalSpecialFinance(preliminary);
    const amount=plan.amount;
    if (plan.kind === 'transfer') {
      const article=await this.prisma.financeArticle.findFirst({where:{tenantId,systemKey:plan.systemKey,archivedAt:null}});
      if(!article)throw new BadRequestException('Системная статья перевода не найдена');
      const data={total:amount,fromWalletId,fromWalletName,toWalletId,toWalletName,note};
      const entries=plan.entries.map((row:JsonObject)=>({
        walletId:row.side==='from'?fromWalletId:toWalletId,
        walletName:row.side==='from'?fromWalletName:toWalletName,
        direction:row.direction,economicType:row.economicType,amount,component:row.component,
        articleId:article.articleId,articleName:article.name,note,
      }));
      return {data,entries};
    }
    const entity=await this.financeEntity(tenantId,plan.entityType,text(input.financeEntityId ?? current.financeEntityId));
    if(plan.entityType==='investment'){
      await planProfessionalSpecialFinance({...preliminary,role:entity.role});
      await this.assertInvestmentRoleAllowed(tenantId,entity.role);
    }
    const article=await this.prisma.financeArticle.findFirst({where:{tenantId,systemKey:plan.systemKey,archivedAt:null}});
    if(!article)throw new BadRequestException('Системная статья операции не найдена');
    const data={total:amount,walletId,walletName,financeEntityType:entity.type,financeEntityId:entity.id,financeEntityName:entity.name,note,articleId:article.articleId};
    return {data,entries:[{walletId,walletName,direction:plan.direction,economicType:plan.economicType,amount,component:kind,
      articleId:article.articleId,articleName:article.name,lineName:entity.name,quantity:1,unitPrice:amount,note}]};
  }

  async recordSpecialOperation(tenantId: string, body: unknown) {
    await this.ensureDefaultArticles(tenantId);
    const input=objectValue(body), kind=text(input.kind), occurredAt=requiredOccurredAt(input.occurredAt);
    const operationId=randomUUID();
    const { data, entries }=await this.prepareSpecialFinance(tenantId,input);
    await this.serializable(tx=>this.createOperationWithEntries(tx,tenantId,{
      operationId,kind,source:{type:'finance',id:operationId},occurredAt,data,entries,
    }));
    return this.snapshot(tenantId);
  }

  async importRecordSettlement(tenantId: string, recordId: string, procedures: JsonObject[], tx: Prisma.TransactionClient) {
    // Actual work price and historical catalog price are independent input facts.
    if (!procedures.length || procedures.some(item => item.cost == null || item.cost === '')) return;
    const settlement = await this.calculateSettlement(procedures.map(item => ({ ...item, sourceType: 'procedure', sourceId: item.id })), 0);
    await this.saveSettlementWith(tx, tenantId, 'record', recordId, settlement);
  }

  async resolveTransferredWallet(tenantId: string, input: JsonObject, tx: Prisma.TransactionClient) {
    const row = await tx.businessAuxiliaryState.findUnique({ where: { tenantId } });
    const wallets = arrayValue(objectValue(row?.data).wallets);
    const found = wallets.filter(wallet => input.walletId ? text(wallet.id) === text(input.walletId) : text(wallet.name) === text(input.wallet));
    if (found.length !== 1) throw new BadRequestException('Не удалось однозначно определить кошелёк оплаты');
    return found[0];
  }

  async importPayment(tenantId: string, input: JsonObject, targetId: string, tx: Prisma.TransactionClient) {
    const operationId = targetId || randomUUID();
    const fromDeposit=input.paymentSource==='Депозит';
    if (!fromDeposit && !text(input.walletId)) throw new BadRequestException('Не указан кошелёк оплаты');
    const occurredAt = requiredOccurredAt(input.occurredAt);
    const source = input.recordId ? { type: 'record', id: text(input.recordId) } : { type: 'payment', id: operationId };
    const requested=Array.isArray(input.allocations) && input.allocations.length
      ? input.allocations : [{walletId:input.walletId,walletName:input.walletName,amount:input.amount}];
    const allocations:JsonObject[]=[];
    if(!fromDeposit)for(const item of requested){
      const wallet=await this.resolveTransferredWallet(tenantId,{
        walletId:text(item.walletId),wallet:text(item.wallet || item.walletName),
      },tx);
      allocations.push({walletId:wallet.id,walletName:wallet.name,amount:money(item.amount)});
    }
    const plan=await planProfessionalImportedFinance({mode:'payment',total:input.amount,tips:input.tips,fromDeposit,allocations});
    const {total:amount,tips,serviceAmount}=plan;
    let depositAllocations: JsonObject[]=[];
    if(fromDeposit) {
      if(targetId && await tx.financeOperation.findUnique({where:{tenantId_operationId:{tenantId,operationId}}}))throw new BadRequestException('Оплата депозитом уже выполнена. Есть зависимые данные.');
      const deposit=await this.resolveHistoricalDeposit(tenantId,{...input,personKey:input.person?.key},tx);
      depositAllocations=await consumeDepositAllocations(tx,tenantId,[{depositId:deposit.depositId,amount}],text(input.person?.key),occurredAt,true);
    }
    // Invoice quotation is a historical source fact. It is NOT current
    // catalog pricing and must not be multiplied by split wallet movements.
    const sourceQuote = input.purpose && input.invoiceDate ? {
      documentNumber:text(input.documentNumber),
      invoiceDate:text(input.invoiceDate),invoiceTime:text(input.invoiceTime),
      purpose:text(input.purpose),subject:text(input.subject),
      price:input.price ?? null,discountPercent:input.discountPercent ?? null,
      discountMoney:input.discountMoney ?? null,quotedTotal:input.quotedTotal ?? null,
      integrationSource:text(input.integrationSource),
    } : null;
    const data = { workplace: text(input.workplaceId), person: clone(objectValue(input.person)), allocations,
      cashTotal: fromDeposit?0:amount,cashServiceAmount:fromDeposit?0:serviceAmount,
      total: amount,serviceAmount,tips,depositAllocations,
      ...(sourceQuote ? {sourceQuote} : {}) };
    const entries=plan.entries.map(entry=>({...entry,direction:'IN',
      economicType:entry.component==='tips'?'TIPS':'SERVICE_REVENUE'}));
    const existing = await tx.financeOperation.findUnique({ where: { tenantId_operationId: { tenantId, operationId } } });
    if (targetId && !existing && !fromDeposit) throw new NotFoundException('Перенесённая оплата не найдена');
    if (existing) {
      if (existing.sourceType !== source.type || existing.sourceId !== source.id) throw new BadRequestException('Источник перенесённой оплаты не совпадает. Проверьте запись.');
      await this.replaceOperationWithEntries(tx, tenantId, existing, occurredAt, data, entries);
    } else await this.createOperationWithEntries(tx, tenantId, { operationId, kind: 'payment', source, occurredAt, data, entries });
    // A payment never manufactures a Record settlement.
    return operationId;
  }

  async correctOperation(tenantId: string, operationId: string, body: unknown) {
    await this.ensureDefaultArticles(tenantId);
    const id = text(operationId);
    const current = await this.prisma.financeOperation.findUnique({ where: { tenantId_operationId: { tenantId, operationId: id } }, include: { ledgerEntries: true } });
    if (!current) throw new NotFoundException('Операция не найдена');
    const related = await this.prisma.financeOperation.findFirst({ where: { tenantId, originalOperationId: current.operationId }, select: { operationId: true } });
    const input = objectValue(body);
    const currentData = objectValue(current.data);
    if (objectValue(currentData.receiptCredit).recordId) throw new BadRequestException('У операции изменено назначение. Исходный платёж сохранён в истории.');
    if(current.sourceType==='standalone-sale')throw new BadRequestException('Сделайте возврат продажи вместе с товарами.');
    // The existing correction editor works on cash allocations only. A
    // personal-account allocation is a persisted movement, not an editable
    // wallet row; rewriting it as cash would orphan the balance.
    if ((current.kind==='payment'&&money(currentData.personalAccountAmount)>0)
        ||(current.kind==='refund'&&money(currentData.personalAccountRestored)>0))
      throw new BadRequestException('Операция связана с Личным счётом. Используйте отмену или возврат.');
    const depositLinked = current.kind === 'payment'
      ? Boolean(await paymentDepositDiscountId(currentData) || depositAllocationsValue(currentData.depositAllocations).length || depositAllocationsValue(input.depositAllocations).length)
      : current.kind === 'refund' && Boolean(objectValue(currentData.depositDiscount).depositId || depositAllocationsValue(currentData.depositAllocations).length);
    await planProfessionalOperationChange({ mode:'correct', source:current.sourceType, kind:current.kind,
      status:current.status, related:Boolean(related), depositLinked });
    const occurredAt = requiredOccurredAt(input.occurredAt ?? current.occurredAt);
    let nextData: JsonObject = {};
    let nextEntries: JsonObject[] = [];
    let originalPaymentId = '';
    let recheckFunds: ((tx: Prisma.TransactionClient) => Promise<boolean>) | null = null;

    if((current.kind==='manual-income'||current.kind==='manual-expense')&&(currentData.manualGroupId||currentData.manualArticleClass||input.canonicalArticleId||input.allocations!=null)){
      const direction=current.kind==='manual-income'?'IN':'OUT';
      const groupId=text(currentData.manualGroupId);
      if(currentData.manualSplit&&input.allocations==null)throw new BadRequestException('Корректируйте распределение всей ручной операции, а не отдельную часть позиции');
      await this.serializable(async tx=>{
        if(groupId)await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtext(${tenantId+':'+groupId}))::text`;
        const group=groupId?await tx.financeOperation.findMany({where:{tenantId,sourceType:'manual',sourceId:groupId,kind:current.kind}}):await tx.financeOperation.findMany({where:{tenantId,operationId:id}});
        if(!group.length||group.some(o=>o.status!=='completed'))throw new BadRequestException('Расчёт содержит отменённый документ');
        if(await tx.financeOperation.findFirst({where:{tenantId,originalOperationId:{in:group.map(o=>o.operationId)}}}))throw new BadRequestException('В расчёте есть связанные возвраты или отмены');
        const priorClass=objectValue(currentData.manualArticleClass);
        const explicit=text(input.canonicalArticleId??priorClass.articleId);
        const valueId=text(input.articleValueId??priorClass.valueId);
        const merged={...currentData,...input,canonicalArticleId:explicit,articleValueId:valueId,
          ...(input.allocations==null?{allocations:undefined}:{}),
          lines:input.lines??currentData.lines,amount:input.amount??currentData.total,note:input.note??currentData.note};
        const {documents}=await this.prepareManualDocuments(tx,tenantId,merged,direction);
        if(documents.length!==group.length)throw new BadRequestException('Для изменения количества платёжных документов отмените расчёт и оформите заново');
        group.sort((a,b)=>numberValue(objectValue(a.data).manualDocumentIndex)-numberValue(objectValue(b.data).manualDocumentIndex));
        for(const [index,doc] of documents.entries()){
          const old=group[index],oldData=objectValue(old.data);
          await this.replaceOperationWithEntries(tx,tenantId,old,occurredAt,
            {...doc.data,...(groupId?{manualGroupId:groupId,manualDocumentIndex:index,manualRequestSignature:oldData.manualRequestSignature}:{})},doc.entries);
        }
      });
      return this.snapshot(tenantId);
    }

    if (current.kind === 'manual-income' || current.kind === 'manual-expense') {
      const direction = current.kind === 'manual-income' ? 'IN' : 'OUT';
      const walletId = text(input.walletId ?? currentData.walletId);
      const walletName = text(input.walletName ?? currentData.walletName);
      if (!walletId) throw new BadRequestException('Выберите кошелёк');
      const operationArticleId = text(input.articleId ?? currentData.articleId);
      const rawLines = input.lines == null ? arrayValue(currentData.lines) : arrayValue(input.lines);
      const simpleAmount = money(input.amount == null ? currentData.total : input.amount);
      const preparedLines = rawLines.length
        ? rawLines.map((value, index) => {
            const row = objectValue(value);
            const quantity = Math.max(0, numberValue(row.quantity || 1));
            const unitPrice = money(row.unitPrice ?? row.price);
            const total = money(quantity * unitPrice);
            return { lineName: text(row.name ?? row.lineName) || `Позиция ${index + 1}`, quantity, unitPrice, total, articleId: text(row.articleId || operationArticleId) };
          }).filter((row) => row.quantity > 0 && row.unitPrice > 0 && row.total > 0)
        : (simpleAmount > 0 ? [{ lineName: text(input.name), quantity: 1, unitPrice: simpleAmount, total: simpleAmount, articleId: operationArticleId }] : []);
      if (!preparedLines.length) throw new BadRequestException('Введите сумму или позиции');
      const articleIds = [...new Set(preparedLines.map((line) => line.articleId).filter(Boolean))];
      if (!articleIds.length) throw new BadRequestException('Выберите статью');
      const originalArticles = new Map(current.ledgerEntries.map(entry => [text(objectValue(entry.data).articleId), entry]));
      const articles = await this.prisma.financeArticle.findMany({ where: { tenantId, articleId: { in: articleIds } } });
      const articleById = new Map(articles.map((article) => [article.articleId, article]));
      for (const line of preparedLines) {
        const article = articleById.get(line.articleId);
        if (!article || (article.archivedAt && !originalArticles.has(line.articleId))) throw new BadRequestException('Статья не найдена');
        if (article.economicType === 'GROUP') throw new BadRequestException('Выберите конечную статью, а не группу');
        if (article.direction !== direction) throw new BadRequestException('Статья не соответствует типу операции');
      }
      const note = input.note == null ? text(currentData.note) : text(input.note);
      const total = money(preparedLines.reduce((sum, line) => sum + line.total, 0));
      nextData = { direction, articleId: operationArticleId, walletId, walletName, note, total, lines: preparedLines };
      nextEntries = preparedLines.map((line) => {
        const article = articleById.get(line.articleId)!;
        const original = originalArticles.get(line.articleId);
        return { walletId, walletName, direction, economicType: original?.economicType || article.economicType, amount: line.total, component: 'manual', articleId: article.articleId, articleName: text(objectValue(original?.data).articleName) || article.name, lineName: line.lineName, quantity: line.quantity, unitPrice: line.unitPrice, note };
      });
    } else if (!['payment','refund'].includes(current.kind)) {
      ({ data:nextData, entries:nextEntries }=await this.prepareSpecialFinance(tenantId,{...input,kind:current.kind},currentData,true));
    } else if (current.kind === 'payment') {
      const currentSourceSettlement = current.sourceType === 'record' ? await this.prisma.financeSettlement.findUnique({ where: { tenantId_sourceType_sourceId: { tenantId, sourceType: current.sourceType, sourceId: current.sourceId } } }) : null;
      const currentRecord = current.sourceType === 'record' ? await this.prisma.record.findUnique({ where: { tenantId_recordId: { tenantId, recordId: current.sourceId } } }) : null;
      const settlement = await validSettlement(currentSourceSettlement?.data ?? currentData.settlement);
      if (!settlement) throw new BadRequestException('У оплаты отсутствует расчёт');
      const { allocations, cashAllocated, cashServiceAmount, serviceAmount, tips } = await planProfessionalPaymentFunding({
        allocations:input.allocations ?? currentData.allocations, tips:input.tips ?? currentData.tips, serviceAmount:input.serviceAmount,
      }, false);
      const otherPaid = await this.serviceNet(this.prisma, tenantId, current.sourceType, current.sourceId, current.operationId);
      recheckFunds = async (tx) => {
        if (await this.serviceNet(tx, tenantId, current.sourceType, current.sourceId, current.operationId) !== otherPaid) return false;
        if (currentSourceSettlement) {
          const latestSettlement = await tx.financeSettlement.findUnique({ where: { tenantId_sourceType_sourceId: { tenantId, sourceType: current.sourceType, sourceId: current.sourceId } } });
          if (!latestSettlement || latestSettlement.updatedAt.getTime() !== currentSourceSettlement.updatedAt.getTime()) return false;
        }
        return true;
      };
      const { prepayment } = await planProfessionalOperationChange({ mode:'payment-correction', planTotal:settlement.planTotal,
        otherPaid, serviceAmount, tips, occurredAt, prepayment:currentData.paymentTiming==='prepayment' });
      const components = await planProfessionalCashComponents(allocations, cashServiceAmount, tips);
      nextData = {
        workplace: text(currentData.workplace), person: clone(objectValue(currentData.person)), allocations, depositAllocations: [],
        cashTotal: cashAllocated, cashServiceAmount, total: money(serviceAmount + tips), serviceAmount, tips, settlement,
        ...(currentData.paymentTiming?{paymentTiming:currentData.paymentTiming,visitDate:currentData.visitDate}:{}),
        ...(text(objectValue(currentRecord?.data).procedureSetCorrectionRevision) ? { recordProcedureCorrection: true } : {}),
      };
      nextEntries = components.map((entry) => ({ ...entry, direction: 'IN', economicType: entry.component === 'tips' ? 'TIPS' : prepayment?'SERVICE_PREPAYMENT':'SERVICE_REVENUE' }));
    } else if (current.kind === 'refund') {
      const paymentId = text(current.originalOperationId);
      originalPaymentId = paymentId;
      const payment = await this.prisma.financeOperation.findUnique({ where: { tenantId_operationId: { tenantId, operationId: paymentId } } });
      if (!payment || payment.kind !== 'payment') throw new NotFoundException('Исходная оплата не найдена');
      const paymentData = objectValue(payment.data);
      const siblings = await this.prisma.financeOperation.findMany({ where: { tenantId, kind: 'refund', originalOperationId: paymentId, status: 'completed', operationId: { not: current.operationId } } });
      const revision = (rows: typeof siblings) => rows.map(row=>row.operationId+':'+row.updatedAt.toISOString()).sort().join('|');
      const prior = revision(siblings);
      recheckFunds = async (tx) => {
        const original = await tx.financeOperation.findUnique({ where: { tenantId_operationId: { tenantId, operationId: paymentId } } });
        if (!original || original.updatedAt.getTime() !== payment.updatedAt.getTime()) return false;
        const rows = await tx.financeOperation.findMany({ where: { tenantId, kind:'refund', originalOperationId:paymentId,
          status:'completed', operationId:{ not:current.operationId } } });
        return revision(rows) === prior;
      };
      const walletId = text(input.walletId ?? currentData.walletId);
      const walletName = text(input.walletName ?? currentData.walletName);
      const { serviceAmount, tips } = await planProfessionalPaymentRefund(
        { amount:input.amount ?? currentData.total, walletId },
        { serviceAmount:paymentData.serviceAmount, tips:paymentData.tips },
        siblings.map(row=>({ serviceAmount:objectValue(row.data).serviceAmount, tips:objectValue(row.data).tips })), true,
      );
      const reason = input.reason == null ? text(currentData.reason) : text(input.reason);
      nextData = { workplace: text(paymentData.workplace), person: clone(objectValue(paymentData.person)), walletId, walletName, total: money(serviceAmount + tips), serviceAmount, tips, reason, settlement: clone(objectValue(paymentData.settlement)), ...(paymentData.paymentTiming==='prepayment'?{refundOfPrepayment:true}: {}) };
      nextEntries = [
        ...(serviceAmount > 0 ? [{ walletId, walletName, amount: serviceAmount, component: 'service', direction: 'OUT', economicType: 'SERVICE_REFUND' }] : []),
        ...(tips > 0 ? [{ walletId, walletName, amount: tips, component: 'tips', direction: 'OUT', economicType: 'TIPS_REFUND' }] : []),
      ];
    } else {
      throw new BadRequestException('Для этой операции корректировка недоступна');
    }
    await serializableTransaction(this.prisma,async (tx) => {
      if(current.sourceType==='record'){
        await tx.$queryRaw`SELECT id FROM "BusinessRecord" WHERE "tenantId"=${tenantId} AND "recordId"=${current.sourceId} FOR UPDATE`;
        if(!await tx.record.findUnique({where:{tenantId_recordId:{tenantId,recordId:current.sourceId}},select:{id:true}}))
          throw new BadRequestException('Запись не найдена');
      }
      if (originalPaymentId) await tx.$queryRaw`SELECT id FROM "FinanceOperation" WHERE "tenantId"=${tenantId} AND "operationId"=${originalPaymentId} FOR UPDATE`;
      await tx.$queryRaw`SELECT id FROM "FinanceOperation" WHERE "tenantId"=${tenantId} AND "operationId"=${id} FOR UPDATE`;
      const latest = await tx.financeOperation.findUnique({ where:{ tenantId_operationId:{ tenantId, operationId:id } } });
      if (!latest || latest.updatedAt.getTime() !== current.updatedAt.getTime() ||
          await tx.financeOperation.findFirst({ where:{ tenantId, originalOperationId:id }, select:{ operationId:true } }) ||
          (recheckFunds && !await recheckFunds(tx))) {
        throw new BadRequestException('Финансовая операция изменилась. Обновите список и повторите.');
      }
      await this.replaceOperationWithEntries(tx, tenantId, current, occurredAt, nextData, nextEntries);
      if(current.kind==='payment'||current.kind==='refund')
        await this.reconcileExistingOperationDebt(tx,tenantId,current.sourceType,current.sourceId,occurredAt);
    });
    return this.snapshot(tenantId);
  }

  async reconcileExistingOperationDebt(tx:Prisma.TransactionClient,tenantId:string,sourceType:string,sourceId:string,occurredAt:Date,performedRecord?:JsonObject) {
    const existing=await tx.$queryRaw<Array<{personKey:string;data:unknown}>>`
      SELECT "personKey","data" FROM "LoyaltyPersonalAccountDebt" WHERE "tenantId"=${tenantId}
        AND "sourceType"=${sourceType} AND "sourceId"=${sourceId} FOR UPDATE`;
    if(!existing[0]&&!performedRecord)return;
    const person=objectValue(performedRecord?.person),candidateOwner=text(person.key)||text(person.id);
    // A real completed visit may acquire a debt on correction; it is the
    // existing single debt row keyed by Record, never an added cash movement.
    const ownerRow = !existing[0] && candidateOwner ? await tx.person.findUnique({ where:{tenantId_key:{tenantId,key:candidateOwner}},select:{key:true} }) : null;
    const owner=existing[0]?.personKey || ownerRow?.key || '';
    if(!owner)return;
    const settlement=await tx.financeSettlement.findUnique({where:{tenantId_sourceType_sourceId:{tenantId,sourceType,sourceId}}});
    const data=objectValue(existing[0]?.data),saved=objectValue(settlement?.data||data.settlement);
    if(saved.planTotal==null)throw new ConflictException('Не удалось сверить сумму задолженности. Операция не выполнена.');
    const paid=await this.serviceNet(tx,tenantId,sourceType,sourceId);
    const projection=await planProfessionalSettlementExecution({planTotal:saved.planTotal,paid,occurredAt});
    if(!existing[0]&&projection.remainingDue<=0.009)return;
    await syncPersonalAccountDebt(tx,{tenantId,personKey:owner,sourceType,sourceId,
      outstandingAmount:projection.remainingDue,occurredAt,data:{...data,...(performedRecord?{workplace:text(performedRecord.workplaceId)}:{}),settlement:saved}});
  }

  async cancelOperation(tenantId: string, operationId: string, body: unknown) {
    const id = text(operationId);
    const input = objectValue(body);
    const occurredAt = requiredOccurredAt(input.occurredAt);
    await serializableTransaction(this.prisma,async (tx) => {
      const before=await tx.financeOperation.findUnique({where:{tenantId_operationId:{tenantId,operationId:id}},select:{sourceType:true,sourceId:true}});
      if(before?.sourceType==='record')await tx.$queryRaw`SELECT id FROM "BusinessRecord" WHERE "tenantId"=${tenantId} AND "recordId"=${before.sourceId} FOR UPDATE`;
      await tx.$queryRaw`SELECT id FROM "FinanceOperation" WHERE "tenantId"=${tenantId} AND "operationId"=${id} FOR UPDATE`;
      const original = await tx.financeOperation.findUnique({ where: { tenantId_operationId: { tenantId, operationId: id } } });
      if (!original) throw new NotFoundException('Операция не найдена');
      if(original.sourceType==='standalone-sale')throw new BadRequestException('Сделайте возврат продажи вместе с товарами.');
      if(original.sourceType==='inventory-purchase-order')throw new BadRequestException('Отмените оплату в самом заказе.');
      if (objectValue(objectValue(original.data).receiptCredit).recordId) throw new BadRequestException('У операции изменено назначение. Используйте возврат из выбранной программы.');
      const groupId=text(objectValue(original.data).manualGroupId);
      const plan=await planProfessionalOperationChange({ mode:'cancel', source:original.sourceType, status:original.status,
        kind:original.kind, wholeGroup:input.wholeGroup, groupPresent:Boolean(groupId) });
      if (plan.noop) return;
      let targets = original.status === 'cancelled' ? [] : [original];
      if(plan.includeGroup){
        await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtext(${tenantId+':'+groupId}))::text`;
        targets=await tx.financeOperation.findMany({where:{tenantId,sourceType:'manual',sourceId:groupId,kind:original.kind,status:'completed'}});
      }
      if (plan.includeRefunds) {
        const refunds = await tx.financeOperation.findMany({ where: { tenantId, kind: 'refund', originalOperationId: original.operationId, status: 'completed' } });
        targets.push(...refunds);
      }
      const debtSources=new Map<string,{type:string;id:string}>();
      for (const target of targets) {
        const targetData = objectValue(target.data);
        const depositAllocations = depositAllocationsValue(targetData.depositAllocations);
        if (target.kind === 'payment' && depositAllocations.length) {
          await restoreDepositAllocations(tx, tenantId, depositAllocations, occurredAt);
        }
        if (target.kind === 'refund' && depositAllocations.length) {
          await reconsumeDepositAllocations(tx, tenantId, depositAllocations, personKey(targetData.person), occurredAt);
        }
        const personalAmount=target.kind==='payment'?money(targetData.personalAccountAmount)
          :target.kind==='refund'?money(targetData.personalAccountRestored):0;
        if(personalAmount>0){
          const rows=await tx.$queryRaw<Array<{personKey:string;direction:string;amount:unknown}>>`
            SELECT "personKey","direction","amount" FROM "LoyaltyPersonalAccountMovement"
            WHERE "tenantId"=${tenantId} AND id=${'personal-account:'+target.operationId}
              AND "sourceType"=${target.sourceType} AND "sourceId"=${target.sourceId} FOR UPDATE`;
          const actual=rows[0],expectedDirection=target.kind==='payment'?'OUT':'IN';
          if(!actual||actual.direction!==expectedDirection||money(actual.amount)!==personalAmount)
            throw new ConflictException('Движение Личного счёта не совпадает с оплатой. Отмена не выполнена.');
          await applyPersonalAccountMovement(tx,{eventId:'personal-account:cancel:'+target.operationId,
            tenantId,personKey:actual.personKey,kind:target.kind==='payment'?'payment-cancelled':'refund-cancelled',
            direction:target.kind==='payment'?'IN':'OUT',amount:personalAmount,sourceType:target.sourceType,
            sourceId:target.sourceId,occurredAt,data:{operationId:target.operationId,cancelledOperationId:target.operationId}});
        }
        if(target.kind==='payment'||target.kind==='refund')debtSources.set(JSON.stringify([target.sourceType,target.sourceId]),{type:target.sourceType,id:target.sourceId});
        await this.createReversalFor(tx, tenantId, target.operationId, text(input.reason) || 'incorrect-entry', occurredAt);
        await tx.financeOperation.update({ where: { id: target.id }, data: { status: 'cancelled' } });
      }
      for(const source of debtSources.values())
        await this.reconcileExistingOperationDebt(tx,tenantId,source.type,source.id,occurredAt);
    });
    return this.snapshot(tenantId);
  }

  async hardDeleteOperation(tenantId: string, operationId: string) {
    const id = text(operationId);
    if (!id) throw new BadRequestException('Операция не найдена');
    await serializableTransaction(this.prisma,async(tx)=>{
      const before=await tx.financeOperation.findUnique({where:{tenantId_operationId:{tenantId,operationId:id}},select:{sourceType:true,sourceId:true}});
      if(!before)return;
      if(before.sourceType==='record')await tx.$queryRaw`SELECT id FROM "BusinessRecord" WHERE "tenantId"=${tenantId} AND "recordId"=${before.sourceId} FOR UPDATE`;
      await tx.$queryRaw`SELECT id FROM "FinanceOperation" WHERE "tenantId"=${tenantId} AND "operationId"=${id} FOR UPDATE`;
      const current=await tx.financeOperation.findUnique({where:{tenantId_operationId:{tenantId,operationId:id}}});
      if(!current)return;
      if(current.kind==='cancel')throw new BadRequestException('Удаляйте исходную отменённую операцию, а не её обратное движение.');
      if(current.sourceType==='standalone-sale')throw new BadRequestException('Сделайте возврат продажи вместе с товарами.');
      if(current.sourceType==='inventory-purchase-order')throw new BadRequestException('Оплату заказа нельзя удалить отдельно от заказа');
      const operationIds = new Set([current.operationId]);
      let frontier = [current.operationId];
      while (frontier.length) {
        const related = await tx.financeOperation.findMany({ where: { tenantId, originalOperationId: { in: frontier } }, select: { operationId: true } });
        const next = related.map((row) => row.operationId).filter((relatedId) => !operationIds.has(relatedId));
        next.forEach((relatedId) => operationIds.add(relatedId));
        frontier = next;
      }
      const operations = await tx.financeOperation.findMany({where:{tenantId,operationId:{in:[...operationIds]}}});
      if(operations.some(row=>row.sourceType!==current.sourceType||row.sourceId!==current.sourceId))
        throw new ConflictException('Связанная финансовая операция относится к другому источнику. Удаление не выполнено.');
      for(const row of operations){
        const data=objectValue(row.data);
        if(objectValue(data.receiptCredit).recordId)throw new BadRequestException('Перенесённый платёж нельзя удалить из финансовой истории.');
        if(row.kind==='deposit-funding'||row.kind==='deposit-withdrawal'||depositAllocationsValue(data.depositAllocations).length
          ||(row.kind==='payment'&&await paymentDepositDiscountId(data))
          ||(row.kind==='refund'&&objectValue(data.depositDiscount).depositId))
          throw new BadRequestException('Операция связана с Депозитом. Используйте отмену или удаление из контура Депозита.');
        if(row.kind==='personal-account-funding'||row.kind==='personal-account-withdrawal'
          ||money(data.personalAccountAmount)>0||money(data.personalAccountRestored)>0)
          throw new BadRequestException('Операция связана с Личным счётом. Используйте отмену или возврат.');
      }
      await tx.financeOperation.deleteMany({ where: { tenantId, operationId: { in: [...operationIds] } } });
      if(operations.some(row=>row.kind==='payment'||row.kind==='refund'))
        await this.reconcileExistingOperationDebt(tx,tenantId,current.sourceType,current.sourceId,new Date());
    });
    return this.snapshot(tenantId);
  }

  async hardDeleteWallet(tenantId: string, platformAccountId: string, walletId: string) {
    const accountId = text(platformAccountId);
    const id = text(walletId);
    if (!id) throw new BadRequestException('Касса не найдена');
    if (id === 'cash' || id === 'cashless') throw new BadRequestException('Системную кассу полностью удалить нельзя');
    const admin = await this.prisma.platformAdmin.findUnique({ where: { platformAccountId: accountId }, select: { id: true } });
    if (!admin) throw new ForbiddenException('Полное удаление доступно только администратору платформы');
    await this.serializable(async (tx) => {
      // Share wallet catalog lock with AuxiliaryStateService wallet mutations.
      await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtext(${tenantId}))::text`;
      const direct = await tx.financeOperation.findMany({ where: { tenantId, ledgerEntries: { some: { walletId: id } } }, select: { operationId: true } });
      const operationIds = new Set(direct.map((row) => row.operationId));
      let frontier = [...operationIds];
      while (frontier.length) {
        const related = await tx.financeOperation.findMany({ where: { tenantId, originalOperationId: { in: frontier } }, select: { operationId: true } });
        const next = related.map((row) => row.operationId).filter((relatedId) => !operationIds.has(relatedId));
        next.forEach((relatedId) => operationIds.add(relatedId));
        frontier = next;
      }
      if (operationIds.size) {
        const operations = await tx.financeOperation.findMany({ where: { tenantId, operationId: { in: [...operationIds] } }, select: { kind: true, data: true } });
        if (operations.some((row) => objectValue(objectValue(row.data).receiptCredit).recordId))
          throw new BadRequestException('Кошелёк содержит перенесённый платёж; удаление нарушит финансовую историю.');
        if (operations.some((row) => row.kind === 'deposit-funding' || row.kind === 'deposit-withdrawal' || depositAllocationsValue(objectValue(row.data).depositAllocations).length)) {
          throw new BadRequestException('Касса содержит связанные факты Депозита. Сначала закройте или перенесите их штатными действиями.');
        }
        await tx.financeOperation.deleteMany({ where: { tenantId, operationId: { in: [...operationIds] } } });
      }
      // Permanent wallet removal is a server-owned explicit action. Generic
      // auxiliary PUT is now a merge and may never delete wallet rows.
      const auxiliary = await tx.businessAuxiliaryState.findUnique({ where: { tenantId } });
      if (auxiliary) {
        const data = objectValue(auxiliary.data);
        const wallets = Array.isArray(data.wallets) ? data.wallets : [];
        const next = wallets.filter((wallet: any) => text(wallet?.id) !== id);
        const removedIds = Array.isArray(data.walletDeletedIds) ? data.walletDeletedIds.map(text) : [];
        // Explicit platform-admin hard delete permanently excludes the original
        // ID from any future snapshot/ledger-driven recovery.
        await tx.businessAuxiliaryState.update({
          where: { tenantId }, data: { data: json({
            ...data,
            wallets: next,
            walletDeletedIds: [...new Set([...removedIds, id])],
          }) },
        });
      }
    });
    return this.snapshot(tenantId);
  }

  async snapshot(tenantId: string) {
    await this.ensureDefaultArticles(tenantId);
    const [articles, settlements, operations, ledger, deposits] = await Promise.all([
      this.prisma.financeArticle.findMany({ where: { tenantId }, orderBy: [{ position: 'asc' }, { createdAt: 'asc' }] }),
      this.prisma.financeSettlement.findMany({ where: { tenantId }, orderBy: { createdAt: 'asc' } }),
      this.prisma.financeOperation.findMany({ where: { tenantId }, orderBy: [{ occurredAt: 'asc' }, { createdAt: 'asc' }] }),
      this.prisma.financeLedgerEntry.findMany({ where: { tenantId }, orderBy: [{ occurredAt: 'asc' }, { createdAt: 'asc' }] }),
      this.prisma.loyaltyDepositInstance.findMany({ where: { tenantId }, select: { depositId: true, terms: true } }),
    ]);
    const accountingByOperation = new Map<string, JsonObject[]>();
    const discountDeposits = deposits.filter(row => depositBenefitMode(row.terms) === 'discount');
    const plannedDeposits = await mapProfessionalDepositPlans(discountDeposits, async row => ({
      depositId: row.depositId, ...(await planProfessionalDepositHistory(row, operations)),
    }));
    for (const { depositId, projection } of plannedDeposits) {
      if (!projection) continue;
      for (const [operationId, entry] of projection.entries) {
        const items=accountingByOperation.get(operationId)||[];
        items.push(projection.complete?{...entry,confirmed:true}:{depositId,netAmount:entry.netAmount,confirmed:false});
        accountingByOperation.set(operationId,items);
      }
    }
    const originalById=new Map(operations.map(row=>[row.operationId,row]));
    const refundedBefore=new Map<string,number>();
    const systemArticles = new Map(articles.filter(a => a.systemKey).map(a => [a.systemKey, a]));
    const operationByInternalId=new Map(operations.map(row=>[row.id,row]));
    // Resolve existing system facts without modifying the historical ledger or its amounts.
    const articleFor = (row: typeof ledger[number]) => {
      const data = objectValue(row.data);
      if (text(data.articleId) || text(data.articleName)) return { articleId: text(data.articleId), articleName: text(data.articleName) };
      const key = row.economicType === 'SERVICE_REFUND' || row.economicType === 'TIPS_REFUND' ? 'REFUND' : row.economicType;
      const article = systemArticles.get(key);
      return { articleId: article?.articleId || '', articleName: article?.name || '' };
    };
    const [positionProjection,{catalog:articleCatalog,classified}]=await Promise.all([
      planProfessionalPositionMovements(operations,ledger),
      planArticleSnapshot(articles,ledger.map(row=>({...articleFor(row),economicType:row.economicType,direction:row.direction,
        component:text(objectValue(row.data).component),registered:objectValue(row.data).articleClass,
        operation:operationByInternalId.get(row.financeOperationId)||null}))),
    ]);
    const operationDrafts = operations.map((row) => {
      const data=clone(objectValue(row.data));
      const original=row.kind==='refund' && row.originalOperationId ? originalById.get(row.originalOperationId) : undefined;
      const before=row.kind==='refund' && row.originalOperationId ? refundedBefore.get(row.originalOperationId)||0 : 0;
      if(row.kind==='refund' && row.originalOperationId && row.status==='completed')
        refundedBefore.set(row.originalOperationId,money(before+money(data.serviceAmount)));
      return {row,data,original,before};
    });
    const operationRows=await mapProfessionalDepositPlans(operationDrafts,async ({row,data,original,before})=>{
      if(!data.depositDiscount && row.kind==='payment')
        data.depositDiscount=await planProfessionalDepositDiscountPayment(data.priceCondition,data.settlement,data.serviceAmount);
      if(!data.depositDiscount && original)
        data.depositDiscount=await planProfessionalDepositDiscountRefund(objectValue(original.data),data.serviceAmount,before);
      if(positionProjection.has(row.operationId)){
        const parts=positionProjection.get(row.operationId);
        const detailed=parts?await planProfessionalDepositPositionDetails(parts,data,row.kind,accountingByOperation.get(row.operationId)||[]):null;
        data.positionMovements=detailed?.map(part=>({...part,articleClass:articleIdentityForRoute(articleCatalog,part.route)}))??null;
      }
      const accounting=accountingByOperation.get(row.operationId);
      if (accounting?.length) data.depositAccounting=accounting;
      return {operationId:row.operationId,kind:row.kind,status:row.status,source:{type:row.sourceType,id:row.sourceId},
        originalOperationId:row.originalOperationId,occurredAt:row.occurredAt.toISOString(),recordedAt:row.createdAt.toISOString(),data};
    });
    const operationById = new Map(operations.map((operation) => [operation.id, operation.operationId]));
    const ledgerRows = ledger.map((row,index) => ({
      entryId: row.entryId,
      operationId: operationById.get(row.financeOperationId) || '',
      walletId: row.walletId,
      walletName: text(objectValue(row.data).walletName),
      direction: row.direction,
      economicType: row.economicType,
      amount: numberValue(row.amount),
      occurredAt: row.occurredAt.toISOString(),
      recordedAt: row.createdAt.toISOString(),
      source: { type: row.sourceType, id: row.sourceId },
      component: text(objectValue(row.data).component),
      relatedOperationId: text(objectValue(row.data).relatedOperationId),
      ...articleFor(row),
      articleClass: classified[index],
      ...(objectValue(row.data).positionIndex!=null?{positionIndex:objectValue(row.data).positionIndex,positionTotal:objectValue(row.data).positionTotal,positionQuantity:objectValue(row.data).positionQuantity,partial:objectValue(row.data).partial===true}:{}),
      lineName: text(objectValue(row.data).lineName),
      quantity: objectValue(row.data).quantity == null ? null : numberValue(objectValue(row.data).quantity),
      unitPrice: objectValue(row.data).unitPrice == null ? null : money(objectValue(row.data).unitPrice),
      note: row.economicType === 'DEPOSIT_RECEIVED' ? '' : text(objectValue(row.data).note),
    }));
    return {
      version: 8,
      articles: articles.filter(row=>!row.archivedAt&&!RETIRED_SYSTEM_ARTICLE_KEYS.has(row.systemKey)).map((row) => this.articleDto(row)),
      articleCatalog,
      settlements: settlements.map((row) => ({ source: { type: row.sourceType, id: row.sourceId }, settlement: clone(row.data), recordedAt: row.createdAt.toISOString(), updatedAt: row.updatedAt.toISOString() })),
      operations: operationRows,
      ledger: ledgerRows,
    };
  }
}
