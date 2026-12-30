/**
 * Stage 4.5 Offline Verification Suite:
 * Migration Tracking, SHA-256 Checksum Validation, 0003 Protection & Schema Consistency
 *
 * Strictly offline using in-memory node:sqlite. Zero remote D1 access, zero external APIs.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  ALLOWED_HISTORY_DB_ID,
  BLOCKED_LIVE_DB_ID,
  type D1Client,
  type D1QueryMetrics,
  type SqlParam,
} from './history-import';
import {
  HISTORY_MIGRATION_SPECS,
  MIGRATION_CONFIRM_PHRASE,
  MigrationSafetyError,
  loadMigrationFile,
  recordVerifiedBaseline,
  runHistoryMigration,
  splitSqlStatements,
  verifyHistorySchemaAndMigrations,
} from './history-migrate';

interface NodeSqliteStatement {
  all(...params: unknown[]): Array<Record<string, unknown>>;
  run(...params: unknown[]): { changes: number | bigint };
}

interface NodeSqliteDatabase {
  exec(sql: string): void;
  prepare(sql: string): NodeSqliteStatement;
  close(): void;
}

class SqliteMigrationD1 implements D1Client {
  writeCalls = 0;
  readonly log: Array<{ label: string; sql: string; isWrite: boolean }> = [];

  constructor(
    private readonly db: NodeSqliteDatabase,
    private readonly opts?: {
      throwOnLabel?: (label: string) => Error | null;
    }
  ) {}

  async query(sql: string, params: SqlParam[] = [], label = 'q'): Promise<D1QueryMetrics> {
    const err = this.opts?.throwOnLabel?.(label);
    if (err) throw err;

    const trimmed = sql.trim();
    const upper = trimmed.toUpperCase();
    const isRead = upper.startsWith('SELECT') || upper.startsWith('PRAGMA');
    this.log.push({ label, sql: trimmed, isWrite: !isRead });

    if (isRead) {
      const results = this.db.prepare(trimmed).all(...params);
      return { results, rowsWritten: 0, changes: 0 };
    }

    this.writeCalls++;
    const res = this.db.prepare(trimmed).run(...params);
    const changes = Number(res.changes ?? 0);
    return { results: [], rowsWritten: changes, changes };
  }
}

async function openEmptyDb(): Promise<NodeSqliteDatabase> {
  const mod = (await import('node:sqlite' as string)) as {
    DatabaseSync: new (dbPath: string) => NodeSqliteDatabase;
  };
  return new mod.DatabaseSync(':memory:');
}

async function applyFileRaw(db: NodeSqliteDatabase, name: string): Promise<void> {
  const loaded = loadMigrationFile(name);
  db.exec(loaded.sql);
}

async function runTests() {
  let passed = 0;
  const total = 20;
  async function test(name: string, fn: () => Promise<void>) {
    await fn();
    passed++;
    console.log(`PASS [${passed}/${total}]: ${name}`);
  }

  const nowMs = Date.parse('2026-12-30T21:00:00.000Z');

  // 1. Statement splitter handles real 0001, 0002 (with triggers), and 0003 cleanly
  await test('splitSqlStatements preserves trigger BEGIN...END bodies and exact statement counts', async () => {
    const s1 = splitSqlStatements(loadMigrationFile('0001_initial_schema.sql').sql);
    const s2 = splitSqlStatements(loadMigrationFile('0002_model_lab_experiments.sql').sql);
    const s3 = splitSqlStatements(loadMigrationFile('0003_model_lab_write_safety.sql').sql);
    assert.equal(s1.length, 12, '0001: 8 tables + 4 indexes');
    assert.equal(s2.length, 12, '0002: 3 tables + 2 indexes + 7 triggers');
    assert.equal(s3.length, 6, '0003: 1 table + 3 ALTER TABLE + 1 index + 1 trigger');
    assert.ok(s2.filter((s) => /CREATE\s+TRIGGER/i.test(s)).length === 7);
    assert.ok(s3.filter((s) => /CREATE\s+TRIGGER/i.test(s)).length === 1);
  });

  // 2. Fresh database with no migrations
  await test('Fresh empty database reports 0001 pending and 0002/0003 missing_prerequisite', async () => {
    const db = await openEmptyDb();
    const d1 = new SqliteMigrationD1(db);
    const report = await verifyHistorySchemaAndMigrations(d1);

    assert.equal(report.trackingTablePresent, false);
    assert.equal(report.histSchemaIntact, false);
    assert.equal(report.overallStatus, 'pending_migrations');
    assert.equal(report.unexpectedObjects.length, 0);
    assert.equal(report.migrations[0].status, 'pending');
    assert.equal(report.migrations[0].safeToApply, true);
    assert.equal(report.migrations[1].status, 'missing_prerequisite');
    assert.equal(report.migrations[2].status, 'missing_prerequisite');
    assert.equal(d1.writeCalls, 0);
    db.close();
  });

  // 3. Correct 0001 already applied (without tracking -> unknown_state; after baseline -> applied)
  await test('0001 schema without tracking record is unknown_state until explicit verified baseline', async () => {
    const db = await openEmptyDb();
    await applyFileRaw(db, '0001_initial_schema.sql');
    const d1 = new SqliteMigrationD1(db);

    const before = await verifyHistorySchemaAndMigrations(d1);
    assert.equal(before.histSchemaIntact, true);
    assert.equal(before.overallStatus, 'inconsistent');
    assert.equal(before.migrations[0].status, 'unknown_state');
    assert.equal(before.migrations[1].status, 'missing_prerequisite');

    // Dry-run baseline performs zero writes
    const dryBase = await recordVerifiedBaseline(d1, {
      databaseId: ALLOWED_HISTORY_DB_ID,
      migrationName: '0001_initial_schema.sql',
      dryRun: true,
      nowMs: () => nowMs,
    });
    assert.equal(dryBase.mode, 'dry_run');
    assert.equal(d1.writeCalls, 0);

    // Explicit baseline records 0001 and unlocks 0002 pending
    const appliedBase = await recordVerifiedBaseline(d1, {
      databaseId: ALLOWED_HISTORY_DB_ID,
      migrationName: '0001_initial_schema.sql',
      dryRun: false,
      confirmWritePhrase: MIGRATION_CONFIRM_PHRASE,
      nowMs: () => nowMs,
    });
    assert.equal(appliedBase.mode, 'baseline');
    assert.equal(appliedBase.report.migrations[0].status, 'applied');
    assert.equal(appliedBase.report.migrations[0].recordedStatus, 'baseline_verified');
    assert.equal(appliedBase.report.migrations[1].status, 'pending');
    assert.equal(appliedBase.report.migrations[1].safeToApply, true);
    assert.equal(appliedBase.report.migrations[2].status, 'missing_prerequisite');
    db.close();
  });

  // 4. Dry-run does not execute writes
  await test('Dry-run mode executes zero writes even when migration is pending', async () => {
    const db = await openEmptyDb();
    const d1 = new SqliteMigrationD1(db);
    const res = await runHistoryMigration(d1, {
      databaseId: ALLOWED_HISTORY_DB_ID,
      migrationName: '0001_initial_schema.sql',
      dryRun: true,
    });
    assert.equal(res.mode, 'dry_run');
    assert.equal(res.appliedMigration, '0001_initial_schema.sql');
    assert.equal(res.statementsPlanned, 12);
    assert.equal(res.statementsExecuted, 0);
    assert.equal(d1.writeCalls, 0);
    db.close();
  });

  // 5. Full ordered migration apply (0001 -> 0002 -> 0003) + hist_* data preserved
  await test('Applies 0001 -> 0002 -> 0003 sequentially, preserves existing hist_* data, ends ok', async () => {
    const db = await openEmptyDb();
    const d1 = new SqliteMigrationD1(db);

    const r1 = await runHistoryMigration(d1, {
      databaseId: ALLOWED_HISTORY_DB_ID,
      migrationName: '0001_initial_schema.sql',
      dryRun: false,
      confirmWritePhrase: MIGRATION_CONFIRM_PHRASE,
      nowMs: () => nowMs,
    });
    assert.equal(r1.report.migrations[0].status, 'applied');
    assert.equal(r1.report.migrations[1].status, 'pending');

    // Seed sample historical row to confirm 0002 and 0003 never touch existing data
    db.prepare(
      `INSERT INTO hist_teams (team_id, abbr, display_name, slug, updated_at) VALUES (?1, ?2, ?3, ?4, ?5)`
    ).run('13', 'LAL', 'Los Angeles Lakers', 'los-angeles-lakers', nowMs);

    const r2 = await runHistoryMigration(d1, {
      databaseId: ALLOWED_HISTORY_DB_ID,
      migrationName: '0002_model_lab_experiments.sql',
      dryRun: false,
      confirmWritePhrase: MIGRATION_CONFIRM_PHRASE,
      nowMs: () => nowMs,
    });
    assert.equal(r2.report.migrations[1].status, 'applied');
    assert.equal(r2.report.migrations[2].status, 'pending');
    // Confirm all 3 migration 0003 columns are absent before applying 0003
    assert.equal(r2.report.migrations[2].missingObjects.filter((m) => m.startsWith('column:')).length, 3);

    const r3 = await runHistoryMigration(d1, {
      databaseId: ALLOWED_HISTORY_DB_ID,
      migrationName: '0003_model_lab_write_safety.sql',
      dryRun: false,
      confirmWritePhrase: MIGRATION_CONFIRM_PHRASE,
      nowMs: () => nowMs,
    });
    assert.equal(r3.report.overallStatus, 'ok');
    assert.equal(r3.report.histSchemaIntact, true);
    assert.ok(r3.report.migrations.every((m) => m.status === 'applied'));
    assert.equal(r3.report.unexpectedObjects.length, 0);

    // Existing historical data untouched
    const teams = db.prepare('SELECT team_id, abbr FROM hist_teams').all();
    assert.equal(teams.length, 1);
    assert.equal(teams[0].abbr, 'LAL');
    db.close();
  });

  // 6. Missing prerequisite / out-of-order migration blocked
  await test('Enforces strict migration ordering (blocks 0002 before 0001 and 0003 before 0002)', async () => {
    const db = await openEmptyDb();
    const d1 = new SqliteMigrationD1(db);
    await assert.rejects(
      () =>
        runHistoryMigration(d1, {
          databaseId: ALLOWED_HISTORY_DB_ID,
          migrationName: '0002_model_lab_experiments.sql',
          dryRun: false,
          confirmWritePhrase: MIGRATION_CONFIRM_PHRASE,
        }),
      /missing_prerequisite/
    );
    await assert.rejects(
      () =>
        runHistoryMigration(d1, {
          databaseId: ALLOWED_HISTORY_DB_ID,
          migrationName: '0003_model_lab_write_safety.sql',
          dryRun: false,
          confirmWritePhrase: MIGRATION_CONFIRM_PHRASE,
        }),
      /missing_prerequisite/
    );
    assert.equal(d1.writeCalls, 0);
    db.close();
  });

  // 7. Duplicate migration attempt blocked
  await test('Blocks duplicate execution of already-applied migrations (including 0003)', async () => {
    const db = await openEmptyDb();
    const d1 = new SqliteMigrationD1(db);
    for (const m of HISTORY_MIGRATION_SPECS) {
      await runHistoryMigration(d1, {
        databaseId: ALLOWED_HISTORY_DB_ID,
        migrationName: m.name,
        dryRun: false,
        confirmWritePhrase: MIGRATION_CONFIRM_PHRASE,
        nowMs: () => nowMs,
      });
    }
    const writesBefore = d1.writeCalls;
    await assert.rejects(
      () =>
        runHistoryMigration(d1, {
          databaseId: ALLOWED_HISTORY_DB_ID,
          migrationName: '0003_model_lab_write_safety.sql',
          dryRun: false,
          confirmWritePhrase: MIGRATION_CONFIRM_PHRASE,
        }),
      /already applied/
    );
    assert.equal(d1.writeCalls, writesBefore);
    db.close();
  });

  // 8. Checksum mismatch (recorded tracking record tampered)
  await test('Detects recorded tracking checksum mismatch and stops safely', async () => {
    const db = await openEmptyDb();
    const d1 = new SqliteMigrationD1(db);
    await runHistoryMigration(d1, {
      databaseId: ALLOWED_HISTORY_DB_ID,
      migrationName: '0001_initial_schema.sql',
      dryRun: false,
      confirmWritePhrase: MIGRATION_CONFIRM_PHRASE,
      nowMs: () => nowMs,
    });
    db.prepare(`UPDATE hist_schema_migrations SET checksum_sha256 = ?1 WHERE migration_name = '0001_initial_schema.sql'`).run(
      `sha256:${'0'.repeat(64)}`
    );

    const report = await verifyHistorySchemaAndMigrations(d1);
    assert.equal(report.overallStatus, 'inconsistent');
    assert.equal(report.migrations[0].status, 'checksum_mismatch');
    await assert.rejects(
      () =>
        runHistoryMigration(d1, {
          databaseId: ALLOWED_HISTORY_DB_ID,
          migrationName: '0002_model_lab_experiments.sql',
          dryRun: false,
          confirmWritePhrase: MIGRATION_CONFIRM_PHRASE,
        }),
      /checksum mismatch/
    );
    db.close();
  });

  // 9. Checksum mismatch (local file tampered on disk in temp dir)
  await test('Detects modified migration SQL file checksum mismatch and stops safely', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mlab-mig-test-'));
    try {
      for (const m of HISTORY_MIGRATION_SPECS) {
        fs.copyFileSync(path.resolve('history/migrations', m.name), path.join(tmpDir, m.name));
      }
      // Append a single comment byte to 0002
      fs.appendFileSync(path.join(tmpDir, '0002_model_lab_experiments.sql'), '\n-- tampered\n');

      const db = await openEmptyDb();
      const d1 = new SqliteMigrationD1(db);
      const report = await verifyHistorySchemaAndMigrations(d1, { migrationsDir: tmpDir });
      assert.equal(report.migrations[1].status, 'checksum_mismatch');
      assert.equal(report.overallStatus, 'inconsistent');
      db.close();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  // 10. Migration 0003 with all 3 columns absent -> pending
  await test('0003 with all three ALTER TABLE columns absent is classified pending', async () => {
    const db = await openEmptyDb();
    const d1 = new SqliteMigrationD1(db);
    await runHistoryMigration(d1, {
      databaseId: ALLOWED_HISTORY_DB_ID,
      migrationName: '0001_initial_schema.sql',
      dryRun: false,
      confirmWritePhrase: MIGRATION_CONFIRM_PHRASE,
      nowMs: () => nowMs,
    });
    await runHistoryMigration(d1, {
      databaseId: ALLOWED_HISTORY_DB_ID,
      migrationName: '0002_model_lab_experiments.sql',
      dryRun: false,
      confirmWritePhrase: MIGRATION_CONFIRM_PHRASE,
      nowMs: () => nowMs,
    });
    const report = await verifyHistorySchemaAndMigrations(d1);
    assert.equal(report.migrations[2].status, 'pending');
    assert.equal(report.migrations[2].safeToApply, true);
    db.close();
  });

  // 11. Migration 0003 with all 3 columns + all objects present but NO tracking record -> unknown_state
  await test('0003 with all three columns present but no tracking record is unknown_state (not assumed applied)', async () => {
    const db = await openEmptyDb();
    const d1 = new SqliteMigrationD1(db);
    await runHistoryMigration(d1, {
      databaseId: ALLOWED_HISTORY_DB_ID,
      migrationName: '0001_initial_schema.sql',
      dryRun: false,
      confirmWritePhrase: MIGRATION_CONFIRM_PHRASE,
      nowMs: () => nowMs,
    });
    await runHistoryMigration(d1, {
      databaseId: ALLOWED_HISTORY_DB_ID,
      migrationName: '0002_model_lab_experiments.sql',
      dryRun: false,
      confirmWritePhrase: MIGRATION_CONFIRM_PHRASE,
      nowMs: () => nowMs,
    });
    // Manually apply 0003 without tracking row
    await applyFileRaw(db, '0003_model_lab_write_safety.sql');

    const report = await verifyHistorySchemaAndMigrations(d1);
    assert.equal(report.migrations[2].status, 'unknown_state');
    assert.equal(report.overallStatus, 'inconsistent');
    await assert.rejects(
      () =>
        runHistoryMigration(d1, {
          databaseId: ALLOWED_HISTORY_DB_ID,
          migrationName: '0003_model_lab_write_safety.sql',
          dryRun: false,
          confirmWritePhrase: MIGRATION_CONFIRM_PHRASE,
        }),
      /unknown_state/
    );
    db.close();
  });

  // 12. Migration 0003 with only 1 column present -> partially_applied hard stop
  await test('0003 with only 1 of 3 ALTER TABLE columns present stops as partially_applied', async () => {
    const db = await openEmptyDb();
    const d1 = new SqliteMigrationD1(db);
    await runHistoryMigration(d1, {
      databaseId: ALLOWED_HISTORY_DB_ID,
      migrationName: '0001_initial_schema.sql',
      dryRun: false,
      confirmWritePhrase: MIGRATION_CONFIRM_PHRASE,
      nowMs: () => nowMs,
    });
    await runHistoryMigration(d1, {
      databaseId: ALLOWED_HISTORY_DB_ID,
      migrationName: '0002_model_lab_experiments.sql',
      dryRun: false,
      confirmWritePhrase: MIGRATION_CONFIRM_PHRASE,
      nowMs: () => nowMs,
    });
    db.exec(`ALTER TABLE mlab_experiments ADD COLUMN request_hash TEXT`);

    const report = await verifyHistorySchemaAndMigrations(d1);
    assert.equal(report.migrations[2].status, 'partially_applied');
    assert.equal(report.migrations[2].safeToApply, false);
    assert.equal(report.overallStatus, 'inconsistent');
    await assert.rejects(
      () =>
        runHistoryMigration(d1, {
          databaseId: ALLOWED_HISTORY_DB_ID,
          migrationName: '0003_model_lab_write_safety.sql',
          dryRun: false,
          confirmWritePhrase: MIGRATION_CONFIRM_PHRASE,
        }),
      /partially applied/
    );
    db.close();
  });

  // 13. Migration 0003 with 2 columns present -> partially_applied hard stop
  await test('0003 with 2 of 3 ALTER TABLE columns present stops as partially_applied', async () => {
    const db = await openEmptyDb();
    const d1 = new SqliteMigrationD1(db);
    await runHistoryMigration(d1, {
      databaseId: ALLOWED_HISTORY_DB_ID,
      migrationName: '0001_initial_schema.sql',
      dryRun: false,
      confirmWritePhrase: MIGRATION_CONFIRM_PHRASE,
      nowMs: () => nowMs,
    });
    await runHistoryMigration(d1, {
      databaseId: ALLOWED_HISTORY_DB_ID,
      migrationName: '0002_model_lab_experiments.sql',
      dryRun: false,
      confirmWritePhrase: MIGRATION_CONFIRM_PHRASE,
      nowMs: () => nowMs,
    });
    db.exec(`ALTER TABLE mlab_experiments ADD COLUMN request_hash TEXT`);
    db.exec(`ALTER TABLE mlab_experiments ADD COLUMN dedupe_signature TEXT`);

    const report = await verifyHistorySchemaAndMigrations(d1);
    assert.equal(report.migrations[2].status, 'partially_applied');
    assert.match(report.migrations[2].reasons.join(' '), /2\/3/);
    db.close();
  });

  // 14. Missing expected trigger or index detected as partially_applied
  await test('Missing expected trigger or index is flagged as partially_applied', async () => {
    const db = await openEmptyDb();
    const d1 = new SqliteMigrationD1(db);
    for (const m of HISTORY_MIGRATION_SPECS) {
      await runHistoryMigration(d1, {
        databaseId: ALLOWED_HISTORY_DB_ID,
        migrationName: m.name,
        dryRun: false,
        confirmWritePhrase: MIGRATION_CONFIRM_PHRASE,
        nowMs: () => nowMs,
      });
    }
    db.exec('DROP TRIGGER trg_mlab_experiments_lock_safety_cols');
    const rTrg = await verifyHistorySchemaAndMigrations(d1);
    assert.equal(rTrg.migrations[2].status, 'partially_applied');
    assert.ok(rTrg.migrations[2].missingObjects.includes('trigger:trg_mlab_experiments_lock_safety_cols'));

    db.exec('DROP INDEX idx_mlab_experiments_status_created');
    const rIdx = await verifyHistorySchemaAndMigrations(d1);
    assert.equal(rIdx.migrations[1].status, 'partially_applied');
    assert.ok(rIdx.migrations[1].missingObjects.includes('index:idx_mlab_experiments_status_created'));
    db.close();
  });

  // 15. Cloudflare system object is excluded from unexpected schema objects
  await test('Cloudflare _cf_KV system table is ignored by schema verification', async () => {
    const db = await openEmptyDb();
    const d1 = new SqliteMigrationD1(db);
    db.exec('CREATE TABLE _cf_KV (key TEXT PRIMARY KEY, value BLOB)');
    const report = await verifyHistorySchemaAndMigrations(d1);
    assert.deepEqual(report.unexpectedObjects, []);
    assert.equal(report.migrations[0].safeToApply, true);
    db.close();
  });

  // 16. Unexpected schema object detected and blocks apply/baseline
  await test('Unexpected schema object is reported and blocks apply or baseline', async () => {
    const db = await openEmptyDb();
    const d1 = new SqliteMigrationD1(db);
    db.exec('CREATE TABLE rogue_table (id INTEGER PRIMARY KEY)');
    const report = await verifyHistorySchemaAndMigrations(d1);
    assert.equal(report.overallStatus, 'inconsistent');
    assert.deepEqual(report.unexpectedObjects, [{ type: 'table', name: 'rogue_table' }]);
    await assert.rejects(
      () =>
        runHistoryMigration(d1, {
          databaseId: ALLOWED_HISTORY_DB_ID,
          migrationName: '0001_initial_schema.sql',
          dryRun: false,
          confirmWritePhrase: MIGRATION_CONFIRM_PHRASE,
        }),
      /unexpected schema objects/
    );
    await assert.rejects(
      () =>
        recordVerifiedBaseline(d1, {
          databaseId: ALLOWED_HISTORY_DB_ID,
          migrationName: '0001_initial_schema.sql',
          dryRun: false,
          confirmWritePhrase: MIGRATION_CONFIRM_PHRASE,
        }),
      /unexpected schema objects/
    );
    assert.equal(d1.writeCalls, 0);
    db.close();
  });

  // 17. Live push database UUID hard-blocked
  await test('Live push database UUID is strictly hard-blocked', async () => {
    const db = await openEmptyDb();
    const d1 = new SqliteMigrationD1(db);
    await assert.rejects(
      () =>
        runHistoryMigration(d1, {
          databaseId: BLOCKED_LIVE_DB_ID,
          dryRun: true,
        }),
      (err: unknown) => err instanceof MigrationSafetyError && /BLOCKED/.test(err.message)
    );
    assert.equal(d1.writeCalls, 0);
    db.close();
  });

  // 18. Wrong/unknown database UUID rejected
  await test('Unknown database UUID is rejected before any query executes', async () => {
    const db = await openEmptyDb();
    const d1 = new SqliteMigrationD1(db);
    await assert.rejects(
      () =>
        runHistoryMigration(d1, {
          databaseId: '00000000-0000-0000-0000-000000000000',
          dryRun: true,
        }),
      /not in the explicit allowlist/i
    );
    assert.equal(d1.writeCalls, 0);
    db.close();
  });

  // 19. Write confirmation phrase required when dryRun is false
  await test('Non-dry-run apply requires explicit confirmation phrase', async () => {
    const db = await openEmptyDb();
    const d1 = new SqliteMigrationD1(db);
    await assert.rejects(
      () =>
        runHistoryMigration(d1, {
          databaseId: ALLOWED_HISTORY_DB_ID,
          migrationName: '0001_initial_schema.sql',
          dryRun: false,
          confirmWritePhrase: 'wrong_phrase',
        }),
      /confirmation required/i
    );
    assert.equal(d1.writeCalls, 0);
    db.close();
  });

  // 20. Interrupted / failed migration does NOT get recorded as applied
  await test('Failed mid-migration stops immediately without recording success and reports partially_applied', async () => {
    const db = await openEmptyDb();
    const setupD1 = new SqliteMigrationD1(db);
    await runHistoryMigration(setupD1, {
      databaseId: ALLOWED_HISTORY_DB_ID,
      migrationName: '0001_initial_schema.sql',
      dryRun: false,
      confirmWritePhrase: MIGRATION_CONFIRM_PHRASE,
      nowMs: () => nowMs,
    });
    await runHistoryMigration(setupD1, {
      databaseId: ALLOWED_HISTORY_DB_ID,
      migrationName: '0002_model_lab_experiments.sql',
      dryRun: false,
      confirmWritePhrase: MIGRATION_CONFIRM_PHRASE,
      nowMs: () => nowMs,
    });

    // Fail on statement 3 of 0003 (after creating ledger table + request_hash column)
    const failingD1 = new SqliteMigrationD1(db, {
      throwOnLabel: (label) =>
        label === 'migrate_0003_model_lab_write_safety.sql_stmt_3'
          ? new Error('Simulated D1 statement failure mid-0003')
          : null,
    });

    await assert.rejects(
      () =>
        runHistoryMigration(failingD1, {
          databaseId: ALLOWED_HISTORY_DB_ID,
          migrationName: '0003_model_lab_write_safety.sql',
          dryRun: false,
          confirmWritePhrase: MIGRATION_CONFIRM_PHRASE,
          nowMs: () => nowMs,
        }),
      /Simulated D1 statement failure mid-0003/
    );

    const tracked = db
      .prepare(`SELECT migration_name FROM hist_schema_migrations WHERE migration_name = '0003_model_lab_write_safety.sql'`)
      .all();
    assert.equal(tracked.length, 0, 'Failed migration must NEVER be recorded as applied');

    const after = await verifyHistorySchemaAndMigrations(new SqliteMigrationD1(db));
    assert.equal(after.migrations[2].status, 'partially_applied');
    assert.equal(after.overallStatus, 'inconsistent');
    db.close();
  });

  console.log(`\nALL ${passed}/${total} STAGE 4.5 MIGRATION SAFEGUARD TESTS PASSED`);
}

runTests().catch((err) => {
  console.error('STAGE 4.5 TEST FAILED:', err);
  process.exit(1);
});
