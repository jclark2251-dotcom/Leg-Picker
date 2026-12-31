import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  ALLOWED_HISTORY_DB_ID,
  BLOCKED_LIVE_DB_ID,
  TARGET_HISTORY_DB_NAME,
  createCloudflareD1HttpClient,
  validateTargetDatabaseId,
  type D1Client,
  type SqlParam,
} from './history-import';
import { assertReadOnlySelectSql } from './stage7-pace-audit';

/**
 * Stage 8C: Historical Database Baseline Audit (STRICTLY READ-ONLY).
 *
 * Safety & scope invariants:
 * - Targets ONLY the allowlisted history database: leg-picker-history
 *   (ce896b72-bf03-451b-ac13-0ed3149fc4be).
 * - Hard-blocks the live database (leg-picker-push / 99dc6e92-c0f8-457c-8422-e392b93c21d4)
 *   and any unknown/empty database ID via validateTargetDatabaseId().
 * - Executes ONLY single-statement parameterized SELECT queries (verified by
 *   assertReadOnlySelectSql).
 * - Fails closed if any expected core table is missing, if any response omits
 *   numeric rowsWritten/changes, or if any query reports rowsWritten !== 0 or changes !== 0.
 * - Never prints credentials, tokens, account IDs, or raw database exports.
 * - Establishes the exact baseline for historical seasons 2021-22 through 2025-26
 *   (ending-year codes 2022..2026) and reconciles against completed dry-run
 *   schedule discovery counts without assuming discrepancies equal missing final games.
 */

export const STAGE8C_D1_TIMEOUT_MS = 30_000;
export const STAGE8C_DEFAULT_RECENT_RUNS_LIMIT = 50;

export const STAGE8C_QUEUE_STATES = [
  'pending',
  'imported',
  'skipped_nonfinal',
  'error',
  'permanent_error',
] as const;

export type QueueState = (typeof STAGE8C_QUEUE_STATES)[number];

export const STAGE8C_SEASON_TYPES = [2, 3, 5] as const;
export type SupportedSeasonType = (typeof STAGE8C_SEASON_TYPES)[number];

export const STAGE8C_SEASON_TYPE_LABELS: Readonly<Record<number, string>> = Object.freeze({
  2: 'Regular Season',
  3: 'Playoffs',
  5: 'Play-In',
});

export interface SeasonDiscoveryBaseline {
  seasonYear: number;
  label: string;
  discoveredUniqueEvents: number;
}

/**
 * Completed read-only dry-run schedule discovery totals provided as the
 * Stage 8C reconciliation baseline. These are DISCOVERY counts (all event
 * types 2/3/5 reported by ESPN team schedules), NOT assumed final-game or
 * import counts.
 */
export const STAGE8C_DISCOVERY_BASELINES: ReadonlyArray<SeasonDiscoveryBaseline> = Object.freeze([
  { seasonYear: 2022, label: '2021-22', discoveredUniqueEvents: 1334 },
  { seasonYear: 2023, label: '2022-23', discoveredUniqueEvents: 1321 },
  { seasonYear: 2024, label: '2023-24', discoveredUniqueEvents: 1321 },
  { seasonYear: 2025, label: '2024-25', discoveredUniqueEvents: 1326 },
  { seasonYear: 2026, label: '2025-26', discoveredUniqueEvents: 1326 },
]);

export const STAGE8C_TARGET_SEASON_YEARS: readonly number[] = Object.freeze(
  STAGE8C_DISCOVERY_BASELINES.map((s) => s.seasonYear)
);

export const STAGE8C_REQUIRED_TABLES: readonly string[] = Object.freeze([
  'hist_collection_runs',
  'hist_game_queue',
  'hist_games',
  'hist_player_game_stats',
  'hist_team_game_stats',
]);

export class Stage8CAuditError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'Stage8CAuditError';
  }
}

// ============================================================================
// Read-Only SQL Queries (verified against history/migrations/0001_initial_schema.sql)
// Zero semicolons, strictly SELECT-only, zero forbidden mutation keywords.
// ============================================================================

export const AUDIT_SCHEMA_TABLES_SQL = `SELECT
  name
FROM sqlite_master
WHERE type = 'table'
  AND name IN ('hist_collection_runs', 'hist_game_queue', 'hist_games', 'hist_player_game_stats', 'hist_team_game_stats')
ORDER BY name ASC`;

export const AUDIT_QUEUE_COUNTS_SQL = `SELECT
  COALESCE(q.discovered_season_year, -1) AS season_year,
  COALESCE(q.discovered_season_type, -1) AS season_type,
  q.state,
  COUNT(*) AS row_count
FROM hist_game_queue q
WHERE q.discovered_season_year IS NULL
  OR q.discovered_season_year IN (?1, ?2, ?3, ?4, ?5)
GROUP BY COALESCE(q.discovered_season_year, -1), COALESCE(q.discovered_season_type, -1), q.state
ORDER BY season_year ASC, season_type ASC, q.state ASC`;

export const AUDIT_QUEUE_UNIQUENESS_SQL = `SELECT
  COUNT(*) AS total_rows,
  COUNT(DISTINCT event_id) AS unique_event_ids
FROM hist_game_queue
WHERE discovered_season_year IS NULL
  OR discovered_season_year IN (?1, ?2, ?3, ?4, ?5)`;

export const AUDIT_QUEUE_GLOBAL_UNIQUENESS_SQL = `SELECT
  COUNT(*) AS total_rows,
  COUNT(DISTINCT event_id) AS unique_event_ids
FROM hist_game_queue`;

export const AUDIT_QUEUE_DUPLICATES_SQL = `SELECT
  event_id,
  COUNT(*) AS row_count
FROM hist_game_queue
GROUP BY event_id
HAVING COUNT(*) > 1
ORDER BY event_id ASC`;

export const AUDIT_HIST_GAMES_COUNTS_SQL = `SELECT
  g.season_year,
  g.season_type,
  COUNT(*) AS total_rows,
  COUNT(DISTINCT g.event_id) AS distinct_event_ids,
  SUM(CASE WHEN g.completed = 1 THEN 1 ELSE 0 END) AS completed_games,
  SUM(CASE WHEN g.completed = 0 THEN 1 ELSE 0 END) AS incomplete_games,
  MIN(g.game_date_utc) AS earliest_game_date_utc,
  MAX(g.game_date_utc) AS latest_game_date_utc
FROM hist_games g
WHERE g.season_year IN (?1, ?2, ?3, ?4, ?5)
GROUP BY g.season_year, g.season_type
ORDER BY g.season_year ASC, g.season_type ASC`;

export const AUDIT_HIST_GAMES_DUPLICATES_SQL = `SELECT
  event_id,
  COUNT(*) AS row_count
FROM hist_games
GROUP BY event_id
HAVING COUNT(*) > 1
ORDER BY event_id ASC`;

export const AUDIT_PLAYER_STATS_COUNTS_SQL = `SELECT
  p.season_year,
  p.season_type,
  COUNT(*) AS row_count,
  COUNT(DISTINCT p.event_id) AS distinct_event_ids
FROM hist_player_game_stats p
WHERE p.season_year IN (?1, ?2, ?3, ?4, ?5)
GROUP BY p.season_year, p.season_type
ORDER BY p.season_year ASC, p.season_type ASC`;

export const AUDIT_TEAM_STATS_COUNTS_SQL = `SELECT
  t.season_year,
  t.season_type,
  COUNT(*) AS row_count,
  COUNT(DISTINCT t.event_id) AS distinct_event_ids
FROM hist_team_game_stats t
WHERE t.season_year IN (?1, ?2, ?3, ?4, ?5)
GROUP BY t.season_year, t.season_type
ORDER BY t.season_year ASC, t.season_type ASC`;

export const AUDIT_QUEUE_WITHOUT_GAME_SUMMARY_SQL = `SELECT
  COALESCE(q.discovered_season_year, -1) AS season_year,
  COALESCE(q.discovered_season_type, -1) AS season_type,
  q.state,
  COUNT(*) AS row_count
FROM hist_game_queue q
LEFT JOIN hist_games g ON g.event_id = q.event_id
WHERE g.event_id IS NULL
  AND (
    q.discovered_season_year IS NULL
    OR q.discovered_season_year IN (?1, ?2, ?3, ?4, ?5)
  )
GROUP BY COALESCE(q.discovered_season_year, -1), COALESCE(q.discovered_season_type, -1), q.state
ORDER BY season_year ASC, season_type ASC, q.state ASC`;

export const AUDIT_IMPORTED_QUEUE_WITHOUT_GAME_SQL = `SELECT
  q.event_id,
  q.discovered_season_year AS season_year,
  q.discovered_season_type AS season_type,
  q.state,
  q.scheduled_date_utc,
  q.schedule_status,
  q.attempts,
  q.last_http_status,
  q.last_error,
  q.updated_at
FROM hist_game_queue q
LEFT JOIN hist_games g ON g.event_id = q.event_id
WHERE g.event_id IS NULL
  AND q.state = 'imported'
  AND (
    q.discovered_season_year IS NULL
    OR q.discovered_season_year IN (?1, ?2, ?3, ?4, ?5)
  )
ORDER BY season_year ASC, season_type ASC, q.event_id ASC`;

export const AUDIT_GAMES_WITHOUT_QUEUE_SQL = `SELECT
  g.event_id,
  g.season_year,
  g.season_type,
  g.game_date_utc,
  g.status_name,
  g.completed,
  g.source
FROM hist_games g
LEFT JOIN hist_game_queue q ON q.event_id = g.event_id
WHERE q.event_id IS NULL
  AND g.season_year IN (?1, ?2, ?3, ?4, ?5)
ORDER BY g.season_year ASC, g.season_type ASC, g.event_id ASC`;

export const AUDIT_QUEUE_GAME_MISMATCH_SQL = `SELECT
  q.event_id,
  q.discovered_season_year AS queue_season_year,
  q.discovered_season_type AS queue_season_type,
  q.state AS queue_state,
  g.season_year AS game_season_year,
  g.season_type AS game_season_type,
  g.status_name AS game_status_name,
  g.completed AS game_completed
FROM hist_game_queue q
INNER JOIN hist_games g ON g.event_id = q.event_id
WHERE (
    q.discovered_season_year IN (?1, ?2, ?3, ?4, ?5)
    OR g.season_year IN (?1, ?2, ?3, ?4, ?5)
  )
  AND (
    q.state <> 'imported'
    OR q.discovered_season_year IS NULL
    OR q.discovered_season_type IS NULL
    OR q.discovered_season_year <> g.season_year
    OR q.discovered_season_type <> g.season_type
  )
ORDER BY g.season_year ASC, g.season_type ASC, q.event_id ASC`;

export const AUDIT_SKIPPED_NONFINAL_ROWS_SQL = `SELECT
  q.event_id,
  q.discovered_season_year AS season_year,
  q.discovered_season_type AS season_type,
  q.scheduled_date_utc,
  q.schedule_status,
  q.state,
  q.attempts,
  q.last_http_status,
  q.last_error,
  q.next_retry_at,
  q.updated_at
FROM hist_game_queue q
WHERE q.state = 'skipped_nonfinal'
  AND (
    q.discovered_season_year IS NULL
    OR q.discovered_season_year IN (?1, ?2, ?3, ?4, ?5)
  )
ORDER BY season_year ASC, season_type ASC, q.event_id ASC`;

export const AUDIT_ERROR_ROWS_SQL = `SELECT
  q.event_id,
  q.discovered_season_year AS season_year,
  q.discovered_season_type AS season_type,
  q.scheduled_date_utc,
  q.schedule_status,
  q.state,
  q.attempts,
  q.last_http_status,
  q.last_error,
  q.next_retry_at,
  q.updated_at
FROM hist_game_queue q
WHERE q.state IN ('error', 'permanent_error')
  AND (
    q.discovered_season_year IS NULL
    OR q.discovered_season_year IN (?1, ?2, ?3, ?4, ?5)
  )
ORDER BY q.state ASC, season_year ASC, season_type ASC, q.event_id ASC`;

export const AUDIT_POSTPONED_QUEUE_ROWS_SQL = `SELECT
  q.event_id,
  q.discovered_season_year AS season_year,
  q.discovered_season_type AS season_type,
  q.scheduled_date_utc,
  q.schedule_status,
  q.state,
  q.attempts,
  q.last_http_status,
  q.last_error,
  q.next_retry_at,
  q.updated_at
FROM hist_game_queue q
WHERE (
    q.discovered_season_year IS NULL
    OR q.discovered_season_year IN (?1, ?2, ?3, ?4, ?5)
  )
  AND (
    UPPER(COALESCE(q.schedule_status, '')) = 'STATUS_POSTPONED'
    OR UPPER(COALESCE(q.last_error, '')) LIKE '%STATUS_POSTPONED%'
    OR UPPER(COALESCE(q.last_error, '')) LIKE '%POSTPONED%'
  )
ORDER BY season_year ASC, season_type ASC, q.state ASC, q.event_id ASC`;

export const AUDIT_RECENT_COLLECTION_RUNS_SQL = `SELECT
  r.run_id,
  r.mode,
  r.started_at,
  r.finished_at,
  r.games_discovered,
  r.games_imported,
  r.games_skipped,
  r.games_errored,
  r.rows_written_actual,
  r.status
FROM hist_collection_runs r
ORDER BY r.started_at DESC, r.run_id DESC
LIMIT ?1`;

export const AUDIT_NON_TARGET_SEASON_COUNTS_SQL = `SELECT
  'hist_games' AS table_name,
  g.season_year,
  COUNT(*) AS row_count
FROM hist_games g
WHERE g.season_year NOT IN (?1, ?2, ?3, ?4, ?5)
GROUP BY g.season_year
UNION ALL
SELECT
  'hist_game_queue' AS table_name,
  q.discovered_season_year AS season_year,
  COUNT(*) AS row_count
FROM hist_game_queue q
WHERE q.discovered_season_year IS NOT NULL
  AND q.discovered_season_year NOT IN (?1, ?2, ?3, ?4, ?5)
GROUP BY q.discovered_season_year
ORDER BY table_name ASC, season_year ASC`;

// ============================================================================
// Report Types
// ============================================================================

export interface QueueInvestigationRow {
  eventId: string;
  seasonYear: number | null;
  seasonLabel: string;
  seasonType: number | null;
  seasonTypeLabel: string;
  scheduledDateUtc: string | null;
  scheduleStatus: string | null;
  state: string;
  attempts: number;
  lastHttpStatus: number | null;
  lastError: string | null;
  nextRetryAt: number;
  updatedAt: number;
  updatedAtIso: string | null;
  isPostponed: boolean;
}

export interface OrphanHistGameRow {
  eventId: string;
  seasonYear: number;
  seasonLabel: string;
  seasonType: number;
  seasonTypeLabel: string;
  gameDateUtc: string;
  statusName: string;
  completed: number;
  source: string;
}

export interface QueueGameMismatchRow {
  eventId: string;
  queueSeasonYear: number | null;
  queueSeasonType: number | null;
  queueState: string;
  gameSeasonYear: number;
  gameSeasonType: number;
  gameStatusName: string;
  gameCompleted: number;
  mismatchKinds: string[];
}

export interface DuplicateEventRow {
  eventId: string;
  rowCount: number;
}

export interface QueueWithoutGameSummaryRow {
  seasonYear: number | null;
  seasonLabel: string;
  seasonType: number | null;
  seasonTypeLabel: string;
  state: string;
  rowCount: number;
}

export interface SeasonTypeBaselineRow {
  seasonYear: number;
  seasonLabel: string;
  seasonType: number;
  seasonTypeLabel: string;
  queueCounts: Record<QueueState, number>;
  queueOtherStateCount: number;
  queueTotal: number;
  histGamesTotal: number;
  histGamesDistinctEventIds: number;
  histGamesCompleted: number;
  histGamesIncomplete: number;
  earliestGameDateUtc: string | null;
  latestGameDateUtc: string | null;
  playerGameStatsRows: number;
  playerGameStatsDistinctEventIds: number;
  teamGameStatsRows: number;
  teamGameStatsDistinctEventIds: number;
  queueWithoutGameCount: number;
  importedQueueWithoutGameCount: number;
  gamesWithoutQueueCount: number;
  postponedQueueCount: number;
}

export interface SeasonReconciliationRow {
  seasonYear: number;
  seasonLabel: string;
  discoveredBaselineEvents: number;
  histGamesTotal: number;
  histGamesCompleted: number;
  histGamesBySeasonType: Record<SupportedSeasonType, number>;
  queueTotal: number;
  queueCounts: Record<QueueState, number>;
  queueOtherStateCount: number;
  postponedQueueTotal: number;
  postponedPending: number;
  postponedSkippedNonfinal: number;
  postponedOtherState: number;
  skippedNonfinalNonPostponed: number;
  playerGameStatsRows: number;
  teamGameStatsRows: number;
  gamesWithoutQueue: number;
  importedQueueWithoutGame: number;
  queueWithoutGameTotal: number;
  distinctKnownEventsInDb: number;
  discoveryMinusKnownEventsInDb: number;
  discoveryMinusHistGamesTotal: number;
  discoveryMinusQueueTotal: number;
  discrepancyFlags: string[];
  notes: string[];
}

export interface CollectionRunRecord {
  runId: string;
  mode: string;
  status: string;
  startedAt: number;
  startedAtIso: string | null;
  finishedAt: number | null;
  finishedAtIso: string | null;
  durationMs: number | null;
  gamesDiscovered: number;
  gamesImported: number;
  gamesSkipped: number;
  gamesErrored: number;
  rowsWrittenActual: number;
  rowsWrittenPerImportedGame: number | null;
}

export interface Stage8CAuditReport {
  reportType: 'stage8c_history_baseline_audit';
  generatedAt: string;
  source: string;
  databaseId: string;
  targetSeasons: number[];
  targetSeasonTypes: number[];
  readOnlyVerified: boolean;
  zeroWritesConfirmed: boolean;
  queriesExecuted: number;
  totalRowsWrittenVerified: number;
  totalChangesVerified: number;
  verifiedTables: string[];
  uniqueness: {
    queueScopedTotalRows: number;
    queueScopedUniqueEventIds: number;
    queueGlobalTotalRows: number;
    queueGlobalUniqueEventIds: number;
    duplicateQueueEventIds: DuplicateEventRow[];
    duplicateHistGameEventIds: DuplicateEventRow[];
  };
  totals: {
    discoveredBaselineEvents: number;
    histGamesTotal: number;
    histGamesCompleted: number;
    queueTotal: number;
    queueCounts: Record<QueueState, number>;
    queueOtherStateCount: number;
    postponedQueueTotal: number;
    playerGameStatsRows: number;
    teamGameStatsRows: number;
    gamesWithoutQueue: number;
    importedQueueWithoutGame: number;
    distinctKnownEventsInDb: number;
    discoveryMinusKnownEventsInDb: number;
  };
  bySeasonAndType: SeasonTypeBaselineRow[];
  unscopedOrUnexpectedQueueRows: Array<{
    seasonYear: number | null;
    seasonType: number | null;
    state: string;
    rowCount: number;
  }>;
  nonTargetSeasonCounts: Array<{
    tableName: string;
    seasonYear: number;
    rowCount: number;
  }>;
  reconciliationBySeason: SeasonReconciliationRow[];
  queueWithoutGameSummary: QueueWithoutGameSummaryRow[];
  investigations: {
    skippedNonfinal: QueueInvestigationRow[];
    errors: QueueInvestigationRow[];
    permanentErrors: QueueInvestigationRow[];
    postponed: QueueInvestigationRow[];
    importedQueueWithoutGame: QueueInvestigationRow[];
    gamesWithoutQueue: OrphanHistGameRow[];
    queueGameMismatches: QueueGameMismatchRow[];
  };
  recentCollectionRuns: CollectionRunRecord[];
  inconsistencies: string[];
  limitations: string[];
}

// ============================================================================
// Pure Conversion & Validation Helpers
// ============================================================================

function toInt(v: unknown): number {
  if (typeof v === 'number' && Number.isFinite(v)) return Math.trunc(v);
  if (typeof v === 'string' && /^-?\d+$/.test(v.trim())) return Number.parseInt(v.trim(), 10);
  return 0;
}

function toNullableInt(v: unknown): number | null {
  if (v === null || v === undefined) return null;
  if (typeof v === 'number' && Number.isFinite(v)) return Math.trunc(v);
  if (typeof v === 'string' && /^-?\d+$/.test(v.trim())) return Number.parseInt(v.trim(), 10);
  return null;
}

function toNullableStr(v: unknown): string | null {
  if (v === null || v === undefined) return null;
  const s = String(v).trim();
  return s.length > 0 ? s : null;
}

function toIsoOrNull(epochMs: number | null): string | null {
  if (epochMs === null || !Number.isFinite(epochMs) || epochMs <= 0) return null;
  const d = new Date(epochMs);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

export function seasonLabelFor(seasonYear: number | null): string {
  if (seasonYear === null) return 'UNKNOWN';
  const known = STAGE8C_DISCOVERY_BASELINES.find((s) => s.seasonYear === seasonYear);
  if (known) return known.label;
  return `${seasonYear - 1}-${String(seasonYear).slice(-2)}`;
}

export function seasonTypeLabelFor(seasonType: number | null): string {
  if (seasonType === null) return 'UNKNOWN';
  return STAGE8C_SEASON_TYPE_LABELS[seasonType] ?? `Type ${seasonType}`;
}

export function emptyQueueCounts(): Record<QueueState, number> {
  return {
    pending: 0,
    imported: 0,
    skipped_nonfinal: 0,
    error: 0,
    permanent_error: 0,
  };
}

export function isQueueState(value: string): value is QueueState {
  return (STAGE8C_QUEUE_STATES as readonly string[]).includes(value);
}

export function isPostponedQueueRow(scheduleStatus: string | null, lastError: string | null): boolean {
  const status = (scheduleStatus ?? '').toUpperCase();
  const err = (lastError ?? '').toUpperCase();
  return status === 'STATUS_POSTPONED' || err.includes('STATUS_POSTPONED') || err.includes('POSTPONED');
}

function mapInvestigationRow(r: Record<string, unknown>): QueueInvestigationRow {
  const rawSy = toNullableInt(r.season_year);
  const seasonYear = rawSy === null || rawSy === -1 ? null : rawSy;
  const rawSt = toNullableInt(r.season_type);
  const seasonType = rawSt === null || rawSt === -1 ? null : rawSt;
  const scheduleStatus = toNullableStr(r.schedule_status);
  const lastError = toNullableStr(r.last_error);
  const updatedAt = toInt(r.updated_at);
  return {
    eventId: String(r.event_id ?? '').trim(),
    seasonYear,
    seasonLabel: seasonLabelFor(seasonYear),
    seasonType,
    seasonTypeLabel: seasonTypeLabelFor(seasonType),
    scheduledDateUtc: toNullableStr(r.scheduled_date_utc),
    scheduleStatus,
    state: String(r.state ?? 'unknown'),
    attempts: toInt(r.attempts),
    lastHttpStatus: toNullableInt(r.last_http_status),
    lastError,
    nextRetryAt: toInt(r.next_retry_at),
    updatedAt,
    updatedAtIso: toIsoOrNull(updatedAt),
    isPostponed: isPostponedQueueRow(scheduleStatus, lastError),
  };
}

function isTargetSeasonType(v: number): v is SupportedSeasonType {
  return v === 2 || v === 3 || v === 5;
}

function verifyAllowedHistoryDatabaseId(databaseId: string): string {
  const trimmed = String(databaseId ?? '').trim();
  if (trimmed === BLOCKED_LIVE_DB_ID) {
    throw new Stage8CAuditError(
      `BLOCKED: Database ID ${trimmed} is the protected live database leg-picker-push. Refusing to run.`
    );
  }
  const validated = validateTargetDatabaseId(trimmed);
  if (validated !== ALLOWED_HISTORY_DB_ID) {
    throw new Stage8CAuditError(
      `REJECTED: Database ID ${validated} does not match hard-pinned ${ALLOWED_HISTORY_DB_ID}.`
    );
  }
  return validated;
}

// ============================================================================
// Pure Reconciliation Helper (independently testable)
// ============================================================================

export function computeSeasonReconciliation(input: {
  baseline: SeasonDiscoveryBaseline;
  seasonTypeRows: SeasonTypeBaselineRow[];
  postponedRows: QueueInvestigationRow[];
  mismatchCount: number;
}): SeasonReconciliationRow {
  const { baseline, seasonTypeRows, postponedRows, mismatchCount } = input;
  const queueCounts = emptyQueueCounts();
  let queueOtherStateCount = 0;
  let histGamesTotal = 0;
  let histGamesCompleted = 0;
  let playerGameStatsRows = 0;
  let teamGameStatsRows = 0;
  let gamesWithoutQueue = 0;
  let importedQueueWithoutGame = 0;
  let queueWithoutGameTotal = 0;
  const histGamesBySeasonType: Record<SupportedSeasonType, number> = { 2: 0, 3: 0, 5: 0 };

  for (const row of seasonTypeRows) {
    for (const state of STAGE8C_QUEUE_STATES) {
      queueCounts[state] += row.queueCounts[state];
    }
    queueOtherStateCount += row.queueOtherStateCount;
    histGamesTotal += row.histGamesTotal;
    histGamesCompleted += row.histGamesCompleted;
    if (isTargetSeasonType(row.seasonType)) {
      histGamesBySeasonType[row.seasonType] += row.histGamesTotal;
    }
    playerGameStatsRows += row.playerGameStatsRows;
    teamGameStatsRows += row.teamGameStatsRows;
    gamesWithoutQueue += row.gamesWithoutQueueCount;
    importedQueueWithoutGame += row.importedQueueWithoutGameCount;
    queueWithoutGameTotal += row.queueWithoutGameCount;
  }

  const queueTotal =
    queueCounts.pending +
    queueCounts.imported +
    queueCounts.skipped_nonfinal +
    queueCounts.error +
    queueCounts.permanent_error +
    queueOtherStateCount;

  const uniquePostponed = new Map<string, QueueInvestigationRow>();
  for (const pr of postponedRows) {
    if (pr.seasonYear === baseline.seasonYear && !uniquePostponed.has(pr.eventId)) {
      uniquePostponed.set(pr.eventId, pr);
    }
  }
  let postponedPending = 0;
  let postponedSkippedNonfinal = 0;
  let postponedOtherState = 0;
  for (const pr of uniquePostponed.values()) {
    if (pr.state === 'pending') postponedPending++;
    else if (pr.state === 'skipped_nonfinal') postponedSkippedNonfinal++;
    else postponedOtherState++;
  }
  const postponedQueueTotal = uniquePostponed.size;
  const skippedNonfinalNonPostponed = Math.max(
    0,
    queueCounts.skipped_nonfinal - postponedSkippedNonfinal
  );

  // |Q ∪ G| = |Q| + |G \ Q| (exact when season assignments agree across Q and G)
  const distinctKnownEventsInDb = queueTotal + gamesWithoutQueue;
  const discoveryMinusKnownEventsInDb = baseline.discoveredUniqueEvents - distinctKnownEventsInDb;
  const discoveryMinusHistGamesTotal = baseline.discoveredUniqueEvents - histGamesTotal;
  const discoveryMinusQueueTotal = baseline.discoveredUniqueEvents - queueTotal;

  const discrepancyFlags: string[] = [];
  const notes: string[] = [];

  if (queueCounts.imported !== histGamesTotal) {
    discrepancyFlags.push('imported_count_mismatch');
    notes.push(
      `Queue imported count (${queueCounts.imported}) differs from hist_games total (${histGamesTotal}).`
    );
  }
  if (importedQueueWithoutGame > 0) {
    discrepancyFlags.push('queue_imported_missing_hist_game');
    notes.push(
      `${importedQueueWithoutGame} queue row(s) are marked imported without a matching hist_games row.`
    );
  }
  if (gamesWithoutQueue > 0) {
    discrepancyFlags.push('hist_game_without_queue_row');
    notes.push(
      `${gamesWithoutQueue} hist_games row(s) have no corresponding hist_game_queue record (e.g., direct test_sample or explicit event_ids imports).`
    );
  }
  if (mismatchCount > 0) {
    discrepancyFlags.push('queue_game_metadata_or_state_mismatch');
    notes.push(
      `${mismatchCount} event(s) show state or season_year/season_type disagreement between hist_game_queue and hist_games.`
    );
  }
  if (postponedQueueTotal > 0) {
    discrepancyFlags.push('postponed_events_present');
    notes.push(
      `${postponedQueueTotal} postponed event(s) identified in queue (pending=${postponedPending}, skipped_nonfinal=${postponedSkippedNonfinal}, other=${postponedOtherState}).`
    );
  }
  if (queueCounts.error > 0 || queueCounts.permanent_error > 0) {
    discrepancyFlags.push('error_events_present');
    notes.push(
      `Queue contains error=${queueCounts.error} and permanent_error=${queueCounts.permanent_error} event(s) requiring investigation.`
    );
  }
  if (discoveryMinusKnownEventsInDb > 0) {
    discrepancyFlags.push('discovered_events_not_yet_in_db');
    notes.push(
      `${discoveryMinusKnownEventsInDb} event(s) from the dry-run discovery count are not yet in hist_game_queue or hist_games. Do not assume all are missing final games until schedule status is verified (may include postponed, cancelled, non-final, or undiscovered events).`
    );
  } else if (discoveryMinusKnownEventsInDb < 0) {
    discrepancyFlags.push('db_exceeds_discovery_baseline');
    notes.push(
      `Known DB events (${distinctKnownEventsInDb}) exceed dry-run discovery count (${baseline.discoveredUniqueEvents}) by ${Math.abs(discoveryMinusKnownEventsInDb)}. Verify rescheduled/duplicate/special events.`
    );
  }

  return {
    seasonYear: baseline.seasonYear,
    seasonLabel: baseline.label,
    discoveredBaselineEvents: baseline.discoveredUniqueEvents,
    histGamesTotal,
    histGamesCompleted,
    histGamesBySeasonType,
    queueTotal,
    queueCounts,
    queueOtherStateCount,
    postponedQueueTotal,
    postponedPending,
    postponedSkippedNonfinal,
    postponedOtherState,
    skippedNonfinalNonPostponed,
    playerGameStatsRows,
    teamGameStatsRows,
    gamesWithoutQueue,
    importedQueueWithoutGame,
    queueWithoutGameTotal,
    distinctKnownEventsInDb,
    discoveryMinusKnownEventsInDb,
    discoveryMinusHistGamesTotal,
    discoveryMinusQueueTotal,
    discrepancyFlags,
    notes,
  };
}

// ============================================================================
// Read-Only Runner & Report Builder
// ============================================================================

export async function runStage8CHistoryBaselineAudit(
  client: D1Client,
  databaseId: string,
  options: { nowIso?: () => string; recentRunsLimit?: number } = {}
): Promise<Stage8CAuditReport> {
  const verifiedDbId = verifyAllowedHistoryDatabaseId(databaseId);
  const recentRunsLimit = Math.max(
    1,
    Math.min(500, Math.trunc(options.recentRunsLimit ?? STAGE8C_DEFAULT_RECENT_RUNS_LIMIT))
  );

  let queriesExecuted = 0;
  let totalRowsWrittenVerified = 0;
  let totalChangesVerified = 0;

  async function execReadOnly(
    sql: string,
    params: SqlParam[],
    label: string
  ): Promise<Array<Record<string, unknown>>> {
    assertReadOnlySelectSql(sql, label);
    queriesExecuted++;
    const res = await client.query(sql, params, label);
    if (
      typeof res.rowsWritten !== 'number' ||
      !Number.isInteger(res.rowsWritten) ||
      res.rowsWritten < 0
    ) {
      throw new Stage8CAuditError(
        `[${label}] Missing or invalid rowsWritten metric (${String(res.rowsWritten)}).`
      );
    }
    if (
      typeof res.changes !== 'number' ||
      !Number.isInteger(res.changes) ||
      res.changes < 0
    ) {
      throw new Stage8CAuditError(
        `[${label}] Missing or invalid changes metric (${String(res.changes)}).`
      );
    }
    totalRowsWrittenVerified += res.rowsWritten;
    totalChangesVerified += res.changes;
    if (res.rowsWritten !== 0 || res.changes !== 0) {
      throw new Stage8CAuditError(
        `[${label}] Read-only invariant violated: rowsWritten=${res.rowsWritten}, changes=${res.changes}.`
      );
    }
    return Array.isArray(res.results) ? res.results : [];
  }

  // Fail closed if the target database does not contain the exact expected history schema tables.
  const tableRows = await execReadOnly(AUDIT_SCHEMA_TABLES_SQL, [], 'stage8c_verify_schema_tables');
  const verifiedTables = tableRows
    .map((r) => String(r.name ?? '').trim())
    .filter((n) => n.length > 0)
    .sort();
  const missingTables = STAGE8C_REQUIRED_TABLES.filter((t) => !verifiedTables.includes(t));
  if (missingTables.length > 0) {
    throw new Stage8CAuditError(
      `Database identity/schema verification failed: missing required table(s): ${missingTables.join(', ')}.`
    );
  }

  const seasonParams: SqlParam[] = [...STAGE8C_TARGET_SEASON_YEARS];

  const [
    queueCountRows,
    queueUniqRows,
    queueGlobalUniqRows,
    queueDupRows,
    gamesCountRows,
    gamesDupRows,
    playerStatsRows,
    teamStatsRows,
    queueNoGameSummaryRows,
    importedNoGameRows,
    gamesNoQueueRows,
    mismatchRows,
    skippedRows,
    errorRows,
    postponedRowsRaw,
    recentRunsRaw,
    nonTargetSeasonRaw,
  ] = await Promise.all([
    execReadOnly(AUDIT_QUEUE_COUNTS_SQL, seasonParams, 'stage8c_queue_counts'),
    execReadOnly(AUDIT_QUEUE_UNIQUENESS_SQL, seasonParams, 'stage8c_queue_uniqueness'),
    execReadOnly(AUDIT_QUEUE_GLOBAL_UNIQUENESS_SQL, [], 'stage8c_queue_global_uniqueness'),
    execReadOnly(AUDIT_QUEUE_DUPLICATES_SQL, [], 'stage8c_queue_duplicates'),
    execReadOnly(AUDIT_HIST_GAMES_COUNTS_SQL, seasonParams, 'stage8c_hist_games_counts'),
    execReadOnly(AUDIT_HIST_GAMES_DUPLICATES_SQL, [], 'stage8c_hist_games_duplicates'),
    execReadOnly(AUDIT_PLAYER_STATS_COUNTS_SQL, seasonParams, 'stage8c_player_stats_counts'),
    execReadOnly(AUDIT_TEAM_STATS_COUNTS_SQL, seasonParams, 'stage8c_team_stats_counts'),
    execReadOnly(AUDIT_QUEUE_WITHOUT_GAME_SUMMARY_SQL, seasonParams, 'stage8c_queue_no_game_summary'),
    execReadOnly(AUDIT_IMPORTED_QUEUE_WITHOUT_GAME_SQL, seasonParams, 'stage8c_imported_no_game'),
    execReadOnly(AUDIT_GAMES_WITHOUT_QUEUE_SQL, seasonParams, 'stage8c_games_no_queue'),
    execReadOnly(AUDIT_QUEUE_GAME_MISMATCH_SQL, seasonParams, 'stage8c_queue_game_mismatch'),
    execReadOnly(AUDIT_SKIPPED_NONFINAL_ROWS_SQL, seasonParams, 'stage8c_skipped_nonfinal'),
    execReadOnly(AUDIT_ERROR_ROWS_SQL, seasonParams, 'stage8c_error_rows'),
    execReadOnly(AUDIT_POSTPONED_QUEUE_ROWS_SQL, seasonParams, 'stage8c_postponed_rows'),
    execReadOnly(AUDIT_RECENT_COLLECTION_RUNS_SQL, [recentRunsLimit], 'stage8c_recent_runs'),
    execReadOnly(AUDIT_NON_TARGET_SEASON_COUNTS_SQL, seasonParams, 'stage8c_non_target_seasons'),
  ]);

  // Pre-seed full 5 x 3 matrix (2022..2026 x 2,3,5) so empty buckets are always explicit zeros.
  const matrix = new Map<string, SeasonTypeBaselineRow>();
  const bucketKey = (sy: number, st: number): string => `${sy}|${st}`;
  for (const sy of STAGE8C_TARGET_SEASON_YEARS) {
    for (const st of STAGE8C_SEASON_TYPES) {
      matrix.set(bucketKey(sy, st), {
        seasonYear: sy,
        seasonLabel: seasonLabelFor(sy),
        seasonType: st,
        seasonTypeLabel: seasonTypeLabelFor(st),
        queueCounts: emptyQueueCounts(),
        queueOtherStateCount: 0,
        queueTotal: 0,
        histGamesTotal: 0,
        histGamesDistinctEventIds: 0,
        histGamesCompleted: 0,
        histGamesIncomplete: 0,
        earliestGameDateUtc: null,
        latestGameDateUtc: null,
        playerGameStatsRows: 0,
        playerGameStatsDistinctEventIds: 0,
        teamGameStatsRows: 0,
        teamGameStatsDistinctEventIds: 0,
        queueWithoutGameCount: 0,
        importedQueueWithoutGameCount: 0,
        gamesWithoutQueueCount: 0,
        postponedQueueCount: 0,
      });
    }
  }

  const ensureBucket = (sy: number, st: number): SeasonTypeBaselineRow => {
    const key = bucketKey(sy, st);
    let existing = matrix.get(key);
    if (!existing) {
      existing = {
        seasonYear: sy,
        seasonLabel: seasonLabelFor(sy),
        seasonType: st,
        seasonTypeLabel: seasonTypeLabelFor(st),
        queueCounts: emptyQueueCounts(),
        queueOtherStateCount: 0,
        queueTotal: 0,
        histGamesTotal: 0,
        histGamesDistinctEventIds: 0,
        histGamesCompleted: 0,
        histGamesIncomplete: 0,
        earliestGameDateUtc: null,
        latestGameDateUtc: null,
        playerGameStatsRows: 0,
        playerGameStatsDistinctEventIds: 0,
        teamGameStatsRows: 0,
        teamGameStatsDistinctEventIds: 0,
        queueWithoutGameCount: 0,
        importedQueueWithoutGameCount: 0,
        gamesWithoutQueueCount: 0,
        postponedQueueCount: 0,
      };
      matrix.set(key, existing);
    }
    return existing;
  };

  const unscopedOrUnexpectedQueueRows: Stage8CAuditReport['unscopedOrUnexpectedQueueRows'] = [];
  for (const r of queueCountRows) {
    const rawSy = toInt(r.season_year);
    const rawSt = toInt(r.season_type);
    const sy = rawSy === -1 ? null : rawSy;
    const st = rawSt === -1 ? null : rawSt;
    const state = String(r.state ?? 'unknown');
    const count = toInt(r.row_count);
    if (sy === null || st === null || !STAGE8C_TARGET_SEASON_YEARS.includes(sy) || !isTargetSeasonType(st)) {
      unscopedOrUnexpectedQueueRows.push({
        seasonYear: sy,
        seasonType: st,
        state,
        rowCount: count,
      });
      continue;
    }
    const bucket = ensureBucket(sy, st);
    if (isQueueState(state)) bucket.queueCounts[state] += count;
    else bucket.queueOtherStateCount += count;
    bucket.queueTotal += count;
  }

  for (const r of gamesCountRows) {
    const sy = toInt(r.season_year);
    const st = toInt(r.season_type);
    const bucket = ensureBucket(sy, st);
    bucket.histGamesTotal += toInt(r.total_rows);
    bucket.histGamesDistinctEventIds += toInt(r.distinct_event_ids);
    bucket.histGamesCompleted += toInt(r.completed_games);
    bucket.histGamesIncomplete += toInt(r.incomplete_games);
    const earliest = toNullableStr(r.earliest_game_date_utc);
    const latest = toNullableStr(r.latest_game_date_utc);
    if (earliest && (!bucket.earliestGameDateUtc || earliest < bucket.earliestGameDateUtc)) {
      bucket.earliestGameDateUtc = earliest;
    }
    if (latest && (!bucket.latestGameDateUtc || latest > bucket.latestGameDateUtc)) {
      bucket.latestGameDateUtc = latest;
    }
  }

  for (const r of playerStatsRows) {
    const bucket = ensureBucket(toInt(r.season_year), toInt(r.season_type));
    bucket.playerGameStatsRows += toInt(r.row_count);
    bucket.playerGameStatsDistinctEventIds += toInt(r.distinct_event_ids);
  }

  for (const r of teamStatsRows) {
    const bucket = ensureBucket(toInt(r.season_year), toInt(r.season_type));
    bucket.teamGameStatsRows += toInt(r.row_count);
    bucket.teamGameStatsDistinctEventIds += toInt(r.distinct_event_ids);
  }

  const queueWithoutGameSummary: QueueWithoutGameSummaryRow[] = queueNoGameSummaryRows.map((r) => {
    const rawSy = toInt(r.season_year);
    const rawSt = toInt(r.season_type);
    const sy = rawSy === -1 ? null : rawSy;
    const st = rawSt === -1 ? null : rawSt;
    const state = String(r.state ?? 'unknown');
    const rowCount = toInt(r.row_count);
    if (sy !== null && st !== null && STAGE8C_TARGET_SEASON_YEARS.includes(sy) && isTargetSeasonType(st)) {
      const bucket = ensureBucket(sy, st);
      bucket.queueWithoutGameCount += rowCount;
      if (state === 'imported') bucket.importedQueueWithoutGameCount += rowCount;
    }
    return {
      seasonYear: sy,
      seasonLabel: seasonLabelFor(sy),
      seasonType: st,
      seasonTypeLabel: seasonTypeLabelFor(st),
      state,
      rowCount,
    };
  });

  const gamesWithoutQueue: OrphanHistGameRow[] = gamesNoQueueRows.map((r) => {
    const sy = toInt(r.season_year);
    const st = toInt(r.season_type);
    const bucket = ensureBucket(sy, st);
    bucket.gamesWithoutQueueCount += 1;
    return {
      eventId: String(r.event_id ?? '').trim(),
      seasonYear: sy,
      seasonLabel: seasonLabelFor(sy),
      seasonType: st,
      seasonTypeLabel: seasonTypeLabelFor(st),
      gameDateUtc: String(r.game_date_utc ?? ''),
      statusName: String(r.status_name ?? ''),
      completed: toInt(r.completed),
      source: String(r.source ?? ''),
    };
  });

  const postponed = postponedRowsRaw.map(mapInvestigationRow);
  for (const pr of postponed) {
    if (
      pr.seasonYear !== null &&
      pr.seasonType !== null &&
      STAGE8C_TARGET_SEASON_YEARS.includes(pr.seasonYear) &&
      isTargetSeasonType(pr.seasonType)
    ) {
      ensureBucket(pr.seasonYear, pr.seasonType).postponedQueueCount += 1;
    }
  }

  const skippedNonfinal = skippedRows.map(mapInvestigationRow);
  const allErrors = errorRows.map(mapInvestigationRow);
  const errors = allErrors.filter((r) => r.state === 'error');
  const permanentErrors = allErrors.filter((r) => r.state === 'permanent_error');
  const importedQueueWithoutGame = importedNoGameRows.map(mapInvestigationRow);

  const queueGameMismatches: QueueGameMismatchRow[] = mismatchRows.map((r) => {
    const rawQsy = toNullableInt(r.queue_season_year);
    const rawQst = toNullableInt(r.queue_season_type);
    const queueSeasonYear = rawQsy;
    const queueSeasonType = rawQst;
    const queueState = String(r.queue_state ?? '');
    const gameSeasonYear = toInt(r.game_season_year);
    const gameSeasonType = toInt(r.game_season_type);
    const mismatchKinds: string[] = [];
    if (queueState !== 'imported') mismatchKinds.push('queue_state_not_imported');
    if (queueSeasonYear === null || queueSeasonYear !== gameSeasonYear) {
      mismatchKinds.push('season_year_mismatch');
    }
    if (queueSeasonType === null || queueSeasonType !== gameSeasonType) {
      mismatchKinds.push('season_type_mismatch');
    }
    return {
      eventId: String(r.event_id ?? '').trim(),
      queueSeasonYear,
      queueSeasonType,
      queueState,
      gameSeasonYear,
      gameSeasonType,
      gameStatusName: String(r.game_status_name ?? ''),
      gameCompleted: toInt(r.game_completed),
      mismatchKinds,
    };
  });

  const duplicateQueueEventIds: DuplicateEventRow[] = queueDupRows.map((r) => ({
    eventId: String(r.event_id ?? '').trim(),
    rowCount: toInt(r.row_count),
  }));
  const duplicateHistGameEventIds: DuplicateEventRow[] = gamesDupRows.map((r) => ({
    eventId: String(r.event_id ?? '').trim(),
    rowCount: toInt(r.row_count),
  }));

  const bySeasonAndType = Array.from(matrix.values()).sort((a, b) =>
    a.seasonYear !== b.seasonYear ? a.seasonYear - b.seasonYear : a.seasonType - b.seasonType
  );

  const reconciliationBySeason: SeasonReconciliationRow[] = STAGE8C_DISCOVERY_BASELINES.map(
    (baseline) => {
      const seasonTypeRows = bySeasonAndType.filter((r) => r.seasonYear === baseline.seasonYear);
      const mismatchCount = queueGameMismatches.filter(
        (m) => m.gameSeasonYear === baseline.seasonYear || m.queueSeasonYear === baseline.seasonYear
      ).length;
      return computeSeasonReconciliation({
        baseline,
        seasonTypeRows,
        postponedRows: postponed,
        mismatchCount,
      });
    }
  );

  const recentCollectionRuns: CollectionRunRecord[] = recentRunsRaw.map((r) => {
    const startedAt = toInt(r.started_at);
    const finishedAt = toNullableInt(r.finished_at);
    const gamesImported = toInt(r.games_imported);
    const rowsWrittenActual = toInt(r.rows_written_actual);
    return {
      runId: String(r.run_id ?? ''),
      mode: String(r.mode ?? ''),
      status: String(r.status ?? ''),
      startedAt,
      startedAtIso: toIsoOrNull(startedAt),
      finishedAt,
      finishedAtIso: toIsoOrNull(finishedAt),
      durationMs: finishedAt !== null && finishedAt >= startedAt ? finishedAt - startedAt : null,
      gamesDiscovered: toInt(r.games_discovered),
      gamesImported,
      gamesSkipped: toInt(r.games_skipped),
      gamesErrored: toInt(r.games_errored),
      rowsWrittenActual,
      rowsWrittenPerImportedGame:
        gamesImported > 0 ? Number((rowsWrittenActual / gamesImported).toFixed(2)) : null,
    };
  });

  const nonTargetSeasonCounts = nonTargetSeasonRaw.map((r) => ({
    tableName: String(r.table_name ?? ''),
    seasonYear: toInt(r.season_year),
    rowCount: toInt(r.row_count),
  }));

  const totalsQueueCounts = emptyQueueCounts();
  let totalsQueueOther = 0;
  let totalsHistGames = 0;
  let totalsHistGamesCompleted = 0;
  let totalsPlayerRows = 0;
  let totalsTeamRows = 0;
  let totalsGamesNoQueue = 0;
  let totalsImportedNoGame = 0;
  let totalsPostponed = 0;
  let totalsDiscovered = 0;
  let totalsDistinctKnown = 0;

  for (const rec of reconciliationBySeason) {
    totalsDiscovered += rec.discoveredBaselineEvents;
    totalsHistGames += rec.histGamesTotal;
    totalsHistGamesCompleted += rec.histGamesCompleted;
    for (const st of STAGE8C_QUEUE_STATES) totalsQueueCounts[st] += rec.queueCounts[st];
    totalsQueueOther += rec.queueOtherStateCount;
    totalsPostponed += rec.postponedQueueTotal;
    totalsPlayerRows += rec.playerGameStatsRows;
    totalsTeamRows += rec.teamGameStatsRows;
    totalsGamesNoQueue += rec.gamesWithoutQueue;
    totalsImportedNoGame += rec.importedQueueWithoutGame;
    totalsDistinctKnown += rec.distinctKnownEventsInDb;
  }
  const totalsQueueTotal =
    totalsQueueCounts.pending +
    totalsQueueCounts.imported +
    totalsQueueCounts.skipped_nonfinal +
    totalsQueueCounts.error +
    totalsQueueCounts.permanent_error +
    totalsQueueOther;

  const inconsistencies: string[] = [];
  if (duplicateQueueEventIds.length > 0) {
    inconsistencies.push(
      `Found ${duplicateQueueEventIds.length} duplicate event_id group(s) in hist_game_queue.`
    );
  }
  if (duplicateHistGameEventIds.length > 0) {
    inconsistencies.push(
      `Found ${duplicateHistGameEventIds.length} duplicate event_id group(s) in hist_games.`
    );
  }
  if (importedQueueWithoutGame.length > 0) {
    inconsistencies.push(
      `Found ${importedQueueWithoutGame.length} queue row(s) with state='imported' missing a matching hist_games row.`
    );
  }
  if (gamesWithoutQueue.length > 0) {
    inconsistencies.push(
      `Found ${gamesWithoutQueue.length} hist_games row(s) without a matching hist_game_queue record.`
    );
  }
  if (queueGameMismatches.length > 0) {
    inconsistencies.push(
      `Found ${queueGameMismatches.length} state or season_year/season_type mismatch(es) between hist_game_queue and hist_games.`
    );
  }
  if (unscopedOrUnexpectedQueueRows.length > 0) {
    const count = unscopedOrUnexpectedQueueRows.reduce((acc, r) => acc + r.rowCount, 0);
    inconsistencies.push(
      `Found ${count} queue row(s) with NULL or unexpected season_year/season_type metadata.`
    );
  }
  for (const row of bySeasonAndType) {
    if (row.histGamesTotal > 0 && row.teamGameStatsDistinctEventIds !== row.histGamesTotal) {
      inconsistencies.push(
        `${row.seasonLabel} ${row.seasonTypeLabel}: hist_games=${row.histGamesTotal} but hist_team_game_stats distinct event_ids=${row.teamGameStatsDistinctEventIds}.`
      );
    }
    if (row.histGamesTotal > 0 && row.playerGameStatsDistinctEventIds !== row.histGamesTotal) {
      inconsistencies.push(
        `${row.seasonLabel} ${row.seasonTypeLabel}: hist_games=${row.histGamesTotal} but hist_player_game_stats distinct event_ids=${row.playerGameStatsDistinctEventIds}.`
      );
    }
  }

  const limitations: string[] = [
    'Dry-run schedule discovery counts (2021-22: 1,334; 2022-23: 1,321; 2023-24: 1,321; 2024-25: 1,326; 2025-26: 1,326) are ESPN discovery totals, not assumed final-game or import counts.',
    'hist_collection_runs schema (0001_initial_schema.sql) does not record season_year, error messages, or warnings.',
    'Out-of-scope seasons (e.g., current in-progress season 2026-27 / year 2027) are excluded from the baseline matrix and shown only as informational non-target counts.',
    'Zero raw database rows or credentials are exported by this audit; only aggregate baseline counts, run summaries, and exact event IDs requiring investigation are included.',
  ];

  const queueScopedUniq = queueUniqRows[0] ?? {};
  const queueGlobalUniq = queueGlobalUniqRows[0] ?? {};

  return {
    reportType: 'stage8c_history_baseline_audit',
    generatedAt: (options.nowIso ?? (() => new Date().toISOString()))(),
    source: TARGET_HISTORY_DB_NAME,
    databaseId: verifiedDbId,
    targetSeasons: [...STAGE8C_TARGET_SEASON_YEARS],
    targetSeasonTypes: [...STAGE8C_SEASON_TYPES],
    readOnlyVerified: totalRowsWrittenVerified === 0 && totalChangesVerified === 0,
    zeroWritesConfirmed: totalRowsWrittenVerified === 0 && totalChangesVerified === 0,
    queriesExecuted,
    totalRowsWrittenVerified,
    totalChangesVerified,
    verifiedTables,
    uniqueness: {
      queueScopedTotalRows: toInt(queueScopedUniq.total_rows),
      queueScopedUniqueEventIds: toInt(queueScopedUniq.unique_event_ids),
      queueGlobalTotalRows: toInt(queueGlobalUniq.total_rows),
      queueGlobalUniqueEventIds: toInt(queueGlobalUniq.unique_event_ids),
      duplicateQueueEventIds,
      duplicateHistGameEventIds,
    },
    totals: {
      discoveredBaselineEvents: totalsDiscovered,
      histGamesTotal: totalsHistGames,
      histGamesCompleted: totalsHistGamesCompleted,
      queueTotal: totalsQueueTotal,
      queueCounts: totalsQueueCounts,
      queueOtherStateCount: totalsQueueOther,
      postponedQueueTotal: totalsPostponed,
      playerGameStatsRows: totalsPlayerRows,
      teamGameStatsRows: totalsTeamRows,
      gamesWithoutQueue: totalsGamesNoQueue,
      importedQueueWithoutGame: totalsImportedNoGame,
      distinctKnownEventsInDb: totalsDistinctKnown,
      discoveryMinusKnownEventsInDb: totalsDiscovered - totalsDistinctKnown,
    },
    bySeasonAndType,
    unscopedOrUnexpectedQueueRows,
    nonTargetSeasonCounts,
    reconciliationBySeason,
    queueWithoutGameSummary,
    investigations: {
      skippedNonfinal,
      errors,
      permanentErrors,
      postponed,
      importedQueueWithoutGame,
      gamesWithoutQueue,
      queueGameMismatches,
    },
    recentCollectionRuns,
    inconsistencies,
    limitations,
  };
}

// ============================================================================
// Markdown Renderer
// ============================================================================

function mdCell(v: string | number | null | undefined): string {
  if (v === null || v === undefined || v === '') return '-';
  return String(v).replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
}

export function renderStage8CMarkdownReport(report: Stage8CAuditReport): string {
  const lines: string[] = [];
  lines.push('# Stage 8C: Historical Database Baseline Audit');
  lines.push('');
  lines.push(`- **Generated at:** ${report.generatedAt}`);
  lines.push(`- **Database:** \`${report.source}\` (\`${report.databaseId}\`)`);
  lines.push(
    `- **Zero database rows written confirmed:** \`${report.zeroWritesConfirmed}\` ` +
      `(queriesExecuted=${report.queriesExecuted}, rowsWritten=${report.totalRowsWrittenVerified}, changes=${report.totalChangesVerified})`
  );
  lines.push(`- **Verified schema tables:** ${report.verifiedTables.map((t) => `\`${t}\``).join(', ')}`);
  lines.push('');

  lines.push('## 1. Executive Baseline Totals (2021-22 through 2025-26)');
  lines.push('');
  lines.push(`- **Dry-run discovery baseline (not assumed final games):** ${report.totals.discoveredBaselineEvents.toLocaleString()}`);
  lines.push(`- **Distinct known events in DB (\`hist_game_queue ∪ hist_games\`):** ${report.totals.distinctKnownEventsInDb.toLocaleString()}`);
  lines.push(`- **Discovery minus known DB events:** ${report.totals.discoveryMinusKnownEventsInDb.toLocaleString()}`);
  lines.push(`- **\`hist_games\` total / completed:** ${report.totals.histGamesTotal.toLocaleString()} / ${report.totals.histGamesCompleted.toLocaleString()}`);
  lines.push(`- **\`hist_game_queue\` total:** ${report.totals.queueTotal.toLocaleString()} (pending=${report.totals.queueCounts.pending}, imported=${report.totals.queueCounts.imported}, skipped_nonfinal=${report.totals.queueCounts.skipped_nonfinal}, error=${report.totals.queueCounts.error}, permanent_error=${report.totals.queueCounts.permanent_error}, other=${report.totals.queueOtherStateCount})`);
  lines.push(`- **Postponed events identified in queue:** ${report.totals.postponedQueueTotal}`);
  lines.push(`- **\`hist_player_game_stats\` rows:** ${report.totals.playerGameStatsRows.toLocaleString()}`);
  lines.push(`- **\`hist_team_game_stats\` rows:** ${report.totals.teamGameStatsRows.toLocaleString()}`);
  lines.push(`- **Queue uniqueness (scoped / global):** ${report.uniqueness.queueScopedUniqueEventIds}/${report.uniqueness.queueScopedTotalRows} scoped, ${report.uniqueness.queueGlobalUniqueEventIds}/${report.uniqueness.queueGlobalTotalRows} global`);
  lines.push(`- **Duplicate \`event_id\` groups:** queue=${report.uniqueness.duplicateQueueEventIds.length}, \`hist_games\`=${report.uniqueness.duplicateHistGameEventIds.length}`);
  lines.push(`- **Imported queue rows without \`hist_games\`:** ${report.totals.importedQueueWithoutGame}`);
  lines.push(`- **\`hist_games\` rows without queue record:** ${report.totals.gamesWithoutQueue}`);
  lines.push('');

  lines.push('## 2. Dry-Run Discovery Reconciliation by Season');
  lines.push('');
  lines.push('| Season | Discovered (Dry-Run) | Known in DB | Disc - Known | `hist_games` | Queue Imported | Pending | Skipped (Non-Postponed) | Postponed | Error | Perm Error | Games No Queue | Imported No Game | Flags |');
  lines.push('|:---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|:---|');
  for (const r of report.reconciliationBySeason) {
    const flags = r.discrepancyFlags.length > 0 ? r.discrepancyFlags.join(', ') : 'ok';
    lines.push(
      `| ${r.seasonLabel} (${r.seasonYear}) | ${r.discoveredBaselineEvents} | ${r.distinctKnownEventsInDb} | ${r.discoveryMinusKnownEventsInDb} | ${r.histGamesTotal} | ${r.queueCounts.imported} | ${r.queueCounts.pending} | ${r.skippedNonfinalNonPostponed} | ${r.postponedQueueTotal} | ${r.queueCounts.error} | ${r.queueCounts.permanent_error} | ${r.gamesWithoutQueue} | ${r.importedQueueWithoutGame} | ${mdCell(flags)} |`
    );
  }
  lines.push('');

  for (const r of report.reconciliationBySeason) {
    if (r.notes.length === 0) continue;
    lines.push(`### ${r.seasonLabel} (${r.seasonYear}) Notes`);
    for (const note of r.notes) lines.push(`- ${note}`);
    lines.push('');
  }

  lines.push('## 3. Exact Counts by Season and Season Type');
  lines.push('');
  lines.push('| Season | Type | `hist_games` (Done/All) | Player Stat Rows (Games) | Team Stat Rows (Games) | Queue Total | Pending | Imported | Skipped | Error | Perm Error | Queue No Game | Games No Queue | Earliest UTC | Latest UTC |');
  lines.push('|:---|:---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|:---|:---|');
  for (const row of report.bySeasonAndType) {
    lines.push(
      `| ${row.seasonLabel} (${row.seasonYear}) | ${row.seasonType} (${row.seasonTypeLabel}) | ${row.histGamesCompleted}/${row.histGamesTotal} | ${row.playerGameStatsRows} (${row.playerGameStatsDistinctEventIds}) | ${row.teamGameStatsRows} (${row.teamGameStatsDistinctEventIds}) | ${row.queueTotal} | ${row.queueCounts.pending} | ${row.queueCounts.imported} | ${row.queueCounts.skipped_nonfinal} | ${row.queueCounts.error} | ${row.queueCounts.permanent_error} | ${row.queueWithoutGameCount} | ${row.gamesWithoutQueueCount} | ${mdCell(row.earliestGameDateUtc)} | ${mdCell(row.latestGameDateUtc)} |`
    );
  }
  lines.push('');

  if (report.unscopedOrUnexpectedQueueRows.length > 0) {
    lines.push('### Unscoped / Unexpected Queue Metadata Rows');
    lines.push('');
    lines.push('| Season Year | Season Type | State | Rows |');
    lines.push('|---:|---:|:---|---:|');
    for (const u of report.unscopedOrUnexpectedQueueRows) {
      lines.push(`| ${mdCell(u.seasonYear)} | ${mdCell(u.seasonType)} | ${mdCell(u.state)} | ${u.rowCount} |`);
    }
    lines.push('');
  }

  if (report.nonTargetSeasonCounts.length > 0) {
    lines.push('### Out-of-Scope Seasons (Informational Only)');
    lines.push('');
    lines.push('| Table | Season Year | Rows |');
    lines.push('|:---|---:|---:|');
    for (const n of report.nonTargetSeasonCounts) {
      lines.push(`| \`${n.tableName}\` | ${n.seasonYear} | ${n.rowCount} |`);
    }
    lines.push('');
  }

  lines.push('## 4. Inconsistencies Detected');
  lines.push('');
  if (report.inconsistencies.length === 0) {
    lines.push('- None detected.');
  } else {
    for (const item of report.inconsistencies) lines.push(`- ${item}`);
  }
  lines.push('');

  if (report.queueWithoutGameSummary.length > 0) {
    lines.push('### Queue Rows Without Matching `hist_games` Record (Summary)');
    lines.push('');
    lines.push('| Season | Type | State | Rows |');
    lines.push('|:---|:---|:---|---:|');
    for (const q of report.queueWithoutGameSummary) {
      lines.push(`| ${q.seasonLabel} | ${q.seasonTypeLabel} | ${q.state} | ${q.rowCount} |`);
    }
    lines.push('');
  }

  lines.push('## 5. Exact Event IDs Requiring Investigation');
  lines.push('');

  const writeInvestigationTable = (title: string, rows: QueueInvestigationRow[]): void => {
    lines.push(`### ${title} (${rows.length})`);
    lines.push('');
    if (rows.length === 0) {
      lines.push('- None.');
      lines.push('');
      return;
    }
    lines.push('| Event ID | Season | Type | State | Schedule Status | Postponed | Scheduled UTC | Attempts | HTTP | Last Error |');
    lines.push('|:---|:---|:---|:---|:---|:---|:---|---:|---:|:---|');
    for (const r of rows) {
      lines.push(
        `| \`${r.eventId}\` | ${r.seasonLabel} | ${r.seasonTypeLabel} | ${r.state} | ${mdCell(r.scheduleStatus)} | ${r.isPostponed ? 'yes' : 'no'} | ${mdCell(r.scheduledDateUtc)} | ${r.attempts} | ${mdCell(r.lastHttpStatus)} | ${mdCell(r.lastError)} |`
      );
    }
    lines.push('');
  };

  writeInvestigationTable('`skipped_nonfinal` Records', report.investigations.skippedNonfinal);
  writeInvestigationTable('`error` Records', report.investigations.errors);
  writeInvestigationTable('`permanent_error` Records', report.investigations.permanentErrors);
  writeInvestigationTable(
    'Imported Queue Rows Without `hist_games` Match',
    report.investigations.importedQueueWithoutGame
  );

  lines.push(`### \`hist_games\` Without Queue Record (${report.investigations.gamesWithoutQueue.length})`);
  lines.push('');
  if (report.investigations.gamesWithoutQueue.length === 0) {
    lines.push('- None.');
  } else {
    lines.push('| Event ID | Season | Type | Game Date UTC | Status | Completed | Source |');
    lines.push('|:---|:---|:---|:---|:---|---:|:---|');
    for (const g of report.investigations.gamesWithoutQueue) {
      lines.push(
        `| \`${g.eventId}\` | ${g.seasonLabel} | ${g.seasonTypeLabel} | ${mdCell(g.gameDateUtc)} | ${mdCell(g.statusName)} | ${g.completed} | ${mdCell(g.source)} |`
      );
    }
  }
  lines.push('');

  if (report.investigations.queueGameMismatches.length > 0) {
    lines.push(`### Queue vs \`hist_games\` Mismatches (${report.investigations.queueGameMismatches.length})`);
    lines.push('');
    lines.push('| Event ID | Queue (Year/Type/State) | Game (Year/Type/Status) | Mismatches |');
    lines.push('|:---|:---|:---|:---|');
    for (const m of report.investigations.queueGameMismatches) {
      lines.push(
        `| \`${m.eventId}\` | ${mdCell(m.queueSeasonYear)}/${mdCell(m.queueSeasonType)}/${m.queueState} | ${m.gameSeasonYear}/${m.gameSeasonType}/${mdCell(m.gameStatusName)} | ${mdCell(m.mismatchKinds.join(', '))} |`
      );
    }
    lines.push('');
  }

  lines.push(`## 6. Recent \`hist_collection_runs\` (${report.recentCollectionRuns.length})`);
  lines.push('');
  if (report.recentCollectionRuns.length === 0) {
    lines.push('- None recorded.');
  } else {
    lines.push('| Run ID | Mode | Status | Started UTC | Finished UTC | Duration (s) | Disc | Imp | Skip | Err | Rows Written | Rows/Game |');
    lines.push('|:---|:---|:---|:---|:---|---:|---:|---:|---:|---:|---:|---:|');
    for (const r of report.recentCollectionRuns) {
      const durS = r.durationMs !== null ? (r.durationMs / 1000).toFixed(1) : '-';
      lines.push(
        `| \`${mdCell(r.runId)}\` | ${r.mode} | ${r.status} | ${mdCell(r.startedAtIso)} | ${mdCell(r.finishedAtIso)} | ${durS} | ${r.gamesDiscovered} | ${r.gamesImported} | ${r.gamesSkipped} | ${r.gamesErrored} | ${r.rowsWrittenActual} | ${mdCell(r.rowsWrittenPerImportedGame)} |`
      );
    }
  }
  lines.push('');

  lines.push('## 7. Read-Only Confirmation & Limitations');
  lines.push('');
  lines.push(
    `- **Zero writes confirmation:** Executed ${report.queriesExecuted} single-statement \`SELECT\` queries against \`${report.source}\` (\`${report.databaseId}\`); verified \`totalRowsWritten = ${report.totalRowsWrittenVerified}\` and \`totalChanges = ${report.totalChangesVerified}\`.`
  );
  for (const lim of report.limitations) lines.push(`- ${lim}`);
  lines.push('');

  return `${lines.join('\n')}\n`;
}

// ============================================================================
// CLI Entry Point
// ============================================================================

function parseArg(args: string[], prefix: string): string | null {
  const hit = args.find((a) => a.startsWith(prefix));
  return hit ? hit.slice(prefix.length).trim() : null;
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const live = args.includes('--live');
  const reportJsonPath = parseArg(args, '--report-json=');
  const reportMdPath = parseArg(args, '--report-md=');
  const databaseId =
    parseArg(args, '--database-id=') ??
    process.env.HISTORY_D1_DATABASE_ID ??
    ALLOWED_HISTORY_DB_ID;
  const recentRunsRaw = parseArg(args, '--recent-runs=');
  const recentRunsLimit = recentRunsRaw
    ? Number.parseInt(recentRunsRaw, 10)
    : STAGE8C_DEFAULT_RECENT_RUNS_LIMIT;

  if (!live) {
    console.error(
      'Stage 8C Audit Refused: --live flag not supplied.\n' +
        'This script is strictly read-only and will not fabricate baseline counts.\n\n' +
        'Usage (read-only against leg-picker-history):\n' +
        '  npx tsx scripts/stage8c-history-baseline-audit.ts --live [--database-id=<id>] [--report-json=<path>] [--report-md=<path>] [--recent-runs=50]'
    );
    process.exitCode = 2;
    return;
  }

  const safeDbId = verifyAllowedHistoryDatabaseId(databaseId);
  const accountId = (process.env.CLOUDFLARE_ACCOUNT_ID ?? '').trim();
  const apiToken = (process.env.CLOUDFLARE_API_TOKEN ?? '').trim();
  if (!accountId || !apiToken) {
    throw new Stage8CAuditError('Missing required Cloudflare D1 read-only credentials.');
  }

  const client = createCloudflareD1HttpClient({
    accountId,
    databaseId: safeDbId,
    apiToken,
    timeoutMs: STAGE8C_D1_TIMEOUT_MS,
  });

  const report = await runStage8CHistoryBaselineAudit(client, safeDbId, {
    recentRunsLimit: Number.isFinite(recentRunsLimit)
      ? recentRunsLimit
      : STAGE8C_DEFAULT_RECENT_RUNS_LIMIT,
  });
  const md = renderStage8CMarkdownReport(report);

  if (reportJsonPath) {
    const resolved = path.resolve(reportJsonPath);
    fs.mkdirSync(path.dirname(resolved), { recursive: true });
    fs.writeFileSync(resolved, `${JSON.stringify(report, null, 2)}\n`);
  }
  if (reportMdPath) {
    const resolved = path.resolve(reportMdPath);
    fs.mkdirSync(path.dirname(resolved), { recursive: true });
    fs.writeFileSync(resolved, md);
  }
  console.log(md);
}

const isEntryPoint =
  typeof process.argv[1] === 'string' &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isEntryPoint) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
