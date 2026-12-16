import { BadRequestException, Injectable, NotFoundException, ServiceUnavailableException, UnauthorizedException } from '@nestjs/common';
import { PrismaService } from '../prisma.service';

type SupplierLine = { article: string; name: string; packages: number };
type SupplierOrder = { orderId: string; displayNumber?: string; createdAt: Date; lines: SupplierLine[] };
const exportStage=(value:unknown)=>{
  if(value===undefined)return 0;
  if(typeof value!=='string'||!/^(0|[1-9]\d{0,9})$/.test(value)||Number(value)>2147483647)
    throw new BadRequestException('Некорректный список заказа.');
  return Number(value);
};
const professionalOrigin = 'https://prof.va-tools.ru';
const contentTypes = { pdf: 'application/pdf', xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' };
export type OrderFileFormat = keyof typeof contentTypes;

@Injectable()
export class InventoryOrderExportService {
  constructor(private readonly prisma: PrismaService) {}

  // Read the PERSISTED document, in its original line order, within the
  // authenticated tenant. No suggestions, balances, stock positions or prices.
  async supplierDocument(tenantId: string, orderId: string, rawStage?:string): Promise<SupplierOrder> {
    const order = await this.prisma.inventoryPurchaseOrder.findFirst({
      where: { tenantId, orderId },
      include: { lines: { orderBy: { position: 'asc' } } },
    });
    if (!order) throw new NotFoundException('Заказ не найден');
    const stage=exportStage(rawStage);
    const availability=stage===0?'active':stage===1?'deferred':'deferred:'+stage;
    const scoped=order.lines.filter(line=>(line.availability||'active')===availability);
    if(stage>0&&(!scoped.length||order.parentOrderId))throw new NotFoundException('Список заказа не найден.');
    const ids = [...new Set(scoped.map(line => line.itemId))];
    const items = ids.length ? await this.prisma.inventoryItem.findMany({
      where: { tenantId, itemId: { in: ids } },
      select: { itemId: true, sku: true },
    }) : [];
    const articles = new Map(items.map(item => [item.itemId, String(item.sku || '').trim()]));
    const root=order.parentOrderId?await this.prisma.inventoryPurchaseOrder.findUnique({
      where:{tenantId_orderId:{tenantId,orderId:order.parentOrderId}},select:{displaySequence:true},
    }):order;
    const state=order.stageLifecycle as {stages?:Record<string,{receipt?:{targetStage?:number}}> }|null;
    const suffix=stage===0?'':'-'+String(stage).padStart(2,'0')+
      (Object.values(state?.stages||{}).some(entry=>entry.receipt?.targetStage===stage)?'-01':'');
    const displayNumber=root?.displaySequence?String(root.displaySequence).padStart(3,'0')+(order.parentOrderId?'-01':suffix):'';
    return {
      orderId: order.orderId,
      ...(displayNumber?{displayNumber}:{}),
      createdAt: order.createdAt,
      lines: scoped.map(line => ({
        article: line.sku ?? (articles.get(line.itemId) || ''),
        name: String(line.name || ''),
        packages: Number(line.packages),
      })),
    };
  }


  async download(orderId: string, format: OrderFileFormat, authorization: string | undefined, rawStage?:string) {
    if (!authorization || !/^Bearer [^\s]+$/.test(authorization))
      throw new UnauthorizedException('Требуется авторизация.');
    const url = new URL('/api/professional/inventory/orders/' + encodeURIComponent(orderId) + '/export/' + format, professionalOrigin);
    const stage=exportStage(rawStage);
    if(rawStage!==undefined)url.searchParams.set('stage',String(stage));
    let response: Response;
    try {
      response = await fetch(url, { method: 'GET', headers: { authorization, accept: contentTypes[format] },
        redirect: 'error', signal: AbortSignal.timeout(25000), cache: 'no-store' });
    } catch { throw new ServiceUnavailableException('Не удалось подготовить файл заказа в Professional.'); }
    const type = response.headers.get('content-type');
    if (!response.ok || type !== contentTypes[format]) {
      await response.body?.cancel().catch(() => {});
      if (response.status === 404) throw new NotFoundException('Заказ не найден');
      if ([401,403].includes(response.status)) throw new UnauthorizedException('Заказ недоступен.');
      throw new ServiceUnavailableException('Не удалось подготовить файл заказа в Professional.');
    }
    const bytes = Buffer.from(await response.arrayBuffer().catch(() => new ArrayBuffer(0)));
    if (!bytes.length || bytes.length > 16 * 1024 * 1024)
      throw new ServiceUnavailableException('Некорректный файл заказа.');
    return { bytes, contentType: contentTypes[format] };
  }
}
