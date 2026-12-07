import { Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../prisma.service';

type SupplierLine = { savedArticle: string | null; itemArticle: string | null; name: string; packages: number };
type SupplierOrder = { orderId: string; createdAt: Date; lines: SupplierLine[] };

@Injectable()
export class InventoryOrderExportService {
  constructor(private readonly prisma: PrismaService) {}

  // Read the PERSISTED document, in its original line order, within the
  // authenticated tenant. No suggestions, balances, stock positions or prices.
  async supplierDocument(tenantId: string, orderId: string): Promise<SupplierOrder> {
    const order = await this.prisma.inventoryPurchaseOrder.findFirst({
      where: { tenantId, orderId },
      include: { lines: { orderBy: { position: 'asc' } } },
    });
    if (!order) throw new NotFoundException('Заказ не найден');
    const ids = [...new Set(order.lines.map(line => line.itemId))];
    const items = ids.length ? await this.prisma.inventoryItem.findMany({
      where: { tenantId, itemId: { in: ids } },
      select: { itemId: true, sku: true },
    }) : [];
    const articles = new Map(items.map(item => [item.itemId, item.sku]));
    return {
      orderId: order.orderId,
      createdAt: order.createdAt,
      lines: order.lines.map(line => ({
        savedArticle: line.sku,
        itemArticle: articles.get(line.itemId) ?? null,
        name: line.name,
        packages: line.packages,
      })),
    };
  }

}
