import { BadRequestException, Controller, ForbiddenException, Get, Param, Post, Req, UseGuards } from '@nestjs/common';
import type { Request } from 'express';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { EmailVerificationService } from '../email-verification/email-verification.service';
import { PrismaService } from '../prisma.service';
import { SaasAccessService } from '../saas-access/saas-access.service';

type OwnerRequest = Request & { auth?: { platformAccountId: string; tenantId: string; role: string } };

// A Professional can request delivery to the existing User email only.
// Neither the address, account identity nor the verification token is taken
// from the request body or returned to the Professional.
@Controller('online-booking/owner/people/:personKey/email-verification')
@UseGuards(JwtAuthGuard)
export class ProfessionalAccountEmailVerificationController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly verification: EmailVerificationService,
    private readonly access: SaasAccessService,
  ) {}

  private async linkedAccount(request: OwnerRequest, personKey: string): Promise<string | null> {
    const {tenantId,platformAccountId}=request.auth!;
    const membership=await this.prisma.membership.findUnique({
      where:{tenantId_platformAccountId:{tenantId,platformAccountId}},
      select:{role:true},
    });
    if(membership?.role!=='OWNER')throw new ForbiddenException('Нет доступа к контакту');
    const person=await this.prisma.person.findUnique({
      where:{tenantId_key:{tenantId,key:personKey}},
      select:{data:true},
    });
    const data=person?.data as {accounts?:unknown[]} | null;
    const ids=[...new Set((Array.isArray(data?.accounts)?data.accounts:[])
      .filter((id):id is string=>typeof id==='string').map(id=>id.trim()).filter(Boolean))];
    if(ids.length!==1)return null;
    // The card alone is editable by Professional. Require the active,
    // account-owned relationship as independent proof of this tenant.
    const link=await this.prisma.accountTenantLink.findUnique({
      where:{accountId_tenantId:{accountId:ids[0],tenantId}},
      select:{accountId:true},
    });
    return link?.accountId||null;
  }

  @Get()
  async status(@Req() request:OwnerRequest,@Param('personKey') personKey:string) {
    const accountId=await this.linkedAccount(request,personKey);
    if(!accountId)return {state:'unavailable'};
    const status=await this.verification.statusAccount(accountId);
    if(!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(status.email))return {state:'missing'};
    return {state:status.verified?'confirmed':'pending'};
  }

  @Post('request')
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
