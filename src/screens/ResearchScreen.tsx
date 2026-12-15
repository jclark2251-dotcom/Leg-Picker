import React, { useEffect, useState } from 'react';
import { Download, Loader2, RefreshCw } from 'lucide-react';
import { ResearchAggregateDoc, ResearchBandRow } from '../types';
import { downloadBacktestCandidatesCsv, fetchResearchAggregate } from '../lib/odds';

interface ResearchScreenProps {
  onToast?: (msg: string) => void;
}

const BAND_GROUPS: Array<{
  key: keyof ResearchAggregateDoc['bands'];
  title: string;
}> = [
  { key: 'streak', title: 'By streak band' },
  { key: 'cushion', title: 'By cushion (avg last 5 / line)' },
  { key: 'stat', title: 'By stat' },
  { key: 'lineSize', title: 'By line size' },
  { key: 'minutes', title: 'By minutes band (avg last 5)' },
  { key: 'b2b', title: 'By back-to-back' },
  { key: 'oppDef', title: 'By opponent defence (prev 8 games)' },
];

export const ResearchScreen: React.FC<ResearchScreenProps> = ({ onToast }) => {
  const [doc, setDoc] = useState<ResearchAggregateDoc | null>(null);
  const [loading, setLoading] = useState<boolean>(true);
  const [running, setRunning] = useState<boolean>(false);
  const [exporting, setExporting] = useState<boolean>(false);
  const [err, setErr] = useState<string>('');

  const load = async (recompute = false) => {
    if (recompute) setRunning(true);
    else setLoading(true);
    setErr('');
    try {
      const res = await fetchResearchAggregate(recompute);
      setDoc(res);
    } catch (e) {
      const msg = (e as Error).message || 'Could not load research aggregate';
      setErr(msg);
      onToast?.(msg);
    } finally {
      setLoading(false);
      setRunning(false);
    }
  };

  useEffect(() => {
    void load(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const handleExportCsv = async () => {
    setExporting(true);
    try {
      await downloadBacktestCandidatesCsv();
    } catch (e) {
      onToast?.((e as Error).message || 'Could not export CSV');
    } finally {
      setExporting(false);
    }
  };

  const renderBandTable = (title: string, rows: ResearchBandRow[], baseline: number) => {
    if (!rows.length) return null;
    return (
      <div
        key={title}
        className="rounded-2xl bg-white dark:bg-[#141922] border border-slate-200 dark:border-slate-800 p-4"
      >
        <div className="text-xs font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400 mb-2">
          {title}
        </div>
        <div className="divide-y divide-slate-100 dark:divide-slate-800">
          {rows.map((r) => {
            const pct = (r.hitRate * 100).toFixed(1);
            const lo = (r.ciLow * 100).toFixed(1);
            const hi = (r.ciHigh * 100).toFixed(1);
            const diffPts = (r.hitRate - baseline) * 100;
            return (
              <div
                key={r.key}
                className={`py-2.5 flex items-center justify-between gap-3 ${
                  r.lowSample ? 'opacity-50 text-slate-400 dark:text-slate-500' : ''
                }`}
              >
                <div className="min-w-0">
                  <div className="text-sm font-semibold flex items-center gap-2 flex-wrap">
                    <span className={r.lowSample ? '' : 'text-slate-900 dark:text-white'}>{r.label}</span>
                    {r.lowSample && (
                      <span className="text-[11px] font-medium px-1.5 py-0.5 rounded bg-slate-100 dark:bg-slate-800 text-slate-500 dark:text-slate-400">
                        too few to trust
                      </span>
                    )}
                  </div>
                  <div className="text-xs font-mono-num text-slate-500 dark:text-slate-400">
                    {r.n.toLocaleString()} legs · {r.hits.toLocaleString()} hits · 95% CI {lo}%–{hi}%
                  </div>
                </div>
                <div className="text-right font-mono-num shrink-0">
                  <div className={`text-sm font-bold ${r.lowSample ? '' : 'text-slate-900 dark:text-white'}`}>
                    {pct}%
                  </div>
                  <div
                    className={`text-xs font-semibold ${
                      r.lowSample
                        ? 'text-slate-400 dark:text-slate-500'
                        : diffPts >= 0
                          ? 'text-emerald-600 dark:text-emerald-400'
                          : 'text-rose-600 dark:text-rose-400'
                    }`}
                  >
                    {diffPts >= 0 ? '+' : ''}
                    {diffPts.toFixed(1)} vs base
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      </div>
    );
  };

  if (loading) {
    return (
      <div className="max-w-2xl mx-auto rounded-2xl bg-white dark:bg-[#141922] border border-slate-200 dark:border-slate-800 p-6 flex items-center justify-center gap-2 text-sm text-slate-600 dark:text-slate-300">
        <Loader2 className="w-4 h-4 animate-spin text-[#ff5a1f]" />
        <span>Loading daily research aggregate…</span>
      </div>
    );
  }

  return (
    <div className="space-y-4 max-w-2xl mx-auto">
      <div className="rounded-2xl bg-white dark:bg-[#141922] border border-slate-200 dark:border-slate-800 p-4 space-y-3">
        <div className="flex items-start justify-between gap-3 flex-wrap">
          <div>
            <div className="text-xs font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400">
              Season Backtest · {doc?.noteBaseRate || 'base rate, without out-player filtering'}
            </div>
            {doc ? (
              <div className="mt-1.5 flex items-baseline gap-2.5 flex-wrap">
                <span className="text-3xl font-extrabold font-mono-num text-slate-900 dark:text-white">
                  {(doc.baselineHitRate * 100).toFixed(1)}%
                </span>
                <span className="text-xs font-mono-num text-slate-500 dark:text-slate-400">
                  baseline · {doc.totalCandidates.toLocaleString()} legs · 95% CI{' '}
                  {(doc.baselineCiLow * 100).toFixed(1)}%–{(doc.baselineCiHigh * 100).toFixed(1)}%
                </span>
              </div>
            ) : (
              <div className="text-sm text-slate-500 dark:text-slate-400 mt-1">
                {err || 'No research aggregate generated yet.'}
              </div>
            )}
          </div>

          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={() => void load(true)}
              disabled={running}
              className="min-h-[38px] px-3 rounded-xl border border-slate-200 dark:border-slate-700 bg-[#f4f5f8] dark:bg-[#0b0e14] text-xs font-semibold text-slate-800 dark:text-slate-200 inline-flex items-center gap-1.5 disabled:opacity-60"
            >
              {running ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <RefreshCw className="w-3.5 h-3.5" />}
              <span>{running ? 'Running…' : 'Refresh batch'}</span>
            </button>
            <button
              type="button"
              onClick={() => void handleExportCsv()}
              disabled={exporting || !doc?.totalCandidates}
              className="min-h-[38px] px-3 rounded-xl bg-[#ff5a1f] text-white text-xs font-bold inline-flex items-center gap-1.5 disabled:opacity-60"
            >
              {exporting ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Download className="w-3.5 h-3.5" />}
              <span>Export CSV</span>
            </button>
          </div>
        </div>

        <div className="rounded-xl bg-[#f4f5f8] dark:bg-[#0b0e14] border border-slate-200 dark:border-slate-800 px-3 py-2 text-xs text-slate-600 dark:text-slate-300 space-y-1">
          <div>{doc?.noteHistoricalPrices || 'There are no historical bookmaker prices, so this shows hit rates only, not profit.'}</div>
          {doc && (
            <div className="text-[11px] font-mono-num text-slate-500 dark:text-slate-400">
              Updated {doc.day} · {doc.teamsCovered} teams · {doc.durationMs} ms · strictly causal (no future games used)
            </div>
          )}
          {doc && doc.sameDateComparison.shadowN > 0 && (
            <div className="text-[11px] font-mono-num text-slate-500 dark:text-slate-400">
              Same-date check ({doc.sameDateComparison.datesCount}d): Backtest{' '}
              {doc.sameDateComparison.backtestHitRate != null
                ? `${(doc.sameDateComparison.backtestHitRate * 100).toFixed(1)}% (${doc.sameDateComparison.backtestN})`
                : 'n/a'}{' '}
              vs live shadow log{' '}
              {doc.sameDateComparison.shadowHitRate != null
                ? `${(doc.sameDateComparison.shadowHitRate * 100).toFixed(1)}% (${doc.sameDateComparison.shadowN})`
                : 'n/a'}
              {doc.sameDateComparison.diffPoints != null
                ? ` (${doc.sameDateComparison.diffPoints >= 0 ? '+' : ''}${doc.sameDateComparison.diffPoints} pts)`
                : ''}
            </div>
          )}
        </div>
      </div>

      {doc && doc.prices && doc.prices.pricedCount > 0 && (
        <div className="rounded-2xl bg-white dark:bg-[#141922] border border-slate-200 dark:border-slate-800 p-4 space-y-3">
          <div className="flex items-center justify-between gap-2 flex-wrap">
            <div className="text-xs font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400">
              Prices (Live Shadow Log)
            </div>
            <div className="text-xs font-mono-num text-slate-500 dark:text-slate-400">
              Coverage {doc.prices.coveragePct.toFixed(1)}% ({doc.prices.pricedCount}/{doc.prices.totalSettled} legs)
              {doc.prices.closingCount > 0
                ? ` · Closing ${doc.prices.closingCoveragePct.toFixed(1)}% (${doc.prices.closingCount})`
                : ''}
            </div>
          </div>

          {(doc.prices.avgClv != null || doc.prices.avgEdge != null) && (
            <div className="grid grid-cols-2 gap-2 text-xs font-mono-num">
              <div className="rounded-xl bg-[#f4f5f8] dark:bg-[#0b0e14] border border-slate-200 dark:border-slate-800 px-3 py-2">
                <div className="text-slate-500 dark:text-slate-400">Avg Pre-Match Model Edge</div>
                <div className="text-sm font-bold text-slate-900 dark:text-white mt-0.5">
                  {doc.prices.avgEdge != null
                    ? `${doc.prices.avgEdge >= 0 ? '+' : ''}${(doc.prices.avgEdge * 100).toFixed(1)}% (n=${doc.prices.preMatchEdgeCount ?? 0})`
                    : 'Needs pre-match modelProb'}
                </div>
              </div>
              <div className="rounded-xl bg-[#f4f5f8] dark:bg-[#0b0e14] border border-slate-200 dark:border-slate-800 px-3 py-2">
                <div className="text-slate-500 dark:text-slate-400">Avg Closing Line Value</div>
                <div className="text-sm font-bold text-slate-900 dark:text-white mt-0.5">
                  {doc.prices.avgClv != null
                    ? `${doc.prices.avgClv >= 0 ? '+' : ''}${(doc.prices.avgClv * 100).toFixed(1)}% (n=${doc.prices.clvCount})`
                    : 'Waiting for closing snapshots'}
                </div>
              </div>
            </div>
          )}

          {doc.prices.byPriceBand.length > 0 && (
            <div>
              <div className="text-[11px] font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400 mb-1">
                Hit rate vs implied by price band
              </div>
              <div className="divide-y divide-slate-100 dark:divide-slate-800">
                {doc.prices.byPriceBand.map((b) => (
                  <div
                    key={b.key}
                    className={`py-2 flex items-center justify-between gap-2 ${
                      b.lowSample ? 'opacity-50 text-slate-400 dark:text-slate-500' : ''
                    }`}
                  >
                    <div>
                      <div className="text-sm font-semibold flex items-center gap-2">
                        <span className={b.lowSample ? '' : 'text-slate-900 dark:text-white'}>{b.label}</span>
                        {b.lowSample && (
                          <span className="text-[11px] font-medium px-1.5 py-0.5 rounded bg-slate-100 dark:bg-slate-800 text-slate-500 dark:text-slate-400">
                            too few to trust
                          </span>
                        )}
                      </div>
                      <div className="text-xs font-mono-num text-slate-500 dark:text-slate-400">
                        {b.n} legs · implied {(b.avgImplied * 100).toFixed(1)}% · CI {(b.ciLow * 100).toFixed(0)}–
                        {(b.ciHigh * 100).toFixed(0)}%
                      </div>
                    </div>
                    <div className="text-right font-mono-num">
                      <div className="text-sm font-bold">{(b.hitRate * 100).toFixed(1)}%</div>
                      <div
                        className={`text-xs font-semibold ${
                          b.edge >= 0 ? 'text-emerald-600 dark:text-emerald-400' : 'text-rose-600 dark:text-rose-400'
                        }`}
                      >
                        {b.edge >= 0 ? '+' : ''}
                        {(b.edge * 100).toFixed(1)}% vs imp
                      </div>
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}

          {doc.prices.roiByRule.length > 0 && (
            <div>
              <div className="text-[11px] font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400 mb-1">
                Simulated flat 1u single-leg ROI by rule
              </div>
              <div className="divide-y divide-slate-100 dark:divide-slate-800">
                {doc.prices.roiByRule.map((r) => (
                  <div
                    key={r.key}
                    className={`py-2 flex items-center justify-between gap-2 ${
                      r.lowSample ? 'opacity-50 text-slate-400 dark:text-slate-500' : ''
                    }`}
                  >
                    <div>
                      <div className="text-sm font-semibold flex items-center gap-2">
                        <span className={r.lowSample ? '' : 'text-slate-900 dark:text-white'}>{r.label}</span>
                        {r.lowSample && (
                          <span className="text-[11px] font-medium px-1.5 py-0.5 rounded bg-slate-100 dark:bg-slate-800 text-slate-500 dark:text-slate-400">
                            too few to trust
                          </span>
                        )}
                      </div>
                      <div className="text-xs font-mono-num text-slate-500 dark:text-slate-400">
                        {r.n} legs · {(r.hitRate * 100).toFixed(1)}% hit · {r.profit >= 0 ? '+' : ''}
                        {r.profit.toFixed(2)}u
                      </div>
                    </div>
                    <div
                      className={`text-sm font-bold font-mono-num ${
                        r.lowSample
                          ? ''
                          : r.roiPct >= 0
                            ? 'text-emerald-600 dark:text-emerald-400'
                            : 'text-rose-600 dark:text-rose-400'
                      }`}
                    >
                      {r.roiPct >= 0 ? '+' : ''}
                      {r.roiPct.toFixed(1)}% ROI
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      )}

      {doc &&
        BAND_GROUPS.map((grp) =>
          renderBandTable(grp.title, doc.bands[grp.key] || [], doc.baselineHitRate)
        )}
    </div>
  );
};
