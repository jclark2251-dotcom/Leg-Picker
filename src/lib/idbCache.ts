import type {
  CachedBoxscoreDoc,
  DailyApiMetrics,
  GameEvent,
  GameLogEntry,
  ScheduleDoc,
  TeamDayDoc,
} from '../types';
import { auDay } from './dates';

const DB_NAME = 'leg-picker-cache-v1';
const DB_VERSION = 1;
const STORE_GAMES = 'games';
const STORE_TEAM_DAY = 'teamDay';
const STORE_SCHEDULES = 'schedules';
const STORE_BOXSCORES = 'boxscores';
const STORE_METRICS = 'metrics';

const DEVICE_TTL_MS = 36 * 60 * 60 * 1000; // Keep last ~1.5 days for instant reopen

interface CachedGamesRecord {
  day: string;
  events: GameEvent[];
  updatedAt: number;
}

interface CachedMetricsRecord extends DailyApiMetrics {
  day: string;
}

let dbPromise: Promise<IDBDatabase | null> | null = null;

function openCacheDb(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === 'undefined') return Promise.resolve(null);
  if (dbPromise) return dbPromise;

  dbPromise = new Promise((resolve) => {
    try {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE_GAMES)) {
          db.createObjectStore(STORE_GAMES, { keyPath: 'day' });
        }
        if (!db.objectStoreNames.contains(STORE_TEAM_DAY)) {
          db.createObjectStore(STORE_TEAM_DAY, { keyPath: 'docId' });
        }
        if (!db.objectStoreNames.contains(STORE_SCHEDULES)) {
          db.createObjectStore(STORE_SCHEDULES, { keyPath: 'teamId' });
        }
        if (!db.objectStoreNames.contains(STORE_BOXSCORES)) {
          db.createObjectStore(STORE_BOXSCORES, { keyPath: 'eid' });
        }
        if (!db.objectStoreNames.contains(STORE_METRICS)) {
          db.createObjectStore(STORE_METRICS, { keyPath: 'day' });
        }
      };
      req.onsuccess = () => {
        const db = req.result;
        db.onversionchange = () => {
          try {
            db.close();
          } catch {
            // ignore
          }
          dbPromise = null;
        };
        db.onclose = () => {
          dbPromise = null;
        };
        resolve(db);
      };
      req.onerror = () => {
        dbPromise = null;
        resolve(null);
      };
    } catch {
      dbPromise = null;
      resolve(null);
    }
  });
  return dbPromise;
}

async function idbGet<T>(storeName: string, key: string): Promise<T | null> {
  const db = await openCacheDb();
  if (!db) return null;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(storeName, 'readonly');
      const store = tx.objectStore(storeName);
      const req = store.get(key);
      req.onsuccess = () => resolve((req.result as T | undefined) ?? null);
      req.onerror = () => resolve(null);
      tx.onabort = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

async function idbPut<T>(storeName: string, value: T): Promise<void> {
  const db = await openCacheDb();
  if (!db) return;
  await new Promise<void>((resolve) => {
    try {
      const tx = db.transaction(storeName, 'readwrite');
      const store = tx.objectStore(storeName);
      store.put(value);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
      tx.onabort = () => resolve();
    } catch {
      resolve();
    }
  });
}

async function idbGetAll<T>(storeName: string): Promise<T[]> {
  const db = await openCacheDb();
  if (!db) return [];
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(storeName, 'readonly');
      const store = tx.objectStore(storeName);
      const req = store.getAll();
      req.onsuccess = () => resolve((req.result as T[]) || []);
      req.onerror = () => resolve([]);
      tx.onabort = () => resolve([]);
    } catch {
      resolve([]);
    }
  });
}

export async function idbGetGames(day: string): Promise<CachedGamesRecord | null> {
  const rec = await idbGet<CachedGamesRecord>(STORE_GAMES, day);
  if (!rec || Date.now() - rec.updatedAt > DEVICE_TTL_MS) return null;
  return rec;
}

export async function idbSaveGames(day: string, events: GameEvent[], updatedAt = Date.now()): Promise<void> {
  await idbPut<CachedGamesRecord>(STORE_GAMES, { day, events, updatedAt });
}

export async function idbGetTeamDay(docId: string): Promise<TeamDayDoc | null> {
  const rec = await idbGet<TeamDayDoc>(STORE_TEAM_DAY, docId);
  if (!rec || Date.now() - rec.updatedAt > DEVICE_TTL_MS) return null;
  const values = Object.values(rec.gamelogs || {});
  const sample = values.find((a) => Array.isArray(a) && a.length > 0);
  const hasDefStats = sample && sample.some((g) => typeof g.BLK === 'number' && typeof g.STL === 'number');
  if (!hasDefStats) return null;
  return rec;
}

export async function idbSaveTeamDay(doc: TeamDayDoc): Promise<void> {
  await idbPut<TeamDayDoc>(STORE_TEAM_DAY, doc);
}

export async function idbGetSchedule(teamId: string): Promise<ScheduleDoc | null> {
  const rec = await idbGet<ScheduleDoc>(STORE_SCHEDULES, teamId);
  if (!rec || Date.now() - rec.updatedAt > DEVICE_TTL_MS) return null;
  return rec;
}

export async function idbSaveSchedule(doc: ScheduleDoc): Promise<void> {
  await idbPut<ScheduleDoc>(STORE_SCHEDULES, doc);
}

export async function idbGetBoxscore(eid: string): Promise<CachedBoxscoreDoc | null> {
  return idbGet<CachedBoxscoreDoc>(STORE_BOXSCORES, eid);
}

export async function idbSaveBoxscore(doc: CachedBoxscoreDoc): Promise<void> {
  await idbPut<CachedBoxscoreDoc>(STORE_BOXSCORES, doc);
}

export async function idbIncrementClientCacheHit(kind: 'espnCached' | 'espnLive' | 'oddsCached' | 'oddsLive', count = 1): Promise<void> {
  const day = auDay(new Date());
  const existing = (await idbGet<CachedMetricsRecord>(STORE_METRICS, day)) || {
    day,
    espnLive: 0,
    espnCached: 0,
    oddsLive: 0,
    oddsCached: 0,
  };
  existing[kind] += count;
  await idbPut<CachedMetricsRecord>(STORE_METRICS, existing);
}

export async function idbGetClientMetrics(): Promise<Record<string, DailyApiMetrics>> {
  const all = await idbGetAll<CachedMetricsRecord>(STORE_METRICS);
  const out: Record<string, DailyApiMetrics> = {};
  for (const row of all) {
    out[row.day] = {
      espnLive: row.espnLive || 0,
      espnCached: row.espnCached || 0,
      oddsLive: row.oddsLive || 0,
      oddsCached: row.oddsCached || 0,
    };
  }
  return out;
}

export async function pruneExpiredDeviceCache(): Promise<void> {
  const db = await openCacheDb();
  if (!db) return;
  const cutoff = Date.now() - DEVICE_TTL_MS;
  const targets: Array<{ storeName: string; keyPath: string }> = [
    { storeName: STORE_GAMES, keyPath: 'day' },
    { storeName: STORE_TEAM_DAY, keyPath: 'docId' },
    { storeName: STORE_SCHEDULES, keyPath: 'teamId' },
  ];

  for (const { storeName, keyPath } of targets) {
    const records = await idbGetAll<
      Record<string, unknown> & { updatedAt?: number; gamelogs?: Record<string, GameLogEntry[]> }
    >(storeName);

    const keysToDelete: IDBValidKey[] = [];
    for (const val of records) {
      const key = val?.[keyPath];
      if (typeof key !== 'string' && typeof key !== 'number') continue;
      if (!val?.updatedAt || val.updatedAt < cutoff) {
        keysToDelete.push(key);
      } else if (storeName === STORE_TEAM_DAY) {
        const values = Object.values(val.gamelogs || {});
        const sample = values.find((a) => Array.isArray(a) && a.length > 0);
        const hasDefStats =
          sample && sample.some((g) => typeof g.BLK === 'number' && typeof g.STL === 'number');
        if (!hasDefStats) {
          keysToDelete.push(key);
        }
      }
    }

    if (keysToDelete.length === 0) continue;

    await new Promise<void>((resolve) => {
      try {
        const tx = db.transaction(storeName, 'readwrite');
        const store = tx.objectStore(storeName);
        for (const key of keysToDelete) {
          store.delete(key);
        }
        tx.oncomplete = () => resolve();
        tx.onerror = () => resolve();
        tx.onabort = () => resolve();
      } catch {
        resolve();
      }
    });
  }
}
