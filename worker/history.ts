import type {
  HistoryCollectionRunSummary,
  HistoryOverviewResponse,
  HistorySeasonProgress,
} from '../src/types';
import { getExpectedFirebaseProjectId, verifyFirebaseIdToken } from './firestore';
import type { WorkerD1Database, WorkerEnv } from './types';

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

  if (url.pathname !== '/api/history/overview') {
    return historyJsonResponse(
      { error: 'Historical API route not found', code: 'not_found' },
      404
    );
  }

  if (!env.HISTORY_DB) {
    return historyJsonResponse(
      {
        error: 'Historical database (HISTORY_DB) is not configured in this environment.',
        code: 'history_db_unavailable',
      },
      503
    );
  }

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
