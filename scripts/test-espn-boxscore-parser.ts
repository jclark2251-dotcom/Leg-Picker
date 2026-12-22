import assert from 'node:assert/strict';
import {
  OPTIONAL_PLAYER_STAT_FIELDS,
  REQUIRED_PLAYER_STAT_FIELDS,
  parseEspnSummaryDetailed,
  parseMadeAttempted,
  parseStrictMinutes,
  parseStrictNonNegInt,
  parseStrictSignedInt,
  toLegacyBoxScoreResult,
  type RawEspnSummary,
} from '../src/lib/espnBoxscoreParser';
import type { BoxPlayerStat, BoxScoreResult } from '../src/types';

const LABELS = ['MIN', 'PTS', 'FG', '3PT', 'FT', 'REB', 'AST', 'TO', 'STL', 'BLK', 'OREB', 'DREB', 'PF', '+/-'];

function existingLiveParserReference(j: RawEspnSummary): BoxScoreResult {
  const comp = j.header?.competitions?.[0];
  const t = comp?.status?.type || {};
  const done = t.completed === true || t.state === 'post';
  const comps = comp?.competitors || [];
  const score = comps.map((c) => `${c.team?.abbreviation || ''} ${c.score || 0}`).join(' - ');
  const margin =
    comps.length >= 2
      ? Math.abs((parseFloat(String(comps[0]?.score || '0')) || 0) - (parseFloat(String(comps[1]?.score || '0')) || 0))
      : undefined;
  const m: Record<string, BoxPlayerStat> = {};
  (j.boxscore?.players || []).forEach((tm) => {
    const st = tm.statistics?.[0];
    if (!st) return;
    const L = st.labels || [];
    const ix = (k: string) => L.indexOf(k);
    const minIdx = ix('MIN');
    const pfIdx = ix('PF') >= 0 ? ix('PF') : ix('FOULS');
    (st.athletes || []).forEach((a) => {
      const x = a.stats || [];
      if (!a.athlete?.id) return;
      const dnp = !x.length || a.didNotPlay === true;
      m[String(a.athlete.id)] = {
        dnp,
        MIN: dnp || minIdx < 0 ? 0 : parseFloat(String(x[minIdx] || '0')) || 0,
        PF: dnp || pfIdx < 0 ? 0 : parseInt(String(x[pfIdx] || '0'), 10) || 0,
        PTS: +x[ix('PTS')] || 0,
        AST: +x[ix('AST')] || 0,
        REB: +x[ix('REB')] || 0,
        '3PM': parseInt(String(x[ix('3PT')]).split('-')[0], 10) || 0,
        BLK: +x[ix('BLK')] || 0,
        STL: +x[ix('STL')] || 0,
      };
    });
  });
  return {
    done,
    m,
    state: t.state || '',
    detail: t.shortDetail || t.detail || '',
    score,
    margin,
  };
}

function makeTeamStats(overrides: Record<string, string> = {}) {
  const defaults: Record<string, string> = {
    'fieldGoalsMade-fieldGoalsAttempted': '38-92',
    fieldGoalPct: '41',
    'threePointFieldGoalsMade-threePointFieldGoalsAttempted': '19-46',
    threePointFieldGoalPct: '41',
    'freeThrowsMade-freeThrowsAttempted': '8-8',
    freeThrowPct: '100',
    totalRebounds: '44',
    offensiveRebounds: '15',
    defensiveRebounds: '29',
    assists: '27',
    steals: '13',
    blocks: '7',
    turnovers: '15',
    teamTurnovers: '2',
    totalTurnovers: '17',
    technicalFouls: '0',
    totalTechnicalFouls: '0',
    flagrantFouls: '0',
    turnoverPoints: '27',
    fastBreakPoints: '13',
    pointsInPaint: '32',
    fouls: '20',
    largestLead: '22',
  };
  return Object.entries({ ...defaults, ...overrides }).map(([name, displayValue]) => ({ name, displayValue }));
}

function baseGameFixture(overrides: Partial<RawEspnSummary> = {}): RawEspnSummary {
  return {
    header: {
      id: '401442535',
      season: { year: 2022, type: 3, current: false },
      competitions: [
        {
          id: '401442535',
          date: '2022-06-17T01:00Z',
          series: [{ type: 'playoff', description: 'NBA Finals' }],
          status: {
            type: {
              id: '3',
              name: 'STATUS_FINAL',
              state: 'post',
              completed: true,
              shortDetail: 'Final',
              detail: 'Final',
            },
          },
          competitors: [
            { id: '2', homeAway: 'home', winner: false, score: '90', team: { id: '2', abbreviation: 'BOS', displayName: 'Boston Celtics' } },
            { id: '9', homeAway: 'away', winner: true, score: '103', team: { id: '9', abbreviation: 'GS', displayName: 'Golden State Warriors' } },
          ],
        },
      ],
    },
    boxscore: {
      teams: [
        {
          team: { id: '9', abbreviation: 'GS', displayName: 'Golden State Warriors', slug: 'golden-state-warriors' },
          homeAway: 'away',
          statistics: makeTeamStats(),
        },
        {
          team: { id: '2', abbreviation: 'BOS', displayName: 'Boston Celtics', slug: 'boston-celtics' },
          homeAway: 'home',
          statistics: makeTeamStats({ turnovers: '22', teamTurnovers: '1', totalTurnovers: '23', turnoverPoints: '20' }),
        },
      ],
      players: [
        {
          team: { id: '9', abbreviation: 'GS' },
          statistics: [
            {
              labels: LABELS,
              athletes: [
                {
                  athlete: { id: '3149673', displayName: 'Pascal Siakam', position: { abbreviation: 'F' } },
                  active: true, starter: true, didNotPlay: false, ejected: false,
                  reason: "COACH'S DECISION",
                  stats: ['40', '30', '11-20', '3-3', '5-9', '10', '7', '2', '1', '1', '3', '7', '3', '+7'],
                },
                {
                  athlete: { id: '3155526', displayName: 'Dillon Brooks', position: { abbreviation: 'F' } },
                  active: false, starter: true, didNotPlay: false, ejected: false,
                  reason: "COACH'S DECISION",
                  stats: ['31', '18', '7-9', '2-3', '2-4', '6', '0', '0', '2', '0', '2', '4', '2', '-6'],
                },
                {
                  athlete: { id: '4433134', displayName: 'Scottie Barnes', position: { abbreviation: 'F' } },
                  active: false, starter: false, didNotPlay: true, ejected: false,
                  reason: 'RIGHT KNEE INJURY',
                  stats: [],
                },
                {
                  athlete: { id: '4397999', displayName: 'Cameron Parker', position: { abbreviation: 'G' } },
                  active: false, starter: false, didNotPlay: false, ejected: false,
                  stats: ['--', '0', '0-0', '0-0', '0-0', '0', '0', '0', '0', '0', '0', '0', '0', '0'],
                },
              ],
            },
          ],
        },
      ],
    },
    ...overrides,
  };
}

let passed = 0;
function test(name: string, fn: () => void) {
  fn();
  passed++;
  console.log(`PASS: ${name}`);
}

// ---------------------------------------------------------------------------
// 1. Strict primitive helpers
// ---------------------------------------------------------------------------
test('strict number helpers distinguish null/placeholders from zero', () => {
  assert.equal(parseStrictNonNegInt('0'), 0);
  assert.equal(parseStrictNonNegInt('18'), 18);
  assert.equal(parseStrictNonNegInt('--'), null);
  assert.equal(parseStrictNonNegInt('\u2013'), null); // en-dash
  assert.equal(parseStrictNonNegInt('\u2014'), null); // em-dash
  assert.equal(parseStrictNonNegInt(''), null);
  assert.equal(parseStrictNonNegInt('-1'), null);
  assert.equal(parseStrictNonNegInt('12abc'), null);

  assert.equal(parseStrictSignedInt('+7'), 7);
  assert.equal(parseStrictSignedInt('-4'), -4);
  assert.equal(parseStrictSignedInt('0'), 0);
  assert.equal(parseStrictSignedInt('--'), null);
  assert.equal(parseStrictSignedInt('\u2013'), null);
  assert.equal(parseStrictSignedInt(''), null);

  assert.deepEqual(parseMadeAttempted('11-20'), { made: 11, att: 20 });
  assert.deepEqual(parseMadeAttempted('0-0'), { made: 0, att: 0 });
  assert.deepEqual(parseMadeAttempted('--'), { made: null, att: null });
  assert.deepEqual(parseMadeAttempted('\u2013'), { made: null, att: null });
  assert.deepEqual(parseMadeAttempted('11/20'), { made: null, att: null });

  assert.deepEqual(parseStrictMinutes('31'), { value: 31, rawOverride: null });
  assert.deepEqual(parseStrictMinutes('31.5'), { value: 31.5, rawOverride: null });
  assert.deepEqual(parseStrictMinutes('31:30'), { value: 31.5, rawOverride: '31:30' });
  assert.deepEqual(parseStrictMinutes('0'), { value: 0, rawOverride: '0' });
  assert.deepEqual(parseStrictMinutes('0:00'), { value: 0, rawOverride: '0:00' });
  assert.deepEqual(parseStrictMinutes('--'), { value: null, rawOverride: '--' });
  assert.deepEqual(parseStrictMinutes('\u2013'), { value: null, rawOverride: '\u2013' });
});

// ---------------------------------------------------------------------------
// 2. Previously identified ESPN anomalies
// ---------------------------------------------------------------------------
test('classifies played/dnp/unknown accurately despite misleading COACH DECISION and active=false', () => {
  const fixture = baseGameFixture();
  // Inject 2026 live injuries — must be completely ignored for historical parsing
  fixture.injuries = [{ injuries: [{ athlete: { id: '3149673' }, status: 'Out' }] }];

  const p = parseEspnSummaryDetailed(fixture);
  assert.equal(p.seasonYear, 2022);
  assert.equal(p.seasonType, 3);
  assert.equal(p.seriesDesc, 'NBA Finals');
  assert.equal(p.isHistoricalFinal, true);
  assert.equal(p.margin, 13);
  assert.equal(p.winnerTeamId, '9');

  const siakam = p.players.find((x) => x.playerId === '3149673')!;
  assert.equal(siakam.playerStatus, 'played');
  assert.equal(siakam.rawReason, null);
  assert.equal(siakam.statsComplete, true);
  assert.equal(siakam.min, 40);
  assert.equal(siakam.pts, 30);
  assert.equal(siakam.fgm, 11);
  assert.equal(siakam.fga, 20);
  assert.equal(siakam.plusMinus, 7);

  const brooks = p.players.find((x) => x.playerId === '3155526')!;
  assert.equal(brooks.playerStatus, 'played');
  assert.equal(brooks.espnActiveFlag, false);
  assert.equal(brooks.rawReason, null);
  assert.equal(brooks.min, 31);
  assert.equal(brooks.pts, 18);
  assert.equal(brooks.plusMinus, -6);

  const barnes = p.players.find((x) => x.playerId === '4433134')!;
  assert.equal(barnes.playerStatus, 'dnp');
  assert.equal(barnes.didNotPlay, true);
  assert.equal(barnes.statsComplete, false);
  assert.equal(barnes.rawReason, 'RIGHT KNEE INJURY');
  assert.equal(barnes.min, null);
  assert.equal(barnes.pts, null);
  assert.equal(barnes.plusMinus, null);

  const parker = p.players.find((x) => x.playerId === '4397999')!;
  assert.equal(parker.playerStatus, 'unknown');
  assert.equal(parker.min, null);
  assert.equal(parker.minRaw, '--');
  assert.equal(parker.pts, 0);

  // Team turnover separation check (GS: 15 + 2 = 17, turnoverPoints=27; BOS: 22 + 1 = 23, turnoverPoints=20)
  const gs = p.teams.find((t) => t.teamId === '9')!;
  const bos = p.teams.find((t) => t.teamId === '2')!;
  assert.equal(gs.playerTurnovers, 15);
  assert.equal(gs.teamTurnovers, 2);
  assert.equal(gs.totalTurnovers, 17);
  assert.equal(gs.turnoverPoints, 27);
  assert.equal(gs.pointsFor, 103);
  assert.equal(gs.pointsAgainst, 90);
  assert.equal(bos.totalTurnovers, 23);
  assert.equal(bos.turnoverPoints, 20);
});

test('handles play-in (type 5), NBA Cup Final (type 2 + gameNote), and en-dash values', () => {
  const playin = baseGameFixture();
  playin.header!.season = { year: 2023, type: 5 };
  playin.header!.competitions![0].series = undefined;
  const pp = parseEspnSummaryDetailed(playin);
  assert.equal(pp.seasonYear, 2023);
  assert.equal(pp.seasonType, 5);
  assert.equal(pp.isCupFinal, false);
  assert.equal(pp.isHistoricalFinal, true);

  const cup = baseGameFixture();
  cup.header!.season = { year: 2024, type: 2 };
  cup.header!.gameNote = 'NBA In-Season Tournament Championship';
  const cp = parseEspnSummaryDetailed(cup);
  assert.equal(cp.seasonType, 2);
  assert.equal(cp.isCupFinal, true);
  assert.equal(cp.gameNote, 'NBA In-Season Tournament Championship');
  assert.equal(cp.isHistoricalFinal, true);

  const endash = baseGameFixture();
  endash.boxscore!.players![0].statistics![0].athletes = [
    {
      athlete: { id: 'end1', displayName: 'Test Player' },
      didNotPlay: false,
      stats: ['10', '\u2013', '\u2013', '0-0', '0-0', '2', '', '1', '0', '0', '1', '1', '1', '\u2013'],
    },
  ];
  const ep = parseEspnSummaryDetailed(endash);
  const pl = ep.players[0];
  assert.equal(pl.playerStatus, 'played');
  assert.equal(pl.structureComplete, true);
  assert.equal(pl.valuesComplete, false);
  assert.deepEqual(pl.missingRequiredFields, ['pts', 'ast', 'fgm', 'fga']);
  assert.deepEqual(pl.missingOptionalFields, ['plusMinus']);
  assert.equal(pl.min, 10);
  assert.equal(pl.pts, null);
  assert.equal(pl.fgm, null);
  assert.equal(pl.fga, null);
  assert.equal(pl.ast, null);
  assert.equal(pl.plusMinus, null);
});

// ---------------------------------------------------------------------------
// 3. Game finality decoupled from boxscore completeness
// ---------------------------------------------------------------------------
test('final game with low/zero player count stays isHistoricalFinal=true with needsReview=true', () => {
  const sparse = baseGameFixture();
  sparse.boxscore!.players![0].statistics![0].athletes = [
    {
      athlete: { id: 's1', displayName: 'Only Player' },
      didNotPlay: false,
      stats: ['24', '12', '5-10', '1-2', '1-1', '4', '3', '1', '1', '0', '1', '3', '2', '+4'],
    },
  ];
  const sp = parseEspnSummaryDetailed(sparse);
  assert.equal(sp.isHistoricalFinal, true);
  assert.equal(sp.completeness.totalPlayers, 1);
  assert.equal(sp.completeness.playedCount, 1);
  assert.equal(sp.completeness.hasSufficientPlayers, false);
  assert.equal(sp.completeness.isComplete, false);
  assert.equal(sp.completeness.needsReview, true);
  assert.ok(sp.warnings.includes('low_player_count_1'));
  assert.ok(sp.warnings.includes('low_played_count_1'));

  const emptyPlayers = baseGameFixture();
  emptyPlayers.boxscore!.players = [];
  emptyPlayers.boxscore!.teams = [];
  const ep = parseEspnSummaryDetailed(emptyPlayers);
  assert.equal(ep.isHistoricalFinal, true);
  assert.equal(ep.completeness.totalPlayers, 0);
  assert.equal(ep.completeness.hasTeamsWithStats, false);
  assert.equal(ep.completeness.needsReview, true);
});

test('STATUS_POSTPONED with state="post" is rejected by isHistoricalFinal but keeps legacy done=true', () => {
  const postponed = baseGameFixture();
  postponed.header!.competitions![0].status = {
    type: { id: '6', name: 'STATUS_POSTPONED', state: 'post', completed: false, shortDetail: 'Postponed' },
  };
  const parsed = parseEspnSummaryDetailed(postponed);
  assert.equal(parsed.isHistoricalFinal, false);
  assert.equal(parsed.completed, false);
  assert.equal(parsed.statusName, 'STATUS_POSTPONED');
  assert.deepEqual(toLegacyBoxScoreResult(parsed), existingLiveParserReference(postponed));
  assert.equal(toLegacyBoxScoreResult(parsed).done, true);
});

test('contradictory and missing didNotPlay rows classify as unknown', () => {
  const odd = baseGameFixture();
  odd.boxscore!.players![0].statistics![0].athletes = [
    // missing didNotPlay
    { athlete: { id: 'u1', displayName: 'No Flag' }, stats: ['12', '4', '2-4', '0-0', '0-0', '2', '1', '0', '0', '0', '0', '2', '1', '0'] },
    // didNotPlay=true with non-empty stats
    { athlete: { id: 'u2', displayName: 'DNP With Stats' }, didNotPlay: true, stats: ['0', '2', '1-1', '0-0', '0-0', '0', '0', '0', '0', '0', '0', '0', '0', '0'] },
    // didNotPlay=false with empty stats
    { athlete: { id: 'u3', displayName: 'False Empty' }, didNotPlay: false, stats: [] },
    // MIN="0" with didNotPlay=false
    { athlete: { id: 'u4', displayName: 'Zero Min' }, didNotPlay: false, stats: ['0', '0', '0-0', '0-0', '0-0', '0', '0', '0', '0', '0', '0', '0', '0', '0'] },
    // incomplete non-empty stats array
    { athlete: { id: 'u5', displayName: 'Short Stats' }, didNotPlay: false, stats: ['15', '8'] },
  ];
  const parsed = parseEspnSummaryDetailed(odd);
  for (const id of ['u1', 'u2', 'u3', 'u4', 'u5']) {
    const row = parsed.players.find((r) => r.playerId === id)!;
    assert.equal(row.playerStatus, 'unknown', `expected ${id} to be unknown`);
  }
  assert.equal(parsed.players.find((r) => r.playerId === 'u4')!.minRaw, '0');
  assert.equal(parsed.players.find((r) => r.playerId === 'u5')!.statsComplete, false);
  assert.equal(parsed.completeness.incompleteStatRows, 2); // u3 (empty, didNotPlay=false) + u5 (short)
  assert.equal(parsed.completeness.needsReview, true);
});

// ---------------------------------------------------------------------------
// 4. Exact Legacy Adapter Parity (including incomplete non-empty stats!)
// ---------------------------------------------------------------------------
test('toLegacyBoxScoreResult matches existing parser bit-for-bit on all fixtures', () => {
  const fixtures: RawEspnSummary[] = [
    baseGameFixture(),
    (() => {
      const f = baseGameFixture();
      // Incomplete but non-empty stats (MUST remain dnp: false in legacy!)
      // Plus didNotPlay=true with non-empty stats (MUST still parse PTS/AST/REB in legacy!)
      // Plus missing didNotPlay with non-empty stats (MUST remain dnp: false in legacy!)
      f.boxscore!.players![0].statistics![0].athletes = [
        { athlete: { id: 'short1', displayName: 'Short' }, didNotPlay: false, stats: ['15', '9'] },
        { athlete: { id: 'dnp_nonempty', displayName: 'Odd DNP' }, didNotPlay: true, stats: ['4', '6', '2-2', '1-1', '1-1', '3', '2', '0', '1', '0', '1', '2', '2', '+1'] },
        { athlete: { id: 'no_flag', displayName: 'No Flag' }, stats: ['20', '11', '4-8', '2-4', '1-2', '5', '4', '1', '0', '1', '0', '5', '3', '+2'] },
        { athlete: { id: 'dash_min', displayName: 'Dash Min' }, didNotPlay: false, stats: ['--', '0', '0-0', '0-0', '0-0', '0', '0', '0', '0', '0', '0', '0', '0', '0'] },
      ];
      return f;
    })(),
    (() => {
      const f = baseGameFixture();
      // Uses FOULS label instead of PF
      f.boxscore!.players![0].statistics![0].labels = LABELS.map((l) => (l === 'PF' ? 'FOULS' : l));
      return f;
    })(),
  ];

  for (const fx of fixtures) {
    const parsed = parseEspnSummaryDetailed(fx);
    const actual = toLegacyBoxScoreResult(parsed);
    const expected = existingLiveParserReference(fx);
    assert.deepEqual(actual, expected);
  }
  // Explicitly verify incomplete non-empty row stayed dnp: false in legacy!
  const shortLegacy = toLegacyBoxScoreResult(parseEspnSummaryDetailed(fixtures[1]));
  assert.equal(shortLegacy.m.short1.dnp, false);
  assert.equal(shortLegacy.m.short1.MIN, 15);
  assert.equal(shortLegacy.m.short1.PTS, 9);
  assert.equal(shortLegacy.m.dash_min.dnp, false);
  assert.equal(shortLegacy.m.dash_min.MIN, 0);
  assert.equal(shortLegacy.m.dnp_nonempty.dnp, true);
  assert.equal(shortLegacy.m.dnp_nonempty.PTS, 6);
  assert.equal(shortLegacy.m.dnp_nonempty.MIN, 0);
});

// ---------------------------------------------------------------------------
// 4b. Structural vs statistical completeness & roster/stat-group anomalies
// ---------------------------------------------------------------------------
function makeValidAthlete(id: string, statsOverrides?: Partial<Record<number, string>>) {
  const stats = ['24', '12', '5-10', '1-2', '1-1', '4', '3', '1', '1', '0', '1', '3', '2', '+4'];
  if (statsOverrides) {
    for (const [idxStr, val] of Object.entries(statsOverrides)) {
      stats[Number(idxStr)] = val as string;
    }
  }
  return {
    athlete: { id, displayName: `Player ${id}`, position: { abbreviation: 'G' } },
    active: true,
    starter: true,
    didNotPlay: false,
    ejected: false,
    stats,
  };
}

function makeFullTwoTeamFixture(): RawEspnSummary {
  const f = baseGameFixture();
  f.boxscore!.players = [
    {
      team: { id: '9', abbreviation: 'GS' },
      statistics: [
        {
          labels: LABELS,
          athletes: ['p1', 'p2', 'p3', 'p4', 'p5'].map((id) => makeValidAthlete(id)),
        },
      ],
    },
    {
      team: { id: '2', abbreviation: 'BOS' },
      statistics: [
        {
          labels: LABELS,
          athletes: ['p6', 'p7', 'p8', 'p9', 'p10'].map((id) => makeValidAthlete(id)),
        },
      ],
    },
  ];
  return f;
}

test('required vs optional stat fields: malformed PTS, missing REB, malformed splits, missing optional, all valid', () => {
  assert.deepEqual(
    REQUIRED_PLAYER_STAT_FIELDS,
    ['min', 'pts', 'reb', 'ast', 'stl', 'blk', 'fgm', 'fga', 'tpm', 'tpa', 'ftm', 'fta']
  );
  assert.deepEqual(
    OPTIONAL_PLAYER_STAT_FIELDS,
    ['oreb', 'dreb', 'tov', 'pf', 'plusMinus']
  );

  // 1) All fields valid across both teams (10 played players, 0 warnings)
  const clean = parseEspnSummaryDetailed(makeFullTwoTeamFixture());
  assert.equal(clean.isHistoricalFinal, true);
  assert.equal(clean.completeness.totalPlayers, 10);
  assert.equal(clean.completeness.playedCount, 10);
  assert.equal(clean.completeness.incompleteStatRows, 0);
  assert.equal(clean.completeness.incompleteValueRows, 0);
  assert.equal(clean.completeness.rowsWithMissingOptional, 0);
  assert.equal(clean.completeness.missingPlayerStatGroups, 0);
  assert.equal(clean.completeness.emptyAthleteLists, 0);
  assert.equal(clean.completeness.duplicatePlayerIds, 0);
  assert.equal(clean.completeness.missingPlayerIds, 0);
  assert.equal(clean.completeness.isComplete, true);
  assert.equal(clean.completeness.needsReview, false);
  assert.deepEqual(clean.warnings, []);
  for (const row of clean.players) {
    assert.equal(row.structureComplete, true);
    assert.equal(row.valuesComplete, true);
    assert.deepEqual(row.missingRequiredFields, []);
    assert.deepEqual(row.missingOptionalFields, []);
  }

  // 2) Arrays match but PTS is malformed ('12x')
  const badPtsFixture = makeFullTwoTeamFixture();
  badPtsFixture.boxscore!.players![0].statistics![0].athletes![0] = makeValidAthlete('p1', { 1: '12x' });
  const badPts = parseEspnSummaryDetailed(badPtsFixture);
  const p1BadPts = badPts.players.find((r) => r.playerId === 'p1')!;
  assert.equal(p1BadPts.playerStatus, 'played');
  assert.equal(p1BadPts.structureComplete, true);
  assert.equal(p1BadPts.statsComplete, true);
  assert.equal(p1BadPts.valuesComplete, false);
  assert.equal(p1BadPts.pts, null);
  assert.deepEqual(p1BadPts.missingRequiredFields, ['pts']);
  assert.deepEqual(p1BadPts.missingOptionalFields, []);
  assert.equal(badPts.completeness.incompleteValueRows, 1);
  assert.equal(badPts.completeness.isComplete, false);
  assert.equal(badPts.completeness.needsReview, true);
  assert.ok(badPts.warnings.includes('player_p1_missing_or_invalid_required_pts'));

  // 3) Arrays match but REB is missing ('' and '--')
  const missRebFixture = makeFullTwoTeamFixture();
  missRebFixture.boxscore!.players![0].statistics![0].athletes![0] = makeValidAthlete('p1', { 5: '' });
  missRebFixture.boxscore!.players![0].statistics![0].athletes![1] = makeValidAthlete('p2', { 5: '--' });
  const missReb = parseEspnSummaryDetailed(missRebFixture);
  for (const id of ['p1', 'p2']) {
    const r = missReb.players.find((x) => x.playerId === id)!;
    assert.equal(r.playerStatus, 'played');
    assert.equal(r.structureComplete, true);
    assert.equal(r.valuesComplete, false);
    assert.equal(r.reb, null);
    assert.deepEqual(r.missingRequiredFields, ['reb']);
    assert.ok(missReb.warnings.includes(`player_${id}_missing_or_invalid_required_reb`));
  }
  assert.equal(missReb.completeness.incompleteValueRows, 2);
  assert.equal(missReb.completeness.isComplete, false);
  assert.equal(missReb.completeness.needsReview, true);

  // 4) FG, 3PT, and FT splits are malformed
  const badSplitsFixture = makeFullTwoTeamFixture();
  badSplitsFixture.boxscore!.players![0].statistics![0].athletes![0] = makeValidAthlete('p1', { 2: '7/12' });
  badSplitsFixture.boxscore!.players![0].statistics![0].athletes![1] = makeValidAthlete('p2', { 3: '2-' });
  badSplitsFixture.boxscore!.players![0].statistics![0].athletes![2] = makeValidAthlete('p3', { 4: 'abc' });
  const badSplits = parseEspnSummaryDetailed(badSplitsFixture);

  const sp1 = badSplits.players.find((r) => r.playerId === 'p1')!;
  assert.equal(sp1.playerStatus, 'played');
  assert.equal(sp1.valuesComplete, false);
  assert.equal(sp1.fgm, null);
  assert.equal(sp1.fga, null);
  assert.deepEqual(sp1.missingRequiredFields, ['fgm', 'fga']);
  assert.ok(badSplits.warnings.includes('player_p1_missing_or_invalid_required_fgm,fga'));

  const sp2 = badSplits.players.find((r) => r.playerId === 'p2')!;
  assert.equal(sp2.playerStatus, 'played');
  assert.equal(sp2.valuesComplete, false);
  assert.equal(sp2.tpm, null);
  assert.equal(sp2.tpa, null);
  assert.deepEqual(sp2.missingRequiredFields, ['tpm', 'tpa']);
  assert.ok(badSplits.warnings.includes('player_p2_missing_or_invalid_required_tpm,tpa'));

  const sp3 = badSplits.players.find((r) => r.playerId === 'p3')!;
  assert.equal(sp3.playerStatus, 'played');
  assert.equal(sp3.valuesComplete, false);
  assert.equal(sp3.ftm, null);
  assert.equal(sp3.fta, null);
  assert.deepEqual(sp3.missingRequiredFields, ['ftm', 'fta']);
  assert.ok(badSplits.warnings.includes('player_p3_missing_or_invalid_required_ftm,fta'));
  assert.equal(badSplits.completeness.incompleteValueRows, 3);
  assert.equal(badSplits.completeness.isComplete, false);
  assert.equal(badSplits.completeness.needsReview, true);

  // 5) One optional field is missing while all required fields are valid
  const missOptFixture = makeFullTwoTeamFixture();
  missOptFixture.boxscore!.players![0].statistics![0].athletes![0] = makeValidAthlete('p1', { 13: '--' }); // plusMinus
  const missOpt = parseEspnSummaryDetailed(missOptFixture);
  const optRow = missOpt.players.find((r) => r.playerId === 'p1')!;
  assert.equal(optRow.playerStatus, 'played');
  assert.equal(optRow.structureComplete, true);
  assert.equal(optRow.valuesComplete, true);
  assert.deepEqual(optRow.missingRequiredFields, []);
  assert.deepEqual(optRow.missingOptionalFields, ['plusMinus']);
  assert.equal(optRow.plusMinus, null);
  assert.equal(missOpt.completeness.incompleteValueRows, 0);
  assert.equal(missOpt.completeness.rowsWithMissingOptional, 1);
  assert.equal(missOpt.completeness.isComplete, true);
  assert.equal(missOpt.completeness.needsReview, false);
  assert.ok(missOpt.warnings.includes('player_p1_missing_optional_plusMinus'));
});

test('detects missing player-stat groups, absent game teams, empty athlete lists, duplicate IDs, and missing IDs', () => {
  // 1) Team 9 has no statistics group; Team 2 is absent from boxscore.players[]
  const missingGroupsFixture = baseGameFixture();
  missingGroupsFixture.boxscore!.players = [
    { team: { id: '9', abbreviation: 'GS' }, statistics: [] },
  ];
  const missingGroups = parseEspnSummaryDetailed(missingGroupsFixture);
  assert.equal(missingGroups.completeness.missingPlayerStatGroups, 2);
  assert.ok(missingGroups.warnings.includes('team_9_missing_player_stats_group'));
  assert.ok(missingGroups.warnings.includes('team_2_missing_from_boxscore_players'));
  assert.equal(missingGroups.completeness.isComplete, false);
  assert.equal(missingGroups.completeness.needsReview, true);

  // 2) Team 9 has empty athlete list; Team 2 is valid
  const emptyListFixture = makeFullTwoTeamFixture();
  emptyListFixture.boxscore!.players![0].statistics![0].athletes = [];
  const emptyList = parseEspnSummaryDetailed(emptyListFixture);
  assert.equal(emptyList.completeness.emptyAthleteLists, 1);
  assert.equal(emptyList.completeness.missingPlayerStatGroups, 0);
  assert.ok(emptyList.warnings.includes('team_9_empty_athlete_list'));
  assert.equal(emptyList.completeness.isComplete, false);
  assert.equal(emptyList.completeness.needsReview, true);

  // 3) Duplicate player ID within the same game (across teams) + legacy parity check
  const dupFixture = makeFullTwoTeamFixture();
  dupFixture.boxscore!.players![1].statistics![0].athletes![0] = makeValidAthlete('p1', { 1: '27' });
  const dup = parseEspnSummaryDetailed(dupFixture);
  assert.equal(dup.completeness.duplicatePlayerIds, 1);
  assert.ok(dup.warnings.includes('duplicate_player_id_p1'));
  assert.equal(dup.completeness.isComplete, false);
  assert.equal(dup.completeness.needsReview, true);
  assert.deepEqual(toLegacyBoxScoreResult(dup), existingLiveParserReference(dupFixture));
  assert.equal(toLegacyBoxScoreResult(dup).m.p1.PTS, 27);

  // 4) Missing / blank player IDs on athlete entries + legacy parity check
  const missIdFixture = makeFullTwoTeamFixture();
  missIdFixture.boxscore!.players![0].statistics![0].athletes!.push(
    { athlete: { displayName: 'Undefined ID' }, didNotPlay: false, stats: makeValidAthlete('x').stats },
    { athlete: { id: '', displayName: 'Empty ID' }, didNotPlay: false, stats: makeValidAthlete('y').stats },
    { athlete: { id: '   ', displayName: 'Whitespace ID' }, didNotPlay: false, stats: makeValidAthlete('z').stats }
  );
  const missId = parseEspnSummaryDetailed(missIdFixture);
  assert.equal(missId.completeness.missingPlayerIds, 3);
  assert.ok(missId.warnings.includes('team_9_missing_player_id_at_5'));
  assert.ok(missId.warnings.includes('team_9_missing_player_id_at_6'));
  assert.ok(missId.warnings.includes('team_9_missing_player_id_at_7'));
  assert.equal(missId.completeness.isComplete, false);
  assert.equal(missId.completeness.needsReview, true);
  assert.deepEqual(toLegacyBoxScoreResult(missId), existingLiveParserReference(missIdFixture));
});

// ---------------------------------------------------------------------------
// 5. Daily D1 Write-Accounting Simulation (Pre-Debit + Reconciliation)
//    Proves persistedTotal >= trueD1Total AND trueD1Total <= dailyWriteCap
//    across multiple runs, crashes, UTC rollovers, and cap stops.
// ---------------------------------------------------------------------------
const USAGE_WRITE_UPPER_BOUND = 2; // WITHOUT ROWID, 0 sec idx: actual=1 (max 2 on brand-new row)
const PER_GAME_UPPER_BOUND = 150;

class SimulatedD1Ledger {
  // Ground-truth D1 billed writes per UTC day (invisible to runner)
  trueWritesByDay = new Map<string, number>();
  // Persisted hist_daily_usage.rows_written_actual per UTC day
  persistedByDay = new Map<string, number>();
  // Simulated daily cap
  readonly dailyCap: number;

  constructor(dailyCap: number) {
    this.dailyCap = dailyCap;
  }

  private billTrue(day: string, writes: number) {
    const next = (this.trueWritesByDay.get(day) || 0) + writes;
    assert.ok(next <= this.dailyCap, `CAP BREACH on ${day}: true=${next} > cap=${this.dailyCap}`);
    this.trueWritesByDay.set(day, next);
  }

  private writeUsageRow(day: string, deltaPersisted: number): number {
    const existed = this.persistedByDay.has(day);
    const actualMeta = existed ? 1 : 1; // WITHOUT ROWID, 0 sec idx (strictly <= USAGE_WRITE_UPPER_BOUND)
    this.billTrue(day, actualMeta);
    this.persistedByDay.set(day, (this.persistedByDay.get(day) || 0) + deltaPersisted);
    return actualMeta;
  }

  runBatch(options: {
    dayFn: () => string;
    games: number[]; // true D1 writes for each game batch (excl. usage row)
    crashAfterGameIndex?: number; // crash AFTER game batch writes, BEFORE reconciliation
    crashDuringUsageWriteAtGameIndex?: number; // crash mid-pre-debit or mid-reconcile
  }): { gamesDone: number; stoppedAtCap: boolean } {
    let day = options.dayFn();
    let usedToday = this.persistedByDay.get(day) || 0;
    let pendingDelta = 0; // actual - upperBound carry-over (always <= 0)
    let gamesDone = 0;
    let stoppedAtCap = false;

    for (let i = 0; i < options.games.length; i++) {
      const nowDay = options.dayFn();
      if (nowDay !== day) {
        // UTC day rollover: flush closing day only if pendingDelta exists (never goes negative)
        day = nowDay;
        usedToday = this.persistedByDay.get(day) || 0;
        pendingDelta = 0;
      }

      // Check headroom BEFORE pre-debiting game + its two tracking writes (pre + reconcile)
      const reserve = PER_GAME_UPPER_BOUND + USAGE_WRITE_UPPER_BOUND * 2;
      if (usedToday + reserve > this.dailyCap) {
        stoppedAtCap = true;
        break;
      }

      // STEP A: Pre-debit PER_GAME_UPPER_BOUND + USAGE_WRITE_UPPER_BOUND BEFORE running game batch
      const preDelta = PER_GAME_UPPER_BOUND + USAGE_WRITE_UPPER_BOUND + pendingDelta;
      if (options.crashDuringUsageWriteAtGameIndex === i) {
        // Crash during pre-debit: worst case it committed (billed true + persisted) and we abort
        this.writeUsageRow(day, preDelta);
        return { gamesDone, stoppedAtCap: false };
      }
      const preMeta = this.writeUsageRow(day, preDelta);
      usedToday += preDelta;
      pendingDelta = preMeta - USAGE_WRITE_UPPER_BOUND; // typically 1 - 2 = -1

      // STEP B: Execute actual game batch writes
      const actualGameWrites = options.games[i];
      this.billTrue(day, actualGameWrites);
      if (options.crashAfterGameIndex === i) {
        // Crash BEFORE post-batch reconciliation: full PER_GAME_UPPER_BOUND remains debited!
        return { gamesDone: gamesDone + 1, stoppedAtCap: false };
      }

      // STEP C: Reconcile unused reserve + pre-charge THIS reconcile write's upper bound
      const reconDelta = (actualGameWrites - PER_GAME_UPPER_BOUND) + USAGE_WRITE_UPPER_BOUND + pendingDelta;
      const reconMeta = this.writeUsageRow(day, reconDelta);
      usedToday += reconDelta;
      pendingDelta = reconMeta - USAGE_WRITE_UPPER_BOUND; // typically -1 (left unrefunded at run end!)
      gamesDone++;
    }

    return { gamesDone, stoppedAtCap };
  }

  assertInvariant(day: string, label: string) {
    const t = this.trueWritesByDay.get(day) || 0;
    const p = this.persistedByDay.get(day) || 0;
    assert.ok(p >= t, `[${label}] UNDERCOUNT on ${day}: persisted=${p} < true=${t}`);
    assert.ok(t <= this.dailyCap, `[${label}] CAP BREACH on ${day}: true=${t} > cap=${this.dailyCap}`);
  }
}

test('daily write accounting simulation: 50 consecutive runs on same UTC day never drift or breach cap', () => {
  const sim = new SimulatedD1Ledger(45_000);
  const day = '2026-12-22';
  let totalGames = 0;
  for (let r = 0; r < 50; r++) {
    const res = sim.runBatch({ dayFn: () => day, games: Array.from({ length: 20 }, () => 72) });
    totalGames += res.gamesDone;
    sim.assertInvariant(day, `multi-run-${r}`);
    if (res.stoppedAtCap) break;
  }
  const t = sim.trueWritesByDay.get(day)!;
  const p = sim.persistedByDay.get(day)!;
  console.log(`  SIM multi-run: games=${totalGames}, true=${t}, persisted=${p}, overcharge=${p - t}`);
  assert.ok(totalGames > 500 && totalGames < 650);
  assert.ok(p >= t && t <= 45_000);
});

test('daily write accounting simulation: crashes after batch write and during usage tracking stay safe', () => {
  const sim = new SimulatedD1Ledger(1_500);
  const day = '2026-12-22';

  // Crash right after game 1 batch write (before reconciliation)
  sim.runBatch({ dayFn: () => day, games: [72, 72, 72], crashAfterGameIndex: 1 });
  sim.assertInvariant(day, 'crash-after-batch');

  // Crash during pre-debit usage write
  sim.runBatch({ dayFn: () => day, games: [72, 72, 72], crashDuringUsageWriteAtGameIndex: 1 });
  sim.assertInvariant(day, 'crash-during-usage');

  // Subsequent runs continue safely up to cap
  let stops = 0;
  for (let r = 0; r < 20; r++) {
    const res = sim.runBatch({ dayFn: () => day, games: [72, 72, 72] });
    sim.assertInvariant(day, `post-crash-${r}`);
    if (res.stoppedAtCap) stops++;
  }
  const t = sim.trueWritesByDay.get(day)!;
  const p = sim.persistedByDay.get(day)!;
  console.log(`  SIM crashes: stops=${stops}, true=${t}, persisted=${p}, overcharge=${p - t}`);
  assert.ok(stops > 0);
  assert.ok(p >= t && t <= 1_500);
});

test('daily write accounting simulation: UTC day rollover isolates days cleanly', () => {
  const sim = new SimulatedD1Ledger(1_000);
  let idx = 0;
  const days = ['2026-12-22', '2026-12-22', '2026-12-22', '2026-12-23', '2026-12-23'];
  const res = sim.runBatch({
    dayFn: () => days[Math.min(idx++, days.length - 1)],
    games: [72, 72, 72, 72],
  });
  assert.equal(res.gamesDone, 4);
  sim.assertInvariant('2026-12-22', 'rollover-day1');
  sim.assertInvariant('2026-12-23', 'rollover-day2');
  console.log(
    `  SIM rollover: d1(true=${sim.trueWritesByDay.get('2026-12-22')}, pers=${sim.persistedByDay.get('2026-12-22')}), ` +
    `d2(true=${sim.trueWritesByDay.get('2026-12-23')}, pers=${sim.persistedByDay.get('2026-12-23')})`
  );
});

console.log(`\nALL ${passed} PARSER & ACCOUNTING TESTS PASSED`);
