import {
  STAT_KEYS,
  SavedBet,
  SavedLeg,
  ShadowLegLog,
  StatKey,
} from '../types';
import { addDays, auDay, betDay } from './dates';
import { plOf } from './analytics';
import {
  cleanPrice,
  cleanProb,
  isShadowLegAlreadyBetExcluded,
  isShadowLegIncludedInMulti,
  isShadowLegOffered,
  isShadowLegPlaced,
} from './shadowLog';

export type AnalyticsDateFilter = 'all' | '30d' | '7d';

export const STAT_LABELS: Record<StatKey, string> = {
  PTS: 'Points',
  REB: 'Rebounds',
  AST: 'Assists',
  '3PM': 'Three-pointers',
  STL: 'Steals',
  BLK: 'Blocks',
};

export const MIN_RELIABLE_SAMPLE = 20;

export interface MarketBreakdownRow {
  stat: StatKey;
  label: string;
  total: number;
  hits: number;
  misses: number;
  voids: number;
  pending: number;
  decided: number;
  hitRatePct: number | null;
  pricedCount: number;
  smallSample: boolean;
}

export interface PriceBandPerformanceRow {
  key: 'under_120' | '120_139' | '140_169' | '170_plus' | 'unpriced';
  label: string;
  isUnpriced: boolean;
  total: number;
  hits: number;
  misses: number;
  voids: number;
  pending: number;
  decided: number;
  hitRatePct: number | null;
  avgOdds: number | null;
  avgImpliedPct: number | null;
  smallSample: boolean;
}

export interface EdgeBandPerformanceRow {
  key: 'lt_neg5' | 'neg5_0' | 'pos0_5' | 'pos5_10' | 'pos10_plus';
  label: string;
  total: number;
  hits: number;
  misses: number;
  voids: number;
  pending: number;
  decided: number;
  hitRatePct: number | null;
  avgModelProbPct: number | null;
  avgImpliedPct: number | null;
  avgEdgePct: number | null;
  smallSample: boolean;
}

export interface ExclusionReasonCount {
  reason: string;
  count: number;
}

export interface ShadowPerformanceReport {
  totalSelections: number;
  hits: number;
  misses: number;
  voids: number;
  pending: number;
  decided: number;
  hitRatePct: number | null;
  marketCheckedCount: number;
  offeredCount: number;
  notOfferedCount: number;
  lookupFailedCount: number;
  offerCoveragePct: number | null;
  offerCoverageTotalPct: number | null;
  pricedCount: number;
  unpricedCount: number;
  priceAvailabilityPct: number | null;
  eligibleCount: number;
  excludedCount: number;
  excludedByHistoryCount: number;
  excludedBelowMinOddsCount: number;
  excludedAlreadyBetCount: number;
  excludedRuledOutCount: number;
  topExclusionReasons: ExclusionReasonCount[];
  includedInMultiCount: number;
  uniqueSuggestedMultisCount: number;
  placedCount: number;
  uniquePlacedBetsCount: number;
  closingCapturedCount: number;
  closingCoverageOfPricedPct: number | null;
  clvCount: number;
  avgClvPct: number | null;
  avgClvProbDiffPct: number | null;
  closingDiagnostics: {
    exactSameBook: number;
    halfLowerSameBook: number;
    bookmakerMismatch: number;
    unavailable: number;
    otherUntypedCaptured: number;
    snapshotMissing: number;
    monthlyQuotaExhausted: number;
    delegatedAuthStale: number;
    firestoreKeyLookupFailed: number;
    otherApiErrors: number;
    pendingOrNoCloseYet: number;
    startedBeforeWatchedCount: number;
    inScopeTotal: number;
  };
  schemaCounts: {
    completeV2: number;
    legacyV1: number;
    legacyClearedEdgeCount: number;
  };
  preMatchEdgePricedCount: number;
  legacyUnavailableEdgeCount: number;
  avgEdgeAllPct: number | null;
  avgEdgeHitsPct: number | null;
  avgEdgeMissesPct: number | null;
  dateRange: {
    earliest: string | null;
    latest: string | null;
  };
  byMarket: MarketBreakdownRow[];
  byPriceRange: PriceBandPerformanceRow[];
  byEdgeRange: EdgeBandPerformanceRow[];
  validationIssuesCount: number;
  validationSampleMessages: string[];
}

export interface ActualBettingReport {
  multisPlaced: number;
  wonCount: number;
  lostCount: number;
  voidCount: number;
  pendingCount: number;
  decidedMultisCount: number;
  winRatePct: number | null;
  totalStakeAllPlaced: number;
  totalStakeSettled: number;
  pendingRisk: number;
  totalReturns: number;
  netProfit: number;
  roiPct: number | null;
  avgMultiOdds: number | null;
  avgLegsPerMulti: number | null;
  dateRange: {
    earliest: string | null;
    latest: string | null;
  };
  legPerformance: {
    totalLegs: number;
    hits: number;
    misses: number;
    voids: number;
    pending: number;
    decided: number;
    hitRatePct: number | null;
  };
  byMarket: MarketBreakdownRow[];
  validationIssuesCount: number;
  validationSampleMessages: string[];
}

function shadowDay(l: ShadowLegLog): string {
  if (l.start) {
    const d = auDay(new Date(l.start));
    if (d) return d;
  }
  return auDay(new Date(l.selectionTs ?? l.createdAt ?? Date.now()));
}

function getCutoffDay(filter: AnalyticsDateFilter): string | null {
  if (filter === 'all') return null;
  return addDays(auDay(new Date()), filter === '7d' ? -6 : -29);
}

export function validateShadowLogRecord(l: ShadowLegLog): string[] {
  const issues: string[] = [];
  const label = `${l.name} (${l.stat} ${l.line}+)`;

  if (l.settled && l.res == null) {
    issues.push(`${label}: marked settled but result is pending`);
  }
  if (!l.settled && l.res != null) {
    issues.push(`${label}: has result but settled=false`);
  }
  if (l.res === true || l.res === false) {
    if (l.act == null || !Number.isFinite(l.act)) {
      issues.push(`${label}: settled Hit/Miss missing actual stat`);
    }
  }
  if (l.res === false && l.settled && !l.missReason) {
    issues.push(`${label}: settled Miss missing missReason`);
  }
  if (l.edge != null && cleanProb(l.modelProb) == null) {
    issues.push(`${label}: edge present without pre-match modelProb`);
  }
  if (l.clv != null) {
    const buildPrice = cleanPrice(l.priceAtBuild) ?? cleanPrice(l.odds);
    if (buildPrice == null || cleanPrice(l.closingPrice) == null) {
      issues.push(`${label}: CLV present without build and closing prices`);
    }
    if (l.closingMatchType === 'bookmaker_mismatch') {
      issues.push(`${label}: CLV present despite bookmaker mismatch`);
    }
  }
  if (l.odds != null && !(Number(l.odds) > 0)) {
    issues.push(`${label}: invalid non-positive odds`);
  }
  if (l.closingPrice != null && !(Number(l.closingPrice) > 0)) {
    issues.push(`${label}: invalid non-positive closingPrice`);
  }
  if (l.offered === false && (cleanPrice(l.priceAtBuild) != null || cleanPrice(l.closingPrice) != null)) {
    issues.push(`${label}: marked not offered despite having a recorded price`);
  }

  return issues;
}

export function validateSavedBetRecord(b: SavedBet): string[] {
  const issues: string[] = [];
  if (b.del) return issues;
  const label = `${b.game || 'Multi'} (#${b.id})`;

  if (b.status === 'won') {
    if (b.legs.some((l) => l.res !== 'void' && l.res == null)) {
      issues.push(`${label}: marked won while a leg is still pending`);
    }
    if (b.legs.some((l) => l.res === false)) {
      issues.push(`${label}: marked won while a leg lost`);
    }
  }
  if (b.status !== 'void' && !(b.odds > 0)) {
    issues.push(`${label}: invalid multi odds (${b.odds})`);
  }
  if (!Number.isFinite(b.stake) || b.stake < 0) {
    issues.push(`${label}: invalid stake (${b.stake})`);
  }

  return issues;
}

export function computeActualBettingReport(
  betsInput: SavedBet[],
  dateFilter: AnalyticsDateFilter = 'all'
): ActualBettingReport {
  const cutoff = getCutoffDay(dateFilter);
  const active = betsInput.filter((b) => {
    if (b.del) return false;
    if (!cutoff) return true;
    return betDay(b.start, b.id) >= cutoff;
  });

  const days = active.map((b) => betDay(b.start, b.id)).sort();
  const wonBets = active.filter((b) => b.status === 'won');
  const lostBets = active.filter((b) => b.status === 'lost');
  const voidBets = active.filter((b) => b.status === 'void');
  const pendingBets = active.filter((b) => b.status === 'pending');
  const decidedMultis = [...wonBets, ...lostBets];

  const totalStakeAllPlaced = active.reduce((sum, b) => sum + (Number.isFinite(b.stake) ? b.stake : 0), 0);
  const totalStakeSettled = decidedMultis.reduce((sum, b) => sum + (Number.isFinite(b.stake) ? b.stake : 0), 0);
  const pendingRisk = pendingBets.reduce((sum, b) => sum + (Number.isFinite(b.stake) ? b.stake : 0), 0);
  const totalReturns = wonBets.reduce(
    (sum, b) => sum + (Number.isFinite(b.stake) && Number.isFinite(b.odds) ? b.stake * b.odds : 0),
    0
  );
  const netProfit = [...wonBets, ...lostBets, ...voidBets].reduce((sum, b) => sum + plOf(b), 0);
  const roiPct = totalStakeSettled > 0 ? (netProfit / totalStakeSettled) * 100 : null;
  const winRatePct = decidedMultis.length > 0 ? (wonBets.length / decidedMultis.length) * 100 : null;

  const validOddsBets = active.filter((b) => Number.isFinite(b.odds) && b.odds > 0 && b.status !== 'void');
  const avgMultiOdds =
    validOddsBets.length > 0
      ? validOddsBets.reduce((sum, b) => sum + b.odds, 0) / validOddsBets.length
      : null;
  const avgLegsPerMulti =
    active.length > 0 ? active.reduce((sum, b) => sum + (b.legs?.length || 0), 0) / active.length : null;

  let legHits = 0;
  let legMisses = 0;
  let legVoids = 0;
  let legPending = 0;
  const byStatMap = new Map<StatKey, SavedLeg[]>();
  STAT_KEYS.forEach((s) => byStatMap.set(s, []));

  const validationSampleMessages: string[] = [];
  let validationIssuesCount = 0;

  active.forEach((b) => {
    const errs = validateSavedBetRecord(b);
    if (errs.length) {
      validationIssuesCount += errs.length;
      if (validationSampleMessages.length < 5) {
        validationSampleMessages.push(...errs.slice(0, 5 - validationSampleMessages.length));
      }
    }
    (b.legs || []).forEach((l) => {
      if (l.res === true) legHits++;
      else if (l.res === false) legMisses++;
      else if (l.res === 'void') legVoids++;
      else legPending++;

      const arr = byStatMap.get(l.stat);
      if (arr) arr.push(l);
    });
  });

  const legDecided = legHits + legMisses;
  const legHitRatePct = legDecided > 0 ? (legHits / legDecided) * 100 : null;

  const byMarket: MarketBreakdownRow[] = STAT_KEYS.map((stat) => {
    const arr = byStatMap.get(stat) || [];
    const hits = arr.filter((l) => l.res === true).length;
    const misses = arr.filter((l) => l.res === false).length;
    const voids = arr.filter((l) => l.res === 'void').length;
    const pending = arr.filter((l) => l.res == null).length;
    const decided = hits + misses;
    const pricedCount = arr.filter((l) => Number.isFinite(l.odds) && l.odds > 0).length;
    return {
      stat,
      label: STAT_LABELS[stat],
      total: arr.length,
      hits,
      misses,
      voids,
      pending,
      decided,
      hitRatePct: decided > 0 ? (hits / decided) * 100 : null,
      pricedCount,
      smallSample: decided > 0 && decided < MIN_RELIABLE_SAMPLE,
    };
  });

  return {
    multisPlaced: active.length,
    wonCount: wonBets.length,
    lostCount: lostBets.length,
    voidCount: voidBets.length,
    pendingCount: pendingBets.length,
    decidedMultisCount: decidedMultis.length,
    winRatePct,
    totalStakeAllPlaced,
    totalStakeSettled,
    pendingRisk,
    totalReturns,
    netProfit,
    roiPct,
    avgMultiOdds,
    avgLegsPerMulti,
    dateRange: {
      earliest: days[0] ?? null,
      latest: days[days.length - 1] ?? null,
    },
    legPerformance: {
      totalLegs: legHits + legMisses + legVoids + legPending,
      hits: legHits,
      misses: legMisses,
      voids: legVoids,
      pending: legPending,
      decided: legDecided,
      hitRatePct: legHitRatePct,
    },
    byMarket,
    validationIssuesCount,
    validationSampleMessages,
  };
}

function summarizeShadowSubset(rows: ShadowLegLog[]) {
  let hits = 0;
  let misses = 0;
  let voids = 0;
  let pending = 0;
  rows.forEach((l) => {
    if (l.res === true) hits++;
    else if (l.res === false) misses++;
    else if (l.res === 'void') voids++;
    else pending++;
  });
  const decided = hits + misses;
  return {
    total: rows.length,
    hits,
    misses,
    voids,
    pending,
    decided,
    hitRatePct: decided > 0 ? (hits / decided) * 100 : null,
    smallSample: decided > 0 && decided < MIN_RELIABLE_SAMPLE,
  };
}

export function computeShadowPerformanceReport(
  logsInput: ShadowLegLog[],
  dateFilter: AnalyticsDateFilter = 'all',
  nowMs = Date.now()
): ShadowPerformanceReport {
  const cutoff = getCutoffDay(dateFilter);
  const logs = logsInput.filter((l) => {
    if (!cutoff) return true;
    return shadowDay(l) >= cutoff;
  });

  const overall = summarizeShadowSubset(logs);
  const days = logs.map(shadowDay).filter(Boolean).sort();

  let marketCheckedCount = 0;
  let offeredCount = 0;
  let notOfferedCount = 0;
  let lookupFailedCount = 0;
  let pricedCount = 0;
  let unpricedCount = 0;
  let eligibleCount = 0;
  let excludedCount = 0;
  let excludedByHistoryCount = 0;
  let excludedBelowMinOddsCount = 0;
  let excludedAlreadyBetCount = 0;
  let excludedRuledOutCount = 0;
  let includedInMultiCount = 0;
  let placedCount = 0;
  let closingCapturedCount = 0;
  let clvCount = 0;
  let clvSum = 0;
  let clvProbDiffSum = 0;
  let clvProbDiffCount = 0;
  let completeV2 = 0;
  let legacyV1 = 0;
  let legacyClearedEdgeCount = 0;
  let preMatchEdgePricedCount = 0;
  let legacyUnavailableEdgeCount = 0;
  let edgeAllSum = 0;
  let edgeAllCount = 0;
  let edgeHitsSum = 0;
  let edgeHitsCount = 0;
  let edgeMissesSum = 0;
  let edgeMissesCount = 0;

  const closingDiagnostics = {
    exactSameBook: 0,
    halfLowerSameBook: 0,
    bookmakerMismatch: 0,
    unavailable: 0,
    otherUntypedCaptured: 0,
    snapshotMissing: 0,
    monthlyQuotaExhausted: 0,
    delegatedAuthStale: 0,
    firestoreKeyLookupFailed: 0,
    otherApiErrors: 0,
    pendingOrNoCloseYet: 0,
    startedBeforeWatchedCount: 0,
    inScopeTotal: 0,
  };

  const suggestedMultiIds = new Set<string>();
  const placedBetIds = new Set<number>();
  const exclusionMap = new Map<string, number>();
  const byStatMap = new Map<StatKey, ShadowLegLog[]>();
  STAT_KEYS.forEach((s) => byStatMap.set(s, []));

  const priceBuckets: Record<'under_120' | '120_139' | '140_169' | '170_plus' | 'unpriced', ShadowLegLog[]> = {
    under_120: [],
    '120_139': [],
    '140_169': [],
    '170_plus': [],
    unpriced: [],
  };

  const edgeBuckets: Record<'lt_neg5' | 'neg5_0' | 'pos0_5' | 'pos5_10' | 'pos10_plus', ShadowLegLog[]> = {
    lt_neg5: [],
    neg5_0: [],
    pos0_5: [],
    pos5_10: [],
    pos10_plus: [],
  };

  const validationSampleMessages: string[] = [];
  let validationIssuesCount = 0;

  logs.forEach((l) => {
    const errs = validateShadowLogRecord(l);
    if (errs.length) {
      validationIssuesCount += errs.length;
      if (validationSampleMessages.length < 5) {
        validationSampleMessages.push(...errs.slice(0, 5 - validationSampleMessages.length));
      }
    }

    const statArr = byStatMap.get(l.stat);
    if (statArr) statArr.push(l);

    const buildPrice = cleanPrice(l.priceAtBuild) ?? cleanPrice(l.odds);
    const hasPrice = buildPrice != null;
    if (hasPrice) {
      pricedCount++;
      if (buildPrice < 1.2) priceBuckets.under_120.push(l);
      else if (buildPrice < 1.4) priceBuckets['120_139'].push(l);
      else if (buildPrice < 1.7) priceBuckets['140_169'].push(l);
      else priceBuckets['170_plus'].push(l);
    } else {
      unpricedCount++;
      priceBuckets.unpriced.push(l);
    }

    if (l.marketChecked || l.marketLookupTs != null || l.offered !== undefined || hasPrice) {
      marketCheckedCount++;
    }
    if (isShadowLegOffered(l)) offeredCount++;
    else if (l.offered === false || l.oddsStatus === 'not_offered') notOfferedCount++;
    if (l.oddsStatus === 'lookup_failed') lookupFailedCount++;

    if (l.eligible === true) eligibleCount++;
    else if (l.eligible === false) {
      excludedCount++;
      const reason = l.exclusionReason || 'Excluded';
      exclusionMap.set(reason, (exclusionMap.get(reason) || 0) + 1);
      if (/history filter/i.test(reason)) excludedByHistoryCount++;
      else if (/below \$1\.20|min odds/i.test(reason)) excludedBelowMinOddsCount++;
      else if (/already included|saved bet/i.test(reason)) excludedAlreadyBetCount++;
      else if (/out|susp|player status/i.test(reason)) excludedRuledOutCount++;
    }
    if (
      isShadowLegAlreadyBetExcluded(l) &&
      !(l.eligible === false && /already included|saved bet/i.test(l.exclusionReason || ''))
    ) {
      excludedAlreadyBetCount++;
    }

    if (isShadowLegIncludedInMulti(l)) {
      includedInMultiCount++;
      if (l.suggestedMultiId) suggestedMultiIds.add(l.suggestedMultiId);
    }
    if (isShadowLegPlaced(l)) {
      placedCount++;
      if (l.placedBetId != null) placedBetIds.add(l.placedBetId);
    }

    const closingPrice = cleanPrice(l.closingPrice);
    if (closingPrice != null) {
      closingCapturedCount++;
    }
    if (l.clv != null && Number.isFinite(l.clv)) {
      clvCount++;
      clvSum += l.clv;
    }
    if (l.clvProbDiff != null && Number.isFinite(l.clvProbDiff)) {
      clvProbDiffCount++;
      clvProbDiffSum += l.clvProbDiff;
    }

    if (l.closingMatchType === 'exact_same_book') {
      closingDiagnostics.exactSameBook++;
    } else if (l.closingMatchType === 'half_lower_same_book') {
      closingDiagnostics.halfLowerSameBook++;
    } else if (l.closingMatchType === 'bookmaker_mismatch') {
      closingDiagnostics.bookmakerMismatch++;
    } else if (l.closingMatchType === 'unavailable') {
      closingDiagnostics.unavailable++;
    } else if (closingPrice != null) {
      closingDiagnostics.otherUntypedCaptured++;
    } else {
      const startMs = l.start ? Date.parse(l.start) : NaN;
      const hasValidStart = Number.isFinite(startMs) && startMs > 0;
      const createdMs = l.selectionTs ?? l.createdAt ?? 0;
      const reason = l.closingStatusReason || '';

      if (hasValidStart && createdMs > 0 && createdMs > startMs) {
        closingDiagnostics.startedBeforeWatchedCount++;
      } else if (/monthly quota exhausted/i.test(reason)) {
        closingDiagnostics.monthlyQuotaExhausted++;
      } else if (/^delegated_auth_stale:/i.test(reason)) {
        closingDiagnostics.delegatedAuthStale++;
      } else if (/^firestore_key_lookup_failed:/i.test(reason)) {
        closingDiagnostics.firestoreKeyLookupFailed++;
      } else if (
        /^(personal_key_missing:|quota_cache_unavailable:|Capture error:|Skipped: daily closing credit budget)/i.test(
          reason
        )
      ) {
        closingDiagnostics.otherApiErrors++;
      } else if (
        l.closingMatchType === 'snapshot_missing' ||
        (hasValidStart && startMs < nowMs)
      ) {
        closingDiagnostics.snapshotMissing++;
      } else {
        closingDiagnostics.pendingOrNoCloseYet++;
      }
    }

    const hasModelProb = cleanProb(l.modelProb) != null;
    if ((l.schemaVersion ?? 1) >= 2 && hasModelProb) completeV2++;
    else legacyV1++;
    if (l.legacyLeakedEdgeCleared) legacyClearedEdgeCount++;

    if (hasModelProb && l.edge != null && Number.isFinite(l.edge) && hasPrice) {
      preMatchEdgePricedCount++;
      edgeAllSum += l.edge;
      edgeAllCount++;
      if (l.res === true) {
        edgeHitsSum += l.edge;
        edgeHitsCount++;
      } else if (l.res === false) {
        edgeMissesSum += l.edge;
        edgeMissesCount++;
      }
      if (l.edge < -0.05) edgeBuckets.lt_neg5.push(l);
      else if (l.edge < 0) edgeBuckets.neg5_0.push(l);
      else if (l.edge < 0.05) edgeBuckets.pos0_5.push(l);
      else if (l.edge < 0.1) edgeBuckets.pos5_10.push(l);
      else edgeBuckets.pos10_plus.push(l);
    } else if (hasPrice && !hasModelProb) {
      legacyUnavailableEdgeCount++;
    }
  });

  closingDiagnostics.inScopeTotal = Math.max(
    0,
    logs.length - closingDiagnostics.startedBeforeWatchedCount
  );

  const offerCoveragePct =
    marketCheckedCount > 0 ? (offeredCount / marketCheckedCount) * 100 : null;
  const offerCoverageTotalPct =
    logs.length > 0 ? (offeredCount / logs.length) * 100 : null;
  const priceAvailabilityPct =
    logs.length > 0 ? (pricedCount / logs.length) * 100 : null;
  const closingCoverageOfPricedPct =
    pricedCount > 0 ? (closingCapturedCount / pricedCount) * 100 : null;

  const topExclusionReasons: ExclusionReasonCount[] = Array.from(exclusionMap.entries())
    .map(([reason, count]) => ({ reason, count }))
    .sort((a, b) => b.count - a.count)
    .slice(0, 6);

  const byMarket: MarketBreakdownRow[] = STAT_KEYS.map((stat) => {
    const arr = byStatMap.get(stat) || [];
    const sub = summarizeShadowSubset(arr);
    const statPriced = arr.filter((l) => (cleanPrice(l.priceAtBuild) ?? cleanPrice(l.odds)) != null).length;
    return {
      stat,
      label: STAT_LABELS[stat],
      ...sub,
      pricedCount: statPriced,
    };
  });

  const priceMeta: Array<{
    key: PriceBandPerformanceRow['key'];
    label: string;
    isUnpriced: boolean;
  }> = [
    { key: 'under_120', label: 'Under $1.20', isUnpriced: false },
    { key: '120_139', label: '$1.20 – $1.39', isUnpriced: false },
    { key: '140_169', label: '$1.40 – $1.69', isUnpriced: false },
    { key: '170_plus', label: '$1.70+', isUnpriced: false },
    { key: 'unpriced', label: 'Unpriced / Missing Odds', isUnpriced: true },
  ];

  const byPriceRange: PriceBandPerformanceRow[] = priceMeta.map((meta) => {
    const arr = priceBuckets[meta.key];
    const sub = summarizeShadowSubset(arr);
    const prices = arr
      .map((l) => cleanPrice(l.priceAtBuild) ?? cleanPrice(l.odds))
      .filter((p): p is number => p != null && p > 1);
    const avgOdds = prices.length ? prices.reduce((s, p) => s + p, 0) / prices.length : null;
    const avgImpliedPct = prices.length
      ? (prices.reduce((s, p) => s + 1 / p, 0) / prices.length) * 100
      : null;
    return {
      key: meta.key,
      label: meta.label,
      isUnpriced: meta.isUnpriced,
      ...sub,
      avgOdds,
      avgImpliedPct,
    };
  });

  const edgeMeta: Array<{ key: EdgeBandPerformanceRow['key']; label: string }> = [
    { key: 'lt_neg5', label: '< -5%' },
    { key: 'neg5_0', label: '-5% to 0%' },
    { key: 'pos0_5', label: '0% to +5%' },
    { key: 'pos5_10', label: '+5% to +10%' },
    { key: 'pos10_plus', label: '+10%+' },
  ];

  const byEdgeRange: EdgeBandPerformanceRow[] = edgeMeta.map((meta) => {
    const arr = edgeBuckets[meta.key];
    const sub = summarizeShadowSubset(arr);
    const n = arr.length;
    const avgModelProbPct =
      n > 0 ? (arr.reduce((s, l) => s + (l.modelProb || 0), 0) / n) * 100 : null;
    const avgImpliedPct =
      n > 0 ? (arr.reduce((s, l) => s + (l.implied || 0), 0) / n) * 100 : null;
    const avgEdgePct =
      n > 0 ? (arr.reduce((s, l) => s + (l.edge || 0), 0) / n) * 100 : null;
    return {
      key: meta.key,
      label: meta.label,
      ...sub,
      avgModelProbPct,
      avgImpliedPct,
      avgEdgePct,
    };
  });

  return {
    totalSelections: overall.total,
    hits: overall.hits,
    misses: overall.misses,
    voids: overall.voids,
    pending: overall.pending,
    decided: overall.decided,
    hitRatePct: overall.hitRatePct,
    marketCheckedCount,
    offeredCount,
    notOfferedCount,
    lookupFailedCount,
    offerCoveragePct,
    offerCoverageTotalPct,
    pricedCount,
    unpricedCount,
    priceAvailabilityPct,
    eligibleCount,
    excludedCount,
    excludedByHistoryCount,
    excludedBelowMinOddsCount,
    excludedAlreadyBetCount,
    excludedRuledOutCount,
    topExclusionReasons,
    includedInMultiCount,
    uniqueSuggestedMultisCount: suggestedMultiIds.size,
    placedCount,
    uniquePlacedBetsCount: placedBetIds.size,
    closingCapturedCount,
    closingCoverageOfPricedPct,
    clvCount,
    avgClvPct: clvCount > 0 ? (clvSum / clvCount) * 100 : null,
    avgClvProbDiffPct: clvProbDiffCount > 0 ? (clvProbDiffSum / clvProbDiffCount) * 100 : null,
    closingDiagnostics,
    schemaCounts: {
      completeV2,
      legacyV1,
      legacyClearedEdgeCount,
    },
    preMatchEdgePricedCount,
    legacyUnavailableEdgeCount,
    avgEdgeAllPct: edgeAllCount > 0 ? (edgeAllSum / edgeAllCount) * 100 : null,
    avgEdgeHitsPct: edgeHitsCount > 0 ? (edgeHitsSum / edgeHitsCount) * 100 : null,
    avgEdgeMissesPct: edgeMissesCount > 0 ? (edgeMissesSum / edgeMissesCount) * 100 : null,
    dateRange: {
      earliest: days[0] ?? null,
      latest: days[days.length - 1] ?? null,
    },
    byMarket,
    byPriceRange,
    byEdgeRange,
    validationIssuesCount,
    validationSampleMessages,
  };
}
