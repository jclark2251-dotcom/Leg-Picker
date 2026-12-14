import {
  BacktestCandidate,
  BoxPlayerStat,
  RANGES,
  ResearchAggregateDoc,
  ResearchBandRow,
  ResearchPriceBandRow,
  ResearchPricesSummary,
  ResearchRuleRoiRow,
  ScheduleDoc,
  ShadowLegLog,
  STAT_KEYS,
  StatKey,
} from '../types';
import { wilson95 } from './missReview';

export interface SeasonPlayerRecord {
  pid: string;
  name: string;
  teamId: string;
  teamAbbr: string;
  logs: Array<{
    id: string;
    d: string;
    MIN: number;
    PTS: number;
    AST: number;
    REB: number;
    '3PM': number;
    teamId?: string;
    homeAway?: 'home' | 'away';
    oppId?: string;
    oppAbbr?: string;
  }>;
}

export interface SeasonBoxscoreLike {
  eid: string;
  done: boolean;
  m: Record<string, BoxPlayerStat>;
}

type ParsedPlayerGame = {
  id: string;
  d: string;
  day: string;
  ts: number;
  MIN: number;
  homeAway: 'home' | 'away' | 'unknown';
  oppId: string;
  oppAbbr: string;
} & Record<StatKey, number>;

type TeamGameTotal = {
  eid: string;
  ts: number;
} & Record<StatKey, number>;

function auDayFromIso(iso: string): string {
  const dt = new Date(iso);
  if (Number.isNaN(dt.getTime())) return String(iso).slice(0, 10);
  try {
    return new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Australia/Sydney',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(dt);
  } catch {
    return dt.toISOString().slice(0, 10);
  }
}

function stdDev(vals: number[]): number {
  if (!vals.length) return 0;
  const mean = vals.reduce((a, b) => a + b, 0) / vals.length;
  const variance = vals.reduce((a, b) => a + (b - mean) * (b - mean), 0) / vals.length;
  return Math.sqrt(variance);
}

/** Binary search count of entries with ts < targetTs */
function countStrictlyBefore<T extends { ts: number }>(sortedArr: T[], targetTs: number): number {
  let lo = 0;
  let hi = sortedArr.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (sortedArr[mid].ts < targetTs) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

export function runSeasonBacktest(
  players: SeasonPlayerRecord[],
  schedules: Record<string, ScheduleDoc>,
  _boxscores: Record<string, SeasonBoxscoreLike> = {},
  options: { todayDay?: string; shadowLogs?: ShadowLegLog[] } = {}
): { candidates: BacktestCandidate[]; doc: ResearchAggregateDoc } {
  const startedAt = Date.now();
  const todayDay = options.todayDay || auDayFromIso(new Date().toISOString());

  // Build schedule lookup per teamId (strictly sorted by timestamp for causal B2B + opp enrichment)
  const scheduleDatesByTeam = new Map<string, number[]>();
  const scheduleEventMeta = new Map<
    string,
    { date: string; ts: number; homeAway?: 'home' | 'away'; oppId?: string; oppAbbr?: string }
  >();

  for (const [tid, sch] of Object.entries(schedules || {})) {
    const tsList: number[] = [];
    for (const ev of sch.events || []) {
      const ts = Date.parse(ev.date || '');
      if (!Number.isFinite(ts)) continue;
      tsList.push(ts);
      scheduleEventMeta.set(`${tid}|${ev.id}`, {
        date: ev.date,
        ts,
        homeAway: ev.homeAway,
        oppId: ev.oppId,
        oppAbbr: ev.oppAbbr,
      });
    }
    tsList.sort((a, b) => a - b);
    scheduleDatesByTeam.set(tid, tsList);
  }

  // First pass: deduplicate & normalize every player's chronological game log,
  // AND collect per-(eid, teamId) team offensive totals so we can compute exact causal oppDef allowed!
  const teamScoredByEvent = new Map<
    string,
    { eid: string; teamId: string; oppId: string; ts: number; count: number; PTS: number; AST: number; REB: number; '3PM': number }
  >();
  const normalizedPlayers: Array<{
    pid: string;
    name: string;
    teamId: string;
    teamAbbr: string;
    games: ParsedPlayerGame[];
  }> = [];

  const teamsSeen = new Set<string>();

  for (const p of players) {
    if (!p.logs || p.logs.length < 6) continue;
    teamsSeen.add(p.teamId);
    const byEid = new Map<string, ParsedPlayerGame>();
    for (const g of p.logs) {
      if (!g || !g.id || !(g.MIN > 0)) continue;
      const meta = scheduleEventMeta.get(`${p.teamId}|${g.id}`);
      const iso = g.d || meta?.date || '';
      const ts = Date.parse(iso);
      if (!Number.isFinite(ts)) continue;
      const oppId = g.oppId || meta?.oppId || '';
      const oppAbbr = g.oppAbbr || meta?.oppAbbr || '';
      const homeAway = g.homeAway || meta?.homeAway || 'unknown';
      const parsed = {
        id: String(g.id),
        d: iso,
        day: auDayFromIso(iso),
        ts,
        MIN: Number(g.MIN) || 0,
        homeAway,
        oppId,
        oppAbbr,
      } as ParsedPlayerGame;
      STAT_KEYS.forEach((k) => {
        parsed[k] = Number((g as Record<string, unknown>)[k]) || 0;
      });
      byEid.set(parsed.id, parsed);
    }

    const games = Array.from(byEid.values()).sort((a, b) =>
      a.ts !== b.ts ? a.ts - b.ts : a.id.localeCompare(b.id)
    );
    if (games.length < 6) continue;

    normalizedPlayers.push({
      pid: p.pid,
      name: p.name,
      teamId: p.teamId,
      teamAbbr: p.teamAbbr,
      games,
    });

    // Also make sure schedule dates cover games in case schedule missed any
    const teamDates = scheduleDatesByTeam.get(p.teamId) || [];
    const teamDateSet = new Set(teamDates);
    let added = false;
    const rawById = new Map(p.logs.map((x) => [String(x.id), x]));
    for (const g of games) {
      if (!teamDateSet.has(g.ts)) {
        teamDates.push(g.ts);
        teamDateSet.add(g.ts);
        added = true;
      }
      const gameTeamId = rawById.get(g.id)?.teamId || p.teamId;
      if (g.oppId) {
        const key = `${g.id}|${gameTeamId}`;
        const baseZero = {
          eid: g.id,
          teamId: gameTeamId,
          oppId: g.oppId,
          ts: g.ts,
          count: 0,
        } as { eid: string; teamId: string; oppId: string; ts: number; count: number } & Record<StatKey, number>;
        STAT_KEYS.forEach((k) => {
          baseZero[k] = 0;
        });
        const cur = teamScoredByEvent.get(key) || baseZero;
        if (!teamScoredByEvent.has(key)) {
          teamScoredByEvent.set(key, cur);
        }
        cur.count += 1;
        STAT_KEYS.forEach((k) => {
          const rec = cur as Record<string, unknown>;
          rec[k] = (Number(rec[k]) || 0) + (Number((g as Record<string, unknown>)[k]) || 0);
        });
      }
    }
    if (added) {
      teamDates.sort((a, b) => a - b);
      scheduleDatesByTeam.set(p.teamId, teamDates);
    }
  }

  // Build causal opponent conceded stats: what team A scored against oppId B is what oppId B conceded!
  const concededByTeam = new Map<string, TeamGameTotal[]>();
  const allLeagueTeamGames: TeamGameTotal[] = [];

  for (const row of teamScoredByEvent.values()) {
    // Only include games where we have meaningful team totals (>= 40 PTS from team players)
    if (row.PTS < 40) continue;
    const tot = {
      eid: row.eid,
      ts: row.ts,
    } as TeamGameTotal;
    STAT_KEYS.forEach((k) => {
      tot[k] = Number((row as Record<string, unknown>)[k]) || 0;
    });
    const arr = concededByTeam.get(row.oppId) || [];
    arr.push(tot);
    concededByTeam.set(row.oppId, arr);
    allLeagueTeamGames.push(tot);
  }

  for (const arr of concededByTeam.values()) {
    arr.sort((a, b) => (a.ts !== b.ts ? a.ts - b.ts : a.eid.localeCompare(b.eid)));
  }
  allLeagueTeamGames.sort((a, b) => (a.ts !== b.ts ? a.ts - b.ts : a.eid.localeCompare(b.eid)));

  // Prefix sums for O(log N) causal league averages strictly before targetTs
  const leaguePrefix = {} as Record<StatKey, Float64Array>;
  STAT_KEYS.forEach((k) => {
    leaguePrefix[k] = new Float64Array(allLeagueTeamGames.length + 1);
  });
  for (let i = 0; i < allLeagueTeamGames.length; i++) {
    const g = allLeagueTeamGames[i];
    STAT_KEYS.forEach((k) => {
      leaguePrefix[k][i + 1] = leaguePrefix[k][i] + g[k];
    });
  }

  function computeCausalOppDef(oppId: string, stat: StatKey, targetTs: number): number | null {
    if (!oppId) return null;
    const oppGames = concededByTeam.get(oppId);
    if (!oppGames || oppGames.length < 3) return null;
    const priorOppCount = countStrictlyBefore(oppGames, targetTs);
    if (priorOppCount < 3) return null;
    const startIdx = Math.max(0, priorOppCount - 8);
    let oppSum = 0;
    const usedOpp = priorOppCount - startIdx;
    for (let k = startIdx; k < priorOppCount; k++) {
      oppSum += oppGames[k][stat];
    }
    const oppAvg = oppSum / usedOpp;

    const priorLeagueCount = countStrictlyBefore(allLeagueTeamGames, targetTs);
    if (priorLeagueCount < 10) return null;
    const leagueAvg = leaguePrefix[stat][priorLeagueCount] / priorLeagueCount;
    if (!(leagueAvg > 0)) return null;
    return Number((oppAvg / leagueAvg).toFixed(4));
  }

  function computeCausalB2b(teamId: string, targetTs: number): boolean {
    const dates = scheduleDatesByTeam.get(teamId);
    if (!dates || !dates.length) return false;
    let lo = 0;
    let hi = dates.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (dates[mid] < targetTs) lo = mid + 1;
      else hi = mid;
    }
    if (lo <= 0) return false;
    const prevTs = dates[lo - 1];
    return targetTs - prevTs < 36 * 3600 * 1000;
  }

  // Second pass: walk every player's chronological season game by game, ZERO look-ahead!
  const candidates: BacktestCandidate[] = [];

  for (const p of normalizedPlayers) {
    const gs = p.games;
    for (let i = 5; i < gs.length; i++) {
      const cur = gs[i];
      // Strictly prior games (guarantee ts < cur.ts)
      let priorEnd = i;
      while (priorEnd > 0 && gs[priorEnd - 1].ts >= cur.ts) {
        priorEnd--;
      }
      if (priorEnd < 5) continue;

      const last5 = [
        gs[priorEnd - 1],
        gs[priorEnd - 2],
        gs[priorEnd - 3],
        gs[priorEnd - 4],
        gs[priorEnd - 5],
      ];
      const last10Count = Math.min(10, priorEnd);
      const last20Count = Math.min(20, priorEnd);

      const minLast5 = last5.map((x) => x.MIN);
      const avgMin5 = Number((minLast5.reduce((a, b) => a + b, 0) / 5).toFixed(2));
      const minVolatility = Number(stdDev(minLast5).toFixed(2));
      const b2b = computeCausalB2b(p.teamId, cur.ts);

      for (const stat of STAT_KEYS) {
        const [lo, hi] = RANGES[stat];
        let highestLine = 0;
        for (let t = lo; t <= hi; t++) {
          if (
            last5[0][stat] >= t &&
            last5[1][stat] >= t &&
            last5[2][stat] >= t &&
            last5[3][stat] >= t &&
            last5[4][stat] >= t
          ) {
            highestLine = t;
          }
        }
        if (!highestLine) continue;

        // Streak up to 20 from most recent prior game backwards
        let streak = 0;
        for (let sIdx = 0; sIdx < last20Count; sIdx++) {
          if (gs[priorEnd - 1 - sIdx][stat] >= highestLine) streak++;
          else break;
        }

        let sum5 = 0;
        let weakest5 = Infinity;
        for (let k = 0; k < 5; k++) {
          const val = last5[k][stat];
          sum5 += val;
          if (val < weakest5) weakest5 = val;
        }
        let sum10 = 0;
        for (let k = 0; k < last10Count; k++) {
          sum10 += gs[priorEnd - 1 - k][stat];
        }

        const avg5 = Number((sum5 / 5).toFixed(2));
        const avg10 = Number((sum10 / last10Count).toFixed(2));
        const cushion = Number((avg5 / highestLine).toFixed(4));
        const actual = cur[stat];
        const hit = actual >= highestLine;
        const oppDef = computeCausalOppDef(cur.oppId, stat, cur.ts);

        candidates.push({
          pid: p.pid,
          name: p.name,
          teamId: p.teamId,
          teamAbbr: p.teamAbbr,
          oppId: cur.oppId,
          oppAbbr: cur.oppAbbr,
          eid: cur.id,
          date: cur.d,
          day: cur.day,
          stat,
          line: highestLine,
          actual,
          hit,
          streak,
          avg5,
          avg10,
          cushion,
          weakest5,
          avgMin5,
          minVolatility,
          homeAway: cur.homeAway,
          b2b,
          oppDef,
        });
      }
    }
  }

  candidates.sort((a, b) => (a.date !== b.date ? b.date.localeCompare(a.date) : a.name.localeCompare(b.name)));

  const doc = aggregateBacktestResults(candidates, options.shadowLogs || [], {
    todayDay,
    teamsCovered: teamsSeen.size,
    durationMs: Date.now() - startedAt,
  });

  return { candidates, doc };
}

function makeBandRow(key: string, label: string, hits: number, n: number): ResearchBandRow {
  const hitRate = n > 0 ? hits / n : 0;
  const { ciLow, ciHigh } = wilson95(hits, n);
  return {
    key,
    label,
    n,
    hits,
    hitRate,
    ciLow,
    ciHigh,
    lowSample: n < 30,
  };
}

function groupIntoBands(
  candidates: BacktestCandidate[],
  orderedKeys: Array<{ key: string; label: string }>,
  classifier: (c: BacktestCandidate) => string
): ResearchBandRow[] {
  const counts = new Map<string, { n: number; hits: number }>();
  for (const { key } of orderedKeys) {
    counts.set(key, { n: 0, hits: 0 });
  }
  for (const c of candidates) {
    const k = classifier(c);
    const cur = counts.get(k);
    if (cur) {
      cur.n++;
      if (c.hit) cur.hits++;
    }
  }
  return orderedKeys
    .map(({ key, label }) => {
      const cur = counts.get(key) || { n: 0, hits: 0 };
      return makeBandRow(key, label, cur.hits, cur.n);
    })
    .filter((r) => r.n > 0);
}

export function computeResearchPricesSummary(shadowLogs: ShadowLegLog[]): ResearchPricesSummary {
  const settled = shadowLogs.filter((l) => l.res === true || l.res === false);
  const getBuildOrOdds = (l: ShadowLegLog) =>
    l.priceAtBuild && l.priceAtBuild > 1 ? l.priceAtBuild : l.odds && l.odds > 1 ? l.odds : 0;

  const priced = settled.filter((l) => getBuildOrOdds(l) > 1);
  const closingLegs = settled.filter((l) => l.closingPrice && l.closingPrice > 1);
  const clvLegs = settled.filter(
    (l) =>
      getBuildOrOdds(l) > 1 &&
      l.closingPrice &&
      l.closingPrice > 1 &&
      l.closingMatchType !== 'bookmaker_mismatch'
  );
  const preMatchEdgeLegs = priced.filter(
    (l) => typeof l.modelProb === 'number' && l.modelProb > 0 && l.modelProb < 1 && typeof l.edge === 'number' && Number.isFinite(l.edge)
  );

  const avgClv = clvLegs.length
    ? clvLegs.reduce((sum, l) => sum + (getBuildOrOdds(l) / (l.closingPrice as number) - 1), 0) / clvLegs.length
    : null;

  const avgEdge = preMatchEdgeLegs.length
    ? preMatchEdgeLegs.reduce((sum, l) => sum + (l.edge as number), 0) / preMatchEdgeLegs.length
    : null;

  const priceBands: Array<{ key: string; label: string; test: (p: number) => boolean }> = [
    { key: 'under_120', label: 'Under $1.20', test: (p) => p < 1.2 },
    { key: '120_139', label: '$1.20 to $1.39', test: (p) => p >= 1.2 && p < 1.4 },
    { key: '140_169', label: '$1.40 to $1.69', test: (p) => p >= 1.4 && p < 1.7 },
    { key: '170_plus', label: '$1.70 and over', test: (p) => p >= 1.7 },
  ];

  const byPriceBand: ResearchPriceBandRow[] = priceBands
    .map((band) => {
      const subset = priced.filter((l) => band.test(getBuildOrOdds(l)));
      if (!subset.length) return null;
      const n = subset.length;
      const hits = subset.filter((l) => l.res === true).length;
      const base = makeBandRow(band.key, band.label, hits, n);
      const avgImplied = subset.reduce((s, l) => s + 1 / getBuildOrOdds(l), 0) / n;
      return {
        ...base,
        avgImplied,
        edge: base.hitRate - avgImplied,
      };
    })
    .filter((v): v is ResearchPriceBandRow => Boolean(v));

  const rules: Array<{ key: string; label: string; test: (l: ShadowLegLog) => boolean }> = [
    { key: 'all_5_5', label: 'All qualifying 5/5 legs', test: () => true },
    { key: 'streak_10_plus', label: 'Streak 10+ games', test: (l) => l.streak >= 10 },
    { key: 'cushion_125', label: 'Cushion >= 1.25x', test: (l) => l.avgDivLine >= 1.25 },
    { key: 'rested', label: 'Rested (non-B2B)', test: (l) => !l.b2b },
    { key: 'soft_def', label: 'Soft opp defence (+5%+)', test: (l) => l.oppDef != null && l.oppDef >= 5 },
  ];

  const roiByRule: ResearchRuleRoiRow[] = rules
    .map((rule) => {
      const subset = priced.filter(rule.test);
      if (!subset.length) return null;
      const n = subset.length;
      const hits = subset.filter((l) => l.res === true).length;
      const profit = subset.reduce((sum, l) => sum + (l.res === true ? getBuildOrOdds(l) - 1 : -1), 0);
      return {
        key: rule.key,
        label: rule.label,
        n,
        hits,
        hitRate: hits / n,
        staked: n,
        profit: Number(profit.toFixed(2)),
        roiPct: Number(((profit / n) * 100).toFixed(1)),
        lowSample: n < 30,
      };
    })
    .filter((v): v is ResearchRuleRoiRow => Boolean(v));

  return {
    totalSettled: settled.length,
    pricedCount: priced.length,
    closingCount: closingLegs.length,
    clvCount: clvLegs.length,
    coveragePct: settled.length ? Number(((100 * priced.length) / settled.length).toFixed(1)) : 0,
    closingCoveragePct: settled.length ? Number(((100 * closingLegs.length) / settled.length).toFixed(1)) : 0,
    avgClv,
    avgEdge,
    preMatchEdgeCount: preMatchEdgeLegs.length,
    byPriceBand,
    roiByRule,
  };
}

export function aggregateBacktestResults(
  candidates: BacktestCandidate[],
  shadowLogs: ShadowLegLog[],
  meta: { todayDay: string; teamsCovered: number; durationMs: number }
): ResearchAggregateDoc {
  const totalCandidates = candidates.length;
  const totalHits = candidates.filter((c) => c.hit).length;
  const baselineHitRate = totalCandidates > 0 ? totalHits / totalCandidates : 0;
  const baseCi = wilson95(totalHits, totalCandidates);

  const streakBands = groupIntoBands(
    candidates,
    [
      { key: '5', label: '5 in a row (exact)' },
      { key: '6_7', label: '6 to 7 in a row' },
      { key: '8_9', label: '8 to 9 in a row' },
      { key: '10_14', label: '10 to 14 in a row' },
      { key: '15_20', label: '15 to 20 in a row' },
    ],
    (c) => (c.streak <= 5 ? '5' : c.streak <= 7 ? '6_7' : c.streak <= 9 ? '8_9' : c.streak <= 14 ? '10_14' : '15_20')
  );

  const cushionBands = groupIntoBands(
    candidates,
    [
      { key: 'lt_115', label: 'Under 1.15x' },
      { key: '115_129', label: '1.15x to 1.29x' },
      { key: '130_149', label: '1.30x to 1.49x' },
      { key: '150_plus', label: '1.50x and over' },
    ],
    (c) => (c.cushion < 1.15 ? 'lt_115' : c.cushion < 1.3 ? '115_129' : c.cushion < 1.5 ? '130_149' : '150_plus')
  );

  const statBands = groupIntoBands(
    candidates,
    [
      { key: 'PTS', label: 'PTS (10-25)' },
      { key: 'REB', label: 'REB (2-8)' },
      { key: 'AST', label: 'AST (2-8)' },
      { key: '3PM', label: '3PM (1-3)' },
      { key: 'BLK', label: 'BLK (1-3)' },
      { key: 'STL', label: 'STL (1-3)' },
    ],
    (c) => c.stat
  );

  const lineSizeBands = groupIntoBands(
    candidates,
    [
      { key: 'low', label: 'Low line (PTS 10-14, AST/REB 2-3, 3PM/BLK/STL 1)' },
      { key: 'mid', label: 'Mid line (PTS 15-19, AST/REB 4-5, 3PM/BLK/STL 2)' },
      { key: 'high', label: 'High line (PTS 20-25, AST/REB 6-8, 3PM/BLK/STL 3)' },
    ],
    (c) => {
      if (c.stat === 'PTS') return c.line <= 14 ? 'low' : c.line <= 19 ? 'mid' : 'high';
      if (c.stat === '3PM' || c.stat === 'BLK' || c.stat === 'STL') return c.line <= 1 ? 'low' : c.line === 2 ? 'mid' : 'high';
      return c.line <= 3 ? 'low' : c.line <= 5 ? 'mid' : 'high';
    }
  );

  const minutesBands = groupIntoBands(
    candidates,
    [
      { key: 'lt_22', label: 'Under 22 min avg' },
      { key: '22_29', label: '22 to 29 min avg' },
      { key: '30_34', label: '30 to 34 min avg' },
      { key: '35_plus', label: '35+ min avg' },
    ],
    (c) => (c.avgMin5 < 22 ? 'lt_22' : c.avgMin5 < 30 ? '22_29' : c.avgMin5 < 35 ? '30_34' : '35_plus')
  );

  const b2bBands = groupIntoBands(
    candidates,
    [
      { key: 'rested', label: 'Rested (non-B2B)' },
      { key: 'b2b', label: 'Back-to-back (B2B)' },
    ],
    (c) => (c.b2b ? 'b2b' : 'rested')
  );

  const oppDefBands = groupIntoBands(
    candidates,
    [
      { key: 'tough', label: 'Tough defence (<= 0.95x)' },
      { key: 'avg', label: 'Average defence (0.96x-1.04x)' },
      { key: 'soft', label: 'Soft defence (>= 1.05x)' },
      { key: 'unknown', label: 'Insufficient opp history (< 3g)' },
    ],
    (c) =>
      c.oppDef == null
        ? 'unknown'
        : c.oppDef <= 0.95
          ? 'tough'
          : c.oppDef >= 1.05
            ? 'soft'
            : 'avg'
  );

  // Same-date comparison vs shadow-logged 5/5 legs
  const settledShadow = shadowLogs.filter((l) => (l.res === true || l.res === false) && l.start);
  const shadowDates = new Set(settledShadow.map((l) => auDayFromIso(l.start)));
  const sameDateBacktest = candidates.filter((c) => shadowDates.has(c.day));
  const btHits = sameDateBacktest.filter((c) => c.hit).length;
  const shHits = settledShadow.filter((l) => l.res === true).length;
  const btRate = sameDateBacktest.length ? btHits / sameDateBacktest.length : null;
  const shRate = settledShadow.length ? shHits / settledShadow.length : null;

  return {
    docId: 'daily',
    day: meta.todayDay,
    generatedAt: Date.now(),
    durationMs: meta.durationMs,
    teamsCovered: meta.teamsCovered,
    totalCandidates,
    totalHits,
    baselineHitRate,
    baselineCiLow: baseCi.ciLow,
    baselineCiHigh: baseCi.ciHigh,
    noteBaseRate: 'base rate, without out-player filtering',
    noteHistoricalPrices:
      'There are no historical bookmaker prices, so the backtest shows hit rates only, not profit.',
    bands: {
      streak: streakBands,
      cushion: cushionBands,
      stat: statBands,
      lineSize: lineSizeBands,
      minutes: minutesBands,
      b2b: b2bBands,
      oppDef: oppDefBands,
    },
    sameDateComparison: {
      datesCount: shadowDates.size,
      backtestN: sameDateBacktest.length,
      backtestHitRate: btRate,
      shadowN: settledShadow.length,
      shadowHitRate: shRate,
      diffPoints:
        btRate != null && shRate != null ? Number(((btRate - shRate) * 100).toFixed(2)) : null,
    },
    prices: computeResearchPricesSummary(shadowLogs),
  };
}

export function buildBacktestCandidatesCsv(candidates: BacktestCandidate[]): string {
  const q = (v: unknown) => {
    const raw = String(v == null ? '' : v);
    const neutralized =
      /^[=+\-@\t\r]/.test(raw) && !/^-\d+(\.\d+)?$/.test(raw) ? `'${raw}` : raw;
    return `"${neutralized.replace(/"/g, '""')}"`;
  };
  const rows: Array<Array<unknown>> = [
    [
      'Date',
      'Day AU',
      'Event ID',
      'Team',
      'Opponent',
      'Home/Away',
      'B2B',
      'Player ID',
      'Player',
      'Stat',
      'Line',
      'Actual',
      'Hit',
      'Streak',
      'Avg Last 5',
      'Avg Last 10',
      'Cushion',
      'Weakest Last 5',
      'Avg Min Last 5',
      'Min Volatility',
      'Opp Def Ratio',
    ],
  ];

  for (const c of candidates) {
    rows.push([
      c.date,
      c.day,
      c.eid,
      c.teamAbbr,
      c.oppAbbr,
      c.homeAway,
      c.b2b ? 'Yes' : 'No',
      c.pid,
      c.name,
      c.stat,
      c.line,
      c.actual,
      c.hit ? '1' : '0',
      c.streak,
      c.avg5.toFixed(2),
      c.avg10.toFixed(2),
      c.cushion.toFixed(3),
      c.weakest5,
      c.avgMin5.toFixed(1),
      c.minVolatility.toFixed(2),
      c.oppDef != null ? c.oppDef.toFixed(4) : '',
    ]);
  }

  return rows.map((r) => r.map(q).join(',')).join('\n');
}
