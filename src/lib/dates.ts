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

export function fmtAuTimestamp(ts?: number | null): string {
  if (typeof ts !== 'number' || !Number.isFinite(ts) || ts <= 0) return 'Unavailable';
  return new Intl.DateTimeFormat('en-AU', {
    timeZone: AU_TZ,
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    second: '2-digit',
    hour12: true,
    timeZoneName: 'short',
  }).format(new Date(ts));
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

const US_ET_DAY_FMT = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York' });

export function usEtDay(d: Date): string {
  return US_ET_DAY_FMT.format(d);
}

/**
 * True if a team's immediately preceding game occurred on the previous NBA (US/Eastern)
 * calendar day or within 36 hours (real NBA B2Bs span ~22h to 32h; 1-day rest >= 39h).
 * Also tolerates schedules cached before yesterday's completed flag flipped to true as
 * long as the prior game tipped off at least 3 hours before targetStartMs.
 */
export function isScheduleBackToBack(
  events: Array<{ date: string; completed?: boolean }>,
  targetStartMs: number
): boolean {
  if (!Number.isFinite(targetStartMs) || !events?.length) return false;
  let prevMs = -Infinity;
  for (const e of events) {
    const ms = new Date(e.date).getTime();
    if (!Number.isFinite(ms) || ms >= targetStartMs) continue;
    const likelyPlayed = Boolean(e.completed) || targetStartMs - ms >= 3 * 36e5;
    if (likelyPlayed && ms > prevMs) {
      prevMs = ms;
    }
  }
  if (!Number.isFinite(prevMs)) return false;
  const diffMs = targetStartMs - prevMs;
  if (diffMs <= 0) return false;
  if (diffMs < 36 * 36e5) return true;
  const prevDay = usEtDay(new Date(prevMs));
  const curDay = usEtDay(new Date(targetStartMs));
  const dayDiff = Math.round(
    (new Date(`${curDay}T12:00:00Z`).getTime() - new Date(`${prevDay}T12:00:00Z`).getTime()) / 864e5
  );
  return dayDiff === 1 && diffMs < 42 * 36e5;
}

