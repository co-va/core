// Scoped transport for the Professional catalogue. Database IDs and
// user-defined labels must never become inputs to the stateless planner.
import { ServiceUnavailableException } from '@nestjs/common';
import { requestProfessionalArticlePlan } from './professional-payment-plan';

type RawArticle = {articleId:string;parentArticleId:string;name:string;direction:string;economicType:string;systemKey:string;archivedAt?:Date|string|null};
type Value = {valueId:string;name:string;routes:string[];custom?:boolean;archived?:boolean};
type Article = {articleId:string;name:string;systemKey:string;capability:string;values:Value[];routes:string[];archived?:boolean;direction?:string;economicType?:string;deferred?:boolean};
type Identity = {articleId:string;articleName:string;valueId:string;valueName:string};
type LedgerInput = {articleId:string; economicType:string; component:string; direction:string; registered?:unknown; operation?:{kind:string;data:unknown}|null};
type Status = 'eligible'|'unavailable'|'mechanism';
type Row = Record<string,any>;
const str=(value:unknown)=>String(value??'');
const record=(value:unknown):Row=>value&&typeof value==='object'&&!Array.isArray(value)?value as Row:{};

// These are tombstones for old Core storage rows, not display classifications.
export const RETIRED_SYSTEM_ARTICLE_KEYS=new Set(['OTHER_INCOME','OTHER_EXPENSE','RENT','TAX']);

const publicRefs = new Set([
 'mechanism-services','mechanism-products','mechanism-purchase','mechanism-deposit','mechanism-personal-account','mechanism-transfer',
 'services-payment','services-prepayment','services-tips','services-refund','products-payment','products-tips','products-refund',
 'purchase-payment','purchase-refund','deposit-funding','deposit-payment','deposit-refund','personal-funding','personal-payment','personal-refund',
]);
const code=(value:unknown)=>/^[A-Z_]{1,80}$/.test(str(value))?str(value):'';
const direction=(value:unknown)=>['IN','OUT','TRANSFER'].includes(str(value))?str(value):'';
const unavailable=()=>new ServiceUnavailableException('Не удалось получить классификацию финансов Professional');

function codec(raw:RawArticle[]) {
 const aliases = new Map(raw.map((row,index)=>[row.articleId,'a'+index]));
 const local = new Map(raw.map((row,index)=>['a'+index,row]));
 const encode = (value:unknown) => {
  const id=str(value);
  return id ? aliases.get(id) || (publicRefs.has(id)?id:'u0') : '';
 };
 const decode=(value:unknown)=>{
  const ref=str(value);
  if(!ref||publicRefs.has(ref))return ref;
  const row=local.get(ref);
  if(!row)throw unavailable();
  return row.articleId;
 };
 const name=(ref:unknown,label:unknown)=>local.get(str(ref))?.name??str(label);
 const rows=raw.map(row=>({articleId:encode(row.articleId),parentArticleId:encode(row.parentArticleId),
   systemKey:code(row.systemKey),economicType:code(row.economicType),direction:direction(row.direction),archived:Boolean(row.archivedAt)}));
 const identity=(value:unknown):Identity|null=>{
  if(value===null)return null;
  const item=record(value);
  if(typeof item.articleId!=='string'||!item.articleId||typeof item.valueId!=='string')throw unavailable();
  return {articleId:decode(item.articleId),articleName:name(item.articleId,item.articleName),
    valueId:decode(item.valueId),valueName:name(item.valueId,item.valueName)};
 };
 const catalog=(value:unknown):Article[]=>{
  if(!Array.isArray(value))throw unavailable();
  const routes=(v:unknown):string[]=>{
   if(!Array.isArray(v)||v.some(key=>typeof key!=='string'||!code(key)))throw unavailable();
   return v;
  };
  return value.map(value=>{
   const row=record(value);
   if(!row.articleId||!Array.isArray(row.values))throw unavailable();
   return {...row,articleId:decode(row.articleId),name:name(row.articleId,row.name),routes:routes(row.routes),
     values:row.values.map((value:unknown)=>{
      const v=record(value);
      if(!v.valueId)throw unavailable();
      return {...v,valueId:decode(v.valueId),name:name(v.valueId,v.name),routes:routes(v.routes)};
     })} as Article;
  });
 };
 return {rows,encode,decode,identity,catalog};
}

export async function planManualArticle(raw:RawArticle[], articleId:string, valueId:string, routeDirection:string) {
 const wire=codec(raw);
 const plan=await requestProfessionalArticlePlan({mode:'manual',raw:wire.rows,
   manual:{articleId:wire.encode(articleId),valueId:wire.encode(valueId),direction:direction(routeDirection)}});
 const status=new Map<string,Status>();
 if(!Array.isArray(plan.status)||plan.status.length!==raw.length)throw unavailable();
 for(const value of plan.status){
  const item=record(value), id=wire.decode(item.ref);
  if(!id||status.has(id)||!['eligible','unavailable','mechanism'].includes(item.status))throw unavailable();
  status.set(id,item.status);
 }
 const result=plan.resolved;
 if(result===null)return {selected:null,status};
 const item=record(result), rawId=wire.decode(item.rawId), identity=wire.identity(item.identity);
 if(!identity||status.get(rawId)!=='eligible')throw unavailable();
 return {selected:{rawId,identity},status};
}

export async function planArticleSnapshot(raw:RawArticle[], ledger: LedgerInput[]) {
 const wire=codec(raw);
 const rows=ledger.map((row,index)=>{
  const op=row.operation, data=record(op?.data), items=record(data.settlement).items;
  const types=Array.isArray(items)?[...new Set(items.map(item=>{
   const type=str(record(item).sourceType)||'procedure';return ['product','procedure'].includes(type)?type:'other';
  }))]:[];
  const registered=row.registered?record(row.registered):null;
  return {ref:'e'+index,entry:{articleId:wire.encode(row.articleId),economicType:code(row.economicType),
    component:['tips','materials-refund'].includes(row.component)?row.component:'',direction:direction(row.direction)},
    operation:op?{kind:['inventory-supplier-refund','refund'].includes(op.kind)?op.kind:'',types}:null,
    registered:registered?{articleId:wire.encode(registered.articleId),valueId:wire.encode(registered.valueId)}:null};
 });
 const classified=new Map<string,Identity|null>();
 let catalog: Article[] | null=null;
 for(let offset=0;offset<Math.max(1,rows.length);offset+=750){
  const batch=rows.slice(offset,offset+750);
  const plan=await requestProfessionalArticlePlan({mode:'snapshot',raw:wire.rows,ledger:batch});
  catalog??=wire.catalog(plan.catalog);
  if(!Array.isArray(plan.classified)||plan.classified.length!==batch.length)throw unavailable();
  const pending=new Set(batch.map(row=>row.ref));
  for(const value of plan.classified){
   const item=record(value);
   if(!pending.delete(item.ref))throw unavailable();
   classified.set(item.ref,wire.identity(item.result));
  }
 }
 if(!catalog)throw unavailable();
 return {catalog,classified:rows.map(row=>classified.get(row.ref)??null)};
}

// Position movements already carry the route produced by Professional. This
// joins that route to the catalogue it just returned, without reclassifying.
export function articleIdentityForRoute(catalog:Article[],route:string):Identity|null {
 if(!route)return null;
 for(const a of catalog){
  const v=a.values.find(v=>v.routes.includes(route));
  if(v)return {articleId:a.articleId,articleName:a.name,valueId:v.valueId,valueName:v.name};
  if(a.routes.includes(route))return {articleId:a.articleId,articleName:a.name,valueId:'',valueName:''};
 }
 return null;
}
