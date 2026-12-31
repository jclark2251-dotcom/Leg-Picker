import {
  BENCHMARK_MODEL_ID,
  createDefaultModels,
  evaluateModels,
  type HistoricalPlayerGameInput,
  type ModelComparisonReport,
} from '../src/lib/modelPerformanceLab';
import { createAllExpectedMinutesModels } from '../src/lib/modelLabExpectedMinutes';
import { createAllOpponentDefenseModels } from '../src/lib/modelLabOpponentDefense';

interface TeamProfile {
  teamId: string;
  abbr: string;
  basePapgHome: number;
  basePapgAway: number;
}

const TEAMS: Record<string, TeamProfile> = {
  BOS: { teamId: '2', abbr: 'BOS', basePapgHome: 104.0, basePapgAway: 108.0 }, // Elite defense
  MIN: { teamId: '16', abbr: 'MIN', basePapgHome: 103.0, basePapgAway: 107.0 }, // Elite defense
  LAL: { teamId: '13', abbr: 'LAL', basePapgHome: 111.0, basePapgAway: 115.0 }, // Average defense
  NYK: { teamId: '18', abbr: 'NYK', basePapgHome: 109.0, basePapgAway: 113.0 }, // Above-avg defense
  WAS: { teamId: '27', abbr: 'WAS', basePapgHome: 119.0, basePapgAway: 124.0 }, // Weak defense
  CHA: { teamId: '30', abbr: 'CHA', basePapgHome: 118.0, basePapgAway: 122.0 }, // Weak defense
};

interface PlayerProfile {
  playerId: string;
  name: string;
  teamId: string;
  basePpm: number;
  minutesPattern: number[];
}

const PLAYERS: PlayerProfile[] = [
  {
    playerId: 'p101',
    name: 'Primary Scorer A',
    teamId: '13', // LAL
    basePpm: 0.72,
    minutesPattern: [32, 34, 33, 35, 36, 34, 38, 36, 35, 37, 34, 35, 36, 38, 37, 35, 36, 34, 37, 36, 35, 36, 38, 37, 35],
  },
  {
    playerId: 'p102',
    name: 'Versatile Guard B',
    teamId: '13', // LAL
    basePpm: 0.52,
    minutesPattern: [28, 30, 29, 31, 32, 30, 31, 33, 32, 30, 32, 34, 33, 31, 32, 30, 33, 32, 31, 34, 32, 33, 31, 32, 30],
  },
  {
    playerId: 'p103',
    name: 'Stretch Wing C',
    teamId: '2', // BOS
    basePpm: 0.60,
    minutesPattern: [30, 32, 31, 33, 34, 32, 35, 33, 34, 32, 33, 35, 34, 32, 36, 34, 33, 35, 32, 34, 33, 35, 34, 32, 36],
  },
  {
    playerId: 'p104',
    name: 'Sixth Man D',
    teamId: '16', // MIN
    basePpm: 0.58,
    minutesPattern: [22, 24, 25, 20, 26, 28, 30, 29, 31, 28, 27, 26, 30, 29, 28, 30, 31, 29, 28, 32, 30, 28, 31, 29, 30],
  },
];

function generateMultiSeasonData(): HistoricalPlayerGameInput[] {
  const records: HistoricalPlayerGameInput[] = [];
  const seasons = [
    { seasonYear: 2025, startYear: 2024, startMonth: 9, startDay: 22 }, // 2024-25
    { seasonYear: 2026, startYear: 2025, startMonth: 9, startDay: 22 }, // 2025-26
    { seasonYear: 2027, startYear: 2026, startMonth: 9, startDay: 22 }, // 2026-27
  ];

  const opponents = [
    TEAMS.BOS,
    TEAMS.WAS,
    TEAMS.NYK,
    TEAMS.CHA,
    TEAMS.MIN,
    TEAMS.WAS,
    TEAMS.BOS,
    TEAMS.CHA,
    TEAMS.LAL,
    TEAMS.NYK,
  ];

  for (const s of seasons) {
    const baseMs = Date.UTC(s.startYear, s.startMonth, s.startDay, 23, 0, 0);

    // First generate 12 team-game baseline records for opponents so opponent defense registry is pre-seeded
    for (let gIdx = 0; gIdx < 12; gIdx++) {
      const gDateMs = baseMs + gIdx * 86_400_000;
      const gIso = new Date(gDateMs).toISOString();

      for (const tKey of Object.keys(TEAMS)) {
        const team = TEAMS[tKey];
        const isHome = gIdx % 2 === 0;
        const papg = isHome ? team.basePapgHome : team.basePapgAway;
        // Deterministic variation around PAPG
        const noise = ((gIdx * 7) % 11) - 5;
        const oppScore = Math.round(papg + noise);
        const teamScore = 112 + (((gIdx * 3) % 9) - 4);

        records.push({
          playerId: `team_${team.teamId}_feeder`,
          playerName: `Feeder ${team.abbr}`,
          eventId: `seed_${s.seasonYear}_${team.teamId}_${gIdx}`,
          gameDateUtc: gIso,
          gameDate: gIso.slice(0, 10),
          gameTimestampMs: gDateMs,
          seasonYear: s.seasonYear,
          seasonType: 2,
          teamId: team.teamId,
          oppTeamId: team.teamId === '2' ? '13' : '2',
          isHome,
          gameCompleted: true,
          playerStatus: 'played',
          statsComplete: true,
          valuesComplete: true,
          min: 30,
          pts: 15,
          teamScore,
          oppScore,
        });
      }
    }

    // Now generate player game logs with matchup variations
    for (const player of PLAYERS) {
      const numGames = player.minutesPattern.length;

      for (let i = 0; i < numGames; i++) {
        // Player games start after the pre-seeding games
        const gameIndex = 12 + i;
        const gameMs = baseMs + gameIndex * 2 * 86_400_000;
        const gameIso = new Date(gameMs).toISOString();

        const opp = opponents[(i + parseInt(player.playerId.slice(-1), 10)) % opponents.length];
        const isHome = i % 2 === 0;
        const oppPapg = isHome ? opp.basePapgAway : opp.basePapgHome; // opp is away if player is home
        const oppRdf = oppPapg / 112.0;

        const minutes = player.minutesPattern[i];
        // Scoring formula: minutes * basePpm modulated by opponent defense and realistic variance
        const expPts = minutes * player.basePpm * (1 + 0.40 * (oppRdf - 1));
        // Pseudo-random deterministic noise (-4 to +4)
        const noise = (((i * 13 + parseInt(player.playerId.slice(-2), 10)) % 17) - 8) * 0.5;
        const actualPts = Math.max(2, Math.round(expPts + noise));

        // Opponent points allowed in this game
        const teamScore = Math.round(112 * oppRdf + noise * 2);
        const oppScore = Math.round(110 + noise);

        records.push({
          playerId: player.playerId,
          playerName: player.name,
          eventId: `game_${s.seasonYear}_${player.playerId}_${i}`,
          gameDateUtc: gameIso,
          gameDate: gameIso.slice(0, 10),
          gameTimestampMs: gameMs,
          seasonYear: s.seasonYear,
          seasonType: 2,
          teamId: player.teamId,
          oppTeamId: opp.teamId,
          isHome,
          gameCompleted: true,
          playerStatus: 'played',
          statsComplete: true,
          valuesComplete: true,
          min: minutes,
          pts: actualPts,
          teamScore,
          oppScore,
        });
      }
    }
  }

  return records;
}

function formatRow(
  modelId: string,
  modelName: string,
  sampleCount: number,
  mae: number | null,
  bias: number | null,
  w3: number | null,
  w5: number | null,
  w10: number | null,
  maeDelta: number | null,
  w3Delta: number | null
): string {
  const maeStr = mae !== null ? mae.toFixed(3) : '-';
  const biasStr = bias !== null ? (bias >= 0 ? `+${bias.toFixed(3)}` : bias.toFixed(3)) : '-';
  const w3Str = w3 !== null ? `${w3.toFixed(1)}%` : '-';
  const w5Str = w5 !== null ? `${w5.toFixed(1)}%` : '-';
  const w10Str = w10 !== null ? `${w10.toFixed(1)}%` : '-';
  const maeDeltaStr =
    maeDelta !== null ? (maeDelta > 0 ? `+${maeDelta.toFixed(3)}` : maeDelta.toFixed(3)) : 'baseline';
  const w3DeltaStr =
    w3Delta !== null ? (w3Delta >= 0 ? `+${w3Delta.toFixed(1)}%` : `${w3Delta.toFixed(1)}%`) : 'baseline';

  return `| \`${modelId}\` | ${modelName} | ${sampleCount} | ${maeStr} | ${biasStr} | ${w3Str} | ${w5Str} | ${w10Str} | ${maeDeltaStr} | ${w3DeltaStr} |`;
}

function printReportTable(title: string, report: ModelComparisonReport): void {
  console.log(`\n### ${title}\n`);
  console.log(
    `Common Target Games: **${report.commonTargetKeys.length}** | Benchmark: **${report.benchmarkModelId}**\n`
  );
  console.log(
    `| Model ID | Display Name | N | MAE | Bias | W3% | W5% | W10% | vs SeasonAvg MAE | vs SeasonAvg W3% |`
  );
  console.log(
    `|:---|:---|---:|---:|---:|---:|---:|---:|---:|---:|`
  );

  const benchmark = report.models.find((m) => m.modelId === BENCHMARK_MODEL_ID);
  const benchmarkMae = benchmark?.commonSample.mae ?? 0;
  const benchmarkW3 = benchmark?.commonSample.within3Pct ?? 0;

  for (const m of report.models) {
    const isBase = m.modelId === BENCHMARK_MODEL_ID;
    const maeDelta = isBase ? null : (m.commonSample.mae ?? 0) - benchmarkMae;
    const w3Delta = isBase ? null : (m.commonSample.within3Pct ?? 0) - benchmarkW3;

    console.log(
      formatRow(
        m.modelId,
        m.modelName,
        m.commonSampleCount,
        m.commonSample.mae,
        m.commonSample.meanBias,
        m.commonSample.within3Pct,
        m.commonSample.within5Pct,
        m.commonSample.within10Pct,
        maeDelta,
        w3Delta
      )
    );
  }
}

async function run(): Promise<void> {
  const records = generateMultiSeasonData();
  const allModels = [
    ...createDefaultModels(),
    ...createAllExpectedMinutesModels(),
    ...createAllOpponentDefenseModels(),
  ];

  console.log(`Total generated records: ${records.length}`);

  // 1. Overall across all seasons
  const overallReport = evaluateModels(records, allModels, { minPriorGames: 5 });
  printReportTable('Overall Multi-Season Evaluation (2024–25 through 2026–27)', overallReport);

  // 2. Season 2024–25 (seasonYear = 2025)
  const season2025Records = records.filter((r) => r.seasonYear === 2025);
  const report2025 = evaluateModels(season2025Records, allModels, { minPriorGames: 5 });
  printReportTable('2024–25 Season Evaluation', report2025);

  // 3. Season 2025–26 (seasonYear = 2026)
  const season2026Records = records.filter((r) => r.seasonYear === 2026);
  const report2026 = evaluateModels(season2026Records, allModels, { minPriorGames: 5 });
  printReportTable('2025–26 Season Evaluation', report2026);

  // 4. Season 2026–27 (seasonYear = 2027)
  const season2027Records = records.filter((r) => r.seasonYear === 2027);
  const report2027 = evaluateModels(season2027Records, allModels, { minPriorGames: 5 });
  printReportTable('2026–27 Season Evaluation', report2027);
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
