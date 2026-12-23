import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertCircle,
  ArrowLeft,
  ChevronRight,
  Loader2,
  RefreshCw,
} from 'lucide-react';
import type {
  HistoryGameDetailResponse,
  HistoryGamePlayerBoxRow,
  HistoryGameTeamStats,
} from '../types';
import {
  fetchHistoryGameDetail,
  HistoryApiError,
} from '../lib/historyApi';
import { PlayerPhoto } from './PlayerPhoto';
import { TeamLogo } from './TeamLogo';

interface StatsLabGameDetailProps {
  eventId: string;
  isDark: boolean;
  photosOn: boolean;
  backLabel?: string;
  restoreScrollY?: number;
  initialDetail?: HistoryGameDetailResponse | null;
  onDetailLoaded?: (detail: HistoryGameDetailResponse) => void;
  onBack: () => void;
  onSelectPlayer: (playerId: string) => void;
}

function formatScore(score: number | null): string {
  if (score === null || !Number.isFinite(score)) return '—';
  return String(score);
}

function formatCount(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return '—';
  return String(value);
}

function formatMinutes(min: number | null): string {
  if (min === null || !Number.isFinite(min)) return '—';
  return Number.isInteger(min) ? String(min) : min.toFixed(1);
}

function formatMadeAttempt(made: number | null, att: number | null): string {
  if (made === null || att === null) return '—';
  return `${made}-${att}`;
}

function formatShootingSplit(
  made: number | null,
  att: number | null,
  pct: number | null
): string {
  if (made === null || att === null) return '—';
  if (pct !== null && Number.isFinite(pct)) {
    return `${made}-${att} (${pct.toFixed(1)}%)`;
  }
  return `${made}-${att}`;
}

function formatPlusMinus(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return '—';
  if (value > 0) return `+${value}`;
  return String(value);
}

function formatSeasonTypeLabel(seasonType: 2 | 3 | 5): string {
  if (seasonType === 3) return 'Playoffs';
  if (seasonType === 5) return 'Play-In';
  return 'Regular Season';
}

function getInitials(name: string): string {
  return (
    name
      .split(' ')
      .filter(Boolean)
      .slice(0, 2)
      .map((s) => s[0])
      .join('')
      .toUpperCase() || '?'
  );
}

function buildTeamComparisonRows(
  away: HistoryGameTeamStats | null,
  home: HistoryGameTeamStats | null
): Array<{ label: string; awayVal: string; homeVal: string }> {
  return [
    {
      label: 'Field Goals',
      awayVal: away ? formatShootingSplit(away.fgm, away.fga, away.fgPct) : '—',
      homeVal: home ? formatShootingSplit(home.fgm, home.fga, home.fgPct) : '—',
    },
    {
      label: '3-Pointers',
      awayVal: away ? formatShootingSplit(away.tpm, away.tpa, away.tpPct) : '—',
      homeVal: home ? formatShootingSplit(home.tpm, home.tpa, home.tpPct) : '—',
    },
    {
      label: 'Free Throws',
      awayVal: away ? formatShootingSplit(away.ftm, away.fta, away.ftPct) : '—',
      homeVal: home ? formatShootingSplit(home.ftm, home.fta, home.ftPct) : '—',
    },
    {
      label: 'Rebounds',
      awayVal: away
        ? away.reb !== null && away.oreb !== null && away.dreb !== null
          ? `${away.reb} (${away.oreb}/${away.dreb})`
          : formatCount(away.reb)
        : '—',
      homeVal: home
        ? home.reb !== null && home.oreb !== null && home.dreb !== null
          ? `${home.reb} (${home.oreb}/${home.dreb})`
          : formatCount(home.reb)
        : '—',
    },
    {
      label: 'Assists',
      awayVal: away ? formatCount(away.ast) : '—',
      homeVal: home ? formatCount(home.ast) : '—',
    },
    {
      label: 'Steals',
      awayVal: away ? formatCount(away.stl) : '—',
      homeVal: home ? formatCount(home.stl) : '—',
    },
    {
      label: 'Blocks',
      awayVal: away ? formatCount(away.blk) : '—',
      homeVal: home ? formatCount(home.blk) : '—',
    },
    {
      label: 'Turnovers',
      awayVal: away ? formatCount(away.totalTurnovers) : '—',
      homeVal: home ? formatCount(home.totalTurnovers) : '—',
    },
    {
      label: 'Fouls',
      awayVal: away ? formatCount(away.fouls) : '—',
      homeVal: home ? formatCount(home.fouls) : '—',
    },
    {
      label: 'Points in Paint',
      awayVal: away ? formatCount(away.pointsInPaint) : '—',
      homeVal: home ? formatCount(home.pointsInPaint) : '—',
    },
    {
      label: 'Fast Break Pts',
      awayVal: away ? formatCount(away.fastBreakPoints) : '—',
      homeVal: home ? formatCount(home.fastBreakPoints) : '—',
    },
    {
      label: 'Pts off Turnovers',
      awayVal: away ? formatCount(away.turnoverPoints) : '—',
      homeVal: home ? formatCount(home.turnoverPoints) : '—',
    },
    {
      label: 'Largest Lead',
      awayVal: away ? formatCount(away.largestLead) : '—',
      homeVal: home ? formatCount(home.largestLead) : '—',
    },
  ];
}

interface TeamBoxSectionProps {
  title: string;
  teamAbbr: string | null;
  players: HistoryGamePlayerBoxRow[];
  isDark: boolean;
  photosOn: boolean;
  onSelectPlayer: (playerId: string) => void;
}

const TeamBoxSection: React.FC<TeamBoxSectionProps> = ({
  title,
  teamAbbr,
  players,
  isDark,
  photosOn,
  onSelectPlayer,
}) => {
  const playedCount = players.filter((p) => p.playerStatus === 'played').length;
  const dnpCount = players.filter((p) => p.playerStatus === 'dnp').length;

  return (
    <section className="rounded-2xl bg-white dark:bg-[#141922] border border-slate-200 dark:border-slate-800 p-4 space-y-3">
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-2 min-w-0">
          {teamAbbr && <TeamLogo abbr={teamAbbr} size={20} isDark={isDark} />}
          <h3 className="text-sm font-bold text-slate-900 dark:text-white truncate">
            {title}
          </h3>
        </div>
        <span className="text-xs font-mono-num text-slate-500 dark:text-slate-400 whitespace-nowrap shrink-0">
          {playedCount} played{dnpCount > 0 ? ` · ${dnpCount} DNP` : ''}
        </span>
      </div>

      {players.length === 0 ? (
        <p className="py-4 text-sm text-slate-500 dark:text-slate-400">
          No player box score records stored for this team.
        </p>
      ) : (
        <div className="divide-y divide-slate-100 dark:divide-slate-800 -mx-4 px-4">
          {players.map((p) => (
            <div key={p.playerId} className="py-3 space-y-2.5">
              {/* Clickable Player Row Header */}
              <button
                type="button"
                onClick={() => onSelectPlayer(p.playerId)}
                className="w-full min-h-[44px] flex items-center justify-between gap-3 text-left rounded-xl hover:bg-slate-50/80 dark:hover:bg-slate-800/30 active:scale-[0.99] transition-all -mx-1.5 px-1.5 py-1"
              >
                <div className="flex items-center gap-2.5 min-w-0">
                  {photosOn ? (
                    <PlayerPhoto
                      key={p.playerId}
                      pid={p.playerId}
                      name={p.fullName}
                      size={36}
                      enabled={true}
                    />
                  ) : (
                    <span
                      className="w-9 h-9 rounded-full bg-slate-100 dark:bg-slate-800 text-xs font-bold text-slate-700 dark:text-slate-300 inline-flex items-center justify-center shrink-0"
                      aria-hidden="true"
                    >
                      {getInitials(p.fullName)}
                    </span>
                  )}

                  <div className="min-w-0">
                    <div className="text-sm font-bold text-slate-900 dark:text-white truncate">
                      {p.fullName}
                    </div>
                    <div className="text-xs text-slate-500 dark:text-slate-400 flex items-center gap-1.5 flex-wrap">
                      {p.position && <span>{p.position}</span>}
                      {p.position && p.starter === true && <span aria-hidden="true">·</span>}
                      {p.starter === true && (
                        <span className="font-semibold text-slate-700 dark:text-slate-300">
                          Starter
                        </span>
                      )}
                      {p.ejected === true && (
                        <>
                          {(p.position || p.starter === true) && <span aria-hidden="true">·</span>}
                          <span className="text-rose-600 dark:text-rose-400 font-semibold">
                            Ejected
                          </span>
                        </>
                      )}
                    </div>
                  </div>
                </div>

                <div className="flex items-center gap-1.5 shrink-0">
                  {p.playerStatus === 'dnp' ? (
                    <span className="text-xs font-bold text-amber-600 dark:text-amber-400">
                      DNP
                    </span>
                  ) : p.playerStatus === 'unknown' ? (
                    <span className="text-xs font-bold text-rose-600 dark:text-rose-400">
                      Status N/A
                    </span>
                  ) : (
                    <span className="text-xs font-mono-num font-bold text-slate-700 dark:text-slate-200">
                      {p.pts !== null ? `${p.pts} PTS` : 'Played'}
                    </span>
                  )}
                  <ChevronRight
                    className="w-4 h-4 text-slate-400 dark:text-slate-500"
                    aria-hidden="true"
                  />
                </div>
              </button>

              {/* Player Stat Body */}
              {p.playerStatus === 'dnp' ? (
                <p className="text-xs text-slate-500 dark:text-slate-400 pl-0.5">
                  Did Not Play{p.rawReason ? ` — ${p.rawReason}` : ''}
                </p>
              ) : (
                <>
                  <div className="grid grid-cols-6 gap-1 text-center bg-[#f4f5f8] dark:bg-[#0b0e14] rounded-xl py-2 px-1">
                    <div>
                      <div className="text-[10px] text-slate-500 dark:text-slate-400">MIN</div>
                      <div className="text-xs font-bold font-mono-num text-slate-900 dark:text-white mt-0.5">
                        {formatMinutes(p.min)}
                      </div>
                    </div>
                    <div>
                      <div className="text-[10px] text-slate-500 dark:text-slate-400">PTS</div>
                      <div className="text-xs font-bold font-mono-num text-slate-900 dark:text-white mt-0.5">
                        {formatCount(p.pts)}
                      </div>
                    </div>
                    <div>
                      <div className="text-[10px] text-slate-500 dark:text-slate-400">REB</div>
                      <div className="text-xs font-bold font-mono-num text-slate-900 dark:text-white mt-0.5">
                        {formatCount(p.reb)}
                      </div>
                    </div>
                    <div>
                      <div className="text-[10px] text-slate-500 dark:text-slate-400">AST</div>
                      <div className="text-xs font-bold font-mono-num text-slate-900 dark:text-white mt-0.5">
                        {formatCount(p.ast)}
                      </div>
                    </div>
                    <div>
                      <div className="text-[10px] text-slate-500 dark:text-slate-400">STL</div>
                      <div className="text-xs font-bold font-mono-num text-slate-900 dark:text-white mt-0.5">
                        {formatCount(p.stl)}
                      </div>
                    </div>
                    <div>
                      <div className="text-[10px] text-slate-500 dark:text-slate-400">BLK</div>
                      <div className="text-xs font-bold font-mono-num text-slate-900 dark:text-white mt-0.5">
                        {formatCount(p.blk)}
                      </div>
                    </div>
                  </div>

                  <div className="grid grid-cols-4 gap-2 text-xs font-mono-num text-slate-600 dark:text-slate-300 px-1">
                    <div>
                      <span className="text-slate-400 dark:text-slate-500">FG </span>
                      <span className="font-semibold">{formatMadeAttempt(p.fgm, p.fga)}</span>
                    </div>
                    <div>
                      <span className="text-slate-400 dark:text-slate-500">3P </span>
                      <span className="font-semibold">{formatMadeAttempt(p.tpm, p.tpa)}</span>
                    </div>
                    <div>
                      <span className="text-slate-400 dark:text-slate-500">FT </span>
                      <span className="font-semibold">{formatMadeAttempt(p.ftm, p.fta)}</span>
                    </div>
                    <div className="text-right">
                      <span className="text-slate-400 dark:text-slate-500">+/- </span>
                      <span className="font-semibold">{formatPlusMinus(p.plusMinus)}</span>
                    </div>
                  </div>

                  {(!p.valuesComplete || p.playerStatus === 'unknown') && (
                    <p className="text-[11px] text-amber-600 dark:text-amber-400">
                      {p.playerStatus === 'unknown'
                        ? `Status unclear${p.rawReason ? ` (${p.rawReason})` : ''}${
                            p.minRaw ? ` · min "${p.minRaw}"` : ''
                          }`
                        : 'Partial box score — missing stats shown as —'}
                    </p>
                  )}
                </>
              )}
            </div>
          ))}
        </div>
      )}
    </section>
  );
};

export const StatsLabGameDetail: React.FC<StatsLabGameDetailProps> = ({
  eventId,
  isDark,
  photosOn,
  backLabel = 'Back to Games',
  restoreScrollY = 0,
  initialDetail = null,
  onDetailLoaded,
  onBack,
  onSelectPlayer,
}) => {
  const matchingInitialDetail =
    initialDetail && initialDetail.game.eventId === eventId ? initialDetail : null;
  const [detail, setDetail] = useState<HistoryGameDetailResponse | null>(
    matchingInitialDetail
  );
  const [loading, setLoading] = useState<boolean>(!matchingInitialDetail);
  const [error, setError] = useState<HistoryApiError | null>(null);

  const prevEventIdRef = useRef<string>(eventId);
  const skipInitialFetchRef = useRef<boolean>(Boolean(matchingInitialDetail));
  const hasRestoredScrollRef = useRef<boolean>(false);
  const onDetailLoadedRef = useRef(onDetailLoaded);
  onDetailLoadedRef.current = onDetailLoaded;

  const loadDetail = useCallback(
    async (signal?: AbortSignal) => {
      setLoading(true);
      setError(null);
      try {
        const res = await fetchHistoryGameDetail(eventId, { signal });
        setDetail(res);
        onDetailLoadedRef.current?.(res);
      } catch (err) {
        if (err instanceof Error && err.name === 'AbortError') return;
        const apiErr =
          err instanceof HistoryApiError
            ? err
            : new HistoryApiError(
                'Could not load game details.',
                'error',
                null,
                'unknown_error'
              );
        setError(apiErr);
      } finally {
        setLoading(false);
      }
    },
    [eventId]
  );

  useEffect(() => {
    if (prevEventIdRef.current !== eventId) {
      prevEventIdRef.current = eventId;
      skipInitialFetchRef.current = false;
      hasRestoredScrollRef.current = false;
      setDetail(null);
    }
    if (skipInitialFetchRef.current) {
      skipInitialFetchRef.current = false;
      return;
    }
    const controller = new AbortController();
    void loadDetail(controller.signal);
    return () => controller.abort();
  }, [eventId, loadDetail]);

  useEffect(() => {
    if (hasRestoredScrollRef.current || loading || !detail) return;
    hasRestoredScrollRef.current = true;
    if (restoreScrollY > 0 && typeof window !== 'undefined') {
      const raf = window.requestAnimationFrame(() => {
        window.scrollTo({ top: restoreScrollY });
      });
      return () => window.cancelAnimationFrame(raf);
    }
    return undefined;
  }, [loading, detail, restoreScrollY]);

  return (
    <div className="max-w-3xl mx-auto space-y-4">
      <div className="flex items-center justify-between gap-3">
        <button
          type="button"
          onClick={onBack}
          className="min-h-[44px] px-3.5 rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#141922] text-sm font-bold text-slate-800 dark:text-slate-100 inline-flex items-center gap-2 active:scale-[0.98] transition-transform whitespace-nowrap"
        >
          <ArrowLeft className="w-4 h-4" />
          <span>{backLabel}</span>
        </button>
      </div>

      {loading && !detail && (
        <div
          className="rounded-2xl bg-white dark:bg-[#141922] border border-slate-200 dark:border-slate-800 p-6 flex items-center justify-center gap-2.5 text-sm font-medium text-slate-600 dark:text-slate-300"
          role="status"
          aria-live="polite"
        >
          <Loader2 className="w-4 h-4 animate-spin text-[#ff5a1f]" />
          <span>Loading game box score…</span>
        </div>
      )}

      {error && !detail && !loading && (
        <div className="rounded-2xl bg-white dark:bg-[#141922] border border-slate-200 dark:border-slate-800 p-5 space-y-4">
          <div className="flex items-start gap-3">
            <div className="w-10 h-10 rounded-full bg-rose-500/12 text-rose-600 dark:text-rose-400 flex items-center justify-center shrink-0">
              <AlertCircle className="w-5 h-5" />
            </div>
            <div className="min-w-0">
              <h2 className="text-base font-bold text-slate-900 dark:text-white">
                Could not load game details
              </h2>
              <p className="text-sm text-slate-500 dark:text-slate-400 mt-1">
                {error.message}
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={() => void loadDetail()}
            className="min-h-[44px] px-4 rounded-xl bg-[#ff5a1f] text-white text-sm font-bold inline-flex items-center gap-2 active:scale-[0.98] transition-transform whitespace-nowrap"
          >
            <RefreshCw className="w-4 h-4" />
            <span>Retry</span>
          </button>
        </div>
      )}

      {detail && (() => {
        const { game, teamStats, players } = detail;
        const awayName = game.awayTeamName || game.awayTeamAbbr || game.awayTeamId;
        const homeName = game.homeTeamName || game.homeTeamAbbr || game.homeTeamId;
        const awayAbbr = game.awayTeamAbbr || game.awayTeamId;
        const homeAbbr = game.homeTeamAbbr || game.homeTeamId;
        const awayWon =
          game.winnerTeamId !== null && game.winnerTeamId === game.awayTeamId;
        const homeWon =
          game.winnerTeamId !== null && game.winnerTeamId === game.homeTeamId;
        const comparisonRows = buildTeamComparisonRows(teamStats.away, teamStats.home);

        return (
          <>
            {/* Matchup Summary Header */}
            <section className="rounded-2xl bg-white dark:bg-[#141922] border border-slate-200 dark:border-slate-800 p-4 space-y-4">
              <div className="flex items-center justify-between gap-2 text-xs text-slate-500 dark:text-slate-400 flex-wrap font-mono-num">
                <span>
                  {game.gameDate} · {game.seasonLabel} ·{' '}
                  {formatSeasonTypeLabel(game.seasonType)}
                  {game.isCupFinal ? ' · NBA Cup Final' : ''}
                </span>
                <span
                  className={`font-sans font-bold ${
                    game.completed
                      ? 'text-emerald-600 dark:text-emerald-400'
                      : 'text-slate-600 dark:text-slate-300'
                  }`}
                >
                  {game.completed ? 'Final' : game.statusName || 'Scheduled'}
                </span>
              </div>

              <div className="grid grid-cols-[1fr_auto_1fr] items-center gap-3">
                {/* Away Team */}
                <div className="flex flex-col items-center text-center gap-1.5 min-w-0">
                  {game.awayTeamAbbr && (
                    <TeamLogo abbr={game.awayTeamAbbr} size={36} isDark={isDark} />
                  )}
                  <div
                    className={`text-sm sm:text-base truncate max-w-full ${
                      awayWon
                        ? 'font-extrabold text-slate-900 dark:text-white'
                        : 'font-bold text-slate-700 dark:text-slate-300'
                    }`}
                  >
                    {awayName}
                  </div>
                  <div className="text-[11px] font-medium text-slate-500 dark:text-slate-400">
                    Away
                  </div>
                </div>

                {/* Scoreline */}
                <div className="text-center font-mono-num px-2">
                  <div className="text-2xl sm:text-3xl font-extrabold tracking-tight text-slate-900 dark:text-white whitespace-nowrap">
                    <span className={awayWon ? 'text-slate-900 dark:text-white' : 'text-slate-500 dark:text-slate-400'}>
                      {formatScore(game.awayScore)}
                    </span>
                    <span className="mx-1.5 text-slate-400 dark:text-slate-600">-</span>
                    <span className={homeWon ? 'text-slate-900 dark:text-white' : 'text-slate-500 dark:text-slate-400'}>
                      {formatScore(game.homeScore)}
                    </span>
                  </div>
                </div>

                {/* Home Team */}
                <div className="flex flex-col items-center text-center gap-1.5 min-w-0">
                  {game.homeTeamAbbr && (
                    <TeamLogo abbr={game.homeTeamAbbr} size={36} isDark={isDark} />
                  )}
                  <div
                    className={`text-sm sm:text-base truncate max-w-full ${
                      homeWon
                        ? 'font-extrabold text-slate-900 dark:text-white'
                        : 'font-bold text-slate-700 dark:text-slate-300'
                    }`}
                  >
                    {homeName}
                  </div>
                  <div className="text-[11px] font-medium text-slate-500 dark:text-slate-400">
                    Home
                  </div>
                </div>
              </div>

              {(game.seriesDesc || game.gameNote) && (
                <div className="pt-3 border-t border-slate-100 dark:border-slate-800 space-y-1 text-xs text-slate-600 dark:text-slate-300">
                  {game.seriesDesc && <div className="font-semibold">{game.seriesDesc}</div>}
                  {game.gameNote && (
                    <div className="text-slate-500 dark:text-slate-400">{game.gameNote}</div>
                  )}
                </div>
              )}
            </section>

            {/* Team Stats Comparison */}
            <section className="rounded-2xl bg-white dark:bg-[#141922] border border-slate-200 dark:border-slate-800 p-4 space-y-3">
              <div className="flex items-baseline justify-between gap-2">
                <h3 className="text-sm font-bold text-slate-900 dark:text-white">
                  Team comparison
                </h3>
                <span className="text-xs text-slate-500 dark:text-slate-400">
                  Unavailable stats shown as —
                </span>
              </div>

              {!teamStats.away && !teamStats.home ? (
                <p className="py-3 text-sm text-slate-500 dark:text-slate-400">
                  No team box score summary stored for this game.
                </p>
              ) : (
                <div className="space-y-1">
                  <div className="grid grid-cols-[1fr_auto_1fr] items-center gap-2 pb-2 border-b border-slate-100 dark:border-slate-800 text-xs font-bold text-slate-700 dark:text-slate-200">
                    <span className="inline-flex items-center gap-1.5">
                      {game.awayTeamAbbr && (
                        <TeamLogo abbr={game.awayTeamAbbr} size={15} isDark={isDark} />
                      )}
                      <span>{awayAbbr}</span>
                    </span>
                    <span className="text-slate-400 dark:text-slate-500">Stat</span>
                    <span className="inline-flex items-center justify-end gap-1.5">
                      <span>{homeAbbr}</span>
                      {game.homeTeamAbbr && (
                        <TeamLogo abbr={game.homeTeamAbbr} size={15} isDark={isDark} />
                      )}
                    </span>
                  </div>

                  <div className="divide-y divide-slate-100 dark:divide-slate-800 text-xs">
                    {comparisonRows.map((row) => (
                      <div
                        key={row.label}
                        className="py-2.5 grid grid-cols-[1fr_auto_1fr] items-center gap-2"
                      >
                        <span className="font-mono-num font-bold text-slate-900 dark:text-white text-left">
                          {row.awayVal}
                        </span>
                        <span className="text-slate-500 dark:text-slate-400 text-center px-1">
                          {row.label}
                        </span>
                        <span className="font-mono-num font-bold text-slate-900 dark:text-white text-right">
                          {row.homeVal}
                        </span>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </section>

            {/* Grouped Player Box Scores */}
            <TeamBoxSection
              title={`${awayName} box score`}
              teamAbbr={game.awayTeamAbbr}
              players={players.away}
              isDark={isDark}
              photosOn={photosOn}
              onSelectPlayer={onSelectPlayer}
            />

            <TeamBoxSection
              title={`${homeName} box score`}
              teamAbbr={game.homeTeamAbbr}
              players={players.home}
              isDark={isDark}
              photosOn={photosOn}
              onSelectPlayer={onSelectPlayer}
            />
          </>
        );
      })()}
    </div>
  );
};
