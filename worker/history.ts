import type {
  HistoryCollectionRunSummary,
  HistoryGameDetailResponse,
  HistoryGameListItem,
  HistoryGamePlayerBoxRow,
  HistoryGameTeamStats,
  HistoryGamesListResponse,
  HistoryOverviewResponse,
  HistoryPlayerGameLogItem,
  HistoryPlayerGamesResponse,
  HistoryPlayerListItem,
  HistoryPlayerListResponse,
  HistoryPlayerProfileResponse,
  HistoryPlayerSeasonOption,
  HistoryPlayerSort,
  HistorySeasonProgress,
  HistoryTeamOption,
} from '../src/types';
import { getExpectedFirebaseProjectId, verifyFirebaseIdToken } from './firestore';
import type { WorkerD1Database, WorkerEnv } from './types';

export const PLAYER_ID_RE = /^\d{1,20}$/;
export const EVENT_ID_RE = /^\d{1,20}$/;
export const TEAM_ID_RE = /^\d{1,20}$/;
export const MAX_PLAYER_LIST_PAGE_SIZE = 50;
export const DEFAULT_PLAYER_LIST_PAGE_SIZE = 24;
export const MAX_PLAYER_GAMELOG_PAGE_SIZE = 50;
export const DEFAULT_PLAYER_GAMELOG_PAGE_SIZE = 20;
export const MAX_GAMES_LIST_PAGE_SIZE = 50;
export const DEFAULT_GAMES_LIST_PAGE_SIZE = 20;
export const MAX_PAGE_NUMBER = 10000;
const MAX_SEARCH_QUERY_LENGTH = 64;

function historyJsonResponse(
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

function toInt(val: unknown): number {
  const n = Number(val);
  return Number.isFinite(n) ? Math.max(0, Math.trunc(n)) : 0;
}

function toNullableInt(val: unknown): number | null {
  if (val === null || val === undefined) return null;
  const n = Number(val);
  return Number.isFinite(n) ? Math.trunc(n) : null;
}

function toNullableFloat1(val: unknown): number | null {
  if (val === null || val === undefined) return null;
  const n = Number(val);
  return Number.isFinite(n) ? Math.round(n * 10) / 10 : null;
}

function toNullableBool(val: unknown): boolean | null {
  if (val === null || val === undefined) return null;
  const n = Number(val);
  if (!Number.isFinite(n)) return null;
  return n !== 0;
}

function toNullableString(val: unknown): string | null {
  if (typeof val !== 'string') return null;
  const trimmed = val.trim();
  return trimmed ? trimmed : null;
}

export function formatSeasonLabel(seasonYear: number): string {
  const startYear = seasonYear - 1;
  const endShort = String(seasonYear).slice(-2).padStart(2, '0');
  return `${startYear}-${endShort}`;
}

export function parsePositiveIntParam(
  raw: string | null,
  defaultVal: number,
  maxVal: number
): number | null {
  if (raw === null || raw === '') return defaultVal;
  if (!/^\d+$/.test(raw)) return null;
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n < 1 || n > maxVal) return null;
  return n;
}

export function parsePlayerSortParam(raw: string | null): HistoryPlayerSort | null {
  if (raw === null || raw === '') return 'recent';
  if (raw === 'recent' || raw === 'games' || raw === 'name') return raw;
  return null;
}

export function parseSearchQueryParam(raw: string | null): string | null {
  if (raw === null) return '';
  if (/[\u0000-\u001f\u007f]/.test(raw)) return null;
  const normalized = raw.trim().replace(/\s+/g, ' ');
  if (normalized.length > MAX_SEARCH_QUERY_LENGTH) return null;
  return normalized;
}

export function parseSeasonYearParam(raw: string | null): number | null | undefined {
  if (raw === null || raw === '' || raw === 'all') return null;
  if (!/^\d{4}$/.test(raw)) return undefined;
  const yr = Number(raw);
  if (!Number.isSafeInteger(yr) || yr < 2000 || yr > 2100) return undefined;
  return yr;
}

export function parseSeasonTypeParam(raw: string | null): 2 | 3 | 5 | null | undefined {
  if (raw === null || raw === '' || raw === 'all') return null;
  if (raw === '2') return 2;
  if (raw === '3') return 3;
  if (raw === '5') return 5;
  return undefined;
}

export function parseTeamIdParam(raw: string | null): string | null | undefined {
  if (raw === null || raw === '' || raw === 'all') return null;
  const trimmed = raw.trim();
  return TEAM_ID_RE.test(trimmed) ? trimmed : undefined;
}

export function parseDateParam(raw: string | null): string | null | undefined {
  if (raw === null || raw === '') return null;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(raw)) return undefined;
  const [y, m, d] = raw.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (
    dt.getUTCFullYear() !== y ||
    dt.getUTCMonth() + 1 !== m ||
    dt.getUTCDate() !== d
  ) {
    return undefined;
  }
  return raw;
}

function escapeSqlLikePattern(value: string): string {
  return value.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

function mapCollectionRunRow(
  row: Record<string, unknown> | undefined
): HistoryCollectionRunSummary | null {
  if (!row || typeof row.run_id !== 'string') return null;
  const mode = String(row.mode || '');
  const status = String(row.status || '');
  if (
    mode !== 'discover' &&
    mode !== 'backfill' &&
    mode !== 'daily' &&
    mode !== 'retry' &&
    mode !== 'recheck'
  ) {
    return null;
  }
  if (
    status !== 'running' &&
    status !== 'completed' &&
    status !== 'paused_quota' &&
    status !== 'paused_rate_limit' &&
    status !== 'failed'
  ) {
    return null;
  }
  return {
    runId: row.run_id,
    mode,
    startedAt: toInt(row.started_at),
    finishedAt: toNullableInt(row.finished_at),
    gamesDiscovered: toInt(row.games_discovered),
    gamesImported: toInt(row.games_imported),
    gamesSkipped: toInt(row.games_skipped),
    gamesErrored: toInt(row.games_errored),
    rowsWrittenActual: toInt(row.rows_written_actual),
    status,
  };
}

/**
 * Strictly read-only SELECT queries against leg-picker-history (HISTORY_DB).
 * Never touches live DB (leg-picker-push) or mutates any rows.
 */
export async function getHistoryOverview(
  historyDb: WorkerD1Database,
  nowMs = Date.now()
): Promise<HistoryOverviewResponse> {
  const stmts = [
    historyDb.prepare(
      `SELECT
        COUNT(*) AS total_games,
        COUNT(DISTINCT season_year) AS seasons_count,
        MIN(game_day_us) AS earliest_game_day,
        MAX(game_day_us) AS latest_game_day
      FROM hist_games
      WHERE completed = 1`
    ),
    historyDb.prepare(
      `SELECT
        season_year,
        season_type,
        COUNT(*) AS imported_count
      FROM hist_games
      WHERE completed = 1
      GROUP BY season_year, season_type
      ORDER BY season_year DESC, season_type ASC`
    ),
    historyDb.prepare(
      `SELECT
        COUNT(*) AS total_rows,
        COALESCE(SUM(CASE WHEN player_status = 'played' THEN 1 ELSE 0 END), 0) AS played_rows,
        COALESCE(SUM(CASE WHEN player_status = 'played' AND stats_complete = 1 AND values_complete = 1 THEN 1 ELSE 0 END), 0) AS complete_played_rows,
        COALESCE(SUM(CASE WHEN player_status = 'played' AND (stats_complete = 0 OR values_complete = 0) THEN 1 ELSE 0 END), 0) AS incomplete_played_rows,
        COALESCE(SUM(CASE WHEN player_status = 'dnp' THEN 1 ELSE 0 END), 0) AS dnp_rows,
        COALESCE(SUM(CASE WHEN player_status = 'unknown' THEN 1 ELSE 0 END), 0) AS unknown_rows
      FROM hist_player_game_stats`
    ),
    historyDb.prepare(
      `SELECT
        COALESCE(SUM(CASE WHEN state = 'pending' THEN 1 ELSE 0 END), 0) AS pending_count,
        COALESCE(SUM(CASE WHEN state = 'imported' THEN 1 ELSE 0 END), 0) AS imported_count,
        COALESCE(SUM(CASE WHEN state = 'error' AND UPPER(COALESCE(schedule_status, '')) != 'STATUS_POSTPONED' THEN 1 ELSE 0 END), 0) AS retryable_error_count,
        COALESCE(SUM(CASE WHEN state = 'permanent_error' AND UPPER(COALESCE(schedule_status, '')) != 'STATUS_POSTPONED' THEN 1 ELSE 0 END), 0) AS permanent_error_count,
        COALESCE(SUM(CASE WHEN state = 'skipped_nonfinal' THEN 1 ELSE 0 END), 0) AS skipped_nonfinal_count,
        COUNT(*) AS total_queued
      FROM hist_game_queue`
    ),
    historyDb.prepare(
      `SELECT
        discovered_season_year AS season_year,
        discovered_season_type AS season_type,
        COALESCE(SUM(CASE
          WHEN (state = 'imported' OR schedule_status = 'STATUS_FINAL')
            AND COALESCE(last_error, '') != 'preseason_excluded'
          THEN 1 ELSE 0
        END), 0) AS eligible_final_count,
        COALESCE(SUM(CASE
          WHEN state = 'skipped_nonfinal'
            OR (schedule_status IS NOT NULL AND schedule_status != 'STATUS_FINAL')
          THEN 1 ELSE 0
        END), 0) AS nonfinal_or_postponed_count
      FROM hist_game_queue
      WHERE discovered_season_year IS NOT NULL
      GROUP BY discovered_season_year, discovered_season_type
      ORDER BY discovered_season_year DESC, discovered_season_type ASC`
    ),
    historyDb.prepare(
      `SELECT
        run_id,
        mode,
        started_at,
        finished_at,
        games_discovered,
        games_imported,
        games_skipped,
        games_errored,
        rows_written_actual,
        status
      FROM hist_collection_runs
      WHERE status = 'completed'
        AND (mode IN ('backfill', 'daily', 'retry', 'recheck') OR games_imported > 0)
      ORDER BY COALESCE(finished_at, started_at) DESC, started_at DESC
      LIMIT 1`
    ),
    historyDb.prepare(
      `SELECT
        run_id,
        mode,
        started_at,
        finished_at,
        games_discovered,
        games_imported,
        games_skipped,
        games_errored,
        rows_written_actual,
        status
      FROM hist_collection_runs
      ORDER BY started_at DESC
      LIMIT 1`
    ),
  ];

  const [
    gamesSummaryRes,
    gamesBySeasonRes,
    playerStatsRes,
    queueSummaryRes,
    queueBySeasonRes,
    lastSuccessRes,
    latestRunRes,
  ] = await historyDb.batch(stmts);

  const gamesSummary = gamesSummaryRes?.results?.[0] || {};
  const playerSummary = playerStatsRes?.results?.[0] || {};
  const queueSummary = queueSummaryRes?.results?.[0] || {};

  const seasonMap = new Map<
    number,
    {
      importedTotal: number;
      queueEligibleTotal: number;
      nonFinalOrPostponed: number;
      regularImported: number;
      regularEligibleQueue: number;
      playoffsImported: number;
      playoffsEligibleQueue: number;
      playInImported: number;
      playInEligibleQueue: number;
    }
  >();

  const getOrCreateSeason = (year: number) => {
    let entry = seasonMap.get(year);
    if (!entry) {
      entry = {
        importedTotal: 0,
        queueEligibleTotal: 0,
        nonFinalOrPostponed: 0,
        regularImported: 0,
        regularEligibleQueue: 0,
        playoffsImported: 0,
        playoffsEligibleQueue: 0,
        playInImported: 0,
        playInEligibleQueue: 0,
      };
      seasonMap.set(year, entry);
    }
    return entry;
  };

  for (const row of gamesBySeasonRes?.results || []) {
    const year = toNullableInt(row.season_year);
    const type = toNullableInt(row.season_type);
    if (year === null) continue;
    const count = toInt(row.imported_count);
    const s = getOrCreateSeason(year);
    s.importedTotal += count;
    if (type === 2) s.regularImported += count;
    else if (type === 3) s.playoffsImported += count;
    else if (type === 5) s.playInImported += count;
  }

  for (const row of queueBySeasonRes?.results || []) {
    const year = toNullableInt(row.season_year);
    const type = toNullableInt(row.season_type);
    if (year === null) continue;
    const eligible = toInt(row.eligible_final_count);
    const nonFinal = toInt(row.nonfinal_or_postponed_count);
    const s = getOrCreateSeason(year);
    s.queueEligibleTotal += eligible;
    s.nonFinalOrPostponed += nonFinal;
    if (type === 2) s.regularEligibleQueue += eligible;
    else if (type === 3) s.playoffsEligibleQueue += eligible;
    else if (type === 5) s.playInEligibleQueue += eligible;
  }

  const seasons: HistorySeasonProgress[] = Array.from(seasonMap.entries())
    .sort(([a], [b]) => b - a)
    .map(([seasonYear, s]) => {
      const regularEligible = Math.max(s.regularImported, s.regularEligibleQueue);
      const playoffsEligible = Math.max(s.playoffsImported, s.playoffsEligibleQueue);
      const playInEligible = Math.max(s.playInImported, s.playInEligibleQueue);
      const typedEligibleSum = regularEligible + playoffsEligible + playInEligible;
      const eligibleFinal = Math.max(s.importedTotal, s.queueEligibleTotal, typedEligibleSum);
      const progressPct =
        eligibleFinal > 0
          ? Math.min(100, Math.round((s.importedTotal / eligibleFinal) * 1000) / 10)
          : null;

      return {
        seasonYear,
        seasonLabel: formatSeasonLabel(seasonYear),
        imported: s.importedTotal,
        eligibleFinal,
        progressPct,
        nonFinalOrPostponed: s.nonFinalOrPostponed,
        regular: { imported: s.regularImported, eligibleFinal: regularEligible },
        playoffs: { imported: s.playoffsImported, eligibleFinal: playoffsEligible },
        playIn: { imported: s.playInImported, eligibleFinal: playInEligible },
      };
    });

  return {
    generatedAt: nowMs,
    totals: {
      gamesCollected: toInt(gamesSummary.total_games),
      playerGameRows: toInt(playerSummary.total_rows),
      seasonsAvailable: toInt(gamesSummary.seasons_count),
      earliestGameDay: toNullableString(gamesSummary.earliest_game_day),
      latestGameDay: toNullableString(gamesSummary.latest_game_day),
    },
    queue: {
      pending: toInt(queueSummary.pending_count),
      imported: toInt(queueSummary.imported_count),
      retryableErrors: toInt(queueSummary.retryable_error_count),
      permanentErrors: toInt(queueSummary.permanent_error_count),
      skippedNonFinal: toInt(queueSummary.skipped_nonfinal_count),
      totalQueued: toInt(queueSummary.total_queued),
    },
    playerRecords: {
      total: toInt(playerSummary.total_rows),
      played: toInt(playerSummary.played_rows),
      completePlayed: toInt(playerSummary.complete_played_rows),
      incompletePlayed: toInt(playerSummary.incomplete_played_rows),
      dnp: toInt(playerSummary.dnp_rows),
      unknown: toInt(playerSummary.unknown_rows),
    },
    seasons,
    lastSuccessfulImport: mapCollectionRunRow(lastSuccessRes?.results?.[0]),
    latestRun: mapCollectionRunRow(latestRunRes?.results?.[0]),
  };
}

export async function getHistoryPlayers(
  historyDb: WorkerD1Database,
  options: {
    query: string;
    sort: HistoryPlayerSort;
    page: number;
    pageSize: number;
  }
): Promise<HistoryPlayerListResponse> {
  const { query, sort, page, pageSize } = options;
  const likePattern = query ? `%${escapeSqlLikePattern(query)}%` : null;
  const offset = (page - 1) * pageSize;

  let innerOrder: string;
  let outerOrder: string;
  switch (sort) {
    case 'games':
      innerOrder =
        's.recorded_games DESC, s.max_game_date_utc DESC, p.full_name COLLATE NOCASE ASC, p.player_id ASC';
      outerOrder =
        'paged.recorded_games DESC, paged.max_game_date_utc DESC, paged.full_name COLLATE NOCASE ASC, paged.player_id ASC';
      break;
    case 'name':
      innerOrder =
        'p.full_name COLLATE NOCASE ASC, s.max_game_date_utc DESC, p.player_id ASC';
      outerOrder =
        'paged.full_name COLLATE NOCASE ASC, paged.max_game_date_utc DESC, paged.player_id ASC';
      break;
    case 'recent':
    default:
      innerOrder =
        's.max_game_date_utc DESC, s.recorded_games DESC, p.full_name COLLATE NOCASE ASC, p.player_id ASC';
      outerOrder =
        'paged.max_game_date_utc DESC, paged.recorded_games DESC, paged.full_name COLLATE NOCASE ASC, paged.player_id ASC';
      break;
  }

  const countStmt = historyDb
    .prepare(
      `SELECT COUNT(*) AS total_players
      FROM hist_players p
      WHERE EXISTS (
        SELECT 1
        FROM hist_player_game_stats s
        WHERE s.player_id = p.player_id
      )
      AND (?1 IS NULL OR p.full_name LIKE ?1 ESCAPE '\\')`
    )
    .bind(likePattern);

  const listStmt = historyDb
    .prepare(
      `WITH player_agg AS (
        SELECT
          player_id,
          COUNT(*) AS recorded_games,
          COALESCE(SUM(CASE WHEN player_status = 'played' THEN 1 ELSE 0 END), 0) AS played_games,
          MAX(game_date_utc) AS max_game_date_utc
        FROM hist_player_game_stats
        GROUP BY player_id
      ),
      paged AS (
        SELECT
          p.player_id,
          p.full_name,
          p.position,
          p.last_team_id,
          p.last_game_date,
          s.recorded_games,
          s.played_games,
          s.max_game_date_utc
        FROM hist_players p
        INNER JOIN player_agg s ON s.player_id = p.player_id
        WHERE (?1 IS NULL OR p.full_name LIKE ?1 ESCAPE '\\')
        ORDER BY ${innerOrder}
        LIMIT ?2 OFFSET ?3
      )
      SELECT
        paged.player_id,
        paged.full_name,
        paged.position,
        COALESCE(
          paged.last_team_id,
          (
            SELECT gs.team_id
            FROM hist_player_game_stats gs
            WHERE gs.player_id = paged.player_id
            ORDER BY gs.game_date_utc DESC, gs.event_id DESC
            LIMIT 1
          )
        ) AS team_id,
        t.abbr AS team_abbr,
        t.display_name AS team_name,
        paged.recorded_games,
        paged.played_games,
        COALESCE(
          (
            SELECT g.game_day_us
            FROM hist_player_game_stats gs
            INNER JOIN hist_games g ON g.event_id = gs.event_id
            WHERE gs.player_id = paged.player_id
            ORDER BY gs.game_date_utc DESC, gs.event_id DESC
            LIMIT 1
          ),
          substr(COALESCE(paged.max_game_date_utc, paged.last_game_date), 1, 10)
        ) AS most_recent_game_day,
        COALESCE(paged.max_game_date_utc, paged.last_game_date) AS most_recent_game_utc
      FROM paged
      LEFT JOIN hist_teams t ON t.team_id = COALESCE(
        paged.last_team_id,
        (
          SELECT gs.team_id
          FROM hist_player_game_stats gs
          WHERE gs.player_id = paged.player_id
          ORDER BY gs.game_date_utc DESC, gs.event_id DESC
          LIMIT 1
        )
      )
      ORDER BY ${outerOrder}`
    )
    .bind(likePattern, pageSize, offset);

  const [countRes, listRes] = await historyDb.batch([countStmt, listStmt]);
  const total = toInt(countRes?.results?.[0]?.total_players);
  const items: HistoryPlayerListItem[] = (listRes?.results || []).map((row) => ({
    playerId: String(row.player_id || ''),
    fullName: String(row.full_name || ''),
    position: toNullableString(row.position),
    teamId: toNullableString(row.team_id),
    teamAbbr: toNullableString(row.team_abbr),
    teamName: toNullableString(row.team_name),
    recordedGames: toInt(row.recorded_games),
    playedGames: toInt(row.played_games),
    mostRecentGameDate: toNullableString(row.most_recent_game_day),
    mostRecentGameUtc: toNullableString(row.most_recent_game_utc),
  }));

  return {
    items,
    page,
    pageSize,
    total,
    hasMore: offset + items.length < total,
    sort,
    query,
  };
}

export async function getHistoryPlayerProfile(
  historyDb: WorkerD1Database,
  playerId: string,
  seasonYear: number | null
): Promise<HistoryPlayerProfileResponse | null> {
  const playerStmt = historyDb
    .prepare(
      `SELECT
        p.player_id,
        p.full_name,
        p.position,
        COALESCE(
          p.last_team_id,
          (
            SELECT gs.team_id
            FROM hist_player_game_stats gs
            WHERE gs.player_id = p.player_id
            ORDER BY gs.game_date_utc DESC, gs.event_id DESC
            LIMIT 1
          )
        ) AS team_id,
        t.abbr AS team_abbr,
        t.display_name AS team_name,
        COALESCE(
          (
            SELECT g.game_day_us
            FROM hist_player_game_stats gs
            INNER JOIN hist_games g ON g.event_id = gs.event_id
            WHERE gs.player_id = p.player_id
            ORDER BY gs.game_date_utc DESC, gs.event_id DESC
            LIMIT 1
          ),
          substr(
            COALESCE(
              p.last_game_date,
              (
                SELECT MAX(gs.game_date_utc)
                FROM hist_player_game_stats gs
                WHERE gs.player_id = p.player_id
              )
            ),
            1,
            10
          )
        ) AS last_game_day
      FROM hist_players p
      LEFT JOIN hist_teams t ON t.team_id = COALESCE(
        p.last_team_id,
        (
          SELECT gs.team_id
          FROM hist_player_game_stats gs
          WHERE gs.player_id = p.player_id
          ORDER BY gs.game_date_utc DESC, gs.event_id DESC
          LIMIT 1
        )
      )
      WHERE p.player_id = ?1
        AND EXISTS (
          SELECT 1
          FROM hist_player_game_stats gs
          WHERE gs.player_id = p.player_id
        )
      LIMIT 1`
    )
    .bind(playerId);

  const seasonsStmt = historyDb
    .prepare(
      `SELECT
        season_year,
        COUNT(*) AS recorded_games,
        COALESCE(SUM(CASE WHEN player_status = 'played' THEN 1 ELSE 0 END), 0) AS played_games
      FROM hist_player_game_stats
      WHERE player_id = ?1
      GROUP BY season_year
      ORDER BY season_year DESC`
    )
    .bind(playerId);

  const summaryStmt = historyDb
    .prepare(
      `SELECT
        COUNT(*) AS recorded_games,
        COALESCE(SUM(CASE WHEN player_status = 'played' THEN 1 ELSE 0 END), 0) AS played_games,
        COALESCE(SUM(CASE WHEN player_status = 'dnp' THEN 1 ELSE 0 END), 0) AS dnp_games,
        COALESCE(SUM(CASE WHEN player_status = 'unknown' THEN 1 ELSE 0 END), 0) AS unknown_games,
        COALESCE(SUM(CASE WHEN player_status = 'played' AND starter IS NOT NULL THEN 1 ELSE 0 END), 0) AS known_starter_games,
        COALESCE(SUM(CASE WHEN player_status = 'played' AND starter = 1 THEN 1 ELSE 0 END), 0) AS games_started,
        AVG(CASE WHEN player_status = 'played' THEN min END) AS avg_min,
        AVG(CASE WHEN player_status = 'played' THEN pts END) AS avg_pts,
        AVG(CASE WHEN player_status = 'played' THEN reb END) AS avg_reb,
        AVG(CASE WHEN player_status = 'played' THEN ast END) AS avg_ast,
        AVG(CASE WHEN player_status = 'played' THEN stl END) AS avg_stl,
        AVG(CASE WHEN player_status = 'played' THEN blk END) AS avg_blk,
        SUM(CASE WHEN player_status = 'played' AND fgm IS NOT NULL AND fga IS NOT NULL THEN fgm ELSE NULL END) AS total_fgm,
        SUM(CASE WHEN player_status = 'played' AND fgm IS NOT NULL AND fga IS NOT NULL THEN fga ELSE NULL END) AS total_fga,
        SUM(CASE WHEN player_status = 'played' AND tpm IS NOT NULL AND tpa IS NOT NULL THEN tpm ELSE NULL END) AS total_tpm,
        SUM(CASE WHEN player_status = 'played' AND tpm IS NOT NULL AND tpa IS NOT NULL THEN tpa ELSE NULL END) AS total_tpa,
        SUM(CASE WHEN player_status = 'played' AND ftm IS NOT NULL AND fta IS NOT NULL THEN ftm ELSE NULL END) AS total_ftm,
        SUM(CASE WHEN player_status = 'played' AND ftm IS NOT NULL AND fta IS NOT NULL THEN fta ELSE NULL END) AS total_fta
      FROM hist_player_game_stats
      WHERE player_id = ?1
        AND (?2 IS NULL OR season_year = ?2)`
    )
    .bind(playerId, seasonYear);

  const [playerRes, seasonsRes, summaryRes] = await historyDb.batch([
    playerStmt,
    seasonsStmt,
    summaryStmt,
  ]);

  const playerRow = playerRes?.results?.[0];
  if (!playerRow || typeof playerRow.player_id !== 'string') {
    return null;
  }

  const availableSeasons: HistoryPlayerSeasonOption[] = (seasonsRes?.results || [])
    .map((row) => {
      const yr = toNullableInt(row.season_year);
      if (yr === null) return null;
      return {
        seasonYear: yr,
        seasonLabel: formatSeasonLabel(yr),
        recordedGames: toInt(row.recorded_games),
        playedGames: toInt(row.played_games),
      };
    })
    .filter((entry): entry is HistoryPlayerSeasonOption => entry !== null);

  const sumRow = summaryRes?.results?.[0] || {};
  const playedGames = toInt(sumRow.played_games);
  const knownStarterGames = toInt(sumRow.known_starter_games);
  const gamesStarted =
    playedGames === 0
      ? 0
      : knownStarterGames === 0
        ? null
        : toInt(sumRow.games_started);

  const totalFgm = toNullableInt(sumRow.total_fgm);
  const totalFga = toNullableInt(sumRow.total_fga);
  const totalTpm = toNullableInt(sumRow.total_tpm);
  const totalTpa = toNullableInt(sumRow.total_tpa);
  const totalFtm = toNullableInt(sumRow.total_ftm);
  const totalFta = toNullableInt(sumRow.total_fta);

  const computePct = (made: number | null, att: number | null): number | null => {
    if (made === null || att === null || att <= 0) return null;
    return Math.round((made / att) * 1000) / 10;
  };

  return {
    player: {
      playerId: playerRow.player_id,
      fullName: String(playerRow.full_name || ''),
      position: toNullableString(playerRow.position),
      teamId: toNullableString(playerRow.team_id),
      teamAbbr: toNullableString(playerRow.team_abbr),
      teamName: toNullableString(playerRow.team_name),
      lastGameDate: toNullableString(playerRow.last_game_day),
    },
    selectedSeasonYear: seasonYear,
    availableSeasons,
    summary: {
      recordedGames: toInt(sumRow.recorded_games),
      playedGames,
      dnpGames: toInt(sumRow.dnp_games),
      unknownGames: toInt(sumRow.unknown_games),
      gamesStarted,
      minPerGame: toNullableFloat1(sumRow.avg_min),
      ptsPerGame: toNullableFloat1(sumRow.avg_pts),
      rebPerGame: toNullableFloat1(sumRow.avg_reb),
      astPerGame: toNullableFloat1(sumRow.avg_ast),
      stlPerGame: toNullableFloat1(sumRow.avg_stl),
      blkPerGame: toNullableFloat1(sumRow.avg_blk),
      fgPct: computePct(totalFgm, totalFga),
      tpPct: computePct(totalTpm, totalTpa),
      ftPct: computePct(totalFtm, totalFta),
      totals: {
        fgm: totalFgm,
        fga: totalFga,
        tpm: totalTpm,
        tpa: totalTpa,
        ftm: totalFtm,
        fta: totalFta,
      },
    },
  };
}

export async function getHistoryPlayerGames(
  historyDb: WorkerD1Database,
  playerId: string,
  options: {
    seasonYear: number | null;
    page: number;
    pageSize: number;
  }
): Promise<HistoryPlayerGamesResponse | null> {
  const { seasonYear, page, pageSize } = options;
  const offset = (page - 1) * pageSize;

  const existsStmt = historyDb
    .prepare(
      `SELECT 1 AS found
      FROM hist_players p
      WHERE p.player_id = ?1
        AND EXISTS (
          SELECT 1
          FROM hist_player_game_stats s
          WHERE s.player_id = p.player_id
        )
      LIMIT 1`
    )
    .bind(playerId);

  const countStmt = historyDb
    .prepare(
      `SELECT COUNT(*) AS total_games
      FROM hist_player_game_stats
      WHERE player_id = ?1
        AND (?2 IS NULL OR season_year = ?2)`
    )
    .bind(playerId, seasonYear);

  const gamesStmt = historyDb
    .prepare(
      `SELECT
        s.event_id,
        s.game_date_utc,
        g.game_day_us,
        s.season_year,
        s.season_type,
        s.team_id,
        pt.abbr AS team_abbr,
        pt.display_name AS team_name,
        s.opp_team_id,
        ot.abbr AS opp_team_abbr,
        ot.display_name AS opp_team_name,
        s.is_home,
        g.home_score,
        g.away_score,
        g.winner_team_id,
        s.player_status,
        s.did_not_play,
        s.starter,
        s.ejected,
        s.raw_reason,
        s.min_raw,
        s.stats_complete,
        s.values_complete,
        s.min,
        s.pts,
        s.reb,
        s.ast,
        s.stl,
        s.blk,
        s.fgm,
        s.fga,
        s.tpm,
        s.tpa,
        s.ftm,
        s.fta
      FROM hist_player_game_stats s
      LEFT JOIN hist_games g ON g.event_id = s.event_id
      LEFT JOIN hist_teams pt ON pt.team_id = s.team_id
      LEFT JOIN hist_teams ot ON ot.team_id = s.opp_team_id
      WHERE s.player_id = ?1
        AND (?2 IS NULL OR s.season_year = ?2)
      ORDER BY s.game_date_utc DESC, s.event_id DESC
      LIMIT ?3 OFFSET ?4`
    )
    .bind(playerId, seasonYear, pageSize, offset);

  const [existsRes, countRes, gamesRes] = await historyDb.batch([
    existsStmt,
    countStmt,
    gamesStmt,
  ]);

  if (!existsRes?.results?.[0]) {
    return null;
  }

  const total = toInt(countRes?.results?.[0]?.total_games);
  const items: HistoryPlayerGameLogItem[] = (gamesRes?.results || []).map((row) => {
    const sy = toInt(row.season_year);
    const rawType = toInt(row.season_type);
    const seasonType: 2 | 3 | 5 = rawType === 3 ? 3 : rawType === 5 ? 5 : 2;
    const rawStatus = String(row.player_status || '');
    const playerStatus: 'played' | 'dnp' | 'unknown' =
      rawStatus === 'played' ? 'played' : rawStatus === 'dnp' ? 'dnp' : 'unknown';
    const gameDateUtc = String(row.game_date_utc || '');
    const gameDay = toNullableString(row.game_day_us) || gameDateUtc.slice(0, 10);

    return {
      eventId: String(row.event_id || ''),
      gameDateUtc,
      gameDate: gameDay,
      seasonYear: sy,
      seasonLabel: formatSeasonLabel(sy),
      seasonType,
      teamId: String(row.team_id || ''),
      teamAbbr: toNullableString(row.team_abbr),
      teamName: toNullableString(row.team_name),
      oppTeamId: String(row.opp_team_id || ''),
      oppTeamAbbr: toNullableString(row.opp_team_abbr),
      oppTeamName: toNullableString(row.opp_team_name),
      isHome: Number(row.is_home) === 1,
      homeScore: toNullableInt(row.home_score),
      awayScore: toNullableInt(row.away_score),
      winnerTeamId: toNullableString(row.winner_team_id),
      playerStatus,
      didNotPlay: toNullableBool(row.did_not_play),
      starter: toNullableBool(row.starter),
      ejected: toNullableBool(row.ejected),
      rawReason: toNullableString(row.raw_reason),
      minRaw: toNullableString(row.min_raw),
      statsComplete: Number(row.stats_complete) === 1,
      valuesComplete: Number(row.values_complete) === 1,
      min: toNullableFloat1(row.min),
      pts: toNullableInt(row.pts),
      reb: toNullableInt(row.reb),
      ast: toNullableInt(row.ast),
      stl: toNullableInt(row.stl),
      blk: toNullableInt(row.blk),
      fgm: toNullableInt(row.fgm),
      fga: toNullableInt(row.fga),
      tpm: toNullableInt(row.tpm),
      tpa: toNullableInt(row.tpa),
      ftm: toNullableInt(row.ftm),
      fta: toNullableInt(row.fta),
    };
  });

  return {
    playerId,
    seasonYear,
    items,
    page,
    pageSize,
    total,
    hasMore: offset + items.length < total,
  };
}

function mapGameListRow(row: Record<string, unknown>): HistoryGameListItem {
  const sy = toInt(row.season_year);
  const rawType = toInt(row.season_type);
  const seasonType: 2 | 3 | 5 = rawType === 3 ? 3 : rawType === 5 ? 5 : 2;
  const gameDateUtc = String(row.game_date_utc || '');
  const gameDate = toNullableString(row.game_day_us) || gameDateUtc.slice(0, 10);

  return {
    eventId: String(row.event_id || ''),
    gameDateUtc,
    gameDate,
    seasonYear: sy,
    seasonLabel: formatSeasonLabel(sy),
    seasonType,
    isCupFinal: Number(row.is_cup_final) === 1,
    homeTeamId: String(row.home_team_id || ''),
    homeTeamAbbr: toNullableString(row.home_team_abbr),
    homeTeamName: toNullableString(row.home_team_name),
    awayTeamId: String(row.away_team_id || ''),
    awayTeamAbbr: toNullableString(row.away_team_abbr),
    awayTeamName: toNullableString(row.away_team_name),
    homeScore: toNullableInt(row.home_score),
    awayScore: toNullableInt(row.away_score),
    winnerTeamId: toNullableString(row.winner_team_id),
    statusName: String(row.status_name || ''),
    statusState: String(row.status_state || ''),
    completed: Number(row.completed) === 1,
    gameNote: toNullableString(row.game_note),
    seriesDesc: toNullableString(row.series_desc),
  };
}

function mapTeamStatsRow(row: Record<string, unknown> | undefined): HistoryGameTeamStats | null {
  if (!row || typeof row.team_id !== 'string') return null;
  return {
    teamId: row.team_id,
    teamAbbr: toNullableString(row.team_abbr),
    teamName: toNullableString(row.team_name),
    isHome: Number(row.is_home) === 1,
    pointsFor: toNullableInt(row.points_for),
    pointsAgainst: toNullableInt(row.points_against),
    fgm: toNullableInt(row.fgm),
    fga: toNullableInt(row.fga),
    fgPct: toNullableFloat1(row.fg_pct),
    tpm: toNullableInt(row.tpm),
    tpa: toNullableInt(row.tpa),
    tpPct: toNullableFloat1(row.tp_pct),
    ftm: toNullableInt(row.ftm),
    fta: toNullableInt(row.fta),
    ftPct: toNullableFloat1(row.ft_pct),
    reb: toNullableInt(row.reb),
    oreb: toNullableInt(row.oreb),
    dreb: toNullableInt(row.dreb),
    ast: toNullableInt(row.ast),
    stl: toNullableInt(row.stl),
    blk: toNullableInt(row.blk),
    playerTurnovers: toNullableInt(row.player_turnovers),
    teamTurnovers: toNullableInt(row.team_turnovers),
    totalTurnovers: toNullableInt(row.total_turnovers),
    fouls: toNullableInt(row.fouls),
    technicalFouls: toNullableInt(row.technical_fouls),
    totalTechnicalFouls: toNullableInt(row.total_technical_fouls),
    flagrantFouls: toNullableInt(row.flagrant_fouls),
    turnoverPoints: toNullableInt(row.turnover_points),
    fastBreakPoints: toNullableInt(row.fast_break_points),
    pointsInPaint: toNullableInt(row.points_in_paint),
    largestLead: toNullableInt(row.largest_lead),
  };
}

export async function getHistoryGames(
  historyDb: WorkerD1Database,
  options: {
    seasonYear: number | null;
    seasonType: 2 | 3 | 5 | null;
    teamId: string | null;
    dateFrom: string | null;
    dateTo: string | null;
    page: number;
    pageSize: number;
  }
): Promise<HistoryGamesListResponse> {
  const { seasonYear, seasonType, teamId, dateFrom, dateTo, page, pageSize } = options;
  const offset = (page - 1) * pageSize;

  const countStmt = historyDb
    .prepare(
      `SELECT COUNT(*) AS total_games
      FROM hist_games g
      WHERE (?1 IS NULL OR g.season_year = ?1)
        AND (?2 IS NULL OR g.season_type = ?2)
        AND (?3 IS NULL OR g.home_team_id = ?3 OR g.away_team_id = ?3)
        AND (?4 IS NULL OR g.game_day_us >= ?4)
        AND (?5 IS NULL OR g.game_day_us <= ?5)`
    )
    .bind(seasonYear, seasonType, teamId, dateFrom, dateTo);

  const listStmt = historyDb
    .prepare(
      `SELECT
        g.event_id,
        g.game_date_utc,
        g.game_day_us,
        g.season_year,
        g.season_type,
        g.is_cup_final,
        g.home_team_id,
        ht.abbr AS home_team_abbr,
        ht.display_name AS home_team_name,
        g.away_team_id,
        at.abbr AS away_team_abbr,
        at.display_name AS away_team_name,
        g.home_score,
        g.away_score,
        g.winner_team_id,
        g.status_name,
        g.status_state,
        g.completed,
        g.game_note,
        g.series_desc
      FROM hist_games g
      LEFT JOIN hist_teams ht ON ht.team_id = g.home_team_id
      LEFT JOIN hist_teams at ON at.team_id = g.away_team_id
      WHERE (?1 IS NULL OR g.season_year = ?1)
        AND (?2 IS NULL OR g.season_type = ?2)
        AND (?3 IS NULL OR g.home_team_id = ?3 OR g.away_team_id = ?3)
        AND (?4 IS NULL OR g.game_day_us >= ?4)
        AND (?5 IS NULL OR g.game_day_us <= ?5)
      ORDER BY g.game_date_utc DESC, g.event_id DESC
      LIMIT ?6 OFFSET ?7`
    )
    .bind(seasonYear, seasonType, teamId, dateFrom, dateTo, pageSize, offset);

  const seasonsStmt = historyDb.prepare(
    `SELECT DISTINCT season_year
    FROM hist_games
    ORDER BY season_year DESC`
  );

  const teamsStmt = historyDb.prepare(
    `SELECT
      t.team_id,
      t.abbr,
      t.display_name
    FROM hist_teams t
    WHERE EXISTS (
      SELECT 1
      FROM hist_games g
      WHERE g.home_team_id = t.team_id OR g.away_team_id = t.team_id
    )
    ORDER BY t.abbr COLLATE NOCASE ASC, t.team_id ASC`
  );

  const [countRes, listRes, seasonsRes, teamsRes] = await historyDb.batch([
    countStmt,
    listStmt,
    seasonsStmt,
    teamsStmt,
  ]);

  const total = toInt(countRes?.results?.[0]?.total_games);
  const items = (listRes?.results || []).map(mapGameListRow);

  const seasons = (seasonsRes?.results || [])
    .map((row) => toNullableInt(row.season_year))
    .filter((yr): yr is number => yr !== null)
    .map((yr) => ({ seasonYear: yr, seasonLabel: formatSeasonLabel(yr) }));

  const teams: HistoryTeamOption[] = (teamsRes?.results || [])
    .filter((row) => typeof row.team_id === 'string')
    .map((row) => ({
      teamId: String(row.team_id),
      abbr: String(row.abbr || row.team_id),
      displayName: String(row.display_name || row.abbr || row.team_id),
    }));

  return {
    items,
    page,
    pageSize,
    total,
    hasMore: offset + items.length < total,
    filters: {
      seasons,
      teams,
    },
  };
}

export async function getHistoryGameDetail(
  historyDb: WorkerD1Database,
  eventId: string
): Promise<HistoryGameDetailResponse | null> {
  const gameStmt = historyDb
    .prepare(
      `SELECT
        g.event_id,
        g.game_date_utc,
        g.game_day_us,
        g.season_year,
        g.season_type,
        g.is_cup_final,
        g.home_team_id,
        ht.abbr AS home_team_abbr,
        ht.display_name AS home_team_name,
        g.away_team_id,
        at.abbr AS away_team_abbr,
        at.display_name AS away_team_name,
        g.home_score,
        g.away_score,
        g.winner_team_id,
        g.status_name,
        g.status_state,
        g.completed,
        g.game_note,
        g.series_desc
      FROM hist_games g
      LEFT JOIN hist_teams ht ON ht.team_id = g.home_team_id
      LEFT JOIN hist_teams at ON at.team_id = g.away_team_id
      WHERE g.event_id = ?1
      LIMIT 1`
    )
    .bind(eventId);

  const teamStatsStmt = historyDb
    .prepare(
      `SELECT
        tgs.team_id,
        t.abbr AS team_abbr,
        t.display_name AS team_name,
        tgs.is_home,
        tgs.points_for,
        tgs.points_against,
        tgs.fgm,
        tgs.fga,
        tgs.fg_pct,
        tgs.tpm,
        tgs.tpa,
        tgs.tp_pct,
        tgs.ftm,
        tgs.fta,
        tgs.ft_pct,
        tgs.reb,
        tgs.oreb,
        tgs.dreb,
        tgs.ast,
        tgs.stl,
        tgs.blk,
        tgs.player_turnovers,
        tgs.team_turnovers,
        tgs.total_turnovers,
        tgs.fouls,
        tgs.technical_fouls,
        tgs.total_technical_fouls,
        tgs.flagrant_fouls,
        tgs.turnover_points,
        tgs.fast_break_points,
        tgs.points_in_paint,
        tgs.largest_lead
      FROM hist_team_game_stats tgs
      LEFT JOIN hist_teams t ON t.team_id = tgs.team_id
      WHERE tgs.event_id = ?1
      ORDER BY tgs.is_home ASC`
    )
    .bind(eventId);

  const playerBoxStmt = historyDb
    .prepare(
      `SELECT
        pgs.player_id,
        COALESCE(p.full_name, pgs.player_id) AS full_name,
        p.position,
        pgs.team_id,
        pgs.is_home,
        pgs.player_status,
        pgs.did_not_play,
        pgs.starter,
        pgs.ejected,
        pgs.raw_reason,
        pgs.min_raw,
        pgs.stats_complete,
        pgs.values_complete,
        pgs.min,
        pgs.pts,
        pgs.reb,
        pgs.ast,
        pgs.stl,
        pgs.blk,
        pgs.fgm,
        pgs.fga,
        pgs.tpm,
        pgs.tpa,
        pgs.ftm,
        pgs.fta,
        pgs.plus_minus
      FROM hist_player_game_stats pgs
      LEFT JOIN hist_players p ON p.player_id = pgs.player_id
      WHERE pgs.event_id = ?1
      ORDER BY
        pgs.is_home ASC,
        CASE
          WHEN pgs.player_status = 'played' THEN 0
          WHEN pgs.player_status = 'unknown' THEN 1
          ELSE 2
        END ASC,
        COALESCE(pgs.starter, 0) DESC,
        COALESCE(pgs.min, -1) DESC,
        COALESCE(pgs.pts, -1) DESC,
        COALESCE(p.full_name, pgs.player_id) COLLATE NOCASE ASC,
        pgs.player_id ASC`
    )
    .bind(eventId);

  const [gameRes, teamStatsRes, playerBoxRes] = await historyDb.batch([
    gameStmt,
    teamStatsStmt,
    playerBoxStmt,
  ]);

  const gameRow = gameRes?.results?.[0];
  if (!gameRow || typeof gameRow.event_id !== 'string') {
    return null;
  }

  const game = mapGameListRow(gameRow);

  const teamRows = (teamStatsRes?.results || [])
    .map(mapTeamStatsRow)
    .filter((t): t is HistoryGameTeamStats => t !== null);

  const awayTeamStats =
    teamRows.find((t) => !t.isHome || t.teamId === game.awayTeamId) ?? null;
  const homeTeamStats =
    teamRows.find((t) => t.isHome || t.teamId === game.homeTeamId) ?? null;

  const awayPlayers: HistoryGamePlayerBoxRow[] = [];
  const homePlayers: HistoryGamePlayerBoxRow[] = [];

  for (const row of playerBoxRes?.results || []) {
    const rawStatus = String(row.player_status || '');
    const playerStatus: 'played' | 'dnp' | 'unknown' =
      rawStatus === 'played' ? 'played' : rawStatus === 'dnp' ? 'dnp' : 'unknown';
    const isHome = Number(row.is_home) === 1;
    const item: HistoryGamePlayerBoxRow = {
      playerId: String(row.player_id || ''),
      fullName: String(row.full_name || row.player_id || ''),
      position: toNullableString(row.position),
      teamId: String(row.team_id || ''),
      isHome,
      playerStatus,
      didNotPlay: toNullableBool(row.did_not_play),
      starter: toNullableBool(row.starter),
      ejected: toNullableBool(row.ejected),
      rawReason: toNullableString(row.raw_reason),
      minRaw: toNullableString(row.min_raw),
      statsComplete: Number(row.stats_complete) === 1,
      valuesComplete: Number(row.values_complete) === 1,
      min: toNullableFloat1(row.min),
      pts: toNullableInt(row.pts),
      reb: toNullableInt(row.reb),
      ast: toNullableInt(row.ast),
      stl: toNullableInt(row.stl),
      blk: toNullableInt(row.blk),
      fgm: toNullableInt(row.fgm),
      fga: toNullableInt(row.fga),
      tpm: toNullableInt(row.tpm),
      tpa: toNullableInt(row.tpa),
      ftm: toNullableInt(row.ftm),
      fta: toNullableInt(row.fta),
      plusMinus: toNullableInt(row.plus_minus),
    };
    if (isHome) homePlayers.push(item);
    else awayPlayers.push(item);
  }

  return {
    game,
    teamStats: {
      away: awayTeamStats,
      home: homeTeamStats,
    },
    players: {
      away: awayPlayers,
      home: homePlayers,
    },
  };
}

function decodeNumericIdSegment(rawSegment: string, pattern: RegExp): string | null {
  try {
    const decoded = decodeURIComponent(rawSegment).trim();
    return pattern.test(decoded) ? decoded : null;
  } catch {
    return null;
  }
}

function decodePlayerIdSegment(rawSegment: string): string | null {
  return decodeNumericIdSegment(rawSegment, PLAYER_ID_RE);
}

function decodeEventIdSegment(rawSegment: string): string | null {
  return decodeNumericIdSegment(rawSegment, EVENT_ID_RE);
}

export interface HistoryHandlerDeps {
  verifyIdToken?: typeof verifyFirebaseIdToken;
  nowMs?: () => number;
}

export async function handleHistoryApiRequest(
  request: Request,
  env: WorkerEnv,
  deps?: HistoryHandlerDeps
): Promise<Response | null> {
  const url = new URL(request.url);
  if (url.pathname !== '/api/history' && !url.pathname.startsWith('/api/history/')) {
    return null;
  }

  if (request.method !== 'GET') {
    return historyJsonResponse(
      { error: 'Method not allowed. Historical endpoints are read-only.', code: 'method_not_allowed' },
      405,
      { Allow: 'GET' }
    );
  }

  const idToken = extractBearerToken(request);
  if (!idToken || idToken.length > 8192) {
    return historyJsonResponse(
      { error: 'Authentication required', code: 'auth_required' },
      401
    );
  }

  const verify = deps?.verifyIdToken ?? verifyFirebaseIdToken;
  let emailVerified = false;
  try {
    const projectId = getExpectedFirebaseProjectId(env);
    const decoded = await verify(idToken, projectId);
    emailVerified = decoded.emailVerified;
  } catch {
    return historyJsonResponse(
      { error: 'Invalid or expired auth token', code: 'auth_invalid' },
      401
    );
  }

  if (!emailVerified) {
    return historyJsonResponse(
      { error: 'Verified email required', code: 'email_unverified' },
      403
    );
  }

  const historyDbUnavailableResponse = () =>
    historyJsonResponse(
      {
        error: 'Historical database (HISTORY_DB) is not configured in this environment.',
        code: 'history_db_unavailable',
      },
      503
    );

  if (url.pathname === '/api/history/overview') {
    if (!env.HISTORY_DB) return historyDbUnavailableResponse();
    try {
      const overview = await getHistoryOverview(
        env.HISTORY_DB,
        deps?.nowMs ? deps.nowMs() : Date.now()
      );
      return historyJsonResponse(overview, 200);
    } catch (err) {
      console.error(
        'Failed to query historical overview:',
        err instanceof Error ? err.message : String(err)
      );
      return historyJsonResponse(
        {
          error: 'Failed to load historical overview from HISTORY_DB.',
          code: 'history_query_failed',
        },
        500
      );
    }
  }

  if (url.pathname === '/api/history/players') {
    const query = parseSearchQueryParam(url.searchParams.get('q'));
    const sort = parsePlayerSortParam(url.searchParams.get('sort'));
    const page = parsePositiveIntParam(url.searchParams.get('page'), 1, MAX_PAGE_NUMBER);
    const pageSize = parsePositiveIntParam(
      url.searchParams.get('pageSize'),
      DEFAULT_PLAYER_LIST_PAGE_SIZE,
      MAX_PLAYER_LIST_PAGE_SIZE
    );
    if (query === null || sort === null || page === null || pageSize === null) {
      return historyJsonResponse(
        {
          error: 'Invalid player listing query parameters.',
          code: 'invalid_query',
        },
        400
      );
    }

    if (!env.HISTORY_DB) return historyDbUnavailableResponse();
    try {
      const result = await getHistoryPlayers(env.HISTORY_DB, {
        query,
        sort,
        page,
        pageSize,
      });
      return historyJsonResponse(result, 200);
    } catch (err) {
      console.error(
        'Failed to query historical players:',
        err instanceof Error ? err.message : String(err)
      );
      return historyJsonResponse(
        {
          error: 'Failed to load historical players from HISTORY_DB.',
          code: 'history_query_failed',
        },
        500
      );
    }
  }

  if (url.pathname.startsWith('/api/history/players/')) {
    const rest = url.pathname.slice('/api/history/players/'.length);
    const segments = rest.split('/');
    if (segments.length === 1 && segments[0]) {
      const playerId = decodePlayerIdSegment(segments[0]);
      if (!playerId) {
        return historyJsonResponse(
          { error: 'Invalid player ID.', code: 'invalid_player_id' },
          400
        );
      }
      const seasonYear = parseSeasonYearParam(url.searchParams.get('seasonYear'));
      if (seasonYear === undefined) {
        return historyJsonResponse(
          { error: 'Invalid seasonYear query parameter.', code: 'invalid_query' },
          400
        );
      }

      if (!env.HISTORY_DB) return historyDbUnavailableResponse();
      try {
        const profile = await getHistoryPlayerProfile(env.HISTORY_DB, playerId, seasonYear);
        if (!profile) {
          return historyJsonResponse(
            { error: 'Player not found in historical archive.', code: 'player_not_found' },
            404
          );
        }
        return historyJsonResponse(profile, 200);
      } catch (err) {
        console.error(
          'Failed to query historical player profile:',
          err instanceof Error ? err.message : String(err)
        );
        return historyJsonResponse(
          {
            error: 'Failed to load player profile from HISTORY_DB.',
            code: 'history_query_failed',
          },
          500
        );
      }
    }

    if (segments.length === 2 && segments[0] && segments[1] === 'games') {
      const playerId = decodePlayerIdSegment(segments[0]);
      if (!playerId) {
        return historyJsonResponse(
          { error: 'Invalid player ID.', code: 'invalid_player_id' },
          400
        );
      }
      const seasonYear = parseSeasonYearParam(url.searchParams.get('seasonYear'));
      const page = parsePositiveIntParam(url.searchParams.get('page'), 1, MAX_PAGE_NUMBER);
      const pageSize = parsePositiveIntParam(
        url.searchParams.get('pageSize'),
        DEFAULT_PLAYER_GAMELOG_PAGE_SIZE,
        MAX_PLAYER_GAMELOG_PAGE_SIZE
      );
      if (seasonYear === undefined || page === null || pageSize === null) {
        return historyJsonResponse(
          { error: 'Invalid game log query parameters.', code: 'invalid_query' },
          400
        );
      }

      if (!env.HISTORY_DB) return historyDbUnavailableResponse();
      try {
        const games = await getHistoryPlayerGames(env.HISTORY_DB, playerId, {
          seasonYear,
          page,
          pageSize,
        });
        if (!games) {
          return historyJsonResponse(
            { error: 'Player not found in historical archive.', code: 'player_not_found' },
            404
          );
        }
        return historyJsonResponse(games, 200);
      } catch (err) {
        console.error(
          'Failed to query historical player game log:',
          err instanceof Error ? err.message : String(err)
        );
        return historyJsonResponse(
          {
            error: 'Failed to load player game log from HISTORY_DB.',
            code: 'history_query_failed',
          },
          500
        );
      }
    }
  }

  if (url.pathname === '/api/history/games') {
    const seasonYear = parseSeasonYearParam(url.searchParams.get('seasonYear'));
    const seasonType = parseSeasonTypeParam(url.searchParams.get('seasonType'));
    const teamId = parseTeamIdParam(url.searchParams.get('teamId'));
    const dateFrom = parseDateParam(url.searchParams.get('dateFrom'));
    const dateTo = parseDateParam(url.searchParams.get('dateTo'));
    const page = parsePositiveIntParam(url.searchParams.get('page'), 1, MAX_PAGE_NUMBER);
    const pageSize = parsePositiveIntParam(
      url.searchParams.get('pageSize'),
      DEFAULT_GAMES_LIST_PAGE_SIZE,
      MAX_GAMES_LIST_PAGE_SIZE
    );
    if (
      seasonYear === undefined ||
      seasonType === undefined ||
      teamId === undefined ||
      dateFrom === undefined ||
      dateTo === undefined ||
      (dateFrom && dateTo && dateFrom > dateTo) ||
      page === null ||
      pageSize === null
    ) {
      return historyJsonResponse(
        {
          error: 'Invalid game listing query parameters.',
          code: 'invalid_query',
        },
        400
      );
    }

    if (!env.HISTORY_DB) return historyDbUnavailableResponse();
    try {
      const games = await getHistoryGames(env.HISTORY_DB, {
        seasonYear,
        seasonType,
        teamId,
        dateFrom,
        dateTo,
        page,
        pageSize,
      });
      return historyJsonResponse(games, 200);
    } catch (err) {
      console.error(
        'Failed to query historical games:',
        err instanceof Error ? err.message : String(err)
      );
      return historyJsonResponse(
        {
          error: 'Failed to load historical games from HISTORY_DB.',
          code: 'history_query_failed',
        },
        500
      );
    }
  }

  if (url.pathname.startsWith('/api/history/games/')) {
    const rest = url.pathname.slice('/api/history/games/'.length);
    const segments = rest.split('/');
    if (segments.length === 1 && segments[0]) {
      const eventId = decodeEventIdSegment(segments[0]);
      if (!eventId) {
        return historyJsonResponse(
          { error: 'Invalid game event ID.', code: 'invalid_event_id' },
          400
        );
      }

      if (!env.HISTORY_DB) return historyDbUnavailableResponse();
      try {
        const detail = await getHistoryGameDetail(env.HISTORY_DB, eventId);
        if (!detail) {
          return historyJsonResponse(
            { error: 'Game not found in historical archive.', code: 'game_not_found' },
            404
          );
        }
        return historyJsonResponse(detail, 200);
      } catch (err) {
        console.error(
          'Failed to query historical game details:',
          err instanceof Error ? err.message : String(err)
        );
        return historyJsonResponse(
          {
            error: 'Failed to load game details from HISTORY_DB.',
            code: 'history_query_failed',
          },
          500
        );
      }
    }
  }

  return historyJsonResponse(
    { error: 'Historical API route not found', code: 'not_found' },
    404
  );
}


