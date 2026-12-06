import { BadGatewayException, BadRequestException, GatewayTimeoutException, HttpException, Body, Controller, Delete, Get, Param, Post, Put, Req, Res, UseGuards } from '@nestjs/common';
import type { Request } from 'express';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { InventoryService } from './inventory.service';
import { InventoryCriteriaService } from './inventory-criteria.service';
import { InventoryCriteriaRecoveryService } from './inventory-criteria-recovery.service';
import { InventoryOrderExportService } from './inventory-order-export.service';

type AuthenticatedRequest = Request & {
  auth?: { platformAccountId: string; tenantId: string; role: string };
};

@Controller('inventory')
@UseGuards(JwtAuthGuard)
export class InventoryController {
  constructor(private readonly inventory: InventoryService,
    private readonly documents: InventoryOrderExportService,
    private readonly criteria: InventoryCriteriaService,
    private readonly recovery: InventoryCriteriaRecoveryService) {}

  @Get()
  snapshot(@Req() request: AuthenticatedRequest) {
    return this.inventory.snapshot(request.auth!.tenantId);
  }

  // Storage facts only. Professional owns warehouse analytics and unit presentation.
  @Get('items/:itemId/stock-facts')
  itemStockFacts(@Req() request: AuthenticatedRequest, @Param('itemId') itemId: string) {
    return this.inventory.itemStockFacts(request.auth!.tenantId, itemId);
  }

  @Get('records/:recordId/consumption-costs')
  recordConsumptionCosts(@Req() request: AuthenticatedRequest, @Param('recordId') recordId: string) {
    return this.inventory.recordConsumptionCosts(request.auth!.tenantId, recordId);
  }

  @Post('consumption-costs/quote')
  quoteConsumptionCosts(@Req() request: AuthenticatedRequest, @Body() body: unknown) {
    return this.inventory.quoteConsumptionCosts(request.auth!.tenantId, body);
  }

  @Post('cost-repair/preview')
  previewHistoricalCostRepair(@Req() request: AuthenticatedRequest, @Body() body: unknown) {
    return this.inventory.previewHistoricalCostRepair(request.auth!.tenantId, body, request.auth!);
  }

  @Post('cost-repair/apply')
  applyHistoricalCostRepair(@Req() request: AuthenticatedRequest, @Body() body: unknown) {
    return this.inventory.applyHistoricalCostRepair(request.auth!.tenantId, body, request.auth!);
  }

  @Post('criteria/recovery/preview')
  previewClassificationRecovery(@Req() request: AuthenticatedRequest, @Body() body: unknown) {
    return this.recovery.preview(request.auth!.tenantId, body);
  }

  @Post('criteria/recovery/apply')
  applyClassificationRecovery(@Req() request: AuthenticatedRequest, @Body() body: unknown) {
    return this.recovery.apply(request.auth!.tenantId, body);
  }

  @Get('criteria')
  criteriaCatalog(@Req() request: AuthenticatedRequest) {
    return this.criteria.list(request.auth!.tenantId);
  }

  @Post('criteria')
  createCriterion(@Req() request: AuthenticatedRequest, @Body() body: unknown) {
    return this.criteria.create(request.auth!.tenantId, body);
  }

  @Put('criteria/:groupId')
  updateCriterion(@Req() request: AuthenticatedRequest,
    @Param('groupId') groupId: string, @Body() body: unknown) {
    return this.criteria.update(request.auth!.tenantId, groupId, body);
  }

  @Post('criteria/:groupId/values')
  createCriterionValue(@Req() request: AuthenticatedRequest,
    @Param('groupId') groupId: string, @Body() body: unknown) {
    return this.criteria.createValue(request.auth!.tenantId, groupId, body);
  }

  @Put('criteria/:groupId/values/order')
  reorderCriterionValues(@Req() request: AuthenticatedRequest,
    @Param('groupId') groupId: string, @Body() body: unknown) {
    return this.criteria.reorderValues(request.auth!.tenantId, groupId, body);
  }

  @Put('criteria/:groupId/values/:valueId')
  updateCriterionValue(@Req() request: AuthenticatedRequest,
    @Param('groupId') groupId: string, @Param('valueId') valueId: string,
    @Body() body: unknown) {
    return this.criteria.updateValue(request.auth!.tenantId, groupId, valueId, body);
  }

  @Get('classification-groups')
  classificationGroups(@Req() request: AuthenticatedRequest) {
    return this.inventory.listClassificationGroups(request.auth!.tenantId);
  }

  @Post('classification-groups')
  createClassificationGroup(@Req() request: AuthenticatedRequest, @Body() body: unknown) {
    return this.inventory.createClassificationGroup(request.auth!.tenantId, body);
  }

  @Put('classification-groups/:groupId')
  updateClassificationGroup(@Req() request: AuthenticatedRequest,
    @Param('groupId') groupId: string, @Body() body: unknown) {
    return this.inventory.updateClassificationGroup(request.auth!.tenantId, groupId, body);
  }

  @Put('items/:itemId/targets')
  updateStockTargets(@Req() request: AuthenticatedRequest,
    @Param('itemId') itemId: string, @Body() body: unknown) {
    return this.inventory.updateStockTargets(request.auth!.tenantId, itemId, body);
  }

  @Post('storage-locations')
  createStorageLocation(@Req() request: AuthenticatedRequest, @Body() body: unknown) {
    return this.inventory.createStorageLocation(request.auth!.tenantId, body);
  }

  @Put('storage-locations/:locationId')
  updateStorageLocation(@Req() request: AuthenticatedRequest, @Param('locationId') locationId: string, @Body() body: unknown) {
    return this.inventory.updateStorageLocation(request.auth!.tenantId, locationId, body);
  }

  @Post('transfers')
  transferStock(@Req() request: AuthenticatedRequest, @Body() body: unknown) {
    return this.inventory.transferStock(request.auth!.tenantId, body);
  }

  @Post('resource-uses')
  recordResourceUse(@Req() request: AuthenticatedRequest, @Body() body: unknown) {
    return this.inventory.recordResourceUse(request.auth!.tenantId, body);
  }

  @Post('items')
  createItem(@Req() request: AuthenticatedRequest, @Body() body: unknown) {
    return this.inventory.createItem(request.auth!.tenantId, body);
  }

  @Put('items/:itemId')
  updateItem(
    @Req() request: AuthenticatedRequest,
    @Param('itemId') itemId: string,
    @Body() body: unknown,
  ) {
    return this.inventory.updateItem(request.auth!.tenantId, itemId, body);
  }

  @Post('items/bulk-update')
  updateItemsBatch(@Req() request: AuthenticatedRequest, @Body() body: unknown) {
    return this.inventory.updateItemsBatch(request.auth!.tenantId, body);
  }

  @Post('items/positions/repair')
  repairItemPositions(@Req() request: AuthenticatedRequest) {
    return this.inventory.repairItemPositions(request.auth!.tenantId);
  }

  @Post('items/positions/clear')
  clearItemPositions(@Req() request: AuthenticatedRequest, @Body() body: unknown) {
    return this.inventory.clearItemPositions(request.auth!.tenantId, body);
  }

  @Post('items/archive-selection')
  archiveSelectedItems(@Req() request: AuthenticatedRequest, @Body() body: unknown) {
    return this.inventory.archiveSelectedItems(request.auth!.tenantId, body);
  }

  @Post('items/reorder')
  reorderItems(@Req() request: AuthenticatedRequest, @Body() body: unknown) {
    return this.inventory.reorderItems(request.auth!.tenantId, body);
  }

  @Post('items/:itemId/offers')
  createSupplierOffer(
    @Req() request: AuthenticatedRequest,
    @Param('itemId') itemId: string,
    @Body() body: unknown,
  ) {
    return this.inventory.createSupplierOffer(request.auth!.tenantId, itemId, body);
  }

  @Put('items/:itemId/offers/:offerId')
  updateSupplierOffer(
    @Req() request: AuthenticatedRequest,
    @Param('itemId') itemId: string,
    @Param('offerId') offerId: string,
    @Body() body: unknown,
  ) {
    return this.inventory.updateSupplierOffer(request.auth!.tenantId, itemId, offerId, body);
  }

  @Delete('items/:itemId/offers/:offerId')
  archiveSupplierOffer(
    @Req() request: AuthenticatedRequest,
    @Param('itemId') itemId: string,
    @Param('offerId') offerId: string,
  ) {
    return this.inventory.archiveSupplierOffer(request.auth!.tenantId, itemId, offerId);
  }

  @Put('items/:itemId/primary-offer')
  setPrimarySupplierOffer(
    @Req() request: AuthenticatedRequest,
    @Param('itemId') itemId: string,
    @Body() body: unknown,
  ) {
    return this.inventory.setPrimarySupplierOffer(request.auth!.tenantId, itemId, body);
  }

  @Post('orders')
  createOrder(@Req() request: AuthenticatedRequest, @Body() body: unknown) {
    return this.inventory.createPurchaseOrder(request.auth!.tenantId, body);
  }

  @Put('orders/:orderId')
  updateOrder(@Req() request: AuthenticatedRequest, @Param('orderId') orderId: string, @Body() body: unknown) {
    return this.inventory.updatePurchaseOrder(request.auth!.tenantId, orderId, body);
  }

  @Post('orders/:orderId/correct')
  correctOrder(@Req() request: AuthenticatedRequest,@Param('orderId') orderId: string,@Body() body: unknown) {
    return this.inventory.correctPurchaseOrder(request.auth!.tenantId,orderId,body);
  }

  @Post('orders/:orderId/counterparty')
  assignOrderCounterparty(@Req() request: AuthenticatedRequest, @Param('orderId') orderId: string, @Body() body: unknown) {
    return this.inventory.assignPurchaseOrderCounterparty(request.auth!.tenantId, orderId, body);
  }

  @Delete('orders/:orderId')
  deleteOrder(@Req() request: AuthenticatedRequest, @Param('orderId') orderId: string) {
    return this.inventory.deletePurchaseOrder(request.auth!.tenantId, orderId);
  }

  // Core owns the persisted, tenant-scoped facts; Professional owns rendering.
  @Get('orders/:orderId/export-data')
  orderExportData(@Req() request: AuthenticatedRequest, @Param('orderId') orderId: string) {
    return this.documents.supplierDocument(request.auth!.tenantId, orderId);
  }

  // Preserve the published API contract for existing Professional clients.
  // This route is transport only; there is no second PDF/XLSX renderer in Core.
  @Get('orders/:orderId/export/:format')
  async exportOrder(
    @Req() request: AuthenticatedRequest,
    @Param('orderId') orderId: string,
    @Param('format') format: string,
    @Res() response: import('express').Response,
  ) {
    if (format !== 'pdf' && format !== 'xlsx') {
      throw new BadRequestException('Формат: PDF или Excel');
    }
    const origin = new URL(process.env.PROFESSIONAL_SERVER_ORIGIN || 'https://prof.va-tools.ru');
    if (origin.username || origin.password || origin.pathname !== '/' || origin.search || origin.hash ||
        (origin.protocol !== 'https:' && !(origin.protocol === 'http:' && ['localhost','127.0.0.1'].includes(origin.hostname)))) {
      throw new BadGatewayException('Сервер Professional недоступен.');
    }
    const url = new URL('/api/professional/inventory/orders/' + encodeURIComponent(orderId) + '/export/' + format, origin);
    const contentType = format === 'pdf' ? 'application/pdf'
      : 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
    let bytes: Buffer;
    try {
      const upstream = await fetch(url, {
        method: 'GET', headers: { authorization: String(request.headers.authorization || ''), accept: contentType },
        redirect: 'error', signal: AbortSignal.timeout(50000), cache: 'no-store',
      });
      if (!upstream.ok) {
        if (upstream.body) await upstream.body.cancel().catch(() => {});
        if ([401,403,404].includes(upstream.status)) throw new HttpException('Заказ недоступен.', upstream.status);
        if (upstream.status === 504) throw new GatewayTimeoutException('Сервер Professional не ответил.');
        throw new BadGatewayException('Не удалось подготовить файл заказа.');
      }
      if (upstream.headers.get('content-type')?.split(';')[0].trim() !== contentType) {
        if (upstream.body) await upstream.body.cancel().catch(() => {});
        throw new BadGatewayException('Получен неверный формат заказа.');
      }
      bytes = Buffer.from(await upstream.arrayBuffer());
      if (!bytes.length) throw new BadGatewayException('Получен пустой файл заказа.');
    } catch (error) {
      if (error instanceof HttpException) throw error;
      if (error instanceof Error && error.name === 'TimeoutError') throw new GatewayTimeoutException('Сервер Professional не ответил.');
      throw new BadGatewayException('Сервер Professional недоступен.');
    }
    const label = String(orderId).replaceAll('-', '').slice(0, 12).toUpperCase().replace(/[^A-Z0-9_]/g, '_');
    response.setHeader('Content-Type', contentType);
    response.setHeader('Content-Disposition', `attachment; filename="zakaz_${label}.${format}"`);
    response.setHeader('Cache-Control', 'private, no-store');
    response.send(bytes);
  }

  @Post('orders/:orderId/pay')
  payOrder(@Req() request: AuthenticatedRequest, @Param('orderId') orderId: string, @Body() body: unknown) {
    return this.inventory.payPurchaseOrder(request.auth!.tenantId, orderId, body);
  }

  @Post('orders/:orderId/supplier-returns')
  returnOrderToSupplier(@Req() request: AuthenticatedRequest,
    @Param('orderId') orderId: string, @Body() body: unknown) {
    return this.inventory.returnPurchaseOrderToSupplier(request.auth!.tenantId, orderId, body);
  }

  @Post('supplier-claims/:claimId/refund')
  refundSupplierClaim(@Req() request: AuthenticatedRequest,
    @Param('claimId') claimId: string, @Body() body: unknown) {
    return this.inventory.refundSupplierClaim(request.auth!.tenantId, claimId, body);
  }

  @Post('orders/:orderId/receive')
  receiveOrder(@Req() request: AuthenticatedRequest, @Param('orderId') orderId: string, @Body() body: unknown) {
    return this.inventory.receivePurchaseOrder(request.auth!.tenantId, orderId, body);
  }

  @Post('movements')
  createMovement(@Req() request: AuthenticatedRequest, @Body() body: unknown) {
    return this.inventory.createMovement(request.auth!.tenantId, body);
  }

  @Post('movements/:movementId/correct')
  correctMovement(
    @Req() request: AuthenticatedRequest,
    @Param('movementId') movementId: string,
    @Body() body: unknown,
  ) {
    return this.inventory.correctMovement(request.auth!.tenantId, movementId, body);
  }
}
