export type StatKey = 'PTS' | 'AST' | 'REB' | '3PM' | 'BLK' | 'STL';

export const RANGES: Record<StatKey, [number, number]> = {
  PTS: [10, 25],
  AST: [2, 8],
  REB: [2, 8],
  '3PM': [1, 3],
  BLK: [1, 3],
  STL: [1, 3],
};

export const STAT_KEYS: StatKey[] = ['PTS', 'AST', 'REB', '3PM', 'BLK', 'STL'];

export type MissReason = 'low_minutes' | 'blowout' | 'foul_trouble' | 'close_miss' | 'just_missed';

export interface PlayerInfo {
  id: string;
  name: string;
  st: string;
}

export interface TeamInfo {
  id: string;
  abbr: string;
  name: string;
  players: PlayerInfo[];
}

export interface GameEvent {
  id: string;
  shortName: string;
  date: string;
  teams: TeamInfo[];
  completed: boolean;
  live: boolean;
}

export interface GameLogEntry {
  id: string;
  d: string;
  MIN: number;
  PTS: number;
  AST: number;
  REB: number;
  '3PM': number;
  BLK: number;
  STL: number;
  PF?: number;
  homeAway?: 'home' | 'away';
  oppId?: string;
  oppAbbr?: string;
}

export interface CandidateLeg {
  pid: string;
  name: string;
  team: string;
  stat: StatKey;
  lines: number[];
  sel: number;
  n: number[];
  w: number[];
  woOn: boolean;
  small: boolean;
  inj: string;
  v: number[];
  odds: number | null;
  offered?: boolean;
  prices?: Record<number, number>;
  avgMin5?: number;
  pick?: boolean;
  eid?: string;
  game?: string;
  start?: string;
}

export interface MultiSlip {
  legs: CandidateLeg[];
  total: number;
  same: boolean;
  manual?: boolean;
}

export interface SavedLeg {
  pid: string;
  name: string;
  stat: StatKey;
  line: number;
  odds: number;
  res: boolean | 'void' | null;
  act?: number | null;
  k?: number;
  m?: number;
  avgMin?: number;
  missReason?: MissReason;
  actMin?: number;
  fouls?: number;
  gameMargin?: number;
  eid?: string;
  game?: string;
  start?: string;
}

export interface SavedBet {
  id: number;
  upd?: number;
  game: string;
  eid?: string;
  start?: string;
  stake: number;
  odds: number;
  status: 'pending' | 'won' | 'lost' | 'void';
  calc?: number;
  conf?: number;
  del?: boolean;
  legs: SavedLeg[];
}

export interface BoxPlayerStat {
  dnp: boolean;
  MIN?: number;
  PF?: number;
  PTS: number;
  AST: number;
  REB: number;
  '3PM': number;
  BLK: number;
  STL: number;
}

export interface BoxScoreResult {
  done: boolean;
  m: Record<string, BoxPlayerStat>;
  state: string;
  detail: string;
  score: string;
  margin?: number;
}

export interface DefenseStat {
  v: number;
  r: number;
}

export type TeamDefenseMap = Record<string, { n: number } & Record<StatKey, DefenseStat>>;

export interface GameContext {
  b2b: Record<string, boolean>;
  spread: number | null;
  fav: string;
  def: TeamDefenseMap | null;
}

export interface HotPlayer {
  pid: string;
  name: string;
  team: string;
  opp: string;
  gi: number;
  v: Record<StatKey, number[]>;
}

export interface HotScanGame {
  eid: string;
  start: string;
  name: string;
  t: TeamInfo[];
}

export interface HotScanData {
  day: string;
  ts: number;
  games: HotScanGame[];
  players: HotPlayer[];
}

export interface BookmakerMarketOutcome {
  name: string;
  description: string;
  point: number;
  price: number;
}

export interface BookmakerMarket {
  key: string;
  outcomes: BookmakerMarketOutcome[];
}

export interface Bookmaker {
  key: string;
  title: string;
  markets: BookmakerMarket[];
}

export type ThemeMode = 'system' | 'light' | 'dark';

export type NavTab = 'home' | 'picks' | 'bets' | 'stats' | 'set';
export type Stage = 0 | 1 | 2 | 3 | 4 | 5 | 6 | 7;

export interface ShadowLegLog {
  id: string;
  pid: string;
  name: string;
  team: string;
  stat: StatKey;
  line: number;
  odds: number | null;
  offered?: boolean;
  priceAtBuild?: number | null;
  closingPrice?: number | null;
  bookmaker?: string;
  implied?: number | null;
  closingImplied?: number | null;
  edge?: number | null;
  clv?: number | null;
  streak: number;
  last5: number[];
  last10: number[];
  withoutValues: number[];
  avgMin5: number;
  spread?: number | null;
  b2b: boolean;
  oppDef?: number | null;
  outPlayers: string[];
  hoursToTip: number;
  avgDivLine: number;
  game: string;
  eid: string;
  start: string;
  res?: boolean | 'void' | null;
  act?: number | null;
  settled?: boolean;
  missReason?: MissReason;
  actMin?: number;
  fouls?: number;
  gameMargin?: number;
  createdAt: number;
}

export interface TeamDayDoc {
  docId: string;
  teamId: string;
  day: string;
  abbr: string;
  name: string;
  roster: PlayerInfo[];
  gamelogs: Record<string, GameLogEntry[]>;
  updatedAt: number;
}

export interface ScheduleEvent {
  id: string;
  date: string;
  completed: boolean;
  homeAway?: 'home' | 'away';
  oppId?: string;
  oppAbbr?: string;
}

export interface ScheduleDoc {
  teamId: string;
  abbr: string;
  events: ScheduleEvent[];
  updatedAt: number;
}

export interface CachedBoxscoreDoc extends BoxScoreResult {
  eid: string;
  updatedAt: number;
}

export interface DailyApiMetrics {
  espnLive: number;
  espnCached: number;
  oddsLive: number;
  oddsCached: number;
}

export interface OddsQuotaInfo {
  remaining: number | null;
  used: number | null;
  lastCost: number | null;
  monthlyLimit: number;
  updatedAt: number;
  keyScope?: 'personal' | 'shared' | 'none';
  keyLast4?: string | null;
}

export interface ClosingSnapshotLogEntry {
  ts: number;
  eid: string;
  game: string;
  creditsUsed: number;
  markets: string[];
  topLegsCount: number;
  matchedLegsCount: number;
}

export interface ApiMetricsSnapshot {
  today: string;
  days: Record<string, DailyApiMetrics>;
  isAdmin?: boolean;
  oddsQuota?: OddsQuotaInfo;
  dailyOddsBudget?: {
    limit: number;
    usedToday: number;
    remainingToday: number;
    closingSnapshotsToday: number;
    closingCreditsUsedToday?: number;
    skippedBudgetToday: number;
    closingCapturedCount: number;
    watchedGamesCount: number;
    recentClosingLogs?: ClosingSnapshotLogEntry[];
  };
  scheduler?: {
    lastDaily6amDay: string | null;
    lastResearchDay?: string | null;
    scheduledPostGameCount: number;
    completedPostGameCount: number;
    teamDayCachedCount: number;
    schedulesCachedCount: number;
    boxscoresCachedCount: number;
  };
}

export interface OddsSnapshotLine {
  bkKey: string;
  bkTitle: string;
  player: string;
  normPlayer: string;
  stat: StatKey;
  line: number;
  price: number;
}

export interface OddsSnapshotCapture {
  ts: number;
  kind: 'manual' | 'closing';
  lines: OddsSnapshotLine[];
  creditsUsed?: number;
  markets?: string[];
  topLegsCount?: number;
}

export interface OddsSnapshotDoc {
  eid: string;
  game?: string;
  start?: string;
  captures: OddsSnapshotCapture[];
  closingCapturedAt?: number;
  updatedAt: number;
}

export interface BacktestCandidate {
  pid: string;
  name: string;
  teamId: string;
  teamAbbr: string;
  oppId: string;
  oppAbbr: string;
  eid: string;
  date: string;
  day: string;
  stat: StatKey;
  line: number;
  actual: number;
  hit: boolean;
  streak: number;
  avg5: number;
  avg10: number;
  cushion: number;
  weakest5: number;
  avgMin5: number;
  minVolatility: number;
  homeAway: 'home' | 'away' | 'unknown';
  b2b: boolean;
  oppDef: number | null;
}

export interface ResearchBandRow {
  key: string;
  label: string;
  n: number;
  hits: number;
  hitRate: number;
  ciLow: number;
  ciHigh: number;
  lowSample: boolean;
}

export interface ResearchPriceBandRow extends ResearchBandRow {
  avgImplied: number;
  edge: number;
}

export interface ResearchRuleRoiRow {
  key: string;
  label: string;
  n: number;
  hits: number;
  hitRate: number;
  staked: number;
  profit: number;
  roiPct: number;
  lowSample: boolean;
}

export interface ResearchPricesSummary {
  totalSettled: number;
  pricedCount: number;
  closingCount: number;
  clvCount: number;
  coveragePct: number;
  closingCoveragePct: number;
  avgClv: number | null;
  avgEdge: number | null;
  byPriceBand: ResearchPriceBandRow[];
  roiByRule: ResearchRuleRoiRow[];
}

export interface ResearchAggregateDoc {
  docId: string;
  day: string;
  generatedAt: number;
  durationMs: number;
  teamsCovered: number;
  totalCandidates: number;
  totalHits: number;
  baselineHitRate: number;
  baselineCiLow: number;
  baselineCiHigh: number;
  noteBaseRate: string;
  noteHistoricalPrices: string;
  bands: {
    streak: ResearchBandRow[];
    cushion: ResearchBandRow[];
    stat: ResearchBandRow[];
    lineSize: ResearchBandRow[];
    minutes: ResearchBandRow[];
    b2b: ResearchBandRow[];
    oppDef: ResearchBandRow[];
  };
  sameDateComparison: {
    datesCount: number;
    backtestN: number;
    backtestHitRate: number | null;
    shadowN: number;
    shadowHitRate: number | null;
    diffPoints: number | null;
  };
  prices: ResearchPricesSummary;
}
