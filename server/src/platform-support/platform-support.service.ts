import {BadRequestException, ForbiddenException, Injectable, NotFoundException} from '@nestjs/common';
import {Prisma, PlatformSupportMessage, PlatformSupportThread} from '@prisma/client';
import {PrismaService} from '../prisma.service';
import {ProfessionalPushService} from '../push/professional-push.service';
import {WebPushService} from '../notification/web-push.service';
import {TransactionalEmailService} from '../transactional-email/transactional-email.service';
import {PlatformNoticeService} from '../platform-notice/platform-notice.service';
import {SUPPORT_NOTICE_TYPES} from './support-scope';

type Subject = {accountId:string; membershipId?:never} | {membershipId:string; accountId?:never; tenantId:string; platformAccountId:string};
type Attachment={name:string;type:string;size:number;dataUrl:string};
type Incoming={body?:unknown;attachments?:unknown;clientMessageId?:unknown;channel?:unknown};
const text=(value:unknown)=>String(value??'').trim();
const limitOf=(value:unknown)=>Math.max(1,Math.min(300,Math.trunc(Number(value)||300)));
const searchOf=(value:unknown)=>text(value).replace(/[\\%_]/g,'\\$&');
const visibleClient={OR:[{channel:'IN_APP'},{channel:'EMAIL',status:'sent'}]};
const unreadNative={channel:'IN_APP',readAt:null};

function validated(input:Incoming){
  const body=text(input?.body),clientMessageId=text(input?.clientMessageId)||null;
  if(body.length>20000)throw new BadRequestException('Сообщение слишком длинное');
  if(clientMessageId&&!/^[A-Za-z0-9_-]{1,128}$/.test(clientMessageId))throw new BadRequestException('Некорректный идентификатор сообщения');
  if(input.attachments!=null&&!Array.isArray(input.attachments))throw new BadRequestException('Некорректные вложения');
  const source=(input.attachments||[]) as unknown[];
  if(source.length>3)throw new BadRequestException('Не больше трёх файлов');
  const attachments=source.map((item):Attachment=>{
    const row=item&&typeof item==='object'?item as Record<string,unknown>:{};
    const name=text(row.name).slice(0,200),type=text(row.type).toLowerCase(),dataUrl=text(row.dataUrl);
    const prefix='data:'+type+';base64,',encoded=dataUrl.slice(prefix.length);
    if(!name||!['image/png','image/jpeg','image/webp','image/gif','application/pdf','video/mp4','video/quicktime','video/webm'].includes(type)||!dataUrl.startsWith(prefix)
       ||encoded.length>12*1024*1024||!(/^[A-Za-z0-9+/]+={0,2}$/).test(encoded))throw new BadRequestException('Разрешены фото, PDF и видеозаписи MP4, MOV, WebM');
    const data=Buffer.from(encoded,'base64');
    const valid=type==='image/png'?data.subarray(0,8).equals(Buffer.from('89504e470d0a1a0a','hex')):
      type==='image/jpeg'?data.subarray(0,3).equals(Buffer.from('ffd8ff','hex')):
      type==='image/webp'?data.toString('ascii',0,4)==='RIFF'&&data.toString('ascii',8,12)==='WEBP':
      type==='image/gif'?/^(GIF87a|GIF89a)$/.test(data.toString('ascii',0,6)):
      type==='application/pdf'?data.toString('ascii',0,5)==='%PDF-':
      type==='video/webm'?data.subarray(0,4).equals(Buffer.from('1a45dfa3','hex')):
      data.toString('ascii',4,8)==='ftyp';
    if(!valid||data.length!==Number(row.size)||data.toString('base64')!==encoded)throw new BadRequestException('Не удалось проверить файл');
    if(data.length>8*1024*1024)throw new BadRequestException('Размер одного файла не больше 8 МБ');
    return {name,type,size:data.length,dataUrl};
  });
  if(!body&&!attachments.length)throw new BadRequestException('Введите сообщение или прикрепите файл');
  return {body,attachments,clientMessageId};
}
function message(row:PlatformSupportMessage,admin=false){
  return {id:row.id,conversationId:admin?row.threadId:'support',direction:row.direction,channel:row.channel,
    kind:'message',body:row.body,attachments:row.attachments,createdAt:row.createdAt,readAt:row.readAt,
    deliveredAt:row.readAt,status:row.status==='processing'&&Date.now()-row.createdAt.getTime()>120000?'unknown':row.status};
}
const noticeBody=(row:{title:string;body:string})=>[row.title,row.body].filter(Boolean).join('\n');
const systemMessage=(row:{id:string;title:string;body:string;createdAt:Date;readAt:Date|null},conversationId:string)=>({id:'notice:'+row.id,conversationId,direction:'system',kind:'notification',channel:'IN_APP',body:noticeBody(row),attachments:[],createdAt:row.createdAt,readAt:row.readAt,deliveredAt:null,status:row.readAt?'read':'sent'});
const chronological=<T extends {id:string;createdAt:Date}>(items:T[],take:number)=>items.sort((a,b)=>b.createdAt.getTime()-a.createdAt.getTime()||b.id.localeCompare(a.id)).slice(0,take).reverse();

@Injectable()
export class PlatformSupportService{
  constructor(private readonly prisma:PrismaService,private readonly professionalPush:ProfessionalPushService,
    private readonly userPush:WebPushService,private readonly email:TransactionalEmailService,
    private readonly platformNotices:PlatformNoticeService){}

  async professional(platformAccountId:string,tenantId:string):Promise<Subject>{
    const membership=await this.prisma.membership.findUnique({where:{tenantId_platformAccountId:{tenantId,platformAccountId}},select:{id:true}});
    if(!membership)throw new ForbiddenException('Нет доступа к рабочему пространству');
    return {membershipId:membership.id,tenantId,platformAccountId};
  }

  private key(subject:Subject){return subject.accountId?{accountId:subject.accountId}:{membershipId:subject.membershipId};}
  private thread(subject:Subject){return this.prisma.platformSupportThread.findUnique({where:this.key(subject)});}
  private noticeWhere(subject:Subject):Prisma.PlatformNoticeWhereInput|null{
    return subject.membershipId?{tenantId:subject.tenantId,platformAccountId:subject.platformAccountId,type:{in:SUPPORT_NOTICE_TYPES}}:null;
  }
  private async nativeUnread(threadId:string|undefined,direction:string){
    return threadId?this.prisma.platformSupportMessage.count({where:{threadId,direction,...unreadNative}}):0;
  }
  async summary(subject:Subject){
    const thread=await this.thread(subject),where=this.noticeWhere(subject);
    const [last,native,notice,noticeUnread]=await Promise.all([
      thread?this.prisma.platformSupportMessage.findFirst({where:{threadId:thread.id,...visibleClient},select:{body:true,createdAt:true},orderBy:[{createdAt:'desc'},{id:'desc'}]}):null,
      this.nativeUnread(thread?.id,'outbound'),
      where?this.prisma.platformNotice.findFirst({where,orderBy:[{createdAt:'desc'},{id:'desc'}]}):null,
      where?this.prisma.platformNotice.count({where:{...where,readAt:null}}):0,
    ]);
    const newest=notice&&(!last||notice.createdAt>last.createdAt)?{body:noticeBody(notice),createdAt:notice.createdAt}:last;
    return {id:'support',title:'Поддержка',body:newest?(newest.body||'Вложение'):'',lastMessageAt:newest?.createdAt||null,unreadCount:native+noticeUnread};
  }
  async messages(subject:Subject,limit:unknown,q:unknown){
    const thread=await this.thread(subject),where=this.noticeWhere(subject),query=searchOf(q),take=limitOf(limit);
    const records=await Promise.all([
      thread?this.prisma.platformSupportMessage.findMany({where:{threadId:thread.id,...visibleClient,...(query?{body:{contains:query,mode:'insensitive' as const}}:{})},
        orderBy:[{createdAt:'desc'},{id:'desc'}],take}):[],
      where?this.prisma.platformNotice.findMany({where:{...where,...(query?{OR:[{title:{contains:query,mode:'insensitive' as const}},{body:{contains:query,mode:'insensitive' as const}}]}:{})},orderBy:[{createdAt:'desc'},{id:'desc'}],take}):[],
    ]);
    return chronological([...records[0].map(row=>message(row)),...records[1].map(row=>systemMessage(row,'support'))],take);
  }
  private observed(value:unknown){
    if(!Array.isArray(value)||value.length>300||value.some(id=>typeof id!=='string'||id.length>160))throw new BadRequestException('Некорректный список сообщений');
    return [...new Set(value as string[])];
  }
  async read(subject:Subject,value:unknown){
    const ids=this.observed(value),thread=await this.thread(subject),where=this.noticeWhere(subject);
    if(ids.length)await this.prisma.$transaction(async tx=>{
      if(thread)await tx.platformSupportMessage.updateMany({where:{threadId:thread.id,direction:'outbound',...unreadNative,id:{in:ids}},data:{status:'read',readAt:new Date()}});
      if(where)await tx.platformNotice.updateMany({where:{...where,readAt:null,id:{in:ids.filter(id=>id.startsWith('notice:')).map(id=>id.slice(7))}},data:{readAt:new Date()}});
    });
    return {unreadCount:(await this.summary(subject)).unreadCount};
  }

  private async persist(thread:PlatformSupportThread,direction:string,channel:string,input:ReturnType<typeof validated>,adminId?:string,recipientEmail=''){
    const {body,attachments,clientMessageId}=input;
    const existing=async()=>clientMessageId?this.prisma.platformSupportMessage.findUnique({where:{threadId_direction_clientMessageId:{threadId:thread.id,direction,clientMessageId}}}):null;
    let original=await existing();
    const same=(row:PlatformSupportMessage)=>{
      const storedAttachments=row.attachments;
      return row.body===body&&row.channel===channel&&Array.isArray(storedAttachments)&&storedAttachments.length===attachments.length&&attachments.every((a,i)=>{
        const stored=storedAttachments[i] as Record<string,unknown>;return stored&&stored.name===a.name&&stored.type===a.type&&stored.size===a.size&&stored.dataUrl===a.dataUrl;
      });
    };
    if(original){
      if(!same(original))throw new BadRequestException('Идентификатор уже использован для другого сообщения');
      return {row:original,created:false};
    }
    try{
      const row=await this.prisma.$transaction(async tx=>{
        const created=await tx.platformSupportMessage.create({data:{threadId:thread.id,direction,channel,adminId,body,
          attachments:attachments as Prisma.InputJsonValue,clientMessageId,recipientEmail,status:channel==='EMAIL'?'processing':'sent'}});
        await tx.platformSupportThread.update({where:{id:thread.id},data:{updatedAt:created.createdAt}});
        return created;
      });
      return {row,created:true};
    }catch(error){
      if(!(error instanceof Prisma.PrismaClientKnownRequestError)||error.code!=='P2002'||!clientMessageId)throw error;
      original=await existing();
      if(!original||!same(original))throw new BadRequestException('Идентификатор уже использован для другого сообщения');
      return {row:original,created:false};
    }
  }

  async send(subject:Subject,input:Incoming){
    if(input?.channel&&text(input.channel)!=='IN_APP')throw new BadRequestException('Поддержка принимает сообщения только в чате');
    const payload=validated(input||{});
    const key=this.key(subject);
    let thread:PlatformSupportThread;
    try{thread=await this.prisma.platformSupportThread.upsert({where:key,create:key,update:{}});}
    catch(error){if(!(error instanceof Prisma.PrismaClientKnownRequestError)||error.code!=='P2002')throw error;
      thread=await this.prisma.platformSupportThread.findUniqueOrThrow({where:key});}
    const {row,created}=await this.persist(thread,'inbound','IN_APP',payload);
    if(created){
      const admins=await this.prisma.platformAdmin.findMany({select:{platformAccountId:true}});
      const count=await this.prisma.platformSupportMessage.count({where:{direction:'inbound',...unreadNative}});
      await Promise.all(admins.map(admin=>this.professionalPush.send(admin.platformAccountId,{id:row.id,type:'support.message',
        title:'Новое сообщение в поддержке',body:row.body.slice(0,160)||'Вложение',badgeCount:count,url:'/admin/?support='+encodeURIComponent(thread.id)}).catch(()=>null)));
    }
    return message(row);
  }

  private async adminThread(id:string){
    const thread=await this.prisma.platformSupportThread.findUnique({where:{id},include:{account:{select:{profileData:true}},membership:true}});
    if(!thread||thread.account&&text((thread.account.profileData as Record<string,unknown>)?.deletedAt)||!thread.account&&!thread.membership)
      throw new NotFoundException('Диалог не найден');
    return thread;
  }
  async adminList(){
    const threads=await this.prisma.platformSupportThread.findMany({include:{account:{select:{name:true,surname:true,email:true,profileData:true}},membership:{include:{account:{select:{email:true}},tenant:{select:{name:true,profiles:{select:{platformAccountId:true,name:true,surname:true}}}}}},
      messages:{select:{body:true,createdAt:true,channel:true},orderBy:[{createdAt:'desc'},{id:'desc'}],take:1},_count:{select:{messages:{where:{direction:'inbound',...unreadNative}}}}},
      orderBy:[{updatedAt:'desc'},{id:'desc'}]});
    return threads.filter(t=>t.messages.length&&(!t.account||!text((t.account.profileData as Record<string,unknown>)?.deletedAt))).map(t=>{
      const last=t.messages[0],profile=t.membership?.tenant.profiles.find(p=>p.platformAccountId===t.membership?.platformAccountId);
      const name=t.account?[t.account.name,t.account.surname].filter(Boolean).join(' '):[profile?.name,profile?.surname].filter(Boolean).join(' ')||t.membership?.tenant.name;
      return {id:t.id,title:name||t.account?.email||t.membership?.account.email||'Контакт',role:t.account?'USER':'PROFESSIONAL',
        name:name||'',email:t.account?.email||t.membership?.account.email||'',tenantName:t.membership?.tenant.name||'',
        body:last.body||'Вложение',lastMessageAt:last.createdAt,unreadCount:t._count.messages,channel:last.channel};
    });
  }
  async adminMessages(id:string,limit:unknown,q:unknown){
    const thread=await this.adminThread(id),query=searchOf(q),take=limitOf(limit);
    const membership=thread.membership,where=membership?this.noticeWhere({membershipId:membership.id,tenantId:membership.tenantId,platformAccountId:membership.platformAccountId}):null;
    const [rows,notices]=await Promise.all([
      this.prisma.platformSupportMessage.findMany({where:{threadId:id,...(query?{body:{contains:query,mode:'insensitive' as const}}:{})},orderBy:[{createdAt:'desc'},{id:'desc'}],take}),
      where?this.prisma.platformNotice.findMany({where:{...where,...(query?{OR:[{title:{contains:query,mode:'insensitive' as const}},{body:{contains:query,mode:'insensitive' as const}}]}:{})},orderBy:[{createdAt:'desc'},{id:'desc'}],take}):[],
    ]);
    return chronological([...rows.map(row=>message(row,true)),...notices.map(row=>systemMessage(row,id))],take);
  }
  async adminRead(id:string,value:unknown){
    await this.adminThread(id);
    const ids=this.observed(value);
    if(ids.length)await this.prisma.platformSupportMessage.updateMany({where:{threadId:id,direction:'inbound',...unreadNative,id:{in:ids}},data:{status:'read',readAt:new Date()}});
    return {unreadCount:await this.nativeUnread(id,'inbound')};
  }

  private async verifiedEmail(thread:PlatformSupportThread){
    if(!this.email.configurationStatus().configured)return '';
    const rows=thread.accountId?await this.prisma.$queryRaw<Array<{email:string}>>`
        SELECT a.email FROM "Account" a JOIN "AccountContact" c ON c."accountId"=a.id AND c."type"='EMAIL'
          AND c."isPrimary" AND LOWER(c.value)=LOWER(a.email)
        WHERE a.id=${thread.accountId} AND a."emailVerifiedAt" IS NOT NULL AND COALESCE(a."profileData"->>'deletedAt','')=''
      `:await this.prisma.$queryRaw<Array<{email:string}>>`
        SELECT a.email FROM "Membership" p JOIN "PlatformAccount" a ON a.id=p."platformAccountId"
        LEFT JOIN "PlatformNotificationPreference" f ON f."tenantId"=p."tenantId" AND f."platformAccountId"=a.id
        WHERE p.id=${thread.membershipId} AND a."emailVerifiedAt" IS NOT NULL AND COALESCE(f."emailEnabled",TRUE)
      `;
    return rows.length===1&&text(rows[0].email).includes('@')?text(rows[0].email).toLowerCase():'';
  }
  async adminChannels(id:string){
    const thread=await this.adminThread(id);
    return {channels:['IN_APP',...(await this.verifiedEmail(thread)?['EMAIL']:[])]};
  }
  async adminSend(id:string,adminId:string,input:Incoming){
    const thread=await this.adminThread(id),channel=text(input?.channel)||'IN_APP',payload=validated(input||{});
    const recipient=channel==='EMAIL'?await this.verifiedEmail(thread):'';
    if(channel!=='IN_APP'&&(channel!=='EMAIL'||!recipient))throw new BadRequestException('Канал поддержки недоступен');
    const {row,created}=await this.persist(thread,'outbound',channel,payload,adminId,recipient);
    if(!created)return message(row,true);
    if(channel==='EMAIL'){
      let status='unknown',externalId='';
      if(await this.verifiedEmail(thread)!==recipient)status='failed';
      else try{
        const result=await this.email.send({to:recipient,subject:'Ответ поддержки VA Tools',text:row.body,
          html:'<div style="white-space:pre-wrap">'+row.body.replace(/[&<>"']/g,char=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[char]||char))+'</div>',
          tag:'platform-support',idempotencyKey:row.id,attachments:payload.attachments.map(a=>({filename:a.name,content:Buffer.from(a.dataUrl.split(',')[1],'base64'),contentType:a.type}))});
        if(result.messageId){status='sent';externalId=result.messageId;}
      }catch{/* SMTP acceptance may be uncertain; never retransmit automatically. */}
      return message(await this.prisma.platformSupportMessage.update({where:{id:row.id},data:{status,externalId}}),true);
    }
    const push={id:row.id,title:'Поддержка',body:row.body.slice(0,160)||'Вложение',type:'support.message',url:'/?support=1'};
    if(thread.accountId)await this.userPush.dispatchSupportMessage(thread.accountId,push).catch(()=>null);
    else if(thread.membership)await this.platformNotices.pushToSupportProfessional(thread.membership.platformAccountId,thread.membership.tenantId,push).catch(()=>null);
    return message(row,true);
  }
}
