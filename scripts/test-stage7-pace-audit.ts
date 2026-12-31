import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  ALLOWED_HISTORY_DB_ID,
  BLOCKED_LIVE_DB_ID,
  type D1Client,
  type SqlParam,
} from './history-import';
import {
  Stage7AuditError,
  assertReadOnlySelectSql,
  calculatePace,
  calculatePossessions,
  classifySeasonCoverage,
  playerMinutesSumToTeamMinutes,
  renderStage7MarkdownReport,
  runStage7PaceCoverageAudit,
} from './stage7-pace-audit';

interface NodeSqliteStatement {
  all(...params: unknown[]): Array<Record<string, unknown>>;
  run(...params: unknown[]): unknown;
}

interface NodeSqliteDatabase {
  exec(sql: string): void;
  prepare(sql: string): NodeSqliteStatement;
  close(): void;
}

const SCHEMA_SQL = fs.readFileSync(path.resolve('history/migrations/0001_initial_schema.sql'), 'utf-8');
const WORKFLOW_PATH = path.resolve('.github/workflows/stage7-pace-coverage-audit.yml');
const EPS = 1e-9;

function approxEqual(actual: number | null, expected: number): void {
  assert.equal(typeof actual, 'number', `Expected number, got ${String(actual)}`);
  assert.ok(Math.abs((actual as number) - expected) <= EPS, `Expected ${actual} ~= ${expected}`);
}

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

  for (const [id, abbr, name] of [
    ['2', 'BOS', 'Boston Celtics'],
    ['13', 'LAL', 'Los Angeles Lakers'],
  ]) {
    rawDb
      .prepare(`INSERT INTO hist_teams (team_id, abbr, display_name, slug, updated_at) VALUES (?, ?, ?, ?, ?)`)
      .run(id, abbr, name, name.toLowerCase().replace(/\s+/g, '-'), 1700000000000);
  }

  const queries: string[] = [];
  const client: D1Client = {
    async query(sql: string, params: SqlParam[] = []) {
      assertReadOnlySelectSql(sql, 'sqlite_stage7_test');
      queries.push(sql);
      const results = rawDb.prepare(sql).all(...params);
      return { rowsWritten: 0, changes: 0, results };
    },
  };
  return { client, rawDb, queries };
}

function seedGame(
  rawDb: NodeSqliteDatabase,
  opts: {
    eventId: string;
    dateUtc: string;
    seasonYear: number;
    seasonType: 2 | 3 | 5;
    homeTeamId?: string;
    awayTeamId?: string;
    homeScore?: number | null;
    awayScore?: number | null;
    completed?: 0 | 1;
  }
): void {
  const homeTeamId = opts.homeTeamId ?? '13';
  const awayTeamId = opts.awayTeamId ?? '2';
  const homeScore = opts.homeScore === undefined ? 110 : opts.homeScore;
  const awayScore = opts.awayScore === undefined ? 105 : opts.awayScore;
  const completed = opts.completed ?? 1;
  const margin = homeScore !== null && awayScore !== null ? Math.abs(homeScore - awayScore) : null;
  const winner =
    homeScore !== null && awayScore !== null && homeScore !== awayScore
      ? homeScore > awayScore
        ? homeTeamId
        : awayTeamId
      : null;

  rawDb
    .prepare(
      `INSERT INTO hist_games (
        event_id, game_date_utc, game_day_us, season_year, season_type,
        home_team_id, away_team_id, home_score, away_score, margin, winner_team_id,
        status_name, status_state, completed, collected_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1700000000000, 1700000000000)`
    )
    .run(
      opts.eventId,
      opts.dateUtc,
      opts.dateUtc.slice(0, 10),
      opts.seasonYear,
      opts.seasonType,
      homeTeamId,
      awayTeamId,
      homeScore,
      awayScore,
      margin,
      winner,
      completed === 1 ? 'STATUS_FINAL' : 'STATUS_IN_PROGRESS',
      completed === 1 ? 'post' : 'in',
      completed
    );
}

function seedTeamStats(
  rawDb: NodeSqliteDatabase,
  opts: {
    eventId: string;
    teamId: string;
    oppTeamId: string;
    isHome: 0 | 1;
    dateUtc: string;
    seasonYear: number;
    seasonType: 2 | 3 | 5;
    pointsFor?: number | null;
    pointsAgainst?: number | null;
    fga?: number | null;
    fta?: number | null;
    oreb?: number | null;
    dreb?: number | null;
    playerTo?: number | null;
    teamTo?: number | null;
    totalTo?: number | null;
  }
): void {
  rawDb
    .prepare(
      `INSERT INTO hist_team_game_stats (
        event_id, team_id, opp_team_id, is_home, game_date_utc, season_year, season_type,
        points_for, points_against, fga, fta, oreb, dreb,
        player_turnovers, team_turnovers, total_turnovers, collected_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1700000000000, 1700000000000)`
    )
    .run(
      opts.eventId,
      opts.teamId,
      opts.oppTeamId,
      opts.isHome,
      opts.dateUtc,
      opts.seasonYear,
      opts.seasonType,
      opts.pointsFor === undefined ? 110 : opts.pointsFor,
      opts.pointsAgainst === undefined ? 105 : opts.pointsAgainst,
      opts.fga === undefined ? 88 : opts.fga,
      opts.fta === undefined ? 22 : opts.fta,
      opts.oreb === undefined ? 10 : opts.oreb,
      opts.dreb === undefined ? 34 : opts.dreb,
      opts.playerTo === undefined ? 13 : opts.playerTo,
      opts.teamTo === undefined ? 1 : opts.teamTo,
      opts.totalTo === undefined ? 14 : opts.totalTo
    );
}

function seedPlayerStat(
  rawDb: NodeSqliteDatabase,
  opts: {
    eventId: string;
    playerId: string;
    teamId: string;
    oppTeamId: string;
    isHome: 0 | 1;
    dateUtc: string;
    seasonYear: number;
    seasonType: 2 | 3 | 5;
    min: number;
    pts: number;
    fga: number;
    fta: number;
    oreb: number;
    tov: number;
  }
): void {
  rawDb
    .prepare(
      `INSERT INTO hist_player_game_stats (
        event_id, player_id, team_id, opp_team_id, is_home,
        game_date_utc, season_year, season_type,
        player_status, did_not_play, starter, ejected, raw_reason,
        stats_complete, values_complete, missing_required_fields, missing_optional_fields,
        min, pts, fga, fta, oreb, tov, collected_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'played', 0, 1, 0, NULL, 1, 1, '[]', '[]', ?, ?, ?, ?, ?, ?, 1700000000000, 1700000000000)`
    )
    .run(
      opts.eventId,
      opts.playerId,
      opts.teamId,
      opts.oppTeamId,
      opts.isHome,
      opts.dateUtc,
      opts.seasonYear,
      opts.seasonType,
      opts.min,
      opts.pts,
      opts.fga,
      opts.fta,
      opts.oreb,
      opts.tov
    );
}

let passed = 0;
async function runTest(name: string, fn: () => Promise<void> | void): Promise<void> {
  await fn();
  passed++;
  console.log(`PASS: ${name}`);
}

async function main(): Promise<void> {
  await runTest('calculatePossessions computes exact formula and propagates nulls strictly', () => {
    // 88 + 0.44 * 25 - 10 + 14 = 88 + 11 - 10 + 14 = 103
    approxEqual(calculatePossessions({ fga: 88, fta: 25, oreb: 10, turnovers: 14 }), 103);

    // Missing/null/negative inputs MUST return null (never coerce to 0)
    assert.equal(calculatePossessions({ fga: null, fta: 25, oreb: 10, turnovers: 14 }), null);
    assert.equal(calculatePossessions({ fga: 88, fta: undefined, oreb: 10, turnovers: 14 }), null);
    assert.equal(calculatePossessions({ fga: 88, fta: 25, oreb: null, turnovers: 14 }), null);
    assert.equal(calculatePossessions({ fga: 88, fta: 25, oreb: 10, turnovers: null }), null);
    assert.equal(calculatePossessions({ fga: -1, fta: 25, oreb: 10, turnovers: 14 }), null);
    assert.equal(calculatePossessions({ fga: 88, fta: Number.NaN, oreb: 10, turnovers: 14 }), null);
  });

  await runTest('calculatePace adjusts accurately for regulation (48 min) and overtime (53 min)', () => {
    // Regulation: teamPoss=100, oppPoss=98 => avg=99, 48 min => 99.0 pace
    approxEqual(calculatePace(100, 98, 48), 99);
    // 1 OT (265 player minutes => 53 team minutes): avg=110 => 48 * 110 / 53
    const otTeamMin = playerMinutesSumToTeamMinutes(265);
    approxEqual(otTeamMin, 53);
    approxEqual(calculatePace(110, 110, otTeamMin), (48 * 110) / 53);

    // Invalid / missing inputs return null
    assert.equal(calculatePace(null, 98, 48), null);
    assert.equal(calculatePace(100, null, 48), null);
    assert.equal(calculatePace(100, 98, 0), null);
    assert.equal(calculatePace(100, 98, -48), null);
    assert.equal(calculatePace(100, 98, null), null);
    assert.equal(playerMinutesSumToTeamMinutes(0), null);
    assert.equal(playerMinutesSumToTeamMinutes(null), null);
  });

  await runTest('classifySeasonCoverage treats current in-progress season separately from partial past seasons', () => {
    assert.equal(classifySeasonCoverage(0, false), 'empty');
    assert.equal(classifySeasonCoverage(702, false), 'partial');
    assert.equal(classifySeasonCoverage(558, false), 'partial');
    assert.equal(classifySeasonCoverage(1230, false), 'complete_expected');
    assert.equal(classifySeasonCoverage(380, true), 'in_progress_current');
    assert.equal(classifySeasonCoverage(1250, false), 'exceeds_expected');
  });

  await runTest('assertReadOnlySelectSql and DB allowlist reject mutations, live DB, and rowsWritten > 0', async () => {
    assertReadOnlySelectSql('SELECT COUNT(*) FROM hist_games');
    for (const bad of [
      'INSERT INTO hist_games VALUES (1)',
      'UPDATE hist_games SET completed = 1',
      'DELETE FROM hist_games',
      'DROP TABLE hist_games',
      'SELECT 1; DELETE FROM hist_games',
    ]) {
      assert.throws(() => assertReadOnlySelectSql(bad), Stage7AuditError);
    }

    const { client, rawDb } = await createSqliteD1Client();
    try {
      await assert.rejects(() => runStage7PaceCoverageAudit(client, BLOCKED_LIVE_DB_ID));
      await assert.rejects(() => runStage7PaceCoverageAudit(client, '11111111-1111-1111-1111-111111111111'));
    } finally {
      rawDb.close();
    }

    const mutatingClient: D1Client = {
      async query() {
        return { rowsWritten: 1, changes: 0, results: [] };
      },
    };
    await assert.rejects(
      () => runStage7PaceCoverageAudit(mutatingClient, ALLOWED_HISTORY_DB_ID),
      /Read-only invariant violated/
    );
  });

  await runTest('end-to-end audit on real SQLite schema verifies coverage, queue, missing stats, symmetry, and player/team reconciliation', async () => {
    const { client, rawDb } = await createSqliteD1Client();
    try {
      // Seed players
      rawDb
        .prepare(`INSERT INTO hist_players (player_id, full_name, position, last_team_id, last_game_date, updated_at) VALUES (?, ?, 'G', '13', '2025-01-01T00:00:00Z', 1700000000000)`)
        .run('p1', 'Laker Guard');

      // Game 1 (2025, regular): complete team stats for both teams, team_turnovers=1 => total_to (14) != sum player tov (13)
      seedGame(rawDb, { eventId: 'g_2025_1', dateUtc: '2025-01-05T00:00:00Z', seasonYear: 2025, seasonType: 2, homeScore: 110, awayScore: 105 });
      seedTeamStats(rawDb, { eventId: 'g_2025_1', teamId: '13', oppTeamId: '2', isHome: 1, dateUtc: '2025-01-05T00:00:00Z', seasonYear: 2025, seasonType: 2, pointsFor: 110, pointsAgainst: 105, fga: 88, fta: 22, oreb: 10, dreb: 34, playerTo: 13, teamTo: 1, totalTo: 14 });
      seedTeamStats(rawDb, { eventId: 'g_2025_1', teamId: '2', oppTeamId: '13', isHome: 0, dateUtc: '2025-01-05T00:00:00Z', seasonYear: 2025, seasonType: 2, pointsFor: 105, pointsAgainst: 110, fga: 86, fta: 20, oreb: 9, dreb: 32, playerTo: 12, teamTo: 0, totalTo: 12 });
      seedPlayerStat(rawDb, { eventId: 'g_2025_1', playerId: 'p1', teamId: '13', oppTeamId: '2', isHome: 1, dateUtc: '2025-01-05T00:00:00Z', seasonYear: 2025, seasonType: 2, min: 240, pts: 110, fga: 88, fta: 22, oreb: 10, tov: 13 });

      // Game 2 (2025, regular): missing total_turnovers on away team -> NOT possession-complete
      seedGame(rawDb, { eventId: 'g_2025_2', dateUtc: '2025-01-10T00:00:00Z', seasonYear: 2025, seasonType: 2 });
      seedTeamStats(rawDb, { eventId: 'g_2025_2', teamId: '13', oppTeamId: '2', isHome: 1, dateUtc: '2025-01-10T00:00:00Z', seasonYear: 2025, seasonType: 2, fga: 90, fta: 18, oreb: 11, dreb: 30, playerTo: 10, teamTo: 0, totalTo: 10 });
      seedTeamStats(rawDb, { eventId: 'g_2025_2', teamId: '2', oppTeamId: '13', isHome: 0, dateUtc: '2025-01-10T00:00:00Z', seasonYear: 2025, seasonType: 2, fga: 85, fta: 24, oreb: 8, dreb: 31, playerTo: 11, teamTo: null, totalTo: null });

      // Game 3 (2027, current in-progress regular season): complete stats + OT player minutes (265)
      seedGame(rawDb, { eventId: 'g_2027_1', dateUtc: '2026-11-12T00:00:00Z', seasonYear: 2027, seasonType: 2 });
      seedTeamStats(rawDb, { eventId: 'g_2027_1', teamId: '13', oppTeamId: '2', isHome: 1, dateUtc: '2026-11-12T00:00:00Z', seasonYear: 2027, seasonType: 2, pointsFor: 120, pointsAgainst: 118 });
      seedTeamStats(rawDb, { eventId: 'g_2027_1', teamId: '2', oppTeamId: '13', isHome: 0, dateUtc: '2026-11-12T00:00:00Z', seasonYear: 2027, seasonType: 2, pointsFor: 118, pointsAgainst: 120 });
      // Intentional pts mismatch (119 vs 120) and OT minutes (265)
      seedPlayerStat(rawDb, { eventId: 'g_2027_1', playerId: 'p1', teamId: '13', oppTeamId: '2', isHome: 1, dateUtc: '2026-11-12T00:00:00Z', seasonYear: 2027, seasonType: 2, min: 265, pts: 119, fga: 88, fta: 22, oreb: 10, tov: 13 });

      // Queue rows explaining pending backfill in 2025
      rawDb
        .prepare(`INSERT INTO hist_game_queue (event_id, discovered_season_year, discovered_season_type, state, attempts, next_retry_at, updated_at) VALUES (?, 2025, 2, 'pending', 0, 0, 1700000000000)`)
        .run('q_pending_1');
      rawDb
        .prepare(`INSERT INTO hist_game_queue (event_id, discovered_season_year, discovered_season_type, state, attempts, next_retry_at, updated_at) VALUES (?, 2025, 2, 'error', 2, 0, 1700000000000)`)
        .run('q_err_1');

      const report = await runStage7PaceCoverageAudit(client, ALLOWED_HISTORY_DB_ID);
      assert.equal(report.readOnlyVerified, true);
      assert.equal(report.totalRowsWrittenVerified, 0);
      assert.equal(report.schemaNotes.nativeTeamMinutesColumnPresent, false);
      assert.equal(report.coverageBySeason.length, 6);

      const s2025 = report.coverageBySeason.find((s) => s.seasonYear === 2025)!;
      assert.equal(s2025.regularCompleted, 2);
      assert.equal(s2025.coverageStatus, 'partial');
      assert.equal(s2025.queueBreakdown.pending, 1);
      assert.equal(s2025.queueBreakdown.error, 1);

      const s2027 = report.coverageBySeason.find((s) => s.seasonYear === 2027)!;
      assert.equal(s2027.regularCompleted, 1);
      assert.equal(s2027.coverageStatus, 'in_progress_current');

      const p2025 = report.paceAvailabilityBySeason.find((s) => s.seasonYear === 2025)!;
      assert.equal(p2025.gamesPossCompleteBothTotalTo, 1);
      assert.equal(p2025.gamesPossCompleteBothPlayerTo, 2);
      assert.equal(p2025.pctPossCompleteBothTotalTo, 50);
      assert.equal(p2025.missingRatePct.totalTurnovers, 25);

      const r2025 = report.reconciliationBySeason.find((s) => s.seasonYear === 2025)!;
      assert.equal(r2025.totalToVsPlayerToDiffCount, 1);
      assert.equal(r2025.teamGamesWithTeamTurnoversGt0, 1);
      assert.equal(r2025.teamGamesRegMinutes235To245, 1);

      const r2027 = report.reconciliationBySeason.find((s) => s.seasonYear === 2027)!;
      assert.equal(r2027.ptsMismatchCount, 1);
      assert.equal(r2027.teamGamesOtMinutesGt245, 1);

      // Verify player-specific pace is BLOCKED and team pace is BLOCKED at 66.67% completeness
      const overallPct = report.overallPaceCompleteness.pctPossCompleteBothTotalTo;
      approxEqual(overallPct, 66.67);
      const teamPace = report.modelLabImplications.find((m) => m.capability === 'team_pace_adjustment')!;
      const playerPace = report.modelLabImplications.find((m) => m.capability === 'player_specific_pace_adjustment')!;
      assert.equal(teamPace.status, 'BLOCKED');
      assert.equal(playerPace.status, 'BLOCKED');

      const md = renderStage7MarkdownReport(report);
      assert.ok(md.includes('## 1. Executive Summary'));
      assert.ok(md.includes('## 2. Historical Game Coverage Table'));
      assert.ok(md.includes('## 3. Pace-Stat Availability Table'));
      assert.ok(md.includes('## 4. Data Quality & Cross-Table Reconciliation Findings'));
      assert.ok(md.includes('## 5. Missing Data, Limitations & Model Lab Implications'));
      assert.ok(md.includes('## 6. Recommended Next Steps'));
    } finally {
      rawDb.close();
    }
  });

  await runTest('Stage 7 workflow YAML is manual-only, read-only, history-only, and free of mutations/live DB refs', () => {
    const yml = fs.readFileSync(WORKFLOW_PATH, 'utf-8');
    const triggerSection = yml.split('\npermissions:')[0];
    assert.ok(/^on:\n  workflow_dispatch:/m.test(triggerSection));
    assert.equal(/\b(schedule|cron|push|pull_request)\s*:/i.test(triggerSection), false);
    assert.ok(yml.includes('\npermissions:\n  contents: read\n'));
    assert.ok(yml.includes('persist-credentials: false'));
    assert.ok(yml.includes(ALLOWED_HISTORY_DB_ID));
    assert.equal(yml.includes(BLOCKED_LIVE_DB_ID), false);
    assert.equal(yml.includes('leg-picker-push'), false);
    assert.equal(/\bwrangler\b/i.test(yml), false);
    assert.equal(/\b(INSERT|UPDATE|DELETE|CREATE|ALTER|DROP|TRUNCATE|MIGRATE)\b/.test(yml), false);
    assert.ok(yml.includes('secrets.CLOUDFLARE_API_TOKEN'));
    assert.ok(yml.includes('secrets.CLOUDFLARE_ACCOUNT_ID'));
  });

  console.log(`\nAll ${passed} Stage 7 pace coverage audit tests passed.`);
}

main().catch((err) => {
  console.error('TEST FAILED:', err);
  process.exit(1);
});
