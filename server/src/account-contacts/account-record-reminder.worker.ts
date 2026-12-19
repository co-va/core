import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { PrismaService } from '../prisma.service';
import { duePersonalReminders } from '../notification/personal-reminder';
import { WebPushService } from '../notification/web-push.service';
import { AccountContactsService } from './account-contacts.service';

const PAGE_SIZE = 200;

type Candidate = {
  id: string;
  accountId: string;
  tenantId: string;
  recordId: string;
  offsetsMinutes: number[];
  disabledOffsetsMinutes: number[];
  changeStamp: string;
  date: string;
  from: string;
  timeZone: string;
};

@Injectable()
export class AccountRecordReminderWorker implements OnModuleInit, OnModuleDestroy {
  private timer: ReturnType<typeof setInterval> | null = null;
  private running = false;
  private readonly logger = new Logger(AccountRecordReminderWorker.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly contacts: AccountContactsService,
    private readonly push: WebPushService,
  ) {}

  onModuleInit() {
    if (process.env.PERSONAL_REMINDER_WORKER_ENABLED !== 'true') return;
    const run = () => void this.scan().catch(() => this.logger.warn('Account record reminder scan failed'));
    run();
    this.timer = setInterval(run, 60_000);
    this.timer.unref?.();
  }

  onModuleDestroy() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  private due(candidate: Candidate, now: Date) {
    return duePersonalReminders({
      id: candidate.recordId,
      date: candidate.date.slice(0, 10),
      from: candidate.from.slice(0, 5),
      context: { reminder: { enabled: true, offsetsMinutes: candidate.offsetsMinutes, disabledOffsetsMinutes: candidate.disabledOffsetsMinutes, timeZone: candidate.timeZone } },
    }, 'record', now);
  }

  async scan(now = new Date()) {
    if (this.running) return;
    this.running = true;
    try {
      const bound = (days: number) => new Date(now.getTime() + days * 86_400_000).toISOString().slice(0, 10);
      let after = '';
      for (;;) {
        const rows = await this.prisma.$queryRaw<Candidate[]>`
          SELECT s."id", s."accountId", s."tenantId", s."recordId", s."offsetsMinutes", s."disabledOffsetsMinutes", s."updatedAt"::text AS "changeStamp",
            r."data"->>'date' AS "date", COALESCE(r."data"->>'from', '') AS "from", w."timeZone"
          FROM "AccountPersonalRecordReminder" s
          INNER JOIN "BusinessRecord" r ON r."tenantId" = s."tenantId" AND r."recordId" = s."recordId"
          INNER JOIN "Workplace" w ON w."tenantId" = s."tenantId" AND w."key" = COALESCE(
            NULLIF(r."data"->>'workplaceId', ''), r."data"->>'workplaceKey')
          WHERE s."enabled" AND s."id" > ${after} AND w."deletedAt" IS NULL
            AND r."data"->>'date' BETWEEN ${bound(-1)} AND ${bound(367)}
          ORDER BY s."id" LIMIT ${PAGE_SIZE}
        `;
        for (const row of rows) {
          const candidates = this.due(row, now);
          if (!candidates.length) continue;
          const sent = await this.prisma.$queryRaw<Array<{ offsetMinutes: number }>>`
            SELECT "offsetMinutes"
            FROM "AccountPersonalReminderDelivery"
            WHERE "accountId" = ${row.accountId} AND "tenantId" = ${row.tenantId}
              AND "entityType" = 'record' AND "entityId" = ${row.recordId}
              AND "occurrenceAt" = ${candidates[0].occurrenceAt}
          `;
          if (candidates.every(item => sent.some(existing => existing.offsetMinutes === item.offsetMinutes))) continue;
          // Recheck authorisation and canonical visit status before scheduling delivery.
          const current = await this.contacts.personalRecordReminderTarget(row.accountId, row.tenantId, row.recordId).catch(() => null);
          if (!current?.active) continue;
          const due = this.due({ ...row, date: current.date, from: current.from, timeZone: current.timeZone }, now);
          for (const reminder of due) {
            const id = randomUUID();
            const title = 'Напоминание о визите';
            const when = reminder.date.split('-').reverse().join('.') + ' · ' + reminder.time;
            const body = current.workplace ? current.workplace.slice(0, 150) + ' · ' + when : when;
            const inserted = await this.prisma.$queryRaw<Array<{ id: string }>>`
              INSERT INTO "AccountPersonalReminderDelivery"
                ("id", "accountId", "tenantId", "entityType", "entityId", "occurrenceAt", "offsetMinutes", "scheduledFor", "title", "body")
              SELECT ${id}, s."accountId", s."tenantId", 'record', r."recordId", ${reminder.occurrenceAt}, ${reminder.offsetMinutes}, ${reminder.scheduledFor}, ${title}, ${body}
              FROM "AccountPersonalRecordReminder" s
              INNER JOIN "BusinessRecord" r ON r."tenantId" = s."tenantId" AND r."recordId" = s."recordId"
              WHERE s."id" = ${row.id} AND s."enabled" AND s."updatedAt" = ${row.changeStamp}::timestamptz
                AND r."updatedAt" = ${current.updatedAt}
                AND NOT EXISTS (
                  SELECT 1 FROM "BusinessRecordEvent" e
                  WHERE e."tenantId" = r."tenantId" AND e."recordId" = r."recordId"
                    AND e."data"->>'type' = 'cancelled'
                )
                AND COALESCE((
                  SELECT e."data"->>'type' FROM "BusinessRecordEvent" e
                  WHERE e."tenantId" = r."tenantId" AND e."recordId" = r."recordId"
                    AND e."data"->>'type' IN ('arrived', 'no-show', 'attendance-cleared')
                  ORDER BY e."data"->>'at' DESC, e."id" DESC LIMIT 1
                ), '') NOT IN ('arrived', 'no-show')
              ON CONFLICT ("accountId", "entityType", "entityId", "occurrenceAt", "offsetMinutes", "tenantId") DO NOTHING
              RETURNING "id"
            `;
            if (!inserted.length) continue;
            try {
              await this.push.dispatchPersonalReminder(row.accountId, {
                id, title, body, entityType: 'record', entityId: row.recordId, tenantId: row.tenantId,
              });
            } catch {
              this.logger.warn('Account visit reminder push unavailable');
            }
          }
        }
        if (rows.length < PAGE_SIZE) break;
        after = rows[rows.length - 1].id;
      }
    } finally {
      this.running = false;
    }
  }
}
