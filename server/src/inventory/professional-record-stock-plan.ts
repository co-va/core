import { BadRequestException, ServiceUnavailableException } from '@nestjs/common';
import type { readProfessionalRecordStockFacts } from './professional-record-stock-facts';

type Facts=NonNullable<Awaited<ReturnType<typeof readProfessionalRecordStockFacts>>>;
const ENDPOINT='https://prof.va-tools.ru/api/professional/inventory/record-stock-plan';
const obj=(value:unknown):Record<string,unknown>=>value&&typeof value==='object'&&!Array.isArray(value)?value as Record<string,unknown>:{};

export function requestedRecipeItems(input:unknown) {
  const arr=(x:unknown):unknown[]=>Array.isArray(x)?x:[];
  const ids=[...new Set(arr(obj(input).templates).flatMap(t=>arr(obj(t).groups)
    .flatMap(g=>arr(obj(g).items).map(i=>String(obj(i).itemId??'').trim()))).filter(Boolean))].sort();
  if(ids.length>1200||ids.some(id=>id.length>200))throw new BadRequestException('Некорректные складские позиции.');
  return ids;
}

/** Authenticate the planner by fetching its fixed HTTPS address directly.
 * A browser cannot provide a precomputed plan. Never forward a user token
 * or accept a redirect; no shared hosting secrets are required. */
export async function planProfessionalStock(intent:'save'|'post'|'delete'|'group-prices',facts:Facts,input?:unknown) {
  const events=facts.events.map(e=>({type:obj(e).type,at:obj(e).at}));
  const {personKey:_,workplaceId:__,...record}=facts.record;
  let response:Response;
  try {
    response=await fetch(ENDPOINT,{method:'POST',redirect:'error',cache:'no-store',signal:AbortSignal.timeout(6000),
      headers:{'content-type':'application/json',accept:'application/json'},body:JSON.stringify({intent,input,facts:{...facts,record,events}})});
  } catch {
    throw new ServiceUnavailableException('Professional не ответил. Складские данные не изменены.');
  }
  const plan=await response.json().catch(()=>null);
  if(response.status===400)throw new BadRequestException(typeof plan?.message==='string'?plan.message:'Некорректный расход.');
  if(!response.ok||plan?.recordId!==facts.record.id||plan?.stockVersion!==facts.stockVersion)
    throw new ServiceUnavailableException('Professional не подтвердил план расхода. Складские данные не изменены.');
  return plan;
}
