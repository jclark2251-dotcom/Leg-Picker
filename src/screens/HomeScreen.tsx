import React, { useEffect, useMemo, useState } from 'react';
import { ChevronRight, Flame, Loader2, ScanFace, X } from 'lucide-react';
import type { User } from 'firebase/auth';
import {
  GameEvent,
  HotPlayer,
  HotScanData,
  RANGES,
  SavedBet,
  STAT_KEYS,
  StatKey,
  TeamInfo,
} from '../types';
import { addDays, auDay, fmtAuDateTime, weekStart } from '../lib/dates';
import {
  getBalancePoints,
  getMoneySummary,
  getWeekData,
  plOf,
  sgmFactor,
} from '../lib/analytics';
import { getStakePct, getStartingBankroll } from '../lib/storage';
import { BalanceChart } from '../components/BalanceChart';
import { MatchupLabel, TeamLogo } from '../components/TeamLogo';
import { PlayerPhoto } from '../components/PlayerPhoto';

interface HomeScreenProps {
  user: User | null;
  authReady: boolean;
  bets: SavedBet[];
  todayGames: GameEvent[] | null;
  todayGamesLoading: boolean;
  hotData: HotScanData | null;
  hotScanning: boolean;
  hotScanMsg: string;
  hotN: number;
  photosOn: boolean;
  isDark: boolean;
  biometricAvailable: boolean;
  biometricLabel: string;
  biometricEnabled: boolean;
  biometricBusy: boolean;
  onEnableBiometric: () => void;
  onOpenAuth: () => void;
  onSetHotN: (n: number) => void;
  onScanHot: () => void;
  onPickGame: (teams: TeamInfo[], shortName: string, eid: string, date: string) => void;
  onGoToBets: () => void;
  onOpenBankrollSetup: () => void;
  onMondayReviewReady: (weekStartStr: string, body: string) => void;
}

export const HomeScreen: React.FC<HomeScreenProps> = ({
  user,
  authReady,
  bets,
  todayGames,
  todayGamesLoading,
  hotData,
  hotScanning,
  hotScanMsg,
  hotN,
  photosOn,
  isDark,
  biometricAvailable,
  biometricLabel,
  biometricEnabled,
  biometricBusy,
  onEnableBiometric,
  onOpenAuth: _onOpenAuth,
  onSetHotN,
  onScanHot,
  onPickGame,
  onGoToBets,
  onOpenBankrollSetup,
  onMondayReviewReady,
}) => {
  const [hotStat, setHotStat] = useState<StatKey>('PTS');
  const [wkSel, setWkSel] = useState<1 | 0>(1);
  const [wkOpen, setWkOpen] = useState<boolean | null>(null);
  const [bioDismissed, setBioDismissed] = useState<boolean>(() => {
    try {
      return localStorage.getItem('lp_bio_prompt_dismissed') === '1';
    } catch {
      return false;
    }
  });

  const today = auDay(new Date());
  const ws = weekStart(today);
  const isMonday = new Date(`${today}T12:00:00Z`).getUTCDay() === 1;
  const effectiveWkOpen = wkOpen === null ? isMonday : wkOpen;

  useEffect(() => {
    if (isMonday) {
      const lastW = getWeekData(addDays(ws, -7), bets);
      if (lastW.bets.length) {
        const plStr = `${lastW.pl < 0 ? '-' : ''}$${Math.abs(lastW.pl).toFixed(2)}`;
        onMondayReviewReady(ws, `Last week: ${plStr} from ${lastW.st.length} settled bets.`);
      }
    }
  }, [isMonday, ws, bets, onMondayReviewReady]);

  const { won, lost, voided, settled, staked, pl, roi, pend } = useMemo(() => {
    const w = bets.filter((x) => x.status === 'won');
    const l = bets.filter((x) => x.status === 'lost');
    const v = bets.filter((x) => x.status === 'void');
    const st = [...w, ...l];
    const stk = st.reduce((a, x) => a + x.stake, 0);
    const p = st.reduce((a, x) => a + plOf(x), 0);
    return {
      won: w.length,
      lost: l.length,
      voided: v.length,
      settled: st.length,
      staked: stk,
      pl: p,
      roi: stk ? (p / stk) * 100 : 0,
      pend: bets.filter((x) => x.status === 'pending').length,
    };
  }, [bets]);

  const bankroll = getStartingBankroll();
  const money = useMemo(() => getMoneySummary(bets), [bets]);
  const balancePts = useMemo(() => getBalancePoints(bets), [bets]);

  const weekSummary = useMemo(
    () => getWeekData(wkSel === 1 ? addDays(ws, -7) : ws, bets),
    [wkSel, ws, bets]
  );
  const wkLost = useMemo(() => weekSummary.st.filter((x) => x.status === 'lost').length, [weekSummary.st]);
  const wkVoid = useMemo(() => weekSummary.st.filter((x) => x.status === 'void').length, [weekSummary.st]);

  const hotRows = useMemo(() => {
    if (!hotData) return [];
    const rows: Array<{ p: HotPlayer; t: number; k: number; avg: number; low: number }> = [];
    const [lo, hi] = RANGES[hotStat];
    hotData.players.forEach((p) => {
      const v = p.v[hotStat];
      if (!v) return;
      for (let t = hi; t >= lo; t--) {
        let k = 0;
        while (k < v.length && v[k] >= t) k++;
        if (k >= hotN) {
          const seg = v.slice(0, k);
          rows.push({
            p,
            t,
            k,
            avg: seg.reduce((a, b) => a + b, 0) / k,
            low: Math.min(...seg),
          });
          break;
        }
      }
    });
    return rows.sort((a, b) => b.k - a.k || b.t - a.t || b.low - a.low).slice(0, 40);
  }, [hotData, hotStat, hotN]);

  const fmtMoney = (v: number) => `${v < 0 ? '-' : ''}$${Math.abs(v).toFixed(2)}`;
  const fmtDayLabel = (d: string) =>
    new Date(`${d}T12:00:00Z`).toLocaleDateString('en-AU', { timeZone: 'UTC', day: 'numeric', month: 'short' });

  const sgmF = useMemo(() => sgmFactor(bets), [bets]);

  const weekTips = useMemo(() => {
    const tips: string[] = [];
    const w = weekSummary;
    if (!w.bets.length) return tips;
    const best = w.gs[0];
    const worst = w.gs[w.gs.length - 1];
    if (worst && worst !== best && worst.e <= -0.1) tips.push(`Tighten or skip: ${worst.lab}.`);
    if (sgmF < 0.92)
      tips.push(
        `Sportsbet pays about ${Math.round(sgmF * 100)}% of the simple multiply, so aim for a higher simple price to land on $2.50.`
      );
    if (bankroll) {
      const mx = Math.max(...w.bets.map((x) => x.stake));
      const pc = (mx / bankroll) * 100;
      const targetPct = getStakePct();
      if (pc > targetPct * 1.5)
        tips.push(`Your biggest stake was ${pc.toFixed(1)}% of your starting bankroll, above your ${targetPct}% target.`);
    }
    const avgLegs = w.bets.reduce((a, x) => a + x.legs.length, 0) / w.bets.length;
    if (w.pl < 0 && avgLegs >= 4)
      tips.push(`Your multis averaged ${avgLegs.toFixed(1)} legs. Fewer legs gives each bet a better chance of landing.`);
    if (w.legs.length < 10)
      tips.push(`Only ${w.legs.length} settled legs, so treat this as a hint, not a rule.`);
    return tips;
  }, [weekSummary, sgmF, bankroll]);

  return (
    <div className="space-y-5">
      {authReady && user && biometricAvailable && !biometricEnabled && !bioDismissed && (
        <div className="rounded-2xl bg-white dark:bg-[#141922] border border-slate-200 dark:border-slate-800 px-4 py-3 flex items-center justify-between gap-2.5">
          <div className="min-w-0">
            <div className="text-sm font-bold text-slate-900 dark:text-white">
              Turn on {biometricLabel}
            </div>
            <div className="text-xs text-slate-500 dark:text-slate-400">
              Unlock Leg Picker with {biometricLabel} when you open the app.
            </div>
          </div>
          <div className="flex items-center gap-1.5 shrink-0">
            <button
              type="button"
              onClick={onEnableBiometric}
              disabled={biometricBusy}
              className="min-h-[40px] px-3.5 rounded-xl bg-linear-to-br from-[#ff5a1f] to-[#ff8a3d] text-white font-bold text-xs inline-flex items-center gap-1.5 whitespace-nowrap shadow-sm shadow-[#ff5a1f]/20 active:scale-95 transition-transform disabled:opacity-60"
            >
              {biometricBusy ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <ScanFace className="w-3.5 h-3.5" />}
              <span>Enable</span>
            </button>
            <button
              type="button"
              onClick={() => {
                setBioDismissed(true);
                try {
                  localStorage.setItem('lp_bio_prompt_dismissed', '1');
                } catch {
                  // ignore
                }
              }}
              aria-label="Dismiss Face ID prompt"
              className="min-w-[40px] min-h-[40px] rounded-xl text-slate-400 hover:text-slate-600 dark:hover:text-slate-200 flex items-center justify-center"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>
      )}

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4 items-stretch">
        {/* Summary & Bankroll Card */}
        <div className="rounded-2xl bg-white dark:bg-[#141922] border border-slate-200 dark:border-slate-800 p-4 flex flex-col justify-between">
          <div className="flex items-start justify-between gap-3">
            <div>
              <div className="text-xs font-medium text-slate-500 dark:text-slate-400">Profit / loss</div>
              <div
                className={`text-3xl sm:text-4xl font-extrabold tracking-tight font-mono-num leading-tight mt-0.5 ${
                  pl < 0 ? 'text-rose-600 dark:text-rose-400' : 'text-emerald-600 dark:text-emerald-400'
                }`}
              >
                {fmtMoney(pl)}
              </div>
              {staked > 0 && (
                <div className="text-xs text-slate-500 dark:text-slate-400 mt-1 font-mono-num">
                  ${staked.toFixed(2)} staked · {settled ? Math.round((100 * won) / settled) : 0}% strike
                </div>
              )}
            </div>
            <div className="text-right">
              <div className="text-sm font-bold text-slate-900 dark:text-white font-mono-num">
                ROI {roi.toFixed(1)}%
              </div>
              <div className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                {won} won · {lost} lost{voided ? ` · ${voided} void` : ''}
              </div>
              <button
                onClick={onGoToBets}
                className="mt-2 inline-flex items-center gap-1 min-h-[38px] px-3 py-1.5 rounded-xl border border-slate-200 dark:border-slate-700 bg-[#f4f5f8] dark:bg-[#0b0e14] text-xs font-semibold text-slate-800 dark:text-slate-200 hover:border-[#ff5a1f] transition-colors"
              >
                <span>{pend} pending</span>
                <ChevronRight className="w-3.5 h-3.5 text-slate-400" />
              </button>
            </div>
          </div>

          <div className="mt-3 pt-3 border-t border-slate-100 dark:border-slate-800/80 flex items-center justify-between gap-2 flex-wrap">
            {bankroll ? (
              <div className="text-sm text-slate-600 dark:text-slate-300 font-mono-num">
                Balance <strong className="text-slate-900 dark:text-white">${money.bal.toFixed(2)}</strong> · $
                {money.risk.toFixed(2)} at risk
              </div>
            ) : (
              <button
                onClick={onOpenBankrollSetup}
                className="min-h-[38px] px-3 py-1.5 rounded-xl border border-slate-200 dark:border-slate-700 text-xs font-semibold text-slate-700 dark:text-slate-300 hover:border-[#ff5a1f]"
              >
                Set your bankroll
              </button>
            )}
          </div>

          {balancePts.length > 2 && (
            <div className="mt-3">
              <BalanceChart pts={balancePts} w={300} h={44} mini />
            </div>
          )}
        </div>

        {/* Weekly Review Card */}
        <div className="rounded-2xl bg-white dark:bg-[#141922] border border-slate-200 dark:border-slate-800 p-4">
          <button
            onClick={() => setWkOpen(!effectiveWkOpen)}
            className="w-full flex items-center justify-between gap-2 text-left min-h-[32px]"
          >
            <div className="flex items-center gap-2">
              <span className="font-bold text-slate-900 dark:text-white">Weekly review</span>
              {isMonday && wkSel === 1 && (
                <span className="text-xs font-semibold text-emerald-600 dark:text-emerald-400">Ready</span>
              )}
            </div>
            <span className="text-xs text-slate-500 dark:text-slate-400 flex items-center gap-1">
              {effectiveWkOpen
                ? 'Hide'
                : `${wkSel ? 'Last week' : 'This week'} · ${
                    weekSummary.bets.length
                      ? `${fmtMoney(weekSummary.pl)} · ${weekSummary.won} won, ${wkLost} lost${wkVoid ? `, ${wkVoid} void` : ''}`
                      : 'No bets'
                  }`}
              <ChevronRight
                className={`w-4 h-4 transition-transform ${effectiveWkOpen ? 'rotate-90' : ''}`}
              />
            </span>
          </button>

          {effectiveWkOpen && (
            <div className="mt-3 pt-3 border-t border-slate-100 dark:border-slate-800">
              <div className="inline-flex bg-[#e5e7eb] dark:bg-slate-800 rounded-xl p-1 gap-1 mb-3">
                <button
                  onClick={() => setWkSel(1)}
                  className={`px-3 py-1.5 rounded-lg text-xs font-semibold transition-colors ${
                    wkSel === 1
                      ? 'bg-white dark:bg-[#141922] text-slate-900 dark:text-white shadow-xs'
                      : 'text-slate-600 dark:text-slate-400'
                  }`}
                >
                  Last week
                </button>
                <button
                  onClick={() => setWkSel(0)}
                  className={`px-3 py-1.5 rounded-lg text-xs font-semibold transition-colors ${
                    wkSel === 0
                      ? 'bg-white dark:bg-[#141922] text-slate-900 dark:text-white shadow-xs'
                      : 'text-slate-600 dark:text-slate-400'
                  }`}
                >
                  This week
                </button>
              </div>

              {!weekSummary.bets.length ? (
                <div className="text-sm text-slate-500 dark:text-slate-400">
                  No bets for {fmtDayLabel(weekSummary.ws)} to {fmtDayLabel(weekSummary.we)}.
                </div>
              ) : (
                <div className="space-y-2 text-sm">
                  <div className="text-xs text-slate-500 dark:text-slate-400">
                    {fmtDayLabel(weekSummary.ws)} to {fmtDayLabel(weekSummary.we)}
                  </div>
                  <div className="flex items-center justify-between">
                    <span
                      className={`text-2xl font-extrabold font-mono-num ${
                        weekSummary.pl >= 0 ? 'text-emerald-600 dark:text-emerald-400' : 'text-rose-600 dark:text-rose-400'
                      }`}
                    >
                      {fmtMoney(weekSummary.pl)}
                    </span>
                    <div className="text-right">
                      <div className="font-bold text-slate-900 dark:text-white font-mono-num">
                        ROI {(weekSummary.staked ? (weekSummary.pl / weekSummary.staked) * 100 : 0).toFixed(1)}%
                      </div>
                      <div className="text-xs text-slate-500 dark:text-slate-400">
                        {weekSummary.won} won · {wkLost} lost{wkVoid ? ` · ${wkVoid} void` : ''}
                        {weekSummary.pend ? ` · ${weekSummary.pend} pending` : ''}
                      </div>
                    </div>
                  </div>
                  {weekSummary.legs.length > 0 && (
                    <div className="text-slate-700 dark:text-slate-300">
                      Legs hit{' '}
                      <strong>
                        {weekSummary.legs.filter((l) => l.res).length} of {weekSummary.legs.length}
                      </strong>{' '}
                      ({Math.round((100 * weekSummary.legs.filter((l) => l.res).length) / weekSummary.legs.length)}%) vs{' '}
                      {Math.round(
                        (weekSummary.legs.reduce((a, l) => a + 1 / l.odds, 0) / weekSummary.legs.length) * 100
                      )}
                      % the odds implied.
                    </div>
                  )}
                  {weekSummary.gs[0] && weekSummary.gs[0].e > 0 && (
                    <div className="text-emerald-700 dark:text-emerald-400 text-xs">
                      Best: {weekSummary.gs[0].lab} hit {Math.round(weekSummary.gs[0].hit * 100)}% vs{' '}
                      {Math.round(weekSummary.gs[0].imp * 100)}% expected ({weekSummary.gs[0].n} legs)
                    </div>
                  )}
                  {weekSummary.gs[weekSummary.gs.length - 1] &&
                    weekSummary.gs[weekSummary.gs.length - 1] !== weekSummary.gs[0] &&
                    weekSummary.gs[weekSummary.gs.length - 1].e < 0 && (
                      <div className="text-amber-700 dark:text-amber-400 text-xs">
                        Weakest: {weekSummary.gs[weekSummary.gs.length - 1].lab} hit{' '}
                        {Math.round(weekSummary.gs[weekSummary.gs.length - 1].hit * 100)}% vs{' '}
                        {Math.round(weekSummary.gs[weekSummary.gs.length - 1].imp * 100)}% expected (
                        {weekSummary.gs[weekSummary.gs.length - 1].n} legs)
                      </div>
                    )}
                  <div className="pt-1">
                    <div className="text-xs font-bold text-slate-900 dark:text-white">What to change</div>
                    {weekTips.length ? (
                      <ul className="mt-1 space-y-1 text-xs text-slate-500 dark:text-slate-400 list-disc pl-4">
                        {weekTips.map((t, idx) => (
                          <li key={idx}>{t}</li>
                        ))}
                      </ul>
                    ) : (
                      <div className="text-xs text-slate-500 dark:text-slate-400 mt-1">
                        Nothing stands out. Keep doing what you are doing.
                      </div>
                    )}
                  </div>
                </div>
              )}
            </div>
          )}
        </div>
      </div>

      {/* Today's Games */}
      <section>
        <h2 className="text-xs font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400 px-1 mb-2">
          Today&apos;s games
        </h2>
        {todayGamesLoading ? (
          <div className="rounded-2xl bg-white dark:bg-[#141922] border border-slate-200 dark:border-slate-800 p-4 text-sm text-slate-500 dark:text-slate-400 flex items-center gap-2">
            <Loader2 className="w-4 h-4 animate-spin text-[#ff5a1f]" />
            <span>Loading today&apos;s games…</span>
          </div>
        ) : !todayGames || !todayGames.length ? (
          <div className="rounded-2xl bg-white dark:bg-[#141922] border border-slate-200 dark:border-slate-800 p-4 text-sm text-slate-500 dark:text-slate-400">
            No games start today in Australian time.
          </div>
        ) : (
          <div className="rounded-2xl bg-white dark:bg-[#141922] border border-slate-200 dark:border-slate-800 divide-y divide-slate-100 dark:divide-slate-800 overflow-hidden">
            {todayGames.map((e) => (
              <button
                key={e.id}
                onClick={() => onPickGame(e.teams, e.shortName, e.id, e.date)}
                className="w-full flex items-center justify-between px-4 py-3.5 min-h-[60px] text-left hover:bg-slate-50 dark:hover:bg-slate-800/40 active:bg-slate-100 dark:active:bg-slate-800 transition-colors"
              >
                <div>
                  <div className="font-bold text-base text-slate-900 dark:text-white">
                    <MatchupLabel name={e.shortName} size={20} isDark={isDark} />
                  </div>
                  <div className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                    {fmtAuDateTime(e.date)}
                    {e.completed ? ' · Final' : e.live ? ' · Live' : ''}
                  </div>
                </div>
                <ChevronRight className="w-5 h-5 text-slate-400 shrink-0" />
              </button>
            ))}
          </div>
        )}
      </section>

      {/* Hot Streaks */}
      <section>
        <div className="flex items-center justify-between px-1 mb-2">
          <h2 className="text-xs font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400">
            Hot streaks
          </h2>
          <div className="flex items-center gap-3">
            {hotData && (
              <span className="text-xs text-slate-500 dark:text-slate-400">
                Updated {new Date(hotData.ts).toLocaleTimeString('en-AU', { hour: 'numeric', minute: '2-digit' })}
              </span>
            )}
            <button
              onClick={onScanHot}
              disabled={hotScanning}
              className="min-h-[36px] px-3 py-1.5 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-[#141922] text-xs font-semibold text-slate-800 dark:text-slate-200 hover:border-[#ff5a1f] disabled:opacity-60 transition-colors whitespace-nowrap"
            >
              {hotData ? 'Rescan' : "Scan today's games"}
            </button>
          </div>
        </div>

        {hotScanMsg && (
          <div className="mb-2 px-1 text-xs text-slate-500 dark:text-slate-400 flex items-center gap-2">
            {hotScanning && <Loader2 className="w-3.5 h-3.5 animate-spin text-[#ff5a1f]" />}
            <span>{hotScanMsg}</span>
          </div>
        )}

        {!hotData ? (
          <div className="rounded-2xl bg-white dark:bg-[#141922] border border-slate-200 dark:border-slate-800 p-4 text-sm text-slate-500 dark:text-slate-400">
            Scan to find players who have cleared a line game after game, across every game today. It checks each
            player, so it can take a minute or so.
          </div>
        ) : (
          <div className="space-y-2.5">
            <div className="text-xs text-slate-500 dark:text-slate-400 px-1">Games in a row</div>
            <div className="grid grid-cols-4 bg-[#e5e7eb] dark:bg-slate-800 rounded-xl p-1 gap-1">
              {[5, 7, 10, 15].map((n) => (
                <button
                  key={n}
                  onClick={() => onSetHotN(n)}
                  className={`min-h-[38px] rounded-lg text-sm font-semibold transition-colors ${
                    n === hotN
                      ? 'bg-white dark:bg-[#141922] text-slate-900 dark:text-white shadow-xs'
                      : 'text-slate-600 dark:text-slate-400'
                  }`}
                >
                  {n}+
                </button>
              ))}
            </div>

            <div className="flex gap-2 overflow-x-auto no-scrollbar py-0.5">
              {STAT_KEYS.map((s) => (
                <button
                  key={s}
                  onClick={() => setHotStat(s)}
                  className={`min-h-[38px] px-4 rounded-xl border text-sm font-semibold transition-colors whitespace-nowrap shrink-0 ${
                    s === hotStat
                      ? 'bg-[#ff5a1f] border-[#ff5a1f] text-white'
                      : 'bg-white dark:bg-[#141922] border-slate-200 dark:border-slate-800 text-slate-800 dark:text-slate-200'
                  }`}
                >
                  {s}
                </button>
              ))}
            </div>

            {!hotRows.length ? (
              <div className="rounded-2xl bg-white dark:bg-[#141922] border border-slate-200 dark:border-slate-800 p-4 text-sm text-slate-500 dark:text-slate-400">
                Nobody has cleared a {hotStat} line {hotN} games running. Try a shorter streak.
              </div>
            ) : (
              <div className="rounded-2xl bg-white dark:bg-[#141922] border border-slate-200 dark:border-slate-800 divide-y divide-slate-100 dark:divide-slate-800 overflow-hidden">
                {hotRows.map((r) => (
                  <button
                    key={`${r.p.pid}-${hotStat}`}
                    onClick={() => {
                      const g = hotData.games[r.p.gi];
                      if (g) onPickGame(g.t, g.name, g.eid, g.start);
                    }}
                    className="w-full flex items-center justify-between gap-3 px-4 py-3 min-h-[60px] text-left hover:bg-slate-50 dark:hover:bg-slate-800/40 transition-colors"
                  >
                    <div className="min-w-0">
                      <div className="flex items-center gap-2 flex-wrap">
                        <PlayerPhoto pid={r.p.pid} name={r.p.name} size={28} enabled={photosOn} />
                        <span className="font-bold text-sm text-slate-900 dark:text-white truncate">{r.p.name}</span>
                        <span className="inline-flex items-center gap-1 text-xs font-semibold text-slate-500 dark:text-slate-400">
                          <TeamLogo abbr={r.p.team} size={14} isDark={isDark} />
                          {r.p.team}
                        </span>
                      </div>
                      <div className="text-xs text-slate-500 dark:text-slate-400 mt-1 font-mono-num">
                        {hotStat} {r.t}+ · avg {r.avg.toFixed(1)} · low {r.low} · vs {r.p.opp}
                      </div>
                    </div>
                    <span className="inline-flex items-center gap-1 text-xs font-bold text-emerald-700 dark:text-emerald-400 bg-emerald-500/12 px-2.5 py-1 rounded-lg whitespace-nowrap shrink-0">
                      <Flame className="w-3.5 h-3.5" />
                      {r.k >= 20 ? '20+' : r.k} in a row
                    </span>
                  </button>
                ))}
              </div>
            )}

            <p className="text-xs text-slate-500 dark:text-slate-400 px-1">
              Streaks count games played this season (up to 20) and show the highest line each player has cleared in a
              row. Players ESPN lists as out are left out. Tap a player to open his game.
            </p>
          </div>
        )}
      </section>
    </div>
  );
};
