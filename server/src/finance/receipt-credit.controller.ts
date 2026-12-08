import {
  BadRequestException, Body, ConflictException, Controller, ForbiddenException, Get, NotFoundException,
  Param, Post, Req, UseGuards,
} from '@nestjs/common';
import { createHash } from 'node:crypto';
import type { Request } from 'express';
import { zonedDateTimeParts } from '../../../core/time/zone.js';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { PrismaService } from '../prisma.service';
import { planProfessionalReceiptDestinations } from './professional-payment-plan';
import { storeExistingReceiptInDeposit, storeExistingReceiptInPersonalAccount } from './receipt-credit-destinations';

type Auth = { tenantId: string; platformAccountId: string; };
type BrowserRequest = Request & { auth?: Auth };
type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj => v && typeof v === 'object' && !Array.isArray(v) ? v as Obj : {};
const text = (v: unknown) => typeof v === 'string' ? v.trim() : '';
const idPattern = /^[a-zA-Z0-9_-]{1,160}$/;
const requestPattern = /^[a-zA-Z0-9][a-zA-Z0-9_-]{9,127}$/;
const depositKey = (id: string) => 'program:deposit:'+encodeURIComponent(id);
const cents = (value: number) => Math.round(value*100);

@Controller('finance/payment-credits')
@UseGuards(JwtAuthGuard)
export class ReceiptCreditController {
  constructor(private readonly prisma: PrismaService) {}

  private async actor(request: BrowserRequest, operationId: string) {
    if (!idPattern.test(operationId)) throw new NotFoundException();
    const auth = request.auth;
    if (!auth) throw new ForbiddenException();
    const member = await this.prisma.membership.findUnique({
      where:{tenantId_platformAccountId:{tenantId:auth.tenantId,platformAccountId:auth.platformAccountId}},
      select:{role:true},
    });
    if (member?.role !== 'OWNER') throw new ForbiddenException();
    return auth;
  }

  private async snapshot({tenantId}: Auth, operationId: string) {
    const receipt=await this.prisma.financeOperation.findUnique({
      where:{tenantId_operationId:{tenantId,operationId}},include:{ledgerEntries:true},
    });
    if (!receipt) throw new NotFoundException();
    const data=obj(receipt.data), previous=obj(data.receiptCredit);
    if (text(previous.requestId)) {
      return { kind:'applied' as const, requestId:text(previous.requestId),
        destination:previous.destination === 'personal-account' ? 'personal-account' : depositKey(text(previous.targetKey)) };
    }
    if (receipt.sourceType!=='record' || receipt.kind!=='payment') throw new NotFoundException();
    const [record, related, programs] = await Promise.all([
      this.prisma.record.findUnique({where:{tenantId_recordId:{tenantId,recordId:receipt.sourceId}}}),
      this.prisma.financeOperation.findFirst({where:{tenantId,originalOperationId:operationId},select:{id:true}}),
      this.prisma.loyaltyDepositProgram.findMany({where:{tenantId},orderBy:{createdAt:'asc'}}),
    ]);
    if (!record) throw new NotFoundException();
    const recordData=obj(record.data), person=obj(recordData.person);
    const personKey=text(person.key)||text(person.personKey)||text(person.id);
    if (!personKey) throw new NotFoundException();
    const workplaceId=text(recordData.workplaceId);
    const workplace=workplaceId ? await this.prisma.workplace.findUnique({
      where:{tenantId_key:{tenantId,key:workplaceId}},select:{timeZone:true},
    }) : null;
    const now=new Date();
    const businessDay=zonedDateTimeParts(now,workplace?.timeZone || undefined).date;
    const amount=Number(data.serviceAmount), tips=Number(data.tips??0);
    const entries=receipt.ledgerEntries.slice().sort((a,b)=>a.id.localeCompare(b.id));
    const cashEligible=receipt.status==='completed' && receipt.occurredAt<=now
      && Number.isFinite(amount) && amount>0 && Number.isSafeInteger(cents(amount))
      && tips===0 && Number(data.personalAccountAmount??0)===0 && !obj(data.depositDiscount).depositId
      && !(Array.isArray(data.depositAllocations) && data.depositAllocations.length) && !related
      && entries.length>0 && entries.every(entry=>entry.direction==='IN' && Boolean(entry.walletId)
        && entry.sourceType==='record' && entry.sourceId===receipt.sourceId
        && entry.occurredAt.getTime()===receipt.occurredAt.getTime()
        && ['SERVICE_PREPAYMENT','SERVICE_REVENUE'].includes(entry.economicType) && Number(entry.amount)>0)
      && entries.reduce((sum,row)=>sum+cents(Number(row.amount)),0)===cents(amount);
    const facts={tenantId,recordId:receipt.sourceId,personKey,receiptId:operationId,
      amount,occurredAt:receipt.occurredAt.toISOString(),revisionAt:receipt.updatedAt.toISOString(),
      ledger:entries.map(entry=>({id:entry.id,walletId:entry.walletId,amount:Number(entry.amount),occurredAt:entry.occurredAt.toISOString()}))};
    const expectedFingerprint=createHash('sha256').update(JSON.stringify(facts)).digest('hex');
    const allowed=cashEligible
      ? await planProfessionalReceiptDestinations(amount,businessDay,true,programs)
      : {personalAccount:false,indexes:[]};
    const available=allowed.indexes.map(index=>programs[index]);
    return {kind:'cash' as const, facts, expectedFingerprint, allowed, available};
  }

  @Get(':operationId')
  async choices(@Req() req: BrowserRequest,@Param('operationId') operationId: string) {
    const found=await this.snapshot(await this.actor(req,operationId),operationId);
    if (found.kind==='applied') return {operationId,targets:[]};
    return {operationId,targets:[
      ...(found.allowed.personalAccount?[{value:'personal-account',label:'Личный счёт'}]:[]),
      ...found.available.map(row=>({value:depositKey(row.programId),label:text(obj(row.data).name)})),
    ]};
  }

  @Post(':operationId')
  async commit(@Req() req: BrowserRequest,@Param('operationId') operationId: string,@Body() value: unknown) {
    const auth=await this.actor(req,operationId), input=obj(value);
    const requestId=text(input.requestId), destination=text(input.destination);
    if (!requestPattern.test(requestId) || !destination || destination.length>200 ||
        Object.keys(input).some(key=>key!=='requestId'&&key!=='destination'))
      throw new BadRequestException('Некорректный зачёт платежа');
    const found=await this.snapshot(auth,operationId);
    if (found.kind==='applied') {
      if (found.requestId===requestId && found.destination===destination) return {operationId,replayed:true};
      throw new ConflictException('Платёж уже зачтён.');
    }
    if (!found.allowed.personalAccount) throw new ConflictException('Этот платёж нельзя перенести.');
    const {facts,expectedFingerprint}=found;
    const base={tenantId:auth.tenantId,actorId:auth.platformAccountId,operationId,recordId:facts.recordId,
      personKey:facts.personKey,requestId,expectedFingerprint,expectedRevisionAt:facts.revisionAt,
      expectedReceivedAt:facts.occurredAt,expectedAmount:facts.amount};
    if (destination==='personal-account') {
      return this.storage(operationId,()=>storeExistingReceiptInPersonalAccount(this.prisma,
        {...base,destination:'personal-account',expectedTarget:facts.personKey}));
    }
    const row=found.available.find(program=>depositKey(program.programId)===destination);
    if (!row) throw new ConflictException('Программа больше недоступна для этой суммы.');
    return this.storage(operationId,()=>storeExistingReceiptInDeposit(this.prisma,
      {...base,destination:'deposit',expectedTarget:row.programId,expectedProgramRevisionAt:row.updatedAt.toISOString()}));
  }

  private async storage(operationId: string, work: () => ReturnType<typeof storeExistingReceiptInDeposit>) {
    try {
      const result=await work();
      return {operationId,replayed:result.replayed};
    } catch (e) {
      const error=e as {message?:string;code?:string};
      if (error.code==='P2034' || /^(RECEIPT_|CREDIT_|INVALID_CASH_AMOUNT|INVALID_RECEIPT_LEDGER)/.test(error.message??''))
        throw new ConflictException('Платёж изменился. Откройте его заново.');
      throw e;
    }
  }
}
