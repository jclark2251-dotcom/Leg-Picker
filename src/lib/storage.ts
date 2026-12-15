import type { HotScanData, SavedBet, ThemeMode } from '../types';
import { auDay } from './dates';

function safeGet(key: string): string {
  try {
    return localStorage.getItem(key) || '';
  } catch {
    return '';
  }
}

function safeSet(key: string, val: string): void {
  try {
    localStorage.setItem(key, val);
  } catch {
    // ignore storage errors
  }
}

function safeRemove(key: string): void {
  try {
    localStorage.removeItem(key);
  } catch {
    // ignore
  }
}

export function getAllBetsRaw(): SavedBet[] {
  try {
    return JSON.parse(localStorage.getItem('bets') || '[]') as SavedBet[];
  } catch {
    return [];
  }
}

export function getActiveBets(): SavedBet[] {
  return getAllBetsRaw().filter((x) => !x.del);
}

export function saveAllBetsRaw(bets: SavedBet[]): void {
  localStorage.setItem('bets', JSON.stringify(bets));
}

export function mergeBets(a: SavedBet[], b: SavedBet[]): SavedBet[] {
  const m: Record<number, SavedBet> = {};
  [...a, ...b].forEach((x) => {
    const o = m[x.id];
    if (!o || (x.upd || 0) > (o.upd || 0)) m[x.id] = x;
  });
  return Object.values(m).sort((p, q) => q.id - p.id);
}

export function getOddsApiKey(): string {
  return safeGet('oak');
}

export function setOddsApiKey(key: string): void {
  const trimmed = key.trim();
  if (trimmed) safeSet('oak', trimmed);
  else safeRemove('oak');
}

export function isValidAppsScriptUrl(raw: string): boolean {
  try {
    const u = new URL(raw.trim());
    if (u.protocol !== 'https:') return false;
    const host = u.hostname.toLowerCase();
    return host === 'script.google.com' || host === 'script.googleusercontent.com';
  } catch {
    return false;
  }
}

export function isValidNtfyTopic(raw: string): boolean {
  return /^[a-zA-Z0-9_\-]{3,128}$/.test(raw.trim());
}

export function getSheetConfig(): { u: string; t: string } {
  const u = safeGet('shu');
  return { u: u && isValidAppsScriptUrl(u) ? u : '', t: safeGet('sht') };
}

export function setSheetConfig(url: string, token: string): void {
  const u = url.trim();
  const t = token.trim();
  if (u) {
    if (!isValidAppsScriptUrl(u)) {
      throw new Error('Sheet URL must be an HTTPS script.google.com web app URL.');
    }
    safeSet('shu', u);
  } else {
    safeRemove('shu');
  }
  if (t) safeSet('sht', t);
  else safeRemove('sht');
}

export function getStartingBankroll(): number {
  return +safeGet('bank0') || 0;
}

export function setStartingBankroll(val: number): void {
  if (val > 0) safeSet('bank0', String(val));
  else safeRemove('bank0');
}

export function getStakePct(): number {
  return +safeGet('stkpct') || 2;
}

export function setStakePct(val: number): void {
  if (val > 0 && val <= 100) safeSet('stkpct', String(val));
}

export function isLearnOn(): boolean {
  return safeGet('learn') !== 'off';
}

export function setLearnOn(on: boolean): void {
  safeSet('learn', on ? 'on' : 'off');
}

export function isConfSizeOn(): boolean {
  return safeGet('confsize') !== 'off';
}

export function setConfSizeOn(on: boolean): void {
  safeSet('confsize', on ? 'on' : 'off');
}

export const MIN_MULTI_LEGS = 3;
export const MAX_MULTI_LEGS_CAP = 8;
export const DEFAULT_MAX_MULTI_LEGS = 4;

export function clampMaxLegs(val: unknown): number {
  const n = Math.round(Number(val));
  if (!Number.isFinite(n)) return DEFAULT_MAX_MULTI_LEGS;
  return Math.min(MAX_MULTI_LEGS_CAP, Math.max(MIN_MULTI_LEGS, n));
}

export function getMaxLegs(): number {
  const raw = safeGet('maxlegs');
  return raw ? clampMaxLegs(raw) : DEFAULT_MAX_MULTI_LEGS;
}

export function setMaxLegs(val: number): void {
  const n = Math.round(Number(val));
  if (Number.isFinite(n) && n >= MIN_MULTI_LEGS && n <= MAX_MULTI_LEGS_CAP) {
    safeSet('maxlegs', String(n));
  }
}

export function isAlertsOn(): boolean {
  return safeGet('alerts') !== 'off';
}

export function setAlertsOn(on: boolean): void {
  safeSet('alerts', on ? 'on' : 'off');
}

export function isPhotosOn(): boolean {
  return safeGet('photos') !== 'off';
}

export function setPhotosOn(on: boolean): void {
  safeSet('photos', on ? 'on' : 'off');
}

export function getNtfyTopic(): string {
  const t = safeGet('ntfy');
  return t && isValidNtfyTopic(t) ? t : '';
}

export function setNtfyTopic(topic: string): void {
  const t = topic.trim();
  if (t) {
    if (!isValidNtfyTopic(t)) {
      throw new Error('ntfy topic must be 3–128 letters, numbers, underscores, or hyphens.');
    }
    safeSet('ntfy', t);
  } else {
    safeRemove('ntfy');
  }
}

export function getThemeMode(): ThemeMode {
  const m = safeGet('theme');
  if (m === 'light' || m === 'dark') return m;
  return 'system';
}

export function setThemeMode(mode: ThemeMode): void {
  safeSet('theme', mode);
}

export function getHotScanData(): HotScanData | null {
  try {
    const raw = localStorage.getItem('hot');
    if (!raw) return null;
    const d = JSON.parse(raw) as HotScanData;
    return d && d.day === auDay(new Date()) ? d : null;
  } catch {
    return null;
  }
}

export function saveHotScanData(data: HotScanData): void {
  localStorage.setItem('hot', JSON.stringify(data));
}

export function hasAlerted(key: string): boolean {
  try {
    const arr = JSON.parse(localStorage.getItem('alerted') || '[]') as string[];
    if (arr.includes(key)) return true;
    arr.push(key);
    localStorage.setItem('alerted', JSON.stringify(arr.slice(-400)));
    return false;
  } catch {
    return false;
  }
}
