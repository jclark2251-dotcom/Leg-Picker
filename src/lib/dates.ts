export const AU_TZ = 'Australia/Sydney';

export function auDay(d: Date): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: AU_TZ }).format(d);
}

export function fmtAuDateTime(iso?: string): string {
  if (!iso) return '';
  return new Intl.DateTimeFormat('en-AU', {
    timeZone: AU_TZ,
    weekday: 'short',
    day: 'numeric',
    month: 'short',
    hour: 'numeric',
    minute: '2-digit',
    hour12: true,
    timeZoneName: 'short',
  }).format(new Date(iso));
}

export function shiftDateStr(dayStr: string, offsetDays: number): string {
  const d = new Date(`${dayStr}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + offsetDays);
  return d.toISOString().slice(0, 10);
}

export function addDays(d: string, n: number): string {
  return new Date(new Date(`${d}T12:00:00Z`).getTime() + n * 864e5).toISOString().slice(0, 10);
}

export function weekStart(d: string): string {
  const dow = (new Date(`${d}T12:00:00Z`).getUTCDay() + 6) % 7;
  return addDays(d, -dow);
}

export function betDay(start?: string, id?: number): string {
  return auDay(new Date(start || id || Date.now()));
}
