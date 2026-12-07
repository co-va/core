import { createHash } from 'node:crypto';
import { BadRequestException, ServiceUnavailableException } from '@nestjs/common';

const ENDPOINT='https://prof.va-tools.ru/api/professional/inventory/purchase-order-plan';
export async function planProfessionalPurchaseOrder(intent:'lines'|'supplier'|'receipt'|'return'|'pay'|'claim-settlement'|'transfer'|'counterparty-card'|'counterparty-price-list'|'counterparty-discounts',facts:unknown){
  const revision=createHash('sha256').update(JSON.stringify([intent,facts])).digest('hex');
  let response:Response;
  try{
    response=await fetch(ENDPOINT,{method:'POST',redirect:'error',cache:'no-store',signal:AbortSignal.timeout(3500),
      headers:{'content-type':'application/json',accept:'application/json'},body:JSON.stringify({intent,revision,facts})});
  }catch{throw new ServiceUnavailableException('Professional не ответил. Заказ не изменён.');}
  const body=await response.json().catch(()=>null);
  if(response.status===400)throw new BadRequestException(typeof body?.message==='string'?body.message:'Некорректный заказ.');
  if(!response.ok||body?.revision!==revision||body?.plan==null)
    throw new ServiceUnavailableException('Professional не подтвердил план. Заказ не изменён.');
  return body.plan;
}
