import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma.service';
import { HistoryActor, withTenantHistoryActor } from '../history/history-actor';
import { withAccountHistoryActor } from '../history/account-history-actor';
import { personalReminderPayload, savePersonalReminder } from '../notification/personal-reminder';

type EventInput = {
  id?: unknown;
  ownerType?: unknown;
  ownerId?: unknown;
  context?: unknown;
  reminder?: unknown;
  date?: unknown;
  from?: unknown;
  to?: unknown;
  title?: unknown;
  description?: unknown;
  color?: unknown;
  workplaceId?: unknown;
  createdAt?: unknown;
};

function text(value: unknown) {
  return typeof value === 'string' ? value.trim() : '';
}

function objectValue(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function time(value: unknown) {
  const candidate = text(value);
  if (!/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(candidate)) throw new BadRequestException('Некорректное время события');
  return candidate;
}

function accountTimeRange(fromValue: unknown, toValue: unknown) {
  const from = time(fromValue);
  const to = time(toValue);
  const [fromHour, fromMinute] = from.split(':').map(Number);
  const [toHour, toMinute] = to.split(':').map(Number);
  if (toHour * 60 + toMinute <= fromHour * 60 + fromMinute) {
    throw new BadRequestException('Время окончания события должно быть позже времени начала');
  }
  return { from, to };
}

function date(value: unknown) {
  const candidate = text(value).slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(candidate)) throw new BadRequestException('Некорректная дата события');
  return candidate;
}

function eventPayload(row: any) {
  return {
    id: row.id,
    tenantId: row.tenantId || '',
    ownerType: row.ownerType,
    ownerId: row.ownerId,
    context: row.context,
    ...(row.ownerType === 'account' && !row.tenantId ? { reminder: personalReminderPayload(row.context, 'event') } : {}),
    date: row.date,
    from: row.from,
    to: row.to,
    title: row.title,
    description: row.description,
    color: row.color,
    workplaceId: row.workplaceId,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

@Injectable()
export class EventService {
  constructor(private readonly prisma: PrismaService) {}

  async list(tenantId: string) {
    const rows = await this.prisma.event.findMany({
      where: { tenantId },
      orderBy: [{ date: 'asc' }, { from: 'asc' }, { createdAt: 'asc' }],
    });
    return rows.map(eventPayload);
  }

  async get(tenantId: string, id: string) {
    const row = await this.prisma.event.findFirst({ where: { id, tenantId } });
    if (!row) throw new NotFoundException('Событие не найдено');
    return eventPayload(row);
  }

  async upsert(tenantId: string, id: string, body: unknown, actor?: HistoryActor) {
    const source = objectValue(body);
    const input = objectValue(source.event) as EventInput;
    const eventId = text(id);
    if (!eventId || (text(input.id) && text(input.id) !== eventId)) throw new BadRequestException('Некорректный id события');
    const title = text(input.title);
    if (!title) throw new BadRequestException('Укажите название события');

    const contextValue = input.context && typeof input.context === 'object' && !Array.isArray(input.context)
      ? objectValue(input.context)
      : { scope: 'professional' };
    const workplaceId = text(input.workplaceId);
    if (text(contextValue.scope) === 'professional' && !workplaceId) throw new BadRequestException('Укажите рабочее пространство события');

    const existing = await this.prisma.event.findFirst({ where: { id: eventId, tenantId } });
    const createdAtCandidate = text(input.createdAt);
    const createdAt = existing?.createdAt
      || (createdAtCandidate && !Number.isNaN(new Date(createdAtCandidate).getTime()) ? new Date(createdAtCandidate) : new Date());
    const context = contextValue as Prisma.InputJsonValue;

    const data = {
      tenantId,
      ownerType: text(input.ownerType) || 'tenant',
      ownerId: text(input.ownerId) || tenantId,
      context,
      date: date(input.date),
      from: time(input.from),
      to: time(input.to),
      title,
      description: text(input.description),
      color: text(input.color) || '#777A7D',
      workplaceId,
      createdAt,
    };

    const row = await withTenantHistoryActor(this.prisma, {
      platformAccountId: actor?.platformAccountId || '',
      role: actor?.role || '',
      reason: text(source.reason),
    }, tx => existing
      ? tx.event.update({ where: { id: eventId }, data })
      : tx.event.create({ data: { id: eventId, ...data } }));
    return eventPayload(row);
  }

  async remove(tenantId: string, id: string, actor?: HistoryActor) {
    const row = await this.prisma.event.findFirst({ where: { id, tenantId } });
    if (!row) return { ok: true };
    await withTenantHistoryActor(this.prisma, actor, tx => tx.event.delete({ where: { id } }));
    return { ok: true };
  }

  async listOwned(ownerType: string, ownerId: string) {
    const rows = await this.prisma.event.findMany({
      where: { ownerType, ownerId, tenantId: null },
      orderBy: [{ date: 'asc' }, { from: 'asc' }, { createdAt: 'asc' }],
    });
    return rows.map(eventPayload);
  }

  async getOwned(ownerType: string, ownerId: string, id: string) {
    const row = await this.prisma.event.findFirst({
      where: { id, ownerType, ownerId, tenantId: null },
    });
    if (!row) throw new NotFoundException('Событие не найдено');
    return eventPayload(row);
  }

  async upsertOwned(ownerType: string, ownerId: string, id: string, body: unknown) {
    const source = objectValue(body);
    const input = objectValue(source.event) as EventInput;
    const eventId = text(id);
    if (!eventId || (text(input.id) && text(input.id) !== eventId)) throw new BadRequestException('Некорректный id события');
    const title = text(input.title);
    if (!title) throw new BadRequestException('Укажите название события');
    const range = accountTimeRange(input.from, input.to);

    const existing = await this.prisma.event.findFirst({
      where: { id: eventId, ownerType, ownerId, tenantId: null },
    });
    if (!existing) {
      const conflicting = await this.prisma.event.findUnique({ where: { id: eventId } });
      if (conflicting) throw new BadRequestException('Некорректный id события');
    }

    const createdAtCandidate = text(input.createdAt);
    const createdAt = existing?.createdAt
      || (createdAtCandidate && !Number.isNaN(new Date(createdAtCandidate).getTime()) ? new Date(createdAtCandidate) : new Date());
    const eventDate = date(input.date);
    const context = savePersonalReminder(input.reminder, input.context, existing?.context, 'event', eventDate, range.from) as Prisma.InputJsonValue;
    const data = {
      tenantId: null,
      ownerType,
      ownerId,
      context,
      date: eventDate,
      from: range.from,
      to: range.to,
      title,
      description: text(input.description),
      color: text(input.color) || '#777A7D',
      workplaceId: '',
      createdAt,
    };

    const row = await withAccountHistoryActor(
      this.prisma, ownerId,
      tx => existing
        ? tx.event.update({ where: { id: eventId }, data })
        : tx.event.create({ data: { id: eventId, ...data } }),
      text(source.reason),
    );
    return eventPayload(row);
  }

  async removeOwned(ownerType: string, ownerId: string, id: string) {
    const row = await this.prisma.event.findFirst({
      where: { id, ownerType, ownerId, tenantId: null },
    });
    if (!row) return { ok: true };
    await withAccountHistoryActor(this.prisma, ownerId, tx => tx.event.delete({ where: { id } }));
    return { ok: true };
  }
}
