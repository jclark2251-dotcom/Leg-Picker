import assert from 'node:assert/strict';
import { evaluateGameDaySync } from '../src/lib/gameDaySync';
import { settleShadowLogs } from '../src/lib/shadowLog';
import type { BoxPlayerStat, BoxScoreResult, GameEvent, SavedBet, ShadowLegLog } from '../src/types';

// Minimal localStorage polyfill for Node test execution of settleShadowLogs
const memoryStorage = new Map<string, string>();
if (typeof (globalThis as { localStorage?: unknown }).localStorage === 'undefined') {
  Object.defineProperty(globalThis, 'localStorage', {
    value: {
      getItem: (k: string) => (memoryStorage.has(k) ? memoryStorage.get(k)! : null),
      setItem: (k: string, v: string) => {
        memoryStorage.set(k, String(v));
      },
      removeItem: (k: string) => {
        memoryStorage.delete(k);
      },
      clear: () => memoryStorage.clear(),
    },
    configurable: true,
  });
}

const DAY = '2026-12-15';
const SYNC_TS = Date.parse('2026-12-15T14:00:00Z');

function makeConfirmedBox(overrides?: Partial<BoxScoreResult>): BoxScoreResult {
  const m: Record<string, BoxPlayerStat> = {
    '101': { dnp: false, MIN: 34, PF: 2, PTS: 24, AST: 6, REB: 5, '3PM': 3, BLK: 1, STL: 1 },
    '102': { dnp: false, MIN: 31, PF: 3, PTS: 18, AST: 9, REB: 4, '3PM': 2, BLK: 0, STL: 2 },
    '103': { dnp: false, MIN: 28, PF: 2, PTS: 12, AST: 2, REB: 10, '3PM': 0, BLK: 2, STL: 0 },
    '104': { dnp: false, MIN: 26, PF: 1, PTS: 14, AST: 3, REB: 6, '3PM': 2, BLK: 0, STL: 1 },
    '105': { dnp: false, MIN: 24, PF: 4, PTS: 9, AST: 4, REB: 3, '3PM': 1, BLK: 1, STL: 0 },
    '106': { dnp: false, MIN: 20, PF: 2, PTS: 7, AST: 1, REB: 4, '3PM': 1, BLK: 0, STL: 1 },
    '107': { dnp: false, MIN: 16, PF: 1, PTS: 6, AST: 2, REB: 2, '3PM': 0, BLK: 0, STL: 0 },
    '108': { dnp: true, MIN: 0, PF: 0, PTS: 0, AST: 0, REB: 0, '3PM': 0, BLK: 0, STL: 0 },
  };
  return {
    done: true,
    state: 'post',
    detail: 'Final',
    score: 'BOS 114 - NYK 106',
    margin: 8,
    m,
    ...overrides,
  };
}

function makeGame(
  id: string,
  shortName: string,
  opts?: { completed?: boolean; live?: boolean; date?: string }
): GameEvent {
  const [awayAbbr, homeAbbr] = shortName.split(' @ ');
  return {
    id,
    shortName,
    date: opts?.date ?? '2026-12-15T00:30:00Z',
    completed: Boolean(opts?.completed),
    live: Boolean(opts?.live),
    teams: [
      { id: `${id}-h`, abbr: homeAbbr, name: `${homeAbbr} Home`, players: [] },
      { id: `${id}-a`, abbr: awayAbbr, name: `${awayAbbr} Away`, players: [] },
    ],
  };
}

function makeShadow(overrides: Partial<ShadowLegLog>): ShadowLegLog {
  return {
    id: `${overrides.eid || '401'}|${overrides.pid || '101'}|${overrides.stat || 'PTS'}|${overrides.line ?? 20}`,
    pid: '101',
    name: 'Player One',
    team: 'BOS',
    stat: 'PTS',
    line: 20,
    odds: 1.8,
    offered: true,
    eligible: true,
    oddsStatus: 'offered_priced',
    streak: 5,
    last5: [22, 24, 21, 25, 23],
    last10: [22, 24, 21, 25, 23],
    withoutValues: [],
    avgMin5: 33,
    b2b: false,
    outPlayers: [],
    hoursToTip: 3,
    avgDivLine: 1.15,
    game: 'BOS @ NYK',
    eid: '401',
    start: '2026-12-15T00:30:00Z',
    createdAt: SYNC_TS - 10_000,
    ...overrides,
  };
}

function makeBet(overrides: Partial<SavedBet>): SavedBet {
  return {
    id: 1001,
    game: 'BOS @ NYK',
    eid: '401',
    start: '2026-12-15T00:30:00Z',
    stake: 25,
    odds: 3.1,
    status: 'won',
    legs: [
      {
        pid: '101',
        name: 'Player One',
        stat: 'PTS',
        line: 20,
        odds: 1.8,
        res: true,
        act: 24,
        eid: '401',
      },
      {
        pid: '102',
        name: 'Player Two',
        stat: 'AST',
        line: 8,
        odds: 1.72,
        res: true,
        act: 9,
        eid: '401',
      },
    ],
    ...overrides,
  };
}

// Scenario 1: Games scheduled and not started
{
  const g1 = makeGame('401', 'BOS @ NYK', { completed: false, live: false });
  const g2 = makeGame('402', 'LAL @ DEN', { completed: false, live: false });
  const r = evaluateGameDaySync({
    day: DAY,
    games: [g1, g2],
    boxscoresByEid: {},
    shadowLogs: [makeShadow({ eid: '401', pid: '101' })],
    bets: [makeBet({ status: 'pending', legs: [{ pid: '101', name: 'Player One', stat: 'PTS', line: 20, odds: 1.8, res: null, eid: '401' }] })],
    lastSuccessfulSyncAt: SYNC_TS,
  });
  assert.equal(r.overallStatus, 'games_scheduled');
  assert.equal(r.summary.totalGamesScheduled, 2);
  assert.equal(r.summary.gamesCompleted, 0);
  assert.equal(r.summary.gamesScheduledPendingStart, 2);
  assert.equal(r.games[0].awayTeam.abbr, 'BOS');
  assert.equal(r.games[0].homeTeam.abbr, 'NYK');
}

// Scenario 2: At least one game currently in progress
{
  const g1 = makeGame('401', 'BOS @ NYK', { completed: true });
  const g2 = makeGame('402', 'LAL @ DEN', { live: true });
  const r = evaluateGameDaySync({
    day: DAY,
    games: [g1, g2],
    boxscoresByEid: {
      '401': makeConfirmedBox(),
      '402': makeConfirmedBox({ done: false, state: 'in', detail: 'Q3 04:12', score: 'LAL 78 - DEN 81' }),
    },
    shadowLogs: [],
    bets: [],
    lastSuccessfulSyncAt: SYNC_TS,
  });
  assert.equal(r.overallStatus, 'games_in_progress');
  assert.equal(r.summary.gamesInProgress, 1);
  assert.equal(r.summary.gamesCompleted, 1);
}

// Scenario 3: Game finished, but final player stats are not yet confirmed (even if done=true with past scheduled end time)
{
  const oldTip = new Date(Date.now() - 8 * 3600 * 1000).toISOString();
  const g1 = makeGame('401', 'BOS @ NYK', { completed: true, date: oldTip });
  const emptyStatsBox: BoxScoreResult = {
    done: true,
    state: 'post',
    detail: 'Final',
    score: 'BOS 114 - NYK 106',
    margin: 8,
    m: {}, // ESPN flipped final before player stats arrived
  };
  const r = evaluateGameDaySync({
    day: DAY,
    games: [g1],
    boxscoresByEid: { '401': emptyStatsBox },
    shadowLogs: [makeShadow({ eid: '401', pid: '101' })],
    bets: [],
    lastSuccessfulSyncAt: SYNC_TS,
  });
  assert.equal(r.overallStatus, 'awaiting_final_results');
  assert.equal(r.summary.gamesAwaitingFinalResults, 1);
  assert.equal(r.games[0].finalStatusConfirmed, true);
  assert.equal(r.games[0].finalScoresReceived, true);
  assert.equal(r.games[0].playerStatsReceived, false);
  assert.equal(r.games[0].checks.find((c) => c.id === 'final_stats_retrieved')?.passed, false);
}

// Scenario 4: Final stats have arrived, but selection/bet settlement has not completed (plus Syncing Data check)
{
  const g1 = makeGame('401', 'BOS @ NYK', { completed: true });
  const rSettling = evaluateGameDaySync({
    day: DAY,
    games: [g1],
    boxscoresByEid: { '401': makeConfirmedBox() },
    shadowLogs: [makeShadow({ eid: '401', pid: '101', settled: false, statsConfirmed: false, res: null })],
    bets: [],
    lastSuccessfulSyncAt: SYNC_TS,
  });
  assert.equal(rSettling.overallStatus, 'settling_bets');
  assert.equal(rSettling.summary.pendingShadowSelections, 1);
  assert.equal(
    rSettling.games[0].checks.find((c) => c.id === 'no_incorrectly_pending')?.passed,
    false
  );

  const rSyncing = evaluateGameDaySync({
    day: DAY,
    games: [g1],
    boxscoresByEid: { '401': makeConfirmedBox() },
    shadowLogs: [makeShadow({ eid: '401', pid: '101', settled: false, res: null })],
    bets: [],
    syncingData: true,
    lastSuccessfulSyncAt: SYNC_TS,
  });
  assert.equal(rSyncing.overallStatus, 'syncing_data');
}

// Scenario 5: Selections are settled, but one or more actual bets are still pending
{
  const g1 = makeGame('401', 'BOS @ NYK', { completed: true });
  const settledShadow = makeShadow({
    eid: '401',
    pid: '101',
    settled: true,
    statsConfirmed: true,
    res: true,
    act: 24,
  });
  const pendingBet = makeBet({
    status: 'pending',
    legs: [
      {
        pid: '101',
        name: 'Player One',
        stat: 'PTS',
        line: 20,
        odds: 1.8,
        res: null,
        eid: '401',
      },
    ],
  });
  const r = evaluateGameDaySync({
    day: DAY,
    games: [g1],
    boxscoresByEid: { '401': makeConfirmedBox() },
    shadowLogs: [settledShadow],
    bets: [pendingBet],
    lastSuccessfulSyncAt: SYNC_TS,
  });
  assert.equal(r.overallStatus, 'settling_bets');
  assert.equal(r.summary.pendingShadowSelections, 0);
  assert.equal(r.summary.actualBetsPending, 1);
  assert.equal(r.games[0].hasUnsettledBets, true);
}

// Scenario 6: All games complete and all records reconciled (including void counted as processed, not win/loss)
{
  const g1 = makeGame('401', 'BOS @ NYK', { completed: true });
  const shadows: ShadowLegLog[] = [
    makeShadow({ eid: '401', pid: '101', stat: 'PTS', line: 20, settled: true, statsConfirmed: true, res: true, act: 24 }),
    makeShadow({ eid: '401', pid: '102', stat: 'AST', line: 8, settled: true, statsConfirmed: true, res: true, act: 9 }),
    makeShadow({ eid: '401', pid: '108', stat: 'PTS', line: 10, settled: true, statsConfirmed: true, res: 'void', act: null }),
  ];
  const bet = makeBet({ status: 'won' });
  const r = evaluateGameDaySync({
    day: DAY,
    games: [g1],
    boxscoresByEid: { '401': makeConfirmedBox() },
    shadowLogs: shadows,
    bets: [bet],
    lastSuccessfulSyncAt: SYNC_TS,
  });
  assert.equal(r.overallStatus, 'complete');
  assert.equal(r.summary.gamesCompleted, 1);
  assert.equal(r.summary.totalShadowSelections, 3);
  assert.equal(r.summary.settledShadowSelections, 3);
  assert.equal(r.summary.shadowHits, 2);
  assert.equal(r.summary.shadowMisses, 0);
  assert.equal(r.summary.shadowVoids, 1);
  assert.equal(r.summary.pendingShadowSelections, 0);
  assert.equal(r.summary.actualBetsSettled, 1);
  assert.equal(r.summary.actualBetsPending, 0);
  assert.ok(r.games[0].checks.every((c) => c.passed), 'All 7 game checks should pass');
}

// Scenario 7: Results provider or sync request fails -> Sync Error with clear explanation
{
  const g1 = makeGame('401', 'BOS @ NYK', { completed: true });
  const rScoreboardErr = evaluateGameDaySync({
    day: DAY,
    games: [],
    boxscoresByEid: {},
    shadowLogs: [],
    bets: [],
    syncError: 'Failed to fetch scoreboard (502)',
    lastSuccessfulSyncAt: null,
  });
  assert.equal(rScoreboardErr.overallStatus, 'sync_error');
  assert.match(rScoreboardErr.overallExplanation, /502/);

  const rBoxErr = evaluateGameDaySync({
    day: DAY,
    games: [g1],
    boxscoresByEid: {},
    boxscoreErrorsByEid: { '401': 'ESPN summary timeout' },
    shadowLogs: [],
    bets: [],
    lastSuccessfulSyncAt: SYNC_TS,
  });
  assert.equal(rBoxErr.overallStatus, 'sync_error');
  assert.equal(rBoxErr.games[0].gameStatus, 'sync_error');
  assert.match(rBoxErr.overallExplanation, /ESPN summary timeout/);
}

// Scenario 8: Game includes excluded or market-unavailable selections (reported separately, never failed settlements)
{
  const g1 = makeGame('401', 'BOS @ NYK', { completed: true });
  const shadows: ShadowLegLog[] = [
    makeShadow({ eid: '401', pid: '101', stat: 'PTS', line: 20, settled: true, statsConfirmed: true, res: true, act: 24 }),
    makeShadow({
      eid: '401',
      pid: '103',
      stat: 'REB',
      line: 8,
      eligible: false,
      exclusionReason: 'Excluded by player role filter',
      settled: false,
      res: null,
    }),
    makeShadow({
      eid: '401',
      pid: '104',
      stat: '3PM',
      line: 2,
      eligible: true,
      offered: false,
      oddsStatus: 'not_offered',
      odds: null,
      settled: false,
      res: null,
    }),
  ];
  const r = evaluateGameDaySync({
    day: DAY,
    games: [g1],
    boxscoresByEid: { '401': makeConfirmedBox() },
    shadowLogs: shadows,
    bets: [],
    lastSuccessfulSyncAt: SYNC_TS,
  });
  assert.equal(r.overallStatus, 'complete');
  assert.equal(r.summary.totalShadowSelections, 1);
  assert.equal(r.summary.pendingShadowSelections, 0);
  assert.equal(r.summary.excludedShadowSelections, 1);
  assert.equal(r.summary.unavailableShadowSelections, 1);
}

// Bonus Verification: Agreement mismatch, Duplicate settlement flag, and settleShadowLogs idempotency
{
  const g1 = makeGame('401', 'BOS @ NYK', { completed: true });
  const mismatchShadow = makeShadow({
    eid: '401',
    pid: '101',
    stat: 'PTS',
    line: 20,
    settled: true,
    statsConfirmed: true,
    res: false,
    act: 19,
  });
  const duplicateShadow = {
    ...mismatchShadow,
    id: '401|101|PTS|20|dup',
  };
  const mismatchedBet = makeBet({
    status: 'won',
    legs: [{ pid: '101', name: 'Player One', stat: 'PTS', line: 20, odds: 1.8, res: true, act: 24, eid: '401' }],
  });
  const rBad = evaluateGameDaySync({
    day: DAY,
    games: [g1],
    boxscoresByEid: { '401': makeConfirmedBox() },
    shadowLogs: [mismatchShadow, duplicateShadow],
    bets: [mismatchedBet],
    lastSuccessfulSyncAt: SYNC_TS,
  });
  assert.equal(rBad.overallStatus, 'settling_bets');
  assert.equal(rBad.games[0].checks.find((c) => c.id === 'shadow_bet_agreement')?.passed, false);
  assert.equal(rBad.games[0].checks.find((c) => c.id === 'no_duplicate_settlement')?.passed, false);

  // Verify settleShadowLogs does not double-settle already confirmed selection
  const seededShadow = makeShadow({ eid: '401', pid: '101', stat: 'PTS', line: 20, settled: false, res: null });
  localStorage.setItem('shadow_logs', JSON.stringify([seededShadow]));
  const box = makeConfirmedBox();
  const firstCount = settleShadowLogs('401', box);
  const secondCount = settleShadowLogs('401', box);
  assert.equal(firstCount, 1);
  assert.equal(secondCount, 0);
}

console.log('ALL 8+ GAME DAY SYNC SCENARIO TESTS PASSED');
