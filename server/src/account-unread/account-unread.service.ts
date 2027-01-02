import { supportUnreadForAccount } from '../platform-support/support-scope';
import {communicationCanRead} from '../communication/communication-account-owner';
import { notificationAccountOwner, accountAppointmentNoticeScope } from '../notification/notification-account-owner';
import { BadRequestException, ForbiddenException, Injectable } from '@nestjs/common';
import { PrismaService } from '../prisma.service';

type UnreadRow = {
  tenantId: string;
  unreadCount: number | bigint | string;
};

type ServiceUnseenRow = {
  notificationId: string;
  tenantId: string;
  type: string;
  entityType: string;
  entityId: string;
  createdAt: Date;
  date: string | null;
};

const SERVICE_UNSEEN_ROLLOUT_AT = new Date('2026-10-29T17:20:31.000Z');

function countValue(value: number | bigint | string | undefined) {
  const count = Number(value || 0);
  return Number.isFinite(count) ? Math.max(0, Math.trunc(count)) : 0;
}

function text(value: unknown) {
  return String(value ?? '').trim();
}

function objectValue(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown> : {};
}

// Use only the actor's public profile name and receipt role. Internal audit IDs
// and booking contact details never leave this Account projection.
function receiptActor(value: unknown, accountId = '') {
  const actor = objectValue(value);
  const role = text(actor.role || actor.kind || actor.type).toLowerCase();
  if (['admin', 'administrator'].includes(role)) return 'administrator';
  if (['professional', 'profile', 'owner'].includes(role)) return 'professional';
  if (['staff', 'employee', 'member'].includes(role)) return 'staff';
  if (['account', 'user', 'client', 'customer'].includes(role)) {
    const author = text(actor.accountId);
    return author && accountId && author === accountId ? 'self' : author ? 'account' : '';
  }
  if (role === 'booking') return 'online';
  if (text(actor.type) === 'system') return 'system';
  return '';
}

@Injectable()
export class AccountUnreadService {
  constructor(private readonly prisma: PrismaService) {}

  async summary(accountId: string) {
    await this.prisma.$executeRaw`
      UPDATE "CommunicationMessage" m
      SET "status" = 'delivered',
          "deliveredAt" = COALESCE(m."deliveredAt", CURRENT_TIMESTAMP)
      FROM "AccountTenantLink" l
      WHERE l."accountId"=${accountId} AND l."tenantId"=m."tenantId"
        AND ${communicationCanRead('m',accountId)}
        AND m."direction" = 'outbound'
        AND m."purpose" = 'DIRECT'
        AND m."channel" IN ('IN_APP','PUSH') AND m."conversationId" IS NOT NULL AND m."deletedAt" IS NULL
        AND m."readAt" IS NULL
        AND m."failedAt" IS NULL
        AND m."status" <> 'failed'
        AND m."deliveredAt" IS NULL
    `;

    const chatRows = await this.prisma.$queryRaw<UnreadRow[]>`
      SELECT m."tenantId", COUNT(*)::int AS "unreadCount"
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
      GROUP BY m."tenantId"
    `;

    const byTenant = chatRows
      .map((row) => ({
        tenantId: String(row.tenantId || '').trim(),
        unreadCount: countValue(row.unreadCount),
      }))
      .filter((row) => Boolean(row.tenantId))
      .sort((left, right) => left.tenantId.localeCompare(right.tenantId));

    const supportRows=await this.prisma.$queryRaw<Array<{count:number}>>`SELECT ${supportUnreadForAccount(accountId)}::int AS count`;
    const supportUnreadCount=countValue(supportRows[0]?.count);
    return {
      total: byTenant.reduce((sum, row) => sum + row.unreadCount, 0)+supportUnreadCount,
      byTenant,
      supportUnreadCount,
    };
  }

  async serviceUnseen(accountId: string) {
    const rows = await this.prisma.$queryRaw<ServiceUnseenRow[]>`
      SELECT
        n."id" AS "notificationId",
        n."tenantId",
        n."type",
        n."entityType",
        n."entityId",
        n."createdAt",
        COALESCE(p."date", NULLIF(r."data"->>'date', '')) AS "date"
      FROM "Notification" n
      INNER JOIN "NotificationDelivery" d
        ON d."notificationId" = n."id"
       AND d."tenantId" = n."tenantId"
       AND d."channel" = 'IN_APP'
      LEFT JOIN "BusinessRecord" r
        ON r."tenantId" = n."tenantId"
       AND r."recordId" = n."entityId" AND n."entityType"='record'
      LEFT JOIN "PreliminaryBooking" p
        ON p."tenantId"=n."tenantId" AND p.id=n."entityId" AND n."entityType"='preliminary-booking'
      WHERE ${notificationAccountOwner('n')} = ${accountId}
        AND n."purpose" = 'SERVICE'
        AND ${accountAppointmentNoticeScope(accountId)}
        AND n."createdAt" >= ${SERVICE_UNSEEN_ROLLOUT_AT}
        AND d."readAt" IS NULL
      ORDER BY n."createdAt" DESC, n."id" DESC
    `;
    const items = rows.map((row) => ({
      id: row.notificationId,
      tenantId: text(row.tenantId),
      type: text(row.type),
      entityType: text(row.entityType),
      entityId: text(row.entityId),
      recordIds: row.entityType==='record'?[text(row.entityId)].filter(Boolean):[],
      date: text(row.date),
      createdAt: row.createdAt,
    }));
    return { total: items.length, items };
  }


  async personalReminders(accountId: string) {
    const [items, totals] = await Promise.all([
      this.prisma.$queryRaw<Array<{
        id: string; entityType: string; entityId: string; tenantId: string | null; title: string; body: string;
        occurrenceAt: Date; scheduledFor: Date; readAt: Date | null; createdAt: Date;
      }>>`
        SELECT "id", "entityType", "entityId", NULLIF("tenantId", '') AS "tenantId", "title", "body", "occurrenceAt", "scheduledFor", "readAt", "createdAt"
        FROM "AccountPersonalReminderDelivery"
        WHERE "accountId" = ${accountId}
        ORDER BY "createdAt" DESC, "id" DESC LIMIT 100
      `,
      this.prisma.$queryRaw<Array<{ total: number }>>`
        SELECT COUNT(*)::int AS "total"
        FROM "AccountPersonalReminderDelivery"
        WHERE "accountId" = ${accountId} AND "readAt" IS NULL
      `,
    ]);
    return { items, unreadCount: totals[0]?.total || 0 };
  }

  async markPersonalRemindersSeen(accountId: string, value: unknown) {
    const ids = [...new Set((Array.isArray(value) ? value : []).map(text)
      .filter(id => /^[a-f0-9-]{36}$/i.test(id)))].slice(0, 100);
    if (!ids.length) return { ok: true };
    await this.prisma.$executeRaw`
      UPDATE "AccountPersonalReminderDelivery"
      SET "readAt" = CURRENT_TIMESTAMP
      WHERE "accountId" = ${accountId} AND "id" = ANY(${ids}::text[]) AND "readAt" IS NULL
    `;
    return { ok: true };
  }

  async journalHiddenRecords(accountId: string) {
    const items = await this.prisma.accountJournalHiddenRecord.findMany({
      where: { accountId },
      select: { tenantId: true, recordId: true },
    });
    return { items };
  }

  async hideJournalRecord(accountId: string, tenantIdValue: unknown, recordIdValue: unknown) {
    const tenantId = text(tenantIdValue);
    const recordId = text(recordIdValue);
    if (!tenantId || !recordId || tenantId.length > 128 || recordId.length > 128) {
      throw new BadRequestException('Не указана запись');
    }
    const link = await this.prisma.accountTenantLink.findUnique({
      where: { accountId_tenantId: { accountId, tenantId } },
      select: { id: true },
    });
    if (!link) throw new ForbiddenException('Запись недоступна');
    await this.prisma.accountJournalHiddenRecord.upsert({
      where: { accountId_tenantId_recordId: { accountId, tenantId, recordId } },
      create: { accountId, tenantId, recordId },
      update: {},
    });
    return { hidden: true, tenantId, recordId };
  }

  async deletedRecordHistory(accountId: string) {
    const rows = await this.prisma.$queryRaw<Array<{
      notificationId: string;
      tenantId: string;
      recordId: string;
      title: string;
      body: string;
      createdAt: Date;
      readAt: Date | null;
      recordSnapshot: unknown;
      deletedAt: Date | null;
      deletionActor: unknown;
      creatorName: string | null;
      deleterName: string | null;
    }>>`
      SELECT
        n."id" AS "notificationId",
        n."tenantId",
        n."entityId" AS "recordId",
        n."title",
        n."body",
        n."createdAt",
        d."readAt",
        s."data" AS "recordSnapshot",
        s."deletedAt",
        s."deletionActor",
        NULLIF(TRIM(concat_ws(' ', creator."name", creator."surname")), '') AS "creatorName",
        NULLIF(TRIM(concat_ws(' ', deleter."name", deleter."surname")), '') AS "deleterName"
      FROM "Notification" n
      INNER JOIN "NotificationDelivery" d
        ON d."notificationId" = n."id"
       AND d."tenantId" = n."tenantId"
       AND d."channel" = 'IN_APP'
      LEFT JOIN LATERAL (
        SELECT
          h."data"->'deleted' AS "data",
          h."data"->'actor' AS "deletionActor",
          CASE WHEN h."data" ? 'actor' THEN h."occurredAt" ELSE NULL END AS "deletedAt"
        FROM "BusinessHistoryEvent" h
        WHERE h."tenantId" = n."tenantId"
          AND h."recordId" = n."entityId"
          AND h."entityType" = 'record'
          AND h."eventType" = 'delete'
          AND h."recordedAt" <= n."createdAt"
        ORDER BY h."recordedAt" DESC, h."id" DESC
        LIMIT 1
      ) s ON TRUE
      LEFT JOIN LATERAL (
        SELECT p."name", p."surname"
        FROM "Profile" p
        WHERE p."tenantId" = n."tenantId"
          AND (
            p."id" = NULLIF(s."data" #>> '{createdBy,profileId}', '')
            OR p."platformAccountId" = COALESCE(
              NULLIF(s."data" #>> '{createdBy,platformAccountId}', ''),
              NULLIF(s."data" #>> '{createdBy,accountId}', '')
            )
          )
        ORDER BY (p."id" = NULLIF(s."data" #>> '{createdBy,profileId}', '')) DESC NULLS LAST
        LIMIT 1
      ) creator ON TRUE
      LEFT JOIN "Profile" deleter
        ON deleter."tenantId" = n."tenantId"
       AND deleter."platformAccountId" = NULLIF(s."deletionActor"->>'platformAccountId', '')
      INNER JOIN "AccountTenantLink" l
        ON l."accountId" = ${accountId}
       AND l."tenantId" = n."tenantId"
      WHERE ${notificationAccountOwner('n')} = ${accountId}
        AND n."purpose" = 'SERVICE'
        AND n."type" = 'booking.deleted'
        AND n."entityType" = 'record'
        AND n."entityId" <> ''
      ORDER BY n."createdAt" DESC, n."id" DESC
      LIMIT 250
    `;
    return {
      items: rows.map((row) => {
        const body = text(row.body);
        const snapshot = objectValue(row.recordSnapshot);
        const procedures = (Array.isArray(snapshot.procedures) ? snapshot.procedures : [])
          .map((value) => {
            const procedure = objectValue(value);
            return {
              id: text(procedure.id),
              name: text(procedure.name),
              duration: Math.max(0, Number(procedure.duration) || 0),
            };
          })
          .filter((procedure) => Boolean(procedure.name));
        return {
          id: text(row.notificationId),
          tenantId: text(row.tenantId),
          recordId: text(row.recordId),
          title: text(row.title),
          body,
          date: text(snapshot.date).slice(0, 10) || body.match(/\b\d{4}-\d{2}-\d{2}\b/)?.[0] || '',
          from: text(snapshot.from) || body.match(/\b\d{1,2}:\d{2}\b/)?.[0] || '',
          to: text(snapshot.to),
          workplaceId: text(snapshot.workplaceId),
          procedures,
          createdAt: text(snapshot.createdAt) || null,
          historicalCreatedDate: text(snapshot.historicalCreatedDate),
          historicalCreatedTime: text(snapshot.historicalCreatedTime),
          createdBy: {
            type: receiptActor(snapshot.createdBy, accountId) || (row.creatorName || text(snapshot.source) === 'journal' ? 'professional' : ''),
            displayName: ['professional', 'administrator', 'staff', ''].includes(receiptActor(snapshot.createdBy, accountId))
              ? row.creatorName : null,
          },
          deletedAt: row.deletedAt,
          deletedBy: { type: receiptActor(row.deletionActor), displayName: row.deleterName },
          removedAt: row.createdAt,
          read: Boolean(row.readAt),
        };
      }),
    };
  }

  async markPreliminaryNoticesSeen(accountId:string, notificationIdsValue:unknown, tenantIdValue:unknown) {
    const tenantId=text(tenantIdValue);
    if(!tenantId||tenantId.length>128)throw new BadRequestException('Не указано рабочее пространство');
    const ids=[...new Set((Array.isArray(notificationIdsValue)?notificationIdsValue:[]).map(text).filter(id=>id&&id.length<=256))].slice(0,100);
    if(!ids.length)return {tenantId,notificationIds:[],seen:0};
    // Exact account, tenant and notice ID. This is the existing service-unseen
    // acknowledgement, without overloading Record IDs with preliminary IDs.
    const rows=await this.prisma.$queryRaw<Array<{notificationId:string}>>`
      UPDATE "NotificationDelivery" d
      SET "status"='read',"readAt"=COALESCE(d."readAt",CURRENT_TIMESTAMP)
      FROM "Notification" n
      WHERE d."notificationId"=n.id AND d."tenantId"=n."tenantId" AND d."channel"='IN_APP'
        AND n."tenantId"=${tenantId} AND n.id=ANY(${ids}::text[])
        AND n."purpose"='SERVICE' AND n."entityType"='preliminary-booking'
        AND n."type" IN ('booking.preliminary-created','booking.preliminary-dates-opened')
        AND ${notificationAccountOwner('n')}=${accountId}
      RETURNING d."notificationId"
    `;
    return {tenantId,notificationIds:rows.map(row=>row.notificationId),seen:rows.length};
  }

  async markServiceRecordsSeen(accountId: string, recordIdsValue: unknown, tenantIdValue: unknown = '') {
    const tenantId = text(tenantIdValue);
    if (tenantId.length > 128) throw new BadRequestException('Не указано рабочее пространство');
    if (tenantId && !(await this.prisma.accountTenantLink.findUnique({
      where: { accountId_tenantId: { accountId, tenantId } }, select: { id: true },
    }))) throw new ForbiddenException('Рабочее пространство недоступно');
    const recordIds = [...new Set((Array.isArray(recordIdsValue) ? recordIdsValue : [])
      .map((value) => text(value))
      .filter(Boolean))].slice(0, 100);
    let updated = 0;
    for (const recordId of recordIds) {
      updated += await this.prisma.$executeRaw`
        UPDATE "NotificationDelivery" d
        SET "status" = 'read',
            "readAt" = COALESCE(d."readAt", CURRENT_TIMESTAMP)
        FROM "Notification" n, "AccountTenantLink" l
        WHERE d."notificationId" = n."id"
          AND d."tenantId" = n."tenantId"
          AND d."channel" = 'IN_APP'
          AND d."readAt" IS NULL
          AND n."purpose" = 'SERVICE'
          AND n."entityType" = 'record'
          AND n."entityId" = ${recordId}
          AND (${tenantId} = '' OR n."tenantId" = ${tenantId})
          -- Older clients send only recordId. A tenant-local ID can appear
          -- in another linked professional's notices; never acknowledge
          -- an ambiguous ID, even if a notice in one tenant is already read.
          AND (${tenantId} <> '' OR NOT EXISTS (
            SELECT 1
            FROM "Notification" other
            JOIN "NotificationDelivery" otherDelivery
              ON otherDelivery."notificationId" = other."id"
             AND otherDelivery."tenantId" = other."tenantId"
             AND otherDelivery."channel" = 'IN_APP'
            JOIN "AccountTenantLink" otherLink
              ON otherLink."accountId" = ${accountId}
             AND otherLink."tenantId" = other."tenantId"
            WHERE ${notificationAccountOwner('other')} = ${accountId}
              AND other."purpose" = 'SERVICE'
              AND other."entityType" = 'record'
              AND other."entityId" = ${recordId}
              AND other."tenantId" <> n."tenantId"
              AND other."createdAt" >= ${SERVICE_UNSEEN_ROLLOUT_AT}
          ))
          AND (${tenantId} <> '' OR NOT EXISTS (
            SELECT 1 FROM "BusinessRecord" otherRecord
            JOIN "AccountTenantLink" otherLink
              ON otherLink."accountId" = ${accountId}
             AND otherLink."tenantId" = otherRecord."tenantId"
            WHERE otherRecord."recordId" = ${recordId}
              AND otherRecord."tenantId" <> n."tenantId"
          ))
          AND n."createdAt" >= ${SERVICE_UNSEEN_ROLLOUT_AT}
          AND l."accountId" = ${accountId}
          AND l."tenantId" = n."tenantId"
          AND ${notificationAccountOwner('n')} = ${accountId}
      `;
    }
    return { seen: updated, ...(tenantId ? { tenantId } : {}), recordIds };
  }
}
