import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import {
  ALLOWED_HISTORY_DB_ID,
  BLOCKED_LIVE_DB_ID,
  type D1Client,
  type SqlParam,
} from './history-import';
import {
  Stage6ExportError,
  assertReadOnlySelectSql,
  exportStage6HistoryReadOnly,
} from './stage6-export-history';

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
const WORKFLOW_PATH = path.resolve('.github/workflows/stage6-real-data-evaluation.yml');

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

  // Seed teams
  for (const [id, abbr, name] of [
    ['2', 'BOS', 'Boston Celtics'],
    ['13', 'LAL', 'Los Angeles Lakers'],
    ['27', 'WAS', 'Washington Wizards'],
  ]) {
    rawDb
      .prepare(`INSERT INTO hist_teams (team_id, abbr, display_name, slug, updated_at) VALUES (?, ?, ?, ?, ?)`)
      .run(id, abbr, name, name.toLowerCase().replace(/\s+/g, '-'), 1700000000000);
  }

  const queries: string[] = [];
  const client: D1Client = {
    async query(sql: string, params: SqlParam[] = []) {
      assertReadOnlySelectSql(sql, 'sqlite_test');
      queries.push(sql);
      // Convert ?1, ?2 positional SQLite syntax (supported directly by node:sqlite)
      const results = rawDb.prepare(sql).all(...params);
      return {
        rowsWritten: 0,
        changes: 0,
        results,
      };
    },
  };

  return { client, rawDb, queries };
}

function seedPlayer(rawDb: NodeSqliteDatabase, playerId: string, name: string): void {
  rawDb
    .prepare(
      `INSERT INTO hist_players (player_id, full_name, position, last_team_id, last_game_date, updated_at)
       VALUES (?, ?, 'G', '13', '2026-01-20T00:00:00Z', 1700000000000)`
    )
    .run(playerId, name);
}

function seedGame(
  rawDb: NodeSqliteDatabase,
  opts: {
    eventId: string;
    dateUtc: string;
    seasonYear: number;
    seasonType: 2 | 3 | 5;
    homeTeamId: string;
    awayTeamId: string;
    homeScore: number | null;
    awayScore: number | null;
    completed: 0 | 1;
    statusName?: string;
  }
): void {
  const margin =
    opts.homeScore !== null && opts.awayScore !== null
      ? Math.abs(opts.homeScore - opts.awayScore)
      : null;
  const winner =
    opts.homeScore !== null && opts.awayScore !== null && opts.homeScore !== opts.awayScore
      ? opts.homeScore > opts.awayScore
        ? opts.homeTeamId
        : opts.awayTeamId
      : null;
  const statusName = opts.statusName ?? (opts.completed === 1 ? 'STATUS_FINAL' : 'STATUS_IN_PROGRESS');
  const statusState = opts.completed === 1 ? 'post' : 'in';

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
      opts.homeTeamId,
      opts.awayTeamId,
      opts.homeScore,
      opts.awayScore,
      margin,
      winner,
      statusName,
      statusState,
      opts.completed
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
  }
): void {
  rawDb
    .prepare(
      `INSERT INTO hist_player_game_stats (
        event_id, player_id, team_id, opp_team_id, is_home,
        game_date_utc, season_year, season_type,
        player_status, did_not_play, starter, ejected, raw_reason,
        stats_complete, values_complete, missing_required_fields, missing_optional_fields,
        min, pts, collected_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'played', 0, 1, 0, NULL, 1, 1, '[]', '[]', ?, ?, 1700000000000, 1700000000000)`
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
      opts.pts
    );
}

let passed = 0;
async function runTest(name: string, fn: () => Promise<void> | void): Promise<void> {
  await fn();
  passed++;
  console.log(`PASS: ${name}`);
}

async function main(): Promise<void> {
  await runTest('assertReadOnlySelectSql blocks non-SELECT, multi-statement, and mutation SQL', () => {
    assertReadOnlySelectSql('SELECT * FROM hist_games WHERE season_year = ?1');
    for (const bad of [
      'INSERT INTO hist_games VALUES (1)',
      'UPDATE hist_games SET completed = 1',
      'DELETE FROM hist_games',
      'DROP TABLE hist_games',
      'ALTER TABLE hist_games ADD COLUMN x INT',
      'CREATE TABLE evil (id INT)',
      'SELECT 1; DROP TABLE hist_games',
      'PRAGMA table_info(hist_games)',
    ]) {
      assert.throws(() => assertReadOnlySelectSql(bad), Stage6ExportError);
    }
  });

  await runTest('exporter rejects live DB ID and unknown DB IDs', async () => {
    const { client, rawDb } = await createSqliteD1Client();
    try {
      await assert.rejects(() => exportStage6HistoryReadOnly(client, BLOCKED_LIVE_DB_ID));
      await assert.rejects(() => exportStage6HistoryReadOnly(client, '00000000-0000-0000-0000-000000000000'));
    } finally {
      rawDb.close();
    }
  });

  await runTest('exporter fails closed if a D1 response reports rowsWritten > 0', async () => {
    const mutatingClient: D1Client = {
      async query() {
        return { rowsWritten: 1, changes: 0, results: [{ total_rows: 0 }] };
      },
    };
    await assert.rejects(
      () => exportStage6HistoryReadOnly(mutatingClient, ALLOWED_HISTORY_DB_ID),
      /Read-only invariant violated/
    );
  });

  await runTest('end-to-end read-only export from real schema feeds run-stage6-evaluation.ts with report-only artifacts', async () => {
    const { client, rawDb, queries } = await createSqliteD1Client();
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'stage6-wf-test-'));
    try {
      seedPlayer(rawDb, '101', 'Alpha Scorer');

      // Seed Regular Season (2) across 2025 (8 games) and 2026 (10 games) with distinct stats
      for (let i = 1; i <= 8; i++) {
        const eid = `2025_r_${String(i).padStart(2, '0')}`;
        const dateUtc = `2025-01-${String(i).padStart(2, '0')}T00:00:00Z`;
        seedGame(rawDb, {
          eventId: eid,
          dateUtc,
          seasonYear: 2025,
          seasonType: 2,
          homeTeamId: '13',
          awayTeamId: i % 2 === 0 ? '2' : '27',
          homeScore: 108 + i,
          awayScore: i % 2 === 0 ? 100 : 122,
          completed: 1,
        });
        seedPlayerStat(rawDb, {
          eventId: eid,
          playerId: '101',
          teamId: '13',
          oppTeamId: i % 2 === 0 ? '2' : '27',
          isHome: 1,
          dateUtc,
          seasonYear: 2025,
          seasonType: 2,
          min: 30 + (i % 4),
          pts: 14 + (i % 3) * 3,
        });
      }

      for (let i = 1; i <= 10; i++) {
        const eid = `2026_r_${String(i).padStart(2, '0')}`;
        const dateUtc = `2026-01-${String(i).padStart(2, '0')}T00:00:00Z`;
        seedGame(rawDb, {
          eventId: eid,
          dateUtc,
          seasonYear: 2026,
          seasonType: 2,
          homeTeamId: '13',
          awayTeamId: i % 2 === 0 ? '2' : '27',
          homeScore: 112 + i,
          awayScore: i % 2 === 0 ? 104 : 126,
          completed: 1,
        });
        seedPlayerStat(rawDb, {
          eventId: eid,
          playerId: '101',
          teamId: '13',
          oppTeamId: i % 2 === 0 ? '2' : '27',
          isHome: 1,
          dateUtc,
          seasonYear: 2026,
          seasonType: 2,
          min: 34 + (i % 3),
          pts: 22 + (i % 4) * 4,
        });
      }

      // Seed 6 Playoff (3) games in 2025
      for (let i = 1; i <= 6; i++) {
        const eid = `2025_p_${String(i).padStart(2, '0')}`;
        const dateUtc = `2025-04-${String(i).padStart(2, '0')}T00:00:00Z`;
        seedGame(rawDb, {
          eventId: eid,
          dateUtc,
          seasonYear: 2025,
          seasonType: 3,
          homeTeamId: '13',
          awayTeamId: '2',
          homeScore: 99,
          awayScore: 103,
          completed: 1,
        });
        seedPlayerStat(rawDb, {
          eventId: eid,
          playerId: '101',
          teamId: '13',
          oppTeamId: '2',
          isHome: 1,
          dateUtc,
          seasonYear: 2025,
          seasonType: 3,
          min: 38,
          pts: 26 + (i % 2) * 5,
        });
      }

      // Seed 1 incomplete game and 1 completed game with NULL scores -> must be excluded from teamGames
      seedGame(rawDb, {
        eventId: '2025_inc_01',
        dateUtc: '2025-02-15T00:00:00Z',
        seasonYear: 2025,
        seasonType: 2,
        homeTeamId: '13',
        awayTeamId: '2',
        homeScore: 90,
        awayScore: 88,
        completed: 0,
      });
      seedGame(rawDb, {
        eventId: '2025_null_01',
        dateUtc: '2025-02-16T00:00:00Z',
        seasonYear: 2025,
        seasonType: 2,
        homeTeamId: '13',
        awayTeamId: '2',
        homeScore: null,
        awayScore: null,
        completed: 1,
      });

      // Use tiny pageSize=4 to thoroughly exercise keyset pagination
      const payload = await exportStage6HistoryReadOnly(client, ALLOWED_HISTORY_DB_ID, {
        seasonYears: [2025, 2026, 2027],
        pageSize: 4,
      });

      assert.equal(payload.exportDiagnostics.readOnlyVerified, true);
      assert.equal(payload.exportDiagnostics.totalRowsWrittenVerified, 0);
      assert.equal(payload.exportDiagnostics.totalChangesVerified, 0);
      assert.equal(payload.exportDiagnostics.teamGames.matchingReliableRows, 24);
      assert.equal(payload.exportDiagnostics.teamGames.excludedIncompleteOrMissingScoreRows, 2);
      assert.equal(payload.teamGames.length, 24);
      assert.equal(payload.playerGames.length, 24);
      assert.ok(queries.length > 6);

      // Run scripts/run-stage6-evaluation.ts on the exported JSON
      const exportPath = path.join(tmpDir, 'export.json');
      const reportJsonPath = path.join(tmpDir, 'report.json');
      const reportMdPath = path.join(tmpDir, 'report.md');
      fs.writeFileSync(exportPath, JSON.stringify(payload));

      execFileSync(
        'npx',
        [
          'tsx',
          'scripts/run-stage6-evaluation.ts',
          `--input=${exportPath}`,
          `--report-json=${reportJsonPath}`,
          `--report-md=${reportMdPath}`,
        ],
        { encoding: 'utf-8' }
      );

      const report = JSON.parse(fs.readFileSync(reportJsonPath, 'utf-8'));
      const md = fs.readFileSync(reportMdPath, 'utf-8');

      assert.equal(report.isSyntheticSmokeTest, false);
      assert.equal(report.reportType, 'stage6_real_data_evaluation');
      assert.equal(report.defenseRegistrySummary.source, 'hist_games');
      assert.equal(report.totalPlayerGameRowsLoaded, 24);
      assert.equal(report.totalTeamGameRowsLoaded, 24);
      // Report must NOT embed raw playerGames or teamGames arrays
      assert.equal('playerGames' in report, false);
      assert.equal('teamGames' in report, false);

      // Verify distinct Regular Season (2025 vs 2026) and Playoff (2025) slices
      const r2025 = report.slices.find((s: { id: string }) => s.id === 'season_2025_type_2');
      const r2026 = report.slices.find((s: { id: string }) => s.id === 'season_2026_type_2');
      const p2025 = report.slices.find((s: { id: string }) => s.id === 'season_2025_type_3');
      assert.ok(r2025 && r2026 && p2025);
      assert.equal(r2025.models.length, 17);
      assert.equal(r2025.filterFunnel.allModelsShareIdenticalCommonSample, true);
      assert.equal(r2025.filterFunnel.commonTargetGames, 3);
      assert.equal(r2026.filterFunnel.commonTargetGames, 5);
      assert.equal(p2025.filterFunnel.commonTargetGames, 1);
      assert.equal(r2025.defenseAvailability.length, 6);
      // Season 2027 had 0 rows -> must be warned
      assert.ok(report.warnings.some((w: string) => w.includes('2026-27')));
      assert.ok(md.includes('Opponent Defense Availability & Fallback Counts'));
      assert.ok(!md.includes('SMOKE TEST ONLY'));
    } finally {
      rawDb.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  await runTest('workflow YAML is manual-only, read-only, history-only, and contains zero live DB or mutation refs', () => {
    const yml = fs.readFileSync(WORKFLOW_PATH, 'utf-8');
    // Manual workflow_dispatch only
    const triggerSection = yml.split('\npermissions:')[0];
    assert.ok(/^on:\n  workflow_dispatch:/m.test(triggerSection));
    assert.equal(/\b(schedule|cron|push|pull_request)\s*:/i.test(triggerSection), false);

    // Read-only permissions & no persisted git creds
    assert.ok(yml.includes('\npermissions:\n  contents: read\n'));
    assert.ok(yml.includes('persist-credentials: false'));

    // Exact history DB UUID, zero live DB ID or name references
    assert.ok(yml.includes(ALLOWED_HISTORY_DB_ID));
    assert.equal(yml.includes(BLOCKED_LIVE_DB_ID), false);
    assert.equal(yml.includes('leg-picker-push'), false);

    // Secrets referenced cleanly without echoing values
    assert.ok(yml.includes('secrets.CLOUDFLARE_API_TOKEN'));
    assert.ok(yml.includes('secrets.CLOUDFLARE_ACCOUNT_ID'));
    assert.equal(/echo\s+.*(CLOUDFLARE_API_TOKEN|CLOUDFLARE_ACCOUNT_ID)/i.test(yml), false);

    // Zero prohibited commands or flags
    assert.equal(/\bwrangler\b/i.test(yml), false);
    assert.equal(/\b(INSERT|UPDATE|DELETE|CREATE|ALTER|DROP|TRUNCATE|MIGRATE)\b/.test(yml), false);
    assert.equal(/\bHISTORY_DAILY_WRITE_CAP\b/.test(yml), false);

    // Raw export stays in RUNNER_TEMP and is cleaned up; artifact only uploads reports + diagnostics
    assert.ok(yml.includes('$RUNNER_TEMP/stage6-history-export.json'));
    assert.ok(yml.includes('rm -f "$RUNNER_TEMP/stage6-history-export.json"'));
    assert.ok(yml.includes('artifacts/stage6-evaluation-report.json'));
    assert.ok(yml.includes('artifacts/stage6-evaluation-report.md'));
    assert.ok(yml.includes('artifacts/export-diagnostics.json'));
    assert.equal(/stage6-history-export\.json\s*$/m.test(yml.split('path: |')[1] ?? ''), false);
  });

  console.log(`\nAll ${passed} Stage 6 real-data workflow tests passed.`);
}

main().catch((err) => {
  console.error('TEST FAILED:', err);
  process.exit(1);
});
