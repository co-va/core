import { Controller, Get, Req, UseGuards } from '@nestjs/common';
import type { Request } from 'express';
import { AccountGuard } from '../account/account.guard';
import { PreliminaryBookingService } from './preliminary-booking.service';

type AccountRequest = Request & { accountAuth?: { accountId: string; tenantId: string } };

@Controller('account')
@UseGuards(AccountGuard)
export class AccountPreliminaryBookingController {
  constructor(private readonly preliminary: PreliminaryBookingService) {}

  @Get('preliminary-bookings')
  list(@Req() request: AccountRequest) {
    return this.preliminary.listForAccount(request.accountAuth!.accountId);
  }
}
