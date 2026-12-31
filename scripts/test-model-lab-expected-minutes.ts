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
  EXPECTED_MINUTES_EQUAL_WEIGHTS,
  EXPECTED_MINUTES_MODEL_IDS,
  EXPECTED_MINUTES_RECENCY_WEIGHTS,
  computeDampedMinutesProjection,
  computeSeasonMinutesWindowAverages,
  computeTotalWeightedSeasonPpm,
  computeTrailingMinutesAverage,
  createAllExpectedMinutesModels,
  createExpectedMinutesLast5Model,
  createExpectedMinutesLast10Model,
  createExpectedMinutesLast20Model,
  createExpectedMinutesModel,
  createExpectedMinutesSeasonModel,
  createExpectedMinutesWeightedD50Model,
  createExpectedMinutesWeightedD75Model,
  createExpectedMinutesWeightedEqualModel,
  createExpectedMinutesWeightedModel,
  estimateExpectedMinutes,
} from '../src/lib/modelLabExpectedMinutes';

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

function makeGame(
  index: number,
  overrides: Partial<HistoricalPlayerGameInput> & { pts: number; min: number }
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
    teamId: overrides.teamId ?? '13',
    oppTeamId: overrides.oppTeamId ?? '2',
    isHome: overrides.isHome ?? (index % 2 === 0),
    gameCompleted: overrides.gameCompleted ?? true,
    playerStatus: overrides.playerStatus ?? 'played',
    didNotPlay: overrides.didNotPlay ?? false,
    statsComplete: overrides.statsComplete ?? true,
    valuesComplete: overrides.valuesComplete ?? true,
    min: overrides.min,
    pts: overrides.pts,
  };
}

/** Builds a deterministic 28-game season showing a clear role shift (bench -> starter) and a short stint. */
function buildRoleShiftSeason(playerId = 'p1', seasonYear = 2026): HistoricalPlayerGameInput[] {
  const minutes = [
    18, 20, 16, 22, 19, // 1–5: bench role
    21, 18, 24, 2, 20, // 6–10: includes 2-min garbage/injury exit outlier
    28, 30, 32, 31, 34, // 11–15: promoted to starter
    33, 35, 34, 36, 32, // 16–20: established starter
    35, 34, 37, 36, 33, // 21–25: heavy minutes
    30, 32, 34, // 26–28: evaluation tail
  ];
  const points = [
    10, 12, 9, 14, 11,
    13, 8, 15, 4, 12, // game 9: 4 pts in 2 min = 2.00 PPM outlier
    17, 21, 18, 22, 24,
    20, 26, 23, 25, 19,
    27, 21, 28, 24, 22,
    18, 20, 23,
  ];
  return minutes.map((min, idx) =>
    makeGame(idx, {
      playerId,
      playerName: playerId === 'p1' ? 'Alpha RoleShift' : 'Beta Wing',
      seasonYear,
      min,
      pts: points[idx],
      // Add a 12-day absence gap before game 20 (index 19)
      gameTimestampMs:
        Date.UTC(2025, 9, 22, 23, 0, 0) +
        (idx * 2 + (idx >= 19 ? 10 : 0)) * 86_400_000,
    })
  );
}

// 1. Factory count, unique IDs, distinct config hashes, and deep-frozen configs
runTest('All eight expected-minutes model factories are distinct, frozen, and properly configured', () => {
  const models = createAllExpectedMinutesModels();
  assert.equal(models.length, 8);
  assert.deepEqual(
    models.map((m) => m.id),
    Array.from(EXPECTED_MINUTES_MODEL_IDS)
  );

  const uniqueIds = new Set(models.map((m) => m.id));
  const uniqueHashes = new Set(models.map((m) => m.configHash));
  assert.equal(uniqueIds.size, 8);
  assert.equal(uniqueHashes.size, 8);

  for (const m of models) {
    assert.ok(Object.isFrozen(m), `${m.id} model object must be frozen`);
    assert.ok(Object.isFrozen(m.config), `${m.id} config must be frozen`);
    assert.ok(m.configHash?.startsWith('sha256:') && m.configHash.length === 71);
    assert.equal(m.config?.rateSource, 'season_total_ppm');
    assert.equal(m.config?.sameSeasonOnly, true);
  }

  // Spot-check exact weights & damping values
  assert.deepEqual(createExpectedMinutesWeightedModel().config?.weights, EXPECTED_MINUTES_RECENCY_WEIGHTS);
  assert.equal(createExpectedMinutesWeightedModel().config?.alpha, 1.0);
  assert.equal(createExpectedMinutesWeightedD75Model().config?.alpha, 0.75);
  assert.equal(createExpectedMinutesWeightedD50Model().config?.alpha, 0.5);
  assert.deepEqual(createExpectedMinutesWeightedEqualModel().config?.weights, EXPECTED_MINUTES_EQUAL_WEIGHTS);
  assert.equal(createExpectedMinutesWeightedEqualModel().config?.alpha, 1.0);
});

// 2. Total-weighted Season PPM vs naive mean of per-game PPM
runTest('Uses total-weighted Season PPM (sum(pts)/sum(min)), NOT average of per-game ratios', () => {
  const records: HistoricalPlayerGameInput[] = [
    makeGame(0, { min: 30, pts: 15 }), // 0.50 PPM
    makeGame(1, { min: 30, pts: 15 }), // 0.50 PPM
    makeGame(2, { min: 30, pts: 15 }), // 0.50 PPM
    makeGame(3, { min: 30, pts: 15 }), // 0.50 PPM
    makeGame(4, { min: 2, pts: 4 }), // 2.00 PPM tiny stint outlier
    makeGame(5, { min: 30, pts: 15 }), // target game
  ];

  // Expected total-weighted PPM = (15*4 + 4) / (30*4 + 2) = 64 / 122
  const expectedPpm = 64 / 122;
  // Naive mean of ratios would be (0.5*4 + 2.0) / 5 = 0.80 (huge distortion!)
  const naiveAvgRatio = 0.8;
  assert.ok(Math.abs(expectedPpm - naiveAvgRatio) > 0.25);

  const report = evaluateModels(
    records,
    [createSeasonAverageModel(), createExpectedMinutesSeasonModel(), createExpectedMinutesLast5Model()],
    { minPriorGames: 5 }
  );

  const stdPred = report.commonPredictionsByModel['claude_exp_minutes_std'][0];
  const l5Pred = report.commonPredictionsByModel['claude_exp_minutes_l5'][0];
  const basePred = report.commonPredictionsByModel['season_average'][0];

  const expectedAvgPts = 64 / 5; // 12.8
  const expectedAvgMin = 122 / 5; // 24.4
  approxEqual(computeTotalWeightedSeasonPpm(
    records.slice(0, 5).map((r) => ({
      playerId: r.playerId,
      playerName: r.playerName ?? null,
      eventId: r.eventId,
      gameDateUtc: r.gameDateUtc,
      gameDate: r.gameDate ?? '',
      timestampMs: r.gameTimestampMs ?? 0,
      seasonYear: r.seasonYear,
      seasonLabel: '2025-26',
      seasonType: 2,
      teamId: '13',
      oppTeamId: '2',
      isHome: true,
      playerStatus: 'played',
      min: r.min as number,
      pts: r.pts as number,
      opponentDefenseAdj: null,
      missingTeammateAdj: null,
      expectedMinutes: null,
    }))
  ), expectedPpm);

  // STD sanity check and L5 (exactly 5 games) must both equal expectedAvgMin * expectedPpm = 12.8
  approxEqual(basePred.predictedPoints, expectedAvgPts);
  approxEqual(stdPred.predictedPoints, expectedAvgMin * expectedPpm);
  approxEqual(stdPred.predictedPoints, basePred.predictedPoints);
  approxEqual(l5Pred.predictedPoints, expectedAvgPts);
  assert.ok(Math.abs(stdPred.predictedPoints - expectedAvgMin * naiveAvgRatio) > 6.0);
});

// 3. Sanity-check model matches Season Average v1.0.0 across full dataset
runTest('claude_exp_minutes_std reproduces Season Average v1.0.0 within floating-point tolerance', () => {
  const dataset = [
    ...buildRoleShiftSeason('p1', 2026),
    ...buildRoleShiftSeason('p2', 2026).map((g, i) => ({
      ...g,
      pts: Math.max(0, Math.round((g.pts ?? 0) * 1.15) - (i % 3)),
      min: (g.min ?? 10) + (i % 4),
    })),
  ];

  const report = evaluateModels(
    dataset,
    [createSeasonAverageModel(), createExpectedMinutesSeasonModel()],
    { minPriorGames: 5 }
  );

  const basePreds = report.commonPredictionsByModel['season_average'];
  const stdPreds = report.commonPredictionsByModel['claude_exp_minutes_std'];
  assert.equal(basePreds.length, stdPreds.length);
  assert.ok(basePreds.length >= 40);

  for (let i = 0; i < basePreds.length; i++) {
    assert.equal(basePreds[i].targetKey, stdPreds[i].targetKey);
    approxEqual(stdPreds[i].predictedPoints, basePreds[i].predictedPoints, EPS);
  }

  const stdReport = report.models.find((m) => m.modelId === 'claude_exp_minutes_std')!;
  approxEqual(stdReport.baselineDelta?.maeDelta, 0, EPS);
  approxEqual(stdReport.baselineDelta?.meanBiasDelta, 0, EPS);
  approxEqual(stdReport.baselineDelta?.within3PctDelta, 0, EPS);
  approxEqual(stdReport.baselineDelta?.within5PctDelta, 0, EPS);
  approxEqual(stdReport.baselineDelta?.within10PctDelta, 0, EPS);
});

// 4. Hand-calculated L5, L10, L20, weighted (recency + equal), and damping alpha formula
runTest('Hand-calculated rolling windows, re-normalization, and damping formula at 5, 10, and 20 prior games', () => {
  const records = buildRoleShiftSeason('p1', 2026);
  const report = evaluateModels(
    records,
    [createSeasonAverageModel(), ...createAllExpectedMinutesModels()],
    { minPriorGames: 5 }
  );

  // Check exact predictions at priorGames = 5 (idx 5), 10 (idx 10), and 20 (idx 20)
  for (const idx of [5, 10, 20]) {
    const prior = records.slice(0, idx);
    const totalPts = prior.reduce((s, g) => s + (g.pts ?? 0), 0);
    const totalMin = prior.reduce((s, g) => s + (g.min ?? 0), 0);
    const seasonAvgPts = totalPts / idx;
    const seasonAvgMin = totalMin / idx;
    const seasonPpm = totalPts / totalMin;

    const l5Min = prior.slice(-5).reduce((s, g) => s + (g.min ?? 0), 0) / 5;
    const l10Min = idx >= 10 ? prior.slice(-10).reduce((s, g) => s + (g.min ?? 0), 0) / 10 : seasonAvgMin;
    const l20Min = idx >= 20 ? prior.slice(-20).reduce((s, g) => s + (g.min ?? 0), 0) / 20 : seasonAvgMin;

    // Recency weights: STD 0.20, L5 0.40, L10 0.25, L20 0.15
    let recSum = 0.2 * seasonAvgMin + 0.4 * l5Min;
    let recW = 0.6;
    if (idx >= 10) { recSum += 0.25 * l10Min; recW += 0.25; }
    if (idx >= 20) { recSum += 0.15 * l20Min; recW += 0.15; }
    const expRecMin = recSum / recW;

    // Equal weights: 0.25 each
    let eqSum = 0.25 * seasonAvgMin + 0.25 * l5Min;
    let eqW = 0.5;
    if (idx >= 10) { eqSum += 0.25 * l10Min; eqW += 0.25; }
    if (idx >= 20) { eqSum += 0.25 * l20Min; eqW += 0.25; }
    const expEqMin = eqSum / eqW;

    const key = `p1|${records[idx].eventId}`;
    const predOf = (id: string) =>
      report.commonPredictionsByModel[id].find((p) => p.targetKey === key)!.predictedPoints;

    const predL5 = predOf('claude_exp_minutes_l5');
    const predL10 = predOf('claude_exp_minutes_l10');
    const predL20 = predOf('claude_exp_minutes_l20');
    const predStd = predOf('claude_exp_minutes_std');
    const predW100 = predOf('claude_exp_minutes_weighted');
    const predW75 = predOf('claude_exp_minutes_weighted_d75');
    const predW50 = predOf('claude_exp_minutes_weighted_d50');
    const predEq = predOf('claude_exp_minutes_weighted_eq');

    approxEqual(predStd, seasonAvgPts);
    approxEqual(predL5, l5Min * seasonPpm);
    approxEqual(predL10, l10Min * seasonPpm);
    approxEqual(predL20, l20Min * seasonPpm);
    approxEqual(predW100, expRecMin * seasonPpm);
    approxEqual(predW75, seasonAvgPts + 0.75 * (expRecMin * seasonPpm - seasonAvgPts));
    approxEqual(predW50, seasonAvgPts + 0.5 * (expRecMin * seasonPpm - seasonAvgPts));
    approxEqual(predEq, expEqMin * seasonPpm);

    // Monotonic interpolation check between season average and full scaled projection
    const lo = Math.min(seasonAvgPts, predW100);
    const hi = Math.max(seasonAvgPts, predW100);
    assert.ok(predW50 >= lo - EPS && predW50 <= hi + EPS);
    assert.ok(predW75 >= lo - EPS && predW75 <= hi + EPS);
    assert.ok(
      Math.abs(predW50 - seasonAvgPts) <= Math.abs(predW75 - seasonAvgPts) + EPS
    );
    assert.ok(
      Math.abs(predW75 - seasonAvgPts) <= Math.abs(predW100 - seasonAvgPts) + EPS
    );
  }
});

// 5. Fallback metadata & adjustment status tracking
runTest('Records applied expected_minutes adjustment metadata and partial-window fallback notes', () => {
  const records = buildRoleShiftSeason('p1', 2026);
  const report = evaluateModels(records, [createExpectedMinutesLast20Model(), createExpectedMinutesWeightedModel()], {
    minPriorGames: 5,
  });

  // At priorGames = 5 (first prediction), L20 falls back to 5 available games; weighted re-normalizes.
  const firstL20 = report.commonPredictionsByModel['claude_exp_minutes_l20'][0];
  assert.equal(firstL20.adjustments?.length, 1);
  assert.equal(firstL20.adjustments?.[0].id, 'expected_minutes');
  assert.equal(firstL20.adjustments?.[0].applied, true);
  assert.equal(firstL20.adjustments?.[0].status, 'applied');
  assert.ok(firstL20.notes?.some((n) => /Fallback to all 5 available/.test(n)));

  const firstW = report.commonPredictionsByModel['claude_exp_minutes_weighted'][0];
  assert.ok(firstW.notes?.some((n) => /Re-normalized expected-minutes weights/.test(n)));
});

// 6. Target-game pts and min leakage test
runTest('Mutating target-game actual pts and min NEVER changes any experimental model prediction', () => {
  const baseRecords = buildRoleShiftSeason('p1', 2026);
  const models = createAllExpectedMinutesModels();
  const baseReport = evaluateModels(baseRecords, models, { minPriorGames: 5 });

  for (const [targetIdx, mutPts, mutMin] of [
    [20, 75, 48],
    [24, 0, 1],
  ] as const) {
    const mutatedRecords = baseRecords.map((g, idx) =>
      idx === targetIdx ? { ...g, pts: mutPts, min: mutMin } : g
    );
    const mutatedReport = evaluateModels(mutatedRecords, models, { minPriorGames: 5 });
    const key = `p1|${baseRecords[targetIdx].eventId}`;

    for (const model of models) {
      const pBase = baseReport.commonPredictionsByModel[model.id].find((p) => p.targetKey === key)!;
      const pMut = mutatedReport.commonPredictionsByModel[model.id].find((p) => p.targetKey === key)!;
      assert.equal(
        pMut.predictedPoints,
        pBase.predictedPoints,
        `${model.id} leaked target-game stats on ${key}`
      );
      assert.equal(pMut.baseProjection, pBase.baseProjection);
    }
  }
});

// 7. Future-data leakage test
runTest('Appending or altering future games NEVER changes earlier predictions for any model', () => {
  const baseRecords = buildRoleShiftSeason('p1', 2026).slice(0, 22);
  const lastTs = baseRecords[baseRecords.length - 1].gameTimestampMs as number;
  const extendedRecords: HistoricalPlayerGameInput[] = [
    ...baseRecords,
    makeGame(22, { gameTimestampMs: lastTs + 2 * 86_400_000, min: 48, pts: 62 }),
    makeGame(23, { gameTimestampMs: lastTs + 4 * 86_400_000, min: 45, pts: 58 }),
    makeGame(24, { gameTimestampMs: lastTs + 6 * 86_400_000, min: 4, pts: 0 }),
  ];

  const models = createAllExpectedMinutesModels();
  const baseReport = evaluateModels(baseRecords, models, { minPriorGames: 5 });
  const extendedReport = evaluateModels(extendedRecords, models, { minPriorGames: 5 });

  for (const model of models) {
    const basePreds = baseReport.commonPredictionsByModel[model.id];
    const extPreds = extendedReport.commonPredictionsByModel[model.id];
    for (const bp of basePreds) {
      const ep = extPreds.find((p) => p.targetKey === bp.targetKey);
      assert.ok(ep, `Missing earlier prediction ${bp.targetKey} in extended run`);
      assert.equal(ep.predictedPoints, bp.predictedPoints, `Future leakage in ${model.id} on ${bp.targetKey}`);
    }
  }
});

// 8. Same-season isolation test
runTest('Prior-season games never leak into current-season expected minutes or Season PPM', () => {
  const priorSeason = Array.from({ length: 10 }, (_, i) =>
    makeGame(i, { seasonYear: 2025, min: 40, pts: 40 })
  );
  const currentSeason = Array.from({ length: 6 }, (_, i) =>
    makeGame(100 + i, { seasonYear: 2026, min: 20, pts: 10 })
  );

  const report = evaluateModels(
    [...priorSeason, ...currentSeason],
    [createSeasonAverageModel(), ...createAllExpectedMinutesModels()],
    { minPriorGames: 5, minPriorGamesScope: 'season' }
  );

  const targetKey = `p1|${currentSeason[5].eventId}`;
  for (const m of createAllExpectedMinutesModels()) {
    const pred = report.commonPredictionsByModel[m.id].find((p) => p.targetKey === targetKey)!;
    approxEqual(pred.predictedPoints, 10); // strictly current season (20 min, 10 pts)
  }
});

// 9. Exact common-sample parity & band reconciliation across all 11 models (minPriorGames 5 & 20)
runTest('All 3 existing + 8 experimental models share identical common target games and reconcile bands', () => {
  const dataset = [
    ...buildRoleShiftSeason('p1', 2026),
    ...buildRoleShiftSeason('p2', 2026).slice(0, 12), // tests players with 5..11 games
    ...buildRoleShiftSeason('p3', 2026).slice(0, 4), // insufficient history
  ];
  const models = [...createDefaultModels(), ...createAllExpectedMinutesModels()];

  for (const minPriorGames of [5, 20]) {
    const report = evaluateModels(dataset, models, { minPriorGames });
    assert.equal(report.models.length, 11);
    assert.equal(report.benchmarkModelId, BENCHMARK_MODEL_ID);
    assert.equal(report.summary.autoPromotedModelId, null);

    const expectedCount = report.commonTargetKeys.length;
    assert.ok(expectedCount > 0);
    for (const mr of report.models) {
      assert.equal(mr.commonSampleCount, expectedCount);
      assert.equal(mr.bandReconciliation.predictedBandsReconcile, true);
      assert.equal(mr.bandReconciliation.actualBandsReconcile, true);
      const keys = report.commonPredictionsByModel[mr.modelId].map((p) => p.targetKey).sort();
      assert.deepEqual(keys, report.commonTargetKeys);
    }
  }
});

// 10. Ineligible records excluded cleanly
runTest('DNP, unknown status, incomplete stats, min<=0, and conflicting duplicates are excluded', () => {
  const records: HistoricalPlayerGameInput[] = [
    ...buildRoleShiftSeason('p1', 2026).slice(0, 7),
    makeGame(50, { playerStatus: 'dnp', didNotPlay: true, min: 0, pts: 0 }),
    makeGame(51, { playerStatus: 'unknown', min: 15, pts: 8 }),
    makeGame(52, { statsComplete: false, min: 20, pts: 10 }),
    makeGame(53, { min: 0, pts: 0 }),
    makeGame(54, { eventId: 'conflict-1', min: 20, pts: 10 }),
    makeGame(54, { eventId: 'conflict-1', min: 20, pts: 12 }),
  ];

  const report = evaluateModels(records, createAllExpectedMinutesModels(), { minPriorGames: 5 });
  assert.equal(report.summary.totalEligibleRecords, 7);
  assert.equal(report.commonTargetKeys.length, 2);
  assert.equal(report.summary.exclusionCounts.player_dnp, 1);
  assert.equal(report.summary.exclusionCounts.player_status_unknown, 1);
  assert.equal(report.summary.exclusionCounts.incomplete_stats, 1);
  assert.equal(report.summary.exclusionCounts.missing_or_invalid_min, 1);
  assert.equal(report.summary.exclusionCounts.duplicate_conflicting_event, 2);
});

// 11. Validation, alpha=0 control, and non-negative guards
runTest('Validates invalid alpha/weights, supports alpha=0 baseline identity, and rejects invalid PPM inputs', () => {
  assert.throws(() =>
    createExpectedMinutesModel({ id: 'bad_a1', name: 'Bad', version: '1', estimator: 'last5', alpha: -0.1 })
  );
  assert.throws(() =>
    createExpectedMinutesModel({ id: 'bad_a2', name: 'Bad', version: '1', estimator: 'last5', alpha: 1.5 })
  );
  assert.throws(() =>
    createExpectedMinutesModel({ id: 'bad_a3', name: 'Bad', version: '1', estimator: 'last5', alpha: Number.NaN })
  );
  assert.throws(() =>
    createExpectedMinutesModel({
      id: 'bad_w1',
      name: 'Bad',
      version: '1',
      estimator: 'weighted',
      alpha: 1,
      weights: { seasonToDate: 0, last5: 0, last10: 0, last20: 0 },
    })
  );
  assert.throws(() =>
    createExpectedMinutesModel({
      id: 'bad_w2',
      name: 'Bad',
      version: '1',
      estimator: 'weighted',
      alpha: 1,
      weights: { seasonToDate: 1, last5: -0.2, last10: 0, last20: 0 },
    })
  );

  // alpha = 0 returns exact seasonAvgPts and marks adjustment not_applied
  const zeroAlphaModel = createExpectedMinutesModel({
    id: 'test_alpha_zero',
    name: 'Alpha Zero',
    version: '1.0.0',
    estimator: 'last5',
    alpha: 0,
  });
  const records = buildRoleShiftSeason('p1', 2026);
  const rep = evaluateModels(records, [createSeasonAverageModel(), zeroAlphaModel], { minPriorGames: 5 });
  const basePreds = rep.commonPredictionsByModel['season_average'];
  const zeroPreds = rep.commonPredictionsByModel['test_alpha_zero'];
  for (let i = 0; i < basePreds.length; i++) {
    approxEqual(zeroPreds[i].predictedPoints, basePreds[i].predictedPoints);
    assert.equal(zeroPreds[i].adjustments?.[0].applied, false);
    assert.equal(zeroPreds[i].adjustments?.[0].status, 'not_applied');
  }

  // Helper safety checks
  assert.equal(computeTotalWeightedSeasonPpm([]), null);
  assert.equal(computeTrailingMinutesAverage([], 5, { allowPartialFallback: true }).value, null);
  assert.equal(computeSeasonMinutesWindowAverages([]), null);
  assert.equal(estimateExpectedMinutes([], { estimator: 'last5' }), null);
  assert.equal(
    computeDampedMinutesProjection({ seasonAvgPts: 15, seasonPpm: 0.5, expectedMinutes: -1, alpha: 1 }),
    null
  );
});

// 12. Existing models remain unchanged when run alongside expected-minutes models
runTest('Existing season_average, weighted_average, and claude_experimental v1.0.0 outputs are unchanged', () => {
  const records = buildRoleShiftSeason('p1', 2026);
  const soloReport = evaluateModels(records, createDefaultModels(), { minPriorGames: 5 });
  const combinedReport = evaluateModels(
    records,
    [...createDefaultModels(), ...createAllExpectedMinutesModels()],
    { minPriorGames: 5 }
  );

  for (const existing of [
    createSeasonAverageModel(),
    createWeightedAverageModel(),
    createClaudeExperimentalModel(),
  ]) {
    const soloModel = soloReport.models.find((m) => m.modelId === existing.id)!;
    const combModel = combinedReport.models.find((m) => m.modelId === existing.id)!;
    assert.equal(soloModel.modelVersion, '1.0.0');
    assert.equal(combModel.modelConfigHash, soloModel.modelConfigHash);
    assert.equal(typeof soloModel.commonSample.mae, 'number');
    assert.equal(typeof soloModel.commonSample.meanBias, 'number');
    approxEqual(combModel.commonSample.mae, soloModel.commonSample.mae as number, EPS);
    approxEqual(combModel.commonSample.meanBias, soloModel.commonSample.meanBias as number, EPS);
  }
});

console.log(`ALL ${passed}/${total} EXPECTED-MINUTES EXPERIMENTAL MODEL TESTS PASSED`);
