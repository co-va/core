import {Module} from '@nestjs/common';
import {AuthModule} from '../auth/auth.module';
import {AccountGuard} from '../account/account.guard';
import {PlatformAdminGuard} from '../saas-admin/platform-admin.guard';
import {NotificationModule} from '../notification/notification.module';
import {ProfessionalPushModule} from '../push/professional-push.module';
import {PlatformNoticeModule} from '../platform-notice/platform-notice.module';
import {TransactionalEmailModule} from '../transactional-email/transactional-email.module';
import {PrismaService} from '../prisma.service';
import {AccountSupportController,ProfessionalSupportController,AdminSupportController} from './platform-support.controller';
import {PlatformSupportService} from './platform-support.service';

@Module({imports:[AuthModule,NotificationModule,ProfessionalPushModule,PlatformNoticeModule,TransactionalEmailModule],
  controllers:[AccountSupportController,ProfessionalSupportController,AdminSupportController],
  providers:[PrismaService,AccountGuard,PlatformAdminGuard,PlatformSupportService]})
export class PlatformSupportModule{}
