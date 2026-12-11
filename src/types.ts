export type StatKey = 'PTS' | 'AST' | 'REB' | '3PM';

export const RANGES: Record<StatKey, [number, number]> = {
  PTS: [10, 25],
  AST: [2, 8],
  REB: [2, 8],
  '3PM': [1, 3],
};

export const STAT_KEYS: StatKey[] = ['PTS', 'AST', 'REB', '3PM'];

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
  odds: number;
  prices?: Record<number, number>;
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
  PTS: number;
  AST: number;
  REB: number;
  '3PM': number;
}

export interface BoxScoreResult {
  done: boolean;
  m: Record<string, BoxPlayerStat>;
  state: string;
  detail: string;
  score: string;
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
export type Stage = 0 | 1 | 2 | 3 | 4 | 5 | 6;

export interface ShadowLegLog {
  id: string;
  pid: string;
  name: string;
  team: string;
  stat: StatKey;
  line: number;
  odds: number;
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
  createdAt: number;
}
