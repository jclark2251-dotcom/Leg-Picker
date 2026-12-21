import type {
  Bookmaker,
  OddsSnapshotCapture,
  OddsSnapshotLine,
  ShadowLegLog,
  StatKey,
} from '../src/types';
import { ALLOWED_ODDS_MARKETS, type AllowedOddsMarket } from './odds';

export const CLOSING_WINDOW_MS = 20 * 60 * 1000;
export const DEFAULT_DAILY_ODDS_BUDGET = 30;
export const MAX_SHADOW_LOGS_STORED = 5000;
export const VALID_EID_RE = /^[a-zA-Z0-9_\-]{1,40}$/;

export const MARKET_TO_STAT: Record<string, StatKey> = {
  player_points_alternate: 'PTS',
  player_points: 'PTS',
  player_assists_alternate: 'AST',
  player_assists: 'AST',
  player_rebounds_alternate: 'REB',
  player_rebounds: 'REB',
  player_threes_alternate: '3PM',
  player_threes: '3PM',
  player_blocks_alternate: 'BLK',
  player_blocks: 'BLK',
  player_steals_alternate: 'STL',
  player_steals: 'STL',
};

export const STAT_TO_MARKET: Record<StatKey, AllowedOddsMarket> = {
  PTS: 'player_points_alternate',
  AST: 'player_assists_alternate',
  REB: 'player_rebounds_alternate',
  '3PM': 'player_threes_alternate',
  BLK: 'player_blocks_alternate',
  STL: 'player_steals_alternate',
};

const ALLOWED_STAT_KEYS = new Set<StatKey>(['PTS', 'AST', 'REB', '3PM', 'BLK', 'STL']);
const ALLOWED_MISS_REASONS = new Set<NonNullable<ShadowLegLog['missReason']>>([
  'low_minutes',
  'blowout',
  'foul_trouble',
  'close_miss',
  'just_missed',
]);
const ALLOWED_MARKETS_SET = new Set<string>(ALLOWED_ODDS_MARKETS);
const ALT_CLOSING_MARKETS: AllowedOddsMarket[] = Object.values(STAT_TO_MARKET);

function dedupeMarketsByStatFamily(markets: AllowedOddsMarket[]): AllowedOddsMarket[] {
  const bestByStat = new Map<StatKey, AllowedOddsMarket>();
  const order: Array<{ stat?: StatKey; market: AllowedOddsMarket }> = [];
  for (const m of markets) {
    const stat = MARKET_TO_STAT[m];
    if (!stat) {
      if (!order.some((e) => e.market === m)) {
        order.push({ market: m });
      }
      continue;
    }
    const prev = bestByStat.get(stat);
    if (!prev) {
      bestByStat.set(stat, m);
      order.push({ stat, market: m });
    } else if (!prev.endsWith('_alternate') && m.endsWith('_alternate')) {
      bestByStat.set(stat, m);
    }
  }
  const seen = new Set<AllowedOddsMarket>();
  const out: AllowedOddsMarket[] = [];
  for (const entry of order) {
    const chosen = entry.stat ? bestByStat.get(entry.stat)! : entry.market;
    if (!seen.has(chosen)) {
      seen.add(chosen);
      out.push(chosen);
    }
  }
  return out;
}

function normalizeForCanonicalJson(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => (item === undefined ? null : normalizeForCanonicalJson(item)));
  }
  if (value !== null && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(record).sort()) {
      const v = record[key];
      if (v !== undefined) {
        sorted[key] = normalizeForCanonicalJson(v);
      }
    }
    return sorted;
  }
  return value;
}

function canonicalJson(value: unknown): string {
  return JSON.stringify(normalizeForCanonicalJson(value));
}

export function auDayWorker(d = new Date()): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Australia/Sydney' }).format(d);
}

export function cleanPrice(v: unknown): number | null {
  if (typeof v !== 'number' || !Number.isFinite(v) || v <= 0) return null;
  return v;
}

export function cleanProb(v: unknown): number | null {
  if (typeof v !== 'number' || !Number.isFinite(v) || v <= 0 || v >= 1) return null;
  return v;
}

function sanitizeNumArray(arr: unknown, maxLen: number): number[] {
  if (!Array.isArray(arr)) return [];
  return arr
    .slice(0, maxLen)
    .map((v) => Number(v))
    .filter((v) => Number.isFinite(v));
}

export function normalizePlayerNameWorker(s: string): string {
  return String(s || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/-/g, ' ')
    .replace(/[^a-z ]/g, '')
    .replace(/\s+/g, ' ')
    .replace(/ (jr|sr|ii|iii|iv)$/, '')
    .trim();
}

export function normalizeBookmakerIdWorker(s?: string | null): string {
  return String(s || '')
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '')
    .trim();
}

export function bookmakersMatchWorker(
  logBookTitle?: string | null,
  logBookKey?: string | null,
  snapBookTitle?: string | null,
  snapBookKey?: string | null
): boolean {
  const a1 = normalizeBookmakerIdWorker(logBookKey) || normalizeBookmakerIdWorker(logBookTitle);
  const a2 = normalizeBookmakerIdWorker(logBookTitle);
  const b1 = normalizeBookmakerIdWorker(snapBookKey) || normalizeBookmakerIdWorker(snapBookTitle);
  const b2 = normalizeBookmakerIdWorker(snapBookTitle);
  if (!a1 && !a2) return false;
  if (!b1 && !b2) return false;
  return (
    (Boolean(a1) && (a1 === b1 || a1 === b2)) ||
    (Boolean(a2) && (a2 === b1 || a2 === b2))
  );
}

export function priceBandOrderWorker(odds?: number | null): number {
  if (odds == null || !(odds > 0)) return 4; // unpriced
  if (odds < 1.2) return 3; // under_120
  if (odds < 1.4) return 0; // 120_139
  if (odds < 1.7) return 1; // 140_169
  return 2; // 170_plus
}

export function sanitizeShadowLogWorker(raw: ShadowLegLog, nowMs = Date.now()): ShadowLegLog {
  const odds = cleanPrice(raw.odds);
  const priceAtBuild = cleanPrice(raw.priceAtBuild) ?? undefined;
  const closingPrice = cleanPrice(raw.closingPrice) ?? undefined;
  const buildPrice = priceAtBuild ?? odds ?? null;
  const modelProb = cleanProb(raw.modelProb);

  let offered = typeof raw.offered === 'boolean' ? raw.offered : undefined;
  if (odds != null || priceAtBuild != null || closingPrice != null) {
    offered = true;
  }
  const stat: StatKey = ALLOWED_STAT_KEYS.has(raw.stat) ? raw.stat : 'PTS';
  const resVal: boolean | 'void' | null | undefined =
    raw.res === true || raw.res === false || raw.res === 'void' || raw.res === null
      ? raw.res
      : undefined;
  const missReason =
    raw.missReason && ALLOWED_MISS_REASONS.has(raw.missReason) ? raw.missReason : undefined;

  const implied = buildPrice != null && buildPrice > 1 ? 1 / buildPrice : null;
  const closingImplied =
    closingPrice != null && closingPrice > 1 ? 1 / closingPrice : null;

  let edge: number | null = null;
  let legacyLeakedEdgeCleared = Boolean(raw.legacyLeakedEdgeCleared);
  if (modelProb != null) {
    edge = implied != null ? Math.round((modelProb - implied) * 100000) / 100000 : null;
  } else if (typeof raw.edge === 'number' && Number.isFinite(raw.edge)) {
    legacyLeakedEdgeCleared = true;
  }

  let clv: number | null = null;
  let clvProbDiff: number | null = null;
  if (
    buildPrice != null &&
    buildPrice > 1 &&
    closingPrice != null &&
    closingPrice > 1 &&
    raw.closingMatchType !== 'bookmaker_mismatch'
  ) {
    clv = Math.round((buildPrice / closingPrice - 1) * 100000) / 100000;
    clvProbDiff =
      implied != null && closingImplied != null
        ? Math.round((closingImplied - implied) * 100000) / 100000
        : null;
  }

  const createdAt =
    Number.isFinite(Number(raw.createdAt)) && Number(raw.createdAt) > 0
      ? Math.min(nowMs + 86_400_000, Number(raw.createdAt))
      : nowMs;

  return {
    id: String(raw.id || '').slice(0, 120),
    pid: String(raw.pid || '').slice(0, 40),
    name: String(raw.name || '').slice(0, 80),
    team: String(raw.team || '').slice(0, 16),
    stat,
    line: Number.isFinite(Number(raw.line)) ? Math.max(0, Number(raw.line)) : 0,
    odds,
    offered,
    priceAtBuild,
    closingPrice,
    bookmaker: typeof raw.bookmaker === 'string' ? raw.bookmaker.slice(0, 40) : undefined,
    bookmakerKey: typeof raw.bookmakerKey === 'string' ? raw.bookmakerKey.slice(0, 40) : null,
    buildMarketLine:
      typeof raw.buildMarketLine === 'number' && Number.isFinite(raw.buildMarketLine)
        ? raw.buildMarketLine
        : null,
    pricingSource: raw.pricingSource ?? null,
    implied,
    closingImplied,
    modelProb,
    edge,
    clv,
    clvProbDiff,
    streak: Number.isFinite(Number(raw.streak)) ? Math.max(0, Math.round(Number(raw.streak))) : 0,
    last5: sanitizeNumArray(raw.last5, 10),
    last10: sanitizeNumArray(raw.last10, 15),
    withoutValues: sanitizeNumArray(raw.withoutValues, 15),
    avgMin5: Number.isFinite(Number(raw.avgMin5)) ? Number(raw.avgMin5) : 0,
    spread: typeof raw.spread === 'number' && Number.isFinite(raw.spread) ? raw.spread : null,
    b2b: Boolean(raw.b2b),
    oppDef: typeof raw.oppDef === 'number' && Number.isFinite(raw.oppDef) ? raw.oppDef : null,
    outPlayers: Array.isArray(raw.outPlayers)
      ? raw.outPlayers.slice(0, 15).map((p) => String(p || '').slice(0, 60))
      : [],
    hoursToTip: Number.isFinite(Number(raw.hoursToTip)) ? Number(raw.hoursToTip) : 0,
    avgDivLine: Number.isFinite(Number(raw.avgDivLine)) ? Number(raw.avgDivLine) : 0,
    game: String(raw.game || '').slice(0, 80),
    eid: String(raw.eid || '').slice(0, 40),
    start: String(raw.start || '').slice(0, 40),
    res: resVal,
    act: typeof raw.act === 'number' && Number.isFinite(raw.act) ? raw.act : null,
    settled: Boolean(raw.settled),
    statsConfirmed: Boolean(raw.statsConfirmed),
    settledAt:
      typeof raw.settledAt === 'number' && Number.isFinite(raw.settledAt) ? raw.settledAt : null,
    missReason,
    actMin: typeof raw.actMin === 'number' && Number.isFinite(raw.actMin) ? raw.actMin : undefined,
    fouls: typeof raw.fouls === 'number' && Number.isFinite(raw.fouls) ? raw.fouls : undefined,
    gameMargin:
      typeof raw.gameMargin === 'number' && Number.isFinite(raw.gameMargin)
        ? raw.gameMargin
        : undefined,
    createdAt,
    selectionTs:
      typeof raw.selectionTs === 'number' && Number.isFinite(raw.selectionTs)
        ? raw.selectionTs
        : createdAt,
    marketLookupTs:
      typeof raw.marketLookupTs === 'number' && Number.isFinite(raw.marketLookupTs)
        ? raw.marketLookupTs
        : null,
    marketChecked: Boolean(
      raw.marketChecked || raw.marketLookupTs != null || offered !== undefined || buildPrice != null
    ),
    oddsStatus: raw.oddsStatus,
    eligible: typeof raw.eligible === 'boolean' ? raw.eligible : null,
    exclusionReason:
      typeof raw.exclusionReason === 'string' ? raw.exclusionReason.slice(0, 160) : null,
    ...(typeof raw.multiNonSelectionReason === 'string' && raw.multiNonSelectionReason.trim()
      ? { multiNonSelectionReason: raw.multiNonSelectionReason.trim().slice(0, 160) }
      : {}),
    ...(typeof raw.alreadyBet === 'boolean' ? { alreadyBet: raw.alreadyBet } : {}),
    ...(typeof raw.placementExclusionReason === 'string' && raw.placementExclusionReason.trim()
      ? { placementExclusionReason: raw.placementExclusionReason.trim().slice(0, 160) }
      : {}),
    includedInMulti: typeof raw.includedInMulti === 'boolean' ? raw.includedInMulti : null,
    suggestedMultiId:
      typeof raw.suggestedMultiId === 'string' ? raw.suggestedMultiId.slice(0, 80) : null,
    placed: typeof raw.placed === 'boolean' ? raw.placed : null,
    placedBetId:
      typeof raw.placedBetId === 'number' && Number.isFinite(raw.placedBetId)
        ? raw.placedBetId
        : null,
    closingCapturedAt:
      typeof raw.closingCapturedAt === 'number' && Number.isFinite(raw.closingCapturedAt)
        ? raw.closingCapturedAt
        : null,
    closingBookmaker:
      typeof raw.closingBookmaker === 'string' ? raw.closingBookmaker.slice(0, 40) : null,
    closingMarketLine:
      typeof raw.closingMarketLine === 'number' && Number.isFinite(raw.closingMarketLine)
        ? raw.closingMarketLine
        : null,
    closingMatchType: raw.closingMatchType ?? null,
    closingStatusReason:
      typeof raw.closingStatusReason === 'string' && raw.closingStatusReason.trim()
        ? raw.closingStatusReason.slice(0, 200)
        : null,
    schemaVersion: raw.schemaVersion ?? (modelProb != null ? 2 : 1),
    legacyLeakedEdgeCleared: legacyLeakedEdgeCleared || undefined,
  };
}

export function extractSnapshotLinesWorker(bookmakers: Bookmaker[]): OddsSnapshotLine[] {
  const deduped = new Map<string, OddsSnapshotLine>();
  for (const bk of bookmakers) {
    for (const m of bk.markets || []) {
      const stat = MARKET_TO_STAT[m.key];
      if (!stat) continue;
      for (const o of m.outcomes || []) {
        if (!/^over$/i.test(String(o.name || '').trim()) || !o.description || !(o.price > 0)) continue;
        const rawPt = Number(o.point);
        if (!Number.isFinite(rawPt) || rawPt < 0) continue;
        const halfRounded = Math.round(rawPt * 2) / 2;
        const pt = Math.abs(rawPt - halfRounded) < 1e-4 ? halfRounded : rawPt;
        const isExact = Math.abs(pt - Math.round(pt)) < 1e-4;
        const line = isExact ? Math.round(pt) : Math.ceil(pt);
        if (line <= 0) continue;
        const normPlayer = normalizePlayerNameWorker(o.description);
        const key = `${bk.key}|${normPlayer}|${stat}|${line}|${pt}`;
        if (!deduped.has(key)) {
          deduped.set(key, {
            bkKey: bk.key,
            bkTitle: bk.title || bk.key,
            player: o.description,
            normPlayer,
            stat,
            line,
            rawPoint: pt,
            lineMatchType: isExact ? 'exact' : 'half_lower',
            price: o.price,
          });
        }
      }
    }
  }
  return Array.from(deduped.values());
}

export function isConfirmedPlacedBetWorker(leg: ShadowLegLog): boolean {
  return (
    leg.placed === true ||
    (typeof leg.placedBetId === 'number' && Number.isFinite(leg.placedBetId) && leg.placedBetId > 0)
  );
}

function closingLegPriorityTierWorker(leg: ShadowLegLog): number {
  if (isConfirmedPlacedBetWorker(leg)) return 0; // Confirmed actual placed bets first
  if (leg.eligible !== false) return 1; // Eligible unplaced shadow selections next
  return 2; // Ineligible unplaced selections last (fallback only if needed)
}

export function rankClosingLegsWorker(gameLogs: ShadowLegLog[]): ShadowLegLog[] {
  if (!gameLogs.length) return [];
  return [...gameLogs].sort((a, b) => {
    const tierDiff = closingLegPriorityTierWorker(a) - closingLegPriorityTierWorker(b);
    if (tierDiff !== 0) return tierDiff;
    const pa = cleanPrice(a.priceAtBuild) ?? cleanPrice(a.odds);
    const pb = cleanPrice(b.priceAtBuild) ?? cleanPrice(b.odds);
    const bandDiff = priceBandOrderWorker(pa) - priceBandOrderWorker(pb);
    if (bandDiff !== 0) return bandDiff;
    const ca =
      a.avgDivLine ??
      (a.line > 0 && a.last5?.length
        ? a.last5.reduce((s, v) => s + v, 0) / a.last5.length / a.line
        : 0);
    const cb =
      b.avgDivLine ??
      (b.line > 0 && b.last5?.length
        ? b.last5.reduce((s, v) => s + v, 0) / b.last5.length / b.line
        : 0);
    if (Math.abs(cb - ca) > 1e-6) return cb - ca;
    return (b.streak || 0) - (a.streak || 0);
  });
}

export function selectTop3RankedLegsWorker(gameLogs: ShadowLegLog[]): ShadowLegLog[] {
  return rankClosingLegsWorker(gameLogs).slice(0, 3);
}

export function chooseClosingMarketsWorker(params: {
  gameShadowLegs: ShadowLegLog[];
  watchedMarkets: string[];
  remainingBudget: number;
  remainingMonthlyQuota?: number | null;
}): {
  markets: AllowedOddsMarket[];
  top3: ShadowLegLog[];
  withinBudget: boolean;
  selectionMode: 'full' | 'top3' | 'capped' | 'none';
  limitedBy: 'none' | 'daily_budget' | 'monthly_quota';
} {
  const { gameShadowLegs, watchedMarkets, remainingBudget, remainingMonthlyQuota } = params;
  // Exclude settled legs from driving closing market selection (never mutating stored logs)
  const unsettledLegs = gameShadowLegs.filter((l) => l.settled !== true);
  // Tier 0 (confirmed placed bets) + Tier 1 (eligible unplaced) take strict precedence;
  // ineligible unplaced legs may only fall back when no Tier 0/1 unsettled legs exist.
  const priorityUnsettled = unsettledLegs.filter((l) => closingLegPriorityTierWorker(l) <= 1);
  const candidateLegs = priorityUnsettled.length > 0 ? priorityUnsettled : unsettledLegs;
  const rankedLegs = rankClosingLegsWorker(candidateLegs);
  const top3 = rankedLegs.slice(0, 3);

  const allShadowMarkets = Array.from(
    new Set(
      rankedLegs
        .map((l) => STAT_TO_MARKET[l.stat])
        .filter((m): m is AllowedOddsMarket => Boolean(m))
    )
  );
  const top3Markets = Array.from(
    new Set(
      top3
        .map((l) => STAT_TO_MARKET[l.stat])
        .filter((m): m is AllowedOddsMarket => Boolean(m))
    )
  );
  const activePlacedMarkets = new Set<AllowedOddsMarket>(
    unsettledLegs
      .filter((l) => isConfirmedPlacedBetWorker(l))
      .map((l) => STAT_TO_MARKET[l.stat])
      .filter((m): m is AllowedOddsMarket => Boolean(m))
  );
  const filteredWatched = watchedMarkets.filter((m): m is AllowedOddsMarket =>
    ALLOWED_MARKETS_SET.has(m)
  );
  const sanitizedWatched = dedupeMarketsByStatFamily(filteredWatched);
  for (const pm of activePlacedMarkets) {
    if (!sanitizedWatched.includes(pm)) {
      sanitizedWatched.unshift(pm);
    }
  }

  const fullMarkets: AllowedOddsMarket[] = allShadowMarkets.length
    ? allShadowMarkets
    : sanitizedWatched.length
      ? sanitizedWatched
      : [...ALT_CLOSING_MARKETS];
  const tightMarkets: AllowedOddsMarket[] = top3Markets.length ? top3Markets : fullMarkets;

  const cleanDaily = Math.max(
    0,
    Math.floor(Number.isFinite(remainingBudget) ? remainingBudget : 0)
  );
  const hasMonthly =
    typeof remainingMonthlyQuota === 'number' && Number.isFinite(remainingMonthlyQuota);
  const cleanMonthly = hasMonthly ? Math.max(0, Math.floor(remainingMonthlyQuota)) : null;
  const effectiveBudget =
    cleanMonthly === null ? cleanDaily : Math.min(cleanDaily, cleanMonthly);
  const constraintSource: 'daily_budget' | 'monthly_quota' =
    cleanMonthly !== null && cleanMonthly < cleanDaily
      ? 'monthly_quota'
      : cleanDaily === 0
        ? 'daily_budget'
        : cleanMonthly === 0
          ? 'monthly_quota'
          : 'daily_budget';

  if (effectiveBudget <= 0) {
    return {
      markets: [],
      top3,
      withinBudget: false,
      selectionMode: 'none',
      limitedBy: constraintSource,
    };
  }

  if (effectiveBudget >= fullMarkets.length) {
    return {
      markets: fullMarkets,
      top3,
      withinBudget: true,
      selectionMode: 'full',
      limitedBy: 'none',
    };
  }

  if (effectiveBudget >= tightMarkets.length) {
    return {
      markets: tightMarkets,
      top3,
      withinBudget: true,
      selectionMode: 'top3',
      limitedBy: constraintSource,
    };
  }

  return {
    markets: tightMarkets.slice(0, effectiveBudget),
    top3,
    withinBudget: true,
    selectionMode: 'capped',
    limitedBy: constraintSource,
  };
}

export function enrichShadowLogWithClosingCaptureWorker(
  log: ShadowLegLog,
  capture: OddsSnapshotCapture,
  checkedMarkets?: string[],
  nowMs = Date.now()
): { updated: ShadowLegLog; changed: boolean } {
  if (capture.kind !== 'closing') {
    return { updated: log, changed: false };
  }

  // Never overwrite an already captured valid closing price
  if (
    cleanPrice(log.closingPrice) != null &&
    log.closingCapturedAt != null &&
    log.closingMatchType !== 'bookmaker_mismatch'
  ) {
    return { updated: log, changed: false };
  }

  const checkedStatSet = new Set<StatKey>(
    (checkedMarkets || capture.markets || [])
      .map((m) => MARKET_TO_STAT[m])
      .filter((s): s is StatKey => Boolean(s))
  );
  if (checkedStatSet.size > 0 && !checkedStatSet.has(log.stat)) {
    return { updated: log, changed: false };
  }
  const normName = normalizePlayerNameWorker(log.name);

  const playerStatMatches = (capture.lines || []).filter((line) => {
    if (!(line.price > 0) || line.stat !== log.stat || line.normPlayer !== normName) return false;
    if (log.buildMarketLine != null && line.rawPoint != null) {
      return Math.abs(line.rawPoint - log.buildMarketLine) < 1e-4;
    }
    return line.line === log.line;
  });

  if (!playerStatMatches.length) {
    if (checkedStatSet.has(log.stat)) {
      const next: ShadowLegLog = { ...log };
      let touched = false;
      if (
        next.offered !== true &&
        !cleanPrice(next.priceAtBuild) &&
        !cleanPrice(next.odds) &&
        !cleanPrice(next.closingPrice)
      ) {
        next.offered = false;
        next.oddsStatus = 'not_offered';
        touched = true;
      }
      if (
        (!next.closingMatchType || next.closingMatchType === 'snapshot_missing') &&
        !cleanPrice(next.closingPrice)
      ) {
        next.closingMatchType = 'unavailable';
        next.closingStatusReason = 'Closing snapshot captured; player/line not offered';
        touched = true;
      }
      if (touched) {
        return { updated: sanitizeShadowLogWorker(next, nowMs), changed: true };
      }
    }
    return { updated: log, changed: false };
  }

  const hasExplicitBook = Boolean(log.bookmaker || log.bookmakerKey);
  let chosen: OddsSnapshotLine | undefined;
  if (hasExplicitBook) {
    chosen = playerStatMatches.find((line) =>
      bookmakersMatchWorker(log.bookmaker, log.bookmakerKey, line.bkTitle, line.bkKey)
    );
    if (!chosen) {
      const mismatchReason = `Bookmaker '${log.bookmaker || log.bookmakerKey}' had no closing quote for this market/line (other bookmakers not substituted)`;
      if (
        log.closingMatchType !== 'bookmaker_mismatch' ||
        log.closingPrice != null ||
        log.closingStatusReason !== mismatchReason
      ) {
        return {
          updated: sanitizeShadowLogWorker(
            {
              ...log,
              closingPrice: null,
              closingImplied: null,
              clv: null,
              clvProbDiff: null,
              closingBookmaker: null,
              closingMatchType: 'bookmaker_mismatch',
              closingStatusReason: mismatchReason,
            },
            nowMs
          ),
          changed: true,
        };
      }
      return { updated: log, changed: false };
    }
  } else {
    chosen =
      playerStatMatches.find(
        (line) => /sportsbet/i.test(line.bkKey) || /sportsbet/i.test(line.bkTitle)
      ) || playerStatMatches[0];
  }

  if (!chosen || !(chosen.price > 0)) {
    return { updated: log, changed: false };
  }

  const isHalfLower =
    chosen.lineMatchType === 'half_lower' ||
    (chosen.rawPoint != null && Math.abs(chosen.rawPoint - (log.line - 0.5)) < 1e-4);

  return {
    updated: sanitizeShadowLogWorker(
      {
        ...log,
        offered: true,
        closingPrice: chosen.price,
        closingCapturedAt: log.closingCapturedAt ?? capture.ts,
        closingBookmaker: chosen.bkTitle || chosen.bkKey || log.bookmaker || null,
        closingMarketLine: chosen.rawPoint ?? chosen.line,
        closingMatchType: isHalfLower ? 'half_lower_same_book' : 'exact_same_book',
        closingStatusReason: null,
      },
      nowMs
    ),
    changed: true,
  };
}

export function mergeIncomingShadowLogWorker(
  existing: ShadowLegLog | undefined,
  rawIncoming: ShadowLegLog,
  isCallerAdmin: boolean,
  nowMs = Date.now()
): { log: ShadowLegLog; shouldPersist: boolean } {
  const incoming = sanitizeShadowLogWorker(rawIncoming, nowMs);
  if (existing && existing.settled && !isCallerAdmin) {
    return { log: existing, shouldPersist: false };
  }
  if (!existing) {
    return { log: incoming, shouldPersist: true };
  }

  const existingValidClosing =
    cleanPrice(existing.closingPrice) != null && existing.closingMatchType !== 'bookmaker_mismatch';
  const incomingValidClosing =
    cleanPrice(incoming.closingPrice) != null && incoming.closingMatchType !== 'bookmaker_mismatch';

  const isUnpricedReason = (r?: string | null) =>
    typeof r === 'string' && /^unpriced\b/i.test(r.trim());
  const isLegacyAlreadyBetReason = (r?: string | null) =>
    typeof r === 'string' && /already included.*saved bet/i.test(r);
  const isMultiNonSelReason = (r?: string | null) =>
    typeof r === 'string' && /not selected in generated multi/i.test(r);

  const existingUnpriced =
    existing.eligible === false && isUnpricedReason(existing.exclusionReason);
  const incomingValidEval =
    typeof incoming.eligible === 'boolean' &&
    !(incoming.eligible === false && isUnpricedReason(incoming.exclusionReason)) &&
    !(incoming.eligible === false && isLegacyAlreadyBetReason(incoming.exclusionReason));
  const adoptIncomingEval = existingUnpriced
    ? incomingValidEval
    : typeof existing.eligible !== 'boolean' &&
      typeof incoming.eligible === 'boolean' &&
      !(incoming.eligible === false && isLegacyAlreadyBetReason(incoming.exclusionReason));

  const nextEligible = adoptIncomingEval
    ? incoming.eligible
    : typeof existing.eligible === 'boolean'
      ? existing.eligible
      : existing.eligible ?? null;
  let nextExclusionReason = adoptIncomingEval
    ? incoming.exclusionReason ?? null
    : typeof existing.eligible === 'boolean'
      ? existing.exclusionReason ?? null
      : existing.exclusionReason ?? null;

  const nextPlaced = Boolean(
    existing.placed ||
      incoming.placed ||
      existing.placedBetId != null ||
      incoming.placedBetId != null
  );
  const nextPlacedBetId = existing.placedBetId ?? incoming.placedBetId ?? null;
  const nextSuggestedMultiId =
    (typeof existing.suggestedMultiId === 'string' && existing.suggestedMultiId.trim()
      ? existing.suggestedMultiId
      : null) ||
    (typeof incoming.suggestedMultiId === 'string' && incoming.suggestedMultiId.trim()
      ? incoming.suggestedMultiId
      : null);
  const nextIncludedInMulti = nextSuggestedMultiId
    ? true
    : nextPlaced
      ? false
      : existing.includedInMulti ?? incoming.includedInMulti ?? null;

  let nextMultiNonSelectionReason =
    existing.multiNonSelectionReason ?? incoming.multiNonSelectionReason ?? null;
  if (
    nextEligible === true &&
    isMultiNonSelReason(nextExclusionReason) &&
    (nextPlaced || nextIncludedInMulti)
  ) {
    nextMultiNonSelectionReason = nextMultiNonSelectionReason ?? nextExclusionReason;
    nextExclusionReason = null;
  }

  const merged = sanitizeShadowLogWorker(
    {
      ...existing,
      odds: cleanPrice(existing.odds) ?? incoming.odds ?? null,
      priceAtBuild: cleanPrice(existing.priceAtBuild) ?? cleanPrice(incoming.priceAtBuild) ?? undefined,
      closingPrice: existingValidClosing
        ? cleanPrice(existing.closingPrice) ?? undefined
        : incomingValidClosing
          ? cleanPrice(incoming.closingPrice) ?? undefined
          : cleanPrice(existing.closingPrice) ?? cleanPrice(incoming.closingPrice) ?? undefined,
      offered:
        existing.offered === true || incoming.offered === true
          ? true
          : existing.offered === false || incoming.offered === false
            ? false
            : undefined,
      bookmaker: existing.bookmaker || incoming.bookmaker,
      bookmakerKey: existing.bookmakerKey || incoming.bookmakerKey,
      buildMarketLine: existing.buildMarketLine ?? incoming.buildMarketLine,
      pricingSource: existing.pricingSource ?? incoming.pricingSource,
      modelProb: cleanProb(existing.modelProb) ?? cleanProb(incoming.modelProb),
      marketChecked: Boolean(existing.marketChecked || incoming.marketChecked),
      marketLookupTs: existing.marketLookupTs ?? incoming.marketLookupTs,
      oddsStatus: incoming.oddsStatus ?? existing.oddsStatus,
      eligible: nextEligible,
      exclusionReason: nextExclusionReason,
      ...(nextMultiNonSelectionReason ? { multiNonSelectionReason: nextMultiNonSelectionReason } : {}),
      ...(existing.alreadyBet === true ||
      incoming.alreadyBet === true ||
      (incoming.eligible === false && isLegacyAlreadyBetReason(incoming.exclusionReason))
        ? { alreadyBet: true }
        : {}),
      ...(existing.placementExclusionReason ??
      incoming.placementExclusionReason ??
      (incoming.eligible === false && isLegacyAlreadyBetReason(incoming.exclusionReason)
        ? incoming.exclusionReason
        : undefined)
        ? {
            placementExclusionReason:
              existing.placementExclusionReason ??
              incoming.placementExclusionReason ??
              incoming.exclusionReason,
          }
        : {}),
      includedInMulti: nextIncludedInMulti,
      suggestedMultiId: nextSuggestedMultiId,
      placed: nextPlaced ? true : null,
      placedBetId: nextPlacedBetId,
      closingCapturedAt: existingValidClosing
        ? existing.closingCapturedAt
        : incomingValidClosing
          ? incoming.closingCapturedAt
          : existing.closingCapturedAt ?? incoming.closingCapturedAt,
      closingBookmaker: existingValidClosing
        ? existing.closingBookmaker
        : incomingValidClosing
          ? incoming.closingBookmaker
          : existing.closingBookmaker ?? incoming.closingBookmaker,
      closingMarketLine: existingValidClosing
        ? existing.closingMarketLine
        : incomingValidClosing
          ? incoming.closingMarketLine
          : existing.closingMarketLine ?? incoming.closingMarketLine,
      closingMatchType: existingValidClosing
        ? existing.closingMatchType
        : incomingValidClosing
          ? incoming.closingMatchType
          : existing.closingMatchType ?? incoming.closingMatchType,
      closingStatusReason: existingValidClosing
        ? existing.closingStatusReason
        : incomingValidClosing
          ? incoming.closingStatusReason
          : existing.closingStatusReason ?? incoming.closingStatusReason,
    },
    nowMs
  );

  const normalizedExisting = sanitizeShadowLogWorker(existing, nowMs);
  const shouldPersist = canonicalJson(normalizedExisting) !== canonicalJson(merged);
  return { log: merged, shouldPersist };
}

export function markShadowLogMissingIfPastTipWorker(
  log: ShadowLegLog,
  reason: string,
  nowMs = Date.now()
): { updated: ShadowLegLog; changed: boolean } {
  if (cleanPrice(log.closingPrice) != null) {
    return { updated: log, changed: false };
  }
  const cleanReason = String(reason || 'Event started before pre-tip closing snapshot was captured').slice(
    0,
    200
  );
  if (log.closingMatchType && log.closingMatchType !== 'snapshot_missing') {
    return { updated: log, changed: false };
  }
  if (log.closingMatchType === 'snapshot_missing' && log.closingStatusReason) {
    return { updated: log, changed: false };
  }
  return {
    updated: sanitizeShadowLogWorker(
      {
        ...log,
        closingMatchType: log.closingMatchType ?? 'snapshot_missing',
        closingStatusReason: log.closingStatusReason || cleanReason,
      },
      nowMs
    ),
    changed: true,
  };
}
