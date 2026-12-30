/**
 * Stage 4.3.2 Offline Verification Suite:
 * Historical Collector Shared Daily Write-Ledger Integration
 * (Zero Double-Counting, Step L1b Transfer, Init-Write Gap Fix, Non-Latching Concurrent Sync)
 *
 * Uses in-memory node:sqlite with real migrations 0001–0003.
 * Zero external API calls, zero remote D1 access.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  ALLOWED_HISTORY_DB_ID,
  DailyBudgetTracker,
  SHARED_LEDGER_INIT_UPPER_BOUND,
  SHARED_LEDGER_OVERHEAD_UPPER_BOUND,
  SHARED_LEDGER_RECONCILE_UPPER_BOUND,
  SHARED_LEDGER_TRANSFER_UPPER_BOUND,
  SafetyError,
  USAGE_WRITE_UPPER_BOUND,
  runHistoryImport,
  utcDayString,
  type D1Client,
  type D1QueryMetrics,
  type SqlParam,
} from './history-import';
import {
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
  run(...params: unknown[]): { changes: number | bigint };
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

async function openDb(options?: { include0002?: boolean; include0003?: boolean }): Promise<NodeSqliteDatabase> {
  const mod = (await import('node:sqlite' as string)) as {
    DatabaseSync: new (dbPath: string) => NodeSqliteDatabase;
  };
  const db = new mod.DatabaseSync(':memory:');
  db.exec(MIGRATION_0001);
  if (options?.include0002 !== false) db.exec(MIGRATION_0002);
  if (options?.include0003 !== false) db.exec(MIGRATION_0003);
  return db;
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

function createDeferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

class SqliteCollectorD1 implements D1Client {
  trueRowsWritten = 0;
  readonly log: Array<{ label: string; sql: string; changes: number; rowsWritten: number }> = [];

  constructor(
    private readonly db: NodeSqliteDatabase,
    private readonly opts?: {
      onBeforeQuery?: (label: string, sql: string) => Promise<void> | void;
      onAfterQuery?: (label: string, sql: string) => Promise<void> | void;
      throwOnLabel?: (label: string) => Error | null;
      rowsWrittenOverride?: (label: string, sql: string, changes: number) => number;
    }
  ) {}

  async query(sql: string, params: SqlParam[], label: string): Promise<D1QueryMetrics> {
    if (this.opts?.onBeforeQuery) {
      await this.opts.onBeforeQuery(label, sql);
    }
    const injectedErr = this.opts?.throwOnLabel?.(label);
    if (injectedErr) throw injectedErr;

    const trimmed = sql.trim();
    const upper = trimmed.toUpperCase();
    const isRead = upper.startsWith('SELECT') || upper.startsWith('PRAGMA');
    const stmt = this.db.prepare(trimmed);

    if (isRead) {
      const results = stmt.all(...params) as Array<Record<string, unknown>>;
      this.log.push({ label, sql: trimmed, changes: 0, rowsWritten: 0 });
      if (this.opts?.onAfterQuery) await this.opts.onAfterQuery(label, trimmed);
      return { results, rowsWritten: 0, changes: 0 };
    }

    const res = stmt.run(...params);
    const changes = Number(res.changes ?? 0);
    const rowsWritten = this.opts?.rowsWrittenOverride
      ? this.opts.rowsWrittenOverride(label, trimmed, changes)
      : changes;
    this.trueRowsWritten += rowsWritten;
    this.log.push({ label, sql: trimmed, changes, rowsWritten });
    if (this.opts?.onAfterQuery) await this.opts.onAfterQuery(label, trimmed);
    return { results: [], rowsWritten, changes };
  }
}

interface InternalStmt extends WorkerD1PreparedStatement {
  __sql: string;
  __bindings: unknown[];
}

function createWorkerD1Adapter(
  db: NodeSqliteDatabase,
  opts?: {
    onBeforeBatch?: (sqls: string[]) => Promise<void> | void;
  }
): WorkerD1Database {
  const execStmt = (stmt: InternalStmt): WorkerD1Result => {
    const trimmed = stmt.__sql.trim();
    const upper = trimmed.toUpperCase();
    const isRead = upper.startsWith('SELECT') || upper.startsWith('PRAGMA');
    const prepared = db.prepare(trimmed);
    if (isRead) {
      const results = prepared.all(...stmt.__bindings);
      return { success: true, results, meta: { changes: 0, rows_written: 0, rows_read: results.length } };
    }
    const info = prepared.run(...stmt.__bindings);
    const changes = Number(info.changes ?? 0);
    return { success: true, results: [], meta: { changes, rows_written: changes, rows_read: 0 } };
  };

  return {
    prepare(sql: string): WorkerD1PreparedStatement {
      const stmt: InternalStmt = {
        __sql: sql,
        __bindings: [],
        bind(...values: unknown[]) {
          stmt.__bindings = values;
          return stmt;
        },
        async first<T = Record<string, unknown>>() {
          const res = execStmt(stmt);
          return (res.results?.[0] as T | undefined) ?? null;
        },
        async all<T = Record<string, unknown>>() {
          return execStmt(stmt) as WorkerD1Result<T>;
        },
        async run<T = Record<string, unknown>>() {
          return execStmt(stmt) as WorkerD1Result<T>;
        },
      };
      return stmt;
    },
    async batch<T = Record<string, unknown>>(
      statements: WorkerD1PreparedStatement[]
    ): Promise<WorkerD1Result<T>[]> {
      const internals = statements as InternalStmt[];
      if (opts?.onBeforeBatch) {
        await opts.onBeforeBatch(internals.map((s) => s.__sql));
      }
      db.exec('BEGIN IMMEDIATE');
      try {
        const out = internals.map((s) => execStmt(s) as WorkerD1Result<T>);
        db.exec('COMMIT');
        return out;
      } catch (err) {
        db.exec('ROLLBACK');
        throw err;
      }
    },
  };
}

function getLedgerRow(db: NodeSqliteDatabase, dayUtc: string) {
  return db
    .prepare(
      `SELECT day_utc, mlab_rows_reserved, mlab_rows_actual,
              collector_rows_reserved, collector_rows_actual, total_rows_committed
       FROM mlab_daily_write_ledger WHERE day_utc = ?1`
    )
    .all(dayUtc)[0] as
    | {
        day_utc: string;
        mlab_rows_reserved: number;
        mlab_rows_actual: number;
        collector_rows_reserved: number;
        collector_rows_actual: number;
        total_rows_committed: number;
      }
    | undefined;
}

function getHistUsageRow(db: NodeSqliteDatabase, dayUtc: string) {
  return db
    .prepare(
      `SELECT day_utc, rows_written_actual, games_imported
       FROM hist_daily_usage WHERE day_utc = ?1`
    )
    .all(dayUtc)[0] as
    | { day_utc: string; rows_written_actual: number; games_imported: number }
    | undefined;
}

function computeCombinedUsed(db: NodeSqliteDatabase, dayUtc: string): number {
  const hist = getHistUsageRow(db, dayUtc)?.rows_written_actual ?? 0;
  const ledger = getLedgerRow(db, dayUtc);
  if (!ledger) return hist;
  return (
    ledger.mlab_rows_reserved +
    ledger.collector_rows_reserved +
    Math.max(ledger.collector_rows_actual, hist)
  );
}

function makeWorkerEnv(cap: number): WorkerEnv {
  return {
    HISTORY_DAILY_WRITE_CAP: String(cap),
  } as WorkerEnv;
}

async function runTests() {
  let passed = 0;
  const total = 14;
  async function test(name: string, fn: () => Promise<void>) {
    await fn();
    passed++;
    console.log(`PASS [${passed}/${total}]: ${name}`);
  }

  // 1. Normal import succeeds with zero double counting
  await test('Collector reservation succeeds and import succeeds without double counting', async () => {
    const db = await openDb();
    const now = Date.parse('2026-12-30T12:00:00.000Z');
    const dayUtc = utcDayString(now);
    const d1 = new SqliteCollectorD1(db);

    const fetchImpl = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/teams?limit=50')) {
        return new Response(
          JSON.stringify({ sports: [{ leagues: [{ teams: [{ team: { id: '2', abbreviation: 'BOS' } }] }] }] }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (url.includes('seasontype=2')) {
        return new Response(
          JSON.stringify({
            requestedSeason: { year: 2027, type: 2 },
            events: [
              {
                id: '991001',
                date: '2026-12-20T00:00Z',
                season: { year: 2027, type: 2 },
                competitions: [{ status: { type: { name: 'STATUS_FINAL' } } }],
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      return new Response(JSON.stringify({ requestedSeason: null, events: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }) as typeof fetch;

    const summary = await runHistoryImport(
      {
        mode: 'discover',
        accountId: 'acc',
        databaseId: ALLOWED_HISTORY_DB_ID,
        apiToken: 'tok',
        seasonYear: 2027,
        maxGames: 5,
        dailyWriteCap: 500,
        pacingMs: 1000,
        dryRun: false,
      },
      { fetchImpl, d1Client: d1, sleepImpl: async () => {}, nowImpl: () => now, log: () => {} }
    );

    assert.equal(summary.status, 'completed');
    assert.equal(summary.discovery?.eventsQueued, 1);

    const hist = getHistUsageRow(db, dayUtc);
    const ledger = getLedgerRow(db, dayUtc);
    assert.ok(hist && hist.rows_written_actual > 0);
    assert.ok(ledger);
    assert.equal(ledger.mlab_rows_reserved, 0);
    assert.equal(ledger.collector_rows_reserved, 0);
    assert.equal(ledger.collector_rows_actual, hist.rows_written_actual);
    assert.equal(ledger.total_rows_committed, hist.rows_written_actual);
    assert.equal(
      hist.rows_written_actual,
      summary.totalRowsWrittenActual + summary.writeAccounting.finalUsageCarryBuffer
    );
    db.close();
  });

  // 2. Worked numerical stage-by-stage verification (L0 -> L1 -> A -> L1b -> B -> C -> L2)
  await test('Worked numerical example verifies exact combined usage at every step (no overlap, no undercounting)', async () => {
    const db = await openDb();
    const now = Date.parse('2026-12-30T12:30:00.000Z');
    const dayUtc = utcDayString(now);

    const snapshots: Array<{
      stage: string;
      hist: number;
      collAct: number;
      collRes: number;
      storedTotal: number;
      combined: number;
      physical: number;
    }> = [];

    const d1 = new SqliteCollectorD1(db, {
      onAfterQuery: (label) => {
        if (!label.startsWith('worked_')) return;
        const stage = label.replace('worked_', '');
        const hist = getHistUsageRow(db, dayUtc)?.rows_written_actual ?? 0;
        const l = getLedgerRow(db, dayUtc);
        snapshots.push({
          stage,
          hist,
          collAct: l?.collector_rows_actual ?? 0,
          collRes: l?.collector_rows_reserved ?? 0,
          storedTotal: l?.total_rows_committed ?? 0,
          combined: computeCombinedUsed(db, dayUtc),
          physical: d1.trueRowsWritten,
        });
      },
    });
    const tracker = new DailyBudgetTracker(d1, 500, () => now);

    // upperBound=150, actual=60, overhead=8 -> unitReserve = 162, preDelta = 158
    const res = await tracker.executeBudgetedUnit({
      upperBound: 150,
      label: 'worked',
      runUnit: async () => {
        // Simulate 60 actual writes inside Step B
        d1.trueRowsWritten += 60;
        return { actualBatchWrites: 60, value: 'ok' };
      },
    });
    assert.equal(res.ok, true);

    const byStage = new Map(snapshots.map((s) => [s.stage, s]));

    // L0: init writes 1 row, seeds collector_rows_actual = SHARED_LEDGER_INIT_UPPER_BOUND (2) -> NO undercounting
    const l0 = byStage.get('shared_ledger_init')!;
    assert.equal(l0.collAct, SHARED_LEDGER_INIT_UPPER_BOUND);
    assert.equal(l0.collRes, 0);
    assert.equal(l0.combined, 2);
    assert.ok(l0.combined >= l0.physical);

    // L1: atomic reserve holds full unitReserve = 162
    const l1 = byStage.get('shared_ledger_reserve')!;
    assert.equal(l1.collRes, 162);
    assert.equal(l1.combined, 164); // 162 reserve + 2 init seed until Step A

    // L1b: IMMEDIATELY after Step A, collector_rows_reserved drops to residualReserve = 1 (preRes.rowsWritten)
    // NO 158+162 double counting during Step B!
    const l1b = byStage.get('shared_ledger_transfer')!;
    assert.equal(l1b.hist, 158);
    assert.equal(l1b.collAct, 158);
    assert.equal(l1b.collRes, 1);
    assert.equal(l1b.storedTotal, 159);
    assert.equal(l1b.combined, 159); // vs 316 previously!

    // C: hist_daily_usage reconciled to 69 (158 - 89); collAct still holds L1b snapshot (158)
    // and residualReserve = 1 until Step L2 (1 round-trip later) lowers collAct to 69 and collRes to 0.
    const c = byStage.get('reconcile')!;
    assert.equal(c.hist, 69);
    assert.equal(c.collAct, 158);
    assert.equal(c.collRes, 1);
    assert.equal(c.combined, 159); // never exceeds unit reserve (162), drops to 69 in Step L2!

    // L2: residualReserve released to 0, collector_rows_actual = hist = 69 (66 physical + 3 carry)
    const l2 = byStage.get('shared_ledger_reconcile')!;
    assert.equal(l2.hist, 69);
    assert.equal(l2.collAct, 69);
    assert.equal(l2.collRes, 0);
    assert.equal(l2.storedTotal, 69);
    assert.equal(l2.combined, 69);
    assert.equal(tracker.totalActualRowsWritten, 66);
    assert.equal(tracker.usageCarryBuffer, 3);
    assert.equal(l2.hist, tracker.totalActualRowsWritten + tracker.usageCarryBuffer);

    // Every single snapshot must satisfy combined >= physical (zero undercounting anywhere)
    for (const s of snapshots) {
      assert.ok(s.combined >= s.physical, `Stage ${s.stage}: combined (${s.combined}) < physical (${s.physical})`);
    }
    db.close();
  });

  // 3. Multi-unit sequential run (Unit 1 -> Unit 2) verifies carry buffer accuracy with zero drift
  await test('Sequential units track pendingLedgerDelta (transfer + reconcile) with zero accounting drift', async () => {
    const db = await openDb();
    const now = Date.parse('2026-12-30T12:45:00.000Z');
    const dayUtc = utcDayString(now);
    const d1 = new SqliteCollectorD1(db);
    const tracker = new DailyBudgetTracker(d1, 1000, () => now);

    const u1 = await tracker.executeBudgetedUnit({
      upperBound: 150,
      label: 'u1',
      runUnit: async () => {
        d1.trueRowsWritten += 60;
        return { actualBatchWrites: 60, value: 1 };
      },
    });
    const u2 = await tracker.executeBudgetedUnit({
      upperBound: 150,
      label: 'u2',
      runUnit: async () => {
        d1.trueRowsWritten += 60;
        return { actualBatchWrites: 60, value: 2 };
      },
    });
    assert.equal(u1.ok && u2.ok, true);

    const hist = getHistUsageRow(db, dayUtc)!;
    const ledger = getLedgerRow(db, dayUtc)!;
    // Unit 1 physical: 66 (L0=1,L1=1,A=1,L1b=1,B=60,C=1,L2=1)
    // Unit 2 physical: 65 (L0=0,L1=1,A=1,L1b=1,B=60,C=1,L2=1)
    // Total physical = 131, carryBuffer = 3 (pendingDelta=-1, transferDelta=-1, lreconDelta=-1)
    assert.equal(tracker.totalActualRowsWritten, 131);
    assert.equal(tracker.usageCarryBuffer, 3);
    assert.equal(hist.rows_written_actual, 134);
    assert.equal(ledger.collector_rows_actual, 134);
    assert.equal(ledger.collector_rows_reserved, 0);
    assert.equal(ledger.total_rows_committed, 134);
    db.close();
  });

  // 4. Reservation rejected when Model Lab consumes combined budget cap
  await test('Reservation rejected when Model Lab consumes combined budget cap', async () => {
    const db = await openDb();
    const now = Date.parse('2026-12-30T13:00:00.000Z');
    const dayUtc = utcDayString(now);
    const cap = 100;
    const workerDb = createWorkerD1Adapter(db);
    const d1 = new SqliteCollectorD1(db);

    const mlabRes = await reserveModelLabWriteBudget(workerDb, makeWorkerEnv(cap), 80, { nowMs: now });
    assert.equal(mlabRes.ok, true);

    let espnCalls = 0;
    const fetchImpl = (async () => {
      espnCalls++;
      throw new Error('ESPN must not be called when combined budget is exhausted');
    }) as typeof fetch;

    const summary = await runHistoryImport(
      {
        mode: 'discover',
        accountId: 'acc',
        databaseId: ALLOWED_HISTORY_DB_ID,
        apiToken: 'tok',
        seasonYear: 2027,
        maxGames: 5,
        dailyWriteCap: cap,
        pacingMs: 1000,
        dryRun: false,
      },
      { fetchImpl, d1Client: d1, sleepImpl: async () => {}, nowImpl: () => now, log: () => {} }
    );

    assert.equal(summary.status, 'paused_quota');
    assert.ok(summary.warnings.includes('insufficient_budget_for_discovery'));
    assert.equal(espnCalls, 0);
    assert.equal(d1.trueRowsWritten, 0);
    assert.equal(db.prepare('SELECT COUNT(*) AS c FROM hist_collection_runs').all()[0].c, 0);

    const ledger = getLedgerRow(db, dayUtc);
    assert.equal(ledger?.mlab_rows_reserved, 83);
    assert.equal(ledger?.collector_rows_reserved, 0);
    assert.equal(ledger?.total_rows_committed, 83);
    db.close();
  });

  // 5. Init write gap fix: L0 write is accounted for even when L1 fails or loses a concurrent race
  await test('Init write (Step L0) is accounted for even if Step L1 fails or loses a concurrent race', async () => {
    const db = await openDb();
    const now = Date.parse('2026-12-30T14:00:00.000Z');
    const dayUtc = utcDayString(now);

    const d1 = new SqliteCollectorD1(db, {
      throwOnLabel: (label) =>
        label === 'init_gap_shared_ledger_reserve'
          ? new Error('Simulated Step L1 transport error')
          : null,
    });
    const tracker = new DailyBudgetTracker(d1, 200, () => now);
    let runUnitCalled = false;
    await assert.rejects(
      () =>
        tracker.executeBudgetedUnit({
          upperBound: 10,
          label: 'init_gap',
          runUnit: async () => {
            runUnitCalled = true;
            return { actualBatchWrites: 1, value: 'never' };
          },
        }),
      /Simulated Step L1 transport error/
    );

    assert.equal(runUnitCalled, false);
    assert.equal(db.prepare('SELECT COUNT(*) AS c FROM hist_collection_runs').all()[0].c, 0);
    assert.equal(getHistUsageRow(db, dayUtc), undefined);
    const ledger = getLedgerRow(db, dayUtc)!;
    assert.equal(ledger.collector_rows_reserved, 0);
    assert.equal(ledger.collector_rows_actual, SHARED_LEDGER_INIT_UPPER_BOUND);
    assert.equal(ledger.total_rows_committed, SHARED_LEDGER_INIT_UPPER_BOUND);
    assert.ok(ledger.total_rows_committed >= d1.trueRowsWritten);
    db.close();
  });

  // 6. Failure immediately after Step A pre-debit (before Step L1b transfer)
  await test('Failure immediately after Step A (before Step L1b) fails closed without refund', async () => {
    const db = await openDb();
    const now = Date.parse('2026-12-30T14:30:00.000Z');
    const dayUtc = utcDayString(now);

    const d1 = new SqliteCollectorD1(db, {
      throwOnLabel: (label) =>
        label === 'l1b_fail_shared_ledger_transfer'
          ? new Error('Simulated Step L1b transfer error')
          : null,
    });
    const tracker = new DailyBudgetTracker(d1, 500, () => now);
    const upperBound = 20;
    const expectedReserve = upperBound + USAGE_WRITE_UPPER_BOUND * 2 + SHARED_LEDGER_OVERHEAD_UPPER_BOUND;

    await assert.rejects(
      () =>
        tracker.executeBudgetedUnit({
          upperBound,
          label: 'l1b_fail',
          runUnit: async () => ({ actualBatchWrites: 1, value: 'never' }),
        }),
      /Simulated Step L1b transfer error/
    );

    const hist = getHistUsageRow(db, dayUtc)!;
    const ledger = getLedgerRow(db, dayUtc)!;
    assert.ok(hist.rows_written_actual >= upperBound);
    // Single-statement D1 failure window: reserve remains held conservatively (no unsafe refund)
    assert.equal(ledger.collector_rows_reserved, expectedReserve);
    assert.ok(computeCombinedUsed(db, dayUtc) >= expectedReserve);
    db.close();
  });

  // 7. Failure during actual writes (Step B) — NO full-unit double counting!
  await test('Failure during Step B keeps pre-debit + tiny residualReserve (no full-unit double count)', async () => {
    const db = await openDb();
    const now = Date.parse('2026-12-30T15:00:00.000Z');
    const dayUtc = utcDayString(now);
    const d1 = new SqliteCollectorD1(db);
    const tracker = new DailyBudgetTracker(d1, 500, () => now);

    const upperBound = 150;
    // preDelta = 150 + 2(recon) + 1(L0) + 1(L1) + 2(L1b) + 2(L2) = 158
    // residualReserve = preRes.rowsWritten = 1
    // Combined held = 159 (vs 316 before Stage 4.3.2!)
    await assert.rejects(
      () =>
        tracker.executeBudgetedUnit({
          upperBound,
          label: 'partial_game_write',
          runUnit: async () => {
            await d1.query(
              `INSERT INTO hist_teams (team_id, abbr, display_name, slug, updated_at) VALUES (?1, ?2, ?3, ?4, ?5)`,
              ['99', 'TST', 'Test Team', 'test-team', now],
              'partial_team_insert'
            );
            throw new Error('Ambiguous D1 timeout after partial write');
          },
        }),
      /Ambiguous D1 timeout after partial write/
    );

    const hist = getHistUsageRow(db, dayUtc)!;
    const ledger = getLedgerRow(db, dayUtc)!;
    assert.equal(hist.rows_written_actual, 158);
    assert.equal(ledger.collector_rows_reserved, 1);
    assert.equal(ledger.collector_rows_actual, 158);
    assert.equal(ledger.total_rows_committed, 159);
    assert.equal(computeCombinedUsed(db, dayUtc), 159);
    db.close();
  });

  // 8. Failure after Step C reconciliation and before Step L2 (Step L2 fails)
  await test('Step L2 failure holds only residualReserve (1), not full unit reserve', async () => {
    const db = await openDb();
    const now = Date.parse('2026-12-30T16:00:00.000Z');
    const dayUtc = utcDayString(now);

    const d1 = new SqliteCollectorD1(db, {
      throwOnLabel: (label) =>
        label === 'unit_recon_fail_shared_ledger_reconcile'
          ? new Error('Simulated Step L2 ledger reconciliation failure')
          : null,
    });
    const tracker = new DailyBudgetTracker(d1, 500, () => now);

    await assert.rejects(
      () =>
        tracker.executeBudgetedUnit({
          upperBound: 150,
          label: 'unit_recon_fail',
          runUnit: async () => {
            d1.trueRowsWritten += 60;
            return { actualBatchWrites: 60, value: true };
          },
        }),
      /Simulated Step L2 ledger reconciliation failure/
    );

    const ledger = getLedgerRow(db, dayUtc)!;
    const hist = getHistUsageRow(db, dayUtc)!;
    assert.equal(hist.rows_written_actual, 69);
    assert.equal(ledger.collector_rows_reserved, 1);
    // Notice Step L1b stored 158; combined stays conservatively >= 69 + 1 = 70 until next sync
    assert.ok(computeCombinedUsed(db, dayUtc) >= hist.rows_written_actual + 1);
    db.close();
  });

  // 9. Concurrent overlapping collectors: A pre-debits -> B pre-debits -> A reconciles -> B reconciles
  await test('Overlapping concurrent collectors do NOT latch temporary pre-debit high-water mark', async () => {
    const db = await openDb();
    const now = Date.parse('2026-12-30T16:30:00.000Z');
    const dayUtc = utcDayString(now);

    const aPreDebited = createDeferred();
    const bPreDebited = createDeferred();
    const aReconciled = createDeferred();

    const d1A = new SqliteCollectorD1(db, {
      onAfterQuery: async (label) => {
        if (label === 'colA_shared_ledger_transfer') {
          aPreDebited.resolve();
          await bPreDebited.promise;
        }
        if (label === 'colA_shared_ledger_reconcile') {
          aReconciled.resolve();
        }
      },
    });
    const d1B = new SqliteCollectorD1(db, {
      onBeforeQuery: async (label) => {
        if (label === 'colB_shared_ledger_init') {
          await aPreDebited.promise;
        }
        if (label === 'colB_reconcile') {
          await aReconciled.promise;
        }
      },
      onAfterQuery: async (label) => {
        if (label === 'colB_shared_ledger_transfer') {
          bPreDebited.resolve();
        }
      },
    });

    const trackerA = new DailyBudgetTracker(d1A, 500, () => now);
    const trackerB = new DailyBudgetTracker(d1B, 500, () => now);

    const [resA, resB] = await Promise.all([
      trackerA.executeBudgetedUnit({
        upperBound: 100,
        label: 'colA',
        runUnit: async () => {
          d1A.trueRowsWritten += 40;
          return { actualBatchWrites: 40, value: 'A' };
        },
      }),
      trackerB.executeBudgetedUnit({
        upperBound: 100,
        label: 'colB',
        runUnit: async () => {
          d1B.trueRowsWritten += 40;
          return { actualBatchWrites: 40, value: 'B' };
        },
      }),
    ]);

    assert.equal(resA.ok && resB.ok, true);
    const hist = getHistUsageRow(db, dayUtc)!;
    const ledger = getLedgerRow(db, dayUtc)!;

    // A physical: L0(1)+L1(1)+A(1)+L1b(1)+B(40)+C(1)+L2(1) = 46
    // B physical: L0(0)+L1(1)+A(1)+L1b(1)+B(40)+C(1)+L2(1) = 45
    // Total physical = 91; carryBuffer = 3 (A) + 3 (B) = 6 -> exact 97!
    assert.equal(trackerA.totalActualRowsWritten + trackerB.totalActualRowsWritten, 91);
    assert.equal(hist.rows_written_actual, 97);
    assert.equal(ledger.collector_rows_reserved, 0);
    // MUST equal 97 — NOT latched at Collector A's Step L2 snapshot (156)!
    assert.equal(ledger.collector_rows_actual, 97);
    assert.equal(ledger.total_rows_committed, 97);
    assert.equal(computeCombinedUsed(db, dayUtc), 97);
    db.close();
  });

  // 10. Collector resumes after interrupted run
  await test('Collector resumes after interrupted run while respecting held reservation and prior usage', async () => {
    const db = await openDb();
    const now = Date.parse('2026-12-30T17:00:00.000Z');
    const dayUtc = utcDayString(now);

    db.prepare(
      `INSERT INTO hist_daily_usage (day_utc, rows_written_actual, games_imported, updated_at)
       VALUES (?1, 100, 1, ?2)`
    ).run(dayUtc, now - 60_000);
    db.prepare(
      `INSERT INTO mlab_daily_write_ledger (
         day_utc, mlab_rows_reserved, mlab_rows_actual,
         collector_rows_reserved, collector_rows_actual,
         total_rows_committed, updated_at
       ) VALUES (?1, 20, 20, 40, 100, 160, ?2)`
    ).run(dayUtc, now - 60_000);

    const cap = 200; // 160 committed -> 40 headroom left
    const d1 = new SqliteCollectorD1(db);
    const tracker = new DailyBudgetTracker(d1, cap, () => now);

    assert.equal(await tracker.hasHeadroom(41), false);
    assert.equal(await tracker.hasHeadroom(40), true);

    const okRes = await tracker.executeBudgetedUnit({
      upperBound: 10, // reserve = 10 + 4 + 8 = 22 <= 40
      label: 'resume_unit',
      runUnit: async () => {
        d1.trueRowsWritten += 4;
        return { actualBatchWrites: 4, value: 'ok' };
      },
    });
    assert.equal(okRes.ok, true);

    const ledger = getLedgerRow(db, dayUtc)!;
    const hist = getHistUsageRow(db, dayUtc)!;
    assert.equal(ledger.collector_rows_reserved, 40);
    assert.equal(ledger.collector_rows_actual, hist.rows_written_actual);
    assert.ok(ledger.total_rows_committed <= cap);
    db.close();
  });

  // 11. UTC midnight rollover between reservation, transfer, and reconciliation
  await test('UTC midnight rollover hits exact original batchDay for Step A, L1b, C, and L2', async () => {
    const db = await openDb();
    let clockMs = Date.parse('2026-12-30T23:59:59.000Z');
    const day1 = '2026-12-30';
    const day2 = '2026-12-31';

    const d1 = new SqliteCollectorD1(db);
    const tracker = new DailyBudgetTracker(d1, 500, () => clockMs);

    const res = await tracker.executeBudgetedUnit({
      upperBound: 15,
      label: 'midnight_unit',
      runUnit: async () => {
        clockMs = Date.parse('2026-12-31T00:00:05.000Z');
        d1.trueRowsWritten += 5;
        return { actualBatchWrites: 5, value: 'crossed' };
      },
    });
    assert.equal(res.ok, true);

    const ledgerDay1 = getLedgerRow(db, day1)!;
    const histDay1 = getHistUsageRow(db, day1)!;
    assert.equal(ledgerDay1.collector_rows_reserved, 0);
    assert.equal(ledgerDay1.collector_rows_actual, histDay1.rows_written_actual);
    assert.equal(getLedgerRow(db, day2), undefined);
    assert.equal(getHistUsageRow(db, day2), undefined);
    db.close();
  });

  // 12. Simultaneous Model Lab and collector reservations cannot exceed combined cap
  await test('Simultaneous Model Lab and collector reservations cannot exceed combined cap', async () => {
    const db = await openDb();
    const now = Date.parse('2026-12-30T18:00:00.000Z');
    const dayUtc = utcDayString(now);

    // Model Lab reserve = 15 + 3 = 18; collector reserve = 10 + 4 + 8 = 22
    // Cap = 25 -> only one fits (and Step L0's seeded 2 is respected!)
    const cap = 25;
    const barrier = createBarrier(2);

    const workerDb = createWorkerD1Adapter(db, {
      onBeforeBatch: async () => {
        await barrier();
      },
    });
    const d1 = new SqliteCollectorD1(db, {
      onBeforeQuery: async (label) => {
        if (label.endsWith('_shared_ledger_reserve')) {
          await barrier();
        }
      },
    });
    const tracker = new DailyBudgetTracker(d1, cap, () => now);

    const [mlabOutcome, collectorOutcome] = await Promise.all([
      reserveModelLabWriteBudget(workerDb, makeWorkerEnv(cap), 15, { nowMs: now }),
      tracker.executeBudgetedUnit({
        upperBound: 10,
        label: 'race_collector',
        runUnit: async () => ({ actualBatchWrites: 3, value: 'won' }),
      }),
    ]);

    const winners = (mlabOutcome.ok ? 1 : 0) + (collectorOutcome.ok ? 1 : 0);
    assert.equal(winners, 1);

    if (mlabOutcome.ok) {
      await reconcileModelLabWriteBudget(
        workerDb,
        mlabOutcome.reservation,
        { kind: 'committed', actualPayloadWrites: 10 },
        now
      );
    }

    const ledger = getLedgerRow(db, dayUtc)!;
    assert.ok(ledger.total_rows_committed <= cap);
    assert.ok(computeCombinedUsed(db, dayUtc) <= cap);
    db.close();
  });

  // 13. Multiple concurrent collector processes serialize reservations within cap
  await test('Multiple concurrent collector processes serialize reservations within cap', async () => {
    const db = await openDb();
    const now = Date.parse('2026-12-30T19:00:00.000Z');
    const dayUtc = utcDayString(now);

    // Each collector unit reserves 10 + 4 + 8 = 22.
    // Cap = 50 -> at most 2 fit (44 <= 50, 66 > 50).
    const cap = 50;
    const barrier = createBarrier(4);

    const trackers = Array.from({ length: 4 }, () => {
      const client = new SqliteCollectorD1(db, {
        onBeforeQuery: async (label) => {
          if (label.endsWith('_shared_ledger_reserve')) {
            await barrier();
          }
        },
      });
      return new DailyBudgetTracker(client, cap, () => now);
    });

    const results = await Promise.all(
      trackers.map((t, idx) =>
        t.executeBudgetedUnit({
          upperBound: 10,
          label: `proc_${idx}`,
          runUnit: async () => ({ actualBatchWrites: 5, value: idx }),
        })
      )
    );

    const succeeded = results.filter((r) => r.ok).length;
    const quotaRejected = results.filter((r) => !r.ok && r.reason === 'quota').length;
    assert.equal(succeeded, 2);
    assert.equal(quotaRejected, 2);

    const ledger = getLedgerRow(db, dayUtc)!;
    const hist = getHistUsageRow(db, dayUtc)!;
    assert.equal(ledger.collector_rows_reserved, 0);
    assert.equal(ledger.collector_rows_actual, hist.rows_written_actual);
    assert.ok(ledger.total_rows_committed <= cap);
    assert.equal(computeCombinedUsed(db, dayUtc), hist.rows_written_actual);
    db.close();
  });

  // 14. Missing migration 0003 fails closed with clear SafetyError
  await test('Missing migration 0003 fails closed with clear SafetyError and zero writes', async () => {
    const db = await openDb({ include0002: false, include0003: false });
    const now = Date.parse('2026-12-30T20:00:00.000Z');
    const d1 = new SqliteCollectorD1(db);

    let espnCalls = 0;
    const fetchImpl = (async () => {
      espnCalls++;
      throw new Error('ESPN must not be called when migration 0003 is missing');
    }) as typeof fetch;

    await assert.rejects(
      () =>
        runHistoryImport(
          {
            mode: 'discover',
            accountId: 'acc',
            databaseId: ALLOWED_HISTORY_DB_ID,
            apiToken: 'tok',
            seasonYear: 2027,
            maxGames: 5,
            dailyWriteCap: 500,
            pacingMs: 1000,
            dryRun: false,
          },
          { fetchImpl, d1Client: d1, sleepImpl: async () => {}, nowImpl: () => now, log: () => {} }
        ),
      (err: unknown) => {
        assert.ok(err instanceof SafetyError);
        assert.match(err.message, /mlab_daily_write_ledger/);
        assert.match(err.message, /0003_model_lab_write_safety\.sql/);
        return true;
      }
    );

    assert.equal(espnCalls, 0);
    assert.equal(d1.trueRowsWritten, 0);
    assert.equal(db.prepare('SELECT COUNT(*) AS c FROM hist_collection_runs').all()[0].c, 0);
    db.close();
  });

  console.log(`\nALL ${passed}/${total} STAGE 4.3.2 SHARED LEDGER TESTS PASSED`);
}

runTests().catch((err) => {
  console.error('STAGE 4.3.2 TEST FAILED:', err);
  process.exit(1);
});
