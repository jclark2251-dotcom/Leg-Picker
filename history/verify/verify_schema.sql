-- ============================================================================
-- Leg Picker Historical NBA Database: Read-Only Verification Suite
-- Target database: leg-picker-history (ce896b72-bf03-451b-ac13-0ed3149fc4be)
-- Protected live database (NEVER RUN HERE): leg-picker-push (99dc6e92-c0f8-457c-8422-e392b93c21d4)
-- Safe to run repeatedly — contains ZERO write statements.
-- Mobile note: Cloudflare D1 Dashboard Console may display only one result
--   grid at a time; run numbered sections individually if needed on iPhone.
-- ============================================================================

-- 1. Confirm exactly 8 hist_* tables exist (and no unexpected live tables)
SELECT name, type
FROM sqlite_master
WHERE type = 'table'
  AND name NOT LIKE 'sqlite_%'
  AND name NOT LIKE '_cf_%'
ORDER BY name;
-- Expected: 8 rows (alphabetical):
--   hist_collection_runs
--   hist_daily_usage
--   hist_game_queue
--   hist_games
--   hist_player_game_stats
--   hist_players
--   hist_team_game_stats
--   hist_teams

-- 2. Confirm all 8 tables are WITHOUT ROWID
SELECT name, sql
FROM sqlite_master
WHERE type = 'table'
  AND name LIKE 'hist_%'
ORDER BY name;
-- Expected: every table DDL ends with "WITHOUT ROWID"

-- 3. Confirm exactly 4 explicit secondary indexes exist (no unintended autoindexes)
SELECT name, tbl_name, sql
FROM sqlite_master
WHERE type = 'index'
  AND tbl_name LIKE 'hist_%'
  AND name NOT LIKE 'sqlite_%'
ORDER BY tbl_name, name;
-- Expected: 4 rows (ordered by tbl_name, name):
--   idx_hist_queue_state_retry  (hist_game_queue)
--   idx_hist_games_season_date  (hist_games)
--   idx_hist_pgs_player_date    (hist_player_game_stats)
--   idx_hist_tgs_team_date      (hist_team_game_stats)

-- 4. Confirm ZERO sqlite_autoindex_* structures on hist_* tables
--    (Proof that WITHOUT ROWID eliminated hidden PK autoindexes)
SELECT name, tbl_name
FROM sqlite_master
WHERE type = 'index'
  AND tbl_name LIKE 'hist_%'
  AND name LIKE 'sqlite_autoindex_%';
-- Expected: 0 rows

-- 5. Confirm primary keys (pk column order > 0) for all 8 tables
SELECT 'hist_teams' AS tbl, cid, name, type, "notnull", pk FROM pragma_table_info('hist_teams') WHERE pk > 0
UNION ALL
SELECT 'hist_games', cid, name, type, "notnull", pk FROM pragma_table_info('hist_games') WHERE pk > 0
UNION ALL
SELECT 'hist_players', cid, name, type, "notnull", pk FROM pragma_table_info('hist_players') WHERE pk > 0
UNION ALL
SELECT 'hist_player_game_stats', cid, name, type, "notnull", pk FROM pragma_table_info('hist_player_game_stats') WHERE pk > 0
UNION ALL
SELECT 'hist_team_game_stats', cid, name, type, "notnull", pk FROM pragma_table_info('hist_team_game_stats') WHERE pk > 0
UNION ALL
SELECT 'hist_game_queue', cid, name, type, "notnull", pk FROM pragma_table_info('hist_game_queue') WHERE pk > 0
UNION ALL
SELECT 'hist_collection_runs', cid, name, type, "notnull", pk FROM pragma_table_info('hist_collection_runs') WHERE pk > 0
UNION ALL
SELECT 'hist_daily_usage', cid, name, type, "notnull", pk FROM pragma_table_info('hist_daily_usage') WHERE pk > 0
ORDER BY tbl, pk;
-- Expected composite PKs:
--   hist_player_game_stats: (1) event_id, (2) player_id
--   hist_team_game_stats:   (1) event_id, (2) team_id

-- 6. Confirm all 17 player numeric stat columns are nullable (notnull = 0)
SELECT name, type, "notnull", dflt_value
FROM pragma_table_info('hist_player_game_stats')
WHERE name IN (
  'min', 'pts', 'fgm', 'fga', 'tpm', 'tpa', 'ftm', 'fta',
  'reb', 'oreb', 'dreb', 'ast', 'tov', 'stl', 'blk', 'pf', 'plus_minus'
)
ORDER BY cid;
-- Expected: 17 rows, ALL with notnull = 0 and dflt_value IS NULL

-- 6b. Confirm structural & value completeness columns on hist_player_game_stats
SELECT name, type, "notnull", dflt_value
FROM pragma_table_info('hist_player_game_stats')
WHERE name IN (
  'stats_complete', 'values_complete', 'missing_required_fields', 'missing_optional_fields'
)
ORDER BY cid;
-- Expected: 4 rows, ALL with notnull = 1:
--   stats_complete           INTEGER  notnull=1  dflt_value=NULL
--   values_complete          INTEGER  notnull=1  dflt_value=NULL
--   missing_required_fields  TEXT     notnull=1  dflt_value='[]'
--   missing_optional_fields  TEXT     notnull=1  dflt_value='[]'

-- 6c. Inspect key CHECK constraint presence in DDL (hist_games & hist_player_game_stats)
SELECT name, sql
FROM sqlite_master
WHERE type = 'table'
  AND name IN ('hist_games', 'hist_player_game_stats')
ORDER BY name;
-- Confirm DDL contains:
--   hist_games:
--     CHECK (completed IS 0 OR status_name IS 'STATUS_FINAL')
--     CHECK (home_team_id <> away_team_id)
--   hist_player_game_stats:
--     json_valid/json_type array checks on missing_required_fields & missing_optional_fields
--     structural vs value completeness CHECK constraints
--     NULL-safe player_status 'played' and 'dnp' CHECK constraints (all 17 stats IS NULL)

-- 7. Confirm query plans use indexes (no full table scan on hist_player_game_stats)
EXPLAIN QUERY PLAN
SELECT * FROM hist_games
WHERE season_year = 2022 AND season_type = 2
ORDER BY game_date_utc;
-- Expected: USING INDEX idx_hist_games_season_date

EXPLAIN QUERY PLAN
SELECT * FROM hist_player_game_stats
WHERE player_id = '3149673'
ORDER BY game_date_utc DESC
LIMIT 25;
-- Expected: USING INDEX idx_hist_pgs_player_date

EXPLAIN QUERY PLAN
SELECT g.event_id, p.*
FROM hist_games g
JOIN hist_player_game_stats p ON p.event_id = g.event_id
WHERE g.season_year = 2022 AND g.season_type = 2;
-- Expected: SEARCH g USING INDEX idx_hist_games_season_date; SEARCH p USING PRIMARY KEY (event_id=?)

EXPLAIN QUERY PLAN
SELECT * FROM hist_team_game_stats
WHERE team_id = '13'
ORDER BY game_date_utc DESC
LIMIT 25;
-- Expected: USING INDEX idx_hist_tgs_team_date

EXPLAIN QUERY PLAN
SELECT * FROM hist_game_queue
WHERE state IN ('pending', 'error') AND next_retry_at <= 0
ORDER BY next_retry_at ASC
LIMIT 20;
-- Expected: USING INDEX idx_hist_queue_state_retry

-- 8. Post-import data integrity checks (run after Phase 3 / Phase 4 imports)
-- 8a. Games by season and type
SELECT season_year, season_type, is_cup_final, COUNT(*) AS games
FROM hist_games
GROUP BY season_year, season_type, is_cup_final
ORDER BY season_year, season_type, is_cup_final;

-- 8b. Verify zero non-final / postponed games were imported
SELECT COUNT(*) AS bad_nonfinal_games
FROM hist_games
WHERE completed <> 1 OR status_name <> 'STATUS_FINAL';
-- Expected: 0

-- 8c. Verify zero player rows violate classification expectations (ALL 17 stats checked for DNP)
SELECT player_status, stats_complete, values_complete, COUNT(*) AS rows
FROM hist_player_game_stats
GROUP BY player_status, stats_complete, values_complete
ORDER BY player_status, stats_complete, values_complete;

SELECT COUNT(*) AS bad_classification_rows
FROM hist_player_game_stats
WHERE (
    player_status IS 'played'
    AND (
      did_not_play IS NOT 0
      OR stats_complete IS NOT 1
      OR min IS NULL
      OR min <= 0
      OR raw_reason IS NOT NULL
    )
  )
  OR (
    player_status IS 'dnp'
    AND (
      did_not_play IS NOT 1
      OR stats_complete IS NOT 0
      OR values_complete IS NOT 0
      OR CASE
           WHEN json_valid(missing_required_fields) IS 1 AND json_type(missing_required_fields) IS 'array'
           THEN json_array_length(missing_required_fields)
           ELSE -1
         END IS NOT 0
      OR CASE
           WHEN json_valid(missing_optional_fields) IS 1 AND json_type(missing_optional_fields) IS 'array'
           THEN json_array_length(missing_optional_fields)
           ELSE -1
         END IS NOT 0
      OR min IS NOT NULL OR pts IS NOT NULL
      OR fgm IS NOT NULL OR fga IS NOT NULL
      OR tpm IS NOT NULL OR tpa IS NOT NULL
      OR ftm IS NOT NULL OR fta IS NOT NULL
      OR reb IS NOT NULL OR oreb IS NOT NULL OR dreb IS NOT NULL
      OR ast IS NOT NULL OR tov IS NOT NULL
      OR stl IS NOT NULL OR blk IS NOT NULL
      OR pf IS NOT NULL OR plus_minus IS NOT NULL
    )
  );
-- Expected: 0

-- 8c-2. Verify separate structural vs value completeness consistency
SELECT COUNT(*) AS bad_completeness_rows
FROM hist_player_game_stats
WHERE (values_complete IS 1 AND stats_complete IS NOT 1)
   OR (
        values_complete IS 1
        AND CASE
              WHEN json_valid(missing_required_fields) IS 1 AND json_type(missing_required_fields) IS 'array'
              THEN json_array_length(missing_required_fields)
              ELSE -1
            END IS NOT 0
      )
   OR (
        stats_complete IS 1 AND values_complete IS 0
        AND CASE
              WHEN json_valid(missing_required_fields) IS 1 AND json_type(missing_required_fields) IS 'array'
              THEN json_array_length(missing_required_fields)
              ELSE 0
            END = 0
      )
   OR (
        stats_complete IS 0
        AND (
          CASE
            WHEN json_valid(missing_required_fields) IS 1 AND json_type(missing_required_fields) IS 'array'
            THEN json_array_length(missing_required_fields)
            ELSE -1
          END IS NOT 0
          OR CASE
               WHEN json_valid(missing_optional_fields) IS 1 AND json_type(missing_optional_fields) IS 'array'
               THEN json_array_length(missing_optional_fields)
               ELSE -1
             END IS NOT 0
        )
      );
-- Expected: 0

-- 8c-3. Verify JSON array validity and non-empty string elements on missing-field columns
SELECT COUNT(*) AS invalid_missing_field_json_rows
FROM hist_player_game_stats
WHERE CASE
        WHEN json_valid(missing_required_fields) IS 1 AND json_type(missing_required_fields) IS 'array'
        THEN EXISTS (
          SELECT 1 FROM json_each(missing_required_fields)
          WHERE type IS NOT 'text' OR length(trim(value)) = 0
        )
        ELSE 1
      END = 1
   OR CASE
        WHEN json_valid(missing_optional_fields) IS 1 AND json_type(missing_optional_fields) IS 'array'
        THEN EXISTS (
          SELECT 1 FROM json_each(missing_optional_fields)
          WHERE type IS NOT 'text' OR length(trim(value)) = 0
        )
        ELSE 1
      END = 1;
-- Expected: 0

-- 8d. Orphan checks (logical FK integrity)
SELECT 'games_missing_team' AS check_name, COUNT(*) AS orphans
FROM hist_games g
WHERE NOT EXISTS (SELECT 1 FROM hist_teams t WHERE t.team_id = g.home_team_id)
   OR NOT EXISTS (SELECT 1 FROM hist_teams t WHERE t.team_id = g.away_team_id)
UNION ALL
SELECT 'pgs_missing_game', COUNT(*)
FROM hist_player_game_stats p
WHERE NOT EXISTS (SELECT 1 FROM hist_games g WHERE g.event_id = p.event_id)
UNION ALL
SELECT 'pgs_missing_player', COUNT(*)
FROM hist_player_game_stats p
WHERE NOT EXISTS (SELECT 1 FROM hist_players pl WHERE pl.player_id = p.player_id)
UNION ALL
SELECT 'tgs_missing_game', COUNT(*)
FROM hist_team_game_stats ts
WHERE NOT EXISTS (SELECT 1 FROM hist_games g WHERE g.event_id = ts.event_id);
-- Expected: all 0

-- 8e. Daily D1 row-write usage audit
SELECT day_utc, rows_written_actual, games_imported, last_batch_rows_written
FROM hist_daily_usage
ORDER BY day_utc DESC
LIMIT 14;
