import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  ALLOWED_HISTORY_DB_ID,
  BLOCKED_LIVE_DB_ID,
  CURATED_TEST_SAMPLE_EVENT_IDS,
  PER_GAME_UPPER_BOUND,
  TEST_SAMPLE_MAX_GAMES,
  TEST_SAMPLE_MAX_WRITE_CAP,
  USAGE_WRITE_UPPER_BOUND,
  MeteringError,
  SafetyError,
  buildDailyUsagePreDebitSql,
  buildDailyUsageReconcileSql,
  createCloudflareD1HttpClient,
  deduplicatePlayerRows,
  extractVerifiedD1Metrics,
  fetchEspnSummaryWithRetry,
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
          !l.label.endsWith('_reconcile')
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
    const cap = 200; // allows run_start + 2 reconciled games, blocks game 3 before exceeding cap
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

    const finishPreDebitIdx = d1A.sqlLog.findIndex((l) => l.label === 'collection_run_finish_pre_debit');
    assert.ok(finishPreDebitIdx > 0, 'Expected collection_run_finish_pre_debit write');
    const writesBeforeFinish = d1A.sqlLog
      .slice(0, finishPreDebitIdx)
      .reduce((sum, l) => sum + l.rowsWritten, 0);
    const finishUnitWrites = d1A.sqlLog
      .slice(finishPreDebitIdx)
      .reduce((sum, l) => sum + l.rowsWritten, 0);

    const runRowA = dbA.prepare('SELECT status, rows_written_actual FROM hist_collection_runs').all()[0];
    const usageRowA = dbA.prepare('SELECT rows_written_actual FROM hist_daily_usage').all()[0];

    assert.equal(runRowA.status, 'completed');
    assert.equal(finishUnitWrites, 3, 'Expected pre_debit(1) + finish UPDATE(1) + reconcile(1)');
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
    assert.equal(summaryA.writeAccounting.finalUsageCarryBuffer, USAGE_WRITE_UPPER_BOUND - 1);
    assert.equal(
      Number(usageRowA.rows_written_actual),
      summaryA.totalRowsWrittenActual + summaryA.writeAccounting.finalUsageCarryBuffer
    );
    dbA.close();

    // Case B: When reconcile consumes full USAGE_WRITE_UPPER_BOUND (2 writes), carry buffer is 0
    // and hist_daily_usage.rows_written_actual equals totalRowsWrittenActual exactly.
    const dbB = await openInMemoryDb();
    const d1B = new SqliteMockD1(dbB, () => now, (label) =>
      label.endsWith('_reconcile') ? USAGE_WRITE_UPPER_BOUND : 1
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
    assert.equal(summaryB.writeAccounting.collectionRunFinishRowsWritten, 4); // pre(1) + update(1) + reconcile(2)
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
    const failPreDebitIdx = d1D.sqlLog.findIndex((l) => l.label === 'collection_run_finish_failed_pre_debit');
    assert.ok(failPreDebitIdx > 0, 'Expected collection_run_finish_failed_pre_debit write');
    const writesBeforeFailFinish = d1D.sqlLog
      .slice(0, failPreDebitIdx)
      .reduce((sum, l) => sum + l.rowsWritten, 0);
    const runRowD = dbD.prepare('SELECT status, rows_written_actual FROM hist_collection_runs').all()[0];
    assert.equal(runRowD.status, 'failed');
    assert.equal(Number(runRowD.rows_written_actual), writesBeforeFailFinish);
    dbD.close();
  });

  console.log(`\nALL ${passed} HISTORY IMPORT OFFLINE TESTS PASSED`);
}

main().catch((err) => {
  console.error('TEST FAILED:', err);
  process.exit(1);
});
