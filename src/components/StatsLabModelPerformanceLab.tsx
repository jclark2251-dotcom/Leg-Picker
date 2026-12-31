import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  ArrowLeft,
  ChevronDown,
  ChevronUp,
  Database,
  Info,
  Loader2,
  Play,
  RefreshCw,
} from 'lucide-react';
import {
  computeModelInsights,
  fetchModelLabEvaluation,
  formatExclusionReasonLabel,
  formatNullablePct,
  formatNullablePoints,
  formatNullableSignedBias,
  formatNullableSignedPctDelta,
  formatSeasonOptionLabel,
  formatSeasonTypeOptionLabel,
  getSeasonTypeReport,
  MODEL_LAB_SEASON_OPTIONS,
  MODEL_LAB_SEASON_TYPE_OPTIONS,
  ModelLabApiError,
  type HistorySeasonType,
  type ModelLabCacheSnapshot,
  type ModelLabEvaluationResponse,
} from '../lib/modelLabApi';

interface StatsLabModelPerformanceLabProps {
  backLabel?: string;
  initialCache?: ModelLabCacheSnapshot | null;
  onCacheChange?: (snapshot: ModelLabCacheSnapshot) => void;
  onOpenAuth: () => void;
  onBack: () => void;
}

const DEFAULT_SEASON_YEAR = 2027;
const DEFAULT_SEASON_TYPE: HistorySeasonType = 2;

export const StatsLabModelPerformanceLab: React.FC<StatsLabModelPerformanceLabProps> = ({
  backLabel = 'Back to Stats Lab',
  initialCache = null,
  onCacheChange,
  onOpenAuth,
  onBack,
}) => {
  const [seasonYear, setSeasonYear] = useState<number>(
    initialCache?.seasonYear ?? DEFAULT_SEASON_YEAR
  );
  const [seasonType, setSeasonType] = useState<HistorySeasonType>(
    initialCache?.seasonType ?? DEFAULT_SEASON_TYPE
  );
  const [loading, setLoading] = useState<boolean>(false);
  const [result, setResult] = useState<ModelLabEvaluationResponse | null>(
    initialCache?.result ?? null
  );
  const [error, setError] = useState<ModelLabApiError | null>(
    initialCache?.lastError ?? null
  );

  const [exclusionsOpen, setExclusionsOpen] = useState<boolean>(false);
  const [playersOpen, setPlayersOpen] = useState<boolean>(false);
  const [bandsOpen, setBandsOpen] = useState<boolean>(false);
  const [selectedBreakdownModelId, setSelectedBreakdownModelId] = useState<string>('');

  const inFlightRef = useRef<boolean>(false);
  const abortControllerRef = useRef<AbortController | null>(null);
  const mountedRef = useRef<boolean>(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      abortControllerRef.current?.abort();
    };
  }, []);

  useEffect(() => {
    onCacheChange?.({
      seasonYear,
      seasonType,
      result,
      lastError: error,
    });
  }, [seasonYear, seasonType, result, error, onCacheChange]);

  const activeReport = useMemo(() => {
    if (!result || result.filters.seasonType === null) return null;
    return getSeasonTypeReport(result, result.filters.seasonType);
  }, [result]);

  useEffect(() => {
    if (!activeReport || activeReport.models.length === 0) {
      setSelectedBreakdownModelId('');
      return;
    }
    const stillPresent = activeReport.models.some(
      (m) => m.modelId === selectedBreakdownModelId
    );
    if (!stillPresent) {
      setSelectedBreakdownModelId(activeReport.models[0].modelId);
    }
  }, [activeReport, selectedBreakdownModelId]);

  const activeBreakdownModel = useMemo(() => {
    if (!activeReport || activeReport.models.length === 0) return null;
    return (
      activeReport.models.find((m) => m.modelId === selectedBreakdownModelId) ??
      activeReport.models[0]
    );
  }, [activeReport, selectedBreakdownModelId]);

  const insights = useMemo(() => {
    if (!activeReport) return null;
    return computeModelInsights(activeReport);
  }, [activeReport]);

  const selectionChangedSinceRun = Boolean(
    result &&
      (result.filters.seasonYear !== seasonYear ||
        result.filters.seasonType !== seasonType)
  );

  const handleRunComparison = async () => {
    if (inFlightRef.current || loading) return;
    inFlightRef.current = true;
    abortControllerRef.current?.abort();
    const controller = new AbortController();
    abortControllerRef.current = controller;

    setLoading(true);
    setError(null);
    // Clear previous run so an error or incomplete response can never be mistaken for fresh results.
    setResult(null);

    try {
      const response = await fetchModelLabEvaluation(
        { seasonYear, seasonType },
        { signal: controller.signal }
      );
      if (!mountedRef.current) return;
      setResult(response);
      setError(null);
      setExclusionsOpen(false);
      setPlayersOpen(false);
      setBandsOpen(false);
    } catch (err) {
      if (err instanceof Error && err.name === 'AbortError') return;
      if (!mountedRef.current) return;
      const apiErr =
        err instanceof ModelLabApiError
          ? err
          : new ModelLabApiError(
              'Could not complete the model comparison. Please try again.',
              'error',
              null,
              'unknown_error'
            );
      setResult(null);
      setError(apiErr);
    } finally {
      inFlightRef.current = false;
      if (mountedRef.current) {
        setLoading(false);
      }
    }
  };

  const isEmptyDataset = Boolean(
    result &&
      (result.dataVolume.retrievedRecords === 0 ||
        !activeReport ||
        activeReport.summary.totalEligibleRecords === 0)
  );

  const targetGamesEvaluated = useMemo(() => {
    if (!activeReport || activeReport.models.length === 0) return 0;
    return Math.max(...activeReport.models.map((m) => m.totalPredictionCount));
  }, [activeReport]);

  const exclusionEntries = useMemo(() => {
    if (!result) return [];
    return Object.entries(result.dataVolume.exclusionCounts)
      .filter((entry): entry is [string, number] => typeof entry[1] === 'number' && entry[1] > 0)
      .sort((a, b) => b[1] - a[1]);
  }, [result]);

  return (
    <div className="max-w-3xl mx-auto space-y-4">
      {/* Sub-view Back Row */}
      <div className="flex items-center justify-between gap-2 px-1">
        <button
          type="button"
          onClick={onBack}
          className="min-h-[44px] pr-3 inline-flex items-center gap-1.5 text-sm font-bold text-slate-700 dark:text-slate-200 hover:text-slate-900 dark:hover:text-white focus:outline-none focus-visible:ring-2 focus-visible:ring-[#ff5a1f]/50 rounded-lg"
        >
          <ArrowLeft className="w-4 h-4 shrink-0" aria-hidden="true" />
          <span>{backLabel}</span>
        </button>
      </div>

      {/* Header & Controls Card */}
      <section className="rounded-2xl bg-white dark:bg-[#141922] border border-slate-200 dark:border-slate-800 p-4 space-y-4">
        <div>
          <h2 className="text-base font-bold text-slate-900 dark:text-white">
            Model Performance Lab
          </h2>
          <p className="text-xs text-slate-500 dark:text-slate-400 mt-1">
            Compare NBA points prediction models against completed historical games. Choose a season and season type, then run the comparison.
          </p>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <label className="block space-y-1">
            <span className="text-xs font-medium text-slate-500 dark:text-slate-400">
              Season
            </span>
            <select
              aria-label="Select NBA season"
              value={String(seasonYear)}
              disabled={loading}
              onChange={(e) => setSeasonYear(Number(e.target.value))}
              className="w-full min-h-[44px] px-3 rounded-xl border border-slate-200 dark:border-slate-800 bg-[#f4f5f8] dark:bg-[#0b0e14] text-sm font-medium text-slate-900 dark:text-white disabled:opacity-60 focus:outline-none focus-visible:ring-2 focus-visible:ring-[#ff5a1f]/40 focus:border-[#ff5a1f]"
            >
              {MODEL_LAB_SEASON_OPTIONS.map((opt) => (
                <option key={opt.seasonYear} value={String(opt.seasonYear)}>
                  {opt.label}
                </option>
              ))}
            </select>
          </label>

          <label className="block space-y-1">
            <span className="text-xs font-medium text-slate-500 dark:text-slate-400">
              Season type
            </span>
            <select
              aria-label="Select season type"
              value={String(seasonType)}
              disabled={loading}
              onChange={(e) => setSeasonType(Number(e.target.value) as HistorySeasonType)}
              className="w-full min-h-[44px] px-3 rounded-xl border border-slate-200 dark:border-slate-800 bg-[#f4f5f8] dark:bg-[#0b0e14] text-sm font-medium text-slate-900 dark:text-white disabled:opacity-60 focus:outline-none focus-visible:ring-2 focus-visible:ring-[#ff5a1f]/40 focus:border-[#ff5a1f]"
            >
              {MODEL_LAB_SEASON_TYPE_OPTIONS.map((opt) => (
                <option key={opt.seasonType} value={String(opt.seasonType)}>
                  {opt.label}
                </option>
              ))}
            </select>
          </label>
        </div>

        <button
          type="button"
          onClick={() => void handleRunComparison()}
          disabled={loading}
          className="w-full min-h-[44px] px-4 rounded-xl bg-[#ff5a1f] text-white text-sm font-bold inline-flex items-center justify-center gap-2 disabled:opacity-60 active:scale-[0.99] transition-transform focus:outline-none focus-visible:ring-2 focus-visible:ring-[#ff5a1f]/50"
        >
          {loading ? (
            <>
              <Loader2 className="w-4 h-4 animate-spin shrink-0" aria-hidden="true" />
              <span>Running comparison…</span>
            </>
          ) : (
            <>
              <Play className="w-4 h-4 shrink-0" aria-hidden="true" />
              <span>Run Model Comparison</span>
            </>
          )}
        </button>

        {selectionChangedSinceRun && result && (
          <p className="text-xs text-amber-700 dark:text-amber-400">
            Showing results from {formatSeasonOptionLabel(result.filters.seasonYear)} ·{' '}
            {formatSeasonTypeOptionLabel(result.filters.seasonType)}. Press Run Model Comparison to evaluate the new selection.
          </p>
        )}
      </section>

      {/* Loading Status */}
      {loading && (
        <div
          className="rounded-2xl bg-white dark:bg-[#141922] border border-slate-200 dark:border-slate-800 p-5 flex items-center justify-center gap-2.5 text-sm font-medium text-slate-600 dark:text-slate-300"
          role="status"
          aria-live="polite"
        >
          <Loader2 className="w-4 h-4 animate-spin text-[#ff5a1f]" aria-hidden="true" />
          <span>Evaluating models chronologically…</span>
        </div>
      )}

      {/* Error State */}
      {!loading && error && (
        <section
          className="rounded-2xl bg-white dark:bg-[#141922] border border-slate-200 dark:border-slate-800 p-5 space-y-4"
          role="alert"
        >
          <div className="flex items-start gap-3">
            <div
              className={`w-10 h-10 rounded-full flex items-center justify-center shrink-0 ${
                error.kind === 'unavailable' || error.kind === 'limit'
                  ? 'bg-amber-500/12 text-amber-600 dark:text-amber-400'
                  : 'bg-rose-500/12 text-rose-600 dark:text-rose-400'
              }`}
            >
              {error.kind === 'unavailable' ? (
                <Database className="w-5 h-5" aria-hidden="true" />
              ) : (
                <AlertCircle className="w-5 h-5" aria-hidden="true" />
              )}
            </div>
            <div className="min-w-0">
              <h3 className="text-sm font-bold text-slate-900 dark:text-white">
                {error.kind === 'auth'
                  ? 'Authentication required'
                  : error.kind === 'limit'
                    ? 'Dataset limit reached'
                    : error.kind === 'unavailable'
                      ? 'Historical database unavailable'
                      : error.kind === 'incomplete'
                        ? 'Incomplete or invalid response'
                        : error.kind === 'network'
                          ? 'Connection problem'
                          : 'Comparison failed'}
              </h3>
              <p className="text-sm text-slate-600 dark:text-slate-300 mt-1">
                {error.message}
              </p>
            </div>
          </div>

          <div className="flex flex-wrap gap-2.5">
            <button
              type="button"
              onClick={() => void handleRunComparison()}
              className="min-h-[44px] px-4 rounded-xl bg-[#ff5a1f] text-white text-sm font-bold inline-flex items-center justify-center gap-2 active:scale-[0.98] transition-transform focus:outline-none focus-visible:ring-2 focus-visible:ring-[#ff5a1f]/50"
            >
              <RefreshCw className="w-4 h-4" aria-hidden="true" />
              <span>Retry</span>
            </button>
            {error.kind === 'auth' && (
              <button
                type="button"
                onClick={onOpenAuth}
                className="min-h-[44px] px-4 rounded-xl border border-slate-200 dark:border-slate-700 bg-[#f4f5f8] dark:bg-[#0b0e14] text-sm font-bold text-slate-900 dark:text-white focus:outline-none focus-visible:ring-2 focus-visible:ring-[#ff5a1f]/50"
              >
                Account settings
              </button>
            )}
          </div>
        </section>
      )}

      {/* Initial Empty Prompt */}
      {!loading && !error && !result && (
        <section className="rounded-2xl bg-white dark:bg-[#141922] border border-slate-200 dark:border-slate-800 p-5 text-sm text-slate-600 dark:text-slate-300 space-y-2">
          <p className="font-semibold text-slate-900 dark:text-white">
            Ready when you are
          </p>
          <p>
            No comparison has been run yet. Pick a season and season type above, then tap{' '}
            <strong className="font-semibold text-slate-900 dark:text-white">
              Run Model Comparison
            </strong>{' '}
            to evaluate Season Average, Weighted Average, Claude Experimental v1.0.0, and the eight expected-minutes experimental models on the same completed historical games.
          </p>
        </section>
      )}

      {/* Empty Dataset Response */}
      {!loading && !error && result && isEmptyDataset && (
        <section className="rounded-2xl bg-white dark:bg-[#141922] border border-slate-200 dark:border-slate-800 p-5 space-y-2">
          <h3 className="text-sm font-bold text-slate-900 dark:text-white">
            No eligible games found
          </h3>
          <p className="text-sm text-slate-600 dark:text-slate-300">
            No completed, eligible player-game records were found for{' '}
            {formatSeasonOptionLabel(result.filters.seasonYear)} ·{' '}
            {formatSeasonTypeOptionLabel(result.filters.seasonType)}.
          </p>
          <div className="text-xs text-slate-500 dark:text-slate-400 font-mono-num pt-1">
            {result.dataVolume.retrievedRecords.toLocaleString()} retrieved ·{' '}
            {result.dataVolume.eligibleRecords.toLocaleString()} eligible ·{' '}
            {result.dataVolume.excludedRecords.toLocaleString()} excluded
          </div>
        </section>
      )}

      {/* Successful Evaluation Results */}
      {!loading && !error && result && activeReport && !isEmptyDataset && (
        <>
          {/* Overview Card */}
          <section className="rounded-2xl bg-white dark:bg-[#141922] border border-slate-200 dark:border-slate-800 p-4 space-y-3">
            <div className="space-y-0.5">
              <h3 className="text-sm font-bold text-slate-900 dark:text-white">
                Evaluation overview
              </h3>
              <p className="text-xs text-slate-500 dark:text-slate-400">
                {formatSeasonOptionLabel(result.filters.seasonYear)} ·{' '}
                {formatSeasonTypeOptionLabel(result.filters.seasonType)} · min{' '}
                {result.filters.minPriorGames} prior same-season games
              </p>
            </div>

            <div className="grid grid-cols-2 gap-3">
              <div className="rounded-xl bg-[#f4f5f8] dark:bg-[#0b0e14] p-3">
                <div className="text-xs text-slate-500 dark:text-slate-400">Records retrieved</div>
                <div className="text-xl font-extrabold font-mono-num text-slate-900 dark:text-white mt-0.5">
                  {result.dataVolume.retrievedRecords.toLocaleString()}
                </div>
              </div>
              <div className="rounded-xl bg-[#f4f5f8] dark:bg-[#0b0e14] p-3">
                <div className="text-xs text-slate-500 dark:text-slate-400">Eligible records</div>
                <div className="text-xl font-extrabold font-mono-num text-emerald-600 dark:text-emerald-400 mt-0.5">
                  {activeReport.summary.totalEligibleRecords.toLocaleString()}
                </div>
              </div>
              <div className="rounded-xl bg-[#f4f5f8] dark:bg-[#0b0e14] p-3">
                <div className="text-xs text-slate-500 dark:text-slate-400">Excluded records</div>
                <div className="text-xl font-extrabold font-mono-num text-slate-900 dark:text-white mt-0.5">
                  {activeReport.summary.totalExcludedRecords.toLocaleString()}
                </div>
              </div>
              <div className="rounded-xl bg-[#f4f5f8] dark:bg-[#0b0e14] p-3">
                <div className="text-xs text-slate-500 dark:text-slate-400">Players evaluated</div>
                <div className="text-xl font-extrabold font-mono-num text-slate-900 dark:text-white mt-0.5">
                  {activeReport.summary.playersWithEvaluations.toLocaleString()}
                </div>
                {activeReport.summary.insufficientHistoryPlayers.length > 0 && (
                  <div className="text-[11px] text-slate-500 dark:text-slate-400 font-mono-num mt-0.5">
                    {activeReport.summary.insufficientHistoryPlayers.length.toLocaleString()} skipped (short history)
                  </div>
                )}
              </div>
              <div className="rounded-xl bg-[#f4f5f8] dark:bg-[#0b0e14] p-3">
                <div className="text-xs text-slate-500 dark:text-slate-400">Target games</div>
                <div className="text-xl font-extrabold font-mono-num text-slate-900 dark:text-white mt-0.5">
                  {targetGamesEvaluated.toLocaleString()}
                </div>
              </div>
              <div className="rounded-xl bg-[#f4f5f8] dark:bg-[#0b0e14] p-3">
                <div className="text-xs text-slate-500 dark:text-slate-400">Common games</div>
                <div className="text-xl font-extrabold font-mono-num text-[#ff5a1f] mt-0.5">
                  {activeReport.summary.commonTargetGamesCount.toLocaleString()}
                </div>
              </div>
            </div>

            <p className="text-xs text-slate-500 dark:text-slate-400">
              Evaluations use completed historical games in chronological order. Each prediction uses only earlier games from the same season and never sees the target game&apos;s actual points or minutes.
            </p>

            {exclusionEntries.length > 0 && (
              <div className="pt-2 border-t border-slate-100 dark:border-slate-800">
                <button
                  type="button"
                  aria-expanded={exclusionsOpen}
                  onClick={() => setExclusionsOpen((open) => !open)}
                  className="w-full min-h-[44px] flex items-center justify-between gap-2 text-xs font-bold text-slate-700 dark:text-slate-200 focus:outline-none focus-visible:ring-2 focus-visible:ring-[#ff5a1f]/40 rounded-lg"
                >
                  <span>Exclusion breakdown ({result.dataVolume.excludedRecords.toLocaleString()})</span>
                  {exclusionsOpen ? (
                    <ChevronUp className="w-4 h-4 shrink-0" aria-hidden="true" />
                  ) : (
                    <ChevronDown className="w-4 h-4 shrink-0" aria-hidden="true" />
                  )}
                </button>
                {exclusionsOpen && (
                  <div className="divide-y divide-slate-100 dark:divide-slate-800 text-xs mt-1">
                    {exclusionEntries.map(([reason, count]) => (
                      <div key={reason} className="py-2 flex items-center justify-between gap-3">
                        <span className="text-slate-600 dark:text-slate-300">
                          {formatExclusionReasonLabel(reason)}
                        </span>
                        <span className="font-mono-num font-bold text-slate-900 dark:text-white">
                          {count.toLocaleString()}
                        </span>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}
          </section>

          {/* Model Insights Card */}
          {insights && (
            <section className="rounded-2xl bg-white dark:bg-[#141922] border border-slate-200 dark:border-slate-800 p-4 space-y-3">
              <div>
                <h3 className="text-sm font-bold text-slate-900 dark:text-white">
                  Model insights
                </h3>
                <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                  Based strictly on the {activeReport.summary.commonTargetGamesCount.toLocaleString()} common target games
                </p>
              </div>

              <div className="divide-y divide-slate-100 dark:divide-slate-800 text-sm">
                <div className="py-2.5 flex items-baseline justify-between gap-3">
                  <span className="text-xs text-slate-500 dark:text-slate-400">Lowest MAE</span>
                  <div className="text-right min-w-0">
                    {insights.lowestMae ? (
                      <>
                        <div className="text-sm font-bold font-mono-num text-slate-900 dark:text-white">
                          {insights.lowestMae.valueFormatted}
                        </div>
                        <div className="text-xs text-slate-500 dark:text-slate-400">
                          {insights.lowestMae.label}
                          {insights.lowestMae.tied ? ' (tied)' : ''}
                        </div>
                      </>
                    ) : (
                      <span className="font-mono-num text-slate-500 dark:text-slate-400">—</span>
                    )}
                  </div>
                </div>

                <div className="py-2.5 flex items-baseline justify-between gap-3">
                  <span className="text-xs text-slate-500 dark:text-slate-400">Lowest |bias|</span>
                  <div className="text-right min-w-0">
                    {insights.lowestAbsBias ? (
                      <>
                        <div className="text-sm font-bold font-mono-num text-slate-900 dark:text-white">
                          {insights.lowestAbsBias.valueFormatted}
                        </div>
                        <div className="text-xs text-slate-500 dark:text-slate-400">
                          {insights.lowestAbsBias.label}
                          {insights.lowestAbsBias.tied ? ' (tied)' : ''}
                        </div>
                      </>
                    ) : (
                      <span className="font-mono-num text-slate-500 dark:text-slate-400">—</span>
                    )}
                  </div>
                </div>

                <div className="py-2.5 flex items-baseline justify-between gap-3">
                  <span className="text-xs text-slate-500 dark:text-slate-400">Highest within 5 pts</span>
                  <div className="text-right min-w-0">
                    {insights.highestWithin5 ? (
                      <>
                        <div className="text-sm font-bold font-mono-num text-slate-900 dark:text-white">
                          {insights.highestWithin5.valueFormatted}
                        </div>
                        <div className="text-xs text-slate-500 dark:text-slate-400">
                          {insights.highestWithin5.label}
                          {insights.highestWithin5.tied ? ' (tied)' : ''}
                        </div>
                      </>
                    ) : (
                      <span className="font-mono-num text-slate-500 dark:text-slate-400">—</span>
                    )}
                  </div>
                </div>
              </div>

              <div
                className={`rounded-xl p-3 text-xs ${
                  insights.commonSampleIsSmall || !insights.meaningfulDifference
                    ? 'bg-amber-500/10 text-amber-800 dark:text-amber-300'
                    : 'bg-emerald-500/10 text-emerald-800 dark:text-emerald-300'
                }`}
              >
                {insights.interpretationNote}
              </div>
            </section>
          )}

          {/* Model Comparison Cards */}
          <section className="space-y-3">
            <div className="px-1 space-y-0.5">
              <h3 className="text-sm font-bold text-slate-900 dark:text-white">
                Model comparison
              </h3>
              <p className="text-xs text-slate-500 dark:text-slate-400">
                Common sample ({activeReport.summary.commonTargetGamesCount.toLocaleString()} shared games across {activeReport.models.length} models). Lower MAE is better. Positive signed bias overpredicts; negative signed bias underpredicts.
              </p>
            </div>

            {activeReport.models.map((model) => (
              <article
                key={model.modelId}
                className="rounded-2xl bg-white dark:bg-[#141922] border border-slate-200 dark:border-slate-800 p-4 space-y-3"
              >
                <div className="flex items-baseline justify-between gap-2">
                  <div className="min-w-0">
                    <h4 className="text-sm font-bold text-slate-900 dark:text-white">
                      {model.modelName}
                    </h4>
                    <div className="text-xs text-slate-500 dark:text-slate-400 font-mono-num">
                      v{model.modelVersion} · {model.commonSample.predictionCount.toLocaleString()}{' '}
                      {model.commonSample.predictionCount === 1 ? 'prediction' : 'predictions'}
                      {model.isBenchmarkModel ? ' · Benchmark' : ''}
                    </div>
                  </div>
                  <div className="text-right shrink-0">
                    <div className="text-[11px] text-slate-500 dark:text-slate-400">MAE</div>
                    <div className="text-lg font-extrabold font-mono-num text-slate-900 dark:text-white leading-tight">
                      {formatNullablePoints(model.commonSample.mae)}
                    </div>
                  </div>
                </div>

                <div className="grid grid-cols-2 gap-3 pt-2 border-t border-slate-100 dark:border-slate-800">
                  <div>
                    <div className="text-xs text-slate-500 dark:text-slate-400">Mean signed bias</div>
                    <div className="text-sm font-bold font-mono-num text-slate-900 dark:text-white mt-0.5">
                      {formatNullableSignedBias(model.commonSample.meanBias)}
                    </div>
                  </div>
                  <div>
                    <div className="text-xs text-slate-500 dark:text-slate-400">Within 3 pts</div>
                    <div className="text-sm font-bold font-mono-num text-slate-900 dark:text-white mt-0.5">
                      {formatNullablePct(model.commonSample.within3Pct)}
                    </div>
                  </div>
                  <div>
                    <div className="text-xs text-slate-500 dark:text-slate-400">Within 5 pts</div>
                    <div className="text-sm font-bold font-mono-num text-slate-900 dark:text-white mt-0.5">
                      {formatNullablePct(model.commonSample.within5Pct)}
                    </div>
                  </div>
                  <div>
                    <div className="text-xs text-slate-500 dark:text-slate-400">Within 10 pts</div>
                    <div className="text-sm font-bold font-mono-num text-slate-900 dark:text-white mt-0.5">
                      {formatNullablePct(model.commonSample.within10Pct)}
                    </div>
                  </div>
                </div>

                {model.baselineDelta && (
                  <div className="pt-2 border-t border-slate-100 dark:border-slate-800 space-y-1.5">
                    <div className="text-[11px] font-semibold text-slate-500 dark:text-slate-400">
                      {model.baselineDelta.isBaseline
                        ? 'Baseline benchmark (Season Average)'
                        : 'vs Season Average'}
                    </div>
                    {!model.baselineDelta.isBaseline && (
                      <div className="grid grid-cols-2 sm:grid-cols-5 gap-2 text-xs font-mono-num">
                        <div>
                          <span className="text-[11px] text-slate-500 dark:text-slate-400 block">
                            MAE Δ
                          </span>
                          <span
                            className={`font-bold ${
                              typeof model.baselineDelta.maeDelta === 'number' &&
                              model.baselineDelta.maeDelta < -1e-9
                                ? 'text-emerald-600 dark:text-emerald-400'
                                : typeof model.baselineDelta.maeDelta === 'number' &&
                                    model.baselineDelta.maeDelta > 1e-9
                                  ? 'text-rose-600 dark:text-rose-400'
                                  : 'text-slate-900 dark:text-white'
                            }`}
                          >
                            {formatNullableSignedBias(model.baselineDelta.maeDelta)}
                          </span>
                        </div>
                        <div>
                          <span className="text-[11px] text-slate-500 dark:text-slate-400 block">
                            Bias Δ
                          </span>
                          <span className="font-bold text-slate-900 dark:text-white">
                            {formatNullableSignedBias(model.baselineDelta.meanBiasDelta)}
                          </span>
                        </div>
                        <div>
                          <span className="text-[11px] text-slate-500 dark:text-slate-400 block">
                            W3 Δ
                          </span>
                          <span
                            className={`font-bold ${
                              typeof model.baselineDelta.within3PctDelta === 'number' &&
                              model.baselineDelta.within3PctDelta > 1e-9
                                ? 'text-emerald-600 dark:text-emerald-400'
                                : typeof model.baselineDelta.within3PctDelta === 'number' &&
                                    model.baselineDelta.within3PctDelta < -1e-9
                                  ? 'text-rose-600 dark:text-rose-400'
                                  : 'text-slate-900 dark:text-white'
                            }`}
                          >
                            {formatNullableSignedPctDelta(model.baselineDelta.within3PctDelta)}
                          </span>
                        </div>
                        <div>
                          <span className="text-[11px] text-slate-500 dark:text-slate-400 block">
                            W5 Δ
                          </span>
                          <span
                            className={`font-bold ${
                              typeof model.baselineDelta.within5PctDelta === 'number' &&
                              model.baselineDelta.within5PctDelta > 1e-9
                                ? 'text-emerald-600 dark:text-emerald-400'
                                : typeof model.baselineDelta.within5PctDelta === 'number' &&
                                    model.baselineDelta.within5PctDelta < -1e-9
                                  ? 'text-rose-600 dark:text-rose-400'
                                  : 'text-slate-900 dark:text-white'
                            }`}
                          >
                            {formatNullableSignedPctDelta(model.baselineDelta.within5PctDelta)}
                          </span>
                        </div>
                        <div>
                          <span className="text-[11px] text-slate-500 dark:text-slate-400 block">
                            W10 Δ
                          </span>
                          <span
                            className={`font-bold ${
                              typeof model.baselineDelta.within10PctDelta === 'number' &&
                              model.baselineDelta.within10PctDelta > 1e-9
                                ? 'text-emerald-600 dark:text-emerald-400'
                                : typeof model.baselineDelta.within10PctDelta === 'number' &&
                                    model.baselineDelta.within10PctDelta < -1e-9
                                  ? 'text-rose-600 dark:text-rose-400'
                                  : 'text-slate-900 dark:text-white'
                            }`}
                          >
                            {formatNullableSignedPctDelta(model.baselineDelta.within10PctDelta)}
                          </span>
                        </div>
                      </div>
                    )}
                  </div>
                )}

                {model.commonSample.smallSample && model.commonSample.smallSampleWarning && (
                  <p className="text-xs text-amber-700 dark:text-amber-400">
                    {model.commonSample.smallSampleWarning}
                  </p>
                )}
              </article>
            ))}
          </section>

          {/* Collapsible Player Breakdown */}
          <section className="rounded-2xl bg-white dark:bg-[#141922] border border-slate-200 dark:border-slate-800 p-4">
            <button
              type="button"
              aria-expanded={playersOpen}
              onClick={() => setPlayersOpen((open) => !open)}
              className="w-full min-h-[44px] flex items-center justify-between gap-2 text-left focus:outline-none focus-visible:ring-2 focus-visible:ring-[#ff5a1f]/40 rounded-lg"
            >
              <div>
                <h3 className="text-sm font-bold text-slate-900 dark:text-white">
                  Player breakdown
                </h3>
                <p className="text-xs text-slate-500 dark:text-slate-400 font-mono-num">
                  {activeBreakdownModel
                    ? `${activeBreakdownModel.byPlayer.length.toLocaleString()} players evaluated`
                    : 'No player groupings'}
                </p>
              </div>
              {playersOpen ? (
                <ChevronUp className="w-4 h-4 text-slate-500 shrink-0" aria-hidden="true" />
              ) : (
                <ChevronDown className="w-4 h-4 text-slate-500 shrink-0" aria-hidden="true" />
              )}
            </button>

            {playersOpen && activeBreakdownModel && (
              <div className="mt-3 pt-3 border-t border-slate-100 dark:border-slate-800 space-y-3">
                {activeReport.models.length > 1 && (
                  <label className="block space-y-1">
                    <span className="text-xs font-medium text-slate-500 dark:text-slate-400">
                      Model
                    </span>
                    <select
                      aria-label="Choose model for player breakdown"
                      value={activeBreakdownModel.modelId}
                      onChange={(e) => setSelectedBreakdownModelId(e.target.value)}
                      className="w-full min-h-[44px] px-3 rounded-xl border border-slate-200 dark:border-slate-800 bg-[#f4f5f8] dark:bg-[#0b0e14] text-sm font-medium text-slate-900 dark:text-white focus:outline-none focus-visible:ring-2 focus-visible:ring-[#ff5a1f]/40 focus:border-[#ff5a1f]"
                    >
                      {activeReport.models.map((m) => (
                        <option key={m.modelId} value={m.modelId}>
                          {m.modelName} (v{m.modelVersion})
                        </option>
                      ))}
                    </select>
                  </label>
                )}

                {activeBreakdownModel.byPlayer.length === 0 ? (
                  <p className="text-xs text-slate-500 dark:text-slate-400">
                    No player evaluations in the common sample.
                  </p>
                ) : (
                  <div className="divide-y divide-slate-100 dark:divide-slate-800">
                    {activeBreakdownModel.byPlayer.map((row) => (
                      <div key={row.key} className="py-3 first:pt-0 last:pb-0 space-y-1.5">
                        <div className="flex items-baseline justify-between gap-2">
                          <div className="text-sm font-bold text-slate-900 dark:text-white truncate">
                            {row.playerName || `Player ${row.playerId}`}
                          </div>
                          <span className="text-xs font-mono-num text-slate-500 dark:text-slate-400 shrink-0">
                            {row.predictionCount.toLocaleString()} {row.predictionCount === 1 ? 'game' : 'games'}
                          </span>
                        </div>
                        <div className="grid grid-cols-3 gap-2 text-xs font-mono-num">
                          <div>
                            <span className="text-slate-500 dark:text-slate-400 block">MAE</span>
                            <span className="font-bold text-slate-900 dark:text-white">
                              {formatNullablePoints(row.mae)}
                            </span>
                          </div>
                          <div>
                            <span className="text-slate-500 dark:text-slate-400 block">Bias</span>
                            <span className="font-bold text-slate-900 dark:text-white">
                              {formatNullableSignedBias(row.meanBias)}
                            </span>
                          </div>
                          <div>
                            <span className="text-slate-500 dark:text-slate-400 block">Within 5</span>
                            <span className="font-bold text-slate-900 dark:text-white">
                              {formatNullablePct(row.within5Pct)}
                            </span>
                          </div>
                        </div>
                        {row.smallSample && (
                          <div className="text-[11px] text-amber-700 dark:text-amber-400">
                            Small sample ({row.predictionCount} &lt; {row.smallSampleThreshold})
                          </div>
                        )}
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}
          </section>

          {/* Collapsible Points-Range Breakdown */}
          <section className="rounded-2xl bg-white dark:bg-[#141922] border border-slate-200 dark:border-slate-800 p-4">
            <button
              type="button"
              aria-expanded={bandsOpen}
              onClick={() => setBandsOpen((open) => !open)}
              className="w-full min-h-[44px] flex items-center justify-between gap-2 text-left focus:outline-none focus-visible:ring-2 focus-visible:ring-[#ff5a1f]/40 rounded-lg"
            >
              <div>
                <h3 className="text-sm font-bold text-slate-900 dark:text-white">
                  Points-range breakdown
                </h3>
                <p className="text-xs text-slate-500 dark:text-slate-400 font-mono-num">
                  {activeBreakdownModel
                    ? `${activeBreakdownModel.byPointsBand.length.toLocaleString()} predicted bands`
                    : 'No band groupings'}
                </p>
              </div>
              {bandsOpen ? (
                <ChevronUp className="w-4 h-4 text-slate-500 shrink-0" aria-hidden="true" />
              ) : (
                <ChevronDown className="w-4 h-4 text-slate-500 shrink-0" aria-hidden="true" />
              )}
            </button>

            {bandsOpen && activeBreakdownModel && (
              <div className="mt-3 pt-3 border-t border-slate-100 dark:border-slate-800 space-y-3">
                {activeReport.models.length > 1 && (
                  <label className="block space-y-1">
                    <span className="text-xs font-medium text-slate-500 dark:text-slate-400">
                      Model
                    </span>
                    <select
                      aria-label="Choose model for points-range breakdown"
                      value={activeBreakdownModel.modelId}
                      onChange={(e) => setSelectedBreakdownModelId(e.target.value)}
                      className="w-full min-h-[44px] px-3 rounded-xl border border-slate-200 dark:border-slate-800 bg-[#f4f5f8] dark:bg-[#0b0e14] text-sm font-medium text-slate-900 dark:text-white focus:outline-none focus-visible:ring-2 focus-visible:ring-[#ff5a1f]/40 focus:border-[#ff5a1f]"
                    >
                      {activeReport.models.map((m) => (
                        <option key={m.modelId} value={m.modelId}>
                          {m.modelName} (v{m.modelVersion})
                        </option>
                      ))}
                    </select>
                  </label>
                )}

                {activeBreakdownModel.byPointsBand.length === 0 ? (
                  <p className="text-xs text-slate-500 dark:text-slate-400">
                    No points-range groupings in the common sample.
                  </p>
                ) : (
                  <div className="divide-y divide-slate-100 dark:divide-slate-800">
                    {activeBreakdownModel.byPointsBand.map((row) => (
                      <div key={row.key} className="py-3 first:pt-0 last:pb-0 space-y-1.5">
                        <div className="flex items-baseline justify-between gap-2">
                          <span className="text-sm font-bold text-slate-900 dark:text-white">
                            {row.label}
                          </span>
                          <span className="text-xs font-mono-num text-slate-500 dark:text-slate-400 shrink-0">
                            {row.predictionCount.toLocaleString()} {row.predictionCount === 1 ? 'game' : 'games'}
                          </span>
                        </div>
                        <div className="grid grid-cols-3 gap-2 text-xs font-mono-num">
                          <div>
                            <span className="text-slate-500 dark:text-slate-400 block">MAE</span>
                            <span className="font-bold text-slate-900 dark:text-white">
                              {formatNullablePoints(row.mae)}
                            </span>
                          </div>
                          <div>
                            <span className="text-slate-500 dark:text-slate-400 block">Bias</span>
                            <span className="font-bold text-slate-900 dark:text-white">
                              {formatNullableSignedBias(row.meanBias)}
                            </span>
                          </div>
                          <div>
                            <span className="text-slate-500 dark:text-slate-400 block">Within 3/5/10</span>
                            <span className="font-bold text-slate-900 dark:text-white">
                              {formatNullablePct(row.within3Pct, 0)} / {formatNullablePct(row.within5Pct, 0)} / {formatNullablePct(row.within10Pct, 0)}
                            </span>
                          </div>
                        </div>
                        {row.smallSample && (
                          <div className="text-[11px] text-amber-700 dark:text-amber-400">
                            Small sample ({row.predictionCount} &lt; {row.smallSampleThreshold})
                          </div>
                        )}
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}
          </section>
        </>
      )}

      {/* Claude Experimental Note */}
      <section className="rounded-2xl bg-white dark:bg-[#141922] border border-slate-200 dark:border-slate-800 p-4 flex items-start gap-3">
        <Info className="w-4 h-4 text-slate-500 dark:text-slate-400 mt-0.5 shrink-0" aria-hidden="true" />
        <div className="space-y-1 text-xs text-slate-600 dark:text-slate-300">
          <h3 className="font-bold text-slate-900 dark:text-white">
            About Claude Experimental
          </h3>
          <p>
            Claude Experimental v1.0.0 keeps the unadjusted season-average baseline; its proposed opponent-defence, missing-teammate, and expected-minutes adjustment slots are not currently applied. The eight separate Claude Exp: Minutes variants evaluate expected-minutes adjustments read-only using historical data only and never affect the live prediction engine or auto-promote any model.
          </p>
        </div>
      </section>
    </div>
  );
};
