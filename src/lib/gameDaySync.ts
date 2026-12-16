import type { BoxScoreResult, GameEvent, SavedBet, ShadowLegLog } from '../types';
import { auDay, fmtAuDateTime } from './dates';
import { hasConfirmedBoxscoreStats } from './shadowLog';

export type GameDayOverallStatus =
  | 'games_scheduled'
  | 'games_in_progress'
  | 'awaiting_final_results'
  | 'syncing_data'
  | 'settling_bets'
  | 'complete'
  | 'sync_error';

export type GameSyncStatus =
  | 'scheduled'
  | 'in_progress'
  | 'awaiting_final_results'
  | 'syncing_data'
  | 'settling_bets'
  | 'complete'
  | 'sync_error';

export interface GameVerificationCheck {
  id:
    | 'genuine_final_status'
    | 'final_stats_retrieved'
    | 'shadow_selections_processed'
    | 'placed_bets_settled'
    | 'shadow_bet_agreement'
    | 'no_duplicate_settlement'
    | 'no_incorrectly_pending';
  label: string;
  passed: boolean;
  applicable: boolean;
  detail: string;
}

export interface GameShadowDetailItem {
  id: string;
  pid: string;
  player: string;
  team: string;
  stat: string;
  line: number;
  bucket: 'settled' | 'pending' | 'excluded' | 'unavailable';
  outcomeLabel: string;
  act?: number | null;
  reason?: string | null;
  placed?: boolean | null;
}

export interface GameBetDetailItem {
  betId: number;
  gameLabel: string;
  status: SavedBet['status'];
  stake: number;
  odds: number;
  legsOnGameTotal: number;
  legsOnGameSettled: number;
  legsOnGamePending: number;
  crossGameWaitingOnOtherEvent: boolean;
  legSummaries: string[];
}

export interface GameSyncReport {
  eid: string;
  shortName: string;
  awayTeam: { id: string; abbr: string; name: string };
  homeTeam: { id: string; abbr: string; name: string };
  startIso: string;
  startLocalLabel: string;
  gameStatus: GameSyncStatus;
  statusLabel: string;
  gameStateDetail: string;
  score: string;
  finalStatusConfirmed: boolean;
  finalScoresReceived: boolean;
  playerStatsReceived: boolean;
  activePlayersWithStats: number;
  totalPlayersInBoxscore: number;
  // Relevant shadow selections (excluded / market-unavailable kept separate)
  shadowTotalRelevant: number;
  shadowSettled: number;
  shadowHits: number;
  shadowMisses: number;
  shadowVoids: number;
  shadowPending: number;
  // Excluded / market-unavailable selections (never treated as failed settlements)
  shadowExcluded: number;
  shadowUnavailable: number;
  // Actual placed bets touching this game
  betsAssociated: number;
  betsSettled: number;
  betsPending: number;
  betLegsTotal: number;
  betLegsSettled: number;
  betLegsPending: number;
  hasUnsettledBets: boolean;
  agreementMismatches: string[];
  duplicateSettlementIssues: string[];
  incorrectlyPendingItems: string[];
  missingReasons: string[];
  boxscoreError: string | null;
  checks: GameVerificationCheck[];
  shadowDetails: GameShadowDetailItem[];
  betDetails: GameBetDetailItem[];
}

export interface GameDaySummaryMetrics {
  totalGamesScheduled: number;
  gamesCompleted: number;
  gamesAwaitingFinalResults: number;
  gamesInProgress: number;
  gamesScheduledPendingStart: number;
  gamesWithErrors: number;
  totalShadowSelections: number;
  settledShadowSelections: number;
  shadowHits: number;
  shadowMisses: number;
  shadowVoids: number;
  pendingShadowSelections: number;
  excludedShadowSelections: number;
  unavailableShadowSelections: number;
  actualBetsTotal: number;
  actualBetsSettled: number;
  actualBetsPending: number;
  lastSuccessfulSyncAt: number | null;
}

export interface GameDaySyncReport {
  day: string;
  overallStatus: GameDayOverallStatus;
  overallLabel: string;
  overallExplanation: string;
  missingRequirements: string[];
  syncError: string | null;
  summary: GameDaySummaryMetrics;
  games: GameSyncReport[];
  orphanDayIssues: string[];
}

export interface EvaluateGameDaySyncInput {
  day: string;
  games: GameEvent[];
  boxscoresByEid: Record<string, BoxScoreResult | undefined>;
  shadowLogs: ShadowLegLog[];
  bets: SavedBet[];
  syncingData?: boolean;
  settlingBets?: boolean;
  syncError?: string | null;
  boxscoreErrorsByEid?: Record<string, string | undefined>;
  lastSuccessfulSyncAt?: number | null;
}

export const OVERALL_STATUS_LABELS: Record<GameDayOverallStatus, string> = {
  games_scheduled: 'Games Scheduled',
  games_in_progress: 'Games In Progress',
  awaiting_final_results: 'Awaiting Final Results',
  syncing_data: 'Syncing Data',
  settling_bets: 'Settling Bets',
  complete: 'Complete',
  sync_error: 'Sync Error',
};

export const GAME_STATUS_LABELS: Record<GameSyncStatus, string> = {
  scheduled: 'Scheduled',
  in_progress: 'In Progress',
  awaiting_final_results: 'Awaiting Final Results',
  syncing_data: 'Syncing Data',
  settling_bets: 'Settling Bets',
  complete: 'Complete',
  sync_error: 'Sync Error',
};

export function isShadowSelectionExcluded(sl: ShadowLegLog): boolean {
  return sl.eligible === false;
}

export function isShadowSelectionUnavailable(sl: ShadowLegLog): boolean {
  return sl.eligible !== false && (sl.offered === false || sl.oddsStatus === 'not_offered');
}

export function isShadowSelectionSettled(sl: ShadowLegLog): boolean {
  return (
    sl.settled === true &&
    sl.statsConfirmed === true &&
    (sl.res === true || sl.res === false || sl.res === 'void')
  );
}

function fmtOutcome(res: boolean | 'void' | null | undefined, act?: number | null): string {
  if (res === true) return act != null ? `Hit (${act})` : 'Hit';
  if (res === false) return act != null ? `Miss (${act})` : 'Miss';
  if (res === 'void') return 'Void (Processed)';
  return 'Pending';
}

function resolveAwayHomeTeams(game: GameEvent): {
  awayTeam: { id: string; abbr: string; name: string };
  homeTeam: { id: string; abbr: string; name: string };
} {
  const teams = game.teams || [];
  const parts = String(game.shortName || '').split(' @ ');
  if (parts.length === 2) {
    const awayAbbr = parts[0].trim().toUpperCase();
    const homeAbbr = parts[1].trim().toUpperCase();
    const awayFound = teams.find((t) => String(t.abbr || '').trim().toUpperCase() === awayAbbr);
    const homeFound = teams.find((t) => String(t.abbr || '').trim().toUpperCase() === homeAbbr);
    return {
      awayTeam: awayFound
        ? { id: awayFound.id, abbr: awayFound.abbr, name: awayFound.name }
        : { id: '', abbr: awayAbbr || 'AWY', name: awayAbbr || 'Away Team' },
      homeTeam: homeFound
        ? { id: homeFound.id, abbr: homeFound.abbr, name: homeFound.name }
        : { id: '', abbr: homeAbbr || 'HME', name: homeAbbr || 'Home Team' },
    };
  }

  // ESPN scoreboard competitors default to [home, away]
  if (teams.length >= 2) {
    return {
      awayTeam: { id: teams[1].id, abbr: teams[1].abbr, name: teams[1].name },
      homeTeam: { id: teams[0].id, abbr: teams[0].abbr, name: teams[0].name },
    };
  }
  const single = teams[0];
  return {
    awayTeam: single
      ? { id: single.id, abbr: single.abbr, name: single.name }
      : { id: '', abbr: 'TBD', name: 'Away Team' },
    homeTeam: { id: '', abbr: 'TBD', name: 'Home Team' },
  };
}

export function evaluateGameDaySync(input: EvaluateGameDaySyncInput): GameDaySyncReport {
  const {
    day,
    games,
    boxscoresByEid,
    shadowLogs,
    bets,
    syncingData = false,
    settlingBets = false,
    syncError = null,
    boxscoreErrorsByEid = {},
    lastSuccessfulSyncAt = null,
  } = input;

  const activeBets = bets.filter((b) => !b.del);
  const gameIdsOnDay = new Set(games.map((g) => g.id));
  const sortedGames = [...games].sort(
    (a, b) => new Date(a.date).getTime() - new Date(b.date).getTime()
  );

  // Deduplicate/track day-level placed bets so cross-game multis on the same day count once in KPI totals
  const dayBetIdsSeen = new Set<number>();
  let actualBetsTotal = 0;
  let actualBetsSettled = 0;
  let actualBetsPending = 0;

  const gameReports: GameSyncReport[] = sortedGames.map((game) => {
    const eid = game.id;
    const box = boxscoresByEid[eid];
    const boxErr = boxscoreErrorsByEid[eid] || null;
    const { awayTeam, homeTeam } = resolveAwayHomeTeams(game);
    const startLocalLabel = fmtAuDateTime(game.date);

    // Genuine status checks (never infer completion from scheduled end time)
    const inProgress = Boolean(!boxErr && (game.live || box?.state === 'in'));
    const finalStatusConfirmed = Boolean(
      !inProgress && (game.completed || box?.done === true || box?.state === 'post')
    );
    const finalScoresReceived = Boolean(
      finalStatusConfirmed &&
        box &&
        (Boolean(box.score?.trim()) || (typeof box.margin === 'number' && Number.isFinite(box.margin)))
    );
    const boxEntries = box?.m ? Object.values(box.m) : [];
    const activePlayersWithStats = boxEntries.filter((p) => p && !p.dnp && (p.MIN ?? 0) > 0).length;
    const totalPlayersInBoxscore = boxEntries.length;
    const playerStatsReceived = hasConfirmedBoxscoreStats(box);

    // Partition shadow selections for this game
    const gameShadowLogs = shadowLogs.filter((sl) => sl.eid === eid);
    const relevantShadows: ShadowLegLog[] = [];
    const excludedShadows: ShadowLegLog[] = [];
    const unavailableShadows: ShadowLegLog[] = [];
    const shadowDetails: GameShadowDetailItem[] = [];

    // Also build lookup map by key for agreement checks & duplicate detection
    const shadowsBySelectionKey = new Map<string, ShadowLegLog[]>();

    for (const sl of gameShadowLogs) {
      const selKey = `${sl.eid}|${sl.pid}|${sl.stat}|${sl.line}`;
      const list = shadowsBySelectionKey.get(selKey) || [];
      list.push(sl);
      shadowsBySelectionKey.set(selKey, list);

      if (isShadowSelectionExcluded(sl)) {
        excludedShadows.push(sl);
        shadowDetails.push({
          id: sl.id,
          pid: sl.pid,
          player: sl.name,
          team: sl.team,
          stat: sl.stat,
          line: sl.line,
          bucket: 'excluded',
          outcomeLabel: isShadowSelectionSettled(sl)
            ? `Excluded · ${fmtOutcome(sl.res, sl.act)}`
            : 'Excluded',
          act: sl.act,
          reason: sl.exclusionReason || 'Filtered out by selection rules',
          placed: sl.placed,
        });
      } else if (isShadowSelectionUnavailable(sl)) {
        unavailableShadows.push(sl);
        shadowDetails.push({
          id: sl.id,
          pid: sl.pid,
          player: sl.name,
          team: sl.team,
          stat: sl.stat,
          line: sl.line,
          bucket: 'unavailable',
          outcomeLabel: isShadowSelectionSettled(sl)
            ? `Not offered · ${fmtOutcome(sl.res, sl.act)}`
            : 'Market unavailable',
          act: sl.act,
          reason: sl.exclusionReason || 'Market not offered by bookmaker',
          placed: sl.placed,
        });
      } else {
        relevantShadows.push(sl);
        const settled = isShadowSelectionSettled(sl);
        shadowDetails.push({
          id: sl.id,
          pid: sl.pid,
          player: sl.name,
          team: sl.team,
          stat: sl.stat,
          line: sl.line,
          bucket: settled ? 'settled' : 'pending',
          outcomeLabel: settled ? fmtOutcome(sl.res, sl.act) : 'Pending',
          act: sl.act,
          reason: sl.missReason || null,
          placed: sl.placed,
        });
      }
    }

    const shadowHits = relevantShadows.filter((s) => isShadowSelectionSettled(s) && s.res === true).length;
    const shadowMisses = relevantShadows.filter((s) => isShadowSelectionSettled(s) && s.res === false).length;
    const shadowVoids = relevantShadows.filter((s) => isShadowSelectionSettled(s) && s.res === 'void').length;
    const shadowSettled = shadowHits + shadowMisses + shadowVoids;
    const shadowPendingRows = relevantShadows.filter((s) => !isShadowSelectionSettled(s));
    const shadowPending = shadowPendingRows.length;

    // Duplicate settlement detection (duplicate shadow selection keys or duplicate settled legs in one bet)
    const duplicateSettlementIssues: string[] = [];
    shadowsBySelectionKey.forEach((rows) => {
      if (rows.length > 1) {
        const settledCount = rows.filter((r) => r.settled).length;
        const sample = rows[0];
        if (settledCount > 1) {
          duplicateSettlementIssues.push(
            `Duplicate settled shadow records for ${sample.name} ${sample.stat} ${sample.line}+ (${settledCount} records)`
          );
        } else {
          duplicateSettlementIssues.push(
            `Duplicate shadow selection entries for ${sample.name} ${sample.stat} ${sample.line}+ (${rows.length} records)`
          );
        }
      }
    });

    // Actual placed bets associated with this game
    const gameBets = activeBets.filter(
      (b) => b.eid === eid || b.legs.some((l) => (l.eid || b.eid) === eid)
    );

    let betsSettledCount = 0;
    let betsPendingCount = 0;
    let sameDayBetsPendingCount = 0;
    let betLegsTotal = 0;
    let betLegsSettled = 0;
    let betLegsPending = 0;
    const pendingBetLegsLabels: string[] = [];
    const agreementMismatches: string[] = [];
    const betDetails: GameBetDetailItem[] = [];

    for (const bet of gameBets) {
      if (!dayBetIdsSeen.has(bet.id)) {
        dayBetIdsSeen.add(bet.id);
        actualBetsTotal++;
        if (bet.status === 'pending') {
          actualBetsPending++;
        } else {
          actualBetsSettled++;
        }
      }

      if (bet.status === 'pending') {
        betsPendingCount++;
      } else {
        betsSettledCount++;
      }

      const legsOnGame = bet.legs.filter((l) => (l.eid || bet.eid) === eid);
      const otherLegs = bet.legs.filter((l) => (l.eid || bet.eid) !== eid);
      const crossGameWaitingOnOtherEvent =
        bet.status === 'pending' &&
        legsOnGame.every((l) => l.res != null) &&
        otherLegs.some((ol) => {
          const otherEid = ol.eid || bet.eid || '';
          const otherBox = otherEid ? boxscoresByEid[otherEid] : undefined;
          return ol.res == null && (!otherEid || !hasConfirmedBoxscoreStats(otherBox));
        });

      if (bet.status === 'pending' && !crossGameWaitingOnOtherEvent) {
        sameDayBetsPendingCount++;
      }

      let betGameLegsSettled = 0;
      let betGameLegsPending = 0;
      const seenLegKeysInBet = new Map<string, number>();

      for (const leg of legsOnGame) {
        betLegsTotal++;
        const legSettled = leg.res === true || leg.res === false || leg.res === 'void';
        if (legSettled) {
          betGameLegsSettled++;
          betLegsSettled++;
        } else {
          betGameLegsPending++;
          betLegsPending++;
          pendingBetLegsLabels.push(`Bet #${bet.id}: ${leg.name} ${leg.stat} ${leg.line}+`);
        }

        const legDupKey = `${eid}|${leg.pid}|${leg.stat}|${leg.line}`;
        const prevCount = seenLegKeysInBet.get(legDupKey) || 0;
        seenLegKeysInBet.set(legDupKey, prevCount + 1);
        if (prevCount === 1 && legSettled) {
          duplicateSettlementIssues.push(
            `Bet #${bet.id} has duplicate settled leg ${leg.name} ${leg.stat} ${leg.line}+`
          );
        }

        // Shadow vs placed bet outcome agreement
        const matchingShadows = shadowsBySelectionKey.get(legDupKey) || [];
        const matchedShadow =
          matchingShadows.find((s) => s.placedBetId === bet.id) || matchingShadows[0];
        if (matchedShadow) {
          const shadowHasOutcome = isShadowSelectionSettled(matchedShadow);
          if (playerStatsReceived && legSettled !== shadowHasOutcome) {
            agreementMismatches.push(
              `Bet #${bet.id} ${leg.name} ${leg.stat} ${leg.line}+: placed leg is ${
                legSettled ? fmtOutcome(leg.res, leg.act) : 'Pending'
              }, shadow record is ${
                shadowHasOutcome ? fmtOutcome(matchedShadow.res, matchedShadow.act) : 'Pending'
              }`
            );
          } else if (legSettled && shadowHasOutcome) {
            if (leg.res !== matchedShadow.res) {
              agreementMismatches.push(
                `Bet #${bet.id} ${leg.name} ${leg.stat} ${leg.line}+: placed = ${fmtOutcome(
                  leg.res,
                  leg.act
                )}, shadow = ${fmtOutcome(matchedShadow.res, matchedShadow.act)}`
              );
            } else if (
              typeof leg.res === 'boolean' &&
              typeof matchedShadow.res === 'boolean' &&
              leg.act != null &&
              matchedShadow.act != null &&
              leg.act !== matchedShadow.act
            ) {
              agreementMismatches.push(
                `Bet #${bet.id} ${leg.name} ${leg.stat} ${leg.line}+: placed actual ${leg.act} vs shadow actual ${matchedShadow.act}`
              );
            }
          }
        }
      }

      // Internal consistency of bet status vs legs when all legs are decided
      const liveLegs = bet.legs.filter((l) => l.res !== 'void');
      const allLegsDecided = bet.legs.length > 0 && bet.legs.every((l) => l.res != null);
      if (allLegsDecided) {
        const expectedStatus: SavedBet['status'] =
          liveLegs.length === 0
            ? 'void'
            : liveLegs.some((l) => l.res === false)
              ? 'lost'
              : 'won';
        if (bet.status !== expectedStatus) {
          agreementMismatches.push(
            `Bet #${bet.id} status is "${bet.status}" but settled legs indicate "${expectedStatus}"`
          );
        }
      }

      betDetails.push({
        betId: bet.id,
        gameLabel: bet.game,
        status: bet.status,
        stake: bet.stake,
        odds: bet.odds,
        legsOnGameTotal: legsOnGame.length,
        legsOnGameSettled: betGameLegsSettled,
        legsOnGamePending: betGameLegsPending,
        crossGameWaitingOnOtherEvent,
        legSummaries: legsOnGame.map(
          (l) => `${l.name} ${l.stat} ${l.line}+ (${fmtOutcome(l.res, l.act)})`
        ),
      });
    }

    const incorrectlyPendingItems: string[] = [];
    if (finalStatusConfirmed && playerStatsReceived) {
      shadowPendingRows.forEach((s) => {
        incorrectlyPendingItems.push(`Shadow: ${s.name} ${s.stat} ${s.line}+`);
      });
      pendingBetLegsLabels.forEach((lbl) => {
        incorrectlyPendingItems.push(lbl);
      });
      if (betLegsPending === 0 && sameDayBetsPendingCount > 0) {
        gameBets
          .filter((b) => b.status === 'pending')
          .forEach((b) => {
            incorrectlyPendingItems.push(`Bet #${b.id} status still pending after all legs settled`);
          });
      }
    }

    // Build per-game status + missingReasons
    const missingReasons: string[] = [];
    let gameStatus: GameSyncStatus;

    if (boxErr) {
      gameStatus = 'sync_error';
      missingReasons.push(`Boxscore retrieval failed: ${boxErr}`);
    } else if (inProgress) {
      gameStatus = 'in_progress';
      missingReasons.push('Game is currently in progress');
    } else if (!finalStatusConfirmed) {
      gameStatus = 'scheduled';
      missingReasons.push(`Scheduled to tip off ${startLocalLabel}`);
    } else if (!finalScoresReceived || !playerStatsReceived) {
      gameStatus = 'awaiting_final_results';
      if (!finalScoresReceived) {
        missingReasons.push('Final score not yet confirmed by provider');
      }
      if (!playerStatsReceived) {
        missingReasons.push(
          totalPlayersInBoxscore > 0
            ? `Final player statistics incomplete (${activePlayersWithStats} active players populated)`
            : 'Final player boxscore statistics not yet published by provider'
        );
      }
    } else if (syncingData) {
      gameStatus = 'syncing_data';
      missingReasons.push('Synchronising boxscores, shadow records, and placed bets');
    } else if (
      settlingBets ||
      shadowPending > 0 ||
      betLegsPending > 0 ||
      betsPendingCount > 0 ||
      agreementMismatches.length > 0 ||
      duplicateSettlementIssues.length > 0
    ) {
      gameStatus = 'settling_bets';
      if (shadowPending > 0) {
        missingReasons.push(
          `${shadowPending} shadow selection${shadowPending > 1 ? 's' : ''} awaiting settlement`
        );
      }
      if (betLegsPending > 0) {
        missingReasons.push(
          `${betLegsPending} placed bet leg${betLegsPending > 1 ? 's' : ''} awaiting settlement`
        );
      }
      if (betsPendingCount > 0 && betLegsPending === 0) {
        const crossGameCount = betDetails.filter(
          (bd) => bd.status === 'pending' && bd.crossGameWaitingOnOtherEvent
        ).length;
        if (crossGameCount > 0) {
          missingReasons.push(
            `${crossGameCount} cross-game bet${crossGameCount > 1 ? 's' : ''} still pending remaining leg in another game`
          );
        } else {
          missingReasons.push(
            `${betsPendingCount} actual placed bet${betsPendingCount > 1 ? 's' : ''} still pending`
          );
        }
      }
      if (agreementMismatches.length > 0) {
        missingReasons.push(
          `${agreementMismatches.length} shadow/bet outcome mismatch${
            agreementMismatches.length > 1 ? 'es' : ''
          } detected`
        );
      }
      if (duplicateSettlementIssues.length > 0) {
        missingReasons.push(
          `${duplicateSettlementIssues.length} duplicate settlement issue${
            duplicateSettlementIssues.length > 1 ? 's' : ''
          } detected`
        );
      }
    } else {
      gameStatus = 'complete';
    }

    // 7 Verification Checks
    const checks: GameVerificationCheck[] = [
      {
        id: 'genuine_final_status',
        label: 'Game reached genuine final status',
        passed: finalStatusConfirmed,
        applicable: true,
        detail: finalStatusConfirmed
          ? `Confirmed final (${box?.detail || 'Final'})`
          : inProgress
            ? `Game live (${box?.detail || 'In Progress'})`
            : 'Game has not reached final status yet',
      },
      {
        id: 'final_stats_retrieved',
        label: 'Final scores & player statistics retrieved',
        passed: finalScoresReceived && playerStatsReceived,
        applicable: true,
        detail:
          finalScoresReceived && playerStatsReceived
            ? `${box?.score || 'Score confirmed'} · ${activePlayersWithStats} active players recorded`
            : finalStatusConfirmed
              ? 'Waiting on confirmed final scores or complete player boxscore statistics'
              : 'Waiting for game completion',
      },
      {
        id: 'shadow_selections_processed',
        label: 'Each relevant shadow selection processed',
        passed: finalStatusConfirmed && playerStatsReceived && shadowPending === 0,
        applicable: true,
        detail:
          relevantShadows.length === 0
            ? excludedShadows.length + unavailableShadows.length > 0
              ? `0 relevant selections (${excludedShadows.length} excluded, ${unavailableShadows.length} market unavailable reported separately)`
              : '0 shadow selections logged for this game'
            : shadowPending === 0
              ? `${shadowSettled}/${relevantShadows.length} processed (${shadowHits} hit, ${shadowMisses} miss${
                  shadowVoids > 0 ? `, ${shadowVoids} void` : ''
                })`
              : `${shadowPending} of ${relevantShadows.length} relevant selections still pending`,
      },
      {
        id: 'placed_bets_settled',
        label: 'Each actual placed bet settled',
        passed:
          finalStatusConfirmed &&
          playerStatsReceived &&
          betLegsPending === 0 &&
          betsPendingCount === 0,
        applicable: true,
        detail:
          gameBets.length === 0
            ? '0 actual placed bets on this game'
            : betLegsPending === 0 && betsPendingCount === 0
              ? `${betsSettledCount}/${gameBets.length} placed bet${gameBets.length > 1 ? 's' : ''} settled`
              : betsPendingCount > 0 && betLegsPending === 0
                ? `${betLegsSettled}/${betLegsTotal} game legs settled (${betsPendingCount} bet still pending final multi settlement)`
                : `${betsPendingCount} pending bet${betsPendingCount > 1 ? 's' : ''}, ${betLegsPending} pending leg${betLegsPending > 1 ? 's' : ''}`,
      },
      {
        id: 'shadow_bet_agreement',
        label: 'Shadow log & actual bets agree on outcomes',
        passed: agreementMismatches.length === 0,
        applicable: true,
        detail:
          agreementMismatches.length === 0
            ? 'All matching shadow and placed-bet records agree'
            : agreementMismatches[0],
      },
      {
        id: 'no_duplicate_settlement',
        label: 'No selection settled more than once',
        passed: duplicateSettlementIssues.length === 0,
        applicable: true,
        detail:
          duplicateSettlementIssues.length === 0
            ? 'No duplicate shadow records or duplicate bet legs'
            : duplicateSettlementIssues[0],
      },
      {
        id: 'no_incorrectly_pending',
        label: 'No selections incorrectly left pending',
        passed: incorrectlyPendingItems.length === 0,
        applicable: finalStatusConfirmed && playerStatsReceived,
        detail:
          !(finalStatusConfirmed && playerStatsReceived)
            ? 'Pending check activates once final player statistics arrive'
            : incorrectlyPendingItems.length === 0
              ? 'Zero selections or bets incorrectly left pending'
              : `${incorrectlyPendingItems.length} item(s) still pending despite confirmed stats: ${incorrectlyPendingItems
                  .slice(0, 2)
                  .join('; ')}`,
      },
    ];

    const gameStateDetail = inProgress
      ? box?.detail || 'Live'
      : finalStatusConfirmed
        ? box?.detail || 'Final'
        : `Scheduled · ${startLocalLabel}`;

    return {
      eid,
      shortName: game.shortName || `${awayTeam.abbr} @ ${homeTeam.abbr}`,
      awayTeam,
      homeTeam,
      startIso: game.date,
      startLocalLabel,
      gameStatus,
      statusLabel: GAME_STATUS_LABELS[gameStatus],
      gameStateDetail,
      score: box?.score || '—',
      finalStatusConfirmed,
      finalScoresReceived,
      playerStatsReceived,
      activePlayersWithStats,
      totalPlayersInBoxscore,
      shadowTotalRelevant: relevantShadows.length,
      shadowSettled,
      shadowHits,
      shadowMisses,
      shadowVoids,
      shadowPending,
      shadowExcluded: excludedShadows.length,
      shadowUnavailable: unavailableShadows.length,
      betsAssociated: gameBets.length,
      betsSettled: betsSettledCount,
      betsPending: betsPendingCount,
      betLegsTotal,
      betLegsSettled,
      betLegsPending,
      hasUnsettledBets: betLegsPending > 0 || sameDayBetsPendingCount > 0 || betsPendingCount > 0,
      agreementMismatches,
      duplicateSettlementIssues,
      incorrectlyPendingItems,
      missingReasons,
      boxscoreError: boxErr,
      checks,
      shadowDetails,
      betDetails,
    };
  });

  // Check for any orphaned pending shadow logs / placed bets tagged on `day` that are not matched to any scoreboard game
  const orphanDayIssues: string[] = [];
  const unmatchedPendingShadows = shadowLogs.filter((sl) => {
    if (sl.eid && gameIdsOnDay.has(sl.eid)) return false;
    if (isShadowSelectionExcluded(sl) || isShadowSelectionUnavailable(sl)) return false;
    if (!sl.start) return false;
    const d = auDay(new Date(sl.start));
    return d === day && !isShadowSelectionSettled(sl);
  });
  if (unmatchedPendingShadows.length > 0) {
    orphanDayIssues.push(
      `${unmatchedPendingShadows.length} pending shadow selection(s) on ${day} have no matching scoreboard game`
    );
  }

  const unmatchedPendingBets = activeBets.filter((b) => {
    if (b.status !== 'pending') return false;
    const touchesKnownGame =
      (b.eid && gameIdsOnDay.has(b.eid)) || b.legs.some((l) => l.eid && gameIdsOnDay.has(l.eid));
    if (touchesKnownGame) return false;
    if (!b.start) return false;
    return auDay(new Date(b.start)) === day;
  });
  if (unmatchedPendingBets.length > 0) {
    orphanDayIssues.push(
      `${unmatchedPendingBets.length} pending placed bet(s) on ${day} could not be matched to a scoreboard game`
    );
  }

  // Summary metrics
  const gamesCompleted = gameReports.filter(
    (g) => g.finalStatusConfirmed && g.finalScoresReceived && g.playerStatsReceived
  ).length;
  const gamesAwaitingFinalResults = gameReports.filter(
    (g) => g.gameStatus === 'awaiting_final_results'
  ).length;
  const gamesInProgress = gameReports.filter((g) => g.gameStatus === 'in_progress').length;
  const gamesScheduledPendingStart = gameReports.filter((g) => g.gameStatus === 'scheduled').length;
  const gamesWithErrors = gameReports.filter((g) => g.gameStatus === 'sync_error').length;

  const summary: GameDaySummaryMetrics = {
    totalGamesScheduled: gameReports.length,
    gamesCompleted,
    gamesAwaitingFinalResults,
    gamesInProgress,
    gamesScheduledPendingStart,
    gamesWithErrors,
    totalShadowSelections: gameReports.reduce((a, g) => a + g.shadowTotalRelevant, 0),
    settledShadowSelections: gameReports.reduce((a, g) => a + g.shadowSettled, 0),
    shadowHits: gameReports.reduce((a, g) => a + g.shadowHits, 0),
    shadowMisses: gameReports.reduce((a, g) => a + g.shadowMisses, 0),
    shadowVoids: gameReports.reduce((a, g) => a + g.shadowVoids, 0),
    pendingShadowSelections: gameReports.reduce((a, g) => a + g.shadowPending, 0),
    excludedShadowSelections: gameReports.reduce((a, g) => a + g.shadowExcluded, 0),
    unavailableShadowSelections: gameReports.reduce((a, g) => a + g.shadowUnavailable, 0),
    actualBetsTotal,
    actualBetsSettled,
    actualBetsPending,
    lastSuccessfulSyncAt,
  };

  // Compute strict Overall Status
  const missingRequirements: string[] = [];
  let overallStatus: GameDayOverallStatus;
  let overallExplanation = '';
  let effectiveSyncError = syncError;

  const boxErrorGames = gameReports.filter((g) => Boolean(g.boxscoreError));
  if (!effectiveSyncError && boxErrorGames.length > 0) {
    effectiveSyncError = `Boxscore retrieval failed for ${boxErrorGames
      .map((g) => `${g.shortName} (${g.boxscoreError})`)
      .join('; ')}`;
  }

  if (effectiveSyncError) {
    overallStatus = 'sync_error';
    overallExplanation = effectiveSyncError;
    missingRequirements.push(effectiveSyncError);
  } else if (gameReports.length === 0) {
    if (orphanDayIssues.length > 0) {
      overallStatus = 'settling_bets';
      overallExplanation = orphanDayIssues.join(' · ');
      missingRequirements.push(...orphanDayIssues);
    } else if (syncingData) {
      overallStatus = 'syncing_data';
      overallExplanation = 'Checking ESPN schedule and Leg Picker records for this date.';
      missingRequirements.push('Initial schedule sync still running.');
    } else {
      overallStatus = 'games_scheduled';
      overallExplanation = `No NBA games scheduled on ${day} (Australian local time).`;
      missingRequirements.push('No NBA games scheduled for this date.');
    }
  } else if (gamesInProgress > 0) {
    overallStatus = 'games_in_progress';
    overallExplanation = `${gamesInProgress} game${gamesInProgress > 1 ? 's are' : ' is'} currently in progress${
      gamesScheduledPendingStart > 0 ? ` (${gamesScheduledPendingStart} still scheduled)` : ''
    }.`;
    gameReports
      .filter((g) => g.gameStatus === 'in_progress' || g.gameStatus === 'scheduled')
      .forEach((g) => missingRequirements.push(`${g.shortName}: ${g.statusLabel}`));
  } else if (gamesScheduledPendingStart > 0) {
    overallStatus = 'games_scheduled';
    overallExplanation = `${gamesScheduledPendingStart} game${
      gamesScheduledPendingStart > 1 ? 's' : ''
    } still waiting to start${
      gamesCompleted > 0 ? ` (${gamesCompleted} already final with stats)` : ''
    }.`;
    gameReports
      .filter((g) => g.gameStatus === 'scheduled' || g.gameStatus === 'awaiting_final_results')
      .forEach((g) => missingRequirements.push(`${g.shortName}: ${g.missingReasons[0] || g.statusLabel}`));
  } else if (gamesAwaitingFinalResults > 0) {
    overallStatus = 'awaiting_final_results';
    overallExplanation = `All ${gameReports.length} games have finished, waiting for confirmed final scores and player statistics on ${gamesAwaitingFinalResults} game${
      gamesAwaitingFinalResults > 1 ? 's' : ''
    }.`;
    gameReports
      .filter((g) => g.gameStatus === 'awaiting_final_results')
      .forEach((g) =>
        missingRequirements.push(`${g.shortName}: ${g.missingReasons.join('; ')}`)
      );
  } else if (syncingData) {
    overallStatus = 'syncing_data';
    overallExplanation =
      'Final game results are available. Leg Picker is currently synchronising records.';
    missingRequirements.push('Data synchronisation in progress.');
  } else {
    const gamesNeedingSettlement = gameReports.filter((g) => g.gameStatus === 'settling_bets');
    if (
      settlingBets ||
      gamesNeedingSettlement.length > 0 ||
      orphanDayIssues.length > 0
    ) {
      overallStatus = 'settling_bets';
      const reasons: string[] = [];
      if (summary.pendingShadowSelections > 0) {
        reasons.push(
          `${summary.pendingShadowSelections} shadow selection${
            summary.pendingShadowSelections > 1 ? 's' : ''
          } pending`
        );
      }
      if (summary.actualBetsPending > 0) {
        reasons.push(
          `${summary.actualBetsPending} placed bet${summary.actualBetsPending > 1 ? 's' : ''} pending`
        );
      }
      const mismatchCount = gameReports.reduce((a, g) => a + g.agreementMismatches.length, 0);
      const dupCount = gameReports.reduce((a, g) => a + g.duplicateSettlementIssues.length, 0);
      if (mismatchCount > 0) reasons.push(`${mismatchCount} outcome mismatch(es)`);
      if (dupCount > 0) reasons.push(`${dupCount} duplicate settlement issue(s)`);

      overallExplanation =
        reasons.length > 0
          ? `Final stats received. Still resolving: ${reasons.join(', ')}.`
          : 'Game results received; awaiting final bet settlement pass.';

      gamesNeedingSettlement.forEach((g) =>
        missingRequirements.push(`${g.shortName}: ${g.missingReasons.join('; ')}`)
      );
      missingRequirements.push(...orphanDayIssues);
    } else if (lastSuccessfulSyncAt == null) {
      overallStatus = 'syncing_data';
      overallExplanation = 'Waiting for latest sync verification to complete cleanly.';
      missingRequirements.push('Latest sync has not completed cleanly yet.');
    } else {
      overallStatus = 'complete';
      overallExplanation = `All ${gameReports.length} games finished, final scores and player stats confirmed, ${summary.settledShadowSelections} shadow selections processed, and ${summary.actualBetsSettled} placed bets reconciled.`;
    }
  }

  return {
    day,
    overallStatus,
    overallLabel: OVERALL_STATUS_LABELS[overallStatus],
    overallExplanation,
    missingRequirements,
    syncError: effectiveSyncError,
    summary,
    games: gameReports,
    orphanDayIssues,
  };
}
