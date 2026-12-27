import { Body, Controller, Delete, Get, Param, Post, Put, Req, UseGuards } from '@nestjs/common';
import type { Request } from 'express';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { InventoryPackingPlansService } from './inventory-packing-plans.service';

type Authorized = Request & { auth?: { tenantId: string; platformAccountId: string } };
@Controller('inventory/packing-plans')
@UseGuards(JwtAuthGuard)
export class InventoryPackingPlansController {
  constructor(private readonly plans: InventoryPackingPlansService) {}
  @Get()
  list(@Req() req: Authorized) { return this.plans.list(req.auth!); }
  @Post()
  create(@Req() req: Authorized, @Body() body: unknown) { return this.plans.create(req.auth!, body); }
  @Put(':id')
  update(@Req() req: Authorized, @Param('id') id: string, @Body() body: unknown) {
    return this.plans.update(req.auth!, id, body);
  }
  @Delete(':id')
  delete(@Req() req: Authorized, @Param('id') id: string, @Body() body: unknown) {
    return this.plans.delete(req.auth!, id, body);
  }
}
