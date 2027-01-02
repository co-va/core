import {communicationCanRead,resolveDirectAccount,verifiedDirectEmailOwner} from './communication-account-owner';
import { Prisma } from '@prisma/client';
import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { BusinessStateService } from '../business-state/business-state.service';
import { PlatformNoticeService } from '../platform-notice/platform-notice.service';
import { PrismaService } from '../prisma.service';
import { normalizeMessagePurpose, type MessagePurpose } from './message-purpose';

type TelegramIdentityRow = {
  id: string;
  personPhone: string;
  uei: string;
  externalUserId: string;
  display: string;
};

type CommunicationMessageRow = {
  id: string;
  tenantId: string;
  personPhone: string;
  uei: string;
  direction: string;
  kind: string;
  purpose: MessagePurpose | null;
  channel: string;
  body: string;
  attachments: unknown;
  externalMessageId: string;
  externalThreadId: string;
  status: string;
  createdAt: Date;
  sentAt: Date | null;
  deliveredAt: Date | null;
  readAt: Date | null;
  failedAt: Date | null;
  error: string;
};

function text(value: unknown) {
  return String(value ?? '').trim();
}

function objectValue(value: unknown): Record<string, any> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, any> : {};
}

function canonicalPhone(value: unknown) {
  const digits = text(value).replace(/\D/g, '');
  if (digits.length === 10) return `7${digits}`;
  if (digits.length === 11 && digits.startsWith('8')) return `7${digits.slice(1)}`;
  return digits;
}

function canonicalEmail(value: unknown) {
  const email = text(value).toLowerCase();
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ? email : '';
}

function personHasPhone(person: Record<string, any>, phone: string) {
  const phones = Array.isArray(person.phones) ? person.phones : [];
  return phones.some((value) => canonicalPhone(value) === phone);
}

function telegramUsername(value: unknown) {
  const clean = text(value).replace(/^@+/, '');
  return clean ? `@${clean}` : '';
}

export function normalizeCommunicationAttachments(value: unknown) {
  const source = Array.isArray(value) ? value.slice(0, 3) : [];
  let totalEncoded = 0;
  return source.map((raw) => {
    const item = objectValue(raw);
    const type = text(item.type).toLowerCase();
    const name = text(item.name).slice(0, 200) || 'Медиа';
    const dataUrl = text(item.dataUrl);
    const size = Math.max(0, Number(item.size || 0));
    if (!/^(image|video)\//.test(type) && type!=='application/pdf') throw new BadRequestException('Поддерживаются только фото, видео и PDF');
    if (!dataUrl.startsWith(`data:${type};base64,`)) throw new BadRequestException('Некорректный медиафайл');
    if (size > 8 * 1024 * 1024) throw new BadRequestException('Один файл должен быть не больше 8 МБ');
    if (dataUrl.length > 12 * 1024 * 1024) throw new BadRequestException('Медиафайл слишком большой');
    totalEncoded += dataUrl.length;
    if (totalEncoded > 24 * 1024 * 1024) throw new BadRequestException('Слишком большой общий объём вложений');
    return { name, type, size, dataUrl };
  });
}

@Injectable()
export class CommunicationService {
  private readonly logger = new Logger(CommunicationService.name);
  constructor(
    private readonly prisma: PrismaService,
    private readonly businessState: BusinessStateService,
    private readonly platformNotices: PlatformNoticeService,
  ) {}

  async ensureTelegramThreadIdentity(tenantId: string, input: { telegramUserId?: unknown; username?: unknown }) {
    const externalUserId = text(input?.telegramUserId);
    if (!/^-?\d+$/.test(externalUserId)) throw new BadRequestException('Некорректный Telegram ID');
    const display = telegramUsername(input?.username);
    const rows = await this.prisma.$queryRaw<TelegramIdentityRow[]>`
      INSERT INTO "CommunicationIdentity" (
        "id", "tenantId", "personPhone", "uei", "channel", "externalUserId", "display", "verifiedAt", "createdAt", "updatedAt"
      ) VALUES (
        ${randomUUID()}, ${tenantId}, '', '', 'TELEGRAM', ${externalUserId}, ${display}, NULL, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
      )
      ON CONFLICT ("tenantId", "channel", "externalUserId") DO UPDATE
      SET "display" = CASE WHEN EXCLUDED."display" <> '' THEN EXCLUDED."display" ELSE "CommunicationIdentity"."display" END,
          "updatedAt" = CURRENT_TIMESTAMP
      RETURNING "id", "personPhone", "uei", "externalUserId", "display"
    `;
    return rows[0] || null;
  }

  async telegramThreadIdentity(tenantId: string, externalThreadId: unknown) {
    const externalUserId = text(externalThreadId);
    if (!/^-?\d+$/.test(externalUserId)) return null;
    const rows = await this.prisma.$queryRaw<TelegramIdentityRow[]>`
      SELECT "id", "personPhone", "uei", "externalUserId", "display"
      FROM "CommunicationIdentity"
      WHERE "tenantId" = ${tenantId}
        AND "channel" = 'TELEGRAM'
        AND "externalUserId" = ${externalUserId}
      LIMIT 1
    `;
    return rows[0] || null;
  }

  // Resolve contact-facing names by stable Telegram ID, scoped to this tenant's
  // actual contacts. A username may be absent until the person messages the bot.
  async telegramContactUsernames(tenantId: string, idsValue: unknown) {
    const ids = [...new Set(text(idsValue).split(',').map(text)
      .filter((id) => /^-?\d{5,20}$/.test(id)))].slice(0, 40);
    if (!ids.length) return { usernames: [] };
    const state = await this.businessState.get(tenantId);
    const allowed = new Set((Array.isArray(state.people) ? state.people : [])
      .flatMap((person) => {
        const telegrams = objectValue(person).telegrams;
        return Array.isArray(telegrams) ? telegrams.map(text) : [];
      }));
    const matched = ids.filter((id) => allowed.has(id));
    const identities = await Promise.all(matched.map((id) => this.telegramThreadIdentity(tenantId, id)));
    return {
      usernames: matched.map((id, index) => ({ id, username: text(identities[index]?.display) }))
        .filter(({ username }) => /^@[A-Za-z0-9_]{5,32}$/.test(username)),
    };
  }

  async emailIdentity(tenantId: string, input: { phone?: unknown; uei?: unknown }, requestedRecipient?: { personKey: string; email: string }) {
    const personPhone = canonicalPhone(input?.phone);
    const requestedUei = text(input?.uei)==='0000'?'':text(input?.uei);
    if (!personPhone && !requestedUei) throw new BadRequestException('Не указан человек');

    const business = await this.businessState.get(tenantId);
    const state=objectValue(business.uei),relations=objectValue(state.relations),entities=objectValue(state.entities);
    const people = (Array.isArray(business.people) ? business.people : []).map(value=>objectValue(value));
    const ueiOf=(person:Record<string,any>)=>text(relations['person:'+text(person.key)]||person.uei);
    // UEI is authoritative. A phone shared with another card must never
    // cause an email to be sent to that unrelated card.
    const group=requestedUei?people.filter(person=>ueiOf(person)===requestedUei):people.filter(person=>personHasPhone(person,personPhone));
    if(requestedUei&&personPhone&&!group.some(person=>personHasPhone(person,personPhone)))return null;
    const matches=personPhone?group.filter(person=>personHasPhone(person,personPhone)):group;
    let person=matches.length===1?matches[0]:null;
    if(!person&&requestedUei&&matches.length>1){
      const entity=objectValue(entities[requestedUei]),owner=objectValue(entity.owner);
      const members=Array.isArray(entity.members)?entity.members.map(text):[];
      if(owner.type==='person')person=matches.find(row=>text(row.key)===text(owner.id)&&members.includes('person:'+text(row.key)))||null;
    }
    if(!person)return null;
    // An internal service request may use its explicitly submitted address only if
    // the same uniquely resolved card still contains that address. Ordinary messages retain the primary address.
    const emails=(Array.isArray(person.emails)?person.emails:[]).map(canonicalEmail).filter(Boolean);
    const requestedEmail=canonicalEmail(requestedRecipient?.email);
    if(requestedRecipient && (text(person.key)!==requestedRecipient.personKey || !requestedEmail || !emails.includes(requestedEmail)))return null;
    const email=requestedRecipient?requestedEmail:emails[0]||'';
    if(!email)return null;
    const resolvedPhone=personPhone||(Array.isArray(person.phones)?person.phones:[]).map(canonicalPhone).find(Boolean)||'';
    const resolvedUei=ueiOf(person);
    return {id:'email:'+text(person.key), personPhone:resolvedPhone, uei:resolvedUei, externalUserId:email, display:email};
  }

  async recordMessage(tenantId: string, input: {
    phone?: unknown; uei?: unknown; direction?: unknown; kind?: unknown; purpose?: unknown; channel?: unknown; body?: unknown; attachments?: unknown;
    externalMessageId?: unknown; externalThreadId?: unknown; status?: unknown; error?: unknown; occurredAt?: Date;
  }, linkage?: {conversationId?:string;authorParticipantId?:string;accountId?:string;replyToId?:string;forwardedFromId?:string;poll?:unknown}) {
    const personPhone = canonicalPhone(input?.phone);
    const uei = text(input?.uei);
    const direction = text(input?.direction).toLowerCase() || 'system';
    const kind = text(input?.kind).toLowerCase() || 'message';
    const purpose = normalizeMessagePurpose(input?.purpose);
    if (!purpose) throw new BadRequestException('Не указан purpose сообщения');
    const channel = text(input?.channel).toUpperCase() || 'IN_APP';
    const body = text(input?.body);
    const attachments = normalizeCommunicationAttachments(input?.attachments);
    const attachmentsJson = JSON.stringify(attachments);
    const status = text(input?.status).toLowerCase() || 'created';
    const externalMessageId = text(input?.externalMessageId);
    const externalThreadId = text(input?.externalThreadId);
    const error = text(input?.error).slice(0, 2000);
    const telegramExternalThread = channel === 'TELEGRAM' && /^-?\d+$/.test(externalThreadId);
    if (!personPhone && !uei && !telegramExternalThread && !linkage?.accountId) throw new BadRequestException('Не указан человек');
    if (!body && !attachments.length) throw new BadRequestException('Пустое сообщение');
    const id = randomUUID();
    const now = new Date();
    const sourceTime=input.occurredAt;
    const createdAt=sourceTime instanceof Date&&Number.isFinite(sourceTime.getTime())&&sourceTime<=now?sourceTime:now;
    // A real external direct email may be visible only to its verified
    // account destination. Uncertain history provenance must not turn a
    // successful provider send into a failed/retried provider operation.
    let accountId=linkage?.accountId||'';
    if(!accountId&&purpose==='DIRECT'&&channel==='EMAIL'&&externalThreadId)
      accountId=await verifiedDirectEmailOwner(this.prisma,this.businessState,tenantId,personPhone,uei,externalThreadId).catch(()=> '');
    const persist = async (tx:Prisma.TransactionClient) => {
      const inserted=await tx.$executeRaw`
      INSERT INTO "CommunicationMessage" (
        "id", "tenantId", "personPhone", "uei", "direction", "kind", "purpose", "channel", "body", "attachments",
        "externalMessageId", "externalThreadId", "status", "createdAt", "sentAt", "deliveredAt", "failedAt", "error",
        "conversationId","authorParticipantId","replyToId","forwardedFromId","poll","accountId","recipientResolved"
      ) VALUES (
        ${id}, ${tenantId}, ${personPhone}, ${uei}, ${direction}, ${kind}, ${purpose}, ${channel}, ${body}, ${attachmentsJson}::jsonb,
        ${externalMessageId}, ${externalThreadId}, ${status}, ${createdAt},
        ${status === 'sent' ? now : null}, ${status === 'delivered' ? now : null}, ${status === 'failed' ? now : null}, ${error},
        ${linkage?.conversationId||null}, ${linkage?.authorParticipantId||null},
        ${linkage?.replyToId||null}, ${linkage?.forwardedFromId||null}, ${linkage?.poll?JSON.stringify(linkage.poll):null}::jsonb,${accountId||null},TRUE
      ) ON CONFLICT DO NOTHING
    `;
      if(linkage?.conversationId) {
        if(!inserted)throw new BadRequestException('Не удалось сохранить сообщение');
        await tx.$executeRaw`UPDATE "MessengerConversation" SET "updatedAt"=CURRENT_TIMESTAMP
          WHERE id=${linkage.conversationId} AND "tenantId"=${tenantId}`;
      }
      return inserted;
    };
    const inserted=linkage?.conversationId?await this.prisma.$transaction(persist):await persist(this.prisma);
    if(!inserted){
      if(!externalMessageId)throw new BadRequestException('Не удалось сохранить сообщение');
      // Telegram IDs are per chat, not per bot. A replay returns the actual
      // stored message, never a new non-existent random ID.
      const existing=await this.prisma.$queryRaw<CommunicationMessageRow[]>`
        SELECT "id","tenantId","personPhone","uei","direction","kind","purpose","channel","body","attachments",
          "externalMessageId","externalThreadId","status","createdAt","sentAt","deliveredAt","readAt","failedAt","error"
        FROM "CommunicationMessage" WHERE "tenantId"=${tenantId} AND "channel"=${channel}
          AND "externalMessageId"=${externalMessageId} AND (${channel}<>'TELEGRAM' OR "externalThreadId"=${externalThreadId}) LIMIT 1
      `;
      if(!existing[0])throw new BadRequestException('Не удалось сохранить сообщение');
      return {...existing[0],replayed:true};
    }
    if (inserted && direction === 'inbound' && purpose === 'DIRECT' && status !== 'failed') {
      await this.platformNotices.pushToTenantOwner(tenantId, {
        type: 'DIRECT_MESSAGE_RECEIVED',
        title: 'Новое сообщение',
        body: body || (attachments.length ? 'Новое вложение' : ''),
        metadata: {
          tenantId,
          url: '/',
          phone: personPhone,
          uei,
          channel,
          externalThreadId,
        },
      }).catch(() => ({ sent: 0, failed: 0 }));
    }
    return { id, tenantId, personPhone, uei, direction, kind, purpose, channel, body, attachments, externalMessageId, externalThreadId, status, createdAt, error, replayed:false };
  }

  // Common outbound EMAIL/Telegram attempt. Persist one logical message
  // before the provider call. An uncertain acceptance must not be reported
  // as a failure and cause a second send.
  async submitExternalMessage(tenantId:string,input:{
    phone?:unknown;uei?:unknown;purpose:MessagePurpose;channel:'EMAIL'|'TELEGRAM';externalThreadId:string;body:string;
  },send:()=>Promise<string>,definitivelyRejected:(error:unknown)=>boolean){
    const pending=await this.recordMessage(tenantId,{...input,direction:'outbound',kind:'message',status:'processing'});
    let receipt='',outcome:'sent'|'failed'|'unknown'='unknown',failure:unknown=null;
    try { receipt=text(await send());if(receipt&&receipt!=='0')outcome='sent'; }
    catch(error){failure=error;outcome=definitivelyRejected(error)?'failed':'unknown';}
    const detail=failure instanceof Error?failure.message:failure?text(failure):outcome==='unknown'?'Не подтверждён результат отправки':'';
    try{
      const rows=await this.prisma.$queryRaw<CommunicationMessageRow[]>`
        UPDATE "CommunicationMessage" SET "status"=${outcome},"externalMessageId"=${outcome==='sent'?receipt:''},
          "sentAt"=CASE WHEN ${outcome}='sent' THEN CURRENT_TIMESTAMP ELSE NULL END,
          "failedAt"=CASE WHEN ${outcome}='failed' THEN CURRENT_TIMESTAMP ELSE NULL END,
          "error"=${detail.slice(0,2000)}
        WHERE "tenantId"=${tenantId} AND id=${pending.id} AND "status"='processing'
        RETURNING "id","tenantId","personPhone","uei","direction","kind","purpose","channel","body","attachments",
          "externalMessageId","externalThreadId","status","createdAt","sentAt","deliveredAt","readAt","failedAt","error"
      `;
      if(!rows[0])throw new Error('Не удалось подтвердить результат');
      return rows[0]; // the original attempt shows its confirmed or uncertain state
    }catch(error){
      this.logger.warn('External message receipt was not persisted: '+(error instanceof Error?error.message:String(error)));
      // The persisted processing row remains single. Do not retry the provider.
      return {...pending,status:'unknown',error:'Результат отправки не подтверждён'};
    }
  }

  async resolveDirectAccount(tenantId:string,phoneValue:unknown,ueiValue:unknown) {
    return resolveDirectAccount(this.prisma,this.businessState,tenantId,phoneValue,ueiValue);
  }

  async listThreadForAccount(tenantId:string,accountId:string,limit=500) {
    const safeLimit=Math.max(1,Math.min(1000,Math.floor(Number(limit)||500)));
    await this.prisma.$executeRaw`UPDATE "CommunicationMessage" m
      SET "status"='read',"readAt"=CURRENT_TIMESTAMP,"deliveredAt"=COALESCE(m."deliveredAt",CURRENT_TIMESTAMP)
      WHERE m."tenantId"=${tenantId} AND m."direction"='outbound' AND m."purpose"='DIRECT'
        AND m."readAt" IS NULL AND m."failedAt" IS NULL AND m."status"<>'failed' AND ${communicationCanRead('m',accountId)}`;
    return this.prisma.$queryRaw<CommunicationMessageRow[]>`
      SELECT "id","tenantId","personPhone","uei","direction","kind","purpose","channel","body","attachments",
        "externalMessageId","externalThreadId","status","createdAt","sentAt","deliveredAt","readAt","failedAt","error"
      FROM "CommunicationMessage" m WHERE m."tenantId"=${tenantId} AND ${communicationCanRead('m',accountId)}
      ORDER BY m."createdAt" ASC,m.id ASC LIMIT ${safeLimit}`;
  }

  async listThread(tenantId: string, input: { phone?: unknown; uei?: unknown }, limit = 300) {
    const personPhone = canonicalPhone(input?.phone);
    const uei = text(input?.uei);
    if (!personPhone && !uei) throw new BadRequestException('Не указан человек');
    const safeLimit = Math.max(1, Math.min(1000, Math.floor(Number(limit) || 300)));
    return this.prisma.$queryRaw<CommunicationMessageRow[]>`
      SELECT "id", "tenantId", "personPhone", "uei", "direction", "kind", "purpose", "channel", "body", "attachments",
             "externalMessageId", "externalThreadId", "status", "createdAt", "sentAt", "deliveredAt", "readAt", "failedAt", "error"
      FROM "CommunicationMessage"
      WHERE "tenantId" = ${tenantId}
        AND ((${personPhone} <> '' AND "personPhone" = ${personPhone}) OR (${uei} <> '' AND "uei" = ${uei}))
      ORDER BY "createdAt" ASC, "id" ASC LIMIT ${safeLimit}
    `;
  }

  async listThreads(tenantId: string, limit = 200) {
    const safeLimit = Math.max(1, Math.min(500, Math.floor(Number(limit) || 200)));
    return this.prisma.$queryRaw<CommunicationMessageRow[]>`
      SELECT DISTINCT ON (COALESCE(NULLIF("uei", ''), "personPhone"))
             "id", "tenantId", "personPhone", "uei", "direction", "kind", "purpose", "channel", "body", "attachments",
             "externalMessageId", "externalThreadId", "status", "createdAt", "sentAt", "deliveredAt", "readAt", "failedAt", "error"
      FROM "CommunicationMessage"
      WHERE "tenantId" = ${tenantId}
        AND ("uei" <> '' OR "personPhone" <> '')
      ORDER BY COALESCE(NULLIF("uei", ''), "personPhone"), "createdAt" DESC, "id" DESC
      LIMIT ${safeLimit}
    `;
  }
}
