import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import type {
  WorkerD1Database,
  WorkerD1PreparedStatement,
  WorkerD1Result,
  WorkerEnv,
} from '../worker/types';
import { getHistoryOverview, handleHistoryApiRequest } from '../worker/history';
import {
  fetchHistoryOverview,
  HistoryApiError,
  isHistoryOverviewEmpty,
} from '../src/lib/historyApi';
import type { HistoryOverviewResponse } from '../src/types';

interface NodeSqliteStatement {
  all(...params: unknown[]): Array<Record<string, unknown>>;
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

async function createRealSchemaSqliteD1(): Promise<{
  db: WorkerD1Database;
  rawDb: NodeSqliteDatabase;
}> {
  const mod = (await import('node:sqlite' as string)) as {
    DatabaseSync: new (path: string) => NodeSqliteDatabase;
  };
  const rawDb = new mod.DatabaseSync(':memory:');
  rawDb.exec(SCHEMA_SQL);

  const makePrepared = (
    query: string,
    bindings: unknown[]
  ): WorkerD1PreparedStatement => ({
    bind(...values: unknown[]) {
      return makePrepared(query, values);
    },
    async first<T = Record<string, unknown>>() {
      const rows = rawDb.prepare(query).all(...bindings) as T[];
      return rows[0] ?? null;
    },
    async run<T = Record<string, unknown>>() {
      throw new Error(`Read-only history test blocked non-SELECT run(): ${query}`);
    },
    async all<T = Record<string, unknown>>() {
      const trimmed = query.trim().toUpperCase();
      assert.ok(
        trimmed.startsWith('SELECT'),
        `Expected read-only SELECT query, got: ${query}`
      );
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

  return { db, rawDb };
}

function createFailIfCalledLiveDb(): WorkerD1Database {
  return {
    prepare() {
      throw new Error('SECURITY VIOLATION: live DB binding must never be queried by Stats Lab');
    },
    async batch() {
      throw new Error('SECURITY VIOLATION: live DB binding must never be batched by Stats Lab');
    },
  };
}

function createMockAssetsBinding() {
  return {
    async fetch() {
      return new Response('assets');
    },
  };
}

async function runTests(): Promise<void> {
  // 1. Auth & method enforcement tests
  {
    const { db, rawDb } = await createRealSchemaSqliteD1();
    try {
      const env: WorkerEnv = {
        ASSETS: createMockAssetsBinding(),
        DB: createFailIfCalledLiveDb(),
        HISTORY_DB: db,
        FIREBASE_PROJECT_ID: 'yodeling-spark-p8kj5',
      };

      // Non-GET rejected with 405
      const postRes = await handleHistoryApiRequest(
        new Request('https://example.com/api/history/overview', {
          method: 'POST',
          headers: { Authorization: 'Bearer valid-token' },
        }),
        env,
        {
          verifyIdToken: async () => ({
            uid: 'u1',
            email: 'user@example.com',
            emailVerified: true,
            expMs: Date.now() + 60_000,
          }),
        }
      );
      assert.equal(postRes?.status, 405);
      assert.equal(postRes?.headers.get('Allow'), 'GET');

      // Missing bearer token -> 401
      const noAuthRes = await handleHistoryApiRequest(
        new Request('https://example.com/api/history/overview', { method: 'GET' }),
        env
      );
      assert.equal(noAuthRes?.status, 401);
      const noAuthBody = (await noAuthRes?.json()) as { code: string };
      assert.equal(noAuthBody.code, 'auth_required');

      // Invalid/expired token -> 401
      const invalidAuthRes = await handleHistoryApiRequest(
        new Request('https://example.com/api/history/overview', {
          method: 'GET',
          headers: { Authorization: 'Bearer bad-token' },
        }),
        env,
        {
          verifyIdToken: async () => {
            throw new Error('Firebase ID token expired');
          },
        }
      );
      assert.equal(invalidAuthRes?.status, 401);
      const invalidAuthBody = (await invalidAuthRes?.json()) as { code: string };
      assert.equal(invalidAuthBody.code, 'auth_invalid');

      // Unverified email -> 403
      const unverifiedRes = await handleHistoryApiRequest(
        new Request('https://example.com/api/history/overview', {
          method: 'GET',
          headers: { Authorization: 'Bearer unverified-token' },
        }),
        env,
        {
          verifyIdToken: async () => ({
            uid: 'u2',
            email: 'unverified@example.com',
            emailVerified: false,
            expMs: Date.now() + 60_000,
          }),
        }
      );
      assert.equal(unverifiedRes?.status, 403);
      const unverifiedBody = (await unverifiedRes?.json()) as { code: string };
      assert.equal(unverifiedBody.code, 'email_unverified');

      // Unknown history route -> 404
      const notFoundRes = await handleHistoryApiRequest(
        new Request('https://example.com/api/history/unknown', {
          method: 'GET',
          headers: { Authorization: 'Bearer valid-token' },
        }),
        env,
        {
          verifyIdToken: async () => ({
            uid: 'u1',
            email: 'user@example.com',
            emailVerified: true,
            expMs: Date.now() + 60_000,
          }),
        }
      );
      assert.equal(notFoundRes?.status, 404);
    } finally {
      rawDb.close();
    }
  }

  // 2. Database unavailable (HISTORY_DB unbound, live DB present -> must return 503 and never touch DB)
  {
    const envWithoutHistoryDb: WorkerEnv = {
      ASSETS: createMockAssetsBinding(),
      DB: createFailIfCalledLiveDb(),
      FIREBASE_PROJECT_ID: 'yodeling-spark-p8kj5',
    };
    const res = await handleHistoryApiRequest(
      new Request('https://example.com/api/history/overview', {
        method: 'GET',
        headers: { Authorization: 'Bearer valid-token' },
      }),
      envWithoutHistoryDb,
      {
        verifyIdToken: async () => ({
          uid: 'u1',
          email: 'user@example.com',
          emailVerified: true,
          expMs: Date.now() + 60_000,
        }),
      }
    );
    assert.equal(res?.status, 503);
    const body = (await res?.json()) as { code: string };
    assert.equal(body.code, 'history_db_unavailable');
  }

  // 3. Empty database returns explicit zeroes & empty arrays (no invented data)
  {
    const { db, rawDb } = await createRealSchemaSqliteD1();
    try {
      const env: WorkerEnv = {
        ASSETS: createMockAssetsBinding(),
        DB: createFailIfCalledLiveDb(),
        HISTORY_DB: db,
        FIREBASE_PROJECT_ID: 'yodeling-spark-p8kj5',
      };
      const res = await handleHistoryApiRequest(
        new Request('https://example.com/api/history/overview', {
          method: 'GET',
          headers: { Authorization: 'Bearer valid-token' },
        }),
        env,
        {
          verifyIdToken: async () => ({
            uid: 'u1',
            email: 'user@example.com',
            emailVerified: true,
            expMs: Date.now() + 60_000,
          }),
          nowMs: () => 1_760_000_000_000,
        }
      );
      assert.equal(res?.status, 200);
      const data = (await res?.json()) as HistoryOverviewResponse;
      assert.equal(data.totals.gamesCollected, 0);
      assert.equal(data.totals.playerGameRows, 0);
      assert.equal(data.totals.seasonsAvailable, 0);
      assert.equal(data.totals.earliestGameDay, null);
      assert.equal(data.totals.latestGameDay, null);
      assert.deepEqual(data.queue, {
        pending: 0,
        imported: 0,
        retryableErrors: 0,
        permanentErrors: 0,
        skippedNonFinal: 0,
        totalQueued: 0,
      });
      assert.deepEqual(data.playerRecords, {
        total: 0,
        played: 0,
        completePlayed: 0,
        incompletePlayed: 0,
        dnp: 0,
        unknown: 0,
      });
      assert.deepEqual(data.seasons, []);
      assert.equal(data.lastSuccessfulImport, null);
      assert.equal(data.latestRun, null);
      assert.equal(isHistoryOverviewEmpty(data), true);
    } finally {
      rawDb.close();
    }
  }

  // 4. Queue categorisation, season progress, player record completeness & run selection
  {
    const { db, rawDb } = await createRealSchemaSqliteD1();
    try {
      const now = 1_760_000_000_000;

      // Teams
      rawDb.exec(`
        INSERT INTO hist_teams (team_id, abbr, display_name, slug, updated_at) VALUES
          ('13', 'LAL', 'Los Angeles Lakers', 'los-angeles-lakers', ${now}),
          ('9', 'GSW', 'Golden State Warriors', 'golden-state-warriors', ${now});
      `);

      // Games across 2 seasons (2025-26 -> 2026: 1 regular + 1 play-in; 2024-25 -> 2025: 1 regular + 1 playoff)
      rawDb.exec(`
        INSERT INTO hist_games (
          event_id, game_date_utc, game_day_us, season_year, season_type, is_cup_final,
          home_team_id, away_team_id, home_score, away_score, margin, winner_team_id,
          status_name, status_state, completed, collected_at, updated_at
        ) VALUES
          ('401800001', '2025-11-05T03:00Z', '2025-11-04', 2026, 2, 0, '13', '9', 112, 108, 4, '13', 'STATUS_FINAL', 'post', 1, ${now}, ${now}),
          ('401800002', '2026-04-16T02:00Z', '2026-04-15', 2026, 5, 0, '9', '13', 104, 99, 5, '9', 'STATUS_FINAL', 'post', 1, ${now}, ${now}),
          ('401700001', '2025-01-20T03:00Z', '2025-01-19', 2025, 2, 0, '13', '9', 120, 115, 5, '13', 'STATUS_FINAL', 'post', 1, ${now}, ${now}),
          ('401700002', '2025-04-28T02:00Z', '2025-04-27', 2025, 3, 0, '9', '13', 101, 98, 3, '9', 'STATUS_FINAL', 'post', 1, ${now}, ${now});
      `);

      // Player game rows: 2 complete played, 1 incomplete played, 1 normal DNP, 1 unknown
      rawDb.exec(`
        INSERT INTO hist_player_game_stats (
          event_id, player_id, team_id, opp_team_id, is_home, game_date_utc, season_year, season_type,
          player_status, did_not_play, starter, ejected, espn_active_flag, raw_reason, min_raw,
          stats_complete, values_complete, missing_required_fields, missing_optional_fields,
          min, pts, collected_at, updated_at
        ) VALUES
          ('401800001', '101', '13', '9', 1, '2025-11-05T03:00Z', 2026, 2, 'played', 0, 1, 0, 1, NULL, NULL, 1, 1, '[]', '[]', 34.0, 28, ${now}, ${now}),
          ('401800001', '102', '9', '13', 0, '2025-11-05T03:00Z', 2026, 2, 'played', 0, 1, 0, 1, NULL, NULL, 1, 1, '[]', '[]', 31.0, 24, ${now}, ${now}),
          ('401800002', '103', '9', '13', 1, '2026-04-16T02:00Z', 2026, 5, 'played', 0, 1, 0, 1, NULL, NULL, 1, 0, '["pts"]', '[]', 22.0, NULL, ${now}, ${now}),
          ('401700001', '104', '13', '9', 1, '2025-01-20T03:00Z', 2025, 2, 'dnp', 1, 0, 0, 0, 'DNP - Rest', '--', 0, 0, '[]', '[]', NULL, NULL, ${now}, ${now}),
          ('401700002', '105', '9', '13', 1, '2025-04-28T02:00Z', 2025, 3, 'unknown', NULL, 0, 0, NULL, 'Unclear status', NULL, 0, 0, '[]', '[]', NULL, NULL, ${now}, ${now});
      `);

      // Queue rows:
      // 2026 (2025-26):
      //   - 401800001 (type 2): imported (STATUS_FINAL)
      //   - 401800002 (type 5): imported (STATUS_FINAL)
      //   - 401800003 (type 2): pending (STATUS_FINAL) -> counts in pending AND eligibleFinal
      //   - 401800004 (type 3): error (STATUS_FINAL) -> counts in retryableErrors AND eligibleFinal
      //   - 401800005 (type 2): skipped_nonfinal (STATUS_POSTPONED) -> counts ONLY in skippedNonFinal & nonFinalOrPostponed (NOT pending, NOT failed, NOT eligibleFinal)
      //   - 401800006 (type 2): pending (STATUS_POSTPONED) -> counts in pending queue, NOT eligibleFinal, NOT failed
      // 2025 (2024-25):
      //   - 401700001 (type 2): imported (STATUS_FINAL)
      //   - 401700002 (type 3): imported (STATUS_FINAL)
      //   - 401700003 (type 3): permanent_error (STATUS_FINAL) -> counts in permanentErrors AND eligibleFinal
      //   - 401700004 (type 2): error (STATUS_POSTPONED) -> excluded from failed imports & eligibleFinal
      //   - 401700005 (type 2): skipped_nonfinal (preseason_excluded) -> skippedNonFinal only
      rawDb.exec(`
        INSERT INTO hist_game_queue (
          event_id, discovered_season_year, discovered_season_type, scheduled_date_utc, schedule_status,
          state, attempts, last_http_status, last_error, next_retry_at, updated_at
        ) VALUES
          ('401800001', 2026, 2, '2025-11-05T03:00Z', 'STATUS_FINAL', 'imported', 1, 200, NULL, 0, ${now}),
          ('401800002', 2026, 5, '2026-04-16T02:00Z', 'STATUS_FINAL', 'imported', 1, 200, NULL, 0, ${now}),
          ('401800003', 2026, 2, '2025-11-07T03:00Z', 'STATUS_FINAL', 'pending', 0, NULL, NULL, 0, ${now}),
          ('401800004', 2026, 3, '2026-05-01T02:00Z', 'STATUS_FINAL', 'error', 1, 503, 'http_503', ${now + 60_000}, ${now}),
          ('401800005', 2026, 2, '2025-11-10T03:00Z', 'STATUS_POSTPONED', 'skipped_nonfinal', 0, 200, 'nonfinal', 0, ${now}),
          ('401800006', 2026, 2, '2025-11-11T03:00Z', 'STATUS_POSTPONED', 'pending', 0, NULL, NULL, 0, ${now}),
          ('401700001', 2025, 2, '2025-01-20T03:00Z', 'STATUS_FINAL', 'imported', 1, 200, NULL, 0, ${now}),
          ('401700002', 2025, 3, '2025-04-28T02:00Z', 'STATUS_FINAL', 'imported', 1, 200, NULL, 0, ${now}),
          ('401700003', 2025, 3, '2025-04-30T02:00Z', 'STATUS_FINAL', 'permanent_error', 5, 404, 'http_404', 0, ${now}),
          ('401700004', 2025, 2, '2025-01-25T03:00Z', 'STATUS_POSTPONED', 'error', 1, 500, 'postponed_quirk', 0, ${now}),
          ('401700005', 2025, 2, '2024-10-10T02:00Z', 'STATUS_FINAL', 'skipped_nonfinal', 0, 200, 'preseason_excluded', 0, ${now});
      `);

      // Collection runs:
      //   1. Older completed backfill (lastSuccessfulImport should pick this)
      //   2. Newer completed discover with 0 imported (must NOT mask backfill)
      //   3. Newest paused_quota backfill (latestRun should pick this)
      rawDb.exec(`
        INSERT INTO hist_collection_runs (
          run_id, mode, started_at, finished_at, games_discovered, games_imported, games_skipped, games_errored, rows_written_actual, status
        ) VALUES
          ('run_backfill_ok', 'backfill', ${now - 30_000}, ${now - 25_000}, 4, 4, 1, 0, 320, 'completed'),
          ('run_discover_ok', 'discover', ${now - 20_000}, ${now - 15_000}, 11, 0, 0, 0, 24, 'completed'),
          ('run_backfill_paused', 'backfill', ${now - 10_000}, ${now - 5_000}, 5, 2, 1, 1, 180, 'paused_quota');
      `);

      const overview = await getHistoryOverview(db, now);
      assert.equal(isHistoryOverviewEmpty(overview), false);

      assert.deepEqual(overview.totals, {
        gamesCollected: 4,
        playerGameRows: 5,
        seasonsAvailable: 2,
        earliestGameDay: '2025-01-19',
        latestGameDay: '2026-04-15',
      });

      // Verify every queue state is distinct and postponed games never inflate errors
      assert.deepEqual(overview.queue, {
        pending: 2, // 401800003 + 401800006 (excludes skipped_nonfinal!)
        imported: 4,
        retryableErrors: 1, // 401800004 (excludes 401700004 STATUS_POSTPONED!)
        permanentErrors: 1, // 401700003
        skippedNonFinal: 2, // 401800005 + 401700005
        totalQueued: 11,
      });

      // Verify incomplete & unknown reported separately from normal DNP
      assert.deepEqual(overview.playerRecords, {
        total: 5,
        played: 3,
        completePlayed: 2,
        incompletePlayed: 1,
        dnp: 1,
        unknown: 1,
      });

      // Verify season progress math (newest season first)
      assert.equal(overview.seasons.length, 2);
      const s2026 = overview.seasons[0];
      assert.equal(s2026.seasonYear, 2026);
      assert.equal(s2026.seasonLabel, '2025-26');
      assert.equal(s2026.imported, 2); // 401800001 + 401800002
      assert.equal(s2026.eligibleFinal, 4); // 401800001, 401800002, 401800003, 401800004 (excludes 401800005 & 401800006)
      assert.equal(s2026.progressPct, 50);
      assert.equal(s2026.nonFinalOrPostponed, 2);
      assert.deepEqual(s2026.regular, { imported: 1, eligibleFinal: 2 });
      assert.deepEqual(s2026.playoffs, { imported: 0, eligibleFinal: 1 });
      assert.deepEqual(s2026.playIn, { imported: 1, eligibleFinal: 1 });

      const s2025 = overview.seasons[1];
      assert.equal(s2025.seasonYear, 2025);
      assert.equal(s2025.seasonLabel, '2024-25');
      assert.equal(s2025.imported, 2); // 401700001 + 401700002
      assert.equal(s2025.eligibleFinal, 3); // 401700001, 401700002, 401700003 (excludes 401700004 postponed & 401700005 preseason)
      assert.equal(s2025.progressPct, 66.7);
      assert.deepEqual(s2025.regular, { imported: 1, eligibleFinal: 1 });
      assert.deepEqual(s2025.playoffs, { imported: 1, eligibleFinal: 2 });
      assert.deepEqual(s2025.playIn, { imported: 0, eligibleFinal: 0 });

      // Verify run reporting
      assert.equal(overview.lastSuccessfulImport?.runId, 'run_backfill_ok');
      assert.equal(overview.latestRun?.runId, 'run_backfill_paused');
    } finally {
      rawDb.close();
    }
  }

  // 5. Frontend API client tests (auth missing, 401/403, 503 unavailable, invalid HTML, network, 200 ok)
  {
    await assert.rejects(
      () =>
        fetchHistoryOverview({
          getToken: async () => null,
        }),
      (err: unknown) =>
        err instanceof HistoryApiError && err.kind === 'auth' && err.status === 401
    );

    await assert.rejects(
      () =>
        fetchHistoryOverview({
          getToken: async () => 'tok',
          fetchImpl: async () =>
            new Response(JSON.stringify({ error: 'Verified email required', code: 'email_unverified' }), {
              status: 403,
              headers: { 'Content-Type': 'application/json' },
            }),
        }),
      (err: unknown) =>
        err instanceof HistoryApiError && err.kind === 'auth' && err.status === 403
    );

    await assert.rejects(
      () =>
        fetchHistoryOverview({
          getToken: async () => 'tok',
          fetchImpl: async () =>
            new Response(
              JSON.stringify({ error: 'DB unbound', code: 'history_db_unavailable' }),
              {
                status: 503,
                headers: { 'Content-Type': 'application/json' },
              }
            ),
        }),
      (err: unknown) =>
        err instanceof HistoryApiError &&
        err.kind === 'unavailable' &&
        err.code === 'history_db_unavailable'
    );

    await assert.rejects(
      () =>
        fetchHistoryOverview({
          getToken: async () => 'tok',
          fetchImpl: async () =>
            new Response('<!doctype html><html><body>SPA fallback</body></html>', {
              status: 200,
              headers: { 'Content-Type': 'text/html' },
            }),
        }),
      (err: unknown) => err instanceof HistoryApiError && err.kind === 'unavailable'
    );

    await assert.rejects(
      () =>
        fetchHistoryOverview({
          getToken: async () => 'tok',
          fetchImpl: async () => {
            throw new TypeError('Failed to fetch');
          },
        }),
      (err: unknown) => err instanceof HistoryApiError && err.kind === 'network'
    );

    const samplePayload: HistoryOverviewResponse = {
      generatedAt: 1_760_000_000_000,
      totals: {
        gamesCollected: 14,
        playerGameRows: 388,
        seasonsAvailable: 5,
        earliestGameDay: '2021-10-19',
        latestGameDay: '2026-04-12',
      },
      queue: {
        pending: 0,
        imported: 14,
        retryableErrors: 0,
        permanentErrors: 0,
        skippedNonFinal: 1,
        totalQueued: 15,
      },
      playerRecords: {
        total: 388,
        played: 310,
        completePlayed: 310,
        incompletePlayed: 0,
        dnp: 78,
        unknown: 0,
      },
      seasons: [],
      lastSuccessfulImport: null,
      latestRun: null,
    };

    let capturedAuthHeader: string | null = null;
    let capturedMethod = '';
    const okResult = await fetchHistoryOverview({
      getToken: async () => 'firebase-id-token-123',
      fetchImpl: async (_input, init) => {
        capturedMethod = init?.method || '';
        const headers = new Headers(init?.headers);
        capturedAuthHeader = headers.get('Authorization');
        return new Response(JSON.stringify(samplePayload), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      },
    });
    assert.equal(capturedMethod, 'GET');
    assert.equal(capturedAuthHeader, 'Bearer firebase-id-token-123');
    assert.equal(okResult.totals.gamesCollected, 14);
  }

  // 6. Security, wiring, and mobile-first static checks
  {
    const wranglerRaw = fs.readFileSync(path.resolve('wrangler.jsonc'), 'utf-8');
    const wrangler = JSON.parse(wranglerRaw) as {
      d1_databases: Array<{ binding: string; database_name: string; database_id: string }>;
    };
    const liveDb = wrangler.d1_databases.find((d) => d.binding === 'DB');
    const histDb = wrangler.d1_databases.find((d) => d.binding === 'HISTORY_DB');
    assert.equal(liveDb?.database_id, '99dc6e92-c0f8-457c-8422-e392b93c21d4');
    assert.equal(histDb?.database_id, 'ce896b72-bf03-451b-ac13-0ed3149fc4be');

    const workerHistorySrc = fs.readFileSync(path.resolve('worker/history.ts'), 'utf-8');
    assert.ok(!workerHistorySrc.includes('env.DB'), 'worker/history.ts must never reference env.DB');
    assert.ok(
      !workerHistorySrc.includes('99dc6e92-c0f8-457c-8422-e392b93c21d4'),
      'worker/history.ts must never reference live DB UUID'
    );
    assert.ok(
      !/\b(INSERT|UPDATE|DELETE|DROP|ALTER|CREATE|REPLACE)\b/.test(workerHistorySrc) &&
        !/\b(INSERT\s+INTO|UPDATE\s+[a-z_]+\s+SET|DELETE\s+FROM|DROP\s+TABLE|ALTER\s+TABLE|CREATE\s+TABLE|REPLACE\s+INTO)\b/i.test(
          workerHistorySrc
        ),
      'worker/history.ts must remain strictly read-only SELECT'
    );

    const screenSrc = fs.readFileSync(path.resolve('src/screens/StatsLabScreen.tsx'), 'utf-8');
    assert.ok(screenSrc.includes('grid-cols-2'), 'StatsLabScreen must use 2-column KPI grid');
    assert.ok(screenSrc.includes('min-h-[44px]'), 'StatsLabScreen must enforce 44px touch targets');
    assert.ok(!screenSrc.includes('<table'), 'StatsLabScreen must not render wide HTML tables');
    assert.ok(!screenSrc.includes('overflow-x-auto'), 'StatsLabScreen must avoid horizontal scroll containers');
    assert.ok(screenSrc.includes('dark:bg-[#141922]'), 'StatsLabScreen must support dark mode');

    const appSrc = fs.readFileSync(path.resolve('src/App.tsx'), 'utf-8');
    assert.ok(appSrc.includes("8: 'Stats Lab'"), 'App.tsx must register Stage 8 title');
    assert.ok(appSrc.includes('<StatsLabScreen'), 'App.tsx must render StatsLabScreen at Stage 8');
    const bottomNavMatch = appSrc.match(/aria-label="Primary navigation"[\s\S]*?<\/nav>/);
    assert.ok(bottomNavMatch, 'Primary bottom nav must remain intact');
    const tabMatches = bottomNavMatch[0].match(/\{ key: '/g) || [];
    assert.equal(tabMatches.length, 5, 'Existing 5 bottom tabs must remain unchanged');
  }

  console.log('ALL STATS LAB STAGE 1 OVERVIEW TESTS PASSED');
}

void runTests().catch((err) => {
  console.error(err);
  process.exit(1);
});
