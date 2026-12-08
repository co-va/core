import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { importProfessional, installProfessionalPlannerFixture } from './warehouse-planner-fixture.mjs';
const {financeArticleCatalog,classifyFinanceLedger,financeArticleRoute,RETIRED_SYSTEM_ARTICLE_KEYS,registeredFinanceArticle,resolveManualArticle}=await importProfessional('backend/finance/article-classification-plan.mjs');
const raw=[{articleId:'legacy-other',parentArticleId:'',name:'Прочие расходы',direction:'OUT',economicType:'OPERATING_EXPENSE',systemKey:'OTHER_EXPENSE'},{articleId:'custom',parentArticleId:'',name:'Моя статья',direction:'OUT',economicType:'OPERATING_EXPENSE',systemKey:''},{articleId:'custom-v',parentArticleId:'custom',name:'Моё значение',direction:'OUT',economicType:'OPERATING_EXPENSE',systemKey:''},{articleId:'material',parentArticleId:'',name:'Материалы',direction:'OUT',economicType:'OPERATING_EXPENSE',systemKey:'MATERIALS'}];
const c=financeArticleCatalog(raw);
const route=k=>financeArticleRoute(c,k);
assert.deepEqual(c.filter(a=>a.capability).map(a=>a.name),['Оказание услуг','Продажа товаров','Закупка','Депозит','Личный счёт','Перевод между кошельками']);
assert.equal(route('DEPOSIT_RECEIVED').articleId,route('DEPOSIT_SPEND').articleId);
assert.equal(route('DEPOSIT_SPEND').valueId,route('DEPOSIT_BENEFIT_GRANTED').valueId);
assert.equal(route('DEPOSIT_RETURN').valueId,route('DEPOSIT_BENEFIT_REVERSED').valueId);
assert.equal(route('MATERIALS').articleId,route('MATERIALS_REFUND').articleId);
assert.equal(classifyFinanceLedger({articleId:'material',economicType:'OPERATING_EXPENSE',component:'materials-refund'},{kind:'inventory-supplier-refund'},raw,c).valueId,'purchase-refund');
assert.equal(classifyFinanceLedger({economicType:'TIPS'},{kind:'payment',data:{settlement:{items:[{sourceType:'product'}]}}},raw,c).valueId,'products-tips');
assert.equal(classifyFinanceLedger({economicType:'SERVICE_REFUND'},{kind:'refund',data:{settlement:{items:[{sourceType:'procedure'}]}}},raw,c).valueId,'services-refund');
assert.equal(classifyFinanceLedger({economicType:'SERVICE_REVENUE'},{kind:'payment',data:{settlement:{items:[{sourceType:'procedure'},{sourceType:'product'}]}}},raw,c),null);
assert.equal(classifyFinanceLedger({articleId:'custom-v'},null,raw,c).articleId,'custom');
assert.ok(c.find(a=>a.articleId==='legacy-other').archived);
assert.equal(RETIRED_SYSTEM_ARTICLE_KEYS.size,4);
console.log('PASS finance article catalogue');

const serviceRaw={articleId:'s',parentArticleId:'',name:'Услуги',direction:'IN',economicType:'OPERATING_REVENUE',systemKey:'SERVICE_REVENUE'};
const withService=financeArticleCatalog([...raw,serviceRaw]);

assert.equal(financeArticleRoute(withService,'SERVICE_PREPAYMENT').valueName,'Предоплата');
assert.equal(resolveManualArticle([...raw,serviceRaw],withService,'mechanism-services','','IN').identity.valueId,'');
assert.equal(resolveManualArticle([...raw,serviceRaw],withService,'mechanism-services','services-payment','IN').rawId,'s');
assert.equal(resolveManualArticle([...raw,serviceRaw],withService,'mechanism-services','services-prepayment','IN'),null);
assert.equal(resolveManualArticle([...raw,serviceRaw],withService,'mechanism-services','','OUT'),null);
assert.equal(registeredFinanceArticle(withService,'mechanism-services','').valueName,'');


const require=createRequire(import.meta.url);
const {planManualArticle,planArticleSnapshot,articleIdentityForRoute}=require('../server/dist/finance/article-catalog.js');
const reset=await installProfessionalPlannerFixture();
const installedFetch=globalThis.fetch;
let seen=0;
globalThis.fetch=async (target,init)=>{
 if(String(target).endsWith('/finance/payment-plan')){
  const content=JSON.parse(init.body);
  if(content.intent==='article-classification'){
   seen++;
   assert.doesNotMatch(init.body,/custom-v|legacy-other|Прочие расходы|Моя статья|Моё значение/);
  }
 }
 return installedFetch(target,init);
};
try {
 const snap=await planArticleSnapshot([...raw,serviceRaw],[
  {articleId:'custom-v',economicType:'OPERATING_EXPENSE',direction:'OUT',component:'',operation:null},
  {articleId:'',economicType:'TIPS',direction:'IN',component:'tips',operation:{kind:'payment',data:{settlement:{items:[{sourceType:'product'}]}}}},
  {articleId:'',economicType:'SERVICE_REVENUE',direction:'IN',component:'',operation:{kind:'payment',data:{settlement:{items:[{sourceType:'product'},{sourceType:'procedure'}]}}}},
 ]);
 assert.deepEqual(snap.classified[0],{articleId:'custom',articleName:'Моя статья',valueId:'custom-v',valueName:'Моё значение'});
 assert.equal(snap.classified[1].valueId,'products-tips');
 assert.equal(snap.classified[2],null);
 assert.equal(articleIdentityForRoute(snap.catalog,'SERVICE_PREPAYMENT').valueId,'services-prepayment');
 const manual=await planManualArticle([...raw,serviceRaw],'mechanism-services','services-payment','IN');
 assert.equal(manual.selected.rawId,'s');
 assert.equal(manual.status.get('legacy-other'),'unavailable');
 assert.equal((await planManualArticle([...raw,serviceRaw],'mechanism-services','services-prepayment','IN')).selected,null);
 assert.equal(seen,3);
} finally { reset(); }
