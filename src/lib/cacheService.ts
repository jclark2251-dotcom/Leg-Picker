import {
  STAT_KEYS,
  type ApiMetricsSnapshot,
  type CachedBoxscoreDoc,
  type DailyApiMetrics,
  type GameContext,
  type GameEvent,
  type GameLogEntry,
  type PlayerInfo,
  type ScheduleDoc,
  type StatKey,
  type TeamDayDoc,
  type TeamDefenseMap,
  type TeamInfo,
} from '../types';
import { auDay, isScheduleBackToBack } from './dates';
import {
  fetchBoxscoreDirect,
  fetchGamesForDayDirect,
  fetchInjuriesDirect,
  fetchPlayerGamelogDirect,
  fetchScheduleDirect,
  fetchSpreadDirect,
  fetchTeamRosterDirect,
  runPool,
} from './espn';
import {
  getFirebaseIdToken,
  getFirestoreBoxscore,
  getFirestoreSchedule,
  getFirestoreTeamDay,
  saveFirestoreBoxscore,
  saveFirestoreSchedule,
  saveFirestoreTeamDay,
} from './firebase';
import { hasConfirmedBoxscoreStats } from './shadowLog';
import {
  idbGetBoxscore,
  idbGetClientMetrics,
  idbGetGames,
  idbGetSchedule,
  idbGetTeamDay,
  idbIncrementClientCacheHit,
  idbSaveBoxscore,
  idbSaveGames,
  idbSaveSchedule,
  idbSaveTeamDay,
  pruneExpiredDeviceCache,
} from './idbCache';

const TWELVE_HOURS_MS = 12 * 60 * 60 * 1000;

void pruneExpiredDeviceCache();

async function authFetchJson<T>(url: string, init?: RequestInit): Promise<T> {
  const token = await getFirebaseIdToken();
  if (!token) {
    throw new Error('No auth token');
  }
  const headers = new Headers(init?.headers);
  headers.set('Authorization', `Bearer ${token}`);
  if (init?.body && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }
  const res = await fetch(url, { ...init, headers });
  if (!res.ok) {
    throw new Error(`${res.status} ${url}`);
  }
  return (await res.json()) as T;
}

export async function getGamesWithCache(
  day: string,
  options: {
    forceRefresh?: boolean;
    onCached?: (events: GameEvent[]) => void;
  } = {}
): Promise<GameEvent[]> {
  let cachedEvents: GameEvent[] | null = null;
  const idbRec = await idbGetGames(day);
  if (idbRec && idbRec.events) {
    cachedEvents = idbRec.events;
    void idbIncrementClientCacheHit('espnCached', 2);
    options.onCached?.(idbRec.events);
  }

  try {
    const q = new URLSearchParams({ day });
    if (options.forceRefresh) q.set('refresh', '1');
    const serverRes = await authFetchJson<{
      events: GameEvent[];
      cached: boolean;
      updatedAt: number;
    }>(`/api/cache/games?${q.toString()}`);

    await idbSaveGames(day, serverRes.events, serverRes.updatedAt || Date.now());
    return serverRes.events;
  } catch {
    try {
      void idbIncrementClientCacheHit('espnLive', 2);
      const direct = await fetchGamesForDayDirect(day);
      await idbSaveGames(day, direct, Date.now());
      return direct;
    } catch (err) {
      if (cachedEvents) return cachedEvents;
      throw err;
    }
  }
}

export async function getInjuriesWithCache(eid?: string): Promise<Map<string, string>> {
  try {
    const q = eid ? `?eid=${encodeURIComponent(eid)}` : '';
    const res = await authFetchJson<{
      entries: Array<[string, string]>;
      cached: boolean;
    }>(`/api/live/injuries${q}`);
    return new Map(res.entries || []);
  } catch {
    void idbIncrementClientCacheHit('espnLive', eid ? 2 : 1);
    return fetchInjuriesDirect(eid);
  }
}

export function teamDayHasDefensiveStats(doc: TeamDayDoc | null | undefined): boolean {
  if (!doc || !doc.gamelogs || !doc.roster?.length) return false;
  const values = Object.values(doc.gamelogs);
  if (!values.length) return false;
  const sample = values.find((logs) => Array.isArray(logs) && logs.length > 0);
  if (!sample || !sample.length) return false;
  return sample.slice(0, 5).some((g) => g && typeof g.BLK === 'number' && typeof g.STL === 'number');
}

export async function getTeamDayWithCache(
  day: string,
  team: Pick<TeamInfo, 'id' | 'abbr' | 'name'>,
  options: {
    onCached?: (doc: TeamDayDoc) => void;
    forceRefresh?: boolean;
  } = {}
): Promise<TeamDayDoc> {
  const docId = `${day}_${team.id}`;
  const now = Date.now();

  // 1. Per-device IndexedDB first (instant load)
  const localDoc = await idbGetTeamDay(docId);
  const localHasStats = teamDayHasDefensiveStats(localDoc);
  const localValid =
    Boolean(localDoc) &&
    Object.keys(localDoc!.gamelogs || {}).length > 0 &&
    localDoc!.roster.length > 0 &&
    localHasStats;

  if (localDoc && localValid) {
    options.onCached?.(localDoc);
    if (!options.forceRefresh && now - localDoc.updatedAt < TWELVE_HOURS_MS) {
      void idbIncrementClientCacheHit('espnCached', 1 + localDoc.roster.length);
      return localDoc;
    }
  }

  // 2. Firestore shared teamDay doc (< 12h old, raw data only)
  if (!options.forceRefresh) {
    const fsDoc = await getFirestoreTeamDay(docId);
    const fsHasStats = teamDayHasDefensiveStats(fsDoc);
    const fsFresh =
      Boolean(fsDoc) &&
      now - fsDoc!.updatedAt < TWELVE_HOURS_MS &&
      fsDoc!.roster.length > 0 &&
      Object.keys(fsDoc!.gamelogs || {}).length > 0 &&
      fsHasStats;

    if (fsDoc && fsFresh) {
      void idbIncrementClientCacheHit('espnCached', 1 + fsDoc.roster.length);
      await idbSaveTeamDay(fsDoc);
      // Warm server cache cleanly in background if needed
      void authFetchJson('/api/cache/team-day', {
        method: 'POST',
        body: JSON.stringify(fsDoc),
      }).catch(() => {});
      return fsDoc;
    }
  }

  // 3. Server shared cache (pre-warmed at 6am Sydney + 30m post-game) or ESPN fetch
  try {
    const q = new URLSearchParams({
      day,
      teamId: team.id,
      abbr: team.abbr || '',
      name: team.name || '',
    });
    if (options.forceRefresh) q.set('refresh', '1');
    const serverRes = await authFetchJson<{ doc: TeamDayDoc; cached: boolean }>(
      `/api/cache/team-day?${q.toString()}`
    );
    const serverDoc = serverRes.doc;
    if (teamDayHasDefensiveStats(serverDoc)) {
      await idbSaveTeamDay(serverDoc);
      void saveFirestoreTeamDay(serverDoc);
    }
    return serverDoc;
  } catch {
    // Direct ESPN fallback if server proxy unavailable
    void idbIncrementClientCacheHit('espnLive', 1);
    const roster: PlayerInfo[] = await fetchTeamRosterDirect(team.id, new Map());
    const gamelogs: Record<string, GameLogEntry[]> = {};
    await runPool(
      roster,
      async (p) => {
        try {
          void idbIncrementClientCacheHit('espnLive', 1);
          const lg = await fetchPlayerGamelogDirect(p.id);
          gamelogs[p.id] = lg.slice(0, 25);
        } catch {
          // skip failed gamelog
        }
      },
      6
    );
    const built: TeamDayDoc = {
      docId,
      teamId: team.id,
      day,
      abbr: team.abbr,
      name: team.name,
      roster: roster.map((p) => ({ id: p.id, name: p.name, st: p.st })),
      gamelogs,
      updatedAt: Date.now(),
    };
    await idbSaveTeamDay(built);
    void saveFirestoreTeamDay(built);
    return built;
  }
}

export async function getScheduleWithCache(
  teamId: string,
  abbr = ''
): Promise<ScheduleDoc | null> {
  const now = Date.now();

  const local = await idbGetSchedule(teamId);
  if (local && now - local.updatedAt < TWELVE_HOURS_MS && local.events.length > 0) {
    void idbIncrementClientCacheHit('espnCached', 1);
    return local;
  }

  const fsDoc = await getFirestoreSchedule(teamId);
  if (fsDoc && now - fsDoc.updatedAt < TWELVE_HOURS_MS && fsDoc.events.length > 0) {
    void idbIncrementClientCacheHit('espnCached', 1);
    await idbSaveSchedule(fsDoc);
    return fsDoc;
  }

  try {
    const res = await authFetchJson<{ doc: ScheduleDoc; cached: boolean }>(
      `/api/cache/schedules?teamId=${encodeURIComponent(teamId)}`
    );
    await idbSaveSchedule(res.doc);
    void saveFirestoreSchedule(res.doc);
    return res.doc;
  } catch {
    try {
      void idbIncrementClientCacheHit('espnLive', 1);
      const events = await fetchScheduleDirect(teamId);
      const built: ScheduleDoc = {
        teamId,
        abbr,
        events,
        updatedAt: Date.now(),
      };
      await idbSaveSchedule(built);
      void saveFirestoreSchedule(built);
      return built;
    } catch {
      return local || fsDoc || null;
    }
  }
}

export async function getBoxscoreWithCache(
  eid: string,
  options?: { forceRefresh?: boolean }
): Promise<CachedBoxscoreDoc & { spread?: number | null; fav?: string }> {
  const forceRefresh = options?.forceRefresh ?? false;

  // 1. IndexedDB finished boxscore with confirmed player stats (never expires)
  const local = await idbGetBoxscore(eid);
  if (local && hasConfirmedBoxscoreStats(local)) {
    void idbIncrementClientCacheHit('espnCached', 1);
    return local;
  }

  // 2. Firestore permanent boxscore with confirmed player stats (never expires)
  const fsBox = await getFirestoreBoxscore(eid);
  if (fsBox && hasConfirmedBoxscoreStats(fsBox)) {
    void idbIncrementClientCacheHit('espnCached', 1);
    await idbSaveBoxscore(fsBox);
    return fsBox;
  }

  // 3. Server cache / live summary -> ESPN fallback
  try {
    const res = await authFetchJson<{
      doc: CachedBoxscoreDoc;
      cached: boolean;
      spread?: number | null;
      fav?: string;
    }>(`/api/cache/boxscore?eid=${encodeURIComponent(eid)}${forceRefresh ? '&refresh=1' : ''}`);
    if (hasConfirmedBoxscoreStats(res.doc)) {
      await idbSaveBoxscore(res.doc);
      void saveFirestoreBoxscore(res.doc);
    }
    return { ...res.doc, spread: res.spread, fav: res.fav };
  } catch (serverErr) {
    try {
      void idbIncrementClientCacheHit('espnLive', 1);
      const direct = await fetchBoxscoreDirect(eid);
      const built: CachedBoxscoreDoc = {
        eid,
        ...direct,
        updatedAt: Date.now(),
      };
      if (hasConfirmedBoxscoreStats(built)) {
        await idbSaveBoxscore(built);
        void saveFirestoreBoxscore(built);
      }
      return built;
    } catch {
      if (local && local.done) return local;
      if (fsBox && fsBox.done) return fsBox;
      throw serverErr;
    }
  }
}

export async function fetchApiMetricsSummary(): Promise<ApiMetricsSnapshot> {
  const today = auDay(new Date());
  const localMetrics = await idbGetClientMetrics();
  let serverSnapshot: ApiMetricsSnapshot | null = null;
  try {
    serverSnapshot = await authFetchJson<ApiMetricsSnapshot>('/api/metrics/api-calls');
  } catch {
    serverSnapshot = null;
  }

  const allDays = new Set<string>([
    today,
    ...Object.keys(localMetrics),
    ...Object.keys(serverSnapshot?.days || {}),
  ]);
  const mergedDays: Record<string, DailyApiMetrics> = {};
  for (const d of allDays) {
    const sv = serverSnapshot?.days?.[d];
    const lc = localMetrics[d];
    mergedDays[d] = {
      espnLive: (sv?.espnLive || 0) + (lc?.espnLive || 0),
      espnCached: (sv?.espnCached || 0) + (lc?.espnCached || 0),
      oddsLive: sv?.oddsLive || lc?.oddsLive || 0,
      oddsCached: (sv?.oddsCached || 0) + (lc?.oddsCached || 0),
    };
  }

  return {
    today,
    days: mergedDays,
    isAdmin: serverSnapshot?.isAdmin,
    oddsQuota: serverSnapshot?.oddsQuota,
    dailyOddsBudget: serverSnapshot?.dailyOddsBudget,
    scheduler: serverSnapshot?.scheduler,
  };
}

async function loadDefenseStatsWithCache(
  day: string,
  teams: TeamInfo[],
  schedules: Array<ScheduleDoc | null>,
  onLog: (msg: string) => void
): Promise<TeamDefenseMap | null> {
  try {
    const teamEventPairs: Array<{ team: TeamInfo; eid: string }> = [];
    const seen = new Set<string>();
    schedules.forEach((sch, idx) => {
      const tm = teams[idx];
      if (!sch?.events || !tm) return;
      sch.events
        .filter((e) => e.completed)
        .sort((a, b) => new Date(b.date).getTime() - new Date(a.date).getTime())
        .slice(0, 8)
        .forEach((e) => {
          teamEventPairs.push({ team: tm, eid: String(e.id) });
          seen.add(String(e.id));
        });
    });

    if (!seen.size) return null;

    // Fetch raw teamDay docs (cached in IDB/Firestore/server) to map players to teams
    const teamDocs = await Promise.all(
      teams.map((tm) => getTeamDayWithCache(day, tm).catch(() => null))
    );
    const rosterByTeamId = new Map<string, Set<string>>();
    teams.forEach((tm, idx) => {
      const rosterIds = new Set<string>(
        (teamDocs[idx]?.roster || tm.players || []).map((p) => p.id)
      );
      rosterByTeamId.set(String(tm.id), rosterIds);
    });

    type GameTotals = { tid: string } & Record<StatKey, number>;
    const boxMap = new Map<string, CachedBoxscoreDoc>();
    await runPool(
      [...seen],
      async (eid) => {
        try {
          const bx = await getBoxscoreWithCache(eid);
          boxMap.set(eid, bx);
        } catch {
          // skip failed boxscore
        }
      },
      6
    );

    const games: GameTotals[][] = [];
    for (const { team, eid } of teamEventPairs) {
      const bx = boxMap.get(eid);
      const rosterIds = rosterByTeamId.get(String(team.id));
      if (!bx || !rosterIds?.size) continue;

      const createZeroTotals = (tid: string): GameTotals => {
        const gt = { tid } as GameTotals;
        STAT_KEYS.forEach((k) => {
          gt[k] = 0;
        });
        return gt;
      };
      const selfTotals = createZeroTotals(String(team.id));
      const oppTotals = createZeroTotals(`opp_${team.id}_${eid}`);
      let oppCount = 0;

      for (const [pid, st] of Object.entries(bx.m || {})) {
        if (st.dnp) continue;
        const target = rosterIds.has(pid) ? selfTotals : oppTotals;
        if (!rosterIds.has(pid)) oppCount++;
        STAT_KEYS.forEach((k) => {
          target[k] += (st[k] as number) || 0;
        });
      }

      if (oppCount > 0 && oppTotals.PTS > 0) {
        games.push([selfTotals, oppTotals]);
      }
    }

    if (games.length < 4) return null;
    const base = {} as Record<StatKey, number>;
    STAT_KEYS.forEach((k) => {
      base[k] = games.reduce((a, g) => a + g[0][k] + g[1][k], 0) / (games.length * 2);
    });

    const def: TeamDefenseMap = {};
    teams.forEach((x) => {
      const al = games
        .filter((g) => g[0].tid === String(x.id))
        .map((g) => g[1]);
      if (al.length < 3) return;
      const entry = { n: al.length } as { n: number } & Record<StatKey, { v: number; r: number }>;
      STAT_KEYS.forEach((k) => {
        const v = al.reduce((a, l) => a + l[k], 0) / al.length;
        entry[k] = { v, r: base[k] > 0 ? v / base[k] : 1 };
      });
      def[x.abbr] = entry;
    });
    return Object.keys(def).length ? def : null;
  } catch (e) {
    onLog(`Defence failed: ${(e as Error).message}`);
    return null;
  }
}

export async function fetchGameContextWithCache(
  teams: TeamInfo[],
  eid: string,
  start: string,
  onBaseReady: (ctx: GameContext) => void,
  onFullReady: (ctx: GameContext) => void,
  onLog: (msg: string) => void
): Promise<void> {
  const c: GameContext = { b2b: {}, spread: null, fav: '', def: null };
  const day = auDay(start ? new Date(start) : new Date());
  let sch: Array<ScheduleDoc | null> = [];

  try {
    const st = new Date(start).getTime();
    sch = await Promise.all(
      teams.map((x) => getScheduleWithCache(x.id, x.abbr).catch(() => null))
    );
    sch.forEach((j, k) => {
      if (!j?.events || !teams[k]) return;
      if (isScheduleBackToBack(j.events, st)) {
        c.b2b[teams[k].abbr] = true;
      }
    });
  } catch (e) {
    onLog(`Schedule failed: ${(e as Error).message}`);
  }

  try {
    const bx = await getBoxscoreWithCache(eid);
    if (bx.spread != null) {
      c.spread = bx.spread;
      c.fav = bx.fav || '';
    } else if (!bx.done) {
      const sp = await fetchSpreadDirect(eid);
      c.spread = sp.spread;
      c.fav = sp.fav;
    }
  } catch (e) {
    onLog(`Spread failed: ${(e as Error).message}`);
  }

  onBaseReady({ ...c });
  const def = await loadDefenseStatsWithCache(day, teams, sch, onLog);
  if (def) {
    onFullReady({ ...c, def });
  }
}

