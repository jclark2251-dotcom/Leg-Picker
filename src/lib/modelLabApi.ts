import type {
  HistorySeasonType,
  ModelLabEvaluationResponse,
  SeasonTypeEvaluationReport,
} from '../../worker/modelLab';
import type { ModelEvaluationReport } from './modelPerformanceLab';

export type { HistorySeasonType, ModelLabEvaluationResponse, SeasonTypeEvaluationReport };

export interface ModelLabSeasonOption {
  seasonYear: number;
  label: string;
}

export interface ModelLabSeasonTypeOption {
  seasonType: HistorySeasonType;
  label: string;
}

export const MODEL_LAB_SEASON_OPTIONS: readonly ModelLabSeasonOption[] = Object.freeze([
  { seasonYear: 2027, label: '2026–27' },
  { seasonYear: 2026, label: '2025–26' },
  { seasonYear: 2025, label: '2024–25' },
  { seasonYear: 2024, label: '2023–24' },
  { seasonYear: 2023, label: '2022–23' },
  { seasonYear: 2022, label: '2021–22' },
]);

export const MODEL_LAB_SEASON_TYPE_OPTIONS: readonly ModelLabSeasonTypeOption[] = Object.freeze([
  { seasonType: 2, label: 'Regular Season' },
  { seasonType: 3, label: 'Playoffs' },
  { seasonType: 5, label: 'Play-In' },
]);

export type ModelLabApiErrorKind =
  | 'auth'
  | 'limit'
  | 'unavailable'
  | 'incomplete'
  | 'network'
  | 'error';

export class ModelLabApiError extends Error {
  readonly kind: ModelLabApiErrorKind;
  readonly status: number | null;
  readonly code: string;
  readonly matchingRecords: number | null;
  readonly maxRecords: number | null;

  constructor(
    message: string,
    kind: ModelLabApiErrorKind,
    status: number | null,
    code: string,
    details?: { matchingRecords?: number | null; maxRecords?: number | null }
  ) {
    super(message);
    this.name = 'ModelLabApiError';
    this.kind = kind;
    this.status = status;
    this.code = code;
    this.matchingRecords = details?.matchingRecords ?? null;
    this.maxRecords = details?.maxRecords ?? null;
  }
}

export interface ModelLabRequestOptions {
  signal?: AbortSignal;
  getToken?: () => Promise<string | null>;
  fetchImpl?: typeof fetch;
}

export interface ModelLabEvaluationParams {
  seasonYear: number;
  seasonType: HistorySeasonType;
}

function isObjectRecord(raw: unknown): raw is Record<string, unknown> {
  return Boolean(raw) && typeof raw === 'object' && !Array.isArray(raw);
}

function isValidAccuracyMetrics(raw: unknown): boolean {
  if (!isObjectRecord(raw)) return false;
  return (
    typeof raw.predictionCount === 'number' &&
    (raw.mae === null || typeof raw.mae === 'number') &&
    (raw.meanBias === null || typeof raw.meanBias === 'number') &&
    (raw.within3Pct === null || typeof raw.within3Pct === 'number') &&
    (raw.within5Pct === null || typeof raw.within5Pct === 'number') &&
    (raw.within10Pct === null || typeof raw.within10Pct === 'number') &&
    typeof raw.smallSample === 'boolean'
  );
}

function isValidSeasonTypeReport(raw: unknown): raw is SeasonTypeEvaluationReport {
  if (raw === null) return true;
  if (!isObjectRecord(raw)) return false;
  if (raw.seasonType !== 2 && raw.seasonType !== 3 && raw.seasonType !== 5) return false;
  if (typeof raw.retrievedRecords !== 'number') return false;
  if (!isObjectRecord(raw.summary)) return false;
  if (!Array.isArray(raw.models)) return false;
  for (const model of raw.models) {
    if (!isObjectRecord(model)) return false;
    if (typeof model.modelId !== 'string' || typeof model.modelName !== 'string') return false;
    if (!isValidAccuracyMetrics(model.commonSample)) return false;
    if (!Array.isArray(model.byPlayer) || !Array.isArray(model.byPointsBand)) return false;
  }
  return true;
}

export function isValidModelLabEvaluationResponse(
  raw: unknown
): raw is ModelLabEvaluationResponse {
  if (!isObjectRecord(raw)) return false;
  if (!isObjectRecord(raw.filters)) return false;
  if (!isObjectRecord(raw.dataVolume)) return false;
  if (typeof raw.dataVolume.retrievedRecords !== 'number') return false;
  if (typeof raw.dataVolume.eligibleRecords !== 'number') return false;
  if (typeof raw.dataVolume.excludedRecords !== 'number') return false;
  if (typeof raw.dataVolume.completeDataset !== 'boolean') return false;
  if (!isObjectRecord(raw.bySeasonType)) return false;
  if (!isValidSeasonTypeReport(raw.bySeasonType.regular)) return false;
  if (!isValidSeasonTypeReport(raw.bySeasonType.playoffs)) return false;
  if (!isValidSeasonTypeReport(raw.bySeasonType.playIn)) return false;
  return true;
}

export function buildModelLabEvaluationUrl(params: ModelLabEvaluationParams): string {
  const sp = new URLSearchParams();
  sp.set('seasonYear', String(params.seasonYear));
  sp.set('seasonType', String(params.seasonType));
  return `/api/model-lab/evaluation?${sp.toString()}`;
}

export async function fetchModelLabEvaluation(
  params: ModelLabEvaluationParams,
  opts?: ModelLabRequestOptions
): Promise<ModelLabEvaluationResponse> {
  const token = opts?.getToken
    ? await opts.getToken()
    : await (await import('./firebase')).getFirebaseIdToken();
  if (!token) {
    throw new ModelLabApiError(
      'Sign in with a verified email to run Model Performance Lab comparisons.',
      'auth',
      401,
      'auth_required'
    );
  }

  const doFetch = opts?.fetchImpl ?? fetch;
  let res: Response;
  try {
    res = await doFetch(buildModelLabEvaluationUrl(params), {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/json',
      },
      signal: opts?.signal,
    });
  } catch (err) {
    if (err instanceof Error && err.name === 'AbortError') {
      throw err;
    }
    throw new ModelLabApiError(
      'Could not reach the Model Performance Lab service. Check your connection and try again.',
      'network',
      null,
      'network_error'
    );
  }

  const rawText = await res.text().catch(() => '');
  let payload: Record<string, unknown> | null = null;
  if (rawText) {
    try {
      const parsed = JSON.parse(rawText) as unknown;
      if (isObjectRecord(parsed)) {
        payload = parsed;
      }
    } catch {
      payload = null;
    }
  }

  if (!res.ok) {
    const serverMsg =
      typeof payload?.error === 'string' && payload.error.trim()
        ? payload.error.trim()
        : `Request failed (HTTP ${res.status}).`;
    const serverCode =
      typeof payload?.code === 'string' && payload.code.trim()
        ? payload.code.trim()
        : `http_${res.status}`;

    if (res.status === 401 || res.status === 403) {
      throw new ModelLabApiError(
        res.status === 403
          ? 'Access denied. Please verify your email address and try again.'
          : 'Authentication required. Please sign in again and retry.',
        'auth',
        res.status,
        serverCode
      );
    }

    if (res.status === 422) {
      const matchingRecords =
        typeof payload?.matchingRecords === 'number' ? payload.matchingRecords : null;
      const maxRecords =
        typeof payload?.maxRecords === 'number' ? payload.maxRecords : 50000;
      throw new ModelLabApiError(
        `This query exceeds the ${maxRecords.toLocaleString()}-record safety limit${matchingRecords !== null ? ` (${matchingRecords.toLocaleString()} matching records)` : ''}. Narrow your evaluation by season, season type, or player.`,
        'limit',
        422,
        serverCode,
        { matchingRecords, maxRecords }
      );
    }

    if (res.status === 503 || serverCode === 'history_db_unavailable') {
      throw new ModelLabApiError(
        'The historical NBA database is currently unavailable in this environment.',
        'unavailable',
        res.status,
        serverCode
      );
    }

    throw new ModelLabApiError(serverMsg, 'error', res.status, serverCode);
  }

  if (!isValidModelLabEvaluationResponse(payload)) {
    throw new ModelLabApiError(
      'The server returned an unexpected or invalid evaluation response.',
      'incomplete',
      res.status,
      'invalid_response'
    );
  }

  if (payload.dataVolume.completeDataset !== true) {
    throw new ModelLabApiError(
      'The evaluation returned an incomplete dataset and cannot be displayed as a valid comparison.',
      'incomplete',
      res.status,
      'incomplete_dataset'
    );
  }

  return payload;
}

export function getSeasonTypeReport(
  response: ModelLabEvaluationResponse,
  seasonType: HistorySeasonType
): SeasonTypeEvaluationReport | null {
  if (seasonType === 2) return response.bySeasonType.regular;
  if (seasonType === 3) return response.bySeasonType.playoffs;
  return response.bySeasonType.playIn;
}

export function formatSeasonOptionLabel(seasonYear: number | null): string {
  if (seasonYear === null) return 'All seasons';
  const found = MODEL_LAB_SEASON_OPTIONS.find((opt) => opt.seasonYear === seasonYear);
  if (found) return found.label;
  return `${seasonYear - 1}–${String(seasonYear).slice(-2).padStart(2, '0')}`;
}

export function formatSeasonTypeOptionLabel(seasonType: HistorySeasonType | null): string {
  if (seasonType === null) return 'All season types';
  const found = MODEL_LAB_SEASON_TYPE_OPTIONS.find((opt) => opt.seasonType === seasonType);
  return found ? found.label : `Type ${seasonType}`;
}

export function formatNullablePoints(val: number | null | undefined, decimals = 2): string {
  if (typeof val !== 'number' || !Number.isFinite(val)) return '—';
  return val.toFixed(decimals);
}

export function formatNullableSignedBias(val: number | null | undefined, decimals = 2): string {
  if (typeof val !== 'number' || !Number.isFinite(val)) return '—';
  const rounded = Number(val.toFixed(decimals));
  if (Object.is(rounded, -0) || rounded === 0) return `0.${'0'.repeat(decimals)}`;
  return rounded > 0 ? `+${rounded.toFixed(decimals)}` : rounded.toFixed(decimals);
}

export function formatNullablePct(val: number | null | undefined, decimals = 1): string {
  if (typeof val !== 'number' || !Number.isFinite(val)) return '—';
  return `${val.toFixed(decimals)}%`;
}

export function formatNullableSignedPctDelta(
  val: number | null | undefined,
  decimals = 1
): string {
  if (typeof val !== 'number' || !Number.isFinite(val)) return '—';
  const rounded = Number(val.toFixed(decimals));
  if (Object.is(rounded, -0) || rounded === 0) return `0.${'0'.repeat(decimals)} pp`;
  return `${rounded > 0 ? '+' : ''}${rounded.toFixed(decimals)} pp`;
}

export interface InsightLeader {
  label: string;
  valueFormatted: string;
  tied: boolean;
}

export interface ModelLabInsights {
  lowestMae: InsightLeader | null;
  lowestAbsBias: InsightLeader | null;
  highestWithin5: InsightLeader | null;
  meaningfulDifference: boolean;
  commonSampleIsSmall: boolean;
  interpretationNote: string;
}

const TIE_EPS = 1e-9;

function findBestModels(
  models: readonly ModelEvaluationReport[],
  selector: (m: ModelEvaluationReport) => number | null,
  direction: 'min' | 'max'
): { winners: ModelEvaluationReport[]; value: number } | null {
  let bestVal: number | null = null;
  let winners: ModelEvaluationReport[] = [];

  for (const model of models) {
    const val = selector(model);
    if (typeof val !== 'number' || !Number.isFinite(val)) continue;
    if (bestVal === null) {
      bestVal = val;
      winners = [model];
    } else if (Math.abs(val - bestVal) <= TIE_EPS) {
      winners.push(model);
    } else if (
      (direction === 'min' && val < bestVal) ||
      (direction === 'max' && val > bestVal)
    ) {
      bestVal = val;
      winners = [model];
    }
  }

  if (bestVal === null || winners.length === 0) return null;
  return { winners, value: bestVal };
}

/**
 * Summarizes common-sample highlights directly from the engine's actual returned metrics.
 * Respects Stage 1 small-sample and meaningful-difference safeguards.
 */
export function computeModelInsights(report: SeasonTypeEvaluationReport): ModelLabInsights {
  const maeBest = findBestModels(report.models, (m) => m.commonSample.mae, 'min');
  const absBiasBest = findBestModels(
    report.models,
    (m) =>
      typeof m.commonSample.meanBias === 'number' && Number.isFinite(m.commonSample.meanBias)
        ? Math.abs(m.commonSample.meanBias)
        : null,
    'min'
  );
  const within5Best = findBestModels(report.models, (m) => m.commonSample.within5Pct, 'max');

  return {
    lowestMae: maeBest
      ? {
          label: maeBest.winners.map((m) => m.modelName).join(', '),
          valueFormatted: `${maeBest.value.toFixed(2)} pts`,
          tied: maeBest.winners.length > 1,
        }
      : null,
    lowestAbsBias: absBiasBest
      ? {
          label: absBiasBest.winners.map((m) => m.modelName).join(', '),
          valueFormatted: `${absBiasBest.value.toFixed(2)} pts`,
          tied: absBiasBest.winners.length > 1,
        }
      : null,
    highestWithin5: within5Best
      ? {
          label: within5Best.winners.map((m) => m.modelName).join(', '),
          valueFormatted: `${within5Best.value.toFixed(1)}%`,
          tied: within5Best.winners.length > 1,
        }
      : null,
    meaningfulDifference: report.summary.meaningfulDifferenceObserved,
    commonSampleIsSmall: report.summary.commonSampleIsSmall,
    interpretationNote: report.summary.interpretationNote,
  };
}

export function formatExclusionReasonLabel(reason: string): string {
  switch (reason) {
    case 'game_not_completed':
      return 'Game not completed';
    case 'player_dnp':
      return 'Did not play (DNP)';
    case 'player_status_unknown':
      return 'Unknown player status';
    case 'incomplete_stats':
      return 'Incomplete boxscore stats';
    case 'missing_or_invalid_pts':
      return 'Missing or invalid points';
    case 'missing_or_invalid_min':
      return 'Missing or invalid minutes';
    case 'invalid_timestamp':
      return 'Invalid game date';
    case 'invalid_season_year':
      return 'Invalid season year';
    case 'duplicate_identical_deduped':
      return 'Duplicate identical row';
    case 'duplicate_conflicting_event':
      return 'Conflicting duplicate row';
    case 'missing_player_id':
      return 'Missing player ID';
    case 'missing_event_id':
      return 'Missing event ID';
    default:
      return reason.replace(/_/g, ' ');
  }
}

export interface ModelLabCacheSnapshot {
  seasonYear: number;
  seasonType: HistorySeasonType;
  result: ModelLabEvaluationResponse | null;
  lastError: ModelLabApiError | null;
}
