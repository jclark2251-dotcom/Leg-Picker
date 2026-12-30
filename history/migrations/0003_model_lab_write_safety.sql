-- ============================================================================
-- Leg Picker Historical NBA Database: Model Performance Lab Write Safety
-- Target database: leg-picker-history (ce896b72-bf03-451b-ac13-0ed3149fc4be)
-- Protected live database (HARD BLOCKLIST — NEVER MODIFY):
--   leg-picker-push (99dc6e92-c0f8-457c-8422-e392b93c21d4)
-- Status: LOCAL PREPARATION ONLY — do NOT execute remotely until approved.
-- ============================================================================
-- Purpose (Stage 4.2 hardening):
--   1. Shared UTC-day write-budget ledger (mlab_daily_write_ledger) supporting
--      atomic conditional reservations and post-write reconciliation without
--      modifying any hist_* table or existing collector behaviour.
--   2. Canonical request_hash & DB-enforced dedupe_signature (unique partial
--      index) on mlab_experiments to prevent duplicate experiments under
--      concurrent requests and enable exact Idempotency-Key conflict detection.
--   3. Monotonic revision column on mlab_experiments for optimistic concurrency
--      on PATCH metadata updates (prevents lost updates even within 1 ms).
--   4. Immutability trigger locking request_hash and dedupe_signature once an
--      experiment is in a terminal state (completed, rejected, promoted).
-- ============================================================================

-- 1. Shared Daily Write-Budget Ledger (1 row per UTC day; 0 secondary indexes)
--    PK-only WITHOUT ROWID table: 1 row write per reserve or reconcile call.
--    Tracks both Model Lab and (in a future approved integration) collector
--    reservations/actuals against a single UTC-day total.
CREATE TABLE IF NOT EXISTS mlab_daily_write_ledger (
  day_utc TEXT NOT NULL PRIMARY KEY CHECK (length(day_utc) = 10), -- YYYY-MM-DD (UTC)
  mlab_rows_reserved INTEGER NOT NULL DEFAULT 0 CHECK (mlab_rows_reserved >= 0),
  mlab_rows_actual INTEGER NOT NULL DEFAULT 0 CHECK (mlab_rows_actual >= 0),
  collector_rows_reserved INTEGER NOT NULL DEFAULT 0 CHECK (collector_rows_reserved >= 0),
  collector_rows_actual INTEGER NOT NULL DEFAULT 0 CHECK (collector_rows_actual >= 0),
  total_rows_committed INTEGER NOT NULL DEFAULT 0 CHECK (total_rows_committed >= 0),
  updated_at INTEGER NOT NULL CHECK (updated_at > 0)
) WITHOUT ROWID;

-- 2. Extend mlab_experiments with canonical request hash, dedupe signature,
--    and optimistic concurrency revision counter.
--    Existing rows created under 0002 remain valid (nullable hash/signature,
--    revision defaults to 1).
ALTER TABLE mlab_experiments ADD COLUMN request_hash TEXT CHECK (
  request_hash IS NULL OR (
    substr(request_hash, 1, 7) IS 'sha256:'
    AND length(request_hash) = 71
    AND substr(request_hash, 8) NOT GLOB '*[^0-9a-f]*'
  )
);

ALTER TABLE mlab_experiments ADD COLUMN dedupe_signature TEXT CHECK (
  dedupe_signature IS NULL OR (
    substr(dedupe_signature, 1, 7) IS 'sha256:'
    AND length(dedupe_signature) = 71
    AND substr(dedupe_signature, 8) NOT GLOB '*[^0-9a-f]*'
  )
);

ALTER TABLE mlab_experiments ADD COLUMN revision INTEGER NOT NULL DEFAULT 1 CHECK (revision >= 1);

-- 3. DB-enforced uniqueness for non-null experiment deduplication signatures.
--    Adds 1 index write on mlab_experiments INSERT (0 on PATCH since
--    dedupe_signature is immutable and never updated by PATCH).
CREATE UNIQUE INDEX IF NOT EXISTS idx_mlab_experiments_dedupe_sig
  ON mlab_experiments (dedupe_signature)
  WHERE dedupe_signature IS NOT NULL;

-- 4. Lock request_hash and dedupe_signature once an experiment reaches a
--    terminal status. (revision remains updatable by optimistic-locked PATCH.)
CREATE TRIGGER IF NOT EXISTS trg_mlab_experiments_lock_safety_cols
BEFORE UPDATE ON mlab_experiments
WHEN OLD.status IN ('completed', 'rejected', 'promoted')
  AND (
    NEW.request_hash IS NOT OLD.request_hash
    OR NEW.dedupe_signature IS NOT OLD.dedupe_signature
  )
BEGIN
  SELECT RAISE(ABORT, 'Completed experiment request hash and dedupe signature are immutable');
END;
