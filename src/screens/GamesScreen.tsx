import React from 'react';
import { ChevronLeft, ChevronRight, Loader2 } from 'lucide-react';
import { GameEvent, TeamInfo } from '../types';
import { fmtAuDateTime } from '../lib/dates';
import { MatchupLabel } from '../components/TeamLogo';

interface GamesScreenProps {
  dateStr: string;
  games: GameEvent[];
  loading: boolean;
  isDark: boolean;
  onChangeDate: (day: string) => void;
  onShiftDate: (offset: number) => void;
  onPickGame: (teams: TeamInfo[], shortName: string, eid: string, date: string) => void;
}

export const GamesScreen: React.FC<GamesScreenProps> = ({
  dateStr,
  games,
  loading,
  isDark,
  onChangeDate,
  onShiftDate,
  onPickGame,
}) => {
  return (
    <div className="space-y-4">
      <div className="flex items-center gap-2 max-w-md mx-auto">
        <button
          onClick={() => onShiftDate(-1)}
          className="min-w-[44px] min-h-[44px] rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#141922] flex items-center justify-center text-slate-800 dark:text-slate-200 active:scale-95 transition-transform"
          aria-label="Previous day"
        >
          <ChevronLeft className="w-5 h-5" />
        </button>
        <input
          type="date"
          value={dateStr}
          onChange={(e) => onChangeDate(e.target.value)}
          className="flex-1 h-11 rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#141922] px-3 text-center text-base font-medium text-slate-900 dark:text-white focus:outline-2 focus:outline-[#ff5a1f]"
        />
        <button
          onClick={() => onShiftDate(1)}
          className="min-w-[44px] min-h-[44px] rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#141922] flex items-center justify-center text-slate-800 dark:text-slate-200 active:scale-95 transition-transform"
          aria-label="Next day"
        >
          <ChevronRight className="w-5 h-5" />
        </button>
      </div>

      <p className="text-center text-xs text-slate-500 dark:text-slate-400">
        Australian date and time (AEST/AEDT). Tap a game.
      </p>

      {loading ? (
        <div className="rounded-2xl bg-white dark:bg-[#141922] border border-slate-200 dark:border-slate-800 p-4 text-sm text-slate-500 dark:text-slate-400 flex items-center gap-2">
          <Loader2 className="w-4 h-4 animate-spin text-[#ff5a1f]" />
          <span>Loading games…</span>
        </div>
      ) : !games.length ? (
        <div className="rounded-2xl bg-white dark:bg-[#141922] border border-slate-200 dark:border-slate-800 p-4 text-sm text-slate-500 dark:text-slate-400">
          No games start on this date in Australian time.
        </div>
      ) : (
        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-3">
          {games.map((e) => (
            <button
              key={e.id}
              onClick={() => onPickGame(e.teams, e.shortName, e.id, e.date)}
              className="w-full text-left rounded-2xl bg-white dark:bg-[#141922] border border-slate-200 dark:border-slate-800 p-4 hover:border-[#ff5a1f]/60 active:scale-[0.98] transition-all"
            >
              <div className="font-bold text-lg text-slate-900 dark:text-white tracking-tight">
                <MatchupLabel name={e.shortName} size={22} isDark={isDark} />
              </div>
              <div className="text-xs text-slate-500 dark:text-slate-400 mt-1.5">
                {fmtAuDateTime(e.date)}
                {e.completed ? ' · Final' : e.live ? ' · Live' : ''}
              </div>
            </button>
          ))}
        </div>
      )}
    </div>
  );
};
