type Obj = Record<string, any>;
const obj = (v: unknown): Obj => v && typeof v === 'object' && !Array.isArray(v) ? v as Obj : {};
const arr = (v: unknown): any[] => Array.isArray(v) ? v : [];
export function validBookingDate(value: unknown): string {
  const s = String(value ?? '');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return '';
  const d = new Date(s + 'T00:00:00Z');
  return Number.isFinite(d.getTime()) && d.toISOString().slice(0, 10) === s ? s : '';
}
function minute(value: unknown) {
  const m = String(value ?? '').match(/^(\d\d):(\d\d)$/);
  if (!m || +m[1] > 23 || +m[2] > 59) return -1;
  return +m[1] * 60 + +m[2];
}
function localDate(now: Date, zone: string) {
  try {
    const parts = Object.fromEntries(new Intl.DateTimeFormat('en-CA', {timeZone: zone || 'Europe/Moscow', year:'numeric', month:'2-digit', day:'2-digit'}).formatToParts(now).map(p=>[p.type,p.value]));
    return `${parts.year}-${parts.month}-${parts.day}`;
  } catch { return now.toISOString().slice(0,10); }
}
export function preliminaryPeriod(settings: unknown, workplaceKey: string) {
  const rules = obj(obj(obj(settings).workplaceRules)[workplaceKey]);
  const from = validBookingDate(rules.preliminaryFrom), to = validBookingDate(rules.preliminaryTo);
  const count = (Date.parse(to)-Date.parse(from))/86400000;
  return rules.preliminaryEnabled === true && from && to && count >= 0 && count <= 366 ? {from,to} : null;
}
export function publishedDates(days: unknown, workplace: Obj, now = new Date()) {
  const today = localDate(now, workplace.timeZone);
  return [...new Set(arr(days).filter(d => String(d.workplaceId) === String(workplace.key))
    .filter(d=>{const start=minute(d.from || workplace.from), end=minute(d.to || workplace.to);return start>=0 && end>start;})
    .map(d=>validBookingDate(d.date)).filter(d=>d && d>=today))].sort();
}
export function preliminaryDates(settings: unknown, days: unknown, workplace: Obj, now = new Date()) {
  const period = preliminaryPeriod(settings, String(workplace.key));
  if (!period || workplace.visibleInPublicBooking === false) return [];
  const known = new Set(publishedDates(days, workplace, now));
  const today = localDate(now, workplace.timeZone);
  const result: string[] = [];
  for(let time=Date.parse(period.from); time<=Date.parse(period.to); time+=86400000) {
    const date=new Date(time).toISOString().slice(0,10);
    if(date>=today && !known.has(date)) result.push(date);
  }
  return result;
}
