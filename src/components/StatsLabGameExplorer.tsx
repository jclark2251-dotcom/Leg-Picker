import React from 'react';
import {
  AlertCircle,
  ChevronRight,
  Loader2,
  RefreshCw,
  RotateCcw,
} from 'lucide-react';
import type {
  HistoryGameListItem,
  HistoryTeamOption,
} from '../types';
import type { HistoryApiError } from '../lib/historyApi';
import { TeamLogo } from './TeamLogo';

interface StatsLabGameExplorerProps {
  items: HistoryGameListItem[];
  total: number;
  hasMore: boolean;
  loading: boolean;
  loadingMore: boolean;
  error: HistoryApiError | null;
  availableSeasons: Array<{ seasonYear: number; seasonLabel: string }>;
  availableTeams: HistoryTeamOption[];
  seasonYear: number | null;
  seasonType: 2 | 3 | 5 | null;
  teamId: string | null;
  dateFrom: string;
  dateTo: string;
  dateRangeInvalid: boolean;
  isDark: boolean;
  onSeasonYearChange: (year: number | null) => void;
  onSeasonTypeChange: (type: 2 | 3 | 5 | null) => void;
  onTeamIdChange: (teamId: string | null) => void;
  onDateFromChange: (dateFrom: string) => void;
  onDateToChange: (dateTo: string) => void;
  onClearFilters: () => void;
  onLoadMore: () => void;
  onRetry: () => void;
  onSelectGame: (eventId: string) => void;
}

const SEASON_TYPE_OPTIONS: Array<{ value: 2 | 3 | 5 | null; label: string }> = [
  { value: null, label: 'All' },
  { value: 2, label: 'Regular' },
  { value: 3, label: 'Playoffs' },
  { value: 5, label: 'Play-In' },
];

function formatSeasonTypeLabel(seasonType: 2 | 3 | 5, isCupFinal: boolean): string {
  if (isCupFinal) return 'NBA Cup Final';
  if (seasonType === 3) return 'Playoffs';
  if (seasonType === 5) return 'Play-In';
  return 'Regular';
}

function formatScore(score: number | null): string {
  if (score === null || !Number.isFinite(score)) return '—';
  return String(score);
}

export const StatsLabGameExplorer: React.FC<StatsLabGameExplorerProps> = ({
  items,
  total,
  hasMore,
  loading,
  loadingMore,
  error,
  availableSeasons,
  availableTeams,
  seasonYear,
  seasonType,
  teamId,
  dateFrom,
  dateTo,
  dateRangeInvalid,
  isDark,
  onSeasonYearChange,
  onSeasonTypeChange,
  onTeamIdChange,
  onDateFromChange,
  onDateToChange,
  onClearFilters,
  onLoadMore,
  onRetry,
  onSelectGame,
}) => {
  const hasActiveFilters =
    seasonYear !== null ||
    seasonType !== null ||
    teamId !== null ||
    Boolean(dateFrom) ||
    Boolean(dateTo);

  return (
    <section
      id="stats-lab-games"
      className="rounded-2xl bg-white dark:bg-[#141922] border border-slate-200 dark:border-slate-800 p-4 space-y-3"
    >
      <div className="flex items-baseline justify-between gap-2">
        <div>
          <h3 className="text-sm font-bold text-slate-900 dark:text-white">Games</h3>
          <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
            Collected historical games · newest first
          </p>
        </div>
        <span className="text-xs font-mono-num text-slate-500 dark:text-slate-400 whitespace-nowrap shrink-0">
          {loading && items.length === 0
            ? 'Loading…'
            : `${total.toLocaleString()} ${total === 1 ? 'game' : 'games'}`}
        </span>
      </div>

      {/* Season Type Segmented Control */}
      <div
        className="grid grid-cols-4 gap-1 p-1 rounded-xl bg-[#f4f5f8] dark:bg-[#0b0e14]"
        role="group"
        aria-label="Filter by season type"
      >
        {SEASON_TYPE_OPTIONS.map((opt) => {
          const active = seasonType === opt.value;
          return (
            <button
              key={opt.value ?? 'all'}
              type="button"
              onClick={() => onSeasonTypeChange(opt.value)}
              className={`min-h-[44px] px-2 rounded-lg text-xs font-bold whitespace-nowrap transition-colors ${
                active
                  ? 'bg-white dark:bg-[#141922] text-slate-900 dark:text-white shadow-xs'
                  : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'
              }`}
            >
              {opt.label}
            </button>
          );
        })}
      </div>

      {/* Season & Team Selectors */}
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
        <label className="block space-y-1">
          <span className="text-xs font-medium text-slate-500 dark:text-slate-400">
            Season
          </span>
          <select
            aria-label="Filter games by season"
            value={seasonYear !== null ? String(seasonYear) : ''}
            onChange={(e) => {
              const raw = e.target.value;
              onSeasonYearChange(raw ? Number(raw) : null);
            }}
            className="w-full min-h-[44px] px-3 rounded-xl border border-slate-200 dark:border-slate-800 bg-[#f4f5f8] dark:bg-[#0b0e14] text-sm font-medium text-slate-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-[#ff5a1f]/40 focus:border-[#ff5a1f]"
          >
            <option value="">All seasons</option>
            {availableSeasons.map((s) => (
              <option key={s.seasonYear} value={String(s.seasonYear)}>
                {s.seasonLabel}
              </option>
            ))}
          </select>
        </label>

        <label className="block space-y-1">
          <span className="text-xs font-medium text-slate-500 dark:text-slate-400">
            Team
          </span>
          <select
            aria-label="Filter games by team"
            value={teamId ?? ''}
            onChange={(e) => onTeamIdChange(e.target.value || null)}
            className="w-full min-h-[44px] px-3 rounded-xl border border-slate-200 dark:border-slate-800 bg-[#f4f5f8] dark:bg-[#0b0e14] text-sm font-medium text-slate-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-[#ff5a1f]/40 focus:border-[#ff5a1f]"
          >
            <option value="">All teams</option>
            {availableTeams.map((t) => (
              <option key={t.teamId} value={t.teamId}>
                {t.abbr} — {t.displayName}
              </option>
            ))}
          </select>
        </label>
      </div>

      {/* Date Range Filters */}
      <div className="grid grid-cols-2 gap-2.5">
        <label className="block space-y-1 min-w-0">
          <span className="text-xs font-medium text-slate-500 dark:text-slate-400">
            From date
          </span>
          <input
            type="date"
            aria-label="Filter games from date"
            value={dateFrom}
            onChange={(e) => onDateFromChange(e.target.value)}
            className="w-full min-h-[44px] px-2.5 rounded-xl border border-slate-200 dark:border-slate-800 bg-[#f4f5f8] dark:bg-[#0b0e14] text-xs sm:text-sm font-mono-num text-slate-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-[#ff5a1f]/40 focus:border-[#ff5a1f]"
          />
        </label>

        <label className="block space-y-1 min-w-0">
          <span className="text-xs font-medium text-slate-500 dark:text-slate-400">
            To date
          </span>
          <input
            type="date"
            aria-label="Filter games to date"
            value={dateTo}
            onChange={(e) => onDateToChange(e.target.value)}
            className="w-full min-h-[44px] px-2.5 rounded-xl border border-slate-200 dark:border-slate-800 bg-[#f4f5f8] dark:bg-[#0b0e14] text-xs sm:text-sm font-mono-num text-slate-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-[#ff5a1f]/40 focus:border-[#ff5a1f]"
          />
        </label>
      </div>

      {hasActiveFilters && (
        <div className="flex items-center justify-between gap-2 flex-wrap">
          {dateRangeInvalid ? (
            <span className="text-xs text-rose-600 dark:text-rose-400">
              Start date cannot be after end date.
            </span>
          ) : (
            <span className="text-xs text-slate-500 dark:text-slate-400">
              Filters active
            </span>
          )}
          <button
            type="button"
            onClick={onClearFilters}
            className="min-h-[44px] px-3 rounded-xl border border-slate-200 dark:border-slate-800 bg-[#f4f5f8] dark:bg-[#0b0e14] text-xs font-bold text-slate-700 dark:text-slate-200 inline-flex items-center gap-1.5 active:scale-[0.98] transition-transform whitespace-nowrap"
          >
            <RotateCcw className="w-3.5 h-3.5" />
            <span>Clear filters</span>
          </button>
        </div>
      )}

      {/* Loading State */}
      {loading && items.length === 0 && !dateRangeInvalid && (
        <div
          className="py-8 flex items-center justify-center gap-2 text-sm text-slate-500 dark:text-slate-400"
          role="status"
          aria-live="polite"
        >
          <Loader2 className="w-4 h-4 animate-spin text-[#ff5a1f]" />
          <span>Loading games…</span>
        </div>
      )}

      {/* Error State */}
      {error && items.length === 0 && !loading && !dateRangeInvalid && (
        <div className="py-4 space-y-3">
          <div className="flex items-start gap-2.5 text-sm text-rose-600 dark:text-rose-400">
            <AlertCircle className="w-4 h-4 mt-0.5 shrink-0" />
            <span>{error.message}</span>
          </div>
          <button
            type="button"
            onClick={onRetry}
            className="min-h-[44px] px-4 rounded-xl bg-[#ff5a1f] text-white text-xs font-bold inline-flex items-center gap-1.5 active:scale-[0.98] transition-transform whitespace-nowrap"
          >
            <RefreshCw className="w-3.5 h-3.5" />
            <span>Retry</span>
          </button>
        </div>
      )}

      {/* Empty State */}
      {!loading && !error && !dateRangeInvalid && items.length === 0 && (
        <p className="py-6 text-center text-sm text-slate-500 dark:text-slate-400">
          {hasActiveFilters
            ? 'No collected games matched these filters.'
            : 'No historical games have been collected yet.'}
        </p>
      )}

      {/* Games List */}
      {items.length > 0 && !dateRangeInvalid && (
        <div className="divide-y divide-slate-100 dark:divide-slate-800 -mx-4 px-4">
          {items.map((game) => {
            const awayLabel = game.awayTeamAbbr || game.awayTeamName || game.awayTeamId;
            const homeLabel = game.homeTeamAbbr || game.homeTeamName || game.homeTeamId;
            const awayWon =
              game.winnerTeamId !== null && game.winnerTeamId === game.awayTeamId;
            const homeWon =
              game.winnerTeamId !== null && game.winnerTeamId === game.homeTeamId;
            const statusText = game.completed ? 'Final' : game.statusName || 'Scheduled';

            return (
              <button
                key={game.eventId}
                type="button"
                onClick={() => onSelectGame(game.eventId)}
                className="w-full min-h-[72px] py-3 flex items-center justify-between gap-3 text-left hover:bg-slate-50/80 dark:hover:bg-slate-800/30 active:scale-[0.99] transition-all"
              >
                <div className="min-w-0 flex-1 space-y-1.5">
                  <div className="text-xs text-slate-500 dark:text-slate-400 flex items-center gap-1.5 flex-wrap font-mono-num">
                    <span className="font-semibold text-slate-700 dark:text-slate-300">
                      {game.gameDate}
                    </span>
                    <span aria-hidden="true">·</span>
                    <span>{game.seasonLabel}</span>
                    <span aria-hidden="true">·</span>
                    <span>{formatSeasonTypeLabel(game.seasonType, game.isCupFinal)}</span>
                  </div>

                  <div className="space-y-1">
                    <div className="flex items-center justify-between gap-2 text-sm">
                      <span
                        className={`inline-flex items-center gap-2 min-w-0 truncate ${
                          awayWon
                            ? 'font-extrabold text-slate-900 dark:text-white'
                            : 'font-semibold text-slate-700 dark:text-slate-300'
                        }`}
                      >
                        {game.awayTeamAbbr && (
                          <TeamLogo abbr={game.awayTeamAbbr} size={18} isDark={isDark} />
                        )}
                        <span className="truncate">
                          {awayLabel}
                          {game.awayTeamName && game.awayTeamName !== awayLabel ? (
                            <span className="hidden sm:inline font-normal text-slate-500 dark:text-slate-400">
                              {' '}
                              {game.awayTeamName}
                            </span>
                          ) : null}
                        </span>
                      </span>
                      <span
                        className={`font-mono-num text-sm shrink-0 ${
                          awayWon
                            ? 'font-extrabold text-slate-900 dark:text-white'
                            : 'font-semibold text-slate-600 dark:text-slate-300'
                        }`}
                      >
                        {formatScore(game.awayScore)}
                      </span>
                    </div>

                    <div className="flex items-center justify-between gap-2 text-sm">
                      <span
                        className={`inline-flex items-center gap-2 min-w-0 truncate ${
                          homeWon
                            ? 'font-extrabold text-slate-900 dark:text-white'
                            : 'font-semibold text-slate-700 dark:text-slate-300'
                        }`}
                      >
                        {game.homeTeamAbbr && (
                          <TeamLogo abbr={game.homeTeamAbbr} size={18} isDark={isDark} />
                        )}
                        <span className="truncate">
                          {homeLabel}
                          {game.homeTeamName && game.homeTeamName !== homeLabel ? (
                            <span className="hidden sm:inline font-normal text-slate-500 dark:text-slate-400">
                              {' '}
                              {game.homeTeamName}
                            </span>
                          ) : null}
                        </span>
                      </span>
                      <span
                        className={`font-mono-num text-sm shrink-0 ${
                          homeWon
                            ? 'font-extrabold text-slate-900 dark:text-white'
                            : 'font-semibold text-slate-600 dark:text-slate-300'
                        }`}
                      >
                        {formatScore(game.homeScore)}
                      </span>
                    </div>
                  </div>

                  {(game.seriesDesc || game.gameNote) && (
                    <div className="text-[11px] text-slate-500 dark:text-slate-400 truncate">
                      {game.seriesDesc || game.gameNote}
                    </div>
                  )}
                </div>

                <div className="flex items-center gap-2 shrink-0">
                  <span
                    className={`text-xs font-semibold whitespace-nowrap ${
                      game.completed
                        ? 'text-emerald-600 dark:text-emerald-400'
                        : 'text-slate-500 dark:text-slate-400'
                    }`}
                  >
                    {statusText}
                  </span>
                  <ChevronRight
                    className="w-4 h-4 text-slate-400 dark:text-slate-500 shrink-0"
                    aria-hidden="true"
                  />
                </div>
              </button>
            );
          })}
        </div>
      )}

      {error && items.length > 0 && !loading && (
        <p className="text-xs text-rose-600 dark:text-rose-400">{error.message}</p>
      )}

      {/* Incremental Pagination */}
      {items.length > 0 && !dateRangeInvalid && (
        <div className="pt-1 flex flex-col gap-2">
          <div className="text-xs text-center font-mono-num text-slate-500 dark:text-slate-400">
            Showing {items.length.toLocaleString()} of {total.toLocaleString()}
          </div>
          {hasMore && (
            <button
              type="button"
              onClick={onLoadMore}
              disabled={loadingMore}
              className="w-full min-h-[44px] px-4 rounded-xl border border-slate-200 dark:border-slate-800 bg-[#f4f5f8] dark:bg-[#0b0e14] text-sm font-bold text-slate-800 dark:text-slate-100 inline-flex items-center justify-center gap-2 disabled:opacity-60 active:scale-[0.98] transition-transform whitespace-nowrap"
            >
              {loadingMore && <Loader2 className="w-4 h-4 animate-spin text-[#ff5a1f]" />}
              <span>{loadingMore ? 'Loading more…' : 'Load more games'}</span>
            </button>
          )}
        </div>
      )}
    </section>
  );
};
