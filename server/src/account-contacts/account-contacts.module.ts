import { NotificationModule } from '../notification/notification.module';
import { AccountRecordReminderWorker } from './account-record-reminder.worker';
import { Module } from '@nestjs/common';
import { AccountGuard } from '../account/account.guard';
import { AuthModule } from '../auth/auth.module';
import { EmailVerificationModule } from '../email-verification/email-verification.module';
import { LoyaltyModule } from '../loyalty/loyalty.module';
import { PrismaService } from '../prisma.service';
import { RecordModule } from '../record/record.module';
import { TenantDocumentArchiveModule } from '../tenant-document-archive/tenant-document-archive.module';
import { BusinessStateModule } from '../business-state/business-state.module';
import { CommunicationModule } from '../communication/communication.module';
import { SaasAccessModule } from '../saas-access/saas-access.module';
import { AccountMessengerController } from './account-messenger.controller';
import { AccountContactsController } from './account-contacts.controller';
import { AccountContactsService } from './account-contacts.service';

@Module({
  imports: [AuthModule, EmailVerificationModule, LoyaltyModule, RecordModule, TenantDocumentArchiveModule, NotificationModule, CommunicationModule, SaasAccessModule, BusinessStateModule],
  controllers: [AccountContactsController, AccountMessengerController],
  providers: [AccountContactsService, AccountRecordReminderWorker, AccountGuard, PrismaService],
})
export class AccountContactsModule {}
