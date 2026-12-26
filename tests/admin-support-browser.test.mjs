import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createServer} from 'node:http';
import {chromium} from 'playwright';
const html=readFileSync('admin/index.html');
const server=createServer((req,res)=>{if(req.url.startsWith('/admin/')){res.writeHead(200,{'Content-Type':'text/html'}).end(html);}else{res.writeHead(404).end();}});
await new Promise(r=>server.listen(0,'127.0.0.1',r));
const base='http://127.0.0.1:'+server.address().port;
const browser=await chromium.launch();
const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a/lwAAAAASUVORK5CYII=','base64');
try{
  for(const viewport of [{width:390,height:844},{width:1280,height:900}]){
    const page=await browser.newPage({viewport,serviceWorkers:'block'}),errors=[],requests=[],reads=[];
    const now=new Date().toISOString();
    const messages={u:[{id:'u-one',conversationId:'u',direction:'inbound',kind:'message',body:'Нужна помощь',attachments:[],createdAt:now,status:'sent',readAt:null}],
      p:[{id:'notice:tech',conversationId:'p',direction:'system',kind:'notification',body:'Изменились права',attachments:[],createdAt:now,status:'sent',readAt:null},{id:'p-one',conversationId:'p',direction:'inbound',kind:'message',body:'Профессиональный вопрос',attachments:[],createdAt:now,status:'sent',readAt:null}]};
    const contactRows=()=>Object.entries(messages).map(([id,rows])=>({id,role:id==='u'?'USER':'PROFESSIONAL',title:id==='u'?'Анна':'Александр',
      email:id+'@example.invalid',body:rows.at(-1).body,lastMessageAt:rows.at(-1).createdAt,channel:rows.at(-1).channel||'IN_APP',unreadCount:rows.filter(m=>m.direction==='inbound'&&!m.readAt).length}));
    await page.addInitScript(()=>localStorage.setItem('book.auth.token','support-admin-fixture'));
    page.on('pageerror',error=>errors.push(error.message));
    await page.route('http://localhost:3000/**',async route=>{
      const url=new URL(route.request().url()),path=url.pathname,method=route.request().method();
      const json=body=>route.fulfill({status:200,json:body,headers:{'Access-Control-Allow-Origin':'*','Access-Control-Allow-Headers':'*','Access-Control-Allow-Methods':'GET,POST,OPTIONS'}});
      if(method==='OPTIONS')return json({});
      if(path==='/auth/me')return json({id:'admin',email:'admin@example.invalid'});
      if(path==='/saas-admin/me')return json({account:{email:'admin@example.invalid'}});
      if(path==='/saas-admin/document-registry/sync')return json({});
      if(['/saas-admin/tenants','/saas-admin/capabilities','/saas-admin/tool-readiness'].includes(path))return json([]);
      if(path==='/platform-notices/push/configuration')return json({enabled:false});
      if(path==='/saas-admin/support')return json(contactRows());
      const match=path.match(/^\/saas-admin\/support\/([up])\/(messages|read|channels)$/);
      if(match){
        const [,id,action]=match;
        if(action==='channels')return json({channels:id==='p'?['IN_APP','EMAIL']:['IN_APP']});
        if(action==='read'){const payload=route.request().postDataJSON();reads.push({id,...payload});for(const m of messages[id])if(payload.messageIds.includes(m.id))m.readAt=now;return json({unreadCount:0});}
        if(method==='POST'){
          const payload=route.request().postDataJSON();requests.push({id,...payload});
          const row={...payload,id:'reply-'+id,conversationId:id,direction:'outbound',kind:'message',createdAt:now,status:'sent',readAt:null};
          messages[id].push(row);return json(row);
        }
        const query=(url.searchParams.get('q')||'').toLocaleLowerCase('ru');return json(messages[id].filter(m=>!query||m.body.toLocaleLowerCase('ru').includes(query)));
      }
      return json({});
    });
    await page.goto(base+'/admin/?support=1');
    const screen=page.locator('[data-admin-support]');
    await screen.locator('[data-thread="u"]').waitFor();await screen.locator('[data-thread="p"]').waitFor();
    assert.equal(await screen.locator('.support-unread').count(),2);
    await screen.locator('[data-support-filter]').click();await screen.getByRole('button',{name:'User',exact:true}).click();
    assert.equal(await screen.locator('[data-thread]').count(),1);
    await screen.locator('[data-support-sort]').click();await screen.getByRole('button',{name:'По имени',exact:true}).click();
    await screen.locator('[data-thread="u"]').click();
    await screen.getByText('Нужна помощь',{exact:true}).waitFor();
    assert.equal(await screen.locator('[data-channel="EMAIL"]').isDisabled(),true);
    assert.equal(await screen.locator('[data-support-thread-search]').isVisible(),false);
    await screen.locator('[data-support-find]').click();
    await screen.locator('[data-support-thread-search] input').fill('Нужна');
    await screen.getByText('Нужна помощь',{exact:true}).waitFor();
    await screen.locator('[data-support-find]').click();
    const appearance=await screen.locator('.admin-support-thread').evaluate(el=>({top:getComputedStyle(el).borderTopLeftRadius,bottom:getComputedStyle(el).borderBottomLeftRadius}));
    assert.equal(appearance.top,appearance.bottom);assert.notEqual(appearance.top,'0px');
    await screen.locator('[data-support-form] textarea').fill('Ответ клиенту');
    await screen.locator('[data-support-files]').setInputFiles({name:'Экран.png',mimeType:'image/png',buffer:png});
    await screen.getByText('Экран.png',{exact:true}).waitFor();
    await screen.getByRole('button',{name:'Отправить'}).click();
    await screen.getByText('Ответ клиенту',{exact:true}).waitFor();
    assert.equal(requests.length,1);assert.equal(requests[0].id,'u');assert.equal(requests[0].channel,'IN_APP');assert.equal(requests[0].attachments[0].name,'Экран.png');
    assert.ok(reads.some(r=>r.id==='u'&&r.messageIds.includes('u-one')));
    assert.ok(!reads.some(r=>r.id==='p'));
    await screen.locator('[data-support-back]').click();
    await screen.locator('[data-support-filter]').click();await screen.getByRole('button',{name:'Все аккаунты',exact:true}).click();
    await screen.locator('[data-thread="p"]').click();
    await screen.getByText('Профессиональный вопрос',{exact:true}).waitFor();
    await screen.locator('.support-bubble.is-system').getByText('Изменились права',{exact:true}).waitFor();
    await screen.locator('[data-channel="EMAIL"]').click();
    assert.equal(await screen.locator('[data-channel="EMAIL"]').getAttribute('aria-pressed'),'true');
    await screen.locator('[data-support-form] textarea').fill('Технический ответ');
    await screen.getByRole('button',{name:'Отправить'}).click();
    await screen.getByText('Технический ответ',{exact:true}).waitFor();
    assert.equal(requests.length,2);assert.equal(requests[1].id,'p');assert.equal(requests[1].channel,'EMAIL');
    assert.ok(!reads.some(r=>r.messageIds.includes('notice:tech')),'Admin never acknowledges a Professional system notice');
    assert.deepEqual(errors,[]);
    await page.close();
  }
  console.log('PASS actual generated Admin entry: both account roles, unread rows, filter/sort, search toggle, rounded H dialog, exact one native reply with screenshot and configured Email at 390/1280');
}finally{await browser.close();await new Promise(r=>server.close(r));}
