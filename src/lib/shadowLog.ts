import {
  BoxScoreResult,
  MultiSlip,
  SavedBet,
  ShadowClosingMatchType,
  ShadowLegLog,
  ShadowOddsStatus,
  StatKey,
} from '../types';
import type { CandidateEvaluation } from './analytics';
import { buildLegMissReview } from './missReview';

export function cleanPrice(v: unknown): number | null {
  if (v === null || v === undefined || v === '') return null;
  const n = typeof v === 'number' ? v : Number(v);
  return Number.isFinite(n) && n > 0 ? n : null;
}

export function cleanProb(v: unknown): number | null {
  if (v === null || v === undefined || v === '') return null;
  const n = typeof v === 'number' ? v : Number(v);
  return Number.isFinite(n) && n > 0 && n < 1 ? n : null;
}

export function normalizeBookmakerId(s?: string | null): string {
  return String(s || '')
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '')
    .trim();
}

export function bookmakersMatch(
  logBookTitle?: string | null,
  logBookKey?: string | null,
  snapBookTitle?: string | null,
  snapBookKey?: string | null
): boolean {
  const targetA = normalizeBookmakerId(logBookKey) || normalizeBookmakerId(logBookTitle);
  const targetB = normalizeBookmakerId(logBookTitle);
  const snapA = normalizeBookmakerId(snapBookKey) || normalizeBookmakerId(snapBookTitle);
  const snapB = normalizeBookmakerId(snapBookTitle);
  if (!targetA && !targetB) return false;
  if (!snapA && !snapB) return false;
  return (
    (Boolean(targetA) && (targetA === snapA || targetA === snapB)) ||
    (Boolean(targetB) && (targetB === snapA || targetB === snapB))
  );
}

export function isUnpricedExclusionReason(reason?: string | null): boolean {
  return typeof reason === 'string' && /^unpriced\b/i.test(reason.trim());
}

export function isMultiNonSelectionReason(reason?: string | null): boolean {
  return typeof reason === 'string' && /not selected in generated multi/i.test(reason);
}

export function isAlreadyBetExclusionReason(reason?: string | null): boolean {
  return typeof reason === 'string' && /already included.*saved bet/i.test(reason);
}

export function isShadowLegPlaced(
  l: Pick<ShadowLegLog, 'placed' | 'placedBetId'>
): boolean {
  return Boolean(l.placed || l.placedBetId != null);
}

export function isShadowLegIncludedInMulti(
  l: Pick<ShadowLegLog, 'includedInMulti' | 'suggestedMultiId' | 'placed' | 'placedBetId'>
): boolean {
  if (typeof l.suggestedMultiId === 'string' && l.suggestedMultiId.trim().length > 0) {
    return true;
  }
  if (isShadowLegPlaced(l)) {
    return false;
  }
  return Boolean(l.includedInMulti);
}

export function isShadowLegAlreadyBetExcluded(
  l: Pick<
    ShadowLegLog,
    'alreadyBet' | 'placementExclusionReason' | 'eligible' | 'exclusionReason' | 'placed' | 'placedBetId'
  >
): boolean {
  if (typeof l.placementExclusionReason === 'string' && l.placementExclusionReason.trim().length > 0) {
    return true;
  }
  if (l.eligible === false && isAlreadyBetExclusionReason(l.exclusionReason)) {
    return true;
  }
  if (l.alreadyBet === true && !isShadowLegPlaced(l)) {
    return true;
  }
  return false;
}

export function getShadowEffectiveExclusionReason(
  l: Pick<
    ShadowLegLog,
    'eligible' | 'exclusionReason' | 'includedInMulti' | 'suggestedMultiId' | 'placed' | 'placedBetId'
  >
): string | null {
  const reason =
    typeof l.exclusionReason === 'string' && l.exclusionReason.trim()
      ? l.exclusionReason.trim()
      : null;
  if (!reason) return null;
  if (
    l.eligible === true &&
    isMultiNonSelectionReason(reason) &&
    (isShadowLegPlaced(l) || isShadowLegIncludedInMulti(l))
  ) {
    return null;
  }
  return reason;
}

export function hasConfirmedBoxscoreStats(bx: BoxScoreResult | null | undefined): boolean {
  if (!bx || !bx.done || !bx.m) return false;
  const entries = Object.values(bx.m);
  if (entries.length < 8) return false;
  const activeCount = entries.filter((p) => p && !p.dnp && (p.MIN ?? 0) > 0).length;
  return activeCount >= 6;
}

export function sanitizeShadowLog(l: ShadowLegLog): ShadowLegLog {
  const odds = cleanPrice(l.odds);
  const priceAtBuild = cleanPrice(l.priceAtBuild);
  const closingPrice = cleanPrice(l.closingPrice);
  const buildPrice = priceAtBuild ?? odds;
  const modelProb = cleanProb(l.modelProb);

  let offered = l.offered;
  if (offered !== true && offered !== false) {
    if (closingPrice != null || (Boolean(l.bookmaker) && buildPrice != null)) {
      offered = true;
    }
  }

  const implied = buildPrice != null && buildPrice > 1 ? 1 / buildPrice : null;

  // Enforce zero outcome leakage: Edge exists ONLY when independent pre-match modelProb and build implied exist.
  let edge: number | null = null;
  let legacyLeakedEdgeCleared = Boolean(l.legacyLeakedEdgeCleared);
  if (modelProb != null) {
    edge = implied != null ? Math.round((modelProb - implied) * 100000) / 100000 : null;
  } else if (typeof l.edge === 'number' && Number.isFinite(l.edge)) {
    legacyLeakedEdgeCleared = true;
  }

  const closingImplied =
    closingPrice != null && closingPrice > 1 ? 1 / closingPrice : null;

  let clv: number | null = null;
  let clvProbDiff: number | null = null;
  if (
    buildPrice != null &&
    buildPrice > 1 &&
    closingPrice != null &&
    closingPrice > 1 &&
    l.closingMatchType !== 'bookmaker_mismatch'
  ) {
    clv = Math.round((buildPrice / closingPrice - 1) * 100000) / 100000;
    clvProbDiff =
      implied != null && closingImplied != null
        ? Math.round((closingImplied - implied) * 100000) / 100000
        : null;
  }

  let oddsStatus: ShadowOddsStatus | undefined = l.oddsStatus;
  if (!oddsStatus) {
    if (buildPrice != null) {
      oddsStatus = 'offered_priced';
    } else if (offered === false) {
      oddsStatus = 'not_offered';
    } else if (offered === true) {
      oddsStatus = 'offered_unpriced';
    } else if (l.marketChecked) {
      oddsStatus = 'not_offered';
    } else {
      oddsStatus = 'not_checked';
    }
  }

  return {
    ...l,
    odds,
    priceAtBuild,
    closingPrice,
    closingStatusReason:
      typeof l.closingStatusReason === 'string' && l.closingStatusReason.trim()
        ? l.closingStatusReason.trim()
        : null,
    offered,
    implied,
    closingImplied,
    modelProb,
    edge,
    clv,
    clvProbDiff,
    oddsStatus,
    ...(typeof l.multiNonSelectionReason === 'string' && l.multiNonSelectionReason.trim()
      ? { multiNonSelectionReason: l.multiNonSelectionReason.trim().slice(0, 160) }
      : {}),
    ...(typeof l.alreadyBet === 'boolean' ? { alreadyBet: l.alreadyBet } : {}),
    ...(typeof l.placementExclusionReason === 'string' && l.placementExclusionReason.trim()
      ? { placementExclusionReason: l.placementExclusionReason.trim().slice(0, 160) }
      : {}),
    marketChecked: Boolean(l.marketChecked || l.marketLookupTs != null || offered !== undefined || buildPrice != null),
    selectionTs: l.selectionTs ?? l.createdAt,
    schemaVersion: l.schemaVersion ?? (modelProb != null ? 2 : 1),
    legacyLeakedEdgeCleared: legacyLeakedEdgeCleared || undefined,
  };
}

export function isShadowLegOffered(
  l: Pick<ShadowLegLog, 'offered' | 'odds' | 'priceAtBuild' | 'closingPrice' | 'bookmaker'>
): boolean {
  if (l.offered === true) return true;
  if (l.offered === false) return false;
  return (
    cleanPrice(l.closingPrice) != null ||
    (Boolean(l.bookmaker) && (cleanPrice(l.priceAtBuild) != null || cleanPrice(l.odds) != null))
  );
}

export type ShadowLifecycleStageCode =
  | 'settled_hit'
  | 'settled_miss'
  | 'settled_void'
  | 'placed'
  | 'in_suggested_multi'
  | 'eligible'
  | 'excluded'
  | 'priced'
  | 'market_offered'
  | 'market_unavailable'
  | 'market_checked'
  | 'generated';

export function getShadowLifecycleStage(l: ShadowLegLog): {
  code: ShadowLifecycleStageCode;
  label: string;
} {
  if (l.settled && l.res === true) return { code: 'settled_hit', label: 'Settled · Hit' };
  if (l.settled && l.res === false) return { code: 'settled_miss', label: 'Settled · Miss' };
  if (l.settled && l.res === 'void') return { code: 'settled_void', label: 'Settled · Void' };
  if (isShadowLegPlaced(l)) return { code: 'placed', label: 'Placed Bet · Pending' };
  if (isShadowLegIncludedInMulti(l)) return { code: 'in_suggested_multi', label: 'In Suggested Multi' };
  if (l.eligible === true) return { code: 'eligible', label: 'Eligible' };
  if (l.eligible === false) return { code: 'excluded', label: 'Excluded' };
  if ((cleanPrice(l.priceAtBuild) ?? cleanPrice(l.odds)) != null) return { code: 'priced', label: 'Priced' };
  if (l.offered === false || l.oddsStatus === 'not_offered') {
    return { code: 'market_unavailable', label: 'Market Unavailable' };
  }
  if (l.offered === true) return { code: 'market_offered', label: 'Market Offered' };
  if (l.marketChecked || l.marketLookupTs != null) return { code: 'market_checked', label: 'Market Checked' };
  return { code: 'generated', label: 'Generated' };
}

export function getAllShadowLogs(): ShadowLegLog[] {
  try {
    const raw = JSON.parse(localStorage.getItem('shadow_logs') || '[]') as ShadowLegLog[];
    if (!Array.isArray(raw)) return [];
    return raw.map(sanitizeShadowLog);
  } catch {
    return [];
  }
}

export function saveShadowLogs(logs: ShadowLegLog[]): void {
  const cleaned = logs.slice(-5000).map(sanitizeShadowLog);
  try {
    localStorage.setItem('shadow_logs', JSON.stringify(cleaned));
  } catch {
    // Fallback if browser storage quota is exceeded
    try {
      localStorage.setItem('shadow_logs', JSON.stringify(cleaned.slice(-2000)));
    } catch {
      // ignore
    }
  }
}

export function recordShadowLogs(newLogs: ShadowLegLog[]): void {
  const existing = getAllShadowLogs();
  const map = new Map<string, ShadowLegLog>();
  existing.forEach((l) => map.set(l.id, l));
  newLogs.forEach((raw) => {
    const l = sanitizeShadowLog(raw);
    const prev = map.get(l.id);
    if (!prev) {
      map.set(l.id, l);
    } else {
      const nextOdds = l.odds != null && prev.odds == null ? l.odds : prev.odds;
      const nextPriceAtBuild =
        cleanPrice(prev.priceAtBuild) ?? cleanPrice(l.priceAtBuild) ?? cleanPrice(nextOdds);
      const nextBookmaker = prev.bookmaker || l.bookmaker;
      const nextBookmakerKey = prev.bookmakerKey || l.bookmakerKey;
      const nextModelProb = cleanProb(prev.modelProb) ?? cleanProb(l.modelProb);
      const nextOffered =
        l.offered === true || prev.offered === true
          ? true
          : l.offered === false || prev.offered === false
            ? false
            : undefined;
      map.set(
        l.id,
        sanitizeShadowLog({
          ...prev,
          odds: nextOdds,
          offered: nextOffered,
          priceAtBuild: nextPriceAtBuild,
          bookmaker: nextBookmaker,
          bookmakerKey: nextBookmakerKey,
          modelProb: nextModelProb,
          selectionTs: prev.selectionTs ?? prev.createdAt ?? l.selectionTs ?? l.createdAt,
          schemaVersion: nextModelProb != null ? 2 : prev.schemaVersion ?? l.schemaVersion,
        })
      );
    }
  });
  saveShadowLogs(Array.from(map.values()));
}

export function updateShadowLogOdds(
  eid: string,
  pid: string,
  stat: StatKey,
  line: number,
  odds: number | null,
  bookmaker?: string,
  offered?: boolean,
  meta?: {
    bookmakerKey?: string | null;
    buildMarketLine?: number | null;
    pricingSource?: 'bookmaker_exact' | 'bookmaker_half_lower' | 'manual' | null;
    lookupTs?: number;
    lookupFailed?: boolean;
  }
): void {
  if (!eid) return;
  const safeOdds = cleanPrice(odds);
  if (safeOdds == null && offered === undefined && !meta?.lookupFailed && meta?.lookupTs == null) return;
  const id = `${eid}|${pid}|${stat}|${line}`;
  const logs = getAllShadowLogs();
  const lookupTs = meta?.lookupTs ?? Date.now();
  let changed = false;

  logs.forEach((l, idx) => {
    if (l.id !== id) return;
    const copy: ShadowLegLog = { ...l };
    copy.marketChecked = true;
    copy.marketLookupTs = copy.marketLookupTs ?? lookupTs;

    if (meta?.lookupFailed) {
      if (copy.priceAtBuild == null && copy.odds == null) {
        copy.oddsStatus = 'lookup_failed';
      }
      logs[idx] = sanitizeShadowLog(copy);
      changed = true;
      return;
    }

    if (safeOdds != null && copy.odds !== safeOdds) {
      copy.odds = safeOdds;
      changed = true;
    }
    if (safeOdds != null && cleanPrice(copy.priceAtBuild) == null) {
      copy.priceAtBuild = safeOdds;
      copy.implied = 1 / safeOdds;
      copy.oddsStatus = 'offered_priced';
      if (meta?.buildMarketLine != null) copy.buildMarketLine = meta.buildMarketLine;
      if (meta?.pricingSource) copy.pricingSource = meta.pricingSource;
      changed = true;
    }
    if (bookmaker && !copy.bookmaker) {
      copy.bookmaker = bookmaker;
      changed = true;
    }
    if (meta?.bookmakerKey && !copy.bookmakerKey) {
      copy.bookmakerKey = meta.bookmakerKey;
      changed = true;
    }
    if (offered === true && copy.offered !== true) {
      copy.offered = true;
      if (safeOdds == null && cleanPrice(copy.priceAtBuild) == null) {
        copy.oddsStatus = 'offered_unpriced';
      }
      changed = true;
    } else if (offered === false && copy.offered !== true) {
      if (copy.offered !== false) changed = true;
      copy.offered = false;
      if (cleanPrice(copy.priceAtBuild) == null && cleanPrice(copy.odds) == null) {
        copy.oddsStatus = 'not_offered';
      }
    }
    logs[idx] = sanitizeShadowLog(copy);
  });

  if (changed) {
    saveShadowLogs(logs);
  }
}

export function markShadowEventLookupFailed(eid: string, lookupTs = Date.now()): void {
  if (!eid) return;
  const logs = getAllShadowLogs();
  let changed = false;
  logs.forEach((l, idx) => {
    if (l.eid !== eid) return;
    if (cleanPrice(l.priceAtBuild) == null && cleanPrice(l.odds) == null) {
      logs[idx] = sanitizeShadowLog({
        ...l,
        marketChecked: true,
        marketLookupTs: l.marketLookupTs ?? lookupTs,
        oddsStatus: 'lookup_failed',
      });
      changed = true;
    }
  });
  if (changed) {
    saveShadowLogs(logs);
  }
}

export function recordShadowBuildOutcome(
  evaluations: CandidateEvaluation[],
  multis: MultiSlip[],
  buildTs = Date.now()
): void {
  if (!evaluations.length) return;
  const logs = getAllShadowLogs();
  const byId = new Map<string, ShadowLegLog>();
  logs.forEach((l) => byId.set(l.id, l));

  const multiLegToId = new Map<string, string>();
  multis.forEach((m, i) => {
    const mid = m.suggestedMultiId || `sm_${buildTs}_${i + 1}`;
    m.legs.forEach((leg) => {
      if (!leg.eid) return;
      multiLegToId.set(`${leg.eid}|${leg.pid}|${leg.stat}|${leg.sel}`, mid);
    });
  });

  let changed = false;
  evaluations.forEach((ev) => {
    const c = ev.cand;
    if (!c.eid) return;
    const id = `${c.eid}|${c.pid}|${c.stat}|${c.sel}`;
    const existing = byId.get(id);
    if (!existing) return;

    const multiId = multiLegToId.get(id) ?? null;
    const includedInMultiNow = Boolean(multiId);
    const existingPlaced = isShadowLegPlaced(existing);

    const wasUnpriced =
      existing.eligible === false && isUnpricedExclusionReason(existing.exclusionReason);
    const canReevaluateUnpriced = wasUnpriced && ev.exclusionCode !== 'unpriced';
    const hasLockedEligibility = typeof existing.eligible === 'boolean' && !canReevaluateUnpriced;

    const existingSuggestedMultiId =
      typeof existing.suggestedMultiId === 'string' && existing.suggestedMultiId.trim()
        ? existing.suggestedMultiId
        : null;
    const nextSuggestedMultiId = existingSuggestedMultiId || (existingPlaced ? null : multiId);
    const nextIncludedInMulti = nextSuggestedMultiId
      ? true
      : existingPlaced
        ? false
        : Boolean(existing.includedInMulti || includedInMultiNow);

    const evaluatedOriginalEligible =
      ev.exclusionCode === 'already_bet' && typeof ev.originalEligible === 'boolean'
        ? ev.originalEligible
        : ev.eligible;
    const evaluatedOriginalReason =
      ev.exclusionCode === 'already_bet'
        ? ev.originalExclusionReason ?? null
        : ev.eligible
          ? nextIncludedInMulti || existingPlaced
            ? null
            : 'Not selected in generated multi combinations'
          : ev.exclusionReason || 'Excluded by filter';

    const nextEligible = hasLockedEligibility ? existing.eligible : evaluatedOriginalEligible;
    let nextExclusionReason = hasLockedEligibility
      ? existing.exclusionReason ?? null
      : evaluatedOriginalReason;
    let nextMultiNonSelectionReason = existing.multiNonSelectionReason ?? null;

    if (
      nextEligible === true &&
      isMultiNonSelectionReason(nextExclusionReason) &&
      (nextIncludedInMulti || existingPlaced)
    ) {
      nextMultiNonSelectionReason = nextMultiNonSelectionReason ?? nextExclusionReason;
      nextExclusionReason = null;
    }

    const isAlreadyBet =
      existing.alreadyBet === true ||
      ev.alreadyBet === true ||
      ev.exclusionCode === 'already_bet';
    const nextPlacementReason =
      existing.placementExclusionReason ??
      ev.placementExclusionReason ??
      (ev.exclusionCode === 'already_bet' ? ev.exclusionReason ?? null : null);

    const candPrice = cleanPrice(c.odds);
    const nextOdds = cleanPrice(existing.odds) ?? candPrice;
    const nextPriceAtBuild =
      cleanPrice(existing.priceAtBuild) ?? (canReevaluateUnpriced ? candPrice : null);
    const nextOffered =
      nextPriceAtBuild != null || nextOdds != null ? true : existing.offered;

    const next: ShadowLegLog = sanitizeShadowLog({
      ...existing,
      odds: nextOdds,
      priceAtBuild: nextPriceAtBuild,
      offered: nextOffered,
      bookmaker: existing.bookmaker || c.bookmakerTitle || undefined,
      bookmakerKey: existing.bookmakerKey || c.bookmakerKey || null,
      buildMarketLine: existing.buildMarketLine ?? (nextPriceAtBuild != null ? c.sel : null),
      oddsStatus:
        nextPriceAtBuild != null
          ? 'offered_priced'
          : existing.oddsStatus,
      eligible: nextEligible,
      exclusionReason: nextExclusionReason,
      ...(nextMultiNonSelectionReason ? { multiNonSelectionReason: nextMultiNonSelectionReason } : {}),
      ...(isAlreadyBet ? { alreadyBet: true } : {}),
      ...(nextPlacementReason ? { placementExclusionReason: nextPlacementReason } : {}),
      includedInMulti: nextIncludedInMulti,
      suggestedMultiId: nextSuggestedMultiId,
      placed: existingPlaced ? true : existing.placed ?? null,
      placedBetId: existing.placedBetId ?? null,
    });
    byId.set(id, next);
    changed = true;
  });

  if (changed) {
    saveShadowLogs(Array.from(byId.values()));
  }
}

export function recordShadowBetPlaced(
  bet: SavedBet,
  fallbackEid?: string,
  meta?: {
    bookmakerByLegId?: Record<string, { bookmaker?: string; bookmakerKey?: string | null }>;
  }
): void {
  if (!bet || bet.del || !bet.legs?.length) return;
  const logs = getAllShadowLogs();
  const byId = new Map<string, ShadowLegLog>();
  logs.forEach((l) => byId.set(l.id, l));
  const nowTs = Date.now();
  let changed = false;

  bet.legs.forEach((leg) => {
    const legEid = leg.eid || bet.eid || fallbackEid;
    if (!legEid || !leg.pid || !leg.stat) return;
    const cleanLine = Number(leg.line);
    if (!Number.isFinite(cleanLine) || cleanLine < 0) return;

    const id = `${legEid}|${leg.pid}|${leg.stat}|${cleanLine}`;
    const existing = byId.get(id);
    const bkInfo = meta?.bookmakerByLegId?.[id];

    if (!existing) {
      const legPrice = cleanPrice(leg.odds);
      const startStr = leg.start || bet.start || '';
      const startMs = startStr ? Date.parse(startStr) : NaN;
      const hoursToTip =
        Number.isFinite(startMs) && startMs > 0
          ? Math.max(0, (startMs - nowTs) / 3600000)
          : 0;
      const isLegSettled =
        leg.res === true || leg.res === false || leg.res === 'void' || bet.status !== 'pending';
      byId.set(
        id,
        sanitizeShadowLog({
          id,
          pid: leg.pid,
          name: leg.name || '',
          team: '',
          stat: leg.stat,
          line: cleanLine,
          odds: legPrice,
          ...(legPrice != null ? { priceAtBuild: legPrice } : {}),
          ...(bkInfo?.bookmaker ? { bookmaker: bkInfo.bookmaker } : {}),
          ...(bkInfo?.bookmakerKey ? { bookmakerKey: bkInfo.bookmakerKey } : {}),
          streak:
            typeof leg.k === 'number' && Number.isFinite(leg.k)
              ? Math.max(0, Math.round(leg.k))
              : 0,
          last5: [],
          last10: [],
          withoutValues: [],
          avgMin5:
            typeof leg.avgMin === 'number' && Number.isFinite(leg.avgMin)
              ? leg.avgMin
              : 0,
          b2b: false,
          outPlayers: [],
          hoursToTip,
          avgDivLine: 0,
          game: leg.game || bet.game || '',
          eid: legEid,
          start: startStr,
          res: leg.res ?? null,
          act: typeof leg.act === 'number' && Number.isFinite(leg.act) ? leg.act : null,
          settled: isLegSettled,
          createdAt: nowTs,
          selectionTs: nowTs,
          marketChecked: legPrice != null,
          oddsStatus: legPrice != null ? 'offered_priced' : 'not_checked',
          eligible: null,
          includedInMulti: false,
          placed: true,
          placedBetId: bet.id,
          schemaVersion: 1,
        })
      );
      changed = true;
      return;
    }

    const nextPriceAtBuild =
      cleanPrice(existing.priceAtBuild) ?? cleanPrice(leg.odds) ?? cleanPrice(existing.odds);
    const hasSuggestedMulti = Boolean(
      typeof existing.suggestedMultiId === 'string' && existing.suggestedMultiId.trim()
    );
    const clearMultiNonSelection =
      existing.eligible === true && isMultiNonSelectionReason(existing.exclusionReason);
    const nextMultiNonSelectionReason = clearMultiNonSelection
      ? existing.multiNonSelectionReason ?? existing.exclusionReason ?? null
      : existing.multiNonSelectionReason ?? null;

    const next = sanitizeShadowLog({
      ...existing,
      placed: true,
      placedBetId: existing.placedBetId ?? bet.id,
      includedInMulti: hasSuggestedMulti ? true : false,
      eligible: typeof existing.eligible === 'boolean' ? existing.eligible : existing.eligible ?? null,
      exclusionReason: clearMultiNonSelection ? null : existing.exclusionReason ?? null,
      ...(nextMultiNonSelectionReason ? { multiNonSelectionReason: nextMultiNonSelectionReason } : {}),
      priceAtBuild: nextPriceAtBuild,
      odds: cleanPrice(existing.odds) ?? cleanPrice(leg.odds),
      offered: nextPriceAtBuild != null ? true : existing.offered,
      bookmaker: existing.bookmaker || bkInfo?.bookmaker || undefined,
      bookmakerKey: existing.bookmakerKey || bkInfo?.bookmakerKey || null,
    });

    if (JSON.stringify(next) !== JSON.stringify(existing)) {
      byId.set(id, next);
      changed = true;
    }
  });

  if (changed) {
    saveShadowLogs(Array.from(byId.values()));
  }
}

export interface ClosingSnapshotInputLine {
  pid?: string;
  normPlayer?: string;
  stat: StatKey;
  line: number;
  rawPoint?: number;
  lineMatchType?: 'exact' | 'half_lower';
  closingPrice: number;
  bookmaker?: string;
  bkKey?: string;
}

export function applyShadowClosingPrices(
  eid: string,
  prices: ClosingSnapshotInputLine[],
  capturedStats?: StatKey[],
  capturedAt?: number
): void {
  if (!eid || (!prices.length && !capturedStats?.length)) return;
  const logs = getAllShadowLogs();
  let changed = false;
  const normalize = (s: string) =>
    String(s || '')
      .toLowerCase()
      .normalize('NFD')
      .replace(/-/g, ' ')
      .replace(/[^a-z ]/g, '')
      .replace(/\s+/g, ' ')
      .replace(/ (jr|sr|ii|iii|iv)$/, '')
      .trim();

  const capturedSet = new Set<StatKey>(capturedStats || []);

  logs.forEach((l, idx) => {
    if (l.eid !== eid) return;
    // Never overwrite an already captured valid closing price
    if (
      cleanPrice(l.closingPrice) != null &&
      l.closingCapturedAt != null &&
      l.closingMatchType !== 'bookmaker_mismatch'
    ) {
      return;
    }

    const normLogName = normalize(l.name);

    const playerStatMatches = prices.filter((p) => {
      if (!(p.closingPrice > 0)) return false;
      if (p.stat !== l.stat) return false;
      const playerOk =
        (p.pid && p.pid === l.pid) || (p.normPlayer && p.normPlayer === normLogName);
      if (!playerOk) return false;
      if (l.buildMarketLine != null && p.rawPoint != null) {
        return Math.abs(p.rawPoint - l.buildMarketLine) < 1e-4;
      }
      return p.line === l.line;
    });

    if (!playerStatMatches.length) {
      if (capturedSet.has(l.stat)) {
        const next: ShadowLegLog = { ...l };
        let touched = false;
        if (next.offered === undefined && cleanPrice(next.priceAtBuild) == null && cleanPrice(next.odds) == null) {
          next.offered = false;
          next.oddsStatus = 'not_offered';
          touched = true;
        }
        if ((!next.closingMatchType || next.closingMatchType === 'snapshot_missing') && next.closingPrice == null) {
          next.closingMatchType = 'unavailable';
          next.closingStatusReason = 'Closing snapshot captured; player/line not offered';
          touched = true;
        }
        if (touched) {
          logs[idx] = sanitizeShadowLog(next);
          changed = true;
        }
      }
      return;
    }

    const hasExplicitLogBook = Boolean(l.bookmaker || l.bookmakerKey);
    let chosen: ClosingSnapshotInputLine | undefined;
    let matchType: ShadowClosingMatchType = 'unavailable';

    if (hasExplicitLogBook) {
      chosen = playerStatMatches.find((p) =>
        bookmakersMatch(l.bookmaker, l.bookmakerKey, p.bookmaker, p.bkKey)
      );
      if (!chosen) {
        const mismatchReason = `Bookmaker '${l.bookmaker || l.bookmakerKey}' had no closing quote for this market/line (other bookmakers not substituted)`;
        // Strictly do not substitute a different bookmaker silently
        if (
          l.closingMatchType !== 'bookmaker_mismatch' ||
          l.closingPrice != null ||
          l.closingStatusReason !== mismatchReason
        ) {
          logs[idx] = sanitizeShadowLog({
            ...l,
            closingPrice: null,
            closingImplied: null,
            clv: null,
            clvProbDiff: null,
            closingMatchType: 'bookmaker_mismatch',
            closingStatusReason: mismatchReason,
            closingBookmaker: null,
          });
          changed = true;
        }
        return;
      }
      const isHalfLower =
        chosen.lineMatchType === 'half_lower' ||
        (chosen.rawPoint != null && Math.abs(chosen.rawPoint - (l.line - 0.5)) < 1e-4);
      matchType = isHalfLower ? 'half_lower_same_book' : 'exact_same_book';
    } else {
      // Unpriced selection with no recorded bookmaker yet: prefer Sportsbet or first available and record closingBookmaker clearly; CLV stays null (no build price).
      chosen =
        playerStatMatches.find((p) => /sportsbet/i.test(p.bkKey || '') || /sportsbet/i.test(p.bookmaker || '')) ||
        playerStatMatches[0];
      const isHalfLower =
        chosen.lineMatchType === 'half_lower' ||
        (chosen.rawPoint != null && Math.abs(chosen.rawPoint - (l.line - 0.5)) < 1e-4);
      matchType = isHalfLower ? 'half_lower_same_book' : 'exact_same_book';
    }

    if (!chosen || !(chosen.closingPrice > 0)) return;

    const next: ShadowLegLog = {
      ...l,
      offered: true,
      closingPrice: chosen.closingPrice,
      closingImplied: 1 / chosen.closingPrice,
      closingCapturedAt: l.closingCapturedAt ?? capturedAt ?? Date.now(),
      closingBookmaker: chosen.bookmaker || chosen.bkKey || l.bookmaker || null,
      closingMarketLine: chosen.rawPoint ?? chosen.line,
      closingMatchType: matchType,
      closingStatusReason: null,
    };

    logs[idx] = sanitizeShadowLog(next);
    changed = true;
  });

  if (changed) {
    saveShadowLogs(logs);
  }
}

export function markShadowClosingSnapshotsMissing(missingByEid: Record<string, string>): boolean {
  const eids = Object.keys(missingByEid || {});
  if (!eids.length) return false;
  const logs = getAllShadowLogs();
  let changed = false;
  logs.forEach((l, idx) => {
    const reason = missingByEid[l.eid];
    if (!reason) return;
    if (cleanPrice(l.closingPrice) != null) return;
    if (l.closingMatchType && l.closingMatchType !== 'snapshot_missing') return;
    if (l.closingMatchType === 'snapshot_missing' && l.closingStatusReason === reason) return;
    logs[idx] = sanitizeShadowLog({
      ...l,
      closingMatchType: 'snapshot_missing',
      closingStatusReason: l.closingStatusReason || reason,
    });
    changed = true;
  });
  if (changed) {
    saveShadowLogs(logs);
  }
  return changed;
}

export function settleShadowLogs(eid: string, bx: BoxScoreResult): number {
  if (!eid || !hasConfirmedBoxscoreStats(bx)) return 0;
  const logs = getAllShadowLogs();
  let settledCount = 0;
  let changed = false;
  const now = Date.now();

  logs.forEach((l, idx) => {
    // Match strictly by ESPN event id (never by game name text)
    if (l.eid !== eid) return;
    const alreadyConfirmed =
      l.settled && l.statsConfirmed && l.res != null && (l.res !== false || Boolean(l.missReason));
    if (alreadyConfirmed) return;

    const wasPending = !l.settled || l.res == null;
    const a = bx.m[l.pid];
    const next: ShadowLegLog = { ...l };

    if (!a || a.dnp) {
      next.res = 'void';
      next.act = null;
    } else {
      const actual = a[l.stat];
      if (typeof actual !== 'number' || !Number.isFinite(actual)) {
        // Required player stat missing/unconfirmed -> keep pending
        return;
      }
      next.act = actual;
      const hit = actual >= l.line;
      next.res = hit;
      if (!hit) {
        const rev = buildLegMissReview(actual, l.line, a, bx, l.avgMin5);
        next.missReason = rev.missReason;
        next.actMin = rev.actMin;
        next.fouls = rev.fouls;
        next.gameMargin = rev.gameMargin;
      } else {
        next.missReason = undefined;
        next.actMin = a.MIN;
        next.fouls = a.PF;
        next.gameMargin = bx.margin;
      }
    }

    next.settled = true;
    next.statsConfirmed = true;
    next.settledAt = l.settledAt ?? now;
    if (cleanPrice(next.closingPrice) == null && !next.closingMatchType) {
      next.closingMatchType = 'snapshot_missing';
      next.closingStatusReason =
        next.closingStatusReason || 'Game settled before a pre-tip closing snapshot was captured';
    }
    // Sanitize recomputes CLV only; never touches/fabricates pre-match edge
    logs[idx] = sanitizeShadowLog(next);
    changed = true;
    if (wasPending) settledCount++;
  });

  if (changed) {
    saveShadowLogs(logs);
  }
  return settledCount;
}

export function getOverduePendingShadowEids(minAgeHours = 4, nowMs = Date.now()): string[] {
  const cutoffMs = minAgeHours * 3600 * 1000;
  const eids = new Set<string>();
  for (const l of getAllShadowLogs()) {
    if (l.settled && l.res != null) continue;
    if (!l.eid || !/^\d{1,20}$/.test(l.eid)) continue;
    const startMs = l.start ? Date.parse(l.start) : NaN;
    const refMs = Number.isFinite(startMs) ? startMs : l.createdAt;
    if (Number.isFinite(refMs) && nowMs - refMs >= cutoffMs) {
      eids.add(l.eid);
    }
  }
  return Array.from(eids);
}

export function mergeShadowLogsFromServer(serverLogs: ShadowLegLog[]): boolean {
  if (!serverLogs.length) return false;
  const local = getAllShadowLogs();
  const byId = new Map<string, ShadowLegLog>();
  local.forEach((l) => byId.set(l.id, l));
  let changed = false;

  for (const raw of serverLogs) {
    if (!raw?.id) continue;
    const s = sanitizeShadowLog(raw);
    const prev = byId.get(s.id);
    if (!prev) continue;

    const prevValidClose =
      cleanPrice(prev.closingPrice) != null && prev.closingMatchType !== 'bookmaker_mismatch';
    const serverValidClose =
      cleanPrice(s.closingPrice) != null && s.closingMatchType !== 'bookmaker_mismatch';
    const nextClosing = prevValidClose
      ? cleanPrice(prev.closingPrice)
      : serverValidClose
        ? cleanPrice(s.closingPrice)
        : cleanPrice(s.closingPrice) ?? cleanPrice(prev.closingPrice);
    const nextPriceAtBuild = cleanPrice(prev.priceAtBuild) ?? cleanPrice(s.priceAtBuild);
    const nextOdds = cleanPrice(prev.odds) ?? cleanPrice(s.odds);
    const nextModelProb = cleanProb(prev.modelProb) ?? cleanProb(s.modelProb);
    const nextOffered =
      prev.offered === true || s.offered === true
        ? true
        : s.offered === false
          ? prev.offered ?? false
          : prev.offered;

    const prevUnpriced =
      prev.eligible === false && isUnpricedExclusionReason(prev.exclusionReason);
    const serverValidEval =
      typeof s.eligible === 'boolean' &&
      !(s.eligible === false && isUnpricedExclusionReason(s.exclusionReason)) &&
      !(s.eligible === false && isAlreadyBetExclusionReason(s.exclusionReason));
    const canAdoptServerEval =
      prevUnpriced ? serverValidEval : typeof prev.eligible !== 'boolean' && typeof s.eligible === 'boolean' && !(s.eligible === false && isAlreadyBetExclusionReason(s.exclusionReason));

    const nextEligible = canAdoptServerEval
      ? s.eligible
      : typeof prev.eligible === 'boolean'
        ? prev.eligible
        : prev.eligible ?? s.eligible;
    let nextExclusionReason: string | null = canAdoptServerEval
      ? s.exclusionReason ?? null
      : typeof prev.eligible === 'boolean'
        ? prev.exclusionReason ?? null
        : prev.exclusionReason ?? s.exclusionReason ?? null;

    const nextPlaced = isShadowLegPlaced(prev) || isShadowLegPlaced(s);
    const nextPlacedBetId = prev.placedBetId ?? s.placedBetId ?? null;
    const nextSuggestedMultiId =
      (typeof prev.suggestedMultiId === 'string' && prev.suggestedMultiId.trim()
        ? prev.suggestedMultiId
        : null) ||
      (typeof s.suggestedMultiId === 'string' && s.suggestedMultiId.trim()
        ? s.suggestedMultiId
        : null);
    const nextIncludedInMulti = nextSuggestedMultiId
      ? true
      : nextPlaced
        ? false
        : prev.includedInMulti ?? s.includedInMulti ?? null;

    let nextMultiNonSelectionReason =
      prev.multiNonSelectionReason ?? s.multiNonSelectionReason ?? null;
    if (
      nextEligible === true &&
      isMultiNonSelectionReason(nextExclusionReason) &&
      (nextPlaced || nextIncludedInMulti)
    ) {
      nextMultiNonSelectionReason = nextMultiNonSelectionReason ?? nextExclusionReason;
      nextExclusionReason = null;
    }

    const nextAlreadyBet =
      prev.alreadyBet === true ||
      s.alreadyBet === true ||
      (s.eligible === false && isAlreadyBetExclusionReason(s.exclusionReason));
    const nextPlacementExclusionReason =
      prev.placementExclusionReason ??
      s.placementExclusionReason ??
      (s.eligible === false && isAlreadyBetExclusionReason(s.exclusionReason)
        ? s.exclusionReason
        : null);

    const merged: ShadowLegLog = sanitizeShadowLog({
      ...prev,
      odds: nextOdds,
      priceAtBuild: nextPriceAtBuild,
      closingPrice: nextClosing,
      offered: nextOffered,
      bookmaker: prev.bookmaker || s.bookmaker,
      bookmakerKey: prev.bookmakerKey || s.bookmakerKey,
      buildMarketLine: prev.buildMarketLine ?? s.buildMarketLine,
      modelProb: nextModelProb,
      closingCapturedAt: prevValidClose
        ? prev.closingCapturedAt
        : s.closingCapturedAt ?? prev.closingCapturedAt,
      closingBookmaker: prevValidClose
        ? prev.closingBookmaker
        : s.closingBookmaker ?? prev.closingBookmaker,
      closingMarketLine: prevValidClose
        ? prev.closingMarketLine
        : s.closingMarketLine ?? prev.closingMarketLine,
      closingMatchType: prevValidClose
        ? prev.closingMatchType
        : s.closingMatchType ?? prev.closingMatchType,
      closingStatusReason: prevValidClose
        ? prev.closingStatusReason
        : s.closingStatusReason ?? prev.closingStatusReason,
      res: s.settled && s.res != null ? s.res : prev.res,
      act: s.settled && s.act !== undefined ? s.act : prev.act,
      settled: Boolean(prev.settled || s.settled),
      statsConfirmed: Boolean(prev.statsConfirmed || s.statsConfirmed),
      settledAt: prev.settledAt ?? s.settledAt,
      missReason: s.missReason ?? prev.missReason,
      actMin: s.actMin ?? prev.actMin,
      fouls: s.fouls ?? prev.fouls,
      gameMargin: s.gameMargin ?? prev.gameMargin,
      marketChecked: Boolean(prev.marketChecked || s.marketChecked),
      marketLookupTs: prev.marketLookupTs ?? s.marketLookupTs,
      eligible: nextEligible,
      exclusionReason: nextExclusionReason,
      ...(nextMultiNonSelectionReason ? { multiNonSelectionReason: nextMultiNonSelectionReason } : {}),
      ...(nextAlreadyBet ? { alreadyBet: true } : {}),
      ...(nextPlacementExclusionReason ? { placementExclusionReason: nextPlacementExclusionReason } : {}),
      includedInMulti: nextIncludedInMulti,
      suggestedMultiId: nextSuggestedMultiId,
      placed: nextPlaced ? true : prev.placed ?? s.placed,
      placedBetId: nextPlacedBetId,
      schemaVersion: nextModelProb != null ? 2 : prev.schemaVersion ?? s.schemaVersion,
    });

    if (JSON.stringify(merged) !== JSON.stringify(prev)) {
      byId.set(s.id, merged);
      changed = true;
    }
  }

  if (changed) {
    saveShadowLogs(Array.from(byId.values()));
  }
  return changed;
}

export function formatShadowLogsCsv(logsInput: ShadowLegLog[]): string {
  const logs = logsInput.map(sanitizeShadowLog);
  const q = (v: unknown) => {
    const raw = String(v == null ? '' : v);
    const neutralized =
      /^[=+\-@\t\r]/.test(raw) && !/^-\d+(\.\d+)?$/.test(raw) ? `'${raw}` : raw;
    return `"${neutralized.replace(/"/g, '""')}"`;
  };
  const fmtTs = (ts?: number | null) =>
    ts != null && Number.isFinite(ts) && ts > 0 ? new Date(ts).toISOString() : '';

  const rows: Array<Array<unknown>> = [
    [
      'Date',
      'Game',
      'Player',
      'Team',
      'Stat',
      'Line',
      'Offered',
      'Odds',
      'Price At Build',
      'Closing Price',
      'Bookmaker',
      'Implied Prob',
      'Edge',
      'CLV',
      'Streak',
      'Last 5',
      'Last 10',
      'Without Values',
      'Avg Min 5',
      'Actual Min',
      'Fouls',
      'Margin',
      'Miss Reason',
      'Spread',
      'B2B',
      'Opp Def %',
      'Out Players',
      'Hours to Tip',
      'Avg/Line',
      'Result',
      'Actual',
      'Settled',
      'Selection ID',
      'Model Prob',
      'Lifecycle Stage',
      'Eligible',
      'Exclusion Reason',
      'Included in Multi',
      'Suggested Multi ID',
      'Actual Bet Placed',
      'Actual Bet ID',
      'CLV Implied Diff',
      'Closing Status',
      'Closing Bookmaker',
      'Selection Timestamp',
      'Market Lookup Timestamp',
      'Closing Captured At',
      'Settled At',
      'Schema Version',
      'Already Bet Excluded',
      'Placement Exclusion Reason',
      'Multi Non-Selection Reason',
    ],
  ];
  logs.forEach((l) => {
    const oddsVal = cleanPrice(l.odds);
    const buildVal = cleanPrice(l.priceAtBuild);
    const closingVal = cleanPrice(l.closingPrice);
    const imp = l.implied;
    const edge = l.edge;
    const clv = l.clv;
    const stage = getShadowLifecycleStage(l);
    const inMulti = isShadowLegIncludedInMulti(l);
    const placed = isShadowLegPlaced(l);
    const alreadyBetExcluded = isShadowLegAlreadyBetExcluded(l);
    const effectiveExclusionReason = getShadowEffectiveExclusionReason(l);
    const historicalMultiNonSel =
      l.multiNonSelectionReason ||
      (l.eligible === true &&
      (placed || inMulti) &&
      isMultiNonSelectionReason(l.exclusionReason)
        ? l.exclusionReason
        : '');
    rows.push([
      l.start ? l.start.slice(0, 10) : '',
      l.game,
      l.name,
      l.team,
      l.stat,
      l.line,
      isShadowLegOffered(l) ? 'Yes' : l.offered === false ? 'No' : '',
      oddsVal ?? '',
      buildVal ?? '',
      closingVal ?? '',
      l.bookmaker ?? '',
      imp != null ? imp.toFixed(4) : '',
      edge != null ? edge.toFixed(4) : '',
      clv != null ? clv.toFixed(4) : '',
      l.streak,
      l.last5.join(';'),
      l.last10.join(';'),
      l.withoutValues.join(';'),
      l.avgMin5.toFixed(1),
      l.actMin ?? '',
      l.fouls ?? '',
      l.gameMargin ?? '',
      l.missReason ?? '',
      l.spread ?? '',
      l.b2b ? 'Yes' : 'No',
      l.oppDef != null ? l.oppDef.toFixed(2) : '',
      l.outPlayers.join(';'),
      l.hoursToTip.toFixed(1),
      l.avgDivLine.toFixed(2),
      l.res === true ? 'Hit' : l.res === false ? 'Miss' : l.res === 'void' ? 'Void' : 'Pending',
      l.act ?? '',
      l.settled ? 'Yes' : 'No',
      l.id,
      l.modelProb != null ? l.modelProb.toFixed(4) : '',
      stage.label,
      l.eligible === true ? 'Yes' : l.eligible === false ? 'No' : '',
      effectiveExclusionReason ?? '',
      inMulti ? 'Yes' : l.includedInMulti === false || placed || typeof l.eligible === 'boolean' ? 'No' : '',
      inMulti ? l.suggestedMultiId ?? '' : '',
      placed ? 'Yes' : 'No',
      l.placedBetId ?? '',
      l.clvProbDiff != null ? l.clvProbDiff.toFixed(4) : '',
      l.closingMatchType && l.closingStatusReason
        ? `${l.closingMatchType}: ${l.closingStatusReason}`
        : l.closingMatchType || l.closingStatusReason || '',
      l.closingBookmaker ?? '',
      fmtTs(l.selectionTs ?? l.createdAt),
      fmtTs(l.marketLookupTs),
      fmtTs(l.closingCapturedAt),
      fmtTs(l.settledAt),
      l.schemaVersion ?? 1,
      alreadyBetExcluded ? 'Yes' : 'No',
      l.placementExclusionReason ?? '',
      historicalMultiNonSel ?? '',
    ]);
  });
  return rows.map((r) => r.map(q).join(',')).join('\n');
}

export function exportShadowLogCsv(): string {
  return formatShadowLogsCsv(getAllShadowLogs());
}

export function downloadShadowLogCsv(): void {
  const csv = exportShadowLogCsv();
  const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `shadow-log-${new Date().toISOString().slice(0, 10)}.csv`;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}
