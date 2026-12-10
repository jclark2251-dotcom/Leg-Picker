import React from 'react';
import { Loader2 } from 'lucide-react';
import { TeamInfo } from '../types';
import { MatchupLabel, TeamLogo } from '../components/TeamLogo';

interface OutPlayersScreenProps {
  gameName: string;
  teams: TeamInfo[];
  outSet: Set<string>;
  rostersLoading: boolean;
  minWo: number;
  minMin: number;
  analyzing: boolean;
  analyzeProgress: string;
  isDark: boolean;
  onToggleOut: (playerId: string) => void;
  onSetMinWo: (n: number) => void;
  onSetMinMin: (n: number) => void;
  onAnalyse: () => void;
}

export const OutPlayersScreen: React.FC<OutPlayersScreenProps> = ({
  gameName,
  teams,
  outSet,
  rostersLoading,
  minWo,
  minMin,
  analyzing,
  analyzeProgress,
  isDark,
  onToggleOut,
  onSetMinWo,
  onSetMinMin,
  onAnalyse,
}) => {
  return (
    <div className="space-y-4">
      <div className="rounded-2xl bg-white dark:bg-[#141922] border border-slate-200 dark:border-slate-800 p-4">
        <div className="font-bold text-lg text-slate-900 dark:text-white">
          <MatchupLabel name={gameName} size={22} isDark={isDark} />
        </div>
        <p className="text-xs text-slate-500 dark:text-slate-400 mt-1.5 leading-relaxed">
          Players ESPN lists as Out are pre-selected in red. Dashed ones are questionable or day-to-day: tap to treat
          them as out. Recheck closer to tip-off.
        </p>
      </div>

      {rostersLoading ? (
        <div className="rounded-2xl bg-white dark:bg-[#141922] border border-slate-200 dark:border-slate-800 p-4 text-sm text-slate-500 dark:text-slate-400 flex items-center gap-2">
          <Loader2 className="w-4 h-4 animate-spin text-[#ff5a1f]" />
          <span>Loading rosters…</span>
        </div>
      ) : (
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
          {teams.map((tm) => (
            <div
              key={tm.id}
              className="rounded-2xl bg-white dark:bg-[#141922] border border-slate-200 dark:border-slate-800 p-4"
            >
              <div className="flex items-center gap-2 mb-3">
                <TeamLogo abbr={tm.abbr} size={22} isDark={isDark} />
                <h2 className="text-xs font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400">
                  {tm.abbr}
                </h2>
              </div>
              <div className="flex flex-wrap gap-2">
                {tm.players.map((p) => {
                  const isOut = outSet.has(p.id);
                  const isMaybe = Boolean(p.st) && !isOut;
                  const showStatus = p.st && !/out/i.test(p.st);
                  return (
                    <button
                      key={p.id}
                      onClick={() => onToggleOut(p.id)}
                      className={`min-h-[40px] px-3.5 py-2 rounded-full text-sm font-medium border transition-all active:scale-95 ${
                        isOut
                          ? 'bg-rose-600 border-rose-600 text-white line-through'
                          : isMaybe
                            ? 'bg-white dark:bg-[#141922] border-dashed border-amber-500 text-slate-900 dark:text-slate-100'
                            : 'bg-[#f4f5f8] dark:bg-[#0b0e14] border-slate-200 dark:border-slate-700 text-slate-900 dark:text-slate-100'
                      }`}
                    >
                      {p.name}
                      {showStatus ? ` · ${p.st}` : ''}
                    </button>
                  );
                })}
              </div>
            </div>
          ))}
        </div>
      )}

      <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
        <div>
          <h2 className="text-xs font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400 px-1 mb-2">
            Flag when fewer games with those players out
          </h2>
          <div className="grid grid-cols-4 bg-[#e5e7eb] dark:bg-slate-800 rounded-xl p-1 gap-1">
            {[2, 3, 4, 5].map((n) => (
              <button
                key={n}
                onClick={() => onSetMinWo(n)}
                className={`min-h-[40px] rounded-lg text-sm font-semibold transition-colors ${
                  n === minWo
                    ? 'bg-white dark:bg-[#141922] text-slate-900 dark:text-white shadow-xs'
                    : 'text-slate-600 dark:text-slate-400'
                }`}
              >
                {n}
              </button>
            ))}
          </div>
        </div>

        <div>
          <h2 className="text-xs font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400 px-1 mb-2">
            Minimum minutes per game
          </h2>
          <div className="grid grid-cols-4 bg-[#e5e7eb] dark:bg-slate-800 rounded-xl p-1 gap-1">
            {[0, 10, 15, 20].map((n) => (
              <button
                key={n}
                onClick={() => onSetMinMin(n)}
                className={`min-h-[40px] rounded-lg text-sm font-semibold transition-colors ${
                  n === minMin
                    ? 'bg-white dark:bg-[#141922] text-slate-900 dark:text-white shadow-xs'
                    : 'text-slate-600 dark:text-slate-400'
                }`}
              >
                {n || 'Any'}
              </button>
            ))}
          </div>
        </div>
      </div>

      <button
        onClick={onAnalyse}
        disabled={rostersLoading || analyzing}
        className="w-full min-h-[50px] rounded-2xl bg-linear-to-br from-[#ff5a1f] to-[#ff8a3d] text-white font-bold text-base shadow-lg shadow-[#ff5a1f]/25 active:scale-[0.98] transition-transform disabled:opacity-60"
      >
        {analyzing ? 'Analysing…' : 'Find legs'}
      </button>

      {analyzeProgress && (
        <div className="flex items-center justify-center gap-2 text-xs text-slate-500 dark:text-slate-400">
          {analyzing && <Loader2 className="w-3.5 h-3.5 animate-spin text-[#ff5a1f]" />}
          <span>{analyzeProgress}</span>
        </div>
      )}
    </div>
  );
};
