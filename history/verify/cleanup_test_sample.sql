-- ============================================================================
-- Leg Picker Historical NBA Database: Phase 3B Test-Sample Cleanup SQL
-- Target database ONLY: leg-picker-history (ce896b72-bf03-451b-ac13-0ed3149fc4be)
-- Protected live database (NEVER RUN HERE): leg-picker-push (99dc6e92-c0f8-457c-8422-e392b93c21d4)
-- ============================================================================
-- SAFETY CHECK BEFORE EXECUTING:
--   1. Confirm Cloudflare Dashboard header reads "leg-picker-history".
--   2. Confirm database ID is ce896b72-bf03-451b-ac13-0ed3149fc4be.
--   3. Confirm table list shows ONLY hist_* tables (zero live tables).
--
-- Choose Option A (targeted removal of the 6 curated test event IDs) OR
-- Option B (full wipe of all rows in all 8 hist_* tables after a test run).
-- Neither option drops tables or affects leg-picker-push in any way.
-- ============================================================================

-- ---- OPTION A: Targeted cleanup of curated test_sample event IDs ----
-- Replace or extend the event_id list if you tested extra IDs via --event-ids.

-- Preview counts first (read-only)
SELECT 'hist_player_game_stats' AS tbl, COUNT(*) AS matching_rows
FROM hist_player_game_stats
WHERE event_id IN ('401360460', '401442535', '401585183', '401607495', '401704921', '401705090')
UNION ALL
SELECT 'hist_team_game_stats', COUNT(*)
FROM hist_team_game_stats
WHERE event_id IN ('401360460', '401442535', '401585183', '401607495', '401704921', '401705090')
UNION ALL
SELECT 'hist_games', COUNT(*)
FROM hist_games
WHERE event_id IN ('401360460', '401442535', '401585183', '401607495', '401704921', '401705090')
UNION ALL
SELECT 'hist_game_queue', COUNT(*)
FROM hist_game_queue
WHERE event_id IN ('401360460', '401442535', '401585183', '401607495', '401704921', '401705090');

-- Uncomment to execute targeted deletes (child rows first):
-- DELETE FROM hist_player_game_stats
-- WHERE event_id IN ('401360460', '401442535', '401585183', '401607495', '401704921', '401705090');
--
-- DELETE FROM hist_team_game_stats
-- WHERE event_id IN ('401360460', '401442535', '401585183', '401607495', '401704921', '401705090');
--
-- DELETE FROM hist_games
-- WHERE event_id IN ('401360460', '401442535', '401585183', '401607495', '401704921', '401705090');
--
-- DELETE FROM hist_game_queue
-- WHERE event_id IN ('401360460', '401442535', '401585183', '401607495', '401704921', '401705090');
--
-- -- Remove orphaned players/teams left with zero remaining game references:
-- DELETE FROM hist_players
-- WHERE NOT EXISTS (
--   SELECT 1 FROM hist_player_game_stats p WHERE p.player_id = hist_players.player_id
-- );
--
-- DELETE FROM hist_teams
-- WHERE NOT EXISTS (
--   SELECT 1 FROM hist_games g
--   WHERE g.home_team_id = hist_teams.team_id OR g.away_team_id = hist_teams.team_id
-- );

-- ---- OPTION B: Full reset of all test data across all 8 hist_* tables ----
-- Note: Keep hist_daily_usage intact until after 00:00 UTC if you want the
-- collector to continue honoring today's already-consumed D1 write quota!
--
-- DELETE FROM hist_player_game_stats;
-- DELETE FROM hist_team_game_stats;
-- DELETE FROM hist_games;
-- DELETE FROM hist_players;
-- DELETE FROM hist_teams;
-- DELETE FROM hist_game_queue;
-- DELETE FROM hist_collection_runs;
-- -- Only clear hist_daily_usage on a future UTC day or when intentionally resetting:
-- -- DELETE FROM hist_daily_usage;
