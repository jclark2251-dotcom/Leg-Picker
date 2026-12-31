import 'dotenv/config';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import express from 'express';
import type { Request, Response, NextFunction } from 'express';
import { getApps, initializeApp } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';
import type {
  BacktestCandidate,
  BoxPlayerStat,
  ClosingSnapshotLogEntry,
  ClosingWatchedDiagnostics,
  GameLogEntry,
  OddsKeyResolutionStatus,
  OddsQuotaInfo,
  OddsSnapshotCapture,
  OddsSnapshotDoc,
  OddsSnapshotLine,
  ResearchAggregateDoc,
  ScheduleDoc,
  ScheduleEvent,
  ShadowLegLog,
  StatKey,
  TeamDayDoc,
} from './src/types';
import {
  aggregateBacktestResults,
  buildBacktestCandidatesCsv,
  runSeasonBacktest,
  type SeasonPlayerRecord,
} from './src/lib/backtest';
import { priceBandOrder } from './src/lib/analytics';
import { isAdminEmail } from './src/lib/admin';
import { buildLegMissReview } from './src/lib/missReview';
import {
  DEFAULT_FIREBASE_DATABASE_ID,
  DEFAULT_FIREBASE_PROJECT_ID,
  FirestoreHttpError,
  getUserProfileWithIdToken,
  updateUserOddsApiKeyWithIdToken,
} from './worker/firestore';
import {
  resolveUserTestPushSubscriptions,
  sendCustomPushToSubscriptions,
  sendTestPushToSubscriptions,
  type TestSubscriptionInput,
} from './worker/pushEngine';
import type { PushMessagePayload, WorkerEnv } from './worker/types';

const PORT = Number(process.env.PORT) || 3000;
const ROOT_DIR = process.cwd();
const CACHE_FILE = '/tmp/leg-picker-shared-cache.json';

const ESPN_BASE = 'https://site.api.espn.com/apis/site/v2/sports/basketball/nba';
const ESPN_GAMELOG = 'https://site.web.api.espn.com/apis/common/v3/sports/basketball/nba/athletes/';
const ODDS_API_BASE = 'https://api.the-odds-api.com/v4/sports/basketball_nba';

const INJURY_TTL_MS = 3 * 60 * 1000; // 3 minutes
const ODDS_TTL_MS = 10 * 60 * 1000; // 10 minutes
const TEAM_DAY_TTL_MS = 12 * 60 * 60 * 1000; // 12 hours
const SCHEDULE_TTL_MS = 12 * 60 * 60 * 1000; // 12 hours
const LIVE_BOXSCORE_TTL_MS = 20 * 1000; // 20 seconds while game live
const GAMES_TODAY_TTL_MS = 3 * 60 * 1000;
const GAMES_PAST_TTL_MS = 6 * 60 * 60 * 1000;
const POST_GAME_DELAY_MS = 30 * 60 * 1000; // 30 minutes after game ends
const DEFAULT_DAILY_ODDS_BUDGET = Math.max(0, Math.min(200, Number(process.env.ODDS_DAILY_CREDIT_BUDGET) || 30));

interface FirebaseConfigFile {
  projectId?: string;
  firestoreDatabaseId?: string;
}

function readFirebaseConfigFile(): FirebaseConfigFile {
  try {
    const raw = fs.readFileSync(path.join(ROOT_DIR, 'firebase-applet-config.json'), 'utf8');
    return JSON.parse(raw) as FirebaseConfigFile;
  } catch {
    return {};
  }
}

const FIREBASE_CONFIG = readFirebaseConfigFile();
const FIREBASE_PROJECT_ID = FIREBASE_CONFIG.projectId || DEFAULT_FIREBASE_PROJECT_ID;
const FIREBASE_DATABASE_ID = FIREBASE_CONFIG.firestoreDatabaseId || DEFAULT_FIREBASE_DATABASE_ID;
const pendingTestPushTimers = new Map<string, ReturnType<typeof setTimeout>>();
const inMemoryPushDedupe = new Map<string, number>();
const inMemoryPersonalOddsKeys = new Map<string, string>();
if (!getApps().length && FIREBASE_PROJECT_ID) {
  initializeApp({ projectId: FIREBASE_PROJECT_ID });
}

interface PlayerInfo {
  id: string;
  name: string;
  st: string;
}

interface TeamInfo {
  id: string;
  abbr: string;
  name: string;
  players: PlayerInfo[];
}

interface GameEvent {
  id: string;
  shortName: string;
  date: string;
  teams: TeamInfo[];
  completed: boolean;
  live: boolean;
}

interface BoxScoreDoc {
  eid: string;
  done: boolean;
  state: string;
  detail: string;
  score: string;
  margin?: number;
  m: Record<string, BoxPlayerStat>;
  updatedAt: number;
}

interface DailyApiMetrics {
  espnLive: number;
  espnCached: number;
  oddsLive: number;
  oddsCached: number;
}

interface DailySnapshotMetrics {
  closingSnapshots: number;
  closingCreditsUsed: number;
  skippedBudget: number;
}

interface InjuryCacheEntry {
  entries: Array<[string, string]>;
  updatedAt: number;
}

interface OddsEventItem {
  id: string;
  home_team: string;
  away_team: string;
}

interface CachedOddsOutcome {
  name: string;
  description: string;
  point: number;
  price: number;
}

interface CachedOddsMarket {
  key: string;
  outcomes: CachedOddsOutcome[];
}

interface CachedBookmaker {
  key: string;
  title: string;
  markets: CachedOddsMarket[];
}

interface OddsEventCacheEntry {
  bookmakers: CachedBookmaker[];
  marketUpdatedAt: Record<string, number>;
  updatedAt: number;
}

interface WatchedGameEntry {
  eid: string;
  game: string;
  start: string;
  home?: string;
  away?: string;
  pendingBetsCount: number;
  shadowLegsCount: number;
  markets: AllowedOddsMarket[];
  ownerUid?: string;
  ownerEmail?: string;
  firstWatchedAt?: number;
  updatedAt: number;
}

function resolveServerConfiguredMonthlyLimit(headers?: Headers): number | null {
  if (headers) {
    const rawHeader =
      headers.get('x-requests-limit') ?? headers.get('x-requests-monthly-limit');
    if (rawHeader != null && rawHeader !== '') {
      const n = Number(rawHeader);
      if (Number.isFinite(n) && n > 0) return n;
    }
  }
  const envRaw = (process.env.ODDS_MONTHLY_LIMIT || '').trim();
  if (envRaw) {
    const n = Number(envRaw);
    if (Number.isFinite(n) && n > 0) return n;
  }
  return null;
}

interface SeasonGameEntry extends GameLogEntry {
  teamId?: string;
}

interface SeasonTeamPlayersCache {
  teamId: string;
  abbr: string;
  updatedAt: number;
  players: Array<{
    pid: string;
    name: string;
    logs: SeasonGameEntry[];
  }>;
}

interface PersistedCacheState {
  teamDay: Record<string, TeamDayDoc>;
  schedules: Record<string, ScheduleDoc>;
  boxscores: Record<string, BoxScoreDoc>;
  games: Record<string, { events: GameEvent[]; updatedAt: number }>;
  oddsEvents: { events: OddsEventItem[]; updatedAt: number } | null;
  oddsBookmakers: Record<string, OddsEventCacheEntry>;
  oddsQuotaByKey: Record<string, OddsQuotaInfo>;
  oddsSnapshots: Record<string, OddsSnapshotDoc>;
  watchedGames: Record<string, WatchedGameEntry>;
  shadowLogs: Record<string, ShadowLegLog>;
  seasonLogs: Record<string, SeasonTeamPlayersCache>;
  researchDoc: ResearchAggregateDoc | null;
  researchCandidates: BacktestCandidate[];
  metrics: Record<string, DailyApiMetrics>;
  snapshotMetrics: Record<string, DailySnapshotMetrics>;
  apiRequestStats?: Record<string, Record<string, { success: number; failed: number }>>;
  closingCreditLogs: ClosingSnapshotLogEntry[];
  closingFailureReasons: Record<string, string>;
  lastClosingPollAt?: number;
  lastClosingSuccessAt?: number;
  lastClosingPollStatus?: string;
  config: {
    dailyOddsCreditBudget: number;
  };
  lastDaily6amDay: string;
  lastResearchDay: string;
  lastShadowSettleDay: string;
  postGameDone: Record<string, number>;
}

const cacheState: PersistedCacheState = {
  teamDay: {},
  schedules: {},
  boxscores: {},
  games: {},
  oddsEvents: null,
  oddsBookmakers: {},
  oddsQuotaByKey: {},
  oddsSnapshots: {},
  watchedGames: {},
  shadowLogs: {},
  seasonLogs: {},
  researchDoc: null,
  researchCandidates: [],
  metrics: {},
  snapshotMetrics: {},
  apiRequestStats: {},
  closingCreditLogs: [],
  closingFailureReasons: {},
  lastClosingPollAt: 0,
  lastClosingSuccessAt: 0,
  lastClosingPollStatus: '',
  config: {
    dailyOddsCreditBudget: DEFAULT_DAILY_ODDS_BUDGET,
  },
  lastDaily6amDay: '',
  lastResearchDay: '',
  lastShadowSettleDay: '',
  postGameDone: {},
};

const injuryCache = new Map<string, InjuryCacheEntry>();
const postGameTimers = new Map<string, ReturnType<typeof setTimeout>>();
const inFlightTeamDay = new Map<string, Promise<TeamDayDoc>>();
const skippedBudgetNoticeEids = new Set<string>();
let refresh30InFlight: Promise<{ teamsUpdated: number; errors: number }> | null = null;
let researchInFlight: Promise<ResearchAggregateDoc> | null = null;
let closingPollInFlight = false;
let overdueSettleInFlight = false;
let saveTimer: ReturnType<typeof setTimeout> | null = null;

function sydneyParts(date = new Date()): { day: string; hour: number; minute: number } {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Australia/Sydney',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).formatToParts(date);
  const map: Record<string, string> = {};
  for (const p of parts) {
    if (p.type !== 'literal') map[p.type] = p.value;
  }
  const h = Number(map.hour || '0');
  return {
    day: `${map.year}-${map.month}-${map.day}`,
    hour: h === 24 ? 0 : h,
    minute: Number(map.minute || '0'),
  };
}

function auDay(date = new Date()): string {
  return sydneyParts(date).day;
}

function loadPersistedCache(): void {
  try {
    if (!fs.existsSync(CACHE_FILE)) return;
    const raw = fs.readFileSync(CACHE_FILE, 'utf8');
    const parsed = JSON.parse(raw) as Partial<PersistedCacheState>;
    if (parsed.teamDay) {
      for (const [k, v] of Object.entries(parsed.teamDay)) {
        if (v && teamDayHasDefensiveStats(v)) {
          cacheState.teamDay[k] = v;
        }
      }
    }
    if (parsed.schedules) cacheState.schedules = parsed.schedules;
    if (parsed.boxscores) cacheState.boxscores = parsed.boxscores;
    if (parsed.games) cacheState.games = parsed.games;
    if (parsed.oddsEvents) cacheState.oddsEvents = parsed.oddsEvents;
    if (parsed.oddsBookmakers) cacheState.oddsBookmakers = parsed.oddsBookmakers;
    if (parsed.oddsQuotaByKey) cacheState.oddsQuotaByKey = parsed.oddsQuotaByKey;
    if (parsed.oddsSnapshots) cacheState.oddsSnapshots = parsed.oddsSnapshots;
    if (parsed.watchedGames) cacheState.watchedGames = parsed.watchedGames;
    if (parsed.shadowLogs) {
      for (const [k, v] of Object.entries(parsed.shadowLogs)) {
        if (v) cacheState.shadowLogs[k] = sanitizeServerShadowLog(v);
      }
    }
    if (parsed.seasonLogs) {
      for (const [k, v] of Object.entries(parsed.seasonLogs)) {
        const p0 = v?.players?.[0];
        const g0 = p0?.logs?.[0];
        if (g0 && typeof g0.BLK === 'number' && typeof g0.STL === 'number') {
          cacheState.seasonLogs[k] = v;
        }
      }
    }
    if (parsed.researchDoc) cacheState.researchDoc = parsed.researchDoc;
    if (Array.isArray(parsed.researchCandidates)) cacheState.researchCandidates = parsed.researchCandidates;
    if (parsed.metrics) cacheState.metrics = parsed.metrics;
    if (parsed.snapshotMetrics) {
      for (const [d, sm] of Object.entries(parsed.snapshotMetrics)) {
        if (sm) {
          cacheState.snapshotMetrics[d] = {
            closingSnapshots: sm.closingSnapshots || 0,
            closingCreditsUsed: sm.closingCreditsUsed || 0,
            skippedBudget: sm.skippedBudget || 0,
          };
        }
      }
    }
    if (Array.isArray(parsed.closingCreditLogs)) cacheState.closingCreditLogs = parsed.closingCreditLogs.slice(-50);
    if (parsed.closingFailureReasons && typeof parsed.closingFailureReasons === 'object') {
      for (const [eid, reason] of Object.entries(parsed.closingFailureReasons).slice(-200)) {
        if (isValidEid(eid) && typeof reason === 'string' && reason.trim()) {
          cacheState.closingFailureReasons[eid] = reason.slice(0, 200);
        }
      }
    }
    if (parsed.config && typeof parsed.config.dailyOddsCreditBudget === 'number') {
      cacheState.config.dailyOddsCreditBudget = parsed.config.dailyOddsCreditBudget;
    }
    if (typeof parsed.lastDaily6amDay === 'string') cacheState.lastDaily6amDay = parsed.lastDaily6amDay;
    if (typeof parsed.lastResearchDay === 'string') cacheState.lastResearchDay = parsed.lastResearchDay;
    if (typeof parsed.lastShadowSettleDay === 'string') cacheState.lastShadowSettleDay = parsed.lastShadowSettleDay;
    if (parsed.postGameDone) cacheState.postGameDone = parsed.postGameDone;
    pruneOldEntries();
  } catch {
    // ignore corrupt temp cache
  }
}

function teamDayHasDefensiveStats(doc: TeamDayDoc | null | undefined): boolean {
  if (!doc || !doc.gamelogs || !doc.roster?.length) return false;
  const values = Object.values(doc.gamelogs);
  if (!values.length) return false;
  const sample = values.find((logs) => Array.isArray(logs) && logs.length > 0);
  if (!sample || !sample.length) return false;
  return sample.slice(0, 5).some((g) => g && typeof g.BLK === 'number' && typeof g.STL === 'number');
}

function pruneOldEntries(): void {
  const cutoff = Date.now() - 36 * 60 * 60 * 1000;
  for (const [k, v] of Object.entries(cacheState.teamDay)) {
    if (!v || v.updatedAt < cutoff || !teamDayHasDefensiveStats(v)) delete cacheState.teamDay[k];
  }
  for (const [k, v] of Object.entries(cacheState.games)) {
    if (!v || v.updatedAt < cutoff) delete cacheState.games[k];
  }
  for (const [k, v] of Object.entries(cacheState.oddsBookmakers)) {
    if (!v || v.updatedAt < cutoff) delete cacheState.oddsBookmakers[k];
  }
  const watchCutoff = Date.now() - 72 * 60 * 60 * 1000;
  for (const [k, v] of Object.entries(cacheState.watchedGames)) {
    if (!v || v.updatedAt < watchCutoff) delete cacheState.watchedGames[k];
  }
  const metricKeys = Object.keys(cacheState.metrics).sort();
  if (metricKeys.length > 14) {
    for (const oldKey of metricKeys.slice(0, metricKeys.length - 14)) {
      delete cacheState.metrics[oldKey];
    }
  }
  const snapMetricKeys = Object.keys(cacheState.snapshotMetrics).sort();
  if (snapMetricKeys.length > 14) {
    for (const oldKey of snapMetricKeys.slice(0, snapMetricKeys.length - 14)) {
      delete cacheState.snapshotMetrics[oldKey];
    }
  }
}

function scheduleSaveCache(): void {
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    try {
      pruneOldEntries();
      fs.writeFileSync(CACHE_FILE, JSON.stringify(cacheState), 'utf8');
    } catch {
      // ignore disk write errors
    }
  }, 1500);
}

function ensureDayMetric(day = auDay()): DailyApiMetrics {
  if (!cacheState.metrics[day]) {
    cacheState.metrics[day] = { espnLive: 0, espnCached: 0, oddsLive: 0, oddsCached: 0 };
  }
  return cacheState.metrics[day];
}

function ensureSnapshotMetric(day = auDay()): DailySnapshotMetrics {
  if (!cacheState.snapshotMetrics[day]) {
    cacheState.snapshotMetrics[day] = { closingSnapshots: 0, closingCreditsUsed: 0, skippedBudget: 0 };
  }
  return cacheState.snapshotMetrics[day];
}

function recordEspnLive(count = 1): void {
  ensureDayMetric().espnLive += count;
  scheduleSaveCache();
}

function recordEspnCached(count = 1): void {
  ensureDayMetric().espnCached += count;
  scheduleSaveCache();
}

function recordOddsLive(count = 1): void {
  ensureDayMetric().oddsLive += count;
  scheduleSaveCache();
}

function recordOddsCached(count = 1): void {
  ensureDayMetric().oddsCached += count;
  scheduleSaveCache();
}

async function fetchJson<T>(url: string, kind: 'espn' | 'odds'): Promise<T> {
  if (kind === 'espn') recordEspnLive(1);
  else recordOddsLive(1);
  const res = await fetch(url, {
    headers: { 'User-Agent': 'LegPickerCache/1.0' },
  });
  if (!res.ok) {
    throw new Error(`${res.status} upstream error`);
  }
  return (await res.json()) as T;
}

async function runPool<T>(items: T[], fn: (item: T) => Promise<void>, concurrency = 6): Promise<void> {
  let idx = 0;
  await Promise.all(
    Array.from({ length: Math.min(concurrency, Math.max(1, items.length)) }, async () => {
      while (idx < items.length) {
        const current = idx++;
        await fn(items[current]);
      }
    })
  );
}

// Validation helpers
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const TEAM_ID_RE = /^\d{1,6}$/;
const EVENT_ID_RE = /^\d{1,20}$/;
const TEAM_NAME_RE = /^[a-zA-Z0-9 .'\-]{2,60}$/;

function isValidDay(v: unknown): v is string {
  return typeof v === 'string' && DAY_RE.test(v);
}

function isValidTeamId(v: unknown): v is string {
  return typeof v === 'string' && TEAM_ID_RE.test(v);
}

function isValidEid(v: unknown): v is string {
  return typeof v === 'string' && EVENT_ID_RE.test(v);
}

interface AuthedRequest extends Request {
  uid?: string;
  email?: string;
  emailVerified?: boolean;
  idToken?: string;
}

const rateLimitBuckets = new Map<string, number[]>();

function createRateLimiter(bucket: string, maxRequests: number, windowMs: number) {
  return (req: AuthedRequest, res: Response, next: NextFunction): void => {
    const key = `${bucket}:${req.uid || req.ip || 'anon'}`;
    const now = Date.now();
    const cutoff = now - windowMs;
    const prev = rateLimitBuckets.get(key) || [];
    const recent = prev.filter((ts) => ts > cutoff);
    if (recent.length >= maxRequests) {
      rateLimitBuckets.set(key, recent);
      res.setHeader('Retry-After', String(Math.max(1, Math.ceil(windowMs / 1000))));
      res.status(429).json({ error: 'Too many requests — please wait a moment and try again.' });
      return;
    }
    recent.push(now);
    rateLimitBuckets.set(key, recent);
    if (rateLimitBuckets.size > 2000) {
      for (const [k, list] of rateLimitBuckets.entries()) {
        if (!list.length || list[list.length - 1] <= cutoff) {
          rateLimitBuckets.delete(k);
        }
      }
    }
    next();
  };
}

async function requireAuth(req: AuthedRequest, res: Response, next: NextFunction): Promise<void> {
  const header = req.headers.authorization || '';
  const match = header.match(/^Bearer\s+(.+)$/i);
  if (!match) {
    res.status(401).json({ error: 'Authentication required' });
    return;
  }
  const token = match[1].trim();
  if (!token || token.length > 8192) {
    res.status(401).json({ error: 'Invalid token' });
    return;
  }
  try {
    const decoded = await getAuth().verifyIdToken(token);
    req.uid = decoded.uid;
    req.email = typeof decoded.email === 'string' ? decoded.email.trim().toLowerCase() : '';
    req.emailVerified = decoded.email_verified === true;
    req.idToken = token;
    if (!req.emailVerified) {
      res.status(403).json({ error: 'Verified email required' });
      return;
    }
    next();
  } catch {
    res.status(401).json({ error: 'Invalid or expired auth token' });
  }
}

// Upstream parsers
interface RawScoreboard {
  events?: Array<{
    id: string;
    date: string;
    shortName: string;
    status?: { type?: { completed?: boolean; state?: string } };
    competitions?: Array<{
      competitors?: Array<{
        team: { id: string; abbreviation: string; displayName: string };
      }>;
    }>;
  }>;
}

async function fetchGamesForDayServer(day: string, forceRefresh = false): Promise<{ events: GameEvent[]; cached: boolean; updatedAt: number }> {
  const existing = cacheState.games[day];
  const today = auDay();
  const ttl = day >= today ? GAMES_TODAY_TTL_MS : GAMES_PAST_TTL_MS;
  if (!forceRefresh && existing && Date.now() - existing.updatedAt < ttl) {
    recordEspnCached(2);
    return { events: existing.events, cached: true, updatedAt: existing.updatedAt };
  }

  const prev = new Date(new Date(`${day}T12:00:00Z`).getTime() - 864e5).toISOString().slice(0, 10);
  const res = await Promise.all(
    [prev, day].map((d) =>
      fetchJson<RawScoreboard>(`${ESPN_BASE}/scoreboard?dates=${d.replace(/-/g, '')}`, 'espn')
    )
  );
  const seen = new Set<string>();
  const events: GameEvent[] = res
    .flatMap((r) => r.events || [])
    .filter((e) => {
      if (seen.has(e.id)) return false;
      seen.add(e.id);
      return auDay(new Date(e.date)) === day;
    })
    .sort((a, b) => new Date(a.date).getTime() - new Date(b.date).getTime())
    .map((e) => ({
      id: String(e.id),
      shortName: String(e.shortName || ''),
      date: String(e.date || ''),
      completed: Boolean(e.status?.type?.completed),
      live: e.status?.type?.state === 'in',
      teams: (e.competitions?.[0]?.competitors || []).map((c) => ({
        id: String(c.team.id),
        abbr: String(c.team.abbreviation || ''),
        name: String(c.team.displayName || ''),
        players: [],
      })),
    }));

  const updatedAt = Date.now();
  cacheState.games[day] = { events, updatedAt };
  scheduleSaveCache();
  return { events, cached: false, updatedAt };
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

interface RawInjuriesResponse {
  injuries?: Array<{ injuries?: RawInjuryEntry[] }>;
}

function extractAthleteId(athlete?: RawInjuryEntry['athlete']): string {
  if (!athlete) return '';
  if (athlete.id != null && String(athlete.id).trim()) return String(athlete.id).trim();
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

async function fetchInjuriesServer(eid?: string): Promise<{ entries: Array<[string, string]>; cached: boolean; updatedAt: number }> {
  const key = eid || 'league';
  const hit = injuryCache.get(key);
  if (hit && Date.now() - hit.updatedAt < INJURY_TTL_MS) {
    recordEspnCached(eid ? 2 : 1);
    return { entries: hit.entries, cached: true, updatedAt: hit.updatedAt };
  }

  const inj = new Map<string, string>();
  const [leagueRes, summaryRes] = await Promise.allSettled([
    fetchJson<RawInjuriesResponse>(`${ESPN_BASE}/injuries`, 'espn'),
    eid ? fetchJson<RawInjuriesResponse>(`${ESPN_BASE}/summary?event=${eid}`, 'espn') : Promise.resolve(null),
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

  const entries = Array.from(inj.entries());
  const updatedAt = Date.now();
  injuryCache.set(key, { entries, updatedAt });
  return { entries, cached: false, updatedAt };
}

interface RawGameLog {
  labels?: string[];
  events?: Record<
    string,
    {
      gameDate?: string;
      atVs?: string;
      opponent?: { id?: string | number; abbreviation?: string };
      team?: { id?: string | number; abbreviation?: string };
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

function parseGamelogServer(j: RawGameLog, maxCount = 25): SeasonGameEntry[] {
  const L = j.labels || [];
  const ix = (k: string) => L.indexOf(k);
  const pfIdx = ix('PF') >= 0 ? ix('PF') : ix('FOULS');
  const ev = j.events || {};
  const m: SeasonGameEntry[] = [];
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
        const entry: SeasonGameEntry = {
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
        if (meta?.team?.id != null) entry.teamId = String(meta.team.id);
        m.push(entry);
      })
    )
  );
  const sorted = m.sort((a, b) => b.d.localeCompare(a.d));
  return maxCount > 0 ? sorted.slice(0, maxCount) : sorted;
}

interface RawRosterResponse {
  team?: { id?: string | number; abbreviation?: string; displayName?: string };
  athletes?: Array<{
    id: string | number;
    displayName: string;
    injuries?: Array<{ status?: string }>;
  }>;
}

async function buildTeamDayFromEspn(day: string, teamId: string, abbrHint = '', nameHint = ''): Promise<TeamDayDoc> {
  const docId = `${day}_${teamId}`;
  const active = inFlightTeamDay.get(docId);
  if (active) return active;

  const job = (async (): Promise<TeamDayDoc> => {
    const r = await fetchJson<RawRosterResponse>(`${ESPN_BASE}/teams/${teamId}/roster`, 'espn');
    const roster: PlayerInfo[] = (r.athletes || [])
      .slice(0, 30)
      .map((a) => ({
        id: String(a.id),
        name: String(a.displayName || '').slice(0, 60),
        st: String(a.injuries?.find((x) => x?.status)?.status || '').slice(0, 40),
      }));

    const teamAbbr = String(r.team?.abbreviation || abbrHint || teamId).slice(0, 10);
    const gamelogs: Record<string, GameLogEntry[]> = {};
    const fullPlayers: Array<{ pid: string; name: string; logs: SeasonGameEntry[] }> = [];

    await runPool(
      roster,
      async (p) => {
        try {
          const raw = await fetchJson<RawGameLog>(`${ESPN_GAMELOG}${p.id}/gamelog`, 'espn');
          const full = parseGamelogServer(raw, 100);
          gamelogs[p.id] = full.slice(0, 25).map(({ teamId: _tid, ...rest }) => rest);
          fullPlayers.push({ pid: p.id, name: p.name, logs: full });
        } catch {
          // leave missing if player has no gamelog
        }
      },
      6
    );

    const doc: TeamDayDoc = {
      docId,
      teamId,
      day,
      abbr: teamAbbr,
      name: String(r.team?.displayName || nameHint || abbrHint || teamId).slice(0, 60),
      roster,
      gamelogs,
      updatedAt: Date.now(),
    };
    cacheState.teamDay[docId] = doc;
    cacheState.seasonLogs[teamId] = {
      teamId,
      abbr: teamAbbr,
      updatedAt: Date.now(),
      players: fullPlayers,
    };
    scheduleSaveCache();
    return doc;
  })();

  inFlightTeamDay.set(docId, job);
  try {
    return await job;
  } finally {
    inFlightTeamDay.delete(docId);
  }
}

async function getTeamDayServer(
  day: string,
  teamId: string,
  options: { forceRefresh?: boolean; abbr?: string; name?: string } = {}
): Promise<{ doc: TeamDayDoc; cached: boolean }> {
  const docId = `${day}_${teamId}`;
  const existing = cacheState.teamDay[docId];
  if (
    !options.forceRefresh &&
    existing &&
    teamDayHasDefensiveStats(existing) &&
    Date.now() - existing.updatedAt < TEAM_DAY_TTL_MS
  ) {
    recordEspnCached(1 + existing.roster.length);
    return { doc: existing, cached: true };
  }
  const doc = await buildTeamDayFromEspn(day, teamId, options.abbr, options.name);
  return { doc, cached: false };
}

interface RawScheduleResponse {
  team?: { abbreviation?: string };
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

async function getScheduleServer(teamId: string, forceRefresh = false): Promise<{ doc: ScheduleDoc; cached: boolean }> {
  const existing = cacheState.schedules[teamId];
  if (!forceRefresh && existing && Date.now() - existing.updatedAt < SCHEDULE_TTL_MS) {
    recordEspnCached(1);
    return { doc: existing, cached: true };
  }
  const raw = await fetchJson<RawScheduleResponse>(`${ESPN_BASE}/teams/${teamId}/schedule`, 'espn');
  const events: ScheduleEvent[] = (raw.events || []).slice(0, 150).map((e) => {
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
  const doc: ScheduleDoc = {
    teamId,
    abbr: String(raw.team?.abbreviation || existing?.abbr || '').slice(0, 10),
    events,
    updatedAt: Date.now(),
  };
  cacheState.schedules[teamId] = doc;
  scheduleSaveCache();
  return { doc, cached: false };
}

interface RawSummaryResponse {
  header?: {
    competitions?: Array<{
      status?: { type?: { completed?: boolean; state?: string; shortDetail?: string; detail?: string } };
      competitors?: Array<{ team?: { abbreviation?: string }; score?: string }>;
    }>;
  };
  boxscore?: {
    players?: Array<{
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
  pickcenter?: Array<{ spread?: number | string; details?: string }>;
}

function hasConfirmedBoxscoreStatsServer(bx: BoxScoreDoc | null | undefined): boolean {
  if (!bx || !bx.done || !bx.m) return false;
  const entries = Object.values(bx.m);
  if (entries.length < 8) return false;
  const activeCount = entries.filter((p) => p && !p.dnp && (p.MIN ?? 0) > 0).length;
  return activeCount >= 6;
}

async function getBoxscoreServer(eid: string): Promise<{ doc: BoxScoreDoc; cached: boolean; spread: number | null; fav: string }> {
  const existing = cacheState.boxscores[eid];
  if (existing && hasConfirmedBoxscoreStatsServer(existing) && existing.margin != null) {
    recordEspnCached(1);
    return { doc: existing, cached: true, spread: null, fav: '' };
  }
  if (existing && !existing.done && Date.now() - existing.updatedAt < LIVE_BOXSCORE_TTL_MS) {
    recordEspnCached(1);
    return { doc: existing, cached: true, spread: null, fav: '' };
  }

  const j = await fetchJson<RawSummaryResponse>(`${ESPN_BASE}/summary?event=${eid}`, 'espn');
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

  const pc = j.pickcenter?.[0];
  let spread: number | null = null;
  let fav = '';
  if (pc && pc.spread != null && !isNaN(+pc.spread)) {
    spread = Math.abs(+pc.spread);
    const match = String(pc.details || '').match(/^([A-Z]{2,4})\s/);
    fav = match ? match[1] : '';
  }

  const doc: BoxScoreDoc = {
    eid,
    done,
    state: String(t.state || '').slice(0, 20),
    detail: String(t.shortDetail || t.detail || '').slice(0, 60),
    score: score.slice(0, 60),
    margin,
    m,
    updatedAt: Date.now(),
  };
  cacheState.boxscores[eid] = doc;
  if (hasConfirmedBoxscoreStatsServer(doc)) {
    enrichShadowLogsFromBoxscore(eid, doc);
  }
  scheduleSaveCache();
  return { doc, cached: false, spread, fav };
}

interface RawTeamsList {
  sports?: Array<{
    leagues?: Array<{
      teams?: Array<{
        team?: { id?: string | number; abbreviation?: string; displayName?: string };
      }>;
    }>;
  }>;
}

async function fetchAllNbaTeams(): Promise<Array<{ id: string; abbr: string; name: string }>> {
  try {
    const res = await fetchJson<RawTeamsList>(`${ESPN_BASE}/teams?limit=40`, 'espn');
    const teams = res.sports?.[0]?.leagues?.[0]?.teams || [];
    const parsed = teams
      .map((entry) => entry.team)
      .filter((t): t is NonNullable<typeof t> => Boolean(t?.id))
      .map((t) => ({
        id: String(t.id),
        abbr: String(t.abbreviation || ''),
        name: String(t.displayName || ''),
      }));
    if (parsed.length >= 28) return parsed;
  } catch {
    // fallback to team IDs 1..30 below
  }
  return Array.from({ length: 30 }, (_, i) => ({
    id: String(i + 1),
    abbr: '',
    name: '',
  }));
}

async function refreshAll30Teams(day = auDay()): Promise<{ teamsUpdated: number; errors: number }> {
  if (refresh30InFlight) return refresh30InFlight;
  refresh30InFlight = (async () => {
    const teams = await fetchAllNbaTeams();
    let teamsUpdated = 0;
    let errors = 0;
    await runPool(
      teams,
      async (tm) => {
        try {
          await buildTeamDayFromEspn(day, tm.id, tm.abbr, tm.name);
          await getScheduleServer(tm.id, true);
          teamsUpdated++;
        } catch {
          errors++;
        }
      },
      2
    );
    cacheState.lastDaily6amDay = day;
    scheduleSaveCache();
    void runDailyBacktestJob(true).catch((err) =>
      console.error('[backtest] background job error:', (err as Error)?.message || err)
    );
    return { teamsUpdated, errors };
  })();

  try {
    return await refresh30InFlight;
  } finally {
    refresh30InFlight = null;
  }
}

async function ensureAllTeamsSeasonLogs(day = auDay()): Promise<void> {
  const teams = await fetchAllNbaTeams();
  const missing = teams.filter((t) => !cacheState.seasonLogs[t.id] || !cacheState.schedules[t.id]);
  if (!missing.length) return;
  await runPool(
    missing,
    async (tm) => {
      try {
        if (!cacheState.seasonLogs[tm.id]) {
          await buildTeamDayFromEspn(day, tm.id, tm.abbr, tm.name);
        }
        if (!cacheState.schedules[tm.id]) {
          await getScheduleServer(tm.id, false);
        }
      } catch {
        // continue with remaining teams
      }
    },
    4
  );
}

function collectSeasonPlayersForBacktest(): SeasonPlayerRecord[] {
  const byPid = new Map<string, SeasonPlayerRecord>();

  for (const teamCache of Object.values(cacheState.seasonLogs)) {
    for (const p of teamCache.players || []) {
      byPid.set(p.pid, {
        pid: p.pid,
        name: p.name,
        teamId: teamCache.teamId,
        teamAbbr: teamCache.abbr,
        logs: p.logs,
      });
    }
  }

  // Merge any newer teamDay entries if a team wasn't yet in seasonLogs
  for (const td of Object.values(cacheState.teamDay)) {
    const nameMap = new Map((td.roster || []).map((p) => [p.id, p.name]));
    for (const [pid, logs] of Object.entries(td.gamelogs || {})) {
      if (byPid.has(pid)) continue;
      byPid.set(pid, {
        pid,
        name: nameMap.get(pid) || pid,
        teamId: td.teamId,
        teamAbbr: td.abbr,
        logs,
      });
    }
  }

  return Array.from(byPid.values());
}

function refreshResearchPricesOnly(): void {
  if (!cacheState.researchDoc) return;
  const shadowArr = Object.values(cacheState.shadowLogs);
  cacheState.researchDoc = aggregateBacktestResults(cacheState.researchCandidates, shadowArr, {
    todayDay: cacheState.researchDoc.day || auDay(),
    teamsCovered: cacheState.researchDoc.teamsCovered,
    durationMs: cacheState.researchDoc.durationMs,
  });
  scheduleSaveCache();
}

async function runDailyBacktestJob(skipFetchIfEmpty = false): Promise<ResearchAggregateDoc> {
  if (researchInFlight) return researchInFlight;
  researchInFlight = (async () => {
    const today = auDay();
    if (!skipFetchIfEmpty && Object.keys(cacheState.seasonLogs).length < 28) {
      await ensureAllTeamsSeasonLogs(today);
    }
    const players = collectSeasonPlayersForBacktest();
    const shadowArr = Object.values(cacheState.shadowLogs);
    const { candidates, doc } = runSeasonBacktest(players, cacheState.schedules, cacheState.boxscores, {
      todayDay: today,
      shadowLogs: shadowArr,
    });
    cacheState.researchCandidates = candidates;
    cacheState.researchDoc = doc;
    cacheState.lastResearchDay = today;
    scheduleSaveCache();
    return doc;
  })();

  try {
    return await researchInFlight;
  } finally {
    researchInFlight = null;
  }
}

async function pollFinishedGamesForPostRefresh(): Promise<void> {
  const today = auDay();
  const yesterday = auDay(new Date(Date.now() - 864e5));
  for (const d of [yesterday, today]) {
    try {
      const { events } = await fetchGamesForDayServer(d);
      for (const ev of events) {
        if (!ev.completed) continue;
        if (cacheState.postGameDone[ev.id] || postGameTimers.has(ev.id)) continue;

        const gameStartMs = new Date(ev.date).getTime();
        const estEndMs = Number.isFinite(gameStartMs) ? gameStartMs + 2.5 * 3600 * 1000 : Date.now();
        const targetRunAt = Math.max(Date.now() + 5000, Math.min(Date.now() + POST_GAME_DELAY_MS, estEndMs + POST_GAME_DELAY_MS));
        const delayMs = targetRunAt - Date.now();

        const timer = setTimeout(() => {
          postGameTimers.delete(ev.id);
          void (async () => {
            try {
              await getBoxscoreServer(ev.id);
              const refreshDay = auDay();
              for (const tm of ev.teams) {
                await buildTeamDayFromEspn(refreshDay, tm.id, tm.abbr, tm.name);
                await getScheduleServer(tm.id, true);
              }
              cacheState.postGameDone[ev.id] = Date.now();
              scheduleSaveCache();
            } catch {
              // allow retry on next poll if upstream failed
            }
          })();
        }, delayMs);

        postGameTimers.set(ev.id, timer);
      }
    } catch {
      // ignore background poll failures
    }
  }
  await settleOverdueShadowLogsServer();
}

const ALLOWED_ODDS_MARKETS = [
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

type AllowedOddsMarket = (typeof ALLOWED_ODDS_MARKETS)[number];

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

const STAT_TO_MARKET: Record<StatKey, AllowedOddsMarket> = {
  PTS: 'player_points_alternate',
  AST: 'player_assists_alternate',
  REB: 'player_rebounds_alternate',
  '3PM': 'player_threes_alternate',
  BLK: 'player_blocks_alternate',
  STL: 'player_steals_alternate',
};

function cleanServerPrice(v: unknown): number | null {
  if (typeof v !== 'number' || !Number.isFinite(v) || v <= 0) return null;
  return v;
}

const ALLOWED_STAT_KEYS = new Set<StatKey>(['PTS', 'AST', 'REB', '3PM', 'BLK', 'STL']);
const ALLOWED_MISS_REASONS = new Set<ShadowLegLog['missReason']>([
  'low_minutes',
  'blowout',
  'foul_trouble',
  'close_miss',
  'just_missed',
]);

function sanitizeNumArray(arr: unknown, maxLen: number): number[] {
  if (!Array.isArray(arr)) return [];
  return arr
    .slice(0, maxLen)
    .map((v) => Number(v))
    .filter((v) => Number.isFinite(v));
}

function normalizeServerBookmakerId(s?: string | null): string {
  return String(s || '')
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '')
    .trim();
}

function serverBookmakersMatch(
  logBookTitle?: string | null,
  logBookKey?: string | null,
  snapBookTitle?: string | null,
  snapBookKey?: string | null
): boolean {
  const a1 = normalizeServerBookmakerId(logBookKey) || normalizeServerBookmakerId(logBookTitle);
  const a2 = normalizeServerBookmakerId(logBookTitle);
  const b1 = normalizeServerBookmakerId(snapBookKey) || normalizeServerBookmakerId(snapBookTitle);
  const b2 = normalizeServerBookmakerId(snapBookTitle);
  if (!a1 && !a2) return false;
  if (!b1 && !b2) return false;
  return (
    (Boolean(a1) && (a1 === b1 || a1 === b2)) ||
    (Boolean(a2) && (a2 === b1 || a2 === b2))
  );
}

function cleanServerProb(v: unknown): number | null {
  if (typeof v !== 'number' || !Number.isFinite(v) || v <= 0 || v >= 1) return null;
  return v;
}

function sanitizeServerShadowLog(raw: ShadowLegLog): ShadowLegLog {
  const odds = cleanServerPrice(raw.odds);
  const priceAtBuild = cleanServerPrice(raw.priceAtBuild) ?? undefined;
  const closingPrice = cleanServerPrice(raw.closingPrice) ?? undefined;
  const buildPrice = priceAtBuild ?? odds ?? null;
  const modelProb = cleanServerProb(raw.modelProb);

  let offered = typeof raw.offered === 'boolean' ? raw.offered : undefined;
  if (odds != null || priceAtBuild != null || closingPrice != null) {
    offered = true;
  }
  const stat: StatKey = ALLOWED_STAT_KEYS.has(raw.stat) ? raw.stat : 'PTS';
  const resVal: boolean | 'void' | null | undefined =
    raw.res === true || raw.res === false || raw.res === 'void' || raw.res === null
      ? raw.res
      : undefined;
  const missReason =
    raw.missReason && ALLOWED_MISS_REASONS.has(raw.missReason) ? raw.missReason : undefined;

  const implied = buildPrice != null && buildPrice > 1 ? 1 / buildPrice : null;
  const closingImplied =
    closingPrice != null && closingPrice > 1 ? 1 / closingPrice : null;

  // Enforce zero outcome leakage: Edge exists ONLY when pre-match modelProb and build implied exist.
  let edge: number | null = null;
  let legacyLeakedEdgeCleared = Boolean(raw.legacyLeakedEdgeCleared);
  if (modelProb != null) {
    edge = implied != null ? Math.round((modelProb - implied) * 100000) / 100000 : null;
  } else if (typeof raw.edge === 'number' && Number.isFinite(raw.edge)) {
    legacyLeakedEdgeCleared = true;
  }

  let clv: number | null = null;
  let clvProbDiff: number | null = null;
  if (
    buildPrice != null &&
    buildPrice > 1 &&
    closingPrice != null &&
    closingPrice > 1 &&
    raw.closingMatchType !== 'bookmaker_mismatch'
  ) {
    clv = Math.round((buildPrice / closingPrice - 1) * 100000) / 100000;
    clvProbDiff =
      implied != null && closingImplied != null
        ? Math.round((closingImplied - implied) * 100000) / 100000
        : null;
  }

  const createdAt =
    Number.isFinite(Number(raw.createdAt)) && Number(raw.createdAt) > 0
      ? Math.min(Date.now() + 86_400_000, Number(raw.createdAt))
      : Date.now();

  return {
    id: String(raw.id || '').slice(0, 120),
    pid: String(raw.pid || '').slice(0, 40),
    name: String(raw.name || '').slice(0, 80),
    team: String(raw.team || '').slice(0, 16),
    stat,
    line: Number.isFinite(Number(raw.line)) ? Math.max(0, Number(raw.line)) : 0,
    odds,
    offered,
    priceAtBuild,
    closingPrice,
    bookmaker: typeof raw.bookmaker === 'string' ? raw.bookmaker.slice(0, 40) : undefined,
    bookmakerKey: typeof raw.bookmakerKey === 'string' ? raw.bookmakerKey.slice(0, 40) : null,
    buildMarketLine:
      typeof raw.buildMarketLine === 'number' && Number.isFinite(raw.buildMarketLine)
        ? raw.buildMarketLine
        : null,
    pricingSource: raw.pricingSource ?? null,
    implied,
    closingImplied,
    modelProb,
    edge,
    clv,
    clvProbDiff,
    streak: Number.isFinite(Number(raw.streak)) ? Math.max(0, Math.round(Number(raw.streak))) : 0,
    last5: sanitizeNumArray(raw.last5, 10),
    last10: sanitizeNumArray(raw.last10, 15),
    withoutValues: sanitizeNumArray(raw.withoutValues, 15),
    avgMin5: Number.isFinite(Number(raw.avgMin5)) ? Number(raw.avgMin5) : 0,
    spread: typeof raw.spread === 'number' && Number.isFinite(raw.spread) ? raw.spread : null,
    b2b: Boolean(raw.b2b),
    oppDef: typeof raw.oppDef === 'number' && Number.isFinite(raw.oppDef) ? raw.oppDef : null,
    outPlayers: Array.isArray(raw.outPlayers)
      ? raw.outPlayers.slice(0, 15).map((p) => String(p || '').slice(0, 60))
      : [],
    hoursToTip: Number.isFinite(Number(raw.hoursToTip)) ? Number(raw.hoursToTip) : 0,
    avgDivLine: Number.isFinite(Number(raw.avgDivLine)) ? Number(raw.avgDivLine) : 0,
    game: String(raw.game || '').slice(0, 80),
    eid: String(raw.eid || '').slice(0, 40),
    start: String(raw.start || '').slice(0, 40),
    res: resVal,
    act: typeof raw.act === 'number' && Number.isFinite(raw.act) ? raw.act : null,
    settled: Boolean(raw.settled),
    statsConfirmed: Boolean(raw.statsConfirmed),
    settledAt:
      typeof raw.settledAt === 'number' && Number.isFinite(raw.settledAt) ? raw.settledAt : null,
    missReason,
    actMin: typeof raw.actMin === 'number' && Number.isFinite(raw.actMin) ? raw.actMin : undefined,
    fouls: typeof raw.fouls === 'number' && Number.isFinite(raw.fouls) ? raw.fouls : undefined,
    gameMargin:
      typeof raw.gameMargin === 'number' && Number.isFinite(raw.gameMargin)
        ? raw.gameMargin
        : undefined,
    createdAt,
    selectionTs:
      typeof raw.selectionTs === 'number' && Number.isFinite(raw.selectionTs)
        ? raw.selectionTs
        : createdAt,
    marketLookupTs:
      typeof raw.marketLookupTs === 'number' && Number.isFinite(raw.marketLookupTs)
        ? raw.marketLookupTs
        : null,
    marketChecked: Boolean(
      raw.marketChecked || raw.marketLookupTs != null || offered !== undefined || buildPrice != null
    ),
    oddsStatus: raw.oddsStatus,
    eligible: typeof raw.eligible === 'boolean' ? raw.eligible : null,
    exclusionReason:
      typeof raw.exclusionReason === 'string' ? raw.exclusionReason.slice(0, 160) : null,
    ...(typeof raw.multiNonSelectionReason === 'string' && raw.multiNonSelectionReason.trim()
      ? { multiNonSelectionReason: raw.multiNonSelectionReason.trim().slice(0, 160) }
      : {}),
    ...(typeof raw.alreadyBet === 'boolean' ? { alreadyBet: raw.alreadyBet } : {}),
    ...(typeof raw.placementExclusionReason === 'string' && raw.placementExclusionReason.trim()
      ? { placementExclusionReason: raw.placementExclusionReason.trim().slice(0, 160) }
      : {}),
    includedInMulti: typeof raw.includedInMulti === 'boolean' ? raw.includedInMulti : null,
    suggestedMultiId:
      typeof raw.suggestedMultiId === 'string' ? raw.suggestedMultiId.slice(0, 80) : null,
    placed: typeof raw.placed === 'boolean' ? raw.placed : null,
    placedBetId:
      typeof raw.placedBetId === 'number' && Number.isFinite(raw.placedBetId)
        ? raw.placedBetId
        : null,
    closingCapturedAt:
      typeof raw.closingCapturedAt === 'number' && Number.isFinite(raw.closingCapturedAt)
        ? raw.closingCapturedAt
        : null,
    closingBookmaker:
      typeof raw.closingBookmaker === 'string' ? raw.closingBookmaker.slice(0, 40) : null,
    closingMarketLine:
      typeof raw.closingMarketLine === 'number' && Number.isFinite(raw.closingMarketLine)
        ? raw.closingMarketLine
        : null,
    closingMatchType: raw.closingMatchType ?? null,
    closingStatusReason:
      typeof raw.closingStatusReason === 'string' && raw.closingStatusReason.trim()
        ? raw.closingStatusReason.slice(0, 200)
        : null,
    schemaVersion: raw.schemaVersion ?? (modelProb != null ? 2 : 1),
    legacyLeakedEdgeCleared: legacyLeakedEdgeCleared || undefined,
  };
}

function normalizePlayerNameServer(s: string): string {
  return String(s || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/-/g, ' ')
    .replace(/[^a-z ]/g, '')
    .replace(/\s+/g, ' ')
    .replace(/ (jr|sr|ii|iii|iv)$/, '')
    .trim();
}

function parseRequestedMarkets(raw: unknown): AllowedOddsMarket[] {
  if (typeof raw !== 'string' || !raw.trim()) {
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

function mergeBookmakerMarkets(
  existing: CachedBookmaker[],
  incoming: CachedBookmaker[],
  updatedMarkets: string[]
): CachedBookmaker[] {
  const updatedSet = new Set(updatedMarkets);
  const byKey = new Map<string, CachedBookmaker>();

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

function extractSnapshotLines(bookmakers: CachedBookmaker[]): OddsSnapshotLine[] {
  const deduped = new Map<string, OddsSnapshotLine>();
  for (const bk of bookmakers) {
    for (const m of bk.markets || []) {
      const stat = MARKET_TO_STAT[m.key];
      if (!stat) continue;
      for (const o of m.outcomes || []) {
        if (!/^over$/i.test(String(o.name || '').trim()) || !o.description || !(o.price > 0)) continue;
        const rawPt = Number(o.point);
        if (!Number.isFinite(rawPt) || rawPt < 0) continue;
        const halfRounded = Math.round(rawPt * 2) / 2;
        const pt = Math.abs(rawPt - halfRounded) < 1e-4 ? halfRounded : rawPt;
        const isExact = Math.abs(pt - Math.round(pt)) < 1e-4;
        const line = isExact ? Math.round(pt) : Math.ceil(pt);
        if (line <= 0) continue;
        const normPlayer = normalizePlayerNameServer(o.description);
        // Key includes rawPoint so both exact (7) and half-lower (6.5) lines are preserved accurately
        const key = `${bk.key}|${normPlayer}|${stat}|${line}|${pt}`;
        if (!deduped.has(key)) {
          deduped.set(key, {
            bkKey: bk.key,
            bkTitle: bk.title || bk.key,
            player: o.description,
            normPlayer,
            stat,
            line,
            rawPoint: pt,
            lineMatchType: isExact ? 'exact' : 'half_lower',
            price: o.price,
          });
        }
      }
    }
  }
  return Array.from(deduped.values());
}

function isConfirmedPlacedBetServer(leg: ShadowLegLog): boolean {
  return (
    leg.placed === true ||
    (typeof leg.placedBetId === 'number' && Number.isFinite(leg.placedBetId) && leg.placedBetId > 0)
  );
}

function closingLegPriorityTierServer(leg: ShadowLegLog): number {
  if (isConfirmedPlacedBetServer(leg)) return 0;
  if (leg.eligible !== false) return 1;
  return 2;
}

function rankLegsForClosingGame(eid: string): ShadowLegLog[] {
  const gameLogs = Object.values(cacheState.shadowLogs).filter((l) => l.eid === eid);
  if (!gameLogs.length) return [];
  return [...gameLogs].sort((a, b) => {
    const tierDiff = closingLegPriorityTierServer(a) - closingLegPriorityTierServer(b);
    if (tierDiff !== 0) return tierDiff;
    const pa = cleanServerPrice(a.priceAtBuild) ?? cleanServerPrice(a.odds);
    const pb = cleanServerPrice(b.priceAtBuild) ?? cleanServerPrice(b.odds);
    const bandDiff = priceBandOrder(pa) - priceBandOrder(pb);
    if (bandDiff !== 0) return bandDiff;
    const ca = a.avgDivLine ?? (a.line > 0 && a.last5?.length ? a.last5.reduce((s, v) => s + v, 0) / a.last5.length / a.line : 0);
    const cb = b.avgDivLine ?? (b.line > 0 && b.last5?.length ? b.last5.reduce((s, v) => s + v, 0) / b.last5.length / b.line : 0);
    if (Math.abs(cb - ca) > 1e-6) return cb - ca;
    return (b.streak || 0) - (a.streak || 0);
  });
}

function selectTop3RankedLegsForGame(eid: string): ShadowLegLog[] {
  return rankLegsForClosingGame(eid).slice(0, 3);
}

function markServerEventClosingMissing(eid: string, reason: string): boolean {
  if (!isValidEid(eid)) return false;
  const cleanReason = String(reason || 'Pre-tip closing snapshot unavailable').slice(0, 200);
  cacheState.closingFailureReasons[eid] = cleanReason;
  const reasonKeys = Object.keys(cacheState.closingFailureReasons);
  if (reasonKeys.length > 200) {
    for (const k of reasonKeys.slice(0, reasonKeys.length - 200)) {
      delete cacheState.closingFailureReasons[k];
    }
  }
  let updated = false;
  for (const [id, log] of Object.entries(cacheState.shadowLogs)) {
    if (log.eid !== eid) continue;
    if (cleanServerPrice(log.closingPrice) != null) continue;
    if (log.closingMatchType && log.closingStatusReason === cleanReason) continue;
    cacheState.shadowLogs[id] = sanitizeServerShadowLog({
      ...log,
      closingMatchType: log.closingMatchType ?? 'snapshot_missing',
      closingStatusReason: log.closingStatusReason || cleanReason,
    });
    updated = true;
  }
  if (updated) {
    refreshResearchPricesOnly();
  }
  scheduleSaveCache();
  return updated;
}

function enrichShadowLogsFromClosingCapture(
  eid: string,
  capture: OddsSnapshotCapture,
  checkedMarkets?: string[]
): void {
  if (capture.kind !== 'closing') return;
  const checkedStatSet = new Set<StatKey>(
    (checkedMarkets || capture.markets || [])
      .map((m) => MARKET_TO_STAT[m])
      .filter((s): s is StatKey => Boolean(s))
  );

  let updated = false;
  for (const [id, log] of Object.entries(cacheState.shadowLogs)) {
    if (log.eid !== eid) continue;
    // Never overwrite an already captured valid closing price
    if (
      cleanServerPrice(log.closingPrice) != null &&
      log.closingCapturedAt != null &&
      log.closingMatchType !== 'bookmaker_mismatch'
    ) {
      continue;
    }

    const normName = normalizePlayerNameServer(log.name);

    const playerStatMatches = (capture.lines || []).filter((line) => {
      if (!(line.price > 0) || line.stat !== log.stat || line.normPlayer !== normName) return false;
      if (log.buildMarketLine != null && line.rawPoint != null) {
        return Math.abs(line.rawPoint - log.buildMarketLine) < 1e-4;
      }
      return line.line === log.line;
    });

    if (!playerStatMatches.length) {
      if (checkedStatSet.has(log.stat)) {
        const next: ShadowLegLog = { ...log };
        let touched = false;
        if (
          next.offered !== true &&
          !cleanServerPrice(next.priceAtBuild) &&
          !cleanServerPrice(next.odds) &&
          !cleanServerPrice(next.closingPrice)
        ) {
          next.offered = false;
          next.oddsStatus = 'not_offered';
          touched = true;
        }
        if (
          (!next.closingMatchType || next.closingMatchType === 'snapshot_missing') &&
          !cleanServerPrice(next.closingPrice)
        ) {
          next.closingMatchType = 'unavailable';
          next.closingStatusReason = 'Closing snapshot captured; player/line not offered';
          touched = true;
        }
        if (touched) {
          cacheState.shadowLogs[id] = sanitizeServerShadowLog(next);
          updated = true;
        }
      }
      continue;
    }

    const hasExplicitBook = Boolean(log.bookmaker || log.bookmakerKey);
    let chosen: OddsSnapshotLine | undefined;
    if (hasExplicitBook) {
      chosen = playerStatMatches.find((line) =>
        serverBookmakersMatch(log.bookmaker, log.bookmakerKey, line.bkTitle, line.bkKey)
      );
      if (!chosen) {
        const mismatchReason = `Bookmaker '${log.bookmaker || log.bookmakerKey}' had no closing quote for this market/line (other bookmakers not substituted)`;
        // Strictly refuse to silently substitute another bookmaker
        if (
          log.closingMatchType !== 'bookmaker_mismatch' ||
          log.closingPrice != null ||
          log.closingStatusReason !== mismatchReason
        ) {
          cacheState.shadowLogs[id] = sanitizeServerShadowLog({
            ...log,
            closingPrice: null,
            closingImplied: null,
            clv: null,
            clvProbDiff: null,
            closingBookmaker: null,
            closingMatchType: 'bookmaker_mismatch',
            closingStatusReason: mismatchReason,
          });
          updated = true;
        }
        continue;
      }
    } else {
      chosen =
        playerStatMatches.find(
          (line) => /sportsbet/i.test(line.bkKey) || /sportsbet/i.test(line.bkTitle)
        ) || playerStatMatches[0];
    }

    if (!chosen || !(chosen.price > 0)) continue;
    const isHalfLower =
      chosen.lineMatchType === 'half_lower' ||
      (chosen.rawPoint != null && Math.abs(chosen.rawPoint - (log.line - 0.5)) < 1e-4);

    // Note: sanitizeServerShadowLog handles implied, closingImplied, clv, clvProbDiff and never fabricates edge
    cacheState.shadowLogs[id] = sanitizeServerShadowLog({
      ...log,
      offered: true,
      closingPrice: chosen.price,
      closingCapturedAt: log.closingCapturedAt ?? capture.ts,
      closingBookmaker: chosen.bkTitle || chosen.bkKey || log.bookmaker || null,
      closingMarketLine: chosen.rawPoint ?? chosen.line,
      closingMatchType: isHalfLower ? 'half_lower_same_book' : 'exact_same_book',
      closingStatusReason: null,
    });
    updated = true;
  }
  if (updated) {
    refreshResearchPricesOnly();
  }
}

function enrichShadowLogsFromBoxscore(eid: string, bx: BoxScoreDoc): void {
  if (!hasConfirmedBoxscoreStatsServer(bx)) return;
  const closingCap = cacheState.oddsSnapshots[eid]?.captures?.find((c) => c.kind === 'closing');
  if (closingCap) {
    enrichShadowLogsFromClosingCapture(eid, closingCap, closingCap.markets);
  }
  let updated = false;
  const now = Date.now();
  for (const [id, log] of Object.entries(cacheState.shadowLogs)) {
    if (log.eid !== eid) continue;
    const missingClosePatch =
      !cleanServerPrice(log.closingPrice) && !log.closingMatchType
        ? {
            closingMatchType: 'snapshot_missing' as const,
            closingStatusReason:
              cacheState.closingFailureReasons[eid] ||
              'Game settled before a pre-tip closing snapshot was captured',
          }
        : null;

    const alreadyConfirmed =
      log.settled && log.statsConfirmed && log.res != null && (log.res !== false || Boolean(log.missReason));
    if (alreadyConfirmed) {
      if (missingClosePatch) {
        cacheState.shadowLogs[id] = sanitizeServerShadowLog({
          ...log,
          ...missingClosePatch,
        });
        updated = true;
      }
      continue;
    }

    const a = bx.m[log.pid];
    if (a == null || a.dnp) {
      cacheState.shadowLogs[id] = sanitizeServerShadowLog({
        ...log,
        ...(missingClosePatch || {}),
        res: 'void',
        act: null,
        settled: true,
        statsConfirmed: true,
        settledAt: log.settledAt ?? now,
      });
      updated = true;
      continue;
    }

    const actual = a[log.stat];
    if (typeof actual !== 'number' || !Number.isFinite(actual)) {
      if (missingClosePatch) {
        cacheState.shadowLogs[id] = sanitizeServerShadowLog({
          ...log,
          ...missingClosePatch,
        });
        updated = true;
      }
      continue;
    }

    const hit = actual >= log.line;
    const next: ShadowLegLog = {
      ...log,
      ...(missingClosePatch || {}),
      act: actual,
      res: hit,
      settled: true,
      statsConfirmed: true,
      settledAt: log.settledAt ?? now,
    };
    if (!hit) {
      const rev = buildLegMissReview(actual, log.line, a, bx, log.avgMin5);
      next.missReason = rev.missReason;
      next.actMin = rev.actMin;
      next.fouls = rev.fouls;
      next.gameMargin = rev.gameMargin;
    } else {
      next.missReason = undefined;
      next.actMin = a.MIN;
      next.fouls = a.PF;
      next.gameMargin = bx.margin;
    }
    cacheState.shadowLogs[id] = sanitizeServerShadowLog(next);
    updated = true;
  }
  if (updated) {
    refreshResearchPricesOnly();
  }
}

async function settleOverdueShadowLogsServer(targetEids?: string[], minAgeHours = 4): Promise<number> {
  if (overdueSettleInFlight) return 0;
  overdueSettleInFlight = true;
  let settledEidsCount = 0;
  try {
    const now = Date.now();
    const minAgeMs = minAgeHours * 3600 * 1000;
    const targetSet = targetEids ? new Set(targetEids) : null;
    const overdueEids = new Set<string>();

    for (const log of Object.values(cacheState.shadowLogs)) {
      if (!log.eid || !isValidEid(log.eid)) continue;
      if (targetSet && !targetSet.has(log.eid)) continue;
      if (log.settled && log.res != null) continue;
      const startMs = log.start ? Date.parse(log.start) : NaN;
      const refTime = Number.isFinite(startMs) ? startMs : log.createdAt || 0;
      if (refTime > 0 && now - refTime >= minAgeMs) {
        overdueEids.add(log.eid);
      }
    }

    for (const eid of Array.from(overdueEids).slice(0, 30)) {
      try {
        const cachedBx = cacheState.boxscores[eid];
        if (cachedBx && hasConfirmedBoxscoreStatsServer(cachedBx)) {
          enrichShadowLogsFromBoxscore(eid, cachedBx);
          settledEidsCount++;
        } else {
          const { doc } = await getBoxscoreServer(eid);
          if (hasConfirmedBoxscoreStatsServer(doc)) {
            settledEidsCount++;
          }
        }
      } catch {
        // retry on next scheduled pass
      }
    }

    if (settledEidsCount > 0) {
      scheduleSaveCache();
    }
  } finally {
    overdueSettleInFlight = false;
  }
  return settledEidsCount;
}

function recordOddsSnapshot(
  eid: string,
  bookmakers: CachedBookmaker[],
  kind: 'manual' | 'closing',
  meta?: {
    game?: string;
    start?: string;
    top3Legs?: ShadowLegLog[];
    markets?: AllowedOddsMarket[];
    creditsUsed?: number;
  }
): OddsSnapshotCapture | null {
  if (!isValidEid(eid)) return null;
  // Keep all extracted lines for the paid markets so every shadow leg in this game can receive closing prices (0 extra credits)
  const lines = bookmakers.length ? extractSnapshotLines(bookmakers) : [];
  if (kind === 'manual' && !lines.length) return null;

  const now = Date.now();
  const doc: OddsSnapshotDoc = cacheState.oddsSnapshots[eid] || {
    eid,
    game: meta?.game,
    start: meta?.start,
    captures: [],
    updatedAt: now,
  };
  if (meta?.game && !doc.game) doc.game = meta.game;
  if (meta?.start && !doc.start) doc.start = meta.start;

  const last = doc.captures[doc.captures.length - 1];
  if (kind === 'closing' && doc.closingCapturedAt) {
    return null;
  }
  // Avoid redundant identical manual snapshots within 90s
  if (kind === 'manual' && last && last.kind === 'manual' && now - last.ts < 90 * 1000 && last.lines.length === lines.length) {
    return null;
  }

  const capture: OddsSnapshotCapture = {
    ts: now,
    kind,
    lines,
    creditsUsed: meta?.creditsUsed,
    markets: meta?.markets,
    topLegsCount: meta?.top3Legs?.length,
  };
  doc.captures.push(capture);
  if (doc.captures.length > 20) {
    // Keep first capture, any closing capture, and latest 18 captures
    const closing = doc.captures.find((c) => c.kind === 'closing');
    const tail = doc.captures.slice(-18);
    doc.captures = closing && !tail.includes(closing) ? [closing, ...tail.slice(-17)] : tail;
  }
  if (kind === 'closing') {
    doc.closingCapturedAt = now;
    delete cacheState.closingFailureReasons[eid];
    enrichShadowLogsFromClosingCapture(eid, capture, meta?.markets);
  }
  doc.updatedAt = now;
  cacheState.oddsSnapshots[eid] = doc;
  scheduleSaveCache();
  return capture;
}

export function parseConfiguredOddsKeys(): { byPrincipal: Map<string, string>; fallbackKeys: string[] } {
  const byPrincipal = new Map<string, string>();
  const fallbackKeysSet = new Set<string>();

  const rawFallback = (process.env.ODDS_API_KEY || '').trim();
  if (rawFallback) {
    for (const part of rawFallback.split(/[\s,;]+/)) {
      const trimmed = part.trim();
      if (trimmed && ODDS_API_KEY_RE.test(trimmed)) {
        fallbackKeysSet.add(trimmed);
      }
    }
  }

  const raw = (process.env.ODDS_API_KEYS || '').trim();
  if (raw) {
    if (raw.startsWith('[')) {
      try {
        const arr = JSON.parse(raw) as unknown[];
        for (const item of arr) {
          if (typeof item === 'string' && item.trim() && ODDS_API_KEY_RE.test(item.trim())) {
            fallbackKeysSet.add(item.trim());
          }
        }
      } catch {
        // fall through
      }
    } else if (raw.startsWith('{')) {
      try {
        const obj = JSON.parse(raw) as Record<string, unknown>;
        for (const [k, v] of Object.entries(obj)) {
          if (typeof v === 'string' && v.trim()) {
            const val = v.trim();
            if (ODDS_API_KEY_RE.test(val)) {
              byPrincipal.set(k.trim().toLowerCase(), val);
            }
          }
        }
      } catch {
        // fall through
      }
    }

    if (byPrincipal.size === 0 && !raw.startsWith('[')) {
      for (const part of raw.split(/[\n,;]+/)) {
        const trimmedPart = part.trim();
        if (!trimmedPart) continue;
        const idx = trimmedPart.indexOf('=');
        if (idx > 0) {
          const principal = trimmedPart.slice(0, idx).trim().toLowerCase();
          const key = trimmedPart.slice(idx + 1).trim();
          if (principal && key && ODDS_API_KEY_RE.test(key)) {
            byPrincipal.set(principal, key);
          }
        } else if (ODDS_API_KEY_RE.test(trimmedPart)) {
          fallbackKeysSet.add(trimmedPart);
        }
      }
    }
  }

  return { byPrincipal, fallbackKeys: Array.from(fallbackKeysSet) };
}

const ODDS_API_KEY_RE = /^[a-zA-Z0-9_\-]{16,128}$/;

function hashKeyId(apiKey: string): string {
  return crypto.createHash('sha256').update(apiKey).digest('hex').slice(0, 12);
}

interface ResolvedOddsKeyInfo {
  apiKey: string;
  keyId: string;
  keyScope: 'personal' | 'shared' | 'none';
  keyLast4: string | null;
  status: OddsKeyResolutionStatus;
  errorMessage?: string | null;
}

export async function resolveAllUserOddsKeys(
  req: Pick<AuthedRequest, 'uid' | 'email' | 'idToken'>,
  options: { skipFirestore?: boolean } = {}
): Promise<ResolvedOddsKeyInfo[]> {
  const candidates: ResolvedOddsKeyInfo[] = [];
  let personalLookupConfirmedEmpty = false;

  if (!options.skipFirestore && req.uid) {
    if (req.idToken && FIREBASE_PROJECT_ID && FIREBASE_DATABASE_ID) {
      try {
        const profile = await getUserProfileWithIdToken(
          FIREBASE_PROJECT_ID,
          FIREBASE_DATABASE_ID,
          req.uid,
          req.idToken
        );
        const rawUserKey =
          typeof profile?.data?.oddsApiKey === 'string' ? profile.data.oddsApiKey.trim() : '';
        if (rawUserKey) {
          if (ODDS_API_KEY_RE.test(rawUserKey)) {
            inMemoryPersonalOddsKeys.set(req.uid, rawUserKey);
            candidates.push({
              apiKey: rawUserKey,
              keyId: hashKeyId(rawUserKey),
              keyScope: 'personal',
              keyLast4: rawUserKey.slice(-4),
              status: 'ok',
              errorMessage: null,
            });
          } else {
            candidates.push({
              apiKey: '',
              keyId: 'none',
              keyScope: 'none',
              keyLast4: null,
              status: 'personal_key_missing',
              errorMessage: 'personal_key_missing: Saved personal Odds API key in profile has an invalid format',
            });
          }
        } else {
          inMemoryPersonalOddsKeys.delete(req.uid);
          personalLookupConfirmedEmpty = true;
        }
      } catch (err) {
        if (err instanceof FirestoreHttpError && (err.status === 401 || err.status === 403)) {
          candidates.push({
            apiKey: '',
            keyId: 'none',
            keyScope: 'none',
            keyLast4: null,
            status: 'delegated_auth_stale',
            errorMessage: 'delegated_auth_stale: Firebase auth token expired or rejected during Firestore key lookup',
          });
        }
      }
    } else {
      const cachedPersonal = inMemoryPersonalOddsKeys.get(req.uid) || '';
      if (cachedPersonal && ODDS_API_KEY_RE.test(cachedPersonal)) {
        candidates.push({
          apiKey: cachedPersonal,
          keyId: hashKeyId(cachedPersonal),
          keyScope: 'personal',
          keyLast4: cachedPersonal.slice(-4),
          status: 'ok',
          errorMessage: null,
        });
      }
    }
  }

  const { byPrincipal, fallbackKeys } = parseConfiguredOddsKeys();
  const email = (req.email || '').trim().toLowerCase();
  const uid = (req.uid || '').trim().toLowerCase();
  const personal = (email && byPrincipal.get(email)) || (uid && byPrincipal.get(uid)) || '';
  if (personal && ODDS_API_KEY_RE.test(personal)) {
    if (!candidates.some((c) => c.apiKey === personal)) {
      candidates.push({
        apiKey: personal,
        keyId: hashKeyId(personal),
        keyScope: 'personal',
        keyLast4: personal.slice(-4),
        status: 'ok',
        errorMessage: null,
      });
    }
  }

  for (const fbKey of fallbackKeys) {
    if (fbKey && ODDS_API_KEY_RE.test(fbKey)) {
      if (!candidates.some((c) => c.apiKey === fbKey)) {
        candidates.push({
          apiKey: fbKey,
          keyId: hashKeyId(fbKey),
          keyScope: 'shared',
          keyLast4: null,
          status: 'ok',
          errorMessage: null,
        });
      }
    }
  }

  if (candidates.length === 0) {
    candidates.push({
      apiKey: '',
      keyId: 'none',
      keyScope: 'none',
      keyLast4: null,
      status: 'personal_key_missing',
      errorMessage: 'personal_key_missing: No personal Odds API key saved and no shared server key configured',
    });
  }

  return candidates;
}

async function resolveUserOddsKey(
  req: Pick<AuthedRequest, 'uid' | 'email' | 'idToken'>,
  options: { skipFirestore?: boolean } = {}
): Promise<ResolvedOddsKeyInfo> {
  const all = await resolveAllUserOddsKeys(req, options);
  return all[0] || {
    apiKey: '',
    keyId: 'none',
    keyScope: 'none',
    keyLast4: null,
    status: 'personal_key_missing',
    errorMessage: 'personal_key_missing: No personal Odds API key saved and no shared server key configured',
  };
}

function recordApiRequestStat(day: string, ownerUid: string | undefined, success: boolean): void {
  if (!cacheState.apiRequestStats) cacheState.apiRequestStats = {};
  const byDay = (cacheState.apiRequestStats[day] ||= {});
  const globalEntry = (byDay['__global__'] ||= { success: 0, failed: 0 });
  if (success) globalEntry.success += 1;
  else globalEntry.failed += 1;
  if (ownerUid) {
    const userEntry = (byDay[ownerUid] ||= { success: 0, failed: 0 });
    if (success) userEntry.success += 1;
    else userEntry.failed += 1;
  }
}

function getQuotaForKey(
  keyId: string,
  keyScope: 'personal' | 'shared' | 'none',
  keyLast4: string | null = null,
  keyMeta?: { status?: OddsKeyResolutionStatus; errorMessage?: string | null }
): OddsQuotaInfo {
  const existing = keyId !== 'none' ? cacheState.oddsQuotaByKey[keyId] : undefined;
  const keyStatus: OddsKeyResolutionStatus =
    keyMeta?.status ?? (keyScope === 'none' ? 'personal_key_missing' : 'ok');
  const configuredLimit = resolveServerConfiguredMonthlyLimit();
  const monthlyLimit = existing?.monthlyLimit ?? configuredLimit ?? null;
  const lastCheckedAt = existing?.lastCheckedAt ?? (existing?.updatedAt ? existing.updatedAt : null);
  const lastSuccessAt = existing?.lastSuccessAt ?? null;
  return {
    remaining: existing?.remaining ?? null,
    used: existing?.used ?? null,
    lastCost: existing?.lastCost ?? null,
    monthlyLimit,
    updatedAt: existing?.updatedAt || 0,
    lastCheckedAt,
    lastSuccessAt,
    lastErrorCode: existing?.lastErrorCode ?? null,
    quotaCacheStatus: 'ok',
    keyScope,
    keyLast4: keyScope === 'personal' ? keyLast4 : null,
    keyStatus,
    keyError: keyMeta?.errorMessage ?? null,
  };
}

function normalizeTeamName(name: string): string {
  const lower = String(name || '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
  if (lower === 'la clippers') return 'los angeles clippers';
  return lower;
}

function findMatchingEidFromCache(normHome: string, normAway: string): { eid: string; game: string; start: string } | null {
  for (const dayEntry of Object.values(cacheState.games)) {
    for (const ev of dayEntry.events || []) {
      if (ev.teams.length < 2) continue;
      const t0 = normalizeTeamName(ev.teams[0].name);
      const t1 = normalizeTeamName(ev.teams[1].name);
      if ((t0 === normHome && t1 === normAway) || (t0 === normAway && t1 === normHome)) {
        return { eid: ev.id, game: ev.shortName, start: ev.date };
      }
    }
  }
  return null;
}

function writeServerQuotaGuarded(
  keyId: string,
  next: {
    remaining: number | null;
    used: number | null;
    lastCost: number | null;
    monthlyLimit: number | null;
    checkedAt: number;
    successAt: number | null;
    errorCode: string;
  }
): void {
  const prev = cacheState.oddsQuotaByKey[keyId];
  if (prev) {
    const prevChecked = prev.lastCheckedAt || prev.updatedAt || 0;
    if (next.checkedAt < prevChecked) return;
    if (
      next.checkedAt - prevChecked < 60_000 &&
      next.errorCode === '' &&
      ((next.used != null && prev.used != null && next.used < prev.used) ||
        (next.remaining != null && prev.remaining != null && next.remaining > prev.remaining))
    ) {
      return;
    }
  }
  cacheState.oddsQuotaByKey[keyId] = {
    remaining: next.remaining ?? prev?.remaining ?? null,
    used: next.used ?? prev?.used ?? null,
    lastCost: next.lastCost ?? prev?.lastCost ?? null,
    monthlyLimit: next.monthlyLimit ?? prev?.monthlyLimit ?? null,
    updatedAt: Math.max(prev?.updatedAt || 0, next.checkedAt),
    lastCheckedAt: Math.max(prev?.lastCheckedAt || 0, next.checkedAt),
    lastSuccessAt:
      Math.max(prev?.lastSuccessAt || 0, next.successAt || 0) > 0
        ? Math.max(prev?.lastSuccessAt || 0, next.successAt || 0)
        : null,
    lastErrorCode: next.errorCode || null,
    quotaCacheStatus: 'ok',
  };
  scheduleSaveCache();
}

async function fetchOddsApiJson<T>(
  url: string,
  fallbackCost: number,
  keyId: string,
  keyScope: 'personal' | 'shared',
  keyLast4: string | null = null,
  ownerUid?: string
): Promise<{ data: T; cost: number; quota: OddsQuotaInfo }> {
  const res = await fetch(url, {
    headers: { 'User-Agent': 'LegPickerCache/1.0' },
  });
  const nowMs = Date.now();

  const remRaw = res.headers.get('x-requests-remaining');
  const usedRaw = res.headers.get('x-requests-used');
  const lastRaw = res.headers.get('x-requests-last');

  const remNum = remRaw != null && remRaw !== '' ? Number(remRaw) : NaN;
  const usedNum = usedRaw != null && usedRaw !== '' ? Number(usedRaw) : NaN;
  const lastNum = lastRaw != null && lastRaw !== '' ? Number(lastRaw) : NaN;
  const actualCost = Number.isFinite(lastNum) ? lastNum : fallbackCost;
  const configuredLimit = resolveServerConfiguredMonthlyLimit(res.headers);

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

  writeServerQuotaGuarded(keyId, {
    remaining: outOfCredits ? 0 : Number.isFinite(remNum) ? remNum : null,
    used: Number.isFinite(usedNum) ? usedNum : null,
    lastCost: Number.isFinite(lastNum) || res.ok ? actualCost : null,
    monthlyLimit: configuredLimit,
    checkedAt: nowMs,
    successAt: res.ok ? nowMs : null,
    errorCode,
  });

  recordApiRequestStat(auDay(new Date(nowMs)), ownerUid, res.ok);
  if (actualCost > 0) {
    recordOddsLive(actualCost);
  }

  if (!res.ok) {
    if (outOfCredits) {
      throw new Error(
        keyScope === 'personal'
          ? 'Your personal Odds API monthly quota is exhausted (0 credits left). Type Sportsbet odds manually.'
          : 'Odds API monthly quota exhausted (0 credits left). Type Sportsbet odds manually.'
      );
    }
    if (invalidKey) {
      throw new Error(
        keyScope === 'personal'
          ? 'Your personal Odds API key was rejected by The Odds API. Update it in Settings.'
          : 'Configured Odds API key was rejected by The Odds API.'
      );
    }
    throw new Error(`${res.status} upstream error`);
  }

  return {
    data: (await res.json()) as T,
    cost: actualCost,
    quota: getQuotaForKey(keyId, keyScope, keyLast4),
  };
}

export async function fetchOddsServer(
  home: string,
  away: string,
  requestedMarkets: AllowedOddsMarket[],
  userPrincipal: Pick<AuthedRequest, 'uid' | 'email' | 'idToken'>,
  snapshotMeta?: {
    eid?: string;
    game?: string;
    start?: string;
    forceFresh?: boolean;
    kind?: 'manual' | 'closing';
    top3Legs?: ShadowLegLog[];
  }
): Promise<{
  bookmakers: CachedBookmaker[];
  cached: boolean;
  stale?: boolean;
  creditsUsed: number;
  creditsSaved: number;
  quota: OddsQuotaInfo;
  warning?: string;
  updatedAt: number;
  capture?: OddsSnapshotCapture | null;
}> {
  const allKeys = await resolveAllUserOddsKeys(userPrincipal);
  const activeKeys = allKeys.filter((k) => k.apiKey && k.keyScope !== 'none');

  if (activeKeys.length === 0) {
    const first = allKeys[0];
    throw new Error(first?.errorMessage || 'ODDS_API_KEY is not configured on the server');
  }

  const now = Date.now();
  const normHome = normalizeTeamName(home);
  const normAway = normalizeTeamName(away);
  const pairKey = [normHome, normAway].sort().join('|');
  const existing = cacheState.oddsBookmakers[pairKey];

  const resolvedMeta =
    snapshotMeta?.eid && isValidEid(snapshotMeta.eid)
      ? { eid: snapshotMeta.eid, game: snapshotMeta.game, start: snapshotMeta.start }
      : findMatchingEidFromCache(normHome, normAway);

  const missingMarkets = snapshotMeta?.forceFresh
    ? [...requestedMarkets]
    : requestedMarkets.filter((m) => !existing || now - (existing.marketUpdatedAt[m] || 0) >= ODDS_TTL_MS);
  const cachedMarketsCount = requestedMarkets.length - missingMarkets.length;

  // Always serve the 10-minute shared cache first even if keys are exhausted or unset
  if (missingMarkets.length === 0 && existing) {
    recordOddsCached(requestedMarkets.length);
    let capture: OddsSnapshotCapture | null = null;
    if (resolvedMeta?.eid) {
      capture = recordOddsSnapshot(
        resolvedMeta.eid,
        existing.bookmakers,
        snapshotMeta?.kind || 'manual',
        {
          game: resolvedMeta.game,
          start: resolvedMeta.start,
          top3Legs: snapshotMeta?.top3Legs,
          markets: requestedMarkets,
          creditsUsed: 0,
        }
      );
    }
    const primaryQuota = getQuotaForKey(activeKeys[0].keyId, activeKeys[0].keyScope, activeKeys[0].keyLast4);
    return {
      bookmakers: existing.bookmakers,
      cached: true,
      creditsUsed: 0,
      creditsSaved: requestedMarkets.length,
      quota: primaryQuota,
      updatedAt: existing.updatedAt,
      capture,
    };
  }

  let lastError: Error | null = null;
  let lastQuota: OddsQuotaInfo = getQuotaForKey(activeKeys[0].keyId, activeKeys[0].keyScope, activeKeys[0].keyLast4);

  for (let i = 0; i < activeKeys.length; i++) {
    const resolved = activeKeys[i];
    const userQuota = getQuotaForKey(resolved.keyId, resolved.keyScope, resolved.keyLast4, {
      status: resolved.status,
      errorMessage: resolved.errorMessage,
    });
    lastQuota = userQuota;

    if (userQuota.remaining !== null && userQuota.remaining < missingMarkets.length) {
      lastError = new Error(
        `Your Odds API monthly quota is exhausted (${userQuota.remaining} credits left; need ${missingMarkets.length}).`
      );
      continue; // try next key in pool
    }

    try {
      let events: OddsEventItem[];
      if (cacheState.oddsEvents && now - cacheState.oddsEvents.updatedAt < ODDS_TTL_MS) {
        events = cacheState.oddsEvents.events;
      } else {
        const eventsRes = await fetchOddsApiJson<OddsEventItem[]>(
          `${ODDS_API_BASE}/events?apiKey=${encodeURIComponent(resolved.apiKey)}`,
          0,
          resolved.keyId,
          resolved.keyScope as 'personal' | 'shared',
          resolved.keyLast4,
          userPrincipal.uid
        );
        events = eventsRes.data;
        cacheState.oddsEvents = { events, updatedAt: Date.now() };
        scheduleSaveCache();
      }

      const matched = events.find((e) => {
        const h = normalizeTeamName(e.home_team);
        const a = normalizeTeamName(e.away_team);
        return (h === normHome && a === normAway) || (h === normAway && a === normHome);
      });
      if (!matched) {
        throw new Error('this game is not in the odds feed yet');
      }

      const oddsRes = await fetchOddsApiJson<{ bookmakers?: CachedBookmaker[] }>(
        `${ODDS_API_BASE}/events/${encodeURIComponent(matched.id)}/odds?regions=au&markets=${missingMarkets.join(',')}&oddsFormat=decimal&apiKey=${encodeURIComponent(resolved.apiKey)}`,
        missingMarkets.length,
        resolved.keyId,
        resolved.keyScope as 'personal' | 'shared',
        resolved.keyLast4,
        userPrincipal.uid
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

      cacheState.oddsBookmakers[pairKey] = {
        bookmakers: mergedBookmakers,
        marketUpdatedAt: nextMarketTimes,
        updatedAt,
      };
      let capture: OddsSnapshotCapture | null = null;
      if (resolvedMeta?.eid) {
        capture = recordOddsSnapshot(
          resolvedMeta.eid,
          mergedBookmakers,
          snapshotMeta?.kind || 'manual',
          {
            game: resolvedMeta.game,
            start: resolvedMeta.start,
            top3Legs: snapshotMeta?.top3Legs,
            markets: requestedMarkets,
            creditsUsed: oddsRes.cost,
          }
        );
      }
      scheduleSaveCache();

      if (cachedMarketsCount > 0) {
        recordOddsCached(cachedMarketsCount);
      }

      return {
        bookmakers: mergedBookmakers,
        cached: false,
        creditsUsed: oddsRes.cost,
        creditsSaved: cachedMarketsCount,
        quota: oddsRes.quota,
        updatedAt,
        capture,
      };
    } catch (err) {
      lastError = err instanceof Error ? (err.message ? err : new Error(String(err))) : new Error('Odds API error');
      continue;
    }
  }

  if (existing && existing.bookmakers.length) {
    return {
      bookmakers: existing.bookmakers,
      cached: true,
      stale: true,
      creditsUsed: 0,
      creditsSaved: requestedMarkets.length,
      quota: lastQuota,
      warning: 'All configured Odds API keys have exhausted their quota or failed — showing earlier cached prices.',
      updatedAt: existing.updatedAt,
    };
  }

  throw lastError || new Error('All configured Odds API keys are exhausted or unavailable. Type Sportsbet odds manually.');
}

function findTeamsForEid(eid: string): { home: string; away: string; start?: string; game?: string } | null {
  for (const dayEntry of Object.values(cacheState.games)) {
    const ev = (dayEntry.events || []).find((e) => e.id === eid);
    if (ev && ev.teams.length >= 2) {
      return {
        home: ev.teams[0].name,
        away: ev.teams[1].name,
        start: ev.date,
        game: ev.shortName,
      };
    }
  }
  return null;
}

export function canTakeClosingSnapshotToday(neededCredits: number): { allowed: boolean; remainingToday: number } {
  const limit = Math.max(0, cacheState.config.dailyOddsCreditBudget);
  const usedToday = cacheState.snapshotMetrics[auDay()]?.closingCreditsUsed || 0;
  const remainingToday = Math.max(0, limit - usedToday);
  return {
    allowed: neededCredits <= remainingToday,
    remainingToday,
  };
}

async function pollClosingOddsSnapshots(): Promise<void> {
  if (closingPollInFlight) return;
  closingPollInFlight = true;
  let capturedCount = 0;
  let errorsCount = 0;
  try {
    const now = Date.now();
    const today = auDay();
    cacheState.lastClosingPollAt = now;
    for (const w of Object.values(cacheState.watchedGames)) {
      if (!(w.pendingBetsCount >= 1 || w.shadowLegsCount >= 1)) continue;
      if (cacheState.oddsSnapshots[w.eid]?.closingCapturedAt) continue;

      let resolvedTeams = (!w.home || !w.away) ? findTeamsForEid(w.eid) : null;
      if (!resolvedTeams && (!w.home || !w.away) && w.start && Number.isFinite(Date.parse(w.start))) {
        try {
          await fetchGamesForDayServer(auDay(new Date(w.start)));
          resolvedTeams = findTeamsForEid(w.eid);
        } catch {
          // ignore scoreboard lookup fallback failure
        }
      }
      const home = w.home || resolvedTeams?.home || '';
      const away = w.away || resolvedTeams?.away || '';
      const startStr = w.start || resolvedTeams?.start || '';
      if (!home || !away || !startStr) {
        const startMsFallback = startStr ? Date.parse(startStr) : NaN;
        if (Number.isFinite(startMsFallback) && startMsFallback < now) {
          markServerEventClosingMissing(
            w.eid,
            cacheState.closingFailureReasons[w.eid] || 'Skipped: team names or start time unavailable for closing lookup'
          );
        } else {
          cacheState.closingFailureReasons[w.eid] = 'Waiting: team names or tip-off time not yet resolved';
        }
        continue;
      }

      const startMs = Date.parse(startStr);
      if (!Number.isFinite(startMs)) continue;
      const msToTip = startMs - now;

      // Capture strictly before the event starts (within 20 minutes of scheduled tip-off).
      if (msToTip < 0) {
        markServerEventClosingMissing(
          w.eid,
          cacheState.closingFailureReasons[w.eid] ||
            'Event started before pre-tip closing snapshot was captured (server asleep or missed 20m pre-tip window)'
        );
        continue;
      }
      if (msToTip > 20 * 60 * 1000) continue;

      const gameShadowLegs = Object.values(cacheState.shadowLogs).filter((l) => l.eid === w.eid);
      const rankedLegs = rankLegsForClosingGame(w.eid);
      const top3 = rankedLegs.slice(0, 3);
      const allShadowMarkets = Array.from(
        new Set(rankedLegs.map((l) => STAT_TO_MARKET[l.stat]).filter((m): m is AllowedOddsMarket => Boolean(m)))
      );
      const top3Markets = Array.from(
        new Set(top3.map((l) => STAT_TO_MARKET[l.stat]).filter((m): m is AllowedOddsMarket => Boolean(m)))
      );
      const sanitizedWatched = Array.from(new Set(w.markets.filter((m): m is AllowedOddsMarket => (ALLOWED_ODDS_MARKETS as readonly string[]).includes(m))));

      // Request all game shadow markets when budgets permit; fall back to priority top3 or max affordable unique markets
      const fullMarkets = allShadowMarkets.length ? allShadowMarkets : sanitizedWatched.length ? sanitizedWatched : [...ALLOWED_ODDS_MARKETS];
      const tightMarkets = top3Markets.length ? top3Markets : fullMarkets;
      const dailyRemaining = canTakeClosingSnapshotToday(0).remainingToday;
      if (dailyRemaining <= 0) {
        const reason = `Skipped: daily closing credit budget reached (${cacheState.config.dailyOddsCreditBudget} credits/day)`;
        if (!skippedBudgetNoticeEids.has(`${today}_${w.eid}`)) {
          skippedBudgetNoticeEids.add(`${today}_${w.eid}`);
          ensureSnapshotMetric(today).skippedBudget += 1;
        }
        markServerEventClosingMissing(w.eid, reason);
        continue;
      }

      const keyOwner = await resolveUserOddsKey({ uid: w.ownerUid, email: w.ownerEmail });
      if (!keyOwner.apiKey || keyOwner.keyScope === 'none') {
        errorsCount++;
        cacheState.closingFailureReasons[w.eid] =
          keyOwner.errorMessage || 'personal_key_missing: no Odds API key configured in background poller memory';
        scheduleSaveCache();
        continue;
      }
      const quota = getQuotaForKey(keyOwner.keyId, keyOwner.keyScope, keyOwner.keyLast4, {
        status: keyOwner.status,
        errorMessage: keyOwner.errorMessage,
      });
      const monthlyCap = quota.remaining !== null && Number.isFinite(quota.remaining) ? Math.max(0, Math.floor(quota.remaining)) : null;
      const effectiveBudget = monthlyCap === null ? dailyRemaining : Math.min(dailyRemaining, monthlyCap);
      if (effectiveBudget <= 0) {
        if (monthlyCap === 0) {
          errorsCount++;
          cacheState.closingFailureReasons[w.eid] =
            `Skipped: Odds API monthly quota exhausted (0 credits left, need at least 1)`;
          scheduleSaveCache();
        } else {
          const reason = `Skipped: daily closing credit budget reached (${cacheState.config.dailyOddsCreditBudget} credits/day)`;
          if (!skippedBudgetNoticeEids.has(`${today}_${w.eid}`)) {
            skippedBudgetNoticeEids.add(`${today}_${w.eid}`);
            ensureSnapshotMetric(today).skippedBudget += 1;
          }
          markServerEventClosingMissing(w.eid, reason);
        }
        continue;
      }
      const markets =
        effectiveBudget >= fullMarkets.length
          ? fullMarkets
          : effectiveBudget >= tightMarkets.length
            ? tightMarkets
            : tightMarkets.slice(0, effectiveBudget);

      try {
        const resOdds = await fetchOddsServer(
          home,
          away,
          markets,
          { uid: w.ownerUid, email: w.ownerEmail },
          {
            eid: w.eid,
            game: w.game || resolvedTeams?.game,
            start: startStr,
            forceFresh: true,
            kind: 'closing',
            top3Legs: top3,
          }
        );
        capturedCount++;
        cacheState.lastClosingSuccessAt = Date.now();
        delete cacheState.closingFailureReasons[w.eid];
        const m = ensureSnapshotMetric(today);
        m.closingSnapshots += 1;
        m.closingCreditsUsed += resOdds.creditsUsed;
        const matchedKeys = new Set(
          (resOdds.capture?.lines || []).map((line) => `${line.normPlayer}|${line.stat}|${line.line}`)
        );
        const legsEvaluated = gameShadowLegs.length ? gameShadowLegs : top3;
        cacheState.closingCreditLogs.push({
          ts: Date.now(),
          eid: w.eid,
          game: w.game || resolvedTeams?.game || w.eid,
          creditsUsed: resOdds.creditsUsed,
          markets,
          topLegsCount: legsEvaluated.length,
          matchedLegsCount: legsEvaluated.filter((l) =>
            matchedKeys.has(`${normalizePlayerNameServer(l.name)}|${l.stat}|${l.line}`)
          ).length,
        });
        if (cacheState.closingCreditLogs.length > 50) {
          cacheState.closingCreditLogs = cacheState.closingCreditLogs.slice(-50);
        }
        scheduleSaveCache();
      } catch (err) {
        errorsCount++;
        cacheState.closingFailureReasons[w.eid] = `Capture error: ${((err as Error)?.message || 'Odds API request failed').slice(0, 120)}`;
        scheduleSaveCache();
      }
    }
    cacheState.lastClosingPollStatus =
      errorsCount > 0
        ? capturedCount > 0
          ? `partial:cap=${capturedCount}:err=${errorsCount}`
          : `error:err=${errorsCount}`
        : capturedCount > 0
          ? `ok:cap=${capturedCount}`
          : 'ok:idle';
    scheduleSaveCache();
  } finally {
    closingPollInFlight = false;
  }
}

function startSchedulers(): void {
  const safeRun = (label: string, fn: () => Promise<unknown>) => {
    void fn().catch((err) => {
      console.error(`[scheduler] ${label} error:`, (err as Error)?.message || err);
    });
  };
  const checkClock = () => {
    const { day, hour } = sydneyParts();
    if (cacheState.lastShadowSettleDay !== day) {
      cacheState.lastShadowSettleDay = day;
      safeRun('settleOverdueShadowLogsServer', () => settleOverdueShadowLogsServer());
    }
    if (hour >= 6 && cacheState.lastDaily6amDay !== day && !refresh30InFlight) {
      safeRun('refreshAll30Teams', () => refreshAll30Teams(day));
    } else if (
      cacheState.lastResearchDay !== day &&
      Object.keys(cacheState.seasonLogs).length >= 20 &&
      !researchInFlight
    ) {
      safeRun('runDailyBacktestJob', () => runDailyBacktestJob(true));
    }
  };
  setInterval(checkClock, 60 * 1000);
  setInterval(() => safeRun('pollClosingOddsSnapshots', () => pollClosingOddsSnapshots()), 60 * 1000);
  setInterval(() => safeRun('pollFinishedGamesForPostRefresh', () => pollFinishedGamesForPostRefresh()), 5 * 60 * 1000);
  setInterval(() => safeRun('settleOverdueShadowLogsServer', () => settleOverdueShadowLogsServer()), 60 * 60 * 1000);
  setTimeout(() => {
    checkClock();
    safeRun('pollFinishedGamesForPostRefresh', () => pollFinishedGamesForPostRefresh());
    safeRun('pollClosingOddsSnapshots', () => pollClosingOddsSnapshots());
    safeRun('settleOverdueShadowLogsServer', () => settleOverdueShadowLogsServer());
  }, 5000);
}

async function startServer(): Promise<void> {
  loadPersistedCache();
  startSchedulers();

  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 1);
  app.use((_req: Request, res: Response, next: NextFunction) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    next();
  });
  app.use('/api', (_req: Request, res: Response, next: NextFunction) => {
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Cache-Control', 'no-store');
    next();
  });
  app.use(express.json({ limit: '4mb' }));

  app.get('/api/health', (_req: Request, res: Response) => {
    res.json({ ok: true });
  });

  app.get('/api/push/public-key', (_req: Request, res: Response) => {
    const publicKey = String(process.env.VAPID_PUBLIC_KEY || process.env.VITE_VAPID_PUBLIC_KEY || '').trim();
    const configured = Boolean(publicKey && process.env.VAPID_PRIVATE_KEY);
    const cronConfigured = Boolean(configured && process.env.TOKEN_ENCRYPTION_KEY);
    res.json({ publicKey, configured, cronConfigured });
  });

  app.post('/api/push/register', requireAuth, (req: AuthedRequest, res: Response) => {
    const uid = req.uid;
    if (!uid) {
      res.status(401).json({ error: 'Authentication required' });
      return;
    }
    const body = (req.body && typeof req.body === 'object' ? req.body : {}) as {
      uid?: unknown;
      refreshToken?: unknown;
    };
    if (body.uid !== undefined && String(body.uid) !== uid) {
      res.status(403).json({ error: 'Authenticated UID mismatch' });
      return;
    }
    if (typeof body.refreshToken !== 'string' || !body.refreshToken.trim()) {
      res.status(400).json({ error: 'Valid Firebase refresh token is required' });
      return;
    }
    res.json({ ok: true, registered: true, previewOnly: true });
  });

  app.post('/api/push/unregister', requireAuth, (req: AuthedRequest, res: Response) => {
    const uid = req.uid;
    if (!uid) {
      res.status(401).json({ error: 'Authentication required' });
      return;
    }
    const body = (req.body && typeof req.body === 'object' ? req.body : {}) as {
      uid?: unknown;
    };
    if (body.uid !== undefined && String(body.uid) !== uid) {
      res.status(403).json({ error: 'Authenticated UID mismatch' });
      return;
    }
    res.json({ ok: true, unregistered: true, previewOnly: true });
  });

  app.post('/api/push/test', requireAuth, createRateLimiter('push-test', 12, 60_000), async (req: AuthedRequest, res: Response) => {
    const uid = req.uid;
    if (!uid) {
      res.status(401).json({ error: 'Authentication required' });
      return;
    }

    const publicKey = String(process.env.VAPID_PUBLIC_KEY || process.env.VITE_VAPID_PUBLIC_KEY || '').trim();
    const privateKey = String(process.env.VAPID_PRIVATE_KEY || '').trim();
    if (!publicKey || !privateKey) {
      res.status(500).json({ error: 'VAPID_PUBLIC_KEY and VAPID_PRIVATE_KEY are not configured on the server.' });
      return;
    }

    const authHeader = req.headers.authorization || '';
    const idToken = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
    const rawBody = (req.body && typeof req.body === 'object' ? req.body : {}) as {
      delaySeconds?: unknown;
      subscription?: TestSubscriptionInput;
    };
    const rawDelay = rawBody.delaySeconds;
    const delaySeconds =
      rawDelay === undefined || rawDelay === null || rawDelay === ''
        ? 10
        : Number.isFinite(Number(rawDelay))
          ? Math.max(0, Math.min(300, Math.round(Number(rawDelay))))
          : 10;

    const workerEnv: WorkerEnv = {
      ASSETS: {
        fetch: async () => new Response('Not found', { status: 404 }),
      },
      FIREBASE_PROJECT_ID: process.env.FIREBASE_PROJECT_ID || FIREBASE_PROJECT_ID,
      FIREBASE_DATABASE_ID: process.env.FIREBASE_DATABASE_ID || FIREBASE_DATABASE_ID,
      FIREBASE_WEB_API_KEY: process.env.FIREBASE_WEB_API_KEY,
      TOKEN_ENCRYPTION_KEY: process.env.TOKEN_ENCRYPTION_KEY,
      VAPID_PUBLIC_KEY: publicKey,
      VAPID_PRIVATE_KEY: privateKey,
      VAPID_SUBJECT: process.env.VAPID_SUBJECT || 'mailto:alerts@legpicker.app',
    };

    try {
      const subs = await resolveUserTestPushSubscriptions({
        env: workerEnv,
        uid,
        idToken,
        fallbackSub: rawBody.subscription,
      });

      if (!subs.length) {
        res.json({
          ok: true,
          scheduled: false,
          delaySeconds: 0,
          totalSubs: 0,
          sent: 0,
          failed: 0,
          removed: 0,
        });
        return;
      }

      if (delaySeconds > 0) {
        const existingTimer = pendingTestPushTimers.get(uid);
        if (existingTimer) clearTimeout(existingTimer);
        const scheduledFor = Date.now() + delaySeconds * 1000;
        const timer = setTimeout(() => {
          pendingTestPushTimers.delete(uid);
          void sendTestPushToSubscriptions({
            env: workerEnv,
            uid,
            subs,
            idToken,
            delaySeconds,
          }).catch((err) => {
            console.error('Delayed server test push failed:', err);
          });
        }, delaySeconds * 1000);
        pendingTestPushTimers.set(uid, timer);
        res.json({
          ok: true,
          scheduled: true,
          delaySeconds,
          scheduledFor,
          totalSubs: subs.length,
          sent: 0,
          failed: 0,
        });
        return;
      }

      const result = await sendTestPushToSubscriptions({
        env: workerEnv,
        uid,
        subs,
        idToken,
        delaySeconds: 0,
      });
      res.json({
        ok: true,
        scheduled: false,
        delaySeconds: 0,
        ...result,
      });
    } catch {
      res.status(500).json({ error: 'Push test failed' });
    }
  });

  app.post('/api/push/send', requireAuth, createRateLimiter('push-send', 60, 60_000), async (req: AuthedRequest, res: Response) => {
    const uid = req.uid;
    if (!uid) {
      res.status(401).json({ error: 'Authentication required' });
      return;
    }

    const publicKey = String(process.env.VAPID_PUBLIC_KEY || process.env.VITE_VAPID_PUBLIC_KEY || '').trim();
    const privateKey = String(process.env.VAPID_PRIVATE_KEY || '').trim();
    if (!publicKey || !privateKey) {
      res.status(500).json({ error: 'VAPID_PUBLIC_KEY and VAPID_PRIVATE_KEY are not configured on the server.' });
      return;
    }

    const rawBody = (req.body && typeof req.body === 'object' ? req.body : {}) as {
      type?: unknown;
      title?: unknown;
      body?: unknown;
      url?: unknown;
      tag?: unknown;
      dedupeKey?: unknown;
      betId?: unknown;
      pid?: unknown;
      eid?: unknown;
      renotify?: unknown;
      ttlSeconds?: unknown;
      subscription?: TestSubscriptionInput;
    };

    const allowedTypes = new Set<PushMessagePayload['type']>([
      'target',
      'all_hit',
      'unavailable',
      'won',
      'lost',
      'void',
      'weekly_review',
      'test',
    ]);
    const rawType = String(rawBody.type || '') as PushMessagePayload['type'];
    if (!allowedTypes.has(rawType)) {
      res.status(400).json({ error: 'Invalid notification type' });
      return;
    }
    const title = typeof rawBody.title === 'string' ? rawBody.title.trim().slice(0, 120) : '';
    const messageBody = typeof rawBody.body === 'string' ? rawBody.body.trim().slice(0, 300) : '';
    if (!title || !messageBody) {
      res.status(400).json({ error: 'Notification title and body are required' });
      return;
    }

    const dedupeKey =
      typeof rawBody.dedupeKey === 'string' ? rawBody.dedupeKey.trim().slice(0, 160) : '';
    const now = Date.now();
    if (dedupeKey) {
      const fullKey = `${uid}|${dedupeKey}`;
      const prevTs = inMemoryPushDedupe.get(fullKey);
      if (prevTs && now - prevTs <= 14 * 86_400_000) {
        res.json({ ok: true, deduped: true, sent: 0, failed: 0, removed: 0, totalSubs: 0 });
        return;
      }
      inMemoryPushDedupe.set(fullKey, now);
    }

    const workerEnv: WorkerEnv = {
      ASSETS: {
        fetch: async () => new Response('Not found', { status: 404 }),
      },
      FIREBASE_PROJECT_ID: process.env.FIREBASE_PROJECT_ID || FIREBASE_PROJECT_ID,
      FIREBASE_DATABASE_ID: process.env.FIREBASE_DATABASE_ID || FIREBASE_DATABASE_ID,
      FIREBASE_WEB_API_KEY: process.env.FIREBASE_WEB_API_KEY,
      TOKEN_ENCRYPTION_KEY: process.env.TOKEN_ENCRYPTION_KEY,
      VAPID_PUBLIC_KEY: publicKey,
      VAPID_PRIVATE_KEY: privateKey,
      VAPID_SUBJECT: process.env.VAPID_SUBJECT || 'mailto:alerts@legpicker.app',
    };

    try {
      const subs = await resolveUserTestPushSubscriptions({
        env: workerEnv,
        uid,
        idToken: req.idToken,
        fallbackSub: rawBody.subscription,
      });
      if (!subs.length) {
        res.json({ ok: true, deduped: false, sent: 0, failed: 0, removed: 0, totalSubs: 0 });
        return;
      }

      const rawUrl = typeof rawBody.url === 'string' ? rawBody.url.trim() : '';
      const safeUrl =
        rawUrl.startsWith('/') && !rawUrl.startsWith('//')
          ? rawUrl.slice(0, 200)
          : rawType === 'weekly_review'
            ? '/?tab=home&type=weekly_review'
            : '/?tab=bets';

      const betIdNum = Number(rawBody.betId);
      const ttlRaw = Number(rawBody.ttlSeconds);
      const ttlSeconds =
        Number.isFinite(ttlRaw) && ttlRaw >= 60 ? Math.min(86400, Math.round(ttlRaw)) : 3600;

      const payload: PushMessagePayload = {
        title,
        body: messageBody,
        icon: '/pwa-192x192.png',
        badge: '/pwa-192x192.png',
        tag:
          typeof rawBody.tag === 'string' && rawBody.tag.trim()
            ? rawBody.tag.trim().slice(0, 120)
            : `${rawType}-${uid}-${now}`,
        url: safeUrl,
        betId: Number.isFinite(betIdNum) && betIdNum > 0 ? betIdNum : undefined,
        pid: typeof rawBody.pid === 'string' && rawBody.pid.trim() ? rawBody.pid.trim().slice(0, 40) : undefined,
        eid: typeof rawBody.eid === 'string' && rawBody.eid.trim() ? rawBody.eid.trim().slice(0, 40) : undefined,
        type: rawType,
        renotify: typeof rawBody.renotify === 'boolean' ? rawBody.renotify : undefined,
      };

      const result = await sendCustomPushToSubscriptions({
        env: workerEnv,
        uid,
        subs,
        payload,
        ttlSeconds,
        idToken: req.idToken,
      });
      res.json({ ok: true, deduped: false, ...result });
    } catch {
      res.status(500).json({ error: 'Push dispatch failed' });
    }
  });

  app.get('/api/metrics/api-calls', requireAuth, async (req: AuthedRequest, res: Response) => {
    const today = auDay();
    const nowMs = Date.now();
    ensureDayMetric(today);
    const snapToday = ensureSnapshotMetric(today);
    const resolved = await resolveUserOddsKey(req);
    const isAdmin = isAdminEmail(req.email, process.env.ADMIN_EMAILS, req.emailVerified === true);
    const closingUsedToday = snapToday.closingCreditsUsed || 0;
    const limit = Math.max(0, cacheState.config.dailyOddsCreditBudget);

    const activeWatched = Object.values(cacheState.watchedGames).filter((w) => {
      if (!(w.pendingBetsCount >= 1 || w.shadowLegsCount >= 1)) return false;
      return isAdmin || w.ownerUid === req.uid;
    });

    const diag: ClosingWatchedDiagnostics = {
      totalWatched: activeWatched.length,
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

    const failureReasons: Array<{
      eid: string;
      game: string;
      start?: string;
      status: string;
      errorCode?: string;
      reason: string;
    }> = [];
    let inWindowCount = 0;
    const watchedEids = new Set<string>();

    for (const w of activeWatched) {
      watchedEids.add(w.eid);
      const capturedAt = cacheState.oddsSnapshots[w.eid]?.closingCapturedAt || 0;
      const startMs = w.start ? Date.parse(w.start) : NaN;
      const validStartMs = Number.isFinite(startMs) && startMs > 0 ? startMs : 0;
      const firstWatchedMs = w.firstWatchedAt || 0;

      if (capturedAt > 0) {
        diag.captured++;
        continue;
      }
      if (firstWatchedMs > 0 && validStartMs > 0 && firstWatchedMs > validStartMs) {
        diag.startedBeforeFirstWatched++;
        continue;
      }

      const msToTip = validStartMs > 0 ? validStartMs - nowMs : null;
      if (msToTip != null && msToTip >= 0 && msToTip <= 20 * 60 * 1000) {
        inWindowCount++;
      }

      const reason = cacheState.closingFailureReasons[w.eid] || '';
      const errorCode = reason.startsWith('delegated_auth_stale:')
        ? 'delegated_auth_stale'
        : reason.startsWith('firestore_key_lookup_failed:')
          ? 'firestore_key_lookup_failed'
          : reason.startsWith('personal_key_missing:')
            ? 'personal_key_missing'
            : /monthly quota exhausted/i.test(reason)
              ? 'monthly_quota_exhausted'
              : reason.startsWith('Capture error:') || reason.startsWith('Skipped:')
                ? 'error'
                : 'snapshot_missing';

      if (errorCode === 'monthly_quota_exhausted') {
        diag.monthlyQuotaExhausted++;
        diag.terminalFailure++;
      } else if (errorCode === 'delegated_auth_stale') {
        diag.delegatedAuthStale++;
        diag.terminalFailure++;
      } else if (errorCode === 'firestore_key_lookup_failed') {
        diag.firestoreKeyLookupFailed++;
        diag.terminalFailure++;
      } else if (reason && (errorCode === 'personal_key_missing' || errorCode === 'error')) {
        diag.otherApiErrors++;
        diag.terminalFailure++;
      } else if (msToTip != null && msToTip < 0) {
        diag.passedWindowMissing++;
        diag.terminalFailure++;
      } else {
        diag.awaitingWindow++;
        if (msToTip != null && msToTip >= 0 && msToTip <= 20 * 60 * 1000) {
          diag.inWindowNow++;
        } else {
          diag.awaitingFutureWindow++;
        }
      }

      if ((reason || (msToTip != null && msToTip < 0)) && failureReasons.length < 15) {
        failureReasons.push({
          eid: w.eid,
          game: w.game || w.eid,
          start: w.start || undefined,
          status: msToTip != null && msToTip < 0 ? 'snapshot_missing' : 'error',
          errorCode,
          reason: reason || 'Passed closing window without snapshot',
        });
      }
    }
    diag.inScopeTotal = Math.max(0, diag.totalWatched - diag.startedBeforeFirstWatched);

    const dayReqStats = cacheState.apiRequestStats?.[today]?.[isAdmin ? '__global__' : req.uid || '__global__'];
    const globalCaptured = Object.values(cacheState.oddsSnapshots).filter((s) => Boolean(s.closingCapturedAt)).length;
    const scopedRecentLogs = (isAdmin
      ? cacheState.closingCreditLogs
      : cacheState.closingCreditLogs.filter((entry) => watchedEids.has(entry.eid))
    )
      .slice(-15)
      .reverse();

    res.json({
      today,
      days: cacheState.metrics,
      isAdmin,
      oddsQuota: getQuotaForKey(resolved.keyId, resolved.keyScope, resolved.keyLast4, {
        status: resolved.status,
        errorMessage: resolved.errorMessage,
      }),
      dailyOddsBudget: {
        limit,
        usedToday: closingUsedToday,
        remainingToday: Math.max(0, limit - closingUsedToday),
        closingSnapshotsToday: snapToday.closingSnapshots,
        closingCreditsUsedToday: closingUsedToday,
        skippedBudgetToday: snapToday.skippedBudget,
        closingCapturedCount: isAdmin ? globalCaptured : diag.captured,
        watchedGamesCount: activeWatched.length,
        inWindowCount,
        awaitingFutureWindowCount: diag.awaitingFutureWindow,
        terminalFailureCount: diag.terminalFailure,
        failedCount: diag.terminalFailure,
        apiRequestsSuccessToday: dayReqStats?.success ?? 0,
        apiRequestsFailedToday: dayReqStats?.failed ?? 0,
        lastPollAt: cacheState.lastClosingPollAt || null,
        lastSuccessAt: cacheState.lastClosingSuccessAt || null,
        lastPollStatus: cacheState.lastClosingPollStatus || null,
        delegatedAuthConfigured: Boolean(req.uid && inMemoryPersonalOddsKeys.has(req.uid)),
        delegatedAuthStale: resolved.status === 'delegated_auth_stale',
        delegatedAuthHealth:
          resolved.status === 'delegated_auth_stale'
            ? 'stale'
            : req.uid && inMemoryPersonalOddsKeys.has(req.uid)
              ? 'healthy'
              : 'not_saved',
        delegatedAuthError: resolved.errorMessage || null,
        closingDiagnostics: diag,
        failureReasons,
        recentClosingLogs: scopedRecentLogs,
      },
      scheduler: {
        lastDaily6amDay: cacheState.lastDaily6amDay || null,
        lastResearchDay: cacheState.lastResearchDay || null,
        scheduledPostGameCount: postGameTimers.size,
        completedPostGameCount: Object.keys(cacheState.postGameDone).length,
        teamDayCachedCount: Object.keys(cacheState.teamDay).length,
        schedulesCachedCount: Object.keys(cacheState.schedules).length,
        boxscoresCachedCount: Object.values(cacheState.boxscores).filter((b) => b.done).length,
      },
    });
  });

  app.post('/api/live/odds/budget', requireAuth, (req: AuthedRequest, res: Response) => {
    if (!isAdminEmail(req.email, process.env.ADMIN_EMAILS, req.emailVerified === true)) {
      res.status(403).json({ error: 'Admin access required' });
      return;
    }
    const rawLimit = Number((req.body as { limit?: unknown } | undefined)?.limit);
    if (!Number.isFinite(rawLimit) || rawLimit < 0 || rawLimit > 200) {
      res.status(400).json({ error: 'Budget must be between 0 and 200 credits/day' });
      return;
    }
    const limit = Math.round(rawLimit);
    cacheState.config.dailyOddsCreditBudget = limit;
    scheduleSaveCache();
    const usedToday = cacheState.snapshotMetrics[auDay()]?.closingCreditsUsed || 0;
    res.json({
      limit,
      usedToday,
      remainingToday: Math.max(0, limit - usedToday),
    });
  });

  app.get('/api/live/injuries', requireAuth, async (req: AuthedRequest, res: Response) => {
    const rawEid = req.query.eid;
    if (rawEid !== undefined && !isValidEid(rawEid)) {
      res.status(400).json({ error: 'Invalid event id' });
      return;
    }
    try {
      const result = await fetchInjuriesServer(rawEid);
      res.json(result);
    } catch (e) {
      res.status(502).json({ error: (e as Error).message || 'Failed to fetch injuries' });
    }
  });

  app.get('/api/live/odds/status', requireAuth, async (req: AuthedRequest, res: Response) => {
    const resolved = await resolveUserOddsKey(req);
    res.json({
      configured: Boolean(resolved.apiKey),
      quota: getQuotaForKey(resolved.keyId, resolved.keyScope, resolved.keyLast4, {
        status: resolved.status,
        errorMessage: resolved.errorMessage,
      }),
      isAdmin: isAdminEmail(req.email, process.env.ADMIN_EMAILS, req.emailVerified === true),
    });
  });

  app.post('/api/live/odds/key', requireAuth, createRateLimiter('odds-key', 10, 60_000), async (req: AuthedRequest, res: Response) => {
    const uid = req.uid;
    const idToken = req.idToken;
    if (!uid || !idToken) {
      res.status(401).json({ error: 'Authentication required' });
      return;
    }
    const rawKey = (req.body as { apiKey?: unknown } | undefined)?.apiKey;
    const cleanKey = typeof rawKey === 'string' ? rawKey.trim() : '';
    if (!ODDS_API_KEY_RE.test(cleanKey)) {
      res.status(400).json({
        error: 'Please paste a valid Odds API key (16–128 letters, numbers, underscores, or hyphens).',
      });
      return;
    }

    try {
      const verifyRes = await fetch(`${ODDS_API_BASE}/events?apiKey=${encodeURIComponent(cleanKey)}`, {
        headers: { 'User-Agent': 'LegPickerCache/1.0' },
      });
      const remRaw = verifyRes.headers.get('x-requests-remaining');
      const usedRaw = verifyRes.headers.get('x-requests-used');
      const remNum = remRaw != null && remRaw !== '' ? Number(remRaw) : NaN;
      const usedNum = usedRaw != null && usedRaw !== '' ? Number(usedRaw) : NaN;

      if (!verifyRes.ok) {
        const bodyText = await verifyRes.text().catch(() => '');
        const outOfCredits = /OUT_OF_USAGE_CREDITS/i.test(bodyText);
        if (!outOfCredits && (verifyRes.status === 401 || verifyRes.status === 403 || verifyRes.status === 400)) {
          res.status(400).json({
            error: 'The Odds API rejected that key — double-check that you copied the full key from your email.',
          });
          return;
        }
        if (verifyRes.status >= 500) {
          res.status(502).json({
            error: 'Could not reach The Odds API to verify your key right now. Please try again.',
          });
          return;
        }
      }

      const keyId = hashKeyId(cleanKey);
      const keyLast4 = cleanKey.slice(-4);
      const verifyNow = Date.now();
      const verifyOutOfCredits = verifyRes.status === 429 || (verifyRes.status === 401 && remNum === 0);
      const configuredLimit = resolveServerConfiguredMonthlyLimit(verifyRes.headers);
      recordApiRequestStat(auDay(new Date(verifyNow)), uid, verifyRes.ok);
      writeServerQuotaGuarded(keyId, {
        remaining: Number.isFinite(remNum) ? remNum : verifyOutOfCredits ? 0 : null,
        used: Number.isFinite(usedNum) ? usedNum : null,
        lastCost: 0,
        monthlyLimit: configuredLimit,
        checkedAt: verifyNow,
        successAt: verifyRes.ok ? verifyNow : null,
        errorCode: verifyRes.ok ? '' : 'OUT_OF_USAGE_CREDITS',
      });

      await updateUserOddsApiKeyWithIdToken(
        FIREBASE_PROJECT_ID,
        FIREBASE_DATABASE_ID,
        uid,
        cleanKey,
        idToken
      );
      inMemoryPersonalOddsKeys.set(uid, cleanKey);

      res.json({
        ok: true,
        configured: true,
        quota: getQuotaForKey(keyId, 'personal', keyLast4),
      });
    } catch {
      res.status(500).json({ error: 'Failed to save Odds API key' });
    }
  });

  app.delete('/api/live/odds/key', requireAuth, createRateLimiter('odds-key-del', 10, 60_000), async (req: AuthedRequest, res: Response) => {
    const uid = req.uid;
    const idToken = req.idToken;
    if (!uid || !idToken) {
      res.status(401).json({ error: 'Authentication required' });
      return;
    }
    try {
      await updateUserOddsApiKeyWithIdToken(
        FIREBASE_PROJECT_ID,
        FIREBASE_DATABASE_ID,
        uid,
        '',
        idToken
      );
      inMemoryPersonalOddsKeys.delete(uid);
      const fallback = await resolveUserOddsKey(req, { skipFirestore: true });
      res.json({
        ok: true,
        configured: Boolean(fallback.apiKey),
        quota: getQuotaForKey(fallback.keyId, fallback.keyScope, fallback.keyLast4, {
          status: fallback.status,
          errorMessage: fallback.errorMessage,
        }),
      });
    } catch {
      res.status(500).json({ error: 'Failed to remove Odds API key' });
    }
  });

  app.post('/api/live/odds/quota/refresh', requireAuth, createRateLimiter('odds-refresh', 10, 60_000), async (req: AuthedRequest, res: Response) => {
    try {
      const resolved = await resolveUserOddsKey(req);
      if (!resolved.apiKey || resolved.keyScope !== 'personal') {
        res.status(401).json({ error: resolved.errorMessage || 'Personal Odds API key required for quota refresh' });
        return;
      }
      const verifyRes = await fetch(`${ODDS_API_BASE}/sports?apiKey=${encodeURIComponent(resolved.apiKey)}`, {
        headers: { 'User-Agent': 'LegPickerCache/1.0' },
      });
      const remRaw = verifyRes.headers.get('x-requests-remaining');
      const usedRaw = verifyRes.headers.get('x-requests-used');
      const remNum = remRaw != null && remRaw !== '' ? Number(remRaw) : NaN;
      const usedNum = usedRaw != null && usedRaw !== '' ? Number(usedRaw) : NaN;
      const configuredLimit = resolveServerConfiguredMonthlyLimit(verifyRes.headers);
      const verifyNow = Date.now();

      let bodyText = '';
      if (!verifyRes.ok) {
        bodyText = await verifyRes.text().catch(() => '');
      }
      const outOfCredits = verifyRes.status === 429 || /OUT_OF_USAGE_CREDITS/i.test(bodyText) || (verifyRes.status === 401 && remNum === 0);
      const invalidKey = !verifyRes.ok && !outOfCredits && (verifyRes.status === 401 || verifyRes.status === 403);
      const errorCode = verifyRes.ok ? '' : outOfCredits ? 'OUT_OF_USAGE_CREDITS' : invalidKey ? 'INVALID_KEY' : `HTTP_${verifyRes.status}`;

      writeServerQuotaGuarded(resolved.keyId, {
        remaining: outOfCredits ? 0 : Number.isFinite(remNum) ? remNum : null,
        used: Number.isFinite(usedNum) ? usedNum : null,
        lastCost: 0,
        monthlyLimit: configuredLimit,
        checkedAt: verifyNow,
        successAt: verifyRes.ok ? verifyNow : 0,
        errorCode,
      });

      const quota = getQuotaForKey(resolved.keyId, resolved.keyScope, resolved.keyLast4, {
        status: verifyRes.ok ? 'ok' : invalidKey ? 'invalid_key' : 'error',
        errorMessage: verifyRes.ok ? null : bodyText ? bodyText.slice(0, 120) : `HTTP ${verifyRes.status}`,
      });

      if (!verifyRes.ok) {
        if (outOfCredits) {
          res.status(429).json({ error: 'Monthly quota exhausted', quota });
          return;
        }
        if (invalidKey) {
          res.status(401).json({ error: 'Your personal Odds API key was rejected by The Odds API.', quota });
          return;
        }
        res.status(502).json({ error: `Quota refresh failed (${verifyRes.status})`, quota });
        return;
      }

      res.json({ ok: true, quota });
    } catch (e) {
      res.status(502).json({ error: (e as Error).message || 'Failed to refresh quota' });
    }
  });

  app.get('/api/live/odds', requireAuth, createRateLimiter('live-odds', 30, 60_000), async (req: AuthedRequest, res: Response) => {
    const home = typeof req.query.home === 'string' ? req.query.home.trim() : '';
    const away = typeof req.query.away === 'string' ? req.query.away.trim() : '';
    const eid = typeof req.query.eid === 'string' && isValidEid(req.query.eid) ? req.query.eid : undefined;
    const game = typeof req.query.game === 'string' ? req.query.game.slice(0, 80) : undefined;
    const start = typeof req.query.start === 'string' ? req.query.start.slice(0, 40) : undefined;
    if (!TEAM_NAME_RE.test(home) || !TEAM_NAME_RE.test(away)) {
      res.status(400).json({ error: 'Invalid home/away team parameters' });
      return;
    }
    const requestedMarkets = parseRequestedMarkets(req.query.markets);
    const resolved = await resolveUserOddsKey(req);
    try {
      const result = await fetchOddsServer(home, away, requestedMarkets, req, {
        eid,
        game,
        start,
        kind: 'manual',
      });
      res.json(result);
    } catch (e) {
      const msg = (e as Error).message || 'Failed to fetch odds';
      const status =
        msg.startsWith('delegated_auth_stale:') || msg.includes('rejected by The Odds API')
          ? 401
          : msg.includes('not configured') ||
              msg.startsWith('firestore_key_lookup_failed:') ||
              msg.startsWith('personal_key_missing:')
            ? 503
            : msg.includes('limit')
              ? 429
              : 502;
      res.status(status).json({
        error: msg,
        quota: getQuotaForKey(resolved.keyId, resolved.keyScope, resolved.keyLast4, {
          status: resolved.status,
          errorMessage: resolved.errorMessage,
        }),
      });
    }
  });

  app.get('/api/odds/snapshots', requireAuth, async (req: AuthedRequest, res: Response) => {
    if (req.uid && req.idToken && !inMemoryPersonalOddsKeys.has(req.uid)) {
      await resolveUserOddsKey(req);
    }
    const raw = typeof req.query.eids === 'string' ? req.query.eids : '';
    const eids = raw
      .split(',')
      .map((s) => s.trim())
      .filter((s) => isValidEid(s))
      .slice(0, 40);
    const snapshots: Record<string, OddsSnapshotDoc> = {};
    const missingReasons: Record<string, string> = {};
    const now = Date.now();
    let shouldPollClosing = false;
    for (const eid of eids) {
      const snap = cacheState.oddsSnapshots[eid];
      if (snap) {
        snapshots[eid] = snap;
      }
      const hasClosing = Boolean(snap?.captures?.some((c) => c.kind === 'closing'));
      if (!hasClosing) {
        const w = cacheState.watchedGames[eid];
        const startStr = w?.start || snap?.start || '';
        const startMs = startStr ? Date.parse(startStr) : NaN;
        if (Number.isFinite(startMs)) {
          const msToTip = startMs - now;
          if (msToTip >= 0 && msToTip <= 20 * 60 * 1000 && w) {
            shouldPollClosing = true;
          } else if (msToTip < 0) {
            missingReasons[eid] =
              cacheState.closingFailureReasons[eid] ||
              'Event started before pre-tip closing snapshot was captured';
          }
        } else if (cacheState.closingFailureReasons[eid]) {
          missingReasons[eid] = cacheState.closingFailureReasons[eid];
        }
      }
    }
    if (shouldPollClosing) {
      void pollClosingOddsSnapshots();
    }
    res.json({ snapshots, missingReasons });
  });

  app.post('/api/research/sync', requireAuth, createRateLimiter('research-sync', 30, 60_000), async (req: AuthedRequest, res: Response) => {
    const body = (req.body || {}) as {
      watchedGames?: Array<{
        eid?: string;
        game?: string;
        start?: string;
        home?: string;
        away?: string;
        pendingBetsCount?: number;
        shadowLegsCount?: number;
        markets?: string[];
      }>;
      shadowLogs?: ShadowLegLog[];
    };

    // Warm personal Odds API key in background memory so 60s closing polls can authenticate while client is closed
    if (req.uid && req.idToken && (Boolean(body.watchedGames?.length) || !inMemoryPersonalOddsKeys.has(req.uid))) {
      await resolveUserOddsKey(req);
    }

    const isCallerAdmin = isAdminEmail(req.email, process.env.ADMIN_EMAILS, req.emailVerified === true);
    const now = Date.now();
    let shouldTriggerClosingPoll = false;
    for (const g of (body.watchedGames || []).slice(0, 40)) {
      if (!g?.eid || !isValidEid(g.eid)) continue;
      const prev = cacheState.watchedGames[g.eid];
      const allowedSet = new Set<string>(ALLOWED_ODDS_MARKETS);
      const markets = (g.markets || []).filter((m): m is AllowedOddsMarket => allowedSet.has(m));
      const canSetOwner = !prev?.ownerUid || prev.ownerUid === req.uid || isCallerAdmin;
      const mergedMarkets = prev?.markets?.length
        ? Array.from(new Set([...prev.markets, ...markets]))
        : markets.length
          ? markets
          : [...ALLOWED_ODDS_MARKETS];
      const savedWatch: WatchedGameEntry = {
        eid: g.eid,
        game: String(prev?.game || g.game || '').slice(0, 80),
        start: String(prev?.start || g.start || '').slice(0, 40),
        home: prev?.home || (g.home ? String(g.home).slice(0, 60) : undefined),
        away: prev?.away || (g.away ? String(g.away).slice(0, 60) : undefined),
        pendingBetsCount: Math.max(
          prev?.pendingBetsCount || 0,
          Math.max(0, Math.min(500, Math.round(Number(g.pendingBetsCount) || 0)))
        ),
        shadowLegsCount: Math.max(
          prev?.shadowLegsCount || 0,
          Math.max(0, Math.min(2000, Math.round(Number(g.shadowLegsCount) || 0)))
        ),
        markets: mergedMarkets,
        ownerUid: canSetOwner ? req.uid || prev?.ownerUid : prev?.ownerUid,
        ownerEmail: canSetOwner ? req.email || prev?.ownerEmail : prev?.ownerEmail,
        firstWatchedAt: prev?.firstWatchedAt && prev.firstWatchedAt > 0 ? prev.firstWatchedAt : now,
        updatedAt: now,
      };
      cacheState.watchedGames[g.eid] = savedWatch;
      if (!cacheState.oddsSnapshots[g.eid]?.closingCapturedAt && savedWatch.start) {
        const msToTip = Date.parse(savedWatch.start) - now;
        if (Number.isFinite(msToTip) && msToTip >= 0 && msToTip <= 20 * 60 * 1000) {
          shouldTriggerClosingPoll = true;
        }
      }
    }

    let logsUpdated = false;
    const syncedLogIds: string[] = [];
    const overdueCandidateEids = new Set<string>();
    for (const rawLog of (body.shadowLogs || []).slice(-1000)) {
      if (!rawLog || typeof rawLog.id !== 'string' || !rawLog.id.trim() || rawLog.id.length > 120) {
        continue;
      }
      const l = sanitizeServerShadowLog(rawLog);
      syncedLogIds.push(l.id);
      const existing = cacheState.shadowLogs[l.id];
      if (existing && existing.settled && !isCallerAdmin) {
        // Non-admin clients cannot overwrite already settled server records
        continue;
      }
      const existingValidClosing =
        cleanServerPrice(existing?.closingPrice) != null && existing?.closingMatchType !== 'bookmaker_mismatch';
      const incomingValidClosing =
        cleanServerPrice(l.closingPrice) != null && l.closingMatchType !== 'bookmaker_mismatch';
      const merged: ShadowLegLog = existing
        ? (() => {
            const isUnpriced = (r?: string | null) =>
              typeof r === 'string' && /^unpriced\b/i.test(r.trim());
            const isLegacyAlreadyBet = (r?: string | null) =>
              typeof r === 'string' && /already included.*saved bet/i.test(r);
            const isMultiNonSel = (r?: string | null) =>
              typeof r === 'string' && /not selected in generated multi/i.test(r);

            const exUnpriced = existing.eligible === false && isUnpriced(existing.exclusionReason);
            const incValidEval =
              typeof l.eligible === 'boolean' &&
              !(l.eligible === false && isUnpriced(l.exclusionReason)) &&
              !(l.eligible === false && isLegacyAlreadyBet(l.exclusionReason));
            const adoptIncEval = exUnpriced
              ? incValidEval
              : typeof existing.eligible !== 'boolean' &&
                typeof l.eligible === 'boolean' &&
                !(l.eligible === false && isLegacyAlreadyBet(l.exclusionReason));

            const nextElig = adoptIncEval
              ? l.eligible
              : typeof existing.eligible === 'boolean'
                ? existing.eligible
                : existing.eligible ?? null;
            let nextExcl = adoptIncEval
              ? l.exclusionReason ?? null
              : typeof existing.eligible === 'boolean'
                ? existing.exclusionReason ?? null
                : existing.exclusionReason ?? null;

            const nextPlaced = Boolean(
              existing.placed || l.placed || existing.placedBetId != null || l.placedBetId != null
            );
            const nextPlacedBetId = existing.placedBetId ?? l.placedBetId ?? null;
            const nextSugMulti =
              (typeof existing.suggestedMultiId === 'string' && existing.suggestedMultiId.trim()
                ? existing.suggestedMultiId
                : null) ||
              (typeof l.suggestedMultiId === 'string' && l.suggestedMultiId.trim()
                ? l.suggestedMultiId
                : null);
            const nextInMulti = nextSugMulti
              ? true
              : nextPlaced
                ? false
                : existing.includedInMulti ?? l.includedInMulti ?? null;

            let nextMultiNonSel =
              existing.multiNonSelectionReason ?? l.multiNonSelectionReason ?? null;
            if (nextElig === true && isMultiNonSel(nextExcl) && (nextPlaced || nextInMulti)) {
              nextMultiNonSel = nextMultiNonSel ?? nextExcl;
              nextExcl = null;
            }

            return sanitizeServerShadowLog({
              ...existing,
              odds: cleanServerPrice(existing.odds) ?? l.odds ?? null,
              priceAtBuild: cleanServerPrice(existing.priceAtBuild) ?? cleanServerPrice(l.priceAtBuild) ?? undefined,
              closingPrice: existingValidClosing
                ? cleanServerPrice(existing.closingPrice) ?? undefined
                : incomingValidClosing
                  ? cleanServerPrice(l.closingPrice) ?? undefined
                  : cleanServerPrice(existing.closingPrice) ?? cleanServerPrice(l.closingPrice) ?? undefined,
              offered:
                existing.offered === true || l.offered === true
                  ? true
                  : existing.offered === false || l.offered === false
                    ? false
                    : undefined,
              bookmaker: existing.bookmaker || l.bookmaker,
              bookmakerKey: existing.bookmakerKey || l.bookmakerKey,
              buildMarketLine: existing.buildMarketLine ?? l.buildMarketLine,
              pricingSource: existing.pricingSource ?? l.pricingSource,
              modelProb: cleanServerProb(existing.modelProb) ?? cleanServerProb(l.modelProb),
              marketChecked: Boolean(existing.marketChecked || l.marketChecked),
              marketLookupTs: existing.marketLookupTs ?? l.marketLookupTs,
              oddsStatus: l.oddsStatus ?? existing.oddsStatus,
              eligible: nextElig,
              exclusionReason: nextExcl,
              ...(nextMultiNonSel ? { multiNonSelectionReason: nextMultiNonSel } : {}),
              ...(existing.alreadyBet === true ||
              l.alreadyBet === true ||
              (l.eligible === false && isLegacyAlreadyBet(l.exclusionReason))
                ? { alreadyBet: true }
                : existing.alreadyBet != null || l.alreadyBet != null
                  ? { alreadyBet: existing.alreadyBet ?? l.alreadyBet }
                  : {}),
              ...(existing.placementExclusionReason ??
              l.placementExclusionReason ??
              (l.eligible === false && isLegacyAlreadyBet(l.exclusionReason)
                ? l.exclusionReason
                : undefined)
                ? {
                    placementExclusionReason:
                      existing.placementExclusionReason ??
                      l.placementExclusionReason ??
                      l.exclusionReason,
                  }
                : {}),
              includedInMulti: nextInMulti,
              suggestedMultiId: nextSugMulti,
              placed: nextPlaced ? true : null,
              placedBetId: nextPlacedBetId,
            closingCapturedAt: existingValidClosing
              ? existing.closingCapturedAt
              : existing.closingCapturedAt ?? l.closingCapturedAt,
            closingBookmaker: existingValidClosing
              ? existing.closingBookmaker
              : existing.closingBookmaker ?? l.closingBookmaker,
            closingMarketLine: existingValidClosing
              ? existing.closingMarketLine
              : existing.closingMarketLine ?? l.closingMarketLine,
            closingMatchType: existingValidClosing
              ? existing.closingMatchType
              : existing.closingMatchType ?? l.closingMatchType,
              closingStatusReason: existingValidClosing
                ? existing.closingStatusReason
                : existing.closingStatusReason ?? l.closingStatusReason,
            });
          })()
        : l;
      cacheState.shadowLogs[l.id] = merged;
      logsUpdated = true;
      if (merged.eid) {
        const snap = cacheState.oddsSnapshots[merged.eid];
        const closing = snap?.captures?.find((c) => c.kind === 'closing');
        if (closing) {
          enrichShadowLogsFromClosingCapture(merged.eid, closing, closing.markets);
        } else if (
          cleanServerPrice(merged.closingPrice) == null &&
          !merged.closingMatchType &&
          merged.start &&
          Number.isFinite(Date.parse(merged.start)) &&
          Date.parse(merged.start) < now
        ) {
          markServerEventClosingMissing(
            merged.eid,
            cacheState.closingFailureReasons[merged.eid] ||
              'Event started before pre-tip closing snapshot was captured'
          );
        }
        const bx = cacheState.boxscores[merged.eid];
        if (bx && hasConfirmedBoxscoreStatsServer(bx) && (!merged.settled || !merged.statsConfirmed || (merged.res === false && !merged.missReason))) {
          enrichShadowLogsFromBoxscore(merged.eid, bx);
        } else if (!merged.settled || merged.res == null) {
          overdueCandidateEids.add(merged.eid);
        }
      }
    }

    if (shouldTriggerClosingPoll) {
      void pollClosingOddsSnapshots();
    }

    if (overdueCandidateEids.size > 0) {
      await settleOverdueShadowLogsServer(Array.from(overdueCandidateEids), 4);
    }

    // Retain up to 5000 historical shadow logs on server
    const entries = Object.entries(cacheState.shadowLogs);
    if (entries.length > 5000) {
      entries
        .sort((a, b) => (a[1].createdAt || 0) - (b[1].createdAt || 0))
        .slice(0, entries.length - 5000)
        .forEach(([k]) => delete cacheState.shadowLogs[k]);
    }

    if (logsUpdated) {
      refreshResearchPricesOnly();
    }
    scheduleSaveCache();
    const updatedShadowLogs = syncedLogIds
      .map((id) => cacheState.shadowLogs[id])
      .filter((log): log is ShadowLegLog =>
        Boolean(log && (log.settled || log.closingPrice != null || log.closingMatchType != null || log.offered !== undefined))
      );
    res.json({ ok: true, updatedShadowLogs });
  });

  app.get('/api/research', requireAuth, async (req: AuthedRequest, res: Response) => {
    if (!isAdminEmail(req.email, process.env.ADMIN_EMAILS, req.emailVerified === true)) {
      res.status(403).json({ error: 'Admin access required' });
      return;
    }
    try {
      const today = auDay();
      if (!cacheState.researchDoc || (cacheState.lastResearchDay !== today && Object.keys(cacheState.seasonLogs).length >= 20)) {
        const doc = await runDailyBacktestJob(false);
        res.json({ doc });
        return;
      }
      refreshResearchPricesOnly();
      res.json({ doc: cacheState.researchDoc });
    } catch {
      res.status(502).json({ error: 'Failed to load research aggregate' });
    }
  });

  app.post('/api/research/run', requireAuth, createRateLimiter('research-run', 6, 3600_000), async (req: AuthedRequest, res: Response) => {
    if (!isAdminEmail(req.email, process.env.ADMIN_EMAILS, req.emailVerified === true)) {
      res.status(403).json({ error: 'Admin access required' });
      return;
    }
    try {
      const doc = await runDailyBacktestJob(false);
      res.json({ doc });
    } catch {
      res.status(502).json({ error: 'Failed to run backtest batch job' });
    }
  });

  app.get('/api/research/export.csv', requireAuth, async (req: AuthedRequest, res: Response) => {
    if (!isAdminEmail(req.email, process.env.ADMIN_EMAILS, req.emailVerified === true)) {
      res.status(403).json({ error: 'Admin access required' });
      return;
    }
    try {
      if (!cacheState.researchCandidates.length && !cacheState.researchDoc) {
        await runDailyBacktestJob(false);
      }
      const csv = buildBacktestCandidatesCsv(cacheState.researchCandidates);
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="leg-picker-backtest-${auDay()}.csv"`);
      res.send(csv);
    } catch {
      res.status(502).json({ error: 'Failed to export CSV' });
    }
  });

  const sendHistoryUnavailable = (res: Response) => {
    res.status(503).json({
      error: 'Historical database (HISTORY_DB) is unavailable in the local preview server.',
      code: 'history_db_unavailable',
    });
  };

  app.get('/api/history/overview', requireAuth, (_req: AuthedRequest, res: Response) => {
    sendHistoryUnavailable(res);
  });

  app.get('/api/history/players', requireAuth, (req: AuthedRequest, res: Response) => {
    const q = typeof req.query.q === 'string' ? req.query.q.trim() : '';
    const sort = typeof req.query.sort === 'string' && req.query.sort ? req.query.sort : 'recent';
    const pageRaw = typeof req.query.page === 'string' && req.query.page ? req.query.page : '1';
    const sizeRaw =
      typeof req.query.pageSize === 'string' && req.query.pageSize ? req.query.pageSize : '24';
    const page = /^\d+$/.test(pageRaw) ? Number(pageRaw) : NaN;
    const pageSize = /^\d+$/.test(sizeRaw) ? Number(sizeRaw) : NaN;
    if (
      q.length > 64 ||
      /[\u0000-\u001f\u007f]/.test(q) ||
      (sort !== 'recent' && sort !== 'games' && sort !== 'name') ||
      !Number.isSafeInteger(page) ||
      page < 1 ||
      page > 10000 ||
      !Number.isSafeInteger(pageSize) ||
      pageSize < 1 ||
      pageSize > 50
    ) {
      res.status(400).json({ error: 'Invalid player listing query parameters.', code: 'invalid_query' });
      return;
    }
    sendHistoryUnavailable(res);
  });

  app.get('/api/history/players/:playerId', requireAuth, (req: AuthedRequest, res: Response) => {
    const playerId = String(req.params.playerId || '').trim();
    if (!/^\d{1,20}$/.test(playerId)) {
      res.status(400).json({ error: 'Invalid player ID.', code: 'invalid_player_id' });
      return;
    }
    const syRaw = typeof req.query.seasonYear === 'string' ? req.query.seasonYear : '';
    if (syRaw && syRaw !== 'all' && (!/^\d{4}$/.test(syRaw) || Number(syRaw) < 2000 || Number(syRaw) > 2100)) {
      res.status(400).json({ error: 'Invalid seasonYear query parameter.', code: 'invalid_query' });
      return;
    }
    sendHistoryUnavailable(res);
  });

  app.get('/api/history/players/:playerId/games', requireAuth, (req: AuthedRequest, res: Response) => {
    const playerId = String(req.params.playerId || '').trim();
    if (!/^\d{1,20}$/.test(playerId)) {
      res.status(400).json({ error: 'Invalid player ID.', code: 'invalid_player_id' });
      return;
    }
    const syRaw = typeof req.query.seasonYear === 'string' ? req.query.seasonYear : '';
    const pageRaw = typeof req.query.page === 'string' && req.query.page ? req.query.page : '1';
    const sizeRaw =
      typeof req.query.pageSize === 'string' && req.query.pageSize ? req.query.pageSize : '20';
    const page = /^\d+$/.test(pageRaw) ? Number(pageRaw) : NaN;
    const pageSize = /^\d+$/.test(sizeRaw) ? Number(sizeRaw) : NaN;
    if (
      (syRaw && syRaw !== 'all' && (!/^\d{4}$/.test(syRaw) || Number(syRaw) < 2000 || Number(syRaw) > 2100)) ||
      !Number.isSafeInteger(page) ||
      page < 1 ||
      page > 10000 ||
      !Number.isSafeInteger(pageSize) ||
      pageSize < 1 ||
      pageSize > 50
    ) {
      res.status(400).json({ error: 'Invalid game log query parameters.', code: 'invalid_query' });
      return;
    }
    sendHistoryUnavailable(res);
  });

  app.get('/api/history/games', requireAuth, (req: AuthedRequest, res: Response) => {
    const syRaw = typeof req.query.seasonYear === 'string' ? req.query.seasonYear : '';
    const stRaw = typeof req.query.seasonType === 'string' ? req.query.seasonType : '';
    const teamRaw = typeof req.query.teamId === 'string' ? req.query.teamId.trim() : '';
    const dfRaw = typeof req.query.dateFrom === 'string' ? req.query.dateFrom : '';
    const dtRaw = typeof req.query.dateTo === 'string' ? req.query.dateTo : '';
    const pageRaw = typeof req.query.page === 'string' && req.query.page ? req.query.page : '1';
    const sizeRaw =
      typeof req.query.pageSize === 'string' && req.query.pageSize ? req.query.pageSize : '20';
    const page = /^\d+$/.test(pageRaw) ? Number(pageRaw) : NaN;
    const pageSize = /^\d+$/.test(sizeRaw) ? Number(sizeRaw) : NaN;
    const validSeasonYear =
      !syRaw || syRaw === 'all' || (/^\d{4}$/.test(syRaw) && Number(syRaw) >= 2000 && Number(syRaw) <= 2100);
    const validSeasonType =
      !stRaw || stRaw === 'all' || stRaw === '2' || stRaw === '3' || stRaw === '5';
    const validTeamId = !teamRaw || teamRaw === 'all' || /^\d{1,20}$/.test(teamRaw);
    const validDf = !dfRaw || isValidDay(dfRaw);
    const validDt = !dtRaw || isValidDay(dtRaw);
    if (
      !validSeasonYear ||
      !validSeasonType ||
      !validTeamId ||
      !validDf ||
      !validDt ||
      (dfRaw && dtRaw && dfRaw > dtRaw) ||
      !Number.isSafeInteger(page) ||
      page < 1 ||
      page > 10000 ||
      !Number.isSafeInteger(pageSize) ||
      pageSize < 1 ||
      pageSize > 50
    ) {
      res.status(400).json({ error: 'Invalid game listing query parameters.', code: 'invalid_query' });
      return;
    }
    sendHistoryUnavailable(res);
  });

  app.get('/api/history/games/:eventId', requireAuth, (req: AuthedRequest, res: Response) => {
    const eventId = String(req.params.eventId || '').trim();
    if (!/^\d{1,20}$/.test(eventId)) {
      res.status(400).json({ error: 'Invalid game event ID.', code: 'invalid_event_id' });
      return;
    }
    sendHistoryUnavailable(res);
  });

  app.all('/api/history*', requireAuth, (req: AuthedRequest, res: Response) => {
    if (req.method !== 'GET') {
      res.setHeader('Allow', 'GET');
      res.status(405).json({
        error: 'Method not allowed. Historical endpoints are read-only.',
        code: 'method_not_allowed',
      });
      return;
    }
    res.status(404).json({ error: 'Historical API route not found', code: 'not_found' });
  });

  app.get('/api/cache/games', requireAuth, async (req: AuthedRequest, res: Response) => {
    const day = req.query.day;
    const forceRefresh = req.query.refresh === '1';
    if (!isValidDay(day)) {
      res.status(400).json({ error: 'Invalid day parameter (YYYY-MM-DD)' });
      return;
    }
    try {
      const result = await fetchGamesForDayServer(day, forceRefresh);
      res.json(result);
    } catch {
      res.status(502).json({ error: 'Failed to fetch scoreboard' });
    }
  });

  app.get('/api/cache/team-day', requireAuth, async (req: AuthedRequest, res: Response) => {
    const day = req.query.day;
    const teamId = req.query.teamId;
    const forceRefresh = req.query.refresh === '1';
    const abbr = typeof req.query.abbr === 'string' ? req.query.abbr.slice(0, 10) : '';
    const name = typeof req.query.name === 'string' ? req.query.name.slice(0, 60) : '';

    if (!isValidDay(day) || !isValidTeamId(teamId)) {
      res.status(400).json({ error: 'Invalid day or teamId parameter' });
      return;
    }
    try {
      const result = await getTeamDayServer(day, teamId, { forceRefresh, abbr, name });
      res.json(result);
    } catch {
      res.status(502).json({ error: 'Failed to load teamDay' });
    }
  });

  app.post('/api/cache/team-day', requireAuth, createRateLimiter('team-day-write', 60, 60_000), (req: AuthedRequest, res: Response) => {
    const body = req.body as Partial<TeamDayDoc> | undefined;
    if (!body || !isValidDay(body.day) || !isValidTeamId(body.teamId) || !teamDayHasDefensiveStats(body as TeamDayDoc)) {
      res.status(400).json({ error: 'Invalid teamDay payload or missing defensive stats' });
      return;
    }
    const docId = `${body.day}_${body.teamId}`;
    const existing = cacheState.teamDay[docId];
    const now = Date.now();
    const rawUpdated = Number(body.updatedAt);
    const incomingUpdated =
      Number.isFinite(rawUpdated) && rawUpdated > 0
        ? Math.min(now, Math.max(now - TEAM_DAY_TTL_MS, rawUpdated))
        : now;
    if (!existing || incomingUpdated > existing.updatedAt) {
      const safeRoster: PlayerInfo[] = Array.isArray(body.roster)
        ? body.roster
            .slice(0, 30)
            .filter((p) => p && /^[a-zA-Z0-9_\-]{1,30}$/.test(String(p.id || '')))
            .map((p) => ({
              id: String(p.id).slice(0, 30),
              name: String(p.name || '').slice(0, 60),
              st: String(p.st || '').slice(0, 40),
            }))
        : [];
      const safeGamelogs: Record<string, GameLogEntry[]> = {};
      if (body.gamelogs && typeof body.gamelogs === 'object') {
        for (const [pid, arr] of Object.entries(body.gamelogs).slice(0, 30)) {
          const cleanPid = String(pid || '').trim();
          if (!/^[a-zA-Z0-9_\-]{1,30}$/.test(cleanPid) || !Array.isArray(arr)) continue;
          safeGamelogs[cleanPid] = arr.slice(0, 25).map((g) => ({
            id: String(g?.id || '').slice(0, 30),
            d: String(g?.d || '').slice(0, 40),
            MIN: Number.isFinite(Number(g?.MIN)) ? Number(g?.MIN) : 0,
            PTS: Number.isFinite(Number(g?.PTS)) ? Number(g?.PTS) : 0,
            AST: Number.isFinite(Number(g?.AST)) ? Number(g?.AST) : 0,
            REB: Number.isFinite(Number(g?.REB)) ? Number(g?.REB) : 0,
            '3PM': Number.isFinite(Number(g?.['3PM'])) ? Number(g?.['3PM']) : 0,
            BLK: Number.isFinite(Number(g?.BLK)) ? Number(g?.BLK) : 0,
            STL: Number.isFinite(Number(g?.STL)) ? Number(g?.STL) : 0,
            PF: g?.PF != null && Number.isFinite(Number(g.PF)) ? Number(g.PF) : undefined,
            homeAway: g?.homeAway === 'home' || g?.homeAway === 'away' ? g.homeAway : undefined,
            oppId: g?.oppId ? String(g.oppId).slice(0, 20) : undefined,
            oppAbbr: g?.oppAbbr ? String(g.oppAbbr).slice(0, 10) : undefined,
          }));
        }
      }
      cacheState.teamDay[docId] = {
        docId,
        teamId: body.teamId,
        day: body.day,
        abbr: String(body.abbr || '').slice(0, 10),
        name: String(body.name || '').slice(0, 60),
        roster: safeRoster,
        gamelogs: safeGamelogs,
        updatedAt: incomingUpdated,
      };
      scheduleSaveCache();
    }
    res.json({ ok: true });
  });

  app.get('/api/cache/schedules', requireAuth, async (req: AuthedRequest, res: Response) => {
    const teamId = req.query.teamId;
    const forceRefresh = req.query.refresh === '1';
    if (!isValidTeamId(teamId)) {
      res.status(400).json({ error: 'Invalid teamId parameter' });
      return;
    }
    try {
      const result = await getScheduleServer(teamId, forceRefresh);
      res.json(result);
    } catch (e) {
      res.status(502).json({ error: (e as Error).message || 'Failed to load schedule' });
    }
  });

  app.get('/api/cache/boxscore', requireAuth, async (req: AuthedRequest, res: Response) => {
    const eid = req.query.eid;
    if (!isValidEid(eid)) {
      res.status(400).json({ error: 'Invalid eid parameter' });
      return;
    }
    try {
      const result = await getBoxscoreServer(eid);
      res.json(result);
    } catch (e) {
      res.status(502).json({ error: (e as Error).message || 'Failed to load boxscore' });
    }
  });

  const httpServer = http.createServer(app);
  const distDir = path.join(ROOT_DIR, 'dist');
  const isProd = process.env.NODE_ENV === 'production' && fs.existsSync(distDir);

  if (isProd) {
    app.use(express.static(distDir));
    app.get('*', (_req: Request, res: Response) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  } else {
    if (fs.existsSync(distDir)) {
      app.use('/assets', express.static(path.join(distDir, 'assets')));
      app.use(express.static(distDir, { index: false }));
    }

    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: {
        middlewareMode: true,
        hmr: process.env.DISABLE_HMR === 'true' ? false : { server: httpServer },
        ws: { server: httpServer },
      },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  }

  httpServer.listen(PORT, '0.0.0.0', () => {
    console.log(`Leg Picker server running on http://0.0.0.0:${PORT}`);
  });
}

if (process.env.NODE_ENV !== 'test') {
  void startServer();
}
