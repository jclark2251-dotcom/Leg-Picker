-- ============================================================================
-- Leg Picker Historical NBA Database: Initial Schema (Phase 3A Preparation)
-- Target database: leg-picker-history (ce896b72-bf03-451b-ac13-0ed3149fc4be)
-- Protected live database (HARD BLOCKLIST — NEVER MODIFY):
--   leg-picker-push (99dc6e92-c0f8-457c-8422-e392b93c21d4)
-- Status: LOCAL PREPARATION ONLY — do NOT execute remotely until approved.
-- ============================================================================
-- Design invariants:
--   * Exactly 8 tables, all WITHOUT ROWID (eliminates hidden rowid + PK autoindex).
--   * Exactly 4 secondary indexes total (minimizes D1 rows_written and storage).
--   * Nullable numeric columns for all boxscore stats (never coerce missing to 0).
--   * Season-year convention (matches ESPN header.season.year): ending year:
--       2021-22 -> 2022 | 2022-23 -> 2023 | 2023-24 -> 2024
--       2024-25 -> 2025 | 2025-26 -> 2026
--   * Separate structural vs statistical completeness on hist_player_game_stats:
--       - stats_complete          : structureComplete (labels/stats length aligned)
--       - values_complete         : structureComplete AND all required stats valid
--       - missing_required_fields : JSON array of missing/malformed required keys
--       - missing_optional_fields : JSON array of missing/malformed optional keys
--   * NULL-safe CHECK constraints (using IS / IS NULL / IS NOT NULL because
--     SQLite CHECK passes on NULL) enforce finality & player classification:
--       - 'played'  : did_not_play IS 0, stats_complete IS 1, min > 0, raw_reason IS NULL
--                     (values_complete may be 0 if a required stat is missing/malformed)
--       - 'dnp'     : did_not_play IS 1, stats_complete IS 0, values_complete IS 0,
--                     empty missing-field JSON arrays, all 17 numeric stats IS NULL
--       - 'unknown' : contradictory or incomplete rows (raw_reason / min_raw retained)
--   * No Odds API dependencies and no live Worker table references.
-- ============================================================================

-- 1. Teams (~30 rows, 0 secondary indexes)
CREATE TABLE IF NOT EXISTS hist_teams (
  team_id TEXT NOT NULL PRIMARY KEY,          -- ESPN team ID (e.g. '13')
  abbr TEXT NOT NULL,                         -- e.g. 'LAL'
  display_name TEXT NOT NULL,                 -- e.g. 'Los Angeles Lakers'
  slug TEXT,                                  -- e.g. 'los-angeles-lakers' (nullable)
  updated_at INTEGER NOT NULL                 -- Unix epoch ms
) WITHOUT ROWID;

-- 2. Games (~6,608 rows for 5 seasons, 1 secondary index)
-- Logical refs: home_team_id, away_team_id, winner_team_id -> hist_teams.team_id
CREATE TABLE IF NOT EXISTS hist_games (
  event_id TEXT NOT NULL PRIMARY KEY,         -- ESPN event ID
  game_date_utc TEXT NOT NULL,                -- header.competitions[0].date (ISO 8601 UTC)
  game_day_us TEXT NOT NULL CHECK (length(game_day_us) = 10), -- YYYY-MM-DD
  season_year INTEGER NOT NULL CHECK (season_year >= 2000 AND season_year <= 2100), -- ending year from header.season.year (2021-22 = 2022 .. 2025-26 = 2026)
  season_type INTEGER NOT NULL CHECK (season_type IN (2, 3, 5)), -- 2=regular, 3=playoff, 5=playin
  is_cup_final INTEGER NOT NULL DEFAULT 0 CHECK (is_cup_final IN (0, 1)), -- 1=NBA Cup / In-Season Final
  home_team_id TEXT NOT NULL,
  away_team_id TEXT NOT NULL,
  home_score INTEGER CHECK (home_score IS NULL OR home_score >= 0),
  away_score INTEGER CHECK (away_score IS NULL OR away_score >= 0),
  margin INTEGER CHECK (margin IS NULL OR margin >= 0), -- abs(home_score - away_score)
  winner_team_id TEXT,                        -- nullable if unavailable/tie
  status_name TEXT NOT NULL,                  -- e.g. 'STATUS_FINAL'
  status_state TEXT NOT NULL,                 -- e.g. 'post'
  completed INTEGER NOT NULL CHECK (completed IN (0, 1)),
  game_note TEXT,                             -- header.gameNote when present (nullable)
  series_desc TEXT,                           -- playoff series description when present (nullable)
  source TEXT NOT NULL DEFAULT 'espn_summary',
  parser_version INTEGER NOT NULL DEFAULT 1 CHECK (parser_version >= 1),
  revision INTEGER NOT NULL DEFAULT 1 CHECK (revision >= 1), -- incremented on post-final stat correction
  collected_at INTEGER NOT NULL,              -- initial import epoch ms (preserved on updates)
  updated_at INTEGER NOT NULL,                -- last modification epoch ms
  CHECK (home_team_id <> away_team_id),
  -- Prevent STATUS_POSTPONED (which carries state='post') from ever being saved as completed=1
  CHECK (completed IS 0 OR status_name IS 'STATUS_FINAL')
) WITHOUT ROWID;

-- Secondary index 1 of 4
CREATE INDEX IF NOT EXISTS idx_hist_games_season_date
  ON hist_games (season_year, season_type, game_date_utc);

-- 3. Players (~1,100–1,400 rows across 5 seasons, 0 secondary indexes)
-- Logical ref: last_team_id -> hist_teams.team_id
-- Authoritative historical team per game lives in hist_player_game_stats.team_id.
CREATE TABLE IF NOT EXISTS hist_players (
  player_id TEXT NOT NULL PRIMARY KEY,        -- ESPN athlete ID
  full_name TEXT NOT NULL,                    -- displayName
  position TEXT,                              -- e.g. 'G', 'F', 'C' (nullable)
  last_team_id TEXT,                          -- convenience only; only advance if game_date_utc newer
  last_game_date TEXT,                        -- ISO 8601 UTC of most recent game seen
  updated_at INTEGER NOT NULL
) WITHOUT ROWID;

-- 4. Player Game Statistics (~178,400 rows for 5 seasons, 1 secondary index)
-- Logical refs:
--   event_id -> hist_games.event_id
--   player_id -> hist_players.player_id
--   team_id, opp_team_id -> hist_teams.team_id
-- Clustered by (event_id, player_id) so season queries via hist_games PK-prefix lookup stay fast.
CREATE TABLE IF NOT EXISTS hist_player_game_stats (
  event_id TEXT NOT NULL,
  player_id TEXT NOT NULL,
  team_id TEXT NOT NULL,
  opp_team_id TEXT NOT NULL,
  is_home INTEGER NOT NULL CHECK (is_home IN (0, 1)),
  game_date_utc TEXT NOT NULL,                -- denormalized for chronological player queries
  season_year INTEGER NOT NULL CHECK (season_year >= 2000 AND season_year <= 2100),
  season_type INTEGER NOT NULL CHECK (season_type IN (2, 3, 5)),
  -- Classification fields (never use espn_active_flag to infer availability)
  player_status TEXT NOT NULL CHECK (player_status IN ('played', 'dnp', 'unknown')),
  did_not_play INTEGER CHECK (did_not_play IS NULL OR did_not_play IN (0, 1)),
  starter INTEGER CHECK (starter IS NULL OR starter IN (0, 1)),
  ejected INTEGER CHECK (ejected IS NULL OR ejected IN (0, 1)),
  espn_active_flag INTEGER CHECK (espn_active_flag IS NULL OR espn_active_flag IN (0, 1)),
  raw_reason TEXT,                            -- NULL for 'played'; stored only for 'dnp'/'unknown'
  min_raw TEXT,                               -- stored only when non-standard (e.g. '--', '0', malformed)
  stats_complete INTEGER NOT NULL CHECK (stats_complete IN (0, 1)), -- parser structureComplete
  values_complete INTEGER NOT NULL CHECK (values_complete IN (0, 1)), -- parser valuesComplete
  missing_required_fields TEXT NOT NULL DEFAULT '[]' CHECK (
    json_valid(missing_required_fields) IS 1 AND json_type(missing_required_fields) IS 'array'
  ), -- JSON array string matching parser missingRequiredFields
  missing_optional_fields TEXT NOT NULL DEFAULT '[]' CHECK (
    json_valid(missing_optional_fields) IS 1 AND json_type(missing_optional_fields) IS 'array'
  ), -- JSON array string matching parser missingOptionalFields
  -- 17 nullable numeric boxscore stats (never coerce missing / '--' to 0)
  min REAL CHECK (min IS NULL OR min >= 0),
  pts INTEGER CHECK (pts IS NULL OR pts >= 0),
  fgm INTEGER CHECK (fgm IS NULL OR fgm >= 0),
  fga INTEGER CHECK (fga IS NULL OR fga >= 0),
  tpm INTEGER CHECK (tpm IS NULL OR tpm >= 0),
  tpa INTEGER CHECK (tpa IS NULL OR tpa >= 0),
  ftm INTEGER CHECK (ftm IS NULL OR ftm >= 0),
  fta INTEGER CHECK (fta IS NULL OR fta >= 0),
  reb INTEGER CHECK (reb IS NULL OR reb >= 0),
  oreb INTEGER CHECK (oreb IS NULL OR oreb >= 0),
  dreb INTEGER CHECK (dreb IS NULL OR dreb >= 0),
  ast INTEGER CHECK (ast IS NULL OR ast >= 0),
  tov INTEGER CHECK (tov IS NULL OR tov >= 0),
  stl INTEGER CHECK (stl IS NULL OR stl >= 0),
  blk INTEGER CHECK (blk IS NULL OR blk >= 0),
  pf INTEGER CHECK (pf IS NULL OR pf >= 0),
  plus_minus INTEGER,                         -- signed integer (+7 -> 7, -4 -> -4, '--' -> NULL)
  collected_at INTEGER NOT NULL,              -- initial import epoch ms (preserved on updates)
  updated_at INTEGER NOT NULL,                -- last modification epoch ms
  PRIMARY KEY (event_id, player_id),
  CHECK (team_id <> opp_team_id),
  -- Structural vs statistical completeness invariants (match src/lib/espnBoxscoreParser.ts)
  CHECK (values_complete IS 0 OR stats_complete IS 1),
  CHECK (values_complete IS 0 OR json_array_length(missing_required_fields) IS 0),
  CHECK (
    stats_complete IS 0
    OR values_complete IS 1
    OR json_array_length(missing_required_fields) > 0
  ),
  CHECK (
    stats_complete IS 1
    OR (
      json_array_length(missing_required_fields) IS 0
      AND json_array_length(missing_optional_fields) IS 0
    )
  ),
  -- Enforce approved classification rules using strictly NULL-safe IS / IS NULL checks
  -- (plain '=' evaluates to NULL when did_not_play is NULL, which SQLite CHECK allows):
  -- Note: 'played' requires structural alignment (stats_complete IS 1) and min > 0,
  --       while values_complete may be 0 if a required stat was missing/malformed.
  CHECK (
    player_status IS NOT 'played'
    OR (
      did_not_play IS 0
      AND stats_complete IS 1
      AND min IS NOT NULL
      AND min > 0
      AND raw_reason IS NULL
    )
  ),
  CHECK (
    player_status IS NOT 'dnp'
    OR (
      did_not_play IS 1
      AND stats_complete IS 0
      AND values_complete IS 0
      AND json_array_length(missing_required_fields) IS 0
      AND json_array_length(missing_optional_fields) IS 0
      AND min IS NULL AND pts IS NULL
      AND fgm IS NULL AND fga IS NULL
      AND tpm IS NULL AND tpa IS NULL
      AND ftm IS NULL AND fta IS NULL
      AND reb IS NULL AND oreb IS NULL AND dreb IS NULL
      AND ast IS NULL AND tov IS NULL
      AND stl IS NULL AND blk IS NULL
      AND pf IS NULL AND plus_minus IS NULL
    )
  )
) WITHOUT ROWID;

-- Secondary index 2 of 4
CREATE INDEX IF NOT EXISTS idx_hist_pgs_player_date
  ON hist_player_game_stats (player_id, game_date_utc DESC);

-- 5. Team Game Statistics (~13,216 rows for 5 seasons, 1 secondary index)
-- Captures ESPN's 23 official boxscore.teams fields (incl. teamTurnovers != sum of player turnovers).
-- Logical refs:
--   event_id -> hist_games.event_id
--   team_id, opp_team_id -> hist_teams.team_id
CREATE TABLE IF NOT EXISTS hist_team_game_stats (
  event_id TEXT NOT NULL,
  team_id TEXT NOT NULL,
  opp_team_id TEXT NOT NULL,
  is_home INTEGER NOT NULL CHECK (is_home IN (0, 1)),
  game_date_utc TEXT NOT NULL,
  season_year INTEGER NOT NULL CHECK (season_year >= 2000 AND season_year <= 2100),
  season_type INTEGER NOT NULL CHECK (season_type IN (2, 3, 5)),
  points_for INTEGER CHECK (points_for IS NULL OR points_for >= 0),
  points_against INTEGER CHECK (points_against IS NULL OR points_against >= 0),
  fgm INTEGER CHECK (fgm IS NULL OR fgm >= 0),
  fga INTEGER CHECK (fga IS NULL OR fga >= 0),
  fg_pct REAL CHECK (fg_pct IS NULL OR (fg_pct >= 0 AND fg_pct <= 100)),
  tpm INTEGER CHECK (tpm IS NULL OR tpm >= 0),
  tpa INTEGER CHECK (tpa IS NULL OR tpa >= 0),
  tp_pct REAL CHECK (tp_pct IS NULL OR (tp_pct >= 0 AND tp_pct <= 100)),
  ftm INTEGER CHECK (ftm IS NULL OR ftm >= 0),
  fta INTEGER CHECK (fta IS NULL OR fta >= 0),
  ft_pct REAL CHECK (ft_pct IS NULL OR (ft_pct >= 0 AND ft_pct <= 100)),
  reb INTEGER CHECK (reb IS NULL OR reb >= 0),
  oreb INTEGER CHECK (oreb IS NULL OR oreb >= 0),
  dreb INTEGER CHECK (dreb IS NULL OR dreb >= 0),
  ast INTEGER CHECK (ast IS NULL OR ast >= 0),
  stl INTEGER CHECK (stl IS NULL OR stl >= 0),
  blk INTEGER CHECK (blk IS NULL OR blk >= 0),
  player_turnovers INTEGER CHECK (player_turnovers IS NULL OR player_turnovers >= 0),
  team_turnovers INTEGER CHECK (team_turnovers IS NULL OR team_turnovers >= 0),
  total_turnovers INTEGER CHECK (total_turnovers IS NULL OR total_turnovers >= 0),
  fouls INTEGER CHECK (fouls IS NULL OR fouls >= 0),
  technical_fouls INTEGER CHECK (technical_fouls IS NULL OR technical_fouls >= 0),
  total_technical_fouls INTEGER CHECK (total_technical_fouls IS NULL OR total_technical_fouls >= 0),
  flagrant_fouls INTEGER CHECK (flagrant_fouls IS NULL OR flagrant_fouls >= 0),
  turnover_points INTEGER CHECK (turnover_points IS NULL OR turnover_points >= 0),
  fast_break_points INTEGER CHECK (fast_break_points IS NULL OR fast_break_points >= 0),
  points_in_paint INTEGER CHECK (points_in_paint IS NULL OR points_in_paint >= 0),
  largest_lead INTEGER CHECK (largest_lead IS NULL OR largest_lead >= 0),
  collected_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (event_id, team_id),
  CHECK (team_id <> opp_team_id)
) WITHOUT ROWID;

-- Secondary index 3 of 4
CREATE INDEX IF NOT EXISTS idx_hist_tgs_team_date
  ON hist_team_game_stats (team_id, game_date_utc DESC);

-- 6. Collection Queue (~6,608 rows for 5 seasons, 1 secondary index)
-- Tracks discovery, retries, postponements, and resumable state.
CREATE TABLE IF NOT EXISTS hist_game_queue (
  event_id TEXT NOT NULL PRIMARY KEY,
  discovered_season_year INTEGER CHECK (
    discovered_season_year IS NULL OR (discovered_season_year >= 2000 AND discovered_season_year <= 2100)
  ),
  discovered_season_type INTEGER CHECK (
    discovered_season_type IS NULL OR discovered_season_type IN (2, 3, 5)
  ),
  scheduled_date_utc TEXT,
  schedule_status TEXT,                       -- e.g. 'STATUS_FINAL', 'STATUS_POSTPONED'
  state TEXT NOT NULL DEFAULT 'pending' CHECK (
    state IN ('pending', 'imported', 'skipped_nonfinal', 'error', 'permanent_error')
  ),
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  last_http_status INTEGER,
  last_error TEXT,
  next_retry_at INTEGER NOT NULL DEFAULT 0 CHECK (next_retry_at >= 0),
  updated_at INTEGER NOT NULL
) WITHOUT ROWID;

-- Secondary index 4 of 4
CREATE INDEX IF NOT EXISTS idx_hist_queue_state_retry
  ON hist_game_queue (state, next_retry_at);

-- 7. Collection Runs Audit Log (0 secondary indexes)
CREATE TABLE IF NOT EXISTS hist_collection_runs (
  run_id TEXT NOT NULL PRIMARY KEY,
  mode TEXT NOT NULL CHECK (mode IN ('discover', 'backfill', 'daily', 'retry', 'recheck')),
  started_at INTEGER NOT NULL,
  finished_at INTEGER,
  games_discovered INTEGER NOT NULL DEFAULT 0 CHECK (games_discovered >= 0),
  games_imported INTEGER NOT NULL DEFAULT 0 CHECK (games_imported >= 0),
  games_skipped INTEGER NOT NULL DEFAULT 0 CHECK (games_skipped >= 0),
  games_errored INTEGER NOT NULL DEFAULT 0 CHECK (games_errored >= 0),
  rows_written_actual INTEGER NOT NULL DEFAULT 0 CHECK (rows_written_actual >= 0), -- sum of D1 meta.rows_written
  status TEXT NOT NULL CHECK (
    status IN ('running', 'completed', 'paused_quota', 'paused_rate_limit', 'failed')
  )
) WITHOUT ROWID;

-- 8. Daily D1 Row-Write Budget Tracker (0 secondary indexes)
-- Persists conservative pre-debited and reconciled D1 row-write totals per UTC day.
-- Actual D1 meta.rows_written metering must be verified in live Phase 3 testing (not assumed from simulations).
CREATE TABLE IF NOT EXISTS hist_daily_usage (
  day_utc TEXT NOT NULL PRIMARY KEY CHECK (length(day_utc) = 10), -- YYYY-MM-DD (UTC)
  rows_written_actual INTEGER NOT NULL DEFAULT 0 CHECK (rows_written_actual >= 0),
  games_imported INTEGER NOT NULL DEFAULT 0 CHECK (games_imported >= 0),
  last_batch_rows_written INTEGER NOT NULL DEFAULT 0 CHECK (last_batch_rows_written >= 0),
  updated_at INTEGER NOT NULL
) WITHOUT ROWID;
