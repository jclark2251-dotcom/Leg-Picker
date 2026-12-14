import { SavedBet } from '../types';
import {
  getAllBetsRaw,
  getSheetConfig,
  isValidAppsScriptUrl,
  isValidNtfyTopic,
  mergeBets,
  saveAllBetsRaw,
} from './storage';

export async function syncWithSheet(
  silent = false,
  currentBets?: SavedBet[],
  skipLocalWrite = false
): Promise<{ merged: SavedBet[]; syncedAt: string } | null> {
  const { u, t } = getSheetConfig();
  if (!u || !isValidAppsScriptUrl(u)) return null;
  const res = await fetch(`${u}?token=${encodeURIComponent(t)}`);
  const remote = (await res.json()) as { error?: string; bets?: SavedBet[] };
  if (remote.error) throw new Error(remote.error);

  const base = currentBets ?? getAllBetsRaw();
  const merged = mergeBets(remote.bets || [], base);
  if (!skipLocalWrite) {
    saveAllBetsRaw(merged);
  }
  await fetch(u, {
    method: 'POST',
    mode: 'no-cors',
    body: JSON.stringify({ token: t, bets: merged }),
  });

  return {
    merged,
    syncedAt: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
  };
}

export async function triggerMorningDigest(): Promise<void> {
  const { u, t } = getSheetConfig();
  if (!u || !isValidAppsScriptUrl(u)) {
    throw new Error('Connect a valid Google Apps Script HTTPS URL first (Settings → Google Sheet).');
  }
  const res = await fetch(`${u}?token=${encodeURIComponent(t)}&action=digest`);
  const r = (await res.json()) as { error?: string };
  if (r.error) throw new Error(r.error);
}

export async function sendNtfyTest(topic: string): Promise<void> {
  const trimmed = topic.trim();
  if (!isValidNtfyTopic(trimmed)) {
    throw new Error('Invalid ntfy topic');
  }
  const res = await fetch(`https://ntfy.sh/${encodeURIComponent(trimmed)}`, {
    method: 'POST',
    body: 'Test alert from Leg Picker. If you can see this on your lock screen, alerts are working.',
    headers: { Title: 'Leg Picker test' },
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
}
