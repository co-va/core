import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma.service';
import { NotificationEventService } from './notification-event.service';

type JsonObject = Record<string, any>;

import { BOOKING_REMINDER_SCAN_MS, bookingReminderMinutes, dueBookingReminders } from './booking-reminder-schedule';

const DAY_MS = 86_400_000;
type Candidate = { tenantId: string; recordId: string; data: unknown; createdAt: Date };

function objectValue(value: unknown): JsonObject {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as JsonObject : {};
}

function text(value: unknown) {
  return String(value ?? '').trim();
}

function localDateTimeUtc(dateValue: unknown, timeValue: unknown, timeZoneValue: unknown) {
  const date = text(dateValue).slice(0, 10);
  const time = text(timeValue).slice(0, 5);
  const match = `${date}T${time}`.match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/);
  if (!match) return null;
  const [, year, month, day, hour, minute] = match.map(Number) as any;
  const desired = Date.UTC(year, month - 1, day, hour, minute);
  const timeZone = text(timeZoneValue) || 'Europe/Moscow';
  let instant = desired;
  try {
    const formatter = new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
    });
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const parts = Object.fromEntries(formatter.formatToParts(new Date(instant)).map((part) => [part.type, part.value]));
      const represented = Date.UTC(
        Number(parts.year), Number(parts.month) - 1, Number(parts.day),
        Number(parts.hour), Number(parts.minute),
      );
      instant += desired - represented;
    }
    return new Date(instant);
  } catch {
    return new Date(desired);
  }
}

@Injectable()
export class NotificationReminderService implements OnModuleInit, OnModuleDestroy {
  private timer: ReturnType<typeof setInterval> | null = null;
  private scanning = false;
  private readonly logger = new Logger(NotificationReminderService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly events: NotificationEventService,
  ) {}

  onModuleInit() {
    void this.scan().catch(() => undefined);
    this.timer = setInterval(() => void this.scan().catch(() => undefined), BOOKING_REMINDER_SCAN_MS);
    this.timer.unref?.();
  }

  onModuleDestroy() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  async scan(now = new Date()) {
    if (this.scanning) return { scanned: 0, sent: 0 };
    this.scanning = true;
    try {
      const policies = await this.prisma.$queryRaw<Array<{ tenantId: string; reminderMinutes: unknown }>>`
        SELECT "tenantId", "reminderMinutes" FROM "NotificationRoutingPolicy"
        WHERE "eventType" = 'booking.reminder' AND "enabled" = true
      `;
      const schedules = new Map(policies.map((row) => [row.tenantId, bookingReminderMinutes(row.reminderMinutes)]));
      const tenants = [...schedules.keys()];
      if (!tenants.length) return { scanned: 0, sent: 0 };
      const nowMs = now.getTime();
      const maxOffset = [...schedules.values()].reduce((max, rows) => Math.max(max, ...rows), 0);
      // A local workspace can be on either side of midnight in UTC.
      const firstDate = new Date(nowMs - DAY_MS).toISOString().slice(0, 10);
      const lastDate = new Date(nowMs + maxOffset * 60_000 + DAY_MS).toISOString().slice(0, 10);
      const [records, workplaces] = await Promise.all([
        this.prisma.$queryRaw<Candidate[]>`
          SELECT r."tenantId", r."recordId", r."data", r."createdAt"
          FROM "BusinessRecord" r
          WHERE r."tenantId" IN (${Prisma.join(tenants)})
            AND LEFT(r."data" ->> 'date', 10) BETWEEN ${firstDate} AND ${lastDate}
            AND NOT EXISTS (
              SELECT 1 FROM "BusinessRecordEvent" e
              WHERE e."tenantId" = r."tenantId" AND e."recordId" = r."recordId"
                AND e."data" ->> 'type' IN ('cancelled', 'no-show', 'deleted')
                AND NOT EXISTS (
                  SELECT 1 FROM "BusinessRecordEvent" later
                  WHERE later."tenantId" = e."tenantId" AND later."recordId" = e."recordId"
                    AND later."position" > e."position"
                    AND later."data" ->> 'type' IN ('rescheduled', 'restored')
                )
            )
        `,
        this.prisma.workplace.findMany({
          where: { tenantId: { in: tenants }, deletedAt: null },
          select: { tenantId: true, key: true, name: true, timeZone: true },
        }),
      ]);
      const workplaceByKey = new Map(workplaces.map((workplace) => [`${workplace.tenantId}:${workplace.key}`, workplace]));
      let sent = 0;
      for (const row of records) {
        const record = objectValue(row.data);
        const recordId = text(record.id || row.recordId);
        const status = text(record.status).toLowerCase();
        if (!recordId || record.deleted === true || record.completed === true || record.attendance === 'no-show'
          || ['cancelled', 'canceled', 'completed', 'no-show', 'deleted'].includes(status)) continue;
        const workplaceKey = text(record.workplaceId || record.workplaceKey);
        const workplace = workplaceByKey.get(`${row.tenantId}:${workplaceKey}`);
        const startsAt = localDateTimeUtc(record.date, record.from, workplace?.timeZone);
        if (!startsAt) continue;
        const dueOffsets = dueBookingReminders(schedules.get(row.tenantId) || [], startsAt.getTime(), nowMs, row.createdAt.getTime());
        for (const offset of dueOffsets) {
          try {
            if (offset === 1440) {
              // Existing one-day delivery predates the new occurrence key.
              const dueAt = new Date(startsAt.getTime() - 1440 * 60_000);
              const legacy = await this.prisma.$queryRaw<Array<{ id: string }>>`
                SELECT "id" FROM "Notification"
                WHERE "tenantId" = ${row.tenantId} AND "type" = 'booking.reminder'
                  AND "entityType" = 'record' AND "entityId" = ${recordId}
                  AND "reminderKey" IS NULL AND "createdAt" >= ${dueAt} AND "createdAt" < ${startsAt}
                LIMIT 1
              `;
              if (legacy.length) continue;
            }
            const result = await this.events.createEventForPerson(row.tenantId, objectValue(record.person), {
              type: 'booking.reminder',
              entityType: 'record',
              entityId: recordId,
              reminderKey: JSON.stringify([recordId, startsAt.toISOString(), offset]),
              context: {
                date: text(record.date).slice(0, 10),
                time: text(record.from),
                workplace: text(workplace?.name) || workplaceKey,
                record: { id: recordId },
              },
            });
            if ((result as any)?.notification) sent += 1;
          } catch {
            this.logger.warn('Failed to process a scheduled booking reminder');
          }
        }
      }
      return { scanned: records.length, sent };
    } finally {
      this.scanning = false;
    }
  }
}
