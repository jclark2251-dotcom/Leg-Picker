import type {
  WorkerD1Database,
  WorkerD1PreparedStatement,
  WorkerNotificationStateDoc,
} from './types';

export interface WorkerUserRow {
  uid: string;
  encrypted_refresh_token: string | null;
  encrypted_id_token: string | null;
  id_token_expires_at: number;
  push_enabled: number;
  auth_stale: number;
  last_error: string;
  last_checked_at: number;
  updated_at: number;
}

export interface CronLockRow {
  id: number;
  locked_until: number;
  run_id: string;
  last_status: string;
  updated_at: number;
}

export interface RoundRobinBatchResult {
  lockActive: boolean;
  totalActiveUsers: number;
  users: WorkerUserRow[];
  statesByUid: Map<string, WorkerNotificationStateDoc>;
}

export function safeParseJsonRecord<T extends Record<string, unknown>>(
  raw: string | null | undefined
): T {
  if (!raw) return {} as T;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as T;
    }
  } catch {
    // Ignore corrupt JSON
  }
  return {} as T;
}

export interface ClosingUserRow {
  uid: string;
  encrypted_refresh_token: string | null;
  encrypted_id_token: string | null;
  id_token_expires_at: number;
  auth_stale: number;
  last_error: string;
  updated_at: number;
}

export async function upsertClosingUserAuth(
  db: WorkerD1Database,
  params: {
    uid: string;
    encryptedRefreshToken?: string | null;
    encryptedIdToken?: string | null;
    idTokenExpiresAt?: number;
    nowMs: number;
  }
): Promise<void> {
  const { uid, encryptedRefreshToken, encryptedIdToken, idTokenExpiresAt = 0, nowMs } = params;
  if (!uid) return;
  if (encryptedRefreshToken) {
    await db
      .prepare(
        `INSERT INTO closing_users (
          uid, encrypted_refresh_token, encrypted_id_token, id_token_expires_at,
          auth_stale, last_error, updated_at
        ) VALUES (?, ?, ?, ?, 0, '', ?)
        ON CONFLICT(uid) DO UPDATE SET
          encrypted_refresh_token = excluded.encrypted_refresh_token,
          encrypted_id_token = COALESCE(excluded.encrypted_id_token, closing_users.encrypted_id_token),
          id_token_expires_at = CASE
            WHEN excluded.id_token_expires_at > 0 THEN excluded.id_token_expires_at
            ELSE closing_users.id_token_expires_at
          END,
          auth_stale = 0,
          last_error = '',
          updated_at = excluded.updated_at`
      )
      .bind(uid, encryptedRefreshToken, encryptedIdToken ?? null, idTokenExpiresAt, nowMs)
      .run();
    return;
  }
  if (encryptedIdToken) {
    await db
      .prepare(
        `INSERT INTO closing_users (
          uid, encrypted_refresh_token, encrypted_id_token, id_token_expires_at,
          auth_stale, last_error, updated_at
        ) VALUES (?, NULL, ?, ?, 0, '', ?)
        ON CONFLICT(uid) DO UPDATE SET
          encrypted_id_token = excluded.encrypted_id_token,
          id_token_expires_at = excluded.id_token_expires_at,
          auth_stale = CASE
            WHEN closing_users.encrypted_refresh_token IS NOT NULL THEN 0
            ELSE closing_users.auth_stale
          END,
          updated_at = excluded.updated_at`
      )
      .bind(uid, encryptedIdToken, idTokenExpiresAt, nowMs)
      .run();
  }
}

export async function clearClosingUserAuth(
  db: WorkerD1Database,
  uid: string,
  reason: string,
  nowMs: number
): Promise<void> {
  await db
    .prepare(
      `UPDATE closing_users
       SET encrypted_refresh_token = NULL,
           encrypted_id_token = NULL,
           id_token_expires_at = 0,
           auth_stale = 0,
           last_error = ?,
           updated_at = ?
       WHERE uid = ?`
    )
    .bind(reason.slice(0, 64), nowMs, uid)
    .run();
}

export async function upsertWorkerUserRegistration(
  db: WorkerD1Database,
  params: {
    uid: string;
    encryptedRefreshToken: string;
    encryptedIdToken: string | null;
    idTokenExpiresAt: number;
    nowMs: number;
  }
): Promise<void> {
  const { uid, encryptedRefreshToken, encryptedIdToken, idTokenExpiresAt, nowMs } = params;
  await db.batch([
    db
      .prepare(
        `INSERT INTO worker_users (
          uid, encrypted_refresh_token, encrypted_id_token, id_token_expires_at,
          push_enabled, auth_stale, last_error, last_checked_at, updated_at
        ) VALUES (?, ?, ?, ?, 1, 0, '', 0, ?)
        ON CONFLICT(uid) DO UPDATE SET
          encrypted_refresh_token = excluded.encrypted_refresh_token,
          encrypted_id_token = excluded.encrypted_id_token,
          id_token_expires_at = excluded.id_token_expires_at,
          push_enabled = 1,
          auth_stale = 0,
          last_error = '',
          updated_at = excluded.updated_at`
      )
      .bind(uid, encryptedRefreshToken, encryptedIdToken, idTokenExpiresAt, nowMs),
    db
      .prepare(
        `INSERT OR IGNORE INTO notification_state (uid, sent_keys_json, player_statuses_json, updated_at)
         VALUES (?, '{}', '{}', ?)`
      )
      .bind(uid, nowMs),
    db
      .prepare(
        `INSERT INTO closing_users (
          uid, encrypted_refresh_token, encrypted_id_token, id_token_expires_at,
          auth_stale, last_error, updated_at
        ) VALUES (?, ?, ?, ?, 0, '', ?)
        ON CONFLICT(uid) DO UPDATE SET
          encrypted_refresh_token = excluded.encrypted_refresh_token,
          encrypted_id_token = excluded.encrypted_id_token,
          id_token_expires_at = excluded.id_token_expires_at,
          auth_stale = 0,
          last_error = '',
          updated_at = excluded.updated_at`
      )
      .bind(uid, encryptedRefreshToken, encryptedIdToken, idTokenExpiresAt, nowMs),
  ]);
}

export async function clearWorkerUserRegistration(
  db: WorkerD1Database,
  uid: string,
  reason: string,
  nowMs: number
): Promise<void> {
  await db
    .prepare(
      `UPDATE worker_users
       SET encrypted_refresh_token = NULL,
           encrypted_id_token = NULL,
           id_token_expires_at = 0,
           push_enabled = 0,
           auth_stale = 0,
           last_error = ?,
           updated_at = ?
       WHERE uid = ?`
    )
    .bind(reason.slice(0, 64), nowMs, uid)
    .run();
}

export async function loadRoundRobinCronBatch(
  db: WorkerD1Database,
  params: {
    nowMs: number;
    lockTtlMs: number;
    runId: string;
    batchLimit: number;
  }
): Promise<RoundRobinBatchResult> {
  const { nowMs, lockTtlMs, runId, batchLimit } = params;

  // Step 1 (1 D1 subrequest): Read lock + active eligible users ordered oldest-checked first + count
  const [lockRes, usersRes, countRes] = await db.batch([
    db.prepare('SELECT id, locked_until, run_id, last_status, updated_at FROM cron_lock WHERE id = 1'),
    db
      .prepare(
        `SELECT uid, encrypted_refresh_token, encrypted_id_token, id_token_expires_at,
                push_enabled, auth_stale, last_error, last_checked_at, updated_at
         FROM worker_users
         WHERE push_enabled = 1
           AND auth_stale = 0
           AND encrypted_refresh_token IS NOT NULL
         ORDER BY last_checked_at ASC, updated_at ASC
         LIMIT ?`
      )
      .bind(Math.max(1, batchLimit)),
    db.prepare(
      `SELECT COUNT(*) AS total
       FROM worker_users
       WHERE push_enabled = 1
         AND auth_stale = 0
         AND encrypted_refresh_token IS NOT NULL`
    ),
  ]);

  const lockRow = (lockRes.results?.[0] as unknown as CronLockRow | undefined) || undefined;
  if (lockRow && Number(lockRow.locked_until) > nowMs) {
    return {
      lockActive: true,
      totalActiveUsers: Number((countRes.results?.[0] as { total?: number } | undefined)?.total) || 0,
      users: [],
      statesByUid: new Map(),
    };
  }

  const users = (usersRes.results || []) as unknown as WorkerUserRow[];
  const totalActiveUsers =
    Number((countRes.results?.[0] as { total?: number } | undefined)?.total) || users.length;

  // Step 2 (1 D1 subrequest): Acquire lease and load notification_state for batch users
  const stmts: WorkerD1PreparedStatement[] = [
    db
      .prepare(
        `INSERT INTO cron_lock (id, locked_until, run_id, last_status, updated_at)
         VALUES (1, ?, ?, 'running', ?)
         ON CONFLICT(id) DO UPDATE SET
           locked_until = excluded.locked_until,
           run_id = excluded.run_id,
           last_status = 'running',
           updated_at = excluded.updated_at`
      )
      .bind(nowMs + lockTtlMs, runId, nowMs),
  ];

  if (users.length > 0) {
    const placeholders = users.map(() => '?').join(', ');
    stmts.push(
      db
        .prepare(
          `SELECT uid, sent_keys_json, player_statuses_json, updated_at
           FROM notification_state
           WHERE uid IN (${placeholders})`
        )
        .bind(...users.map((u) => u.uid))
    );
  }

  const batch2 = await db.batch(stmts);
  const statesByUid = new Map<string, WorkerNotificationStateDoc>();

  if (users.length > 0 && batch2[1]?.results) {
    for (const row of batch2[1].results) {
      const r = row as {
        uid?: string;
        sent_keys_json?: string;
        player_statuses_json?: string;
      };
      if (!r.uid) continue;
      statesByUid.set(r.uid, {
        sentKeys: safeParseJsonRecord<Record<string, number>>(r.sent_keys_json),
        playerStatuses: safeParseJsonRecord<Record<string, string>>(r.player_statuses_json),
      });
    }
  }

  for (const u of users) {
    if (!statesByUid.has(u.uid)) {
      statesByUid.set(u.uid, { sentKeys: {}, playerStatuses: {} });
    }
  }

  return {
    lockActive: false,
    totalActiveUsers,
    users,
    statesByUid,
  };
}

export interface UserCycleMutation {
  uid: string;
  markAuthStale?: { reason: string };
  clearDisabled?: { reason: string };
  updatedTokens?: {
    encryptedRefreshToken?: string;
    encryptedIdToken: string;
    idTokenExpiresAt: number;
  };
  advanceCheckedAt?: number;
  notificationState?: WorkerNotificationStateDoc;
}

export async function flushCronCycleMutations(
  db: WorkerD1Database,
  params: {
    mutations: UserCycleMutation[];
    runId: string;
    lastStatus: string;
    nowMs: number;
  }
): Promise<void> {
  const { mutations, runId, lastStatus, nowMs } = params;
  const stmts: WorkerD1PreparedStatement[] = [];

  for (const m of mutations) {
    if (m.markAuthStale) {
      stmts.push(
        db
          .prepare(
            `UPDATE worker_users
             SET encrypted_refresh_token = NULL,
                 encrypted_id_token = NULL,
                 id_token_expires_at = 0,
                 auth_stale = 1,
                 last_error = ?,
                 updated_at = ?
             WHERE uid = ?`
          )
          .bind(m.markAuthStale.reason.slice(0, 64), nowMs, m.uid)
      );
      continue;
    }

    if (m.clearDisabled) {
      stmts.push(
        db
          .prepare(
            `UPDATE worker_users
             SET encrypted_refresh_token = NULL,
                 encrypted_id_token = NULL,
                 id_token_expires_at = 0,
                 push_enabled = 0,
                 last_error = ?,
                 updated_at = ?
             WHERE uid = ?`
          )
          .bind(m.clearDisabled.reason.slice(0, 64), nowMs, m.uid)
      );
      continue;
    }

    if (m.updatedTokens || m.advanceCheckedAt !== undefined) {
      if (m.updatedTokens && m.advanceCheckedAt !== undefined) {
        stmts.push(
          db
            .prepare(
              `UPDATE worker_users
               SET encrypted_refresh_token = COALESCE(?, encrypted_refresh_token),
                   encrypted_id_token = ?,
                   id_token_expires_at = ?,
                   last_checked_at = ?,
                   last_error = '',
                   updated_at = ?
               WHERE uid = ?`
            )
            .bind(
              m.updatedTokens.encryptedRefreshToken ?? null,
              m.updatedTokens.encryptedIdToken,
              m.updatedTokens.idTokenExpiresAt,
              m.advanceCheckedAt,
              nowMs,
              m.uid
            )
        );
      } else if (m.updatedTokens) {
        stmts.push(
          db
            .prepare(
              `UPDATE worker_users
               SET encrypted_refresh_token = COALESCE(?, encrypted_refresh_token),
                   encrypted_id_token = ?,
                   id_token_expires_at = ?,
                   last_error = '',
                   updated_at = ?
               WHERE uid = ?`
            )
            .bind(
              m.updatedTokens.encryptedRefreshToken ?? null,
              m.updatedTokens.encryptedIdToken,
              m.updatedTokens.idTokenExpiresAt,
              nowMs,
              m.uid
            )
        );
      } else if (m.advanceCheckedAt !== undefined) {
        stmts.push(
          db
            .prepare(
              `UPDATE worker_users
               SET last_checked_at = ?,
                   last_error = '',
                   updated_at = ?
               WHERE uid = ?`
            )
            .bind(m.advanceCheckedAt, nowMs, m.uid)
        );
      }
    }

    if (m.notificationState) {
      stmts.push(
        db
          .prepare(
            `INSERT INTO notification_state (uid, sent_keys_json, player_statuses_json, updated_at)
             VALUES (?, ?, ?, ?)
             ON CONFLICT(uid) DO UPDATE SET
               sent_keys_json = excluded.sent_keys_json,
               player_statuses_json = excluded.player_statuses_json,
               updated_at = excluded.updated_at`
          )
          .bind(
            m.uid,
            JSON.stringify(m.notificationState.sentKeys),
            JSON.stringify(m.notificationState.playerStatuses),
            nowMs
          )
      );
    }
  }

  stmts.push(
    db
      .prepare(
        `UPDATE cron_lock
         SET locked_until = 0,
             last_status = ?,
             updated_at = ?
         WHERE id = 1 AND run_id = ?`
      )
      .bind(lastStatus.slice(0, 240), nowMs, runId)
  );

  await db.batch(stmts);
}

const DEDUPE_RETENTION_MS = 14 * 86_400_000;

export async function claimAndRecordNotificationDedupeKey(
  db: WorkerD1Database,
  uid: string,
  dedupeKey: string,
  nowMs = Date.now()
): Promise<{ alreadySent: boolean }> {
  const cleanKey = String(dedupeKey || '').trim().slice(0, 160);
  if (!cleanKey) return { alreadySent: false };

  const row = await db
    .prepare(
      `SELECT sent_keys_json, player_statuses_json
       FROM notification_state
       WHERE uid = ?`
    )
    .bind(uid)
    .first<{ sent_keys_json?: string; player_statuses_json?: string }>();

  const sentKeys = safeParseJsonRecord<Record<string, number>>(row?.sent_keys_json);
  const existingTs = sentKeys[cleanKey];
  if (typeof existingTs === 'number' && nowMs - existingTs <= DEDUPE_RETENTION_MS) {
    return { alreadySent: true };
  }

  for (const [k, ts] of Object.entries(sentKeys)) {
    if (typeof ts !== 'number' || nowMs - ts > DEDUPE_RETENTION_MS) {
      delete sentKeys[k];
    }
  }
  sentKeys[cleanKey] = nowMs;

  const playerStatuses = safeParseJsonRecord<Record<string, string>>(row?.player_statuses_json);
  await db
    .prepare(
      `INSERT INTO notification_state (uid, sent_keys_json, player_statuses_json, updated_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(uid) DO UPDATE SET
         sent_keys_json = excluded.sent_keys_json,
         updated_at = excluded.updated_at`
    )
    .bind(uid, JSON.stringify(sentKeys), JSON.stringify(playerStatuses), nowMs)
    .run();

  return { alreadySent: false };
}

export interface OddsApiQuotaRow {
  key_hash: string;
  requests_remaining: number | null;
  requests_used: number | null;
  requests_last: number | null;
  monthly_limit: number | null;
  last_checked_at: number;
  last_success_at: number;
  last_error_code: string;
  updated_at: number;
}

export async function readQuotaFromD1(
  db: WorkerD1Database | undefined,
  keyHash: string
): Promise<{ row: OddsApiQuotaRow | null; unavailable: boolean }> {
  if (!keyHash || keyHash === 'none') {
    return { row: null, unavailable: false };
  }
  if (!db) {
    return { row: null, unavailable: true };
  }
  try {
    const row = await db
      .prepare(
        `SELECT key_hash, requests_remaining, requests_used, requests_last, monthly_limit,
                last_checked_at, last_success_at, last_error_code, updated_at
         FROM odds_api_quota
         WHERE key_hash = ?`
      )
      .bind(keyHash)
      .first<OddsApiQuotaRow>();
    return { row: row || null, unavailable: false };
  } catch (err) {
    console.warn('D1 odds_api_quota read failed:', err instanceof Error ? err.message : String(err));
    return { row: null, unavailable: true };
  }
}

export async function upsertQuotaToD1(
  db: WorkerD1Database | undefined,
  params: {
    keyHash: string;
    requestsRemaining: number | null;
    requestsUsed: number | null;
    requestsLast: number | null;
    monthlyLimit: number | null;
    lastCheckedAt: number;
    lastSuccessAt: number;
    lastErrorCode: string;
    updatedAt: number;
    dailyStat?: { day: string; ownerUid?: string; success: boolean };
  }
): Promise<{ ok: boolean; row: OddsApiQuotaRow | null }> {
  const {
    keyHash,
    requestsRemaining,
    requestsUsed,
    requestsLast,
    monthlyLimit,
    lastCheckedAt,
    lastSuccessAt,
    lastErrorCode,
    updatedAt,
    dailyStat,
  } = params;
  if (!keyHash || keyHash === 'none') {
    return { ok: true, row: null };
  }
  if (!db) {
    return { ok: false, row: null };
  }
  try {
    const stmts: WorkerD1PreparedStatement[] = [
      db
        .prepare(
          `INSERT INTO odds_api_quota (
            key_hash, requests_remaining, requests_used, requests_last, monthly_limit,
            last_checked_at, last_success_at, last_error_code, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(key_hash) DO UPDATE SET
            requests_remaining = CASE
              WHEN excluded.requests_remaining IS NOT NULL THEN excluded.requests_remaining
              ELSE odds_api_quota.requests_remaining
            END,
            requests_used = CASE
              WHEN excluded.requests_used IS NOT NULL THEN excluded.requests_used
              ELSE odds_api_quota.requests_used
            END,
            requests_last = CASE
              WHEN excluded.requests_last IS NOT NULL THEN excluded.requests_last
              ELSE odds_api_quota.requests_last
            END,
            monthly_limit = CASE
              WHEN excluded.monthly_limit IS NOT NULL THEN excluded.monthly_limit
              ELSE odds_api_quota.monthly_limit
            END,
            last_checked_at = MAX(odds_api_quota.last_checked_at, excluded.last_checked_at),
            last_success_at = MAX(odds_api_quota.last_success_at, excluded.last_success_at),
            last_error_code = excluded.last_error_code,
            updated_at = MAX(odds_api_quota.updated_at, excluded.updated_at)
          WHERE (
            excluded.last_checked_at > odds_api_quota.last_checked_at
            AND NOT (
              excluded.last_checked_at - odds_api_quota.last_checked_at < 60000
              AND excluded.last_error_code = ''
              AND (
                (excluded.requests_used IS NOT NULL AND odds_api_quota.requests_used IS NOT NULL AND excluded.requests_used < odds_api_quota.requests_used)
                OR (excluded.requests_remaining IS NOT NULL AND odds_api_quota.requests_remaining IS NOT NULL AND excluded.requests_remaining > odds_api_quota.requests_remaining)
              )
            )
          ) OR (
            excluded.last_checked_at = odds_api_quota.last_checked_at
            AND (
              (excluded.requests_used IS NOT NULL AND (odds_api_quota.requests_used IS NULL OR excluded.requests_used > odds_api_quota.requests_used))
              OR (excluded.requests_remaining IS NOT NULL AND (odds_api_quota.requests_remaining IS NULL OR excluded.requests_remaining < odds_api_quota.requests_remaining))
              OR (excluded.last_error_code != '' AND odds_api_quota.last_error_code = '')
            )
          )`
        )
        .bind(
          keyHash,
          requestsRemaining,
          requestsUsed,
          requestsLast,
          monthlyLimit,
          lastCheckedAt,
          lastSuccessAt,
          lastErrorCode.slice(0, 64),
          updatedAt
        ),
    ];

    if (dailyStat) {
      const sAdd = dailyStat.success ? 1 : 0;
      const fAdd = dailyStat.success ? 0 : 1;
      stmts.push(
        db
          .prepare(
            `INSERT INTO odds_api_daily_stats (day, scope_uid, success_count, failed_count, updated_at)
             VALUES (?, '__global__', ?, ?, ?)
             ON CONFLICT(day, scope_uid) DO UPDATE SET
               success_count = odds_api_daily_stats.success_count + excluded.success_count,
               failed_count = odds_api_daily_stats.failed_count + excluded.failed_count,
               updated_at = MAX(odds_api_daily_stats.updated_at, excluded.updated_at)`
          )
          .bind(dailyStat.day, sAdd, fAdd, updatedAt)
      );
      if (dailyStat.ownerUid) {
        stmts.push(
          db
            .prepare(
              `INSERT INTO odds_api_daily_stats (day, scope_uid, success_count, failed_count, updated_at)
               VALUES (?, ?, ?, ?, ?)
               ON CONFLICT(day, scope_uid) DO UPDATE SET
                 success_count = odds_api_daily_stats.success_count + excluded.success_count,
                 failed_count = odds_api_daily_stats.failed_count + excluded.failed_count,
                 updated_at = MAX(odds_api_daily_stats.updated_at, excluded.updated_at)`
            )
            .bind(dailyStat.day, dailyStat.ownerUid, sAdd, fAdd, updatedAt)
        );
      }
    }

    stmts.push(
      db
        .prepare(
          `SELECT key_hash, requests_remaining, requests_used, requests_last, monthly_limit,
                  last_checked_at, last_success_at, last_error_code, updated_at
           FROM odds_api_quota
           WHERE key_hash = ?`
        )
        .bind(keyHash)
    );

    const res = await db.batch(stmts);
    const selectRes = res[res.length - 1];
    const row = (selectRes?.results?.[0] as unknown as OddsApiQuotaRow | undefined) || null;
    return { ok: true, row };
  } catch (err) {
    console.warn('D1 odds_api_quota write failed:', err instanceof Error ? err.message : String(err));
    return { ok: false, row: null };
  }
}

export async function readOddsApiDailyStatsD1(
  db: WorkerD1Database | undefined,
  day: string,
  scopeUid: string
): Promise<{ successCount: number; failedCount: number; unavailable: boolean }> {
  if (!db) return { successCount: 0, failedCount: 0, unavailable: true };
  try {
    const row = await db
      .prepare(
        `SELECT success_count, failed_count
         FROM odds_api_daily_stats
         WHERE day = ? AND scope_uid = ?`
      )
      .bind(day, scopeUid)
      .first<{ success_count?: number; failed_count?: number }>();
    return {
      successCount: Number(row?.success_count || 0),
      failedCount: Number(row?.failed_count || 0),
      unavailable: false,
    };
  } catch {
    return { successCount: 0, failedCount: 0, unavailable: true };
  }
}

