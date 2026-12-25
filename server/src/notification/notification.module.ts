import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { SaasAccessModule } from '../saas-access/saas-access.module';
import { ProfessionalPushModule } from '../push/professional-push.module';
import { TransactionalEmailModule } from '../transactional-email/transactional-email.module';
import { TenantDocumentArchiveModule } from '../tenant-document-archive/tenant-document-archive.module';
import { PrismaService } from '../prisma.service';
import { NotificationDeliveryLogService } from './notification-delivery-log.service';
import { NotificationController } from './notification.controller';
import { NotificationEventService } from './notification-event.service';
import { NotificationReminderService } from './notification-reminder.service';
import { NotificationService } from './notification.service';
import { ProfessionalServiceNoticeService } from './professional-service-notice.service';
import { ProfessionalServiceEmailOutboxWorker } from './professional-service-email-outbox.worker';
import { WebPushService } from './web-push.service';
import { NotificationDelayedEventWorker } from './notification-delayed-event.worker';
import { PersonalReminderService } from './personal-reminder.service';

@Module({
  imports: [AuthModule, SaasAccessModule, ProfessionalPushModule, TenantDocumentArchiveModule, TransactionalEmailModule],
  controllers: [NotificationController],
  providers: [
    NotificationService,
    NotificationDeliveryLogService,
    NotificationEventService,
    NotificationDelayedEventWorker,
    NotificationReminderService,
    PersonalReminderService,
    ProfessionalServiceNoticeService,
    ProfessionalServiceEmailOutboxWorker,
    WebPushService,
    PrismaService,
  ],
  exports: [NotificationService, NotificationEventService, ProfessionalServiceNoticeService, WebPushService],
})
export class NotificationModule {}
