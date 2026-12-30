import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

interface NodeSqliteStatement {
  all(...params: unknown[]): Array<Record<string, unknown>>;
  run(...params: unknown[]): unknown;
}

interface NodeSqliteDatabase {
  exec(sql: string): void;
  prepare(sql: string): NodeSqliteStatement;
  close(): void;
}

const MIGRATION_0001_PATH = path.resolve('history/migrations/0001_initial_schema.sql');
const MIGRATION_0002_PATH = path.resolve('history/migrations/0002_model_lab_experiments.sql');

const MIGRATION_0001_SQL = fs.readFileSync(MIGRATION_0001_PATH, 'utf-8');
const MIGRATION_0002_SQL = fs.readFileSync(MIGRATION_0002_PATH, 'utf-8');

const VALID_HASH_A = 'sha256:' + 'a'.repeat(64);
const VALID_HASH_B = 'sha256:' + 'b'.repeat(64);
const VALID_HASH_FP = 'sha256:' + 'f'.repeat(64);
const NOW = 1767081600000;

async function openFreshMigratedDb(): Promise<NodeSqliteDatabase> {
  const mod = (await import('node:sqlite' as string)) as {
    DatabaseSync: new (dbPath: string) => NodeSqliteDatabase;
  };
  const db = new mod.DatabaseSync(':memory:');
  db.exec(MIGRATION_0001_SQL);
  db.exec(MIGRATION_0002_SQL);
  return db;
}

function insertModelVersion(
  db: NodeSqliteDatabase,
  overrides: Partial<{
    model_version_id: string;
    model_id: string;
    model_name: string;
    version: string;
    config_json: string;
    config_hash: string;
    description: string;
    is_benchmark: number;
    created_at: number;
  }> = {}
): void {
  db.prepare(
    `INSERT INTO mlab_model_versions (
      model_version_id, model_id, model_name, version, config_json,
      config_hash, description, is_benchmark, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    overrides.model_version_id ?? 'mv_season_avg_v1',
    overrides.model_id ?? 'season_average',
    overrides.model_name ?? 'Season Average',
    overrides.version ?? '1.0.0',
    overrides.config_json ?? '{"sameSeasonOnly":true,"window":"season_to_date"}',
    overrides.config_hash ?? VALID_HASH_A,
    overrides.description ?? 'Mean points across eligible prior same-season games.',
    overrides.is_benchmark ?? 1,
    overrides.created_at ?? NOW
  );
}

function insertExperiment(
  db: NodeSqliteDatabase,
  overrides: Partial<Record<string, unknown>> = {}
): void {
  const row: Record<string, unknown> = {
    experiment_id: 'exp_001',
    experiment_name: 'Season Average 2024-25 Benchmark',
    status: 'completed',
    hypothesis: 'Establish initial benchmark MAE on regular season.',
    changes_summary: 'Initial benchmark run.',
    results_observations: '',
    decision_notes: '',
    model_version_id: 'mv_season_avg_v1',
    is_benchmark_model: 1,
    baseline_model_version_id: 'mv_season_avg_v1',
    baseline_model_id: 'season_average',
    baseline_model_version: '1.0.0',
    baseline_config_hash: VALID_HASH_A,
    baseline_experiment_id: null,
    evaluation_engine_version: '2.0.0',
    eligibility_rules_version: '1.0.0',
    season_years_json: '[2025]',
    season_types_json: '[2]',
    includes_null_season_type: 0,
    min_prior_games: 5,
    min_prior_games_scope: 'season',
    dataset_fingerprint: VALID_HASH_FP,
    dataset_row_count: 1000,
    retrieved_records: 1200,
    eligible_records: 1000,
    excluded_records: 200,
    exclusion_counts_json: '{"player_dnp":180,"incomplete_stats":20}',
    common_target_games_count: 800,
    total_prediction_count: 800,
    target_games_count: 800,
    player_count: 150,
    mae: 5.42,
    mean_bias: -0.15,
    within_3_pct: 38.5,
    within_5_pct: 59.0,
    within_10_pct: 85.2,
    mae_delta_vs_baseline: 0,
    mean_bias_delta_vs_baseline: 0,
    within_3_delta_vs_baseline: 0,
    within_5_delta_vs_baseline: 0,
    within_10_delta_vs_baseline: 0,
    predicted_band_total: 800,
    actual_band_total: 800,
    predicted_bands_reconcile: 1,
    actual_bands_reconcile: 1,
    small_sample_flag: 0,
    meaningful_diff_flag: 0,
    interpretation_note: 'Benchmark run recorded; no model automatically promoted.',
    created_at: NOW,
    updated_at: NOW,
    completed_at: NOW,
    created_by_role: 'admin',
    ...overrides,
  };

  const cols = Object.keys(row);
  const placeholders = cols.map(() => '?').join(', ');
  db.prepare(
    `INSERT INTO mlab_experiments (${cols.join(', ')}) VALUES (${placeholders})`
  ).run(...cols.map((c) => row[c]));
}

function insertBreakdown(
  db: NodeSqliteDatabase,
  overrides: Partial<Record<string, unknown>> = {}
): void {
  const row: Record<string, unknown> = {
    experiment_id: 'exp_001',
    breakdown_type: 'predicted_band',
    season_type: 2,
    bucket_key: '15_to_19_9',
    bucket_label: '15.0–19.9 pts',
    prediction_count: 250,
    mae: 5.1,
    mean_bias: -0.2,
    within_3_pct: 40.0,
    within_5_pct: 61.2,
    within_10_pct: 86.0,
    small_sample: 0,
    ...overrides,
  };

  const cols = Object.keys(row);
  const placeholders = cols.map(() => '?').join(', ');
  db.prepare(
    `INSERT INTO mlab_experiment_breakdowns (${cols.join(', ')}) VALUES (${placeholders})`
  ).run(...cols.map((c) => row[c]));
}

let passed = 0;
async function runTest(name: string, fn: () => Promise<void> | void): Promise<void> {
  await fn();
  passed++;
  console.log(`PASS: ${name}`);
}

async function main(): Promise<void> {
  // 1. Both migrations apply cleanly together and create exact expected tables & indexes
  await runTest('0001 and 0002 apply cleanly together with exact WITHOUT ROWID tables and minimal indexes', async () => {
    const db = await openFreshMigratedDb();
    try {
      const tables = db
        .prepare(`SELECT name, sql FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name`)
        .all();
      const tableNames = tables.map((t) => String(t.name));

      // Original 8 hist_* tables untouched + 3 new mlab_* tables
      for (const expected of [
        'hist_collection_runs',
        'hist_daily_usage',
        'hist_game_queue',
        'hist_games',
        'hist_player_game_stats',
        'hist_players',
        'hist_team_game_stats',
        'hist_teams',
        'mlab_experiment_breakdowns',
        'mlab_experiments',
        'mlab_model_versions',
      ]) {
        assert.ok(tableNames.includes(expected), `Missing table ${expected}`);
      }
      assert.equal(tableNames.length, 11);

      // All 3 mlab_* tables are WITHOUT ROWID
      for (const t of tables.filter((r) => String(r.name).startsWith('mlab_'))) {
        assert.ok(
          String(t.sql).toUpperCase().includes('WITHOUT ROWID'),
          `Table ${String(t.name)} must be WITHOUT ROWID`
        );
      }

      // Verify explicit secondary index counts (4 on hist_*, 2 on mlab_*)
      const explicitIndexes = db
        .prepare(
          `SELECT name, tbl_name FROM sqlite_master WHERE type = 'index' AND name NOT LIKE 'sqlite_%' ORDER BY name`
        )
        .all();
      const mlabIndexes = explicitIndexes.filter((i) => String(i.tbl_name).startsWith('mlab_'));
      assert.deepEqual(
        mlabIndexes.map((i) => String(i.name)),
        ['idx_mlab_experiments_model_ver', 'idx_mlab_experiments_status_created']
      );
      assert.equal(explicitIndexes.length, 6);

      // Verify triggers created
      const triggers = db
        .prepare(`SELECT name FROM sqlite_master WHERE type = 'trigger' ORDER BY name`)
        .all()
        .map((t) => String(t.name));
      assert.deepEqual(triggers, [
        'trg_mlab_breakdowns_no_delete_completed',
        'trg_mlab_breakdowns_no_update_completed',
        'trg_mlab_experiments_lock_completed_metrics',
        'trg_mlab_experiments_no_delete_completed',
        'trg_mlab_experiments_no_status_reopen',
        'trg_mlab_model_versions_no_delete',
        'trg_mlab_model_versions_no_update',
      ]);

      // Migration 0002 is idempotent (re-running does not fail)
      db.exec(MIGRATION_0002_SQL);
    } finally {
      db.close();
    }
  });

  // 2. Model version uniqueness, JSON validation, hash format, and immutability
  await runTest('mlab_model_versions enforces unique (model_id, config_hash), valid JSON/hash, and immutability', async () => {
    const db = await openFreshMigratedDb();
    try {
      insertModelVersion(db);

      // Duplicate (model_id, config_hash) rejected
      assert.throws(() =>
        insertModelVersion(db, { model_version_id: 'mv_duplicate' })
      );

      // Same config_hash for a DIFFERENT model_id is allowed
      insertModelVersion(db, {
        model_version_id: 'mv_weighted_v1',
        model_id: 'weighted_average',
        model_name: 'Weighted Average',
        config_hash: VALID_HASH_B,
        is_benchmark: 0,
      });

      // Invalid JSON or non-object JSON rejected
      assert.throws(() =>
        insertModelVersion(db, {
          model_version_id: 'mv_bad_json',
          model_id: 'm1',
          config_json: '{not valid json',
          config_hash: 'sha256:' + 'c'.repeat(64),
        })
      );
      assert.throws(() =>
        insertModelVersion(db, {
          model_version_id: 'mv_array_json',
          model_id: 'm2',
          config_json: '[1,2,3]',
          config_hash: 'sha256:' + 'c'.repeat(64),
        })
      );

      // Invalid config_hash format rejected (wrong prefix, short, uppercase)
      for (const badHash of ['md5:' + 'a'.repeat(64), 'sha256:' + 'a'.repeat(10), 'sha256:' + 'A'.repeat(64)]) {
        assert.throws(() =>
          insertModelVersion(db, {
            model_version_id: `mv_bad_hash_${badHash.length}`,
            model_id: 'm3',
            config_hash: badHash,
          })
        );
      }

      // Updating or deleting a registered model version is rejected by trigger
      assert.throws(() =>
        db.prepare(`UPDATE mlab_model_versions SET version = '9.9.9' WHERE model_version_id = 'mv_season_avg_v1'`).run()
      );
      assert.throws(() =>
        db.prepare(`DELETE FROM mlab_model_versions WHERE model_version_id = 'mv_season_avg_v1'`).run()
      );
    } finally {
      db.close();
    }
  });

  // 3. Invalid statuses, invalid JSON, bad hashes, negative counts, and missing completed_at rejected
  await runTest('mlab_experiments rejects invalid statuses, JSON, hashes, negative counts, and out-of-range percentages', async () => {
    const db = await openFreshMigratedDb();
    try {
      insertModelVersion(db);
      insertExperiment(db);

      // Invalid status
      assert.throws(() =>
        insertExperiment(db, { experiment_id: 'exp_bad_status', status: 'winner' })
      );

      // Finished statuses require non-null completed_at
      assert.throws(() =>
        insertExperiment(db, { experiment_id: 'exp_no_completed_at', status: 'completed', completed_at: null })
      );

      // Invalid JSON in season_years_json, season_types_json, exclusion_counts_json
      assert.throws(() =>
        insertExperiment(db, { experiment_id: 'exp_bad_years', season_years_json: '{bad' })
      );
      assert.throws(() =>
        insertExperiment(db, { experiment_id: 'exp_obj_years', season_years_json: '{"year":2025}' })
      );
      assert.throws(() =>
        insertExperiment(db, { experiment_id: 'exp_bad_types', season_types_json: 'not-json' })
      );
      assert.throws(() =>
        insertExperiment(db, { experiment_id: 'exp_arr_excl', exclusion_counts_json: '[]' })
      );

      // Invalid dataset_fingerprint
      assert.throws(() =>
        insertExperiment(db, { experiment_id: 'exp_bad_fp', dataset_fingerprint: 'sha256:xyz' })
      );

      // Negative counts & MAE rejected
      for (const field of [
        'min_prior_games',
        'dataset_row_count',
        'retrieved_records',
        'eligible_records',
        'excluded_records',
        'common_target_games_count',
        'total_prediction_count',
        'target_games_count',
        'player_count',
        'mae',
        'predicted_band_total',
        'actual_band_total',
      ]) {
        assert.throws(
          () => insertExperiment(db, { experiment_id: `exp_neg_${field}`, [field]: -1 }),
          `Expected negative ${field} to be rejected`
        );
      }

      // Percentage bounds (0..100) and delta bounds (-100..100)
      assert.throws(() =>
        insertExperiment(db, { experiment_id: 'exp_pct_over', within_5_pct: 100.1 })
      );
      assert.throws(() =>
        insertExperiment(db, { experiment_id: 'exp_pct_neg', within_3_pct: -0.1 })
      );
      assert.throws(() =>
        insertExperiment(db, { experiment_id: 'exp_delta_over', within_10_delta_vs_baseline: 105 })
      );

      // Cross-season array scope allowed
      insertExperiment(db, {
        experiment_id: 'exp_multi_season',
        season_years_json: '[2023,2024,2025]',
        season_types_json: '[2,3]',
        dataset_fingerprint: 'sha256:' + 'd'.repeat(64),
      });
    } finally {
      db.close();
    }
  });

  // 4. Completed experiment metrics are immutable while lifecycle metadata remains updatable
  await runTest('completed experiment metrics cannot be overwritten, reopened, or deleted, while notes/status stay updatable', async () => {
    const db = await openFreshMigratedDb();
    try {
      insertModelVersion(db);
      insertExperiment(db, { status: 'completed' });

      // Attempting to overwrite ANY metric, version, scope, or fingerprint MUST fail
      const immutableUpdates: Array<[string, unknown]> = [
        ['mae', 1.23],
        ['mean_bias', 2.5],
        ['within_3_pct', 99.9],
        ['mae_delta_vs_baseline', -1.5],
        ['dataset_fingerprint', 'sha256:' + '9'.repeat(64)],
        ['evaluation_engine_version', '9.0.0'],
        ['eligibility_rules_version', '9.0.0'],
        ['model_version_id', 'mv_other'],
        ['season_years_json', '[2026]'],
        ['common_target_games_count', 999],
        ['predicted_band_total', 1],
        ['actual_band_total', 1],
        ['completed_at', NOW + 1000],
      ];
      for (const [col, val] of immutableUpdates) {
        assert.throws(
          () => db.prepare(`UPDATE mlab_experiments SET ${col} = ? WHERE experiment_id = 'exp_001'`).run(val),
          `Expected updating completed experiment column "${col}" to fail`
        );
      }

      // Attempting to revert status to 'running' or 'proposed' MUST fail
      assert.throws(() =>
        db.prepare(`UPDATE mlab_experiments SET status = 'running' WHERE experiment_id = 'exp_001'`).run()
      );
      assert.throws(() =>
        db.prepare(`UPDATE mlab_experiments SET status = 'proposed' WHERE experiment_id = 'exp_001'`).run()
      );

      // Attempting to delete a completed experiment MUST fail
      assert.throws(() =>
        db.prepare(`DELETE FROM mlab_experiments WHERE experiment_id = 'exp_001'`).run()
      );

      // Updating lifecycle metadata & notes (plus terminal status promotion/rejection) MUST succeed
      db.prepare(
        `UPDATE mlab_experiments
         SET experiment_name = ?, hypothesis = ?, changes_summary = ?,
             results_observations = ?, decision_notes = ?, status = ?, updated_at = ?
         WHERE experiment_id = 'exp_001'`
      ).run(
        'Season Average 2024-25 Benchmark (Reviewed)',
        'Updated hypothesis phrasing.',
        'Clarified baseline scope.',
        'Consistent across early and late season.',
        'Kept as benchmark reference.',
        'promoted',
        NOW + 5000
      );

      const updated = db
        .prepare(`SELECT status, mae, decision_notes, dataset_fingerprint FROM mlab_experiments WHERE experiment_id = 'exp_001'`)
        .all()[0];
      assert.equal(updated.status, 'promoted');
      assert.equal(updated.mae, 5.42);
      assert.equal(updated.decision_notes, 'Kept as benchmark reference.');
      assert.equal(updated.dataset_fingerprint, VALID_HASH_FP);

      // Proposed/running experiments CAN still be populated before completion
      insertExperiment(db, {
        experiment_id: 'exp_draft',
        status: 'proposed',
        completed_at: null,
        mae: null,
        mean_bias: null,
        within_3_pct: null,
        within_5_pct: null,
        within_10_pct: null,
      });
      db.prepare(
        `UPDATE mlab_experiments SET status = 'completed', mae = 4.9, completed_at = ?, updated_at = ? WHERE experiment_id = 'exp_draft'`
      ).run(NOW + 1000, NOW + 1000);
      // Now locked!
      assert.throws(() =>
        db.prepare(`UPDATE mlab_experiments SET mae = 3.0 WHERE experiment_id = 'exp_draft'`).run()
      );
    } finally {
      db.close();
    }
  });

  // 5. Breakdown table keeps predicted_band and actual_band separate and locks finished rollups
  await runTest('mlab_experiment_breakdowns separates predicted_band vs actual_band and protects completed rollups', async () => {
    const db = await openFreshMigratedDb();
    try {
      insertModelVersion(db);
      insertExperiment(db, { status: 'completed' });

      // Insert both predicted_band and actual_band with identical bucket_key cleanly
      insertBreakdown(db, {
        breakdown_type: 'predicted_band',
        bucket_key: '20_to_24_9',
        bucket_label: '20.0–24.9 pts',
        prediction_count: 180,
      });
      insertBreakdown(db, {
        breakdown_type: 'actual_band',
        bucket_key: '20_to_24_9',
        bucket_label: '20.0–24.9 pts',
        prediction_count: 142,
      });
      insertBreakdown(db, {
        breakdown_type: 'season',
        season_type: 0,
        bucket_key: '2025',
        bucket_label: '2024-25',
        prediction_count: 800,
      });

      // Invalid/merged breakdown_type rejected
      assert.throws(() =>
        insertBreakdown(db, { breakdown_type: 'combined_band', bucket_key: '20_to_24_9' })
      );
      // Negative count or invalid season_type rejected
      assert.throws(() =>
        insertBreakdown(db, { breakdown_type: 'actual_band', bucket_key: '25_plus', prediction_count: -5 })
      );
      assert.throws(() =>
        insertBreakdown(db, { breakdown_type: 'season', season_type: 99, bucket_key: '2025' })
      );

      // Update/delete on completed experiment breakdowns MUST fail
      assert.throws(() =>
        db.prepare(
          `UPDATE mlab_experiment_breakdowns SET mae = 0.5 WHERE experiment_id = 'exp_001' AND breakdown_type = 'predicted_band'`
        ).run()
      );
      assert.throws(() =>
        db.prepare(
          `DELETE FROM mlab_experiment_breakdowns WHERE experiment_id = 'exp_001' AND breakdown_type = 'actual_band'`
        ).run()
      );
    } finally {
      db.close();
    }
  });

  // 6. Static safety check: migration does not reference live DB, hist_* mutations, or PII columns
  await runTest('migration SQL contains zero live DB references, zero hist_* modifications, and zero PII columns', () => {
    const lower = MIGRATION_0002_SQL.toLowerCase();
    assert.equal(lower.includes('insert into hist_'), false);
    assert.equal(lower.includes('update hist_'), false);
    assert.equal(lower.includes('delete from hist_'), false);
    assert.equal(lower.includes('alter table hist_'), false);
    assert.equal(lower.includes('drop table hist_'), false);
    assert.equal(lower.includes('create table if not exists hist_'), false);
    assert.equal(lower.includes('user_email'), false);
    assert.equal(lower.includes('firebase_uid'), false);
    assert.equal(lower.includes('id_token'), false);
    assert.equal(lower.includes('leg-picker-push'), true, 'header comment should document hard blocklist');
  });

  console.log(`\nAll ${passed} Model Performance Lab Stage 3 migration tests passed.`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
