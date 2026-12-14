import { createHash } from 'node:crypto';
import { BadRequestException, ServiceUnavailableException } from '@nestjs/common';

const ENDPOINT='https://prof.va-tools.ru/api/professional/inventory/purchase-order-plan';
const PREVIEW_ENDPOINT='https://professional-volokovykh.msk1.amvera.tech/api/professional/inventory/purchase-order-plan';
export async function planProfessionalPurchaseOrder(intent:'lines'|'supplier'|'receipt'|'purchase-order-deferral'|'purchase-order-recover-replacement'|'return'|'pay'|'claim-settlement'|'transfer'|'counterparty-card'|'counterparty-price-list'|'counterparty-discounts'|'catalog-file'|'catalog-period'|'catalog-revision'|'catalog-relinks'|'stock-card'|'warehouse-timeline'|'warehouse-rate'|'physical-movement'|'stock-targets'|'resource-use'|'storage-location'|'lot-append'|'lot-rebuild'|'movement-inbound-cost'|'movement-correction'|'catalog-link'|'catalog-detach'|'record-sale-stock'|'archive-stock-items'|'classification-group'|'stock-ranks'|'stock-supplier-offer'|'purchase-order-change'|'supplier-catalog-edit'|'supplier-catalog-date'|'supplier-catalog-links-read'|'consumption-group-edit'|'consumption-group-read'|'inventory-criteria'|'warehouse-import'|'supplier-catalog-import'|'supplier-catalog-prices-read'|'criteria-recovery',facts:unknown,{preview=false}:{preview?:boolean}={}){
  const revision=createHash('sha256').update(JSON.stringify([intent,facts])).digest('hex');
  let response:Response;
  try{
    const endpoint=intent==='catalog-file'?'https://prof.va-tools.ru/api/professional/inventory/supplier-catalog-parse':
      preview&&(intent==='receipt'||intent==='purchase-order-deferral'||intent==='purchase-order-recover-replacement')?PREVIEW_ENDPOINT:ENDPOINT;
    response=await fetch(endpoint,{method:'POST',redirect:'error',cache:'no-store',signal:AbortSignal.timeout(intent==='catalog-file'?50000:['catalog-revision','catalog-relinks','warehouse-timeline','lot-rebuild','movement-inbound-cost','stock-ranks','supplier-catalog-links-read','supplier-catalog-edit','consumption-group-read','inventory-criteria','criteria-recovery'].includes(intent)?12000:3500),
      headers:{'content-type':'application/json',accept:'application/json'},body:JSON.stringify({intent,revision,facts})});
  }catch{throw new ServiceUnavailableException('Professional не ответил. Заказ не изменён.');}
  const body=await response.json().catch(()=>null);
  if(response.status===400)throw new BadRequestException(typeof body?.message==='string'?body.message:'Некорректный заказ.');
  if(!response.ok||body?.revision!==revision||body?.plan==null)
    throw new ServiceUnavailableException('Professional не подтвердил план. Заказ не изменён.');
  return body.plan;
}
