-- ============================================================================
-- Leg Picker Historical NBA Database — Read-Only Schema & Migration Verification
-- Target database: leg-picker-history (ce896b72-bf03-451b-ac13-0ed3149fc4be)
-- Strictly READ-ONLY: zero INSERT, UPDATE, DELETE, ALTER, or DROP statements.
-- Covers migrations 0001, 0002, 0003, and hist_schema_migrations tracking table.
-- ============================================================================

-- 1. List all non-internal tables, indexes, and triggers (compare against expected manifest)
SELECT type, name, tbl_name
FROM sqlite_master
WHERE name NOT LIKE 'sqlite_%'
ORDER BY type, name;

-- 2. Verify WITHOUT ROWID on all 12 core tables (8 hist_* + 4 mlab_*) plus tracking table
SELECT
  name,
  CASE WHEN sql LIKE '%WITHOUT ROWID%' THEN 'OK_WITHOUT_ROWID' ELSE 'MISSING_WITHOUT_ROWID' END AS rowid_check
FROM sqlite_master
WHERE type = 'table'
  AND name IN (
    'hist_teams',
    'hist_games',
    'hist_players',
    'hist_player_game_stats',
    'hist_team_game_stats',
    'hist_game_queue',
    'hist_collection_runs',
    'hist_daily_usage',
    'hist_schema_migrations',
    'mlab_model_versions',
    'mlab_experiments',
    'mlab_experiment_breakdowns',
    'mlab_daily_write_ledger'
  )
ORDER BY name;

-- 3. Inspect mlab_experiments columns (CRITICAL check before/after migration 0003!)
--    Expected added columns from 0003: request_hash, dedupe_signature, revision
--    - 0 of 3 present + 0002 complete  -> 0003 is PENDING
--    - 1 or 2 of 3 present             -> STOP: PARTIALLY APPLIED (do NOT rerun 0003)
--    - 3 of 3 present                  -> verify index, trigger, and tracking record
PRAGMA table_info(mlab_experiments);

-- 4. Verify all expected secondary and unique partial indexes
SELECT name, tbl_name, sql
FROM sqlite_master
WHERE type = 'index'
  AND name IN (
    'idx_hist_games_season_date',
    'idx_hist_pgs_player_date',
    'idx_hist_tgs_team_date',
    'idx_hist_queue_state_retry',
    'idx_mlab_experiments_status_created',
    'idx_mlab_experiments_model_ver',
    'idx_mlab_experiments_dedupe_sig'
  )
ORDER BY name;

-- 5. Verify UNIQUE constraint autoindex on mlab_model_versions (model_id, config_hash)
PRAGMA index_list(mlab_model_versions);

-- 6. Verify all 8 Model Lab immutability & write-safety triggers
SELECT name, tbl_name
FROM sqlite_master
WHERE type = 'trigger'
  AND name IN (
    'trg_mlab_model_versions_no_update',
    'trg_mlab_model_versions_no_delete',
    'trg_mlab_experiments_no_status_reopen',
    'trg_mlab_experiments_lock_completed_metrics',
    'trg_mlab_experiments_no_delete_completed',
    'trg_mlab_breakdowns_no_update_completed',
    'trg_mlab_breakdowns_no_delete_completed',
    'trg_mlab_experiments_lock_safety_cols'
  )
ORDER BY name;

-- 7. Read recorded migration tracking entries (if hist_schema_migrations exists)
SELECT migration_name, checksum_sha256, status, applied_at, statement_count, execution_mode
FROM hist_schema_migrations
ORDER BY migration_name;
