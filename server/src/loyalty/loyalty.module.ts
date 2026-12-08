import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { FinanceModule } from '../finance/finance.module';
import { NotificationModule } from '../notification/notification.module';
import { PrismaService } from '../prisma.service';
import { DepositService } from './deposit.service';
import { LoyaltyController } from './loyalty.controller';
import { DepositExcelService } from './deposit-excel.service';
import { DepositExcelController } from './deposit-excel.controller';
import { PersonalAccountService } from './personal-account.service';
import { SaasAccessModule } from '../saas-access/saas-access.module';

@Module({
  imports: [AuthModule, FinanceModule, NotificationModule, SaasAccessModule],
  controllers: [LoyaltyController, DepositExcelController],
  providers: [DepositService, DepositExcelService, PersonalAccountService, PrismaService],
  exports: [DepositService, PersonalAccountService],
})
export class LoyaltyModule {}