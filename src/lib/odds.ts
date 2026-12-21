import {
  Bookmaker,
  CandidateLeg,
  GameEvent,
  OddsQuotaInfo,
  OddsSnapshotDoc,
  ResearchAggregateDoc,
  SavedBet,
  ShadowLegLog,
  StatKey,
  TeamInfo,
} from '../types';
import { auth, getFirebaseIdToken, getFirebaseRefreshTokenForBackgroundPush } from './firebase';
import {
  applyShadowClosingPrices,
  getAllShadowLogs,
  markShadowClosingSnapshotsMissing,
  mergeShadowLogsFromServer,
} from './shadowLog';

let syncedClosingAuthUid: string | null = null;

export function resetClosingSyncSession(): void {
  syncedClosingAuthUid = null;
}

export const MARKET_KEYS: Record<StatKey, string> = {
  PTS: 'player_points_alternate',
  AST: 'player_assists_alternate',
  REB: 'player_rebounds_alternate',
  '3PM': 'player_threes_alternate',
  BLK: 'player_blocks_alternate',
  STL: 'player_steals_alternate',
};

export const BASE_MARKET_KEYS: Record<StatKey, string> = {
  PTS: 'player_points',
  AST: 'player_assists',
  REB: 'player_rebounds',
  '3PM': 'player_threes',
  BLK: 'player_blocks',
  STL: 'player_steals',
};

export function normalizePlayerName(s: string): string {
  return String(s)
    .toLowerCase()
    .normalize('NFD')
    .replace(/-/g, ' ')
    .replace(/[^a-z ]/g, '')
    .replace(/\s+/g, ' ')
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
  const refreshToken = getFirebaseRefreshTokenForBackgroundPush();
  const res = await fetch('/api/live/odds/key', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(refreshToken ? { apiKey, refreshToken } : { apiKey }),
  });
  const payload = (await res.json().catch(() => ({}))) as {
    configured?: boolean;
    quota?: OddsQuotaInfo | null;
    error?: string;
  };
  if (!res.ok) {
    throw new Error(payload.error || 'Could not save Odds API key.');
  }
  if (refreshToken && auth.currentUser?.uid) {
    syncedClosingAuthUid = auth.currentUser.uid;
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

export async function refreshUserQuota(): Promise<{ quota: OddsQuotaInfo }> {
  const token = await getFirebaseIdToken();
  if (!token) {
    throw new Error('Sign in required to refresh quota.');
  }
  const res = await fetch('/api/live/odds/quota/refresh', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
    },
  });
  const payload = (await res.json().catch(() => ({}))) as {
    quota?: OddsQuotaInfo;
    error?: string;
  };
  if (!res.ok) {
    throw new Error(payload.error || 'Could not refresh quota.');
  }
  if (!payload.quota) {
    throw new Error('No quota information returned.');
  }
  return { quota: payload.quota };
}

export async function fetchEventOdds(
  teams: TeamInfo[],
  statsNeeded?: StatKey[],
  meta?: { eid?: string; game?: string; start?: string; marketKeys?: string[] }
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
  if (meta?.marketKeys && meta.marketKeys.length > 0) {
    const marketList = Array.from(new Set(meta.marketKeys.filter(Boolean)));
    if (marketList.length > 0) {
      params.set('markets', marketList.join(','));
    }
  } else if (statsNeeded && statsNeeded.length > 0) {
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

function snapOutcomePoint(rawPoint: unknown): number | null {
  const n = Number(rawPoint);
  if (!Number.isFinite(n)) return null;
  const halfRounded = Math.round(n * 2) / 2;
  return Math.abs(n - halfRounded) < 1e-4 ? halfRounded : n;
}

export function resolveBookmakerLinePriceDetail(
  rawPointPrices: Map<number, number>,
  targetLine: number
): { price: number; rawPoint: number; matchType: 'exact' | 'half_lower' } | undefined {
  const exact = rawPointPrices.get(targetLine);
  if (typeof exact === 'number' && exact > 0) {
    return { price: exact, rawPoint: targetLine, matchType: 'exact' };
  }
  const halfLower = rawPointPrices.get(targetLine - 0.5);
  if (typeof halfLower === 'number' && halfLower > 0) {
    return { price: halfLower, rawPoint: targetLine - 0.5, matchType: 'half_lower' };
  }
  return undefined;
}

export function resolveBookmakerLinePrice(
  rawPointPrices: Map<number, number>,
  targetLine: number
): number | undefined {
  return resolveBookmakerLinePriceDetail(rawPointPrices, targetLine)?.price;
}

export function applyBookmakerPrices(
  cands: CandidateLeg[],
  bookmaker: Bookmaker
): { nextCands: CandidateLeg[]; pricedCount: number } {
  let pricedCount = 0;
  const nextCands = cands.map((c) => {
    const targetKey = MARKET_KEYS[c.stat];
    const baseKey = BASE_MARKET_KEYS[c.stat];
    const altMarkets = bookmaker.markets.filter((x) => x.key === targetKey);
    const baseMarkets = bookmaker.markets.filter((x) => baseKey && x.key === baseKey);
    const orderedMarkets = [...altMarkets, ...baseMarkets];

    const normTargetPlayer = normalizePlayerName(c.name);
    const rawPointPrices = new Map<number, number>();
    for (const m of orderedMarkets) {
      for (const o of m.outcomes || []) {
        if (!/^over$/i.test(String(o.name || '').trim())) continue;
        if (normalizePlayerName(o.description) !== normTargetPlayer) continue;
        if (!(o.price > 0)) continue;
        const pt = snapOutcomePoint(o.point);
        if (pt === null || pt < 0) continue;
        if (!rawPointPrices.has(pt)) {
          rawPointPrices.set(pt, o.price);
        }
      }
    }

    const candidateLines = new Set<number>([...(c.lines || []), c.sel]);
    rawPointPrices.forEach((_price, pt) => {
      candidateLines.add(Math.ceil(pt));
    });

    const prices: Record<number, number> = {};
    const priceDetails: Record<number, { rawPoint: number; matchType: 'exact' | 'half_lower' }> = {};
    candidateLines.forEach((line) => {
      if (!Number.isFinite(line) || line <= 0) return;
      const resolved = resolveBookmakerLinePriceDetail(rawPointPrices, line);
      if (resolved && resolved.price > 0) {
        prices[line] = resolved.price;
        priceDetails[line] = { rawPoint: resolved.rawPoint, matchType: resolved.matchType };
      }
    });

    const rawPrice = prices[c.sel];
    const detail = priceDetails[c.sel];
    const offered = typeof rawPrice === 'number' && rawPrice > 0;
    const odds = offered ? rawPrice : null;
    if (offered) pricedCount++;
    return {
      ...c,
      prices,
      priceDetails,
      odds,
      offered,
      bookmakerKey: bookmaker.key,
      bookmakerTitle: bookmaker.title,
      buildMarketLine: detail ? detail.rawPoint : null,
      pricingLineMatch: detail ? detail.matchType : null,
    };
  });
  return { nextCands, pricedCount };
}

const RESEARCH_SYNC_MAX_RETRIES = 2;
const RESEARCH_SYNC_KEEPALIVE_MAX_BYTES = 60_000;
const RESEARCH_SYNC_DEFAULT_RETRY_DELAYS_MS = [500, 1500];

let researchSyncGeneration = 0;
let pendingWatchSyncRetry = false;
let lastWatchSyncFailure: { at: number; status?: number; error: string } | null = null;

export interface SyncWatchGamesOptions {
  retryDelaysMs?: number[];
  fetchImpl?: typeof fetch;
  tokenOverride?: string | null;
}

export interface SyncWatchGamesResult {
  ok: boolean;
  skipped?: boolean;
  superseded?: boolean;
  attempts: number;
  status?: number;
  usedKeepalive?: boolean;
  error?: string;
}

export function hasPendingWatchSync(): boolean {
  return pendingWatchSyncRetry;
}

export function getLastWatchSyncFailure(): { at: number; status?: number; error: string } | null {
  return lastWatchSyncFailure;
}

export function resetWatchSyncRetryState(): void {
  researchSyncGeneration += 1;
  pendingWatchSyncRetry = false;
  lastWatchSyncFailure = null;
}

function estimateUtf8ByteLength(text: string): number {
  try {
    return new TextEncoder().encode(text).byteLength;
  } catch {
    return text.length;
  }
}

function sleepMs(ms: number): Promise<void> {
  if (!(ms > 0)) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function syncWatchGamesAndShadowLogs(
  bets: SavedBet[],
  shadowLogs: ShadowLegLog[],
  gameTeamsByEid?: Record<string, TeamInfo[]>,
  eventsFallback?: GameEvent[],
  options?: SyncWatchGamesOptions
): Promise<SyncWatchGamesResult> {
  const token =
    options?.tokenOverride !== undefined ? options.tokenOverride : await getFirebaseIdToken();
  if (!token) {
    // Do not attempt unauthenticated Worker sync or claim guest bets are registered
    return { ok: false, skipped: true, attempts: 0, error: 'no_auth_token' };
  }

  const uid = auth.currentUser?.uid || null;
  const refreshToken =
    uid && uid !== syncedClosingAuthUid ? getFirebaseRefreshTokenForBackgroundPush() : null;

  const eventByEid = new Map<string, GameEvent>();
  for (const ev of eventsFallback || []) {
    if (ev?.id) eventByEid.set(ev.id, ev);
  }

  const pendingByEid = new Map<
    string,
    { eid: string; game: string; start: string; home?: string; away?: string; pendingBetsCount: number; shadowLegsCount: number; stats: Set<StatKey> }
  >();

  const ensureEntry = (eid: string, game = '', start = '') => {
    let cur = pendingByEid.get(eid);
    const tms = gameTeamsByEid?.[eid] || eventByEid.get(eid)?.teams;
    const fallbackEv = eventByEid.get(eid);
    if (!cur) {
      cur = {
        eid,
        game: game || fallbackEv?.shortName || '',
        start: start || fallbackEv?.date || '',
        home: tms?.[0]?.name,
        away: tms?.[1]?.name,
        pendingBetsCount: 0,
        shadowLegsCount: 0,
        stats: new Set<StatKey>(),
      };
      pendingByEid.set(eid, cur);
    } else {
      if (!cur.game && (game || fallbackEv?.shortName)) cur.game = game || fallbackEv?.shortName || '';
      if (!cur.start && (start || fallbackEv?.date)) cur.start = start || fallbackEv?.date || '';
      if (!cur.home && tms?.[0]?.name) cur.home = tms[0].name;
      if (!cur.away && tms?.[1]?.name) cur.away = tms[1].name;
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

  const nowMs = Date.now();
  const parseWatchStartMs = (startStr: string): number => {
    if (!startStr) return 0;
    const ms = Date.parse(startStr);
    return Number.isFinite(ms) && ms > 0 ? ms : 0;
  };

  const watchedGames = Array.from(pendingByEid.values())
    .filter((g) => g.pendingBetsCount >= 1 || g.shadowLegsCount >= 1)
    .sort((a, b) => {
      const aMs = parseWatchStartMs(a.start);
      const bMs = parseWatchStartMs(b.start);
      const aTier = aMs >= nowMs ? 0 : aMs <= 0 ? 1 : 2;
      const bTier = bMs >= nowMs ? 0 : bMs <= 0 ? 1 : 2;
      if (aTier !== bTier) return aTier - bTier;
      if (aTier === 0) return aMs - bMs; // Upcoming: earliest tip-off first
      if (aTier === 2) return bMs - aMs; // Past-tip unsettled: most recent first
      return (b.pendingBetsCount + b.shadowLegsCount) - (a.pendingBetsCount + a.shadowLegsCount);
    })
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

  const bodyStr = JSON.stringify({
    watchedGames,
    shadowLogs: shadowLogs.slice(-1000),
    ...(refreshToken ? { refreshToken } : {}),
  });
  const useKeepalive = estimateUtf8ByteLength(bodyStr) <= RESEARCH_SYNC_KEEPALIVE_MAX_BYTES;
  const fetchFn = options?.fetchImpl || fetch;
  const retryDelays = options?.retryDelaysMs || RESEARCH_SYNC_DEFAULT_RETRY_DELAYS_MS;
  const myGen = ++researchSyncGeneration;

  let lastStatus: number | undefined;
  let lastError = 'sync_failed';

  for (let attempt = 0; attempt <= RESEARCH_SYNC_MAX_RETRIES; attempt++) {
    if (myGen !== researchSyncGeneration) {
      return {
        ok: false,
        superseded: true,
        attempts: attempt,
        status: lastStatus,
        usedKeepalive: useKeepalive,
        error: 'superseded_by_newer_sync',
      };
    }

    try {
      const init: RequestInit = {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: bodyStr,
        ...(useKeepalive ? { keepalive: true } : {}),
      };
      const res = await fetchFn('/api/research/sync', init);
      lastStatus = res.status;

      if (res.ok) {
        if (myGen === researchSyncGeneration) {
          pendingWatchSyncRetry = false;
          lastWatchSyncFailure = null;
        }
        if (uid && refreshToken) {
          syncedClosingAuthUid = uid;
        }
        const payload = (await res.json().catch(() => ({}))) as { updatedShadowLogs?: ShadowLegLog[] };
        if (Array.isArray(payload.updatedShadowLogs) && payload.updatedShadowLogs.length > 0) {
          mergeShadowLogsFromServer(payload.updatedShadowLogs);
        }
        return {
          ok: true,
          attempts: attempt + 1,
          status: res.status,
          usedKeepalive: useKeepalive,
        };
      }

      const isRetryableHttp = res.status >= 500 && res.status < 600;
      lastError = `http_${res.status}`;
      console.warn(
        `[research/sync] attempt ${attempt + 1}/${RESEARCH_SYNC_MAX_RETRIES + 1} failed with HTTP ${res.status}${
          isRetryableHttp && attempt < RESEARCH_SYNC_MAX_RETRIES ? ' (retrying)' : ' (stopping)'
        }`
      );

      if (!isRetryableHttp || attempt >= RESEARCH_SYNC_MAX_RETRIES) {
        if (myGen === researchSyncGeneration) {
          pendingWatchSyncRetry = isRetryableHttp;
          lastWatchSyncFailure = { at: Date.now(), status: res.status, error: lastError };
        }
        return {
          ok: false,
          attempts: attempt + 1,
          status: res.status,
          usedKeepalive: useKeepalive,
          error: lastError,
        };
      }
    } catch (err) {
      lastStatus = undefined;
      lastError = err instanceof Error ? err.message : String(err);
      console.warn(
        `[research/sync] attempt ${attempt + 1}/${RESEARCH_SYNC_MAX_RETRIES + 1} network error: ${lastError}${
          attempt < RESEARCH_SYNC_MAX_RETRIES ? ' (retrying)' : ' (stopping)'
        }`
      );
      if (attempt >= RESEARCH_SYNC_MAX_RETRIES) {
        if (myGen === researchSyncGeneration) {
          pendingWatchSyncRetry = true;
          lastWatchSyncFailure = { at: Date.now(), error: lastError };
        }
        return {
          ok: false,
          attempts: attempt + 1,
          usedKeepalive: useKeepalive,
          error: lastError,
        };
      }
    }

    const delayMs = retryDelays[attempt] ?? retryDelays[retryDelays.length - 1] ?? 1000;
    await sleepMs(delayMs);
    if (myGen !== researchSyncGeneration) {
      return {
        ok: false,
        superseded: true,
        attempts: attempt + 1,
        status: lastStatus,
        usedKeepalive: useKeepalive,
        error: 'superseded_by_newer_sync',
      };
    }
  }

  return {
    ok: false,
    attempts: RESEARCH_SYNC_MAX_RETRIES + 1,
    status: lastStatus,
    usedKeepalive: useKeepalive,
    error: lastError,
  };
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
    const data = (await res.json()) as {
      snapshots?: Record<string, OddsSnapshotDoc>;
      missingReasons?: Record<string, string>;
    };
    const snaps = data.snapshots || {};
    const missingReasons = { ...(data.missingReasons || {}) };
    const MARKET_TO_STAT: Record<string, StatKey> = {
      player_points_alternate: 'PTS',
      player_points: 'PTS',
      player_assists_alternate: 'AST',
      player_assists: 'AST',
      player_rebounds_alternate: 'REB',
      player_rebounds: 'REB',
      player_threes_alternate: '3PM',
      player_threes: '3PM',
      player_blocks_alternate: 'BLK',
      player_blocks: 'BLK',
      player_steals_alternate: 'STL',
      player_steals: 'STL',
    };
    const capturedEids = new Set<string>();
    for (const [eid, doc] of Object.entries(snaps)) {
      const closing = [...(doc.captures || [])].reverse().find((c) => c.kind === 'closing');
      if (!closing) continue;
      capturedEids.add(eid);
      // Preserve every bookmaker + raw line separately so CLV strictly matches same bookmaker + same line
      const byBkLine = new Map<
        string,
        {
          normPlayer: string;
          stat: StatKey;
          line: number;
          rawPoint?: number;
          lineMatchType?: 'exact' | 'half_lower';
          closingPrice: number;
          bookmaker: string;
          bkKey: string;
        }
      >();
      for (const line of closing.lines || []) {
        if (!(line.price > 0)) continue;
        const k = `${line.bkKey}|${line.normPlayer}|${line.stat}|${line.line}|${line.rawPoint ?? line.line}`;
        if (!byBkLine.has(k)) {
          byBkLine.set(k, {
            normPlayer: line.normPlayer,
            stat: line.stat,
            line: line.line,
            rawPoint: line.rawPoint,
            lineMatchType: line.lineMatchType,
            closingPrice: line.price,
            bookmaker: line.bkTitle || line.bkKey,
            bkKey: line.bkKey,
          });
        }
      }
      const capturedStats = (closing.markets || [])
        .map((m) => MARKET_TO_STAT[m])
        .filter((s): s is StatKey => Boolean(s));
      applyShadowClosingPrices(eid, Array.from(byBkLine.values()), capturedStats, closing.ts);
    }

    // Mark past-tip events that lack a 'closing' snapshot as snapshot_missing with explicit reason
    const now = Date.now();
    const localStartByEid = new Map<string, number>();
    for (const l of getAllShadowLogs()) {
      if (l.eid && l.start && !localStartByEid.has(l.eid)) {
        const ms = Date.parse(l.start);
        if (Number.isFinite(ms)) localStartByEid.set(l.eid, ms);
      }
    }
    for (const eid of eids) {
      if (capturedEids.has(eid) || missingReasons[eid]) continue;
      const snapStartMs = snaps[eid]?.start ? Date.parse(snaps[eid].start!) : NaN;
      const startMs = Number.isFinite(snapStartMs) ? snapStartMs : localStartByEid.get(eid) ?? NaN;
      if (Number.isFinite(startMs) && startMs < now) {
        missingReasons[eid] = 'Event started before pre-tip closing snapshot was captured';
      }
    }
    if (Object.keys(missingReasons).length > 0) {
      markShadowClosingSnapshotsMissing(missingReasons);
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
