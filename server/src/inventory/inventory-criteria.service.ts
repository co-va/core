import { BadRequestException, Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma.service';
import { planProfessionalPurchaseOrder } from './professional-purchase-order-plan';

type Tx = Prisma.TransactionClient;
const json = (value:unknown) => JSON.parse(JSON.stringify(value)) as Prisma.InputJsonValue;
const plain = (value:unknown): Record<string,unknown> =>
  value && typeof value==='object' && !Array.isArray(value) ? value as Record<string,unknown> : {};

@Injectable()
export class InventoryCriteriaService {
  constructor(private readonly prisma: PrismaService) {}

  private async apply(tx:Tx, tenantId:string, operation:string, input:unknown, id?:string, valueId?:string, previous?:unknown) {
    const source=plain(input);
    if(operation==='update-value' && source.name!=null) {
      const key=`inventory-order:${tenantId}`;
      await tx.$queryRaw`SELECT 1 AS locked FROM pg_advisory_xact_lock(hashtext(${key}))`;
    }
    await tx.$queryRaw`SELECT 1 AS locked FROM (SELECT pg_advisory_xact_lock(hashtext(${tenantId}),hashtext('inventory-criteria'))) AS guard`;
    const current=await tx.inventoryCriteriaCatalog.findUnique({where:{tenantId},select:{data:true}});
    const items=!current || operation==='update-value'&&source.archived===true
      ? await tx.inventoryItem.findMany({
        where:{tenantId,archivedAt:null},
        select:{manufacturer:true,category:true,productType:true,criteriaValues:true},
      }) : [];
    const result = await planProfessionalPurchaseOrder('inventory-criteria', {
      operation,stored:Boolean(current),data:current?.data,input:source,id,valueId,previous,items,
    });
    if(!Array.isArray(result.visible) || (result.groups!==null&&!Array.isArray(result.groups)))
      throw new BadRequestException('Некорректный план групп.');
    if(result.rename!==null){
      const {field,before,after}=result.rename;
      if(!['manufacturer','category','productType'].includes(field)||typeof before!=='string'||typeof after!=='string')
        throw new BadRequestException('Некорректная замена характеристики.');
      await tx.inventoryItem.updateMany({
        where:{tenantId,archivedAt:null,[field]:before}, data:{[field]:after},
      });
    }
    if(result.groups!==null) {
      const data=json({groups:result.groups});
      await tx.inventoryCriteriaCatalog.upsert({where:{tenantId},create:{tenantId,data},update:{data}});
    }
    return result;
  }

  private async mutate(tenantId:string, operation:string, body:unknown,id?:string,valueId?:string) {
    return this.prisma.$transaction(async tx=>(await this.apply(tx,tenantId,operation,body,id,valueId)).visible,
      {timeout:30000});
  }

  async list(tenantId:string) { return this.mutate(tenantId,'list',{}); }
  async create(tenantId:string,body:unknown) { return this.mutate(tenantId,'create',body); }
  async update(tenantId:string,id:string,body:unknown) { return this.mutate(tenantId,'update',body,id); }
  async createValue(tenantId:string,groupId:string,body:unknown) { return this.mutate(tenantId,'create-value',body,groupId); }
  async reorderValues(tenantId:string,id:string,body:unknown) { return this.mutate(tenantId,'reorder-values',body,id); }
  async updateValue(tenantId:string,groupId:string,valueId:string,body:unknown) {
    return this.mutate(tenantId,'update-value',body,groupId,valueId);
  }
  async validateSelections(tx:Tx,tenantId:string,requested:unknown,previous:unknown={}){
    const result=await this.apply(tx,tenantId,'selections',requested,undefined,undefined,previous);
    if(!result.selection||typeof result.selection!=='object'||Array.isArray(result.selection))
      throw new BadRequestException('Некорректный план выбора характеристик.');
    return json(result.selection);
  }
}
