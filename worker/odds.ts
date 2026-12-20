import type { Bookmaker, OddsKeyResolutionStatus, OddsQuotaInfo } from '../src/types';
import { type OddsApiQuotaRow, readQuotaFromD1, upsertQuotaToD1 } from './d1';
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

function auDayIso(d = new Date()): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Australia/Sydney' }).format(d);
}

function resolveConfiguredMonthlyLimit(env?: WorkerEnv, headers?: Headers): number | null {
  if (headers) {
    const rawHeader =
      headers.get('x-requests-limit') ?? headers.get('x-requests-monthly-limit');
    if (rawHeader != null && rawHeader.trim() !== '') {
      const n = Number(rawHeader);
      if (Number.isFinite(n) && n > 0) return Math.round(n);
    }
  }
  const envRaw = (env?.ODDS_MONTHLY_LIMIT || '').trim();
  if (envRaw) {
    const n = Number(envRaw);
    if (Number.isFinite(n) && n > 0) return Math.round(n);
  }
  return null;
}

function formatCreditsLeftSuffix(remaining: number, monthlyLimit: number | null): string {
  return monthlyLimit != null ? `${remaining}/${monthlyLimit}` : `${remaining}`;
}

function mapQuotaRowToInfo(
  row: OddsApiQuotaRow | null,
  params: {
    keyScope: 'personal' | 'shared' | 'none';
    keyLast4: string | null;
    keyStatus: OddsKeyResolutionStatus;
    keyError: string | null;
    configuredMonthlyLimit: number | null;
    quotaUnavailable: boolean;
  }
): OddsQuotaInfo {
  const {
    keyScope,
    keyLast4,
    keyStatus,
    keyError,
    configuredMonthlyLimit,
    quotaUnavailable,
  } = params;
  return {
    remaining: row?.requests_remaining ?? null,
    used: row?.requests_used ?? null,
    lastCost: row?.requests_last ?? null,
    monthlyLimit: row?.monthly_limit ?? configuredMonthlyLimit ?? null,
    updatedAt: row?.updated_at ?? 0,
    lastCheckedAt: row && row.last_checked_at > 0 ? row.last_checked_at : null,
    lastSuccessAt: row && row.last_success_at > 0 ? row.last_success_at : null,
    lastErrorCode: row?.last_error_code
      ? row.last_error_code
      : quotaUnavailable
        ? 'd1_unavailable'
        : null,
    quotaCacheStatus: quotaUnavailable ? 'unavailable' : 'ok',
    keyScope,
    keyLast4: keyScope === 'personal' ? keyLast4 : null,
    keyStatus,
    keyError,
  };
}

function getEdgeCache(): Cache | null {
  try {
    const c = (globalThis as unknown as { caches?: { default?: Cache } }).caches?.default;
    return c || null;
  } catch {
    return null;
  }
}

async function readCacheJson<T>(
  cacheKeyUrl: string,
  onSubrequest?: (count?: number) => void
): Promise<T | null> {
  const cache = getEdgeCache();
  if (!cache) return null;
  try {
    onSubrequest?.(1);
    const res = await cache.match(new Request(cacheKeyUrl));
    if (!res) return null;
    return (await res.json()) as T;
  } catch {
    return null;
  }
}

async function writeCacheJson(
  cacheKeyUrl: string,
  data: unknown,
  ttlSeconds: number,
  onSubrequest?: (count?: number) => void
): Promise<void> {
  const cache = getEdgeCache();
  if (!cache) return;
  try {
    const res = new Response(JSON.stringify(data), {
      headers: {
        'Content-Type': 'application/json',
        'Cache-Control': `public, max-age=${Math.max(60, Math.round(ttlSeconds))}`,
      },
    });
    onSubrequest?.(1);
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
  env: WorkerEnv,
  keyId: string,
  keyScope: 'personal' | 'shared' | 'none',
  keyLast4: string | null = null,
  keyMeta?: { status?: OddsKeyResolutionStatus; errorMessage?: string | null },
  onSubrequest?: (count?: number) => void
): Promise<OddsQuotaInfo> {
  const keyStatus: OddsKeyResolutionStatus =
    keyMeta?.status ?? (keyScope === 'none' ? 'personal_key_missing' : 'ok');
  const configuredMonthlyLimit = resolveConfiguredMonthlyLimit(env);
  if (env.DB && keyId && keyId !== 'none') {
    onSubrequest?.(1);
  }
  const { row, unavailable } = await readQuotaFromD1(env.DB, keyId);
  return mapQuotaRowToInfo(row, {
    keyScope,
    keyLast4,
    keyStatus,
    keyError: keyMeta?.errorMessage ?? null,
    configuredMonthlyLimit,
    quotaUnavailable: unavailable && keyId !== 'none',
  });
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

async function fetchOddsApiJsonWorker<T>(params: {
  env: WorkerEnv;
  url: string;
  fallbackCost: number;
  keyId: string;
  keyScope: 'personal' | 'shared';
  keyLast4?: string | null;
  ownerUid?: string;
  checkedAtMs?: number;
  isFreeMetadataRequest?: boolean;
  onSubrequest?: (count?: number) => void;
}): Promise<{ data: T; cost: number; quota: OddsQuotaInfo }> {
  const {
    env,
    url,
    fallbackCost,
    keyId,
    keyScope,
    keyLast4 = null,
    ownerUid,
    checkedAtMs,
    isFreeMetadataRequest = false,
    onSubrequest,
  } = params;
  onSubrequest?.(1);
  const res = await fetch(url, {
    headers: { 'User-Agent': 'LegPickerWorker/1.0' },
  });
  const nowMs = checkedAtMs ?? Date.now();

  const remRaw = res.headers.get('x-requests-remaining');
  const usedRaw = res.headers.get('x-requests-used');
  const lastRaw = res.headers.get('x-requests-last');

  const remNum = remRaw != null && remRaw !== '' ? Number(remRaw) : NaN;
  const usedNum = usedRaw != null && usedRaw !== '' ? Number(usedRaw) : NaN;
  const lastNum = lastRaw != null && lastRaw !== '' ? Number(lastRaw) : NaN;
  const actualCost = Number.isFinite(lastNum) ? lastNum : fallbackCost;
  const configuredLimit = resolveConfiguredMonthlyLimit(env, res.headers);

  let bodyText = '';
  if (!res.ok) {
    bodyText = await res.text().catch(() => '');
  }

  const outOfCredits =
    !res.ok &&
    (res.status === 429 ||
      /OUT_OF_USAGE_CREDITS/i.test(bodyText) ||
      (res.status === 401 && remNum === 0));
  const invalidKey = !res.ok && !outOfCredits && (res.status === 401 || res.status === 403);
  const errorCode = res.ok
    ? ''
    : outOfCredits
      ? 'OUT_OF_USAGE_CREDITS'
      : invalidKey
        ? 'INVALID_KEY'
        : `HTTP_${res.status}`;

  const skipQuotaWrite = isFreeMetadataRequest && res.ok && actualCost === 0;
  let d1WriteRow: Parameters<typeof mapQuotaRowToInfo>[0] = null;
  let d1WriteOk = true;
  if (!skipQuotaWrite) {
    if (env.DB && keyId && keyId !== 'none') {
      onSubrequest?.(1);
    }
    const d1Write = await upsertQuotaToD1(env.DB, {
      keyHash: keyId,
      requestsRemaining: outOfCredits ? 0 : Number.isFinite(remNum) ? remNum : null,
      requestsUsed: Number.isFinite(usedNum) ? usedNum : null,
      requestsLast: Number.isFinite(lastNum) || res.ok ? actualCost : null,
      monthlyLimit: configuredLimit,
      lastCheckedAt: nowMs,
      lastSuccessAt: res.ok ? nowMs : 0,
      lastErrorCode: errorCode,
      updatedAt: nowMs,
      dailyStat: {
        day: auDayIso(new Date(nowMs)),
        ownerUid,
        success: res.ok,
      },
    });
    d1WriteRow = d1Write.row;
    d1WriteOk = d1Write.ok;
  }

  const authoritativeQuota = mapQuotaRowToInfo(
    d1WriteRow || {
      key_hash: keyId,
      requests_remaining: outOfCredits ? 0 : Number.isFinite(remNum) ? remNum : null,
      requests_used: Number.isFinite(usedNum) ? usedNum : null,
      requests_last: Number.isFinite(lastNum) || res.ok ? actualCost : null,
      monthly_limit: configuredLimit,
      last_checked_at: nowMs,
      last_success_at: res.ok ? nowMs : 0,
      last_error_code: errorCode,
      updated_at: nowMs,
    },
    {
      keyScope,
      keyLast4,
      keyStatus: 'ok',
      keyError: null,
      configuredMonthlyLimit: configuredLimit,
      quotaUnavailable: !skipQuotaWrite && !d1WriteOk,
    }
  );

  if (!res.ok) {
    if (outOfCredits) {
      const limitLabel = authoritativeQuota.monthlyLimit != null ? `0/${authoritativeQuota.monthlyLimit}` : '0';
      throw new OddsWorkerError(
        429,
        keyScope === 'personal'
          ? `Your personal Odds API quota is exhausted (${limitLabel} credits left). Type Sportsbet odds manually.`
          : `Monthly Odds API quota exhausted (${limitLabel} credits left). Type Sportsbet odds manually.`,
        authoritativeQuota
      );
    }
    if (invalidKey) {
      throw new OddsWorkerError(
        401,
        keyScope === 'personal'
          ? 'Your personal Odds API key was rejected by The Odds API. Update it in Settings.'
          : 'Configured Odds API key was rejected by The Odds API.',
        authoritativeQuota
      );
    }
    throw new OddsWorkerError(502, `${res.status} upstream error`, authoritativeQuota);
  }

  return {
    data: (await res.json()) as T,
    cost: actualCost,
    quota: authoritativeQuota,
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
  const nowMs = Date.now();

  const remRaw = res.headers.get('x-requests-remaining');
  const usedRaw = res.headers.get('x-requests-used');
  const remNum = remRaw != null && remRaw !== '' ? Number(remRaw) : NaN;
  const usedNum = usedRaw != null && usedRaw !== '' ? Number(usedRaw) : NaN;
  const configuredLimit = resolveConfiguredMonthlyLimit(env, res.headers);

  let outOfCredits = false;
  if (!res.ok) {
    const bodyText = await res.text().catch(() => '');
    outOfCredits =
      res.status === 429 ||
      /OUT_OF_USAGE_CREDITS/i.test(bodyText) ||
      (res.status === 401 && remNum === 0);
    if (!outOfCredits && (res.status === 401 || res.status === 403 || res.status === 400)) {
      throw new OddsWorkerError(
        400,
        'The Odds API rejected that key — double-check that you copied the full key from your email.'
      );
    }
    if (!outOfCredits) {
      throw new OddsWorkerError(
        502,
        'Could not reach The Odds API to verify your key right now. Please try again.'
      );
    }
  }

  const keyId = await hashKeyId(cleanKey);
  const keyLast4 = cleanKey.slice(-4);
  const d1Write = await upsertQuotaToD1(env.DB, {
    keyHash: keyId,
    requestsRemaining: Number.isFinite(remNum) ? remNum : outOfCredits ? 0 : null,
    requestsUsed: Number.isFinite(usedNum) ? usedNum : null,
    requestsLast: 0,
    monthlyLimit: configuredLimit,
    lastCheckedAt: nowMs,
    lastSuccessAt: res.ok ? nowMs : 0,
    lastErrorCode: res.ok ? '' : 'OUT_OF_USAGE_CREDITS',
    updatedAt: nowMs,
    dailyStat: {
      day: auDayIso(new Date(nowMs)),
      ownerUid: params.uid,
      success: res.ok,
    },
  });

  const projectId = getExpectedFirebaseProjectId(env);
  const databaseId = getExpectedFirebaseDatabaseId(env);
  await updateUserOddsApiKeyWithIdToken(projectId, databaseId, params.uid, cleanKey, params.idToken);

  const quota = mapQuotaRowToInfo(
    d1Write.row || {
      key_hash: keyId,
      requests_remaining: Number.isFinite(remNum) ? remNum : outOfCredits ? 0 : null,
      requests_used: Number.isFinite(usedNum) ? usedNum : null,
      requests_last: 0,
      monthly_limit: configuredLimit,
      last_checked_at: nowMs,
      last_success_at: res.ok ? nowMs : 0,
      last_error_code: res.ok ? '' : 'OUT_OF_USAGE_CREDITS',
      updated_at: nowMs,
    },
    {
      keyScope: 'personal',
      keyLast4,
      keyStatus: 'ok',
      keyError: null,
      configuredMonthlyLimit: configuredLimit,
      quotaUnavailable: !d1Write.ok,
    }
  );

  return {
    configured: true,
    quota,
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
  const quota = await getQuotaForKeyWorker(env, fallback.keyId, fallback.keyScope, fallback.keyLast4, {
    status: fallback.status,
    errorMessage: fallback.errorMessage,
  });
  return {
    configured: Boolean(fallback.apiKey),
    quota,
  };
}

export async function refreshUserQuotaWorker(
  env: WorkerEnv,
  params: { uid: string; email?: string; idToken: string }
): Promise<{ quota: OddsQuotaInfo }> {
  const resolved = await resolveUserOddsKeyWorker(env, params);
  if (!resolved.apiKey || resolved.keyScope !== 'personal') {
    const status = resolved.status === 'delegated_auth_stale' ? 401 : resolved.status === 'firestore_key_lookup_failed' ? 503 : 400;
    throw new OddsWorkerError(
      status,
      resolved.errorMessage || 'Personal Odds API key required for quota refresh',
      mapQuotaRowToInfo(null, {
        keyScope: resolved.keyScope,
        keyLast4: resolved.keyLast4,
        keyStatus: resolved.status,
        keyError: resolved.errorMessage || 'Personal API key missing',
        configuredMonthlyLimit: null,
        quotaUnavailable: false,
      })
    );
  }

  const quotaFreeUrl = `https://api.the-odds-api.com/v4/sports?apiKey=${encodeURIComponent(resolved.apiKey)}`;
  const res = await fetch(quotaFreeUrl, {
    headers: { 'User-Agent': 'LegPickerWorker/1.0' },
  });
  const nowMs = Date.now();

  const remRaw = res.headers.get('x-requests-remaining');
  const usedRaw = res.headers.get('x-requests-used');
  const lastRaw = res.headers.get('x-requests-last');
  const remNum = remRaw != null && remRaw !== '' ? Number(remRaw) : NaN;
  const usedNum = usedRaw != null && usedRaw !== '' ? Number(usedRaw) : NaN;
  const lastNum = lastRaw != null && lastRaw !== '' ? Number(lastRaw) : NaN;
  const configuredLimit = resolveConfiguredMonthlyLimit(env, res.headers);

  let bodyText = '';
  if (!res.ok) {
    bodyText = await res.text().catch(() => '');
  }

  const outOfCredits =
    !res.ok &&
    (res.status === 429 ||
      /OUT_OF_USAGE_CREDITS/i.test(bodyText) ||
      (res.status === 401 && remNum === 0));
  const invalidKey = !res.ok && !outOfCredits && (res.status === 401 || res.status === 403);
  const errorCode = res.ok
    ? ''
    : outOfCredits
      ? 'OUT_OF_USAGE_CREDITS'
      : invalidKey
        ? 'INVALID_KEY'
        : `HTTP_${res.status}`;

  const d1Write = await upsertQuotaToD1(env.DB, {
    keyHash: resolved.keyId,
    requestsRemaining: outOfCredits ? 0 : Number.isFinite(remNum) ? remNum : null,
    requestsUsed: Number.isFinite(usedNum) ? usedNum : null,
    requestsLast: Number.isFinite(lastNum) || res.ok ? (Number.isFinite(lastNum) ? lastNum : 0) : null,
    monthlyLimit: configuredLimit,
    lastCheckedAt: nowMs,
    lastSuccessAt: res.ok ? nowMs : 0,
    lastErrorCode: errorCode,
    updatedAt: nowMs,
  });

  const quota = mapQuotaRowToInfo(
    d1Write.row || {
      key_hash: resolved.keyId,
      requests_remaining: outOfCredits ? 0 : Number.isFinite(remNum) ? remNum : null,
      requests_used: Number.isFinite(usedNum) ? usedNum : null,
      requests_last: Number.isFinite(lastNum) || res.ok ? (Number.isFinite(lastNum) ? lastNum : 0) : null,
      monthly_limit: configuredLimit,
      last_checked_at: nowMs,
      last_success_at: res.ok ? nowMs : 0,
      last_error_code: errorCode,
      updated_at: nowMs,
    },
    {
      keyScope: 'personal',
      keyLast4: resolved.keyLast4,
      keyStatus: res.ok ? 'ok' : invalidKey ? 'invalid_key' : 'error',
      keyError: res.ok ? null : bodyText ? bodyText.slice(0, 120) : `HTTP ${res.status}`,
      configuredMonthlyLimit: configuredLimit,
      quotaUnavailable: !d1Write.ok,
    }
  );

  if (!res.ok) {
    if (outOfCredits) {
      throw new OddsWorkerError(429, 'Monthly quota exhausted', quota);
    }
    if (invalidKey) {
      throw new OddsWorkerError(401, 'Your personal Odds API key was rejected by The Odds API.', quota);
    }
    throw new OddsWorkerError(502, `Quota refresh failed (${res.status})`, quota);
  }

  return { quota };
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
  const userQuota = await getQuotaForKeyWorker(
    env,
    resolved.keyId,
    resolved.keyScope,
    resolved.keyLast4,
    {
      status: resolved.status,
      errorMessage: resolved.errorMessage,
    }
  );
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

  if (userQuota.quotaCacheStatus === 'unavailable') {
    if (existing && existing.bookmakers.length) {
      return {
        bookmakers: existing.bookmakers,
        cached: true,
        stale: true,
        creditsUsed: 0,
        creditsSaved: requestedMarkets.length,
        quota: userQuota,
        warning: 'Shared D1 quota cache is temporarily unavailable — showing earlier cached prices.',
        updatedAt: existing.updatedAt,
      };
    }
    throw new OddsWorkerError(
      503,
      'quota_cache_unavailable: Shared D1 quota cache is temporarily unavailable. Please try again shortly.',
      userQuota
    );
  }

  if (userQuota.remaining !== null && userQuota.remaining < missingMarkets.length) {
    const remLabel = formatCreditsLeftSuffix(userQuota.remaining, userQuota.monthlyLimit);
    if (existing && existing.bookmakers.length) {
      return {
        bookmakers: existing.bookmakers,
        cached: true,
        stale: true,
        creditsUsed: 0,
        creditsSaved: requestedMarkets.length,
        quota: userQuota,
        warning: `Only ${remLabel} credits left on your key — showing earlier cached prices.`,
        updatedAt: existing.updatedAt,
      };
    }
    throw new OddsWorkerError(
      429,
      `Your Odds API limit is reached (${remLabel} credits left; need ${missingMarkets.length}). Type Sportsbet odds manually.`,
      userQuota
    );
  }

  const eventsCacheUrl = 'https://cache.legpicker.internal/odds-events-nba';
  let eventsDoc = await readCacheJson<{ events: OddsEventItem[]; updatedAt: number }>(eventsCacheUrl);
  let events: OddsEventItem[];
  if (eventsDoc && now - eventsDoc.updatedAt < ODDS_TTL_SECONDS * 1000) {
    events = eventsDoc.events;
  } else {
    const eventsRes = await fetchOddsApiJsonWorker<OddsEventItem[]>({
      env,
      url: `${ODDS_API_BASE}/events?apiKey=${encodeURIComponent(resolved.apiKey)}`,
      fallbackCost: 0,
      keyId: resolved.keyId,
      keyScope: resolved.keyScope,
      keyLast4: resolved.keyLast4,
      ownerUid: uid,
      isFreeMetadataRequest: true,
    });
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

  const oddsRes = await fetchOddsApiJsonWorker<{ bookmakers?: Bookmaker[] }>({
    env,
    url: `${ODDS_API_BASE}/events/${encodeURIComponent(matched.id)}/odds?regions=au&markets=${missingMarkets.join(',')}&oddsFormat=decimal&apiKey=${encodeURIComponent(resolved.apiKey)}`,
    fallbackCost: missingMarkets.length,
    keyId: resolved.keyId,
    keyScope: resolved.keyScope,
    keyLast4: resolved.keyLast4,
    ownerUid: uid,
  });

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
  env: WorkerEnv;
  home: string;
  away: string;
  markets: AllowedOddsMarket[];
  resolvedKey: {
    apiKey: string;
    keyId: string;
    keyScope: 'personal' | 'shared';
    keyLast4: string | null;
  };
  ownerUid?: string;
  cachedEvents?: OddsEventItem[] | null;
  onSubrequest?: (count?: number) => void;
}): Promise<{
  bookmakers: Bookmaker[];
  creditsUsed: number;
  quota: OddsQuotaInfo;
  events: OddsEventItem[];
}> {
  const { env, home, away, markets, resolvedKey, ownerUid, cachedEvents, onSubrequest } = params;
  const now = Date.now();
  const normHome = normalizeTeamName(home);
  const normAway = normalizeTeamName(away);

  let events = cachedEvents || null;
  if (!events) {
    const eventsCacheUrl = 'https://cache.legpicker.internal/odds-events-nba';
    const eventsDoc = await readCacheJson<{ events: OddsEventItem[]; updatedAt: number }>(
      eventsCacheUrl,
      onSubrequest
    );
    if (eventsDoc && now - eventsDoc.updatedAt < ODDS_TTL_SECONDS * 1000 && Array.isArray(eventsDoc.events)) {
      events = eventsDoc.events;
    } else {
      const eventsRes = await fetchOddsApiJsonWorker<OddsEventItem[]>({
        env,
        url: `${ODDS_API_BASE}/events?apiKey=${encodeURIComponent(resolvedKey.apiKey)}`,
        fallbackCost: 0,
        keyId: resolvedKey.keyId,
        keyScope: resolvedKey.keyScope,
        keyLast4: resolvedKey.keyLast4,
        ownerUid,
        isFreeMetadataRequest: true,
        onSubrequest,
      });
      events = eventsRes.data;
      await writeCacheJson(
        eventsCacheUrl,
        { events, updatedAt: Date.now() },
        ODDS_TTL_SECONDS,
        onSubrequest
      );
    }
  }

  const matched = events.find((e) => {
    const h = normalizeTeamName(e.home_team);
    const a = normalizeTeamName(e.away_team);
    return (h === normHome && a === normAway) || (h === normAway && a === normHome);
  });
  if (!matched) {
    const quota = await getQuotaForKeyWorker(
      env,
      resolvedKey.keyId,
      resolvedKey.keyScope,
      resolvedKey.keyLast4,
      undefined,
      onSubrequest
    );
    throw new OddsWorkerError(502, `Game '${away} @ ${home}' not found in Odds API NBA feed`, quota);
  }

  const oddsRes = await fetchOddsApiJsonWorker<{ bookmakers?: Bookmaker[] }>({
    env,
    url: `${ODDS_API_BASE}/events/${encodeURIComponent(matched.id)}/odds?regions=au&markets=${markets.join(',')}&oddsFormat=decimal&apiKey=${encodeURIComponent(resolvedKey.apiKey)}`,
    fallbackCost: markets.length,
    keyId: resolvedKey.keyId,
    keyScope: resolvedKey.keyScope,
    keyLast4: resolvedKey.keyLast4,
    ownerUid,
    onSubrequest,
  });

  return {
    bookmakers: oddsRes.data.bookmakers || [],
    creditsUsed: oddsRes.cost,
    quota: oddsRes.quota,
    events,
  };
}

export { hashKeyId, parseConfiguredOddsKeys };
