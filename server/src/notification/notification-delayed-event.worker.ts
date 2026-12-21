import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { PrismaService } from '../prisma.service';
import { NotificationEventService, type DelayedEventJob } from './notification-event.service';

const MAX_ATTEMPTS = 12;
const LEASE_SECONDS = 180;
const BATCH_SIZE = 20;
const SCAN_MS = 15_000;

@Injectable()
export class NotificationDelayedEventWorker implements OnModuleInit, OnModuleDestroy {
  private timer?: ReturnType<typeof setInterval>;
  private scanning = false;
  private readonly logger = new Logger(NotificationDelayedEventWorker.name);

  constructor(private readonly prisma: PrismaService, private readonly events: NotificationEventService) {}

  onModuleInit() {
    const wake = () => void this.scan().catch(() => this.logger.error('Delayed notification scan failed'));
    wake();
    this.timer = setInterval(wake, SCAN_MS);
    this.timer.unref?.();
  }

  onModuleDestroy() {
    if (this.timer) clearInterval(this.timer);
  }

  private async claim(now: Date) {
    const rows = await this.prisma.$queryRaw<DelayedEventJob[]>`
      WITH due AS (
        SELECT "id" FROM "NotificationDelayedEventOutbox"
        WHERE "attempts" < ${MAX_ATTEMPTS} AND (
          ("status" IN ('PENDING','RETRY') AND "nextAttemptAt" <= ${now})
          OR ("status" = 'PROCESSING' AND "lockedUntil" <= ${now})
        )
        ORDER BY "nextAttemptAt", "createdAt", "id"
        LIMIT 1 FOR UPDATE SKIP LOCKED
      )
      UPDATE "NotificationDelayedEventOutbox" AS job
      SET "status" = 'PROCESSING', "attempts" = job."attempts" + 1,
          "lockedUntil" = ${now}::timestamp + (${LEASE_SECONDS}::int * INTERVAL '1 second'),
          "updatedAt" = ${now}
      FROM due WHERE due."id" = job."id"
      RETURNING job.*
    `;
    return rows[0] || null;
  }

  private async finish(job: DelayedEventJob, now: Date, status: string, notificationId: string | null, error: string | null) {
    const nextAttemptAt = status === 'RETRY'
      ? new Date(now.getTime() + Math.min(60_000 * (2 ** (job.attempts - 1)), 21_600_000))
      : now;
    await this.prisma.$executeRaw`
      UPDATE "NotificationDelayedEventOutbox"
      SET "status" = ${status}, "notificationId" = ${notificationId}, "lastError" = ${error},
          "lockedUntil" = NULL, "updatedAt" = ${now}, "nextAttemptAt" = ${nextAttemptAt},
          "payload" = CASE WHEN ${status} = 'RETRY' THEN "payload" ELSE '{}'::jsonb END
      WHERE "id" = ${job.id} AND "attempts" = ${job.attempts} AND "status" = 'PROCESSING'
    `;
  }

  async scan(at?: Date) {
    if (this.scanning) return { processed: 0 };
    this.scanning = true;
    try {
      const now = at || new Date();
      await this.prisma.$executeRaw`
        UPDATE "NotificationDelayedEventOutbox"
        SET "status" = 'FAILED', "lockedUntil" = NULL, "lastError" = 'ATTEMPTS_EXHAUSTED',
            "updatedAt" = ${now}, "payload" = '{}'::jsonb
        WHERE "status" = 'PROCESSING' AND "lockedUntil" <= ${now} AND "attempts" >= ${MAX_ATTEMPTS}
      `;
      let processed = 0;
      for (; processed < BATCH_SIZE; processed++) {
        const job = await this.claim(at || new Date());
        if (!job) break;
        try {
          const outcome = await this.events.deliverDelayed(job);
          await this.finish(job, at || new Date(), outcome.notificationId ? 'PROCESSED' : 'SKIPPED',
            outcome.notificationId || null, outcome.notificationId ? null : outcome.blocked || 'NO_NOTIFICATION');
        } catch {
          await this.finish(job, at || new Date(), job.attempts < MAX_ATTEMPTS ? 'RETRY' : 'FAILED', null, 'DISPATCH_ERROR');
        }
      }
      return { processed };
    } finally {
      this.scanning = false;
    }
  }
}
