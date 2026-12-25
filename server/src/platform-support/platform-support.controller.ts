import {Body,Controller,Get,Param,Post,Query,Req,UseGuards} from '@nestjs/common';
import type {Request} from 'express';
import {AccountGuard} from '../account/account.guard';
import {JwtAuthGuard} from '../auth/jwt-auth.guard';
import {PlatformAdminGuard} from '../saas-admin/platform-admin.guard';
import {PlatformSupportService} from './platform-support.service';

type UserRequest=Request&{accountAuth:{accountId:string}};
type ProfessionalRequest=Request&{auth:{platformAccountId:string;tenantId:string};platformAdminId?:string};
type SendInput={body?:unknown;attachments?:unknown;clientMessageId?:unknown;channel?:unknown};

@Controller('account/support')
@UseGuards(AccountGuard)
export class AccountSupportController{
  constructor(private readonly support:PlatformSupportService){}
  @Get() summary(@Req() r:UserRequest){return this.support.summary({accountId:r.accountAuth.accountId});}
  @Get('messages') messages(@Req() r:UserRequest,@Query('limit') limit='300',@Query('q') q=''){return this.support.messages({accountId:r.accountAuth.accountId},limit,q);}
  @Post('messages') send(@Req() r:UserRequest,@Body() body:SendInput){return this.support.send({accountId:r.accountAuth.accountId},body);}
  @Post('read') read(@Req() r:UserRequest,@Body() body:{messageIds?:unknown}){return this.support.read({accountId:r.accountAuth.accountId},body?.messageIds);}
}

@Controller('platform-support')
@UseGuards(JwtAuthGuard)
export class ProfessionalSupportController{
  constructor(private readonly support:PlatformSupportService){}
  private subject(r:ProfessionalRequest){return this.support.professional(r.auth.platformAccountId,r.auth.tenantId);}
  @Get() async summary(@Req() r:ProfessionalRequest){return this.support.summary(await this.subject(r));}
  @Get('messages') async messages(@Req() r:ProfessionalRequest,@Query('limit') limit='300',@Query('q') q=''){return this.support.messages(await this.subject(r),limit,q);}
  @Post('messages') async send(@Req() r:ProfessionalRequest,@Body() body:SendInput){return this.support.send(await this.subject(r),body);}
  @Post('read') async read(@Req() r:ProfessionalRequest,@Body() body:{messageIds?:unknown}){return this.support.read(await this.subject(r),body?.messageIds);}
}

@Controller('saas-admin/support')
@UseGuards(JwtAuthGuard,PlatformAdminGuard)
export class AdminSupportController{
  constructor(private readonly support:PlatformSupportService){}
  @Get() list(){return this.support.adminList();}
  @Get(':threadId/messages') messages(@Param('threadId') id:string,@Query('limit') limit='300',@Query('q') q=''){return this.support.adminMessages(id,limit,q);}
  @Get(':threadId/channels') channels(@Param('threadId') id:string){return this.support.adminChannels(id);}
  @Post(':threadId/read') read(@Param('threadId') id:string,@Body() body:{messageIds?:unknown}){return this.support.adminRead(id,body?.messageIds);}
  @Post(':threadId/messages') send(@Req() r:ProfessionalRequest,@Param('threadId') id:string,@Body() body:SendInput){return this.support.adminSend(id,r.platformAdminId!,body);}
}
