import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {createRequire} from 'node:module';

export async function verifyJournalStockBrowser({candidateRoot,browserTools,professionalUrl,directCoreUrl,token,record,item}){
  const {chromium}=createRequire(join(browserTools,'package.json'))('playwright');
  const styles=(await readFile(join(candidateRoot,'index.html'),'utf8')).match(/<link rel="stylesheet"[^>]+>/g)??[];
  const writes=[],errors=[];
  let acknowledged=0;
  const harness=createServer(async(req,res)=>{
    const path=new URL(req.url,'http://127.0.0.1').pathname;
    const json=data=>res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify(data));
    try{
      if(path==='/')return res.writeHead(200,{'content-type':'text/html; charset=utf-8'}).end(
        '<!doctype html><meta charset="utf-8">'+styles.join('\n')+
        '<body><div id="app"><button id="expense">Расходники</button></div>'+
        '<script>globalThis.__PROFESSIONAL_API_BASE__="/api";globalThis.__PROFESSIONAL_RECORD_STOCK__=true;</script>'+
        '<script type="module" src="/fixture.mjs"></script>');
      if(path==='/fixture.mjs')return res.writeHead(200,{'content-type':'application/javascript'}).end([
        "import {openRecordConsumptionEditor} from '/core/records/consumables.js';",
        "import {setAuthToken} from '/core/auth.js';",
        'setAuthToken('+JSON.stringify(token)+');',
        'const record='+JSON.stringify(record)+';',
        'document.querySelector("#expense").onclick=()=>openRecordConsumptionEditor(record,record.procedures.map(service=>({...service,rows:[]})),{onSaved:()=>fetch("/verified-stock", {method:"POST"})});',
        'document.body.dataset.ready="yes";',
      ].join('\n'));
      if(path==='/verified-stock'){acknowledged++;return json({acknowledged});}
      if(path==='/api/inventory')return json({items:[item]});
      if(path==='/api/inventory/counterparties')return json([]);
      if(path.startsWith(directCoreUrl?'/api/business-state/records/':'/api/professional/inventory/records/')){
        writes.push([req.method,path]);
        const chunks=[];
        for await(const chunk of req)chunks.push(chunk);
        const response=await fetch(directCoreUrl?directCoreUrl+path.slice(4):professionalUrl+path.replace('/api/professional',''),{
          method:req.method,headers:{authorization:req.headers.authorization??'','content-type':'application/json'},
          body:Buffer.concat(chunks),
        });
        res.writeHead(response.status,{'content-type':'application/json'});
        return res.end(await response.text());
      }
      if(path.startsWith('/api/')){errors.push('Unexpected request: '+path);return res.writeHead(404).end();}
      if(!/^\/(?:core|ui|css|professional|journal|settings|timetable|online-booking)\/(?:[A-Za-z0-9._/-]|%[0-9A-Fa-f]{2})+\.(?:mjs|js|css)$/.test(path))
        return res.writeHead(404).end();
      const contents=await readFile(join(candidateRoot,decodeURIComponent(path.slice(1))));
      res.writeHead(200,{'content-type':path.endsWith('.css')?'text/css':'application/javascript'});
      return res.end(contents);
    }catch(error){errors.push(String(error));if(!res.headersSent)res.writeHead(500);return res.end();}
  });
  await new Promise(resolve=>harness.listen(0,'127.0.0.1',resolve));
  let browser;
  try{
    browser=await chromium.launch();
    const page=await browser.newPage({viewport:{width:1280,height:900}});
    page.on('pageerror',error=>errors.push(error.stack||String(error)));
    await page.goto('http://127.0.0.1:'+harness.address().port);
    await page.waitForSelector('body[data-ready="yes"]');
    await page.getByRole('button',{name:'Расходники',exact:true}).click();
    const action=page.locator('[data-record-consumption-action]');
    await action.click();
    const quantity=page.locator('[data-record-consumption-quantity]').first();
    await quantity.fill('11');
    await Promise.all([page.waitForResponse(response=>response.url().endsWith('/verified-stock')&&response.ok()), action.click()]);
    assert.equal(acknowledged,1);
    assert.deepEqual(writes,[['PUT',(directCoreUrl?'/api/business-state/records/':'/api/professional/inventory/records/')+record.id+'/consumables']]);
    assert.deepEqual(errors,[]);
  }catch(error){throw new Error('Journal stock editor failed: '+[String(error),...errors].join(' | '),{cause:error});}
  finally{await browser?.close();await new Promise(resolve=>harness.close(resolve));}
}
