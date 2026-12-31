import {
  computeMean,
  computeModelConfigHash,
  type EligiblePlayerGame,
  type PointsPredictionAdjustment,
  type PointsPredictionModel,
  type PointsPredictionOutput,
  type PredictionContext,
  type WeightedAverageConfig,
} from './modelPerformanceLab';

/**
 * Isolated expected-minutes experimental models for the Model Performance Lab.
 *
 * Strict isolation & safety invariants:
 * - Pure TypeScript module with zero D1, Worker, UI, network, or live-model imports.
 * - Does NOT modify season_average v1.0.0, weighted_average v1.0.0, or claude_experimental v1.0.0.
 * - Reads ONLY strictly prior same-season eligible games (context.seasonPriorGames).
 * - Never reads target-game actual minutes or points (TargetGameFeatures omits both).
 * - Uses total-weighted Season PPM (sum(pts) / sum(min)), never average of per-game ratios.
 * - Applies explicit damping around the season-average points benchmark:
 *     predictedPoints = seasonAvgPts + alpha * (expectedMinutes * seasonPPM - seasonAvgPts)
 */

export const EXPECTED_MINUTES_RECENCY_WEIGHTS: Readonly<WeightedAverageConfig> = Object.freeze({
  seasonToDate: 0.2,
  last5: 0.4,
  last10: 0.25,
  last20: 0.15,
});

export const EXPECTED_MINUTES_EQUAL_WEIGHTS: Readonly<WeightedAverageConfig> = Object.freeze({
  seasonToDate: 0.25,
  last5: 0.25,
  last10: 0.25,
  last20: 0.25,
});

export const EXPECTED_MINUTES_MODEL_IDS = Object.freeze([
  'claude_exp_minutes_l5',
  'claude_exp_minutes_l10',
  'claude_exp_minutes_l20',
  'claude_exp_minutes_std',
  'claude_exp_minutes_weighted',
  'claude_exp_minutes_weighted_d75',
  'claude_exp_minutes_weighted_d50',
  'claude_exp_minutes_weighted_eq',
] as const);

export type ExpectedMinutesEstimator = 'season_to_date' | 'last5' | 'last10' | 'last20' | 'weighted';

export interface SeasonMinutesWindowAverages {
  seasonToDate: number;
  last5: number | null;
  last10: number | null;
  last20: number | null;
}

export interface TrailingMinutesResult {
  value: number | null;
  gamesUsed: number;
  usedFallback: boolean;
}

export interface ExpectedMinutesEstimate {
  expectedMinutes: number;
  seasonAvgMinutes: number;
  windows: SeasonMinutesWindowAverages;
  usedFallback: boolean;
  unavailableWindows: string[];
  notes: string[];
}

export interface DampedMinutesProjection {
  rawScaledPoints: number;
  rawDelta: number;
  appliedDelta: number;
  predictedPoints: number;
}

export interface ExpectedMinutesModelConfig {
  id: string;
  name: string;
  version: string;
  estimator: ExpectedMinutesEstimator;
  weights?: WeightedAverageConfig;
  alpha: number;
  fallback?: 'available_window';
  description?: string;
}

function deepFreeze<T>(value: T): Readonly<T> {
  if (value === null || typeof value !== 'object') {
    return value;
  }
  if (!Object.isFrozen(value)) {
    Object.freeze(value);
  }
  for (const key of Object.keys(value as Record<string, unknown>)) {
    deepFreeze((value as Record<string, unknown>)[key]);
  }
  return value;
}

function validateAlpha(alpha: number): void {
  if (typeof alpha !== 'number' || !Number.isFinite(alpha) || alpha < 0 || alpha > 1) {
    throw new Error(
      `Invalid expected-minutes damping alpha (${String(alpha)}): must be a finite number in [0, 1].`
    );
  }
}

function validateMinutesWeights(weights: WeightedAverageConfig): void {
  const entries = Object.entries(weights) as Array<[keyof WeightedAverageConfig, number]>;
  let sum = 0;
  for (const [key, value] of entries) {
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
      throw new Error(
        `Invalid expected-minutes weight for "${key}": must be a finite number >= 0.`
      );
    }
    sum += value;
  }
  if (sum <= 0) {
    throw new Error('Invalid expected-minutes weights: at least one weight must be > 0.');
  }
}

export function validateExpectedMinutesModelConfig(config: ExpectedMinutesModelConfig): void {
  if (!config.id || !config.id.trim()) {
    throw new Error('Expected-minutes model config must define a non-empty id.');
  }
  if (!config.name || !config.name.trim()) {
    throw new Error(`Expected-minutes model "${config.id}" must define a non-empty name.`);
  }
  if (!config.version || !config.version.trim()) {
    throw new Error(`Expected-minutes model "${config.id}" must define a non-empty version.`);
  }
  validateAlpha(config.alpha);
  if (config.estimator === 'weighted') {
    if (!config.weights) {
      throw new Error(
        `Expected-minutes model "${config.id}" with estimator "weighted" requires weights.`
      );
    }
    validateMinutesWeights(config.weights);
  }
}

/**
 * Computes total-weighted points per minute: sum(pts) / sum(min).
 * Never averages individual game pts/min ratios (avoids short-stint distortion).
 * Returns null if no valid prior games exist or total minutes is <= 0.
 */
export function computeTotalWeightedSeasonPpm(
  priorGamesOldestFirst: readonly EligiblePlayerGame[]
): number | null {
  if (!priorGamesOldestFirst.length) return null;
  let totalPts = 0;
  let totalMin = 0;
  for (let i = 0; i < priorGamesOldestFirst.length; i++) {
    const g = priorGamesOldestFirst[i];
    if (
      typeof g.pts !== 'number' ||
      !Number.isFinite(g.pts) ||
      g.pts < 0 ||
      typeof g.min !== 'number' ||
      !Number.isFinite(g.min) ||
      g.min <= 0
    ) {
      return null;
    }
    totalPts += g.pts;
    totalMin += g.min;
  }
  if (!Number.isFinite(totalMin) || totalMin <= 0 || !Number.isFinite(totalPts)) {
    return null;
  }
  return totalPts / totalMin;
}

/**
 * Computes trailing average minutes over the most recent `windowSize` games
 * from an oldest -> newest sorted array.
 * When `allowPartialFallback` is true and fewer than `windowSize` games exist,
 * averages all available games so common-sample comparisons remain intact.
 */
export function computeTrailingMinutesAverage(
  priorGamesOldestFirst: readonly EligiblePlayerGame[],
  windowSize: number,
  options: { allowPartialFallback?: boolean } = {}
): TrailingMinutesResult {
  const len = priorGamesOldestFirst.length;
  if (windowSize <= 0 || len === 0) {
    return { value: null, gamesUsed: 0, usedFallback: false };
  }
  const allowPartialFallback = Boolean(options.allowPartialFallback);
  if (len < windowSize && !allowPartialFallback) {
    return { value: null, gamesUsed: 0, usedFallback: false };
  }
  const usedFallback = len < windowSize;
  const start = usedFallback ? 0 : len - windowSize;
  const gamesUsed = len - start;
  let sum = 0;
  for (let i = start; i < len; i++) {
    sum += priorGamesOldestFirst[i].min;
  }
  return {
    value: sum / gamesUsed,
    gamesUsed,
    usedFallback,
  };
}

/** Computes strict full-window season-to-date, last-5, last-10, and last-20 minute averages. */
export function computeSeasonMinutesWindowAverages(
  seasonPriorGamesOldestFirst: readonly EligiblePlayerGame[]
): SeasonMinutesWindowAverages | null {
  const seasonToDate = computeMean(seasonPriorGamesOldestFirst.map((g) => g.min));
  if (seasonToDate === null) return null;
  return {
    seasonToDate,
    last5: computeTrailingMinutesAverage(seasonPriorGamesOldestFirst, 5).value,
    last10: computeTrailingMinutesAverage(seasonPriorGamesOldestFirst, 10).value,
    last20: computeTrailingMinutesAverage(seasonPriorGamesOldestFirst, 20).value,
  };
}

/** Estimates expected playing time strictly from same-season prior eligible games. */
export function estimateExpectedMinutes(
  seasonPriorGamesOldestFirst: readonly EligiblePlayerGame[],
  config: Pick<ExpectedMinutesModelConfig, 'estimator' | 'weights'>
): ExpectedMinutesEstimate | null {
  const windows = computeSeasonMinutesWindowAverages(seasonPriorGamesOldestFirst);
  if (!windows) return null;

  const notes: string[] = [];
  if (config.estimator === 'season_to_date') {
    return {
      expectedMinutes: windows.seasonToDate,
      seasonAvgMinutes: windows.seasonToDate,
      windows,
      usedFallback: false,
      unavailableWindows: [],
      notes,
    };
  }

  if (config.estimator === 'last5' || config.estimator === 'last10' || config.estimator === 'last20') {
    const windowSize =
      config.estimator === 'last5' ? 5 : config.estimator === 'last10' ? 10 : 20;
    const trailing = computeTrailingMinutesAverage(seasonPriorGamesOldestFirst, windowSize, {
      allowPartialFallback: true,
    });
    if (trailing.value === null) return null;
    if (trailing.usedFallback) {
      notes.push(
        `Fallback to all ${trailing.gamesUsed} available same-season prior game(s) (fewer than ${windowSize}).`
      );
    }
    return {
      expectedMinutes: trailing.value,
      seasonAvgMinutes: windows.seasonToDate,
      windows,
      usedFallback: trailing.usedFallback,
      unavailableWindows: trailing.usedFallback ? [config.estimator] : [],
      notes,
    };
  }

  // Weighted estimator: re-normalize strictly across available positive-weight windows.
  const weights = config.weights;
  if (!weights) return null;
  validateMinutesWeights(weights);

  const candidates: Array<{
    key: keyof WeightedAverageConfig;
    value: number | null;
    weight: number;
  }> = [
    { key: 'seasonToDate', value: windows.seasonToDate, weight: weights.seasonToDate },
    { key: 'last5', value: windows.last5, weight: weights.last5 },
    { key: 'last10', value: windows.last10, weight: weights.last10 },
    { key: 'last20', value: windows.last20, weight: weights.last20 },
  ];

  let activeWeightSum = 0;
  let weightedSum = 0;
  const unavailableWindows: string[] = [];

  for (const c of candidates) {
    if (c.weight <= 0) continue;
    if (c.value === null) {
      unavailableWindows.push(c.key);
      continue;
    }
    activeWeightSum += c.weight;
    weightedSum += c.weight * c.value;
  }

  // If fewer than 5 games exist and seasonToDate had weight 0, fall back to available STD minutes.
  if (activeWeightSum <= 0) {
    notes.push(
      `Fallback to season-to-date minutes (${seasonPriorGamesOldestFirst.length} prior game(s); weighted windows unavailable).`
    );
    return {
      expectedMinutes: windows.seasonToDate,
      seasonAvgMinutes: windows.seasonToDate,
      windows,
      usedFallback: true,
      unavailableWindows,
      notes,
    };
  }

  if (unavailableWindows.length > 0) {
    notes.push(
      `Re-normalized expected-minutes weights over available windows (unavailable: ${unavailableWindows.join(', ')}).`
    );
  }

  return {
    expectedMinutes: weightedSum / activeWeightSum,
    seasonAvgMinutes: windows.seasonToDate,
    windows,
    usedFallback: unavailableWindows.length > 0,
    unavailableWindows,
    notes,
  };
}

/**
 * Translates expected minutes and total-weighted Season PPM into predicted points
 * using damped adjustment around the season-average points benchmark:
 *
 *   predictedPoints = seasonAvgPts + alpha * (expectedMinutes * seasonPPM - seasonAvgPts)
 */
export function computeDampedMinutesProjection(input: {
  seasonAvgPts: number;
  seasonPpm: number;
  expectedMinutes: number;
  alpha: number;
}): DampedMinutesProjection | null {
  const { seasonAvgPts, seasonPpm, expectedMinutes, alpha } = input;
  if (
    !Number.isFinite(seasonAvgPts) ||
    seasonAvgPts < 0 ||
    !Number.isFinite(seasonPpm) ||
    seasonPpm < 0 ||
    !Number.isFinite(expectedMinutes) ||
    expectedMinutes <= 0 ||
    !Number.isFinite(alpha) ||
    alpha < 0 ||
    alpha > 1
  ) {
    return null;
  }
  const rawScaledPoints = expectedMinutes * seasonPpm;
  const rawDelta = rawScaledPoints - seasonAvgPts;
  const appliedDelta = alpha * rawDelta;
  const predictedPoints = Math.max(0, seasonAvgPts + appliedDelta);
  if (!Number.isFinite(predictedPoints)) return null;
  return {
    rawScaledPoints,
    rawDelta,
    appliedDelta,
    predictedPoints,
  };
}

/**
 * Generic pure TypeScript factory for an expected-minutes experimental model.
 * Produces a frozen PointsPredictionModel with deterministic configHash.
 */
export function createExpectedMinutesModel(
  config: ExpectedMinutesModelConfig
): PointsPredictionModel {
  validateExpectedMinutesModelConfig(config);

  const id = config.id.trim();
  const name = config.name.trim();
  const version = config.version.trim();
  const fallback = config.fallback ?? 'available_window';
  const normalizedWeights = config.weights
    ? {
        seasonToDate: config.weights.seasonToDate,
        last5: config.weights.last5,
        last10: config.weights.last10,
        last20: config.weights.last20,
      }
    : undefined;

  const frozenSnapshot = deepFreeze<Record<string, unknown>>({
    family: 'claude_exp_minutes',
    minutesEstimator: config.estimator,
    ...(normalizedWeights ? { weights: normalizedWeights } : {}),
    alpha: config.alpha,
    rateSource: 'season_total_ppm',
    formula: 'season_avg_pts + alpha * (expected_minutes * season_ppm - season_avg_pts)',
    sameSeasonOnly: true,
    fallback,
    renormalization:
      config.estimator === 'weighted' ? 'available_positive_windows' : 'not_applicable',
  });

  const configHash = computeModelConfigHash({ id, version, config: frozenSnapshot });
  const defaultDescription =
    config.estimator === 'weighted' && normalizedWeights
      ? `Expected minutes (STD=${normalizedWeights.seasonToDate}, L5=${normalizedWeights.last5}, L10=${normalizedWeights.last10}, L20=${normalizedWeights.last20}) × total-weighted Season PPM with damping alpha=${config.alpha}.`
      : `Expected minutes (${config.estimator}) × total-weighted Season PPM with damping alpha=${config.alpha}.`;
  const description = config.description?.trim() || defaultDescription;

  return Object.freeze({
    id,
    name,
    version,
    description,
    config: frozenSnapshot,
    configHash,
    predict(context: PredictionContext): PointsPredictionOutput | null {
      const priorGames = context.seasonPriorGames;
      if (!priorGames.length) return null;

      const seasonAvgPts = computeMean(priorGames.map((g) => g.pts));
      const seasonPpm = computeTotalWeightedSeasonPpm(priorGames);
      const minutesEst = estimateExpectedMinutes(priorGames, {
        estimator: config.estimator,
        weights: normalizedWeights,
      });

      if (seasonAvgPts === null || seasonPpm === null || minutesEst === null) {
        return null;
      }

      const projection = computeDampedMinutesProjection({
        seasonAvgPts,
        seasonPpm,
        expectedMinutes: minutesEst.expectedMinutes,
        alpha: config.alpha,
      });
      if (!projection) return null;

      const adjustments: PointsPredictionAdjustment[] = [
        {
          id: 'expected_minutes',
          label: 'Expected minutes adjustment',
          value: minutesEst.expectedMinutes,
          applied: config.alpha > 0,
          status: config.alpha > 0 ? 'applied' : 'not_applied',
          note: `estimator=${config.estimator}, expMin=${minutesEst.expectedMinutes.toFixed(2)}, seasonMin=${minutesEst.seasonAvgMinutes.toFixed(2)}, seasonPPM=${seasonPpm.toFixed(4)}, alpha=${config.alpha}, ptsDelta=${projection.appliedDelta >= 0 ? '+' : ''}${projection.appliedDelta.toFixed(3)}.`,
        },
      ];

      const notes = [
        `Expected minutes=${minutesEst.expectedMinutes.toFixed(2)} vs season avg=${minutesEst.seasonAvgMinutes.toFixed(2)} (seasonPPM=${seasonPpm.toFixed(4)}, alpha=${config.alpha}, delta=${projection.appliedDelta >= 0 ? '+' : ''}${projection.appliedDelta.toFixed(3)} pts).`,
        ...minutesEst.notes,
      ];

      return {
        predictedPoints: projection.predictedPoints,
        baseProjection: seasonAvgPts,
        priorGamesUsed: priorGames.length,
        seasonPriorGamesUsed: priorGames.length,
        adjustments,
        notes,
      };
    },
  });
}

// ============================================================================
// Eight separate, immutable experimental model factories
// ============================================================================

/** Variant 1: Last 5 games minutes average × Season PPM (alpha = 1.0). */
export function createExpectedMinutesLast5Model(): PointsPredictionModel {
  return createExpectedMinutesModel({
    id: 'claude_exp_minutes_l5',
    name: 'Claude Exp: Minutes L5',
    version: '1.0.0-l5',
    estimator: 'last5',
    alpha: 1.0,
    fallback: 'available_window',
  });
}

/** Variant 2: Last 10 games minutes average × Season PPM (alpha = 1.0). */
export function createExpectedMinutesLast10Model(): PointsPredictionModel {
  return createExpectedMinutesModel({
    id: 'claude_exp_minutes_l10',
    name: 'Claude Exp: Minutes L10',
    version: '1.0.0-l10',
    estimator: 'last10',
    alpha: 1.0,
    fallback: 'available_window',
  });
}

/** Variant 3: Last 20 games minutes average × Season PPM (alpha = 1.0). */
export function createExpectedMinutesLast20Model(): PointsPredictionModel {
  return createExpectedMinutesModel({
    id: 'claude_exp_minutes_l20',
    name: 'Claude Exp: Minutes L20',
    version: '1.0.0-l20',
    estimator: 'last20',
    alpha: 1.0,
    fallback: 'available_window',
  });
}

/** Variant 4: Season minutes average × Season PPM (sanity check; matches season_average v1.0.0). */
export function createExpectedMinutesSeasonModel(): PointsPredictionModel {
  return createExpectedMinutesModel({
    id: 'claude_exp_minutes_std',
    name: 'Claude Exp: Minutes STD (Sanity Check)',
    version: '1.0.0-std',
    estimator: 'season_to_date',
    alpha: 1.0,
    fallback: 'available_window',
    description:
      'Sanity-check model using season-to-date average minutes × total-weighted Season PPM (alpha=1.0). Must match Season Average v1.0.0 identically.',
  });
}

/** Variant 5: Recency-weighted minutes (STD 0.20 / L5 0.40 / L10 0.25 / L20 0.15), alpha = 1.0. */
export function createExpectedMinutesWeightedModel(): PointsPredictionModel {
  return createExpectedMinutesModel({
    id: 'claude_exp_minutes_weighted',
    name: 'Claude Exp: Minutes Weighted (a=1.0)',
    version: '1.0.0-weighted',
    estimator: 'weighted',
    weights: { ...EXPECTED_MINUTES_RECENCY_WEIGHTS },
    alpha: 1.0,
    fallback: 'available_window',
  });
}

/** Variant 6: Recency-weighted minutes (STD 0.20 / L5 0.40 / L10 0.25 / L20 0.15), alpha = 0.75. */
export function createExpectedMinutesWeightedD75Model(): PointsPredictionModel {
  return createExpectedMinutesModel({
    id: 'claude_exp_minutes_weighted_d75',
    name: 'Claude Exp: Minutes Weighted (a=0.75)',
    version: '1.0.0-weighted-d75',
    estimator: 'weighted',
    weights: { ...EXPECTED_MINUTES_RECENCY_WEIGHTS },
    alpha: 0.75,
    fallback: 'available_window',
  });
}

/** Variant 7: Recency-weighted minutes (STD 0.20 / L5 0.40 / L10 0.25 / L20 0.15), alpha = 0.50. */
export function createExpectedMinutesWeightedD50Model(): PointsPredictionModel {
  return createExpectedMinutesModel({
    id: 'claude_exp_minutes_weighted_d50',
    name: 'Claude Exp: Minutes Weighted (a=0.50)',
    version: '1.0.0-weighted-d50',
    estimator: 'weighted',
    weights: { ...EXPECTED_MINUTES_RECENCY_WEIGHTS },
    alpha: 0.5,
    fallback: 'available_window',
  });
}

/** Variant 8: Equal-weight control (STD 0.25 / L5 0.25 / L10 0.25 / L20 0.25), alpha = 1.0. */
export function createExpectedMinutesWeightedEqualModel(): PointsPredictionModel {
  return createExpectedMinutesModel({
    id: 'claude_exp_minutes_weighted_eq',
    name: 'Claude Exp: Minutes Weighted Equal Control',
    version: '1.0.0-weighted-eq',
    estimator: 'weighted',
    weights: { ...EXPECTED_MINUTES_EQUAL_WEIGHTS },
    alpha: 1.0,
    fallback: 'available_window',
    description:
      'Equal-weight control (STD=0.25, L5=0.25, L10=0.25, L20=0.25) × total-weighted Season PPM (alpha=1.0) to test whether recency weighting outperforms uniform weighting.',
  });
}

/** Returns all eight experimental expected-minutes models in canonical order. */
export function createAllExpectedMinutesModels(): PointsPredictionModel[] {
  return [
    createExpectedMinutesLast5Model(),
    createExpectedMinutesLast10Model(),
    createExpectedMinutesLast20Model(),
    createExpectedMinutesSeasonModel(),
    createExpectedMinutesWeightedModel(),
    createExpectedMinutesWeightedD75Model(),
    createExpectedMinutesWeightedD50Model(),
    createExpectedMinutesWeightedEqualModel(),
  ];
}
