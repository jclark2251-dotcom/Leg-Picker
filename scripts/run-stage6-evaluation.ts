import fs from 'node:fs';
import path from 'node:path';
import {
  BENCHMARK_MODEL_ID,
  DEFAULT_MIN_PRIOR_GAMES,
  createDefaultModels,
  evaluateModels,
  type ExclusionReasonCode,
  type HistoricalPlayerGameInput,
  type ModelComparisonReport,
} from '../src/lib/modelPerformanceLab';
import { createAllExpectedMinutesModels } from '../src/lib/modelLabExpectedMinutes';
import {
  OPPONENT_DEFENSE_MODEL_IDS,
  buildOpponentDefenseContext,
  buildTeamDefenseRegistryFromGames,
  createAllOpponentDefenseModels,
  type HistoricalTeamGameScoreInput,
  type TeamDefenseRegistry,
} from '../src/lib/modelLabOpponentDefense';

/**
 * Stage 6: Opponent Defensive Adjustments evaluation runner.
 *
 * Modes:
 *   1. --input=<path-to-json>  Evaluate a real `leg-picker-history` export JSON file.
 *                              Accepts either:
 *                                - { playerGames: HistoricalPlayerGameInput[], teamGames?: HistoricalTeamGameScoreInput[], exportDiagnostics?: ... }
 *                                - HistoricalPlayerGameInput[]
 *                              Optional flags:
 *                                --min-prior-games=<int>   (default: 5, range: 0..50)
 *                                --report-json=<path>      Write structured JSON report (NO raw player rows).
 *                                --report-md=<path>        Write Markdown report summary.
 *                              Strictly separates Regular Season (2), Playoffs (3), and Play-In (5).
 *   2. --smoke-test            Runs a clearly labeled synthetic pipeline smoke test only.
 *                              Uses separate teamGames for TeamDefenseRegistry (zero feeder rows
 *                              in common target samples) and distinct per-season data.
 *                              NEVER reports synthetic results as real NBA findings.
 *   3. (no flags)              Refuses to fabricate real NBA results and exits with code 2.
 */

const SEASON_TYPES: ReadonlyArray<{ code: 2 | 3 | 5; label: string }> = [
  { code: 2, label: 'Regular Season (2)' },
  { code: 3, label: 'Playoffs (3)' },
  { code: 5, label: 'Play-In (5)' },
];

const SEASON_LABELS: ReadonlyArray<{ year: number; label: string }> = [
  { year: 2025, label: '2024-25' },
  { year: 2026, label: '2025-26' },
  { year: 2027, label: '2026-27' },
];

interface RealExportPayload {
  playerGames: HistoricalPlayerGameInput[];
  teamGames?: HistoricalTeamGameScoreInput[];
  exportedAt?: string;
  source?: string;
  exportDiagnostics?: Record<string, unknown>;
}

interface ModelRowSummary {
  modelId: string;
  modelName: string;
  modelVersion: string;
  isBenchmark: boolean;
  commonSampleCount: number;
  mae: number | null;
  meanBias: number | null;
  within3Pct: number | null;
  within5Pct: number | null;
  within10Pct: number | null;
  maeDeltaVsSeasonAvg: number | null;
  within3PctDeltaVsSeasonAvg: number | null;
}

interface DefenseAvailabilitySummary {
  modelId: string;
  commonTargetCount: number;
  appliedCount: number;
  unavailableCount: number;
  insufficientSampleCount: number;
  notAppliedCount: number;
  leagueAvgFallbackCount: number;
}

interface SliceEvaluationSummary {
  id: string;
  title: string;
  scope: 'overall' | 'season';
  seasonYear: number | null;
  seasonLabel: string;
  seasonType: 2 | 3 | 5;
  seasonTypeLabel: string;
  defenseSource: string;
  excludedMissingScoreGames: number;
  filterFunnel: {
    inputPlayerGameRows: number;
    eligibleRecords: number;
    excludedRecords: number;
    exclusionCounts: Partial<Record<ExclusionReasonCode, number>>;
    skippedInsufficientPriorGames: number;
    commonTargetGames: number;
    allModelsShareIdenticalCommonSample: boolean;
  };
  warnings: string[];
  benchmarkModelId: string;
  models: ModelRowSummary[];
  defenseAvailability: DefenseAvailabilitySummary[];
}

interface Stage6FullReport {
  reportType: 'stage6_real_data_evaluation' | 'stage6_synthetic_smoke_test';
  isSyntheticSmokeTest: boolean;
  generatedAt: string;
  source: string;
  minPriorGames: number;
  minPriorGamesScope: 'season';
  totalPlayerGameRowsLoaded: number;
  totalTeamGameRowsLoaded: number;
  defenseRegistrySummary: {
    source: 'hist_games' | 'player_games';
    seasonTypeScopes: number;
    excludedMissingScoreCount: number;
  };
  exportDiagnostics: Record<string, unknown> | null;
  warnings: string[];
  slices: SliceEvaluationSummary[];
}

interface SyntheticTeamProfile {
  teamId: string;
  basePapgHome: number;
  basePapgAway: number;
}

interface SyntheticPlayerProfile {
  playerId: string;
  name: string;
  teamId: string;
  basePpm: number;
  minutesBase: number;
}

function buildSmokeTestData(): {
  playerGames: HistoricalPlayerGameInput[];
  teamGames: HistoricalTeamGameScoreInput[];
} {
  const playerGames: HistoricalPlayerGameInput[] = [];
  const teamGames: HistoricalTeamGameScoreInput[] = [];

  const teams: SyntheticTeamProfile[] = [
    { teamId: '2', basePapgHome: 104, basePapgAway: 108 },
    { teamId: '16', basePapgHome: 103, basePapgAway: 107 },
    { teamId: '13', basePapgHome: 111, basePapgAway: 115 },
    { teamId: '18', basePapgHome: 109, basePapgAway: 113 },
    { teamId: '27', basePapgHome: 119, basePapgAway: 124 },
    { teamId: '30', basePapgHome: 118, basePapgAway: 122 },
  ];

  const players: SyntheticPlayerProfile[] = [
    { playerId: 'smoke_p1', name: 'Smoke Player 1', teamId: '13', basePpm: 0.70, minutesBase: 34 },
    { playerId: 'smoke_p2', name: 'Smoke Player 2', teamId: '13', basePpm: 0.52, minutesBase: 30 },
    { playerId: 'smoke_p3', name: 'Smoke Player 3', teamId: '2', basePpm: 0.61, minutesBase: 32 },
    { playerId: 'smoke_p4', name: 'Smoke Player 4', teamId: '16', basePpm: 0.56, minutesBase: 26 },
  ];

  const seasonConfigs = [
    { seasonYear: 2025, startYear: 2024, paceOffset: -3.0, playerPtsShift: -1.5, gameCount: 18 },
    { seasonYear: 2026, startYear: 2025, paceOffset: 0.0, playerPtsShift: 0.0, gameCount: 22 },
    { seasonYear: 2027, startYear: 2026, paceOffset: 4.5, playerPtsShift: 2.0, gameCount: 14 },
  ];

  for (const sc of seasonConfigs) {
    const baseMs = Date.UTC(sc.startYear, 9, 22, 23, 0, 0);

    for (let gIdx = 0; gIdx < 16; gIdx++) {
      const gameMs = baseMs + gIdx * 86_400_000;
      const gameIso = new Date(gameMs).toISOString();
      for (let tIdx = 0; tIdx < teams.length; tIdx += 2) {
        const home = teams[(tIdx + gIdx) % teams.length];
        const away = teams[(tIdx + 1 + gIdx) % teams.length];
        if (home.teamId === away.teamId) continue;

        const homeNoise = (((gIdx * 7 + tIdx * 3 + sc.seasonYear) % 13) - 6);
        const awayNoise = (((gIdx * 5 + tIdx * 11 + sc.seasonYear) % 13) - 6);

        teamGames.push({
          eventId: `smoke_team_${sc.seasonYear}_${gIdx}_${tIdx}`,
          gameDateUtc: gameIso,
          gameTimestampMs: gameMs,
          seasonYear: sc.seasonYear,
          seasonType: 2,
          homeTeamId: home.teamId,
          awayTeamId: away.teamId,
          homeScore: Math.round(away.basePapgAway + sc.paceOffset + homeNoise),
          awayScore: Math.round(home.basePapgHome + sc.paceOffset + awayNoise),
          completed: true,
        });
      }
    }

    for (let pIdx = 0; pIdx < players.length; pIdx++) {
      const player = players[pIdx];
      for (let i = 0; i < sc.gameCount; i++) {
        const gameMs = baseMs + (16 + i) * 2 * 86_400_000;
        const gameIso = new Date(gameMs).toISOString();
        const opp = teams[(i + pIdx + sc.seasonYear) % teams.length];
        const isHome = (i + pIdx) % 2 === 0;
        const minutes = player.minutesBase + (((i * 3 + pIdx + sc.seasonYear) % 9) - 4);
        const noise = (((i * 11 + pIdx * 5 + sc.seasonYear) % 15) - 7) * 0.6;
        const pts = Math.max(0, Math.round(minutes * player.basePpm + sc.playerPtsShift + noise));

        playerGames.push({
          playerId: player.playerId,
          playerName: player.name,
          eventId: `smoke_game_${sc.seasonYear}_${player.playerId}_${i}`,
          gameDateUtc: gameIso,
          gameDate: gameIso.slice(0, 10),
          gameTimestampMs: gameMs,
          seasonYear: sc.seasonYear,
          seasonType: 2,
          teamId: player.teamId,
          oppTeamId: opp.teamId === player.teamId ? teams[(i + 1) % teams.length].teamId : opp.teamId,
          isHome,
          gameCompleted: true,
          playerStatus: 'played',
          statsComplete: true,
          valuesComplete: true,
          min: minutes,
          pts,
        });
      }
    }
  }

  return { playerGames, teamGames };
}

function computeDefenseAvailability(
  report: ModelComparisonReport,
  registry: Readonly<TeamDefenseRegistry> | undefined
): DefenseAvailabilitySummary[] {
  const summaries: DefenseAvailabilitySummary[] = [];
  const oppModelIdSet = new Set<string>(OPPONENT_DEFENSE_MODEL_IDS);

  for (const m of report.models) {
    if (!oppModelIdSet.has(m.modelId)) continue;
    const preds = report.commonPredictionsByModel[m.modelId] ?? [];
    let appliedCount = 0;
    let unavailableCount = 0;
    let insufficientSampleCount = 0;
    let notAppliedCount = 0;
    let leagueAvgFallbackCount = 0;

    for (const p of preds) {
      const adj = p.adjustments?.find((a) => a.id === 'opponent_defense');
      if (!adj) {
        notAppliedCount++;
      } else if (adj.applied) {
        appliedCount++;
      } else if (adj.note.toLowerCase().includes('insufficient opponent history')) {
        insufficientSampleCount++;
      } else if (adj.status === 'unavailable') {
        unavailableCount++;
      } else {
        notAppliedCount++;
      }

      if (registry && p.oppTeamId) {
        const ctx = buildOpponentDefenseContext(
          registry,
          p.oppTeamId,
          p.timestampMs,
          p.seasonYear,
          p.isHome ?? null,
          p.seasonType ?? null
        );
        if (ctx.leagueAvgUsedFallback) {
          leagueAvgFallbackCount++;
        }
      }
    }

    summaries.push({
      modelId: m.modelId,
      commonTargetCount: preds.length,
      appliedCount,
      unavailableCount,
      insufficientSampleCount,
      notAppliedCount,
      leagueAvgFallbackCount,
    });
  }

  return summaries;
}

function summarizeSlice(
  meta: {
    id: string;
    title: string;
    scope: 'overall' | 'season';
    seasonYear: number | null;
    seasonLabel: string;
    seasonType: 2 | 3 | 5;
    seasonTypeLabel: string;
  },
  report: ModelComparisonReport,
  inputCount: number,
  registry: Readonly<TeamDefenseRegistry> | undefined,
  defenseSource: string
): SliceEvaluationSummary {
  const benchmark = report.models.find((m) => m.modelId === BENCHMARK_MODEL_ID);
  const benchmarkMae = benchmark?.commonSample.mae ?? null;
  const benchmarkW3 = benchmark?.commonSample.within3Pct ?? null;

  const commonCount = report.commonTargetKeys.length;
  const allModelsShareIdenticalCommonSample = report.models.every(
    (m) => m.commonSampleCount === commonCount
  );

  const models: ModelRowSummary[] = report.models.map((m) => {
    const isBenchmark = m.modelId === BENCHMARK_MODEL_ID;
    const maeDeltaVsSeasonAvg =
      isBenchmark || m.commonSample.mae === null || benchmarkMae === null
        ? null
        : m.commonSample.mae - benchmarkMae;
    const within3PctDeltaVsSeasonAvg =
      isBenchmark || m.commonSample.within3Pct === null || benchmarkW3 === null
        ? null
        : m.commonSample.within3Pct - benchmarkW3;

    return {
      modelId: m.modelId,
      modelName: m.modelName,
      modelVersion: m.modelVersion,
      isBenchmark,
      commonSampleCount: m.commonSampleCount,
      mae: m.commonSample.mae,
      meanBias: m.commonSample.meanBias,
      within3Pct: m.commonSample.within3Pct,
      within5Pct: m.commonSample.within5Pct,
      within10Pct: m.commonSample.within10Pct,
      maeDeltaVsSeasonAvg,
      within3PctDeltaVsSeasonAvg,
    };
  });

  const warnings: string[] = [];
  if (inputCount === 0) {
    warnings.push('No player-game records available for this slice.');
  } else if (commonCount === 0) {
    warnings.push('Zero eligible common target games remained after filtering and minPriorGames gating.');
  } else if (commonCount < report.config.smallSampleThreshold) {
    warnings.push(
      `Small sample warning: commonTargetGames=${commonCount} (< ${report.config.smallSampleThreshold} threshold). Interpret metrics cautiously.`
    );
  }
  if (!allModelsShareIdenticalCommonSample) {
    warnings.push('Model parity warning: not all models reported identical commonSampleCount.');
  }

  const defenseAvailability = computeDefenseAvailability(report, registry);
  const totalLeagueFallback = defenseAvailability.reduce(
    (acc, d) => acc + d.leagueAvgFallbackCount,
    0
  );
  if (totalLeagueFallback > 0) {
    warnings.push(
      `League-average fallback (112.0) was triggered across ${totalLeagueFallback} opponent-defense model-game evaluation(s) due to < 10 prior completed team-games.`
    );
  }

  return {
    id: meta.id,
    title: meta.title,
    scope: meta.scope,
    seasonYear: meta.seasonYear,
    seasonLabel: meta.seasonLabel,
    seasonType: meta.seasonType,
    seasonTypeLabel: meta.seasonTypeLabel,
    defenseSource,
    excludedMissingScoreGames: registry?.excludedMissingScoreCount ?? 0,
    filterFunnel: {
      inputPlayerGameRows: inputCount,
      eligibleRecords: report.summary.totalEligibleRecords,
      excludedRecords: report.summary.totalExcludedRecords,
      exclusionCounts: report.summary.exclusionCounts,
      skippedInsufficientPriorGames: report.skippedInsufficientHistory.length,
      commonTargetGames: commonCount,
      allModelsShareIdenticalCommonSample,
    },
    warnings,
    benchmarkModelId: report.benchmarkModelId,
    models,
    defenseAvailability,
  };
}

function formatRow(m: ModelRowSummary): string {
  const maeStr = m.mae !== null ? m.mae.toFixed(3) : '-';
  const biasStr = m.meanBias !== null ? (m.meanBias >= 0 ? `+${m.meanBias.toFixed(3)}` : m.meanBias.toFixed(3)) : '-';
  const w3Str = m.within3Pct !== null ? `${m.within3Pct.toFixed(1)}%` : '-';
  const w5Str = m.within5Pct !== null ? `${m.within5Pct.toFixed(1)}%` : '-';
  const w10Str = m.within10Pct !== null ? `${m.within10Pct.toFixed(1)}%` : '-';
  const maeDeltaStr = m.isBenchmark
    ? 'baseline'
    : m.maeDeltaVsSeasonAvg !== null
      ? m.maeDeltaVsSeasonAvg > 0
        ? `+${m.maeDeltaVsSeasonAvg.toFixed(3)}`
        : m.maeDeltaVsSeasonAvg.toFixed(3)
      : '-';
  const w3DeltaStr = m.isBenchmark
    ? 'baseline'
    : m.within3PctDeltaVsSeasonAvg !== null
      ? m.within3PctDeltaVsSeasonAvg >= 0
        ? `+${m.within3PctDeltaVsSeasonAvg.toFixed(1)}%`
        : `${m.within3PctDeltaVsSeasonAvg.toFixed(1)}%`
      : '-';

  return `| \`${m.modelId}\` | ${m.modelName} | ${m.commonSampleCount} | ${maeStr} | ${biasStr} | ${w3Str} | ${w5Str} | ${w10Str} | ${maeDeltaStr} | ${w3DeltaStr} |`;
}

function renderMarkdownReport(report: Stage6FullReport): string {
  const lines: string[] = [];
  const banner = report.isSyntheticSmokeTest
    ? '# [SMOKE TEST ONLY — SYNTHETIC DATA, NOT REAL NBA RESULTS]'
    : '# Stage 6 Real Historical NBA Evaluation Report';
  lines.push(banner);
  lines.push('');
  lines.push(`- **Generated at**: ${report.generatedAt}`);
  lines.push(`- **Source**: \`${report.source}\``);
  lines.push(`- **Player-game rows loaded**: ${report.totalPlayerGameRowsLoaded}`);
  lines.push(`- **Separate team-game rows loaded**: ${report.totalTeamGameRowsLoaded}`);
  lines.push(
    `- **Defense registry**: \`${report.defenseRegistrySummary.source}\` (${report.defenseRegistrySummary.seasonTypeScopes} season/type scope(s), excluded missing scores=${report.defenseRegistrySummary.excludedMissingScoreCount})`
  );
  lines.push(`- **minPriorGames**: ${report.minPriorGames} (same-season scope)`);
  lines.push('');

  if (report.warnings.length > 0) {
    lines.push('## Dataset Warnings');
    lines.push('');
    for (const w of report.warnings) {
      lines.push(`- ${w}`);
    }
    lines.push('');
  }

  for (const slice of report.slices) {
    lines.push(`## ${slice.title}`);
    lines.push('');
    const f = slice.filterFunnel;
    lines.push(
      `Filter funnel: input=${f.inputPlayerGameRows} -> eligible=${f.eligibleRecords} ` +
        `(excluded=${f.excludedRecords}) -> skipped_min_prior=${f.skippedInsufficientPriorGames} ` +
        `-> common_target_games=${f.commonTargetGames} | all_models_parity=${f.allModelsShareIdenticalCommonSample}`
    );
    lines.push('');

    if (Object.keys(f.exclusionCounts).length > 0) {
      lines.push(`Exclusions: ${JSON.stringify(f.exclusionCounts)}`);
      lines.push('');
    }

    if (slice.warnings.length > 0) {
      for (const w of slice.warnings) {
        lines.push(`> Warning: ${w}`);
      }
      lines.push('');
    }

    if (f.commonTargetGames === 0) {
      lines.push('No common evaluable target games for this slice.');
      lines.push('');
      continue;
    }

    lines.push(
      '| Model ID | Display Name | N | MAE | Bias | W3% | W5% | W10% | vs SeasonAvg MAE | vs SeasonAvg W3% |'
    );
    lines.push('|:---|:---|---:|---:|---:|---:|---:|---:|---:|---:|');
    for (const m of slice.models) {
      lines.push(formatRow(m));
    }
    lines.push('');

    lines.push('### Opponent Defense Availability & Fallback Counts');
    lines.push('');
    lines.push('| Model ID | Common N | Applied | Insufficient History | Unavailable | League Fallback (112.0) |');
    lines.push('|:---|---:|---:|---:|---:|---:|');
    for (const d of slice.defenseAvailability) {
      lines.push(
        `| \`${d.modelId}\` | ${d.commonTargetCount} | ${d.appliedCount} | ${d.insufficientSampleCount} | ${d.unavailableCount} | ${d.leagueAvgFallbackCount} |`
      );
    }
    lines.push('');
  }

  if (report.isSyntheticSmokeTest) {
    lines.push('---');
    lines.push('**END SMOKE TEST**: Do NOT cite these synthetic numbers as empirical NBA validation.');
    lines.push('');
  }

  return `${lines.join('\n')}\n`;
}

function evaluateDataset(
  meta: {
    reportType: 'stage6_real_data_evaluation' | 'stage6_synthetic_smoke_test';
    isSyntheticSmokeTest: boolean;
    source: string;
    exportDiagnostics: Record<string, unknown> | null;
  },
  playerGames: readonly HistoricalPlayerGameInput[],
  teamGames: readonly HistoricalTeamGameScoreInput[] | undefined,
  minPriorGames: number
): Stage6FullReport {
  const allModels = [
    ...createDefaultModels(),
    ...createAllExpectedMinutesModels(),
    ...createAllOpponentDefenseModels(),
  ];

  const registry: Readonly<TeamDefenseRegistry> | undefined =
    teamGames && teamGames.length > 0 ? buildTeamDefenseRegistryFromGames(teamGames) : undefined;
  const defenseSource = registry ? 'hist_games' : 'player_games';
  const defenseLabel = registry
    ? `hist_games (${registry.allGamesBySeasonType.size} scope(s), excluded_missing_scores=${registry.excludedMissingScoreCount})`
    : 'player_games (no separate teamGames provided)';

  const slices: SliceEvaluationSummary[] = [];
  const topWarnings: string[] = [];

  if (!registry) {
    topWarnings.push(
      'No separate teamGames array was supplied; opponent defense registry was derived from player-game rows.'
    );
  } else if (registry.excludedMissingScoreCount > 0) {
    topWarnings.push(
      `Excluded ${registry.excludedMissingScoreCount} incomplete or missing-score team-game record(s) from the defense registry without fabricating scores.`
    );
  }

  for (const st of SEASON_TYPES) {
    const stRows = playerGames.filter((r) => r.seasonType === st.code);
    if (stRows.length === 0) {
      topWarnings.push(`No player-game records found for ${st.label}.`);
      continue;
    }

    const overallReport = evaluateModels(stRows, allModels, {
      minPriorGames,
      minPriorGamesScope: 'season',
      teamDefenseRegistry: registry,
    });
    slices.push(
      summarizeSlice(
        {
          id: `overall_type_${st.code}`,
          title: `Overall — ${st.label}`,
          scope: 'overall',
          seasonYear: null,
          seasonLabel: 'overall',
          seasonType: st.code,
          seasonTypeLabel: st.label,
        },
        overallReport,
        stRows.length,
        registry,
        defenseLabel
      )
    );

    for (const season of SEASON_LABELS) {
      const seasonRows = stRows.filter((r) => r.seasonYear === season.year);
      if (seasonRows.length === 0) {
        topWarnings.push(`No player-game records found for Season ${season.label} (${season.year}) — ${st.label}.`);
        continue;
      }
      const seasonReport = evaluateModels(seasonRows, allModels, {
        minPriorGames,
        minPriorGamesScope: 'season',
        teamDefenseRegistry: registry,
      });
      slices.push(
        summarizeSlice(
          {
            id: `season_${season.year}_type_${st.code}`,
            title: `Season ${season.label} (seasonYear=${season.year}) — ${st.label}`,
            scope: 'season',
            seasonYear: season.year,
            seasonLabel: season.label,
            seasonType: st.code,
            seasonTypeLabel: st.label,
          },
          seasonReport,
          seasonRows.length,
          registry,
          defenseLabel
        )
      );
    }
  }

  return {
    reportType: meta.reportType,
    isSyntheticSmokeTest: meta.isSyntheticSmokeTest,
    generatedAt: new Date().toISOString(),
    source: meta.source,
    minPriorGames,
    minPriorGamesScope: 'season',
    totalPlayerGameRowsLoaded: playerGames.length,
    totalTeamGameRowsLoaded: teamGames?.length ?? 0,
    defenseRegistrySummary: {
      source: defenseSource,
      seasonTypeScopes: registry?.allGamesBySeasonType.size ?? 0,
      excludedMissingScoreCount: registry?.excludedMissingScoreCount ?? 0,
    },
    exportDiagnostics: meta.exportDiagnostics,
    warnings: topWarnings,
    slices,
  };
}

function loadRealExport(inputPath: string): RealExportPayload {
  const resolved = path.resolve(inputPath);
  if (!fs.existsSync(resolved)) {
    throw new Error(`Input file not found: ${resolved}`);
  }
  const raw = JSON.parse(fs.readFileSync(resolved, 'utf-8')) as unknown;
  if (Array.isArray(raw)) {
    return { playerGames: raw as HistoricalPlayerGameInput[] };
  }
  if (raw && typeof raw === 'object' && Array.isArray((raw as RealExportPayload).playerGames)) {
    return raw as RealExportPayload;
  }
  throw new Error(
    'Invalid input JSON format. Expected either HistoricalPlayerGameInput[] or { playerGames: [...], teamGames?: [...] }.'
  );
}

function parseArg(args: string[], prefix: string): string | null {
  const hit = args.find((a) => a.startsWith(prefix));
  return hit ? hit.slice(prefix.length).trim() : null;
}

function parseMinPriorGames(raw: string | null): number {
  if (!raw) return DEFAULT_MIN_PRIOR_GAMES;
  if (!/^\d+$/.test(raw)) {
    throw new Error(`Invalid --min-prior-games value: "${raw}"`);
  }
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n < 0 || n > 50) {
    throw new Error(`--min-prior-games must be between 0 and 50 (received ${raw}).`);
  }
  return n;
}

function writeReportFiles(
  report: Stage6FullReport,
  markdown: string,
  reportJsonPath: string | null,
  reportMdPath: string | null
): void {
  if (reportJsonPath) {
    const resolved = path.resolve(reportJsonPath);
    fs.mkdirSync(path.dirname(resolved), { recursive: true });
    fs.writeFileSync(resolved, `${JSON.stringify(report, null, 2)}\n`);
  }
  if (reportMdPath) {
    const resolved = path.resolve(reportMdPath);
    fs.mkdirSync(path.dirname(resolved), { recursive: true });
    fs.writeFileSync(resolved, markdown);
  }
}

async function run(): Promise<void> {
  const args = process.argv.slice(2);
  const inputPath = parseArg(args, '--input=');
  const reportJsonPath = parseArg(args, '--report-json=');
  const reportMdPath = parseArg(args, '--report-md=');
  const minPriorGames = parseMinPriorGames(parseArg(args, '--min-prior-games='));
  const smokeTest = args.includes('--smoke-test');

  if (inputPath && smokeTest) {
    throw new Error('Cannot combine --input=<file> and --smoke-test in the same run.');
  }

  if (smokeTest) {
    const { playerGames, teamGames } = buildSmokeTestData();
    const report = evaluateDataset(
      {
        reportType: 'stage6_synthetic_smoke_test',
        isSyntheticSmokeTest: true,
        source: 'synthetic_smoke_test',
        exportDiagnostics: null,
      },
      playerGames,
      teamGames,
      minPriorGames
    );
    const md = renderMarkdownReport(report);
    writeReportFiles(report, md, reportJsonPath, reportMdPath);
    console.log(md);
    return;
  }

  if (inputPath) {
    const payload = loadRealExport(inputPath);
    if (payload.playerGames.length === 0) {
      throw new Error('Input export contains 0 playerGames records.');
    }
    const report = evaluateDataset(
      {
        reportType: 'stage6_real_data_evaluation',
        isSyntheticSmokeTest: false,
        source: payload.source ?? path.basename(inputPath),
        exportDiagnostics: payload.exportDiagnostics ?? null,
      },
      payload.playerGames,
      payload.teamGames,
      minPriorGames
    );
    const md = renderMarkdownReport(report);
    writeReportFiles(report, md, reportJsonPath, reportMdPath);
    console.log(md);
    return;
  }

  console.error(
    'Stage 6 Real-Data Evaluation Refused: no historical dataset provided.\n' +
      'This environment does not have direct access to Cloudflare D1 (leg-picker-history).\n' +
      'To prevent misleading synthetic reports, this script will NOT fabricate NBA results.\n\n' +
      'Usage:\n' +
      '  npx tsx scripts/run-stage6-evaluation.ts --input=<path-to-leg-picker-history-export.json> [--report-json=<path>] [--report-md=<path>]\n' +
      '  npx tsx scripts/run-stage6-evaluation.ts --smoke-test   (synthetic pipeline verification ONLY)'
  );
  process.exitCode = 2;
}

run().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
