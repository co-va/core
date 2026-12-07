import {
  BadRequestException, Body, ConflictException, Controller, ForbiddenException, Get, Headers,
  NotFoundException, Param, Post, Req, UseGuards,
} from '@nestjs/common';
import { timingSafeEqual } from 'node:crypto';
import type { Request } from 'express';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { PrismaService } from '../prisma.service';
import { storeExistingReceiptInDeposit, storeExistingReceiptInPersonalAccount } from './receipt-credit-destinations';

type Auth = { tenantId: string; platformAccountId: string };
type BrowserRequest = Request & { auth?: Auth };
type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj => v && typeof v === 'object' && !Array.isArray(v) ? v as Obj : {};
const text = (v: unknown) => typeof v === 'string' ? v.trim() : '';
const idPattern = /^[a-zA-Z0-9_-]{1,160}$/;
const requestPattern = /^[a-zA-Z0-9][a-zA-Z0-9_-]{9,127}$/;
function isTrustedCaller(received: string) {
  const secret = process.env.INTERNAL_PAYMENT_CREDIT_KEY ?? '';
  if (secret.length < 32 || !received || received.length > 512) return false;
  const a = Buffer.from(received), b = Buffer.from(secret);
  return a.length === b.length && timingSafeEqual(a,b);
}
function commandClock() {
  const timeZone = process.env.INTERNAL_PAYMENT_CREDIT_TIME_ZONE;
  if (!timeZone) throw new NotFoundException();
  const now = new Date();
  const parts = new Intl.DateTimeFormat('en-CA',{timeZone,year:'numeric',month:'2-digit',day:'2-digit'}).formatToParts(now);
  const piece = (type: string) => parts.find(part=>part.type===type)?.value;
  return { commandAt:now.toISOString(), businessDay:[piece('year'),piece('month'),piece('day')].join('-') };
}

// Internal platform persistence. Rules for choosing routes, dates and
// adjusting a visit stay in Professional; no parallel UI finance flow.
@Controller('internal/professional/payment-credits')
@UseGuards(JwtAuthGuard)
export class ReceiptCreditController {
  constructor(private readonly prisma: PrismaService) {}

  private async actor(request: BrowserRequest, secret: string, operationId: string) {
    if (!isTrustedCaller(secret) || !idPattern.test(operationId)) throw new NotFoundException();
    const auth = request.auth;
    if (!auth) throw new ForbiddenException();
    const membership = await this.prisma.membership.findUnique({
      where:{tenantId_platformAccountId:{tenantId:auth.tenantId,platformAccountId:auth.platformAccountId}},
      select:{role:true},
    });
    if (membership?.role !== 'OWNER') throw new ForbiddenException();
    return auth;
  }

  @Get(':operationId')
  async read(@Req() req: BrowserRequest, @Headers('x-professional-credit-key') secret: string,
    @Param('operationId') operationId: string) {
    const {tenantId}=await this.actor(req,secret,operationId);
    const clock=commandClock();
    const receipt=await this.prisma.financeOperation.findUnique({
      where:{tenantId_operationId:{tenantId,operationId}},include:{ledgerEntries:true},
    });
    if (!receipt) throw new NotFoundException();
    const data=obj(receipt.data), previous=obj(data.receiptCredit);
    if (text(previous.requestId)) {
      return { applied:{ operationId, requestId:text(previous.requestId),
        destination:previous.destination === 'personal-account' ? 'personal-account'
          : 'program:deposit:'+encodeURIComponent(text(previous.targetKey)) } };
    }
    if (receipt.sourceType!=='record' || receipt.kind!=='payment') throw new NotFoundException();
    const [record, related, programs] = await Promise.all([
      this.prisma.record.findUnique({where:{tenantId_recordId:{tenantId,recordId:receipt.sourceId}}}),
      this.prisma.financeOperation.findFirst({
        where:{tenantId,originalOperationId:operationId},select:{operationId:true},
      }),
      this.prisma.loyaltyDepositProgram.findMany({where:{tenantId},orderBy:{createdAt:'asc'}}),
    ]);
    if (!record) throw new NotFoundException();
    const person=obj(obj(record.data).person);
    const personKey=text(person.key)||text(person.personKey)||text(person.id);
    if (!personKey) throw new NotFoundException();
    const ledger=receipt.ledgerEntries.map(row=>({id:row.id,tenantId:row.tenantId,receiptId:operationId,
      walletId:row.walletId,direction:row.direction,amount:String(row.amount),economicType:row.economicType,
      occurredAt:row.occurredAt.toISOString()}));
    return {
      ...clock, tenantId, record:{id:receipt.sourceId,personKey}, ledger,
      receipt:{tenantId,id:operationId,recordId:receipt.sourceId,personKey,kind:receipt.kind,status:receipt.status,
        serviceAmount:Number(data.serviceAmount),tips:Number(data.tips??0),occurredAt:receipt.occurredAt.toISOString(),
        revisionAt:receipt.updatedAt.toISOString(),
        hasNonCashSources:Number(data.personalAccountAmount??0)>0 ||
          Array.isArray(data.depositAllocations) && data.depositAllocations.length>0},
      capabilities:{creditExistingReceipt:true},
      dependentOperations:related ? [related.operationId] : [],
      programs:programs.map(row=>({...obj(row.data),id:row.programId,revisionAt:row.updatedAt.toISOString()})),
    };
  }

  @Post(':operationId')
  async commit(@Req() req: BrowserRequest, @Headers('x-professional-credit-key') secret: string,
    @Param('operationId') operationId: string, @Body() value: unknown) {
    const {tenantId,platformAccountId}=await this.actor(req,secret,operationId);
    commandClock(); // Refuse to write without an explicit business time zone.
    const input=obj(value), plan=obj(input.plan), receipt=obj(plan.receipt), target=obj(plan.destination);
    const requestId=text(plan.requestId), expectedFingerprint=text(receipt.expectedFingerprint);
    const personKey=text(receipt.personKey), recordId=text(receipt.recordId);
    if (plan.preserveOriginalCash!==true || receipt.tenantId!==tenantId || receipt.receiptId!==operationId ||
        !personKey || !recordId || !requestPattern.test(requestId) || !/^[a-f0-9]{64}$/.test(expectedFingerprint) ||
        typeof receipt.amount!=='number' || receipt.amount<=0 || plan.newCashReceipt!==null || plan.visitSettlement!==null)
      throw new BadRequestException('Некорректный зачёт платежа');
    const base={tenantId,actorId:platformAccountId,operationId,personKey,recordId,requestId,expectedFingerprint,
      expectedRevisionAt:text(receipt.revisionAt),expectedReceivedAt:text(receipt.occurredAt),expectedAmount:receipt.amount};
    if (target.kind==='personal-account' && target.personKey===personKey) {
      return this.storage(() => storeExistingReceiptInPersonalAccount(this.prisma,
        {...base,destination:'personal-account',expectedTarget:personKey}));
    }
    const expectedTarget=text(target.programId), expectedProgramRevisionAt=text(input.expectedProgramRevisionAt);
    if (target.kind==='deposit-program' && expectedTarget && expectedProgramRevisionAt) {
      return this.storage(() => storeExistingReceiptInDeposit(this.prisma,
        {...base,destination:'deposit',expectedTarget,expectedProgramRevisionAt}));
    }
    throw new BadRequestException('Назначение недоступно');
  }

  private async storage(work: () => ReturnType<typeof storeExistingReceiptInDeposit>) {
    try { return await work(); }
    catch (e) {
      const error=e as {message?:string;code?:string};
      if (error.code==='P2034' || /^(RECEIPT_|CREDIT_|INVALID_CASH_AMOUNT|INVALID_RECEIPT_LEDGER)/.test(error.message??''))
        throw new ConflictException('Платёж изменился. Откройте его заново.');
      throw e;
    }
  }
}
