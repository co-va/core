import { Injectable, Logger, OnApplicationBootstrap, OnModuleDestroy } from '@nestjs/common';
import { PrismaService } from '../prisma.service';
import { refreshProfessionalWarehouseCost } from './professional-warehouse-cost-storage';

@Injectable()
export class ProfessionalWarehouseCostWorker implements OnApplicationBootstrap, OnModuleDestroy {
  private timer?: ReturnType<typeof setTimeout>;
  private stopped = false;
  private readonly retry = new Map<string,number>();
  private readonly log = new Logger(ProfessionalWarehouseCostWorker.name);

  constructor(private readonly prisma: PrismaService) {}

  onApplicationBootstrap() { this.schedule(5000); }

  onModuleDestroy() {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
  }

  private schedule(delay: number) {
    if (this.stopped) return;
    this.timer = setTimeout(() => { void this.run(); }, delay);
    this.timer.unref();
  }

  private async run() {
    let processed = 0;
    try {
      const now = Date.now();
      for (const [key, until] of this.retry) if (until <= now) this.retry.delete(key);
      const candidates = await this.prisma.inventoryCostRefresh.findMany({
        orderBy: [{ queuedAt: 'asc' }, { tenantId: 'asc' }, { inventoryItemId: 'asc' }], take: 200,
      });
      const jobs = candidates.filter(row => !this.retry.has(JSON.stringify([row.tenantId,row.inventoryItemId,row.generation]))).slice(0,20);
      for (let offset=0;offset<jobs.length && !this.stopped;offset+=4) {
        const batch = jobs.slice(offset,offset+4);
        const settled = await Promise.allSettled(batch.map(({tenantId,inventoryItemId}) =>
          this.prisma.$transaction(async tx => {
            const locked = await tx.$queryRaw<Array<{id:string}>>`SELECT id FROM "InventoryItem"
              WHERE "tenantId"=${tenantId} AND id=${inventoryItemId} FOR UPDATE SKIP LOCKED`;
            if (!locked.length && await tx.inventoryItem.findFirst({
              where: { tenantId,id:inventoryItemId }, select: { id:true },
            })) return false;
            const key = { tenantId, inventoryItemId };
            const entry = await tx.inventoryCostRefresh.findUnique({
              where: { tenantId_inventoryItemId: key }, select: { generation:true },
            });
            if (!entry) return false;
            if (locked.length) await refreshProfessionalWarehouseCost(tx,tenantId,inventoryItemId);
            const removed = await tx.inventoryCostRefresh.deleteMany({ where: { ...key,generation:entry.generation } });
            return removed.count === 1;
          }, { timeout:20000,maxWait:1000 })
        ));
        let errors = 0;
        settled.forEach((result,index)=>{
          if (result.status==='fulfilled' && result.value) processed++;
          if (result.status==='rejected') {
            errors++;
            const row = batch[index];
            if (this.retry.size < 1000)
              this.retry.set(JSON.stringify([row.tenantId,row.inventoryItemId,row.generation]),Date.now()+60000);
          }
        });
        if (errors) this.log.warn('Warehouse price refresh deferred for '+errors+' queued entries.');
      }
    } catch {
      this.log.warn('Warehouse price queue unavailable; refresh will retry.');
    } finally { this.schedule(processed >= 16 ? 500 : 5000); }
  }
}
