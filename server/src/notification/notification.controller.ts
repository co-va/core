import { BadRequestException, Body, Controller, ForbiddenException, Get, Param, Post, Put, Query, Req, UseGuards } from '@nestjs/common';
import type { Request } from 'express';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { NotificationDeliveryLogService } from './notification-delivery-log.service';
import { SaasAccessService } from '../saas-access/saas-access.service';
import { notificationCatalogForCapabilities } from './notification-events';
import { NotificationEventService } from './notification-event.service';
import { ProfessionalServiceNoticeService } from './professional-service-notice.service';

type OwnerRequest = Request & { auth?: { platformAccountId: string; tenantId: string; role: string } };

@Controller('notifications')
@UseGuards(JwtAuthGuard)
export class NotificationController {
  constructor(
    private readonly notifications: NotificationEventService,
    private readonly professionalNotices: ProfessionalServiceNoticeService,
    private readonly deliveryLog: NotificationDeliveryLogService,
    private readonly access: SaasAccessService,
  ) {}

  private async allowedCatalog(tenantId: string) {
    const access = await this.access.resolveTenantAccess(tenantId);
    return notificationCatalogForCapabilities(access.capabilities);
  }

  private async requireConfigurableEvent(tenantId: string, eventType: string) {
    if (eventType === '__delivery__') return;
    if (!this.notifications.catalog().some(event => event.type === eventType))
      throw new BadRequestException('Неизвестный тип сервисного уведомления');
    if (!(await this.allowedCatalog(tenantId)).some(event => event.type === eventType))
      throw new ForbiddenException('Нет доступа к настройке этого уведомления');
  }

  @Get('catalog')
  catalog(@Req() request: OwnerRequest) {
    return this.allowedCatalog(request.auth!.tenantId);
  }

  @Get('service-notices')
  serviceNotices(@Req() request: OwnerRequest) {
    return this.professionalNotices.list(request.auth!.tenantId, request.auth!.platformAccountId);
  }

  @Post('service-notices/:noticeId/read')
  readServiceNotice(@Req() request: OwnerRequest, @Param('noticeId') noticeId: string) {
    return this.professionalNotices.markRead(request.auth!.tenantId, request.auth!.platformAccountId, noticeId);
  }

  @Get('delivery-log')
  listDeliveryLog(@Req() request: OwnerRequest, @Query() query: Record<string, unknown>) {
    return this.deliveryLog.list(request.auth!.tenantId, request.auth!.platformAccountId, query);
  }

  @Get('routing')
  async routing(@Req() request: OwnerRequest) {
    const tenantId = request.auth!.tenantId;
    return this.notifications.listPolicies(tenantId, (await this.allowedCatalog(tenantId)).map(event => event.type));
  }

  @Put('routing')
  async setAllRouting(
    @Req() request: OwnerRequest,
    @Body() body: { enabled?: unknown },
  ) {
    const tenantId = request.auth!.tenantId;
    return this.notifications.setAllEnabled(tenantId, body?.enabled, (await this.allowedCatalog(tenantId)).map(event => event.type));
  }

  @Get('routing/:eventType')
  async routingPolicy(
    @Req() request: OwnerRequest,
    @Param('eventType') eventType: string,
  ) {
    await this.requireConfigurableEvent(request.auth!.tenantId, eventType);
    return this.notifications.getPolicy(request.auth!.tenantId, eventType);
  }

  @Put('routing/:eventType')
  async saveRouting(
    @Req() request: OwnerRequest,
    @Param('eventType') eventType: string,
    @Body() body: { enabled?: unknown; mode?: unknown; channels?: unknown; titleTemplate?: unknown; bodyTemplate?: unknown; reminderMinutes?: unknown; delayMinutes?: unknown },
  ) {
    await this.requireConfigurableEvent(request.auth!.tenantId, eventType);
    return this.notifications.savePolicy(request.auth!.tenantId, eventType, body || {});
  }
}
