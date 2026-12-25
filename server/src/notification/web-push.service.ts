import {supportUnreadForAccount} from '../platform-support/support-scope';
import {communicationCanRead} from '../communication/communication-account-owner';
import { notificationAccountOwner, notificationSourceGone } from './notification-account-owner';
import { claimExternalDelivery, expireExternalDeliveryClaims, markExternalDeliveryUnknown, settleExternalDelivery, skipExternalDelivery, releaseUnsentExternalClaim } from './notification-delivery-claim';
import { BadRequestException, Injectable, Logger, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import * as webpush from 'web-push';
import { PrismaService } from '../prisma.service';

type PushDeliveryRow = {
  deliveryId: string;
  notificationId: string;
  tenantId: string;
  recipientKey: string;
  title: string;
  body: string;
  type: string;
  entityType: string;
  entityId: string;
  accountId: string;
  endpoint: string;
  p256dh: string;
  auth: string;
};

const SERVICE_UNSEEN_ROLLOUT_AT = new Date('2026-10-29T17:20:31.000Z');

function text(value: unknown) {
  return String(value ?? '').trim();
}

function validEndpoint(value: string) {
  try {
    const url = new URL(value);
    return url.protocol === 'https:';
  } catch {
    return false;
  }
}

@Injectable()
export class WebPushService {
  private readonly logger = new Logger(WebPushService.name);
  constructor(private readonly prisma: PrismaService) {}

  private vapid() {
    const publicKey = text(process.env.WEB_PUSH_VAPID_PUBLIC_KEY);
    const privateKey = text(process.env.WEB_PUSH_VAPID_PRIVATE_KEY);
    const subject = text(process.env.WEB_PUSH_VAPID_SUBJECT);
    return {
      enabled: Boolean(publicKey && privateKey && subject),
      publicKey,
      privateKey,
      subject,
    };
  }

  configuration() {
    const config = this.vapid();
    return { enabled: config.enabled, publicKey: config.enabled ? config.publicKey : '' };
  }

  private configureSender() {
    const config = this.vapid();
    if (!config.enabled) throw new ServiceUnavailableException('Web Push не настроен');
    webpush.setVapidDetails(config.subject, config.publicKey, config.privateKey);
    return config;
  }

  private async ensureAccount(accountId: string) {
    const account = await this.prisma.account.findUnique({
      where: { id: accountId },
      select: { id: true },
    });
    if (!account) throw new NotFoundException('Аккаунт не найден');
    return account;
  }

  async subscriptionState(accountId: string, endpointValue: unknown) {
    const endpoint = text(endpointValue);
    if (!endpoint) return { subscribed: false, enabled: this.vapid().enabled };
    const rows = await this.prisma.$queryRaw<Array<{ id: string }>>`
      SELECT "id"
      FROM "WebPushSubscription"
      WHERE "accountId" = ${accountId}
        AND "endpoint" = ${endpoint}
      LIMIT 1
    `;
    return { subscribed: Boolean(rows[0]), enabled: this.vapid().enabled };
  }

  async saveSubscription(
    accountId: string,
    input: unknown,
    userAgent = '',
  ) {
    this.configureSender();
    await this.ensureAccount(accountId);
    const source = input && typeof input === 'object' && !Array.isArray(input) ? input as Record<string, any> : {};
    const endpoint = text(source.endpoint);
    const keys = source.keys && typeof source.keys === 'object' && !Array.isArray(source.keys)
      ? source.keys as Record<string, any>
      : {};
    const p256dh = text(keys.p256dh);
    const auth = text(keys.auth);
    if (!validEndpoint(endpoint) || !p256dh || !auth) throw new BadRequestException('Некорректная Push-подписка');

    await this.prisma.$executeRaw`
      INSERT INTO "WebPushSubscription" (
        "id", "accountId", "endpoint", "p256dh", "auth", "userAgent", "createdAt", "updatedAt"
      ) VALUES (
        ${randomUUID()}, ${accountId}, ${endpoint}, ${p256dh}, ${auth}, ${text(userAgent).slice(0, 1000)}, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
      )
      ON CONFLICT ("endpoint") DO UPDATE
      SET "accountId" = EXCLUDED."accountId",
          "p256dh" = EXCLUDED."p256dh",
          "auth" = EXCLUDED."auth",
          "userAgent" = EXCLUDED."userAgent",
          "updatedAt" = CURRENT_TIMESTAMP
    `;
    return { subscribed: true, endpoint };
  }

  async deleteSubscription(accountId: string, endpointValue: unknown) {
    const endpoint = text(endpointValue);
    if (!endpoint) return { subscribed: false };
    await this.prisma.$executeRaw`
      DELETE FROM "WebPushSubscription"
      WHERE "accountId" = ${accountId} AND "endpoint" = ${endpoint}
    `;
    return { subscribed: false };
  }

  async listAccountEndpoints(accountId: string) {
    if (!this.vapid().enabled) return [];
    const rows = await this.prisma.$queryRaw<Array<{ endpoint: string }>>`
      SELECT "endpoint"
      FROM "WebPushSubscription"
      WHERE "accountId" = ${accountId}
      ORDER BY "updatedAt" DESC
    `;
    return rows.map((row) => text(row.endpoint)).filter(Boolean);
  }

  private targetUrl(tenantId: string, type = '') {
    const parameter=type==='chat.message'?'chat':'booking';
    const base = text(process.env.ACCOUNT_APP_URL).replace(/\/$/, '');
    if (!base) return `/?${parameter}=${encodeURIComponent(tenantId)}`;
    const url = new URL(base);
    url.searchParams.set(parameter, tenantId);
    return url.toString();
  }

  private async globalUnreadCount(accountId: string) {
    const rows = await this.prisma.$queryRaw<Array<{ count: bigint | number | string }>>`
      SELECT (
        (
          SELECT COUNT(*)
          FROM "CommunicationMessage" m
          INNER JOIN "AccountTenantLink" l
            ON l."accountId" = ${accountId}
           AND l."tenantId" = m."tenantId"
          WHERE ${communicationCanRead('m',accountId)} AND m."direction" = 'outbound'
            AND m."purpose" = 'DIRECT'
            AND m."channel" IN ('IN_APP','PUSH') AND m."conversationId" IS NOT NULL AND m."deletedAt" IS NULL
            AND m."readAt" IS NULL
            AND m."failedAt" IS NULL
            AND m."status" <> 'failed'
        ) + (
          SELECT COUNT(*)
          FROM "Notification" n
          INNER JOIN "NotificationDelivery" d
            ON d."notificationId" = n."id"
           AND d."tenantId" = n."tenantId"
           AND d."channel" = 'IN_APP'
          INNER JOIN "AccountTenantLink" l
            ON l."accountId" = ${accountId}
           AND l."tenantId" = n."tenantId"
          WHERE ${notificationAccountOwner('n')} = ${accountId}
            AND n."purpose" = 'SERVICE'
            AND n."entityType" = 'record'
            AND n."createdAt" >= ${SERVICE_UNSEEN_ROLLOUT_AT}
            AND d."readAt" IS NULL
        )
        + ${supportUnreadForAccount(accountId)}
      )::int AS "count"
    `;
    const count = Number(rows[0]?.count || 0);
    return Number.isFinite(count) ? Math.max(0, Math.trunc(count)) : 0;
  }

  private async markSent(tenantId: string, deliveryId: string) {
    return settleExternalDelivery(this.prisma, tenantId, deliveryId, 'PUSH', 'sent', new Date());
  }

  private async markFailed(tenantId: string, deliveryId: string, error: unknown) {
    const message = error instanceof Error ? error.message : text(error);
    return settleExternalDelivery(this.prisma, tenantId, deliveryId, 'PUSH', 'failed', new Date(), message);
  }

  private async removeEndpoint(endpoint: string, accountId:string, keys:{p256dh:string;auth:string}) {
    await this.prisma.$executeRaw`DELETE FROM "WebPushSubscription" WHERE "endpoint"=${endpoint}
      AND "accountId"=${accountId} AND "p256dh"=${keys.p256dh} AND "auth"=${keys.auth}`;
  }

  async dispatchSupportMessage(accountId:string,message:{id:string;title:string;body:string;type:string;url:string}) {
    if(!this.vapid().enabled)return {sent:0,failed:0};
    this.configureSender();
    const rows=await this.prisma.$queryRaw<Array<{endpoint:string;p256dh:string;auth:string}>>`
      SELECT endpoint,p256dh,auth FROM "WebPushSubscription" WHERE "accountId"=${accountId}
    `;
    const payload=JSON.stringify({notificationId:message.id,title:message.title,body:message.body,type:message.type,
      tag:message.id,url:message.url,badgeCount:await this.globalUnreadCount(accountId)});
    let sent=0,failed=0;
    for(const row of rows){
      // Check the endpoint still belongs to this exact Account before sending.
      const current=await this.prisma.$queryRaw<Array<{endpoint:string}>>`
        SELECT endpoint FROM "WebPushSubscription" WHERE "accountId"=${accountId} AND endpoint=${row.endpoint}
          AND p256dh=${row.p256dh} AND auth=${row.auth}
      `;
      if(!current.length)continue;
      try{await webpush.sendNotification({endpoint:row.endpoint,keys:{p256dh:row.p256dh,auth:row.auth}},payload,{TTL:86400,urgency:'high',timeout:10000});sent++;}
      catch(error){failed++;if([404,410].includes(Number((error as {statusCode?:unknown})?.statusCode)))await this.removeEndpoint(row.endpoint,accountId,row);}
    }
    return {sent,failed};
  }

  async dispatchPersonalReminder(accountId: string, reminder: {
    id: string; title: string; body: string; entityType: 'event' | 'note' | 'record'; entityId: string; tenantId?: string;
  }) {
    if (!this.vapid().enabled) return;
    this.configureSender();
    const rows = await this.prisma.$queryRaw<Array<{ endpoint: string; p256dh: string; auth: string }>>`
      SELECT "endpoint", "p256dh", "auth"
      FROM "WebPushSubscription"
      WHERE "accountId" = ${accountId}
    `;
    const base = text(process.env.ACCOUNT_APP_URL);
    let url = '/';
    try {
      if (base) {
        const target = new URL(base);
        target.search = '';
        target.hash = '';
        url = target.toString();
      }
    } catch { /* Relative root remains a safe fallback. */ }
    const payload = JSON.stringify({
      notificationId: reminder.id,
      title: reminder.title,
      body: reminder.body,
      type: 'personal.' + reminder.entityType + '.reminder',
      entityType: reminder.entityType,
      entityId: reminder.entityId,
      ...(reminder.tenantId ? { tenantId: reminder.tenantId } : {}),
      tag: reminder.id,
      url,
    });
    for (const row of rows) {
      try {
        await webpush.sendNotification({
          endpoint: row.endpoint,
          keys: { p256dh: row.p256dh, auth: row.auth },
        }, payload, { TTL: 900, urgency: 'normal' });
      } catch (error) {
        const statusCode = Number((error as { statusCode?: unknown })?.statusCode || 0);
        if (statusCode === 404 || statusCode === 410) {
          await this.prisma.$executeRaw`DELETE FROM "WebPushSubscription" WHERE "accountId" = ${accountId} AND "endpoint" = ${row.endpoint}`;
        }
      }
    }
  }

  async dispatchNotification(tenantId: string, notificationId: string) {
    await expireExternalDeliveryClaims(this.prisma, tenantId, 'PUSH');
    if (!this.vapid().enabled) return { sent: 0, failed: 0 };
    this.configureSender();
    // Pending endpoints may have been reassigned to another signed-in Account
    // or preference disabled since queueing. Record why, never send to them.
    await this.prisma.$executeRaw`
      UPDATE "NotificationDelivery" d
      SET "status"='skipped',"error"=CASE
        WHEN EXISTS (SELECT 1 FROM "WebPushSubscription" s WHERE s.endpoint=d."recipientKey") THEN 'RECIPIENT_CHANGED'
        ELSE 'PUSH_SUBSCRIPTION_REQUIRED' END
      FROM "Notification" n
      WHERE n.id=d."notificationId" AND n."tenantId"=d."tenantId"
        AND d."tenantId"=${tenantId} AND d."notificationId"=${notificationId} AND d."channel"='PUSH' AND d."status"='created'
        AND NOT EXISTS (SELECT 1 FROM "WebPushSubscription" s WHERE s.endpoint=d."recipientKey"
          AND s."accountId"=${notificationAccountOwner('n')})
    `;
    await this.prisma.$executeRaw`
      UPDATE "NotificationDelivery" d SET "status"='skipped',"error"='CHANNEL_NOT_ALLOWED'
      FROM "Notification" n
      WHERE n.id=d."notificationId" AND n."tenantId"=d."tenantId"
        AND d."tenantId"=${tenantId} AND d."notificationId"=${notificationId} AND d."channel"='PUSH' AND d."status"='created'
        AND EXISTS(SELECT 1 FROM "ContactNotificationOptOut" o
          WHERE o."tenantId"=d."tenantId" AND o."accountId"=${notificationAccountOwner('n')} AND o."channel"='PUSH')
    `;
    const rows = await this.prisma.$queryRaw<PushDeliveryRow[]>`
      SELECT
        d."id" AS "deliveryId", d."notificationId", d."tenantId", d."recipientKey",
        n."title", n."body", n."type", n."entityType", n."entityId",
        s."accountId", s."endpoint", s."p256dh", s."auth"
      FROM "NotificationDelivery" d
      INNER JOIN "Notification" n
        ON n."id" = d."notificationId" AND n."tenantId" = d."tenantId"
      INNER JOIN "WebPushSubscription" s
        ON s."endpoint" = d."recipientKey" AND s."accountId"=${notificationAccountOwner('n')}
      WHERE d."tenantId" = ${tenantId}
        AND d."notificationId" = ${notificationId}
        AND d."channel" = 'PUSH'
        AND d."status" = 'created'
        AND NOT EXISTS (
          SELECT 1 FROM "ContactNotificationOptOut" o
          WHERE o."tenantId" = d."tenantId" AND o."accountId" = s."accountId" AND o."channel" = 'PUSH'
        )
      ORDER BY d."createdAt" ASC, d."id" ASC
    `;

    let sent = 0;
    let failed = 0;
    const unreadByAccount = new Map<string, number>();
    for (const row of rows) {
      if (!unreadByAccount.has(row.accountId)) {
        unreadByAccount.set(row.accountId, await this.globalUnreadCount(row.accountId));
      }
      const payload = JSON.stringify({
        notificationId: row.notificationId,
        title: row.title,
        body: row.body,
        type: row.type,
        entityType: row.entityType,
        entityId: row.entityId,
        tag: row.notificationId,
        badgeCount: unreadByAccount.get(row.accountId) || 0,
        url: this.targetUrl(tenantId,row.type),
      });
      if (!await claimExternalDelivery(this.prisma, tenantId, row.deliveryId, 'PUSH')) continue;
      try {
        let current:Array<{endpoint:string;p256dh:string;auth:string;optedOut:boolean;sourceDeleted:boolean}>;
        try{
          current=await this.prisma.$queryRaw<Array<{endpoint:string;p256dh:string;auth:string;optedOut:boolean;sourceDeleted:boolean}>>`
            SELECT s.endpoint,s.p256dh,s.auth, EXISTS(SELECT 1 FROM "ContactNotificationOptOut" o
              WHERE o."tenantId"=d."tenantId" AND o."accountId"=s."accountId" AND o."channel"='PUSH') AS "optedOut", ${notificationSourceGone('n')} AS "sourceDeleted"
            FROM "NotificationDelivery" d JOIN "Notification" n ON n.id=d."notificationId" AND n."tenantId"=d."tenantId"
            JOIN "WebPushSubscription" s ON s.endpoint=d."recipientKey" AND s."accountId"=${notificationAccountOwner('n')}
            WHERE d.id=${row.deliveryId} AND d."tenantId"=${tenantId} AND d."channel"='PUSH' AND d."status"='processing'
          `;
        }catch(error){await releaseUnsentExternalClaim(this.prisma,tenantId,row.deliveryId,'PUSH');throw error;}
        if(!current.length){await skipExternalDelivery(this.prisma,tenantId,row.deliveryId,'PUSH','RECIPIENT_CHANGED');continue;}
        if(current[0].sourceDeleted){await skipExternalDelivery(this.prisma,tenantId,row.deliveryId,'PUSH','SOURCE_DELETED');continue;}
        if(current[0].optedOut){await skipExternalDelivery(this.prisma,tenantId,row.deliveryId,'PUSH','CHANNEL_NOT_ALLOWED');continue;}
        const subscription=current[0];
        try {
          await webpush.sendNotification({
            endpoint: subscription.endpoint,
            keys: { p256dh: subscription.p256dh, auth: subscription.auth },
          }, payload, { TTL: 86400, urgency: 'normal', timeout: 10_000 });
        } catch (error) {
          const statusCode = Number((error as { statusCode?: unknown })?.statusCode || 0);
          if (statusCode >= 400 && statusCode < 500) {
            if (await this.markFailed(tenantId, row.deliveryId, error)) failed += 1;
            if (statusCode === 404 || statusCode === 410) await this.removeEndpoint(row.endpoint,row.accountId,subscription);
          } else {
            await markExternalDeliveryUnknown(this.prisma, tenantId, row.deliveryId, 'PUSH');
          }
          continue;
        }
        // Do not transform a storage failure after acceptance into a failed send.
        if (await this.markSent(tenantId, row.deliveryId)) sent += 1;
      } catch (error) {
        this.logger.error(`Push delivery state for tenant ${tenantId}: ${error instanceof Error ? error.message : text(error)}`);
      }
    }
    return { sent, failed };
  }
}
