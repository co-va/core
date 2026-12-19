import { BadRequestException } from '@nestjs/common';

export const DEFAULT_BOOKING_REMINDER_MINUTES = [1440, 180, 60] as const;
export const MAX_BOOKING_REMINDER_MINUTES = 525600;
export const BOOKING_REMINDER_SCAN_MS = 5 * 60_000;
// Tolerate a delayed poll without replaying reminders from outside the grace window.
const BOOKING_REMINDER_GRACE_MS = 15 * 60_000;

export function bookingReminderMinutes(value: unknown): number[] {
  if (value == null) return [...DEFAULT_BOOKING_REMINDER_MINUTES];
  if (!Array.isArray(value) || value.length < 1 || value.length > 10
    || value.some((minutes) => !Number.isInteger(minutes) || minutes < 1 || minutes > MAX_BOOKING_REMINDER_MINUTES)
    || new Set(value).size !== value.length) {
    throw new BadRequestException('Укажи от одного до десяти разных напоминаний: от минуты до года.');
  }
  return [...value].sort((a, b) => b - a);
}

export function dueBookingReminders(
  offsets: readonly number[],
  startsAtMs: number,
  nowMs: number,
  createdAtMs: number,
): number[] {
  if (startsAtMs <= nowMs) return [];
  return [...offsets].sort((a, b) => b - a).filter((offset) => {
    const dueAt = startsAtMs - offset * 60_000;
    return dueAt <= nowMs && dueAt >= createdAtMs && nowMs - dueAt < BOOKING_REMINDER_GRACE_MS;
  });
}
