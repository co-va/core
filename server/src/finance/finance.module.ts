import { forwardRef, Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { NotificationModule } from '../notification/notification.module';
import { PrismaService } from '../prisma.service';
import { SaasAccessModule } from '../saas-access/saas-access.module';
import { ReceiptCreditController } from './receipt-credit.controller';
import { ProfessionalJournalCashController } from './professional-journal-cash.controller';
import { FinanceController } from './finance.controller';
import { FinanceService } from './finance.service';
import { InventoryModule } from '../inventory/inventory.module';
import { PaymentSettlementService } from './payment-settlement.service';
import { PersonalAccountFinanceService } from './personal-account-finance.service';

@Module({
  imports: [AuthModule, forwardRef(() => NotificationModule), forwardRef(() => InventoryModule), SaasAccessModule],
  controllers: [FinanceController, ReceiptCreditController, ProfessionalJournalCashController],
  providers: [FinanceService, PaymentSettlementService, PersonalAccountFinanceService, PrismaService],
  exports: [FinanceService, PaymentSettlementService, PersonalAccountFinanceService],
})
export class FinanceModule {}