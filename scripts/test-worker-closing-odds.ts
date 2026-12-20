import assert from 'node:assert/strict';
import path from 'node:path';
import { build as esbuild } from 'esbuild';
import type {
  WorkerD1Database,
  WorkerD1PreparedStatement,
  WorkerD1Result,
  WorkerEnv,
  WorkerExecutionContext,
  WorkerScheduledController,
} from '../worker/types';
import { getExpectedFirebaseDatabaseId, getExpectedFirebaseProjectId } from '../worker/firestore';
import {
  chooseClosingMarketsWorker,
  isConfirmedPlacedBetWorker,
  mergeIncomingShadowLogWorker,
  rankClosingLegsWorker,
  selectTop3RankedLegsWorker,
} from '../worker/closingLogic';
import type { ShadowLegLog } from '../src/types';

const PROJECT_ID = 'yodeling-spark-p8kj5';
const DATABASE_ID = 'ai-studio-legpicker-00bf46d0-3cd5-4c49-bcf9-814bafc0528b';
const ADMIN_EMAIL = 'admin@legpicker.test';
const USER_UID = 'userTestUid123456';
const PERSONAL_ODDS_KEY = 'abcd1234efgh5678ijkl9012mnop3456';
const SECRET_ENC_KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
const USER_REFRESH_TOKEN = 'refresh-token-top-secret-xyz987';

interface MockRow {
  [col: string]: unknown;
}

class MockD1Database implements WorkerD1Database {
  tables = {
    worker_users: new Map<string, MockRow>(),
    notification_state: new Map<string, MockRow>(),
    cron_lock: new Map<number, MockRow>([[1, { id: 1, locked_until: 0, run_id: '', last_status: '', updated_at: 0 }]]),
    closing_users: new Map<string, MockRow>(),
    closing_watched_games: new Map<string, MockRow>(),
    closing_shadow_logs: new Map<string, MockRow>(),
    closing_snapshots: new Map<string, MockRow>(),
    closing_daily_budget: new Map<string, MockRow>(),
    closing_config: new Map<number, MockRow>([[1, { id: 1, daily_limit: 30, last_poll_at: 0, last_success_at: 0, last_poll_status: '', recent_logs_json: '[]', updated_at: 0 }]]),
    closing_cron_lock: new Map<number, MockRow>([[1, { id: 1, locked_until: 0, run_id: '', last_status: '', updated_at: 0 }]]),
    odds_api_quota: new Map<string, MockRow>(),
    odds_api_daily_stats: new Map<string, MockRow>(),
  };

  d1Subrequests = 0;
  closingD1Subrequests = 0;
  pushD1Subrequests = 0;
  shadowLogWrites = 0;
  forceLeaseChangesZero = false;
  onBeforeSnapshotLookup: ((eid: string) => void) | null = null;
  onBeforeCommitBatch: ((stmts: WorkerD1PreparedStatement[]) => void) | null = null;
  onAfterBudgetRead: (() => void) | null = null;
  forcePostFetchCommitThrowOnce = false;

  prepare(query: string): WorkerD1PreparedStatement {
    return new MockD1PreparedStatement(this, query, []);
  }

  recordD1Call(sqlList: string[]): void {
    this.d1Subrequests += 1;
    const isPush =
      sqlList.length > 0 &&
      sqlList.every((s) => /\b(cron_lock|notification_state)\b/.test(s) && !/\bclosing_/.test(s));
    if (isPush) {
      this.pushD1Subrequests += 1;
    } else {
      this.closingD1Subrequests += 1;
    }
  }

  async batch<T = Record<string, unknown>>(statements: WorkerD1PreparedStatement[]): Promise<WorkerD1Result<T>[]> {
    this.recordD1Call(statements.map((s) => (s as MockD1PreparedStatement).getSql()));
    if (this.onBeforeCommitBatch) {
      this.onBeforeCommitBatch(statements);
    }
    if (this.forcePostFetchCommitThrowOnce) {
      const hasSnapInsert = statements.some((s) =>
        (s as MockD1PreparedStatement).getSql().replace(/\s+/g, ' ').trim().startsWith('INSERT INTO closing_snapshots')
      );
      if (hasSnapInsert) {
        this.forcePostFetchCommitThrowOnce = false;
        throw new Error('Simulated D1 commit batch failure');
      }
    }
    const out: WorkerD1Result<T>[] = [];
    for (const stmt of statements) {
      out.push(await (stmt as MockD1PreparedStatement).allInternal<T>());
    }
    return out;
  }

  executeSql<T = Record<string, unknown>>(rawSql: string, bindings: unknown[]): WorkerD1Result<T> {
    const sql = rawSql.replace(/\s+/g, ' ').trim();
    const okResult = (results: T[] = []): WorkerD1Result<T> => ({ results, success: true });

    // --- cron_lock & closing_cron_lock ---
    if (sql.startsWith('SELECT id, locked_until, run_id, last_status, updated_at FROM cron_lock')) {
      return okResult([this.tables.cron_lock.get(1) as unknown as T]);
    }
    if (sql.startsWith('SELECT locked_until, run_id, last_status, updated_at FROM closing_cron_lock')) {
      return okResult([this.tables.closing_cron_lock.get(1) as unknown as T]);
    }
    if (sql.startsWith('INSERT INTO cron_lock')) {
      const [locked_until, run_id, updated_at] = bindings;
      this.tables.cron_lock.set(1, { id: 1, locked_until, run_id, last_status: 'running', updated_at });
      return okResult();
    }
    if (sql.startsWith('UPDATE cron_lock SET locked_until = 0')) {
      const [last_status, updated_at, run_id] = bindings;
      const row = this.tables.cron_lock.get(1);
      if (row && row.run_id === run_id) {
        row.locked_until = 0;
        row.last_status = last_status;
        row.updated_at = updated_at;
      }
      return okResult();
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
      const row = this.tables.closing_cron_lock.get(1);
      return okResult([{ run_id: row?.run_id } as unknown as T]);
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

    // --- worker_users ---
    if (sql.startsWith('INSERT INTO worker_users')) {
      const [uid, encrypted_refresh_token, encrypted_id_token, id_token_expires_at, updated_at] = bindings;
      const prev = this.tables.worker_users.get(String(uid));
      this.tables.worker_users.set(String(uid), {
        uid,
        encrypted_refresh_token,
        encrypted_id_token,
        id_token_expires_at,
        push_enabled: 1,
        auth_stale: 0,
        last_error: '',
        last_checked_at: prev?.last_checked_at ?? 0,
        updated_at,
      });
      return okResult();
    }
    if (sql.startsWith('UPDATE worker_users SET encrypted_refresh_token = NULL, encrypted_id_token = NULL, id_token_expires_at = 0, push_enabled = 0')) {
      const [last_error, updated_at, uid] = bindings;
      const row = this.tables.worker_users.get(String(uid));
      if (row) {
        row.encrypted_refresh_token = null;
        row.encrypted_id_token = null;
        row.id_token_expires_at = 0;
        row.push_enabled = 0;
        row.auth_stale = 0;
        row.last_error = last_error;
        row.updated_at = updated_at;
      }
      return okResult();
    }
    if (sql.includes('FROM worker_users WHERE push_enabled = 1')) {
      const rows = Array.from(this.tables.worker_users.values()).filter(
        (r) => r.push_enabled === 1 && r.auth_stale === 0 && r.encrypted_refresh_token !== null
      );
      if (sql.includes('COUNT(*) AS total')) {
        return okResult([{ total: rows.length } as unknown as T]);
      }
      const limit = Number(bindings[0] ?? 10);
      const sorted = [...rows].sort((a, b) => Number(a.last_checked_at) - Number(b.last_checked_at)).slice(0, limit);
      return okResult(sorted as unknown as T[]);
    }
    if (sql.includes('FROM worker_users WHERE uid = ? AND auth_stale = 0')) {
      const row = this.tables.worker_users.get(String(bindings[0]));
      return okResult(row && row.auth_stale === 0 ? [row as unknown as T] : []);
    }
    if (sql.startsWith('SELECT encrypted_refresh_token, auth_stale, last_error FROM worker_users WHERE uid = ?')) {
      const row = this.tables.worker_users.get(String(bindings[0]));
      return okResult(row ? [row as unknown as T] : []);
    }
    if (sql.startsWith('UPDATE worker_users SET')) {
      const uid = String(bindings[bindings.length - 1]);
      const row = this.tables.worker_users.get(uid);
      if (row) {
        if (sql.includes('auth_stale = 1')) {
          row.encrypted_refresh_token = null;
          row.encrypted_id_token = null;
          row.id_token_expires_at = 0;
          row.auth_stale = 1;
          row.last_error = bindings[0];
          row.updated_at = bindings[1];
        } else if (sql.includes('last_checked_at = ?') && sql.includes('encrypted_id_token = ?')) {
          const [encRef, encId, exp, checked, upd] = bindings;
          if (encRef != null) row.encrypted_refresh_token = encRef;
          row.encrypted_id_token = encId;
          row.id_token_expires_at = exp;
          row.last_checked_at = checked;
          row.last_error = '';
          row.updated_at = upd;
        } else if (sql.includes('last_checked_at = ?')) {
          const [checked, upd] = bindings;
          row.last_checked_at = checked;
          row.last_error = '';
          row.updated_at = upd;
        }
      }
      return okResult();
    }

    // --- notification_state ---
    if (sql.startsWith('INSERT OR IGNORE INTO notification_state')) {
      const [uid, updated_at] = bindings;
      if (!this.tables.notification_state.has(String(uid))) {
        this.tables.notification_state.set(String(uid), {
          uid,
          sent_keys_json: '{}',
          player_statuses_json: '{}',
          updated_at,
        });
      }
      return okResult();
    }
    if (sql.startsWith('SELECT uid, sent_keys_json, player_statuses_json, updated_at FROM notification_state WHERE uid IN')) {
      const rows = bindings.map((u) => this.tables.notification_state.get(String(u))).filter(Boolean) as T[];
      return okResult(rows);
    }
    if (sql.startsWith('INSERT INTO notification_state')) {
      const [uid, sent_keys_json, player_statuses_json, updated_at] = bindings;
      this.tables.notification_state.set(String(uid), {
        uid,
        sent_keys_json,
        player_statuses_json,
        updated_at,
      });
      return okResult();
    }

    // --- closing_users ---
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
    if (sql.startsWith('UPDATE closing_users SET encrypted_refresh_token = NULL, encrypted_id_token = NULL, id_token_expires_at = 0, auth_stale = 0')) {
      const [reason, upd, uid] = bindings;
      const row = this.tables.closing_users.get(String(uid));
      if (row) {
        row.encrypted_refresh_token = null;
        row.encrypted_id_token = null;
        row.id_token_expires_at = 0;
        row.auth_stale = 0;
        row.last_error = reason;
        row.updated_at = upd;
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
    if (sql.startsWith('UPDATE closing_users SET auth_stale = 1')) {
      const [upd, uid] = bindings;
      const row = this.tables.closing_users.get(String(uid));
      if (row) {
        row.auth_stale = 1;
        row.last_error = 'decrypt_refresh_failed';
        row.updated_at = upd;
      }
      return okResult();
    }
    if (sql.includes('FROM closing_users WHERE uid = ?')) {
      const row = this.tables.closing_users.get(String(bindings[0]));
      return okResult(row ? [row as unknown as T] : []);
    }

    // --- closing_watched_games ---
    if (sql.includes('FROM closing_watched_games WHERE eid IN')) {
      const rows = bindings.map((e) => this.tables.closing_watched_games.get(String(e))).filter(Boolean) as T[];
      return okResult(rows);
    }
    if (sql.includes('FROM closing_watched_games WHERE closing_captured_at = 0')) {
      const nowBound = Number(bindings[0] ?? 0);
      const excludeSnapshotMissing = sql.includes("closing_status != 'snapshot_missing'");
      const tier = (r: MockRow): number => {
        const s = Number(r.start_ms || 0);
        return s >= nowBound ? 0 : s <= 0 ? 1 : 2;
      };
      const rows = Array.from(this.tables.closing_watched_games.values())
        .filter(
          (r) =>
            Number(r.closing_captured_at) === 0 &&
            (!excludeSnapshotMissing || String(r.closing_status || '') !== 'snapshot_missing') &&
            (Number(r.pending_bets_count) >= 1 || Number(r.shadow_legs_count) >= 1)
        )
        .sort((a, b) => {
          const ta = tier(a);
          const tb = tier(b);
          if (ta !== tb) return ta - tb;
          const sa = Number(a.start_ms || 0);
          const sb = Number(b.start_ms || 0);
          return ta === 0 ? sa - sb : -sa - -sb;
        })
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
    if (sql.startsWith("UPDATE closing_watched_games SET closing_status = 'budget_skipped'")) {
      const [reason, updated_at, eid] = bindings;
      const row = this.tables.closing_watched_games.get(String(eid));
      if (row && Number(row.closing_captured_at) === 0) {
        row.closing_status = 'budget_skipped';
        row.closing_failure_reason = reason;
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
    if (sql.startsWith('UPDATE closing_watched_games SET in_flight_until = ?')) {
      if (this.forceLeaseChangesZero) {
        return { results: [], success: true, meta: { changes: 0 } };
      }
      const [inFlight, updated_at, eid, nowCheck] = bindings;
      const row = this.tables.closing_watched_games.get(String(eid));
      if (row && Number(row.closing_captured_at) === 0 && Number(row.in_flight_until) <= Number(nowCheck)) {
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

    // --- closing_snapshots ---
    if (sql.startsWith('SELECT COUNT(*) AS total FROM closing_snapshots WHERE closing_captured_at > 0')) {
      const total = Array.from(this.tables.closing_snapshots.values()).filter((r) => Number(r.closing_captured_at) > 0).length;
      return okResult([{ total } as unknown as T]);
    }
    if (sql.startsWith('SELECT closing_captured_at, captures_json FROM closing_snapshots WHERE eid = ?')) {
      const eid = String(bindings[0]);
      if (this.onBeforeSnapshotLookup) {
        this.onBeforeSnapshotLookup(eid);
      }
      const row = this.tables.closing_snapshots.get(eid);
      return okResult(row ? [row as unknown as T] : []);
    }
    if (sql.includes('FROM closing_snapshots WHERE eid IN')) {
      const rows = bindings.map((e) => this.tables.closing_snapshots.get(String(e))).filter(Boolean) as T[];
      return okResult(rows);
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

    // --- closing_shadow_logs ---
    if (sql.startsWith('SELECT id, payload_json FROM closing_shadow_logs WHERE id IN')) {
      const rows = bindings.map((id) => this.tables.closing_shadow_logs.get(String(id))).filter(Boolean) as T[];
      return okResult(rows);
    }
    if (sql.includes('FROM closing_shadow_logs WHERE eid IN')) {
      const eidSet = new Set(bindings.map(String));
      const rows = Array.from(this.tables.closing_shadow_logs.values()).filter((r) => eidSet.has(String(r.eid)));
      return okResult(rows as unknown as T[]);
    }
    if (sql.startsWith('INSERT INTO closing_shadow_logs')) {
      this.shadowLogWrites += 1;
      const [id, eid, owner_uid, settled, closing_captured_at, created_at, payload_json, updated_at] = bindings;
      const prev = this.tables.closing_shadow_logs.get(String(id));
      this.tables.closing_shadow_logs.set(String(id), {
        id,
        eid,
        owner_uid: prev?.owner_uid || owner_uid,
        settled,
        closing_captured_at,
        created_at: prev?.created_at ?? created_at,
        payload_json,
        updated_at,
      });
      return okResult();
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
    if (sql.startsWith('UPDATE closing_shadow_logs SET payload_json = ?')) {
      const [payload_json, updated_at, id] = bindings;
      const row = this.tables.closing_shadow_logs.get(String(id));
      if (row) {
        row.payload_json = payload_json;
        row.updated_at = updated_at;
      }
      return okResult();
    }
    if (sql.startsWith('DELETE FROM closing_shadow_logs')) {
      const maxKeep = Number(bindings[0] ?? 5000);
      if (this.tables.closing_shadow_logs.size > maxKeep) {
        const sorted = Array.from(this.tables.closing_shadow_logs.values()).sort(
          (a, b) => Number(b.settled) - Number(a.settled) || Number(a.created_at) - Number(b.created_at)
        );
        const dropCount = this.tables.closing_shadow_logs.size - maxKeep;
        for (const r of sorted.slice(0, dropCount)) {
          this.tables.closing_shadow_logs.delete(String(r.id));
        }
      }
      return okResult();
    }

    // --- closing_daily_budget ---
    if (sql.includes('FROM closing_daily_budget WHERE day = ?')) {
      const row = this.tables.closing_daily_budget.get(String(bindings[0]));
      if (this.onAfterBudgetRead) {
        this.onAfterBudgetRead();
      }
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

    // --- closing_config ---
    if (sql.includes('FROM closing_config WHERE id = 1')) {
      const row = this.tables.closing_config.get(1);
      return okResult(row ? [row as unknown as T] : []);
    }
    if (sql.startsWith('INSERT INTO closing_config')) {
      const prev = this.tables.closing_config.get(1)!;
      if (sql.includes('last_poll_at, last_success_at, last_poll_status, recent_logs_json') && bindings.length === 2) {
        // setClosingBudgetWorker
        const [daily_limit, updated_at] = bindings;
        prev.daily_limit = daily_limit;
        prev.updated_at = updated_at;
      } else if (sql.includes("'ok:idle'")) {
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

    // --- odds_api_quota ---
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

    // --- odds_api_daily_stats ---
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

  getSql(): string {
    return this.sql;
  }

  bind(...values: unknown[]): WorkerD1PreparedStatement {
    return new MockD1PreparedStatement(this.db, this.sql, values);
  }

  async first<T = Record<string, unknown>>(): Promise<T | null> {
    this.db.recordD1Call([this.sql]);
    const res = this.db.executeSql<T>(this.sql, this.params);
    return (res.results?.[0] as T | undefined) ?? null;
  }

  async run<T = Record<string, unknown>>(): Promise<WorkerD1Result<T>> {
    this.db.recordD1Call([this.sql]);
    return this.db.executeSql<T>(this.sql, this.params);
  }

  async all<T = Record<string, unknown>>(): Promise<WorkerD1Result<T>> {
    this.db.recordD1Call([this.sql]);
    return this.db.executeSql<T>(this.sql, this.params);
  }

  async allInternal<T = Record<string, unknown>>(): Promise<WorkerD1Result<T>> {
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

  const signToken = async (claims: { uid: string; email: string; emailVerified?: boolean; expOffsetSec?: number }) => {
    const nowSec = Math.floor(Date.now() / 1000);
    const header = { alg: 'RS256', typ: 'JWT', kid: 'test-kid-1' };
    const payload = {
      aud: PROJECT_ID,
      iss: `https://securetoken.google.com/${PROJECT_ID}`,
      sub: claims.uid,
      email: claims.email,
      email_verified: claims.emailVerified ?? true,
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

let cacheSubrequestsInLastRun = 0;

function installEdgeCacheMock() {
  const store = new Map<string, { body: string; expiresAt: number }>();
  const cacheObj = {
    async match(req: Request | string): Promise<Response | undefined> {
      cacheSubrequestsInLastRun++;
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
      cacheSubrequestsInLastRun++;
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
      scheduled: (controller: WorkerScheduledController, env: WorkerEnv, ctx: WorkerExecutionContext) => Promise<void>;
    };
  };
  return mod.default;
}

async function main() {
  const signer = await createRsaTestSigner();
  const cacheStore = installEdgeCacheMock();
  const worker = await loadBundledWorker();
  const db = new MockD1Database();

  // Capture console output to verify no secrets leak
  const loggedLines: string[] = [];
  const origConsoleError = console.error;
  const origConsoleLog = console.log;
  const origConsoleWarn = console.warn;
  console.error = (...args: unknown[]) => loggedLines.push(args.map(String).join(' '));
  console.log = (...args: unknown[]) => loggedLines.push(args.map(String).join(' '));
  console.warn = (...args: unknown[]) => loggedLines.push(args.map(String).join(' '));

  const userToken = await signer.signToken({ uid: USER_UID, email: 'user@legpicker.test' });
  const adminToken = await signer.signToken({ uid: USER_UID, email: ADMIN_EMAIL });
  const refreshedToken = await signer.signToken({ uid: USER_UID, email: 'user@legpicker.test', expOffsetSec: 7200 });

  let oddsEventsCalls = 0;
  let oddsDetailCalls: Array<{ eid: string; markets: string }> = [];
  let espnScoreboardCalls = 0;
  let secureTokenCalls = 0;
  let firestoreProfileReads = 0;
  let firestoreRevokeMode = false;
  let firestoreProfileHttpStatus = 200;
  let userPersonalKeyInFirestore = PERSONAL_ODDS_KEY;
  let oddsRemainingHeader = 480;
  let oddsEventsForceStatus = 200;
  let oddsEventsForceBody = '';
  let observedOddsApiKeys: string[] = [];
  let totalSubrequestsInLastRun = 0;
  const failingOddsEventIds = new Set<string>();

  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;

    if (url.startsWith('https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com')) {
      return new Response(JSON.stringify({ keys: [signer.pubJwk] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json', 'Cache-Control': 'max-age=3600' },
      });
    }

    if (url.startsWith('https://securetoken.googleapis.com/v1/token')) {
      secureTokenCalls++;
      totalSubrequestsInLastRun++;
      if (firestoreRevokeMode) {
        return new Response(JSON.stringify({ error: { message: 'TOKEN_EXPIRED' } }), { status: 400 });
      }
      return new Response(
        JSON.stringify({
          id_token: refreshedToken,
          refresh_token: `${USER_REFRESH_TOKEN}-rotated`,
          expires_in: '3600',
          user_id: USER_UID,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }

    if (url.includes(`/projects/${PROJECT_ID}/databases/${DATABASE_ID}/documents:commit`)) {
      totalSubrequestsInLastRun++;
      return new Response(JSON.stringify({ writeResults: [{}] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    if (url.includes(':runQuery')) {
      totalSubrequestsInLastRun++;
      return new Response(JSON.stringify([]), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    if (url.includes(`/projects/${PROJECT_ID}/databases/${DATABASE_ID}/documents/users/${USER_UID}`)) {
      totalSubrequestsInLastRun++;
      if (url.includes('/bets')) {
        return new Response(JSON.stringify({ documents: [] }), { status: 200 });
      }
      if (url.includes('/subscriptions')) {
        return new Response(JSON.stringify({ documents: [] }), { status: 200 });
      }
      firestoreProfileReads++;
      if (firestoreProfileHttpStatus !== 200) {
        return new Response(
          JSON.stringify({ error: { code: firestoreProfileHttpStatus, message: 'Injected Firestore error' } }),
          { status: firestoreProfileHttpStatus, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response(
        JSON.stringify({
          name: `projects/${PROJECT_ID}/databases/${DATABASE_ID}/documents/users/${USER_UID}`,
          fields: {
            ...(userPersonalKeyInFirestore ? { oddsApiKey: { stringValue: userPersonalKeyInFirestore } } : {}),
            alertsOn: { booleanValue: true },
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }

    if (url.startsWith('https://site.api.espn.com/apis/site/v2/sports/basketball/nba/scoreboard')) {
      totalSubrequestsInLastRun++;
      espnScoreboardCalls++;
      return new Response(
        JSON.stringify({
          events: [
            {
              id: '401800001',
              shortName: 'BOS @ LAL',
              date: new Date(Date.now() + 10 * 60_000).toISOString(),
              status: { type: { state: 'pre', completed: false, shortDetail: 'Pre' } },
              competitions: [
                {
                  competitors: [
                    { homeAway: 'home', team: { id: '13', displayName: 'Los Angeles Lakers', abbreviation: 'LAL' } },
                    { homeAway: 'away', team: { id: '2', displayName: 'Boston Celtics', abbreviation: 'BOS' } },
                  ],
                },
              ],
            },
            {
              id: '401800003',
              shortName: 'NYK @ MIA',
              date: new Date(Date.now() + 8 * 60_000).toISOString(),
              status: { type: { state: 'pre', completed: false, shortDetail: 'Pre' } },
              competitions: [
                {
                  competitors: [
                    { homeAway: 'home', team: { id: '14', displayName: 'Miami Heat', abbreviation: 'MIA' } },
                    { homeAway: 'away', team: { id: '18', displayName: 'New York Knicks', abbreviation: 'NYK' } },
                  ],
                },
              ],
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }

    if (url.startsWith('https://api.the-odds-api.com/v4/sports/basketball_nba/events?')) {
      totalSubrequestsInLastRun++;
      oddsEventsCalls++;
      const reqApiKey = new URL(url).searchParams.get('apiKey') || '';
      observedOddsApiKeys.push(reqApiKey);
      if (oddsEventsForceStatus !== 200) {
        return new Response(oddsEventsForceBody || JSON.stringify({ message: 'Error' }), {
          status: oddsEventsForceStatus,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response(
        JSON.stringify([
          { id: 'odds_evt_lakers_celtics', home_team: 'Los Angeles Lakers', away_team: 'Boston Celtics' },
          { id: 'odds_evt_heat_knicks', home_team: 'Miami Heat', away_team: 'New York Knicks' },
          { id: 'odds_evt_suns_nuggets', home_team: 'Phoenix Suns', away_team: 'Denver Nuggets' },
          { id: 'odds_evt_bucks_sixers', home_team: 'Milwaukee Bucks', away_team: 'Philadelphia 76ers' },
          { id: 'odds_evt_warriors_mavs', home_team: 'Golden State Warriors', away_team: 'Dallas Mavericks' },
        ]),
        {
          status: 200,
          headers: {
            'Content-Type': 'application/json',
            'x-requests-remaining': String(oddsRemainingHeader),
            'x-requests-used': '20',
            'x-requests-last': '0',
          },
        }
      );
    }

    if (url.includes('https://api.the-odds-api.com/v4/sports/basketball_nba/events/') && url.includes('/odds?')) {
      totalSubrequestsInLastRun++;
      const u = new URL(url);
      const markets = u.searchParams.get('markets') || '';
      const marketCount = markets.split(',').filter(Boolean).length;
      oddsRemainingHeader = Math.max(0, oddsRemainingHeader - marketCount);
      const eventId = u.pathname.split('/').slice(-2)[0];
      const reqApiKey = u.searchParams.get('apiKey') || '';
      observedOddsApiKeys.push(reqApiKey);
      oddsDetailCalls.push({ eid: eventId, markets });
      if (failingOddsEventIds.has(eventId)) {
        return new Response(JSON.stringify({ message: 'Simulated upstream 500 failure' }), {
          status: 500,
          headers: { 'Content-Type': 'application/json' },
        });
      }

      return new Response(
        JSON.stringify({
          id: eventId,
          bookmakers: [
            {
              key: 'sportsbet',
              title: 'Sportsbet',
              markets: [
                {
                  key: 'player_points_alternate',
                  outcomes: [
                    { name: 'Over', description: 'Jayson Tatum', point: 25, price: 1.95 },
                  ],
                },
                {
                  key: 'player_assists_alternate',
                  outcomes: [
                    { name: 'Over', description: 'LeBron James', point: 5.5, price: 1.88 },
                  ],
                },
                {
                  key: 'player_blocks_alternate',
                  outcomes: [],
                },
              ],
            },
            {
              key: 'ladbrokes_au',
              title: 'Ladbrokes',
              markets: [
                {
                  key: 'player_rebounds_alternate',
                  outcomes: [
                    { name: 'Over', description: 'Anthony Davis', point: 8, price: 2.2 },
                  ],
                },
              ],
            },
          ],
        }),
        {
          status: 200,
          headers: {
            'Content-Type': 'application/json',
            'x-requests-remaining': String(oddsRemainingHeader),
            'x-requests-used': String(500 - oddsRemainingHeader),
            'x-requests-last': String(marketCount),
          },
        }
      );
    }

    throw new Error(`Unexpected external fetch in test: ${url} (${init?.method || 'GET'})`);
  }) as typeof fetch;

  const baseEnv: WorkerEnv = {
    ASSETS: { fetch: async () => new Response('ok') },
    DB: db,
    FIREBASE_PROJECT_ID: PROJECT_ID,
    FIREBASE_DATABASE_ID: DATABASE_ID,
    ADMIN_EMAILS: ADMIN_EMAIL,
    TOKEN_ENCRYPTION_KEY: SECRET_ENC_KEY,
  };

  const makeCtx = () => {
    const promises: Promise<unknown>[] = [];
    const ctx: WorkerExecutionContext = {
      waitUntil: (p) => promises.push(p),
      passThroughOnException: () => {},
    };
    return {
      ctx,
      drain: async () => {
        await Promise.all(promises);
      },
    };
  };

  try {
    // ------------------------------------------------------------------
    // TEST 1: Persistence via /api/research/sync WITHOUT Web Push opt-in
    // ------------------------------------------------------------------
    const t0 = Date.now();
    const tipIn25Min = new Date(t0 + 25 * 60_000).toISOString();
    const tipIn25Game = 'BOS @ LAL';

    const syncLogs = [
      {
        id: 'log-exact',
        pid: '4065648',
        name: 'Jayson Tatum',
        team: 'BOS',
        stat: 'PTS',
        line: 25,
        odds: 2.1,
        offered: true,
        priceAtBuild: 2.1,
        bookmaker: 'Sportsbet',
        bookmakerKey: 'sportsbet',
        buildMarketLine: 25,
        pricingSource: 'bookmaker_exact',
        implied: 1 / 2.1,
        modelProb: 0.65,
        edge: 0.65 - 1 / 2.1,
        streak: 7,
        last5: [27, 29, 26, 30, 28],
        last10: [27, 29, 26, 30, 28, 25, 31, 29, 26, 28],
        withoutValues: [],
        avgMin5: 36,
        b2b: false,
        outPlayers: [],
        hoursToTip: 0.4,
        avgDivLine: 1.12,
        game: tipIn25Game,
        eid: '401800001',
        start: tipIn25Min,
        eligible: true,
        createdAt: t0 - 60_000,
      },
      {
        id: 'log-half-lower',
        pid: '1966',
        name: 'LeBron James',
        team: 'LAL',
        stat: 'AST',
        line: 6,
        odds: 2.0,
        offered: true,
        priceAtBuild: 2.0,
        bookmaker: 'Sportsbet',
        bookmakerKey: 'sportsbet',
        buildMarketLine: 5.5,
        pricingSource: 'bookmaker_half_lower',
        implied: 0.5,
        modelProb: 0.62,
        edge: 0.12,
        streak: 6,
        last5: [7, 8, 6, 9, 7],
        last10: [7, 8, 6, 9, 7, 6, 8, 7, 7, 8],
        withoutValues: [],
        avgMin5: 35,
        b2b: false,
        outPlayers: [],
        hoursToTip: 0.4,
        avgDivLine: 1.2,
        game: tipIn25Game,
        eid: '401800001',
        start: tipIn25Min,
        eligible: true,
        createdAt: t0 - 50_000,
      },
      {
        id: 'log-book-mismatch',
        pid: '6583',
        name: 'Anthony Davis',
        team: 'LAL',
        stat: 'REB',
        line: 8,
        odds: 1.9,
        offered: true,
        priceAtBuild: 1.9,
        bookmaker: 'Sportsbet',
        bookmakerKey: 'sportsbet',
        buildMarketLine: 8,
        pricingSource: 'bookmaker_exact',
        implied: 1 / 1.9,
        modelProb: 0.6,
        edge: 0.6 - 1 / 1.9,
        streak: 6,
        last5: [9, 10, 11, 8, 12],
        last10: [9, 10, 11, 8, 12, 9, 10, 11, 9, 10],
        withoutValues: [],
        avgMin5: 34,
        b2b: false,
        outPlayers: [],
        hoursToTip: 0.4,
        avgDivLine: 1.2,
        game: tipIn25Game,
        eid: '401800001',
        start: tipIn25Min,
        eligible: true,
        createdAt: t0 - 40_000,
      },
      {
        id: 'log-unavailable',
        pid: '4278104',
        name: 'Derrick White',
        team: 'BOS',
        stat: 'BLK',
        line: 2,
        odds: 2.3,
        offered: true,
        priceAtBuild: 2.3,
        bookmaker: 'Sportsbet',
        bookmakerKey: 'sportsbet',
        buildMarketLine: 2,
        pricingSource: 'bookmaker_exact',
        implied: 1 / 2.3,
        modelProb: 0.55,
        edge: 0.55 - 1 / 2.3,
        streak: 5,
        last5: [2, 3, 2, 2, 3],
        last10: [2, 3, 2, 2, 3, 2, 2, 2, 3, 2],
        withoutValues: [],
        avgMin5: 33,
        b2b: false,
        outPlayers: [],
        hoursToTip: 0.4,
        avgDivLine: 1.15,
        game: tipIn25Game,
        eid: '401800001',
        start: tipIn25Min,
        eligible: true,
        createdAt: t0 - 30_000,
      },
    ];

    {
      const { ctx, drain } = makeCtx();
      const res = await worker.fetch(
        new Request('https://legpicker.test/api/research/sync', {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${userToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            watchedGames: [
              {
                eid: '401800001',
                game: tipIn25Game,
                start: tipIn25Min,
                home: 'Los Angeles Lakers',
                away: 'Boston Celtics',
                pendingBetsCount: 1,
                shadowLegsCount: 4,
                markets: ['player_points_alternate', 'player_assists_alternate', 'player_rebounds_alternate', 'player_blocks_alternate'],
              },
            ],
            shadowLogs: syncLogs,
            refreshToken: USER_REFRESH_TOKEN,
          }),
        }),
        baseEnv,
        ctx
      );
      await drain();
      assert.equal(res.status, 200, 'POST /api/research/sync should succeed');
      assert.equal(db.tables.closing_watched_games.size, 1);
      assert.equal(db.tables.closing_shadow_logs.size, 4);
      assert.equal(db.tables.closing_users.size, 1);
      assert.equal(db.tables.worker_users.size, 0, 'Push NOT registered — worker_users stays empty');
      const d1Dump = db.dumpAllSerialized();
      assert.ok(!d1Dump.includes(PERSONAL_ODDS_KEY), 'Plaintext Odds API key must NEVER appear in D1');
      assert.ok(!d1Dump.includes(USER_REFRESH_TOKEN), 'Plaintext refresh token must NEVER appear in D1');
      assert.ok(!d1Dump.includes(userToken), 'Plaintext ID token must NEVER appear in D1');
    }

    // ------------------------------------------------------------------
    // TEST 2: Push disable preserves closing_users; explicit signout clears both
    // ------------------------------------------------------------------
    {
      const { ctx, drain } = makeCtx();
      const regRes = await worker.fetch(
        new Request('https://legpicker.test/api/push/register', {
          method: 'POST',
          headers: { Authorization: `Bearer ${userToken}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ uid: USER_UID, refreshToken: USER_REFRESH_TOKEN }),
        }),
        baseEnv,
        ctx
      );
      await drain();
      assert.equal(regRes.status, 200);
      assert.equal(db.tables.worker_users.get(USER_UID)?.push_enabled, 1);

      const disableRes = await worker.fetch(
        new Request('https://legpicker.test/api/push/unregister', {
          method: 'POST',
          headers: { Authorization: `Bearer ${userToken}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ uid: USER_UID, reason: 'disabled' }),
        }),
        baseEnv,
        ctx
      );
      await drain();
      assert.equal(disableRes.status, 200);
      assert.equal(db.tables.worker_users.get(USER_UID)?.push_enabled, 0);
      assert.ok(db.tables.closing_users.get(USER_UID)?.encrypted_refresh_token, 'Disabling push must preserve closing_users');

      const signoutRes = await worker.fetch(
        new Request('https://legpicker.test/api/push/unregister', {
          method: 'POST',
          headers: { Authorization: `Bearer ${userToken}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ uid: USER_UID, reason: 'signout', unregisterAll: true }),
        }),
        baseEnv,
        ctx
      );
      await drain();
      assert.equal(signoutRes.status, 200);
      assert.equal(db.tables.closing_users.get(USER_UID)?.encrypted_refresh_token, null, 'Explicit signout must clear closing_users');

      // Re-arm via POST /api/live/odds/key with refreshToken (even with push disabled!)
      const keyRes = await worker.fetch(
        new Request('https://legpicker.test/api/live/odds/key', {
          method: 'POST',
          headers: { Authorization: `Bearer ${userToken}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ apiKey: PERSONAL_ODDS_KEY, refreshToken: USER_REFRESH_TOKEN }),
        }),
        baseEnv,
        ctx
      );
      await drain();
      assert.equal(keyRes.status, 200);
      assert.ok(db.tables.closing_users.get(USER_UID)?.encrypted_refresh_token, 'Saving key must arm closing_users');
    }

    // ------------------------------------------------------------------
    // TEST 3: Strict 20m Pre-Tip Window & Re-run Idempotency across Worker restart
    // ------------------------------------------------------------------
    oddsEventsCalls = 0; // Reset key-validation check count from TEST 2
    const freshWorker = await loadBundledWorker(); // Simulates brand-new Worker isolate with 0 RAM!
    {
      // T - 25m -> Outside 20m window: 0 Odds API credits used
      const { ctx, drain } = makeCtx();
      await freshWorker.scheduled(
        { scheduledTime: t0, cron: '*/2 * * * *' },
        baseEnv,
        ctx
      );
      await drain();
      assert.equal(oddsEventsCalls, 0, 'Must NOT poll Odds API before 20m window');
      assert.equal(oddsDetailCalls.length, 0);
      assert.equal(db.tables.closing_snapshots.size, 0);
    }

    {
      // Simulate time advancing to T - 14m (now = tipMs - 14m)
      const tipMs = Date.parse(tipIn25Min);
      const tInWindow = tipMs - 14 * 60_000;
      const { ctx, drain } = makeCtx();
      await freshWorker.scheduled(
        { scheduledTime: tInWindow, cron: '*/2 * * * *' },
        baseEnv,
        ctx
      );
      await drain();
      assert.equal(oddsDetailCalls.length, 1, 'Inside [0, 20m] window must capture closing odds once');
      assert.equal(db.tables.closing_snapshots.size, 1);
      const snapRow = db.tables.closing_snapshots.get('401800001')!;
      assert.ok(Number(snapRow.closing_captured_at) > 0);
      assert.equal(firestoreProfileReads >= 1, true, 'Must resolve personal key from Firestore via delegated token');

      // Retry at T - 4m -> must NOT double-charge or overwrite existing snapshot
      const prevCaptureTs = Number(snapRow.closing_captured_at);
      const prevOddsCalls = oddsDetailCalls.length;
      const { ctx: ctx2, drain: drain2 } = makeCtx();
      await freshWorker.scheduled(
        { scheduledTime: tipMs - 4 * 60_000, cron: '*/2 * * * *' },
        baseEnv,
        ctx2
      );
      await drain2();
      assert.equal(oddsDetailCalls.length, prevOddsCalls, 'Captured event must never be re-polled or overwritten');
      assert.equal(Number(db.tables.closing_snapshots.get('401800001')!.closing_captured_at), prevCaptureTs);
    }

    // ------------------------------------------------------------------
    // TEST 4: Exact/0.5-lower/bookmaker_mismatch/unavailable & CLV + Non-Overwrite Merge
    // ------------------------------------------------------------------
    {
      const exactRow = JSON.parse(String(db.tables.closing_shadow_logs.get(`${USER_UID}::log-exact`)!.payload_json));
      assert.equal(exactRow.closingMatchType, 'exact_same_book');
      assert.equal(exactRow.closingPrice, 1.95);
      assert.equal(exactRow.closingMarketLine, 25);
      assert.ok(Math.abs(exactRow.clv - (2.1 / 1.95 - 1)) < 1e-5);
      assert.ok(Math.abs(exactRow.clvProbDiff - (1 / 1.95 - 1 / 2.1)) < 1e-5);

      const halfRow = JSON.parse(String(db.tables.closing_shadow_logs.get(`${USER_UID}::log-half-lower`)!.payload_json));
      assert.equal(halfRow.closingMatchType, 'half_lower_same_book');
      assert.equal(halfRow.closingPrice, 1.88);
      assert.equal(halfRow.closingMarketLine, 5.5);

      const mismatchRow = JSON.parse(String(db.tables.closing_shadow_logs.get(`${USER_UID}::log-book-mismatch`)!.payload_json));
      assert.equal(mismatchRow.closingMatchType, 'bookmaker_mismatch');
      assert.equal(mismatchRow.closingPrice ?? null, null);
      assert.equal(mismatchRow.clv ?? null, null);

      const unavailRow = JSON.parse(String(db.tables.closing_shadow_logs.get(`${USER_UID}::log-unavailable`)!.payload_json));
      assert.equal(unavailRow.closingMatchType, 'unavailable');
      assert.equal(unavailRow.closingPrice ?? null, null);

      // Simulate stale client re-syncing without closingPrice; server must preserve & return closing values
      const staleCopy = { ...syncLogs[0], closingPrice: null, closingMatchType: null };
      const { ctx, drain } = makeCtx();
      const res = await freshWorker.fetch(
        new Request('https://legpicker.test/api/research/sync', {
          method: 'POST',
          headers: { Authorization: `Bearer ${userToken}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ watchedGames: [], shadowLogs: [staleCopy] }),
        }),
        baseEnv,
        ctx
      );
      await drain();
      const body = (await res.json()) as { updatedShadowLogs: Array<{ id: string; closingPrice: number; closingMatchType: string }> };
      const returnedExact = body.updatedShadowLogs.find((l) => l.id === 'log-exact');
      assert.equal(returnedExact?.closingPrice, 1.95, 'Server must return preserved closingPrice to client');
      assert.equal(returnedExact?.closingMatchType, 'exact_same_book');

      // Check GET /api/odds/snapshots
      const { ctx: ctxS, drain: drainS } = makeCtx();
      const snapHttp = await freshWorker.fetch(
        new Request('https://legpicker.test/api/odds/snapshots?eids=401800001', {
          headers: { Authorization: `Bearer ${userToken}` },
        }),
        baseEnv,
        ctxS
      );
      await drainS();
      assert.equal(snapHttp.status, 200);
      const snapJson = (await snapHttp.json()) as { snapshots: Record<string, { captures: unknown[] }> };
      assert.ok(snapJson.snapshots['401800001']?.captures?.length >= 1);
    }

    // ------------------------------------------------------------------
    // TEST 5: Past-tip Missed Window marks snapshot_missing without spending Odds API credits
    // ------------------------------------------------------------------
    {
      const pastTip = new Date(Date.now() - 5 * 60_000).toISOString();
      const { ctx, drain } = makeCtx();
      await freshWorker.fetch(
        new Request('https://legpicker.test/api/research/sync', {
          method: 'POST',
          headers: { Authorization: `Bearer ${userToken}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            watchedGames: [
              {
                eid: '401800002',
                game: 'MIA @ NYK',
                start: pastTip,
                home: 'New York Knicks',
                away: 'Miami Heat',
                pendingBetsCount: 1,
                shadowLegsCount: 1,
                markets: ['player_points_alternate'],
              },
            ],
            shadowLogs: [
              {
                ...syncLogs[0],
                id: 'log-past-tip',
                eid: '401800002',
                game: 'MIA @ NYK',
                start: pastTip,
              },
            ],
          }),
        }),
        baseEnv,
        ctx
      );
      await drain();

      const beforeCalls = oddsDetailCalls.length;
      const { ctx: ctxCron, drain: drainCron } = makeCtx();
      await freshWorker.scheduled({ scheduledTime: Date.now(), cron: '*/2 * * * *' }, baseEnv, ctxCron);
      await drainCron();
      assert.equal(oddsDetailCalls.length, beforeCalls, 'Past-tip game must NEVER call Odds API');
      const wgPast = db.tables.closing_watched_games.get('401800002')!;
      assert.equal(wgPast.closing_status, 'snapshot_missing');
      const logPast = JSON.parse(String(db.tables.closing_shadow_logs.get(`${USER_UID}::log-past-tip`)!.payload_json));
      assert.equal(logPast.closingMatchType, 'snapshot_missing');
    }

    // ------------------------------------------------------------------
    // TEST 6: Budget Enforcement + Admin POST /api/live/odds/budget + Metrics Diagnostics
    // ------------------------------------------------------------------
    {
      // Non-admin blocked from setting budget
      const { ctx: ctxNA, drain: drainNA } = makeCtx();
      const nonAdminRes = await freshWorker.fetch(
        new Request('https://legpicker.test/api/live/odds/budget', {
          method: 'POST',
          headers: { Authorization: `Bearer ${userToken}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ limit: 4 }),
        }),
        baseEnv,
        ctxNA
      );
      await drainNA();
      assert.equal(nonAdminRes.status, 403);

      // Admin sets budget to 4 (already used 4 on 401800001 -> 0 remaining today)
      const { ctx: ctxA, drain: drainA } = makeCtx();
      const adminRes = await freshWorker.fetch(
        new Request('https://legpicker.test/api/live/odds/budget', {
          method: 'POST',
          headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ limit: 4 }),
        }),
        baseEnv,
        ctxA
      );
      await drainA();
      assert.equal(adminRes.status, 200);
      const adminJson = (await adminRes.json()) as { limit: number; remainingToday: number };
      assert.equal(adminJson.limit, 4);
      assert.equal(adminJson.remainingToday, 0);

      // Sync a due game 401800003 (tip in 8m, missing home/away to test ESPN scoreboard fallback too!)
      const tipSoon = new Date(Date.now() + 8 * 60_000).toISOString();
      const { ctx: ctxS3, drain: drainS3 } = makeCtx();
      await freshWorker.fetch(
        new Request('https://legpicker.test/api/research/sync', {
          method: 'POST',
          headers: { Authorization: `Bearer ${userToken}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            watchedGames: [
              {
                eid: '401800003',
                game: 'NYK @ MIA',
                start: tipSoon,
                pendingBetsCount: 1,
                shadowLegsCount: 1,
                markets: ['player_points_alternate'],
              },
            ],
            shadowLogs: [],
          }),
        }),
        baseEnv,
        ctxS3
      );
      await drainS3();

      const beforeCalls = oddsDetailCalls.length;
      const { ctx: ctxC, drain: drainC } = makeCtx();
      await freshWorker.scheduled({ scheduledTime: Date.now(), cron: '*/2 * * * *' }, baseEnv, ctxC);
      await drainC();
      assert.equal(oddsDetailCalls.length, beforeCalls, '0 remaining budget must block Odds API spend');
      const wg3 = db.tables.closing_watched_games.get('401800003')!;
      assert.equal(wg3.home, 'Miami Heat', 'Missing team name must be resolved from ESPN scoreboard');
      assert.equal(wg3.closing_status, 'budget_skipped');

      // Now increase budget to 10 & also re-enable push to verify combined cron coexistence + shared subrequest cap
      await freshWorker.fetch(
        new Request('https://legpicker.test/api/push/register', {
          method: 'POST',
          headers: { Authorization: `Bearer ${userToken}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ uid: USER_UID, refreshToken: USER_REFRESH_TOKEN }),
        }),
        baseEnv,
        makeCtx().ctx
      );
      await freshWorker.fetch(
        new Request('https://legpicker.test/api/live/odds/budget', {
          method: 'POST',
          headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ limit: 10 }),
        }),
        baseEnv,
        makeCtx().ctx
      );

      totalSubrequestsInLastRun = 0;
      const { ctx: ctxCombined, drain: drainCombined } = makeCtx();
      await freshWorker.scheduled({ scheduledTime: Date.now(), cron: '*/2 * * * *' }, baseEnv, ctxCombined);
      await drainCombined();
      assert.ok(db.tables.closing_snapshots.get('401800003')?.closing_captured_at, 'Increasing budget allows capture');
      assert.ok(Number(db.tables.worker_users.get(USER_UID)?.last_checked_at) > 0, 'Push cycle also ran in same scheduled invocation');
      assert.ok(totalSubrequestsInLastRun <= 44, `Subrequests (${totalSubrequestsInLastRun}) must stay well under 44 cap`);
    }

    // ------------------------------------------------------------------
    // TEST 7: Metrics Diagnostics + Missing Encryption Secret Reporting + Zero Secret Leaks
    // ------------------------------------------------------------------
    {
      const tip4 = new Date(Date.now() + 7 * 60_000).toISOString();
      const envNoEnc: WorkerEnv = { ...baseEnv, TOKEN_ENCRYPTION_KEY: '' };
      await freshWorker.fetch(
        new Request('https://legpicker.test/api/research/sync', {
          method: 'POST',
          headers: { Authorization: `Bearer ${userToken}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            watchedGames: [
              {
                eid: '401800004',
                game: 'BOS @ LAL',
                start: tip4,
                home: 'Los Angeles Lakers',
                away: 'Boston Celtics',
                pendingBetsCount: 1,
                shadowLegsCount: 1,
                markets: ['player_points_alternate'],
              },
            ],
            shadowLogs: [],
          }),
        }),
        envNoEnc,
        makeCtx().ctx
      );
      const { ctx, drain } = makeCtx();
      await freshWorker.scheduled({ scheduledTime: Date.now(), cron: '*/2 * * * *' }, envNoEnc, ctx);
      await drain();
      const wg4 = db.tables.closing_watched_games.get('401800004')!;
      assert.equal(wg4.closing_status, 'error');
      assert.ok(String(wg4.closing_failure_reason).includes('TOKEN_ENCRYPTION_KEY'));

      const { ctx: ctxM, drain: drainM } = makeCtx();
      const metricsRes = await freshWorker.fetch(
        new Request('https://legpicker.test/api/metrics/api-calls', {
          headers: { Authorization: `Bearer ${adminToken}` },
        }),
        baseEnv,
        ctxM
      );
      await drainM();
      assert.equal(metricsRes.status, 200);
      const metricsText = await metricsRes.text();
      const metrics = JSON.parse(metricsText) as {
        dailyOddsBudget: {
          limit: number;
          closingSnapshotsToday: number;
          closingCapturedCount: number;
          watchedGamesCount: number;
          delegatedAuthConfigured: boolean;
          failureReasons: Array<{ eid: string; reason: string }>;
        };
      };
      assert.equal(metrics.dailyOddsBudget.limit, 10);
      assert.equal(metrics.dailyOddsBudget.closingCapturedCount, 2);
      assert.equal(metrics.dailyOddsBudget.delegatedAuthConfigured, true);
      assert.ok(metrics.dailyOddsBudget.failureReasons.some((f) => f.eid === '401800004'));
      assert.ok(!metricsText.includes(PERSONAL_ODDS_KEY), 'API response must never expose Odds API key');
      assert.ok(!metricsText.includes(USER_REFRESH_TOKEN), 'API response must never expose refresh token');
    }

    // ------------------------------------------------------------------
    // TEST 8: Closed-app >1h Token Refresh Rotation (SecureToken -> Firestore -> Capture)
    // ------------------------------------------------------------------
    {
      const cuRow = db.tables.closing_users.get(USER_UID)!;
      cuRow.id_token_expires_at = Date.now() - 60_000; // Simulate cached ID token expired while iPhone closed
      await freshWorker.fetch(
        new Request('https://legpicker.test/api/live/odds/budget', {
          method: 'POST',
          headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ limit: 30 }),
        }),
        baseEnv,
        makeCtx().ctx
      );
      const { ctx, drain } = makeCtx();
      await freshWorker.scheduled({ scheduledTime: Date.now(), cron: '*/2 * * * *' }, baseEnv, ctx);
      await drain();
      assert.ok(secureTokenCalls >= 1, 'Expired cached ID token must exchange encrypted refresh token via SecureToken API');
      assert.ok(Number(db.tables.closing_snapshots.get('401800004')?.closing_captured_at) > 0, 'Refreshed token must retrieve Odds API key and capture closing snapshot');
    }

    // ------------------------------------------------------------------
    // TEST 9: Multi-User Isolation (colliding shadow log IDs & non-admin metrics)
    // ------------------------------------------------------------------
    {
      const userBUid = 'otherUserUid789';
      const userBToken = await signer.signToken({ uid: userBUid, email: 'userb@legpicker.test' });
      const userBLog = {
        ...syncLogs[2], // same id 'log-book-mismatch' and same eid '401800001'
        bookmaker: 'Ladbrokes',
        bookmakerKey: 'ladbrokes_au',
        placedBetId: 99999,
      };
      const { ctx, drain } = makeCtx();
      const resB = await freshWorker.fetch(
        new Request('https://legpicker.test/api/research/sync', {
          method: 'POST',
          headers: { Authorization: `Bearer ${userBToken}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ watchedGames: [], shadowLogs: [userBLog] }),
        }),
        baseEnv,
        ctx
      );
      await drain();
      assert.equal(resB.status, 200);
      const bodyB = (await resB.json()) as {
        updatedShadowLogs: Array<{ id: string; closingPrice: number; closingMatchType: string }>;
      };
      assert.equal(bodyB.updatedShadowLogs.length, 1);
      assert.equal(bodyB.updatedShadowLogs[0].closingPrice, 2.2, 'User B on Ladbrokes gets 2.2 closing price');
      assert.equal(bodyB.updatedShadowLogs[0].closingMatchType, 'exact_same_book');

      // User A's row with the SAME client ID remains completely untouched
      const userARow = JSON.parse(
        String(db.tables.closing_shadow_logs.get(`${USER_UID}::log-book-mismatch`)!.payload_json)
      );
      assert.equal(userARow.closingMatchType, 'bookmaker_mismatch');
      assert.equal(userARow.placedBetId ?? null, null);

      // Non-admin User B metrics do not include User A's watched games
      const metricsResB = await freshWorker.fetch(
        new Request('https://legpicker.test/api/metrics/api-calls', {
          headers: { Authorization: `Bearer ${userBToken}` },
        }),
        baseEnv,
        makeCtx().ctx
      );
      assert.equal(metricsResB.status, 200);
      const metricsJsonB = (await metricsResB.json()) as {
        dailyOddsBudget: { watchedGamesCount: number; failureReasons: unknown[] };
      };
      assert.equal(metricsJsonB.dailyOddsBudget.watchedGamesCount, 0);
      assert.equal(metricsJsonB.dailyOddsBudget.failureReasons.length, 0);
    }

    // ------------------------------------------------------------------
    // TEST 10: API Key Fallback Prevention (5 scenarios) + End-to-End D1 Eligibility Immutability
    // ------------------------------------------------------------------
    {
      const SHARED_FALLBACK_KEY = 'old_exhausted_shared_worker_key_99999';
      const envWithSharedFallback: WorkerEnv = {
        ...baseEnv,
        ODDS_API_KEY: SHARED_FALLBACK_KEY,
        ODDS_API_KEYS: `user@legpicker.test=${SHARED_FALLBACK_KEY}`,
      };

      const syncInWindowGame = async (eid: string, envArg: WorkerEnv) => {
        const tipSoon = new Date(Date.now() + 9 * 60_000).toISOString();
        const { ctx, drain } = makeCtx();
        await freshWorker.fetch(
          new Request('https://legpicker.test/api/research/sync', {
            method: 'POST',
            headers: { Authorization: `Bearer ${userToken}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({
              watchedGames: [
                {
                  eid,
                  game: 'BOS @ LAL',
                  start: tipSoon,
                  home: 'Los Angeles Lakers',
                  away: 'Boston Celtics',
                  pendingBetsCount: 1,
                  shadowLegsCount: 1,
                  markets: ['player_points_alternate'],
                },
              ],
              shadowLogs: [],
            }),
          }),
          envArg,
          ctx
        );
        await drain();
      };

      // API Key Test 1: Personal Firestore key is authoritative even when shared ODDS_API_KEY exists
      {
        observedOddsApiKeys = [];
        userPersonalKeyInFirestore = PERSONAL_ODDS_KEY;
        firestoreProfileHttpStatus = 200;
        const { ctx, drain } = makeCtx();
        const statusRes = await freshWorker.fetch(
          new Request('https://legpicker.test/api/live/odds/status', {
            headers: { Authorization: `Bearer ${userToken}` },
          }),
          envWithSharedFallback,
          ctx
        );
        await drain();
        assert.equal(statusRes.status, 200);
        const statusJson = (await statusRes.json()) as {
          configured: boolean;
          quota: { keyScope: string; keyLast4: string | null; keyStatus: string };
        };
        assert.equal(statusJson.configured, true);
        assert.equal(statusJson.quota.keyScope, 'personal');
        assert.equal(statusJson.quota.keyLast4, PERSONAL_ODDS_KEY.slice(-4));
        assert.equal(statusJson.quota.keyStatus, 'ok');
      }

      // API Key Test 2: Firestore lookup fails (HTTP 500) -> MUST NOT fall back to ODDS_API_KEY / ODDS_API_KEYS
      {
        observedOddsApiKeys = [];
        firestoreProfileHttpStatus = 500;
        cacheStore.clear(); // force fresh /events call if any key leaked
        const beforeOddsCalls = oddsDetailCalls.length;
        await syncInWindowGame('401800010', envWithSharedFallback);
        const { ctx: ctxCron, drain: drainCron } = makeCtx();
        await freshWorker.scheduled({ scheduledTime: Date.now(), cron: '*/2 * * * *' }, envWithSharedFallback, ctxCron);
        await drainCron();

        assert.equal(oddsDetailCalls.length, beforeOddsCalls, 'Firestore 500 must NOT spend credits on fallback key');
        assert.ok(!observedOddsApiKeys.includes(SHARED_FALLBACK_KEY), 'Firestore 500 must NEVER use fallback ODDS_API_KEY');
        const wg = db.tables.closing_watched_games.get('401800010')!;
        assert.equal(wg.closing_status, 'error');
        assert.ok(String(wg.closing_failure_reason).startsWith('firestore_key_lookup_failed:'));
        assert.ok(!/monthly quota exhausted/i.test(String(wg.closing_failure_reason)));

        // Interactive status, /api/live/odds, and /api/metrics/api-calls also refuse silent fallback
        const statusErrRes = await freshWorker.fetch(
          new Request('https://legpicker.test/api/live/odds/status', {
            headers: { Authorization: `Bearer ${userToken}` },
          }),
          envWithSharedFallback,
          makeCtx().ctx
        );
        const statusErrJson = (await statusErrRes.json()) as {
          configured: boolean;
          quota: { keyScope: string; keyStatus: string };
        };
        assert.equal(statusErrJson.configured, false);
        assert.equal(statusErrJson.quota.keyScope, 'none');
        assert.equal(statusErrJson.quota.keyStatus, 'firestore_key_lookup_failed');

        const liveErrRes = await freshWorker.fetch(
          new Request('https://legpicker.test/api/live/odds?home=Los%20Angeles%20Lakers&away=Boston%20Celtics&markets=player_points_alternate', {
            headers: { Authorization: `Bearer ${userToken}` },
          }),
          envWithSharedFallback,
          makeCtx().ctx
        );
        assert.equal(liveErrRes.status, 503);
        const liveErrJson = (await liveErrRes.json()) as { error: string; quota: { keyStatus: string } };
        assert.ok(liveErrJson.error.includes('firestore_key_lookup_failed'));
        assert.equal(liveErrJson.quota.keyStatus, 'firestore_key_lookup_failed');
        assert.ok(!observedOddsApiKeys.includes(SHARED_FALLBACK_KEY));

        const metricsErrRes = await freshWorker.fetch(
          new Request('https://legpicker.test/api/metrics/api-calls', {
            headers: { Authorization: `Bearer ${adminToken}` },
          }),
          envWithSharedFallback,
          makeCtx().ctx
        );
        const metricsErrJson = (await metricsErrRes.json()) as {
          oddsQuota: { keyScope: string; keyStatus: string };
          dailyOddsBudget: { failureReasons: Array<{ eid: string; errorCode?: string }> };
        };
        assert.equal(metricsErrJson.oddsQuota.keyStatus, 'firestore_key_lookup_failed');
        assert.equal(
          metricsErrJson.dailyOddsBudget.failureReasons.find((f) => f.eid === '401800010')?.errorCode,
          'firestore_key_lookup_failed'
        );
        // Mark 401800010 captured so later tests don't re-evaluate it
        db.tables.closing_watched_games.get('401800010')!.closing_captured_at = Date.now();
        firestoreProfileHttpStatus = 200;
      }

      // API Key Test 3: Delegated Firebase auth stale / revoked -> MUST NOT fall back to ODDS_API_KEY
      {
        observedOddsApiKeys = [];
        const { ctx: ctxSync, drain: drainSync } = makeCtx();
        await freshWorker.fetch(
          new Request('https://legpicker.test/api/research/sync', {
            method: 'POST',
            headers: { Authorization: `Bearer ${userToken}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({
              watchedGames: [
                {
                  eid: '401800011',
                  game: 'BOS @ LAL',
                  start: new Date(Date.now() + 25 * 60_000).toISOString(),
                  home: 'Los Angeles Lakers',
                  away: 'Boston Celtics',
                  pendingBetsCount: 1,
                  shadowLegsCount: 1,
                  markets: ['player_points_alternate'],
                },
              ],
              shadowLogs: [],
            }),
          }),
          envWithSharedFallback,
          ctxSync
        );
        await drainSync();

        firestoreRevokeMode = true;
        const cu = db.tables.closing_users.get(USER_UID)!;
        cu.id_token_expires_at = Date.now() - 60_000; // force refresh token exchange -> TOKEN_EXPIRED
        const wu = db.tables.worker_users.get(USER_UID);
        if (wu) wu.id_token_expires_at = Date.now() - 60_000;
        const beforeOddsCalls = oddsDetailCalls.length;
        const { ctx, drain } = makeCtx();
        await freshWorker.scheduled(
          { scheduledTime: Date.now() + 12 * 60_000, cron: '*/2 * * * *' },
          envWithSharedFallback,
          ctx
        );
        await drain();

        assert.equal(oddsDetailCalls.length, beforeOddsCalls, 'Revoked delegated auth must NOT call Odds API with shared key');
        assert.ok(!observedOddsApiKeys.includes(SHARED_FALLBACK_KEY), 'Revoked delegated auth must NEVER fall back to ODDS_API_KEY');
        const wg = db.tables.closing_watched_games.get('401800011')!;
        assert.equal(wg.closing_status, 'error');
        assert.ok(String(wg.closing_failure_reason).startsWith('delegated_auth_stale:'));
        assert.ok(!/monthly quota exhausted/i.test(String(wg.closing_failure_reason)));

        // Interactive Firestore 401 also returns delegated_auth_stale without fallback
        firestoreProfileHttpStatus = 401;
        const statusStaleRes = await freshWorker.fetch(
          new Request('https://legpicker.test/api/live/odds/status', {
            headers: { Authorization: `Bearer ${userToken}` },
          }),
          envWithSharedFallback,
          makeCtx().ctx
        );
        const statusStaleJson = (await statusStaleRes.json()) as {
          configured: boolean;
          quota: { keyStatus: string; keyScope: string };
        };
        assert.equal(statusStaleJson.configured, false);
        assert.equal(statusStaleJson.quota.keyScope, 'none');
        assert.equal(statusStaleJson.quota.keyStatus, 'delegated_auth_stale');

        firestoreProfileHttpStatus = 200;
        firestoreRevokeMode = false;
        db.tables.closing_watched_games.get('401800011')!.closing_captured_at = Date.now();

        // Re-arm closing_users cleanly for subsequent tests
        await freshWorker.fetch(
          new Request('https://legpicker.test/api/live/odds/key', {
            method: 'POST',
            headers: { Authorization: `Bearer ${userToken}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({ apiKey: PERSONAL_ODDS_KEY, refreshToken: USER_REFRESH_TOKEN }),
          }),
          baseEnv,
          makeCtx().ctx
        );
      }

      // API Key Test 4: User explicitly has NO personal key in Firestore (200 OK empty) -> shared Worker key works ONLY when explicitly configured, otherwise personal_key_missing
      {
        userPersonalKeyInFirestore = '';
        const sharedOnlyEnv: WorkerEnv = {
          ...baseEnv,
          ODDS_API_KEY: SHARED_FALLBACK_KEY,
        };
        const statusSharedRes = await freshWorker.fetch(
          new Request('https://legpicker.test/api/live/odds/status', {
            headers: { Authorization: `Bearer ${userToken}` },
          }),
          sharedOnlyEnv,
          makeCtx().ctx
        );
        const statusSharedJson = (await statusSharedRes.json()) as {
          configured: boolean;
          quota: { keyScope: string; keyStatus: string };
        };
        assert.equal(statusSharedJson.configured, true);
        assert.equal(statusSharedJson.quota.keyScope, 'shared');
        assert.equal(statusSharedJson.quota.keyStatus, 'ok');

        // Without any shared secret configured -> personal_key_missing
        const statusNoneRes = await freshWorker.fetch(
          new Request('https://legpicker.test/api/live/odds/status', {
            headers: { Authorization: `Bearer ${userToken}` },
          }),
          baseEnv,
          makeCtx().ctx
        );
        const statusNoneJson = (await statusNoneRes.json()) as {
          configured: boolean;
          quota: { keyScope: string; keyStatus: string };
        };
        assert.equal(statusNoneJson.configured, false);
        assert.equal(statusNoneJson.quota.keyScope, 'none');
        assert.equal(statusNoneJson.quota.keyStatus, 'personal_key_missing');

        userPersonalKeyInFirestore = PERSONAL_ODDS_KEY;
      }

      // API Key Test 5: Non-quota 401 rejected key is NOT misclassified as monthly quota exhaustion; genuine OUT_OF_USAGE_CREDITS IS
      {
        cacheStore.clear();
        oddsEventsForceStatus = 401;
        oddsEventsForceBody = JSON.stringify({ message: 'Invalid API key', error_code: 'INVALID_KEY' });
        const invalidKeyRes = await freshWorker.fetch(
          new Request('https://legpicker.test/api/live/odds?home=Los%20Angeles%20Lakers&away=Boston%20Celtics&markets=player_points_alternate', {
            headers: { Authorization: `Bearer ${userToken}` },
          }),
          baseEnv,
          makeCtx().ctx
        );
        assert.equal(invalidKeyRes.status, 401, 'Non-quota 401 must stay 401, not 429 quota exhausted');
        const invalidKeyJson = (await invalidKeyRes.json()) as { error: string; quota: { remaining: number | null } };
        assert.ok(invalidKeyJson.error.includes('rejected by The Odds API'));
        assert.notEqual(invalidKeyJson.quota.remaining, 0, 'Non-quota 401 must NOT overwrite remaining quota to 0');

        oddsEventsForceStatus = 401;
        oddsEventsForceBody = JSON.stringify({ message: 'Usage quota has been reached', error_code: 'OUT_OF_USAGE_CREDITS' });
        const exhaustedRes = await freshWorker.fetch(
          new Request('https://legpicker.test/api/live/odds?home=Los%20Angeles%20Lakers&away=Boston%20Celtics&markets=player_points_alternate', {
            headers: { Authorization: `Bearer ${userToken}` },
          }),
          baseEnv,
          makeCtx().ctx
        );
        assert.equal(exhaustedRes.status, 429, 'OUT_OF_USAGE_CREDITS must return 429');
        const exhaustedJson = (await exhaustedRes.json()) as { quota: { remaining: number | null } };
        assert.equal(exhaustedJson.quota.remaining, 0);

        oddsEventsForceStatus = 200;
        oddsEventsForceBody = '';
      }

      // End-to-End Worker D1 Eligibility Immutability via /api/research/sync
      {
        const origLog = {
          ...syncLogs[0],
          id: 'log-eligibility-immutable',
          eligible: true,
          exclusionReason: null,
        };
        const { ctx: c1, drain: d1 } = makeCtx();
        const r1 = await freshWorker.fetch(
          new Request('https://legpicker.test/api/research/sync', {
            method: 'POST',
            headers: { Authorization: `Bearer ${userToken}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({ watchedGames: [], shadowLogs: [origLog] }),
          }),
          baseEnv,
          c1
        );
        await d1();
        assert.equal(r1.status, 200);

        // Stale client later sends already_bet false eligibility -> D1 preserves true & records alreadyBet separately
        const { ctx: c2, drain: d2 } = makeCtx();
        const r2 = await freshWorker.fetch(
          new Request('https://legpicker.test/api/research/sync', {
            method: 'POST',
            headers: { Authorization: `Bearer ${userToken}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({
              watchedGames: [],
              shadowLogs: [
                {
                  ...origLog,
                  eligible: false,
                  exclusionReason: 'Player already included in a saved bet on this slate',
                },
              ],
            }),
          }),
          baseEnv,
          c2
        );
        await d2();
        assert.equal(r2.status, 200);
        const stored = JSON.parse(
          String(db.tables.closing_shadow_logs.get(`${USER_UID}::log-eligibility-immutable`)!.payload_json)
        );
        assert.equal(stored.eligible, true);
        assert.equal(stored.exclusionReason, null);
        assert.equal(stored.alreadyBet, true);
        assert.equal(stored.placementExclusionReason, 'Player already included in a saved bet on this slate');
      }
    }

    // ------------------------------------------------------------------
    // TEST 11: Closing Capture Reliability - Part 1
    // (watchlist prioritisation, multiple captures per cycle, 21-subrequest push reserve,
    //  error isolation, and historical record preservation)
    // ------------------------------------------------------------------
    {
      const relDb = new MockD1Database();
      const relWorker = await loadBundledWorker();
      const relNow = Date.now();

      // Seed an existing historical settled log & old unsettled watched game in D1
      relDb.tables.closing_watched_games.set('401700001', {
        eid: '401700001',
        game: 'OLD @ HIST',
        start: new Date(relNow - 48 * 3600_000).toISOString(),
        start_ms: relNow - 48 * 3600_000,
        home: 'Historical Home',
        away: 'Historical Away',
        pending_bets_count: 1,
        shadow_legs_count: 2,
        markets_json: JSON.stringify(['player_points_alternate']),
        owner_uid: USER_UID,
        owner_email: 'user@legpicker.test',
        first_watched_at: relNow - 50 * 3600_000,
        closing_captured_at: 0,
        closing_status: 'pending',
        closing_failure_reason: '',
        in_flight_until: 0,
        updated_at: relNow - 48 * 3600_000,
      });
      relDb.tables.closing_shadow_logs.set(`${USER_UID}::hist-log-1`, {
        id: `${USER_UID}::hist-log-1`,
        eid: '401700001',
        owner_uid: USER_UID,
        settled: 1,
        closing_captured_at: 0,
        created_at: relNow - 48 * 3600_000,
        payload_json: JSON.stringify({ ...syncLogs[0], id: 'hist-log-1', eid: '401700001', settled: true }),
        updated_at: relNow - 48 * 3600_000,
      });

      const relEnv: WorkerEnv = { ...baseEnv, DB: relDb };
      // Save user delegated auth + key
      await relWorker.fetch(
        new Request('https://legpicker.test/api/live/odds/key', {
          method: 'POST',
          headers: { Authorization: `Bearer ${userToken}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ apiKey: PERSONAL_ODDS_KEY, refreshToken: USER_REFRESH_TOKEN }),
        }),
        relEnv,
        makeCtx().ctx
      );
      await relWorker.fetch(
        new Request('https://legpicker.test/api/live/odds/budget', {
          method: 'POST',
          headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ limit: 50 }),
        }),
        relEnv,
        makeCtx().ctx
      );

      // Scenario 1 & 2 & 6: Send 55 old already-started unsettled games FIRST + 15 upcoming games LAST
      const oldGames = Array.from({ length: 55 }, (_, i) => ({
        eid: `40171${String(i).padStart(4, '0')}`,
        game: `OLD${i} @ LEG`,
        start: new Date(relNow - (i + 2) * 3600_000).toISOString(),
        home: 'Legacy Home',
        away: `Old ${i}`,
        pendingBetsCount: 1,
        shadowLegsCount: 1,
        markets: ['player_points_alternate'],
      }));
      const upcomingGames = Array.from({ length: 15 }, (_, i) => ({
        eid: `40190${String(i).padStart(4, '0')}`,
        game: i === 0 ? 'DEN @ PHX' : i === 1 ? 'PHI @ MIL' : i === 2 ? 'DAL @ GSW' : `UP${i} @ NBA`,
        start: new Date(relNow + (i === 0 ? 26 : i === 1 ? 28 : i === 2 ? 30 : 80 + i * 10) * 60_000).toISOString(),
        home: i === 0 ? 'Phoenix Suns' : i === 1 ? 'Milwaukee Bucks' : i === 2 ? 'Golden State Warriors' : `Home ${i}`,
        away: i === 0 ? 'Denver Nuggets' : i === 1 ? 'Philadelphia 76ers' : i === 2 ? 'Dallas Mavericks' : `Away ${i}`,
        pendingBetsCount: 1,
        shadowLegsCount: 1,
        markets: ['player_points_alternate'],
      }));

      // Unsorted payload: old games first, upcoming games last
      const syncOverflowCtx = makeCtx();
      const syncOverflowRes = await relWorker.fetch(
        new Request('https://legpicker.test/api/research/sync', {
          method: 'POST',
          headers: { Authorization: `Bearer ${userToken}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            watchedGames: [...oldGames, ...upcomingGames],
            shadowLogs: [],
          }),
        }),
        relEnv,
        syncOverflowCtx.ctx
      );
      await syncOverflowCtx.drain();
      assert.equal(syncOverflowRes.status, 200);

      for (const ug of upcomingGames) {
        assert.ok(
          relDb.tables.closing_watched_games.has(ug.eid),
          `Upcoming game ${ug.eid} must NOT be crowded out by older unsettled games`
        );
      }
      // Verify the 45 most recent old games fit in remaining slots (15 + 45 = 60)
      assert.ok(relDb.tables.closing_watched_games.has(oldGames[0].eid), 'Most recent unsettled game kept');
      assert.ok(!relDb.tables.closing_watched_games.has(oldGames[54].eid), 'Oldest overflow game deferred past cap');
      // Verify pre-existing historical game & settled shadow log are preserved untouched
      assert.ok(relDb.tables.closing_watched_games.has('401700001'), 'Existing historical game must remain preserved');
      assert.ok(relDb.tables.closing_shadow_logs.has(`${USER_UID}::hist-log-1`), 'Historical settled log must remain preserved');

      // Scenario 2 (poller): Insert 65 terminal snapshot_missing games older than upcoming games
      for (let i = 0; i < 65; i++) {
        const eid = `40160${String(i).padStart(4, '0')}`;
        relDb.tables.closing_watched_games.set(eid, {
          eid,
          game: `MISS${i} @ OLD`,
          start: new Date(relNow - (100 + i) * 3600_000).toISOString(),
          start_ms: relNow - (100 + i) * 3600_000,
          home: 'Missed Home',
          away: 'Missed Away',
          pending_bets_count: 1,
          shadow_legs_count: 1,
          markets_json: JSON.stringify(['player_points_alternate']),
          owner_uid: USER_UID,
          owner_email: 'user@legpicker.test',
          first_watched_at: relNow - (105 + i) * 3600_000,
          closing_captured_at: 0,
          closing_status: 'snapshot_missing',
          closing_failure_reason: 'Past tip',
          in_flight_until: 0,
          updated_at: relNow - (100 + i) * 3600_000,
        });
      }

      // Scenario 3 & 4: Capture multiple eligible games in ONE scheduled cycle while strictly keeping 21-subrequest push reserve!
      cacheStore.clear();
      oddsRemainingHeader = 480;
      totalSubrequestsInLastRun = 0;
      cacheSubrequestsInLastRun = 0;
      relDb.d1Subrequests = 0;
      relDb.closingD1Subrequests = 0;
      relDb.pushD1Subrequests = 0;
      const beforeMultiCalls = oddsDetailCalls.length;
      const { ctx: relCtx1, drain: relDrain1 } = makeCtx();
      await relWorker.scheduled({ scheduledTime: relNow + 19 * 60_000, cron: '*/2 * * * *' }, relEnv, relCtx1);
      await relDrain1();

      const capturedInCycle1 = [
        '401900000',
        '401900001',
        '401900002',
      ].filter((eid) => Number(relDb.tables.closing_snapshots.get(eid)?.closing_captured_at) > 0);
      assert.ok(
        capturedInCycle1.length >= 2,
        `Expected >= 2 games captured in a single cron cycle (got ${capturedInCycle1.length}; status=${relDb.tables.closing_config.get(1)?.last_poll_status}; g0=${relDb.tables.closing_watched_games.get('401900000')?.closing_status}:${relDb.tables.closing_watched_games.get('401900000')?.closing_failure_reason})`
      );
      const closingSubrequests1 = totalSubrequestsInLastRun + cacheSubrequestsInLastRun + relDb.closingD1Subrequests;
      const totalCycleSubrequests1 = totalSubrequestsInLastRun + cacheSubrequestsInLastRun + relDb.d1Subrequests;
      assert.ok(
        closingSubrequests1 <= 23,
        `Closing poller used ${closingSubrequests1} (http=${totalSubrequestsInLastRun}, cache=${cacheSubrequestsInLastRun}, closingD1=${relDb.closingD1Subrequests}), breaching the 21-subrequest push reserve (max 23 of 44)`
      );
      assert.ok(
        totalCycleSubrequests1 <= 44,
        `Combined scheduled cycle used ${totalCycleSubrequests1}, exceeding the 44 subrequest cap`
      );
      assert.ok(
        oddsDetailCalls.length - beforeMultiCalls >= 2,
        'Odds API detail endpoint should have been called for multiple games in one cycle'
      );

      // Scenario 5: One game failing (HTTP 500) must NOT prevent other eligible games from capturing
      const failDb = new MockD1Database();
      const failWorker = await loadBundledWorker();
      const failNow = Date.now();
      const failEnv: WorkerEnv = { ...baseEnv, DB: failDb };
      await failWorker.fetch(
        new Request('https://legpicker.test/api/live/odds/key', {
          method: 'POST',
          headers: { Authorization: `Bearer ${userToken}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ apiKey: PERSONAL_ODDS_KEY, refreshToken: USER_REFRESH_TOKEN }),
        }),
        failEnv,
        makeCtx().ctx
      );
      await failWorker.fetch(
        new Request('https://legpicker.test/api/live/odds/budget', {
          method: 'POST',
          headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ limit: 50 }),
        }),
        failEnv,
        makeCtx().ctx
      );
      const failSyncCtx = makeCtx();
      await failWorker.fetch(
        new Request('https://legpicker.test/api/research/sync', {
          method: 'POST',
          headers: { Authorization: `Bearer ${userToken}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            watchedGames: [
              {
                eid: '401950001',
                game: 'DEN @ PHX',
                start: new Date(failNow + 25 * 60_000).toISOString(),
                home: 'Phoenix Suns',
                away: 'Denver Nuggets',
                pendingBetsCount: 1,
                shadowLegsCount: 1,
                markets: ['player_points_alternate'],
              },
              {
                eid: '401950002',
                game: 'PHI @ MIL',
                start: new Date(failNow + 27 * 60_000).toISOString(),
                home: 'Milwaukee Bucks',
                away: 'Philadelphia 76ers',
                pendingBetsCount: 1,
                shadowLegsCount: 1,
                markets: ['player_points_alternate'],
              },
            ],
            shadowLogs: [],
          }),
        }),
        failEnv,
        failSyncCtx.ctx
      );
      await failSyncCtx.drain();

      failingOddsEventIds.add('odds_evt_suns_nuggets');
      totalSubrequestsInLastRun = 0;
      cacheSubrequestsInLastRun = 0;
      failDb.d1Subrequests = 0;
      const { ctx: failCtx, drain: failDrain } = makeCtx();
      await failWorker.scheduled({ scheduledTime: failNow + 19 * 60_000, cron: '*/2 * * * *' }, failEnv, failCtx);
      await failDrain();
      failingOddsEventIds.clear();

      assert.equal(
        failDb.tables.closing_watched_games.get('401950001')?.closing_status,
        'error',
        'Failing game must be recorded as error'
      );
      assert.ok(
        Number(failDb.tables.closing_snapshots.get('401950002')?.closing_captured_at) > 0,
        `Second eligible game must still capture even when first game fails with HTTP 500 (status=${failDb.tables.closing_config.get(1)?.last_poll_status})`
      );
      assert.ok(
        totalSubrequestsInLastRun + cacheSubrequestsInLastRun + failDb.d1Subrequests <= 23,
        `Error+capture cycle (${totalSubrequestsInLastRun + cacheSubrequestsInLastRun + failDb.d1Subrequests}) must preserve 21-subrequest push reserve`
      );
    }

    // ------------------------------------------------------------------
    // TEST 12: Closing Capture Reliability - Part 2
    // (monthly quota-aware downshifting, confirmed placed-bet priority,
    //  alreadyBet safeguard, unique market dedup, 21-subrequest reserve,
    //  and Stage 1 tracking immutability)
    // ------------------------------------------------------------------
    {
      const mkLeg = (overrides: Partial<ShadowLegLog> & { id: string; stat: ShadowLegLog['stat'] }): ShadowLegLog => ({
        pid: overrides.pid ?? overrides.id,
        name: overrides.name ?? `Player ${overrides.id}`,
        team: overrides.team ?? 'LAL',
        line: overrides.line ?? 20,
        odds: overrides.odds ?? 1.85,
        priceAtBuild: overrides.priceAtBuild ?? overrides.odds ?? 1.85,
        offered: true,
        implied: 1 / (overrides.odds ?? 1.85),
        modelProb: 0.65,
        edge: 0.1,
        streak: overrides.streak ?? 5,
        last5: [22, 24, 21, 25, 23],
        last10: [22, 24, 21, 25, 23, 20, 26, 22, 24, 21],
        withoutValues: [],
        avgMin5: 32,
        b2b: false,
        outPlayers: [],
        hoursToTip: 0.4,
        avgDivLine: overrides.avgDivLine ?? 1.08,
        game: 'BOS @ LAL',
        eid: '401990001',
        start: new Date(Date.now() + 25 * 60_000).toISOString(),
        eligible: overrides.eligible ?? true,
        createdAt: Date.now() - 60_000,
        ...overrides,
      });

      const placedHighOdds = mkLeg({
        id: 'p-placed-blk',
        stat: 'BLK',
        odds: 1.9,
        avgDivLine: 1.02,
        streak: 3,
        placed: true,
        placedBetId: 101,
      });
      const placedByIdOnly = mkLeg({
        id: 'p-placed-id-stl',
        stat: 'STL',
        odds: 1.55,
        avgDivLine: 1.05,
        streak: 4,
        placed: null,
        placedBetId: 102,
      });
      const unplacedTopBand = mkLeg({
        id: 'u-top-pts',
        stat: 'PTS',
        odds: 1.25,
        avgDivLine: 1.25,
        streak: 9,
        eligible: true,
      });
      const alreadyBetOnly = mkLeg({
        id: 'u-already-bet-ast',
        stat: 'AST',
        odds: 1.22,
        avgDivLine: 1.3,
        streak: 10,
        eligible: true,
        alreadyBet: true,
        placed: null,
        placedBetId: null,
      });
      const unplacedReb = mkLeg({
        id: 'u-reb',
        stat: 'REB',
        odds: 1.5,
        avgDivLine: 1.1,
        streak: 6,
        eligible: true,
      });
      const unplacedIneligible = mkLeg({
        id: 'u-inelig-3pm',
        stat: '3PM',
        odds: 1.28,
        avgDivLine: 1.4,
        streak: 12,
        eligible: false,
        exclusionReason: 'below_min_odds',
      });

      // Scenario 6 & 7 & 9: Confirmed placed bets rank ahead of unplaced (even better band),
      // keep existing internal ranking order, and alreadyBet alone does NOT get priority.
      assert.equal(isConfirmedPlacedBetWorker(placedHighOdds), true);
      assert.equal(isConfirmedPlacedBetWorker(placedByIdOnly), true);
      assert.equal(isConfirmedPlacedBetWorker(alreadyBetOnly), false);
      assert.equal(isConfirmedPlacedBetWorker(unplacedTopBand), false);

      const snapshotBefore = JSON.stringify([placedHighOdds, placedByIdOnly, alreadyBetOnly, unplacedTopBand, unplacedReb, unplacedIneligible]);
      const ranked = rankClosingLegsWorker([
        unplacedIneligible,
        unplacedTopBand,
        alreadyBetOnly,
        placedHighOdds,
        unplacedReb,
        placedByIdOnly,
      ]);
      // Tier 0: placedByIdOnly (1.55, band 1) before placedHighOdds (1.90, band 2)
      assert.equal(ranked[0].id, 'p-placed-id-stl', 'Placed bets must keep existing band/avg/streak order amongst themselves');
      assert.equal(ranked[1].id, 'p-placed-blk', 'Second placed bet must still outrank all unplaced shadow legs');
      // Tier 1: alreadyBetOnly (1.22, avg 1.30) and unplacedTopBand (1.25, avg 1.25) both band 0, ordered by avgDivLine desc
      assert.equal(ranked[2].id, 'u-already-bet-ast', 'alreadyBet without placed/placedBetId stays in Tier 1 unplaced order');
      assert.equal(ranked[3].id, 'u-top-pts');
      assert.equal(ranked[4].id, 'u-reb');
      // Tier 2: ineligible unplaced leg comes last
      assert.equal(ranked[5].id, 'u-inelig-3pm', 'Ineligible unplaced leg must rank behind eligible shadow legs');

      // Scenario 8: selectTop3RankedLegsWorker puts 2 placed bets first and fills 3rd slot with best-ranked eligible shadow leg
      const top3Sel = selectTop3RankedLegsWorker([unplacedIneligible, unplacedReb, unplacedTopBand, placedHighOdds, placedByIdOnly]);
      assert.deepEqual(top3Sel.map((l) => l.id), ['p-placed-id-stl', 'p-placed-blk', 'u-top-pts']);

      // Verify ineligible leg fills slot only when fewer than 3 Tier 0+1 legs exist
      const top3WithFallback = selectTop3RankedLegsWorker([unplacedIneligible, placedHighOdds]);
      assert.deepEqual(top3WithFallback.map((l) => l.id), ['p-placed-blk', 'u-inelig-3pm']);

      // Scenario 11: Ranking/market selection never mutates Stage 1 eligibility or placement fields
      assert.equal(
        JSON.stringify([placedHighOdds, placedByIdOnly, alreadyBetOnly, unplacedTopBand, unplacedReb, unplacedIneligible]),
        snapshotBefore,
        'Part 2 ranking helpers must never mutate shadow leg records'
      );

      // Scenario 1: Full markets selected when both daily and monthly budgets permit
      const fiveMarketLegs = [placedHighOdds, placedByIdOnly, unplacedTopBand, alreadyBetOnly, unplacedReb];
      const fullSel = chooseClosingMarketsWorker({
        gameShadowLegs: fiveMarketLegs,
        watchedMarkets: ['player_points_alternate', 'player_points_alternate'],
        remainingBudget: 30,
        remainingMonthlyQuota: 100,
      });
      assert.equal(fullSel.withinBudget, true);
      assert.equal(fullSel.selectionMode, 'full');
      assert.equal(fullSel.limitedBy, 'none');
      assert.equal(fullSel.markets.length, 5);

      // Scenario 2: Daily budget constraints downshift safely (full -> top3 -> capped -> none)
      const dailyTop3 = chooseClosingMarketsWorker({
        gameShadowLegs: fiveMarketLegs,
        watchedMarkets: [],
        remainingBudget: 3,
        remainingMonthlyQuota: 100,
      });
      assert.equal(dailyTop3.selectionMode, 'top3');
      assert.equal(dailyTop3.limitedBy, 'daily_budget');
      assert.deepEqual(dailyTop3.markets, [
        'player_steals_alternate',
        'player_blocks_alternate',
        'player_assists_alternate',
      ]);

      const dailyCapped2 = chooseClosingMarketsWorker({
        gameShadowLegs: fiveMarketLegs,
        watchedMarkets: [],
        remainingBudget: 2,
        remainingMonthlyQuota: 100,
      });
      assert.equal(dailyCapped2.selectionMode, 'capped');
      assert.equal(dailyCapped2.limitedBy, 'daily_budget');
      assert.deepEqual(dailyCapped2.markets, ['player_steals_alternate', 'player_blocks_alternate']);

      const dailyZero = chooseClosingMarketsWorker({
        gameShadowLegs: fiveMarketLegs,
        watchedMarkets: [],
        remainingBudget: 0,
        remainingMonthlyQuota: 100,
      });
      assert.equal(dailyZero.withinBudget, false);
      assert.equal(dailyZero.selectionMode, 'none');
      assert.equal(dailyZero.limitedBy, 'daily_budget');
      assert.deepEqual(dailyZero.markets, []);

      // Scenario 3: Monthly quota constraints downshift safely instead of skipping
      const monthlyTop3 = chooseClosingMarketsWorker({
        gameShadowLegs: fiveMarketLegs,
        watchedMarkets: [],
        remainingBudget: 30,
        remainingMonthlyQuota: 3,
      });
      assert.equal(monthlyTop3.withinBudget, true);
      assert.equal(monthlyTop3.selectionMode, 'top3');
      assert.equal(monthlyTop3.limitedBy, 'monthly_quota');
      assert.deepEqual(monthlyTop3.markets, [
        'player_steals_alternate',
        'player_blocks_alternate',
        'player_assists_alternate',
      ]);

      const monthlyCapped1 = chooseClosingMarketsWorker({
        gameShadowLegs: fiveMarketLegs,
        watchedMarkets: [],
        remainingBudget: 30,
        remainingMonthlyQuota: 1,
      });
      assert.equal(monthlyCapped1.withinBudget, true);
      assert.equal(monthlyCapped1.selectionMode, 'capped');
      assert.equal(monthlyCapped1.limitedBy, 'monthly_quota');
      assert.deepEqual(monthlyCapped1.markets, ['player_steals_alternate']);

      // Scenario 4: Zero remaining monthly credits prevent selection and API requests
      const monthlyZero = chooseClosingMarketsWorker({
        gameShadowLegs: fiveMarketLegs,
        watchedMarkets: [],
        remainingBudget: 30,
        remainingMonthlyQuota: 0,
      });
      assert.equal(monthlyZero.withinBudget, false);
      assert.equal(monthlyZero.selectionMode, 'none');
      assert.equal(monthlyZero.limitedBy, 'monthly_quota');
      assert.deepEqual(monthlyZero.markets, []);

      // Scenario 5: Unique market counting prevents duplicate credit consumption
      const dupMarketSel = chooseClosingMarketsWorker({
        gameShadowLegs: [
          mkLeg({ id: 'dup1', stat: 'PTS', placed: true, placedBetId: 1 }),
          mkLeg({ id: 'dup2', stat: 'PTS', placed: true, placedBetId: 2 }),
          mkLeg({ id: 'dup3', stat: 'PTS', eligible: true }),
          mkLeg({ id: 'dup4', stat: 'AST', eligible: true }),
        ],
        watchedMarkets: ['player_points_alternate', 'player_points_alternate', 'player_assists_alternate'],
        remainingBudget: 2,
        remainingMonthlyQuota: 2,
      });
      assert.equal(dupMarketSel.selectionMode, 'full', '4 legs across 2 unique markets must fit in budget 2 as full');
      assert.deepEqual(dupMarketSel.markets, ['player_points_alternate', 'player_assists_alternate']);

      // Scenario 3, 4 & 10 (End-to-End Worker): monthly quota=2 downshifts to 2 priority placed-bet markets,
      // and monthly quota=0 skips with 0 /odds calls while preserving the 21-subrequest push reserve!
      const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(PERSONAL_ODDS_KEY));
      const keyHash12 = Array.from(new Uint8Array(digest))
        .slice(0, 6)
        .map((b) => b.toString(16).padStart(2, '0'))
        .join('');

      const p2Db = new MockD1Database();
      const p2Worker = await loadBundledWorker();
      const p2Env: WorkerEnv = { ...baseEnv, DB: p2Db };
      const p2Now = Date.now();
      const p2Tip = new Date(p2Now + 25 * 60_000).toISOString();

      await p2Worker.fetch(
        new Request('https://legpicker.test/api/live/odds/key', {
          method: 'POST',
          headers: { Authorization: `Bearer ${userToken}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ apiKey: PERSONAL_ODDS_KEY, refreshToken: USER_REFRESH_TOKEN }),
        }),
        p2Env,
        makeCtx().ctx
      );

      // Keep default daily budget = 30 untouched!
      assert.equal(p2Db.tables.closing_config.get(1)?.daily_limit, 30, 'Default daily closing credit budget must remain 30');

      const p2Logs = fiveMarketLegs.map((l) => ({ ...l, eid: '401990001', game: 'DEN @ PHX', start: p2Tip }));
      const p2SyncCtx = makeCtx();
      await p2Worker.fetch(
        new Request('https://legpicker.test/api/research/sync', {
          method: 'POST',
          headers: { Authorization: `Bearer ${userToken}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            watchedGames: [
              {
                eid: '401990001',
                game: 'DEN @ PHX',
                start: p2Tip,
                home: 'Phoenix Suns',
                away: 'Denver Nuggets',
                pendingBetsCount: 2,
                shadowLegsCount: 5,
                markets: [
                  'player_points_alternate',
                  'player_assists_alternate',
                  'player_rebounds_alternate',
                  'player_blocks_alternate',
                  'player_steals_alternate',
                ],
              },
            ],
            shadowLogs: p2Logs,
          }),
        }),
        p2Env,
        p2SyncCtx.ctx
      );
      await p2SyncCtx.drain();

      // Seed authoritative D1 monthly quota = 2 (less than 5 unique markets, more than 0)
      p2Db.tables.odds_api_quota.set(keyHash12, {
        key_hash: keyHash12,
        requests_remaining: 2,
        requests_used: 498,
        requests_last: 1,
        monthly_limit: 500,
        last_checked_at: p2Now,
        last_success_at: p2Now,
        last_error_code: '',
        updated_at: p2Now,
      });
      oddsRemainingHeader = 2;
      cacheStore.clear();
      const beforeP2Calls = oddsDetailCalls.length;
      totalSubrequestsInLastRun = 0;
      cacheSubrequestsInLastRun = 0;
      p2Db.d1Subrequests = 0;

      const p2CronCtx = makeCtx();
      await p2Worker.scheduled({ scheduledTime: p2Now + 19 * 60_000, cron: '*/2 * * * *' }, p2Env, p2CronCtx.ctx);
      await p2CronCtx.drain();

      const p2NewCalls = oddsDetailCalls.slice(beforeP2Calls);
      assert.equal(p2NewCalls.length, 1, 'Monthly quota=2 must downshift and capture instead of skipping');
      assert.equal(
        p2NewCalls[0].markets,
        'player_steals_alternate,player_blocks_alternate',
        'Downshifted monthly quota=2 request must fetch the 2 confirmed placed-bet markets first'
      );
      assert.ok(
        Number(p2Db.tables.closing_snapshots.get('401990001')?.closing_captured_at) > 0,
        'Downshifted game must persist closing snapshot'
      );
      assert.ok(
        totalSubrequestsInLastRun + cacheSubrequestsInLastRun + p2Db.d1Subrequests <= 23,
        `Part 2 downshifted cycle (${totalSubrequestsInLastRun + cacheSubrequestsInLastRun + p2Db.d1Subrequests}) must preserve 21-subrequest push reserve`
      );

      // Verify zero monthly quota makes 0 /odds HTTP requests and records monthly quota exhausted error
      const p2ZeroTip = new Date(p2Now + 26 * 60_000).toISOString();
      const p2ZeroSync = makeCtx();
      await p2Worker.fetch(
        new Request('https://legpicker.test/api/research/sync', {
          method: 'POST',
          headers: { Authorization: `Bearer ${userToken}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            watchedGames: [
              {
                eid: '401990002',
                game: 'PHI @ MIL',
                start: p2ZeroTip,
                home: 'Milwaukee Bucks',
                away: 'Philadelphia 76ers',
                pendingBetsCount: 1,
                shadowLegsCount: 1,
                markets: ['player_points_alternate'],
              },
            ],
            shadowLogs: [{ ...unplacedTopBand, id: 'p2-zero-leg', eid: '401990002', game: 'PHI @ MIL', start: p2ZeroTip }],
          }),
        }),
        p2Env,
        p2ZeroSync.ctx
      );
      await p2ZeroSync.drain();

      p2Db.tables.odds_api_quota.set(keyHash12, {
        key_hash: keyHash12,
        requests_remaining: 0,
        requests_used: 500,
        requests_last: 2,
        monthly_limit: 500,
        last_checked_at: p2Now + 20 * 60_000,
        last_success_at: p2Now + 20 * 60_000,
        last_error_code: '',
        updated_at: p2Now + 20 * 60_000,
      });
      const beforeZeroCalls = oddsDetailCalls.length;
      totalSubrequestsInLastRun = 0;
      cacheSubrequestsInLastRun = 0;
      p2Db.d1Subrequests = 0;
      const p2ZeroCron = makeCtx();
      await p2Worker.scheduled({ scheduledTime: p2Now + 20 * 60_000, cron: '*/2 * * * *' }, p2Env, p2ZeroCron.ctx);
      await p2ZeroCron.drain();

      assert.equal(oddsDetailCalls.length, beforeZeroCalls, 'Zero remaining monthly quota must make 0 /odds API calls');
      const wgZero = p2Db.tables.closing_watched_games.get('401990002')!;
      assert.equal(wgZero.closing_status, 'error');
      assert.ok(String(wgZero.closing_failure_reason).includes('monthly quota exhausted'));
      assert.ok(
        totalSubrequestsInLastRun + cacheSubrequestsInLastRun + p2Db.d1Subrequests <= 23,
        `Zero-quota cycle (${totalSubrequestsInLastRun + cacheSubrequestsInLastRun + p2Db.d1Subrequests}) must preserve 21-subrequest push reserve`
      );
    }

    // ------------------------------------------------------------------
    // TEST 13: Closing Capture Reliability Part 3A — Approved Efficiency Fixes
    // (18 targeted checks across Changes 1–7)
    // ------------------------------------------------------------------
    {
      const p3Now = Date.now();
      const mkP3Leg = (overrides: Partial<ShadowLegLog> & { id: string; stat: ShadowLegLog['stat'] }): ShadowLegLog => ({
        pid: overrides.pid ?? overrides.id,
        name: overrides.name ?? `Player ${overrides.id}`,
        team: overrides.team ?? 'DEN',
        line: overrides.line ?? 20,
        odds: overrides.odds ?? 1.35,
        priceAtBuild: overrides.priceAtBuild ?? overrides.odds ?? 1.35,
        offered: true,
        implied: 1 / (overrides.odds ?? 1.35),
        modelProb: 0.72,
        edge: 0.05,
        streak: overrides.streak ?? 5,
        last5: [22, 23, 24, 21, 25],
        last10: [22, 23, 24, 21, 25, 22, 24, 21, 23, 22],
        withoutValues: [],
        avgMin5: 32,
        b2b: false,
        outPlayers: [],
        hoursToTip: 0.4,
        avgDivLine: overrides.avgDivLine ?? 1.15,
        game: 'DEN @ PHX',
        eid: '402000001',
        start: new Date(p3Now + 25 * 60_000).toISOString(),
        eligible: overrides.eligible ?? true,
        createdAt: p3Now - 60_000,
        ...overrides,
      });

      // (1) Mixed placed + eligible + ineligible in FULL mode excludes ineligible unplaced markets
      const mixedFull = chooseClosingMarketsWorker({
        gameShadowLegs: [
          mkP3Leg({ id: 'm-placed', stat: 'BLK', placed: true, placedBetId: 1 }),
          mkP3Leg({ id: 'm-elig', stat: 'PTS', eligible: true }),
          mkP3Leg({ id: 'm-inelig', stat: '3PM', eligible: false, exclusionReason: 'low_edge' }),
        ],
        watchedMarkets: [],
        remainingBudget: 30,
        remainingMonthlyQuota: 100,
      });
      assert.equal(mixedFull.selectionMode, 'full');
      assert.deepEqual(mixedFull.markets, ['player_blocks_alternate', 'player_points_alternate']);

      // (2) Settled legs (even placed) do NOT drive closing market selection
      const settledExcluded = chooseClosingMarketsWorker({
        gameShadowLegs: [
          mkP3Leg({ id: 's-placed', stat: 'STL', placed: true, placedBetId: 9, settled: true }),
          mkP3Leg({ id: 's-elig', stat: 'REB', eligible: true, settled: true }),
          mkP3Leg({ id: 'u-elig', stat: 'AST', eligible: true, settled: false }),
        ],
        watchedMarkets: [],
        remainingBudget: 30,
        remainingMonthlyQuota: 100,
      });
      assert.deepEqual(settledExcluded.markets, ['player_assists_alternate']);

      // (3) Ineligible unsettled legs act as fallback ONLY when no Tier 0/1 unsettled legs exist
      const ineligFallback = chooseClosingMarketsWorker({
        gameShadowLegs: [
          mkP3Leg({ id: 'only-inelig', stat: '3PM', eligible: false, exclusionReason: 'too_short' }),
          mkP3Leg({ id: 'settled-elig', stat: 'PTS', eligible: true, settled: true }),
        ],
        watchedMarkets: [],
        remainingBudget: 30,
        remainingMonthlyQuota: 100,
      });
      assert.deepEqual(ineligFallback.markets, ['player_threes_alternate']);

      // (4) Empty gameShadowLegs + watchedMarkets falls back to 6 alternate markets (not 12)
      const emptyFallback = chooseClosingMarketsWorker({
        gameShadowLegs: [],
        watchedMarkets: [],
        remainingBudget: 30,
        remainingMonthlyQuota: 100,
      });
      assert.equal(emptyFallback.markets.length, 6);
      assert.ok(emptyFallback.markets.every((m) => m.endsWith('_alternate')));

      // (5) Base + alternate dedup prefers *_alternate, preserves standalone base, keeps placed bet market
      const dedupedWatched = chooseClosingMarketsWorker({
        gameShadowLegs: [],
        watchedMarkets: ['player_points', 'player_points_alternate', 'player_rebounds'],
        remainingBudget: 30,
        remainingMonthlyQuota: 100,
      });
      assert.deepEqual(dedupedWatched.markets, ['player_points_alternate', 'player_rebounds']);

      const placedMarketKept = chooseClosingMarketsWorker({
        gameShadowLegs: [mkP3Leg({ id: 'act-placed', stat: 'STL', placed: true, placedBetId: 42 })],
        watchedMarkets: ['player_points'],
        remainingBudget: 30,
        remainingMonthlyQuota: 100,
      });
      assert.deepEqual(placedMarketKept.markets, ['player_steals_alternate']);

      // (6) Already-placed leg + alreadyBet safeguard still intact in Change 1
      const alreadyBetTier1 = chooseClosingMarketsWorker({
        gameShadowLegs: [
          mkP3Leg({ id: 'ab-only', stat: 'AST', alreadyBet: true, placed: null, placedBetId: null, eligible: true, odds: 1.25 }),
          mkP3Leg({ id: 'conf-placed', stat: 'BLK', placed: true, placedBetId: 7, odds: 1.8 }),
        ],
        watchedMarkets: [],
        remainingBudget: 1,
        remainingMonthlyQuota: 10,
      });
      assert.deepEqual(alreadyBetTier1.markets, ['player_blocks_alternate']);

      // (7) & (8) Shadow log merge: identical content (even different key order) -> shouldPersist: false; real change -> true
      const baseLog = mkP3Leg({ id: 'merge-noop-1', stat: 'PTS', odds: 1.45, line: 20, eligible: true });
      const reorderedIncoming: ShadowLegLog = {
        createdAt: baseLog.createdAt,
        eid: baseLog.eid,
        start: baseLog.start,
        game: baseLog.game,
        eligible: baseLog.eligible,
        avgDivLine: baseLog.avgDivLine,
        hoursToTip: baseLog.hoursToTip,
        outPlayers: baseLog.outPlayers,
        b2b: baseLog.b2b,
        avgMin5: baseLog.avgMin5,
        withoutValues: baseLog.withoutValues,
        last10: baseLog.last10,
        last5: baseLog.last5,
        streak: baseLog.streak,
        edge: baseLog.edge,
        modelProb: baseLog.modelProb,
        implied: baseLog.implied,
        offered: baseLog.offered,
        priceAtBuild: baseLog.priceAtBuild,
        odds: baseLog.odds,
        line: baseLog.line,
        team: baseLog.team,
        name: baseLog.name,
        pid: baseLog.pid,
        stat: baseLog.stat,
        id: baseLog.id,
      };
      assert.equal(mergeIncomingShadowLogWorker(baseLog, reorderedIncoming, false, p3Now).shouldPersist, false);
      assert.equal(
        mergeIncomingShadowLogWorker(baseLog, { ...baseLog, placed: true, placedBetId: 55 }, false, p3Now).shouldPersist,
        true
      );
      assert.equal(
        mergeIncomingShadowLogWorker(baseLog, { ...baseLog, bookmaker: 'Sportsbet' }, false, p3Now).shouldPersist,
        true
      );
      assert.equal(
        mergeIncomingShadowLogWorker(baseLog, { ...baseLog, closingPrice: 1.38, closingCapturedAt: p3Now }, false, p3Now).shouldPersist,
        true
      );

      // Setup shared worker for E2E Part 3A tests
      oddsRemainingHeader = 450;
      const p3Db = new MockD1Database();
      const p3Worker = await loadBundledWorker();
      const p3Env: WorkerEnv = { ...baseEnv, DB: p3Db };
      await p3Worker.fetch(
        new Request('https://legpicker.test/api/live/odds/key', {
          method: 'POST',
          headers: { Authorization: `Bearer ${userToken}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ apiKey: PERSONAL_ODDS_KEY, refreshToken: USER_REFRESH_TOKEN }),
        }),
        p3Env,
        makeCtx().ctx
      );
      await p3Worker.fetch(
        new Request('https://legpicker.test/api/live/odds/budget', {
          method: 'POST',
          headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ limit: 40 }),
        }),
        p3Env,
        makeCtx().ctx
      );

      // (9) Identical re-sync writes 0 closing_shadow_logs rows; (10) Rescheduled start updates uncaptured game;
      //     (11) Invalid incoming start preserves existing start_ms
      const initStart = new Date(p3Now + 25 * 60_000).toISOString();
      const movedStart = new Date(p3Now + 45 * 60_000).toISOString();
      const sync1Ctx = makeCtx();
      await p3Worker.fetch(
        new Request('https://legpicker.test/api/research/sync', {
          method: 'POST',
          headers: { Authorization: `Bearer ${userToken}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            watchedGames: [
              {
                eid: '402000001',
                game: 'DEN @ PHX',
                start: initStart,
                home: 'Phoenix Suns',
                away: 'Denver Nuggets',
                pendingBetsCount: 1,
                shadowLegsCount: 1,
                markets: ['player_points_alternate'],
              },
            ],
            shadowLogs: [mkP3Leg({ id: 'p3-sync-leg-1', stat: 'PTS', eid: '402000001', start: initStart })],
          }),
        }),
        p3Env,
        sync1Ctx.ctx
      );
      await sync1Ctx.drain();
      assert.equal(p3Db.shadowLogWrites, 1, 'Initial shadow log sync must write 1 row');

      // Re-sync identical log with rescheduled valid start
      p3Db.shadowLogWrites = 0;
      const sync2Ctx = makeCtx();
      await p3Worker.fetch(
        new Request('https://legpicker.test/api/research/sync', {
          method: 'POST',
          headers: { Authorization: `Bearer ${userToken}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            watchedGames: [
              {
                eid: '402000001',
                game: 'DEN @ PHX',
                start: movedStart,
                home: 'Phoenix Suns',
                away: 'Denver Nuggets',
                pendingBetsCount: 1,
                shadowLegsCount: 1,
                markets: ['player_points_alternate'],
              },
            ],
            shadowLogs: [mkP3Leg({ id: 'p3-sync-leg-1', stat: 'PTS', eid: '402000001', start: initStart })],
          }),
        }),
        p3Env,
        sync2Ctx.ctx
      );
      await sync2Ctx.drain();
      assert.equal(p3Db.shadowLogWrites, 0, 'Unchanged shadow log re-sync must produce 0 D1 writes');
      assert.equal(
        p3Db.tables.closing_watched_games.get('402000001')?.start,
        movedStart,
        'Valid rescheduled start time must update uncaptured watched game'
      );
      assert.equal(
        p3Db.tables.closing_watched_games.get('402000001')?.start_ms,
        Date.parse(movedStart),
        'Valid rescheduled start_ms must update uncaptured watched game'
      );

      // Sync invalid start date — must preserve movedStart / start_ms
      const sync3Ctx = makeCtx();
      await p3Worker.fetch(
        new Request('https://legpicker.test/api/research/sync', {
          method: 'POST',
          headers: { Authorization: `Bearer ${userToken}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            watchedGames: [
              {
                eid: '402000001',
                game: 'DEN @ PHX',
                start: 'not-a-valid-date',
                home: 'Phoenix Suns',
                away: 'Denver Nuggets',
                pendingBetsCount: 1,
                shadowLegsCount: 1,
                markets: ['player_points_alternate'],
              },
            ],
            shadowLogs: [],
          }),
        }),
        p3Env,
        sync3Ctx.ctx
      );
      await sync3Ctx.drain();
      assert.equal(
        p3Db.tables.closing_watched_games.get('402000001')?.start,
        movedStart,
        'Invalid incoming start must preserve existing start'
      );
      assert.equal(
        p3Db.tables.closing_watched_games.get('402000001')?.start_ms,
        Date.parse(movedStart),
        'Invalid incoming start must preserve existing start_ms'
      );

      // (12) Existing snapshot in closing_snapshots blocks /odds (and auth/lease) before calling Odds API
      p3Db.tables.closing_snapshots.set('402000001', {
        eid: '402000001',
        game: 'DEN @ PHX',
        start: movedStart,
        closing_captured_at: p3Now - 5_000,
        captures_json: JSON.stringify([{ ts: p3Now - 5_000, kind: 'closing', lines: [], creditsUsed: 1, markets: ['player_points_alternate'], topLegsCount: 1 }]),
        updated_at: p3Now - 5_000,
      });
      const beforePreSnapCalls = oddsDetailCalls.length;
      const beforePreSnapAuth = firestoreProfileReads;
      const preSnapCron = makeCtx();
      await p3Worker.scheduled({ scheduledTime: Date.parse(movedStart) - 10 * 60_000, cron: '*/2 * * * *' }, p3Env, preSnapCron.ctx);
      await preSnapCron.drain();
      assert.equal(oddsDetailCalls.length, beforePreSnapCalls, 'Existing closing snapshot must prevent /odds call');
      assert.equal(firestoreProfileReads, beforePreSnapAuth, 'Existing closing snapshot must skip key/auth resolution');
      assert.equal(p3Db.tables.closing_watched_games.get('402000001')?.closing_status, 'captured');

      // (13) Concurrent lease contention (meta.changes === 0) aborts cleanly before /odds
      const p3RaceStart = new Date(p3Now + 25 * 60_000).toISOString();
      const leaseSync = makeCtx();
      await p3Worker.fetch(
        new Request('https://legpicker.test/api/research/sync', {
          method: 'POST',
          headers: { Authorization: `Bearer ${userToken}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            watchedGames: [
              {
                eid: '402000002',
                game: 'PHI @ MIL',
                start: p3RaceStart,
                home: 'Milwaukee Bucks',
                away: 'Philadelphia 76ers',
                pendingBetsCount: 1,
                shadowLegsCount: 1,
                markets: ['player_points_alternate'],
              },
            ],
            shadowLogs: [],
          }),
        }),
        p3Env,
        leaseSync.ctx
      );
      await leaseSync.drain();

      const beforeLeaseZeroCalls = oddsDetailCalls.length;
      p3Db.forceLeaseChangesZero = true;
      const leaseCron = makeCtx();
      await p3Worker.scheduled({ scheduledTime: Date.parse(p3RaceStart) - 10 * 60_000, cron: '*/2 * * * *' }, p3Env, leaseCron.ctx);
      await leaseCron.drain();
      p3Db.forceLeaseChangesZero = false;
      assert.equal(oddsDetailCalls.length, beforeLeaseZeroCalls, 'Lease meta.changes === 0 must abort before /odds');

      // (14) Free /events call does NOT inflate odds_api_daily_stats; (15) Cache API match/put counted in subrequests
      oddsRemainingHeader = 450;
      cacheStore.clear();
      p3Db.tables.odds_api_daily_stats.clear();
      p3Db.tables.closing_daily_budget.clear();
      totalSubrequestsInLastRun = 0;
      cacheSubrequestsInLastRun = 0;
      p3Db.d1Subrequests = 0;
      p3Db.closingD1Subrequests = 0;
      p3Db.pushD1Subrequests = 0;
      const freeEventsCron = makeCtx();
      await p3Worker.scheduled({ scheduledTime: Date.parse(p3RaceStart) - 10 * 60_000, cron: '*/2 * * * *' }, p3Env, freeEventsCron.ctx);
      await freeEventsCron.drain();

      assert.ok(
        cacheSubrequestsInLastRun >= 2,
        `Cold /events must perform and count cache.match + cache.put (got cache=${cacheSubrequestsInLastRun}, http=${totalSubrequestsInLastRun}, closingD1=${p3Db.closingD1Subrequests}, status=${p3Db.tables.closing_config.get(1)?.last_poll_status}, g=${p3Db.tables.closing_watched_games.get('402000002')?.closing_status}:${p3Db.tables.closing_watched_games.get('402000002')?.closing_failure_reason})`
      );
      const totalClosingSubs = totalSubrequestsInLastRun + cacheSubrequestsInLastRun + p3Db.closingD1Subrequests;
      assert.ok(totalClosingSubs <= 23, `Part 3A closing poller (${totalClosingSubs}) must strictly protect 21-subrequest push reserve`);
      const globalDailyRows = Array.from(p3Db.tables.odds_api_daily_stats.values()).filter(
        (row) => row.scope_uid === '__global__'
      );
      const dailyStatTotal = globalDailyRows.reduce(
        (sum, row) => sum + Number(row.success_count || 0) + Number(row.failed_count || 0),
        0
      );
      assert.equal(dailyStatTotal, 1, 'Free /events request must not inflate odds_api_daily_stats (only 1 /odds call counted)');

      // (16) Post-fetch snapshot race preserves spent credits additively without overwriting existing closing snapshot
      const raceDay = new Intl.DateTimeFormat('en-CA', { timeZone: 'Australia/Sydney' }).format(
        new Date(Date.parse(p3RaceStart) - 10 * 60_000)
      );
      const creditsBeforeRace = Number(p3Db.tables.closing_daily_budget.get(raceDay)?.closing_credits_used || 0);
      const snapsBeforeRace = Number(p3Db.tables.closing_daily_budget.get(raceDay)?.closing_snapshots || 0);

      const p3Race2Start = new Date(p3Now + 26 * 60_000).toISOString();
      const race2Sync = makeCtx();
      await p3Worker.fetch(
        new Request('https://legpicker.test/api/research/sync', {
          method: 'POST',
          headers: { Authorization: `Bearer ${userToken}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            watchedGames: [
              {
                eid: '402000003',
                game: 'DAL @ GSW',
                start: p3Race2Start,
                home: 'Golden State Warriors',
                away: 'Dallas Mavericks',
                pendingBetsCount: 1,
                shadowLegsCount: 1,
                markets: ['player_points_alternate'],
              },
            ],
            shadowLogs: [],
          }),
        }),
        p3Env,
        race2Sync.ctx
      );
      await race2Sync.drain();

      const otherSnapTs = p3Now - 1_000;
      p3Db.onBeforeSnapshotLookup = (eid: string) => {
        if (eid === '402000003') {
          p3Db.tables.closing_snapshots.set('402000003', {
            eid: '402000003',
            game: 'DAL @ GSW',
            start: p3Race2Start,
            closing_captured_at: otherSnapTs,
            captures_json: JSON.stringify([{ ts: otherSnapTs, kind: 'closing', lines: [], creditsUsed: 1, markets: ['player_points_alternate'], topLegsCount: 1 }]),
            updated_at: otherSnapTs,
          });
        }
      };
      const race2Cron = makeCtx();
      await p3Worker.scheduled({ scheduledTime: Date.parse(p3Race2Start) - 10 * 60_000, cron: '*/2 * * * *' }, p3Env, race2Cron.ctx);
      await race2Cron.drain();
      p3Db.onBeforeSnapshotLookup = null;

      assert.equal(
        Number(p3Db.tables.closing_snapshots.get('402000003')?.closing_captured_at),
        otherSnapTs,
        'Post-fetch race must not overwrite winning closing snapshot'
      );
      assert.equal(
        Number(p3Db.tables.closing_daily_budget.get(raceDay)?.closing_credits_used || 0),
        creditsBeforeRace + 1,
        'Post-fetch race must still record spent /odds credits additively'
      );
      assert.equal(
        Number(p3Db.tables.closing_daily_budget.get(raceDay)?.closing_snapshots || 0),
        snapsBeforeRace,
        'Post-fetch race must not double-count closing_snapshots'
      );

      // (17) Post-fetch commit failure still records spent /odds credits additively
      const creditsBeforeErr = Number(p3Db.tables.closing_daily_budget.get(raceDay)?.closing_credits_used || 0);
      const p3ErrStart = new Date(p3Now + 27 * 60_000).toISOString();
      const errSync = makeCtx();
      await p3Worker.fetch(
        new Request('https://legpicker.test/api/research/sync', {
          method: 'POST',
          headers: { Authorization: `Bearer ${userToken}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            watchedGames: [
              {
                eid: '402000004',
                game: 'DEN @ PHX',
                start: p3ErrStart,
                home: 'Phoenix Suns',
                away: 'Denver Nuggets',
                pendingBetsCount: 1,
                shadowLegsCount: 1,
                markets: ['player_points_alternate'],
              },
            ],
            shadowLogs: [],
          }),
        }),
        p3Env,
        errSync.ctx
      );
      await errSync.drain();
      p3Db.forcePostFetchCommitThrowOnce = true;
      const errCron = makeCtx();
      await p3Worker.scheduled({ scheduledTime: Date.parse(p3ErrStart) - 10 * 60_000, cron: '*/2 * * * *' }, p3Env, errCron.ctx);
      await errCron.drain();
      assert.equal(
        Number(p3Db.tables.closing_daily_budget.get(raceDay)?.closing_credits_used || 0),
        creditsBeforeErr + 1,
        'Post-fetch commit failure must still record spent /odds credits additively'
      );
      // Mark 402000004 terminal so step (18) isolates a single game (+1) plus concurrent increment (+5)
      const errGameRow = p3Db.tables.closing_watched_games.get('402000004');
      if (errGameRow) {
        errGameRow.closing_status = 'snapshot_missing';
      }

      // (18) Additive credit accounting under concurrent budget increment + budget_skipped does not clobber credits
      const creditsBeforeConc = Number(p3Db.tables.closing_daily_budget.get(raceDay)?.closing_credits_used || 0);
      const p3ConcStart = new Date(p3Now + 28 * 60_000).toISOString();
      const concSync = makeCtx();
      await p3Worker.fetch(
        new Request('https://legpicker.test/api/research/sync', {
          method: 'POST',
          headers: { Authorization: `Bearer ${userToken}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            watchedGames: [
              {
                eid: '402000005',
                game: 'PHI @ MIL',
                start: p3ConcStart,
                home: 'Milwaukee Bucks',
                away: 'Philadelphia 76ers',
                pendingBetsCount: 1,
                shadowLegsCount: 1,
                markets: ['player_points_alternate'],
              },
            ],
            shadowLogs: [],
          }),
        }),
        p3Env,
        concSync.ctx
      );
      await concSync.drain();
      let bumpedOnce = false;
      p3Db.onAfterBudgetRead = () => {
        if (!bumpedOnce) {
          bumpedOnce = true;
          const cur = p3Db.tables.closing_daily_budget.get(raceDay);
          if (cur) {
            cur.closing_credits_used = Number(cur.closing_credits_used || 0) + 5;
          }
        }
      };
      const concCron = makeCtx();
      await p3Worker.scheduled({ scheduledTime: Date.parse(p3ConcStart) - 10 * 60_000, cron: '*/2 * * * *' }, p3Env, concCron.ctx);
      await concCron.drain();
      p3Db.onAfterBudgetRead = null;
      assert.equal(
        Number(p3Db.tables.closing_daily_budget.get(raceDay)?.closing_credits_used || 0),
        creditsBeforeConc + 5 + 1,
        'Concurrent credit increment (+5) must not be overwritten by additive closing_daily_budget update (+1)'
      );
    }

    const allLogsJoined = loggedLines.join('\n');
    assert.ok(!allLogsJoined.includes(PERSONAL_ODDS_KEY), 'Logs must never contain Odds API key');
    assert.ok(!allLogsJoined.includes(USER_REFRESH_TOKEN), 'Logs must never contain refresh token');
    assert.ok(!allLogsJoined.includes(userToken), 'Logs must never contain user ID token');

    origConsoleLog(
      `ALL WORKER CLOSING ODDS TESTS PASSED (scoreboard=${espnScoreboardCalls}, tokenRefreshes=${secureTokenCalls}, firestoreReads=${firestoreProfileReads}, oddsDetailCalls=${oddsDetailCalls.length}, edgeCacheEntries=${cacheStore.size})`
    );
  } finally {
    globalThis.fetch = originalFetch;
    console.error = origConsoleError;
    console.log = origConsoleLog;
    console.warn = origConsoleWarn;
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
