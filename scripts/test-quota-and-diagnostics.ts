/**
 * Automated tests for Stage 2:
 *  - Centralised D1 Odds API quota cache (6 scenarios)
 *  - Stats screen metrics, diagnostics, timestamps, & user isolation (8 scenarios)
 *
 * Run with: npx tsx scripts/test-quota-and-diagnostics.ts
 */

import assert from 'node:assert/strict';
import path from 'node:path';
import { build as esbuild } from 'esbuild';
import type {
  WorkerD1Database,
  WorkerD1PreparedStatement,
  WorkerD1Result,
  WorkerEnv,
  WorkerExecutionContext,
} from '../worker/types';
import { getExpectedFirebaseDatabaseId, getExpectedFirebaseProjectId } from '../worker/firestore';
import { readQuotaFromD1, upsertQuotaToD1 } from '../worker/d1';
import { pollClosingOddsWorker, getClosingMetricsSummaryWorker } from '../worker/closingOdds';
import { computeShadowPerformanceReport } from '../src/lib/performanceAnalytics';
import { fmtAuTimestamp } from '../src/lib/dates';
import type { ShadowLegLog } from '../src/types';

const PROJECT_ID = 'yodeling-spark-p8kj5';
const DATABASE_ID = 'ai-studio-legpicker-00bf46d0-3cd5-4c49-bcf9-814bafc0528b';
const ADMIN_EMAIL = 'admin@legpicker.test';
const USER_A_UID = 'userAUid123456';
const USER_B_UID = 'userBUid654321';
const USER_A_KEY = 'aaaa1111bbbb2222cccc3333dddd4444';
const USER_A_KEY_2 = 'eeee5555ffff6666gggg7777hhhh8888';
const USER_B_KEY = 'zzzz9999yyyy8888xxxx7777wwww6666';
const SHARED_KEY = 'shared11112222333344445555666677';
const SECRET_ENC_KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';

interface MockRow {
  [col: string]: unknown;
}

class MockD1Database implements WorkerD1Database {
  simulateUnavailable = false;

  tables = {
    worker_users: new Map<string, MockRow>(),
    notification_state: new Map<string, MockRow>(),
    cron_lock: new Map<number, MockRow>([[1, { id: 1, locked_until: 0, run_id: '', last_status: '', updated_at: 0 }]]),
    closing_users: new Map<string, MockRow>(),
    closing_watched_games: new Map<string, MockRow>(),
    closing_shadow_logs: new Map<string, MockRow>(),
    closing_snapshots: new Map<string, MockRow>(),
    closing_daily_budget: new Map<string, MockRow>(),
    closing_config: new Map<number, MockRow>([
      [1, { id: 1, daily_limit: 30, last_poll_at: 0, last_success_at: 0, last_poll_status: '', recent_logs_json: '[]', updated_at: 0 }],
    ]),
    closing_cron_lock: new Map<number, MockRow>([
      [1, { id: 1, locked_until: 0, run_id: '', last_status: '', updated_at: 0 }],
    ]),
    closing_pending_triggers: new Map<string, MockRow>(),
    odds_api_quota: new Map<string, MockRow>(),
    odds_api_daily_stats: new Map<string, MockRow>(),
  };

  prepare(query: string): WorkerD1PreparedStatement {
    return new MockD1PreparedStatement(this, query, []);
  }

  async batch<T = Record<string, unknown>>(statements: WorkerD1PreparedStatement[]): Promise<WorkerD1Result<T>[]> {
    if (this.simulateUnavailable) {
      throw new Error('D1 temporarily unavailable');
    }
    const out: WorkerD1Result<T>[] = [];
    for (const stmt of statements) {
      out.push(await stmt.all<T>());
    }
    return out;
  }

  executeSql<T = Record<string, unknown>>(rawSql: string, bindings: unknown[]): WorkerD1Result<T> {
    if (this.simulateUnavailable) {
      throw new Error('D1 temporarily unavailable');
    }
    const sql = rawSql.replace(/\s+/g, ' ').trim();
    const okResult = (results: T[] = []): WorkerD1Result<T> => ({ results, success: true });

    // closing_cron_lock
    if (sql.startsWith('SELECT locked_until, run_id, last_status, updated_at FROM closing_cron_lock')) {
      return okResult([this.tables.closing_cron_lock.get(1) as unknown as T]);
    }
    if (sql.startsWith('UPDATE closing_cron_lock SET locked_until = ?, run_id = ?')) {
      const [locked_until, run_id, updated_at, nowCheck] = bindings;
      const row = this.tables.closing_cron_lock.get(1)!;
      if (Number(row.locked_until) <= Number(nowCheck)) {
        row.locked_until = locked_until;
        row.run_id = run_id;
        row.last_status = 'running';
        row.updated_at = updated_at;
      }
      return okResult();
    }
    if (sql.startsWith('SELECT run_id FROM closing_cron_lock WHERE id = 1')) {
      return okResult([{ run_id: this.tables.closing_cron_lock.get(1)?.run_id } as unknown as T]);
    }
    if (sql.startsWith('UPDATE closing_cron_lock SET locked_until = 0')) {
      const [last_status, updated_at, run_id] = bindings;
      const row = this.tables.closing_cron_lock.get(1);
      if (row && row.run_id === run_id) {
        row.locked_until = 0;
        row.last_status = last_status;
        row.updated_at = updated_at;
      }
      return okResult();
    }

    // worker_users
    if (sql.includes('FROM worker_users WHERE uid = ? AND auth_stale = 0')) {
      const row = this.tables.worker_users.get(String(bindings[0]));
      return okResult(row && row.auth_stale === 0 ? [row as unknown as T] : []);
    }
    if (sql.startsWith('SELECT encrypted_refresh_token, auth_stale, last_error FROM worker_users WHERE uid = ?')) {
      const row = this.tables.worker_users.get(String(bindings[0]));
      return okResult(row ? [row as unknown as T] : []);
    }

    // closing_users
    if (sql.startsWith('INSERT INTO closing_users')) {
      if (sql.includes('VALUES (?, NULL, ?, ?, 0')) {
        const [uid, encId, exp, upd] = bindings;
        const prev = this.tables.closing_users.get(String(uid));
        this.tables.closing_users.set(String(uid), {
          uid,
          encrypted_refresh_token: prev?.encrypted_refresh_token ?? null,
          encrypted_id_token: encId,
          id_token_expires_at: exp,
          auth_stale: prev?.encrypted_refresh_token ? 0 : (prev?.auth_stale ?? 0),
          last_error: prev?.last_error ?? '',
          updated_at: upd,
        });
      } else {
        const [uid, encRef, encId, exp, upd] = bindings;
        const prev = this.tables.closing_users.get(String(uid));
        this.tables.closing_users.set(String(uid), {
          uid,
          encrypted_refresh_token: encRef,
          encrypted_id_token: encId ?? prev?.encrypted_id_token ?? null,
          id_token_expires_at: Number(exp) > 0 ? exp : (prev?.id_token_expires_at ?? 0),
          auth_stale: 0,
          last_error: '',
          updated_at: upd,
        });
      }
      return okResult();
    }
    if (sql.startsWith('UPDATE closing_users SET encrypted_refresh_token = NULL, encrypted_id_token = NULL, id_token_expires_at = 0, auth_stale = 1')) {
      const [err, upd, uid] = bindings;
      const row = this.tables.closing_users.get(String(uid));
      if (row) {
        row.encrypted_refresh_token = null;
        row.encrypted_id_token = null;
        row.id_token_expires_at = 0;
        row.auth_stale = 1;
        row.last_error = err;
        row.updated_at = upd;
      }
      return okResult();
    }
    if (sql.includes('FROM closing_users WHERE uid = ?')) {
      const row = this.tables.closing_users.get(String(bindings[0]));
      return okResult(row ? [row as unknown as T] : []);
    }

    // closing_watched_games
    if (sql.includes('FROM closing_watched_games WHERE eid IN')) {
      const rows = bindings.map((e) => this.tables.closing_watched_games.get(String(e))).filter(Boolean) as T[];
      return okResult(rows);
    }
    if (sql.includes('FROM closing_watched_games WHERE closing_captured_at = 0')) {
      const rows = Array.from(this.tables.closing_watched_games.values())
        .filter((r) => Number(r.closing_captured_at) === 0 && (Number(r.pending_bets_count) >= 1 || Number(r.shadow_legs_count) >= 1))
        .sort((a, b) => (Number(a.start_ms) || 9999999999999) - (Number(b.start_ms) || 9999999999999))
        .slice(0, 60);
      return okResult(rows as unknown as T[]);
    }
    if (sql.includes('FROM closing_watched_games WHERE (pending_bets_count >= 1 OR shadow_legs_count >= 1) AND owner_uid = ?')) {
      const uid = String(bindings[0]);
      const rows = Array.from(this.tables.closing_watched_games.values())
        .filter((r) => (Number(r.pending_bets_count) >= 1 || Number(r.shadow_legs_count) >= 1) && String(r.owner_uid) === uid)
        .sort((a, b) => Number(b.updated_at) - Number(a.updated_at))
        .slice(0, 500);
      return okResult(rows as unknown as T[]);
    }
    if (sql.includes('FROM closing_watched_games WHERE pending_bets_count >= 1 OR shadow_legs_count >= 1')) {
      const rows = Array.from(this.tables.closing_watched_games.values())
        .filter((r) => Number(r.pending_bets_count) >= 1 || Number(r.shadow_legs_count) >= 1)
        .sort((a, b) => Number(b.updated_at) - Number(a.updated_at))
        .slice(0, 500);
      return okResult(rows as unknown as T[]);
    }
    if (sql.startsWith('INSERT INTO closing_watched_games')) {
      const [
        eid, game, start, start_ms, home, away, pending_bets_count, shadow_legs_count,
        markets_json, owner_uid, owner_email, first_watched_at, closing_captured_at, closing_status, closing_failure_reason, updated_at,
      ] = bindings;
      const prev = this.tables.closing_watched_games.get(String(eid));
      const nextCapturedAt = Math.max(Number(prev?.closing_captured_at || 0), Number(closing_captured_at || 0));
      const nextFirstWatchedAt =
        prev?.first_watched_at && Number(prev.first_watched_at) > 0
          ? Number(prev.first_watched_at)
          : Number(first_watched_at) || 0;
      this.tables.closing_watched_games.set(String(eid), {
        eid,
        game: game || prev?.game || '',
        start: start || prev?.start || '',
        start_ms: Number(start_ms) > 0 ? start_ms : (prev?.start_ms ?? 0),
        home: home || prev?.home || '',
        away: away || prev?.away || '',
        pending_bets_count: Math.max(Number(prev?.pending_bets_count || 0), Number(pending_bets_count || 0)),
        shadow_legs_count: Math.max(Number(prev?.shadow_legs_count || 0), Number(shadow_legs_count || 0)),
        markets_json,
        owner_uid: owner_uid || prev?.owner_uid || '',
        owner_email: owner_email || prev?.owner_email || '',
        first_watched_at: nextFirstWatchedAt,
        closing_captured_at: nextCapturedAt,
        closing_status: nextCapturedAt > 0 ? 'captured' : (prev?.closing_status ?? closing_status),
        closing_failure_reason: prev?.closing_failure_reason ?? closing_failure_reason ?? '',
        in_flight_until: prev?.in_flight_until ?? 0,
        updated_at,
      });
      return okResult();
    }
    if (sql.startsWith('UPDATE closing_watched_games SET home = ?, away = ?, game = ?')) {
      const [home, away, game, start, start_ms, updated_at, eid] = bindings;
      const row = this.tables.closing_watched_games.get(String(eid));
      if (row) {
        row.home = home;
        row.away = away;
        row.game = game;
        row.start = start;
        row.start_ms = start_ms;
        row.updated_at = updated_at;
      }
      return okResult();
    }
    if (sql.startsWith("UPDATE closing_watched_games SET closing_status = 'snapshot_missing'")) {
      const [reason, updated_at, eid] = bindings;
      const row = this.tables.closing_watched_games.get(String(eid));
      if (row && Number(row.closing_captured_at) === 0) {
        row.closing_status = 'snapshot_missing';
        if (!row.closing_failure_reason) row.closing_failure_reason = reason;
        row.in_flight_until = 0;
        row.updated_at = updated_at;
      }
      return okResult();
    }
    if (sql.startsWith("UPDATE closing_watched_games SET closing_status = 'error'")) {
      const [reason, updated_at, eid] = bindings;
      const row = this.tables.closing_watched_games.get(String(eid));
      if (row && Number(row.closing_captured_at) === 0) {
        row.closing_status = 'error';
        row.closing_failure_reason = reason;
        row.in_flight_until = 0;
        row.updated_at = updated_at;
      }
      return okResult();
    }
    if (sql.startsWith('UPDATE closing_watched_games SET in_flight_until = 0')) {
      const [updated_at, eid] = bindings;
      const row = this.tables.closing_watched_games.get(String(eid));
      const requireUncaptured = sql.includes('AND closing_captured_at = 0');
      if (row && (!requireUncaptured || Number(row.closing_captured_at) === 0)) {
        row.in_flight_until = 0;
        row.updated_at = updated_at;
        return { results: [], success: true, meta: { changes: 1 } };
      }
      return { results: [], success: true, meta: { changes: 0 } };
    }
    if (sql.startsWith('UPDATE closing_watched_games SET in_flight_until = ?')) {
      const [inFlight, updated_at, eid, nowCheck] = bindings;
      const row = this.tables.closing_watched_games.get(String(eid));
      const requireUncaptured = sql.includes('AND closing_captured_at = 0');
      if (
        row &&
        (!requireUncaptured || Number(row.closing_captured_at) === 0) &&
        Number(row.in_flight_until) <= Number(nowCheck)
      ) {
        row.in_flight_until = inFlight;
        row.updated_at = updated_at;
        return { results: [], success: true, meta: { changes: 1 } };
      }
      return { results: [], success: true, meta: { changes: 0 } };
    }
    if (sql.startsWith('UPDATE closing_watched_games SET closing_captured_at = ?')) {
      const [capturedAt, updated_at, eid] = bindings;
      const row = this.tables.closing_watched_games.get(String(eid));
      if (row) {
        row.closing_captured_at = capturedAt;
        row.closing_status = 'captured';
        row.closing_failure_reason = '';
        row.in_flight_until = 0;
        row.updated_at = updated_at;
      }
      return okResult();
    }

    // closing_snapshots
    if (sql.startsWith('SELECT COUNT(*) AS total FROM closing_snapshots WHERE closing_captured_at > 0')) {
      const total = Array.from(this.tables.closing_snapshots.values()).filter((r) => Number(r.closing_captured_at) > 0).length;
      return okResult([{ total } as unknown as T]);
    }
    if (sql.startsWith('SELECT closing_captured_at, captures_json FROM closing_snapshots WHERE eid = ?')) {
      const row = this.tables.closing_snapshots.get(String(bindings[0]));
      return okResult(row ? [row as unknown as T] : []);
    }
    if (sql.includes('FROM closing_snapshots WHERE eid IN')) {
      const rows = bindings.map((e) => this.tables.closing_snapshots.get(String(e))).filter(Boolean) as T[];
      return okResult(rows);
    }
    if (sql.startsWith('UPDATE closing_snapshots SET captures_json = ?')) {
      const [captures_json, updated_at, eid] = bindings;
      const prev = this.tables.closing_snapshots.get(String(eid));
      if (prev) {
        prev.captures_json = captures_json;
        prev.updated_at = updated_at;
      }
      return okResult();
    }
    if (sql.startsWith('UPDATE closing_snapshots SET captures_json = ?')) {
      const [captures_json, updated_at, eid] = bindings;
      const prev = this.tables.closing_snapshots.get(String(eid));
      if (prev) {
        prev.captures_json = captures_json;
        prev.updated_at = updated_at;
      }
      return okResult();
    }
    if (sql.startsWith('INSERT INTO closing_snapshots')) {
      const [eid, game, start, closing_captured_at, captures_json, updated_at] = bindings;
      const prev = this.tables.closing_snapshots.get(String(eid));
      if (!prev || Number(prev.closing_captured_at) === 0) {
        this.tables.closing_snapshots.set(String(eid), {
          eid,
          game: game || prev?.game || '',
          start: start || prev?.start || '',
          closing_captured_at,
          captures_json,
          updated_at,
        });
      }
      return okResult();
    }

    // closing_shadow_logs
    if (sql.startsWith('SELECT id, payload_json FROM closing_shadow_logs WHERE id IN')) {
      const rows = bindings.map((id) => this.tables.closing_shadow_logs.get(String(id))).filter(Boolean) as T[];
      return okResult(rows);
    }
    if (sql.includes('FROM closing_shadow_logs WHERE eid IN')) {
      const eidSet = new Set(bindings.map(String));
      const rows = Array.from(this.tables.closing_shadow_logs.values()).filter((r) => eidSet.has(String(r.eid)));
      return okResult(rows as unknown as T[]);
    }
    if (sql.includes('FROM closing_shadow_logs WHERE eid = ?')) {
      const eid = String(bindings[0]);
      const rows = Array.from(this.tables.closing_shadow_logs.values()).filter((r) => String(r.eid) === eid);
      return okResult(rows as unknown as T[]);
    }
    if (sql.startsWith('UPDATE closing_shadow_logs SET closing_captured_at = ?, payload_json = ?')) {
      const [closing_captured_at, payload_json, updated_at, id] = bindings;
      const row = this.tables.closing_shadow_logs.get(String(id));
      if (row) {
        row.closing_captured_at = closing_captured_at;
        row.payload_json = payload_json;
        row.updated_at = updated_at;
      }
      return okResult();
    }

    // closing_daily_budget
    if (sql.includes('FROM closing_daily_budget WHERE day = ?')) {
      const row = this.tables.closing_daily_budget.get(String(bindings[0]));
      return okResult(row ? [row as unknown as T] : []);
    }
    if (sql.startsWith('INSERT INTO closing_daily_budget')) {
      let day: unknown;
      let snapDelta = 0;
      let creditDelta = 0;
      let skipped_budget = 0;
      let skipped_eids_json: unknown = '[]';
      let updated_at: unknown = 0;
      if (sql.includes('VALUES (?, 0, 0, ?, ?, ?)')) {
        [day, skipped_budget, skipped_eids_json, updated_at] = bindings as [unknown, number, unknown, unknown];
      } else if (sql.includes('VALUES (?, 0, ?, ?, ?, ?)')) {
        [day, creditDelta, skipped_budget, skipped_eids_json, updated_at] = bindings as [unknown, number, number, unknown, unknown];
      } else {
        [day, snapDelta, creditDelta, skipped_budget, skipped_eids_json, updated_at] = bindings as [unknown, number, number, number, unknown, unknown];
      }
      const prev = this.tables.closing_daily_budget.get(String(day));
      const additive = sql.includes('closing_daily_budget.closing_credits_used + excluded.closing_credits_used');
      const skipOnly = sql.includes('VALUES (?, 0, 0, ?, ?, ?)');
      this.tables.closing_daily_budget.set(String(day), {
        day,
        closing_snapshots: skipOnly
          ? Number(prev?.closing_snapshots || 0)
          : additive
            ? Number(prev?.closing_snapshots || 0) + Number(snapDelta || 0)
            : Number(snapDelta || 0),
        closing_credits_used: skipOnly
          ? Number(prev?.closing_credits_used || 0)
          : additive
            ? Number(prev?.closing_credits_used || 0) + Number(creditDelta || 0)
            : Number(creditDelta || 0),
        skipped_budget: Math.max(Number(prev?.skipped_budget || 0), Number(skipped_budget || 0)),
        skipped_eids_json,
        updated_at,
      });
      return okResult();
    }

    // closing_config
    if (sql.includes('FROM closing_config WHERE id = 1')) {
      const row = this.tables.closing_config.get(1);
      return okResult(row ? [row as unknown as T] : []);
    }
    if (sql.startsWith('INSERT INTO closing_config')) {
      const prev = this.tables.closing_config.get(1)!;
      if (sql.includes("'ok:idle'")) {
        const [, last_poll_at, , updated_at] = bindings;
        prev.last_poll_at = last_poll_at;
        prev.last_poll_status = 'ok:idle';
        prev.updated_at = updated_at;
      } else if (bindings.length === 6) {
        const [, last_poll_at, last_success_at, last_poll_status, recent_logs_json, updated_at] = bindings;
        prev.last_poll_at = last_poll_at;
        if (Number(last_success_at) > Number(prev.last_success_at)) {
          prev.last_success_at = last_success_at;
        }
        prev.last_poll_status = last_poll_status;
        if (sql.includes('recent_logs_json = excluded.recent_logs_json')) {
          prev.recent_logs_json = recent_logs_json;
        }
        prev.updated_at = updated_at;
      }
      return okResult();
    }

    // closing_pending_triggers
    if (sql.startsWith('SELECT') && sql.includes('FROM closing_pending_triggers')) {
      const rows = Array.from(this.tables.closing_pending_triggers.values())
        .sort((a, b) => Number(a.queued_at || 0) - Number(b.queued_at || 0))
        .slice(0, 20);
      return okResult(rows as unknown as T[]);
    }
    if (sql.startsWith('INSERT INTO closing_pending_triggers')) {
      let eid: string;
      let reason: string;
      let pending_markets_json = '[]';
      let queued_at: number;
      let updated_at: number;
      if (sql.includes("'new_placed_leg_race'")) {
        eid = String(bindings[0]);
        reason = 'new_placed_leg_race';
        pending_markets_json = '[]';
        queued_at = Number(bindings[1] || 0);
        updated_at = Number(bindings[2] || 0);
      } else if (sql.includes("'partial_missing_placed_markets'")) {
        eid = String(bindings[0]);
        reason = 'partial_missing_placed_markets';
        pending_markets_json = String(bindings[1] || '[]');
        queued_at = Number(bindings[2] || 0);
        updated_at = Number(bindings[3] || 0);
      } else if (sql.includes("'in_window_sync'")) {
        eid = String(bindings[0]);
        reason = 'in_window_sync';
        pending_markets_json = '[]';
        queued_at = Number(bindings[1] || 0);
        updated_at = Number(bindings[2] || 0);
      } else {
        eid = String(bindings[0]);
        reason = String(bindings[1] || 'in_window_sync');
        pending_markets_json = '[]';
        queued_at = Number(bindings[2] || 0);
        updated_at = Number(bindings[3] || 0);
      }
      const prev = this.tables.closing_pending_triggers.get(eid);
      this.tables.closing_pending_triggers.set(eid, {
        eid,
        reason,
        pending_markets_json,
        queued_at: prev ? Number(prev.queued_at || queued_at) : queued_at,
        updated_at,
      });
      return okResult();
    }
    if (sql.startsWith('DELETE FROM closing_pending_triggers WHERE eid = ?')) {
      this.tables.closing_pending_triggers.delete(String(bindings[0]));
      return okResult();
    }

    // odds_api_quota
    if (sql.includes('FROM odds_api_quota WHERE key_hash = ?')) {
      const row = this.tables.odds_api_quota.get(String(bindings[0]));
      return okResult(row ? [row as unknown as T] : []);
    }
    if (sql.startsWith('INSERT INTO odds_api_quota')) {
      const [
        key_hash,
        requests_remaining,
        requests_used,
        requests_last,
        monthly_limit,
        last_checked_at,
        last_success_at,
        last_error_code,
        updated_at,
      ] = bindings;
      const key = String(key_hash);
      const prev = this.tables.odds_api_quota.get(key);
      const exRem = requests_remaining != null ? Number(requests_remaining) : null;
      const exUsed = requests_used != null ? Number(requests_used) : null;
      const exLast = requests_last != null ? Number(requests_last) : null;
      const exLimit = monthly_limit != null ? Number(monthly_limit) : null;
      const exChecked = Number(last_checked_at || 0);
      const exSuccess = Number(last_success_at || 0);
      const exErr = String(last_error_code || '');
      const exUpd = Number(updated_at || 0);
      if (!prev) {
        this.tables.odds_api_quota.set(key, {
          key_hash: key,
          requests_remaining: exRem,
          requests_used: exUsed,
          requests_last: exLast,
          monthly_limit: exLimit,
          last_checked_at: exChecked,
          last_success_at: exSuccess,
          last_error_code: exErr,
          updated_at: exUpd,
        });
      } else {
        const pChecked = Number(prev.last_checked_at || 0);
        const pUsed = prev.requests_used != null ? Number(prev.requests_used) : null;
        const pRem = prev.requests_remaining != null ? Number(prev.requests_remaining) : null;
        const pErr = String(prev.last_error_code || '');
        const shouldUpdate =
          (exChecked > pChecked &&
            !(
              exChecked - pChecked < 60_000 &&
              exErr === '' &&
              ((exUsed != null && pUsed != null && exUsed < pUsed) ||
                (exRem != null && pRem != null && exRem > pRem))
            )) ||
          (exChecked === pChecked &&
            ((exUsed != null && (pUsed == null || exUsed > pUsed)) ||
              (exRem != null && (pRem == null || exRem < pRem)) ||
              (exErr !== '' && pErr === '')));
        if (shouldUpdate) {
          this.tables.odds_api_quota.set(key, {
            key_hash: key,
            requests_remaining: exRem != null ? exRem : prev.requests_remaining,
            requests_used: exUsed != null ? exUsed : prev.requests_used,
            requests_last: exLast != null ? exLast : prev.requests_last,
            monthly_limit: exLimit != null ? exLimit : prev.monthly_limit,
            last_checked_at: Math.max(pChecked, exChecked),
            last_success_at: Math.max(Number(prev.last_success_at || 0), exSuccess),
            last_error_code: exErr,
            updated_at: Math.max(Number(prev.updated_at || 0), exUpd),
          });
        }
      }
      return okResult();
    }

    // odds_api_daily_stats
    if (sql.includes('FROM odds_api_daily_stats WHERE day = ? AND scope_uid = ?')) {
      const k = `${bindings[0]}::${bindings[1]}`;
      const row = this.tables.odds_api_daily_stats.get(k);
      return okResult(row ? [row as unknown as T] : []);
    }
    if (sql.startsWith('INSERT INTO odds_api_daily_stats')) {
      if (bindings.length === 4) {
        const [day, sAdd, fAdd, updated_at] = bindings;
        const k = `${day}::__global__`;
        const prev = this.tables.odds_api_daily_stats.get(k);
        this.tables.odds_api_daily_stats.set(k, {
          day,
          scope_uid: '__global__',
          success_count: Number(prev?.success_count || 0) + Number(sAdd || 0),
          failed_count: Number(prev?.failed_count || 0) + Number(fAdd || 0),
          updated_at: Math.max(Number(prev?.updated_at || 0), Number(updated_at || 0)),
        });
      } else {
        const [day, scope_uid, sAdd, fAdd, updated_at] = bindings;
        const k = `${day}::${scope_uid}`;
        const prev = this.tables.odds_api_daily_stats.get(k);
        this.tables.odds_api_daily_stats.set(k, {
          day,
          scope_uid,
          success_count: Number(prev?.success_count || 0) + Number(sAdd || 0),
          failed_count: Number(prev?.failed_count || 0) + Number(fAdd || 0),
          updated_at: Math.max(Number(prev?.updated_at || 0), Number(updated_at || 0)),
        });
      }
      return okResult();
    }

    throw new Error(`MockD1Database unhandled SQL: ${sql}`);
  }

  dumpAllSerialized(): string {
    const obj: Record<string, unknown[]> = {};
    for (const [k, m] of Object.entries(this.tables)) {
      obj[k] = Array.from(m.values());
    }
    return JSON.stringify(obj);
  }
}

class MockD1PreparedStatement implements WorkerD1PreparedStatement {
  constructor(
    private db: MockD1Database,
    private sql: string,
    private params: unknown[]
  ) {}

  bind(...values: unknown[]): WorkerD1PreparedStatement {
    return new MockD1PreparedStatement(this.db, this.sql, values);
  }

  async first<T = Record<string, unknown>>(): Promise<T | null> {
    const res = this.db.executeSql<T>(this.sql, this.params);
    return (res.results?.[0] as T | undefined) ?? null;
  }

  async run<T = Record<string, unknown>>(): Promise<WorkerD1Result<T>> {
    return this.db.executeSql<T>(this.sql, this.params);
  }

  async all<T = Record<string, unknown>>(): Promise<WorkerD1Result<T>> {
    return this.db.executeSql<T>(this.sql, this.params);
  }
}

function b64Url(buf: ArrayBuffer | Uint8Array): string {
  const bytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  return Buffer.from(bytes).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

async function createRsaTestSigner() {
  const pair = await crypto.subtle.generateKey(
    {
      name: 'RSASSA-PKCS1-v1_5',
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: 'SHA-256',
    },
    true,
    ['sign', 'verify']
  );
  const pubJwk = (await crypto.subtle.exportKey('jwk', pair.publicKey)) as JsonWebKey & { kid?: string };
  pubJwk.kid = 'test-kid-1';

  const signToken = async (claims: { uid: string; email: string; expOffsetSec?: number }) => {
    const nowSec = Math.floor(Date.now() / 1000);
    const header = { alg: 'RS256', typ: 'JWT', kid: 'test-kid-1' };
    const payload = {
      aud: PROJECT_ID,
      iss: `https://securetoken.google.com/${PROJECT_ID}`,
      sub: claims.uid,
      email: claims.email,
      email_verified: true,
      iat: nowSec - 10,
      exp: nowSec + (claims.expOffsetSec ?? 3600),
    };
    const encodedHeader = b64Url(Buffer.from(JSON.stringify(header)));
    const encodedPayload = b64Url(Buffer.from(JSON.stringify(payload)));
    const signingInput = `${encodedHeader}.${encodedPayload}`;
    const sig = await crypto.subtle.sign(
      'RSASSA-PKCS1-v1_5',
      pair.privateKey,
      new TextEncoder().encode(signingInput)
    );
    return `${signingInput}.${b64Url(sig)}`;
  };

  return { pubJwk, signToken };
}

function installEdgeCacheMock() {
  const store = new Map<string, { body: string; expiresAt: number }>();
  const cacheObj = {
    async match(req: Request | string): Promise<Response | undefined> {
      const key = typeof req === 'string' ? req : req.url;
      const entry = store.get(key);
      if (!entry) return undefined;
      if (Date.now() > entry.expiresAt) {
        store.delete(key);
        return undefined;
      }
      return new Response(entry.body, { headers: { 'Content-Type': 'application/json' } });
    },
    async put(req: Request | string, res: Response): Promise<void> {
      const key = typeof req === 'string' ? req : req.url;
      const cc = res.headers.get('cache-control') || '';
      const m = cc.match(/max-age=(\d+)/);
      const ttlMs = (m ? Number(m[1]) : 3600) * 1000;
      const body = await res.clone().text();
      store.set(key, { body, expiresAt: Date.now() + ttlMs });
    },
  };
  (globalThis as unknown as { caches: { default: typeof cacheObj } }).caches = { default: cacheObj };
  return store;
}

async function hash12(apiKey: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(apiKey));
  const bytes = new Uint8Array(digest);
  let hex = '';
  for (let i = 0; i < 6; i++) hex += bytes[i].toString(16).padStart(2, '0');
  return hex;
}

async function loadBundledWorker() {
  const buildRes = await esbuild({
    entryPoints: [path.resolve('worker/index.ts')],
    bundle: true,
    write: false,
    format: 'esm',
    platform: 'neutral',
    target: 'es2022',
    mainFields: ['module', 'main'],
    plugins: [
      {
        name: 'mock-cloudflare-workers',
        setup(b) {
          b.onResolve({ filter: /^cloudflare:workers$/ }, () => ({
            path: 'cloudflare:workers',
            namespace: 'cf-stub',
          }));
          b.onLoad({ filter: /.*/, namespace: 'cf-stub' }, () => ({
            contents: `export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }`,
            loader: 'js',
          }));
        },
      },
    ],
  });
  const code = buildRes.outputFiles[0].text;
  const modUrl = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
  const mod = (await import(modUrl)) as {
    default: {
      fetch: (req: Request, env: WorkerEnv, ctx: WorkerExecutionContext) => Promise<Response>;
    };
  };
  return mod.default;
}

async function main() {
  const signer = await createRsaTestSigner();
  const edgeCache = installEdgeCacheMock();
  const workerA = await loadBundledWorker();
  const workerB = await loadBundledWorker();
  const db = new MockD1Database();

  const userAToken = await signer.signToken({ uid: USER_A_UID, email: 'usera@legpicker.test' });
  const userBToken = await signer.signToken({ uid: USER_B_UID, email: 'userb@legpicker.test' });
  const adminToken = await signer.signToken({ uid: USER_A_UID, email: ADMIN_EMAIL });

  const profileKeys = new Map<string, string>([
    [USER_A_UID, USER_A_KEY],
    [USER_B_UID, USER_B_KEY],
  ]);

  let oddsHeaderLimit: string | null = null;
  let oddsEventsStatus = 200;
  let oddsEventsRemaining = 420;
  let oddsEventsUsed = 80;
  let oddsEventsBody = JSON.stringify([
    { id: 'odds_evt_1', home_team: 'Los Angeles Lakers', away_team: 'Boston Celtics' },
  ]);
  let oddsDetailRemaining = 419;
  let oddsDetailUsed = 81;
  let oddsApiCallCount = 0;

  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL): Promise<Response> => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;

    if (url.startsWith('https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com')) {
      return new Response(JSON.stringify({ keys: [signer.pubJwk] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json', 'Cache-Control': 'max-age=3600' },
      });
    }

    if (url.startsWith('https://securetoken.googleapis.com/v1/token')) {
      return new Response(
        JSON.stringify({
          id_token: userAToken,
          refresh_token: 'rt-rotated',
          expires_in: '3600',
          user_id: USER_A_UID,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }

    if (url.includes(`/projects/${PROJECT_ID}/databases/${DATABASE_ID}/documents/users/`)) {
      const m = url.match(/\/documents\/users\/([^/?]+)/);
      const uid = m?.[1] || '';
      const key = profileKeys.get(uid) || '';
      return new Response(
        JSON.stringify({
          name: `projects/${PROJECT_ID}/databases/${DATABASE_ID}/documents/users/${uid}`,
          fields: key ? { oddsApiKey: { stringValue: key } } : {},
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }

    if (url.startsWith('https://api.the-odds-api.com/v4/sports/basketball_nba/events?')) {
      oddsApiCallCount++;
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
      };
      if (oddsEventsStatus === 200) {
        headers['x-requests-remaining'] = String(oddsEventsRemaining);
        headers['x-requests-used'] = String(oddsEventsUsed);
        headers['x-requests-last'] = '0';
        if (oddsHeaderLimit !== null) {
          headers['x-requests-limit'] = oddsHeaderLimit;
        }
      }
      return new Response(oddsEventsBody, { status: oddsEventsStatus, headers });
    }

    if (url.includes('https://api.the-odds-api.com/v4/sports/basketball_nba/events/') && url.includes('/odds?')) {
      oddsApiCallCount++;
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        'x-requests-remaining': String(oddsDetailRemaining),
        'x-requests-used': String(oddsDetailUsed),
        'x-requests-last': '1',
      };
      if (oddsHeaderLimit !== null) {
        headers['x-requests-limit'] = oddsHeaderLimit;
      }
      return new Response(
        JSON.stringify({
          id: 'odds_evt_1',
          bookmakers: [
            {
              key: 'sportsbet',
              title: 'Sportsbet',
              markets: [
                {
                  key: 'player_points_alternate',
                  outcomes: [{ name: 'Over', description: 'Jayson Tatum', point: 25, price: 1.92 }],
                },
              ],
            },
          ],
        }),
        { status: 200, headers }
      );
    }

    throw new Error(`Unexpected fetch in test: ${url}`);
  }) as typeof fetch;

  const baseEnv: WorkerEnv = {
    ASSETS: { fetch: async () => new Response('ok') },
    DB: db,
    FIREBASE_PROJECT_ID: PROJECT_ID,
    FIREBASE_DATABASE_ID: DATABASE_ID,
    ADMIN_EMAILS: ADMIN_EMAIL,
    TOKEN_ENCRYPTION_KEY: SECRET_ENC_KEY,
    ODDS_API_KEY: SHARED_KEY,
  };

  const makeCtx = () => {
    const promises: Promise<unknown>[] = [];
    const ctx: WorkerExecutionContext = {
      waitUntil: (p) => promises.push(p),
      passThroughOnException: () => {},
    };
    return {
      ctx,
      drain: async () => Promise.all(promises),
    };
  };

  try {
    // =========================================================================
    // D1 QUOTA CACHE TESTS (6 SCENARIOS)
    // =========================================================================

    // Scenario Q1: Multiple POP/Worker invocations share quota via D1; zero odds-quota entries in caches.default
    {
      edgeCache.clear();
      const c1 = makeCtx();
      const oddsRes = await workerA.fetch(
        new Request(
          'https://legpicker.test/api/live/odds?home=Los%20Angeles%20Lakers&away=Boston%20Celtics&markets=player_points_alternate',
          { headers: { Authorization: `Bearer ${userAToken}` } }
        ),
        baseEnv,
        c1.ctx
      );
      await c1.drain();
      assert.equal(oddsRes.status, 200);

      // Fresh POP/bundle workerB reads quota from D1 without hitting Odds API or edge cache
      edgeCache.clear();
      const callsBefore = oddsApiCallCount;
      const c2 = makeCtx();
      const metricsRes = await workerB.fetch(
        new Request('https://legpicker.test/api/metrics/api-calls', {
          headers: { Authorization: `Bearer ${userAToken}` },
        }),
        baseEnv,
        c2.ctx
      );
      await c2.drain();
      assert.equal(oddsApiCallCount, callsBefore, 'Q1: reading shared quota must use D1, no API calls');
      const metricsJson = (await metricsRes.json()) as {
        oddsQuota: { remaining: number; used: number; keyScope: string; keyLast4: string };
      };
      assert.equal(metricsJson.oddsQuota.remaining, 419);
      assert.equal(metricsJson.oddsQuota.used, 81);
      assert.equal(metricsJson.oddsQuota.keyScope, 'personal');
      assert.equal(metricsJson.oddsQuota.keyLast4, USER_A_KEY.slice(-4));
      for (const k of edgeCache.keys()) {
        assert.ok(!k.includes('odds-quota'), `Q1: caches.default must never hold odds-quota (${k})`);
      }
      // Verify plaintext API key is not stored in D1
      const serialized = db.dumpAllSerialized();
      assert.ok(!serialized.includes(USER_A_KEY), 'Q1: plaintext API key must never be stored in D1');
    }

    // Scenario Q2: Out-of-order / concurrent quota write does NOT overwrite newer D1 state
    {
      const keyHash = await hash12(USER_A_KEY);
      const tNew = Date.now() + 10_000;
      const tOlder = tNew - 5_000;
      const tNewerRegressive = tNew + 500;

      const newerRes = await upsertQuotaToD1(db, {
        keyHash,
        requestsRemaining: 350,
        requestsUsed: 150,
        requestsLast: 2,
        monthlyLimit: null,
        lastCheckedAt: tNew,
        lastSuccessAt: tNew,
        lastErrorCode: '',
        updatedAt: tNew,
      });
      assert.equal(newerRes.row?.requests_remaining, 350);

      // Older timestamp arrives later -> must be ignored
      const staleTsRes = await upsertQuotaToD1(db, {
        keyHash,
        requestsRemaining: 400,
        requestsUsed: 100,
        requestsLast: 1,
        monthlyLimit: null,
        lastCheckedAt: tOlder,
        lastSuccessAt: tOlder,
        lastErrorCode: '',
        updatedAt: tOlder,
      });
      assert.equal(staleTsRes.row?.requests_remaining, 350, 'Q2: older lastCheckedAt must not overwrite newer row');
      assert.equal(staleTsRes.row?.requests_used, 150);

      // Slightly later timestamp (<60s) carrying regressive lower usage -> must be ignored
      const regressiveRes = await upsertQuotaToD1(db, {
        keyHash,
        requestsRemaining: 390,
        requestsUsed: 110,
        requestsLast: 1,
        monthlyLimit: null,
        lastCheckedAt: tNewerRegressive,
        lastSuccessAt: tNewerRegressive,
        lastErrorCode: '',
        updatedAt: tNewerRegressive,
      });
      assert.equal(regressiveRes.row?.requests_remaining, 350, 'Q2: regressive counts <60s must not overwrite newer state');
      assert.equal(regressiveRes.row?.requests_used, 150);

      // Authentic monthly quota reset (>= 60s later) DOES update cleanly
      const resetTs = tNew + 70_000;
      const resetRes = await upsertQuotaToD1(db, {
        keyHash,
        requestsRemaining: 500,
        requestsUsed: 0,
        requestsLast: 0,
        monthlyLimit: 500,
        lastCheckedAt: resetTs,
        lastSuccessAt: resetTs,
        lastErrorCode: '',
        updatedAt: resetTs,
      });
      assert.equal(resetRes.row?.requests_remaining, 500, 'Q2: legitimate billing reset >=60s later updates D1');
    }

    // Scenario Q3: Changing personal Odds API key uses a separate key_hash row (no inheritance)
    {
      const hashOld = await hash12(USER_A_KEY);
      const hashNew = await hash12(USER_A_KEY_2);
      assert.notEqual(hashOld, hashNew);

      // Mark old key exhausted
      await upsertQuotaToD1(db, {
        keyHash: hashOld,
        requestsRemaining: 0,
        requestsUsed: 500,
        requestsLast: 1,
        monthlyLimit: 500,
        lastCheckedAt: Date.now() + 100_000,
        lastSuccessAt: 0,
        lastErrorCode: 'OUT_OF_USAGE_CREDITS',
        updatedAt: Date.now() + 100_000,
      });

      // Switch User A's personal key in Firestore
      profileKeys.set(USER_A_UID, USER_A_KEY_2);
      oddsEventsRemaining = 499;
      oddsEventsUsed = 1;
      oddsDetailRemaining = 498;
      oddsDetailUsed = 2;

      const c = makeCtx();
      const metricsBefore = await workerA.fetch(
        new Request('https://legpicker.test/api/metrics/api-calls', {
          headers: { Authorization: `Bearer ${userAToken}` },
        }),
        baseEnv,
        c.ctx
      );
      await c.drain();
      const beforeJson = (await metricsBefore.json()) as {
        oddsQuota: { remaining: number | null; lastErrorCode: string | null; keyLast4: string };
      };
      assert.equal(beforeJson.oddsQuota.remaining, null, 'Q3: fresh key must NOT inherit old key remaining=0');
      assert.equal(beforeJson.oddsQuota.lastErrorCode, null, 'Q3: fresh key must NOT inherit OUT_OF_USAGE_CREDITS');
      assert.equal(beforeJson.oddsQuota.keyLast4, USER_A_KEY_2.slice(-4));
    }

    // Scenario Q4: Genuine OUT_OF_USAGE_CREDITS exhaustion persists in D1 & blocks preflight across isolates
    {
      // Watch a game in the 20m closing window owned by User A using USER_A_KEY (which is exhausted)
      profileKeys.set(USER_A_UID, USER_A_KEY);
      const now = Date.now();
      const eidEx = '401900101';
      db.tables.closing_users.set(USER_A_UID, {
        uid: USER_A_UID,
        encrypted_refresh_token: 'enc-rt-1',
        encrypted_id_token: null,
        id_token_expires_at: 0,
        auth_stale: 0,
        last_error: '',
        updated_at: now,
      });
      // Seed encrypted delegated token via Worker endpoint first so decrypt works
      const syncAuth = makeCtx();
      const authRes = await workerA.fetch(
        new Request('https://legpicker.test/api/research/sync', {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${userAToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ refreshToken: 'rt-valid-1', watchedGames: [], shadowLogs: [] }),
        }),
        baseEnv,
        syncAuth.ctx
      );
      await syncAuth.drain();
      assert.equal(authRes.status, 200);

      db.tables.closing_watched_games.set(eidEx, {
        eid: eidEx,
        game: 'BOS @ LAL',
        start: new Date(now + 10 * 60_000).toISOString(),
        start_ms: now + 10 * 60_000,
        home: 'Los Angeles Lakers',
        away: 'Boston Celtics',
        pending_bets_count: 1,
        shadow_legs_count: 1,
        markets_json: JSON.stringify(['player_points_alternate']),
        owner_uid: USER_A_UID,
        owner_email: 'usera@legpicker.test',
        first_watched_at: now - 60 * 60_000,
        closing_captured_at: 0,
        closing_status: 'pending',
        closing_failure_reason: '',
        in_flight_until: 0,
        updated_at: now,
      });

      const callsBefore = oddsApiCallCount;
      const pollRes = await pollClosingOddsWorker(baseEnv, now);
      assert.equal(oddsApiCallCount, callsBefore, 'Q4: D1-persisted exhausted quota must block Odds API spend');
      assert.equal(pollRes.capturedCount, 0);
      assert.equal(pollRes.errorsCount, 1);
      const wgAfter = db.tables.closing_watched_games.get(eidEx)!;
      assert.match(String(wgAfter.closing_failure_reason), /Odds API monthly quota exhausted/i);
    }

    // Scenario Q5: Invalid key (HTTP 401 INVALID_KEY) records INVALID_KEY without falsely marking monthly quota exhausted
    {
      profileKeys.set(USER_A_UID, USER_A_KEY_2);
      oddsEventsStatus = 401;
      oddsEventsBody = JSON.stringify({ message: 'Invalid API key.', error_code: 'INVALID_KEY' });
      const c = makeCtx();
      const res = await workerA.fetch(
        new Request(
          'https://legpicker.test/api/live/odds?home=Los%20Angeles%20Lakers&away=Boston%20Celtics&markets=player_points_alternate',
          { headers: { Authorization: `Bearer ${userAToken}` } }
        ),
        baseEnv,
        c.ctx
      );
      await c.drain();
      assert.equal(res.status, 401);
      const key2Hash = await hash12(USER_A_KEY_2);
      const qRow = (await readQuotaFromD1(db, key2Hash)).row!;
      assert.equal(qRow.last_error_code, 'INVALID_KEY');
      assert.notEqual(qRow.last_error_code, 'OUT_OF_USAGE_CREDITS');
      assert.equal(qRow.requests_remaining, null, 'Q5: INVALID_KEY must not set requests_remaining = 0');
      oddsEventsStatus = 200;
      oddsEventsBody = JSON.stringify([
        { id: 'odds_evt_1', home_team: 'Los Angeles Lakers', away_team: 'Boston Celtics' },
      ]);
    }

    // Scenario Q6: D1 quota store unavailable fails safely without misreporting monthly quota exhaustion
    {
      db.simulateUnavailable = true;
      const unavailableRead = await readQuotaFromD1(db, await hash12(USER_A_KEY_2));
      assert.equal(unavailableRead.unavailable, true);

      // Direct worker /api/odds/nba call skips quota preflight failure? Wait: when D1 quota cache is unavailable,
      // pollClosingOddsWorker must skip safely without spending credits, and /api/metrics/api-calls returns unavailable.
      const envDown: WorkerEnv = { ...baseEnv, DB: db };
      const c = makeCtx();
      const res = await workerA.fetch(
        new Request(
          'https://legpicker.test/api/live/odds?home=Los%20Angeles%20Lakers&away=Boston%20Celtics&markets=player_points_alternate',
          { headers: { Authorization: `Bearer ${userAToken}` } }
        ),
        envDown,
        c.ctx
      );
      await c.drain();
      assert.equal(res.status, 503, 'Q6: Live odds must fail safely (503) when D1 quota cache unavailable');

      db.simulateUnavailable = false;
      // Poll closing with failing D1 wrapper that still allows closing_config/watched reads via custom proxy
      const callsBefore = oddsApiCallCount;
      const flakyDb: WorkerD1Database = {
        prepare(sql: string) {
          if (sql.includes('odds_api_quota')) {
            return {
              bind() { return this; },
              async first() { throw new Error('D1 quota read timeout'); },
              async run() { throw new Error('D1 quota write timeout'); },
              async all() { throw new Error('D1 quota read timeout'); },
            };
          }
          return db.prepare(sql);
        },
        batch(stmts) {
          return db.batch(stmts);
        },
      };
      const pollDown = await pollClosingOddsWorker({ ...baseEnv, DB: flakyDb }, Date.now());
      assert.equal(oddsApiCallCount, callsBefore, 'Q6: Poll must fail safely without calling Odds API when D1 quota unavailable');
      assert.ok(pollDown.errorsCount >= 1);
      const wgCheck = db.tables.closing_watched_games.get('401900101')!;
      assert.match(String(wgCheck.closing_failure_reason), /quota_cache_unavailable/i);
    }

    // =========================================================================
    // STATS & DIAGNOSTICS TESTS (8 SCENARIOS)
    // =========================================================================

    // Scenario S7: monthlyLimit stays null when absent, populates from ODDS_MONTHLY_LIMIT or x-requests-limit (no hardcoded 500)
    {
      edgeCache.clear();
      profileKeys.set(USER_B_UID, USER_B_KEY);
      oddsHeaderLimit = null;
      oddsEventsRemaining = 450;
      oddsEventsUsed = 50;
      oddsDetailRemaining = 449;
      oddsDetailUsed = 51;

      const c1 = makeCtx();
      const s7r1 = await workerA.fetch(
        new Request(
          'https://legpicker.test/api/live/odds?home=Los%20Angeles%20Lakers&away=Boston%20Celtics&markets=player_points_alternate',
          { headers: { Authorization: `Bearer ${userBToken}` } }
        ),
        baseEnv,
        c1.ctx
      );
      await c1.drain();
      assert.equal(s7r1.status, 200);

      const c2 = makeCtx();
      const mNoLimit = await workerA.fetch(
        new Request('https://legpicker.test/api/metrics/api-calls', {
          headers: { Authorization: `Bearer ${userBToken}` },
        }),
        baseEnv,
        c2.ctx
      );
      await c2.drain();
      const mNoLimitJson = (await mNoLimit.json()) as {
        oddsQuota: { monthlyLimit: number | null; remaining: number };
      };
      assert.equal(mNoLimitJson.oddsQuota.monthlyLimit, null, 'S7: Never invent hardcoded 500 monthlyLimit');
      assert.equal(mNoLimitJson.oddsQuota.remaining, 449);

      // With ODDS_MONTHLY_LIMIT env var
      const c3 = makeCtx();
      const mEnvLimit = await workerA.fetch(
        new Request('https://legpicker.test/api/metrics/api-calls', {
          headers: { Authorization: `Bearer ${userBToken}` },
        }),
        { ...baseEnv, ODDS_MONTHLY_LIMIT: '1000' },
        c3.ctx
      );
      await c3.drain();
      const mEnvLimitJson = (await mEnvLimit.json()) as {
        oddsQuota: { monthlyLimit: number | null };
      };
      assert.equal(mEnvLimitJson.oddsQuota.monthlyLimit, 1000, 'S7: Uses ODDS_MONTHLY_LIMIT when configured');

      // With x-requests-limit header from Odds API
      oddsHeaderLimit = '2000';
      const c4 = makeCtx();
      const s7r2 = await workerA.fetch(
        new Request(
          'https://legpicker.test/api/live/odds?home=Los%20Angeles%20Lakers&away=Boston%20Celtics&markets=player_steals_alternate',
          { headers: { Authorization: `Bearer ${userBToken}` } }
        ),
        baseEnv,
        c4.ctx
      );
      await c4.drain();
      assert.equal(s7r2.status, 200);
      const c5 = makeCtx();
      const mHdrLimit = await workerA.fetch(
        new Request('https://legpicker.test/api/metrics/api-calls', {
          headers: { Authorization: `Bearer ${userBToken}` },
        }),
        baseEnv,
        c5.ctx
      );
      await c5.drain();
      const mHdrLimitJson = (await mHdrLimit.json()) as {
        oddsQuota: { monthlyLimit: number | null };
      };
      assert.equal(mHdrLimitJson.oddsQuota.monthlyLimit, 2000, 'S7: Persists x-requests-limit header to D1');
      oddsHeaderLimit = null;
    }

    // Scenario S8: Multi-user isolation & key scope (personal vs shared vs none)
    {
      // User B sees User B's key & does not see User A's quota/watched games
      const summaryB = await getClosingMetricsSummaryWorker({
        env: baseEnv,
        db,
        uid: USER_B_UID,
        email: 'userb@legpicker.test',
        idToken: userBToken,
      });
      assert.ok(summaryB.oddsQuota);
      assert.ok(summaryB.dailyOddsBudget);
      assert.equal(summaryB.oddsQuota.keyScope, 'personal');
      assert.equal(summaryB.oddsQuota.keyLast4, USER_B_KEY.slice(-4));
      assert.equal(summaryB.oddsQuota.remaining, 449);
      assert.equal(summaryB.dailyOddsBudget.watchedGamesCount, 0, 'S8: Non-admin User B must not see User A watched games');

      // User with NO personal key in Firestore falls back cleanly to shared key when configured
      const USER_C_UID = 'userCUidShared';
      const userCToken = await signer.signToken({ uid: USER_C_UID, email: 'userc@legpicker.test' });
      const cShared = makeCtx();
      const resShared = await workerA.fetch(
        new Request('https://legpicker.test/api/metrics/api-calls', {
          headers: { Authorization: `Bearer ${userCToken}` },
        }),
        baseEnv,
        cShared.ctx
      );
      await cShared.drain();
      const sharedJson = (await resShared.json()) as {
        oddsQuota: { keyScope: string; keyLast4: string | null };
      };
      assert.equal(sharedJson.oddsQuota.keyScope, 'shared');
      assert.equal(sharedJson.oddsQuota.keyLast4, null, 'S8: Shared key must not expose keyLast4');

      // No shared key + no personal key -> keyScope = 'none'
      const cNone = makeCtx();
      const resNone = await workerA.fetch(
        new Request('https://legpicker.test/api/metrics/api-calls', {
          headers: { Authorization: `Bearer ${userCToken}` },
        }),
        { ...baseEnv, ODDS_API_KEY: undefined, ODDS_API_KEYS: undefined },
        cNone.ctx
      );
      await cNone.drain();
      const noneJson = (await resNone.json()) as {
        oddsQuota: { keyScope: string; keyStatus: string };
      };
      assert.equal(noneJson.oddsQuota.keyScope, 'none');
      assert.equal(noneJson.oddsQuota.keyStatus, 'personal_key_missing');
    }

    // Scenario S9: fmtAuTimestamp converts UTC epoch to Australia/Sydney and returns Unavailable for empty/zero/null
    {
      assert.equal(fmtAuTimestamp(null), 'Unavailable');
      assert.equal(fmtAuTimestamp(undefined), 'Unavailable');
      assert.equal(fmtAuTimestamp(0), 'Unavailable');
      // 2026-12-17T00:00:00Z = 2026-12-17 11:00:00 am AEDT (UTC+11)
      const formatted = fmtAuTimestamp(Date.parse('2026-12-17T00:00:00.000Z'));
      assert.match(formatted, /17 Dec 2026/i);
      assert.match(formatted, /11:00:00\s*am/i);
      assert.match(formatted, /AEDT|GMT\+11/i);
    }

    // Scenario S10, S11, S12: Mutually exclusive diagnostic categories, in-scope denominator excluding pre-started,
    // passed-window vs future-window separation, zero double-counting
    {
      const now = Date.now();
      const baseLog = (id: string, overrides: Partial<ShadowLegLog>): ShadowLegLog => ({
        id,
        pid: id,
        name: `Player ${id}`,
        team: 'BOS',
        stat: 'PTS',
        line: 20,
        odds: 1.9,
        offered: true,
        eligible: true,
        streak: 5,
        last5: [22, 23, 24, 25, 21],
        last10: [22, 23, 24, 25, 21],
        withoutValues: [],
        avgMin5: 34,
        b2b: false,
        outPlayers: [],
        hoursToTip: 1,
        avgDivLine: 1.15,
        game: 'BOS @ LAL',
        eid: '401800001',
        start: new Date(now - 3600_000).toISOString(),
        createdAt: now - 7200_000,
        schemaVersion: 2,
        modelProb: 0.62,
        ...overrides,
      });

      const logs: ShadowLegLog[] = [
        baseLog('1', { closingMatchType: 'exact_same_book', closingPrice: 1.95 }),
        baseLog('2', { closingMatchType: 'half_lower_same_book', closingPrice: 1.85 }),
        baseLog('3', { closingMatchType: 'bookmaker_mismatch', closingPrice: 1.92 }),
        baseLog('4', { closingMatchType: 'unavailable', closingPrice: null }),
        baseLog('5', { closingMatchType: 'snapshot_missing', closingPrice: null }),
        baseLog('6', {
          closingMatchType: 'snapshot_missing',
          closingPrice: null,
          closingStatusReason: 'Skipped: Odds API monthly quota exhausted (0/500 credits left, need 6)',
        }),
        baseLog('7', {
          closingMatchType: 'snapshot_missing',
          closingPrice: null,
          closingStatusReason: 'delegated_auth_stale: Expired refresh token',
        }),
        baseLog('8', {
          closingMatchType: 'snapshot_missing',
          closingPrice: null,
          closingStatusReason: 'firestore_key_lookup_failed: 503',
        }),
        baseLog('9', {
          closingMatchType: 'snapshot_missing',
          closingPrice: null,
          closingStatusReason: 'Capture error: HTTP 502',
        }),
        baseLog('10', {
          closingPrice: null,
          closingMatchType: undefined,
          start: new Date(now + 4 * 3600_000).toISOString(),
          createdAt: now - 60_000,
        }),
        // Out of scope: created AFTER tip-off
        baseLog('11', {
          closingPrice: null,
          closingMatchType: 'snapshot_missing',
          start: new Date(now - 3600_000).toISOString(),
          createdAt: now - 1800_000,
        }),
      ];

      const report = computeShadowPerformanceReport(logs, 'all', now);
      const d = report.closingDiagnostics;
      assert.equal(d.startedBeforeWatchedCount, 1);
      assert.equal(d.inScopeTotal, 10);
      assert.equal(d.exactSameBook, 1);
      assert.equal(d.halfLowerSameBook, 1);
      assert.equal(d.bookmakerMismatch, 1);
      assert.equal(d.unavailable, 1);
      assert.equal(d.otherUntypedCaptured, 0);
      assert.equal(d.snapshotMissing, 1);
      assert.equal(d.monthlyQuotaExhausted, 1);
      assert.equal(d.delegatedAuthStale, 1);
      assert.equal(d.firestoreKeyLookupFailed, 1);
      assert.equal(d.otherApiErrors, 1);
      assert.equal(d.pendingOrNoCloseYet, 1);
      const sumBuckets =
        d.exactSameBook +
        d.halfLowerSameBook +
        d.bookmakerMismatch +
        d.unavailable +
        d.otherUntypedCaptured +
        d.snapshotMissing +
        d.monthlyQuotaExhausted +
        d.delegatedAuthStale +
        d.firestoreKeyLookupFailed +
        d.otherApiErrors +
        d.pendingOrNoCloseYet;
      assert.equal(sumBuckets, d.inScopeTotal, 'S11: Shadow diagnostic buckets must sum strictly to inScopeTotal');

      // Also check watched-games diagnostics in Worker
      const diagDb = new MockD1Database();
      diagDb.tables.closing_watched_games.set('g1', {
        eid: 'g1', game: 'G1', start: new Date(now - 3600_000).toISOString(), start_ms: now - 3600_000,
        pending_bets_count: 1, shadow_legs_count: 1, owner_uid: USER_B_UID, first_watched_at: now - 7200_000,
        closing_captured_at: now - 4000_000, closing_status: 'captured', closing_failure_reason: '', updated_at: now,
      });
      diagDb.tables.closing_watched_games.set('g2', {
        eid: 'g2', game: 'G2', start: new Date(now - 3600_000).toISOString(), start_ms: now - 3600_000,
        pending_bets_count: 1, shadow_legs_count: 0, owner_uid: USER_B_UID, first_watched_at: now - 7200_000,
        closing_captured_at: 0, closing_status: 'snapshot_missing', closing_failure_reason: 'Passed tip without snapshot', updated_at: now,
      });
      diagDb.tables.closing_watched_games.set('g3', {
        eid: 'g3', game: 'G3', start: new Date(now + 2 * 3600_000).toISOString(), start_ms: now + 2 * 3600_000,
        pending_bets_count: 1, shadow_legs_count: 0, owner_uid: USER_B_UID, first_watched_at: now - 60_000,
        closing_captured_at: 0, closing_status: 'pending', closing_failure_reason: '', updated_at: now,
      });
      diagDb.tables.closing_watched_games.set('g4', {
        eid: 'g4', game: 'G4', start: new Date(now + 8 * 60_000).toISOString(), start_ms: now + 8 * 60_000,
        pending_bets_count: 1, shadow_legs_count: 0, owner_uid: USER_B_UID, first_watched_at: now - 60_000,
        closing_captured_at: 0, closing_status: 'pending', closing_failure_reason: '', updated_at: now,
      });
      diagDb.tables.closing_watched_games.set('g5', {
        eid: 'g5', game: 'G5', start: new Date(now - 3600_000).toISOString(), start_ms: now - 3600_000,
        pending_bets_count: 1, shadow_legs_count: 0, owner_uid: USER_B_UID, first_watched_at: now - 7200_000,
        closing_captured_at: 0, closing_status: 'snapshot_missing', closing_failure_reason: 'Skipped: Odds API monthly quota exhausted (0 credits left, need 6)', updated_at: now,
      });
      diagDb.tables.closing_watched_games.set('g6', {
        eid: 'g6', game: 'G6', start: new Date(now - 3600_000).toISOString(), start_ms: now - 3600_000,
        pending_bets_count: 1, shadow_legs_count: 0, owner_uid: USER_B_UID, first_watched_at: now - 600_000, // watched AFTER tip!
        closing_captured_at: 0, closing_status: 'snapshot_missing', closing_failure_reason: 'Started before first watched', updated_at: now,
      });

      const wSummary = await getClosingMetricsSummaryWorker({
        env: { ...baseEnv, DB: diagDb },
        db: diagDb,
        uid: USER_B_UID,
        email: 'userb@legpicker.test',
        idToken: userBToken,
        nowMs: now,
      });
      assert.ok(wSummary.dailyOddsBudget);
      const wd = wSummary.dailyOddsBudget.closingDiagnostics!;
      assert.equal(wd.startedBeforeFirstWatched, 1, 'S10: Game watched after start excluded from inScopeTotal');
      assert.equal(wd.inScopeTotal, 5);
      assert.equal(wd.captured, 1);
      assert.equal(wd.passedWindowMissing, 1);
      assert.equal(wd.awaitingWindow, 2);
      assert.equal(wd.monthlyQuotaExhausted, 1);
      assert.equal(wd.captured + wd.passedWindowMissing + wd.awaitingWindow + wd.monthlyQuotaExhausted + wd.delegatedAuthStale + wd.firestoreKeyLookupFailed + wd.otherApiErrors, wd.inScopeTotal);
      assert.equal(wSummary.dailyOddsBudget.inWindowCount, 1);
      assert.equal(wSummary.dailyOddsBudget.awaitingFutureWindowCount, 1);
      assert.equal(wSummary.dailyOddsBudget.terminalFailureCount, 2);
    }

    // Scenario S13: Worker lastSuccessAt does NOT advance on idle polls (ok:idle) or failed polls
    {
      const idleDb = new MockD1Database();
      const pollIdle = await pollClosingOddsWorker({ ...baseEnv, DB: idleDb }, Date.now());
      assert.equal(pollIdle.capturedCount, 0);
      const cfg = idleDb.tables.closing_config.get(1)!;
      assert.ok(Number(cfg.last_poll_at) > 0, 'S13: last_poll_at updates on idle poll');
      assert.equal(Number(cfg.last_success_at), 0, 'S13: last_success_at must NOT advance on idle poll');
      assert.match(String(cfg.last_poll_status), /ok:idle/);
    }

    // Scenario S14: Delegated auth health & daily API request success/failure counters
    {
      const authDb = new MockD1Database();
      // Healthy
      authDb.tables.closing_users.set(USER_B_UID, {
        uid: USER_B_UID,
        encrypted_refresh_token: 'enc',
        encrypted_id_token: null,
        id_token_expires_at: 0,
        auth_stale: 0,
        last_error: '',
        updated_at: Date.now(),
      });
      const sHealthy = await getClosingMetricsSummaryWorker({
        env: { ...baseEnv, DB: authDb },
        db: authDb,
        uid: USER_B_UID,
        email: 'userb@legpicker.test',
        idToken: userBToken,
      });
      assert.equal(sHealthy.dailyOddsBudget?.delegatedAuthHealth, 'healthy');

      // Stale
      authDb.tables.closing_users.set(USER_B_UID, {
        uid: USER_B_UID,
        encrypted_refresh_token: null,
        encrypted_id_token: null,
        id_token_expires_at: 0,
        auth_stale: 1,
        last_error: 'TOKEN_EXPIRED',
        updated_at: Date.now(),
      });
      const sStale = await getClosingMetricsSummaryWorker({
        env: { ...baseEnv, DB: authDb },
        db: authDb,
        uid: USER_B_UID,
        email: 'userb@legpicker.test',
        idToken: userBToken,
      });
      assert.equal(sStale.dailyOddsBudget?.delegatedAuthHealth, 'stale');

      // Not saved
      authDb.tables.closing_users.delete(USER_B_UID);
      const sNone = await getClosingMetricsSummaryWorker({
        env: { ...baseEnv, DB: authDb },
        db: authDb,
        uid: USER_B_UID,
        email: 'userb@legpicker.test',
        idToken: userBToken,
      });
      assert.equal(sNone.dailyOddsBudget?.delegatedAuthHealth, 'not_saved');

      // Daily success/failure counters from earlier Worker fetches for User B
      const cStats = makeCtx();
      const resAdmin = await workerA.fetch(
        new Request('https://legpicker.test/api/metrics/api-calls', {
          headers: { Authorization: `Bearer ${adminToken}` },
        }),
        baseEnv,
        cStats.ctx
      );
      await cStats.drain();
      const adminJson = (await resAdmin.json()) as {
        dailyOddsBudget: { apiRequestsSuccessToday: number; apiRequestsFailedToday: number };
      };
      assert.ok(adminJson.dailyOddsBudget.apiRequestsSuccessToday >= 1, 'S14: tracks successful Odds API calls today');
      assert.ok(adminJson.dailyOddsBudget.apiRequestsFailedToday >= 1, 'S14: tracks failed Odds API calls today');
    }

    // Verify helper exports remain clean
    assert.equal(getExpectedFirebaseProjectId(baseEnv), PROJECT_ID);
    assert.equal(getExpectedFirebaseDatabaseId(baseEnv), DATABASE_ID);

    console.log('ALL 14 STAGE-2 QUOTA & DIAGNOSTICS TESTS PASSED');
  } finally {
    globalThis.fetch = originalFetch;
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
