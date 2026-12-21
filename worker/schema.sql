-- Cloudflare D1 schema for background push state, delegated auth, and closing-odds tracking
CREATE TABLE IF NOT EXISTS worker_users (
  uid TEXT PRIMARY KEY,
  encrypted_refresh_token TEXT,
  encrypted_id_token TEXT,
  id_token_expires_at INTEGER NOT NULL DEFAULT 0,
  push_enabled INTEGER NOT NULL DEFAULT 0,
  auth_stale INTEGER NOT NULL DEFAULT 0,
  last_error TEXT NOT NULL DEFAULT '',
  last_checked_at INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_worker_users_schedule
  ON worker_users (push_enabled, auth_stale, last_checked_at, updated_at);

CREATE TABLE IF NOT EXISTS notification_state (
  uid TEXT PRIMARY KEY,
  sent_keys_json TEXT NOT NULL DEFAULT '{}',
  player_statuses_json TEXT NOT NULL DEFAULT '{}',
  updated_at INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS cron_lock (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  locked_until INTEGER NOT NULL DEFAULT 0,
  run_id TEXT NOT NULL DEFAULT '',
  last_status TEXT NOT NULL DEFAULT '',
  updated_at INTEGER NOT NULL DEFAULT 0
);

INSERT OR IGNORE INTO cron_lock (id, locked_until, run_id, last_status, updated_at)
VALUES (1, 0, '', '', 0);

-- Delegated Firebase auth specifically for background closing-odds Firestore profile lookup
-- (independent of Web Push subscription state; never stores plaintext Odds API keys)
CREATE TABLE IF NOT EXISTS closing_users (
  uid TEXT PRIMARY KEY,
  encrypted_refresh_token TEXT,
  encrypted_id_token TEXT,
  id_token_expires_at INTEGER NOT NULL DEFAULT 0,
  auth_stale INTEGER NOT NULL DEFAULT 0,
  last_error TEXT NOT NULL DEFAULT '',
  updated_at INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS closing_watched_games (
  eid TEXT PRIMARY KEY,
  game TEXT NOT NULL DEFAULT '',
  start TEXT NOT NULL DEFAULT '',
  start_ms INTEGER NOT NULL DEFAULT 0,
  home TEXT NOT NULL DEFAULT '',
  away TEXT NOT NULL DEFAULT '',
  pending_bets_count INTEGER NOT NULL DEFAULT 0,
  shadow_legs_count INTEGER NOT NULL DEFAULT 0,
  markets_json TEXT NOT NULL DEFAULT '[]',
  owner_uid TEXT NOT NULL DEFAULT '',
  owner_email TEXT NOT NULL DEFAULT '',
  closing_captured_at INTEGER NOT NULL DEFAULT 0,
  closing_status TEXT NOT NULL DEFAULT 'pending',
  closing_failure_reason TEXT NOT NULL DEFAULT '',
  in_flight_until INTEGER NOT NULL DEFAULT 0,
  first_watched_at INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_closing_watched_due
  ON closing_watched_games (closing_captured_at, start_ms);

CREATE TABLE IF NOT EXISTS closing_shadow_logs (
  id TEXT PRIMARY KEY,
  eid TEXT NOT NULL,
  owner_uid TEXT NOT NULL DEFAULT '',
  settled INTEGER NOT NULL DEFAULT 0,
  closing_captured_at INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL DEFAULT 0,
  payload_json TEXT NOT NULL,
  updated_at INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_closing_shadow_eid
  ON closing_shadow_logs (eid);

CREATE INDEX IF NOT EXISTS idx_closing_shadow_created
  ON closing_shadow_logs (created_at);

CREATE TABLE IF NOT EXISTS closing_snapshots (
  eid TEXT PRIMARY KEY,
  game TEXT NOT NULL DEFAULT '',
  start TEXT NOT NULL DEFAULT '',
  closing_captured_at INTEGER NOT NULL DEFAULT 0,
  captures_json TEXT NOT NULL DEFAULT '[]',
  updated_at INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS closing_daily_budget (
  day TEXT PRIMARY KEY,
  closing_snapshots INTEGER NOT NULL DEFAULT 0,
  closing_credits_used INTEGER NOT NULL DEFAULT 0,
  skipped_budget INTEGER NOT NULL DEFAULT 0,
  skipped_eids_json TEXT NOT NULL DEFAULT '[]',
  updated_at INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS closing_config (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  daily_limit INTEGER NOT NULL DEFAULT 30,
  last_poll_at INTEGER NOT NULL DEFAULT 0,
  last_success_at INTEGER NOT NULL DEFAULT 0,
  last_poll_status TEXT NOT NULL DEFAULT '',
  recent_logs_json TEXT NOT NULL DEFAULT '[]',
  updated_at INTEGER NOT NULL DEFAULT 0
);

INSERT OR IGNORE INTO closing_config (
  id, daily_limit, last_poll_at, last_success_at, last_poll_status, recent_logs_json, updated_at
) VALUES (1, 30, 0, 0, '', '[]', 0);

CREATE TABLE IF NOT EXISTS closing_cron_lock (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  locked_until INTEGER NOT NULL DEFAULT 0,
  run_id TEXT NOT NULL DEFAULT '',
  last_status TEXT NOT NULL DEFAULT '',
  updated_at INTEGER NOT NULL DEFAULT 0
);

INSERT OR IGNORE INTO closing_cron_lock (id, locked_until, run_id, last_status, updated_at)
VALUES (1, 0, '', '', 0);

-- Shared Odds API quota cache keyed strictly by hashed key identifier (never plaintext keys)
CREATE TABLE IF NOT EXISTS odds_api_quota (
  key_hash TEXT PRIMARY KEY,
  requests_remaining INTEGER,
  requests_used INTEGER,
  requests_last INTEGER,
  monthly_limit INTEGER,
  last_checked_at INTEGER NOT NULL DEFAULT 0,
  last_success_at INTEGER NOT NULL DEFAULT 0,
  last_error_code TEXT NOT NULL DEFAULT '',
  updated_at INTEGER NOT NULL DEFAULT 0
);

-- Daily Odds API request success/failure counters scoped globally and per owner UID
CREATE TABLE IF NOT EXISTS odds_api_daily_stats (
  day TEXT NOT NULL,
  scope_uid TEXT NOT NULL DEFAULT '__global__',
  success_count INTEGER NOT NULL DEFAULT 0,
  failed_count INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (day, scope_uid)
);

-- Durable queue for in-window closing-odds capture triggers blocked by closing_cron_lock
-- or awaiting retry after transient errors, daily budget, monthly quota, or new placed-leg race.
CREATE TABLE IF NOT EXISTS closing_pending_triggers (
  eid TEXT PRIMARY KEY,
  reason TEXT NOT NULL DEFAULT 'in_window_sync',
  pending_markets_json TEXT NOT NULL DEFAULT '[]',
  queued_at INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL DEFAULT 0
);
