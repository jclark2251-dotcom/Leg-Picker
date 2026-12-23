import React, { useMemo, useState } from 'react';
import { ChevronRight, Database, Download, RefreshCw } from 'lucide-react';
import { ApiMetricsSnapshot, SavedBet, SavedLeg, ShadowLegLog } from '../types';
import {
  computeInsights,
  getBankrollTimeline,
  getRunStats,
  getSettledSorted,
  plOf,
} from '../lib/analytics';
import { addDays, auDay, fmtAuTimestamp } from '../lib/dates';
import { buildMissSummaryLine } from '../lib/missReview';
import {
  AnalyticsDateFilter,
  computeActualBettingReport,
  computeShadowPerformanceReport,
  MIN_RELIABLE_SAMPLE,
} from '../lib/performanceAnalytics';
import { getStartingBankroll } from '../lib/storage';
import type { GameDaySyncReport } from '../lib/gameDaySync';
import { BankrollChart } from '../components/BankrollChart';
import { GameDaySyncPanel } from '../components/GameDaySyncPanel';

interface StatsScreenProps {
  bets: SavedBet[];
  shadowLogs?: ShadowLegLog[];
  apiMetrics?: ApiMetricsSnapshot | null;
  isDark?: boolean;
  onExportShadowLog?: () => void;
  onRefreshApiMetrics?: () => void;
  refreshingQuota?: boolean;
  quotaRefreshMsg?: string | null;
  onRefreshQuota?: () => void;
  syncReport?: GameDaySyncReport;
  syncDay?: string;
  onSelectSyncDay?: (day: string) => void;
  syncingDayData?: boolean;
  settling?: boolean;
  onRecheckSyncDay?: () => void;
  onOpenStatsLab?: () => void;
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
  const imp = arr.reduce((t, l) => t + (l.odds > 0 ? 1 / l.odds : 0), 0) / n;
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

export const StatsScreen: React.FC<StatsScreenProps> = ({
  bets,
  shadowLogs = [],
  apiMetrics,
  isDark,
  onExportShadowLog,
  onRefreshApiMetrics,
  refreshingQuota = false,
  quotaRefreshMsg = null,
  onRefreshQuota,
  syncReport,
  syncDay,
  onSelectSyncDay,
  syncingDayData = false,
  settling = false,
  onRecheckSyncDay,
  onOpenStatsLab,
}) => {
  const [viewMode, setViewMode] = useState<'placed' | 'shadow' | 'sync'>('placed');
  const [range, setRange] = useState<AnalyticsDateFilter>('all');

  const settledBets = useMemo(() => getSettledSorted(bets), [bets]);
  const timeline = useMemo(() => getBankrollTimeline(bets), [bets]);
  const runStats = useMemo(() => getRunStats(settledBets), [settledBets]);
  const insights = useMemo(() => computeInsights(bets), [bets]);
  const actualReport = useMemo(() => computeActualBettingReport(bets, range), [bets, range]);
  const shadowReport = useMemo(
    () => computeShadowPerformanceReport(shadowLogs, range),
    [shadowLogs, range]
  );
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
        return {
          name,
          n: a.length,
          w,
          pct: decided.length ? Math.round((100 * w) / decided.length) : 0,
          st,
          roi: st ? (pl / st) * 100 : 0,
        };
      })
      .filter((v): v is NonNullable<typeof v> => Boolean(v));
  }, [settledBets]);

  const fmtMoney = (v: number) => `${v < 0 ? '-' : ''}$${Math.abs(v).toFixed(2)}`;
  const fmtPct = (v: number | null, decimals = 1) => (v == null ? '—' : `${v.toFixed(decimals)}%`);
  const fmtSignedPct = (v: number | null, decimals = 1) =>
    v == null ? '—' : `${v >= 0 ? '+' : ''}${v.toFixed(decimals)}%`;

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

  const rangeFilterButtons = (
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
  );

  const syncDotClass = !syncReport
    ? 'bg-slate-400'
    : syncReport.overallStatus === 'complete'
      ? 'bg-emerald-500'
      : syncReport.overallStatus === 'sync_error'
        ? 'bg-rose-500'
        : syncReport.overallStatus === 'games_in_progress'
          ? 'bg-sky-500'
          : syncReport.overallStatus === 'games_scheduled'
            ? 'bg-slate-400'
            : 'bg-amber-500';

  const topControlsBar = (
    <div className="space-y-2">
      <div className="rounded-2xl bg-white dark:bg-[#141922] border border-slate-200 dark:border-slate-800 p-2.5 flex items-center justify-between gap-2 flex-wrap">
        <div className="flex bg-[#f4f5f8] dark:bg-[#0b0e14] rounded-xl p-1 gap-1 border border-slate-200 dark:border-slate-800 flex-wrap">
          <button
            type="button"
            onClick={() => setViewMode('placed')}
            className={`px-3 py-1.5 rounded-lg text-xs font-bold transition-colors ${
              viewMode === 'placed'
                ? 'bg-white dark:bg-[#141922] text-slate-900 dark:text-white shadow-xs'
                : 'text-slate-500 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'
            }`}
          >
            Placed Bets ({actualReport.multisPlaced})
          </button>
          <button
            type="button"
            onClick={() => setViewMode('shadow')}
            className={`px-3 py-1.5 rounded-lg text-xs font-bold transition-colors ${
              viewMode === 'shadow'
                ? 'bg-white dark:bg-[#141922] text-slate-900 dark:text-white shadow-xs'
                : 'text-slate-500 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'
            }`}
          >
            Shadow Log ({shadowReport.totalSelections})
          </button>
          <button
            type="button"
            onClick={() => setViewMode('sync')}
            className={`px-3 py-1.5 rounded-lg text-xs font-bold transition-colors inline-flex items-center gap-1.5 ${
              viewMode === 'sync'
                ? 'bg-white dark:bg-[#141922] text-slate-900 dark:text-white shadow-xs'
                : 'text-slate-500 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'
            }`}
          >
            <span className={`w-2 h-2 rounded-full ${syncDotClass}`} />
            <span>Game Day Sync</span>
          </button>
        </div>
        {viewMode !== 'sync' && rangeFilterButtons}
      </div>

      {viewMode !== 'sync' && syncReport && (
        <button
          type="button"
          onClick={() => setViewMode('sync')}
          className="w-full rounded-xl bg-white dark:bg-[#141922] border border-slate-200 dark:border-slate-800 px-3 py-2 flex items-center justify-between gap-2 text-left hover:border-slate-300 dark:hover:border-slate-700 transition-colors"
        >
          <div className="flex items-center gap-2 min-w-0">
            <span className={`w-2 h-2 rounded-full shrink-0 ${syncDotClass}`} />
            <span className="text-xs font-bold text-slate-900 dark:text-white truncate">
              {syncReport.day}: {syncReport.overallLabel}
            </span>
            <span className="text-xs text-slate-500 dark:text-slate-400 truncate hidden sm:inline">
              · {syncReport.summary.gamesCompleted}/{syncReport.summary.totalGamesScheduled} games final ·{' '}
              {syncReport.summary.settledShadowSelections}/{syncReport.summary.totalShadowSelections} shadow ·{' '}
              {syncReport.summary.actualBetsSettled}/{syncReport.summary.actualBetsTotal} bets
            </span>
          </div>
          <span className="text-[11px] font-bold text-slate-500 dark:text-slate-400 shrink-0">
            Inspect →
          </span>
        </button>
      )}

      {onOpenStatsLab && (
        <button
          type="button"
          onClick={onOpenStatsLab}
          className="w-full min-h-[48px] rounded-2xl bg-white dark:bg-[#141922] border border-slate-200 dark:border-slate-800 px-3.5 py-2.5 flex items-center justify-between gap-3 text-left hover:border-[#ff5a1f] active:scale-[0.99] transition-all"
        >
          <div className="flex items-center gap-2.5 min-w-0">
            <Database className="w-4 h-4 text-[#ff5a1f] shrink-0" />
            <div className="min-w-0">
              <span className="text-xs font-bold text-slate-900 dark:text-white">Stats Lab</span>
              <span className="text-xs text-slate-500 dark:text-slate-400 ml-1.5">
                Historical NBA overview
              </span>
            </div>
          </div>
          <span className="text-xs font-semibold text-slate-500 dark:text-slate-400 inline-flex items-center gap-1 shrink-0">
            <span>Open</span>
            <ChevronRight className="w-4 h-4 text-slate-400" />
          </span>
        </button>
      )}
    </div>
  );

  const latestVal = timeline[timeline.length - 1]?.v ?? bank;
  const periodEndVal = chartData.length ? chartData[chartData.length - 1].v : latestVal;
  const periodNet = periodEndVal - chartBaseline;
  const periodGrowthPct = chartBaseline > 0 ? (periodNet / chartBaseline) * 100 : null;

  const balanceCard = (
    <div className="rounded-2xl bg-white dark:bg-[#141922] border border-slate-200 dark:border-slate-800 p-4">
      <div className="flex items-center justify-between gap-2 flex-wrap">
        <div className="text-xs font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400">
          Bankroll growth over time
        </div>
        <span className="text-[11px] font-medium text-slate-500 dark:text-slate-400">
          Actual placed bets only
        </span>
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

  const actualBettingCard = (
    <div className="rounded-2xl bg-white dark:bg-[#141922] border border-slate-200 dark:border-slate-800 p-4 space-y-3">
      <div className="flex items-center justify-between gap-2 flex-wrap">
        <div>
          <div className="text-xs font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400">
            Actual Betting Performance
          </div>
          {actualReport.dateRange.earliest && (
            <div className="text-[11px] font-mono-num text-slate-500 dark:text-slate-400 mt-0.5">
              {actualReport.dateRange.earliest} to {actualReport.dateRange.latest}
            </div>
          )}
        </div>
        {actualReport.roiPct != null && (
          <span
            className={`text-[11px] font-bold px-2 py-0.5 rounded-md ${
              actualReport.roiPct > 0
                ? 'bg-emerald-500/12 text-emerald-700 dark:text-emerald-300'
                : actualReport.roiPct < 0
                  ? 'bg-rose-500/12 text-rose-700 dark:text-rose-300'
                  : 'bg-slate-500/12 text-slate-600 dark:text-slate-300'
            }`}
          >
            {actualReport.roiPct > 0 ? 'Profitable' : actualReport.roiPct < 0 ? 'Negative' : 'Break-even'}
          </span>
        )}
      </div>

      {actualReport.multisPlaced === 0 ? (
        <div className="text-sm text-slate-500 dark:text-slate-400">
          No placed multis in this timeframe. Shadow selections are tracked separately under Shadow Log.
        </div>
      ) : (
        <>
          <div className="flex items-baseline justify-between gap-2 flex-wrap">
            <span
              className={`text-3xl font-extrabold tracking-tight font-mono-num ${
                actualReport.roiPct == null
                  ? 'text-slate-900 dark:text-white'
                  : actualReport.roiPct >= 0
                    ? 'text-emerald-600 dark:text-emerald-400'
                    : 'text-rose-600 dark:text-rose-400'
              }`}
            >
              {actualReport.roiPct == null
                ? '—'
                : `${actualReport.roiPct >= 0 ? '+' : ''}${actualReport.roiPct.toFixed(1)}% ROI`}
            </span>
            <span className="text-xs text-slate-500 dark:text-slate-400 font-mono-num">
              {actualReport.netProfit >= 0 ? '+' : ''}
              {fmtMoney(actualReport.netProfit)} net on {fmtMoney(actualReport.totalStakeSettled)} decided stake
            </span>
          </div>

          <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 pt-3 border-t border-slate-100 dark:border-slate-800 text-sm">
            <div>
              <div className="text-xs text-slate-500 dark:text-slate-400">Multis placed</div>
              <div className="font-bold text-slate-900 dark:text-white font-mono-num">
                {actualReport.multisPlaced}
              </div>
              <div className="text-[11px] text-slate-500 dark:text-slate-400 font-mono-num">
                {actualReport.wonCount}W · {actualReport.lostCount}L
                {actualReport.voidCount > 0 ? ` · ${actualReport.voidCount}V` : ''}
                {actualReport.pendingCount > 0 ? ` · ${actualReport.pendingCount}P` : ''}
              </div>
            </div>
            <div>
              <div className="text-xs text-slate-500 dark:text-slate-400">Total staked</div>
              <div className="font-bold text-slate-900 dark:text-white font-mono-num">
                {fmtMoney(actualReport.totalStakeAllPlaced)}
              </div>
              <div className="text-[11px] text-slate-500 dark:text-slate-400 font-mono-num">
                {actualReport.pendingRisk > 0
                  ? `${fmtMoney(actualReport.pendingRisk)} pending`
                  : `${fmtMoney(actualReport.totalStakeSettled)} settled`}
              </div>
            </div>
            <div>
              <div className="text-xs text-slate-500 dark:text-slate-400">Total returns</div>
              <div className="font-bold text-slate-900 dark:text-white font-mono-num">
                {fmtMoney(actualReport.totalReturns)}
              </div>
              <div className="text-[11px] text-slate-500 dark:text-slate-400 font-mono-num">
                Multi win {fmtPct(actualReport.winRatePct, 0)}
              </div>
            </div>
            <div>
              <div className="text-xs text-slate-500 dark:text-slate-400">Avg multi / legs</div>
              <div className="font-bold text-slate-900 dark:text-white font-mono-num">
                {actualReport.avgMultiOdds != null ? `$${actualReport.avgMultiOdds.toFixed(2)}` : '—'}
              </div>
              <div className="text-[11px] text-slate-500 dark:text-slate-400 font-mono-num">
                {actualReport.avgLegsPerMulti != null
                  ? `${actualReport.avgLegsPerMulti.toFixed(1)} legs avg`
                  : '—'}
              </div>
            </div>
          </div>

          <div className="pt-3 border-t border-slate-100 dark:border-slate-800">
            <div className="flex items-center justify-between text-xs mb-1.5">
              <span className="font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400">
                Individual Leg Performance (Placed)
              </span>
              <span className="font-mono-num font-bold text-slate-900 dark:text-white">
                {fmtPct(actualReport.legPerformance.hitRatePct)} ({actualReport.legPerformance.hits}/
                {actualReport.legPerformance.decided})
              </span>
            </div>
            <div className="text-[11px] font-mono-num text-slate-500 dark:text-slate-400 mb-2">
              {actualReport.legPerformance.totalLegs} legs · {actualReport.legPerformance.hits} Hit ·{' '}
              {actualReport.legPerformance.misses} Miss · {actualReport.legPerformance.voids} Void ·{' '}
              {actualReport.legPerformance.pending} Pending (Hit rate excludes Pending & Void)
            </div>
            <div className="grid grid-cols-2 sm:grid-cols-3 gap-2">
              {actualReport.byMarket
                .filter((m) => m.total > 0)
                .map((m) => (
                  <div
                    key={m.stat}
                    className="rounded-xl bg-[#f4f5f8] dark:bg-[#0b0e14] border border-slate-200/80 dark:border-slate-800 px-2.5 py-2 text-xs"
                  >
                    <div className="flex items-center justify-between gap-1">
                      <span className="font-bold text-slate-900 dark:text-white">{m.stat}</span>
                      <span className="font-mono-num font-bold text-slate-900 dark:text-white">
                        {fmtPct(m.hitRatePct)}
                      </span>
                    </div>
                    <div className="text-[11px] font-mono-num text-slate-500 dark:text-slate-400 mt-0.5">
                      {m.hits}/{m.decided} decided
                      {m.smallSample ? ' · small' : ''}
                    </div>
                  </div>
                ))}
            </div>
          </div>

          {actualReport.validationIssuesCount > 0 && (
            <div className="rounded-xl bg-rose-500/10 border border-rose-500/30 px-3 py-2 text-xs text-rose-700 dark:text-rose-300">
              {actualReport.validationIssuesCount} data integrity check(s):{' '}
              {actualReport.validationSampleMessages.join(' · ')}
            </div>
          )}
        </>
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

  const shadowLogSection = (
    <div className="space-y-3">
      {/* Header & Overall Shadow Performance */}
      <div className="rounded-2xl bg-white dark:bg-[#141922] border border-slate-200 dark:border-slate-800 p-4 space-y-3">
        <div className="flex items-start justify-between gap-2 flex-wrap">
          <div>
            <div className="text-xs font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400">
              Shadow Selection Performance
            </div>
            <div className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
              All generated selections tracked independently of actual placed stakes.
              {shadowReport.dateRange.earliest
                ? ` ${shadowReport.dateRange.earliest} to ${shadowReport.dateRange.latest}.`
                : ''}
            </div>
          </div>
          {onExportShadowLog && (
            <button
              type="button"
              onClick={onExportShadowLog}
              disabled={shadowLogs.length === 0}
              className="min-h-[34px] px-3 rounded-xl bg-[#ff5a1f] text-white text-xs font-bold inline-flex items-center gap-1.5 disabled:opacity-50"
            >
              <Download className="w-3.5 h-3.5" />
              <span>Export CSV</span>
            </button>
          )}
        </div>

        {shadowReport.totalSelections === 0 ? (
          <div className="text-sm text-slate-500 dark:text-slate-400">
            No shadow selections recorded in this timeframe yet. Analyse a game to log selections.
          </div>
        ) : (
          <>
            <div className="flex items-baseline justify-between gap-2 flex-wrap">
              <div>
                <span className="text-3xl font-extrabold tracking-tight font-mono-num text-slate-900 dark:text-white">
                  {fmtPct(shadowReport.hitRatePct)}
                </span>
                <span className="ml-2 text-xs text-slate-500 dark:text-slate-400 font-mono-num">
                  settled hit rate ({shadowReport.hits}/{shadowReport.decided}, excl. Void & Pending)
                </span>
              </div>
              <span className="text-[11px] font-mono-num px-2 py-0.5 rounded-md bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300">
                {shadowReport.totalSelections} total selections
              </span>
            </div>

            <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5 pt-2 border-t border-slate-100 dark:border-slate-800 text-xs">
              <div className="rounded-xl bg-[#f4f5f8] dark:bg-[#0b0e14] p-2.5">
                <div className="text-slate-500 dark:text-slate-400">Outcomes</div>
                <div className="font-bold font-mono-num text-slate-900 dark:text-white mt-0.5">
                  {shadowReport.hits}H · {shadowReport.misses}M
                </div>
                <div className="text-[11px] font-mono-num text-slate-500 dark:text-slate-400">
                  {shadowReport.voids} Void · {shadowReport.pending} Pending
                </div>
              </div>
              <div className="rounded-xl bg-[#f4f5f8] dark:bg-[#0b0e14] p-2.5">
                <div className="text-slate-500 dark:text-slate-400">Offer coverage</div>
                <div className="font-bold font-mono-num text-slate-900 dark:text-white mt-0.5">
                  {fmtPct(shadowReport.offerCoveragePct)}
                </div>
                <div className="text-[11px] font-mono-num text-slate-500 dark:text-slate-400">
                  {shadowReport.offeredCount} offered / {shadowReport.marketCheckedCount} checked
                </div>
              </div>
              <div className="rounded-xl bg-[#f4f5f8] dark:bg-[#0b0e14] p-2.5">
                <div className="text-slate-500 dark:text-slate-400">Price availability</div>
                <div className="font-bold font-mono-num text-slate-900 dark:text-white mt-0.5">
                  {fmtPct(shadowReport.priceAvailabilityPct)}
                </div>
                <div className="text-[11px] font-mono-num text-slate-500 dark:text-slate-400">
                  {shadowReport.pricedCount} priced · {shadowReport.unpricedCount} unpriced
                </div>
              </div>
              <div className="rounded-xl bg-[#f4f5f8] dark:bg-[#0b0e14] p-2.5">
                <div className="text-slate-500 dark:text-slate-400">Build → Placed</div>
                <div className="font-bold font-mono-num text-slate-900 dark:text-white mt-0.5">
                  {shadowReport.eligibleCount} elig · {shadowReport.includedInMultiCount} multi
                </div>
                <div className="text-[11px] font-mono-num text-slate-500 dark:text-slate-400">
                  {shadowReport.placedCount} placed ({shadowReport.excludedByHistoryCount} hist excl.)
                </div>
              </div>
            </div>

            {shadowReport.topExclusionReasons.length > 0 && (
              <div className="pt-2 border-t border-slate-100 dark:border-slate-800">
                <div className="text-[11px] font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400 mb-1">
                  Top filter exclusions ({shadowReport.excludedCount} excluded)
                </div>
                <div className="flex flex-wrap gap-1.5">
                  {shadowReport.topExclusionReasons.map((ex) => (
                    <span
                      key={ex.reason}
                      className="text-[11px] font-mono-num px-2 py-0.5 rounded-md bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300"
                    >
                      {ex.reason} ({ex.count})
                    </span>
                  ))}
                </div>
              </div>
            )}
          </>
        )}
      </div>

      {/* By Market */}
      {shadowReport.totalSelections > 0 && (
        <div className="rounded-2xl bg-white dark:bg-[#141922] border border-slate-200 dark:border-slate-800 p-4">
          <div className="flex items-center justify-between gap-2 mb-2 flex-wrap">
            <div className="text-xs font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400">
              By Market
            </div>
            <span className="text-[11px] text-slate-500 dark:text-slate-400">
              Minimum {MIN_RELIABLE_SAMPLE} decided for reliable sample
            </span>
          </div>
          <div className="divide-y divide-slate-100 dark:divide-slate-800">
            {shadowReport.byMarket.map((m) => (
              <div
                key={m.stat}
                className={`py-2.5 flex items-center justify-between gap-2 ${
                  m.smallSample ? 'opacity-75' : ''
                }`}
              >
                <div className="min-w-0">
                  <div className="text-sm font-semibold text-slate-900 dark:text-white flex items-center gap-2 flex-wrap">
                    <span>
                      {m.label} ({m.stat})
                    </span>
                    {m.smallSample && (
                      <span className="text-[10px] font-bold px-1.5 py-0.5 rounded bg-amber-500/15 text-amber-700 dark:text-amber-300">
                        Small sample (&lt;{MIN_RELIABLE_SAMPLE})
                      </span>
                    )}
                  </div>
                  <div className="text-xs font-mono-num text-slate-500 dark:text-slate-400">
                    {m.total} sel · {m.hits}H / {m.misses}M · {m.voids}V · {m.pending}P · {m.pricedCount} priced
                  </div>
                </div>
                <div className="text-right font-mono-num shrink-0">
                  <div className="text-sm font-bold text-slate-900 dark:text-white">
                    {fmtPct(m.hitRatePct)}
                  </div>
                  <div className="text-[11px] text-slate-500 dark:text-slate-400">
                    {m.decided} decided
                  </div>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* By Odds Range + By Independent Edge Range */}
      {shadowReport.totalSelections > 0 && (
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-3">
          <div className="rounded-2xl bg-white dark:bg-[#141922] border border-slate-200 dark:border-slate-800 p-4">
            <div className="text-xs font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400 mb-1">
              By Build Odds Range
            </div>
            <div className="text-[11px] text-slate-500 dark:text-slate-400 mb-2">
              Uses pre-match build price only. Unpriced selections kept separate.
            </div>
            <div className="divide-y divide-slate-100 dark:divide-slate-800">
              {shadowReport.byPriceRange.map((b) => (
                <div key={b.key} className="py-2.5 flex items-center justify-between gap-2">
                  <div className="min-w-0">
                    <div className="text-sm font-semibold text-slate-900 dark:text-white flex items-center gap-2 flex-wrap">
                      <span>{b.label}</span>
                      {b.smallSample && (
                        <span className="text-[10px] font-bold px-1.5 py-0.5 rounded bg-amber-500/15 text-amber-700 dark:text-amber-300">
                          &lt;{MIN_RELIABLE_SAMPLE} decided
                        </span>
                      )}
                    </div>
                    <div className="text-xs font-mono-num text-slate-500 dark:text-slate-400">
                      {b.total} sel · {b.hits}H / {b.misses}M
                      {b.avgOdds != null ? ` · avg $${b.avgOdds.toFixed(2)}` : ''}
                      {b.avgImpliedPct != null ? ` (${b.avgImpliedPct.toFixed(0)}% imp)` : ''}
                    </div>
                  </div>
                  <div className="text-right font-mono-num shrink-0">
                    <div className="text-sm font-bold text-slate-900 dark:text-white">
                      {fmtPct(b.hitRatePct)}
                    </div>
                    <div className="text-[11px] text-slate-500 dark:text-slate-400">
                      {b.decided} decided
                    </div>
                  </div>
                </div>
              ))}
            </div>
          </div>

          <div className="rounded-2xl bg-white dark:bg-[#141922] border border-slate-200 dark:border-slate-800 p-4">
            <div className="text-xs font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400 mb-1">
              By Pre-Match Model Edge Range
            </div>
            <div className="text-[11px] text-slate-500 dark:text-slate-400 mb-2">
              Only records with independent pre-match modelProb + build price ({shadowReport.preMatchEdgePricedCount} rows).
              {shadowReport.avgEdgeAllPct != null && (
                <span className="font-mono-num">
                  {' '}Avg Edge: {fmtSignedPct(shadowReport.avgEdgeAllPct, 2)}
                  {shadowReport.avgEdgeHitsPct != null ? ` · Hits ${fmtSignedPct(shadowReport.avgEdgeHitsPct, 2)}` : ''}
                  {shadowReport.avgEdgeMissesPct != null ? ` · Misses ${fmtSignedPct(shadowReport.avgEdgeMissesPct, 2)}` : ''}
                </span>
              )}
              {shadowReport.legacyUnavailableEdgeCount > 0
                ? ` ${shadowReport.legacyUnavailableEdgeCount} legacy priced rows lack pre-match modelProb.`
                : ''}
            </div>
            {shadowReport.preMatchEdgePricedCount === 0 ? (
              <div className="text-xs text-slate-500 dark:text-slate-400 py-3">
                New selections after this update record pre-match modelProb separately from outcomes. Legacy rows remain preserved without invented Edge.
              </div>
            ) : (
              <div className="divide-y divide-slate-100 dark:divide-slate-800">
                {shadowReport.byEdgeRange.map((eRow) => (
                  <div key={eRow.key} className="py-2.5 flex items-center justify-between gap-2">
                    <div className="min-w-0">
                      <div className="text-sm font-semibold text-slate-900 dark:text-white flex items-center gap-2 flex-wrap">
                        <span>{eRow.label}</span>
                        {eRow.smallSample && (
                          <span className="text-[10px] font-bold px-1.5 py-0.5 rounded bg-amber-500/15 text-amber-700 dark:text-amber-300">
                            &lt;{MIN_RELIABLE_SAMPLE} decided
                          </span>
                        )}
                      </div>
                      <div className="text-xs font-mono-num text-slate-500 dark:text-slate-400">
                        {eRow.total} sel · {eRow.hits}H / {eRow.misses}M
                        {eRow.avgModelProbPct != null ? ` · model ${eRow.avgModelProbPct.toFixed(1)}%` : ''}
                        {eRow.avgImpliedPct != null ? ` vs ${eRow.avgImpliedPct.toFixed(1)}% imp` : ''}
                        {eRow.avgEdgePct != null ? ` (${fmtSignedPct(eRow.avgEdgePct, 1)} edge)` : ''}
                      </div>
                    </div>
                    <div className="text-right font-mono-num shrink-0">
                      <div className="text-sm font-bold text-slate-900 dark:text-white">
                        {fmtPct(eRow.hitRatePct)}
                      </div>
                      <div className="text-[11px] text-slate-500 dark:text-slate-400">
                        {eRow.decided} decided
                      </div>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      )}

      {/* Closing Price, CLV & Selection-Level Breakdown */}
      {shadowReport.totalSelections > 0 && (() => {
        const sDiag = shadowReport.closingDiagnostics;
        const selDenom = sDiag.inScopeTotal;
        const fmtCountPct = (n: number, denom: number) =>
          denom > 0 ? `${n} (${((n / denom) * 100).toFixed(1)}%)` : `${n}`;
        const selCapturedCount =
          sDiag.exactSameBook +
          sDiag.halfLowerSameBook +
          sDiag.bookmakerMismatch +
          sDiag.unavailable +
          sDiag.otherUntypedCaptured;
        return (
          <div className="rounded-2xl bg-white dark:bg-[#141922] border border-slate-200 dark:border-slate-800 p-4 space-y-3">
            <div className="flex items-center justify-between gap-2 flex-wrap">
              <div className="text-xs font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400">
                Closing Prices, CLV & Selection Coverage
              </div>
              <span className="text-[11px] font-mono-num text-slate-500 dark:text-slate-400">
                {shadowReport.schemaCounts.completeV2} v2 complete · {shadowReport.schemaCounts.legacyV1} legacy v1
              </span>
            </div>

            <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5 text-xs">
              <div className="rounded-xl bg-[#f4f5f8] dark:bg-[#0b0e14] p-2.5">
                <div className="text-slate-500 dark:text-slate-400">Closing coverage (in-scope)</div>
                <div className="font-bold font-mono-num text-slate-900 dark:text-white mt-0.5">
                  {selCapturedCount}/{selDenom}{' '}
                  ({selDenom > 0 ? `${((selCapturedCount / selDenom) * 100).toFixed(1)}%` : '—'})
                </div>
              </div>
              <div className="rounded-xl bg-[#f4f5f8] dark:bg-[#0b0e14] p-2.5">
                <div className="text-slate-500 dark:text-slate-400">Avg CLV (price)</div>
                <div className="font-bold font-mono-num text-slate-900 dark:text-white mt-0.5">
                  {fmtSignedPct(shadowReport.avgClvPct, 2)} ({shadowReport.clvCount})
                </div>
              </div>
              <div className="rounded-xl bg-[#f4f5f8] dark:bg-[#0b0e14] p-2.5">
                <div className="text-slate-500 dark:text-slate-400">Avg CLV (implied)</div>
                <div className="font-bold font-mono-num text-slate-900 dark:text-white mt-0.5">
                  {fmtSignedPct(shadowReport.avgClvProbDiffPct, 2)}
                </div>
              </div>
              <div className="rounded-xl bg-[#f4f5f8] dark:bg-[#0b0e14] p-2.5">
                <div className="text-slate-500 dark:text-slate-400">Validation checks</div>
                <div
                  className={`font-bold font-mono-num mt-0.5 ${
                    shadowReport.validationIssuesCount === 0
                      ? 'text-emerald-600 dark:text-emerald-400'
                      : 'text-rose-600 dark:text-rose-400'
                  }`}
                >
                  {shadowReport.validationIssuesCount === 0
                    ? 'All invariants passed'
                    : `${shadowReport.validationIssuesCount} issue(s)`}
                </div>
              </div>
            </div>

            <div className="grid grid-cols-2 sm:grid-cols-3 gap-2 text-[11px] font-mono-num pt-1 border-t border-slate-100 dark:border-slate-800">
              <div className="flex items-center justify-between gap-2 text-slate-600 dark:text-slate-300">
                <span>Exact same-book</span>
                <span className="font-bold text-slate-900 dark:text-white">{fmtCountPct(sDiag.exactSameBook, selDenom)}</span>
              </div>
              <div className="flex items-center justify-between gap-2 text-slate-600 dark:text-slate-300">
                <span>0.5-lower same-book</span>
                <span className="font-bold text-slate-900 dark:text-white">{fmtCountPct(sDiag.halfLowerSameBook, selDenom)}</span>
              </div>
              <div className="flex items-center justify-between gap-2 text-slate-600 dark:text-slate-300">
                <span>Bookmaker mismatch</span>
                <span className="font-bold text-slate-900 dark:text-white">{fmtCountPct(sDiag.bookmakerMismatch, selDenom)}</span>
              </div>
              <div className="flex items-center justify-between gap-2 text-slate-600 dark:text-slate-300">
                <span>Line unavailable at close</span>
                <span className="font-bold text-slate-900 dark:text-white">{fmtCountPct(sDiag.unavailable, selDenom)}</span>
              </div>
              <div className="flex items-center justify-between gap-2 text-slate-600 dark:text-slate-300">
                <span>Awaiting closing window</span>
                <span className="font-bold text-slate-900 dark:text-white">{fmtCountPct(sDiag.pendingOrNoCloseYet, selDenom)}</span>
              </div>
              <div className="flex items-center justify-between gap-2 text-slate-600 dark:text-slate-300">
                <span>Passed window (no snap)</span>
                <span className="font-bold text-slate-900 dark:text-white">{fmtCountPct(sDiag.snapshotMissing, selDenom)}</span>
              </div>
              <div className="flex items-center justify-between gap-2 text-slate-600 dark:text-slate-300">
                <span>Monthly quota exhausted</span>
                <span className="font-bold text-slate-900 dark:text-white">{fmtCountPct(sDiag.monthlyQuotaExhausted, selDenom)}</span>
              </div>
              <div className="flex items-center justify-between gap-2 text-slate-600 dark:text-slate-300">
                <span>Delegated auth stale</span>
                <span className="font-bold text-slate-900 dark:text-white">{fmtCountPct(sDiag.delegatedAuthStale, selDenom)}</span>
              </div>
              <div className="flex items-center justify-between gap-2 text-slate-600 dark:text-slate-300">
                <span>Firestore key failed</span>
                <span className="font-bold text-slate-900 dark:text-white">{fmtCountPct(sDiag.firestoreKeyLookupFailed, selDenom)}</span>
              </div>
              {sDiag.otherApiErrors > 0 && (
                <div className="flex items-center justify-between gap-2 text-slate-600 dark:text-slate-300">
                  <span>Other API errors</span>
                  <span className="font-bold text-slate-900 dark:text-white">{fmtCountPct(sDiag.otherApiErrors, selDenom)}</span>
                </div>
              )}
              {sDiag.otherUntypedCaptured > 0 && (
                <div className="flex items-center justify-between gap-2 text-slate-600 dark:text-slate-300">
                  <span>Other captured</span>
                  <span className="font-bold text-slate-900 dark:text-white">{fmtCountPct(sDiag.otherUntypedCaptured, selDenom)}</span>
                </div>
              )}
              {sDiag.startedBeforeWatchedCount > 0 && (
                <div className="flex items-center justify-between gap-2 text-slate-500 dark:text-slate-400">
                  <span>Started before watched (excl.)</span>
                  <span className="font-bold">{sDiag.startedBeforeWatchedCount}</span>
                </div>
              )}
            </div>

            {shadowReport.schemaCounts.legacyClearedEdgeCount > 0 && (
              <div className="text-[11px] text-slate-500 dark:text-slate-400">
                Preserved {shadowReport.schemaCounts.legacyV1} historical records; cleared {shadowReport.schemaCounts.legacyClearedEdgeCount} legacy outcome-leaked Edge value(s) rather than fabricating pre-match probabilities.
              </div>
            )}

            {shadowReport.validationIssuesCount > 0 && (
              <div className="rounded-xl bg-rose-500/10 border border-rose-500/30 px-3 py-2 text-xs text-rose-700 dark:text-rose-300">
                {shadowReport.validationSampleMessages.join(' · ')}
              </div>
            )}
          </div>
        );
      })()}

      {/* Odds API Monthly Quota, Watched-Game Closing Diagnostics & Worker Polling Diagnostics */}
      {(() => {
        const q = apiMetrics?.oddsQuota;
        const b = apiMetrics?.dailyOddsBudget;
        const gDiag = b?.closingDiagnostics;
        const gDenom = gDiag?.inScopeTotal ?? 0;
        const fmtGameCountPct = (n: number) =>
          gDenom > 0 ? `${n} (${((n / gDenom) * 100).toFixed(1)}%)` : `${n}`;

        const scopeLabel =
          q?.keyScope === 'personal'
            ? 'Personal Odds API Key'
            : q?.keyScope === 'shared'
              ? 'Shared Server Key'
              : 'No Key Configured';

        const isRefreshing = refreshingQuota || quotaRefreshMsg === 'Checking...';
        const quotaStatusLabel = isRefreshing
          ? 'Refreshing...'
          : quotaRefreshMsg && quotaRefreshMsg !== 'Successfully refreshed'
            ? quotaRefreshMsg
            : !q
              ? 'Not checked yet'
              : q.quotaCacheStatus === 'unavailable'
                ? 'D1 unavailable'
                : q.keyStatus === 'delegated_auth_stale'
                  ? 'Authentication failure'
                  : q.keyStatus === 'firestore_key_lookup_failed'
                    ? 'Firestore lookup failure'
                    : q.keyStatus === 'personal_key_missing'
                      ? 'No API key'
                      : q.lastErrorCode === 'OUT_OF_USAGE_CREDITS' || q.remaining === 0
                        ? 'Monthly quota exhausted'
                        : q.lastErrorCode === 'INVALID_KEY'
                          ? 'Invalid API key'
                          : q.lastErrorCode
                            ? `Provider unavailable (${q.lastErrorCode})`
                            : q.remaining != null || q.lastSuccessAt
                              ? 'Successfully refreshed'
                              : 'Not checked yet';

        const quotaStatusTone =
          quotaStatusLabel === 'Successfully refreshed' || quotaStatusLabel === 'Healthy'
            ? 'bg-emerald-500/12 text-emerald-700 dark:text-emerald-300'
            : quotaStatusLabel === 'Not checked yet' || quotaStatusLabel === 'Unavailable'
              ? 'bg-slate-500/12 text-slate-600 dark:text-slate-300'
              : 'bg-amber-500/15 text-amber-700 dark:text-amber-300';

        const authHealthLabel =
          b?.delegatedAuthHealth === 'healthy'
            ? 'Healthy'
            : b?.delegatedAuthHealth === 'stale'
              ? 'Stale (reopen app)'
              : b?.delegatedAuthConfigured
                ? 'Healthy'
                : 'Not saved';

        return (
          <div className="space-y-3">
            {/* PART 2: Odds API Monthly Quota */}
            <div className="rounded-2xl bg-white dark:bg-[#141922] border border-slate-200 dark:border-slate-800 p-4 space-y-3">
              <div className="flex items-center justify-between gap-2 flex-wrap">
                <div>
                  <div className="text-xs font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400">
                    Odds API Monthly Quota
                  </div>
                  <div className="text-[11px] text-slate-500 dark:text-slate-400 mt-0.5 font-mono-num">
                    {scopeLabel}
                    {q?.keyLast4 ? ` · ••••${q.keyLast4}` : ''}
                  </div>
                </div>
                <div className="flex items-center gap-2">
                  <span className={`text-[11px] font-bold px-2 py-0.5 rounded-md ${quotaStatusTone}`}>
                    {quotaStatusLabel}
                  </span>
                  {(onRefreshQuota || onRefreshApiMetrics) && (
                    <button
                      type="button"
                      onClick={onRefreshQuota || onRefreshApiMetrics}
                      disabled={refreshingQuota}
                      className="text-xs font-semibold text-[#ff5a1f] inline-flex items-center gap-1.5 disabled:opacity-50"
                    >
                      <RefreshCw className={`w-3 h-3 ${refreshingQuota ? 'animate-spin' : ''}`} />
                      <span>{refreshingQuota ? 'Checking...' : 'Refresh'}</span>
                    </button>
                  )}
                </div>
              </div>

              {quotaRefreshMsg && quotaRefreshMsg !== 'Checking...' && quotaRefreshMsg !== 'Successfully refreshed' && (
                <div className="rounded-xl bg-rose-500/10 border border-rose-500/30 px-3 py-2 text-xs text-rose-700 dark:text-rose-300">
                  {quotaRefreshMsg}
                </div>
              )}

              <div className="grid grid-cols-2 sm:grid-cols-3 gap-2.5 text-xs">
                <div className="rounded-xl bg-[#f4f5f8] dark:bg-[#0b0e14] p-2.5">
                  <div className="text-slate-500 dark:text-slate-400">Monthly allowance</div>
                  <div className="font-bold font-mono-num text-slate-900 dark:text-white mt-0.5">
                    {q?.monthlyLimit != null ? q.monthlyLimit.toLocaleString() : 'Unavailable'}
                  </div>
                </div>
                <div className="rounded-xl bg-[#f4f5f8] dark:bg-[#0b0e14] p-2.5">
                  <div className="text-slate-500 dark:text-slate-400">Credits used</div>
                  <div className="font-bold font-mono-num text-slate-900 dark:text-white mt-0.5">
                    {q?.used != null ? q.used.toLocaleString() : 'Unavailable'}
                  </div>
                </div>
                <div className="rounded-xl bg-[#f4f5f8] dark:bg-[#0b0e14] p-2.5">
                  <div className="text-slate-500 dark:text-slate-400">Credits remaining</div>
                  <div className="font-bold font-mono-num text-slate-900 dark:text-white mt-0.5">
                    {q?.remaining != null ? q.remaining.toLocaleString() : 'Unavailable'}
                  </div>
                </div>
                <div className="rounded-xl bg-[#f4f5f8] dark:bg-[#0b0e14] p-2.5">
                  <div className="text-slate-500 dark:text-slate-400">Last quota check (AU)</div>
                  <div className="font-bold font-mono-num text-slate-900 dark:text-white mt-0.5 text-[11px]">
                    {fmtAuTimestamp(q?.lastCheckedAt ?? (q?.updatedAt ? q.updatedAt : null))}
                  </div>
                </div>
                <div className="rounded-xl bg-[#f4f5f8] dark:bg-[#0b0e14] p-2.5">
                  <div className="text-slate-500 dark:text-slate-400">Last successful request (AU)</div>
                  <div className="font-bold font-mono-num text-slate-900 dark:text-white mt-0.5 text-[11px]">
                    {fmtAuTimestamp(q?.lastSuccessAt)}
                  </div>
                </div>
                <div className="rounded-xl bg-[#f4f5f8] dark:bg-[#0b0e14] p-2.5">
                  <div className="text-slate-500 dark:text-slate-400">Last request cost</div>
                  <div className="font-bold font-mono-num text-slate-900 dark:text-white mt-0.5">
                    {q?.lastCost != null ? `${q.lastCost} credits` : 'Unavailable'}
                  </div>
                </div>
              </div>

              {q?.keyError && (
                <div className="rounded-xl bg-amber-500/10 border border-amber-500/30 px-3 py-2 text-xs text-amber-800 dark:text-amber-300">
                  {q.keyError}
                </div>
              )}
            </div>

            {/* PART 3: Game-Level Closing Odds Diagnostics */}
            {b && (
              <div className="rounded-2xl bg-white dark:bg-[#141922] border border-slate-200 dark:border-slate-800 p-4 space-y-3">
                <div className="flex items-center justify-between gap-2 flex-wrap">
                  <div>
                    <div className="text-xs font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400">
                      Closing Odds Diagnostics (Watched Games)
                    </div>
                    <div className="text-[11px] text-slate-500 dark:text-slate-400 mt-0.5">
                      Mutually exclusive breakdown over {gDenom} genuinely in-scope watched game(s).
                    </div>
                  </div>
                  <span className="text-xs font-bold font-mono-num text-slate-900 dark:text-white">
                    Coverage:{' '}
                    {gDiag && gDenom > 0
                      ? `${((gDiag.captured / gDenom) * 100).toFixed(1)}%`
                      : 'Unavailable'}
                  </span>
                </div>

                {gDiag ? (
                  <div className="grid grid-cols-2 sm:grid-cols-3 gap-2 text-[11px] font-mono-num">
                    <div className="flex items-center justify-between gap-2 rounded-lg bg-[#f4f5f8] dark:bg-[#0b0e14] px-2.5 py-2 text-slate-600 dark:text-slate-300">
                      <span>Successful snapshots</span>
                      <span className="font-bold text-emerald-600 dark:text-emerald-400">
                        {fmtGameCountPct(gDiag.captured)}
                      </span>
                    </div>
                    <div className="flex items-center justify-between gap-2 rounded-lg bg-[#f4f5f8] dark:bg-[#0b0e14] px-2.5 py-2 text-slate-600 dark:text-slate-300">
                      <span>Awaiting capture window</span>
                      <span className="font-bold text-slate-900 dark:text-white">
                        {fmtGameCountPct(gDiag.awaitingWindow)}
                      </span>
                    </div>
                    <div className="flex items-center justify-between gap-2 rounded-lg bg-[#f4f5f8] dark:bg-[#0b0e14] px-2.5 py-2 text-slate-600 dark:text-slate-300">
                      <span>Passed window (no snap)</span>
                      <span className="font-bold text-slate-900 dark:text-white">
                        {fmtGameCountPct(gDiag.passedWindowMissing)}
                      </span>
                    </div>
                    <div className="flex items-center justify-between gap-2 rounded-lg bg-[#f4f5f8] dark:bg-[#0b0e14] px-2.5 py-2 text-slate-600 dark:text-slate-300">
                      <span>Monthly quota exhausted</span>
                      <span className="font-bold text-amber-600 dark:text-amber-400">
                        {fmtGameCountPct(gDiag.monthlyQuotaExhausted)}
                      </span>
                    </div>
                    <div className="flex items-center justify-between gap-2 rounded-lg bg-[#f4f5f8] dark:bg-[#0b0e14] px-2.5 py-2 text-slate-600 dark:text-slate-300">
                      <span>Delegated auth stale</span>
                      <span className="font-bold text-amber-600 dark:text-amber-400">
                        {fmtGameCountPct(gDiag.delegatedAuthStale)}
                      </span>
                    </div>
                    <div className="flex items-center justify-between gap-2 rounded-lg bg-[#f4f5f8] dark:bg-[#0b0e14] px-2.5 py-2 text-slate-600 dark:text-slate-300">
                      <span>Firestore key failed</span>
                      <span className="font-bold text-amber-600 dark:text-amber-400">
                        {fmtGameCountPct(gDiag.firestoreKeyLookupFailed)}
                      </span>
                    </div>
                    <div className="flex items-center justify-between gap-2 rounded-lg bg-[#f4f5f8] dark:bg-[#0b0e14] px-2.5 py-2 text-slate-600 dark:text-slate-300">
                      <span>Other API errors</span>
                      <span className="font-bold text-slate-900 dark:text-white">
                        {fmtGameCountPct(gDiag.otherApiErrors)}
                      </span>
                    </div>
                    <div className="flex items-center justify-between gap-2 rounded-lg bg-[#f4f5f8] dark:bg-[#0b0e14] px-2.5 py-2 text-slate-500 dark:text-slate-400">
                      <span>Started before watched (excl.)</span>
                      <span className="font-bold">{gDiag.startedBeforeFirstWatched}</span>
                    </div>
                  </div>
                ) : (
                  <div className="text-xs text-slate-500 dark:text-slate-400">
                    Game-level diagnostic counts unavailable.
                  </div>
                )}

                {b.failureReasons && b.failureReasons.length > 0 && (
                  <div className="pt-2 border-t border-slate-100 dark:border-slate-800 space-y-1">
                    <div className="text-[11px] font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400">
                      Recent missed / failed games
                    </div>
                    {b.failureReasons.slice(0, 6).map((fr) => (
                      <div
                        key={fr.eid}
                        className="text-[11px] font-mono-num text-slate-600 dark:text-slate-300 flex items-center justify-between gap-2 flex-wrap"
                      >
                        <span className="font-semibold text-slate-900 dark:text-white">
                          {fr.game} ({fr.errorCode || fr.status})
                        </span>
                        <span className="truncate max-w-full text-slate-500 dark:text-slate-400">
                          {fr.reason}
                        </span>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}

            {/* PART 4: Worker Polling Diagnostics */}
            {b && (
              <div className="rounded-2xl bg-white dark:bg-[#141922] border border-slate-200 dark:border-slate-800 p-4 space-y-3">
                <div className="flex items-center justify-between gap-2 flex-wrap">
                  <div className="text-xs font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400">
                    Worker Polling Diagnostics
                  </div>
                  <span className="text-[11px] font-mono-num text-slate-500 dark:text-slate-400">
                    Daily closing credit budget: {b.remainingToday}/{b.limit} cr left ({b.usedToday} cr used)
                  </span>
                </div>

                <div className="grid grid-cols-2 sm:grid-cols-3 gap-2.5 text-xs">
                  <div className="rounded-xl bg-[#f4f5f8] dark:bg-[#0b0e14] p-2.5">
                    <div className="text-slate-500 dark:text-slate-400">Last poll attempt (AU)</div>
                    <div className="font-bold font-mono-num text-slate-900 dark:text-white mt-0.5 text-[11px]">
                      {fmtAuTimestamp(b.lastPollAt)}
                    </div>
                  </div>
                  <div className="rounded-xl bg-[#f4f5f8] dark:bg-[#0b0e14] p-2.5">
                    <div className="text-slate-500 dark:text-slate-400">Last successful poll (AU)</div>
                    <div className="font-bold font-mono-num text-slate-900 dark:text-white mt-0.5 text-[11px]">
                      {fmtAuTimestamp(b.lastSuccessAt)}
                    </div>
                  </div>
                  <div className="rounded-xl bg-[#f4f5f8] dark:bg-[#0b0e14] p-2.5">
                    <div className="text-slate-500 dark:text-slate-400">Last poll status</div>
                    <div className="font-bold font-mono-num text-slate-900 dark:text-white mt-0.5 truncate">
                      {b.lastPollStatus || 'Unavailable'}
                    </div>
                  </div>
                  <div className="rounded-xl bg-[#f4f5f8] dark:bg-[#0b0e14] p-2.5">
                    <div className="text-slate-500 dark:text-slate-400">Odds API requests today</div>
                    <div className="font-bold font-mono-num text-slate-900 dark:text-white mt-0.5">
                      {b.apiRequestsSuccessToday != null || b.apiRequestsFailedToday != null
                        ? `${b.apiRequestsSuccessToday ?? 0} ok · ${b.apiRequestsFailedToday ?? 0} failed`
                        : 'Unavailable'}
                    </div>
                  </div>
                  <div className="rounded-xl bg-[#f4f5f8] dark:bg-[#0b0e14] p-2.5">
                    <div className="text-slate-500 dark:text-slate-400">Watched / in-window / future</div>
                    <div className="font-bold font-mono-num text-slate-900 dark:text-white mt-0.5">
                      {b.watchedGamesCount} watched · {b.inWindowCount ?? 0} in 20m · {b.awaitingFutureWindowCount ?? 0} future
                    </div>
                  </div>
                  <div className="rounded-xl bg-[#f4f5f8] dark:bg-[#0b0e14] p-2.5">
                    <div className="text-slate-500 dark:text-slate-400">Captured / terminal fail</div>
                    <div className="font-bold font-mono-num text-slate-900 dark:text-white mt-0.5">
                      {b.closingCapturedCount} captured · {b.terminalFailureCount ?? b.failedCount ?? 0} fail
                    </div>
                  </div>
                </div>

                <div className="flex items-center justify-between gap-2 text-[11px] font-mono-num text-slate-500 dark:text-slate-400 pt-1 border-t border-slate-100 dark:border-slate-800 flex-wrap">
                  <span>
                    Delegated Firebase Auth:{' '}
                    <strong
                      className={
                        authHealthLabel === 'Healthy'
                          ? 'text-emerald-600 dark:text-emerald-400'
                          : authHealthLabel.startsWith('Stale')
                            ? 'text-amber-600 dark:text-amber-400'
                            : 'text-slate-700 dark:text-slate-200'
                      }
                    >
                      {authHealthLabel}
                    </strong>
                    {b.delegatedAuthError ? ` (${b.delegatedAuthError})` : ''}
                  </span>
                  <span>
                    Closing captures today: {b.closingSnapshotsToday} captures · {b.skippedBudgetToday} budget-skipped
                  </span>
                </div>
              </div>
            )}
          </div>
        );
      })()}
    </div>
  );

  if (viewMode === 'sync' && syncReport && syncDay && onSelectSyncDay && onRecheckSyncDay) {
    return (
      <div className="space-y-3">
        {topControlsBar}
        <GameDaySyncPanel
          selectedDay={syncDay}
          onSelectDay={onSelectSyncDay}
          report={syncReport}
          syncing={syncingDayData}
          settling={settling}
          onRecheckNow={onRecheckSyncDay}
          isDark={resolvedDark}
        />
      </div>
    );
  }

  if (viewMode === 'sync' && syncReport && syncDay && onSelectSyncDay && onRecheckSyncDay) {
    return (
      <div className="space-y-3">
        {topControlsBar}
        <GameDaySyncPanel
          selectedDay={syncDay}
          onSelectDay={onSelectSyncDay}
          report={syncReport}
          syncing={syncingDayData}
          settling={settling}
          onRecheckNow={onRecheckSyncDay}
          isDark={resolvedDark}
        />
      </div>
    );
  }

  if (viewMode === 'shadow') {
    return (
      <div className="space-y-3">
        {topControlsBar}
        {shadowLogSection}
      </div>
    );
  }

  if (!legs.length) {
    return (
      <div className="space-y-3">
        {topControlsBar}
        {balanceCard}
        {actualBettingCard}
        {confidenceCard}
        <div className="rounded-2xl bg-white dark:bg-[#141922] border border-slate-200 dark:border-slate-800 p-4 text-sm text-slate-500 dark:text-slate-400">
          Detailed leg breakdowns appear once some of your placed legs have settled. Tap Check results after your games.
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
      {topControlsBar}
      {balanceCard}
      {actualBettingCard}

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-3">
        <div className="rounded-2xl bg-white dark:bg-[#141922] border border-slate-200 dark:border-slate-800 p-4">
          <div className="text-xs font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400 mb-2">
            All placed legs
          </div>
          {renderAggRow('Every settled placed leg', aggregate(legs))}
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
            By stat (placed)
          </div>
          {byStat.map((g) => renderAggRow(g.l, g.a))}
        </div>

        <div className="rounded-2xl bg-white dark:bg-[#141922] border border-slate-200 dark:border-slate-800 p-4">
          <div className="text-xs font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400 mb-2">
            By leg odds (placed)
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
