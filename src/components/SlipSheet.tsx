import React, { useEffect, useRef, useState } from 'react';
import { AnimatePresence, motion, useReducedMotion } from 'motion/react';
import { AlertTriangle, Share2, X } from 'lucide-react';
import {
  CandidateLeg,
  GameContext,
  MultiSlip,
  SavedBet,
  TeamInfo,
} from '../types';
import {
  analyzePreSaveWarnings,
  AutoMultiBuildSummary,
  confidenceOf,
  estimateMultiWinProb,
  InsightsResult,
  marginOf,
  sgmFactor,
  stakeForMulti,
} from '../lib/analytics';
import { getStakePct } from '../lib/storage';
import { ShareableSlip, slipFromMulti } from '../lib/shareSlip';
import { PlayerPhoto } from './PlayerPhoto';

interface SlipSheetProps {
  open: boolean;
  multis: MultiSlip[];
  requestedCount: number;
  skippedCount: number;
  buildSummary?: AutoMultiBuildSummary | null;
  cands: CandidateLeg[];
  bets: SavedBet[];
  teams: TeamInfo[];
  ctx: GameContext | null;
  teamsByGame?: Record<string, TeamInfo[]>;
  ctxByGame?: Record<string, GameContext>;
  insights: InsightsResult | null;
  photosOn: boolean;
  gameName: string;
  gameStart: string;
  onClose: () => void;
  onSaveBet: (index: number, stake: number, actualOdds: number) => void;
  onSaveAll: (entries: Array<{ index: number; stake: number; actualOdds: number }>) => void;
  onShareSlip: (slip: ShareableSlip) => void;
  onUpdateManualLegOdds?: (legIndex: number, odds: number | null) => void;
  onRemoveManualLeg?: (legIndex: number) => void;
}

export const SlipSheet: React.FC<SlipSheetProps> = ({
  open,
  multis,
  requestedCount,
  skippedCount,
  buildSummary,
  cands,
  bets,
  teams,
  ctx,
  teamsByGame,
  ctxByGame,
  insights,
  photosOn,
  gameName,
  gameStart,
  onClose,
  onSaveBet,
  onSaveAll,
  onShareSlip,
  onUpdateManualLegOdds,
  onRemoveManualLeg,
}) => {
  const [stakes, setStakes] = useState<Record<number, string>>({});
  const [actualOdds, setActualOdds] = useState<Record<number, string>>({});
  const [savedIndexes, setSavedIndexes] = useState<Record<number, boolean>>({});
  const [saveErrors, setSaveErrors] = useState<Record<number, string>>({});
  const wasOpenRef = useRef<boolean>(false);
  const prevTotalsRef = useRef<Record<number, string>>({});

  useEffect(() => {
    if (!open) {
      wasOpenRef.current = false;
      return;
    }
    const justOpened = !wasOpenRef.current;
    wasOpenRef.current = true;

    if (justOpened) {
      const initStakes: Record<number, string> = {};
      const initOdds: Record<number, string> = {};
      const initTotals: Record<number, string> = {};
      multis.forEach((m, i) => {
        const sg = stakeForMulti(m.legs, multis.length, bets, teams, ctx, insights, teamsByGame, ctxByGame);
        initStakes[i] = sg?.stake ? String(sg.stake) : '';
        const totStr = m.total > 0 ? m.total.toFixed(2) : '';
        initOdds[i] = totStr;
        initTotals[i] = totStr;
      });
      prevTotalsRef.current = initTotals;
      setStakes(initStakes);
      setActualOdds(initOdds);
      setSavedIndexes({});
      setSaveErrors({});
    } else {
      setActualOdds((prev) => {
        const next = { ...prev };
        multis.forEach((m, i) => {
          const newTot = m.total > 0 ? m.total.toFixed(2) : '';
          const oldTot = prevTotalsRef.current[i] ?? '';
          if (newTot !== oldTot && (prev[i] === oldTot || !prev[i])) {
            next[i] = newTot;
          }
          prevTotalsRef.current[i] = newTot;
        });
        return next;
      });
    }
  }, [open, multis, bets, teams, ctx, teamsByGame, ctxByGame, insights]);

  const shouldReduceMotion = useReducedMotion();

  const sgmF = sgmFactor(bets);
  const pricedCount = cands.filter((c) => (c.odds ?? 0) >= 1.2).length;
  const underCount = cands.filter((c) => (c.odds ?? 0) > 0 && (c.odds ?? 0) < 1.2).length;
  const isManual = Boolean(multis[0]?.manual);

  const handleSaveOne = (i: number) => {
    const m = multis[i];
    if (!m || savedIndexes[i]) return;
    const st = parseFloat(stakes[i] || '0') || 0;
    const od = parseFloat(actualOdds[i] || '');
    if (!od || od <= 1) {
      setSaveErrors((p) => ({ ...p, [i]: 'Actual Sportsbet price is required to save.' }));
      return;
    }
    setSaveErrors((p) => ({ ...p, [i]: '' }));
    setSavedIndexes((prev) => ({ ...prev, [i]: true }));
    onSaveBet(i, st, od);
  };

  const handleSaveAll = () => {
    const errors: Record<number, string> = {};
    multis.forEach((m, i) => {
      if (savedIndexes[i]) return;
      const od = parseFloat(actualOdds[i] || '');
      if (!od || od <= 1) {
        errors[i] = 'Actual Sportsbet price is required.';
      }
    });
    if (Object.keys(errors).length) {
      setSaveErrors(errors);
      return;
    }
    setSaveErrors({});
    const entries = multis
      .map((m, i) => ({
        index: i,
        stake: parseFloat(stakes[i] || '0') || 0,
        actualOdds: parseFloat(actualOdds[i] || ''),
      }))
      .filter((e) => !savedIndexes[e.index]);
    if (entries.length) {
      onSaveAll(entries);
    }
  };

  return (
    <AnimatePresence>
      {open && (
        <motion.div
          key="slip-backdrop"
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={{ duration: shouldReduceMotion ? 0 : 0.2, ease: 'easeOut' }}
          className="fixed inset-0 z-40 bg-black/55 backdrop-blur-xs flex items-end sm:items-center justify-center"
          onClick={(e) => {
            if (e.target === e.currentTarget) onClose();
          }}
        >
          <motion.div
            key="slip-panel"
            initial={shouldReduceMotion ? { opacity: 0 } : { y: '100%', opacity: 0.9 }}
            animate={{ y: 0, opacity: 1 }}
            exit={shouldReduceMotion ? { opacity: 0 } : { y: '100%', opacity: 0.9 }}
            transition={
              shouldReduceMotion
                ? { duration: 0.05 }
                : { duration: 0.28, ease: [0.16, 1, 0.3, 1] }
            }
            className="bg-[#f4f5f8] dark:bg-[#0b0e14] w-full max-w-xl rounded-t-3xl sm:rounded-3xl px-4 pt-3 pb-[calc(18px+env(safe-area-inset-bottom))] max-h-[90vh] overflow-y-auto shadow-2xl border-t sm:border border-slate-200 dark:border-slate-800 will-change-transform"
          >
        <div className="w-10 h-1 rounded-full bg-slate-300 dark:bg-slate-700 mx-auto mb-3.5" />

        <h2 className="text-xs font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400 px-1 mb-2">
          {isManual ? 'Your slip' : multis.length > 1 ? `${multis.length} multis` : 'Suggested slip'}
        </h2>

        {skippedCount > 0 && !isManual && (
          <p className="text-xs text-slate-500 dark:text-slate-400 px-1 mb-2.5">
            {skippedCount} leg{skippedCount > 1 ? 's were' : ' was'} skipped because your history says to avoid{' '}
            {skippedCount > 1 ? 'them' : 'it'}. You can turn this off in Settings.
          </p>
        )}

        {!multis.length ? (
          <div className="rounded-2xl bg-white dark:bg-[#141922] border border-slate-200 dark:border-slate-800 p-4 text-sm text-slate-600 dark:text-slate-300 space-y-1.5">
            <div className="font-semibold text-slate-900 dark:text-white">
              Could not build a multi
            </div>
            <div>
              {buildSummary?.failureReason ||
                `You have ${pricedCount} leg${pricedCount === 1 ? '' : 's'} priced at $1.20 or more${underCount > 0 ? ` (${underCount} under $1.20 left out)` : ''}. A multi needs at least 3 eligible legs.`}
            </div>
          </div>
        ) : (
          <div className="space-y-3">
            {!isManual &&
              buildSummary &&
              (buildSummary.leftoverEligibleCount > 0 ||
                buildSummary.alreadyBetCount > 0 ||
                buildSummary.ruledOutCount > 0 ||
                buildSummary.underMinOddsCount > 0 ||
                multis.length < requestedCount) && (
                <div className="rounded-2xl bg-white dark:bg-[#141922] border border-slate-200 dark:border-slate-800 px-3.5 py-2.5 text-xs text-slate-600 dark:text-slate-300 space-y-1">
                  <div>
                    {(() => {
                      const usedInMultis = Math.max(
                        0,
                        buildSummary.eligibleCount - buildSummary.leftoverEligibleCount
                      );
                      const details: string[] = [`${usedInMultis} leg${usedInMultis === 1 ? '' : 's'} used`];
                      if (buildSummary.leftoverEligibleCount > 0) {
                        details.push(
                          `${buildSummary.leftoverEligibleCount} eligible left over (need 3+ for another multi)`
                        );
                      }
                      if (buildSummary.alreadyBetCount > 0) {
                        details.push(`${buildSummary.alreadyBetCount} already in a saved bet`);
                      }
                      if (buildSummary.ruledOutCount > 0) {
                        details.push(`${buildSummary.ruledOutCount} ruled out`);
                      }
                      if (buildSummary.underMinOddsCount > 0) {
                        details.push(`${buildSummary.underMinOddsCount} under $1.20`);
                      }
                      return `Max ${buildSummary.maxLegs} legs per multi: ${details.join(' · ')}.`;
                    })()}
                  </div>
                  {buildSummary.leftoverEligibleCount > 0 &&
                    buildSummary.maxLegs > 3 &&
                    buildSummary.eligibleCount >= 6 && (
                      <div className="text-[11px] font-medium text-[#ff5a1f]">
                        Tip: switch Max legs to 3 next to Build if you want to split eligible legs into more multis.
                      </div>
                    )}
                </div>
              )}

            {multis.map((m, i) => {
              const cf = confidenceOf(m.legs, teams, ctx, insights, teamsByGame, ctxByGame);
              const winProb = estimateMultiWinProb(m.legs, bets);
              const sg = stakeForMulti(m.legs, multis.length, bets, teams, ctx, insights, teamsByGame, ctxByGame);
              const distinctGameKeys = new Set(m.legs.map((l) => l.eid || l.game || gameName));
              const distinctGameCount = distinctGameKeys.size;
              const distinctGameNames = Array.from(new Set(m.legs.map((l) => l.game).filter((g): g is string => Boolean(g))));
              const slipTitle =
                distinctGameCount > 1 && distinctGameNames.length > 0
                  ? `${distinctGameNames.slice(0, 2).join(' · ')}${distinctGameNames.length > 2 ? ` +${distinctGameNames.length - 2}` : ''}`
                  : distinctGameNames[0] || gameName;
              const slipStart =
                m.legs
                  .map((l) => l.start)
                  .filter((s): s is string => Boolean(s))
                  .sort()[0] || gameStart;
              const actVal = parseFloat(actualOdds[i] || '');
              const effectiveOdds = actVal > 0 ? actVal : m.total;
              const impliedPct = effectiveOdds > 1 ? Math.round((100 / effectiveOdds)) : 0;
              const diffPct =
                actVal > 0 && Math.abs(actVal - m.total) > 0.005
                  ? actVal < m.total
                    ? `${Math.round((1 - actVal / m.total) * 100)}% below the simple multiply ($${m.total.toFixed(2)})`
                    : `${Math.round((actVal / m.total - 1) * 100)}% above the simple multiply ($${m.total.toFixed(2)})`
                  : '';

              const otherBatchSlips = multis
                .map((om, oi) => ({
                  oi,
                  label: om.manual ? 'Your multi' : `Multi ${oi + 1}`,
                  legs: om.legs,
                }))
                .filter((x) => x.oi !== i);
              const preSaveWarnings = analyzePreSaveWarnings(m.legs, bets, otherBatchSlips);

              const probToneText =
                winProb.winPct >= 55
                  ? 'text-emerald-600 dark:text-emerald-400'
                  : winProb.winPct >= 35
                    ? 'text-[#ff5a1f]'
                    : 'text-rose-600 dark:text-rose-400';

              const probToneBar =
                winProb.winPct >= 55
                  ? 'bg-emerald-500'
                  : winProb.winPct >= 35
                    ? 'bg-linear-to-r from-[#ff5a1f] to-[#ff8a3d]'
                    : 'bg-rose-500';

              return (
                <div
                  key={i}
                  className="rounded-2xl bg-white dark:bg-[#141922] border border-slate-200 dark:border-slate-800 p-4"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-bold text-slate-900 dark:text-white">
                      {m.manual ? 'Your multi' : multis.length > 1 ? `Multi ${i + 1}` : 'Slip'}
                    </span>
                    <span className="text-xs text-slate-500 dark:text-slate-400">
                      {distinctGameCount > 1 ? `${distinctGameCount} games · ` : ''}
                      {m.legs.length} legs ·{' '}
                      <strong
                        className={
                          cf.tier === 'High'
                            ? 'text-emerald-600 dark:text-emerald-400'
                            : cf.tier === 'Low'
                              ? 'text-rose-600 dark:text-rose-400'
                              : 'text-slate-900 dark:text-slate-100'
                        }
                      >
                        {cf.tier} confidence
                      </strong>
                    </span>
                  </div>

                  <div className="mt-3 divide-y divide-slate-100 dark:divide-slate-800/80">
                    {m.legs.map((c, li) => {
                      const legHist = winProb.perLeg[li];
                      return (
                        <div key={`${c.eid || ''}-${c.pid}-${c.stat}-${li}`} className="flex items-center justify-between gap-2 py-2.5">
                          <div className="flex items-center gap-2.5 min-w-0">
                            <PlayerPhoto pid={c.pid} name={c.name} size={30} enabled={photosOn} />
                            <div className="min-w-0">
                              <div className="flex items-center gap-1.5 flex-wrap">
                                <span className="font-semibold text-sm text-slate-900 dark:text-white truncate">
                                  {c.name}
                                </span>
                                {distinctGameCount > 1 && c.game && (
                                  <span className="text-[10px] font-semibold px-1.5 py-0.5 rounded bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300">
                                    {c.game}
                                  </span>
                                )}
                              </div>
                              <div className="text-xs text-slate-500 dark:text-slate-400 font-mono-num">
                                {c.stat} {c.sel}+ · {(c.odds ?? 0) > 0 ? `$${c.odds!.toFixed(2)}` : c.offered === false ? 'not offered' : 'no odds'}
                                {legHist && legHist.total > 0 ? ` · ${legHist.hits}/${legHist.total} (${legHist.pct}%)` : ''}
                              </div>
                            </div>
                          </div>
                          <div className="flex items-center gap-1.5 shrink-0">
                            {m.manual && onUpdateManualLegOdds && (
                              <input
                                type="number"
                                inputMode="decimal"
                                step="0.01"
                                placeholder="Odds"
                                value={c.odds ?? ''}
                                onChange={(e) => {
                                  const v = parseFloat(e.target.value);
                                  onUpdateManualLegOdds(li, Number.isFinite(v) && v > 0 ? v : null);
                                }}
                                aria-label={`${c.name} ${c.stat} odds`}
                                className="w-16 h-8 rounded-lg border border-slate-200 dark:border-slate-700 bg-[#f4f5f8] dark:bg-[#0b0e14] px-2 text-xs font-semibold font-mono-num text-right text-slate-900 dark:text-white focus:outline-2 focus:outline-[#ff5a1f]"
                              />
                            )}
                            <span className="text-xs font-semibold font-mono-num text-[#ff5a1f] bg-[#ff5a1f]/10 px-2 py-1 rounded-lg">
                              {marginOf(c).toFixed(2)}x
                            </span>
                            {m.manual && onRemoveManualLeg && (
                              <button
                                type="button"
                                onClick={() => onRemoveManualLeg(li)}
                                aria-label={`Remove ${c.name}`}
                                className="p-1 rounded-lg text-slate-400 hover:text-rose-600 dark:hover:text-rose-400"
                              >
                                <X className="w-4 h-4" />
                              </button>
                            )}
                          </div>
                        </div>
                      );
                    })}
                  </div>

                  {/* Estimated Win Probability Meter */}
                  <div className="mt-3 pt-3 border-t border-slate-100 dark:border-slate-800">
                    <div className="flex items-baseline justify-between gap-2">
                      <span className="text-xs font-semibold text-slate-600 dark:text-slate-300">
                        Est. win probability
                      </span>
                      <span className={`text-lg font-extrabold font-mono-num tabular-nums ${probToneText}`}>
                        {winProb.winPct}%
                      </span>
                    </div>
                    <div
                      className="h-2.5 w-full rounded-full bg-slate-200/80 dark:bg-slate-800 overflow-hidden mt-1.5"
                      role="progressbar"
                      aria-valuenow={winProb.winPct}
                      aria-valuemin={0}
                      aria-valuemax={100}
                      aria-label="Estimated multi win probability"
                    >
                      <motion.div
                        initial={shouldReduceMotion ? false : { width: 0 }}
                        animate={{ width: `${winProb.winPct}%` }}
                        transition={{
                          duration: shouldReduceMotion ? 0 : 0.55,
                          ease: [0.22, 1, 0.36, 1],
                        }}
                        className={`h-full rounded-full ${probToneBar}`}
                      />
                    </div>
                    <div className="flex items-center justify-between gap-2 mt-1.5 text-[11px] text-slate-500 dark:text-slate-400 font-mono-num">
                      <span>Avg leg hit rate: {winProb.avgLegPct}%</span>
                      {impliedPct > 0 && (
                        <span>
                          Book implied: {impliedPct}%
                          {winProb.winPct > impliedPct ? ` (+${winProb.winPct - impliedPct}% edge)` : ''}
                        </span>
                      )}
                    </div>
                  </div>

                  <div className="mt-3 pt-3 border-t border-slate-100 dark:border-slate-800">
                    <div className="text-xs text-slate-500 dark:text-slate-400">Combined</div>
                    <div className="text-3xl font-extrabold tracking-tight text-emerald-600 dark:text-emerald-400 font-mono-num">
                      ${m.total.toFixed(2)}
                    </div>
                    {sgmF < 1 && (
                      <div className="text-xs text-slate-500 dark:text-slate-400 mt-1">
                        Est. Sportsbet price about ${(m.total * sgmF).toFixed(2)}. Your multis pay{' '}
                        {Math.round(sgmF * 100)}% of the simple multiply.
                      </div>
                    )}
                    {m.total * sgmF < 2.5 && (
                      <div className="text-xs font-semibold text-rose-600 dark:text-rose-400 mt-1">
                        Likely under $2.50 once Sportsbet prices it. Raise a line or swap a leg.
                      </div>
                    )}
                    {m.same && (
                      <div className="text-xs text-slate-500 dark:text-slate-400 mt-1">
                        Includes one player twice with different stats, so those legs are linked.
                      </div>
                    )}
                    {m.manual && m.legs.some((c) => (c.odds ?? 0) > 0 && (c.odds ?? 0) < 1.2) && (
                      <div className="text-xs text-slate-500 dark:text-slate-400 mt-1">
                        Includes a leg under $1.20.
                      </div>
                    )}
                  </div>

                  {preSaveWarnings.hasWarning && (
                    <div
                      role="alert"
                      className="mt-3 rounded-xl bg-amber-50 dark:bg-amber-950/35 border border-amber-300 dark:border-amber-800/70 p-3 text-xs text-amber-900 dark:text-amber-200 space-y-1.5"
                    >
                      <div className="flex items-center gap-1.5 font-bold">
                        <AlertTriangle className="w-4 h-4 text-amber-600 dark:text-amber-400 shrink-0" />
                        <span>Pre-save warning</span>
                      </div>
                      {preSaveWarnings.duplicatePlayers.map((dp, di) => (
                        <div key={`dp-${di}`}>
                          Player appears twice: <strong>{dp.name}</strong> ({dp.legs.join(' & ')}). You can still save if intentional.
                        </div>
                      ))}
                      {preSaveWarnings.sharedBets.map((sb, si) => (
                        <div key={`sb-${si}`}>
                          Shares {sb.sharedLabels.length} legs with{' '}
                          <strong>{sb.game}</strong>
                          {!sb.isSameBatch ? ` (${sb.status})` : ' (in this batch)'}: {sb.sharedLabels.join(', ')}.
                        </div>
                      ))}
                    </div>
                  )}

                  <div className="mt-3 space-y-2.5">
                    <div className="flex items-center justify-between gap-3">
                      <label className="text-sm text-slate-600 dark:text-slate-400" htmlFor={`stk-${i}`}>
                        Stake $
                      </label>
                      <input
                        id={`stk-${i}`}
                        type="number"
                        inputMode="decimal"
                        placeholder="0"
                        value={stakes[i] ?? ''}
                        onChange={(e) => setStakes((p) => ({ ...p, [i]: e.target.value }))}
                        className="w-32 h-11 rounded-xl border border-slate-200 dark:border-slate-700 bg-[#f4f5f8] dark:bg-[#0b0e14] px-3 text-base font-semibold font-mono-num text-right text-slate-900 dark:text-white focus:outline-2 focus:outline-[#ff5a1f]"
                      />
                    </div>
                    {sg && (
                      <div className="text-xs text-slate-500 dark:text-slate-400">
                        Suggested ${sg.stake}: {getStakePct()}% of your balance
                        {multis.length > 1 ? `, split across ${multis.length} multis` : ''}
                        {sg.mult !== 1
                          ? `, ${sg.mult > 1 ? 'raised' : 'cut'} to ${sg.mult.toFixed(1)}x for ${sg.cf.tier.toLowerCase()} confidence`
                          : ''}
                      </div>
                    )}

                    <div className="flex items-center justify-between gap-3">
                      <label className="text-sm text-slate-600 dark:text-slate-400" htmlFor={`aod-${i}`}>
                        Actual odds
                      </label>
                      <input
                        id={`aod-${i}`}
                        type="number"
                        inputMode="decimal"
                        step="0.01"
                        value={actualOdds[i] ?? ''}
                        onChange={(e) => setActualOdds((p) => ({ ...p, [i]: e.target.value }))}
                        className="w-32 h-11 rounded-xl border border-slate-200 dark:border-slate-700 bg-[#f4f5f8] dark:bg-[#0b0e14] px-3 text-base font-semibold font-mono-num text-right text-slate-900 dark:text-white focus:outline-2 focus:outline-[#ff5a1f]"
                      />
                    </div>
                    {diffPct && <div className="text-xs text-slate-500 dark:text-slate-400">{diffPct}</div>}
                    {saveErrors[i] && <div className="text-xs font-semibold text-rose-600 dark:text-rose-400 mt-1">{saveErrors[i]}</div>}
                    {actualOdds[i] && Math.abs(parseFloat(actualOdds[i]) - m.total) < 0.01 && (
                      <div className="text-xs font-semibold text-amber-600 dark:text-amber-400 mt-1">
                        Warning: odds match simple multiply. Please enter actual Sportsbet price.
                      </div>
                    )}
                  </div>

                  <div className="mt-4 flex items-center gap-2">
                    <button
                      onClick={() => handleSaveOne(i)}
                      disabled={savedIndexes[i]}
                      className={`flex-1 min-h-[48px] rounded-2xl font-bold text-base text-white transition-all ${
                        savedIndexes[i]
                          ? 'bg-emerald-600 opacity-70 cursor-default'
                          : 'bg-linear-to-br from-[#ff5a1f] to-[#ff8a3d] shadow-md shadow-[#ff5a1f]/25 active:scale-[0.98]'
                      }`}
                    >
                      {savedIndexes[i] ? 'Saved ✓' : 'Save this bet'}
                    </button>

                    <button
                      type="button"
                      onClick={() =>
                        onShareSlip(
                          slipFromMulti(m, {
                            gameName: slipTitle,
                            gameStart: slipStart,
                            stake: parseFloat(stakes[i] || '0') || 0,
                            actualOdds: parseFloat(actualOdds[i] || '') || m.total,
                            confidenceTier: cf.tier,
                            label: m.manual ? 'Your multi' : multis.length > 1 ? `Multi ${i + 1}` : 'Suggested multi',
                          })
                        )
                      }
                      aria-label="Share multi slip"
                      className="min-h-[48px] px-4 rounded-2xl border border-slate-200 dark:border-slate-700 bg-[#f4f5f8] dark:bg-[#0b0e14] text-slate-800 dark:text-slate-100 font-semibold text-sm inline-flex items-center justify-center gap-1.5 active:scale-[0.97] transition-transform shrink-0"
                    >
                      <Share2 className="w-4 h-4 text-[#ff5a1f]" />
                      <span>Share</span>
                    </button>
                  </div>
                </div>
              );
            })}

            <p className="text-xs text-slate-500 dark:text-slate-400 px-1">
              Simple multiply. Sportsbet&apos;s same game multi price can differ. The x number shows how far the
              weakest recent game sat above the line. Legs are ranked by that margin, and a longer streak wins a close
              call.
            </p>

            {multis.length > 1 && (
              <button
                onClick={handleSaveAll}
                className="w-full min-h-[50px] rounded-2xl bg-linear-to-br from-[#ff5a1f] to-[#ff8a3d] text-white font-bold text-base shadow-md shadow-[#ff5a1f]/25 active:scale-[0.98] transition-transform"
              >
                Save all multis
              </button>
            )}
          </div>
        )}

        <button
          onClick={onClose}
          className="mt-3 w-full min-h-[48px] rounded-2xl bg-white dark:bg-[#141922] border border-slate-200 dark:border-slate-800 text-slate-800 dark:text-slate-200 font-semibold text-sm active:scale-[0.98] transition-transform"
        >
          Close
        </button>
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>
  );
};
