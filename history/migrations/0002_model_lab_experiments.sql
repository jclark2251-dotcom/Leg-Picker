-- ============================================================================
-- Leg Picker Historical NBA Database: Model Performance Lab Experiment Storage
-- Target database: leg-picker-history (ce896b72-bf03-451b-ac13-0ed3149fc4be)
-- Protected live database (HARD BLOCKLIST — NEVER MODIFY):
--   leg-picker-push (99dc6e92-c0f8-457c-8422-e392b93c21d4)
-- Status: LOCAL PREPARATION ONLY — do NOT execute remotely until approved.
-- ============================================================================
-- Design invariants:
--   * Exactly 3 new tables, all WITHOUT ROWID (matches 0001_initial_schema.sql).
--   * Minimal secondary indexes: exactly 2 explicit secondary indexes total
--     (plus 1 UNIQUE autoindex on mlab_model_versions (model_id, config_hash)).
--   * Zero duplication of hist_player_game_stats rows and zero per-game
--     prediction rows stored in D1. Only compact summaries and rollups live here.
--   * No references to live DB (leg-picker-push), odds, betting, or notification tables.
--   * No personal/account identifiers (no email, UID, or tokens) stored here.
--   * Predicted-points and actual-points breakdowns are stored under separate
--     breakdown_type values ('predicted_band' vs 'actual_band') and never merged.
--   * Immutability enforced at the database layer via triggers:
--       - mlab_model_versions rows are immutable once inserted.
--       - Completed/rejected/promoted mlab_experiments evaluation metrics,
--         model/baseline refs, versions, scope, and dataset fingerprint cannot
--         be overwritten, nor can status revert to 'proposed'/'running'.
--       - Lifecycle metadata (experiment_name, hypothesis, changes_summary,
--         results_observations, decision_notes, updated_at, and terminal status
--         transitions) may still be updated cleanly.
--       - Breakdown rows belonging to completed/rejected/promoted experiments
--         cannot be updated or deleted.
--   * Storage writes remain compact so future Stage 4+ persistence respects the
--     configured collector safety budget without assuming a fixed daily quota.
-- ============================================================================

-- 1. Immutable Model Version Registry (small table; typically < 100 rows)
--    Explicit secondary indexes: 0
--    Unique autoindex: 1 (model_id, config_hash)
CREATE TABLE IF NOT EXISTS mlab_model_versions (
  model_version_id TEXT NOT NULL PRIMARY KEY CHECK (length(trim(model_version_id)) > 0),
  model_id TEXT NOT NULL CHECK (length(trim(model_id)) > 0),
  model_name TEXT NOT NULL CHECK (length(trim(model_name)) > 0),
  version TEXT NOT NULL CHECK (length(trim(version)) > 0),
  config_json TEXT NOT NULL CHECK (
    json_valid(config_json) IS 1 AND json_type(config_json) IS 'object'
  ),
  config_hash TEXT NOT NULL CHECK (
    substr(config_hash, 1, 7) IS 'sha256:'
    AND length(config_hash) = 71
    AND substr(config_hash, 8) NOT GLOB '*[^0-9a-f]*'
  ),
  description TEXT NOT NULL DEFAULT '',
  is_benchmark INTEGER NOT NULL DEFAULT 0 CHECK (is_benchmark IN (0, 1)),
  created_at INTEGER NOT NULL CHECK (created_at > 0),
  UNIQUE (model_id, config_hash)
) WITHOUT ROWID;

-- 2. Experiment Tracking Table (1 compact row per experiment; 2 secondary indexes)
--    Logical refs (no FK overhead, matching 0001_initial_schema.sql):
--      model_version_id          -> mlab_model_versions.model_version_id
--      baseline_model_version_id -> mlab_model_versions.model_version_id (nullable)
--      baseline_experiment_id    -> mlab_experiments.experiment_id (nullable)
CREATE TABLE IF NOT EXISTS mlab_experiments (
  -- Identity & mutable lifecycle metadata
  experiment_id TEXT NOT NULL PRIMARY KEY CHECK (length(trim(experiment_id)) > 0),
  experiment_name TEXT NOT NULL CHECK (length(trim(experiment_name)) > 0),
  status TEXT NOT NULL DEFAULT 'proposed' CHECK (
    status IN ('proposed', 'running', 'completed', 'rejected', 'promoted')
  ),
  hypothesis TEXT NOT NULL DEFAULT '',
  changes_summary TEXT NOT NULL DEFAULT '',
  results_observations TEXT NOT NULL DEFAULT '',
  decision_notes TEXT NOT NULL DEFAULT '',

  -- Model & baseline snapshot references (immutable once completed/rejected/promoted)
  model_version_id TEXT NOT NULL CHECK (length(trim(model_version_id)) > 0),
  is_benchmark_model INTEGER NOT NULL DEFAULT 0 CHECK (is_benchmark_model IN (0, 1)),
  baseline_model_version_id TEXT CHECK (
    baseline_model_version_id IS NULL OR length(trim(baseline_model_version_id)) > 0
  ),
  baseline_model_id TEXT CHECK (
    baseline_model_id IS NULL OR length(trim(baseline_model_id)) > 0
  ),
  baseline_model_version TEXT CHECK (
    baseline_model_version IS NULL OR length(trim(baseline_model_version)) > 0
  ),
  baseline_config_hash TEXT CHECK (
    baseline_config_hash IS NULL OR (
      substr(baseline_config_hash, 1, 7) IS 'sha256:'
      AND length(baseline_config_hash) = 71
      AND substr(baseline_config_hash, 8) NOT GLOB '*[^0-9a-f]*'
    )
  ),
  baseline_experiment_id TEXT CHECK (
    baseline_experiment_id IS NULL OR length(trim(baseline_experiment_id)) > 0
  ),

  -- Evaluation engine & eligibility rules versions (immutable once completed)
  evaluation_engine_version TEXT NOT NULL CHECK (length(trim(evaluation_engine_version)) > 0),
  eligibility_rules_version TEXT NOT NULL CHECK (length(trim(eligibility_rules_version)) > 0),

  -- Scope & deterministic dataset fingerprint (supports single- and multi-season experiments)
  season_years_json TEXT NOT NULL CHECK (
    json_valid(season_years_json) IS 1 AND json_type(season_years_json) IS 'array'
  ),
  season_types_json TEXT NOT NULL CHECK (
    json_valid(season_types_json) IS 1 AND json_type(season_types_json) IS 'array'
  ),
  includes_null_season_type INTEGER NOT NULL DEFAULT 0 CHECK (includes_null_season_type IN (0, 1)),
  min_prior_games INTEGER NOT NULL CHECK (min_prior_games >= 0),
  min_prior_games_scope TEXT NOT NULL CHECK (min_prior_games_scope IN ('season', 'overall')),
  dataset_fingerprint TEXT NOT NULL CHECK (
    substr(dataset_fingerprint, 1, 7) IS 'sha256:'
    AND length(dataset_fingerprint) = 71
    AND substr(dataset_fingerprint, 8) NOT GLOB '*[^0-9a-f]*'
  ),
  dataset_row_count INTEGER NOT NULL CHECK (dataset_row_count >= 0),

  -- Compact evaluation counts & summary metrics (no player-game rows stored)
  retrieved_records INTEGER NOT NULL DEFAULT 0 CHECK (retrieved_records >= 0),
  eligible_records INTEGER NOT NULL DEFAULT 0 CHECK (eligible_records >= 0),
  excluded_records INTEGER NOT NULL DEFAULT 0 CHECK (excluded_records >= 0),
  exclusion_counts_json TEXT NOT NULL DEFAULT '{}' CHECK (
    json_valid(exclusion_counts_json) IS 1 AND json_type(exclusion_counts_json) IS 'object'
  ),
  common_target_games_count INTEGER NOT NULL DEFAULT 0 CHECK (common_target_games_count >= 0),
  total_prediction_count INTEGER NOT NULL DEFAULT 0 CHECK (total_prediction_count >= 0),
  target_games_count INTEGER NOT NULL DEFAULT 0 CHECK (target_games_count >= 0),
  player_count INTEGER NOT NULL DEFAULT 0 CHECK (player_count >= 0),
  mae REAL CHECK (mae IS NULL OR mae >= 0),
  mean_bias REAL,
  within_3_pct REAL CHECK (within_3_pct IS NULL OR (within_3_pct >= 0 AND within_3_pct <= 100)),
  within_5_pct REAL CHECK (within_5_pct IS NULL OR (within_5_pct >= 0 AND within_5_pct <= 100)),
  within_10_pct REAL CHECK (within_10_pct IS NULL OR (within_10_pct >= 0 AND within_10_pct <= 100)),

  -- Candidate-minus-baseline deltas on common sample (nullable when baseline absent)
  mae_delta_vs_baseline REAL,
  mean_bias_delta_vs_baseline REAL,
  within_3_delta_vs_baseline REAL CHECK (
    within_3_delta_vs_baseline IS NULL
    OR (within_3_delta_vs_baseline >= -100 AND within_3_delta_vs_baseline <= 100)
  ),
  within_5_delta_vs_baseline REAL CHECK (
    within_5_delta_vs_baseline IS NULL
    OR (within_5_delta_vs_baseline >= -100 AND within_5_delta_vs_baseline <= 100)
  ),
  within_10_delta_vs_baseline REAL CHECK (
    within_10_delta_vs_baseline IS NULL
    OR (within_10_delta_vs_baseline >= -100 AND within_10_delta_vs_baseline <= 100)
  ),

  -- Independent predicted-points vs actual-points band reconciliation
  predicted_band_total INTEGER NOT NULL DEFAULT 0 CHECK (predicted_band_total >= 0),
  actual_band_total INTEGER NOT NULL DEFAULT 0 CHECK (actual_band_total >= 0),
  predicted_bands_reconcile INTEGER NOT NULL DEFAULT 0 CHECK (predicted_bands_reconcile IN (0, 1)),
  actual_bands_reconcile INTEGER NOT NULL DEFAULT 0 CHECK (actual_bands_reconcile IN (0, 1)),

  -- Interpretation & non-PII timestamps
  small_sample_flag INTEGER NOT NULL DEFAULT 1 CHECK (small_sample_flag IN (0, 1)),
  meaningful_diff_flag INTEGER NOT NULL DEFAULT 0 CHECK (meaningful_diff_flag IN (0, 1)),
  interpretation_note TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL CHECK (created_at > 0),
  updated_at INTEGER NOT NULL CHECK (updated_at > 0),
  completed_at INTEGER CHECK (completed_at IS NULL OR completed_at > 0),
  created_by_role TEXT NOT NULL DEFAULT 'admin' CHECK (created_by_role IN ('admin', 'system')),

  CHECK (
    status NOT IN ('completed', 'rejected', 'promoted')
    OR completed_at IS NOT NULL
  )
) WITHOUT ROWID;

-- Explicit secondary index 1 of 2: Experiment History filtered by lifecycle status
CREATE INDEX IF NOT EXISTS idx_mlab_experiments_status_created
  ON mlab_experiments (status, created_at DESC);

-- Explicit secondary index 2 of 2: Experiments for a given model version
CREATE INDEX IF NOT EXISTS idx_mlab_experiments_model_ver
  ON mlab_experiments (model_version_id, created_at DESC);

-- 3. Compact Experiment Breakdown Rollups (0 secondary indexes)
--    Stores only aggregate metrics per season, season_type, predicted_band, or actual_band.
--    Predicted-points bands ('predicted_band') and actual-points bands ('actual_band')
--    are always stored as separate rows and never combined.
--    season_type = 0 represents combined scope across season types.
CREATE TABLE IF NOT EXISTS mlab_experiment_breakdowns (
  experiment_id TEXT NOT NULL CHECK (length(trim(experiment_id)) > 0),
  breakdown_type TEXT NOT NULL CHECK (
    breakdown_type IN ('season', 'season_type', 'predicted_band', 'actual_band')
  ),
  season_type INTEGER NOT NULL CHECK (season_type IN (0, 2, 3, 5)),
  bucket_key TEXT NOT NULL CHECK (length(trim(bucket_key)) > 0),
  bucket_label TEXT NOT NULL CHECK (length(trim(bucket_label)) > 0),
  prediction_count INTEGER NOT NULL CHECK (prediction_count >= 0),
  mae REAL CHECK (mae IS NULL OR mae >= 0),
  mean_bias REAL,
  within_3_pct REAL CHECK (within_3_pct IS NULL OR (within_3_pct >= 0 AND within_3_pct <= 100)),
  within_5_pct REAL CHECK (within_5_pct IS NULL OR (within_5_pct >= 0 AND within_5_pct <= 100)),
  within_10_pct REAL CHECK (within_10_pct IS NULL OR (within_10_pct >= 0 AND within_10_pct <= 100)),
  small_sample INTEGER NOT NULL DEFAULT 1 CHECK (small_sample IN (0, 1)),
  PRIMARY KEY (experiment_id, breakdown_type, season_type, bucket_key)
) WITHOUT ROWID;

-- ============================================================================
-- Database-level immutability triggers (zero extra rows written on normal ops)
-- ============================================================================

-- Prevent mutation of registered model version definitions.
CREATE TRIGGER IF NOT EXISTS trg_mlab_model_versions_no_update
BEFORE UPDATE ON mlab_model_versions
BEGIN
  SELECT RAISE(ABORT, 'mlab_model_versions rows are immutable once created');
END;

CREATE TRIGGER IF NOT EXISTS trg_mlab_model_versions_no_delete
BEFORE DELETE ON mlab_model_versions
BEGIN
  SELECT RAISE(ABORT, 'mlab_model_versions rows cannot be deleted');
END;

-- Prevent reverting a finished experiment back to 'proposed' or 'running'.
CREATE TRIGGER IF NOT EXISTS trg_mlab_experiments_no_status_reopen
BEFORE UPDATE ON mlab_experiments
WHEN OLD.status IN ('completed', 'rejected', 'promoted')
  AND NEW.status IN ('proposed', 'running')
BEGIN
  SELECT RAISE(ABORT, 'Completed experiment status cannot revert to proposed or running');
END;

-- Lock all evaluation metrics, model/baseline refs, engine/rules versions, scope,
-- dataset fingerprint, and reconciliation flags once an experiment is completed,
-- rejected, or promoted. Lifecycle metadata (experiment_name, hypothesis,
-- changes_summary, results_observations, decision_notes, updated_at, and
-- terminal status transitions) remains updatable.
CREATE TRIGGER IF NOT EXISTS trg_mlab_experiments_lock_completed_metrics
BEFORE UPDATE ON mlab_experiments
WHEN OLD.status IN ('completed', 'rejected', 'promoted')
  AND (
    NEW.experiment_id IS NOT OLD.experiment_id
    OR NEW.model_version_id IS NOT OLD.model_version_id
    OR NEW.is_benchmark_model IS NOT OLD.is_benchmark_model
    OR NEW.baseline_model_version_id IS NOT OLD.baseline_model_version_id
    OR NEW.baseline_model_id IS NOT OLD.baseline_model_id
    OR NEW.baseline_model_version IS NOT OLD.baseline_model_version
    OR NEW.baseline_config_hash IS NOT OLD.baseline_config_hash
    OR NEW.baseline_experiment_id IS NOT OLD.baseline_experiment_id
    OR NEW.evaluation_engine_version IS NOT OLD.evaluation_engine_version
    OR NEW.eligibility_rules_version IS NOT OLD.eligibility_rules_version
    OR NEW.season_years_json IS NOT OLD.season_years_json
    OR NEW.season_types_json IS NOT OLD.season_types_json
    OR NEW.includes_null_season_type IS NOT OLD.includes_null_season_type
    OR NEW.min_prior_games IS NOT OLD.min_prior_games
    OR NEW.min_prior_games_scope IS NOT OLD.min_prior_games_scope
    OR NEW.dataset_fingerprint IS NOT OLD.dataset_fingerprint
    OR NEW.dataset_row_count IS NOT OLD.dataset_row_count
    OR NEW.retrieved_records IS NOT OLD.retrieved_records
    OR NEW.eligible_records IS NOT OLD.eligible_records
    OR NEW.excluded_records IS NOT OLD.excluded_records
    OR NEW.exclusion_counts_json IS NOT OLD.exclusion_counts_json
    OR NEW.common_target_games_count IS NOT OLD.common_target_games_count
    OR NEW.total_prediction_count IS NOT OLD.total_prediction_count
    OR NEW.target_games_count IS NOT OLD.target_games_count
    OR NEW.player_count IS NOT OLD.player_count
    OR NEW.mae IS NOT OLD.mae
    OR NEW.mean_bias IS NOT OLD.mean_bias
    OR NEW.within_3_pct IS NOT OLD.within_3_pct
    OR NEW.within_5_pct IS NOT OLD.within_5_pct
    OR NEW.within_10_pct IS NOT OLD.within_10_pct
    OR NEW.mae_delta_vs_baseline IS NOT OLD.mae_delta_vs_baseline
    OR NEW.mean_bias_delta_vs_baseline IS NOT OLD.mean_bias_delta_vs_baseline
    OR NEW.within_3_delta_vs_baseline IS NOT OLD.within_3_delta_vs_baseline
    OR NEW.within_5_delta_vs_baseline IS NOT OLD.within_5_delta_vs_baseline
    OR NEW.within_10_delta_vs_baseline IS NOT OLD.within_10_delta_vs_baseline
    OR NEW.predicted_band_total IS NOT OLD.predicted_band_total
    OR NEW.actual_band_total IS NOT OLD.actual_band_total
    OR NEW.predicted_bands_reconcile IS NOT OLD.predicted_bands_reconcile
    OR NEW.actual_bands_reconcile IS NOT OLD.actual_bands_reconcile
    OR NEW.small_sample_flag IS NOT OLD.small_sample_flag
    OR NEW.meaningful_diff_flag IS NOT OLD.meaningful_diff_flag
    OR NEW.interpretation_note IS NOT OLD.interpretation_note
    OR NEW.created_at IS NOT OLD.created_at
    OR NEW.completed_at IS NOT OLD.completed_at
    OR NEW.created_by_role IS NOT OLD.created_by_role
  )
BEGIN
  SELECT RAISE(ABORT, 'Completed experiment metrics and reproducibility metadata are immutable');
END;

-- Prevent deleting completed/rejected/promoted experiment records.
CREATE TRIGGER IF NOT EXISTS trg_mlab_experiments_no_delete_completed
BEFORE DELETE ON mlab_experiments
WHEN OLD.status IN ('completed', 'rejected', 'promoted')
BEGIN
  SELECT RAISE(ABORT, 'Completed experiment records cannot be deleted');
END;

-- Prevent updating or deleting breakdown rollups belonging to finished experiments.
CREATE TRIGGER IF NOT EXISTS trg_mlab_breakdowns_no_update_completed
BEFORE UPDATE ON mlab_experiment_breakdowns
WHEN EXISTS (
  SELECT 1 FROM mlab_experiments e
  WHERE e.experiment_id = OLD.experiment_id
    AND e.status IN ('completed', 'rejected', 'promoted')
)
BEGIN
  SELECT RAISE(ABORT, 'Breakdown rollups for completed experiments are immutable');
END;

CREATE TRIGGER IF NOT EXISTS trg_mlab_breakdowns_no_delete_completed
BEFORE DELETE ON mlab_experiment_breakdowns
WHEN EXISTS (
  SELECT 1 FROM mlab_experiments e
  WHERE e.experiment_id = OLD.experiment_id
    AND e.status IN ('completed', 'rejected', 'promoted')
)
BEGIN
  SELECT RAISE(ABORT, 'Breakdown rollups for completed experiments cannot be deleted');
END;
