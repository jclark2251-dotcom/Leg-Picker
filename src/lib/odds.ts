import {
  Bookmaker,
  CandidateLeg,
  OddsQuotaInfo,
  OddsSnapshotDoc,
  ResearchAggregateDoc,
  SavedBet,
  ShadowLegLog,
  StatKey,
  TeamInfo,
} from '../types';
import { getFirebaseIdToken } from './firebase';
import { applyShadowClosingPrices, mergeShadowLogsFromServer } from './shadowLog';

export const MARKET_KEYS: Record<StatKey, string> = {
  PTS: 'player_points_alternate',
  AST: 'player_assists_alternate',
  REB: 'player_rebounds_alternate',
  '3PM': 'player_threes_alternate',
  BLK: 'player_blocks_alternate',
  STL: 'player_steals_alternate',
};

export function normalizePlayerName(s: string): string {
  return String(s)
    .toLowerCase()
    .normalize('NFD')
    .replace(/[^a-z ]/g, '')
    .replace(/ (jr|sr|ii|iii|iv)$/, '')
    .trim();
}

export async function fetchOddsServerStatus(): Promise<{
  configured: boolean;
  quota: OddsQuotaInfo | null;
  isAdmin: boolean;
}> {
  try {
    const token = await getFirebaseIdToken();
    if (!token) return { configured: false, quota: null, isAdmin: false };
    const res = await fetch('/api/live/odds/status', {
      headers: { Authorization: `Bearer ${token}` },
    });
    if (!res.ok) return { configured: false, quota: null, isAdmin: false };
    const data = (await res.json()) as {
      configured?: boolean;
      quota?: OddsQuotaInfo;
      isAdmin?: boolean;
    };
    return {
      configured: Boolean(data.configured),
      quota: data.quota || null,
      isAdmin: Boolean(data.isAdmin),
    };
  } catch {
    return { configured: false, quota: null, isAdmin: false };
  }
}

export async function saveUserOddsApiKey(apiKey: string): Promise<{
  configured: boolean;
  quota: OddsQuotaInfo | null;
}> {
  const token = await getFirebaseIdToken();
  if (!token) {
    throw new Error('Sign in required to save your Odds API key.');
  }
  const res = await fetch('/api/live/odds/key', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ apiKey }),
  });
  const payload = (await res.json().catch(() => ({}))) as {
    configured?: boolean;
    quota?: OddsQuotaInfo | null;
    error?: string;
  };
  if (!res.ok) {
    throw new Error(payload.error || 'Could not save Odds API key.');
  }
  return {
    configured: Boolean(payload.configured),
    quota: payload.quota || null,
  };
}

export async function removeUserOddsApiKey(): Promise<{
  configured: boolean;
  quota: OddsQuotaInfo | null;
}> {
  const token = await getFirebaseIdToken();
  if (!token) {
    throw new Error('Sign in required to remove your Odds API key.');
  }
  const res = await fetch('/api/live/odds/key', {
    method: 'DELETE',
    headers: {
      Authorization: `Bearer ${token}`,
    },
  });
  const payload = (await res.json().catch(() => ({}))) as {
    configured?: boolean;
    quota?: OddsQuotaInfo | null;
    error?: string;
  };
  if (!res.ok) {
    throw new Error(payload.error || 'Could not remove Odds API key.');
  }
  return {
    configured: Boolean(payload.configured),
    quota: payload.quota || null,
  };
}

export async function fetchEventOdds(
  teams: TeamInfo[],
  statsNeeded?: StatKey[],
  meta?: { eid?: string; game?: string; start?: string }
): Promise<{
  bookmakers: Bookmaker[];
  cached: boolean;
  stale?: boolean;
  creditsUsed: number;
  creditsSaved: number;
  quota?: OddsQuotaInfo;
  warning?: string;
  updatedAt?: number;
}> {
  if (teams.length < 2) {
    throw new Error('two teams are required for odds');
  }
  const token = await getFirebaseIdToken();
  if (!token) {
    throw new Error('sign in required to load live odds');
  }

  const params = new URLSearchParams({
    home: teams[0].name,
    away: teams[1].name,
  });
  if (meta?.eid) params.set('eid', meta.eid);
  if (meta?.game) params.set('game', meta.game);
  if (meta?.start) params.set('start', meta.start);
  if (statsNeeded && statsNeeded.length > 0) {
    const marketList = Array.from(new Set(statsNeeded.map((s) => MARKET_KEYS[s]).filter(Boolean)));
    if (marketList.length > 0) {
      params.set('markets', marketList.join(','));
    }
  }

  const res = await fetch(`/api/live/odds?${params.toString()}`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  const payload = (await res.json().catch(() => ({}))) as {
    bookmakers?: Bookmaker[];
    cached?: boolean;
    stale?: boolean;
    creditsUsed?: number;
    creditsSaved?: number;
    quota?: OddsQuotaInfo;
    warning?: string;
    updatedAt?: number;
    error?: string;
  };

  if (!res.ok) {
    throw new Error(payload.error || `${res.status} fetching odds`);
  }

  return {
    bookmakers: payload.bookmakers || [],
    cached: Boolean(payload.cached),
    stale: Boolean(payload.stale),
    creditsUsed: Number(payload.creditsUsed) || 0,
    creditsSaved: Number(payload.creditsSaved) || 0,
    quota: payload.quota,
    warning: payload.warning,
    updatedAt: payload.updatedAt,
  };
}

export function applyBookmakerPrices(
  cands: CandidateLeg[],
  bookmaker: Bookmaker
): { nextCands: CandidateLeg[]; pricedCount: number } {
  let pricedCount = 0;
  const nextCands = cands.map((c) => {
    const targetKey = MARKET_KEYS[c.stat];
    const baseKey = targetKey ? targetKey.replace('_alternate', '') : '';
    const m = bookmaker.markets.find((x) => x.key === targetKey || (baseKey && x.key === baseKey));
    const prices: Record<number, number> = {};
    if (m) {
      m.outcomes
        .filter((o) => o.name === 'Over' && normalizePlayerName(o.description) === normalizePlayerName(c.name))
        .forEach((o) => {
          if (o.price > 0) {
            prices[Math.round(o.point + 0.5)] = o.price;
          }
        });
    }
    const rawPrice = prices[c.sel];
    const offered = typeof rawPrice === 'number' && rawPrice > 0;
    const odds = offered ? rawPrice : null;
    if (offered) pricedCount++;
    return { ...c, prices, odds, offered };
  });
  return { nextCands, pricedCount };
}

export async function syncWatchGamesAndShadowLogs(
  bets: SavedBet[],
  shadowLogs: ShadowLegLog[],
  gameTeamsByEid?: Record<string, TeamInfo[]>
): Promise<void> {
  try {
    const token = await getFirebaseIdToken();
    if (!token) return;

    const pendingByEid = new Map<
      string,
      { eid: string; game: string; start: string; home?: string; away?: string; pendingBetsCount: number; shadowLegsCount: number; stats: Set<StatKey> }
    >();

    const ensureEntry = (eid: string, game = '', start = '') => {
      let cur = pendingByEid.get(eid);
      if (!cur) {
        const tms = gameTeamsByEid?.[eid];
        cur = {
          eid,
          game,
          start,
          home: tms?.[0]?.name,
          away: tms?.[1]?.name,
          pendingBetsCount: 0,
          shadowLegsCount: 0,
          stats: new Set<StatKey>(),
        };
        pendingByEid.set(eid, cur);
      } else {
        if (!cur.game && game) cur.game = game;
        if (!cur.start && start) cur.start = start;
      }
      return cur;
    };

    bets.forEach((b) => {
      if (b.del || b.status !== 'pending') return;
      b.legs.forEach((l) => {
        const eid = l.eid || b.eid;
        if (!eid) return;
        const entry = ensureEntry(eid, l.game || b.game, l.start || b.start || '');
        entry.pendingBetsCount++;
        entry.stats.add(l.stat);
      });
    });

    shadowLogs.forEach((l) => {
      if (!l.eid || l.settled) return;
      const entry = ensureEntry(l.eid, l.game, l.start);
      entry.shadowLegsCount++;
      entry.stats.add(l.stat);
    });

    const watchedGames = Array.from(pendingByEid.values())
      .filter((g) => g.pendingBetsCount >= 1 || g.shadowLegsCount >= 1)
      .map((g) => ({
        eid: g.eid,
        game: g.game,
        start: g.start,
        home: g.home,
        away: g.away,
        pendingBetsCount: g.pendingBetsCount,
        shadowLegsCount: g.shadowLegsCount,
        markets: Array.from(g.stats).map((s) => MARKET_KEYS[s]).filter(Boolean),
      }));

    const res = await fetch('/api/research/sync', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        watchedGames,
        shadowLogs: shadowLogs.slice(-1000),
      }),
    });
    if (res.ok) {
      const payload = (await res.json().catch(() => ({}))) as { updatedShadowLogs?: ShadowLegLog[] };
      if (Array.isArray(payload.updatedShadowLogs) && payload.updatedShadowLogs.length > 0) {
        mergeShadowLogsFromServer(payload.updatedShadowLogs);
      }
    }
  } catch {
    // non-fatal background sync
  }
}

export async function syncClosingPricesForEvents(eids: string[]): Promise<void> {
  if (!eids.length) return;
  try {
    const token = await getFirebaseIdToken();
    if (!token) return;
    const res = await fetch(`/api/odds/snapshots?eids=${encodeURIComponent(eids.join(','))}`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    if (!res.ok) return;
    const data = (await res.json()) as { snapshots?: Record<string, OddsSnapshotDoc> };
    const snaps = data.snapshots || {};
    const MARKET_TO_STAT: Record<string, StatKey> = {
      player_points_alternate: 'PTS',
      player_assists_alternate: 'AST',
      player_rebounds_alternate: 'REB',
      player_threes_alternate: '3PM',
      player_blocks_alternate: 'BLK',
      player_steals_alternate: 'STL',
    };
    for (const [eid, doc] of Object.entries(snaps)) {
      const closing =
        [...(doc.captures || [])].reverse().find((c) => c.kind === 'closing') ||
        doc.captures?.[doc.captures.length - 1];
      if (!closing) continue;
      // Prefer Sportsbet closing price when present, fallback to first bookmaker for player/stat/line
      const byKey = new Map<string, { normPlayer: string; stat: StatKey; line: number; closingPrice: number; bookmaker: string }>();
      for (const line of closing.lines || []) {
        if (!(line.price > 0)) continue;
        const k = `${line.normPlayer}|${line.stat}|${line.line}`;
        const existing = byKey.get(k);
        const isSb = /sportsbet/i.test(line.bkKey) || /sportsbet/i.test(line.bkTitle);
        if (!existing || isSb) {
          byKey.set(k, {
            normPlayer: line.normPlayer,
            stat: line.stat,
            line: line.line,
            closingPrice: line.price,
            bookmaker: line.bkTitle || line.bkKey,
          });
        }
      }
      const capturedStats = (closing.markets || [])
        .map((m) => MARKET_TO_STAT[m])
        .filter((s): s is StatKey => Boolean(s));
      applyShadowClosingPrices(eid, Array.from(byKey.values()), capturedStats);
    }
  } catch {
    // non-fatal
  }
}

export async function fetchResearchAggregate(forceRecompute = false): Promise<ResearchAggregateDoc> {
  const token = await getFirebaseIdToken();
  if (!token) throw new Error('Sign in required');
  const url = forceRecompute ? '/api/research/run' : '/api/research';
  const res = await fetch(url, {
    method: forceRecompute ? 'POST' : 'GET',
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!res.ok) {
    const err = (await res.json().catch(() => ({}))) as { error?: string };
    throw new Error(err.error || `${res.status} loading research`);
  }
  const data = (await res.json()) as { doc: ResearchAggregateDoc };
  return data.doc;
}

export async function downloadBacktestCandidatesCsv(): Promise<void> {
  const token = await getFirebaseIdToken();
  if (!token) throw new Error('Sign in required');
  const res = await fetch('/api/research/export.csv', {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!res.ok) throw new Error(`${res.status} exporting backtest CSV`);
  const csv = await res.text();
  const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `leg-picker-backtest-${new Date().toISOString().slice(0, 10)}.csv`;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export async function updateDailyOddsBudgetServer(limit: number): Promise<{ limit: number; usedToday: number; remainingToday: number }> {
  const token = await getFirebaseIdToken();
  if (!token) throw new Error('Sign in required');
  const res = await fetch('/api/live/odds/budget', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ limit }),
  });
  if (!res.ok) throw new Error('Could not update daily credit budget');
  return (await res.json()) as { limit: number; usedToday: number; remainingToday: number };
}
