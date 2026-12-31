import {
  computeMean,
  computeModelConfigHash,
  type EligiblePlayerGame,
  type HistoricalPlayerGameInput,
  type PointsPredictionAdjustment,
  type PointsPredictionModel,
  type PointsPredictionOutput,
  type PredictionContext,
} from './modelPerformanceLab';
import {
  EXPECTED_MINUTES_RECENCY_WEIGHTS,
  computeDampedMinutesProjection,
  computeTotalWeightedSeasonPpm,
  estimateExpectedMinutes,
} from './modelLabExpectedMinutes';

/**
 * Stage 6: Opponent Defensive Adjustments for the Model Performance Lab.
 *
 * Strict isolation & safety invariants:
 * - Pure TypeScript module with zero D1, Worker, UI, network, or live-model imports.
 * - Does NOT modify existing 11 models or their configurations.
 * - Reads ONLY strictly prior same-season completed team games (timestampMs < targetGame.timestampMs).
 * - Never reads target-game score or target-game boxscore stats (zero target leakage).
 * - Future games strictly excluded (zero future leakage).
 * - Uses empirical Bayesian shrinkage towards league-average points allowed to stabilize early season / small samples.
 * - Handles venue differences (home vs road defense) when venue sample is sufficient.
 * - Applies conservative damping beta in [0, 1] around base projection:
 *     predictedPoints = baseProjection * (1 + beta * (rdf - 1))
 */

export const DEFAULT_LEAGUE_AVG_FALLBACK = 112.0;
export const DEFAULT_SHRINKAGE_PRIOR_GAMES = 10;
export const DEFAULT_VENUE_SHRINKAGE_PRIOR_GAMES = 5;
export const DEFAULT_MIN_OPP_GAMES_THRESHOLD = 3;
export const DEFAULT_MIN_VENUE_GAMES_THRESHOLD = 5;
export const DEFAULT_DEFENSE_DAMPING_BETA = 0.50;

export const OPPONENT_DEFENSE_MODEL_IDS = Object.freeze([
  'claude_exp_opp_std',
  'claude_exp_opp_l10',
  'claude_exp_opp_l20',
  'claude_exp_opp_std_full',
  'claude_exp_min_opp_weighted',
  'claude_exp_min_opp_std',
] as const);

export type OpponentDefenseWindow = 'std' | 'last5' | 'last10' | 'last20';

export interface TeamGameDefenseRecord {
  readonly eventId: string;
  readonly timestampMs: number;
  readonly gameDateUtc: string;
  readonly seasonYear: number;
  readonly teamId: string;
  readonly oppTeamId: string;
  readonly isHome: boolean;
  readonly pointsAllowed: number;
  readonly pointsScored: number;
}

export interface OpponentDefenseEstimate {
  readonly oppTeamId: string;
  readonly seasonYear: number;
  readonly window: OpponentDefenseWindow;
  readonly gamesSampled: number;
  readonly rawPapg: number;
  readonly leagueAvgPapg: number;
  readonly shrunkPapg: number;
  readonly relativeDefensiveFactor: number;
  readonly venueGamesSampled: number;
  readonly venueRawPapg: number | null;
  readonly venueShrunkPapg: number | null;
  readonly venueRelativeFactor: number | null;
  readonly effectiveRdf: number;
  readonly usedFallback: boolean;
  readonly status: 'applied' | 'insufficient_sample' | 'unavailable' | 'not_applied';
  readonly notes: readonly string[];
}

export interface OpponentDefenseContext {
  readonly oppTeamId: string;
  readonly targetTimestampMs: number;
  readonly seasonYear: number;
  readonly isPlayerHome: boolean | null;
  readonly seasonToDate: OpponentDefenseEstimate | null;
  readonly last5: OpponentDefenseEstimate | null;
  readonly last10: OpponentDefenseEstimate | null;
  readonly last20: OpponentDefenseEstimate | null;
  readonly leagueAvgSeasonToDate: number;
  readonly priorTeamGamesCount: number;
}

export interface TeamDefenseRegistry {
  readonly teamGamesBySeasonAndTeam: ReadonlyMap<string, readonly TeamGameDefenseRecord[]>;
  readonly allGamesBySeason: ReadonlyMap<number, readonly TeamGameDefenseRecord[]>;
}

export interface DampedOpponentProjection {
  readonly rawDelta: number;
  readonly appliedDelta: number;
  readonly multiplier: number;
  readonly predictedPoints: number;
}

export interface OpponentDefenseModelConfig {
  id: string;
  name: string;
  version: string;
  window: OpponentDefenseWindow;
  beta: number;
  minGamesThreshold?: number;
  shrinkagePriorGames?: number;
  description?: string;
}

export interface CombinedMinutesOpponentModelConfig {
  id: string;
  name: string;
  version: string;
  window: OpponentDefenseWindow;
  alpha: number;
  beta: number;
  minGamesThreshold?: number;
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

function validateBeta(beta: number): void {
  if (typeof beta !== 'number' || !Number.isFinite(beta) || beta < 0 || beta > 2) {
    throw new Error(
      `Invalid opponent defense damping beta (${String(beta)}): must be a finite number in [0, 2].`
    );
  }
}

/**
 * Builds an immutable, chronological TeamDefenseRegistry from player games or historical inputs.
 * Aggregates game results by eventId:
 * - If homeScore and awayScore (or teamScore and oppScore) are present, uses them.
 * - Otherwise, sums player points scored per teamId in each eventId.
 */
export function buildTeamDefenseRegistry(
  records: readonly (EligiblePlayerGame | HistoricalPlayerGameInput)[]
): TeamDefenseRegistry {
  interface PartialTeamGame {
    eventId: string;
    timestampMs: number;
    gameDateUtc: string;
    seasonYear: number;
    teamId: string;
    oppTeamId: string;
    isHome: boolean;
    directScore: number | null;
    directOppScore: number | null;
    ptsSum: number;
  }

  const byEventAndTeam = new Map<string, PartialTeamGame>();

  for (let i = 0; i < records.length; i++) {
    const r = records[i];
    const teamId = typeof r.teamId === 'string' && r.teamId.trim() ? r.teamId.trim() : null;
    const oppTeamId = typeof r.oppTeamId === 'string' && r.oppTeamId.trim() ? r.oppTeamId.trim() : null;
    const eventId = typeof r.eventId === 'string' && r.eventId.trim() ? r.eventId.trim() : null;
    const seasonYear = typeof r.seasonYear === 'number' && Number.isInteger(r.seasonYear) ? r.seasonYear : null;

    if (!teamId || !oppTeamId || !eventId || seasonYear === null) {
      continue;
    }

    const rawMs =
      'timestampMs' in r && typeof (r as { timestampMs?: unknown }).timestampMs === 'number'
        ? (r as { timestampMs: number }).timestampMs
        : 'gameTimestampMs' in r && typeof (r as { gameTimestampMs?: unknown }).gameTimestampMs === 'number'
          ? (r as { gameTimestampMs: number }).gameTimestampMs
          : Date.parse(r.gameDateUtc || '');
    const timestampMs = Number.isFinite(rawMs) ? rawMs : Number.NaN;

    if (!Number.isFinite(timestampMs)) {
      continue;
    }

    const isHome = typeof r.isHome === 'boolean' ? r.isHome : true;
    const pts = typeof r.pts === 'number' && Number.isFinite(r.pts) ? r.pts : 0;

    // Check direct scores if provided
    let directScore: number | null = null;
    let directOppScore: number | null = null;
    if ('teamScore' in r && typeof r.teamScore === 'number' && Number.isFinite(r.teamScore)) {
      directScore = r.teamScore;
    }
    if ('oppScore' in r && typeof r.oppScore === 'number' && Number.isFinite(r.oppScore)) {
      directOppScore = r.oppScore;
    }
    if (directScore === null && 'homeScore' in r && typeof r.homeScore === 'number' && Number.isFinite(r.homeScore)) {
      if ('awayScore' in r && typeof r.awayScore === 'number' && Number.isFinite(r.awayScore)) {
        directScore = isHome ? r.homeScore : r.awayScore;
        directOppScore = isHome ? r.awayScore : r.homeScore;
      }
    }

    const key = `${eventId}:${teamId}`;
    const existing = byEventAndTeam.get(key);
    if (!existing) {
      byEventAndTeam.set(key, {
        eventId,
        timestampMs,
        gameDateUtc: r.gameDateUtc || new Date(timestampMs).toISOString(),
        seasonYear,
        teamId,
        oppTeamId,
        isHome,
        directScore,
        directOppScore,
        ptsSum: pts,
      });
    } else {
      existing.ptsSum += pts;
      if (existing.directScore === null && directScore !== null) {
        existing.directScore = directScore;
        existing.directOppScore = directOppScore;
      }
    }
  }

  // Cross-reference opponents to determine pointsAllowed
  const teamGamesList: TeamGameDefenseRecord[] = [];
  for (const [key, item] of byEventAndTeam.entries()) {
    const oppKey = `${item.eventId}:${item.oppTeamId}`;
    const oppItem = byEventAndTeam.get(oppKey);

    const pointsScored = item.directScore !== null ? item.directScore : item.ptsSum;
    let pointsAllowed = item.directOppScore !== null ? item.directOppScore : oppItem ? oppItem.ptsSum : null;

    if (pointsAllowed === null || !Number.isFinite(pointsAllowed) || pointsAllowed < 0) {
      // If opponent stats aren't present in records, default pointsAllowed to pointsScored (even game)
      pointsAllowed = pointsScored > 0 ? pointsScored : DEFAULT_LEAGUE_AVG_FALLBACK;
    }

    teamGamesList.push(
      Object.freeze({
        eventId: item.eventId,
        timestampMs: item.timestampMs,
        gameDateUtc: item.gameDateUtc,
        seasonYear: item.seasonYear,
        teamId: item.teamId,
        oppTeamId: item.oppTeamId,
        isHome: item.isHome,
        pointsAllowed,
        pointsScored,
      })
    );
  }

  // Group by (seasonYear:teamId) and sort chronologically (oldest -> newest)
  const teamMap = new Map<string, TeamGameDefenseRecord[]>();
  const seasonMap = new Map<number, TeamGameDefenseRecord[]>();

  for (const g of teamGamesList) {
    const teamKey = `${g.seasonYear}:${g.teamId}`;
    const list = teamMap.get(teamKey);
    if (list) {
      list.push(g);
    } else {
      teamMap.set(teamKey, [g]);
    }

    const sList = seasonMap.get(g.seasonYear);
    if (sList) {
      sList.push(g);
    } else {
      seasonMap.set(g.seasonYear, [g]);
    }
  }

  const sortChronological = (a: TeamGameDefenseRecord, b: TeamGameDefenseRecord) =>
    a.timestampMs - b.timestampMs || a.eventId.localeCompare(b.eventId);

  const frozenTeamMap = new Map<string, readonly TeamGameDefenseRecord[]>();
  for (const [key, list] of teamMap.entries()) {
    list.sort(sortChronological);
    frozenTeamMap.set(key, Object.freeze([...list]));
  }

  const frozenSeasonMap = new Map<number, readonly TeamGameDefenseRecord[]>();
  for (const [year, list] of seasonMap.entries()) {
    list.sort(sortChronological);
    frozenSeasonMap.set(year, Object.freeze([...list]));
  }

  return Object.freeze({
    teamGamesBySeasonAndTeam: frozenTeamMap,
    allGamesBySeason: frozenSeasonMap,
  });
}

/**
 * Estimates opponent defensive strength for a target matchup strictly using games completed
 * before targetTimestampMs.
 */
export function estimateOpponentDefense(
  registry: TeamDefenseRegistry,
  oppTeamId: string | null | undefined,
  targetTimestampMs: number,
  seasonYear: number,
  options: {
    window?: OpponentDefenseWindow;
    isPlayerHome?: boolean | null;
    minGamesThreshold?: number;
    shrinkagePriorGames?: number;
    venueShrinkagePriorGames?: number;
    minVenueGamesThreshold?: number;
  } = {}
): OpponentDefenseEstimate {
  const window = options.window ?? 'std';
  const minGamesThreshold = options.minGamesThreshold ?? DEFAULT_MIN_OPP_GAMES_THRESHOLD;
  const shrinkagePriorGames = options.shrinkagePriorGames ?? DEFAULT_SHRINKAGE_PRIOR_GAMES;
  const venueShrinkagePriorGames = options.venueShrinkagePriorGames ?? DEFAULT_VENUE_SHRINKAGE_PRIOR_GAMES;
  const minVenueGamesThreshold = options.minVenueGamesThreshold ?? DEFAULT_MIN_VENUE_GAMES_THRESHOLD;
  const isPlayerHome = options.isPlayerHome ?? null;

  if (!oppTeamId || !oppTeamId.trim()) {
    return Object.freeze({
      oppTeamId: '',
      seasonYear,
      window,
      gamesSampled: 0,
      rawPapg: DEFAULT_LEAGUE_AVG_FALLBACK,
      leagueAvgPapg: DEFAULT_LEAGUE_AVG_FALLBACK,
      shrunkPapg: DEFAULT_LEAGUE_AVG_FALLBACK,
      relativeDefensiveFactor: 1.0,
      venueGamesSampled: 0,
      venueRawPapg: null,
      venueShrunkPapg: null,
      venueRelativeFactor: null,
      effectiveRdf: 1.0,
      usedFallback: true,
      status: 'unavailable',
      notes: Object.freeze(['Opponent team ID is missing or empty.']),
    });
  }

  // Calculate league average season-to-date strictly before targetTimestampMs
  const allSeasonGames = registry.allGamesBySeason.get(seasonYear) ?? [];
  let leaguePtsAllowedSum = 0;
  let leagueGamesCount = 0;
  for (let i = 0; i < allSeasonGames.length; i++) {
    const g = allSeasonGames[i];
    if (g.timestampMs < targetTimestampMs) {
      leaguePtsAllowedSum += g.pointsAllowed;
      leagueGamesCount++;
    }
  }

  const leagueAvgPapg =
    leagueGamesCount >= 10
      ? leaguePtsAllowedSum / leagueGamesCount
      : DEFAULT_LEAGUE_AVG_FALLBACK;

  // Retrieve prior completed games for opponent team strictly before targetTimestampMs
  const teamKey = `${seasonYear}:${oppTeamId.trim()}`;
  const oppGames = registry.teamGamesBySeasonAndTeam.get(teamKey) ?? [];
  const priorOppGames: TeamGameDefenseRecord[] = [];
  for (let i = 0; i < oppGames.length; i++) {
    const g = oppGames[i];
    if (g.timestampMs < targetTimestampMs) {
      priorOppGames.push(g);
    }
  }

  const notes: string[] = [];

  if (priorOppGames.length < minGamesThreshold) {
    notes.push(
      `Insufficient prior games for opponent ${oppTeamId} (${priorOppGames.length} < ${minGamesThreshold}); shrunk to league average (${leagueAvgPapg.toFixed(1)}).`
    );
    return Object.freeze({
      oppTeamId: oppTeamId.trim(),
      seasonYear,
      window,
      gamesSampled: priorOppGames.length,
      rawPapg: leagueAvgPapg,
      leagueAvgPapg,
      shrunkPapg: leagueAvgPapg,
      relativeDefensiveFactor: 1.0,
      venueGamesSampled: 0,
      venueRawPapg: null,
      venueShrunkPapg: null,
      venueRelativeFactor: null,
      effectiveRdf: 1.0,
      usedFallback: true,
      status: 'insufficient_sample',
      notes: Object.freeze(notes),
    });
  }

  // Slice window (STD = all, last5 = last 5, last10 = last 10, last20 = last 20)
  let windowGames: TeamGameDefenseRecord[];
  if (window === 'std') {
    windowGames = priorOppGames;
  } else {
    const windowSize = window === 'last5' ? 5 : window === 'last10' ? 10 : 20;
    const start = Math.max(0, priorOppGames.length - windowSize);
    windowGames = priorOppGames.slice(start);
  }

  let ptsAllowedSum = 0;
  for (let i = 0; i < windowGames.length; i++) {
    ptsAllowedSum += windowGames[i].pointsAllowed;
  }
  const rawPapg = ptsAllowedSum / windowGames.length;

  // Empirical Bayesian shrinkage: (N * raw + M * league) / (N + M)
  const shrunkPapg =
    (windowGames.length * rawPapg + shrinkagePriorGames * leagueAvgPapg) /
    (windowGames.length + shrinkagePriorGames);
  const relativeDefensiveFactor = shrunkPapg / leagueAvgPapg;

  // Venue-specific calculations:
  // Target player isHome === true => Opponent is AWAY (opp.isHome === false)
  // Target player isHome === false => Opponent is HOME (opp.isHome === true)
  let venueGamesSampled = 0;
  let venueRawPapg: number | null = null;
  let venueShrunkPapg: number | null = null;
  let venueRelativeFactor: number | null = null;
  let effectiveRdf = relativeDefensiveFactor;

  if (isPlayerHome !== null && typeof isPlayerHome === 'boolean') {
    const oppExpectedHome = !isPlayerHome;
    const venueGames = priorOppGames.filter((g) => g.isHome === oppExpectedHome);
    venueGamesSampled = venueGames.length;

    if (venueGamesSampled >= minVenueGamesThreshold) {
      let vSum = 0;
      for (let i = 0; i < venueGames.length; i++) {
        vSum += venueGames[i].pointsAllowed;
      }
      venueRawPapg = vSum / venueGamesSampled;
      // Shrink venue average towards overall opponent shrunkPapg
      venueShrunkPapg =
        (venueGamesSampled * venueRawPapg + venueShrinkagePriorGames * shrunkPapg) /
        (venueGamesSampled + venueShrinkagePriorGames);
      venueRelativeFactor = venueShrunkPapg / leagueAvgPapg;
      effectiveRdf = venueRelativeFactor;
      notes.push(
        `Applied venue-specific defense (${oppExpectedHome ? 'home' : 'road'}, N=${venueGamesSampled}, raw=${venueRawPapg.toFixed(1)}, shrunk=${venueShrunkPapg.toFixed(1)}).`
      );
    } else {
      notes.push(
        `Venue sample too small (${venueGamesSampled} < ${minVenueGamesThreshold}); using overall defense.`
      );
    }
  }

  notes.push(
    `Opponent ${oppTeamId} defense (${window}, N=${windowGames.length}): rawPAPG=${rawPapg.toFixed(1)}, leagueAvg=${leagueAvgPapg.toFixed(1)}, shrunkPAPG=${shrunkPapg.toFixed(1)}, effectiveRDF=${effectiveRdf.toFixed(4)}.`
  );

  return Object.freeze({
    oppTeamId: oppTeamId.trim(),
    seasonYear,
    window,
    gamesSampled: windowGames.length,
    rawPapg,
    leagueAvgPapg,
    shrunkPapg,
    relativeDefensiveFactor,
    venueGamesSampled,
    venueRawPapg,
    venueShrunkPapg,
    venueRelativeFactor,
    effectiveRdf,
    usedFallback: false,
    status: 'applied',
    notes: Object.freeze(notes),
  });
}

/**
 * Builds full OpponentDefenseContext for a target game containing all windows.
 */
export function buildOpponentDefenseContext(
  registry: TeamDefenseRegistry,
  oppTeamId: string | null | undefined,
  targetTimestampMs: number,
  seasonYear: number,
  isPlayerHome: boolean | null
): OpponentDefenseContext {
  const std = estimateOpponentDefense(registry, oppTeamId, targetTimestampMs, seasonYear, {
    window: 'std',
    isPlayerHome,
  });
  const last5 = estimateOpponentDefense(registry, oppTeamId, targetTimestampMs, seasonYear, {
    window: 'last5',
    isPlayerHome,
  });
  const last10 = estimateOpponentDefense(registry, oppTeamId, targetTimestampMs, seasonYear, {
    window: 'last10',
    isPlayerHome,
  });
  const last20 = estimateOpponentDefense(registry, oppTeamId, targetTimestampMs, seasonYear, {
    window: 'last20',
    isPlayerHome,
  });

  const teamKey = oppTeamId ? `${seasonYear}:${oppTeamId.trim()}` : '';
  const oppGames = oppTeamId ? registry.teamGamesBySeasonAndTeam.get(teamKey) ?? [] : [];
  let count = 0;
  for (let i = 0; i < oppGames.length; i++) {
    if (oppGames[i].timestampMs < targetTimestampMs) count++;
  }

  return Object.freeze({
    oppTeamId: oppTeamId ? oppTeamId.trim() : '',
    targetTimestampMs,
    seasonYear,
    isPlayerHome,
    seasonToDate: std,
    last5,
    last10,
    last20,
    leagueAvgSeasonToDate: std.leagueAvgPapg,
    priorTeamGamesCount: count,
  });
}

/**
 * Translates base projection and Relative Defensive Factor (RDF) into damped projected points:
 *   predictedPoints = baseProjection * (1 + beta * (rdf - 1))
 */
export function computeDampedOpponentProjection(input: {
  baseProjection: number;
  rdf: number;
  beta: number;
}): DampedOpponentProjection | null {
  const { baseProjection, rdf, beta } = input;
  if (
    !Number.isFinite(baseProjection) ||
    baseProjection < 0 ||
    !Number.isFinite(rdf) ||
    rdf <= 0 ||
    !Number.isFinite(beta) ||
    beta < 0
  ) {
    return null;
  }

  const multiplier = 1 + beta * (rdf - 1);
  const rawDelta = baseProjection * (rdf - 1);
  const appliedDelta = baseProjection * (multiplier - 1);
  const predictedPoints = Math.max(0, baseProjection + appliedDelta);

  if (!Number.isFinite(predictedPoints)) return null;

  return {
    rawDelta,
    appliedDelta,
    multiplier,
    predictedPoints,
  };
}

/**
 * Generic factory for an opponent defense experimental model.
 */
export function createOpponentDefenseModel(
  config: OpponentDefenseModelConfig
): PointsPredictionModel {
  validateBeta(config.beta);

  const id = config.id.trim();
  const name = config.name.trim();
  const version = config.version.trim();
  const window = config.window;
  const beta = config.beta;
  const minGamesThreshold = config.minGamesThreshold ?? DEFAULT_MIN_OPP_GAMES_THRESHOLD;
  const shrinkagePriorGames = config.shrinkagePriorGames ?? DEFAULT_SHRINKAGE_PRIOR_GAMES;

  const frozenSnapshot = deepFreeze<Record<string, unknown>>({
    family: 'claude_exp_opp_defense',
    window,
    beta,
    minGamesThreshold,
    shrinkagePriorGames,
    metric: 'points_allowed_per_game',
    formula: 'season_avg_pts * (1 + beta * (shrunk_papg / league_avg - 1))',
    sameSeasonOnly: true,
  });

  const configHash = computeModelConfigHash({ id, version, config: frozenSnapshot });
  const defaultDescription = `Opponent defense adjustment (${window}) relative to league average with shrinkage (M=${shrinkagePriorGames}) and damping beta=${beta}.`;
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
      if (seasonAvgPts === null || !Number.isFinite(seasonAvgPts)) {
        return null;
      }

      const oppDefenseContext = context.opponentDefense;
      const estimate =
        oppDefenseContext
          ? window === 'last5'
            ? oppDefenseContext.last5
            : window === 'last10'
              ? oppDefenseContext.last10
              : window === 'last20'
                ? oppDefenseContext.last20
                : oppDefenseContext.seasonToDate
          : null;

      if (!estimate || estimate.status !== 'applied') {
        const fallbackStatus = estimate ? estimate.status : 'unavailable';
        const note =
          fallbackStatus === 'insufficient_sample'
            ? 'Insufficient opponent history; unadjusted Season Average retained.'
            : 'No opponent defensive data available; unadjusted Season Average retained.';

        const adjustments: PointsPredictionAdjustment[] = [
          {
            id: 'opponent_defense',
            label: 'Opponent defensive adjustment',
            value: null,
            applied: false,
            status: 'unavailable',
            note,
          },
        ];

        return {
          predictedPoints: seasonAvgPts,
          baseProjection: seasonAvgPts,
          priorGamesUsed: priorGames.length,
          seasonPriorGamesUsed: priorGames.length,
          adjustments,
          notes: [note],
        };
      }

      const projection = computeDampedOpponentProjection({
        baseProjection: seasonAvgPts,
        rdf: estimate.effectiveRdf,
        beta,
      });

      if (!projection) return null;

      const adjustments: PointsPredictionAdjustment[] = [
        {
          id: 'opponent_defense',
          label: 'Opponent defensive adjustment',
          value: estimate.effectiveRdf,
          applied: beta > 0,
          status: beta > 0 ? 'applied' : 'not_applied',
          note: `window=${window}, opp=${estimate.oppTeamId}, PAPG=${estimate.shrunkPapg.toFixed(1)}, league=${estimate.leagueAvgPapg.toFixed(1)}, RDF=${estimate.effectiveRdf.toFixed(4)}, beta=${beta}, ptsDelta=${projection.appliedDelta >= 0 ? '+' : ''}${projection.appliedDelta.toFixed(3)}.`,
        },
      ];

      const notes = [
        `Opponent defense (${window}): RDF=${estimate.effectiveRdf.toFixed(4)} (beta=${beta}, delta=${projection.appliedDelta >= 0 ? '+' : ''}${projection.appliedDelta.toFixed(3)} pts).`,
        ...estimate.notes,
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

/**
 * Generic factory for combined expected-minutes + opponent-defense experimental models.
 */
export function createCombinedMinutesOpponentModel(
  config: CombinedMinutesOpponentModelConfig
): PointsPredictionModel {
  validateBeta(config.beta);

  const id = config.id.trim();
  const name = config.name.trim();
  const version = config.version.trim();
  const window = config.window;
  const alpha = config.alpha;
  const beta = config.beta;

  const frozenSnapshot = deepFreeze<Record<string, unknown>>({
    family: 'claude_exp_min_opp_combined',
    window,
    alpha,
    beta,
    minutesWeights: { ...EXPECTED_MINUTES_RECENCY_WEIGHTS },
    metric: 'expected_minutes_x_season_ppm_x_opp_defense',
    formula: 'P_min = season_avg + alpha * (exp_min * season_ppm - season_avg); P_final = P_min * (1 + beta * (rdf - 1))',
    sameSeasonOnly: true,
  });

  const configHash = computeModelConfigHash({ id, version, config: frozenSnapshot });
  const defaultDescription = `Combined expected minutes (alpha=${alpha}, recency-weighted) modulated by opponent defense (${window}, beta=${beta}).`;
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
        estimator: 'weighted',
        weights: { ...EXPECTED_MINUTES_RECENCY_WEIGHTS },
      });

      if (seasonAvgPts === null || seasonPpm === null || minutesEst === null) {
        return null;
      }

      // Step 1: Compute expected-minutes base projection (damped around season average)
      const minProjection = computeDampedMinutesProjection({
        seasonAvgPts,
        seasonPpm,
        expectedMinutes: minutesEst.expectedMinutes,
        alpha,
      });

      if (!minProjection) return null;

      const baseProjectionMinutes = minProjection.predictedPoints;

      // Step 2: Modulate by opponent defense
      const oppDefenseContext = context.opponentDefense;
      const estimate =
        oppDefenseContext
          ? window === 'last5'
            ? oppDefenseContext.last5
            : window === 'last10'
              ? oppDefenseContext.last10
              : window === 'last20'
                ? oppDefenseContext.last20
                : oppDefenseContext.seasonToDate
          : null;

      const adjustments: PointsPredictionAdjustment[] = [
        {
          id: 'expected_minutes',
          label: 'Expected minutes adjustment',
          value: minutesEst.expectedMinutes,
          applied: alpha > 0,
          status: alpha > 0 ? 'applied' : 'not_applied',
          note: `expMin=${minutesEst.expectedMinutes.toFixed(2)}, seasonPPM=${seasonPpm.toFixed(4)}, alpha=${alpha}, ptsDelta=${minProjection.appliedDelta >= 0 ? '+' : ''}${minProjection.appliedDelta.toFixed(3)}.`,
        },
      ];

      if (!estimate || estimate.status !== 'applied') {
        const fallbackStatus = estimate ? estimate.status : 'unavailable';
        adjustments.push({
          id: 'opponent_defense',
          label: 'Opponent defensive adjustment',
          value: null,
          applied: false,
          status: 'unavailable',
          note: 'Opponent defense unavailable or sample insufficient; minutes projection retained without defensive adjustment.',
        });

        return {
          predictedPoints: baseProjectionMinutes,
          baseProjection: seasonAvgPts,
          priorGamesUsed: priorGames.length,
          seasonPriorGamesUsed: priorGames.length,
          adjustments,
          notes: [
            `Expected minutes projection (${baseProjectionMinutes.toFixed(2)} pts) retained without opponent defense adjustment.`,
            ...minutesEst.notes,
          ],
        };
      }

      const oppProjection = computeDampedOpponentProjection({
        baseProjection: baseProjectionMinutes,
        rdf: estimate.effectiveRdf,
        beta,
      });

      if (!oppProjection) return null;

      adjustments.push({
        id: 'opponent_defense',
        label: 'Opponent defensive adjustment',
        value: estimate.effectiveRdf,
        applied: beta > 0,
        status: beta > 0 ? 'applied' : 'not_applied',
        note: `opp=${estimate.oppTeamId}, window=${window}, RDF=${estimate.effectiveRdf.toFixed(4)}, beta=${beta}, ptsDelta=${oppProjection.appliedDelta >= 0 ? '+' : ''}${oppProjection.appliedDelta.toFixed(3)}.`,
      });

      const notes = [
        `Combined prediction: MinProjection=${baseProjectionMinutes.toFixed(2)} pts -> OppAdjusted=${oppProjection.predictedPoints.toFixed(2)} pts (RDF=${estimate.effectiveRdf.toFixed(4)}, beta=${beta}).`,
        ...minutesEst.notes,
        ...estimate.notes,
      ];

      return {
        predictedPoints: oppProjection.predictedPoints,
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
// Concrete Experimental Model Factories
// ============================================================================

/** Variant 1: Season-to-date opponent PAPG relative to league average (beta = 0.50). */
export function createOpponentDefenseStdModel(): PointsPredictionModel {
  return createOpponentDefenseModel({
    id: 'claude_exp_opp_std',
    name: 'Claude Exp: Opp Defense STD (b=0.50)',
    version: '1.0.0-opp-std',
    window: 'std',
    beta: 0.50,
  });
}

/** Variant 2: Trailing 10 games opponent PAPG relative to league average (beta = 0.50). */
export function createOpponentDefenseL10Model(): PointsPredictionModel {
  return createOpponentDefenseModel({
    id: 'claude_exp_opp_l10',
    name: 'Claude Exp: Opp Defense L10 (b=0.50)',
    version: '1.0.0-opp-l10',
    window: 'last10',
    beta: 0.50,
  });
}

/** Variant 3: Trailing 20 games opponent PAPG relative to league average (beta = 0.50). */
export function createOpponentDefenseL20Model(): PointsPredictionModel {
  return createOpponentDefenseModel({
    id: 'claude_exp_opp_l20',
    name: 'Claude Exp: Opp Defense L20 (b=0.50)',
    version: '1.0.0-opp-l20',
    window: 'last20',
    beta: 0.50,
  });
}

/** Variant 4: Season-to-date opponent PAPG control (undamped, beta = 1.00). */
export function createOpponentDefenseStdFullModel(): PointsPredictionModel {
  return createOpponentDefenseModel({
    id: 'claude_exp_opp_std_full',
    name: 'Claude Exp: Opp Defense STD Control (b=1.00)',
    version: '1.0.0-opp-std-full',
    window: 'std',
    beta: 1.00,
    description:
      'Undamped control model (beta=1.00) using season-to-date opponent PAPG to test the effect of conservative damping.',
  });
}

/** Variant 5: Best expected-minutes model (alpha = 0.75) + Trailing 10 opponent defense (beta = 0.50). */
export function createCombinedMinutesOpponentL10Model(): PointsPredictionModel {
  return createCombinedMinutesOpponentModel({
    id: 'claude_exp_min_opp_weighted',
    name: 'Claude Exp: Min Weighted (a=0.75) + Opp L10 (b=0.50)',
    version: '1.0.0-min-opp-l10',
    window: 'last10',
    alpha: 0.75,
    beta: 0.50,
  });
}

/** Variant 6: Best expected-minutes model (alpha = 0.75) + Season-to-date opponent defense (beta = 0.50). */
export function createCombinedMinutesOpponentStdModel(): PointsPredictionModel {
  return createCombinedMinutesOpponentModel({
    id: 'claude_exp_min_opp_std',
    name: 'Claude Exp: Min Weighted (a=0.75) + Opp STD (b=0.50)',
    version: '1.0.0-min-opp-std',
    window: 'std',
    alpha: 0.75,
    beta: 0.50,
  });
}

/** Returns all six experimental opponent-defense models in canonical order. */
export function createAllOpponentDefenseModels(): PointsPredictionModel[] {
  return [
    createOpponentDefenseStdModel(),
    createOpponentDefenseL10Model(),
    createOpponentDefenseL20Model(),
    createOpponentDefenseStdFullModel(),
    createCombinedMinutesOpponentL10Model(),
    createCombinedMinutesOpponentStdModel(),
  ];
}
