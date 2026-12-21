import { BadRequestException, ForbiddenException, Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import { PrismaService } from '../prisma.service';
import { NOTIFICATION_EVENT_CATALOG } from './notification-events';
import {
  decodeDeliveryCursor, deliveryReason, deliveryStatus, encodeDeliveryCursor, maskedDestination,
} from './notification-delivery-log-format';

type Query = { q?: unknown; channel?: unknown; status?: unknown; cursor?: unknown; limit?: unknown; sort?: unknown };
type Reason = 'EVENT_DISABLED' | 'ACCOUNT_REQUIRED' | 'CONTACT_REQUIRED' | 'PUSH_SUBSCRIPTION_REQUIRED' | 'CHANNEL_NOT_ALLOWED' | 'DELIVERY_UNAVAILABLE' | 'RECIPIENT_CHANGED';

type Row = {
  id: string;
  eventType: string;
  title: string;
  recipientName: string | null;
  phone: string | null;
  channel: string;
  address: string;
  status: string;
  createdAt: Date;
  scheduledAt: Date | null;
  sentAt: Date | null;
  deliveredAt: Date | null;
  readAt: Date | null;
  failedAt: Date | null;
  reasonCode: string | null;
  rawError: string | null;
};

const EVENT_LABEL = new Map(NOTIFICATION_EVENT_CATALOG.map((event) => [event.type, event.title]));
const EVENT_TYPES = [...EVENT_LABEL.keys()];
const STATUSES = new Set(['pending', 'processing', 'sent', 'delivered', 'read', 'failed', 'skipped', 'unknown']);
const asText = (value: unknown) => typeof value === 'string' ? value.trim() : '';

@Injectable()
export class NotificationDeliveryLogService {
  constructor(private readonly prisma: PrismaService) {}

  async recordSkipped(tenantId: string, input: { eventType: string; personKey?: string; channel?: string; reason: Reason; dedupKey?: string }) {
    if (!EVENT_LABEL.has(input.eventType)) return;
    const personKey = asText(input.personKey);
    await this.prisma.$executeRaw`
      INSERT INTO "NotificationDispatchAudit" ("id", "tenantId", "eventType", "personId", "channel", "reasonCode", "dedupKey")
      VALUES (${randomUUID()}, ${tenantId}, ${input.eventType},
        (SELECT "id" FROM "Person" WHERE "tenantId" = ${tenantId} AND "key" = ${personKey} AND ${personKey} <> ''),
        ${asText(input.channel)}, ${input.reason}, ${asText(input.dedupKey) || null})
      ON CONFLICT ("tenantId", "dedupKey") DO NOTHING
    `;
  }

  async list(tenantId: string, platformAccountId: string, query: Query) {
    // Resolve current membership, not only the role recorded at sign-in.
    const membership = await this.prisma.membership.findUnique({
      where: { tenantId_platformAccountId: { tenantId, platformAccountId } }, select: { role: true },
    });
    if (membership?.role !== 'OWNER') throw new ForbiddenException('Журнал отправки доступен владельцу');

    const rawCursor = asText(query.cursor);
    const cursor = decodeDeliveryCursor(rawCursor);
    if (rawCursor && !cursor) throw new BadRequestException('Неверная страница журнала');
    const sort = asText(query.sort);
    if (sort && sort !== 'newest' && sort !== 'oldest') throw new BadRequestException('Неизвестный порядок сортировки');
    const oldest = sort === 'oldest';
    const compare = oldest ? Prisma.sql`>` : Prisma.sql`<`;
    const direction = oldest ? Prisma.sql`ASC` : Prisma.sql`DESC`;
    const limit = Math.min(100, Math.max(1, Math.trunc(Number(query.limit) || 40)));
    const channel = asText(query.channel).toUpperCase().slice(0, 40);
    const status = asText(query.status).toLowerCase();
    if (status && !STATUSES.has(status)) throw new BadRequestException('Неизвестный статус уведомления');
    const q = asText(query.q).slice(0, 100).toLowerCase();
    const matchingTypes = [...EVENT_LABEL].filter(([, label]) => label.toLowerCase().includes(q)).map(([type]) => type);
    const cursorAt = cursor?.date || null;
    const cursorId = cursor?.id || '';

    const rows = await this.prisma.$queryRaw<Row[]>`
      WITH facts AS (
        SELECT 'd:' || d."id" AS "id", n."type" AS "eventType", n."title",
          person."recipientName", n."personPhone" AS phone, d."channel", d."recipientKey" AS address,
          lower(d."status") AS status, d."createdAt", NULL::timestamp AS "scheduledAt", d."sentAt",
          d."deliveredAt", d."readAt", d."failedAt", NULL::text AS "reasonCode", d."error" AS "rawError"
        FROM "NotificationDelivery" d
        JOIN "Notification" n ON n."id" = d."notificationId" AND n."tenantId" = d."tenantId"
        LEFT JOIN LATERAL (
          SELECT CASE WHEN COUNT(*) = 1 THEN MIN(trim(concat_ws(' ', p."data"->>'name', p."data"->>'surname'))) ELSE NULL END AS "recipientName"
          FROM "Person" p
          WHERE p."tenantId" = d."tenantId" AND n."personPhone" <> ''
            AND (p."data"->>'phone' IN (n."personPhone", '+' || n."personPhone")
              OR regexp_replace(p."data"->>'phone', '[^0-9]', '', 'g') = n."personPhone")
        ) person ON true
        WHERE d."tenantId" = ${tenantId} AND n."purpose" = 'SERVICE' AND n."type" = ANY(${EVENT_TYPES}::text[])
          AND (${cursorAt}::timestamp IS NULL OR (d."createdAt", 'd:' || d."id") ${compare} (${cursorAt}::timestamp, ${cursorId}))

        UNION ALL

        SELECT 'a:' || a."id", a."eventType", ''::text,
          trim(concat_ws(' ', p."data"->>'name', p."data"->>'surname')), p."data"->>'phone',
          a."channel", ''::text, 'skipped', a."createdAt", NULL::timestamp, NULL::timestamp,
          NULL::timestamp, NULL::timestamp, NULL::timestamp, a."reasonCode", NULL::text
        FROM "NotificationDispatchAudit" a
        LEFT JOIN "Person" p ON p."id" = a."personId" AND p."tenantId" = a."tenantId"
        WHERE a."tenantId" = ${tenantId}
          AND (${cursorAt}::timestamp IS NULL OR (a."createdAt", 'a:' || a."id") ${compare} (${cursorAt}::timestamp, ${cursorId}))

        UNION ALL

        SELECT 's:' || j."id", j."eventType", ''::text,
          coalesce(nullif(trim(concat_ws(' ', p."data"->>'name', p."data"->>'surname')), ''), j."recipientName",
            CASE WHEN j."audience" = 'OWNER' THEN 'Профессионалу' ELSE NULL END),
          coalesce(p."data"->>'phone', j."personPhone"), ''::text, ''::text,
          CASE WHEN j."status" = 'PROCESSED' THEN 'unknown' ELSE lower(j."status") END,
          j."createdAt", j."scheduledFor", NULL::timestamp, NULL::timestamp, NULL::timestamp,
          CASE WHEN j."status" = 'FAILED' THEN j."updatedAt" ELSE NULL END,
          j."lastError", j."lastError"
        FROM "NotificationDelayedEventOutbox" j
        LEFT JOIN "Person" p ON p."tenantId" = j."tenantId" AND p."key" = j."personKey"
        WHERE j."tenantId" = ${tenantId} AND j."notificationId" IS NULL
          AND (j."audience" = 'CLIENT' OR (j."audience" = 'OWNER' AND j."status" <> 'PROCESSED'))
          AND (${cursorAt}::timestamp IS NULL OR (j."createdAt", 's:' || j."id") ${compare} (${cursorAt}::timestamp, ${cursorId}))

        UNION ALL

        SELECT 'o:' || o."noticeId", n."type", n."title", 'Профессионалу', ''::text,
          'EMAIL', ''::text, lower(o."status"), o."createdAt", o."nextAttemptAt", o."sentAt",
          NULL::timestamp, NULL::timestamp, CASE WHEN o."status" = 'FAILED' THEN o."updatedAt" ELSE NULL END,
          NULL::text, o."lastError"
        FROM "ProfessionalServiceEmailOutbox" o
        JOIN "ProfessionalServiceNotice" n ON n."id" = o."noticeId"
        WHERE n."tenantId" = ${tenantId} AND n."platformAccountId" = ${platformAccountId}
          AND (${cursorAt}::timestamp IS NULL OR (o."createdAt", 'o:' || o."noticeId") ${compare} (${cursorAt}::timestamp, ${cursorId}))
      ), normalized AS (
        SELECT facts.*, CASE WHEN status IN ('created', 'retry') THEN 'pending'
          WHEN status IN ('pending', 'processing', 'sent', 'delivered', 'read', 'failed', 'skipped') THEN status
          ELSE 'unknown' END AS "displayStatus"
        FROM facts
      )
      SELECT * FROM normalized
      WHERE (${channel} = '' OR "channel" = ${channel}) AND (${status} = '' OR "displayStatus" = ${status})
        AND (${q} = '' OR strpos(lower(coalesce("recipientName", '')), ${q}) > 0
          OR strpos(lower("title"), ${q}) > 0 OR "eventType" = ANY(${matchingTypes}::text[])
          OR (length(${q}) >= 4 AND strpos(coalesce(phone, ''), ${q}) > 0))
      ORDER BY "createdAt" ${direction}, "id" ${direction} LIMIT ${limit + 1}
    `;
    const page = rows.slice(0, limit);
    const last = page.at(-1);
    return {
      items: page.map(row => {
        const status = deliveryStatus(row.status);
        return {
          id: row.id, eventType: row.eventType, eventLabel: EVENT_LABEL.get(row.eventType) || row.eventType,
          title: row.title || EVENT_LABEL.get(row.eventType) || 'Сервисное уведомление',
          recipientName: row.recipientName || (row.phone ? maskedDestination('PHONE', row.phone) : ''),
          channel: row.channel, destination: maskedDestination(row.channel, row.address), status,
          createdAt: row.createdAt, scheduledAt: row.scheduledAt, sentAt: row.sentAt, deliveredAt: row.deliveredAt,
          readAt: row.readAt, failedAt: row.failedAt,
          reason: deliveryReason(row.reasonCode || row.rawError, row.rawError, status),
        };
      }),
      nextCursor: rows.length > limit && last ? encodeDeliveryCursor(last.createdAt, last.id) : null,
    };
  }
}
