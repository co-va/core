import { forwardRef, Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { FinanceModule } from '../finance/finance.module';
import { PrismaService } from '../prisma.service';
import { InventoryController } from './inventory.controller';
import { InventoryCounterpartyController } from './inventory-counterparty.controller';
import { InventoryConsumptionGroupsController } from './inventory-consumption-groups.controller';
import { InventoryPackingPlansController } from './inventory-packing-plans.controller';
import { InventoryPackingPlansService } from './inventory-packing-plans.service';
import { InventoryConsumptionGroupsService } from './inventory-consumption-groups.service';
import { InventoryCounterpartyService } from './inventory-counterparty.service';
import { SaasAccessModule } from '../saas-access/saas-access.module';
import { InventoryExcelController } from './inventory-excel.controller';
import { InventoryExcelService } from './inventory-excel-final.service';
import { InventoryService } from './inventory.service';
import { InventoryCriteriaService } from './inventory-criteria.service';
import { InventoryCriteriaRecoveryService } from './inventory-criteria-recovery.service';
import { ProfessionalWarehouseCostWorker } from './professional-warehouse-cost-worker';
import { InventoryOrderExportService } from './inventory-order-export.service';

@Module({
  imports: [AuthModule, forwardRef(() => FinanceModule), SaasAccessModule],
  controllers: [InventoryController, InventoryExcelController, InventoryCounterpartyController, InventoryConsumptionGroupsController, InventoryPackingPlansController],
  providers: [InventoryService, InventoryExcelService, InventoryOrderExportService, InventoryCounterpartyService, InventoryConsumptionGroupsService, InventoryPackingPlansService, InventoryCriteriaService, InventoryCriteriaRecoveryService, ProfessionalWarehouseCostWorker, PrismaService],
  exports: [InventoryService],
})
export class InventoryModule {}
