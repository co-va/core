import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { PreliminaryBookingService } from './preliminary-booking.service';
import type { Request } from 'express';
import { Body, Controller, Param, Post, Get, Delete, Req, UseGuards } from '@nestjs/common';
import { NotificationEventService } from '../notification/notification-event.service';
import { BookingFlowService } from './booking-flow.service';

@Controller('online-booking')
export class BookingFlowController {
  constructor(
    private readonly flow: BookingFlowService,
    private readonly notifications: NotificationEventService,
    private readonly preliminary: PreliminaryBookingService,
  ) {}

  @Post(':tenantId/booking-state')
  bookingState(@Param('tenantId') tenantId: string, @Body() body: Record<string, any>) {
    return this.flow.bookingState(tenantId, body || {});
  }

  @Post(':tenantId/preliminary')
  createPreliminary(@Param('tenantId') tenantId:string,@Body() body:Record<string,any>) {
    return this.flow.createPreliminary(tenantId,body||{});
  }

  @Post(':tenantId/preliminary/resume')
  resumePreliminary(@Param('tenantId') tenantId:string,@Body() body:Record<string,any>) {
    return this.preliminary.resume(tenantId,body?.token);
  }

  @Get('owner/preliminary')
  @UseGuards(JwtAuthGuard)
  listPreliminary(@Req() request:Request & {auth?:{tenantId:string}}) {
    return this.preliminary.list(request.auth!.tenantId);
  }

  @Delete('owner/preliminary/:id/participants/:participantId')
  @UseGuards(JwtAuthGuard)
  removePreliminaryParticipant(@Req() request:Request & {auth?:{tenantId:string}},@Param('id') id:string,@Param('participantId') participantId:string) {
    return this.preliminary.removeParticipant(request.auth!.tenantId,id,participantId);
  }

  @Post(':tenantId/confirm')
  async confirm(@Param('tenantId') tenantId: string, @Body() body: Record<string, any>) {
    const result = await this.flow.confirm(tenantId, body || {});
    const date = String(result?.date || '').slice(0, 10);
    const time = String(result?.from || '');
    const workplaceKey = String(result?.workplaceKey || '');
    const records = Array.isArray(result?.records) ? result.records : [];
    const recordIds = records.map((record: any) => String(record?.id || '')).filter(Boolean);
    const firstRecordId = recordIds[0] || '';

    await Promise.allSettled([
      this.notifications.createEventForTenantOwner(tenantId, {
        type: 'booking.created',
        entityType: 'record',
        entityId: firstRecordId,
        factKey: firstRecordId ? 'record:' + firstRecordId : undefined,
        context: { date, time, workplace: workplaceKey },
        metadata: {
          bookingSessionId: String(result?.bookingSessionId || ''),
          recordIds,
          date,
          time,
          workplaceKey,
          source: 'online-booking',
        },
      }),
      ...records.map((record: any) => this.notifications.createEventForPerson(tenantId, record?.person || {}, {
        type: 'booking.created',
        entityType: 'record',
        entityId: String(record?.id || ''),
        factKey: record?.id ? 'record:' + String(record.id) : undefined,
        context: {
          date,
          time: String(record?.from || time),
          workplace: workplaceKey,
          record: { id: String(record?.id || '') },
        },
      })),
    ]);
    return result;
  }
}