import {
  BoxPlayerStat,
  BoxScoreResult,
  GameContext,
  GameEvent,
  GameLogEntry,
  PlayerInfo,
  STAT_KEYS,
  StatKey,
  TeamDefenseMap,
  TeamInfo,
} from '../types';
import { auDay } from './dates';

export const ESPN_BASE = 'https://site.api.espn.com/apis/site/v2/sports/basketball/nba';
export const ESPN_GAMELOG = 'https://site.web.api.espn.com/apis/common/v3/sports/basketball/nba/athletes/';

async function fetchJson<T>(url: string): Promise<T> {
  const r = await fetch(url);
  if (!r.ok) throw new Error(`${r.status} ${url}`);
  return (await r.json()) as T;
}

export async function runPool<T>(items: T[], fn: (item: T) => Promise<void>, concurrency = 6): Promise<void> {
  let i = 0;
  await Promise.all(
    Array.from({ length: concurrency }, async () => {
      while (i < items.length) {
        const idx = i++;
        await fn(items[idx]);
      }
    })
  );
}

export function teamLogoUrl(abbr: string, dark = false): string {
  const k = String(abbr || '').toLowerCase();
  return `https://a.espncdn.com/i/teamlogos/nba/${dark ? '500-dark' : '500'}/${k}.png`;
}

export function playerHeadshotUrl(pid: string): string {
  return `https://a.espncdn.com/combiner/i?img=/i/headshots/nba/players/full/${pid}.png&w=96&h=70&scale=crop&cquality=40&location=origin`;
}

interface RawScoreboard {
  events?: Array<{
    id: string;
    date: string;
    shortName: string;
    status: { type: { completed: boolean; state: string } };
    competitions: Array<{
      competitors: Array<{
        team: { id: string; abbreviation: string; displayName: string };
      }>;
    }>;
  }>;
}

export async function fetchGamesForDay(day: string): Promise<GameEvent[]> {
  const prev = new Date(new Date(`${day}T12:00:00Z`).getTime() - 864e5).toISOString().slice(0, 10);
  const res = await Promise.all([prev, day].map((x) => fetchJson<RawScoreboard>(`${ESPN_BASE}/scoreboard?dates=${x.replace(/-/g, '')}`)));
  const seen = new Set<string>();
  return res
    .flatMap((r) => r.events || [])
    .filter((e) => {
      if (seen.has(e.id)) return false;
      seen.add(e.id);
      return auDay(new Date(e.date)) === day;
    })
    .sort((a, b) => new Date(a.date).getTime() - new Date(b.date).getTime())
    .map((e) => ({
      id: e.id,
      shortName: e.shortName,
      date: e.date,
      completed: Boolean(e.status?.type?.completed),
      live: e.status?.type?.state === 'in',
      teams: (e.competitions?.[0]?.competitors || []).map((c) => ({
        id: String(c.team.id),
        abbr: c.team.abbreviation,
        name: c.team.displayName,
        players: [],
      })),
    }));
}

interface RawInjuryEntry {
  athlete?: {
    id?: string | number;
    uid?: string;
    links?: Array<{ href?: string }>;
    headshot?: { href?: string };
  };
  status?: string;
  type?: { description?: string };
  details?: { fantasyStatus?: { description?: string; displayDescription?: string } };
}

interface RawInjuries {
  injuries?: Array<{
    injuries?: RawInjuryEntry[];
  }>;
}

interface RawSummaryInjuries {
  injuries?: Array<{
    injuries?: RawInjuryEntry[];
  }>;
}

function extractAthleteId(athlete?: RawInjuryEntry['athlete']): string {
  if (!athlete) return '';
  if (athlete.id != null && String(athlete.id).trim()) {
    return String(athlete.id).trim();
  }
  if (athlete.uid) {
    const m = String(athlete.uid).match(/~a:(\d+)/);
    if (m) return m[1];
  }
  for (const link of athlete.links || []) {
    const href = link?.href || '';
    const m = href.match(/\/id\/(\d+)/) || href.match(/~a:(\d+)/);
    if (m) return m[1];
  }
  if (athlete.headshot?.href) {
    const m = athlete.headshot.href.match(/\/(\d+)\.png/);
    if (m) return m[1];
  }
  return '';
}

function extractInjuryStatus(entry: RawInjuryEntry): string {
  return (
    entry.status ||
    entry.details?.fantasyStatus?.displayDescription ||
    entry.type?.description ||
    ''
  ).trim();
}

export async function fetchInjuries(eid?: string): Promise<Map<string, string>> {
  const inj = new Map<string, string>();
  const [leagueRes, summaryRes] = await Promise.allSettled([
    fetchJson<RawInjuries>(`${ESPN_BASE}/injuries`),
    eid ? fetchJson<RawSummaryInjuries>(`${ESPN_BASE}/summary?event=${eid}`) : Promise.resolve(null),
  ]);

  if (leagueRes.status === 'fulfilled') {
    (leagueRes.value.injuries || []).forEach((tm) =>
      (tm.injuries || []).forEach((i) => {
        const pid = extractAthleteId(i.athlete);
        const st = extractInjuryStatus(i);
        if (pid && st) inj.set(pid, st);
      })
    );
  }

  if (summaryRes.status === 'fulfilled' && summaryRes.value) {
    (summaryRes.value.injuries || []).forEach((tm) =>
      (tm.injuries || []).forEach((i) => {
        const pid = extractAthleteId(i.athlete);
        const st = extractInjuryStatus(i);
        if (pid && st) inj.set(pid, st);
      })
    );
  }

  if (leagueRes.status === 'rejected' && (!eid || summaryRes.status === 'rejected')) {
    throw leagueRes.reason;
  }
  return inj;
}

interface RawRoster {
  athletes?: Array<{
    id: string | number;
    displayName: string;
    injuries?: Array<{ status?: string }>;
  }>;
}

export async function fetchTeamRoster(teamId: string, injuries: Map<string, string>): Promise<PlayerInfo[]> {
  const r = await fetchJson<RawRoster>(`${ESPN_BASE}/teams/${teamId}/roster`);
  return (r.athletes || []).map((a) => {
    const id = String(a.id);
    const rosterStatus = a.injuries?.find((x) => x?.status)?.status || '';
    return {
      id,
      name: a.displayName,
      st: injuries.get(id) || rosterStatus,
    };
  });
}

interface RawGameLog {
  labels?: string[];
  events?: Record<string, { gameDate?: string }>;
  seasonTypes?: Array<{
    categories?: Array<{
      events?: Array<{
        eventId: string;
        stats?: string[];
      }>;
    }>;
  }>;
}

export function parseGamelog(j: RawGameLog): GameLogEntry[] {
  const L = j.labels || [];
  const ix = (k: string) => L.indexOf(k);
  const ev = j.events || {};
  const m: GameLogEntry[] = [];
  (j.seasonTypes || []).forEach((st) =>
    (st.categories || []).forEach((c) =>
      (c.events || []).forEach((e) => {
        const s = e.stats || [];
        const min = parseFloat(s[ix('MIN')]);
        if (!(min > 0)) return;
        m.push({
          id: String(e.eventId),
          d: ev[e.eventId]?.gameDate || '',
          MIN: min,
          PTS: +s[ix('PTS')] || 0,
          AST: +s[ix('AST')] || 0,
          REB: +s[ix('REB')] || 0,
          '3PM': parseInt(String(s[ix('3PT')]).split('-')[0], 10) || 0,
        });
      })
    )
  );
  return m.sort((a, b) => b.d.localeCompare(a.d));
}

export async function fetchPlayerGamelog(playerId: string): Promise<GameLogEntry[]> {
  const j = await fetchJson<RawGameLog>(`${ESPN_GAMELOG}${playerId}/gamelog`);
  return parseGamelog(j);
}

interface RawSummary {
  header?: {
    competitions?: Array<{
      status?: { type?: { completed?: boolean; state?: string; shortDetail?: string; detail?: string } };
      competitors?: Array<{ team?: { abbreviation?: string }; score?: string }>;
    }>;
  };
  boxscore?: {
    players?: Array<{
      team?: { id?: string | number };
      statistics?: Array<{
        labels?: string[];
        athletes?: Array<{
          athlete?: { id?: string | number };
          stats?: string[];
          didNotPlay?: boolean;
        }>;
      }>;
    }>;
  };
  pickcenter?: Array<{
    spread?: number | string;
    details?: string;
  }>;
}

export async function fetchBoxscore(eid: string): Promise<BoxScoreResult> {
  const j = await fetchJson<RawSummary>(`${ESPN_BASE}/summary?event=${eid}`);
  const comp = j.header?.competitions?.[0];
  const t = comp?.status?.type || {};
  const done = t.completed === true || t.state === 'post';
  const score = (comp?.competitors || []).map((c) => `${c.team?.abbreviation || ''} ${c.score || 0}`).join(' - ');
  const m: Record<string, BoxPlayerStat> = {};
  (j.boxscore?.players || []).forEach((tm) => {
    const st = tm.statistics?.[0];
    if (!st) return;
    const L = st.labels || [];
    const ix = (k: string) => L.indexOf(k);
    (st.athletes || []).forEach((a) => {
      const x = a.stats || [];
      if (!a.athlete?.id) return;
      m[String(a.athlete.id)] = {
        dnp: !x.length || a.didNotPlay === true,
        PTS: +x[ix('PTS')] || 0,
        AST: +x[ix('AST')] || 0,
        REB: +x[ix('REB')] || 0,
        '3PM': parseInt(String(x[ix('3PT')]).split('-')[0], 10) || 0,
      };
    });
  });
  return {
    done,
    m,
    state: t.state || '',
    detail: t.shortDetail || t.detail || '',
    score,
  };
}

interface RawSchedule {
  events?: Array<{
    id: string;
    date: string;
    competitions?: Array<{ status?: { type?: { completed?: boolean } } }>;
  }>;
}

async function loadDefenseStats(
  teams: TeamInfo[],
  schedules: Array<RawSchedule | null>,
  onLog: (msg: string) => void
): Promise<TeamDefenseMap | null> {
  try {
    const isDone = (e: NonNullable<RawSchedule['events']>[number]) => e.competitions?.[0]?.status?.type?.completed;
    const ids = new Set<string>();
    schedules.forEach((j) => {
      if (!j?.events) return;
      j.events
        .filter(isDone)
        .sort((a, b) => new Date(b.date).getTime() - new Date(a.date).getTime())
        .slice(0, 8)
        .forEach((e) => ids.add(String(e.id)));
    });

    type GameTotals = { tid: string } & Record<StatKey, number>;
    const games: GameTotals[][] = [];
    await runPool(
      [...ids],
      async (id) => {
        try {
          const j = await fetchJson<RawSummary>(`${ESPN_BASE}/summary?event=${id}`);
          const g: GameTotals[] = [];
          (j.boxscore?.players || []).forEach((tm) => {
            const st = tm.statistics?.[0];
            if (!st) return;
            const L = st.labels || [];
            const ix = (k: string) => L.indexOf(k);
            const T: GameTotals = { tid: String(tm.team?.id || ''), PTS: 0, REB: 0, AST: 0, '3PM': 0 };
            (st.athletes || []).forEach((a) => {
              const x = a.stats || [];
              if (!x.length) return;
              T.PTS += +x[ix('PTS')] || 0;
              T.REB += +x[ix('REB')] || 0;
              T.AST += +x[ix('AST')] || 0;
              T['3PM'] += parseInt(String(x[ix('3PT')]).split('-')[0], 10) || 0;
            });
            g.push(T);
          });
          if (g.length === 2) games.push(g);
        } catch {
          // skip failed boxscore
        }
      },
      6
    );

    if (games.length < 4) return null;
    const base = {} as Record<StatKey, number>;
    STAT_KEYS.forEach((k) => {
      base[k] = games.reduce((a, g) => a + g[0][k] + g[1][k], 0) / (games.length * 2);
    });

    const def: TeamDefenseMap = {};
    teams.forEach((x) => {
      const al = games
        .filter((g) => g.some((l) => l.tid === String(x.id)))
        .map((g) => g.find((l) => l.tid !== String(x.id)))
        .filter((v): v is GameTotals => Boolean(v));
      if (al.length < 3) return;
      const entry = { n: al.length } as { n: number } & Record<StatKey, { v: number; r: number }>;
      STAT_KEYS.forEach((k) => {
        const v = al.reduce((a, l) => a + l[k], 0) / al.length;
        entry[k] = { v, r: v / base[k] };
      });
      def[x.abbr] = entry;
    });
    return Object.keys(def).length ? def : null;
  } catch (e) {
    onLog(`Defence failed: ${(e as Error).message}`);
    return null;
  }
}

export async function fetchGameContext(
  teams: TeamInfo[],
  eid: string,
  start: string,
  onBaseReady: (ctx: GameContext) => void,
  onFullReady: (ctx: GameContext) => void,
  onLog: (msg: string) => void
): Promise<void> {
  const c: GameContext = { b2b: {}, spread: null, fav: '', def: null };
  let sch: Array<RawSchedule | null> = [];
  try {
    const st = new Date(start).getTime();
    sch = await Promise.all(teams.map((x) => fetchJson<RawSchedule>(`${ESPN_BASE}/teams/${x.id}/schedule`).catch(() => null)));
    sch.forEach((j, k) => {
      if (!j?.events) return;
      const prev = j.events
        .map((e) => ({
          d: new Date(e.date).getTime(),
          done: Boolean(e.competitions?.[0]?.status?.type?.completed),
        }))
        .filter((e) => e.done && e.d < st)
        .sort((a, b) => b.d - a.d)[0];
      if (prev && st - prev.d < 30 * 36e5) c.b2b[teams[k].abbr] = true;
    });
  } catch (e) {
    onLog(`Schedule failed: ${(e as Error).message}`);
  }
  try {
    const j = await fetchJson<RawSummary>(`${ESPN_BASE}/summary?event=${eid}`);
    const pc = j.pickcenter?.[0];
    if (pc && pc.spread != null && !isNaN(+pc.spread)) {
      c.spread = Math.abs(+pc.spread);
      const m = String(pc.details || '').match(/^([A-Z]{2,4})\s/);
      c.fav = m ? m[1] : '';
    }
  } catch (e) {
    onLog(`Spread failed: ${(e as Error).message}`);
  }
  onBaseReady({ ...c });
  const def = await loadDefenseStats(teams, sch, onLog);
  if (def) {
    onFullReady({ ...c, def });
  }
}
