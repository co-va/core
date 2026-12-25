import { BadRequestException, Injectable } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { PrismaService } from '../prisma.service';
import { markLegacyThreadRead } from './messenger-read';
import { notificationAccountOwner } from '../notification/notification-account-owner';

type CommunicationHistoryRow = {
  id: string; tenantId: string; personPhone: string; uei: string; direction: string; kind: string; purpose: string | null; channel: string; body: string;
  attachments: unknown; externalMessageId: string; externalThreadId: string; status: string; createdAt: Date; sentAt: Date | null;
  deliveredAt: Date | null; readAt: Date | null; failedAt: Date | null; error: string; display: string;
};

type PreferenceRow = {
  id: string; tenantId: string; personPhone: string; uei: string; preferredChannels: unknown; createdAt: Date; updatedAt: Date;
};

const KNOWN_CHANNELS = new Set(['CHAT', 'TELEGRAM', 'EMAIL', 'SMS', 'WHATSAPP', 'MAX']);

function text(value: unknown) { return String(value ?? '').trim(); }
function canonicalPhone(value: unknown) {
  const digits = text(value).replace(/\D/g, '');
  if (digits.length === 10) return `7${digits}`;
  if (digits.length === 11 && digits.startsWith('8')) return `7${digits.slice(1)}`;
  return digits;
}
function canonicalChannel(value: unknown) {
  const channel = text(value).toUpperCase();
  if (channel === 'PUSH' || channel === 'IN_APP') return 'CHAT';
  return channel;
}
function normalizeChannels(value: unknown) {
  const source = Array.isArray(value) ? value : [];
  return [...new Set(source.map(canonicalChannel).filter((item) => KNOWN_CHANNELS.has(item)))];
}

@Injectable()
export class CommunicationHistoryService {
  constructor(private readonly prisma: PrismaService) {}

  private async expireUnconfirmedExternal(tenantId:string){
    await this.prisma.$executeRaw`UPDATE "CommunicationMessage" SET "status"='unknown',"error"='Результат отправки не подтверждён'
      WHERE "tenantId"=${tenantId} AND "direction"='outbound' AND "channel" IN ('EMAIL','TELEGRAM')
        AND "status"='processing' AND "createdAt"<CURRENT_TIMESTAMP-INTERVAL '2 minutes'`;
  }

  async listThread(tenantId: string, input: { phone?: unknown; uei?: unknown; externalThreadId?: unknown; accountId?:string; q?:unknown }, limit = 300) {
    const personPhone = canonicalPhone(input?.phone);
    const uei = text(input?.uei);
    const externalThreadId = text(input?.externalThreadId);
    const accountId = externalThreadId?'':text(input?.accountId);
    const query = text(input?.q);
    if (!personPhone && !uei && !externalThreadId) throw new BadRequestException('Не указан диалог');
    const safeLimit = Math.max(1, Math.min(1000, Math.floor(Number(limit) || 300)));
    if (!query) await this.expireUnconfirmedExternal(tenantId);
    const rows=await this.prisma.$queryRaw<CommunicationHistoryRow[]>`
      WITH history AS (
        SELECT m."id", m."tenantId", m."personPhone", m."uei", m."direction", m."kind", m."purpose", m."channel", CASE WHEN m."deletedAt" IS NOT NULL THEN 'Сообщение удалено' ELSE m."body" END AS "body", CASE WHEN m."deletedAt" IS NOT NULL THEN '[]'::jsonb ELSE m."attachments" END AS "attachments",
          m."externalMessageId", m."externalThreadId", m."status", m."createdAt", m."sentAt", m."deliveredAt",
          m."readAt", m."failedAt", m."error",
          COALESCE((
            SELECT ci."display" FROM "CommunicationIdentity" ci
            WHERE ci."tenantId" = m."tenantId"
              AND ci."channel" = 'TELEGRAM'
              AND ci."externalUserId" = m."externalThreadId"
            LIMIT 1
          ), '') AS "display"
        FROM "CommunicationMessage" m
        WHERE m."tenantId" = ${tenantId}
          AND (${query} = '' OR m."deletedAt" IS NULL)
          AND (
            (${accountId}<>'' AND m."accountId"=${accountId} AND m."recipientResolved" AND m."purpose"='DIRECT' AND m."channel" IN ('IN_APP','PUSH','EMAIL'))
            OR ((${accountId}='' OR m."accountId" IS NULL OR NOT m."recipientResolved" OR m."purpose"<>'DIRECT' OR m."channel" NOT IN ('IN_APP','PUSH','EMAIL'))
              AND ((${personPhone} <> '' AND m."channel"<>'TELEGRAM' AND m."personPhone" = ${personPhone} AND (${uei}='' OR m."uei" IN ('',${uei})))
                OR (${personPhone} = '' AND ${uei} <> '' AND m."channel"<>'TELEGRAM' AND m."uei" = ${uei})))
            OR (${personPhone} = '' AND ${uei} = '' AND ${externalThreadId} <> '' AND m."channel" = 'TELEGRAM' AND m."externalThreadId" = ${externalThreadId})
          )
        UNION ALL
        SELECT ('notification:' || n."id") AS "id", n."tenantId", n."personPhone", n."uei", 'system' AS "direction",
          'notification' AS "kind", n."purpose" AS "purpose", 'IN_APP' AS "channel",
          CASE WHEN n."body" = '' THEN n."title" ELSE n."title" || E'\n' || n."body" END AS "body",
          '[]'::jsonb AS "attachments", '' AS "externalMessageId", '' AS "externalThreadId", d."status", n."createdAt", d."sentAt",
          d."deliveredAt", d."readAt", d."failedAt", d."error", '' AS "display"
        FROM "Notification" n
        JOIN LATERAL (SELECT d.* FROM "NotificationDelivery" d WHERE d."notificationId"=n.id AND d."tenantId"=n."tenantId"
          AND d."channel"='IN_APP' AND d."failedAt" IS NULL AND d."status"<>'failed'
          ORDER BY d."createdAt" DESC,d.id DESC LIMIT 1) d ON TRUE
        WHERE n."tenantId" = ${tenantId}
          AND ((${accountId}<>'' AND ${notificationAccountOwner('n')}=${accountId})
            OR ((${accountId}='' OR ${notificationAccountOwner('n')} IS NULL)
              AND ((${personPhone} <> '' AND n."personPhone" = ${personPhone} AND (${uei}='' OR n."uei" IN ('',${uei})))
                OR (${personPhone} = '' AND ${uei} <> '' AND n."uei" = ${uei}))))
      )
      SELECT * FROM history
      WHERE ${query} = '' OR strpos(lower("body"), lower(${query})) > 0
      ORDER BY "createdAt" DESC, "id" DESC LIMIT ${safeLimit}
    `;
    if (query) return rows.reverse();
    const ids=rows.filter(row=>row.direction==='inbound'&&row.purpose==='DIRECT'&&['IN_APP','PUSH','TELEGRAM'].includes(row.channel)).map(row=>row.id);
    const read=await markLegacyThreadRead(this.prisma,tenantId,ids);
    const updated=new Map(read.map(row=>[row.id,row]));
    return rows.reverse().map(row=>({...row,...updated.get(row.id)}));
  }

  async listThreads(tenantId: string, limit = 200) {
    const safeLimit = Math.max(1, Math.min(500, Math.floor(Number(limit) || 200)));
    await this.expireUnconfirmedExternal(tenantId);
    const rows=await this.prisma.$queryRaw<CommunicationHistoryRow[]>`
      WITH history AS (
        SELECT m."id", m."tenantId", m."personPhone", m."uei", m."direction", m."kind", m."purpose", m."channel", CASE WHEN m."deletedAt" IS NOT NULL THEN 'Сообщение удалено' ELSE m."body" END AS "body", CASE WHEN m."deletedAt" IS NOT NULL THEN '[]'::jsonb ELSE m."attachments" END AS "attachments",
          m."externalMessageId", m."externalThreadId", m."status", m."createdAt", m."sentAt", m."deliveredAt",
          m."readAt", m."failedAt", m."error",
          COALESCE((
            SELECT ci."display" FROM "CommunicationIdentity" ci
            WHERE ci."tenantId" = m."tenantId"
              AND ci."channel" = 'TELEGRAM'
              AND ci."externalUserId" = m."externalThreadId"
            LIMIT 1
          ), '') AS "display",
          CASE WHEN m."recipientResolved" AND m."purpose"='DIRECT' AND m."channel" IN ('IN_APP','PUSH','EMAIL') THEN m."accountId" ELSE NULL END AS "chatOwner"
        FROM "CommunicationMessage" m WHERE m."tenantId" = ${tenantId}
        UNION ALL
        SELECT ('notification:' || n."id") AS "id", n."tenantId", n."personPhone", n."uei", 'system' AS "direction",
          'notification' AS "kind", n."purpose" AS "purpose", 'IN_APP' AS "channel",
          CASE WHEN n."body" = '' THEN n."title" ELSE n."title" || E'\n' || n."body" END AS "body",
          '[]'::jsonb AS "attachments", '' AS "externalMessageId", '' AS "externalThreadId", d."status", n."createdAt", d."sentAt",
          d."deliveredAt", d."readAt", d."failedAt", d."error", '' AS "display",${notificationAccountOwner('n')} AS "chatOwner"
        FROM "Notification" n
        JOIN LATERAL (SELECT d.* FROM "NotificationDelivery" d WHERE d."notificationId"=n.id AND d."tenantId"=n."tenantId"
          AND d."channel"='IN_APP' AND d."failedAt" IS NULL AND d."status"<>'failed'
          ORDER BY d."createdAt" DESC,d.id DESC LIMIT 1) d ON TRUE
        WHERE n."tenantId" = ${tenantId}
      ), classified AS (
        SELECT *,CASE
          WHEN "channel"='TELEGRAM' AND "externalThreadId"<>'' THEN 'telegram:' || "externalThreadId"
          WHEN "chatOwner" IS NOT NULL THEN 'account:' || "chatOwner"
          WHEN "uei"<>'' AND "uei"<>'0000' THEN 'uei:' || "uei"
          WHEN "personPhone"<>'' THEN 'phone:' || "personPhone"
          ELSE NULL END AS "threadKey"
        FROM history
      ), latest AS (
        SELECT DISTINCT ON ("threadKey") *,
          (COUNT(*) FILTER (WHERE "direction"='inbound' AND "purpose"='DIRECT' AND "readAt" IS NULL AND "failedAt" IS NULL AND "status"<>'failed') OVER (PARTITION BY "threadKey"))::int AS "unreadCount"
        FROM classified WHERE "threadKey" IS NOT NULL
        ORDER BY "threadKey","createdAt" DESC,"id" DESC
      )
      SELECT l.*,a.phone AS "currentPhone"
      FROM latest l LEFT JOIN "Account" a ON a.id=l."chatOwner" AND COALESCE(a."profileData"->>'deletedAt','')=''
      ORDER BY l."createdAt" DESC,l.id DESC LIMIT ${safeLimit}
    `;
    // Telegram threads are technical peer identities, not phone or UEI cards.
    return rows.map(row=>{
      const {chatOwner,currentPhone,...visible}=row as CommunicationHistoryRow & {chatOwner?:string;currentPhone?:string};
      return row.channel==='TELEGRAM'&&row.externalThreadId?{...visible,personPhone:'',uei:''}:
        chatOwner&&currentPhone?{...visible,personPhone:canonicalPhone(currentPhone),uei:''}:visible;
    });
  }

  async getPreferences(tenantId: string, input: { phone?: unknown; uei?: unknown }) {
    const personPhone = canonicalPhone(input?.phone);
    const uei = text(input?.uei);
    if (!personPhone && !uei) throw new BadRequestException('Не указан человек');
    const rows = await this.prisma.$queryRaw<PreferenceRow[]>`
      SELECT "id", "tenantId", "personPhone", "uei", "preferredChannels", "createdAt", "updatedAt"
      FROM "CommunicationPreference"
      WHERE "tenantId" = ${tenantId}
        AND ((${personPhone} <> '' AND "personPhone" = ${personPhone}) OR (${personPhone} = '' AND ${uei} <> '' AND "uei" = ${uei}))
      ORDER BY "updatedAt" DESC LIMIT 1
    `;
    const row = rows[0] || null;
    return { personPhone: row?.personPhone || personPhone, uei: row?.uei || uei, preferredChannels: normalizeChannels(row?.preferredChannels), updatedAt: row?.updatedAt || null };
  }

  async savePreferences(tenantId: string, input: { phone?: unknown; uei?: unknown; preferredChannels?: unknown }) {
    const personPhone = canonicalPhone(input?.phone);
    const uei = text(input?.uei);
    if (!personPhone) throw new BadRequestException('Для настроек каналов нужен телефон человека');
    const preferredChannels = normalizeChannels(input?.preferredChannels);
    const json = JSON.stringify(preferredChannels);
    await this.prisma.$executeRaw`
      INSERT INTO "CommunicationPreference" ("id", "tenantId", "personPhone", "uei", "preferredChannels", "createdAt", "updatedAt")
      VALUES (${randomUUID()}, ${tenantId}, ${personPhone}, ${uei}, ${json}::jsonb, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
      ON CONFLICT ("tenantId", "personPhone") DO UPDATE
      SET "uei" = EXCLUDED."uei", "preferredChannels" = EXCLUDED."preferredChannels", "updatedAt" = CURRENT_TIMESTAMP
    `;
    return this.getPreferences(tenantId, { phone: personPhone, uei });
  }
}
