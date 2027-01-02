import { BadRequestException, ConflictException, ForbiddenException, Injectable, Logger, NotFoundException, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { randomBytes, randomUUID } from 'node:crypto';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma.service';
import { NotificationEventService } from '../notification/notification-event.service';
import { NotificationService } from '../notification/notification.service';
import { EmailChannelService } from '../communication/email-channel.service';
import { ConsentPolicyService } from '../tenant-document-archive/consent-policy.service';
import { ProcedureService } from '../procedure/procedure.service';
import { SaasAccessService } from '../saas-access/saas-access.service';
import { publishedDates } from './preliminary-rules';

const text = (v: unknown) => String(v ?? '').trim();
const obj = (v: unknown): Record<string,any> => v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string,any> : {};
const arr = (v: unknown): any[] => Array.isArray(v) ? v : [];
const json = (v: unknown) => v as Prisma.InputJsonValue;
const activeSnapshot = {path:['deletedAt'],equals:Prisma.AnyNull};
const safeToken = (v: unknown) => /^[A-Za-z0-9_-]{43}$/.test(text(v));
const template = (value: string, context: Record<string,any>) => value.replace(/\{\{\s*([\w.]+)\s*\}\}/g, (_m,path:string) => text(path.split('.').reduce<any>((value:any,key:string)=>obj(value)[key], context)));
// Do not accept an origin or return URL from the public booking request.
const invitationLink = (tenantId:string, workplaceKey:string, token:string) => `https://prof.va-tools.ru/booking?booking=${encodeURIComponent(tenantId)}&workplace=${encodeURIComponent(workplaceKey)}#preliminary=${encodeURIComponent(token)}`;

@Injectable()
export class PreliminaryBookingService implements OnModuleInit, OnModuleDestroy {
  private timer: NodeJS.Timeout | null = null;
  private busy = false;
  private readonly logger = new Logger(PreliminaryBookingService.name);
  constructor(private readonly prisma: PrismaService, private readonly events: NotificationEventService,
    private readonly notifications: NotificationService, private readonly email: EmailChannelService,
    private readonly consent: ConsentPolicyService, private readonly access: SaasAccessService,
    private readonly procedures: ProcedureService) {}
  onModuleInit() {
    this.timer=setInterval(()=>void this.scan().catch(()=>this.logger.warn('Preliminary booking notification scan failed')), 15000);
    this.timer.unref?.();
  }
  onModuleDestroy() { if(this.timer)clearInterval(this.timer); }

  async create(tenantId:string, input: {requestKey:string; workplaceKey:string; date:string; period:{from:string;to:string}; personKey:string; snapshot:Record<string,any>; knownDates:string[]}) {
    if(!/^[a-f0-9-]{36}$/i.test(input.requestKey)) throw new BadRequestException('Некорректный идентификатор предварительной записи');
    const personRow=await this.prisma.person.findFirst({where:{tenantId,key:input.personKey}});
    const owner=personRow?await this.notifications.bookingAccountForPerson(tenantId,{...obj(personRow.data),key:input.personKey}).catch(()=>null):null;
    const data={bookerAccountId:owner?.accountId||null,id:randomUUID(), tenantId, requestKey:input.requestKey, workplaceKey:input.workplaceKey, date:input.date,
      periodFrom:input.period.from, periodTo:input.period.to, personKey:input.personKey, snapshot:json(input.snapshot), knownDates:json(input.knownDates), resumeToken:randomBytes(32).toString('base64url')};
    const row=await this.prisma.preliminaryBooking.upsert({where:{tenantId_requestKey:{tenantId,requestKey:input.requestKey}},create:data,update:{}});
    if(obj(row.snapshot).deletedAt)throw new ConflictException('Предварительная запись удалена');
    if(row.workplaceKey!==input.workplaceKey || row.date!==input.date || row.personKey!==input.personKey || JSON.stringify(arr(obj(row.snapshot).participants).map(p=>[p.id,p.name,p.phone,arr(p.procedures).map(p=>p.id)]))!==JSON.stringify(arr(input.snapshot.participants).map(p=>[p.id,p.name,p.phone,arr(p.procedures).map(p=>p.id)]))) throw new ConflictException('Эта предварительная запись уже оформлена');
    // Notifications run on a durable persisted fact; failures never repeat submission.
    void this.scan().catch(()=>this.logger.warn('Preliminary booking notification scan failed'));
    return { preliminary:true, id:row.id, workplaceKey:row.workplaceKey, date:row.date };
  }

  // A phone lookup can decide whether an address exists, but the address
  // itself stays on the server. Only a uniquely resolved Person may reuse it.
  async savedBookerEmail(tenantId:string, personValue:unknown, phone:string) {
    const person=obj(personValue);
    if(!text(person.key))return '';
    const valid=(value:unknown)=>/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(text(value));
    const saved=[...arr(person.emails),person.email].map(value=>text(value).toLowerCase()).find(valid);
    if(saved)return saved;
    // A linked User may have a verified account Email not copied onto the card.
    try {
      const address=await this.notifications.verifiedEmailForPerson(tenantId,{...person,phone});
      return valid(address)?text(address).toLowerCase():'';
    } catch {return '';}
  }

  async list(tenantId:string) {
    await this.access.assertRealOperationsAllowed(tenantId);
    const rows=await this.prisma.preliminaryBooking.findMany({where:{tenantId,convertedAt:null,snapshot:activeSnapshot},orderBy:[{date:'asc'},{createdAt:'asc'}]});
    return {items:rows.map(r=>({id:r.id,date:r.date,workplaceId:r.workplaceKey,createdAt:r.createdAt,
      participants:arr(obj(r.snapshot).participants).map(p=>({id:text(p.id),name:text(p.name),phone:text(p.phone),person:obj(p.person),procedures:arr(p.procedures).map(p=>({id:text(p.id),name:text(p.name),duration:Number(p.duration)||0}))}))}))};
  }

  // Delete only the selected participant using a compare-and-swap on the
  // existing request snapshot. The final removal leaves an explicit tombstone
  // (not a converted visit), so stale submissions / invitations cannot revive it.
  async removeParticipant(tenantId:string,idValue:string,participantValue:string) {
    await this.access.assertRealOperationsAllowed(tenantId);
    const id=text(idValue),participantId=text(participantValue);
    if(!id||id.length>128||!participantId||participantId.length>128)throw new BadRequestException('Не указан участник предварительной записи');
    return this.prisma.$transaction(async tx=>{
      const row=await tx.preliminaryBooking.findFirst({where:{tenantId,id}});
      if(!row)throw new NotFoundException('Предварительная запись не найдена');
      if(row.convertedAt)throw new ConflictException('Предварительная запись уже подтверждена');
      const saved=obj(row.snapshot),participants=arr(saved.participants),removed=arr(saved.removedParticipantIds).map(text);
      if(removed.includes(participantId))return {id,participantId,remaining:participants.length,deleted:Boolean(saved.deletedAt)};
      if(saved.deletedAt)throw new NotFoundException('Предварительная запись удалена');
      if(!participants.some(p=>text(p.id)===participantId))throw new NotFoundException('Участник предварительной записи не найден');
      const remaining=participants.filter(p=>text(p.id)!==participantId);
      const hasBooker=remaining.some(p=>text(p.id)==='booker')||(saved.mode==='self'&&remaining.length===1);
      const mode=hasBooker?(remaining.length>1?'joint':'self'):'other';
      const deleted=!remaining.length;
      const snapshot={...saved,mode,participants:remaining,removedParticipantIds:[...removed,participantId],...(deleted?{deletedAt:new Date().toISOString()}:{})};
      const changed=await tx.preliminaryBooking.updateMany({
        where:{tenantId,id,convertedAt:null,snapshot:{equals:json(row.snapshot)}},data:{snapshot:json(snapshot)}
      });
      if(!changed.count)throw new ConflictException('Предварительная запись изменилась. Откройте её повторно.');
      if(deleted){
        // Preserve previously sent history, stop new notifications and remove
        // only the unread owner indicator for the deleted request.
        for(const field of ['receivedNotice','invitedNotice','ownerNotice'] as const) {
          await tx.preliminaryBooking.updateMany({where:{tenantId,id,[field]:'PENDING'},data:{[field]:'SKIPPED'}});
        }
        await tx.$executeRaw`UPDATE "ProfessionalServiceNotice" SET "readAt"=COALESCE("readAt",CURRENT_TIMESTAMP)
          WHERE "tenantId"=${tenantId} AND "type"='booking.preliminary-received' AND "metadata"->>'entityId'=${id}`;
      }
      return {id,participantId,remaining:remaining.length,deleted};
    });
  }

  // Only the authenticated organizer, resolved against the current exact
  // Person/Account relationship, may see a request. No public phone lookup.
  async listForAccount(accountId:string, now=new Date()) {
    const links=await this.prisma.accountTenantLink.findMany({where:{accountId},select:{tenantId:true}});
    const tenantIds=links.map(link=>link.tenantId);
    const rows=await this.prisma.preliminaryBooking.findMany({
      where:{convertedAt:null,snapshot:activeSnapshot,OR:[{bookerAccountId:accountId},{bookerAccountId:null,tenantId:{in:tenantIds}}]},
      orderBy:[{date:'asc'},{createdAt:'asc'}],
    });
    const items=[];
    const catalogs=new Map<string,Map<string,{minimum:number;display:string}>>();
    for(const row of rows) {
      try {await this.access.assertRealOperationsAllowed(row.tenantId);}
      catch(error){if(error instanceof ForbiddenException||error instanceof NotFoundException)continue;throw error;}
      const person=await this.prisma.person.findFirst({where:{tenantId:row.tenantId,key:row.personKey}});
      if(!person)continue;
      const owner=await this.notifications.bookingAccountForPerson(row.tenantId,{...obj(person.data),key:row.personKey}).catch(()=>null);
      if(owner?.accountId!==accountId)continue;
      const workplace=await this.prisma.workplace.findUnique({where:{tenantId_key:{tenantId:row.tenantId,key:row.workplaceKey}},include:{profile:{select:{name:true,surname:true,photo:true}}}});
      if(!workplace||workplace.deletedAt)continue;
      const localDate=new Intl.DateTimeFormat('sv-SE',{timeZone:workplace.timeZone||'Europe/Moscow',year:'numeric',month:'2-digit',day:'2-digit'}).format(now);
      if(row.periodTo<localDate)continue;
      const saved=obj(row.snapshot),participants=arr(saved.participants);
      // Old preliminary requests stored service identity/duration only. They
      // are still estimates; use the existing public catalog price for missing
      // fields, never manufacture a historical price or discount.
      const key=JSON.stringify([row.tenantId,row.workplaceKey]);
      if(participants.some(p=>arr(p.procedures).some(s=>!text(s.priceText)))&&!catalogs.has(key)){
        const state=await this.prisma.businessOperationalState.findUnique({where:{tenantId:row.tenantId}});
        const catalog=this.procedures.publicBookingCatalog(obj(state?.data).procedures,[row.workplaceKey]);
        const values=new Map<string,{minimum:number;display:string}>();
        for(const service of catalog) {
          const price=obj(arr(service.workplaces)[0]?.bookingPrice);
          if(text(price.display))values.set(text(service.id),{minimum:Number(price.minimum),display:text(price.display)});
        }
        catalogs.set(key,values);
      }
      const projectedParticipants=participants.map(p=>{
        const services=arr(p.procedures).map(s=>{
          const fallback=catalogs.get(key)?.get(text(s.id));
          const priceText=text(s.priceText)||fallback?.display||'Цена уточняется';
          const value=text(s.priceText)?s.cost:fallback?.minimum;
          const cost=priceText==='Бесплатно'?0:priceText==='Цена уточняется'||value==null||value===''||!Number.isFinite(Number(value))?null:Number(value);
          return {id:text(s.id),name:text(s.name),duration:Number(s.duration)||0,cost,priceText};
        });
        const known=services.length>0&&services.every(s=>s.cost!==null);
        const total=known?services.reduce((sum,s)=>sum+(s.cost??0),0):null;
        const variable=services.some(s=>s.priceText.startsWith('от '));
        const totalText=total===null?'Цена уточняется':total===0?'Бесплатно':(variable?'от ':'')+new Intl.NumberFormat('ru-RU',{maximumFractionDigits:2}).format(total)+' ₽';
        return {id:text(p.id),name:text(p.name),isBooker:saved.mode==='self'||(saved.mode==='joint'&&text(p.id)==='booker'),procedures:services,finance:{serviceTotal:total,planTotal:null,discountTotal:null},totalText,discountText:'—'};
      });
      items.push({id:row.id,tenantId:row.tenantId,workplaceKey:row.workplaceKey,date:row.date,periodFrom:row.periodFrom,periodTo:row.periodTo,
        professional:workplace.profile,workplace:{name:workplace.name,city:workplace.city,address:workplace.address},participants:projectedParticipants});
    }
    return {items};
  }

  private async deliverOwner(row:any) {
    if(!(await this.prisma.preliminaryBooking.findFirst({where:{id:row.id,convertedAt:null,snapshot:activeSnapshot},select:{id:true}})))return;
    const workplace=await this.prisma.workplace.findUnique({where:{tenantId_key:{tenantId:row.tenantId,key:row.workplaceKey}}});
    const result=await this.events.createEventForTenantOwner(row.tenantId,{type:'booking.preliminary-received',entityType:'preliminary-booking',entityId:row.id,factKey:`preliminary:${row.id}:owner`,context:{date:row.date,workplace:workplace?.name||''},metadata:{date:row.date,workplaceKey:row.workplaceKey,source:'online-booking'}});
    await this.prisma.preliminaryBooking.updateMany({where:{id:row.id,ownerNotice:'PENDING'},data:{ownerNotice:result.blocked?'SKIPPED':'QUEUED'}});
  }

  async findResume(tenantId:string, token:unknown) {
    if(!safeToken(token))throw new NotFoundException('Предварительная запись не найдена');
    await this.access.assertRealOperationsAllowed(tenantId);
    const row=await this.prisma.preliminaryBooking.findFirst({where:{tenantId,resumeToken:text(token)}});
    if(!row||obj(row.snapshot).deletedAt)throw new NotFoundException('Предварительная запись удалена или не найдена');
    if(row.convertedAt)throw new ConflictException('Предварительная запись уже подтверждена');
    if(!row.invitedAt)throw new ConflictException('Рабочие даты пока не открыты');
    return row;
  }
  async resume(tenantId:string, token:unknown) {
    const row=await this.findResume(tenantId,token);
    const saved=obj(row.snapshot);
    // The opaque capability grants access only to this request. Never expose a list or arbitrary tenant data.
    return {workplaceKey:row.workplaceKey, date:row.date, periodFrom:row.periodFrom,periodTo:row.periodTo,
      mode:saved.mode,booker:saved.booker,participants:arr(saved.participants).map(p=>({id:p.id,name:p.name,phone:p.phone,email:p.email,procedureIds:arr(p.procedures).map(s=>s.id)}))};
  }

  private async deliver(row:any, invited:boolean) {
    if(!(await this.prisma.preliminaryBooking.findFirst({where:{id:row.id,convertedAt:null,snapshot:activeSnapshot},select:{id:true}})))return;
    const field=invited?'invitedNotice':'receivedNotice';
    const type=invited?'booking.preliminary-dates-opened':'booking.preliminary-created';
    const policy=await this.events.getPolicy(row.tenantId,type) as {enabled?:boolean;bodyTemplate:string;titleTemplate:string};
    if(!policy.enabled) {await this.prisma.preliminaryBooking.updateMany({where:{id:row.id,[field]:'PENDING'},data:{[field]:'SKIPPED'}});return;}
    const personRow=await this.prisma.person.findFirst({where:{tenantId:row.tenantId,key:row.personKey}});
    const person:Record<string,any>={...obj(personRow?.data),key:row.personKey};
    const booker=obj(obj(row.snapshot).booker);
    const workplace=await this.prisma.workplace.findUnique({where:{tenantId_key:{tenantId:row.tenantId,key:row.workplaceKey}}});
    if(!personRow || (invited && (!workplace || workplace.deletedAt || workplace.visibleInPublicBooking===false))) {
      await this.prisma.preliminaryBooking.updateMany({where:{id:row.id,[field]:'PENDING'},data:{[field]:'SKIPPED'}});return;
    }
    const ctx={date:row.date, workplace:workplace?.name||'', link:invited?invitationLink(row.tenantId,row.workplaceKey,row.resumeToken):'', person:{name:text(person.name),surname:text(person.surname)}};
    const accountId=await this.notifications.resolveEventAccount(row.tenantId, {...person,phone:booker.phone});
    if(accountId) {
      // Same account-scoped service routing and deduplication as ordinary booking notices.
      const result:any=await this.events.createEventForPerson(row.tenantId,{...person,phone:booker.phone},{type,entityType:'preliminary-booking',entityId:row.id,factKey:`preliminary:${row.id}:${type}`,context:ctx});
      await this.prisma.preliminaryBooking.updateMany({where:{id:row.id,[field]:'PENDING'},data:{[field]:result.blocked?'SKIPPED':'QUEUED'}});
      return;
    }
    // A guest may supply an optional Email, or the resolved contact may already
    // have one. Use the existing channel with the same current-recipient guard.
    // Never invent or disclose an address for a legacy request.
    const address=text(obj(row.snapshot).deliveryEmail||booker.email).toLowerCase();
    const routing=await this.notifications.getRoutingPolicy(row.tenantId,'__delivery__');
    const consentState=await this.consent.contactPointConsentState(row.tenantId,'PHONE',booker.phone,'pdn-consent');
    const pdn=consentState.allowed||(!consentState.event&&obj(person.consentState).pdnActive===true);
    if(!address || !pdn || !arr(routing.channels).includes('EMAIL')) {
      await this.prisma.preliminaryBooking.updateMany({where:{id:row.id,[field]:'PENDING'},data:{[field]:'SKIPPED'}});return;
    }
    // Claim once across replicas; an uncertain SMTP outcome must not send a duplicate.
    const claimed=await this.prisma.preliminaryBooking.updateMany({where:{id:row.id,snapshot:activeSnapshot,[field]:'PENDING'},data:{[field]:'PROCESSING'}});
    if(!claimed.count)return;
    try {
      const guestContext={...ctx,person:{name:text(booker.name),surname:''}};
      let body=template(text(policy.bodyTemplate),guestContext);
      if(invited&&!body.includes(ctx.link))body+='\n'+ctx.link;
      const outcome=await this.email.sendMessage(row.tenantId,{phone:booker.phone,expectedEmail:address,subject:template(text(policy.titleTemplate),guestContext),body,purpose:'SERVICE'}, {personKey:row.personKey,email:address});
      await this.prisma.preliminaryBooking.updateMany({where:{id:row.id,[field]:'PROCESSING'},data:{[field]:outcome.status==='sent'?'SENT':outcome.status==='failed'?'FAILED':'UNKNOWN'}});
    } catch {await this.prisma.preliminaryBooking.updateMany({where:{id:row.id,[field]:'PROCESSING'},data:{[field]:'UNKNOWN'}});this.logger.warn('Preliminary booking guest email was not confirmed');}
  }

  async scan(now=new Date()) {
    if(this.busy)return;this.busy=true;
    try {
      const minDate=new Date(now.getTime()-86400000).toISOString().slice(0,10);
      await this.prisma.preliminaryBooking.updateMany({where:{convertedAt:null,snapshot:activeSnapshot,invitedNotice:'PENDING',periodTo:{lt:minDate}},data:{invitedNotice:'EXPIRED'}});
      await this.prisma.preliminaryBooking.updateMany({where:{convertedAt:null,snapshot:activeSnapshot,ownerNotice:'PENDING',periodTo:{lt:minDate}},data:{ownerNotice:'EXPIRED'}});
      const rows=await this.prisma.preliminaryBooking.findMany({where:{convertedAt:null,snapshot:activeSnapshot,OR:[{receivedNotice:'PENDING'},{invitedNotice:'PENDING'},{ownerNotice:'PENDING'}]},orderBy:{createdAt:'asc'}});
      const context=new Map<string,any>();
      for(const row of rows) {
        try {
          await this.access.assertRealOperationsAllowed(row.tenantId);
          if(row.ownerNotice==='PENDING'&&row.periodTo>=minDate){try{await this.deliverOwner(row);}catch{this.logger.warn('Preliminary booking owner notice pending');}}
          if(row.receivedNotice==='PENDING')await this.deliver(row,false);
          if(row.invitedNotice!=='PENDING')continue;
          if(row.invitedAt){await this.deliver(row,true);continue;}
          const workplace=await this.prisma.workplace.findUnique({where:{tenantId_key:{tenantId:row.tenantId,key:row.workplaceKey}}});
          if(!workplace||workplace.deletedAt||workplace.visibleInPublicBooking===false)continue;
          if(!context.has(row.tenantId))context.set(row.tenantId,obj((await this.prisma.businessOperationalState.findUnique({where:{tenantId:row.tenantId}}))?.data));
          const dates=publishedDates(context.get(row.tenantId).days,workplace,now).filter(d=>d>=row.periodFrom&&d<=row.periodTo&&!arr(row.knownDates).includes(d));
          if(!dates.length)continue;
          const claim=await this.prisma.preliminaryBooking.updateMany({where:{id:row.id,convertedAt:null,snapshot:activeSnapshot,invitedAt:null},data:{invitedAt:now}});
          if(claim.count)await this.deliver({...row,invitedAt:now},true);
        } catch {this.logger.warn('Preliminary booking notification pending');}
      }
    } finally {this.busy=false;}
  }
}
