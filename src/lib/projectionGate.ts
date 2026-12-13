import {
  BacktestCandidate,
  RANGES,
  ShadowLegLog,
  StatKey,
} from '../types';

export interface LogisticModelWeights {
  bias: number;
  weights: number[];
  means: number[];
  stds: number[];
  featureNames: string[];
  trainedAt: number;
  trainN: number;
  testN: number;
}

export interface GateBinRow {
  binIndex: number;
  label: string;
  n: number;
  hits: number;
  predMeanPct: number;
  actualHitPct: number;
  diffPts: number;
  passWithin3Pts: boolean;
  minPredPct: number;
  maxPredPct: number;
}

export interface ProjectionGateReport {
  generatedAt: number;
  totalCandidates: number;
  distinctDates: number;
  trainDatesCount: number;
  testDatesCount: number;
  trainDateRange: string;
  testDateRange: string;
  trainN: number;
  testN: number;
  calibration: {
    passed: boolean;
    maxAbsDiffPts: number;
    minBinCount: number;
    bins: GateBinRow[];
  };
  discrimination: {
    passed: boolean;
    topFifthHitPct: number;
    bottomFifthHitPct: number;
    gapPts: number;
  };
  baseline: {
    passed: boolean;
    modelLogLoss: number;
    streakRuleLogLoss: number;
    constantRuleLogLoss: number;
    improvementVsStreakPct: number;
    improvementVsConstPct: number;
  };
  priceTest: {
    passed: boolean;
    totalPricedShadowLegs: number;
    qualifiedEdgeLegs: number;
    hits: number;
    staked: number;
    profit: number;
    roiPct: number | null;
    reason: string;
  };
  overallOutcome: 'fail_core' | 'pass_estimate_only' | 'pass_with_value';
  modelWeights: LogisticModelWeights | null;
}

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
const sigmoid = (z: number) => {
  if (z >= 35) return 1 - 1e-15;
  if (z <= -35) return 1e-15;
  return 1 / (1 + Math.exp(-z));
};

function logLoss(preds: number[], ys: number[]): number {
  if (!preds.length) return 0;
  let sum = 0;
  for (let i = 0; i < preds.length; i++) {
    const p = clamp(preds[i], 1e-6, 1 - 1e-6);
    const y = ys[i];
    sum -= y * Math.log(p) + (1 - y) * Math.log(1 - p);
  }
  return sum / preds.length;
}

const FEATURE_NAMES = [
  'cushion',
  'streak',
  'avgMin5',
  'minVolatility',
  'lineNorm',
  'stat_AST',
  'stat_REB',
  'stat_3PM',
  'stat_BLK',
  'stat_STL',
  'oppDef',
  'oppDefMissing',
  'b2b',
  'isHome',
  'isAway',
  'spreadVal',
  'spreadMissing',
];

export interface GateFeatureInput {
  stat: StatKey;
  line: number;
  cushion: number;
  streak: number;
  avgMin5: number;
  minVolatility: number;
  oppDef: number | null;
  b2b: boolean;
  homeAway: 'home' | 'away' | 'unknown';
  spread: number | null;
}

export function extractRawFeatures(f: GateFeatureInput): number[] {
  const [lo, hi] = RANGES[f.stat];
  const lineNorm = (f.line - lo) / Math.max(1, hi - lo);
  return [
    clamp(f.cushion, 0.8, 3.0),
    clamp(f.streak, 5, 20),
    clamp(f.avgMin5, 0, 48),
    clamp(f.minVolatility, 0, 20),
    clamp(lineNorm, 0, 1),
    f.stat === 'AST' ? 1 : 0,
    f.stat === 'REB' ? 1 : 0,
    f.stat === '3PM' ? 1 : 0,
    f.stat === 'BLK' ? 1 : 0,
    f.stat === 'STL' ? 1 : 0,
    f.oppDef != null && Number.isFinite(f.oppDef) ? clamp(f.oppDef, 0.7, 1.4) : 1.0,
    f.oppDef == null || !Number.isFinite(f.oppDef) ? 1 : 0,
    f.b2b ? 1 : 0,
    f.homeAway === 'home' ? 1 : 0,
    f.homeAway === 'away' ? 1 : 0,
    f.spread != null && Number.isFinite(f.spread) ? clamp(Math.abs(f.spread), 0, 30) : 5.5,
    f.spread == null || !Number.isFinite(f.spread) ? 1 : 0,
  ];
}

function solveLinearSystem(A: number[][], b: number[]): number[] | null {
  const n = b.length;
  const M = A.map((row, i) => [...row, b[i]]);
  for (let col = 0; col < n; col++) {
    let pivotRow = col;
    let maxVal = Math.abs(M[col][col]);
    for (let r = col + 1; r < n; r++) {
      if (Math.abs(M[r][col]) > maxVal) {
        maxVal = Math.abs(M[r][col]);
        pivotRow = r;
      }
    }
    if (maxVal < 1e-12) return null;
    if (pivotRow !== col) {
      [M[col], M[pivotRow]] = [M[pivotRow], M[col]];
    }
    const diag = M[col][col];
    for (let j = col; j <= n; j++) M[col][j] /= diag;
    for (let r = 0; r < n; r++) {
      if (r === col) continue;
      const factor = M[r][col];
      if (factor === 0) continue;
      for (let j = col; j <= n; j++) {
        M[r][j] -= factor * M[col][j];
      }
    }
  }
  return M.map((row) => row[n]);
}

function fitLogisticRegression(
  Xraw: number[][],
  ys: number[],
  featureNames: string[],
  l2Lambda = 1.0
): { bias: number; weights: number[]; means: number[]; stds: number[] } {
  const n = Xraw.length;
  const d = featureNames.length;
  const means = new Array<number>(d).fill(0);
  const stds = new Array<number>(d).fill(1);

  if (n === 0) {
    return { bias: 0, weights: new Array(d).fill(0), means, stds };
  }

  for (let j = 0; j < d; j++) {
    let s = 0;
    for (let i = 0; i < n; i++) s += Xraw[i][j];
    means[j] = s / n;
  }
  for (let j = 0; j < d; j++) {
    let v = 0;
    for (let i = 0; i < n; i++) {
      const diff = Xraw[i][j] - means[j];
      v += diff * diff;
    }
    const sd = Math.sqrt(v / n);
    stds[j] = sd > 1e-8 ? sd : 1;
  }

  // Standardized design matrix with intercept at index 0
  const Xs: number[][] = new Array(n);
  for (let i = 0; i < n; i++) {
    const row = new Array<number>(d + 1);
    row[0] = 1;
    for (let j = 0; j < d; j++) {
      row[j + 1] = stds[j] > 1e-8 ? (Xraw[i][j] - means[j]) / stds[j] : 0;
    }
    Xs[i] = row;
  }

  const pCount = d + 1;
  let beta = new Array<number>(pCount).fill(0);
  const meanY = ys.reduce((a, b) => a + b, 0) / n;
  beta[0] = Math.log(clamp(meanY, 1e-4, 1 - 1e-4) / (1 - clamp(meanY, 1e-4, 1 - 1e-4)));

  // Newton-Raphson / IRLS with L2 regularization on non-bias weights
  for (let iter = 0; iter < 25; iter++) {
    const grad = new Array<number>(pCount).fill(0);
    const H: number[][] = Array.from({ length: pCount }, () => new Array<number>(pCount).fill(0));

    for (let i = 0; i < n; i++) {
      const row = Xs[i];
      let z = 0;
      for (let k = 0; k < pCount; k++) z += beta[k] * row[k];
      const p = sigmoid(z);
      const w = Math.max(1e-6, p * (1 - p));
      const err = p - ys[i];
      for (let k = 0; k < pCount; k++) {
        grad[k] += err * row[k];
        const rk = row[k];
        for (let m = k; m < pCount; m++) {
          H[k][m] += w * rk * row[m];
        }
      }
    }

    for (let k = 0; k < pCount; k++) {
      if (k > 0) {
        grad[k] += l2Lambda * beta[k];
        H[k][k] += l2Lambda;
      } else {
        H[0][0] += 1e-6;
      }
      for (let m = 0; m < k; m++) H[k][m] = H[m][k];
    }

    const step = solveLinearSystem(H, grad);
    if (!step) break;
    let maxStep = 0;
    for (let k = 0; k < pCount; k++) {
      const delta = clamp(step[k], -2, 2);
      beta[k] -= delta;
      if (Math.abs(delta) > maxStep) maxStep = Math.abs(delta);
    }
    if (maxStep < 1e-6) break;
  }

  return {
    bias: beta[0],
    weights: beta.slice(1),
    means,
    stds,
  };
}

export function predictLogisticProb(
  model: Pick<LogisticModelWeights, 'bias' | 'weights' | 'means' | 'stds'>,
  input: GateFeatureInput
): number {
  const raw = extractRawFeatures(input);
  let z = model.bias;
  for (let j = 0; j < model.weights.length; j++) {
    const sd = model.stds[j] > 1e-8 ? model.stds[j] : 1;
    const xStd = (raw[j] - model.means[j]) / sd;
    z += model.weights[j] * xStd;
  }
  return clamp(sigmoid(z), 0.01, 0.99);
}

export function evaluateProjectionGate(
  candidates: BacktestCandidate[],
  options: {
    spreadsByEid?: Record<string, number | null>;
    shadowLogs?: ShadowLegLog[];
  } = {}
): ProjectionGateReport {
  const spreadsByEid = options.spreadsByEid || {};
  const shadowLogs = options.shadowLogs || [];

  // Chronological date sort — NEVER shuffle
  const distinctDates = Array.from(new Set(candidates.map((c) => c.day))).sort();
  const splitIdx = Math.floor(distinctDates.length * 0.7);
  const trainDates = distinctDates.slice(0, splitIdx);
  const testDates = distinctDates.slice(splitIdx);
  const trainDateSet = new Set(trainDates);
  const testDateSet = new Set(testDates);

  const trainCands = candidates.filter((c) => trainDateSet.has(c.day));
  const testCands = candidates.filter((c) => testDateSet.has(c.day));

  const toFeatureInput = (c: BacktestCandidate): GateFeatureInput => ({
    stat: c.stat,
    line: c.line,
    cushion: c.cushion,
    streak: c.streak,
    avgMin5: c.avgMin5,
    minVolatility: c.minVolatility,
    oppDef: c.oppDef,
    b2b: c.b2b,
    homeAway: c.homeAway,
    spread: spreadsByEid[c.eid] ?? null,
  });

  if (trainCands.length < 50 || testCands.length < 50) {
    return {
      generatedAt: Date.now(),
      totalCandidates: candidates.length,
      distinctDates: distinctDates.length,
      trainDatesCount: trainDates.length,
      testDatesCount: testDates.length,
      trainDateRange: trainDates.length ? `${trainDates[0]} to ${trainDates[trainDates.length - 1]}` : 'n/a',
      testDateRange: testDates.length ? `${testDates[0]} to ${testDates[testDates.length - 1]}` : 'n/a',
      trainN: trainCands.length,
      testN: testCands.length,
      calibration: { passed: false, maxAbsDiffPts: 99, minBinCount: 0, bins: [] },
      discrimination: { passed: false, topFifthHitPct: 0, bottomFifthHitPct: 0, gapPts: 0 },
      baseline: {
        passed: false,
        modelLogLoss: 0,
        streakRuleLogLoss: 0,
        constantRuleLogLoss: 0,
        improvementVsStreakPct: 0,
        improvementVsConstPct: 0,
      },
      priceTest: {
        passed: false,
        totalPricedShadowLegs: 0,
        qualifiedEdgeLegs: 0,
        hits: 0,
        staked: 0,
        profit: 0,
        roiPct: null,
        reason: 'Insufficient candidates for 70/30 chronological split',
      },
      overallOutcome: 'fail_core',
      modelWeights: null,
    };
  }

  const Xtrain = trainCands.map((c) => extractRawFeatures(toFeatureInput(c)));
  const Ytrain: number[] = trainCands.map((c) => (c.hit ? 1 : 0));
  const XstreakTrain = trainCands.map((c) => [clamp(c.streak, 5, 20)]);

  const fullFit = fitLogisticRegression(Xtrain, Ytrain, FEATURE_NAMES, 1.0);
  const streakFit = fitLogisticRegression(XstreakTrain, Ytrain, ['streak'], 1.0);
  const trainMeanHit = Ytrain.reduce((a, b) => a + b, 0) / Ytrain.length;

  const modelWeights: LogisticModelWeights = {
    ...fullFit,
    featureNames: FEATURE_NAMES,
    trainedAt: Date.now(),
    trainN: trainCands.length,
    testN: testCands.length,
  };

  const Ytest: number[] = testCands.map((c) => (c.hit ? 1 : 0));
  const testPreds = testCands.map((c) => predictLogisticProb(modelWeights, toFeatureInput(c)));
  const streakTestPreds = testCands.map((c) =>
    predictLogisticProb({ bias: streakFit.bias, weights: streakFit.weights, means: streakFit.means, stds: streakFit.stds }, {
      ...toFeatureInput(c),
      // streakFit only inspects raw index 0 -> we pass raw directly below instead
    })
  );
  // Exact streak-only prediction using streakFit's single standardized feature
  const exactStreakPreds = testCands.map((c) => {
    const x = clamp(c.streak, 5, 20);
    const z = streakFit.bias + streakFit.weights[0] * ((x - streakFit.means[0]) / (streakFit.stds[0] || 1));
    return clamp(sigmoid(z), 0.01, 0.99);
  });
  void streakTestPreds;
  const constTestPreds = testCands.map(() => clamp(trainMeanHit, 0.01, 0.99));

  const modelLL = logLoss(testPreds, Ytest);
  const streakLL = logLoss(exactStreakPreds, Ytest);
  const constLL = logLoss(constTestPreds, Ytest);

  const improvementVsStreakPct = streakLL > 0 ? ((streakLL - modelLL) / streakLL) * 100 : 0;
  const improvementVsConstPct = constLL > 0 ? ((constLL - modelLL) / constLL) * 100 : 0;

  // Calibration & Discrimination: 5 probability quintile bins on the test set
  const paired = testCands.map((c, idx) => ({
    pred: testPreds[idx],
    y: Ytest[idx],
  }));
  paired.sort((a, b) => a.pred - b.pred);

  const bins: GateBinRow[] = [];
  const binSize = paired.length / 5;
  for (let b = 0; b < 5; b++) {
    const start = Math.floor(b * binSize);
    const end = b === 4 ? paired.length : Math.floor((b + 1) * binSize);
    const slice = paired.slice(start, end);
    const n = slice.length;
    const hits = slice.reduce((s, r) => s + r.y, 0);
    const predMean = n ? slice.reduce((s, r) => s + r.pred, 0) / n : 0;
    const actualRate = n ? hits / n : 0;
    const predMeanPct = Number((predMean * 100).toFixed(2));
    const actualHitPct = Number((actualRate * 100).toFixed(2));
    const diffPts = Number(Math.abs(predMeanPct - actualHitPct).toFixed(2));
    const minPredPct = n ? Number((slice[0].pred * 100).toFixed(1)) : 0;
    const maxPredPct = n ? Number((slice[n - 1].pred * 100).toFixed(1)) : 0;
    bins.push({
      binIndex: b + 1,
      label: `Bin ${b + 1} (${minPredPct}%–${maxPredPct}%)`,
      n,
      hits,
      predMeanPct,
      actualHitPct,
      diffPts,
      passWithin3Pts: n >= 100 && diffPts <= 3.0,
      minPredPct,
      maxPredPct,
    });
  }

  const minBinCount = bins.length ? Math.min(...bins.map((b) => b.n)) : 0;
  const maxAbsDiffPts = bins.length ? Math.max(...bins.map((b) => b.diffPts)) : 99;
  const calPassed = bins.length === 5 && minBinCount >= 100 && maxAbsDiffPts <= 3.0;

  const bottomFifthHitPct = bins[0]?.actualHitPct ?? 0;
  const topFifthHitPct = bins[4]?.actualHitPct ?? 0;
  const gapPts = Number((topFifthHitPct - bottomFifthHitPct).toFixed(2));
  const discPassed = gapPts >= 8.0;

  // Must beat streak-rule-only baseline by >= 1% log loss
  const basePassed = improvementVsStreakPct >= 1.0 && improvementVsConstPct >= 1.0;

  // (d) Price test using shadow-logged legs with prices
  const settledPricedShadow = shadowLogs.filter((l) => {
    if (l.res !== true && l.res !== false) return false;
    const price = l.priceAtBuild || (l.odds && l.odds > 1 ? l.odds : 0) || l.closingPrice || 0;
    return price > 1;
  });

  const edgeLegs = settledPricedShadow.filter((l) => {
    const price = l.priceAtBuild || (l.odds && l.odds > 1 ? l.odds : 0) || l.closingPrice || 0;
    const implied = 1 / price;
    const p = predictLogisticProb(modelWeights, {
      stat: l.stat,
      line: l.line,
      cushion: l.avgDivLine || 1.15,
      streak: l.streak || 5,
      avgMin5: l.avgMin5 || 25,
      minVolatility: 3.0,
      oppDef: l.oppDef != null ? 1 + l.oppDef / 100 : null,
      b2b: Boolean(l.b2b),
      homeAway: 'unknown',
      spread: l.spread ?? null,
    });
    return p - implied >= 0.05;
  });

  const ptHits = edgeLegs.filter((l) => l.res === true).length;
  const ptProfit = edgeLegs.reduce((sum, l) => {
    const price = l.priceAtBuild || (l.odds && l.odds > 1 ? l.odds : 0) || l.closingPrice || 0;
    return sum + (l.res === true ? price - 1 : -1);
  }, 0);
  const ptRoi = edgeLegs.length > 0 ? Number(((ptProfit / edgeLegs.length) * 100).toFixed(2)) : null;
  const pricePassed = edgeLegs.length >= 300 && ptProfit > 0;
  const priceReason =
    edgeLegs.length < 300
      ? `Insufficient priced edge legs (${edgeLegs.length} of 300 required; ${settledPricedShadow.length} total priced shadow legs)`
      : ptProfit > 0
        ? `Positive flat-stake ROI (+${ptRoi?.toFixed(2)}%) across ${edgeLegs.length} legs`
        : `Negative/flat ROI (${ptRoi?.toFixed(2)}%) across ${edgeLegs.length} legs`;

  const corePassed = calPassed && discPassed && basePassed;
  const overallOutcome: ProjectionGateReport['overallOutcome'] = !corePassed
    ? 'fail_core'
    : pricePassed
      ? 'pass_with_value'
      : 'pass_estimate_only';

  return {
    generatedAt: Date.now(),
    totalCandidates: candidates.length,
    distinctDates: distinctDates.length,
    trainDatesCount: trainDates.length,
    testDatesCount: testDates.length,
    trainDateRange: trainDates.length ? `${trainDates[0]} to ${trainDates[trainDates.length - 1]}` : 'n/a',
    testDateRange: testDates.length ? `${testDates[0]} to ${testDates[testDates.length - 1]}` : 'n/a',
    trainN: trainCands.length,
    testN: testCands.length,
    calibration: {
      passed: calPassed,
      maxAbsDiffPts,
      minBinCount,
      bins,
    },
    discrimination: {
      passed: discPassed,
      topFifthHitPct,
      bottomFifthHitPct,
      gapPts,
    },
    baseline: {
      passed: basePassed,
      modelLogLoss: Number(modelLL.toFixed(5)),
      streakRuleLogLoss: Number(streakLL.toFixed(5)),
      constantRuleLogLoss: Number(constLL.toFixed(5)),
      improvementVsStreakPct: Number(improvementVsStreakPct.toFixed(2)),
      improvementVsConstPct: Number(improvementVsConstPct.toFixed(2)),
    },
    priceTest: {
      passed: pricePassed,
      totalPricedShadowLegs: settledPricedShadow.length,
      qualifiedEdgeLegs: edgeLegs.length,
      hits: ptHits,
      staked: edgeLegs.length,
      profit: Number(ptProfit.toFixed(2)),
      roiPct: ptRoi,
      reason: priceReason,
    },
    overallOutcome,
    modelWeights: corePassed ? modelWeights : null,
  };
}

export function formatGateReportTable(r: ProjectionGateReport): string {
  const lines: string[] = [
    '=== PROJECTION GATE REPORT (CHRONOLOGICAL 70/30 SPLIT) ===',
    `Candidates: ${r.totalCandidates} across ${r.distinctDates} dates`,
    `Train (earliest 70% dates): ${r.trainN} legs (${r.trainDatesCount} dates, ${r.trainDateRange})`,
    `Test  (latest  30% dates): ${r.testN} legs (${r.testDatesCount} dates, ${r.testDateRange})`,
    '',
    `(a) CALIBRATION (5 bins, n >= 100 each, max |pred - actual| <= 3.0 pts): ${r.calibration.passed ? 'PASS' : 'FAIL'} (max diff ${r.calibration.maxAbsDiffPts} pts, min bin n=${r.calibration.minBinCount})`,
    ...r.calibration.bins.map(
      (b) =>
        `  ${b.label.padEnd(24)} | n=${String(b.n).padStart(4)} | pred=${b.predMeanPct.toFixed(1)}% | actual=${b.actualHitPct.toFixed(1)}% | diff=${b.diffPts.toFixed(2)} pts | ${b.passWithin3Pts ? 'OK' : 'FAIL'}`
    ),
    '',
    `(b) DISCRIMINATION (top 5th - bottom 5th >= 8.0 pts): ${r.discrimination.passed ? 'PASS' : 'FAIL'} (top ${r.discrimination.topFifthHitPct.toFixed(1)}% - bottom ${r.discrimination.bottomFifthHitPct.toFixed(1)}% = ${r.discrimination.gapPts.toFixed(2)} pts)`,
    `(c) BASELINE (beat streak-only log loss by >= 1.0%): ${r.baseline.passed ? 'PASS' : 'FAIL'} (model=${r.baseline.modelLogLoss}, streak=${r.baseline.streakRuleLogLoss} [${r.baseline.improvementVsStreakPct >= 0 ? '+' : ''}${r.baseline.improvementVsStreakPct}%], const=${r.baseline.constantRuleLogLoss} [${r.baseline.improvementVsConstPct >= 0 ? '+' : ''}${r.baseline.improvementVsConstPct}%])`,
    `(d) PRICE TEST (edge >= 5 pts, n >= 300, ROI > 0): ${r.priceTest.passed ? 'PASS' : 'FAIL'} (${r.priceTest.reason})`,
    '',
    `OVERALL GATE OUTCOME: ${r.overallOutcome.toUpperCase()}`,
  ];
  return lines.join('\n');
}
