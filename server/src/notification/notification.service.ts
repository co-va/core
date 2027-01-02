import { notificationAccountOwner, notificationSourceGone } from './notification-account-owner';
import { claimExternalDelivery, expireExternalDeliveryClaims, markExternalDeliveryUnknown, settleExternalDelivery, skipExternalDelivery, releaseUnsentExternalClaim } from './notification-delivery-claim';
import { BadRequestException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { createHash, randomUUID } from 'node:crypto';
import { AccountContactType } from '@prisma/client';
import { ConsentPolicyService } from '../tenant-document-archive/consent-policy.service';
import { PrismaService } from '../prisma.service';
import { NotificationDeliveryLogService } from './notification-delivery-log.service';
import { WebPushService } from './web-push.service';
import { NOTIFICATION_EVENT_TYPES, notificationEventDefinition } from './notification-events';
import { transactionalDelayMinutes } from './transactional-notification-delay';
import { bookingReminderMinutes } from './booking-reminder-schedule';
import { normalizeMessagePurpose, type MessagePurpose } from '../communication/message-purpose';

type JsonObject = Record<string, any>;

type NotificationInput = {
  purpose: MessagePurpose;
  type?: string;
  title?: string;
  body?: string;
  entityType?: string;
  entityId?: string;
  uei?: string;
  reminderKey?: string;
  delayedNotificationId?: string;
  factNotificationId?: string;
};

type NotificationRow = {
  id: string;
  tenantId: string;
  personPhone: string;
  uei: string;
  type: string;
  purpose: MessagePurpose | null;
  title: string;
  body: string;
  entityType: string;
  entityId: string;
  createdAt: Date;
  deliveryStatus: string;
  deliveryCreatedAt: Date;
  sentAt: Date | null;
  deliveredAt: Date | null;
  readAt: Date | null;
  failedAt: Date | null;
  error: string;
};

type ExternalDeliveryRow = {
  deliveryId: string;
  notificationId: string;
  tenantId: string;
  recipientKey: string;
  status: string;
  title: string;
  body: string;
  type: string;
  purpose: MessagePurpose | null;
  entityType: string;
  entityId: string;
  personPhone: string;
  uei: string;
  createdAt: Date;
  sentAt: Date | null;
  deliveredAt: Date | null;
  failedAt: Date | null;
  error: string;
};

type RoutingPolicyRow = {
  id: string;
  tenantId: string;
  eventType: string;
  mode: string;
  channels: unknown;
  titleTemplate: string;
  bodyTemplate: string;
  reminderMinutes?: unknown;
  delayMinutes: number;
  enabled: boolean;
  createdAt: Date;
  updatedAt: Date;
};

type AccountIdentity = Awaited<ReturnType<NotificationService['accountIdentity']>>;
type RoutedDelivery = { channel: string; recipient: string };

const ROUTING_MODES = new Set(['always', 'fallback']);
const ROUTING_CHANNELS = new Set(['PUSH', 'TELEGRAM', 'EMAIL']);
const ACTIVE_EXTERNAL_CHANNELS = new Set(['TELEGRAM', 'EMAIL']);
const DELIVERY_POLICY_TYPE = '__delivery__';

function objectValue(value: unknown): JsonObject {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as JsonObject : {};
}

function arrayValue(value: unknown): any[] {
  return Array.isArray(value) ? value : [];
}

function text(value: unknown) {
  return String(value ?? '').trim();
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

function normalizeMode(value: unknown) {
  const mode = text(value).toLowerCase();
  return ROUTING_MODES.has(mode) ? mode : 'always';
}

function normalizeChannels(value: unknown) {
  const source = Array.isArray(value) ? value : [];
  return [...new Set(source.map((item) => text(item).toUpperCase()).filter((item) => ROUTING_CHANNELS.has(item)))];
}

function policyChannels(value: unknown, { defaultPush = false } = {}) {
  const channels = normalizeChannels(value);
  return channels.length || !defaultPush ? channels : ['PUSH'];
}

function accountIdsFromPerson(person: JsonObject) {
  const values = [person.accountId, ...arrayValue(person.accounts)];
  return [...new Set(values.map((value) => text(value)).filter(Boolean))];
}

function phonesMatch(left: unknown, right: unknown) {
  const a = canonicalPhone(left);
  const b = canonicalPhone(right);
  return Boolean(a && b && a === b);
}

function defaultTemplate(eventType: string) {
  const definition = notificationEventDefinition(eventType);
  return definition
    ? { title: definition.defaultTitle, body: definition.defaultBody }
    : { title: 'Уведомление', body: '' };
}

function renderTemplate(template: unknown, context: JsonObject) {
  return text(template).replace(/\{\{\s*([\w.]+)\s*\}\}/g, (_match, path) => {
    const value = String(path || '').split('.').reduce<any>((current, key) => objectValue(current)[key], context);
    return text(value);
  });
}

@Injectable()
export class NotificationService {
  private readonly deliveryAuditLogger = new Logger(NotificationService.name);
  constructor(
    private readonly prisma: PrismaService,
    private readonly documents: ConsentPolicyService,
    private readonly webPush: WebPushService,
    private readonly deliveryLog: NotificationDeliveryLogService,
  ) {}

  private async accountIdentity(tenantId: string, accountId: string) {
    const [accounts, personRows, identityRow] = await Promise.all([
      this.prisma.$queryRaw<Array<{phone:string;email:string;emailVerifiedAt:Date|null}>>`
        SELECT "phone","email","emailVerifiedAt" FROM "Account" WHERE id=${accountId} LIMIT 1
      `,
      this.prisma.person.findMany({where:{tenantId},orderBy:[{position:'asc'},{createdAt:'asc'}]}),
      this.prisma.ueiState.findUnique({where:{tenantId}}),
    ]);
    const account=accounts[0];
    if(!account)throw new NotFoundException('Аккаунт не найден');
    const personPhone=canonicalPhone(account.phone);
    if(!personPhone)throw new NotFoundException('У человека не определён номер телефона');
    const people=personRows.map(row=>({key:text(row.key),person:objectValue(row.data)}));
    const identity=objectValue(identityRow?.data),relations=objectValue(identity.relations),entities=objectValue(identity.entities);
    const byKey=new Map(people.map(row=>[row.key,row]));
    const group=(key:string)=>{
      const uei=text(relations['person:'+key]);
      if(!uei||uei==='0000')return null;
      const entity=objectValue(entities[uei]),owner=objectValue(entity.owner);
      const ownerKey=text(owner.id),members=new Set(arrayValue(entity.members).map(text));
      if(owner.type!=='person'||!byKey.has(ownerKey)||text(relations['person:'+ownerKey])!==uei||
        !members.has('person:'+key)||!members.has('person:'+ownerKey))return null;
      const personKeys=people.filter(row=>members.has('person:'+row.key)&&text(relations['person:'+row.key])===uei).map(row=>row.key);
      return {personKey:ownerKey,uei,personKeys};
    };
    const explicit=people.filter(row=>accountIdsFromPerson(row.person).includes(accountId));
    const phoneMatches=people.filter(row=>phonesMatch(row.person.phone,account.phone)||
      arrayValue(row.person.phones).some(phone=>phonesMatch(phone,account.phone)));
    let selected:{personKey:string;uei:string;personKeys:string[]}|null=null;
    if(explicit.length===1)selected=group(explicit[0].key)||{personKey:explicit[0].key,uei:'',personKeys:[explicit[0].key]};
    else if(explicit.length>1){
      const groups=explicit.map(row=>group(row.key));
      if(groups[0]&&groups.every(item=>item?.uei===groups[0]!.uei&&item?.personKey===groups[0]!.personKey))
        selected=groups[0];
    }else if(phoneMatches.length===1&&!accountIdsFromPerson(phoneMatches[0].person).length){
      selected=group(phoneMatches[0].key)||{personKey:phoneMatches[0].key,uei:'',personKeys:[phoneMatches[0].key]};
    }
    const personKey=selected?.personKey||'',uei=selected?.uei||'';
    const personKeys=selected?.personKeys||[];
    // A verified, exact UEI binding is stronger than a phone. An ambiguous
    // phone or another UEI must never be allowed to pick a different chat.
    const phoneFallback=phoneMatches.length===1&&personKeys.includes(phoneMatches[0].key);
    const telegramRows = await this.prisma.$queryRaw<Array<{externalUserId:string}>>`
      SELECT "externalUserId"
      FROM "CommunicationIdentity"
      WHERE "tenantId"=${tenantId} AND "channel"='TELEGRAM' AND "verifiedAt" IS NOT NULL
        AND ((${uei}<>'' AND "uei"=${uei}) OR
          (${phoneFallback} AND "personPhone"=${personPhone} AND COALESCE("uei",'') IN ('',${uei})))
      ORDER BY CASE WHEN ${uei}<>'' AND "uei"=${uei} THEN 0 ELSE 1 END,
        "verifiedAt" DESC, "updatedAt" DESC, "externalUserId"
      LIMIT 1
    `;
    return {accountId,personPhone,personKey,personKeys,uei,email:account.emailVerifiedAt?canonicalEmail(account.email):'',emailUnverified:Boolean(canonicalEmail(account.email)&&!account.emailVerifiedAt),
      telegramId:text(telegramRows[0]?.externalUserId)};
  }


  private project(row: NotificationRow) {
    return {
      id: row.id,
      type: row.type,
      purpose: row.purpose,
      title: row.title,
      body: row.body,
      entityType: row.entityType,
      entityId: row.entityId,
      uei: row.uei,
      createdAt: row.createdAt,
      status: row.deliveryStatus,
      sentAt: row.sentAt,
      deliveredAt: row.deliveredAt,
      readAt: row.readAt,
      failedAt: row.failedAt,
      error: row.error,
      read: Boolean(row.readAt) || row.deliveryStatus === 'read',
    };
  }

  private projectPolicy(row: RoutingPolicyRow | null, eventType: string) {
    const fallback = defaultTemplate(eventType);
    return {
      eventType,
      mode: normalizeMode(row?.mode),
      channels: policyChannels(row?.channels, { defaultPush: !row }),
      titleTemplate: text(row?.titleTemplate) || fallback.title,
      bodyTemplate: text(row?.bodyTemplate) || fallback.body,
      ...(eventType === 'booking.reminder' ? { reminderMinutes: bookingReminderMinutes(row?.reminderMinutes) } : { delayMinutes: row?.delayMinutes ?? 0 }),
    };
  }

  private projectDeliveryPolicy(row: RoutingPolicyRow | null) {
    const configured = policyChannels(row?.channels, { defaultPush: true });
    const external = configured.filter((channel) => ACTIVE_EXTERNAL_CHANNELS.has(channel));
    return {
      eventType: DELIVERY_POLICY_TYPE,
      mode: normalizeMode(row?.mode),
      channels: ['PUSH', ...external],
      titleTemplate: '',
      bodyTemplate: '',
    };
  }

  private requireRoutingType(eventType: unknown) {
    const type = text(eventType);
    if (!type) throw new BadRequestException('Не указан тип уведомления');
    if (type !== DELIVERY_POLICY_TYPE && !notificationEventDefinition(type)) {
      throw new BadRequestException('Неизвестный тип сервисного уведомления');
    }
    return type;
  }

  private async deliveryPolicyRow(tenantId: string) {
    const rows = await this.prisma.$queryRaw<RoutingPolicyRow[]>`
      SELECT "id", "tenantId", "eventType", "mode", "channels", "titleTemplate", "bodyTemplate", "reminderMinutes", "delayMinutes", "enabled", "createdAt", "updatedAt"
      FROM "NotificationRoutingPolicy"
      WHERE "tenantId" = ${tenantId}
        AND "eventType" = ${DELIVERY_POLICY_TYPE}
      LIMIT 1
    `;
    return rows[0] || null;
  }

  private async getDeliveryPolicy(tenantId: string) {
    return this.projectDeliveryPolicy(await this.deliveryPolicyRow(tenantId));
  }

  async listRoutingPolicies(tenantId: string) {
    const rows = await this.prisma.$queryRaw<RoutingPolicyRow[]>`
      SELECT "id", "tenantId", "eventType", "mode", "channels", "titleTemplate", "bodyTemplate", "reminderMinutes", "delayMinutes", "enabled", "createdAt", "updatedAt"
      FROM "NotificationRoutingPolicy"
      WHERE "tenantId" = ${tenantId}
        AND "eventType" <> ${DELIVERY_POLICY_TYPE}
      ORDER BY "eventType" ASC
    `;
    const byType = new Map(rows.map((row) => [row.eventType, row]));
    return NOTIFICATION_EVENT_TYPES.map((type) => this.projectPolicy(byType.get(type) || null, type));
  }

  async getRoutingPolicy(tenantId: string, eventType: string) {
    const type = this.requireRoutingType(eventType);
    if (type === DELIVERY_POLICY_TYPE) return this.getDeliveryPolicy(tenantId);
    const rows = await this.prisma.$queryRaw<RoutingPolicyRow[]>`
      SELECT "id", "tenantId", "eventType", "mode", "channels", "titleTemplate", "bodyTemplate", "reminderMinutes", "delayMinutes", "enabled", "createdAt", "updatedAt"
      FROM "NotificationRoutingPolicy"
      WHERE "tenantId" = ${tenantId}
        AND "eventType" = ${type}
      LIMIT 1
    `;
    return this.projectPolicy(rows[0] || null, type);
  }

  async saveRoutingPolicy(
    tenantId: string,
    eventType: string,
    input: { mode?: unknown; channels?: unknown; titleTemplate?: unknown; bodyTemplate?: unknown; reminderMinutes?: unknown; delayMinutes?: unknown },
  ) {
    const type = this.requireRoutingType(eventType);
    if (input.reminderMinutes !== undefined && type !== 'booking.reminder') {
      throw new BadRequestException('Расписание применяется только к напоминаниям о записи.');
    }
    if (input.delayMinutes !== undefined && (type === 'booking.reminder' || type === DELIVERY_POLICY_TYPE)) {
      throw new BadRequestException('Задержка доступна только для уведомлений о произошедших событиях.');
    }
    const delayMinutes = input.delayMinutes === undefined ? null : transactionalDelayMinutes(input.delayMinutes);
    if (input.reminderMinutes === null) throw new BadRequestException('Нужно хотя бы одно напоминание.');
    const reminderMinutesJson = input.reminderMinutes === undefined
      ? null
      : JSON.stringify(bookingReminderMinutes(input.reminderMinutes));
    const existing = await this.getRoutingPolicy(tenantId, type);
    const fallback = defaultTemplate(type);
    const mode = normalizeMode(input?.mode ?? existing.mode);
    const requestedChannels = input?.channels === undefined ? existing.channels : policyChannels(input?.channels);
    const channels = type === DELIVERY_POLICY_TYPE
      ? ['PUSH', ...requestedChannels.filter((channel) => ACTIVE_EXTERNAL_CHANNELS.has(channel))]
      : requestedChannels;
    const titleTemplate = type === DELIVERY_POLICY_TYPE
      ? ''
      : text(input?.titleTemplate) || existing.titleTemplate || fallback.title;
    const bodyTemplate = type === DELIVERY_POLICY_TYPE
      ? ''
      : text(input?.bodyTemplate) || existing.bodyTemplate || fallback.body;
    const id = randomUUID();
    const channelsJson = JSON.stringify(channels);
    await this.prisma.$executeRaw`
      INSERT INTO "NotificationRoutingPolicy" (
        "id", "tenantId", "eventType", "mode", "channels", "titleTemplate", "bodyTemplate", "reminderMinutes", "delayMinutes", "createdAt", "updatedAt"
      ) VALUES (
        ${id}, ${tenantId}, ${type}, ${mode}, ${channelsJson}::jsonb, ${titleTemplate}, ${bodyTemplate}, ${reminderMinutesJson}::jsonb, COALESCE(${delayMinutes}::int, 0), CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
      )
      ON CONFLICT ("tenantId", "eventType") DO UPDATE
      SET "mode" = EXCLUDED."mode",
          "channels" = EXCLUDED."channels",
          "titleTemplate" = EXCLUDED."titleTemplate",
          "bodyTemplate" = EXCLUDED."bodyTemplate",
          "reminderMinutes" = COALESCE(EXCLUDED."reminderMinutes", "NotificationRoutingPolicy"."reminderMinutes"),
          "delayMinutes" = COALESCE(${delayMinutes}::int, "NotificationRoutingPolicy"."delayMinutes"),
          "updatedAt" = CURRENT_TIMESTAMP
    `;
    return this.getRoutingPolicy(tenantId, type);
  }

  private recipientForChannel(identity: AccountIdentity, channel: string) {
    if (channel === 'EMAIL') return identity.email;
    if (channel === 'TELEGRAM') return identity.telegramId;
    return '';
  }

  private async queueDelivery(tenantId: string, notificationId: string, channel: string, recipientKey: string) {
    const recipient = text(recipientKey);
    if (!recipient) return false;
    await this.prisma.$executeRaw`
      INSERT INTO "NotificationDelivery" (
        "id", "tenantId", "notificationId", "channel", "recipientKey", "status", "createdAt", "error"
      ) VALUES (
        ${randomUUID()}, ${tenantId}, ${notificationId}, ${channel}, ${recipient}, 'created', CURRENT_TIMESTAMP, ''
      )
      ON CONFLICT ("notificationId", "channel", "recipientKey") DO NOTHING
    `;
    return true;
  }

  private async recordSkippedChannel(tenantId: string, notificationId: string, channel: string, reason: string) {
    await this.prisma.$executeRaw`
      INSERT INTO "NotificationDelivery" ("id", "tenantId", "notificationId", "channel", "recipientKey", "status", "createdAt", "error")
      SELECT ${randomUUID()}, ${tenantId}, n."id", ${channel}, '', 'skipped', CURRENT_TIMESTAMP, ${reason}
      FROM "Notification" n WHERE n."id" = ${notificationId} AND n."tenantId" = ${tenantId} AND (n."purpose"='SERVICE' OR (n."purpose"='DIRECT' AND n."type"='chat.message' AND ${channel}='PUSH'))
      ON CONFLICT ("notificationId", "channel", "recipientKey") DO NOTHING
    `;
  }

  private async externalAllowed(
    tenantId: string,
    identity: AccountIdentity,
    channel: string,
    purposeValue: unknown,
  ) {
    const purpose = normalizeMessagePurpose(purposeValue);
    if (!purpose) return false;
    if (channel === 'PUSH' || channel === 'EMAIL') {
      const optOut = await this.prisma.contactNotificationOptOut.findUnique({
        where: { tenantId_accountId_channel: { tenantId, accountId: identity.accountId, channel } },
        select: { channel: true },
      });
      if (optOut) return false;
    }
    if (purpose !== 'MARKETING') return true;
    if (channel === 'PUSH') return false;
    const recipient = this.recipientForChannel(identity, channel);
    if (!recipient) return false;
    return this.documents.canSendMarketing(tenantId, channel, recipient);
  }

  private async queueChannel(
    tenantId: string,
    notificationId: string,
    channel: string,
    purpose: MessagePurpose,
    identity: AccountIdentity,
  ): Promise<RoutedDelivery[]> {
    if (channel === 'PUSH') {
      if (!(await this.externalAllowed(tenantId, identity, channel, purpose))) {
        await this.recordSkippedChannel(tenantId, notificationId, channel, 'CHANNEL_NOT_ALLOWED');
        return [];
      }
      const endpoints = await this.webPush.listAccountEndpoints(identity.accountId);
      if (!endpoints.length) await this.recordSkippedChannel(tenantId, notificationId, channel, 'PUSH_SUBSCRIPTION_REQUIRED');
      const routed: RoutedDelivery[] = [];
      for (const endpoint of endpoints) {
        if (await this.queueDelivery(tenantId, notificationId, 'PUSH', endpoint)) {
          routed.push({ channel: 'PUSH', recipient: endpoint });
        }
      }
      return routed;
    }
    if (!ACTIVE_EXTERNAL_CHANNELS.has(channel)) return [];
    const recipient = this.recipientForChannel(identity, channel);
    if (!recipient || !(await this.externalAllowed(tenantId, identity, channel, purpose))) {
      const reason=channel==='EMAIL'&&identity.emailUnverified?'EMAIL_NOT_VERIFIED':recipient?'CHANNEL_NOT_ALLOWED':'CONTACT_REQUIRED';
      await this.recordSkippedChannel(tenantId, notificationId, channel, reason);
      return [];
    }
    const queued = await this.queueDelivery(tenantId, notificationId, channel, recipient);
    return queued ? [{ channel, recipient }] : [];
  }

  private async queueExternalByPolicy(
    tenantId: string,
    notificationId: string,
    _eventType: string,
    purpose: MessagePurpose,
    identity: AccountIdentity,
  ) {
    const policy = await this.getDeliveryPolicy(tenantId);
    const routed: RoutedDelivery[] = [];
    routed.push(...await this.queueChannel(tenantId, notificationId, 'PUSH', purpose, identity));

    const externalChannels = policy.channels.filter((channel) => ACTIVE_EXTERNAL_CHANNELS.has(channel));
    if (policy.mode === 'fallback') {
      for (const channel of externalChannels) {
        const external = await this.queueChannel(tenantId, notificationId, channel, purpose, identity);
        if (external.length) {
          routed.push(...external);
          break;
        }
      }
      return routed;
    }

    for (const channel of externalChannels) {
      routed.push(...await this.queueChannel(tenantId, notificationId, channel, purpose, identity));
    }
    return routed;
  }

  private async queueFallbackAfter(
    tenantId: string,
    notificationId: string,
    _eventType: string,
    purposeValue: unknown,
    identity: AccountIdentity,
    failedChannel: string,
  ) {
    const purpose = normalizeMessagePurpose(purposeValue);
    if (!purpose || !ACTIVE_EXTERNAL_CHANNELS.has(failedChannel)) return [];
    const policy = await this.getDeliveryPolicy(tenantId);
    if (policy.mode !== 'fallback') return [];
    const externalChannels = policy.channels.filter((channel) => ACTIVE_EXTERNAL_CHANNELS.has(channel));
    const failedIndex = externalChannels.indexOf(failedChannel);
    if (failedIndex < 0) return [];
    for (const channel of externalChannels.slice(failedIndex + 1)) {
      const routed = await this.queueChannel(tenantId, notificationId, channel, purpose, identity);
      if (routed.length) return routed;
    }
    return [];
  }

  private async createForAccountInternal(
    tenantId: string,
    accountId: string,
    input: NotificationInput,
    routeExternal: boolean,
  ) {
    const identity = await this.accountIdentity(tenantId, accountId);
    const notificationId = input.delayedNotificationId || input.factNotificationId || randomUUID();
    const inAppDeliveryId = randomUUID();
    const now = new Date();
    const purpose = normalizeMessagePurpose(input.purpose);
    if (!purpose) throw new BadRequestException('Не указан purpose уведомления');
    const type = text(input.type) || 'message';
    const title = text(input.title) || 'Уведомление';
    const body = text(input.body);
    const entityType = text(input.entityType);
    const entityId = text(input.entityId);
    const uei = identity.uei || text(input.uei);

    const reminderKey = type === 'booking.reminder' ? text(input.reminderKey) || null : null;
    const created = await this.prisma.$transaction(async (tx) => {
      // Lock the still-live underlying fact during notice persistence. If
      // an explicit deletion won first, do not manufacture a late notice.
      // booking.deleted itself is the valid historical deletion notice.
      if ((input.delayedNotificationId||input.factNotificationId) && entityId) {
        if (entityType==='record'&&type!=='booking.deleted') {
          const live=await tx.$queryRaw<Array<{id:string}>>`SELECT id FROM "BusinessRecord" WHERE "tenantId"=${tenantId} AND "recordId"=${entityId} FOR KEY SHARE`;
          if(!live.length)return 'source-deleted' as const;
        }else if(entityType==='finance-operation'){
          const live=await tx.$queryRaw<Array<{id:string}>>`SELECT id FROM "FinanceOperation" WHERE "tenantId"=${tenantId} AND "operationId"=${entityId} FOR KEY SHARE`;
          if(!live.length)return 'source-deleted' as const;
        }
      }
      const inserted = await tx.$executeRaw`
        INSERT INTO "Notification" (
          "id", "tenantId", "accountId", "personPhone", "uei", "type", "purpose", "title", "body", "entityType", "entityId", "createdAt", "reminderKey"
        ) VALUES (
          ${notificationId}, ${tenantId}, ${accountId}, ${identity.personPhone}, ${uei}, ${type}, ${purpose}, ${title}, ${body}, ${entityType}, ${entityId}, ${now}, ${reminderKey}
        )
        ON CONFLICT DO NOTHING
      `;
      if (!inserted) return false;
      await tx.$executeRaw`
        INSERT INTO "NotificationDelivery" (
          "id", "tenantId", "notificationId", "channel", "recipientKey", "status", "createdAt", "deliveredAt", "error"
        ) VALUES (
          ${inAppDeliveryId}, ${tenantId}, ${notificationId}, 'IN_APP', ${identity.personPhone}, 'delivered', ${now}, ${now}, ''
        )
      `;
      return true;
    });
    if(created==='source-deleted')return {notification:null,routed:[],blocked:'SOURCE_DELETED'};
    if (!created && !input.delayedNotificationId && !input.factNotificationId) return { notification: null, routed: [] };
    if (!created) {
      const existing = await this.getForAccount(tenantId, accountId, notificationId);
      if (!existing) return { notification: null, routed: [] };
    }

    const routed = routeExternal ? await this.queueExternalByPolicy(tenantId, notificationId, type, purpose, identity) : [];
    if (routeExternal && routed.some((item) => item.channel === 'PUSH')) {
      await this.webPush.dispatchNotification(tenantId, notificationId);
    }
    return { notification: await this.getForAccount(tenantId, accountId, notificationId), routed };
  }

  // A chat message is the single in-app fact. A deterministic push-only
  // delivery record uses the existing consent, recipient and delivery journal.
  async queueDirectChatPush(tenantId:string, accountId:string, messageId:string) {
    const identity=await this.accountIdentity(tenantId,accountId);
    const id='chat:'+messageId;
    const inserted=await this.prisma.$executeRaw`
      INSERT INTO "Notification" ("id","tenantId","accountId","personPhone","uei","type","purpose","title","body","entityType","entityId","createdAt")
      SELECT ${id},${tenantId},${accountId},${identity.personPhone},${identity.uei},'chat.message','DIRECT',
        'Новое сообщение',CASE WHEN m."body"='' THEN 'Новое вложение' ELSE LEFT(m."body",160) END,'chat-message',m.id,CURRENT_TIMESTAMP
      FROM "CommunicationMessage" m JOIN "Account" a ON a.id=m."accountId"
      WHERE m.id=${messageId} AND m."tenantId"=${tenantId} AND m."accountId"=${accountId}
        AND COALESCE(a."profileData"->>'deletedAt','')='' AND m."direction"='outbound'
        AND m."purpose"='DIRECT' AND m."channel" IN ('IN_APP','PUSH') AND m."deletedAt" IS NULL
      ON CONFLICT DO NOTHING
    `;
    if(!inserted)return;
    const routed=await this.queueChannel(tenantId,id,'PUSH','DIRECT',identity);
    if(routed.length) await this.webPush.dispatchNotification(tenantId,id);
  }

  async createInAppForAccount(tenantId: string, accountId: string, input: NotificationInput) {
    const created = await this.createForAccountInternal(tenantId, accountId, { ...input, reminderKey: undefined, delayedNotificationId: undefined, factNotificationId: undefined }, false);
    if (!created.notification) throw new Error('Unscheduled in-app notification was not created');
    return created.notification;
  }

  async createForAccount(tenantId: string, accountId: string, input: NotificationInput) {
    const created = await this.createForAccountInternal(tenantId, accountId, { ...input, reminderKey: undefined, delayedNotificationId: undefined, factNotificationId: undefined }, true);
    if (!created.notification) throw new Error('Unscheduled notification was not created');
    return { ...created, notification: created.notification };
  }

  async delayedClientStillAllowed(tenantId: string, accountId: string) {
    const link = await this.prisma.accountTenantLink.findUnique({
      where: { accountId_tenantId: { accountId, tenantId } },
      select: { id: true },
    });
    if (link) return true;
    const state = await this.documents.accountConsentState(tenantId, accountId);
    return !state.consents.some((event) => text(event.documentId) === 'pdn-consent'
      && (text(event.status) === 'revoked' || text(event.status) === 'declined'));
  }

  async resolveEventAccount(tenantId: string, personValue: unknown) {
    const person = objectValue(personValue);
    const linked=accountIdsFromPerson(person);
    if(linked.length===1)return linked[0];
    if(linked.length>1)return '';
    const phones=[...new Set([person.phone,...arrayValue(person.phones)].map(canonicalPhone).filter(Boolean))];
    if(!phones.length)return '';
    const contacts=await this.prisma.accountContact.findMany({where:{type:AccountContactType.PHONE,value:{in:phones}},select:{accountId:true}});
    const accounts=[...new Set(contacts.map(row=>row.accountId))];
    if(accounts.length!==1)return '';
    const identity=await this.accountIdentity(tenantId,accounts[0]);
    // Do not deliver a same-phone, unrelated client's event to an Account
    // with an explicit different card. A verified group is the only link.
    return identity.personKeys.includes(text(person.key))?accounts[0]:'';
  }

  // Server-only address lookup for service invitations. Do not expose this
  // address via a public contact lookup. Keep account identity encapsulated.
  async verifiedEmailForPerson(tenantId:string, personValue:unknown) {
    return (await this.bookingAccountForPerson(tenantId,personValue))?.email || '';
  }

  async bookingAccountForPerson(tenantId:string, personValue:unknown) {
    const person=objectValue(personValue);
    const key=text(person.key);
    if(!key)return null;
    const accountId=await this.resolveEventAccount(tenantId,person);
    if(!accountId)return null;
    const identity=await this.accountIdentity(tenantId,accountId);
    return identity.personKeys.includes(key)?{accountId,email:identity.email}:null;
  }

  async createEventForPerson(
    tenantId: string,
    personValue: unknown,
    input: { type?: unknown; entityType?: unknown; entityId?: unknown; context?: unknown; reminderKey?: string; delayedNotificationId?: string; factKey?: string },
  ) {
    const person = objectValue(personValue);
    const type = text(input?.type);
    if (!type) throw new BadRequestException('Не указан тип уведомления');
    const definition = notificationEventDefinition(type);
    if (!definition) throw new BadRequestException('Неизвестный тип сервисного уведомления');

    const accountId = await this.resolveEventAccount(tenantId, person);
    if (!accountId) {
      await this.deliveryLog.recordSkipped(tenantId, {
        eventType: type, personKey: text(person.key), reason: 'ACCOUNT_REQUIRED',
        dedupKey: input.reminderKey ? 'no-account:' + input.reminderKey : input.factKey
          ? 'no-account:' + createHash('sha256').update(JSON.stringify([tenantId,type,text(person.key),input.factKey])).digest('hex') : undefined,
      }).catch(() => this.deliveryAuditLogger.warn('Could not record missing notification recipient'));
      return { notification: null, routed: [], blocked: 'ACCOUNT_REQUIRED' };
    }

    const policy = await this.getRoutingPolicy(tenantId, type);
    const context = {
      ...objectValue(input?.context),
      person: {
        name: text(person.name),
        surname: text(person.surname),
        phone: text(person.phone),
      },
    };
    let body=renderTemplate(policy.bodyTemplate, context);
    if(type==='booking.preliminary-dates-opened'&&text(objectValue(input.context).link)&&!body.includes(text(objectValue(input.context).link)))body+='\n'+text(objectValue(input.context).link);
    const notification = {
      purpose: definition.purpose,
      type,
      title: renderTemplate(policy.titleTemplate, context),
      body,
      entityType: text(input?.entityType),
      entityId: text(input?.entityId),
    };
    // The existing controller supplies a committed fact identity (record
    // creation/revision/event/payment). Concurrent acknowledgements of that
    // same fact are one logical notice, not two recipient messages.
    const factNotificationId = input.factKey && !input.reminderKey && !input.delayedNotificationId
      ? 'event:' + createHash('sha256').update(JSON.stringify([tenantId,accountId,type,input.factKey])).digest('hex') : undefined;
    return input.reminderKey || input.delayedNotificationId || factNotificationId
      ? this.createForAccountInternal(tenantId, accountId, {
        ...notification, reminderKey: input.reminderKey, delayedNotificationId: input.delayedNotificationId,factNotificationId,
      }, true)
      : this.createForAccount(tenantId, accountId, notification);
  }

  async listForAccount(tenantId: string, accountId: string) {
    const rows = await this.prisma.$queryRaw<NotificationRow[]>`
      SELECT
        n."id", n."tenantId", n."personPhone", n."uei", n."type", n."purpose", n."title", n."body",
        n."entityType", n."entityId", n."createdAt",
        d."status" AS "deliveryStatus", d."createdAt" AS "deliveryCreatedAt",
        d."sentAt", d."deliveredAt", d."readAt", d."failedAt", d."error"
      FROM "Notification" n
      INNER JOIN "NotificationDelivery" d
        ON d."notificationId" = n."id"
       AND d."tenantId" = n."tenantId"
       AND d."channel" = 'IN_APP'
      WHERE n."tenantId" = ${tenantId}
        AND ${notificationAccountOwner('n')} = ${accountId}
      ORDER BY n."createdAt" DESC, n."id" DESC
      LIMIT 200
    `;
    const items = rows.map((row) => this.project(row));
    return { unreadCount: items.filter((item) => !item.read).length, items };
  }

  async getForAccount(tenantId: string, accountId: string, notificationId: string) {
    const rows = await this.prisma.$queryRaw<NotificationRow[]>`
      SELECT
        n."id", n."tenantId", n."personPhone", n."uei", n."type", n."purpose", n."title", n."body",
        n."entityType", n."entityId", n."createdAt",
        d."status" AS "deliveryStatus", d."createdAt" AS "deliveryCreatedAt",
        d."sentAt", d."deliveredAt", d."readAt", d."failedAt", d."error"
      FROM "Notification" n
      INNER JOIN "NotificationDelivery" d
        ON d."notificationId" = n."id"
       AND d."tenantId" = n."tenantId"
       AND d."channel" = 'IN_APP'
      WHERE n."tenantId" = ${tenantId}
        AND ${notificationAccountOwner('n')} = ${accountId}
        AND n."id" = ${notificationId}
      LIMIT 1
    `;
    const row = rows[0];
    if (!row) throw new NotFoundException('Уведомление не найдено');
    return this.project(row);
  }

  async markReadForAccount(tenantId: string, accountId: string, notificationId: string) {
    const current = await this.getForAccount(tenantId, accountId, notificationId);
    if (!current.read) {
      const now = new Date();
      await this.prisma.$executeRaw`
        UPDATE "NotificationDelivery" d
        SET "status" = 'read', "readAt" = ${now}
        FROM "Notification" n
        WHERE d."tenantId" = ${tenantId} AND n."tenantId"=d."tenantId"
          AND d."notificationId" = ${notificationId} AND n."id"=d."notificationId"
          AND d."channel" = 'IN_APP'
          AND ${notificationAccountOwner('n')}=${accountId}
      `;
    }
    return this.getForAccount(tenantId, accountId, notificationId);
  }

  private async pendingDeliveries(tenantId: string, channel: 'EMAIL' | 'TELEGRAM', limit = 100) {
    const safeLimit = Math.max(1, Math.min(500, Math.floor(Number(limit) || 100)));
    return this.prisma.$queryRaw<ExternalDeliveryRow[]>`
      SELECT
        d."id" AS "deliveryId", d."notificationId", d."tenantId", d."recipientKey", d."status",
        d."createdAt", d."sentAt", d."deliveredAt", d."failedAt", d."error",
        n."title", n."body", n."type", n."purpose", n."entityType", n."entityId", n."personPhone", n."uei"
      FROM "NotificationDelivery" d
      INNER JOIN "Notification" n
        ON n."id" = d."notificationId"
       AND n."tenantId" = d."tenantId"
      WHERE d."tenantId" = ${tenantId}
        AND d."channel" = ${channel}
        AND d."status" = 'created'
      ORDER BY d."createdAt" ASC, d."id" ASC
      LIMIT ${safeLimit}
    `;
  }

  async pendingEmailDeliveries(tenantId: string, limit = 100) {
    await expireExternalDeliveryClaims(this.prisma, tenantId, 'EMAIL');
    return this.pendingDeliveries(tenantId, 'EMAIL', limit);
  }

  async pendingTelegramDeliveries(tenantId: string, limit = 100) {
    await expireExternalDeliveryClaims(this.prisma, tenantId, 'TELEGRAM');
    return this.pendingDeliveries(tenantId, 'TELEGRAM', limit);
  }

  async claimEmailDelivery(tenantId: string, deliveryId: string) {
    return claimExternalDelivery(this.prisma, tenantId, deliveryId, 'EMAIL');
  }

  async claimTelegramDelivery(tenantId: string, deliveryId: string) {
    return claimExternalDelivery(this.prisma, tenantId, deliveryId, 'TELEGRAM');
  }

  async markEmailUnknown(tenantId: string, deliveryId: string) {
    return markExternalDeliveryUnknown(this.prisma, tenantId, deliveryId, 'EMAIL');
  }

  async markTelegramUnknown(tenantId: string, deliveryId: string) {
    return markExternalDeliveryUnknown(this.prisma, tenantId, deliveryId, 'TELEGRAM');
  }

  private async externalDeliveryEligibility(tenantId:string, notificationId:string, deliveryId:string, channel:'EMAIL'|'TELEGRAM') {
    const rows=await this.prisma.$queryRaw<Array<{accountId:string|null;purpose:string|null;recipientKey:string;sourceDeleted:boolean}>>`
      SELECT ${notificationAccountOwner('n')} AS "accountId",n."purpose",d."recipientKey",${notificationSourceGone('n')} AS "sourceDeleted"
      FROM "Notification" n
      INNER JOIN "NotificationDelivery" d ON d."notificationId"=n.id AND d."tenantId"=n."tenantId"
      WHERE n."tenantId"=${tenantId} AND n.id=${notificationId} AND d."channel"=${channel}
        AND (${deliveryId}='' OR d.id=${deliveryId})
      LIMIT 2
    `;
    const stale={allowed:false,reason:'RECIPIENT_CHANGED'} as const;
    if(rows.length!==1||!rows[0].accountId)return stale;
    if(rows[0].sourceDeleted)return {allowed:false,reason:'SOURCE_DELETED'} as const;
    let identity:AccountIdentity;
    try{identity=await this.accountIdentity(tenantId,rows[0].accountId);}
    catch(error){if(error instanceof NotFoundException)return stale;throw error;}
    if(channel==='EMAIL'&&identity.emailUnverified)return {allowed:false,reason:'EMAIL_NOT_VERIFIED'} as const;
    if(this.recipientForChannel(identity,channel)!==rows[0].recipientKey)return stale;
    return await this.externalAllowed(tenantId,identity,channel,rows[0].purpose)
      ? {allowed:true,reason:''} as const : {allowed:false,reason:'CHANNEL_NOT_ALLOWED'} as const;
  }

  async telegramDeliveryEligibility(tenantId:string,notificationId:string,deliveryId:string) {
    return this.externalDeliveryEligibility(tenantId,notificationId,deliveryId,'TELEGRAM');
  }

  async emailDeliveryEligibility(tenantId:string,notificationId:string,deliveryId:string) {
    return this.externalDeliveryEligibility(tenantId,notificationId,deliveryId,'EMAIL');
  }

  async canSendEmailDelivery(tenantId: string, notificationId: string) {
    return (await this.externalDeliveryEligibility(tenantId,notificationId,'','EMAIL')).allowed;
  }

  async canSendTelegramDelivery(tenantId: string, notificationId: string) {
    return (await this.externalDeliveryEligibility(tenantId,notificationId,'','TELEGRAM')).allowed;
  }

  async skipChangedDelivery(tenantId:string,deliveryId:string,channel:'EMAIL'|'TELEGRAM',reason:'RECIPIENT_CHANGED'|'EMAIL_NOT_VERIFIED'|'SOURCE_DELETED'='RECIPIENT_CHANGED') {
    return skipExternalDelivery(this.prisma,tenantId,deliveryId,channel,reason);
  }

  async releaseUnsentDelivery(tenantId:string,deliveryId:string,channel:'EMAIL'|'TELEGRAM') {
    return releaseUnsentExternalClaim(this.prisma,tenantId,deliveryId,channel);
  }

  private async markDeliverySent(tenantId: string, deliveryId: string, channel: 'EMAIL' | 'TELEGRAM') {
    const now = new Date();
    if (!await settleExternalDelivery(this.prisma, tenantId, deliveryId, channel, 'sent', now)) return null;
    return { deliveryId, status: 'sent', sentAt: now };
  }

  private async markDeliveryDelivered(tenantId: string, deliveryId: string, channel: 'EMAIL' | 'TELEGRAM') {
    const now = new Date();
    await this.prisma.$executeRaw`
      UPDATE "NotificationDelivery"
      SET "status" = 'delivered', "deliveredAt" = ${now}, "failedAt" = NULL, "error" = ''
      WHERE "tenantId" = ${tenantId} AND "id" = ${deliveryId} AND "channel" = ${channel}
    `;
    return { deliveryId, status: 'delivered', deliveredAt: now };
  }

  private async markDeliveryFailed(tenantId: string, deliveryId: string, channel: 'EMAIL' | 'TELEGRAM', error: unknown) {
    const rows = await this.prisma.$queryRaw<Array<{ notificationId: string; channel: string; accountId:string|null; recipientKey:string; type: string; purpose: string | null }>>`
      SELECT d."notificationId", d."channel", d."recipientKey", ${notificationAccountOwner('n')} AS "accountId", n."type", n."purpose"
      FROM "NotificationDelivery" d
      INNER JOIN "Notification" n ON n."id" = d."notificationId" AND n."tenantId" = d."tenantId"
      WHERE d."tenantId" = ${tenantId} AND d."id" = ${deliveryId} AND d."channel" = ${channel}
      LIMIT 1
    `;
    const current = rows[0];
    const now = new Date();
    const message = text(error).slice(0, 2000);
    if (!await settleExternalDelivery(this.prisma, tenantId, deliveryId, channel, 'failed', now, message)) return null;

    if (current?.accountId) {
      let identity:AccountIdentity|null=null;
      try{identity=await this.accountIdentity(tenantId,current.accountId);}
      catch(error){if(!(error instanceof NotFoundException))throw error;}
      if (identity && this.recipientForChannel(identity,current.channel)===current.recipientKey) {
        await this.queueFallbackAfter(
          tenantId,
          current.notificationId,
          current.type,
          current.purpose,
          identity,
          current.channel,
        );
      }
    }
    return { deliveryId, status: 'failed', failedAt: now, error: message };
  }

  async markEmailSent(tenantId: string, deliveryId: string) {
    return this.markDeliverySent(tenantId, deliveryId, 'EMAIL');
  }

  async markEmailDelivered(tenantId: string, deliveryId: string) {
    return this.markDeliveryDelivered(tenantId, deliveryId, 'EMAIL');
  }

  async markEmailFailed(tenantId: string, deliveryId: string, error: unknown) {
    return this.markDeliveryFailed(tenantId, deliveryId, 'EMAIL', error);
  }

  async markTelegramSent(tenantId: string, deliveryId: string) {
    return this.markDeliverySent(tenantId, deliveryId, 'TELEGRAM');
  }

  async markTelegramFailed(tenantId: string, deliveryId: string, error: unknown) {
    return this.markDeliveryFailed(tenantId, deliveryId, 'TELEGRAM', error);
  }
}
