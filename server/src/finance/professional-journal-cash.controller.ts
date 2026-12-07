import {BadRequestException,Body,ConflictException,Controller,ForbiddenException,Get,Headers,NotFoundException,Param,Post,Req,UseGuards}
  from '@nestjs/common';
import type {Request} from 'express';
import {timingSafeEqual} from 'node:crypto';
import {JwtAuthGuard} from '../auth/jwt-auth.guard';
import {PrismaService} from '../prisma.service';
import {InventoryService} from '../inventory/inventory.service';
import {PaymentSettlementService} from './payment-settlement.service';
import {deleteRecordRowsInTx,setRecordHistoryActorInTx} from '../business-state/record-deletion-storage';
import {readProfessionalRecordStockFacts} from '../inventory/professional-record-stock-facts';
import {persistProfessionalJournalCashFacts,readProfessionalJournalCashFacts} from './professional-journal-cash-storage';

type AuthRequest=Request&{auth?:{tenantId:string;platformAccountId:string}};
const allowedId=/^[a-zA-Z0-9_-]{1,160}$/;

@Controller('internal/professional/journal-cash')
@UseGuards(JwtAuthGuard)
export class ProfessionalJournalCashController {
  constructor(private readonly prisma:PrismaService,private readonly inventory:InventoryService,private readonly settlements:PaymentSettlementService){}

  private async scope(req:AuthRequest, secret:string, id:string){
    const expected=process.env.INTERNAL_JOURNAL_CASH_KEY??'';
    const a=Buffer.from(secret||''),b=Buffer.from(expected);
    if(expected.length<32||a.length!==b.length||!timingSafeEqual(a,b)||!allowedId.test(id))throw new NotFoundException();
    const auth=req.auth;
    if(!auth)throw new ForbiddenException();
    const membership=await this.prisma.membership.findUnique({
      where:{tenantId_platformAccountId:{tenantId:auth.tenantId,platformAccountId:auth.platformAccountId}},
      select:{role:true},
    });
    if(membership?.role!=='OWNER')throw new ForbiddenException();
    return auth;
  }

  @Get(':recordId')
  async facts(@Req() req:AuthRequest,@Headers('x-professional-journal-key') key:string,@Param('recordId') recordId:string){
    const {tenantId}=await this.scope(req,key,recordId);
    return this.prisma.$transaction(async tx=>{
      const facts=await readProfessionalJournalCashFacts(tx,tenantId,recordId);
      if(!facts)throw new NotFoundException();
      return {...facts,tenantId,stockPostingAvailable:true};
    },{isolationLevel:'RepeatableRead'});
  }

  private stockItemIds(input:unknown):string[]{
    if(!Array.isArray(input)||input.length>1200||!input.every(id=>typeof id==='string'&&id.length>0&&id.length<=200&&id.trim()===id))
      throw new BadRequestException('Некорректные складские позиции.');
    return input;
  }

  // This is a read operation; POST lets the caller supply the full item
  // selection without putting the user's recipe positions in access logs.
  @Post(':recordId/stock-facts')
  async stockFacts(@Req() req:AuthRequest,@Headers('x-professional-journal-key') key:string,
    @Param('recordId') recordId:string,@Body() input:{itemIds?:unknown;saleEdit?:boolean}){
    const {tenantId}=await this.scope(req,key,recordId);
    const ids=this.stockItemIds(input?.itemIds);
    return this.prisma.$transaction(async tx=>{
      const facts=await readProfessionalRecordStockFacts(tx,tenantId,recordId,ids,{saleEdit:input?.saleEdit===true});
      if(!facts)throw new NotFoundException();
      return facts;
    },{isolationLevel:'RepeatableRead'});
  }

  @Post(':recordId/stock-commit')
  async commitStock(@Req() req:AuthRequest,@Headers('x-professional-journal-key') key:string,
    @Param('recordId') recordId:string,@Body() input:{itemIds?:unknown;plan?:unknown;saleEdit?:boolean}){
    const {tenantId}=await this.scope(req,key,recordId);
    const ids=this.stockItemIds(input?.itemIds);
    try {
      return await this.prisma.$transaction(tx=>this.inventory.persistProfessionalRecordStockPlanInTx(tx,
        tenantId,recordId,ids,input?.plan,{allowSaleEdit:input?.saleEdit===true}),{isolationLevel:'Serializable',timeout:12000});
    } catch (e) {
      if((e as {code?:string})?.code==='P2034')
        throw new ConflictException('Склад или запись изменились. Обновите Журнал.');
      throw e;
    }
  }

  @Post(':recordId/stock-delete')
  async deleteStock(@Req() req:AuthRequest,@Headers('x-professional-journal-key') key:string,
    @Param('recordId') recordId:string,@Body() input:{plan?:unknown}){
    const {tenantId,platformAccountId}=await this.scope(req,key,recordId);
    const plan=input?.plan as {recipe?:unknown}|undefined;
    if(plan?.recipe!==null)throw new BadRequestException('Некорректная отмена расхода.');
    try{
      return await this.prisma.$transaction(async tx=>{
        await setRecordHistoryActorInTx(tx,{platformAccountId,role:'OWNER'});
        await this.inventory.persistProfessionalRecordStockPlanInTx(tx,tenantId,recordId,[],plan,{allowSaleReturn:true});
        // Storage invariant: a deleted source cannot leave a warehouse
        // debit behind. It does not generate or repair the plan here.
        const residue=await tx.$queryRaw<Array<{id:string}>>`
          SELECT line."inventoryItemId" AS id
          FROM "InventoryMovementLine" line
          JOIN "InventoryMovement" movement ON movement.id=line."inventoryMovementId"
            AND movement."tenantId"=line."tenantId"
          WHERE line."tenantId"=${tenantId} AND movement."sourceId"=${recordId}
            AND movement."sourceType" IN ('record-sale','record-consumption')
          GROUP BY line."inventoryItemId",movement."sourceType",movement."procedureKey"
          HAVING SUM(CASE WHEN line.direction='OUT' THEN line.quantity ELSE -line.quantity END)<>0
            OR SUM(COALESCE(line."containerDelta",0))<>0 LIMIT 1`;
        if(residue.length)throw new ConflictException('Складской возврат неполный.');
        return deleteRecordRowsInTx(tx,tenantId,recordId);
      },{isolationLevel:'Serializable',timeout:12000});
    }catch(error){
      if((error as {code?:string})?.code==='P2034')throw new ConflictException('Склад или запись изменились. Обновите Журнал.');
      throw error;
    }
  }

  @Post(':recordId/payment-with-stock')
  async payWithStock(@Req() req:AuthRequest,@Headers('x-professional-journal-key') key:string,
    @Param('recordId') recordId:string,@Body() input:{payment?:{source?:{type?:string;id?:string}};stockPlan?:unknown}){
    const {tenantId}=await this.scope(req,key,recordId);
    if(input?.payment?.source?.type!=='record'||input.payment.source.id!==recordId)
      throw new BadRequestException('Неверная запись оплаты.');
    return this.settlements.recordPayment(tenantId,input.payment,async(tx,id)=>{
      if(id!==recordId||!input.stockPlan)throw new ConflictException('Нет подтверждённого плана расхода.');
      await this.inventory.persistProfessionalRecordStockPlanInTx(tx,tenantId,id,[],input.stockPlan);
    });
  }

  @Post(':recordId')
  async commit(@Req() req:AuthRequest,@Headers('x-professional-journal-key') key:string,@Param('recordId') recordId:string,@Body() plan:unknown){
    const {tenantId}=await this.scope(req,key,recordId);
    try{return await persistProfessionalJournalCashFacts(this.prisma,tenantId,recordId,plan,this.inventory);}
    catch(e){
      const err=e as {message?:string;code?:string};
      if(err.code==='P2034'||err.code==='P2002'||/^(PAYMENT_|INVALID_PAYMENT_)/.test(err.message??''))
        throw new ConflictException('Платёж или запись изменились. Обновите Журнал.');
      throw e;
    }
  }
}
