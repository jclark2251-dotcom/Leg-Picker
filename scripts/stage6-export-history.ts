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
import type { ParsedPlayerStatus } from '../src/lib/espnBoxscoreParser';
import type { HistoricalPlayerGameInput } from '../src/lib/modelPerformanceLab';
import type { HistoricalTeamGameScoreInput } from '../src/lib/modelLabOpponentDefense';

/**
 * Strictly read-only historical NBA exporter for Stage 6 evaluation.
 *
 * Safety invariants:
 * - Targets ONLY the allowlisted history database: leg-picker-history (ce896b72-bf03-451b-ac13-0ed3149fc4be).
 * - Calls validateTargetDatabaseId() before creating any HTTP client.
 * - Executes ONLY parameterized single-statement SELECT queries (zero semicolons, zero mutation keywords).
 * - Actively asserts meta.rows_written === 0 and meta.changes === 0 on every D1 query response.
 * - Uses bounded keyset pagination and refuses silent truncation.
 * - Preserves NULL/missing values strictly without fabricating scores or statistics.
 * - Never prints tokens, account IDs, or environment variable values.
 */

export const STAGE6_DEFAULT_SEASON_YEARS: readonly number[] = Object.freeze([2025, 2026, 2027]);
export const STAGE6_DEFAULT_PAGE_SIZE = 2000;
export const STAGE6_MAX_PAGE_SIZE = 5000;
export const STAGE6_DEFAULT_MAX_PLAYER_GAMES = 250000;
export const STAGE6_DEFAULT_MAX_TEAM_GAMES = 25000;
export const STAGE6_DEFAULT_MAX_PAGES = 300;
export const STAGE6_D1_TIMEOUT_MS = 30000;

const FORBIDDEN_SQL_RE =
  /\b(INSERT|UPDATE|DELETE|REPLACE|CREATE|ALTER|DROP|TRUNCATE|VACUUM|ATTACH|DETACH|PRAGMA)\b/i;

export class Stage6ExportError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'Stage6ExportError';
  }
}

export function assertReadOnlySelectSql(sql: string, label = 'query'): void {
  const trimmed = sql.trim();
  if (!trimmed) {
    throw new Stage6ExportError(`[${label}] Empty SQL query rejected.`);
  }
  if (trimmed.includes(';')) {
    throw new Stage6ExportError(`[${label}] Multi-statement SQL (semicolon) rejected.`);
  }
  if (!/^SELECT\b/i.test(trimmed)) {
    throw new Stage6ExportError(`[${label}] Only SELECT queries are permitted.`);
  }
  if (FORBIDDEN_SQL_RE.test(trimmed)) {
    throw new Stage6ExportError(`[${label}] Forbidden SQL keyword detected in read-only exporter.`);
  }
}

function buildSeasonInClause(seasonYears: readonly number[], startIndex: number): {
  placeholders: string;
  params: number[];
} {
  if (seasonYears.length === 0) {
    throw new Stage6ExportError('At least one seasonYear is required.');
  }
  const params: number[] = [];
  const placeholders: string[] = [];
  for (let i = 0; i < seasonYears.length; i++) {
    const yr = seasonYears[i];
    if (!Number.isInteger(yr) || yr < 2000 || yr > 2100) {
      throw new Stage6ExportError(`Invalid seasonYear: ${String(yr)}`);
    }
    placeholders.push(`?${startIndex + i}`);
    params.push(yr);
  }
  return { placeholders: placeholders.join(', '), params };
}

export function buildPlayerGamesCountSql(seasonYears: readonly number[]): {
  sql: string;
  params: SqlParam[];
} {
  const clause = buildSeasonInClause(seasonYears, 1);
  return {
    sql: `SELECT COUNT(*) AS total_rows
FROM hist_player_game_stats s
WHERE s.season_year IN (${clause.placeholders})`,
    params: clause.params,
  };
}

export function buildPlayerGamesPageSql(
  seasonYears: readonly number[],
  cursorEventId: string | null,
  cursorPlayerId: string | null,
  limit: number
): { sql: string; params: SqlParam[] } {
  const clause = buildSeasonInClause(seasonYears, 1);
  const pEvent = seasonYears.length + 1;
  const pPlayer = seasonYears.length + 2;
  const pLimit = seasonYears.length + 3;
  return {
    sql: `SELECT
  s.event_id,
  s.player_id,
  s.team_id,
  s.opp_team_id,
  s.is_home,
  COALESCE(g.game_date_utc, s.game_date_utc) AS game_date_utc,
  g.game_day_us AS game_date,
  s.season_year,
  s.season_type,
  s.player_status,
  s.did_not_play,
  s.stats_complete,
  s.values_complete,
  s.min,
  s.pts,
  g.completed AS game_completed,
  g.status_name AS game_status_name
FROM hist_player_game_stats s
LEFT JOIN hist_games g ON g.event_id = s.event_id
WHERE s.season_year IN (${clause.placeholders})
  AND (?${pEvent} IS NULL OR s.event_id > ?${pEvent} OR (s.event_id = ?${pEvent} AND s.player_id > ?${pPlayer}))
ORDER BY s.event_id ASC, s.player_id ASC
LIMIT ?${pLimit}`,
    params: [...clause.params, cursorEventId, cursorPlayerId, limit],
  };
}

export function buildTeamGamesCountSql(seasonYears: readonly number[]): {
  sql: string;
  params: SqlParam[];
} {
  const clause = buildSeasonInClause(seasonYears, 1);
  return {
    sql: `SELECT COUNT(*) AS total_rows
FROM hist_games g
WHERE g.season_year IN (${clause.placeholders})
  AND g.completed = 1
  AND g.status_name = 'STATUS_FINAL'
  AND g.home_score IS NOT NULL
  AND g.away_score IS NOT NULL
  AND g.home_team_id <> g.away_team_id`,
    params: clause.params,
  };
}

export function buildTeamGamesIncompleteOrMissingScoresCountSql(seasonYears: readonly number[]): {
  sql: string;
  params: SqlParam[];
} {
  const clause = buildSeasonInClause(seasonYears, 1);
  return {
    sql: `SELECT COUNT(*) AS excluded_rows
FROM hist_games g
WHERE g.season_year IN (${clause.placeholders})
  AND NOT (
    g.completed = 1
    AND g.status_name = 'STATUS_FINAL'
    AND g.home_score IS NOT NULL
    AND g.away_score IS NOT NULL
    AND g.home_team_id <> g.away_team_id
  )`,
    params: clause.params,
  };
}

export function buildTeamGamesPageSql(
  seasonYears: readonly number[],
  cursorEventId: string | null,
  limit: number
): { sql: string; params: SqlParam[] } {
  const clause = buildSeasonInClause(seasonYears, 1);
  const pEvent = seasonYears.length + 1;
  const pLimit = seasonYears.length + 2;
  return {
    sql: `SELECT
  g.event_id,
  g.game_date_utc,
  g.season_year,
  g.season_type,
  g.home_team_id,
  g.away_team_id,
  g.home_score,
  g.away_score,
  g.completed,
  g.status_name
FROM hist_games g
WHERE g.season_year IN (${clause.placeholders})
  AND g.completed = 1
  AND g.status_name = 'STATUS_FINAL'
  AND g.home_score IS NOT NULL
  AND g.away_score IS NOT NULL
  AND g.home_team_id <> g.away_team_id
  AND (?${pEvent} IS NULL OR g.event_id > ?${pEvent})
ORDER BY g.event_id ASC
LIMIT ?${pLimit}`,
    params: [...clause.params, cursorEventId, limit],
  };
}

function toStrictNullableFiniteNumber(val: unknown): number | null {
  if (val === null || val === undefined) return null;
  if (typeof val === 'number') return Number.isFinite(val) ? val : null;
  if (typeof val === 'string') {
    const trimmed = val.trim();
    if (!trimmed) return null;
    const n = Number(trimmed);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

function toStrictNullableBool(val: unknown): boolean | null {
  if (val === null || val === undefined) return null;
  if (typeof val === 'boolean') return val;
  if (typeof val === 'number') return val === 1 ? true : val === 0 ? false : null;
  if (typeof val === 'string') {
    const trimmed = val.trim();
    if (trimmed === '1') return true;
    if (trimmed === '0') return false;
  }
  return null;
}

function toStrictNullableString(val: unknown): string | null {
  if (typeof val !== 'string') return null;
  const trimmed = val.trim();
  return trimmed ? trimmed : null;
}

function toStrictSeasonType(val: unknown): 2 | 3 | 5 | null {
  const n = toStrictNullableFiniteNumber(val);
  if (n === 2 || n === 3 || n === 5) return n;
  return null;
}

function toStrictPlayerStatus(val: unknown): ParsedPlayerStatus {
  if (val === 'played') return 'played';
  if (val === 'dnp') return 'dnp';
  return 'unknown';
}

function toNonNegativeInt(val: unknown): number {
  const n = toStrictNullableFiniteNumber(val);
  if (n === null || n < 0) return 0;
  return Math.trunc(n);
}

export interface Stage6ExportDiagnostics {
  exportedAt: string;
  source: string;
  databaseId: string;
  seasonYearsRequested: number[];
  readOnlyVerified: true;
  totalRowsWrittenVerified: 0;
  totalChangesVerified: 0;
  playerGames: {
    matchingRows: number;
    retrievedRows: number;
    pagesFetched: number;
    countsBySeasonYear: Record<string, number>;
    countsBySeasonType: Record<string, number>;
    countsBySeasonAndType: Record<string, number>;
  };
  teamGames: {
    matchingReliableRows: number;
    excludedIncompleteOrMissingScoreRows: number;
    retrievedRows: number;
    droppedInvalidMappingRows: number;
    pagesFetched: number;
    countsBySeasonYear: Record<string, number>;
    countsBySeasonType: Record<string, number>;
    countsBySeasonAndType: Record<string, number>;
  };
}

export interface Stage6ExportPayload {
  exportedAt: string;
  source: string;
  exportDiagnostics: Stage6ExportDiagnostics;
  playerGames: HistoricalPlayerGameInput[];
  teamGames: HistoricalTeamGameScoreInput[];
}

export interface Stage6ExportOptions {
  seasonYears?: readonly number[];
  pageSize?: number;
  maxPlayerGames?: number;
  maxTeamGames?: number;
  maxPages?: number;
  nowIso?: () => string;
}

function incrementCount(map: Record<string, number>, key: string): void {
  map[key] = (map[key] ?? 0) + 1;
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
    throw new Stage6ExportError(
      `[${label}] Read-only invariant violated: rowsWritten=${res.rowsWritten}, changes=${res.changes}`
    );
  }
  return res.results;
}

export async function exportStage6HistoryReadOnly(
  client: D1Client,
  databaseId: string,
  options: Stage6ExportOptions = {}
): Promise<Stage6ExportPayload> {
  const verifiedDbId = validateTargetDatabaseId(databaseId);
  const seasonYears = Array.from(
    new Set(options.seasonYears && options.seasonYears.length > 0 ? options.seasonYears : STAGE6_DEFAULT_SEASON_YEARS)
  ).sort((a, b) => a - b);

  // Validate seasonYears eagerly
  buildSeasonInClause(seasonYears, 1);

  const pageSize = Math.max(
    1,
    Math.min(STAGE6_MAX_PAGE_SIZE, Math.trunc(options.pageSize ?? STAGE6_DEFAULT_PAGE_SIZE))
  );
  const maxPlayerGames = Math.max(1, Math.trunc(options.maxPlayerGames ?? STAGE6_DEFAULT_MAX_PLAYER_GAMES));
  const maxTeamGames = Math.max(1, Math.trunc(options.maxTeamGames ?? STAGE6_DEFAULT_MAX_TEAM_GAMES));
  const maxPages = Math.max(1, Math.trunc(options.maxPages ?? STAGE6_DEFAULT_MAX_PAGES));

  // 1. Pre-flight COUNT(*) checks (read-only)
  const pgCountQuery = buildPlayerGamesCountSql(seasonYears);
  const pgCountRows = await runVerifiedReadOnlyQuery(
    client,
    pgCountQuery.sql,
    pgCountQuery.params,
    'stage6_player_games_count'
  );
  const pgMatching = toNonNegativeInt(pgCountRows[0]?.total_rows);
  if (pgMatching > maxPlayerGames) {
    throw new Stage6ExportError(
      `Player-game rows (${pgMatching}) exceed configured bound maxPlayerGames=${maxPlayerGames}. Refusing partial export.`
    );
  }

  const tgCountQuery = buildTeamGamesCountSql(seasonYears);
  const tgCountRows = await runVerifiedReadOnlyQuery(
    client,
    tgCountQuery.sql,
    tgCountQuery.params,
    'stage6_team_games_count'
  );
  const tgMatching = toNonNegativeInt(tgCountRows[0]?.total_rows);
  if (tgMatching > maxTeamGames) {
    throw new Stage6ExportError(
      `Team-game rows (${tgMatching}) exceed configured bound maxTeamGames=${maxTeamGames}. Refusing partial export.`
    );
  }

  const tgMissingQuery = buildTeamGamesIncompleteOrMissingScoresCountSql(seasonYears);
  const tgMissingRows = await runVerifiedReadOnlyQuery(
    client,
    tgMissingQuery.sql,
    tgMissingQuery.params,
    'stage6_team_games_missing_count'
  );
  const tgExcludedMissing = toNonNegativeInt(tgMissingRows[0]?.excluded_rows);

  // 2. Paginated read-only export of hist_team_game records from hist_games
  const teamGames: HistoricalTeamGameScoreInput[] = [];
  const tgByYear: Record<string, number> = {};
  const tgByType: Record<string, number> = {};
  const tgByYearType: Record<string, number> = {};
  let tgPages = 0;
  let tgDropped = 0;
  let tgCursorEventId: string | null = null;

  if (tgMatching > 0) {
    while (true) {
      if (tgPages >= maxPages) {
        throw new Stage6ExportError(`Team-game pagination exceeded maxPages=${maxPages}.`);
      }
      const fetchLimit = Math.min(pageSize, maxTeamGames - teamGames.length + 1);
      const q = buildTeamGamesPageSql(seasonYears, tgCursorEventId, fetchLimit);
      const rows = await runVerifiedReadOnlyQuery(client, q.sql, q.params, 'stage6_team_games_page');
      tgPages++;
      if (rows.length === 0) break;

      for (const row of rows) {
        const eventId = toStrictNullableString(row.event_id);
        const gameDateUtc = toStrictNullableString(row.game_date_utc);
        const seasonYear = toStrictNullableFiniteNumber(row.season_year);
        const seasonType = toStrictSeasonType(row.season_type);
        const homeTeamId = toStrictNullableString(row.home_team_id);
        const awayTeamId = toStrictNullableString(row.away_team_id);
        const homeScore = toStrictNullableFiniteNumber(row.home_score);
        const awayScore = toStrictNullableFiniteNumber(row.away_score);
        const completed = toStrictNullableBool(row.completed);

        if (
          !eventId ||
          !gameDateUtc ||
          seasonYear === null ||
          !Number.isInteger(seasonYear) ||
          !homeTeamId ||
          !awayTeamId ||
          homeTeamId === awayTeamId ||
          homeScore === null ||
          awayScore === null ||
          completed !== true
        ) {
          tgDropped++;
          continue;
        }

        teamGames.push({
          eventId,
          gameDateUtc,
          seasonYear,
          seasonType,
          homeTeamId,
          awayTeamId,
          homeScore,
          awayScore,
          completed: true,
        });
        incrementCount(tgByYear, String(seasonYear));
        incrementCount(tgByType, String(seasonType ?? 'null'));
        incrementCount(tgByYearType, `${seasonYear}:${seasonType ?? 'null'}`);
      }

      if (teamGames.length > maxTeamGames) {
        throw new Stage6ExportError(`Team-game export exceeded maxTeamGames=${maxTeamGames} mid-pagination.`);
      }
      if (rows.length < fetchLimit) break;

      const lastEventId = toStrictNullableString(rows[rows.length - 1]?.event_id);
      if (!lastEventId || (tgCursorEventId !== null && lastEventId === tgCursorEventId)) {
        throw new Stage6ExportError('Team-game pagination cursor failed to advance.');
      }
      tgCursorEventId = lastEventId;
    }
  }

  // 3. Paginated read-only export of player games from hist_player_game_stats LEFT JOIN hist_games
  const playerGames: HistoricalPlayerGameInput[] = [];
  const pgByYear: Record<string, number> = {};
  const pgByType: Record<string, number> = {};
  const pgByYearType: Record<string, number> = {};
  let pgPages = 0;
  let pgCursorEventId: string | null = null;
  let pgCursorPlayerId: string | null = null;

  if (pgMatching > 0) {
    while (true) {
      if (pgPages >= maxPages) {
        throw new Stage6ExportError(`Player-game pagination exceeded maxPages=${maxPages}.`);
      }
      const fetchLimit = Math.min(pageSize, maxPlayerGames - playerGames.length + 1);
      const q = buildPlayerGamesPageSql(seasonYears, pgCursorEventId, pgCursorPlayerId, fetchLimit);
      const rows = await runVerifiedReadOnlyQuery(client, q.sql, q.params, 'stage6_player_games_page');
      pgPages++;
      if (rows.length === 0) break;

      for (const row of rows) {
        const seasonYearRaw = toStrictNullableFiniteNumber(row.season_year);
        const seasonYear = seasonYearRaw !== null && Number.isInteger(seasonYearRaw) ? seasonYearRaw : Number.NaN;
        const seasonType = toStrictSeasonType(row.season_type);
        const gameCompletedRaw = toStrictNullableBool(row.game_completed);
        const statusName = toStrictNullableString(row.game_status_name);
        const gameCompleted =
          gameCompletedRaw === true && (statusName === null || statusName === 'STATUS_FINAL')
            ? true
            : gameCompletedRaw === false
              ? false
              : gameCompletedRaw;

        playerGames.push({
          playerId: toStrictNullableString(row.player_id) ?? '',
          eventId: toStrictNullableString(row.event_id) ?? '',
          gameDateUtc: toStrictNullableString(row.game_date_utc) ?? '',
          gameDate: toStrictNullableString(row.game_date),
          seasonYear,
          seasonType,
          teamId: toStrictNullableString(row.team_id),
          oppTeamId: toStrictNullableString(row.opp_team_id),
          isHome: toStrictNullableBool(row.is_home),
          gameCompleted,
          playerStatus: toStrictPlayerStatus(row.player_status),
          didNotPlay: toStrictNullableBool(row.did_not_play),
          statsComplete: toStrictNullableBool(row.stats_complete),
          valuesComplete: toStrictNullableBool(row.values_complete),
          min: toStrictNullableFiniteNumber(row.min),
          pts: toStrictNullableFiniteNumber(row.pts),
        });

        incrementCount(pgByYear, Number.isInteger(seasonYear) ? String(seasonYear) : 'invalid');
        incrementCount(pgByType, String(seasonType ?? 'null'));
        incrementCount(
          pgByYearType,
          `${Number.isInteger(seasonYear) ? seasonYear : 'invalid'}:${seasonType ?? 'null'}`
        );
      }

      if (playerGames.length > maxPlayerGames) {
        throw new Stage6ExportError(`Player-game export exceeded maxPlayerGames=${maxPlayerGames} mid-pagination.`);
      }
      if (rows.length < fetchLimit) break;

      const lastRow = rows[rows.length - 1];
      const nextEventId = toStrictNullableString(lastRow?.event_id);
      const nextPlayerId = toStrictNullableString(lastRow?.player_id);
      if (
        !nextEventId ||
        !nextPlayerId ||
        (pgCursorEventId !== null &&
          pgCursorPlayerId !== null &&
          nextEventId === pgCursorEventId &&
          nextPlayerId === pgCursorPlayerId)
      ) {
        throw new Stage6ExportError('Player-game pagination cursor failed to advance.');
      }
      pgCursorEventId = nextEventId;
      pgCursorPlayerId = nextPlayerId;
    }
  }

  const exportedAt = options.nowIso ? options.nowIso() : new Date().toISOString();
  return {
    exportedAt,
    source: TARGET_HISTORY_DB_NAME,
    exportDiagnostics: {
      exportedAt,
      source: TARGET_HISTORY_DB_NAME,
      databaseId: verifiedDbId,
      seasonYearsRequested: seasonYears,
      readOnlyVerified: true,
      totalRowsWrittenVerified: 0,
      totalChangesVerified: 0,
      playerGames: {
        matchingRows: pgMatching,
        retrievedRows: playerGames.length,
        pagesFetched: pgPages,
        countsBySeasonYear: pgByYear,
        countsBySeasonType: pgByType,
        countsBySeasonAndType: pgByYearType,
      },
      teamGames: {
        matchingReliableRows: tgMatching,
        excludedIncompleteOrMissingScoreRows: tgExcludedMissing,
        retrievedRows: teamGames.length,
        droppedInvalidMappingRows: tgDropped,
        pagesFetched: tgPages,
        countsBySeasonYear: tgByYear,
        countsBySeasonType: tgByType,
        countsBySeasonAndType: tgByYearType,
      },
    },
    playerGames,
    teamGames,
  };
}

function parseArg(args: string[], prefix: string): string | null {
  const hit = args.find((a) => a.startsWith(prefix));
  return hit ? hit.slice(prefix.length).trim() : null;
}

function parseSeasonYearsArg(raw: string | null): number[] {
  if (!raw) return [...STAGE6_DEFAULT_SEASON_YEARS];
  const years = raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    .map((s) => {
      if (!/^\d{4}$/.test(s)) {
        throw new Stage6ExportError(`Invalid season year in --season-years: "${s}"`);
      }
      const yr = Number(s);
      if (yr < 2000 || yr > 2100) {
        throw new Stage6ExportError(`Out-of-range season year in --season-years: ${yr}`);
      }
      return yr;
    });
  if (years.length === 0) {
    throw new Stage6ExportError('--season-years did not contain any valid 4-digit years.');
  }
  return Array.from(new Set(years)).sort((a, b) => a - b);
}

function parsePositiveIntArg(raw: string | null, fallback: number, name: string): number {
  if (!raw) return fallback;
  if (!/^\d+$/.test(raw)) {
    throw new Stage6ExportError(`Invalid positive integer for ${name}: "${raw}"`);
  }
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n < 1) {
    throw new Stage6ExportError(`Value for ${name} must be >= 1.`);
  }
  return n;
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const outputPath = parseArg(args, '--output=');
  const diagnosticsPath = parseArg(args, '--diagnostics-output=');
  const databaseId = parseArg(args, '--database-id=') ?? process.env.HISTORY_D1_DATABASE_ID ?? ALLOWED_HISTORY_DB_ID;
  const seasonYears = parseSeasonYearsArg(parseArg(args, '--season-years='));
  const pageSize = parsePositiveIntArg(parseArg(args, '--page-size='), STAGE6_DEFAULT_PAGE_SIZE, '--page-size');
  const maxPlayerGames = parsePositiveIntArg(
    parseArg(args, '--max-player-games='),
    STAGE6_DEFAULT_MAX_PLAYER_GAMES,
    '--max-player-games'
  );
  const maxTeamGames = parsePositiveIntArg(
    parseArg(args, '--max-team-games='),
    STAGE6_DEFAULT_MAX_TEAM_GAMES,
    '--max-team-games'
  );
  const maxPages = parsePositiveIntArg(parseArg(args, '--max-pages='), STAGE6_DEFAULT_MAX_PAGES, '--max-pages');

  if (!outputPath) {
    throw new Stage6ExportError('Missing required --output=<path-to-export.json> argument.');
  }

  const safeDbId = validateTargetDatabaseId(databaseId);
  const accountId = (process.env.CLOUDFLARE_ACCOUNT_ID ?? '').trim();
  const apiToken = (process.env.CLOUDFLARE_API_TOKEN ?? '').trim();
  if (!accountId || !apiToken) {
    throw new Stage6ExportError('Missing required environment credentials for Cloudflare D1 read-only query.');
  }

  const client = createCloudflareD1HttpClient({
    accountId,
    databaseId: safeDbId,
    apiToken,
    timeoutMs: STAGE6_D1_TIMEOUT_MS,
  });

  const payload = await exportStage6HistoryReadOnly(client, safeDbId, {
    seasonYears,
    pageSize,
    maxPlayerGames,
    maxTeamGames,
    maxPages,
  });

  const resolvedOutput = path.resolve(outputPath);
  fs.mkdirSync(path.dirname(resolvedOutput), { recursive: true });
  fs.writeFileSync(resolvedOutput, JSON.stringify(payload));

  if (diagnosticsPath) {
    const resolvedDiag = path.resolve(diagnosticsPath);
    fs.mkdirSync(path.dirname(resolvedDiag), { recursive: true });
    fs.writeFileSync(resolvedDiag, `${JSON.stringify(payload.exportDiagnostics, null, 2)}\n`);
  }

  console.log(
    JSON.stringify({
      status: 'exported',
      source: payload.source,
      seasonYears: payload.exportDiagnostics.seasonYearsRequested,
      readOnlyVerified: payload.exportDiagnostics.readOnlyVerified,
      totalRowsWrittenVerified: payload.exportDiagnostics.totalRowsWrittenVerified,
      playerGamesRetrieved: payload.exportDiagnostics.playerGames.retrievedRows,
      teamGamesRetrieved: payload.exportDiagnostics.teamGames.retrievedRows,
      teamGamesExcludedIncompleteOrMissingScore:
        payload.exportDiagnostics.teamGames.excludedIncompleteOrMissingScoreRows,
    })
  );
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
