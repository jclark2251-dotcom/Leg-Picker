import {
  BoxPlayerStat,
  BoxScoreResult,
  GameEvent,
  GameLogEntry,
  PlayerInfo,
  ScheduleEvent,
  StatKey,
  STAT_KEYS,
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

export async function fetchGamesForDayDirect(day: string): Promise<GameEvent[]> {
  const prev = new Date(new Date(`${day}T12:00:00Z`).getTime() - 864e5).toISOString().slice(0, 10);
  const res = await Promise.all(
    [prev, day].map((x) => fetchJson<RawScoreboard>(`${ESPN_BASE}/scoreboard?dates=${x.replace(/-/g, '')}`))
  );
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

export async function fetchInjuriesDirect(eid?: string): Promise<Map<string, string>> {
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

export async function fetchTeamRosterDirect(teamId: string, injuries: Map<string, string>): Promise<PlayerInfo[]> {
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
  events?: Record<
    string,
    {
      gameDate?: string;
      atVs?: string;
      opponent?: { id?: string | number; abbreviation?: string };
    }
  >;
  seasonTypes?: Array<{
    displayName?: string;
    categories?: Array<{
      events?: Array<{
        eventId: string;
        stats?: string[];
      }>;
    }>;
  }>;
}

export function parseGamelog(j: RawGameLog, maxCount = 25): GameLogEntry[] {
  const L = j.labels || [];
  const ix = (k: string) => L.indexOf(k);
  const pfIdx = ix('PF') >= 0 ? ix('PF') : ix('FOULS');
  const ev = j.events || {};
  const m: GameLogEntry[] = [];
  const seen = new Set<string>();
  const regTypes = (j.seasonTypes || []).filter((st) => !/preseason/i.test(st.displayName || ''));
  const sourceTypes = regTypes.length ? regTypes : j.seasonTypes || [];

  sourceTypes.forEach((st) =>
    (st.categories || []).forEach((c) =>
      (c.events || []).forEach((e) => {
        const eid = String(e.eventId || '');
        if (!eid || seen.has(eid)) return;
        const s = e.stats || [];
        const min = parseFloat(s[ix('MIN')]);
        if (!(min > 0)) return;
        seen.add(eid);
        const meta = ev[eid];
        const entry: GameLogEntry = {
          id: eid,
          d: meta?.gameDate || '',
          MIN: min,
          PTS: +s[ix('PTS')] || 0,
          AST: +s[ix('AST')] || 0,
          REB: +s[ix('REB')] || 0,
          '3PM': parseInt(String(s[ix('3PT')]).split('-')[0], 10) || 0,
          BLK: +s[ix('BLK')] || 0,
          STL: +s[ix('STL')] || 0,
        };
        if (pfIdx >= 0) entry.PF = parseInt(String(s[pfIdx] || '0'), 10) || 0;
        if (meta?.atVs === 'vs') entry.homeAway = 'home';
        else if (meta?.atVs === '@') entry.homeAway = 'away';
        if (meta?.opponent?.id != null) entry.oppId = String(meta.opponent.id);
        if (meta?.opponent?.abbreviation) entry.oppAbbr = String(meta.opponent.abbreviation);
        m.push(entry);
      })
    )
  );
  const sorted = m.sort((a, b) => b.d.localeCompare(a.d));
  return maxCount > 0 ? sorted.slice(0, maxCount) : sorted;
}

export async function fetchPlayerGamelogDirect(playerId: string): Promise<GameLogEntry[]> {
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

export async function fetchBoxscoreDirect(eid: string): Promise<BoxScoreResult> {
  const j = await fetchJson<RawSummary>(`${ESPN_BASE}/summary?event=${eid}`);
  const comp = j.header?.competitions?.[0];
  const t = comp?.status?.type || {};
  const done = t.completed === true || t.state === 'post';
  const comps = comp?.competitors || [];
  const score = comps.map((c) => `${c.team?.abbreviation || ''} ${c.score || 0}`).join(' - ');
  const margin =
    comps.length >= 2
      ? Math.abs((parseFloat(String(comps[0]?.score || '0')) || 0) - (parseFloat(String(comps[1]?.score || '0')) || 0))
      : undefined;
  const m: Record<string, BoxPlayerStat> = {};
  (j.boxscore?.players || []).forEach((tm) => {
    const st = tm.statistics?.[0];
    if (!st) return;
    const L = st.labels || [];
    const ix = (k: string) => L.indexOf(k);
    const minIdx = ix('MIN');
    const pfIdx = ix('PF') >= 0 ? ix('PF') : ix('FOULS');
    (st.athletes || []).forEach((a) => {
      const x = a.stats || [];
      if (!a.athlete?.id) return;
      const dnp = !x.length || a.didNotPlay === true;
      m[String(a.athlete.id)] = {
        dnp,
        MIN: dnp || minIdx < 0 ? 0 : parseFloat(String(x[minIdx] || '0')) || 0,
        PF: dnp || pfIdx < 0 ? 0 : parseInt(String(x[pfIdx] || '0'), 10) || 0,
        PTS: +x[ix('PTS')] || 0,
        AST: +x[ix('AST')] || 0,
        REB: +x[ix('REB')] || 0,
        '3PM': parseInt(String(x[ix('3PT')]).split('-')[0], 10) || 0,
        BLK: +x[ix('BLK')] || 0,
        STL: +x[ix('STL')] || 0,
      };
    });
  });
  return {
    done,
    m,
    state: t.state || '',
    detail: t.shortDetail || t.detail || '',
    score,
    margin,
  };
}

interface RawSchedule {
  events?: Array<{
    id: string;
    date: string;
    competitions?: Array<{
      status?: { type?: { completed?: boolean } };
      competitors?: Array<{
        homeAway?: 'home' | 'away';
        team?: { id?: string | number; abbreviation?: string };
      }>;
    }>;
  }>;
}

export async function fetchScheduleDirect(teamId: string): Promise<ScheduleEvent[]> {
  const j = await fetchJson<RawSchedule>(`${ESPN_BASE}/teams/${teamId}/schedule`);
  return (j.events || []).slice(0, 150).map((e) => {
    const comp = e.competitions?.[0];
    const competitors = comp?.competitors || [];
    const self = competitors.find((c) => String(c.team?.id || '') === String(teamId));
    const opp = competitors.find((c) => String(c.team?.id || '') !== String(teamId));
    return {
      id: String(e.id),
      date: String(e.date || ''),
      completed: Boolean(comp?.status?.type?.completed),
      homeAway: self?.homeAway,
      oppId: opp?.team?.id != null ? String(opp.team.id) : undefined,
      oppAbbr: opp?.team?.abbreviation ? String(opp.team.abbreviation) : undefined,
    };
  });
}

export async function fetchEventSummaryTeamTotalsDirect(
  eid: string
): Promise<Array<{ tid: string } & Record<StatKey, number>> | null> {
  try {
    const j = await fetchJson<RawSummary>(`${ESPN_BASE}/summary?event=${eid}`);
    const g: Array<{ tid: string } & Record<StatKey, number>> = [];
    (j.boxscore?.players || []).forEach((tm) => {
      const st = tm.statistics?.[0];
      if (!st) return;
      const L = st.labels || [];
      const ix = (k: string) => L.indexOf(k);
      const T = { tid: String(tm.team?.id || '') } as { tid: string } & Record<StatKey, number>;
      STAT_KEYS.forEach((k) => { T[k] = 0; });
      (st.athletes || []).forEach((a) => {
        const x = a.stats || [];
        if (!x.length) return;
        T.PTS += +x[ix('PTS')] || 0;
        T.REB += +x[ix('REB')] || 0;
        T.AST += +x[ix('AST')] || 0;
        T['3PM'] += parseInt(String(x[ix('3PT')]).split('-')[0], 10) || 0;
        T.BLK += +x[ix('BLK')] || 0;
        T.STL += +x[ix('STL')] || 0;
      });
      g.push(T);
    });
    return g.length === 2 ? g : null;
  } catch {
    return null;
  }
}

export async function fetchSpreadDirect(eid: string): Promise<{ spread: number | null; fav: string }> {
  const j = await fetchJson<RawSummary>(`${ESPN_BASE}/summary?event=${eid}`);
  const pc = j.pickcenter?.[0];
  if (pc && pc.spread != null && !isNaN(+pc.spread)) {
    const m = String(pc.details || '').match(/^([A-Z]{2,4})\s/);
    return { spread: Math.abs(+pc.spread), fav: m ? m[1] : '' };
  }
  return { spread: null, fav: '' };
}
