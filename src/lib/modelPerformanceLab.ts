import type { HistoryPlayerGameLogItem } from '../types';
import type { ParsedPlayerStatus } from './espnBoxscoreParser';

/**
 * Standalone Stage 1 Model Performance Lab engine.
 *
 * Strictly isolated experimental research module:
 * - Does NOT modify or invoke live prediction, odds, betting, settlement, or notification logic.
 * - Does NOT read or write Cloudflare D1 databases.
 * - Evaluates numerical NBA player points projections chronologically with zero future/target leakage.
 */

export const DEFAULT_MIN_PRIOR_GAMES = 5;
export const DEFAULT_SMALL_SAMPLE_THRESHOLD = 30;
export const DEFAULT_GROUP_SMALL_SAMPLE_THRESHOLD = 20;
export const DEFAULT_MEANINGFUL_MAE_DIFF_THRESHOLD = 0.25;

export const DEFAULT_WEIGHTED_AVERAGE_CONFIG: Readonly<WeightedAverageConfig> = Object.freeze({
  seasonToDate: 0.25,
  last5: 0.25,
  last10: 0.25,
  last20: 0.25,
});

const BOUNDARY_EPSILON = 1e-9;

export type ExclusionReasonCode =
  | 'missing_player_id'
  | 'missing_event_id'
  | 'invalid_season_year'
  | 'invalid_timestamp'
  | 'game_not_completed'
  | 'player_dnp'
  | 'player_status_unknown'
  | 'incomplete_stats'
  | 'missing_or_invalid_pts'
  | 'missing_or_invalid_min'
  | 'duplicate_identical_deduped'
  | 'duplicate_conflicting_event';

/**
 * Canonical input shape for historical player-game evaluation.
 * Composes existing HistoryPlayerGameLogItem fields where practical instead of redefining them.
 */
export interface HistoricalPlayerGameInput
  extends Pick<
    HistoryPlayerGameLogItem,
    | 'eventId'
    | 'gameDateUtc'
    | 'seasonYear'
    | 'playerStatus'
    | 'min'
    | 'pts'
  > {
  playerId: string;
  playerName?: string | null;
  gameDate?: string | null;
  /** Optional pre-parsed UTC epoch ms; parsed strictly from gameDateUtc when omitted. */
  gameTimestampMs?: number | null;
  seasonType?: HistoryPlayerGameLogItem['seasonType'] | null;
  teamId?: string | null;
  oppTeamId?: string | null;
  isHome?: boolean | null;
  /** Must be strictly true for completed official games (matches hist_games.completed = 1). */
  gameCompleted: boolean | null;
  didNotPlay?: boolean | null;
  /** Matches hist_player_game_stats.stats_complete = 1. */
  statsComplete: boolean | null;
  /** Optional stricter completeness flag matching hist_player_game_stats.values_complete = 1. */
  valuesComplete?: boolean | null;
  /** Optional experimental feature placeholders (NOT applied by Claude Experimental in Stage 1). */
  opponentDefenseAdj?: number | null;
  missingTeammateAdj?: number | null;
  expectedMinutes?: number | null;
}

export interface EligiblePlayerGame {
  playerId: string;
  playerName: string | null;
  eventId: string;
  gameDateUtc: string;
  gameDate: string;
  timestampMs: number;
  seasonYear: number;
  seasonLabel: string;
  seasonType: HistoryPlayerGameLogItem['seasonType'] | null;
  teamId: string | null;
  oppTeamId: string | null;
  isHome: boolean | null;
  playerStatus: 'played';
  min: number;
  pts: number;
  opponentDefenseAdj: number | null;
  missingTeammateAdj: number | null;
  expectedMinutes: number | null;
}

export interface ExcludedGameRecord {
  playerId: string | null;
  eventId: string | null;
  seasonYear: number | null;
  gameDateUtc: string | null;
  reason: ExclusionReasonCode;
  detail: string;
}

export interface PreparedHistoryResult {
  eligibleByPlayer: Map<string, EligiblePlayerGame[]>;
  eligibleCount: number;
  excluded: ExcludedGameRecord[];
  exclusionCounts: Partial<Record<ExclusionReasonCode, number>>;
}

/**
 * Target game metadata exposed to prediction models.
 * Actual boxscore outcomes (pts, min) are intentionally omitted to prevent leakage.
 */
export interface TargetGameFeatures {
  playerId: string;
  playerName: string | null;
  eventId: string;
  gameDateUtc: string;
  gameDate: string;
  timestampMs: number;
  seasonYear: number;
  seasonLabel: string;
  seasonType: HistoryPlayerGameLogItem['seasonType'] | null;
  teamId: string | null;
  oppTeamId: string | null;
  isHome: boolean | null;
  opponentDefenseAdj: number | null;
  missingTeammateAdj: number | null;
  expectedMinutes: number | null;
}

export interface PointsPredictionAdjustment {
  id: 'opponent_defense' | 'missing_teammate' | 'expected_minutes';
  label: string;
  value: number | null;
  applied: boolean;
  status: 'not_applied' | 'unavailable';
  note: string;
}

export interface SeasonWindowAverages {
  seasonToDate: number;
  last5: number | null;
  last10: number | null;
  last20: number | null;
}

export interface PointsPredictionOutput {
  predictedPoints: number;
  baseProjection: number;
  priorGamesUsed: number;
  seasonPriorGamesUsed: number;
  windowAverages?: SeasonWindowAverages;
  adjustments?: PointsPredictionAdjustment[];
  notes?: string[];
}

export interface PredictionContext {
  playerId: string;
  playerName: string | null;
  targetGame: Readonly<TargetGameFeatures>;
  /** Strictly prior eligible games across all seasons, ordered oldest -> newest. */
  priorGames: readonly EligiblePlayerGame[];
  /** Strictly prior eligible games in the same seasonYear, ordered oldest -> newest. */
  seasonPriorGames: readonly EligiblePlayerGame[];
}

export interface PointsPredictionModel {
  readonly id: string;
  readonly name: string;
  readonly version: string;
  readonly description: string;
  predict(context: PredictionContext): PointsPredictionOutput | null;
}

export interface WeightedAverageConfig {
  seasonToDate: number;
  last5: number;
  last10: number;
  last20: number;
}

export interface PredictionRecord {
  modelId: string;
  modelName: string;
  modelVersion: string;
  playerId: string;
  playerName: string | null;
  eventId: string;
  gameDateUtc: string;
  gameDate: string;
  timestampMs: number;
  seasonYear: number;
  seasonLabel: string;
  targetKey: string;
  priorGamesAvailable: number;
  seasonPriorGamesAvailable: number;
  predictedPoints: number;
  baseProjection: number;
  actualPoints: number;
  /** Signed error: predictedPoints - actualPoints (positive = over-prediction, negative = under-prediction). */
  error: number;
  absError: number;
  pointsBandKey: PointsBandKey;
  pointsBandLabel: string;
  adjustments?: PointsPredictionAdjustment[];
  windowAverages?: SeasonWindowAverages;
  notes?: string[];
}

export type PointsBandKey =
  | 'under_10'
  | '10_to_14_9'
  | '15_to_19_9'
  | '20_to_24_9'
  | '25_plus';

export interface PointsBandDefinition {
  key: PointsBandKey;
  label: string;
  minInclusive: number;
  maxExclusive: number;
}

export const POINTS_BAND_DEFINITIONS: readonly PointsBandDefinition[] = Object.freeze([
  { key: 'under_10', label: 'Under 10 pts', minInclusive: 0, maxExclusive: 10 },
  { key: '10_to_14_9', label: '10.0–14.9 pts', minInclusive: 10, maxExclusive: 15 },
  { key: '15_to_19_9', label: '15.0–19.9 pts', minInclusive: 15, maxExclusive: 20 },
  { key: '20_to_24_9', label: '20.0–24.9 pts', minInclusive: 20, maxExclusive: 25 },
  { key: '25_plus', label: '25.0+ pts', minInclusive: 25, maxExclusive: Number.POSITIVE_INFINITY },
]);

export interface AccuracyMetrics {
  predictionCount: number;
  /** Mean absolute error: average |predicted - actual|. Lower is closer. */
  mae: number | null;
  /** Mean signed error: average (predicted - actual). Positive = over-predict, negative = under-predict. */
  meanBias: number | null;
  /** Percentage of predictions with |predicted - actual| <= 3 points (0–100). */
  within3Pct: number | null;
  /** Percentage of predictions with |predicted - actual| <= 5 points (0–100). */
  within5Pct: number | null;
  /** Percentage of predictions with |predicted - actual| <= 10 points (0–100). */
  within10Pct: number | null;
  smallSample: boolean;
  smallSampleThreshold: number;
  smallSampleWarning: string | null;
}

export interface GroupedMetricsRow extends AccuracyMetrics {
  key: string;
  label: string;
}

export interface PlayerMetricsRow extends GroupedMetricsRow {
  playerId: string;
  playerName: string | null;
}

export interface SeasonMetricsRow extends GroupedMetricsRow {
  seasonYear: number;
  seasonLabel: string;
}

export interface ModelEvaluationReport {
  modelId: string;
  modelName: string;
  modelVersion: string;
  description: string;
  commonSampleCount: number;
  totalPredictionCount: number;
  uniquePlayersInCommonSample: number;
  commonSample: AccuracyMetrics;
  allAvailable: AccuracyMetrics;
  bySeason: SeasonMetricsRow[];
  byPlayer: PlayerMetricsRow[];
  byPointsBand: GroupedMetricsRow[];
}

export interface EvaluationConfig {
  /** Minimum eligible prior games required before generating a prediction (default: 5). */
  minPriorGames?: number;
  /** Whether minPriorGames counts same-season prior games (default) or all prior games. */
  minPriorGamesScope?: 'season' | 'overall';
  /** Threshold below which overall model metrics are flagged as small sample (default: 30). */
  smallSampleThreshold?: number;
  /** Threshold below which season/player/band groups are flagged as small sample (default: 20). */
  groupSmallSampleThreshold?: number;
  /** Minimum MAE difference required before noting a meaningful separation (default: 0.25 pts). */
  meaningfulMaeDiffThreshold?: number;
}

export interface SkippedTargetRecord {
  playerId: string;
  eventId: string;
  seasonYear: number;
  gameDateUtc: string;
  priorGamesAvailable: number;
  seasonPriorGamesAvailable: number;
  requiredMinPriorGames: number;
  reason: 'insufficient_prior_games';
}

export interface PlayerHistorySummary {
  playerId: string;
  playerName: string | null;
  eligibleGames: number;
  evaluableGames: number;
  skippedInsufficientHistory: number;
}

export interface ComparisonSummary {
  totalInputRecords: number;
  totalEligibleRecords: number;
  totalExcludedRecords: number;
  exclusionCounts: Partial<Record<ExclusionReasonCode, number>>;
  totalPlayersSeen: number;
  playersWithEvaluations: number;
  insufficientHistoryPlayers: PlayerHistorySummary[];
  commonTargetGamesCount: number;
  commonUniquePlayersCount: number;
  /** True when the common sample is too small to draw reliable model conclusions. */
  commonSampleIsSmall: boolean;
  /** Gap in MAE between the lowest-MAE model and second-lowest-MAE model on common games. */
  topTwoMaeGap: number | null;
  /** Whether a single clear leader can be noted given sample size and MAE gap thresholds. */
  meaningfulDifferenceObserved: boolean;
  /** Always populated with a conservative, factual summary note. */
  interpretationNote: string;
}

export interface LiveModelCompatibilityNote {
  modelName: string;
  sourceFile: string;
  producesNumericalPointsProjection: false;
  includedInNumericalComparison: false;
  reason: string;
  existingOutputs: readonly string[];
}

/**
 * Result of inspecting src/lib/analytics.ts (and src/lib/projectionGate.ts) in Stage 1.
 * The existing live engine produces line-hit probabilities and heuristic confidence scores,
 * not numerical player points projections. Do not fabricate a points adapter.
 */
export const EXISTING_LIVE_MODEL_ASSESSMENT: Readonly<LiveModelCompatibilityNote> = Object.freeze({
  modelName: 'Leg-Picker Live Pre-Match Model',
  sourceFile: 'src/lib/analytics.ts',
  producesNumericalPointsProjection: false,
  includedInNumericalComparison: false,
  reason:
    'The existing live model in src/lib/analytics.ts outputs prop-line hit probabilities (computePreMatchModelProb, estimateMultiWinProb) and heuristic 0–100 confidence scores (legScore, confidenceOf), not numerical player points projections. It is therefore omitted from numerical MAE/bias comparison rather than fabricating a points estimate.',
  existingOutputs: Object.freeze([
    'computePreMatchModelProb: Beta-smoothed line hit probability (0.05–0.96)',
    'estimateMultiWinProb: multi-leg win probability percentage',
    'legScore / confidenceOf: heuristic 0–100 confidence score',
    'src/lib/projectionGate.ts: logistic regression line-hit probability classifier',
  ]),
});

export interface ModelComparisonReport {
  generatedAt: string;
  config: Required<EvaluationConfig>;
  liveModelAssessment: Readonly<LiveModelCompatibilityNote>;
  summary: ComparisonSummary;
  /** Sorted by lowest common-sample MAE first (without declaring winners on small/close samples). */
  models: ModelEvaluationReport[];
  commonTargetKeys: string[];
  skippedInsufficientHistory: SkippedTargetRecord[];
  excludedRecords: ExcludedGameRecord[];
  /** Per-model prediction records on the common sample (for auditing/reporting). */
  commonPredictionsByModel: Record<string, PredictionRecord[]>;
  /** Per-model prediction records across all games that model predicted. */
  allPredictionsByModel: Record<string, PredictionRecord[]>;
}

/** Ending-year convention matching worker/history.ts (e.g. 2025 -> "2024-25"). */
export function formatSeasonLabel(seasonYear: number): string {
  const prev = seasonYear - 1;
  const endShort = String(seasonYear).slice(-2).padStart(2, '0');
  return `${prev}-${endShort}`;
}

export function targetKeyOf(playerId: string, eventId: string): string {
  return `${playerId}|${eventId}`;
}

export function pointsBandOf(predictedPoints: number): PointsBandDefinition {
  for (const band of POINTS_BAND_DEFINITIONS) {
    if (predictedPoints >= band.minInclusive && predictedPoints < band.maxExclusive) {
      return band;
    }
  }
  return POINTS_BAND_DEFINITIONS[0];
}

function compareEventIds(a: string, b: string): number {
  const aDigits = /^\d+$/.test(a);
  const bDigits = /^\d+$/.test(b);
  if (aDigits && bDigits) {
    if (a.length !== b.length) return a.length - b.length;
    return a < b ? -1 : a > b ? 1 : 0;
  }
  return a.localeCompare(b);
}

function resolveTimestampMs(input: HistoricalPlayerGameInput): number | null {
  if (input.gameTimestampMs !== undefined && input.gameTimestampMs !== null) {
    return typeof input.gameTimestampMs === 'number' && Number.isFinite(input.gameTimestampMs)
      ? input.gameTimestampMs
      : null;
  }
  if (typeof input.gameDateUtc !== 'string' || !input.gameDateUtc.trim()) {
    return null;
  }
  const parsed = Date.parse(input.gameDateUtc);
  return Number.isFinite(parsed) ? parsed : null;
}

function isValidOptionalFiniteNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function canonicalRecordSignature(input: HistoricalPlayerGameInput, timestampMs: number | null): string {
  return JSON.stringify([
    input.seasonYear ?? null,
    timestampMs,
    input.seasonType ?? null,
    input.teamId ?? null,
    input.oppTeamId ?? null,
    input.isHome ?? null,
    input.gameCompleted ?? null,
    input.playerStatus ?? null,
    input.didNotPlay ?? null,
    input.statsComplete ?? null,
    input.valuesComplete ?? null,
    input.min ?? null,
    input.pts ?? null,
  ]);
}

/**
 * Adapter from the existing Stats Lab / worker HistoryPlayerGameLogItem shape
 * into the standalone engine input shape.
 * Ready for future read-only connection to HISTORY_DB without duplicating types.
 */
export function fromHistoryPlayerGameLog(
  playerId: string,
  playerName: string | null,
  item: HistoryPlayerGameLogItem,
  options: { gameCompleted: boolean | null }
): HistoricalPlayerGameInput {
  return {
    playerId,
    playerName,
    eventId: item.eventId,
    gameDateUtc: item.gameDateUtc,
    gameDate: item.gameDate,
    seasonYear: item.seasonYear,
    seasonType: item.seasonType,
    teamId: item.teamId,
    oppTeamId: item.oppTeamId,
    isHome: item.isHome,
    gameCompleted: options.gameCompleted,
    playerStatus: item.playerStatus as ParsedPlayerStatus,
    didNotPlay: item.didNotPlay,
    statsComplete: item.statsComplete,
    valuesComplete: item.valuesComplete,
    min: item.min,
    pts: item.pts,
  };
}

function validateSingleRecord(
  input: HistoricalPlayerGameInput
): { ok: true; game: EligiblePlayerGame } | { ok: false; record: ExcludedGameRecord } {
  const playerId = typeof input.playerId === 'string' ? input.playerId.trim() : '';
  const eventId = typeof input.eventId === 'string' ? input.eventId.trim() : '';
  const seasonYear =
    typeof input.seasonYear === 'number' && Number.isInteger(input.seasonYear)
      ? input.seasonYear
      : null;
  const gameDateUtc = typeof input.gameDateUtc === 'string' ? input.gameDateUtc.trim() : null;

  const fail = (reason: ExclusionReasonCode, detail: string) => ({
    ok: false as const,
    record: {
      playerId: playerId || null,
      eventId: eventId || null,
      seasonYear,
      gameDateUtc: gameDateUtc || null,
      reason,
      detail,
    },
  });

  if (!playerId) return fail('missing_player_id', 'Player ID is missing or blank.');
  if (!eventId) return fail('missing_event_id', 'Event ID is missing or blank.');
  if (seasonYear === null) {
    return fail('invalid_season_year', 'Season year is missing or not an integer.');
  }

  const timestampMs = resolveTimestampMs(input);
  if (timestampMs === null) {
    return fail('invalid_timestamp', 'Game timestamp is missing or unparseable.');
  }

  if (input.gameCompleted !== true) {
    return fail('game_not_completed', 'Game is not marked completed.');
  }

  if (input.playerStatus === 'dnp' || input.didNotPlay === true) {
    return fail('player_dnp', 'Player did not play (DNP).');
  }

  if (input.playerStatus !== 'played') {
    return fail('player_status_unknown', `Player status is "${String(input.playerStatus)}".`);
  }

  if (input.statsComplete !== true) {
    return fail('incomplete_stats', 'Player boxscore stats are marked incomplete.');
  }

  if (input.valuesComplete !== undefined && input.valuesComplete !== null && input.valuesComplete !== true) {
    return fail('incomplete_stats', 'Player stat values are marked incomplete.');
  }

  if (typeof input.pts !== 'number' || !Number.isFinite(input.pts) || input.pts < 0) {
    return fail('missing_or_invalid_pts', 'Points scored is missing, NaN, or negative.');
  }

  if (typeof input.min !== 'number' || !Number.isFinite(input.min) || input.min <= 0) {
    return fail('missing_or_invalid_min', 'Minutes played is missing, NaN, or not greater than zero.');
  }

  const resolvedUtc = gameDateUtc || new Date(timestampMs).toISOString();
  const resolvedDay =
    typeof input.gameDate === 'string' && input.gameDate.trim()
      ? input.gameDate.trim()
      : resolvedUtc.slice(0, 10);

  return {
    ok: true,
    game: Object.freeze({
      playerId,
      playerName:
        typeof input.playerName === 'string' && input.playerName.trim()
          ? input.playerName.trim()
          : null,
      eventId,
      gameDateUtc: resolvedUtc,
      gameDate: resolvedDay,
      timestampMs,
      seasonYear,
      seasonLabel: formatSeasonLabel(seasonYear),
      seasonType: input.seasonType ?? null,
      teamId: typeof input.teamId === 'string' && input.teamId.trim() ? input.teamId.trim() : null,
      oppTeamId:
        typeof input.oppTeamId === 'string' && input.oppTeamId.trim()
          ? input.oppTeamId.trim()
          : null,
      isHome: typeof input.isHome === 'boolean' ? input.isHome : null,
      playerStatus: 'played' as const,
      min: input.min,
      pts: input.pts,
      opponentDefenseAdj: isValidOptionalFiniteNumber(input.opponentDefenseAdj),
      missingTeammateAdj: isValidOptionalFiniteNumber(input.missingTeammateAdj),
      expectedMinutes: isValidOptionalFiniteNumber(input.expectedMinutes),
    }),
  };
}

/**
 * Validates, deduplicates, filters ineligible rows, and sorts player histories chronologically.
 * - Identical duplicate (playerId, eventId) entries are deduplicated safely (first kept).
 * - Conflicting duplicate (playerId, eventId) entries are quarantined/excluded entirely.
 */
export function prepareHistoricalGames(
  records: readonly HistoricalPlayerGameInput[]
): PreparedHistoryResult {
  const excluded: ExcludedGameRecord[] = [];
  const exclusionCounts: Partial<Record<ExclusionReasonCode, number>> = {};

  const addExcluded = (rec: ExcludedGameRecord) => {
    excluded.push(rec);
    exclusionCounts[rec.reason] = (exclusionCounts[rec.reason] ?? 0) + 1;
  };

  // Group records with valid (playerId, eventId) to detect duplicates before eligibility filtering.
  const grouped = new Map<string, HistoricalPlayerGameInput[]>();

  for (const record of records) {
    const pid = typeof record?.playerId === 'string' ? record.playerId.trim() : '';
    const eid = typeof record?.eventId === 'string' ? record.eventId.trim() : '';
    if (!pid) {
      addExcluded({
        playerId: null,
        eventId: eid || null,
        seasonYear: typeof record?.seasonYear === 'number' ? record.seasonYear : null,
        gameDateUtc: typeof record?.gameDateUtc === 'string' ? record.gameDateUtc : null,
        reason: 'missing_player_id',
        detail: 'Player ID is missing or blank.',
      });
      continue;
    }
    if (!eid) {
      addExcluded({
        playerId: pid,
        eventId: null,
        seasonYear: typeof record?.seasonYear === 'number' ? record.seasonYear : null,
        gameDateUtc: typeof record?.gameDateUtc === 'string' ? record.gameDateUtc : null,
        reason: 'missing_event_id',
        detail: 'Event ID is missing or blank.',
      });
      continue;
    }
    const key = targetKeyOf(pid, eid);
    const list = grouped.get(key);
    if (list) list.push(record);
    else grouped.set(key, [record]);
  }

  const eligibleByPlayer = new Map<string, EligiblePlayerGame[]>();
  let eligibleCount = 0;

  for (const group of grouped.values()) {
    let selected: HistoricalPlayerGameInput;
    if (group.length === 1) {
      selected = group[0];
    } else {
      const signatures = group.map((g) => canonicalRecordSignature(g, resolveTimestampMs(g)));
      const allIdentical = signatures.every((sig) => sig === signatures[0]);
      if (!allIdentical) {
        for (const item of group) {
          addExcluded({
            playerId: item.playerId.trim(),
            eventId: item.eventId.trim(),
            seasonYear:
              typeof item.seasonYear === 'number' && Number.isInteger(item.seasonYear)
                ? item.seasonYear
                : null,
            gameDateUtc: typeof item.gameDateUtc === 'string' ? item.gameDateUtc.trim() : null,
            reason: 'duplicate_conflicting_event',
            detail: `Found ${group.length} conflicting records for the same player and event ID; excluded all copies.`,
          });
        }
        continue;
      }
      selected = group[0];
      for (let i = 1; i < group.length; i++) {
        const dup = group[i];
        addExcluded({
          playerId: dup.playerId.trim(),
          eventId: dup.eventId.trim(),
          seasonYear:
            typeof dup.seasonYear === 'number' && Number.isInteger(dup.seasonYear)
              ? dup.seasonYear
              : null,
          gameDateUtc: typeof dup.gameDateUtc === 'string' ? dup.gameDateUtc.trim() : null,
          reason: 'duplicate_identical_deduped',
          detail: 'Duplicate identical record for same player and event ID; retained first copy.',
        });
      }
    }

    const validated = validateSingleRecord(selected);
    if (!validated.ok) {
      addExcluded(validated.record);
      continue;
    }

    const arr = eligibleByPlayer.get(validated.game.playerId);
    if (arr) arr.push(validated.game);
    else eligibleByPlayer.set(validated.game.playerId, [validated.game]);
    eligibleCount++;
  }

  for (const games of eligibleByPlayer.values()) {
    games.sort((a, b) =>
      a.timestampMs !== b.timestampMs ? a.timestampMs - b.timestampMs : compareEventIds(a.eventId, b.eventId)
    );
  }

  return {
    eligibleByPlayer,
    eligibleCount,
    excluded,
    exclusionCounts,
  };
}

/** Arithmetic mean of a non-empty finite numeric array. Returns null when empty. */
export function computeMean(values: readonly number[]): number | null {
  if (!values.length) return null;
  let sum = 0;
  for (let i = 0; i < values.length; i++) {
    sum += values[i];
  }
  return sum / values.length;
}

/**
 * Trailing average over the most recent `windowSize` games from an oldest->newest sorted array.
 * Returns null if fewer than `windowSize` games are available.
 */
export function computeTrailingAverage(
  priorGamesOldestFirst: readonly EligiblePlayerGame[],
  windowSize: number
): number | null {
  if (windowSize <= 0 || priorGamesOldestFirst.length < windowSize) {
    return null;
  }
  let sum = 0;
  const start = priorGamesOldestFirst.length - windowSize;
  for (let i = start; i < priorGamesOldestFirst.length; i++) {
    sum += priorGamesOldestFirst[i].pts;
  }
  return sum / windowSize;
}

/** Computes season-to-date, last-5, last-10, and last-20 averages from same-season prior games. */
export function computeSeasonWindowAverages(
  seasonPriorGamesOldestFirst: readonly EligiblePlayerGame[]
): SeasonWindowAverages | null {
  const seasonToDate = computeMean(seasonPriorGamesOldestFirst.map((g) => g.pts));
  if (seasonToDate === null) return null;
  return {
    seasonToDate,
    last5: computeTrailingAverage(seasonPriorGamesOldestFirst, 5),
    last10: computeTrailingAverage(seasonPriorGamesOldestFirst, 10),
    last20: computeTrailingAverage(seasonPriorGamesOldestFirst, 20),
  };
}

export function validateWeightedAverageConfig(config: WeightedAverageConfig): void {
  const entries = Object.entries(config) as Array<[keyof WeightedAverageConfig, number]>;
  let sum = 0;
  for (const [key, value] of entries) {
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
      throw new Error(`Invalid weighted average weight for "${key}": must be a finite number >= 0.`);
    }
    sum += value;
  }
  if (sum <= 0) {
    throw new Error('Invalid weighted average configuration: at least one weight must be > 0.');
  }
}

/**
 * Model 1: Season Average (Claude baseline formula).
 * Averages points across all eligible prior games in the current season.
 */
export function createSeasonAverageModel(): PointsPredictionModel {
  return {
    id: 'season_average',
    name: 'Season Average',
    version: '1.0.0',
    description: 'Mean points across all eligible prior games in the same season.',
    predict(context: PredictionContext): PointsPredictionOutput | null {
      const seasonAvg = computeMean(context.seasonPriorGames.map((g) => g.pts));
      if (seasonAvg === null) return null;
      return {
        predictedPoints: seasonAvg,
        baseProjection: seasonAvg,
        priorGamesUsed: context.seasonPriorGames.length,
        seasonPriorGamesUsed: context.seasonPriorGames.length,
      };
    },
  };
}

/**
 * Model 2: Weighted Average.
 * Combines season-to-date, last 5, last 10, and last 20 game averages using configurable weights.
 * When a longer rolling window is not yet available for the season, weights are re-normalized
 * strictly across available windows that carry positive weight.
 */
export function createWeightedAverageModel(
  config: Partial<WeightedAverageConfig> = {}
): PointsPredictionModel {
  const resolved: WeightedAverageConfig = {
    seasonToDate: config.seasonToDate ?? DEFAULT_WEIGHTED_AVERAGE_CONFIG.seasonToDate,
    last5: config.last5 ?? DEFAULT_WEIGHTED_AVERAGE_CONFIG.last5,
    last10: config.last10 ?? DEFAULT_WEIGHTED_AVERAGE_CONFIG.last10,
    last20: config.last20 ?? DEFAULT_WEIGHTED_AVERAGE_CONFIG.last20,
  };
  validateWeightedAverageConfig(resolved);

  return {
    id: 'weighted_average',
    name: 'Weighted Average',
    version: '1.0.0',
    description: `Configurable weighted blend (STD=${resolved.seasonToDate}, L5=${resolved.last5}, L10=${resolved.last10}, L20=${resolved.last20}), re-normalized over available same-season windows.`,
    predict(context: PredictionContext): PointsPredictionOutput | null {
      const windows = computeSeasonWindowAverages(context.seasonPriorGames);
      if (!windows) return null;

      const candidates: Array<{ key: keyof WeightedAverageConfig; value: number | null; weight: number }> = [
        { key: 'seasonToDate', value: windows.seasonToDate, weight: resolved.seasonToDate },
        { key: 'last5', value: windows.last5, weight: resolved.last5 },
        { key: 'last10', value: windows.last10, weight: resolved.last10 },
        { key: 'last20', value: windows.last20, weight: resolved.last20 },
      ];

      let activeWeightSum = 0;
      let weightedSum = 0;
      const unavailablePositiveWindows: string[] = [];

      for (const c of candidates) {
        if (c.weight <= 0) continue;
        if (c.value === null) {
          unavailablePositiveWindows.push(c.key);
          continue;
        }
        activeWeightSum += c.weight;
        weightedSum += c.weight * c.value;
      }

      if (activeWeightSum <= 0) {
        return null;
      }

      const blended = weightedSum / activeWeightSum;
      const notes =
        unavailablePositiveWindows.length > 0
          ? [`Re-normalized over available windows (unavailable: ${unavailablePositiveWindows.join(', ')}).`]
          : undefined;

      return {
        predictedPoints: blended,
        baseProjection: windows.seasonToDate,
        priorGamesUsed: context.seasonPriorGames.length,
        seasonPriorGamesUsed: context.seasonPriorGames.length,
        windowAverages: windows,
        notes,
      };
    },
  };
}

/**
 * Model 3: Claude Experimental.
 * Uses season-to-date average as the final projection in Stage 1 while recording opponent defense,
 * missing teammate, and expected minutes adjustments separately with applied: false.
 */
export function createClaudeExperimentalModel(): PointsPredictionModel {
  return {
    id: 'claude_experimental',
    name: 'Claude Experimental',
    version: '1.0.0',
    description:
      'Season-to-date base projection with separate unapplied adjustment slots (opponent defense, missing teammate, expected minutes).',
    predict(context: PredictionContext): PointsPredictionOutput | null {
      const seasonAvg = computeMean(context.seasonPriorGames.map((g) => g.pts));
      if (seasonAvg === null) return null;

      const oppAdj = context.targetGame.opponentDefenseAdj;
      const mateAdj = context.targetGame.missingTeammateAdj;
      const minAdj = context.targetGame.expectedMinutes;

      const adjustments: PointsPredictionAdjustment[] = [
        {
          id: 'opponent_defense',
          label: 'Opponent defensive adjustment',
          value: oppAdj,
          applied: false,
          status: oppAdj === null ? 'unavailable' : 'not_applied',
          note:
            oppAdj === null
              ? 'No opponent defensive adjustment supplied for this game.'
              : 'Recorded for research only; not applied to final Stage 1 prediction.',
        },
        {
          id: 'missing_teammate',
          label: 'Missing teammate adjustment',
          value: mateAdj,
          applied: false,
          status: mateAdj === null ? 'unavailable' : 'not_applied',
          note:
            mateAdj === null
              ? 'No missing teammate adjustment supplied for this game.'
              : 'Recorded for research only; not applied to final Stage 1 prediction.',
        },
        {
          id: 'expected_minutes',
          label: 'Expected minutes adjustment',
          value: minAdj,
          applied: false,
          status: minAdj === null ? 'unavailable' : 'not_applied',
          note:
            minAdj === null
              ? 'No expected minutes adjustment supplied for this game.'
              : 'Recorded for research only; not applied to final Stage 1 prediction.',
        },
      ];

      return {
        predictedPoints: seasonAvg,
        baseProjection: seasonAvg,
        priorGamesUsed: context.seasonPriorGames.length,
        seasonPriorGamesUsed: context.seasonPriorGames.length,
        adjustments,
      };
    },
  };
}

/** Creates the default Stage 1 model lineup (Models 1, 2, and 3). */
export function createDefaultModels(
  weightedAverageConfig?: Partial<WeightedAverageConfig>
): PointsPredictionModel[] {
  return [
    createSeasonAverageModel(),
    createWeightedAverageModel(weightedAverageConfig),
    createClaudeExperimentalModel(),
  ];
}

/** Computes MAE, signed mean bias, and within-3/5/10 percentage metrics for a set of predictions. */
export function computeAccuracyMetrics(
  records: readonly PredictionRecord[],
  smallSampleThreshold: number = DEFAULT_SMALL_SAMPLE_THRESHOLD
): AccuracyMetrics {
  const n = records.length;
  const smallSample = n < smallSampleThreshold;

  if (n === 0) {
    return {
      predictionCount: 0,
      mae: null,
      meanBias: null,
      within3Pct: null,
      within5Pct: null,
      within10Pct: null,
      smallSample: true,
      smallSampleThreshold,
      smallSampleWarning: `Small sample (0 of ${smallSampleThreshold} minimum recommended predictions).`,
    };
  }

  let sumAbsErr = 0;
  let sumSignedErr = 0;
  let within3 = 0;
  let within5 = 0;
  let within10 = 0;

  for (let i = 0; i < n; i++) {
    const r = records[i];
    sumAbsErr += r.absError;
    sumSignedErr += r.error;
    if (r.absError <= 3 + BOUNDARY_EPSILON) within3++;
    if (r.absError <= 5 + BOUNDARY_EPSILON) within5++;
    if (r.absError <= 10 + BOUNDARY_EPSILON) within10++;
  }

  return {
    predictionCount: n,
    mae: sumAbsErr / n,
    meanBias: sumSignedErr / n,
    within3Pct: (within3 / n) * 100,
    within5Pct: (within5 / n) * 100,
    within10Pct: (within10 / n) * 100,
    smallSample,
    smallSampleThreshold,
    smallSampleWarning: smallSample
      ? `Small sample (${n} predictions; fewer than ${smallSampleThreshold} recommended for reliable comparison).`
      : null,
  };
}

function groupBySeason(
  records: readonly PredictionRecord[],
  groupSmallSampleThreshold: number
): SeasonMetricsRow[] {
  const map = new Map<number, PredictionRecord[]>();
  for (const r of records) {
    const list = map.get(r.seasonYear);
    if (list) list.push(r);
    else map.set(r.seasonYear, [r]);
  }
  return Array.from(map.entries())
    .sort(([a], [b]) => a - b)
    .map(([seasonYear, list]) => {
      const seasonLabel = formatSeasonLabel(seasonYear);
      return {
        key: String(seasonYear),
        label: seasonLabel,
        seasonYear,
        seasonLabel,
        ...computeAccuracyMetrics(list, groupSmallSampleThreshold),
      };
    });
}

function groupByPlayer(
  records: readonly PredictionRecord[],
  groupSmallSampleThreshold: number
): PlayerMetricsRow[] {
  const map = new Map<string, { playerName: string | null; list: PredictionRecord[] }>();
  for (const r of records) {
    const existing = map.get(r.playerId);
    if (existing) {
      if (!existing.playerName && r.playerName) existing.playerName = r.playerName;
      existing.list.push(r);
    } else {
      map.set(r.playerId, { playerName: r.playerName, list: [r] });
    }
  }
  return Array.from(map.entries())
    .map(([playerId, entry]) => {
      const label = entry.playerName ? `${entry.playerName} (${playerId})` : playerId;
      return {
        key: playerId,
        label,
        playerId,
        playerName: entry.playerName,
        ...computeAccuracyMetrics(entry.list, groupSmallSampleThreshold),
      };
    })
    .sort((a, b) => a.label.localeCompare(b.label));
}

function groupByPointsBand(
  records: readonly PredictionRecord[],
  groupSmallSampleThreshold: number
): GroupedMetricsRow[] {
  const map = new Map<PointsBandKey, PredictionRecord[]>();
  for (const r of records) {
    const list = map.get(r.pointsBandKey);
    if (list) list.push(r);
    else map.set(r.pointsBandKey, [r]);
  }
  return POINTS_BAND_DEFINITIONS.filter((band) => (map.get(band.key)?.length ?? 0) > 0).map(
    (band) => ({
      key: band.key,
      label: band.label,
      ...computeAccuracyMetrics(map.get(band.key) ?? [], groupSmallSampleThreshold),
    })
  );
}

function resolveEvaluationConfig(config: EvaluationConfig): Required<EvaluationConfig> {
  const minPriorGames = config.minPriorGames ?? DEFAULT_MIN_PRIOR_GAMES;
  if (!Number.isInteger(minPriorGames) || minPriorGames < 0) {
    throw new Error('minPriorGames must be a non-negative integer.');
  }
  const smallSampleThreshold = config.smallSampleThreshold ?? DEFAULT_SMALL_SAMPLE_THRESHOLD;
  if (!Number.isInteger(smallSampleThreshold) || smallSampleThreshold < 1) {
    throw new Error('smallSampleThreshold must be an integer >= 1.');
  }
  const groupSmallSampleThreshold =
    config.groupSmallSampleThreshold ?? DEFAULT_GROUP_SMALL_SAMPLE_THRESHOLD;
  if (!Number.isInteger(groupSmallSampleThreshold) || groupSmallSampleThreshold < 1) {
    throw new Error('groupSmallSampleThreshold must be an integer >= 1.');
  }
  const meaningfulMaeDiffThreshold =
    config.meaningfulMaeDiffThreshold ?? DEFAULT_MEANINGFUL_MAE_DIFF_THRESHOLD;
  if (typeof meaningfulMaeDiffThreshold !== 'number' || !Number.isFinite(meaningfulMaeDiffThreshold) || meaningfulMaeDiffThreshold < 0) {
    throw new Error('meaningfulMaeDiffThreshold must be a finite number >= 0.');
  }
  return {
    minPriorGames,
    minPriorGamesScope: config.minPriorGamesScope ?? 'season',
    smallSampleThreshold,
    groupSmallSampleThreshold,
    meaningfulMaeDiffThreshold,
  };
}

function assertUniqueModels(models: readonly PointsPredictionModel[]): void {
  if (!models.length) {
    throw new Error('At least one prediction model is required.');
  }
  const seen = new Set<string>();
  for (const model of models) {
    if (!model.id || !model.id.trim()) {
      throw new Error('Every model must define a non-empty id.');
    }
    if (!model.name || !model.name.trim()) {
      throw new Error(`Model "${model.id}" must define a non-empty name.`);
    }
    if (!model.version || !model.version.trim()) {
      throw new Error(`Model "${model.id}" must define a non-empty version.`);
    }
    if (seen.has(model.id)) {
      throw new Error(`Duplicate model id "${model.id}". Model IDs must be unique.`);
    }
    seen.add(model.id);
  }
}

function buildTargetFeatures(game: EligiblePlayerGame): Readonly<TargetGameFeatures> {
  return Object.freeze({
    playerId: game.playerId,
    playerName: game.playerName,
    eventId: game.eventId,
    gameDateUtc: game.gameDateUtc,
    gameDate: game.gameDate,
    timestampMs: game.timestampMs,
    seasonYear: game.seasonYear,
    seasonLabel: game.seasonLabel,
    seasonType: game.seasonType,
    teamId: game.teamId,
    oppTeamId: game.oppTeamId,
    isHome: game.isHome,
    opponentDefenseAdj: game.opponentDefenseAdj,
    missingTeammateAdj: game.missingTeammateAdj,
    expectedMinutes: game.expectedMinutes,
  });
}

/**
 * Runs a strict chronological walk-forward comparison across one or more points prediction models.
 *
 * Leakage guarantees:
 * 1. For target game i, models only receive eligible games strictly preceding game i.
 * 2. Target game actuals (pts, min) are stripped and frozen before calling model.predict().
 * 3. Target game i is appended to prior history only after every model has produced its prediction.
 * 4. Primary comparison metrics are calculated over the common intersection of target games predicted by all models.
 */
export function evaluateModels(
  records: readonly HistoricalPlayerGameInput[],
  models: readonly PointsPredictionModel[] = createDefaultModels(),
  rawConfig: EvaluationConfig = {}
): ModelComparisonReport {
  assertUniqueModels(models);
  const config = resolveEvaluationConfig(rawConfig);
  const prepared = prepareHistoricalGames(records);

  const allPredictionsByModel = new Map<string, PredictionRecord[]>();
  const targetKeysByModel = new Map<string, Set<string>>();
  for (const model of models) {
    allPredictionsByModel.set(model.id, []);
    targetKeysByModel.set(model.id, new Set());
  }

  const skippedInsufficientHistory: SkippedTargetRecord[] = [];
  const playerSummaries: PlayerHistorySummary[] = [];
  const sortedPlayerIds = Array.from(prepared.eligibleByPlayer.keys()).sort();

  for (const playerId of sortedPlayerIds) {
    const games = prepared.eligibleByPlayer.get(playerId) ?? [];
    const priorGames: EligiblePlayerGame[] = [];
    let evaluableGames = 0;
    let skippedForPlayer = 0;
    let latestName: string | null = null;

    for (const targetGame of games) {
      if (targetGame.playerName) latestName = targetGame.playerName;

      const seasonPriorGames = priorGames.filter((g) => g.seasonYear === targetGame.seasonYear);
      const availableForGate =
        config.minPriorGamesScope === 'overall' ? priorGames.length : seasonPriorGames.length;

      if (availableForGate < config.minPriorGames) {
        skippedForPlayer++;
        skippedInsufficientHistory.push({
          playerId,
          eventId: targetGame.eventId,
          seasonYear: targetGame.seasonYear,
          gameDateUtc: targetGame.gameDateUtc,
          priorGamesAvailable: priorGames.length,
          seasonPriorGamesAvailable: seasonPriorGames.length,
          requiredMinPriorGames: config.minPriorGames,
          reason: 'insufficient_prior_games',
        });
        priorGames.push(targetGame);
        continue;
      }

      evaluableGames++;

      const frozenContext: PredictionContext = Object.freeze({
        playerId,
        playerName: targetGame.playerName,
        targetGame: buildTargetFeatures(targetGame),
        priorGames: Object.freeze([...priorGames]),
        seasonPriorGames: Object.freeze([...seasonPriorGames]),
      });

      const key = targetKeyOf(playerId, targetGame.eventId);

      for (const model of models) {
        const output = model.predict(frozenContext);
        if (
          !output ||
          typeof output.predictedPoints !== 'number' ||
          !Number.isFinite(output.predictedPoints) ||
          output.predictedPoints < 0
        ) {
          continue;
        }
        const error = output.predictedPoints - targetGame.pts;
        const absError = Math.abs(error);
        const band = pointsBandOf(output.predictedPoints);

        allPredictionsByModel.get(model.id)?.push({
          modelId: model.id,
          modelName: model.name,
          modelVersion: model.version,
          playerId,
          playerName: targetGame.playerName,
          eventId: targetGame.eventId,
          gameDateUtc: targetGame.gameDateUtc,
          gameDate: targetGame.gameDate,
          timestampMs: targetGame.timestampMs,
          seasonYear: targetGame.seasonYear,
          seasonLabel: targetGame.seasonLabel,
          targetKey: key,
          priorGamesAvailable: priorGames.length,
          seasonPriorGamesAvailable: seasonPriorGames.length,
          predictedPoints: output.predictedPoints,
          baseProjection: output.baseProjection,
          actualPoints: targetGame.pts,
          error,
          absError,
          pointsBandKey: band.key,
          pointsBandLabel: band.label,
          adjustments: output.adjustments,
          windowAverages: output.windowAverages,
          notes: output.notes,
        });
        targetKeysByModel.get(model.id)?.add(key);
      }

      // Append target game ONLY after every model has produced its prediction.
      priorGames.push(targetGame);
    }

    playerSummaries.push({
      playerId,
      playerName: latestName,
      eligibleGames: games.length,
      evaluableGames,
      skippedInsufficientHistory: skippedForPlayer,
    });
  }

  // Compute common target-game intersection across ALL evaluated models.
  const firstModelKeys = targetKeysByModel.get(models[0].id) ?? new Set<string>();
  const commonTargetKeySet = new Set<string>();
  for (const key of firstModelKeys) {
    if (models.every((m) => targetKeysByModel.get(m.id)?.has(key))) {
      commonTargetKeySet.add(key);
    }
  }
  const commonTargetKeys = Array.from(commonTargetKeySet).sort();

  const commonPredictionsRecord: Record<string, PredictionRecord[]> = {};
  const allPredictionsRecord: Record<string, PredictionRecord[]> = {};

  const modelReports: ModelEvaluationReport[] = models.map((model) => {
    const allPreds = allPredictionsByModel.get(model.id) ?? [];
    const commonPreds = allPreds.filter((p) => commonTargetKeySet.has(p.targetKey));
    allPredictionsRecord[model.id] = allPreds;
    commonPredictionsRecord[model.id] = commonPreds;

    const uniquePlayersInCommon = new Set(commonPreds.map((p) => p.playerId)).size;

    return {
      modelId: model.id,
      modelName: model.name,
      modelVersion: model.version,
      description: model.description,
      commonSampleCount: commonPreds.length,
      totalPredictionCount: allPreds.length,
      uniquePlayersInCommonSample: uniquePlayersInCommon,
      commonSample: computeAccuracyMetrics(commonPreds, config.smallSampleThreshold),
      allAvailable: computeAccuracyMetrics(allPreds, config.smallSampleThreshold),
      bySeason: groupBySeason(commonPreds, config.groupSmallSampleThreshold),
      byPlayer: groupByPlayer(commonPreds, config.groupSmallSampleThreshold),
      byPointsBand: groupByPointsBand(commonPreds, config.groupSmallSampleThreshold),
    };
  });

  // Sort by lowest common-sample MAE first; null MAE last; tie-break by smaller |bias|, then id.
  modelReports.sort((a, b) => {
    const maeA = a.commonSample.mae;
    const maeB = b.commonSample.mae;
    if (maeA === null && maeB === null) return a.modelId.localeCompare(b.modelId);
    if (maeA === null) return 1;
    if (maeB === null) return -1;
    if (Math.abs(maeA - maeB) > BOUNDARY_EPSILON) return maeA - maeB;
    const absBiasA = a.commonSample.meanBias === null ? Number.POSITIVE_INFINITY : Math.abs(a.commonSample.meanBias);
    const absBiasB = b.commonSample.meanBias === null ? Number.POSITIVE_INFINITY : Math.abs(b.commonSample.meanBias);
    if (Math.abs(absBiasA - absBiasB) > BOUNDARY_EPSILON) return absBiasA - absBiasB;
    return a.modelId.localeCompare(b.modelId);
  });

  const commonPlayersSet = new Set<string>();
  for (const key of commonTargetKeys) {
    const sep = key.indexOf('|');
    if (sep > 0) commonPlayersSet.add(key.slice(0, sep));
  }

  const commonSampleIsSmall = commonTargetKeys.length < config.smallSampleThreshold;
  let topTwoMaeGap: number | null = null;
  if (
    modelReports.length >= 2 &&
    modelReports[0].commonSample.mae !== null &&
    modelReports[1].commonSample.mae !== null
  ) {
    topTwoMaeGap = modelReports[1].commonSample.mae - modelReports[0].commonSample.mae;
  }

  const meaningfulDifferenceObserved =
    !commonSampleIsSmall &&
    topTwoMaeGap !== null &&
    topTwoMaeGap >= config.meaningfulMaeDiffThreshold;

  let interpretationNote: string;
  if (commonTargetKeys.length === 0) {
    interpretationNote =
      'No common target games were predicted by all models. Collect more eligible historical games or lower minPriorGames.';
  } else if (commonSampleIsSmall) {
    interpretationNote = `Common sample has ${commonTargetKeys.length} game(s), below the ${config.smallSampleThreshold}-game reliability threshold. Models are ordered by lowest MAE for inspection only; no winner should be declared.`;
  } else if (modelReports.length < 2) {
    interpretationNote = `Evaluated a single model across ${commonTargetKeys.length} common target game(s).`;
  } else if (topTwoMaeGap === null || topTwoMaeGap < config.meaningfulMaeDiffThreshold) {
    interpretationNote = `MAE difference between the top two models (${topTwoMaeGap === null ? 'n/a' : `${topTwoMaeGap.toFixed(3)} pts`}) is below the ${config.meaningfulMaeDiffThreshold.toFixed(2)}-pt meaningful difference threshold. No clear winner should be declared.`;
  } else {
    interpretationNote = `Across ${commonTargetKeys.length} common games, ${modelReports[0].modelName} (${modelReports[0].modelId} v${modelReports[0].modelVersion}) has a ${topTwoMaeGap.toFixed(3)}-pt lower MAE than ${modelReports[1].modelName}. Confirm across additional seasons and out-of-sample data before making model changes.`;
  }

  const insufficientHistoryPlayers = playerSummaries.filter((p) => p.evaluableGames === 0);
  const playersWithEvaluations = playerSummaries.length - insufficientHistoryPlayers.length;

  return {
    generatedAt: new Date().toISOString(),
    config,
    liveModelAssessment: EXISTING_LIVE_MODEL_ASSESSMENT,
    summary: {
      totalInputRecords: records.length,
      totalEligibleRecords: prepared.eligibleCount,
      totalExcludedRecords: prepared.excluded.length,
      exclusionCounts: prepared.exclusionCounts,
      totalPlayersSeen: playerSummaries.length,
      playersWithEvaluations,
      insufficientHistoryPlayers,
      commonTargetGamesCount: commonTargetKeys.length,
      commonUniquePlayersCount: commonPlayersSet.size,
      commonSampleIsSmall,
      topTwoMaeGap,
      meaningfulDifferenceObserved,
      interpretationNote,
    },
    models: modelReports,
    commonTargetKeys,
    skippedInsufficientHistory,
    excludedRecords: prepared.excluded,
    commonPredictionsByModel: commonPredictionsRecord,
    allPredictionsByModel: allPredictionsRecord,
  };
}
