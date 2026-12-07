import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createRequire } from 'node:module';

export async function verifyJournalPaymentEditor({
  candidateRoot, browserTools, professionalUrl, token, record, financeSnapshot, deposits,
}) {
  const { chromium }=createRequire(join(browserTools,'package.json'))('playwright');
  const appStyles=(await readFile(join(candidateRoot,'index.html'),'utf8')).match(/<link rel="stylesheet"[^>]+>/g) ?? [];
  const routes=[];
  const fail=[];
  let saved=0;
  let bridgeWrites=0;
  const harness=createServer(async (req,res)=>{
    const url=new URL(req.url,'http://127.0.0.1');
    const json=data=>res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify(data));
    try {
      if(url.pathname==='/'){
        return res.writeHead(200,{'content-type':'text/html; charset=utf-8'}).end(
          '<!doctype html><meta charset="utf-8">'+appStyles.join('\n')+
          '<body><div id="app"><div id="menu"><button data-record-payment-correct>Изменить платёж</button></div></div>'+
          '<script>globalThis.__PROFESSIONAL_API_BASE__="/api";</script><script type="module" src="/check.mjs"></script>');
      }
      if(url.pathname==='/check.mjs'){
        const code=[
          "import { hydrateFinanceFromServer } from '/core/finance/data.js';",
          "import { bindRecordPaymentActions } from '/core/payment/record-payment.js';",
          "import { setAuthToken } from '/core/auth.js';",
          'setAuthToken('+JSON.stringify(token)+');',
          "hydrateFinanceFromServer(await fetch('/api/finance').then(r=>r.json()));",
          'bindRecordPaymentActions(document.querySelector("#menu"),'+JSON.stringify(record)+',()=>fetch("/verified-save",{method:"POST"}));',
          'document.body.dataset.ready="yes";',
        ].join('\n');
        return res.writeHead(200,{'content-type':'application/javascript'}).end(code);
      }
      if(url.pathname==='/verified-save'){saved++;return json({saved});}
      if(url.pathname.startsWith('/api/professional/finance/payment-credits/')){
        routes.push([req.method,url.pathname]);
        const chunks=[];
        for await(const chunk of req) chunks.push(chunk);
        if(req.method==='POST')bridgeWrites++;
        const headers={authorization:req.headers.authorization ?? '',accept:'application/json'};
        if(req.method==='POST')headers['content-type']='application/json';
        const upstream=await fetch(professionalUrl+url.pathname.replace('/api/professional',''),{
          method:req.method,headers,...(req.method==='POST'?{body:Buffer.concat(chunks)}:{}),
        });
        res.writeHead(upstream.status,{'content-type':'application/json'});
        return res.end(await upstream.text());
      }
      if(url.pathname==='/api/finance')return json(await financeSnapshot());
      if(url.pathname==='/api/auxiliary-state/finance')return json({wallets:[{id:'cash',name:'Касса'}],investments:[],loans:[]});
      if(url.pathname.startsWith('/api/loyalty/deposits/person/'))return json(await deposits());
      if(url.pathname.startsWith('/api/')){
        fail.push('Unexpected request: '+url.pathname);
        return res.writeHead(404).end();
      }
      if(!/^\/(?:core|ui|css|professional|journal|settings|timetable|online-booking)\/(?:[A-Za-z0-9._/-]|%[0-9A-Fa-f]{2})+\.(?:mjs|js|css)$/.test(url.pathname))
        return res.writeHead(404).end();
      const contents=await readFile(join(candidateRoot,decodeURIComponent(url.pathname.slice(1))));
      res.writeHead(200,{'content-type':url.pathname.endsWith('.css')?'text/css':'application/javascript'});
      return res.end(contents);
    } catch (error) {
      fail.push(String(error?.message||error));
      if(!res.headersSent)res.writeHead(500);
      return res.end('Fixture request failed');
    }
  });
  await new Promise(resolve=>harness.listen(0,'127.0.0.1',resolve));
  let browser;
  try {
    browser=await chromium.launch();
    const page=await browser.newPage({viewport:{width:390,height:844},isMobile:true,hasTouch:true});
    const errors=[];
    page.on('pageerror',error=>errors.push(String(error?.message||error)));
    try {
      await page.goto('http://127.0.0.1:'+harness.address().port);
      await page.waitForSelector('body[data-ready="yes"]');
      await page.getByRole('button',{name:'Изменить платёж'}).click();
      const correction=page.locator('.record-payment-correction-q');
      const target=correction.locator('[data-record-payment-receipt="journal-receipt"]');
      await target.waitFor({state:'visible'});
      assert.equal(await correction.locator('[data-record-payment-correction-submit]').count(),0);
      assert.equal(bridgeWrites,0);
      await target.locator('.ui-select').filter({has:page.locator('[name="recordPaymentPurpose"]')}).locator('[data-ui-select-trigger]').click();
      await page.locator('[data-ui-select-option][data-value="program:deposit:actual"]').click();
      await Promise.all([
        page.waitForResponse(response=>response.url().endsWith('/verified-save')&&response.ok()),
        correction.getByRole('button',{name:'Сохранить',exact:true}).click(),
      ]);
      await target.waitFor({state:'detached'});
      assert.equal(saved,1,'The real modal must acknowledge the change and re-read payment state');
      assert.equal(bridgeWrites,1,'One click sends one credit command');
      assert.deepEqual(routes.filter(([method])=>method==='POST'),[['POST','/api/professional/finance/payment-credits/journal-receipt']]);
      assert.deepEqual(errors,[]);
      assert.deepEqual(fail,[]);
    } catch (error) {
      throw new Error('Journal editor failed: '+[String(error),...errors,...fail].join(' | '),{cause:error});
    }
  } finally {
    await browser?.close();
    await new Promise(resolve=>harness.close(resolve));
  }
}
