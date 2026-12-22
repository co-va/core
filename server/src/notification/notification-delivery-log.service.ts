import { notificationAccountOwner } from './notification-account-owner';
import { BadRequestException, ForbiddenException, Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import { PrismaService } from '../prisma.service';
import { NOTIFICATION_EVENT_CATALOG } from './notification-events';
import {
  decodeDeliveryCursor, deliveryReason, deliveryStatus, encodeDeliveryCursor, maskedDestination,
} from './notification-delivery-log-format';

type Query = { q?: unknown; channel?: unknown; status?: unknown; cursor?: unknown; limit?: unknown; sort?: unknown; client?: unknown; eventType?: unknown; dateFrom?: unknown; dateTo?: unknown };
type Reason = 'EVENT_DISABLED' | 'ACCOUNT_REQUIRED' | 'CONTACT_REQUIRED' | 'PUSH_SUBSCRIPTION_REQUIRED' | 'CHANNEL_NOT_ALLOWED' | 'DELIVERY_UNAVAILABLE' | 'RECIPIENT_CHANGED';

type Row = {
  id: string;
  attemptId: string;
  attemptCreatedAt: Date | string;
  eventType: string;
  title: string;
  recipientName: string | null;
  recipientCode: string | null;
  phone: string | null;
  channel: string;
  address: string;
  status: string;
  createdAt: Date | string;
  scheduledAt: Date | string | null;
  sentAt: Date | string | null;
  deliveredAt: Date | string | null;
  readAt: Date | string | null;
  failedAt: Date | string | null;
  reasonCode: string | null;
  rawError: string | null;
};

type GroupRow = { id: string; createdAt: Date; attempts: Row[] };

const EVENT_LABEL = new Map(NOTIFICATION_EVENT_CATALOG.map((event) => [event.type, event.title]));
const EVENT_TYPES = [...EVENT_LABEL.keys()];
const STATUSES = new Set(['pending', 'processing', 'sent', 'delivered', 'read', 'failed', 'skipped', 'unknown']);
const asText = (value: unknown) => typeof value === 'string' ? value.trim() : '';
// PostgreSQL JSON timestamps from timestamp-without-timezone columns are UTC,
// unlike normal Date columns returned by the Prisma driver.
function utcDate(value: Date | string | null | undefined): Date | null {
  if (!value) return null;
  const normalized=typeof value==='string' && !/(?:Z|[+-]\d\d:\d\d)$/i.test(value) ? value+'Z' : value;
  const date=new Date(normalized);
  return Number.isNaN(date.getTime()) ? null : date;
}
function filterDate(value: unknown): Date | null {
  const raw=asText(value);
  if (!raw) return null;
  const date=new Date(raw);
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/.test(raw) || Number.isNaN(date.getTime())) {
    throw new BadRequestException('Неверная дата журнала');
  }
  return date;
}
function latestDate(values: Array<Date|null>): Date | null {
  const valid=values.filter((value):value is Date=>Boolean(value));
  return valid.length ? new Date(Math.max(...valid.map(value=>value.getTime()))) : null;
}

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
    const searchPhone = /^[+\d\s().-]+$/.test(q) ? q.replace(/\D/g, '') : '';
    const matchingTypes = [...EVENT_LABEL].filter(([, label]) => label.toLowerCase().includes(q)).map(([type]) => type);
    const client = asText(query.client).slice(0,100).toLowerCase();
    const clientPhone = /^[+\d\s().-]+$/.test(client) ? client.replace(/\D/g,'') : '';
    const eventType = asText(query.eventType).slice(0,100);
    const dateFrom = filterDate(query.dateFrom);
    const dateTo = filterDate(query.dateTo);
    if(dateFrom && dateTo && dateFrom >= dateTo) throw new BadRequestException('Неверный период журнала');
    const cursorAt = cursor?.date || null;
    const cursorId = cursor?.id || '';

    const rows = await this.prisma.$queryRaw<GroupRow[]>`
      WITH facts AS (
        SELECT 'n:' || n."id" AS "id", 'd:' || d."id" AS "attemptId", d."createdAt" AS "attemptCreatedAt", n."type" AS "eventType", n."title",
          person."recipientName", person."recipientCode", n."personPhone" AS phone, d."channel", d."recipientKey" AS address,
          CASE WHEN d."status"='processing' AND d."processingAt" < CURRENT_TIMESTAMP - INTERVAL '2 minutes'
            THEN 'unknown' ELSE lower(d."status") END AS status, n."createdAt", (SELECT min(j."scheduledFor") FROM "NotificationDelayedEventOutbox" j WHERE j."tenantId"=n."tenantId" AND j."notificationId"=n."id") AS "scheduledAt", d."sentAt",
          d."deliveredAt", d."readAt", d."failedAt", NULL::text AS "reasonCode",
          CASE WHEN d."status"='processing' AND d."processingAt" < CURRENT_TIMESTAMP - INTERVAL '2 minutes'
            THEN 'DELIVERY_RESULT_UNCONFIRMED' ELSE d."error" END AS "rawError"
        FROM "NotificationDelivery" d
        JOIN "Notification" n ON n."id" = d."notificationId" AND n."tenantId" = d."tenantId"
        LEFT JOIN LATERAL (
          WITH recipient_account AS (SELECT ${notificationAccountOwner('n')} AS id), verified AS (
            SELECT nullif(trim(concat_ws(' ', p."data"->>'name', p."data"->>'surname')), '') AS name,
              n."uei" AS code
            FROM "UeiState" u
            JOIN "Person" p ON p."tenantId" = u."tenantId"
              AND p."key" = u."data"->'entities'->n."uei"->'owner'->>'id'
            WHERE u."tenantId" = d."tenantId" AND n."uei" NOT IN ('', '0000')
              AND u."data"->'entities'->n."uei"->'owner'->>'type' = 'person'
              AND u."data"->'relations'->>('person:' || p."key") = n."uei"
              AND (u."data"->'entities'->n."uei"->'members') ? ('person:' || p."key")
              AND ((SELECT id FROM recipient_account) IS NULL OR EXISTS(
                SELECT 1 FROM "Person" member
                WHERE member."tenantId"=p."tenantId" AND
                  (u."data"->'entities'->n."uei"->'members') ? ('person:'||member."key")
                  AND u."data"->'relations'->>('person:'||member."key")=n."uei"
                  AND (member."data"->>'accountId'=(SELECT id FROM recipient_account)
                    OR (member."data"->'accounts') ? (SELECT id FROM recipient_account))
              ))
          ), account_matches AS (
            SELECT nullif(trim(concat_ws(' ', p."data"->>'name', p."data"->>'surname')), '') AS name,
              u."data"->'relations'->>('person:'||p."key") AS code
            FROM "Person" p LEFT JOIN "UeiState" u ON u."tenantId"=p."tenantId"
            WHERE p."tenantId"=d."tenantId" AND (SELECT id FROM recipient_account) IS NOT NULL
              AND (p."data"->>'accountId'=(SELECT id FROM recipient_account)
                OR (p."data"->'accounts') ? (SELECT id FROM recipient_account))
          ), phone_matches AS (
            SELECT nullif(trim(concat_ws(' ', p."data"->>'name', p."data"->>'surname')), '') AS name,
              u."data"->'relations'->>('person:' || p."key") AS code
            FROM "Person" p
            LEFT JOIN "UeiState" u ON u."tenantId" = p."tenantId"
            WHERE p."tenantId" = d."tenantId" AND length(n."personPhone") >= 10
              AND (SELECT id FROM recipient_account) IS NULL
              AND NOT EXISTS (SELECT 1 FROM "AccountContact" c WHERE c."type"='PHONE' AND c."isPrimary"
                AND c."value"=n."personPhone" AND (c."createdAt">n."createdAt" OR c."updatedAt">n."createdAt"))
              AND (n."uei" IN ('', '0000') OR coalesce(u."data"->'relations'->>('person:' || p."key"), '') IN ('', '0000', n."uei"))
              AND EXISTS (
                SELECT 1
                FROM (
                  SELECT regexp_replace(coalesce(p."data"->>'phone', ''), '[^0-9]', '', 'g') AS digits
                  UNION ALL
                  SELECT regexp_replace(value, '[^0-9]', '', 'g')
                  FROM jsonb_array_elements_text(CASE WHEN jsonb_typeof(p."data"->'phones') = 'array'
                    THEN p."data"->'phones' ELSE '[]'::jsonb END)
                ) phones
                WHERE CASE WHEN length(digits) = 10 THEN '7' || digits
                  WHEN length(digits) = 11 AND left(digits, 1) = '8' THEN '7' || substring(digits, 2)
                  ELSE digits END = n."personPhone"
              )
          )
          SELECT name AS "recipientName", code AS "recipientCode" FROM verified
          UNION ALL
          SELECT name, code FROM account_matches
          WHERE NOT EXISTS (SELECT 1 FROM verified) AND (SELECT COUNT(*) FROM account_matches)=1
          UNION ALL
          SELECT name, code FROM phone_matches
          WHERE NOT EXISTS (SELECT 1 FROM verified) AND NOT EXISTS(SELECT 1 FROM account_matches)
            AND (SELECT COUNT(*) FROM phone_matches) = 1
        ) person ON true
        WHERE d."tenantId" = ${tenantId} AND n."purpose" = 'SERVICE' AND n."type" = ANY(${EVENT_TYPES}::text[])
          AND (${cursorAt}::timestamp IS NULL OR (n."createdAt", 'n:' || n."id") ${compare} (${cursorAt}::timestamp, ${cursorId}))

        UNION ALL

        SELECT 'a:' || a."id", 'a:' || a."id", a."createdAt", a."eventType", ''::text,
          trim(concat_ws(' ', p."data"->>'name', p."data"->>'surname')),
          u."data"->'relations'->>('person:' || p."key"), coalesce(p."data"->'phones'->>0, p."data"->>'phone'),
          a."channel", ''::text, 'skipped', a."createdAt", NULL::timestamp, NULL::timestamp,
          NULL::timestamp, NULL::timestamp, NULL::timestamp, a."reasonCode", NULL::text
        FROM "NotificationDispatchAudit" a
        LEFT JOIN "Person" p ON p."id" = a."personId" AND p."tenantId" = a."tenantId"
        LEFT JOIN "UeiState" u ON u."tenantId" = p."tenantId"
        WHERE a."tenantId" = ${tenantId}
          AND (${cursorAt}::timestamp IS NULL OR (a."createdAt", 'a:' || a."id") ${compare} (${cursorAt}::timestamp, ${cursorId}))

        UNION ALL

        SELECT 's:' || j."id", 's:' || j."id", j."createdAt", j."eventType", ''::text,
          coalesce(nullif(trim(concat_ws(' ', p."data"->>'name', p."data"->>'surname')), ''), j."recipientName",
            CASE WHEN j."audience" = 'OWNER' THEN 'Профессионалу' ELSE NULL END),
          u."data"->'relations'->>('person:' || p."key"), coalesce(p."data"->'phones'->>0, p."data"->>'phone', j."personPhone"), ''::text, ''::text,
          CASE WHEN j."status" = 'PROCESSED' THEN 'unknown' ELSE lower(j."status") END,
          j."createdAt", j."scheduledFor", NULL::timestamp, NULL::timestamp, NULL::timestamp,
          CASE WHEN j."status" = 'FAILED' THEN j."updatedAt" ELSE NULL END,
          j."lastError", j."lastError"
        FROM "NotificationDelayedEventOutbox" j
        LEFT JOIN "Person" p ON p."tenantId" = j."tenantId" AND p."key" = j."personKey"
        LEFT JOIN "UeiState" u ON u."tenantId" = p."tenantId"
        WHERE j."tenantId" = ${tenantId} AND j."notificationId" IS NULL
          AND (j."audience" = 'CLIENT' OR (j."audience" = 'OWNER' AND j."status" <> 'PROCESSED'))
          AND (${cursorAt}::timestamp IS NULL OR (j."createdAt", 's:' || j."id") ${compare} (${cursorAt}::timestamp, ${cursorId}))

        UNION ALL

        SELECT 'o:' || o."noticeId", 'o:' || o."noticeId", o."createdAt", n."type", n."title", 'Профессионалу', NULL::text, ''::text,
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
      , page_ids AS (
        SELECT "id", "createdAt"
        FROM normalized
        WHERE (${eventType} = '' OR "eventType" = ${eventType})
        AND (${dateFrom}::timestamp IS NULL OR "createdAt" >= ${dateFrom}::timestamp)
        AND (${dateTo}::timestamp IS NULL OR "createdAt" < ${dateTo}::timestamp)
        AND (${client} = '' OR "id" IN (
          SELECT "id" FROM normalized
          WHERE strpos(lower(trim(concat_ws(' ', "recipientCode", "recipientName"))), ${client}) > 0
            OR ("channel" = 'EMAIL' AND strpos(lower(coalesce(address,'')), ${client}) > 0)
            OR (length(${clientPhone}) >= 4 AND strpos(regexp_replace(coalesce(phone, ''), '[^0-9]', '', 'g'), ${clientPhone}) > 0)
        ))
        AND (${channel} = '' OR "channel" = ${channel}) AND (${status} = '' OR "displayStatus" = ${status})
        AND (${q} = '' OR "id" IN (
          SELECT "id" FROM normalized
          WHERE strpos(lower(coalesce("recipientName", '')), ${q}) > 0
          OR strpos(lower(coalesce("recipientCode", '')), ${q}) > 0
          OR ("channel" = 'EMAIL' AND strpos(lower(coalesce(address,'')), ${q}) > 0)
          OR strpos(lower("title"), ${q}) > 0 OR "eventType" = ANY(${matchingTypes}::text[])
          OR (length(${searchPhone}) >= 4 AND strpos(regexp_replace(coalesce(phone, ''), '[^0-9]', '', 'g'), ${searchPhone}) > 0)))
        GROUP BY "id", "createdAt"
        ORDER BY "createdAt" ${direction}, "id" ${direction}
        LIMIT ${limit + 1}
      )
      SELECT p."id", p."createdAt",
        jsonb_agg(to_jsonb(n) ORDER BY n."attemptCreatedAt", n."attemptId") AS attempts
      FROM page_ids p
      JOIN normalized n ON n."id" = p."id" AND n."createdAt" = p."createdAt"
      GROUP BY p."id", p."createdAt"
      ORDER BY p."createdAt" ${direction}, p."id" ${direction}
    `;
    const page = rows.slice(0, limit);
    const last = page.at(-1);
    return {
      items: page.map(group => {
        const first=group.attempts[0];
        const attempts=group.attempts.map(row=>{
          const status=deliveryStatus(row.status);
          const address=asText(row.address);
          const phone=asText(row.phone).replace(/[^0-9]/g, '');
          const canonicalPhone=phone.length===10 ? '7'+phone : phone.length===11 && phone.startsWith('8') ? '7'+phone.slice(1) : phone;
          const actualPhone=/^\d{10,15}$/.test(canonicalPhone) ? '+'+canonicalPhone : '';
          const recipientContact=row.channel==='EMAIL' && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(address)
            ? address : row.channel==='SMS' && /^\+?\d{10,15}$/.test(address) ? address : actualPhone;
          return {
            id:row.attemptId,channel:row.channel,destination:maskedDestination(row.channel,row.address),recipientContact,status,
            createdAt:utcDate(row.attemptCreatedAt),scheduledAt:utcDate(row.scheduledAt),sentAt:utcDate(row.sentAt),
            deliveredAt:utcDate(row.deliveredAt),readAt:utcDate(row.readAt),failedAt:utcDate(row.failedAt),
            reason:deliveryReason(row.reasonCode || row.rawError,row.rawError,status),
          };
        });
        // In-app delivery records are independent of external channels. They must not
        // conceal a mail/push/Telegram failure in the overall delivery state.
        const external=attempts.filter(a=>a.channel && a.channel!=='IN_APP');
        const relevant=external.length ? external : attempts;
        const statuses=[...new Set(relevant.map(a=>a.status))];
        const status=statuses.length===1 ? statuses[0]
          : statuses.every(x=>['read','delivered'].includes(x)) ? 'delivered'
          : statuses.every(x=>['read','delivered','sent'].includes(x)) ? 'sent' : 'mixed';
        const statusAt=latestDate(relevant.map(a=>a.status==='read'?a.readAt:a.status==='delivered'?a.deliveredAt:a.status==='sent'?a.sentAt:a.status==='failed'?a.failedAt:a.status==='pending'?a.scheduledAt||a.createdAt:a.createdAt));
        const preferred=attempts.find(a=>a.channel==='EMAIL' && a.recipientContact.includes('@')) || relevant[0] || attempts[0];
        const reasons=[...new Set(attempts.map(a=>a.reason).filter(Boolean))];
        return {
          id:group.id,eventType:first.eventType,eventLabel:EVENT_LABEL.get(first.eventType)||first.eventType,
          title:first.title || EVENT_LABEL.get(first.eventType) || 'Сервисное уведомление',
          recipientName:first.recipientName || (first.phone ? maskedDestination('PHONE',first.phone) : ''),
          recipientPhone:first.phone ? maskedDestination('PHONE',first.phone) : '',
          recipientResolved:Boolean(first.recipientName?.trim()),
          recipientCode:first.recipientCode && first.recipientCode!=='0000' ? first.recipientCode : '',
          recipientContact:preferred.recipientContact,
          channel:preferred.channel,channels:[...new Set(attempts.map(a=>a.channel).filter(Boolean))],
          destination:preferred.destination,status,statusAt,createdAt:group.createdAt,
          scheduledAt:latestDate(relevant.map(a=>a.scheduledAt)),sentAt:latestDate(relevant.map(a=>a.sentAt)),
          deliveredAt:latestDate(relevant.map(a=>a.deliveredAt)),readAt:latestDate(relevant.map(a=>a.readAt)),
          failedAt:latestDate(relevant.map(a=>a.failedAt)),reason:reasons.join('; '),deliveries:attempts,
        };
      }),
      eventOptions: NOTIFICATION_EVENT_CATALOG.map(event=>({value:event.type,label:event.title})),
      nextCursor: rows.length > limit && last ? encodeDeliveryCursor(last.createdAt, last.id) : null,
    };
  }
}
