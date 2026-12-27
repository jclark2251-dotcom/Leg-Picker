import React, { useCallback, useEffect, useRef, useState } from 'react';
import type { User } from 'firebase/auth';
import {
  AlertCircle,
  ChevronRight,
  Database,
  Loader2,
  LogIn,
  RefreshCw,
} from 'lucide-react';
import type {
  HistoryCollectionRunSummary,
  HistoryGameDetailResponse,
  HistoryGameListItem,
  HistoryOverviewResponse,
  HistoryPlayerListItem,
  HistoryPlayerSort,
  HistoryTeamOption,
} from '../types';
import {
  fetchHistoryGames,
  fetchHistoryOverview,
  fetchHistoryPlayers,
  HistoryApiError,
  isHistoryOverviewEmpty,
} from '../lib/historyApi';
import {
  getActiveStatsLabEntry,
  getStatsLabBackLabel,
  popStatsLabNav,
  pushStatsLabGame,
  pushStatsLabModelLab,
  pushStatsLabPlayer,
  type StatsLabNavEntry,
  updateTopStatsLabPlayerSeason,
} from '../lib/statsLabNav';
import type { ModelLabCacheSnapshot } from '../lib/modelLabApi';
import { StatsLabPlayerExplorer } from '../components/StatsLabPlayerExplorer';
import {
  type PlayerProfileCacheSnapshot,
  StatsLabPlayerProfile,
} from '../components/StatsLabPlayerProfile';
import { StatsLabGameExplorer } from '../components/StatsLabGameExplorer';
import { StatsLabGameDetail } from '../components/StatsLabGameDetail';
import { StatsLabModelPerformanceLab } from '../components/StatsLabModelPerformanceLab';

interface StatsLabScreenProps {
  user: User | null;
  isDark?: boolean;
  photosOn?: boolean;
  navStack?: StatsLabNavEntry[];
  onChangeNavStack?: React.Dispatch<React.SetStateAction<StatsLabNavEntry[]>>;
  onOpenAuth: () => void;
  onToast?: (msg: string) => void;
}

function formatRunTimestamp(ms: number | null | undefined): string {
  if (!ms || !Number.isFinite(ms)) return '—';
  try {
    return new Date(ms).toLocaleString('en-AU', {
      day: 'numeric',
      month: 'short',
      year: 'numeric',
      hour: 'numeric',
      minute: '2-digit',
    });
  } catch {
    return '—';
  }
}

function formatRunMode(mode: HistoryCollectionRunSummary['mode']): string {
  switch (mode) {
    case 'discover':
      return 'Schedule discovery';
    case 'backfill':
      return 'Queue backfill';
    case 'daily':
      return 'Daily update';
    case 'retry':
      return 'Retry queue';
    case 'recheck':
      return 'Sample / recheck';
  }
}

function formatRunStatus(status: HistoryCollectionRunSummary['status']): {
  label: string;
  toneClass: string;
} {
  switch (status) {
    case 'completed':
      return {
        label: 'Completed',
        toneClass: 'text-emerald-600 dark:text-emerald-400',
      };
    case 'paused_quota':
      return {
        label: 'Paused (write cap)',
        toneClass: 'text-amber-600 dark:text-amber-400',
      };
    case 'paused_rate_limit':
      return {
        label: 'Paused (rate limit)',
        toneClass: 'text-amber-600 dark:text-amber-400',
      };
    case 'running':
      return {
        label: 'Running',
        toneClass: 'text-sky-600 dark:text-sky-400',
      };
    case 'failed':
      return {
        label: 'Failed',
        toneClass: 'text-rose-600 dark:text-rose-400',
      };
  }
}

const PLAYER_LIST_PAGE_SIZE = 24;
const GAME_LIST_PAGE_SIZE = 20;

export const StatsLabScreen: React.FC<StatsLabScreenProps> = ({
  user,
  isDark = false,
  photosOn = true,
  navStack: controlledNavStack,
  onChangeNavStack,
  onOpenAuth,
  onToast,
}) => {
  const [data, setData] = useState<HistoryOverviewResponse | null>(null);
  const [loading, setLoading] = useState<boolean>(false);
  const [refreshing, setRefreshing] = useState<boolean>(false);
  const [error, setError] = useState<HistoryApiError | null>(null);
  const [explorerSection, setExplorerSection] = useState<'players' | 'games'>('players');

  // Navigation stack supporting Player Profile <-> Game Details drill-down and scroll/season restoration
  const [internalNavStack, setInternalNavStack] = useState<StatsLabNavEntry[]>([]);
  const activeNavStack =
    controlledNavStack !== undefined ? controlledNavStack : internalNavStack;
  const setNavStack = useCallback(
    (updater: React.SetStateAction<StatsLabNavEntry[]>) => {
      if (onChangeNavStack) onChangeNavStack(updater);
      else setInternalNavStack(updater);
    },
    [onChangeNavStack]
  );

  const playerCacheRef = useRef<Map<string, PlayerProfileCacheSnapshot>>(new Map());
  const gameCacheRef = useRef<Map<string, HistoryGameDetailResponse>>(new Map());
  const modelLabCacheRef = useRef<ModelLabCacheSnapshot | null>(null);

  const [searchInput, setSearchInput] = useState<string>('');
  const [appliedQuery, setAppliedQuery] = useState<string>('');
  const [sort, setSort] = useState<HistoryPlayerSort>('recent');
  const [players, setPlayers] = useState<HistoryPlayerListItem[]>([]);
  const [playersTotal, setPlayersTotal] = useState<number>(0);
  const [playersPage, setPlayersPage] = useState<number>(1);
  const [playersHasMore, setPlayersHasMore] = useState<boolean>(false);
  const [playersLoading, setPlayersLoading] = useState<boolean>(false);
  const [playersLoadingMore, setPlayersLoadingMore] = useState<boolean>(false);
  const [playersError, setPlayersError] = useState<HistoryApiError | null>(null);
  const playersRequestSeqRef = useRef<number>(0);

  const [gameSeasonYear, setGameSeasonYear] = useState<number | null>(null);
  const [gameSeasonType, setGameSeasonType] = useState<2 | 3 | 5 | null>(null);
  const [gameTeamId, setGameTeamId] = useState<string | null>(null);
  const [gameDateFrom, setGameDateFrom] = useState<string>('');
  const [gameDateTo, setGameDateTo] = useState<string>('');
  const [availableGameSeasons, setAvailableGameSeasons] = useState<
    Array<{ seasonYear: number; seasonLabel: string }>
  >([]);
  const [availableGameTeams, setAvailableGameTeams] = useState<HistoryTeamOption[]>([]);
  const [games, setGames] = useState<HistoryGameListItem[]>([]);
  const [gamesTotal, setGamesTotal] = useState<number>(0);
  const [gamesPage, setGamesPage] = useState<number>(1);
  const [gamesHasMore, setGamesHasMore] = useState<boolean>(false);
  const [gamesLoading, setGamesLoading] = useState<boolean>(false);
  const [gamesLoadingMore, setGamesLoadingMore] = useState<boolean>(false);
  const [gamesError, setGamesError] = useState<HistoryApiError | null>(null);
  const gamesRequestSeqRef = useRef<number>(0);

  const dateRangeInvalid = Boolean(gameDateFrom && gameDateTo && gameDateFrom > gameDateTo);

  // Debounce search input -> appliedQuery
  useEffect(() => {
    const trimmed = searchInput.trim();
    const timer = window.setTimeout(() => {
      setAppliedQuery(trimmed);
    }, 250);
    return () => window.clearTimeout(timer);
  }, [searchInput]);

  const loadPlayers = useCallback(
    async (
      opts: {
        query: string;
        sort: HistoryPlayerSort;
        page: number;
        append: boolean;
      },
      signal?: AbortSignal
    ) => {
      if (!user || user.emailVerified === false) {
        setPlayers([]);
        setPlayersTotal(0);
        setPlayersHasMore(false);
        setPlayersError(null);
        setPlayersLoading(false);
        setPlayersLoadingMore(false);
        return;
      }

      const seq = ++playersRequestSeqRef.current;
      if (opts.append) setPlayersLoadingMore(true);
      else setPlayersLoading(true);
      setPlayersError(null);

      try {
        const res = await fetchHistoryPlayers(
          {
            query: opts.query,
            sort: opts.sort,
            page: opts.page,
            pageSize: PLAYER_LIST_PAGE_SIZE,
          },
          { signal }
        );
        if (playersRequestSeqRef.current !== seq) return;
        setPlayers((prev) => {
          if (!opts.append) return res.items;
          const seen = new Set(prev.map((p) => p.playerId));
          const merged = [...prev];
          for (const item of res.items) {
            if (!seen.has(item.playerId)) merged.push(item);
          }
          return merged;
        });
        setPlayersTotal(res.total);
        setPlayersPage(res.page);
        setPlayersHasMore(res.hasMore);
      } catch (err) {
        if (err instanceof Error && err.name === 'AbortError') return;
        if (playersRequestSeqRef.current !== seq) return;
        const apiErr =
          err instanceof HistoryApiError
            ? err
            : new HistoryApiError(
                'Could not load historical players.',
                'error',
                null,
                'unknown_error'
              );
        setPlayersError(apiErr);
      } finally {
        if (playersRequestSeqRef.current === seq) {
          setPlayersLoading(false);
          setPlayersLoadingMore(false);
        }
      }
    },
    [user]
  );

  const loadOverview = useCallback(
    async (isManualRefresh = false, signal?: AbortSignal) => {
      if (!user || user.emailVerified === false) {
        setData(null);
        setError(null);
        setLoading(false);
        setRefreshing(false);
        return;
      }

      if (isManualRefresh) setRefreshing(true);
      else setLoading(true);
      setError(null);

      try {
        const overview = await fetchHistoryOverview({ signal });
        setData(overview);
      } catch (err) {
        if (err instanceof Error && err.name === 'AbortError') return;
        const apiErr =
          err instanceof HistoryApiError
            ? err
            : new HistoryApiError(
                'Could not load historical NBA overview.',
                'error',
                null,
                'unknown_error'
              );
        setError(apiErr);
        if (isManualRefresh) {
          onToast?.(apiErr.message);
        }
      } finally {
        setLoading(false);
        setRefreshing(false);
      }
    },
    [user, onToast]
  );

  const loadGamesList = useCallback(
    async (
      opts: {
        seasonYear: number | null;
        seasonType: 2 | 3 | 5 | null;
        teamId: string | null;
        dateFrom: string;
        dateTo: string;
        page: number;
        append: boolean;
      },
      signal?: AbortSignal
    ) => {
      if (!user || user.emailVerified === false) {
        setGames([]);
        setGamesTotal(0);
        setGamesHasMore(false);
        setGamesError(null);
        setGamesLoading(false);
        setGamesLoadingMore(false);
        return;
      }
      if (opts.dateFrom && opts.dateTo && opts.dateFrom > opts.dateTo) {
        setGamesLoading(false);
        setGamesLoadingMore(false);
        setGamesError(null);
        return;
      }

      const seq = ++gamesRequestSeqRef.current;
      if (opts.append) setGamesLoadingMore(true);
      else setGamesLoading(true);
      setGamesError(null);

      try {
        const res = await fetchHistoryGames(
          {
            seasonYear: opts.seasonYear,
            seasonType: opts.seasonType,
            teamId: opts.teamId,
            dateFrom: opts.dateFrom || null,
            dateTo: opts.dateTo || null,
            page: opts.page,
            pageSize: GAME_LIST_PAGE_SIZE,
          },
          { signal }
        );
        if (gamesRequestSeqRef.current !== seq) return;
        setGames((prev) => {
          if (!opts.append) return res.items;
          const seen = new Set(prev.map((g) => g.eventId));
          const merged = [...prev];
          for (const item of res.items) {
            if (!seen.has(item.eventId)) merged.push(item);
          }
          return merged;
        });
        setGamesTotal(res.total);
        setGamesPage(res.page);
        setGamesHasMore(res.hasMore);
        setAvailableGameSeasons(res.filters.seasons);
        setAvailableGameTeams(res.filters.teams);
      } catch (err) {
        if (err instanceof Error && err.name === 'AbortError') return;
        if (gamesRequestSeqRef.current !== seq) return;
        const apiErr =
          err instanceof HistoryApiError
            ? err
            : new HistoryApiError(
                'Could not load historical games.',
                'error',
                null,
                'unknown_error'
              );
        setGamesError(apiErr);
      } finally {
        if (gamesRequestSeqRef.current === seq) {
          setGamesLoading(false);
          setGamesLoadingMore(false);
        }
      }
    },
    [user]
  );

  useEffect(() => {
    const controller = new AbortController();
    void loadOverview(false, controller.signal);
    return () => controller.abort();
  }, [loadOverview]);

  useEffect(() => {
    const controller = new AbortController();
    void loadPlayers(
      { query: appliedQuery, sort, page: 1, append: false },
      controller.signal
    );
    return () => controller.abort();
  }, [appliedQuery, sort, loadPlayers]);

  useEffect(() => {
    const controller = new AbortController();
    void loadGamesList(
      {
        seasonYear: gameSeasonYear,
        seasonType: gameSeasonType,
        teamId: gameTeamId,
        dateFrom: gameDateFrom,
        dateTo: gameDateTo,
        page: 1,
        append: false,
      },
      controller.signal
    );
    return () => controller.abort();
  }, [gameSeasonYear, gameSeasonType, gameTeamId, gameDateFrom, gameDateTo, loadGamesList]);

  const handleSelectPlayer = (playerId: string) => {
    const currentScrollY = typeof window !== 'undefined' ? window.scrollY : 0;
    setNavStack((prev) => pushStatsLabPlayer(prev, playerId, currentScrollY));
    window.scrollTo({ top: 0 });
  };

  const handleSelectGame = (eventId: string) => {
    const currentScrollY = typeof window !== 'undefined' ? window.scrollY : 0;
    setNavStack((prev) => pushStatsLabGame(prev, eventId, currentScrollY));
    window.scrollTo({ top: 0 });
  };

  const handleOpenModelLab = () => {
    const currentScrollY = typeof window !== 'undefined' ? window.scrollY : 0;
    setNavStack((prev) => pushStatsLabModelLab(prev, currentScrollY));
    window.scrollTo({ top: 0 });
  };

  const handlePlayerSeasonChange = useCallback(
    (seasonYear: number | null) => {
      setNavStack((prev) => updateTopStatsLabPlayerSeason(prev, seasonYear));
    },
    [setNavStack]
  );

  const handleBackNavigation = () => {
    const topEntry = getActiveStatsLabEntry(activeNavStack);
    const returningToExplorer = activeNavStack.length <= 1;
    setNavStack((prev) => popStatsLabNav(prev));
    if (returningToExplorer && topEntry) {
      if (topEntry.kind === 'model_lab') {
        const restoreY = topEntry.scrollY;
        window.setTimeout(() => {
          const el = document.getElementById('stats-lab-model-lab-entry');
          if (el) el.scrollIntoView({ behavior: 'smooth', block: 'center' });
          else if (restoreY > 0) window.scrollTo({ top: restoreY });
        }, 30);
        return;
      }
      const targetId =
        topEntry.kind === 'game' ? 'stats-lab-games' : 'stats-lab-players';
      if (topEntry.kind === 'game') {
        setExplorerSection('games');
      } else {
        setExplorerSection('players');
      }
      window.setTimeout(() => {
        const el = document.getElementById(targetId);
        if (el) {
          el.scrollIntoView({ behavior: 'smooth', block: 'start' });
        }
      }, 30);
    }
  };

  if (!user) {
    return (
      <div className="max-w-3xl mx-auto">
        <div className="rounded-2xl bg-white dark:bg-[#141922] border border-slate-200 dark:border-slate-800 p-5 space-y-4">
          <div className="flex items-start gap-3">
            <div className="w-10 h-10 rounded-full bg-[#ff5a1f]/12 text-[#ff5a1f] flex items-center justify-center shrink-0">
              <Database className="w-5 h-5" />
            </div>
            <div className="min-w-0">
              <h2 className="text-base font-bold text-slate-900 dark:text-white">
                Sign in to access Stats Lab
              </h2>
              <p className="text-sm text-slate-500 dark:text-slate-400 mt-1">
                Historical NBA archive access requires a verified account.
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onOpenAuth}
            className="w-full sm:w-auto min-h-[44px] px-4 rounded-xl bg-[#ff5a1f] text-white text-sm font-bold inline-flex items-center justify-center gap-2 active:scale-[0.98] transition-transform"
          >
            <LogIn className="w-4 h-4" />
            <span>Sign in</span>
          </button>
        </div>
      </div>
    );
  }

  if (user.emailVerified === false) {
    return (
      <div className="max-w-3xl mx-auto">
        <div className="rounded-2xl bg-white dark:bg-[#141922] border border-slate-200 dark:border-slate-800 p-5 space-y-4">
          <div className="flex items-start gap-3">
            <div className="w-10 h-10 rounded-full bg-amber-500/12 text-amber-600 dark:text-amber-400 flex items-center justify-center shrink-0">
              <AlertCircle className="w-5 h-5" />
            </div>
            <div className="min-w-0">
              <h2 className="text-base font-bold text-slate-900 dark:text-white">
                Verified email required
              </h2>
              <p className="text-sm text-slate-500 dark:text-slate-400 mt-1">
                Please verify your account email before querying the historical NBA database.
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onOpenAuth}
            className="w-full sm:w-auto min-h-[44px] px-4 rounded-xl border border-slate-200 dark:border-slate-700 bg-[#f4f5f8] dark:bg-[#0b0e14] text-sm font-bold text-slate-900 dark:text-white active:scale-[0.98] transition-transform"
          >
            Account settings
          </button>
        </div>
      </div>
    );
  }

  if (loading && !data) {
    return (
      <div className="max-w-3xl mx-auto space-y-4" role="status" aria-live="polite">
        <div className="rounded-2xl bg-white dark:bg-[#141922] border border-slate-200 dark:border-slate-800 p-6 flex items-center justify-center gap-2.5 text-sm font-medium text-slate-600 dark:text-slate-300">
          <Loader2 className="w-4 h-4 animate-spin text-[#ff5a1f]" />
          <span>Loading historical NBA overview…</span>
        </div>
      </div>
    );
  }

  if (error && !data) {
    const isUnavailable = error.kind === 'unavailable';
    return (
      <div className="max-w-3xl mx-auto">
        <div className="rounded-2xl bg-white dark:bg-[#141922] border border-slate-200 dark:border-slate-800 p-5 space-y-4">
          <div className="flex items-start gap-3">
            <div
              className={`w-10 h-10 rounded-full flex items-center justify-center shrink-0 ${
                isUnavailable
                  ? 'bg-amber-500/12 text-amber-600 dark:text-amber-400'
                  : 'bg-rose-500/12 text-rose-600 dark:text-rose-400'
              }`}
            >
              {isUnavailable ? (
                <Database className="w-5 h-5" />
              ) : (
                <AlertCircle className="w-5 h-5" />
              )}
            </div>
            <div className="min-w-0">
              <h2 className="text-base font-bold text-slate-900 dark:text-white">
                {isUnavailable
                  ? 'Historical database unavailable'
                  : 'Could not load Stats Lab'}
              </h2>
              <p className="text-sm text-slate-500 dark:text-slate-400 mt-1">
                {error.message}
              </p>
            </div>
          </div>
          <div className="flex flex-wrap gap-2.5">
            <button
              type="button"
              onClick={() => void loadOverview(false)}
              className="min-h-[44px] px-4 rounded-xl bg-[#ff5a1f] text-white text-sm font-bold inline-flex items-center justify-center gap-2 active:scale-[0.98] transition-transform"
            >
              <RefreshCw className="w-4 h-4" />
              <span>Retry</span>
            </button>
            {error.kind === 'auth' && (
              <button
                type="button"
                onClick={onOpenAuth}
                className="min-h-[44px] px-4 rounded-xl border border-slate-200 dark:border-slate-700 bg-[#f4f5f8] dark:bg-[#0b0e14] text-sm font-bold text-slate-900 dark:text-white"
              >
                Account settings
              </button>
            )}
          </div>
        </div>
      </div>
    );
  }

  const activeEntry = getActiveStatsLabEntry(activeNavStack);
  const activeBackLabel = getStatsLabBackLabel(activeNavStack);

  if (activeEntry?.kind === 'model_lab') {
    return (
      <StatsLabModelPerformanceLab
        backLabel={activeBackLabel}
        initialCache={modelLabCacheRef.current}
        onCacheChange={(snapshot) => {
          modelLabCacheRef.current = snapshot;
        }}
        onOpenAuth={onOpenAuth}
        onBack={handleBackNavigation}
      />
    );
  }

  if (activeEntry?.kind === 'player') {
    const cacheKey = `${activeEntry.playerId}:${activeEntry.seasonYear ?? 'all'}`;
    const cachedSnapshot = playerCacheRef.current.get(cacheKey) ?? null;
    return (
      <StatsLabPlayerProfile
        key={`player:${activeEntry.playerId}:${activeNavStack.length}`}
        playerId={activeEntry.playerId}
        isDark={isDark}
        photosOn={photosOn}
        backLabel={activeBackLabel}
        initialSeasonYear={activeEntry.seasonYear}
        restoreScrollY={activeEntry.scrollY}
        initialCache={cachedSnapshot}
        onSeasonYearChange={handlePlayerSeasonChange}
        onSnapshotChange={(snapshot) => {
          playerCacheRef.current.set(
            `${snapshot.playerId}:${snapshot.seasonYear ?? 'all'}`,
            snapshot
          );
        }}
        onSelectGame={handleSelectGame}
        onBack={handleBackNavigation}
      />
    );
  }

  if (activeEntry?.kind === 'game') {
    const cachedGame = gameCacheRef.current.get(activeEntry.eventId) ?? null;
    return (
      <StatsLabGameDetail
        key={`game:${activeEntry.eventId}:${activeNavStack.length}`}
        eventId={activeEntry.eventId}
        isDark={isDark}
        photosOn={photosOn}
        backLabel={activeBackLabel}
        restoreScrollY={activeEntry.scrollY}
        initialDetail={cachedGame}
        onDetailLoaded={(detailRes) => {
          gameCacheRef.current.set(detailRes.game.eventId, detailRes);
        }}
        onBack={handleBackNavigation}
        onSelectPlayer={handleSelectPlayer}
      />
    );
  }

  if (!data) return null;

  const isEmpty = isHistoryOverviewEmpty(data);
  const failedImportCount = data.queue.retryableErrors + data.queue.permanentErrors;
  const incompleteAndUnknownCount =
    data.playerRecords.incompletePlayed + data.playerRecords.unknown;
  const lastImport = data.lastSuccessfulImport;
  const latestRun = data.latestRun;
  const showSeparateLatestRun =
    latestRun !== null &&
    (!lastImport || latestRun.runId !== lastImport.runId);

  return (
    <div className="max-w-3xl mx-auto space-y-4">
      {/* Overview Header Row */}
      <div className="flex items-center justify-between gap-3 px-1">
        <div className="min-w-0">
          <h2 className="text-base font-bold text-slate-900 dark:text-white">
            Overview
          </h2>
          <p className="text-xs text-slate-500 dark:text-slate-400 truncate font-mono-num">
            {data.totals.earliestGameDay && data.totals.latestGameDay
              ? `${data.totals.earliestGameDay} to ${data.totals.latestGameDay}`
              : 'Historical NBA archive'}
          </p>
        </div>
        <button
          type="button"
          onClick={() => {
            playerCacheRef.current.clear();
            gameCacheRef.current.clear();
            void loadOverview(true);
            void loadPlayers({ query: appliedQuery, sort, page: 1, append: false });
            void loadGamesList({
              seasonYear: gameSeasonYear,
              seasonType: gameSeasonType,
              teamId: gameTeamId,
              dateFrom: gameDateFrom,
              dateTo: gameDateTo,
              page: 1,
              append: false,
            });
          }}
          disabled={refreshing}
          aria-label="Refresh Stats Lab overview"
          className="min-h-[44px] px-3.5 rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#141922] text-xs font-bold text-slate-800 dark:text-slate-100 inline-flex items-center gap-1.5 disabled:opacity-60 active:scale-[0.98] transition-transform shrink-0 whitespace-nowrap"
        >
          <RefreshCw className={`w-4 h-4 ${refreshing ? 'animate-spin text-[#ff5a1f]' : ''}`} />
          <span>{refreshing ? 'Refreshing…' : 'Refresh'}</span>
        </button>
      </div>

      {isEmpty && (
        <div className="rounded-2xl bg-white dark:bg-[#141922] border border-slate-200 dark:border-slate-800 p-4 text-sm text-slate-600 dark:text-slate-300">
          No historical games, queue entries, or import runs have been recorded in the historical database yet.
        </div>
      )}

      {/* 2-Column KPI Cards */}
      <div className="grid grid-cols-2 gap-3">
        <div className="rounded-2xl bg-white dark:bg-[#141922] border border-slate-200 dark:border-slate-800 p-4">
          <div className="text-xs font-medium text-slate-500 dark:text-slate-400">
            Games collected
          </div>
          <div className="text-2xl sm:text-3xl font-extrabold tracking-tight font-mono-num text-slate-900 dark:text-white mt-1">
            {data.totals.gamesCollected.toLocaleString()}
          </div>
          <div className="text-xs text-slate-500 dark:text-slate-400 mt-1 font-mono-num">
            {data.totals.seasonsAvailable === 1
              ? '1 season covered'
              : `${data.totals.seasonsAvailable} seasons covered`}
          </div>
        </div>

        <div className="rounded-2xl bg-white dark:bg-[#141922] border border-slate-200 dark:border-slate-800 p-4">
          <div className="text-xs font-medium text-slate-500 dark:text-slate-400">
            Player-game rows
          </div>
          <div className="text-2xl sm:text-3xl font-extrabold tracking-tight font-mono-num text-slate-900 dark:text-white mt-1">
            {data.totals.playerGameRows.toLocaleString()}
          </div>
          <div className="text-xs text-slate-500 dark:text-slate-400 mt-1 font-mono-num">
            {data.playerRecords.played.toLocaleString()} played · {data.playerRecords.dnp.toLocaleString()} DNP
          </div>
        </div>

        <div className="rounded-2xl bg-white dark:bg-[#141922] border border-slate-200 dark:border-slate-800 p-4">
          <div className="text-xs font-medium text-slate-500 dark:text-slate-400">
            Seasons available
          </div>
          <div className="text-2xl sm:text-3xl font-extrabold tracking-tight font-mono-num text-slate-900 dark:text-white mt-1">
            {data.totals.seasonsAvailable.toLocaleString()}
          </div>
          <div className="text-xs text-slate-500 dark:text-slate-400 mt-1 font-mono-num">
            {data.seasons.length > 0
              ? `${data.seasons[data.seasons.length - 1].seasonLabel} to ${data.seasons[0].seasonLabel}`
              : 'No seasons yet'}
          </div>
        </div>

        <div className="rounded-2xl bg-white dark:bg-[#141922] border border-slate-200 dark:border-slate-800 p-4">
          <div className="text-xs font-medium text-slate-500 dark:text-slate-400">
            Waiting to import
          </div>
          <div className="text-2xl sm:text-3xl font-extrabold tracking-tight font-mono-num text-slate-900 dark:text-white mt-1">
            {data.queue.pending.toLocaleString()}
          </div>
          <div className="text-xs text-slate-500 dark:text-slate-400 mt-1 font-mono-num">
            {data.queue.skippedNonFinal.toLocaleString()} skipped non-final
          </div>
        </div>
      </div>

      {/* Model Performance Lab Navigation Entry */}
      <button
        id="stats-lab-model-lab-entry"
        type="button"
        onClick={handleOpenModelLab}
        className="w-full text-left rounded-2xl bg-white dark:bg-[#141922] border border-slate-200 dark:border-slate-800 p-4 flex items-center justify-between gap-3 active:scale-[0.99] transition-transform focus:outline-none focus-visible:ring-2 focus-visible:ring-[#ff5a1f]/40"
      >
        <div className="min-w-0">
          <div className="text-sm font-bold text-slate-900 dark:text-white">
            Model Performance Lab
          </div>
          <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
            Compare points prediction models on completed historical games
          </p>
        </div>
        <ChevronRight className="w-4 h-4 text-slate-400 dark:text-slate-500 shrink-0" aria-hidden="true" />
      </button>

      {/* Last Successful Import */}
      <section className="rounded-2xl bg-white dark:bg-[#141922] border border-slate-200 dark:border-slate-800 p-4 space-y-3">
        <div className="flex items-center justify-between gap-2">
          <h3 className="text-sm font-bold text-slate-900 dark:text-white">
            Last successful import
          </h3>
          {lastImport && (
            <span className="text-xs font-semibold text-emerald-600 dark:text-emerald-400 whitespace-nowrap shrink-0">
              {formatRunStatus(lastImport.status).label}
            </span>
          )}
        </div>

        {lastImport ? (
          <>
            <div className="text-xs text-slate-500 dark:text-slate-400">
              {formatRunMode(lastImport.mode)} ·{' '}
              {formatRunTimestamp(lastImport.finishedAt ?? lastImport.startedAt)}
            </div>
            <div className="grid grid-cols-2 gap-3 pt-3 border-t border-slate-100 dark:border-slate-800 text-sm">
              <div>
                <div className="text-xs text-slate-500 dark:text-slate-400">Imported</div>
                <div className="font-bold font-mono-num text-slate-900 dark:text-white mt-0.5">
                  {lastImport.gamesImported.toLocaleString()}
                </div>
              </div>
              <div>
                <div className="text-xs text-slate-500 dark:text-slate-400">Skipped</div>
                <div className="font-bold font-mono-num text-slate-900 dark:text-white mt-0.5">
                  {lastImport.gamesSkipped.toLocaleString()}
                </div>
              </div>
              <div>
                <div className="text-xs text-slate-500 dark:text-slate-400">Errored</div>
                <div className="font-bold font-mono-num text-slate-900 dark:text-white mt-0.5">
                  {lastImport.gamesErrored.toLocaleString()}
                </div>
              </div>
              <div>
                <div className="text-xs text-slate-500 dark:text-slate-400">Rows written</div>
                <div className="font-bold font-mono-num text-slate-900 dark:text-white mt-0.5">
                  {lastImport.rowsWrittenActual.toLocaleString()}
                </div>
              </div>
            </div>
          </>
        ) : (
          <p className="text-sm text-slate-500 dark:text-slate-400">
            No completed import run recorded yet.
          </p>
        )}

        {showSeparateLatestRun && latestRun && (
          <div className="pt-3 border-t border-slate-100 dark:border-slate-800 text-xs text-slate-500 dark:text-slate-400 flex items-center justify-between gap-2 flex-wrap">
            <span>
              Latest activity: {formatRunMode(latestRun.mode)} ·{' '}
              {formatRunTimestamp(latestRun.finishedAt ?? latestRun.startedAt)}
            </span>
            <span className={`font-semibold ${formatRunStatus(latestRun.status).toneClass}`}>
              {formatRunStatus(latestRun.status).label}
            </span>
          </div>
        )}
      </section>

      {/* Season Collection Progress */}
      <section className="rounded-2xl bg-white dark:bg-[#141922] border border-slate-200 dark:border-slate-800 p-4 space-y-3">
        <div>
          <h3 className="text-sm font-bold text-slate-900 dark:text-white">
            Collection progress by season
          </h3>
          <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
            Imported games against eligible discovered final games
          </p>
        </div>

        {data.seasons.length === 0 ? (
          <p className="text-sm text-slate-500 dark:text-slate-400">
            No seasons discovered or imported yet.
          </p>
        ) : (
          <div className="divide-y divide-slate-100 dark:divide-slate-800">
            {data.seasons.map((season) => {
              const barPct =
                season.progressPct != null
                  ? Math.min(100, Math.max(0, season.progressPct))
                  : 0;
              const isComplete =
                season.eligibleFinal > 0 && season.imported >= season.eligibleFinal;

              return (
                <div key={season.seasonYear} className="py-3 first:pt-1 last:pb-1 space-y-2">
                  <div className="flex items-baseline justify-between gap-2">
                    <span className="text-sm font-bold text-slate-900 dark:text-white font-mono-num">
                      {season.seasonLabel}
                    </span>
                    <span className="text-xs font-mono-num text-slate-700 dark:text-slate-200">
                      <strong>{season.imported.toLocaleString()}</strong>
                      <span className="text-slate-400 dark:text-slate-500"> / </span>
                      <span>{season.eligibleFinal.toLocaleString()}</span>
                      <span className="ml-2 font-bold text-slate-900 dark:text-white">
                        {season.progressPct != null ? `${season.progressPct.toFixed(1)}%` : '—'}
                      </span>
                    </span>
                  </div>

                  <svg
                    viewBox="0 0 100 4"
                    preserveAspectRatio="none"
                    className="w-full h-2 rounded-full bg-slate-100 dark:bg-slate-800 block overflow-hidden"
                    role="img"
                    aria-label={`${season.seasonLabel} import progress ${barPct.toFixed(1)} percent`}
                  >
                    <rect
                      x="0"
                      y="0"
                      height="4"
                      rx="2"
                      width={barPct}
                      className={isComplete ? 'fill-emerald-500' : 'fill-[#ff5a1f]'}
                    />
                  </svg>

                  <div className="grid grid-cols-3 gap-2 text-xs font-mono-num pt-0.5">
                    <div>
                      <span className="text-slate-500 dark:text-slate-400 block">Regular</span>
                      <span className="font-semibold text-slate-800 dark:text-slate-200">
                        {season.regular.imported.toLocaleString()}/
                        {season.regular.eligibleFinal.toLocaleString()}
                      </span>
                    </div>
                    <div>
                      <span className="text-slate-500 dark:text-slate-400 block">Playoffs</span>
                      <span className="font-semibold text-slate-800 dark:text-slate-200">
                        {season.playoffs.imported.toLocaleString()}/
                        {season.playoffs.eligibleFinal.toLocaleString()}
                      </span>
                    </div>
                    <div>
                      <span className="text-slate-500 dark:text-slate-400 block">Play-In</span>
                      <span className="font-semibold text-slate-800 dark:text-slate-200">
                        {season.playIn.imported.toLocaleString()}/
                        {season.playIn.eligibleFinal.toLocaleString()}
                      </span>
                    </div>
                  </div>

                  {season.nonFinalOrPostponed > 0 && (
                    <div className="text-[11px] text-slate-500 dark:text-slate-400 font-mono-num">
                      {season.nonFinalOrPostponed.toLocaleString()} non-final or postponed excluded
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </section>

      {/* Queue Statistics (All 5 States Reported Separately) */}
      <section className="rounded-2xl bg-white dark:bg-[#141922] border border-slate-200 dark:border-slate-800 p-4 space-y-2">
        <div className="flex items-center justify-between gap-2">
          <h3 className="text-sm font-bold text-slate-900 dark:text-white">
            Import queue status
          </h3>
          <span className="text-xs font-mono-num text-slate-500 dark:text-slate-400">
            {data.queue.totalQueued.toLocaleString()} total
          </span>
        </div>

        <div className="divide-y divide-slate-100 dark:divide-slate-800 text-sm">
          <div className="py-2.5 flex items-center justify-between gap-3">
            <span className="text-slate-700 dark:text-slate-300">Pending</span>
            <span className="font-bold font-mono-num text-slate-900 dark:text-white">
              {data.queue.pending.toLocaleString()}
            </span>
          </div>
          <div className="py-2.5 flex items-center justify-between gap-3">
            <span className="text-slate-700 dark:text-slate-300">Imported</span>
            <span className="font-bold font-mono-num text-emerald-600 dark:text-emerald-400">
              {data.queue.imported.toLocaleString()}
            </span>
          </div>
          <div className="py-2.5 flex items-center justify-between gap-3">
            <span className="text-slate-700 dark:text-slate-300">Retryable errors</span>
            <span
              className={`font-bold font-mono-num ${
                data.queue.retryableErrors > 0
                  ? 'text-amber-600 dark:text-amber-400'
                  : 'text-slate-900 dark:text-white'
              }`}
            >
              {data.queue.retryableErrors.toLocaleString()}
            </span>
          </div>
          <div className="py-2.5 flex items-center justify-between gap-3">
            <span className="text-slate-700 dark:text-slate-300">Permanent errors</span>
            <span
              className={`font-bold font-mono-num ${
                data.queue.permanentErrors > 0
                  ? 'text-rose-600 dark:text-rose-400'
                  : 'text-slate-900 dark:text-white'
              }`}
            >
              {data.queue.permanentErrors.toLocaleString()}
            </span>
          </div>
          <div className="py-2.5 flex items-center justify-between gap-3">
            <span className="text-slate-700 dark:text-slate-300">Skipped non-final</span>
            <span className="font-bold font-mono-num text-slate-600 dark:text-slate-300">
              {data.queue.skippedNonFinal.toLocaleString()}
            </span>
          </div>
        </div>
      </section>

      {/* Failed & Incomplete Records (Reported Separately from Normal DNPs) */}
      <section className="rounded-2xl bg-white dark:bg-[#141922] border border-slate-200 dark:border-slate-800 p-4 space-y-2">
        <div className="flex items-center justify-between gap-2">
          <h3 className="text-sm font-bold text-slate-900 dark:text-white">
            Failed &amp; incomplete records
          </h3>
          <span
            className={`text-xs font-mono-num font-bold ${
              failedImportCount + incompleteAndUnknownCount > 0
                ? 'text-amber-600 dark:text-amber-400'
                : 'text-emerald-600 dark:text-emerald-400'
            }`}
          >
            {(failedImportCount + incompleteAndUnknownCount).toLocaleString()} flagged
          </span>
        </div>
        <p className="text-xs text-slate-500 dark:text-slate-400">
          Normal DNP rows and postponed games are excluded from failures and incomplete counts.
        </p>

        <div className="divide-y divide-slate-100 dark:divide-slate-800 text-sm">
          <div className="py-2.5 flex items-center justify-between gap-3">
            <span className="text-slate-700 dark:text-slate-300">
              Failed queue imports (retryable + permanent)
            </span>
            <span
              className={`font-bold font-mono-num ${
                failedImportCount > 0
                  ? 'text-rose-600 dark:text-rose-400'
                  : 'text-slate-900 dark:text-white'
              }`}
            >
              {failedImportCount.toLocaleString()}
            </span>
          </div>
          <div className="py-2.5 flex items-center justify-between gap-3">
            <span className="text-slate-700 dark:text-slate-300">
              Incomplete played player rows
            </span>
            <span
              className={`font-bold font-mono-num ${
                data.playerRecords.incompletePlayed > 0
                  ? 'text-amber-600 dark:text-amber-400'
                  : 'text-slate-900 dark:text-white'
              }`}
            >
              {data.playerRecords.incompletePlayed.toLocaleString()}
            </span>
          </div>
          <div className="py-2.5 flex items-center justify-between gap-3">
            <span className="text-slate-700 dark:text-slate-300">
              Unknown player status rows
            </span>
            <span
              className={`font-bold font-mono-num ${
                data.playerRecords.unknown > 0
                  ? 'text-rose-600 dark:text-rose-400'
                  : 'text-slate-900 dark:text-white'
              }`}
            >
              {data.playerRecords.unknown.toLocaleString()}
            </span>
          </div>
          <div className="py-2.5 flex items-center justify-between gap-3">
            <span className="text-slate-500 dark:text-slate-400">
              Complete played rows
            </span>
            <span className="font-mono-num text-slate-700 dark:text-slate-300">
              {data.playerRecords.completePlayed.toLocaleString()}
            </span>
          </div>
          <div className="py-2.5 flex items-center justify-between gap-3">
            <span className="text-slate-500 dark:text-slate-400">
              Normal DNP rows
            </span>
            <span className="font-mono-num text-slate-700 dark:text-slate-300">
              {data.playerRecords.dnp.toLocaleString()}
            </span>
          </div>
        </div>
      </section>

      {/* Explorer Switcher: Players | Games */}
      <div
        className="grid grid-cols-2 gap-1 p-1 rounded-2xl bg-white dark:bg-[#141922] border border-slate-200 dark:border-slate-800"
        role="tablist"
        aria-label="Stats Lab explorer sections"
      >
        <button
          type="button"
          role="tab"
          aria-selected={explorerSection === 'players'}
          onClick={() => setExplorerSection('players')}
          className={`min-h-[44px] px-3 rounded-xl text-sm font-bold transition-colors ${
            explorerSection === 'players'
              ? 'bg-[#ff5a1f] text-white shadow-xs'
              : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'
          }`}
        >
          Players
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={explorerSection === 'games'}
          onClick={() => setExplorerSection('games')}
          className={`min-h-[44px] px-3 rounded-xl text-sm font-bold transition-colors ${
            explorerSection === 'games'
              ? 'bg-[#ff5a1f] text-white shadow-xs'
              : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'
          }`}
        >
          Games
        </button>
      </div>

      {/* Player Explorer or Game Explorer */}
      {explorerSection === 'players' ? (
        <StatsLabPlayerExplorer
          items={players}
          total={playersTotal}
          hasMore={playersHasMore}
          loading={playersLoading}
          loadingMore={playersLoadingMore}
          error={playersError}
          searchInput={searchInput}
          appliedQuery={appliedQuery}
          sort={sort}
          isDark={isDark}
          photosOn={photosOn}
          onSearchInputChange={setSearchInput}
          onClearSearch={() => {
            setSearchInput('');
            setAppliedQuery('');
          }}
          onSortChange={(nextSort) => setSort(nextSort)}
          onLoadMore={() =>
            void loadPlayers({
              query: appliedQuery,
              sort,
              page: playersPage + 1,
              append: true,
            })
          }
          onRetry={() =>
            void loadPlayers({ query: appliedQuery, sort, page: 1, append: false })
          }
          onSelectPlayer={handleSelectPlayer}
        />
      ) : (
        <StatsLabGameExplorer
          items={games}
          total={gamesTotal}
          hasMore={gamesHasMore}
          loading={gamesLoading}
          loadingMore={gamesLoadingMore}
          error={gamesError}
          availableSeasons={availableGameSeasons}
          availableTeams={availableGameTeams}
          seasonYear={gameSeasonYear}
          seasonType={gameSeasonType}
          teamId={gameTeamId}
          dateFrom={gameDateFrom}
          dateTo={gameDateTo}
          dateRangeInvalid={dateRangeInvalid}
          isDark={isDark}
          onSeasonYearChange={setGameSeasonYear}
          onSeasonTypeChange={setGameSeasonType}
          onTeamIdChange={setGameTeamId}
          onDateFromChange={setGameDateFrom}
          onDateToChange={setGameDateTo}
          onClearFilters={() => {
            setGameSeasonYear(null);
            setGameSeasonType(null);
            setGameTeamId(null);
            setGameDateFrom('');
            setGameDateTo('');
          }}
          onLoadMore={() =>
            void loadGamesList({
              seasonYear: gameSeasonYear,
              seasonType: gameSeasonType,
              teamId: gameTeamId,
              dateFrom: gameDateFrom,
              dateTo: gameDateTo,
              page: gamesPage + 1,
              append: true,
            })
          }
          onRetry={() =>
            void loadGamesList({
              seasonYear: gameSeasonYear,
              seasonType: gameSeasonType,
              teamId: gameTeamId,
              dateFrom: gameDateFrom,
              dateTo: gameDateTo,
              page: 1,
              append: false,
            })
          }
          onSelectGame={handleSelectGame}
        />
      )}
    </div>
  );
};
