import {iconButton} from '../ui/buttons/index.js';
import {escapeHtml} from '../ui/utils/escape-html.js';

const glyph=path=>'<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">'+path+'</svg>';
const icons={
  back:glyph('<path d="M21 5v5a4 4 0 0 1-4 4H4m5-5-5 5 5 5"/>'),
  search:glyph('<circle cx="10.5" cy="10.5" r="6.5"/><path d="m16 16 5 5"/>'),
  filter:glyph('<path d="M3 4h18l-7 8v6l-4 2v-8z"/>'),
  sort:glyph('<path d="M4 4v16m-3-3 3 3 3-3M10 5h11M10 10h8M10 15h5"/>'),
  attach:glyph('<path d="m8.5 12.5 6.2-6.2a3.2 3.2 0 0 1 4.5 4.5l-8.3 8.3a5 5 0 0 1-7.1-7.1l8.1-8.1"/>'),
};
const h=escapeHtml;
const control=(icon,data,aria)=>iconButton(icons[icon],{className:'admin-support-action',data,aria});
const post=body=>({method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
const roleLabel=role=>role==='USER'?'User':'Professional';
const channelLabel=c=>c==='EMAIL'?'Email':'Чат';
const timestamp=value=>value?new Date(value).toLocaleString('ru-RU',{day:'2-digit',month:'2-digit',hour:'2-digit',minute:'2-digit'}):'';
const nativeUnread=rows=>(Array.isArray(rows)?rows:[]).reduce((sum,r)=>sum+Math.max(0,Number(r.unreadCount)||0),0);
const allowedTypes=['image/png','image/jpeg','image/webp','image/gif','application/pdf','video/mp4','video/quicktime','video/webm'];
const channelOptions=[['IN_APP','Чат'],['EMAIL','Email'],['TELEGRAM','Telegram']];

function picture(file){
  if(!allowedTypes.includes(file?.type)||!String(file?.dataUrl||'').startsWith('data:'+file.type+';base64,'))return '';
  if(file.type.startsWith('video/'))return '<video class="support-video" controls preload="metadata" src="'+h(file.dataUrl)+'"></video>';
  if(file.type==='application/pdf')return '<a class="support-pdf" href="'+h(file.dataUrl)+'" download="'+h(file.name||'Документ.pdf')+'">'+h(file.name||'PDF')+'</a>';
  return '<a class="support-image" href="'+h(file.dataUrl)+'" target="_blank" rel="noopener"><img src="'+h(file.dataUrl)+'" alt="'+h(file.name||'Изображение')+'"></a>';
}
function bubble(row){
  const outgoing=row.direction==='outbound',status=row.status==='read'?'Прочитано':row.status==='sent'?'Отправлено':row.status==='failed'?'Не отправлено':row.status==='unknown'?'Результат не подтверждён':'Отправляется';
  return '<div class="support-bubble '+(row.direction==='system'?'is-system':outgoing?'is-outgoing':'is-incoming')+'" data-support-message="'+h(row.id)+'">'+(row.channel==='EMAIL'?'<small>Email</small>':'')
    + (Array.isArray(row.attachments)?row.attachments.map(picture).join(''):'')
    + '<span>'+h(row.body||'')+'</span><small>'+h(timestamp(row.createdAt))+(outgoing?' · '+status:'')+'</small></div>';
}
async function attachments(files){
  const list=[...files];
  if(list.length>3||list.some(f=>f.size>8*1024*1024))throw Error('До трёх файлов, до 8 МБ каждый');
  return Promise.all(list.map(file=>{
    if(!allowedTypes.includes(file.type))throw Error('Разрешены фото, PDF и видеозаписи MP4, MOV, WebM');
    return new Promise((resolve,reject)=>{const reader=new FileReader();reader.onload=()=>resolve({name:file.name,type:file.type,size:file.size,dataUrl:reader.result});reader.onerror=()=>reject(Error('Не удалось открыть файл'));reader.readAsDataURL(file);});
  }));
}
const filters={
  status:[['all','Все'],['unread','Непрочитанные'],['read','Прочитанные']],
  role:[['all','Все аккаунты'],['USER','User'],['PROFESSIONAL','Professional']],
  channel:[['all','Все каналы'],['IN_APP','Чат'],['EMAIL','Email']],
  period:[['all','За всё время'],['1','За 24 часа'],['7','За 7 дней'],['30','За 30 дней']],
};
const sorts=[['newest','Сначала новые'],['oldest','Сначала старые'],['name','По имени'],['unread','Сначала непрочитанные']];

export function renderAdminSupport(container,{request,onExit,onUnread,initialThread=''}) {
  const root=document.createElement('section');
  root.className='admin-support-screen';root.dataset.adminSupport='true';container.append(root);
  let rows=[],selected=null,disposed=false,sending=false,requestSequence=0,timer,searchText='',threadSearch='',channel='IN_APP',available=['IN_APP'],pending=null,chosen=[];
  const criteria={status:'all',role:'all',channel:'all',period:'all',sort:'newest'};
  const current=()=>!disposed&&root.isConnected;
  const summary=()=>onUnread(nativeUnread(rows));
  const fail=(e)=>{const error=root.querySelector('[data-support-error]');if(error)error.textContent=e?.message||'Не удалось загрузить поддержку';};
  const clearError=()=>{const error=root.querySelector('[data-support-error]');if(error)error.textContent='';};
  const listPath='/support';
  const threadPath=()=>'/support/'+encodeURIComponent(selected.id);
  const unread=(r)=>Math.max(0,Number(r.unreadCount)||0);
  const time=(r)=>Date.parse(r.lastMessageAt)||0;
  function refresh(){
    if(!current())return;
    if(selected){if(!sending&&!threadSearch)void loadMessages();}
    else void loadList();
  }
  function showList(){
    requestSequence++;selected=null;threadSearch='';pending=null;chosen=[];
    root.innerHTML='<header class="admin-support-header">'+control('back','data-support-exit','Назад')+'<h1>Поддержка</h1></header>'
      +'<div class="admin-support-tools"><input type="search" data-support-search aria-label="Поиск по имени или email" placeholder="Поиск по имени или email" value="'+h(searchText)+'">'
      +control('filter','data-support-filter','Фильтр')+control('sort','data-support-sort','Сортировка')+'</div>'
      +'<div data-support-menu hidden></div><p data-support-error role="status"></p><div class="admin-support-list" data-support-list></div>';
    root.querySelector('[data-support-exit]').onclick=()=>{cleanup();onExit();};
    root.querySelector('[data-support-search]').oninput=e=>{searchText=e.target.value;drawList();};
    root.querySelector('[data-support-filter]').onclick=()=>showMenu('filter');
    root.querySelector('[data-support-sort]').onclick=()=>showMenu('sort');
    drawList();
  }
  function showMenu(kind){
    const host=root.querySelector('[data-support-menu]');
    if(!host.hidden&&host.dataset.kind===kind){host.hidden=true;return;}
    host.dataset.kind=kind;host.hidden=false;
    const groups=kind==='filter'?Object.entries(filters):[['sort',sorts]];
    host.innerHTML=groups.map(([key,options])=>'<div class="admin-support-menu-group">'+options.map(([value,label])=>'<button type="button" aria-pressed="'+(criteria[key]===value)+'" data-criterion="'+key+'" data-value="'+value+'">'+h(label)+'</button>').join('')+'</div>').join('');
    host.querySelectorAll('button').forEach(button=>button.onclick=()=>{criteria[button.dataset.criterion]=button.dataset.value;host.hidden=true;drawList();});
  }
  function drawList(){
    const host=root.querySelector('[data-support-list]');if(!host||selected)return;
    const q=searchText.trim().toLocaleLowerCase('ru'),before=Date.now()-Number(criteria.period)*86400000;
    const visible=rows.filter(r=>(!q||[r.title,r.name,r.email,r.tenantName,r.body].join(' ').toLocaleLowerCase('ru').includes(q))
      &&(criteria.status==='all'||(criteria.status==='unread'?unread(r)>0:!unread(r)))
      &&(criteria.role==='all'||criteria.role===r.role)&&(criteria.channel==='all'||criteria.channel===r.channel)
      &&(criteria.period==='all'||time(r)>=before));
    visible.sort((a,b)=>criteria.sort==='name'?String(a.title).localeCompare(String(b.title),'ru'):
      criteria.sort==='oldest'?time(a)-time(b):criteria.sort==='unread'?unread(b)-unread(a)||time(b)-time(a):time(b)-time(a));
    host.innerHTML=visible.length?visible.map(r=>'<button class="admin-support-row" data-thread="'+h(r.id)+'"><span><strong>'+h(r.title)+'</strong><small>'+h(roleLabel(r.role)+' · '+(r.body||'Вложение'))+'</small></span><span class="support-row-end"><time>'+h(timestamp(r.lastMessageAt))+'</time>'+(unread(r)?'<b class="support-unread">'+unread(r)+'</b>':'')+'</span></button>').join(''):'<p class="support-empty">Диалогов нет</p>';
    host.querySelectorAll('[data-thread]').forEach(button=>button.onclick=()=>{const row=rows.find(r=>r.id===button.dataset.thread);if(row)void open(row);});
  }
  async function loadList(){
    const version=requestSequence;
    try{const result=await request(listPath);if(!current()||version!==requestSequence||selected)return;if(!Array.isArray(result))throw Error('Список поддержки недоступен');rows=result;summary();clearError();drawList();}
    catch(error){if(current()&&version===requestSequence)fail(error);}
  }
  function drawChannels(){
    const host=root.querySelector('[data-support-channels]');if(!host)return;
    host.innerHTML='<div class="admin-support-switch" role="group" aria-label="Канал отправки">'+channelOptions.map(([value,label])=>'<button type="button" data-channel="'+value+'" aria-pressed="'+(channel===value)+'" '+(!available.includes(value)?'disabled title="Канал недоступен"':'')+'>'+label+'</button>').join('')+'</div>';
    host.querySelectorAll('[data-channel]').forEach(button=>button.onclick=()=>{if(sending)return;channel=button.dataset.channel;pending=null;drawChannels();});
  }
  async function open(row){
    selected=row;requestSequence++;const version=requestSequence;threadSearch='';channel='IN_APP';available=['IN_APP'];chosen=[];pending=null;
    root.innerHTML='<header class="admin-support-header">'+control('back','data-support-back','Назад к списку')+'<h1>'+h(row.title)+'</h1>'+control('search','data-support-find','Поиск по переписке')+'</header>'
      +'<div data-support-channels></div><div data-support-thread-search hidden><input type="search" aria-label="Поиск по переписке" placeholder="Поиск по переписке"></div>'
      +'<div class="admin-support-thread"><div class="admin-support-log" role="log" data-support-log></div><p data-support-error role="status"></p>'
      +'<form class="admin-support-composer" data-support-form><div data-support-attachments></div><input hidden type="file" accept="image/png,image/jpeg,image/webp,image/gif,application/pdf,video/mp4,video/quicktime,video/webm" multiple data-support-files>'
      +control('attach','data-support-attach','Прикрепить файл')+'<textarea name="body" rows="1" placeholder="Написать сообщение…"></textarea><button type="submit" class="ui-button support-send" aria-label="Отправить">➤</button></form></div>';
    root.querySelector('[data-support-back]').onclick=()=>{if(sending)return;showList();void loadList();};
    const find=root.querySelector('[data-support-thread-search]'),input=find.querySelector('input');
    root.querySelector('[data-support-find]').onclick=()=>{find.hidden=!find.hidden;if(find.hidden){input.value='';threadSearch='';void loadMessages();}else input.focus();};
    input.oninput=()=>{threadSearch=input.value.trim();void loadMessages();};
    const form=root.querySelector('[data-support-form]'),fileInput=root.querySelector('[data-support-files]');
    root.querySelector('[data-support-attach]').onclick=()=>fileInput.click();
    fileInput.onchange=async()=>{try{chosen=await attachments(fileInput.files);pending=null;form.querySelector('[data-support-attachments]').textContent=chosen.map(f=>f.name).join(' · ');clearError();}catch(e){chosen=[];fileInput.value='';fail(e);}};
    form.elements.body.oninput=()=>{pending=null;};
    form.onsubmit=async e=>{
      e.preventDefault();if(sending||!current()||!available.includes(channel))return;
      const body=form.elements.body.value.trim();if(!body&&!chosen.length)return;
      pending ||= {body,attachments:chosen,channel,clientMessageId:crypto.randomUUID()};
      sending=true;form.querySelector('[type=submit]').disabled=true;
      try{
        const result=await request(threadPath()+'/messages',post(pending));if(!current()||version!==requestSequence)return;
        if(!result?.id||result.conversationId!==row.id)throw Error('Не подтверждено сохранение сообщения');
        form.reset();chosen=[];pending=null;form.querySelector('[data-support-attachments]').textContent='';
        clearError();await loadMessages();
      }catch(error){if(current())fail(error);}
      finally{sending=false;if(form.isConnected)form.querySelector('[type=submit]').disabled=false;}
    };
    drawChannels();
    try{const result=await request(threadPath()+'/channels');if(current()&&version===requestSequence){available=Array.isArray(result?.channels)?result.channels.filter(c=>channelOptions.some(([id])=>id===c)):['IN_APP'];drawChannels();}}
    catch(error){if(current()&&version===requestSequence)fail(error);}
    await loadMessages();
  }
  let logSequence=0;
  async function loadMessages(){
    if(!selected||!current())return;
    const id=selected.id,query=threadSearch,revision=++logSequence,version=requestSequence;
    try{
      const data=await request(threadPath()+'/messages'+(query?'?q='+encodeURIComponent(query):''));
      if(!current()||version!==requestSequence||revision!==logSequence||id!==selected?.id||query!==threadSearch)return;
      if(!Array.isArray(data))throw Error('Переписка недоступна');
      const log=root.querySelector('[data-support-log]'),nearEnd=log.scrollHeight-log.scrollTop-log.clientHeight<70;
      log.innerHTML=data.length?data.map(bubble).join(''):'<p class="support-empty">'+(query?'Ничего не найдено':'Сообщений пока нет')+'</p>';
      if(nearEnd||query)log.scrollTop=log.scrollHeight;
      clearError();
      if(!query){
        const ids=data.filter(m=>m.direction==='inbound'&&!m.readAt).map(m=>m.id);
        if(ids.length){
          const result=await request(threadPath()+'/read',post({messageIds:ids}));
          if(current()&&version===requestSequence){selected.unreadCount=Number(result?.unreadCount)||0;summary();}
        }
      }
      const updated=await request(listPath);
      if(current()&&version===requestSequence&&Array.isArray(updated)){rows=updated;summary();}
    }catch(error){if(current()&&version===requestSequence&&revision===logSequence)fail(error);}
  }
  const onOutside=e=>{const menu=root.querySelector('[data-support-menu]');if(menu&&!menu.hidden&&!menu.contains(e.target)&&!e.target.closest('[data-support-filter],[data-support-sort]'))menu.hidden=true;};
  root.addEventListener('click',onOutside);
  function cleanup(){disposed=true;clearInterval(timer);root.remove();}
  showList();void loadList().then(()=>{if(initialThread&&current()){const row=rows.find(r=>r.id===initialThread);if(row)void open(row);}});
  timer=setInterval(()=>{if(current())refresh();else cleanup();},5000);
  return cleanup;
}
