# Leg Picker Historical NBA Database — Phase 3A Setup & Operations Guide

> **Status: Local Schema Preparation Complete — Remote SQL Not Yet Applied.**  
> The empty database **`leg-picker-history`** (`ce896b72-bf03-451b-ac13-0ed3149fc4be`) exists in Cloudflare, but **do not** apply `0001_initial_schema.sql`, create API tokens/secrets, or activate the GitHub Actions workflow until explicitly approved.

This directory is **completely isolated** from the live Leg Picker system:

| Role | Database Name | Database ID (UUID) | Status |
| :--- | :--- | :--- | :--- |
| **Protected live DB (HARD BLOCKLIST)** | `leg-picker-push` | `99dc6e92-c0f8-457c-8422-e392b93c21d4` | Bound as `DB` in `wrangler.jsonc` — **never modify** |
| **Historical DB (target)** | `leg-picker-history` | `ce896b72-bf03-451b-ac13-0ed3149fc4be` | Created empty — **no `HISTORY_DB` binding in `wrangler.jsonc`** |

- Zero Odds API dependencies.
- **No `HISTORY_DB` binding is needed** to apply or verify SQL through the Cloudflare Dashboard Console. Keep `wrangler.jsonc` unchanged during Phase 3A.

---

## Local Preparation vs. Remote Operations

| Stage | Scope | Touches Cloudflare / Live DB? |
| :--- | :--- | :--- |
| **Local schema preparation (current)** | Editing & offline-testing `history/migrations/0001_initial_schema.sql`, `history/verify/verify_schema.sql`, `history/verify/test_schema_offline.py`, and `history/SETUP.md` | **No** (100% offline) |
| **Remote schema setup (next, when approved)** | Pasting `0001_initial_schema.sql` and `verify_schema.sql` into the **`leg-picker-history`** (`ce896b72-bf03-451b-ac13-0ed3149fc4be`) Dashboard Console | Only `leg-picker-history`; **`leg-picker-push` untouched** |
| **Collector & import (later phases)** | Dedicated importer script + GitHub Actions `workflow_dispatch` with hard blocklist on `99dc6e92-c0f8-457c-8422-e392b93c21d4` | Only `leg-picker-history`; **`leg-picker-push` untouched** |

---

## Files in `/history/`

| File | Purpose |
| :--- | :--- |
| `history/migrations/0001_initial_schema.sql` | Complete 8-table `WITHOUT ROWID` schema + 4 secondary indexes + structural/value completeness columns & JSON CHECKs |
| `history/verify/verify_schema.sql` | Read-only SQL checks for tables, PKs, indexes, completeness/JSON validity, all 17 DNP stat NULL checks, constraints, and query plans |
| `history/verify/test_schema_offline.py` | Offline Python SQLite verification test suite (tests constraints, JSON checks, UPSERT behavior, and `verify_schema.sql`) |
| `history/github-actions/history-import.workflow.yml.disabled` | Inactive `workflow_dispatch` template (stored outside `.github/workflows/` so it cannot run) |
| `history/SETUP.md` | This guide |

---

## 1. Remote Database Details & Console Migration (iPhone — When Approved)

The dedicated historical database has already been created:
- **Database Name:** `leg-picker-history`
- **Database ID (UUID):** `ce896b72-bf03-451b-ac13-0ed3149fc4be`
- **Hard Blocklist (never touch):** `leg-picker-push` (`99dc6e92-c0f8-457c-8422-e392b93c21d4`)

### Why No `HISTORY_DB` Binding Is Needed
Applying and verifying SQL through the **Cloudflare Dashboard → D1 SQL Database → `leg-picker-history` → Console** runs directly against the selected database in Cloudflare's web UI. It does **not** use `wrangler.jsonc` or require adding a `HISTORY_DB` binding to the live Worker.

### Applying the Migration (When Approved)
In Cloudflare Dashboard → **`leg-picker-history`** (`ce896b72-bf03-451b-ac13-0ed3149fc4be`) → **Console**:
1. **Safety double-check:** Confirm the page header reads **`leg-picker-history`**, the database ID is **`ce896b72-bf03-451b-ac13-0ed3149fc4be`** (and **not** `99dc6e92-c0f8-457c-8422-e392b93c21d4`), and the database has **0 tables**.
2. Open `history/migrations/0001_initial_schema.sql` in GitHub (iPhone app or Safari), copy its full contents, paste into the **`leg-picker-history`** Console, and run it.
3. Run `history/verify/verify_schema.sql` (read-only) to verify all 8 tables, `WITHOUT ROWID`, 4 explicit indexes, 0 `sqlite_autoindex_*`, completeness/JSON columns, CHECK constraints, and index-backed query plans. On mobile, run numbered sections individually if the Console only renders one result grid at a time.

*(Optional desktop CLI alternative for later: `npx wrangler d1 execute leg-picker-history --remote --file=history/migrations/0001_initial_schema.sql` — strictly targeting `leg-picker-history`, never `leg-picker-push`.)*

---

## 2. Security, Minimum Token Permissions & GitHub Secrets

### Minimum Cloudflare API Token Permissions
Create a **dedicated custom API token** (do **not** reuse a Global API Key or broad Workers token):
1. Cloudflare Dashboard → **My Profile → API Tokens → Create Token → Create Custom Token**.
2. Token name: `leg-picker-history-d1-importer`.
3. Permissions:
   - **Account → D1 → Edit** *(minimum permission required to execute SQL via the D1 HTTP API `/accounts/{account_id}/d1/database/{database_id}/query`)*
4. Account Resources:
   - **Include → [your Cloudflare Account]**
5. Optional extra hardening:
   - Set an **Expiration date** (e.g., 30 days for the initial backfill; rotate/renew or revoke afterward).
   - Cloudflare’s D1 API permission is account-scoped (it cannot currently restrict to a single D1 database UUID at the token level), so the importer script itself will also validate `HISTORY_D1_DATABASE_ID` matches an explicit allowlisted ID and **refuse to run** if it ever matches `leg-picker-push`'s database ID (`99dc6e92-c0f8-457c-8422-e392b93c21d4`).
6. Copy the token once — never commit it to git or paste it into code.

### Required GitHub Repository Secrets
In GitHub (iPhone Safari or desktop) → **Repository → Settings → Secrets and variables → Actions → New repository secret**:

| Secret Name | Value |
| :--- | :--- |
| `CLOUDFLARE_API_TOKEN` | Dedicated `leg-picker-history-d1-importer` token |
| `CLOUDFLARE_ACCOUNT_ID` | Your Cloudflare Account ID |
| `HISTORY_D1_DATABASE_ID` | `ce896b72-bf03-451b-ac13-0ed3149fc4be` (`leg-picker-history` — **never** `99dc6e92-c0f8-457c-8422-e392b93c21d4`) |

**GitHub spending safety:** Ensure your GitHub Actions spending limit is **$0** so the free monthly compute allowance ($12 / ~2,000 Linux minutes) can never incur charges.

---

## 3. GitHub Actions Setup (iPhone Workflow — Inactive Until Phase 3)

Do **not** activate yet. When Phase 3 is approved and `scripts/history-import.ts` exists:
1. Move/rename `history/github-actions/history-import.workflow.yml.disabled` → `.github/workflows/history-import.yml`.
2. In the **GitHub iPhone app** → repository → **Actions** → **Historical NBA Import (leg-picker-history)** → **Run workflow**.
3. Pick options from the dropdowns:
   - `mode`: `test_sample`, `discover`, `backfill`, `retry`, or `recheck`
   - `season_year`: blank (all 5) or `2022`..`2026`
   - `max_games`: e.g. `15` for Phase 3 test, `650` for daily Free Tier chunk
   - `daily_write_cap`: `45000` (hard ceiling leaving `55,000/day` for live Leg Picker)
   - `pacing_ms`: `1000` minimum sequential delay between ESPN requests
   - `dry_run`: `true` first to verify parsing and estimated writes, then `false`
4. **Pause anytime:** Tap **Cancel workflow** in the GitHub app. Committed games remain safely stored; the next run resumes automatically from `hist_game_queue`.

*Note on GitHub Free private repos:* Manual `workflow_dispatch` works fully on Free private repos. Automated `schedule` (cron) runs may have plan restrictions and will be confirmed separately before Phase 5 (ongoing daily updates).

---

## 4. Daily D1 Write-Budget Accounting (Pre-Debit & Reconciliation)

Cloudflare D1 Free Tier enforces **100,000 rows written per UTC day account-wide** (hard errors on all D1 databases, including live `leg-picker-push`, until `00:00 UTC`).

> **Important:** Offline simulations in `scripts/test-espn-boxscore-parser.ts` verify the arithmetic invariants of this protocol, **not** Cloudflare D1's actual billing/metering. Actual `meta.rows_written` values **must** be measured directly against `leg-picker-history` during the small Phase 3 test import before running a large backfill.

### Why Naïve Self-Tracking Is Circular
Updating `hist_daily_usage` itself consumes D1 write(s), and Cloudflare returns that update's exact `meta.rows_written` only **after** execution. If a run writes the tracking row at the end without pre-charging it, the persisted total undercounts by at least that write on every run — allowing repeated runs on the same UTC day to drift above the cap.

### Phase 2 Pre-Debit & Reconciliation Protocol
The collector maintains conservative upper-bound constants (to be calibrated against real D1 responses in Phase 3):
- `USAGE_WRITE_UPPER_BOUND = 2` (upper bound for a single `hist_daily_usage` upsert on a `WITHOUT ROWID` table with 0 secondary indexes)
- `PER_GAME_UPPER_BOUND = 150` (conservative ceiling for one game's team, player, game, and queue writes including secondary index writes)
- `daily_write_cap <= 45000` (hard ceiling leaving `55,000/day` headroom for live Leg Picker)

For each game batch:
1. **Startup / UTC day rollover:**
   - Read `usedToday = hist_daily_usage.rows_written_actual` for the current `day_utc` (or `0` if no row exists yet).
   - Initialize in-memory `pendingDelta = 0` (always `<= 0` when actual usage-row writes stay within `USAGE_WRITE_UPPER_BOUND`).
   - If the UTC date rolls over mid-run, switch `day_utc`, reload `usedToday` from the new day's row, and reset `pendingDelta = 0`.
2. **Pre-flight reserve check before fetching/writing the game:**
   - Compute `reserve = PER_GAME_UPPER_BOUND + USAGE_WRITE_UPPER_BOUND * 2` (covers the game batch **plus** both the pre-debit write and reconciliation write).
   - If `usedToday + reserve > daily_write_cap`, **stop cleanly** before starting the game.
3. **Step A — Pre-debit *before* writing game data:**
   - Write `preDelta = PER_GAME_UPPER_BOUND + USAGE_WRITE_UPPER_BOUND + pendingDelta` to `hist_daily_usage` (additive `ON CONFLICT(day_utc) DO UPDATE SET rows_written_actual = rows_written_actual + excluded.rows_written_actual`).
   - Advance `usedToday += preDelta`.
   - Record the returned `preMeta = meta.rows_written` and set `pendingDelta = preMeta - USAGE_WRITE_UPPER_BOUND` (typically `1 - 2 = -1`).
   - *Crash safety:* If the runner crashes during Step A or Step B, the full `PER_GAME_UPPER_BOUND` (and tracking write upper bound) remains debited in `hist_daily_usage`, so the next run sees a safe **overcharge**, never an undercount.
4. **Step B — Execute the game batch writes:**
   - Execute the game's D1 writes and sum every statement's returned `meta.rows_written` into `actualGameWrites`.
5. **Step C — Reconcile after the batch succeeds:**
   - Write `reconDelta = (actualGameWrites - PER_GAME_UPPER_BOUND) + USAGE_WRITE_UPPER_BOUND + pendingDelta` to `hist_daily_usage`.
   - This refunds only the unused portion of `PER_GAME_UPPER_BOUND` while pre-charging the reconciliation write's own upper bound.
   - Advance `usedToday += reconDelta`.
   - Record `reconMeta = meta.rows_written` and set `pendingDelta = reconMeta - USAGE_WRITE_UPPER_BOUND` (left unrefunded when the run exits, so even a completed run's final tracking write is conservatively overcharged rather than missed).

**Invariant (whenever `actualMeta <= USAGE_WRITE_UPPER_BOUND` and `actualGameWrites <= PER_GAME_UPPER_BOUND`):**
- `persistedTotal >= trueD1Total` across arbitrary runs, crashes, and UTC rollovers.
- `trueD1Total <= daily_write_cap`.

*(If Phase 3 live testing shows any statement or usage write exceeding `PER_GAME_UPPER_BOUND` or `USAGE_WRITE_UPPER_BOUND`, raise those constants and/or lower `max_games` before proceeding.)*

---

### Season-Year Convention (Ending-Year)

`season_year` consistently stores the **calendar year in which the season ends**, matching ESPN's own `header.season.year` and `requestedSeason.year`:

| NBA Season | `season_year` | Example Regular Tip-Off | Example Playoffs / Finals |
| :--- | ---: | :--- | :--- |
| 2021–22 | **`2022`** | Oct 2021 | Apr–Jun 2022 |
| 2022–23 | **`2023`** | Oct 2022 | Apr–Jun 2023 |
| 2023–24 | **`2024`** | Oct 2023 | Apr–Jun 2024 |
| 2024–25 | **`2025`** | Oct 2024 | Apr–Jun 2025 |
| 2025–26 | **`2026`** | Oct 2025 | Apr–Jun 2026 |

---

### Verified ESPN `boxscore.teams` Mapping Notes

- All 23 ESPN `boxscore.teams[].statistics[]` entries map directly into `hist_team_game_stats` (the 3 combined `"made-attempted"` strings split into 6 columns `fgm/fga`, `tpm/tpa`, `ftm/fta`, giving **26** mapped columns + **2** derived score columns `points_for`/`points_against` from `header.competitions[0].competitors[].score`).
- **Inverted/misleading ESPN label warning:** `turnoverPoints` carries ESPN `label: "Points Conceded Off Turnovers"`, but live verification on 2022 Finals G6 (`401442535`: GS 17 total TOs vs BOS 23 total TOs) shows GS had `turnoverPoints: "27"` and BOS had `turnoverPoints: "20"` — i.e., points **scored** off the opponent's turnovers. Treat `turnover_points` cautiously until confirmed across additional games in Phase 3.
- **Overlapping fields:** `technicalFouls` and `totalTechnicalFouls` were identical in all 4 sampled games (`0/0`, `0/0`, `4/4`, `1/1`); both are preserved separately as raw ESPN values.
- **Rounded percentages:** `fg_pct`, `tp_pct`, and `ft_pct` are stored as ESPN reports them (rounded integers like `41` for `38/92 = 41.3%`); compute exact rates from `fgm / fga` for modeling.

---

## 5. Safe UPSERT Pattern for Future ESPN Stat Corrections

Never use `INSERT OR REPLACE` (which performs `DELETE + INSERT` = **2× write cost** and resets omitted columns). Always use **`INSERT ... ON CONFLICT(...) DO UPDATE SET ... WHERE (...)`** with `IS NOT` (which compares `NULL` accurately):

```sql
INSERT INTO hist_player_game_stats (
  event_id, player_id, team_id, opp_team_id, is_home,
  game_date_utc, season_year, season_type,
  player_status, did_not_play, starter, ejected, espn_active_flag,
  raw_reason, min_raw,
  stats_complete, values_complete, missing_required_fields, missing_optional_fields,
  min, pts, fgm, fga, tpm, tpa, ftm, fta,
  reb, oreb, dreb, ast, tov, stl, blk, pf, plus_minus,
  collected_at, updated_at
) VALUES (
  ?1, ?2, ?3, ?4, ?5,
  ?6, ?7, ?8,
  ?9, ?10, ?11, ?12, ?13,
  ?14, ?15,
  ?16, ?17, ?18, ?19,
  ?20, ?21, ?22, ?23, ?24, ?25, ?26, ?27,
  ?28, ?29, ?30, ?31, ?32, ?33, ?34, ?35, ?36,
  ?37, ?38
)
ON CONFLICT (event_id, player_id) DO UPDATE SET
  team_id = excluded.team_id,
  opp_team_id = excluded.opp_team_id,
  is_home = excluded.is_home,
  game_date_utc = excluded.game_date_utc,
  season_year = excluded.season_year,
  season_type = excluded.season_type,
  player_status = excluded.player_status,
  did_not_play = excluded.did_not_play,
  starter = excluded.starter,
  ejected = excluded.ejected,
  espn_active_flag = excluded.espn_active_flag,
  raw_reason = excluded.raw_reason,
  min_raw = excluded.min_raw,
  stats_complete = excluded.stats_complete,
  values_complete = excluded.values_complete,
  missing_required_fields = excluded.missing_required_fields,
  missing_optional_fields = excluded.missing_optional_fields,
  min = excluded.min,
  pts = excluded.pts,
  fgm = excluded.fgm, fga = excluded.fga,
  tpm = excluded.tpm, tpa = excluded.tpa,
  ftm = excluded.ftm, fta = excluded.fta,
  reb = excluded.reb, oreb = excluded.oreb, dreb = excluded.dreb,
  ast = excluded.ast, tov = excluded.tov,
  stl = excluded.stl, blk = excluded.blk,
  pf = excluded.pf, plus_minus = excluded.plus_minus,
  updated_at = excluded.updated_at
WHERE
  hist_player_game_stats.player_status IS NOT excluded.player_status
  OR hist_player_game_stats.did_not_play IS NOT excluded.did_not_play
  OR hist_player_game_stats.starter IS NOT excluded.starter
  OR hist_player_game_stats.ejected IS NOT excluded.ejected
  OR hist_player_game_stats.raw_reason IS NOT excluded.raw_reason
  OR hist_player_game_stats.min_raw IS NOT excluded.min_raw
  OR hist_player_game_stats.stats_complete IS NOT excluded.stats_complete
  OR hist_player_game_stats.values_complete IS NOT excluded.values_complete
  OR hist_player_game_stats.missing_required_fields IS NOT excluded.missing_required_fields
  OR hist_player_game_stats.missing_optional_fields IS NOT excluded.missing_optional_fields
  OR hist_player_game_stats.min IS NOT excluded.min
  OR hist_player_game_stats.pts IS NOT excluded.pts
  OR hist_player_game_stats.fgm IS NOT excluded.fgm
  OR hist_player_game_stats.fga IS NOT excluded.fga
  OR hist_player_game_stats.tpm IS NOT excluded.tpm
  OR hist_player_game_stats.tpa IS NOT excluded.tpa
  OR hist_player_game_stats.ftm IS NOT excluded.ftm
  OR hist_player_game_stats.fta IS NOT excluded.fta
  OR hist_player_game_stats.reb IS NOT excluded.reb
  OR hist_player_game_stats.oreb IS NOT excluded.oreb
  OR hist_player_game_stats.dreb IS NOT excluded.dreb
  OR hist_player_game_stats.ast IS NOT excluded.ast
  OR hist_player_game_stats.tov IS NOT excluded.tov
  OR hist_player_game_stats.stl IS NOT excluded.stl
  OR hist_player_game_stats.blk IS NOT excluded.blk
  OR hist_player_game_stats.pf IS NOT excluded.pf
  OR hist_player_game_stats.plus_minus IS NOT excluded.plus_minus;
```
Apply the exact same `ON CONFLICT (...) DO UPDATE ... WHERE (... IS NOT ...)` pattern to `hist_team_game_stats` and `hist_games` (incrementing `hist_games.revision = hist_games.revision + 1` whenever the game, team, or any player row for that game reports `changes > 0`), and guard `hist_players` with `WHERE excluded.last_game_date >= COALESCE(hist_players.last_game_date, '')`.

---

## 6. Verification Instructions

1. Run `history/verify/verify_schema.sql` against **`leg-picker-history`** (`ce896b72-bf03-451b-ac13-0ed3149fc4be`) right after applying the migration *(on mobile Console, run numbered sections individually if only one result grid displays at a time)*:
   - Check 1: **8** `hist_*` tables (alphabetical order).
   - Check 2: every table ends with `WITHOUT ROWID`.
   - Check 3: **4** explicit secondary indexes (`idx_hist_games_season_date`, `idx_hist_pgs_player_date`, `idx_hist_tgs_team_date`, `idx_hist_queue_state_retry`).
   - Check 4: **0** `sqlite_autoindex_*` rows on `hist_*` tables.
   - Check 5: composite PKs on `hist_player_game_stats` `(event_id, player_id)` and `hist_team_game_stats` `(event_id, team_id)`.
   - Check 6: all **17** player stat columns have `notnull = 0` and `dflt_value IS NULL`.
   - Check 6b: all **4** completeness columns (`stats_complete`, `values_complete`, `missing_required_fields`, `missing_optional_fields`) have `notnull = 1` and expected types/defaults.
   - Check 6c: DDL confirms `hist_games` and `hist_player_game_stats` contain all finality, completeness, JSON-array, and NULL-safe classification CHECK constraints.
   - Check 7: all 5 `EXPLAIN QUERY PLAN` queries use indexes/PK lookups (no full scan on `hist_player_game_stats`).
   - Check 8 (post-import): zero non-final games, zero `bad_classification_rows` (checks **all 17** numeric stat columns `IS NULL` for `dnp`), zero `bad_completeness_rows`, zero `invalid_missing_field_json_rows`, and zero orphans.
2. Confirm `leg-picker-push` (`99dc6e92-c0f8-457c-8422-e392b93c21d4`) is untouched (its schema still has only the existing live tables and zero `hist_*` tables).

---

## 7. Rollback & Recovery Plan (Zero Impact on Production)

Because `leg-picker-history` is a **separate D1 database** with **no binding** in `wrangler.jsonc` and no live Worker dependencies:

| Scenario | Safe Rollback Action (iPhone Dashboard) | Impact on `leg-picker-push` |
| :--- | :--- | :--- |
| **Schema bug before import** | Run `DROP TABLE IF EXISTS` for the 8 `hist_*` tables in `leg-picker-history` Console (or delete & recreate `leg-picker-history`), then re-apply the fixed migration. | **None (0%)** |
| **Bad data during Phase 3 test** | Delete only the affected test `event_id` rows (or reset all 8 `hist_*` tables) inside `leg-picker-history`. | **None (0%)** |
| **Accidental runaway / quota risk** | Tap **Cancel workflow** in the GitHub app (and revoke/disable `leg-picker-history-d1-importer` API token in Cloudflare if needed). | **Stops immediately** |
| **Corrupted / unwanted table state later** | Use Cloudflare D1 **Time Travel** on `leg-picker-history` (Free Tier includes 7 days of point-in-time recovery) to restore to a clean timestamp. | **None (0%)** |
| **Full project abort** | Delete the `leg-picker-history` D1 database, delete the 3 GitHub Secrets, delete the API token, and remove `/history/`. | **None (0%)** |

---

## 8. Remaining Concerns to Verify in Remote Phases 3A–3B

1. **D1 `WITHOUT ROWID` & actual write metering:** Offline simulations do **not** prove D1 billing. Phase 3B’s small live test import (10–15 games) **must** compare actual `meta.rows_written` against `PER_GAME_UPPER_BOUND = 150` and `USAGE_WRITE_UPPER_BOUND = 2`, and adjust limits if D1 meters any statement higher.
2. **D1 JSON1 expression support in CHECK constraints:** Verified offline on SQLite `3.40.1`, but confirm `json_valid`, `json_type`, and `json_array_length` inside `CREATE TABLE ... CHECK(...)` succeed on remote `leg-picker-history` when Phase 3A migration is approved.
3. **Account-wide D1 API token scope:** Confirm Cloudflare's current token permission UI when creating `leg-picker-history-d1-importer` in a later phase. The collector must hard-block `99dc6e92-c0f8-457c-8422-e392b93c21d4` and allowlist `ce896b72-bf03-451b-ac13-0ed3149fc4be` in code as defense-in-depth.
4. **Zero-minute / edge-case `played` rows:** Our `CHECK` constraint requires `player_status = 'played'` to have `min > 0`. Rows with `did_not_play = 0` and `min = 0` or `min = '--'` (like Cameron Parker in `401704921`) are intentionally routed to `player_status = 'unknown'` with `min_raw` preserved — inspect frequency during Phase 3B.
5. **GitHub Actions Free private-repo cron:** Manual `workflow_dispatch` works on Free private repos; scheduled daily cron (Phase 5) needs confirming on your repo/plan before Phase 5 begins.
6. **Exact `rows_written` when `WHERE` skips an update:** Re-run the exact same 10–15 games a second time in Phase 3B and verify `meta.rows_written` on unchanged rows.
