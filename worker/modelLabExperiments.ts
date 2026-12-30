import {
  BENCHMARK_MODEL_ID,
  DEFAULT_MIN_PRIOR_GAMES,
  ELIGIBILITY_RULES_VERSION,
  EVALUATION_ENGINE_VERSION,
  POINTS_BAND_DEFINITIONS,
  canonicalizeJson,
  computeModelConfigHash,
  createClaudeExperimentalModel,
  createDefaultModels,
  createSeasonAverageModel,
  createWeightedAverageModel,
  evaluateModels,
  sha256Hex,
  validateWeightedAverageConfig,
  type HistoricalPlayerGameInput,
  type ModelEvaluationReport,
  type PointsBandKey,
  type PointsPredictionModel,
  type PredictionRecord,
  type WeightedAverageConfig,
} from '../src/lib/modelPerformanceLab';
import { isAdminEmail } from '../src/lib/admin';
import {
  MODEL_LAB_DEFAULT_MAX_PAGES,
  MODEL_LAB_DEFAULT_MAX_RECORDS,
  MODEL_LAB_DEFAULT_PAGE_SIZE,
  MODEL_LAB_MAX_MIN_PRIOR_GAMES,
  MODEL_LAB_MAX_PAGE_SIZE,
  MODEL_LAB_MIN_PAGE_SIZE,
  ModelLabDataLimitError,
  fetchHistoricalPlayerGamesReadOnly,
  modelLabJsonResponse,
  parseBoundedIntParam,
  parsePlayerIdParam,
  parseSeasonTypeParam,
  parseSeasonYearParam,
  type HistorySeasonType,
} from './modelLab';
import type { WorkerD1Database, WorkerD1PreparedStatement, WorkerEnv } from './types';

/**
 * Stage 4 Model Performance Lab: Experiment Management & Prediction Analysis API.
 *
 * Strict safety invariants:
 * - Accesses ONLY env.HISTORY_DB (leg-picker-history). Never references the live database binding.
 * - Writes ONLY to mlab_model_versions, mlab_experiments, and mlab_experiment_breakdowns.
 * - Never writes to any hist_* collector table (hist_daily_usage is strictly read-only).
 * - Never stores individual prediction records or personal/account identifiers (PII).
 * - All GET routes require verified Firebase email; POST/PATCH additionally require isAdminEmail.
 * - All SQL statements are strictly parameterized.
 * - Write operations check the configured HISTORY_DAILY_WRITE_CAP safety budget (fail-closed).
 */

export const MLAB_MAX_REQUEST_BODY_BYTES = 16_384;
export const MLAB_DEFAULT_EXPERIMENTS_PAGE_SIZE = 20;
export const MLAB_MAX_EXPERIMENTS_PAGE_SIZE = 100;
export const MLAB_DEFAULT_PREDICTIONS_PAGE_SIZE = 50;
export const MLAB_MAX_PREDICTIONS_PAGE_SIZE = 200;
export const MLAB_MAX_PREDICTIONS_PAGE = 10_000;
export const MLAB_MAX_EXPERIMENT_NAME_LEN = 160;
export const MLAB_MAX_NOTE_LEN = 4_000;

// Index-inclusive D1 row-write accounting constants (matches migrations 0002 + 0003)
export const MLAB_MODEL_VERSION_INSERT_WRITES = 2; // 1 table + 1 unique autoindex
export const MLAB_EXPERIMENT_INSERT_WRITES = 4; // 1 table + 2 secondary indexes + 1 unique dedupe index
export const MLAB_EXPERIMENT_PATCH_WRITES = 3; // 1 table + up to 2 index ops on status change
export const MLAB_BREAKDOWN_INSERT_WRITES = 1; // 1 table + 0 secondary indexes
export const MLAB_LEDGER_OVERHEAD_WRITES = 3; // 1 init INSERT OR IGNORE + 1 reserve UPDATE + 1 reconcile UPDATE

const MLAB_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_:-]{2,127}$/;
const MLAB_IDEMPOTENCY_KEY_RE = /^[A-Za-z0-9][A-Za-z0-9_:-]{7,127}$/;
const MLAB_VERSION_RE = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,63}$/;
const MLAB_SHA256_RE = /^sha256:[0-9a-f]{64}$/;

const ALLOWED_POST_KEYS = new Set([
  'experimentName',
  'experiment_name',
  'modelId',
  'model_id',
  'modelVersionId',
  'model_version_id',
  'modelVersion',
  'model_version',
  'modelName',
  'model_name',
  'weightedAverageConfig',
  'weighted_average_config',
  'baselineModelId',
  'baseline_model_id',
  'baselineModelVersionId',
  'baseline_model_version_id',
  'baselineExperimentId',
  'baseline_experiment_id',
  'seasonYears',
  'season_years',
  'seasonTypes',
  'season_types',
  'minPriorGames',
  'min_prior_games',
  'minPriorGamesScope',
  'min_prior_games_scope',
  'smallSampleThreshold',
  'small_sample_threshold',
  'groupSmallSampleThreshold',
  'group_small_sample_threshold',
  'meaningfulMaeDiffThreshold',
  'meaningful_mae_diff_threshold',
  'hypothesis',
  'changesSummary',
  'changes_summary',
  'resultsObservations',
  'results_observations',
  'decisionNotes',
  'decision_notes',
  'idempotencyKey',
  'idempotency_key',
]);

const FORBIDDEN_CLIENT_METRIC_KEYS = new Set([
  'mae',
  'meanBias',
  'mean_bias',
  'within3Pct',
  'within_3_pct',
  'within5Pct',
  'within_5_pct',
  'within10Pct',
  'within_10_pct',
  'baselineDelta',
  'baseline_delta',
  'maeDeltaVsBaseline',
  'mae_delta_vs_baseline',
  'meanBiasDeltaVsBaseline',
  'mean_bias_delta_vs_baseline',
  'datasetFingerprint',
  'dataset_fingerprint',
  'datasetRowCount',
  'dataset_row_count',
  'evaluationEngineVersion',
  'evaluation_engine_version',
  'eligibilityRulesVersion',
  'eligibility_rules_version',
  'configHash',
  'config_hash',
  'predictedBandTotal',
  'predicted_band_total',
  'actualBandTotal',
  'actual_band_total',
  'commonTargetGamesCount',
  'common_target_games_count',
  'totalPredictionCount',
  'total_prediction_count',
  'targetGamesCount',
  'target_games_count',
]);

const MUTABLE_PATCH_KEYS = new Set([
  'experiment_name',
  'status',
  'hypothesis',
  'changes_summary',
  'results_observations',
  'decision_notes',
]);

const ALLOWED_PATCH_KEYS = new Set([
  ...MUTABLE_PATCH_KEYS,
  'expectedUpdatedAt',
  'expected_updated_at',
  'expectedRevision',
  'expected_revision',
]);

const VALID_EXPERIMENT_STATUSES = new Set([
  'proposed',
  'running',
  'completed',
  'rejected',
  'promoted',
]);

const TERMINAL_EXPERIMENT_STATUSES = new Set(['completed', 'rejected', 'promoted']);
const VALID_POINTS_BANDS = new Set<string>(POINTS_BAND_DEFINITIONS.map((b) => b.key));
const VALID_PREDICTION_SORTS = new Set([
  'abs_error_desc',
  'abs_error_asc',
  'date_desc',
  'date_asc',
]);

export interface ModelLabAuthIdentity {
  email?: string;
  emailVerified: boolean;
}

export interface ModelLabWriteBudgetCheck {
  allowed: boolean;
  configured: boolean;
  reason?: 'unconfigured' | 'exceeded';
  dayUtc: string;
  dailyWriteCap: number | null;
  collectorUsedToday: number;
  collectorReservedToday: number;
  mlabEstimatedUsedToday: number;
  mlabActualUsedToday: number;
  usedToday: number;
  remainingBudget: number | null;
  estimatedWrites: number;
  ledgerOverheadWrites: number;
  reservedTotalWrites: number;
}

export interface ModelLabWriteReservation {
  dayUtc: string;
  dailyWriteCap: number;
  payloadWritesReserved: number;
  ledgerOverheadWrites: number;
  totalReserved: number;
  budgetBefore: ModelLabWriteBudgetCheck;
}

export interface ModelLabExperimentsHandlerDeps {
  nowMs?: () => number;
  nowIso?: () => string;
  maxRecords?: number;
  maxPages?: number;
  /** Optional test/runtime override for HISTORY_DAILY_WRITE_CAP. */
  dailyWriteCap?: number;
}

function parseConfiguredDailyWriteCap(
  env: WorkerEnv,
  overrideCap?: number
): number | null {
  if (overrideCap !== undefined) {
    return Number.isInteger(overrideCap) && overrideCap > 0 ? overrideCap : null;
  }
  const raw = env.HISTORY_DAILY_WRITE_CAP;
  if (typeof raw !== 'string' || !raw.trim()) return null;
  if (!/^\d+$/.test(raw.trim())) return null;
  const n = Number(raw.trim());
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

function utcDayBoundsMs(nowMs: number): { dayUtc: string; dayStartMs: number } {
  const iso = new Date(nowMs).toISOString();
  const dayUtc = iso.slice(0, 10);
  const dayStartMs = Date.parse(`${dayUtc}T00:00:00.000Z`);
  return { dayUtc, dayStartMs };
}

function toSafeInt(val: unknown): number {
  if (typeof val === 'number' && Number.isFinite(val)) return Math.max(0, Math.trunc(val));
  if (typeof val === 'string' && /^\d+$/.test(val.trim())) return Number(val.trim());
  return 0;
}

function isUniqueOrConstraintError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /UNIQUE constraint failed|PRIMARY KEY constraint failed|SQLITE_CONSTRAINT/i.test(msg);
}

function isTriggerAbortError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /immutable|cannot revert|cannot be deleted|SQLITE_ABORT|RAISE\(ABORT\)/i.test(msg);
}

function isConfirmedRollbackError(err: unknown): boolean {
  return isUniqueOrConstraintError(err) || isTriggerAbortError(err);
}

function extractConfirmedRowsWritten(
  results: Array<{ meta?: { rows_written?: number } }> | undefined,
  fallbackWrites: number
): { value: number; exact: boolean } {
  if (!Array.isArray(results) || results.length === 0) {
    return { value: fallbackWrites, exact: false };
  }
  let sum = 0;
  for (const r of results) {
    const rw = r?.meta?.rows_written;
    if (typeof rw !== 'number' || !Number.isFinite(rw) || rw < 0) {
      return { value: fallbackWrites, exact: false };
    }
    sum += Math.trunc(rw);
  }
  return { value: sum, exact: true };
}

/**
 * Reads the combined UTC-day write-budget snapshot from mlab_daily_write_ledger
 * and hist_daily_usage (read-only). Fails closed when HISTORY_DAILY_WRITE_CAP
 * is unset or invalid. Never hardcodes Cloudflare's account-wide write quota.
 */
export async function checkModelLabWriteBudget(
  historyDb: WorkerD1Database,
  env: WorkerEnv,
  estimatedPayloadWrites: number,
  options: { nowMs?: number; dailyWriteCap?: number } = {}
): Promise<ModelLabWriteBudgetCheck> {
  const nowMs = options.nowMs ?? Date.now();
  const { dayUtc } = utcDayBoundsMs(nowMs);
  const safePayloadWrites = Math.max(1, Math.trunc(estimatedPayloadWrites));
  const totalReserved = safePayloadWrites + MLAB_LEDGER_OVERHEAD_WRITES;
  const dailyWriteCap = parseConfiguredDailyWriteCap(env, options.dailyWriteCap);

  if (dailyWriteCap === null) {
    return {
      allowed: false,
      configured: false,
      reason: 'unconfigured',
      dayUtc,
      dailyWriteCap: null,
      collectorUsedToday: 0,
      collectorReservedToday: 0,
      mlabEstimatedUsedToday: 0,
      mlabActualUsedToday: 0,
      usedToday: 0,
      remainingBudget: null,
      estimatedWrites: safePayloadWrites,
      ledgerOverheadWrites: MLAB_LEDGER_OVERHEAD_WRITES,
      reservedTotalWrites: totalReserved,
    };
  }

  const usageRow = await historyDb
    .prepare('SELECT rows_written_actual FROM hist_daily_usage WHERE day_utc = ?1')
    .bind(dayUtc)
    .first<{ rows_written_actual?: unknown }>();
  const histCollectorActual = toSafeInt(usageRow?.rows_written_actual);

  const ledgerRow = await historyDb
    .prepare(
      `SELECT mlab_rows_reserved, mlab_rows_actual,
              collector_rows_reserved, collector_rows_actual
       FROM mlab_daily_write_ledger
       WHERE day_utc = ?1`
    )
    .bind(dayUtc)
    .first<{
      mlab_rows_reserved?: unknown;
      mlab_rows_actual?: unknown;
      collector_rows_reserved?: unknown;
      collector_rows_actual?: unknown;
    }>();

  const mlabReserved = toSafeInt(ledgerRow?.mlab_rows_reserved);
  const mlabActual = toSafeInt(ledgerRow?.mlab_rows_actual);
  const collectorReserved = toSafeInt(ledgerRow?.collector_rows_reserved);
  const collectorUsedToday = Math.max(histCollectorActual, toSafeInt(ledgerRow?.collector_rows_actual));

  const usedToday = mlabReserved + collectorReserved + collectorUsedToday;
  const remainingBudget = Math.max(0, dailyWriteCap - usedToday);
  const allowed = usedToday + totalReserved <= dailyWriteCap;

  return {
    allowed,
    configured: true,
    reason: allowed ? undefined : 'exceeded',
    dayUtc,
    dailyWriteCap,
    collectorUsedToday,
    collectorReservedToday: collectorReserved,
    mlabEstimatedUsedToday: mlabReserved,
    mlabActualUsedToday: mlabActual,
    usedToday,
    remainingBudget,
    estimatedWrites: safePayloadWrites,
    ledgerOverheadWrites: MLAB_LEDGER_OVERHEAD_WRITES,
    reservedTotalWrites: totalReserved,
  };
}

/**
 * Atomically reserves budget in mlab_daily_write_ledger inside a single D1 batch
 * transaction so concurrent POST/PATCH requests cannot both consume the same
 * remaining cap. Includes ledger write overhead in the reserved total.
 */
export async function reserveModelLabWriteBudget(
  historyDb: WorkerD1Database,
  env: WorkerEnv,
  estimatedPayloadWrites: number,
  options: { nowMs?: number; dailyWriteCap?: number } = {}
): Promise<
  | { ok: true; reservation: ModelLabWriteReservation }
  | { ok: false; status: 429 | 503; code: 'write_budget_unconfigured' | 'write_budget_exceeded'; budget: ModelLabWriteBudgetCheck }
> {
  const nowMs = options.nowMs ?? Date.now();
  const { dayUtc } = utcDayBoundsMs(nowMs);
  const safePayloadWrites = Math.max(1, Math.trunc(estimatedPayloadWrites));
  const totalReserved = safePayloadWrites + MLAB_LEDGER_OVERHEAD_WRITES;
  const dailyWriteCap = parseConfiguredDailyWriteCap(env, options.dailyWriteCap);

  if (dailyWriteCap === null) {
    const budget = await checkModelLabWriteBudget(historyDb, env, safePayloadWrites, {
      nowMs,
      dailyWriteCap: options.dailyWriteCap,
    });
    return {
      ok: false,
      status: 503,
      code: 'write_budget_unconfigured',
      budget,
    };
  }

  // Fast pre-check avoids even initializing a day row when budget is obviously exhausted.
  const preCheck = await checkModelLabWriteBudget(historyDb, env, safePayloadWrites, {
    nowMs,
    dailyWriteCap,
  });
  if (!preCheck.allowed) {
    return {
      ok: false,
      status: 429,
      code: 'write_budget_exceeded',
      budget: preCheck,
    };
  }

  // Authoritative atomic reservation: SQLite serializes these batch statements so
  // two concurrent requests cannot both satisfy the WHERE <= cap predicate.
  const batchRes = await historyDb.batch([
    historyDb
      .prepare(
        `INSERT OR IGNORE INTO mlab_daily_write_ledger (
          day_utc, mlab_rows_reserved, mlab_rows_actual,
          collector_rows_reserved, collector_rows_actual,
          total_rows_committed, updated_at
        ) VALUES (?1, 0, 0, 0, 0, 0, ?2)`
      )
      .bind(dayUtc, nowMs),
    historyDb
      .prepare(
        `UPDATE mlab_daily_write_ledger
         SET mlab_rows_reserved = mlab_rows_reserved + ?2,
             collector_rows_actual = MAX(
               collector_rows_actual,
               COALESCE((SELECT rows_written_actual FROM hist_daily_usage WHERE day_utc = ?1), 0)
             ),
             total_rows_committed = (
               mlab_rows_reserved + ?2
               + MAX(
                   collector_rows_actual,
                   COALESCE((SELECT rows_written_actual FROM hist_daily_usage WHERE day_utc = ?1), 0)
                 )
               + collector_rows_reserved
             ),
             updated_at = ?3
         WHERE day_utc = ?1
           AND (
             mlab_rows_reserved + ?2
             + MAX(
                 collector_rows_actual,
                 COALESCE((SELECT rows_written_actual FROM hist_daily_usage WHERE day_utc = ?1), 0)
               )
             + collector_rows_reserved
           ) <= ?4`
      )
      .bind(dayUtc, totalReserved, nowMs, dailyWriteCap),
  ]);

  const changes = batchRes?.[1]?.meta?.changes ?? 0;
  if (changes !== 1) {
    const afterBudget = await checkModelLabWriteBudget(historyDb, env, safePayloadWrites, {
      nowMs,
      dailyWriteCap,
    });
    return {
      ok: false,
      status: 429,
      code: 'write_budget_exceeded',
      budget: {
        ...afterBudget,
        allowed: false,
        reason: 'exceeded',
      },
    };
  }

  return {
    ok: true,
    reservation: {
      dayUtc,
      dailyWriteCap,
      payloadWritesReserved: safePayloadWrites,
      ledgerOverheadWrites: MLAB_LEDGER_OVERHEAD_WRITES,
      totalReserved,
      budgetBefore: preCheck,
    },
  };
}

/**
 * Reconciles a reservation strictly on its original UTC day using a delta update
 * (safe under concurrency and UTC midnight rollover).
 * - On confirmed commit: adjusts reserved by (actualTotal - totalReserved) and records actualTotal.
 * - On confirmed rollback: releases payloadWritesReserved while retaining ledgerOverheadWrites.
 * - On ambiguous failure: callers MUST NOT invoke release (full reservation stays held).
 */
export async function reconcileModelLabWriteBudget(
  historyDb: WorkerD1Database,
  reservation: ModelLabWriteReservation,
  outcome:
    | { kind: 'committed'; actualPayloadWrites: number }
    | { kind: 'rolled_back' },
  nowMs: number
): Promise<void> {
  const actualTotal =
    outcome.kind === 'committed'
      ? Math.max(0, Math.trunc(outcome.actualPayloadWrites)) + reservation.ledgerOverheadWrites
      : reservation.ledgerOverheadWrites;
  const reservedDelta = actualTotal - reservation.totalReserved;

  await historyDb
    .prepare(
      `UPDATE mlab_daily_write_ledger
       SET mlab_rows_reserved = MAX(0, mlab_rows_reserved + ?2),
           mlab_rows_actual = mlab_rows_actual + ?3,
           total_rows_committed = MAX(
             0,
             MAX(0, mlab_rows_reserved + ?2) + collector_rows_actual + collector_rows_reserved
           ),
           updated_at = ?4
       WHERE day_utc = ?1`
    )
    .bind(reservation.dayUtc, reservedDelta, actualTotal, nowMs)
    .run();
}

export function computeExperimentRequestHash(input: {
  experimentName: string;
  candidateModelVersionId: string;
  candidateConfigHash: string;
  baselineModelVersionId: string;
  baselineConfigHash: string;
  baselineExperimentId: string | null;
  seasonYears: readonly number[];
  seasonTypes: readonly number[];
  minPriorGames: number;
  minPriorGamesScope: 'season' | 'overall';
  smallSampleThreshold: number | undefined;
  groupSmallSampleThreshold: number | undefined;
  meaningfulMaeDiffThreshold: number | undefined;
  hypothesis: string;
  changesSummary: string;
  resultsObservations: string;
  decisionNotes: string;
}): string {
  const canonical = canonicalizeJson({
    experimentName: input.experimentName,
    candidateModelVersionId: input.candidateModelVersionId,
    candidateConfigHash: input.candidateConfigHash,
    baselineModelVersionId: input.baselineModelVersionId,
    baselineConfigHash: input.baselineConfigHash,
    baselineExperimentId: input.baselineExperimentId ?? null,
    seasonYears: [...input.seasonYears].sort((a, b) => a - b),
    seasonTypes: [...input.seasonTypes].sort((a, b) => a - b),
    minPriorGames: input.minPriorGames,
    minPriorGamesScope: input.minPriorGamesScope,
    smallSampleThreshold: input.smallSampleThreshold ?? null,
    groupSmallSampleThreshold: input.groupSmallSampleThreshold ?? null,
    meaningfulMaeDiffThreshold: input.meaningfulMaeDiffThreshold ?? null,
    hypothesis: input.hypothesis,
    changesSummary: input.changesSummary,
    resultsObservations: input.resultsObservations,
    decisionNotes: input.decisionNotes,
  });
  return `sha256:${sha256Hex(canonical)}`;
}

export function computeExperimentDedupeSignature(input: {
  candidateModelVersionId: string;
  datasetFingerprint: string;
  seasonYears: readonly number[];
  seasonTypes: readonly number[];
  minPriorGames: number;
  minPriorGamesScope: 'season' | 'overall';
  baselineConfigHash: string;
  baselineExperimentId: string | null;
  experimentName: string;
  smallSampleThreshold: number | undefined;
  groupSmallSampleThreshold: number | undefined;
  meaningfulMaeDiffThreshold: number | undefined;
}): string {
  const canonical = canonicalizeJson({
    candidateModelVersionId: input.candidateModelVersionId,
    datasetFingerprint: input.datasetFingerprint,
    seasonYears: [...input.seasonYears].sort((a, b) => a - b),
    seasonTypes: [...input.seasonTypes].sort((a, b) => a - b),
    minPriorGames: input.minPriorGames,
    minPriorGamesScope: input.minPriorGamesScope,
    baselineConfigHash: input.baselineConfigHash,
    baselineExperimentId: input.baselineExperimentId ?? null,
    experimentName: input.experimentName,
    smallSampleThreshold: input.smallSampleThreshold ?? null,
    groupSmallSampleThreshold: input.groupSmallSampleThreshold ?? null,
    meaningfulMaeDiffThreshold: input.meaningfulMaeDiffThreshold ?? null,
  });
  return `sha256:${sha256Hex(canonical)}`;
}

function legacyIdempotencyMatches(
  existing: Record<string, unknown>,
  input: {
    candidateModelVersionId: string;
    baselineModelVersionId: string;
    baselineConfigHash: string;
    baselineExperimentId: string | null;
    seasonYearsJson: string;
    seasonTypesJson: string;
    minPriorGames: number;
    minPriorGamesScope: 'season' | 'overall';
    experimentName: string;
    hypothesis: string;
    changesSummary: string;
    resultsObservations: string;
    decisionNotes: string;
  }
): boolean {
  return (
    String(existing.model_version_id ?? '') === input.candidateModelVersionId &&
    (existing.baseline_model_version_id ?? null) === input.baselineModelVersionId &&
    (existing.baseline_config_hash ?? null) === input.baselineConfigHash &&
    (existing.baseline_experiment_id ?? null) === input.baselineExperimentId &&
    String(existing.season_years_json ?? '') === input.seasonYearsJson &&
    String(existing.season_types_json ?? '') === input.seasonTypesJson &&
    Number(existing.min_prior_games) === input.minPriorGames &&
    String(existing.min_prior_games_scope ?? 'season') === input.minPriorGamesScope &&
    String(existing.experiment_name ?? '') === input.experimentName &&
    String(existing.hypothesis ?? '') === input.hypothesis &&
    String(existing.changes_summary ?? '') === input.changesSummary &&
    String(existing.results_observations ?? '') === input.resultsObservations &&
    String(existing.decision_notes ?? '') === input.decisionNotes
  );
}

function modelVersionIdFor(modelId: string, configHash: string): string {
  const shortHash = sha256Hex(`${modelId}|${configHash}`).slice(0, 24);
  return `mv_${shortHash}`;
}

function safeParseJsonObject(raw: unknown): Record<string, unknown> {
  if (typeof raw !== 'string' || !raw.trim()) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function safeParseJsonArray(raw: unknown): number[] {
  if (typeof raw !== 'string' || !raw.trim()) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed)
      ? parsed.filter((v): v is number => typeof v === 'number' && Number.isInteger(v))
      : [];
  } catch {
    return [];
  }
}

function formatModelVersionRow(row: Record<string, unknown>) {
  return {
    modelVersionId: String(row.model_version_id ?? ''),
    modelId: String(row.model_id ?? ''),
    modelName: String(row.model_name ?? ''),
    version: String(row.version ?? ''),
    config: safeParseJsonObject(row.config_json),
    configHash: String(row.config_hash ?? ''),
    description: String(row.description ?? ''),
    isBenchmark: Number(row.is_benchmark) === 1,
    createdAt: Number(row.created_at ?? 0),
    source: 'registered' as const,
  };
}

function formatExperimentRow(row: Record<string, unknown>) {
  return {
    experimentId: String(row.experiment_id ?? ''),
    experimentName: String(row.experiment_name ?? ''),
    status: String(row.status ?? ''),
    hypothesis: String(row.hypothesis ?? ''),
    changesSummary: String(row.changes_summary ?? ''),
    resultsObservations: String(row.results_observations ?? ''),
    decisionNotes: String(row.decision_notes ?? ''),
    modelVersionId: String(row.model_version_id ?? ''),
    isBenchmarkModel: Number(row.is_benchmark_model) === 1,
    baselineModelVersionId:
      typeof row.baseline_model_version_id === 'string' ? row.baseline_model_version_id : null,
    baselineModelId:
      typeof row.baseline_model_id === 'string' ? row.baseline_model_id : null,
    baselineModelVersion:
      typeof row.baseline_model_version === 'string' ? row.baseline_model_version : null,
    baselineConfigHash:
      typeof row.baseline_config_hash === 'string' ? row.baseline_config_hash : null,
    baselineExperimentId:
      typeof row.baseline_experiment_id === 'string' ? row.baseline_experiment_id : null,
    evaluationEngineVersion: String(row.evaluation_engine_version ?? ''),
    eligibilityRulesVersion: String(row.eligibility_rules_version ?? ''),
    scope: {
      seasonYears: safeParseJsonArray(row.season_years_json),
      seasonTypes: safeParseJsonArray(row.season_types_json),
      includesNullSeasonType: Number(row.includes_null_season_type) === 1,
      minPriorGames: Number(row.min_prior_games ?? 0),
      minPriorGamesScope: String(row.min_prior_games_scope ?? 'season'),
    },
    datasetFingerprint: String(row.dataset_fingerprint ?? ''),
    datasetRowCount: Number(row.dataset_row_count ?? 0),
    counts: {
      retrievedRecords: Number(row.retrieved_records ?? 0),
      eligibleRecords: Number(row.eligible_records ?? 0),
      excludedRecords: Number(row.excluded_records ?? 0),
      exclusionCounts: safeParseJsonObject(row.exclusion_counts_json),
      commonTargetGamesCount: Number(row.common_target_games_count ?? 0),
      totalPredictionCount: Number(row.total_prediction_count ?? 0),
      targetGamesCount: Number(row.target_games_count ?? 0),
      playerCount: Number(row.player_count ?? 0),
    },
    metrics: {
      mae: typeof row.mae === 'number' ? row.mae : null,
      meanBias: typeof row.mean_bias === 'number' ? row.mean_bias : null,
      within3Pct: typeof row.within_3_pct === 'number' ? row.within_3_pct : null,
      within5Pct: typeof row.within_5_pct === 'number' ? row.within_5_pct : null,
      within10Pct: typeof row.within_10_pct === 'number' ? row.within_10_pct : null,
    },
    baselineDelta: {
      maeDelta:
        typeof row.mae_delta_vs_baseline === 'number' ? row.mae_delta_vs_baseline : null,
      meanBiasDelta:
        typeof row.mean_bias_delta_vs_baseline === 'number'
          ? row.mean_bias_delta_vs_baseline
          : null,
      within3PctDelta:
        typeof row.within_3_delta_vs_baseline === 'number'
          ? row.within_3_delta_vs_baseline
          : null,
      within5PctDelta:
        typeof row.within_5_delta_vs_baseline === 'number'
          ? row.within_5_delta_vs_baseline
          : null,
      within10PctDelta:
        typeof row.within_10_delta_vs_baseline === 'number'
          ? row.within_10_delta_vs_baseline
          : null,
    },
    bandReconciliation: {
      predictedBandTotal: Number(row.predicted_band_total ?? 0),
      actualBandTotal: Number(row.actual_band_total ?? 0),
      predictedBandsReconcile: Number(row.predicted_bands_reconcile) === 1,
      actualBandsReconcile: Number(row.actual_bands_reconcile) === 1,
    },
    smallSampleFlag: Number(row.small_sample_flag) === 1,
    meaningfulDiffFlag: Number(row.meaningful_diff_flag) === 1,
    interpretationNote: String(row.interpretation_note ?? ''),
    createdAt: Number(row.created_at ?? 0),
    updatedAt: Number(row.updated_at ?? 0),
    completedAt: typeof row.completed_at === 'number' ? row.completed_at : null,
    revision: typeof row.revision === 'number' && Number.isInteger(row.revision) ? row.revision : 1,
    requestHash: typeof row.request_hash === 'string' ? row.request_hash : null,
    createdByRole: String(row.created_by_role ?? 'admin'),
  };
}

function formatBreakdownRow(row: Record<string, unknown>) {
  return {
    breakdownType: String(row.breakdown_type ?? ''),
    seasonType: Number(row.season_type ?? 0),
    bucketKey: String(row.bucket_key ?? ''),
    bucketLabel: String(row.bucket_label ?? ''),
    predictionCount: Number(row.prediction_count ?? 0),
    mae: typeof row.mae === 'number' ? row.mae : null,
    meanBias: typeof row.mean_bias === 'number' ? row.mean_bias : null,
    within3Pct: typeof row.within_3_pct === 'number' ? row.within_3_pct : null,
    within5Pct: typeof row.within_5_pct === 'number' ? row.within_5_pct : null,
    within10Pct: typeof row.within_10_pct === 'number' ? row.within_10_pct : null,
    smallSample: Number(row.small_sample) === 1,
  };
}

function buildModelInstance(
  modelId: string,
  weightedConfig?: Partial<WeightedAverageConfig>,
  options?: { version?: string; name?: string }
): PointsPredictionModel | null {
  if (modelId === 'season_average') {
    return createSeasonAverageModel();
  }
  if (modelId === 'weighted_average') {
    return createWeightedAverageModel(weightedConfig, options);
  }
  if (modelId === 'claude_experimental') {
    return createClaudeExperimentalModel();
  }
  return null;
}

function extractWeightedConfigFromStoredJson(
  config: Record<string, unknown>
): Partial<WeightedAverageConfig> | null {
  const std = config.seasonToDate;
  const l5 = config.last5;
  const l10 = config.last10;
  const l20 = config.last20;
  if (
    typeof std === 'number' &&
    typeof l5 === 'number' &&
    typeof l10 === 'number' &&
    typeof l20 === 'number'
  ) {
    const resolved: WeightedAverageConfig = {
      seasonToDate: std,
      last5: l5,
      last10: l10,
      last20: l20,
    };
    validateWeightedAverageConfig(resolved);
    return resolved;
  }
  return null;
}

async function readBoundedJsonBody(
  request: Request
): Promise<{ ok: true; data: Record<string, unknown> } | { ok: false; response: Response }> {
  const contentType = request.headers.get('Content-Type') || '';
  if (!contentType.toLowerCase().includes('application/json')) {
    return {
      ok: false,
      response: modelLabJsonResponse(
        { error: 'Content-Type must be application/json.', code: 'invalid_content_type' },
        415
      ),
    };
  }
  const rawLen = request.headers.get('Content-Length');
  if (rawLen && /^\d+$/.test(rawLen) && Number(rawLen) > MLAB_MAX_REQUEST_BODY_BYTES) {
    return {
      ok: false,
      response: modelLabJsonResponse(
        { error: 'Request body exceeds maximum allowed size.', code: 'payload_too_large' },
        413
      ),
    };
  }
  let rawText: string;
  try {
    rawText = await request.text();
  } catch {
    return {
      ok: false,
      response: modelLabJsonResponse(
        { error: 'Could not read request body.', code: 'invalid_body' },
        400
      ),
    };
  }
  if (new TextEncoder().encode(rawText).byteLength > MLAB_MAX_REQUEST_BODY_BYTES) {
    return {
      ok: false,
      response: modelLabJsonResponse(
        { error: 'Request body exceeds maximum allowed size.', code: 'payload_too_large' },
        413
      ),
    };
  }
  try {
    const parsed: unknown = JSON.parse(rawText);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return {
        ok: false,
        response: modelLabJsonResponse(
          { error: 'Request body must be a JSON object.', code: 'invalid_body' },
          400
        ),
      };
    }
    return { ok: true, data: parsed as Record<string, unknown> };
  } catch {
    return {
      ok: false,
      response: modelLabJsonResponse(
        { error: 'Request body is not valid JSON.', code: 'invalid_json' },
        400
      ),
    };
  }
}

function parseWeightedConfigInput(
  raw: unknown
): { ok: true; value: Partial<WeightedAverageConfig> | undefined } | { ok: false; error: string } {
  if (raw === undefined || raw === null) {
    return { ok: true, value: undefined };
  }
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, error: 'weightedAverageConfig must be a JSON object.' };
  }
  const obj = raw as Record<string, unknown>;
  const allowed = new Set(['seasonToDate', 'last5', 'last10', 'last20']);
  for (const k of Object.keys(obj)) {
    if (!allowed.has(k)) {
      return { ok: false, error: `Unexpected weightedAverageConfig key "${k}".` };
    }
  }
  const std = obj.seasonToDate;
  const l5 = obj.last5;
  const l10 = obj.last10;
  const l20 = obj.last20;
  if (
    typeof std !== 'number' ||
    typeof l5 !== 'number' ||
    typeof l10 !== 'number' ||
    typeof l20 !== 'number'
  ) {
    return {
      ok: false,
      error: 'weightedAverageConfig requires finite numeric seasonToDate, last5, last10, and last20.',
    };
  }
  try {
    validateWeightedAverageConfig({ seasonToDate: std, last5: l5, last10: l10, last20: l20 });
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : 'Invalid weightedAverageConfig.' };
  }
  return { ok: true, value: { seasonToDate: std, last5: l5, last10: l10, last20: l20 } };
}

function parseSeasonYearsArray(raw: unknown): number[] | null {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > 20) return null;
  const years = new Set<number>();
  for (const item of raw) {
    if (typeof item !== 'number' || !Number.isInteger(item) || item < 2000 || item > 2100) {
      return null;
    }
    years.add(item);
  }
  return Array.from(years).sort((a, b) => a - b);
}

function parseSeasonTypesArray(raw: unknown): HistorySeasonType[] | null {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > 3) return null;
  const types = new Set<HistorySeasonType>();
  for (const item of raw) {
    if (item !== 2 && item !== 3 && item !== 5) return null;
    types.add(item);
  }
  return Array.from(types).sort((a, b) => a - b);
}

function pickStringField(
  obj: Record<string, unknown>,
  camel: string,
  snake: string
): unknown {
  if (camel in obj) return obj[camel];
  if (snake in obj) return obj[snake];
  return undefined;
}

function validateOptionalText(
  raw: unknown,
  maxLen: number,
  fieldName: string
): { ok: true; value: string } | { ok: false; error: string } {
  if (raw === undefined || raw === null) return { ok: true, value: '' };
  if (typeof raw !== 'string') {
    return { ok: false, error: `${fieldName} must be a string.` };
  }
  const trimmed = raw.trim();
  if (trimmed.length > maxLen) {
    return { ok: false, error: `${fieldName} exceeds maximum length of ${maxLen} characters.` };
  }
  return { ok: true, value: trimmed };
}

function requireAdmin(auth: ModelLabAuthIdentity, env: WorkerEnv): Response | null {
  if (!auth.emailVerified || !isAdminEmail(auth.email, env.ADMIN_EMAILS, auth.emailVerified)) {
    return modelLabJsonResponse(
      {
        error: 'Admin authorization required for experiment write operations.',
        code: 'admin_required',
      },
      403
    );
  }
  return null;
}

async function fetchHistoricalRowsForYears(
  historyDb: WorkerD1Database,
  years: readonly number[],
  seasonType: HistorySeasonType | null,
  playerId: string | null,
  options: { pageSize: number; maxRecords: number; maxPages: number }
): Promise<{
  records: HistoricalPlayerGameInput[];
  matchingRecords: number;
  retrievedRecords: number;
  pagesFetched: number;
  unclassifiedSeasonTypeRows: number;
}> {
  const combinedRecords: HistoricalPlayerGameInput[] = [];
  let totalMatching = 0;
  let totalPages = 0;
  let totalUnclassified = 0;

  for (const year of years) {
    const remainingBudget = options.maxRecords - combinedRecords.length;
    if (remainingBudget <= 0) {
      throw new ModelLabDataLimitError(
        `Combined dataset exceeds the safe processing limit of ${options.maxRecords} records. Narrow seasonYears.`,
        'dataset_limit_exceeded',
        {
          matchingRecords: totalMatching,
          retrievedRecords: combinedRecords.length,
          maxRecords: options.maxRecords,
        }
      );
    }
    const fetched = await fetchHistoricalPlayerGamesReadOnly(historyDb, {
      seasonYear: year,
      seasonType,
      playerId,
      pageSize: options.pageSize,
      maxRecords: remainingBudget,
      maxPages: Math.max(1, options.maxPages - totalPages),
    });
    totalMatching += fetched.matchingRecords;
    totalPages += fetched.pagesFetched;
    totalUnclassified += fetched.unclassifiedSeasonTypeRows;
    for (const r of fetched.records) combinedRecords.push(r);
  }

  return {
    records: combinedRecords,
    matchingRecords: totalMatching,
    retrievedRecords: combinedRecords.length,
    pagesFetched: totalPages,
    unclassifiedSeasonTypeRows: totalUnclassified,
  };
}

// ============================================================================
// Route Handlers
// ============================================================================

async function handleGetModels(historyDb: WorkerD1Database): Promise<Response> {
  const defaults = createDefaultModels().map((m) => ({
    modelVersionId: modelVersionIdFor(m.id, m.configHash ?? computeModelConfigHash(m)),
    modelId: m.id,
    modelName: m.name,
    version: m.version,
    config: m.config ?? {},
    configHash: m.configHash ?? computeModelConfigHash(m),
    description: m.description,
    isBenchmark: m.id === BENCHMARK_MODEL_ID,
    createdAt: null as number | null,
    source: 'builtin' as const,
  }));

  const res = await historyDb
    .prepare(
      `SELECT model_version_id, model_id, model_name, version, config_json,
              config_hash, description, is_benchmark, created_at
       FROM mlab_model_versions
       ORDER BY created_at DESC, model_id ASC`
    )
    .all<Record<string, unknown>>();

  const registered = (Array.isArray(res?.results) ? res.results : []).map(formatModelVersionRow);

  return modelLabJsonResponse({
    engineVersion: EVALUATION_ENGINE_VERSION,
    eligibilityRulesVersion: ELIGIBILITY_RULES_VERSION,
    benchmarkModelId: BENCHMARK_MODEL_ID,
    builtInModels: defaults,
    registeredModels: registered,
  });
}

async function handleListExperiments(
  url: URL,
  historyDb: WorkerD1Database
): Promise<Response> {
  const statusParam = url.searchParams.get('status');
  const status = statusParam && statusParam !== 'all' ? statusParam.trim() : null;
  if (status !== null && !VALID_EXPERIMENT_STATUSES.has(status)) {
    return modelLabJsonResponse(
      { error: 'Invalid status filter.', code: 'invalid_query' },
      400
    );
  }

  const modelVersionIdParam = url.searchParams.get('modelVersionId');
  const modelVersionId =
    modelVersionIdParam && modelVersionIdParam.trim() ? modelVersionIdParam.trim() : null;
  if (modelVersionId !== null && !MLAB_ID_RE.test(modelVersionId)) {
    return modelLabJsonResponse(
      { error: 'Invalid modelVersionId filter.', code: 'invalid_query' },
      400
    );
  }

  const page = parseBoundedIntParam(url.searchParams.get('page'), 1, 1, 10_000);
  const pageSize = parseBoundedIntParam(
    url.searchParams.get('pageSize'),
    MLAB_DEFAULT_EXPERIMENTS_PAGE_SIZE,
    1,
    MLAB_MAX_EXPERIMENTS_PAGE_SIZE
  );
  if (page === null || pageSize === null) {
    return modelLabJsonResponse(
      {
        error: `Invalid pagination parameters. Allowed: page (1-10000), pageSize (1-${MLAB_MAX_EXPERIMENTS_PAGE_SIZE}).`,
        code: 'invalid_query',
      },
      400
    );
  }

  const offset = (page - 1) * pageSize;
  const countRow = await historyDb
    .prepare(
      `SELECT COUNT(*) AS total_rows
       FROM mlab_experiments
       WHERE (?1 IS NULL OR status = ?1)
         AND (?2 IS NULL OR model_version_id = ?2)`
    )
    .bind(status, modelVersionId)
    .first<{ total_rows?: unknown }>();
  const totalMatching = toSafeInt(countRow?.total_rows);

  const listRes = await historyDb
    .prepare(
      `SELECT *
       FROM mlab_experiments
       WHERE (?1 IS NULL OR status = ?1)
         AND (?2 IS NULL OR model_version_id = ?2)
       ORDER BY created_at DESC, experiment_id ASC
       LIMIT ?3 OFFSET ?4`
    )
    .bind(status, modelVersionId, pageSize, offset)
    .all<Record<string, unknown>>();

  const items = (Array.isArray(listRes?.results) ? listRes.results : []).map(formatExperimentRow);
  const totalPages = totalMatching === 0 ? 0 : Math.ceil(totalMatching / pageSize);

  return modelLabJsonResponse({
    pagination: {
      page,
      pageSize,
      totalMatching,
      totalPages,
      hasMore: page < totalPages,
    },
    items,
  });
}

async function handleGetExperimentById(
  experimentId: string,
  historyDb: WorkerD1Database
): Promise<Response> {
  if (!MLAB_ID_RE.test(experimentId)) {
    return modelLabJsonResponse(
      { error: 'Invalid experiment ID.', code: 'invalid_experiment_id' },
      400
    );
  }

  const row = await historyDb
    .prepare('SELECT * FROM mlab_experiments WHERE experiment_id = ?1')
    .bind(experimentId)
    .first<Record<string, unknown>>();

  if (!row) {
    return modelLabJsonResponse(
      { error: 'Experiment not found.', code: 'not_found' },
      404
    );
  }

  const modelVersionRow = await historyDb
    .prepare('SELECT * FROM mlab_model_versions WHERE model_version_id = ?1')
    .bind(String(row.model_version_id ?? ''))
    .first<Record<string, unknown>>();

  const breakdownRes = await historyDb
    .prepare(
      `SELECT breakdown_type, season_type, bucket_key, bucket_label,
              prediction_count, mae, mean_bias, within_3_pct, within_5_pct,
              within_10_pct, small_sample
       FROM mlab_experiment_breakdowns
       WHERE experiment_id = ?1
       ORDER BY breakdown_type ASC, season_type ASC, bucket_key ASC`
    )
    .bind(experimentId)
    .all<Record<string, unknown>>();

  const breakdowns = (Array.isArray(breakdownRes?.results) ? breakdownRes.results : []).map(
    formatBreakdownRow
  );

  return modelLabJsonResponse({
    experiment: formatExperimentRow(row),
    modelVersion: modelVersionRow ? formatModelVersionRow(modelVersionRow) : null,
    breakdowns: {
      bySeason: breakdowns.filter((b) => b.breakdownType === 'season'),
      bySeasonType: breakdowns.filter((b) => b.breakdownType === 'season_type'),
      byPredictedPointsBand: breakdowns.filter((b) => b.breakdownType === 'predicted_band'),
      byActualPointsBand: breakdowns.filter((b) => b.breakdownType === 'actual_band'),
    },
  });
}

async function handleCreateExperiment(
  request: Request,
  env: WorkerEnv,
  historyDb: WorkerD1Database,
  auth: ModelLabAuthIdentity,
  deps?: ModelLabExperimentsHandlerDeps
): Promise<Response> {
  const denied = requireAdmin(auth, env);
  if (denied) return denied;

  const parsed = await readBoundedJsonBody(request);
  if (!parsed.ok) return parsed.response;
  const body = parsed.data;

  // Explicitly reject any spoofed client-submitted metrics/fingerprints/versions and unknown keys.
  const spoofedKeys = Object.keys(body).filter((k) => FORBIDDEN_CLIENT_METRIC_KEYS.has(k));
  if (spoofedKeys.length > 0) {
    return modelLabJsonResponse(
      {
        error: `Client-submitted evaluation metrics or reproducibility fields are not permitted (${spoofedKeys.join(', ')}). All metrics are computed server-side from HISTORY_DB.`,
        code: 'forbidden_metric_fields',
      },
      400
    );
  }
  const unknownKeys = Object.keys(body).filter((k) => !ALLOWED_POST_KEYS.has(k));
  if (unknownKeys.length > 0) {
    return modelLabJsonResponse(
      {
        error: `Unexpected request field(s): ${unknownKeys.join(', ')}.`,
        code: 'invalid_request',
      },
      400
    );
  }

  // Validate required experimentName
  const rawName = pickStringField(body, 'experimentName', 'experiment_name');
  if (typeof rawName !== 'string' || !rawName.trim() || rawName.trim().length > MLAB_MAX_EXPERIMENT_NAME_LEN) {
    return modelLabJsonResponse(
      {
        error: `experimentName is required (1-${MLAB_MAX_EXPERIMENT_NAME_LEN} characters).`,
        code: 'invalid_request',
      },
      400
    );
  }
  const experimentName = rawName.trim();

  // Validate optional lifecycle notes
  const hypothesis = validateOptionalText(body.hypothesis, MLAB_MAX_NOTE_LEN, 'hypothesis');
  const changesSummary = validateOptionalText(
    pickStringField(body, 'changesSummary', 'changes_summary'),
    MLAB_MAX_NOTE_LEN,
    'changesSummary'
  );
  const resultsObservations = validateOptionalText(
    pickStringField(body, 'resultsObservations', 'results_observations'),
    MLAB_MAX_NOTE_LEN,
    'resultsObservations'
  );
  const decisionNotes = validateOptionalText(
    pickStringField(body, 'decisionNotes', 'decision_notes'),
    MLAB_MAX_NOTE_LEN,
    'decisionNotes'
  );
  if (!hypothesis.ok) return modelLabJsonResponse({ error: hypothesis.error, code: 'invalid_request' }, 400);
  if (!changesSummary.ok) return modelLabJsonResponse({ error: changesSummary.error, code: 'invalid_request' }, 400);
  if (!resultsObservations.ok) return modelLabJsonResponse({ error: resultsObservations.error, code: 'invalid_request' }, 400);
  if (!decisionNotes.ok) return modelLabJsonResponse({ error: decisionNotes.error, code: 'invalid_request' }, 400);

  // Validate optional idempotency key (header takes precedence over body)
  const headerIdem = request.headers.get('Idempotency-Key')?.trim() || '';
  const bodyIdemRaw = pickStringField(body, 'idempotencyKey', 'idempotency_key');
  const bodyIdem = typeof bodyIdemRaw === 'string' ? bodyIdemRaw.trim() : '';
  if (bodyIdemRaw !== undefined && bodyIdemRaw !== null && typeof bodyIdemRaw !== 'string') {
    return modelLabJsonResponse({ error: 'idempotencyKey must be a string.', code: 'invalid_request' }, 400);
  }
  const idempotencyKey = headerIdem || bodyIdem || null;
  if (idempotencyKey !== null && !MLAB_IDEMPOTENCY_KEY_RE.test(idempotencyKey)) {
    return modelLabJsonResponse(
      { error: 'idempotencyKey must be 8-128 alphanumeric, underscore, hyphen, or colon characters.', code: 'invalid_request' },
      400
    );
  }

  // Validate seasonYears & seasonTypes (single season type required to prevent cross-type mixing)
  const seasonYears = parseSeasonYearsArray(pickStringField(body, 'seasonYears', 'season_years'));
  const seasonTypes = parseSeasonTypesArray(pickStringField(body, 'seasonTypes', 'season_types'));
  if (!seasonYears) {
    return modelLabJsonResponse(
      { error: 'seasonYears must be a non-empty array of integers between 2000 and 2100.', code: 'invalid_request' },
      400
    );
  }
  if (!seasonTypes) {
    return modelLabJsonResponse(
      { error: 'seasonTypes must be a non-empty array containing valid values (2, 3, or 5).', code: 'invalid_request' },
      400
    );
  }
  if (seasonTypes.length > 1) {
    return modelLabJsonResponse(
      {
        error:
          'Regular Season (2), Playoffs (3), and Play-In (5) must be evaluated as separate experiments. Supply exactly one value in seasonTypes.',
        code: 'cross_season_type_not_allowed',
      },
      400
    );
  }
  const selectedSeasonType: HistorySeasonType = seasonTypes[0];

  // Validate evaluation parameters
  const rawMinPrior = pickStringField(body, 'minPriorGames', 'min_prior_games');
  const minPriorGames = rawMinPrior === undefined ? DEFAULT_MIN_PRIOR_GAMES : rawMinPrior;
  if (
    typeof minPriorGames !== 'number' ||
    !Number.isInteger(minPriorGames) ||
    minPriorGames < 0 ||
    minPriorGames > MODEL_LAB_MAX_MIN_PRIOR_GAMES
  ) {
    return modelLabJsonResponse(
      { error: `minPriorGames must be an integer between 0 and ${MODEL_LAB_MAX_MIN_PRIOR_GAMES}.`, code: 'invalid_request' },
      400
    );
  }

  const rawMinScope = pickStringField(body, 'minPriorGamesScope', 'min_prior_games_scope');
  const minPriorGamesScope = rawMinScope === undefined ? 'season' : rawMinScope;
  if (minPriorGamesScope !== 'season' && minPriorGamesScope !== 'overall') {
    return modelLabJsonResponse(
      { error: 'minPriorGamesScope must be "season" or "overall".', code: 'invalid_request' },
      400
    );
  }

  const rawSmallSample = pickStringField(body, 'smallSampleThreshold', 'small_sample_threshold');
  const smallSampleThreshold =
    rawSmallSample === undefined ? undefined : rawSmallSample;
  if (
    smallSampleThreshold !== undefined &&
    (typeof smallSampleThreshold !== 'number' ||
      !Number.isInteger(smallSampleThreshold) ||
      smallSampleThreshold < 1 ||
      smallSampleThreshold > 10_000)
  ) {
    return modelLabJsonResponse(
      { error: 'smallSampleThreshold must be an integer between 1 and 10000.', code: 'invalid_request' },
      400
    );
  }

  const rawGroupSmall = pickStringField(body, 'groupSmallSampleThreshold', 'group_small_sample_threshold');
  const groupSmallSampleThreshold = rawGroupSmall === undefined ? undefined : rawGroupSmall;
  if (
    groupSmallSampleThreshold !== undefined &&
    (typeof groupSmallSampleThreshold !== 'number' ||
      !Number.isInteger(groupSmallSampleThreshold) ||
      groupSmallSampleThreshold < 1 ||
      groupSmallSampleThreshold > 10_000)
  ) {
    return modelLabJsonResponse(
      { error: 'groupSmallSampleThreshold must be an integer between 1 and 10000.', code: 'invalid_request' },
      400
    );
  }

  const rawMaeThreshold = pickStringField(
    body,
    'meaningfulMaeDiffThreshold',
    'meaningful_mae_diff_threshold'
  );
  const meaningfulMaeDiffThreshold =
    rawMaeThreshold === undefined ? undefined : rawMaeThreshold;
  if (
    meaningfulMaeDiffThreshold !== undefined &&
    (typeof meaningfulMaeDiffThreshold !== 'number' ||
      !Number.isFinite(meaningfulMaeDiffThreshold) ||
      meaningfulMaeDiffThreshold < 0 ||
      meaningfulMaeDiffThreshold > 50)
  ) {
    return modelLabJsonResponse(
      { error: 'meaningfulMaeDiffThreshold must be a finite number between 0 and 50.', code: 'invalid_request' },
      400
    );
  }

  // Validate candidate model (either by registered modelVersionId OR modelId + optional config)
  const rawModelVersionId = pickStringField(body, 'modelVersionId', 'model_version_id');
  const rawModelId = pickStringField(body, 'modelId', 'model_id');
  const rawModelVersion = pickStringField(body, 'modelVersion', 'model_version');
  const rawModelName = pickStringField(body, 'modelName', 'model_name');
  const weightedParsed = parseWeightedConfigInput(
    pickStringField(body, 'weightedAverageConfig', 'weighted_average_config')
  );
  if (!weightedParsed.ok) {
    return modelLabJsonResponse({ error: weightedParsed.error, code: 'invalid_request' }, 400);
  }

  if (
    rawModelVersion !== undefined &&
    (typeof rawModelVersion !== 'string' || !MLAB_VERSION_RE.test(rawModelVersion.trim()))
  ) {
    return modelLabJsonResponse({ error: 'Invalid modelVersion format.', code: 'invalid_request' }, 400);
  }
  if (
    rawModelName !== undefined &&
    (typeof rawModelName !== 'string' || !rawModelName.trim() || rawModelName.trim().length > 100)
  ) {
    return modelLabJsonResponse({ error: 'Invalid modelName (1-100 chars).', code: 'invalid_request' }, 400);
  }

  let candidateModel: PointsPredictionModel | null = null;
  let candidateModelVersionExists = false;

  if (rawModelVersionId !== undefined && rawModelVersionId !== null) {
    if (weightedParsed.value !== undefined) {
      return modelLabJsonResponse(
        { error: 'Do not supply weightedAverageConfig alongside modelVersionId.', code: 'invalid_request' },
        400
      );
    }
    if (typeof rawModelVersionId !== 'string' || !MLAB_ID_RE.test(rawModelVersionId.trim())) {
      return modelLabJsonResponse({ error: 'Invalid modelVersionId.', code: 'invalid_model_reference' }, 400);
    }
    const mvRow = await historyDb
      .prepare('SELECT * FROM mlab_model_versions WHERE model_version_id = ?1')
      .bind(rawModelVersionId.trim())
      .first<Record<string, unknown>>();
    if (!mvRow) {
      return modelLabJsonResponse(
        { error: 'Referenced modelVersionId does not exist.', code: 'invalid_model_reference' },
        400
      );
    }
    candidateModelVersionExists = true;
    const storedModelId = String(mvRow.model_id ?? '');
    const storedConfig = safeParseJsonObject(mvRow.config_json);
    const storedWeighted =
      storedModelId === 'weighted_average' ? extractWeightedConfigFromStoredJson(storedConfig) : undefined;
    candidateModel = buildModelInstance(storedModelId, storedWeighted ?? undefined, {
      version: String(mvRow.version ?? ''),
      name: String(mvRow.model_name ?? ''),
    });
    if (!candidateModel) {
      return modelLabJsonResponse(
        { error: `Registered model "${storedModelId}" is not executable in this engine.`, code: 'unsupported_model' },
        400
      );
    }
  } else {
    if (typeof rawModelId !== 'string' || !rawModelId.trim()) {
      return modelLabJsonResponse(
        { error: 'Either modelId or modelVersionId is required.', code: 'invalid_request' },
        400
      );
    }
    if (weightedParsed.value !== undefined && rawModelId.trim() !== 'weighted_average') {
      return modelLabJsonResponse(
        { error: 'weightedAverageConfig is only valid when modelId is "weighted_average".', code: 'invalid_request' },
        400
      );
    }
    candidateModel = buildModelInstance(rawModelId.trim(), weightedParsed.value, {
      version: typeof rawModelVersion === 'string' ? rawModelVersion.trim() : undefined,
      name: typeof rawModelName === 'string' ? rawModelName.trim() : undefined,
    });
    if (!candidateModel) {
      return modelLabJsonResponse(
        {
          error: `Unknown modelId "${rawModelId.trim()}". Allowed: season_average, weighted_average, claude_experimental.`,
          code: 'invalid_model_reference',
        },
        400
      );
    }
  }

  const candidateConfigHash =
    candidateModel.configHash ?? computeModelConfigHash(candidateModel);
  const candidateModelVersionId = modelVersionIdFor(candidateModel.id, candidateConfigHash);
  if (!candidateModelVersionExists) {
    const existingMv = await historyDb
      .prepare('SELECT model_version_id FROM mlab_model_versions WHERE model_version_id = ?1')
      .bind(candidateModelVersionId)
      .first<{ model_version_id?: unknown }>();
    candidateModelVersionExists = Boolean(existingMv?.model_version_id);
  }

  // Validate baseline model reference (defaults to Season Average v1.0.0 benchmark)
  const rawBaseVersionId = pickStringField(
    body,
    'baselineModelVersionId',
    'baseline_model_version_id'
  );
  const rawBaseModelId = pickStringField(body, 'baselineModelId', 'baseline_model_id');
  const rawBaseExpId = pickStringField(body, 'baselineExperimentId', 'baseline_experiment_id');

  let baselineModel: PointsPredictionModel | null = null;
  let baselineModelVersionExists = false;

  if (rawBaseVersionId !== undefined && rawBaseVersionId !== null) {
    if (typeof rawBaseVersionId !== 'string' || !MLAB_ID_RE.test(rawBaseVersionId.trim())) {
      return modelLabJsonResponse({ error: 'Invalid baselineModelVersionId.', code: 'invalid_baseline_reference' }, 400);
    }
    const baseRow = await historyDb
      .prepare('SELECT * FROM mlab_model_versions WHERE model_version_id = ?1')
      .bind(rawBaseVersionId.trim())
      .first<Record<string, unknown>>();
    if (!baseRow) {
      return modelLabJsonResponse(
        { error: 'Referenced baselineModelVersionId does not exist.', code: 'invalid_baseline_reference' },
        400
      );
    }
    baselineModelVersionExists = true;
    const baseModelId = String(baseRow.model_id ?? '');
    const baseConfig = safeParseJsonObject(baseRow.config_json);
    const baseWeighted =
      baseModelId === 'weighted_average' ? extractWeightedConfigFromStoredJson(baseConfig) : undefined;
    baselineModel = buildModelInstance(baseModelId, baseWeighted ?? undefined, {
      version: String(baseRow.version ?? ''),
      name: String(baseRow.model_name ?? ''),
    });
    if (!baselineModel) {
      return modelLabJsonResponse(
        { error: `Baseline model "${baseModelId}" is not executable in this engine.`, code: 'unsupported_model' },
        400
      );
    }
  } else {
    const requestedBaseId =
      typeof rawBaseModelId === 'string' && rawBaseModelId.trim()
        ? rawBaseModelId.trim()
        : BENCHMARK_MODEL_ID;
    baselineModel = buildModelInstance(requestedBaseId);
    if (!baselineModel) {
      return modelLabJsonResponse(
        { error: `Unknown baselineModelId "${requestedBaseId}".`, code: 'invalid_baseline_reference' },
        400
      );
    }
  }

  const baselineConfigHash =
    baselineModel.configHash ?? computeModelConfigHash(baselineModel);
  const baselineModelVersionId = modelVersionIdFor(baselineModel.id, baselineConfigHash);
  if (!baselineModelVersionExists) {
    const existingBaseMv = await historyDb
      .prepare('SELECT model_version_id FROM mlab_model_versions WHERE model_version_id = ?1')
      .bind(baselineModelVersionId)
      .first<{ model_version_id?: unknown }>();
    baselineModelVersionExists = Boolean(existingBaseMv?.model_version_id);
  }

  let baselineExperimentId: string | null = null;
  if (rawBaseExpId !== undefined && rawBaseExpId !== null) {
    if (typeof rawBaseExpId !== 'string' || !MLAB_ID_RE.test(rawBaseExpId.trim())) {
      return modelLabJsonResponse({ error: 'Invalid baselineExperimentId.', code: 'invalid_baseline_reference' }, 400);
    }
    const baseExpRow = await historyDb
      .prepare('SELECT experiment_id FROM mlab_experiments WHERE experiment_id = ?1')
      .bind(rawBaseExpId.trim())
      .first<{ experiment_id?: unknown }>();
    if (!baseExpRow) {
      return modelLabJsonResponse(
        { error: 'Referenced baselineExperimentId does not exist.', code: 'invalid_baseline_reference' },
        400
      );
    }
    baselineExperimentId = String(baseExpRow.experiment_id);
  }

  const seasonYearsJson = JSON.stringify(seasonYears);
  const seasonTypesJson = JSON.stringify(seasonTypes);

  // Full canonical request hash over ALL evaluation-affecting and experiment-defining inputs
  const requestHash = computeExperimentRequestHash({
    experimentName,
    candidateModelVersionId,
    candidateConfigHash,
    baselineModelVersionId,
    baselineConfigHash,
    baselineExperimentId,
    seasonYears,
    seasonTypes,
    minPriorGames,
    minPriorGamesScope,
    smallSampleThreshold,
    groupSmallSampleThreshold,
    meaningfulMaeDiffThreshold,
    hypothesis: hypothesis.value,
    changesSummary: changesSummary.value,
    resultsObservations: resultsObservations.value,
    decisionNotes: decisionNotes.value,
  });

  // Deterministic experiment ID when idempotencyKey is supplied
  const derivedIdemExperimentId = idempotencyKey
    ? `exp_${sha256Hex(`idem:${idempotencyKey}`).slice(0, 24)}`
    : null;

  const checkIdempotentMatch = (existing: Record<string, unknown>): boolean => {
    if (typeof existing.request_hash === 'string' && existing.request_hash.length > 0) {
      return existing.request_hash === requestHash;
    }
    return legacyIdempotencyMatches(existing, {
      candidateModelVersionId,
      baselineModelVersionId,
      baselineConfigHash,
      baselineExperimentId,
      seasonYearsJson,
      seasonTypesJson,
      minPriorGames,
      minPriorGamesScope,
      experimentName,
      hypothesis: hypothesis.value,
      changesSummary: changesSummary.value,
      resultsObservations: resultsObservations.value,
      decisionNotes: decisionNotes.value,
    });
  };

  // Check idempotent replay BEFORE doing expensive evaluation or writes
  if (derivedIdemExperimentId) {
    const existingByIdem = await historyDb
      .prepare('SELECT * FROM mlab_experiments WHERE experiment_id = ?1')
      .bind(derivedIdemExperimentId)
      .first<Record<string, unknown>>();
    if (existingByIdem) {
      if (!checkIdempotentMatch(existingByIdem)) {
        return modelLabJsonResponse(
          {
            error: 'Idempotency-Key was already used with a different request payload.',
            code: 'idempotency_key_conflict',
            existingExperimentId: derivedIdemExperimentId,
          },
          409
        );
      }
      return modelLabJsonResponse(
        {
          idempotentReplay: true,
          experiment: formatExperimentRow(existingByIdem),
        },
        200
      );
    }
  }

  // Fetch historical records read-only and compute ALL metrics server-side
  const maxRecords = deps?.maxRecords ?? MODEL_LAB_DEFAULT_MAX_RECORDS;
  const maxPages = deps?.maxPages ?? MODEL_LAB_DEFAULT_MAX_PAGES;
  let fetched: Awaited<ReturnType<typeof fetchHistoricalRowsForYears>>;
  try {
    fetched = await fetchHistoricalRowsForYears(
      historyDb,
      seasonYears,
      selectedSeasonType,
      null,
      {
        pageSize: MODEL_LAB_DEFAULT_PAGE_SIZE,
        maxRecords,
        maxPages,
      }
    );
  } catch (err) {
    if (err instanceof ModelLabDataLimitError) {
      return modelLabJsonResponse(
        {
          error: err.message,
          code: err.code,
          completeDataset: false,
          matchingRecords: err.matchingRecords,
          retrievedRecords: err.retrievedRecords,
          maxRecords: err.maxRecords,
        },
        422
      );
    }
    throw err;
  }

  // Build evaluation model list (note: if candidate & baseline share modelId with different configs,
  // temporarily evaluate baseline under an internal alias so both run in the same common-sample pass).
  const sameConfig =
    candidateModel.id === baselineModel.id && candidateConfigHash === baselineConfigHash;
  const baselineAliasId =
    !sameConfig && candidateModel.id === baselineModel.id
      ? `${baselineModel.id}__baseline`
      : baselineModel.id;
  const evalModels: PointsPredictionModel[] = sameConfig
    ? [candidateModel]
    : [
        candidateModel,
        baselineAliasId === baselineModel.id
          ? baselineModel
          : {
              ...baselineModel,
              id: baselineAliasId,
            },
      ];

  const evalReport = evaluateModels(fetched.records, evalModels, {
    minPriorGames,
    minPriorGamesScope,
    smallSampleThreshold,
    groupSmallSampleThreshold,
    meaningfulMaeDiffThreshold,
    baselineModelId: baselineAliasId,
    scopeSeasonYears: seasonYears,
    scopeSeasonTypes: seasonTypes,
  });

  const candidateReport: ModelEvaluationReport | undefined = evalReport.models.find(
    (m) => m.modelId === candidateModel!.id
  );
  if (!candidateReport) {
    return modelLabJsonResponse(
      { error: 'Internal evaluation error: candidate model report missing.', code: 'evaluation_failed' },
      500
    );
  }

  const exclusionCountsJson = JSON.stringify(evalReport.summary.exclusionCounts);
  const dedupeSignature = computeExperimentDedupeSignature({
    candidateModelVersionId,
    datasetFingerprint: evalReport.datasetFingerprint.hash,
    seasonYears,
    seasonTypes,
    minPriorGames,
    minPriorGamesScope,
    baselineConfigHash,
    baselineExperimentId,
    experimentName,
    smallSampleThreshold,
    groupSmallSampleThreshold,
    meaningfulMaeDiffThreshold,
  });

  // Duplicate submission pre-check (also enforced at DB layer via unique partial index on dedupe_signature)
  const dupRow = await historyDb
    .prepare(
      `SELECT experiment_id
       FROM mlab_experiments
       WHERE dedupe_signature = ?1
          OR (
            dedupe_signature IS NULL
            AND model_version_id = ?2
            AND dataset_fingerprint = ?3
            AND season_years_json = ?4
            AND season_types_json = ?5
            AND min_prior_games = ?6
            AND min_prior_games_scope = ?7
            AND (baseline_config_hash IS ?8)
            AND (baseline_experiment_id IS ?9)
            AND experiment_name = ?10
          )
       LIMIT 1`
    )
    .bind(
      dedupeSignature,
      candidateModelVersionId,
      evalReport.datasetFingerprint.hash,
      seasonYearsJson,
      seasonTypesJson,
      minPriorGames,
      minPriorGamesScope,
      baselineConfigHash,
      baselineExperimentId,
      experimentName
    )
    .first<{ experiment_id?: unknown }>();

  if (dupRow?.experiment_id) {
    return modelLabJsonResponse(
      {
        error: 'An identical experiment for this model, dataset fingerprint, baseline, and name already exists.',
        code: 'duplicate_experiment',
        existingExperimentId: String(dupRow.experiment_id),
      },
      409
    );
  }

  // Build compact breakdown rows (season + predicted_band + actual_band kept strictly separate)
  const breakdownEntries: Array<{
    breakdownType: 'season' | 'predicted_band' | 'actual_band';
    seasonType: number;
    bucketKey: string;
    bucketLabel: string;
    predictionCount: number;
    mae: number | null;
    meanBias: number | null;
    within3Pct: number | null;
    within5Pct: number | null;
    within10Pct: number | null;
    smallSample: number;
  }> = [];

  for (const s of candidateReport.bySeason) {
    breakdownEntries.push({
      breakdownType: 'season',
      seasonType: selectedSeasonType,
      bucketKey: s.key,
      bucketLabel: s.label,
      predictionCount: s.predictionCount,
      mae: s.mae,
      meanBias: s.meanBias,
      within3Pct: s.within3Pct,
      within5Pct: s.within5Pct,
      within10Pct: s.within10Pct,
      smallSample: s.smallSample ? 1 : 0,
    });
  }
  for (const b of candidateReport.byPredictedPointsBand) {
    breakdownEntries.push({
      breakdownType: 'predicted_band',
      seasonType: selectedSeasonType,
      bucketKey: b.key,
      bucketLabel: b.label,
      predictionCount: b.predictionCount,
      mae: b.mae,
      meanBias: b.meanBias,
      within3Pct: b.within3Pct,
      within5Pct: b.within5Pct,
      within10Pct: b.within10Pct,
      smallSample: b.smallSample ? 1 : 0,
    });
  }
  for (const b of candidateReport.byActualPointsBand) {
    breakdownEntries.push({
      breakdownType: 'actual_band',
      seasonType: selectedSeasonType,
      bucketKey: b.key,
      bucketLabel: b.label,
      predictionCount: b.predictionCount,
      mae: b.mae,
      meanBias: b.meanBias,
      within3Pct: b.within3Pct,
      within5Pct: b.within5Pct,
      within10Pct: b.within10Pct,
      smallSample: b.smallSample ? 1 : 0,
    });
  }

  const nowMs = deps?.nowMs ? deps.nowMs() : Date.now();
  const modelVersionWritesNeeded =
    (candidateModelVersionExists ? 0 : MLAB_MODEL_VERSION_INSERT_WRITES) +
    (!sameConfig && !baselineModelVersionExists ? MLAB_MODEL_VERSION_INSERT_WRITES : 0);
  // 1 experiment row + 2 secondary indexes + 1 unique dedupe index = 4 writes,
  // plus 1 write per breakdown rollup row (and ledger overhead added inside reserve).
  const estimatedPayloadWrites =
    modelVersionWritesNeeded +
    MLAB_EXPERIMENT_INSERT_WRITES +
    breakdownEntries.length * MLAB_BREAKDOWN_INSERT_WRITES;

  const reserved = await reserveModelLabWriteBudget(historyDb, env, estimatedPayloadWrites, {
    nowMs,
    dailyWriteCap: deps?.dailyWriteCap,
  });
  if (!reserved.ok) {
    const message =
      reserved.code === 'write_budget_unconfigured'
        ? 'Experiment persistence is disabled until HISTORY_DAILY_WRITE_CAP is configured for this environment.'
        : `Persisting this experiment requires an estimated ${reserved.budget.reservedTotalWrites} row writes (including ledger overhead), exceeding the remaining daily safety budget (${reserved.budget.remainingBudget} of ${reserved.budget.dailyWriteCap}).`;
    return modelLabJsonResponse(
      {
        error: message,
        code: reserved.code,
        budget: reserved.budget,
      },
      reserved.status
    );
  }
  const { reservation } = reserved;

  const experimentId =
    derivedIdemExperimentId ??
    `exp_${sha256Hex(
      `${candidateModelVersionId}|${evalReport.datasetFingerprint.hash}|${dedupeSignature}|${nowMs}`
    ).slice(0, 24)}`;

  const statements: WorkerD1PreparedStatement[] = [];

  if (!candidateModelVersionExists) {
    statements.push(
      historyDb
        .prepare(
          `INSERT OR IGNORE INTO mlab_model_versions (
            model_version_id, model_id, model_name, version, config_json,
            config_hash, description, is_benchmark, created_at
          ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)`
        )
        .bind(
          candidateModelVersionId,
          candidateModel.id,
          candidateModel.name,
          candidateModel.version,
          JSON.stringify(candidateModel.config ?? {}),
          candidateConfigHash,
          candidateModel.description,
          candidateModel.id === BENCHMARK_MODEL_ID ? 1 : 0,
          nowMs
        )
    );
  }

  if (!sameConfig && !baselineModelVersionExists) {
    statements.push(
      historyDb
        .prepare(
          `INSERT OR IGNORE INTO mlab_model_versions (
            model_version_id, model_id, model_name, version, config_json,
            config_hash, description, is_benchmark, created_at
          ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)`
        )
        .bind(
          baselineModelVersionId,
          baselineModel.id,
          baselineModel.name,
          baselineModel.version,
          JSON.stringify(baselineModel.config ?? {}),
          baselineConfigHash,
          baselineModel.description,
          baselineModel.id === BENCHMARK_MODEL_ID ? 1 : 0,
          nowMs
        )
    );
  }

  const delta = candidateReport.baselineDelta;
  const cm = candidateReport.commonSample;

  statements.push(
    historyDb
      .prepare(
        `INSERT INTO mlab_experiments (
          experiment_id, experiment_name, status, hypothesis, changes_summary,
          results_observations, decision_notes, model_version_id, is_benchmark_model,
          baseline_model_version_id, baseline_model_id, baseline_model_version,
          baseline_config_hash, baseline_experiment_id,
          evaluation_engine_version, eligibility_rules_version,
          season_years_json, season_types_json, includes_null_season_type,
          min_prior_games, min_prior_games_scope,
          dataset_fingerprint, dataset_row_count,
          retrieved_records, eligible_records, excluded_records, exclusion_counts_json,
          common_target_games_count, total_prediction_count, target_games_count, player_count,
          mae, mean_bias, within_3_pct, within_5_pct, within_10_pct,
          mae_delta_vs_baseline, mean_bias_delta_vs_baseline,
          within_3_delta_vs_baseline, within_5_delta_vs_baseline, within_10_delta_vs_baseline,
          predicted_band_total, actual_band_total,
          predicted_bands_reconcile, actual_bands_reconcile,
          small_sample_flag, meaningful_diff_flag, interpretation_note,
          created_at, updated_at, completed_at, created_by_role,
          request_hash, dedupe_signature, revision
        ) VALUES (
          ?1, ?2, 'completed', ?3, ?4,
          ?5, ?6, ?7, ?8,
          ?9, ?10, ?11,
          ?12, ?13,
          ?14, ?15,
          ?16, ?17, ?18,
          ?19, ?20,
          ?21, ?22,
          ?23, ?24, ?25, ?26,
          ?27, ?28, ?29, ?30,
          ?31, ?32, ?33, ?34, ?35,
          ?36, ?37,
          ?38, ?39, ?40,
          ?41, ?42,
          ?43, ?44,
          ?45, ?46, ?47,
          ?48, ?48, ?48, 'admin',
          ?49, ?50, 1
        )`
      )
      .bind(
        experimentId,
        experimentName,
        hypothesis.value,
        changesSummary.value,
        resultsObservations.value,
        decisionNotes.value,
        candidateModelVersionId,
        candidateModel.id === BENCHMARK_MODEL_ID ? 1 : 0,
        baselineModelVersionId,
        baselineModel.id,
        baselineModel.version,
        baselineConfigHash,
        baselineExperimentId,
        EVALUATION_ENGINE_VERSION,
        ELIGIBILITY_RULES_VERSION,
        seasonYearsJson,
        seasonTypesJson,
        evalReport.datasetFingerprint.includesNullSeasonType ? 1 : 0,
        minPriorGames,
        minPriorGamesScope,
        evalReport.datasetFingerprint.hash,
        evalReport.datasetFingerprint.eligibleRecordCount,
        fetched.retrievedRecords,
        evalReport.summary.totalEligibleRecords,
        evalReport.summary.totalExcludedRecords,
        exclusionCountsJson,
        evalReport.summary.commonTargetGamesCount,
        candidateReport.totalPredictionCount,
        evalReport.summary.targetGamesCount,
        candidateReport.uniquePlayersInCommonSample,
        cm.mae,
        cm.meanBias,
        cm.within3Pct,
        cm.within5Pct,
        cm.within10Pct,
        delta?.maeDelta ?? null,
        delta?.meanBiasDelta ?? null,
        delta?.within3PctDelta ?? null,
        delta?.within5PctDelta ?? null,
        delta?.within10PctDelta ?? null,
        candidateReport.bandReconciliation.predictedBandTotal,
        candidateReport.bandReconciliation.actualBandTotal,
        candidateReport.bandReconciliation.predictedBandsReconcile ? 1 : 0,
        candidateReport.bandReconciliation.actualBandsReconcile ? 1 : 0,
        evalReport.summary.commonSampleIsSmall ? 1 : 0,
        evalReport.summary.meaningfulDifferenceObserved ? 1 : 0,
        evalReport.summary.interpretationNote,
        nowMs,
        requestHash,
        dedupeSignature
      )
  );

  for (const b of breakdownEntries) {
    statements.push(
      historyDb
        .prepare(
          `INSERT INTO mlab_experiment_breakdowns (
            experiment_id, breakdown_type, season_type, bucket_key, bucket_label,
            prediction_count, mae, mean_bias, within_3_pct, within_5_pct,
            within_10_pct, small_sample
          ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)`
        )
        .bind(
          experimentId,
          b.breakdownType,
          b.seasonType,
          b.bucketKey,
          b.bucketLabel,
          b.predictionCount,
          b.mae,
          b.meanBias,
          b.within3Pct,
          b.within5Pct,
          b.within10Pct,
          b.smallSample
        )
    );
  }

  // Persist model versions, experiment snapshot, and breakdowns atomically in a single D1 batch.
  let batchResults: Array<{ meta?: { rows_written?: number } }>;
  try {
    batchResults = await historyDb.batch(statements);
  } catch (err) {
    const reconcileTime = deps?.nowMs ? deps.nowMs() : Date.now();
    if (isConfirmedRollbackError(err)) {
      try {
        await reconcileModelLabWriteBudget(historyDb, reservation, { kind: 'rolled_back' }, reconcileTime);
      } catch {
        // Keep conservative reservation intact if reconciliation fails
      }

      if (isUniqueOrConstraintError(err)) {
        // Concurrent collision on either Idempotency-Key (experiment_id) or dedupe_signature.
        if (derivedIdemExperimentId) {
          const existingByIdem = await historyDb
            .prepare('SELECT * FROM mlab_experiments WHERE experiment_id = ?1')
            .bind(derivedIdemExperimentId)
            .first<Record<string, unknown>>();
          if (existingByIdem) {
            if (checkIdempotentMatch(existingByIdem)) {
              return modelLabJsonResponse(
                {
                  idempotentReplay: true,
                  experiment: formatExperimentRow(existingByIdem),
                },
                200
              );
            }
            return modelLabJsonResponse(
              {
                error: 'Idempotency-Key was already used with a different request payload.',
                code: 'idempotency_key_conflict',
                existingExperimentId: derivedIdemExperimentId,
              },
              409
            );
          }
        }
        const existingByDedupe = await historyDb
          .prepare('SELECT experiment_id FROM mlab_experiments WHERE dedupe_signature = ?1 LIMIT 1')
          .bind(dedupeSignature)
          .first<{ experiment_id?: unknown }>();
        if (existingByDedupe?.experiment_id) {
          return modelLabJsonResponse(
            {
              error: 'An identical experiment for this model, dataset fingerprint, baseline, and name already exists.',
              code: 'duplicate_experiment',
              existingExperimentId: String(existingByDedupe.experiment_id),
            },
            409
          );
        }
      }

      return modelLabJsonResponse(
        {
          error: 'Experiment could not be saved due to a database integrity conflict.',
          code: 'experiment_conflict',
        },
        409
      );
    }

    // Ambiguous/unknown failure: DO NOT refund the reserved budget (fail closed).
    throw err;
  }

  // Confirmed commit: reconcile ledger against actual D1 meta.rows_written when available.
  const actualPayload = extractConfirmedRowsWritten(batchResults, estimatedPayloadWrites);
  try {
    await reconcileModelLabWriteBudget(
      historyDb,
      reservation,
      { kind: 'committed', actualPayloadWrites: actualPayload.value },
      deps?.nowMs ? deps.nowMs() : Date.now()
    );
  } catch (reconcileErr) {
    // Experiment is already committed; leaving the conservative reservation held is fail-closed.
    console.error(
      'Model Performance Lab ledger reconcile warning:',
      reconcileErr instanceof Error ? reconcileErr.message : String(reconcileErr)
    );
  }

  const savedRow = await historyDb
    .prepare('SELECT * FROM mlab_experiments WHERE experiment_id = ?1')
    .bind(experimentId)
    .first<Record<string, unknown>>();

  return modelLabJsonResponse(
    {
      idempotentReplay: false,
      experiment: savedRow ? formatExperimentRow(savedRow) : null,
      breakdownsCount: breakdownEntries.length,
      writeBudget: {
        dayUtc: reservation.dayUtc,
        dailyWriteCap: reservation.dailyWriteCap,
        estimatedWrites: reservation.payloadWritesReserved,
        ledgerOverheadWrites: reservation.ledgerOverheadWrites,
        totalReserved: reservation.totalReserved,
        actualPayloadWrites: actualPayload.exact ? actualPayload.value : null,
        remainingBeforeWrite: reservation.budgetBefore.remainingBudget,
      },
    },
    201
  );
}

async function handlePatchExperiment(
  experimentId: string,
  request: Request,
  env: WorkerEnv,
  historyDb: WorkerD1Database,
  auth: ModelLabAuthIdentity,
  deps?: ModelLabExperimentsHandlerDeps
): Promise<Response> {
  const denied = requireAdmin(auth, env);
  if (denied) return denied;

  if (!MLAB_ID_RE.test(experimentId)) {
    return modelLabJsonResponse(
      { error: 'Invalid experiment ID.', code: 'invalid_experiment_id' },
      400
    );
  }

  const parsed = await readBoundedJsonBody(request);
  if (!parsed.ok) return parsed.response;
  const body = parsed.data;

  const keys = Object.keys(body);
  if (keys.length === 0) {
    return modelLabJsonResponse(
      { error: 'At least one allowed lifecycle metadata field is required.', code: 'invalid_request' },
      400
    );
  }

  const disallowed = keys.filter((k) => !ALLOWED_PATCH_KEYS.has(k));
  if (disallowed.length > 0) {
    return modelLabJsonResponse(
      {
        error: `Field(s) cannot be modified via PATCH (${disallowed.join(', ')}). Allowed: experiment_name, status, hypothesis, changes_summary, results_observations, decision_notes.`,
        code: 'immutable_or_disallowed_fields',
      },
      400
    );
  }

  const mutableKeys = keys.filter((k) => MUTABLE_PATCH_KEYS.has(k));
  if (mutableKeys.length === 0) {
    return modelLabJsonResponse(
      { error: 'At least one allowed lifecycle metadata field is required.', code: 'invalid_request' },
      400
    );
  }

  // Parse optional optimistic concurrency preconditions (body or If-Match header)
  let clientExpectedRevision: number | null = null;
  const rawExpRev = pickStringField(body, 'expectedRevision', 'expected_revision');
  if (rawExpRev !== undefined) {
    if (typeof rawExpRev !== 'number' || !Number.isInteger(rawExpRev) || rawExpRev < 1) {
      return modelLabJsonResponse(
        { error: 'expectedRevision must be a positive integer.', code: 'invalid_request' },
        400
      );
    }
    clientExpectedRevision = rawExpRev;
  } else {
    const ifMatch = request.headers.get('If-Match')?.trim();
    if (ifMatch) {
      const cleaned = ifMatch.replace(/^W\//i, '').replace(/^"|"$/g, '');
      if (!/^\d+$/.test(cleaned) || Number(cleaned) < 1) {
        return modelLabJsonResponse(
          { error: 'If-Match header must be a positive integer revision.', code: 'invalid_request' },
          400
        );
      }
      clientExpectedRevision = Number(cleaned);
    }
  }

  let clientExpectedUpdatedAt: number | null = null;
  const rawExpUpdatedAt = pickStringField(body, 'expectedUpdatedAt', 'expected_updated_at');
  if (rawExpUpdatedAt !== undefined) {
    if (
      typeof rawExpUpdatedAt !== 'number' ||
      !Number.isInteger(rawExpUpdatedAt) ||
      rawExpUpdatedAt <= 0
    ) {
      return modelLabJsonResponse(
        { error: 'expectedUpdatedAt must be a positive integer timestamp (ms).', code: 'invalid_request' },
        400
      );
    }
    clientExpectedUpdatedAt = rawExpUpdatedAt;
  }

  const existing = await historyDb
    .prepare('SELECT * FROM mlab_experiments WHERE experiment_id = ?1')
    .bind(experimentId)
    .first<Record<string, unknown>>();

  if (!existing) {
    return modelLabJsonResponse(
      { error: 'Experiment not found.', code: 'not_found' },
      404
    );
  }

  const currentUpdatedAt = Number(existing.updated_at ?? 0);
  const currentRevision =
    typeof existing.revision === 'number' && Number.isInteger(existing.revision)
      ? existing.revision
      : 1;

  if (
    (clientExpectedRevision !== null && clientExpectedRevision !== currentRevision) ||
    (clientExpectedUpdatedAt !== null && clientExpectedUpdatedAt !== currentUpdatedAt)
  ) {
    return modelLabJsonResponse(
      {
        error: 'Experiment was modified by another request. Refetch and retry.',
        code: 'stale_experiment_update',
        currentRevision,
        currentUpdatedAt,
      },
      409
    );
  }

  const currentStatus = String(existing.status ?? '');
  let nextName = String(existing.experiment_name ?? '');
  let nextStatus = currentStatus;
  let nextHypothesis = String(existing.hypothesis ?? '');
  let nextChangesSummary = String(existing.changes_summary ?? '');
  let nextResultsObservations = String(existing.results_observations ?? '');
  let nextDecisionNotes = String(existing.decision_notes ?? '');

  if ('experiment_name' in body) {
    if (
      typeof body.experiment_name !== 'string' ||
      !body.experiment_name.trim() ||
      body.experiment_name.trim().length > MLAB_MAX_EXPERIMENT_NAME_LEN
    ) {
      return modelLabJsonResponse(
        { error: `experiment_name must be 1-${MLAB_MAX_EXPERIMENT_NAME_LEN} characters.`, code: 'invalid_request' },
        400
      );
    }
    nextName = body.experiment_name.trim();
  }

  if ('status' in body) {
    if (typeof body.status !== 'string' || !VALID_EXPERIMENT_STATUSES.has(body.status.trim())) {
      return modelLabJsonResponse({ error: 'Invalid experiment status.', code: 'invalid_request' }, 400);
    }
    const requestedStatus = body.status.trim();
    if (
      TERMINAL_EXPERIMENT_STATUSES.has(currentStatus) &&
      !TERMINAL_EXPERIMENT_STATUSES.has(requestedStatus)
    ) {
      return modelLabJsonResponse(
        {
          error: 'Completed experiment status cannot revert to proposed or running.',
          code: 'invalid_status_transition',
        },
        409
      );
    }
    nextStatus = requestedStatus;
  }

  for (const [key, assign] of [
    ['hypothesis', (v: string) => (nextHypothesis = v)],
    ['changes_summary', (v: string) => (nextChangesSummary = v)],
    ['results_observations', (v: string) => (nextResultsObservations = v)],
    ['decision_notes', (v: string) => (nextDecisionNotes = v)],
  ] as const) {
    if (key in body) {
      const checked = validateOptionalText(body[key], MLAB_MAX_NOTE_LEN, key);
      if (!checked.ok) {
        return modelLabJsonResponse({ error: checked.error, code: 'invalid_request' }, 400);
      }
      assign(checked.value);
    }
  }

  const nowMs = deps?.nowMs ? deps.nowMs() : Date.now();
  // Ensure updated_at always advances monotonically even for sub-millisecond sequential PATCHes.
  const nextUpdatedAt = Math.max(nowMs, currentUpdatedAt + 1);

  const reserved = await reserveModelLabWriteBudget(historyDb, env, MLAB_EXPERIMENT_PATCH_WRITES, {
    nowMs,
    dailyWriteCap: deps?.dailyWriteCap,
  });
  if (!reserved.ok) {
    const message =
      reserved.code === 'write_budget_unconfigured'
        ? 'Experiment updates are disabled until HISTORY_DAILY_WRITE_CAP is configured for this environment.'
        : 'Updating this experiment would exceed the remaining daily safety budget.';
    return modelLabJsonResponse(
      {
        error: message,
        code: reserved.code,
        budget: reserved.budget,
      },
      reserved.status
    );
  }
  const { reservation } = reserved;

  let updateRes: { meta?: { changes?: number; rows_written?: number } };
  try {
    updateRes = await historyDb
      .prepare(
        `UPDATE mlab_experiments
         SET experiment_name = ?1,
             status = ?2,
             hypothesis = ?3,
             changes_summary = ?4,
             results_observations = ?5,
             decision_notes = ?6,
             updated_at = ?7,
             revision = revision + 1
         WHERE experiment_id = ?8
           AND revision = ?9
           AND updated_at = ?10`
      )
      .bind(
        nextName,
        nextStatus,
        nextHypothesis,
        nextChangesSummary,
        nextResultsObservations,
        nextDecisionNotes,
        nextUpdatedAt,
        experimentId,
        currentRevision,
        currentUpdatedAt
      )
      .run();
  } catch (err) {
    if (isConfirmedRollbackError(err)) {
      try {
        await reconcileModelLabWriteBudget(
          historyDb,
          reservation,
          { kind: 'rolled_back' },
          deps?.nowMs ? deps.nowMs() : Date.now()
        );
      } catch {
        // Keep conservative reservation intact if reconciliation fails
      }
      return modelLabJsonResponse(
        {
          error: 'Experiment update conflicts with immutability or status rules.',
          code: 'experiment_state_conflict',
        },
        409
      );
    }
    // Ambiguous failure: retain full reservation (fail closed).
    throw err;
  }

  const changedRows = updateRes?.meta?.changes ?? 0;
  if (changedRows !== 1) {
    try {
      await reconcileModelLabWriteBudget(
        historyDb,
        reservation,
        { kind: 'rolled_back' },
        deps?.nowMs ? deps.nowMs() : Date.now()
      );
    } catch {
      // Keep conservative reservation intact if reconciliation fails
    }
    return modelLabJsonResponse(
      {
        error: 'Experiment was modified concurrently by another request. Refetch and retry.',
        code: 'stale_experiment_update',
      },
      409
    );
  }

  const actualPayload = extractConfirmedRowsWritten([updateRes], MLAB_EXPERIMENT_PATCH_WRITES);
  try {
    await reconcileModelLabWriteBudget(
      historyDb,
      reservation,
      { kind: 'committed', actualPayloadWrites: actualPayload.value },
      deps?.nowMs ? deps.nowMs() : Date.now()
    );
  } catch (reconcileErr) {
    console.error(
      'Model Performance Lab ledger reconcile warning:',
      reconcileErr instanceof Error ? reconcileErr.message : String(reconcileErr)
    );
  }

  const updated = await historyDb
    .prepare('SELECT * FROM mlab_experiments WHERE experiment_id = ?1')
    .bind(experimentId)
    .first<Record<string, unknown>>();

  return modelLabJsonResponse({
    experiment: updated ? formatExperimentRow(updated) : null,
  });
}

function parseOptionalBandParam(raw: string | null): PointsBandKey | null | undefined {
  if (raw === null || raw === '' || raw === 'all') return null;
  const trimmed = raw.trim();
  return VALID_POINTS_BANDS.has(trimmed) ? (trimmed as PointsBandKey) : undefined;
}

function parseOptionalNonNegativeFloat(raw: string | null, maxVal: number): number | null | undefined {
  if (raw === null || raw === '') return null;
  if (!/^\d+(\.\d+)?$/.test(raw.trim())) return undefined;
  const n = Number(raw.trim());
  if (!Number.isFinite(n) || n < 0 || n > maxVal) return undefined;
  return n;
}

async function handleGetPredictions(
  url: URL,
  historyDb: WorkerD1Database,
  deps?: ModelLabExperimentsHandlerDeps
): Promise<Response> {
  const seasonYear = parseSeasonYearParam(url.searchParams.get('seasonYear'));
  const seasonType = parseSeasonTypeParam(url.searchParams.get('seasonType'));
  const playerId = parsePlayerIdParam(url.searchParams.get('playerId'));
  const predictedBand = parseOptionalBandParam(url.searchParams.get('predictedBand'));
  const actualBand = parseOptionalBandParam(url.searchParams.get('actualBand'));
  const minAbsError = parseOptionalNonNegativeFloat(url.searchParams.get('minAbsError'), 200);
  const minPriorGames = parseBoundedIntParam(
    url.searchParams.get('minPriorGames'),
    DEFAULT_MIN_PRIOR_GAMES,
    0,
    MODEL_LAB_MAX_MIN_PRIOR_GAMES
  );
  const page = parseBoundedIntParam(
    url.searchParams.get('page'),
    1,
    1,
    MLAB_MAX_PREDICTIONS_PAGE
  );
  const pageSize = parseBoundedIntParam(
    url.searchParams.get('pageSize'),
    MLAB_DEFAULT_PREDICTIONS_PAGE_SIZE,
    1,
    MLAB_MAX_PREDICTIONS_PAGE_SIZE
  );
  const dataPageSize = parseBoundedIntParam(
    url.searchParams.get('dataPageSize'),
    MODEL_LAB_DEFAULT_PAGE_SIZE,
    MODEL_LAB_MIN_PAGE_SIZE,
    MODEL_LAB_MAX_PAGE_SIZE
  );

  const modelIdParam = (url.searchParams.get('modelId') || BENCHMARK_MODEL_ID).trim();
  const sortBy = (url.searchParams.get('sortBy') || 'abs_error_desc').trim();
  const model = buildModelInstance(modelIdParam);

  if (
    seasonYear === undefined ||
    seasonType === undefined ||
    playerId === undefined ||
    predictedBand === undefined ||
    actualBand === undefined ||
    minAbsError === undefined ||
    minPriorGames === null ||
    page === null ||
    pageSize === null ||
    dataPageSize === null ||
    !model ||
    !VALID_PREDICTION_SORTS.has(sortBy)
  ) {
    return modelLabJsonResponse(
      {
        error:
          'Invalid query parameters. Check seasonYear, seasonType (2, 3, 5, or all), playerId, modelId, predictedBand, actualBand, minAbsError, minPriorGames, sortBy, page, pageSize.',
        code: 'invalid_query',
      },
      400
    );
  }

  let fetched: Awaited<ReturnType<typeof fetchHistoricalPlayerGamesReadOnly>>;
  try {
    fetched = await fetchHistoricalPlayerGamesReadOnly(historyDb, {
      seasonYear,
      seasonType,
      playerId,
      pageSize: dataPageSize,
      maxRecords: deps?.maxRecords ?? MODEL_LAB_DEFAULT_MAX_RECORDS,
      maxPages: deps?.maxPages ?? MODEL_LAB_DEFAULT_MAX_PAGES,
    });
  } catch (err) {
    if (err instanceof ModelLabDataLimitError) {
      return modelLabJsonResponse(
        {
          error: err.message,
          code: err.code,
          completeDataset: false,
          matchingRecords: err.matchingRecords,
          retrievedRecords: err.retrievedRecords,
          maxRecords: err.maxRecords,
        },
        422
      );
    }
    throw err;
  }

  // Partition strictly by season_type so predictions never leak across regular/playoffs/play-in.
  const buckets: Record<HistorySeasonType, HistoricalPlayerGameInput[]> = {
    2: [],
    3: [],
    5: [],
  };
  for (const r of fetched.records) {
    if (r.seasonType === 2 || r.seasonType === 3 || r.seasonType === 5) {
      buckets[r.seasonType].push(r);
    }
  }

  const allPredictions: PredictionRecord[] = [];
  const fingerprintsBySeasonType: Record<string, string> = {};
  const seasonTypesToRun: HistorySeasonType[] =
    seasonType !== null ? [seasonType] : [2, 3, 5];

  for (const st of seasonTypesToRun) {
    const rows = buckets[st];
    if (rows.length === 0) continue;
    const report = evaluateModels(rows, [model], {
      minPriorGames,
      minPriorGamesScope: 'season',
      scopeSeasonTypes: [st],
      scopeSeasonYears: seasonYear !== null ? [seasonYear] : undefined,
      baselineModelId: model.id,
    });
    fingerprintsBySeasonType[String(st)] = report.datasetFingerprint.hash;
    const preds = report.allPredictionsByModel[model.id] ?? [];
    for (const p of preds) allPredictions.push(p);
  }

  // Apply post-evaluation filters WITHOUT altering chronological prior history calculation
  const filtered = allPredictions.filter((p) => {
    if (predictedBand !== null && p.predictedPointsBandKey !== predictedBand) return false;
    if (actualBand !== null && p.actualPointsBandKey !== actualBand) return false;
    if (minAbsError !== null && p.absError < minAbsError) return false;
    return true;
  });

  filtered.sort((a, b) => {
    if (sortBy === 'abs_error_asc') {
      return a.absError !== b.absError ? a.absError - b.absError : a.targetKey.localeCompare(b.targetKey);
    }
    if (sortBy === 'date_desc') {
      return a.timestampMs !== b.timestampMs ? b.timestampMs - a.timestampMs : a.targetKey.localeCompare(b.targetKey);
    }
    if (sortBy === 'date_asc') {
      return a.timestampMs !== b.timestampMs ? a.timestampMs - b.timestampMs : a.targetKey.localeCompare(b.targetKey);
    }
    return a.absError !== b.absError ? b.absError - a.absError : a.targetKey.localeCompare(b.targetKey);
  });

  const totalMatching = filtered.length;
  const totalPages = totalMatching === 0 ? 0 : Math.ceil(totalMatching / pageSize);
  const start = (page - 1) * pageSize;
  const items = filtered.slice(start, start + pageSize).map((p) => ({
    modelId: p.modelId,
    modelVersion: p.modelVersion,
    eventId: p.eventId,
    gameDateUtc: p.gameDateUtc,
    gameDate: p.gameDate,
    seasonYear: p.seasonYear,
    seasonLabel: p.seasonLabel,
    seasonType: p.seasonType,
    playerId: p.playerId,
    playerName: p.playerName,
    teamId: p.teamId,
    oppTeamId: p.oppTeamId,
    isHome: p.isHome,
    priorGamesAvailable: p.priorGamesAvailable,
    seasonPriorGamesAvailable: p.seasonPriorGamesAvailable,
    predictedPoints: p.predictedPoints,
    actualPoints: p.actualPoints,
    error: p.error,
    absError: p.absError,
    predictedPointsBandKey: p.predictedPointsBandKey,
    predictedPointsBandLabel: p.predictedPointsBandLabel,
    actualPointsBandKey: p.actualPointsBandKey,
    actualPointsBandLabel: p.actualPointsBandLabel,
    within3: p.absError <= 3 + 1e-9,
    within5: p.absError <= 5 + 1e-9,
    within10: p.absError <= 10 + 1e-9,
  }));

  return modelLabJsonResponse({
    generatedAt: deps?.nowIso ? deps.nowIso() : new Date().toISOString(),
    engineVersion: EVALUATION_ENGINE_VERSION,
    eligibilityRulesVersion: ELIGIBILITY_RULES_VERSION,
    completeDataset: true,
    filters: {
      seasonYear,
      seasonType,
      playerId,
      modelId: model.id,
      modelVersion: model.version,
      modelConfigHash: model.configHash ?? computeModelConfigHash(model),
      predictedBand,
      actualBand,
      minAbsError,
      minPriorGames,
      sortBy,
    },
    datasetFingerprintsBySeasonType: fingerprintsBySeasonType,
    pagination: {
      page,
      pageSize,
      totalMatching,
      totalPages,
      hasMore: page < totalPages,
    },
    items,
  });
}

export function matchModelLabExperimentRoute(pathname: string): {
  kind: 'models' | 'experiments_collection' | 'experiment_item' | 'predictions' | 'unknown';
  experimentId?: string;
} {
  if (pathname === '/api/model-lab/models') return { kind: 'models' };
  if (pathname === '/api/model-lab/experiments') return { kind: 'experiments_collection' };
  if (pathname === '/api/model-lab/predictions') return { kind: 'predictions' };
  if (pathname.startsWith('/api/model-lab/experiments/')) {
    const rest = pathname.slice('/api/model-lab/experiments/'.length);
    if (rest.length > 0 && !rest.includes('/')) {
      try {
        return { kind: 'experiment_item', experimentId: decodeURIComponent(rest) };
      } catch {
        return { kind: 'unknown' };
      }
    }
  }
  return { kind: 'unknown' };
}

export async function dispatchModelLabStage4Route(
  request: Request,
  env: WorkerEnv,
  auth: ModelLabAuthIdentity,
  deps?: ModelLabExperimentsHandlerDeps
): Promise<Response> {
  const url = new URL(request.url);
  const route = matchModelLabExperimentRoute(url.pathname);
  if (route.kind === 'unknown') {
    return modelLabJsonResponse(
      { error: 'Model Performance Lab route not found', code: 'not_found' },
      404
    );
  }

  if (!env.HISTORY_DB) {
    return modelLabJsonResponse(
      {
        error: 'Historical database (HISTORY_DB) is not configured in this environment.',
        code: 'history_db_unavailable',
      },
      503
    );
  }

  try {
    if (route.kind === 'models') {
      return await handleGetModels(env.HISTORY_DB);
    }
    if (route.kind === 'experiments_collection') {
      if (request.method === 'GET') {
        return await handleListExperiments(url, env.HISTORY_DB);
      }
      if (request.method === 'POST') {
        return await handleCreateExperiment(request, env, env.HISTORY_DB, auth, deps);
      }
    }
    if (route.kind === 'experiment_item' && route.experimentId) {
      if (request.method === 'GET') {
        return await handleGetExperimentById(route.experimentId, env.HISTORY_DB);
      }
      if (request.method === 'PATCH') {
        return await handlePatchExperiment(route.experimentId, request, env, env.HISTORY_DB, auth, deps);
      }
    }
    if (route.kind === 'predictions') {
      return await handleGetPredictions(url, env.HISTORY_DB, deps);
    }
    return modelLabJsonResponse(
      { error: 'Method not allowed.', code: 'method_not_allowed' },
      405
    );
  } catch (err) {
    if (err instanceof ModelLabDataLimitError) {
      return modelLabJsonResponse(
        {
          error: err.message,
          code: err.code,
          completeDataset: false,
          matchingRecords: err.matchingRecords,
          retrievedRecords: err.retrievedRecords,
          maxRecords: err.maxRecords,
        },
        422
      );
    }
    console.error(
      'Model Performance Lab API error:',
      err instanceof Error ? err.message : String(err)
    );
    return modelLabJsonResponse(
      { error: 'Model Performance Lab request failed.', code: 'model_lab_error' },
      500
    );
  }
}

export { MLAB_SHA256_RE };
