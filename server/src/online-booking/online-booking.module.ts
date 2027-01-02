import { AccountPreliminaryBookingController } from './account-preliminary-booking.controller';
import { PreliminaryBookingService } from './preliminary-booking.service';
import { Module } from '@nestjs/common';
import { AccountContactRecordService } from '../account/account-contact-record.service';
import { AccountGuard as CanonicalAccountGuard } from '../account/account.guard';
import { AccountRecordService } from '../account/account-record.service';
import { AccountRuntimeController } from '../account/account-runtime.controller';
import { AuthModule } from '../auth/auth.module';
import { BusinessStateModule } from '../business-state/business-state.module';
import { CommunicationModule } from '../communication/communication.module';
import { DocumentRegistryModule } from '../document-registry/document-registry.module';
import { EmailVerificationModule } from '../email-verification/email-verification.module';
import { EventModule } from '../event/event.module';
import { HistoryModule } from '../history/history.module';
import { NoteModule } from '../note/note.module';
import { TenantDocumentArchiveModule } from '../tenant-document-archive/tenant-document-archive.module';
import { NotificationModule } from '../notification/notification.module';
import { ProfileModule } from '../profile/profile.module';
import { PrismaService } from '../prisma.service';
import { TimeModule } from '../time/time.module';
import { RecordModule } from '../record/record.module';
import { ProcedureModule } from '../procedure/procedure.module';
import { FinanceModule } from '../finance/finance.module';
import { LoyaltyModule } from '../loyalty/loyalty.module';
import { AccountGuard } from './account.guard';
import { AccountBookingTargetsController } from './account-booking-targets.controller';
import { AccountCalendarController } from './account-calendar.controller';
import { AccountCalendarGoogleAdapter } from './account-calendar-google.adapter';
import { AccountCalendarService } from './account-calendar.service';
import { AccountCalendarYandexAdapter } from './account-calendar-yandex.adapter';
import { AccountDepositController } from './account-deposit.controller';
import { ProfessionalAccountEmailVerificationController } from './professional-account-email-verification.controller';
import { AccountEmailVerificationController } from './account-email-verification.controller';
import { AccountEventController } from './account-event.controller';
import { AccountNoteController } from './account-note.controller';
import { AccountPersonalAccountController } from './account-personal-account.controller';
import { AccountPushController } from './account-push.controller';
import { AccountSettingsController } from './account-settings.controller';
import { BookingConsentController } from './booking-consent.controller';
import { BookingPdnConsentGuard } from './booking-pdn-consent.guard';
import { BookingFlowController } from './booking-flow.controller';
import { BookingFlowService } from './booking-flow.service';
import { PersonIdentityService } from './person-identity.service';
import { OnlineBookingController } from './online-booking.controller';
import { OnlineBookingService } from './online-booking.service';
import { SaasAccessModule } from '../saas-access/saas-access.module';

@Module({
  imports: [AuthModule, HistoryModule, BusinessStateModule, CommunicationModule, DocumentRegistryModule, EmailVerificationModule, EventModule, NoteModule, TenantDocumentArchiveModule, NotificationModule, ProfileModule, TimeModule, RecordModule, ProcedureModule, FinanceModule, LoyaltyModule, SaasAccessModule],
  controllers: [AccountRuntimeController, AccountPreliminaryBookingController, OnlineBookingController, BookingFlowController, AccountBookingTargetsController, AccountCalendarController, AccountEmailVerificationController, ProfessionalAccountEmailVerificationController, AccountEventController, AccountNoteController, BookingConsentController, AccountSettingsController, AccountDepositController, AccountPersonalAccountController, AccountPushController],
  providers: [OnlineBookingService, BookingFlowService, PreliminaryBookingService, AccountRecordService, AccountContactRecordService, AccountCalendarService, AccountCalendarGoogleAdapter, AccountCalendarYandexAdapter, AccountGuard, CanonicalAccountGuard, BookingPdnConsentGuard, PersonIdentityService, PrismaService],
})
export class OnlineBookingModule {}
