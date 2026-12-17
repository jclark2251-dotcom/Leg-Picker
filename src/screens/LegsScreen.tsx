import React, { useEffect, useMemo, useRef, useState } from 'react';
import { ChevronRight, Flame, Loader2, Plus, RefreshCw, X } from 'lucide-react';
import {
  Bookmaker,
  CandidateLeg,
  GameContext,
  OddsQuotaInfo,
  SavedBet,
  STAT_KEYS,
  StatKey,
  TeamInfo,
} from '../types';
import {
  avgDivLineOf,
  buildPlayerStatHistory,
  compareLegsByPriceBandAndCushion,
  computeInsights,
  getCandidateFlags,
  oppDefRatio,
  PRICE_BAND_META,
  priceBandOf,
  PriceBandKey,
  streakOf,
} from '../lib/analytics';
import { TeamLogo } from '../components/TeamLogo';
import { PlayerPhoto } from '../components/PlayerPhoto';

interface LegsScreenProps {
  curGameId: string;
  cands: CandidateLeg[];
  pickedLegs: CandidateLeg[];
  stat: StatKey;
  hotOnly: boolean;
  hotN: number;
  minMin: number;
  diag: { n: number; short: number; mins: number };
  teams: TeamInfo[];
  ctx: GameContext | null;
  bets: SavedBet[];
  bookmakers: Bookmaker[] | null;
  selectedBkIndex: number;
  oddsMsg: string;
  oddsLoading: boolean;
  oddsQuota?: OddsQuotaInfo | null;
  oddsConfigured?: boolean;
  isAdmin?: boolean;
  injMsg: string;
  injLoading: boolean;
  newOutsCount: number;
  analyzing?: boolean;
  analyzeProgress?: string;
  photosOn: boolean;
  isDark: boolean;
  onSelectStat: (s: StatKey) => void;
  onToggleHotOnly: () => void;
  onSelectLine: (candIndex: number, line: number) => void;
  onUpdateOdds: (candIndex: number, odds: number | null) => void;
  onTogglePick: (candIndex: number) => void;
  onRemovePickedLeg: (leg: CandidateLeg) => void;
  onClearPickedLegs: () => void;
  onSwitchGame: () => void;
  onSelectBookmaker: (idx: number) => void;
  onGetOdds: () => void;
  onRecheckInjuries: () => void;
  onRerunWithoutNewOuts: () => void;
  onOpenHelp: () => void;
}

export const LegsScreen: React.FC<LegsScreenProps> = ({
  curGameId,
  cands,
  pickedLegs,
  stat,
  hotOnly,
  hotN,
  minMin,
  diag,
  teams,
  ctx,
  bets,
  bookmakers,
  selectedBkIndex,
  oddsMsg,
  oddsLoading,
  oddsQuota = null,
  oddsConfigured = false,
  isAdmin = false,
  injMsg,
  injLoading,
  newOutsCount,
  analyzing = false,
  analyzeProgress = '',
  photosOn,
  isDark,
  onSelectStat,
  onToggleHotOnly,
  onSelectLine,
  onUpdateOdds,
  onTogglePick,
  onRemovePickedLeg,
  onClearPickedLegs,
  onSwitchGame,
  onSelectBookmaker,
  onGetOdds,
  onRecheckInjuries,
  onRerunWithoutNewOuts,
  onOpenHelp,
}) => {
  const histMap = useMemo(() => buildPlayerStatHistory(bets), [bets]);
  const insights = useMemo(() => computeInsights(bets), [bets]);
  const lineRowRefs = useRef<Record<string, HTMLDivElement | null>>({});

  const [streakTab, setStreakTab] = useState<'streak7' | 'watch'>('streak7');

  const streak7Count = useMemo(
    () => cands.filter((c) => c.stat === stat && streakOf(c) >= 7).length,
    [cands, stat]
  );
  const watchCount = useMemo(
    () => cands.filter((c) => c.stat === stat && streakOf(c) >= 5 && streakOf(c) < 7).length,
    [cands, stat]
  );

  useEffect(() => {
    if (streakTab === 'streak7' && streak7Count === 0 && watchCount > 0) {
      setStreakTab('watch');
    } else if (streakTab === 'watch' && watchCount === 0 && streak7Count > 0) {
      setStreakTab('streak7');
    }
  }, [stat, streak7Count, watchCount, streakTab]);

  const visibleList = useMemo(
    () =>
      cands
        .map((c, idx) => ({ c, idx }))
        .filter(({ c }) => {
          if (c.stat !== stat) return false;
          const sk = streakOf(c);
          if (hotOnly && sk < hotN) return false;
          if (streakTab === 'streak7' && sk < 7) return false;
          if (streakTab === 'watch' && (sk < 5 || sk >= 7)) return false;
          return true;
        })
        .sort((a, b) => compareLegsByPriceBandAndCushion(a.c, b.c)),
    [cands, stat, hotOnly, hotN, streakTab]
  );

  const groupedByBand = useMemo(() => {
    const groups = new Map<PriceBandKey, Array<{ c: CandidateLeg; idx: number }>>();
    visibleList.forEach((item) => {
      const band = priceBandOf(item.c.odds);
      const list = groups.get(band);
      if (list) list.push(item);
      else groups.set(band, [item]);
    });
    return PRICE_BAND_META.map((meta) => ({
      meta,
      items: groups.get(meta.key) || [],
    })).filter((g) => g.items.length > 0);
  }, [visibleList]);

  useEffect(() => {
    Object.values(lineRowRefs.current).forEach((el) => {
      if (!el) return;
      const activeBtn = el.querySelector<HTMLButtonElement>('button[data-active="true"]');
      if (activeBtn) {
        el.scrollLeft = activeBtn.offsetLeft - el.clientWidth / 2 + activeBtn.offsetWidth / 2;
      }
    });
  }, [visibleList, stat]);

  const contextTags = useMemo(() => {
    const tags: Array<{ text: string; warn: boolean }> = [];
    if (!ctx) return tags;
    Object.keys(ctx.b2b).forEach((a) => tags.push({ text: `${a} on a back-to-back`, warn: true }));
    if (ctx.def) {
      const dt: Array<{ text: string; abs: number }> = [];
      Object.keys(ctx.def).forEach((a) =>
        STAT_KEYS.forEach((k) => {
          const d = ctx.def![a][k];
          const pc = Math.round((d.r - 1) * 100);
          if (Math.abs(pc) >= 8) {
            dt.push({ text: `${a} allow ${pc > 0 ? '+' : ''}${pc}% ${k}`, abs: Math.abs(pc) });
          }
        })
      );
      dt.sort((x, y) => y.abs - x.abs)
        .slice(0, 4)
        .forEach((x) => tags.push({ text: x.text, warn: false }));
    }
    if (ctx.spread != null) {
      tags.push({
        text: `${ctx.fav ? `${ctx.fav} ` : ''}spread ${ctx.spread}${ctx.spread >= 10 ? ' · blowout risk' : ''}`,
        warn: ctx.spread >= 10,
      });
    }
    return tags;
  }, [ctx]);

  return (
    <div className="space-y-3">
      {(analyzing || analyzeProgress) && (
        <div className="rounded-2xl bg-white dark:bg-[#141922] border border-[#ff5a1f]/40 px-4 py-2.5 text-xs font-medium text-slate-700 dark:text-slate-200 flex items-center gap-2">
          {analyzing && <Loader2 className="w-3.5 h-3.5 animate-spin text-[#ff5a1f] shrink-0" />}
          <span>{analyzeProgress || 'Loading player legs…'}</span>
        </div>
      )}
      {/* Odds & Injuries Toolbar */}
      <div className="rounded-2xl bg-white dark:bg-[#141922] border border-slate-200 dark:border-slate-800 p-3.5 space-y-2">
        <div className="flex items-center gap-2">
          <select
            value={bookmakers && bookmakers.length ? selectedBkIndex : 0}
            onChange={(e) => onSelectBookmaker(Number(e.target.value))}
            className="flex-1 min-w-0 h-10 rounded-xl border border-slate-200 dark:border-slate-700 bg-[#f4f5f8] dark:bg-[#0b0e14] px-2.5 text-sm font-medium text-slate-900 dark:text-white focus:outline-2 focus:outline-[#ff5a1f]"
            aria-label="Bookmaker"
          >
            {bookmakers && bookmakers.length ? (
              bookmakers.map((b, i) => (
                <option key={b.key} value={i}>
                  {b.title}
                </option>
              ))
            ) : (
              <option value={0}>Bookmaker</option>
            )}
          </select>

          <button
            onClick={onGetOdds}
            disabled={oddsLoading}
            className="min-h-[40px] px-3.5 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-[#141922] text-sm font-semibold text-slate-800 dark:text-slate-100 hover:border-[#ff5a1f] whitespace-nowrap disabled:opacity-60"
          >
            Get odds
          </button>

          <button
            onClick={onRecheckInjuries}
            disabled={injLoading}
            className="min-h-[40px] px-3 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-[#141922] text-sm font-semibold text-slate-800 dark:text-slate-100 hover:border-[#ff5a1f] whitespace-nowrap inline-flex items-center gap-1 disabled:opacity-60"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${injLoading ? 'animate-spin' : ''}`} />
            <span>Injuries</span>
          </button>
        </div>

        {(oddsLoading || oddsMsg) ? (
          <div className="text-xs text-slate-500 dark:text-slate-400 flex items-center gap-2">
            {oddsLoading && <Loader2 className="w-3.5 h-3.5 animate-spin text-[#ff5a1f]" />}
            <span>{oddsLoading ? 'Getting odds…' : oddsMsg}</span>
          </div>
        ) : (
          isAdmin && (oddsConfigured || oddsQuota?.remaining != null) && (
            <div className="text-[11px] text-slate-500 dark:text-slate-400 flex items-center justify-between gap-2 flex-wrap">
              <span>
                Only fetches active stat markets ({Math.max(1, new Set(cands.map((c) => c.stat)).size)} cr · 10m cache)
              </span>
              {oddsQuota?.remaining != null && (
                <span
                  className={`font-mono-num font-semibold ${
                    oddsQuota.remaining <= 50 ? 'text-amber-600 dark:text-amber-400' : ''
                  }`}
                >
                  {oddsQuota.monthlyLimit != null
                    ? `${oddsQuota.remaining}/${oddsQuota.monthlyLimit}`
                    : `${oddsQuota.remaining}`}{' '}
                  {oddsQuota.keyScope === 'personal' ? 'your credits left' : 'monthly credits left'}
                </span>
              )}
            </div>
          )
        )}

        {(injLoading || injMsg) && (
          <div className="text-xs text-slate-500 dark:text-slate-400 flex items-center gap-2">
            {injLoading && <Loader2 className="w-3.5 h-3.5 animate-spin text-[#ff5a1f]" />}
            <span>{injLoading ? 'Checking injuries…' : injMsg}</span>
          </div>
        )}

        {newOutsCount > 0 && (
          <button
            onClick={onRerunWithoutNewOuts}
            className="w-full min-h-[44px] rounded-xl bg-linear-to-br from-[#ff5a1f] to-[#ff8a3d] text-white font-bold text-sm"
          >
            Update legs without them
          </button>
        )}
      </div>

      {/* Game Context Collapsible */}
      {contextTags.length > 0 && (
        <details className="rounded-2xl bg-white dark:bg-[#141922] border border-slate-200 dark:border-slate-800 group">
          <summary className="list-none cursor-pointer px-4 py-3.5 font-semibold text-sm text-slate-900 dark:text-white flex items-center gap-1.5">
            <span>Game context</span>
            <span className="text-xs font-normal text-slate-500 dark:text-slate-400">
              · {contextTags.length} note{contextTags.length > 1 ? 's' : ''}
            </span>
            <ChevronRight className="w-4 h-4 ml-auto text-slate-400 transition-transform group-open:rotate-90" />
          </summary>
          <div className="px-4 pb-3.5 space-y-2">
            <div className="flex flex-wrap gap-2">
              {contextTags.map((t, i) => (
                <span
                  key={i}
                  className={`px-3 py-1.5 rounded-full text-xs font-medium border ${
                    t.warn
                      ? 'border-amber-500 text-amber-700 dark:text-amber-300 bg-amber-500/5'
                      : 'border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-300'
                  }`}
                >
                  {t.text}
                </span>
              ))}
            </div>
            {ctx?.def && (
              <p className="text-xs text-slate-500 dark:text-slate-400">
                Defence compares each team&apos;s recent games with a typical team.
              </p>
            )}
          </div>
        </details>
      )}

      {/* Cross-Game Picked Legs Basket */}
      {pickedLegs.length > 0 && (
        <div className="rounded-2xl bg-white dark:bg-[#141922] border-2 border-[#ff5a1f]/40 p-3.5 space-y-2.5">
          <div className="flex items-center justify-between gap-2 flex-wrap">
            <div>
              <div className="text-xs font-bold uppercase tracking-wider text-[#ff5a1f]">
                Your custom multi ({pickedLegs.length} {pickedLegs.length === 1 ? 'leg' : 'legs'})
              </div>
              <div className="text-[11px] text-slate-500 dark:text-slate-400">
                {new Set(pickedLegs.map((p) => p.eid || curGameId)).size > 1
                  ? `${new Set(pickedLegs.map((p) => p.eid || curGameId)).size} games combined`
                  : 'Switch games to add legs from other matchups'}
              </div>
            </div>
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                onClick={onSwitchGame}
                className="min-h-[32px] px-2.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-[#f4f5f8] dark:bg-[#0b0e14] text-xs font-semibold text-slate-800 dark:text-slate-200 inline-flex items-center gap-1 hover:border-[#ff5a1f]"
              >
                <Plus className="w-3.5 h-3.5 text-[#ff5a1f]" />
                <span>Add from another game</span>
              </button>
              <button
                type="button"
                onClick={onClearPickedLegs}
                className="min-h-[32px] px-2.5 rounded-lg border border-slate-200 dark:border-slate-700 text-xs font-semibold text-slate-500 dark:text-slate-400 hover:text-rose-600 dark:hover:text-rose-400"
              >
                Clear
              </button>
            </div>
          </div>

          <div className="flex flex-wrap gap-1.5">
            {pickedLegs.map((p) => (
              <div
                key={`${p.eid || ''}-${p.pid}-${p.stat}`}
                className="inline-flex items-center gap-1.5 pl-2.5 pr-1.5 py-1 rounded-xl bg-[#f4f5f8] dark:bg-[#0b0e14] border border-slate-200 dark:border-slate-700 text-xs"
              >
                <span className="font-semibold text-slate-900 dark:text-white">{p.name}</span>
                <span className="font-mono-num text-slate-600 dark:text-slate-300">
                  {p.stat} {p.sel}+
                </span>
                {p.game && (
                  <span className="text-[10px] font-semibold px-1.5 py-0.5 rounded bg-slate-200/80 dark:bg-slate-800 text-slate-600 dark:text-slate-300">
                    {p.game}
                  </span>
                )}
                <span className="font-mono-num font-bold text-[#ff5a1f]">
                  {(p.odds ?? 0) > 0 ? `$${p.odds!.toFixed(2)}` : p.offered === false ? 'not offered' : 'no odds'}
                </span>
                <button
                  type="button"
                  onClick={() => onRemovePickedLeg(p)}
                  aria-label={`Remove ${p.name} ${p.stat}`}
                  className="p-0.5 rounded-md text-slate-400 hover:text-rose-600 dark:hover:text-rose-400"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Stat Tabs + Hot Filter */}
      <div className="flex gap-2 overflow-x-auto no-scrollbar pb-1">
        {STAT_KEYS.map((s) => {
          const count = cands.filter((c) => c.stat === s).length;
          return (
            <button
              key={s}
              onClick={() => onSelectStat(s)}
              className={`min-h-[40px] px-4 rounded-full border text-sm font-semibold transition-colors whitespace-nowrap shrink-0 ${
                s === stat
                  ? 'bg-[#ff5a1f] border-[#ff5a1f] text-white'
                  : 'bg-white dark:bg-[#141922] border-slate-200 dark:border-slate-800 text-slate-800 dark:text-slate-200'
              }`}
            >
              {s} ({count})
            </button>
          );
        })}
        <button
          onClick={onToggleHotOnly}
          className={`min-h-[40px] px-4 rounded-full border text-sm font-semibold transition-colors whitespace-nowrap shrink-0 inline-flex items-center gap-1 ${
            hotOnly
              ? 'bg-[#ff5a1f] border-[#ff5a1f] text-white'
              : 'bg-white dark:bg-[#141922] border-slate-200 dark:border-slate-800 text-slate-800 dark:text-slate-200'
          }`}
        >
          <Flame className="w-3.5 h-3.5" />
          <span>{hotN}+</span>
        </button>
      </div>

      <div className="flex bg-[#e5e7eb] dark:bg-slate-800 rounded-xl p-1 gap-1">
        <button
          onClick={() => setStreakTab('streak7')}
          className={`flex-1 min-h-[38px] rounded-lg text-xs font-semibold transition-colors ${
            streakTab === 'streak7'
              ? 'bg-white dark:bg-[#141922] text-slate-900 dark:text-white shadow-xs'
              : 'text-slate-600 dark:text-slate-400'
          }`}
        >
          Streak 7+ ({streak7Count})
        </button>
        <button
          onClick={() => setStreakTab('watch')}
          className={`flex-1 min-h-[38px] rounded-lg text-xs font-semibold transition-colors ${
            streakTab === 'watch'
              ? 'bg-white dark:bg-[#141922] text-slate-900 dark:text-white shadow-xs'
              : 'text-slate-600 dark:text-slate-400'
          }`}
        >
          Watch only (5–6) ({watchCount})
        </button>
      </div>

      {streakTab === 'watch' && (
        <div className="rounded-xl bg-amber-500/10 border border-amber-500/30 px-3 py-2 text-xs text-amber-800 dark:text-amber-300">
          Streaks of 5–6 are kept in <strong>Watch only</strong> by default and still logged to shadow history.
        </div>
      )}

      <p className="text-xs text-slate-500 dark:text-slate-400 px-1">
        Each leg cleared its line in all of the last 5 games, with and without your out players, ranked within each price
        band by Avg/Line cushion.{' '}
        <button onClick={onOpenHelp} className="text-[#ff5a1f] font-semibold hover:underline">
          How this works
        </button>
      </p>

      {/* Legs Grid */}
      {!visibleList.length ? (
        <div className="rounded-2xl bg-white dark:bg-[#141922] border border-slate-200 dark:border-slate-800 p-4 text-sm text-slate-600 dark:text-slate-300 space-y-2">
          {analyzing ? (
            <div className="flex items-center gap-2 text-slate-500 dark:text-slate-400">
              <Loader2 className="w-4 h-4 animate-spin text-[#ff5a1f]" />
              <span>{analyzeProgress || 'Loading team logs and computing legs…'}</span>
            </div>
          ) : streakTab === 'streak7' && watchCount > 0 ? (
            <div className="space-y-2">
              <p className="font-semibold text-slate-900 dark:text-white">
                No 7+ game streaks for {stat} in this matchup.
              </p>
              <p className="text-xs text-slate-500 dark:text-slate-400">
                {watchCount} leg{watchCount > 1 ? 's are' : ' is'} currently on a 5–6 game streak in Watch only.
              </p>
              <button
                type="button"
                onClick={() => setStreakTab('watch')}
                className="px-3 py-1.5 rounded-lg bg-[#ff5a1f] text-white text-xs font-bold shadow-xs hover:bg-[#e04810]"
              >
                View {watchCount} leg{watchCount > 1 ? 's' : ''} in Watch only (5–6)
              </button>
            </div>
          ) : streakTab === 'watch' && streak7Count > 0 ? (
            <div className="space-y-2">
              <p className="font-semibold text-slate-900 dark:text-white">
                No legs in Watch only for {stat}.
              </p>
              <p className="text-xs text-slate-500 dark:text-slate-400">
                {streak7Count} leg{streak7Count > 1 ? 's have' : ' has'} a 7+ game streak.
              </p>
              <button
                type="button"
                onClick={() => setStreakTab('streak7')}
                className="px-3 py-1.5 rounded-lg bg-[#ff5a1f] text-white text-xs font-bold shadow-xs hover:bg-[#e04810]"
              >
                View {streak7Count} leg{streak7Count > 1 ? 's' : ''} in Streak 7+
              </button>
            </div>
          ) : cands.length ? (
            <p>
              {hotOnly
                ? 'No legs here are on a streak that long. Tap the streak button to show everything.'
                : 'Nothing in this tab. Try another tab.'}
            </p>
          ) : (
            <>
              <div className="font-bold text-slate-900 dark:text-white">No legs hit every game.</div>
              <p className="text-xs text-slate-500 dark:text-slate-400 leading-relaxed">
                {diag.n} players checked.
                {diag.short ? ` ${diag.short} skipped for having fewer than 5 games.` : ''}
                {diag.mins ? ` ${diag.mins} skipped for averaging under ${minMin} minutes.` : ''}
                <br />
                Ranges checked: PTS 10–25, AST 2–8, REB 2–8, 3PM 1–3, BLK 1–3, STL 1–3. Each game has to clear the line, both normally
                and with your out players missing. Try unticking a player from the out list, since more out players
                means fewer matching games.
              </p>
            </>
          )}
        </div>
      ) : (
        <div className="space-y-4">
          {groupedByBand.map(({ meta, items }) => (
            <div key={meta.key} className="space-y-2">
              <div className="flex items-center justify-between px-1">
                <h3 className="text-xs font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400">
                  {meta.label} ({items.length})
                </h3>
                <span className="text-[11px] font-medium text-slate-400 dark:text-slate-500">
                  Ranked by Avg/Line
                </span>
              </div>
              <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                {items.map(({ c, idx }) => {
                  const isPriced = (c.odds ?? 0) >= 1.2;
                  const cushion = avgDivLineOf(c);
                  const isPicked = pickedLegs.some(
                    (p) => p.pid === c.pid && p.stat === c.stat && (p.eid || '') === (c.eid || curGameId)
                  );
                  const streak = streakOf(c);
                  const isRuledOut = /out/i.test(c.inj || '');
                  const defR = oppDefRatio(c, teams, ctx);
                  const defPct = defR != null ? Math.round((defR - 1) * 100) : null;
                  const oppAbbr = teams.find((t) => t.abbr !== c.team)?.abbr;
                  const hist = histMap[`${c.pid}|${c.stat}`];
                  const histPct = hist ? Math.round((100 * hist.w) / hist.n) : 0;
                  const histBad = hist && hist.n >= 4 && histPct < 50;
                  const histGood = hist && hist.n >= 4 && histPct >= 70;
                  const flags = getCandidateFlags(c, insights);

                  return (
                    <div
                      key={`${c.eid || curGameId}-${c.pid}-${c.stat}`}
                      className={`rounded-2xl bg-white dark:bg-[#141922] p-3.5 transition-all ${
                        isPriced
                          ? 'border-2 border-emerald-500 shadow-[0_0_0_4px_rgba(14,159,110,0.12)]'
                          : 'border border-slate-200 dark:border-slate-800'
                      }`}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <div className="flex items-center gap-2 min-w-0">
                          <PlayerPhoto pid={c.pid} name={c.name} size={30} enabled={photosOn} />
                          <span className="font-bold text-slate-900 dark:text-white truncate">{c.name}</span>
                        </div>
                        <div className="flex items-center gap-2 shrink-0">
                          <span className="text-[11px] font-bold font-mono-num text-emerald-700 dark:text-emerald-300 bg-emerald-500/10 px-2 py-1 rounded-lg">
                            {cushion.toFixed(2)}x avg
                          </span>
                          <span className="inline-flex items-center gap-1 text-xs font-bold text-[#ff5a1f] bg-[#ff5a1f]/10 px-2 py-1 rounded-lg">
                            <TeamLogo abbr={c.team} size={14} isDark={isDark} />
                            {c.team}
                          </span>
                          <button
                            onClick={() => onTogglePick(idx)}
                            className={`min-h-[34px] px-3 rounded-full text-xs font-semibold border transition-colors ${
                              isPicked
                                ? 'bg-[#ff5a1f] border-[#ff5a1f] text-white'
                                : 'bg-[#f4f5f8] dark:bg-[#0b0e14] border-slate-200 dark:border-slate-700 text-slate-800 dark:text-slate-200'
                            }`}
                          >
                            {isPicked ? '✓ Added' : '+ Add'}
                          </button>
                        </div>
                      </div>

                      {/* Horizontal Line Picker */}
                      <div
                        ref={(el) => {
                          lineRowRefs.current[`${c.pid}-${c.stat}`] = el;
                        }}
                        className="flex gap-1.5 overflow-x-auto no-scrollbar mt-2.5 -mx-3.5 px-3.5 snap-x"
                      >
                        {c.lines.map((l) => {
                          const active = l === c.sel;
                          return (
                            <button
                              key={l}
                              data-active={active ? 'true' : 'false'}
                              onClick={() => onSelectLine(idx, l)}
                              className={`min-w-[44px] h-[34px] px-2.5 rounded-xl border text-sm font-mono-num snap-center shrink-0 transition-colors ${
                                active
                                  ? 'bg-slate-900 dark:bg-white text-white dark:text-slate-900 border-slate-900 dark:border-white font-bold'
                                  : 'bg-[#f4f5f8] dark:bg-[#0b0e14] border-slate-200 dark:border-slate-700 text-slate-800 dark:text-slate-200'
                              }`}
                            >
                              {l}+
                            </button>
                          );
                        })}
                      </div>

                      {/* Recent stats */}
                      <div className="mt-2.5 space-y-1 text-xs text-slate-500 dark:text-slate-400">
                        <div className="flex items-center flex-wrap gap-1.5">
                          <span>Last 5</span>
                          {c.n.map((v, vi) => (
                            <span
                              key={vi}
                              className="px-2 py-0.5 rounded-md bg-[#f4f5f8] dark:bg-[#0b0e14] text-slate-900 dark:text-slate-100 font-semibold font-mono-num"
                            >
                              {v}
                            </span>
                          ))}
                        </div>
                        {c.woOn && (
                          <div className="flex items-center flex-wrap gap-1.5">
                            <span>Out ({c.w.length})</span>
                            {c.w.map((v, vi) => (
                              <span
                                key={vi}
                                className="px-2 py-0.5 rounded-md bg-[#f4f5f8] dark:bg-[#0b0e14] text-slate-900 dark:text-slate-100 font-semibold font-mono-num"
                              >
                                {v}
                              </span>
                            ))}
                            {c.small && (
                              <span className="text-[11px] font-semibold text-amber-700 dark:text-amber-400">
                                {c.w.length ? '· small sample' : '· no games with them out'}
                              </span>
                            )}
                          </div>
                        )}
                      </div>

                      {/* Contextual Notes */}
                      <div className="mt-2 flex flex-wrap gap-1.5 empty:hidden">
                        {c.inj && (
                          <span
                            className={`text-[11px] font-bold px-2 py-0.5 rounded-md ${
                              isRuledOut ? 'bg-rose-600 text-white' : 'bg-amber-400 text-slate-950'
                            }`}
                          >
                            {isRuledOut ? 'Now ruled out' : c.inj}
                          </span>
                        )}
                        {ctx?.b2b[c.team] && (
                          <span className="text-[11px] font-bold px-2 py-0.5 rounded-md bg-amber-400 text-slate-950">
                            Back-to-back
                          </span>
                        )}
                        {ctx?.spread != null && ctx.spread >= 10 && (
                          <span className="text-[11px] font-bold px-2 py-0.5 rounded-md bg-amber-400 text-slate-950">
                            Blowout risk
                          </span>
                        )}
                        {defPct != null && oppAbbr && Math.abs(defPct) >= 5 && (
                          <span
                            className={`text-[11px] font-bold px-2 py-0.5 rounded-md text-white ${
                              defPct > 0 ? 'bg-emerald-600' : 'bg-rose-600'
                            }`}
                          >
                            {oppAbbr} allow {defPct > 0 ? '+' : ''}
                            {defPct}% {c.stat}
                            {defPct > 0 ? ' (soft)' : ' (tough)'}
                          </span>
                        )}
                        {streak >= 6 && (
                          <span
                            className={`text-[11px] font-bold px-2 py-0.5 rounded-md ${
                              streak >= hotN
                                ? 'bg-emerald-600 text-white'
                                : 'bg-[#ff5a1f]/12 text-[#ff5a1f]'
                            }`}
                          >
                            🔥 {streak >= 20 ? '20+' : streak} in a row at {c.sel}+
                          </span>
                        )}
                        {hist && (
                          <span
                            className={`text-[11px] font-bold px-2 py-0.5 rounded-md ${
                              histBad
                                ? 'bg-rose-600 text-white'
                                : histGood
                                  ? 'bg-emerald-600 text-white'
                                  : 'bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300'
                            }`}
                          >
                            {histBad ? 'Careful: ' : ''}You have hit {hist.w} of {hist.n} ({histPct}%) on his {c.stat}
                          </span>
                        )}
                        {flags.length > 0 && (
                          <span className="text-[11px] font-bold px-2 py-0.5 rounded-md bg-rose-600 text-white">
                            History: {flags[0].lab} hit {flags[0].hit}% vs {flags[0].imp}% expected
                            {flags.length > 1 ? ` (+${flags.length - 1} more)` : ''}
                          </span>
                        )}
                        {c.offered === false && !(c.odds != null && c.odds > 0) && (
                          <span className="text-[11px] font-semibold px-2 py-0.5 rounded-md bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300">
                            Not offered by bookmaker
                          </span>
                        )}
                      </div>

                      {/* Odds Input */}
                      <input
                        type="number"
                        inputMode="decimal"
                        step="0.01"
                        placeholder={c.offered === false ? 'Not offered — enter manually' : 'Sportsbet odds'}
                        value={c.odds ?? ''}
                        onChange={(e) => {
                          const v = parseFloat(e.target.value);
                          onUpdateOdds(idx, Number.isFinite(v) && v > 0 ? v : null);
                        }}
                        className="mt-2.5 w-full h-11 rounded-xl border border-slate-200 dark:border-slate-700 bg-[#f4f5f8] dark:bg-[#0b0e14] px-3.5 text-base font-semibold font-mono-num text-slate-900 dark:text-white focus:outline-2 focus:outline-[#ff5a1f]"
                      />
                    </div>
                  );
                })}
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
};
