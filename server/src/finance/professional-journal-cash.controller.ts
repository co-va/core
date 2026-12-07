import {BadRequestException,Body,ConflictException,Controller,ForbiddenException,Get,Headers,NotFoundException,Param,Post,Req,UseGuards}
  from '@nestjs/common';
import type {Request} from 'express';
import {timingSafeEqual} from 'node:crypto';
import {JwtAuthGuard} from '../auth/jwt-auth.guard';
import {PrismaService} from '../prisma.service';
import {readProfessionalRecordStockFacts} from '../inventory/professional-record-stock-facts';
import {persistProfessionalJournalCashFacts,readProfessionalJournalCashFacts} from './professional-journal-cash-storage';

type AuthRequest=Request&{auth?:{tenantId:string;platformAccountId:string}};
const allowedId=/^[a-zA-Z0-9_-]{1,160}$/;

@Controller('internal/professional/journal-cash')
@UseGuards(JwtAuthGuard)
export class ProfessionalJournalCashController {
  constructor(private readonly prisma:PrismaService){}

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
      return {...facts,tenantId};
    },{isolationLevel:'RepeatableRead'});
  }

  // This is a read operation; POST lets the caller supply the full item
  // selection without putting the user's recipe positions in access logs.
  @Post(':recordId/stock-facts')
  async stockFacts(@Req() req:AuthRequest,@Headers('x-professional-journal-key') key:string,
    @Param('recordId') recordId:string,@Body() input:{itemIds?:unknown}){
    const {tenantId}=await this.scope(req,key,recordId);
    const ids=input?.itemIds;
    if(!Array.isArray(ids)||ids.length>1200||!ids.every(id=>typeof id==='string'&&id.length>0&&id.length<=200&&id.trim()===id))
      throw new BadRequestException('Некорректные складские позиции.');
    return this.prisma.$transaction(async tx=>{
      const facts=await readProfessionalRecordStockFacts(tx,tenantId,recordId,ids);
      if(!facts)throw new NotFoundException();
      return facts;
    },{isolationLevel:'RepeatableRead'});
  }

  @Post(':recordId')
  async commit(@Req() req:AuthRequest,@Headers('x-professional-journal-key') key:string,@Param('recordId') recordId:string,@Body() plan:unknown){
    const {tenantId}=await this.scope(req,key,recordId);
    try{return await persistProfessionalJournalCashFacts(this.prisma,tenantId,recordId,plan);}
    catch(e){
      const err=e as {message?:string;code?:string};
      if(err.code==='P2034'||err.code==='P2002'||/^(PAYMENT_|INVALID_PAYMENT_)/.test(err.message??''))
        throw new ConflictException('Платёж или запись изменились. Обновите Журнал.');
      throw e;
    }
  }
}
