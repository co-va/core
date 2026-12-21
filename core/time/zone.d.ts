export function zonedDateTimeToDate(value: unknown, timeZone?: string): Date | null;
export function zonedDateTimeParts(value?: Date | string | number, timeZone?: string): {
  date: string; time: string; hour: number; minute: number; second: number; minuteOfDay: number;
};
