import { BadRequestException, Body, Controller, Delete, Get, Param, Patch, Post, Put, Query, Req, Res, UseGuards } from '@nestjs/common';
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
  snapshot(@Req() request: AuthenticatedRequest, @Query('correctionMovementId') correctionMovementId?: string) {
    return correctionMovementId === undefined
      ? this.inventory.snapshot(request.auth!.tenantId)
      : this.inventory.correctionFacts(request.auth!.tenantId, correctionMovementId);
  }

  @Get('consumables-catalog')
  consumptionCatalog(@Req() request: AuthenticatedRequest, @Query('pricing') pricing?: string) {
    return this.inventory.consumptionCatalog(request.auth!.tenantId, pricing === '1');
  }

  @Post('stocktake/reconcile')
  reconcileStocktakeHistory(@Req() request: AuthenticatedRequest) {
    return this.inventory.reconcileStocktakeHistory(request.auth!.tenantId);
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

  @Post('orders/:orderId/defer')
  deferOrder(@Req() request: AuthenticatedRequest, @Param('orderId') orderId: string, @Body() body: unknown) {
    return this.inventory.deferPurchaseOrder(request.auth!.tenantId, orderId, body,
      request.headers.origin==='https://professional-volokovykh.msk1.amvera.tech');
  }

  @Post('orders/:orderId/adjust-follow-up')
  adjustLinkedOrder(@Req() request:AuthenticatedRequest,@Param('orderId') orderId:string,@Body() body:unknown) {
    return this.inventory.adjustLinkedPurchaseOrder(request.auth!.tenantId,orderId,body,
      request.headers.origin==='https://professional-volokovykh.msk1.amvera.tech');
  }

  @Post('orders/:orderId/correct')
  correctOrder(@Req() request: AuthenticatedRequest,@Param('orderId') orderId: string,@Body() body: unknown) {
    return this.inventory.correctPurchaseOrder(request.auth!.tenantId,orderId,body);
  }

  @Patch('orders/:orderId/note')
  updateOrderNote(@Req() request: AuthenticatedRequest, @Param('orderId') orderId: string, @Body() body: unknown) {
    return this.inventory.updatePurchaseOrderNote(request.auth!.tenantId, orderId, body);
  }

  @Patch('orders/:orderId/line-availability')
  updateOrderLineAvailability(@Req() request: AuthenticatedRequest, @Param('orderId') orderId: string, @Body() body: unknown) {
    return this.inventory.updateOrderLineAvailability(request.auth!.tenantId, orderId, body);
  }

  @Post('orders/:orderId/counterparty')
  assignOrderCounterparty(@Req() request: AuthenticatedRequest, @Param('orderId') orderId: string, @Body() body: unknown) {
    return this.inventory.assignPurchaseOrderCounterparty(request.auth!.tenantId, orderId, body);
  }

  @Delete('orders/:orderId')
  deleteOrder(@Req() request: AuthenticatedRequest, @Param('orderId') orderId: string) {
    return this.inventory.deletePurchaseOrder(request.auth!.tenantId, orderId);
  }

  // Download/share only a saved, tenant-owned supplier document.
  @Get('orders/:orderId/export-data')
  orderExportData(@Req() request: AuthenticatedRequest, @Param('orderId') orderId: string, @Query('stage') stage?:string) {
    return stage===undefined?this.documents.supplierDocument(request.auth!.tenantId, orderId):
      this.documents.supplierDocument(request.auth!.tenantId, orderId, stage);
  }

  @Get('orders/:orderId/export/:format')
  async exportOrder(
    @Req() request: AuthenticatedRequest,
    @Param('orderId') orderId: string,
    @Param('format') format: string,
    @Res() response: import('express').Response,
    @Query('stage') stage?:string,
  ) {
    if (format !== 'pdf' && format !== 'xlsx') throw new BadRequestException('Формат: PDF или Excel');
    const file = await this.documents.download(orderId, format, request.get('authorization'),stage);
    const label = String(orderId).replaceAll('-', '').slice(0, 12).toUpperCase().replace(/[^A-Z0-9_]/g, '_');
    response.setHeader('Content-Type', file.contentType);
    response.setHeader('Content-Disposition', `attachment; filename="zakaz_${label}.${format}"`);
    response.setHeader('Cache-Control', 'private, no-store');
    response.send(file.bytes);
  }

  @Post('orders/:orderId/cancel-receipt-and-payment')
  cancelReceivedOrder(@Req() request: AuthenticatedRequest, @Param('orderId') orderId: string, @Body() body: unknown) {
    return this.inventory.cancelReceivedPurchaseOrder(request.auth!.tenantId,orderId,body);
  }

  @Post('orders/:orderId/cancel-payment')
  cancelOrderPayment(@Req() request: AuthenticatedRequest, @Param('orderId') orderId: string, @Body() body: unknown) {
    return this.inventory.cancelPurchaseOrderPayment(request.auth!.tenantId,orderId,body);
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
    return this.inventory.receivePurchaseOrder(request.auth!.tenantId, orderId, body,
      request.headers.origin==='https://professional-volokovykh.msk1.amvera.tech');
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
