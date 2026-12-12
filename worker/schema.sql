-- Cloudflare D1 schema for background push state and user-delegated Firebase auth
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
