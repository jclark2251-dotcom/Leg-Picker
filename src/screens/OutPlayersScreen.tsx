import React from 'react';
import { Loader2 } from 'lucide-react';
import { TeamInfo } from '../types';
import { MatchupLabel, TeamLogo } from '../components/TeamLogo';
import { PlayerPhoto } from '../components/PlayerPhoto';

interface OutPlayersScreenProps {
  gameName: string;
  teams: TeamInfo[];
  outSet: Set<string>;
  rostersLoading: boolean;
  rostersRefreshing?: boolean;
  minWo: number;
  minMin: number;
  analyzing: boolean;
  analyzeProgress: string;
  isDark: boolean;
  photosOn: boolean;
  onToggleOut: (playerId: string) => void;
  onSetMinWo: (n: number) => void;
  onSetMinMin: (n: number) => void;
  onAnalyse: () => void;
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

export const OutPlayersScreen: React.FC<OutPlayersScreenProps> = ({
  gameName,
  teams,
  outSet,
  rostersLoading,
  rostersRefreshing = false,
  minWo,
  minMin,
  analyzing,
  analyzeProgress,
  isDark,
  photosOn,
  onToggleOut,
  onSetMinWo,
  onSetMinMin,
  onAnalyse,
}) => {
  return (
    <div className="space-y-4">
      <div className="rounded-2xl bg-white dark:bg-[#141922] border border-slate-200 dark:border-slate-800 p-4">
        <div className="flex items-center justify-between gap-2">
          <div className="font-bold text-lg text-slate-900 dark:text-white">
            <MatchupLabel name={gameName} size={22} isDark={isDark} />
          </div>
          {rostersRefreshing && !rostersLoading && (
            <span className="inline-flex items-center gap-1.5 text-xs font-medium text-slate-500 dark:text-slate-400">
              <Loader2 className="w-3.5 h-3.5 animate-spin text-[#ff5a1f]" />
              <span>Updating injuries…</span>
            </span>
          )}
        </div>
        <p className="text-xs text-slate-500 dark:text-slate-400 mt-1.5 leading-relaxed">
          Players ESPN lists as Out are pre-selected in red. Dashed ones are questionable or day-to-day: tap to treat
          them as out. Recheck closer to tip-off.
        </p>
      </div>

      {rostersLoading && teams.every((t) => !t.players.length) ? (
        <div className="rounded-2xl bg-white dark:bg-[#141922] border border-slate-200 dark:border-slate-800 p-4 text-sm text-slate-500 dark:text-slate-400 flex items-center gap-2">
          <Loader2 className="w-4 h-4 animate-spin text-[#ff5a1f]" />
          <span>Loading rosters…</span>
        </div>
      ) : (
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
          {teams.map((tm) => {
            const teamOutCount = tm.players.reduce((n, p) => (outSet.has(p.id) ? n + 1 : n), 0);
            return (
              <div
                key={tm.id}
                className="rounded-2xl bg-white dark:bg-[#141922] border border-slate-200 dark:border-slate-800 p-3.5 sm:p-4"
              >
                <div className="flex items-center justify-between gap-2 mb-3 px-0.5">
                  <div className="flex items-center gap-2">
                    <TeamLogo abbr={tm.abbr} size={22} isDark={isDark} />
                    <h2 className="text-xs font-bold uppercase tracking-wider text-slate-600 dark:text-slate-300">
                      {tm.abbr}
                    </h2>
                  </div>
                  <span className="text-[11px] font-medium tabular-nums text-slate-400 dark:text-slate-500">
                    {teamOutCount > 0 ? `${teamOutCount} out · ${tm.players.length}` : `${tm.players.length} players`}
                  </span>
                </div>

                <div className="grid grid-cols-3 sm:grid-cols-4 lg:grid-cols-3 xl:grid-cols-4 gap-2">
                  {tm.players.map((p) => {
                    const isOut = outSet.has(p.id);
                    const isMaybe = Boolean(p.st) && !isOut;
                    const showStatus = p.st && !/out|susp/i.test(p.st);

                    return (
                      <button
                        key={p.id}
                        type="button"
                        onClick={() => onToggleOut(p.id)}
                        aria-pressed={isOut}
                        className={`flex flex-col items-center justify-start text-center p-2.5 rounded-2xl border min-h-[112px] transition-all active:scale-[0.97] select-none ${
                          isOut
                            ? 'bg-rose-50 dark:bg-rose-950/45 border-rose-500 text-rose-950 dark:text-rose-100'
                            : isMaybe
                              ? 'bg-amber-50/40 dark:bg-amber-950/15 border-dashed border-amber-500 text-slate-900 dark:text-slate-100 hover:border-amber-400'
                              : 'bg-[#f4f5f8] dark:bg-[#0b0e14] border-slate-200 dark:border-slate-800 text-slate-900 dark:text-slate-100 hover:border-slate-300 dark:hover:border-slate-700'
                        }`}
                      >
                        <div
                          className={`relative mb-1.5 rounded-full transition-opacity ${
                            isOut
                              ? 'ring-2 ring-rose-500/75 opacity-60 grayscale-[35%]'
                              : isMaybe
                                ? 'ring-2 ring-amber-500/70'
                                : 'ring-1 ring-slate-200/80 dark:ring-slate-700/80'
                          }`}
                        >
                          {photosOn ? (
                            <PlayerPhoto pid={p.id} name={p.name} size={48} enabled={true} />
                          ) : (
                            <span
                              className="inline-flex items-center justify-center rounded-full bg-slate-200 dark:bg-slate-800 text-xs font-bold text-slate-600 dark:text-slate-300 w-12 h-12"
                              aria-hidden="true"
                            >
                              {getInitials(p.name)}
                            </span>
                          )}
                        </div>

                        <span
                          className={`text-xs font-semibold leading-tight line-clamp-2 w-full ${
                            isOut ? 'line-through opacity-85' : ''
                          }`}
                        >
                          {p.name}
                        </span>

                        {isOut ? (
                          <span className="mt-0.5 text-[10px] font-bold uppercase tracking-wider text-rose-600 dark:text-rose-400">
                            {/susp/i.test(p.st) ? 'Suspended' : 'Out'}
                          </span>
                        ) : showStatus ? (
                          <span className="mt-0.5 text-[10px] font-semibold text-amber-600 dark:text-amber-400 line-clamp-1">
                            {p.st}
                          </span>
                        ) : null}
                      </button>
                    );
                  })}
                </div>
              </div>
            );
          })}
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
