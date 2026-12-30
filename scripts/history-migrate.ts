/**
 * Leg Picker Historical NBA Database — Migration Tracker, Schema Verifier & Safe Runner (Stage 4.5)
 *
 * LOCAL TOOLING — Defaults strictly to dry-run / read-only inspection.
 * Never runs automatically on Worker startup.
 *
 * Safety guarantees:
 *   - Hard allowlist: targets ONLY leg-picker-history (ce896b72-bf03-451b-ac13-0ed3149fc4be).
 *   - Hard blocklist: rejects leg-picker-push (99dc6e92-c0f8-457c-8422-e392b93c21d4) and unknown UUIDs.
 *   - Verifies exact SHA-256 checksums of immutable migration SQL files (0001 -> 0002 -> 0003).
 *   - Tracks applied migrations in hist_schema_migrations (WITHOUT ROWID, 0 secondary indexes).
 *   - Inspects PRAGMA table_info(mlab_experiments) before deciding migration 0003 status
 *     (never blindly reruns non-idempotent ALTER TABLE ADD COLUMN statements).
 *   - Stops safely on checksum mismatches, partial applications, missing prerequisites,
 *     or unexpected schema objects; never attempts auto-repair, drop, or table recreation.
 *   - Uses single-statement D1 queries (compatible with Cloudflare D1 HTTP /query).
 *     NOTE: Because D1 HTTP /query does not provide a multi-request SQL transaction,
 *     a mid-migration failure leaves earlier statements committed and does NOT record
 *     the migration as applied — subsequent inspection classifies it as 'partially_applied'.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  ALLOWED_HISTORY_DB_ID,
  BLOCKED_LIVE_DB_ID,
  TARGET_HISTORY_DB_NAME,
  createCloudflareD1HttpClient,
  validateTargetDatabaseId,
  type D1Client,
  type SqlParam,
} from './history-import';

export const MIGRATION_TRACKING_TABLE = 'hist_schema_migrations';
export const MIGRATION_CONFIRM_PHRASE = 'I_CONFIRM_MIGRATE_HISTORY_DB';
export const MIGRATIONS_DIR = path.resolve('history/migrations');

export const CREATE_MIGRATION_TRACKING_TABLE_SQL = `
CREATE TABLE IF NOT EXISTS hist_schema_migrations (
  migration_name TEXT NOT NULL PRIMARY KEY CHECK (length(trim(migration_name)) > 0),
  checksum_sha256 TEXT NOT NULL CHECK (
    substr(checksum_sha256, 1, 7) IS 'sha256:'
    AND length(checksum_sha256) = 71
    AND substr(checksum_sha256, 8) NOT GLOB '*[^0-9a-f]*'
  ),
  status TEXT NOT NULL CHECK (status IN ('applied', 'baseline_verified')),
  applied_at INTEGER NOT NULL CHECK (applied_at > 0),
  statement_count INTEGER NOT NULL CHECK (statement_count >= 1),
  execution_mode TEXT NOT NULL CHECK (execution_mode IN ('runner', 'baseline'))
) WITHOUT ROWID
`.trim();

export type MigrationStatus =
  | 'applied'
  | 'pending'
  | 'partially_applied'
  | 'checksum_mismatch'
  | 'missing_prerequisite'
  | 'unknown_state';

export interface MigrationSpec {
  readonly order: number;
  readonly name: string;
  readonly expectedChecksumSha256: string;
  readonly prerequisites: readonly string[];
  readonly expectedWithoutRowidTables: readonly string[];
  readonly expectedIndexes: readonly string[];
  readonly expectedUniqueIndexes: readonly string[];
  readonly expectedUniqueConstraints: ReadonlyArray<{
    readonly table: string;
    readonly columns: readonly string[];
  }>;
  readonly expectedTriggers: readonly string[];
  readonly expectedAddedColumns: ReadonlyArray<{
    readonly table: string;
    readonly column: string;
  }>;
}

/**
 * Immutable versioned migration registry anchored to exact on-disk SHA-256 digests.
 * Checksums verify that applied migration SQL files have never been silently modified.
 */
export const HISTORY_MIGRATION_SPECS: readonly MigrationSpec[] = Object.freeze([
  {
    order: 1,
    name: '0001_initial_schema.sql',
    expectedChecksumSha256:
      'sha256:8d49626a0fafaad6b958c4f5879fb612c158aa265a79ade70d9ead1479545f7b',
    prerequisites: [],
    expectedWithoutRowidTables: [
      'hist_teams',
      'hist_games',
      'hist_players',
      'hist_player_game_stats',
      'hist_team_game_stats',
      'hist_game_queue',
      'hist_collection_runs',
      'hist_daily_usage',
    ],
    expectedIndexes: [
      'idx_hist_games_season_date',
      'idx_hist_pgs_player_date',
      'idx_hist_tgs_team_date',
      'idx_hist_queue_state_retry',
    ],
    expectedUniqueIndexes: [],
    expectedUniqueConstraints: [],
    expectedTriggers: [],
    expectedAddedColumns: [],
  },
  {
    order: 2,
    name: '0002_model_lab_experiments.sql',
    expectedChecksumSha256:
      'sha256:799f890b37e080c0175ce9578a675c4f04390201b302821a99512c75020d942d',
    prerequisites: ['0001_initial_schema.sql'],
    expectedWithoutRowidTables: [
      'mlab_model_versions',
      'mlab_experiments',
      'mlab_experiment_breakdowns',
    ],
    expectedIndexes: [
      'idx_mlab_experiments_status_created',
      'idx_mlab_experiments_model_ver',
    ],
    expectedUniqueIndexes: [],
    expectedUniqueConstraints: [
      { table: 'mlab_model_versions', columns: ['model_id', 'config_hash'] },
    ],
    expectedTriggers: [
      'trg_mlab_model_versions_no_update',
      'trg_mlab_model_versions_no_delete',
      'trg_mlab_experiments_no_status_reopen',
      'trg_mlab_experiments_lock_completed_metrics',
      'trg_mlab_experiments_no_delete_completed',
      'trg_mlab_breakdowns_no_update_completed',
      'trg_mlab_breakdowns_no_delete_completed',
    ],
    expectedAddedColumns: [],
  },
  {
    order: 3,
    name: '0003_model_lab_write_safety.sql',
    expectedChecksumSha256:
      'sha256:2890b5f8931d30e8ba97a455c9c21af168abb8fe2c91d60deadc3fa7a38833e6',
    prerequisites: ['0002_model_lab_experiments.sql'],
    expectedWithoutRowidTables: ['mlab_daily_write_ledger'],
    expectedIndexes: ['idx_mlab_experiments_dedupe_sig'],
    expectedUniqueIndexes: ['idx_mlab_experiments_dedupe_sig'],
    expectedUniqueConstraints: [],
    expectedTriggers: ['trg_mlab_experiments_lock_safety_cols'],
    expectedAddedColumns: [
      { table: 'mlab_experiments', column: 'request_hash' },
      { table: 'mlab_experiments', column: 'dedupe_signature' },
      { table: 'mlab_experiments', column: 'revision' },
    ],
  },
]);

export interface TrackingRecord {
  migration_name: string;
  checksum_sha256: string;
  status: 'applied' | 'baseline_verified';
  applied_at: number;
  statement_count: number;
  execution_mode: 'runner' | 'baseline';
}

export interface MigrationCheckResult {
  name: string;
  order: number;
  status: MigrationStatus;
  fileChecksumSha256: string | null;
  expectedChecksumSha256: string;
  recordedChecksumSha256: string | null;
  recordedStatus: string | null;
  missingObjects: string[];
  presentObjects: string[];
  reasons: string[];
  safeToApply: boolean;
}

export interface SchemaVerificationReport {
  checkedAtIso: string;
  trackingTablePresent: boolean;
  histSchemaIntact: boolean;
  overallStatus: 'ok' | 'pending_migrations' | 'inconsistent';
  unexpectedObjects: Array<{ type: string; name: string }>;
  migrations: MigrationCheckResult[];
  summary: string[];
}

export class MigrationSafetyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MigrationSafetyError';
  }
}

export function computeSha256Hex(content: Buffer | string): string {
  return `sha256:${crypto.createHash('sha256').update(content).digest('hex')}`;
}

export function loadMigrationFile(
  name: string,
  migrationsDir = MIGRATIONS_DIR
): { sql: string; checksumSha256: string; fullPath: string } {
  if (!/^\d{4}_[a-z0-9_]+\.sql$/.test(name)) {
    throw new MigrationSafetyError(`Invalid migration filename: ${name}`);
  }
  const fullPath = path.resolve(migrationsDir, name);
  const raw = fs.readFileSync(fullPath);
  return {
    sql: raw.toString('utf-8'),
    checksumSha256: computeSha256Hex(raw),
    fullPath,
  };
}

/**
 * Splits a SQLite migration script into individual executable statements while
 * respecting single-quoted literals, line/block comments, and BEGIN ... END;
 * trigger bodies so triggers are never split mid-definition.
 */
export function splitSqlStatements(sql: string): string[] {
  const statements: string[] = [];
  let buf = '';
  let i = 0;
  let inSingleQuote = false;
  let inDoubleQuote = false;
  let inLineComment = false;
  let inBlockComment = false;
  let beginEndDepth = 0;
  let statementLooksLikeTrigger = false;

  const isWordChar = (ch: string | undefined) => Boolean(ch && /[A-Za-z0-9_]/.test(ch));

  const readUpperWordAt = (pos: number): string => {
    let end = pos;
    while (end < sql.length && isWordChar(sql[end])) end++;
    return sql.slice(pos, end).toUpperCase();
  };

  const flush = () => {
    const trimmed = buf.trim();
    if (trimmed) {
      // Strip pure comment-only statements
      const withoutComments = trimmed
        .replace(/--[^\n]*/g, '')
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .trim();
      if (withoutComments.length > 0) {
        statements.push(trimmed);
      }
    }
    buf = '';
    beginEndDepth = 0;
    statementLooksLikeTrigger = false;
  };

  while (i < sql.length) {
    const ch = sql[i];
    const next = sql[i + 1];

    if (inLineComment) {
      buf += ch;
      if (ch === '\n') inLineComment = false;
      i++;
      continue;
    }
    if (inBlockComment) {
      buf += ch;
      if (ch === '*' && next === '/') {
        buf += next;
        inBlockComment = false;
        i += 2;
        continue;
      }
      i++;
      continue;
    }
    if (inSingleQuote) {
      buf += ch;
      if (ch === "'") {
        if (next === "'") {
          buf += next;
          i += 2;
          continue;
        }
        inSingleQuote = false;
      }
      i++;
      continue;
    }
    if (inDoubleQuote) {
      buf += ch;
      if (ch === '"') {
        if (next === '"') {
          buf += next;
          i += 2;
          continue;
        }
        inDoubleQuote = false;
      }
      i++;
      continue;
    }

    if (ch === '-' && next === '-') {
      inLineComment = true;
      buf += '--';
      i += 2;
      continue;
    }
    if (ch === '/' && next === '*') {
      inBlockComment = true;
      buf += '/*';
      i += 2;
      continue;
    }
    if (ch === "'") {
      inSingleQuote = true;
      buf += ch;
      i++;
      continue;
    }
    if (ch === '"') {
      inDoubleQuote = true;
      buf += ch;
      i++;
      continue;
    }

    if (isWordChar(ch) && !isWordChar(sql[i - 1])) {
      const word = readUpperWordAt(i);
      if (!statementLooksLikeTrigger && word === 'TRIGGER') {
        // Check stripped prefix starts with CREATE ... TRIGGER
        const prefix = buf
          .replace(/--[^\n]*/g, '')
          .replace(/\/\*[\s\S]*?\*\//g, '')
          .trim()
          .toUpperCase();
        if (prefix === 'CREATE') {
          statementLooksLikeTrigger = true;
        }
      } else if (statementLooksLikeTrigger) {
        if (word === 'BEGIN') beginEndDepth++;
        else if (word === 'END' && beginEndDepth > 0) beginEndDepth--;
      }
    }

    if (ch === ';' && beginEndDepth === 0) {
      flush();
      i++;
      continue;
    }

    buf += ch;
    i++;
  }

  flush();
  return statements;
}

function isWithoutRowidSql(sqlText: string | null | undefined): boolean {
  if (typeof sqlText !== 'string') return false;
  return /\bWITHOUT\s+ROWID\b/i.test(sqlText);
}

const EXPECTED_NON_MIGRATION_OBJECTS = new Set([
  MIGRATION_TRACKING_TABLE,
  'd1_migrations',
  '_cf_KV',
]);

async function readMasterObjects(d1: D1Client): Promise<
  Array<{ type: string; name: string; tbl_name: string; sql: string | null }>
> {
  const res = await d1.query(
    `SELECT type, name, tbl_name, sql FROM sqlite_master ORDER BY type, name`,
    [],
    'read_sqlite_master'
  );
  return res.results.map((r) => ({
    type: String(r.type ?? ''),
    name: String(r.name ?? ''),
    tbl_name: String(r.tbl_name ?? ''),
    sql: typeof r.sql === 'string' ? r.sql : null,
  }));
}

async function readTableColumns(d1: D1Client, tableName: string): Promise<Set<string>> {
  if (!/^[a-z0-9_]+$/.test(tableName)) {
    throw new MigrationSafetyError(`Unsafe table identifier: ${tableName}`);
  }
  const res = await d1.query(`PRAGMA table_info(${tableName})`, [], `pragma_table_info_${tableName}`);
  const cols = new Set<string>();
  for (const r of res.results) {
    if (typeof r.name === 'string') cols.add(r.name);
  }
  return cols;
}

async function readUniqueConstraintColumns(
  d1: D1Client,
  tableName: string
): Promise<string[][]> {
  if (!/^[a-z0-9_]+$/.test(tableName)) {
    throw new MigrationSafetyError(`Unsafe table identifier: ${tableName}`);
  }
  const idxList = await d1.query(
    `PRAGMA index_list(${tableName})`,
    [],
    `pragma_index_list_${tableName}`
  );
  const uniqueSets: string[][] = [];
  for (const row of idxList.results) {
    const isUnique = Number(row.unique ?? 0) === 1;
    const idxName = typeof row.name === 'string' ? row.name : '';
    if (!isUnique || !idxName || !/^[a-zA-Z0-9_]+$/.test(idxName)) continue;
    const idxInfo = await d1.query(
      `PRAGMA index_info(${idxName})`,
      [],
      `pragma_index_info_${idxName}`
    );
    const cols = idxInfo.results
      .sort((a, b) => Number(a.seqno ?? 0) - Number(b.seqno ?? 0))
      .map((c) => String(c.name ?? ''));
    uniqueSets.push(cols);
  }
  return uniqueSets;
}

/**
 * Pure read-only verification of all migrations (0001, 0002, 0003), tracking records,
 * WITHOUT ROWID properties, indexes, unique constraints, triggers, and unexpected objects.
 */
export async function verifyHistorySchemaAndMigrations(
  d1: D1Client,
  options?: {
    migrationsDir?: string;
    specs?: readonly MigrationSpec[];
    nowIso?: () => string;
  }
): Promise<SchemaVerificationReport> {
  const migrationsDir = options?.migrationsDir ?? MIGRATIONS_DIR;
  const specs = options?.specs ?? HISTORY_MIGRATION_SPECS;
  const masterRows = await readMasterObjects(d1);

  const tablesByName = new Map<string, { sql: string | null }>();
  const indexesByName = new Map<string, { sql: string | null }>();
  const triggersByName = new Map<string, { sql: string | null }>();

  for (const row of masterRows) {
    if (row.type === 'table') tablesByName.set(row.name, { sql: row.sql });
    if (row.type === 'index') indexesByName.set(row.name, { sql: row.sql });
    if (row.type === 'trigger') triggersByName.set(row.name, { sql: row.sql });
  }

  const trackingTablePresent = tablesByName.has(MIGRATION_TRACKING_TABLE);
  const trackingRecords = new Map<string, TrackingRecord>();

  if (trackingTablePresent) {
    const tr = await d1.query(
      `SELECT migration_name, checksum_sha256, status, applied_at, statement_count, execution_mode
       FROM hist_schema_migrations`,
      [],
      'read_schema_migrations'
    );
    for (const row of tr.results) {
      const name = String(row.migration_name ?? '');
      if (!name) continue;
      trackingRecords.set(name, {
        migration_name: name,
        checksum_sha256: String(row.checksum_sha256 ?? ''),
        status: row.status === 'baseline_verified' ? 'baseline_verified' : 'applied',
        applied_at: Number(row.applied_at ?? 0),
        statement_count: Number(row.statement_count ?? 0),
        execution_mode: row.execution_mode === 'baseline' ? 'baseline' : 'runner',
      });
    }
  }

  // Collect all expected object names to detect unexpected schema objects
  const expectedTables = new Set<string>(EXPECTED_NON_MIGRATION_OBJECTS);
  const expectedIndexes = new Set<string>();
  const expectedTriggers = new Set<string>();
  for (const spec of specs) {
    for (const t of spec.expectedWithoutRowidTables) expectedTables.add(t);
    for (const i of spec.expectedIndexes) expectedIndexes.add(i);
    for (const tr of spec.expectedTriggers) expectedTriggers.add(tr);
  }

  const unexpectedObjects: Array<{ type: string; name: string }> = [];
  for (const row of masterRows) {
    if (row.name.startsWith('sqlite_')) continue;
    if (row.type === 'table' && !expectedTables.has(row.name)) {
      unexpectedObjects.push({ type: row.type, name: row.name });
    } else if (row.type === 'index' && !expectedIndexes.has(row.name)) {
      unexpectedObjects.push({ type: row.type, name: row.name });
    } else if (row.type === 'trigger' && !expectedTriggers.has(row.name)) {
      unexpectedObjects.push({ type: row.type, name: row.name });
    }
  }

  // Cache table columns for any tables that exist
  const columnsCache = new Map<string, Set<string>>();
  const getCols = async (tableName: string): Promise<Set<string>> => {
    if (!tablesByName.has(tableName)) return new Set();
    if (!columnsCache.has(tableName)) {
      columnsCache.set(tableName, await readTableColumns(d1, tableName));
    }
    return columnsCache.get(tableName)!;
  };

  const results: MigrationCheckResult[] = [];
  const verifiedAppliedNames = new Set<string>();
  let histSchemaIntact = true;

  for (const spec of specs) {
    const reasons: string[] = [];
    const presentObjects: string[] = [];
    const missingObjects: string[] = [];

    let fileChecksumSha256: string | null = null;
    try {
      const loaded = loadMigrationFile(spec.name, migrationsDir);
      fileChecksumSha256 = loaded.checksumSha256;
    } catch (err) {
      reasons.push(`Failed to load migration file: ${err instanceof Error ? err.message : String(err)}`);
    }

    const rec = trackingRecords.get(spec.name) ?? null;
    const checksumMismatchWithSpec =
      fileChecksumSha256 !== null && fileChecksumSha256 !== spec.expectedChecksumSha256;
    const checksumMismatchWithRecord =
      rec !== null &&
      ((fileChecksumSha256 !== null && rec.checksum_sha256 !== fileChecksumSha256) ||
        rec.checksum_sha256 !== spec.expectedChecksumSha256);

    // Check WITHOUT ROWID tables
    for (const tableName of spec.expectedWithoutRowidTables) {
      const tbl = tablesByName.get(tableName);
      if (!tbl) {
        missingObjects.push(`table:${tableName}`);
      } else if (!isWithoutRowidSql(tbl.sql)) {
        missingObjects.push(`table:${tableName}(WITHOUT_ROWID_missing)`);
        reasons.push(`Table "${tableName}" exists but is missing WITHOUT ROWID.`);
      } else {
        presentObjects.push(`table:${tableName}`);
      }
    }

    // Check indexes (and uniqueness for expectedUniqueIndexes)
    for (const idxName of spec.expectedIndexes) {
      const idx = indexesByName.get(idxName);
      if (!idx) {
        missingObjects.push(`index:${idxName}`);
      } else if (
        spec.expectedUniqueIndexes.includes(idxName) &&
        !/\bCREATE\s+UNIQUE\s+INDEX\b/i.test(idx.sql ?? '')
      ) {
        missingObjects.push(`index:${idxName}(UNIQUE_missing)`);
        reasons.push(`Index "${idxName}" exists but is not UNIQUE.`);
      } else {
        presentObjects.push(`index:${idxName}`);
      }
    }

    // Check explicit UNIQUE constraints
    for (const uc of spec.expectedUniqueConstraints) {
      if (!tablesByName.has(uc.table)) {
        missingObjects.push(`unique:${uc.table}(${uc.columns.join(',')})`);
        continue;
      }
      const uniqueSets = await readUniqueConstraintColumns(d1, uc.table);
      const found = uniqueSets.some(
        (cols) =>
          cols.length === uc.columns.length &&
          cols.every((c, idx) => c === uc.columns[idx])
      );
      if (found) {
        presentObjects.push(`unique:${uc.table}(${uc.columns.join(',')})`);
      } else {
        missingObjects.push(`unique:${uc.table}(${uc.columns.join(',')})`);
      }
    }

    // Check triggers
    for (const trgName of spec.expectedTriggers) {
      if (!triggersByName.has(trgName)) {
        missingObjects.push(`trigger:${trgName}`);
      } else {
        presentObjects.push(`trigger:${trgName}`);
      }
    }

    // Check ALTER TABLE added columns (critical for migration 0003!)
    let addedColsPresent = 0;
    let addedColsTotal = spec.expectedAddedColumns.length;
    for (const ac of spec.expectedAddedColumns) {
      const cols = await getCols(ac.table);
      if (cols.has(ac.column)) {
        addedColsPresent++;
        presentObjects.push(`column:${ac.table}.${ac.column}`);
      } else {
        missingObjects.push(`column:${ac.table}.${ac.column}`);
      }
    }

    if (spec.order === 1 && missingObjects.length > 0) {
      histSchemaIntact = false;
    }

    const prereqsSatisfied = spec.prerequisites.every((p) => verifiedAppliedNames.has(p));
    const prereqsSchemaOnlyMissing =
      !prereqsSatisfied &&
      spec.prerequisites.every((p) => {
        const pr = results.find((r) => r.name === p);
        return pr && (pr.status === 'applied' || pr.status === 'unknown_state');
      });

    let status: MigrationStatus;
    let safeToApply = false;

    if (checksumMismatchWithSpec || checksumMismatchWithRecord) {
      status = 'checksum_mismatch';
      if (checksumMismatchWithSpec) {
        reasons.push(
          `Local file checksum (${fileChecksumSha256}) does not match anchored manifest checksum (${spec.expectedChecksumSha256}).`
        );
      }
      if (checksumMismatchWithRecord) {
        reasons.push(
          `Recorded tracking checksum (${rec?.checksum_sha256}) does not match expected/local checksum.`
        );
      }
    } else if (addedColsTotal > 0 && addedColsPresent > 0 && addedColsPresent < addedColsTotal) {
      status = 'partially_applied';
      reasons.push(
        `Only ${addedColsPresent}/${addedColsTotal} expected ALTER TABLE columns exist for ${spec.name}. Manual inspection required; refusing to auto-repair.`
      );
    } else if (missingObjects.length === 0) {
      if (rec !== null) {
        status = 'applied';
        verifiedAppliedNames.add(spec.name);
      } else {
        status = 'unknown_state';
        reasons.push(
          `All expected objects exist for ${spec.name}, but no tracking record exists in ${MIGRATION_TRACKING_TABLE}. Verify schema and record baseline explicitly before continuing.`
        );
      }
    } else if (presentObjects.length > 0) {
      status = 'partially_applied';
      reasons.push(
        `Partial schema detected for ${spec.name}: missing [${missingObjects.join(', ')}].`
      );
    } else if (rec !== null) {
      status = 'partially_applied';
      reasons.push(
        `${MIGRATION_TRACKING_TABLE} records ${spec.name} as ${rec.status}, but all expected schema objects are missing.`
      );
    } else if (!prereqsSatisfied) {
      status = 'missing_prerequisite';
      const missingPrereqs = spec.prerequisites.filter((p) => !verifiedAppliedNames.has(p));
      reasons.push(
        prereqsSchemaOnlyMissing
          ? `Prerequisite migration(s) [${missingPrereqs.join(', ')}] have unrecorded tracking state (unknown_state). Record verified baseline first.`
          : `Prerequisite migration(s) not verified applied: [${missingPrereqs.join(', ')}].`
      );
    } else {
      status = 'pending';
      safeToApply = unexpectedObjects.length === 0 && fileChecksumSha256 !== null;
      if (unexpectedObjects.length > 0) {
        reasons.push(
          `Refusing to mark safeToApply because unexpected schema objects exist.`
        );
      }
    }

    results.push({
      name: spec.name,
      order: spec.order,
      status,
      fileChecksumSha256,
      expectedChecksumSha256: spec.expectedChecksumSha256,
      recordedChecksumSha256: rec?.checksum_sha256 ?? null,
      recordedStatus: rec?.status ?? null,
      missingObjects,
      presentObjects,
      reasons,
      safeToApply,
    });
  }

  const hasInconsistency =
    unexpectedObjects.length > 0 ||
    results.some(
      (r) =>
        r.status === 'partially_applied' ||
        r.status === 'checksum_mismatch' ||
        r.status === 'unknown_state'
    );
  const hasPending = results.some((r) => r.status === 'pending' || r.status === 'missing_prerequisite');
  const overallStatus = hasInconsistency
    ? 'inconsistent'
    : hasPending
      ? 'pending_migrations'
      : 'ok';

  const summary = results.map((r) => {
    const suffix = r.reasons.length > 0 ? ` — ${r.reasons[0]}` : '';
    return `[${r.status.toUpperCase()}] ${r.name}${suffix}`;
  });
  if (unexpectedObjects.length > 0) {
    summary.push(
      `[UNEXPECTED] ${unexpectedObjects.map((o) => `${o.type}:${o.name}`).join(', ')}`
    );
  }

  return {
    checkedAtIso: options?.nowIso ? options.nowIso() : new Date().toISOString(),
    trackingTablePresent,
    histSchemaIntact,
    overallStatus,
    unexpectedObjects,
    migrations: results,
    summary,
  };
}

export interface RunMigrationOptions {
  databaseId: string;
  migrationName?: string; // If omitted, inspects or targets the next single pending migration
  dryRun?: boolean; // Defaults to true
  confirmWritePhrase?: string;
  migrationsDir?: string;
  specs?: readonly MigrationSpec[];
  nowMs?: () => number;
  log?: (msg: string) => void;
}

export interface RunMigrationResult {
  mode: 'inspect' | 'dry_run' | 'apply' | 'baseline';
  appliedMigration: string | null;
  statementsPlanned: number;
  statementsExecuted: number;
  report: SchemaVerificationReport;
}

function assertSafeTargetAndConfirmation(
  databaseId: string,
  dryRun: boolean,
  confirmWritePhrase?: string
): void {
  if (databaseId === BLOCKED_LIVE_DB_ID) {
    throw new MigrationSafetyError(
      `BLOCKED: Refusing to operate on live push database (${BLOCKED_LIVE_DB_ID}).`
    );
  }
  validateTargetDatabaseId(databaseId);
  if (!dryRun && confirmWritePhrase !== MIGRATION_CONFIRM_PHRASE) {
    throw new MigrationSafetyError(
      `Write confirmation required. Pass confirmWritePhrase="${MIGRATION_CONFIRM_PHRASE}" to modify ${TARGET_HISTORY_DB_NAME}.`
    );
  }
}

/**
 * Explicitly records a verified baseline entry in hist_schema_migrations for a migration
 * whose complete schema already exists and passes checksum + object verification
 * (e.g., 0001_initial_schema.sql on an existing database). Never alters data or schema objects.
 */
export async function recordVerifiedBaseline(
  d1: D1Client,
  options: RunMigrationOptions & { migrationName: string }
): Promise<RunMigrationResult> {
  const dryRun = options.dryRun !== false;
  assertSafeTargetAndConfirmation(options.databaseId, dryRun, options.confirmWritePhrase);
  const specs = options.specs ?? HISTORY_MIGRATION_SPECS;
  const migrationsDir = options.migrationsDir ?? MIGRATIONS_DIR;
  const nowMs = options.nowMs ? options.nowMs() : Date.now();
  const log = options.log ?? (() => {});

  const report = await verifyHistorySchemaAndMigrations(d1, { migrationsDir, specs });
  const target = report.migrations.find((m) => m.name === options.migrationName);
  if (!target) {
    throw new MigrationSafetyError(`Unknown migration: ${options.migrationName}`);
  }
  if (report.unexpectedObjects.length > 0) {
    throw new MigrationSafetyError(
      `Cannot record baseline: unexpected schema objects detected (${report.unexpectedObjects
        .map((o) => `${o.type}:${o.name}`)
        .join(', ')}).`
    );
  }
  if (target.status === 'applied') {
    throw new MigrationSafetyError(`Migration ${target.name} is already recorded as applied.`);
  }
  if (target.status !== 'unknown_state') {
    throw new MigrationSafetyError(
      `Cannot record baseline for ${target.name}: current status is "${target.status}". Expected "unknown_state" (all schema objects present and checksum verified).`
    );
  }

  // Enforce order: earlier migrations must already be recorded as applied
  for (const prev of report.migrations) {
    if (prev.order < target.order && prev.status !== 'applied') {
      throw new MigrationSafetyError(
        `Cannot record baseline for ${target.name} before prerequisite ${prev.name} (status: ${prev.status}).`
      );
    }
  }

  const loaded = loadMigrationFile(target.name, migrationsDir);
  const stmts = splitSqlStatements(loaded.sql);

  if (dryRun) {
    log(`[DRY-RUN] Would record verified baseline for ${target.name} (${loaded.checksumSha256}).`);
    return {
      mode: 'dry_run',
      appliedMigration: target.name,
      statementsPlanned: stmts.length,
      statementsExecuted: 0,
      report,
    };
  }

  await d1.query(CREATE_MIGRATION_TRACKING_TABLE_SQL, [], 'ensure_hist_schema_migrations');
  await d1.query(
    `INSERT INTO hist_schema_migrations (
      migration_name, checksum_sha256, status, applied_at, statement_count, execution_mode
    ) VALUES (?1, ?2, 'baseline_verified', ?3, ?4, 'baseline')`,
    [target.name, loaded.checksumSha256, nowMs, stmts.length] satisfies SqlParam[],
    `record_baseline_${target.name}`
  );

  const afterReport = await verifyHistorySchemaAndMigrations(d1, { migrationsDir, specs });
  return {
    mode: 'baseline',
    appliedMigration: target.name,
    statementsPlanned: stmts.length,
    statementsExecuted: 1,
    report: afterReport,
  };
}

/**
 * Safe single-migration runner (defaults to dry-run / inspect only).
 * Applies at most ONE explicitly targeted pending migration per invocation,
 * strictly enforcing prerequisite ordering, checksums, and post-apply schema checks.
 */
export async function runHistoryMigration(
  d1: D1Client,
  options: RunMigrationOptions
): Promise<RunMigrationResult> {
  const dryRun = options.dryRun !== false;
  assertSafeTargetAndConfirmation(options.databaseId, dryRun, options.confirmWritePhrase);
  const specs = options.specs ?? HISTORY_MIGRATION_SPECS;
  const migrationsDir = options.migrationsDir ?? MIGRATIONS_DIR;
  const nowMs = options.nowMs ? options.nowMs() : Date.now();
  const log = options.log ?? (() => {});

  const report = await verifyHistorySchemaAndMigrations(d1, { migrationsDir, specs });

  if (!options.migrationName && dryRun) {
    return {
      mode: 'inspect',
      appliedMigration: null,
      statementsPlanned: 0,
      statementsExecuted: 0,
      report,
    };
  }

  if (report.unexpectedObjects.length > 0) {
    throw new MigrationSafetyError(
      `Stopped: unexpected schema objects detected (${report.unexpectedObjects
        .map((o) => `${o.type}:${o.name}`)
        .join(', ')}).`
    );
  }

  const checksumBad = report.migrations.find((m) => m.status === 'checksum_mismatch');
  if (checksumBad) {
    throw new MigrationSafetyError(
      `Stopped: checksum mismatch for ${checksumBad.name}. ${checksumBad.reasons.join(' ')}`
    );
  }

  const partial = report.migrations.find((m) => m.status === 'partially_applied');
  if (partial) {
    throw new MigrationSafetyError(
      `Stopped: partially applied migration detected (${partial.name}). ${partial.reasons.join(' ')}`
    );
  }

  const target = options.migrationName
    ? report.migrations.find((m) => m.name === options.migrationName)
    : report.migrations.find((m) => m.status === 'pending');

  if (!target) {
    if (options.migrationName) {
      throw new MigrationSafetyError(`Unknown migration: ${options.migrationName}`);
    }
    if (report.migrations.some((m) => m.status === 'unknown_state')) {
      throw new MigrationSafetyError(
        'Stopped: existing schema objects lack tracking records (unknown_state). Verify and record baseline explicitly.'
      );
    }
    return {
      mode: dryRun ? 'dry_run' : 'apply',
      appliedMigration: null,
      statementsPlanned: 0,
      statementsExecuted: 0,
      report,
    };
  }

  if (target.status === 'applied') {
    throw new MigrationSafetyError(
      `Refusing duplicate execution: migration ${target.name} is already applied.`
    );
  }
  if (target.status !== 'pending' || !target.safeToApply) {
    throw new MigrationSafetyError(
      `Cannot apply ${target.name}: status is "${target.status}". ${target.reasons.join(' ')}`
    );
  }

  const loaded = loadMigrationFile(target.name, migrationsDir);
  if (loaded.checksumSha256 !== target.expectedChecksumSha256) {
    throw new MigrationSafetyError(
      `Checksum mismatch for ${target.name}: expected ${target.expectedChecksumSha256}, got ${loaded.checksumSha256}.`
    );
  }

  const statements = splitSqlStatements(loaded.sql);
  if (statements.length === 0) {
    throw new MigrationSafetyError(`Migration ${target.name} produced zero executable SQL statements.`);
  }

  if (dryRun) {
    log(
      `[DRY-RUN] Ready to apply ${target.name} (${loaded.checksumSha256}, ${statements.length} statements). Zero writes executed.`
    );
    return {
      mode: 'dry_run',
      appliedMigration: target.name,
      statementsPlanned: statements.length,
      statementsExecuted: 0,
      report,
    };
  }

  // Ensure tracking table exists BEFORE executing migration statements so recording
  // cannot fail simply because hist_schema_migrations was missing.
  await d1.query(CREATE_MIGRATION_TRACKING_TABLE_SQL, [], 'ensure_hist_schema_migrations');

  // Execute statements strictly one at a time (compatible with Cloudflare D1 HTTP /query).
  // Stop immediately on the first error; NEVER record a failed/partial migration as applied.
  let executed = 0;
  for (let idx = 0; idx < statements.length; idx++) {
    const stmt = statements[idx];
    await d1.query(stmt, [], `migrate_${target.name}_stmt_${idx + 1}`);
    executed++;
  }

  // Post-apply read-only verification before recording success.
  const verifyAfter = await verifyHistorySchemaAndMigrations(d1, { migrationsDir, specs });
  const targetAfter = verifyAfter.migrations.find((m) => m.name === target.name);
  if (!targetAfter || targetAfter.missingObjects.length > 0) {
    throw new MigrationSafetyError(
      `Post-apply verification failed for ${target.name}: missing [${targetAfter?.missingObjects.join(', ') ?? 'unknown'}]. Migration was NOT recorded as applied.`
    );
  }

  await d1.query(
    `INSERT INTO hist_schema_migrations (
      migration_name, checksum_sha256, status, applied_at, statement_count, execution_mode
    ) VALUES (?1, ?2, 'applied', ?3, ?4, 'runner')`,
    [target.name, loaded.checksumSha256, nowMs, statements.length] satisfies SqlParam[],
    `record_applied_${target.name}`
  );

  const finalReport = await verifyHistorySchemaAndMigrations(d1, { migrationsDir, specs });
  return {
    mode: 'apply',
    appliedMigration: target.name,
    statementsPlanned: statements.length,
    statementsExecuted: executed,
    report: finalReport,
  };
}

function parseCliArgs(argv: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const arg of argv) {
    if (!arg.startsWith('--')) continue;
    const eq = arg.indexOf('=');
    if (eq === -1) {
      out[arg.slice(2)] = 'true';
    } else {
      out[arg.slice(2, eq)] = arg.slice(eq + 1);
    }
  }
  return out;
}

async function runCli(): Promise<void> {
  const args = parseCliArgs(process.argv.slice(2));
  const databaseId = (args['database-id'] || process.env.HISTORY_D1_DATABASE_ID || '').trim();
  const accountId = (args['account-id'] || process.env.CLOUDFLARE_ACCOUNT_ID || '').trim();
  const apiToken = (args['api-token'] || process.env.CLOUDFLARE_API_TOKEN || '').trim();
  const migrationName = args['migration']?.trim() || undefined;
  const action = (args['action'] || 'inspect').trim();
  const dryRun = action === 'inspect' || args['dry-run'] !== 'false';
  const confirmWritePhrase = args['confirm-write']?.trim();

  if (!databaseId) {
    throw new MigrationSafetyError(
      `Missing --database-id (expected ${ALLOWED_HISTORY_DB_ID}).`
    );
  }
  assertSafeTargetAndConfirmation(databaseId, dryRun, confirmWritePhrase);

  if (!accountId || !apiToken) {
    throw new MigrationSafetyError(
      'CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN are required for remote D1 inspection/migration.'
    );
  }

  const d1 = createCloudflareD1HttpClient({
    accountId,
    databaseId,
    apiToken,
  });

  if (action === 'baseline') {
    if (!migrationName) {
      throw new MigrationSafetyError('--migration=<filename> is required for --action=baseline.');
    }
    const res = await recordVerifiedBaseline(d1, {
      databaseId,
      migrationName,
      dryRun,
      confirmWritePhrase,
      log: console.log,
    });
    console.log(JSON.stringify(res, null, 2));
    return;
  }

  const res = await runHistoryMigration(d1, {
    databaseId,
    migrationName,
    dryRun,
    confirmWritePhrase,
    log: console.log,
  });
  console.log(JSON.stringify(res, null, 2));
}

const isDirectEntry =
  typeof process.argv[1] === 'string' &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isDirectEntry) {
  runCli().catch((err) => {
    console.error('MIGRATION GUARD STOP:', err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
