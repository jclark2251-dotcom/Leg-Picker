import React, { useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Clock,
  RefreshCw,
  ShieldCheck,
  XCircle,
} from 'lucide-react';
import type {
  GameDayOverallStatus,
  GameDaySyncReport,
  GameSyncReport,
  GameSyncStatus,
} from '../lib/gameDaySync';
import { addDays, auDay, fmtAuDateTime } from '../lib/dates';
import { MatchupLabel } from './TeamLogo';

interface GameDaySyncPanelProps {
  selectedDay: string;
  onSelectDay: (day: string) => void;
  report: GameDaySyncReport;
  syncing: boolean;
  settling: boolean;
  onRecheckNow: () => void;
  isDark?: boolean;
}

function overallBadgeStyle(status: GameDayOverallStatus): {
  pill: string;
  cardBorder: string;
  iconBg: string;
} {
  switch (status) {
    case 'complete':
      return {
        pill: 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 border-emerald-500/30',
        cardBorder: 'border-emerald-500/40',
        iconBg: 'bg-emerald-500/15 text-emerald-600 dark:text-emerald-400',
      };
    case 'games_in_progress':
      return {
        pill: 'bg-sky-500/15 text-sky-700 dark:text-sky-300 border-sky-500/30',
        cardBorder: 'border-sky-500/35',
        iconBg: 'bg-sky-500/15 text-sky-600 dark:text-sky-400',
      };
    case 'awaiting_final_results':
      return {
        pill: 'bg-amber-500/15 text-amber-700 dark:text-amber-300 border-amber-500/30',
        cardBorder: 'border-amber-500/40',
        iconBg: 'bg-amber-500/15 text-amber-600 dark:text-amber-400',
      };
    case 'syncing_data':
      return {
        pill: 'bg-indigo-500/15 text-indigo-700 dark:text-indigo-300 border-indigo-500/30',
        cardBorder: 'border-indigo-500/35',
        iconBg: 'bg-indigo-500/15 text-indigo-600 dark:text-indigo-400',
      };
    case 'settling_bets':
      return {
        pill: 'bg-orange-500/15 text-orange-700 dark:text-orange-300 border-orange-500/30',
        cardBorder: 'border-orange-500/40',
        iconBg: 'bg-orange-500/15 text-orange-600 dark:text-orange-400',
      };
    case 'sync_error':
      return {
        pill: 'bg-rose-500/15 text-rose-700 dark:text-rose-300 border-rose-500/35',
        cardBorder: 'border-rose-500/45',
        iconBg: 'bg-rose-500/15 text-rose-600 dark:text-rose-400',
      };
    case 'games_scheduled':
    default:
      return {
        pill: 'bg-slate-500/12 text-slate-700 dark:text-slate-300 border-slate-400/30',
        cardBorder: 'border-slate-200 dark:border-slate-800',
        iconBg: 'bg-slate-500/12 text-slate-600 dark:text-slate-400',
      };
  }
}

function gameBadgeClass(status: GameSyncStatus): string {
  switch (status) {
    case 'complete':
      return 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300';
    case 'in_progress':
      return 'bg-sky-500/15 text-sky-700 dark:text-sky-300';
    case 'awaiting_final_results':
      return 'bg-amber-500/15 text-amber-700 dark:text-amber-300';
    case 'syncing_data':
      return 'bg-indigo-500/15 text-indigo-700 dark:text-indigo-300';
    case 'settling_bets':
      return 'bg-orange-500/15 text-orange-700 dark:text-orange-300';
    case 'sync_error':
      return 'bg-rose-500/15 text-rose-700 dark:text-rose-300';
    case 'scheduled':
    default:
      return 'bg-slate-500/15 text-slate-600 dark:text-slate-300';
  }
}

function StatusIcon({ status }: { status: GameDayOverallStatus }) {
  if (status === 'complete') return <CheckCircle2 className="w-5 h-5" />;
  if (status === 'sync_error') return <XCircle className="w-5 h-5" />;
  if (status === 'syncing_data') return <RefreshCw className="w-5 h-5 animate-spin" />;
  if (status === 'awaiting_final_results' || status === 'settling_bets') {
    return <AlertTriangle className="w-5 h-5" />;
  }
  return <Clock className="w-5 h-5" />;
}

export const GameDaySyncPanel: React.FC<GameDaySyncPanelProps> = ({
  selectedDay,
  onSelectDay,
  report,
  syncing,
  settling,
  onRecheckNow,
  isDark = false,
}) => {
  const [expandedEids, setExpandedEids] = useState<Record<string, boolean>>({});
  const todayAu = auDay(new Date());
  const yesterdayAu = addDays(todayAu, -1);

  const toggleGame = (eid: string) => {
    setExpandedEids((prev) => ({ ...prev, [eid]: !prev[eid] }));
  };

  const styles = overallBadgeStyle(report.overallStatus);
  const s = report.summary;
  const lastSyncLabel = s.lastSuccessfulSyncAt
    ? fmtAuDateTime(new Date(s.lastSuccessfulSyncAt).toISOString())
    : 'Not verified yet';

  return (
    <div className="space-y-3">
      {/* Day Selector & Sync Action Bar */}
      <div className="rounded-2xl bg-white dark:bg-[#141922] border border-slate-200 dark:border-slate-800 p-3.5 flex items-center justify-between gap-2.5 flex-wrap">
        <div className="flex items-center gap-1.5 flex-wrap">
          <button
            type="button"
            onClick={() => onSelectDay(todayAu)}
            className={`px-2.5 py-1.5 rounded-lg text-xs font-bold transition-colors ${
              selectedDay === todayAu
                ? 'bg-slate-900 dark:bg-white text-white dark:text-slate-900'
                : 'bg-[#f4f5f8] dark:bg-[#0b0e14] text-slate-600 dark:text-slate-300 border border-slate-200 dark:border-slate-800'
            }`}
          >
            Today ({todayAu.slice(5)})
          </button>
          <button
            type="button"
            onClick={() => onSelectDay(yesterdayAu)}
            className={`px-2.5 py-1.5 rounded-lg text-xs font-bold transition-colors ${
              selectedDay === yesterdayAu
                ? 'bg-slate-900 dark:bg-white text-white dark:text-slate-900'
                : 'bg-[#f4f5f8] dark:bg-[#0b0e14] text-slate-600 dark:text-slate-300 border border-slate-200 dark:border-slate-800'
            }`}
          >
            Yesterday ({yesterdayAu.slice(5)})
          </button>
          <input
            type="date"
            aria-label="Select NBA game day (Australian time)"
            value={selectedDay}
            onChange={(e) => {
              if (e.target.value) onSelectDay(e.target.value);
            }}
            className="px-2.5 py-1 rounded-lg text-xs font-mono-num bg-[#f4f5f8] dark:bg-[#0b0e14] text-slate-900 dark:text-white border border-slate-200 dark:border-slate-800"
          />
        </div>

        <div className="flex items-center gap-2.5 flex-wrap">
          <span className="text-[11px] font-mono-num text-slate-500 dark:text-slate-400">
            Last sync: {lastSyncLabel}
          </span>
          <button
            type="button"
            disabled={syncing || settling}
            onClick={onRecheckNow}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-slate-900 dark:bg-white text-white dark:text-slate-900 text-xs font-bold hover:opacity-90 disabled:opacity-50 transition-opacity"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${syncing || settling ? 'animate-spin' : ''}`} />
            {syncing ? 'Checking…' : settling ? 'Settling…' : 'Recheck & Settle'}
          </button>
        </div>
      </div>

      {/* Overall Game Day Status Card */}
      <div
        className={`rounded-2xl bg-white dark:bg-[#141922] border ${styles.cardBorder} p-4 space-y-2.5`}
      >
        <div className="flex items-start justify-between gap-3 flex-wrap">
          <div className="flex items-start gap-3">
            <div className={`w-10 h-10 rounded-xl flex items-center justify-center shrink-0 ${styles.iconBg}`}>
              <StatusIcon status={report.overallStatus} />
            </div>
            <div>
              <div className="flex items-center gap-2 flex-wrap">
                <span className="text-xs font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400">
                  Game Day Sync Status · {report.day} (AU)
                </span>
                <span className={`px-2 py-0.5 rounded-md text-xs font-bold border ${styles.pill}`}>
                  {report.overallLabel}
                </span>
              </div>
              <p className="text-sm font-medium text-slate-900 dark:text-white mt-1">
                {report.overallExplanation}
              </p>
            </div>
          </div>
          <span className="text-[11px] text-slate-500 dark:text-slate-400">
            Reuses 45s ESPN &amp; settlement sync
          </span>
        </div>

        {report.missingRequirements.length > 0 && report.overallStatus !== 'complete' && (
          <div className="rounded-xl bg-[#f4f5f8] dark:bg-[#0b0e14] border border-slate-200 dark:border-slate-800 px-3 py-2.5 text-xs space-y-1">
            <div className="font-bold text-slate-700 dark:text-slate-200">
              {report.overallStatus === 'sync_error'
                ? 'Sync error details:'
                : 'Required before this game day can be marked Complete:'}
            </div>
            <ul className="list-disc pl-4 space-y-0.5 text-slate-600 dark:text-slate-300">
              {report.missingRequirements.slice(0, 8).map((item, idx) => (
                <li key={idx}>{item}</li>
              ))}
              {report.missingRequirements.length > 8 && (
                <li>+{report.missingRequirements.length - 8} more item(s) below</li>
              )}
            </ul>
          </div>
        )}
      </div>

      {/* Top Summary Metrics */}
      <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-2.5">
        <div className="rounded-2xl bg-white dark:bg-[#141922] border border-slate-200 dark:border-slate-800 p-3">
          <div className="text-[11px] text-slate-500 dark:text-slate-400">Games Scheduled</div>
          <div className="text-xl font-extrabold font-mono-num text-slate-900 dark:text-white mt-0.5">
            {s.totalGamesScheduled}
          </div>
          <div className="text-[11px] font-mono-num text-slate-500 dark:text-slate-400">
            {s.gamesScheduledPendingStart} pre-tip
          </div>
        </div>

        <div className="rounded-2xl bg-white dark:bg-[#141922] border border-slate-200 dark:border-slate-800 p-3">
          <div className="text-[11px] text-slate-500 dark:text-slate-400">Games Completed</div>
          <div className="text-xl font-extrabold font-mono-num text-emerald-600 dark:text-emerald-400 mt-0.5">
            {s.gamesCompleted}
          </div>
          <div className="text-[11px] font-mono-num text-slate-500 dark:text-slate-400">
            {s.gamesInProgress} live · {s.gamesAwaitingFinalResults} awaiting stats
          </div>
        </div>

        <div className="rounded-2xl bg-white dark:bg-[#141922] border border-slate-200 dark:border-slate-800 p-3">
          <div className="text-[11px] text-slate-500 dark:text-slate-400">Awaiting / In Progress</div>
          <div className="text-xl font-extrabold font-mono-num text-slate-900 dark:text-white mt-0.5">
            {s.gamesAwaitingFinalResults} / {s.gamesInProgress}
          </div>
          <div className="text-[11px] text-slate-500 dark:text-slate-400">
            awaiting stats / live
          </div>
        </div>

        <div className="rounded-2xl bg-white dark:bg-[#141922] border border-slate-200 dark:border-slate-800 p-3">
          <div className="text-[11px] text-slate-500 dark:text-slate-400">Shadow Selections</div>
          <div className="text-xl font-extrabold font-mono-num text-slate-900 dark:text-white mt-0.5">
            {s.settledShadowSelections}/{s.totalShadowSelections}
          </div>
          <div className="text-[11px] font-mono-num text-slate-500 dark:text-slate-400">
            {s.pendingShadowSelections} pending
            {s.shadowVoids > 0 ? ` · ${s.shadowVoids} void` : ''}
          </div>
        </div>

        <div className="rounded-2xl bg-white dark:bg-[#141922] border border-slate-200 dark:border-slate-800 p-3 col-span-2 sm:col-span-1">
          <div className="text-[11px] text-slate-500 dark:text-slate-400">Actual Bets</div>
          <div className="text-xl font-extrabold font-mono-num text-slate-900 dark:text-white mt-0.5">
            {s.actualBetsSettled}/{s.actualBetsTotal}
          </div>
          <div
            className={`text-[11px] font-mono-num ${
              s.actualBetsPending > 0
                ? 'text-orange-600 dark:text-orange-400 font-bold'
                : 'text-slate-500 dark:text-slate-400'
            }`}
          >
            {s.actualBetsSettled} settled · {s.actualBetsPending} pending
          </div>
        </div>
      </div>

      {(s.excludedShadowSelections > 0 || s.unavailableShadowSelections > 0) && (
        <div className="rounded-xl bg-white dark:bg-[#141922] border border-slate-200 dark:border-slate-800 px-3.5 py-2 text-xs text-slate-600 dark:text-slate-300 flex items-center justify-between gap-2 flex-wrap">
          <span>
            Non-bettable records tracked separately (not counted as failed settlements):
          </span>
          <span className="font-mono-num font-semibold">
            {s.excludedShadowSelections} excluded · {s.unavailableShadowSelections} market unavailable
          </span>
        </div>
      )}

      {/* Game-by-Game Breakdown */}
      <div className="space-y-2.5">
        <div className="flex items-center justify-between px-1">
          <span className="text-xs font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400">
            Game-by-Game Verification ({report.games.length})
          </span>
          <span className="text-[11px] text-slate-500 dark:text-slate-400">
            Tap any game to inspect checks &amp; records
          </span>
        </div>

        {report.games.length === 0 ? (
          <div className="rounded-2xl bg-white dark:bg-[#141922] border border-slate-200 dark:border-slate-800 p-4 text-sm text-slate-500 dark:text-slate-400">
            {syncing
              ? 'Loading NBA scoreboard for this Australian date…'
              : 'No NBA games found on ESPN scoreboard for this Australian date.'}
          </div>
        ) : (
          report.games.map((g) => (
            <GameSyncRow
              key={g.eid}
              game={g}
              expanded={Boolean(expandedEids[g.eid])}
              onToggle={() => toggleGame(g.eid)}
              isDark={isDark}
            />
          ))
        )}
      </div>
    </div>
  );
};

interface GameSyncRowProps {
  game: GameSyncReport;
  expanded: boolean;
  onToggle: () => void;
  isDark: boolean;
}

const GameSyncRow: React.FC<GameSyncRowProps> = ({ game, expanded, onToggle, isDark }) => {
  const passedChecks = game.checks.filter((c) => c.passed).length;

  return (
    <div className="rounded-2xl bg-white dark:bg-[#141922] border border-slate-200 dark:border-slate-800 overflow-hidden">
      <button
        type="button"
        onClick={onToggle}
        className="w-full text-left p-3.5 hover:bg-slate-50/70 dark:hover:bg-slate-900/40 transition-colors"
      >
        <div className="flex items-start justify-between gap-2.5 flex-wrap">
          <div className="min-w-0">
            <div className="font-bold text-sm text-slate-900 dark:text-white flex items-center gap-2 flex-wrap">
              <MatchupLabel name={`${game.awayTeam.abbr} @ ${game.homeTeam.abbr}`} size={18} isDark={isDark} />
              {game.score !== '—' && (
                <span className="text-xs font-mono-num font-semibold text-slate-500 dark:text-slate-400">
                  ({game.score})
                </span>
              )}
            </div>
            <div className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
              {game.awayTeam.name} at {game.homeTeam.name} · {game.startLocalLabel}
            </div>
          </div>

          <div className="flex items-center gap-2 shrink-0">
            <span className={`px-2 py-0.5 rounded-md text-xs font-bold ${gameBadgeClass(game.gameStatus)}`}>
              {game.statusLabel}
            </span>
            {expanded ? (
              <ChevronUp className="w-4 h-4 text-slate-400" />
            ) : (
              <ChevronDown className="w-4 h-4 text-slate-400" />
            )}
          </div>
        </div>

        {/* Compact Status Strip */}
        <div className="mt-2.5 grid grid-cols-2 sm:grid-cols-4 gap-2 text-[11px] font-mono-num">
          <div className="rounded-lg bg-[#f4f5f8] dark:bg-[#0b0e14] px-2.5 py-1.5">
            <span className="text-slate-500 dark:text-slate-400">Scores: </span>
            <span
              className={`font-bold ${
                game.finalScoresReceived
                  ? 'text-emerald-600 dark:text-emerald-400'
                  : 'text-slate-700 dark:text-slate-300'
              }`}
            >
              {game.finalScoresReceived ? 'Received' : game.finalStatusConfirmed ? 'Missing' : 'Pending'}
            </span>
          </div>

          <div className="rounded-lg bg-[#f4f5f8] dark:bg-[#0b0e14] px-2.5 py-1.5">
            <span className="text-slate-500 dark:text-slate-400">Player Stats: </span>
            <span
              className={`font-bold ${
                game.playerStatsReceived
                  ? 'text-emerald-600 dark:text-emerald-400'
                  : game.finalStatusConfirmed
                    ? 'text-amber-600 dark:text-amber-400'
                    : 'text-slate-700 dark:text-slate-300'
              }`}
            >
              {game.playerStatsReceived
                ? `Confirmed (${game.activePlayersWithStats})`
                : game.finalStatusConfirmed
                  ? 'Awaiting'
                  : 'Pending'}
            </span>
          </div>

          <div className="rounded-lg bg-[#f4f5f8] dark:bg-[#0b0e14] px-2.5 py-1.5">
            <span className="text-slate-500 dark:text-slate-400">Shadow: </span>
            <span className="font-bold text-slate-900 dark:text-white">
              {game.shadowSettled}/{game.shadowTotalRelevant}
            </span>
            {game.shadowPending > 0 && (
              <span className="text-orange-600 dark:text-orange-400 font-bold">
                {' '}({game.shadowPending} pend)
              </span>
            )}
          </div>

          <div className="rounded-lg bg-[#f4f5f8] dark:bg-[#0b0e14] px-2.5 py-1.5">
            <span className="text-slate-500 dark:text-slate-400">Bets: </span>
            <span
              className={`font-bold ${
                game.betsPending > 0
                  ? 'text-orange-600 dark:text-orange-400'
                  : 'text-slate-900 dark:text-white'
              }`}
            >
              {game.betsAssociated === 0
                ? '0 placed'
                : game.betsPending > 0
                  ? `${game.betsPending} unsettled`
                  : `${game.betsSettled}/${game.betsAssociated} settled`}
            </span>
          </div>
        </div>
      </button>

      {expanded && (
        <div className="border-t border-slate-100 dark:border-slate-800 p-3.5 bg-[#fafbfc] dark:bg-[#10141c] space-y-3 text-xs">
          {/* 7 Verification Checks */}
          <div className="space-y-1.5">
            <div className="flex items-center justify-between">
              <span className="font-bold uppercase tracking-wider text-[11px] text-slate-500 dark:text-slate-400 flex items-center gap-1.5">
                <ShieldCheck className="w-3.5 h-3.5" />
                Verification Checks ({passedChecks}/{game.checks.length})
              </span>
              <span className="font-mono-num text-[11px] text-slate-500 dark:text-slate-400">
                ESPN ID: {game.eid} · {game.gameStateDetail}
              </span>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-2 gap-1.5">
              {game.checks.map((chk) => (
                <div
                  key={chk.id}
                  className={`rounded-xl border px-2.5 py-2 flex items-start gap-2 ${
                    chk.passed
                      ? 'bg-white dark:bg-[#141922] border-emerald-500/25'
                      : 'bg-white dark:bg-[#141922] border-amber-500/35'
                  }`}
                >
                  {chk.passed ? (
                    <CheckCircle2 className="w-4 h-4 text-emerald-500 shrink-0 mt-0.5" />
                  ) : (
                    <Clock className="w-4 h-4 text-amber-500 shrink-0 mt-0.5" />
                  )}
                  <div className="min-w-0">
                    <div className="font-semibold text-slate-900 dark:text-white">{chk.label}</div>
                    <div className="text-[11px] text-slate-500 dark:text-slate-400 break-words">
                      {chk.detail}
                    </div>
                  </div>
                </div>
              ))}
            </div>
          </div>

          {/* Shadow Selections Detail */}
          <div className="rounded-xl bg-white dark:bg-[#141922] border border-slate-200 dark:border-slate-800 p-3 space-y-2">
            <div className="flex items-center justify-between gap-2 flex-wrap">
              <span className="font-bold text-slate-900 dark:text-white">
                Leg Picker Selections ({game.shadowTotalRelevant} relevant)
              </span>
              <span className="font-mono-num text-[11px] text-slate-500 dark:text-slate-400">
                {game.shadowHits} hit · {game.shadowMisses} miss · {game.shadowVoids} void ·{' '}
                {game.shadowPending} pending
                {game.shadowExcluded > 0 ? ` · ${game.shadowExcluded} excluded` : ''}
                {game.shadowUnavailable > 0 ? ` · ${game.shadowUnavailable} unoffered` : ''}
              </span>
            </div>

            {game.shadowDetails.length === 0 ? (
              <div className="text-slate-500 dark:text-slate-400">
                No Leg Picker shadow selections recorded for this game.
              </div>
            ) : (
              <div className="divide-y divide-slate-100 dark:divide-slate-800 max-h-56 overflow-y-auto">
                {game.shadowDetails.map((item) => (
                  <div key={item.id} className="py-1.5 flex items-center justify-between gap-2">
                    <div className="min-w-0">
                      <span className="font-semibold text-slate-900 dark:text-white">
                        {item.player}
                      </span>{' '}
                      <span className="font-mono-num text-slate-600 dark:text-slate-300">
                        {item.stat} {item.line}+
                      </span>
                      {item.placed && (
                        <span className="ml-1.5 text-[10px] font-bold px-1.5 py-0.5 rounded bg-indigo-500/15 text-indigo-600 dark:text-indigo-300">
                          Placed
                        </span>
                      )}
                      {(item.bucket === 'excluded' || item.bucket === 'unavailable') && item.reason && (
                        <div className="text-[11px] text-slate-500 dark:text-slate-400 truncate">
                          {item.reason}
                        </div>
                      )}
                    </div>
                    <span
                      className={`font-mono-num text-[11px] font-bold shrink-0 px-2 py-0.5 rounded ${
                        item.bucket === 'settled'
                          ? item.outcomeLabel.startsWith('Hit')
                            ? 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
                            : item.outcomeLabel.startsWith('Void')
                              ? 'bg-slate-500/15 text-slate-700 dark:text-slate-300'
                              : 'bg-rose-500/15 text-rose-700 dark:text-rose-300'
                          : item.bucket === 'pending'
                            ? 'bg-orange-500/15 text-orange-700 dark:text-orange-300'
                            : 'bg-slate-500/10 text-slate-500 dark:text-slate-400'
                      }`}
                    >
                      {item.outcomeLabel}
                    </span>
                  </div>
                ))}
              </div>
            )}
          </div>

          {/* Placed Bets Detail */}
          <div className="rounded-xl bg-white dark:bg-[#141922] border border-slate-200 dark:border-slate-800 p-3 space-y-2">
            <div className="flex items-center justify-between gap-2 flex-wrap">
              <span className="font-bold text-slate-900 dark:text-white">
                Actual Placed Bets ({game.betsAssociated})
              </span>
              <span className="font-mono-num text-[11px] text-slate-500 dark:text-slate-400">
                {game.betLegsSettled}/{game.betLegsTotal} game legs settled
              </span>
            </div>

            {game.betDetails.length === 0 ? (
              <div className="text-slate-500 dark:text-slate-400">
                No actual placed bets linked to this game.
              </div>
            ) : (
              <div className="space-y-1.5">
                {game.betDetails.map((b) => (
                  <div
                    key={b.betId}
                    className="rounded-lg bg-[#f4f5f8] dark:bg-[#0b0e14] p-2 space-y-1"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-semibold text-slate-900 dark:text-white">
                        Bet #{b.betId} · {b.gameLabel} (${b.stake.toFixed(2)} @ {b.odds.toFixed(2)})
                      </span>
                      <span
                        className={`text-[11px] font-bold uppercase px-1.5 py-0.5 rounded ${
                          b.status === 'won'
                            ? 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
                            : b.status === 'lost'
                              ? 'bg-rose-500/15 text-rose-700 dark:text-rose-300'
                              : b.status === 'void'
                                ? 'bg-slate-500/15 text-slate-700 dark:text-slate-300'
                                : 'bg-orange-500/15 text-orange-700 dark:text-orange-300'
                        }`}
                      >
                        {b.status}
                      </span>
                    </div>
                    <div className="text-[11px] font-mono-num text-slate-600 dark:text-slate-300">
                      {b.legSummaries.join(' · ')}
                    </div>
                    {b.crossGameWaitingOnOtherEvent && (
                      <div className="text-[11px] text-amber-600 dark:text-amber-400">
                        This game&apos;s legs are settled; waiting on an unfinished leg in another game.
                      </div>
                    )}
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
};
