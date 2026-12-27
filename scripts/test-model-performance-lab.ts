import assert from 'node:assert/strict';
import {
  EXISTING_LIVE_MODEL_ASSESSMENT,
  computeAccuracyMetrics,
  computeMean,
  computeSeasonWindowAverages,
  computeTrailingAverage,
  createClaudeExperimentalModel,
  createDefaultModels,
  createSeasonAverageModel,
  createWeightedAverageModel,
  evaluateModels,
  formatSeasonLabel,
  fromHistoryPlayerGameLog,
  prepareHistoricalGames,
  targetKeyOf,
  type HistoricalPlayerGameInput,
  type PointsPredictionModel,
  type PredictionContext,
} from '../src/lib/modelPerformanceLab';
import type { HistoryPlayerGameLogItem } from '../src/types';

function makeGame(
  overrides: Partial<HistoricalPlayerGameInput> & {
    eventId: string;
    dayIndex?: number;
    pts?: number | null;
    min?: number | null;
  }
): HistoricalPlayerGameInput {
  const day = overrides.dayIndex ?? 1;
  const date = new Date(Date.UTC(2025, 0, day, 0, 0, 0));
  return {
    playerId: overrides.playerId ?? 'p1',
    playerName: overrides.playerName ?? 'Test Player',
    eventId: overrides.eventId,
    gameDateUtc: overrides.gameDateUtc ?? date.toISOString(),
    gameDate: overrides.gameDate ?? date.toISOString().slice(0, 10),
    gameTimestampMs: overrides.gameTimestampMs,
    seasonYear: overrides.seasonYear ?? 2025,
    seasonType: overrides.seasonType ?? 2,
    teamId: overrides.teamId ?? '1',
    oppTeamId: overrides.oppTeamId ?? '2',
    isHome: overrides.isHome ?? true,
    gameCompleted: overrides.gameCompleted !== undefined ? overrides.gameCompleted : true,
    playerStatus: overrides.playerStatus ?? 'played',
    didNotPlay: overrides.didNotPlay ?? false,
    statsComplete: overrides.statsComplete !== undefined ? overrides.statsComplete : true,
    valuesComplete: overrides.valuesComplete !== undefined ? overrides.valuesComplete : true,
    min: 'min' in overrides ? overrides.min! : 30,
    pts: 'pts' in overrides ? overrides.pts! : 20,
    opponentDefenseAdj: overrides.opponentDefenseAdj ?? null,
    missingTeammateAdj: overrides.missingTeammateAdj ?? null,
    expectedMinutes: overrides.expectedMinutes ?? null,
  };
}

function approxEqual(actual: number | null, expected: number, eps = 1e-9, msg?: string): void {
  assert.notEqual(actual, null, msg ?? `Expected ${expected}, got null`);
  assert.ok(
    Math.abs((actual as number) - expected) <= eps,
    `${msg ? `${msg}: ` : ''}expected ${expected}, got ${actual}`
  );
}

let passed = 0;
function runTest(name: string, fn: () => void): void {
  fn();
  passed++;
  console.log(`PASS: ${name}`);
}

// 1. Season average calculation (strictly same-season)
runTest('season average uses only eligible prior games in the same season', () => {
  const games: HistoricalPlayerGameInput[] = [
    // Prior season games (must NOT bleed into 2025 season average)
    makeGame({ eventId: '100', seasonYear: 2024, gameDateUtc: '2024-03-01T00:00:00Z', pts: 40 }),
    makeGame({ eventId: '101', seasonYear: 2024, gameDateUtc: '2024-03-03T00:00:00Z', pts: 44 }),
    // Current season 2025: 5 prior games [10, 12, 14, 16, 18] => mean = 14
    makeGame({ eventId: '201', seasonYear: 2025, dayIndex: 1, pts: 10 }),
    makeGame({ eventId: '202', seasonYear: 2025, dayIndex: 2, pts: 12 }),
    makeGame({ eventId: '203', seasonYear: 2025, dayIndex: 3, pts: 14 }),
    makeGame({ eventId: '204', seasonYear: 2025, dayIndex: 4, pts: 16 }),
    makeGame({ eventId: '205', seasonYear: 2025, dayIndex: 5, pts: 18 }),
    // Target game (actual = 20)
    makeGame({ eventId: '206', seasonYear: 2025, dayIndex: 6, pts: 20 }),
  ];

  const report = evaluateModels(games, [createSeasonAverageModel()], { minPriorGames: 5 });
  const preds = report.commonPredictionsByModel.season_average;
  assert.equal(preds.length, 1);
  assert.equal(preds[0].eventId, '206');
  assert.equal(preds[0].seasonPriorGamesAvailable, 5);
  assert.equal(preds[0].priorGamesAvailable, 7);
  approxEqual(preds[0].predictedPoints, 14);
  approxEqual(preds[0].actualPoints, 20);
  approxEqual(preds[0].error, -6);
  approxEqual(preds[0].absError, 6);
});

// 2. Last 5, Last 10, Last 20 trailing averages
runTest('last 5, last 10, and last 20 trailing averages compute exact values and return null when unavailable', () => {
  // 22 games with points 1..22
  const input = Array.from({ length: 22 }, (_, i) =>
    makeGame({ eventId: String(1000 + i), dayIndex: i + 1, pts: i + 1 })
  );
  const prepared = prepareHistoricalGames(input);
  const games = prepared.eligibleByPlayer.get('p1') ?? [];
  assert.equal(games.length, 22);

  // Full 22-game windows
  approxEqual(computeMean(games.map((g) => g.pts)), 11.5);
  approxEqual(computeTrailingAverage(games, 5), (18 + 19 + 20 + 21 + 22) / 5); // 20
  approxEqual(computeTrailingAverage(games, 10), (13 + 22) / 2); // 17.5
  approxEqual(computeTrailingAverage(games, 20), (3 + 22) / 2); // 12.5

  const fullWindows = computeSeasonWindowAverages(games);
  assert.ok(fullWindows);
  approxEqual(fullWindows.seasonToDate, 11.5);
  approxEqual(fullWindows.last5, 20);
  approxEqual(fullWindows.last10, 17.5);
  approxEqual(fullWindows.last20, 12.5);

  // Only 7 games: L5 available, L10 and L20 null
  const sevenWindows = computeSeasonWindowAverages(games.slice(0, 7));
  assert.ok(sevenWindows);
  approxEqual(sevenWindows.seasonToDate, 4);
  approxEqual(sevenWindows.last5, (3 + 4 + 5 + 6 + 7) / 5); // 5
  assert.equal(sevenWindows.last10, null);
  assert.equal(sevenWindows.last20, null);
});

// 3. Weighted average calculation (full windows, re-normalization, validation)
runTest('weighted average computes exact blend, re-normalizes partial windows, and validates weights', () => {
  // Build 20 prior games [1..20] + 1 target game
  const games = [
    ...Array.from({ length: 20 }, (_, i) =>
      makeGame({ eventId: String(300 + i), dayIndex: i + 1, pts: i + 1 })
    ),
    makeGame({ eventId: '399', dayIndex: 25, pts: 21 }),
  ];
  // For prior [1..20]:
  // STD = 10.5, L5 = (16+17+18+19+20)/5 = 18, L10 = 15.5, L20 = 10.5
  const weightedModel = createWeightedAverageModel({
    seasonToDate: 0.1,
    last5: 0.4,
    last10: 0.3,
    last20: 0.2,
  });
  const expectedFull = 0.1 * 10.5 + 0.4 * 18 + 0.3 * 15.5 + 0.2 * 10.5; // 1.05 + 7.2 + 4.65 + 2.1 = 15.0
  const report = evaluateModels(games, [weightedModel], { minPriorGames: 20 });
  const pred = report.commonPredictionsByModel.weighted_average[0];
  approxEqual(pred.predictedPoints, expectedFull, 1e-9, 'full 20-game weighted blend');
  approxEqual(pred.windowAverages?.last5 ?? null, 18);
  approxEqual(pred.windowAverages?.last10 ?? null, 15.5);
  approxEqual(pred.windowAverages?.last20 ?? null, 10.5);

  // Partial window re-normalization (only 5 prior games: [10, 10, 10, 20, 20] => STD=14, L5=14)
  // Using [10, 12, 14, 16, 18, 20] (6 prior games):
  // STD = 15, L5 = (12+14+16+18+20)/5 = 16; L10=null, L20=null
  // Active weights: STD=0.1, L5=0.4 => sum 0.5 => (0.1*15 + 0.4*16)/0.5 = 7.9/0.5 = 15.8
  const partialGames = [
    ...[10, 12, 14, 16, 18, 20].map((pts, i) =>
      makeGame({ eventId: String(400 + i), dayIndex: i + 1, pts })
    ),
    makeGame({ eventId: '499', dayIndex: 10, pts: 15 }),
  ];
  const partialReport = evaluateModels(partialGames, [weightedModel], { minPriorGames: 5 });
  const sixPriorPred = partialReport.commonPredictionsByModel.weighted_average.find(
    (p) => p.eventId === '499'
  );
  assert.ok(sixPriorPred);
  approxEqual(sixPriorPred.predictedPoints, 15.8, 1e-9, 'partial window re-normalization');
  assert.ok(sixPriorPred.notes?.[0]?.includes('Re-normalized'));

  // Positive weight ONLY on L20 with < 20 games => abstains cleanly (returns null)
  const l20OnlyModel = createWeightedAverageModel({
    seasonToDate: 0,
    last5: 0,
    last10: 0,
    last20: 1,
  });
  const l20Report = evaluateModels(partialGames, [l20OnlyModel], { minPriorGames: 5 });
  assert.equal(l20Report.commonPredictionsByModel.weighted_average.length, 0);

  // Invalid weights throw
  assert.throws(() => createWeightedAverageModel({ seasonToDate: -1, last5: 1, last10: 0, last20: 0 }));
  assert.throws(() => createWeightedAverageModel({ seasonToDate: 0, last5: 0, last10: 0, last20: 0 }));
});

// 4. Minimum previous-game requirement
runTest('minimum previous-game requirement defaults to 5 and respects custom config', () => {
  const games = Array.from({ length: 8 }, (_, i) =>
    makeGame({ eventId: String(500 + i), dayIndex: i + 1, pts: 10 + i })
  );
  const defaultReport = evaluateModels(games, [createSeasonAverageModel()]);
  assert.equal(defaultReport.config.minPriorGames, 5);
  assert.equal(defaultReport.skippedInsufficientHistory.length, 5);
  assert.equal(defaultReport.commonPredictionsByModel.season_average.length, 3); // games 6, 7, 8

  const min3Report = evaluateModels(games, [createSeasonAverageModel()], { minPriorGames: 3 });
  assert.equal(min3Report.skippedInsufficientHistory.length, 3);
  assert.equal(min3Report.commonPredictionsByModel.season_average.length, 5);
});

// 5. Chronological ordering (shuffled inputs + same-timestamp event ID tie-breaking)
runTest('chronological ordering sorts shuffled records and breaks timestamp ties by numeric eventId', () => {
  const shuffled = [
    makeGame({ eventId: '10', gameDateUtc: '2025-01-01T00:00:00Z', pts: 30 }),
    makeGame({ eventId: '2', gameDateUtc: '2025-01-01T00:00:00Z', pts: 10 }),
    makeGame({ eventId: '50', gameDateUtc: '2025-01-03T00:00:00Z', pts: 20 }),
    makeGame({ eventId: '30', gameDateUtc: '2025-01-02T00:00:00Z', pts: 15 }),
    makeGame({ eventId: '40', gameDateUtc: '2025-01-02T00:00:00Z', pts: 25 }),
    makeGame({ eventId: '60', gameDateUtc: '2025-01-04T00:00:00Z', pts: 99 }),
  ];

  const prepared = prepareHistoricalGames(shuffled);
  const ordered = prepared.eligibleByPlayer.get('p1') ?? [];
  assert.deepEqual(
    ordered.map((g) => g.eventId),
    ['2', '10', '30', '40', '50', '60']
  );

  const report = evaluateModels(shuffled, [createSeasonAverageModel()], { minPriorGames: 5 });
  // Mean of [10, 30, 15, 25, 20] = 20
  assert.equal(report.commonPredictionsByModel.season_average.length, 1);
  assert.equal(report.commonPredictionsByModel.season_average[0].eventId, '60');
  approxEqual(report.commonPredictionsByModel.season_average[0].predictedPoints, 20);
});

// 6. No future-data leakage
runTest('no future-data leakage: changing or appending future games never alters earlier predictions', () => {
  const baseGames = [10, 12, 14, 16, 18, 20, 22].map((pts, i) =>
    makeGame({ eventId: String(600 + i), dayIndex: i + 1, pts })
  );
  const withExtremeFuture = [
    ...baseGames,
    makeGame({ eventId: '699', dayIndex: 30, pts: 100 }),
    makeGame({ eventId: '700', dayIndex: 31, pts: 0 }),
  ];

  const r1 = evaluateModels(baseGames, createDefaultModels(), { minPriorGames: 5 });
  const r2 = evaluateModels(withExtremeFuture, createDefaultModels(), { minPriorGames: 5 });

  for (const modelId of ['season_average', 'weighted_average', 'claude_experimental']) {
    const p1 = r1.commonPredictionsByModel[modelId];
    const p2 = r2.commonPredictionsByModel[modelId].filter(
      (p) => p.eventId !== '699' && p.eventId !== '700'
    );
    assert.equal(p1.length, p2.length);
    for (let i = 0; i < p1.length; i++) {
      approxEqual(p2[i].predictedPoints, p1[i].predictedPoints, 1e-12, `leak check ${modelId}`);
    }
  }
});

// 7. No target-game actuals leakage (runtime + value invariance)
runTest('no target-game actuals leakage: target pts/min are stripped and frozen in PredictionContext', () => {
  let inspected = false;
  const spyModel: PointsPredictionModel = {
    id: 'spy_model',
    name: 'Spy Model',
    version: '1.0.0',
    description: 'Verifies target actuals are excluded from context.',
    predict(ctx: PredictionContext) {
      inspected = true;
      assert.equal('pts' in ctx.targetGame, false, 'targetGame must not expose actual pts');
      assert.equal('min' in ctx.targetGame, false, 'targetGame must not expose actual min');
      assert.equal(Object.isFrozen(ctx), true, 'PredictionContext must be frozen');
      assert.equal(Object.isFrozen(ctx.targetGame), true, 'targetGame must be frozen');
      assert.equal(Object.isFrozen(ctx.priorGames), true, 'priorGames must be frozen');
      assert.equal(Object.isFrozen(ctx.seasonPriorGames), true, 'seasonPriorGames must be frozen');
      const sum = ctx.seasonPriorGames.reduce((acc, g) => acc + g.pts, 0);
      return {
        predictedPoints: sum / ctx.seasonPriorGames.length,
        baseProjection: sum / ctx.seasonPriorGames.length,
        priorGamesUsed: ctx.seasonPriorGames.length,
        seasonPriorGamesUsed: ctx.seasonPriorGames.length,
      };
    },
  };

  const gamesA = [10, 12, 14, 16, 18, 20].map((pts, i) =>
    makeGame({ eventId: String(700 + i), dayIndex: i + 1, pts })
  );
  const gamesB = [10, 12, 14, 16, 18, 55].map((pts, i) =>
    makeGame({ eventId: String(700 + i), dayIndex: i + 1, pts, min: i === 5 ? 48 : 30 })
  );

  const reportA = evaluateModels(gamesA, [spyModel, createSeasonAverageModel()], { minPriorGames: 5 });
  const reportB = evaluateModels(gamesB, [spyModel, createSeasonAverageModel()], { minPriorGames: 5 });

  assert.equal(inspected, true);
  approxEqual(
    reportA.commonPredictionsByModel.spy_model[0].predictedPoints,
    reportB.commonPredictionsByModel.spy_model[0].predictedPoints
  );
  approxEqual(reportA.commonPredictionsByModel.spy_model[0].actualPoints, 20);
  approxEqual(reportB.commonPredictionsByModel.spy_model[0].actualPoints, 55);
});

// 8. DNP, unknown status, and non-completed game exclusion
runTest('excludes DNP, didNotPlay, unknown status, and incomplete games', () => {
  const input: HistoricalPlayerGameInput[] = [
    makeGame({ eventId: '801', dayIndex: 1, playerStatus: 'dnp', pts: null, min: null }),
    makeGame({ eventId: '802', dayIndex: 2, playerStatus: 'played', didNotPlay: true, pts: 0, min: 0 }),
    makeGame({ eventId: '803', dayIndex: 3, playerStatus: 'unknown', pts: 12, min: 20 }),
    makeGame({ eventId: '804', dayIndex: 4, gameCompleted: false, pts: 18, min: 28 }),
    makeGame({ eventId: '805', dayIndex: 5, gameCompleted: null, pts: 18, min: 28 }),
    makeGame({ eventId: '806', dayIndex: 6, pts: 22, min: 31 }),
  ];

  const prepared = prepareHistoricalGames(input);
  assert.equal(prepared.eligibleCount, 1);
  assert.equal(prepared.eligibleByPlayer.get('p1')?.[0].eventId, '806');
  assert.equal(prepared.exclusionCounts.player_dnp, 2);
  assert.equal(prepared.exclusionCounts.player_status_unknown, 1);
  assert.equal(prepared.exclusionCounts.game_not_completed, 2);
});

// 9. Missing-stat exclusion (never coerced to 0)
runTest('excludes missing, NaN, or incomplete stats without coercing to zero', () => {
  const input: HistoricalPlayerGameInput[] = [
    makeGame({ eventId: '901', dayIndex: 1, pts: null, min: 28 }),
    makeGame({ eventId: '902', dayIndex: 2, pts: Number.NaN, min: 28 }),
    makeGame({ eventId: '903', dayIndex: 3, pts: -3, min: 28 }),
    makeGame({ eventId: '904', dayIndex: 4, pts: 15, min: null }),
    makeGame({ eventId: '905', dayIndex: 5, pts: 15, min: 0 }),
    makeGame({ eventId: '906', dayIndex: 6, pts: 15, min: 25, statsComplete: false }),
    makeGame({ eventId: '907', dayIndex: 7, pts: 15, min: 25, valuesComplete: false }),
    makeGame({ eventId: '908', dayIndex: 8, gameDateUtc: 'not-a-date', pts: 15, min: 25 }),
    // Valid 0-point game played for 10 minutes MUST be kept (legitimate 0 != missing)
    makeGame({ eventId: '909', dayIndex: 9, pts: 0, min: 10 }),
  ];

  const prepared = prepareHistoricalGames(input);
  assert.equal(prepared.eligibleCount, 1);
  assert.equal(prepared.eligibleByPlayer.get('p1')?.[0].eventId, '909');
  assert.equal(prepared.eligibleByPlayer.get('p1')?.[0].pts, 0);
  assert.equal(prepared.exclusionCounts.missing_or_invalid_pts, 3);
  assert.equal(prepared.exclusionCounts.missing_or_invalid_min, 2);
  assert.equal(prepared.exclusionCounts.incomplete_stats, 2);
  assert.equal(prepared.exclusionCounts.invalid_timestamp, 1);
});

// 10. Duplicate event handling (identical deduped, conflicting quarantined)
runTest('duplicate event handling deduplicates identical copies and excludes conflicting copies', () => {
  const input: HistoricalPlayerGameInput[] = [
    // Identical duplicate -> keep 1
    makeGame({ eventId: '1001', dayIndex: 1, pts: 20, min: 30 }),
    makeGame({ eventId: '1001', dayIndex: 1, pts: 20, min: 30 }),
    // Conflicting duplicate -> exclude BOTH
    makeGame({ eventId: '1002', dayIndex: 2, pts: 20, min: 30 }),
    makeGame({ eventId: '1002', dayIndex: 2, pts: 24, min: 30 }),
    // Normal game
    makeGame({ eventId: '1003', dayIndex: 3, pts: 18, min: 29 }),
  ];

  const prepared = prepareHistoricalGames(input);
  const kept = (prepared.eligibleByPlayer.get('p1') ?? []).map((g) => g.eventId);
  assert.deepEqual(kept, ['1001', '1003']);
  assert.equal(prepared.exclusionCounts.duplicate_identical_deduped, 1);
  assert.equal(prepared.exclusionCounts.duplicate_conflicting_event, 2);
});

// 11, 12, 13. MAE, signed mean bias, and within-3/5/10 pts percentages (including exact boundaries)
runTest('MAE, signed bias, and within-3/5/10 percentages match hand calculations and boundary values', () => {
  // Craft a constant model predicting 19.3 so 16.3 gives exact 3.0 boundary test
  const constantModel = (id: string, pred: number): PointsPredictionModel => ({
    id,
    name: `Const ${pred}`,
    version: '1.0.0',
    description: 'Constant prediction for exact metric verification.',
    predict: () => ({
      predictedPoints: pred,
      baseProjection: pred,
      priorGamesUsed: 0,
      seasonPriorGamesUsed: 0,
    }),
  });

  // Errors (pred - actual) when pred = 19.3:
  // actual 16.3 -> err = +3.0, |err| = 3.0 (within 3, 5, 10)
  // actual 24.3 -> err = -5.0, |err| = 5.0 (within 5, 10)
  // actual 9.3  -> err = +10.0, |err| = 10.0 (within 10)
  // actual 31.3 -> err = -12.0, |err| = 12.0 (outside 10)
  const games = [16.3, 24.3, 9.3, 31.3].map((pts, i) =>
    makeGame({ eventId: String(1100 + i), dayIndex: i + 1, pts })
  );

  const report = evaluateModels(games, [constantModel('c_19_3', 19.3)], {
    minPriorGames: 0,
    smallSampleThreshold: 10,
  });
  const m = report.models[0].commonSample;
  assert.equal(m.predictionCount, 4);
  approxEqual(m.mae, (3 + 5 + 10 + 12) / 4); // 7.5
  approxEqual(m.meanBias, (3 - 5 + 10 - 12) / 4); // -1.0 (under-predicting)
  approxEqual(m.within3Pct, 25);
  approxEqual(m.within5Pct, 50);
  approxEqual(m.within10Pct, 75);
  assert.equal(m.smallSample, true);
  assert.ok(m.smallSampleWarning);

  // Positive bias check (over-predicting)
  const overReport = evaluateModels(
    [makeGame({ eventId: '1150', dayIndex: 1, pts: 10 })],
    [constantModel('c_over', 14)],
    { minPriorGames: 0 }
  );
  approxEqual(overReport.models[0].commonSample.meanBias, 4);
  approxEqual(overReport.models[0].commonSample.mae, 4);
});

// 14. Common-sample comparison across models with different coverage
runTest('common-sample comparison aligns identical target games and sorts by lowest MAE', () => {
  // Model A predicts every game (very accurate on shared games, terrible on extra game)
  const modelA: PointsPredictionModel = {
    id: 'model_a',
    name: 'Model A',
    version: '1.0.0',
    description: 'Predicts all games.',
    predict(ctx) {
      if (ctx.targetGame.eventId === '1201') {
        return { predictedPoints: 21, baseProjection: 21, priorGamesUsed: 0, seasonPriorGamesUsed: 0 };
      }
      if (ctx.targetGame.eventId === '1202') {
        return { predictedPoints: 19, baseProjection: 19, priorGamesUsed: 0, seasonPriorGamesUsed: 0 };
      }
      // Extra game only Model A predicts (huge error = 50)
      return { predictedPoints: 70, baseProjection: 70, priorGamesUsed: 0, seasonPriorGamesUsed: 0 };
    },
  };

  // Model B abstains on event 1203, predicts 1201 and 1202 with worse accuracy than Model A
  const modelB: PointsPredictionModel = {
    id: 'model_b',
    name: 'Model B',
    version: '1.0.0',
    description: 'Abstains on event 1203.',
    predict(ctx) {
      if (ctx.targetGame.eventId === '1203') return null;
      return { predictedPoints: 15, baseProjection: 15, priorGamesUsed: 0, seasonPriorGamesUsed: 0 };
    },
  };

  const games = [
    makeGame({ eventId: '1201', dayIndex: 1, pts: 20 }),
    makeGame({ eventId: '1202', dayIndex: 2, pts: 20 }),
    makeGame({ eventId: '1203', dayIndex: 3, pts: 20 }),
  ];

  const report = evaluateModels(games, [modelB, modelA], { minPriorGames: 0 });
  assert.deepEqual(report.commonTargetKeys, [targetKeyOf('p1', '1201'), targetKeyOf('p1', '1202')]);
  assert.equal(report.summary.commonTargetGamesCount, 2);

  // Sorted lowest common-sample MAE first: Model A (MAE=1) before Model B (MAE=5)
  assert.equal(report.models[0].modelId, 'model_a');
  assert.equal(report.models[1].modelId, 'model_b');
  approxEqual(report.models[0].commonSample.mae, 1);
  assert.equal(report.models[0].totalPredictionCount, 3);
  approxEqual(report.models[0].allAvailable.mae, (1 + 1 + 50) / 3);
  approxEqual(report.models[1].commonSample.mae, 5);
  assert.equal(report.models[1].totalPredictionCount, 2);
});

// 15. Small-sample warnings and conservative winner logic
runTest('flags small samples and avoids declaring a winner when sample is small or MAE gap is negligible', () => {
  const mkConst = (id: string, val: number): PointsPredictionModel => ({
    id,
    name: id,
    version: '1.0.0',
    description: 'Constant model',
    predict: () => ({ predictedPoints: val, baseProjection: val, priorGamesUsed: 0, seasonPriorGamesUsed: 0 }),
  });

  // Small sample (5 games) even with large MAE gap -> meaningfulDifferenceObserved MUST be false
  const fiveGames = Array.from({ length: 5 }, (_, i) =>
    makeGame({ eventId: String(1300 + i), dayIndex: i + 1, pts: 20 })
  );
  const smallReport = evaluateModels(fiveGames, [mkConst('close', 20), mkConst('far', 25)], {
    minPriorGames: 0,
    smallSampleThreshold: 30,
    meaningfulMaeDiffThreshold: 0.25,
  });
  assert.equal(smallReport.summary.commonSampleIsSmall, true);
  assert.equal(smallReport.summary.meaningfulDifferenceObserved, false);
  assert.ok(smallReport.summary.interpretationNote.toLowerCase().includes('no winner'));

  // Large sample (30 games) with tiny MAE gap (0.10 < 0.25) -> meaningfulDifferenceObserved MUST be false
  const thirtyGames = Array.from({ length: 30 }, (_, i) =>
    makeGame({ eventId: String(1400 + i), dayIndex: i + 1, pts: 20 })
  );
  const closeReport = evaluateModels(thirtyGames, [mkConst('m1', 20.1), mkConst('m2', 20.2)], {
    minPriorGames: 0,
    smallSampleThreshold: 30,
    meaningfulMaeDiffThreshold: 0.25,
  });
  assert.equal(closeReport.summary.commonSampleIsSmall, false);
  assert.equal(closeReport.summary.meaningfulDifferenceObserved, false);
  assert.ok(closeReport.summary.interpretationNote.toLowerCase().includes('no clear winner'));

  // Large sample (30 games) with clear MAE gap (1.0 >= 0.25) -> meaningfulDifferenceObserved is true
  const clearReport = evaluateModels(thirtyGames, [mkConst('m1', 20), mkConst('m2', 21)], {
    minPriorGames: 0,
    smallSampleThreshold: 30,
    meaningfulMaeDiffThreshold: 0.25,
  });
  assert.equal(clearReport.summary.meaningfulDifferenceObserved, true);
  approxEqual(clearReport.summary.topTwoMaeGap, 1.0);
});

// 16. Players with insufficient histories
runTest('tracks players with insufficient history cleanly without errors', () => {
  const input: HistoricalPlayerGameInput[] = [
    // Player p_short has only 3 eligible games (< minPriorGames=5)
    makeGame({ playerId: 'p_short', playerName: 'Short History', eventId: '1501', dayIndex: 1, pts: 8 }),
    makeGame({ playerId: 'p_short', playerName: 'Short History', eventId: '1502', dayIndex: 2, pts: 10 }),
    makeGame({ playerId: 'p_short', playerName: 'Short History', eventId: '1503', dayIndex: 3, pts: 12 }),
    // Player p_ok has 6 eligible games (1 evaluable target)
    ...[10, 12, 14, 16, 18, 20].map((pts, i) =>
      makeGame({ playerId: 'p_ok', playerName: 'Enough History', eventId: String(1510 + i), dayIndex: i + 1, pts })
    ),
  ];

  const report = evaluateModels(input, createDefaultModels(), { minPriorGames: 5 });
  assert.equal(report.summary.totalPlayersSeen, 2);
  assert.equal(report.summary.playersWithEvaluations, 1);
  assert.equal(report.summary.insufficientHistoryPlayers.length, 1);
  assert.equal(report.summary.insufficientHistoryPlayers[0].playerId, 'p_short');
  assert.equal(report.summary.insufficientHistoryPlayers[0].eligibleGames, 3);
  assert.equal(report.summary.insufficientHistoryPlayers[0].evaluableGames, 0);
  assert.equal(report.summary.commonTargetGamesCount, 1);
});

// 17. Claude Experimental records adjustments separately without applying them
runTest('Claude Experimental keeps predictedPoints equal to season average and never auto-applies adjustments', () => {
  const games = [
    ...[10, 14, 18, 22, 26].map((pts, i) =>
      makeGame({ eventId: String(1600 + i), dayIndex: i + 1, pts })
    ),
    makeGame({
      eventId: '1605',
      dayIndex: 6,
      pts: 30,
      opponentDefenseAdj: 2.5,
      missingTeammateAdj: 3.0,
      expectedMinutes: 36,
    }),
  ];

  const report = evaluateModels(
    games,
    [createSeasonAverageModel(), createClaudeExperimentalModel()],
    { minPriorGames: 5 }
  );
  const seasonPred = report.commonPredictionsByModel.season_average[0];
  const claudePred = report.commonPredictionsByModel.claude_experimental[0];

  approxEqual(claudePred.predictedPoints, seasonPred.predictedPoints);
  approxEqual(claudePred.predictedPoints, 18); // mean of 10,14,18,22,26
  approxEqual(claudePred.baseProjection, 18);
  assert.equal(claudePred.adjustments?.length, 3);
  for (const adj of claudePred.adjustments ?? []) {
    assert.equal(adj.applied, false);
    assert.equal(adj.status, 'not_applied');
  }
  assert.equal(claudePred.adjustments?.[0].id, 'opponent_defense');
  approxEqual(claudePred.adjustments?.[0].value ?? null, 2.5);
  assert.equal(claudePred.adjustments?.[1].id, 'missing_teammate');
  approxEqual(claudePred.adjustments?.[1].value ?? null, 3.0);
  assert.equal(claudePred.adjustments?.[2].id, 'expected_minutes');
  approxEqual(claudePred.adjustments?.[2].value ?? null, 36);
});

// 18. Grouping by season, player, and predicted points band
runTest('groups evaluation metrics cleanly by season, player, and predicted points band', () => {
  const games = [
    // Low scorer (~8 pts) in 2024
    ...Array.from({ length: 6 }, (_, i) =>
      makeGame({
        playerId: 'p_low',
        playerName: 'Role Player',
        eventId: String(1700 + i),
        seasonYear: 2024,
        gameDateUtc: `2024-01-0${i + 1}T00:00:00Z`,
        pts: 8,
      })
    ),
    // High scorer (~28 pts) in 2025
    ...Array.from({ length: 6 }, (_, i) =>
      makeGame({
        playerId: 'p_high',
        playerName: 'Star Scorer',
        eventId: String(1800 + i),
        seasonYear: 2025,
        gameDateUtc: `2025-01-0${i + 1}T00:00:00Z`,
        pts: 28,
      })
    ),
  ];

  const report = evaluateModels(games, [createSeasonAverageModel()], { minPriorGames: 5 });
  const m = report.models[0];
  assert.deepEqual(
    m.bySeason.map((s) => s.seasonLabel),
    ['2023-24', '2024-25']
  );
  assert.deepEqual(
    m.byPlayer.map((p) => p.playerId),
    ['p_low', 'p_high']
  );
  assert.deepEqual(
    m.byPointsBand.map((b) => b.key),
    ['under_10', '25_plus']
  );
  assert.equal(formatSeasonLabel(2025), '2024-25');
});

// 19. Adapter from existing HistoryPlayerGameLogItem + live model compatibility note
runTest('adapts existing HistoryPlayerGameLogItem and documents live model omission', () => {
  const logItem: HistoryPlayerGameLogItem = {
    eventId: '401584690',
    gameDateUtc: '2024-11-01T00:00:00Z',
    gameDate: '2024-10-31',
    seasonYear: 2025,
    seasonLabel: '2024-25',
    seasonType: 2,
    teamId: '13',
    teamAbbr: 'LAL',
    teamName: 'Los Angeles Lakers',
    oppTeamId: '2',
    oppTeamAbbr: 'BOS',
    oppTeamName: 'Boston Celtics',
    isHome: true,
    homeScore: 112,
    awayScore: 108,
    winnerTeamId: '13',
    playerStatus: 'played',
    didNotPlay: false,
    starter: true,
    ejected: false,
    rawReason: null,
    minRaw: null,
    statsComplete: true,
    valuesComplete: true,
    min: 35.5,
    pts: 27,
    reb: 8,
    ast: 6,
    stl: 1,
    blk: 1,
    fgm: 10,
    fga: 20,
    tpm: 2,
    tpa: 5,
    ftm: 5,
    fta: 6,
  };

  const adapted = fromHistoryPlayerGameLog('1966', 'Example Player', logItem, {
    gameCompleted: true,
  });
  const prepared = prepareHistoricalGames([adapted]);
  assert.equal(prepared.eligibleCount, 1);
  assert.equal(prepared.eligibleByPlayer.get('1966')?.[0].pts, 27);

  assert.equal(EXISTING_LIVE_MODEL_ASSESSMENT.producesNumericalPointsProjection, false);
  assert.equal(EXISTING_LIVE_MODEL_ASSESSMENT.includedInNumericalComparison, false);
  assert.equal(EXISTING_LIVE_MODEL_ASSESSMENT.sourceFile, 'src/lib/analytics.ts');
});

// 20. Empty accuracy metrics + no betting win/loss language
runTest('empty accuracy metrics return nulls safely and report uses zero betting win/loss labels', () => {
  const empty = computeAccuracyMetrics([], 20);
  assert.equal(empty.predictionCount, 0);
  assert.equal(empty.mae, null);
  assert.equal(empty.meanBias, null);
  assert.equal(empty.within3Pct, null);
  assert.equal(empty.within5Pct, null);
  assert.equal(empty.within10Pct, null);
  assert.equal(empty.smallSample, true);

  const report = evaluateModels([], createDefaultModels());
  const serialized = JSON.stringify(report).toLowerCase();
  assert.equal(serialized.includes('"wins"'), false);
  assert.equal(serialized.includes('"losses"'), false);
  assert.equal(serialized.includes('betting win'), false);
  assert.equal(report.summary.commonTargetGamesCount, 0);
});

console.log(`\nAll ${passed} Model Performance Lab Stage 1 offline tests passed.`);
