import {communicationCanRead,communicationOwner,communicationEmailCanRead} from './communication-account-owner';
import { BadRequestException, ForbiddenException, Injectable, NotFoundException, Logger } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma.service';
import { CommunicationService, normalizeCommunicationAttachments } from './communication.service';
import { markMessengerConversationRead } from './messenger-read';
import { notificationAccountOwner } from '../notification/notification-account-owner';
import { NotificationService } from '../notification/notification.service';

export type MessengerActor = 'professional' | 'person';

type Identity = { phone?: unknown; uei?: unknown; accountId?:string };
type ConversationRow = {
  id: string; tenantId: string; type: string; title: string; personPhone: string; uei: string; accountId?:string|null;
  archivedAt: Date | null; mutedUntil: Date | null; createdAt: Date; updatedAt: Date;
};
type ParticipantRow = {
  id: string; conversationId: string; kind: string; refId: string; display: string; role: string; joinedAt: Date; leftAt: Date | null;
};
type MessageRow = {
  id: string; tenantId: string; personPhone: string; uei: string; direction: string; kind: string; purpose: string | null; channel: string;
  body: string; attachments: unknown; externalMessageId: string; externalThreadId: string; status: string; createdAt: Date; sentAt: Date | null;
  deliveredAt: Date | null; readAt: Date | null; failedAt: Date | null; error: string; conversationId: string | null;
  authorParticipantId: string | null; replyToId: string | null; forwardedFromId: string | null; editedAt: Date | null; deletedAt: Date | null;
  pinnedAt: Date | null; reactions: unknown; poll: unknown;
};

function text(value: unknown) { return String(value ?? '').trim(); }
function canonicalPhone(value: unknown) {
  const digits = text(value).replace(/\D/g, '');
  if (digits.length === 10) return `7${digits}`;
  if (digits.length === 11 && digits.startsWith('8')) return `7${digits.slice(1)}`;
  return digits;
}
function objectValue(value: unknown): Record<string, any> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, any> : {};
}
function identityRef(identity: Identity) {
  return text(identity?.uei) || canonicalPhone(identity?.phone);
}
function normalizeMessage(row: MessageRow | null) {
  if (!row) return null;
  const deleted = Boolean(row.deletedAt);
  return {
    ...row,
    body: deleted ? '' : row.body,
    attachments: deleted ? [] : (Array.isArray(row.attachments) ? row.attachments : []),
    deleted,
    reactions: Array.isArray(row.reactions) ? row.reactions : [],
    poll: row.poll && typeof row.poll === 'object' ? row.poll : null,
    channel: ['IN_APP','PUSH'].includes(row.channel)?'CHAT':row.channel,
  };
}

@Injectable()
export class MessengerCoreService {
  private readonly logger = new Logger(MessengerCoreService.name);
  constructor(
    private readonly prisma: PrismaService,
    private readonly communications: CommunicationService,
    private readonly notifications: NotificationService,
  ) {}

  private async directConversation(tenantId:string,identity:Identity) {
    const personPhone=canonicalPhone(identity?.phone),uei=text(identity?.uei);
    if(!personPhone&&!uei&&!identity.accountId)throw new BadRequestException('Не указан человек');
    const accountId=identity.accountId||await this.communications.resolveDirectAccount(tenantId,personPhone,uei);
    const find=()=>accountId
      ? this.prisma.$queryRaw<ConversationRow[]>`SELECT c.* FROM "MessengerConversation" c
        WHERE c."tenantId"=${tenantId} AND c."type"='DIRECT' AND ${communicationCanRead('c',accountId)}
        ORDER BY (c."uei"=${uei}) DESC,(c."accountId"=${accountId}) DESC,c."updatedAt" DESC LIMIT 1`
      : this.prisma.$queryRaw<ConversationRow[]>`SELECT c.* FROM "MessengerConversation" c
        WHERE c."tenantId"=${tenantId} AND c."type"='DIRECT' AND c."accountId" IS NULL
          AND ((${uei}<>'' AND c."uei"=${uei}) OR (${uei}='' AND c."uei"='' AND ${personPhone}<>'' AND c."personPhone"=${personPhone}))
        ORDER BY c."updatedAt" DESC LIMIT 1`;
    const before=(await find())[0];
    if(before){
      if(accountId&&!before.accountId) {
        const claimed=await this.prisma.$queryRaw<ConversationRow[]>`UPDATE "MessengerConversation" c
          SET "accountId"=${communicationOwner('c')},"recipientResolved"=TRUE
          WHERE c.id=${before.id} AND c."accountId" IS NULL AND ${communicationCanRead('c',accountId)}
          RETURNING c.*`;
        if(claimed[0])return claimed[0];
        const reread=(await find())[0];
        if(reread)return reread;
      } else return before;
    }
    const id=randomUUID();
    await this.prisma.$executeRaw`INSERT INTO "MessengerConversation"
      ("id","tenantId","type","personPhone","uei","accountId","recipientResolved","createdAt","updatedAt")
      VALUES (${id},${tenantId},'DIRECT',${personPhone},${uei},${accountId||null},TRUE,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)
      ON CONFLICT DO NOTHING`;
    const conversation=(await find())[0];
    if(!conversation)throw new BadRequestException('Не удалось создать диалог');
    await this.ensureDirectParticipants(conversation);
    return conversation;
  }

  private async ensureDirectParticipants(conversation: ConversationRow) {
    const personRef = conversation.uei || conversation.personPhone || conversation.accountId;
    await this.prisma.$executeRaw`
      INSERT INTO "MessengerParticipant" ("id", "conversationId", "kind", "refId", "display", "role", "joinedAt")
      VALUES (${randomUUID()}, ${conversation.id}, 'PROFESSIONAL', ${conversation.tenantId}, '', 'OWNER', CURRENT_TIMESTAMP)
      ON CONFLICT ("conversationId", "kind", "refId") DO NOTHING
    `;
    if (personRef) {
      await this.prisma.$executeRaw`
        INSERT INTO "MessengerParticipant" ("id", "conversationId", "kind", "refId", "display", "role", "joinedAt")
        VALUES (${randomUUID()}, ${conversation.id}, 'PERSON', ${personRef}, '', 'MEMBER', CURRENT_TIMESTAMP)
        ON CONFLICT ("conversationId", "kind", "refId") DO NOTHING
      `;
    }
  }

  private async participant(conversationId: string, actor: MessengerActor, identity: Identity = {}) {
    const refId=actor==='professional'?'':identityRef(identity);
    const rows=actor==='professional'
      ? await this.prisma.$queryRaw<ParticipantRow[]>`SELECT * FROM "MessengerParticipant" WHERE "conversationId"=${conversationId}
        AND "kind"='PROFESSIONAL' AND "leftAt" IS NULL LIMIT 1`
      : identity.accountId
        ? await this.prisma.$queryRaw<ParticipantRow[]>`SELECT p.* FROM "MessengerParticipant" p
          JOIN "MessengerConversation" c ON c.id=p."conversationId"
          WHERE c.id=${conversationId} AND p."kind"='PERSON' AND p."leftAt" IS NULL AND (
            (c."type"='DIRECT' AND ${communicationCanRead('c',identity.accountId)})
            OR (c."type"<>'DIRECT' AND p."refId"=${refId}))
          LIMIT 1`
        : await this.prisma.$queryRaw<ParticipantRow[]>`SELECT p.* FROM "MessengerParticipant" p
          JOIN "MessengerConversation" c ON c.id=p."conversationId"
          WHERE c.id=${conversationId} AND p."kind"='PERSON' AND p."refId"=${refId} AND p."leftAt" IS NULL
            AND c."type"<>'DIRECT' LIMIT 1`;
    if (!rows[0]) throw new ForbiddenException('Нет доступа к диалогу');
    return rows[0];
  }

  async ensureDirect(tenantId: string, identity: Identity) {
    const conversation = await this.directConversation(tenantId, identity);
    await this.ensureDirectParticipants(conversation);
    return conversation;
  }

  async recordDirectMessage(
    tenantId: string,
    actor: MessengerActor,
    identity: Identity,
    input: { body?: unknown; attachments?: unknown; replyToId?: unknown } = {},
  ) {
    const accountId=identity.accountId||await this.communications.resolveDirectAccount(tenantId,identity.phone,identity.uei);
    if(!accountId)throw new BadRequestException('У контакта нет подтверждённого аккаунта для чата');
    const conversation = await this.ensureDirect(tenantId, {...identity,accountId});
    return this.recordInDirectConversation(tenantId,conversation,actor,{...identity,accountId},input);
  }

  private async recordInDirectConversation(
    tenantId:string,conversation:ConversationRow,actor:MessengerActor,identity:Identity,
    input:{body?:unknown;attachments?:unknown;replyToId?:unknown;kind?:unknown;poll?:unknown;forwardedFromId?:unknown},
  ) {
    // The target identity describes the dialog, not the authenticated caller.
    const author=await this.participant(conversation.id,actor,identity);
    const provenOwner=conversation.accountId||((await this.prisma.$queryRaw<Array<{owner:string|null}>>`
      SELECT ${communicationOwner('c')} AS owner FROM "MessengerConversation" c WHERE c.id=${conversation.id} AND c."tenantId"=${tenantId}`)[0]?.owner);
    if(!provenOwner)throw new BadRequestException('У контакта нет подтверждённого аккаунта для чата');
    const replyToId=text(input.replyToId);
    if(replyToId) {
      await this.assertMessageInConversation(conversation.id,replyToId);
      if(actor==='person'){const reply=await this.messageById(tenantId,replyToId);if(reply)await this.assertMessageAccess(reply,actor,identity);}
    }
    const kind=text(input.kind).toLowerCase()||(Array.isArray(input.attachments)&&input.attachments.length?'media':'message');
    const created=await this.communications.recordMessage(tenantId,{
      phone:conversation.personPhone,uei:conversation.uei,
      direction:actor==='professional'?'outbound':'inbound',
      kind,purpose:'DIRECT',channel:'IN_APP',body:input.body,attachments:input.attachments,status:'sent',
    },{
      conversationId:conversation.id,authorParticipantId:author.id,replyToId,accountId:provenOwner||undefined,
      forwardedFromId:text(input.forwardedFromId),poll:input.poll,
    });
    if(actor==='professional'){
      // Persist the actual message once. Queue only a push delivery; never
      // manufacture a second in-app chat message or turn a push failure into a resend.
      try { await this.notifications.queueDirectChatPush(tenantId,provenOwner,created.id); }
      catch(error){ this.logger.warn('Direct chat push queue failed: '+String(error)); }
    }
    return this.messageById(tenantId,created.id);
  }

  private async touchConversation(conversationId: string) {
    await this.prisma.$executeRaw`UPDATE "MessengerConversation" SET "updatedAt" = CURRENT_TIMESTAMP WHERE "id" = ${conversationId}`;
  }

  private async assertConversation(tenantId: string, conversationId: string) {
    const rows = await this.prisma.$queryRaw<ConversationRow[]>`
      SELECT * FROM "MessengerConversation" WHERE "id" = ${conversationId} AND "tenantId" = ${tenantId} LIMIT 1
    `;
    if (!rows[0]) throw new NotFoundException('Диалог не найден');
    return rows[0];
  }

  private async assertMessageInConversation(conversationId: string, messageId: string) {
    const rows = await this.prisma.$queryRaw<Array<{ id: string }>>`
      SELECT "id" FROM "CommunicationMessage" WHERE "id" = ${messageId} AND "conversationId" = ${conversationId} LIMIT 1
    `;
    if (!rows[0]) throw new NotFoundException('Сообщение не найдено');
  }

  private async messageById(tenantId: string, messageId: string) {
    const rows = await this.prisma.$queryRaw<MessageRow[]>`
      SELECT "id", "tenantId", "personPhone", "uei", "direction", "kind", "purpose", "channel", "body", "attachments",
        "externalMessageId", "externalThreadId", "status", "createdAt", "sentAt", "deliveredAt", "readAt", "failedAt", "error",
        "conversationId", "authorParticipantId", "replyToId", "forwardedFromId", "editedAt", "deletedAt", "pinnedAt", "reactions", "poll"
      FROM "CommunicationMessage" WHERE "id" = ${messageId} AND "tenantId" = ${tenantId} LIMIT 1
    `;
    return normalizeMessage(rows[0] || null);
  }

  async directMessages(tenantId: string, identity: Identity, actor: MessengerActor) {
    const conversation = await this.ensureDirect(tenantId, identity);
    await this.participant(conversation.id, actor, identity);
    return this.messages(tenantId, conversation.id, actor, identity);
  }

  private async historyRows(tenantId:string,conversation:ConversationRow,actor:MessengerActor,
    identity:Identity,limit:number,query=''){
    const owner=actor==='professional'?(conversation.accountId||''):(identity.accountId||'');
    const pattern='%'+query.replace(/%/g,'\\%').replace(/_/g,'\\_')+'%';
    return this.prisma.$queryRaw<MessageRow[]>`
      WITH history AS (
        SELECT m."id",m."tenantId",m."personPhone",m."uei",m."direction",m."kind",m."purpose",m."channel",m."body",m."attachments",
          m."externalMessageId",m."externalThreadId",m."status",m."createdAt",m."sentAt",m."deliveredAt",m."readAt",m."failedAt",m."error",
          m."conversationId",m."authorParticipantId",m."replyToId",m."forwardedFromId",m."editedAt",m."deletedAt",m."pinnedAt",m."reactions",m."poll"
        FROM "CommunicationMessage" m
        WHERE m."tenantId"=${tenantId} AND (
          (m."conversationId"=${conversation.id} AND m."purpose"='DIRECT' AND m."channel" IN ('IN_APP','PUSH')
            AND (${actor==='professional'||conversation.type!=='DIRECT'} OR ${communicationCanRead('m',identity.accountId||'')}))
          OR (${conversation.type==='DIRECT'} AND ${owner}<>'' AND ${communicationEmailCanRead(owner)})
        )
        UNION ALL
        -- System/service events are their original Notification facts, not
        -- duplicate human messages. No raw phone joins or push-only copies.
        SELECT 'notification:'||n.id,n."tenantId",n."personPhone",n."uei",'system','notification',n."purpose",'IN_APP',
          CASE WHEN n."body"='' THEN n."title" ELSE n."title"||E'\\n'||n."body" END,
          '[]'::jsonb,'','',d."status",n."createdAt",d."sentAt",d."deliveredAt",d."readAt",d."failedAt",d."error",
          ${conversation.id},NULL::text,NULL::text,NULL::text,NULL::timestamp,NULL::timestamp,NULL::timestamp,'[]'::jsonb,NULL::jsonb
        FROM "Notification" n
        JOIN LATERAL (SELECT d.* FROM "NotificationDelivery" d WHERE d."tenantId"=n."tenantId" AND d."notificationId"=n.id
          AND d."channel"='IN_APP' AND d."failedAt" IS NULL AND d."status"<>'failed'
          ORDER BY d."createdAt" DESC,d.id DESC LIMIT 1) d ON TRUE
        WHERE ${conversation.type==='DIRECT'} AND ${owner}<>'' AND n."tenantId"=${tenantId}
          AND ${notificationAccountOwner('n')}=${owner} AND n."purpose" IN ('SERVICE','SYSTEM')
      )
      SELECT * FROM history WHERE (${!query} OR ("deletedAt" IS NULL AND "body" ILIKE ${pattern}))
      ORDER BY "createdAt" DESC,id DESC LIMIT ${limit}
    `;
  }

  async messages(tenantId: string, conversationId: string, actor: MessengerActor, identity: Identity = {}, limit = 500) {
    const conversation=await this.assertConversation(tenantId, conversationId);
    await this.participant(conversationId, actor, identity);
    const safeLimit = Math.max(1, Math.min(1000, Math.floor(Number(limit) || 500)));
    const rows=await this.historyRows(tenantId,conversation,actor,identity,safeLimit);
    return rows.reverse().map(normalizeMessage);
  }

  async readMessages(tenantId:string,conversationId:string,actor:MessengerActor,identity:Identity={},limit=500){
    const rows=await this.messages(tenantId,conversationId,actor,identity,limit);
    const ack=await markMessengerConversationRead(this.prisma,tenantId,conversationId,actor==='professional'?'inbound':'outbound',identity.accountId);
    return ack.readCount?this.messages(tenantId,conversationId,actor,identity,limit):rows;
  }

  async conversations(tenantId: string, actor: MessengerActor, identity: Identity = {}) {
    const personRef = identityRef(identity);
    const unreadDirection = actor === 'professional' ? 'inbound' : 'outbound';
    const rows = actor === 'professional'
      ? await this.prisma.$queryRaw<any[]>`
          SELECT c.*,
            COALESCE((SELECT CASE WHEN m."deletedAt" IS NOT NULL THEN 'Сообщение удалено' ELSE m."body" END FROM "CommunicationMessage" m WHERE m."tenantId"=c."tenantId" AND ((m."conversationId" = c."id" AND m."purpose" = 'DIRECT' AND m."channel" IN ('IN_APP','PUSH')) OR (c."type"='DIRECT' AND ${communicationEmailCanRead(Prisma.sql`c."accountId"`)})) ORDER BY m."createdAt" DESC, m."id" DESC LIMIT 1), '') AS "body",
            (SELECT m."createdAt" FROM "CommunicationMessage" m WHERE m."tenantId"=c."tenantId" AND ((m."conversationId" = c."id" AND m."purpose" = 'DIRECT' AND m."channel" IN ('IN_APP','PUSH')) OR (c."type"='DIRECT' AND ${communicationEmailCanRead(Prisma.sql`c."accountId"`)})) ORDER BY m."createdAt" DESC, m."id" DESC LIMIT 1) AS "lastMessageAt",
            (SELECT COUNT(*)::int FROM "CommunicationMessage" m WHERE m."conversationId" = c."id" AND m."purpose" = 'DIRECT' AND m."channel" IN ('IN_APP','PUSH') AND m."direction" = ${unreadDirection} AND m."readAt" IS NULL AND m."failedAt" IS NULL AND m."deletedAt" IS NULL AND m."status"<>'failed') AS "unreadCount"
          FROM "MessengerConversation" c
          WHERE c."tenantId" = ${tenantId}
          ORDER BY COALESCE((SELECT MAX(m."createdAt") FROM "CommunicationMessage" m WHERE m."tenantId"=c."tenantId" AND ((m."conversationId" = c."id" AND m."purpose" = 'DIRECT' AND m."channel" IN ('IN_APP','PUSH')) OR (c."type"='DIRECT' AND ${communicationEmailCanRead(Prisma.sql`c."accountId"`)}))), c."updatedAt") DESC
        `
      : await this.prisma.$queryRaw<any[]>`
          SELECT c.*,
            COALESCE((SELECT CASE WHEN m."deletedAt" IS NOT NULL THEN 'Сообщение удалено' ELSE m."body" END FROM "CommunicationMessage" m WHERE m."tenantId"=c."tenantId" AND ((m."conversationId" = c."id" AND m."purpose" = 'DIRECT' AND m."channel" IN ('IN_APP','PUSH') AND (c."type"<>'DIRECT' OR ${communicationCanRead('m',identity.accountId||'')})) OR (c."type"='DIRECT' AND ${communicationEmailCanRead(identity.accountId||'')})) ORDER BY m."createdAt" DESC, m."id" DESC LIMIT 1), '') AS "body",
            (SELECT m."createdAt" FROM "CommunicationMessage" m WHERE m."tenantId"=c."tenantId" AND ((m."conversationId" = c."id" AND m."purpose" = 'DIRECT' AND m."channel" IN ('IN_APP','PUSH') AND (c."type"<>'DIRECT' OR ${communicationCanRead('m',identity.accountId||'')})) OR (c."type"='DIRECT' AND ${communicationEmailCanRead(identity.accountId||'')})) ORDER BY m."createdAt" DESC, m."id" DESC LIMIT 1) AS "lastMessageAt",
            (SELECT COUNT(*)::int FROM "CommunicationMessage" m WHERE m."conversationId" = c."id" AND m."purpose" = 'DIRECT' AND m."channel" IN ('IN_APP','PUSH') AND (c."type"<>'DIRECT' OR ${communicationCanRead('m',identity.accountId||'')}) AND m."direction" = ${unreadDirection} AND m."readAt" IS NULL AND m."failedAt" IS NULL AND m."deletedAt" IS NULL AND m."status"<>'failed') AS "unreadCount"
          FROM "MessengerConversation" c
          WHERE c."tenantId"=${tenantId} AND (
            (c."type"='DIRECT' AND ${communicationCanRead('c',identity.accountId||'')})
            OR (c."type"<>'DIRECT' AND EXISTS(SELECT 1 FROM "MessengerParticipant" p WHERE p."conversationId"=c.id
              AND p."kind"='PERSON' AND p."refId"=${personRef} AND p."leftAt" IS NULL)))
          ORDER BY COALESCE((SELECT MAX(m."createdAt") FROM "CommunicationMessage" m WHERE m."tenantId"=c."tenantId" AND ((m."conversationId" = c."id" AND m."purpose" = 'DIRECT' AND m."channel" IN ('IN_APP','PUSH') AND (c."type"<>'DIRECT' OR ${communicationCanRead('m',identity.accountId||'')})) OR (c."type"='DIRECT' AND ${communicationEmailCanRead(identity.accountId||'')}))), c."updatedAt") DESC
        `;
    return rows.map(({accountId,recipientResolved,...row})=>row);
  }

  async createGroup(tenantId: string, titleValue: unknown, participantsValue: unknown) {
    const title = text(titleValue).slice(0, 120);
    if (!title) throw new BadRequestException('Укажите название группы');
    const participants = (Array.isArray(participantsValue) ? participantsValue : [])
      .map((value) => objectValue(value))
      .map((value) => ({ phone: canonicalPhone(value.phone), uei: text(value.uei), display: text(value.display).slice(0, 120) }))
      .filter((value) => value.phone || value.uei);
    if (!participants.length) throw new BadRequestException('Добавьте участника');
    const conversationId = randomUUID();
    await this.prisma.$executeRaw`
      INSERT INTO "MessengerConversation" ("id", "tenantId", "type", "title", "createdAt", "updatedAt")
      VALUES (${conversationId}, ${tenantId}, 'GROUP', ${title}, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
    `;
    await this.prisma.$executeRaw`
      INSERT INTO "MessengerParticipant" ("id", "conversationId", "kind", "refId", "display", "role", "joinedAt")
      VALUES (${randomUUID()}, ${conversationId}, 'PROFESSIONAL', ${tenantId}, '', 'OWNER', CURRENT_TIMESTAMP)
    `;
    for (const person of participants) {
      const refId = person.uei || person.phone;
      await this.prisma.$executeRaw`
        INSERT INTO "MessengerParticipant" ("id", "conversationId", "kind", "refId", "display", "role", "joinedAt")
        VALUES (${randomUUID()}, ${conversationId}, 'PERSON', ${refId}, ${person.display}, 'MEMBER', CURRENT_TIMESTAMP)
        ON CONFLICT ("conversationId", "kind", "refId") DO NOTHING
      `;
    }
    return this.assertConversation(tenantId, conversationId);
  }

  async sendToConversation(
    tenantId: string,
    conversationId: string,
    actor: MessengerActor,
    identity: Identity,
    input: { body?: unknown; attachments?: unknown; replyToId?: unknown; kind?: unknown; poll?: unknown; forwardedFromId?: unknown } = {},
  ) {
    const conversation = await this.assertConversation(tenantId, conversationId);
    if (conversation.type === 'DIRECT') {
      return this.recordInDirectConversation(tenantId,conversation,actor,identity,input);
    }
    const author = await this.participant(conversationId, actor, identity);
    const body = text(input.body);
    const attachments = normalizeCommunicationAttachments(input.attachments);
    const kind = text(input.kind).toLowerCase() || (attachments.length ? 'media' : 'message');
    const poll = input.poll && typeof input.poll === 'object' ? input.poll : null;
    if (!body && !attachments.length && !poll) throw new BadRequestException('Пустое сообщение');
    const replyToId = text(input.replyToId);
    if (replyToId) await this.assertMessageInConversation(conversationId, replyToId);
    const forwardedFromId = text(input.forwardedFromId);
    const id = randomUUID();
    const attachmentsJson = JSON.stringify(attachments);
    const pollJson = poll ? JSON.stringify(poll) : null;
    const direction = actor === 'professional' ? 'outbound' : 'inbound';
    await this.prisma.$executeRaw`
      INSERT INTO "CommunicationMessage" (
        "id", "tenantId", "personPhone", "uei", "direction", "kind", "purpose", "channel", "body", "attachments",
        "status", "createdAt", "sentAt", "conversationId", "authorParticipantId", "replyToId", "forwardedFromId", "poll"
      ) VALUES (
        ${id}, ${tenantId}, '', '', ${direction}, ${kind}, 'DIRECT', 'IN_APP', ${body}, ${attachmentsJson}::jsonb,
        'sent', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP, ${conversationId}, ${author.id}, ${replyToId || null}, ${forwardedFromId || null}, ${pollJson}::jsonb
      )
    `;
    await this.touchConversation(conversationId);
    return this.messageById(tenantId, id);
  }

  private async assertMessageAccess(message:NonNullable<ReturnType<typeof normalizeMessage>>,actor:MessengerActor,identity:Identity) {
    if(actor==='professional')return;
    if(!identity.accountId)throw new ForbiddenException('Нет доступа к сообщению');
    const rows=await this.prisma.$queryRaw<Array<{ok:boolean}>>`SELECT
      (c."type"<>'DIRECT' OR ${communicationCanRead('m',identity.accountId)}) AS ok
      FROM "CommunicationMessage" m JOIN "MessengerConversation" c ON c.id=m."conversationId"
      WHERE m.id=${message.id} AND m."tenantId"=${message.tenantId}`;
    if(!rows[0]?.ok)throw new ForbiddenException('Нет доступа к сообщению');
  }

  private async assertOwnMessage(tenantId: string, messageId: string, actor: MessengerActor, identity: Identity = {}) {
    const message = await this.messageById(tenantId, messageId);
    if (!message || !message.conversationId) throw new NotFoundException('Сообщение не найдено');
    const participant = await this.participant(message.conversationId, actor, identity);
    await this.assertMessageAccess(message,actor,identity);
    if (message.authorParticipantId !== participant.id) throw new ForbiddenException('Можно изменить только своё сообщение');
    return { message, participant };
  }

  async editMessage(tenantId: string, messageId: string, actor: MessengerActor, identity: Identity, bodyValue: unknown) {
    const { message } = await this.assertOwnMessage(tenantId, messageId, actor, identity);
    if (message.deletedAt) throw new BadRequestException('Сообщение удалено');
    if (message.poll) throw new BadRequestException('Опрос редактируется отдельно');
    const body = text(bodyValue);
    if (!body && !(Array.isArray(message.attachments) && message.attachments.length)) throw new BadRequestException('Пустое сообщение');
    await this.prisma.$executeRaw`
      UPDATE "CommunicationMessage" SET "body" = ${body}, "editedAt" = CURRENT_TIMESTAMP WHERE "id" = ${messageId} AND "tenantId" = ${tenantId}
    `;
    return this.messageById(tenantId, messageId);
  }

  async deleteMessage(tenantId: string, messageId: string, actor: MessengerActor, identity: Identity) {
    const { message } = await this.assertOwnMessage(tenantId, messageId, actor, identity);
    await this.prisma.$executeRaw`
      UPDATE "CommunicationMessage" SET "deletedAt" = COALESCE("deletedAt", CURRENT_TIMESTAMP) WHERE "id" = ${messageId} AND "tenantId" = ${tenantId}
    `;
    return this.messageById(tenantId, messageId);
  }

  async toggleReaction(tenantId: string, messageId: string, actor: MessengerActor, identity: Identity, emojiValue: unknown) {
    const emoji = text(emojiValue).slice(0, 16);
    if (!emoji) throw new BadRequestException('Не выбрана реакция');
    const message = await this.messageById(tenantId, messageId);
    if (!message || !message.conversationId) throw new NotFoundException('Сообщение не найдено');
    const participant = await this.participant(message.conversationId, actor, identity);
    await this.assertMessageAccess(message,actor,identity);
    const reactions = Array.isArray(message.reactions) ? [...message.reactions] as any[] : [];
    const index = reactions.findIndex((value) => value?.participantId === participant.id && value?.emoji === emoji);
    if (index >= 0) reactions.splice(index, 1);
    else reactions.push({ participantId: participant.id, emoji });
    const json = JSON.stringify(reactions);
    await this.prisma.$executeRaw`UPDATE "CommunicationMessage" SET "reactions" = ${json}::jsonb WHERE "id" = ${messageId} AND "tenantId" = ${tenantId}`;
    return this.messageById(tenantId, messageId);
  }

  async togglePin(tenantId: string, messageId: string, actor: MessengerActor, identity: Identity) {
    const message = await this.messageById(tenantId, messageId);
    if (!message || !message.conversationId) throw new NotFoundException('Сообщение не найдено');
    await this.participant(message.conversationId, actor, identity);
    await this.assertMessageAccess(message,actor,identity);
    await this.prisma.$executeRaw`
      UPDATE "CommunicationMessage" SET "pinnedAt" = CASE WHEN "pinnedAt" IS NULL THEN CURRENT_TIMESTAMP ELSE NULL END
      WHERE "id" = ${messageId} AND "tenantId" = ${tenantId}
    `;
    return this.messageById(tenantId, messageId);
  }

  async forwardMessage(
    tenantId: string,
    messageId: string,
    actor: MessengerActor,
    actorIdentity: Identity,
    targetConversationId: string,
  ) {
    const original = await this.messageById(tenantId, messageId);
    if (!original || !original.conversationId || original.deletedAt) throw new NotFoundException('Сообщение не найдено');
    await this.participant(original.conversationId, actor, actorIdentity);
    await this.assertMessageAccess(original,actor,actorIdentity);
    return this.sendToConversation(tenantId, targetConversationId, actor, actorIdentity, {
      body: original.body,
      attachments: original.attachments,
      forwardedFromId: original.id,
    });
  }

  async createPoll(
    tenantId: string,
    conversationId: string,
    actor: MessengerActor,
    identity: Identity,
    input: { question?: unknown; options?: unknown },
  ) {
    const question = text(input?.question).slice(0, 300);
    const options = (Array.isArray(input?.options) ? input.options : [])
      .map((value) => text(value).slice(0, 120)).filter(Boolean).slice(0, 10)
      .map((label) => ({ id: randomUUID(), label, votes: [] as string[] }));
    if (!question || options.length < 2) throw new BadRequestException('Для опроса нужен вопрос и минимум два варианта');
    return this.sendToConversation(tenantId, conversationId, actor, identity, {
      kind: 'poll', body: question, poll: { question, options, closed: false },
    });
  }

  async votePoll(tenantId: string, messageId: string, actor: MessengerActor, identity: Identity, optionIdValue: unknown) {
    const optionId = text(optionIdValue);
    const message = await this.messageById(tenantId, messageId);
    if (!message || !message.conversationId || !message.poll) throw new NotFoundException('Опрос не найден');
    const participant = await this.participant(message.conversationId, actor, identity);
    await this.assertMessageAccess(message,actor,identity);
    const poll = objectValue(message.poll);
    if (poll.closed === true) throw new BadRequestException('Опрос закрыт');
    const options: Array<Record<string, any> & { votes: string[] }> = (Array.isArray(poll.options) ? poll.options : []).map((raw) => {
      const option = objectValue(raw);
      const votes = Array.isArray(option.votes) ? option.votes.map(text).filter(Boolean) : [];
      return { ...option, votes: votes.filter((id) => id !== participant.id) };
    });
    const selected = options.find((option) => text(option.id) === optionId);
    if (!selected) throw new BadRequestException('Вариант не найден');
    selected.votes.push(participant.id);
    const json = JSON.stringify({ ...poll, options });
    await this.prisma.$executeRaw`UPDATE "CommunicationMessage" SET "poll" = ${json}::jsonb WHERE "id" = ${messageId} AND "tenantId" = ${tenantId}`;
    return this.messageById(tenantId, messageId);
  }

  async search(tenantId: string, actor: MessengerActor, identity: Identity, queryValue: unknown, conversationId = '') {
    const query = text(queryValue).slice(0, 120);
    if (!query) return [];
    const pattern = `%${query.replace(/%/g, '\\%').replace(/_/g, '\\_')}%`;
    if (conversationId) {
      const conversation=await this.assertConversation(tenantId, conversationId);
      await this.participant(conversationId, actor, identity);
      const rows=await this.historyRows(tenantId,conversation,actor,identity,100,query);
      return rows.map(normalizeMessage);
    }
    if (actor !== 'professional') throw new BadRequestException('Выберите диалог');
    const rows = await this.prisma.$queryRaw<MessageRow[]>`
      SELECT "id", "tenantId", "personPhone", "uei", "direction", "kind", "purpose", "channel", "body", "attachments",
        "externalMessageId", "externalThreadId", "status", "createdAt", "sentAt", "deliveredAt", "readAt", "failedAt", "error",
        "conversationId", "authorParticipantId", "replyToId", "forwardedFromId", "editedAt", "deletedAt", "pinnedAt", "reactions", "poll"
      FROM "CommunicationMessage"
      WHERE "tenantId" = ${tenantId} AND "purpose" = 'DIRECT' AND "channel" IN ('IN_APP','PUSH') AND "deletedAt" IS NULL AND "body" ILIKE ${pattern}
      ORDER BY "createdAt" DESC LIMIT 100
    `;
    return rows.map(normalizeMessage);
  }

  async setConversationState(tenantId: string, conversationId: string, actor: MessengerActor, identity: Identity, input: { archived?: unknown; muted?: unknown }) {
    await this.assertConversation(tenantId, conversationId);
    await this.participant(conversationId, actor, identity);
    const archived = input?.archived === true;
    const muted = input?.muted === true;
    await this.prisma.$executeRaw`
      UPDATE "MessengerConversation"
      SET "archivedAt" = ${archived ? new Date() : null}, "mutedUntil" = ${muted ? new Date('2999-12-31T00:00:00.000Z') : null}, "updatedAt" = CURRENT_TIMESTAMP
      WHERE "id" = ${conversationId} AND "tenantId" = ${tenantId}
    `;
    const {accountId,...result}=await this.assertConversation(tenantId,conversationId);
    delete (result as any).recipientResolved;
    return result;
  }
}
