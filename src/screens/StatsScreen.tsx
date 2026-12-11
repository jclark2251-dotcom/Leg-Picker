import React, { useMemo, useState } from 'react';
import { SavedBet, SavedLeg } from '../types';
import {
  computeInsights,
  getBankrollTimeline,
  getRunStats,
  getSettledSorted,
  plOf,
} from '../lib/analytics';
import { addDays, auDay } from '../lib/dates';
import { buildMissSummaryLine } from '../lib/missReview';
import { getStartingBankroll } from '../lib/storage';
import { BankrollChart } from '../components/BankrollChart';

interface StatsScreenProps {
  bets: SavedBet[];
  isDark?: boolean;
}

interface AggStat {
  n: number;
  w: number;
  r: number;
  edge: number;
}

function aggregate(arr: SavedLeg[]): AggStat {
  const n = arr.length;
  const w = arr.filter((l) => l.res === true).length;
  const imp = arr.reduce((t, l) => t + 1 / l.odds, 0) / n;
  return { n, w, r: w / n, edge: w / n - imp };
}

function groupBy(arr: SavedLeg[], keyFn: (l: SavedLeg) => string, labelFn: (l: SavedLeg) => string) {
  const m: Record<string, SavedLeg[]> = {};
  arr.forEach((l) => {
    const k = keyFn(l);
    (m[k] || (m[k] = [])).push(l);
  });
  return Object.values(m).map((v) => ({ l: labelFn(v[0]), a: aggregate(v) }));
}

export const StatsScreen: React.FC<StatsScreenProps> = ({ bets, isDark }) => {
  const [range, setRange] = useState<'all' | '30d' | '7d'>('all');
  const settledBets = useMemo(() => getSettledSorted(bets), [bets]);
  const timeline = useMemo(() => getBankrollTimeline(bets), [bets]);
  const runStats = useMemo(() => getRunStats(settledBets), [settledBets]);
  const insights = useMemo(() => computeInsights(bets), [bets]);
  const bank = getStartingBankroll();
  const resolvedDark =
    isDark ?? (typeof document !== 'undefined' && document.documentElement.classList.contains('dark'));

  const { chartData, chartBaseline } = useMemo(() => {
    if (range === 'all' || timeline.length < 2) {
      return { chartData: timeline, chartBaseline: bank };
    }
    const cutoff = addDays(auDay(new Date()), range === '7d' ? -6 : -29);
    const firstMatchIdx = timeline.findIndex((p, i) => i > 0 && p.day >= cutoff);
    if (firstMatchIdx === -1) {
      return { chartData: [], chartBaseline: timeline[timeline.length - 1]?.v ?? bank };
    }
    const anchor = timeline[firstMatchIdx - 1] || timeline[0];
    const sliced = [
      { ...anchor, idx: 0, label: 'Start', status: 'start' as const },
      ...timeline.slice(firstMatchIdx).map((p, i) => ({ ...p, idx: i + 1 })),
    ];
    return { chartData: sliced, chartBaseline: anchor.v };
  }, [bank, range, timeline]);

  const legs = useMemo(() => {
    const arr: SavedLeg[] = [];
    bets.forEach((x) =>
      x.legs.forEach((l) => {
        if (l.res === true || l.res === false) arr.push(l);
      })
    );
    return arr;
  }, [bets]);

  const missSummaryLine = useMemo(() => buildMissSummaryLine(bets), [bets]);

  const priceCheck = useMemo(() => {
    const b = bets.filter((x) => (x.calc || 0) > 0 && x.odds > 0);
    if (!b.length) return null;
    const r = b.reduce((a, x) => a + x.odds / (x.calc || 1), 0) / b.length;
    const ca = b.reduce((a, x) => a + (x.calc || 0), 0) / b.length;
    const ac = b.reduce((a, x) => a + x.odds, 0) / b.length;
    return { n: b.length, pct: Math.round(r * 100), ca, ac };
  }, [bets]);

  const confRows = useMemo(() => {
    const b = settledBets.filter((x) => x.conf != null);
    if (b.length < 3) return null;
    const tiers: Array<[string, (x: SavedBet) => boolean]> = [
      ['High', (x) => (x.conf ?? 0) >= 60],
      ['Medium', (x) => (x.conf ?? 0) >= 35 && (x.conf ?? 0) < 60],
      ['Low', (x) => (x.conf ?? 0) < 35],
    ];
    return tiers
      .map(([name, fn]) => {
        const a = b.filter(fn);
        if (!a.length) return null;
        const decided = a.filter((x) => x.status === 'won' || x.status === 'lost');
        const w = a.filter((x) => x.status === 'won').length;
        const st = decided.reduce((t, x) => t + x.stake, 0);
        const pl = a.reduce((t, x) => t + plOf(x), 0);
        return { name, n: a.length, w, pct: decided.length ? Math.round((100 * w) / decided.length) : 0, st, roi: st ? (pl / st) * 100 : 0 };
      })
      .filter((v): v is NonNullable<typeof v> => Boolean(v));
  }, [settledBets]);

  const roiMetrics = useMemo(() => {
    const decided = settledBets.filter((x) => x.status === 'won' || x.status === 'lost');
    const wonBets = decided.filter((x) => x.status === 'won');
    const voidedCount = settledBets.length - decided.length;
    const totalStaked = decided.reduce((sum, x) => sum + x.stake, 0);
    const totalReturned = wonBets.reduce((sum, x) => sum + x.stake * x.odds, 0);
    const netProfit = totalReturned - totalStaked;
    const roiPct = totalStaked > 0 ? (netProfit / totalStaked) * 100 : null;
    const winRatePct = decided.length > 0 ? (wonBets.length / decided.length) * 100 : null;
    const avgWinOdds =
      wonBets.length > 0 ? wonBets.reduce((sum, x) => sum + x.odds, 0) / wonBets.length : null;
    return {
      decidedCount: decided.length,
      wonCount: wonBets.length,
      voidedCount,
      totalStaked,
      totalReturned,
      netProfit,
      roiPct,
      winRatePct,
      avgWinOdds,
    };
  }, [settledBets]);

  const fmtMoney = (v: number) => `${v < 0 ? '-' : ''}$${Math.abs(v).toFixed(2)}`;

  const renderAggRow = (label: string, a: AggStat, flag?: string) => (
    <div key={label} className="flex items-center justify-between py-2.5 border-t border-slate-100 dark:border-slate-800">
      <div>
        <div className="font-semibold text-sm text-slate-900 dark:text-white flex items-center gap-2">
          <span>{label}</span>
          {flag && (
            <span className="text-[11px] font-bold bg-rose-600 text-white px-1.5 py-0.5 rounded-md">{flag}</span>
          )}
        </div>
        <div className="text-xs text-slate-500 dark:text-slate-400 font-mono-num">
          {a.n} legs · {a.w} hit
        </div>
      </div>
      <div className="text-right font-mono-num">
        <div className="font-bold text-sm text-slate-900 dark:text-white">{Math.round(a.r * 100)}%</div>
        <div
          className={`text-xs font-semibold ${
            a.edge >= 0 ? 'text-emerald-600 dark:text-emerald-400' : 'text-rose-600 dark:text-rose-400'
          }`}
        >
          {a.edge >= 0 ? '+' : ''}
          {Math.round(a.edge * 100)} vs odds
        </div>
      </div>
    </div>
  );

  const latestVal = timeline[timeline.length - 1]?.v ?? bank;
  const periodEndVal = chartData.length ? chartData[chartData.length - 1].v : latestVal;
  const periodNet = periodEndVal - chartBaseline;
  const periodGrowthPct =
    chartBaseline > 0 ? (periodNet / chartBaseline) * 100 : null;

  const balanceCard = (
    <div className="rounded-2xl bg-white dark:bg-[#141922] border border-slate-200 dark:border-slate-800 p-4">
      <div className="flex items-center justify-between gap-2 flex-wrap">
        <div className="text-xs font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400">
          Bankroll growth over time
        </div>
        {settledBets.length >= 1 && (
          <div className="flex bg-[#f4f5f8] dark:bg-[#0b0e14] rounded-lg p-0.5 gap-0.5 border border-slate-200 dark:border-slate-800">
            {(
              [
                { id: 'all', label: 'All' },
                { id: '30d', label: '30d' },
                { id: '7d', label: '7d' },
              ] as const
            ).map((opt) => (
              <button
                key={opt.id}
                type="button"
                onClick={() => setRange(opt.id)}
                className={`px-2.5 py-1 rounded-md text-[11px] font-bold transition-colors ${
                  range === opt.id
                    ? 'bg-white dark:bg-[#141922] text-slate-900 dark:text-white shadow-xs'
                    : 'text-slate-500 dark:text-slate-400 hover:text-slate-800 dark:hover:text-slate-200'
                }`}
              >
                {opt.label}
              </button>
            ))}
          </div>
        )}
      </div>
      {settledBets.length < 1 ? (
        <div className="text-sm text-slate-500 dark:text-slate-400 mt-2">
          The chart appears after your first settled bet.
        </div>
      ) : (
        <div className="mt-2.5">
          <div className="flex items-baseline justify-between gap-2 flex-wrap mb-3">
            <div className="flex items-baseline gap-2.5 flex-wrap">
              <span className="text-2xl font-extrabold font-mono-num text-slate-900 dark:text-white">
                {fmtMoney(latestVal)}
              </span>
              <span
                className={`text-xs font-bold font-mono-num px-2 py-0.5 rounded-md ${
                  periodNet >= 0
                    ? 'bg-emerald-500/12 text-emerald-700 dark:text-emerald-300'
                    : 'bg-rose-500/12 text-rose-700 dark:text-rose-300'
                }`}
              >
                {periodNet >= 0 ? '+' : ''}
                {fmtMoney(periodNet)}
                {periodGrowthPct != null
                  ? ` (${periodGrowthPct >= 0 ? '+' : ''}${periodGrowthPct.toFixed(1)}%)`
                  : ''}
              </span>
            </div>
            <span className="text-xs text-slate-500 dark:text-slate-400">
              {bank ? `from ${fmtMoney(chartBaseline)}` : 'profit / loss'}
            </span>
          </div>
          {chartData.length >= 2 ? (
            <BankrollChart data={chartData} baseline={chartBaseline} isDark={resolvedDark} />
          ) : (
            <div className="h-[180px] flex items-center justify-center rounded-xl bg-[#f4f5f8] dark:bg-[#0b0e14] text-xs text-slate-500 dark:text-slate-400">
              No settled bets in this timeframe.
            </div>
          )}
          <div className="grid grid-cols-2 sm:grid-cols-3 gap-3 mt-4 pt-3 border-t border-slate-100 dark:border-slate-800 text-sm">
            <div>
              <div className="text-xs text-slate-500 dark:text-slate-400">Best run</div>
              <div className="font-bold text-slate-900 dark:text-white">{runStats.bw} won in a row</div>
            </div>
            <div>
              <div className="text-xs text-slate-500 dark:text-slate-400">Worst run</div>
              <div className="font-bold text-slate-900 dark:text-white">{runStats.bl} lost in a row</div>
            </div>
            <div>
              <div className="text-xs text-slate-500 dark:text-slate-400">Biggest win</div>
              <div className="font-bold text-slate-900 dark:text-white font-mono-num">
                {runStats.best ? `+${fmtMoney(runStats.best.p)}` : '-'}
              </div>
            </div>
            <div>
              <div className="text-xs text-slate-500 dark:text-slate-400">Biggest loss</div>
              <div className="font-bold text-slate-900 dark:text-white font-mono-num">
                {runStats.worst ? fmtMoney(runStats.worst.p) : '-'}
              </div>
            </div>
            <div>
              <div className="text-xs text-slate-500 dark:text-slate-400">Biggest drop</div>
              <div className="font-bold text-slate-900 dark:text-white font-mono-num">{fmtMoney(-runStats.dd)}</div>
            </div>
            <div>
              <div className="text-xs text-slate-500 dark:text-slate-400">Bets settled</div>
              <div className="font-bold text-slate-900 dark:text-white font-mono-num">{settledBets.length}</div>
            </div>
          </div>
        </div>
      )}
    </div>
  );

  const roiCard = (
    <div className="rounded-2xl bg-white dark:bg-[#141922] border border-slate-200 dark:border-slate-800 p-4">
      <div className="flex items-center justify-between gap-2">
        <div className="text-xs font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400">
          Return on investment (ROI)
        </div>
        {roiMetrics.roiPct != null && (
          <span
            className={`text-[11px] font-bold px-2 py-0.5 rounded-md ${
              roiMetrics.roiPct > 0
                ? 'bg-emerald-500/12 text-emerald-700 dark:text-emerald-300'
                : roiMetrics.roiPct < 0
                  ? 'bg-rose-500/12 text-rose-700 dark:text-rose-300'
                  : 'bg-slate-500/12 text-slate-600 dark:text-slate-300'
            }`}
          >
            {roiMetrics.roiPct > 0 ? 'Profitable' : roiMetrics.roiPct < 0 ? 'Negative' : 'Break-even'}
          </span>
        )}
      </div>

      {roiMetrics.roiPct == null ? (
        <div className="text-sm text-slate-500 dark:text-slate-400 mt-2">
          ROI appears once you have a settled bet with a stake.
        </div>
      ) : (
        <div className="mt-2.5">
          <div className="flex items-baseline justify-between gap-2 flex-wrap">
            <span
              className={`text-3xl font-extrabold tracking-tight font-mono-num ${
                roiMetrics.roiPct >= 0
                  ? 'text-emerald-600 dark:text-emerald-400'
                  : 'text-rose-600 dark:text-rose-400'
              }`}
            >
              {roiMetrics.roiPct >= 0 ? '+' : ''}
              {roiMetrics.roiPct.toFixed(1)}%
            </span>
            <span className="text-xs text-slate-500 dark:text-slate-400 font-mono-num">
              {roiMetrics.netProfit >= 0 ? '+' : ''}
              {fmtMoney(roiMetrics.netProfit)} net on {fmtMoney(roiMetrics.totalStaked)} staked
            </span>
          </div>

          <div className="mt-2.5">
            <div className="h-2 w-full rounded-full bg-slate-100 dark:bg-slate-800 overflow-hidden">
              <div
                className={`h-full rounded-full transition-all duration-500 ${
                  roiMetrics.roiPct >= 0 ? 'bg-emerald-500' : 'bg-rose-500'
                }`}
                style={{
                  width: `${Math.min(
                    100,
                    Math.max(
                      4,
                      roiMetrics.totalStaked > 0
                        ? (roiMetrics.totalReturned / (roiMetrics.totalStaked * 1.5)) * 100
                        : 0
                    )
                  )}%`,
                }}
              />
            </div>
            <div className="flex items-center justify-between text-[11px] text-slate-500 dark:text-slate-400 mt-1">
              <span>
                {roiMetrics.decidedCount} decided bet{roiMetrics.decidedCount === 1 ? '' : 's'}
                {roiMetrics.voidedCount > 0 ? ` · ${roiMetrics.voidedCount} void excluded` : ''}
              </span>
              <span>Profit ÷ total staked</span>
            </div>
          </div>

          <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 mt-3.5 pt-3 border-t border-slate-100 dark:border-slate-800 text-sm">
            <div>
              <div className="text-xs text-slate-500 dark:text-slate-400">Total staked</div>
              <div className="font-bold text-slate-900 dark:text-white font-mono-num">
                {fmtMoney(roiMetrics.totalStaked)}
              </div>
            </div>
            <div>
              <div className="text-xs text-slate-500 dark:text-slate-400">Total returned</div>
              <div className="font-bold text-slate-900 dark:text-white font-mono-num">
                {fmtMoney(roiMetrics.totalReturned)}
              </div>
            </div>
            <div>
              <div className="text-xs text-slate-500 dark:text-slate-400">Win rate</div>
              <div className="font-bold text-slate-900 dark:text-white font-mono-num">
                {roiMetrics.winRatePct != null
                  ? `${roiMetrics.winRatePct.toFixed(0)}% (${roiMetrics.wonCount}/${roiMetrics.decidedCount})`
                  : '-'}
              </div>
            </div>
            <div>
              <div className="text-xs text-slate-500 dark:text-slate-400">Avg win odds</div>
              <div className="font-bold text-slate-900 dark:text-white font-mono-num">
                {roiMetrics.avgWinOdds != null ? `$${roiMetrics.avgWinOdds.toFixed(2)}` : '-'}
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );

  const confidenceCard = confRows && (
    <div className="rounded-2xl bg-white dark:bg-[#141922] border border-slate-200 dark:border-slate-800 p-4">
      <div className="text-xs font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400 mb-2">
        By confidence
      </div>
      {confRows.map((r) => (
        <div
          key={r.name}
          className="flex items-center justify-between py-2.5 border-t border-slate-100 dark:border-slate-800"
        >
          <div>
            <div className="font-semibold text-sm text-slate-900 dark:text-white">{r.name} confidence</div>
            <div className="text-xs text-slate-500 dark:text-slate-400">
              {r.n} bets · {r.w} won
            </div>
          </div>
          <div className="text-right font-mono-num">
            <div className="font-bold text-sm text-slate-900 dark:text-white">{r.pct}%</div>
            {r.st > 0 && <div className="text-xs text-slate-500 dark:text-slate-400">ROI {r.roi.toFixed(0)}%</div>}
          </div>
        </div>
      ))}
      <div className="text-xs text-slate-500 dark:text-slate-400 mt-2">
        Checks whether the page&apos;s confidence rating predicts your results.
      </div>
    </div>
  );

  if (!legs.length) {
    return (
      <div className="space-y-3">
        {balanceCard}
        {roiCard}
        {confidenceCard}
        <div className="rounded-2xl bg-white dark:bg-[#141922] border border-slate-200 dark:border-slate-800 p-4 text-sm text-slate-500 dark:text-slate-400">
          Leg stats appear once some of your legs have results. Tap Check results after your games.
        </div>
      </div>
    );
  }

  const bandLabel = (l: SavedLeg) =>
    l.odds < 1.4 ? '$1.20 to $1.39' : l.odds < 1.7 ? '$1.40 to $1.69' : '$1.70 and over';

  const kl = legs.filter((l) => l.k != null && l.m != null);
  const KL = ['Under 6 in a row', '6 to 9 in a row', '10 to 14 in a row', '15 or more'];
  const ML = ['Margin under 1.15x', '1.15x to 1.39x', '1.4x to 1.79x', '1.8x and over'];
  const ki = (l: SavedLeg) => ((l.k ?? 0) < 6 ? 0 : (l.k ?? 0) < 10 ? 1 : (l.k ?? 0) < 15 ? 2 : 3);
  const mi = (l: SavedLeg) => ((l.m ?? 0) < 1.15 ? 0 : (l.m ?? 0) < 1.4 ? 1 : (l.m ?? 0) < 1.8 ? 2 : 3);

  const byStat = groupBy(
    legs,
    (l) => l.stat,
    (l) => l.stat
  ).sort((a, b) => b.a.n - a.a.n);

  const byOdds = groupBy(legs, bandLabel, bandLabel).sort((a, b) => a.l.localeCompare(b.l));

  const byStreak = groupBy(
    kl,
    (l) => String(ki(l)),
    (l) => KL[ki(l)]
  ).sort((a, b) => KL.indexOf(a.l) - KL.indexOf(b.l));

  const byMargin = groupBy(
    kl,
    (l) => String(mi(l)),
    (l) => ML[mi(l)]
  ).sort((a, b) => ML.indexOf(a.l) - ML.indexOf(b.l));

  const players = groupBy(
    legs,
    (l) => `${l.pid}|${l.stat}`,
    (l) => `${l.name} · ${l.stat}`
  )
    .filter((g) => g.a.n >= 2)
    .sort((a, b) => b.a.n - a.a.n)
    .slice(0, 30);

  return (
    <div className="space-y-3">
      {balanceCard}
      {roiCard}

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-3">
        <div className="rounded-2xl bg-white dark:bg-[#141922] border border-slate-200 dark:border-slate-800 p-4">
          <div className="text-xs font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400 mb-2">
            All legs
          </div>
          {renderAggRow('Every settled leg', aggregate(legs))}
          {missSummaryLine && (
            <div className="pt-2.5 mt-1 border-t border-slate-100 dark:border-slate-800 text-xs text-slate-600 dark:text-slate-300 font-mono-num">
              {missSummaryLine}
            </div>
          )}
        </div>

        <div className="rounded-2xl bg-white dark:bg-[#141922] border border-slate-200 dark:border-slate-800 p-4">
          <div className="text-xs font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400 mb-2">
            What your results suggest
          </div>
          {!insights.bad.length && !insights.good.length ? (
            <div className="text-sm text-slate-500 dark:text-slate-400">
              Needs about 8 settled legs in a group (4 for a single player) before it can say anything. The page will
              start skipping legs that keep losing for you.
            </div>
          ) : (
            <div>
              {insights.bad.slice(0, 5).map((x) => (
                <div key={x.k} className="py-2.5 border-t border-slate-100 dark:border-slate-800 text-sm">
                  <div>
                    ⚠️ <strong>Consider skipping:</strong> {x.lab}
                  </div>
                  <div className="text-xs text-slate-500 dark:text-slate-400 font-mono-num">
                    hit {x.hit}% vs {x.imp}% expected · {x.n} legs
                  </div>
                </div>
              ))}
              {insights.good.slice(0, 4).map((x) => (
                <div key={x.k} className="py-2.5 border-t border-slate-100 dark:border-slate-800 text-sm">
                  <div>
                    ✅ <strong>Working well:</strong> {x.lab}
                  </div>
                  <div className="text-xs text-slate-500 dark:text-slate-400 font-mono-num">
                    hit {x.hit}% vs {x.imp}% expected · {x.n} legs
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-3">
        {priceCheck && (
          <div className="rounded-2xl bg-white dark:bg-[#141922] border border-slate-200 dark:border-slate-800 p-4">
            <div className="text-xs font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400">
              Price check
            </div>
            <div className="mt-2 text-sm text-slate-900 dark:text-white">
              <strong className="font-mono-num">{priceCheck.pct}%</strong> of the simple multiply
              <div className="text-xs text-slate-500 dark:text-slate-400 mt-1 font-mono-num">
                {priceCheck.n} bet{priceCheck.n > 1 ? 's' : ''} · simple price avg ${priceCheck.ca.toFixed(2)} ·
                Sportsbet avg ${priceCheck.ac.toFixed(2)}
                {priceCheck.n < 3 ? ' · needs 3 bets before the page adjusts for it' : ''}
              </div>
            </div>
          </div>
        )}
        {confidenceCard}
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-3">
        <div className="rounded-2xl bg-white dark:bg-[#141922] border border-slate-200 dark:border-slate-800 p-4">
          <div className="text-xs font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400 mb-2">
            By stat
          </div>
          {byStat.map((g) => renderAggRow(g.l, g.a))}
        </div>

        <div className="rounded-2xl bg-white dark:bg-[#141922] border border-slate-200 dark:border-slate-800 p-4">
          <div className="text-xs font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400 mb-2">
            By leg odds
          </div>
          {byOdds.map((g) => renderAggRow(g.l, g.a))}
        </div>
      </div>

      {kl.length ? (
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-3">
          <div className="rounded-2xl bg-white dark:bg-[#141922] border border-slate-200 dark:border-slate-800 p-4">
            <div className="text-xs font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400 mb-2">
              By streak length
            </div>
            {byStreak.map((g) => renderAggRow(g.l, g.a))}
          </div>
          <div className="rounded-2xl bg-white dark:bg-[#141922] border border-slate-200 dark:border-slate-800 p-4">
            <div className="text-xs font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400 mb-2">
              By margin
            </div>
            {byMargin.map((g) => renderAggRow(g.l, g.a))}
          </div>
        </div>
      ) : (
        <div className="rounded-2xl bg-white dark:bg-[#141922] border border-slate-200 dark:border-slate-800 p-4">
          <div className="text-xs font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400">
            Streak and margin
          </div>
          <div className="text-sm text-slate-500 dark:text-slate-400 mt-2">
            This fills in once bets saved after this update are settled. It will show whether longer streaks and bigger
            margins really win more for you.
          </div>
        </div>
      )}

      <div className="rounded-2xl bg-white dark:bg-[#141922] border border-slate-200 dark:border-slate-800 p-4">
        <div className="text-xs font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400 mb-2">
          Players you have bet on twice or more
        </div>
        {players.length ? (
          players.map((g) => renderAggRow(g.l, g.a, g.a.n >= 4 && g.a.edge < -0.1 ? 'Avoid?' : undefined))
        ) : (
          <div className="text-sm text-slate-500 dark:text-slate-400">
            Nothing yet. Players show here after 2 settled legs.
          </div>
        )}
      </div>

      <p className="text-xs text-slate-500 dark:text-slate-400 px-1">
        &quot;vs odds&quot; is your hit rate minus the chance the bookmaker odds imply. Above zero means you are
        beating the price. Small samples are noisy, so treat anything under about 20 legs as a hint, not a rule.
      </p>
    </div>
  );
};
