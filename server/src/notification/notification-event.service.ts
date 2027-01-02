import { Prisma } from '@prisma/client';
import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { createHash, randomUUID } from 'node:crypto';
import { PrismaService } from '../prisma.service';
import { NotificationDeliveryLogService } from './notification-delivery-log.service';
import { NotificationService } from './notification.service';
import { NOTIFICATION_EVENT_CATALOG, NOTIFICATION_EVENT_TYPES, notificationEventDefinition } from './notification-events';
import { ProfessionalServiceNoticeService } from './professional-service-notice.service';

type JsonObject = Record<string, any>;
type EnabledRow = { eventType: string; enabled: boolean };

type DispatchInput = { type: string; entityType?: string; entityId?: string; context?: JsonObject; metadata?: JsonObject; reminderKey?: string; factKey?: string };
type DelayedPayload = { context: JsonObject; metadata: JsonObject };
type DelayedAudience = 'CLIENT' | 'OWNER';
export type DelayedEventJob = {
  id: string; tenantId: string; audience: DelayedAudience; eventType: string; entityType: string;
  entityId: string; personKey: string | null; accountId: string | null; payload: DelayedPayload; attempts: number;
};

const DELIVERY_POLICY_TYPE = '__delivery__';
const preliminaryDefaultEnabled=(type:string)=>['booking.preliminary-created','booking.preliminary-dates-opened','booking.preliminary-received'].includes(type);

function text(value: unknown) {
  return String(value ?? '').trim();
}

function objectValue(value: unknown): JsonObject {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as JsonObject : {};
}

function renderTemplate(template: unknown, context: JsonObject) {
  return text(template).replace(/\{\{\s*([\w.]+)\s*\}\}/g, (_match, path) => {
    const value = String(path || '').split('.').reduce<any>((current, key) => objectValue(current)[key], context);
    return text(value);
  });
}

function requireEventType(eventType: unknown) {
  const type = text(eventType);
  if (!type) throw new BadRequestException('Не указан тип уведомления');
  if (!notificationEventDefinition(type)) throw new BadRequestException('Неизвестный тип сервисного уведомления');
  return type;
}

@Injectable()
export class NotificationEventService {
  private readonly deliveryAuditLogger = new Logger(NotificationEventService.name);
  constructor(
    private readonly prisma: PrismaService,
    private readonly notifications: NotificationService,
    private readonly professionalNotices: ProfessionalServiceNoticeService,
    private readonly deliveryLog: NotificationDeliveryLogService,
  ) {}

  async listPolicies(tenantId: string, eventTypes: readonly string[] = NOTIFICATION_EVENT_TYPES) {
    const [policies, enabledRows] = await Promise.all([
      this.notifications.listRoutingPolicies(tenantId),
      this.prisma.$queryRaw<EnabledRow[]>`
        SELECT "eventType", "enabled"
        FROM "NotificationRoutingPolicy"
        WHERE "tenantId" = ${tenantId}
          AND "eventType" <> ${DELIVERY_POLICY_TYPE}
      `,
    ]);
    const byType = new Map((Array.isArray(policies) ? policies : []).map((policy: any) => [text(policy?.eventType), policy]));
    const enabledByType = new Map(enabledRows.map((row) => [row.eventType, Boolean(row.enabled)]));
    return eventTypes.map((eventType) => ({
      ...(byType.get(eventType) || { eventType }),
      enabled: enabledByType.has(eventType) ? enabledByType.get(eventType) === true : preliminaryDefaultEnabled(eventType),
    }));
  }

  async getPolicy(tenantId: string, eventType: string) {
    const rawType = text(eventType);
    if (rawType === DELIVERY_POLICY_TYPE) return this.notifications.getRoutingPolicy(tenantId, rawType);
    const type = requireEventType(rawType);
    const [policy, rows] = await Promise.all([
      this.notifications.getRoutingPolicy(tenantId, type),
      this.prisma.$queryRaw<EnabledRow[]>`
        SELECT "eventType", "enabled"
        FROM "NotificationRoutingPolicy"
        WHERE "tenantId" = ${tenantId} AND "eventType" = ${type}
        LIMIT 1
      `,
    ]);
    return { ...policy, enabled: rows.length ? rows[0].enabled === true : preliminaryDefaultEnabled(type) };
  }

  async savePolicy(
    tenantId: string,
    eventType: string,
    input: { enabled?: unknown; mode?: unknown; channels?: unknown; titleTemplate?: unknown; bodyTemplate?: unknown; reminderMinutes?: unknown; delayMinutes?: unknown },
  ) {
    const rawType = text(eventType);
    if (rawType === DELIVERY_POLICY_TYPE) return this.notifications.saveRoutingPolicy(tenantId, rawType, input);
    const type = requireEventType(rawType);

    const hasTemplateOrRoutingChange = input.mode !== undefined
      || input.channels !== undefined
      || input.titleTemplate !== undefined
      || input.bodyTemplate !== undefined
      || input.reminderMinutes !== undefined
      || input.delayMinutes !== undefined;
    if (hasTemplateOrRoutingChange) await this.notifications.saveRoutingPolicy(tenantId, type, input);

    if (input.enabled !== undefined) {
      const existing = await this.notifications.getRoutingPolicy(tenantId, type);
      const definition = notificationEventDefinition(type)!;
      const id = randomUUID();
      const channelsJson = JSON.stringify(Array.isArray((existing as any)?.channels) ? (existing as any).channels : ['PUSH']);
      const titleTemplate = text((existing as any)?.titleTemplate) || definition.defaultTitle;
      const bodyTemplate = text((existing as any)?.bodyTemplate) || definition.defaultBody;
      const mode = text((existing as any)?.mode) || 'always';
      const enabled = Boolean(input.enabled);
      await this.prisma.$executeRaw`
        INSERT INTO "NotificationRoutingPolicy" (
          "id", "tenantId", "eventType", "mode", "channels", "titleTemplate", "bodyTemplate", "enabled", "createdAt", "updatedAt"
        ) VALUES (
          ${id}, ${tenantId}, ${type}, ${mode}, ${channelsJson}::jsonb, ${titleTemplate}, ${bodyTemplate}, ${enabled}, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
        )
        ON CONFLICT ("tenantId", "eventType") DO UPDATE
        SET "enabled" = EXCLUDED."enabled", "updatedAt" = CURRENT_TIMESTAMP
      `;
    }

    return this.getPolicy(tenantId, type);
  }

  async setAllEnabled(tenantId: string, enabledValue: unknown, eventTypes: readonly string[] = NOTIFICATION_EVENT_TYPES) {
    const enabled = Boolean(enabledValue);
    for (const definition of NOTIFICATION_EVENT_CATALOG.filter(item => eventTypes.includes(item.type))) {
      const id = randomUUID();
      const channelsJson = JSON.stringify(['PUSH']);
      await this.prisma.$executeRaw`
        INSERT INTO "NotificationRoutingPolicy" (
          "id", "tenantId", "eventType", "mode", "channels", "titleTemplate", "bodyTemplate", "enabled", "createdAt", "updatedAt"
        ) VALUES (
          ${id}, ${tenantId}, ${definition.type}, 'always', ${channelsJson}::jsonb,
          ${definition.defaultTitle}, ${definition.defaultBody}, ${enabled}, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
        )
        ON CONFLICT ("tenantId", "eventType") DO UPDATE
        SET "enabled" = EXCLUDED."enabled", "updatedAt" = CURRENT_TIMESTAMP
      `;
    }
    return this.listPolicies(tenantId, eventTypes);
  }

  private async eventPolicy(tenantId: string, typeValue: unknown) {
    const type = text(typeValue);
    if (!type) return { type: '', policy: null, blocked: 'EVENT_TYPE_MISSING' };
    if (!notificationEventDefinition(type)) return { type, policy: null, blocked: 'EVENT_TYPE_UNKNOWN' };
    const policy = await this.getPolicy(tenantId, type);
    if (!(policy as any)?.enabled) return { type, policy, blocked: 'EVENT_DISABLED' };
    return { type, policy, blocked: '' };
  }

  private async schedule(tenantId: string, audience: DelayedAudience, input: DispatchInput,
    delayMinutes: number, personKey: string | null = null, accountId: string | null = null,
  ) {
    const type = text(input.type);
    const entityType = text(input.entityType);
    const entityId = text(input.entityId);
    const context: JsonObject = {};
    for (const key of notificationEventDefinition(type)!.variables) {
      // The recipient comes only from the scoped current person/account. Do not retain PII in template context.
      if (key.includes('.')) continue;
      const value = input.context?.[key];
      if (typeof value === 'string') context[key] = value.slice(0, 1000);
      if (typeof value === 'number' && Number.isFinite(value)) context[key] = value;
    }
    const metadata: JsonObject = {};
    for (const key of ['bookingSessionId', 'recordId', 'recordIds', 'date', 'time', 'workplaceKey', 'source']) {
      const value = input.metadata?.[key];
      if (typeof value === 'string') metadata[key] = value.slice(0, 500);
      if (key === 'recordIds' && Array.isArray(value)) metadata[key] = value.slice(0, 100).map(text).map((id) => id.slice(0, 200));
    }
    const factKey = text(input.factKey) || randomUUID();
    const dedupeKey = createHash('sha256').update(JSON.stringify([
      tenantId, audience, type, audience === 'CLIENT' ? accountId : null, factKey,
    ])).digest('hex');
    const id = randomUUID();
    await this.prisma.$executeRaw`
      INSERT INTO "NotificationDelayedEventOutbox" (
        "id", "tenantId", "dedupeKey", "audience", "eventType", "entityType", "entityId", "personKey",
        "accountId", "payload", "scheduledFor", "nextAttemptAt"
      ) VALUES (
        ${id}, ${tenantId}, ${dedupeKey}, ${audience}, ${type}, ${entityType}, ${entityId}, ${personKey},
        ${accountId}, ${JSON.stringify({ context, metadata })}::jsonb,
        CURRENT_TIMESTAMP + (${delayMinutes}::int * INTERVAL '1 minute'),
        CURRENT_TIMESTAMP + (${delayMinutes}::int * INTERVAL '1 minute')
      )
      ON CONFLICT ("dedupeKey") DO NOTHING
    `;
    return { blocked: '', scheduled: true as const };
  }

  private async clientPerson(tenantId: string, key: string) {
    if (!key) return null;
    const row = await this.prisma.person.findUnique({ where: { tenantId_key: { tenantId, key } } });
    const data = objectValue(row?.data);
    return data.deletedAt || data.deleted === true ? null : row;
  }

  private async personForRecord(tenantId: string, recordId: string) {
    const record = recordId ? await this.prisma.record.findUnique({
      where: { tenantId_recordId: { tenantId, recordId } }, select: { data: true },
    }) : null;
    return objectValue(objectValue(record?.data).person);
  }

  async createEventForPerson(tenantId: string, personValue: unknown, input: DispatchInput) {
    const checked = await this.eventPolicy(tenantId, input?.type);
    if (checked.blocked) {
      if (checked.blocked === 'EVENT_DISABLED') {
        await this.deliveryLog.recordSkipped(tenantId, {
          eventType: checked.type, personKey: text(objectValue(personValue).key), reason: 'EVENT_DISABLED',
          dedupKey: input.reminderKey ? 'disabled:' + input.reminderKey : input.factKey
            ? 'disabled:' + createHash('sha256').update(JSON.stringify([tenantId,checked.type,text(objectValue(personValue).key),input.factKey])).digest('hex') : undefined,
        }).catch(() => this.deliveryAuditLogger.warn('Could not record disabled notification outcome'));
      }
      return { notification: null, routed: [], blocked: checked.blocked };
    }
    const delayMinutes = Number((checked.policy as any)?.delayMinutes || 0);
    if (checked.type !== 'booking.reminder' && delayMinutes > 0) {
      const person = objectValue(personValue);
      const recordPerson = input.entityType === 'record' ? await this.personForRecord(tenantId, text(input.entityId)) : {};
      const accountId = await this.notifications.resolveEventAccount(tenantId, person);
      const key = text(person.key || recordPerson.key);
      if (!accountId) {
        await this.deliveryLog.recordSkipped(tenantId, {
          eventType: checked.type, personKey: key, reason: 'ACCOUNT_REQUIRED',
        }).catch(() => this.deliveryAuditLogger.warn('Could not record missing notification recipient'));
        return { notification: null, routed: [], blocked: 'ACCOUNT_REQUIRED' };
      }
      const row = await this.clientPerson(tenantId, key);
      if (!row || await this.notifications.resolveEventAccount(tenantId, { ...objectValue(row.data), key: row.key }) !== accountId) {
        await this.deliveryLog.recordSkipped(tenantId, {
          eventType: checked.type, personKey: row?.key, reason: 'RECIPIENT_CHANGED',
        }).catch(() => this.deliveryAuditLogger.warn('Could not record unverified notification recipient'));
        return { notification: null, routed: [], blocked: 'PERSON_REQUIRED' };
      }
      return { notification: null, routed: [], ...await this.schedule(tenantId, 'CLIENT', input, delayMinutes, row.key, accountId) };
    }
    return this.notifications.createEventForPerson(tenantId, personValue, input);
  }

  async createEventForPersonKey(tenantId: string, personKeyValue: unknown, input: DispatchInput) {
    const row = await this.clientPerson(tenantId, text(personKeyValue));
    if (!row) return { notification: null, routed: [], blocked: 'PERSON_REQUIRED' };
    return this.createEventForPerson(tenantId, { ...objectValue(row.data), key: row.key }, input);
  }

  async createEventForTenantOwner(tenantId: string, input: DispatchInput) {
    const checked = await this.eventPolicy(tenantId, input?.type);
    if (checked.blocked) return { notice: null, blocked: checked.blocked };
    const policy = checked.policy as any;
    const delayMinutes = Number(policy?.delayMinutes || 0);
    if (checked.type !== 'booking.reminder' && delayMinutes > 0) {
      const person = input.entityType === 'record' ? await this.personForRecord(tenantId, text(input.entityId)) : {};
      const row = await this.clientPerson(tenantId, text(person.key));
      const subjectAccountId = row ? await this.notifications.resolveEventAccount(tenantId, { ...objectValue(row.data), key: row.key }) : '';
      return { notice: null, ...await this.schedule(tenantId, 'OWNER', input, delayMinutes, row?.key || null, subjectAccountId || null) };
    }
    return this.deliverOwner(tenantId, input, policy);
  }

  async deliverDelayed(job: DelayedEventJob): Promise<{ notificationId?: string; blocked?: string }> {
    // Deletion can occur after a worker has claimed the outbox row. A
    // pending notice for a deleted source is not an active appointment or
    // payment; keep the skipped audit. The deletion notice itself is valid.
    if(job.entityType==='record'&&job.eventType!=='booking.deleted'){
      const record=await this.prisma.record.findUnique({where:{tenantId_recordId:{tenantId:job.tenantId,recordId:job.entityId}},select:{id:true}});
      if(!record)return {blocked:'SOURCE_DELETED'};
    }
    if(job.entityType==='preliminary-booking'){
      const row=await this.prisma.preliminaryBooking.findFirst({where:{tenantId:job.tenantId,id:job.entityId,convertedAt:null,snapshot:{path:['deletedAt'],equals:Prisma.AnyNull}},select:{id:true}});
      if(!row)return {blocked:'SOURCE_DELETED'};
    }
    if(job.entityType==='finance-operation'){
      const operation=await this.prisma.financeOperation.findUnique({where:{tenantId_operationId:{tenantId:job.tenantId,operationId:job.entityId}},select:{id:true}});
      if(!operation)return {blocked:'SOURCE_DELETED'};
    }
    const checked = await this.eventPolicy(job.tenantId, job.eventType);
    if (checked.blocked) return { blocked: checked.blocked };
    const input = {
      type: checked.type, entityType: job.entityType, entityId: job.entityId,
      context: job.payload.context, metadata: job.payload.metadata,
    };
    if (job.audience === 'CLIENT') {
      const row = await this.clientPerson(job.tenantId, text(job.personKey));
      const person = { ...objectValue(row?.data), key: row?.key };
      if (!row || !job.accountId || await this.notifications.resolveEventAccount(job.tenantId, person) !== job.accountId) {
        return { blocked: 'RECIPIENT_CHANGED' };
      }
      if (!(await this.notifications.delayedClientStillAllowed(job.tenantId, job.accountId))) {
        return { blocked: 'RECIPIENT_OPTED_OUT' };
      }
      const result = await this.notifications.createEventForPerson(job.tenantId, { ...person, accountId: job.accountId }, {
        ...input, delayedNotificationId: job.id,
      });
      return { notificationId: result.notification?.id, blocked: 'blocked' in result ? result.blocked : undefined };
    }
    const ownerContextRow = await this.clientPerson(job.tenantId, text(job.personKey));
    if (job.personKey && !ownerContextRow) return { blocked: 'RECIPIENT_CHANGED' };
    const ownerContextPerson = objectValue(ownerContextRow?.data);
    const ownerInput = ownerContextRow ? { ...input, context: {
      ...objectValue(input.context),
      person: { name: text(ownerContextPerson.name), surname: text(ownerContextPerson.surname), phone: text(ownerContextPerson.phone) },
    } } : input;
    const result = await this.deliverOwner(job.tenantId, ownerInput, checked.policy, job.id);
    return { notificationId: result.notice?.id, blocked: result.blocked };
  }

  private async deliverOwner(tenantId: string, input: DispatchInput, policyValue: unknown, delayedNotificationId?: string) {
    const type = text(input.type);
    const definition = notificationEventDefinition(type)!;
    const context = objectValue(input?.context);
    const policy = policyValue as any;
    const noticeId=delayedNotificationId || (input.factKey
      ? 'event-owner:' + createHash('sha256').update(JSON.stringify([tenantId,type,input.factKey])).digest('hex') : undefined);
    const notice = await this.professionalNotices.createForTenantOwner(tenantId, {
      type,
      delayedNotificationId:noticeId,
      title: renderTemplate(policy?.titleTemplate || definition.defaultTitle, context),
      body: renderTemplate(policy?.bodyTemplate || definition.defaultBody, context),
      metadata: {
        ...objectValue(input?.metadata),
        entityType: text(input?.entityType),
        entityId: text(input?.entityId),
      },
    });
    return { notice, blocked: notice ? '' : 'OWNER_REQUIRED' };
  }

  catalog() {
    return NOTIFICATION_EVENT_CATALOG;
  }
}
