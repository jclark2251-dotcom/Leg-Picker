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
  priceDetails?: Record<number, { rawPoint: number; matchType: 'exact' | 'half_lower' }>;
  avgMin5?: number;
  pick?: boolean;
  eid?: string;
  game?: string;
  start?: string;
  modelProb?: number | null;
  bookmakerKey?: string | null;
  bookmakerTitle?: string | null;
  buildMarketLine?: number | null;
  pricingLineMatch?: 'exact' | 'half_lower' | 'manual' | null;
}

export interface MultiSlip {
  legs: CandidateLeg[];
  total: number;
  same: boolean;
  manual?: boolean;
  suggestedMultiId?: string;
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
export type Stage = 0 | 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8;

export type ShadowOddsStatus =
  | 'not_checked'
  | 'not_offered'
  | 'offered_priced'
  | 'offered_unpriced'
  | 'lookup_failed';

export type ShadowClosingMatchType =
  | 'exact_same_book'
  | 'half_lower_same_book'
  | 'bookmaker_mismatch'
  | 'unavailable'
  | 'snapshot_missing';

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
  bookmakerKey?: string | null;
  buildMarketLine?: number | null;
  pricingSource?: 'bookmaker_exact' | 'bookmaker_half_lower' | 'manual' | null;
  implied?: number | null;
  closingImplied?: number | null;
  modelProb?: number | null;
  edge?: number | null;
  clv?: number | null;
  clvProbDiff?: number | null;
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
  statsConfirmed?: boolean;
  settledAt?: number | null;
  missReason?: MissReason;
  actMin?: number;
  fouls?: number;
  gameMargin?: number;
  createdAt: number;
  selectionTs?: number | null;
  marketLookupTs?: number | null;
  marketChecked?: boolean;
  oddsStatus?: ShadowOddsStatus;
  eligible?: boolean | null;
  exclusionReason?: string | null;
  multiNonSelectionReason?: string | null;
  alreadyBet?: boolean | null;
  placementExclusionReason?: string | null;
  includedInMulti?: boolean | null;
  suggestedMultiId?: string | null;
  placed?: boolean | null;
  placedBetId?: number | null;
  closingCapturedAt?: number | null;
  closingBookmaker?: string | null;
  closingMarketLine?: number | null;
  closingMatchType?: ShadowClosingMatchType | null;
  closingStatusReason?: string | null;
  schemaVersion?: number;
  legacyLeakedEdgeCleared?: boolean;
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

export type OddsKeyResolutionStatus =
  | 'ok'
  | 'delegated_auth_stale'
  | 'firestore_key_lookup_failed'
  | 'personal_key_missing'
  | 'invalid_key'
  | 'error';

export type OddsQuotaCacheStatus = 'ok' | 'unavailable';

export interface OddsQuotaInfo {
  remaining: number | null;
  used: number | null;
  lastCost: number | null;
  monthlyLimit: number | null;
  updatedAt: number;
  lastCheckedAt?: number | null;
  lastSuccessAt?: number | null;
  lastErrorCode?: string | null;
  quotaCacheStatus?: OddsQuotaCacheStatus;
  keyScope?: 'personal' | 'shared' | 'none';
  keyLast4?: string | null;
  keyStatus?: OddsKeyResolutionStatus;
  keyError?: string | null;
}

export interface ClosingWatchedDiagnostics {
  totalWatched: number;
  startedBeforeFirstWatched: number;
  inScopeTotal: number;
  captured: number;
  awaitingWindow: number;
  awaitingFutureWindow: number;
  inWindowNow: number;
  passedWindowMissing: number;
  monthlyQuotaExhausted: number;
  delegatedAuthStale: number;
  firestoreKeyLookupFailed: number;
  otherApiErrors: number;
  terminalFailure: number;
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
    inWindowCount?: number;
    awaitingFutureWindowCount?: number;
    terminalFailureCount?: number;
    failedCount?: number;
    apiRequestsSuccessToday?: number | null;
    apiRequestsFailedToday?: number | null;
    lastPollAt?: number | null;
    lastSuccessAt?: number | null;
    lastPollStatus?: string | null;
    delegatedAuthConfigured?: boolean;
    delegatedAuthStale?: boolean;
    delegatedAuthHealth?: 'healthy' | 'stale' | 'not_saved';
    delegatedAuthError?: string | null;
    closingDiagnostics?: ClosingWatchedDiagnostics;
    failureReasons?: Array<{
      eid: string;
      game: string;
      start?: string;
      status: string;
      errorCode?: OddsKeyResolutionStatus | string;
      reason: string;
    }>;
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
  rawPoint?: number;
  lineMatchType?: 'exact' | 'half_lower';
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
  preMatchEdgeCount?: number;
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

export interface HistoryCollectionRunSummary {
  runId: string;
  mode: 'discover' | 'backfill' | 'daily' | 'retry' | 'recheck';
  startedAt: number;
  finishedAt: number | null;
  gamesDiscovered: number;
  gamesImported: number;
  gamesSkipped: number;
  gamesErrored: number;
  rowsWrittenActual: number;
  status: 'running' | 'completed' | 'paused_quota' | 'paused_rate_limit' | 'failed';
}

export interface HistorySeasonTypeProgress {
  imported: number;
  eligibleFinal: number;
}

export interface HistorySeasonProgress {
  seasonYear: number;
  seasonLabel: string;
  imported: number;
  eligibleFinal: number;
  progressPct: number | null;
  nonFinalOrPostponed: number;
  regular: HistorySeasonTypeProgress;
  playoffs: HistorySeasonTypeProgress;
  playIn: HistorySeasonTypeProgress;
}

export interface HistoryQueueStats {
  pending: number;
  imported: number;
  retryableErrors: number;
  permanentErrors: number;
  skippedNonFinal: number;
  totalQueued: number;
}

export interface HistoryPlayerRecordQuality {
  total: number;
  played: number;
  completePlayed: number;
  incompletePlayed: number;
  dnp: number;
  unknown: number;
}

export interface HistoryOverviewResponse {
  generatedAt: number;
  totals: {
    gamesCollected: number;
    playerGameRows: number;
    seasonsAvailable: number;
    earliestGameDay: string | null;
    latestGameDay: string | null;
  };
  queue: HistoryQueueStats;
  playerRecords: HistoryPlayerRecordQuality;
  seasons: HistorySeasonProgress[];
  lastSuccessfulImport: HistoryCollectionRunSummary | null;
  latestRun: HistoryCollectionRunSummary | null;
}

export type HistoryPlayerSort = 'recent' | 'games' | 'name';

export interface HistoryPlayerListItem {
  playerId: string;
  fullName: string;
  position: string | null;
  teamId: string | null;
  teamAbbr: string | null;
  teamName: string | null;
  recordedGames: number;
  playedGames: number;
  mostRecentGameDate: string | null;
  mostRecentGameUtc: string | null;
}

export interface HistoryPlayerListResponse {
  items: HistoryPlayerListItem[];
  page: number;
  pageSize: number;
  total: number;
  hasMore: boolean;
  sort: HistoryPlayerSort;
  query: string;
}

export interface HistoryPlayerSeasonOption {
  seasonYear: number;
  seasonLabel: string;
  recordedGames: number;
  playedGames: number;
}

export interface HistoryPlayerStatSummary {
  recordedGames: number;
  playedGames: number;
  dnpGames: number;
  unknownGames: number;
  gamesStarted: number | null;
  minPerGame: number | null;
  ptsPerGame: number | null;
  rebPerGame: number | null;
  astPerGame: number | null;
  stlPerGame: number | null;
  blkPerGame: number | null;
  fgPct: number | null;
  tpPct: number | null;
  ftPct: number | null;
  totals: {
    fgm: number | null;
    fga: number | null;
    tpm: number | null;
    tpa: number | null;
    ftm: number | null;
    fta: number | null;
  };
}

export interface HistoryPlayerProfileResponse {
  player: {
    playerId: string;
    fullName: string;
    position: string | null;
    teamId: string | null;
    teamAbbr: string | null;
    teamName: string | null;
    lastGameDate: string | null;
  };
  selectedSeasonYear: number | null;
  availableSeasons: HistoryPlayerSeasonOption[];
  summary: HistoryPlayerStatSummary;
}

export interface HistoryPlayerGameLogItem {
  eventId: string;
  gameDateUtc: string;
  gameDate: string;
  seasonYear: number;
  seasonLabel: string;
  seasonType: 2 | 3 | 5;
  teamId: string;
  teamAbbr: string | null;
  teamName: string | null;
  oppTeamId: string;
  oppTeamAbbr: string | null;
  oppTeamName: string | null;
  isHome: boolean;
  homeScore: number | null;
  awayScore: number | null;
  winnerTeamId: string | null;
  playerStatus: 'played' | 'dnp' | 'unknown';
  didNotPlay: boolean | null;
  starter: boolean | null;
  ejected: boolean | null;
  rawReason: string | null;
  minRaw: string | null;
  statsComplete: boolean;
  valuesComplete: boolean;
  min: number | null;
  pts: number | null;
  reb: number | null;
  ast: number | null;
  stl: number | null;
  blk: number | null;
  fgm: number | null;
  fga: number | null;
  tpm: number | null;
  tpa: number | null;
  ftm: number | null;
  fta: number | null;
}

export interface HistoryPlayerGamesResponse {
  playerId: string;
  seasonYear: number | null;
  items: HistoryPlayerGameLogItem[];
  page: number;
  pageSize: number;
  total: number;
  hasMore: boolean;
}

export interface HistoryTeamOption {
  teamId: string;
  abbr: string;
  displayName: string;
}

export interface HistoryGameListItem {
  eventId: string;
  gameDateUtc: string;
  gameDate: string;
  seasonYear: number;
  seasonLabel: string;
  seasonType: 2 | 3 | 5;
  isCupFinal: boolean;
  homeTeamId: string;
  homeTeamAbbr: string | null;
  homeTeamName: string | null;
  awayTeamId: string;
  awayTeamAbbr: string | null;
  awayTeamName: string | null;
  homeScore: number | null;
  awayScore: number | null;
  winnerTeamId: string | null;
  statusName: string;
  statusState: string;
  completed: boolean;
  gameNote: string | null;
  seriesDesc: string | null;
}

export interface HistoryGamesListResponse {
  items: HistoryGameListItem[];
  page: number;
  pageSize: number;
  total: number;
  hasMore: boolean;
  filters: {
    seasons: Array<{ seasonYear: number; seasonLabel: string }>;
    teams: HistoryTeamOption[];
  };
}

export interface HistoryGameTeamStats {
  teamId: string;
  teamAbbr: string | null;
  teamName: string | null;
  isHome: boolean;
  pointsFor: number | null;
  pointsAgainst: number | null;
  fgm: number | null;
  fga: number | null;
  fgPct: number | null;
  tpm: number | null;
  tpa: number | null;
  tpPct: number | null;
  ftm: number | null;
  fta: number | null;
  ftPct: number | null;
  reb: number | null;
  oreb: number | null;
  dreb: number | null;
  ast: number | null;
  stl: number | null;
  blk: number | null;
  playerTurnovers: number | null;
  teamTurnovers: number | null;
  totalTurnovers: number | null;
  fouls: number | null;
  technicalFouls: number | null;
  totalTechnicalFouls: number | null;
  flagrantFouls: number | null;
  turnoverPoints: number | null;
  fastBreakPoints: number | null;
  pointsInPaint: number | null;
  largestLead: number | null;
}

export interface HistoryGamePlayerBoxRow {
  playerId: string;
  fullName: string;
  position: string | null;
  teamId: string;
  isHome: boolean;
  playerStatus: 'played' | 'dnp' | 'unknown';
  didNotPlay: boolean | null;
  starter: boolean | null;
  ejected: boolean | null;
  rawReason: string | null;
  minRaw: string | null;
  statsComplete: boolean;
  valuesComplete: boolean;
  min: number | null;
  pts: number | null;
  reb: number | null;
  ast: number | null;
  stl: number | null;
  blk: number | null;
  fgm: number | null;
  fga: number | null;
  tpm: number | null;
  tpa: number | null;
  ftm: number | null;
  fta: number | null;
  plusMinus: number | null;
}

export interface HistoryGameDetailResponse {
  game: HistoryGameListItem;
  teamStats: {
    away: HistoryGameTeamStats | null;
    home: HistoryGameTeamStats | null;
  };
  players: {
    away: HistoryGamePlayerBoxRow[];
    home: HistoryGamePlayerBoxRow[];
  };
}



