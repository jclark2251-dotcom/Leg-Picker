import React from 'react';
import {
  AlertCircle,
  ChevronRight,
  Loader2,
  RefreshCw,
  Search,
  X,
} from 'lucide-react';
import type { HistoryPlayerListItem, HistoryPlayerSort } from '../types';
import type { HistoryApiError } from '../lib/historyApi';
import { PlayerPhoto } from './PlayerPhoto';
import { TeamLogo } from './TeamLogo';

interface StatsLabPlayerExplorerProps {
  items: HistoryPlayerListItem[];
  total: number;
  hasMore: boolean;
  loading: boolean;
  loadingMore: boolean;
  error: HistoryApiError | null;
  searchInput: string;
  appliedQuery: string;
  sort: HistoryPlayerSort;
  isDark: boolean;
  photosOn: boolean;
  onSearchInputChange: (val: string) => void;
  onClearSearch: () => void;
  onSortChange: (sort: HistoryPlayerSort) => void;
  onLoadMore: () => void;
  onRetry: () => void;
  onSelectPlayer: (playerId: string) => void;
}

const SORT_OPTIONS: Array<{ key: HistoryPlayerSort; label: string }> = [
  { key: 'recent', label: 'Recent' },
  { key: 'games', label: 'Most games' },
  { key: 'name', label: 'Name' },
];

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

export const StatsLabPlayerExplorer: React.FC<StatsLabPlayerExplorerProps> = ({
  items,
  total,
  hasMore,
  loading,
  loadingMore,
  error,
  searchInput,
  appliedQuery,
  sort,
  isDark,
  photosOn,
  onSearchInputChange,
  onClearSearch,
  onSortChange,
  onLoadMore,
  onRetry,
  onSelectPlayer,
}) => {
  return (
    <section
      id="stats-lab-players"
      className="rounded-2xl bg-white dark:bg-[#141922] border border-slate-200 dark:border-slate-800 p-4 space-y-3"
    >
      <div className="flex items-baseline justify-between gap-2">
        <div>
          <h3 className="text-sm font-bold text-slate-900 dark:text-white">Players</h3>
          <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
            Collected historical player archive
          </p>
        </div>
        <span className="text-xs font-mono-num text-slate-500 dark:text-slate-400 whitespace-nowrap shrink-0">
          {loading && items.length === 0
            ? 'Loading…'
            : `${total.toLocaleString()} ${total === 1 ? 'player' : 'players'}`}
        </span>
      </div>

      {/* Search Bar */}
      <div className="relative flex items-center">
        <Search
          className="w-4 h-4 text-slate-400 dark:text-slate-500 absolute left-3.5 pointer-events-none"
          aria-hidden="true"
        />
        <input
          type="search"
          value={searchInput}
          onChange={(e) => onSearchInputChange(e.target.value)}
          placeholder="Search player name…"
          aria-label="Search historical players by name"
          maxLength={64}
          className="w-full min-h-[44px] pl-10 pr-11 rounded-xl border border-slate-200 dark:border-slate-800 bg-[#f4f5f8] dark:bg-[#0b0e14] text-sm text-slate-900 dark:text-white placeholder:text-slate-400 dark:placeholder:text-slate-500 focus:outline-none focus:ring-2 focus:ring-[#ff5a1f]/40 focus:border-[#ff5a1f]"
        />
        {searchInput && (
          <button
            type="button"
            onClick={onClearSearch}
            aria-label="Clear player search"
            className="absolute right-0.5 min-w-[44px] min-h-[44px] flex items-center justify-center text-slate-500 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white"
          >
            <X className="w-4 h-4" />
          </button>
        )}
      </div>

      {/* Sort Segmented Control */}
      <div
        className="grid grid-cols-3 gap-1 p-1 rounded-xl bg-[#f4f5f8] dark:bg-[#0b0e14]"
        role="group"
        aria-label="Sort players"
      >
        {SORT_OPTIONS.map((opt) => {
          const active = sort === opt.key;
          return (
            <button
              key={opt.key}
              type="button"
              onClick={() => onSortChange(opt.key)}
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

      {/* Loading State */}
      {loading && items.length === 0 && (
        <div
          className="py-8 flex items-center justify-center gap-2 text-sm text-slate-500 dark:text-slate-400"
          role="status"
          aria-live="polite"
        >
          <Loader2 className="w-4 h-4 animate-spin text-[#ff5a1f]" />
          <span>Loading players…</span>
        </div>
      )}

      {/* Error State */}
      {error && items.length === 0 && !loading && (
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
      {!loading && !error && items.length === 0 && (
        <p className="py-6 text-center text-sm text-slate-500 dark:text-slate-400">
          {appliedQuery
            ? `No historical players matched "${appliedQuery}".`
            : 'No player records have been collected yet.'}
        </p>
      )}

      {/* Player List */}
      {items.length > 0 && (
        <div className="divide-y divide-slate-100 dark:divide-slate-800 -mx-4 px-4">
          {items.map((player) => {
            const teamDisplay = player.teamAbbr || player.teamName || null;
            return (
              <button
                key={player.playerId}
                type="button"
                onClick={() => onSelectPlayer(player.playerId)}
                className="w-full min-h-[64px] py-3 flex items-center justify-between gap-3 text-left hover:bg-slate-50/80 dark:hover:bg-slate-800/30 active:scale-[0.99] transition-all"
              >
                <div className="flex items-center gap-3 min-w-0">
                  {photosOn ? (
                    <PlayerPhoto
                      key={player.playerId}
                      pid={player.playerId}
                      name={player.fullName}
                      size={40}
                      enabled={true}
                    />
                  ) : (
                    <span
                      className="w-10 h-10 rounded-full bg-slate-100 dark:bg-slate-800 text-xs font-bold text-slate-700 dark:text-slate-300 inline-flex items-center justify-center shrink-0"
                      aria-hidden="true"
                    >
                      {getInitials(player.fullName)}
                    </span>
                  )}

                  <div className="min-w-0">
                    <div className="text-sm font-bold text-slate-900 dark:text-white truncate">
                      {player.fullName}
                    </div>
                    <div className="text-xs text-slate-500 dark:text-slate-400 mt-0.5 flex items-center gap-1.5 flex-wrap">
                      {teamDisplay && (
                        <span className="inline-flex items-center gap-1 font-semibold text-slate-700 dark:text-slate-300">
                          {player.teamAbbr && (
                            <TeamLogo abbr={player.teamAbbr} size={14} isDark={isDark} />
                          )}
                          <span>{teamDisplay}</span>
                        </span>
                      )}
                      {teamDisplay && player.position && <span aria-hidden="true">·</span>}
                      {player.position && <span>{player.position}</span>}
                      {(teamDisplay || player.position) && player.mostRecentGameDate && (
                        <span aria-hidden="true">·</span>
                      )}
                      {player.mostRecentGameDate && (
                        <span className="font-mono-num">
                          Last {player.mostRecentGameDate}
                        </span>
                      )}
                    </div>
                  </div>
                </div>

                <div className="flex items-center gap-2 shrink-0">
                  <div className="text-right font-mono-num">
                    <div className="text-sm font-bold text-slate-900 dark:text-white">
                      {player.recordedGames.toLocaleString()}
                    </div>
                    <div className="text-[11px] text-slate-500 dark:text-slate-400">
                      {player.recordedGames === 1 ? 'game' : 'games'}
                    </div>
                  </div>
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

      {/* Load-more error inline if items already loaded */}
      {error && items.length > 0 && !loading && (
        <p className="text-xs text-rose-600 dark:text-rose-400">{error.message}</p>
      )}

      {/* Incremental Pagination */}
      {items.length > 0 && (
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
              <span>{loadingMore ? 'Loading more…' : 'Load more players'}</span>
            </button>
          )}
        </div>
      )}
    </section>
  );
};
