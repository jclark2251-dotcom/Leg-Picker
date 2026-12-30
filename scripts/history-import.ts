/**
 * Leg Picker Historical NBA Database Collector (Phase 3B — Offline-Ready)
 *
 * Dedicated collector targeting ONLY:
 *   - leg-picker-history (ce896b72-bf03-451b-ac13-0ed3149fc4be)
 *
 * Hard-blocks:
 *   - leg-picker-push (99dc6e92-c0f8-457c-8422-e392b93c21d4)
 *
 * Design guarantees:
 *   - Zero INSERT OR REPLACE statements (strict ON CONFLICT ... DO UPDATE ... WHERE IS NOT).
 *   - Maps workflow/CLI mode 'test_sample' -> DB hist_collection_runs.mode 'recheck'
 *     to satisfy 0001_initial_schema.sql without any schema migration.
 *   - Deduplicates identical duplicate player rows and quarantines conflicting ones.
 *   - Pre-debits and reconciles D1 writes using exact same UTC day via safe UPDATE
 *     (never INSERT with negative rows_written_actual).
 *   - Accounts for hist_collection_runs INSERT/UPDATE, hist_daily_usage writes,
 *     and every game batch statement's returned meta.rows_written.
 *   - Fails closed (aborts without refunding pre-debit) on missing/invalid/oversized
 *     meta.rows_written.
 *   - Supports --dry-run (zero D1 write requests) and strict offline test injection.
 */

import {
  parseEspnSummaryDetailed,
  type ParsedEspnGameSummary,
  type ParsedPlayerGameRow,
  type ParsedTeamGameStats,
  type RawEspnSummary,
} from '../src/lib/espnBoxscoreParser';

export const TARGET_HISTORY_DB_NAME = 'leg-picker-history';
export const ALLOWED_HISTORY_DB_ID = 'ce896b72-bf03-451b-ac13-0ed3149fc4be';
export const BLOCKED_LIVE_DB_ID = '99dc6e92-c0f8-457c-8422-e392b93c21d4';

export const HARD_MAX_DAILY_WRITE_CAP = 45_000;
export const TEST_SAMPLE_MAX_GAMES = 15;
export const TEST_SAMPLE_MAX_WRITE_CAP = 5_000;
export const MIN_PACING_MS = 1_000;
export const DEFAULT_ESPN_TIMEOUT_MS = 15_000;
export const DEFAULT_MAX_RETRIES = 3;
export const DEFAULT_BASE_BACKOFF_MS = 1_000;
export const MAX_RETRY_AFTER_MS = 60_000;

/**
 * Conservative upper bounds (must be verified/recalibrated against real D1
 * meta.rows_written during the controlled live Phase 3B run).
 */
export const USAGE_WRITE_UPPER_BOUND = 2;
export const SHARED_LEDGER_INIT_UPPER_BOUND = USAGE_WRITE_UPPER_BOUND;
export const SHARED_LEDGER_RESERVE_UPPER_BOUND = USAGE_WRITE_UPPER_BOUND;
export const SHARED_LEDGER_TRANSFER_UPPER_BOUND = USAGE_WRITE_UPPER_BOUND;
export const SHARED_LEDGER_RECONCILE_UPPER_BOUND = USAGE_WRITE_UPPER_BOUND;
export const SHARED_LEDGER_OVERHEAD_UPPER_BOUND =
  SHARED_LEDGER_INIT_UPPER_BOUND +
  SHARED_LEDGER_RESERVE_UPPER_BOUND +
  SHARED_LEDGER_TRANSFER_UPPER_BOUND +
  SHARED_LEDGER_RECONCILE_UPPER_BOUND;
export const PER_GAME_UPPER_BOUND = 150;
export const PARSER_VERSION = 1;

/**
 * Phase 4A historical discovery & queue-driven backfill/retry defaults.
 * Season years use the ending-year convention matching ESPN header.season.year
 * and requestedSeason.year (2021-22 -> 2022 .. 2025-26 -> 2026).
 */
export const HISTORICAL_SEASON_YEARS: readonly number[] = [2022, 2023, 2024, 2025, 2026];
export const CURRENT_SEASON_YEAR = 2027;
export const SUPPORTED_SEASON_TYPES: readonly (2 | 3 | 5)[] = [2, 3, 5];
export const DISCOVER_BATCH_SIZE = 25;
export const DISCOVER_WRITES_PER_ROW_BOUND = 4;
export const DEFAULT_MAX_QUEUE_ATTEMPTS = 5;
export const DEFAULT_DISCOVER_MAX_GAMES = 10_000;
export const DEFAULT_QUEUE_BATCH_GAMES = 100;
export const DEFAULT_DAILY_WRITE_CAP = 5_000;
export const DEFAULT_DAILY_CURRENT_SHARE = 0.4;
export const DEFAULT_DAILY_CURRENT_GAMES = 2;
export const DEFAULT_DAILY_HISTORICAL_GAMES = 3;
export const DEFAULT_DAILY_MAX_CURRENT_RETRIES = 1;
export const DEFAULT_DAILY_MAX_HISTORICAL_RETRIES = 1;
export const MIN_DISCOVERY_BATCH_HEADROOM =
  Math.max(USAGE_WRITE_UPPER_BOUND, DISCOVER_BATCH_SIZE * DISCOVER_WRITES_PER_ROW_BOUND) +
  USAGE_WRITE_UPPER_BOUND * 2;

/**
 * Computes balanced current-season / historical-season lane quotas for daily mode.
 *   - maxGames = 5 -> 2 current / 3 historical (exact 40/60)
 *   - Smaller/larger values maintain an ~40/60 split with currentQuota + historicalQuota === maxGames.
 */
export function computeDailyLaneQuotas(maxGames: number): {
  currentQuota: number;
  historicalQuota: number;
} {
  const safeMax = Math.max(0, Math.floor(maxGames));
  if (safeMax === 0) {
    return { currentQuota: 0, historicalQuota: 0 };
  }
  if (safeMax === DEFAULT_DAILY_CURRENT_GAMES + DEFAULT_DAILY_HISTORICAL_GAMES) {
    return {
      currentQuota: DEFAULT_DAILY_CURRENT_GAMES,
      historicalQuota: DEFAULT_DAILY_HISTORICAL_GAMES,
    };
  }
  const currentQuota = Math.round(safeMax * DEFAULT_DAILY_CURRENT_SHARE);
  return {
    currentQuota,
    historicalQuota: safeMax - currentQuota,
  };
}

/**
 * Curated ESPN event IDs verified read-only via ESPN public scoreboard & summary APIs
 * (15 total = TEST_SAMPLE_MAX_GAMES; covers seasons 2021-22 through 2025-26):
 *   Existing 6:
 *   - 401360460: 2021-22 (2022, type 2) TOR @ MIL 2022-01-15 (COACH'S DECISION / active=false on played starter)
 *   - 401442535: 2021-22 (2022, type 3) GS @ BOS Finals G6 2022-06-17 (team turnover split & turnoverPoints)
 *   - 401585183: 2023-24 (2024, type 2) HOU @ PHI 2024-01-15 (COACH'S DECISION / active=false on Dillon Brooks)
 *   - 401607495: 2023-24 (2024, type 2) IND @ LAL NBA Cup Final 2023-12-10 (isCupFinal=true via gameNote)
 *   - 401704921: 2024-25 (2025, type 2) MIN @ GS 2024-12-09 (MIN='--' unknown edge case)
 *   - 401705090: 2024-25 (2025, type 2) CHA @ LAL 2025-01-10 (STATUS_POSTPONED, completed=false exclusion check)
 *   Added 9:
 *   - 401468805: 2022-23 (2023, type 2) GS @ CHI 2023-01-15 (regular season)
 *   - 401539672: 2022-23 (2023, type 5) MIN @ LAL 2023-04-12 (play-in)
 *   - 401544850: 2022-23 (2023, type 3) MIA @ DEN Finals G5 2023-06-13 (playoffs)
 *   - 401654655: 2023-24 (2024, type 5) LAL @ NO 2024-04-16 (play-in)
 *   - 401656363: 2023-24 (2024, type 3) DAL @ BOS Finals G5 2024-06-18 (playoffs)
 *   - 401766459: 2024-25 (2025, type 5) MEM @ GS 2025-04-16 (play-in)
 *   - 401766128: 2024-25 (2025, type 3) IND @ OKC Finals G7 2025-06-23 (playoffs; MIN='--' unknown edge case)
 *   - 401810435: 2025-26 (2026, type 2) BOS @ MIA 2026-01-16 (regular season)
 *   - 401859966: 2025-26 (2026, type 3) SA @ NY Finals G4 2026-06-11 (playoffs)
 */
export const CURATED_TEST_SAMPLE_EVENT_IDS: readonly string[] = [
  '401360460',
  '401442535',
  '401585183',
  '401607495',
  '401704921',
  '401705090',
  '401468805',
  '401539672',
  '401544850',
  '401654655',
  '401656363',
  '401766459',
  '401766128',
  '401810435',
  '401859966',
];

export type CollectorMode = 'test_sample' | 'discover' | 'daily' | 'backfill' | 'retry' | 'recheck';
export type DbCollectionRunMode = 'discover' | 'backfill' | 'daily' | 'retry' | 'recheck';
export type DbCollectionRunStatus =
  | 'running'
  | 'completed'
  | 'paused_quota'
  | 'paused_rate_limit'
  | 'failed';

export type SqlParam = string | number | null;

export interface D1StatementResult {
  success?: boolean;
  results?: Array<Record<string, unknown>>;
  meta?: {
    rows_written?: unknown;
    changes?: unknown;
    [key: string]: unknown;
  };
}

export interface D1ApiResponse {
  success?: boolean;
  errors?: Array<{ code?: number; message?: string }>;
  result?: D1StatementResult[];
}

export interface D1QueryMetrics {
  rowsWritten: number;
  changes: number;
  results: Array<Record<string, unknown>>;
}

export interface D1Client {
  query(sql: string, params?: SqlParam[], label?: string): Promise<D1QueryMetrics>;
}

export interface CollectorConfig {
  mode: CollectorMode;
  accountId: string;
  databaseId: string;
  apiToken: string;
  seasonYear?: number | null;
  maxGames: number;
  dailyWriteCap: number;
  pacingMs: number;
  dryRun: boolean;
  eventIds?: string[];
  maxQueueAttempts?: number;
  timeoutMs?: number;
  maxRetries?: number;
  baseBackoffMs?: number;
}

export interface CollectorDependencies {
  fetchImpl?: typeof fetch;
  d1Client?: D1Client;
  sleepImpl?: (ms: number) => Promise<void>;
  nowImpl?: () => number;
  log?: (msg: string) => void;
}

export interface GameProcessOutcome {
  eventId: string;
  status: 'imported' | 'dry_run_final' | 'skipped_nonfinal' | 'error' | 'permanent_error' | 'paused_rate_limit';
  actualRowsWritten: number;
  changesCount: number;
  warnings: string[];
  quarantinedPlayerIds: string[];
  dedupedPlayerIds: string[];
  error?: string;
}

export interface ParsedDataSummary {
  finalGamesParsed: number;
  playerGameRows: number;
  playedRows: number;
  dnpRows: number;
  unknownRows: number;
  teamGameStatRows: number;
  incompletePlayerRows: number;
  missingRequiredFieldValues: number;
  missingOptionalFieldValues: number;
}

/**
 * Exact reconciliation breakdown for D1 meta.rows_written across a single run.
 *
 * Non-circular accounting boundary:
 *   - hist_collection_runs.rows_written_actual stores `collectionRunStoredRowsWritten`,
 *     captured strictly BEFORE the final `collection_run_finish` (or `_failed`)
 *     budgeted unit starts. It INCLUDES:
 *       * the `collection_run_start` budgeted unit (pre_debit, INSERT, reconcile)
 *       * all game/queue/skip/error/rate-limit budgeted units (data writes,
 *         queue writes, pre_debit, reconcile)
 *     It EXCLUDES:
 *       * the final `collection_run_finish` budgeted unit itself (pre_debit,
 *         UPDATE hist_collection_runs, reconcile), because D1 only returns
 *         those statements' meta.rows_written after they execute.
 *   - `totalRowsWrittenActual` counts every D1 write executed during the run
 *     and satisfies:
 *       collectionRunStoredRowsWritten + collectionRunFinishRowsWritten === totalRowsWrittenActual
 *     (whenever `collection_run_finish` executed).
 *   - `hist_daily_usage.rows_written_actual` is a conservative enforcement ledger
 *     that retains `finalUsageCarryBuffer = USAGE_WRITE_UPPER_BOUND - lastReconcileRowsWritten`
 *     (>= 0) for the final reconcile write whose exact meta.rows_written is only
 *     available after execution. On a single-run UTC day starting from 0:
 *       hist_daily_usage.rows_written_actual === totalRowsWrittenActual + finalUsageCarryBuffer
 */
export interface WriteAccountingSummary {
  collectionRunStoredRowsWritten: number;
  collectionRunFinishRowsWritten: number;
  totalRowsWrittenActual: number;
  finalUsageCarryBuffer: number;
}

export interface DiscoveredScheduleEvent {
  eventId: string;
  seasonYear: number;
  seasonType: 2 | 3 | 5;
  scheduledDateUtc: string | null;
  scheduleStatus: string | null;
}

export interface DiscoverySummary {
  seasonsRequested: number[];
  seasonTypesRequested: Array<2 | 3 | 5>;
  teamsDiscovered: number;
  scheduleRequestsSucceeded: number;
  scheduleRequestsFailed: number;
  totalRawEventsSeen: number;
  preseasonOrInvalidSkipped: number;
  duplicatesCollapsed: number;
  uniqueEventsDiscovered: number;
  eventsSelected: number;
  eventsQueued: number;
  eventsAlreadyCurrent: number;
  eventsBySeason: Record<string, number>;
  eventsBySeasonType: Record<string, number>;
  eventsByScheduleStatus: Record<string, number>;
}

export interface DailyPhaseSummary {
  requested: number;
  imported: number;
  skipped: number;
  errored: number;
  status: DbCollectionRunStatus | 'not_run';
}

export interface DailyAllocationSummary {
  maxGames: number;
  currentTarget: number;
  historicalTarget: number;
  maxCurrentRetries: number;
  maxHistoricalRetries: number;
  currentSelected: number;
  historicalSelected: number;
  currentRetriesSelected: number;
  historicalRetriesSelected: number;
  unusedTransferredToHistorical: number;
  unusedTransferredToCurrent: number;
}

export interface DailyOrchestrationSummary {
  currentSeasonYear: number;
  historicalSeasonYears: number[];
  allocation?: DailyAllocationSummary;
  discoveryStatus: DbCollectionRunStatus;
  currentSeason: DailyPhaseSummary;
  retries: DailyPhaseSummary;
  historicalBackfill: DailyPhaseSummary;
}

export interface CollectorRunSummary {
  runId: string;
  cliMode: CollectorMode;
  dbMode: DbCollectionRunMode;
  dryRun: boolean;
  status: DbCollectionRunStatus;
  gamesRequested: number;
  gamesImported: number;
  gamesSkipped: number;
  gamesErrored: number;
  totalRowsWrittenActual: number;
  persistedDayUsage: Record<string, number>;
  writeAccounting: WriteAccountingSummary;
  parsedData: ParsedDataSummary;
  discovery?: DiscoverySummary;
  daily?: DailyOrchestrationSummary;
  outcomes: GameProcessOutcome[];
  warnings: string[];
}

function createEmptyParsedDataSummary(): ParsedDataSummary {
  return {
    finalGamesParsed: 0,
    playerGameRows: 0,
    playedRows: 0,
    dnpRows: 0,
    unknownRows: 0,
    teamGameStatRows: 0,
    incompletePlayerRows: 0,
    missingRequiredFieldValues: 0,
    missingOptionalFieldValues: 0,
  };
}

function accumulateParsedDataSummary(
  target: ParsedDataSummary,
  parsed: ParsedEspnGameSummary
): void {
  target.finalGamesParsed += 1;
  target.playerGameRows += parsed.players.length;
  target.teamGameStatRows += parsed.teams.length;

  for (const row of parsed.players) {
    if (row.playerStatus === 'played') {
      target.playedRows += 1;
    } else if (row.playerStatus === 'dnp') {
      target.dnpRows += 1;
    } else if (row.playerStatus === 'unknown') {
      target.unknownRows += 1;
    }

    if (row.playerStatus !== 'dnp' && (!row.structureComplete || !row.valuesComplete)) {
      target.incompletePlayerRows += 1;
    }

    target.missingRequiredFieldValues += row.missingRequiredFields.length;
    target.missingOptionalFieldValues += row.missingOptionalFields.length;
  }
}

export class MeteringError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MeteringError';
  }
}

export class SafetyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SafetyError';
  }
}

/**
 * Resolves the CLI/workflow mode to a value permitted by hist_collection_runs.mode
 * CHECK (mode IN ('discover', 'backfill', 'daily', 'retry', 'recheck')) without
 * requiring a remote schema migration.
 */
export function toDbCollectionRunMode(mode: CollectorMode): DbCollectionRunMode {
  if (mode === 'test_sample') return 'recheck';
  return mode;
}

export function validateTargetDatabaseId(databaseId: string): string {
  const id = String(databaseId || '').trim();
  if (!id) {
    throw new SafetyError('Missing HISTORY_D1_DATABASE_ID.');
  }
  if (id === BLOCKED_LIVE_DB_ID) {
    throw new SafetyError(
      `BLOCKED: Target database ID ${id} is the protected live database leg-picker-push. Refusing to run.`
    );
  }
  if (id !== ALLOWED_HISTORY_DB_ID) {
    throw new SafetyError(
      `REJECTED: Target database ID ${id} is not in the explicit allowlist (${ALLOWED_HISTORY_DB_ID} / ${TARGET_HISTORY_DB_NAME}).`
    );
  }
  return id;
}

export function validateCollectorConfig(config: CollectorConfig): {
  databaseId: string;
  eventIds: string[];
  dbMode: DbCollectionRunMode;
} {
  const validModes: CollectorMode[] = ['test_sample', 'discover', 'daily', 'backfill', 'retry', 'recheck'];
  if (!validModes.includes(config.mode)) {
    throw new SafetyError(`Invalid mode: ${String(config.mode)}`);
  }

  const databaseId = validateTargetDatabaseId(config.databaseId);

  if (!config.dryRun) {
    if (!String(config.accountId || '').trim()) {
      throw new SafetyError('Missing CLOUDFLARE_ACCOUNT_ID for non-dry-run execution.');
    }
    if (!String(config.apiToken || '').trim()) {
      throw new SafetyError('Missing CLOUDFLARE_API_TOKEN for non-dry-run execution.');
    }
  }

  if (!Number.isInteger(config.pacingMs) || config.pacingMs < MIN_PACING_MS) {
    throw new SafetyError(
      `pacing_ms (${config.pacingMs}) must be an integer >= ${MIN_PACING_MS}ms.`
    );
  }

  if (!Number.isInteger(config.dailyWriteCap) || config.dailyWriteCap <= 0) {
    throw new SafetyError(`daily_write_cap (${config.dailyWriteCap}) must be a positive integer.`);
  }
  if (config.dailyWriteCap > HARD_MAX_DAILY_WRITE_CAP) {
    throw new SafetyError(
      `daily_write_cap (${config.dailyWriteCap}) exceeds hard ceiling ${HARD_MAX_DAILY_WRITE_CAP}.`
    );
  }

  if (!Number.isInteger(config.maxGames) || config.maxGames <= 0) {
    throw new SafetyError(`max_games (${config.maxGames}) must be a positive integer.`);
  }

  if (config.seasonYear !== undefined && config.seasonYear !== null) {
    if (!Number.isInteger(config.seasonYear) || config.seasonYear < 2000 || config.seasonYear > 2100) {
      throw new SafetyError(`season_year (${config.seasonYear}) must be between 2000 and 2100.`);
    }
  }

  if (config.maxQueueAttempts !== undefined) {
    if (!Number.isInteger(config.maxQueueAttempts) || config.maxQueueAttempts <= 0) {
      throw new SafetyError(
        `max_queue_attempts (${config.maxQueueAttempts}) must be a positive integer.`
      );
    }
  }

  if ((config.mode === 'discover' || config.mode === 'daily') && config.eventIds && config.eventIds.length > 0) {
    throw new SafetyError(
      `Mode "${config.mode}" discovers games from ESPN schedules and does not accept explicit --event-ids.`
    );
  }

  let eventIds: string[] = [];
  if (config.mode === 'test_sample') {
    if (config.maxGames > TEST_SAMPLE_MAX_GAMES) {
      throw new SafetyError(
        `test_sample mode forbids max_games (${config.maxGames}) > ${TEST_SAMPLE_MAX_GAMES}.`
      );
    }
    if (config.dailyWriteCap > TEST_SAMPLE_MAX_WRITE_CAP) {
      throw new SafetyError(
        `test_sample mode forbids daily_write_cap (${config.dailyWriteCap}) > ${TEST_SAMPLE_MAX_WRITE_CAP}.`
      );
    }
    const rawList =
      config.eventIds && config.eventIds.length > 0
        ? config.eventIds
        : [...CURATED_TEST_SAMPLE_EVENT_IDS];
    const deduped: string[] = [];
    for (const raw of rawList) {
      const id = String(raw || '').trim();
      if (!/^\d+$/.test(id)) {
        throw new SafetyError(`Invalid ESPN event ID in test_sample: "${raw}".`);
      }
      if (!deduped.includes(id)) deduped.push(id);
    }
    if (deduped.length === 0) {
      throw new SafetyError('test_sample mode requires at least 1 event ID.');
    }
    if (deduped.length > TEST_SAMPLE_MAX_GAMES) {
      throw new SafetyError(
        `test_sample mode allows at most ${TEST_SAMPLE_MAX_GAMES} explicit event IDs (got ${deduped.length}).`
      );
    }
    eventIds = deduped.slice(0, config.maxGames);
  } else if (config.eventIds && config.eventIds.length > 0) {
    const deduped: string[] = [];
    for (const raw of config.eventIds) {
      const id = String(raw || '').trim();
      if (!/^\d+$/.test(id)) {
        throw new SafetyError(`Invalid ESPN event ID: "${raw}".`);
      }
      if (!deduped.includes(id)) deduped.push(id);
    }
    eventIds = deduped.slice(0, config.maxGames);
  }

  return {
    databaseId,
    eventIds,
    dbMode: toDbCollectionRunMode(config.mode),
  };
}

export function utcDayString(nowMs: number): string {
  return new Date(nowMs).toISOString().slice(0, 10);
}

/**
 * Validates that a Cloudflare D1 REST response contains a legitimate, finite,
 * non-negative integer meta.rows_written value. Fails closed via MeteringError.
 */
export function extractVerifiedD1Metrics(
  payload: unknown,
  label = 'd1_query'
): D1QueryMetrics {
  if (!payload || typeof payload !== 'object') {
    throw new MeteringError(`[${label}] D1 response is not an object.`);
  }
  const resp = payload as D1ApiResponse;
  if (resp.success !== true) {
    const errMsg = (resp.errors || []).map((e) => e.message || String(e.code)).join('; ');
    throw new MeteringError(`[${label}] D1 response success !== true: ${errMsg || 'unknown error'}`);
  }
  if (!Array.isArray(resp.result) || resp.result.length === 0) {
    throw new MeteringError(`[${label}] D1 response missing non-empty result[] array.`);
  }

  let rowsWritten = 0;
  let changes = 0;
  const results: Array<Record<string, unknown>> = [];

  for (let i = 0; i < resp.result.length; i++) {
    const item = resp.result[i];
    if (!item || typeof item !== 'object' || item.success === false) {
      throw new MeteringError(`[${label}] D1 result[${i}] failed or malformed.`);
    }
    const rw = item.meta?.rows_written;
    if (typeof rw !== 'number' || !Number.isFinite(rw) || !Number.isInteger(rw) || rw < 0) {
      throw new MeteringError(
        `[${label}] D1 result[${i}] missing or invalid numeric meta.rows_written: ${String(rw)}`
      );
    }
    rowsWritten += rw;

    const ch = item.meta?.changes;
    if (ch !== undefined) {
      if (typeof ch !== 'number' || !Number.isFinite(ch) || !Number.isInteger(ch) || ch < 0) {
        throw new MeteringError(
          `[${label}] D1 result[${i}] invalid meta.changes: ${String(ch)}`
        );
      }
      changes += ch;
    }
    if (Array.isArray(item.results)) {
      results.push(...item.results);
    }
  }

  return { rowsWritten, changes, results };
}

export function createCloudflareD1HttpClient(opts: {
  accountId: string;
  databaseId: string;
  apiToken: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}): D1Client {
  const safeDbId = validateTargetDatabaseId(opts.databaseId);
  const fetchImpl = opts.fetchImpl || fetch;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_ESPN_TIMEOUT_MS;
  const endpoint = `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(
    opts.accountId
  )}/d1/database/${encodeURIComponent(safeDbId)}/query`;

  return {
    async query(sql: string, params: SqlParam[] = [], label = 'd1_query'): Promise<D1QueryMetrics> {
      if (/INSERT\s+OR\s+REPLACE/i.test(sql)) {
        throw new SafetyError(`[${label}] Forbidden INSERT OR REPLACE statement detected.`);
      }
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const res = await fetchImpl(endpoint, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${opts.apiToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ sql, params }),
          signal: controller.signal,
        });
        if (!res.ok) {
          throw new MeteringError(`[${label}] D1 HTTP ${res.status}`);
        }
        const json = await res.json();
        return extractVerifiedD1Metrics(json, label);
      } finally {
        clearTimeout(timer);
      }
    },
  };
}

// ============================================================================
// Safe SQL Builders (ZERO INSERT OR REPLACE across all 8 tables)
// ============================================================================

export function buildTeamUpsertSql(
  team: { teamId: string; abbr: string; displayName: string; slug: string | null },
  nowMs: number
): { sql: string; params: SqlParam[]; warnings: string[] } {
  const warnings: string[] = [];
  let abbr = team.abbr.trim();
  let displayName = team.displayName.trim();
  if (!abbr) {
    abbr = team.teamId;
    warnings.push(`team_${team.teamId}_fallback_abbr`);
  }
  if (!displayName) {
    displayName = abbr;
    warnings.push(`team_${team.teamId}_fallback_display_name`);
  }
  return {
    sql: `
      INSERT INTO hist_teams (team_id, abbr, display_name, slug, updated_at)
      VALUES (?1, ?2, ?3, ?4, ?5)
      ON CONFLICT (team_id) DO UPDATE SET
        abbr = excluded.abbr,
        display_name = excluded.display_name,
        slug = excluded.slug,
        updated_at = excluded.updated_at
      WHERE
        hist_teams.abbr IS NOT excluded.abbr
        OR hist_teams.display_name IS NOT excluded.display_name
        OR hist_teams.slug IS NOT excluded.slug
    `.trim(),
    params: [team.teamId, abbr, displayName, team.slug, nowMs],
    warnings,
  };
}

export function buildGameUpsertSql(
  game: ParsedEspnGameSummary,
  nowMs: number
): { sql: string; params: SqlParam[] } {
  return {
    sql: `
      INSERT INTO hist_games (
        event_id, game_date_utc, game_day_us, season_year, season_type, is_cup_final,
        home_team_id, away_team_id, home_score, away_score, margin, winner_team_id,
        status_name, status_state, completed, game_note, series_desc,
        source, parser_version, revision, collected_at, updated_at
      ) VALUES (
        ?1, ?2, ?3, ?4, ?5, ?6,
        ?7, ?8, ?9, ?10, ?11, ?12,
        ?13, ?14, ?15, ?16, ?17,
        ?18, ?19, 1, ?20, ?21
      )
      ON CONFLICT (event_id) DO UPDATE SET
        game_date_utc = excluded.game_date_utc,
        game_day_us = excluded.game_day_us,
        season_year = excluded.season_year,
        season_type = excluded.season_type,
        is_cup_final = excluded.is_cup_final,
        home_team_id = excluded.home_team_id,
        away_team_id = excluded.away_team_id,
        home_score = excluded.home_score,
        away_score = excluded.away_score,
        margin = excluded.margin,
        winner_team_id = excluded.winner_team_id,
        status_name = excluded.status_name,
        status_state = excluded.status_state,
        completed = excluded.completed,
        game_note = excluded.game_note,
        series_desc = excluded.series_desc,
        source = excluded.source,
        parser_version = excluded.parser_version,
        revision = hist_games.revision + 1,
        updated_at = excluded.updated_at
      WHERE
        hist_games.game_date_utc IS NOT excluded.game_date_utc
        OR hist_games.game_day_us IS NOT excluded.game_day_us
        OR hist_games.season_year IS NOT excluded.season_year
        OR hist_games.season_type IS NOT excluded.season_type
        OR hist_games.is_cup_final IS NOT excluded.is_cup_final
        OR hist_games.home_team_id IS NOT excluded.home_team_id
        OR hist_games.away_team_id IS NOT excluded.away_team_id
        OR hist_games.home_score IS NOT excluded.home_score
        OR hist_games.away_score IS NOT excluded.away_score
        OR hist_games.margin IS NOT excluded.margin
        OR hist_games.winner_team_id IS NOT excluded.winner_team_id
        OR hist_games.status_name IS NOT excluded.status_name
        OR hist_games.status_state IS NOT excluded.status_state
        OR hist_games.completed IS NOT excluded.completed
        OR hist_games.game_note IS NOT excluded.game_note
        OR hist_games.series_desc IS NOT excluded.series_desc
        OR hist_games.source IS NOT excluded.source
        OR hist_games.parser_version IS NOT excluded.parser_version
    `.trim(),
    params: [
      game.eventId,
      game.gameDateUtc,
      game.gameDayUs,
      game.seasonYear,
      game.seasonType,
      game.isCupFinal ? 1 : 0,
      game.homeTeamId,
      game.awayTeamId,
      game.homeScore,
      game.awayScore,
      game.margin,
      game.winnerTeamId,
      game.statusName,
      game.statusState,
      game.completed ? 1 : 0,
      game.gameNote,
      game.seriesDesc,
      'espn_summary',
      PARSER_VERSION,
      nowMs,
      nowMs,
    ],
  };
}

export function buildGameRevisionBumpSql(
  eventId: string,
  nowMs: number
): { sql: string; params: SqlParam[] } {
  return {
    sql: `
      UPDATE hist_games
      SET revision = revision + 1, updated_at = ?1
      WHERE event_id = ?2
    `.trim(),
    params: [nowMs, eventId],
  };
}

/**
 * Only advances last_team_id / last_game_date when excluded.last_game_date is
 * STRICTLY greater (>) than the stored date, and only updates full_name /
 * position when values actually change. Re-importing the same game produces 0 writes.
 */
export function buildPlayerUpsertSql(
  player: ParsedPlayerGameRow,
  gameDateUtc: string,
  nowMs: number
): { sql: string; params: SqlParam[] } {
  const fullName = player.fullName.trim() || player.playerId;
  const position = player.position ? player.position.trim() || null : null;
  const lastTeamId = player.teamId.trim() || null;

  return {
    sql: `
      INSERT INTO hist_players (
        player_id, full_name, position, last_team_id, last_game_date, updated_at
      ) VALUES (?1, ?2, ?3, ?4, ?5, ?6)
      ON CONFLICT (player_id) DO UPDATE SET
        full_name = excluded.full_name,
        position = COALESCE(excluded.position, hist_players.position),
        last_team_id = CASE
          WHEN excluded.last_game_date > COALESCE(hist_players.last_game_date, '')
            THEN excluded.last_team_id
          ELSE hist_players.last_team_id
        END,
        last_game_date = CASE
          WHEN excluded.last_game_date > COALESCE(hist_players.last_game_date, '')
            THEN excluded.last_game_date
          ELSE hist_players.last_game_date
        END,
        updated_at = excluded.updated_at
      WHERE
        excluded.last_game_date > COALESCE(hist_players.last_game_date, '')
        OR hist_players.full_name IS NOT excluded.full_name
        OR (excluded.position IS NOT NULL AND hist_players.position IS NOT excluded.position)
    `.trim(),
    params: [player.playerId, fullName, position, lastTeamId, gameDateUtc, nowMs],
  };
}

export function buildTeamGameStatsUpsertSql(
  game: ParsedEspnGameSummary,
  team: ParsedTeamGameStats,
  nowMs: number
): { sql: string; params: SqlParam[] } {
  return {
    sql: `
      INSERT INTO hist_team_game_stats (
        event_id, team_id, opp_team_id, is_home, game_date_utc, season_year, season_type,
        points_for, points_against,
        fgm, fga, fg_pct, tpm, tpa, tp_pct, ftm, fta, ft_pct,
        reb, oreb, dreb, ast, stl, blk,
        player_turnovers, team_turnovers, total_turnovers,
        fouls, technical_fouls, total_technical_fouls, flagrant_fouls,
        turnover_points, fast_break_points, points_in_paint, largest_lead,
        collected_at, updated_at
      ) VALUES (
        ?1, ?2, ?3, ?4, ?5, ?6, ?7,
        ?8, ?9,
        ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18,
        ?19, ?20, ?21, ?22, ?23, ?24,
        ?25, ?26, ?27,
        ?28, ?29, ?30, ?31,
        ?32, ?33, ?34, ?35,
        ?36, ?37
      )
      ON CONFLICT (event_id, team_id) DO UPDATE SET
        opp_team_id = excluded.opp_team_id,
        is_home = excluded.is_home,
        game_date_utc = excluded.game_date_utc,
        season_year = excluded.season_year,
        season_type = excluded.season_type,
        points_for = excluded.points_for,
        points_against = excluded.points_against,
        fgm = excluded.fgm, fga = excluded.fga, fg_pct = excluded.fg_pct,
        tpm = excluded.tpm, tpa = excluded.tpa, tp_pct = excluded.tp_pct,
        ftm = excluded.ftm, fta = excluded.fta, ft_pct = excluded.ft_pct,
        reb = excluded.reb, oreb = excluded.oreb, dreb = excluded.dreb,
        ast = excluded.ast, stl = excluded.stl, blk = excluded.blk,
        player_turnovers = excluded.player_turnovers,
        team_turnovers = excluded.team_turnovers,
        total_turnovers = excluded.total_turnovers,
        fouls = excluded.fouls,
        technical_fouls = excluded.technical_fouls,
        total_technical_fouls = excluded.total_technical_fouls,
        flagrant_fouls = excluded.flagrant_fouls,
        turnover_points = excluded.turnover_points,
        fast_break_points = excluded.fast_break_points,
        points_in_paint = excluded.points_in_paint,
        largest_lead = excluded.largest_lead,
        updated_at = excluded.updated_at
      WHERE
        hist_team_game_stats.opp_team_id IS NOT excluded.opp_team_id
        OR hist_team_game_stats.is_home IS NOT excluded.is_home
        OR hist_team_game_stats.game_date_utc IS NOT excluded.game_date_utc
        OR hist_team_game_stats.season_year IS NOT excluded.season_year
        OR hist_team_game_stats.season_type IS NOT excluded.season_type
        OR hist_team_game_stats.points_for IS NOT excluded.points_for
        OR hist_team_game_stats.points_against IS NOT excluded.points_against
        OR hist_team_game_stats.fgm IS NOT excluded.fgm
        OR hist_team_game_stats.fga IS NOT excluded.fga
        OR hist_team_game_stats.fg_pct IS NOT excluded.fg_pct
        OR hist_team_game_stats.tpm IS NOT excluded.tpm
        OR hist_team_game_stats.tpa IS NOT excluded.tpa
        OR hist_team_game_stats.tp_pct IS NOT excluded.tp_pct
        OR hist_team_game_stats.ftm IS NOT excluded.ftm
        OR hist_team_game_stats.fta IS NOT excluded.fta
        OR hist_team_game_stats.ft_pct IS NOT excluded.ft_pct
        OR hist_team_game_stats.reb IS NOT excluded.reb
        OR hist_team_game_stats.oreb IS NOT excluded.oreb
        OR hist_team_game_stats.dreb IS NOT excluded.dreb
        OR hist_team_game_stats.ast IS NOT excluded.ast
        OR hist_team_game_stats.stl IS NOT excluded.stl
        OR hist_team_game_stats.blk IS NOT excluded.blk
        OR hist_team_game_stats.player_turnovers IS NOT excluded.player_turnovers
        OR hist_team_game_stats.team_turnovers IS NOT excluded.team_turnovers
        OR hist_team_game_stats.total_turnovers IS NOT excluded.total_turnovers
        OR hist_team_game_stats.fouls IS NOT excluded.fouls
        OR hist_team_game_stats.technical_fouls IS NOT excluded.technical_fouls
        OR hist_team_game_stats.total_technical_fouls IS NOT excluded.total_technical_fouls
        OR hist_team_game_stats.flagrant_fouls IS NOT excluded.flagrant_fouls
        OR hist_team_game_stats.turnover_points IS NOT excluded.turnover_points
        OR hist_team_game_stats.fast_break_points IS NOT excluded.fast_break_points
        OR hist_team_game_stats.points_in_paint IS NOT excluded.points_in_paint
        OR hist_team_game_stats.largest_lead IS NOT excluded.largest_lead
    `.trim(),
    params: [
      game.eventId,
      team.teamId,
      team.oppTeamId,
      team.isHome ? 1 : 0,
      game.gameDateUtc,
      game.seasonYear,
      game.seasonType,
      team.pointsFor,
      team.pointsAgainst,
      team.fgm,
      team.fga,
      team.fgPct,
      team.tpm,
      team.tpa,
      team.tpPct,
      team.ftm,
      team.fta,
      team.ftPct,
      team.reb,
      team.oreb,
      team.dreb,
      team.ast,
      team.stl,
      team.blk,
      team.playerTurnovers,
      team.teamTurnovers,
      team.totalTurnovers,
      team.fouls,
      team.technicalFouls,
      team.totalTechnicalFouls,
      team.flagrantFouls,
      team.turnoverPoints,
      team.fastBreakPoints,
      team.pointsInPaint,
      team.largestLead,
      nowMs,
      nowMs,
    ],
  };
}

/**
 * Safe UPSERT for hist_player_game_stats including ALL metadata fields
 * (team_id, opp_team_id, is_home, game_date_utc, season_year, season_type,
 * espn_active_flag) and all 4 completeness columns in WHERE change detection.
 */
export function buildPlayerGameStatsUpsertSql(
  game: ParsedEspnGameSummary,
  row: ParsedPlayerGameRow,
  nowMs: number
): { sql: string; params: SqlParam[] } {
  const boolToInt = (b: boolean | null): number | null => (b === null ? null : b ? 1 : 0);
  const missingReqJson = JSON.stringify(row.missingRequiredFields);
  const missingOptJson = JSON.stringify(row.missingOptionalFields);

  return {
    sql: `
      INSERT INTO hist_player_game_stats (
        event_id, player_id, team_id, opp_team_id, is_home,
        game_date_utc, season_year, season_type,
        player_status, did_not_play, starter, ejected, espn_active_flag,
        raw_reason, min_raw,
        stats_complete, values_complete, missing_required_fields, missing_optional_fields,
        min, pts, fgm, fga, tpm, tpa, ftm, fta,
        reb, oreb, dreb, ast, tov, stl, blk, pf, plus_minus,
        collected_at, updated_at
      ) VALUES (
        ?1, ?2, ?3, ?4, ?5,
        ?6, ?7, ?8,
        ?9, ?10, ?11, ?12, ?13,
        ?14, ?15,
        ?16, ?17, ?18, ?19,
        ?20, ?21, ?22, ?23, ?24, ?25, ?26, ?27,
        ?28, ?29, ?30, ?31, ?32, ?33, ?34, ?35, ?36,
        ?37, ?38
      )
      ON CONFLICT (event_id, player_id) DO UPDATE SET
        team_id = excluded.team_id,
        opp_team_id = excluded.opp_team_id,
        is_home = excluded.is_home,
        game_date_utc = excluded.game_date_utc,
        season_year = excluded.season_year,
        season_type = excluded.season_type,
        player_status = excluded.player_status,
        did_not_play = excluded.did_not_play,
        starter = excluded.starter,
        ejected = excluded.ejected,
        espn_active_flag = excluded.espn_active_flag,
        raw_reason = excluded.raw_reason,
        min_raw = excluded.min_raw,
        stats_complete = excluded.stats_complete,
        values_complete = excluded.values_complete,
        missing_required_fields = excluded.missing_required_fields,
        missing_optional_fields = excluded.missing_optional_fields,
        min = excluded.min,
        pts = excluded.pts,
        fgm = excluded.fgm, fga = excluded.fga,
        tpm = excluded.tpm, tpa = excluded.tpa,
        ftm = excluded.ftm, fta = excluded.fta,
        reb = excluded.reb, oreb = excluded.oreb, dreb = excluded.dreb,
        ast = excluded.ast, tov = excluded.tov,
        stl = excluded.stl, blk = excluded.blk,
        pf = excluded.pf, plus_minus = excluded.plus_minus,
        updated_at = excluded.updated_at
      WHERE
        hist_player_game_stats.team_id IS NOT excluded.team_id
        OR hist_player_game_stats.opp_team_id IS NOT excluded.opp_team_id
        OR hist_player_game_stats.is_home IS NOT excluded.is_home
        OR hist_player_game_stats.game_date_utc IS NOT excluded.game_date_utc
        OR hist_player_game_stats.season_year IS NOT excluded.season_year
        OR hist_player_game_stats.season_type IS NOT excluded.season_type
        OR hist_player_game_stats.player_status IS NOT excluded.player_status
        OR hist_player_game_stats.did_not_play IS NOT excluded.did_not_play
        OR hist_player_game_stats.starter IS NOT excluded.starter
        OR hist_player_game_stats.ejected IS NOT excluded.ejected
        OR hist_player_game_stats.espn_active_flag IS NOT excluded.espn_active_flag
        OR hist_player_game_stats.raw_reason IS NOT excluded.raw_reason
        OR hist_player_game_stats.min_raw IS NOT excluded.min_raw
        OR hist_player_game_stats.stats_complete IS NOT excluded.stats_complete
        OR hist_player_game_stats.values_complete IS NOT excluded.values_complete
        OR hist_player_game_stats.missing_required_fields IS NOT excluded.missing_required_fields
        OR hist_player_game_stats.missing_optional_fields IS NOT excluded.missing_optional_fields
        OR hist_player_game_stats.min IS NOT excluded.min
        OR hist_player_game_stats.pts IS NOT excluded.pts
        OR hist_player_game_stats.fgm IS NOT excluded.fgm
        OR hist_player_game_stats.fga IS NOT excluded.fga
        OR hist_player_game_stats.tpm IS NOT excluded.tpm
        OR hist_player_game_stats.tpa IS NOT excluded.tpa
        OR hist_player_game_stats.ftm IS NOT excluded.ftm
        OR hist_player_game_stats.fta IS NOT excluded.fta
        OR hist_player_game_stats.reb IS NOT excluded.reb
        OR hist_player_game_stats.oreb IS NOT excluded.oreb
        OR hist_player_game_stats.dreb IS NOT excluded.dreb
        OR hist_player_game_stats.ast IS NOT excluded.ast
        OR hist_player_game_stats.tov IS NOT excluded.tov
        OR hist_player_game_stats.stl IS NOT excluded.stl
        OR hist_player_game_stats.blk IS NOT excluded.blk
        OR hist_player_game_stats.pf IS NOT excluded.pf
        OR hist_player_game_stats.plus_minus IS NOT excluded.plus_minus
    `.trim(),
    params: [
      game.eventId,
      row.playerId,
      row.teamId,
      row.oppTeamId,
      row.isHome ? 1 : 0,
      game.gameDateUtc,
      game.seasonYear,
      game.seasonType,
      row.playerStatus,
      boolToInt(row.didNotPlay),
      boolToInt(row.starter),
      boolToInt(row.ejected),
      boolToInt(row.espnActiveFlag),
      row.rawReason,
      row.minRaw,
      row.structureComplete ? 1 : 0,
      row.valuesComplete ? 1 : 0,
      missingReqJson,
      missingOptJson,
      row.min,
      row.pts,
      row.fgm,
      row.fga,
      row.tpm,
      row.tpa,
      row.ftm,
      row.fta,
      row.reb,
      row.oreb,
      row.dreb,
      row.ast,
      row.tov,
      row.stl,
      row.blk,
      row.pf,
      row.plusMinus,
      nowMs,
      nowMs,
    ],
  };
}

export function buildQueueUpsertSql(
  input: {
    eventId: string;
    seasonYear: number | null;
    seasonType: number | null;
    scheduledDateUtc: string | null;
    scheduleStatus: string | null;
    state: 'pending' | 'imported' | 'skipped_nonfinal' | 'error' | 'permanent_error';
    lastHttpStatus: number | null;
    lastError: string | null;
    nextRetryAt: number;
    incrementAttempts: boolean;
    promoteToPermanentAtAttempts?: number | null;
  },
  nowMs: number
): { sql: string; params: SqlParam[] } {
  const safeSeasonType =
    input.seasonType === 2 || input.seasonType === 3 || input.seasonType === 5
      ? input.seasonType
      : null;
  const inc = input.incrementAttempts ? 1 : 0;
  const promoteMaxAttempts =
    input.state === 'error' &&
    input.promoteToPermanentAtAttempts !== undefined &&
    input.promoteToPermanentAtAttempts !== null
      ? Math.max(1, Math.floor(input.promoteToPermanentAtAttempts))
      : null;
  const exhaustedLastError =
    promoteMaxAttempts !== null
      ? input.lastError
        ? input.lastError.includes('max_attempts_reached')
          ? input.lastError
          : `${input.lastError}; max_attempts_reached`
        : 'max_attempts_reached'
      : null;
  const initialExhausted = promoteMaxAttempts !== null && inc >= promoteMaxAttempts;
  const initialState = initialExhausted ? 'permanent_error' : input.state;
  const initialLastError = initialExhausted ? exhaustedLastError : input.lastError;
  const initialNextRetryAt = initialExhausted ? 0 : input.nextRetryAt;

  return {
    sql: `
      INSERT INTO hist_game_queue (
        event_id, discovered_season_year, discovered_season_type,
        scheduled_date_utc, schedule_status, state,
        attempts, last_http_status, last_error, next_retry_at, updated_at
      ) VALUES (
        ?1, ?2, ?3,
        ?4, ?5, ?6,
        ?7, ?8, ?9, ?10, ?11
      )
      ON CONFLICT (event_id) DO UPDATE SET
        discovered_season_year = COALESCE(excluded.discovered_season_year, hist_game_queue.discovered_season_year),
        discovered_season_type = COALESCE(excluded.discovered_season_type, hist_game_queue.discovered_season_type),
        scheduled_date_utc = COALESCE(excluded.scheduled_date_utc, hist_game_queue.scheduled_date_utc),
        schedule_status = COALESCE(excluded.schedule_status, hist_game_queue.schedule_status),
        state = CASE
          WHEN ?13 IS NOT NULL AND hist_game_queue.attempts + ?12 >= ?13
            THEN 'permanent_error'
          ELSE excluded.state
        END,
        attempts = hist_game_queue.attempts + ?12,
        last_http_status = excluded.last_http_status,
        last_error = CASE
          WHEN ?13 IS NOT NULL AND hist_game_queue.attempts + ?12 >= ?13
            THEN ?14
          ELSE excluded.last_error
        END,
        next_retry_at = CASE
          WHEN ?13 IS NOT NULL AND hist_game_queue.attempts + ?12 >= ?13
            THEN 0
          ELSE excluded.next_retry_at
        END,
        updated_at = excluded.updated_at
      WHERE
        hist_game_queue.discovered_season_year IS NOT COALESCE(excluded.discovered_season_year, hist_game_queue.discovered_season_year)
        OR hist_game_queue.discovered_season_type IS NOT COALESCE(excluded.discovered_season_type, hist_game_queue.discovered_season_type)
        OR hist_game_queue.scheduled_date_utc IS NOT COALESCE(excluded.scheduled_date_utc, hist_game_queue.scheduled_date_utc)
        OR hist_game_queue.schedule_status IS NOT COALESCE(excluded.schedule_status, hist_game_queue.schedule_status)
        OR hist_game_queue.state IS NOT excluded.state
        OR hist_game_queue.last_http_status IS NOT excluded.last_http_status
        OR hist_game_queue.last_error IS NOT excluded.last_error
        OR hist_game_queue.next_retry_at IS NOT excluded.next_retry_at
        OR ?12 = 1
    `.trim(),
    params: [
      input.eventId,
      input.seasonYear,
      safeSeasonType,
      input.scheduledDateUtc,
      input.scheduleStatus,
      initialState,
      inc,
      input.lastHttpStatus,
      initialLastError,
      initialNextRetryAt,
      nowMs,
      inc,
      promoteMaxAttempts,
      exhaustedLastError,
    ],
  };
}

/**
 * Discovery-safe queue UPSERT:
 *   - Inserts newly discovered events as state='pending', attempts=0, next_retry_at=0.
 *   - On conflict with an existing event_id, updates schedule metadata when
 *     values actually change (0 writes when unchanged).
 *   - Never resets state, attempts, last_http_status, last_error, or
 *     next_retry_at for imported, error, permanent_error, or pending rows.
 *   - Promotes previously skipped_nonfinal rows (excluding preseason_excluded)
 *     back to state='pending' (clearing last_http_status/last_error and setting
 *     next_retry_at=0) if ESPN later reports schedule_status = 'STATUS_FINAL'.
 */
export function buildQueueDiscoverUpsertSql(
  event: DiscoveredScheduleEvent,
  nowMs: number
): { sql: string; params: SqlParam[] } {
  if (event.seasonType !== 2 && event.seasonType !== 3 && event.seasonType !== 5) {
    throw new SafetyError(
      `Refusing to queue unsupported seasonType (${String(event.seasonType)}) for event ${event.eventId}.`
    );
  }
  return {
    sql: `
      INSERT INTO hist_game_queue (
        event_id, discovered_season_year, discovered_season_type,
        scheduled_date_utc, schedule_status, state,
        attempts, last_http_status, last_error, next_retry_at, updated_at
      ) VALUES (
        ?1, ?2, ?3,
        ?4, ?5, 'pending',
        0, NULL, NULL, 0, ?6
      )
      ON CONFLICT (event_id) DO UPDATE SET
        discovered_season_year = excluded.discovered_season_year,
        discovered_season_type = excluded.discovered_season_type,
        scheduled_date_utc = COALESCE(excluded.scheduled_date_utc, hist_game_queue.scheduled_date_utc),
        schedule_status = COALESCE(excluded.schedule_status, hist_game_queue.schedule_status),
        state = CASE
          WHEN hist_game_queue.state = 'skipped_nonfinal'
            AND excluded.schedule_status = 'STATUS_FINAL'
            AND hist_game_queue.last_error IS NOT 'preseason_excluded'
          THEN 'pending'
          ELSE hist_game_queue.state
        END,
        last_http_status = CASE
          WHEN hist_game_queue.state = 'skipped_nonfinal'
            AND excluded.schedule_status = 'STATUS_FINAL'
            AND hist_game_queue.last_error IS NOT 'preseason_excluded'
          THEN NULL
          ELSE hist_game_queue.last_http_status
        END,
        last_error = CASE
          WHEN hist_game_queue.state = 'skipped_nonfinal'
            AND excluded.schedule_status = 'STATUS_FINAL'
            AND hist_game_queue.last_error IS NOT 'preseason_excluded'
          THEN NULL
          ELSE hist_game_queue.last_error
        END,
        next_retry_at = CASE
          WHEN hist_game_queue.state = 'skipped_nonfinal'
            AND excluded.schedule_status = 'STATUS_FINAL'
            AND hist_game_queue.last_error IS NOT 'preseason_excluded'
          THEN 0
          ELSE hist_game_queue.next_retry_at
        END,
        updated_at = excluded.updated_at
      WHERE
        hist_game_queue.discovered_season_year IS NOT excluded.discovered_season_year
        OR hist_game_queue.discovered_season_type IS NOT excluded.discovered_season_type
        OR hist_game_queue.scheduled_date_utc IS NOT COALESCE(excluded.scheduled_date_utc, hist_game_queue.scheduled_date_utc)
        OR hist_game_queue.schedule_status IS NOT COALESCE(excluded.schedule_status, hist_game_queue.schedule_status)
        OR (
          hist_game_queue.state = 'skipped_nonfinal'
          AND excluded.schedule_status = 'STATUS_FINAL'
          AND hist_game_queue.last_error IS NOT 'preseason_excluded'
        )
    `.trim(),
    params: [
      event.eventId,
      event.seasonYear,
      event.seasonType,
      event.scheduledDateUtc,
      event.scheduleStatus,
      nowMs,
    ],
  };
}

/**
 * Selects pending queue records in deterministic chronological order so
 * interrupted or quota-paused backfill runs resume cleanly.
 *
 * When `prioritizeSeasonYear` is provided, pending rows matching that season
 * year sort ahead of all other seasons while retaining chronological order
 * within each group. When omitted/null, original chronological order applies.
 */
export function buildPendingQueueSelectSql(input: {
  seasonYear: number | null;
  prioritizeSeasonYear?: number | null;
  excludeSeasonYear?: number | null;
  seasonYears?: readonly number[] | null;
  onlyFinalOrNullScheduleStatus?: boolean;
  limit: number;
}): { sql: string; params: SqlParam[] } {
  const safeLimit = Math.max(1, Math.floor(input.limit));
  const prioritizeSeasonYear = input.prioritizeSeasonYear ?? null;
  const excludeSeasonYear = input.excludeSeasonYear ?? null;

  const params: SqlParam[] = [input.seasonYear, excludeSeasonYear, prioritizeSeasonYear];
  let seasonYearsClause = '';
  if (input.seasonYears && input.seasonYears.length > 0) {
    const validYears = input.seasonYears.map((y) => {
      if (!Number.isInteger(y) || y < 2000 || y > 2100) {
        throw new SafetyError(`Invalid season year filter: ${String(y)}`);
      }
      return y;
    });
    const placeholders = validYears.map((y) => {
      params.push(y);
      return `?${params.length}`;
    });
    seasonYearsClause = `\n        AND discovered_season_year IN (${placeholders.join(', ')})`;
  }
  const finalStatusClause = input.onlyFinalOrNullScheduleStatus
    ? `\n        AND (schedule_status IS NULL OR schedule_status = 'STATUS_FINAL')`
    : '';

  params.push(safeLimit);
  const limitParamIndex = params.length;

  return {
    sql: `
      SELECT event_id
      FROM hist_game_queue
      WHERE state = 'pending'
        AND (?1 IS NULL OR discovered_season_year = ?1)
        AND (?2 IS NULL OR discovered_season_year IS NULL OR discovered_season_year != ?2)${seasonYearsClause}${finalStatusClause}
        AND (discovered_season_type IS NULL OR discovered_season_type IN (2, 3, 5))
      ORDER BY
        CASE WHEN ?3 IS NOT NULL AND discovered_season_year = ?3 THEN 0 ELSE 1 END ASC,
        COALESCE(scheduled_date_utc, '9999-12-31T23:59:59Z') ASC,
        event_id ASC
      LIMIT ?${limitParamIndex}
    `.trim(),
    params,
  };
}

/**
 * Selects eligible failed queue records backed by idx_hist_queue_state_retry
 * (state = 'error' AND next_retry_at <= nowMs AND attempts < maxAttempts).
 * Excludes permanent_error, imported, skipped_nonfinal, pending, and rows
 * whose retry window has not elapsed.
 */
export function buildRetryQueueSelectSql(input: {
  nowMs: number;
  maxAttempts: number;
  seasonYear: number | null;
  seasonYears?: readonly number[] | null;
  limit: number;
}): { sql: string; params: SqlParam[] } {
  const safeLimit = Math.max(1, Math.floor(input.limit));
  const safeMaxAttempts = Math.max(1, Math.floor(input.maxAttempts));
  const params: SqlParam[] = [input.nowMs, safeMaxAttempts, input.seasonYear];
  let seasonYearsClause = '';
  if (input.seasonYears && input.seasonYears.length > 0) {
    const validYears = input.seasonYears.map((y) => {
      if (!Number.isInteger(y) || y < 2000 || y > 2100) {
        throw new SafetyError(`Invalid season year filter: ${String(y)}`);
      }
      return y;
    });
    const placeholders = validYears.map((y) => {
      params.push(y);
      return `?${params.length}`;
    });
    seasonYearsClause = `\n        AND discovered_season_year IN (${placeholders.join(', ')})`;
  }
  params.push(safeLimit);
  const limitParamIndex = params.length;

  return {
    sql: `
      SELECT event_id
      FROM hist_game_queue
      WHERE state = 'error'
        AND next_retry_at <= ?1
        AND attempts < ?2
        AND (?3 IS NULL OR discovered_season_year = ?3)${seasonYearsClause}
        AND (discovered_season_type IS NULL OR discovered_season_type IN (2, 3, 5))
      ORDER BY next_retry_at ASC, event_id ASC
      LIMIT ?${limitParamIndex}
    `.trim(),
    params,
  };
}

export function buildCollectionRunInsertSql(
  input: { runId: string; dbMode: DbCollectionRunMode; startedAt: number }
): { sql: string; params: SqlParam[] } {
  return {
    sql: `
      INSERT INTO hist_collection_runs (
        run_id, mode, started_at, finished_at,
        games_discovered, games_imported, games_skipped, games_errored,
        rows_written_actual, status
      ) VALUES (?1, ?2, ?3, NULL, 0, 0, 0, 0, 0, 'running')
    `.trim(),
    params: [input.runId, input.dbMode, input.startedAt],
  };
}

export function buildCollectionRunFinishSql(input: {
  runId: string;
  finishedAt: number;
  gamesDiscovered: number;
  gamesImported: number;
  gamesSkipped: number;
  gamesErrored: number;
  rowsWrittenActual: number;
  status: DbCollectionRunStatus;
}): { sql: string; params: SqlParam[] } {
  return {
    sql: `
      UPDATE hist_collection_runs
      SET
        finished_at = ?1,
        games_discovered = ?2,
        games_imported = ?3,
        games_skipped = ?4,
        games_errored = ?5,
        rows_written_actual = ?6,
        status = ?7
      WHERE run_id = ?8
    `.trim(),
    params: [
      input.finishedAt,
      Math.max(0, input.gamesDiscovered),
      Math.max(0, input.gamesImported),
      Math.max(0, input.gamesSkipped),
      Math.max(0, input.gamesErrored),
      Math.max(0, input.rowsWrittenActual),
      input.status,
      input.runId,
    ],
  };
}

/**
 * Step A pre-debit UPSERT: preDelta MUST be strictly >= 0 so VALUES never
 * violates CHECK (rows_written_actual >= 0).
 */
export function buildDailyUsagePreDebitSql(
  dayUtc: string,
  preDelta: number,
  nowMs: number
): { sql: string; params: SqlParam[] } {
  if (!Number.isInteger(preDelta) || preDelta < 0) {
    throw new SafetyError(`Pre-debit delta must be a non-negative integer (got ${preDelta}).`);
  }
  return {
    sql: `
      INSERT INTO hist_daily_usage (
        day_utc, rows_written_actual, games_imported, last_batch_rows_written, updated_at
      ) VALUES (?1, ?2, 0, 0, ?3)
      ON CONFLICT (day_utc) DO UPDATE SET
        rows_written_actual = hist_daily_usage.rows_written_actual + excluded.rows_written_actual,
        updated_at = excluded.updated_at
    `.trim(),
    params: [dayUtc, preDelta, nowMs],
  };
}

/**
 * Step C reconciliation UPDATE: ALWAYS targets the exact UTC day pre-debited
 * in Step A using UPDATE (never INSERT) with MAX(0, ...) so negative
 * reconciliation deltas can never fail CHECK (rows_written_actual >= 0).
 */
export function buildDailyUsageReconcileSql(
  dayUtc: string,
  reconDelta: number,
  gamesImportedDelta: number,
  lastBatchRowsWritten: number,
  nowMs: number
): { sql: string; params: SqlParam[] } {
  if (!Number.isInteger(reconDelta)) {
    throw new SafetyError(`Reconciliation delta must be an integer (got ${reconDelta}).`);
  }
  if (!Number.isInteger(gamesImportedDelta) || gamesImportedDelta < 0) {
    throw new SafetyError(`gamesImportedDelta must be non-negative (got ${gamesImportedDelta}).`);
  }
  if (!Number.isInteger(lastBatchRowsWritten) || lastBatchRowsWritten < 0) {
    throw new SafetyError(`lastBatchRowsWritten must be non-negative (got ${lastBatchRowsWritten}).`);
  }
  return {
    sql: `
      UPDATE hist_daily_usage
      SET
        rows_written_actual = MAX(0, rows_written_actual + ?1),
        games_imported = games_imported + ?2,
        last_batch_rows_written = ?3,
        updated_at = ?4
      WHERE day_utc = ?5
    `.trim(),
    params: [reconDelta, gamesImportedDelta, lastBatchRowsWritten, nowMs, dayUtc],
  };
}

/**
 * Shared daily write ledger SQL builders (migration 0003_model_lab_write_safety.sql).
 * Strictly single-statement atomic queries compatible with Cloudflare D1 HTTP /query.
 */
/**
 * Step L0: Initializes the UTC-day shared ledger row if absent.
 * Seeds collector_rows_actual and total_rows_committed with
 * SHARED_LEDGER_INIT_UPPER_BOUND so the INSERT write is conservatively
 * accounted for immediately — even if Step L1 fails or loses a concurrent race.
 * If the row already exists, OR IGNORE performs 0 writes and leaves values untouched.
 */
export function buildSharedLedgerInitSql(
  dayUtc: string,
  nowMs: number
): { sql: string; params: SqlParam[] } {
  return {
    sql: `
      INSERT OR IGNORE INTO mlab_daily_write_ledger (
        day_utc, mlab_rows_reserved, mlab_rows_actual,
        collector_rows_reserved, collector_rows_actual,
        total_rows_committed, updated_at
      ) VALUES (?1, 0, 0, 0, ?2, ?2, ?3)
    `.trim(),
    params: [dayUtc, SHARED_LEDGER_INIT_UPPER_BOUND, nowMs],
  };
}

/**
 * Resolves the authoritative collector committed usage without permanently
 * latching another concurrent collector's temporary pre-debit:
 * - While hist_daily_usage is absent or 0 (e.g., only Step L0 ran), preserves
 *   collector_rows_actual (so the Step L0 init write is never dropped).
 * - Once hist_daily_usage.rows_written_actual > 0, mirrors it directly
 *   (no MAX high-water mark latch).
 */
const COLLECTOR_ACTUAL_SYNC_EXPR = `
  CASE
    WHEN COALESCE((SELECT rows_written_actual FROM hist_daily_usage WHERE day_utc = ?1), 0) > 0
      THEN (SELECT rows_written_actual FROM hist_daily_usage WHERE day_utc = ?1)
    ELSE collector_rows_actual
  END
`.trim();

export function buildSharedLedgerCollectorReserveSql(
  dayUtc: string,
  reserveDelta: number,
  reserveExtraHeadroom: number,
  dailyWriteCap: number,
  nowMs: number
): { sql: string; params: SqlParam[] } {
  if (!Number.isInteger(reserveDelta) || reserveDelta < 0) {
    throw new SafetyError(`Shared ledger reserveDelta must be non-negative (got ${reserveDelta}).`);
  }
  if (!Number.isInteger(reserveExtraHeadroom) || reserveExtraHeadroom < 0) {
    throw new SafetyError(
      `Shared ledger reserveExtraHeadroom must be non-negative (got ${reserveExtraHeadroom}).`
    );
  }
  return {
    sql: `
      UPDATE mlab_daily_write_ledger
      SET
        collector_rows_reserved = collector_rows_reserved + ?2,
        collector_rows_actual = ${COLLECTOR_ACTUAL_SYNC_EXPR},
        total_rows_committed = (
          mlab_rows_reserved
          + collector_rows_reserved + ?2
          + MAX(
              ${COLLECTOR_ACTUAL_SYNC_EXPR},
              COALESCE((SELECT rows_written_actual FROM hist_daily_usage WHERE day_utc = ?1), 0)
            )
        ),
        updated_at = ?3
      WHERE day_utc = ?1
        AND (
          mlab_rows_reserved
          + collector_rows_reserved + ?2
          + MAX(
              collector_rows_actual,
              COALESCE((SELECT rows_written_actual FROM hist_daily_usage WHERE day_utc = ?1), 0)
            )
        ) + ?4 <= ?5
    `.trim(),
    params: [dayUtc, reserveDelta, nowMs, reserveExtraHeadroom, dailyWriteCap],
  };
}

/**
 * Step L1b: Transfers the portion of collector_rows_reserved that is now
 * durably represented in hist_daily_usage (immediately after Step A succeeds),
 * leaving only the unapplied residual (preRes.rowsWritten) in collector_rows_reserved.
 * Eliminates double counting across Step B, Step C, and post-Step-A failures.
 */
export function buildSharedLedgerCollectorTransferSql(
  dayUtc: string,
  transferRelease: number,
  nowMs: number
): { sql: string; params: SqlParam[] } {
  if (!Number.isInteger(transferRelease) || transferRelease < 0) {
    throw new SafetyError(
      `Shared ledger transferRelease must be non-negative (got ${transferRelease}).`
    );
  }
  return {
    sql: `
      UPDATE mlab_daily_write_ledger
      SET
        collector_rows_reserved = MAX(0, collector_rows_reserved - ?2),
        collector_rows_actual = ${COLLECTOR_ACTUAL_SYNC_EXPR},
        total_rows_committed = (
          mlab_rows_reserved
          + MAX(0, collector_rows_reserved - ?2)
          + ${COLLECTOR_ACTUAL_SYNC_EXPR}
        ),
        updated_at = ?3
      WHERE day_utc = ?1
    `.trim(),
    params: [dayUtc, transferRelease, nowMs],
  };
}

export function buildSharedLedgerCollectorReconcileSql(
  dayUtc: string,
  reservedToRelease: number,
  nowMs: number
): { sql: string; params: SqlParam[] } {
  if (!Number.isInteger(reservedToRelease) || reservedToRelease < 0) {
    throw new SafetyError(
      `Shared ledger reservedToRelease must be non-negative (got ${reservedToRelease}).`
    );
  }
  return {
    sql: `
      UPDATE mlab_daily_write_ledger
      SET
        collector_rows_reserved = MAX(0, collector_rows_reserved - ?2),
        collector_rows_actual = ${COLLECTOR_ACTUAL_SYNC_EXPR},
        total_rows_committed = (
          mlab_rows_reserved
          + MAX(0, collector_rows_reserved - ?2)
          + ${COLLECTOR_ACTUAL_SYNC_EXPR}
        ),
        updated_at = ?3
      WHERE day_utc = ?1
    `.trim(),
    params: [dayUtc, reservedToRelease, nowMs],
  };
}

// ============================================================================
// Duplicate Player Deduplication / Quarantine
// ============================================================================

function playerContentSignature(r: ParsedPlayerGameRow): string {
  return JSON.stringify({
    teamId: r.teamId,
    oppTeamId: r.oppTeamId,
    isHome: r.isHome,
    playerStatus: r.playerStatus,
    didNotPlay: r.didNotPlay,
    starter: r.starter,
    ejected: r.ejected,
    espnActiveFlag: r.espnActiveFlag,
    rawReason: r.rawReason,
    minRaw: r.minRaw,
    structureComplete: r.structureComplete,
    valuesComplete: r.valuesComplete,
    missingRequiredFields: r.missingRequiredFields,
    missingOptionalFields: r.missingOptionalFields,
    min: r.min,
    pts: r.pts,
    fgm: r.fgm,
    fga: r.fga,
    tpm: r.tpm,
    tpa: r.tpa,
    ftm: r.ftm,
    fta: r.fta,
    reb: r.reb,
    oreb: r.oreb,
    dreb: r.dreb,
    ast: r.ast,
    tov: r.tov,
    stl: r.stl,
    blk: r.blk,
    pf: r.pf,
    plusMinus: r.plusMinus,
  });
}

export function deduplicatePlayerRows(rows: ParsedPlayerGameRow[]): {
  safeRows: ParsedPlayerGameRow[];
  dedupedPlayerIds: string[];
  quarantinedPlayerIds: string[];
  warnings: string[];
} {
  const byId = new Map<string, ParsedPlayerGameRow[]>();
  for (const row of rows) {
    const list = byId.get(row.playerId) || [];
    list.push(row);
    byId.set(row.playerId, list);
  }

  const safeRows: ParsedPlayerGameRow[] = [];
  const dedupedPlayerIds: string[] = [];
  const quarantinedPlayerIds: string[] = [];
  const warnings: string[] = [];

  for (const [playerId, list] of byId.entries()) {
    if (list.length === 1) {
      safeRows.push(list[0]);
      continue;
    }
    const sigs = new Set(list.map(playerContentSignature));
    if (sigs.size === 1) {
      safeRows.push(list[0]);
      dedupedPlayerIds.push(playerId);
      warnings.push(`deduped_identical_duplicate_player_${playerId}`);
    } else {
      quarantinedPlayerIds.push(playerId);
      warnings.push(`quarantined_conflicting_duplicate_player_${playerId}`);
    }
  }

  return { safeRows, dedupedPlayerIds, quarantinedPlayerIds, warnings };
}

// ============================================================================
// Daily Budget Tracker (Pre-Debit + Same-Day UPDATE Reconciliation)
// ============================================================================

export class DailyBudgetTracker {
  private currentDay: string | null = null;
  private histUsedToday = 0;
  private usedToday = 0;
  private pendingDelta = 0;
  private pendingLedgerDelta = 0;
  private sharedLedgerVerified = false;
  private totalRowsWritten = 0;
  readonly dayTotals = new Map<string, number>();

  constructor(
    private readonly d1: D1Client,
    private readonly dailyWriteCap: number,
    private readonly nowImpl: () => number
  ) {}

  get totalActualRowsWritten(): number {
    return this.totalRowsWritten;
  }

  /**
   * Conservative carry buffer currently retained in hist_daily_usage above
   * returned meta.rows_written (hist_daily_usage reconcile carry + shared
   * ledger reconcile carry).
   */
  get usageCarryBuffer(): number {
    return Math.max(0, -this.pendingDelta) + Math.max(0, -this.pendingLedgerDelta);
  }

  /**
   * Fails closed with a clear SafetyError if migration 0003 has not been applied.
   */
  private async ensureSharedLedgerAvailable(): Promise<void> {
    if (this.sharedLedgerVerified) return;
    let res: D1QueryMetrics;
    try {
      res = await this.d1.query(
        `SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'mlab_daily_write_ledger'`,
        [],
        'verify_shared_ledger_table'
      );
    } catch (err) {
      throw new SafetyError(
        `Failed to verify shared daily write ledger table "mlab_daily_write_ledger" (migration 0003): ${
          err instanceof Error ? err.message : String(err)
        }`
      );
    }
    if (!Array.isArray(res.results) || res.results.length === 0) {
      throw new SafetyError(
        'Shared daily write ledger table "mlab_daily_write_ledger" is missing. Apply migration 0003_model_lab_write_safety.sql before running the collector.'
      );
    }
    this.sharedLedgerVerified = true;
  }

  private parseNonNegInt(rawVal: unknown, label: string): number {
    if (rawVal === undefined || rawVal === null) return 0;
    if (typeof rawVal === 'number' && Number.isFinite(rawVal) && rawVal >= 0) {
      return Math.floor(rawVal);
    }
    throw new MeteringError(`Invalid ${label}: ${String(rawVal)}`);
  }

  private async refreshCombinedUsage(dayUtc: string): Promise<void> {
    await this.ensureSharedLedgerAvailable();

    const usageRes = await this.d1.query(
      'SELECT rows_written_actual FROM hist_daily_usage WHERE day_utc = ?1',
      [dayUtc],
      `read_daily_usage_${dayUtc}`
    );
    const histVal = this.parseNonNegInt(
      usageRes.results[0]?.rows_written_actual,
      'hist_daily_usage.rows_written_actual'
    );

    const ledgerRes = await this.d1.query(
      `SELECT mlab_rows_reserved, collector_rows_reserved, collector_rows_actual
       FROM mlab_daily_write_ledger
       WHERE day_utc = ?1`,
      [dayUtc],
      `read_shared_ledger_${dayUtc}`
    );
    const lRow = ledgerRes.results[0];
    const mlabReserved = this.parseNonNegInt(
      lRow?.mlab_rows_reserved,
      'mlab_daily_write_ledger.mlab_rows_reserved'
    );
    const collectorReserved = this.parseNonNegInt(
      lRow?.collector_rows_reserved,
      'mlab_daily_write_ledger.collector_rows_reserved'
    );
    const collectorActual = this.parseNonNegInt(
      lRow?.collector_rows_actual,
      'mlab_daily_write_ledger.collector_rows_actual'
    );

    const isNewDay = this.currentDay !== dayUtc;
    this.histUsedToday = histVal;
    // Use the greater of ledger collector_rows_actual and hist_daily_usage to avoid double counting.
    this.usedToday = mlabReserved + collectorReserved + Math.max(collectorActual, histVal);
    this.currentDay = dayUtc;
    if (isNewDay) {
      this.pendingDelta = 0;
      this.pendingLedgerDelta = 0;
    }
    this.dayTotals.set(dayUtc, this.histUsedToday);
  }

  private assertWithinBound(value: number, upperBound: number, label: string): void {
    if (value > upperBound) {
      throw new MeteringError(
        `[${label}] Actual D1 meta.rows_written (${value}) exceeded upper bound (${upperBound}). Aborting without refund.`
      );
    }
  }

  async hasHeadroom(requiredWrites: number): Promise<boolean> {
    const dayUtc = utcDayString(this.nowImpl());
    await this.refreshCombinedUsage(dayUtc);
    return this.usedToday + requiredWrites <= this.dailyWriteCap;
  }

  /**
   * Executes a pre-debited, atomically reserved, and same-day reconciled write unit
   * participating in BOTH mlab_daily_write_ledger (shared with Model Lab) and
   * hist_daily_usage (collector accounting ledger).
   */
  async executeBudgetedUnit<T>(opts: {
    upperBound: number;
    reserveExtra?: number;
    gamesImportedDelta?: number;
    label: string;
    runUnit: () => Promise<{ actualBatchWrites: number; value: T }>;
  }): Promise<{ ok: true; value: T; actualBatchWrites: number } | { ok: false; reason: 'quota' }> {
    const batchDay = utcDayString(this.nowImpl());
    await this.refreshCombinedUsage(batchDay);

    const reserveExtra = opts.reserveExtra ?? 0;
    const unitReserve =
      opts.upperBound + USAGE_WRITE_UPPER_BOUND * 2 + SHARED_LEDGER_OVERHEAD_UPPER_BOUND;
    const reserveNeeded = unitReserve + reserveExtra;
    if (this.usedToday + reserveNeeded > this.dailyWriteCap) {
      return { ok: false, reason: 'quota' };
    }

    // Step L0: Ensure shared ledger row exists for batchDay (idempotent; 0 writes after first call)
    const initSql = buildSharedLedgerInitSql(batchDay, this.nowImpl());
    const initRes = await this.d1.query(
      initSql.sql,
      initSql.params,
      `${opts.label}_shared_ledger_init`
    );
    this.assertWithinBound(
      initRes.rowsWritten,
      SHARED_LEDGER_INIT_UPPER_BOUND,
      `${opts.label}_shared_ledger_init`
    );
    this.totalRowsWritten += initRes.rowsWritten;

    // Step L1: Atomic conditional reservation in mlab_daily_write_ledger.
    // Prevents concurrent collector processes and Model Lab requests from exceeding dailyWriteCap.
    const reserveSql = buildSharedLedgerCollectorReserveSql(
      batchDay,
      unitReserve,
      reserveExtra,
      this.dailyWriteCap,
      this.nowImpl()
    );
    const reserveRes = await this.d1.query(
      reserveSql.sql,
      reserveSql.params,
      `${opts.label}_shared_ledger_reserve`
    );
    this.assertWithinBound(
      reserveRes.rowsWritten,
      SHARED_LEDGER_RESERVE_UPPER_BOUND,
      `${opts.label}_shared_ledger_reserve`
    );
    this.totalRowsWritten += reserveRes.rowsWritten;

    if (reserveRes.changes !== 1) {
      // Another process or Model Lab consumed the remaining budget concurrently.
      return { ok: false, reason: 'quota' };
    }
    this.usedToday += unitReserve;

    // Step A: Pre-debit strictly non-negative amount in hist_daily_usage BEFORE running batch writes.
    // Includes actual initRes + reserveRes writes plus conservative bounds for Step L1b (transfer)
    // and Step L2 (reconcile) so hist_daily_usage.rows_written_actual === totalActualRowsWritten + usageCarryBuffer
    // holds identically once Step L2 completes.
    const preDelta =
      opts.upperBound +
      USAGE_WRITE_UPPER_BOUND +
      initRes.rowsWritten +
      reserveRes.rowsWritten +
      SHARED_LEDGER_TRANSFER_UPPER_BOUND +
      SHARED_LEDGER_RECONCILE_UPPER_BOUND +
      this.pendingDelta +
      this.pendingLedgerDelta;
    const preSql = buildDailyUsagePreDebitSql(batchDay, preDelta, this.nowImpl());
    const preRes = await this.d1.query(preSql.sql, preSql.params, `${opts.label}_pre_debit`);
    this.assertWithinBound(preRes.rowsWritten, USAGE_WRITE_UPPER_BOUND, `${opts.label}_pre_debit`);
    this.totalRowsWritten += preRes.rowsWritten;
    this.histUsedToday += preDelta;
    this.pendingDelta = preRes.rowsWritten - USAGE_WRITE_UPPER_BOUND;
    this.dayTotals.set(batchDay, this.histUsedToday);

    // Step L1b: Immediately transfer the portion now durably represented in hist_daily_usage
    // out of collector_rows_reserved, leaving only residualReserve (= preRes.rowsWritten).
    // Ordering Step A -> Step L1b ensures zero budget gap: if Step L1b fails before reaching D1,
    // both records remain held conservatively rather than risking over-allocation.
    const residualReserve = Math.min(unitReserve, preRes.rowsWritten);
    const transferRelease = unitReserve - residualReserve;
    const transferSql = buildSharedLedgerCollectorTransferSql(
      batchDay,
      transferRelease,
      this.nowImpl()
    );
    const transferRes = await this.d1.query(
      transferSql.sql,
      transferSql.params,
      `${opts.label}_shared_ledger_transfer`
    );
    this.assertWithinBound(
      transferRes.rowsWritten,
      SHARED_LEDGER_TRANSFER_UPPER_BOUND,
      `${opts.label}_shared_ledger_transfer`
    );
    this.totalRowsWritten += transferRes.rowsWritten;
    const transferDelta = transferRes.rowsWritten - SHARED_LEDGER_TRANSFER_UPPER_BOUND;

    // Step B: Execute actual writes (if this throws or exceeds bound, hist_daily_usage pre-debit
    // and the tiny residualReserve remain held with zero refund and zero full-unit double counting!)
    const { actualBatchWrites, value } = await opts.runUnit();
    this.assertWithinBound(actualBatchWrites, opts.upperBound, opts.label);
    this.totalRowsWritten += actualBatchWrites;

    // Step C: Reconcile hist_daily_usage on the EXACT SAME batchDay via safe UPDATE (never INSERT)
    const reconDelta =
      actualBatchWrites - opts.upperBound + USAGE_WRITE_UPPER_BOUND + this.pendingDelta;
    const reconSql = buildDailyUsageReconcileSql(
      batchDay,
      reconDelta,
      opts.gamesImportedDelta ?? 0,
      actualBatchWrites,
      this.nowImpl()
    );
    const reconRes = await this.d1.query(reconSql.sql, reconSql.params, `${opts.label}_reconcile`);
    this.assertWithinBound(reconRes.rowsWritten, USAGE_WRITE_UPPER_BOUND, `${opts.label}_reconcile`);
    this.totalRowsWritten += reconRes.rowsWritten;
    this.histUsedToday = Math.max(0, this.histUsedToday + reconDelta);
    this.pendingDelta = reconRes.rowsWritten - USAGE_WRITE_UPPER_BOUND;
    this.dayTotals.set(batchDay, this.histUsedToday);

    // Step L2: Reconcile shared ledger on the EXACT SAME batchDay (release residualReserve,
    // sync collector_rows_actual directly from hist_daily_usage without high-water latching).
    // If Step L2 throws, residualReserve remains held conservatively (no refund).
    const ledgerReconSql = buildSharedLedgerCollectorReconcileSql(
      batchDay,
      residualReserve,
      this.nowImpl()
    );
    const ledgerReconRes = await this.d1.query(
      ledgerReconSql.sql,
      ledgerReconSql.params,
      `${opts.label}_shared_ledger_reconcile`
    );
    this.assertWithinBound(
      ledgerReconRes.rowsWritten,
      SHARED_LEDGER_RECONCILE_UPPER_BOUND,
      `${opts.label}_shared_ledger_reconcile`
    );
    this.totalRowsWritten += ledgerReconRes.rowsWritten;
    this.pendingLedgerDelta =
      transferDelta + (ledgerReconRes.rowsWritten - SHARED_LEDGER_RECONCILE_UPPER_BOUND);

    return { ok: true, value, actualBatchWrites };
  }
}

// ============================================================================
// ESPN Fetching (1 req/s pacing, timeout, 429 Retry-After, 5xx backoff)
// ============================================================================

export type EspnFetchResult =
  | { ok: true; status: 200; summary: RawEspnSummary }
  | { ok: false; kind: 'rate_limit'; status: 429; error: string }
  | { ok: false; kind: 'transient'; status: number | null; error: string }
  | { ok: false; kind: 'permanent'; status: number | null; error: string };

export function parseRetryAfterMs(headerVal: string | null, nowMs: number): number {
  if (!headerVal) return 0;
  const trimmed = headerVal.trim();
  if (/^\d+$/.test(trimmed)) {
    return Math.min(Number(trimmed) * 1000, MAX_RETRY_AFTER_MS);
  }
  const dateMs = Date.parse(trimmed);
  if (Number.isFinite(dateMs)) {
    return Math.max(0, Math.min(dateMs - nowMs, MAX_RETRY_AFTER_MS));
  }
  return 0;
}

export class EspnPacer {
  private lastCompletedAt = 0;

  constructor(
    private readonly pacingMs: number,
    private readonly sleepImpl: (ms: number) => Promise<void>,
    private readonly nowImpl: () => number
  ) {}

  async wait(extraDelayMs = 0): Promise<void> {
    const now = this.nowImpl();
    const minWait =
      this.lastCompletedAt > 0 ? Math.max(0, this.lastCompletedAt + this.pacingMs - now) : 0;
    const delay = Math.max(minWait, extraDelayMs);
    if (delay > 0) {
      await this.sleepImpl(delay);
    }
  }

  markCompleted(): void {
    this.lastCompletedAt = this.nowImpl();
  }
}

export type EspnJsonFetchResult<T = unknown> =
  | { ok: true; status: 200; data: T }
  | { ok: false; kind: 'rate_limit'; status: 429; error: string }
  | { ok: false; kind: 'transient'; status: number | null; error: string }
  | { ok: false; kind: 'permanent'; status: number | null; error: string };

export interface EspnRequestOptions {
  pacer: EspnPacer;
  fetchImpl: typeof fetch;
  sleepImpl: (ms: number) => Promise<void>;
  nowImpl: () => number;
  timeoutMs: number;
  maxRetries: number;
  baseBackoffMs: number;
}

export async function fetchEspnJsonWithRetry<T = unknown>(
  url: string,
  opts: EspnRequestOptions
): Promise<EspnJsonFetchResult<T>> {
  for (let attempt = 0; attempt <= opts.maxRetries; attempt++) {
    await opts.pacer.wait();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), opts.timeoutMs);

    let outcome: EspnJsonFetchResult<T> | null = null;
    let sleepAfterMs = 0;

    try {
      const res = await opts.fetchImpl(url, {
        method: 'GET',
        headers: {
          Accept: 'application/json',
          'User-Agent': 'LegPickerHistoryCollector/1.0',
        },
        signal: controller.signal,
      });

      if (res.status === 200) {
        try {
          const data = (await res.json()) as unknown;
          if (!data || typeof data !== 'object' || Array.isArray(data)) {
            outcome = { ok: false, kind: 'permanent', status: 200, error: 'invalid_json_root' };
          } else {
            outcome = { ok: true, status: 200, data: data as T };
          }
        } catch (err) {
          outcome = {
            ok: false,
            kind: 'permanent',
            status: 200,
            error: `invalid_json: ${err instanceof Error ? err.message : String(err)}`,
          };
        }
      } else if (res.status === 429) {
        const retryAfterMs = parseRetryAfterMs(res.headers.get('retry-after'), opts.nowImpl());
        if (attempt < opts.maxRetries) {
          sleepAfterMs = Math.max(retryAfterMs, opts.baseBackoffMs * Math.pow(2, attempt));
        } else {
          outcome = {
            ok: false,
            kind: 'rate_limit',
            status: 429,
            error: `http_429_exhausted_after_${opts.maxRetries + 1}_attempts`,
          };
        }
      } else if (res.status >= 500 && res.status <= 599) {
        if (attempt < opts.maxRetries) {
          sleepAfterMs = opts.baseBackoffMs * Math.pow(2, attempt);
        } else {
          outcome = {
            ok: false,
            kind: 'transient',
            status: res.status,
            error: `http_${res.status}_exhausted_after_${opts.maxRetries + 1}_attempts`,
          };
        }
      } else {
        // 400, 401, 403, 404, 410, 422, etc. are permanent errors — do not retry.
        outcome = {
          ok: false,
          kind: 'permanent',
          status: res.status,
          error: `http_${res.status}_permanent`,
        };
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (attempt < opts.maxRetries) {
        sleepAfterMs = opts.baseBackoffMs * Math.pow(2, attempt);
      } else {
        outcome = { ok: false, kind: 'transient', status: null, error: `network_or_timeout: ${msg}` };
      }
    } finally {
      clearTimeout(timer);
      opts.pacer.markCompleted();
    }

    if (outcome !== null) {
      return outcome;
    }
    if (sleepAfterMs > 0) {
      await opts.sleepImpl(sleepAfterMs);
    }
  }

  return { ok: false, kind: 'transient', status: null, error: 'unexpected_retry_exit' };
}

export async function fetchEspnSummaryWithRetry(
  eventId: string,
  opts: EspnRequestOptions
): Promise<EspnFetchResult> {
  const url = `https://site.api.espn.com/apis/site/v2/sports/basketball/nba/summary?event=${encodeURIComponent(eventId)}`;
  const res = await fetchEspnJsonWithRetry<RawEspnSummary>(url, opts);
  if (!res.ok) return res;
  return { ok: true, status: 200, summary: res.data };
}

// ============================================================================
// ESPN Historical Season Schedule Discovery (2021-22..2025-26, types 2/3/5)
// ============================================================================

function toValidSeasonYear(raw: unknown): number | null {
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 2000 || n > 2100) return null;
  return n;
}

function toValidSeasonType(raw: unknown): 2 | 3 | 5 | null {
  const n = Number(raw);
  if (n === 2 || n === 3 || n === 5) return n;
  return null;
}

function toValidIsoDate(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const ms = Date.parse(trimmed);
  if (!Number.isFinite(ms)) return null;
  return trimmed;
}

export function parseEspnTeamsList(raw: unknown): Array<{ teamId: string; abbr: string }> {
  const root = raw as {
    sports?: Array<{
      leagues?: Array<{
        teams?: Array<{
          team?: { id?: string | number; abbreviation?: string };
        }>;
      }>;
    }>;
  };
  const entries = root?.sports?.[0]?.leagues?.[0]?.teams;
  if (!Array.isArray(entries)) return [];

  const byId = new Map<string, string>();
  for (const entry of entries) {
    const teamId = entry?.team?.id != null ? String(entry.team.id).trim() : '';
    if (!/^\d+$/.test(teamId)) continue;
    const abbr = String(entry?.team?.abbreviation || '').trim();
    if (!byId.has(teamId)) byId.set(teamId, abbr);
  }
  return Array.from(byId.entries())
    .map(([teamId, abbr]) => ({ teamId, abbr }))
    .sort((a, b) => Number(a.teamId) - Number(b.teamId));
}

/**
 * Parses an ESPN `teams/{teamId}/schedule?season={year}&seasontype={type}` response.
 *
 * Verified live ESPN quirks handled explicitly:
 *   - Top-level `data.season` is the CURRENT season (never used here!).
 *   - Individual `event.season` omits `type` on schedule responses, so
 *     `requestedSeason.type` (validated against 2|3|5) is authoritative.
 *   - Game status lives at `event.competitions[0].status.type.name`.
 *   - Teams that missed play-in/playoffs return `events: []` with `requestedSeason: null`.
 *   - Preseason (type 1) or mismatched season years are strictly rejected.
 */
export function parseEspnTeamScheduleEvents(
  raw: unknown,
  requestedSeasonYear: number,
  requestedSeasonType: 2 | 3 | 5
): {
  events: DiscoveredScheduleEvent[];
  rawCount: number;
  skippedCount: number;
} {
  const root = raw as {
    requestedSeason?: { year?: number | string; type?: number | string } | null;
    events?: Array<{
      id?: string | number;
      date?: string;
      season?: { year?: number | string; type?: number | string };
      status?: { type?: { name?: string } };
      competitions?: Array<{
        id?: string | number;
        date?: string;
        status?: { type?: { name?: string } };
      }>;
    }>;
  };
  const rawEvents = Array.isArray(root?.events) ? root.events : [];
  if (rawEvents.length === 0) {
    return { events: [], rawCount: 0, skippedCount: 0 };
  }

  const reqYear = toValidSeasonYear(root?.requestedSeason?.year);
  const reqTypeRaw = root?.requestedSeason?.type;
  const reqType = reqTypeRaw !== undefined && reqTypeRaw !== null ? Number(reqTypeRaw) : requestedSeasonType;

  // Reject entire response if ESPN echoed an unsupported season type (e.g. preseason=1) or mismatched year
  if (reqType !== 2 && reqType !== 3 && reqType !== 5) {
    return { events: [], rawCount: rawEvents.length, skippedCount: rawEvents.length };
  }
  if (reqYear !== null && reqYear !== requestedSeasonYear) {
    return { events: [], rawCount: rawEvents.length, skippedCount: rawEvents.length };
  }

  const out: DiscoveredScheduleEvent[] = [];
  let skippedCount = 0;

  for (const ev of rawEvents) {
    const eventId = String(ev?.id ?? ev?.competitions?.[0]?.id ?? '').trim();
    if (!/^\d+$/.test(eventId)) {
      skippedCount++;
      continue;
    }

    // If individual event carries season.type, enforce it strictly (blocks preseason=1)
    if (ev?.season?.type !== undefined && ev?.season?.type !== null) {
      const evType = toValidSeasonType(ev.season.type);
      if (evType === null || evType !== reqType) {
        skippedCount++;
        continue;
      }
    }

    const evYear =
      ev?.season?.year !== undefined && ev?.season?.year !== null
        ? toValidSeasonYear(ev.season.year)
        : reqYear ?? requestedSeasonYear;
    if (evYear === null || evYear !== requestedSeasonYear) {
      skippedCount++;
      continue;
    }

    const comp = ev?.competitions?.[0];
    const scheduledDateUtc = toValidIsoDate(comp?.date) ?? toValidIsoDate(ev?.date);
    const statusRaw = String(comp?.status?.type?.name ?? ev?.status?.type?.name ?? '').trim();
    const scheduleStatus = statusRaw || null;

    out.push({
      eventId,
      seasonYear: evYear,
      seasonType: reqType,
      scheduledDateUtc,
      scheduleStatus,
    });
  }

  return { events: out, rawCount: rawEvents.length, skippedCount };
}

export function sortDiscoveredEvents(events: DiscoveredScheduleEvent[]): DiscoveredScheduleEvent[] {
  return [...events].sort((a, b) => {
    const da = a.scheduledDateUtc ?? '9999-12-31T23:59:59Z';
    const db = b.scheduledDateUtc ?? '9999-12-31T23:59:59Z';
    if (da !== db) return da < db ? -1 : 1;
    return a.eventId < b.eventId ? -1 : a.eventId > b.eventId ? 1 : 0;
  });
}

export async function discoverHistoricalScheduleEvents(
  opts: EspnRequestOptions & {
    seasonYears: number[];
    seasonTypes?: readonly (2 | 3 | 5)[];
    log?: (msg: string) => void;
  }
): Promise<{
  events: DiscoveredScheduleEvent[];
  summary: DiscoverySummary;
  pausedRateLimit: boolean;
  warnings: string[];
}> {
  const seasonTypes = (opts.seasonTypes ?? SUPPORTED_SEASON_TYPES).filter(
    (t): t is 2 | 3 | 5 => t === 2 || t === 3 || t === 5
  );
  const warnings: string[] = [];
  const log = opts.log || (() => {});

  const summary: DiscoverySummary = {
    seasonsRequested: [...opts.seasonYears],
    seasonTypesRequested: [...seasonTypes],
    teamsDiscovered: 0,
    scheduleRequestsSucceeded: 0,
    scheduleRequestsFailed: 0,
    totalRawEventsSeen: 0,
    preseasonOrInvalidSkipped: 0,
    duplicatesCollapsed: 0,
    uniqueEventsDiscovered: 0,
    eventsSelected: 0,
    eventsQueued: 0,
    eventsAlreadyCurrent: 0,
    eventsBySeason: {},
    eventsBySeasonType: {},
    eventsByScheduleStatus: {},
  };

  const teamsUrl = 'https://site.api.espn.com/apis/site/v2/sports/basketball/nba/teams?limit=50';
  const teamsRes = await fetchEspnJsonWithRetry(teamsUrl, opts);
  if (!teamsRes.ok) {
    warnings.push(`teams_list_failed: ${teamsRes.error}`);
    return {
      events: [],
      summary,
      pausedRateLimit: teamsRes.kind === 'rate_limit',
      warnings,
    };
  }

  const teams = parseEspnTeamsList(teamsRes.data);
  summary.teamsDiscovered = teams.length;
  if (teams.length === 0) {
    warnings.push('teams_list_empty');
    return { events: [], summary, pausedRateLimit: false, warnings };
  }

  const byEventId = new Map<string, DiscoveredScheduleEvent>();
  let pausedRateLimit = false;

  outer: for (const seasonYear of opts.seasonYears) {
    for (const seasonType of seasonTypes) {
      for (const team of teams) {
        const url =
          `https://site.api.espn.com/apis/site/v2/sports/basketball/nba/teams/` +
          `${encodeURIComponent(team.teamId)}/schedule?season=${encodeURIComponent(String(seasonYear))}` +
          `&seasontype=${encodeURIComponent(String(seasonType))}`;

        const res = await fetchEspnJsonWithRetry(url, opts);
        if (!res.ok) {
          summary.scheduleRequestsFailed++;
          warnings.push(
            `schedule_failed_${seasonYear}_t${seasonType}_team${team.teamId}: ${res.error}`
          );
          if (res.kind === 'rate_limit') {
            pausedRateLimit = true;
            log(`STOP: ESPN 429 rate limit during discovery at ${seasonYear} t${seasonType} team ${team.teamId}.`);
            break outer;
          }
          continue;
        }

        summary.scheduleRequestsSucceeded++;
        const parsed = parseEspnTeamScheduleEvents(res.data, seasonYear, seasonType);
        summary.totalRawEventsSeen += parsed.rawCount;
        summary.preseasonOrInvalidSkipped += parsed.skippedCount;

        for (const ev of parsed.events) {
          const existing = byEventId.get(ev.eventId);
          if (!existing) {
            byEventId.set(ev.eventId, ev);
          } else {
            summary.duplicatesCollapsed++;
            // Merge non-null metadata without overwriting valid fields with null
            byEventId.set(ev.eventId, {
              eventId: existing.eventId,
              seasonYear: existing.seasonYear,
              seasonType: existing.seasonType,
              scheduledDateUtc: existing.scheduledDateUtc ?? ev.scheduledDateUtc,
              scheduleStatus:
                ev.scheduleStatus === 'STATUS_FINAL'
                  ? 'STATUS_FINAL'
                  : existing.scheduleStatus ?? ev.scheduleStatus,
            });
          }
        }
      }
    }
  }

  const events = sortDiscoveredEvents(Array.from(byEventId.values()));
  summary.uniqueEventsDiscovered = events.length;
  for (const ev of events) {
    const sy = String(ev.seasonYear);
    const st = String(ev.seasonType);
    const ss = ev.scheduleStatus || 'unknown';
    summary.eventsBySeason[sy] = (summary.eventsBySeason[sy] || 0) + 1;
    summary.eventsBySeasonType[st] = (summary.eventsBySeasonType[st] || 0) + 1;
    summary.eventsByScheduleStatus[ss] = (summary.eventsByScheduleStatus[ss] || 0) + 1;
  }

  return { events, summary, pausedRateLimit, warnings };
}

// ============================================================================
// Collector Entry Point
// ============================================================================

async function writeDiscoveryQueueBatches(opts: {
  selectedEvents: DiscoveredScheduleEvent[];
  budget: DailyBudgetTracker;
  d1: D1Client;
  reserveForRunFinish: number;
  dailyWriteCap: number;
  nowImpl: () => number;
  log: (msg: string) => void;
  discoverySummary: DiscoverySummary;
  runWarnings: string[];
  labelPrefix?: string;
}): Promise<{ pausedQuota: boolean }> {
  const labelPrefix = opts.labelPrefix || 'discover';
  for (let i = 0; i < opts.selectedEvents.length; i += DISCOVER_BATCH_SIZE) {
    const batch = opts.selectedEvents.slice(i, i + DISCOVER_BATCH_SIZE);
    const batchUpperBound = Math.max(
      USAGE_WRITE_UPPER_BOUND,
      batch.length * DISCOVER_WRITES_PER_ROW_BOUND
    );
    const batchRes = await opts.budget.executeBudgetedUnit({
      upperBound: batchUpperBound,
      reserveExtra: opts.reserveForRunFinish,
      gamesImportedDelta: 0,
      label: `${labelPrefix}_queue_batch_${i}`,
      runUnit: async () => {
        const ts = opts.nowImpl();
        let batchWrites = 0;
        let queued = 0;
        let unchanged = 0;
        for (const ev of batch) {
          const stmt = buildQueueDiscoverUpsertSql(ev, ts);
          const r = await opts.d1.query(stmt.sql, stmt.params, `${labelPrefix}_q_${ev.eventId}`);
          batchWrites += r.rowsWritten;
          if (r.changes > 0) queued++;
          else unchanged++;
        }
        return { actualBatchWrites: batchWrites, value: { queued, unchanged } };
      },
    });
    if (!batchRes.ok) {
      opts.runWarnings.push(`paused_quota_${labelPrefix}_at_${i}`);
      opts.log(`STOP: daily write cap (${opts.dailyWriteCap}) reached during ${labelPrefix} batch ${i}.`);
      return { pausedQuota: true };
    }
    opts.discoverySummary.eventsQueued += batchRes.value.queued;
    opts.discoverySummary.eventsAlreadyCurrent += batchRes.value.unchanged;
  }
  return { pausedQuota: false };
}

async function processQueueEventIds(opts: {
  eventIds: string[];
  dryRun: boolean;
  dailyWriteCap: number;
  timeoutMs: number;
  maxRetries: number;
  maxQueueAttempts?: number;
  baseBackoffMs: number;
  reserveForRunFinish: number;
  d1: D1Client | null;
  budget: DailyBudgetTracker | null;
  pacer: EspnPacer;
  fetchImpl: typeof fetch;
  sleepImpl: (ms: number) => Promise<void>;
  nowImpl: () => number;
  log: (msg: string) => void;
  parsedData: ParsedDataSummary;
  outcomes: GameProcessOutcome[];
  runWarnings: string[];
}): Promise<{
  requested: number;
  imported: number;
  skipped: number;
  errored: number;
  status: 'completed' | 'paused_quota' | 'paused_rate_limit';
}> {
  let imported = 0;
  let skipped = 0;
  let errored = 0;
  let phaseStatus: 'completed' | 'paused_quota' | 'paused_rate_limit' = 'completed';

  for (const eventId of opts.eventIds) {
    // Pre-check headroom BEFORE even hitting ESPN
    if (opts.budget) {
      const needed =
        PER_GAME_UPPER_BOUND +
        USAGE_WRITE_UPPER_BOUND * 2 +
        SHARED_LEDGER_OVERHEAD_UPPER_BOUND +
        opts.reserveForRunFinish;
      const ok = await opts.budget.hasHeadroom(needed);
      if (!ok) {
        phaseStatus = 'paused_quota';
        opts.runWarnings.push(`paused_quota_before_${eventId}`);
        opts.log(`STOP: daily write cap (${opts.dailyWriteCap}) reached before event ${eventId}.`);
        break;
      }
    }

    const fetchRes = await fetchEspnSummaryWithRetry(eventId, {
      pacer: opts.pacer,
      fetchImpl: opts.fetchImpl,
      sleepImpl: opts.sleepImpl,
      nowImpl: opts.nowImpl,
      timeoutMs: opts.timeoutMs,
      maxRetries: opts.maxRetries,
      baseBackoffMs: opts.baseBackoffMs,
    });

    if (!fetchRes.ok) {
      if (fetchRes.kind === 'rate_limit') {
        phaseStatus = 'paused_rate_limit';
        errored++;
        opts.outcomes.push({
          eventId,
          status: 'paused_rate_limit',
          actualRowsWritten: 0,
          changesCount: 0,
          warnings: [],
          quarantinedPlayerIds: [],
          dedupedPlayerIds: [],
          error: fetchRes.error,
        });
        if (opts.budget && opts.d1) {
          const rlRes = await opts.budget.executeBudgetedUnit({
            upperBound: USAGE_WRITE_UPPER_BOUND * 2,
            reserveExtra: opts.reserveForRunFinish,
            label: `queue_rate_limit_${eventId}`,
            runUnit: async () => {
              const q = buildQueueUpsertSql(
                {
                  eventId,
                  seasonYear: null,
                  seasonType: null,
                  scheduledDateUtc: null,
                  scheduleStatus: null,
                  state: 'error',
                  lastHttpStatus: fetchRes.status,
                  lastError: fetchRes.error,
                  nextRetryAt: opts.nowImpl() + 15 * 60 * 1000,
                  incrementAttempts: true,
                },
                opts.nowImpl()
              );
              const r = await opts.d1!.query(q.sql, q.params, `queue_rate_limit_${eventId}`);
              return { actualBatchWrites: r.rowsWritten, value: r };
            },
          });
          if (!rlRes.ok) {
            opts.runWarnings.push(`paused_quota_recording_rate_limit_${eventId}`);
          }
        }
        break;
      }

      const qState = fetchRes.kind === 'permanent' ? 'permanent_error' : 'error';
      errored++;
      opts.outcomes.push({
        eventId,
        status: qState,
        actualRowsWritten: 0,
        changesCount: 0,
        warnings: [],
        quarantinedPlayerIds: [],
        dedupedPlayerIds: [],
        error: fetchRes.error,
      });
      if (opts.budget && opts.d1) {
        const res = await opts.budget.executeBudgetedUnit({
          upperBound: USAGE_WRITE_UPPER_BOUND * 2,
          reserveExtra: opts.reserveForRunFinish,
          label: `queue_err_${eventId}`,
          runUnit: async () => {
            const q = buildQueueUpsertSql(
              {
                eventId,
                seasonYear: null,
                seasonType: null,
                scheduledDateUtc: null,
                scheduleStatus: null,
                state: qState,
                lastHttpStatus: fetchRes.status,
                lastError: fetchRes.error,
                nextRetryAt: qState === 'permanent_error' ? 0 : opts.nowImpl() + 60 * 60 * 1000,
                incrementAttempts: true,
                promoteToPermanentAtAttempts:
                  qState === 'error' ? (opts.maxQueueAttempts ?? DEFAULT_MAX_QUEUE_ATTEMPTS) : null,
              },
              opts.nowImpl()
            );
            const r = await opts.d1!.query(q.sql, q.params, `queue_err_${eventId}`);
            return { actualBatchWrites: r.rowsWritten, value: r };
          },
        });
        if (!res.ok) {
          phaseStatus = 'paused_quota';
          break;
        }
      }
      continue;
    }

    const parsed = parseEspnSummaryDetailed(fetchRes.summary, eventId);
    const rawSeasonType = Number(fetchRes.summary.header?.season?.type);
    const isPreseason = rawSeasonType === 1;

    if (isPreseason || !parsed.isHistoricalFinal || !parsed.gameDateUtc || !parsed.gameDayUs) {
      skipped++;
      const reason = isPreseason
        ? 'preseason_excluded'
        : `nonfinal_or_incomplete_metadata(${parsed.statusName || 'unknown'},completed=${parsed.completed})`;
      if (opts.dryRun || !opts.budget || !opts.d1) {
        opts.outcomes.push({
          eventId,
          status: 'skipped_nonfinal',
          actualRowsWritten: 0,
          changesCount: 0,
          warnings: [...parsed.warnings, reason],
          quarantinedPlayerIds: [],
          dedupedPlayerIds: [],
        });
        continue;
      }
      const skipRes = await opts.budget.executeBudgetedUnit({
        upperBound: USAGE_WRITE_UPPER_BOUND * 2,
        reserveExtra: opts.reserveForRunFinish,
        label: `queue_skip_${eventId}`,
        runUnit: async () => {
          const q = buildQueueUpsertSql(
            {
              eventId,
              seasonYear: parsed.seasonYear,
              seasonType: parsed.seasonType,
              scheduledDateUtc: parsed.gameDateUtc,
              scheduleStatus: parsed.statusName || null,
              state: 'skipped_nonfinal',
              lastHttpStatus: 200,
              lastError: reason,
              nextRetryAt: 0,
              incrementAttempts: false,
            },
            opts.nowImpl()
          );
          const r = await opts.d1!.query(q.sql, q.params, `queue_skip_${eventId}`);
          return { actualBatchWrites: r.rowsWritten, value: r };
        },
      });
      opts.outcomes.push({
        eventId,
        status: 'skipped_nonfinal',
        actualRowsWritten: skipRes.ok ? skipRes.actualBatchWrites : 0,
        changesCount: 0,
        warnings: [...parsed.warnings, reason],
        quarantinedPlayerIds: [],
        dedupedPlayerIds: [],
      });
      if (!skipRes.ok) {
        phaseStatus = 'paused_quota';
        break;
      }
      continue;
    }

    // Deduplicate / quarantine duplicate player IDs before any SQL writes
    const dedup = deduplicatePlayerRows(parsed.players);
    const gameWarnings = [...parsed.warnings, ...dedup.warnings];

    if (opts.dryRun || !opts.budget || !opts.d1) {
      accumulateParsedDataSummary(opts.parsedData, parsed);
      imported++;
      opts.outcomes.push({
        eventId,
        status: 'dry_run_final',
        actualRowsWritten: 0,
        changesCount: 0,
        warnings: gameWarnings,
        quarantinedPlayerIds: dedup.quarantinedPlayerIds,
        dedupedPlayerIds: dedup.dedupedPlayerIds,
      });
      continue;
    }

    const writeRes = await opts.budget.executeBudgetedUnit({
      upperBound: PER_GAME_UPPER_BOUND,
      reserveExtra: opts.reserveForRunFinish,
      gamesImportedDelta: 1,
      label: `game_${eventId}`,
      runUnit: async () => {
        const ts = opts.nowImpl();
        let batchWrites = 0;
        let totalChanges = 0;
        let gameRowChanged = false;
        let childRowChanged = false;

        // 1. Teams
        for (const tm of parsed.teams) {
          const stmt = buildTeamUpsertSql(tm, ts);
          gameWarnings.push(...stmt.warnings);
          const r = await opts.d1!.query(stmt.sql, stmt.params, `team_${tm.teamId}_${eventId}`);
          batchWrites += r.rowsWritten;
          totalChanges += r.changes;
        }

        // 2. Game
        const gameStmt = buildGameUpsertSql(parsed, ts);
        const gameR = await opts.d1!.query(gameStmt.sql, gameStmt.params, `game_${eventId}`);
        batchWrites += gameR.rowsWritten;
        totalChanges += gameR.changes;
        if (gameR.changes > 0) gameRowChanged = true;

        // 3. Players (only safe deduplicated/non-quarantined rows)
        for (const pl of dedup.safeRows) {
          const pStmt = buildPlayerUpsertSql(pl, parsed.gameDateUtc!, ts);
          const r = await opts.d1!.query(pStmt.sql, pStmt.params, `player_${pl.playerId}_${eventId}`);
          batchWrites += r.rowsWritten;
          totalChanges += r.changes;
        }

        // 4. Team game stats
        for (const tm of parsed.teams) {
          const tgsStmt = buildTeamGameStatsUpsertSql(parsed, tm, ts);
          const r = await opts.d1!.query(tgsStmt.sql, tgsStmt.params, `tgs_${tm.teamId}_${eventId}`);
          batchWrites += r.rowsWritten;
          totalChanges += r.changes;
          if (r.changes > 0) childRowChanged = true;
        }

        // 5. Player game stats (safe rows only)
        for (const pl of dedup.safeRows) {
          const pgsStmt = buildPlayerGameStatsUpsertSql(parsed, pl, ts);
          const r = await opts.d1!.query(pgsStmt.sql, pgsStmt.params, `pgs_${pl.playerId}_${eventId}`);
          batchWrites += r.rowsWritten;
          totalChanges += r.changes;
          if (r.changes > 0) childRowChanged = true;
        }

        // If a post-final correction changed team/player stats without changing hist_games row,
        // bump hist_games.revision once.
        if (childRowChanged && !gameRowChanged) {
          const revStmt = buildGameRevisionBumpSql(eventId, ts);
          const r = await opts.d1!.query(revStmt.sql, revStmt.params, `game_rev_${eventId}`);
          batchWrites += r.rowsWritten;
          totalChanges += r.changes;
        }

        // 6. Queue status (no-op on unchanged re-import)
        const qStmt = buildQueueUpsertSql(
          {
            eventId,
            seasonYear: parsed.seasonYear,
            seasonType: parsed.seasonType,
            scheduledDateUtc: parsed.gameDateUtc,
            scheduleStatus: parsed.statusName,
            state: 'imported',
            lastHttpStatus: 200,
            lastError: null,
            nextRetryAt: 0,
            incrementAttempts: false,
          },
          ts
        );
        const qR = await opts.d1!.query(qStmt.sql, qStmt.params, `queue_imported_${eventId}`);
        batchWrites += qR.rowsWritten;
        totalChanges += qR.changes;

        return {
          actualBatchWrites: batchWrites,
          value: { batchWrites, totalChanges },
        };
      },
    });

    if (!writeRes.ok) {
      phaseStatus = 'paused_quota';
      opts.runWarnings.push(`paused_quota_writing_${eventId}`);
      break;
    }

    accumulateParsedDataSummary(opts.parsedData, parsed);
    imported++;
    opts.outcomes.push({
      eventId,
      status: 'imported',
      actualRowsWritten: writeRes.actualBatchWrites,
      changesCount: writeRes.value.totalChanges,
      warnings: gameWarnings,
      quarantinedPlayerIds: dedup.quarantinedPlayerIds,
      dedupedPlayerIds: dedup.dedupedPlayerIds,
    });
  }

  return {
    requested: opts.eventIds.length,
    imported,
    skipped,
    errored,
    status: phaseStatus,
  };
}

export async function runHistoryImport(
  config: CollectorConfig,
  deps: CollectorDependencies = {}
): Promise<CollectorRunSummary> {
  const { databaseId, eventIds, dbMode } = validateCollectorConfig(config);
  const fetchImpl = deps.fetchImpl || fetch;
  const sleepImpl = deps.sleepImpl || ((ms) => new Promise<void>((r) => setTimeout(r, ms)));
  const nowImpl = deps.nowImpl || (() => Date.now());
  const log = deps.log || ((msg: string) => console.log(msg));
  const timeoutMs = config.timeoutMs ?? DEFAULT_ESPN_TIMEOUT_MS;
  const maxRetries = config.maxRetries ?? DEFAULT_MAX_RETRIES;
  const baseBackoffMs = config.baseBackoffMs ?? DEFAULT_BASE_BACKOFF_MS;

  const runStartedAt = nowImpl();
  const runId = `${config.mode}_${runStartedAt}_${Math.random().toString(36).slice(2, 8)}`;

  if (config.mode === 'recheck' && eventIds.length === 0) {
    throw new SafetyError('Mode "recheck" requires explicit --event-ids.');
  }
  const maxQueueAttempts = config.maxQueueAttempts ?? DEFAULT_MAX_QUEUE_ATTEMPTS;

  const d1: D1Client | null = config.dryRun
    ? null
    : deps.d1Client ||
      createCloudflareD1HttpClient({
        accountId: config.accountId,
        databaseId,
        apiToken: config.apiToken,
        fetchImpl,
        timeoutMs,
      });

  const budget = d1 ? new DailyBudgetTracker(d1, config.dailyWriteCap, nowImpl) : null;
  const pacer = new EspnPacer(config.pacingMs, sleepImpl, nowImpl);

  const outcomes: GameProcessOutcome[] = [];
  const runWarnings: string[] = [];
  const parsedData = createEmptyParsedDataSummary();
  let gamesImported = 0;
  let gamesSkipped = 0;
  let gamesErrored = 0;
  let finalStatus: DbCollectionRunStatus = 'completed';
  let runRowInserted = false;
  let collectionRunStoredRowsWritten = 0;
  let collectionRunFinishRowsWritten = 0;

  // Reserve budget so the end-of-run hist_collection_runs UPDATE + tracking always fits inside cap
  const reserveForRunFinish = USAGE_WRITE_UPPER_BOUND * 4 + SHARED_LEDGER_OVERHEAD_UPPER_BOUND;

  // For discovery-bearing modes, conservatively verify enough daily write capacity
  // exists for run start + at least one discovery queue batch + run-finish reserve
  // BEFORE writing collection_run_start or issuing any ESPN schedule requests.
  if (budget && d1 && (config.mode === 'discover' || config.mode === 'daily')) {
    const minBatchCount =
      config.mode === 'discover'
        ? Math.min(DISCOVER_BATCH_SIZE, config.maxGames)
        : DISCOVER_BATCH_SIZE;
    const minBatchUpperBound = Math.max(
      USAGE_WRITE_UPPER_BOUND,
      minBatchCount * DISCOVER_WRITES_PER_ROW_BOUND
    );
    const neededForDiscovery =
      USAGE_WRITE_UPPER_BOUND + // collection_run_start upper bound
      USAGE_WRITE_UPPER_BOUND * 2 + // pre_debit + reconcile for collection_run_start
      SHARED_LEDGER_OVERHEAD_UPPER_BOUND + // shared ledger overhead for collection_run_start
      minBatchUpperBound + // at least one discovery batch upper bound
      USAGE_WRITE_UPPER_BOUND * 2 + // pre_debit + reconcile for that batch
      SHARED_LEDGER_OVERHEAD_UPPER_BOUND + // shared ledger overhead for that batch
      reserveForRunFinish;
    const canStartDiscovery = await budget.hasHeadroom(neededForDiscovery);
    if (!canStartDiscovery) {
      log(
        `STOP: insufficient daily write cap before discovery in run ${runId} (need ${neededForDiscovery} writes headroom).`
      );
      const currentSeasonYear = config.seasonYear ?? CURRENT_SEASON_YEAR;
      const makePausedPhase = (): DailyPhaseSummary => ({
        requested: 0,
        imported: 0,
        skipped: 0,
        errored: 0,
        status: 'not_run',
      });
      return {
        runId,
        cliMode: config.mode,
        dbMode,
        dryRun: config.dryRun,
        status: 'paused_quota',
        gamesRequested: eventIds.length,
        gamesImported: 0,
        gamesSkipped: 0,
        gamesErrored: 0,
        totalRowsWrittenActual: budget.totalActualRowsWritten,
        persistedDayUsage: Object.fromEntries(budget.dayTotals),
        writeAccounting: {
          collectionRunStoredRowsWritten: 0,
          collectionRunFinishRowsWritten: 0,
          totalRowsWrittenActual: budget.totalActualRowsWritten,
          finalUsageCarryBuffer: budget.usageCarryBuffer,
        },
        parsedData,
        ...(config.mode === 'daily'
          ? {
              daily: {
                currentSeasonYear,
                historicalSeasonYears: HISTORICAL_SEASON_YEARS.filter(
                  (y) => y !== currentSeasonYear
                ),
                discoveryStatus: 'paused_quota' as const,
                currentSeason: makePausedPhase(),
                retries: makePausedPhase(),
                historicalBackfill: makePausedPhase(),
              },
            }
          : {}),
        outcomes: [],
        warnings: ['insufficient_budget_for_discovery'],
      };
    }
  }

  // Insert hist_collection_runs start row (budgeted!)
  if (budget && d1) {
    const startRes = await budget.executeBudgetedUnit({
      upperBound: USAGE_WRITE_UPPER_BOUND,
      reserveExtra: reserveForRunFinish,
      gamesImportedDelta: 0,
      label: 'collection_run_start',
      runUnit: async () => {
        const stmt = buildCollectionRunInsertSql({ runId, dbMode, startedAt: runStartedAt });
        const r = await d1.query(stmt.sql, stmt.params, 'collection_run_start');
        return { actualBatchWrites: r.rowsWritten, value: r };
      },
    });
    if (!startRes.ok) {
      log(`STOP: insufficient daily write cap before starting run ${runId}.`);
      return {
        runId,
        cliMode: config.mode,
        dbMode,
        dryRun: config.dryRun,
        status: 'paused_quota',
        gamesRequested: eventIds.length,
        gamesImported: 0,
        gamesSkipped: 0,
        gamesErrored: 0,
        totalRowsWrittenActual: budget.totalActualRowsWritten,
        persistedDayUsage: Object.fromEntries(budget.dayTotals),
        writeAccounting: {
          collectionRunStoredRowsWritten: 0,
          collectionRunFinishRowsWritten: 0,
          totalRowsWrittenActual: budget.totalActualRowsWritten,
          finalUsageCarryBuffer: budget.usageCarryBuffer,
        },
        parsedData,
        outcomes: [],
        warnings: ['insufficient_budget_for_run_start'],
      };
    }
    runRowInserted = true;
  }

  let gamesRequested = eventIds.length;
  let discoverySummary: DiscoverySummary | undefined;
  let dailySummary: DailyOrchestrationSummary | undefined;
  let queueEventIds = [...eventIds];

  // --------------------------------------------------------------------------
  // Mode: discover (ESPN teams -> team schedules -> hist_game_queue)
  // --------------------------------------------------------------------------
  if (config.mode === 'discover') {
    const seasonYears =
      config.seasonYear !== undefined && config.seasonYear !== null
        ? [config.seasonYear]
        : [...HISTORICAL_SEASON_YEARS];

    const disc = await discoverHistoricalScheduleEvents({
      pacer,
      fetchImpl,
      sleepImpl,
      nowImpl,
      timeoutMs,
      maxRetries,
      baseBackoffMs,
      seasonYears,
      seasonTypes: SUPPORTED_SEASON_TYPES,
      log,
    });
    discoverySummary = disc.summary;
    runWarnings.push(...disc.warnings);
    const selectedEvents = disc.events.slice(0, config.maxGames);
    discoverySummary.eventsSelected = selectedEvents.length;
    gamesRequested = selectedEvents.length;

    if (disc.pausedRateLimit) {
      finalStatus = 'paused_rate_limit';
    } else if (
      disc.summary.scheduleRequestsFailed > 0 ||
      (disc.summary.teamsDiscovered === 0 && disc.warnings.length > 0)
    ) {
      finalStatus = 'failed';
    }

    if (runRowInserted && budget && d1 && selectedEvents.length > 0) {
      try {
        const batchOutcome = await writeDiscoveryQueueBatches({
          selectedEvents,
          budget,
          d1,
          reserveForRunFinish,
          dailyWriteCap: config.dailyWriteCap,
          nowImpl,
          log,
          discoverySummary,
          runWarnings,
          labelPrefix: 'discover',
        });
        if (batchOutcome.pausedQuota && finalStatus === 'completed') {
          finalStatus = 'paused_quota';
        }
      } catch (err) {
        finalStatus = 'failed';
        const msg = err instanceof Error ? err.message : String(err);
        runWarnings.push(`fatal: ${msg}`);
        log(`FATAL: ${msg}`);
        if (runRowInserted && budget && d1 && !(err instanceof MeteringError)) {
          try {
            const rowsWrittenBeforeFinish = budget.totalActualRowsWritten;
            await budget.executeBudgetedUnit({
              upperBound: USAGE_WRITE_UPPER_BOUND,
              label: 'collection_run_finish_failed',
              runUnit: async () => {
                const stmt = buildCollectionRunFinishSql({
                  runId,
                  finishedAt: nowImpl(),
                  gamesDiscovered: gamesRequested,
                  gamesImported: 0,
                  gamesSkipped: 0,
                  gamesErrored: discoverySummary?.scheduleRequestsFailed ?? 0,
                  rowsWrittenActual: rowsWrittenBeforeFinish,
                  status: 'failed',
                });
                const r = await d1.query(stmt.sql, stmt.params, 'collection_run_finish_failed');
                return { actualBatchWrites: r.rowsWritten, value: r };
              },
            });
          } catch {
            // leave status='running' rather than masking original error
          }
        }
        throw err;
      }
    }

    if (runRowInserted && budget && d1) {
      const discSummary = discoverySummary;
      const rowsWrittenBeforeFinish = budget.totalActualRowsWritten;
      const finishRes = await budget.executeBudgetedUnit({
        upperBound: USAGE_WRITE_UPPER_BOUND,
        label: 'collection_run_finish',
        runUnit: async () => {
          const stmt = buildCollectionRunFinishSql({
            runId,
            finishedAt: nowImpl(),
            gamesDiscovered: gamesRequested,
            gamesImported: 0,
            gamesSkipped: 0,
            gamesErrored: discSummary.scheduleRequestsFailed,
            rowsWrittenActual: rowsWrittenBeforeFinish,
            status: finalStatus,
          });
          const r = await d1.query(stmt.sql, stmt.params, 'collection_run_finish');
          return { actualBatchWrites: r.rowsWritten, value: r };
        },
      });
      if (finishRes.ok) {
        collectionRunStoredRowsWritten = rowsWrittenBeforeFinish;
        collectionRunFinishRowsWritten = budget.totalActualRowsWritten - rowsWrittenBeforeFinish;
      } else {
        runWarnings.push('collection_run_finish_skipped_quota');
      }
    }

    const totalRowsWrittenActual = budget ? budget.totalActualRowsWritten : 0;
    return {
      runId,
      cliMode: config.mode,
      dbMode,
      dryRun: config.dryRun,
      status: finalStatus,
      gamesRequested,
      gamesImported: 0,
      gamesSkipped: 0,
      gamesErrored: discoverySummary.scheduleRequestsFailed,
      totalRowsWrittenActual,
      persistedDayUsage: budget ? Object.fromEntries(budget.dayTotals) : {},
      writeAccounting: {
        collectionRunStoredRowsWritten,
        collectionRunFinishRowsWritten,
        totalRowsWrittenActual,
        finalUsageCarryBuffer: budget ? budget.usageCarryBuffer : 0,
      },
      parsedData,
      discovery: discoverySummary,
      outcomes: [],
      warnings: runWarnings,
    };
  }

  // --------------------------------------------------------------------------
  // Mode: daily (Phase 1 Discover current season -> Phase 2 Import current
  //              season -> Phase 3 Retries -> Phase 4 Historical backfill)
  // --------------------------------------------------------------------------
  if (config.mode === 'daily') {
    const currentSeasonYear = config.seasonYear ?? CURRENT_SEASON_YEAR;
    const historicalSeasonYears = HISTORICAL_SEASON_YEARS.filter((y) => y !== currentSeasonYear);

    const makeNotRunPhase = (): DailyPhaseSummary => ({
      requested: 0,
      imported: 0,
      skipped: 0,
      errored: 0,
      status: 'not_run',
    });

    dailySummary = {
      currentSeasonYear,
      historicalSeasonYears: [...historicalSeasonYears],
      discoveryStatus: 'completed',
      currentSeason: makeNotRunPhase(),
      retries: makeNotRunPhase(),
      historicalBackfill: makeNotRunPhase(),
    };

    try {
      // Phase 1: Discover current-season games (types 2, 3, 5)
      const disc = await discoverHistoricalScheduleEvents({
        pacer,
        fetchImpl,
        sleepImpl,
        nowImpl,
        timeoutMs,
        maxRetries,
        baseBackoffMs,
        seasonYears: [currentSeasonYear],
        seasonTypes: SUPPORTED_SEASON_TYPES,
        log,
      });
      discoverySummary = disc.summary;
      runWarnings.push(...disc.warnings);
      const discoveredEvents = disc.events.slice(0, DEFAULT_DISCOVER_MAX_GAMES);
      discoverySummary.eventsSelected = discoveredEvents.length;

      const discoveryFailed =
        !disc.pausedRateLimit &&
        (disc.summary.scheduleRequestsFailed > 0 ||
          (disc.summary.teamsDiscovered === 0 && disc.warnings.length > 0));

      if (disc.pausedRateLimit) {
        finalStatus = 'paused_rate_limit';
        dailySummary.discoveryStatus = 'paused_rate_limit';
      } else if (discoveryFailed) {
        finalStatus = 'failed';
        dailySummary.discoveryStatus = 'failed';
        gamesErrored +=
          disc.summary.scheduleRequestsFailed > 0 ? disc.summary.scheduleRequestsFailed : 1;
      }

      if (runRowInserted && budget && d1 && discoveredEvents.length > 0) {
        const batchOutcome = await writeDiscoveryQueueBatches({
          selectedEvents: discoveredEvents,
          budget,
          d1,
          reserveForRunFinish,
          dailyWriteCap: config.dailyWriteCap,
          nowImpl,
          log,
          discoverySummary,
          runWarnings,
          labelPrefix: 'daily_discover',
        });
        if (batchOutcome.pausedQuota && finalStatus === 'completed') {
          finalStatus = 'paused_quota';
          dailySummary.discoveryStatus = 'paused_quota';
        }
      }

      const canContinueAfterDiscovery =
        finalStatus === 'completed' && !disc.pausedRateLimit && !discoveryFailed;

      if (canContinueAfterDiscovery && (config.dryRun || !d1)) {
        runWarnings.push('dry_run_queue_reads_skipped');
      } else if (canContinueAfterDiscovery && d1) {
        const nowMs = nowImpl();
        const { currentQuota, historicalQuota } = computeDailyLaneQuotas(config.maxGames);
        const seenSelected = new Set<string>();

        const pickUniqueIds = (
          rows: Array<Record<string, unknown>>,
          maxTake: number
        ): string[] => {
          const picked: string[] = [];
          if (maxTake <= 0) return picked;
          for (const row of rows) {
            const id = String(row.event_id ?? '').trim();
            if (/^\d+$/.test(id) && !seenSelected.has(id)) {
              seenSelected.add(id);
              picked.push(id);
              if (picked.length >= maxTake) break;
            }
          }
          return picked;
        };

        const curRetryIds: string[] = [];
        const curPendingIds: string[] = [];
        const histRetryIds: string[] = [];
        const histPendingIds: string[] = [];

        // Initial lane selection — Current season (2027)
        if (currentQuota > 0) {
          const curRetryCap = Math.min(DEFAULT_DAILY_MAX_CURRENT_RETRIES, currentQuota);
          if (curRetryCap > 0) {
            const retryCurSel = buildRetryQueueSelectSql({
              nowMs,
              maxAttempts: maxQueueAttempts,
              seasonYear: currentSeasonYear,
              limit: curRetryCap,
            });
            const retryCurRes = await d1.query(
              retryCurSel.sql,
              retryCurSel.params,
              'daily_select_current_retry'
            );
            curRetryIds.push(...pickUniqueIds(retryCurRes.results, curRetryCap));
          }

          const curPendingCap = currentQuota - curRetryIds.length;
          if (curPendingCap > 0) {
            const curSel = buildPendingQueueSelectSql({
              seasonYear: currentSeasonYear,
              onlyFinalOrNullScheduleStatus: true,
              limit: curPendingCap,
            });
            const curRes = await d1.query(
              curSel.sql,
              curSel.params,
              'daily_select_current_pending'
            );
            curPendingIds.push(...pickUniqueIds(curRes.results, curPendingCap));
          }
        }

        // Initial lane selection — Historical seasons (2022–2026, chronological)
        if (historicalQuota > 0 && historicalSeasonYears.length > 0) {
          const histRetryCap = Math.min(DEFAULT_DAILY_MAX_HISTORICAL_RETRIES, historicalQuota);
          if (histRetryCap > 0) {
            const retryHistSel = buildRetryQueueSelectSql({
              nowMs,
              maxAttempts: maxQueueAttempts,
              seasonYear: null,
              seasonYears: historicalSeasonYears,
              limit: histRetryCap,
            });
            const retryHistRes = await d1.query(
              retryHistSel.sql,
              retryHistSel.params,
              'daily_select_historical_retry'
            );
            histRetryIds.push(...pickUniqueIds(retryHistRes.results, histRetryCap));
          }

          const histPendingCap = historicalQuota - histRetryIds.length;
          if (histPendingCap > 0) {
            const histSel = buildPendingQueueSelectSql({
              seasonYear: null,
              seasonYears: historicalSeasonYears,
              limit: histPendingCap,
            });
            const histRes = await d1.query(
              histSel.sql,
              histSel.params,
              'daily_select_historical_pending'
            );
            histPendingIds.push(...pickUniqueIds(histRes.results, histPendingCap));
          }
        }

        const initialCurrentCount = curRetryIds.length + curPendingIds.length;
        const initialHistoricalCount = histRetryIds.length + histPendingIds.length;
        const unusedFromCurrent = Math.max(0, currentQuota - initialCurrentCount);
        const unusedFromHistorical = Math.max(0, historicalQuota - initialHistoricalCount);
        let unusedTransferredToHistorical = 0;
        let unusedTransferredToCurrent = 0;

        // Transfer unused current-season slots to historical lane (preserving max-1 retry cap)
        if (unusedFromCurrent > 0 && historicalSeasonYears.length > 0) {
          let extraSlots = unusedFromCurrent;
          const extraHistRetryCap = Math.min(
            Math.max(0, DEFAULT_DAILY_MAX_HISTORICAL_RETRIES - histRetryIds.length),
            extraSlots
          );
          if (extraHistRetryCap > 0) {
            const extraHistRetrySel = buildRetryQueueSelectSql({
              nowMs,
              maxAttempts: maxQueueAttempts,
              seasonYear: null,
              seasonYears: historicalSeasonYears,
              limit: histRetryIds.length + extraHistRetryCap,
            });
            const extraHistRetryRes = await d1.query(
              extraHistRetrySel.sql,
              extraHistRetrySel.params,
              'daily_select_historical_retry_carryover'
            );
            const added = pickUniqueIds(extraHistRetryRes.results, extraHistRetryCap);
            histRetryIds.push(...added);
            extraSlots -= added.length;
            unusedTransferredToHistorical += added.length;
          }
          if (extraSlots > 0) {
            const extraHistPendingSel = buildPendingQueueSelectSql({
              seasonYear: null,
              seasonYears: historicalSeasonYears,
              limit: histPendingIds.length + extraSlots,
            });
            const extraHistPendingRes = await d1.query(
              extraHistPendingSel.sql,
              extraHistPendingSel.params,
              'daily_select_historical_pending_carryover'
            );
            const added = pickUniqueIds(extraHistPendingRes.results, extraSlots);
            histPendingIds.push(...added);
            unusedTransferredToHistorical += added.length;
          }
        }

        // Transfer unused historical slots to current-season lane (preserving max-1 retry cap & STATUS_FINAL filter)
        if (unusedFromHistorical > 0) {
          let extraSlots = unusedFromHistorical;
          const extraCurRetryCap = Math.min(
            Math.max(0, DEFAULT_DAILY_MAX_CURRENT_RETRIES - curRetryIds.length),
            extraSlots
          );
          if (extraCurRetryCap > 0) {
            const extraCurRetrySel = buildRetryQueueSelectSql({
              nowMs,
              maxAttempts: maxQueueAttempts,
              seasonYear: currentSeasonYear,
              limit: curRetryIds.length + extraCurRetryCap,
            });
            const extraCurRetryRes = await d1.query(
              extraCurRetrySel.sql,
              extraCurRetrySel.params,
              'daily_select_current_retry_carryover'
            );
            const added = pickUniqueIds(extraCurRetryRes.results, extraCurRetryCap);
            curRetryIds.push(...added);
            extraSlots -= added.length;
            unusedTransferredToCurrent += added.length;
          }
          if (extraSlots > 0) {
            const extraCurPendingSel = buildPendingQueueSelectSql({
              seasonYear: currentSeasonYear,
              onlyFinalOrNullScheduleStatus: true,
              limit: curPendingIds.length + extraSlots,
            });
            const extraCurPendingRes = await d1.query(
              extraCurPendingSel.sql,
              extraCurPendingSel.params,
              'daily_select_current_pending_carryover'
            );
            const added = pickUniqueIds(extraCurPendingRes.results, extraSlots);
            curPendingIds.push(...added);
            unusedTransferredToCurrent += added.length;
          }
        }

        const retryIds = [...curRetryIds, ...histRetryIds];
        dailySummary.allocation = {
          maxGames: config.maxGames,
          currentTarget: currentQuota,
          historicalTarget: historicalQuota,
          maxCurrentRetries: DEFAULT_DAILY_MAX_CURRENT_RETRIES,
          maxHistoricalRetries: DEFAULT_DAILY_MAX_HISTORICAL_RETRIES,
          currentSelected: curRetryIds.length + curPendingIds.length,
          historicalSelected: histRetryIds.length + histPendingIds.length,
          currentRetriesSelected: curRetryIds.length,
          historicalRetriesSelected: histRetryIds.length,
          unusedTransferredToHistorical,
          unusedTransferredToCurrent,
        };

        // Phase 2: Import selected fresh current-season games (STATUS_FINAL or legacy NULL)
        if (curPendingIds.length > 0) {
          gamesRequested += curPendingIds.length;
          const p2 = await processQueueEventIds({
            eventIds: curPendingIds,
            dryRun: config.dryRun,
            dailyWriteCap: config.dailyWriteCap,
            timeoutMs,
            maxRetries,
            maxQueueAttempts,
            baseBackoffMs,
            reserveForRunFinish,
            d1,
            budget,
            pacer,
            fetchImpl,
            sleepImpl,
            nowImpl,
            log,
            parsedData,
            outcomes,
            runWarnings,
          });
          dailySummary.currentSeason = p2;
          gamesImported += p2.imported;
          gamesSkipped += p2.skipped;
          gamesErrored += p2.errored;
          if (p2.errored > 0) {
            runWarnings.push(`daily_phase_current_season_errored_${p2.errored}`);
          }
          if (p2.status !== 'completed') {
            finalStatus = p2.status;
          }
        }

        // Phase 3: Process lane-scoped eligible retryable failures (max 1 current, max 1 historical)
        if (finalStatus === 'completed' && retryIds.length > 0) {
          gamesRequested += retryIds.length;
          const p3 = await processQueueEventIds({
            eventIds: retryIds,
            dryRun: config.dryRun,
            dailyWriteCap: config.dailyWriteCap,
            timeoutMs,
            maxRetries,
            maxQueueAttempts,
            baseBackoffMs,
            reserveForRunFinish,
            d1,
            budget,
            pacer,
            fetchImpl,
            sleepImpl,
            nowImpl,
            log,
            parsedData,
            outcomes,
            runWarnings,
          });
          dailySummary.retries = p3;
          gamesImported += p3.imported;
          gamesSkipped += p3.skipped;
          gamesErrored += p3.errored;
          if (p3.errored > 0) {
            runWarnings.push(`daily_phase_retries_errored_${p3.errored}`);
          }
          if (p3.status !== 'completed') {
            finalStatus = p3.status;
          }
        }

        // Phase 4: Import selected historical backfill games across 2022–2026 (chronological)
        if (finalStatus === 'completed' && histPendingIds.length > 0) {
          gamesRequested += histPendingIds.length;
          const p4 = await processQueueEventIds({
            eventIds: histPendingIds,
            dryRun: config.dryRun,
            dailyWriteCap: config.dailyWriteCap,
            timeoutMs,
            maxRetries,
            maxQueueAttempts,
            baseBackoffMs,
            reserveForRunFinish,
            d1,
            budget,
            pacer,
            fetchImpl,
            sleepImpl,
            nowImpl,
            log,
            parsedData,
            outcomes,
            runWarnings,
          });
          dailySummary.historicalBackfill = p4;
          gamesImported += p4.imported;
          gamesSkipped += p4.skipped;
          gamesErrored += p4.errored;
          if (p4.errored > 0) {
            runWarnings.push(`daily_phase_historical_errored_${p4.errored}`);
          }
          if (p4.status !== 'completed') {
            finalStatus = p4.status;
          }
        }
      }
    } catch (err) {
      finalStatus = 'failed';
      const msg = err instanceof Error ? err.message : String(err);
      runWarnings.push(`fatal: ${msg}`);
      log(`FATAL: ${msg}`);
      if (runRowInserted && budget && d1 && !(err instanceof MeteringError)) {
        try {
          const rowsWrittenBeforeFinish = budget.totalActualRowsWritten;
          await budget.executeBudgetedUnit({
            upperBound: USAGE_WRITE_UPPER_BOUND,
            label: 'collection_run_finish_failed',
            runUnit: async () => {
              const stmt = buildCollectionRunFinishSql({
                runId,
                finishedAt: nowImpl(),
                gamesDiscovered: gamesRequested,
                gamesImported,
                gamesSkipped,
                gamesErrored,
                rowsWrittenActual: rowsWrittenBeforeFinish,
                status: 'failed',
              });
              const r = await d1.query(stmt.sql, stmt.params, 'collection_run_finish_failed');
              return { actualBatchWrites: r.rowsWritten, value: r };
            },
          });
        } catch {
          // leave status='running' rather than masking original error
        }
      }
      throw err;
    }

    if (runRowInserted && budget && d1) {
      const rowsWrittenBeforeFinish = budget.totalActualRowsWritten;
      const finishRes = await budget.executeBudgetedUnit({
        upperBound: USAGE_WRITE_UPPER_BOUND,
        label: 'collection_run_finish',
        runUnit: async () => {
          const stmt = buildCollectionRunFinishSql({
            runId,
            finishedAt: nowImpl(),
            gamesDiscovered: gamesRequested,
            gamesImported,
            gamesSkipped,
            gamesErrored,
            rowsWrittenActual: rowsWrittenBeforeFinish,
            status: finalStatus,
          });
          const r = await d1.query(stmt.sql, stmt.params, 'collection_run_finish');
          return { actualBatchWrites: r.rowsWritten, value: r };
        },
      });
      if (finishRes.ok) {
        collectionRunStoredRowsWritten = rowsWrittenBeforeFinish;
        collectionRunFinishRowsWritten = budget.totalActualRowsWritten - rowsWrittenBeforeFinish;
      } else {
        runWarnings.push('collection_run_finish_skipped_quota');
      }
    }

    const totalRowsWrittenActual = budget ? budget.totalActualRowsWritten : 0;
    return {
      runId,
      cliMode: config.mode,
      dbMode,
      dryRun: config.dryRun,
      status: finalStatus,
      gamesRequested,
      gamesImported,
      gamesSkipped,
      gamesErrored,
      totalRowsWrittenActual,
      persistedDayUsage: budget ? Object.fromEntries(budget.dayTotals) : {},
      writeAccounting: {
        collectionRunStoredRowsWritten,
        collectionRunFinishRowsWritten,
        totalRowsWrittenActual,
        finalUsageCarryBuffer: budget ? budget.usageCarryBuffer : 0,
      },
      parsedData,
      ...(discoverySummary ? { discovery: discoverySummary } : {}),
      daily: dailySummary,
      outcomes,
      warnings: runWarnings,
    };
  }

  // --------------------------------------------------------------------------
  // Queue-driven event selection for backfill / retry (when no explicit IDs)
  // --------------------------------------------------------------------------
  if ((config.mode === 'backfill' || config.mode === 'retry') && queueEventIds.length === 0) {
    if (config.dryRun || !d1) {
      runWarnings.push('dry_run_queue_read_skipped_no_event_ids');
      queueEventIds = [];
      gamesRequested = 0;
    } else {
      const sel =
        config.mode === 'backfill'
          ? buildPendingQueueSelectSql({
              seasonYear: config.seasonYear ?? null,
              limit: config.maxGames,
            })
          : buildRetryQueueSelectSql({
              nowMs: nowImpl(),
              maxAttempts: maxQueueAttempts,
              seasonYear: config.seasonYear ?? null,
              limit: config.maxGames,
            });
      const res = await d1.query(
        sel.sql,
        sel.params,
        config.mode === 'backfill' ? 'queue_select_pending' : 'queue_select_retry'
      );
      queueEventIds = res.results
        .map((r) => String(r.event_id ?? '').trim())
        .filter((id) => /^\d+$/.test(id));
      gamesRequested = queueEventIds.length;
    }
  }

  try {
    const procRes = await processQueueEventIds({
      eventIds: queueEventIds,
      dryRun: config.dryRun,
      dailyWriteCap: config.dailyWriteCap,
      timeoutMs,
      maxRetries,
      maxQueueAttempts,
      baseBackoffMs,
      reserveForRunFinish,
      d1,
      budget,
      pacer,
      fetchImpl,
      sleepImpl,
      nowImpl,
      log,
      parsedData,
      outcomes,
      runWarnings,
    });
    gamesImported = procRes.imported;
    gamesSkipped = procRes.skipped;
    gamesErrored = procRes.errored;
    finalStatus = procRes.status;
  } catch (err) {
    finalStatus = 'failed';
    const msg = err instanceof Error ? err.message : String(err);
    runWarnings.push(`fatal: ${msg}`);
    log(`FATAL: ${msg}`);
    // Best-effort finish update unless this was a metering failure
    if (runRowInserted && budget && d1 && !(err instanceof MeteringError)) {
      try {
        const rowsWrittenBeforeFinish = budget.totalActualRowsWritten;
        await budget.executeBudgetedUnit({
          upperBound: USAGE_WRITE_UPPER_BOUND,
          label: 'collection_run_finish_failed',
          runUnit: async () => {
            const stmt = buildCollectionRunFinishSql({
              runId,
              finishedAt: nowImpl(),
              gamesDiscovered: gamesRequested,
              gamesImported,
              gamesSkipped,
              gamesErrored,
              rowsWrittenActual: rowsWrittenBeforeFinish,
              status: 'failed',
            });
            const r = await d1.query(stmt.sql, stmt.params, 'collection_run_finish_failed');
            return { actualBatchWrites: r.rowsWritten, value: r };
          },
        });
      } catch {
        // leave status='running' rather than masking original error
      }
    }
    throw err;
  }

  // Finalize hist_collection_runs row (budgeted!).
  // Capture the exact pre-finalize write total BEFORE Step A pre_debit runs so
  // hist_collection_runs.rows_written_actual never includes a partial mid-unit total.
  if (runRowInserted && budget && d1) {
    const rowsWrittenBeforeFinish = budget.totalActualRowsWritten;
    const finishRes = await budget.executeBudgetedUnit({
      upperBound: USAGE_WRITE_UPPER_BOUND,
      label: 'collection_run_finish',
      runUnit: async () => {
        const stmt = buildCollectionRunFinishSql({
          runId,
          finishedAt: nowImpl(),
          gamesDiscovered: gamesRequested,
          gamesImported,
          gamesSkipped,
          gamesErrored,
          rowsWrittenActual: rowsWrittenBeforeFinish,
          status: finalStatus,
        });
        const r = await d1.query(stmt.sql, stmt.params, 'collection_run_finish');
        return { actualBatchWrites: r.rowsWritten, value: r };
      },
    });
    if (finishRes.ok) {
      collectionRunStoredRowsWritten = rowsWrittenBeforeFinish;
      collectionRunFinishRowsWritten = budget.totalActualRowsWritten - rowsWrittenBeforeFinish;
    } else {
      runWarnings.push('collection_run_finish_skipped_quota');
    }
  }

  const totalRowsWrittenActual = budget ? budget.totalActualRowsWritten : 0;

  return {
    runId,
    cliMode: config.mode,
    dbMode,
    dryRun: config.dryRun,
    status: finalStatus,
    gamesRequested,
    gamesImported,
    gamesSkipped,
    gamesErrored,
    totalRowsWrittenActual,
    persistedDayUsage: budget ? Object.fromEntries(budget.dayTotals) : {},
    writeAccounting: {
      collectionRunStoredRowsWritten,
      collectionRunFinishRowsWritten,
      totalRowsWrittenActual,
      finalUsageCarryBuffer: budget ? budget.usageCarryBuffer : 0,
    },
    parsedData,
    ...(discoverySummary ? { discovery: discoverySummary } : {}),
    outcomes,
    warnings: runWarnings,
  };
}

// ============================================================================
// CLI Entry Point (only runs when invoked directly via tsx/node)
// ============================================================================

function parseCliArgs(argv: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const arg of argv) {
    if (!arg.startsWith('--')) continue;
    const eq = arg.indexOf('=');
    if (eq < 0) {
      out[arg.slice(2)] = 'true';
    } else {
      out[arg.slice(2, eq)] = arg.slice(eq + 1);
    }
  }
  return out;
}

const isDirectMain =
  typeof process !== 'undefined' &&
  Array.isArray(process.argv) &&
  process.argv[1] &&
  /(?:^|[\\/])history-import\.(ts|js|mjs)$/.test(process.argv[1]);

if (isDirectMain) {
  const args = parseCliArgs(process.argv.slice(2));
  const mode = (args.mode || 'test_sample') as CollectorMode;
  const defaultMaxGames =
    mode === 'test_sample'
      ? String(TEST_SAMPLE_MAX_GAMES)
      : mode === 'discover'
        ? String(DEFAULT_DISCOVER_MAX_GAMES)
        : String(DEFAULT_QUEUE_BATCH_GAMES);
  const maxGames = Number(args['max-games'] || defaultMaxGames);
  const dailyWriteCap = Number(
    args['daily-write-cap'] ||
      (mode === 'test_sample'
        ? String(TEST_SAMPLE_MAX_WRITE_CAP)
        : mode === 'daily'
          ? String(DEFAULT_DAILY_WRITE_CAP)
          : String(HARD_MAX_DAILY_WRITE_CAP))
  );
  const pacingMs = Number(args['pacing-ms'] || String(MIN_PACING_MS));
  const dryRun = String(args['dry-run'] ?? 'true').toLowerCase() !== 'false';
  const seasonYear = args['season-year'] ? Number(args['season-year']) : null;
  const maxQueueAttempts = args['max-queue-attempts']
    ? Number(args['max-queue-attempts'])
    : undefined;
  const eventIds = args['event-ids']
    ? args['event-ids']
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)
    : undefined;

  runHistoryImport({
    mode,
    accountId: process.env.CLOUDFLARE_ACCOUNT_ID || '',
    databaseId: process.env.HISTORY_D1_DATABASE_ID || '',
    apiToken: process.env.CLOUDFLARE_API_TOKEN || '',
    seasonYear,
    maxGames,
    dailyWriteCap,
    pacingMs,
    dryRun,
    eventIds,
    maxQueueAttempts,
  })
    .then((summary) => {
      console.log(JSON.stringify(summary, null, 2));
      if (summary.status === 'failed') process.exitCode = 1;
    })
    .catch((err) => {
      console.error('HISTORY IMPORT FAILED:', err instanceof Error ? err.message : String(err));
      process.exitCode = 1;
    });
}
