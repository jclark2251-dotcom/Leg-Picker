#!/usr/bin/env python3
"""Offline SQLite verification tests for Leg Picker historical schema (Phase 3A).

Purely local (:memory:) — never connects to Cloudflare, D1, or any remote DB.
Does NOT prove Cloudflare D1 row-write metering/billing; only verifies SQLite
schema structure, CHECK constraints, JSON checks, UPSERT behavior, and
every read-only query in history/verify/verify_schema.sql.
"""

from pathlib import Path
import re
import sqlite3
import sys

ROOT = Path(__file__).resolve().parents[2]
SCHEMA_SQL = (ROOT / "history/migrations/0001_initial_schema.sql").read_text(encoding="utf-8")
VERIFY_SQL = (ROOT / "history/verify/verify_schema.sql").read_text(encoding="utf-8")

STAT_COLS = [
    "min", "pts", "fgm", "fga", "tpm", "tpa", "ftm", "fta",
    "reb", "oreb", "dreb", "ast", "tov", "stl", "blk", "pf", "plus_minus",
]

BASE_PGS_COLS = [
    "event_id", "player_id", "team_id", "opp_team_id", "is_home",
    "game_date_utc", "season_year", "season_type",
    "player_status", "did_not_play", "starter", "ejected", "espn_active_flag",
    "raw_reason", "min_raw",
    "stats_complete", "values_complete", "missing_required_fields", "missing_optional_fields",
    *STAT_COLS,
    "collected_at", "updated_at",
]


def make_pgs_row(**overrides):
    row = {
        "event_id": "401442535",
        "player_id": "p1",
        "team_id": "9",
        "opp_team_id": "2",
        "is_home": 0,
        "game_date_utc": "2022-06-17T01:00Z",
        "season_year": 2022,
        "season_type": 3,
        "player_status": "played",
        "did_not_play": 0,
        "starter": 1,
        "ejected": 0,
        "espn_active_flag": 1,
        "raw_reason": None,
        "min_raw": None,
        "stats_complete": 1,
        "values_complete": 1,
        "missing_required_fields": "[]",
        "missing_optional_fields": "[]",
        "min": 32.0,
        "pts": 20,
        "fgm": 8,
        "fga": 16,
        "tpm": 2,
        "tpa": 6,
        "ftm": 2,
        "fta": 2,
        "reb": 6,
        "oreb": 1,
        "dreb": 5,
        "ast": 4,
        "tov": 2,
        "stl": 1,
        "blk": 0,
        "pf": 2,
        "plus_minus": 7,
        "collected_at": 1700000000000,
        "updated_at": 1700000000000,
    }
    row.update(overrides)
    return row


def insert_pgs(conn: sqlite3.Connection, row: dict):
    placeholders = ", ".join("?" for _ in BASE_PGS_COLS)
    cols = ", ".join(BASE_PGS_COLS)
    conn.execute(
        f"INSERT INTO hist_player_game_stats ({cols}) VALUES ({placeholders})",
        [row[c] for c in BASE_PGS_COLS],
    )


def expect_constraint_error(conn: sqlite3.Connection, label: str, fn):
    try:
        fn()
    except sqlite3.IntegrityError:
        return
    raise AssertionError(f"Expected IntegrityError for: {label}")


def seed_parents(conn: sqlite3.Connection):
    conn.execute(
        "INSERT INTO hist_teams VALUES ('9', 'GS', 'Golden State Warriors', 'golden-state-warriors', 1700000000000)"
    )
    conn.execute(
        "INSERT INTO hist_teams VALUES ('2', 'BOS', 'Boston Celtics', 'boston-celtics', 1700000000000)"
    )
    conn.execute(
        """
        INSERT INTO hist_games (
          event_id, game_date_utc, game_day_us, season_year, season_type, is_cup_final,
          home_team_id, away_team_id, home_score, away_score, margin, winner_team_id,
          status_name, status_state, completed, collected_at, updated_at
        ) VALUES (
          '401442535', '2022-06-17T01:00Z', '2022-06-17', 2022, 3, 0,
          '2', '9', 90, 103, 13, '9',
          'STATUS_FINAL', 'post', 1, 1700000000000, 1700000000000
        )
        """
    )
    for pid, name in [
        ("played_ok", "Valid Played"),
        ("played_miss_req", "Played Missing PTS"),
        ("played_miss_opt", "Played Missing PlusMinus"),
        ("dnp_ok", "Valid DNP"),
        ("unk_null_dnp", "Unknown Null Flag"),
        ("unk_zero_min", "Unknown Zero Min"),
        ("unk_dash_min", "Unknown Dash Min"),
        ("unk_short", "Unknown Short Stats"),
    ]:
        conn.execute(
            "INSERT INTO hist_players VALUES (?, ?, 'G', '9', '2022-06-17T01:00Z', 1700000000000)",
            (pid, name),
        )
    conn.execute(
        """
        INSERT INTO hist_team_game_stats (
          event_id, team_id, opp_team_id, is_home, game_date_utc, season_year, season_type,
          points_for, points_against, collected_at, updated_at
        ) VALUES ('401442535', '9', '2', 0, '2022-06-17T01:00Z', 2022, 3, 103, 90, 1700000000000, 1700000000000)
        """
    )


def strip_sql_comments(sql: str) -> str:
    return "\n".join(line for line in sql.splitlines() if not line.strip().startswith("--"))


def run_tests():
    passed = 0

    def ok(label: str):
        nonlocal passed
        passed += 1
        print(f"PASS: {label}")

    conn = sqlite3.connect(":memory:")
    conn.executescript(SCHEMA_SQL)
    seed_parents(conn)

    # 1. Valid rows matching parser outputs
    insert_pgs(conn, make_pgs_row(player_id="played_ok"))
    insert_pgs(
        conn,
        make_pgs_row(
            player_id="played_miss_req",
            stats_complete=1,
            values_complete=0,
            missing_required_fields='["pts"]',
            missing_optional_fields="[]",
            pts=None,
        ),
    )
    insert_pgs(
        conn,
        make_pgs_row(
            player_id="played_miss_opt",
            stats_complete=1,
            values_complete=1,
            missing_required_fields="[]",
            missing_optional_fields='["plusMinus"]',
            plus_minus=None,
        ),
    )
    dnp_nulls = {c: None for c in STAT_COLS}
    insert_pgs(
        conn,
        make_pgs_row(
            player_id="dnp_ok",
            player_status="dnp",
            did_not_play=1,
            raw_reason="RIGHT KNEE INJURY",
            stats_complete=0,
            values_complete=0,
            missing_required_fields="[]",
            missing_optional_fields="[]",
            **dnp_nulls,
        ),
    )
    insert_pgs(
        conn,
        make_pgs_row(
            player_id="unk_null_dnp",
            player_status="unknown",
            did_not_play=None,
        ),
    )
    insert_pgs(
        conn,
        make_pgs_row(
            player_id="unk_zero_min",
            player_status="unknown",
            did_not_play=0,
            min=0.0,
            min_raw="0",
        ),
    )
    insert_pgs(
        conn,
        make_pgs_row(
            player_id="unk_dash_min",
            player_status="unknown",
            did_not_play=0,
            min=None,
            min_raw="--",
            stats_complete=1,
            values_complete=0,
            missing_required_fields='["min"]',
            missing_optional_fields="[]",
        ),
    )
    insert_pgs(
        conn,
        make_pgs_row(
            player_id="unk_short",
            player_status="unknown",
            did_not_play=0,
            stats_complete=0,
            values_complete=0,
            missing_required_fields="[]",
            missing_optional_fields="[]",
            **dnp_nulls,
        ),
    )
    ok("valid played (full / missing required / missing optional), dnp, and unknown rows accepted")

    # 2. hist_games finality constraints
    expect_constraint_error(
        conn,
        "STATUS_POSTPONED with completed=1",
        lambda: conn.execute(
            """
            INSERT INTO hist_games (
              event_id, game_date_utc, game_day_us, season_year, season_type, is_cup_final,
              home_team_id, away_team_id, status_name, status_state, completed, collected_at, updated_at
            ) VALUES ('bad_postponed', '2025-01-01T00:00Z', '2025-01-01', 2025, 2, 0,
              '2', '9', 'STATUS_POSTPONED', 'post', 1, 1700000000000, 1700000000000)
            """
        ),
    )
    expect_constraint_error(
        conn,
        "same home and away team",
        lambda: conn.execute(
            """
            INSERT INTO hist_games (
              event_id, game_date_utc, game_day_us, season_year, season_type, is_cup_final,
              home_team_id, away_team_id, status_name, status_state, completed, collected_at, updated_at
            ) VALUES ('bad_same_team', '2025-01-01T00:00Z', '2025-01-01', 2025, 2, 0,
              '2', '2', 'STATUS_FINAL', 'post', 1, 1700000000000, 1700000000000)
            """
        ),
    )
    ok("hist_games rejects postponed completed=1 and identical teams")

    # 3. NULL-safe player_status & classification checks
    invalid_cases = [
        ("played with NULL did_not_play", make_pgs_row(player_id="bad1", did_not_play=None)),
        ("dnp with NULL did_not_play", make_pgs_row(player_id="bad2", player_status="dnp", did_not_play=None, stats_complete=0, values_complete=0, **dnp_nulls)),
        ("played with stats_complete=0", make_pgs_row(player_id="bad3", stats_complete=0, values_complete=0)),
        ("played with min=0", make_pgs_row(player_id="bad4", min=0.0)),
        ("played with min=NULL", make_pgs_row(player_id="bad5", min=None, values_complete=0, missing_required_fields='["min"]')),
        ("played with raw_reason set", make_pgs_row(player_id="bad6", raw_reason="COACH'S DECISION")),
        ("dnp with values_complete=1", make_pgs_row(player_id="bad7", player_status="dnp", did_not_play=1, stats_complete=0, values_complete=1, **dnp_nulls)),
        ("dnp with non-empty missing_required_fields", make_pgs_row(player_id="bad8", player_status="dnp", did_not_play=1, stats_complete=0, values_complete=0, missing_required_fields='["pts"]', **dnp_nulls)),
        ("dnp with non-empty missing_optional_fields", make_pgs_row(player_id="bad9", player_status="dnp", did_not_play=1, stats_complete=0, values_complete=0, missing_optional_fields='["pf"]', **dnp_nulls)),
        ("values_complete=1 with stats_complete=0", make_pgs_row(player_id="bad10", player_status="unknown", stats_complete=0, values_complete=1)),
        ("values_complete=1 with non-empty missing_required_fields", make_pgs_row(player_id="bad11", values_complete=1, missing_required_fields='["pts"]')),
        ("stats_complete=1, values_complete=0, empty missing_required_fields", make_pgs_row(player_id="bad12", stats_complete=1, values_complete=0, missing_required_fields="[]")),
        ("stats_complete=0 with non-empty missing_required_fields", make_pgs_row(player_id="bad13", player_status="unknown", stats_complete=0, values_complete=0, missing_required_fields='["pts"]', **dnp_nulls)),
        ("stats_complete=0 with non-empty missing_optional_fields", make_pgs_row(player_id="bad14", player_status="unknown", stats_complete=0, values_complete=0, missing_optional_fields='["tov"]', **dnp_nulls)),
        ("invalid JSON in missing_required_fields", make_pgs_row(player_id="bad15", values_complete=0, missing_required_fields="not-json")),
        ("JSON object in missing_required_fields", make_pgs_row(player_id="bad16", values_complete=0, missing_required_fields='{"pts":true}')),
        ("JSON string in missing_required_fields", make_pgs_row(player_id="bad17", values_complete=0, missing_required_fields='"pts"')),
        ("invalid JSON in missing_optional_fields", make_pgs_row(player_id="bad18", missing_optional_fields="[unterminated")),
        ("JSON number in missing_optional_fields", make_pgs_row(player_id="bad19", missing_optional_fields="123")),
        ("NULL in missing_required_fields", make_pgs_row(player_id="bad20", missing_required_fields=None)),
        ("NULL in missing_optional_fields", make_pgs_row(player_id="bad21", missing_optional_fields=None)),
        ("NULL in values_complete", make_pgs_row(player_id="bad22", values_complete=None)),
    ]
    for label, row in invalid_cases:
        expect_constraint_error(conn, label, lambda r=row: insert_pgs(conn, r))
    ok(f"all {len(invalid_cases)} invalid classification/completeness/JSON cases rejected")

    # 4. Every single one of the 17 numeric stat columns rejected when non-NULL on a DNP row
    for col in STAT_COLS:
        bad = make_pgs_row(
            player_id=f"dnp_bad_{col}",
            player_status="dnp",
            did_not_play=1,
            stats_complete=0,
            values_complete=0,
            missing_required_fields="[]",
            missing_optional_fields="[]",
            **dnp_nulls,
        )
        bad[col] = 1.0 if col == "min" else 1
        expect_constraint_error(conn, f"dnp with non-NULL {col}", lambda r=bad: insert_pgs(conn, r))
    ok("all 17 numeric stat columns individually rejected when non-NULL on DNP rows")

    # 5. Execute EVERY statement in history/verify/verify_schema.sql
    cleaned = strip_sql_comments(VERIFY_SQL)
    statements = [s.strip() for s in cleaned.split(";") if s.strip()]
    results = []
    for stmt in statements:
        cur = conn.execute(stmt)
        results.append((stmt, cur.fetchall()))

    # Verify key result sets
    tables = [r[0] for r in results[0][1]]
    assert tables == [
        "hist_collection_runs",
        "hist_daily_usage",
        "hist_game_queue",
        "hist_games",
        "hist_player_game_stats",
        "hist_players",
        "hist_team_game_stats",
        "hist_teams",
    ], f"Unexpected tables: {tables}"

    without_rowid = results[1][1]
    assert len(without_rowid) == 8 and all(ddl.rstrip().upper().endswith("WITHOUT ROWID") for _, ddl in without_rowid)

    sec_indexes = [r[0] for r in results[2][1]]
    assert sec_indexes == [
        "idx_hist_queue_state_retry",
        "idx_hist_games_season_date",
        "idx_hist_pgs_player_date",
        "idx_hist_tgs_team_date",
    ], f"Unexpected indexes: {sec_indexes}"

    autoindexes = results[3][1]
    assert autoindexes == [], f"Unexpected autoindexes: {autoindexes}"

    nullable_stats = results[5][1]
    assert len(nullable_stats) == 17 and all(r[2] == 0 and r[3] is None for r in nullable_stats)

    completeness_cols = results[6][1]
    assert len(completeness_cols) == 4 and all(r[2] == 1 for r in completeness_cols)

    # Check scalar zero-count integrity queries (skip non-scalar queries)
    single_zero_checks = {}
    for stmt, rows in results:
        if len(rows) == 1 and len(rows[0]) == 1 and re.search(r"AS\s+(bad_|invalid_)", stmt):
            m = re.search(r"AS\s+(\w+)", stmt)
            single_zero_checks[m.group(1)] = rows[0][0]
    expected_zero_keys = {
        "bad_nonfinal_games",
        "bad_classification_rows",
        "bad_completeness_rows",
        "invalid_missing_field_json_rows",
    }
    assert expected_zero_keys.issubset(single_zero_checks.keys()), f"Missing checks: {expected_zero_keys - single_zero_checks.keys()}"
    for k, v in single_zero_checks.items():
        assert v == 0, f"Expected {k}=0, got {v}"

    # Verify orphan check query (4 rows all 0)
    orphan_rows = next(rows for stmt, rows in results if "games_missing_team" in stmt)
    assert all(count == 0 for _, count in orphan_rows), f"Orphans found: {orphan_rows}"
    ok(f"all {len(statements)} statements in verify_schema.sql executed cleanly with expected results")

    # 6. Prove verify_schema.sql integrity queries detect injected bad rows when CHECKs are bypassed
    bad_conn = sqlite3.connect(":memory:")
    bad_conn.executescript(SCHEMA_SQL)
    seed_parents(bad_conn)
    bad_conn.execute("PRAGMA ignore_check_constraints = ON")
    # DNP with non-NULL oreb (verifies verify_schema checks beyond min/pts/plus_minus)
    insert_pgs(
        bad_conn,
        make_pgs_row(
            player_id="bad_dnp_oreb",
            player_status="dnp",
            did_not_play=1,
            stats_complete=0,
            values_complete=0,
            missing_required_fields="[]",
            missing_optional_fields="[]",
            **{**dnp_nulls, "oreb": 2},
        ),
    )
    # Non-string element in missing_required_fields & blank string in missing_optional_fields
    insert_pgs(
        bad_conn,
        make_pgs_row(
            player_id="bad_json_elem",
            stats_complete=1,
            values_complete=0,
            missing_required_fields="[123]",
            missing_optional_fields='["  "]',
        ),
    )
    # Malformed JSON string (must not crash json_each)
    insert_pgs(
        bad_conn,
        make_pgs_row(
            player_id="bad_json_raw",
            stats_complete=1,
            values_complete=0,
            missing_required_fields="{oops",
            missing_optional_fields="[]",
        ),
    )
    # Inconsistent completeness (values_complete=1 while stats_complete=0)
    insert_pgs(
        bad_conn,
        make_pgs_row(
            player_id="bad_comp",
            player_status="unknown",
            stats_complete=0,
            values_complete=1,
        ),
    )
    bad_conn.execute("PRAGMA ignore_check_constraints = OFF")

    for stmt in statements:
        if "AS bad_classification_rows" in stmt:
            got = bad_conn.execute(stmt).fetchone()[0]
            assert got == 1, f"bad_classification_rows expected 1, got {got}"
        elif "AS bad_completeness_rows" in stmt:
            got = bad_conn.execute(stmt).fetchone()[0]
            assert got == 2, f"bad_completeness_rows expected 2, got {got}"
        elif "AS invalid_missing_field_json_rows" in stmt:
            got = bad_conn.execute(stmt).fetchone()[0]
            assert got == 2, f"invalid_missing_field_json_rows expected 2, got {got}"
    ok("verify_schema.sql detects bypassed DNP stat (oreb), inconsistent completeness, non-string/blank JSON elements, and malformed JSON safely")

    # 7. UPSERT IS NOT change detection with new completeness columns
    upsert_sql = """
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
      ?, ?, ?, ?, ?,
      ?, ?, ?,
      ?, ?, ?, ?, ?,
      ?, ?,
      ?, ?, ?, ?,
      ?, ?, ?, ?, ?, ?, ?, ?,
      ?, ?, ?, ?, ?, ?, ?, ?, ?,
      ?, ?
    )
    ON CONFLICT (event_id, player_id) DO UPDATE SET
      player_status = excluded.player_status,
      did_not_play = excluded.did_not_play,
      stats_complete = excluded.stats_complete,
      values_complete = excluded.values_complete,
      missing_required_fields = excluded.missing_required_fields,
      missing_optional_fields = excluded.missing_optional_fields,
      pts = excluded.pts,
      updated_at = excluded.updated_at
    WHERE
      hist_player_game_stats.player_status IS NOT excluded.player_status
      OR hist_player_game_stats.did_not_play IS NOT excluded.did_not_play
      OR hist_player_game_stats.stats_complete IS NOT excluded.stats_complete
      OR hist_player_game_stats.values_complete IS NOT excluded.values_complete
      OR hist_player_game_stats.missing_required_fields IS NOT excluded.missing_required_fields
      OR hist_player_game_stats.missing_optional_fields IS NOT excluded.missing_optional_fields
      OR hist_player_game_stats.pts IS NOT excluded.pts
    """
    unchanged = make_pgs_row(player_id="played_ok", updated_at=1700000009999)
    before = conn.total_changes
    conn.execute(upsert_sql, [unchanged[c] for c in BASE_PGS_COLS])
    assert conn.total_changes - before == 0, "Unchanged UPSERT must produce 0 changes"

    changed_opt = make_pgs_row(
        player_id="played_ok",
        missing_optional_fields='["plusMinus"]',
        updated_at=1700000010000,
    )
    before = conn.total_changes
    conn.execute(upsert_sql, [changed_opt[c] for c in BASE_PGS_COLS])
    assert conn.total_changes - before == 1, "Changed missing_optional_fields must produce 1 change"

    changed_val = make_pgs_row(
        player_id="played_ok",
        values_complete=0,
        missing_required_fields='["pts"]',
        missing_optional_fields='["plusMinus"]',
        pts=None,
        updated_at=1700000020000,
    )
    before = conn.total_changes
    conn.execute(upsert_sql, [changed_val[c] for c in BASE_PGS_COLS])
    assert conn.total_changes - before == 1, "Changed values_complete/missing_required_fields must produce 1 change"
    ok("UPSERT IS NOT guard skips unchanged rows (0 changes) and updates changed completeness fields (1 change)")

    print(f"\nALL {passed} OFFLINE SQLITE SCHEMA TESTS PASSED (SQLite {sqlite3.sqlite_version})")


if __name__ == "__main__":
    try:
        run_tests()
    except Exception as exc:
        print(f"FAIL: {exc}", file=sys.stderr)
        sys.exit(1)
