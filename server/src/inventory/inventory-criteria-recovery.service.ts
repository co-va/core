import { BadRequestException, Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma.service';
import { planProfessionalPurchaseOrder } from './professional-purchase-order-plan';

const clean=(value:unknown)=>String(value??'').trim();
const object=(value:unknown):Record<string,unknown>=>value&&typeof value==='object'&&!Array.isArray(value)?value as Record<string,unknown>:{};
const fields={itemId:true,sku:true,manufacturer:true,category:true,productType:true,name:true} as const;

@Injectable()
export class InventoryCriteriaRecoveryService {
  constructor(private readonly prisma:PrismaService){}

  async preview(tenantId:string,body:unknown) {
    const items=await this.prisma.inventoryItem.findMany({where:{tenantId,archivedAt:null},select:fields});
    return planProfessionalPurchaseOrder('criteria-recovery',{mode:'preview',body,items});
  }

  async apply(tenantId:string,body:unknown) {
    const raw=object(body).changes;
    const ids=Array.isArray(raw)&&raw.length<=1000?raw.map(row=>clean(object(row).itemId)).filter(Boolean):[];
    return this.prisma.$transaction(async tx=>{
      const orderLock=`inventory-order:${tenantId}`;
      await tx.$queryRaw`SELECT 1 AS locked FROM pg_advisory_xact_lock(hashtext(${orderLock}))`;
      await tx.$queryRaw`SELECT 1 AS locked FROM (SELECT pg_advisory_xact_lock(hashtext(${tenantId}),hashtext('inventory-criteria'))) AS guard`;
      if(ids.length)await tx.$queryRaw`SELECT id FROM "InventoryItem" WHERE "tenantId"=${tenantId}
        AND "itemId" IN (${Prisma.join(ids)}) ORDER BY id FOR UPDATE`;
      const items=await tx.inventoryItem.findMany({where:{tenantId,archivedAt:null,itemId:{in:ids}},select:fields});
      const result=await planProfessionalPurchaseOrder('criteria-recovery',{mode:'apply',body,items});
      const byId=new Map(items.map(row=>[row.itemId,row]));
      if(!Array.isArray(result.changes)||result.changes.length!==byId.size)
        throw new BadRequestException('Некорректный план восстановления.');
      for(const row of result.changes){
        const previous=byId.get(row?.itemId);
        if(!previous||['category','productType','beforeCategory','beforeProductType'].some(key=>typeof row[key]!=='string'))
          throw new BadRequestException('Некорректная строка восстановления.');
        byId.delete(row.itemId);
        const saved=await tx.inventoryItem.updateMany({
          where:{tenantId,archivedAt:null,itemId:row.itemId,category:row.beforeCategory,productType:row.beforeProductType,
            sku:previous.sku,manufacturer:previous.manufacturer},
          data:{category:row.category,productType:row.productType},
        });
        if(saved.count!==1)throw new BadRequestException('При записи данные изменились. Вся операция отменена.');
      }
      const catalog=await tx.inventoryCriteriaCatalog.findUnique({where:{tenantId},select:{data:true}});
      let hiddenValuesCount=0;
      if(catalog){
        const remaining=await tx.inventoryItem.findMany({where:{tenantId,archivedAt:null},
          distinct:['category','productType'],select:{category:true,productType:true}});
        const labels=await planProfessionalPurchaseOrder('criteria-recovery',{
          mode:'labels',catalog:catalog.data,changes:result.changes,remaining,
        });
        if(!Number.isSafeInteger(labels.hiddenValuesCount)||labels.hiddenValuesCount<0||
          (labels.data!==null&&!Array.isArray(labels.data?.groups)))
          throw new BadRequestException('Некорректный план восстановления значений.');
        hiddenValuesCount=labels.hiddenValuesCount;
        if(labels.data!==null)await tx.inventoryCriteriaCatalog.update({where:{tenantId},data:{data:labels.data}});
      }
      return {updatedCount:result.changes.length,hiddenValuesCount};
    },{maxWait:10000,timeout:60000});
  }
}
