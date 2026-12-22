import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const professionalRoot=process.env.PROFESSIONAL_PAYMENT_TEST_ROOT||process.env.PROFESSIONAL_WAREHOUSE_ROOT;
assert.ok(professionalRoot,'Use the same pinned Professional checkout as warehouse acceptance');
export const readProfessional=path=>readFileSync(resolve(professionalRoot,path),'utf8');
export const importProfessional=path=>import(pathToFileURL(resolve(professionalRoot,path)).href);
const professionalPrefix='https://prof.va-tools.ru/api/professional/';
const prefix=professionalPrefix+'inventory/';

export async function installProfessionalPlannerFixture(){
  const {createPurchaseOrderPlanHandler}=await importProfessional('backend/inventory/purchase-order-plan-route.mjs');
  const {createSupplierCatalogPlanHandler}=await importProfessional('backend/inventory/supplier-catalog-plan-route.mjs');
  const {createPaymentPlanHandler}=await importProfessional('backend/finance/payment-plan-route.mjs');
  const {createRecordStockPlanHandler}=await importProfessional('backend/inventory/record-stock-plan-route.mjs');
  const general=createPurchaseOrderPlanHandler(),parser=createSupplierCatalogPlanHandler();
  const finance=createPaymentPlanHandler(),recordStock=createRecordStockPlanHandler();
  const actualFetch=globalThis.fetch;
  globalThis.fetch=async (input,init)=>{
    const target=String(input);
    if(!target.startsWith(professionalPrefix))return actualFetch(input,init);
    assert.equal(init.redirect,'error');
    assert.equal(new Headers(init.headers).has('authorization'),false);
    const url='/'+target.slice(professionalPrefix.length);
    const req={method:init.method,headers:init.headers,url,
      async *[Symbol.asyncIterator](){yield Buffer.from(init.body);}};
    let response, code;
    const headers=new Headers(),res={
      setHeader:(key,value)=>headers.set(key,value),
      writeHead:(status,options)=>{code=status;for(const [k,v] of Object.entries(options??{}))headers.set(k,v);return res;},
      end:(value)=>{response=new Response(value,{status:code,headers});},
    };
    assert.ok(await parser(req,res)||await general(req,res)||await finance(req,res)||await recordStock(req,res),'No Professional handler for '+url);
    assert.ok(response);
    return response;
  };
  return ()=>{globalThis.fetch=actualFetch;};
}

export async function planWithProfessionalFixture(intent,facts) {
  const revision='0'.repeat(64);
  const response=await fetch(prefix+'purchase-order-plan',{
    method:'POST',redirect:'error',headers:{'content-type':'application/json'},
    body:JSON.stringify({revision,intent,facts}),
  });
  const result=await response.json();
  if(!response.ok)throw Error(result.message);
  assert.equal(result.revision,revision);
  return result.plan;
}
