import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  ELIGIBILITY_RULES_VERSION,
  EVALUATION_ENGINE_VERSION,
  createSeasonAverageModel,
  createWeightedAverageModel,
  evaluateModels,
  type HistoricalPlayerGameInput,
} from '../src/lib/modelPerformanceLab';
import { handleModelLabApiRequest } from '../worker/modelLab';
import type {
  WorkerD1Database,
  WorkerD1PreparedStatement,
  WorkerD1Result,
  WorkerEnv,
} from '../worker/types';

interface NodeSqliteStatement {
  all(...params: unknown[]): Array<Record<string, unknown>>;
  run(...params: unknown[]): { changes?: number };
}

interface NodeSqliteDatabase {
  exec(sql: string): void;
  prepare(sql: string): NodeSqliteStatement;
  close(): void;
}

const MIGRATION_0001 = fs.readFileSync(
  path.resolve('history/migrations/0001_initial_schema.sql'),
  'utf-8'
);
const MIGRATION_0002 = fs.readFileSync(
  path.resolve('history/migrations/0002_model_lab_experiments.sql'),
  'utf-8'
);
const MIGRATION_0003 = fs.readFileSync(
  path.resolve('history/migrations/0003_model_lab_write_safety.sql'),
  'utf-8'
);

const FIXED_NOW_MS = Date.parse('2026-12-30T10:00:00.000Z');
const FIXED_DAY_UTC = '2026-12-30';
const ADMIN_EMAIL = 'admin-lab@example.com';
const USER_EMAIL = 'viewer-lab@example.com';
const USER_UID = 'uid-secret-should-never-leak-999';

function createFailIfTouchedLiveDb(): WorkerD1Database {
  return {
    prepare() {
      throw new Error('LIVE DB ISOLATION VIOLATION: Model Lab touched env.DB (leg-picker-push)!');
    },
    async batch() {
      throw new Error('LIVE DB ISOLATION VIOLATION: Model Lab called batch() on env.DB!');
    },
  };
}

interface InternalStmt extends WorkerD1PreparedStatement {
  __sql: string;
  __bindings: unknown[];
}

async function createLocalHistoryD1(options: { failBatchAtIndex?: number } = {}) {
  const mod = (await import('node:sqlite' as string)) as {
    DatabaseSync: new (dbPath: string) => NodeSqliteDatabase;
  };
  const rawDb = new mod.DatabaseSync(':memory:');
  rawDb.exec(MIGRATION_0001);
  rawDb.exec(MIGRATION_0002);
  rawDb.exec(MIGRATION_0003);

  // Seed historical teams, players, games, and player-game stats
  rawDb
    .prepare(`INSERT INTO hist_teams (team_id, abbr, display_name, slug, updated_at) VALUES (?, ?, ?, ?, ?)`)
    .run('13', 'LAL', 'Los Angeles Lakers', 'los-angeles-lakers', FIXED_NOW_MS);
  rawDb
    .prepare(`INSERT INTO hist_teams (team_id, abbr, display_name, slug, updated_at) VALUES (?, ?, ?, ?, ?)`)
    .run('2', 'BOS', 'Boston Celtics', 'boston-celtics', FIXED_NOW_MS);
  rawDb
    .prepare(`INSERT INTO hist_players (player_id, full_name, position, last_team_id, last_game_date, updated_at) VALUES (?, ?, ?, ?, ?, ?)`)
    .run('1966', 'Example Star', 'F', '13', '2025-01-20T00:00:00Z', FIXED_NOW_MS);
  rawDb
    .prepare(`INSERT INTO hist_players (player_id, full_name, position, last_team_id, last_game_date, updated_at) VALUES (?, ?, ?, ?, ?, ?)`)
    .run('2001', 'Role Guard', 'G', '2', '2025-01-20T00:00:00Z', FIXED_NOW_MS);

  const insertGameAndStat = (
    eventId: string,
    dateUtc: string,
    seasonYear: number,
    seasonType: number,
    playerId: string,
    teamId: string,
    oppTeamId: string,
    isHome: number,
    pts: number,
    min = 32
  ) => {
    const existingGame = rawDb
      .prepare(`SELECT event_id FROM hist_games WHERE event_id = ?`)
      .all(eventId);
    if (existingGame.length === 0) {
      rawDb
        .prepare(
          `INSERT INTO hist_games (
            event_id, game_date_utc, game_day_us, season_year, season_type,
            home_team_id, away_team_id, home_score, away_score, margin, winner_team_id,
            status_name, status_state, completed, collected_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, '13', '2', 110, 105, 5, '13', 'STATUS_FINAL', 'post', 1, ?, ?)`
        )
        .run(eventId, dateUtc, dateUtc.slice(0, 10), seasonYear, seasonType, FIXED_NOW_MS, FIXED_NOW_MS);
    }
    rawDb
      .prepare(
        `INSERT INTO hist_player_game_stats (
          event_id, player_id, team_id, opp_team_id, is_home, game_date_utc,
          season_year, season_type, player_status, did_not_play, starter,
          stats_complete, values_complete, min, pts, collected_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'played', 0, 1, 1, 1, ?, ?, ?, ?)`
      )
      .run(
        eventId,
        playerId,
        teamId,
        oppTeamId,
        isHome,
        dateUtc,
        seasonYear,
        seasonType,
        min,
        pts,
        FIXED_NOW_MS,
        FIXED_NOW_MS
      );
  };

  // Player 1966: 10 regular-season games in 2025 (pts: 10, 12, 14, 16, 18, 28, 8, 30, 15, 24)
  const starPts = [10, 12, 14, 16, 18, 28, 8, 30, 15, 24];
  starPts.forEach((pts, idx) => {
    const day = String(idx + 1).padStart(2, '0');
    insertGameAndStat(`40010${idx}`, `2025-01-${day}T00:00:00Z`, 2025, 2, '1966', '13', '2', idx % 2 === 0 ? 1 : 0, pts);
  });
  // Player 2001: 7 regular-season games in 2025 (pts: 8, 9, 10, 11, 12, 6, 22)
  const rolePts = [8, 9, 10, 11, 12, 6, 22];
  rolePts.forEach((pts, idx) => {
    const day = String(idx + 1).padStart(2, '0');
    insertGameAndStat(`40010${idx}`, `2025-01-${day}T00:00:00Z`, 2025, 2, '2001', '2', '13', idx % 2 === 0 ? 0 : 1, pts);
  });
  // Also add 6 Playoff games (season_type = 3) for player 1966 to verify strict separation
  [20, 22, 24, 26, 28, 35].forEach((pts, idx) => {
    const day = String(idx + 1).padStart(2, '0');
    insertGameAndStat(`50010${idx}`, `2025-04-${day}T00:00:00Z`, 2025, 3, '1966', '13', '2', 1, pts);
  });

  const writeStatements: string[] = [];
  const assertNoHistWrite = (sql: string) => {
    const upper = sql.replace(/\s+/g, ' ').trim().toUpperCase();
    const mutatesHist =
      /\b(?:INSERT(?:\s+OR\s+[A-Z]+)?\s+INTO|REPLACE\s+INTO|UPDATE(?:\s+OR\s+[A-Z]+)?|DELETE\s+FROM|ALTER\s+TABLE|DROP\s+(?:TABLE|INDEX|TRIGGER))\s+HIST_[A-Z0-9_]+\b/.test(
        upper
      );
    assert.equal(
      mutatesHist,
      false,
      `WRITE ISOLATION VIOLATION: SQL attempted to mutate hist_* table: ${sql}`
    );
    if (/^(?:INSERT|UPDATE|DELETE|REPLACE|ALTER|DROP)\b/.test(upper)) {
      writeStatements.push(sql);
    }
  };

  let failIdx = options.failBatchAtIndex;

  const makePrepared = (query: string, bindings: unknown[]): InternalStmt => ({
    __sql: query,
    __bindings: bindings,
    bind(...values: unknown[]) {
      return makePrepared(query, values);
    },
    async first<T = Record<string, unknown>>() {
      assertNoHistWrite(query);
      const rows = rawDb.prepare(query).all(...bindings) as T[];
      return rows[0] ?? null;
    },
    async run<T = Record<string, unknown>>() {
      assertNoHistWrite(query);
      const info = rawDb.prepare(query).run(...bindings);
      return { success: true, meta: { changes: info.changes ?? 0 } } as WorkerD1Result<T>;
    },
    async all<T = Record<string, unknown>>() {
      assertNoHistWrite(query);
      const rows = rawDb.prepare(query).all(...bindings) as T[];
      return { results: rows, success: true };
    },
  });

  const db: WorkerD1Database = {
    prepare(query: string) {
      return makePrepared(query, []);
    },
    async batch<T = Record<string, unknown>>(statements: WorkerD1PreparedStatement[]) {
      const results: Array<WorkerD1Result<T>> = [];
      rawDb.exec('BEGIN IMMEDIATE');
      try {
        for (let i = 0; i < statements.length; i++) {
          const st = statements[i] as InternalStmt;
          assertNoHistWrite(st.__sql);
          if (failIdx !== undefined && i === failIdx) {
            failIdx = undefined;
            throw new Error('Simulated atomic batch failure');
          }
          const info = rawDb.prepare(st.__sql).run(...st.__bindings);
          results.push({ success: true, meta: { changes: info.changes ?? 0 } });
        }
        rawDb.exec('COMMIT');
        return results;
      } catch (err) {
        rawDb.exec('ROLLBACK');
        throw err;
      }
    },
  };

  return { db, rawDb, writeStatements };
}

function makeEnv(historyDb: WorkerD1Database, cap = '5000'): WorkerEnv {
  return {
    ASSETS: { fetch: async () => new Response('not found', { status: 404 }) },
    DB: createFailIfTouchedLiveDb(),
    HISTORY_DB: historyDb,
    HISTORY_DAILY_WRITE_CAP: cap,
    FIREBASE_PROJECT_ID: 'test-project',
    ADMIN_EMAILS: ADMIN_EMAIL,
  };
}

function makeDeps(role: 'admin' | 'user' | 'unverified' | 'invalid', extra?: Record<string, unknown>) {
  return {
    nowMs: () => FIXED_NOW_MS,
    nowIso: () => new Date(FIXED_NOW_MS).toISOString(),
    verifyIdToken: async () => {
      if (role === 'invalid') throw new Error('bad token');
      return {
        uid: USER_UID,
        email: role === 'admin' ? ADMIN_EMAIL : USER_EMAIL,
        emailVerified: role !== 'unverified',
        expMs: FIXED_NOW_MS + 60_000,
      };
    },
    ...extra,
  };
}

function authHeader() {
  return { Authorization: 'Bearer fake-token' };
}

function jsonPost(url: string, body: unknown, headers: Record<string, string> = {}) {
  return new Request(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...authHeader(), ...headers },
    body: JSON.stringify(body),
  });
}

function jsonPatch(url: string, body: unknown, headers: Record<string, string> = {}) {
  return new Request(url, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json', ...authHeader(), ...headers },
    body: JSON.stringify(body),
  });
}

function assertNoPii(text: string): void {
  assert.equal(text.includes(ADMIN_EMAIL), false, 'Response must not expose admin email');
  assert.equal(text.includes(USER_EMAIL), false, 'Response must not expose user email');
  assert.equal(text.includes(USER_UID), false, 'Response must not expose Firebase UID');
  assert.equal(text.includes('fake-token'), false, 'Response must not expose auth token');
}

let passed = 0;
async function runTest(name: string, fn: () => Promise<void> | void): Promise<void> {
  await fn();
  passed++;
  console.log(`PASS: ${name}`);
}

async function main(): Promise<void> {
  // 1. Auth & authorization matrix across GET, POST, PATCH
  await runTest('enforces Firebase auth (401), verified email (403), and admin check on writes (403)', async () => {
    const { db, rawDb } = await createLocalHistoryD1();
    const env = makeEnv(db);
    try {
      // Unauthenticated GET
      const noAuth = await handleModelLabApiRequest(
        new Request('https://example.com/api/model-lab/models'),
        env,
        makeDeps('user')
      );
      assert.equal(noAuth?.status, 401);

      // Invalid token GET
      const badTok = await handleModelLabApiRequest(
        new Request('https://example.com/api/model-lab/experiments', { headers: authHeader() }),
        env,
        makeDeps('invalid')
      );
      assert.equal(badTok?.status, 401);

      // Unverified email GET & POST
      const unvGet = await handleModelLabApiRequest(
        new Request('https://example.com/api/model-lab/models', { headers: authHeader() }),
        env,
        makeDeps('unverified')
      );
      assert.equal(unvGet?.status, 403);
      const unvPost = await handleModelLabApiRequest(
        jsonPost('https://example.com/api/model-lab/experiments', {}),
        env,
        makeDeps('unverified')
      );
      assert.equal(unvPost?.status, 403);

      // Verified non-admin user: GET allowed, POST/PATCH denied with 403
      const userGet = await handleModelLabApiRequest(
        new Request('https://example.com/api/model-lab/models', { headers: authHeader() }),
        env,
        makeDeps('user')
      );
      assert.equal(userGet?.status, 200);
      assertNoPii(await userGet!.text());

      const userPost = await handleModelLabApiRequest(
        jsonPost('https://example.com/api/model-lab/experiments', {
          experimentName: 'Unauthorized Run',
          modelId: 'season_average',
          seasonYears: [2025],
          seasonTypes: [2],
        }),
        env,
        makeDeps('user')
      );
      assert.equal(userPost?.status, 403);
      assert.equal(((await userPost!.json()) as { code: string }).code, 'admin_required');

      const userPatch = await handleModelLabApiRequest(
        jsonPatch('https://example.com/api/model-lab/experiments/exp_abc123456', {
          decision_notes: 'Nope',
        }),
        env,
        makeDeps('user')
      );
      assert.equal(userPatch?.status, 403);
      assert.equal(((await userPatch!.json()) as { code: string }).code, 'admin_required');

      // Method checks preserve backward-compatible Allow headers
      const postEval = await handleModelLabApiRequest(
        new Request('https://example.com/api/model-lab/evaluation', { method: 'POST' }),
        env,
        makeDeps('admin')
      );
      assert.equal(postEval?.status, 405);
      assert.equal(postEval?.headers.get('Allow'), 'GET');

      const deleteExp = await handleModelLabApiRequest(
        new Request('https://example.com/api/model-lab/experiments/exp_abc123456', {
          method: 'DELETE',
        }),
        env,
        makeDeps('admin')
      );
      assert.equal(deleteExp?.status, 405);
      assert.equal(deleteExp?.headers.get('Allow'), 'GET, PATCH');
    } finally {
      rawDb.close();
    }
  });

  // 2. Experiment creation computes server-side metrics, stores fingerprint & versions, and matches engine
  await runTest('POST /experiments computes metrics server-side matching evaluateModels() and persists compact rollups', async () => {
    const { db, rawDb } = await createLocalHistoryD1();
    const env = makeEnv(db);
    try {
      const weights = { seasonToDate: 0.1, last5: 0.5, last10: 0.2, last20: 0.2 };
      const res = await handleModelLabApiRequest(
        jsonPost(
          'https://example.com/api/model-lab/experiments',
          {
            experimentName: 'Weighted Recency 2024-25',
            modelId: 'weighted_average',
            weightedAverageConfig: weights,
            baselineModelId: 'season_average',
            seasonYears: [2025],
            seasonTypes: [2],
            minPriorGames: 5,
            hypothesis: 'Recency weighting may reduce MAE on volatile scorers.',
          },
          { 'Idempotency-Key': 'idem-key-weighted-2025' }
        ),
        env,
        makeDeps('admin')
      );
      assert.equal(res?.status, 201);
      const rawText = await res!.text();
      assertNoPii(rawText);
      const body = JSON.parse(rawText) as {
        idempotentReplay: boolean;
        breakdownsCount: number;
        experiment: {
          experimentId: string;
          status: string;
          evaluationEngineVersion: string;
          eligibilityRulesVersion: string;
          datasetFingerprint: string;
          metrics: { mae: number; meanBias: number };
          baselineDelta: { maeDelta: number; meanBiasDelta: number };
          bandReconciliation: {
            predictedBandsReconcile: boolean;
            actualBandsReconcile: boolean;
          };
        };
      };
      assert.equal(body.idempotentReplay, false);
      assert.equal(body.experiment.status, 'completed');
      assert.equal(body.experiment.evaluationEngineVersion, EVALUATION_ENGINE_VERSION);
      assert.equal(body.experiment.eligibilityRulesVersion, ELIGIBILITY_RULES_VERSION);
      assert.match(body.experiment.datasetFingerprint, /^sha256:[0-9a-f]{64}$/);
      assert.equal(body.experiment.bandReconciliation.predictedBandsReconcile, true);
      assert.equal(body.experiment.bandReconciliation.actualBandsReconcile, true);

      // Compare directly against offline evaluateModels()
      const rawRows = rawDb
        .prepare(`SELECT * FROM hist_player_game_stats WHERE season_year = 2025 AND season_type = 2`)
        .all();
      const input: HistoricalPlayerGameInput[] = rawRows.map((r) => ({
        playerId: String(r.player_id),
        eventId: String(r.event_id),
        gameDateUtc: String(r.game_date_utc),
        seasonYear: Number(r.season_year),
        seasonType: 2,
        teamId: String(r.team_id),
        oppTeamId: String(r.opp_team_id),
        isHome: Number(r.is_home) === 1,
        gameCompleted: true,
        playerStatus: 'played',
        didNotPlay: false,
        statsComplete: true,
        valuesComplete: true,
        min: Number(r.min),
        pts: Number(r.pts),
      }));
      const direct = evaluateModels(
        input,
        [createWeightedAverageModel(weights), createSeasonAverageModel()],
        { minPriorGames: 5, scopeSeasonYears: [2025], scopeSeasonTypes: [2] }
      );
      const directW = direct.models.find((m) => m.modelId === 'weighted_average')!;
      assert.equal(body.experiment.datasetFingerprint, direct.datasetFingerprint.hash);
      assert.ok(Math.abs(body.experiment.metrics.mae - (directW.commonSample.mae ?? 0)) < 1e-9);
      assert.ok(
        Math.abs(body.experiment.baselineDelta.maeDelta - (directW.baselineDelta?.maeDelta ?? 0)) < 1e-9
      );

      // GET /models lists registered model versions alongside built-ins
      const modelsRes = await handleModelLabApiRequest(
        new Request('https://example.com/api/model-lab/models', { headers: authHeader() }),
        env,
        makeDeps('user')
      );
      assert.equal(modelsRes?.status, 200);
      const modelsBody = (await modelsRes!.json()) as {
        builtInModels: Array<{ modelId: string }>;
        registeredModels: Array<{ modelId: string; version: string }>;
      };
      assert.equal(modelsBody.builtInModels.length, 3);
      assert.equal(modelsBody.registeredModels.length, 2);

      // GET /experiments and GET /experiments/:id return full experiment + separate bands
      const listRes = await handleModelLabApiRequest(
        new Request('https://example.com/api/model-lab/experiments?status=completed', {
          headers: authHeader(),
        }),
        env,
        makeDeps('user')
      );
      assert.equal(listRes?.status, 200);
      const listBody = (await listRes!.json()) as {
        pagination: { totalMatching: number };
        items: Array<{ experimentId: string }>;
      };
      assert.equal(listBody.pagination.totalMatching, 1);

      const detailRes = await handleModelLabApiRequest(
        new Request(
          `https://example.com/api/model-lab/experiments/${body.experiment.experimentId}`,
          { headers: authHeader() }
        ),
        env,
        makeDeps('user')
      );
      assert.equal(detailRes?.status, 200);
      const detailBody = (await detailRes!.json()) as {
        breakdowns: {
          bySeason: Array<{ breakdownType: string }>;
          byPredictedPointsBand: Array<{ breakdownType: string }>;
          byActualPointsBand: Array<{ breakdownType: string }>;
        };
      };
      assert.ok(detailBody.breakdowns.bySeason.length >= 1);
      assert.ok(detailBody.breakdowns.byPredictedPointsBand.every((b) => b.breakdownType === 'predicted_band'));
      assert.ok(detailBody.breakdowns.byActualPointsBand.every((b) => b.breakdownType === 'actual_band'));

      // Verify zero individual prediction records stored in any table starting with mlab_
      const tables = rawDb
        .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'mlab_%'`)
        .all()
        .map((r) => String(r.name));
      assert.deepEqual(tables.sort(), [
        'mlab_daily_write_ledger',
        'mlab_experiment_breakdowns',
        'mlab_experiments',
        'mlab_model_versions',
      ]);
    } finally {
      rawDb.close();
    }
  });

  // 3. Spoofing prevention, invalid references, cross-season-type rejection, and strict validation
  await runTest('rejects spoofed client metrics, bad references, cross-season-type, and malformed requests', async () => {
    const { db, rawDb } = await createLocalHistoryD1();
    const env = makeEnv(db);
    try {
      // Spoofed metrics rejected with 400
      for (const spoof of [
        { mae: 0.1 },
        { meanBias: 0 },
        { within3Pct: 100 },
        { datasetFingerprint: 'sha256:' + '0'.repeat(64) },
        { evaluationEngineVersion: '9.9.9' },
        { mae_delta_vs_baseline: -9.9 },
      ]) {
        const res = await handleModelLabApiRequest(
          jsonPost('https://example.com/api/model-lab/experiments', {
            experimentName: 'Spoof Attempt',
            modelId: 'season_average',
            seasonYears: [2025],
            seasonTypes: [2],
            ...spoof,
          }),
          env,
          makeDeps('admin')
        );
        assert.equal(res?.status, 400);
        assert.equal(((await res!.json()) as { code: string }).code, 'forbidden_metric_fields');
      }

      // Cross-season-type rejected
      const crossSt = await handleModelLabApiRequest(
        jsonPost('https://example.com/api/model-lab/experiments', {
          experimentName: 'Mixed Types',
          modelId: 'season_average',
          seasonYears: [2025],
          seasonTypes: [2, 3],
        }),
        env,
        makeDeps('admin')
      );
      assert.equal(crossSt?.status, 400);
      assert.equal(((await crossSt!.json()) as { code: string }).code, 'cross_season_type_not_allowed');

      // Unknown modelId, missing modelVersionId, missing baselineExperimentId
      const badModel = await handleModelLabApiRequest(
        jsonPost('https://example.com/api/model-lab/experiments', {
          experimentName: 'Bad Model',
          modelId: 'nonexistent_model',
          seasonYears: [2025],
          seasonTypes: [2],
        }),
        env,
        makeDeps('admin')
      );
      assert.equal(badModel?.status, 400);

      const missingMv = await handleModelLabApiRequest(
        jsonPost('https://example.com/api/model-lab/experiments', {
          experimentName: 'Missing MV',
          modelVersionId: 'mv_does_not_exist_1234',
          seasonYears: [2025],
          seasonTypes: [2],
        }),
        env,
        makeDeps('admin')
      );
      assert.equal(missingMv?.status, 400);

      const missingBaseExp = await handleModelLabApiRequest(
        jsonPost('https://example.com/api/model-lab/experiments', {
          experimentName: 'Missing Base Exp',
          modelId: 'season_average',
          baselineExperimentId: 'exp_missing_123456',
          seasonYears: [2025],
          seasonTypes: [2],
        }),
        env,
        makeDeps('admin')
      );
      assert.equal(missingBaseExp?.status, 400);

      // weightedAverageConfig on season_average rejected
      const badWeightsTarget = await handleModelLabApiRequest(
        jsonPost('https://example.com/api/model-lab/experiments', {
          experimentName: 'Bad Weights Target',
          modelId: 'season_average',
          weightedAverageConfig: { seasonToDate: 0.25, last5: 0.25, last10: 0.25, last20: 0.25 },
          seasonYears: [2025],
          seasonTypes: [2],
        }),
        env,
        makeDeps('admin')
      );
      assert.equal(badWeightsTarget?.status, 400);

      // Wrong Content-Type rejected (415) & invalid JSON rejected (400)
      const wrongCt = await handleModelLabApiRequest(
        new Request('https://example.com/api/model-lab/experiments', {
          method: 'POST',
          headers: { 'Content-Type': 'text/plain', ...authHeader() },
          body: '{}',
        }),
        env,
        makeDeps('admin')
      );
      assert.equal(wrongCt?.status, 415);

      const badJson = await handleModelLabApiRequest(
        new Request('https://example.com/api/model-lab/experiments', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...authHeader() },
          body: '{broken',
        }),
        env,
        makeDeps('admin')
      );
      assert.equal(badJson?.status, 400);
    } finally {
      rawDb.close();
    }
  });

  // 4. Idempotency replay, key conflict, duplicate submission protection, and atomic batch rollback
  await runTest('enforces idempotency keys, duplicate detection, and atomic rollback on batch failure', async () => {
    const { db, rawDb } = await createLocalHistoryD1({ failBatchAtIndex: 2 });
    const env = makeEnv(db);
    try {
      const payload = {
        experimentName: 'Benchmark Regular 2024-25',
        modelId: 'season_average',
        seasonYears: [2025],
        seasonTypes: [2],
        minPriorGames: 5,
      };

      // Simulated mid-batch failure rolls back everything atomically
      const failedRes = await handleModelLabApiRequest(
        jsonPost('https://example.com/api/model-lab/experiments', payload, {
          'Idempotency-Key': 'idem-atomic-0001',
        }),
        env,
        makeDeps('admin')
      );
      assert.equal(failedRes?.status, 500);
      assert.equal(rawDb.prepare(`SELECT COUNT(*) AS cnt FROM mlab_model_versions`).all()[0].cnt, 0);
      assert.equal(rawDb.prepare(`SELECT COUNT(*) AS cnt FROM mlab_experiments`).all()[0].cnt, 0);
      assert.equal(rawDb.prepare(`SELECT COUNT(*) AS cnt FROM mlab_experiment_breakdowns`).all()[0].cnt, 0);

      // Retry succeeds cleanly
      const firstOk = await handleModelLabApiRequest(
        jsonPost('https://example.com/api/model-lab/experiments', payload, {
          'Idempotency-Key': 'idem-atomic-0001',
        }),
        env,
        makeDeps('admin')
      );
      assert.equal(firstOk?.status, 201);

      // Same Idempotency-Key + same params -> 200 idempotentReplay: true
      const replay = await handleModelLabApiRequest(
        jsonPost('https://example.com/api/model-lab/experiments', payload, {
          'Idempotency-Key': 'idem-atomic-0001',
        }),
        env,
        makeDeps('admin')
      );
      assert.equal(replay?.status, 200);
      assert.equal(((await replay!.json()) as { idempotentReplay: boolean }).idempotentReplay, true);

      // Same Idempotency-Key + different model -> 409 conflict
      const idemConflict = await handleModelLabApiRequest(
        jsonPost(
          'https://example.com/api/model-lab/experiments',
          { ...payload, modelId: 'claude_experimental' },
          { 'Idempotency-Key': 'idem-atomic-0001' }
        ),
        env,
        makeDeps('admin')
      );
      assert.equal(idemConflict?.status, 409);
      assert.equal(((await idemConflict!.json()) as { code: string }).code, 'idempotency_key_conflict');

      // Different/no Idempotency-Key + duplicate experiment signature -> 409 duplicate_experiment
      const dupRes = await handleModelLabApiRequest(
        jsonPost('https://example.com/api/model-lab/experiments', payload, {
          'Idempotency-Key': 'idem-different-0002',
        }),
        env,
        makeDeps('admin')
      );
      assert.equal(dupRes?.status, 409);
      assert.equal(((await dupRes!.json()) as { code: string }).code, 'duplicate_experiment');
      assert.equal(rawDb.prepare(`SELECT COUNT(*) AS cnt FROM mlab_experiments`).all()[0].cnt, 1);
    } finally {
      rawDb.close();
    }
  });

  // 5. PATCH allows only lifecycle metadata and preserves immutable metrics + DB triggers
  await runTest('PATCH updates approved lifecycle metadata only and blocks metric edits or status reopen', async () => {
    const { db, rawDb } = await createLocalHistoryD1();
    const env = makeEnv(db);
    try {
      const created = await handleModelLabApiRequest(
        jsonPost('https://example.com/api/model-lab/experiments', {
          experimentName: 'Claude Experimental Base',
          modelId: 'claude_experimental',
          seasonYears: [2025],
          seasonTypes: [2],
        }),
        env,
        makeDeps('admin')
      );
      assert.equal(created?.status, 201);
      const exp = ((await created!.json()) as { experiment: { experimentId: string; metrics: { mae: number }; datasetFingerprint: string } }).experiment;

      // Reject metric/fingerprint/config changes via PATCH
      for (const badBody of [
        { mae: 0.5 },
        { dataset_fingerprint: 'sha256:' + '0'.repeat(64) },
        { model_version_id: 'mv_other' },
        { evaluation_engine_version: '9.0.0' },
        { mae_delta_vs_baseline: -3.0 },
      ]) {
        const res = await handleModelLabApiRequest(
          jsonPatch(`https://example.com/api/model-lab/experiments/${exp.experimentId}`, badBody),
          env,
          makeDeps('admin')
        );
        assert.equal(res?.status, 400);
        assert.equal(((await res!.json()) as { code: string }).code, 'immutable_or_disallowed_fields');
      }

      // Reject reverting status back to running/proposed
      const reopenRes = await handleModelLabApiRequest(
        jsonPatch(`https://example.com/api/model-lab/experiments/${exp.experimentId}`, {
          status: 'running',
        }),
        env,
        makeDeps('admin')
      );
      assert.equal(reopenRes?.status, 409);

      // Update approved lifecycle fields cleanly
      const patchOk = await handleModelLabApiRequest(
        jsonPatch(`https://example.com/api/model-lab/experiments/${exp.experimentId}`, {
          experiment_name: 'Claude Experimental Base (Reviewed)',
          status: 'rejected',
          decision_notes: 'Matches Season Average identically while adjustments remain unapplied.',
          results_observations: 'Zero MAE delta vs benchmark.',
        }),
        env,
        makeDeps('admin', { nowMs: () => FIXED_NOW_MS + 5000 })
      );
      assert.equal(patchOk?.status, 200);
      const patched = ((await patchOk!.json()) as { experiment: { status: string; experimentName: string; decisionNotes: string; metrics: { mae: number }; datasetFingerprint: string } }).experiment;
      assert.equal(patched.status, 'rejected');
      assert.equal(patched.experimentName, 'Claude Experimental Base (Reviewed)');
      assert.equal(patched.decisionNotes, 'Matches Season Average identically while adjustments remain unapplied.');
      assert.equal(patched.metrics.mae, exp.metrics.mae);
      assert.equal(patched.datasetFingerprint, exp.datasetFingerprint);

      // Underlying Stage 3 SQLite trigger also blocks direct UPDATE of completed metrics
      assert.throws(() =>
        rawDb
          .prepare(`UPDATE mlab_experiments SET mae = 0.01 WHERE experiment_id = ?`)
          .run(exp.experimentId)
      );
    } finally {
      rawDb.close();
    }
  });

  // 6. Budget protection (fail-closed when unconfigured, 429 when exceeded, zero hist_* writes)
  await runTest('write budget guard fails closed without HISTORY_DAILY_WRITE_CAP and rejects when budget exceeded', async () => {
    const { db, rawDb } = await createLocalHistoryD1();
    try {
      // Unconfigured cap -> 503 write_budget_unconfigured, zero rows written
      const envNoCap = { ...makeEnv(db), HISTORY_DAILY_WRITE_CAP: undefined };
      const noCapRes = await handleModelLabApiRequest(
        jsonPost('https://example.com/api/model-lab/experiments', {
          experimentName: 'No Cap Test',
          modelId: 'season_average',
          seasonYears: [2025],
          seasonTypes: [2],
        }),
        envNoCap,
        makeDeps('admin')
      );
      assert.equal(noCapRes?.status, 503);
      assert.equal(((await noCapRes!.json()) as { code: string }).code, 'write_budget_unconfigured');
      assert.equal(rawDb.prepare(`SELECT COUNT(*) AS cnt FROM mlab_experiments`).all()[0].cnt, 0);

      // Seed collector usage near the configured safety cap (4995 of 5000 used)
      rawDb
        .prepare(
          `INSERT INTO hist_daily_usage (day_utc, rows_written_actual, games_imported, last_batch_rows_written, updated_at)
           VALUES (?, ?, ?, ?, ?)`
        )
        .run(FIXED_DAY_UTC, 4995, 5, 100, FIXED_NOW_MS);

      const envTightCap = makeEnv(db, '5000');
      const overBudgetRes = await handleModelLabApiRequest(
        jsonPost('https://example.com/api/model-lab/experiments', {
          experimentName: 'Over Budget Test',
          modelId: 'season_average',
          seasonYears: [2025],
          seasonTypes: [2],
        }),
        envTightCap,
        makeDeps('admin')
      );
      assert.equal(overBudgetRes?.status, 429);
      const overBody = (await overBudgetRes!.json()) as {
        code: string;
        budget: { collectorUsedToday: number; remainingBudget: number; allowed: boolean };
      };
      assert.equal(overBody.code, 'write_budget_exceeded');
      assert.equal(overBody.budget.collectorUsedToday, 4995);
      assert.equal(overBody.budget.remainingBudget, 5);
      assert.equal(overBody.budget.allowed, false);
      assert.equal(rawDb.prepare(`SELECT COUNT(*) AS cnt FROM mlab_experiments`).all()[0].cnt, 0);

      // Collector table hist_daily_usage remains completely untouched
      assert.equal(
        rawDb.prepare(`SELECT rows_written_actual FROM hist_daily_usage WHERE day_utc = ?`).all(FIXED_DAY_UTC)[0]
          .rows_written_actual,
        4995
      );
    } finally {
      rawDb.close();
    }
  });

  // 7. GET /api/model-lab/predictions pagination, filtering, sorting, separation, and 422 cap
  await runTest('GET /predictions supports filters, sorting, pagination, distinct bands, no cross-type leakage, and 422 cap', async () => {
    const { db, rawDb } = await createLocalHistoryD1();
    const env = makeEnv(db);
    try {
      // Unfiltered regular-season predictions (player 1966 has 5 eval games, player 2001 has 2 eval games = 7 total)
      const allRes = await handleModelLabApiRequest(
        new Request(
          'https://example.com/api/model-lab/predictions?seasonYear=2025&seasonType=2&modelId=season_average&sortBy=abs_error_desc&page=1&pageSize=3',
          { headers: authHeader() }
        ),
        env,
        makeDeps('user')
      );
      assert.equal(allRes?.status, 200);
      const allBody = (await allRes!.json()) as {
        completeDataset: boolean;
        datasetFingerprintsBySeasonType: Record<string, string>;
        pagination: { page: number; pageSize: number; totalMatching: number; totalPages: number; hasMore: boolean };
        items: Array<{
          seasonType: number;
          absError: number;
          predictedPointsBandKey: string;
          actualPointsBandKey: string;
        }>;
      };
      assert.equal(allBody.completeDataset, true);
      assert.match(allBody.datasetFingerprintsBySeasonType['2'], /^sha256:[0-9a-f]{64}$/);
      assert.equal(allBody.pagination.totalMatching, 7);
      assert.equal(allBody.pagination.totalPages, 3);
      assert.equal(allBody.pagination.hasMore, true);
      assert.equal(allBody.items.length, 3);
      assert.ok(allBody.items[0].absError >= allBody.items[1].absError);
      assert.ok(allBody.items[1].absError >= allBody.items[2].absError);
      assert.ok(allBody.items.every((i) => i.seasonType === 2));

      // Filter by playerId + actualBand='25_plus' + minAbsError=5
      const filtRes = await handleModelLabApiRequest(
        new Request(
          'https://example.com/api/model-lab/predictions?seasonYear=2025&seasonType=2&playerId=1966&actualBand=25_plus&minAbsError=5',
          { headers: authHeader() }
        ),
        env,
        makeDeps('user')
      );
      assert.equal(filtRes?.status, 200);
      const filtBody = (await filtRes!.json()) as {
        items: Array<{
          playerId: string;
          actualPointsBandKey: string;
          predictedPointsBandKey: string;
          absError: number;
        }>;
      };
      assert.ok(filtBody.items.length >= 1);
      for (const item of filtBody.items) {
        assert.equal(item.playerId, '1966');
        assert.equal(item.actualPointsBandKey, '25_plus');
        assert.ok(item.absError >= 5);
        assert.notEqual(item.predictedPointsBandKey, item.actualPointsBandKey);
      }

      // Playoffs (seasonType=3) evaluated separately (1 eval game for player 1966)
      const playoffRes = await handleModelLabApiRequest(
        new Request(
          'https://example.com/api/model-lab/predictions?seasonYear=2025&seasonType=3&playerId=1966',
          { headers: authHeader() }
        ),
        env,
        makeDeps('user')
      );
      assert.equal(playoffRes?.status, 200);
      const playoffBody = (await playoffRes!.json()) as {
        pagination: { totalMatching: number };
        items: Array<{ seasonType: number; predictedPoints: number }>;
      };
      assert.equal(playoffBody.pagination.totalMatching, 1);
      assert.equal(playoffBody.items[0].seasonType, 3);
      // Mean of [20,22,24,26,28] = 24 (proves regular-season games never leaked into playoffs!)
      assert.equal(playoffBody.items[0].predictedPoints, 24);

      // Exceeding maxRecords returns 422 (never silently truncates)
      const limitRes = await handleModelLabApiRequest(
        new Request('https://example.com/api/model-lab/predictions?seasonYear=2025&seasonType=2', {
          headers: authHeader(),
        }),
        env,
        makeDeps('user', { maxRecords: 4 })
      );
      assert.equal(limitRes?.status, 422);
      assert.equal(((await limitRes!.json()) as { completeDataset: boolean }).completeDataset, false);

      // Invalid filter rejected with 400
      const badBand = await handleModelLabApiRequest(
        new Request('https://example.com/api/model-lab/predictions?actualBand=invalid_band', {
          headers: authHeader(),
        }),
        env,
        makeDeps('user')
      );
      assert.equal(badBand?.status, 400);
    } finally {
      rawDb.close();
    }
  });

  // 8. Static code isolation check: zero env.DB references and zero hist_* mutations
  await runTest('worker/modelLab.ts and worker/modelLabExperiments.ts never reference env.DB or mutate hist_*', () => {
    const modelLabSrc = fs.readFileSync(path.resolve('worker/modelLab.ts'), 'utf-8');
    const expSrc = fs.readFileSync(path.resolve('worker/modelLabExperiments.ts'), 'utf-8');
    for (const [name, src] of [
      ['worker/modelLab.ts', modelLabSrc],
      ['worker/modelLabExperiments.ts', expSrc],
    ] as const) {
      assert.equal(/\benv\.DB\b/.test(src), false, `${name} must never reference env.DB`);
      assert.equal(/INSERT\s+(OR\s+IGNORE\s+)?INTO\s+hist_/i.test(src), false, `${name} must never insert into hist_*`);
      assert.equal(/UPDATE\s+hist_/i.test(src), false, `${name} must never update hist_*`);
      assert.equal(/DELETE\s+FROM\s+hist_/i.test(src), false, `${name} must never delete from hist_*`);
    }
  });

  console.log(`\nAll ${passed} Model Performance Lab Stage 4 API tests passed.`);
}

main().catch((err) => {
  console.error('TEST FAILED:', err);
  process.exit(1);
});
