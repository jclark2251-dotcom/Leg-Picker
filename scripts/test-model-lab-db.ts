import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import type {
  WorkerD1Database,
  WorkerD1PreparedStatement,
  WorkerD1Result,
  WorkerEnv,
} from '../worker/types';
import {
  HISTORICAL_PLAYER_GAMES_COUNT_SQL,
  HISTORICAL_PLAYER_GAMES_PAGE_SQL,
  HISTORICAL_TEAM_GAMES_COUNT_SQL,
  HISTORICAL_TEAM_GAMES_PAGE_SQL,
  ModelLabDataLimitError,
  evaluateHistoricalModelsFromDb,
  fetchHistoricalPlayerGamesReadOnly,
  fetchHistoricalTeamGamesReadOnly,
  handleModelLabApiRequest,
  mapHistoricalRowToInput,
} from '../worker/modelLab';
import { evaluateModels } from '../src/lib/modelPerformanceLab';
import { EXPECTED_MINUTES_MODEL_IDS } from '../src/lib/modelLabExpectedMinutes';
import { OPPONENT_DEFENSE_MODEL_IDS } from '../src/lib/modelLabOpponentDefense';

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

const WRITE_SQL_RE = /\b(INSERT|UPDATE|DELETE|REPLACE|CREATE|ALTER|DROP|TRUNCATE|VACUUM|ATTACH|DETACH|PRAGMA)\b/i;

async function createRealSchemaReadOnlyHistoryD1(): Promise<{
  db: WorkerD1Database;
  rawDb: NodeSqliteDatabase;
  queriesExecuted: string[];
}> {
  const mod = (await import('node:sqlite' as string)) as {
    DatabaseSync: new (dbPath: string) => NodeSqliteDatabase;
  };
  const rawDb = new mod.DatabaseSync(':memory:');
  rawDb.exec(SCHEMA_SQL);

  // Seed two teams so CHECK constraints & logical refs match real data.
  rawDb
    .prepare(
      `INSERT INTO hist_teams (team_id, abbr, display_name, slug, updated_at) VALUES (?, ?, ?, ?, ?)`
    )
    .run('13', 'LAL', 'Los Angeles Lakers', 'los-angeles-lakers', 1700000000000);
  rawDb
    .prepare(
      `INSERT INTO hist_teams (team_id, abbr, display_name, slug, updated_at) VALUES (?, ?, ?, ?, ?)`
    )
    .run('2', 'BOS', 'Boston Celtics', 'boston-celtics', 1700000000000);

  const queriesExecuted: string[] = [];

  const assertReadOnlySelect = (sql: string) => {
    const trimmed = sql.trim();
    assert.ok(
      /^SELECT\b/i.test(trimmed),
      `READ-ONLY VIOLATION: query must start with SELECT, got: ${trimmed}`
    );
    assert.ok(
      !WRITE_SQL_RE.test(trimmed),
      `READ-ONLY VIOLATION: forbidden SQL keyword detected in: ${trimmed}`
    );
  };

  const makePrepared = (
    query: string,
    bindings: unknown[]
  ): WorkerD1PreparedStatement => ({
    bind(...values: unknown[]) {
      return makePrepared(query, values);
    },
    async first<T = Record<string, unknown>>() {
      assertReadOnlySelect(query);
      queriesExecuted.push(query);
      const rows = rawDb.prepare(query).all(...bindings) as T[];
      return rows[0] ?? null;
    },
    async run<T = Record<string, unknown>>() {
      throw new Error(`READ-ONLY VIOLATION: Model Lab must never call D1 run(): ${query}`);
    },
    async all<T = Record<string, unknown>>() {
      assertReadOnlySelect(query);
      queriesExecuted.push(query);
      const rows = rawDb.prepare(query).all(...bindings) as T[];
      return { results: rows, success: true };
    },
  });

  const db: WorkerD1Database = {
    prepare(query: string) {
      return makePrepared(query, []);
    },
    async batch<T = Record<string, unknown>>(
      statements: WorkerD1PreparedStatement[]
    ): Promise<Array<WorkerD1Result<T>>> {
      const out: Array<WorkerD1Result<T>> = [];
      for (const stmt of statements) {
        out.push(await stmt.all<T>());
      }
      return out;
    },
  };

  return { db, rawDb, queriesExecuted };
}

function createFailIfCalledLiveDb(): WorkerD1Database {
  return {
    prepare() {
      throw new Error('SECURITY VIOLATION: live DB (leg-picker-push) must NEVER be queried by Model Lab');
    },
    async batch() {
      throw new Error('SECURITY VIOLATION: live DB (leg-picker-push) must NEVER be batched by Model Lab');
    },
  };
}

function seedPlayer(rawDb: NodeSqliteDatabase, playerId: string, fullName: string): void {
  rawDb
    .prepare(
      `INSERT INTO hist_players (player_id, full_name, position, last_team_id, last_game_date, updated_at)
       VALUES (?, ?, 'F', '13', '2025-01-20T00:00:00Z', 1700000000000)`
    )
    .run(playerId, fullName);
}

function seedGame(
  rawDb: NodeSqliteDatabase,
  opts: {
    eventId: string;
    dateUtc: string;
    seasonYear?: number;
    seasonType?: 2 | 3 | 5;
    completed?: 0 | 1;
    statusName?: string;
    statusState?: string;
  }
): void {
  const completed = opts.completed ?? 1;
  const statusName = opts.statusName ?? (completed === 1 ? 'STATUS_FINAL' : 'STATUS_IN_PROGRESS');
  const statusState = opts.statusState ?? (completed === 1 ? 'post' : 'in');
  rawDb
    .prepare(
      `INSERT INTO hist_games (
        event_id, game_date_utc, game_day_us, season_year, season_type,
        home_team_id, away_team_id, home_score, away_score, margin, winner_team_id,
        status_name, status_state, completed, collected_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, '13', '2', 110, 102, 8, '13', ?, ?, ?, 1700000000000, 1700000000000)`
    )
    .run(
      opts.eventId,
      opts.dateUtc,
      opts.dateUtc.slice(0, 10),
      opts.seasonYear ?? 2025,
      opts.seasonType ?? 2,
      statusName,
      statusState,
      completed
    );
}

function seedPlayerStat(
  rawDb: NodeSqliteDatabase,
  opts: {
    eventId: string;
    playerId: string;
    dateUtc: string;
    seasonYear?: number;
    seasonType?: 2 | 3 | 5;
    playerStatus?: 'played' | 'dnp' | 'unknown';
    didNotPlay?: 0 | 1 | null;
    statsComplete?: 0 | 1;
    valuesComplete?: 0 | 1;
    missingRequiredFields?: string;
    min?: number | null;
    pts?: number | null;
    rawReason?: string | null;
    isHome?: 0 | 1;
  }
): void {
  const status = opts.playerStatus ?? 'played';
  const didNotPlay =
    opts.didNotPlay !== undefined
      ? opts.didNotPlay
      : status === 'dnp'
        ? 1
        : status === 'played'
          ? 0
          : null;
  const statsComplete = opts.statsComplete ?? (status === 'played' ? 1 : 0);
  const valuesComplete = opts.valuesComplete ?? (status === 'played' ? 1 : 0);
  const missingReq = opts.missingRequiredFields ?? (statsComplete === 1 && valuesComplete === 0 ? '["pts"]' : '[]');
  const minVal = status === 'dnp' ? null : opts.min !== undefined ? opts.min : 30;
  const ptsVal = status === 'dnp' ? null : opts.pts !== undefined ? opts.pts : 20;
  const rawReason = status === 'played' ? null : opts.rawReason ?? (status === 'dnp' ? 'Coach decision' : 'Unknown');

  rawDb
    .prepare(
      `INSERT INTO hist_player_game_stats (
        event_id, player_id, team_id, opp_team_id, is_home,
        game_date_utc, season_year, season_type,
        player_status, did_not_play, starter, ejected, raw_reason,
        stats_complete, values_complete, missing_required_fields, missing_optional_fields,
        min, pts, collected_at, updated_at
      ) VALUES (?, ?, '13', '2', ?, ?, ?, ?, ?, ?, 1, 0, ?, ?, ?, ?, '[]', ?, ?, 1700000000000, 1700000000000)`
    )
    .run(
      opts.eventId,
      opts.playerId,
      opts.isHome ?? 1,
      opts.dateUtc,
      opts.seasonYear ?? 2025,
      opts.seasonType ?? 2,
      status,
      didNotPlay,
      rawReason,
      statsComplete,
      valuesComplete,
      missingReq,
      minVal,
      ptsVal
    );
}

let passed = 0;
async function runTest(name: string, fn: () => Promise<void> | void): Promise<void> {
  await fn();
  passed++;
  console.log(`PASS: ${name}`);
}

async function main(): Promise<void> {
  // 1. Static SQL read-only verification
  await runTest('SQL query constants are strictly parameterized SELECT queries', () => {
    for (const sql of [
      HISTORICAL_PLAYER_GAMES_COUNT_SQL,
      HISTORICAL_PLAYER_GAMES_PAGE_SQL,
      HISTORICAL_TEAM_GAMES_COUNT_SQL,
      HISTORICAL_TEAM_GAMES_PAGE_SQL,
    ]) {
      assert.ok(/^SELECT\b/i.test(sql.trim()));
      assert.ok(!WRITE_SQL_RE.test(sql));
      assert.ok(sql.includes('?1'));
    }
    assert.ok(HISTORICAL_PLAYER_GAMES_PAGE_SQL.includes('hist_player_game_stats'));
    assert.ok(HISTORICAL_PLAYER_GAMES_PAGE_SQL.includes('hist_games'));
    assert.ok(HISTORICAL_PLAYER_GAMES_PAGE_SQL.includes('hist_players'));
    assert.ok(HISTORICAL_TEAM_GAMES_PAGE_SQL.includes('hist_games'));
  });

  // 2. Historical row mapping (strict null preservation, no zero coercion)
  await runTest('mapHistoricalRowToInput preserves nulls, statuses, and never coerces missing stats to zero', () => {
    const playedMissingPts = mapHistoricalRowToInput({
      player_id: '1966',
      player_name: 'Example Star',
      event_id: '401001',
      game_date_utc: '2025-01-10T01:00:00Z',
      game_date: '2025-01-09',
      season_year: 2025,
      season_type: 2,
      team_id: '13',
      opp_team_id: '2',
      is_home: 1,
      game_completed: 1,
      player_status: 'played',
      did_not_play: 0,
      stats_complete: 1,
      values_complete: 0,
      min: 32.5,
      pts: null,
    });
    assert.equal(playedMissingPts.pts, null);
    assert.equal(playedMissingPts.min, 32.5);
    assert.equal(playedMissingPts.valuesComplete, false);
    assert.equal(playedMissingPts.statsComplete, true);
    assert.equal(playedMissingPts.gameCompleted, true);
    assert.equal(playedMissingPts.isHome, true);

    const dnpRow = mapHistoricalRowToInput({
      player_id: '1966',
      player_name: 'Example Star',
      event_id: '401002',
      game_date_utc: '2025-01-12T01:00:00Z',
      season_year: 2025,
      season_type: 2,
      player_status: 'dnp',
      did_not_play: 1,
      stats_complete: 0,
      values_complete: 0,
      min: null,
      pts: '',
    });
    assert.equal(dnpRow.playerStatus, 'dnp');
    assert.equal(dnpRow.didNotPlay, true);
    assert.equal(dnpRow.pts, null);
    assert.equal(dnpRow.min, null);

    const unknownRow = mapHistoricalRowToInput({
      player_id: '1966',
      event_id: '401003',
      game_date_utc: '2025-01-14T01:00:00Z',
      season_year: null,
      season_type: 99,
      player_status: 'weird',
      game_completed: null,
      stats_complete: null,
      values_complete: null,
      min: null,
      pts: null,
    });
    assert.equal(unknownRow.playerStatus, 'unknown');
    assert.equal(unknownRow.seasonType, null);
    assert.ok(Number.isNaN(unknownRow.seasonYear));
    assert.equal(unknownRow.gameCompleted, null);
    assert.equal(unknownRow.statsComplete, null);
    assert.equal(unknownRow.valuesComplete, null);
  });

  // 3. Real schema integration: completed vs incomplete, DNP, unknown, missing pts, legitimate 0 pts, parity with Stage 1
  await runTest('filters incomplete games, DNP, unknown, and missing stats while keeping valid 0-pt game and matching Stage 1 output', async () => {
    const { db, rawDb, queriesExecuted } = await createRealSchemaReadOnlyHistoryD1();
    try {
      seedPlayer(rawDb, '101', 'Player One');

      // 6 valid completed played games (pts: 10, 12, 14, 16, 18, 20)
      // Deliberately assign event_ids OUT of chronological order to prove Stage 1 sorts by game_date_utc!
      const validSpec = [
        { eventId: '5006', dateUtc: '2025-01-01T00:00:00Z', pts: 10, min: 28 },
        { eventId: '5002', dateUtc: '2025-01-02T00:00:00Z', pts: 12, min: 29 },
        { eventId: '5005', dateUtc: '2025-01-03T00:00:00Z', pts: 14, min: 30 },
        { eventId: '5001', dateUtc: '2025-01-04T00:00:00Z', pts: 16, min: 31 },
        { eventId: '5004', dateUtc: '2025-01-05T00:00:00Z', pts: 18, min: 32 },
        { eventId: '5003', dateUtc: '2025-01-06T00:00:00Z', pts: 20, min: 33 },
      ];
      for (const g of validSpec) {
        seedGame(rawDb, { eventId: g.eventId, dateUtc: g.dateUtc, seasonYear: 2025, seasonType: 2, completed: 1 });
        seedPlayerStat(rawDb, { eventId: g.eventId, playerId: '101', dateUtc: g.dateUtc, pts: g.pts, min: g.min });
      }

      // Valid 0-point game (played 12 mins) -> must be eligible
      seedGame(rawDb, { eventId: '5007', dateUtc: '2025-01-07T00:00:00Z', seasonYear: 2025, seasonType: 2, completed: 1 });
      seedPlayerStat(rawDb, { eventId: '5007', playerId: '101', dateUtc: '2025-01-07T00:00:00Z', pts: 0, min: 12 });

      // Incomplete game (completed = 0) -> excluded as game_not_completed
      seedGame(rawDb, { eventId: '5008', dateUtc: '2025-01-08T00:00:00Z', seasonYear: 2025, seasonType: 2, completed: 0 });
      seedPlayerStat(rawDb, { eventId: '5008', playerId: '101', dateUtc: '2025-01-08T00:00:00Z', pts: 99, min: 30 });

      // DNP game -> excluded as player_dnp
      seedGame(rawDb, { eventId: '5009', dateUtc: '2025-01-09T00:00:00Z', seasonYear: 2025, seasonType: 2, completed: 1 });
      seedPlayerStat(rawDb, { eventId: '5009', playerId: '101', dateUtc: '2025-01-09T00:00:00Z', playerStatus: 'dnp' });

      // Unknown player status -> excluded as player_status_unknown
      seedGame(rawDb, { eventId: '5010', dateUtc: '2025-01-10T00:00:00Z', seasonYear: 2025, seasonType: 2, completed: 1 });
      seedPlayerStat(rawDb, {
        eventId: '5010',
        playerId: '101',
        dateUtc: '2025-01-10T00:00:00Z',
        playerStatus: 'unknown',
        statsComplete: 0,
        valuesComplete: 0,
        min: null,
        pts: null,
      });

      // Played row with missing pts (values_complete = 0, stats_complete = 1) -> excluded as incomplete_stats
      seedGame(rawDb, { eventId: '5011', dateUtc: '2025-01-11T00:00:00Z', seasonYear: 2025, seasonType: 2, completed: 1 });
      seedPlayerStat(rawDb, {
        eventId: '5011',
        playerId: '101',
        dateUtc: '2025-01-11T00:00:00Z',
        playerStatus: 'played',
        statsComplete: 1,
        valuesComplete: 0,
        pts: null,
        min: 25,
      });

      // Missing hist_games row (LEFT JOIN yields game_completed = null) -> excluded as game_not_completed
      seedPlayerStat(rawDb, {
        eventId: '5012',
        playerId: '101',
        dateUtc: '2025-01-12T00:00:00Z',
        pts: 30,
        min: 30,
      });

      // Fetch directly with small pageSize=3 to exercise keyset pagination simultaneously!
      const fetched = await fetchHistoricalPlayerGamesReadOnly(db, { pageSize: 3 });
      assert.equal(fetched.matchingRecords, 12);
      assert.equal(fetched.retrievedRecords, 12);
      assert.equal(fetched.pagesFetched, 5); // 4 full pages of 3 + 1 final empty page confirming end-of-dataset

      const evaluation = await evaluateHistoricalModelsFromDb(db, {
        minPriorGames: 5,
        pageSize: 3,
        includeRawPredictions: true,
      });

      assert.equal(evaluation.dataVolume.retrievedRecords, 12);
      assert.equal(evaluation.dataVolume.eligibleRecords, 7); // 6 valid + 1 legitimate 0-pt game
      assert.equal(evaluation.dataVolume.excludedRecords, 5);
      assert.equal(evaluation.dataVolume.exclusionCounts.game_not_completed, 2);
      assert.equal(evaluation.dataVolume.exclusionCounts.player_dnp, 1);
      assert.equal(evaluation.dataVolume.exclusionCounts.player_status_unknown, 1);
      assert.equal(evaluation.dataVolume.exclusionCounts.incomplete_stats, 1);
      assert.equal(evaluation.bySeasonType.playoffs, null);
      assert.equal(evaluation.bySeasonType.playIn, null);

      const reg = evaluation.bySeasonType.regular!;
      assert.ok(reg);
      assert.equal(reg.summary.commonTargetGamesCount, 2); // Game 6 (5003, actual 20) and Game 7 (5007, actual 0)

      // Exact parity check against direct Stage 1 evaluateModels() call
      const directStage1 = evaluateModels(fetched.records, undefined, { minPriorGames: 5 });
      const seasonAvgFromDb = reg.models.find((m) => m.modelId === 'season_average')!;
      const seasonAvgDirect = directStage1.models.find((m) => m.modelId === 'season_average')!;
      assert.equal(seasonAvgFromDb.commonSample.mae, seasonAvgDirect.commonSample.mae);
      assert.equal(seasonAvgFromDb.commonSample.meanBias, seasonAvgDirect.commonSample.meanBias);

      // Verify chronological prediction for Game 6 (5003): prior=[10,12,14,16,18] => mean=14
      const preds = reg.commonPredictionsByModel!.season_average;
      const g6 = preds.find((p) => p.eventId === '5003')!;
      assert.equal(g6.predictedPoints, 14);
      assert.equal(g6.actualPoints, 20);
      // Game 7 (5007): prior=[10,12,14,16,18,20] => mean=15, actual=0
      const g7 = preds.find((p) => p.eventId === '5007')!;
      assert.equal(g7.predictedPoints, 15);
      assert.equal(g7.actualPoints, 0);

      assert.ok(queriesExecuted.length > 0);
    } finally {
      rawDb.close();
    }
  });

  // 4. Season-type separation (Regular 2, Playoffs 3, Play-In 5 NEVER mixed)
  await runTest('keeps Regular Season (2), Playoffs (3), and Play-In (5) strictly separate with no cross-type leakage', async () => {
    const { db, rawDb } = await createRealSchemaReadOnlyHistoryD1();
    try {
      seedPlayer(rawDb, '202', 'Playoff Star');

      // 6 regular season games (season_type = 2), pts = 10..10
      for (let i = 1; i <= 6; i++) {
        const eid = `60${i}`;
        const dateUtc = `2025-02-0${i}T00:00:00Z`;
        seedGame(rawDb, { eventId: eid, dateUtc, seasonYear: 2025, seasonType: 2, completed: 1 });
        seedPlayerStat(rawDb, { eventId: eid, playerId: '202', dateUtc, seasonYear: 2025, seasonType: 2, pts: 10 });
      }
      // 6 playoff games (season_type = 3), pts = 30..30
      for (let i = 1; i <= 6; i++) {
        const eid = `70${i}`;
        const dateUtc = `2025-04-0${i}T00:00:00Z`;
        seedGame(rawDb, { eventId: eid, dateUtc, seasonYear: 2025, seasonType: 3, completed: 1 });
        seedPlayerStat(rawDb, { eventId: eid, playerId: '202', dateUtc, seasonYear: 2025, seasonType: 3, pts: 30 });
      }
      // 2 play-in games (season_type = 5), insufficient for minPriorGames = 5
      for (let i = 1; i <= 2; i++) {
        const eid = `80${i}`;
        const dateUtc = `2025-04-1${i}T00:00:00Z`;
        seedGame(rawDb, { eventId: eid, dateUtc, seasonYear: 2025, seasonType: 5, completed: 1 });
        seedPlayerStat(rawDb, { eventId: eid, playerId: '202', dateUtc, seasonYear: 2025, seasonType: 5, pts: 25 });
      }

      const evaluation = await evaluateHistoricalModelsFromDb(db, {
        minPriorGames: 5,
        includeRawPredictions: true,
      });

      assert.equal(evaluation.dataVolume.retrievedRecords, 14);
      // Regular Season predicts 10 (NOT polluted by playoffs 30 or play-in 25)
      const regPred = evaluation.bySeasonType.regular!.commonPredictionsByModel!.season_average;
      assert.equal(regPred.length, 1);
      assert.equal(regPred[0].predictedPoints, 10);

      // Playoffs predicts 30 (NOT polluted by regular season 10)
      const poPred = evaluation.bySeasonType.playoffs!.commonPredictionsByModel!.season_average;
      assert.equal(poPred.length, 1);
      assert.equal(poPred[0].predictedPoints, 30);

      // Play-In is evaluated separately and has 0 evaluable targets (only 2 games < 5)
      assert.ok(evaluation.bySeasonType.playIn);
      assert.equal(evaluation.bySeasonType.playIn!.retrievedRecords, 2);
      assert.equal(evaluation.bySeasonType.playIn!.summary.commonTargetGamesCount, 0);

      // Filter to seasonType=3 only
      const filtered = await evaluateHistoricalModelsFromDb(db, {
        seasonType: 3,
        minPriorGames: 5,
      });
      assert.equal(filtered.dataVolume.retrievedRecords, 6);
      assert.equal(filtered.bySeasonType.regular, null);
      assert.equal(filtered.bySeasonType.playIn, null);
      assert.ok(filtered.bySeasonType.playoffs);
    } finally {
      rawDb.close();
    }
  });

  // 5. Empty historical database
  await runTest('handles empty historical database cleanly', async () => {
    const { db, rawDb } = await createRealSchemaReadOnlyHistoryD1();
    try {
      const evaluation = await evaluateHistoricalModelsFromDb(db);
      assert.equal(evaluation.dataVolume.matchingRecords, 0);
      assert.equal(evaluation.dataVolume.retrievedRecords, 0);
      assert.equal(evaluation.dataVolume.eligibleRecords, 0);
      assert.equal(evaluation.dataVolume.excludedRecords, 0);
      assert.equal(evaluation.dataVolume.pagesFetched, 0);
      assert.equal(evaluation.dataVolume.completeDataset, true);
      assert.equal(evaluation.bySeasonType.regular, null);
      assert.equal(evaluation.bySeasonType.playoffs, null);
      assert.equal(evaluation.bySeasonType.playIn, null);
    } finally {
      rawDb.close();
    }
  });

  // 6. Dataset exceeding safe processing limit (pre-flight COUNT + mid-pagination growth + pagination cap + stuck cursor)
  await runTest('refuses to truncate datasets exceeding safe processing limits and guards runaway cursors', async () => {
    const { db, rawDb } = await createRealSchemaReadOnlyHistoryD1();
    try {
      seedPlayer(rawDb, '303', 'Volume Player');
      for (let i = 1; i <= 6; i++) {
        const eid = `900${i}`;
        const dateUtc = `2025-03-0${i}T00:00:00Z`;
        seedGame(rawDb, { eventId: eid, dateUtc, seasonYear: 2025, seasonType: 2, completed: 1 });
        seedPlayerStat(rawDb, { eventId: eid, playerId: '303', dateUtc, pts: 15 });
      }

      // Pre-flight COUNT(*) exceeds maxRecords=4
      await assert.rejects(
        () => fetchHistoricalPlayerGamesReadOnly(db, { maxRecords: 4, pageSize: 2 }),
        (err: unknown) => {
          assert.ok(err instanceof ModelLabDataLimitError);
          assert.equal(err.code, 'dataset_limit_exceeded');
          assert.equal(err.matchingRecords, 6);
          assert.equal(err.maxRecords, 4);
          return true;
        }
      );

      // Pagination cap hit (6 rows, pageSize=2, maxPages=2 -> cannot complete safely)
      await assert.rejects(
        () => fetchHistoricalPlayerGamesReadOnly(db, { maxRecords: 100, pageSize: 2, maxPages: 2 }),
        (err: unknown) => {
          assert.ok(err instanceof ModelLabDataLimitError);
          assert.equal(err.code, 'pagination_limit_exceeded');
          return true;
        }
      );
    } finally {
      rawDb.close();
    }

    // Stuck cursor guard
    const stuckDb: WorkerD1Database = {
      prepare(query: string) {
        const stmt: WorkerD1PreparedStatement = {
          bind() {
            return stmt;
          },
          async first<T>() {
            if (query.includes('COUNT(*)')) return { total_rows: 10 } as T;
            return null;
          },
          async run() {
            throw new Error('Write forbidden');
          },
          async all<T>() {
            return {
              results: [
                { event_id: '100', player_id: '1', game_date_utc: '2025-01-01T00:00:00Z', season_year: 2025, season_type: 2, player_status: 'played', stats_complete: 1, values_complete: 1, game_completed: 1, min: 30, pts: 20 },
                { event_id: '100', player_id: '1', game_date_utc: '2025-01-01T00:00:00Z', season_year: 2025, season_type: 2, player_status: 'played', stats_complete: 1, values_complete: 1, game_completed: 1, min: 30, pts: 20 },
              ] as T[],
              success: true,
            };
          },
        };
        return stmt;
      },
      async batch() {
        throw new Error('Unused');
      },
    };
    await assert.rejects(
      () => fetchHistoricalPlayerGamesReadOnly(stuckDb, { maxRecords: 10, pageSize: 2 }),
      (err: unknown) => {
        assert.ok(err instanceof ModelLabDataLimitError);
        assert.equal(err.code, 'cursor_did_not_advance');
        return true;
      }
    );

    // Mid-pagination growth guard (COUNT reports 2, page actually yields 3 > maxRecords=2)
    const growingDb: WorkerD1Database = {
      prepare(query: string) {
        const stmt: WorkerD1PreparedStatement = {
          bind() {
            return stmt;
          },
          async first<T>() {
            if (query.includes('COUNT(*)')) return { total_rows: 2 } as T;
            return null;
          },
          async run() {
            throw new Error('Write forbidden');
          },
          async all<T>() {
            return {
              results: [1, 2, 3].map((i) => ({
                event_id: `99${i}`,
                player_id: '1',
                game_date_utc: `2025-01-0${i}T00:00:00Z`,
                season_year: 2025,
                season_type: 2,
                player_status: 'played',
                stats_complete: 1,
                values_complete: 1,
                game_completed: 1,
                min: 30,
                pts: 20,
              })) as T[],
              success: true,
            };
          },
        };
        return stmt;
      },
      async batch() {
        throw new Error('Unused');
      },
    };
    await assert.rejects(
      () => fetchHistoricalPlayerGamesReadOnly(growingDb, { maxRecords: 2, pageSize: 5 }),
      (err: unknown) => {
        assert.ok(err instanceof ModelLabDataLimitError);
        assert.equal(err.code, 'dataset_limit_exceeded');
        assert.equal(err.retrievedRecords, 3);
        return true;
      }
    );
  });

  // 7. No future-data leakage check through D1 loader
  await runTest('appending future games to HISTORY_DB never changes earlier model predictions', async () => {
    const { db, rawDb } = await createRealSchemaReadOnlyHistoryD1();
    try {
      seedPlayer(rawDb, '404', 'Causal Player');
      for (let i = 1; i <= 7; i++) {
        const eid = `1000${i}`;
        const dateUtc = `2025-01-${String(i).padStart(2, '0')}T00:00:00Z`;
        seedGame(rawDb, { eventId: eid, dateUtc, seasonYear: 2025, seasonType: 2, completed: 1 });
        seedPlayerStat(rawDb, { eventId: eid, playerId: '404', dateUtc, pts: 10 + i * 2 });
      }
      const before = await evaluateHistoricalModelsFromDb(db, {
        minPriorGames: 5,
        includeRawPredictions: true,
      });

      // Add extreme future game
      seedGame(rawDb, { eventId: '10009', dateUtc: '2025-02-01T00:00:00Z', seasonYear: 2025, seasonType: 2, completed: 1 });
      seedPlayerStat(rawDb, { eventId: '10009', playerId: '404', dateUtc: '2025-02-01T00:00:00Z', pts: 120 });

      const after = await evaluateHistoricalModelsFromDb(db, {
        minPriorGames: 5,
        includeRawPredictions: true,
      });

      for (const modelId of [
        'season_average',
        'weighted_average',
        'claude_experimental',
        ...EXPECTED_MINUTES_MODEL_IDS,
      ]) {
        const bPreds = before.bySeasonType.regular!.commonPredictionsByModel![modelId];
        const aPreds = after
          .bySeasonType.regular!.commonPredictionsByModel![modelId]
          .filter((p) => p.eventId !== '10009');
        assert.equal(bPreds.length, aPreds.length);
        for (let i = 0; i < bPreds.length; i++) {
          assert.equal(aPreds[i].predictedPoints, bPreds[i].predictedPoints);
        }
      }
    } finally {
      rawDb.close();
    }
  });

  // 8. HTTP handler: auth, method, param validation, 503, 422 limit, live DB untouched, no sensitive user info
  await runTest('HTTP handler enforces auth, read-only method, query validation, limits, and never touches live DB', async () => {
    const { db, rawDb } = await createRealSchemaReadOnlyHistoryD1();
    try {
      seedPlayer(rawDb, '505', 'API Test Player');
      for (let i = 1; i <= 6; i++) {
        const eid = `2000${i}`;
        const dateUtc = `2025-01-0${i}T00:00:00Z`;
        seedGame(rawDb, { eventId: eid, dateUtc, seasonYear: 2025, seasonType: 2, completed: 1 });
        seedPlayerStat(rawDb, { eventId: eid, playerId: '505', dateUtc, pts: 15 + i });
      }

      const env: WorkerEnv = {
        ASSETS: { async fetch() { return new Response('assets'); } },
        DB: createFailIfCalledLiveDb(),
        HISTORY_DB: db,
        FIREBASE_PROJECT_ID: 'yodeling-spark-p8kj5',
      };

      const verifiedDeps = {
        verifyIdToken: async () => ({
          uid: 'user-secret-uid-123',
          email: 'private-user@example.com',
          emailVerified: true,
          expMs: Date.now() + 60000,
        }),
      };

      // Non-GET rejected
      const postRes = await handleModelLabApiRequest(
        new Request('https://example.com/api/model-lab/evaluation', { method: 'POST' }),
        env,
        verifiedDeps
      );
      assert.equal(postRes?.status, 405);
      assert.equal(postRes?.headers.get('Allow'), 'GET');

      // Missing bearer token -> 401
      const noAuthRes = await handleModelLabApiRequest(
        new Request('https://example.com/api/model-lab/evaluation'),
        env,
        verifiedDeps
      );
      assert.equal(noAuthRes?.status, 401);

      // Invalid token -> 401
      const badAuthRes = await handleModelLabApiRequest(
        new Request('https://example.com/api/model-lab/evaluation', {
          headers: { Authorization: 'Bearer bad-token' },
        }),
        env,
        {
          verifyIdToken: async () => {
            throw new Error('Invalid token');
          },
        }
      );
      assert.equal(badAuthRes?.status, 401);

      // Unverified email -> 403
      const unverifiedRes = await handleModelLabApiRequest(
        new Request('https://example.com/api/model-lab/evaluation', {
          headers: { Authorization: 'Bearer valid-token' },
        }),
        env,
        {
          verifyIdToken: async () => ({
            uid: 'u1',
            email: 'u1@example.com',
            emailVerified: false,
            expMs: Date.now() + 60000,
          }),
        }
      );
      assert.equal(unverifiedRes?.status, 403);

      // Invalid query params -> 400
      const badQueryRes = await handleModelLabApiRequest(
        new Request('https://example.com/api/model-lab/evaluation?seasonType=99', {
          headers: { Authorization: 'Bearer valid-token' },
        }),
        env,
        verifiedDeps
      );
      assert.equal(badQueryRes?.status, 400);

      // Missing HISTORY_DB -> 503
      const missingDbRes = await handleModelLabApiRequest(
        new Request('https://example.com/api/model-lab/evaluation', {
          headers: { Authorization: 'Bearer valid-token' },
        }),
        { ...env, HISTORY_DB: undefined },
        verifiedDeps
      );
      assert.equal(missingDbRes?.status, 503);

      // Exceeds maxRecords -> 422 incomplete-data error
      const limitRes = await handleModelLabApiRequest(
        new Request('https://example.com/api/model-lab/evaluation', {
          headers: { Authorization: 'Bearer valid-token' },
        }),
        env,
        { ...verifiedDeps, maxRecords: 3 }
      );
      assert.equal(limitRes?.status, 422);
      const limitBody = (await limitRes!.json()) as { code: string; completeDataset: boolean };
      assert.equal(limitBody.code, 'dataset_limit_exceeded');
      assert.equal(limitBody.completeDataset, false);

      // Valid GET -> 200, security headers, no wildcard CORS, no sensitive user info, no raw predictions bloat
      const okRes = await handleModelLabApiRequest(
        new Request('https://example.com/api/model-lab/evaluation?seasonYear=2025&minPriorGames=5', {
          headers: { Authorization: 'Bearer valid-token' },
        }),
        env,
        verifiedDeps
      );
      assert.equal(okRes?.status, 200);
      assert.equal(okRes?.headers.get('Cache-Control'), 'no-store');
      assert.equal(okRes?.headers.get('Access-Control-Allow-Origin'), null);
      const text = await okRes!.text();
      assert.equal(text.includes('user-secret-uid-123'), false);
      assert.equal(text.includes('private-user@example.com'), false);
      const okBody = JSON.parse(text) as {
        dataVolume: { retrievedRecords: number; completeDataset: boolean };
        bySeasonType: {
          regular: {
            summary: { commonTargetGamesCount: number; autoPromotedModelId: string | null };
            commonPredictionsByModel?: unknown;
            models: Array<{
              modelId: string;
              isBenchmarkModel: boolean;
              commonSampleCount: number;
              commonSample: { mae: number | null; meanBias: number | null };
              baselineDelta: {
                baselineModelId: string;
                isBaseline: boolean;
                commonSampleCount: number;
                maeDelta: number | null;
              } | null;
            }>;
          } | null;
        };
      };
      assert.equal(okBody.dataVolume.retrievedRecords, 6);
      assert.equal(okBody.dataVolume.completeDataset, true);
      assert.equal(okBody.bySeasonType.regular?.commonPredictionsByModel, undefined);
      const regModels = okBody.bySeasonType.regular!.models;
      assert.equal(regModels.length, 17);
      assert.equal(okBody.bySeasonType.regular!.summary.autoPromotedModelId, null);

      const expectedModelIds = [
        'season_average',
        'weighted_average',
        'claude_experimental',
        ...EXPECTED_MINUTES_MODEL_IDS,
        ...OPPONENT_DEFENSE_MODEL_IDS,
      ];
      for (const expectedId of expectedModelIds) {
        const found = regModels.find((m) => m.modelId === expectedId);
        assert.ok(found, `Expected model "${expectedId}" in GET /api/model-lab/evaluation`);
        assert.equal(
          found.commonSampleCount,
          okBody.bySeasonType.regular!.summary.commonTargetGamesCount
        );
        assert.equal(found.baselineDelta?.baselineModelId, 'season_average');
        assert.equal(
          found.baselineDelta?.commonSampleCount,
          okBody.bySeasonType.regular!.summary.commonTargetGamesCount
        );
      }

      const seasonAvgModel = regModels.find((m) => m.modelId === 'season_average')!;
      const stdCheckModel = regModels.find((m) => m.modelId === 'claude_exp_minutes_std')!;
      assert.equal(seasonAvgModel.isBenchmarkModel, true);
      assert.equal(seasonAvgModel.baselineDelta?.isBaseline, true);
      assert.ok(Math.abs((stdCheckModel.commonSample.mae ?? 0) - (seasonAvgModel.commonSample.mae ?? 0)) <= 1e-9);
      assert.ok(Math.abs((stdCheckModel.baselineDelta?.maeDelta ?? 99)) <= 1e-9);
    } finally {
      rawDb.close();
    }
  });

  // 9. Stage 6 player-filtered DB evaluation uses full-league hist_games scores
  await runTest('player-filtered evaluation loads full-league hist_games scores instead of biased player rows', async () => {
    const { db, rawDb } = await createRealSchemaReadOnlyHistoryD1();
    try {
      rawDb
        .prepare(`INSERT INTO hist_teams (team_id, abbr, display_name, slug, updated_at) VALUES (?, ?, ?, ?, ?)`)
        .run('99', 'OTH', 'Other Team', 'other-team', 1700000000000);
      seedPlayer(rawDb, '707', 'Filtered Player');

      // Seed 10 league-wide games where BOS (team 2) allows 128 pts/game (weak defense) — no player stats for player 707!
      for (let i = 1; i <= 10; i++) {
        const eid = `lg_${i}`;
        const dateUtc = `2025-01-${String(i).padStart(2, '0')}T00:00:00Z`;
        rawDb
          .prepare(
            `INSERT INTO hist_games (
              event_id, game_date_utc, game_day_us, season_year, season_type,
              home_team_id, away_team_id, home_score, away_score, margin, winner_team_id,
              status_name, status_state, completed, collected_at, updated_at
            ) VALUES (?, ?, ?, 2025, 2, '2', '99', 100, 128, 28, '99', 'STATUS_FINAL', 'post', 1, 1700000000000, 1700000000000)`
          )
          .run(eid, dateUtc, dateUtc.slice(0, 10));
      }

      // Seed 6 player 707 games vs team 2 starting AFTER those 10 league games, with tight 98-98 scores
      for (let i = 1; i <= 6; i++) {
        const eid = `pf_${i}`;
        const dateUtc = `2025-01-${String(12 + i).padStart(2, '0')}T00:00:00Z`;
        rawDb
          .prepare(
            `INSERT INTO hist_games (
              event_id, game_date_utc, game_day_us, season_year, season_type,
              home_team_id, away_team_id, home_score, away_score, margin, winner_team_id,
              status_name, status_state, completed, collected_at, updated_at
            ) VALUES (?, ?, ?, 2025, 2, '13', '2', 98, 98, 0, NULL, 'STATUS_FINAL', 'post', 1, 1700000000000, 1700000000000)`
          )
          .run(eid, dateUtc, dateUtc.slice(0, 10));
        seedPlayerStat(rawDb, {
          eventId: eid,
          playerId: '707',
          dateUtc,
          seasonYear: 2025,
          seasonType: 2,
          pts: 20,
          min: 30,
        });
      }

      const teamGames = await fetchHistoricalTeamGamesReadOnly(db, { seasonYear: 2025, seasonType: 2 });
      assert.equal(teamGames.retrievedRecords, 16);

      const evaluation = await evaluateHistoricalModelsFromDb(db, {
        seasonYear: 2025,
        seasonType: 2,
        playerId: '707',
        minPriorGames: 5,
        includeRawPredictions: true,
      });

      assert.equal(evaluation.opponentDefenseSource, 'hist_games');
      const oppPred = evaluation.bySeasonType.regular!.commonPredictionsByModel!['claude_exp_opp_std'][0];
      const oppAdj = oppPred.adjustments?.find((a) => a.id === 'opponent_defense');
      assert.ok(oppAdj);
      assert.equal(oppAdj.applied, true);
      // Must reflect full-league hist_games (10 games allowing 128 + 5 allowing 98 => shrunk PAPG=114.3, league=108.7),
      // NOT just player 707's 5 prior rows (which would yield PAPG=98.0 and league=98.0).
      assert.ok(
        oppAdj.note.includes('PAPG=114.3') && oppAdj.note.includes('league=108.7'),
        `Expected full-league PAPG=114.3 and league=108.7 in opponent defense note, got: ${oppAdj.note}`
      );
    } finally {
      rawDb.close();
    }
  });

  // 10. Stage 6 player-filtered DB evaluation marks opp-defense unavailable when hist_games lacks valid scores
  await runTest('player-filtered evaluation reports opponent defense unavailable when hist_games has no valid scores', async () => {
    const { db, rawDb } = await createRealSchemaReadOnlyHistoryD1();
    try {
      seedPlayer(rawDb, '808', 'No Scores Player');
      for (let i = 1; i <= 6; i++) {
        const eid = `ns_${i}`;
        const dateUtc = `2025-02-0${i}T00:00:00Z`;
        rawDb
          .prepare(
            `INSERT INTO hist_games (
              event_id, game_date_utc, game_day_us, season_year, season_type,
              home_team_id, away_team_id, home_score, away_score, margin, winner_team_id,
              status_name, status_state, completed, collected_at, updated_at
            ) VALUES (?, ?, ?, 2025, 2, '13', '2', NULL, NULL, NULL, NULL, 'STATUS_FINAL', 'post', 1, 1700000000000, 1700000000000)`
          )
          .run(eid, dateUtc, dateUtc.slice(0, 10));
        seedPlayerStat(rawDb, {
          eventId: eid,
          playerId: '808',
          dateUtc,
          seasonYear: 2025,
          seasonType: 2,
          pts: 22,
          min: 30,
        });
      }

      const evaluation = await evaluateHistoricalModelsFromDb(db, {
        seasonYear: 2025,
        seasonType: 2,
        playerId: '808',
        minPriorGames: 5,
        includeRawPredictions: true,
      });

      assert.equal(evaluation.opponentDefenseSource, 'unavailable');
      const oppPred = evaluation.bySeasonType.regular!.commonPredictionsByModel!['claude_exp_opp_std'][0];
      assert.equal(oppPred.predictedPoints, 22);
      const oppAdj = oppPred.adjustments?.find((a) => a.id === 'opponent_defense');
      assert.ok(oppAdj);
      assert.equal(oppAdj.applied, false);
      assert.equal(oppAdj.status, 'unavailable');
    } finally {
      rawDb.close();
    }
  });

  console.log(`\nAll ${passed} Model Performance Lab Stage 2 offline DB tests passed.`);
}

main().catch((err) => {
  console.error('TEST FAILED:', err);
  process.exit(1);
});
