import { BadRequestException, Controller, ForbiddenException, Get, Param, Post, Req, UseGuards } from '@nestjs/common';
import type { Request } from 'express';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { EmailVerificationService } from '../email-verification/email-verification.service';
import { PrismaService } from '../prisma.service';
import { SaasAccessService } from '../saas-access/saas-access.service';

type OwnerRequest = Request & { auth?: { platformAccountId: string; tenantId: string; role: string } };

// A Professional can request delivery to the existing User email only.
// The request body cannot choose the recipient, account or token. Only the
// active linked account's existing email is returned for matching the form.
@Controller('online-booking/owner/people')
@UseGuards(JwtAuthGuard)
export class ProfessionalAccountEmailVerificationController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly verification: EmailVerificationService,
    private readonly access: SaasAccessService,
  ) {}

  private async assertOwner(request:OwnerRequest) {
    const {tenantId,platformAccountId}=request.auth!;
    const membership=await this.prisma.membership.findUnique({
      where:{tenantId_platformAccountId:{tenantId,platformAccountId}},
      select:{role:true},
    });
    if(membership?.role!=='OWNER')throw new ForbiddenException('Нет доступа к контакту');
    return tenantId;
  }

  private accountId(data:unknown) {
    const values=(data as {accounts?:unknown[]} | null)?.accounts;
    const ids=[...new Set((Array.isArray(values)?values:[])
      .filter((id):id is string=>typeof id==='string').map(id=>id.trim()).filter(Boolean))];
    return ids.length===1?ids[0]:null;
  }

  private async linkedAccount(request: OwnerRequest, personKey: string): Promise<string | null> {
    const tenantId=await this.assertOwner(request);
    const person=await this.prisma.person.findUnique({
      where:{tenantId_key:{tenantId,key:personKey}},
      select:{data:true},
    });
    const id=this.accountId(person?.data);
    if(!id)return null;
    // The card alone is editable by Professional. Require the active,
    // account-owned relationship as independent proof of this tenant.
    const link=await this.prisma.accountTenantLink.findUnique({
      where:{accountId_tenantId:{accountId:id,tenantId}},
      select:{accountId:true},
    });
    return link?.accountId||null;
  }

  // One bounded read for the Contacts filter/sort, only currently linked
  // accounts; unknown, absent and unconfirmed are never conflated.
  @Get('email-verification')
  async list(@Req() request:OwnerRequest) {
    const tenantId=await this.assertOwner(request);
    const people=await this.prisma.person.findMany({where:{tenantId},select:{key:true,data:true}});
    const ids=[...new Set(people.map(person=>this.accountId(person.data)).filter((id):id is string=>Boolean(id)))];
    if(!ids.length)return {statuses:[]};
    const accounts=await this.prisma.$queryRaw<Array<{id:string;email:string;emailVerifiedAt:Date|null}>>`
      SELECT a.id,a.email,a."emailVerifiedAt" FROM "Account" a
      JOIN "AccountTenantLink" link ON link."accountId"=a.id AND link."tenantId"=${tenantId}
      WHERE a.id=ANY(${ids}::text[])
    `;
    const byId=new Map(accounts.map(account=>[account.id,account]));
    return {statuses:people.flatMap(person=>{
      const id=this.accountId(person.data),account=id?byId.get(id):undefined;
      if(!account)return [];
      const state=!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(account.email).trim())?'missing':account.emailVerifiedAt?'confirmed':'pending';
      return [{personKey:person.key,state}];
    })};
  }

  @Get(':personKey/email-verification')
  async status(@Req() request:OwnerRequest,@Param('personKey') personKey:string) {
    const accountId=await this.linkedAccount(request,personKey);
    if(!accountId)return {state:'unavailable'};
    const status=await this.verification.statusAccount(accountId);
    if(!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(status.email))return {state:'missing'};
    return status.verified?{state:'confirmed'}:{state:'pending',email:status.email};
  }

  @Post(':personKey/email-verification/request')
  async send(@Req() request:OwnerRequest,@Param('personKey') personKey:string) {
    const accountId=await this.linkedAccount(request,personKey);
    if(!accountId)throw new BadRequestException('Нет однозначной связи с аккаунтом клиента');
    await this.access.assertRealOperationsAllowed(request.auth!.tenantId);
    const status=await this.verification.statusAccount(accountId);
    if(!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(status.email))
      throw new BadRequestException('В аккаунте клиента нет действующего email');
    return this.verification.requestAccount(accountId);
  }
}
