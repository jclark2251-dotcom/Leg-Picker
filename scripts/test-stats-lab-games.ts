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
  getHistoryGameDetail,
  getHistoryGames,
  handleHistoryApiRequest,
} from '../worker/history';
import {
  fetchHistoryGameDetail,
  fetchHistoryGames,
  HistoryApiError,
} from '../src/lib/historyApi';
import {
  getActiveStatsLabEntry,
  getStatsLabBackLabel,
  getStatsLabHeaderTitle,
  popStatsLabNav,
  pushStatsLabGame,
  pushStatsLabPlayer,
  type StatsLabNavEntry,
  updateTopStatsLabPlayerSeason,
} from '../src/lib/statsLabNav';
import type {
  HistoryGameDetailResponse,
  HistoryGamesListResponse,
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

function seedGamesData(rawDb: NodeSqliteDatabase): void {
  const now = 1_760_000_000_000;
  rawDb.exec(`
    INSERT INTO hist_teams (team_id, abbr, display_name, slug, updated_at) VALUES
      ('13', 'LAL', 'Los Angeles Lakers', 'los-angeles-lakers', ${now}),
      ('9', 'GSW', 'Golden State Warriors', 'golden-state-warriors', ${now}),
      ('2', 'BOS', 'Boston Celtics', 'boston-celtics', ${now}),
      ('17', 'BKN', 'Brooklyn Nets', 'brooklyn-nets', ${now});

    -- Note: BKN (17) has no games -> MUST NOT appear in dynamic game team filter options!
    INSERT INTO hist_games (
      event_id, game_date_utc, game_day_us, season_year, season_type, is_cup_final,
      home_team_id, away_team_id, home_score, away_score, margin, winner_team_id,
      status_name, status_state, completed, game_note, series_desc, collected_at, updated_at
    ) VALUES
      ('401900001', '2026-10-25T02:00Z', '2026-10-24', 2027, 2, 0, '13', '2', 118, 111, 7, '13', 'STATUS_FINAL', 'post', 1, 'Future season opener', NULL, ${now}, ${now}),
      ('401800010', '2026-06-15T00:30Z', '2026-06-14', 2026, 3, 0, '2', '9', 109, 102, 7, '2', 'STATUS_FINAL', 'post', 1, 'BOS wins series 4-2', 'NBA Finals - Game 6', ${now}, ${now}),
      ('401800005', '2026-04-16T02:00Z', '2026-04-15', 2026, 5, 0, '9', '13', 104, 99, 5, '9', 'STATUS_FINAL', 'post', 1, 'West 7 vs 8 Play-In', 'SoFi Play-In Tournament', ${now}, ${now}),
      ('401800002', '2025-12-18T01:30Z', '2025-12-17', 2026, 2, 1, '13', '2', 115, 110, 5, '13', 'STATUS_FINAL', 'post', 1, 'Emirates NBA Cup Championship', NULL, ${now}, ${now}),
      ('401700001', '2025-01-20T03:00Z', '2025-01-19', 2025, 2, 0, '9', '13', 112, 120, 8, '13', 'STATUS_FINAL', 'post', 1, NULL, NULL, ${now}, ${now});

    INSERT INTO hist_team_game_stats (
      event_id, team_id, opp_team_id, is_home, game_date_utc, season_year, season_type,
      points_for, points_against,
      fgm, fga, fg_pct, tpm, tpa, tp_pct, ftm, fta, ft_pct,
      reb, oreb, dreb, ast, stl, blk,
      player_turnovers, team_turnovers, total_turnovers,
      fouls, technical_fouls, total_technical_fouls, flagrant_fouls,
      turnover_points, fast_break_points, points_in_paint, largest_lead,
      collected_at, updated_at
    ) VALUES
      -- Game 401800010 (BOS home vs GSW away) - includes deliberate NULLs on GSW largest_lead & points_in_paint
      ('401800010', '9', '2', 0, '2026-06-15T00:30Z', 2026, 3, 102, 109, 38, 86, 44.2, 14, 38, 36.8, 12, 15, 80.0, 41, 9, 32, 24, 6, 4, 13, 1, 14, 19, 1, 1, 0, 15, 11, NULL, NULL, ${now}, ${now}),
      ('401800010', '2', '9', 1, '2026-06-15T00:30Z', 2026, 3, 109, 102, 40, 84, 47.6, 15, 36, 41.7, 14, 18, 77.8, 46, 10, 36, 26, 8, 6, 10, 0, 10, 17, 0, 0, 0, 18, 14, 48, 14, ${now}, ${now});

    INSERT INTO hist_players (player_id, full_name, position, last_team_id, last_game_date, updated_at) VALUES
      ('4278073', 'Jayson Tatum', 'F', '2', '2026-06-15T00:30Z', ${now}),
      ('3975', 'Stephen Curry', 'G', '9', '2026-06-15T00:30Z', ${now}),
      ('1966', 'LeBron James', 'F', '13', '2026-04-16T02:00Z', ${now}),
      ('8881', 'Bench Reserve', 'G', '2', '2026-06-15T00:30Z', ${now});

    -- Note player '7777' intentionally NOT in hist_players to verify LEFT JOIN fallback!
    INSERT INTO hist_player_game_stats (
      event_id, player_id, team_id, opp_team_id, is_home, game_date_utc, season_year, season_type,
      player_status, did_not_play, starter, ejected, espn_active_flag, raw_reason, min_raw,
      stats_complete, values_complete, missing_required_fields, missing_optional_fields,
      min, pts, fgm, fga, tpm, tpa, ftm, fta, reb, oreb, dreb, ast, tov, stl, blk, pf, plus_minus,
      collected_at, updated_at
    ) VALUES
      ('401800010', '4278073', '2', '9', 1, '2026-06-15T00:30Z', 2026, 3, 'played', 0, 1, 0, 1, NULL, '41', 1, 1, '[]', '[]', 41, 31, 11, 22, 4, 9, 5, 6, 11, 2, 9, 6, 2, 2, 1, 3, 12, ${now}, ${now}),
      ('401800010', '8881', '2', '9', 1, '2026-06-15T00:30Z', 2026, 3, 'dnp', 1, 0, 0, 0, 'DNP - Coach Decision', '--', 0, 0, '[]', '[]', NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, ${now}, ${now}),
      ('401800010', '3975', '9', '2', 0, '2026-06-15T00:30Z', 2026, 3, 'played', 0, 1, 0, 1, NULL, '40', 1, 1, '[]', '[]', 40, 29, 10, 21, 5, 12, 4, 4, 5, 0, 5, 7, 3, 1, 0, 2, -7, ${now}, ${now}),
      ('401800010', '7777', '9', '2', 0, '2026-06-15T00:30Z', 2026, 3, 'unknown', NULL, 0, 0, NULL, 'Missing official flag', '0', 1, 0, '["plus_minus"]', '[]', 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, NULL, ${now}, ${now});
  `);
}

async function runTests(): Promise<void> {
  // 1. Auth, verified email, HTTP method & HISTORY_DB isolation
  {
    const { db, rawDb } = await createRealSchemaSqliteD1();
    try {
      seedGamesData(rawDb);
      const env: WorkerEnv = {
        ASSETS: createMockAssetsBinding(),
        DB: createFailIfCalledLiveDb(),
        HISTORY_DB: db,
        FIREBASE_PROJECT_ID: 'yodeling-spark-p8kj5',
      };

      for (const pathStr of ['/api/history/games', '/api/history/games/401800010']) {
        const res = await handleHistoryApiRequest(
          new Request(`https://example.com${pathStr}`, { method: 'GET' }),
          env
        );
        assert.equal(res?.status, 401);
      }

      const unverifiedRes = await handleHistoryApiRequest(
        new Request('https://example.com/api/history/games', {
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

      const postRes = await handleHistoryApiRequest(
        new Request('https://example.com/api/history/games', {
          method: 'POST',
          headers: { Authorization: 'Bearer tok' },
        }),
        env,
        verifiedDeps
      );
      assert.equal(postRes?.status, 405);
      assert.equal(postRes?.headers.get('Allow'), 'GET');

      const unboundRes = await handleHistoryApiRequest(
        new Request('https://example.com/api/history/games', {
          method: 'GET',
          headers: { Authorization: 'Bearer tok' },
        }),
        { ...env, HISTORY_DB: undefined },
        verifiedDeps
      );
      assert.equal(unboundRes?.status, 503);
      const unboundBody = (await unboundRes?.json()) as { code?: string };
      assert.equal(unboundBody.code, 'history_db_unavailable');
    } finally {
      rawDb.close();
    }
  }

  // 2. Query validation & 404 checks
  {
    const { db, rawDb } = await createRealSchemaSqliteD1();
    try {
      seedGamesData(rawDb);
      const env: WorkerEnv = {
        ASSETS: createMockAssetsBinding(),
        DB: createFailIfCalledLiveDb(),
        HISTORY_DB: db,
        FIREBASE_PROJECT_ID: 'yodeling-spark-p8kj5',
      };

      const badUrls = [
        '/api/history/games?seasonYear=1999',
        '/api/history/games?seasonType=4',
        '/api/history/games?teamId=BOS-1',
        '/api/history/games?dateFrom=2026-13-01',
        '/api/history/games?dateFrom=2026-05-01&dateTo=2026-04-01',
        '/api/history/games?page=0',
        '/api/history/games?pageSize=999',
        '/api/history/games/not-numeric',
      ];
      for (const u of badUrls) {
        const res = await handleHistoryApiRequest(
          new Request(`https://example.com${u}`, {
            method: 'GET',
            headers: { Authorization: 'Bearer tok' },
          }),
          env,
          verifiedDeps
        );
        assert.equal(res?.status, 400, `Expected 400 for ${u}`);
      }

      const missingRes = await handleHistoryApiRequest(
        new Request('https://example.com/api/history/games/999999999', {
          method: 'GET',
          headers: { Authorization: 'Bearer tok' },
        }),
        env,
        verifiedDeps
      );
      assert.equal(missingRes?.status, 404);
      const missingBody = (await missingRes?.json()) as { code?: string };
      assert.equal(missingBody.code, 'game_not_found');
    } finally {
      rawDb.close();
    }
  }

  // 3. Game Explorer filtering, dynamic future seasons, ordering & pagination
  {
    const { db, rawDb } = await createRealSchemaSqliteD1();
    try {
      seedGamesData(rawDb);

      // Default newest-first order + dynamic seasons/teams
      const all = await getHistoryGames(db, {
        seasonYear: null,
        seasonType: null,
        teamId: null,
        dateFrom: null,
        dateTo: null,
        page: 1,
        pageSize: 2,
      });
      assert.equal(all.total, 5);
      assert.equal(all.hasMore, true);
      assert.deepEqual(
        all.items.map((g) => g.eventId),
        ['401900001', '401800010']
      );
      // Dynamic seasons include 2027 (2026-27) automatically without hardcoding
      assert.deepEqual(
        all.filters.seasons.map((s) => s.seasonYear),
        [2027, 2026, 2025]
      );
      assert.equal(all.filters.seasons[0].seasonLabel, '2026-27');
      // Only teams that appear in hist_games are returned (BKN excluded)
      assert.deepEqual(
        all.filters.teams.map((t) => t.abbr),
        ['BOS', 'GSW', 'LAL']
      );

      // Filter by seasonYear=2026 & seasonType=3 (Playoffs)
      const playoffs2026 = await getHistoryGames(db, {
        seasonYear: 2026,
        seasonType: 3,
        teamId: null,
        dateFrom: null,
        dateTo: null,
        page: 1,
        pageSize: 20,
      });
      assert.equal(playoffs2026.total, 1);
      assert.equal(playoffs2026.items[0].eventId, '401800010');
      assert.equal(playoffs2026.items[0].seriesDesc, 'NBA Finals - Game 6');

      // Filter by teamId='9' (GSW appears as both home and away)
      const gswGames = await getHistoryGames(db, {
        seasonYear: null,
        seasonType: null,
        teamId: '9',
        dateFrom: null,
        dateTo: null,
        page: 1,
        pageSize: 20,
      });
      assert.deepEqual(
        gswGames.items.map((g) => g.eventId),
        ['401800010', '401800005', '401700001']
      );

      // Filter by date range
      const ranged = await getHistoryGames(db, {
        seasonYear: null,
        seasonType: null,
        teamId: null,
        dateFrom: '2025-12-01',
        dateTo: '2026-05-01',
        page: 1,
        pageSize: 20,
      });
      assert.deepEqual(
        ranged.items.map((g) => g.eventId),
        ['401800005', '401800002']
      );
      assert.equal(ranged.items[1].isCupFinal, true);

      // Verify EXPLAIN QUERY PLAN covers hist_games index when filtering by season + season_type
      const planRows = rawDb
        .prepare(
          `EXPLAIN QUERY PLAN
          SELECT event_id
          FROM hist_games
          WHERE season_year = ?1 AND season_type = ?2
          ORDER BY game_date_utc DESC`
        )
        .all(2026, 2);
      const planText = planRows.map((r) => String(r.detail || '')).join(' ');
      assert.ok(
        planText.includes('idx_hist_games_season_date'),
        `Expected idx_hist_games_season_date in query plan, got: ${planText}`
      );
    } finally {
      rawDb.close();
    }
  }

  // 4. Game Detail: team stats (preserving NULL), grouped player box scores, plusMinus, DNP/unknown
  {
    const { db, rawDb } = await createRealSchemaSqliteD1();
    try {
      seedGamesData(rawDb);
      const detail = await getHistoryGameDetail(db, '401800010');
      assert.ok(detail);
      assert.equal(detail.game.eventId, '401800010');
      assert.equal(detail.game.awayTeamAbbr, 'GSW');
      assert.equal(detail.game.homeTeamAbbr, 'BOS');
      assert.equal(detail.game.awayScore, 102);
      assert.equal(detail.game.homeScore, 109);
      assert.equal(detail.game.gameNote, 'BOS wins series 4-2');
      assert.equal(detail.game.seriesDesc, 'NBA Finals - Game 6');

      // Team stats preserve NULLs (never coerced to 0)
      assert.ok(detail.teamStats.away);
      assert.ok(detail.teamStats.home);
      assert.equal(detail.teamStats.away.fgPct, 44.2);
      assert.equal(detail.teamStats.away.pointsInPaint, null);
      assert.equal(detail.teamStats.away.largestLead, null);
      assert.equal(detail.teamStats.home.pointsInPaint, 48);
      assert.equal(detail.teamStats.home.largestLead, 14);

      // Players grouped by away & home; ordered played -> unknown -> dnp
      assert.deepEqual(
        detail.players.away.map((p) => p.playerId),
        ['3975', '7777']
      );
      assert.equal(detail.players.away[0].plusMinus, -7);
      assert.equal(detail.players.away[1].playerStatus, 'unknown');
      assert.equal(detail.players.away[1].fullName, '7777'); // LEFT JOIN fallback
      assert.equal(detail.players.away[1].plusMinus, null);

      assert.deepEqual(
        detail.players.home.map((p) => p.playerId),
        ['4278073', '8881']
      );
      assert.equal(detail.players.home[0].starter, true);
      assert.equal(detail.players.home[0].plusMinus, 12);
      assert.equal(detail.players.home[1].playerStatus, 'dnp');
      assert.equal(detail.players.home[1].rawReason, 'DNP - Coach Decision');
      assert.equal(detail.players.home[1].pts, null);

      // Game with no team_game_stats rows still returns detail with null teamStats
      const minimal = await getHistoryGameDetail(db, '401900001');
      assert.ok(minimal);
      assert.equal(minimal.teamStats.away, null);
      assert.equal(minimal.teamStats.home, null);
      assert.equal(minimal.game.seasonLabel, '2026-27');
    } finally {
      rawDb.close();
    }
  }

  // 5. Frontend API client tests
  {
    await assert.rejects(
      () => fetchHistoryGameDetail('bad-id'),
      (err: unknown) =>
        err instanceof HistoryApiError && err.code === 'invalid_event_id' && err.status === 400
    );

    let capturedUrl = '';
    const gamesMock: HistoryGamesListResponse = {
      items: [],
      page: 1,
      pageSize: 20,
      total: 0,
      hasMore: false,
      filters: { seasons: [], teams: [] },
    };
    await fetchHistoryGames(
      {
        seasonYear: 2026,
        seasonType: 3,
        teamId: '2',
        dateFrom: '2026-04-01',
        dateTo: '2026-06-30',
        page: 1,
        pageSize: 20,
      },
      {
        getToken: async () => 'tok',
        fetchImpl: async (input) => {
          capturedUrl = String(input);
          return new Response(JSON.stringify(gamesMock), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        },
      }
    );
    assert.equal(
      capturedUrl,
      '/api/history/games?seasonYear=2026&seasonType=3&teamId=2&dateFrom=2026-04-01&dateTo=2026-06-30&page=1&pageSize=20'
    );

    const detailMock: HistoryGameDetailResponse = {
      game: {
        eventId: '401800010',
        gameDateUtc: '2026-06-15T00:30Z',
        gameDate: '2026-06-14',
        seasonYear: 2026,
        seasonLabel: '2025-26',
        seasonType: 3,
        isCupFinal: false,
        homeTeamId: '2',
        homeTeamAbbr: 'BOS',
        homeTeamName: 'Boston Celtics',
        awayTeamId: '9',
        awayTeamAbbr: 'GSW',
        awayTeamName: 'Golden State Warriors',
        homeScore: 109,
        awayScore: 102,
        winnerTeamId: '2',
        statusName: 'STATUS_FINAL',
        statusState: 'post',
        completed: true,
        gameNote: null,
        seriesDesc: null,
      },
      teamStats: { away: null, home: null },
      players: { away: [], home: [] },
    };
    const detailRes = await fetchHistoryGameDetail('401800010', {
      getToken: async () => 'tok',
      fetchImpl: async (input) => {
        capturedUrl = String(input);
        return new Response(JSON.stringify(detailMock), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      },
    });
    assert.equal(capturedUrl, '/api/history/games/401800010');
    assert.equal(detailRes.game.eventId, '401800010');
  }

  // 6. HTTP roundtrip checks through handleHistoryApiRequest
  {
    const { db, rawDb } = await createRealSchemaSqliteD1();
    try {
      seedGamesData(rawDb);
      const env: WorkerEnv = {
        ASSETS: createMockAssetsBinding(),
        DB: createFailIfCalledLiveDb(),
        HISTORY_DB: db,
        FIREBASE_PROJECT_ID: 'yodeling-spark-p8kj5',
      };

      const resList = await handleHistoryApiRequest(
        new Request('https://example.com/api/history/games?seasonYear=2027&page=1&pageSize=10', {
          method: 'GET',
          headers: { Authorization: 'Bearer valid' },
        }),
        env,
        verifiedDeps
      );
      assert.equal(resList?.status, 200);
      const listBody = (await resList?.json()) as HistoryGamesListResponse;
      assert.equal(listBody.total, 1);
      assert.equal(listBody.items[0].eventId, '401900001');

      const resDetail = await handleHistoryApiRequest(
        new Request('https://example.com/api/history/games/401800010', {
          method: 'GET',
          headers: { Authorization: 'Bearer valid' },
        }),
        env,
        verifiedDeps
      );
      assert.equal(resDetail?.status, 200);
      const detailBody = (await resDetail?.json()) as HistoryGameDetailResponse;
      assert.equal(detailBody.players.home.length, 2);
      assert.equal(detailBody.players.away.length, 2);
    } finally {
      rawDb.close();
    }
  }

  // 7. Static security, mobile-first UI, clickable player links, and dynamic seasons checks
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

    const gameExplorerSrc = fs.readFileSync(
      path.resolve('src/components/StatsLabGameExplorer.tsx'),
      'utf-8'
    );
    const gameDetailSrc = fs.readFileSync(
      path.resolve('src/components/StatsLabGameDetail.tsx'),
      'utf-8'
    );
    const statsLabSrc = fs.readFileSync(path.resolve('src/screens/StatsLabScreen.tsx'), 'utf-8');
    const profileSrc = fs.readFileSync(
      path.resolve('src/components/StatsLabPlayerProfile.tsx'),
      'utf-8'
    );
    const navSrc = fs.readFileSync(path.resolve('src/lib/statsLabNav.ts'), 'utf-8');

    for (const [label, src] of [
      ['StatsLabGameExplorer', gameExplorerSrc],
      ['StatsLabGameDetail', gameDetailSrc],
    ]) {
      assert.ok(!src.includes('<table'), `${label} must not render wide HTML tables`);
      assert.ok(src.includes('min-h-[44px]'), `${label} must enforce 44px touch targets`);
      assert.ok(src.includes('dark:bg-[#141922]'), `${label} must support dark mode`);
      assert.ok(
        !/\b202[1-9]\b/.test(src),
        `${label} must not hardcode season years`
      );
    }

    assert.ok(
      gameDetailSrc.includes('onSelectPlayer('),
      'Game detail box score must allow opening player profile'
    );
    assert.ok(
      profileSrc.includes('onSelectGame(g.eventId)') &&
        profileSrc.includes('initialSeasonYear') &&
        profileSrc.includes('restoreScrollY'),
      'Player profile game log must be clickable and preserve season + scroll on Back'
    );
    assert.ok(
      statsLabSrc.includes('onSelectGame={handleSelectGame}') &&
        navSrc.includes('Back to Game') &&
        navSrc.includes('Back to Player') &&
        profileSrc.includes('backLabel') &&
        gameDetailSrc.includes('backLabel'),
      'Stats Lab must support bidirectional Player Profile <-> Game Details back navigation'
    );
  }

  // 8. Bidirectional navigation stack tests (Player Profile <-> Game Details)
  {
    // Flow A: Players Explorer -> Player Profile (select season 2025, scroll 480) -> Game Details -> Back -> Players Explorer
    let stack: StatsLabNavEntry[] = [];
    assert.equal(getStatsLabHeaderTitle(stack), 'Stats Lab');

    stack = pushStatsLabPlayer(stack, '1966', 120);
    assert.equal(getStatsLabHeaderTitle(stack), 'Player Profile');
    assert.equal(getStatsLabBackLabel(stack), 'Back to Players');

    stack = updateTopStatsLabPlayerSeason(stack, 2025);
    stack = pushStatsLabGame(stack, '401700001', 480);
    assert.equal(stack.length, 2);
    assert.deepEqual(getActiveStatsLabEntry(stack), {
      kind: 'game',
      eventId: '401700001',
      scrollY: 0,
    });
    assert.equal(getStatsLabHeaderTitle(stack), 'Game Details');
    assert.equal(getStatsLabBackLabel(stack), 'Back to Player');

    // Back from Game Details restores exact Player Profile, selected season (2025), and scroll position (480)
    stack = popStatsLabNav(stack);
    assert.equal(stack.length, 1);
    assert.deepEqual(getActiveStatsLabEntry(stack), {
      kind: 'player',
      playerId: '1966',
      seasonYear: 2025,
      scrollY: 480,
    });
    assert.equal(getStatsLabHeaderTitle(stack), 'Player Profile');
    assert.equal(getStatsLabBackLabel(stack), 'Back to Players');

    // Back from Player Profile returns to Explorer root
    stack = popStatsLabNav(stack);
    assert.equal(stack.length, 0);
    assert.equal(getStatsLabHeaderTitle(stack), 'Stats Lab');

    // Flow B: Games Explorer -> Game 1 -> Player A (season 2026, scroll 310) -> Game 2 -> Back -> Back -> Back
    let gameFirstStack: StatsLabNavEntry[] = [];
    gameFirstStack = pushStatsLabGame(gameFirstStack, '401800010', 200);
    assert.equal(getStatsLabHeaderTitle(gameFirstStack), 'Game Details');
    assert.equal(getStatsLabBackLabel(gameFirstStack), 'Back to Games');

    gameFirstStack = pushStatsLabPlayer(gameFirstStack, '3975', 650);
    assert.equal(getStatsLabHeaderTitle(gameFirstStack), 'Player Profile');
    assert.equal(getStatsLabBackLabel(gameFirstStack), 'Back to Game');

    gameFirstStack = updateTopStatsLabPlayerSeason(gameFirstStack, 2026);
    gameFirstStack = pushStatsLabGame(gameFirstStack, '401800005', 310);
    assert.equal(getStatsLabHeaderTitle(gameFirstStack), 'Game Details');
    assert.equal(getStatsLabBackLabel(gameFirstStack), 'Back to Player');
    assert.equal(getActiveStatsLabEntry(gameFirstStack)?.kind, 'game');

    // Back from Game 2 restores Player A with season 2026, scroll 310, and "Back to Game"
    gameFirstStack = popStatsLabNav(gameFirstStack);
    assert.deepEqual(getActiveStatsLabEntry(gameFirstStack), {
      kind: 'player',
      playerId: '3975',
      seasonYear: 2026,
      scrollY: 310,
    });
    assert.equal(getStatsLabBackLabel(gameFirstStack), 'Back to Game');

    // Back from Player A restores Game 1 at scroll 650 and "Back to Games"
    gameFirstStack = popStatsLabNav(gameFirstStack);
    assert.deepEqual(getActiveStatsLabEntry(gameFirstStack), {
      kind: 'game',
      eventId: '401800010',
      scrollY: 650,
    });
    assert.equal(getStatsLabBackLabel(gameFirstStack), 'Back to Games');

    // Back from Game 1 returns to Games Explorer
    gameFirstStack = popStatsLabNav(gameFirstStack);
    assert.equal(gameFirstStack.length, 0);
  }

  console.log('ALL STATS LAB STAGE 2 GAME EXPLORER & DETAIL TESTS PASSED');
}

void runTests().catch((err) => {
  console.error(err);
  process.exit(1);
});
