import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  buildModelLabEvaluationUrl,
  computeModelInsights,
  fetchModelLabEvaluation,
  formatExclusionReasonLabel,
  formatNullablePct,
  formatNullablePoints,
  formatNullableSignedBias,
  formatNullableSignedPctDelta,
  formatSeasonOptionLabel,
  formatSeasonTypeOptionLabel,
  getSeasonTypeReport,
  isValidModelLabEvaluationResponse,
  MODEL_LAB_SEASON_OPTIONS,
  MODEL_LAB_SEASON_TYPE_OPTIONS,
  ModelLabApiError,
  type ModelLabEvaluationResponse,
  type SeasonTypeEvaluationReport,
} from '../src/lib/modelLabApi';
import {
  getActiveStatsLabEntry,
  getStatsLabBackLabel,
  getStatsLabHeaderTitle,
  popStatsLabNav,
  pushStatsLabGame,
  pushStatsLabModelLab,
  pushStatsLabPlayer,
} from '../src/lib/statsLabNav';

function makeSampleSeasonReport(
  overrides?: Partial<SeasonTypeEvaluationReport>
): SeasonTypeEvaluationReport {
  return {
    seasonType: 2,
    seasonTypeKey: 'regular',
    seasonTypeLabel: 'Regular Season',
    generatedAt: '2026-12-26T00:00:00.000Z',
    config: {
      minPriorGames: 5,
      minPriorGamesScope: 'season',
      smallSampleThreshold: 30,
      groupSmallSampleThreshold: 20,
      meaningfulMaeDiffThreshold: 0.25,
    },
    retrievedRecords: 120,
    summary: {
      totalInputRecords: 120,
      totalEligibleRecords: 100,
      totalExcludedRecords: 20,
      exclusionCounts: { player_dnp: 15, incomplete_stats: 5 },
      totalPlayersSeen: 10,
      playersWithEvaluations: 8,
      insufficientHistoryPlayers: [],
      targetGamesCount: 40,
      commonTargetGamesCount: 40,
      commonUniquePlayersCount: 8,
      commonSampleIsSmall: false,
      topTwoMaeGap: 0.1,
      meaningfulDifferenceObserved: false,
      autoPromotedModelId: null,
      interpretationNote:
        'MAE difference between the top two models (0.100 pts) is below the 0.25-pt meaningful difference threshold. No clear winner should be declared.',
    },
    skippedInsufficientHistoryCount: 40,
    excludedSample: [],
    models: [
      {
        modelId: 'season_average',
        modelName: 'Season Average',
        modelVersion: '1.0.0',
        modelConfigHash: 'sha256:' + 'a'.repeat(64),
        modelConfig: { window: 'season_to_date', sameSeasonOnly: true },
        isBenchmarkModel: true,
        description: 'Season average baseline',
        commonSampleCount: 40,
        totalPredictionCount: 40,
        uniquePlayersInCommonSample: 8,
        commonSample: {
          predictionCount: 40,
          mae: 4.5,
          meanBias: -0.35,
          within3Pct: 40.0,
          within5Pct: 62.5,
          within10Pct: 90.0,
          smallSample: false,
          smallSampleThreshold: 30,
          smallSampleWarning: null,
        },
        allAvailable: {
          predictionCount: 40,
          mae: 4.5,
          meanBias: -0.35,
          within3Pct: 40.0,
          within5Pct: 62.5,
          within10Pct: 90.0,
          smallSample: false,
          smallSampleThreshold: 30,
          smallSampleWarning: null,
        },
        baselineDelta: {
          baselineModelId: 'season_average',
          baselineModelVersion: '1.0.0',
          baselineConfigHash: 'sha256:' + 'a'.repeat(64),
          isBaseline: true,
          commonSampleCount: 40,
          maeDelta: 0,
          meanBiasDelta: 0,
          within3PctDelta: 0,
          within5PctDelta: 0,
          within10PctDelta: 0,
        },
        bySeason: [],
        byPlayer: [],
        byPointsBand: [],
        byPredictedPointsBand: [],
        byActualPointsBand: [],
        bandReconciliation: {
          commonPredictionCount: 40,
          predictedBandTotal: 0,
          actualBandTotal: 0,
          predictedBandsReconcile: false,
          actualBandsReconcile: false,
        },
      },
      {
        modelId: 'weighted_average',
        modelName: 'Weighted Average',
        modelVersion: '1.0.0',
        modelConfigHash: 'sha256:' + 'b'.repeat(64),
        modelConfig: { seasonToDate: 0.25, last5: 0.25, last10: 0.25, last20: 0.25 },
        isBenchmarkModel: false,
        description: 'Weighted blend',
        commonSampleCount: 40,
        totalPredictionCount: 40,
        uniquePlayersInCommonSample: 8,
        commonSample: {
          predictionCount: 40,
          mae: 4.6,
          meanBias: 0.2,
          within3Pct: 37.5,
          within5Pct: 65.0,
          within10Pct: 87.5,
          smallSample: false,
          smallSampleThreshold: 30,
          smallSampleWarning: null,
        },
        allAvailable: {
          predictionCount: 40,
          mae: 4.6,
          meanBias: 0.2,
          within3Pct: 37.5,
          within5Pct: 65.0,
          within10Pct: 87.5,
          smallSample: false,
          smallSampleThreshold: 30,
          smallSampleWarning: null,
        },
        baselineDelta: {
          baselineModelId: 'season_average',
          baselineModelVersion: '1.0.0',
          baselineConfigHash: 'sha256:' + 'a'.repeat(64),
          isBaseline: false,
          commonSampleCount: 40,
          maeDelta: 0.1,
          meanBiasDelta: 0.55,
          within3PctDelta: -2.5,
          within5PctDelta: 2.5,
          within10PctDelta: -2.5,
        },
        bySeason: [],
        byPlayer: [],
        byPointsBand: [],
        byPredictedPointsBand: [],
        byActualPointsBand: [],
        bandReconciliation: {
          commonPredictionCount: 40,
          predictedBandTotal: 0,
          actualBandTotal: 0,
          predictedBandsReconcile: false,
          actualBandsReconcile: false,
        },
      },
      {
        modelId: 'claude_experimental',
        modelName: 'Claude Experimental',
        modelVersion: '1.0.0',
        modelConfigHash: 'sha256:' + 'c'.repeat(64),
        modelConfig: { base: 'season_to_date', adjustmentsApplied: false },
        isBenchmarkModel: false,
        description: 'Unapplied adjustment placeholders',
        commonSampleCount: 40,
        totalPredictionCount: 40,
        uniquePlayersInCommonSample: 8,
        commonSample: {
          predictionCount: 40,
          mae: 4.5,
          meanBias: -0.35,
          within3Pct: 40.0,
          within5Pct: 62.5,
          within10Pct: 90.0,
          smallSample: false,
          smallSampleThreshold: 30,
          smallSampleWarning: null,
        },
        allAvailable: {
          predictionCount: 40,
          mae: 4.5,
          meanBias: -0.35,
          within3Pct: 40.0,
          within5Pct: 62.5,
          within10Pct: 90.0,
          smallSample: false,
          smallSampleThreshold: 30,
          smallSampleWarning: null,
        },
        baselineDelta: {
          baselineModelId: 'season_average',
          baselineModelVersion: '1.0.0',
          baselineConfigHash: 'sha256:' + 'a'.repeat(64),
          isBaseline: false,
          commonSampleCount: 40,
          maeDelta: 0,
          meanBiasDelta: 0,
          within3PctDelta: 0,
          within5PctDelta: 0,
          within10PctDelta: 0,
        },
        bySeason: [],
        byPlayer: [],
        byPointsBand: [],
        byPredictedPointsBand: [],
        byActualPointsBand: [],
        bandReconciliation: {
          commonPredictionCount: 40,
          predictedBandTotal: 0,
          actualBandTotal: 0,
          predictedBandsReconcile: false,
          actualBandsReconcile: false,
        },
      },
    ],
    ...overrides,
  };
}

function makeSampleResponse(
  overrides?: Partial<ModelLabEvaluationResponse>
): ModelLabEvaluationResponse {
  return {
    generatedAt: '2026-12-26T00:00:00.000Z',
    filters: {
      seasonYear: 2025,
      seasonType: 2,
      playerId: null,
      minPriorGames: 5,
    },
    dataVolume: {
      matchingRecords: 120,
      retrievedRecords: 120,
      eligibleRecords: 100,
      excludedRecords: 20,
      exclusionCounts: { player_dnp: 15, incomplete_stats: 5 },
      unclassifiedSeasonTypeRows: 0,
      pagesFetched: 1,
      pageSize: 2000,
      maxRecords: 50000,
      completeDataset: true,
    },
    liveModelAssessment: {
      modelName: 'Leg-Picker Live Pre-Match Model',
      sourceFile: 'src/lib/analytics.ts',
      producesNumericalPointsProjection: false,
      includedInNumericalComparison: false,
      reason: 'Probability model only.',
      existingOutputs: [],
    },
    bySeasonType: {
      regular: makeSampleSeasonReport(),
      playoffs: null,
      playIn: null,
    },
    note: 'Separated by season type.',
    ...overrides,
  };
}

function makeMockFetch(
  status: number,
  body: unknown,
  onCall?: (url: string, init?: RequestInit) => void
): typeof fetch {
  return async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    onCall?.(url, init);
    return new Response(typeof body === 'string' ? body : JSON.stringify(body), {
      status,
      headers: { 'Content-Type': 'application/json' },
    });
  };
}

let passed = 0;
async function runTest(name: string, fn: () => Promise<void> | void): Promise<void> {
  await fn();
  passed++;
  console.log(`PASS: ${name}`);
}

async function main(): Promise<void> {
  // 1. Navigation stack integration (into and out of Model Performance Lab, preserving existing views)
  await runTest('navigation pushes and pops Model Performance Lab without affecting existing Stats Lab routes', () => {
    assert.equal(getStatsLabHeaderTitle([]), 'Stats Lab');

    let stack = pushStatsLabModelLab([], 240);
    assert.equal(stack.length, 1);
    assert.equal(getActiveStatsLabEntry(stack)?.kind, 'model_lab');
    assert.equal(getStatsLabHeaderTitle(stack), 'Model Performance Lab');
    assert.equal(getStatsLabBackLabel(stack), 'Back to Stats Lab');

    // Duplicate push is a no-op
    assert.equal(pushStatsLabModelLab(stack, 500), stack);

    stack = popStatsLabNav(stack);
    assert.equal(stack.length, 0);
    assert.equal(getStatsLabHeaderTitle(stack), 'Stats Lab');

    // Existing player -> game stack remains unchanged
    let pgStack = pushStatsLabPlayer([], '1966', 100);
    assert.equal(getStatsLabHeaderTitle(pgStack), 'Player Profile');
    assert.equal(getStatsLabBackLabel(pgStack), 'Back to Players');
    pgStack = pushStatsLabGame(pgStack, '401584690', 300);
    assert.equal(getStatsLabHeaderTitle(pgStack), 'Game Details');
    assert.equal(getStatsLabBackLabel(pgStack), 'Back to Player');
  });

  // 2. Season & season type selector options and exact URL parameter names
  await runTest('season and season-type options and API URL parameters match Stage 2 endpoint', () => {
    assert.deepEqual(
      MODEL_LAB_SEASON_OPTIONS.map((o) => o.seasonYear),
      [2027, 2026, 2025, 2024, 2023, 2022]
    );
    assert.deepEqual(
      MODEL_LAB_SEASON_TYPE_OPTIONS.map((o) => o.seasonType),
      [2, 3, 5]
    );
    assert.equal(
      buildModelLabEvaluationUrl({ seasonYear: 2025, seasonType: 3 }),
      '/api/model-lab/evaluation?seasonYear=2025&seasonType=3'
    );
    assert.equal(formatSeasonOptionLabel(2027), '2026–27');
    assert.equal(formatSeasonOptionLabel(2022), '2021–22');
    assert.equal(formatSeasonTypeOptionLabel(2), 'Regular Season');
    assert.equal(formatSeasonTypeOptionLabel(3), 'Playoffs');
    assert.equal(formatSeasonTypeOptionLabel(5), 'Play-In');
  });

  // 3. Firebase auth header + missing token handling
  await runTest('sends Bearer ID token and rejects missing token before making any request', async () => {
    let fetchCalled = false;
    await assert.rejects(
      () =>
        fetchModelLabEvaluation(
          { seasonYear: 2025, seasonType: 2 },
          {
            getToken: async () => null,
            fetchImpl: makeMockFetch(200, {}, () => {
              fetchCalled = true;
            }),
          }
        ),
      (err: unknown) => {
        assert.ok(err instanceof ModelLabApiError);
        assert.equal(err.kind, 'auth');
        assert.equal(err.status, 401);
        return true;
      }
    );
    assert.equal(fetchCalled, false);

    let capturedUrl = '';
    let capturedAuth: string | null = null;
    const sample = makeSampleResponse();
    const res = await fetchModelLabEvaluation(
      { seasonYear: 2025, seasonType: 2 },
      {
        getToken: async () => 'fake-test-id-token',
        fetchImpl: makeMockFetch(200, sample, (url, init) => {
          capturedUrl = url;
          capturedAuth = new Headers(init?.headers).get('Authorization');
        }),
      }
    );
    assert.equal(capturedUrl, '/api/model-lab/evaluation?seasonYear=2025&seasonType=2');
    assert.equal(capturedAuth, 'Bearer fake-test-id-token');
    assert.equal(res.dataVolume.retrievedRecords, 120);
    assert.ok(getSeasonTypeReport(res, 2));
    assert.equal(getSeasonTypeReport(res, 3), null);
  });

  // 4. Error handling: 401, 403, 422, 503, network failure
  await runTest('maps 401, 403, 422, 503, and network errors accurately', async () => {
    const checkError = async (
      status: number,
      body: unknown,
      expectedKind: ModelLabApiError['kind'],
      msgMatch: RegExp
    ) => {
      await assert.rejects(
        () =>
          fetchModelLabEvaluation(
            { seasonYear: 2025, seasonType: 2 },
            {
              getToken: async () => 'tok',
              fetchImpl: makeMockFetch(status, body),
            }
          ),
        (err: unknown) => {
          assert.ok(err instanceof ModelLabApiError);
          assert.equal(err.kind, expectedKind);
          assert.equal(err.status, status);
          assert.match(err.message, msgMatch);
          return true;
        }
      );
    };

    await checkError(401, { error: 'Auth failed', code: 'auth_invalid' }, 'auth', /sign in/i);
    await checkError(403, { error: 'Unverified', code: 'email_unverified' }, 'auth', /verify your email/i);
    await checkError(
      422,
      {
        error: 'Too many rows',
        code: 'dataset_limit_exceeded',
        completeDataset: false,
        matchingRecords: 72000,
        maxRecords: 50000,
      },
      'limit',
      /50,000.*72,000.*season, season type, or player/i
    );
    await checkError(
      503,
      { error: 'Unavailable', code: 'history_db_unavailable' },
      'unavailable',
      /unavailable/i
    );

    await assert.rejects(
      () =>
        fetchModelLabEvaluation(
          { seasonYear: 2025, seasonType: 2 },
          {
            getToken: async () => 'tok',
            fetchImpl: async () => {
              throw new TypeError('Failed to fetch');
            },
          }
        ),
      (err: unknown) => {
        assert.ok(err instanceof ModelLabApiError);
        assert.equal(err.kind, 'network');
        return true;
      }
    );
  });

  // 5. Invalid, incomplete, and empty dataset responses
  await runTest('rejects invalid and incomplete datasets while accepting valid empty responses', async () => {
    // Malformed JSON
    await assert.rejects(
      () =>
        fetchModelLabEvaluation(
          { seasonYear: 2025, seasonType: 2 },
          {
            getToken: async () => 'tok',
            fetchImpl: makeMockFetch(200, 'not-json{{{'),
          }
        ),
      (err: unknown) => {
        assert.ok(err instanceof ModelLabApiError);
        assert.equal(err.kind, 'incomplete');
        return true;
      }
    );

    // Incomplete dataset flag (completeDataset: false)
    const incomplete = makeSampleResponse({
      dataVolume: {
        ...makeSampleResponse().dataVolume,
        completeDataset: false as unknown as true,
      },
    });
    await assert.rejects(
      () =>
        fetchModelLabEvaluation(
          { seasonYear: 2025, seasonType: 2 },
          {
            getToken: async () => 'tok',
            fetchImpl: makeMockFetch(200, incomplete),
          }
        ),
      (err: unknown) => {
        assert.ok(err instanceof ModelLabApiError);
        assert.equal(err.kind, 'incomplete');
        assert.equal(err.code, 'incomplete_dataset');
        return true;
      }
    );

    // Empty dataset is valid (UI renders empty state cleanly)
    const empty = makeSampleResponse({
      dataVolume: {
        matchingRecords: 0,
        retrievedRecords: 0,
        eligibleRecords: 0,
        excludedRecords: 0,
        exclusionCounts: {},
        unclassifiedSeasonTypeRows: 0,
        pagesFetched: 0,
        pageSize: 2000,
        maxRecords: 50000,
        completeDataset: true,
      },
      bySeasonType: { regular: null, playoffs: null, playIn: null },
    });
    assert.equal(isValidModelLabEvaluationResponse(empty), true);
    const parsedEmpty = await fetchModelLabEvaluation(
      { seasonYear: 2022, seasonType: 5 },
      {
        getToken: async () => 'tok',
        fetchImpl: makeMockFetch(200, empty),
      }
    );
    assert.equal(parsedEmpty.dataVolume.retrievedRecords, 0);
    assert.equal(getSeasonTypeReport(parsedEmpty, 5), null);
  });

  // 6. Null metric formatting (never coerce missing to 0)
  await runTest('formats null/missing metrics as dashes and signed bias accurately', () => {
    assert.equal(formatNullablePoints(null), '—');
    assert.equal(formatNullablePoints(undefined), '—');
    assert.equal(formatNullablePoints(Number.NaN), '—');
    assert.equal(formatNullablePoints(4.567), '4.57');

    assert.equal(formatNullableSignedBias(null), '—');
    assert.equal(formatNullableSignedBias(1.234), '+1.23');
    assert.equal(formatNullableSignedBias(-0.5), '-0.50');
    assert.equal(formatNullableSignedBias(-0.0001), '0.00');

    assert.equal(formatNullablePct(null), '—');
    assert.equal(formatNullablePct(62.54), '62.5%');
    assert.equal(formatNullablePct(0), '0.0%');

    assert.equal(formatNullableSignedPctDelta(null), '—');
    assert.equal(formatNullableSignedPctDelta(2.5), '+2.5 pp');
    assert.equal(formatNullableSignedPctDelta(-1.25), '-1.3 pp');
    assert.equal(formatNullableSignedPctDelta(-0.001), '0.0 pp');

    assert.equal(formatExclusionReasonLabel('player_dnp'), 'Did not play (DNP)');
  });

  // 7. Model insights (ties, null metrics, small-sample and close-MAE caution flags)
  await runTest('computeModelInsights handles ties, nulls, and small-sample warnings faithfully', () => {
    const report = makeSampleSeasonReport();
    const insights = computeModelInsights(report);
    // Season Average and Claude Experimental tie at 4.50 MAE
    assert.equal(insights.lowestMae?.tied, true);
    assert.equal(insights.lowestMae?.valueFormatted, '4.50 pts');
    assert.equal(insights.lowestAbsBias?.label, 'Weighted Average');
    assert.equal(insights.lowestAbsBias?.valueFormatted, '0.20 pts');
    assert.equal(insights.highestWithin5?.label, 'Weighted Average');
    assert.equal(insights.highestWithin5?.valueFormatted, '65.0%');
    assert.equal(insights.meaningfulDifference, false);
    assert.match(insights.interpretationNote, /no clear winner/i);

    // Small-sample + all-null metrics
    const nullSmallReport = makeSampleSeasonReport({
      summary: {
        ...report.summary,
        commonTargetGamesCount: 0,
        commonSampleIsSmall: true,
        meaningfulDifferenceObserved: false,
        interpretationNote: 'No common target games were predicted by all models.',
      },
      models: report.models.map((m) => ({
        ...m,
        commonSample: {
          ...m.commonSample,
          predictionCount: 0,
          mae: null,
          meanBias: null,
          within3Pct: null,
          within5Pct: null,
          within10Pct: null,
          smallSample: true,
        },
      })),
    });
    const nullInsights = computeModelInsights(nullSmallReport);
    assert.equal(nullInsights.lowestMae, null);
    assert.equal(nullInsights.lowestAbsBias, null);
    assert.equal(nullInsights.highestWithin5, null);
    assert.equal(nullInsights.commonSampleIsSmall, true);
    assert.equal(nullInsights.meaningfulDifference, false);
  });

  // 8. Static component safety verification
  await runTest('Model Performance Lab component enforces manual run, duplicate guard, mobile layout, and disclaimer', () => {
    const src = fs.readFileSync(
      path.resolve('src/components/StatsLabModelPerformanceLab.tsx'),
      'utf-8'
    );
    // No auto-fetch inside useEffect
    assert.equal(/useEffect\([^)]*fetchModelLabEvaluation/s.test(src), false);
    // Duplicate-request guard + clears stale result on run/error
    assert.ok(src.includes('inFlightRef.current || loading'));
    assert.ok(src.includes('setResult(null)'));
    // Mobile-first: no HTML <table> elements
    assert.equal(/<table\b/i.test(src), false);
    // Claude Experimental disclaimer explicitly present
    assert.ok(src.includes('not currently applied'));
    assert.ok(src.includes('opponent-defence'));
    assert.ok(src.includes('missing-teammate'));
    assert.ok(src.includes('expected-minutes'));
    // Stage 5B: baseline delta vs Season Average and scalable breakdown selector
    assert.ok(src.includes('vs Season Average'));
    assert.ok(src.includes('formatNullableSignedPctDelta'));
    assert.ok(src.includes('Choose model for player breakdown'));
    assert.ok(src.includes('Choose model for points-range breakdown'));
  });

  console.log(`\nAll ${passed} Model Performance Lab Stage 3 UI/API tests passed.`);
}

main().catch((err) => {
  console.error('TEST FAILED:', err);
  process.exit(1);
});
