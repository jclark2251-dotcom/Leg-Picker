import type {
  ApiMetricsSnapshot,
  ClosingSnapshotLogEntry,
  ClosingWatchedDiagnostics,
  OddsKeyResolutionStatus,
  OddsQuotaInfo,
  OddsSnapshotCapture,
  OddsSnapshotDoc,
  ShadowLegLog,
  StatKey,
} from '../src/types';
import {
  auDayWorker,
  chooseClosingMarketsWorker,
  cleanPrice,
  CLOSING_WINDOW_MS,
  DEFAULT_DAILY_ODDS_BUDGET,
  enrichShadowLogWithClosingCaptureWorker,
  extractSnapshotLinesWorker,
  isConfirmedPlacedBetWorker,
  MARKET_TO_STAT,
  markShadowLogMissingIfPastTipWorker,
  MAX_SHADOW_LOGS_STORED,
  mergeIncomingShadowLogWorker,
  normalizePlayerNameWorker,
  sanitizeShadowLogWorker,
  STAT_TO_MARKET,
  VALID_EID_RE,
} from './closingLogic';
import { decryptUserSecret, encryptUserSecret } from './crypto';
import {
  type ClosingUserRow,
  readOddsApiDailyStatsD1,
  safeParseJsonRecord,
  upsertClosingUserAuth,
} from './d1';
import {
  exchangeFirebaseRefreshToken,
  FirebaseTokenExchangeError,
  FirestoreHttpError,
  getExpectedFirebaseDatabaseId,
  getExpectedFirebaseProjectId,
  getFirebaseWebApiKey,
  getUserProfileWithIdToken,
} from './firestore';
import {
  ALLOWED_ODDS_MARKETS,
  type AllowedOddsMarket,
  fetchFreshEventOddsForClosingWorker,
  getQuotaForKeyWorker,
  hashKeyId,
  ODDS_API_KEY_RE,
  OddsWorkerError,
  parseConfiguredOddsKeys,
  resolveUserOddsKeyWorker,
} from './odds';
import type { WorkerD1Database, WorkerD1PreparedStatement, WorkerEnv, WorkerSubrequestBudget } from './types';

const ESPN_SCOREBOARD_URL = 'https://site.api.espn.com/apis/site/v2/sports/basketball/nba/scoreboard';
const CLOSING_LOCK_TTL_MS = 60_000;
const GAME_IN_FLIGHT_TTL_MS = 55_000;
const TOKEN_REFRESH_BUFFER_MS = 90_000;
const PUSH_RESERVE_SUBREQUESTS = 21;
const MAX_SYNC_WATCHED_GAMES = 60;
const D1_IN_CLAUSE_CHUNK = 80;
const PARTIAL_MISSING_MARKETS_REASON = 'partial_missing_placed_markets';
// Option 1: fixed subrequest cost before deferStmts (1 defer + 1 drainPending + 1 drainBatch +
// 1 lease + 2 /odds & quota + 1 pre-commit snap/log batch + 1 finally lock release = 8),
// plus the exact number of 50-statement D1 commit batches required for effectiveLogEntries.
const RACE_DEFER_MIN_REMAINING_BEFORE_DEFER_BASE = 8;
const ALLOWED_MARKETS_SET = new Set<string>(ALLOWED_ODDS_MARKETS);

function parsePendingMarketsJson(raw?: string | null): AllowedOddsMarket[] {
  if (!raw || typeof raw !== 'string') return [];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const seen = new Set<AllowedOddsMarket>();
    const out: AllowedOddsMarket[] = [];
    for (const m of parsed) {
      if (typeof m === 'string' && ALLOWED_MARKETS_SET.has(m) && !seen.has(m as AllowedOddsMarket)) {
        seen.add(m as AllowedOddsMarket);
        out.push(m as AllowedOddsMarket);
      }
    }
    return out;
  } catch {
    return [];
  }
}

function findLatestClosingCapture(captures: OddsSnapshotCapture[]): { index: number; capture: OddsSnapshotCapture } | null {
  for (let i = captures.length - 1; i >= 0; i--) {
    if (captures[i]?.kind === 'closing') {
      return { index: i, capture: captures[i] };
    }
  }
  return null;
}

function mergeClosingSnapshotCaptureWorker(
  prev: OddsSnapshotCapture,
  followUp: OddsSnapshotCapture
): OddsSnapshotCapture {
  const seenKeys = new Set<string>();
  const mergedLines: OddsSnapshotCapture['lines'] = [];
  const pushUnique = (lines: OddsSnapshotCapture['lines'] | undefined) => {
    for (const line of lines || []) {
      const k = `${line.bkKey}|${line.normPlayer}|${line.stat}|${line.line}|${line.rawPoint ?? line.line}`;
      if (!seenKeys.has(k)) {
        seenKeys.add(k);
        mergedLines.push(line);
      }
    }
  };
  pushUnique(prev.lines);
  pushUnique(followUp.lines);
  const mergedMarkets = Array.from(new Set([...(prev.markets || []), ...(followUp.markets || [])]));
  return {
    ts: prev.ts, // preserve original first-capture closing timestamp
    kind: 'closing',
    lines: mergedLines,
    creditsUsed: (Number(prev.creditsUsed) || 0) + (Number(followUp.creditsUsed) || 0),
    markets: mergedMarkets,
    topLegsCount: Math.max(Number(prev.topLegsCount) || 0, Number(followUp.topLegsCount) || 0),
  };
}

function compareWatchedGamesByPriority<T extends { startMs: number; weight?: number }>(
  a: T,
  b: T,
  nowMs: number
): number {
  const aTier = a.startMs >= nowMs ? 0 : a.startMs <= 0 ? 1 : 2;
  const bTier = b.startMs >= nowMs ? 0 : b.startMs <= 0 ? 1 : 2;
  if (aTier !== bTier) return aTier - bTier;
  if (aTier === 0) return a.startMs - b.startMs; // Upcoming: earliest tip-off first
  if (aTier === 2) return b.startMs - a.startMs; // Past-tip unsettled: most recent first
  return (b.weight || 0) - (a.weight || 0);
}

function scopeShadowDbId(uid: string, rawId: string): string {
  return `${uid}::${rawId}`;
}

export interface WatchedGameRow {
  eid: string;
  game: string;
  start: string;
  start_ms: number;
  home: string;
  away: string;
  pending_bets_count: number;
  shadow_legs_count: number;
  markets_json: string;
  owner_uid: string;
  owner_email: string;
  first_watched_at?: number;
  closing_captured_at: number;
  closing_status: string;
  closing_failure_reason: string;
  in_flight_until: number;
  updated_at: number;
}

interface ClosingConfigRow {
  daily_limit: number;
  last_poll_at: number;
  last_success_at: number;
  last_poll_status: string;
  recent_logs_json: string;
  updated_at: number;
}

interface ClosingDailyBudgetRow {
  day: string;
  closing_snapshots: number;
  closing_credits_used: number;
  skipped_budget: number;
  skipped_eids_json: string;
  updated_at: number;
}

interface ClosingSnapshotRow {
  eid: string;
  game: string;
  start: string;
  closing_captured_at: number;
  captures_json: string;
  updated_at: number;
}

interface ClosingShadowLogRow {
  id: string;
  eid: string;
  owner_uid: string;
  settled: number;
  closing_captured_at: number;
  created_at: number;
  payload_json: string;
  updated_at: number;
}

export interface ClosingPollSummary {
  skipped: boolean;
  reason?: string;
  lockActive?: boolean;
  watchedChecked: number;
  inWindowCount: number;
  capturedCount: number;
  creditsUsed: number;
  budgetSkippedCount: number;
  pastTipMarkedMissing: number;
  errorsCount: number;
}

function safeParseJsonArray<T>(raw: string | null | undefined): T[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? (parsed as T[]) : [];
  } catch {
    return [];
  }
}

function safeParseShadowLog(raw: string | null | undefined): ShadowLegLog | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const s = parsed as ShadowLegLog;
      return s.id ? s : null;
    }
  } catch {
    // ignore corrupt row
  }
  return null;
}

function parseStartMs(start: string | null | undefined): number {
  if (!start) return 0;
  const ms = Date.parse(start);
  return Number.isFinite(ms) && ms > 0 ? ms : 0;
}

function espnDateForAuDay(auDayStr: string): string {
  // NBA game dates on ESPN scoreboard align reliably with auDay or previous US calendar day;
  // check auDay-1 in YYYYMMDD or auDay depending on caller.
  return auDayStr.replace(/-/g, '');
}

async function fetchEspnScoreboardEventsByDate(
  yyyymmdd: string
): Promise<Array<{ eid: string; game: string; start: string; home: string; away: string }>> {
  const res = await fetch(`${ESPN_SCOREBOARD_URL}?dates=${encodeURIComponent(yyyymmdd)}`, {
    headers: { 'User-Agent': 'LegPickerWorker/1.0' },
  });
  if (!res.ok) return [];
  const data = (await res.json()) as {
    events?: Array<{
      id?: string;
      shortName?: string;
      date?: string;
      competitions?: Array<{
        competitors?: Array<{
          homeAway?: string;
          team?: { displayName?: string; name?: string; abbreviation?: string };
        }>;
      }>;
    }>;
  };
  const out: Array<{ eid: string; game: string; start: string; home: string; away: string }> = [];
  for (const ev of data.events || []) {
    const eid = String(ev.id || '').trim();
    if (!eid || !VALID_EID_RE.test(eid)) continue;
    const comps = ev.competitions?.[0]?.competitors || [];
    const homeComp = comps.find((c) => c.homeAway === 'home') || comps[0];
    const awayComp = comps.find((c) => c.homeAway === 'away') || comps[1];
    const home = String(homeComp?.team?.displayName || homeComp?.team?.name || '').trim();
    const away = String(awayComp?.team?.displayName || awayComp?.team?.name || '').trim();
    if (!home || !away) continue;
    out.push({
      eid,
      game: String(ev.shortName || `${awayComp?.team?.abbreviation || ''} @ ${homeComp?.team?.abbreviation || ''}`).trim(),
      start: String(ev.date || '').trim(),
      home,
      away,
    });
  }
  return out;
}

export interface ResolvedCronKeySuccess {
  ok: true;
  status: 'ok';
  apiKey: string;
  keyId: string;
  keyScope: 'personal' | 'shared';
  keyLast4: string | null;
}

export interface ResolvedCronKeyFailure {
  ok: false;
  status: Exclude<OddsKeyResolutionStatus, 'ok'>;
  reason: string;
}

export type ResolvedCronKeyResult = ResolvedCronKeySuccess | ResolvedCronKeyFailure;

export async function resolveClosingOddsKeyForOwner(params: {
  env: WorkerEnv;
  db: WorkerD1Database;
  ownerUid: string;
  ownerEmail: string;
  nowMs: number;
  budget: WorkerSubrequestBudget;
  inInvocationCache: Map<string, ResolvedCronKeyResult>;
  reserveSubrequests?: number;
}): Promise<ResolvedCronKeyResult> {
  const { env, db, ownerUid, ownerEmail, nowMs, budget, inInvocationCache, reserveSubrequests = 0 } = params;
  const effectiveBudgetLimit = budget.limit - reserveSubrequests;
  const cacheKey = `${ownerUid}|${ownerEmail}`;
  const cached = inInvocationCache.get(cacheKey);
  if (cached) return cached;

  const remember = (res: ResolvedCronKeyResult): ResolvedCronKeyResult => {
    inInvocationCache.set(cacheKey, res);
    return res;
  };

  const encryptionKey = (env.TOKEN_ENCRYPTION_KEY || '').trim();
  const webApiKey = getFirebaseWebApiKey(env);
  const projectId = getExpectedFirebaseProjectId(env);
  const databaseId = getExpectedFirebaseDatabaseId(env);
  let personalLookupSucceeded = false;

  if (ownerUid) {
    if (!encryptionKey) {
      return remember({
        ok: false,
        status: 'firestore_key_lookup_failed',
        reason: 'firestore_key_lookup_failed: TOKEN_ENCRYPTION_KEY secret not configured on Worker',
      });
    }
    if (!webApiKey) {
      return remember({
        ok: false,
        status: 'firestore_key_lookup_failed',
        reason: 'firestore_key_lookup_failed: FIREBASE_WEB_API_KEY not configured on Worker',
      });
    }

    // Load from closing_users first, then fall back to worker_users (push registration)
    budget.used += 1;
    const [cuRes, wuRes] = await db.batch([
      db
        .prepare(
          `SELECT uid, encrypted_refresh_token, encrypted_id_token, id_token_expires_at,
                  auth_stale, last_error, updated_at
           FROM closing_users
           WHERE uid = ?`
        )
        .bind(ownerUid),
      db
        .prepare(
          `SELECT uid, encrypted_refresh_token, encrypted_id_token, id_token_expires_at,
                  auth_stale, last_error, updated_at
           FROM worker_users
           WHERE uid = ? AND auth_stale = 0`
        )
        .bind(ownerUid),
    ]);
    const cuRow = (cuRes.results?.[0] as unknown as ClosingUserRow | undefined) || undefined;
    const wuRow = (wuRes.results?.[0] as unknown as ClosingUserRow | undefined) || undefined;
    const authRow =
      cuRow && (cuRow.encrypted_refresh_token || cuRow.encrypted_id_token)
        ? cuRow
        : wuRow;

    if (!authRow) {
      return remember({
        ok: false,
        status: 'delegated_auth_stale',
        reason:
          'delegated_auth_stale: no delegated background Firebase token saved — reopen app while signed in',
      });
    }
    if (authRow.auth_stale === 1 && !authRow.encrypted_refresh_token) {
      return remember({
        ok: false,
        status: 'delegated_auth_stale',
        reason: `delegated_auth_stale: delegated Firebase session expired (${authRow.last_error || 'stale'}) — reopen app while signed in`,
      });
    }

    let idToken = '';
    let usedCachedIdToken = false;
    if (
      authRow.encrypted_id_token &&
      Number(authRow.id_token_expires_at) > nowMs + TOKEN_REFRESH_BUFFER_MS
    ) {
      try {
        idToken = await decryptUserSecret(authRow.encrypted_id_token, encryptionKey, ownerUid);
        usedCachedIdToken = Boolean(idToken);
      } catch {
        idToken = '';
      }
    }

    let refreshFailure: ResolvedCronKeyFailure | null = null;
    const refreshIdToken = async (): Promise<string | null> => {
      if (!authRow.encrypted_refresh_token) {
        refreshFailure = {
          ok: false,
          status: 'delegated_auth_stale',
          reason:
            'delegated_auth_stale: delegated ID token expired and no refresh token stored — reopen app while signed in',
        };
        return null;
      }
      if (budget.used >= effectiveBudgetLimit) {
        refreshFailure = {
          ok: false,
          status: 'firestore_key_lookup_failed',
          reason: 'firestore_key_lookup_failed: Worker subrequest cap reached before token refresh',
        };
        return null;
      }
      let refreshToken = '';
      try {
        refreshToken = await decryptUserSecret(
          authRow.encrypted_refresh_token,
          encryptionKey,
          ownerUid
        );
      } catch {
        budget.used += 1;
        await db
          .prepare(
            `UPDATE closing_users
             SET auth_stale = 1, last_error = 'decrypt_refresh_failed', updated_at = ?
             WHERE uid = ?`
          )
          .bind(nowMs, ownerUid)
          .run();
        refreshFailure = {
          ok: false,
          status: 'delegated_auth_stale',
          reason: 'delegated_auth_stale: failed to decrypt delegated refresh token — reopen app while signed in',
        };
        return null;
      }

      budget.used += 1;
      try {
        const refreshed = await exchangeFirebaseRefreshToken({
          refreshToken,
          apiKey: webApiKey,
          expectedUid: ownerUid,
        });
        const [encRefresh, encId] = await Promise.all([
          encryptUserSecret(refreshed.refreshToken, encryptionKey, ownerUid),
          encryptUserSecret(refreshed.idToken, encryptionKey, ownerUid),
        ]);
        budget.used += 1;
        await upsertClosingUserAuth(db, {
          uid: ownerUid,
          encryptedRefreshToken: encRefresh,
          encryptedIdToken: encId,
          idTokenExpiresAt: refreshed.expiresAtMs,
          nowMs,
        });
        return refreshed.idToken;
      } catch (err) {
        if (err instanceof FirebaseTokenExchangeError && err.permanentRevoked) {
          budget.used += 1;
          await db
            .prepare(
              `UPDATE closing_users
               SET encrypted_refresh_token = NULL, encrypted_id_token = NULL,
                   id_token_expires_at = 0, auth_stale = 1, last_error = ?, updated_at = ?
               WHERE uid = ?`
            )
            .bind(err.code.slice(0, 64), nowMs, ownerUid)
            .run();
          refreshFailure = {
            ok: false,
            status: 'delegated_auth_stale',
            reason: `delegated_auth_stale: Firebase session revoked (${err.code}) — reopen app while signed in`,
          };
        } else {
          refreshFailure = {
            ok: false,
            status: 'delegated_auth_stale',
            reason: 'delegated_auth_stale: temporary Firebase token exchange failure — reopen app while signed in',
          };
        }
        return null;
      }
    };

    if (!idToken) {
      const fresh = await refreshIdToken();
      if (fresh) {
        idToken = fresh;
        usedCachedIdToken = false;
      }
    }

    if (!idToken) {
      return remember(
        refreshFailure || {
          ok: false,
          status: 'delegated_auth_stale',
          reason: 'delegated_auth_stale: delegated Firebase token unavailable — reopen app while signed in',
        }
      );
    }

    if (budget.used >= effectiveBudgetLimit) {
      return remember({
        ok: false,
        status: 'firestore_key_lookup_failed',
        reason: 'firestore_key_lookup_failed: Worker subrequest cap reached before Firestore key lookup',
      });
    }

    const readProfile = async (token: string) => {
      budget.used += 1;
      return getUserProfileWithIdToken(projectId, databaseId, ownerUid, token);
    };
    const classifyLookupError = (err: unknown): ResolvedCronKeyFailure => {
      if (err instanceof FirestoreHttpError && (err.status === 401 || err.status === 403)) {
        return {
          ok: false,
          status: 'delegated_auth_stale',
          reason: `delegated_auth_stale: Firestore rejected delegated Firebase auth (${err.status}) — reopen app while signed in`,
        };
      }
      return {
        ok: false,
        status: 'firestore_key_lookup_failed',
        reason:
          err instanceof Error
            ? `firestore_key_lookup_failed: ${err.message.slice(0, 120)}`
            : 'firestore_key_lookup_failed: Firestore profile lookup failed',
      };
    };

    try {
      const profile = await readProfile(idToken);
      const rawUserKey =
        typeof profile?.data?.oddsApiKey === 'string'
          ? profile.data.oddsApiKey.trim()
          : '';
      if (rawUserKey) {
        if (ODDS_API_KEY_RE.test(rawUserKey)) {
          return remember({
            ok: true,
            status: 'ok',
            apiKey: rawUserKey,
            keyId: await hashKeyId(rawUserKey),
            keyScope: 'personal',
            keyLast4: rawUserKey.slice(-4),
          });
        }
        return remember({
          ok: false,
          status: 'personal_key_missing',
          reason: 'personal_key_missing: saved personal Odds API key in Firestore profile is invalid',
        });
      }
      personalLookupSucceeded = true;
    } catch (err) {
      if (err instanceof FirestoreHttpError && err.status === 401 && usedCachedIdToken) {
        const fresh = await refreshIdToken();
        if (!fresh) {
          return remember(
            refreshFailure || {
              ok: false,
              status: 'delegated_auth_stale',
              reason: 'delegated_auth_stale: Firebase ID token expired and refresh failed — reopen app while signed in',
            }
          );
        }
        if (budget.used >= effectiveBudgetLimit) {
          return remember({
            ok: false,
            status: 'firestore_key_lookup_failed',
            reason: 'firestore_key_lookup_failed: Worker subrequest cap reached before Firestore retry',
          });
        }
        try {
          const profile = await readProfile(fresh);
          const rawUserKey =
            typeof profile?.data?.oddsApiKey === 'string'
              ? profile.data.oddsApiKey.trim()
              : '';
          if (rawUserKey) {
            if (ODDS_API_KEY_RE.test(rawUserKey)) {
              return remember({
                ok: true,
                status: 'ok',
                apiKey: rawUserKey,
                keyId: await hashKeyId(rawUserKey),
                keyScope: 'personal',
                keyLast4: rawUserKey.slice(-4),
              });
            }
            return remember({
              ok: false,
              status: 'personal_key_missing',
              reason: 'personal_key_missing: saved personal Odds API key in Firestore profile is invalid',
            });
          }
          personalLookupSucceeded = true;
        } catch (retryErr) {
          return remember(classifyLookupError(retryErr));
        }
      } else {
        return remember(classifyLookupError(err));
      }
    }
  }

  // Only reach shared Worker secrets when no ownerUid exists OR Firestore lookup
  // definitively succeeded and confirmed the user has no personal Odds API key saved.
  if (ownerUid && !personalLookupSucceeded) {
    return remember({
      ok: false,
      status: 'firestore_key_lookup_failed',
      reason: 'firestore_key_lookup_failed: personal Odds API key lookup did not complete',
    });
  }

  const { byPrincipal, fallback } = parseConfiguredOddsKeys(env);
  const emailLower = ownerEmail.trim().toLowerCase();
  const uidLower = ownerUid.trim().toLowerCase();
  const mappedPersonal =
    (emailLower && byPrincipal.get(emailLower)) || (uidLower && byPrincipal.get(uidLower)) || '';
  if (mappedPersonal && ODDS_API_KEY_RE.test(mappedPersonal)) {
    return remember({
      ok: true,
      status: 'ok',
      apiKey: mappedPersonal,
      keyId: await hashKeyId(mappedPersonal),
      keyScope: 'personal',
      keyLast4: mappedPersonal.slice(-4),
    });
  }
  if (fallback && ODDS_API_KEY_RE.test(fallback)) {
    return remember({
      ok: true,
      status: 'ok',
      apiKey: fallback,
      keyId: await hashKeyId(fallback),
      keyScope: 'shared',
      keyLast4: null,
    });
  }

  return remember({
    ok: false,
    status: 'personal_key_missing',
    reason:
      'personal_key_missing: no personal Odds API key in Firestore profile and no shared ODDS_API_KEY secret configured',
  });
}

export async function syncResearchStateWorker(params: {
  env: WorkerEnv;
  db: WorkerD1Database;
  uid: string;
  email?: string;
  idToken: string;
  idTokenExpMs: number;
  isCallerAdmin: boolean;
  watchedGames: Array<{
    eid?: string;
    game?: string;
    start?: string;
    home?: string;
    away?: string;
    pendingBetsCount?: number;
    shadowLegsCount?: number;
    markets?: string[];
  }>;
  shadowLogs: ShadowLegLog[];
  refreshToken?: string;
}): Promise<{ ok: true; updatedShadowLogs: ShadowLegLog[]; triggerInWindowEids: string[] }> {
  const {
    env,
    db,
    uid,
    email = '',
    idToken,
    idTokenExpMs,
    isCallerAdmin,
    watchedGames,
    shadowLogs,
    refreshToken,
  } = params;
  const now = Date.now();
  const encryptionKey = (env.TOKEN_ENCRYPTION_KEY || '').trim();

  // Persist delegated encrypted Firebase tokens into closing_users (never plaintext API keys!)
  if (encryptionKey && idToken) {
    try {
      const cleanRefresh = typeof refreshToken === 'string' ? refreshToken.trim() : '';
      const [encId, encRefresh] = await Promise.all([
        encryptUserSecret(idToken, encryptionKey, uid),
        cleanRefresh && cleanRefresh.length <= 4096
          ? encryptUserSecret(cleanRefresh, encryptionKey, uid)
          : Promise.resolve(null),
      ]);
      await upsertClosingUserAuth(db, {
        uid,
        encryptedRefreshToken: encRefresh,
        encryptedIdToken: encId,
        idTokenExpiresAt: idTokenExpMs,
        nowMs: now,
      });
    } catch {
      // Non-fatal: sync still stores watched games and shadow logs
    }
  }

  // Deduplicate by eid, merge metadata, and prioritise upcoming games before applying active sync cap
  const dedupedGames = new Map<
    string,
    {
      eid: string;
      game?: string;
      start?: string;
      home?: string;
      away?: string;
      pendingBetsCount: number;
      shadowLegsCount: number;
      markets: string[];
      startMs: number;
      weight: number;
    }
  >();
  for (const raw of watchedGames || []) {
    if (!raw?.eid || !VALID_EID_RE.test(raw.eid)) continue;
    const prev = dedupedGames.get(raw.eid);
    const pending = Math.max(0, Math.min(500, Math.round(Number(raw.pendingBetsCount) || 0)));
    const shadow = Math.max(0, Math.min(2000, Math.round(Number(raw.shadowLegsCount) || 0)));
    const startStr = raw.start || prev?.start || '';
    const startMs = parseStartMs(startStr);
    const markets = prev
      ? Array.from(new Set([...prev.markets, ...(raw.markets || [])]))
      : [...(raw.markets || [])];
    const nextPending = Math.max(prev?.pendingBetsCount || 0, pending);
    const nextShadow = Math.max(prev?.shadowLegsCount || 0, shadow);
    dedupedGames.set(raw.eid, {
      eid: raw.eid,
      game: prev?.game || raw.game,
      start: startStr,
      home: prev?.home || raw.home,
      away: prev?.away || raw.away,
      pendingBetsCount: nextPending,
      shadowLegsCount: nextShadow,
      markets,
      startMs,
      weight: nextPending + nextShadow,
    });
  }

  const incomingGames = Array.from(dedupedGames.values())
    .sort((a, b) => compareWatchedGamesByPriority(a, b, now))
    .slice(0, MAX_SYNC_WATCHED_GAMES);
  const incomingLogs = (shadowLogs || [])
    .filter((l): l is ShadowLegLog => Boolean(l && typeof l.id === 'string' && l.id.trim() && l.id.length <= 120))
    .slice(-1000);

  const gameEids = incomingGames.map((g) => g.eid);
  const dbLogIds = incomingLogs.map((l) => scopeShadowDbId(uid, l.id));
  const logEids = Array.from(
    new Set(incomingLogs.map((l) => l.eid).filter((e): e is string => Boolean(e && VALID_EID_RE.test(e))))
  );
  const allSnapEids = Array.from(new Set([...gameEids, ...logEids]));

  const existingGamesMap = new Map<string, WatchedGameRow>();
  const existingLogsMap = new Map<string, ShadowLegLog>();
  const snapshotsMap = new Map<string, { closingCapturedAt: number; closingCapture: OddsSnapshotCapture | null }>();

  // Load existing rows in minimal D1 batches (chunked safely under D1's 100-bind-parameter limit)
  const readStmts: WorkerD1PreparedStatement[] = [];
  const gameChunks: string[][] = [];
  for (let i = 0; i < gameEids.length; i += D1_IN_CLAUSE_CHUNK) {
    gameChunks.push(gameEids.slice(i, i + D1_IN_CLAUSE_CHUNK));
  }
  for (const chunk of gameChunks) {
    readStmts.push(
      db
        .prepare(
          `SELECT eid, game, start, start_ms, home, away, pending_bets_count, shadow_legs_count,
                  markets_json, owner_uid, owner_email, first_watched_at, closing_captured_at, closing_status,
                  closing_failure_reason, in_flight_until, updated_at
           FROM closing_watched_games
           WHERE eid IN (${chunk.map(() => '?').join(', ')})`
        )
        .bind(...chunk)
    );
  }
  const snapChunks: string[][] = [];
  for (let i = 0; i < allSnapEids.length; i += D1_IN_CLAUSE_CHUNK) {
    snapChunks.push(allSnapEids.slice(i, i + D1_IN_CLAUSE_CHUNK));
  }
  for (const chunk of snapChunks) {
    readStmts.push(
      db
        .prepare(
          `SELECT eid, closing_captured_at, captures_json
           FROM closing_snapshots
           WHERE eid IN (${chunk.map(() => '?').join(', ')})`
        )
        .bind(...chunk)
    );
  }
  const logChunks: string[][] = [];
  for (let i = 0; i < dbLogIds.length; i += D1_IN_CLAUSE_CHUNK) {
    logChunks.push(dbLogIds.slice(i, i + D1_IN_CLAUSE_CHUNK));
  }
  for (const chunk of logChunks) {
    readStmts.push(
      db
        .prepare(
          `SELECT id, payload_json
           FROM closing_shadow_logs
           WHERE id IN (${chunk.map(() => '?').join(', ')})`
        )
        .bind(...chunk)
    );
  }

  if (readStmts.length > 0) {
    const res = await db.batch(readStmts);
    let idx = 0;
    for (let c = 0; c < gameChunks.length; c++) {
      for (const r of (res[idx++]?.results || []) as unknown as WatchedGameRow[]) {
        existingGamesMap.set(r.eid, r);
      }
    }
    for (let c = 0; c < snapChunks.length; c++) {
      for (const r of (res[idx++]?.results || []) as unknown as Array<{
        eid: string;
        closing_captured_at: number;
        captures_json: string;
      }>) {
        const captures = safeParseJsonArray<OddsSnapshotCapture>(r.captures_json);
        const closingCapture = captures.find((c) => c.kind === 'closing') || null;
        snapshotsMap.set(r.eid, {
          closingCapturedAt: Number(r.closing_captured_at) || 0,
          closingCapture,
        });
      }
    }
    for (let c = 0; c < logChunks.length; c++) {
      for (const r of (res[idx++]?.results || []) as unknown as Array<{ id: string; payload_json: string }>) {
        const parsed = safeParseShadowLog(r.payload_json);
        if (parsed) existingLogsMap.set(r.id, parsed);
      }
    }
  }

  const writeStmts: WorkerD1PreparedStatement[] = [];
  const allowedMarketsSet = new Set<string>(ALLOWED_ODDS_MARKETS);
  const triggerInWindowEids: string[] = [];

  for (const g of incomingGames) {
    const prev = existingGamesMap.get(g.eid);
    const prevMarkets = safeParseJsonArray<string>(prev?.markets_json);
    const incomingMarkets = (g.markets || []).filter((m) => allowedMarketsSet.has(m));
    const mergedMarkets = prevMarkets.length
      ? Array.from(new Set([...prevMarkets, ...incomingMarkets]))
      : incomingMarkets.length
        ? incomingMarkets
        : [...ALLOWED_ODDS_MARKETS];

    const snapCapturedAt = snapshotsMap.get(g.eid)?.closingCapturedAt || 0;
    const closingCapturedAt = Math.max(prev?.closing_captured_at || 0, snapCapturedAt);
    const incomingStartStr = String(g.start || '').slice(0, 40);
    const incomingStartMs = parseStartMs(incomingStartStr);
    const prevStartStr = String(prev?.start || '').slice(0, 40);
    const prevStartMs = prev?.start_ms && prev.start_ms > 0 ? prev.start_ms : parseStartMs(prevStartStr);
    // Allow valid rescheduled start times to update uncaptured games;
    // preserve existing start time when incoming date is invalid or game is already captured.
    const useIncomingStart = closingCapturedAt === 0 && incomingStartMs > 0;
    const startStr = useIncomingStart ? incomingStartStr : prevStartStr || incomingStartStr;
    const startMs = useIncomingStart
      ? incomingStartMs
      : prevStartMs > 0
        ? prevStartMs
        : incomingStartMs;
    const gameName = String(prev?.game || g.game || '').slice(0, 80);
    const home = String(prev?.home || g.home || '').slice(0, 60);
    const away = String(prev?.away || g.away || '').slice(0, 60);
    const pendingBetsCount = Math.max(
      prev?.pending_bets_count || 0,
      Math.max(0, Math.min(500, Math.round(Number(g.pendingBetsCount) || 0)))
    );
    const shadowLegsCount = Math.max(
      prev?.shadow_legs_count || 0,
      Math.max(0, Math.min(2000, Math.round(Number(g.shadowLegsCount) || 0)))
    );
    const prevAuthFailed = prev?.closing_status === 'error';
    const canSetOwner = !prev?.owner_uid || prev.owner_uid === uid || isCallerAdmin || prevAuthFailed;
    const ownerUid = canSetOwner ? uid : prev?.owner_uid || '';
    const ownerEmail = canSetOwner ? email : prev?.owner_email || '';
    const closingStatus =
      closingCapturedAt > 0
        ? 'captured'
        : prev?.closing_status || 'pending';

    const firstWatchedAt =
      prev?.first_watched_at && prev.first_watched_at > 0 ? prev.first_watched_at : now;

    writeStmts.push(
      db
        .prepare(
          `INSERT INTO closing_watched_games (
            eid, game, start, start_ms, home, away, pending_bets_count, shadow_legs_count,
            markets_json, owner_uid, owner_email, first_watched_at, closing_captured_at, closing_status,
            closing_failure_reason, in_flight_until, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)
          ON CONFLICT(eid) DO UPDATE SET
            game = CASE WHEN excluded.game != '' THEN excluded.game ELSE closing_watched_games.game END,
            start = CASE WHEN excluded.start != '' THEN excluded.start ELSE closing_watched_games.start END,
            start_ms = CASE WHEN excluded.start_ms > 0 THEN excluded.start_ms ELSE closing_watched_games.start_ms END,
            home = CASE WHEN excluded.home != '' THEN excluded.home ELSE closing_watched_games.home END,
            away = CASE WHEN excluded.away != '' THEN excluded.away ELSE closing_watched_games.away END,
            pending_bets_count = MAX(closing_watched_games.pending_bets_count, excluded.pending_bets_count),
            shadow_legs_count = MAX(closing_watched_games.shadow_legs_count, excluded.shadow_legs_count),
            markets_json = excluded.markets_json,
            owner_uid = CASE WHEN excluded.owner_uid != '' THEN excluded.owner_uid ELSE closing_watched_games.owner_uid END,
            owner_email = CASE WHEN excluded.owner_email != '' THEN excluded.owner_email ELSE closing_watched_games.owner_email END,
            first_watched_at = CASE
              WHEN closing_watched_games.first_watched_at > 0 THEN closing_watched_games.first_watched_at
              ELSE excluded.first_watched_at
            END,
            closing_captured_at = MAX(closing_watched_games.closing_captured_at, excluded.closing_captured_at),
            closing_status = CASE
              WHEN MAX(closing_watched_games.closing_captured_at, excluded.closing_captured_at) > 0 THEN 'captured'
              ELSE closing_watched_games.closing_status
            END,
            updated_at = excluded.updated_at`
        )
        .bind(
          g.eid,
          gameName,
          startStr,
          startMs,
          home,
          away,
          pendingBetsCount,
          shadowLegsCount,
          JSON.stringify(mergedMarkets),
          ownerUid,
          ownerEmail,
          firstWatchedAt,
          closingCapturedAt,
          closingStatus,
          prev?.closing_failure_reason || '',
          now
        )
    );

    if (
      closingCapturedAt === 0 &&
      closingStatus !== 'snapshot_missing' &&
      startMs > 0 &&
      startMs - now >= 0 &&
      startMs - now <= CLOSING_WINDOW_MS &&
      (pendingBetsCount >= 1 || shadowLegsCount >= 1)
    ) {
      triggerInWindowEids.push(g.eid);
      writeStmts.push(
        db
          .prepare(
            `INSERT INTO closing_pending_triggers (eid, reason, queued_at, updated_at)
             VALUES (?, 'in_window_sync', ?, ?)
             ON CONFLICT(eid) DO UPDATE SET
               reason = excluded.reason,
               updated_at = excluded.updated_at`
          )
          .bind(g.eid, now, now)
      );
    }
  }

  const syncedLogsResult: ShadowLegLog[] = [];
  for (const rawLog of incomingLogs) {
    const scopedId = scopeShadowDbId(uid, rawLog.id);
    const existing = existingLogsMap.get(scopedId);
    const { log: mergedBase, shouldPersist } = mergeIncomingShadowLogWorker(
      existing,
      rawLog,
      isCallerAdmin,
      now
    );

    let finalLog = mergedBase;
    let needsSave = shouldPersist;

    if (finalLog.eid) {
      const snapInfo = snapshotsMap.get(finalLog.eid);
      if (snapInfo?.closingCapture) {
        const enriched = enrichShadowLogWithClosingCaptureWorker(
          finalLog,
          snapInfo.closingCapture,
          snapInfo.closingCapture.markets,
          now
        );
        if (enriched.changed) {
          finalLog = enriched.updated;
          needsSave = true;
        }
      } else if (
        cleanPrice(finalLog.closingPrice) == null &&
        !finalLog.closingMatchType &&
        finalLog.start
      ) {
        const startMs = parseStartMs(finalLog.start);
        if (startMs > 0 && startMs < now) {
          const wg = existingGamesMap.get(finalLog.eid);
          const reason =
            wg?.closing_failure_reason ||
            'Event started before pre-tip closing snapshot was captured';
          const marked = markShadowLogMissingIfPastTipWorker(finalLog, reason, now);
          if (marked.changed) {
            finalLog = marked.updated;
            needsSave = true;
          }
        }
      }
    }

    syncedLogsResult.push(finalLog);

    if (needsSave) {
      writeStmts.push(
        db
          .prepare(
            `INSERT INTO closing_shadow_logs (
              id, eid, owner_uid, settled, closing_captured_at, created_at, payload_json, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(id) DO UPDATE SET
              eid = excluded.eid,
              owner_uid = CASE
                WHEN closing_shadow_logs.owner_uid != '' THEN closing_shadow_logs.owner_uid
                ELSE excluded.owner_uid
              END,
              settled = excluded.settled,
              closing_captured_at = excluded.closing_captured_at,
              payload_json = excluded.payload_json,
              updated_at = excluded.updated_at`
          )
          .bind(
            scopedId,
            finalLog.eid || '',
            uid,
            finalLog.settled ? 1 : 0,
            finalLog.closingCapturedAt ?? 0,
            finalLog.createdAt || now,
            JSON.stringify(finalLog),
            now
          )
      );
    }
  }

  // Execute write statements in safe D1 batch chunks (max 50 per batch to keep payloads bounded)
  for (let i = 0; i < writeStmts.length; i += 50) {
    await db.batch(writeStmts.slice(i, i + 50));
  }

  // Prune overflow beyond MAX_SHADOW_LOGS_STORED (oldest settled first)
  if (writeStmts.length > 0) {
    await db
      .prepare(
        `DELETE FROM closing_shadow_logs
         WHERE id IN (
           SELECT id FROM closing_shadow_logs
           ORDER BY settled DESC, created_at ASC
           LIMIT MAX(0, (SELECT COUNT(*) FROM closing_shadow_logs) - ?)
         )`
      )
      .bind(MAX_SHADOW_LOGS_STORED)
      .run()
      .catch(() => {});
  }

  const updatedShadowLogs = syncedLogsResult.filter((log) =>
    Boolean(
      log.settled ||
        log.closingPrice != null ||
        log.closingMatchType != null ||
        log.offered !== undefined
    )
  );

  return { ok: true, updatedShadowLogs, triggerInWindowEids };
}

export async function getSnapshotsWorker(params: {
  db: WorkerD1Database;
  eids: string[];
  nowMs?: number;
}): Promise<{
  snapshots: Record<string, OddsSnapshotDoc>;
  missingReasons: Record<string, string>;
  duePollEids: string[];
}> {
  const { db, eids, nowMs = Date.now() } = params;
  const cleanEids = eids.filter((e) => VALID_EID_RE.test(e)).slice(0, 40);
  if (!cleanEids.length) {
    return { snapshots: {}, missingReasons: {}, duePollEids: [] };
  }

  const placeholders = cleanEids.map(() => '?').join(', ');
  const [snapRes, watchRes] = await db.batch([
    db
      .prepare(
        `SELECT eid, game, start, closing_captured_at, captures_json, updated_at
         FROM closing_snapshots
         WHERE eid IN (${placeholders})`
      )
      .bind(...cleanEids),
    db
      .prepare(
        `SELECT eid, start, start_ms, pending_bets_count, shadow_legs_count,
                closing_captured_at, closing_status, closing_failure_reason
         FROM closing_watched_games
         WHERE eid IN (${placeholders})`
      )
      .bind(...cleanEids),
  ]);

  const snapByEid = new Map<string, OddsSnapshotDoc>();
  for (const r of (snapRes.results || []) as unknown as ClosingSnapshotRow[]) {
    snapByEid.set(r.eid, {
      eid: r.eid,
      game: r.game || undefined,
      start: r.start || undefined,
      captures: safeParseJsonArray<OddsSnapshotCapture>(r.captures_json),
      closingCapturedAt: r.closing_captured_at > 0 ? r.closing_captured_at : undefined,
      updatedAt: r.updated_at || nowMs,
    });
  }

  const watchByEid = new Map<
    string,
    {
      eid: string;
      start: string;
      start_ms: number;
      pending_bets_count: number;
      shadow_legs_count: number;
      closing_captured_at: number;
      closing_status: string;
      closing_failure_reason: string;
    }
  >();
  for (const w of (watchRes.results || []) as unknown as Array<{
    eid: string;
    start: string;
    start_ms: number;
    pending_bets_count: number;
    shadow_legs_count: number;
    closing_captured_at: number;
    closing_status: string;
    closing_failure_reason: string;
  }>) {
    watchByEid.set(w.eid, w);
  }

  const snapshots: Record<string, OddsSnapshotDoc> = {};
  const missingReasons: Record<string, string> = {};
  const duePollEids: string[] = [];

  for (const eid of cleanEids) {
    const snap = snapByEid.get(eid);
    if (snap) snapshots[eid] = snap;

    const hasClosing = Boolean(snap?.captures?.some((c) => c.kind === 'closing'));
    if (hasClosing) continue;

    const w = watchByEid.get(eid);
    const startStr = w?.start || snap?.start || '';
    const startMs = w?.start_ms && w.start_ms > 0 ? w.start_ms : parseStartMs(startStr);
    if (startMs > 0) {
      const msToTip = startMs - nowMs;
      if (
        msToTip >= 0 &&
        msToTip <= CLOSING_WINDOW_MS &&
        w &&
        (w.pending_bets_count >= 1 || w.shadow_legs_count >= 1)
      ) {
        duePollEids.push(eid);
      } else if (msToTip < 0) {
        missingReasons[eid] =
          w?.closing_failure_reason ||
          'Event started before pre-tip closing snapshot was captured';
      }
    } else if (w?.closing_failure_reason) {
      missingReasons[eid] = w.closing_failure_reason;
    }
  }

  return { snapshots, missingReasons, duePollEids };
}

export async function getClosingMetricsSummaryWorker(params: {
  env: WorkerEnv;
  db: WorkerD1Database;
  uid: string;
  email?: string;
  idToken: string;
  isCallerAdmin?: boolean;
  nowMs?: number;
}): Promise<ApiMetricsSnapshot> {
  const { env, db, uid, email, idToken, isCallerAdmin = false, nowMs = Date.now() } = params;
  const today = auDayWorker(new Date(nowMs));
  const resolved = await resolveUserOddsKeyWorker(env, { uid, email, idToken });
  const [oddsQuota, dailyStats] = await Promise.all([
    getQuotaForKeyWorker(env, resolved.keyId, resolved.keyScope, resolved.keyLast4, {
      status: resolved.status,
      errorMessage: resolved.errorMessage,
    }),
    readOddsApiDailyStatsD1(db, today, isCallerAdmin ? '__global__' : uid),
  ]);

  const watchedStmt = isCallerAdmin
    ? db.prepare(
        `SELECT eid, game, start, start_ms, pending_bets_count, shadow_legs_count,
                first_watched_at, closing_captured_at, closing_status, closing_failure_reason
         FROM closing_watched_games
         WHERE pending_bets_count >= 1 OR shadow_legs_count >= 1
         ORDER BY updated_at DESC
         LIMIT 500`
      )
    : db
        .prepare(
          `SELECT eid, game, start, start_ms, pending_bets_count, shadow_legs_count,
                  first_watched_at, closing_captured_at, closing_status, closing_failure_reason
           FROM closing_watched_games
           WHERE (pending_bets_count >= 1 OR shadow_legs_count >= 1)
             AND owner_uid = ?
           ORDER BY updated_at DESC
           LIMIT 500`
        )
        .bind(uid);

  const [cfgRes, budgetRes, snapCountRes, watchedRes, authCuRes, authWuRes] = await db.batch([
    db
      .prepare(
        `SELECT daily_limit, last_poll_at, last_success_at, last_poll_status, recent_logs_json
         FROM closing_config WHERE id = 1`
      ),
    db
      .prepare(
        `SELECT closing_snapshots, closing_credits_used, skipped_budget
         FROM closing_daily_budget WHERE day = ?`
      )
      .bind(today),
    db.prepare(
      `SELECT COUNT(*) AS total FROM closing_snapshots WHERE closing_captured_at > 0`
    ),
    watchedStmt,
    db
      .prepare(
        `SELECT encrypted_refresh_token, auth_stale, last_error
         FROM closing_users WHERE uid = ?`
      )
      .bind(uid),
    db
      .prepare(
        `SELECT encrypted_refresh_token, auth_stale, last_error
         FROM worker_users WHERE uid = ?`
      )
      .bind(uid),
  ]);

  const cfg = (cfgRes.results?.[0] as unknown as ClosingConfigRow | undefined) || undefined;
  const budgetRow =
    (budgetRes.results?.[0] as unknown as ClosingDailyBudgetRow | undefined) || undefined;
  const globalSnapCount =
    Number((snapCountRes.results?.[0] as { total?: number } | undefined)?.total) || 0;
  const watchedRows = (watchedRes.results || []) as unknown as Array<{
    eid: string;
    game: string;
    start: string;
    start_ms: number;
    pending_bets_count: number;
    shadow_legs_count: number;
    first_watched_at?: number;
    closing_captured_at: number;
    closing_status: string;
    closing_failure_reason: string;
  }>;

  const limit = Math.max(0, Number(cfg?.daily_limit ?? DEFAULT_DAILY_ODDS_BUDGET));
  const usedToday = Number(budgetRow?.closing_credits_used || 0);
  const closingSnapshotsToday = Number(budgetRow?.closing_snapshots || 0);
  const skippedBudgetToday = Number(budgetRow?.skipped_budget || 0);
  const recentLogs = safeParseJsonArray<ClosingSnapshotLogEntry>(cfg?.recent_logs_json);

  let inWindowCount = 0;
  const failureReasons: Array<{
    eid: string;
    game: string;
    start?: string;
    status: string;
    errorCode?: string;
    reason: string;
  }> = [];

  const classifyErrorCode = (status: string, reason: string): string => {
    if (reason.startsWith('delegated_auth_stale:')) return 'delegated_auth_stale';
    if (reason.startsWith('firestore_key_lookup_failed:')) return 'firestore_key_lookup_failed';
    if (reason.startsWith('personal_key_missing:')) return 'personal_key_missing';
    if (reason.startsWith('quota_cache_unavailable:')) return 'quota_cache_unavailable';
    if (/monthly quota exhausted/i.test(reason)) return 'monthly_quota_exhausted';
    if (status === 'budget_skipped') return 'daily_budget_exhausted';
    if (status === 'snapshot_missing') return 'snapshot_missing';
    return status || 'error';
  };

  const diag: ClosingWatchedDiagnostics = {
    totalWatched: watchedRows.length,
    startedBeforeFirstWatched: 0,
    inScopeTotal: 0,
    captured: 0,
    awaitingWindow: 0,
    awaitingFutureWindow: 0,
    inWindowNow: 0,
    passedWindowMissing: 0,
    monthlyQuotaExhausted: 0,
    delegatedAuthStale: 0,
    firestoreKeyLookupFailed: 0,
    otherApiErrors: 0,
    terminalFailure: 0,
  };

  const watchedEidSet = new Set<string>();
  for (const w of watchedRows) {
    watchedEidSet.add(w.eid);
    const startMs = w.start_ms > 0 ? w.start_ms : parseStartMs(w.start);
    const firstWatchedMs = Number(w.first_watched_at) || 0;

    if (w.closing_captured_at > 0) {
      diag.captured++;
      continue;
    }

    if (firstWatchedMs > 0 && startMs > 0 && firstWatchedMs > startMs) {
      diag.startedBeforeFirstWatched++;
      continue;
    }

    const msToTip = startMs > 0 ? startMs - nowMs : null;
    if (msToTip != null && msToTip >= 0 && msToTip <= CLOSING_WINDOW_MS) {
      inWindowCount++;
    }

    const reason = w.closing_failure_reason || '';
    const status = w.closing_status || '';
    const errorCode = classifyErrorCode(status, reason);

    const isExplicitApiFailure =
      errorCode === 'monthly_quota_exhausted' ||
      errorCode === 'delegated_auth_stale' ||
      errorCode === 'firestore_key_lookup_failed' ||
      errorCode === 'personal_key_missing' ||
      errorCode === 'quota_cache_unavailable' ||
      errorCode === 'daily_budget_exhausted' ||
      status === 'error' ||
      status === 'budget_skipped' ||
      reason.startsWith('Capture error:');

    if (errorCode === 'monthly_quota_exhausted') {
      diag.monthlyQuotaExhausted++;
      diag.terminalFailure++;
    } else if (errorCode === 'delegated_auth_stale') {
      diag.delegatedAuthStale++;
      diag.terminalFailure++;
    } else if (errorCode === 'firestore_key_lookup_failed') {
      diag.firestoreKeyLookupFailed++;
      diag.terminalFailure++;
    } else if (isExplicitApiFailure) {
      diag.otherApiErrors++;
      diag.terminalFailure++;
    } else if (status === 'snapshot_missing' || (msToTip != null && msToTip < 0)) {
      diag.passedWindowMissing++;
      diag.terminalFailure++;
    } else {
      diag.awaitingWindow++;
      if (msToTip != null && msToTip >= 0 && msToTip <= CLOSING_WINDOW_MS) {
        diag.inWindowNow++;
      } else {
        diag.awaitingFutureWindow++;
      }
    }

    if (
      (isExplicitApiFailure || status === 'snapshot_missing' || (msToTip != null && msToTip < 0)) &&
      failureReasons.length < 15
    ) {
      failureReasons.push({
        eid: w.eid,
        game: w.game || w.eid,
        start: w.start || undefined,
        status: status || 'snapshot_missing',
        errorCode,
        reason: reason || status || 'Passed closing window without snapshot',
      });
    }
  }

  diag.inScopeTotal = Math.max(0, diag.totalWatched - diag.startedBeforeFirstWatched);

  const cuAuth =
    (authCuRes.results?.[0] as
      | { encrypted_refresh_token?: string | null; auth_stale?: number; last_error?: string }
      | undefined) || undefined;
  const wuAuth =
    (authWuRes.results?.[0] as
      | { encrypted_refresh_token?: string | null; auth_stale?: number; last_error?: string }
      | undefined) || undefined;
  const effectiveAuth =
    cuAuth && (cuAuth.encrypted_refresh_token || cuAuth.auth_stale) ? cuAuth : wuAuth;

  const delegatedAuthHealth: 'healthy' | 'stale' | 'not_saved' =
    effectiveAuth?.auth_stale === 1
      ? 'stale'
      : effectiveAuth?.encrypted_refresh_token
        ? 'healthy'
        : 'not_saved';

  const scopedRecentLogs = (isCallerAdmin
    ? recentLogs
    : recentLogs.filter((entry) => watchedEidSet.has(entry.eid))
  )
    .slice(-15)
    .reverse();

  return {
    today,
    days:
      usedToday > 0
        ? {
            [today]: {
              espnLive: 0,
              espnCached: 0,
              oddsLive: usedToday,
              oddsCached: 0,
            },
          }
        : {},
    oddsQuota,
    dailyOddsBudget: {
      limit,
      usedToday,
      remainingToday: Math.max(0, limit - usedToday),
      closingSnapshotsToday,
      closingCreditsUsedToday: usedToday,
      skippedBudgetToday,
      closingCapturedCount: isCallerAdmin ? globalSnapCount : diag.captured,
      watchedGamesCount: watchedRows.length,
      inWindowCount,
      awaitingFutureWindowCount: diag.awaitingFutureWindow,
      terminalFailureCount: diag.terminalFailure,
      failedCount: diag.terminalFailure,
      apiRequestsSuccessToday: dailyStats.unavailable ? null : dailyStats.successCount,
      apiRequestsFailedToday: dailyStats.unavailable ? null : dailyStats.failedCount,
      lastPollAt: cfg?.last_poll_at && cfg.last_poll_at > 0 ? cfg.last_poll_at : null,
      lastSuccessAt: cfg?.last_success_at && cfg.last_success_at > 0 ? cfg.last_success_at : null,
      lastPollStatus: cfg?.last_poll_status || null,
      delegatedAuthConfigured: Boolean(effectiveAuth?.encrypted_refresh_token),
      delegatedAuthStale: Boolean(effectiveAuth?.auth_stale === 1),
      delegatedAuthHealth,
      delegatedAuthError: effectiveAuth?.last_error || null,
      closingDiagnostics: diag,
      failureReasons,
      recentClosingLogs: scopedRecentLogs,
    },
  };
}

export async function setClosingBudgetWorker(params: {
  db: WorkerD1Database;
  limit: number;
  nowMs?: number;
}): Promise<{ limit: number; usedToday: number; remainingToday: number }> {
  const { db, nowMs = Date.now() } = params;
  const cleanLimit = Math.max(0, Math.min(200, Math.round(params.limit)));
  const today = auDayWorker(new Date(nowMs));

  const [, budgetRes] = await db.batch([
    db
      .prepare(
        `INSERT INTO closing_config (
          id, daily_limit, last_poll_at, last_success_at, last_poll_status, recent_logs_json, updated_at
        ) VALUES (1, ?, 0, 0, '', '[]', ?)
        ON CONFLICT(id) DO UPDATE SET
          daily_limit = excluded.daily_limit,
          updated_at = excluded.updated_at`
      )
      .bind(cleanLimit, nowMs),
    db
      .prepare(`SELECT closing_credits_used FROM closing_daily_budget WHERE day = ?`)
      .bind(today),
  ]);

  const usedToday = Number(
    (budgetRes.results?.[0] as { closing_credits_used?: number } | undefined)?.closing_credits_used || 0
  );
  return {
    limit: cleanLimit,
    usedToday,
    remainingToday: Math.max(0, cleanLimit - usedToday),
  };
}

export async function pollClosingOddsWorker(
  env: WorkerEnv,
  nowMs = Date.now(),
  options?: { budget?: WorkerSubrequestBudget; targetEids?: string[]; reserveForPush?: boolean }
): Promise<ClosingPollSummary> {
  if (!env.DB) {
    return {
      skipped: true,
      reason: 'missing_d1_binding',
      watchedChecked: 0,
      inWindowCount: 0,
      capturedCount: 0,
      creditsUsed: 0,
      budgetSkippedCount: 0,
      pastTipMarkedMissing: 0,
      errorsCount: 0,
    };
  }

  const db = env.DB;
  const wallStartMs = Date.now();
  const budget: WorkerSubrequestBudget = options?.budget || { used: 0, limit: 44 };
  const reservePush = options?.reserveForPush ? PUSH_RESERVE_SUBREQUESTS : 0;
  const today = auDayWorker(new Date(nowMs));
  const targetSet = options?.targetEids?.length ? new Set(options.targetEids) : null;
  const runId = `${nowMs}-${Math.random().toString(36).slice(2, 8)}`;

  // Step 1 (1 D1 subrequest): Read lock, config, daily budget, uncaptured watched games, and pending triggers
  budget.used += 1;
  const [lockRes, cfgRes, budgetRes, watchedRes, pendingRes] = await db.batch([
    db.prepare(`SELECT locked_until, run_id, last_status, updated_at FROM closing_cron_lock WHERE id = 1`),
    db.prepare(
      `SELECT daily_limit, last_poll_at, last_success_at, last_poll_status, recent_logs_json, updated_at
       FROM closing_config WHERE id = 1`
    ),
    db.prepare(
      `SELECT day, closing_snapshots, closing_credits_used, skipped_budget, skipped_eids_json, updated_at
       FROM closing_daily_budget WHERE day = ?`
    ).bind(today),
    db.prepare(
      `SELECT eid, game, start, start_ms, home, away, pending_bets_count, shadow_legs_count,
              markets_json, owner_uid, owner_email, closing_captured_at, closing_status,
              closing_failure_reason, in_flight_until, updated_at
       FROM closing_watched_games
       WHERE closing_captured_at = 0
         AND closing_status != 'snapshot_missing'
         AND (pending_bets_count >= 1 OR shadow_legs_count >= 1)
       ORDER BY
         CASE
           WHEN start_ms >= ? THEN 0
           WHEN start_ms <= 0 THEN 1
           ELSE 2
         END ASC,
         CASE
           WHEN start_ms >= ? THEN start_ms
           ELSE -start_ms
         END ASC
       LIMIT 60`
    ).bind(nowMs, nowMs),
    db.prepare(
      `SELECT eid, reason, pending_markets_json, queued_at, updated_at
       FROM closing_pending_triggers
       ORDER BY queued_at ASC
       LIMIT 20`
    ),
  ]);

  const lockRow = (lockRes.results?.[0] as { locked_until?: number } | undefined) || undefined;
  if (lockRow && Number(lockRow.locked_until) > nowMs) {
    return {
      skipped: true,
      lockActive: true,
      reason: 'closing_lock_active',
      watchedChecked: 0,
      inWindowCount: 0,
      capturedCount: 0,
      creditsUsed: 0,
      budgetSkippedCount: 0,
      pastTipMarkedMissing: 0,
      errorsCount: 0,
    };
  }

  const cfgRow = (cfgRes.results?.[0] as unknown as ClosingConfigRow | undefined) || undefined;
  const dailyBudgetRow =
    (budgetRes.results?.[0] as unknown as ClosingDailyBudgetRow | undefined) || undefined;
  const watchedGames = (watchedRes.results || []) as unknown as WatchedGameRow[];
  const pendingTriggerRows = (pendingRes?.results || []) as unknown as Array<{
    eid: string;
    reason?: string;
    pending_markets_json?: string;
    queued_at?: number;
    updated_at?: number;
  }>;
  const pendingTriggerEids = new Set<string>();
  const partialPendingEids = new Set<string>();
  const pendingMarketsByEid = new Map<string, AllowedOddsMarket[]>();
  for (const r of pendingTriggerRows) {
    const eid = String(r.eid || '');
    if (!VALID_EID_RE.test(eid)) continue;
    pendingTriggerEids.add(eid);
    if (r.reason === PARTIAL_MISSING_MARKETS_REASON) {
      const markets = parsePendingMarketsJson(r.pending_markets_json);
      if (markets.length > 0) {
        partialPendingEids.add(eid);
        pendingMarketsByEid.set(eid, markets);
      }
    }
  }
  const watchedByEid = new Map<string, WatchedGameRow>(watchedGames.map((w) => [w.eid, w]));
  const unknownPendingEids = Array.from(pendingTriggerEids).filter((eid) => !watchedByEid.has(eid));

  const dailyLimit = Math.max(0, Number(cfgRow?.daily_limit ?? DEFAULT_DAILY_ODDS_BUDGET));
  let closingSnapshotsToday = Number(dailyBudgetRow?.closing_snapshots || 0);
  let closingCreditsToday = Number(dailyBudgetRow?.closing_credits_used || 0);
  let skippedBudgetToday = Number(dailyBudgetRow?.skipped_budget || 0);
  const skippedEidsSet = new Set<string>(safeParseJsonArray<string>(dailyBudgetRow?.skipped_eids_json));
  let recentLogs = safeParseJsonArray<ClosingSnapshotLogEntry>(cfgRow?.recent_logs_json);
  let lastSuccessAt = Number(cfgRow?.last_success_at || 0);

  const hasPastTipToFinalize = watchedGames.some((w) => {
    const startMs = w.start_ms > 0 ? w.start_ms : parseStartMs(w.start);
    return startMs > 0 && startMs < nowMs && w.closing_status !== 'snapshot_missing';
  });
  const hasDueOrMissingTeams = watchedGames.some((w) => {
    if (targetSet && !targetSet.has(w.eid)) return false;
    const startMs = w.start_ms > 0 ? w.start_ms : parseStartMs(w.start);
    if (startMs <= 0) {
      return w.closing_status !== 'snapshot_missing';
    }
    const msToTip = startMs - nowMs;
    if (!w.home || !w.away) {
      return msToTip >= 0 && msToTip <= 60 * 60 * 1000 && w.closing_status !== 'snapshot_missing';
    }
    return msToTip >= 0 && msToTip <= CLOSING_WINDOW_MS && w.in_flight_until <= nowMs;
  });
  const hasUnknownPendingToCheck =
    unknownPendingEids.length > 0 &&
    (!targetSet || unknownPendingEids.some((eid) => targetSet.has(eid) && partialPendingEids.has(eid)));

  if (!hasPastTipToFinalize && !hasDueOrMissingTeams && !hasUnknownPendingToCheck) {
    // Fast idle path: 1 D1 update so push cycle keeps 42+ subrequests (never updates last_success_at)
    budget.used += 1;
    await db
      .prepare(
        `INSERT INTO closing_config (
          id, daily_limit, last_poll_at, last_success_at, last_poll_status, recent_logs_json, updated_at
        ) VALUES (1, ?, ?, 0, 'ok:idle', '[]', ?)
        ON CONFLICT(id) DO UPDATE SET
          last_poll_at = excluded.last_poll_at,
          last_poll_status = 'ok:idle',
          updated_at = excluded.updated_at`
      )
      .bind(dailyLimit, nowMs, nowMs)
      .run();

    return {
      skipped: false,
      watchedChecked: watchedGames.length,
      inWindowCount: 0,
      capturedCount: 0,
      creditsUsed: 0,
      budgetSkippedCount: 0,
      pastTipMarkedMissing: 0,
      errorsCount: 0,
    };
  }

  // Acquire closing_cron_lock atomically
  budget.used += 1;
  const [, lockVerifyRes] = await db.batch([
    db
      .prepare(
        `UPDATE closing_cron_lock
         SET locked_until = ?, run_id = ?, last_status = 'running', updated_at = ?
         WHERE id = 1 AND locked_until <= ?`
      )
      .bind(nowMs + CLOSING_LOCK_TTL_MS, runId, nowMs, nowMs),
    db.prepare(`SELECT run_id FROM closing_cron_lock WHERE id = 1`),
  ]);

  const activeRunId =
    (lockVerifyRes.results?.[0] as { run_id?: string } | undefined)?.run_id || '';
  if (activeRunId !== runId) {
    return {
      skipped: true,
      lockActive: true,
      reason: 'closing_lock_lost_race',
      watchedChecked: watchedGames.length,
      inWindowCount: 0,
      capturedCount: 0,
      creditsUsed: 0,
      budgetSkippedCount: 0,
      pastTipMarkedMissing: 0,
      errorsCount: 0,
    };
  }

  let capturedCount = 0;
  let creditsUsedTotal = 0;
  let budgetSkippedCount = 0;
  let pastTipMarkedMissing = 0;
  let errorsCount = 0;
  let inWindowCount = 0;
  let finalStatus = 'ok';

  try {
    // Resolve missing team names / start times from ESPN scoreboard if needed
    const scoreboardCache = new Map<
      string,
      Array<{ eid: string; game: string; start: string; home: string; away: string }>
    >();
    const gamesNeedingTeams = watchedGames.filter((w) => {
      if (w.closing_status === 'snapshot_missing') return false;
      const sMs = w.start_ms > 0 ? w.start_ms : parseStartMs(w.start);
      if (sMs <= 0) return true;
      const msToTip = sMs - nowMs;
      return (!w.home || !w.away) && msToTip >= 0 && msToTip <= 60 * 60 * 1000;
    });
    const teamResolveWrites: WorkerD1PreparedStatement[] = [];

    for (const w of gamesNeedingTeams) {
      if (budget.used + reservePush + 12 >= budget.limit) break;
      const startMsGuess = w.start_ms > 0 ? w.start_ms : parseStartMs(w.start);
      const dayCandidates = startMsGuess > 0
        ? [
            espnDateForAuDay(auDayWorker(new Date(startMsGuess - 12 * 3600 * 1000))),
            espnDateForAuDay(auDayWorker(new Date(startMsGuess))),
          ]
        : [espnDateForAuDay(today)];

      let resolved: { eid: string; game: string; start: string; home: string; away: string } | undefined;
      for (const yyyymmdd of Array.from(new Set(dayCandidates))) {
        let evs = scoreboardCache.get(yyyymmdd);
        if (!evs) {
          if (budget.used + reservePush + 1 >= budget.limit) break;
          budget.used += 1;
          evs = await fetchEspnScoreboardEventsByDate(yyyymmdd).catch(() => []);
          scoreboardCache.set(yyyymmdd, evs);
        }
        resolved = evs.find((e) => e.eid === w.eid);
        if (resolved) break;
      }

      if (resolved) {
        w.home = w.home || resolved.home;
        w.away = w.away || resolved.away;
        w.game = w.game || resolved.game;
        w.start = w.start || resolved.start;
        w.start_ms = w.start_ms > 0 ? w.start_ms : parseStartMs(resolved.start);
        teamResolveWrites.push(
          db
            .prepare(
              `UPDATE closing_watched_games
               SET home = ?, away = ?, game = ?, start = ?, start_ms = ?, updated_at = ?
               WHERE eid = ?`
            )
            .bind(w.home, w.away, w.game, w.start, w.start_ms, nowMs, w.eid)
        );
      }
    }

    // Partition watched games now that start_ms / home / away are resolved
    const pastTipGames: WatchedGameRow[] = [];
    const dueGames: WatchedGameRow[] = [];

    for (const w of watchedGames) {
      const startMs = w.start_ms > 0 ? w.start_ms : parseStartMs(w.start);
      if (startMs <= 0 || !w.home || !w.away) {
        if (startMs > 0 && startMs < nowMs && w.closing_status !== 'snapshot_missing') {
          pastTipGames.push(w);
        }
        continue;
      }
      const msToTip = startMs - nowMs;
      if (msToTip < 0) {
        if (w.closing_status !== 'snapshot_missing') {
          pastTipGames.push(w);
        }
        continue;
      }
      if (msToTip <= CLOSING_WINDOW_MS) {
        inWindowCount++;
        if (w.in_flight_until <= nowMs && (!targetSet || targetSet.has(w.eid))) {
          dueGames.push(w);
        }
      }
    }

    // Load shadow logs + existing snapshots for all past-tip + due games in 1 D1 batch
    // (chunking IN clauses by D1_IN_CLAUSE_CHUNK to stay within D1 parameter limits).
    const interestingEids = Array.from(
      new Set([...pastTipGames.map((g) => g.eid), ...dueGames.map((g) => g.eid)])
    );
    const logsByEid = new Map<string, Array<{ dbId: string; log: ShadowLegLog }>>();
    const existingSnapshotsByEid = new Map<string, { closingCapturedAt: number; capturesJson: string }>();
    const effectiveClosingLimit = budget.limit - reservePush;
    const stalePendingEidsToDelete: string[] = [];
    const partialPastTipGames: WatchedGameRow[] = [];
    const partialFollowUpLoadEids: string[] = [];
    const unknownPendingToCheck = !targetSet
      ? unknownPendingEids
      : unknownPendingEids.filter((eid) => targetSet.has(eid) && partialPendingEids.has(eid));
    if (interestingEids.length > 0 || teamResolveWrites.length > 0 || unknownPendingToCheck.length > 0) {
      const stmts: WorkerD1PreparedStatement[] = [...teamResolveWrites];
      const eidChunks: string[][] = [];
      for (let i = 0; i < interestingEids.length; i += D1_IN_CLAUSE_CHUNK) {
        eidChunks.push(interestingEids.slice(i, i + D1_IN_CLAUSE_CHUNK));
      }
      for (const chunk of eidChunks) {
        const placeholders = chunk.map(() => '?').join(', ');
        stmts.push(
          db
            .prepare(
              `SELECT id, eid, owner_uid, settled, closing_captured_at, created_at, payload_json, updated_at
               FROM closing_shadow_logs
               WHERE eid IN (${placeholders})`
            )
            .bind(...chunk)
        );
      }
      for (const chunk of eidChunks) {
        const placeholders = chunk.map(() => '?').join(', ');
        stmts.push(
          db
            .prepare(
              `SELECT eid, closing_captured_at, captures_json
               FROM closing_snapshots
               WHERE eid IN (${placeholders})`
            )
            .bind(...chunk)
        );
      }
      const unknownChunks: string[][] = [];
      for (let i = 0; i < unknownPendingToCheck.length; i += D1_IN_CLAUSE_CHUNK) {
        unknownChunks.push(unknownPendingToCheck.slice(i, i + D1_IN_CLAUSE_CHUNK));
      }
      for (const chunk of unknownChunks) {
        const placeholders = chunk.map(() => '?').join(', ');
        stmts.push(
          db
            .prepare(
              `SELECT eid, game, start, start_ms, home, away, pending_bets_count, shadow_legs_count,
                      markets_json, owner_uid, owner_email, closing_captured_at, closing_status,
                      closing_failure_reason, in_flight_until, updated_at
               FROM closing_watched_games
               WHERE eid IN (${placeholders})`
            )
            .bind(...chunk)
        );
      }
      budget.used += 1;
      const batchRes = await db.batch(stmts);
      let resIdx = teamResolveWrites.length;
      for (let c = 0; c < eidChunks.length; c++) {
        const logRows = (batchRes[resIdx++]?.results || []) as unknown as ClosingShadowLogRow[];
        for (const r of logRows) {
          const parsed = safeParseShadowLog(r.payload_json);
          if (!parsed) continue;
          const arr = logsByEid.get(r.eid) || [];
          arr.push({ dbId: r.id, log: parsed });
          logsByEid.set(r.eid, arr);
        }
      }
      for (let c = 0; c < eidChunks.length; c++) {
        const snapRows = (batchRes[resIdx++]?.results || []) as unknown as Array<{
          eid: string;
          closing_captured_at?: number;
          captures_json?: string;
        }>;
        for (const r of snapRows) {
          existingSnapshotsByEid.set(r.eid, {
            closingCapturedAt: Number(r.closing_captured_at) || 0,
            capturesJson: typeof r.captures_json === 'string' ? r.captures_json : '[]',
          });
        }
      }
      if (unknownChunks.length > 0) {
        const foundMap = new Map<string, WatchedGameRow>();
        for (let c = 0; c < unknownChunks.length; c++) {
          const rows = (batchRes[resIdx++]?.results || []) as unknown as WatchedGameRow[];
          for (const r of rows) {
            foundMap.set(r.eid, r);
          }
        }
        for (const eid of unknownPendingToCheck) {
          const row = foundMap.get(eid);
          const isBaseIneligible =
            !row ||
            row.closing_status === 'snapshot_missing' ||
            (Number(row.pending_bets_count) < 1 && Number(row.shadow_legs_count) < 1);
          if (isBaseIneligible) {
            stalePendingEidsToDelete.push(eid);
            continue;
          }
          if (partialPendingEids.has(eid)) {
            const pStartMs = row.start_ms > 0 ? row.start_ms : parseStartMs(row.start);
            if (pStartMs > 0 && pStartMs < nowMs) {
              partialPastTipGames.push(row);
              partialFollowUpLoadEids.push(eid);
            } else if (
              row.home &&
              row.away &&
              pStartMs > 0 &&
              pStartMs - nowMs >= 0 &&
              pStartMs - nowMs <= CLOSING_WINDOW_MS &&
              row.in_flight_until <= nowMs &&
              (!targetSet || targetSet.has(eid))
            ) {
              inWindowCount++;
              dueGames.push(row);
              partialFollowUpLoadEids.push(eid);
            }
            continue;
          }
          if (Number(row.closing_captured_at) > 0) {
            stalePendingEidsToDelete.push(eid);
          }
        }
      }
    }

    // Load shadow logs + snapshots for any partial_missing_placed_markets follow-up games
    if (partialFollowUpLoadEids.length > 0 && effectiveClosingLimit - budget.used > 1) {
      const pStmts: WorkerD1PreparedStatement[] = [];
      const pChunks: string[][] = [];
      for (let i = 0; i < partialFollowUpLoadEids.length; i += D1_IN_CLAUSE_CHUNK) {
        pChunks.push(partialFollowUpLoadEids.slice(i, i + D1_IN_CLAUSE_CHUNK));
      }
      for (const chunk of pChunks) {
        const placeholders = chunk.map(() => '?').join(', ');
        pStmts.push(
          db
            .prepare(
              `SELECT id, eid, owner_uid, settled, closing_captured_at, created_at, payload_json, updated_at
               FROM closing_shadow_logs
               WHERE eid IN (${placeholders})`
            )
            .bind(...chunk)
        );
      }
      for (const chunk of pChunks) {
        const placeholders = chunk.map(() => '?').join(', ');
        pStmts.push(
          db
            .prepare(
              `SELECT eid, closing_captured_at, captures_json
               FROM closing_snapshots
               WHERE eid IN (${placeholders})`
            )
            .bind(...chunk)
        );
      }
      budget.used += 1;
      const pBatchRes = await db.batch(pStmts);
      let pIdx = 0;
      for (let c = 0; c < pChunks.length; c++) {
        for (const r of (pBatchRes[pIdx++]?.results || []) as unknown as ClosingShadowLogRow[]) {
          const parsed = safeParseShadowLog(r.payload_json);
          if (!parsed) continue;
          const arr = logsByEid.get(r.eid) || [];
          if (!arr.some((item) => item.dbId === r.id)) {
            arr.push({ dbId: r.id, log: parsed });
          }
          logsByEid.set(r.eid, arr);
        }
      }
      for (let c = 0; c < pChunks.length; c++) {
        for (const r of (pBatchRes[pIdx++]?.results || []) as unknown as Array<{
          eid: string;
          closing_captured_at?: number;
          captures_json?: string;
        }>) {
          existingSnapshotsByEid.set(r.eid, {
            closingCapturedAt: Number(r.closing_captured_at) || 0,
            capturesJson: typeof r.captures_json === 'string' ? r.captures_json : '[]',
          });
        }
      }
    }

    // Mark past-tip uncaptured games as snapshot_missing while preserving any real failure reason
    const pastTipWrites: WorkerD1PreparedStatement[] = [];
    for (const eid of stalePendingEidsToDelete) {
      pastTipWrites.push(
        db.prepare(`DELETE FROM closing_pending_triggers WHERE eid = ?`).bind(eid)
      );
      pendingTriggerEids.delete(eid);
      partialPendingEids.delete(eid);
      pendingMarketsByEid.delete(eid);
    }
    for (const w of partialPastTipGames) {
      // Never modify closing_watched_games.closing_captured_at / closing_status = 'captured'
      // or already-captured shadow logs; mark only still-uncaptured missing-market legs and clear trigger.
      const missingMarkets = pendingMarketsByEid.get(w.eid) || [];
      const missingStatSet = new Set(
        missingMarkets
          .map((m) => MARKET_TO_STAT[m])
          .filter((s): s is StatKey => Boolean(s))
      );
      const reason =
        'Event started before follow-up closing capture completed for newly placed market';
      for (const entry of logsByEid.get(w.eid) || []) {
        if (cleanPrice(entry.log.closingPrice) != null) continue;
        if (missingStatSet.size > 0 && !missingStatSet.has(entry.log.stat)) continue;
        const marked = markShadowLogMissingIfPastTipWorker(entry.log, reason, nowMs);
        if (marked.changed) {
          pastTipWrites.push(
            db
              .prepare(
                `UPDATE closing_shadow_logs
                 SET payload_json = ?, updated_at = ?
                 WHERE id = ?`
              )
              .bind(JSON.stringify(marked.updated), nowMs, entry.dbId)
          );
        }
      }
      pastTipWrites.push(
        db.prepare(`DELETE FROM closing_pending_triggers WHERE eid = ?`).bind(w.eid)
      );
      pendingTriggerEids.delete(w.eid);
      partialPendingEids.delete(w.eid);
      pendingMarketsByEid.delete(w.eid);
    }
    for (const w of pastTipGames) {
      const preservedReason =
        w.closing_failure_reason ||
        'Event started before pre-tip closing snapshot was captured (cron missed 20m pre-tip window or game synced after tip-off)';
      pastTipMarkedMissing++;
      pastTipWrites.push(
        db
          .prepare(
            `UPDATE closing_watched_games
             SET closing_status = 'snapshot_missing',
                 closing_failure_reason = CASE
                   WHEN closing_failure_reason != '' THEN closing_failure_reason
                   ELSE ?
                 END,
                 in_flight_until = 0,
                 updated_at = ?
             WHERE eid = ? AND closing_captured_at = 0`
          )
          .bind(preservedReason.slice(0, 200), nowMs, w.eid)
      );
      if (pendingTriggerEids.has(w.eid)) {
        pastTipWrites.push(
          db.prepare(`DELETE FROM closing_pending_triggers WHERE eid = ?`).bind(w.eid)
        );
        pendingTriggerEids.delete(w.eid);
        partialPendingEids.delete(w.eid);
        pendingMarketsByEid.delete(w.eid);
      }
      for (const entry of logsByEid.get(w.eid) || []) {
        const marked = markShadowLogMissingIfPastTipWorker(entry.log, preservedReason, nowMs);
        if (marked.changed) {
          pastTipWrites.push(
            db
              .prepare(
                `UPDATE closing_shadow_logs
                 SET payload_json = ?, updated_at = ?
                 WHERE id = ?`
              )
              .bind(JSON.stringify(marked.updated), nowMs, entry.dbId)
          );
        }
      }
    }

    if (pastTipWrites.length > 0) {
      for (let i = 0; i < pastTipWrites.length; i += 50) {
        // Never breach push reserve (+1 for finally lock release) when finalizing past-tip backlogs
        if (effectiveClosingLimit - budget.used <= 1) {
          finalStatus = `partial:deferred_past_tip=${pastTipWrites.length - i}`;
          break;
        }
        budget.used += 1;
        await db.batch(pastTipWrites.slice(i, i + 50));
      }
    }

    // Process due in-window games (earliest tip-off first), plus at most 1 bounded drain pass
    // for closing_pending_triggers that arrived while this poll held closing_cron_lock.
    const keyCacheByOwner = new Map<string, ResolvedCronKeyResult>();
    const quotaCacheByKey = new Map<string, OddsQuotaInfo>();
    let cachedOddsEvents: Array<{ id: string; home_team: string; away_team: string }> | null = null;
    const attemptedThisRun = new Set<string>();
    const deferredPlacedRaceEids = new Set<string>();
    let deferredRaceMinPass1Remaining = 0;
    let currentDueGames: WatchedGameRow[] = dueGames;
    const lockReleaseReserve = 1;

    for (let pass = 0; pass < 2; pass++) {
      for (let idx = 0; idx < currentDueGames.length; idx++) {
        const w = currentDueGames[idx];
        attemptedThisRun.add(w.eid);
        const partialPendingMarkets = partialPendingEids.has(w.eid)
          ? pendingMarketsByEid.get(w.eid) || []
          : [];
        const isPartialFollowUp = partialPendingMarkets.length > 0;
        const existingBatchSnap = existingSnapshotsByEid.get(w.eid);
        if (!isPartialFollowUp && existingBatchSnap && existingBatchSnap.closingCapturedAt > 0) {
          // Already captured in closing_snapshots — reconcile closing_watched_games and clear pending trigger.
          if (effectiveClosingLimit - budget.used > lockReleaseReserve) {
            const reconcileStmts: WorkerD1PreparedStatement[] = [
              db
                .prepare(
                  `UPDATE closing_watched_games
                   SET closing_captured_at = ?, closing_status = 'captured', closing_failure_reason = '',
                       in_flight_until = 0, updated_at = ?
                   WHERE eid = ?`
                )
                .bind(existingBatchSnap.closingCapturedAt, nowMs, w.eid),
            ];
            if (pendingTriggerEids.has(w.eid)) {
              reconcileStmts.push(
                db.prepare(`DELETE FROM closing_pending_triggers WHERE eid = ?`).bind(w.eid)
              );
              pendingTriggerEids.delete(w.eid);
            }
            budget.used += 1;
            await db.batch(reconcileStmts);
          }
          continue;
        }

      const preExistingCaptures = isPartialFollowUp
        ? safeParseJsonArray<OddsSnapshotCapture>(existingBatchSnap?.capturesJson)
        : [];
      const preExistingLatestClosing = isPartialFollowUp
        ? findLatestClosingCapture(preExistingCaptures)?.capture || null
        : null;
      const preExistingMarketSet = new Set<string>(preExistingLatestClosing?.markets || []);
      const followUpMissingMarkets = isPartialFollowUp
        ? partialPendingMarkets.filter((m) => !preExistingMarketSet.has(m))
        : [];
      if (isPartialFollowUp && followUpMissingMarkets.length === 0) {
        // Zero-duplicate safeguard: every pending market is already present in the committed snapshot.
        if (effectiveClosingLimit - budget.used > lockReleaseReserve) {
          budget.used += 1;
          await db
            .prepare(`DELETE FROM closing_pending_triggers WHERE eid = ?`)
            .bind(w.eid)
            .run();
          pendingTriggerEids.delete(w.eid);
          partialPendingEids.delete(w.eid);
          pendingMarketsByEid.delete(w.eid);
        }
        continue;
      }

      const ownerCacheKey = `${w.owner_uid || ''}|${w.owner_email || ''}`;
      const cachedOwnerKey = keyCacheByOwner.get(ownerCacheKey);
      const gameLogEntries = logsByEid.get(w.eid) || [];
      const commitBatchesNeeded = Math.max(1, Math.ceil((5 + gameLogEntries.length) / 50));
      const eventsCost = cachedOddsEvents ? 0 : 3; // cache.match + HTTP /events + (cache.put or D1 error write)
      const keyLookupCost = cachedOwnerKey ? 0 : 4; // D1 auth read + optional refresh/upsert + Firestore read
      const quotaReadCost =
        cachedOwnerKey && cachedOwnerKey.ok && quotaCacheByKey.has(cachedOwnerKey.keyId) ? 0 : 1;
      const leaseCost = 1;
      const oddsCost = 2; // fetch + D1 quota upsert
      const loadSnapCost = 1;
      // Always protect PUSH_RESERVE_SUBREQUESTS (21 when reserveForPush is enabled) + final lock release
      const estimatedNeeded =
        keyLookupCost +
        quotaReadCost +
        eventsCost +
        leaseCost +
        oddsCost +
        loadSnapCost +
        commitBatchesNeeded +
        lockReleaseReserve;

      if (effectiveClosingLimit - budget.used < estimatedNeeded) {
        finalStatus = `partial:deferred_due=${currentDueGames.length - idx}`;
        break;
      }

      const startMs = w.start_ms > 0 ? w.start_ms : parseStartMs(w.start);
      const effectiveNowMs = nowMs + Math.max(0, Date.now() - wallStartMs);
      const liveMsToTip = startMs - effectiveNowMs;
      if (liveMsToTip < 0 || liveMsToTip > CLOSING_WINDOW_MS) {
        continue;
      }

      const gameLogs = gameLogEntries.map((e) => e.log);
      const watchedMarkets = safeParseJsonArray<string>(w.markets_json);
      const missingMarketSet = isPartialFollowUp ? new Set<string>(followUpMissingMarkets) : null;
      const selectionLegs = missingMarketSet
        ? gameLogs.filter(
            (l) =>
              l.settled !== true &&
              isConfirmedPlacedBetWorker(l) &&
              missingMarketSet.has(STAT_TO_MARKET[l.stat])
          )
        : gameLogs;
      const selectionWatchedMarkets = isPartialFollowUp ? followUpMissingMarkets : watchedMarkets;
      const remainingDailyBudget = Math.max(0, dailyLimit - closingCreditsToday);
      const { withinBudget } = chooseClosingMarketsWorker({
        gameShadowLegs: selectionLegs,
        watchedMarkets: selectionWatchedMarkets,
        remainingBudget: remainingDailyBudget,
      });

      if (!withinBudget) {
        budgetSkippedCount++;
        if (!isPartialFollowUp) {
          const reason = `Skipped: daily closing credit budget reached (${dailyLimit} credits/day)`;
          const alreadySkipped =
            w.closing_status === 'budget_skipped' &&
            w.closing_failure_reason === reason.slice(0, 200) &&
            skippedEidsSet.has(w.eid);
          if (!alreadySkipped) {
            const budgetStmts: WorkerD1PreparedStatement[] = [
              db
                .prepare(
                  `UPDATE closing_watched_games
                   SET closing_status = 'budget_skipped',
                       closing_failure_reason = ?,
                       updated_at = ?
                   WHERE eid = ? AND closing_captured_at = 0`
                )
                .bind(reason.slice(0, 200), nowMs, w.eid),
            ];
            if (!skippedEidsSet.has(w.eid)) {
              skippedEidsSet.add(w.eid);
              skippedBudgetToday += 1;
              budgetStmts.push(
                db
                  .prepare(
                    `INSERT INTO closing_daily_budget (
                      day, closing_snapshots, closing_credits_used, skipped_budget, skipped_eids_json, updated_at
                    ) VALUES (?, 0, 0, ?, ?, ?)
                    ON CONFLICT(day) DO UPDATE SET
                      skipped_budget = MAX(closing_daily_budget.skipped_budget, excluded.skipped_budget),
                      skipped_eids_json = excluded.skipped_eids_json,
                      updated_at = excluded.updated_at`
                  )
                  .bind(
                    today,
                    skippedBudgetToday,
                    JSON.stringify(Array.from(skippedEidsSet).slice(-100)),
                    nowMs
                  )
              );
            }
            budget.used += 1;
            await db.batch(budgetStmts);
          }
        }
        // Always retain closing_pending_triggers on budget_skipped (including partial follow-ups)
        continue;
      }

      const keyResult = await resolveClosingOddsKeyForOwner({
        env,
        db,
        ownerUid: w.owner_uid || '',
        ownerEmail: w.owner_email || '',
        nowMs,
        budget,
        inInvocationCache: keyCacheByOwner,
        reserveSubrequests: reservePush + lockReleaseReserve,
      });

      if (!keyResult.ok) {
        errorsCount++;
        if (!isPartialFollowUp) {
          const trimmedReason = keyResult.reason.slice(0, 200);
          if (w.closing_status !== 'error' || w.closing_failure_reason !== trimmedReason) {
            if (effectiveClosingLimit - budget.used > lockReleaseReserve) {
              budget.used += 1;
              await db
                .prepare(
                  `UPDATE closing_watched_games
                   SET closing_status = 'error', closing_failure_reason = ?, updated_at = ?
                   WHERE eid = ? AND closing_captured_at = 0`
                )
                .bind(trimmedReason, nowMs, w.eid)
                .run();
            }
          }
        }
        continue;
      }

      let quota = quotaCacheByKey.get(keyResult.keyId);
      if (!quota) {
        quota = await getQuotaForKeyWorker(
          env,
          keyResult.keyId,
          keyResult.keyScope,
          keyResult.keyLast4,
          { status: keyResult.status },
          (n = 1) => {
            budget.used += n;
          }
        );
        if (quota.quotaCacheStatus !== 'unavailable') {
          quotaCacheByKey.set(keyResult.keyId, quota);
        }
      }
      if (quota.quotaCacheStatus === 'unavailable') {
        errorsCount++;
        if (!isPartialFollowUp) {
          const reason = 'quota_cache_unavailable: shared D1 quota store unavailable — skipping request to protect quota';
          const trimmedReason = reason.slice(0, 200);
          if (w.closing_status !== 'error' || w.closing_failure_reason !== trimmedReason) {
            if (effectiveClosingLimit - budget.used > lockReleaseReserve) {
              budget.used += 1;
              await db
                .prepare(
                  `UPDATE closing_watched_games
                   SET closing_status = 'error', closing_failure_reason = ?, updated_at = ?
                   WHERE eid = ? AND closing_captured_at = 0`
                )
                .bind(trimmedReason, nowMs, w.eid)
                .run();
            }
          }
        }
        continue;
      }
      // Re-evaluate market selection using BOTH remaining daily budget and authoritative monthly quota
      const monthlySelection = chooseClosingMarketsWorker({
        gameShadowLegs: selectionLegs,
        watchedMarkets: selectionWatchedMarkets,
        remainingBudget: remainingDailyBudget,
        remainingMonthlyQuota: quota.remaining,
      });
      const marketsToFetch = isPartialFollowUp
        ? monthlySelection.markets.filter((m) => !preExistingMarketSet.has(m))
        : monthlySelection.markets;
      const top3ForCapture = monthlySelection.top3;

      if (!monthlySelection.withinBudget || marketsToFetch.length === 0) {
        if (monthlySelection.limitedBy === 'daily_budget') {
          budgetSkippedCount++;
          if (!isPartialFollowUp) {
            const reason = `Skipped: daily closing credit budget reached (${dailyLimit} credits/day)`;
            const trimmedReason = reason.slice(0, 200);
            if (w.closing_status !== 'budget_skipped' || w.closing_failure_reason !== trimmedReason) {
              if (effectiveClosingLimit - budget.used > lockReleaseReserve) {
                budget.used += 1;
                await db
                  .prepare(
                    `UPDATE closing_watched_games
                     SET closing_status = 'budget_skipped',
                         closing_failure_reason = ?,
                         updated_at = ?
                     WHERE eid = ? AND closing_captured_at = 0`
                  )
                  .bind(trimmedReason, nowMs, w.eid)
                  .run();
              }
            }
          }
          continue;
        }
        errorsCount++;
        if (!isPartialFollowUp) {
          const reason = `Skipped: Odds API monthly quota exhausted (${quota.remaining ?? 0} credits left, need at least 1)`;
          const trimmedReason = reason.slice(0, 200);
          if (w.closing_status !== 'error' || w.closing_failure_reason !== trimmedReason) {
            if (effectiveClosingLimit - budget.used > lockReleaseReserve) {
              budget.used += 1;
              await db
                .prepare(
                  `UPDATE closing_watched_games
                   SET closing_status = 'error', closing_failure_reason = ?, updated_at = ?
                   WHERE eid = ? AND closing_captured_at = 0`
                  )
                .bind(trimmedReason, nowMs, w.eid)
                .run();
            }
          }
        }
        continue;
      }

      // Re-check exact post-auth headroom before claiming lease or spending Odds API credits
      const postAuthNeeded =
        (cachedOddsEvents ? 0 : 3) +
        leaseCost +
        oddsCost +
        loadSnapCost +
        commitBatchesNeeded +
        lockReleaseReserve;
      if (effectiveClosingLimit - budget.used < postAuthNeeded) {
        finalStatus = `partial:deferred_due=${currentDueGames.length - idx}`;
        break;
      }

      // Claim per-game lease right before spending Odds API credits and verify D1 meta.changes
      budget.used += 1;
      const leaseRes = isPartialFollowUp
        ? await db
            .prepare(
              `UPDATE closing_watched_games
               SET in_flight_until = ?, updated_at = ?
               WHERE eid = ? AND in_flight_until <= ?`
            )
            .bind(nowMs + GAME_IN_FLIGHT_TTL_MS, nowMs, w.eid, nowMs)
            .run()
        : await db
            .prepare(
              `UPDATE closing_watched_games
               SET in_flight_until = ?, updated_at = ?
               WHERE eid = ? AND closing_captured_at = 0 AND in_flight_until <= ?`
            )
            .bind(nowMs + GAME_IN_FLIGHT_TTL_MS, nowMs, w.eid, nowMs)
            .run();
      if (!leaseRes.success || Number(leaseRes.meta?.changes ?? 0) < 1) {
        continue;
      }

      let creditsSpentForGame = 0;
      let budgetBatchCommitted = false;

      try {
        const resOdds = await fetchFreshEventOddsForClosingWorker({
          env,
          home: w.home,
          away: w.away,
          markets: marketsToFetch,
          resolvedKey: keyResult,
          ownerUid: w.owner_uid || undefined,
          cachedEvents: cachedOddsEvents,
          onSubrequest: (n = 1) => {
            budget.used += n;
          },
        });
        cachedOddsEvents = resOdds.events;
        quotaCacheByKey.set(keyResult.keyId, resOdds.quota);
        creditsSpentForGame = Math.max(0, Number(resOdds.creditsUsed) || 0);
        closingCreditsToday += creditsSpentForGame;
        creditsUsedTotal += creditsSpentForGame;

        const captureTs = nowMs + Math.max(0, Date.now() - wallStartMs);
        const lines = resOdds.bookmakers.length
          ? extractSnapshotLinesWorker(resOdds.bookmakers)
          : [];
        const capture: OddsSnapshotCapture = {
          ts: captureTs,
          kind: 'closing',
          lines,
          creditsUsed: creditsSpentForGame,
          markets: marketsToFetch,
          topLegsCount: top3ForCapture.length,
        };

        // Re-check snapshot row AND current shadow logs in 1 D1 batch right before committing
        // to detect concurrent captures and newly registered placed legs with uncovered markets.
        budget.used += 1;
        const [snapCheckRes, freshLogsRes] = await db.batch([
          db
            .prepare(`SELECT closing_captured_at, captures_json FROM closing_snapshots WHERE eid = ?`)
            .bind(w.eid),
          db
            .prepare(
              `SELECT id, eid, owner_uid, settled, closing_captured_at, created_at, payload_json, updated_at
               FROM closing_shadow_logs
               WHERE eid = ?`
            )
            .bind(w.eid),
        ]);
        const existingSnapRow =
          (snapCheckRes?.results?.[0] as unknown as
            | { closing_captured_at?: number; captures_json?: string }
            | undefined) || null;
        const freshLogRows = (freshLogsRes?.results || []) as unknown as ClosingShadowLogRow[];
        const freshLogEntries: Array<{ dbId: string; log: ShadowLegLog }> = [];
        for (const r of freshLogRows) {
          const parsed = safeParseShadowLog(r.payload_json);
          if (parsed) freshLogEntries.push({ dbId: r.id, log: parsed });
        }
        const effectiveLogEntries = freshLogEntries.length > 0 ? freshLogEntries : gameLogEntries;

        if (!isPartialFollowUp && existingSnapRow && Number(existingSnapRow.closing_captured_at) > 0) {
          // Another process captured closing odds while /odds was in flight; do not overwrite snapshot,
          // record credits additively, and clear any pending trigger for this game.
          const raceStmts: WorkerD1PreparedStatement[] = [
            db
              .prepare(
                `UPDATE closing_watched_games
                 SET closing_captured_at = ?, closing_status = 'captured', closing_failure_reason = '',
                     in_flight_until = 0, updated_at = ?
                 WHERE eid = ?`
              )
              .bind(Number(existingSnapRow.closing_captured_at), captureTs, w.eid),
            db.prepare(`DELETE FROM closing_pending_triggers WHERE eid = ?`).bind(w.eid),
          ];
          if (creditsSpentForGame > 0) {
            raceStmts.push(
              db
                .prepare(
                  `INSERT INTO closing_daily_budget (
                    day, closing_snapshots, closing_credits_used, skipped_budget, skipped_eids_json, updated_at
                  ) VALUES (?, 0, ?, ?, ?, ?)
                  ON CONFLICT(day) DO UPDATE SET
                    closing_snapshots = closing_daily_budget.closing_snapshots + excluded.closing_snapshots,
                    closing_credits_used = closing_daily_budget.closing_credits_used + excluded.closing_credits_used,
                    skipped_budget = MAX(closing_daily_budget.skipped_budget, excluded.skipped_budget),
                    skipped_eids_json = excluded.skipped_eids_json,
                    updated_at = excluded.updated_at`
                )
                .bind(
                  today,
                  creditsSpentForGame,
                  skippedBudgetToday,
                  JSON.stringify(Array.from(skippedEidsSet).slice(-100)),
                  captureTs
                )
            );
          }
          if (effectiveClosingLimit - budget.used > lockReleaseReserve) {
            budget.used += 1;
            await db.batch(raceStmts);
            budgetBatchCommitted = true;
            pendingTriggerEids.delete(w.eid);
          }
          continue;
        }

        // Guard against committing a stale market set if a newly placed leg arrived before commit
        // with an uncovered market while sufficient pre-tip time remains (>30s).
        // Option 1: NEVER discard the valid first capture unless the immediate pass === 1 drain
        // has enough actual subrequest headroom for all fixed ops (8) + exact D1 commit batches
        // for effectiveLogEntries (Math.max(1, Math.ceil((5 + effectiveLogEntries.length) / 50)))
        // and no later pass 0 game can consume that headroom first.
        // Otherwise, commit the valid first capture immediately and persist uncovered placed
        // markets in closing_pending_triggers.pending_markets_json.
        const commitNowMs = nowMs + Math.max(0, Date.now() - wallStartMs);
        const commitMsToTip = startMs - commitNowMs;
        let partialMarketsToPersist: AllowedOddsMarket[] = [];
        if (!isPartialFollowUp && pass === 0 && freshLogEntries.length > 0 && commitMsToTip > 30_000) {
          const freshGameLogs = freshLogEntries.map((e) => e.log);
          const uncoveredPlacedMarkets = Array.from(
            new Set(
              freshGameLogs
                .filter((l) => l.settled !== true && isConfirmedPlacedBetWorker(l))
                .map((l) => STAT_TO_MARKET[l.stat])
                .filter((m): m is AllowedOddsMarket => Boolean(m && !marketsToFetch.includes(m)))
            )
          );
          if (uncoveredPlacedMarkets.length > 0) {
            const freshSelection = chooseClosingMarketsWorker({
              gameShadowLegs: freshGameLogs,
              watchedMarkets,
              remainingBudget: Math.max(0, dailyLimit - closingCreditsToday),
              remainingMonthlyQuota: resOdds.quota.remaining,
            });
            const canDeferFullRefetch =
              freshSelection.withinBudget &&
              freshSelection.markets.some((m) => uncoveredPlacedMarkets.includes(m));
            const raceCommitBatchesNeeded = Math.max(
              1,
              Math.ceil((5 + effectiveLogEntries.length) / 50)
            );
            const minRemainingBeforeDefer =
              RACE_DEFER_MIN_REMAINING_BEFORE_DEFER_BASE + raceCommitBatchesNeeded;
            const hasRemainingPass0Games = idx < currentDueGames.length - 1;
            const blockedFromDrain =
              finalStatus.startsWith('partial:deferred_due=') ||
              finalStatus.startsWith('partial:deferred_commit_chunks=');
            if (
              canDeferFullRefetch &&
              !hasRemainingPass0Games &&
              !blockedFromDrain &&
              effectiveClosingLimit - budget.used >= minRemainingBeforeDefer
            ) {
              const deferStmts: WorkerD1PreparedStatement[] = [
                db
                  .prepare(
                    `UPDATE closing_watched_games
                     SET in_flight_until = 0, updated_at = ?
                     WHERE eid = ? AND closing_captured_at = 0`
                  )
                  .bind(commitNowMs, w.eid),
                db
                  .prepare(
                    `INSERT INTO closing_pending_triggers (eid, reason, pending_markets_json, queued_at, updated_at)
                     VALUES (?, 'new_placed_leg_race', '[]', ?, ?)
                     ON CONFLICT(eid) DO UPDATE SET
                       reason = excluded.reason,
                       pending_markets_json = excluded.pending_markets_json,
                       updated_at = excluded.updated_at`
                  )
                  .bind(w.eid, commitNowMs, commitNowMs),
              ];
              if (creditsSpentForGame > 0) {
                deferStmts.push(
                  db
                    .prepare(
                      `INSERT INTO closing_daily_budget (
                        day, closing_snapshots, closing_credits_used, skipped_budget, skipped_eids_json, updated_at
                      ) VALUES (?, 0, ?, ?, ?, ?)
                      ON CONFLICT(day) DO UPDATE SET
                        closing_snapshots = closing_daily_budget.closing_snapshots + excluded.closing_snapshots,
                        closing_credits_used = closing_daily_budget.closing_credits_used + excluded.closing_credits_used,
                        skipped_budget = MAX(closing_daily_budget.skipped_budget, excluded.skipped_budget),
                        skipped_eids_json = excluded.skipped_eids_json,
                        updated_at = excluded.updated_at`
                    )
                    .bind(
                      today,
                      creditsSpentForGame,
                      skippedBudgetToday,
                      JSON.stringify(Array.from(skippedEidsSet).slice(-100)),
                      commitNowMs
                    )
                );
              }
              budget.used += 1;
              await db.batch(deferStmts);
              budgetBatchCommitted = true;
              pendingTriggerEids.add(w.eid);
              deferredPlacedRaceEids.add(w.eid);
              deferredRaceMinPass1Remaining = Math.max(
                deferredRaceMinPass1Remaining,
                5 + raceCommitBatchesNeeded
              );
              continue;
            }
            // Cannot safely run a full pass === 1 re-fetch (insufficient headroom, remaining
            // unvisited pass 0 games, or remaining budget cannot cover a full re-fetch): preserve
            // and commit the valid first capture and record uncovered placed markets durably.
            partialMarketsToPersist = uncoveredPlacedMarkets;
          }
        }

        const prevCaptures = safeParseJsonArray<OddsSnapshotCapture>(
          existingSnapRow?.captures_json ?? existingBatchSnap?.capturesJson
        );
        let nextCaptures: OddsSnapshotCapture[];
        let remainingPartialMarkets: AllowedOddsMarket[] = partialMarketsToPersist;

        if (isPartialFollowUp) {
          const latestEntry = findLatestClosingCapture(prevCaptures);
          if (latestEntry) {
            const alreadySet = new Set<string>(latestEntry.capture.markets || []);
            const newlyAddedMarkets = marketsToFetch.filter((m) => !alreadySet.has(m));
            if (newlyAddedMarkets.length === 0) {
              // Concurrent poll already filled every market we fetched; recompute remaining
              // missing markets so other pending or newly discovered placed markets are never dropped.
              const freshPlacedMissing = freshLogEntries
                .map((e) => e.log)
                .filter((l) => l.settled !== true && isConfirmedPlacedBetWorker(l))
                .map((l) => STAT_TO_MARKET[l.stat])
                .filter((m): m is AllowedOddsMarket => Boolean(m && !alreadySet.has(m)));
              const dupRemainingPartialMarkets = Array.from(
                new Set([
                  ...partialPendingMarkets.filter((m) => !alreadySet.has(m)),
                  ...freshPlacedMissing,
                ])
              );
              const dupTriggerStmt =
                dupRemainingPartialMarkets.length > 0
                  ? db
                      .prepare(
                        `INSERT INTO closing_pending_triggers (eid, reason, pending_markets_json, queued_at, updated_at)
                         VALUES (?, '${PARTIAL_MISSING_MARKETS_REASON}', ?, ?, ?)
                         ON CONFLICT(eid) DO UPDATE SET
                           reason = excluded.reason,
                           pending_markets_json = excluded.pending_markets_json,
                           updated_at = excluded.updated_at`
                      )
                      .bind(w.eid, JSON.stringify(dupRemainingPartialMarkets), captureTs, captureTs)
                  : db.prepare(`DELETE FROM closing_pending_triggers WHERE eid = ?`).bind(w.eid);
              const dupStmts: WorkerD1PreparedStatement[] = [
                db
                  .prepare(`UPDATE closing_watched_games SET in_flight_until = 0, updated_at = ? WHERE eid = ?`)
                  .bind(captureTs, w.eid),
                dupTriggerStmt,
              ];
              if (creditsSpentForGame > 0) {
                dupStmts.push(
                  db
                    .prepare(
                      `INSERT INTO closing_daily_budget (
                        day, closing_snapshots, closing_credits_used, skipped_budget, skipped_eids_json, updated_at
                      ) VALUES (?, 0, ?, ?, ?, ?)
                      ON CONFLICT(day) DO UPDATE SET
                        closing_snapshots = closing_daily_budget.closing_snapshots + excluded.closing_snapshots,
                        closing_credits_used = closing_daily_budget.closing_credits_used + excluded.closing_credits_used,
                        skipped_budget = MAX(closing_daily_budget.skipped_budget, excluded.skipped_budget),
                        skipped_eids_json = excluded.skipped_eids_json,
                        updated_at = excluded.updated_at`
                    )
                    .bind(
                      today,
                      creditsSpentForGame,
                      skippedBudgetToday,
                      JSON.stringify(Array.from(skippedEidsSet).slice(-100)),
                      captureTs
                    )
                );
              }
              if (effectiveClosingLimit - budget.used > lockReleaseReserve) {
                budget.used += 1;
                await db.batch(dupStmts);
                budgetBatchCommitted = true;
                if (dupRemainingPartialMarkets.length > 0) {
                  pendingTriggerEids.add(w.eid);
                  partialPendingEids.add(w.eid);
                  pendingMarketsByEid.set(w.eid, dupRemainingPartialMarkets);
                } else {
                  pendingTriggerEids.delete(w.eid);
                  partialPendingEids.delete(w.eid);
                  pendingMarketsByEid.delete(w.eid);
                }
              }
              continue;
            }
            const merged = mergeClosingSnapshotCaptureWorker(latestEntry.capture, capture);
            nextCaptures = prevCaptures.map((c, i) => (i === latestEntry.index ? merged : c));
            const mergedSet = new Set<string>(merged.markets || []);
            const freshPlacedMissing = freshLogEntries
              .map((e) => e.log)
              .filter((l) => l.settled !== true && isConfirmedPlacedBetWorker(l))
              .map((l) => STAT_TO_MARKET[l.stat])
              .filter((m): m is AllowedOddsMarket => Boolean(m && !mergedSet.has(m)));
            remainingPartialMarkets = Array.from(
              new Set([...partialPendingMarkets.filter((m) => !mergedSet.has(m)), ...freshPlacedMissing])
            );
          } else {
            nextCaptures = [...prevCaptures, capture];
            const captureSet = new Set<string>(capture.markets || []);
            const freshPlacedMissing = freshLogEntries
              .map((e) => e.log)
              .filter((l) => l.settled !== true && isConfirmedPlacedBetWorker(l))
              .map((l) => STAT_TO_MARKET[l.stat])
              .filter((m): m is AllowedOddsMarket => Boolean(m && !captureSet.has(m)));
            remainingPartialMarkets = Array.from(
              new Set([...partialPendingMarkets.filter((m) => !captureSet.has(m)), ...freshPlacedMissing])
            );
          }
        } else {
          nextCaptures = [...prevCaptures, capture];
          if (nextCaptures.length > 20) {
            nextCaptures = [capture, ...nextCaptures.slice(-19)];
          }
          closingSnapshotsToday += 1;
        }

        capturedCount += 1;
        lastSuccessAt = captureTs;

        const matchedKeys = new Set(
          lines.map((line) => `${line.normPlayer}|${line.stat}|${line.line}`)
        );
        const legsEvaluated = gameLogs.length ? gameLogs : top3ForCapture;
        const logEntry: ClosingSnapshotLogEntry = {
          ts: captureTs,
          eid: w.eid,
          game: w.game || `${w.away} @ ${w.home}`,
          creditsUsed: resOdds.creditsUsed,
          markets: marketsToFetch,
          topLegsCount: legsEvaluated.length,
          matchedLegsCount: legsEvaluated.filter((l) =>
            matchedKeys.has(`${normalizePlayerNameWorker(l.name)}|${l.stat}|${l.line}`)
          ).length,
        };
        recentLogs = [...recentLogs, logEntry].slice(-50);

        const triggerCommitStmt =
          remainingPartialMarkets.length > 0
            ? db
                .prepare(
                  `INSERT INTO closing_pending_triggers (eid, reason, pending_markets_json, queued_at, updated_at)
                   VALUES (?, '${PARTIAL_MISSING_MARKETS_REASON}', ?, ?, ?)
                   ON CONFLICT(eid) DO UPDATE SET
                     reason = excluded.reason,
                     pending_markets_json = excluded.pending_markets_json,
                     updated_at = excluded.updated_at`
                )
                .bind(w.eid, JSON.stringify(remainingPartialMarkets), captureTs, captureTs)
            : db.prepare(`DELETE FROM closing_pending_triggers WHERE eid = ?`).bind(w.eid);

        const commitStmts: WorkerD1PreparedStatement[] = [
          isPartialFollowUp
            ? db
                .prepare(
                  `UPDATE closing_snapshots
                   SET captures_json = ?, updated_at = ?
                   WHERE eid = ?`
                )
                .bind(JSON.stringify(nextCaptures), captureTs, w.eid)
            : db
                .prepare(
                  `INSERT INTO closing_snapshots (
                    eid, game, start, closing_captured_at, captures_json, updated_at
                  ) VALUES (?, ?, ?, ?, ?, ?)
                  ON CONFLICT(eid) DO UPDATE SET
                    game = CASE WHEN excluded.game != '' THEN excluded.game ELSE closing_snapshots.game END,
                    start = CASE WHEN excluded.start != '' THEN excluded.start ELSE closing_snapshots.start END,
                    closing_captured_at = excluded.closing_captured_at,
                    captures_json = excluded.captures_json,
                    updated_at = excluded.updated_at
                  WHERE closing_snapshots.closing_captured_at = 0`
                )
                .bind(
                  w.eid,
                  w.game || `${w.away} @ ${w.home}`,
                  w.start || '',
                  captureTs,
                  JSON.stringify(nextCaptures),
                  captureTs
                ),
          isPartialFollowUp
            ? db
                .prepare(
                  `UPDATE closing_watched_games
                   SET in_flight_until = 0, updated_at = ?
                   WHERE eid = ?`
                )
                .bind(captureTs, w.eid)
            : db
                .prepare(
                  `UPDATE closing_watched_games
                   SET closing_captured_at = ?, closing_status = 'captured',
                       closing_failure_reason = '', in_flight_until = 0, updated_at = ?
                   WHERE eid = ?`
                )
                .bind(captureTs, captureTs, w.eid),
          db
            .prepare(
              `INSERT INTO closing_daily_budget (
                day, closing_snapshots, closing_credits_used, skipped_budget, skipped_eids_json, updated_at
              ) VALUES (?, ?, ?, ?, ?, ?)
              ON CONFLICT(day) DO UPDATE SET
                closing_snapshots = closing_daily_budget.closing_snapshots + excluded.closing_snapshots,
                closing_credits_used = closing_daily_budget.closing_credits_used + excluded.closing_credits_used,
                skipped_budget = MAX(closing_daily_budget.skipped_budget, excluded.skipped_budget),
                skipped_eids_json = excluded.skipped_eids_json,
                updated_at = excluded.updated_at`
            )
            .bind(
              today,
              isPartialFollowUp ? 0 : 1,
              creditsSpentForGame,
              skippedBudgetToday,
              JSON.stringify(Array.from(skippedEidsSet).slice(-100)),
              captureTs
            ),
          db
            .prepare(
              `INSERT INTO closing_config (
                id, daily_limit, last_poll_at, last_success_at, last_poll_status, recent_logs_json, updated_at
              ) VALUES (1, ?, ?, ?, ?, ?, ?)
              ON CONFLICT(id) DO UPDATE SET
                last_poll_at = excluded.last_poll_at,
                last_success_at = excluded.last_success_at,
                last_poll_status = excluded.last_poll_status,
                recent_logs_json = excluded.recent_logs_json,
                updated_at = excluded.updated_at`
            )
            .bind(
              dailyLimit,
              captureTs,
              lastSuccessAt,
              `captured:${w.eid}`,
              JSON.stringify(recentLogs),
              captureTs
            ),
          // Always keep trigger update/delete inside chunk 0 with snapshot commit
          triggerCommitStmt,
        ];

        for (const entry of effectiveLogEntries) {
          const enriched = enrichShadowLogWithClosingCaptureWorker(
            entry.log,
            capture,
            marketsToFetch,
            captureTs
          );
          if (enriched.changed) {
            commitStmts.push(
              db
                .prepare(
                  `UPDATE closing_shadow_logs
                   SET closing_captured_at = ?, payload_json = ?, updated_at = ?
                   WHERE id = ?`
                )
                .bind(
                  enriched.updated.closingCapturedAt ?? 0,
                  JSON.stringify(enriched.updated),
                  captureTs,
                  entry.dbId
                )
            );
          }
        }

        for (let cStart = 0; cStart < commitStmts.length; cStart += 50) {
          // Recheck headroom before every D1 commit chunk so multi-chunk commits never
          // consume the 21-subrequest push reserve (+1 for finally lock release).
          if (effectiveClosingLimit - budget.used <= lockReleaseReserve) {
            finalStatus = `partial:deferred_commit_chunks=${Math.ceil((commitStmts.length - cStart) / 50)}`;
            break;
          }
          budget.used += 1;
          await db.batch(commitStmts.slice(cStart, cStart + 50));
          if (cStart === 0) {
            budgetBatchCommitted = true;
            if (remainingPartialMarkets.length > 0) {
              pendingTriggerEids.add(w.eid);
              partialPendingEids.add(w.eid);
              pendingMarketsByEid.set(w.eid, remainingPartialMarkets);
            } else {
              pendingTriggerEids.delete(w.eid);
              partialPendingEids.delete(w.eid);
              pendingMarketsByEid.delete(w.eid);
            }
          }
        }
      } catch (err) {
        errorsCount++;
        if (err instanceof OddsWorkerError && err.quota && err.quota.quotaCacheStatus !== 'unavailable') {
          quotaCacheByKey.set(keyResult.keyId, err.quota);
        }
        const msg =
          err instanceof OddsWorkerError || err instanceof Error
            ? err.message.slice(0, 140)
            : 'Odds API request failed';
        if (effectiveClosingLimit - budget.used > lockReleaseReserve) {
          const errStmts: WorkerD1PreparedStatement[] = [
            isPartialFollowUp
              ? db
                  .prepare(
                    `UPDATE closing_watched_games
                     SET in_flight_until = 0, updated_at = ?
                     WHERE eid = ?`
                  )
                  .bind(Date.now(), w.eid)
              : db
                  .prepare(
                    `UPDATE closing_watched_games
                     SET closing_status = 'error',
                         closing_failure_reason = ?,
                         in_flight_until = 0,
                         updated_at = ?
                     WHERE eid = ? AND closing_captured_at = 0`
                  )
                  .bind(`Capture error: ${msg}`.slice(0, 200), Date.now(), w.eid),
          ];
          if (creditsSpentForGame > 0 && !budgetBatchCommitted) {
            errStmts.push(
              db
                .prepare(
                  `INSERT INTO closing_daily_budget (
                    day, closing_snapshots, closing_credits_used, skipped_budget, skipped_eids_json, updated_at
                  ) VALUES (?, 0, ?, ?, ?, ?)
                  ON CONFLICT(day) DO UPDATE SET
                    closing_snapshots = closing_daily_budget.closing_snapshots + excluded.closing_snapshots,
                    closing_credits_used = closing_daily_budget.closing_credits_used + excluded.closing_credits_used,
                    skipped_budget = MAX(closing_daily_budget.skipped_budget, excluded.skipped_budget),
                    skipped_eids_json = excluded.skipped_eids_json,
                    updated_at = excluded.updated_at`
                )
                .bind(
                  today,
                  creditsSpentForGame,
                  skippedBudgetToday,
                  JSON.stringify(Array.from(skippedEidsSet).slice(-100)),
                  Date.now()
                )
            );
          }
          budget.used += 1;
          await db.batch(errStmts);
          if (creditsSpentForGame > 0 && !budgetBatchCommitted) {
            budgetBatchCommitted = true;
          }
        }
      }
      }
      // End of pass 0: if sufficient headroom remains, check closing_pending_triggers once
      // so any in-window bet registered while this poll held closing_cron_lock is drained immediately.
      // An earlier partial:deferred_past_tip status must not block an otherwise valid second pass.
      const canDrainAfterPass0 =
        !finalStatus.startsWith('partial:deferred_due=') &&
        !finalStatus.startsWith('partial:deferred_commit_chunks=');
      if (pass === 0 && canDrainAfterPass0 && effectiveClosingLimit - budget.used >= 8) {
        budget.used += 1;
        const drainPendingRes = await db
          .prepare(
            `SELECT eid, reason, pending_markets_json, queued_at, updated_at
             FROM closing_pending_triggers
             ORDER BY queued_at ASC
             LIMIT 20`
          )
          .all<{
            eid: string;
            reason?: string;
            pending_markets_json?: string;
            queued_at?: number;
            updated_at?: number;
          }>();
        for (const r of drainPendingRes?.results || []) {
          const eid = String(r.eid || '');
          if (!VALID_EID_RE.test(eid)) continue;
          if (r.reason === PARTIAL_MISSING_MARKETS_REASON) {
            const markets = parsePendingMarketsJson(r.pending_markets_json);
            if (markets.length > 0) {
              partialPendingEids.add(eid);
              pendingMarketsByEid.set(eid, markets);
            }
          }
        }
        const drainCandidateEids = Array.from(
          new Set(
            (drainPendingRes?.results || [])
              .map((r) => String(r.eid || ''))
              .filter(
                (eid) =>
                  VALID_EID_RE.test(eid) &&
                  (!attemptedThisRun.has(eid) || deferredPlacedRaceEids.has(eid))
              )
          )
        );
        if (drainCandidateEids.length === 0 || effectiveClosingLimit - budget.used < 7) {
          break;
        }
        const placeholders = drainCandidateEids.map(() => '?').join(', ');
        budget.used += 1;
        const [drainWatchRes, drainLogRes, drainSnapRes] = await db.batch([
          db
            .prepare(
              `SELECT eid, game, start, start_ms, home, away, pending_bets_count, shadow_legs_count,
                      markets_json, owner_uid, owner_email, closing_captured_at, closing_status,
                      closing_failure_reason, in_flight_until, updated_at
               FROM closing_watched_games
               WHERE eid IN (${placeholders})`
            )
            .bind(...drainCandidateEids),
          db
            .prepare(
              `SELECT id, eid, owner_uid, settled, closing_captured_at, created_at, payload_json, updated_at
               FROM closing_shadow_logs
               WHERE eid IN (${placeholders})`
            )
            .bind(...drainCandidateEids),
          db
            .prepare(
              `SELECT eid, closing_captured_at, captures_json
               FROM closing_snapshots
               WHERE eid IN (${placeholders})`
            )
            .bind(...drainCandidateEids),
        ]);
        const drainWatchedRows = (drainWatchRes?.results || []) as unknown as WatchedGameRow[];
        const drainWatchedMap = new Map(drainWatchedRows.map((r) => [r.eid, r]));
        const drainNowMs = nowMs + Math.max(0, Date.now() - wallStartMs);
        const nextDueGames: WatchedGameRow[] = [];
        const drainStaleDeletes: WorkerD1PreparedStatement[] = [];

        for (const r of (drainLogRes?.results || []) as unknown as ClosingShadowLogRow[]) {
          const parsed = safeParseShadowLog(r.payload_json);
          if (!parsed) continue;
          const arr = logsByEid.get(r.eid) || [];
          const existingIdx = arr.findIndex((item) => item.dbId === r.id);
          if (existingIdx >= 0) {
            arr[existingIdx] = { dbId: r.id, log: parsed };
          } else {
            arr.push({ dbId: r.id, log: parsed });
          }
          logsByEid.set(r.eid, arr);
        }
        for (const r of (drainSnapRes?.results || []) as unknown as Array<{
          eid: string;
          closing_captured_at?: number;
          captures_json?: string;
        }>) {
          existingSnapshotsByEid.set(r.eid, {
            closingCapturedAt: Number(r.closing_captured_at) || 0,
            capturesJson: typeof r.captures_json === 'string' ? r.captures_json : '[]',
          });
        }

        for (const eid of drainCandidateEids) {
          const dw = drainWatchedMap.get(eid);
          const ds = existingSnapshotsByEid.get(eid);
          const isDrainPartial = partialPendingEids.has(eid);
          if (
            !dw ||
            dw.closing_status === 'snapshot_missing' ||
            (Number(dw.pending_bets_count) < 1 && Number(dw.shadow_legs_count) < 1) ||
            (!isDrainPartial && (Number(dw.closing_captured_at) > 0 || Number(ds?.closingCapturedAt || 0) > 0))
          ) {
            drainStaleDeletes.push(
              db.prepare(`DELETE FROM closing_pending_triggers WHERE eid = ?`).bind(eid)
            );
            pendingTriggerEids.delete(eid);
            partialPendingEids.delete(eid);
            pendingMarketsByEid.delete(eid);
            continue;
          }
          const dStartMs = dw.start_ms > 0 ? dw.start_ms : parseStartMs(dw.start);
          const dMsToTip = dStartMs - drainNowMs;
          if (
            dw.home &&
            dw.away &&
            dStartMs > 0 &&
            dMsToTip >= 0 &&
            dMsToTip <= CLOSING_WINDOW_MS &&
            dw.in_flight_until <= drainNowMs
          ) {
            pendingTriggerEids.add(eid);
            if (!attemptedThisRun.has(eid)) inWindowCount++;
            nextDueGames.push(dw);
          }
        }
        const drainDeleteReserve = Math.max(lockReleaseReserve, deferredRaceMinPass1Remaining);
        if (drainStaleDeletes.length > 0 && effectiveClosingLimit - budget.used > drainDeleteReserve) {
          budget.used += 1;
          await db.batch(drainStaleDeletes);
        }
        if (nextDueGames.length === 0) break;
        currentDueGames = nextDueGames;
      } else {
        break;
      }
    }

    return {
      skipped: false,
      watchedChecked: watchedGames.length,
      inWindowCount,
      capturedCount,
      creditsUsed: creditsUsedTotal,
      budgetSkippedCount,
      pastTipMarkedMissing,
      errorsCount,
    };
  } finally {
    const finishMs = nowMs + Math.max(0, Date.now() - wallStartMs);
    if (!finalStatus.startsWith('partial:') && errorsCount > 0) {
      finalStatus = capturedCount > 0 ? 'partial' : 'error';
    }
    budget.used += 1;
    await db
      .batch([
        db
          .prepare(
            `UPDATE closing_cron_lock
             SET locked_until = 0, last_status = ?, updated_at = ?
             WHERE id = 1 AND run_id = ?`
          )
          .bind(
            `${finalStatus}:cap=${capturedCount}:err=${errorsCount}:miss=${pastTipMarkedMissing}`.slice(0, 240),
            finishMs,
            runId
          ),
        db
          .prepare(
            `INSERT INTO closing_config (
              id, daily_limit, last_poll_at, last_success_at, last_poll_status, recent_logs_json, updated_at
            ) VALUES (1, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(id) DO UPDATE SET
              last_poll_at = excluded.last_poll_at,
              last_success_at = CASE
                WHEN excluded.last_success_at > closing_config.last_success_at THEN excluded.last_success_at
                ELSE closing_config.last_success_at
              END,
              last_poll_status = excluded.last_poll_status,
              updated_at = excluded.updated_at`
          )
          .bind(
            dailyLimit,
            finishMs,
            lastSuccessAt,
            `${finalStatus}:cap=${capturedCount}:err=${errorsCount}:inWin=${inWindowCount}`.slice(0, 120),
            JSON.stringify(recentLogs),
            finishMs
          ),
      ])
      .catch(() => {});
  }
}

export function buildClosingDiagnosticsStatusNote(summary: ClosingPollSummary): string {
  return `inWindow=${summary.inWindowCount}, captured=${summary.capturedCount}, credits=${summary.creditsUsed}`;
}

export { sanitizeShadowLogWorker, safeParseJsonRecord };
