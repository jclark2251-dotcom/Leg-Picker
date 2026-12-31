import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {
  ALLOWED_HISTORY_DB_ID,
  BLOCKED_LIVE_DB_ID,
  type D1Client,
  type SqlParam,
} from './history-import';
import { assertReadOnlySelectSql } from './stage7-pace-audit';
import {
  AUDIT_ERROR_ROWS_SQL,
  AUDIT_GAMES_WITHOUT_QUEUE_SQL,
  AUDIT_HIST_GAMES_COUNTS_SQL,
  AUDIT_HIST_GAMES_DUPLICATES_SQL,
  AUDIT_IMPORTED_QUEUE_WITHOUT_GAME_SQL,
  AUDIT_NON_TARGET_SEASON_COUNTS_SQL,
  AUDIT_PLAYER_STATS_COUNTS_SQL,
  AUDIT_POSTPONED_QUEUE_ROWS_SQL,
  AUDIT_QUEUE_COUNTS_SQL,
  AUDIT_QUEUE_DUPLICATES_SQL,
  AUDIT_QUEUE_GAME_MISMATCH_SQL,
  AUDIT_QUEUE_GLOBAL_UNIQUENESS_SQL,
  AUDIT_QUEUE_UNIQUENESS_SQL,
  AUDIT_QUEUE_WITHOUT_GAME_SUMMARY_SQL,
  AUDIT_RECENT_COLLECTION_RUNS_SQL,
  AUDIT_SCHEMA_TABLES_SQL,
  AUDIT_SKIPPED_NONFINAL_ROWS_SQL,
  AUDIT_TEAM_STATS_COUNTS_SQL,
  STAGE8C_DISCOVERY_BASELINES,
  Stage8CAuditError,
  computeSeasonReconciliation,
  emptyQueueCounts,
  renderStage8CMarkdownReport,
  runStage8CHistoryBaselineAudit,
  type SeasonTypeBaselineRow,
} from './stage8c-history-baseline-audit';

interface NodeSqliteStatement {
  all(...params: unknown[]): Array<Record<string, unknown>>;
  run(...params: unknown[]): unknown;
}

interface NodeSqliteDatabase {
  exec(sql: string): void;
  prepare(sql: string): NodeSqliteStatement;
  close(): void;
}

const SCHEMA_SQL = fs.readFileSync(
  path.resolve('history/migrations/0001_initial_schema.sql'),
  'utf-8'
);
const WORKFLOW_PATH = path.resolve('.github/workflows/stage8c-history-baseline-audit.yml');

async function createSqliteD1Client(): Promise<{
  client: D1Client;
  rawDb: NodeSqliteDatabase;
  queries: string[];
}> {
  const mod = (await import('node:sqlite' as string)) as {
    DatabaseSync: new (dbPath: string) => NodeSqliteDatabase;
  };
  const rawDb = new mod.DatabaseSync(':memory:');
  rawDb.exec(SCHEMA_SQL);

  const queries: string[] = [];
  const client: D1Client = {
    async query(sql: string, params: SqlParam[] = []) {
      assertReadOnlySelectSql(sql, 'sqlite_stage8c_test');
      queries.push(sql);
      const results = rawDb.prepare(sql).all(...params);
      return { rowsWritten: 0, changes: 0, results };
    },
  };
  return { client, rawDb, queries };
}

function seedTeam(rawDb: NodeSqliteDatabase, teamId: string, abbr: string, name: string): void {
  rawDb
    .prepare(
      `INSERT INTO hist_teams (team_id, abbr, display_name, slug, updated_at) VALUES (?, ?, ?, ?, ?)`
    )
    .run(teamId, abbr, name, name.toLowerCase().replace(/\s+/g, '-'), 1700000000000);
}

function seedPlayer(rawDb: NodeSqliteDatabase, playerId: string, fullName: string): void {
  rawDb
    .prepare(
      `INSERT INTO hist_players (player_id, full_name, position, last_team_id, last_game_date, updated_at) VALUES (?, ?, 'G', '13', '2025-01-01T00:00:00Z', 1700000000000)`
    )
    .run(playerId, fullName);
}

function seedGame(
  rawDb: NodeSqliteDatabase,
  opts: {
    eventId: string;
    dateUtc: string;
    seasonYear: number;
    seasonType: 2 | 3 | 5;
    completed?: 0 | 1;
    statusName?: string;
    source?: string;
  }
): void {
  const completed = opts.completed ?? 1;
  const statusName = opts.statusName ?? (completed === 1 ? 'STATUS_FINAL' : 'STATUS_IN_PROGRESS');
  rawDb
    .prepare(
      `INSERT INTO hist_games (
        event_id, game_date_utc, game_day_us, season_year, season_type,
        home_team_id, away_team_id, home_score, away_score, margin, winner_team_id,
        status_name, status_state, completed, source, collected_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, '13', '2', 110, 102, 8, '13', ?, 'post', ?, ?, 1700000000000, 1700000000000)`
    )
    .run(
      opts.eventId,
      opts.dateUtc,
      opts.dateUtc.slice(0, 10),
      opts.seasonYear,
      opts.seasonType,
      statusName,
      completed,
      opts.source ?? 'espn_summary'
    );
}

function seedTeamStats(
  rawDb: NodeSqliteDatabase,
  opts: { eventId: string; dateUtc: string; seasonYear: number; seasonType: 2 | 3 | 5 }
): void {
  const stmt = rawDb.prepare(
    `INSERT INTO hist_team_game_stats (
      event_id, team_id, opp_team_id, is_home, game_date_utc, season_year, season_type,
      points_for, points_against, fga, fta, oreb, dreb, total_turnovers, collected_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 85, 20, 10, 32, 12, 1700000000000, 1700000000000)`
  );
  stmt.run(opts.eventId, '13', '2', 1, opts.dateUtc, opts.seasonYear, opts.seasonType, 110, 102);
  stmt.run(opts.eventId, '2', '13', 0, opts.dateUtc, opts.seasonYear, opts.seasonType, 102, 110);
}

function seedPlayerStats(
  rawDb: NodeSqliteDatabase,
  opts: {
    eventId: string;
    playerId: string;
    dateUtc: string;
    seasonYear: number;
    seasonType: 2 | 3 | 5;
  }
): void {
  rawDb
    .prepare(
      `INSERT INTO hist_player_game_stats (
        event_id, player_id, team_id, opp_team_id, is_home, game_date_utc, season_year, season_type,
        player_status, did_not_play, starter, stats_complete, values_complete,
        missing_required_fields, missing_optional_fields, min, pts, collected_at, updated_at
      ) VALUES (?, ?, '13', '2', 1, ?, ?, ?, 'played', 0, 1, 1, 1, '[]', '[]', 32, 24, 1700000000000, 1700000000000)`
    )
    .run(opts.eventId, opts.playerId, opts.dateUtc, opts.seasonYear, opts.seasonType);
}

function seedQueue(
  rawDb: NodeSqliteDatabase,
  opts: {
    eventId: string;
    seasonYear: number | null;
    seasonType: 2 | 3 | 5 | null;
    state: 'pending' | 'imported' | 'skipped_nonfinal' | 'error' | 'permanent_error';
    scheduleStatus?: string | null;
    scheduledDateUtc?: string | null;
    attempts?: number;
    lastHttpStatus?: number | null;
    lastError?: string | null;
    nextRetryAt?: number;
    updatedAt?: number;
  }
): void {
  rawDb
    .prepare(
      `INSERT INTO hist_game_queue (
        event_id, discovered_season_year, discovered_season_type,
        scheduled_date_utc, schedule_status, state, attempts,
        last_http_status, last_error, next_retry_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      opts.eventId,
      opts.seasonYear,
      opts.seasonType,
      opts.scheduledDateUtc ?? null,
      opts.scheduleStatus ?? null,
      opts.state,
      opts.attempts ?? 0,
      opts.lastHttpStatus ?? null,
      opts.lastError ?? null,
      opts.nextRetryAt ?? 0,
      opts.updatedAt ?? 1700000000000
    );
}

function seedRun(
  rawDb: NodeSqliteDatabase,
  opts: {
    runId: string;
    mode: 'discover' | 'backfill' | 'daily' | 'retry' | 'recheck';
    status: 'running' | 'completed' | 'paused_quota' | 'paused_rate_limit' | 'failed';
    startedAt: number;
    finishedAt: number | null;
    discovered?: number;
    imported?: number;
    skipped?: number;
    errored?: number;
    rowsWritten?: number;
  }
): void {
  rawDb
    .prepare(
      `INSERT INTO hist_collection_runs (
        run_id, mode, started_at, finished_at, games_discovered,
        games_imported, games_skipped, games_errored, rows_written_actual, status
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      opts.runId,
      opts.mode,
      opts.startedAt,
      opts.finishedAt,
      opts.discovered ?? 0,
      opts.imported ?? 0,
      opts.skipped ?? 0,
      opts.errored ?? 0,
      opts.rowsWritten ?? 0,
      opts.status
    );
}

async function main(): Promise<void> {
  let passed = 0;
  async function runTest(name: string, fn: () => void | Promise<void>): Promise<void> {
    await fn();
    passed++;
    console.log(`PASS: ${name}`);
  }

  // Test 1: Database allowlist accepts ONLY leg-picker-history and hard-blocks live DB
  await runTest('database allowlist accepts history DB and rejects live/unknown/empty IDs', async () => {
    const { client, rawDb } = await createSqliteD1Client();
    try {
      const okReport = await runStage8CHistoryBaselineAudit(client, ALLOWED_HISTORY_DB_ID, {
        nowIso: () => '2026-12-31T00:00:00.000Z',
      });
      assert.equal(okReport.databaseId, ALLOWED_HISTORY_DB_ID);
      assert.equal(okReport.zeroWritesConfirmed, true);

      await assert.rejects(
        () => runStage8CHistoryBaselineAudit(client, BLOCKED_LIVE_DB_ID),
        (err: unknown) => err instanceof Stage8CAuditError && /BLOCKED|leg-picker-push/i.test(err.message)
      );
      await assert.rejects(() => runStage8CHistoryBaselineAudit(client, ''));
      await assert.rejects(() =>
        runStage8CHistoryBaselineAudit(client, '00000000-0000-0000-0000-000000000000')
      );
    } finally {
      rawDb.close();
    }
  });

  // Test 2: Read-only query enforcement on every exported SQL statement
  await runTest('all exported Stage 8C SQL queries pass strict SELECT-only guardrails', () => {
    const allSql = [
      AUDIT_SCHEMA_TABLES_SQL,
      AUDIT_QUEUE_COUNTS_SQL,
      AUDIT_QUEUE_UNIQUENESS_SQL,
      AUDIT_QUEUE_GLOBAL_UNIQUENESS_SQL,
      AUDIT_QUEUE_DUPLICATES_SQL,
      AUDIT_HIST_GAMES_COUNTS_SQL,
      AUDIT_HIST_GAMES_DUPLICATES_SQL,
      AUDIT_PLAYER_STATS_COUNTS_SQL,
      AUDIT_TEAM_STATS_COUNTS_SQL,
      AUDIT_QUEUE_WITHOUT_GAME_SUMMARY_SQL,
      AUDIT_IMPORTED_QUEUE_WITHOUT_GAME_SQL,
      AUDIT_GAMES_WITHOUT_QUEUE_SQL,
      AUDIT_QUEUE_GAME_MISMATCH_SQL,
      AUDIT_SKIPPED_NONFINAL_ROWS_SQL,
      AUDIT_ERROR_ROWS_SQL,
      AUDIT_POSTPONED_QUEUE_ROWS_SQL,
      AUDIT_RECENT_COLLECTION_RUNS_SQL,
      AUDIT_NON_TARGET_SEASON_COUNTS_SQL,
    ];
    for (let i = 0; i < allSql.length; i++) {
      assertReadOnlySelectSql(allSql[i], `sql_${i}`);
    }

    assert.throws(() => assertReadOnlySelectSql('INSERT INTO hist_games VALUES (1)', 'bad_insert'));
    assert.throws(() => assertReadOnlySelectSql('UPDATE hist_games SET completed = 1', 'bad_update'));
    assert.throws(() => assertReadOnlySelectSql('DELETE FROM hist_games', 'bad_delete'));
    assert.throws(() => assertReadOnlySelectSql('DROP TABLE hist_games', 'bad_drop'));
    assert.throws(() => assertReadOnlySelectSql('PRAGMA table_info(hist_games)', 'bad_pragma'));
    assert.throws(() => assertReadOnlySelectSql('SELECT 1; SELECT 2', 'bad_multi'));
  });

  // Test 3: Zero-write verification and schema identity fail-closed behavior
  await runTest('fails closed on non-zero rowsWritten, non-zero changes, invalid metrics, or missing tables', async () => {
    const writeViolationClient: D1Client = {
      async query(sql: string) {
        if (sql.includes('sqlite_master')) {
          return {
            rowsWritten: 0,
            changes: 0,
            results: [
              { name: 'hist_collection_runs' },
              { name: 'hist_game_queue' },
              { name: 'hist_games' },
              { name: 'hist_player_game_stats' },
              { name: 'hist_team_game_stats' },
            ],
          };
        }
        return { rowsWritten: 1, changes: 0, results: [] };
      },
    };
    await assert.rejects(
      () => runStage8CHistoryBaselineAudit(writeViolationClient, ALLOWED_HISTORY_DB_ID),
      /Read-only invariant violated/
    );

    const changeViolationClient: D1Client = {
      async query(sql: string) {
        if (sql.includes('sqlite_master')) {
          return {
            rowsWritten: 0,
            changes: 0,
            results: [
              { name: 'hist_collection_runs' },
              { name: 'hist_game_queue' },
              { name: 'hist_games' },
              { name: 'hist_player_game_stats' },
              { name: 'hist_team_game_stats' },
            ],
          };
        }
        return { rowsWritten: 0, changes: 1, results: [] };
      },
    };
    await assert.rejects(
      () => runStage8CHistoryBaselineAudit(changeViolationClient, ALLOWED_HISTORY_DB_ID),
      /Read-only invariant violated/
    );

    const missingMetricClient: D1Client = {
      async query() {
        return { rowsWritten: Number.NaN, changes: 0, results: [] };
      },
    };
    await assert.rejects(
      () => runStage8CHistoryBaselineAudit(missingMetricClient, ALLOWED_HISTORY_DB_ID),
      /Missing or invalid rowsWritten/
    );

    const missingTableClient: D1Client = {
      async query() {
        return { rowsWritten: 0, changes: 0, results: [{ name: 'hist_games' }] };
      },
    };
    await assert.rejects(
      () => runStage8CHistoryBaselineAudit(missingTableClient, ALLOWED_HISTORY_DB_ID),
      /missing required table/
    );
  });

  // Test 4: Full end-to-end SQLite audit covering grouping, mismatches, orphans, postponed, errors, and reconciliation
  await runTest('accurate season/type/state grouping, mismatch/orphan/postponed detection, and reconciliation', async () => {
    const { client, rawDb, queries } = await createSqliteD1Client();
    try {
      seedTeam(rawDb, '2', 'BOS', 'Boston Celtics');
      seedTeam(rawDb, '13', 'LAL', 'Los Angeles Lakers');
      seedPlayer(rawDb, '100', 'Player One');
      seedPlayer(rawDb, '101', 'Player Two');

      // 2021-22 (2022): 1 imported regular game + 1 playoff game without queue entry
      seedGame(rawDb, { eventId: '401360460', dateUtc: '2022-01-15T00:00:00Z', seasonYear: 2022, seasonType: 2 });
      seedTeamStats(rawDb, { eventId: '401360460', dateUtc: '2022-01-15T00:00:00Z', seasonYear: 2022, seasonType: 2 });
      seedPlayerStats(rawDb, { eventId: '401360460', playerId: '100', dateUtc: '2022-01-15T00:00:00Z', seasonYear: 2022, seasonType: 2 });
      seedQueue(rawDb, { eventId: '401360460', seasonYear: 2022, seasonType: 2, state: 'imported', scheduleStatus: 'STATUS_FINAL' });

      seedGame(rawDb, { eventId: '401442535', dateUtc: '2022-06-17T01:00:00Z', seasonYear: 2022, seasonType: 3, source: 'espn_summary' });
      seedTeamStats(rawDb, { eventId: '401442535', dateUtc: '2022-06-17T01:00:00Z', seasonYear: 2022, seasonType: 3 });
      seedPlayerStats(rawDb, { eventId: '401442535', playerId: '100', dateUtc: '2022-06-17T01:00:00Z', seasonYear: 2022, seasonType: 3 });
      seedPlayerStats(rawDb, { eventId: '401442535', playerId: '101', dateUtc: '2022-06-17T01:00:00Z', seasonYear: 2022, seasonType: 3 });

      // 2022-23 (2023): 1 play-in game imported, 1 imported queue row MISSING hist_games!
      seedGame(rawDb, { eventId: '401539672', dateUtc: '2023-04-12T02:00:00Z', seasonYear: 2023, seasonType: 5 });
      seedTeamStats(rawDb, { eventId: '401539672', dateUtc: '2023-04-12T02:00:00Z', seasonYear: 2023, seasonType: 5 });
      seedPlayerStats(rawDb, { eventId: '401539672', playerId: '100', dateUtc: '2023-04-12T02:00:00Z', seasonYear: 2023, seasonType: 5 });
      seedQueue(rawDb, { eventId: '401539672', seasonYear: 2023, seasonType: 5, state: 'imported', scheduleStatus: 'STATUS_FINAL' });
      seedQueue(rawDb, { eventId: '401599999', seasonYear: 2023, seasonType: 2, state: 'imported', scheduleStatus: 'STATUS_FINAL' });

      // 2024-25 (2025): pending, postponed skipped_nonfinal, non-postponed skipped_nonfinal, error, permanent_error, and metadata mismatch
      seedQueue(rawDb, { eventId: '401700001', seasonYear: 2025, seasonType: 2, state: 'pending', scheduleStatus: 'STATUS_FINAL' });
      seedQueue(rawDb, {
        eventId: '401705090',
        seasonYear: 2025,
        seasonType: 2,
        state: 'skipped_nonfinal',
        scheduleStatus: 'STATUS_POSTPONED',
        scheduledDateUtc: '2025-01-10T03:30:00Z',
        lastError: 'nonfinal_or_incomplete_metadata(STATUS_POSTPONED,completed=false)',
      });
      seedQueue(rawDb, {
        eventId: '401700002',
        seasonYear: 2025,
        seasonType: 2,
        state: 'skipped_nonfinal',
        scheduleStatus: 'STATUS_FINAL',
        lastError: 'preseason_excluded',
      });
      seedQueue(rawDb, {
        eventId: '401700003',
        seasonYear: 2025,
        seasonType: 2,
        state: 'error',
        attempts: 2,
        lastHttpStatus: 503,
        lastError: 'http_503',
        nextRetryAt: 1700003600000,
      });
      seedQueue(rawDb, {
        eventId: '401700004',
        seasonYear: 2025,
        seasonType: 3,
        state: 'permanent_error',
        attempts: 5,
        lastHttpStatus: 404,
        lastError: 'http_404',
      });
      // Queue says pending/season_type=2 but hist_games row exists with season_type=3
      seedGame(rawDb, { eventId: '401700005', dateUtc: '2025-04-20T00:00:00Z', seasonYear: 2025, seasonType: 3 });
      seedTeamStats(rawDb, { eventId: '401700005', dateUtc: '2025-04-20T00:00:00Z', seasonYear: 2025, seasonType: 3 });
      seedPlayerStats(rawDb, { eventId: '401700005', playerId: '100', dateUtc: '2025-04-20T00:00:00Z', seasonYear: 2025, seasonType: 3 });
      seedQueue(rawDb, { eventId: '401700005', seasonYear: 2025, seasonType: 2, state: 'pending', scheduleStatus: 'STATUS_FINAL' });

      // NULL season metadata queue row (must be flagged, not silently dropped)
      seedQueue(rawDb, { eventId: '401999999', seasonYear: null, seasonType: null, state: 'error', lastError: 'unknown_season' });

      // Out-of-scope current season 2026-27 (2027) — must stay out of baseline matrix!
      seedGame(rawDb, { eventId: '401900001', dateUtc: '2026-11-01T00:00:00Z', seasonYear: 2027, seasonType: 2 });
      seedQueue(rawDb, { eventId: '401900001', seasonYear: 2027, seasonType: 2, state: 'imported' });
      seedQueue(rawDb, { eventId: '401900002', seasonYear: 2027, seasonType: 2, state: 'pending' });

      // Collection runs (including one running row with finished_at = NULL and games_imported = 0)
      seedRun(rawDb, {
        runId: 'backfill_1',
        mode: 'backfill',
        status: 'paused_quota',
        startedAt: 1700000000000,
        finishedAt: 1700000600000,
        discovered: 250,
        imported: 200,
        skipped: 2,
        errored: 1,
        rowsWritten: 17000,
      });
      seedRun(rawDb, {
        runId: 'discover_2',
        mode: 'discover',
        status: 'running',
        startedAt: 1700001000000,
        finishedAt: null,
        discovered: 1326,
        imported: 0,
        rowsWritten: 2000,
      });

      const report = await runStage8CHistoryBaselineAudit(client, ALLOWED_HISTORY_DB_ID, {
        nowIso: () => '2026-12-31T02:00:00.000Z',
      });

      assert.equal(report.readOnlyVerified, true);
      assert.equal(report.zeroWritesConfirmed, true);
      assert.equal(report.totalRowsWrittenVerified, 0);
      assert.equal(report.totalChangesVerified, 0);
      assert.equal(report.queriesExecuted, queries.length);
      assert.equal(report.bySeasonAndType.length, 15); // 5 seasons x 3 season types

      // Season 2022 checks
      const r2022 = report.reconciliationBySeason.find((r) => r.seasonYear === 2022)!;
      assert.equal(r2022.discoveredBaselineEvents, 1334);
      assert.equal(r2022.histGamesTotal, 2);
      assert.equal(r2022.histGamesBySeasonType[2], 1);
      assert.equal(r2022.histGamesBySeasonType[3], 1);
      assert.equal(r2022.queueTotal, 1);
      assert.equal(r2022.gamesWithoutQueue, 1);
      assert.equal(r2022.distinctKnownEventsInDb, 2); // 1 queue + 1 game without queue
      assert.equal(r2022.discoveryMinusKnownEventsInDb, 1332);
      assert.equal(r2022.playerGameStatsRows, 3);
      assert.equal(r2022.teamGameStatsRows, 4);
      assert.ok(r2022.discrepancyFlags.includes('hist_game_without_queue_row'));
      assert.ok(r2022.discrepancyFlags.includes('imported_count_mismatch'));

      // Season 2023 checks
      const r2023 = report.reconciliationBySeason.find((r) => r.seasonYear === 2023)!;
      assert.equal(r2023.discoveredBaselineEvents, 1321);
      assert.equal(r2023.histGamesTotal, 1);
      assert.equal(r2023.histGamesBySeasonType[5], 1);
      assert.equal(r2023.queueCounts.imported, 2);
      assert.equal(r2023.importedQueueWithoutGame, 1);
      assert.ok(r2023.discrepancyFlags.includes('queue_imported_missing_hist_game'));

      // Season 2025 checks
      const r2025 = report.reconciliationBySeason.find((r) => r.seasonYear === 2025)!;
      assert.equal(r2025.discoveredBaselineEvents, 1326);
      assert.equal(r2025.queueCounts.pending, 2);
      assert.equal(r2025.queueCounts.skipped_nonfinal, 2);
      assert.equal(r2025.postponedQueueTotal, 1);
      assert.equal(r2025.postponedSkippedNonfinal, 1);
      assert.equal(r2025.skippedNonfinalNonPostponed, 1);
      assert.equal(r2025.queueCounts.error, 1);
      assert.equal(r2025.queueCounts.permanent_error, 1);
      assert.ok(r2025.discrepancyFlags.includes('queue_game_metadata_or_state_mismatch'));
      assert.ok(r2025.discrepancyFlags.includes('postponed_events_present'));
      assert.ok(r2025.discrepancyFlags.includes('error_events_present'));

      // Exact investigation IDs
      assert.deepEqual(
        report.investigations.skippedNonfinal.map((x) => x.eventId),
        ['401700002', '401705090']
      );
      assert.deepEqual(
        report.investigations.postponed.map((x) => x.eventId),
        ['401705090']
      );
      assert.deepEqual(
        report.investigations.errors.map((x) => x.eventId),
        ['401999999', '401700003']
      );
      assert.deepEqual(
        report.investigations.permanentErrors.map((x) => x.eventId),
        ['401700004']
      );
      assert.deepEqual(
        report.investigations.importedQueueWithoutGame.map((x) => x.eventId),
        ['401599999']
      );
      assert.deepEqual(
        report.investigations.gamesWithoutQueue.map((x) => x.eventId),
        ['401442535']
      );
      assert.equal(report.investigations.queueGameMismatches.length, 1);
      assert.equal(report.investigations.queueGameMismatches[0].eventId, '401700005');
      assert.ok(
        report.investigations.queueGameMismatches[0].mismatchKinds.includes('queue_state_not_imported')
      );
      assert.ok(
        report.investigations.queueGameMismatches[0].mismatchKinds.includes('season_type_mismatch')
      );

      // Out-of-scope season 2027 excluded from baseline matrix & reported separately
      assert.equal(report.bySeasonAndType.some((r) => r.seasonYear === 2027), false);
      assert.equal(report.uniqueness.queueScopedTotalRows, 10); // 9 scoped + 1 NULL
      assert.equal(report.uniqueness.queueGlobalTotalRows, 12); // +2 from 2027
      assert.equal(report.nonTargetSeasonCounts.length, 2);
      assert.equal(report.unscopedOrUnexpectedQueueRows.length, 1);

      // Recent collection runs diagnostics (newest first)
      assert.equal(report.recentCollectionRuns.length, 2);
      assert.equal(report.recentCollectionRuns[0].runId, 'discover_2');
      assert.equal(report.recentCollectionRuns[0].durationMs, null);
      assert.equal(report.recentCollectionRuns[0].rowsWrittenPerImportedGame, null);
      assert.equal(report.recentCollectionRuns[1].runId, 'backfill_1');
      assert.equal(report.recentCollectionRuns[1].durationMs, 600000);
      assert.equal(report.recentCollectionRuns[1].rowsWrittenPerImportedGame, 85);

      // Markdown report renders cleanly with zero-write confirmation & exact IDs
      const md = renderStage8CMarkdownReport(report);
      assert.ok(md.includes('Zero database rows written confirmed:** `true`'));
      assert.ok(md.includes('`401705090`'));
      assert.ok(md.includes('`401700003`'));
      assert.ok(md.includes('`401700004`'));
      assert.ok(md.includes('`401599999`'));
      assert.ok(md.includes('`401442535`'));
      assert.ok(md.includes('1334'));
      assert.ok(md.includes('1321'));
      assert.ok(md.includes('1326'));
    } finally {
      rawDb.close();
    }
  });

  // Test 5: Reconciliation handles duplicate detection results and DB exceeding discovery baseline
  await runTest('detects duplicate event IDs from query results and flags DB > discovery baseline', async () => {
    const stubClient: D1Client = {
      async query(sql: string) {
        if (sql.includes('sqlite_master')) {
          return {
            rowsWritten: 0,
            changes: 0,
            results: [
              { name: 'hist_collection_runs' },
              { name: 'hist_game_queue' },
              { name: 'hist_games' },
              { name: 'hist_player_game_stats' },
              { name: 'hist_team_game_stats' },
            ],
          };
        }
        if (sql === AUDIT_QUEUE_DUPLICATES_SQL) {
          return { rowsWritten: 0, changes: 0, results: [{ event_id: '401000001', row_count: 2 }] };
        }
        if (sql === AUDIT_HIST_GAMES_DUPLICATES_SQL) {
          return { rowsWritten: 0, changes: 0, results: [{ event_id: '401000002', row_count: 3 }] };
        }
        return { rowsWritten: 0, changes: 0, results: [] };
      },
    };
    const dupReport = await runStage8CHistoryBaselineAudit(stubClient, ALLOWED_HISTORY_DB_ID);
    assert.equal(dupReport.uniqueness.duplicateQueueEventIds.length, 1);
    assert.equal(dupReport.uniqueness.duplicateHistGameEventIds.length, 1);
    assert.ok(dupReport.inconsistencies.some((s) => s.includes('hist_game_queue')));
    assert.ok(dupReport.inconsistencies.some((s) => s.includes('hist_games')));

    const mockRow: SeasonTypeBaselineRow = {
      seasonYear: 2026,
      seasonLabel: '2025-26',
      seasonType: 2,
      seasonTypeLabel: 'Regular Season',
      queueCounts: { ...emptyQueueCounts(), imported: 1330 },
      queueOtherStateCount: 0,
      queueTotal: 1330,
      histGamesTotal: 1330,
      histGamesDistinctEventIds: 1330,
      histGamesCompleted: 1330,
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
    const rec = computeSeasonReconciliation({
      baseline: STAGE8C_DISCOVERY_BASELINES[4],
      seasonTypeRows: [mockRow],
      postponedRows: [],
      mismatchCount: 0,
    });
    assert.equal(rec.discoveryMinusKnownEventsInDb, -4);
    assert.ok(rec.discrepancyFlags.includes('db_exceeds_discovery_baseline'));
  });

  // Test 6: Empty database produces clean zero-filled baseline with all 5 discovery counts preserved
  await runTest('empty database produces zero-filled 5x3 matrix and preserves discovery baselines', async () => {
    const { client, rawDb } = await createSqliteD1Client();
    try {
      const report = await runStage8CHistoryBaselineAudit(client, ALLOWED_HISTORY_DB_ID, {
        nowIso: () => '2026-12-31T02:00:00.000Z',
      });
      assert.equal(report.totals.discoveredBaselineEvents, 1334 + 1321 + 1321 + 1326 + 1326);
      assert.equal(report.totals.histGamesTotal, 0);
      assert.equal(report.totals.queueTotal, 0);
      assert.equal(report.totals.distinctKnownEventsInDb, 0);
      assert.equal(report.totals.discoveryMinusKnownEventsInDb, 6628);
      assert.equal(report.bySeasonAndType.length, 15);
      assert.equal(report.inconsistencies.length, 0);
      assert.equal(report.recentCollectionRuns.length, 0);
      const md = renderStage8CMarkdownReport(report);
      assert.ok(md.includes('Zero database rows written confirmed:** `true`'));
    } finally {
      rawDb.close();
    }
  });

  // Test 7: Workflow enforces manual-only, read-only, hard-pinned HISTORY_DB, no live DB, no deploy
  await runTest('workflow YAML enforces manual-only read-only safety guardrails', () => {
    const yaml = fs.readFileSync(WORKFLOW_PATH, 'utf-8');
    assert.ok(/workflow_dispatch:/m.test(yaml));
    assert.ok(!/^\s*schedule:/m.test(yaml));
    assert.ok(!/^\s*push:/m.test(yaml));
    assert.ok(!/^\s*pull_request:/m.test(yaml));
    assert.ok(/confirm_target == 'HISTORY_DB'/.test(yaml));
    assert.ok(/contents:\s*read/.test(yaml));
    assert.ok(yaml.includes(ALLOWED_HISTORY_DB_ID));
    assert.ok(!yaml.includes(BLOCKED_LIVE_DB_ID));
    assert.ok(!/wrangler\s+deploy/i.test(yaml));
    assert.ok(/upload-artifact@v4/.test(yaml));
    assert.ok(/retention-days:\s*7/.test(yaml));
  });

  // Test 8: CLI refuses execution without --live flag (exit code 2)
  await runTest('CLI refuses to run without --live flag and exits 2', () => {
    let exitCode = 0;
    let stderr = '';
    try {
      execFileSync(process.execPath, ['node_modules/.bin/tsx', 'scripts/stage8c-history-baseline-audit.ts'], {
        encoding: 'utf-8',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (err: unknown) {
      const e = err as { status?: number; stderr?: string };
      exitCode = e.status ?? 0;
      stderr = e.stderr ?? '';
    }
    assert.equal(exitCode, 2);
    assert.ok(/--live flag not supplied/.test(stderr));
  });

  console.log(`\nStage 8C baseline audit tests passed: ${passed}/8`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
