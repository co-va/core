import { Body, Controller, Get, Headers, Param, Put, Req, UseGuards } from '@nestjs/common';
import type { Request } from 'express';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { WarehouseStorageService } from './warehouse-storage.service';
type AuthenticatedRequest=Request&{auth?:{platformAccountId:string;tenantId:string;role:string}};
@Controller('warehouse-storage')
@UseGuards(JwtAuthGuard)
export class WarehouseStorageController {
  constructor(private readonly storage:WarehouseStorageService){}
  @Get('items/:itemId')
  async read(@Req() req:AuthenticatedRequest,@Param('itemId') itemId:string,@Headers('x-va-warehouse-service-key') key:string){
    await this.storage.authorize(req.auth!,key);
    return this.storage.read(req.auth!.tenantId,itemId);
  }
  @Put('items/:itemId')
  async save(@Req() req:AuthenticatedRequest,@Param('itemId') itemId:string,@Headers('x-va-warehouse-service-key') key:string,@Body() body:unknown){
    await this.storage.authorize(req.auth!,key);
    return this.storage.save(req.auth!.tenantId,itemId,body);
  }
}
