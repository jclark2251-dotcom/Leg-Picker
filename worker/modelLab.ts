import {
  DEFAULT_MIN_PRIOR_GAMES,
  EXISTING_LIVE_MODEL_ASSESSMENT,
  createDefaultModels,
  evaluateModels,
  type ComparisonSummary,
  type EvaluationConfig,
  type ExcludedGameRecord,
  type ExclusionReasonCode,
  type HistoricalPlayerGameInput,
  type LiveModelCompatibilityNote,
  type ModelComparisonReport,
  type ModelEvaluationReport,
  type PointsPredictionModel,
  type PredictionRecord,
} from '../src/lib/modelPerformanceLab';
import { createAllExpectedMinutesModels } from '../src/lib/modelLabExpectedMinutes';
import {
  buildTeamDefenseRegistryFromGames,
  createAllOpponentDefenseModels,
  type HistoricalTeamGameScoreInput,
  type TeamDefenseRegistry,
} from '../src/lib/modelLabOpponentDefense';
import type { ParsedPlayerStatus } from '../src/lib/espnBoxscoreParser';
import { getExpectedFirebaseProjectId, verifyFirebaseIdToken } from './firestore';
import {
  dispatchModelLabStage4Route,
  matchModelLabExperimentRoute,
} from './modelLabExperiments';
import type { WorkerD1Database, WorkerD1Result, WorkerEnv } from './types';

/**
 * Model Performance Lab Worker API.
 *
 * Safety invariants:
 * - Accesses ONLY the dedicated HISTORY_DB binding (leg-picker-history).
 * - Never references or touches the live DB binding (leg-picker-push).
 * - GET /api/model-lab/evaluation executes ONLY parameterized SELECT queries via first()/all().
 * - Write operations (POST/PATCH on /api/model-lab/experiments*) live in worker/modelLabExperiments.ts,
 *   require verified admin email, enforce safety budgets, and target only mlab_* tables.
 * - Never coerces missing statistics to zero.
 * - Never silently truncates datasets exceeding safe processing limits.
 * - Keeps Regular Season (2), Playoffs (3), and Play-In (5) strictly separate.
 */

export const MODEL_LAB_PLAYER_ID_RE = /^\d{1,20}$/;
export const MODEL_LAB_DEFAULT_PAGE_SIZE = 2000;
export const MODEL_LAB_MIN_PAGE_SIZE = 100;
export const MODEL_LAB_MAX_PAGE_SIZE = 5000;
export const MODEL_LAB_DEFAULT_MAX_RECORDS = 50000;
export const MODEL_LAB_DEFAULT_MAX_TEAM_GAMES = 20000;
export const MODEL_LAB_DEFAULT_MAX_PAGES = 100;
export const MODEL_LAB_MAX_MIN_PRIOR_GAMES = 50;
export const MODEL_LAB_MAX_EXCLUDED_SAMPLE = 50;
const MAX_BEARER_TOKEN_LENGTH = 8192;

export type HistorySeasonType = 2 | 3 | 5;
export type SeasonTypeBucketKey = 'regular' | 'playoffs' | 'playIn';

export const SEASON_TYPE_META: Readonly<
  Record<HistorySeasonType, { key: SeasonTypeBucketKey; label: string }>
> = Object.freeze({
  2: { key: 'regular', label: 'Regular Season' },
  3: { key: 'playoffs', label: 'Playoffs' },
  5: { key: 'playIn', label: 'Play-In' },
});

/** Parameterized read-only count query (no joins; exact same filter columns as paginated fetch). */
export const HISTORICAL_PLAYER_GAMES_COUNT_SQL = `SELECT COUNT(*) AS total_rows
FROM hist_player_game_stats s
WHERE (?1 IS NULL OR s.season_year = ?1)
  AND (?2 IS NULL OR s.season_type = ?2)
  AND (?3 IS NULL OR s.player_id = ?3)`;

/**
 * Parameterized read-only keyset-paginated SELECT joining player stats, games, and players.
 * Uses the WITHOUT ROWID primary key (event_id, player_id) ordering for stable, index-backed paging.
 */
export const HISTORICAL_PLAYER_GAMES_PAGE_SQL = `SELECT
  s.player_id,
  p.full_name AS player_name,
  s.event_id,
  COALESCE(g.game_date_utc, s.game_date_utc) AS game_date_utc,
  g.game_day_us AS game_date,
  s.season_year,
  s.season_type,
  s.team_id,
  s.opp_team_id,
  s.is_home,
  g.completed AS game_completed,
  g.status_name AS game_status_name,
  g.status_state AS game_status_state,
  s.player_status,
  s.did_not_play,
  s.stats_complete,
  s.values_complete,
  s.min,
  s.pts,
  g.home_score,
  g.away_score
FROM hist_player_game_stats s
LEFT JOIN hist_games g ON g.event_id = s.event_id
LEFT JOIN hist_players p ON p.player_id = s.player_id
WHERE (?1 IS NULL OR s.season_year = ?1)
  AND (?2 IS NULL OR s.season_type = ?2)
  AND (?3 IS NULL OR s.player_id = ?3)
  AND (?4 IS NULL OR s.event_id > ?4 OR (s.event_id = ?4 AND s.player_id > ?5))
ORDER BY s.event_id ASC, s.player_id ASC
LIMIT ?6`;

/** Parameterized read-only count of completed team games with valid final scores. */
export const HISTORICAL_TEAM_GAMES_COUNT_SQL = `SELECT COUNT(*) AS total_rows
FROM hist_games g
WHERE g.completed = 1
  AND g.home_score IS NOT NULL
  AND g.away_score IS NOT NULL
  AND (?1 IS NULL OR g.season_year = ?1)
  AND (?2 IS NULL OR g.season_type = ?2)`;

/**
 * Parameterized read-only keyset-paginated SELECT of completed game-level team scores.
 * Used to build an unbiased full-league TeamDefenseRegistry for player-filtered evaluations.
 */
export const HISTORICAL_TEAM_GAMES_PAGE_SQL = `SELECT
  g.event_id,
  g.game_date_utc,
  g.season_year,
  g.season_type,
  g.home_team_id,
  g.away_team_id,
  g.home_score,
  g.away_score,
  g.completed
FROM hist_games g
WHERE g.completed = 1
  AND g.home_score IS NOT NULL
  AND g.away_score IS NOT NULL
  AND (?1 IS NULL OR g.season_year = ?1)
  AND (?2 IS NULL OR g.season_type = ?2)
  AND (?3 IS NULL OR g.event_id > ?3)
ORDER BY g.event_id ASC
LIMIT ?4`;

export interface HistoricalEvaluationFilters {
  seasonYear?: number | null;
  seasonType?: HistorySeasonType | null;
  playerId?: string | null;
}

export interface HistoricalFetchOptions extends HistoricalEvaluationFilters {
  pageSize?: number;
  maxRecords?: number;
  maxPages?: number;
}

export interface HistoricalFetchResult {
  records: HistoricalPlayerGameInput[];
  matchingRecords: number;
  retrievedRecords: number;
  pagesFetched: number;
  pageSize: number;
  maxRecords: number;
  unclassifiedSeasonTypeRows: number;
}

export class ModelLabDataLimitError extends Error {
  readonly code: 'dataset_limit_exceeded' | 'pagination_limit_exceeded' | 'cursor_did_not_advance';
  readonly matchingRecords: number;
  readonly retrievedRecords: number;
  readonly maxRecords: number;

  constructor(
    message: string,
    code: 'dataset_limit_exceeded' | 'pagination_limit_exceeded' | 'cursor_did_not_advance',
    details: {
      matchingRecords: number;
      retrievedRecords: number;
      maxRecords: number;
    }
  ) {
    super(message);
    this.name = 'ModelLabDataLimitError';
    this.code = code;
    this.matchingRecords = details.matchingRecords;
    this.retrievedRecords = details.retrievedRecords;
    this.maxRecords = details.maxRecords;
  }
}

export interface SeasonTypeEvaluationReport {
  seasonType: HistorySeasonType;
  seasonTypeKey: SeasonTypeBucketKey;
  seasonTypeLabel: string;
  generatedAt: string;
  config: Required<EvaluationConfig>;
  retrievedRecords: number;
  summary: ComparisonSummary;
  skippedInsufficientHistoryCount: number;
  excludedSample: ExcludedGameRecord[];
  models: ModelEvaluationReport[];
  /** Present only when includeRawPredictions: true (omitted from HTTP responses to keep payloads bounded). */
  commonPredictionsByModel?: Record<string, PredictionRecord[]>;
  allPredictionsByModel?: Record<string, PredictionRecord[]>;
}

export interface ModelLabEvaluationResponse {
  generatedAt: string;
  filters: {
    seasonYear: number | null;
    seasonType: HistorySeasonType | null;
    playerId: string | null;
    minPriorGames: number;
  };
  dataVolume: {
    matchingRecords: number;
    retrievedRecords: number;
    eligibleRecords: number;
    excludedRecords: number;
    exclusionCounts: Partial<Record<ExclusionReasonCode, number>>;
    unclassifiedSeasonTypeRows: number;
    pagesFetched: number;
    pageSize: number;
    maxRecords: number;
    completeDataset: true;
  };
  opponentDefenseSource?: 'hist_games' | 'player_games' | 'unavailable';
  liveModelAssessment: Readonly<LiveModelCompatibilityNote>;
  bySeasonType: {
    regular: SeasonTypeEvaluationReport | null;
    playoffs: SeasonTypeEvaluationReport | null;
    playIn: SeasonTypeEvaluationReport | null;
  };
  note: string;
}

export interface EvaluateHistoricalOptions extends HistoricalFetchOptions {
  minPriorGames?: number;
  smallSampleThreshold?: number;
  groupSmallSampleThreshold?: number;
  meaningfulMaeDiffThreshold?: number;
  includeRawPredictions?: boolean;
  nowIso?: () => string;
}

export function modelLabJsonResponse(
  body: unknown,
  status = 200,
  extraHeaders?: Record<string, string>
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'DENY',
      'Referrer-Policy': 'strict-origin-when-cross-origin',
      ...extraHeaders,
    },
  });
}

function extractBearerToken(request: Request): string {
  const auth = request.headers.get('Authorization') || '';
  const match = auth.match(/^Bearer\s+(.+)$/i);
  return match ? match[1].trim() : '';
}

function toStrictNullableFiniteNumber(val: unknown): number | null {
  if (val === null || val === undefined) return null;
  if (typeof val === 'number') {
    return Number.isFinite(val) ? val : null;
  }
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
  if (typeof val === 'number') {
    if (val === 1) return true;
    if (val === 0) return false;
    return null;
  }
  if (typeof val === 'string') {
    const trimmed = val.trim();
    if (trimmed === '1') return true;
    if (trimmed === '0') return false;
    return null;
  }
  return null;
}

function toStrictNullableString(val: unknown): string | null {
  if (typeof val !== 'string') return null;
  const trimmed = val.trim();
  return trimmed ? trimmed : null;
}

function toStrictSeasonYear(val: unknown): number {
  const n = toStrictNullableFiniteNumber(val);
  if (n === null || !Number.isInteger(n)) {
    return Number.NaN;
  }
  return n;
}

function toStrictSeasonType(val: unknown): HistorySeasonType | null {
  const n = toStrictNullableFiniteNumber(val);
  if (n === 2 || n === 3 || n === 5) return n;
  return null;
}

function toStrictPlayerStatus(val: unknown): ParsedPlayerStatus {
  if (val === 'played') return 'played';
  if (val === 'dnp') return 'dnp';
  return 'unknown';
}

function toNonNegativeCount(val: unknown): number {
  const n = toStrictNullableFiniteNumber(val);
  if (n === null || n < 0) return 0;
  return Math.trunc(n);
}

/**
 * Maps a raw SQL row from HISTORY_DB into Stage 1 HistoricalPlayerGameInput.
 * Preserves null/missing values strictly without coercing missing stats to zero.
 */
export function mapHistoricalRowToInput(
  row: Record<string, unknown>
): HistoricalPlayerGameInput {
  const playerId = typeof row.player_id === 'string' ? row.player_id.trim() : '';
  const eventId = typeof row.event_id === 'string' ? row.event_id.trim() : '';
  const gameDateUtc = typeof row.game_date_utc === 'string' ? row.game_date_utc.trim() : '';

  return {
    playerId,
    playerName: toStrictNullableString(row.player_name),
    eventId,
    gameDateUtc,
    gameDate: toStrictNullableString(row.game_date),
    seasonYear: toStrictSeasonYear(row.season_year),
    seasonType: toStrictSeasonType(row.season_type),
    teamId: toStrictNullableString(row.team_id),
    oppTeamId: toStrictNullableString(row.opp_team_id),
    isHome: toStrictNullableBool(row.is_home),
    gameCompleted: toStrictNullableBool(row.game_completed),
    playerStatus: toStrictPlayerStatus(row.player_status),
    didNotPlay: toStrictNullableBool(row.did_not_play),
    statsComplete: toStrictNullableBool(row.stats_complete),
    valuesComplete: toStrictNullableBool(row.values_complete),
    min: toStrictNullableFiniteNumber(row.min),
    pts: toStrictNullableFiniteNumber(row.pts),
    homeScore: toStrictNullableFiniteNumber(row.home_score),
    awayScore: toStrictNullableFiniteNumber(row.away_score),
  };
}

/**
 * Strictly read-only, keyset-paginated loader for HISTORY_DB (leg-picker-history).
 * Performs a lightweight COUNT(*) pre-check and refuses to return partial datasets
 * if the matching rows exceed `maxRecords`.
 */
export async function fetchHistoricalPlayerGamesReadOnly(
  historyDb: WorkerD1Database,
  options: HistoricalFetchOptions = {}
): Promise<HistoricalFetchResult> {
  const seasonYear = options.seasonYear ?? null;
  const seasonType = options.seasonType ?? null;
  const playerId = options.playerId ? options.playerId.trim() : null;

  const pageSize = Math.max(
    1,
    Math.min(
      MODEL_LAB_MAX_PAGE_SIZE,
      Math.trunc(options.pageSize ?? MODEL_LAB_DEFAULT_PAGE_SIZE)
    )
  );
  const maxRecords = Math.max(
    1,
    Math.trunc(options.maxRecords ?? MODEL_LAB_DEFAULT_MAX_RECORDS)
  );
  const maxPages = Math.max(
    1,
    Math.trunc(options.maxPages ?? MODEL_LAB_DEFAULT_MAX_PAGES)
  );

  const countRow = await historyDb
    .prepare(HISTORICAL_PLAYER_GAMES_COUNT_SQL)
    .bind(seasonYear, seasonType, playerId)
    .first<{ total_rows?: unknown }>();

  const matchingRecords = toNonNegativeCount(countRow?.total_rows);
  if (matchingRecords > maxRecords) {
    throw new ModelLabDataLimitError(
      `Query matches ${matchingRecords} player-game records, exceeding the safe processing limit of ${maxRecords}. Narrow the request using seasonYear, seasonType, or playerId.`,
      'dataset_limit_exceeded',
      {
        matchingRecords,
        retrievedRecords: 0,
        maxRecords,
      }
    );
  }

  if (matchingRecords === 0) {
    return {
      records: [],
      matchingRecords: 0,
      retrievedRecords: 0,
      pagesFetched: 0,
      pageSize,
      maxRecords,
      unclassifiedSeasonTypeRows: 0,
    };
  }

  const records: HistoricalPlayerGameInput[] = [];
  let pagesFetched = 0;
  let unclassifiedSeasonTypeRows = 0;
  let cursorEventId: string | null = null;
  let cursorPlayerId: string | null = null;

  while (true) {
    if (pagesFetched >= maxPages) {
      throw new ModelLabDataLimitError(
        `Historical pagination exceeded the safety cap of ${maxPages} pages (${records.length} records retrieved). Narrow the query filters.`,
        'pagination_limit_exceeded',
        {
          matchingRecords,
          retrievedRecords: records.length,
          maxRecords,
        }
      );
    }

    const remainingBeforeOverflow = maxRecords - records.length;
    const fetchLimit = Math.min(pageSize, remainingBeforeOverflow + 1);

    const res: WorkerD1Result<Record<string, unknown>> = await historyDb
      .prepare(HISTORICAL_PLAYER_GAMES_PAGE_SQL)
      .bind(seasonYear, seasonType, playerId, cursorEventId, cursorPlayerId, fetchLimit)
      .all<Record<string, unknown>>();

    pagesFetched++;
    const rows: Array<Record<string, unknown>> = Array.isArray(res?.results) ? res.results : [];
    if (rows.length === 0) {
      break;
    }

    for (const row of rows) {
      const mapped = mapHistoricalRowToInput(row);
      if (mapped.seasonType === null) {
        unclassifiedSeasonTypeRows++;
      }
      records.push(mapped);
    }

    if (records.length > maxRecords) {
      throw new ModelLabDataLimitError(
        `Dataset grew past the safe processing limit of ${maxRecords} records during pagination. Retry with narrower filters.`,
        'dataset_limit_exceeded',
        {
          matchingRecords,
          retrievedRecords: records.length,
          maxRecords,
        }
      );
    }

    if (rows.length < fetchLimit) {
      break;
    }

    const lastRow: Record<string, unknown> = rows[rows.length - 1];
    const nextEventId: string =
      typeof lastRow.event_id === 'string' ? lastRow.event_id : String(lastRow.event_id ?? '');
    const nextPlayerId: string =
      typeof lastRow.player_id === 'string' ? lastRow.player_id : String(lastRow.player_id ?? '');
    if (
      !nextEventId ||
      !nextPlayerId ||
      (cursorEventId !== null &&
        cursorPlayerId !== null &&
        nextEventId === cursorEventId &&
        nextPlayerId === cursorPlayerId)
    ) {
      throw new ModelLabDataLimitError(
        'Historical pagination cursor failed to advance; aborting to prevent incomplete results.',
        'cursor_did_not_advance',
        {
          matchingRecords,
          retrievedRecords: records.length,
          maxRecords,
        }
      );
    }
    cursorEventId = nextEventId;
    cursorPlayerId = nextPlayerId;
  }

  return {
    records,
    matchingRecords,
    retrievedRecords: records.length,
    pagesFetched,
    pageSize,
    maxRecords,
    unclassifiedSeasonTypeRows,
  };
}

export interface HistoricalTeamGamesFetchResult {
  records: HistoricalTeamGameScoreInput[];
  matchingRecords: number;
  retrievedRecords: number;
  pagesFetched: number;
}

/**
 * Strictly read-only, bounded, keyset-paginated loader for completed team-game scores
 * from `hist_games` so player-filtered evaluations receive full-league opponent defense.
 */
export async function fetchHistoricalTeamGamesReadOnly(
  historyDb: WorkerD1Database,
  options: {
    seasonYear?: number | null;
    seasonType?: HistorySeasonType | null;
    pageSize?: number;
    maxRecords?: number;
    maxPages?: number;
  } = {}
): Promise<HistoricalTeamGamesFetchResult> {
  const seasonYear = options.seasonYear ?? null;
  const seasonType = options.seasonType ?? null;

  const pageSize = Math.max(
    1,
    Math.min(
      MODEL_LAB_MAX_PAGE_SIZE,
      Math.trunc(options.pageSize ?? MODEL_LAB_DEFAULT_PAGE_SIZE)
    )
  );
  const maxRecords = Math.max(
    1,
    Math.trunc(options.maxRecords ?? MODEL_LAB_DEFAULT_MAX_TEAM_GAMES)
  );
  const maxPages = Math.max(
    1,
    Math.trunc(options.maxPages ?? MODEL_LAB_DEFAULT_MAX_PAGES)
  );

  const countRow = await historyDb
    .prepare(HISTORICAL_TEAM_GAMES_COUNT_SQL)
    .bind(seasonYear, seasonType)
    .first<{ total_rows?: unknown }>();

  const matchingRecords = toNonNegativeCount(countRow?.total_rows);
  if (matchingRecords > maxRecords) {
    throw new ModelLabDataLimitError(
      `Team-game defense query matches ${matchingRecords} completed games, exceeding the safe limit of ${maxRecords}.`,
      'dataset_limit_exceeded',
      {
        matchingRecords,
        retrievedRecords: 0,
        maxRecords,
      }
    );
  }

  if (matchingRecords === 0) {
    return {
      records: [],
      matchingRecords: 0,
      retrievedRecords: 0,
      pagesFetched: 0,
    };
  }

  const records: HistoricalTeamGameScoreInput[] = [];
  let pagesFetched = 0;
  let cursorEventId: string | null = null;

  while (true) {
    if (pagesFetched >= maxPages) {
      throw new ModelLabDataLimitError(
        `Team-game defense pagination exceeded the safety cap of ${maxPages} pages.`,
        'pagination_limit_exceeded',
        {
          matchingRecords,
          retrievedRecords: records.length,
          maxRecords,
        }
      );
    }

    const remainingBeforeOverflow = maxRecords - records.length;
    const fetchLimit = Math.min(pageSize, remainingBeforeOverflow + 1);

    const res: WorkerD1Result<Record<string, unknown>> = await historyDb
      .prepare(HISTORICAL_TEAM_GAMES_PAGE_SQL)
      .bind(seasonYear, seasonType, cursorEventId, fetchLimit)
      .all<Record<string, unknown>>();

    pagesFetched++;
    const rows: Array<Record<string, unknown>> = Array.isArray(res?.results) ? res.results : [];
    if (rows.length === 0) {
      break;
    }

    for (const row of rows) {
      const eventId = typeof row.event_id === 'string' ? row.event_id.trim() : '';
      const gameDateUtc = typeof row.game_date_utc === 'string' ? row.game_date_utc.trim() : '';
      const homeTeamId = toStrictNullableString(row.home_team_id);
      const awayTeamId = toStrictNullableString(row.away_team_id);
      if (!eventId || !gameDateUtc || !homeTeamId || !awayTeamId) {
        continue;
      }
      records.push({
        eventId,
        gameDateUtc,
        seasonYear: toStrictSeasonYear(row.season_year),
        seasonType: toStrictSeasonType(row.season_type),
        homeTeamId,
        awayTeamId,
        homeScore: toStrictNullableFiniteNumber(row.home_score),
        awayScore: toStrictNullableFiniteNumber(row.away_score),
        completed: toStrictNullableBool(row.completed),
      });
    }

    if (records.length > maxRecords) {
      throw new ModelLabDataLimitError(
        `Team-game defense query grew past the safe limit of ${maxRecords} records during pagination.`,
        'dataset_limit_exceeded',
        {
          matchingRecords,
          retrievedRecords: records.length,
          maxRecords,
        }
      );
    }

    if (rows.length < fetchLimit) {
      break;
    }

    const lastRow = rows[rows.length - 1];
    const nextEventId =
      typeof lastRow.event_id === 'string' ? lastRow.event_id : String(lastRow.event_id ?? '');
    if (!nextEventId || (cursorEventId !== null && nextEventId === cursorEventId)) {
      throw new ModelLabDataLimitError(
        'Team-game defense pagination cursor failed to advance.',
        'cursor_did_not_advance',
        {
          matchingRecords,
          retrievedRecords: records.length,
          maxRecords,
        }
      );
    }
    cursorEventId = nextEventId;
  }

  return {
    records,
    matchingRecords,
    retrievedRecords: records.length,
    pagesFetched,
  };
}

function summarizeSeasonTypeReport(
  seasonType: HistorySeasonType,
  retrievedRecords: number,
  report: ModelComparisonReport,
  includeRawPredictions: boolean
): SeasonTypeEvaluationReport {
  const meta = SEASON_TYPE_META[seasonType];
  const base: SeasonTypeEvaluationReport = {
    seasonType,
    seasonTypeKey: meta.key,
    seasonTypeLabel: meta.label,
    generatedAt: report.generatedAt,
    config: report.config,
    retrievedRecords,
    summary: report.summary,
    skippedInsufficientHistoryCount: report.skippedInsufficientHistory.length,
    excludedSample: report.excludedRecords.slice(0, MODEL_LAB_MAX_EXCLUDED_SAMPLE),
    models: report.models,
  };
  if (includeRawPredictions) {
    base.commonPredictionsByModel = report.commonPredictionsByModel;
    base.allPredictionsByModel = report.allPredictionsByModel;
  }
  return base;
}

/**
 * Returns the full read-only evaluation lineup:
 * - Existing immutable baseline models (Season Average v1.0.0, Weighted Average v1.0.0, Claude Experimental v1.0.0)
 * - Eight isolated expected-minutes experimental model variants
 * - Six isolated opponent-defense experimental model variants
 */
export function createEvaluationModels(): PointsPredictionModel[] {
  return [
    ...createDefaultModels(),
    ...createAllExpectedMinutesModels(),
    ...createAllOpponentDefenseModels(),
  ];
}

/**
 * Fetches historical player-game rows read-only from HISTORY_DB and evaluates them
 * using the Stage 1/2 evaluateModels() engine with strict season-type separation.
 */
export async function evaluateHistoricalModelsFromDb(
  historyDb: WorkerD1Database,
  options: EvaluateHistoricalOptions = {}
): Promise<ModelLabEvaluationResponse> {
  const seasonYear = options.seasonYear ?? null;
  const seasonTypeFilter = options.seasonType ?? null;
  const playerId = options.playerId ? options.playerId.trim() : null;
  const minPriorGames = options.minPriorGames ?? DEFAULT_MIN_PRIOR_GAMES;
  const includeRawPredictions = Boolean(options.includeRawPredictions);

  const fetched = await fetchHistoricalPlayerGamesReadOnly(historyDb, {
    seasonYear,
    seasonType: seasonTypeFilter,
    playerId,
    pageSize: options.pageSize,
    maxRecords: options.maxRecords,
    maxPages: options.maxPages,
  });

  // Partition strictly by season_type; never silently combine regular, playoffs, and play-in.
  const buckets: Record<HistorySeasonType, HistoricalPlayerGameInput[]> = {
    2: [],
    3: [],
    5: [],
  };

  for (const rec of fetched.records) {
    if (rec.seasonType === 2 || rec.seasonType === 3 || rec.seasonType === 5) {
      buckets[rec.seasonType].push(rec);
    }
  }

  // For player-filtered runs, load full-league completed game scores from hist_games so
  // opponent defense is unbiased. If unavailable or exceeding limits, explicitly disable
  // opponent defense (pass null) so models report status: 'unavailable' rather than
  // computing biased partial defense from a single player's rows.
  let overrideTeamDefenseRegistry: Readonly<TeamDefenseRegistry> | null | undefined = undefined;
  let opponentDefenseSource: 'hist_games' | 'player_games' | 'unavailable' = 'player_games';
  if (playerId !== null) {
    try {
      const teamGames = await fetchHistoricalTeamGamesReadOnly(historyDb, {
        seasonYear,
        seasonType: seasonTypeFilter,
        pageSize: options.pageSize,
        maxPages: options.maxPages,
      });
      if (teamGames.records.length > 0) {
        const built = buildTeamDefenseRegistryFromGames(teamGames.records);
        if (built.allGamesBySeasonType.size > 0) {
          overrideTeamDefenseRegistry = built;
          opponentDefenseSource = 'hist_games';
        } else {
          overrideTeamDefenseRegistry = null;
          opponentDefenseSource = 'unavailable';
        }
      } else {
        overrideTeamDefenseRegistry = null;
        opponentDefenseSource = 'unavailable';
      }
    } catch {
      overrideTeamDefenseRegistry = null;
      opponentDefenseSource = 'unavailable';
    }
  }

  const evalOptions = {
    minPriorGames,
    // Preserve same-season prior-game requirement (Stage 1 default).
    minPriorGamesScope: 'season' as const,
    smallSampleThreshold: options.smallSampleThreshold,
    groupSmallSampleThreshold: options.groupSmallSampleThreshold,
    meaningfulMaeDiffThreshold: options.meaningfulMaeDiffThreshold,
    teamDefenseRegistry: overrideTeamDefenseRegistry,
  };

  const evaluationModels = createEvaluationModels();

  const evaluateBucket = (st: HistorySeasonType): SeasonTypeEvaluationReport | null => {
    const rows = buckets[st];
    if (rows.length === 0) return null;
    // Reuse Stage 1/2 engine directly with default lineup + expected-minutes + opponent-defense variants.
    const report = evaluateModels(rows, evaluationModels, evalOptions);
    return summarizeSeasonTypeReport(st, rows.length, report, includeRawPredictions);
  };

  const regular = evaluateBucket(2);
  const playoffs = evaluateBucket(3);
  const playIn = evaluateBucket(5);

  const combinedExclusionCounts: Partial<Record<ExclusionReasonCode, number>> = {};
  let totalEligible = 0;
  let totalExcluded = 0;

  for (const bucketReport of [regular, playoffs, playIn]) {
    if (!bucketReport) continue;
    totalEligible += bucketReport.summary.totalEligibleRecords;
    totalExcluded += bucketReport.summary.totalExcludedRecords;
    for (const [reason, count] of Object.entries(bucketReport.summary.exclusionCounts)) {
      if (typeof count === 'number' && count > 0) {
        const key = reason as ExclusionReasonCode;
        combinedExclusionCounts[key] = (combinedExclusionCounts[key] ?? 0) + count;
      }
    }
  }

  // Account for any rows without a recognized season_type so retrieved == eligible + excluded.
  totalExcluded += fetched.unclassifiedSeasonTypeRows;

  return {
    generatedAt: options.nowIso ? options.nowIso() : new Date().toISOString(),
    filters: {
      seasonYear,
      seasonType: seasonTypeFilter,
      playerId,
      minPriorGames,
    },
    dataVolume: {
      matchingRecords: fetched.matchingRecords,
      retrievedRecords: fetched.retrievedRecords,
      eligibleRecords: totalEligible,
      excludedRecords: totalExcluded,
      exclusionCounts: combinedExclusionCounts,
      unclassifiedSeasonTypeRows: fetched.unclassifiedSeasonTypeRows,
      pagesFetched: fetched.pagesFetched,
      pageSize: fetched.pageSize,
      maxRecords: fetched.maxRecords,
      completeDataset: true,
    },
    opponentDefenseSource,
    liveModelAssessment: EXISTING_LIVE_MODEL_ASSESSMENT,
    bySeasonType: {
      regular,
      playoffs,
      playIn,
    },
    note:
      'Regular Season (2), Playoffs (3), and Play-In (5) are evaluated separately with same-season prior games only. No model winner is declared when sample sizes are small or MAE differences are negligible.',
  };
}

export function parseSeasonYearParam(raw: string | null): number | null | undefined {
  if (raw === null || raw === '' || raw === 'all') return null;
  if (!/^\d{4}$/.test(raw)) return undefined;
  const yr = Number(raw);
  if (!Number.isSafeInteger(yr) || yr < 2000 || yr > 2100) return undefined;
  return yr;
}

export function parseSeasonTypeParam(raw: string | null): HistorySeasonType | null | undefined {
  if (raw === null || raw === '' || raw === 'all') return null;
  if (raw === '2') return 2;
  if (raw === '3') return 3;
  if (raw === '5') return 5;
  return undefined;
}

export function parsePlayerIdParam(raw: string | null): string | null | undefined {
  if (raw === null || raw === '') return null;
  const trimmed = raw.trim();
  return MODEL_LAB_PLAYER_ID_RE.test(trimmed) ? trimmed : undefined;
}

export function parseBoundedIntParam(
  raw: string | null,
  defaultVal: number,
  minVal: number,
  maxVal: number
): number | null {
  if (raw === null || raw === '') return defaultVal;
  if (!/^\d+$/.test(raw)) return null;
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n < minVal || n > maxVal) return null;
  return n;
}

export interface ModelLabHandlerDeps {
  verifyIdToken?: typeof verifyFirebaseIdToken;
  nowMs?: () => number;
  nowIso?: () => string;
  maxRecords?: number;
  maxPages?: number;
  dailyWriteCap?: number;
}

function allowedMethodsForPath(pathname: string): string[] | null {
  if (pathname === '/api/model-lab/evaluation') return ['GET'];
  const stage4 = matchModelLabExperimentRoute(pathname);
  if (stage4.kind === 'models' || stage4.kind === 'predictions') return ['GET'];
  if (stage4.kind === 'experiments_collection') return ['GET', 'POST'];
  if (stage4.kind === 'experiment_item') return ['GET', 'PATCH'];
  return null;
}

/**
 * Authenticated HTTP router for /api/model-lab/* endpoints.
 * - All GET routes require valid Firebase ID token + verified email.
 * - POST/PATCH experiment routes additionally require isAdminEmail authorization.
 * - Keeps GET /api/model-lab/evaluation strictly read-only and backward compatible.
 */
export async function handleModelLabApiRequest(
  request: Request,
  env: WorkerEnv,
  deps?: ModelLabHandlerDeps
): Promise<Response | null> {
  const url = new URL(request.url);
  if (url.pathname !== '/api/model-lab' && !url.pathname.startsWith('/api/model-lab/')) {
    return null;
  }

  const allowedMethods = allowedMethodsForPath(url.pathname);
  if (allowedMethods && !allowedMethods.includes(request.method)) {
    return modelLabJsonResponse(
      {
        error: `Method ${request.method} not allowed for this Model Performance Lab endpoint.`,
        code: 'method_not_allowed',
      },
      405,
      { Allow: allowedMethods.join(', ') }
    );
  }

  const idToken = extractBearerToken(request);
  if (!idToken || idToken.length > MAX_BEARER_TOKEN_LENGTH) {
    return modelLabJsonResponse(
      { error: 'Authentication required', code: 'auth_required' },
      401
    );
  }

  const verify = deps?.verifyIdToken ?? verifyFirebaseIdToken;
  let email: string | undefined;
  let emailVerified = false;
  try {
    const projectId = getExpectedFirebaseProjectId(env);
    const decoded = await verify(idToken, projectId);
    email = decoded.email;
    emailVerified = decoded.emailVerified;
  } catch {
    return modelLabJsonResponse(
      { error: 'Invalid or expired auth token', code: 'auth_invalid' },
      401
    );
  }

  if (!emailVerified) {
    return modelLabJsonResponse(
      { error: 'Verified email required', code: 'email_unverified' },
      403
    );
  }

  if (url.pathname !== '/api/model-lab/evaluation') {
    return dispatchModelLabStage4Route(
      request,
      env,
      { email, emailVerified },
      {
        nowMs: deps?.nowMs,
        nowIso: deps?.nowIso,
        maxRecords: deps?.maxRecords,
        maxPages: deps?.maxPages,
        dailyWriteCap: deps?.dailyWriteCap,
      }
    );
  }

  const seasonYear = parseSeasonYearParam(url.searchParams.get('seasonYear'));
  const seasonType = parseSeasonTypeParam(url.searchParams.get('seasonType'));
  const playerId = parsePlayerIdParam(url.searchParams.get('playerId'));
  const minPriorGames = parseBoundedIntParam(
    url.searchParams.get('minPriorGames'),
    DEFAULT_MIN_PRIOR_GAMES,
    0,
    MODEL_LAB_MAX_MIN_PRIOR_GAMES
  );
  const pageSize = parseBoundedIntParam(
    url.searchParams.get('pageSize'),
    MODEL_LAB_DEFAULT_PAGE_SIZE,
    MODEL_LAB_MIN_PAGE_SIZE,
    MODEL_LAB_MAX_PAGE_SIZE
  );

  if (
    seasonYear === undefined ||
    seasonType === undefined ||
    playerId === undefined ||
    minPriorGames === null ||
    pageSize === null
  ) {
    return modelLabJsonResponse(
      {
        error:
          'Invalid query parameters. Allowed: seasonYear (2000-2100 or all), seasonType (2, 3, 5, or all), playerId (numeric), minPriorGames (0-50), pageSize (100-5000).',
        code: 'invalid_query',
      },
      400
    );
  }

  if (!env.HISTORY_DB) {
    return modelLabJsonResponse(
      {
        error: 'Historical database (HISTORY_DB) is not configured in this environment.',
        code: 'history_db_unavailable',
      },
      503
    );
  }

  try {
    const result = await evaluateHistoricalModelsFromDb(env.HISTORY_DB, {
      seasonYear,
      seasonType,
      playerId,
      minPriorGames,
      pageSize,
      maxRecords: deps?.maxRecords ?? MODEL_LAB_DEFAULT_MAX_RECORDS,
      maxPages: deps?.maxPages ?? MODEL_LAB_DEFAULT_MAX_PAGES,
      includeRawPredictions: false,
      nowIso: deps?.nowIso,
    });
    return modelLabJsonResponse(result, 200);
  } catch (err) {
    if (err instanceof ModelLabDataLimitError) {
      return modelLabJsonResponse(
        {
          error: err.message,
          code: err.code,
          completeDataset: false,
          matchingRecords: err.matchingRecords,
          retrievedRecords: err.retrievedRecords,
          maxRecords: err.maxRecords,
        },
        422
      );
    }
    console.error(
      'Failed to evaluate historical models:',
      err instanceof Error ? err.message : String(err)
    );
    return modelLabJsonResponse(
      {
        error: 'Failed to evaluate historical models from HISTORY_DB.',
        code: 'model_lab_evaluation_failed',
      },
      500
    );
  }
}
