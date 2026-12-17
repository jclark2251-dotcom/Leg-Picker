import type { Bookmaker, OddsKeyResolutionStatus, OddsQuotaInfo } from '../src/types';
import {
  FirestoreHttpError,
  getExpectedFirebaseDatabaseId,
  getExpectedFirebaseProjectId,
  getUserProfileWithIdToken,
  updateUserOddsApiKeyWithIdToken,
} from './firestore';
import type { WorkerEnv } from './types';

const ODDS_API_BASE = 'https://api.the-odds-api.com/v4/sports/basketball_nba';
const ODDS_TTL_SECONDS = 600; // 10 minutes
const ODDS_MONTHLY_LIMIT = 500;
const QUOTA_TTL_SECONDS = 60 * 60 * 24 * 31;

export const ALLOWED_ODDS_MARKETS = [
  'player_points_alternate',
  'player_points',
  'player_assists_alternate',
  'player_assists',
  'player_rebounds_alternate',
  'player_rebounds',
  'player_threes_alternate',
  'player_threes',
  'player_blocks_alternate',
  'player_blocks',
  'player_steals_alternate',
  'player_steals',
] as const;

export type AllowedOddsMarket = (typeof ALLOWED_ODDS_MARKETS)[number];

export const TEAM_NAME_RE = /^[a-zA-Z0-9 .'\-]{2,60}$/;
export const ODDS_API_KEY_RE = /^[a-zA-Z0-9_\-]{16,128}$/;

interface OddsEventItem {
  id: string;
  home_team: string;
  away_team: string;
}

interface CachedOddsEventEntry {
  bookmakers: Bookmaker[];
  marketUpdatedAt: Record<string, number>;
  updatedAt: number;
}

interface CachedQuotaRecord {
  remaining: number | null;
  used: number | null;
  lastCost: number | null;
  monthlyLimit: number;
  updatedAt: number;
}

function getEdgeCache(): Cache | null {
  try {
    const c = (globalThis as unknown as { caches?: { default?: Cache } }).caches?.default;
    return c || null;
  } catch {
    return null;
  }
}

async function readCacheJson<T>(cacheKeyUrl: string): Promise<T | null> {
  const cache = getEdgeCache();
  if (!cache) return null;
  try {
    const res = await cache.match(new Request(cacheKeyUrl));
    if (!res) return null;
    return (await res.json()) as T;
  } catch {
    return null;
  }
}

async function writeCacheJson(cacheKeyUrl: string, data: unknown, ttlSeconds: number): Promise<void> {
  const cache = getEdgeCache();
  if (!cache) return;
  try {
    const res = new Response(JSON.stringify(data), {
      headers: {
        'Content-Type': 'application/json',
        'Cache-Control': `public, max-age=${Math.max(60, Math.round(ttlSeconds))}`,
      },
    });
    await cache.put(new Request(cacheKeyUrl), res);
  } catch {
    // Ignore edge cache write failures
  }
}

function normalizeTeamName(name: string): string {
  const lower = String(name || '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
  if (lower === 'la clippers') return 'los angeles clippers';
  return lower;
}

export function parseRequestedMarkets(raw: string | null): AllowedOddsMarket[] {
  if (!raw || !raw.trim()) {
    return [...ALLOWED_ODDS_MARKETS];
  }
  const allowed = new Set<string>(ALLOWED_ODDS_MARKETS);
  const picked = raw
    .split(',')
    .map((s) => s.trim())
    .filter((s): s is AllowedOddsMarket => allowed.has(s));
  const unique = Array.from(new Set(picked));
  return unique.length ? unique : [...ALLOWED_ODDS_MARKETS];
}

function parseConfiguredOddsKeys(env: WorkerEnv): { byPrincipal: Map<string, string>; fallback: string } {
  const fallback = (env.ODDS_API_KEY || '').trim();
  const raw = (env.ODDS_API_KEYS || '').trim();
  const byPrincipal = new Map<string, string>();
  if (!raw) return { byPrincipal, fallback };

  if (raw.startsWith('{')) {
    try {
      const obj = JSON.parse(raw) as Record<string, unknown>;
      for (const [k, v] of Object.entries(obj)) {
        if (typeof v === 'string' && v.trim()) {
          byPrincipal.set(k.trim().toLowerCase(), v.trim());
        }
      }
      return { byPrincipal, fallback };
    } catch {
      // Fall through to delimited parser
    }
  }

  for (const part of raw.split(/[\n,;]+/)) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const principal = part.slice(0, idx).trim().toLowerCase();
    const key = part.slice(idx + 1).trim();
    if (principal && key) {
      byPrincipal.set(principal, key);
    }
  }
  return { byPrincipal, fallback };
}

async function hashKeyId(apiKey: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(apiKey));
  const bytes = new Uint8Array(digest);
  let hex = '';
  for (let i = 0; i < 6; i++) {
    hex += bytes[i].toString(16).padStart(2, '0');
  }
  return hex;
}

export interface ResolvedUserOddsKeyResult {
  apiKey: string;
  keyId: string;
  keyScope: 'personal' | 'shared' | 'none';
  keyLast4: string | null;
  status: OddsKeyResolutionStatus;
  errorMessage?: string | null;
}

export async function resolveUserOddsKeyWorker(
  env: WorkerEnv,
  principal: { uid?: string; email?: string; idToken?: string },
  options: { skipFirestore?: boolean } = {}
): Promise<ResolvedUserOddsKeyResult> {
  if (!options.skipFirestore && principal.uid) {
    if (!principal.idToken) {
      return {
        apiKey: '',
        keyId: 'none',
        keyScope: 'none',
        keyLast4: null,
        status: 'delegated_auth_stale',
        errorMessage: 'delegated_auth_stale: Missing Firebase auth token for personal Odds API key lookup',
      };
    }
    try {
      const projectId = getExpectedFirebaseProjectId(env);
      const databaseId = getExpectedFirebaseDatabaseId(env);
      const profile = await getUserProfileWithIdToken(
        projectId,
        databaseId,
        principal.uid,
        principal.idToken
      );
      const rawUserKey =
        typeof profile?.data?.oddsApiKey === 'string' ? profile.data.oddsApiKey.trim() : '';
      if (rawUserKey) {
        if (ODDS_API_KEY_RE.test(rawUserKey)) {
          return {
            apiKey: rawUserKey,
            keyId: await hashKeyId(rawUserKey),
            keyScope: 'personal',
            keyLast4: rawUserKey.slice(-4),
            status: 'ok',
            errorMessage: null,
          };
        }
        return {
          apiKey: '',
          keyId: 'none',
          keyScope: 'none',
          keyLast4: null,
          status: 'personal_key_missing',
          errorMessage: 'personal_key_missing: Saved personal Odds API key in profile has an invalid format',
        };
      }
      // Firestore lookup succeeded and user explicitly has no personal key saved;
      // safe to check shared Worker secrets below if configured.
    } catch (err) {
      if (err instanceof FirestoreHttpError && (err.status === 401 || err.status === 403)) {
        return {
          apiKey: '',
          keyId: 'none',
          keyScope: 'none',
          keyLast4: null,
          status: 'delegated_auth_stale',
          errorMessage: 'delegated_auth_stale: Firebase auth token expired or rejected during Firestore key lookup',
        };
      }
      const msg =
        err instanceof Error
          ? err.message.slice(0, 120)
          : 'Firestore profile lookup failed';
      return {
        apiKey: '',
        keyId: 'none',
        keyScope: 'none',
        keyLast4: null,
        status: 'firestore_key_lookup_failed',
        errorMessage: `firestore_key_lookup_failed: ${msg}`,
      };
    }
  }

  const { byPrincipal, fallback } = parseConfiguredOddsKeys(env);
  const email = (principal.email || '').trim().toLowerCase();
  const uid = (principal.uid || '').trim().toLowerCase();
  const personal = (email && byPrincipal.get(email)) || (uid && byPrincipal.get(uid)) || '';
  if (personal && ODDS_API_KEY_RE.test(personal)) {
    return {
      apiKey: personal,
      keyId: await hashKeyId(personal),
      keyScope: 'personal',
      keyLast4: personal.slice(-4),
      status: 'ok',
      errorMessage: null,
    };
  }
  if (fallback && ODDS_API_KEY_RE.test(fallback)) {
    return {
      apiKey: fallback,
      keyId: await hashKeyId(fallback),
      keyScope: 'shared',
      keyLast4: null,
      status: 'ok',
      errorMessage: null,
    };
  }
  return {
    apiKey: '',
    keyId: 'none',
    keyScope: 'none',
    keyLast4: null,
    status: 'personal_key_missing',
    errorMessage: 'personal_key_missing: No personal Odds API key saved and no shared Worker key configured',
  };
}

export async function getQuotaForKeyWorker(
  keyId: string,
  keyScope: 'personal' | 'shared' | 'none',
  keyLast4: string | null = null,
  keyMeta?: { status?: OddsKeyResolutionStatus; errorMessage?: string | null }
): Promise<OddsQuotaInfo> {
  const existing =
    keyId !== 'none'
      ? await readCacheJson<CachedQuotaRecord>(`https://cache.legpicker.internal/odds-quota/${keyId}`)
      : null;
  const keyStatus: OddsKeyResolutionStatus =
    keyMeta?.status ?? (keyScope === 'none' ? 'personal_key_missing' : 'ok');
  return {
    remaining: existing?.remaining ?? null,
    used: existing?.used ?? null,
    lastCost: existing?.lastCost ?? null,
    monthlyLimit: existing?.monthlyLimit || ODDS_MONTHLY_LIMIT,
    updatedAt: existing?.updatedAt || 0,
    keyScope,
    keyLast4: keyScope === 'personal' ? keyLast4 : null,
    keyStatus,
    keyError: keyMeta?.errorMessage ?? null,
  };
}

function mergeBookmakerMarkets(
  existing: Bookmaker[],
  incoming: Bookmaker[],
  updatedMarkets: string[]
): Bookmaker[] {
  const updatedSet = new Set(updatedMarkets);
  const byKey = new Map<string, Bookmaker>();

  for (const b of existing) {
    byKey.set(b.key, {
      key: b.key,
      title: b.title,
      markets: (b.markets || []).filter((m) => !updatedSet.has(m.key)),
    });
  }

  for (const b of incoming) {
    const prev = byKey.get(b.key) || { key: b.key, title: b.title, markets: [] };
    prev.title = b.title || prev.title;
    const mergedMarkets = [...prev.markets];
    for (const m of b.markets || []) {
      if (updatedSet.has(m.key)) {
        mergedMarkets.push(m);
      }
    }
    prev.markets = mergedMarkets;
    byKey.set(b.key, prev);
  }

  return Array.from(byKey.values());
}

export class OddsWorkerError extends Error {
  readonly status: number;
  readonly quota?: OddsQuotaInfo;

  constructor(status: number, message: string, quota?: OddsQuotaInfo) {
    super(message);
    this.name = 'OddsWorkerError';
    this.status = status;
    this.quota = quota;
  }
}

async function fetchOddsApiJsonWorker<T>(
  url: string,
  fallbackCost: number,
  keyId: string,
  keyScope: 'personal' | 'shared',
  keyLast4: string | null = null
): Promise<{ data: T; cost: number; quota: OddsQuotaInfo }> {
  const res = await fetch(url, {
    headers: { 'User-Agent': 'LegPickerWorker/1.0' },
  });

  const remRaw = res.headers.get('x-requests-remaining');
  const usedRaw = res.headers.get('x-requests-used');
  const lastRaw = res.headers.get('x-requests-last');

  const remNum = remRaw != null && remRaw !== '' ? Number(remRaw) : NaN;
  const usedNum = usedRaw != null && usedRaw !== '' ? Number(usedRaw) : NaN;
  const lastNum = lastRaw != null && lastRaw !== '' ? Number(lastRaw) : NaN;
  const actualCost = Number.isFinite(lastNum) ? lastNum : fallbackCost;

  const prevQuota = await getQuotaForKeyWorker(keyId, keyScope, keyLast4);
  let nextQuota = prevQuota;
  if (Number.isFinite(remNum) || Number.isFinite(usedNum) || Number.isFinite(lastNum)) {
    const record: CachedQuotaRecord = {
      remaining: Number.isFinite(remNum) ? remNum : prevQuota.remaining,
      used: Number.isFinite(usedNum) ? usedNum : prevQuota.used,
      lastCost: actualCost,
      monthlyLimit: ODDS_MONTHLY_LIMIT,
      updatedAt: Date.now(),
    };
    await writeCacheJson(`https://cache.legpicker.internal/odds-quota/${keyId}`, record, QUOTA_TTL_SECONDS);
    nextQuota = { ...record, keyScope, keyLast4: keyScope === 'personal' ? keyLast4 : null };
  }

  if (!res.ok) {
    const bodyText = await res.text().catch(() => '');
    const outOfCredits =
      res.status === 429 ||
      /OUT_OF_USAGE_CREDITS/i.test(bodyText) ||
      (res.status === 401 && remNum === 0);
    if (outOfCredits) {
      const exhaustedRecord: CachedQuotaRecord = {
        remaining: 0,
        used: nextQuota.used,
        lastCost: nextQuota.lastCost,
        monthlyLimit: ODDS_MONTHLY_LIMIT,
        updatedAt: Date.now(),
      };
      await writeCacheJson(
        `https://cache.legpicker.internal/odds-quota/${keyId}`,
        exhaustedRecord,
        QUOTA_TTL_SECONDS
      );
      throw new OddsWorkerError(
        429,
        keyScope === 'personal'
          ? 'Your personal Odds API free-tier limit is reached (0/500 credits left). Type Sportsbet odds manually.'
          : 'Monthly Odds API free-tier limit reached (0/500 credits left). Type Sportsbet odds manually.',
        {
          ...exhaustedRecord,
          keyScope,
          keyLast4: keyScope === 'personal' ? keyLast4 : null,
          keyStatus: 'ok',
          keyError: null,
        }
      );
    }
    if (res.status === 401 || res.status === 403) {
      throw new OddsWorkerError(
        401,
        keyScope === 'personal'
          ? 'Your personal Odds API key was rejected by The Odds API. Update it in Settings.'
          : 'Configured Odds API key was rejected by The Odds API.',
        nextQuota
      );
    }
    throw new OddsWorkerError(502, `${res.status} upstream error`, nextQuota);
  }

  return {
    data: (await res.json()) as T,
    cost: actualCost,
    quota: nextQuota,
  };
}

export async function verifyAndSaveUserOddsKeyWorker(
  env: WorkerEnv,
  params: { uid: string; idToken: string; apiKey: string }
): Promise<{ configured: boolean; quota: OddsQuotaInfo }> {
  const cleanKey = String(params.apiKey || '').trim();
  if (!ODDS_API_KEY_RE.test(cleanKey)) {
    throw new OddsWorkerError(
      400,
      'Please paste a valid Odds API key (16–128 letters, numbers, underscores, or hyphens).'
    );
  }

  const res = await fetch(`${ODDS_API_BASE}/events?apiKey=${encodeURIComponent(cleanKey)}`, {
    headers: { 'User-Agent': 'LegPickerWorker/1.0' },
  });

  const remRaw = res.headers.get('x-requests-remaining');
  const usedRaw = res.headers.get('x-requests-used');
  const remNum = remRaw != null && remRaw !== '' ? Number(remRaw) : NaN;
  const usedNum = usedRaw != null && usedRaw !== '' ? Number(usedRaw) : NaN;

  if (!res.ok) {
    const bodyText = await res.text().catch(() => '');
    const outOfCredits = /OUT_OF_USAGE_CREDITS/i.test(bodyText);
    if (!outOfCredits && (res.status === 401 || res.status === 403 || res.status === 400)) {
      throw new OddsWorkerError(
        400,
        'The Odds API rejected that key — double-check that you copied the full key from your email.'
      );
    }
    if (res.status >= 500) {
      throw new OddsWorkerError(
        502,
        'Could not reach The Odds API to verify your key right now. Please try again.'
      );
    }
  }

  const keyId = await hashKeyId(cleanKey);
  const keyLast4 = cleanKey.slice(-4);
  const prev = await getQuotaForKeyWorker(keyId, 'personal', keyLast4);
  const outOfCredits = res.status === 429 || (res.status === 401 && remNum === 0);
  const record: CachedQuotaRecord = {
    remaining: Number.isFinite(remNum) ? remNum : outOfCredits ? 0 : prev.remaining,
    used: Number.isFinite(usedNum) ? usedNum : prev.used,
    lastCost: 0,
    monthlyLimit: ODDS_MONTHLY_LIMIT,
    updatedAt: Date.now(),
  };
  if (record.remaining !== null || record.used !== null) {
    await writeCacheJson(
      `https://cache.legpicker.internal/odds-quota/${keyId}`,
      record,
      QUOTA_TTL_SECONDS
    );
  }

  const projectId = getExpectedFirebaseProjectId(env);
  const databaseId = getExpectedFirebaseDatabaseId(env);
  await updateUserOddsApiKeyWithIdToken(projectId, databaseId, params.uid, cleanKey, params.idToken);

  return {
    configured: true,
    quota: {
      ...record,
      keyScope: 'personal',
      keyLast4,
      keyStatus: 'ok',
      keyError: null,
    },
  };
}

export async function clearUserOddsKeyWorker(
  env: WorkerEnv,
  params: { uid: string; email?: string; idToken: string }
): Promise<{ configured: boolean; quota: OddsQuotaInfo }> {
  const projectId = getExpectedFirebaseProjectId(env);
  const databaseId = getExpectedFirebaseDatabaseId(env);
  await updateUserOddsApiKeyWithIdToken(projectId, databaseId, params.uid, '', params.idToken);

  const fallback = await resolveUserOddsKeyWorker(
    env,
    {
      uid: params.uid,
      email: params.email,
    },
    { skipFirestore: true }
  );
  const quota = await getQuotaForKeyWorker(fallback.keyId, fallback.keyScope, fallback.keyLast4, {
    status: fallback.status,
    errorMessage: fallback.errorMessage,
  });
  return {
    configured: Boolean(fallback.apiKey),
    quota,
  };
}

export async function fetchLiveOddsWorker(
  env: WorkerEnv,
  params: {
    home: string;
    away: string;
    marketsParam: string | null;
    uid: string;
    email?: string;
    idToken?: string;
  }
): Promise<{
  bookmakers: Bookmaker[];
  cached: boolean;
  stale?: boolean;
  creditsUsed: number;
  creditsSaved: number;
  quota: OddsQuotaInfo;
  warning?: string;
  updatedAt: number;
}> {
  const { home, away, marketsParam, uid, email, idToken } = params;
  const resolved = await resolveUserOddsKeyWorker(env, { uid, email, idToken });
  const userQuota = await getQuotaForKeyWorker(resolved.keyId, resolved.keyScope, resolved.keyLast4, {
    status: resolved.status,
    errorMessage: resolved.errorMessage,
  });
  const requestedMarkets = parseRequestedMarkets(marketsParam);

  const now = Date.now();
  const normHome = normalizeTeamName(home);
  const normAway = normalizeTeamName(away);
  const pairKey = [normHome, normAway].sort().join('|');
  const pairCacheUrl = `https://cache.legpicker.internal/odds-event/${encodeURIComponent(pairKey)}`;
  const existing = await readCacheJson<CachedOddsEventEntry>(pairCacheUrl);

  const missingMarkets = requestedMarkets.filter(
    (m) => !existing || now - (existing.marketUpdatedAt[m] || 0) >= ODDS_TTL_SECONDS * 1000
  );
  const cachedMarketsCount = requestedMarkets.length - missingMarkets.length;

  if (missingMarkets.length === 0 && existing) {
    return {
      bookmakers: existing.bookmakers,
      cached: true,
      creditsUsed: 0,
      creditsSaved: requestedMarkets.length,
      quota: userQuota,
      updatedAt: existing.updatedAt,
    };
  }

  if (!resolved.apiKey || resolved.keyScope === 'none') {
    const status = resolved.status === 'delegated_auth_stale' ? 401 : 503;
    throw new OddsWorkerError(
      status,
      resolved.errorMessage || 'ODDS_API_KEY is not configured on the server',
      userQuota
    );
  }

  if (userQuota.remaining !== null && userQuota.remaining < missingMarkets.length) {
    if (existing && existing.bookmakers.length) {
      return {
        bookmakers: existing.bookmakers,
        cached: true,
        stale: true,
        creditsUsed: 0,
        creditsSaved: requestedMarkets.length,
        quota: userQuota,
        warning: `Only ${userQuota.remaining}/500 credits left on your key — showing earlier cached prices.`,
        updatedAt: existing.updatedAt,
      };
    }
    throw new OddsWorkerError(
      429,
      `Your Odds API limit is reached (${userQuota.remaining}/500 credits left; need ${missingMarkets.length}). Type Sportsbet odds manually.`,
      userQuota
    );
  }

  const eventsCacheUrl = 'https://cache.legpicker.internal/odds-events-nba';
  let eventsDoc = await readCacheJson<{ events: OddsEventItem[]; updatedAt: number }>(eventsCacheUrl);
  let events: OddsEventItem[];
  if (eventsDoc && now - eventsDoc.updatedAt < ODDS_TTL_SECONDS * 1000) {
    events = eventsDoc.events;
  } else {
    const eventsRes = await fetchOddsApiJsonWorker<OddsEventItem[]>(
      `${ODDS_API_BASE}/events?apiKey=${encodeURIComponent(resolved.apiKey)}`,
      0,
      resolved.keyId,
      resolved.keyScope,
      resolved.keyLast4
    );
    events = eventsRes.data;
    eventsDoc = { events, updatedAt: Date.now() };
    await writeCacheJson(eventsCacheUrl, eventsDoc, ODDS_TTL_SECONDS);
  }

  const matched = events.find((e) => {
    const h = normalizeTeamName(e.home_team);
    const a = normalizeTeamName(e.away_team);
    return (h === normHome && a === normAway) || (h === normAway && a === normHome);
  });
  if (!matched) {
    throw new OddsWorkerError(502, 'this game is not in the odds feed yet', userQuota);
  }

  const oddsRes = await fetchOddsApiJsonWorker<{ bookmakers?: Bookmaker[] }>(
    `${ODDS_API_BASE}/events/${encodeURIComponent(matched.id)}/odds?regions=au&markets=${missingMarkets.join(',')}&oddsFormat=decimal&apiKey=${encodeURIComponent(resolved.apiKey)}`,
    missingMarkets.length,
    resolved.keyId,
    resolved.keyScope,
    resolved.keyLast4
  );

  const mergedBookmakers = mergeBookmakerMarkets(
    existing?.bookmakers || [],
    oddsRes.data.bookmakers || [],
    missingMarkets
  );
  const updatedAt = Date.now();
  const nextMarketTimes = { ...(existing?.marketUpdatedAt || {}) };
  for (const m of missingMarkets) {
    nextMarketTimes[m] = updatedAt;
  }

  await writeCacheJson(
    pairCacheUrl,
    {
      bookmakers: mergedBookmakers,
      marketUpdatedAt: nextMarketTimes,
      updatedAt,
    } satisfies CachedOddsEventEntry,
    ODDS_TTL_SECONDS
  );

  return {
    bookmakers: mergedBookmakers,
    cached: false,
    creditsUsed: oddsRes.cost,
    creditsSaved: cachedMarketsCount,
    quota: oddsRes.quota,
    updatedAt,
  };
}

export async function fetchFreshEventOddsForClosingWorker(params: {
  home: string;
  away: string;
  markets: AllowedOddsMarket[];
  resolvedKey: {
    apiKey: string;
    keyId: string;
    keyScope: 'personal' | 'shared';
    keyLast4: string | null;
  };
  cachedEvents?: OddsEventItem[] | null;
  onSubrequest?: (count?: number) => void;
}): Promise<{
  bookmakers: Bookmaker[];
  creditsUsed: number;
  quota: OddsQuotaInfo;
  events: OddsEventItem[];
}> {
  const { home, away, markets, resolvedKey, cachedEvents, onSubrequest } = params;
  const now = Date.now();
  const normHome = normalizeTeamName(home);
  const normAway = normalizeTeamName(away);

  let events = cachedEvents || null;
  if (!events) {
    const eventsCacheUrl = 'https://cache.legpicker.internal/odds-events-nba';
    const eventsDoc = await readCacheJson<{ events: OddsEventItem[]; updatedAt: number }>(eventsCacheUrl);
    if (eventsDoc && now - eventsDoc.updatedAt < ODDS_TTL_SECONDS * 1000 && Array.isArray(eventsDoc.events)) {
      events = eventsDoc.events;
    } else {
      onSubrequest?.(1);
      const eventsRes = await fetchOddsApiJsonWorker<OddsEventItem[]>(
        `${ODDS_API_BASE}/events?apiKey=${encodeURIComponent(resolvedKey.apiKey)}`,
        0,
        resolvedKey.keyId,
        resolvedKey.keyScope,
        resolvedKey.keyLast4
      );
      events = eventsRes.data;
      await writeCacheJson(
        eventsCacheUrl,
        { events, updatedAt: Date.now() },
        ODDS_TTL_SECONDS
      );
    }
  }

  const matched = events.find((e) => {
    const h = normalizeTeamName(e.home_team);
    const a = normalizeTeamName(e.away_team);
    return (h === normHome && a === normAway) || (h === normAway && a === normHome);
  });
  if (!matched) {
    const quota = await getQuotaForKeyWorker(resolvedKey.keyId, resolvedKey.keyScope, resolvedKey.keyLast4);
    throw new OddsWorkerError(502, `Game '${away} @ ${home}' not found in Odds API NBA feed`, quota);
  }

  onSubrequest?.(1);
  const oddsRes = await fetchOddsApiJsonWorker<{ bookmakers?: Bookmaker[] }>(
    `${ODDS_API_BASE}/events/${encodeURIComponent(matched.id)}/odds?regions=au&markets=${markets.join(',')}&oddsFormat=decimal&apiKey=${encodeURIComponent(resolvedKey.apiKey)}`,
    markets.length,
    resolvedKey.keyId,
    resolvedKey.keyScope,
    resolvedKey.keyLast4
  );

  return {
    bookmakers: oddsRes.data.bookmakers || [],
    creditsUsed: oddsRes.cost,
    quota: oddsRes.quota,
    events,
  };
}

export { hashKeyId, parseConfiguredOddsKeys };
