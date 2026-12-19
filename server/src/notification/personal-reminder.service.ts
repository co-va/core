import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import { PrismaService } from '../prisma.service';
import { duePersonalReminders, PersonalReminderItem, PersonalReminderKind } from './personal-reminder';
import { WebPushService } from './web-push.service';

const SCAN_MS = 60 * 1000;
const PAGE_SIZE = 200;

type Row = PersonalReminderItem & { ownerId: string; updatedAt: Date; title: string };
type Due = ReturnType<typeof duePersonalReminders>[number];

@Injectable()
export class PersonalReminderService implements OnModuleInit, OnModuleDestroy {
  private timer: ReturnType<typeof setInterval> | null = null;
  private running = false;
  private readonly logger = new Logger(PersonalReminderService.name);

  constructor(private readonly prisma: PrismaService, private readonly push: WebPushService) {}

  onModuleInit() {
    // The operator can disable delivery on staging environments sharing customer data.
    if (process.env.PERSONAL_REMINDER_WORKER_ENABLED !== 'true') return;
    const run = () => void this.scan().catch(() => this.logger.warn('Personal reminder scan failed'));
    run();
    this.timer = setInterval(run, SCAN_MS);
    this.timer.unref?.();
  }

  onModuleDestroy() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  private async page(kind: PersonalReminderKind, after: string, from: string, to: string) {
    const table = kind === 'event' ? Prisma.sql`"Event"` : Prisma.sql`"Note"`;
    const enabled = kind === 'event'
      ? Prisma.sql`e."context"->'reminder'->>'enabled' IS DISTINCT FROM 'false'`
      : Prisma.sql`e."context"->'reminder'->>'enabled' = 'true'`;
    return this.prisma.$queryRaw<Row[]>`
      SELECT e."id", e."ownerId", e."date", e."from", e."context", e."updatedAt", e."title"
      FROM ${table} e
      INNER JOIN "Account" a ON a."id" = e."ownerId"
      WHERE e."ownerType" = 'account' AND e."tenantId" IS NULL
        AND e."id" > ${after}
        AND (${enabled})
        AND (
          e."date" BETWEEN ${from} AND ${to}
          OR (e."context"->'reminder'->>'date') BETWEEN ${from} AND ${to}
          OR e."context"->'reminder'->>'annual' = 'true'
        )
      ORDER BY e."id"
      LIMIT ${PAGE_SIZE}
    `;
  }

  private async claim(row: Row, kind: PersonalReminderKind, due: Due) {
    const id = randomUUID();
    const table = kind === 'event' ? Prisma.sql`"Event"` : Prisma.sql`"Note"`;
    const title = kind === 'event' ? 'Напоминание о событии' : 'Напоминание о заметке';
    const name = row.title.trim().slice(0, 150);
    const when = due.date.split('-').reverse().join('.') + ' · ' + due.time;
    const body = name ? name + ' · ' + when : when;
    const inserted = await this.prisma.$queryRaw<Array<{ id: string }>>`
      INSERT INTO "AccountPersonalReminderDelivery"
        ("id", "accountId", "entityType", "entityId", "occurrenceAt", "offsetMinutes", "scheduledFor", "title", "body")
      SELECT ${id}, a."id", ${kind}, e."id", ${due.occurrenceAt}, ${due.offsetMinutes}, ${due.scheduledFor}, ${title}, ${body}
      FROM ${table} e
      INNER JOIN "Account" a ON a."id" = e."ownerId"
      WHERE e."id" = ${row.id} AND e."ownerId" = ${row.ownerId} AND e."ownerType" = 'account'
        AND e."tenantId" IS NULL AND e."updatedAt" = ${row.updatedAt}
      ON CONFLICT ("accountId", "entityType", "entityId", "occurrenceAt", "offsetMinutes", "tenantId") DO NOTHING
      RETURNING "id"
    `;
    if (!inserted.length) return;
    try {
      await this.push.dispatchPersonalReminder(row.ownerId, { id, title, body, entityType: kind, entityId: row.id });
    } catch {
      // The in-app notification is already persisted even if external push fails.
      this.logger.warn('Personal reminder push unavailable');
    }
  }

  async scan(now = new Date()) {
    if (this.running) return;
    this.running = true;
    try {
      const bound = (days: number) => new Date(now.getTime() + days * 86_400_000).toISOString().slice(0, 10);
      for (const kind of ['event', 'note'] as const) {
        let after = '';
        for (;;) {
          const rows = await this.page(kind, after, bound(-1), bound(367));
          for (const row of rows) {
            for (const due of duePersonalReminders(row, kind, now)) await this.claim(row, kind, due);
          }
          if (rows.length < PAGE_SIZE) break;
          after = rows[rows.length - 1].id;
        }
      }
    } finally {
      this.running = false;
    }
  }
}
