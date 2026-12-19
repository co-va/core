import { BadRequestException } from '@nestjs/common';

export type PersonalReminderKind = 'event' | 'note' | 'record';

const DEFAULT_OFFSETS = [1440, 180, 60];
const MINUTE_MS = 60 * 1000;
const MAX_OFFSET = 365 * 24 * 60;
const DEFAULT_ZONE = 'Europe/Moscow';
const TIME = /^(?:[01]\d|2[0-3]):[0-5]\d$/;
const DATE = /^(\d{4})-(\d{2})-(\d{2})$/;
const GRACE_MS = 15 * MINUTE_MS;

export type PersonalReminder = {
  enabled: boolean;
  offsetsMinutes: number[];
  annual: boolean;
  disabledOffsetsMinutes?: number[];
  date?: string;
  time?: string;
  timeZone: string;
};

function object(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function calendarDate(value: string) {
  const match = DATE.exec(value);
  if (!match) return null;
  const [year, month, day] = match.slice(1).map(Number);
  if (year < 1900 || year > 9998) return null;
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCMonth() === month - 1 && date.getUTCDate() === day ? { year, month, day } : null;
}

function readPersonalReminder(value: unknown, kind: PersonalReminderKind): PersonalReminder {
  const input = object(value);
  const event = kind === 'event';
  const enabled = typeof input.enabled === 'boolean' ? input.enabled : event;
  const offsets = Array.isArray(input.offsetsMinutes) ? input.offsetsMinutes : (kind === 'note' ? [0] : DEFAULT_OFFSETS);
  const offsetsMinutes = [...new Set(offsets.filter((n): n is number => typeof n === 'number' && Number.isInteger(n) && n >= 0 && n <= MAX_OFFSET))]
    .sort((a, b) => b - a).slice(0, 10);
  const disabledOffsetsMinutes = Array.isArray(input.disabledOffsetsMinutes)
    ? [...new Set(input.disabledOffsetsMinutes.filter((n): n is number => typeof n === 'number' && offsetsMinutes.includes(n)))]
    : [];
  const date = kind !== 'record' && typeof input.date === 'string' && calendarDate(input.date) ? input.date : undefined;
  const time = typeof input.time === 'string' && TIME.test(input.time) ? input.time : undefined;
  let timeZone = typeof input.timeZone === 'string' ? input.timeZone : DEFAULT_ZONE;
  try { new Intl.DateTimeFormat('en', { timeZone }); } catch { timeZone = DEFAULT_ZONE; }
  return {
    enabled, offsetsMinutes, annual: kind !== 'record' && input.annual === true,
    ...(disabledOffsetsMinutes.length ? { disabledOffsetsMinutes } : {}),
    ...(date ? { date } : {}), ...(time ? { time } : {}), timeZone,
  };
}

export function personalReminderPayload(context: unknown, kind: PersonalReminderKind) {
  return readPersonalReminder(object(context).reminder, kind);
}

export function savePersonalReminder(
  input: unknown, context: unknown, previousContext: unknown, kind: PersonalReminderKind, date: string, from: string,
) {
  const source = object(context);
  const value = input ?? source.reminder ?? object(previousContext).reminder;
  if (value != null && (!value || typeof value !== 'object' || Array.isArray(value))) {
    throw new BadRequestException('Некорректная настройка напоминания');
  }
  const raw = object(value);
  const reminder = readPersonalReminder(value, kind);
  if (raw.enabled != null && typeof raw.enabled !== 'boolean'
    || raw.annual != null && typeof raw.annual !== 'boolean'
    || raw.date != null && raw.date !== '' && !reminder.date
    || raw.time != null && raw.time !== '' && !reminder.time
    || raw.timeZone != null && raw.timeZone !== reminder.timeZone) {
    throw new BadRequestException('Некорректная настройка напоминания');
  }
  if (raw.offsetsMinutes != null && (!Array.isArray(raw.offsetsMinutes) || raw.offsetsMinutes.length > 10
    || raw.offsetsMinutes.length !== reminder.offsetsMinutes.length)) {
    throw new BadRequestException('Укажите до десяти разных интервалов напоминания');
  }
  if (raw.disabledOffsetsMinutes != null && (!Array.isArray(raw.disabledOffsetsMinutes)
    || raw.disabledOffsetsMinutes.length !== (reminder.disabledOffsetsMinutes || []).length)) {
    throw new BadRequestException('Отключить можно только добавленные интервалы.');
  }
  if (reminder.enabled) {
    const active = reminder.offsetsMinutes.filter((minutes) => !reminder.disabledOffsetsMinutes?.includes(minutes));
    if (!active.length) throw new BadRequestException('Оставь хотя бы одно включённое напоминание.');
    if (reminder.date && !reminder.time) throw new BadRequestException('Укажи время напоминания.');
    for (const offset of active) {
      const anchor = reminderAnchor(reminder, date, from, offset);
      if (!calendarDate(anchor.date) || !TIME.test(anchor.time)) {
        throw new BadRequestException('Укажи дату и время напоминания.');
      }
    }
  }
  return { ...source, scope: 'account', reminder };
}

function localParts(instant: number, timeZone: string) {
  return Object.fromEntries(new Intl.DateTimeFormat('en-CA', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(new Date(instant)).map(({ type, value }) => [type, Number(value)]));
}

export function personalReminderInstant(date: string, time: string, timeZone: string) {
  const parts = calendarDate(date);
  if (!parts || !TIME.test(time)) return null;
  const [hour, minute] = time.split(':').map(Number);
  const target = Date.UTC(parts.year, parts.month - 1, parts.day, hour, minute);
  let candidate = target;
  for (let attempt = 0; attempt < 3; attempt++) {
    const local = localParts(candidate, timeZone);
    const represented = Date.UTC(local.year, local.month - 1, local.day, local.hour, local.minute);
    if (represented === target) return candidate;
    candidate += target - represented;
  }
  // An absent local wall time during a daylight-saving jump is skipped.
  return null;
}

export type PersonalReminderItem = {
  id: string;
  date: string;
  from: string;
  context: unknown;
};

function reminderAnchor(reminder: PersonalReminder, entityDate: string, entityTime: string, offset: number) {
  if (!reminder.date || reminder.annual || offset === 0 || !calendarDate(entityDate) || !TIME.test(entityTime)) {
    return { date: reminder.date || entityDate, time: reminder.time || entityTime };
  }
  return { date: entityDate, time: entityTime };
}

export function duePersonalReminders(item: PersonalReminderItem, kind: PersonalReminderKind, now: Date) {
  const reminder = personalReminderPayload(item.context, kind);
  if (!reminder.enabled) return [];
  const currentYear = now.getUTCFullYear();
  const due: Array<{ date: string; time: string; occurrenceAt: Date; scheduledFor: Date; offsetMinutes: number }> = [];
  for (const offsetMinutes of reminder.offsetsMinutes) {
    if (reminder.disabledOffsetsMinutes?.includes(offsetMinutes)) continue;
    const anchor = reminderAnchor(reminder, item.date, item.from, offsetMinutes);
    const original = calendarDate(anchor.date);
    if (!original || !TIME.test(anchor.time)) continue;
    const dates = reminder.annual
      ? [currentYear - 1, currentYear, currentYear + 1, currentYear + 2]
        .filter(year => year >= original.year)
        .map(year => String(year) + anchor.date.slice(4))
      : [anchor.date];
    for (const date of dates) {
      const occurrence = personalReminderInstant(date, anchor.time, reminder.timeZone);
      if (occurrence == null) continue;
      const scheduled = occurrence - offsetMinutes * MINUTE_MS;
      const age = now.getTime() - scheduled;
      if (age >= 0 && age <= GRACE_MS && (offsetMinutes === 0 || occurrence > now.getTime())) {
        due.push({ date, time: anchor.time, occurrenceAt: new Date(occurrence), scheduledFor: new Date(scheduled), offsetMinutes });
      }
    }
  }
  return due;
}
