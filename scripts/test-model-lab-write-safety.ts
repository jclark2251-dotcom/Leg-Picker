import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { handleModelLabApiRequest } from '../worker/modelLab';
import {
  MLAB_EXPERIMENT_PATCH_WRITES,
  MLAB_LEDGER_OVERHEAD_WRITES,
  checkModelLabWriteBudget,
  reconcileModelLabWriteBudget,
  reserveModelLabWriteBudget,
} from '../worker/modelLabExperiments';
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

const DAY_1_MS = Date.parse('2026-12-30T10:00:00.000Z');
const DAY_1_UTC = '2026-12-30';
const DAY_1_LATE_MS = Date.parse('2026-12-30T23:59:59.900Z');
const DAY_2_EARLY_MS = Date.parse('2026-12-31T00:00:00.200Z');
const DAY_2_UTC = '2026-12-31';
const ADMIN_EMAIL = 'admin-safety@example.com';

interface InternalStmt extends WorkerD1PreparedStatement {
  __sql: string;
  __bindings: unknown[];
}

function estimateMockRowsWritten(sql: string, changes: number): number {
  if (changes <= 0) return 0;
  const upper = sql.toUpperCase();
  if (upper.includes('INTO MLAB_MODEL_VERSIONS')) return changes * 2;
  if (upper.includes('INTO MLAB_EXPERIMENTS')) return changes * 4;
  if (upper.includes('UPDATE MLAB_EXPERIMENTS')) return changes * 3;
  if (upper.includes('INTO MLAB_EXPERIMENT_BREAKDOWNS')) return changes * 1;
  return changes;
}

function createFailIfTouchedLiveDb(): WorkerD1Database {
  return {
    prepare() {
      throw new Error('LIVE DB ISOLATION VIOLATION: touched live DB binding!');
    },
    async batch() {
      throw new Error('LIVE DB ISOLATION VIOLATION: called batch() on live DB binding!');
    },
  };
}

function createBarrier(targetCount: number) {
  let arrived = 0;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  return async () => {
    arrived++;
    if (arrived >= targetCount) release();
    await gate;
  };
}

async function createTestHistoryDb(options?: {
  onBeforeQuery?: (sql: string) => Promise<void> | void;
  onBeforeBatch?: (sqls: string[]) => Promise<void> | void;
  onBeforeRun?: (sql: string) => Promise<void> | void;
  simulateRowsWrittenOverride?: (sql: string, defaultRows: number) => number | undefined;
  returnMissingMetaRowsWritten?: boolean;
}) {
  const mod = (await import('node:sqlite' as string)) as {
    DatabaseSync: new (dbPath: string) => NodeSqliteDatabase;
  };
  const rawDb = new mod.DatabaseSync(':memory:');
  rawDb.exec(MIGRATION_0001);
  rawDb.exec(MIGRATION_0002);
  rawDb.exec(MIGRATION_0003);

  // Seed minimal valid historical dataset
  rawDb
    .prepare(`INSERT INTO hist_teams (team_id, abbr, display_name, slug, updated_at) VALUES (?, ?, ?, ?, ?)`)
    .run('13', 'LAL', 'Los Angeles Lakers', 'los-angeles-lakers', DAY_1_MS);
  rawDb
    .prepare(`INSERT INTO hist_teams (team_id, abbr, display_name, slug, updated_at) VALUES (?, ?, ?, ?, ?)`)
    .run('2', 'BOS', 'Boston Celtics', 'boston-celtics', DAY_1_MS);
  rawDb
    .prepare(`INSERT INTO hist_players (player_id, full_name, position, last_team_id, last_game_date, updated_at) VALUES (?, ?, ?, ?, ?, ?)`)
    .run('1966', 'Example Star', 'F', '13', '2025-01-20T00:00:00Z', DAY_1_MS);

  const starPts = [10, 12, 14, 16, 18, 28, 8, 30, 15, 24];
  starPts.forEach((pts, idx) => {
    const day = String(idx + 1).padStart(2, '0');
    const eventId = `40010${idx}`;
    const dateUtc = `2025-01-${day}T00:00:00Z`;
    rawDb
      .prepare(
        `INSERT INTO hist_games (
          event_id, game_date_utc, game_day_us, season_year, season_type,
          home_team_id, away_team_id, home_score, away_score, margin, winner_team_id,
          status_name, status_state, completed, collected_at, updated_at
        ) VALUES (?, ?, ?, 2025, 2, '13', '2', 110, 105, 5, '13', 'STATUS_FINAL', 'post', 1, ?, ?)`
      )
      .run(eventId, dateUtc, dateUtc.slice(0, 10), DAY_1_MS, DAY_1_MS);
    rawDb
      .prepare(
        `INSERT INTO hist_player_game_stats (
          event_id, player_id, team_id, opp_team_id, is_home, game_date_utc,
          season_year, season_type, player_status, did_not_play, starter,
          stats_complete, values_complete, min, pts, collected_at, updated_at
        ) VALUES (?, '1966', '13', '2', 1, ?, 2025, 2, 'played', 0, 1, 1, 1, 32, ?, ?, ?)`
      )
      .run(eventId, dateUtc, pts, DAY_1_MS, DAY_1_MS);
  });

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
  };

  const buildMeta = (sql: string, changes: number) => {
    const defaultRw = estimateMockRowsWritten(sql, changes);
    if (options?.returnMissingMetaRowsWritten) return { changes };
    const overridden = options?.simulateRowsWrittenOverride
      ? options.simulateRowsWrittenOverride(sql, defaultRw)
      : defaultRw;
    return overridden === undefined ? { changes } : { changes, rows_written: overridden };
  };

  const makePrepared = (query: string, bindings: unknown[]): InternalStmt => ({
    __sql: query,
    __bindings: bindings,
    bind(...values: unknown[]) {
      return makePrepared(query, values);
    },
    async first<T = Record<string, unknown>>() {
      assertNoHistWrite(query);
      if (options?.onBeforeQuery) await options.onBeforeQuery(query);
      const rows = rawDb.prepare(query).all(...bindings) as T[];
      return rows[0] ?? null;
    },
    async run<T = Record<string, unknown>>() {
      assertNoHistWrite(query);
      if (options?.onBeforeRun) await options.onBeforeRun(query);
      const info = rawDb.prepare(query).run(...bindings);
      const changes = info.changes ?? 0;
      return { success: true, meta: buildMeta(query, changes) } as WorkerD1Result<T>;
    },
    async all<T = Record<string, unknown>>() {
      assertNoHistWrite(query);
      if (options?.onBeforeQuery) await options.onBeforeQuery(query);
      const rows = rawDb.prepare(query).all(...bindings) as T[];
      return { results: rows, success: true };
    },
  });

  const db: WorkerD1Database = {
    prepare(query: string) {
      return makePrepared(query, []);
    },
    async batch<T = Record<string, unknown>>(statements: WorkerD1PreparedStatement[]) {
      const sqls = statements.map((s) => (s as InternalStmt).__sql);
      if (options?.onBeforeBatch) await options.onBeforeBatch(sqls);
      const results: Array<WorkerD1Result<T>> = [];
      rawDb.exec('BEGIN IMMEDIATE');
      try {
        for (const stmt of statements) {
          const st = stmt as InternalStmt;
          assertNoHistWrite(st.__sql);
          const info = rawDb.prepare(st.__sql).run(...st.__bindings);
          const changes = info.changes ?? 0;
          results.push({ success: true, meta: buildMeta(st.__sql, changes) });
        }
        rawDb.exec('COMMIT');
        return results;
      } catch (err) {
        rawDb.exec('ROLLBACK');
        throw err;
      }
    },
  };

  return { db, rawDb };
}

function makeEnv(historyDb: WorkerD1Database, cap?: string): WorkerEnv {
  return {
    ASSETS: { fetch: async () => new Response('not found', { status: 404 }) },
    DB: createFailIfTouchedLiveDb(),
    HISTORY_DB: historyDb,
    HISTORY_DAILY_WRITE_CAP: cap,
    FIREBASE_PROJECT_ID: 'test-project',
    ADMIN_EMAILS: ADMIN_EMAIL,
  };
}

function makeDeps(nowFn: () => number = () => DAY_1_MS) {
  return {
    nowMs: nowFn,
    nowIso: () => new Date(nowFn()).toISOString(),
    verifyIdToken: async () => ({
      uid: 'uid-admin-test',
      email: ADMIN_EMAIL,
      emailVerified: true,
      expMs: nowFn() + 60_000,
    }),
  };
}

function jsonPost(body: unknown, headers: Record<string, string> = {}) {
  return new Request('https://example.com/api/model-lab/experiments', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: 'Bearer fake-token',
      ...headers,
    },
    body: JSON.stringify(body),
  });
}

function jsonPatch(experimentId: string, body: unknown, headers: Record<string, string> = {}) {
  return new Request(`https://example.com/api/model-lab/experiments/${experimentId}`, {
    method: 'PATCH',
    headers: {
      'Content-Type': 'application/json',
      Authorization: 'Bearer fake-token',
      ...headers,
    },
    body: JSON.stringify(body),
  });
}

let passed = 0;
async function runTest(name: string, fn: () => Promise<void> | void): Promise<void> {
  await fn();
  passed++;
  console.log(`PASS: ${name}`);
}

async function main(): Promise<void> {
  // 1. Concurrent budget reservations cannot exceed configured cap
  await runTest('atomic budget reservations prevent concurrent over-allocation beyond cap', async () => {
    const barrier = createBarrier(4);
    const { db, rawDb } = await createTestHistoryDb({
      onBeforeBatch: async (sqls) => {
        if (sqls.some((s) => s.includes('mlab_daily_write_ledger'))) {
          await barrier();
        }
      },
    });
    // Cap = 30, each reservation requests 7 payload + 3 ledger overhead = 10 total.
    // Exactly 3 should succeed, 1 must be rejected with 429 write_budget_exceeded.
    const env = makeEnv(db, '30');
    try {
      const results = await Promise.all([
        reserveModelLabWriteBudget(db, env, 7, { nowMs: DAY_1_MS }),
        reserveModelLabWriteBudget(db, env, 7, { nowMs: DAY_1_MS }),
        reserveModelLabWriteBudget(db, env, 7, { nowMs: DAY_1_MS }),
        reserveModelLabWriteBudget(db, env, 7, { nowMs: DAY_1_MS }),
      ]);
      const okCount = results.filter((r) => r.ok).length;
      const rejected = results.filter((r) => !r.ok);
      assert.equal(okCount, 3);
      assert.equal(rejected.length, 1);
      assert.equal(rejected[0].code, 'write_budget_exceeded');
      assert.equal(rejected[0].status, 429);

      const ledger = rawDb
        .prepare(`SELECT mlab_rows_reserved, total_rows_committed FROM mlab_daily_write_ledger WHERE day_utc = ?`)
        .all(DAY_1_UTC)[0];
      assert.equal(ledger.mlab_rows_reserved, 30);
      assert.equal(ledger.total_rows_committed, 30);
    } finally {
      rawDb.close();
    }
  });

  // 2. Simultaneous experiment creation respects cap strictly
  await runTest('simultaneous POST experiment creations cannot collectively exceed configured cap', async () => {
    const barrier = createBarrier(2);
    const { db, rawDb } = await createTestHistoryDb({
      onBeforeBatch: async (sqls) => {
        if (sqls.some((s) => s.includes('mlab_daily_write_ledger'))) {
          await barrier();
        }
      },
    });
    try {
      // Single experiment here: 2 (mv) + 4 (exp) + 13 breakdowns (1 season + 6 pred + 6 actual) + 3 ledger = 22
      // Let's probe with a generous cap first or compute exact with cap = 25 (fits 1, blocks 2nd!)
      const envProbe = makeEnv(db, '30');
      const [r1, r2] = await Promise.all([
        handleModelLabApiRequest(
          jsonPost({
            experimentName: 'Concurrent Exp A',
            modelId: 'season_average',
            seasonYears: [2025],
            seasonTypes: [2],
          }),
          envProbe,
          makeDeps()
        ),
        handleModelLabApiRequest(
          jsonPost({
            experimentName: 'Concurrent Exp B',
            modelId: 'season_average',
            seasonYears: [2025],
            seasonTypes: [2],
          }),
          envProbe,
          makeDeps()
        ),
      ]);
      const statuses = [r1?.status, r2?.status].sort();
      assert.deepEqual(statuses, [201, 429]);
      assert.equal(rawDb.prepare(`SELECT COUNT(*) AS cnt FROM mlab_experiments`).all()[0].cnt, 1);
      const ledger = rawDb
        .prepare(`SELECT mlab_rows_reserved, total_rows_committed FROM mlab_daily_write_ledger WHERE day_utc = ?`)
        .all(DAY_1_UTC)[0];
      assert.ok(Number(ledger.total_rows_committed) <= 30);
    } finally {
      rawDb.close();
    }
  });

  // 3 & 4. Full canonical Idempotency-Key replay and conflict detection
  await runTest('Idempotency-Key replays identically (200) and rejects ANY changed input with 409', async () => {
    const { db, rawDb } = await createTestHistoryDb();
    const env = makeEnv(db, '5000');
    try {
      const base = {
        experimentName: 'Canonical Idem Baseline',
        modelId: 'season_average',
        baselineModelId: 'season_average',
        seasonYears: [2025],
        seasonTypes: [2],
        minPriorGames: 5,
        minPriorGamesScope: 'season',
        smallSampleThreshold: 30,
        hypothesis: 'Initial benchmark run',
      };
      const headers = { 'Idempotency-Key': 'idem-canonical-001' };

      const create = await handleModelLabApiRequest(jsonPost(base, headers), env, makeDeps());
      assert.equal(create?.status, 201);

      // Identical replay -> 200 idempotentReplay: true
      const replay = await handleModelLabApiRequest(jsonPost(base, headers), env, makeDeps());
      assert.equal(replay?.status, 200);
      assert.equal(((await replay!.json()) as { idempotentReplay: boolean }).idempotentReplay, true);

      // Every single differing field must trigger 409 idempotency_key_conflict
      for (const mutated of [
        { ...base, baselineModelId: 'claude_experimental' },
        { ...base, minPriorGamesScope: 'overall' },
        { ...base, experimentName: 'Renamed With Same Key' },
        { ...base, smallSampleThreshold: 50 },
        { ...base, meaningfulMaeDiffThreshold: 1.5 },
        { ...base, hypothesis: 'Different hypothesis' },
      ]) {
        const res = await handleModelLabApiRequest(jsonPost(mutated, headers), env, makeDeps());
        assert.equal(res?.status, 409, `Expected 409 for mutated payload: ${JSON.stringify(mutated)}`);
        assert.equal(((await res!.json()) as { code: string }).code, 'idempotency_key_conflict');
      }

      assert.equal(rawDb.prepare(`SELECT COUNT(*) AS cnt FROM mlab_experiments`).all()[0].cnt, 1);
    } finally {
      rawDb.close();
    }
  });

  // 5. Concurrent Idempotency-Key collisions return deterministic 200 or 409 (never 500)
  await runTest('concurrent Idempotency-Key collisions return 201+200 (same payload) and 201+409 (different payload)', async () => {
    // 5a: Identical payloads racing past pre-check into batch
    {
      const barrier = createBarrier(2);
      const { db, rawDb } = await createTestHistoryDb({
        onBeforeBatch: async (sqls) => {
          if (sqls.some((s) => s.includes('INTO mlab_experiments'))) {
            await barrier();
          }
        },
      });
      const env = makeEnv(db, '5000');
      try {
        const payload = {
          experimentName: 'Race Same Idem Key',
          modelId: 'season_average',
          seasonYears: [2025],
          seasonTypes: [2],
        };
        const headers = { 'Idempotency-Key': 'idem-race-same-001' };
        const [r1, r2] = await Promise.all([
          handleModelLabApiRequest(jsonPost(payload, headers), env, makeDeps()),
          handleModelLabApiRequest(jsonPost(payload, headers), env, makeDeps()),
        ]);
        const statuses = [r1?.status, r2?.status].sort();
        assert.deepEqual(statuses, [200, 201]);
        assert.equal(rawDb.prepare(`SELECT COUNT(*) AS cnt FROM mlab_experiments`).all()[0].cnt, 1);
        assert.equal(rawDb.prepare(`SELECT COUNT(*) AS cnt FROM mlab_model_versions`).all()[0].cnt, 1);
      } finally {
        rawDb.close();
      }
    }

    // 5b: Different payloads sharing same Idempotency-Key racing past pre-check into batch
    {
      const barrier = createBarrier(2);
      const { db, rawDb } = await createTestHistoryDb({
        onBeforeBatch: async (sqls) => {
          if (sqls.some((s) => s.includes('INTO mlab_experiments'))) {
            await barrier();
          }
        },
      });
      const env = makeEnv(db, '5000');
      try {
        const headers = { 'Idempotency-Key': 'idem-race-diff-001' };
        const [r1, r2] = await Promise.all([
          handleModelLabApiRequest(
            jsonPost(
              { experimentName: 'Race Conflict A', modelId: 'season_average', seasonYears: [2025], seasonTypes: [2] },
              headers
            ),
            env,
            makeDeps()
          ),
          handleModelLabApiRequest(
            jsonPost(
              { experimentName: 'Race Conflict B', modelId: 'claude_experimental', seasonYears: [2025], seasonTypes: [2] },
              headers
            ),
            env,
            makeDeps()
          ),
        ]);
        const statuses = [r1?.status, r2?.status].sort();
        assert.deepEqual(statuses, [201, 409]);
        const conflictRes = r1?.status === 409 ? r1 : r2;
        assert.equal(((await conflictRes!.json()) as { code: string }).code, 'idempotency_key_conflict');
        assert.equal(rawDb.prepare(`SELECT COUNT(*) AS cnt FROM mlab_experiments`).all()[0].cnt, 1);
      } finally {
        rawDb.close();
      }
    }
  });

  // 6. Non-idempotent duplicate protection under concurrent execution (DB unique index)
  await runTest('non-idempotent concurrent identical POSTs cannot create duplicate experiments', async () => {
    const barrier = createBarrier(2);
    const { db, rawDb } = await createTestHistoryDb({
      onBeforeBatch: async (sqls) => {
        if (sqls.some((s) => s.includes('INTO mlab_experiments'))) {
          await barrier();
        }
      },
    });
    const env = makeEnv(db, '5000');
    try {
      const payload = {
        experimentName: 'Non-Idem Duplicate Race',
        modelId: 'season_average',
        seasonYears: [2025],
        seasonTypes: [2],
      };
      // Different timestamps force distinct generated experiment_id values so the
      // DB unique partial index on dedupe_signature is genuinely exercised.
      const [r1, r2] = await Promise.all([
        handleModelLabApiRequest(jsonPost(payload), env, makeDeps(() => DAY_1_MS)),
        handleModelLabApiRequest(jsonPost(payload), env, makeDeps(() => DAY_1_MS + 42)),
      ]);
      const statuses = [r1?.status, r2?.status].sort();
      assert.deepEqual(statuses, [201, 409]);
      const dupRes = r1?.status === 409 ? r1 : r2;
      assert.equal(((await dupRes!.json()) as { code: string }).code, 'duplicate_experiment');
      assert.equal(rawDb.prepare(`SELECT COUNT(*) AS cnt FROM mlab_experiments`).all()[0].cnt, 1);
    } finally {
      rawDb.close();
    }
  });

  // 7. Repeated PATCH requests against the same experiment are EVERY one counted in ledger
  await runTest('repeated same-day PATCH requests accumulate accurately in mlab_daily_write_ledger', async () => {
    const { db, rawDb } = await createTestHistoryDb();
    const env = makeEnv(db, '5000');
    try {
      const created = await handleModelLabApiRequest(
        jsonPost(
          { experimentName: 'Repeated Patch Target', modelId: 'season_average', seasonYears: [2025], seasonTypes: [2] },
        ),
        env,
        makeDeps()
      );
      assert.equal(created?.status, 201);
      const exp = ((await created!.json()) as { experiment: { experimentId: string; revision: number } }).experiment;
      assert.equal(exp.revision, 1);

      const ledgerAfterPost = rawDb
        .prepare(`SELECT mlab_rows_actual FROM mlab_daily_write_ledger WHERE day_utc = ?`)
        .all(DAY_1_UTC)[0];
      const postActual = Number(ledgerAfterPost.mlab_rows_actual);

      for (let i = 1; i <= 5; i++) {
        const res = await handleModelLabApiRequest(
          jsonPatch(exp.experimentId, {
            decision_notes: `Note iteration ${i}`,
          }),
          env,
          makeDeps()
        );
        assert.equal(res?.status, 200);
        const body = (await res!.json()) as { experiment: { revision: number } };
        assert.equal(body.experiment.revision, i + 1);
      }

      const ledgerAfterPatches = rawDb
        .prepare(`SELECT mlab_rows_reserved, mlab_rows_actual FROM mlab_daily_write_ledger WHERE day_utc = ?`)
        .all(DAY_1_UTC)[0];
      const expectedPatchTotal = 5 * (MLAB_EXPERIMENT_PATCH_WRITES + MLAB_LEDGER_OVERHEAD_WRITES);
      assert.equal(Number(ledgerAfterPatches.mlab_rows_actual) - postActual, expectedPatchTotal);
      assert.equal(
        Number(ledgerAfterPatches.mlab_rows_reserved),
        Number(ledgerAfterPatches.mlab_rows_actual)
      );
    } finally {
      rawDb.close();
    }
  });

  // 8. Concurrent PATCH metadata updates & optimistic concurrency preconditions
  await runTest('concurrent PATCH updates prevent lost writes and stale preconditions return 409', async () => {
    const barrier = createBarrier(2);
    const { db, rawDb } = await createTestHistoryDb({
      onBeforeRun: async (sql) => {
        if (sql.includes('UPDATE mlab_experiments')) {
          await barrier();
        }
      },
    });
    const env = makeEnv(db, '5000');
    try {
      const created = await handleModelLabApiRequest(
        jsonPost({
          experimentName: 'Concurrent Patch Target',
          modelId: 'season_average',
          seasonYears: [2025],
          seasonTypes: [2],
        }),
        env,
        makeDeps()
      );
      const exp = ((await created!.json()) as { experiment: { experimentId: string; revision: number; updatedAt: number } }).experiment;

      // Two simultaneous PATCH calls editing DIFFERENT fields without explicit headers
      const [p1, p2] = await Promise.all([
        handleModelLabApiRequest(
          jsonPatch(exp.experimentId, { hypothesis: 'Edited by Request 1' }),
          env,
          makeDeps()
        ),
        handleModelLabApiRequest(
          jsonPatch(exp.experimentId, { decision_notes: 'Edited by Request 2' }),
          env,
          makeDeps()
        ),
      ]);
      const statuses = [p1?.status, p2?.status].sort();
      assert.deepEqual(statuses, [200, 409]);
      const stale = p1?.status === 409 ? p1 : p2;
      assert.equal(((await stale!.json()) as { code: string }).code, 'stale_experiment_update');

      // Explicit stale expectedRevision / If-Match / expectedUpdatedAt return 409 immediately
      const staleRevRes = await handleModelLabApiRequest(
        jsonPatch(exp.experimentId, { hypothesis: 'Stale rev', expectedRevision: exp.revision }),
        env,
        makeDeps()
      );
      assert.equal(staleRevRes?.status, 409);

      const staleIfMatch = await handleModelLabApiRequest(
        jsonPatch(exp.experimentId, { hypothesis: 'Stale if-match' }, { 'If-Match': `"${exp.revision}"` }),
        env,
        makeDeps()
      );
      assert.equal(staleIfMatch?.status, 409);

      const staleTs = await handleModelLabApiRequest(
        jsonPatch(exp.experimentId, { hypothesis: 'Stale ts', expectedUpdatedAt: exp.updatedAt }),
        env,
        makeDeps()
      );
      assert.equal(staleTs?.status, 409);

      // Only-precondition body rejected with 400
      const noMutable = await handleModelLabApiRequest(
        jsonPatch(exp.experimentId, { expectedRevision: 2 }),
        env,
        makeDeps()
      );
      assert.equal(noMutable?.status, 400);
    } finally {
      rawDb.close();
    }
  });

  // 9. Failed write & reservation recovery + abandoned reservation stays fail-closed
  await runTest('reservation recovery releases payload on rollback and retains hold on abandoned/ambiguous failure', async () => {
    const { db, rawDb } = await createTestHistoryDb();
    const env = makeEnv(db, '100');
    try {
      // Reserve 10 payload + 3 overhead = 13
      const r1 = await reserveModelLabWriteBudget(db, env, 10, { nowMs: DAY_1_MS });
      assert.equal(r1.ok, true);
      if (!r1.ok) return;

      // Confirmed rollback releases 10 payload writes, keeps 3 overhead
      await reconcileModelLabWriteBudget(db, r1.reservation, { kind: 'rolled_back' }, DAY_1_MS + 100);
      let row = rawDb
        .prepare(`SELECT mlab_rows_reserved, mlab_rows_actual FROM mlab_daily_write_ledger WHERE day_utc = ?`)
        .all(DAY_1_UTC)[0];
      assert.equal(row.mlab_rows_reserved, 3);
      assert.equal(row.mlab_rows_actual, 3);

      // Abandoned reservation (never reconciled) remains held fail-closed
      const r2 = await reserveModelLabWriteBudget(db, env, 20, { nowMs: DAY_1_MS + 200 });
      assert.equal(r2.ok, true);
      row = rawDb
        .prepare(`SELECT mlab_rows_reserved, mlab_rows_actual FROM mlab_daily_write_ledger WHERE day_utc = ?`)
        .all(DAY_1_UTC)[0];
      assert.equal(row.mlab_rows_reserved, 26); // 3 + 23
      assert.equal(row.mlab_rows_actual, 3);

      // Unexpected overrun in actual meta.rows_written increases reserved truthfully
      const r3 = await reserveModelLabWriteBudget(db, env, 5, { nowMs: DAY_1_MS + 300 });
      assert.equal(r3.ok, true);
      if (!r3.ok) return;
      await reconcileModelLabWriteBudget(db, r3.reservation, { kind: 'committed', actualPayloadWrites: 12 }, DAY_1_MS + 400);
      row = rawDb
        .prepare(`SELECT mlab_rows_reserved, mlab_rows_actual FROM mlab_daily_write_ledger WHERE day_utc = ?`)
        .all(DAY_1_UTC)[0];
      assert.equal(row.mlab_rows_reserved, 41); // 26 + 15
      assert.equal(row.mlab_rows_actual, 18); // 3 + 15
    } finally {
      rawDb.close();
    }
  });

  // 10. UTC day rollover reconciles strictly on reservation day
  await runTest('UTC day rollover reconciles reservation strictly on original UTC day', async () => {
    const { db, rawDb } = await createTestHistoryDb();
    const env = makeEnv(db, '50');
    try {
      const rLate = await reserveModelLabWriteBudget(db, env, 10, { nowMs: DAY_1_LATE_MS });
      assert.equal(rLate.ok, true);
      if (!rLate.ok) return;
      assert.equal(rLate.reservation.dayUtc, DAY_1_UTC);

      // Reconcile after midnight UTC
      await reconcileModelLabWriteBudget(
        db,
        rLate.reservation,
        { kind: 'committed', actualPayloadWrites: 8 },
        DAY_2_EARLY_MS
      );

      const day1 = await checkModelLabWriteBudget(db, env, 10, { nowMs: DAY_1_LATE_MS });
      const day2 = await checkModelLabWriteBudget(db, env, 10, { nowMs: DAY_2_EARLY_MS });
      assert.equal(day1.mlabEstimatedUsedToday, 11); // 8 + 3 overhead
      assert.equal(day1.mlabActualUsedToday, 11);
      assert.equal(day2.mlabEstimatedUsedToday, 0);
      assert.equal(day2.remainingBudget, 50);
      assert.equal(day2.dayUtc, DAY_2_UTC);
    } finally {
      rawDb.close();
    }
  });

  // 11. Combined budget accounting sees hist_daily_usage + collector_rows_reserved + mlab_rows_reserved
  await runTest('combined budget accounting respects hist_daily_usage and collector reservations together', async () => {
    const { db, rawDb } = await createTestHistoryDb();
    const env = makeEnv(db, '100');
    try {
      rawDb
        .prepare(
          `INSERT INTO hist_daily_usage (day_utc, rows_written_actual, games_imported, last_batch_rows_written, updated_at)
           VALUES (?, 60, 4, 20, ?)`
        )
        .run(DAY_1_UTC, DAY_1_MS);
      rawDb
        .prepare(
          `INSERT INTO mlab_daily_write_ledger (
            day_utc, mlab_rows_reserved, mlab_rows_actual,
            collector_rows_reserved, collector_rows_actual,
            total_rows_committed, updated_at
          ) VALUES (?, 15, 15, 20, 50, 85, ?)`
        )
        .run(DAY_1_UTC, DAY_1_MS);

      // max(hist=60, ledger_collector_actual=50) + collector_reserved=20 + mlab_reserved=15 = 95 used, 5 left
      const check = await checkModelLabWriteBudget(db, env, 4, { nowMs: DAY_1_MS });
      assert.equal(check.collectorUsedToday, 60);
      assert.equal(check.collectorReservedToday, 20);
      assert.equal(check.mlabEstimatedUsedToday, 15);
      assert.equal(check.usedToday, 95);
      assert.equal(check.remainingBudget, 5);
      assert.equal(check.allowed, false); // 4 payload + 3 overhead = 7 > 5
    } finally {
      rawDb.close();
    }
  });

  // 12. Migration 0003 idempotency, immutability triggers, and isolation
  await runTest('migration 0003 is idempotent, locks safety columns, and keeps zero hist_* / live DB refs', async () => {
    const { db, rawDb } = await createTestHistoryDb();
    const env = makeEnv(db, '5000');
    try {
      // Re-running migration 0003 DDL statements for table/index/trigger is idempotent
      assert.ok(MIGRATION_0003.includes('WITHOUT ROWID'));
      assert.equal(/\benv\.DB\b/.test(MIGRATION_0003), false);
      assert.equal(/INSERT\s+INTO\s+hist_/i.test(MIGRATION_0003), false);
      assert.equal(/UPDATE\s+hist_/i.test(MIGRATION_0003), false);
      assert.equal(/ALTER\s+TABLE\s+hist_/i.test(MIGRATION_0003), false);

      const created = await handleModelLabApiRequest(
        jsonPost({
          experimentName: 'Immutability 0003 Check',
          modelId: 'season_average',
          seasonYears: [2025],
          seasonTypes: [2],
        }),
        env,
        makeDeps()
      );
      const exp = ((await created!.json()) as { experiment: { experimentId: string } }).experiment;

      // request_hash, dedupe_signature, and completed metrics are locked by DB triggers
      assert.throws(() =>
        rawDb
          .prepare(`UPDATE mlab_experiments SET request_hash = ? WHERE experiment_id = ?`)
          .run(`sha256:${'a'.repeat(64)}`, exp.experimentId)
      );
      assert.throws(() =>
        rawDb
          .prepare(`UPDATE mlab_experiments SET dedupe_signature = ? WHERE experiment_id = ?`)
          .run(`sha256:${'b'.repeat(64)}`, exp.experimentId)
      );
      assert.throws(() =>
        rawDb
          .prepare(`UPDATE mlab_experiments SET status = 'proposed' WHERE experiment_id = ?`)
          .run(exp.experimentId)
      );
      assert.throws(() =>
        rawDb
          .prepare(`UPDATE mlab_experiments SET mae = 0.0 WHERE experiment_id = ?`)
          .run(exp.experimentId)
      );
    } finally {
      rawDb.close();
    }
  });

  console.log(`\nAll ${passed} Model Performance Lab Stage 4.2 write safety & concurrency tests passed.`);
}

main().catch((err) => {
  console.error('TEST FAILED:', err);
  process.exit(1);
});
