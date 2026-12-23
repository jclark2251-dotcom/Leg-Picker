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
  getHistoryPlayerGames,
  getHistoryPlayerProfile,
  getHistoryPlayers,
  handleHistoryApiRequest,
} from '../worker/history';
import {
  fetchHistoryPlayerGames,
  fetchHistoryPlayerProfile,
  fetchHistoryPlayers,
  HistoryApiError,
} from '../src/lib/historyApi';
import type {
  HistoryPlayerGamesResponse,
  HistoryPlayerListResponse,
  HistoryPlayerProfileResponse,
} from '../src/types';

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
        trimmed.startsWith('SELECT') || trimmed.startsWith('WITH'),
        `Expected read-only SELECT/WITH query, got: ${query}`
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

const verifiedDeps = {
  verifyIdToken: async () => ({
    uid: 'u1',
    email: 'user@example.com',
    emailVerified: true,
    expMs: Date.now() + 60_000,
  }),
};

function seedPlayersData(rawDb: NodeSqliteDatabase): void {
  const now = 1_760_000_000_000;
  rawDb.exec(`
    INSERT INTO hist_teams (team_id, abbr, display_name, slug, updated_at) VALUES
      ('13', 'LAL', 'Los Angeles Lakers', 'los-angeles-lakers', ${now}),
      ('9', 'GSW', 'Golden State Warriors', 'golden-state-warriors', ${now}),
      ('2', 'BOS', 'Boston Celtics', 'boston-celtics', ${now});

    INSERT INTO hist_games (
      event_id, game_date_utc, game_day_us, season_year, season_type, is_cup_final,
      home_team_id, away_team_id, home_score, away_score, margin, winner_team_id,
      status_name, status_state, completed, collected_at, updated_at
    ) VALUES
      ('401800001', '2025-11-05T03:00Z', '2025-11-04', 2026, 2, 0, '13', '9', 112, 108, 4, '13', 'STATUS_FINAL', 'post', 1, ${now}, ${now}),
      ('401800002', '2025-11-12T03:00Z', '2025-11-11', 2026, 2, 0, '2', '13', 105, 110, 5, '13', 'STATUS_FINAL', 'post', 1, ${now}, ${now}),
      ('401800003', '2025-11-20T03:00Z', '2025-11-19', 2026, 2, 0, '13', '2', 118, 114, 4, '13', 'STATUS_FINAL', 'post', 1, ${now}, ${now}),
      ('401800004', '2026-04-16T02:00Z', '2026-04-15', 2026, 5, 0, '9', '13', 104, 99, 5, '9', 'STATUS_FINAL', 'post', 1, ${now}, ${now}),
      ('401700001', '2025-01-20T03:00Z', '2025-01-19', 2025, 2, 0, '13', '9', 120, 115, 5, '13', 'STATUS_FINAL', 'post', 1, ${now}, ${now}),
      ('401700002', '2025-04-28T02:00Z', '2025-04-27', 2025, 3, 0, '2', '9', 101, 98, 3, '2', 'STATUS_FINAL', 'post', 1, ${now}, ${now});

    -- Players:
    -- 1966: LeBron James (4 recorded in 2026 + 2025)
    -- 3975: Stephen Curry (4 recorded, newest date 2026-04-15)
    -- 4278073: Jayson Tatum (3 recorded, most recent 2025-11-19)
    -- 999999: Empty Player (in hist_players only, 0 stats rows -> MUST NOT appear)
    -- 5555: Luka 100% Test (special % char in name to test LIKE escaping)
    INSERT INTO hist_players (player_id, full_name, position, last_team_id, last_game_date, updated_at) VALUES
      ('1966', 'LeBron James', 'F', '13', '2026-04-16T02:00Z', ${now}),
      ('3975', 'Stephen Curry', 'G', '9', '2026-04-16T02:00Z', ${now}),
      ('4278073', 'Jayson Tatum', 'F', '2', '2025-11-20T03:00Z', ${now}),
      ('5555', 'Alex 100% Percent', 'G', '2', '2025-04-28T02:00Z', ${now}),
      ('999999', 'No Games Player', 'C', '13', NULL, ${now});

    -- LeBron James (1966):
    -- 2026:
    --   401800004 (2026-04-15, @ GSW): PLAYED, starter=1, min=36, pts=30, reb=8, ast=10, stl=2, blk=null, fgm=10, fga=20, tpm=2, tpa=5, ftm=8, fta=10
    --   401800003 (2025-11-19, vs BOS): PLAYED, starter=1, min=32, pts=20, reb=6, ast=6, stl=null, blk=null, fgm=8, fga=16, tpm=null, tpa=null, ftm=4, fta=4 (partial: stl, tpm/tpa, blk NULL -> NOT coerced to 0!)
    --   401800002 (2025-11-11, @ BOS): DNP ('DNP - Rest'), all 17 numeric stats NULL -> MUST NOT affect averages!
    --   401800001 (2025-11-04, vs GSW): UNKNOWN ('Contradictory minutes'), min=10, pts=4 -> MUST NOT affect averages!
    -- 2025:
    --   401700001 (2025-01-19, vs GSW): PLAYED, starter=0, min=28, pts=25, reb=7, ast=5, stl=0, blk=null, fgm=9, fga=14, tpm=3, tpa=5, ftm=4, fta=6
    INSERT INTO hist_player_game_stats (
      event_id, player_id, team_id, opp_team_id, is_home, game_date_utc, season_year, season_type,
      player_status, did_not_play, starter, ejected, espn_active_flag, raw_reason, min_raw,
      stats_complete, values_complete, missing_required_fields, missing_optional_fields,
      min, pts, fgm, fga, tpm, tpa, ftm, fta, reb, oreb, dreb, ast, tov, stl, blk, pf, plus_minus,
      collected_at, updated_at
    ) VALUES
      ('401800004', '1966', '13', '9', 0, '2026-04-16T02:00Z', 2026, 5, 'played', 0, 1, 0, 1, NULL, NULL, 1, 0, '["blk"]', '[]', 36, 30, 10, 20, 2, 5, 8, 10, 8, 1, 7, 10, 3, 2, NULL, 2, -5, ${now}, ${now}),
      ('401800003', '1966', '13', '2', 1, '2025-11-20T03:00Z', 2026, 2, 'played', 0, 1, 0, 1, NULL, NULL, 1, 0, '["stl","tpm","tpa","blk"]', '[]', 32, 20, 8, 16, NULL, NULL, 4, 4, 6, 1, 5, 6, 2, NULL, NULL, 1, 4, ${now}, ${now}),
      ('401800002', '1966', '13', '2', 0, '2025-11-12T03:00Z', 2026, 2, 'dnp', 1, 0, 0, 0, 'DNP - Rest', '--', 0, 0, '[]', '[]', NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, ${now}, ${now}),
      ('401800001', '1966', '13', '9', 1, '2025-11-05T03:00Z', 2026, 2, 'unknown', NULL, 0, 0, NULL, 'Contradictory minutes', NULL, 1, 1, '[]', '[]', 10, 4, 2, 4, 0, 1, 0, 0, 1, 0, 1, 1, 0, 0, 0, 1, 2, ${now}, ${now}),
      ('401700001', '1966', '13', '9', 1, '2025-01-20T03:00Z', 2025, 2, 'played', 0, 0, 0, 1, NULL, NULL, 1, 0, '["blk"]', '[]', 28, 25, 9, 14, 3, 5, 4, 6, 7, 2, 5, 5, 1, 0, NULL, 2, 5, ${now}, ${now}),

      -- Stephen Curry (3975): 2 games (2026 + 2025)
      ('401800004', '3975', '9', '13', 1, '2026-04-16T02:00Z', 2026, 5, 'played', 0, 1, 0, 1, NULL, NULL, 1, 1, '[]', '[]', 38, 35, 11, 22, 6, 13, 7, 7, 4, 0, 4, 6, 2, 1, 0, 2, 5, ${now}, ${now}),
      ('401700001', '3975', '9', '13', 0, '2025-01-20T03:00Z', 2025, 2, 'played', 0, 1, 0, 1, NULL, NULL, 1, 1, '[]', '[]', 34, 27, 9, 18, 5, 10, 4, 4, 3, 0, 3, 8, 3, 2, 0, 1, -5, ${now}, ${now}),

      -- Jayson Tatum (4278073): 3 games
      ('401800003', '4278073', '2', '13', 0, '2025-11-20T03:00Z', 2026, 2, 'played', 0, 1, 0, 1, NULL, NULL, 1, 1, '[]', '[]', 37, 29, 10, 21, 3, 8, 6, 7, 9, 2, 7, 5, 2, 1, 1, 2, -4, ${now}, ${now}),
      ('401800002', '4278073', '2', '13', 1, '2025-11-12T03:00Z', 2026, 2, 'played', 0, 1, 0, 1, NULL, NULL, 1, 1, '[]', '[]', 35, 24, 8, 19, 2, 7, 6, 6, 8, 1, 7, 4, 1, 0, 1, 3, -5, ${now}, ${now}),
      ('401700002', '4278073', '2', '9', 1, '2025-04-28T02:00Z', 2025, 3, 'played', 0, 1, 0, 1, NULL, NULL, 1, 1, '[]', '[]', 40, 31, 11, 22, 4, 9, 5, 6, 10, 2, 8, 6, 2, 2, 1, 2, 3, ${now}, ${now}),

      -- Alex 100% Percent (5555): 1 game
      ('401700002', '5555', '2', '9', 1, '2025-04-28T02:00Z', 2025, 3, 'played', 0, 0, 0, 1, NULL, NULL, 1, 1, '[]', '[]', 12, 6, 2, 5, 2, 4, 0, 0, 1, 0, 1, 2, 0, 0, 0, 1, 2, ${now}, ${now});
  `);
}

async function runTests(): Promise<void> {
  // 1. Auth, email verification, HTTP method & HISTORY_DB isolation
  {
    const { db, rawDb } = await createRealSchemaSqliteD1();
    try {
      seedPlayersData(rawDb);
      const env: WorkerEnv = {
        ASSETS: createMockAssetsBinding(),
        DB: createFailIfCalledLiveDb(),
        HISTORY_DB: db,
        FIREBASE_PROJECT_ID: 'yodeling-spark-p8kj5',
      };

      // Missing auth on all new routes -> 401
      for (const pathStr of [
        '/api/history/players',
        '/api/history/players/1966',
        '/api/history/players/1966/games',
      ]) {
        const res = await handleHistoryApiRequest(
          new Request(`https://example.com${pathStr}`, { method: 'GET' }),
          env
        );
        assert.equal(res?.status, 401);
      }

      // Unverified email -> 403
      const unverifiedRes = await handleHistoryApiRequest(
        new Request('https://example.com/api/history/players', {
          method: 'GET',
          headers: { Authorization: 'Bearer tok' },
        }),
        env,
        {
          verifyIdToken: async () => ({
            uid: 'u2',
            email: 'u2@example.com',
            emailVerified: false,
            expMs: Date.now() + 60_000,
          }),
        }
      );
      assert.equal(unverifiedRes?.status, 403);

      // Non-GET rejected with 405
      const postRes = await handleHistoryApiRequest(
        new Request('https://example.com/api/history/players/1966', {
          method: 'POST',
          headers: { Authorization: 'Bearer tok' },
        }),
        env,
        verifiedDeps
      );
      assert.equal(postRes?.status, 405);
      assert.equal(postRes?.headers.get('Allow'), 'GET');

      // HISTORY_DB missing -> 503 and live DB never touched
      const unboundRes = await handleHistoryApiRequest(
        new Request('https://example.com/api/history/players', {
          method: 'GET',
          headers: { Authorization: 'Bearer tok' },
        }),
        {
          ASSETS: createMockAssetsBinding(),
          DB: createFailIfCalledLiveDb(),
          FIREBASE_PROJECT_ID: 'yodeling-spark-p8kj5',
        },
        verifiedDeps
      );
      assert.equal(unboundRes?.status, 503);
    } finally {
      rawDb.close();
    }
  }

  // 2. Invalid player IDs and query parameter validation
  {
    const { db, rawDb } = await createRealSchemaSqliteD1();
    try {
      seedPlayersData(rawDb);
      const env: WorkerEnv = {
        ASSETS: createMockAssetsBinding(),
        DB: createFailIfCalledLiveDb(),
        HISTORY_DB: db,
        FIREBASE_PROJECT_ID: 'yodeling-spark-p8kj5',
      };

      const badRequests = [
        '/api/history/players?sort=invalid',
        '/api/history/players?page=0',
        '/api/history/players?page=-1',
        '/api/history/players?page=abc',
        '/api/history/players?pageSize=0',
        '/api/history/players?pageSize=51',
        `/api/history/players?q=${'a'.repeat(65)}`,
        '/api/history/players/abc',
        '/api/history/players/1966%20OR%201=1',
        '/api/history/players/1966/games?pageSize=100',
        '/api/history/players/1966?seasonYear=1999',
        '/api/history/players/1966?seasonYear=abc',
        '/api/history/players/1966/games?seasonYear=2101',
      ];
      for (const reqPath of badRequests) {
        const res = await handleHistoryApiRequest(
          new Request(`https://example.com${reqPath}`, {
            method: 'GET',
            headers: { Authorization: 'Bearer tok' },
          }),
          env,
          verifiedDeps
        );
        assert.equal(res?.status, 400, `Expected 400 for ${reqPath}, got ${res?.status}`);
      }

      // Unknown valid-format playerId -> 404 player_not_found (including 999999 with 0 game rows)
      for (const pid of ['888888', '999999']) {
        const profRes = await handleHistoryApiRequest(
          new Request(`https://example.com/api/history/players/${pid}`, {
            method: 'GET',
            headers: { Authorization: 'Bearer tok' },
          }),
          env,
          verifiedDeps
        );
        assert.equal(profRes?.status, 404);
        const gamesRes = await handleHistoryApiRequest(
          new Request(`https://example.com/api/history/players/${pid}/games`, {
            method: 'GET',
            headers: { Authorization: 'Bearer tok' },
          }),
          env,
          verifiedDeps
        );
        assert.equal(gamesRes?.status, 404);
      }
    } finally {
      rawDb.close();
    }
  }

  // 3. Player search, sorting, and incremental pagination
  {
    const { db, rawDb } = await createRealSchemaSqliteD1();
    try {
      seedPlayersData(rawDb);

      // Total must be 4 (excludes 999999 who has 0 records in hist_player_game_stats)
      const page1 = await getHistoryPlayers(db, {
        query: '',
        sort: 'games',
        page: 1,
        pageSize: 2,
      });
      assert.equal(page1.total, 4);
      assert.equal(page1.hasMore, true);
      assert.deepEqual(
        page1.items.map((p) => p.playerId),
        ['1966', '4278073'] // 5 games, then 3 games
      );
      assert.equal(page1.items[0].recordedGames, 5);
      assert.equal(page1.items[0].playedGames, 3);
      assert.equal(page1.items[0].teamAbbr, 'LAL');
      assert.equal(page1.items[0].position, 'F');
      assert.equal(page1.items[0].mostRecentGameDate, '2026-04-15');

      const page2 = await getHistoryPlayers(db, {
        query: '',
        sort: 'games',
        page: 2,
        pageSize: 2,
      });
      assert.equal(page2.hasMore, false);
      assert.deepEqual(
        page2.items.map((p) => p.playerId),
        ['3975', '5555'] // 2 games, then 1 game
      );

      // Sort by name
      const byName = await getHistoryPlayers(db, {
        query: '',
        sort: 'name',
        page: 1,
        pageSize: 10,
      });
      assert.deepEqual(
        byName.items.map((p) => p.fullName),
        ['Alex 100% Percent', 'Jayson Tatum', 'LeBron James', 'Stephen Curry']
      );

      // Search escaping % literal so "100%" matches ONLY "Alex 100% Percent", NOT everyone
      const percentSearch = await getHistoryPlayers(db, {
        query: '100%',
        sort: 'recent',
        page: 1,
        pageSize: 10,
      });
      assert.equal(percentSearch.total, 1);
      assert.equal(percentSearch.items[0].playerId, '5555');

      // Substring case-insensitive search
      const currySearch = await getHistoryPlayers(db, {
        query: 'curry',
        sort: 'recent',
        page: 1,
        pageSize: 10,
      });
      assert.equal(currySearch.total, 1);
      assert.equal(currySearch.items[0].playerId, '3975');
    } finally {
      rawDb.close();
    }
  }

  // 4. Player profile, season filtering, DNP/unknown exclusion, NULL handling, shooting % math
  {
    const { db, rawDb } = await createRealSchemaSqliteD1();
    try {
      seedPlayersData(rawDb);

      // LeBron All Seasons:
      // 3 played games (401800004, 401800003, 401700001), 1 DNP, 1 unknown = 5 recorded
      // Starts: 2 (401800004, 401800003; 401700001 starter=0)
      // MIN avg: (36 + 32 + 28) / 3 = 32.0 (DNP and unknown 10min MUST be excluded!)
      // PTS avg: (30 + 20 + 25) / 3 = 25.0 (unknown 4pts MUST be excluded!)
      // REB avg: (8 + 6 + 7) / 3 = 7.0
      // AST avg: (10 + 6 + 5) / 3 = 7.0
      // STL avg: (2 + 0) / 2 = 1.0 (401800003 stl IS NULL -> divides by 2, NOT 3!)
      // BLK avg: NULL on all 3 played games -> MUST be null (unknown blk=0 excluded!)
      // FG%: (10+8+9) / (20+16+14) = 27 / 50 = 54.0%
      // 3P%: (2+3) / (5+5) = 5 / 10 = 50.0% (401800003 tpm/tpa NULL skipped)
      // FT%: (8+4+4) / (10+4+6) = 16 / 20 = 80.0%
      const allProfile = await getHistoryPlayerProfile(db, '1966', null);
      assert.ok(allProfile);
      assert.equal(allProfile.player.fullName, 'LeBron James');
      assert.equal(allProfile.player.teamAbbr, 'LAL');
      assert.deepEqual(allProfile.availableSeasons, [
        { seasonYear: 2026, seasonLabel: '2025-26', recordedGames: 4, playedGames: 2 },
        { seasonYear: 2025, seasonLabel: '2024-25', recordedGames: 1, playedGames: 1 },
      ]);
      assert.deepEqual(allProfile.summary, {
        recordedGames: 5,
        playedGames: 3,
        dnpGames: 1,
        unknownGames: 1,
        gamesStarted: 2,
        minPerGame: 32.0,
        ptsPerGame: 25.0,
        rebPerGame: 7.0,
        astPerGame: 7.0,
        stlPerGame: 1.0,
        blkPerGame: null,
        fgPct: 54.0,
        tpPct: 50.0,
        ftPct: 80.0,
        totals: {
          fgm: 27,
          fga: 50,
          tpm: 5,
          tpa: 10,
          ftm: 16,
          fta: 20,
        },
      });

      // Season filter: 2026 (2025-26) only -> availableSeasons still lists both!
      const s2026Profile = await getHistoryPlayerProfile(db, '1966', 2026);
      assert.ok(s2026Profile);
      assert.equal(s2026Profile.selectedSeasonYear, 2026);
      assert.equal(s2026Profile.availableSeasons.length, 2);
      assert.equal(s2026Profile.summary.recordedGames, 4);
      assert.equal(s2026Profile.summary.playedGames, 2);
      assert.equal(s2026Profile.summary.dnpGames, 1);
      assert.equal(s2026Profile.summary.unknownGames, 1);
      assert.equal(s2026Profile.summary.minPerGame, 34.0);
      assert.equal(s2026Profile.summary.ptsPerGame, 25.0);
      assert.equal(s2026Profile.summary.stlPerGame, 2.0); // (2) / 1 non-null played game!
      assert.equal(s2026Profile.summary.blkPerGame, null);

      // 0/0 Free throws on Alex 100% Percent (5555) -> ftPct MUST be null, NOT 0.0%
      const alexProfile = await getHistoryPlayerProfile(db, '5555', null);
      assert.ok(alexProfile);
      assert.equal(alexProfile.summary.ftPct, null);
      assert.equal(alexProfile.summary.fgPct, 40.0);
      assert.equal(alexProfile.summary.tpPct, 50.0);
    } finally {
      rawDb.close();
    }
  }

  // 5. Game log ordering, pagination, NULL preservation, and index usage
  {
    const { db, rawDb } = await createRealSchemaSqliteD1();
    try {
      seedPlayersData(rawDb);

      const page1 = await getHistoryPlayerGames(db, '1966', {
        seasonYear: null,
        page: 1,
        pageSize: 3,
      });
      assert.ok(page1);
      assert.equal(page1.total, 5);
      assert.equal(page1.hasMore, true);
      assert.deepEqual(
        page1.items.map((g) => g.eventId),
        ['401800004', '401800003', '401800002']
      );

      // First row: played away @ GSW, Play-In, blk null
      const g0 = page1.items[0];
      assert.equal(g0.isHome, false);
      assert.equal(g0.oppTeamAbbr, 'GSW');
      assert.equal(g0.seasonLabel, '2025-26');
      assert.equal(g0.seasonType, 5);
      assert.equal(g0.playerStatus, 'played');
      assert.equal(g0.blk, null);
      assert.equal(g0.pts, 30);

      // Second row: partial played with null tpm/tpa and stl
      const g1 = page1.items[1];
      assert.equal(g1.isHome, true);
      assert.equal(g1.stl, null);
      assert.equal(g1.tpm, null);
      assert.equal(g1.tpa, null);
      assert.equal(g1.valuesComplete, false);

      // Third row: DNP preserves NULL stats and rawReason
      const g2 = page1.items[2];
      assert.equal(g2.playerStatus, 'dnp');
      assert.equal(g2.rawReason, 'DNP - Rest');
      assert.equal(g2.min, null);
      assert.equal(g2.pts, null);

      const page2 = await getHistoryPlayerGames(db, '1966', {
        seasonYear: null,
        page: 2,
        pageSize: 3,
      });
      assert.ok(page2);
      assert.equal(page2.hasMore, false);
      assert.deepEqual(
        page2.items.map((g) => g.eventId),
        ['401800001', '401700001']
      );

      // Verify SQLite uses idx_hist_pgs_player_date for player game log query
      const planRows = rawDb
        .prepare(
          `EXPLAIN QUERY PLAN
          SELECT s.event_id
          FROM hist_player_game_stats s
          WHERE s.player_id = ?1
          ORDER BY s.game_date_utc DESC, s.event_id DESC
          LIMIT 20 OFFSET 0`
        )
        .all('1966');
      const planText = planRows.map((r) => String(r.detail || '')).join(' ');
      assert.ok(
        planText.includes('idx_hist_pgs_player_date'),
        `Expected idx_hist_pgs_player_date in query plan, got: ${planText}`
      );
    } finally {
      rawDb.close();
    }
  }

  // 6. Frontend API client tests (Stage 2 player endpoints)
  {
    await assert.rejects(
      () => fetchHistoryPlayerProfile('bad-id'),
      (err: unknown) =>
        err instanceof HistoryApiError && err.code === 'invalid_player_id' && err.status === 400
    );
    await assert.rejects(
      () => fetchHistoryPlayerGames('1966;DROP'),
      (err: unknown) =>
        err instanceof HistoryApiError && err.code === 'invalid_player_id' && err.status === 400
    );

    let capturedUrl = '';
    const listMock: HistoryPlayerListResponse = {
      items: [],
      page: 1,
      pageSize: 24,
      total: 0,
      hasMore: false,
      sort: 'name',
      query: 'curry',
    };
    const listRes = await fetchHistoryPlayers(
      { query: 'curry', sort: 'name', page: 1, pageSize: 24 },
      {
        getToken: async () => 'tok-123',
        fetchImpl: async (input) => {
          capturedUrl = String(input);
          return new Response(JSON.stringify(listMock), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        },
      }
    );
    assert.equal(capturedUrl, '/api/history/players?q=curry&sort=name&page=1&pageSize=24');
    assert.equal(listRes.sort, 'name');

    const profileMock: HistoryPlayerProfileResponse = {
      player: {
        playerId: '3975',
        fullName: 'Stephen Curry',
        position: 'G',
        teamId: '9',
        teamAbbr: 'GSW',
        teamName: 'Golden State Warriors',
        lastGameDate: '2026-04-15',
      },
      selectedSeasonYear: 2026,
      availableSeasons: [],
      summary: {
        recordedGames: 0,
        playedGames: 0,
        dnpGames: 0,
        unknownGames: 0,
        gamesStarted: 0,
        minPerGame: null,
        ptsPerGame: null,
        rebPerGame: null,
        astPerGame: null,
        stlPerGame: null,
        blkPerGame: null,
        fgPct: null,
        tpPct: null,
        ftPct: null,
        totals: { fgm: null, fga: null, tpm: null, tpa: null, ftm: null, fta: null },
      },
    };
    const profRes = await fetchHistoryPlayerProfile(
      '3975',
      { seasonYear: 2026 },
      {
        getToken: async () => 'tok-123',
        fetchImpl: async (input) => {
          capturedUrl = String(input);
          return new Response(JSON.stringify(profileMock), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        },
      }
    );
    assert.equal(capturedUrl, '/api/history/players/3975?seasonYear=2026');
    assert.equal(profRes.player.fullName, 'Stephen Curry');

    const gamesMock: HistoryPlayerGamesResponse = {
      playerId: '3975',
      seasonYear: null,
      items: [],
      page: 2,
      pageSize: 20,
      total: 0,
      hasMore: false,
    };
    const gamesRes = await fetchHistoryPlayerGames(
      '3975',
      { page: 2, pageSize: 20 },
      {
        getToken: async () => 'tok-123',
        fetchImpl: async (input) => {
          capturedUrl = String(input);
          return new Response(JSON.stringify(gamesMock), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        },
      }
    );
    assert.equal(capturedUrl, '/api/history/players/3975/games?page=2&pageSize=20');
    assert.equal(gamesRes.page, 2);
  }

  // 7. HTTP roundtrip check through handleHistoryApiRequest for all 3 Stage 2 endpoints
  {
    const { db, rawDb } = await createRealSchemaSqliteD1();
    try {
      seedPlayersData(rawDb);
      const env: WorkerEnv = {
        ASSETS: createMockAssetsBinding(),
        DB: createFailIfCalledLiveDb(),
        HISTORY_DB: db,
        FIREBASE_PROJECT_ID: 'yodeling-spark-p8kj5',
      };

      const resList = await handleHistoryApiRequest(
        new Request('https://example.com/api/history/players?q=lebron&sort=recent&page=1&pageSize=10', {
          method: 'GET',
          headers: { Authorization: 'Bearer valid' },
        }),
        env,
        verifiedDeps
      );
      assert.equal(resList?.status, 200);
      const bodyList = (await resList?.json()) as HistoryPlayerListResponse;
      assert.equal(bodyList.total, 1);
      assert.equal(bodyList.items[0].playerId, '1966');

      const resProf = await handleHistoryApiRequest(
        new Request('https://example.com/api/history/players/1966?seasonYear=2026', {
          method: 'GET',
          headers: { Authorization: 'Bearer valid' },
        }),
        env,
        verifiedDeps
      );
      assert.equal(resProf?.status, 200);
      const bodyProf = (await resProf?.json()) as HistoryPlayerProfileResponse;
      assert.equal(bodyProf.summary.playedGames, 2);
      assert.equal(bodyProf.summary.dnpGames, 1);

      const resGames = await handleHistoryApiRequest(
        new Request('https://example.com/api/history/players/1966/games?seasonYear=2026&page=1&pageSize=2', {
          method: 'GET',
          headers: { Authorization: 'Bearer valid' },
        }),
        env,
        verifiedDeps
      );
      assert.equal(resGames?.status, 200);
      const bodyGames = (await resGames?.json()) as HistoryPlayerGamesResponse;
      assert.equal(bodyGames.total, 4);
      assert.equal(bodyGames.items.length, 2);
      assert.equal(bodyGames.hasMore, true);
    } finally {
      rawDb.close();
    }
  }

  // 8. Static security, mobile-first layout & navigation checks
  {
    const workerHistorySrc = fs.readFileSync(path.resolve('worker/history.ts'), 'utf-8');
    assert.ok(!workerHistorySrc.includes('env.DB'), 'worker/history.ts must never touch env.DB');
    assert.ok(
      !/\b(INSERT|UPDATE|DELETE|DROP|ALTER|CREATE|REPLACE)\b/.test(workerHistorySrc) &&
        !/\b(INSERT\s+INTO|UPDATE\s+[a-z_]+\s+SET|DELETE\s+FROM|DROP\s+TABLE|ALTER\s+TABLE|CREATE\s+TABLE|REPLACE\s+INTO)\b/i.test(
          workerHistorySrc
        ),
      'worker/history.ts must contain only read-only SELECT queries'
    );

    const explorerSrc = fs.readFileSync(
      path.resolve('src/components/StatsLabPlayerExplorer.tsx'),
      'utf-8'
    );
    const profileSrc = fs.readFileSync(
      path.resolve('src/components/StatsLabPlayerProfile.tsx'),
      'utf-8'
    );
    for (const [label, src] of [
      ['StatsLabPlayerExplorer', explorerSrc],
      ['StatsLabPlayerProfile', profileSrc],
    ]) {
      assert.ok(!src.includes('<table'), `${label} must not render wide HTML tables`);
      assert.ok(src.includes('min-h-[44px]'), `${label} must enforce 44px touch targets`);
      assert.ok(src.includes('dark:bg-[#141922]'), `${label} must support dark mode`);
    }
    assert.ok(profileSrc.includes('Back to Players'), 'Player profile must include back button');

    const appSrc = fs.readFileSync(path.resolve('src/App.tsx'), 'utf-8');
    const bottomNavMatch = appSrc.match(/aria-label="Primary navigation"[\s\S]*?<\/nav>/);
    assert.ok(bottomNavMatch, 'Primary bottom nav must remain intact');
    const tabMatches = bottomNavMatch[0].match(/\{ key: '/g) || [];
    assert.equal(tabMatches.length, 5, 'Existing 5 bottom tabs must remain unchanged');
  }

  console.log('ALL STATS LAB STAGE 2 PLAYER EXPLORER TESTS PASSED');
}

void runTests().catch((err) => {
  console.error(err);
  process.exit(1);
});
