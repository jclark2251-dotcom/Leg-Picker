import assert from 'node:assert/strict';
import {
  BENCHMARK_MODEL_ID,
  createClaudeExperimentalModel,
  createDefaultModels,
  createSeasonAverageModel,
  createWeightedAverageModel,
  evaluateModels,
  type HistoricalPlayerGameInput,
} from '../src/lib/modelPerformanceLab';
import {
  createAllExpectedMinutesModels,
} from '../src/lib/modelLabExpectedMinutes';
import {
  DEFAULT_DEFENSE_DAMPING_BETA,
  DEFAULT_LEAGUE_AVG_FALLBACK,
  DEFAULT_MIN_LEAGUE_GAMES_THRESHOLD,
  DEFAULT_MIN_OPP_GAMES_THRESHOLD,
  DEFAULT_SHRINKAGE_PRIOR_GAMES,
  OPPONENT_DEFENSE_MODEL_IDS,
  buildOpponentDefenseContext,
  buildTeamDefenseRegistry,
  buildTeamDefenseRegistryFromGames,
  computeDampedOpponentProjection,
  createAllOpponentDefenseModels,
  createCombinedMinutesOpponentL10Model,
  createCombinedMinutesOpponentStdModel,
  createOpponentDefenseL10Model,
  createOpponentDefenseL20Model,
  createOpponentDefenseModel,
  createOpponentDefenseStdFullModel,
  createOpponentDefenseStdModel,
  estimateOpponentDefense,
  type HistoricalTeamGameScoreInput,
} from '../src/lib/modelLabOpponentDefense';

const EPS = 1e-9;

let passed = 0;
let total = 0;

function runTest(name: string, fn: () => void): void {
  total++;
  fn();
  passed++;
  console.log(`PASS [${total}]: ${name}`);
}

function approxEqual(actual: number | null | undefined, expected: number, eps = EPS): void {
  assert.equal(typeof actual, 'number', `Expected finite number, got ${String(actual)}`);
  assert.ok(
    Math.abs((actual as number) - expected) <= eps,
    `Expected ${actual} to be within ${eps} of ${expected} (diff=${Math.abs((actual as number) - expected)})`
  );
}

function makePlayerGame(
  index: number,
  overrides: Partial<HistoricalPlayerGameInput> & { pts: number; min?: number }
): HistoricalPlayerGameInput {
  const baseMs = Date.UTC(2025, 9, 22, 23, 0, 0); // 2025-10-22
  const dayMs = overrides.gameTimestampMs ?? baseMs + index * 2 * 86_400_000;
  const iso = new Date(dayMs).toISOString();
  return {
    playerId: overrides.playerId ?? 'p1',
    playerName: overrides.playerName ?? 'Test Player',
    eventId: overrides.eventId ?? String(401700000 + index),
    gameDateUtc: overrides.gameDateUtc ?? iso,
    gameDate: overrides.gameDate ?? iso.slice(0, 10),
    gameTimestampMs: dayMs,
    seasonYear: overrides.seasonYear ?? 2026,
    seasonType: overrides.seasonType ?? 2,
    teamId: 'teamId' in overrides ? overrides.teamId : '13',
    oppTeamId: 'oppTeamId' in overrides ? overrides.oppTeamId : '2',
    isHome: overrides.isHome ?? (index % 2 === 0),
    gameCompleted: overrides.gameCompleted ?? true,
    playerStatus: overrides.playerStatus ?? 'played',
    didNotPlay: overrides.didNotPlay ?? false,
    statsComplete: overrides.statsComplete ?? true,
    valuesComplete: overrides.valuesComplete ?? true,
    min: overrides.min ?? 30,
    pts: overrides.pts,
    homeScore: overrides.homeScore,
    awayScore: overrides.awayScore,
    teamScore: overrides.teamScore,
    oppScore: overrides.oppScore,
  };
}

// ============================================================================
// 1. Math verification: Shrinkage and Damping Formulas
// ============================================================================

runTest('Empirical Bayesian shrinkage math matches exact manual calculation', () => {
  // Scenario: Opponent has 5 games allowing 120 points/game. League average is 110 points/game.
  // Prior pseudo-games M = 10.
  // Shrunk PAPG = (5 * 120 + 10 * 110) / (5 + 10) = (600 + 1100) / 15 = 1700 / 15 = 113.333333333
  // RDF = 113.333333333 / 110 = 1.0303030303
  const N = 5;
  const rawPapg = 120;
  const leagueAvg = 110;
  const M = 10;
  const expectedShrunk = (N * rawPapg + M * leagueAvg) / (N + M);
  approxEqual(expectedShrunk, 113.33333333333333);

  const expectedRdf = expectedShrunk / leagueAvg;
  approxEqual(expectedRdf, 1.0303030303030303);

  // Damping beta = 0.50 around baseProjection = 20.0 pts
  // Delta = 20.0 * 0.50 * (1.0303030303 - 1) = 10.0 * 0.0303030303 = 0.303030303 pts
  // Predicted = 20.303030303
  const proj = computeDampedOpponentProjection({
    baseProjection: 20.0,
    rdf: expectedRdf,
    beta: 0.50,
  });
  assert.ok(proj);
  approxEqual(proj.appliedDelta, 0.303030303030303);
  approxEqual(proj.predictedPoints, 20.303030303030303);
});

runTest('computeDampedOpponentProjection returns null on invalid inputs and clamps at 0', () => {
  assert.equal(computeDampedOpponentProjection({ baseProjection: -5, rdf: 1.0, beta: 0.5 }), null);
  assert.equal(computeDampedOpponentProjection({ baseProjection: 20, rdf: -1.0, beta: 0.5 }), null);
  assert.equal(computeDampedOpponentProjection({ baseProjection: 20, rdf: 1.0, beta: -0.5 }), null);

  // Massive suppression cannot produce negative points
  const extremeSuppression = computeDampedOpponentProjection({
    baseProjection: 10,
    rdf: 0.01,
    beta: 2.0,
  });
  assert.ok(extremeSuppression);
  assert.ok(extremeSuppression.predictedPoints >= 0);
});

// ============================================================================
// 2. Team Defense Registry Construction & Aggregation
// ============================================================================

runTest('buildTeamDefenseRegistry aggregates team scores and allowed points correctly', () => {
  // Game 1: LAL (13) vs BOS (2), LAL is home. LAL scores 110, BOS scores 100.
  // Game 2: LAL (13) vs MIA (14), LAL is away. LAL scores 105, MIA scores 115.
  const games: HistoricalPlayerGameInput[] = [
    // LAL players in Game 1
    makePlayerGame(0, { eventId: '101', teamId: '13', oppTeamId: '2', isHome: true, pts: 60, min: 30 }),
    makePlayerGame(0, { playerId: 'p2', eventId: '101', teamId: '13', oppTeamId: '2', isHome: true, pts: 50, min: 30 }),
    // BOS players in Game 1
    makePlayerGame(0, { playerId: 'p3', eventId: '101', teamId: '2', oppTeamId: '13', isHome: false, pts: 100, min: 30 }),

    // Game 2
    makePlayerGame(1, { eventId: '102', teamId: '13', oppTeamId: '14', isHome: false, pts: 105, min: 30 }),
    makePlayerGame(1, { playerId: 'p4', eventId: '102', teamId: '14', oppTeamId: '13', isHome: true, pts: 115, min: 30 }),
  ];

  const registry = buildTeamDefenseRegistry(games);
  const lalGames = registry.teamGamesBySeasonTypeAndTeam.get('2026:2:13');
  assert.ok(lalGames);
  assert.equal(lalGames.length, 2);

  // Game 1 for LAL: scored 110, allowed 100
  assert.equal(lalGames[0].eventId, '101');
  assert.equal(lalGames[0].pointsScored, 110);
  assert.equal(lalGames[0].pointsAllowed, 100);

  // Game 1 for BOS: scored 100, allowed 110
  const bosGames = registry.teamGamesBySeasonTypeAndTeam.get('2026:2:2');
  assert.ok(bosGames);
  assert.equal(bosGames.length, 1);
  assert.equal(bosGames[0].pointsScored, 100);
  assert.equal(bosGames[0].pointsAllowed, 110);

  // Game 2 for LAL: scored 105, allowed 115
  assert.equal(lalGames[1].eventId, '102');
  assert.equal(lalGames[1].pointsScored, 105);
  assert.equal(lalGames[1].pointsAllowed, 115);
});

// ============================================================================
// 3. Zero Target Leakage & Chronological Walk-Forward
// ============================================================================

runTest('Target game score never leaks into opponent defensive estimate for target game', () => {
  // Opponent '2' has 5 prior games allowing [100, 100, 100, 100, 100]
  // Target game (index 5): Player scores 50 points, team scores 150 points against opponent '2'.
  // Even if target game has an extreme blowout score, the opponent defense for target game MUST NOT change.
  const priorGames: HistoricalPlayerGameInput[] = [];
  for (let i = 0; i < 5; i++) {
    // Other teams vs opponent '2'
    priorGames.push(
      makePlayerGame(i, {
        playerId: 'other_player',
        eventId: `prior_${i}`,
        teamId: '99',
        oppTeamId: '2',
        isHome: false,
        teamScore: 100,
        oppScore: 100,
        pts: 20,
      })
    );
  }

  // Target player's 5 prior games to satisfy minPriorGames = 5
  for (let i = 0; i < 5; i++) {
    priorGames.push(
      makePlayerGame(i, {
        playerId: 'target_p',
        eventId: `p_game_${i}`,
        teamId: '13',
        oppTeamId: '55', // against a different opponent
        isHome: true,
        pts: 20,
      })
    );
  }

  // Baseline run with target game score = 100
  const targetGameNormal = makePlayerGame(5, {
    playerId: 'target_p',
    eventId: 'target_event',
    teamId: '13',
    oppTeamId: '2',
    isHome: true,
    teamScore: 100,
    oppScore: 100,
    pts: 20,
  });

  // Mutated run with extreme target game score = 250 (opponent allows 250)
  const targetGameMutated = makePlayerGame(5, {
    playerId: 'target_p',
    eventId: 'target_event',
    teamId: '13',
    oppTeamId: '2',
    isHome: true,
    teamScore: 250,
    oppScore: 50,
    pts: 90,
  });

  const model = createOpponentDefenseStdModel();
  const reportNormal = evaluateModels([...priorGames, targetGameNormal], [model], { minPriorGames: 5 });
  const reportMutated = evaluateModels([...priorGames, targetGameMutated], [model], { minPriorGames: 5 });

  const predNormal = reportNormal.commonPredictionsByModel['claude_exp_opp_std'][0];
  const predMutated = reportMutated.commonPredictionsByModel['claude_exp_opp_std'][0];

  assert.equal(
    predNormal.predictedPoints,
    predMutated.predictedPoints,
    `Target game score leaked into prediction: normal=${predNormal.predictedPoints}, mutated=${predMutated.predictedPoints}`
  );
  assert.equal(
    predNormal.adjustments?.[0]?.value,
    predMutated.adjustments?.[0]?.value,
    'Opponent defensive adjustment factor leaked target game result'
  );
});

// ============================================================================
// 4. Zero Future Leakage
// ============================================================================

runTest('Future games never leak into past predictions (Zero Future Leakage)', () => {
  const games: HistoricalPlayerGameInput[] = [];

  // 10 prior games for target player
  for (let i = 0; i < 10; i++) {
    games.push(
      makePlayerGame(i, {
        playerId: 'p1',
        eventId: `p1_game_${i}`,
        teamId: '13',
        oppTeamId: '2',
        pts: 20,
        teamScore: 100,
        oppScore: 100,
      })
    );
  }

  // Base evaluation on 10 games
  const models = createAllOpponentDefenseModels();
  const baseReport = evaluateModels(games, models, { minPriorGames: 5 });

  // Extended evaluation with 5 future games where opponent gives up 200 pts/game
  const futureGames: HistoricalPlayerGameInput[] = [];
  for (let i = 10; i < 15; i++) {
    futureGames.push(
      makePlayerGame(i, {
        playerId: 'p1',
        eventId: `p1_game_${i}`,
        teamId: '13',
        oppTeamId: '2',
        pts: 40,
        teamScore: 200,
        oppScore: 80,
      })
    );
  }

  const extReport = evaluateModels([...games, ...futureGames], models, { minPriorGames: 5 });

  for (const model of models) {
    const basePreds = baseReport.commonPredictionsByModel[model.id];
    const extPreds = extReport.commonPredictionsByModel[model.id];

    assert.ok(basePreds.length > 0);
    for (const bp of basePreds) {
      const ep = extPreds.find((p) => p.targetKey === bp.targetKey);
      assert.ok(ep, `Missing earlier targetKey ${bp.targetKey} in extended run`);
      assert.equal(
        ep.predictedPoints,
        bp.predictedPoints,
        `Future leakage detected in ${model.id} for game ${bp.targetKey} (base=${bp.predictedPoints}, ext=${ep.predictedPoints})`
      );
    }
  }
});

// ============================================================================
// 5. Small-Sample Shrinkage and Missing Opponent Fallback
// ============================================================================

runTest('Small-sample opponent history (< 3 games) gracefully falls back to unadjusted projection', () => {
  // Opponent '999' has only 1 prior game (< 3 threshold)
  const games: HistoricalPlayerGameInput[] = [
    makePlayerGame(0, {
      playerId: 'other_opp999',
      eventId: 'opp999_g_0',
      teamId: '999',
      oppTeamId: '10',
      pts: 18,
      teamScore: 102,
      oppScore: 108,
    }),
  ];
  for (let i = 0; i < 6; i++) {
    games.push(
      makePlayerGame(i, {
        playerId: 'p1',
        eventId: `p1_g_${i}`,
        teamId: '13',
        oppTeamId: i === 5 ? '999' : '10', // target game against small-sample opponent 999
        pts: 20,
        teamScore: 100,
        oppScore: 100,
      })
    );
  }

  const model = createOpponentDefenseStdModel();
  const report = evaluateModels(games, [model], { minPriorGames: 5 });
  const pred = report.commonPredictionsByModel['claude_exp_opp_std'].find((p) => p.eventId === 'p1_g_5')!;
  assert.ok(pred);

  assert.equal(pred.predictedPoints, 20); // exactly base projection
  const adj = pred.adjustments?.find((a) => a.id === 'opponent_defense');
  assert.ok(adj);
  assert.equal(adj.applied, false);
  assert.equal(adj.status, 'unavailable');
  assert.ok(adj.note.includes('Insufficient opponent history'));
});

runTest('Missing opponent ID falls back gracefully with status unavailable', () => {
  const games: HistoricalPlayerGameInput[] = [];
  for (let i = 0; i < 6; i++) {
    games.push(
      makePlayerGame(i, {
        playerId: 'p1',
        eventId: `p1_g_${i}`,
        teamId: '13',
        oppTeamId: i === 5 ? null : '10', // null oppTeamId on target game
        pts: 20,
        teamScore: 100,
        oppScore: 100,
      })
    );
  }

  const model = createOpponentDefenseStdModel();
  const report = evaluateModels(games, [model], { minPriorGames: 5 });
  const pred = report.commonPredictionsByModel['claude_exp_opp_std'][0];

  assert.equal(pred.predictedPoints, 20);
  const adj = pred.adjustments?.find((a) => a.id === 'opponent_defense');
  assert.ok(adj);
  assert.equal(adj.applied, false);
  assert.equal(adj.status, 'unavailable');
});

// ============================================================================
// 6. Home / Away Defensive Differential Handling
// ============================================================================

runTest('Venue-specific defense applies when opponent has sufficient venue sample', () => {
  const baseMs = Date.UTC(2025, 9, 22, 23, 0, 0);
  const games: HistoricalPlayerGameInput[] = [];

  // Opponent '2' has 10 prior games:
  // 5 games at HOME (isHome = true) allowing 100 pts/game (tough defense)
  // 5 games on ROAD (isHome = false) allowing 120 pts/game (weak defense)
  for (let i = 0; i < 10; i++) {
    const oppHome = i < 5;
    games.push({
      playerId: `other_${i}`,
      eventId: `opp_game_${i}`,
      gameDateUtc: new Date(baseMs + i * 86_400_000).toISOString(),
      gameTimestampMs: baseMs + i * 86_400_000,
      seasonYear: 2026,
      seasonType: 2,
      teamId: '2',
      oppTeamId: '88',
      isHome: oppHome,
      gameCompleted: true,
      playerStatus: 'played',
      statsComplete: true,
      min: 30,
      pts: 10,
      teamScore: 100,
      oppScore: oppHome ? 100 : 120, // points allowed by team 2
    });
  }

  const registry = buildTeamDefenseRegistry(games);
  const targetTs = baseMs + 12 * 86_400_000;

  // Case A: Target player is AWAY (isPlayerHome = false) => Opponent '2' is HOME (opp isHome = true)
  const estHome = estimateOpponentDefense(registry, '2', targetTs, 2026, {
    seasonType: 2,
    window: 'std',
    isPlayerHome: false,
  });
  assert.ok(estHome);
  assert.ok(estHome.venueShrunkPapg !== null);

  // Case B: Target player is HOME (isPlayerHome = true) => Opponent '2' is AWAY (opp isHome = false)
  const estRoad = estimateOpponentDefense(registry, '2', targetTs, 2026, {
    seasonType: 2,
    window: 'std',
    isPlayerHome: true,
  });
  assert.ok(estRoad);
  assert.ok(estRoad.venueShrunkPapg !== null);

  // Road defense allows more points than home defense
  assert.ok(
    estRoad.venueShrunkPapg > estHome.venueShrunkPapg,
    `Expected road PAPG (${estRoad.venueShrunkPapg}) > home PAPG (${estHome.venueShrunkPapg})`
  );
  assert.ok(estRoad.effectiveRdf > estHome.effectiveRdf);
});

// ============================================================================
// 7. Combined Model (Expected Minutes + Opponent Defense)
// ============================================================================

runTest('Combined expected-minutes and opponent-defense model modulates minutes projection cleanly', () => {
  // Build a 15-game series:
  // Player average minutes = 30, but recent 5 games = 36 min (minutes projection will be higher than season average).
  // Opponent allows more points than league average (defense adjustment will further raise projection).
  const games: HistoricalPlayerGameInput[] = [];

  // Opponent '2' games: 10 prior games allowing 120 pts (weaker than league 110)
  for (let i = 0; i < 10; i++) {
    games.push(
      makePlayerGame(i, {
        playerId: 'other_p',
        eventId: `opp_g_${i}`,
        teamId: '2',
        oppTeamId: '77',
        isHome: true,
        teamScore: 100,
        oppScore: 120,
        pts: 20,
      })
    );
  }

  // Target player games: 10 games at 30 min (15 pts = 0.50 PPM), then 5 games at 36 min (18 pts = 0.50 PPM)
  for (let i = 0; i < 10; i++) {
    games.push(
      makePlayerGame(i, {
        playerId: 'star_p',
        eventId: `star_g_${i}`,
        teamId: '13',
        oppTeamId: '2',
        isHome: false,
        min: 30,
        pts: 15,
        teamScore: 100,
        oppScore: 100,
      })
    );
  }
  for (let i = 10; i < 15; i++) {
    games.push(
      makePlayerGame(i, {
        playerId: 'star_p',
        eventId: `star_g_${i}`,
        teamId: '13',
        oppTeamId: '2',
        isHome: false,
        min: 36,
        pts: 18,
        teamScore: 100,
        oppScore: 100,
      })
    );
  }
  // Target game (game 15)
  games.push(
    makePlayerGame(15, {
      playerId: 'star_p',
      eventId: 'star_g_15',
      teamId: '13',
      oppTeamId: '2',
      isHome: false,
      min: 36,
      pts: 20,
      teamScore: 100,
      oppScore: 100,
    })
  );

  const combinedModel = createCombinedMinutesOpponentL10Model();
  const seasonModel = createSeasonAverageModel();
  const report = evaluateModels(games, [seasonModel, combinedModel], { minPriorGames: 5 });

  const predSeason = report.commonPredictionsByModel['season_average'].find((p) => p.eventId === 'star_g_15')!;
  const predCombined = report.commonPredictionsByModel['claude_exp_min_opp_weighted'].find((p) => p.eventId === 'star_g_15')!;

  assert.ok(predSeason);
  assert.ok(predCombined);

  // Minutes increased AND opponent is weak defense => combined projection must be higher than season average
  assert.ok(
    predCombined.predictedPoints > predSeason.predictedPoints,
    `Expected combined (${predCombined.predictedPoints}) > season (${predSeason.predictedPoints})`
  );

  // Check adjustments array contains both expected_minutes and opponent_defense
  const minAdj = predCombined.adjustments?.find((a) => a.id === 'expected_minutes');
  const oppAdj = predCombined.adjustments?.find((a) => a.id === 'opponent_defense');
  assert.ok(minAdj && minAdj.applied);
  assert.ok(oppAdj && oppAdj.applied);
});

// ============================================================================
// 8. Preservation of Existing 11 Models (Zero Bit-for-Bit Divergence)
// ============================================================================

runTest('Adding opponent defense models causes ZERO divergence in the existing 11 models', () => {
  const games: HistoricalPlayerGameInput[] = [];
  for (let i = 0; i < 20; i++) {
    games.push(
      makePlayerGame(i, {
        playerId: 'p_preservation',
        eventId: `g_pres_${i}`,
        teamId: '13',
        oppTeamId: '2',
        min: 25 + (i % 8),
        pts: 12 + (i % 15),
        teamScore: 105,
        oppScore: 108,
      })
    );
  }

  const existing11 = [...createDefaultModels(), ...createAllExpectedMinutesModels()];
  const all17 = [...existing11, ...createAllOpponentDefenseModels()];

  // Run 1: with only existing 11 models
  const report11 = evaluateModels(games, existing11, { minPriorGames: 5 });

  // Run 2: with all 17 models
  const report17 = evaluateModels(games, all17, { minPriorGames: 5 });

  assert.equal(report11.commonTargetKeys.length, report17.commonTargetKeys.length);

  for (const m of existing11) {
    const preds11 = report11.commonPredictionsByModel[m.id];
    const preds17 = report17.commonPredictionsByModel[m.id];

    assert.equal(preds11.length, preds17.length);
    for (let j = 0; j < preds11.length; j++) {
      assert.equal(preds11[j].targetKey, preds17[j].targetKey);
      assert.equal(
        preds11[j].predictedPoints,
        preds17[j].predictedPoints,
        `Divergence in existing model ${m.id} on target ${preds11[j].targetKey}`
      );
      assert.equal(preds11[j].error, preds17[j].error);
      assert.equal(preds11[j].absError, preds17[j].absError);
    }

    const reportM11 = report11.models.find((mod) => mod.modelId === m.id)!;
    const reportM17 = report17.models.find((mod) => mod.modelId === m.id)!;
    approxEqual(reportM11.commonSample.mae, reportM17.commonSample.mae!);
    approxEqual(reportM11.commonSample.meanBias, reportM17.commonSample.meanBias!);
    approxEqual(reportM11.commonSample.within3Pct, reportM17.commonSample.within3Pct!);
  }
});

// ============================================================================
// 9. Exact Common-Sample Parity & Band Reconciliation Across All 17 Models
// ============================================================================

runTest('All 17 models share identical common target games and reconcile scoring bands', () => {
  const games: HistoricalPlayerGameInput[] = [];
  for (let i = 0; i < 25; i++) {
    games.push(
      makePlayerGame(i, {
        playerId: 'p_reconcile',
        eventId: `g_rec_${i}`,
        teamId: '13',
        oppTeamId: '2',
        min: 28,
        pts: 10 + (i % 18),
        teamScore: 100 + (i % 20),
        oppScore: 105 + (i % 15),
      })
    );
  }

  const all17 = [
    ...createDefaultModels(),
    ...createAllExpectedMinutesModels(),
    ...createAllOpponentDefenseModels(),
  ];

  const report = evaluateModels(games, all17, { minPriorGames: 5 });
  assert.equal(report.models.length, 17);
  assert.equal(report.benchmarkModelId, BENCHMARK_MODEL_ID);

  const expectedCommonCount = report.commonTargetKeys.length;
  assert.ok(expectedCommonCount > 0);

  for (const mReport of report.models) {
    assert.equal(
      mReport.commonSampleCount,
      expectedCommonCount,
      `Model ${mReport.modelId} has commonSampleCount=${mReport.commonSampleCount}, expected ${expectedCommonCount}`
    );
    assert.equal(
      mReport.bandReconciliation.predictedBandsReconcile,
      true,
      `Model ${mReport.modelId} predicted bands do not reconcile`
    );
    assert.equal(
      mReport.bandReconciliation.actualBandsReconcile,
      true,
      `Model ${mReport.modelId} actual bands do not reconcile`
    );

    const keys = report.commonPredictionsByModel[mReport.modelId].map((p) => p.targetKey).sort();
    assert.deepEqual(keys, report.commonTargetKeys);
  }
});

// ============================================================================
// 10. Stage 6 Correction Regression Tests
// ============================================================================

runTest('Independent season datasets produce genuinely distinct per-season metrics', () => {
  const models = [
    ...createDefaultModels(),
    ...createAllExpectedMinutesModels(),
    ...createAllOpponentDefenseModels(),
  ];

  const makeSeason = (seasonYear: number, basePts: number, spread: number) => {
    const out: HistoricalPlayerGameInput[] = [];
    for (let i = 0; i < 12; i++) {
      out.push(
        makePlayerGame(i, {
          playerId: 'p_multi',
          eventId: `ms_${seasonYear}_${i}`,
          seasonYear,
          seasonType: 2,
          gameTimestampMs: Date.UTC(seasonYear - 1, 9, 25 + i * 2, 23, 0, 0),
          min: 28 + (i % 5),
          pts: basePts + (i % 2 === 0 ? spread : -spread),
          teamScore: 100 + seasonYear % 10 + i,
          oppScore: 105 + (i % 4) * spread,
        })
      );
    }
    return out;
  };

  const r2025 = evaluateModels(makeSeason(2025, 14, 1), models, { minPriorGames: 5 });
  const r2026 = evaluateModels(makeSeason(2026, 22, 4), models, { minPriorGames: 5 });
  const r2027 = evaluateModels(makeSeason(2027, 30, 8), models, { minPriorGames: 5 });

  const mae2025 = r2025.models.find((m) => m.modelId === BENCHMARK_MODEL_ID)!.commonSample.mae!;
  const mae2026 = r2026.models.find((m) => m.modelId === BENCHMARK_MODEL_ID)!.commonSample.mae!;
  const mae2027 = r2027.models.find((m) => m.modelId === BENCHMARK_MODEL_ID)!.commonSample.mae!;

  assert.notEqual(mae2025, mae2026);
  assert.notEqual(mae2026, mae2027);
  assert.ok(mae2025 < mae2026 && mae2026 < mae2027);
});

runTest('seasonType isolation keeps Regular (2), Playoffs (3), and Play-In (5) separate in defense registry', () => {
  const baseMs = Date.UTC(2025, 9, 20, 23, 0, 0);
  const teamGames: HistoricalTeamGameScoreInput[] = [];

  // Regular season (2): opp '2' allows 95 pts (elite)
  for (let i = 0; i < 6; i++) {
    teamGames.push({
      eventId: `reg_${i}`,
      gameDateUtc: new Date(baseMs + i * 86_400_000).toISOString(),
      gameTimestampMs: baseMs + i * 86_400_000,
      seasonYear: 2026,
      seasonType: 2,
      homeTeamId: '2',
      awayTeamId: '13',
      homeScore: 110,
      awayScore: 95,
      completed: true,
    });
  }
  // Playoffs (3): opp '2' allows 130 pts (porous)
  for (let i = 0; i < 6; i++) {
    teamGames.push({
      eventId: `po_${i}`,
      gameDateUtc: new Date(baseMs + (20 + i) * 86_400_000).toISOString(),
      gameTimestampMs: baseMs + (20 + i) * 86_400_000,
      seasonYear: 2026,
      seasonType: 3,
      homeTeamId: '2',
      awayTeamId: '13',
      homeScore: 100,
      awayScore: 130,
      completed: true,
    });
  }
  // Play-In (5): only 1 game (should NOT inherit Regular or Playoffs)
  teamGames.push({
    eventId: 'pi_0',
    gameDateUtc: new Date(baseMs + 40 * 86_400_000).toISOString(),
    gameTimestampMs: baseMs + 40 * 86_400_000,
    seasonYear: 2026,
    seasonType: 5,
    homeTeamId: '2',
    awayTeamId: '13',
    homeScore: 105,
    awayScore: 108,
    completed: true,
  });

  const registry = buildTeamDefenseRegistryFromGames(teamGames);
  const targetTs = baseMs + 50 * 86_400_000;

  const estReg = estimateOpponentDefense(registry, '2', targetTs, 2026, { seasonType: 2, window: 'std' });
  const estPo = estimateOpponentDefense(registry, '2', targetTs, 2026, { seasonType: 3, window: 'std' });
  const estPi = estimateOpponentDefense(registry, '2', targetTs, 2026, { seasonType: 5, window: 'std' });

  approxEqual(estReg.rawPapg, 95);
  assert.equal(estReg.gamesSampled, 6);
  approxEqual(estPo.rawPapg, 130);
  assert.equal(estPo.gamesSampled, 6);
  assert.equal(estPi.gamesSampled, 1);
  assert.equal(estPi.status, 'insufficient_sample');
  assert.equal(estPi.effectiveRdf, 1.0);
});

runTest('Missing opponent scores are excluded without fabricating pointsAllowed = pointsScored', () => {
  const games: HistoricalPlayerGameInput[] = [
    // Only one team present, no teamScore/oppScore/homeScore/awayScore -> must be excluded
    makePlayerGame(0, { eventId: 'missing_1', teamId: '13', oppTeamId: '2', pts: 28, min: 34 }),
    makePlayerGame(1, { eventId: 'missing_2', teamId: '13', oppTeamId: '2', pts: 24, min: 32 }),
    // Valid explicit score pair -> must be included
    makePlayerGame(2, {
      eventId: 'valid_1',
      teamId: '13',
      oppTeamId: '2',
      pts: 25,
      teamScore: 112,
      oppScore: 104,
    }),
  ];

  const registry = buildTeamDefenseRegistry(games);
  assert.equal(registry.excludedMissingScoreCount, 2);
  const lalGames = registry.teamGamesBySeasonTypeAndTeam.get('2026:2:13');
  assert.ok(lalGames);
  assert.equal(lalGames.length, 1);
  assert.equal(lalGames[0].eventId, 'valid_1');
  assert.equal(lalGames[0].pointsScored, 112);
  assert.equal(lalGames[0].pointsAllowed, 104);
});

runTest('venueGames strictly respects trailing last5, last10, and last20 windows', () => {
  const baseMs = Date.UTC(2025, 9, 20, 23, 0, 0);
  const teamGames: HistoricalTeamGameScoreInput[] = [];

  // Games 0..9: Opponent '2' at HOME allows 180 pts (extreme old blowouts outside last5/last10)
  for (let i = 0; i < 10; i++) {
    teamGames.push({
      eventId: `old_${i}`,
      gameDateUtc: new Date(baseMs + i * 86_400_000).toISOString(),
      gameTimestampMs: baseMs + i * 86_400_000,
      seasonYear: 2026,
      seasonType: 2,
      homeTeamId: '2',
      awayTeamId: '13',
      homeScore: 100,
      awayScore: 180,
      completed: true,
    });
  }

  // Games 10..29 (20 recent games): Opponent '2' at HOME allows 100 pts (elite)
  for (let i = 10; i < 30; i++) {
    teamGames.push({
      eventId: `recent_${i}`,
      gameDateUtc: new Date(baseMs + i * 86_400_000).toISOString(),
      gameTimestampMs: baseMs + i * 86_400_000,
      seasonYear: 2026,
      seasonType: 2,
      homeTeamId: '2',
      awayTeamId: '13',
      homeScore: 110,
      awayScore: 100,
      completed: true,
    });
  }

  const registry = buildTeamDefenseRegistryFromGames(teamGames);
  const targetTs = baseMs + 35 * 86_400_000;

  // Player is away -> opponent '2' is home
  const estL5 = estimateOpponentDefense(registry, '2', targetTs, 2026, { seasonType: 2, window: 'last5', isPlayerHome: false });
  const estL10 = estimateOpponentDefense(registry, '2', targetTs, 2026, { seasonType: 2, window: 'last10', isPlayerHome: false });
  const estL20 = estimateOpponentDefense(registry, '2', targetTs, 2026, { seasonType: 2, window: 'last20', isPlayerHome: false });
  const estStd = estimateOpponentDefense(registry, '2', targetTs, 2026, { seasonType: 2, window: 'std', isPlayerHome: false });

  assert.equal(estL5.venueGamesSampled, 5);
  approxEqual(estL5.venueRawPapg, 100);
  assert.equal(estL10.venueGamesSampled, 10);
  approxEqual(estL10.venueRawPapg, 100);
  assert.equal(estL20.venueGamesSampled, 20);
  approxEqual(estL20.venueRawPapg, 100);
  // Full-season std still includes the 10 old 180-pt games
  assert.equal(estStd.venueGamesSampled, 30);
  assert.ok((estStd.venueRawPapg ?? 0) > 120);
});

runTest('leagueAvgUsedFallback flags small league samples and clears at >= threshold', () => {
  const baseMs = Date.UTC(2025, 9, 20, 23, 0, 0);
  const fewGames: HistoricalTeamGameScoreInput[] = [];
  for (let i = 0; i < 4; i++) {
    // 4 games => 8 team-game entries (< DEFAULT_MIN_LEAGUE_GAMES_THRESHOLD = 10)
    fewGames.push({
      eventId: `few_${i}`,
      gameDateUtc: new Date(baseMs + i * 86_400_000).toISOString(),
      gameTimestampMs: baseMs + i * 86_400_000,
      seasonYear: 2026,
      seasonType: 2,
      homeTeamId: '2',
      awayTeamId: '13',
      homeScore: 100,
      awayScore: 100,
      completed: true,
    });
  }
  const smallReg = buildTeamDefenseRegistryFromGames(fewGames);
  const estSmall = estimateOpponentDefense(smallReg, '2', baseMs + 10 * 86_400_000, 2026, {
    seasonType: 2,
    window: 'std',
  });
  assert.equal(estSmall.leagueAvgUsedFallback, true);
  assert.equal(estSmall.leagueAvgPapg, DEFAULT_LEAGUE_AVG_FALLBACK);
  assert.ok(estSmall.leagueGamesSampled < DEFAULT_MIN_LEAGUE_GAMES_THRESHOLD);
  assert.ok(estSmall.notes.some((n) => n.toLowerCase().includes('fallback')));

  const enoughGames: HistoricalTeamGameScoreInput[] = [...fewGames];
  for (let i = 4; i < 8; i++) {
    // 8 games => 16 team-game entries (>= 10)
    enoughGames.push({
      eventId: `enough_${i}`,
      gameDateUtc: new Date(baseMs + i * 86_400_000).toISOString(),
      gameTimestampMs: baseMs + i * 86_400_000,
      seasonYear: 2026,
      seasonType: 2,
      homeTeamId: '2',
      awayTeamId: '13',
      homeScore: 104,
      awayScore: 104,
      completed: true,
    });
  }
  const bigReg = buildTeamDefenseRegistryFromGames(enoughGames);
  const estBig = estimateOpponentDefense(bigReg, '2', baseMs + 10 * 86_400_000, 2026, {
    seasonType: 2,
    window: 'std',
  });
  assert.equal(estBig.leagueAvgUsedFallback, false);
  assert.equal(estBig.leagueGamesSampled, 16);
  approxEqual(estBig.leagueAvgPapg, 102);
});

runTest('Separate teamDefenseRegistry supplies defense without adding feeder rows to common sample', () => {
  const baseMs = Date.UTC(2025, 9, 20, 23, 0, 0);
  const teamGames: HistoricalTeamGameScoreInput[] = [];
  for (let i = 0; i < 10; i++) {
    teamGames.push({
      eventId: `tg_${i}`,
      gameDateUtc: new Date(baseMs + i * 86_400_000).toISOString(),
      gameTimestampMs: baseMs + i * 86_400_000,
      seasonYear: 2026,
      seasonType: 2,
      homeTeamId: '2',
      awayTeamId: '99',
      homeScore: 105,
      awayScore: 122,
      completed: true,
    });
  }
  const registry = buildTeamDefenseRegistryFromGames(teamGames);

  const playerGames: HistoricalPlayerGameInput[] = [];
  for (let i = 0; i < 8; i++) {
    playerGames.push(
      makePlayerGame(i, {
        playerId: 'only_real_player',
        eventId: `real_g_${i}`,
        gameTimestampMs: baseMs + (12 + i) * 86_400_000,
        teamId: '13',
        oppTeamId: '2',
        isHome: true,
        pts: 20,
      })
    );
  }

  const report = evaluateModels(playerGames, [createSeasonAverageModel(), createOpponentDefenseStdModel()], {
    minPriorGames: 5,
    teamDefenseRegistry: registry,
  });

  // 8 player games - 5 skipped = 3 common targets, ZERO feeder rows
  assert.equal(report.commonTargetKeys.length, 3);
  for (const key of report.commonTargetKeys) {
    assert.ok(key.startsWith('only_real_player|'), `Unexpected key in common sample: ${key}`);
  }
  const oppPred = report.commonPredictionsByModel['claude_exp_opp_std'][0];
  assert.equal(oppPred.adjustments?.find((a) => a.id === 'opponent_defense')?.applied, true);
});

runTest('TargetGameFeatures omits target-game final scores (teamScore/oppScore/homeScore/awayScore)', () => {
  const seenKeys: string[] = [];
  const spyModel = {
    id: 'spy_target_features',
    name: 'Spy Model',
    version: '1.0.0',
    description: 'Inspects frozen targetGame keys',
    configHash: 'sha256:spy',
    predict(ctx: Parameters<ReturnType<typeof createSeasonAverageModel>['predict']>[0]) {
      seenKeys.push(...Object.keys(ctx.targetGame));
      return { predictedPoints: 20, baseProjection: 20, priorGamesUsed: ctx.priorGames.length, seasonPriorGamesUsed: ctx.seasonPriorGames.length };
    },
  };

  const games: HistoricalPlayerGameInput[] = [];
  for (let i = 0; i < 6; i++) {
    games.push(
      makePlayerGame(i, {
        playerId: 'p_spy',
        eventId: `spy_${i}`,
        pts: 20,
        teamScore: 111,
        oppScore: 109,
        homeScore: 111,
        awayScore: 109,
      })
    );
  }
  evaluateModels(games, [spyModel], { minPriorGames: 5 });

  assert.ok(seenKeys.length > 0);
  for (const forbidden of ['teamScore', 'oppScore', 'homeScore', 'awayScore', 'pts', 'min']) {
    assert.equal(
      seenKeys.includes(forbidden),
      false,
      `Forbidden target-game field "${forbidden}" leaked onto TargetGameFeatures`
    );
  }
});

runTest('Passing teamDefenseRegistry: null cleanly marks all 6 opp-defense models unavailable while keeping Stage 5 unchanged', () => {
  const games: HistoricalPlayerGameInput[] = [];
  for (let i = 0; i < 10; i++) {
    games.push(
      makePlayerGame(i, {
        playerId: 'p_null_reg',
        eventId: `null_reg_${i}`,
        teamId: '13',
        oppTeamId: '2',
        pts: 18 + (i % 6),
        min: 30,
        teamScore: 105,
        oppScore: 120,
      })
    );
  }

  const stage5 = [...createDefaultModels(), ...createAllExpectedMinutesModels()];
  const oppModels = createAllOpponentDefenseModels();

  const baselineReport = evaluateModels(games, stage5, { minPriorGames: 5 });
  const nullRegReport = evaluateModels(games, [...stage5, ...oppModels], {
    minPriorGames: 5,
    teamDefenseRegistry: null,
  });

  // Stage 5 models must be bit-for-bit identical
  for (const m of stage5) {
    const bp = baselineReport.commonPredictionsByModel[m.id];
    const np = nullRegReport.commonPredictionsByModel[m.id];
    assert.equal(bp.length, np.length);
    for (let i = 0; i < bp.length; i++) {
      assert.equal(np[i].predictedPoints, bp[i].predictedPoints);
    }
  }

  // All 6 opponent-defense models must report status: 'unavailable' and applied: false
  for (const om of oppModels) {
    const preds = nullRegReport.commonPredictionsByModel[om.id];
    assert.ok(preds.length > 0);
    for (const p of preds) {
      const oppAdj = p.adjustments?.find((a) => a.id === 'opponent_defense');
      assert.ok(oppAdj, `Missing opponent_defense adjustment on ${om.id}`);
      assert.equal(oppAdj.applied, false);
      assert.equal(oppAdj.status, 'unavailable');
    }
  }
});

console.log(`\n========================================`);
console.log(`ALL ${passed} OPPONENT DEFENSE TESTS PASSED!`);
console.log(`========================================\n`);
