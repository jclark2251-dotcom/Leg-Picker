import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  ALLOWED_HISTORY_DB_ID,
  BLOCKED_LIVE_DB_ID,
  CURATED_TEST_SAMPLE_EVENT_IDS,
  CURRENT_SEASON_YEAR,
  DEFAULT_DAILY_CURRENT_GAMES,
  DEFAULT_DAILY_HISTORICAL_GAMES,
  DEFAULT_DAILY_MAX_CURRENT_RETRIES,
  DEFAULT_DAILY_MAX_HISTORICAL_RETRIES,
  DEFAULT_DAILY_WRITE_CAP,
  DISCOVER_BATCH_SIZE,
  HISTORICAL_SEASON_YEARS,
  MIN_DISCOVERY_BATCH_HEADROOM,
  PER_GAME_UPPER_BOUND,
  SUPPORTED_SEASON_TYPES,
  TEST_SAMPLE_MAX_GAMES,
  TEST_SAMPLE_MAX_WRITE_CAP,
  USAGE_WRITE_UPPER_BOUND,
  computeDailyLaneQuotas,
  MeteringError,
  SafetyError,
  buildDailyUsagePreDebitSql,
  buildDailyUsageReconcileSql,
  buildPendingQueueSelectSql,
  buildQueueDiscoverUpsertSql,
  buildQueueUpsertSql,
  buildRetryQueueSelectSql,
  createCloudflareD1HttpClient,
  deduplicatePlayerRows,
  extractVerifiedD1Metrics,
  fetchEspnSummaryWithRetry,
  parseEspnTeamScheduleEvents,
  parseEspnTeamsList,
  runHistoryImport,
  toDbCollectionRunMode,
  validateCollectorConfig,
  validateTargetDatabaseId,
  type D1Client,
  type D1QueryMetrics,
  type SqlParam,
} from './history-import';
import type { RawEspnSummary } from '../src/lib/espnBoxscoreParser';

const LABELS = ['MIN', 'PTS', 'FG', '3PT', 'FT', 'REB', 'AST', 'TO', 'STL', 'BLK', 'OREB', 'DREB', 'PF', '+/-'];

interface NodeSqliteStatement {
  all(...params: unknown[]): Array<Record<string, unknown>>;
  run(...params: unknown[]): { changes: number | bigint };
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
const MIGRATION_0002_SQL = fs.readFileSync(
  path.resolve('history/migrations/0002_model_lab_experiments.sql'),
  'utf-8'
);
const MIGRATION_0003_SQL = fs.readFileSync(
  path.resolve('history/migrations/0003_model_lab_write_safety.sql'),
  'utf-8'
);

function makeTeamStats(overrides: Record<string, string> = {}) {
  const defaults: Record<string, string> = {
    'fieldGoalsMade-fieldGoalsAttempted': '38-92',
    fieldGoalPct: '41',
    'threePointFieldGoalsMade-threePointFieldGoalsAttempted': '19-46',
    threePointFieldGoalPct: '41',
    'freeThrowsMade-freeThrowsAttempted': '8-8',
    freeThrowPct: '100',
    totalRebounds: '44',
    offensiveRebounds: '15',
    defensiveRebounds: '29',
    assists: '27',
    steals: '13',
    blocks: '7',
    turnovers: '15',
    teamTurnovers: '2',
    totalTurnovers: '17',
    technicalFouls: '0',
    totalTechnicalFouls: '0',
    flagrantFouls: '0',
    turnoverPoints: '27',
    fastBreakPoints: '13',
    pointsInPaint: '32',
    fouls: '20',
    largestLead: '22',
  };
  return Object.entries({ ...defaults, ...overrides }).map(([name, displayValue]) => ({
    name,
    displayValue,
  }));
}

function makeSummaryFixture(opts: {
  eventId: string;
  date?: string;
  seasonYear?: number;
  seasonType?: number;
  statusName?: string;
  statusState?: string;
  completed?: boolean;
  gameNote?: string;
  athletesGS?: Array<Record<string, unknown>>;
  athletesBOS?: Array<Record<string, unknown>>;
}): RawEspnSummary {
  return {
    header: {
      id: opts.eventId,
      gameNote: opts.gameNote,
      season: { year: opts.seasonYear ?? 2022, type: opts.seasonType ?? 3, current: false },
      competitions: [
        {
          id: opts.eventId,
          date: opts.date ?? '2022-06-17T01:00Z',
          status: {
            type: {
              id: '3',
              name: opts.statusName ?? 'STATUS_FINAL',
              state: opts.statusState ?? 'post',
              completed: opts.completed ?? true,
              shortDetail: opts.completed === false ? 'Postponed' : 'Final',
              detail: opts.completed === false ? 'Postponed' : 'Final',
            },
          },
          competitors: [
            {
              id: '2',
              homeAway: 'home',
              winner: false,
              score: '90',
              team: { id: '2', abbreviation: 'BOS', displayName: 'Boston Celtics' },
            },
            {
              id: '9',
              homeAway: 'away',
              winner: true,
              score: '103',
              team: { id: '9', abbreviation: 'GS', displayName: 'Golden State Warriors' },
            },
          ],
        },
      ],
    },
    boxscore: {
      teams: [
        {
          team: { id: '9', abbreviation: 'GS', displayName: 'Golden State Warriors', slug: 'golden-state-warriors' },
          homeAway: 'away',
          statistics: makeTeamStats(),
        },
        {
          team: { id: '2', abbreviation: 'BOS', displayName: 'Boston Celtics', slug: 'boston-celtics' },
          homeAway: 'home',
          statistics: makeTeamStats({ turnovers: '22', teamTurnovers: '1', totalTurnovers: '23', turnoverPoints: '20' }),
        },
      ],
      players: [
        {
          team: { id: '9', abbreviation: 'GS' },
          statistics: [
            {
              labels: LABELS,
              athletes: (opts.athletesGS || [
                {
                  athlete: { id: '3149673', displayName: 'Pascal Siakam', position: { abbreviation: 'F' } },
                  active: true, starter: true, didNotPlay: false, ejected: false,
                  reason: "COACH'S DECISION",
                  stats: ['40', '30', '11-20', '3-3', '5-9', '10', '7', '2', '1', '1', '3', '7', '3', '+7'],
                },
                {
                  athlete: { id: '3155526', displayName: 'Dillon Brooks', position: { abbreviation: 'F' } },
                  active: false, starter: true, didNotPlay: false, ejected: false,
                  stats: ['31', '12x', '7-9', '2-3', '2-4', '6', '0', '0', '2', '0', '2', '4', '2', '--'],
                },
                {
                  athlete: { id: '4433134', displayName: 'Scottie Barnes', position: { abbreviation: 'F' } },
                  active: false, starter: false, didNotPlay: true, ejected: false,
                  reason: 'RIGHT KNEE INJURY',
                  stats: [],
                },
                {
                  athlete: { id: '4397999', displayName: 'Cameron Parker', position: { abbreviation: 'G' } },
                  active: false, starter: false, didNotPlay: false, ejected: false,
                  stats: ['--', '0', '0-0', '0-0', '0-0', '0', '0', '0', '0', '0', '0', '0', '0', '0'],
                },
              ]) as NonNullable<NonNullable<RawEspnSummary['boxscore']>['players']>[number]['statistics'] extends Array<infer S>
                ? S extends { athletes?: infer A } ? A : never
                : never,
            },
          ],
        },
        {
          team: { id: '2', abbreviation: 'BOS' },
          statistics: [
            {
              labels: LABELS,
              athletes: (opts.athletesBOS || [
                {
                  athlete: { id: '4065648', displayName: 'Jayson Tatum', position: { abbreviation: 'F' } },
                  active: true, starter: true, didNotPlay: false, ejected: false,
                  stats: ['38', '24', '9-18', '3-8', '3-4', '7', '4', '3', '1', '0', '1', '6', '2', '-8'],
                },
              ]) as NonNullable<NonNullable<RawEspnSummary['boxscore']>['players']>[number]['statistics'] extends Array<infer S>
                ? S extends { athletes?: infer A } ? A : never
                : never,
            },
          ],
        },
      ],
    },
  };
}

class SqliteMockD1 implements D1Client {
  sqlLog: Array<{ sql: string; params: SqlParam[]; label: string; changes: number; rowsWritten: number }> = [];
  trueRowsWritten = 0;
  trueRowsWrittenByDay = new Map<string, number>();
  constructor(
    readonly db: NodeSqliteDatabase,
    private readonly nowFn: () => number,
    private readonly meterOverride?: (label: string, sql: string, changes: number) => number
  ) {}

  async query(sql: string, params: SqlParam[] = [], label = 'query'): Promise<D1QueryMetrics> {
    assert.ok(!/INSERT\s+OR\s+REPLACE/i.test(sql), `Forbidden INSERT OR REPLACE in ${label}`);
    const trimmed = sql.trim();
    const isRead = /^(SELECT|PRAGMA|EXPLAIN)/i.test(trimmed);
    const stmt = this.db.prepare(trimmed);

    if (isRead) {
      const results = stmt.all(...params);
      this.sqlLog.push({ sql: trimmed, params, label, changes: 0, rowsWritten: 0 });
      return { rowsWritten: 0, changes: 0, results };
    }

    const res = stmt.run(...params);
    const changes = Number(res.changes);
    const defaultRw = changes > 0 ? 1 : 0;
    const rowsWritten = this.meterOverride ? this.meterOverride(label, trimmed, changes) : defaultRw;
    this.trueRowsWritten += rowsWritten;
    const day = new Date(this.nowFn()).toISOString().slice(0, 10);
    this.trueRowsWrittenByDay.set(day, (this.trueRowsWrittenByDay.get(day) || 0) + rowsWritten);
    this.sqlLog.push({ sql: trimmed, params, label, changes, rowsWritten });
    return { rowsWritten, changes, results: [] };
  }
}

function makeMockFetch(
  handlers: Record<string, (attempt: number) => Response | Promise<Response>>
): { fetchImpl: typeof fetch; attempts: Record<string, number>; urls: string[] } {
  const attempts: Record<string, number> = {};
  const urls: string[] = [];
  const fetchImpl = (async (input: RequestInfo | URL) => {
    const url = String(input);
    urls.push(url);
    const m = url.match(/event=(\d+)/);
    const eid = m ? m[1] : url;
    attempts[eid] = (attempts[eid] || 0) + 1;
    const fn = handlers[eid];
    if (!fn) return new Response('Not found', { status: 404 });
    return fn(attempts[eid]);
  }) as typeof fetch;
  return { fetchImpl, attempts, urls };
}

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...headers },
  });
}

async function openInMemoryDb(): Promise<NodeSqliteDatabase> {
  const mod = (await import('node:sqlite' as string)) as {
    DatabaseSync: new (filename: string) => NodeSqliteDatabase;
  };
  const db = new mod.DatabaseSync(':memory:');
  db.exec(SCHEMA_SQL);
  db.exec(MIGRATION_0002_SQL);
  db.exec(MIGRATION_0003_SQL);
  return db;
}

async function main() {
  let passed = 0;
  async function test(name: string, fn: () => void | Promise<void>) {
    await fn();
    passed++;
    console.log(`PASS: ${name}`);
  }

  // -------------------------------------------------------------------------
  // 1. Database ID protection & config validation
  // -------------------------------------------------------------------------
  await test('database ID protection blocks live DB and unknown UUIDs', async () => {
    assert.throws(() => validateTargetDatabaseId(BLOCKED_LIVE_DB_ID), SafetyError);
    assert.throws(() => validateTargetDatabaseId('00000000-0000-0000-0000-000000000000'), SafetyError);
    assert.throws(() => validateTargetDatabaseId(''), SafetyError);
    assert.equal(validateTargetDatabaseId(ALLOWED_HISTORY_DB_ID), ALLOWED_HISTORY_DB_ID);

    // HTTP client also rejects INSERT OR REPLACE and blocked DB ID
    assert.throws(
      () =>
        createCloudflareD1HttpClient({
          accountId: 'acc',
          databaseId: BLOCKED_LIVE_DB_ID,
          apiToken: 'tok',
        }),
      SafetyError
    );
    const client = createCloudflareD1HttpClient({
      accountId: 'acc',
      databaseId: ALLOWED_HISTORY_DB_ID,
      apiToken: 'tok',
      fetchImpl: (async () => {
        throw new Error('fetch must not be called');
      }) as typeof fetch,
    });
    await assert.rejects(
      () => client.query('INSERT OR REPLACE INTO hist_teams VALUES (1,2,3,4,5)'),
      SafetyError
    );
  });

  await test('test_sample enforces max 15 games, max 5000 writes, min 1000ms pacing, no season discovery, mode mapping', () => {
    assert.equal(toDbCollectionRunMode('test_sample'), 'recheck');
    assert.equal(toDbCollectionRunMode('backfill'), 'backfill');
    assert.ok(CURATED_TEST_SAMPLE_EVENT_IDS.length <= TEST_SAMPLE_MAX_GAMES);

    const base = {
      mode: 'test_sample' as const,
      accountId: 'acc',
      databaseId: ALLOWED_HISTORY_DB_ID,
      apiToken: 'tok',
      maxGames: 15,
      dailyWriteCap: TEST_SAMPLE_MAX_WRITE_CAP,
      pacingMs: 1000,
      dryRun: false,
    };
    const ok = validateCollectorConfig(base);
    assert.equal(ok.dbMode, 'recheck');
    assert.equal(ok.eventIds.length, CURATED_TEST_SAMPLE_EVENT_IDS.length);

    assert.throws(() => validateCollectorConfig({ ...base, maxGames: 16 }), SafetyError);
    assert.throws(() => validateCollectorConfig({ ...base, dailyWriteCap: 5001 }), SafetyError);
    assert.throws(() => validateCollectorConfig({ ...base, mode: 'backfill', dailyWriteCap: 45001 }), SafetyError);
    assert.throws(() => validateCollectorConfig({ ...base, pacingMs: 999 }), SafetyError);
    assert.throws(() => validateCollectorConfig({ ...base, eventIds: ['bad-id'] }), SafetyError);
    assert.throws(
      () =>
        validateCollectorConfig({
          ...base,
          eventIds: Array.from({ length: 16 }, (_, i) => String(401000000 + i)),
        }),
      SafetyError
    );
  });

  await test('expanded curated test sample contains 15 unique verified IDs covering 2021-22 through 2025-26', () => {
    const originalSix = [
      '401360460',
      '401442535',
      '401585183',
      '401607495',
      '401704921',
      '401705090',
    ];
    const verifiedMeta: Array<{
      eventId: string;
      dateUtc: string;
      seasonYear: number;
      seasonType: 2 | 3 | 5;
      isFinal: boolean;
    }> = [
      { eventId: '401360460', dateUtc: '2022-01-15T23:30Z', seasonYear: 2022, seasonType: 2, isFinal: true },
      { eventId: '401442535', dateUtc: '2022-06-17T01:00Z', seasonYear: 2022, seasonType: 3, isFinal: true },
      { eventId: '401585183', dateUtc: '2024-01-15T18:00Z', seasonYear: 2024, seasonType: 2, isFinal: true },
      { eventId: '401607495', dateUtc: '2023-12-10T01:30Z', seasonYear: 2024, seasonType: 2, isFinal: true },
      { eventId: '401704921', dateUtc: '2024-12-09T01:30Z', seasonYear: 2025, seasonType: 2, isFinal: true },
      { eventId: '401705090', dateUtc: '2025-01-10T03:30Z', seasonYear: 2025, seasonType: 2, isFinal: false },
      { eventId: '401468805', dateUtc: '2023-01-15T20:30Z', seasonYear: 2023, seasonType: 2, isFinal: true },
      { eventId: '401539672', dateUtc: '2023-04-12T02:00Z', seasonYear: 2023, seasonType: 5, isFinal: true },
      { eventId: '401544850', dateUtc: '2023-06-13T00:30Z', seasonYear: 2023, seasonType: 3, isFinal: true },
      { eventId: '401654655', dateUtc: '2024-04-16T23:30Z', seasonYear: 2024, seasonType: 5, isFinal: true },
      { eventId: '401656363', dateUtc: '2024-06-18T00:30Z', seasonYear: 2024, seasonType: 3, isFinal: true },
      { eventId: '401766459', dateUtc: '2025-04-16T02:00Z', seasonYear: 2025, seasonType: 5, isFinal: true },
      { eventId: '401766128', dateUtc: '2025-06-23T00:00Z', seasonYear: 2025, seasonType: 3, isFinal: true },
      { eventId: '401810435', dateUtc: '2026-01-16T00:30Z', seasonYear: 2026, seasonType: 2, isFinal: true },
      { eventId: '401859966', dateUtc: '2026-06-11T00:30Z', seasonYear: 2026, seasonType: 3, isFinal: true },
    ];

    assert.equal(CURATED_TEST_SAMPLE_EVENT_IDS.length, 15);
    assert.ok(CURATED_TEST_SAMPLE_EVENT_IDS.length <= TEST_SAMPLE_MAX_GAMES);
    assert.equal(new Set(CURATED_TEST_SAMPLE_EVENT_IDS).size, 15);
    assert.ok(CURATED_TEST_SAMPLE_EVENT_IDS.every((id) => /^\d+$/.test(id)));

    for (const id of originalSix) {
      assert.ok(CURATED_TEST_SAMPLE_EVENT_IDS.includes(id), `Missing original curated ID ${id}`);
    }
    assert.deepEqual(
      [...CURATED_TEST_SAMPLE_EVENT_IDS],
      verifiedMeta.map((m) => m.eventId)
    );

    const seasonsCovered = new Set(verifiedMeta.map((m) => m.seasonYear));
    assert.deepEqual([...seasonsCovered].sort(), [2022, 2023, 2024, 2025, 2026]);

    const finalByType = new Map<number, number>();
    let nonFinalCount = 0;
    for (const m of verifiedMeta) {
      if (m.isFinal) {
        finalByType.set(m.seasonType, (finalByType.get(m.seasonType) || 0) + 1);
      } else {
        nonFinalCount++;
      }
      assert.ok(m.seasonType === 2 || m.seasonType === 3 || m.seasonType === 5);
    }
    // Every season 2022-2026 has at least one final regular-season (2) and playoff (3) game
    for (const season of [2022, 2023, 2024, 2025, 2026]) {
      assert.ok(verifiedMeta.some((m) => m.seasonYear === season && m.seasonType === 2 && m.isFinal));
      assert.ok(verifiedMeta.some((m) => m.seasonYear === season && m.seasonType === 3 && m.isFinal));
    }
    assert.equal(finalByType.get(2), 6); // 5 regular-season games + 1 NBA Cup Final (type 2)
    assert.equal(finalByType.get(3), 5); // 5 playoff games: 2022-2026
    assert.equal(finalByType.get(5), 3); // 3 play-in games: 2023, 2024, 2025
    assert.equal(nonFinalCount, 1);
  });

  // -------------------------------------------------------------------------
  // 2. Finality filtering, player classification, missing stats, duplicate IDs
  // -------------------------------------------------------------------------
  await test('finality filtering skips postponed, unfinished, and preseason games cleanly', async () => {
    const db = await openInMemoryDb();
    let now = Date.UTC(2026, 11, 22, 10, 0, 0);
    const d1 = new SqliteMockD1(db, () => now);
    const mock = makeMockFetch({
      '100': () => jsonResponse(makeSummaryFixture({ eventId: '100', seasonType: 2 })),
      '101': () => jsonResponse(makeSummaryFixture({ eventId: '101', statusName: 'STATUS_POSTPONED', statusState: 'post', completed: false })),
      '102': () => jsonResponse(makeSummaryFixture({ eventId: '102', statusName: 'STATUS_IN_PROGRESS', statusState: 'in', completed: false })),
      '103': () => jsonResponse(makeSummaryFixture({ eventId: '103', seasonType: 1, statusName: 'STATUS_FINAL', completed: true })),
    });
    const summary = await runHistoryImport(
      {
        mode: 'test_sample',
        accountId: 'acc',
        databaseId: ALLOWED_HISTORY_DB_ID,
        apiToken: 'tok',
        maxGames: 10,
        dailyWriteCap: 5000,
        pacingMs: 1000,
        dryRun: false,
        eventIds: ['100', '101', '102', '103'],
      },
      { fetchImpl: mock.fetchImpl, d1Client: d1, sleepImpl: async (ms) => { now += ms; }, nowImpl: () => now, log: () => {} }
    );
    assert.equal(summary.status, 'completed');
    assert.equal(summary.dbMode, 'recheck');
    assert.equal(summary.gamesImported, 1);
    assert.equal(summary.gamesSkipped, 3);
    assert.equal(db.prepare('SELECT COUNT(*) AS c FROM hist_games').all()[0].c, 1);
    const qRows = db.prepare('SELECT event_id, state, discovered_season_type FROM hist_game_queue ORDER BY event_id').all();
    assert.deepEqual(qRows.map((r) => [r.event_id, r.state, r.discovered_season_type]), [
      ['100', 'imported', 2],
      ['101', 'skipped_nonfinal', 3],
      ['102', 'skipped_nonfinal', 3],
      ['103', 'skipped_nonfinal', null],
    ]);
    db.close();
  });

  await test('player classifications, nullable stats, JSON completeness, and duplicate quarantine', async () => {
    const db = await openInMemoryDb();
    let now = Date.UTC(2026, 11, 22, 10, 5, 0);
    const d1 = new SqliteMockD1(db, () => now);
    const dupFixture = makeSummaryFixture({
      eventId: '200',
      athletesGS: [
        // played full
        { athlete: { id: 'p_ok', displayName: 'Full Played', position: { abbreviation: 'G' } }, active: true, starter: true, didNotPlay: false, stats: ['30', '18', '7-12', '2-4', '2-2', '5', '4', '1', '1', '0', '1', '4', '2', '+5'] },
        // played missing required (PTS malformed) + missing optional (plusMinus='--')
        { athlete: { id: 'p_part', displayName: 'Partial Played', position: { abbreviation: 'F' } }, active: false, starter: true, didNotPlay: false, reason: "COACH'S DECISION", stats: ['28', 'bad', '5-9', '1-2', '0-0', '4', '2', '1', '0', '0', '1', '3', '2', '--'] },
        // DNP
        { athlete: { id: 'p_dnp', displayName: 'Injured DNP', position: { abbreviation: 'C' } }, active: false, starter: false, didNotPlay: true, reason: 'ANKLE SPRAIN', stats: [] },
        // unknown (MIN='--')
        { athlete: { id: 'p_unk', displayName: 'Dash Min', position: { abbreviation: 'G' } }, active: false, starter: false, didNotPlay: false, stats: ['--', '0', '0-0', '0-0', '0-0', '0', '0', '0', '0', '0', '0', '0', '0', '0'] },
        // identical duplicate (must dedupe to 1 row)
        { athlete: { id: 'p_dup_same', displayName: 'Same Dup', position: { abbreviation: 'F' } }, active: true, starter: false, didNotPlay: false, stats: ['12', '4', '2-3', '0-0', '0-0', '2', '1', '0', '0', '0', '0', '2', '1', '0'] },
        { athlete: { id: 'p_dup_same', displayName: 'Same Dup', position: { abbreviation: 'F' } }, active: true, starter: false, didNotPlay: false, stats: ['12', '4', '2-3', '0-0', '0-0', '2', '1', '0', '0', '0', '0', '2', '1', '0'] },
        // conflicting duplicate (must quarantine — 0 rows written)
        { athlete: { id: 'p_dup_conflict', displayName: 'Conflict Dup', position: { abbreviation: 'G' } }, active: true, starter: false, didNotPlay: false, stats: ['10', '6', '3-4', '0-0', '0-0', '1', '1', '0', '0', '0', '0', '1', '1', '+1'] },
      ],
      athletesBOS: [
        { athlete: { id: 'p_dup_conflict', displayName: 'Conflict Dup', position: { abbreviation: 'G' } }, active: true, starter: false, didNotPlay: false, stats: ['10', '14', '6-8', '2-2', '0-0', '1', '1', '0', '0', '0', '0', '1', '1', '-2'] },
      ],
    });
    const mock = makeMockFetch({ '200': () => jsonResponse(dupFixture) });
    const summary = await runHistoryImport(
      {
        mode: 'test_sample',
        accountId: 'acc',
        databaseId: ALLOWED_HISTORY_DB_ID,
        apiToken: 'tok',
        maxGames: 5,
        dailyWriteCap: 5000,
        pacingMs: 1000,
        dryRun: false,
        eventIds: ['200'],
      },
      { fetchImpl: mock.fetchImpl, d1Client: d1, sleepImpl: async () => {}, nowImpl: () => now, log: () => {} }
    );
    assert.deepEqual(summary.outcomes[0].dedupedPlayerIds, ['p_dup_same']);
    assert.deepEqual(summary.outcomes[0].quarantinedPlayerIds, ['p_dup_conflict']);
    const rows = db.prepare('SELECT player_id, player_status, stats_complete, values_complete, missing_required_fields, missing_optional_fields, pts, plus_minus, raw_reason FROM hist_player_game_stats ORDER BY player_id').all();
    assert.equal(rows.length, 5);
    const byId = new Map(rows.map((r) => [String(r.player_id), r]));
    assert.equal(byId.has('p_dup_conflict'), false);
    assert.equal(byId.get('p_ok')!.values_complete, 1);
    assert.equal(byId.get('p_part')!.player_status, 'played');
    assert.equal(byId.get('p_part')!.stats_complete, 1);
    assert.equal(byId.get('p_part')!.values_complete, 0);
    assert.equal(byId.get('p_part')!.missing_required_fields, '["pts"]');
    assert.equal(byId.get('p_part')!.missing_optional_fields, '["plusMinus"]');
    assert.equal(byId.get('p_part')!.pts, null);
    assert.equal(byId.get('p_part')!.plus_minus, null);
    assert.equal(byId.get('p_part')!.raw_reason, null);
    assert.equal(byId.get('p_dnp')!.player_status, 'dnp');
    assert.equal(byId.get('p_dnp')!.stats_complete, 0);
    assert.equal(byId.get('p_dnp')!.values_complete, 0);
    assert.equal(byId.get('p_dnp')!.missing_required_fields, '[]');
    assert.equal(byId.get('p_unk')!.player_status, 'unknown');
    assert.equal(byId.get('p_unk')!.missing_required_fields, '["min"]');
    assert.equal(deduplicatePlayerRows([]).safeRows.length, 0);
    db.close();
  });

  // -------------------------------------------------------------------------
  // 3. UPSERT idempotency + metadata change detection + revision bump
  // -------------------------------------------------------------------------
  await test('re-importing unchanged sample produces 0 data changes; metadata change bumps revision', async () => {
    const db = await openInMemoryDb();
    let now = Date.UTC(2026, 11, 22, 11, 0, 0);
    const d1 = new SqliteMockD1(db, () => now);
    let activeFlag = false;
    const mock = makeMockFetch({
      '401442535': () => {
        const fx = makeSummaryFixture({ eventId: '401442535' });
        fx.boxscore!.players![0].statistics![0].athletes![1].active = activeFlag;
        return jsonResponse(fx);
      },
    });
    const cfg = {
      mode: 'test_sample' as const,
      accountId: 'acc',
      databaseId: ALLOWED_HISTORY_DB_ID,
      apiToken: 'tok',
      maxGames: 5,
      dailyWriteCap: 5000,
      pacingMs: 1000,
      dryRun: false,
      eventIds: ['401442535'],
    };

    // Run 1: initial import
    const r1 = await runHistoryImport(cfg, { fetchImpl: mock.fetchImpl, d1Client: d1, sleepImpl: async () => {}, nowImpl: () => now, log: () => {} });
    assert.equal(r1.gamesImported, 1);
    assert.ok(r1.outcomes[0].changesCount > 0);
    assert.equal(db.prepare('SELECT revision FROM hist_games WHERE event_id = ?').all('401442535')[0].revision, 1);

    // Run 2: exact same data at a later timestamp -> MUST produce 0 changes!
    now += 60_000;
    const logStart = d1.sqlLog.length;
    const r2 = await runHistoryImport(cfg, { fetchImpl: mock.fetchImpl, d1Client: d1, sleepImpl: async () => {}, nowImpl: () => now, log: () => {} });
    assert.equal(r2.outcomes[0].changesCount, 0, 'Unchanged re-import must yield 0 changes');
    assert.equal(r2.outcomes[0].actualRowsWritten, 0, 'Unchanged re-import must yield 0 data rows written');
    const gameDataLogs = d1.sqlLog
      .slice(logStart)
      .filter(
        (l) =>
          /^(team|game|player|tgs|pgs|queue_imported)_/.test(l.label) &&
          !l.label.endsWith('_pre_debit') &&
          !l.label.endsWith('_reconcile') &&
          !l.label.includes('_shared_ledger_')
      );
    assert.ok(gameDataLogs.length > 0, 'Expected game data UPSERT logs');
    assert.ok(gameDataLogs.every((l) => l.changes === 0), 'Every table UPSERT must report 0 changes on unchanged re-import');
    assert.equal(db.prepare('SELECT revision FROM hist_games WHERE event_id = ?').all('401442535')[0].revision, 1);

    // Run 3: metadata-only change (espn_active_flag false -> true) MUST update player row & bump revision
    now += 60_000;
    activeFlag = true;
    const r3 = await runHistoryImport(cfg, { fetchImpl: mock.fetchImpl, d1Client: d1, sleepImpl: async () => {}, nowImpl: () => now, log: () => {} });
    assert.ok(r3.outcomes[0].changesCount >= 2, 'Metadata change + revision bump must register');
    assert.equal(db.prepare('SELECT revision FROM hist_games WHERE event_id = ?').all('401442535')[0].revision, 2);
    assert.equal(db.prepare('SELECT espn_active_flag FROM hist_player_game_stats WHERE event_id = ? AND player_id = ?').all('401442535', '3155526')[0].espn_active_flag, 1);
    db.close();
  });

  // -------------------------------------------------------------------------
  // 4. Negative reconciliation protection + UTC rollover + daily cap stop
  // -------------------------------------------------------------------------
  await test('negative reconciliation uses safe UPDATE on pre-debited UTC day and stays >= true writes', async () => {
    assert.throws(() => buildDailyUsagePreDebitSql('2026-12-22', -1, 0), SafetyError);
    const recon = buildDailyUsageReconcileSql('2026-12-22', -77, 1, 72, 100);
    assert.ok(/^UPDATE\s+hist_daily_usage/i.test(recon.sql));
    assert.ok(/MAX\(0,/i.test(recon.sql));

    const db = await openInMemoryDb();
    // Simulate midnight UTC rollover mid-game (Step A on 2026-12-22, Step C on 2026-12-23!)
    let callClock = 0;
    const nowFn = () => {
      callClock++;
      return callClock <= 5
        ? Date.UTC(2026, 11, 22, 23, 59, 59)
        : Date.UTC(2026, 11, 23, 0, 0, 5);
    };
    const d1 = new SqliteMockD1(db, nowFn, (label, _sql, changes) => {
      if (label.endsWith('_pre_debit') || label.endsWith('_reconcile') || label.startsWith('collection_run_')) return 1;
      return changes > 0 ? 2 : 0; // simulate 2 writes/row including secondary index
    });
    const mock = makeMockFetch({ '401442535': () => jsonResponse(makeSummaryFixture({ eventId: '401442535' })) });
    const summary = await runHistoryImport(
      {
        mode: 'test_sample',
        accountId: 'acc',
        databaseId: ALLOWED_HISTORY_DB_ID,
        apiToken: 'tok',
        maxGames: 5,
        dailyWriteCap: 5000,
        pacingMs: 1000,
        dryRun: false,
        eventIds: ['401442535'],
      },
      { fetchImpl: mock.fetchImpl, d1Client: d1, sleepImpl: async () => {}, nowImpl: nowFn, log: () => {} }
    );
    assert.equal(summary.status, 'completed');
    const usageRows = db.prepare('SELECT day_utc, rows_written_actual FROM hist_daily_usage ORDER BY day_utc').all();
    const totalPersisted = usageRows.reduce((s, r) => s + Number(r.rows_written_actual), 0);
    assert.ok(totalPersisted >= d1.trueRowsWritten, `persisted ${totalPersisted} < true ${d1.trueRowsWritten}`);
    assert.ok(usageRows.every((r) => Number(r.rows_written_actual) >= 0));
    db.close();
  });

  await test('daily write cap stops cleanly before exceeding cap and accounts for collection_runs', async () => {
    const db = await openInMemoryDb();
    let now = Date.UTC(2026, 11, 22, 12, 0, 0);
    const cap = 220; // allows run_start + 2 reconciled games (including shared ledger overhead), blocks game 3 before exceeding cap
    const d1 = new SqliteMockD1(db, () => now, () => 1);
    const mock = makeMockFetch({
      '1': () => jsonResponse(makeSummaryFixture({ eventId: '1' })),
      '2': () => jsonResponse(makeSummaryFixture({ eventId: '2' })),
      '3': () => jsonResponse(makeSummaryFixture({ eventId: '3' })),
    });
    const summary = await runHistoryImport(
      {
        mode: 'test_sample',
        accountId: 'acc',
        databaseId: ALLOWED_HISTORY_DB_ID,
        apiToken: 'tok',
        maxGames: 3,
        dailyWriteCap: cap,
        pacingMs: 1000,
        dryRun: false,
        eventIds: ['1', '2', '3'],
      },
      { fetchImpl: mock.fetchImpl, d1Client: d1, sleepImpl: async () => {}, nowImpl: () => now, log: () => {} }
    );
    assert.equal(summary.status, 'paused_quota');
    assert.equal(summary.gamesImported, 2);
    assert.ok(d1.trueRowsWritten <= cap, `true writes ${d1.trueRowsWritten} > cap ${cap}`);
    const runRow = db.prepare('SELECT status, rows_written_actual FROM hist_collection_runs').all()[0];
    assert.equal(runRow.status, 'paused_quota');
    db.close();
  });

  // -------------------------------------------------------------------------
  // 5. ESPN 429 Retry-After, 5xx backoff, 404 permanent, pacing, timeout
  // -------------------------------------------------------------------------
  await test('ESPN 429 Retry-After, 5xx exponential backoff, 404 permanent, and pacing', async () => {
    const sleeps: number[] = [];
    let now = 1_000_000;
    const sleepImpl = async (ms: number) => {
      sleeps.push(ms);
      now += ms;
    };
    const mock = makeMockFetch({
      '500': (a) => (a === 1 ? new Response('err', { status: 503 }) : jsonResponse(makeSummaryFixture({ eventId: '500' }))),
      '429': (a) =>
        a === 1
          ? new Response('rate limit', { status: 429, headers: { 'Retry-After': '2' } })
          : jsonResponse(makeSummaryFixture({ eventId: '429' })),
      '404': () => new Response('missing', { status: 404 }),
      '4290': () => new Response('still limited', { status: 429 }),
    });

    const db = await openInMemoryDb();
    const d1 = new SqliteMockD1(db, () => now, () => 1);
    const summary = await runHistoryImport(
      {
        mode: 'test_sample',
        accountId: 'acc',
        databaseId: ALLOWED_HISTORY_DB_ID,
        apiToken: 'tok',
        maxGames: 4,
        dailyWriteCap: 5000,
        pacingMs: 1000,
        dryRun: false,
        maxRetries: 2,
        baseBackoffMs: 500,
        eventIds: ['500', '429', '404', '4290'],
      },
      { fetchImpl: mock.fetchImpl, d1Client: d1, sleepImpl, nowImpl: () => now, log: () => {} }
    );
    assert.equal(summary.status, 'paused_rate_limit');
    assert.equal(mock.attempts['500'], 2);
    assert.equal(mock.attempts['429'], 2);
    assert.equal(mock.attempts['404'], 1); // permanent error — no retry!
    assert.equal(mock.attempts['4290'], 3); // initial + 2 retries
    assert.ok(sleeps.includes(2000), `expected 2000ms Retry-After sleep, got ${sleeps.join(',')}`);
    assert.ok(sleeps.some((s) => s >= 1000), 'expected >= 1000ms pacing delay');
    const q404 = db.prepare('SELECT state, attempts, last_http_status FROM hist_game_queue WHERE event_id = ?').all('404')[0];
    assert.equal(q404.state, 'permanent_error');
    assert.equal(q404.attempts, 1);
    assert.equal(q404.last_http_status, 404);
    db.close();

    // Direct invalid JSON check
    const badJson = await fetchEspnSummaryWithRetry('999', {
      pacer: { wait: async () => {}, markCompleted: () => {} } as never,
      fetchImpl: (async () => new Response('{not json', { status: 200 })) as typeof fetch,
      sleepImpl: async () => {},
      nowImpl: () => 0,
      timeoutMs: 1000,
      maxRetries: 1,
      baseBackoffMs: 100,
    });
    assert.equal(badJson.ok, false);
    if (!badJson.ok) assert.equal(badJson.kind, 'permanent');
  });

  await test('slow ESPN responses still wait a full >= 1000ms after completion before next request', async () => {
    let now = 10_000;
    let inFlight = 0;
    let maxInFlight = 0;
    const timeline: Array<{ eventId: string; startAt: number; endAt: number; status: number }> = [];
    const attempts: Record<string, number> = {};

    const sleepImpl = async (ms: number) => {
      now += ms;
    };

    const fetchImpl = (async (input: RequestInfo | URL) => {
      const m = String(input).match(/event=(\d+)/);
      const eventId = m ? m[1] : String(input);
      attempts[eventId] = (attempts[eventId] || 0) + 1;

      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      const startAt = now;

      // Simulate slow network latency exceeding pacing_ms (1000ms)
      let durationMs = 2500;
      let status = 200;
      let headers: Record<string, string> = { 'Content-Type': 'application/json' };
      let body: unknown = makeSummaryFixture({ eventId });

      if (eventId === '700') {
        durationMs = 2500; // slow 200
      } else if (eventId === '701' && attempts[eventId] === 1) {
        durationMs = 1800; // slow 503 triggering retry with baseBackoffMs=400
        status = 503;
        body = { error: 'temporary' };
      } else if (eventId === '702') {
        durationMs = 1500; // slow permanent 404
        status = 404;
        body = { error: 'missing' };
      } else if (eventId === '703' && attempts[eventId] === 1) {
        durationMs = 1500; // slow 429 with Retry-After: 2
        status = 429;
        headers = { ...headers, 'Retry-After': '2' };
        body = { error: 'rate_limit' };
      } else {
        durationMs = 1200;
      }

      now += durationMs;
      const endAt = now;
      inFlight--;
      timeline.push({ eventId, startAt, endAt, status });
      return new Response(JSON.stringify(body), { status, headers });
    }) as typeof fetch;

    const summary = await runHistoryImport(
      {
        mode: 'test_sample',
        accountId: '',
        databaseId: ALLOWED_HISTORY_DB_ID,
        apiToken: '',
        maxGames: 4,
        dailyWriteCap: 5000,
        pacingMs: 1000,
        dryRun: true,
        maxRetries: 2,
        baseBackoffMs: 400,
        eventIds: ['700', '701', '702', '703'],
      },
      { fetchImpl, sleepImpl, nowImpl: () => now, log: () => {} }
    );

    assert.equal(summary.status, 'completed');
    assert.equal(maxInFlight, 1, 'Requests must remain strictly sequential');
    // 700 (200), 701 (503, 200), 702 (404), 703 (429, 200) = 6 requests
    assert.equal(timeline.length, 6);

    for (let i = 1; i < timeline.length; i++) {
      const prev = timeline[i - 1];
      const curr = timeline[i];
      const gap = curr.startAt - prev.endAt;
      assert.ok(
        gap >= 1000,
        `Expected >= 1000ms gap after ${prev.eventId}(${prev.status}) ended at ${prev.endAt} before ${curr.eventId} started at ${curr.startAt}, got ${gap}ms`
      );
    }

    // Verify 429 Retry-After: 2 respected from completion of the slow 429 response
    const idx429 = timeline.findIndex((t) => t.eventId === '703' && t.status === 429);
    assert.equal(timeline[idx429 + 1].startAt - timeline[idx429].endAt, 2000);
  });

  // -------------------------------------------------------------------------
  // 6. Dry-run mode + invalid D1 metering + cleanup SQL sanity check
  // -------------------------------------------------------------------------
  await test('dry-run mode executes zero D1 queries/writes', async () => {
    let d1Called = false;
    const d1: D1Client = {
      async query() {
        d1Called = true;
        throw new Error('D1 must not be called in dry-run');
      },
    };
    const mock = makeMockFetch({
      '401442535': () => jsonResponse(makeSummaryFixture({ eventId: '401442535' })),
      '401705090': () => jsonResponse(makeSummaryFixture({ eventId: '401705090', statusName: 'STATUS_POSTPONED', completed: false })),
    });
    const summary = await runHistoryImport(
      {
        mode: 'test_sample',
        accountId: '',
        databaseId: ALLOWED_HISTORY_DB_ID,
        apiToken: '',
        maxGames: 2,
        dailyWriteCap: 5000,
        pacingMs: 1000,
        dryRun: true,
        eventIds: ['401442535', '401705090'],
      },
      { fetchImpl: mock.fetchImpl, d1Client: d1, sleepImpl: async () => {}, log: () => {} }
    );
    assert.equal(d1Called, false);
    assert.equal(summary.totalRowsWrittenActual, 0);
    assert.equal(summary.outcomes[0].status, 'dry_run_final');
    assert.equal(summary.outcomes[1].status, 'skipped_nonfinal');
    assert.deepEqual(summary.parsedData, {
      finalGamesParsed: 1,
      playerGameRows: 5,
      playedRows: 3,
      dnpRows: 1,
      unknownRows: 1,
      teamGameStatRows: 2,
      incompletePlayerRows: 2,
      missingRequiredFieldValues: 2,
      missingOptionalFieldValues: 1,
    });
    assert.equal(
      summary.parsedData.playedRows +
        summary.parsedData.dnpRows +
        summary.parsedData.unknownRows,
      summary.parsedData.playerGameRows
    );
  });

  await test('parsedData summary accumulates final games, excludes skipped games, counts structural gaps, and is present on early return', async () => {
    const mock = makeMockFetch({
      '300': () => jsonResponse(makeSummaryFixture({ eventId: '300', seasonType: 2 })),
      '301': () =>
        jsonResponse(
          makeSummaryFixture({
            eventId: '301',
            seasonType: 3,
            athletesGS: [
              // Played complete (0 missing)
              {
                athlete: { id: 'g2_ok', displayName: 'Clean Starter', position: { abbreviation: 'G' } },
                active: true, starter: true, didNotPlay: false,
                stats: ['35', '22', '8-15', '3-6', '3-3', '4', '6', '2', '1', '0', '1', '3', '2', '+9'],
              },
              // Non-DNP with structureComplete=false (short stats array) -> unknown & incomplete
              {
                athlete: { id: 'g2_short', displayName: 'Short Stats', position: { abbreviation: 'F' } },
                active: true, starter: false, didNotPlay: false,
                stats: ['15', '8'],
              },
              // Normal DNP with empty stats -> MUST NOT count as incomplete
              {
                athlete: { id: 'g2_dnp', displayName: 'Healthy DNP', position: { abbreviation: 'C' } },
                active: false, starter: false, didNotPlay: true,
                reason: "COACH'S DECISION",
                stats: [],
              },
            ],
            athletesBOS: [
              // Played with 2 missing required (pts, reb) and 2 missing optional (tov, plusMinus)
              {
                athlete: { id: 'g2_miss', displayName: 'Missing Fields', position: { abbreviation: 'F' } },
                active: true, starter: true, didNotPlay: false,
                stats: ['29', '--', '4-10', '1-4', '2-2', '--', '3', '--', '1', '1', '0', '2', '3', '--'],
              },
            ],
          })
        ),
      // Skipped preseason game (must NOT contribute to parsedData)
      '302': () =>
        jsonResponse(makeSummaryFixture({ eventId: '302', seasonType: 1, statusName: 'STATUS_FINAL', completed: true })),
    });

    const drySummary = await runHistoryImport(
      {
        mode: 'test_sample',
        accountId: '',
        databaseId: ALLOWED_HISTORY_DB_ID,
        apiToken: '',
        maxGames: 3,
        dailyWriteCap: 5000,
        pacingMs: 1000,
        dryRun: true,
        eventIds: ['300', '301', '302'],
      },
      { fetchImpl: mock.fetchImpl, sleepImpl: async () => {}, log: () => {} }
    );

    assert.equal(drySummary.gamesImported, 2);
    assert.equal(drySummary.gamesSkipped, 1);
    assert.deepEqual(drySummary.parsedData, {
      finalGamesParsed: 2,
      playerGameRows: 9, // 5 from 300 + 4 from 301
      playedRows: 5, // 3 from 300 + 2 from 301 (g2_ok, g2_miss)
      dnpRows: 2, // 1 from 300 + 1 from 301 (g2_dnp)
      unknownRows: 2, // 1 from 300 + 1 from 301 (g2_short)
      teamGameStatRows: 4, // 2 from 300 + 2 from 301
      incompletePlayerRows: 4, // 2 from 300 + 2 from 301 (g2_short, g2_miss)
      missingRequiredFieldValues: 4, // 2 from 300 + 2 from 301 (pts, reb on g2_miss)
      missingOptionalFieldValues: 3, // 1 from 300 + 2 from 301 (tov, plusMinus on g2_miss)
    });
    assert.equal(
      drySummary.parsedData.playedRows +
        drySummary.parsedData.dnpRows +
        drySummary.parsedData.unknownRows,
      drySummary.parsedData.playerGameRows
    );

    // Early paused_quota return before run start must also include empty parsedData
    const db = await openInMemoryDb();
    const now = Date.UTC(2026, 11, 22, 13, 0, 0);
    const d1 = new SqliteMockD1(db, () => now);
    const earlySummary = await runHistoryImport(
      {
        mode: 'test_sample',
        accountId: 'acc',
        databaseId: ALLOWED_HISTORY_DB_ID,
        apiToken: 'tok',
        maxGames: 1,
        dailyWriteCap: 1, // too small for run start
        pacingMs: 1000,
        dryRun: false,
        eventIds: ['300'],
      },
      { fetchImpl: mock.fetchImpl, d1Client: d1, sleepImpl: async () => {}, nowImpl: () => now, log: () => {} }
    );
    assert.equal(earlySummary.status, 'paused_quota');
    assert.deepEqual(earlySummary.writeAccounting, {
      collectionRunStoredRowsWritten: 0,
      collectionRunFinishRowsWritten: 0,
      totalRowsWrittenActual: 0,
      finalUsageCarryBuffer: 0,
    });
    assert.deepEqual(earlySummary.parsedData, {
      finalGamesParsed: 0,
      playerGameRows: 0,
      playedRows: 0,
      dnpRows: 0,
      unknownRows: 0,
      teamGameStatRows: 0,
      incompletePlayerRows: 0,
      missingRequiredFieldValues: 0,
      missingOptionalFieldValues: 0,
    });
    db.close();
  });

  await test('missing or invalid D1 meta.rows_written fails closed without refund', async () => {
    assert.throws(() => extractVerifiedD1Metrics({ success: false, errors: [{ message: 'boom' }] }), MeteringError);
    assert.throws(() => extractVerifiedD1Metrics({ success: true, result: [] }), MeteringError);
    assert.throws(() => extractVerifiedD1Metrics({ success: true, result: [{ success: true, meta: {} }] }), MeteringError);
    assert.throws(() => extractVerifiedD1Metrics({ success: true, result: [{ success: true, meta: { rows_written: '5' } }] }), MeteringError);
    assert.throws(() => extractVerifiedD1Metrics({ success: true, result: [{ success: true, meta: { rows_written: 1.5 } }] }), MeteringError);
    assert.throws(() => extractVerifiedD1Metrics({ success: true, result: [{ success: true, meta: { rows_written: -1 } }] }), MeteringError);
    assert.deepEqual(
      extractVerifiedD1Metrics({ success: true, result: [{ success: true, meta: { rows_written: 3, changes: 2 }, results: [{ a: 1 }] }] }),
      { rowsWritten: 3, changes: 2, results: [{ a: 1 }] }
    );

    // Oversized batch write aborts without refunding full pre-debit!
    const db = await openInMemoryDb();
    const now = Date.UTC(2026, 11, 22, 14, 0, 0);
    const d1 = new SqliteMockD1(db, () => now, (label) => {
      if (label.startsWith('pgs_')) return PER_GAME_UPPER_BOUND + 5;
      return USAGE_WRITE_UPPER_BOUND;
    });
    const mock = makeMockFetch({ '401442535': () => jsonResponse(makeSummaryFixture({ eventId: '401442535' })) });
    await assert.rejects(
      () =>
        runHistoryImport(
          {
            mode: 'test_sample',
            accountId: 'acc',
            databaseId: ALLOWED_HISTORY_DB_ID,
            apiToken: 'tok',
            maxGames: 1,
            dailyWriteCap: 5000,
            pacingMs: 1000,
            dryRun: false,
            eventIds: ['401442535'],
          },
          { fetchImpl: mock.fetchImpl, d1Client: d1, sleepImpl: async () => {}, nowImpl: () => now, log: () => {} }
        ),
      MeteringError
    );
    // Pre-debit for game (150+2) remained unrefunded!
    const persisted = Number(db.prepare('SELECT rows_written_actual FROM hist_daily_usage').all()[0].rows_written_actual);
    assert.ok(persisted >= PER_GAME_UPPER_BOUND, `expected unrefunded pre-debit >= ${PER_GAME_UPPER_BOUND}, got ${persisted}`);
    db.close();
  });

  await test('cleanup_test_sample.sql preview query runs cleanly against real schema', async () => {
    const db = await openInMemoryDb();
    const cleanupSql = fs.readFileSync(path.resolve('history/verify/cleanup_test_sample.sql'), 'utf-8');
    const preview = cleanupSql
      .split('\n')
      .filter((l) => !l.trim().startsWith('--'))
      .join('\n')
      .trim()
      .replace(/;$/, '');
    const rows = db.prepare(preview).all();
    assert.equal(rows.length, 4);
    assert.ok(rows.every((r) => r.matching_rows === 0));
    db.close();
  });

  await test('write accounting reconciles hist_collection_runs, summary total, and hist_daily_usage without finish pre-debit leak', async () => {
    // Case A: Reproduces the exact live-run meter shape (1 write per usage/finish stmt,
    // USAGE_WRITE_UPPER_BOUND = 2 -> carry buffer = 1, finish unit = 3 writes).
    const dbA = await openInMemoryDb();
    const now = Date.UTC(2026, 11, 22, 16, 0, 0);
    const d1A = new SqliteMockD1(dbA, () => now, (_label, _sql, changes) => (changes > 0 ? 1 : 0));
    const mockA = makeMockFetch({
      '401442535': () => jsonResponse(makeSummaryFixture({ eventId: '401442535' })),
      '401705090': () => jsonResponse(makeSummaryFixture({ eventId: '401705090', statusName: 'STATUS_POSTPONED', completed: false })),
    });
    const summaryA = await runHistoryImport(
      {
        mode: 'test_sample',
        accountId: 'acc',
        databaseId: ALLOWED_HISTORY_DB_ID,
        apiToken: 'tok',
        maxGames: 2,
        dailyWriteCap: 5000,
        pacingMs: 1000,
        dryRun: false,
        eventIds: ['401442535', '401705090'],
      },
      { fetchImpl: mockA.fetchImpl, d1Client: d1A, sleepImpl: async () => {}, nowImpl: () => now, log: () => {} }
    );

    const finishStartIdx = d1A.sqlLog.findIndex(
      (l) => l.label === 'collection_run_finish_shared_ledger_init'
    );
    assert.ok(finishStartIdx > 0, 'Expected collection_run_finish_shared_ledger_init write');
    const writesBeforeFinish = d1A.sqlLog
      .slice(0, finishStartIdx)
      .reduce((sum, l) => sum + l.rowsWritten, 0);
    const finishUnitWrites = d1A.sqlLog
      .slice(finishStartIdx)
      .reduce((sum, l) => sum + l.rowsWritten, 0);

    const runRowA = dbA.prepare('SELECT status, rows_written_actual FROM hist_collection_runs').all()[0];
    const usageRowA = dbA.prepare('SELECT rows_written_actual FROM hist_daily_usage').all()[0];

    assert.equal(runRowA.status, 'completed');
    assert.equal(
      finishUnitWrites,
      6,
      'Expected ledger_init(0) + ledger_reserve(1) + pre_debit(1) + ledger_transfer(1) + finish UPDATE(1) + reconcile(1) + ledger_reconcile(1)'
    );
    // Previously buggy code stored writesBeforeFinish + 1 (leaking finish pre_debit)!
    assert.equal(Number(runRowA.rows_written_actual), writesBeforeFinish);
    assert.equal(summaryA.writeAccounting.collectionRunStoredRowsWritten, writesBeforeFinish);
    assert.equal(summaryA.writeAccounting.collectionRunFinishRowsWritten, finishUnitWrites);
    assert.equal(
      summaryA.writeAccounting.collectionRunStoredRowsWritten +
        summaryA.writeAccounting.collectionRunFinishRowsWritten,
      summaryA.totalRowsWrittenActual
    );
    assert.equal(summaryA.totalRowsWrittenActual, d1A.trueRowsWritten);
    assert.equal(summaryA.writeAccounting.totalRowsWrittenActual, summaryA.totalRowsWrittenActual);
    assert.equal(
      summaryA.writeAccounting.finalUsageCarryBuffer,
      (USAGE_WRITE_UPPER_BOUND - 1) * 3
    );
    assert.equal(
      Number(usageRowA.rows_written_actual),
      summaryA.totalRowsWrittenActual + summaryA.writeAccounting.finalUsageCarryBuffer
    );
    dbA.close();

    // Case B: When reconcile consumes full USAGE_WRITE_UPPER_BOUND (2 writes), carry buffer is 0
    // and hist_daily_usage.rows_written_actual equals totalRowsWrittenActual exactly.
    const dbB = await openInMemoryDb();
    const d1B = new SqliteMockD1(dbB, () => now, (label) =>
      label.endsWith('_reconcile') || label.endsWith('_shared_ledger_transfer')
        ? USAGE_WRITE_UPPER_BOUND
        : 1
    );
    const mockB = makeMockFetch({ '401442535': () => jsonResponse(makeSummaryFixture({ eventId: '401442535' })) });
    const summaryB = await runHistoryImport(
      {
        mode: 'test_sample',
        accountId: 'acc',
        databaseId: ALLOWED_HISTORY_DB_ID,
        apiToken: 'tok',
        maxGames: 1,
        dailyWriteCap: 5000,
        pacingMs: 1000,
        dryRun: false,
        eventIds: ['401442535'],
      },
      { fetchImpl: mockB.fetchImpl, d1Client: d1B, sleepImpl: async () => {}, nowImpl: () => now, log: () => {} }
    );
    const runRowB = dbB.prepare('SELECT rows_written_actual FROM hist_collection_runs').all()[0];
    const usageRowB = dbB.prepare('SELECT rows_written_actual FROM hist_daily_usage').all()[0];
    assert.equal(summaryB.writeAccounting.finalUsageCarryBuffer, 0);
    assert.equal(Number(usageRowB.rows_written_actual), summaryB.totalRowsWrittenActual);
    assert.equal(
      Number(runRowB.rows_written_actual) + summaryB.writeAccounting.collectionRunFinishRowsWritten,
      summaryB.totalRowsWrittenActual
    );
    assert.equal(summaryB.writeAccounting.collectionRunFinishRowsWritten, 10); // init(1)+res(1)+pre(1)+transfer(2)+upd(1)+recon(2)+ledgerRecon(2)
    dbB.close();

    // Case C: Dry-run reports all-zero writeAccounting.
    const drySummary = await runHistoryImport(
      {
        mode: 'test_sample',
        accountId: '',
        databaseId: ALLOWED_HISTORY_DB_ID,
        apiToken: '',
        maxGames: 1,
        dailyWriteCap: 5000,
        pacingMs: 1000,
        dryRun: true,
        eventIds: ['401442535'],
      },
      { fetchImpl: mockB.fetchImpl, sleepImpl: async () => {}, log: () => {} }
    );
    assert.deepEqual(drySummary.writeAccounting, {
      collectionRunStoredRowsWritten: 0,
      collectionRunFinishRowsWritten: 0,
      totalRowsWrittenActual: 0,
      finalUsageCarryBuffer: 0,
    });

    // Case D: Non-metering failure path also excludes collection_run_finish_failed_pre_debit.
    const dbD = await openInMemoryDb();
    const d1D = new SqliteMockD1(dbD, () => now, (_label, _sql, changes) => (changes > 0 ? 1 : 0));
    // Inject a non-metering error from D1 during the first game's team write
    const originalQuery = d1D.query.bind(d1D);
    d1D.query = async (sql, params, label) => {
      if (label === 'team_2_401442535') throw new Error('simulated_non_metering_d1_error');
      return originalQuery(sql, params, label);
    };
    const mockD = makeMockFetch({ '401442535': () => jsonResponse(makeSummaryFixture({ eventId: '401442535' })) });
    await assert.rejects(
      () =>
        runHistoryImport(
          {
            mode: 'test_sample',
            accountId: 'acc',
            databaseId: ALLOWED_HISTORY_DB_ID,
            apiToken: 'tok',
            maxGames: 1,
            dailyWriteCap: 5000,
            pacingMs: 1000,
            dryRun: false,
            eventIds: ['401442535'],
          },
          { fetchImpl: mockD.fetchImpl, d1Client: d1D, sleepImpl: async () => {}, nowImpl: () => now, log: () => {} }
        ),
      /simulated_non_metering_d1_error/
    );
    const failStartIdx = d1D.sqlLog.findIndex(
      (l) => l.label === 'collection_run_finish_failed_shared_ledger_init'
    );
    assert.ok(failStartIdx > 0, 'Expected collection_run_finish_failed_shared_ledger_init write');
    const writesBeforeFailFinish = d1D.sqlLog
      .slice(0, failStartIdx)
      .reduce((sum, l) => sum + l.rowsWritten, 0);
    const runRowD = dbD.prepare('SELECT status, rows_written_actual FROM hist_collection_runs').all()[0];
    assert.equal(runRowD.status, 'failed');
    assert.equal(Number(runRowD.rows_written_actual), writesBeforeFailFinish);
    dbD.close();
  });

  // -------------------------------------------------------------------------
  // 7. Phase 4A: Historical season discovery & queue-driven backfill / retry
  // -------------------------------------------------------------------------
  function makeTeamsResponse(teams: Array<{ id: string; abbr: string }>) {
    return {
      sports: [
        {
          leagues: [
            {
              teams: teams.map((t) => ({ team: { id: t.id, abbreviation: t.abbr } })),
            },
          ],
        },
      ],
    };
  }

  function makeTeamScheduleResponse(opts: {
    requestedYear: number | null;
    requestedType: number | null;
    currentSeasonTrap?: number;
    events: Array<{
      id: string;
      date?: string | null;
      seasonYear?: number;
      seasonType?: number;
      statusName?: string | null;
    }>;
  }) {
    return {
      // Simulates ESPN live quirk: top-level season is the CURRENT season (2027)
      season: { year: opts.currentSeasonTrap ?? 2027, displayName: '2026-27' },
      requestedSeason:
        opts.requestedYear === null && opts.requestedType === null
          ? null
          : {
              ...(opts.requestedYear !== null ? { year: opts.requestedYear } : {}),
              ...(opts.requestedType !== null ? { type: opts.requestedType } : {}),
            },
      events: opts.events.map((ev) => ({
        id: ev.id,
        ...(ev.date !== undefined && ev.date !== null ? { date: ev.date } : {}),
        ...(ev.seasonYear !== undefined || ev.seasonType !== undefined
          ? {
              season: {
                ...(ev.seasonYear !== undefined ? { year: ev.seasonYear } : {}),
                ...(ev.seasonType !== undefined ? { type: ev.seasonType } : {}),
              },
            }
          : {}),
        competitions: [
          {
            id: ev.id,
            ...(ev.date !== undefined && ev.date !== null ? { date: ev.date } : {}),
            status: {
              type: {
                name: ev.statusName ?? 'STATUS_FINAL',
              },
            },
          },
        ],
      })),
    };
  }

  await test('Phase 4A: ESPN teams and schedule parsers handle live quirks and reject preseason/mismatches', () => {
    const teams = parseEspnTeamsList(
      makeTeamsResponse([
        { id: '9', abbr: 'GS' },
        { id: '2', abbr: 'BOS' },
        { id: '2', abbr: 'BOS' }, // duplicate
        { id: 'invalid', abbr: 'BAD' },
      ])
    );
    assert.deepEqual(teams, [
      { teamId: '2', abbr: 'BOS' },
      { teamId: '9', abbr: 'GS' },
    ]);

    // Ignores top-level data.season (2027), reads requestedSeason.type when event.season.type is omitted
    const ok = parseEspnTeamScheduleEvents(
      makeTeamScheduleResponse({
        requestedYear: 2024,
        requestedType: 2,
        currentSeasonTrap: 2027,
        events: [
          { id: '401607495', date: '2023-12-10T01:30Z', seasonYear: 2024, statusName: 'STATUS_FINAL' },
          { id: '401585183', date: '2024-01-15T18:00Z', seasonYear: 2024, seasonType: 1, statusName: 'STATUS_FINAL' }, // preseason event rejected
          { id: '401999999', date: '2025-01-15T18:00Z', seasonYear: 2025, statusName: 'STATUS_FINAL' }, // mismatched year rejected
          { id: 'bad-id', date: '2024-01-16T18:00Z', seasonYear: 2024, statusName: 'STATUS_FINAL' }, // invalid ID rejected
        ],
      }),
      2024,
      2
    );
    assert.equal(ok.rawCount, 4);
    assert.equal(ok.skippedCount, 3);
    assert.deepEqual(ok.events, [
      {
        eventId: '401607495',
        seasonYear: 2024,
        seasonType: 2,
        scheduledDateUtc: '2023-12-10T01:30Z',
        scheduleStatus: 'STATUS_FINAL',
      },
    ]);

    // Empty missed-playoff/play-in response (requestedSeason: null, events: [])
    const empty = parseEspnTeamScheduleEvents(
      makeTeamScheduleResponse({ requestedYear: null, requestedType: null, events: [] }),
      2024,
      3
    );
    assert.deepEqual(empty, { events: [], rawCount: 0, skippedCount: 0 });

    // Preseason requestedSeason.type = 1 rejected outright
    const pre = parseEspnTeamScheduleEvents(
      makeTeamScheduleResponse({
        requestedYear: 2024,
        requestedType: 1,
        events: [{ id: '401000001', seasonYear: 2024 }],
      }),
      2024,
      2
    );
    assert.equal(pre.events.length, 0);
    assert.equal(pre.skippedCount, 1);

    // Mismatched requestedSeason.year rejected outright
    const wrongYear = parseEspnTeamScheduleEvents(
      makeTeamScheduleResponse({
        requestedYear: 2023,
        requestedType: 2,
        events: [{ id: '401000002', seasonYear: 2023 }],
      }),
      2024,
      2
    );
    assert.equal(wrongYear.events.length, 0);
    assert.equal(wrongYear.skippedCount, 1);

    // Config rejects explicit eventIds in discover mode & invalid maxQueueAttempts
    const baseDiscover = {
      mode: 'discover' as const,
      accountId: 'acc',
      databaseId: ALLOWED_HISTORY_DB_ID,
      apiToken: 'tok',
      maxGames: 100,
      dailyWriteCap: 45_000,
      pacingMs: 1000,
      dryRun: true,
    };
    assert.throws(() => validateCollectorConfig({ ...baseDiscover, eventIds: ['401442535'] }), SafetyError);
    assert.throws(() => validateCollectorConfig({ ...baseDiscover, maxQueueAttempts: 0 }), SafetyError);
    assert.throws(() => validateCollectorConfig({ ...baseDiscover, maxQueueAttempts: -1 }), SafetyError);
    assert.throws(() => validateCollectorConfig({ ...baseDiscover, maxQueueAttempts: 1.5 }), SafetyError);
    assert.deepEqual(HISTORICAL_SEASON_YEARS, [2022, 2023, 2024, 2025, 2026]);
    assert.deepEqual(SUPPORTED_SEASON_TYPES, [2, 3, 5]);
    assert.throws(
      () =>
        buildQueueDiscoverUpsertSql(
          {
            eventId: '1',
            seasonYear: 2024,
            seasonType: 1 as 2,
            scheduledDateUtc: null,
            scheduleStatus: null,
          },
          0
        ),
      SafetyError
    );
  });

  await test('Phase 4A: discover dry-run makes zero D1 calls, deduplicates, merges metadata, and paces >= 1000ms', async () => {
    let d1Called = false;
    const d1: D1Client = {
      async query() {
        d1Called = true;
        throw new Error('D1 must not be called in discover dry-run');
      },
    };
    let now = 50_000;
    let inFlight = 0;
    let maxInFlight = 0;
    const timeline: Array<{ url: string; startAt: number; endAt: number }> = [];
    const seenUrls: string[] = [];

    const fetchImpl = (async (input: RequestInfo | URL) => {
      const url = String(input);
      seenUrls.push(url);
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      const startAt = now;
      now += 250;
      const endAt = now;
      inFlight--;
      timeline.push({ url, startAt, endAt });

      if (url.includes('/teams?limit=50')) {
        return jsonResponse(makeTeamsResponse([{ id: '2', abbr: 'BOS' }, { id: '9', abbr: 'GS' }]));
      }
      const m = url.match(/teams\/(\d+)\/schedule\?season=(\d+)&seasontype=(\d+)/);
      assert.ok(m, `Unexpected discovery URL: ${url}`);
      const [, teamId, yr, st] = m;
      const year = Number(yr);
      const seasonType = Number(st);
      if (seasonType === 2 && teamId === '2') {
        return jsonResponse(
          makeTeamScheduleResponse({
            requestedYear: year,
            requestedType: 2,
            events: [
              // Same game appears on BOS and GS schedules; BOS has null date & scheduled status
              { id: `${year}001`, date: null, seasonYear: year, statusName: 'STATUS_SCHEDULED' },
              { id: `${year}002`, date: `${year}-01-10T00:00Z`, seasonYear: year, statusName: 'STATUS_FINAL' },
            ],
          })
        );
      }
      if (seasonType === 2 && teamId === '9') {
        return jsonResponse(
          makeTeamScheduleResponse({
            requestedYear: year,
            requestedType: 2,
            events: [
              // GS supplies non-null date and STATUS_FINAL -> merge must keep both
              { id: `${year}001`, date: `${year}-01-05T00:00Z`, seasonYear: year, statusName: 'STATUS_FINAL' },
              // Preseason event slipped into payload -> skipped
              { id: `${year}999`, date: `${year - 1}-10-05T00:00Z`, seasonYear: year, seasonType: 1 },
            ],
          })
        );
      }
      if (seasonType === 5 && teamId === '9') {
        return jsonResponse(
          makeTeamScheduleResponse({
            requestedYear: year,
            requestedType: 5,
            events: [{ id: `${year}501`, date: `${year}-04-16T00:00Z`, seasonYear: year, statusName: 'STATUS_FINAL' }],
          })
        );
      }
      return jsonResponse(makeTeamScheduleResponse({ requestedYear: null, requestedType: null, events: [] }));
    }) as typeof fetch;

    const summary = await runHistoryImport(
      {
        mode: 'discover',
        accountId: '',
        databaseId: ALLOWED_HISTORY_DB_ID,
        apiToken: '',
        seasonYear: null, // defaults to all 5 seasons 2022..2026
        maxGames: 1000,
        dailyWriteCap: 45_000,
        pacingMs: 1000,
        dryRun: true,
      },
      { fetchImpl, d1Client: d1, sleepImpl: async (ms) => { now += ms; }, nowImpl: () => now, log: () => {} }
    );

    assert.equal(d1Called, false);
    assert.equal(summary.status, 'completed');
    assert.equal(summary.dbMode, 'discover');
    assert.equal(summary.totalRowsWrittenActual, 0);
    assert.equal(maxInFlight, 1);
    // 1 teams + 5 seasons * 3 types * 2 teams = 31 requests
    assert.equal(seenUrls.length, 31);
    assert.ok(seenUrls.every((u) => !u.includes('seasontype=1')), 'Never request preseason');
    for (let i = 1; i < timeline.length; i++) {
      assert.ok(timeline[i].startAt - timeline[i - 1].endAt >= 1000, 'Enforce >=1000ms completion-to-start gap');
    }
    assert.ok(summary.discovery);
    assert.deepEqual(summary.discovery.seasonsRequested, [2022, 2023, 2024, 2025, 2026]);
    assert.deepEqual(summary.discovery.seasonTypesRequested, [2, 3, 5]);
    assert.equal(summary.discovery.teamsDiscovered, 2);
    assert.equal(summary.discovery.scheduleRequestsSucceeded, 30);
    assert.equal(summary.discovery.scheduleRequestsFailed, 0);
    assert.equal(summary.discovery.duplicatesCollapsed, 5);
    assert.equal(summary.discovery.preseasonOrInvalidSkipped, 5);
    assert.equal(summary.discovery.uniqueEventsDiscovered, 15); // 3 unique games * 5 seasons
    assert.equal(summary.discovery.eventsSelected, 15);
    assert.equal(summary.discovery.eventsQueued, 0);
    assert.deepEqual(summary.discovery.eventsByScheduleStatus, { STATUS_FINAL: 15 });
    assert.equal(summary.discovery.eventsBySeasonType['2'], 10);
    assert.equal(summary.discovery.eventsBySeasonType['5'], 5);
  });

  await test('Phase 4A: discover live populates hist_game_queue in batches, is idempotent, and preserves existing states', async () => {
    const db = await openInMemoryDb();
    let now = Date.UTC(2026, 11, 22, 17, 0, 0);
    const d1 = new SqliteMockD1(db, () => now, (_l, _s, changes) => (changes > 0 ? 1 : 0));

    // Pre-seed 5 terminal/non-pending rows to ensure re-discovery preserves protected states
    // while allowing postponed skipped_nonfinal rows to recover if they later become STATUS_FINAL.
    const seedStates: Array<[string, string, number, number | null, string | null, number, string | null, string | null]> = [
      ['400000001', 'imported', 1, 200, null, 0, '2024-01-01T00:00Z', 'STATUS_FINAL'],
      ['400000002', 'error', 2, 503, 'http_503', now + 60_000, '2024-01-02T00:00Z', 'STATUS_FINAL'],
      ['400000003', 'permanent_error', 1, 404, 'http_404', 0, '2024-01-03T00:00Z', 'STATUS_FINAL'],
      ['400000004', 'skipped_nonfinal', 0, 200, 'nonfinal_or_incomplete_metadata(STATUS_POSTPONED,completed=false)', 0, '2024-01-04T00:00Z', 'STATUS_POSTPONED'],
      ['400000005', 'skipped_nonfinal', 0, 200, 'nonfinal_or_incomplete_metadata(STATUS_POSTPONED,completed=false)', 0, '2024-01-05T00:00Z', 'STATUS_POSTPONED'],
    ];
    for (const [eid, state, attempts, httpStatus, lastErr, nextRetry, dateUtc, schedStatus] of seedStates) {
      db.prepare(
        `INSERT INTO hist_game_queue (event_id, discovered_season_year, discovered_season_type, scheduled_date_utc, schedule_status, state, attempts, last_http_status, last_error, next_retry_at, updated_at)
         VALUES (?1, 2024, 2, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)`
      ).run(eid, dateUtc, schedStatus, state, attempts, httpStatus, lastErr, nextRetry, now - 1000);
    }

    // Generate enough new games to span > 1 batch (DISCOVER_BATCH_SIZE = 25)
    const batchTotal = DISCOVER_BATCH_SIZE + 5;
    let status4 = 'STATUS_POSTPONED';
    let date2: string | null = '2024-01-02T00:00Z';
    const fetchImpl = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/teams?limit=50')) {
        return jsonResponse(makeTeamsResponse([{ id: '2', abbr: 'BOS' }]));
      }
      if (url.includes('seasontype=2')) {
        const events = [
          { id: '400000001', date: '2024-01-01T00:00Z', seasonYear: 2024, statusName: 'STATUS_FINAL' },
          { id: '400000002', date: date2, seasonYear: 2024, statusName: 'STATUS_FINAL' },
          { id: '400000003', date: '2024-01-03T00:00Z', seasonYear: 2024, statusName: 'STATUS_FINAL' },
          { id: '400000004', date: '2024-01-04T00:00Z', seasonYear: 2024, statusName: status4 },
          { id: '400000005', date: '2024-01-05T00:00Z', seasonYear: 2024, statusName: 'STATUS_POSTPONED' },
          ...Array.from({ length: batchTotal }, (_, i) => ({
            id: String(400000100 + i),
            date: `2024-02-${String((i % 28) + 1).padStart(2, '0')}T00:00Z`,
            seasonYear: 2024,
            statusName: 'STATUS_FINAL',
          })),
        ];
        return jsonResponse(makeTeamScheduleResponse({ requestedYear: 2024, requestedType: 2, events }));
      }
      return jsonResponse(makeTeamScheduleResponse({ requestedYear: null, requestedType: null, events: [] }));
    }) as typeof fetch;

    const cfg = {
      mode: 'discover' as const,
      accountId: 'acc',
      databaseId: ALLOWED_HISTORY_DB_ID,
      apiToken: 'tok',
      seasonYear: 2024,
      maxGames: 500,
      dailyWriteCap: 45_000,
      pacingMs: 1000,
      dryRun: false,
    };

    // Pass 1: inserts 30 new rows, 0 changes on the 5 pre-seeded unchanged rows
    const r1 = await runHistoryImport(cfg, { fetchImpl, d1Client: d1, sleepImpl: async () => {}, nowImpl: () => now, log: () => {} });
    assert.equal(r1.status, 'completed');
    assert.equal(r1.dbMode, 'discover');
    assert.equal(r1.gamesRequested, 5 + batchTotal);
    assert.equal(r1.discovery!.eventsQueued, batchTotal);
    assert.equal(r1.discovery!.eventsAlreadyCurrent, 5);
    assert.ok(d1.sqlLog.some((l) => l.label === `discover_queue_batch_${DISCOVER_BATCH_SIZE}_pre_debit`), 'Expected second discovery batch');

    const runRow = db.prepare('SELECT mode, status, games_discovered, rows_written_actual FROM hist_collection_runs').all()[0];
    assert.equal(runRow.mode, 'discover');
    assert.equal(runRow.status, 'completed');
    assert.equal(runRow.games_discovered, 5 + batchTotal);
    assert.equal(Number(runRow.rows_written_actual), r1.writeAccounting.collectionRunStoredRowsWritten);
    assert.equal(
      r1.writeAccounting.collectionRunStoredRowsWritten + r1.writeAccounting.collectionRunFinishRowsWritten,
      r1.totalRowsWrittenActual
    );

    // Pass 2: unchanged re-discovery -> 0 queued, all 35 already current
    now += 60_000;
    const r2 = await runHistoryImport(cfg, { fetchImpl, d1Client: d1, sleepImpl: async () => {}, nowImpl: () => now, log: () => {} });
    assert.equal(r2.discovery!.eventsQueued, 0);
    assert.equal(r2.discovery!.eventsAlreadyCurrent, 5 + batchTotal);

    // Pass 3: event 400000004 becomes STATUS_FINAL -> promotes skipped_nonfinal back to pending,
    //         while 400000005 stays STATUS_POSTPONED (skipped_nonfinal) and 400000002 keeps date via COALESCE.
    now += 60_000;
    status4 = 'STATUS_FINAL';
    date2 = null;
    const r3 = await runHistoryImport(cfg, { fetchImpl, d1Client: d1, sleepImpl: async () => {}, nowImpl: () => now, log: () => {} });
    assert.equal(r3.discovery!.eventsQueued, 1);
    assert.equal(r3.discovery!.eventsAlreadyCurrent, 4 + batchTotal);

    const qRows = new Map(
      db.prepare('SELECT * FROM hist_game_queue WHERE event_id IN (?, ?, ?, ?, ?)').all(
        '400000001', '400000002', '400000003', '400000004', '400000005'
      ).map((r) => [String(r.event_id), r])
    );
    assert.equal(qRows.get('400000001')!.state, 'imported');
    assert.equal(qRows.get('400000002')!.state, 'error');
    assert.equal(qRows.get('400000002')!.attempts, 2);
    assert.equal(qRows.get('400000002')!.last_error, 'http_503');
    assert.equal(qRows.get('400000002')!.scheduled_date_utc, '2024-01-02T00:00Z'); // preserved despite null!
    assert.equal(qRows.get('400000003')!.state, 'permanent_error');
    assert.equal(qRows.get('400000004')!.state, 'pending'); // re-queued for backfill!
    assert.equal(qRows.get('400000004')!.schedule_status, 'STATUS_FINAL');
    assert.equal(qRows.get('400000004')!.last_error, null);
    assert.equal(qRows.get('400000004')!.last_http_status, null);
    assert.equal(qRows.get('400000004')!.next_retry_at, 0);
    assert.equal(qRows.get('400000005')!.state, 'skipped_nonfinal'); // still postponed -> stays skipped
    db.close();
  });

  await test('Phase 4A: postponed skipped_nonfinal game re-queues when rediscovered final and backfills cleanly without touching imported or error rows', async () => {
    const db = await openInMemoryDb();
    let now = Date.UTC(2026, 11, 22, 17, 30, 0);
    const d1 = new SqliteMockD1(db, () => now, (_l, _s, changes) => (changes > 0 ? 1 : 0));

    let gameAFinal = false;
    let gameAScheduleDate = '2024-01-10T02:00Z';
    let gameAScheduleStatus = 'STATUS_POSTPONED';
    const fetchedSummaryIds: string[] = [];

    const fetchImpl = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/teams?limit=50')) {
        return jsonResponse(makeTeamsResponse([{ id: '2', abbr: 'BOS' }]));
      }
      if (url.includes('seasontype=2')) {
        return jsonResponse(
          makeTeamScheduleResponse({
            requestedYear: 2024,
            requestedType: 2,
            events: [
              // Game A: initially postponed, later rescheduled and final
              { id: '7001', date: gameAScheduleDate, seasonYear: 2024, statusName: gameAScheduleStatus },
              // Game B: already imported (must NEVER be reprocessed by backfill)
              { id: '7002', date: '2024-01-05T01:00Z', seasonYear: 2024, statusName: 'STATUS_FINAL' },
              // Game C: transient error waiting on retry window (must stay state='error')
              { id: '7003', date: '2024-01-06T01:00Z', seasonYear: 2024, statusName: 'STATUS_FINAL' },
            ],
          })
        );
      }
      if (url.includes('/schedule?')) {
        return jsonResponse(makeTeamScheduleResponse({ requestedYear: null, requestedType: null, events: [] }));
      }

      const m = url.match(/event=(\d+)/);
      const eid = m ? m[1] : '';
      fetchedSummaryIds.push(eid);
      if (eid === '7001') {
        if (!gameAFinal) {
          return jsonResponse(
            makeSummaryFixture({
              eventId: '7001',
              seasonYear: 2024,
              seasonType: 2,
              date: '2024-01-10T02:00Z',
              statusName: 'STATUS_POSTPONED',
              statusState: 'post',
              completed: false,
            })
          );
        }
        return jsonResponse(
          makeSummaryFixture({
            eventId: '7001',
            seasonYear: 2024,
            seasonType: 2,
            date: '2024-02-20T02:00Z',
            statusName: 'STATUS_FINAL',
            statusState: 'post',
            completed: true,
          })
        );
      }
      if (eid === '7002') {
        return jsonResponse(
          makeSummaryFixture({
            eventId: '7002',
            seasonYear: 2024,
            seasonType: 2,
            date: '2024-01-05T01:00Z',
            statusName: 'STATUS_FINAL',
          })
        );
      }
      return new Response('unexpected fetch', { status: 500 });
    }) as typeof fetch;

    // Seed initial states: 7002 already imported (with its hist_games row), 7001 postponed -> skipped_nonfinal, 7003 errored
    const imp7002 = await runHistoryImport(
      {
        mode: 'recheck',
        accountId: 'acc',
        databaseId: ALLOWED_HISTORY_DB_ID,
        apiToken: 'tok',
        maxGames: 5,
        dailyWriteCap: 45_000,
        pacingMs: 1000,
        dryRun: false,
        eventIds: ['7002', '7001'], // 7002 imports, 7001 skips as postponed -> skipped_nonfinal
      },
      { fetchImpl, d1Client: d1, sleepImpl: async () => {}, nowImpl: () => now, log: () => {} }
    );
    assert.equal(imp7002.gamesImported, 1);
    assert.equal(imp7002.gamesSkipped, 1);

    db.prepare(
      `INSERT INTO hist_game_queue (event_id, discovered_season_year, discovered_season_type, scheduled_date_utc, schedule_status, state, attempts, last_http_status, last_error, next_retry_at, updated_at)
       VALUES ('7003', 2024, 2, '2024-01-06T01:00Z', 'STATUS_FINAL', 'error', 1, 503, 'http_503', ?1, ?2)`
    ).run(now + 300_000, now);

    // Step 1: Discover while 7001 is rescheduled to STATUS_SCHEDULED (still non-final) -> metadata updates, stays skipped_nonfinal
    now += 60_000;
    gameAScheduleStatus = 'STATUS_SCHEDULED';
    gameAScheduleDate = '2024-02-20T02:00Z';
    const d1Run = await runHistoryImport(
      {
        mode: 'discover',
        accountId: 'acc',
        databaseId: ALLOWED_HISTORY_DB_ID,
        apiToken: 'tok',
        seasonYear: 2024,
        maxGames: 100,
        dailyWriteCap: 45_000,
        pacingMs: 1000,
        dryRun: false,
      },
      { fetchImpl, d1Client: d1, sleepImpl: async () => {}, nowImpl: () => now, log: () => {} }
    );
    assert.equal(d1Run.status, 'completed');
    assert.equal(d1Run.discovery!.eventsQueued, 1); // metadata update on 7001
    const qAfterNonFinal = db.prepare('SELECT state, schedule_status, scheduled_date_utc FROM hist_game_queue WHERE event_id = ?').all('7001')[0];
    assert.equal(qAfterNonFinal.state, 'skipped_nonfinal');
    assert.equal(qAfterNonFinal.schedule_status, 'STATUS_SCHEDULED');
    assert.equal(qAfterNonFinal.scheduled_date_utc, '2024-02-20T02:00Z');

    // Backfill now finds nothing pending
    fetchedSummaryIds.length = 0;
    const bfEmpty = await runHistoryImport(
      {
        mode: 'backfill',
        accountId: 'acc',
        databaseId: ALLOWED_HISTORY_DB_ID,
        apiToken: 'tok',
        seasonYear: 2024,
        maxGames: 100,
        dailyWriteCap: 45_000,
        pacingMs: 1000,
        dryRun: false,
      },
      { fetchImpl, d1Client: d1, sleepImpl: async () => {}, nowImpl: () => now, log: () => {} }
    );
    assert.equal(bfEmpty.gamesRequested, 0);
    assert.deepEqual(fetchedSummaryIds, []);

    // Step 2: Game 7001 is played and ESPN schedule now reports STATUS_FINAL
    now += 60_000;
    gameAFinal = true;
    gameAScheduleStatus = 'STATUS_FINAL';
    const d2Run = await runHistoryImport(
      {
        mode: 'discover',
        accountId: 'acc',
        databaseId: ALLOWED_HISTORY_DB_ID,
        apiToken: 'tok',
        seasonYear: 2024,
        maxGames: 100,
        dailyWriteCap: 45_000,
        pacingMs: 1000,
        dryRun: false,
      },
      { fetchImpl, d1Client: d1, sleepImpl: async () => {}, nowImpl: () => now, log: () => {} }
    );
    assert.equal(d2Run.status, 'completed');
    assert.equal(d2Run.discovery!.eventsQueued, 1); // ONLY 7001 transitioned
    assert.equal(d2Run.discovery!.eventsAlreadyCurrent, 2); // 7002 & 7003 untouched

    const qBeforeBackfill = new Map(
      db.prepare('SELECT * FROM hist_game_queue WHERE event_id IN (?, ?, ?)').all('7001', '7002', '7003')
        .map((r) => [String(r.event_id), r])
    );
    assert.equal(qBeforeBackfill.get('7001')!.state, 'pending');
    assert.equal(qBeforeBackfill.get('7001')!.schedule_status, 'STATUS_FINAL');
    assert.equal(qBeforeBackfill.get('7001')!.last_error, null);
    assert.equal(qBeforeBackfill.get('7001')!.last_http_status, null);
    assert.equal(qBeforeBackfill.get('7001')!.next_retry_at, 0);
    assert.equal(qBeforeBackfill.get('7002')!.state, 'imported');
    assert.equal(qBeforeBackfill.get('7003')!.state, 'error');
    assert.equal(qBeforeBackfill.get('7003')!.attempts, 1);

    // Repeating discover before backfill is idempotent (0 writes)
    now += 60_000;
    const d3Run = await runHistoryImport(
      {
        mode: 'discover',
        accountId: 'acc',
        databaseId: ALLOWED_HISTORY_DB_ID,
        apiToken: 'tok',
        seasonYear: 2024,
        maxGames: 100,
        dailyWriteCap: 45_000,
        pacingMs: 1000,
        dryRun: false,
      },
      { fetchImpl, d1Client: d1, sleepImpl: async () => {}, nowImpl: () => now, log: () => {} }
    );
    assert.equal(d3Run.discovery!.eventsQueued, 0);
    assert.equal(d3Run.discovery!.eventsAlreadyCurrent, 3);

    // Step 3: Backfill runs -> imports ONLY 7001 (never 7002 or 7003) and marks 7001 imported
    fetchedSummaryIds.length = 0;
    const bfFinal = await runHistoryImport(
      {
        mode: 'backfill',
        accountId: 'acc',
        databaseId: ALLOWED_HISTORY_DB_ID,
        apiToken: 'tok',
        seasonYear: 2024,
        maxGames: 100,
        dailyWriteCap: 45_000,
        pacingMs: 1000,
        dryRun: false,
      },
      { fetchImpl, d1Client: d1, sleepImpl: async () => {}, nowImpl: () => now, log: () => {} }
    );
    assert.equal(bfFinal.status, 'completed');
    assert.equal(bfFinal.gamesRequested, 1);
    assert.equal(bfFinal.gamesImported, 1);
    assert.deepEqual(fetchedSummaryIds, ['7001']);
    assert.equal(db.prepare('SELECT COUNT(*) AS c FROM hist_games').all()[0].c, 2);
    assert.equal(db.prepare('SELECT state FROM hist_game_queue WHERE event_id = ?').all('7001')[0].state, 'imported');
    assert.equal(db.prepare('SELECT state FROM hist_game_queue WHERE event_id = ?').all('7003')[0].state, 'error');
    db.close();
  });

  await test('Phase 4A: discover pauses cleanly on quota exhaustion and HTTP 429 rate limit', async () => {
    // Quota exhaustion between batch 0 and batch 1
    const dbQ = await openInMemoryDb();
    const now = Date.UTC(2026, 11, 22, 18, 0, 0);
    const d1Q = new SqliteMockD1(dbQ, () => now, (_l, _s, changes) => (changes > 0 ? 1 : 0));
    const totalEvents = DISCOVER_BATCH_SIZE * 2;
    const fetchQ = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/teams?limit=50')) return jsonResponse(makeTeamsResponse([{ id: '2', abbr: 'BOS' }]));
      if (url.includes('seasontype=2')) {
        return jsonResponse(
          makeTeamScheduleResponse({
            requestedYear: 2024,
            requestedType: 2,
            events: Array.from({ length: totalEvents }, (_, i) => ({
              id: String(401000000 + i),
              date: `2024-03-${String((i % 28) + 1).padStart(2, '0')}T00:00Z`,
              seasonYear: 2024,
              statusName: 'STATUS_FINAL',
            })),
          })
        );
      }
      return jsonResponse(makeTeamScheduleResponse({ requestedYear: null, requestedType: null, events: [] }));
    }) as typeof fetch;

    const rQ = await runHistoryImport(
      {
        mode: 'discover',
        accountId: 'acc',
        databaseId: ALLOWED_HISTORY_DB_ID,
        apiToken: 'tok',
        seasonYear: 2024,
        maxGames: 500,
        dailyWriteCap: 150, // fits run_start + batch 0 (including shared ledger overhead), blocks batch 1
        pacingMs: 1000,
        dryRun: false,
      },
      { fetchImpl: fetchQ, d1Client: d1Q, sleepImpl: async () => {}, nowImpl: () => now, log: () => {} }
    );
    assert.equal(rQ.status, 'paused_quota');
    assert.equal(rQ.discovery!.eventsQueued, DISCOVER_BATCH_SIZE);
    assert.ok(rQ.warnings.some((w) => w.startsWith('paused_quota_discover_at_')));
    assert.equal(dbQ.prepare('SELECT COUNT(*) AS c FROM hist_game_queue').all()[0].c, DISCOVER_BATCH_SIZE);
    dbQ.close();

    // HTTP 429 rate limit during schedule discovery stops loop and saves prior discovered games
    const dbR = await openInMemoryDb();
    const d1R = new SqliteMockD1(dbR, () => now, (_l, _s, changes) => (changes > 0 ? 1 : 0));
    const fetchR = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/teams?limit=50')) {
        return jsonResponse(makeTeamsResponse([{ id: '2', abbr: 'BOS' }, { id: '9', abbr: 'GS' }]));
      }
      if (url.includes('teams/2/schedule?season=2024&seasontype=2')) {
        return jsonResponse(
          makeTeamScheduleResponse({
            requestedYear: 2024,
            requestedType: 2,
            events: [{ id: '402000001', date: '2024-03-01T00:00Z', seasonYear: 2024, statusName: 'STATUS_FINAL' }],
          })
        );
      }
      if (url.includes('teams/9/schedule?season=2024&seasontype=2')) {
        return new Response('rate limit', { status: 429 });
      }
      throw new Error(`Discovery should have stopped on 429 before ${url}`);
    }) as typeof fetch;

    const rR = await runHistoryImport(
      {
        mode: 'discover',
        accountId: 'acc',
        databaseId: ALLOWED_HISTORY_DB_ID,
        apiToken: 'tok',
        seasonYear: 2024,
        maxGames: 500,
        dailyWriteCap: 45_000,
        pacingMs: 1000,
        dryRun: false,
        maxRetries: 1,
        baseBackoffMs: 10,
      },
      { fetchImpl: fetchR, d1Client: d1R, sleepImpl: async () => {}, nowImpl: () => now, log: () => {} }
    );
    assert.equal(rR.status, 'paused_rate_limit');
    assert.equal(rR.discovery!.eventsQueued, 1);
    assert.equal(rR.discovery!.scheduleRequestsFailed, 1);
    assert.equal(dbR.prepare('SELECT COUNT(*) AS c FROM hist_game_queue').all()[0].c, 1);
    dbR.close();
  });

  await test('Phase 4A: discover marks run failed when any schedule request fails while still queuing successful events', async () => {
    const db = await openInMemoryDb();
    let now = Date.UTC(2026, 11, 22, 18, 30, 0);
    const d1 = new SqliteMockD1(db, () => now, (_l, _s, changes) => (changes > 0 ? 1 : 0));

    // Pre-seed an imported game to also confirm queue idempotency is preserved during partial-failure discovery
    db.prepare(
      `INSERT INTO hist_game_queue (event_id, discovered_season_year, discovered_season_type, scheduled_date_utc, schedule_status, state, attempts, last_http_status, last_error, next_retry_at, updated_at)
       VALUES ('403000000', 2024, 2, '2024-01-01T00:00Z', 'STATUS_FINAL', 'imported', 1, 200, NULL, 0, ?1)`
    ).run(now - 10_000);

    const attempts: Record<string, number> = {};
    const fetchPartialFail = (async (input: RequestInfo | URL) => {
      const url = String(input);
      attempts[url] = (attempts[url] || 0) + 1;
      if (url.includes('/teams?limit=50')) {
        return jsonResponse(makeTeamsResponse([{ id: '2', abbr: 'BOS' }, { id: '9', abbr: 'GS' }]));
      }
      // 1st failure: HTTP 503 exhausting all retries on GS regular-season schedule
      if (url.includes('teams/9/schedule?season=2024&seasontype=2')) {
        return new Response('server error', { status: 503 });
      }
      // 2nd failure: network error exhausting retries on BOS play-in schedule
      if (url.includes('teams/2/schedule?season=2024&seasontype=5')) {
        throw new Error('simulated_network_reset');
      }
      // Successful schedules still yield events (including existing imported game + 2 new events)
      if (url.includes('teams/2/schedule?season=2024&seasontype=2')) {
        return jsonResponse(
          makeTeamScheduleResponse({
            requestedYear: 2024,
            requestedType: 2,
            events: [
              { id: '403000000', date: '2024-01-01T00:00Z', seasonYear: 2024, statusName: 'STATUS_FINAL' },
              { id: '403000001', date: '2024-02-01T00:00Z', seasonYear: 2024, statusName: 'STATUS_FINAL' },
            ],
          })
        );
      }
      if (url.includes('teams/9/schedule?season=2024&seasontype=3')) {
        return jsonResponse(
          makeTeamScheduleResponse({
            requestedYear: 2024,
            requestedType: 3,
            events: [
              { id: '403000002', date: '2024-05-01T00:00Z', seasonYear: 2024, statusName: 'STATUS_FINAL' },
            ],
          })
        );
      }
      return jsonResponse(makeTeamScheduleResponse({ requestedYear: null, requestedType: null, events: [] }));
    }) as typeof fetch;

    const liveRes = await runHistoryImport(
      {
        mode: 'discover',
        accountId: 'acc',
        databaseId: ALLOWED_HISTORY_DB_ID,
        apiToken: 'tok',
        seasonYear: 2024,
        maxGames: 500,
        dailyWriteCap: 45_000,
        pacingMs: 1000,
        dryRun: false,
        maxRetries: 1,
        baseBackoffMs: 100,
      },
      {
        fetchImpl: fetchPartialFail,
        d1Client: d1,
        sleepImpl: async (ms) => {
          now += ms;
        },
        nowImpl: () => now,
        log: () => {},
      }
    );

    assert.equal(liveRes.status, 'failed');
    assert.notEqual(liveRes.status, 'completed');
    assert.equal(liveRes.gamesRequested, 3);
    assert.equal(liveRes.gamesErrored, 2);
    assert.equal(liveRes.discovery!.scheduleRequestsSucceeded, 4);
    assert.equal(liveRes.discovery!.scheduleRequestsFailed, 2);
    assert.equal(liveRes.discovery!.eventsSelected, 3);
    assert.equal(liveRes.discovery!.eventsQueued, 2);
    assert.equal(liveRes.discovery!.eventsAlreadyCurrent, 1);
    assert.ok(liveRes.warnings.some((w) => w.startsWith('schedule_failed_2024_t2_team9:')));
    assert.ok(liveRes.warnings.some((w) => w.startsWith('schedule_failed_2024_t5_team2:')));
    // Both failed requests exhausted initial attempt + 1 retry = 2 attempts each
    assert.equal(
      attempts['https://site.api.espn.com/apis/site/v2/sports/basketball/nba/teams/9/schedule?season=2024&seasontype=2'],
      2
    );
    assert.equal(
      attempts['https://site.api.espn.com/apis/site/v2/sports/basketball/nba/teams/2/schedule?season=2024&seasontype=5'],
      2
    );

    // Queue must hold the 2 newly discovered pending rows AND preserve existing imported row
    const qRows = new Map(
      db.prepare('SELECT event_id, state, discovered_season_type FROM hist_game_queue ORDER BY event_id').all()
        .map((r) => [String(r.event_id), r])
    );
    assert.equal(qRows.size, 3);
    assert.equal(qRows.get('403000000')!.state, 'imported');
    assert.equal(qRows.get('403000001')!.state, 'pending');
    assert.equal(qRows.get('403000002')!.state, 'pending');
    assert.equal(qRows.get('403000002')!.discovered_season_type, 3);

    // hist_collection_runs & hist_daily_usage must accurately reflect failed status, errored count, and writes
    const runRow = db
      .prepare('SELECT mode, status, games_discovered, games_errored, rows_written_actual FROM hist_collection_runs')
      .all()[0];
    assert.equal(runRow.mode, 'discover');
    assert.equal(runRow.status, 'failed');
    assert.equal(runRow.games_discovered, 3);
    assert.equal(runRow.games_errored, 2);
    assert.equal(Number(runRow.rows_written_actual), liveRes.writeAccounting.collectionRunStoredRowsWritten);
    assert.equal(
      liveRes.writeAccounting.collectionRunStoredRowsWritten + liveRes.writeAccounting.collectionRunFinishRowsWritten,
      liveRes.totalRowsWrittenActual
    );
    const usageRow = db.prepare('SELECT rows_written_actual FROM hist_daily_usage').all()[0];
    assert.equal(
      Number(usageRow.rows_written_actual),
      liveRes.totalRowsWrittenActual + liveRes.writeAccounting.finalUsageCarryBuffer
    );
    db.close();

    // Dry-run with partial schedule failures also reports failed (not completed) with 0 D1 writes
    let d1Called = false;
    const dryRes = await runHistoryImport(
      {
        mode: 'discover',
        accountId: '',
        databaseId: ALLOWED_HISTORY_DB_ID,
        apiToken: '',
        seasonYear: 2024,
        maxGames: 500,
        dailyWriteCap: 45_000,
        pacingMs: 1000,
        dryRun: true,
        maxRetries: 0,
      },
      {
        fetchImpl: fetchPartialFail,
        d1Client: {
          async query() {
            d1Called = true;
            throw new Error('D1 must not be called in dry-run');
          },
        },
        sleepImpl: async () => {},
        log: () => {},
      }
    );
    assert.equal(d1Called, false);
    assert.equal(dryRes.status, 'failed');
    assert.equal(dryRes.gamesErrored, 2);
    assert.equal(dryRes.discovery!.scheduleRequestsFailed, 2);
    assert.equal(dryRes.discovery!.eventsSelected, 3);
    assert.equal(dryRes.totalRowsWrittenActual, 0);
  });

  await test('Phase 4A: queue-driven backfill is ordered, season-filtered, dry-run safe, and resumable across quota pauses', async () => {
    // Dry-run without eventIds makes ZERO D1 calls
    let d1Called = false;
    const noD1: D1Client = {
      async query() {
        d1Called = true;
        throw new Error('D1 must not be called in dry-run backfill');
      },
    };
    const dryRes = await runHistoryImport(
      {
        mode: 'backfill',
        accountId: '',
        databaseId: ALLOWED_HISTORY_DB_ID,
        apiToken: '',
        maxGames: 10,
        dailyWriteCap: 45_000,
        pacingMs: 1000,
        dryRun: true,
      },
      { d1Client: noD1, sleepImpl: async () => {}, log: () => {} }
    );
    assert.equal(d1Called, false);
    assert.equal(dryRes.gamesRequested, 0);
    assert.ok(dryRes.warnings.includes('dry_run_queue_read_skipped_no_event_ids'));

    // Live queue-driven backfill with chronological order, seasonYear filter & quota resume
    const db = await openInMemoryDb();
    let now = Date.UTC(2026, 11, 22, 19, 0, 0);
    const d1 = new SqliteMockD1(db, () => now, () => 1);
    const seed = [
      // [eventId, year, type, dateUtc, state]
      ['5003', 2024, 2, '2024-01-20T00:00Z', 'pending'],
      ['5002', 2024, 2, '2024-01-10T00:00Z', 'pending'],
      ['5001', 2024, 2, '2024-01-10T00:00Z', 'pending'], // tie-break: event_id ASC -> 5001 before 5002
      ['5004', 2024, 2, null, 'pending'], // NULL date sorts last
      ['5099', 2023, 2, '2023-01-01T00:00Z', 'pending'], // excluded by seasonYear=2024
      ['5088', 2024, 2, '2024-01-05T00:00Z', 'imported'], // excluded: already imported
      ['5087', 2024, 2, '2024-01-06T00:00Z', 'error'], // excluded: error belongs to retry mode
    ] as const;
    for (const [eid, sy, st, dt, state] of seed) {
      db.prepare(
        `INSERT INTO hist_game_queue (event_id, discovered_season_year, discovered_season_type, scheduled_date_utc, schedule_status, state, attempts, last_http_status, last_error, next_retry_at, updated_at)
         VALUES (?1, ?2, ?3, ?4, 'STATUS_FINAL', ?5, 0, NULL, NULL, 0, ?6)`
      ).run(eid, sy, st, dt, state, now);
    }

    // Direct SQL check for unsupported season_type exclusion
    const pendingSql = buildPendingQueueSelectSql({ seasonYear: 2024, limit: 10 });
    assert.ok(/discovered_season_type IN \(2, 3, 5\)/i.test(pendingSql.sql));

    const fetchOrder: string[] = [];
    const mock = makeMockFetch({
      '5001': () => { fetchOrder.push('5001'); return jsonResponse(makeSummaryFixture({ eventId: '5001', seasonYear: 2024, seasonType: 2, date: '2024-01-10T00:00Z' })); },
      '5002': () => { fetchOrder.push('5002'); return jsonResponse(makeSummaryFixture({ eventId: '5002', seasonYear: 2024, seasonType: 2, date: '2024-01-10T00:00Z' })); },
      '5003': () => { fetchOrder.push('5003'); return jsonResponse(makeSummaryFixture({ eventId: '5003', seasonYear: 2024, seasonType: 2, date: '2024-01-20T00:00Z' })); },
      '5004': () => { fetchOrder.push('5004'); return jsonResponse(makeSummaryFixture({ eventId: '5004', seasonYear: 2024, seasonType: 2, date: '2024-02-01T00:00Z' })); },
    });

    // Run 1: cap=200 allows run_start + 2 games (5001, 5002), then pauses on quota
    const r1 = await runHistoryImport(
      {
        mode: 'backfill',
        accountId: 'acc',
        databaseId: ALLOWED_HISTORY_DB_ID,
        apiToken: 'tok',
        seasonYear: 2024,
        maxGames: 10,
        dailyWriteCap: 220,
        pacingMs: 1000,
        dryRun: false,
      },
      { fetchImpl: mock.fetchImpl, d1Client: d1, sleepImpl: async () => {}, nowImpl: () => now, log: () => {} }
    );
    assert.equal(r1.status, 'paused_quota');
    assert.equal(r1.dbMode, 'backfill');
    assert.equal(r1.gamesRequested, 4);
    assert.equal(r1.gamesImported, 2);
    assert.deepEqual(fetchOrder, ['5001', '5002']);
    const runRow1 = db.prepare('SELECT games_discovered, status FROM hist_collection_runs').all()[0];
    assert.equal(runRow1.games_discovered, 4);
    assert.equal(runRow1.status, 'paused_quota');

    // Run 2 (next day / raised cap): resumes cleanly with ONLY remaining pending (5003, 5004)
    now += 24 * 60 * 60 * 1000;
    fetchOrder.length = 0;
    const r2 = await runHistoryImport(
      {
        mode: 'backfill',
        accountId: 'acc',
        databaseId: ALLOWED_HISTORY_DB_ID,
        apiToken: 'tok',
        seasonYear: 2024,
        maxGames: 10,
        dailyWriteCap: 5000,
        pacingMs: 1000,
        dryRun: false,
      },
      { fetchImpl: mock.fetchImpl, d1Client: d1, sleepImpl: async () => {}, nowImpl: () => now, log: () => {} }
    );
    assert.equal(r2.status, 'completed');
    assert.equal(r2.gamesRequested, 2);
    assert.equal(r2.gamesImported, 2);
    assert.deepEqual(fetchOrder, ['5003', '5004']);
    assert.equal(
      db.prepare("SELECT COUNT(*) AS c FROM hist_game_queue WHERE discovered_season_year = 2024 AND state = 'pending'").all()[0].c,
      0
    );
    db.close();
  });

  await test('Phase 4A: queue-driven retry selects only eligible failed rows, uses index, preserves metadata, and transitions states', async () => {
    // Dry-run without eventIds makes ZERO D1 calls
    let d1Called = false;
    const noD1: D1Client = {
      async query() {
        d1Called = true;
        throw new Error('D1 must not be called in dry-run retry');
      },
    };
    const dryRes = await runHistoryImport(
      {
        mode: 'retry',
        accountId: '',
        databaseId: ALLOWED_HISTORY_DB_ID,
        apiToken: '',
        maxGames: 10,
        dailyWriteCap: 45_000,
        pacingMs: 1000,
        dryRun: true,
      },
      { d1Client: noD1, sleepImpl: async () => {}, log: () => {} }
    );
    assert.equal(d1Called, false);
    assert.equal(dryRes.gamesRequested, 0);
    assert.ok(dryRes.warnings.includes('dry_run_queue_read_skipped_no_event_ids'));

    const db = await openInMemoryDb();
    const now = Date.UTC(2026, 11, 22, 20, 0, 0);
    const d1 = new SqliteMockD1(db, () => now, () => 1);

    // Verify EXPLAIN QUERY PLAN uses idx_hist_queue_state_retry
    const retrySel = buildRetryQueueSelectSql({ nowMs: now, maxAttempts: 5, seasonYear: null, limit: 25 });
    const plan = db.prepare(`EXPLAIN QUERY PLAN ${retrySel.sql}`).all(...retrySel.params);
    assert.ok(
      plan.some((row) => String(row.detail || '').includes('idx_hist_queue_state_retry')),
      `Expected idx_hist_queue_state_retry in query plan, got ${JSON.stringify(plan)}`
    );

    const rows: Array<[string, string, number, number, number]> = [
      // [eventId, state, attempts, nextRetryAt, seasonYear]
      ['6002', 'error', 1, now - 5_000, 2024], // eligible (2nd by next_retry_at) -> recovers to imported
      ['6001', 'error', 2, now - 10_000, 2024], // eligible (1st) -> 404 -> permanent_error
      ['6003', 'error', 0, now, 2024], // eligible (3rd) -> 503 -> stays error with attempts=1 & preserved meta
      ['6004', 'error', 1, now + 60_000, 2024], // excluded: future next_retry_at
      ['6005', 'error', 5, now - 10_000, 2024], // excluded: attempts >= maxQueueAttempts (5)
      ['6006', 'permanent_error', 1, 0, 2024], // excluded: permanent_error
      ['6007', 'pending', 0, 0, 2024], // excluded: pending
      ['6008', 'imported', 1, 0, 2024], // excluded: imported
      ['6009', 'skipped_nonfinal', 0, 0, 2024], // excluded: skipped_nonfinal
    ];
    for (const [eid, state, attempts, nextRetry, sy] of rows) {
      db.prepare(
        `INSERT INTO hist_game_queue (event_id, discovered_season_year, discovered_season_type, scheduled_date_utc, schedule_status, state, attempts, last_http_status, last_error, next_retry_at, updated_at)
         VALUES (?1, ?2, 2, '2024-04-01T00:00Z', 'STATUS_FINAL', ?3, ?4, 503, 'prev_err', ?5, ?6)`
      ).run(eid, sy, state, attempts, nextRetry, now - 60_000);
    }

    const fetchOrder: string[] = [];
    const mock = makeMockFetch({
      '6001': () => { fetchOrder.push('6001'); return new Response('gone', { status: 404 }); },
      '6002': () => { fetchOrder.push('6002'); return jsonResponse(makeSummaryFixture({ eventId: '6002', seasonYear: 2024, seasonType: 2, date: '2024-04-01T00:00Z' })); },
      '6003': () => { fetchOrder.push('6003'); return new Response('down', { status: 503 }); },
    });

    const summary = await runHistoryImport(
      {
        mode: 'retry',
        accountId: 'acc',
        databaseId: ALLOWED_HISTORY_DB_ID,
        apiToken: 'tok',
        maxGames: 20,
        maxQueueAttempts: 5,
        dailyWriteCap: 5000,
        pacingMs: 1000,
        dryRun: false,
        maxRetries: 0,
        baseBackoffMs: 10,
      },
      { fetchImpl: mock.fetchImpl, d1Client: d1, sleepImpl: async () => {}, nowImpl: () => now, log: () => {} }
    );

    assert.equal(summary.status, 'completed');
    assert.equal(summary.dbMode, 'retry');
    assert.equal(summary.gamesRequested, 3);
    assert.equal(summary.gamesImported, 1);
    assert.equal(summary.gamesErrored, 2);
    assert.deepEqual(fetchOrder, ['6001', '6002', '6003']);

    const byId = new Map(
      db.prepare('SELECT * FROM hist_game_queue WHERE event_id IN (?, ?, ?)').all('6001', '6002', '6003')
        .map((r) => [String(r.event_id), r])
    );
    // 6001: permanent_error, metadata preserved
    assert.equal(byId.get('6001')!.state, 'permanent_error');
    assert.equal(byId.get('6001')!.attempts, 3);
    assert.equal(byId.get('6001')!.discovered_season_year, 2024);
    assert.equal(byId.get('6001')!.scheduled_date_utc, '2024-04-01T00:00Z');
    // 6002: recovered to imported, error cleared, next_retry_at reset
    assert.equal(byId.get('6002')!.state, 'imported');
    assert.equal(byId.get('6002')!.last_error, null);
    assert.equal(byId.get('6002')!.next_retry_at, 0);
    assert.equal(byId.get('6002')!.attempts, 1);
    // 6003: stays error, attempts bumped, next_retry_at pushed +1h, metadata preserved
    assert.equal(byId.get('6003')!.state, 'error');
    assert.equal(byId.get('6003')!.attempts, 1);
    assert.equal(Number(byId.get('6003')!.next_retry_at), now + 60 * 60 * 1000);
    assert.equal(byId.get('6003')!.discovered_season_year, 2024);
    assert.equal(byId.get('6003')!.discovered_season_type, 2);
    assert.equal(byId.get('6003')!.scheduled_date_utc, '2024-04-01T00:00Z');
    db.close();
  });

  // -------------------------------------------------------------------------
  // 8. Daily orchestration mode (2026-27 season year 2027 + historical 2022-26)
  // -------------------------------------------------------------------------
  await test('Daily mode: config validation, current-season priority SQL, and unchanged chronological default', async () => {
    assert.equal(CURRENT_SEASON_YEAR, 2027);
    assert.equal(DEFAULT_DAILY_WRITE_CAP, 5000);
    assert.equal(toDbCollectionRunMode('daily'), 'daily');

    // daily mode forbids explicit eventIds
    assert.throws(
      () =>
        validateCollectorConfig({
          mode: 'daily',
          accountId: 'acc',
          databaseId: ALLOWED_HISTORY_DB_ID,
          apiToken: 'tok',
          maxGames: 100,
          dailyWriteCap: 5000,
          pacingMs: 1000,
          dryRun: false,
          eventIds: ['401442535'],
        }),
      SafetyError
    );

    const db = await openInMemoryDb();
    const now = Date.UTC(2026, 11, 23, 8, 0, 0);
    const seed: Array<[string, number, string]> = [
      ['8001', 2025, '2025-01-10T00:00Z'],
      ['8002', 2026, '2026-01-10T00:00Z'],
      ['8003', 2027, '2026-11-01T00:00Z'],
      ['8004', 2027, '2026-11-05T00:00Z'],
    ];
    for (const [eid, sy, dt] of seed) {
      db.prepare(
        `INSERT INTO hist_game_queue (event_id, discovered_season_year, discovered_season_type, scheduled_date_utc, schedule_status, state, attempts, last_http_status, last_error, next_retry_at, updated_at)
         VALUES (?1, ?2, 2, ?3, 'STATUS_FINAL', 'pending', 0, NULL, NULL, 0, ?4)`
      ).run(eid, sy, dt, now);
    }

    // Without prioritizeSeasonYear: pure chronological ordering across all seasons
    const chronSql = buildPendingQueueSelectSql({ seasonYear: null, limit: 10 });
    const chronRows = db.prepare(chronSql.sql).all(...chronSql.params).map((r) => String(r.event_id));
    assert.deepEqual(chronRows, ['8001', '8002', '8003', '8004']);

    // With prioritizeSeasonYear=2027: 2027 comes first chronologically, then 2025 -> 2026
    const prioSql = buildPendingQueueSelectSql({
      seasonYear: null,
      prioritizeSeasonYear: CURRENT_SEASON_YEAR,
      limit: 10,
    });
    const prioRows = db.prepare(prioSql.sql).all(...prioSql.params).map((r) => String(r.event_id));
    assert.deepEqual(prioRows, ['8003', '8004', '8001', '8002']);

    // Historical-only filter (seasonYears = [2022..2026]) excludes 2027 cleanly
    const histSql = buildPendingQueueSelectSql({
      seasonYear: null,
      seasonYears: HISTORICAL_SEASON_YEARS,
      limit: 10,
    });
    const histRows = db.prepare(histSql.sql).all(...histSql.params).map((r) => String(r.event_id));
    assert.deepEqual(histRows, ['8001', '8002']);
    db.close();
  });

  await test('Daily mode: discovers 2027 only, processes 2027 -> retries -> historical backfill under shared 5000 cap, and stays idempotent', async () => {
    const db = await openInMemoryDb();
    let now = Date.UTC(2026, 11, 23, 12, 0, 0);
    const d1 = new SqliteMockD1(db, () => now, (_l, _s, changes) => (changes > 0 ? 1 : 0));

    // Seed pre-existing queue rows:
    // - 9001: 2027 previously skipped_nonfinal -> rediscovered STATUS_FINAL -> promoted & imported in Phase 2
    // - 9101: 2027 eligible error retry -> Phase 3 (before historical retry 9102)
    // - 9102: 2025 eligible error retry -> Phase 3
    // - 9201, 9202: 2025 pending historical backfill -> Phase 4 (after 2027 + retries)
    // - 9299: 2024 already imported -> never fetched again
    const seeded: Array<[string, number, string, string, number, number]> = [
      ['9001', 2027, '2026-11-15T00:00Z', 'skipped_nonfinal', 0, 0],
      ['9101', 2027, '2026-11-10T00:00Z', 'error', 1, now - 10_000],
      ['9102', 2025, '2025-01-12T00:00Z', 'error', 1, now - 20_000],
      ['9201', 2025, '2025-01-20T00:00Z', 'pending', 0, 0],
      ['9202', 2025, '2025-01-21T00:00Z', 'pending', 0, 0],
      ['9299', 2024, '2024-01-21T00:00Z', 'imported', 1, 0],
    ];
    for (const [eid, sy, dt, state, attempts, nextRetry] of seeded) {
      db.prepare(
        `INSERT INTO hist_game_queue (event_id, discovered_season_year, discovered_season_type, scheduled_date_utc, schedule_status, state, attempts, last_http_status, last_error, next_retry_at, updated_at)
         VALUES (?1, ?2, 2, ?3, ?4, ?5, ?6, NULL, ?7, ?8, ?9)`
      ).run(
        eid,
        sy,
        dt,
        state === 'skipped_nonfinal' ? 'STATUS_POSTPONED' : 'STATUS_FINAL',
        state,
        attempts,
        state === 'skipped_nonfinal' ? 'nonfinal_or_incomplete_metadata' : null,
        nextRetry,
        now - 60_000
      );
    }

    const fetchOrder: string[] = [];
    const seenUrls: string[] = [];
    const fetchImpl = (async (input: RequestInfo | URL) => {
      const url = String(input);
      seenUrls.push(url);
      if (url.includes('/teams?limit=50')) {
        return jsonResponse(makeTeamsResponse([{ id: '2', abbr: 'BOS' }]));
      }
      if (url.includes('/schedule?')) {
        assert.ok(url.includes('season=2027'), `Daily mode must only discover season 2027, got ${url}`);
        assert.ok(!url.includes('seasontype=1'), `Never request preseason: ${url}`);
        if (url.includes('seasontype=2')) {
          return jsonResponse(
            makeTeamScheduleResponse({
              requestedYear: 2027,
              requestedType: 2,
              events: [
                { id: '9001', date: '2026-11-15T00:00Z', seasonYear: 2027, statusName: 'STATUS_FINAL' },
                { id: '9002', date: '2026-12-22T01:00Z', seasonYear: 2027, statusName: 'STATUS_FINAL' },
              ],
            })
          );
        }
        return jsonResponse(makeTeamScheduleResponse({ requestedYear: null, requestedType: null, events: [] }));
      }
      const m = url.match(/event=(\d+)/);
      const eid = m ? m[1] : '';
      fetchOrder.push(eid);
      const sy = eid.startsWith('90') || eid === '9101' ? 2027 : 2025;
      const dt =
        eid === '9001'
          ? '2026-11-15T00:00Z'
          : sy === 2027
            ? '2026-12-22T01:00Z'
            : '2025-01-20T00:00Z';
      return jsonResponse(makeSummaryFixture({ eventId: eid, seasonYear: sy, seasonType: 2, date: dt }));
    }) as typeof fetch;

    const r1 = await runHistoryImport(
      {
        mode: 'daily',
        accountId: 'acc',
        databaseId: ALLOWED_HISTORY_DB_ID,
        apiToken: 'tok',
        maxGames: 10,
        dailyWriteCap: DEFAULT_DAILY_WRITE_CAP,
        pacingMs: 1000,
        dryRun: false,
      },
      { fetchImpl, d1Client: d1, sleepImpl: async () => {}, nowImpl: () => now, log: () => {} }
    );

    assert.equal(r1.status, 'completed');
    assert.equal(r1.dbMode, 'daily');
    assert.equal(r1.cliMode, 'daily');
    assert.ok(seenUrls.every((u) => !u.includes('season=2025') && !u.includes('season=2024')));
    assert.deepEqual(r1.discovery!.seasonsRequested, [2027]);
    assert.equal(r1.discovery!.eventsQueued, 2); // 9001 promoted + 9002 inserted
    assert.equal(r1.daily!.currentSeasonYear, 2027);
    assert.deepEqual(r1.daily!.historicalSeasonYears, [2022, 2023, 2024, 2025, 2026]);
    // Strict phase ordering: 2027 pending (9001, 9002) -> retries (9101 2027, 9102 2025) -> historical (9201, 9202)
    assert.deepEqual(fetchOrder, ['9001', '9002', '9101', '9102', '9201', '9202']);
    assert.ok(!fetchOrder.includes('9299'));
    assert.equal(r1.gamesRequested, 6);
    assert.equal(r1.gamesImported, 6);
    assert.equal(r1.gamesErrored, 0);
    assert.equal(r1.daily!.currentSeason.imported, 2);
    assert.equal(r1.daily!.retries.imported, 2);
    assert.equal(r1.daily!.historicalBackfill.imported, 2);

    // Shared write-budget accounting matches D1 exactly and stays within 5,000 cap
    assert.equal(r1.totalRowsWrittenActual, d1.trueRowsWritten);
    assert.ok(r1.totalRowsWrittenActual <= DEFAULT_DAILY_WRITE_CAP);
    assert.equal(
      r1.writeAccounting.collectionRunStoredRowsWritten + r1.writeAccounting.collectionRunFinishRowsWritten,
      r1.totalRowsWrittenActual
    );
    const runRow1 = db.prepare('SELECT mode, status, games_discovered, games_imported, rows_written_actual FROM hist_collection_runs').all()[0];
    assert.equal(runRow1.mode, 'daily');
    assert.equal(runRow1.status, 'completed');
    assert.equal(runRow1.games_discovered, 6);
    assert.equal(runRow1.games_imported, 6);
    assert.equal(Number(runRow1.rows_written_actual), r1.writeAccounting.collectionRunStoredRowsWritten);
    const usageRow1 = db.prepare('SELECT rows_written_actual, games_imported FROM hist_daily_usage').all()[0];
    assert.equal(
      Number(usageRow1.rows_written_actual),
      r1.totalRowsWrittenActual + r1.writeAccounting.finalUsageCarryBuffer
    );
    assert.equal(Number(usageRow1.games_imported), 6);

    // Pass 2: repeated daily execution is idempotent (0 game fetches, 0 queue updates, 0 duplicate rows)
    now += 60_000;
    fetchOrder.length = 0;
    const gamesBefore = Number(db.prepare('SELECT COUNT(*) AS c FROM hist_games').all()[0].c);
    const r2 = await runHistoryImport(
      {
        mode: 'daily',
        accountId: 'acc',
        databaseId: ALLOWED_HISTORY_DB_ID,
        apiToken: 'tok',
        maxGames: 10,
        dailyWriteCap: DEFAULT_DAILY_WRITE_CAP,
        pacingMs: 1000,
        dryRun: false,
      },
      { fetchImpl, d1Client: d1, sleepImpl: async () => {}, nowImpl: () => now, log: () => {} }
    );
    assert.equal(r2.status, 'completed');
    assert.equal(r2.discovery!.eventsQueued, 0);
    assert.equal(r2.discovery!.eventsAlreadyCurrent, 2);
    assert.equal(r2.gamesRequested, 0);
    assert.equal(r2.gamesImported, 0);
    assert.deepEqual(fetchOrder, []);
    assert.equal(Number(db.prepare('SELECT COUNT(*) AS c FROM hist_games').all()[0].c), gamesBefore);
    db.close();
  });

  await test('Daily mode: pauses cleanly on shared quota cap and resumes historical backfill on next run', async () => {
    const db = await openInMemoryDb();
    let now = Date.UTC(2026, 11, 23, 13, 0, 0);
    const d1 = new SqliteMockD1(db, () => now, () => 1);

    // Seed 3 historical pending games in 2025
    for (const [eid, dt] of [
      ['9301', '2025-02-01T00:00Z'],
      ['9302', '2025-02-02T00:00Z'],
      ['9303', '2025-02-03T00:00Z'],
    ]) {
      db.prepare(
        `INSERT INTO hist_game_queue (event_id, discovered_season_year, discovered_season_type, scheduled_date_utc, schedule_status, state, attempts, last_http_status, last_error, next_retry_at, updated_at)
         VALUES (?1, 2025, 2, ?2, 'STATUS_FINAL', 'pending', 0, NULL, NULL, 0, ?3)`
      ).run(eid, dt, now - 5000);
    }

    const fetchOrder: string[] = [];
    const fetchImpl = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/teams?limit=50')) {
        return jsonResponse(makeTeamsResponse([{ id: '2', abbr: 'BOS' }]));
      }
      if (url.includes('/schedule?')) {
        if (url.includes('seasontype=2')) {
          return jsonResponse(
            makeTeamScheduleResponse({
              requestedYear: 2027,
              requestedType: 2,
              events: [{ id: '9300', date: '2026-12-22T00:00Z', seasonYear: 2027, statusName: 'STATUS_FINAL' }],
            })
          );
        }
        return jsonResponse(makeTeamScheduleResponse({ requestedYear: null, requestedType: null, events: [] }));
      }
      const eid = (url.match(/event=(\d+)/) || [])[1] || '';
      fetchOrder.push(eid);
      return jsonResponse(
        makeSummaryFixture({
          eventId: eid,
          seasonYear: eid === '9300' ? 2027 : 2025,
          seasonType: 2,
          date: eid === '9300' ? '2026-12-22T00:00Z' : '2025-02-01T00:00Z',
        })
      );
    }) as typeof fetch;

    // Tight cap: allows run_start + 2027 discovery batch + 1 current game (9300) + 1 historical game (9301)
    // (including shared ledger overhead), then pauses before 9302
    const tightCap = 220;
    const r1 = await runHistoryImport(
      {
        mode: 'daily',
        accountId: 'acc',
        databaseId: ALLOWED_HISTORY_DB_ID,
        apiToken: 'tok',
        maxGames: 20,
        dailyWriteCap: tightCap,
        pacingMs: 1000,
        dryRun: false,
      },
      { fetchImpl, d1Client: d1, sleepImpl: async () => {}, nowImpl: () => now, log: () => {} }
    );
    assert.equal(r1.status, 'paused_quota');
    assert.equal(r1.daily!.currentSeason.imported, 1);
    assert.equal(r1.daily!.historicalBackfill.status, 'paused_quota');
    assert.equal(r1.daily!.historicalBackfill.imported, 1);
    assert.deepEqual(fetchOrder, ['9300', '9301']);
    const usageRow = db.prepare('SELECT rows_written_actual FROM hist_daily_usage').all()[0];
    assert.ok(Number(usageRow.rows_written_actual) <= tightCap, 'Shared cap must never be exceeded');

    // Next UTC day with normal 5,000 cap: resumes remaining 2025 backfill (9302, 9303)
    now += 24 * 60 * 60 * 1000;
    fetchOrder.length = 0;
    const r2 = await runHistoryImport(
      {
        mode: 'daily',
        accountId: 'acc',
        databaseId: ALLOWED_HISTORY_DB_ID,
        apiToken: 'tok',
        maxGames: 2, // Also verifies remaining maxGames bounds Phase 4
        dailyWriteCap: DEFAULT_DAILY_WRITE_CAP,
        pacingMs: 1000,
        dryRun: false,
      },
      { fetchImpl, d1Client: d1, sleepImpl: async () => {}, nowImpl: () => now, log: () => {} }
    );
    assert.equal(r2.status, 'completed');
    assert.deepEqual(fetchOrder, ['9302', '9303']);
    assert.equal(r2.daily!.historicalBackfill.imported, 2);
    db.close();
  });

  await test('Daily mode: discovery failures and retry failures are reported accurately', async () => {
    // Part A: Discovery failure (HTTP 503 on one team schedule) marks daily run failed while still queuing discovered 2027 events
    const dbDisc = await openInMemoryDb();
    let now = Date.UTC(2026, 11, 23, 14, 0, 0);
    const d1Disc = new SqliteMockD1(dbDisc, () => now, (_l, _s, changes) => (changes > 0 ? 1 : 0));
    dbDisc.prepare(
      `INSERT INTO hist_game_queue (event_id, discovered_season_year, discovered_season_type, scheduled_date_utc, schedule_status, state, attempts, last_http_status, last_error, next_retry_at, updated_at)
       VALUES ('9400', 2025, 2, '2025-01-01T00:00Z', 'STATUS_FINAL', 'pending', 0, NULL, NULL, 0, ?1)`
    ).run(now - 5000);

    const fetchDiscFail = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/teams?limit=50')) {
        return jsonResponse(makeTeamsResponse([{ id: '2', abbr: 'BOS' }, { id: '9', abbr: 'GS' }]));
      }
      if (url.includes('teams/9/schedule?season=2027&seasontype=2')) {
        return new Response('unavailable', { status: 503 });
      }
      if (url.includes('teams/2/schedule?season=2027&seasontype=2')) {
        return jsonResponse(
          makeTeamScheduleResponse({
            requestedYear: 2027,
            requestedType: 2,
            events: [{ id: '9401', date: '2026-12-22T00:00Z', seasonYear: 2027, statusName: 'STATUS_FINAL' }],
          })
        );
      }
      return jsonResponse(makeTeamScheduleResponse({ requestedYear: null, requestedType: null, events: [] }));
    }) as typeof fetch;

    const discFailSummary = await runHistoryImport(
      {
        mode: 'daily',
        accountId: 'acc',
        databaseId: ALLOWED_HISTORY_DB_ID,
        apiToken: 'tok',
        maxGames: 20,
        dailyWriteCap: DEFAULT_DAILY_WRITE_CAP,
        pacingMs: 1000,
        dryRun: false,
        maxRetries: 0,
      },
      { fetchImpl: fetchDiscFail, d1Client: d1Disc, sleepImpl: async () => {}, nowImpl: () => now, log: () => {} }
    );
    assert.equal(discFailSummary.status, 'failed');
    assert.equal(discFailSummary.daily!.discoveryStatus, 'failed');
    assert.equal(discFailSummary.discovery!.scheduleRequestsFailed, 1);
    assert.equal(discFailSummary.discovery!.eventsQueued, 1); // 9401 still queued!
    assert.equal(discFailSummary.gamesErrored, 1);
    assert.equal(discFailSummary.daily!.currentSeason.status, 'not_run');
    const failRunRow = dbDisc.prepare('SELECT status, games_errored FROM hist_collection_runs').all()[0];
    assert.equal(failRunRow.status, 'failed');
    assert.equal(failRunRow.games_errored, 1);
    dbDisc.close();

    // Part B: Retry failures in Phase 3 (503 -> error+backoff, 404 -> permanent_error) reported accurately without halting Phase 4 historical backfill
    const dbRetry = await openInMemoryDb();
    const d1Retry = new SqliteMockD1(dbRetry, () => now, (_l, _s, changes) => (changes > 0 ? 1 : 0));
    dbRetry.prepare(
      `INSERT INTO hist_game_queue (event_id, discovered_season_year, discovered_season_type, scheduled_date_utc, schedule_status, state, attempts, last_http_status, last_error, next_retry_at, updated_at)
       VALUES
         ('9501', 2027, 2, '2026-12-20T00:00Z', 'STATUS_FINAL', 'error', 1, 503, 'prev_503', ?1, ?2),
         ('9502', 2025, 2, '2025-01-10T00:00Z', 'STATUS_FINAL', 'error', 2, 503, 'prev_503', ?1, ?2),
         ('9503', 2025, 2, '2025-01-11T00:00Z', 'STATUS_FINAL', 'pending', 0, NULL, NULL, 0, ?2)`
    ).run(now - 5000, now - 60_000);

    const fetchRetryFail = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/teams?limit=50')) {
        return jsonResponse(makeTeamsResponse([{ id: '2', abbr: 'BOS' }]));
      }
      if (url.includes('/schedule?')) {
        return jsonResponse(makeTeamScheduleResponse({ requestedYear: null, requestedType: null, events: [] }));
      }
      const eid = (url.match(/event=(\d+)/) || [])[1] || '';
      if (eid === '9501') return new Response('transient', { status: 503 });
      if (eid === '9502') return new Response('missing', { status: 404 });
      return jsonResponse(makeSummaryFixture({ eventId: eid, seasonYear: 2025, seasonType: 2, date: '2025-01-11T00:00Z' }));
    }) as typeof fetch;

    const retrySummary = await runHistoryImport(
      {
        mode: 'daily',
        accountId: 'acc',
        databaseId: ALLOWED_HISTORY_DB_ID,
        apiToken: 'tok',
        maxGames: 20,
        dailyWriteCap: DEFAULT_DAILY_WRITE_CAP,
        pacingMs: 1000,
        dryRun: false,
        maxRetries: 0,
      },
      { fetchImpl: fetchRetryFail, d1Client: d1Retry, sleepImpl: async () => {}, nowImpl: () => now, log: () => {} }
    );
    assert.equal(retrySummary.status, 'completed');
    assert.equal(retrySummary.daily!.retries.requested, 2);
    assert.equal(retrySummary.daily!.retries.errored, 2);
    assert.equal(retrySummary.daily!.retries.imported, 0);
    assert.equal(retrySummary.daily!.historicalBackfill.imported, 1); // 9503 still imported!
    assert.equal(retrySummary.gamesErrored, 2);
    assert.ok(retrySummary.warnings.includes('daily_phase_retries_errored_2'));

    const q9501 = dbRetry.prepare('SELECT state, attempts, next_retry_at FROM hist_game_queue WHERE event_id = ?').all('9501')[0];
    const q9502 = dbRetry.prepare('SELECT state, attempts, next_retry_at FROM hist_game_queue WHERE event_id = ?').all('9502')[0];
    assert.equal(q9501.state, 'error');
    assert.equal(q9501.attempts, 2);
    assert.equal(Number(q9501.next_retry_at), now + 60 * 60 * 1000);
    assert.equal(q9502.state, 'permanent_error');
    assert.equal(q9502.attempts, 3);
    assert.equal(Number(q9502.next_retry_at), 0);
    const runRetryRow = dbRetry.prepare('SELECT status, games_imported, games_errored FROM hist_collection_runs').all()[0];
    assert.equal(runRetryRow.status, 'completed');
    assert.equal(runRetryRow.games_imported, 1);
    assert.equal(runRetryRow.games_errored, 2);
    dbRetry.close();
  });

  await test('Daily mode: dry-run performs zero D1 reads/writes while running 2027 discovery, and workflow remains disabled', async () => {
    let d1Called = false;
    const noD1: D1Client = {
      async query() {
        d1Called = true;
        throw new Error('D1 must not be queried or written during daily dry-run');
      },
    };
    const fetchDry = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/teams?limit=50')) {
        return jsonResponse(makeTeamsResponse([{ id: '2', abbr: 'BOS' }]));
      }
      if (url.includes('seasontype=2')) {
        return jsonResponse(
          makeTeamScheduleResponse({
            requestedYear: 2027,
            requestedType: 2,
            events: [{ id: '9601', date: '2026-12-22T00:00Z', seasonYear: 2027, statusName: 'STATUS_FINAL' }],
          })
        );
      }
      return jsonResponse(makeTeamScheduleResponse({ requestedYear: null, requestedType: null, events: [] }));
    }) as typeof fetch;

    const dryRes = await runHistoryImport(
      {
        mode: 'daily',
        accountId: '',
        databaseId: ALLOWED_HISTORY_DB_ID,
        apiToken: '',
        maxGames: 50,
        dailyWriteCap: DEFAULT_DAILY_WRITE_CAP,
        pacingMs: 1000,
        dryRun: true,
      },
      { fetchImpl: fetchDry, d1Client: noD1, sleepImpl: async () => {}, log: () => {} }
    );
    assert.equal(d1Called, false);
    assert.equal(dryRes.status, 'completed');
    assert.equal(dryRes.dbMode, 'daily');
    assert.equal(dryRes.discovery!.seasonsRequested.length, 1);
    assert.equal(dryRes.discovery!.seasonsRequested[0], 2027);
    assert.equal(dryRes.discovery!.uniqueEventsDiscovered, 1);
    assert.equal(dryRes.discovery!.eventsQueued, 0);
    assert.equal(dryRes.totalRowsWrittenActual, 0);
    assert.ok(dryRes.warnings.includes('dry_run_queue_reads_skipped'));

    // Verify disabled workflow template stays unscheduled and .github/workflows/history-import.yml was not activated
    const disabledWorkflow = fs.readFileSync(
      path.resolve('history/github-actions/history-import.workflow.yml.disabled'),
      'utf-8'
    );
    assert.ok(disabledWorkflow.includes('- daily'));
    assert.ok(disabledWorkflow.includes('default: "5000"'));
    assert.ok(disabledWorkflow.includes('# schedule:'));
    assert.ok(!/^\s*schedule:/m.test(disabledWorkflow), 'Disabled workflow schedule must remain commented out');
    const activeWorkflowPath = path.resolve('.github/workflows/history-import.yml');
    if (fs.existsSync(activeWorkflowPath)) {
      const existingWorkflow = fs.readFileSync(activeWorkflowPath, 'utf-8');
      assert.ok(!/^\s*schedule:/m.test(existingWorkflow), 'Existing workflow must not have an active schedule trigger');
      assert.ok(
        existingWorkflow.includes('workflow_dispatch:') && existingWorkflow.includes('- daily'),
        'Existing workflow daily mode must remain a manual workflow_dispatch option with no schedule trigger'
      );
    }
  });

  // -------------------------------------------------------------------------
  // Audit Fix Verification Tests
  // -------------------------------------------------------------------------
  function makeTeamsResp(teams: Array<{ id: string; abbr: string }>) {
    return {
      sports: [
        {
          leagues: [
            {
              teams: teams.map((t) => ({
                team: { id: t.id, abbreviation: t.abbr, displayName: `Team ${t.abbr}` },
              })),
            },
          ],
        },
      ],
    };
  }

  function makeSchedResp(opts: {
    requestedYear: number | null;
    requestedType: number | null;
    events: Array<{ id: string; date: string; seasonYear: number; statusName: string }>;
  }) {
    return {
      requestedSeason:
        opts.requestedYear !== null && opts.requestedType !== null
          ? { year: opts.requestedYear, type: opts.requestedType }
          : undefined,
      events: opts.events.map((ev) => ({
        id: ev.id,
        date: ev.date,
        season: { year: ev.seasonYear, type: opts.requestedType ?? 2 },
        competitions: [
          {
            id: ev.id,
            date: ev.date,
            status: { type: { name: ev.statusName } },
          },
        ],
      })),
    };
  }

  await test('Audit fix: pre-discovery budget check pauses cleanly with zero D1 writes and zero ESPN calls', async () => {
    const db = await openInMemoryDb();
    const now = Date.UTC(2026, 11, 23, 15, 0, 0);
    const utcDay = '2026-12-23';
    // Real baseline: 4,924 / 5,000 (76 remaining < 118 needed for daily/full discover)
    db.prepare(
      'INSERT INTO hist_daily_usage (day_utc, rows_written_actual, games_imported, updated_at) VALUES (?1, ?2, ?3, ?4)'
    ).run(utcDay, 4_924, 27, now - 10_000);

    const d1 = new SqliteMockD1(db, () => now, (_l, _s, changes) => (changes > 0 ? 1 : 0));
    let espnCalls = 0;
    const fetchImpl = (async () => {
      espnCalls++;
      throw new Error('ESPN must not be called when pre-discovery budget check fails');
    }) as typeof fetch;

    // Daily mode at 4,924 / 5,000
    const dailyRes = await runHistoryImport(
      {
        mode: 'daily',
        accountId: 'acc',
        databaseId: ALLOWED_HISTORY_DB_ID,
        apiToken: 'tok',
        maxGames: 20,
        dailyWriteCap: DEFAULT_DAILY_WRITE_CAP,
        pacingMs: 1000,
        dryRun: false,
      },
      { fetchImpl, d1Client: d1, sleepImpl: async () => {}, nowImpl: () => now, log: () => {} }
    );
    assert.equal(dailyRes.status, 'paused_quota');
    assert.ok(dailyRes.warnings.includes('insufficient_budget_for_discovery'));
    assert.equal(espnCalls, 0);
    assert.equal(d1.trueRowsWritten, 0);
    assert.equal(dailyRes.totalRowsWrittenActual, 0);
    assert.equal(dailyRes.daily!.discoveryStatus, 'paused_quota');
    assert.equal(dailyRes.daily!.currentSeason.status, 'not_run');
    assert.equal(dailyRes.daily!.retries.status, 'not_run');
    assert.equal(dailyRes.daily!.historicalBackfill.status, 'not_run');
    assert.equal(db.prepare('SELECT COUNT(*) AS c FROM hist_collection_runs').all()[0].c, 0);

    // Standalone discover mode at 4,924 / 5,000
    const discRes = await runHistoryImport(
      {
        mode: 'discover',
        accountId: 'acc',
        databaseId: ALLOWED_HISTORY_DB_ID,
        apiToken: 'tok',
        seasonYear: 2027,
        maxGames: 100,
        dailyWriteCap: DEFAULT_DAILY_WRITE_CAP,
        pacingMs: 1000,
        dryRun: false,
      },
      { fetchImpl, d1Client: d1, sleepImpl: async () => {}, nowImpl: () => now, log: () => {} }
    );
    assert.equal(discRes.status, 'paused_quota');
    assert.ok(discRes.warnings.includes('insufficient_budget_for_discovery'));
    assert.equal(espnCalls, 0);
    assert.equal(d1.trueRowsWritten, 0);
    assert.equal(discRes.daily, undefined);
    assert.equal(db.prepare('SELECT COUNT(*) AS c FROM hist_collection_runs').all()[0].c, 0);

    // Verify MIN_DISCOVERY_BATCH_HEADROOM matches 25-row batch math (104)
    assert.equal(MIN_DISCOVERY_BATCH_HEADROOM, DISCOVER_BATCH_SIZE * 4 + USAGE_WRITE_UPPER_BOUND * 2);

    // Standalone discover with maxGames=5 only needs 6 + 20 + 4 + 8 = 38 writes headroom
    db.prepare('UPDATE hist_daily_usage SET rows_written_actual = 4963 WHERE day_utc = ?1').run(utcDay);
    const tinyDiscBlocked = await runHistoryImport(
      {
        mode: 'discover',
        accountId: 'acc',
        databaseId: ALLOWED_HISTORY_DB_ID,
        apiToken: 'tok',
        seasonYear: 2027,
        maxGames: 5,
        dailyWriteCap: DEFAULT_DAILY_WRITE_CAP,
        pacingMs: 1000,
        dryRun: false,
      },
      { fetchImpl, d1Client: d1, sleepImpl: async () => {}, nowImpl: () => now, log: () => {} }
    );
    assert.equal(tinyDiscBlocked.status, 'paused_quota');
    assert.equal(espnCalls, 0);
    assert.equal(d1.trueRowsWritten, 0);

    db.close();
  });

  await test('Audit fix: partial discovery HTTP 503 failure combined with quota exhaustion preserves failed status', async () => {
    const twentySixEvents = Array.from({ length: 26 }, (_, idx) => ({
      id: String(81000 + idx),
      date: `2026-12-${String((idx % 20) + 1).padStart(2, '0')}T00:00Z`,
      seasonYear: 2027,
      statusName: 'STATUS_FINAL',
    }));

    for (const mode of ['daily', 'discover'] as const) {
      const db = await openInMemoryDb();
      const now = Date.UTC(2026, 11, 23, 15, 30, 0);
      // Charge 4 writes per queue insert so batch 0 (25 rows = 100 writes) exhausts cap=118 before batch 1 (1 row)
      const d1 = new SqliteMockD1(db, () => now, (label, _s, changes) => {
        if (changes <= 0) return 0;
        if (label.startsWith('daily_discover_q_') || label.startsWith('discover_q_')) return 4;
        return 1;
      });
      const fetchImpl = (async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes('/teams?limit=50')) {
          return jsonResponse(makeTeamsResp([{ id: '2', abbr: 'BOS' }, { id: '9', abbr: 'GS' }]));
        }
        if (url.includes('teams/9/schedule?season=2027&seasontype=2')) {
          return new Response('upstream 503', { status: 503 });
        }
        if (url.includes('teams/2/schedule?season=2027&seasontype=2')) {
          return jsonResponse(
            makeSchedResp({ requestedYear: 2027, requestedType: 2, events: twentySixEvents })
          );
        }
        return jsonResponse(makeSchedResp({ requestedYear: null, requestedType: null, events: [] }));
      }) as typeof fetch;

      const tightCap = 146;
      const summary = await runHistoryImport(
        {
          mode,
          accountId: 'acc',
          databaseId: ALLOWED_HISTORY_DB_ID,
          apiToken: 'tok',
          seasonYear: mode === 'discover' ? 2027 : null,
          maxGames: 50,
          dailyWriteCap: tightCap,
          pacingMs: 1000,
          dryRun: false,
          maxRetries: 0,
        },
        { fetchImpl, d1Client: d1, sleepImpl: async () => {}, nowImpl: () => now, log: () => {} }
      );

      assert.equal(summary.status, 'failed', `${mode}: failed must not be overwritten by paused_quota`);
      assert.equal(summary.discovery!.eventsQueued, 25, `${mode}: partial batch 0 must stay queued`);
      assert.equal(summary.discovery!.scheduleRequestsFailed, 1);
      assert.ok(summary.warnings.some((w) => w.startsWith('schedule_failed_2027_t2_team9')));
      assert.ok(
        summary.warnings.some((w) => w.includes('paused_quota_') && w.endsWith('_at_25')),
        `${mode}: quota warning must be preserved alongside schedule failure`
      );
      if (mode === 'daily') {
        assert.equal(summary.daily!.discoveryStatus, 'failed');
        assert.equal(summary.daily!.currentSeason.status, 'not_run');
        assert.equal(summary.daily!.retries.status, 'not_run');
        assert.equal(summary.daily!.historicalBackfill.status, 'not_run');
      }
      const queuedCount = db.prepare('SELECT COUNT(*) AS c FROM hist_game_queue').all()[0].c;
      assert.equal(queuedCount, 25);
      const runRow = db.prepare('SELECT status FROM hist_collection_runs').all()[0];
      assert.equal(runRow.status, 'failed');
      assert.ok(d1.trueRowsWritten <= tightCap, `${mode}: trueRowsWritten (${d1.trueRowsWritten}) <= ${tightCap}`);
      db.close();
    }
  });

  await test('Audit fix: discovery HTTP 429 rate limit preserves paused_rate_limit even when saving partial batch hits quota', async () => {
    const twentySixEvents = Array.from({ length: 26 }, (_, idx) => ({
      id: String(82000 + idx),
      date: `2026-12-${String((idx % 20) + 1).padStart(2, '0')}T00:00Z`,
      seasonYear: 2027,
      statusName: 'STATUS_FINAL',
    }));

    for (const mode of ['daily', 'discover'] as const) {
      const db = await openInMemoryDb();
      const now = Date.UTC(2026, 11, 23, 16, 0, 0);
      const d1 = new SqliteMockD1(db, () => now, (label, _s, changes) => {
        if (changes <= 0) return 0;
        if (label.startsWith('daily_discover_q_') || label.startsWith('discover_q_')) return 4;
        return 1;
      });
      const fetchImpl = (async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes('/teams?limit=50')) {
          return jsonResponse(makeTeamsResp([{ id: '2', abbr: 'BOS' }, { id: '9', abbr: 'GS' }]));
        }
        if (url.includes('teams/9/schedule?season=2027&seasontype=2')) {
          return new Response('rate limited', { status: 429, headers: { 'Retry-After': '120' } });
        }
        if (url.includes('teams/2/schedule?season=2027&seasontype=2')) {
          return jsonResponse(
            makeSchedResp({ requestedYear: 2027, requestedType: 2, events: twentySixEvents })
          );
        }
        return jsonResponse(makeSchedResp({ requestedYear: null, requestedType: null, events: [] }));
      }) as typeof fetch;

      const tightCap = 146;
      const summary = await runHistoryImport(
        {
          mode,
          accountId: 'acc',
          databaseId: ALLOWED_HISTORY_DB_ID,
          apiToken: 'tok',
          seasonYear: mode === 'discover' ? 2027 : null,
          maxGames: 50,
          dailyWriteCap: tightCap,
          pacingMs: 1000,
          dryRun: false,
          maxRetries: 0,
        },
        { fetchImpl, d1Client: d1, sleepImpl: async () => {}, nowImpl: () => now, log: () => {} }
      );

      assert.equal(
        summary.status,
        'paused_rate_limit',
        `${mode}: paused_rate_limit must not be overwritten by paused_quota`
      );
      assert.equal(summary.discovery!.eventsQueued, 25);
      assert.ok(summary.warnings.some((w) => w.includes('paused_quota_') && w.endsWith('_at_25')));
      if (mode === 'daily') {
        assert.equal(summary.daily!.discoveryStatus, 'paused_rate_limit');
        assert.equal(summary.daily!.currentSeason.status, 'not_run');
        assert.equal(summary.daily!.retries.status, 'not_run');
        assert.equal(summary.daily!.historicalBackfill.status, 'not_run');
      }
      const runRow = db.prepare('SELECT status FROM hist_collection_runs').all()[0];
      assert.equal(runRow.status, 'paused_rate_limit');
      assert.ok(d1.trueRowsWritten <= tightCap);
      db.close();
    }
  });

  await test('Audit fix: Phase 2 HTTP 429 stays paused_rate_limit when recording queue_rate_limit hits quota', async () => {
    const db = await openInMemoryDb();
    let now = Date.UTC(2026, 11, 23, 23, 59, 55);
    const cap = 500;
    db.prepare(
      'INSERT INTO hist_daily_usage (day_utc, rows_written_actual, games_imported, updated_at) VALUES (?1, ?2, ?3, ?4)'
    ).run('2026-12-24', cap - 10, 10, now - 1_000);
    db.prepare(
      `INSERT INTO hist_game_queue (event_id, discovered_season_year, discovered_season_type, scheduled_date_utc, schedule_status, state, attempts, last_http_status, last_error, next_retry_at, updated_at)
       VALUES ('83001', 2027, 2, '2026-12-22T00:00Z', 'STATUS_FINAL', 'pending', 0, NULL, NULL, 0, ?1)`
    ).run(now - 5000);
    const d1 = new SqliteMockD1(db, () => now, (_l, _s, changes) => (changes > 0 ? 1 : 0));

    const fetchImpl = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/teams?limit=50')) {
        return jsonResponse(makeTeamsResp([{ id: '2', abbr: 'BOS' }]));
      }
      if (url.includes('/schedule?')) {
        return jsonResponse(makeSchedResp({ requestedYear: null, requestedType: null, events: [] }));
      }
      // Cross UTC midnight into 2026-12-24 (already near cap) right as HTTP 429 arrives
      now = Date.UTC(2026, 11, 24, 0, 0, 5);
      return new Response('slow down', { status: 429, headers: { 'Retry-After': '60' } });
    }) as typeof fetch;

    const summary = await runHistoryImport(
      {
        mode: 'daily',
        accountId: 'acc',
        databaseId: ALLOWED_HISTORY_DB_ID,
        apiToken: 'tok',
        maxGames: 5,
        dailyWriteCap: cap,
        pacingMs: 1000,
        dryRun: false,
      },
      { fetchImpl, d1Client: d1, sleepImpl: async () => {}, nowImpl: () => now, log: () => {} }
    );

    assert.equal(summary.status, 'paused_rate_limit');
    assert.equal(summary.daily!.currentSeason.status, 'paused_rate_limit');
    assert.equal(summary.daily!.retries.status, 'not_run');
    assert.equal(summary.daily!.historicalBackfill.status, 'not_run');
    assert.ok(summary.warnings.includes('paused_quota_recording_rate_limit_83001'));
    db.close();
  });

  await test('Audit fix: exhausted transient retries transition atomically to permanent_error while 429 does not', async () => {
    const db = await openInMemoryDb();
    let now = Date.UTC(2026, 11, 23, 17, 0, 0);
    const d1 = new SqliteMockD1(db, () => now, (_l, _s, changes) => (changes > 0 ? 1 : 0));

    // Seed transient error row at attempts=3 (max=5) and a second row at attempts=4 for 429 check (eligible after Step 2)
    db.prepare(
      `INSERT INTO hist_game_queue (event_id, discovered_season_year, discovered_season_type, scheduled_date_utc, schedule_status, state, attempts, last_http_status, last_error, next_retry_at, updated_at)
       VALUES
         ('84001', 2025, 2, '2025-02-01T00:00Z', 'STATUS_FINAL', 'error', 3, 503, 'prev_err', ?1, ?3),
         ('84002', 2025, 2, '2025-02-02T00:00Z', 'STATUS_FINAL', 'error', 4, 503, 'prev_err', ?2, ?3)`
    ).run(now - 5000, now + 2 * 60 * 60 * 1000, now - 60_000);

    // Step 1: First retry fails 503 on 84001 (attempts 3 -> 4): stays error with backoff
    let fetchCount84001 = 0;
    const fetch503 = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/teams?limit=50')) {
        return jsonResponse(makeTeamsResp([{ id: '2', abbr: 'BOS' }]));
      }
      if (url.includes('/schedule?')) {
        return jsonResponse(makeSchedResp({ requestedYear: null, requestedType: null, events: [] }));
      }
      if (url.includes('event=84001')) {
        fetchCount84001++;
        return new Response('server error', { status: 503 });
      }
      // Defer 84002 for this step
      return jsonResponse(makeSummaryFixture({ eventId: '84002', seasonYear: 2025, seasonType: 2, statusName: 'STATUS_SCHEDULED', statusState: 'pre', completed: false }));
    }) as typeof fetch;

    const r1 = await runHistoryImport(
      {
        mode: 'retry',
        accountId: 'acc',
        databaseId: ALLOWED_HISTORY_DB_ID,
        apiToken: 'tok',
        maxGames: 1,
        maxQueueAttempts: 5,
        dailyWriteCap: DEFAULT_DAILY_WRITE_CAP,
        pacingMs: 1000,
        dryRun: false,
        maxRetries: 0,
      },
      { fetchImpl: fetch503, d1Client: d1, sleepImpl: async () => {}, nowImpl: () => now, log: () => {} }
    );
    assert.equal(r1.status, 'completed');
    const rowAfter4 = db.prepare('SELECT * FROM hist_game_queue WHERE event_id = ?').all('84001')[0];
    assert.equal(rowAfter4.state, 'error');
    assert.equal(rowAfter4.attempts, 4);
    assert.equal(Number(rowAfter4.next_retry_at), now + 60 * 60 * 1000);
    assert.ok(!String(rowAfter4.last_error).includes('max_attempts_reached'));

    // Step 2: Advance past backoff, daily Phase 3 hits 503 again (attempts 4 -> 5): transitions to permanent_error
    now += 60 * 60 * 1000 + 1000;
    const r2 = await runHistoryImport(
      {
        mode: 'daily',
        accountId: 'acc',
        databaseId: ALLOWED_HISTORY_DB_ID,
        apiToken: 'tok',
        maxGames: 1,
        maxQueueAttempts: 5,
        dailyWriteCap: DEFAULT_DAILY_WRITE_CAP,
        pacingMs: 1000,
        dryRun: false,
        maxRetries: 0,
      },
      { fetchImpl: fetch503, d1Client: d1, sleepImpl: async () => {}, nowImpl: () => now, log: () => {} }
    );
    assert.equal(r2.status, 'completed');
    const rowAfter5 = db.prepare('SELECT * FROM hist_game_queue WHERE event_id = ?').all('84001')[0];
    assert.equal(rowAfter5.state, 'permanent_error');
    assert.equal(rowAfter5.attempts, 5);
    assert.equal(Number(rowAfter5.next_retry_at), 0);
    assert.ok(String(rowAfter5.last_error).includes('max_attempts_reached'));
    assert.equal(rowAfter5.discovered_season_year, 2025);
    assert.equal(rowAfter5.discovered_season_type, 2);
    assert.equal(rowAfter5.scheduled_date_utc, '2025-02-01T00:00Z');
    assert.equal(rowAfter5.schedule_status, 'STATUS_FINAL');

    // Step 3: Advance past 84002 backoff; daily MUST NOT select permanent_error 84001; HTTP 429 on 84002 (attempts 4 -> 5) MUST NOT promote to permanent_error
    now += 60 * 60 * 1000 + 1000;
    const prev84001Fetches = fetchCount84001;
    const fetch429 = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/teams?limit=50')) {
        return jsonResponse(makeTeamsResp([{ id: '2', abbr: 'BOS' }]));
      }
      if (url.includes('teams/2/schedule?season=2025&seasontype=2')) {
        return jsonResponse(
          makeSchedResp({
            requestedYear: 2025,
            requestedType: 2,
            events: [{ id: '84001', date: '2025-02-01T00:00Z', seasonYear: 2025, statusName: 'STATUS_FINAL' }],
          })
        );
      }
      if (url.includes('/schedule?')) {
        return jsonResponse(makeSchedResp({ requestedYear: null, requestedType: null, events: [] }));
      }
      if (url.includes('event=84001')) {
        fetchCount84001++;
        return new Response('should never be fetched', { status: 500 });
      }
      return new Response('rate limit', { status: 429, headers: { 'Retry-After': '60' } });
    }) as typeof fetch;

    const r3 = await runHistoryImport(
      {
        mode: 'daily',
        accountId: 'acc',
        databaseId: ALLOWED_HISTORY_DB_ID,
        apiToken: 'tok',
        maxGames: 5,
        maxQueueAttempts: 5,
        dailyWriteCap: DEFAULT_DAILY_WRITE_CAP,
        pacingMs: 1000,
        dryRun: false,
        maxRetries: 0,
      },
      { fetchImpl: fetch429, d1Client: d1, sleepImpl: async () => {}, nowImpl: () => now, log: () => {} }
    );
    assert.equal(r3.status, 'paused_rate_limit');
    assert.equal(fetchCount84001, prev84001Fetches, 'permanent_error row must not be retried');
    const row84002 = db.prepare('SELECT state, attempts, next_retry_at FROM hist_game_queue WHERE event_id = ?').all('84002')[0];
    assert.equal(row84002.state, 'error', 'HTTP 429 must never promote to permanent_error');
    assert.equal(row84002.attempts, 5);
    assert.equal(Number(row84002.next_retry_at), now + 15 * 60 * 1000);

    // Step 4: Discover rediscovering 84001 as STATUS_FINAL must preserve permanent_error
    const r4 = await runHistoryImport(
      {
        mode: 'discover',
        accountId: 'acc',
        databaseId: ALLOWED_HISTORY_DB_ID,
        apiToken: 'tok',
        seasonYear: 2025,
        maxGames: 10,
        dailyWriteCap: DEFAULT_DAILY_WRITE_CAP,
        pacingMs: 1000,
        dryRun: false,
      },
      { fetchImpl: fetch429, d1Client: d1, sleepImpl: async () => {}, nowImpl: () => now, log: () => {} }
    );
    assert.equal(r4.status, 'completed');
    const rowAfterDisc = db.prepare('SELECT state, attempts, last_error FROM hist_game_queue WHERE event_id = ?').all('84001')[0];
    assert.equal(rowAfterDisc.state, 'permanent_error');
    assert.equal(rowAfterDisc.attempts, 5);
    assert.ok(String(rowAfterDisc.last_error).includes('max_attempts_reached'));

    // Also verify buildQueueUpsertSql handles first-attempt exhaustion directly on INSERT
    const directInsert = buildQueueUpsertSql(
      {
        eventId: '84099',
        seasonYear: 2025,
        seasonType: 2,
        scheduledDateUtc: '2025-02-05T00:00Z',
        scheduleStatus: 'STATUS_FINAL',
        state: 'error',
        lastHttpStatus: 503,
        lastError: 'HTTP 503',
        nextRetryAt: now + 60_000,
        incrementAttempts: true,
        promoteToPermanentAtAttempts: 1,
      },
      now
    );
    db.prepare(directInsert.sql).run(...directInsert.params);
    const row84099 = db.prepare('SELECT state, attempts, last_error, next_retry_at FROM hist_game_queue WHERE event_id = ?').all('84099')[0];
    assert.equal(row84099.state, 'permanent_error');
    assert.equal(row84099.attempts, 1);
    assert.equal(Number(row84099.next_retry_at), 0);
    assert.equal(row84099.last_error, 'HTTP 503; max_attempts_reached');

    db.close();
  });

  await test('Daily budget: two non-empty daily runs share 5,000 cap, reload hist_daily_usage, and resume on new UTC day', async () => {
    const db = await openInMemoryDb();
    const now = Date.UTC(2026, 11, 23, 18, 0, 0);
    let clock = now;
    // Start 2026-12-23 at 4,550 / 5,000 so two non-empty daily runs share the remaining 450 writes
    // inside the 5,000 daily cap (and never exceed PER_GAME_UPPER_BOUND = 150 per game).
    db.prepare(
      'INSERT INTO hist_daily_usage (day_utc, rows_written_actual, games_imported, updated_at) VALUES (?1, ?2, ?3, ?4)'
    ).run('2026-12-23', 4_550, 25, clock - 60_000);
    // 5 pending 2025 games + 2 newly discovered 2027 games = 7 total.
    for (let i = 1; i <= 5; i++) {
      db.prepare(
        `INSERT INTO hist_game_queue (event_id, discovered_season_year, discovered_season_type, scheduled_date_utc, schedule_status, state, attempts, last_http_status, last_error, next_retry_at, updated_at)
         VALUES (?1, 2025, 2, ?2, 'STATUS_FINAL', 'pending', 0, NULL, NULL, 0, ?3)`
      ).run(`8500${i}`, `2025-02-0${i}T00:00Z`, clock - 60_000);
    }

    const d1 = new SqliteMockD1(db, () => clock, (label, sql, changes) => {
      if (changes <= 0) return 0;
      if (/^game_85\d+$/.test(label) && sql.includes('INTO hist_games')) return 75;
      return 1;
    });
    const fetchOrder: string[] = [];
    const fetchImpl = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/teams?limit=50')) {
        return jsonResponse(makeTeamsResp([{ id: '2', abbr: 'BOS' }]));
      }
      if (url.includes('seasontype=2')) {
        return jsonResponse(
          makeSchedResp({
            requestedYear: 2027,
            requestedType: 2,
            events: [
              { id: '85101', date: '2026-12-22T00:00Z', seasonYear: 2027, statusName: 'STATUS_FINAL' },
              { id: '85102', date: '2026-12-23T00:00Z', seasonYear: 2027, statusName: 'STATUS_FINAL' },
            ],
          })
        );
      }
      if (url.includes('/schedule?')) {
        return jsonResponse(makeSchedResp({ requestedYear: null, requestedType: null, events: [] }));
      }
      const eid = (url.match(/event=(\d+)/) || [])[1] || '';
      fetchOrder.push(eid);
      return jsonResponse(
        makeSummaryFixture({
          eventId: eid,
          seasonYear: eid.startsWith('851') ? 2027 : 2025,
          seasonType: 2,
          date: eid.startsWith('851') ? '2026-12-22T00:00Z' : '2025-02-01T00:00Z',
        })
      );
    }) as typeof fetch;

    // Run 1 (maxGames=2 -> balanced 1 current + 1 historical)
    const r1 = await runHistoryImport(
      {
        mode: 'daily',
        accountId: 'acc',
        databaseId: ALLOWED_HISTORY_DB_ID,
        apiToken: 'tok',
        maxGames: 2,
        dailyWriteCap: DEFAULT_DAILY_WRITE_CAP,
        pacingMs: 1000,
        dryRun: false,
      },
      { fetchImpl, d1Client: d1, sleepImpl: async () => {}, nowImpl: () => clock, log: () => {} }
    );
    assert.equal(r1.status, 'completed');
    assert.deepEqual(fetchOrder, ['85101', '85001']);
    assert.equal(r1.daily!.currentSeason.imported, 1);
    assert.equal(r1.daily!.historicalBackfill.imported, 1);
    const day1AfterR1 = Number(
      db.prepare('SELECT rows_written_actual FROM hist_daily_usage WHERE day_utc = ?').all('2026-12-23')[0]
        .rows_written_actual
    );
    assert.ok(day1AfterR1 > 4_700 && day1AfterR1 < DEFAULT_DAILY_WRITE_CAP, `Expected 4700 < ${day1AfterR1} < 5000`);

    // Run 2 on SAME UTC day: must reload hist_daily_usage, import remaining games that fit, then pause before exceeding 5,000
    d1.sqlLog.length = 0;
    const r2 = await runHistoryImport(
      {
        mode: 'daily',
        accountId: 'acc',
        databaseId: ALLOWED_HISTORY_DB_ID,
        apiToken: 'tok',
        maxGames: 10,
        dailyWriteCap: DEFAULT_DAILY_WRITE_CAP,
        pacingMs: 1000,
        dryRun: false,
      },
      { fetchImpl, d1Client: d1, sleepImpl: async () => {}, nowImpl: () => clock, log: () => {} }
    );
    assert.ok(
      d1.sqlLog.some((q) => q.sql.includes('FROM hist_daily_usage')),
      'Run 2 must load existing hist_daily_usage'
    );
    assert.equal(r2.status, 'paused_quota');
    const r2Imported = r2.gamesImported;
    assert.ok(r2Imported >= 1);
    assert.ok((r2.persistedDayUsage['2026-12-23'] ?? 0) >= day1AfterR1 + r2.totalRowsWrittenActual);
    assert.ok(4_550 + (d1.trueRowsWrittenByDay.get('2026-12-23') ?? 0) <= DEFAULT_DAILY_WRITE_CAP);
    assert.ok(Number(
      db.prepare('SELECT rows_written_actual FROM hist_daily_usage WHERE day_utc = ?').all('2026-12-23')[0]
        .rows_written_actual
    ) <= DEFAULT_DAILY_WRITE_CAP);

    const remainingAfterR2 = 7 - (2 + r2Imported);
    assert.ok(remainingAfterR2 >= 1);

    // Run 3 on NEW UTC day (2026-12-24): fresh budget allows remaining historical games to finish
    clock += 24 * 60 * 60 * 1000;
    const r3 = await runHistoryImport(
      {
        mode: 'daily',
        accountId: 'acc',
        databaseId: ALLOWED_HISTORY_DB_ID,
        apiToken: 'tok',
        maxGames: 10,
        dailyWriteCap: DEFAULT_DAILY_WRITE_CAP,
        pacingMs: 1000,
        dryRun: false,
      },
      { fetchImpl, d1Client: d1, sleepImpl: async () => {}, nowImpl: () => clock, log: () => {} }
    );
    assert.equal(r3.status, 'completed');
    assert.equal(r3.gamesImported, remainingAfterR2);
    assert.equal(db.prepare('SELECT COUNT(*) AS c FROM hist_games').all()[0].c, 7);
    assert.ok(db.prepare('SELECT day_utc FROM hist_daily_usage WHERE day_utc = ?').all('2026-12-24').length === 1);
    db.close();
  });

  await test('Daily budget: quota exhaustion in Phase 1 (mid-discovery), Phase 2, and Phase 3 halts subsequent phases', async () => {
    // Phase 1 mid-discovery (26 clean 2027 events, no errors)
    {
      const db = await openInMemoryDb();
      const now = Date.UTC(2026, 11, 23, 19, 0, 0);
      const events = Array.from({ length: 26 }, (_, idx) => ({
        id: String(86000 + idx),
        date: `2026-12-${String((idx % 20) + 1).padStart(2, '0')}T00:00Z`,
        seasonYear: 2027,
        statusName: 'STATUS_FINAL',
      }));
      const d1 = new SqliteMockD1(db, () => now, (label, _s, changes) => {
        if (changes <= 0) return 0;
        if (label.startsWith('daily_discover_q_')) return 4;
        return 1;
      });
      const fetchImpl = (async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes('/teams?limit=50')) return jsonResponse(makeTeamsResp([{ id: '2', abbr: 'BOS' }]));
        if (url.includes('seasontype=2')) {
          return jsonResponse(makeSchedResp({ requestedYear: 2027, requestedType: 2, events }));
        }
        return jsonResponse(makeSchedResp({ requestedYear: null, requestedType: null, events: [] }));
      }) as typeof fetch;

      const res = await runHistoryImport(
        {
          mode: 'daily',
          accountId: 'acc',
          databaseId: ALLOWED_HISTORY_DB_ID,
          apiToken: 'tok',
          maxGames: 20,
          dailyWriteCap: 146,
          pacingMs: 1000,
          dryRun: false,
        },
        { fetchImpl, d1Client: d1, sleepImpl: async () => {}, nowImpl: () => now, log: () => {} }
      );
      assert.equal(res.status, 'paused_quota');
      assert.equal(res.daily!.discoveryStatus, 'paused_quota');
      assert.equal(res.discovery!.eventsQueued, 25);
      assert.equal(res.daily!.currentSeason.status, 'not_run');
      assert.equal(res.daily!.retries.status, 'not_run');
      assert.equal(res.daily!.historicalBackfill.status, 'not_run');
      db.close();
    }

    // Phase 2 current-season import exhaustion (2 pending 2027, 1 retry 2025, 1 pending 2025)
    {
      const db = await openInMemoryDb();
      const now = Date.UTC(2026, 11, 23, 19, 10, 0);
      db.prepare(
        `INSERT INTO hist_game_queue (event_id, discovered_season_year, discovered_season_type, scheduled_date_utc, schedule_status, state, attempts, last_http_status, last_error, next_retry_at, updated_at)
         VALUES
           ('86101', 2027, 2, '2026-12-20T00:00Z', 'STATUS_FINAL', 'pending', 0, NULL, NULL, 0, ?1),
           ('86102', 2027, 2, '2026-12-21T00:00Z', 'STATUS_FINAL', 'pending', 0, NULL, NULL, 0, ?1),
           ('86103', 2025, 2, '2025-01-05T00:00Z', 'STATUS_FINAL', 'error', 1, 503, 'prev', ?2, ?1),
           ('86104', 2025, 2, '2025-01-06T00:00Z', 'STATUS_FINAL', 'pending', 0, NULL, NULL, 0, ?1)`
      ).run(now - 60_000, now - 5_000);

      const d1 = new SqliteMockD1(db, () => now, (label, sql, changes) => {
        if (changes <= 0) return 0;
        if (/^game_861\d+$/.test(label) && sql.includes('INTO hist_games')) return 120;
        return 1;
      });
      const fetchImpl = (async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes('/teams?limit=50')) return jsonResponse(makeTeamsResp([{ id: '2', abbr: 'BOS' }]));
        if (url.includes('/schedule?')) return jsonResponse(makeSchedResp({ requestedYear: null, requestedType: null, events: [] }));
        const eid = (url.match(/event=(\d+)/) || [])[1] || '';
        return jsonResponse(makeSummaryFixture({ eventId: eid, seasonYear: 2027, seasonType: 2, date: '2026-12-20T00:00Z' }));
      }) as typeof fetch;

      const res = await runHistoryImport(
        {
          mode: 'daily',
          accountId: 'acc',
          databaseId: ALLOWED_HISTORY_DB_ID,
          apiToken: 'tok',
          maxGames: 20,
          dailyWriteCap: 280,
          pacingMs: 1000,
          dryRun: false,
        },
        { fetchImpl, d1Client: d1, sleepImpl: async () => {}, nowImpl: () => now, log: () => {} }
      );
      assert.equal(res.status, 'paused_quota');
      assert.equal(res.daily!.currentSeason.imported, 1);
      assert.equal(res.daily!.currentSeason.status, 'paused_quota');
      assert.equal(res.daily!.retries.status, 'not_run');
      assert.equal(res.daily!.historicalBackfill.status, 'not_run');
      assert.ok(d1.trueRowsWritten <= 280);
      db.close();
    }

    // Phase 3 retry exhaustion (1 pending 2027, 1 retry 2027, 1 retry 2025, 1 pending 2025)
    {
      const db = await openInMemoryDb();
      const now = Date.UTC(2026, 11, 23, 19, 20, 0);
      db.prepare(
        `INSERT INTO hist_game_queue (event_id, discovered_season_year, discovered_season_type, scheduled_date_utc, schedule_status, state, attempts, last_http_status, last_error, next_retry_at, updated_at)
         VALUES
           ('86201', 2027, 2, '2026-12-20T00:00Z', 'STATUS_FINAL', 'pending', 0, NULL, NULL, 0, ?1),
           ('86202', 2027, 2, '2026-12-19T00:00Z', 'STATUS_FINAL', 'error', 1, 503, 'prev', ?2, ?1),
           ('86203', 2025, 2, '2025-01-06T00:00Z', 'STATUS_FINAL', 'error', 1, 503, 'prev', ?2, ?1),
           ('86204', 2025, 2, '2025-01-07T00:00Z', 'STATUS_FINAL', 'pending', 0, NULL, NULL, 0, ?1)`
      ).run(now - 60_000, now - 5_000);

      const d1 = new SqliteMockD1(db, () => now, (label, sql, changes) => {
        if (changes <= 0) return 0;
        if (/^game_862\d+$/.test(label) && sql.includes('INTO hist_games')) return 120;
        return 1;
      });
      const fetchImpl = (async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes('/teams?limit=50')) return jsonResponse(makeTeamsResp([{ id: '2', abbr: 'BOS' }]));
        if (url.includes('/schedule?')) return jsonResponse(makeSchedResp({ requestedYear: null, requestedType: null, events: [] }));
        const eid = (url.match(/event=(\d+)/) || [])[1] || '';
        return jsonResponse(makeSummaryFixture({ eventId: eid, seasonYear: eid === '86201' || eid === '86202' ? 2027 : 2025, seasonType: 2, date: '2025-01-05T00:00Z' }));
      }) as typeof fetch;

      const res = await runHistoryImport(
        {
          mode: 'daily',
          accountId: 'acc',
          databaseId: ALLOWED_HISTORY_DB_ID,
          apiToken: 'tok',
          maxGames: 20,
          dailyWriteCap: 420,
          pacingMs: 1000,
          dryRun: false,
        },
        { fetchImpl, d1Client: d1, sleepImpl: async () => {}, nowImpl: () => now, log: () => {} }
      );
      assert.equal(res.status, 'paused_quota');
      assert.equal(res.daily!.currentSeason.imported, 1);
      assert.equal(res.daily!.currentSeason.status, 'completed');
      assert.equal(res.daily!.retries.imported, 1);
      assert.equal(res.daily!.retries.status, 'paused_quota');
      assert.equal(res.daily!.historicalBackfill.status, 'not_run');
      assert.ok(d1.trueRowsWritten <= 420);
      db.close();
    }
  });

  await test('Daily balance: maxGames=3 uses ~40/60 split (1 current, 2 historical)', async () => {
    const db = await openInMemoryDb();
    const now = Date.UTC(2026, 11, 23, 20, 0, 0);
    for (let i = 1; i <= 10; i++) {
      db.prepare(
        `INSERT INTO hist_game_queue (event_id, discovered_season_year, discovered_season_type, scheduled_date_utc, schedule_status, state, attempts, last_http_status, last_error, next_retry_at, updated_at)
         VALUES (?1, 2025, 2, ?2, 'STATUS_FINAL', 'pending', 0, NULL, NULL, 0, ?3)`
      ).run(String(87000 + i), `2025-01-${String(i).padStart(2, '0')}T00:00Z`, now - 60_000);
    }

    const d1 = new SqliteMockD1(db, () => now, (_l, _s, changes) => (changes > 0 ? 1 : 0));
    const fetchOrder: string[] = [];
    const fetchImpl = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/teams?limit=50')) return jsonResponse(makeTeamsResp([{ id: '2', abbr: 'BOS' }]));
      if (url.includes('seasontype=2')) {
        return jsonResponse(
          makeSchedResp({
            requestedYear: 2027,
            requestedType: 2,
            events: [
              { id: '87901', date: '2026-12-22T00:00Z', seasonYear: 2027, statusName: 'STATUS_FINAL' },
              { id: '87902', date: '2026-12-23T00:00Z', seasonYear: 2027, statusName: 'STATUS_FINAL' },
            ],
          })
        );
      }
      if (url.includes('/schedule?')) return jsonResponse(makeSchedResp({ requestedYear: null, requestedType: null, events: [] }));
      const eid = (url.match(/event=(\d+)/) || [])[1] || '';
      fetchOrder.push(eid);
      return jsonResponse(
        makeSummaryFixture({
          eventId: eid,
          seasonYear: eid.startsWith('879') ? 2027 : 2025,
          seasonType: 2,
          date: eid.startsWith('879') ? '2026-12-22T00:00Z' : '2025-01-01T00:00Z',
        })
      );
    }) as typeof fetch;

    const res = await runHistoryImport(
      {
        mode: 'daily',
        accountId: 'acc',
        databaseId: ALLOWED_HISTORY_DB_ID,
        apiToken: 'tok',
        maxGames: 3,
        dailyWriteCap: DEFAULT_DAILY_WRITE_CAP,
        pacingMs: 1000,
        dryRun: false,
      },
      { fetchImpl, d1Client: d1, sleepImpl: async () => {}, nowImpl: () => now, log: () => {} }
    );

    assert.equal(res.status, 'completed');
    assert.deepEqual(fetchOrder, ['87901', '87001', '87002']);
    assert.equal(res.daily!.currentSeason.imported, 1);
    assert.equal(res.daily!.historicalBackfill.imported, 2);
    assert.equal(res.daily!.allocation!.currentTarget, 1);
    assert.equal(res.daily!.allocation!.historicalTarget, 2);
    db.close();
  });

  await test('Daily recovery: interrupted run before queue update recovers cleanly without duplicate games', async () => {
    const db = await openInMemoryDb();
    const now = Date.UTC(2026, 11, 23, 21, 0, 0);
    db.prepare(
      `INSERT INTO hist_game_queue (event_id, discovered_season_year, discovered_season_type, scheduled_date_utc, schedule_status, state, attempts, last_http_status, last_error, next_retry_at, updated_at)
       VALUES
         ('88001', 2025, 2, '2025-02-10T00:00Z', 'STATUS_FINAL', 'pending', 0, NULL, NULL, 0, ?1),
         ('88002', 2025, 2, '2025-02-11T00:00Z', 'STATUS_FINAL', 'pending', 0, NULL, NULL, 0, ?1)`
    ).run(now - 60_000);

    const baseD1 = new SqliteMockD1(db, () => now, (_l, _s, changes) => (changes > 0 ? 1 : 0));
    let crashOnce = true;
    const flakyD1: D1Client = {
      async query(sql, params, label) {
        if (crashOnce && label === 'queue_imported_88001') {
          crashOnce = false;
          throw new Error('simulated_network_drop_before_queue_update');
        }
        return baseD1.query(sql, params, label);
      },
    };
    const fetchImpl = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/teams?limit=50')) return jsonResponse(makeTeamsResp([{ id: '2', abbr: 'BOS' }]));
      if (url.includes('/schedule?')) return jsonResponse(makeSchedResp({ requestedYear: null, requestedType: null, events: [] }));
      const eid = (url.match(/event=(\d+)/) || [])[1] || '';
      return jsonResponse(makeSummaryFixture({ eventId: eid, seasonYear: 2025, seasonType: 2, date: '2025-02-10T00:00Z' }));
    }) as typeof fetch;

    await assert.rejects(
      () =>
        runHistoryImport(
          {
            mode: 'daily',
            accountId: 'acc',
            databaseId: ALLOWED_HISTORY_DB_ID,
            apiToken: 'tok',
            maxGames: 5,
            dailyWriteCap: DEFAULT_DAILY_WRITE_CAP,
            pacingMs: 1000,
            dryRun: false,
          },
          { fetchImpl, d1Client: flakyD1, sleepImpl: async () => {}, nowImpl: () => now, log: () => {} }
        ),
      /simulated_network_drop_before_queue_update/
    );

    // 88001 is already written in hist_games but still pending in hist_game_queue; run 1 recorded as failed
    assert.equal(db.prepare('SELECT COUNT(*) AS c FROM hist_games WHERE event_id = ?').all('88001')[0].c, 1);
    assert.equal(db.prepare('SELECT state FROM hist_game_queue WHERE event_id = ?').all('88001')[0].state, 'pending');
    assert.equal(db.prepare('SELECT status FROM hist_collection_runs').all()[0].status, 'failed');

    // Second daily run recovers cleanly with zero duplicate games or player stat rows
    const recovery = await runHistoryImport(
      {
        mode: 'daily',
        accountId: 'acc',
        databaseId: ALLOWED_HISTORY_DB_ID,
        apiToken: 'tok',
        maxGames: 5,
        dailyWriteCap: DEFAULT_DAILY_WRITE_CAP,
        pacingMs: 1000,
        dryRun: false,
      },
      { fetchImpl, d1Client: baseD1, sleepImpl: async () => {}, nowImpl: () => now, log: () => {} }
    );
    assert.equal(recovery.status, 'completed');
    assert.equal(db.prepare('SELECT COUNT(*) AS c FROM hist_games').all()[0].c, 2);
    assert.equal(
      db.prepare('SELECT COUNT(*) AS c FROM hist_player_game_stats WHERE event_id = ?').all('88001')[0].c,
      db.prepare('SELECT COUNT(*) AS c FROM hist_player_game_stats WHERE event_id = ?').all('88002')[0].c
    );
    const states = db.prepare('SELECT event_id, state FROM hist_game_queue ORDER BY event_id').all();
    assert.deepEqual(
      states.map((r) => ({ id: r.event_id, state: r.state })),
      [
        { id: '88001', state: 'imported' },
        { id: '88002', state: 'imported' },
      ]
    );
    db.close();
  });

  // -------------------------------------------------------------------------
  // Balanced Daily Allocation (2 Current / 3 Historical) & Safety Tests (A–K)
  // -------------------------------------------------------------------------
  await test('Balanced daily allocation: computeDailyLaneQuotas preserves ~40/60 split across maxGames', async () => {
    assert.equal(DEFAULT_DAILY_CURRENT_GAMES, 2);
    assert.equal(DEFAULT_DAILY_HISTORICAL_GAMES, 3);
    assert.equal(DEFAULT_DAILY_MAX_CURRENT_RETRIES, 1);
    assert.equal(DEFAULT_DAILY_MAX_HISTORICAL_RETRIES, 1);
    assert.deepEqual(computeDailyLaneQuotas(0), { currentQuota: 0, historicalQuota: 0 });
    assert.deepEqual(computeDailyLaneQuotas(1), { currentQuota: 0, historicalQuota: 1 });
    assert.deepEqual(computeDailyLaneQuotas(2), { currentQuota: 1, historicalQuota: 1 });
    assert.deepEqual(computeDailyLaneQuotas(3), { currentQuota: 1, historicalQuota: 2 });
    assert.deepEqual(computeDailyLaneQuotas(4), { currentQuota: 2, historicalQuota: 2 });
    assert.deepEqual(computeDailyLaneQuotas(5), { currentQuota: 2, historicalQuota: 3 });
    assert.deepEqual(computeDailyLaneQuotas(10), { currentQuota: 4, historicalQuota: 6 });
    assert.deepEqual(computeDailyLaneQuotas(20), { currentQuota: 8, historicalQuota: 12 });
  });

  function makeBalancedFetch(opts: {
    events2027?: Array<{ id: string; date: string; seasonYear: number; statusName: string }>;
    seasonYearForId: (eid: string) => number;
    dateForId: (eid: string) => string;
    fetchOrder: string[];
  }): typeof fetch {
    return (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/teams?limit=50')) {
        return jsonResponse(makeTeamsResp([{ id: '2', abbr: 'BOS' }]));
      }
      if (url.includes('seasontype=2') && opts.events2027) {
        return jsonResponse(
          makeSchedResp({ requestedYear: 2027, requestedType: 2, events: opts.events2027 })
        );
      }
      if (url.includes('/schedule?')) {
        return jsonResponse(makeSchedResp({ requestedYear: null, requestedType: null, events: [] }));
      }
      const eid = (url.match(/event=(\d+)/) || [])[1] || '';
      opts.fetchOrder.push(eid);
      return jsonResponse(
        makeSummaryFixture({
          eventId: eid,
          seasonYear: opts.seasonYearForId(eid),
          seasonType: 2,
          date: opts.dateForId(eid),
        })
      );
    }) as typeof fetch;
  }

  await test('Balanced daily allocation (A): maxGames=5 selects 2 current and 3 historical chronologically', async () => {
    const db = await openInMemoryDb();
    const now = Date.UTC(2026, 11, 24, 12, 0, 0);
    // 5 pending current-season (2027) + 5 pending historical (2025, inserted out of order to verify sorting)
    for (let i = 1; i <= 5; i++) {
      db.prepare(
        `INSERT INTO hist_game_queue (event_id, discovered_season_year, discovered_season_type, scheduled_date_utc, schedule_status, state, attempts, last_http_status, last_error, next_retry_at, updated_at)
         VALUES (?1, 2027, 2, ?2, 'STATUS_FINAL', 'pending', 0, NULL, NULL, 0, ?3)`
      ).run(`9010${i}`, `2026-12-1${i}T00:00Z`, now - 60_000);
    }
    const histRows: Array<[string, string]> = [
      ['90205', '2025-01-05T00:00Z'],
      ['90202', '2025-01-02T00:00Z'],
      ['90201', '2025-01-01T00:00Z'],
      ['90204', '2025-01-02T00:00Z'], // tie date with 90202 -> event_id ASC puts 90202 before 90204
      ['90203', '2025-01-03T00:00Z'],
    ];
    for (const [eid, dt] of histRows) {
      db.prepare(
        `INSERT INTO hist_game_queue (event_id, discovered_season_year, discovered_season_type, scheduled_date_utc, schedule_status, state, attempts, last_http_status, last_error, next_retry_at, updated_at)
         VALUES (?1, 2025, 2, ?2, 'STATUS_FINAL', 'pending', 0, NULL, NULL, 0, ?3)`
      ).run(eid, dt, now - 60_000);
    }

    const d1 = new SqliteMockD1(db, () => now, (_l, _s, changes) => (changes > 0 ? 1 : 0));
    const fetchOrder: string[] = [];
    const fetchImpl = makeBalancedFetch({
      fetchOrder,
      seasonYearForId: (eid) => (eid.startsWith('901') ? 2027 : 2025),
      dateForId: (eid) => (eid.startsWith('901') ? '2026-12-11T00:00Z' : '2025-01-01T00:00Z'),
    });

    const res = await runHistoryImport(
      {
        mode: 'daily',
        accountId: 'acc',
        databaseId: ALLOWED_HISTORY_DB_ID,
        apiToken: 'tok',
        maxGames: 5,
        dailyWriteCap: DEFAULT_DAILY_WRITE_CAP,
        pacingMs: 1000,
        dryRun: false,
      },
      { fetchImpl, d1Client: d1, sleepImpl: async () => {}, nowImpl: () => now, log: () => {} }
    );
    assert.equal(res.status, 'completed');
    assert.deepEqual(fetchOrder, ['90101', '90102', '90201', '90202', '90204']);
    assert.equal(new Set(fetchOrder).size, 5);
    assert.equal(res.gamesImported, 5);
    assert.equal(res.daily!.currentSeason.imported, 2);
    assert.equal(res.daily!.historicalBackfill.imported, 3);
    assert.equal(res.daily!.allocation!.currentSelected, 2);
    assert.equal(res.daily!.allocation!.historicalSelected, 3);
    assert.equal(res.daily!.allocation!.unusedTransferredToHistorical, 0);
    assert.equal(res.daily!.allocation!.unusedTransferredToCurrent, 0);
    db.close();
  });

  await test('Balanced daily allocation (B, C, D): unused slots transfer cleanly between lanes without duplicates', async () => {
    const now = Date.UTC(2026, 11, 24, 13, 0, 0);

    // B: Only 1 current eligible -> transfers 1 slot to historical (1 current + 4 historical)
    {
      const db = await openInMemoryDb();
      db.prepare(
        `INSERT INTO hist_game_queue (event_id, discovered_season_year, discovered_season_type, scheduled_date_utc, schedule_status, state, attempts, last_http_status, last_error, next_retry_at, updated_at)
         VALUES ('91101', 2027, 2, '2026-12-20T00:00Z', 'STATUS_FINAL', 'pending', 0, NULL, NULL, 0, ?1)`
      ).run(now - 60_000);
      for (let i = 1; i <= 5; i++) {
        db.prepare(
          `INSERT INTO hist_game_queue (event_id, discovered_season_year, discovered_season_type, scheduled_date_utc, schedule_status, state, attempts, last_http_status, last_error, next_retry_at, updated_at)
           VALUES (?1, 2025, 2, ?2, 'STATUS_FINAL', 'pending', 0, NULL, NULL, 0, ?3)`
        ).run(`9120${i}`, `2025-01-0${i}T00:00Z`, now - 60_000);
      }
      const d1 = new SqliteMockD1(db, () => now, (_l, _s, changes) => (changes > 0 ? 1 : 0));
      const fetchOrder: string[] = [];
      const res = await runHistoryImport(
        {
          mode: 'daily',
          accountId: 'acc',
          databaseId: ALLOWED_HISTORY_DB_ID,
          apiToken: 'tok',
          maxGames: 5,
          dailyWriteCap: DEFAULT_DAILY_WRITE_CAP,
          pacingMs: 1000,
          dryRun: false,
        },
        {
          fetchImpl: makeBalancedFetch({
            fetchOrder,
            seasonYearForId: (e) => (e.startsWith('911') ? 2027 : 2025),
            dateForId: (e) => (e.startsWith('911') ? '2026-12-20T00:00Z' : '2025-01-01T00:00Z'),
          }),
          d1Client: d1,
          sleepImpl: async () => {},
          nowImpl: () => now,
          log: () => {},
        }
      );
      assert.deepEqual(fetchOrder, ['91101', '91201', '91202', '91203', '91204']);
      assert.equal(new Set(fetchOrder).size, 5);
      assert.equal(res.daily!.allocation!.unusedTransferredToHistorical, 1);
      assert.equal(res.daily!.currentSeason.imported, 1);
      assert.equal(res.daily!.historicalBackfill.imported, 4);
      db.close();
    }

    // C: Zero current eligible -> historical uses all 5 slots
    {
      const db = await openInMemoryDb();
      for (let i = 1; i <= 6; i++) {
        db.prepare(
          `INSERT INTO hist_game_queue (event_id, discovered_season_year, discovered_season_type, scheduled_date_utc, schedule_status, state, attempts, last_http_status, last_error, next_retry_at, updated_at)
           VALUES (?1, 2025, 2, ?2, 'STATUS_FINAL', 'pending', 0, NULL, NULL, 0, ?3)`
        ).run(`9130${i}`, `2025-01-0${i}T00:00Z`, now - 60_000);
      }
      const d1 = new SqliteMockD1(db, () => now, (_l, _s, changes) => (changes > 0 ? 1 : 0));
      const fetchOrder: string[] = [];
      const res = await runHistoryImport(
        {
          mode: 'daily',
          accountId: 'acc',
          databaseId: ALLOWED_HISTORY_DB_ID,
          apiToken: 'tok',
          maxGames: 5,
          dailyWriteCap: DEFAULT_DAILY_WRITE_CAP,
          pacingMs: 1000,
          dryRun: false,
        },
        {
          fetchImpl: makeBalancedFetch({
            fetchOrder,
            seasonYearForId: () => 2025,
            dateForId: () => '2025-01-01T00:00Z',
          }),
          d1Client: d1,
          sleepImpl: async () => {},
          nowImpl: () => now,
          log: () => {},
        }
      );
      assert.deepEqual(fetchOrder, ['91301', '91302', '91303', '91304', '91305']);
      assert.equal(new Set(fetchOrder).size, 5);
      assert.equal(res.daily!.allocation!.unusedTransferredToHistorical, 2);
      assert.equal(res.daily!.currentSeason.imported, 0);
      assert.equal(res.daily!.historicalBackfill.imported, 5);
      db.close();
    }

    // D: Zero historical eligible -> current uses all 5 slots
    {
      const db = await openInMemoryDb();
      for (let i = 1; i <= 6; i++) {
        db.prepare(
          `INSERT INTO hist_game_queue (event_id, discovered_season_year, discovered_season_type, scheduled_date_utc, schedule_status, state, attempts, last_http_status, last_error, next_retry_at, updated_at)
           VALUES (?1, 2027, 2, ?2, 'STATUS_FINAL', 'pending', 0, NULL, NULL, 0, ?3)`
        ).run(`9140${i}`, `2026-12-1${i}T00:00Z`, now - 60_000);
      }
      const d1 = new SqliteMockD1(db, () => now, (_l, _s, changes) => (changes > 0 ? 1 : 0));
      const fetchOrder: string[] = [];
      const res = await runHistoryImport(
        {
          mode: 'daily',
          accountId: 'acc',
          databaseId: ALLOWED_HISTORY_DB_ID,
          apiToken: 'tok',
          maxGames: 5,
          dailyWriteCap: DEFAULT_DAILY_WRITE_CAP,
          pacingMs: 1000,
          dryRun: false,
        },
        {
          fetchImpl: makeBalancedFetch({
            fetchOrder,
            seasonYearForId: () => 2027,
            dateForId: () => '2026-12-11T00:00Z',
          }),
          d1Client: d1,
          sleepImpl: async () => {},
          nowImpl: () => now,
          log: () => {},
        }
      );
      assert.deepEqual(fetchOrder, ['91401', '91402', '91403', '91404', '91405']);
      assert.equal(new Set(fetchOrder).size, 5);
      assert.equal(res.daily!.allocation!.unusedTransferredToCurrent, 3);
      assert.equal(res.daily!.currentSeason.imported, 5);
      assert.equal(res.daily!.historicalBackfill.imported, 0);
      db.close();
    }
  });

  await test('Balanced daily allocation (E, F, J): lane-scoped retries cap at 1 per lane and skip permanent_error/backoff', async () => {
    const db = await openInMemoryDb();
    const now = Date.UTC(2026, 11, 24, 14, 0, 0);
    // Current lane: 3 eligible retries (only 1 should run), 1 backoff, 1 permanent_error, 3 pending
    db.prepare(
      `INSERT INTO hist_game_queue (event_id, discovered_season_year, discovered_season_type, scheduled_date_utc, schedule_status, state, attempts, last_http_status, last_error, next_retry_at, updated_at)
       VALUES
         ('92101', 2027, 2, '2026-12-10T00:00Z', 'STATUS_FINAL', 'error', 1, 503, 'prev', ?1, ?3),
         ('92102', 2027, 2, '2026-12-11T00:00Z', 'STATUS_FINAL', 'error', 1, 503, 'prev', ?1, ?3),
         ('92103', 2027, 2, '2026-12-12T00:00Z', 'STATUS_FINAL', 'error', 1, 503, 'prev', ?2, ?3),
         ('92104', 2027, 2, '2026-12-13T00:00Z', 'STATUS_FINAL', 'permanent_error', 5, 503, 'max_attempts_reached', 0, ?3),
         ('92111', 2027, 2, '2026-12-20T00:00Z', 'STATUS_FINAL', 'pending', 0, NULL, NULL, 0, ?3),
         ('92112', 2027, 2, '2026-12-21T00:00Z', 'STATUS_FINAL', 'pending', 0, NULL, NULL, 0, ?3),
         ('92201', 2025, 2, '2025-01-01T00:00Z', 'STATUS_FINAL', 'error', 1, 503, 'prev', ?1, ?3),
         ('92202', 2025, 2, '2025-01-02T00:00Z', 'STATUS_FINAL', 'error', 1, 503, 'prev', ?1, ?3),
         ('92203', 2025, 2, '2025-01-03T00:00Z', 'STATUS_FINAL', 'error', 1, 503, 'prev', ?2, ?3),
         ('92204', 2025, 2, '2025-01-04T00:00Z', 'STATUS_FINAL', 'permanent_error', 5, 404, 'http_404_permanent', 0, ?3),
         ('92211', 2025, 2, '2025-01-10T00:00Z', 'STATUS_FINAL', 'pending', 0, NULL, NULL, 0, ?3),
         ('92212', 2025, 2, '2025-01-11T00:00Z', 'STATUS_FINAL', 'pending', 0, NULL, NULL, 0, ?3),
         ('92213', 2025, 2, '2025-01-12T00:00Z', 'STATUS_FINAL', 'pending', 0, NULL, NULL, 0, ?3)`
    ).run(now - 5_000, now + 60 * 60 * 1000, now - 60_000);

    // Also verify buildRetryQueueSelectSql seasonYears filter directly
    const histOnlySql = buildRetryQueueSelectSql({
      nowMs: now,
      maxAttempts: 5,
      seasonYear: null,
      seasonYears: [2022, 2023, 2024, 2025, 2026],
      limit: 10,
    });
    const histOnlyRows = db.prepare(histOnlySql.sql).all(...histOnlySql.params).map((r) => r.event_id);
    assert.deepEqual(histOnlyRows, ['92201', '92202']);

    const d1 = new SqliteMockD1(db, () => now, (_l, _s, changes) => (changes > 0 ? 1 : 0));
    const fetchOrder: string[] = [];
    const res = await runHistoryImport(
      {
        mode: 'daily',
        accountId: 'acc',
        databaseId: ALLOWED_HISTORY_DB_ID,
        apiToken: 'tok',
        maxGames: 5,
        dailyWriteCap: DEFAULT_DAILY_WRITE_CAP,
        pacingMs: 1000,
        dryRun: false,
      },
      {
        fetchImpl: makeBalancedFetch({
          fetchOrder,
          seasonYearForId: (e) => (e.startsWith('921') ? 2027 : 2025),
          dateForId: (e) => (e.startsWith('921') ? '2026-12-20T00:00Z' : '2025-01-10T00:00Z'),
        }),
        d1Client: d1,
        sleepImpl: async () => {},
        nowImpl: () => now,
        log: () => {},
      }
    );

    // Execution order: current pending (92111), retries (92101 current, 92201 historical), historical pending (92211, 92212)
    assert.equal(res.status, 'completed');
    assert.deepEqual(fetchOrder, ['92111', '92101', '92201', '92211', '92212']);
    assert.equal(new Set(fetchOrder).size, 5);
    assert.equal(res.daily!.allocation!.currentRetriesSelected, 1);
    assert.equal(res.daily!.allocation!.historicalRetriesSelected, 1);
    assert.equal(res.daily!.currentSeason.imported, 1);
    assert.equal(res.daily!.retries.imported, 2);
    assert.equal(res.daily!.historicalBackfill.imported, 2);
    assert.ok(!fetchOrder.includes('92102') && !fetchOrder.includes('92202'));
    assert.ok(!fetchOrder.includes('92103') && !fetchOrder.includes('92203'));
    assert.ok(!fetchOrder.includes('92104') && !fetchOrder.includes('92204'));
    db.close();
  });

  await test('Balanced daily allocation (H, I): current-season pending excludes non-final statuses, keeps NULL, and admits once STATUS_FINAL', async () => {
    const db = await openInMemoryDb();
    let now = Date.UTC(2026, 11, 24, 15, 0, 0);
    db.prepare(
      `INSERT INTO hist_game_queue (event_id, discovered_season_year, discovered_season_type, scheduled_date_utc, schedule_status, state, attempts, last_http_status, last_error, next_retry_at, updated_at)
       VALUES
         ('93101', 2027, 2, '2026-12-10T00:00Z', 'STATUS_SCHEDULED', 'pending', 0, NULL, NULL, 0, ?1),
         ('93102', 2027, 2, '2026-12-11T00:00Z', 'STATUS_IN_PROGRESS', 'pending', 0, NULL, NULL, 0, ?1),
         ('93103', 2027, 2, '2026-12-12T00:00Z', 'STATUS_POSTPONED', 'pending', 0, NULL, NULL, 0, ?1),
         ('93104', 2027, 2, '2026-12-13T00:00Z', 'STATUS_CANCELED', 'pending', 0, NULL, NULL, 0, ?1),
         ('93105', 2027, 2, '2026-12-14T00:00Z', NULL, 'pending', 0, NULL, NULL, 0, ?1),
         ('93106', 2027, 2, '2026-12-15T00:00Z', 'STATUS_FINAL', 'pending', 0, NULL, NULL, 0, ?1),
         ('93201', 2025, 2, '2025-01-01T00:00Z', 'STATUS_SCHEDULED', 'pending', 0, NULL, NULL, 0, ?1),
         ('93202', 2025, 2, '2025-01-02T00:00Z', 'STATUS_FINAL', 'pending', 0, NULL, NULL, 0, ?1),
         ('93203', 2025, 2, '2025-01-03T00:00Z', 'STATUS_FINAL', 'pending', 0, NULL, NULL, 0, ?1)`
    ).run(now - 60_000);

    // Confirm buildPendingQueueSelectSql compatibility without the flag (historical unchanged)
    const histAll = buildPendingQueueSelectSql({
      seasonYear: null,
      seasonYears: [2025],
      limit: 10,
    });
    assert.deepEqual(
      db.prepare(histAll.sql).all(...histAll.params).map((r) => r.event_id),
      ['93201', '93202', '93203']
    );

    const d1 = new SqliteMockD1(db, () => now, (_l, _s, changes) => (changes > 0 ? 1 : 0));
    const fetchOrder1: string[] = [];
    const r1 = await runHistoryImport(
      {
        mode: 'daily',
        accountId: 'acc',
        databaseId: ALLOWED_HISTORY_DB_ID,
        apiToken: 'tok',
        maxGames: 5,
        dailyWriteCap: DEFAULT_DAILY_WRITE_CAP,
        pacingMs: 1000,
        dryRun: false,
      },
      {
        fetchImpl: makeBalancedFetch({
          fetchOrder: fetchOrder1,
          seasonYearForId: (e) => (e.startsWith('931') ? 2027 : 2025),
          dateForId: (e) => (e.startsWith('931') ? '2026-12-14T00:00Z' : '2025-01-01T00:00Z'),
        }),
        d1Client: d1,
        sleepImpl: async () => {},
        nowImpl: () => now,
        log: () => {},
      }
    );
    assert.equal(r1.status, 'completed');
    // Current selects NULL (93105) + STATUS_FINAL (93106), skipping 93101..93104; historical unchanged (93201..93203)
    assert.deepEqual(fetchOrder1, ['93105', '93106', '93201', '93202', '93203']);

    // Run 2: discovery reports 93101 as STATUS_FINAL -> becomes eligible immediately
    now += 60_000;
    const fetchOrder2: string[] = [];
    const r2 = await runHistoryImport(
      {
        mode: 'daily',
        accountId: 'acc',
        databaseId: ALLOWED_HISTORY_DB_ID,
        apiToken: 'tok',
        maxGames: 5,
        dailyWriteCap: DEFAULT_DAILY_WRITE_CAP,
        pacingMs: 1000,
        dryRun: false,
      },
      {
        fetchImpl: makeBalancedFetch({
          fetchOrder: fetchOrder2,
          events2027: [{ id: '93101', date: '2026-12-10T00:00Z', seasonYear: 2027, statusName: 'STATUS_FINAL' }],
          seasonYearForId: () => 2027,
          dateForId: () => '2026-12-10T00:00Z',
        }),
        d1Client: d1,
        sleepImpl: async () => {},
        nowImpl: () => now,
        log: () => {},
      }
    );
    assert.equal(r2.status, 'completed');
    assert.deepEqual(fetchOrder2, ['93101']);
    assert.equal(r2.daily!.currentSeason.imported, 1);
    db.close();
  });

  await test('Balanced daily carryover retry cap: 0 current eligible with >=2 historical retries caps historical retries at 1 and fills 4 fresh historical games', async () => {
    const db = await openInMemoryDb();
    const now = Date.UTC(2026, 11, 24, 16, 0, 0);
    db.prepare(
      `INSERT INTO hist_game_queue (event_id, discovered_season_year, discovered_season_type, scheduled_date_utc, schedule_status, state, attempts, last_http_status, last_error, next_retry_at, updated_at)
       VALUES
         ('94001', 2027, 2, '2026-12-20T00:00Z', 'STATUS_SCHEDULED', 'pending', 0, NULL, NULL, 0, ?3),
         ('94002', 2027, 2, '2026-12-18T00:00Z', 'STATUS_FINAL', 'error', 1, 503, 'backoff', ?2, ?3),
         ('94003', 2027, 2, '2026-12-17T00:00Z', 'STATUS_FINAL', 'permanent_error', 5, 503, 'max_attempts_reached', 0, ?3),
         ('94101', 2025, 2, '2025-01-01T00:00Z', 'STATUS_FINAL', 'error', 1, 503, 'prev', ?1, ?3),
         ('94102', 2025, 2, '2025-01-02T00:00Z', 'STATUS_FINAL', 'error', 2, 503, 'prev', ?1, ?3),
         ('94103', 2025, 2, '2025-01-03T00:00Z', 'STATUS_FINAL', 'error', 1, 503, 'backoff', ?2, ?3),
         ('94104', 2025, 2, '2025-01-04T00:00Z', 'STATUS_FINAL', 'error', 5, 503, 'exhausted_attempts', ?1, ?3),
         ('94111', 2025, 2, '2025-01-10T00:00Z', 'STATUS_FINAL', 'pending', 0, NULL, NULL, 0, ?3),
         ('94112', 2025, 2, '2025-01-11T00:00Z', 'STATUS_FINAL', 'pending', 0, NULL, NULL, 0, ?3),
         ('94113', 2025, 2, '2025-01-12T00:00Z', 'STATUS_FINAL', 'pending', 0, NULL, NULL, 0, ?3),
         ('94114', 2025, 2, '2025-01-13T00:00Z', 'STATUS_FINAL', 'pending', 0, NULL, NULL, 0, ?3),
         ('94115', 2025, 2, '2025-01-14T00:00Z', 'STATUS_FINAL', 'pending', 0, NULL, NULL, 0, ?3)`
    ).run(now - 5_000, now + 60 * 60 * 1000, now - 60_000);

    const d1 = new SqliteMockD1(db, () => now, (_l, _s, changes) => (changes > 0 ? 1 : 0));
    const fetchOrder: string[] = [];
    const res = await runHistoryImport(
      {
        mode: 'daily',
        accountId: 'acc',
        databaseId: ALLOWED_HISTORY_DB_ID,
        apiToken: 'tok',
        maxGames: 5,
        maxQueueAttempts: 5,
        dailyWriteCap: DEFAULT_DAILY_WRITE_CAP,
        pacingMs: 1000,
        dryRun: false,
      },
      {
        fetchImpl: makeBalancedFetch({
          fetchOrder,
          seasonYearForId: (e) => (e.startsWith('940') ? 2027 : 2025),
          dateForId: () => '2025-01-10T00:00Z',
        }),
        d1Client: d1,
        sleepImpl: async () => {},
        nowImpl: () => now,
        log: () => {},
      }
    );
    assert.equal(res.status, 'completed');
    assert.deepEqual(fetchOrder, ['94101', '94111', '94112', '94113', '94114']);
    assert.equal(new Set(fetchOrder).size, 5);
    assert.equal(res.daily!.allocation!.currentSelected, 0);
    assert.equal(res.daily!.allocation!.historicalSelected, 5);
    assert.equal(res.daily!.allocation!.currentRetriesSelected, 0);
    assert.equal(res.daily!.allocation!.historicalRetriesSelected, 1);
    assert.equal(res.daily!.allocation!.unusedTransferredToHistorical, 2);
    assert.equal(res.daily!.retries.imported, 1);
    assert.equal(res.daily!.historicalBackfill.imported, 4);
    assert.ok(!fetchOrder.includes('94102'));
    assert.ok(!fetchOrder.includes('94103'));
    assert.ok(!fetchOrder.includes('94104'));
    assert.ok(!fetchOrder.includes('94115'));
    db.close();
  });

  await test('Balanced daily carryover retry cap (reverse): 0 historical eligible with >=2 current retries caps current retries at 1 and fills 4 fresh current games', async () => {
    const db = await openInMemoryDb();
    const now = Date.UTC(2026, 11, 24, 16, 30, 0);
    db.prepare(
      `INSERT INTO hist_game_queue (event_id, discovered_season_year, discovered_season_type, scheduled_date_utc, schedule_status, state, attempts, last_http_status, last_error, next_retry_at, updated_at)
       VALUES
         ('94203', 2025, 2, '2025-01-03T00:00Z', 'STATUS_FINAL', 'error', 1, 503, 'backoff', ?2, ?3),
         ('94204', 2025, 2, '2025-01-04T00:00Z', 'STATUS_FINAL', 'error', 5, 503, 'exhausted_attempts', ?1, ?3),
         ('94201', 2027, 2, '2026-12-10T00:00Z', 'STATUS_FINAL', 'error', 1, 503, 'prev', ?1, ?3),
         ('94202', 2027, 2, '2026-12-11T00:00Z', 'STATUS_FINAL', 'error', 2, 503, 'prev', ?1, ?3),
         ('94205', 2027, 2, '2026-12-12T00:00Z', 'STATUS_FINAL', 'error', 1, 503, 'backoff', ?2, ?3),
         ('94206', 2027, 2, '2026-12-13T00:00Z', 'STATUS_FINAL', 'permanent_error', 5, 404, 'http_404_permanent', 0, ?3),
         ('94211', 2027, 2, '2026-12-20T00:00Z', 'STATUS_FINAL', 'pending', 0, NULL, NULL, 0, ?3),
         ('94212', 2027, 2, '2026-12-21T00:00Z', 'STATUS_FINAL', 'pending', 0, NULL, NULL, 0, ?3),
         ('94213', 2027, 2, '2026-12-22T00:00Z', 'STATUS_FINAL', 'pending', 0, NULL, NULL, 0, ?3),
         ('94214', 2027, 2, '2026-12-23T00:00Z', 'STATUS_FINAL', 'pending', 0, NULL, NULL, 0, ?3),
         ('94215', 2027, 2, '2026-12-24T00:00Z', 'STATUS_FINAL', 'pending', 0, NULL, NULL, 0, ?3)`
    ).run(now - 5_000, now + 60 * 60 * 1000, now - 60_000);

    const d1 = new SqliteMockD1(db, () => now, (_l, _s, changes) => (changes > 0 ? 1 : 0));
    const fetchOrder: string[] = [];
    const res = await runHistoryImport(
      {
        mode: 'daily',
        accountId: 'acc',
        databaseId: ALLOWED_HISTORY_DB_ID,
        apiToken: 'tok',
        maxGames: 5,
        maxQueueAttempts: 5,
        dailyWriteCap: DEFAULT_DAILY_WRITE_CAP,
        pacingMs: 1000,
        dryRun: false,
      },
      {
        fetchImpl: makeBalancedFetch({
          fetchOrder,
          seasonYearForId: (e) => (e === '94203' || e === '94204' ? 2025 : 2027),
          dateForId: () => '2026-12-20T00:00Z',
        }),
        d1Client: d1,
        sleepImpl: async () => {},
        nowImpl: () => now,
        log: () => {},
      }
    );
    assert.equal(res.status, 'completed');
    assert.deepEqual(fetchOrder, ['94211', '94212', '94213', '94214', '94201']);
    assert.equal(new Set(fetchOrder).size, 5);
    assert.equal(res.daily!.allocation!.historicalSelected, 0);
    assert.equal(res.daily!.allocation!.currentSelected, 5);
    assert.equal(res.daily!.allocation!.historicalRetriesSelected, 0);
    assert.equal(res.daily!.allocation!.currentRetriesSelected, 1);
    assert.equal(res.daily!.allocation!.unusedTransferredToCurrent, 3);
    assert.equal(res.daily!.currentSeason.imported, 4);
    assert.equal(res.daily!.retries.imported, 1);
    assert.ok(!fetchOrder.includes('94202'));
    assert.ok(!fetchOrder.includes('94203'));
    assert.ok(!fetchOrder.includes('94204'));
    assert.ok(!fetchOrder.includes('94205'));
    assert.ok(!fetchOrder.includes('94206'));
    assert.ok(!fetchOrder.includes('94215'));
    db.close();
  });

  await test('Balanced daily carryover retry cap (mixed): 1 current retry and 0 fresh current transfers 1 slot to historical while both lanes stay capped at 1 retry', async () => {
    const db = await openInMemoryDb();
    const now = Date.UTC(2026, 11, 24, 17, 0, 0);
    db.prepare(
      `INSERT INTO hist_game_queue (event_id, discovered_season_year, discovered_season_type, scheduled_date_utc, schedule_status, state, attempts, last_http_status, last_error, next_retry_at, updated_at)
       VALUES
         ('94301', 2027, 2, '2026-12-10T00:00Z', 'STATUS_FINAL', 'error', 1, 503, 'prev', ?1, ?2),
         ('94302', 2027, 2, '2026-12-11T00:00Z', 'STATUS_FINAL', 'error', 1, 503, 'prev', ?1, ?2),
         ('94321', 2025, 2, '2025-01-01T00:00Z', 'STATUS_FINAL', 'error', 1, 503, 'prev', ?1, ?2),
         ('94322', 2025, 2, '2025-01-02T00:00Z', 'STATUS_FINAL', 'error', 1, 503, 'prev', ?1, ?2),
         ('94331', 2025, 2, '2025-01-10T00:00Z', 'STATUS_FINAL', 'pending', 0, NULL, NULL, 0, ?2),
         ('94332', 2025, 2, '2025-01-11T00:00Z', 'STATUS_FINAL', 'pending', 0, NULL, NULL, 0, ?2),
         ('94333', 2025, 2, '2025-01-12T00:00Z', 'STATUS_FINAL', 'pending', 0, NULL, NULL, 0, ?2),
         ('94334', 2025, 2, '2025-01-13T00:00Z', 'STATUS_FINAL', 'pending', 0, NULL, NULL, 0, ?2)`
    ).run(now - 5_000, now - 60_000);

    const d1 = new SqliteMockD1(db, () => now, (_l, _s, changes) => (changes > 0 ? 1 : 0));
    const fetchOrder: string[] = [];
    const res = await runHistoryImport(
      {
        mode: 'daily',
        accountId: 'acc',
        databaseId: ALLOWED_HISTORY_DB_ID,
        apiToken: 'tok',
        maxGames: 5,
        maxQueueAttempts: 5,
        dailyWriteCap: DEFAULT_DAILY_WRITE_CAP,
        pacingMs: 1000,
        dryRun: false,
      },
      {
        fetchImpl: makeBalancedFetch({
          fetchOrder,
          seasonYearForId: (e) => (e.startsWith('9430') ? 2027 : 2025),
          dateForId: (e) => (e.startsWith('9430') ? '2026-12-10T00:00Z' : '2025-01-10T00:00Z'),
        }),
        d1Client: d1,
        sleepImpl: async () => {},
        nowImpl: () => now,
        log: () => {},
      }
    );
    assert.equal(res.status, 'completed');
    assert.deepEqual(fetchOrder, ['94301', '94321', '94331', '94332', '94333']);
    assert.equal(new Set(fetchOrder).size, 5);
    assert.equal(res.daily!.allocation!.currentSelected, 1);
    assert.equal(res.daily!.allocation!.historicalSelected, 4);
    assert.equal(res.daily!.allocation!.currentRetriesSelected, 1);
    assert.equal(res.daily!.allocation!.historicalRetriesSelected, 1);
    assert.equal(res.daily!.allocation!.unusedTransferredToHistorical, 1);
    assert.equal(res.daily!.retries.imported, 2);
    assert.equal(res.daily!.historicalBackfill.imported, 3);
    assert.ok(!fetchOrder.includes('94302'));
    assert.ok(!fetchOrder.includes('94322'));
    assert.ok(!fetchOrder.includes('94334'));
    db.close();
  });

  console.log(`\nALL ${passed} HISTORY IMPORT OFFLINE TESTS PASSED`);
}

main().catch((err) => {
  console.error('TEST FAILED:', err);
  process.exit(1);
});
