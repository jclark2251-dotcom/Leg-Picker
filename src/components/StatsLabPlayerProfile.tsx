import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertCircle,
  ArrowLeft,
  ChevronRight,
  Loader2,
  RefreshCw,
} from 'lucide-react';
import type {
  HistoryPlayerGameLogItem,
  HistoryPlayerProfileResponse,
} from '../types';
import {
  fetchHistoryPlayerGames,
  fetchHistoryPlayerProfile,
  HistoryApiError,
} from '../lib/historyApi';
import { PlayerPhoto } from './PlayerPhoto';
import { TeamLogo } from './TeamLogo';

export interface PlayerProfileCacheSnapshot {
  playerId: string;
  seasonYear: number | null;
  profile: HistoryPlayerProfileResponse;
  games: HistoryPlayerGameLogItem[];
  gamesPage: number;
  gamesTotal: number;
  gamesHasMore: boolean;
}

interface StatsLabPlayerProfileProps {
  playerId: string;
  isDark: boolean;
  photosOn: boolean;
  backLabel?: string;
  initialSeasonYear?: number | null;
  restoreScrollY?: number;
  initialCache?: PlayerProfileCacheSnapshot | null;
  onSeasonYearChange?: (seasonYear: number | null) => void;
  onSnapshotChange?: (snapshot: PlayerProfileCacheSnapshot) => void;
  onSelectGame?: (eventId: string) => void;
  onBack: () => void;
}

const GAMELOG_PAGE_SIZE = 20;

function formatAvg(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return '—';
  return value.toFixed(1);
}

function formatPct(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return '—';
  return `${value.toFixed(1)}%`;
}

function formatCount(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return '—';
  return value.toLocaleString();
}

function formatMinutes(min: number | null): string {
  if (min === null || !Number.isFinite(min)) return '—';
  return Number.isInteger(min) ? String(min) : min.toFixed(1);
}

function formatMadeAttempt(made: number | null, att: number | null): string {
  if (made === null || att === null) return '—';
  return `${made}-${att}`;
}

function formatSeasonTypeSuffix(seasonType: 2 | 3 | 5): string {
  if (seasonType === 3) return 'Playoffs';
  if (seasonType === 5) return 'Play-In';
  return '';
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

export const StatsLabPlayerProfile: React.FC<StatsLabPlayerProfileProps> = ({
  playerId,
  isDark,
  photosOn,
  backLabel = 'Back to Players',
  initialSeasonYear = null,
  restoreScrollY = 0,
  initialCache = null,
  onSeasonYearChange,
  onSnapshotChange,
  onSelectGame,
  onBack,
}) => {
  const normalizedInitialSeason = initialSeasonYear ?? null;
  const matchingInitialCache =
    initialCache &&
    initialCache.playerId === playerId &&
    initialCache.seasonYear === normalizedInitialSeason
      ? initialCache
      : null;

  const [selectedSeasonYear, setSelectedSeasonYear] = useState<number | null>(
    normalizedInitialSeason
  );
  const [profile, setProfile] = useState<HistoryPlayerProfileResponse | null>(
    matchingInitialCache?.profile ?? null
  );
  const [games, setGames] = useState<HistoryPlayerGameLogItem[]>(
    matchingInitialCache?.games ?? []
  );
  const [gamesPage, setGamesPage] = useState<number>(
    matchingInitialCache?.gamesPage ?? 1
  );
  const [gamesTotal, setGamesTotal] = useState<number>(
    matchingInitialCache?.gamesTotal ?? 0
  );
  const [gamesHasMore, setGamesHasMore] = useState<boolean>(
    matchingInitialCache?.gamesHasMore ?? false
  );
  const [loading, setLoading] = useState<boolean>(!matchingInitialCache);
  const [loadingMoreGames, setLoadingMoreGames] = useState<boolean>(false);
  const [error, setError] = useState<HistoryApiError | null>(null);
  const [gamesError, setGamesError] = useState<HistoryApiError | null>(null);

  const prevPlayerIdRef = useRef<string>(playerId);
  const skipInitialFetchRef = useRef<boolean>(Boolean(matchingInitialCache));
  const hasRestoredScrollRef = useRef<boolean>(false);
  const onSnapshotChangeRef = useRef(onSnapshotChange);
  onSnapshotChangeRef.current = onSnapshotChange;

  useEffect(() => {
    if (prevPlayerIdRef.current === playerId) return;
    prevPlayerIdRef.current = playerId;
    hasRestoredScrollRef.current = false;
    skipInitialFetchRef.current = false;
    setSelectedSeasonYear(initialSeasonYear ?? null);
    setProfile(null);
    setGames([]);
    setGamesPage(1);
    setGamesTotal(0);
    setGamesHasMore(false);
    setError(null);
    setGamesError(null);
  }, [playerId, initialSeasonYear]);

  const loadProfileAndFirstGames = useCallback(
    async (seasonYear: number | null, signal?: AbortSignal) => {
      setLoading(true);
      setError(null);
      setGamesError(null);
      try {
        const [profileRes, gamesRes] = await Promise.all([
          fetchHistoryPlayerProfile(playerId, { seasonYear }, { signal }),
          fetchHistoryPlayerGames(
            playerId,
            { seasonYear, page: 1, pageSize: GAMELOG_PAGE_SIZE },
            { signal }
          ),
        ]);
        setProfile(profileRes);
        setGames(gamesRes.items);
        setGamesPage(gamesRes.page);
        setGamesTotal(gamesRes.total);
        setGamesHasMore(gamesRes.hasMore);
      } catch (err) {
        if (err instanceof Error && err.name === 'AbortError') return;
        const apiErr =
          err instanceof HistoryApiError
            ? err
            : new HistoryApiError(
                'Could not load player profile.',
                'error',
                null,
                'unknown_error'
              );
        setError(apiErr);
      } finally {
        setLoading(false);
      }
    },
    [playerId]
  );

  useEffect(() => {
    if (skipInitialFetchRef.current) {
      skipInitialFetchRef.current = false;
      return;
    }
    const controller = new AbortController();
    void loadProfileAndFirstGames(selectedSeasonYear, controller.signal);
    return () => controller.abort();
  }, [loadProfileAndFirstGames, selectedSeasonYear]);

  useEffect(() => {
    if (hasRestoredScrollRef.current || loading || !profile) return;
    hasRestoredScrollRef.current = true;
    if (restoreScrollY > 0 && typeof window !== 'undefined') {
      const raf = window.requestAnimationFrame(() => {
        window.scrollTo({ top: restoreScrollY });
      });
      return () => window.cancelAnimationFrame(raf);
    }
    return undefined;
  }, [loading, profile, restoreScrollY]);

  const handleSelectSeason = (seasonYear: number | null) => {
    hasRestoredScrollRef.current = true;
    skipInitialFetchRef.current = false;
    setSelectedSeasonYear(seasonYear);
    onSeasonYearChange?.(seasonYear);
  };

  useEffect(() => {
    if (loading || !profile) return;
    onSnapshotChangeRef.current?.({
      playerId,
      seasonYear: selectedSeasonYear,
      profile,
      games,
      gamesPage,
      gamesTotal,
      gamesHasMore,
    });
  }, [playerId, selectedSeasonYear, loading, profile, games, gamesPage, gamesTotal, gamesHasMore]);

  const handleLoadMoreGames = async () => {
    if (loadingMoreGames || !gamesHasMore) return;
    setLoadingMoreGames(true);
    setGamesError(null);
    try {
      const nextPage = gamesPage + 1;
      const res = await fetchHistoryPlayerGames(playerId, {
        seasonYear: selectedSeasonYear,
        page: nextPage,
        pageSize: GAMELOG_PAGE_SIZE,
      });
      setGames((prev) => {
        const seen = new Set(prev.map((g) => g.eventId));
        const merged = [...prev];
        for (const row of res.items) {
          if (!seen.has(row.eventId)) {
            merged.push(row);
          }
        }
        return merged;
      });
      setGamesPage(res.page);
      setGamesTotal(res.total);
      setGamesHasMore(res.hasMore);
    } catch (err) {
      const apiErr =
        err instanceof HistoryApiError
          ? err
          : new HistoryApiError(
              'Could not load more games.',
              'error',
              null,
              'unknown_error'
            );
      setGamesError(apiErr);
    } finally {
      setLoadingMoreGames(false);
    }
  };

  return (
    <div className="max-w-3xl mx-auto space-y-4">
      {/* Top Return Action */}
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

      {/* Initial Loading */}
      {loading && !profile && (
        <div
          className="rounded-2xl bg-white dark:bg-[#141922] border border-slate-200 dark:border-slate-800 p-6 flex items-center justify-center gap-2.5 text-sm font-medium text-slate-600 dark:text-slate-300"
          role="status"
          aria-live="polite"
        >
          <Loader2 className="w-4 h-4 animate-spin text-[#ff5a1f]" />
          <span>Loading player profile…</span>
        </div>
      )}

      {/* Error */}
      {error && !profile && !loading && (
        <div className="rounded-2xl bg-white dark:bg-[#141922] border border-slate-200 dark:border-slate-800 p-5 space-y-4">
          <div className="flex items-start gap-3">
            <div className="w-10 h-10 rounded-full bg-rose-500/12 text-rose-600 dark:text-rose-400 flex items-center justify-center shrink-0">
              <AlertCircle className="w-5 h-5" />
            </div>
            <div className="min-w-0">
              <h2 className="text-base font-bold text-slate-900 dark:text-white">
                Could not load player profile
              </h2>
              <p className="text-sm text-slate-500 dark:text-slate-400 mt-1">
                {error.message}
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={() => void loadProfileAndFirstGames(selectedSeasonYear)}
            className="min-h-[44px] px-4 rounded-xl bg-[#ff5a1f] text-white text-sm font-bold inline-flex items-center gap-2 active:scale-[0.98] transition-transform whitespace-nowrap"
          >
            <RefreshCw className="w-4 h-4" />
            <span>Retry</span>
          </button>
        </div>
      )}

      {profile && (
        <>
          {/* Player Identity & Season Selector */}
          <section className="rounded-2xl bg-white dark:bg-[#141922] border border-slate-200 dark:border-slate-800 p-4 space-y-4">
            <div className="flex items-center gap-3.5 min-w-0">
              {photosOn ? (
                <PlayerPhoto
                  key={profile.player.playerId}
                  pid={profile.player.playerId}
                  name={profile.player.fullName}
                  size={56}
                  enabled={true}
                />
              ) : (
                <span
                  className="w-14 h-14 rounded-full bg-slate-100 dark:bg-slate-800 text-base font-bold text-slate-700 dark:text-slate-200 inline-flex items-center justify-center shrink-0"
                  aria-hidden="true"
                >
                  {getInitials(profile.player.fullName)}
                </span>
              )}

              <div className="min-w-0">
                <h2 className="text-lg font-extrabold tracking-tight text-slate-900 dark:text-white truncate">
                  {profile.player.fullName}
                </h2>
                <div className="text-xs text-slate-500 dark:text-slate-400 mt-1 flex items-center gap-1.5 flex-wrap">
                  {(profile.player.teamAbbr || profile.player.teamName) && (
                    <span className="inline-flex items-center gap-1.5 font-semibold text-slate-700 dark:text-slate-200">
                      {profile.player.teamAbbr && (
                        <TeamLogo abbr={profile.player.teamAbbr} size={16} isDark={isDark} />
                      )}
                      <span>{profile.player.teamName || profile.player.teamAbbr}</span>
                    </span>
                  )}
                  {(profile.player.teamAbbr || profile.player.teamName) &&
                    profile.player.position && <span aria-hidden="true">·</span>}
                  {profile.player.position && <span>{profile.player.position}</span>}
                  {profile.player.lastGameDate && (
                    <>
                      <span aria-hidden="true">·</span>
                      <span className="font-mono-num">
                        Last game {profile.player.lastGameDate}
                      </span>
                    </>
                  )}
                </div>
              </div>
            </div>

            {/* Season Selector */}
            <div className="space-y-1.5">
              <div className="text-xs font-medium text-slate-500 dark:text-slate-400">
                Season filter
              </div>
              <div
                className="flex items-center gap-1.5 overflow-x-auto no-scrollbar p-1 rounded-xl bg-[#f4f5f8] dark:bg-[#0b0e14]"
                role="group"
                aria-label="Select season"
              >
                <button
                  type="button"
                  onClick={() => handleSelectSeason(null)}
                  className={`min-h-[44px] px-3.5 rounded-lg text-xs font-bold whitespace-nowrap shrink-0 transition-colors ${
                    selectedSeasonYear === null
                      ? 'bg-white dark:bg-[#141922] text-slate-900 dark:text-white shadow-xs'
                      : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'
                  }`}
                >
                  All Seasons
                </button>
                {profile.availableSeasons.map((s) => {
                  const active = selectedSeasonYear === s.seasonYear;
                  return (
                    <button
                      key={s.seasonYear}
                      type="button"
                      onClick={() => handleSelectSeason(s.seasonYear)}
                      className={`min-h-[44px] px-3.5 rounded-lg text-xs font-bold font-mono-num whitespace-nowrap shrink-0 transition-colors ${
                        active
                          ? 'bg-white dark:bg-[#141922] text-slate-900 dark:text-white shadow-xs'
                          : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'
                      }`}
                    >
                      {s.seasonLabel}
                    </button>
                  );
                })}
              </div>
            </div>
          </section>

          {/* Season / Career Per-Game Averages */}
          <section className="space-y-3">
            <div className="flex items-baseline justify-between gap-2 px-1 flex-wrap">
              <h3 className="text-sm font-bold text-slate-900 dark:text-white">
                {selectedSeasonYear === null
                  ? 'All-seasons averages'
                  : `${
                      profile.availableSeasons.find((s) => s.seasonYear === selectedSeasonYear)
                        ?.seasonLabel || selectedSeasonYear
                    } averages`}
              </h3>
              <span className="text-xs text-slate-500 dark:text-slate-400 font-mono-num">
                {profile.summary.dnpGames > 0 || profile.summary.unknownGames > 0
                  ? `${profile.summary.playedGames} played · ${profile.summary.dnpGames} DNP excluded`
                  : `${profile.summary.playedGames} games played`}
              </span>
            </div>

            {loading && (
              <div className="text-xs text-slate-500 dark:text-slate-400 flex items-center gap-1.5 px-1">
                <Loader2 className="w-3.5 h-3.5 animate-spin text-[#ff5a1f]" />
                <span>Updating season stats…</span>
              </div>
            )}

            <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
              <div className="rounded-2xl bg-white dark:bg-[#141922] border border-slate-200 dark:border-slate-800 p-4">
                <div className="text-xs font-medium text-slate-500 dark:text-slate-400">
                  Games played
                </div>
                <div className="text-2xl font-extrabold tracking-tight font-mono-num text-slate-900 dark:text-white mt-1">
                  {profile.summary.playedGames.toLocaleString()}
                </div>
                <div className="text-xs text-slate-500 dark:text-slate-400 mt-1 font-mono-num">
                  {profile.summary.gamesStarted !== null
                    ? `${profile.summary.gamesStarted.toLocaleString()} ${
                        profile.summary.gamesStarted === 1 ? 'start' : 'starts'
                      }`
                    : 'Starts unavailable'}
                </div>
              </div>

              <div className="rounded-2xl bg-white dark:bg-[#141922] border border-slate-200 dark:border-slate-800 p-4">
                <div className="text-xs font-medium text-slate-500 dark:text-slate-400">
                  Minutes / G
                </div>
                <div className="text-2xl font-extrabold tracking-tight font-mono-num text-slate-900 dark:text-white mt-1">
                  {formatAvg(profile.summary.minPerGame)}
                </div>
                <div className="text-xs text-slate-500 dark:text-slate-400 mt-1 font-mono-num">
                  {profile.summary.recordedGames.toLocaleString()} recorded
                </div>
              </div>

              <div className="rounded-2xl bg-white dark:bg-[#141922] border border-slate-200 dark:border-slate-800 p-4">
                <div className="text-xs font-medium text-slate-500 dark:text-slate-400">
                  Points / G
                </div>
                <div className="text-2xl font-extrabold tracking-tight font-mono-num text-slate-900 dark:text-white mt-1">
                  {formatAvg(profile.summary.ptsPerGame)}
                </div>
                <div className="text-xs text-slate-500 dark:text-slate-400 mt-1">
                  Scoring
                </div>
              </div>

              <div className="rounded-2xl bg-white dark:bg-[#141922] border border-slate-200 dark:border-slate-800 p-4">
                <div className="text-xs font-medium text-slate-500 dark:text-slate-400">
                  Rebounds / G
                </div>
                <div className="text-2xl font-extrabold tracking-tight font-mono-num text-slate-900 dark:text-white mt-1">
                  {formatAvg(profile.summary.rebPerGame)}
                </div>
                <div className="text-xs text-slate-500 dark:text-slate-400 mt-1">
                  Boards
                </div>
              </div>

              <div className="rounded-2xl bg-white dark:bg-[#141922] border border-slate-200 dark:border-slate-800 p-4">
                <div className="text-xs font-medium text-slate-500 dark:text-slate-400">
                  Assists / G
                </div>
                <div className="text-2xl font-extrabold tracking-tight font-mono-num text-slate-900 dark:text-white mt-1">
                  {formatAvg(profile.summary.astPerGame)}
                </div>
                <div className="text-xs text-slate-500 dark:text-slate-400 mt-1">
                  Playmaking
                </div>
              </div>

              <div className="rounded-2xl bg-white dark:bg-[#141922] border border-slate-200 dark:border-slate-800 p-4">
                <div className="text-xs font-medium text-slate-500 dark:text-slate-400">
                  Steals / G
                </div>
                <div className="text-2xl font-extrabold tracking-tight font-mono-num text-slate-900 dark:text-white mt-1">
                  {formatAvg(profile.summary.stlPerGame)}
                </div>
                <div className="text-xs text-slate-500 dark:text-slate-400 mt-1">
                  Perimeter
                </div>
              </div>

              <div className="rounded-2xl bg-white dark:bg-[#141922] border border-slate-200 dark:border-slate-800 p-4">
                <div className="text-xs font-medium text-slate-500 dark:text-slate-400">
                  Blocks / G
                </div>
                <div className="text-2xl font-extrabold tracking-tight font-mono-num text-slate-900 dark:text-white mt-1">
                  {formatAvg(profile.summary.blkPerGame)}
                </div>
                <div className="text-xs text-slate-500 dark:text-slate-400 mt-1">
                  Rim defense
                </div>
              </div>

              <div className="rounded-2xl bg-white dark:bg-[#141922] border border-slate-200 dark:border-slate-800 p-4">
                <div className="text-xs font-medium text-slate-500 dark:text-slate-400">
                  DNP / Status
                </div>
                <div className="text-2xl font-extrabold tracking-tight font-mono-num text-slate-900 dark:text-white mt-1">
                  {profile.summary.dnpGames.toLocaleString()}
                </div>
                <div className="text-xs text-slate-500 dark:text-slate-400 mt-1 font-mono-num">
                  {profile.summary.unknownGames > 0
                    ? `${profile.summary.unknownGames.toLocaleString()} unknown`
                    : 'Not in averages'}
                </div>
              </div>
            </div>

            {/* Shooting Percentages */}
            <div className="rounded-2xl bg-white dark:bg-[#141922] border border-slate-200 dark:border-slate-800 p-4">
              <div className="text-xs font-medium text-slate-500 dark:text-slate-400 mb-2.5">
                Shooting efficiency (played games)
              </div>
              <div className="grid grid-cols-3 gap-3">
                <div>
                  <div className="text-xs text-slate-500 dark:text-slate-400">FG%</div>
                  <div className="text-lg font-extrabold font-mono-num text-slate-900 dark:text-white mt-0.5">
                    {formatPct(profile.summary.fgPct)}
                  </div>
                  <div className="text-[11px] font-mono-num text-slate-500 dark:text-slate-400">
                    {formatMadeAttempt(profile.summary.totals.fgm, profile.summary.totals.fga)}
                  </div>
                </div>
                <div>
                  <div className="text-xs text-slate-500 dark:text-slate-400">3P%</div>
                  <div className="text-lg font-extrabold font-mono-num text-slate-900 dark:text-white mt-0.5">
                    {formatPct(profile.summary.tpPct)}
                  </div>
                  <div className="text-[11px] font-mono-num text-slate-500 dark:text-slate-400">
                    {formatMadeAttempt(profile.summary.totals.tpm, profile.summary.totals.tpa)}
                  </div>
                </div>
                <div>
                  <div className="text-xs text-slate-500 dark:text-slate-400">FT%</div>
                  <div className="text-lg font-extrabold font-mono-num text-slate-900 dark:text-white mt-0.5">
                    {formatPct(profile.summary.ftPct)}
                  </div>
                  <div className="text-[11px] font-mono-num text-slate-500 dark:text-slate-400">
                    {formatMadeAttempt(profile.summary.totals.ftm, profile.summary.totals.fta)}
                  </div>
                </div>
              </div>
            </div>
          </section>

          {/* Game-by-Game Log */}
          <section className="rounded-2xl bg-white dark:bg-[#141922] border border-slate-200 dark:border-slate-800 p-4 space-y-3">
            <div className="flex items-baseline justify-between gap-2">
              <div>
                <h3 className="text-sm font-bold text-slate-900 dark:text-white">
                  Game log
                </h3>
                <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                  Most recent games first · missing values shown as —
                </p>
              </div>
              <span className="text-xs font-mono-num text-slate-500 dark:text-slate-400 whitespace-nowrap shrink-0">
                {gamesTotal.toLocaleString()} {gamesTotal === 1 ? 'record' : 'records'}
              </span>
            </div>

            {games.length === 0 && !loading ? (
              <p className="py-4 text-sm text-slate-500 dark:text-slate-400">
                No game records found for this selection.
              </p>
            ) : (
              <div className="divide-y divide-slate-100 dark:divide-slate-800 -mx-4 px-4">
                {games.map((g) => {
                  const typeLabel = formatSeasonTypeSuffix(g.seasonType);
                  const oppLabel = g.oppTeamAbbr || g.oppTeamName || g.oppTeamId;
                  const matchupPrefix = g.isHome ? 'vs' : '@';
                  const hasScore = g.homeScore !== null && g.awayScore !== null;
                  const scoreText = hasScore
                    ? g.isHome
                      ? `${g.homeScore}-${g.awayScore}`
                      : `${g.awayScore}-${g.homeScore}`
                    : null;
                  const didWin =
                    g.winnerTeamId !== null ? g.winnerTeamId === g.teamId : null;

                  const rowContent = (
                    <>
                      {/* Row Header: Date · Matchup · Home/Away · Season */}
                      <div className="flex items-start justify-between gap-2">
                        <div className="min-w-0">
                          <div className="flex items-center gap-1.5 flex-wrap text-sm font-bold text-slate-900 dark:text-white">
                            <span className="font-mono-num">{g.gameDate}</span>
                            <span className="text-slate-300 dark:text-slate-700" aria-hidden="true">
                              ·
                            </span>
                            <span className="inline-flex items-center gap-1">
                              <span className="text-slate-500 dark:text-slate-400 font-semibold">
                                {matchupPrefix}
                              </span>
                              {g.oppTeamAbbr && (
                                <TeamLogo abbr={g.oppTeamAbbr} size={15} isDark={isDark} />
                              )}
                              <span>{oppLabel}</span>
                            </span>
                          </div>
                          <div className="text-xs text-slate-500 dark:text-slate-400 mt-0.5 flex items-center gap-1.5 flex-wrap">
                            <span>{g.isHome ? 'Home' : 'Away'}</span>
                            <span aria-hidden="true">·</span>
                            <span className="font-mono-num">{g.seasonLabel}</span>
                            {typeLabel && (
                              <>
                                <span aria-hidden="true">·</span>
                                <span>{typeLabel}</span>
                              </>
                            )}
                            {g.teamAbbr && (
                              <>
                                <span aria-hidden="true">·</span>
                                <span>{g.teamAbbr}</span>
                              </>
                            )}
                            {g.starter === true && g.playerStatus === 'played' && (
                              <>
                                <span aria-hidden="true">·</span>
                                <span>Starter</span>
                              </>
                            )}
                          </div>
                        </div>

                        <div className="flex items-center gap-1.5 text-right shrink-0">
                          {g.playerStatus === 'dnp' ? (
                            <span className="text-xs font-bold text-amber-600 dark:text-amber-400">
                              DNP
                            </span>
                          ) : g.playerStatus === 'unknown' ? (
                            <span className="text-xs font-bold text-rose-600 dark:text-rose-400">
                              Status N/A
                            </span>
                          ) : scoreText ? (
                            <span
                              className={`text-xs font-bold font-mono-num ${
                                didWin === true
                                  ? 'text-emerald-600 dark:text-emerald-400'
                                  : didWin === false
                                    ? 'text-slate-600 dark:text-slate-300'
                                    : 'text-slate-700 dark:text-slate-200'
                              }`}
                            >
                              {didWin === true ? 'W ' : didWin === false ? 'L ' : ''}
                              {scoreText}
                            </span>
                          ) : null}
                          {onSelectGame && (
                            <ChevronRight
                              className="w-4 h-4 text-slate-400 dark:text-slate-500"
                              aria-hidden="true"
                            />
                          )}
                        </div>
                      </div>

                      {/* Row Body */}
                      {g.playerStatus === 'dnp' ? (
                        <p className="text-xs text-slate-500 dark:text-slate-400">
                          Did Not Play{g.rawReason ? ` — ${g.rawReason}` : ''}
                        </p>
                      ) : (
                        <>
                          <div className="grid grid-cols-6 gap-1 text-center bg-[#f4f5f8] dark:bg-[#0b0e14] rounded-xl py-2 px-1">
                            <div>
                              <div className="text-[10px] text-slate-500 dark:text-slate-400">
                                MIN
                              </div>
                              <div className="text-xs font-bold font-mono-num text-slate-900 dark:text-white mt-0.5">
                                {formatMinutes(g.min)}
                              </div>
                            </div>
                            <div>
                              <div className="text-[10px] text-slate-500 dark:text-slate-400">
                                PTS
                              </div>
                              <div className="text-xs font-bold font-mono-num text-slate-900 dark:text-white mt-0.5">
                                {formatCount(g.pts)}
                              </div>
                            </div>
                            <div>
                              <div className="text-[10px] text-slate-500 dark:text-slate-400">
                                REB
                              </div>
                              <div className="text-xs font-bold font-mono-num text-slate-900 dark:text-white mt-0.5">
                                {formatCount(g.reb)}
                              </div>
                            </div>
                            <div>
                              <div className="text-[10px] text-slate-500 dark:text-slate-400">
                                AST
                              </div>
                              <div className="text-xs font-bold font-mono-num text-slate-900 dark:text-white mt-0.5">
                                {formatCount(g.ast)}
                              </div>
                            </div>
                            <div>
                              <div className="text-[10px] text-slate-500 dark:text-slate-400">
                                STL
                              </div>
                              <div className="text-xs font-bold font-mono-num text-slate-900 dark:text-white mt-0.5">
                                {formatCount(g.stl)}
                              </div>
                            </div>
                            <div>
                              <div className="text-[10px] text-slate-500 dark:text-slate-400">
                                BLK
                              </div>
                              <div className="text-xs font-bold font-mono-num text-slate-900 dark:text-white mt-0.5">
                                {formatCount(g.blk)}
                              </div>
                            </div>
                          </div>

                          <div className="grid grid-cols-3 gap-2 text-xs font-mono-num text-slate-600 dark:text-slate-300 px-1">
                            <div>
                              <span className="text-slate-400 dark:text-slate-500">FG </span>
                              <span className="font-semibold">
                                {formatMadeAttempt(g.fgm, g.fga)}
                              </span>
                            </div>
                            <div>
                              <span className="text-slate-400 dark:text-slate-500">3P </span>
                              <span className="font-semibold">
                                {formatMadeAttempt(g.tpm, g.tpa)}
                              </span>
                            </div>
                            <div>
                              <span className="text-slate-400 dark:text-slate-500">FT </span>
                              <span className="font-semibold">
                                {formatMadeAttempt(g.ftm, g.fta)}
                              </span>
                            </div>
                          </div>

                          {(!g.valuesComplete || g.playerStatus === 'unknown') && (
                            <p className="text-[11px] text-amber-600 dark:text-amber-400">
                              {g.playerStatus === 'unknown'
                                ? `Status unclear${g.rawReason ? ` (${g.rawReason})` : ''} — excluded from averages`
                                : 'Partial boxscore — unavailable stats shown as —'}
                            </p>
                          )}
                        </>
                      )}
                    </>
                  );

                  if (onSelectGame) {
                    return (
                      <button
                        key={g.eventId}
                        type="button"
                        onClick={() => onSelectGame(g.eventId)}
                        aria-label={`Open game details for ${g.gameDate} ${matchupPrefix} ${oppLabel}`}
                        className="w-full min-h-[44px] py-3.5 space-y-2.5 text-left rounded-xl hover:bg-slate-50/80 dark:hover:bg-slate-800/30 active:scale-[0.99] transition-all block"
                      >
                        {rowContent}
                      </button>
                    );
                  }

                  return (
                    <div key={g.eventId} className="py-3.5 space-y-2.5">
                      {rowContent}
                    </div>
                  );
                })}
              </div>
            )}

            {gamesError && (
              <p className="text-xs text-rose-600 dark:text-rose-400">{gamesError.message}</p>
            )}

            {games.length > 0 && (
              <div className="pt-1 flex flex-col gap-2">
                <div className="text-xs text-center font-mono-num text-slate-500 dark:text-slate-400">
                  Showing {games.length.toLocaleString()} of {gamesTotal.toLocaleString()}
                </div>
                {gamesHasMore && (
                  <button
                    type="button"
                    onClick={() => void handleLoadMoreGames()}
                    disabled={loadingMoreGames}
                    className="w-full min-h-[44px] px-4 rounded-xl border border-slate-200 dark:border-slate-800 bg-[#f4f5f8] dark:bg-[#0b0e14] text-sm font-bold text-slate-800 dark:text-slate-100 inline-flex items-center justify-center gap-2 disabled:opacity-60 active:scale-[0.98] transition-transform whitespace-nowrap"
                  >
                    {loadingMoreGames && (
                      <Loader2 className="w-4 h-4 animate-spin text-[#ff5a1f]" />
                    )}
                    <span>{loadingMoreGames ? 'Loading more…' : 'Load more games'}</span>
                  </button>
                )}
              </div>
            )}
          </section>
        </>
      )}
    </div>
  );
};
