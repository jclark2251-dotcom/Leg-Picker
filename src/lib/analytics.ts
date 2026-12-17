import {
  CandidateLeg,
  GameContext,
  MultiSlip,
  SavedBet,
  SavedLeg,
  StatKey,
  TeamInfo,
} from '../types';
import { addDays, AU_TZ, auDay, betDay } from './dates';
import {
  clampMaxLegs,
  getActiveBets,
  getMaxLegs,
  getStakePct,
  getStartingBankroll,
  isConfSizeOn,
  isLearnOn,
} from './storage';

export function marginOf(c: CandidateLeg): number {
  return Math.min(...c.n, ...c.w) / c.sel;
}

export function avgDivLineOf(c: Pick<CandidateLeg, 'n' | 'sel'>): number {
  if (!c.sel || !c.n?.length) return 0;
  const avg = c.n.reduce((sum, v) => sum + v, 0) / c.n.length;
  return avg / c.sel;
}

/**
 * Strictly pre-match leg probability estimate using only historical pre-tip logs.
 * Zero outcome leakage: never reads settlement results, actual boxscores, or closing prices.
 */
export function computePreMatchModelProb(input: {
  v?: number[];
  last10?: number[];
  last5?: number[];
  withoutValues?: number[];
  woOn?: boolean;
  line: number;
}): number {
  const sample =
    input.v && input.v.length > 0
      ? input.v
      : input.last10 && input.last10.length > 0
        ? input.last10
        : input.last5 || [];

  // Every candidate leg is pre-filtered on last5 = 5/5 (>= line). Using all 20 games directly
  // double-counts the selection event (biasing noisy 50% props up toward ~67%) while a heavy
  // prior toward 0.76 pulls 95% favorites down below bookmaker implied probabilities.
  // When the first 5 games are all hits, evaluate the unconditioned prior window (sample.slice(5))
  // with a modest Beta(1.9, 0.6) prior centered at the 76% empirical 5/5 candidate baseline.
  const isConditioned5of5 =
    sample.length >= 5 && sample.slice(0, 5).every((val) => val >= input.line);
  const evalSample = isConditioned5of5 ? sample.slice(5) : sample;
  const total = evalSample.length;
  const hits = evalSample.filter((val) => val >= input.line).length;
  let prob = total > 0 ? (hits + 1.9) / (total + 2.5) : 0.76;

  if (input.woOn && input.withoutValues && input.withoutValues.length >= 3) {
    const woTotal = input.withoutValues.length;
    const woHits = input.withoutValues.filter((val) => val >= input.line).length;
    const isConditionedWo = woTotal <= 5 && woHits === woTotal;
    if (!isConditionedWo) {
      const woProb = (woHits + 1.9) / (woTotal + 2.5);
      prob = 0.85 * prob + 0.15 * woProb;
    }
  }

  const clamped = Math.max(0.05, Math.min(0.96, prob));
  return Math.round(clamped * 10000) / 10000;
}

export type PriceBandKey = '120_139' | '140_169' | '170_plus' | 'under_120' | 'unpriced';

export const PRICE_BAND_META: Array<{ key: PriceBandKey; label: string }> = [
  { key: '120_139', label: '$1.20 to $1.39' },
  { key: '140_169', label: '$1.40 to $1.69' },
  { key: '170_plus', label: '$1.70 and over' },
  { key: 'under_120', label: 'Under $1.20' },
  { key: 'unpriced', label: 'Unpriced' },
];

export function priceBandOf(odds?: number | null): PriceBandKey {
  if (odds == null || !(odds > 0)) return 'unpriced';
  if (odds < 1.2) return 'under_120';
  if (odds < 1.4) return '120_139';
  if (odds < 1.7) return '140_169';
  return '170_plus';
}

export function priceBandOrder(odds?: number | null): number {
  const key = priceBandOf(odds);
  return PRICE_BAND_META.findIndex((b) => b.key === key);
}

export function compareLegsWithinBand(a: CandidateLeg, b: CandidateLeg): number {
  const cushionDiff = avgDivLineOf(b) - avgDivLineOf(a);
  if (Math.abs(cushionDiff) > 1e-6) return cushionDiff;
  const streakDiff = streakOf(b) - streakOf(a);
  if (streakDiff !== 0) return streakDiff;
  return marginOf(b) - marginOf(a);
}

export function compareLegsByPriceBandAndCushion(a: CandidateLeg, b: CandidateLeg): number {
  const bandDiff = priceBandOrder(a.odds) - priceBandOrder(b.odds);
  if (bandDiff !== 0) return bandDiff;
  return compareLegsWithinBand(a, b);
}

export function streakOf(c: CandidateLeg): number {
  let k = 0;
  const v = c.v || [];
  while (k < v.length && v[k] >= c.sel) k++;
  return k;
}

export const plOf = (x: SavedBet): number =>
  x.status === 'won' ? x.stake * (x.odds - 1) : x.status === 'lost' ? -x.stake : 0;

export function recalculateBetOdds(legs: SavedLeg[], fallbackOdds: number): number {
  const liveLegs = legs.filter((l) => l.res !== 'void');
  if (!liveLegs.length) return 1.0;
  if (liveLegs.length === legs.length) return fallbackOdds;
  const activeProduct = liveLegs.reduce((acc, l) => acc * (Number(l.odds) > 1 ? Number(l.odds) : 1), 1);
  return Math.max(1.01, parseFloat(activeProduct.toFixed(2)));
}

export function getMoneySummary(bets: SavedBet[]): { bal: number; risk: number } {
  let pl = 0;
  let risk = 0;
  bets.forEach((x) => {
    if (x.status === 'won') pl += x.stake * (x.odds - 1);
    else if (x.status === 'lost') pl -= x.stake;
    else if (x.status === 'pending') risk += x.stake;
  });
  return { bal: getStartingBankroll() + pl, risk };
}

export function getSettledSorted(bets: SavedBet[]): SavedBet[] {
  return bets
    .filter((x) => x.status === 'won' || x.status === 'lost' || x.status === 'void')
    .sort((a, b) => new Date(a.start || a.id).getTime() - new Date(b.start || b.id).getTime());
}

export interface BankrollPoint {
  idx: number;
  v: number;
  delta: number;
  day: string;
  label: string;
  fullDate: string;
  game: string;
  status: 'start' | 'won' | 'lost' | 'void';
  stake: number;
  odds: number;
}

export function getBankrollTimeline(bets: SavedBet[]): BankrollPoint[] {
  const startBal = getStartingBankroll();
  let bal = startBal;
  const shortFmt = new Intl.DateTimeFormat('en-AU', {
    timeZone: AU_TZ,
    day: 'numeric',
    month: 'short',
  });
  const fullFmt = new Intl.DateTimeFormat('en-AU', {
    timeZone: AU_TZ,
    weekday: 'short',
    day: 'numeric',
    month: 'short',
    year: 'numeric',
  });

  const settled = getSettledSorted(bets);
  const firstDay = settled[0] ? betDay(settled[0].start, settled[0].id) : auDay(new Date());

  const pts: BankrollPoint[] = [
    {
      idx: 0,
      v: Number(bal.toFixed(2)),
      delta: 0,
      day: firstDay,
      label: 'Start',
      fullDate: 'Starting bankroll',
      game: 'Starting bankroll',
      status: 'start',
      stake: 0,
      odds: 0,
    },
  ];

  settled.forEach((x, i) => {
    const delta = plOf(x);
    bal += delta;
    const dt = new Date(x.start || x.id);
    const validDate = !Number.isNaN(dt.getTime()) ? dt : new Date(x.id);
    pts.push({
      idx: i + 1,
      v: Number(bal.toFixed(2)),
      delta: Number(delta.toFixed(2)),
      day: betDay(x.start, x.id),
      label: shortFmt.format(validDate),
      fullDate: fullFmt.format(validDate),
      game: x.game || 'Multi',
      status: x.status === 'won' || x.status === 'lost' || x.status === 'void' ? x.status : 'void',
      stake: x.stake,
      odds: x.odds,
    });
  });

  return pts;
}

export function getBalancePoints(bets: SavedBet[]): Array<{ v: number }> {
  return getBankrollTimeline(bets).map((p) => ({ v: p.v }));
}

export function getRunStats(settled: SavedBet[]): {
  bw: number;
  bl: number;
  dd: number;
  best: { p: number } | null;
  worst: { p: number } | null;
} {
  let w = 0;
  let l = 0;
  let bw = 0;
  let bl = 0;
  let bal = 0;
  let peak = 0;
  let dd = 0;
  let best: { p: number } | null = null;
  let worst: { p: number } | null = null;

  settled.forEach((x) => {
    const p = plOf(x);
    bal += p;
    peak = Math.max(peak, bal);
    dd = Math.max(dd, peak - bal);
    if (x.status === 'won') {
      w++;
      l = 0;
      bw = Math.max(bw, w);
      if (!best || p > best.p) best = { p };
    } else if (x.status === 'lost') {
      l++;
      w = 0;
      bl = Math.max(bl, l);
      if (!worst || p < worst.p) worst = { p };
    }
    // Note: status === 'void' is a refund/push and does not increment loss streaks
  });
  return { bw, bl, dd, best, worst };
}

export function buildPlayerStatHistory(bets: SavedBet[]): Record<string, { n: number; w: number }> {
  const H: Record<string, { n: number; w: number }> = {};
  bets.forEach((x) =>
    x.legs.forEach((l) => {
      if (l.res !== true && l.res !== false) return;
      const key = `${l.pid}|${l.stat}`;
      const h = H[key] || (H[key] = { n: 0, w: 0 });
      h.n++;
      if (l.res) h.w++;
    })
  );
  return H;
}

const OLAB = ['Legs priced $1.20 to $1.39', 'Legs priced $1.40 to $1.69', 'Legs priced $1.70 and over'];
const KLAB = ['Streak under 6', 'Streak 6 to 9', 'Streak 10 to 14', 'Streak 15 or more'];
const MLAB = ['Margin under 1.15x', 'Margin 1.15x to 1.39x', 'Margin 1.4x to 1.79x', 'Margin 1.8x and over'];
const ob = (o: number) => (o < 1.4 ? 0 : o < 1.7 ? 1 : 2);
const kb = (k: number) => (k < 6 ? 0 : k < 10 ? 1 : k < 15 ? 2 : 3);
const mb = (m: number) => (m < 1.15 ? 0 : m < 1.4 ? 1 : m < 1.8 ? 2 : 3);

export function legKeys(
  l: { stat: StatKey; odds?: number | null },
  k?: number | null,
  m?: number | null
): Array<[string, string]> {
  const a: Array<[string, string]> = [[`stat|${l.stat}`, `${l.stat} legs`]];
  if (l.odds != null && l.odds > 0) a.push([`odds|${ob(l.odds)}`, OLAB[ob(l.odds)]]);
  if (k != null) a.push([`streak|${kb(k)}`, KLAB[kb(k)]]);
  if (m != null) a.push([`margin|${mb(m)}`, MLAB[mb(m)]]);
  return a;
}

export interface InsightRow {
  k: string;
  lab: string;
  n: number;
  hit: number;
  imp: number;
  e: number;
}

export interface InsightsResult {
  map: Record<string, InsightRow>;
  bad: InsightRow[];
  good: InsightRow[];
}

export function computeInsights(bets: SavedBet[]): InsightsResult {
  const Gs: Record<string, { lab: string; n: number; w: number; imp: number }> = {};
  const P: Record<string, { lab: string; n: number; w: number; imp: number }> = {};

  bets.forEach((x) =>
    x.legs.forEach((l) => {
      if (l.res !== true && l.res !== false) return;
      legKeys(l, l.k, l.m).forEach(([k, lab]) => {
        const g = Gs[k] || (Gs[k] = { lab, n: 0, w: 0, imp: 0 });
        g.n++;
        if (l.res) g.w++;
        g.imp += 1 / l.odds;
      });
      const pk = `p|${l.pid}|${l.stat}`;
      const p = P[pk] || (P[pk] = { lab: `${l.name} ${l.stat}`, n: 0, w: 0, imp: 0 });
      p.n++;
      if (l.res) p.w++;
      p.imp += 1 / l.odds;
    })
  );

  const o: InsightsResult = { map: {}, bad: [], good: [] };
  const add = (
    k: string,
    g: { lab: string; n: number; w: number; imp: number },
    min: number,
    badE: number,
    goodE: number
  ) => {
    if (g.n < min) return;
    const e = g.w / g.n - g.imp / g.n;
    const r: InsightRow = {
      k,
      lab: g.lab,
      n: g.n,
      hit: Math.round((100 * g.w) / g.n),
      imp: Math.round((100 * g.imp) / g.n),
      e,
    };
    if (e <= badE) {
      o.bad.push(r);
      o.map[k] = r;
    } else if (e >= goodE) {
      o.good.push(r);
    }
  };

  Object.entries(Gs).forEach(([k, g]) => add(k, g, 8, -0.1, 0.08));
  Object.entries(P).forEach(([k, g]) => add(k, g, 4, -0.15, 0.15));
  o.bad.sort((a, b) => a.e - b.e);
  o.good.sort((a, b) => b.e - a.e);
  return o;
}

export function getCandidateFlags(c: CandidateLeg, ins: InsightsResult | null): InsightRow[] {
  if (!ins) return [];
  const ks = legKeys(c, c.v ? streakOf(c) : null, c.v ? marginOf(c) : null).map((x) => x[0]);
  ks.push(`p|${c.pid}|${c.stat}`);
  return ks.map((k) => ins.map[k]).filter((v): v is InsightRow => Boolean(v));
}

export function sgmFactor(bets: SavedBet[]): number {
  const r = bets.filter((x) => (x.calc || 0) > 0 && x.odds > 0).map((x) => x.odds / (x.calc || 1));
  return r.length < 3 ? 1 : Math.min(1, Math.max(0.6, r.reduce((a, b) => a + b, 0) / r.length));
}

export function targetPrice(bets: SavedBet[]): number {
  return 2.5 / sgmFactor(bets);
}

const clamp = (v: number, a: number, b: number) => Math.min(b, Math.max(a, v));

function resolveLegGameContext(
  c: CandidateLeg,
  teams: TeamInfo[],
  ctx: GameContext | null,
  teamsByGame?: Record<string, TeamInfo[]>,
  ctxByGame?: Record<string, GameContext>
): { legTeams: TeamInfo[]; legCtx: GameContext | null } {
  const legTeams = (c.eid && teamsByGame?.[c.eid]) || teams;
  const legCtx =
    (c.eid && ctxByGame?.[c.eid]) ||
    (!c.eid || legTeams.some((t) => t.abbr === c.team) ? ctx : null);
  return { legTeams, legCtx };
}

export function oppDefRatio(
  c: CandidateLeg,
  teams: TeamInfo[],
  ctx: GameContext | null,
  teamsByGame?: Record<string, TeamInfo[]>,
  ctxByGame?: Record<string, GameContext>
): number | null {
  const { legTeams, legCtx } = resolveLegGameContext(c, teams, ctx, teamsByGame, ctxByGame);
  if (!legCtx?.def) return null;
  const opp = legTeams.find((t) => t.abbr !== c.team)?.abbr;
  const d = opp && legCtx.def[opp]?.[c.stat];
  return d ? d.r : null;
}

export function legScore(
  c: CandidateLeg,
  teams: TeamInfo[],
  ctx: GameContext | null,
  ins: InsightsResult | null,
  teamsByGame?: Record<string, TeamInfo[]>,
  ctxByGame?: Record<string, GameContext>
): number {
  const { legTeams, legCtx } = resolveLegGameContext(c, teams, ctx, teamsByGame, ctxByGame);
  let sc = 55 * clamp((marginOf(c) - 1) / 0.6, 0, 1) + 30 * clamp((streakOf(c) - 5) / 10, 0, 1);
  if (c.small) sc -= 10;
  sc -= Math.min(30, 15 * getCandidateFlags(c, ins).length);
  if (c.inj && !/out/i.test(c.inj)) sc -= 10;
  const r = oppDefRatio(c, legTeams, legCtx);
  if (r != null) sc += r >= 1.05 ? 5 : r <= 0.95 ? -5 : 0;
  if (legCtx) {
    if (legCtx.b2b[c.team]) sc -= 5;
    if (legCtx.spread != null && legCtx.spread >= 10) sc -= 5;
  }
  return clamp(sc, 0, 100);
}

export function confidenceOf(
  legs: CandidateLeg[],
  teams: TeamInfo[],
  ctx: GameContext | null,
  ins: InsightsResult | null,
  teamsByGame?: Record<string, TeamInfo[]>,
  ctxByGame?: Record<string, GameContext>
): { score: number; tier: 'High' | 'Medium' | 'Low' } {
  const sc = legs.map((l) => legScore(l, teams, ctx, ins, teamsByGame, ctxByGame));
  const mean = sc.reduce((a, b) => a + b, 0) / sc.length;
  const score = 0.6 * mean + 0.4 * Math.min(...sc);
  return {
    score,
    tier: score >= 60 ? 'High' : score >= 35 ? 'Medium' : 'Low',
  };
}

export interface MultiWinProbResult {
  winPct: number;
  avgLegPct: number;
  perLeg: Array<{ hits: number; total: number; pct: number }>;
}

export function estimateMultiWinProb(legs: CandidateLeg[], bets: SavedBet[]): MultiWinProbResult {
  if (!legs.length) {
    return { winPct: 0, avgLegPct: 0, perLeg: [] };
  }

  const playerHist = buildPlayerStatHistory(bets);
  const perLeg: Array<{ hits: number; total: number; pct: number }> = [];
  let multiProb = 1;
  let sumLegRates = 0;

  legs.forEach((c) => {
    const sample = c.v && c.v.length > 0 ? c.v : c.n || [];
    const total = sample.length;
    const hits = sample.filter((val) => val >= c.sel).length;
    const rawRate = total > 0 ? hits / total : 0.7;
    const pLog = total > 0 ? (hits + 0.5) / (total + 1) : 0.7;

    const tracked = playerHist[`${c.pid}|${c.stat}`];
    let pLeg = pLog;
    if (tracked && tracked.n >= 2) {
      const pTracked = (tracked.w + 1) / (tracked.n + 2);
      const alpha = Math.min(0.25, tracked.n / (tracked.n + 8));
      pLeg = pLog * (1 - alpha) + pTracked * alpha;
    }

    perLeg.push({
      hits,
      total,
      pct: Math.round(rawRate * 100),
    });
    sumLegRates += rawRate;
    multiProb *= pLeg;
  });

  return {
    winPct: Math.max(1, Math.min(99, Math.round(multiProb * 100))),
    avgLegPct: Math.round((sumLegRates / legs.length) * 100),
    perLeg,
  };
}

export function stakeForMulti(
  legs: CandidateLeg[],
  totalMultis: number,
  bets: SavedBet[],
  teams: TeamInfo[],
  ctx: GameContext | null,
  ins: InsightsResult | null,
  teamsByGame?: Record<string, TeamInfo[]>,
  ctxByGame?: Record<string, GameContext>
): { stake: number; mult: number; cf: { score: number; tier: 'High' | 'Medium' | 'Low' } } | null {
  if (!getStartingBankroll()) return null;
  const bal = getMoneySummary(bets).bal;
  const cf = confidenceOf(legs, teams, ctx, ins, teamsByGame, ctxByGame);
  const pctVal = getStakePct();
  const base = (bal * pctVal) / 100 / (totalMultis || 1);
  const mult = isConfSizeOn() ? clamp(0.5 + (cf.score - 20) / 60, 0.5, 1.5) : 1;
  const cap = (bal * pctVal * 1.5) / 100;
  return {
    stake: Math.max(1, Math.round(Math.min(base * mult, cap))),
    mult,
    cf,
  };
}

function makeSingleMulti(
  pool: CandidateLeg[],
  relax: boolean,
  target: number,
  maxLegs: number
): MultiSlip | null {
  const cappedMax = clampMaxLegs(maxLegs);
  const s: CandidateLeg[] = [];
  const used = new Set<string>();
  let p = 1;
  for (const c of pool) {
    const co = Number(c.odds);
    if (!Number.isFinite(co) || co < 1.2) continue;
    if (s.length >= cappedMax) break;
    if (!relax && used.has(c.name)) continue;
    s.push(c);
    used.add(c.name);
    p *= co;
    if (s.length >= 3 && p >= target) break;
  }
  while (p < target && s.length) {
    const lo = s.reduce((a, b) => ((a.odds ?? 0) < (b.odds ?? 0) ? a : b));
    const rest = pool.filter(
      (c) =>
        Number(c.odds) >= 1.2 &&
        !s.includes(c) &&
        (relax || !s.some((x) => x !== lo && x.name === c.name))
    );
    if (!rest.length) break;
    const hi = rest.reduce((a, b) => ((a.odds ?? 0) > (b.odds ?? 0) ? a : b));
    if ((hi.odds ?? 0) <= (lo.odds ?? 0)) break;
    s[s.indexOf(lo)] = hi;
    p = s.reduce((a, c) => a * (Number(c.odds) || 1), 1);
  }
  return s.length >= 3 && s.every((c) => Number(c.odds) >= 1.2)
    ? { legs: s, total: p, same: new Set(s.map((c) => c.name)).size < s.length }
    : null;
}

export type CandidateExclusionCode =
  | 'unpriced'
  | 'below_min_odds'
  | 'ruled_out'
  | 'already_bet'
  | 'history_excluded';

export interface CandidateEvaluation {
  cand: CandidateLeg;
  eligible: boolean;
  exclusionCode?: CandidateExclusionCode;
  exclusionReason?: string;
  alreadyBet?: boolean;
  placementExclusionReason?: string;
  originalEligible?: boolean;
  originalExclusionReason?: string | null;
}

export interface AutoMultiBuildSummary {
  totalCandidates: number;
  pricedCount: number;
  unpricedCount: number;
  underMinOddsCount: number;
  ruledOutCount: number;
  alreadyBetCount: number;
  historyExcludedCount: number;
  eligibleCount: number;
  maxLegs: number;
  leftoverEligibleCount: number;
  multisBuilt: number;
  failureReason: string | null;
}

export interface AutoMultiBuildResult {
  multis: MultiSlip[];
  skippedCount: number;
  evaluations: CandidateEvaluation[];
  summary: AutoMultiBuildSummary;
}

export function buildAutoMultis(
  cands: CandidateLeg[],
  desiredCount: number | null | undefined,
  bets: SavedBet[],
  ins: InsightsResult | null,
  options?: { learnOverride?: boolean; buildTimestamp?: number; maxLegs?: number }
): AutoMultiBuildResult {
  const learn = options?.learnOverride !== undefined ? options.learnOverride : isLearnOn();
  const maxLegs = clampMaxLegs(options?.maxLegs ?? getMaxLegs());
  const target = targetPrice(bets);
  const buildTs = options?.buildTimestamp ?? Date.now();

  const usedByDay = new Map<string, Set<string>>();
  const usedByEid = new Map<string, Set<string>>();
  bets.forEach((x) => {
    if (x.del || x.status === 'void') return;
    x.legs.forEach((l) => {
      const d = auDay(new Date(l.start || x.start || x.id));
      let daySet = usedByDay.get(d);
      if (!daySet) {
        daySet = new Set<string>();
        usedByDay.set(d, daySet);
      }
      daySet.add(l.pid);
      const legEid = l.eid || x.eid;
      if (legEid) {
        let eidSet = usedByEid.get(legEid);
        if (!eidSet) {
          eidSet = new Set<string>();
          usedByEid.set(legEid, eidSet);
        }
        eidSet.add(l.pid);
      }
    });
  });

  const evaluations: CandidateEvaluation[] = [];
  const eligiblePool: CandidateLeg[] = [];
  let pricedCount = 0;
  let unpricedCount = 0;
  let underMinOddsCount = 0;
  let ruledOutCount = 0;
  let alreadyBetCount = 0;
  let historyExcludedCount = 0;

  for (const c of cands) {
    const rawOdds = c.odds != null ? Number(c.odds) : NaN;
    const hasPrice = Number.isFinite(rawOdds) && rawOdds > 0;
    if (!hasPrice) {
      unpricedCount++;
      evaluations.push({
        cand: c,
        eligible: false,
        exclusionCode: 'unpriced',
        exclusionReason: 'Unpriced (no bookmaker or manual odds)',
      });
      continue;
    }

    if (rawOdds < 1.2) {
      underMinOddsCount++;
      evaluations.push({
        cand: c,
        eligible: false,
        exclusionCode: 'below_min_odds',
        exclusionReason: `Odds $${rawOdds.toFixed(2)} below $1.20 minimum`,
      });
      continue;
    }

    pricedCount++;

    if (/\b(out|susp)\b/i.test(c.inj || '')) {
      ruledOutCount++;
      evaluations.push({
        cand: c,
        eligible: false,
        exclusionCode: 'ruled_out',
        exclusionReason: `Player status: ${c.inj || 'Out'}`,
      });
      continue;
    }

    const candDay = auDay(c.start ? new Date(c.start) : new Date());
    const alreadyInSavedBet =
      Boolean(usedByDay.get(candDay)?.has(c.pid)) ||
      Boolean(c.eid && usedByEid.get(c.eid)?.has(c.pid));
    if (alreadyInSavedBet) {
      alreadyBetCount++;
      const flags = learn ? getCandidateFlags(c, ins) : [];
      const originalEligible = flags.length === 0;
      const originalExclusionReason =
        flags.length > 0 ? `History filter: ${flags.map((f) => f.lab).join(', ')}` : null;
      const placementReason = 'Player already included in a saved bet on this slate';
      evaluations.push({
        cand: c,
        eligible: false,
        exclusionCode: 'already_bet',
        exclusionReason: placementReason,
        alreadyBet: true,
        placementExclusionReason: placementReason,
        originalEligible,
        originalExclusionReason,
      });
      continue;
    }

    const flags = learn ? getCandidateFlags(c, ins) : [];
    if (flags.length > 0) {
      historyExcludedCount++;
      evaluations.push({
        cand: c,
        eligible: false,
        exclusionCode: 'history_excluded',
        exclusionReason: `History filter: ${flags.map((f) => f.lab).join(', ')}`,
      });
      continue;
    }

    evaluations.push({ cand: c, eligible: true });
    eligiblePool.push(c);
  }

  eligiblePool.sort(
    (a, b) =>
      Number(Boolean(a.small)) - Number(Boolean(b.small)) ||
      Math.round(marginOf(b) * 20) - Math.round(marginOf(a) * 20) ||
      streakOf(b) - streakOf(a) ||
      marginOf(b) - marginOf(a)
  );

  const maxCount =
    typeof desiredCount === 'number' && Number.isFinite(desiredCount) && desiredCount > 0
      ? Math.floor(desiredCount)
      : Number.POSITIVE_INFINITY;
  const multis: MultiSlip[] = [];
  const legKeyOf = (c: CandidateLeg) => `${c.eid || ''}|${c.pid}|${c.stat}|${c.sel}`;
  let remaining = [...eligiblePool];

  while (multis.length < maxCount && remaining.length >= 3) {
    const m =
      makeSingleMulti(remaining, false, target, maxLegs) ||
      makeSingleMulti(remaining, true, target, maxLegs);
    if (!m) break;
    const suggestedMultiId = `sm_${buildTs}_${multis.length + 1}`;
    multis.push({ ...m, suggestedMultiId });
    const usedLegKeys = new Set(m.legs.map(legKeyOf));
    remaining = remaining.filter((c) => !m.legs.includes(c) && !usedLegKeys.has(legKeyOf(c)));
  }

  // Fallback check: if >=3 eligible legs exist and no multi was built on iteration 1,
  // build from eligiblePool directly so 3 eligible legs always produce a 3-leg multi.
  if (multis.length === 0 && eligiblePool.length >= 3 && maxCount >= 1) {
    const emergency =
      makeSingleMulti(eligiblePool, false, target, maxLegs) ||
      makeSingleMulti(eligiblePool, true, target, maxLegs);
    if (emergency) {
      multis.push({ ...emergency, suggestedMultiId: `sm_${buildTs}_1` });
      const usedEmergencyKeys = new Set(emergency.legs.map(legKeyOf));
      remaining = eligiblePool.filter(
        (c) => !emergency.legs.includes(c) && !usedEmergencyKeys.has(legKeyOf(c))
      );
    }
  }

  let failureReason: string | null = null;
  if (multis.length === 0) {
    const parts: string[] = [];
    if (pricedCount === 0) {
      parts.push('No legs are priced at $1.20 or more');
    } else {
      parts.push(`${pricedCount} leg${pricedCount === 1 ? '' : 's'} priced at $1.20+`);
    }
    if (underMinOddsCount > 0) parts.push(`${underMinOddsCount} under $1.20`);
    if (historyExcludedCount > 0) parts.push(`${historyExcludedCount} excluded by history filter`);
    if (alreadyBetCount > 0) parts.push(`${alreadyBetCount} already in a saved bet on this slate`);
    if (ruledOutCount > 0) parts.push(`${ruledOutCount} ruled out`);
    if (unpricedCount > 0) parts.push(`${unpricedCount} unpriced`);
    failureReason = `${parts.join(' · ')}. ${eligiblePool.length} eligible leg${eligiblePool.length === 1 ? '' : 's'} available (a multi needs at least 3).`;
  }

  return {
    multis,
    skippedCount: historyExcludedCount,
    evaluations,
    summary: {
      totalCandidates: cands.length,
      pricedCount,
      unpricedCount,
      underMinOddsCount,
      ruledOutCount,
      alreadyBetCount,
      historyExcludedCount,
      eligibleCount: eligiblePool.length,
      maxLegs,
      leftoverEligibleCount: remaining.length,
      multisBuilt: multis.length,
      failureReason,
    },
  };
}

export interface WeekSummary {
  ws: string;
  we: string;
  bets: SavedBet[];
  st: SavedBet[];
  won: number;
  staked: number;
  pl: number;
  legs: SavedLeg[];
  gs: Array<{ lab: string; n: number; hit: number; imp: number; e: number }>;
  pend: number;
}

export function getWeekData(ws: string, allBets: SavedBet[]): WeekSummary {
  const we = addDays(ws, 6);
  const bets = allBets.filter((x) => {
    const d = betDay(x.start, x.id);
    return d >= ws && d <= we;
  });
  const st = bets.filter((x) => x.status === 'won' || x.status === 'lost' || x.status === 'void');
  const legs: SavedLeg[] = [];
  bets.forEach((x) =>
    x.legs.forEach((l) => {
      if (l.res === true || l.res === false) legs.push(l);
    })
  );
  const grp: Record<string, { lab: string; n: number; w: number; i: number }> = {};
  legs.forEach((l) =>
    legKeys(l, l.k, l.m)
      .slice(0, 2)
      .forEach(([k, lab]) => {
        const g = grp[k] || (grp[k] = { lab, n: 0, w: 0, i: 0 });
        g.n++;
        if (l.res) g.w++;
        g.i += 1 / l.odds;
      })
  );
  const gs = Object.values(grp)
    .filter((g) => g.n >= 3)
    .map((g) => ({ lab: g.lab, n: g.n, hit: g.w / g.n, imp: g.i / g.n, e: g.w / g.n - g.i / g.n }))
    .sort((a, b) => b.e - a.e);

  return {
    ws,
    we,
    bets,
    st,
    won: st.filter((x) => x.status === 'won').length,
    staked: st.filter((x) => x.status !== 'void').reduce((a, x) => a + x.stake, 0),
    pl: st.reduce((a, x) => a + plOf(x), 0),
    legs,
    gs,
    pend: bets.filter((x) => x.status === 'pending').length,
  };
}

export function buildBetsCsv(bets: SavedBet[]): string | null {
  const q = (v: unknown) => {
    const raw = String(v == null ? '' : v);
    const neutralized =
      /^[=+\-@\t\r]/.test(raw) && !/^-\d+(\.\d+)?$/.test(raw) ? `'${raw}` : raw;
    return `"${neutralized.replace(/"/g, '""')}"`;
  };
  const rows: Array<Array<unknown>> = [
    ['Date', 'Game', 'Status', 'Stake', 'Odds', 'Profit', 'Player', 'Stat', 'Line', 'Leg odds', 'Leg result', 'Actual', 'Streak', 'Margin', 'Miss reason', 'Actual min'],
  ];
  bets
    .slice()
    .reverse()
    .forEach((x) => {
      const pr = plOf(x);
      x.legs.forEach((l, i) =>
        rows.push([
          auDay(new Date(x.start || x.id)),
          x.game,
          x.status,
          i ? '' : x.stake,
          i ? '' : x.odds,
          i ? '' : pr.toFixed(2),
          l.name,
          l.stat,
          l.line,
          l.odds > 0 ? l.odds : '',
          l.res === true ? 'hit' : l.res === false ? 'miss' : l.res === 'void' ? 'void' : 'pending',
          l.act ?? '',
          l.k ?? '',
          l.m ?? '',
          l.missReason ?? '',
          l.actMin ?? '',
        ])
      );
    });
  if (rows.length === 1) return null;
  return rows.map((r) => r.map(q).join(',')).join('\n');
}

export interface SharedBetOverlap {
  betId: number | string;
  game: string;
  status: string;
  sharedLabels: string[];
  isSameBatch?: boolean;
}

export interface DuplicatePlayerWarning {
  name: string;
  count: number;
  legs: string[];
}

export interface PreSaveBetWarnings {
  duplicatePlayers: DuplicatePlayerWarning[];
  sharedBets: SharedBetOverlap[];
  hasWarning: boolean;
}

export function analyzePreSaveWarnings(
  legs: CandidateLeg[],
  savedBets: SavedBet[],
  otherBatchSlips?: Array<{ label: string; legs: CandidateLeg[] }>
): PreSaveBetWarnings {
  const byPlayer = new Map<string, { name: string; legs: string[] }>();
  for (const c of legs) {
    const pKey = c.pid ? `id:${c.pid}` : `nm:${c.name.toLowerCase().trim()}`;
    const label = `${c.stat} ${c.sel}+`;
    const prev = byPlayer.get(pKey);
    if (prev) prev.legs.push(label);
    else byPlayer.set(pKey, { name: c.name, legs: [label] });
  }
  const duplicatePlayers: DuplicatePlayerWarning[] = [];
  for (const entry of byPlayer.values()) {
    if (entry.legs.length >= 2) {
      duplicatePlayers.push({
        name: entry.name,
        count: entry.legs.length,
        legs: entry.legs,
      });
    }
  }

  const sameLeg = (
    cand: CandidateLeg,
    other: { pid?: string; name: string; stat: string; line: number; eid?: string }
  ) => {
    const playerMatch =
      cand.pid && other.pid
        ? cand.pid === other.pid
        : cand.name.toLowerCase().trim() === other.name.toLowerCase().trim();
    if (!playerMatch) return false;
    if (cand.stat !== other.stat || cand.sel !== other.line) return false;
    if (cand.eid && other.eid && cand.eid !== other.eid) return false;
    return true;
  };

  const sharedBets: SharedBetOverlap[] = [];
  for (const bet of savedBets) {
    if (bet.del) continue;
    const sharedLabels: string[] = [];
    for (const c of legs) {
      const matched = (bet.legs || []).some((bl) =>
        sameLeg(c, {
          pid: bl.pid,
          name: bl.name,
          stat: bl.stat,
          line: bl.line,
          eid: bl.eid || bet.eid,
        })
      );
      if (matched) {
        sharedLabels.push(`${c.name} ${c.stat} ${c.sel}+`);
      }
    }
    if (sharedLabels.length >= 2) {
      sharedBets.push({
        betId: bet.id,
        game: bet.game,
        status: bet.status,
        sharedLabels,
      });
    }
  }

  for (const other of otherBatchSlips || []) {
    const sharedLabels: string[] = [];
    for (const c of legs) {
      const matched = other.legs.some((ol) =>
        sameLeg(c, {
          pid: ol.pid,
          name: ol.name,
          stat: ol.stat,
          line: ol.sel,
          eid: ol.eid,
        })
      );
      if (matched) {
        sharedLabels.push(`${c.name} ${c.stat} ${c.sel}+`);
      }
    }
    if (sharedLabels.length >= 2) {
      sharedBets.push({
        betId: other.label,
        game: other.label,
        status: 'in this slip batch',
        sharedLabels,
        isSameBatch: true,
      });
    }
  }

  return {
    duplicatePlayers,
    sharedBets,
    hasWarning: duplicatePlayers.length > 0 || sharedBets.length > 0,
  };
}


