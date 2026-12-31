import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  ALLOWED_HISTORY_DB_ID,
  TARGET_HISTORY_DB_NAME,
  createCloudflareD1HttpClient,
  validateTargetDatabaseId,
  type D1Client,
  type SqlParam,
} from './history-import';

/**
 * Stage 7: Pace Data Availability and Historical Coverage Audit (READ-ONLY).
 *
 * Strict safety & scope invariants:
 * - Audit only: does NOT implement any pace adjustment model.
 * - Targets ONLY the allowlisted history database: leg-picker-history (ce896b72-bf03-451b-ac13-0ed3149fc4be).
 * - Executes ONLY single-statement parameterized SELECT queries (zero semicolons, zero mutation SQL).
 * - Fails closed if any D1 response reports meta.rows_written !== 0 or meta.changes !== 0.
 * - Never fabricates, estimates, or coerces missing historical statistics to zero.
 * - Does NOT modify Stage 5/Stage 6 models, live predictions, betting/odds, push notifications, or migrations.
 * - Never prints credentials, tokens, or account IDs.
 */

export const STAGE7_SEASONS: ReadonlyArray<{ seasonYear: number; label: string; isCurrentInProgress: boolean }> =
  Object.freeze([
    { seasonYear: 2022, label: '2021-22', isCurrentInProgress: false },
    { seasonYear: 2023, label: '2022-23', isCurrentInProgress: false },
    { seasonYear: 2024, label: '2023-24', isCurrentInProgress: false },
    { seasonYear: 2025, label: '2024-25', isCurrentInProgress: false },
    { seasonYear: 2026, label: '2025-26', isCurrentInProgress: false },
    { seasonYear: 2027, label: '2026-27', isCurrentInProgress: true },
  ]);

/** Standard NBA reference benchmarks (regular season ~1,230 games; play-in 6 games; playoffs ~79-91 games). */
export const NBA_REFERENCE_REGULAR_SEASON_GAMES = 1230;
export const NBA_REFERENCE_PLAY_IN_GAMES = 6;
export const NBA_REFERENCE_PLAYOFF_MIN_GAMES = 60;
export const NBA_REFERENCE_PLAYOFF_MAX_GAMES = 105;

export const STAGE7_D1_TIMEOUT_MS = 30000;
const FORBIDDEN_SQL_RE =
  /\b(INSERT|UPDATE|DELETE|REPLACE|CREATE|ALTER|DROP|TRUNCATE|VACUUM|ATTACH|DETACH|PRAGMA)\b/i;

export class Stage7AuditError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'Stage7AuditError';
  }
}

export function assertReadOnlySelectSql(sql: string, label = 'query'): void {
  const trimmed = sql.trim();
  if (!trimmed) {
    throw new Stage7AuditError(`[${label}] Empty SQL query rejected.`);
  }
  if (trimmed.includes(';')) {
    throw new Stage7AuditError(`[${label}] Multi-statement SQL (semicolon) rejected.`);
  }
  if (!/^SELECT\b/i.test(trimmed)) {
    throw new Stage7AuditError(`[${label}] Only SELECT queries are permitted.`);
  }
  if (FORBIDDEN_SQL_RE.test(trimmed)) {
    throw new Stage7AuditError(`[${label}] Forbidden SQL keyword detected in read-only audit.`);
  }
}

// ============================================================================
// Pure Possession & Pace Calculation Helpers (strict null propagation)
// ============================================================================

export interface TeamPossessionInputs {
  fga: number | null | undefined;
  fta: number | null | undefined;
  oreb: number | null | undefined;
  turnovers: number | null | undefined;
}

function isValidNonNegFinite(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0;
}

/**
 * Standard estimated team possessions formula:
 *   Possessions = FGA + 0.44 * FTA - OREB + TO
 *
 * Returns null if any input is missing/null/invalid/negative. Never coerces missing stats to 0.
 */
export function calculatePossessions(inputs: TeamPossessionInputs): number | null {
  if (
    !isValidNonNegFinite(inputs.fga) ||
    !isValidNonNegFinite(inputs.fta) ||
    !isValidNonNegFinite(inputs.oreb) ||
    !isValidNonNegFinite(inputs.turnovers)
  ) {
    return null;
  }
  const poss = inputs.fga + 0.44 * inputs.fta - inputs.oreb + inputs.turnovers;
  return Number.isFinite(poss) && poss >= 0 ? poss : null;
}

/**
 * Estimated game pace (possessions per 48 team minutes):
 *   Pace = 48 * ((teamPoss + oppPoss) / 2) / teamMinutes
 *
 * Returns null if either possession estimate or teamMinutes is missing/invalid/non-positive.
 */
export function calculatePace(
  teamPossessions: number | null | undefined,
  oppPossessions: number | null | undefined,
  teamMinutes: number | null | undefined
): number | null {
  if (
    !isValidNonNegFinite(teamPossessions) ||
    !isValidNonNegFinite(oppPossessions) ||
    typeof teamMinutes !== 'number' ||
    !Number.isFinite(teamMinutes) ||
    teamMinutes <= 0
  ) {
    return null;
  }
  const avgPoss = (teamPossessions + oppPossessions) / 2;
  const pace = (48 * avgPoss) / teamMinutes;
  return Number.isFinite(pace) && pace > 0 ? pace : null;
}

/**
 * Converts a team's total player-minutes sum (e.g. ~240 for regulation, ~265 for 1OT)
 * to team game-minutes (~48 regulation, ~53 1OT) by dividing by 5 on-court players.
 */
export function playerMinutesSumToTeamMinutes(playerMinutesSum: number | null | undefined): number | null {
  if (typeof playerMinutesSum !== 'number' || !Number.isFinite(playerMinutesSum) || playerMinutesSum <= 0) {
    return null;
  }
  return playerMinutesSum / 5;
}

// ============================================================================
// Read-Only SQL Queries (all verified against history/migrations/0001_initial_schema.sql)
// ============================================================================

export const AUDIT_GAME_COVERAGE_SQL = `SELECT
  g.season_year,
  COUNT(*) AS total_rows,
  COUNT(DISTINCT g.event_id) AS distinct_games,
  SUM(CASE WHEN g.completed = 1 THEN 1 ELSE 0 END) AS completed_games,
  SUM(CASE WHEN g.completed = 0 THEN 1 ELSE 0 END) AS incomplete_games,
  SUM(CASE WHEN g.season_type = 2 THEN 1 ELSE 0 END) AS regular_rows,
  SUM(CASE WHEN g.season_type = 2 AND g.completed = 1 THEN 1 ELSE 0 END) AS regular_completed,
  SUM(CASE WHEN g.season_type = 3 THEN 1 ELSE 0 END) AS playoff_rows,
  SUM(CASE WHEN g.season_type = 3 AND g.completed = 1 THEN 1 ELSE 0 END) AS playoff_completed,
  SUM(CASE WHEN g.season_type = 5 THEN 1 ELSE 0 END) AS playin_rows,
  SUM(CASE WHEN g.season_type = 5 AND g.completed = 1 THEN 1 ELSE 0 END) AS playin_completed,
  MIN(g.game_date_utc) AS earliest_game_date_utc,
  MAX(g.game_date_utc) AS latest_game_date_utc,
  COUNT(DISTINCT g.game_day_us) AS distinct_game_days
FROM hist_games g
GROUP BY g.season_year
ORDER BY g.season_year ASC`;

export const AUDIT_DUPLICATE_GAMES_SQL = `SELECT COUNT(*) AS duplicate_event_id_groups
FROM (
  SELECT event_id
  FROM hist_games
  GROUP BY event_id
  HAVING COUNT(*) > 1
)`;

export const AUDIT_QUEUE_SUMMARY_SQL = `SELECT
  COALESCE(q.discovered_season_year, -1) AS season_year,
  COALESCE(q.discovered_season_type, -1) AS season_type,
  q.state,
  COUNT(*) AS row_count
FROM hist_game_queue q
GROUP BY COALESCE(q.discovered_season_year, -1), COALESCE(q.discovered_season_type, -1), q.state
ORDER BY season_year ASC, season_type ASC, q.state ASC`;

export const AUDIT_COLLECTION_RUNS_SQL = `SELECT
  r.mode,
  r.status,
  COUNT(*) AS run_count,
  COALESCE(SUM(r.games_discovered), 0) AS total_discovered,
  COALESCE(SUM(r.games_imported), 0) AS total_imported,
  COALESCE(SUM(r.games_skipped), 0) AS total_skipped,
  COALESCE(SUM(r.games_errored), 0) AS total_errored
FROM hist_collection_runs r
GROUP BY r.mode, r.status
ORDER BY r.mode ASC, r.status ASC`;

export const AUDIT_TEAM_STATS_PRESENCE_AND_MISSING_SQL = `SELECT
  g.season_year,
  COUNT(*) AS completed_games,
  SUM(CASE WHEN COALESCE(t.team_rows, 0) = 0 THEN 1 ELSE 0 END) AS games_with_0_team_rows,
  SUM(CASE WHEN COALESCE(t.team_rows, 0) = 1 THEN 1 ELSE 0 END) AS games_with_1_team_row,
  SUM(CASE WHEN COALESCE(t.team_rows, 0) = 2 THEN 1 ELSE 0 END) AS games_with_2_team_rows,
  SUM(CASE WHEN COALESCE(t.team_rows, 0) > 2 THEN 1 ELSE 0 END) AS games_with_gt2_team_rows,
  SUM(CASE WHEN COALESCE(t.team_rows, 0) = 2 AND t.home_rows = 1 AND t.away_rows = 1 THEN 1 ELSE 0 END) AS games_home_away_symmetric,
  SUM(CASE WHEN COALESCE(t.team_rows, 0) = 2 AND t.linked_team_rows = 2 THEN 1 ELSE 0 END) AS games_teams_match_hist_games,
  SUM(CASE WHEN COALESCE(t.team_rows, 0) = 2 AND t.fga_ok = 2 THEN 1 ELSE 0 END) AS games_fga_both,
  SUM(CASE WHEN COALESCE(t.team_rows, 0) = 2 AND t.fta_ok = 2 THEN 1 ELSE 0 END) AS games_fta_both,
  SUM(CASE WHEN COALESCE(t.team_rows, 0) = 2 AND t.oreb_ok = 2 THEN 1 ELSE 0 END) AS games_oreb_both,
  SUM(CASE WHEN COALESCE(t.team_rows, 0) = 2 AND t.dreb_ok = 2 THEN 1 ELSE 0 END) AS games_dreb_both,
  SUM(CASE WHEN COALESCE(t.team_rows, 0) = 2 AND t.player_to_ok = 2 THEN 1 ELSE 0 END) AS games_player_to_both,
  SUM(CASE WHEN COALESCE(t.team_rows, 0) = 2 AND t.team_to_ok = 2 THEN 1 ELSE 0 END) AS games_team_to_both,
  SUM(CASE WHEN COALESCE(t.team_rows, 0) = 2 AND t.total_to_ok = 2 THEN 1 ELSE 0 END) AS games_total_to_both,
  SUM(CASE WHEN COALESCE(t.team_rows, 0) = 2 AND t.poss_total_to_ok = 2 THEN 1 ELSE 0 END) AS games_poss_complete_both_total_to,
  SUM(CASE WHEN COALESCE(t.team_rows, 0) = 2 AND t.poss_player_to_ok = 2 THEN 1 ELSE 0 END) AS games_poss_complete_both_player_to,
  COALESCE(SUM(t.team_rows), 0) AS total_team_rows,
  COALESCE(SUM(t.missing_fga), 0) AS missing_fga_rows,
  COALESCE(SUM(t.missing_fta), 0) AS missing_fta_rows,
  COALESCE(SUM(t.missing_oreb), 0) AS missing_oreb_rows,
  COALESCE(SUM(t.missing_dreb), 0) AS missing_dreb_rows,
  COALESCE(SUM(t.missing_player_to), 0) AS missing_player_to_rows,
  COALESCE(SUM(t.missing_team_to), 0) AS missing_team_to_rows,
  COALESCE(SUM(t.missing_total_to), 0) AS missing_total_to_rows
FROM hist_games g
LEFT JOIN (
  SELECT
    ts.event_id,
    COUNT(*) AS team_rows,
    SUM(CASE WHEN ts.is_home = 1 THEN 1 ELSE 0 END) AS home_rows,
    SUM(CASE WHEN ts.is_home = 0 THEN 1 ELSE 0 END) AS away_rows,
    SUM(CASE WHEN
      (ts.is_home = 1 AND ts.team_id = hg.home_team_id AND ts.opp_team_id = hg.away_team_id)
      OR (ts.is_home = 0 AND ts.team_id = hg.away_team_id AND ts.opp_team_id = hg.home_team_id)
      THEN 1 ELSE 0 END) AS linked_team_rows,
    SUM(CASE WHEN ts.fga IS NOT NULL THEN 1 ELSE 0 END) AS fga_ok,
    SUM(CASE WHEN ts.fta IS NOT NULL THEN 1 ELSE 0 END) AS fta_ok,
    SUM(CASE WHEN ts.oreb IS NOT NULL THEN 1 ELSE 0 END) AS oreb_ok,
    SUM(CASE WHEN ts.dreb IS NOT NULL THEN 1 ELSE 0 END) AS dreb_ok,
    SUM(CASE WHEN ts.player_turnovers IS NOT NULL THEN 1 ELSE 0 END) AS player_to_ok,
    SUM(CASE WHEN ts.team_turnovers IS NOT NULL THEN 1 ELSE 0 END) AS team_to_ok,
    SUM(CASE WHEN ts.total_turnovers IS NOT NULL THEN 1 ELSE 0 END) AS total_to_ok,
    SUM(CASE WHEN ts.fga IS NOT NULL AND ts.fta IS NOT NULL AND ts.oreb IS NOT NULL AND ts.total_turnovers IS NOT NULL THEN 1 ELSE 0 END) AS poss_total_to_ok,
    SUM(CASE WHEN ts.fga IS NOT NULL AND ts.fta IS NOT NULL AND ts.oreb IS NOT NULL AND ts.player_turnovers IS NOT NULL THEN 1 ELSE 0 END) AS poss_player_to_ok,
    SUM(CASE WHEN ts.fga IS NULL THEN 1 ELSE 0 END) AS missing_fga,
    SUM(CASE WHEN ts.fta IS NULL THEN 1 ELSE 0 END) AS missing_fta,
    SUM(CASE WHEN ts.oreb IS NULL THEN 1 ELSE 0 END) AS missing_oreb,
    SUM(CASE WHEN ts.dreb IS NULL THEN 1 ELSE 0 END) AS missing_dreb,
    SUM(CASE WHEN ts.player_turnovers IS NULL THEN 1 ELSE 0 END) AS missing_player_to,
    SUM(CASE WHEN ts.team_turnovers IS NULL THEN 1 ELSE 0 END) AS missing_team_to,
    SUM(CASE WHEN ts.total_turnovers IS NULL THEN 1 ELSE 0 END) AS missing_total_to
  FROM hist_team_game_stats ts
  INNER JOIN hist_games hg ON hg.event_id = ts.event_id
  GROUP BY ts.event_id
) t ON t.event_id = g.event_id
WHERE g.completed = 1
GROUP BY g.season_year
ORDER BY g.season_year ASC`;

export const AUDIT_ORPHAN_TEAM_ROWS_SQL = `SELECT
  COUNT(*) AS orphan_team_rows
FROM hist_team_game_stats ts
LEFT JOIN hist_games g ON g.event_id = ts.event_id
WHERE g.event_id IS NULL`;

export const AUDIT_PLAYER_VS_TEAM_RECONCILIATION_SQL = `SELECT
  ts.season_year,
  COUNT(*) AS team_game_rows_compared,
  SUM(CASE WHEN p.played_rows IS NULL OR p.played_rows = 0 THEN 1 ELSE 0 END) AS missing_player_groups,
  SUM(CASE WHEN p.unknown_rows > 0 THEN 1 ELSE 0 END) AS team_games_with_unknown_players,
  SUM(CASE WHEN p.played_rows > 0 AND p.missing_min_played = 0 THEN 1 ELSE 0 END) AS team_games_complete_player_minutes,
  SUM(CASE WHEN p.played_rows > 0 AND p.missing_min_played = 0 AND p.sum_min >= 235 AND p.sum_min <= 245 THEN 1 ELSE 0 END) AS team_games_reg_minutes_235_245,
  SUM(CASE WHEN p.played_rows > 0 AND p.missing_min_played = 0 AND p.sum_min > 245 AND p.sum_min <= 395 THEN 1 ELSE 0 END) AS team_games_ot_minutes_gt245,
  SUM(CASE WHEN ts.points_for IS NOT NULL AND p.missing_pts_played = 0 AND p.played_rows > 0 AND ts.points_for <> p.sum_pts THEN 1 ELSE 0 END) AS pts_mismatch_count,
  SUM(CASE WHEN ts.fga IS NOT NULL AND p.missing_fga_played = 0 AND p.played_rows > 0 AND ts.fga <> p.sum_fga THEN 1 ELSE 0 END) AS fga_mismatch_count,
  SUM(CASE WHEN ts.fta IS NOT NULL AND p.missing_fta_played = 0 AND p.played_rows > 0 AND ts.fta <> p.sum_fta THEN 1 ELSE 0 END) AS fta_mismatch_count,
  SUM(CASE WHEN ts.oreb IS NOT NULL AND p.missing_oreb_played = 0 AND p.played_rows > 0 AND ts.oreb <> p.sum_oreb THEN 1 ELSE 0 END) AS oreb_mismatch_count,
  SUM(CASE WHEN ts.total_turnovers IS NOT NULL AND p.missing_tov_played = 0 AND p.played_rows > 0 AND ts.total_turnovers <> p.sum_tov THEN 1 ELSE 0 END) AS total_to_vs_player_to_diff_count,
  SUM(CASE WHEN ts.player_turnovers IS NOT NULL AND p.missing_tov_played = 0 AND p.played_rows > 0 AND ts.player_turnovers <> p.sum_tov THEN 1 ELSE 0 END) AS player_to_mismatch_count,
  SUM(CASE WHEN ts.team_turnovers IS NOT NULL AND ts.team_turnovers > 0 THEN 1 ELSE 0 END) AS team_games_with_team_turnovers_gt0
FROM hist_team_game_stats ts
INNER JOIN hist_games g ON g.event_id = ts.event_id
LEFT JOIN (
  SELECT
    ps.event_id,
    ps.team_id,
    SUM(CASE WHEN ps.player_status = 'played' THEN 1 ELSE 0 END) AS played_rows,
    SUM(CASE WHEN ps.player_status = 'unknown' THEN 1 ELSE 0 END) AS unknown_rows,
    SUM(CASE WHEN ps.player_status = 'played' AND ps.min IS NULL THEN 1 ELSE 0 END) AS missing_min_played,
    SUM(CASE WHEN ps.player_status = 'played' AND ps.pts IS NULL THEN 1 ELSE 0 END) AS missing_pts_played,
    SUM(CASE WHEN ps.player_status = 'played' AND ps.fga IS NULL THEN 1 ELSE 0 END) AS missing_fga_played,
    SUM(CASE WHEN ps.player_status = 'played' AND ps.fta IS NULL THEN 1 ELSE 0 END) AS missing_fta_played,
    SUM(CASE WHEN ps.player_status = 'played' AND ps.oreb IS NULL THEN 1 ELSE 0 END) AS missing_oreb_played,
    SUM(CASE WHEN ps.player_status = 'played' AND ps.tov IS NULL THEN 1 ELSE 0 END) AS missing_tov_played,
    COALESCE(SUM(CASE WHEN ps.player_status = 'played' THEN ps.min ELSE 0 END), 0) AS sum_min,
    COALESCE(SUM(CASE WHEN ps.player_status = 'played' THEN ps.pts ELSE 0 END), 0) AS sum_pts,
    COALESCE(SUM(CASE WHEN ps.player_status = 'played' THEN ps.fga ELSE 0 END), 0) AS sum_fga,
    COALESCE(SUM(CASE WHEN ps.player_status = 'played' THEN ps.fta ELSE 0 END), 0) AS sum_fta,
    COALESCE(SUM(CASE WHEN ps.player_status = 'played' THEN ps.oreb ELSE 0 END), 0) AS sum_oreb,
    COALESCE(SUM(CASE WHEN ps.player_status = 'played' THEN ps.tov ELSE 0 END), 0) AS sum_tov
  FROM hist_player_game_stats ps
  GROUP BY ps.event_id, ps.team_id
) p ON p.event_id = ts.event_id AND p.team_id = ts.team_id
WHERE g.completed = 1
GROUP BY ts.season_year
ORDER BY ts.season_year ASC`;

export const AUDIT_PLAYER_GROUPS_WITHOUT_TEAM_STATS_SQL = `SELECT
  COUNT(*) AS player_team_groups_without_team_row
FROM (
  SELECT DISTINCT ps.event_id, ps.team_id
  FROM hist_player_game_stats ps
  LEFT JOIN hist_team_game_stats ts ON ts.event_id = ps.event_id AND ts.team_id = ps.team_id
  WHERE ts.event_id IS NULL
)`;

// ============================================================================
// Types & Pure Report Builders
// ============================================================================

export type SeasonCoverageStatus =
  | 'empty'
  | 'complete_expected'
  | 'in_progress_current'
  | 'partial'
  | 'exceeds_expected';

export type ReadinessStatus =
  | 'SUPPORTED'
  | 'PARTIALLY_SUPPORTED'
  | 'BLOCKED'
  | 'INSUFFICIENT_DATA';

export interface SeasonCoverageRow {
  seasonYear: number;
  seasonLabel: string;
  isCurrentInProgress: boolean;
  totalRows: number;
  distinctGames: number;
  duplicateRowsWithinSeason: number;
  completedGames: number;
  incompleteGames: number;
  regularRows: number;
  regularCompleted: number;
  playoffRows: number;
  playoffCompleted: number;
  playInRows: number;
  playInCompleted: number;
  earliestGameDateUtc: string | null;
  latestGameDateUtc: string | null;
  distinctGameDays: number;
  regularCoveragePctOf1230: number | null;
  coverageStatus: SeasonCoverageStatus;
  queueBreakdown: Record<string, number>;
}

export interface SeasonPaceAvailabilityRow {
  seasonYear: number;
  seasonLabel: string;
  completedGames: number;
  gamesWith0TeamRows: number;
  gamesWith1TeamRow: number;
  gamesWith2TeamRows: number;
  gamesWithGt2TeamRows: number;
  gamesHomeAwaySymmetric: number;
  gamesTeamsMatchHistGames: number;
  gamesFgaBoth: number;
  gamesFtaBoth: number;
  gamesOrebBoth: number;
  gamesDrebBoth: number;
  gamesPlayerToBoth: number;
  gamesTeamToBoth: number;
  gamesTotalToBoth: number;
  gamesPossCompleteBothTotalTo: number;
  gamesPossCompleteBothPlayerTo: number;
  pctPossCompleteBothTotalTo: number | null;
  pctPossCompleteBothPlayerTo: number | null;
  totalTeamRows: number;
  missingRatePct: {
    fga: number | null;
    fta: number | null;
    oreb: number | null;
    dreb: number | null;
    playerTurnovers: number | null;
    teamTurnovers: number | null;
    totalTurnovers: number | null;
  };
}

export interface SeasonReconciliationRow {
  seasonYear: number;
  seasonLabel: string;
  teamGameRowsCompared: number;
  missingPlayerGroups: number;
  teamGamesWithUnknownPlayers: number;
  teamGamesCompletePlayerMinutes: number;
  teamGamesRegMinutes235To245: number;
  teamGamesOtMinutesGt245: number;
  ptsMismatchCount: number;
  fgaMismatchCount: number;
  ftaMismatchCount: number;
  orebMismatchCount: number;
  totalToVsPlayerToDiffCount: number;
  playerToMismatchCount: number;
  teamGamesWithTeamTurnoversGt0: number;
}

export interface ModelLabImplication {
  capability:
    | 'team_pace_adjustment'
    | 'opponent_adjusted_pace'
    | 'player_specific_pace_adjustment'
    | 'historical_walk_forward_evaluation';
  label: string;
  status: ReadinessStatus;
  rationale: string;
}

export interface Stage7AuditReport {
  reportType: 'stage7_pace_coverage_audit';
  generatedAt: string;
  source: string;
  databaseId: string;
  readOnlyVerified: true;
  totalRowsWrittenVerified: 0;
  totalChangesVerified: 0;
  schemaNotes: {
    nativeTeamMinutesColumnPresent: false;
    nativePossessionsColumnPresent: false;
    nativeTeamStatsTablePresent: true;
    teamStatsTableName: 'hist_team_game_stats';
    possessionColumnsAvailable: readonly string[];
    turnoverColumnsAvailable: readonly string[];
    playerMinutesProxyAvailable: true;
  };
  duplicateEventIdGroupsGlobal: number;
  orphanTeamRows: number;
  playerTeamGroupsWithoutTeamRow: number;
  coverageBySeason: SeasonCoverageRow[];
  queueSummary: Array<{ seasonYear: number | null; seasonType: number | null; state: string; rowCount: number }>;
  collectionRunsSummary: Array<{
    mode: string;
    status: string;
    runCount: number;
    totalDiscovered: number;
    totalImported: number;
    totalSkipped: number;
    totalErrored: number;
  }>;
  paceAvailabilityBySeason: SeasonPaceAvailabilityRow[];
  reconciliationBySeason: SeasonReconciliationRow[];
  overallPaceCompleteness: {
    totalCompletedGames: number;
    gamesPossCompleteBothTotalTo: number;
    pctPossCompleteBothTotalTo: number | null;
    gamesHomeAwaySymmetric: number;
    gamesTeamsMatchHistGames: number;
  };
  modelLabImplications: ModelLabImplication[];
  executiveSummary: string[];
  limitations: string[];
  recommendedNextSteps: string[];
}

function toInt(v: unknown): number {
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() ? Number(v) : 0;
  return Number.isFinite(n) ? Math.trunc(n) : 0;
}

function toNullableStr(v: unknown): string | null {
  return typeof v === 'string' && v.trim() ? v.trim() : null;
}

function pct(num: number, den: number): number | null {
  if (den <= 0) return null;
  return Number(((num / den) * 100).toFixed(2));
}

export function classifySeasonCoverage(
  regularCompleted: number,
  isCurrentInProgress: boolean
): SeasonCoverageStatus {
  if (regularCompleted === 0) return 'empty';
  if (isCurrentInProgress) return 'in_progress_current';
  if (regularCompleted > NBA_REFERENCE_REGULAR_SEASON_GAMES + 10) return 'exceeds_expected';
  // Allow slight variation for cancelled/shortened games (~1,220-1,235)
  if (regularCompleted >= 1220) return 'complete_expected';
  return 'partial';
}

function labelForSeason(seasonYear: number): string {
  const known = STAGE7_SEASONS.find((s) => s.seasonYear === seasonYear);
  if (known) return known.label;
  return `${seasonYear - 1}-${String(seasonYear).slice(-2)}`;
}

async function runVerifiedReadOnlyQuery(
  client: D1Client,
  sql: string,
  params: SqlParam[],
  label: string
): Promise<Array<Record<string, unknown>>> {
  assertReadOnlySelectSql(sql, label);
  const res = await client.query(sql, params, label);
  if (res.rowsWritten !== 0 || res.changes !== 0) {
    throw new Stage7AuditError(
      `[${label}] Read-only invariant violated: rowsWritten=${res.rowsWritten}, changes=${res.changes}`
    );
  }
  return res.results;
}

export async function runStage7PaceCoverageAudit(
  client: D1Client,
  databaseId: string,
  options: { nowIso?: () => string } = {}
): Promise<Stage7AuditReport> {
  const verifiedDbId = validateTargetDatabaseId(databaseId);

  const [
    coverageRows,
    dupRows,
    queueRows,
    runsRows,
    paceRows,
    orphanRows,
    reconRows,
    playerNoTeamRows,
  ] = await Promise.all([
    runVerifiedReadOnlyQuery(client, AUDIT_GAME_COVERAGE_SQL, [], 'stage7_game_coverage'),
    runVerifiedReadOnlyQuery(client, AUDIT_DUPLICATE_GAMES_SQL, [], 'stage7_duplicate_games'),
    runVerifiedReadOnlyQuery(client, AUDIT_QUEUE_SUMMARY_SQL, [], 'stage7_queue_summary'),
    runVerifiedReadOnlyQuery(client, AUDIT_COLLECTION_RUNS_SQL, [], 'stage7_collection_runs'),
    runVerifiedReadOnlyQuery(client, AUDIT_TEAM_STATS_PRESENCE_AND_MISSING_SQL, [], 'stage7_pace_availability'),
    runVerifiedReadOnlyQuery(client, AUDIT_ORPHAN_TEAM_ROWS_SQL, [], 'stage7_orphan_team_rows'),
    runVerifiedReadOnlyQuery(client, AUDIT_PLAYER_VS_TEAM_RECONCILIATION_SQL, [], 'stage7_reconciliation'),
    runVerifiedReadOnlyQuery(client, AUDIT_PLAYER_GROUPS_WITHOUT_TEAM_STATS_SQL, [], 'stage7_player_no_team'),
  ]);

  const queueSummary = queueRows.map((r) => {
    const sy = toInt(r.season_year);
    const st = toInt(r.season_type);
    return {
      seasonYear: sy === -1 ? null : sy,
      seasonType: st === -1 ? null : st,
      state: String(r.state ?? 'unknown'),
      rowCount: toInt(r.row_count),
    };
  });

  const queueBySeason = new Map<number, Record<string, number>>();
  for (const q of queueSummary) {
    if (q.seasonYear === null) continue;
    const bucket = queueBySeason.get(q.seasonYear) ?? {};
    bucket[q.state] = (bucket[q.state] ?? 0) + q.rowCount;
    queueBySeason.set(q.seasonYear, bucket);
  }

  const coverageMap = new Map<number, Record<string, unknown>>();
  for (const r of coverageRows) {
    coverageMap.set(toInt(r.season_year), r);
  }

  const allSeasonYears = Array.from(
    new Set([...STAGE7_SEASONS.map((s) => s.seasonYear), ...coverageMap.keys()])
  ).sort((a, b) => a - b);

  const coverageBySeason: SeasonCoverageRow[] = allSeasonYears.map((seasonYear) => {
    const meta = STAGE7_SEASONS.find((s) => s.seasonYear === seasonYear);
    const isCurrentInProgress = meta?.isCurrentInProgress ?? false;
    const row = coverageMap.get(seasonYear);
    const totalRows = row ? toInt(row.total_rows) : 0;
    const distinctGames = row ? toInt(row.distinct_games) : 0;
    const regularCompleted = row ? toInt(row.regular_completed) : 0;
    return {
      seasonYear,
      seasonLabel: labelForSeason(seasonYear),
      isCurrentInProgress,
      totalRows,
      distinctGames,
      duplicateRowsWithinSeason: totalRows - distinctGames,
      completedGames: row ? toInt(row.completed_games) : 0,
      incompleteGames: row ? toInt(row.incomplete_games) : 0,
      regularRows: row ? toInt(row.regular_rows) : 0,
      regularCompleted,
      playoffRows: row ? toInt(row.playoff_rows) : 0,
      playoffCompleted: row ? toInt(row.playoff_completed) : 0,
      playInRows: row ? toInt(row.playin_rows) : 0,
      playInCompleted: row ? toInt(row.playin_completed) : 0,
      earliestGameDateUtc: row ? toNullableStr(row.earliest_game_date_utc) : null,
      latestGameDateUtc: row ? toNullableStr(row.latest_game_date_utc) : null,
      distinctGameDays: row ? toInt(row.distinct_game_days) : 0,
      regularCoveragePctOf1230: pct(regularCompleted, NBA_REFERENCE_REGULAR_SEASON_GAMES),
      coverageStatus: classifySeasonCoverage(regularCompleted, isCurrentInProgress),
      queueBreakdown: queueBySeason.get(seasonYear) ?? {},
    };
  });

  const paceAvailabilityBySeason: SeasonPaceAvailabilityRow[] = paceRows.map((r) => {
    const seasonYear = toInt(r.season_year);
    const completedGames = toInt(r.completed_games);
    const totalTeamRows = toInt(r.total_team_rows);
    const possTotalToBoth = toInt(r.games_poss_complete_both_total_to);
    const possPlayerToBoth = toInt(r.games_poss_complete_both_player_to);
    return {
      seasonYear,
      seasonLabel: labelForSeason(seasonYear),
      completedGames,
      gamesWith0TeamRows: toInt(r.games_with_0_team_rows),
      gamesWith1TeamRow: toInt(r.games_with_1_team_row),
      gamesWith2TeamRows: toInt(r.games_with_2_team_rows),
      gamesWithGt2TeamRows: toInt(r.games_with_gt2_team_rows),
      gamesHomeAwaySymmetric: toInt(r.games_home_away_symmetric),
      gamesTeamsMatchHistGames: toInt(r.games_teams_match_hist_games),
      gamesFgaBoth: toInt(r.games_fga_both),
      gamesFtaBoth: toInt(r.games_fta_both),
      gamesOrebBoth: toInt(r.games_oreb_both),
      gamesDrebBoth: toInt(r.games_dreb_both),
      gamesPlayerToBoth: toInt(r.games_player_to_both),
      gamesTeamToBoth: toInt(r.games_team_to_both),
      gamesTotalToBoth: toInt(r.games_total_to_both),
      gamesPossCompleteBothTotalTo: possTotalToBoth,
      gamesPossCompleteBothPlayerTo: possPlayerToBoth,
      pctPossCompleteBothTotalTo: pct(possTotalToBoth, completedGames),
      pctPossCompleteBothPlayerTo: pct(possPlayerToBoth, completedGames),
      totalTeamRows,
      missingRatePct: {
        fga: pct(toInt(r.missing_fga_rows), totalTeamRows),
        fta: pct(toInt(r.missing_fta_rows), totalTeamRows),
        oreb: pct(toInt(r.missing_oreb_rows), totalTeamRows),
        dreb: pct(toInt(r.missing_dreb_rows), totalTeamRows),
        playerTurnovers: pct(toInt(r.missing_player_to_rows), totalTeamRows),
        teamTurnovers: pct(toInt(r.missing_team_to_rows), totalTeamRows),
        totalTurnovers: pct(toInt(r.missing_total_to_rows), totalTeamRows),
      },
    };
  });

  const reconciliationBySeason: SeasonReconciliationRow[] = reconRows.map((r) => {
    const seasonYear = toInt(r.season_year);
    return {
      seasonYear,
      seasonLabel: labelForSeason(seasonYear),
      teamGameRowsCompared: toInt(r.team_game_rows_compared),
      missingPlayerGroups: toInt(r.missing_player_groups),
      teamGamesWithUnknownPlayers: toInt(r.team_games_with_unknown_players),
      teamGamesCompletePlayerMinutes: toInt(r.team_games_complete_player_minutes),
      teamGamesRegMinutes235To245: toInt(r.team_games_reg_minutes_235_245),
      teamGamesOtMinutesGt245: toInt(r.team_games_ot_minutes_gt245),
      ptsMismatchCount: toInt(r.pts_mismatch_count),
      fgaMismatchCount: toInt(r.fga_mismatch_count),
      ftaMismatchCount: toInt(r.fta_mismatch_count),
      orebMismatchCount: toInt(r.oreb_mismatch_count),
      totalToVsPlayerToDiffCount: toInt(r.total_to_vs_player_to_diff_count),
      playerToMismatchCount: toInt(r.player_to_mismatch_count),
      teamGamesWithTeamTurnoversGt0: toInt(r.team_games_with_team_turnovers_gt0),
    };
  });

  const totalCompletedGames = paceAvailabilityBySeason.reduce((s, r) => s + r.completedGames, 0);
  const totalPossComplete = paceAvailabilityBySeason.reduce((s, r) => s + r.gamesPossCompleteBothTotalTo, 0);
  const totalSymmetric = paceAvailabilityBySeason.reduce((s, r) => s + r.gamesHomeAwaySymmetric, 0);
  const totalMatched = paceAvailabilityBySeason.reduce((s, r) => s + r.gamesTeamsMatchHistGames, 0);
  const overallPossPct = pct(totalPossComplete, totalCompletedGames);

  const partialPastSeasons = coverageBySeason.filter(
    (s) => !s.isCurrentInProgress && (s.coverageStatus === 'partial' || s.coverageStatus === 'empty')
  );
  const completePastSeasons = coverageBySeason.filter(
    (s) => !s.isCurrentInProgress && s.coverageStatus === 'complete_expected'
  );
  const duplicateEventIdGroupsGlobal = toInt(dupRows[0]?.duplicate_event_id_groups);
  const orphanTeamRows = toInt(orphanRows[0]?.orphan_team_rows);
  const playerTeamGroupsWithoutTeamRow = toInt(playerNoTeamRows[0]?.player_team_groups_without_team_row);

  const totalReconTeamRows = reconciliationBySeason.reduce((s, r) => s + r.teamGameRowsCompared, 0);
  const totalCompletePlayerMin = reconciliationBySeason.reduce((s, r) => s + r.teamGamesCompletePlayerMinutes, 0);
  const playerMinPct = pct(totalCompletePlayerMin, totalReconTeamRows);

  const hasReliablePossessions = overallPossPct !== null && overallPossPct >= 95;
  const hasGoodHistory = completePastSeasons.length >= 2;
  const linkClean =
    orphanTeamRows === 0 &&
    duplicateEventIdGroupsGlobal === 0 &&
    totalCompletedGames > 0 &&
    totalMatched === totalCompletedGames &&
    totalSymmetric === totalCompletedGames;

  const modelLabImplications: ModelLabImplication[] = [
    {
      capability: 'team_pace_adjustment',
      label: 'Team Pace Adjustment',
      status: !hasReliablePossessions
        ? totalCompletedGames === 0
          ? 'INSUFFICIENT_DATA'
          : 'BLOCKED'
        : hasGoodHistory && linkClean
          ? 'PARTIALLY_SUPPORTED'
          : 'PARTIALLY_SUPPORTED',
      rationale:
        totalCompletedGames === 0
          ? 'No completed games available in audit dataset.'
          : hasReliablePossessions
            ? `Possession inputs (FGA, FTA, OREB, total_turnovers) are complete for both teams in ${overallPossPct}% of completed games. However, native team_minutes is absent from hist_team_game_stats and hist_games, so true pace per 48 requires validating player-minutes sum proxies (${playerMinPct ?? 0}% complete) before modeling OT games.`
            : `Possession inputs (both teams, total_turnovers) are complete in only ${overallPossPct ?? 0}% of completed games (< 95% threshold). Do not implement team pace adjustments until gaps are resolved.`,
    },
    {
      capability: 'opponent_adjusted_pace',
      label: 'Opponent-Adjusted Pace Feature',
      status:
        totalCompletedGames === 0
          ? 'INSUFFICIENT_DATA'
          : hasReliablePossessions && partialPastSeasons.length === 0 && linkClean
            ? 'PARTIALLY_SUPPORTED'
            : hasReliablePossessions
              ? 'PARTIALLY_SUPPORTED'
              : 'BLOCKED',
      rationale:
        !hasReliablePossessions
          ? 'Requires complete possession inputs for both teams across full-league schedules; currently blocked by incomplete possession inputs.'
          : partialPastSeasons.length > 0
            ? `Team linkage is clean=${linkClean}, possession completeness=${overallPossPct}%, but ${partialPastSeasons.length} historical season(s) (${partialPastSeasons.map((s) => s.seasonLabel).join(', ')}) have partial/empty coverage. Sparse league coverage biases trailing opponent pace benchmarks.`
            : `Both-team possession inputs (${overallPossPct}%) and season coverage support prototyping possessions-per-game; native team_minutes remains absent for exact OT pace adjustment.`,
    },
    {
      capability: 'player_specific_pace_adjustment',
      label: 'Player-Specific Pace Adjustment',
      status: totalCompletedGames === 0 ? 'INSUFFICIENT_DATA' : 'BLOCKED',
      rationale:
        'HISTORY_DB does not store play-by-play stint timestamps or on-court player possessions. Team-level pace can proxy game tempo, but player-specific on-court pace cannot be measured directly from existing tables.',
    },
    {
      capability: 'historical_walk_forward_evaluation',
      label: 'Reliable Historical Walk-Forward Evaluation',
      status:
        totalCompletedGames === 0
          ? 'INSUFFICIENT_DATA'
          : hasGoodHistory && linkClean && partialPastSeasons.length === 0
            ? 'SUPPORTED'
            : 'PARTIALLY_SUPPORTED',
      rationale:
        completePastSeasons.length === 0
          ? 'Zero completed past seasons meet full ~1,230 regular-season game coverage. Finish historical backfill before treating walk-forward pace/defense findings as authoritative.'
          : partialPastSeasons.length > 0
            ? `${completePastSeasons.length} past season(s) appear complete (${completePastSeasons.map((s) => s.seasonLabel).join(', ')}), while ${partialPastSeasons.length} remain partial/empty (${partialPastSeasons.map((s) => s.seasonLabel).join(', ')}).`
            : `All ${completePastSeasons.length} audited past seasons meet expected coverage with clean game/team linkage.`,
    },
  ];

  const executiveSummary: string[] = [
    `Audited ${totalCompletedGames} completed game(s) across ${coverageBySeason.filter((s) => s.totalRows > 0).length} populated season(s) in \`${TARGET_HISTORY_DB_NAME}\` (read-only verified, 0 rows written).`,
    `Global duplicate \`event_id\` groups in \`hist_games\`: ${duplicateEventIdGroupsGlobal}; orphan \`hist_team_game_stats\` rows: ${orphanTeamRows}; player team-groups missing a team-stats row: ${playerTeamGroupsWithoutTeamRow}.`,
    `Complete possession inputs (FGA, FTA, OREB, \`total_turnovers\`) for both teams: ${totalPossComplete}/${totalCompletedGames} (${overallPossPct ?? 'n/a'}%).`,
    `Native \`team_minutes\` / OT-periods column: NOT PRESENT in \`hist_team_game_stats\` or \`hist_games\` (player-minutes sum proxy complete in ${totalCompletePlayerMin}/${totalReconTeamRows} team-game rows, ${playerMinPct ?? 'n/a'}%).`,
  ];

  const limitations: string[] = [
    '`hist_team_game_stats` and `hist_games` have no native `team_minutes`, `game_minutes`, or `overtime`/`periods` column; exact OT pace adjustment requires a verified minutes proxy from `hist_player_game_stats` (which can break when `player_status = "unknown"` or `min IS NULL`).',
    'No play-by-play stint or on-court possession data is stored, so player-specific on-court pace cannot be computed directly.',
    '`2026-27` (`seasonYear = 2027`) is treated as an in-progress season and is not classified as incomplete solely by comparing against 1,230 regular-season games.',
    'Possession formula `FGA + 0.44 * FTA - OREB + TO` is an estimate; `total_turnovers` (including team turnovers) must be preferred over `player_turnovers` to avoid systematic undercounting.',
  ];

  const recommendedNextSteps: string[] = [];
  if (partialPastSeasons.length > 0) {
    recommendedNextSteps.push(
      `Inspect \`hist_game_queue\` states for partial/empty historical season(s) (${partialPastSeasons.map((s) => s.seasonLabel).join(', ')}) and complete safe read-verified historical backfill before running multi-season pace or defense conclusions.`
    );
  }
  if (!hasReliablePossessions && totalCompletedGames > 0) {
    recommendedNextSteps.push(
      'Investigate and resolve missing possession fields (`fga`, `fta`, `oreb`, `total_turnovers`) in `hist_team_game_stats` before designing any pace model.'
    );
  }
  recommendedNextSteps.push(
    'Validate whether player-minutes sum (`SUM(min)` for `played` players) cleanly identifies regulation vs OT games across seasons with zero unknown-status players before choosing a pace denominator.'
  );
  recommendedNextSteps.push(
    'Do NOT implement a player-specific pace adjustment from current tables; consider only a team/game-tempo experimental feature after historical season backfill is verified complete.'
  );

  return {
    reportType: 'stage7_pace_coverage_audit',
    generatedAt: options.nowIso ? options.nowIso() : new Date().toISOString(),
    source: TARGET_HISTORY_DB_NAME,
    databaseId: verifiedDbId,
    readOnlyVerified: true,
    totalRowsWrittenVerified: 0,
    totalChangesVerified: 0,
    schemaNotes: {
      nativeTeamMinutesColumnPresent: false,
      nativePossessionsColumnPresent: false,
      nativeTeamStatsTablePresent: true,
      teamStatsTableName: 'hist_team_game_stats',
      possessionColumnsAvailable: ['fga', 'fta', 'oreb', 'dreb', 'total_turnovers', 'player_turnovers', 'team_turnovers'],
      turnoverColumnsAvailable: ['player_turnovers', 'team_turnovers', 'total_turnovers'],
      playerMinutesProxyAvailable: true,
    },
    duplicateEventIdGroupsGlobal,
    orphanTeamRows,
    playerTeamGroupsWithoutTeamRow,
    coverageBySeason,
    queueSummary,
    collectionRunsSummary: runsRows.map((r) => ({
      mode: String(r.mode ?? ''),
      status: String(r.status ?? ''),
      runCount: toInt(r.run_count),
      totalDiscovered: toInt(r.total_discovered),
      totalImported: toInt(r.total_imported),
      totalSkipped: toInt(r.total_skipped),
      totalErrored: toInt(r.total_errored),
    })),
    paceAvailabilityBySeason,
    reconciliationBySeason,
    overallPaceCompleteness: {
      totalCompletedGames,
      gamesPossCompleteBothTotalTo: totalPossComplete,
      pctPossCompleteBothTotalTo: overallPossPct,
      gamesHomeAwaySymmetric: totalSymmetric,
      gamesTeamsMatchHistGames: totalMatched,
    },
    modelLabImplications,
    executiveSummary,
    limitations,
    recommendedNextSteps,
  };
}

function fmtPct(v: number | null): string {
  return v === null ? '-' : `${v.toFixed(2)}%`;
}

export function renderStage7MarkdownReport(report: Stage7AuditReport): string {
  const lines: string[] = [];
  lines.push('# Stage 7: Pace Data Availability & Historical Coverage Audit');
  lines.push('');
  lines.push(`- **Generated at**: ${report.generatedAt}`);
  lines.push(`- **Database**: \`${report.source}\` (\`${report.databaseId}\`)`);
  lines.push(`- **Read-only verified**: \`${report.readOnlyVerified}\` (rowsWritten=${report.totalRowsWrittenVerified}, changes=${report.totalChangesVerified})`);
  lines.push('');

  lines.push('## 1. Executive Summary');
  lines.push('');
  for (const bullet of report.executiveSummary) {
    lines.push(`- ${bullet}`);
  }
  lines.push('');

  lines.push('## 2. Historical Game Coverage Table');
  lines.push('');
  lines.push('| Season | Year | Reg (Done/All) | % of 1230 | Playoffs | Play-In | Distinct | Dupes | Earliest UTC | Latest UTC | Status | Queue Breakdown |');
  lines.push('|:---|---:|---:|---:|---:|---:|---:|---:|:---|:---|:---|:---|');
  for (const c of report.coverageBySeason) {
    const queueStr = Object.keys(c.queueBreakdown).length > 0 ? JSON.stringify(c.queueBreakdown) : '-';
    lines.push(
      `| ${c.seasonLabel} | ${c.seasonYear} | ${c.regularCompleted}/${c.regularRows} | ${fmtPct(c.regularCoveragePctOf1230)} | ${c.playoffCompleted}/${c.playoffRows} | ${c.playInCompleted}/${c.playInRows} | ${c.distinctGames} | ${c.duplicateRowsWithinSeason} | ${c.earliestGameDateUtc ?? '-'} | ${c.latestGameDateUtc ?? '-'} | ${c.coverageStatus} | \`${queueStr}\` |`
    );
  }
  lines.push('');
  lines.push(`Global duplicate \`event_id\` groups in \`hist_games\`: **${report.duplicateEventIdGroupsGlobal}**`);
  lines.push('');

  if (report.collectionRunsSummary.length > 0) {
    lines.push('### Collection Runs Summary (`hist_collection_runs`)');
    lines.push('');
    lines.push('| Mode | Status | Runs | Discovered | Imported | Skipped | Errored |');
    lines.push('|:---|:---|---:|---:|---:|---:|---:|');
    for (const r of report.collectionRunsSummary) {
      lines.push(`| ${r.mode} | ${r.status} | ${r.runCount} | ${r.totalDiscovered} | ${r.totalImported} | ${r.totalSkipped} | ${r.totalErrored} |`);
    }
    lines.push('');
  }

  lines.push('## 3. Pace-Stat Availability Table (`hist_team_game_stats`, Both Teams)');
  lines.push('');
  lines.push('| Season | Completed | 0 Rows | 1 Row | 2 Rows | Home/Away OK | Linked OK | FGA | FTA | OREB | DREB | Total TO | Poss Complete (Total TO) | % Complete | Poss Complete (Player TO) |');
  lines.push('|:---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|');
  for (const p of report.paceAvailabilityBySeason) {
    lines.push(
      `| ${p.seasonLabel} | ${p.completedGames} | ${p.gamesWith0TeamRows} | ${p.gamesWith1TeamRow} | ${p.gamesWith2TeamRows} | ${p.gamesHomeAwaySymmetric} | ${p.gamesTeamsMatchHistGames} | ${p.gamesFgaBoth} | ${p.gamesFtaBoth} | ${p.gamesOrebBoth} | ${p.gamesDrebBoth} | ${p.gamesTotalToBoth} | ${p.gamesPossCompleteBothTotalTo} | ${fmtPct(p.pctPossCompleteBothTotalTo)} | ${p.gamesPossCompleteBothPlayerTo} |`
    );
  }
  lines.push('');
  lines.push('### Missing-Stat Rates by Season (% of `hist_team_game_stats` rows)');
  lines.push('');
  lines.push('| Season | Team Rows | FGA | FTA | OREB | DREB | Player TO | Team TO | Total TO |');
  lines.push('|:---|---:|---:|---:|---:|---:|---:|---:|---:|');
  for (const p of report.paceAvailabilityBySeason) {
    lines.push(
      `| ${p.seasonLabel} | ${p.totalTeamRows} | ${fmtPct(p.missingRatePct.fga)} | ${fmtPct(p.missingRatePct.fta)} | ${fmtPct(p.missingRatePct.oreb)} | ${fmtPct(p.missingRatePct.dreb)} | ${fmtPct(p.missingRatePct.playerTurnovers)} | ${fmtPct(p.missingRatePct.teamTurnovers)} | ${fmtPct(p.missingRatePct.totalTurnovers)} |`
    );
  }
  lines.push('');

  lines.push('## 4. Data Quality & Cross-Table Reconciliation Findings');
  lines.push('');
  lines.push(`- Orphan \`hist_team_game_stats\` rows without \`hist_games\` match: **${report.orphanTeamRows}**`);
  lines.push(`- Player team-groups without a matching \`hist_team_game_stats\` row: **${report.playerTeamGroupsWithoutTeamRow}**`);
  lines.push('');
  lines.push('| Season | Team-Game Rows | Missing Player Group | Unknown Players | Complete Player Min | Reg Min (235-245) | OT Min (>245) | PTS Mismatch | FGA Mismatch | FTA Mismatch | OREB Mismatch | Total TO != Player TO | Player TO Mismatch | Team TO > 0 |');
  lines.push('|:---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|');
  for (const q of report.reconciliationBySeason) {
    lines.push(
      `| ${q.seasonLabel} | ${q.teamGameRowsCompared} | ${q.missingPlayerGroups} | ${q.teamGamesWithUnknownPlayers} | ${q.teamGamesCompletePlayerMinutes} | ${q.teamGamesRegMinutes235To245} | ${q.teamGamesOtMinutesGt245} | ${q.ptsMismatchCount} | ${q.fgaMismatchCount} | ${q.ftaMismatchCount} | ${q.orebMismatchCount} | ${q.totalToVsPlayerToDiffCount} | ${q.playerToMismatchCount} | ${q.teamGamesWithTeamTurnoversGt0} |`
    );
  }
  lines.push('');

  lines.push('## 5. Missing Data, Limitations & Model Lab Implications');
  lines.push('');
  lines.push('| Capability | Status | Rationale |');
  lines.push('|:---|:---|:---|');
  for (const m of report.modelLabImplications) {
    lines.push(`| ${m.label} | **${m.status}** | ${m.rationale} |`);
  }
  lines.push('');
  for (const lim of report.limitations) {
    lines.push(`- ${lim}`);
  }
  lines.push('');

  lines.push('## 6. Recommended Next Steps');
  lines.push('');
  for (const step of report.recommendedNextSteps) {
    lines.push(`- ${step}`);
  }
  lines.push('');

  return `${lines.join('\n')}\n`;
}

function parseArg(args: string[], prefix: string): string | null {
  const hit = args.find((a) => a.startsWith(prefix));
  return hit ? hit.slice(prefix.length).trim() : null;
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const live = args.includes('--live');
  const reportJsonPath = parseArg(args, '--report-json=');
  const reportMdPath = parseArg(args, '--report-md=');
  const databaseId = parseArg(args, '--database-id=') ?? process.env.HISTORY_D1_DATABASE_ID ?? ALLOWED_HISTORY_DB_ID;

  if (!live) {
    console.error(
      'Stage 7 Audit Refused: --live flag not supplied and no local HISTORY_DB credentials exist.\n' +
        'To prevent fabricating historical coverage or pace metrics, this script will NOT synthesize results.\n\n' +
        'Usage (read-only against leg-picker-history):\n' +
        '  npx tsx scripts/stage7-pace-audit.ts --live [--report-json=<path>] [--report-md=<path>]'
    );
    process.exitCode = 2;
    return;
  }

  const safeDbId = validateTargetDatabaseId(databaseId);
  const accountId = (process.env.CLOUDFLARE_ACCOUNT_ID ?? '').trim();
  const apiToken = (process.env.CLOUDFLARE_API_TOKEN ?? '').trim();
  if (!accountId || !apiToken) {
    throw new Stage7AuditError('Missing required Cloudflare D1 read-only credentials.');
  }

  const client = createCloudflareD1HttpClient({
    accountId,
    databaseId: safeDbId,
    apiToken,
    timeoutMs: STAGE7_D1_TIMEOUT_MS,
  });

  const report = await runStage7PaceCoverageAudit(client, safeDbId);
  const md = renderStage7MarkdownReport(report);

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
