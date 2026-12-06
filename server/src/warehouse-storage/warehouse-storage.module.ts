import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { PrismaService } from '../prisma.service';
import { WarehouseStorageController } from './warehouse-storage.controller';
import { WarehouseStorageService } from './warehouse-storage.service';
@Module({imports:[AuthModule],controllers:[WarehouseStorageController],providers:[PrismaService,WarehouseStorageService]})
export class WarehouseStorageModule {}
