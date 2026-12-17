/**
 * Automated tests for FIX 2 — Immutable Original Shadow-Log Eligibility
 *
 * Covers all 8 required scenarios:
 *  1. Eligible build -> bet placed -> original eligible stays true & exclusionReason stays null
 *  2. Eligible build -> bet placed -> subsequent build sees already_bet -> original eligible stays true,
 *     exclusionReason stays null, alreadyBet=true & placementExclusionReason tracked separately,
 *     and multi-builder still excludes player from new auto-built multis
 *  3. History-excluded build -> subsequent build (e.g. Learn toggled off) -> original eligible=false &
 *     'History filter: ...' preserved
 *  4. History-excluded build -> manual bet placed -> original eligible=false & 'History filter: ...'
 *     never cleared or flipped to true
 *  5. Below-min-odds / ruled-out exclusion -> later build with changed odds/status -> original
 *     eligible=false & original exclusionReason preserved
 *  6. Legacy/unbuilt record (eligible: null):
 *     (a) First valid build populates eligible/exclusionReason (even if player already has a saved bet
 *         on another leg, resolving true/history-filter original eligibility + alreadyBet separately)
 *     (b) Placing a manual bet on an unbuilt record (eligible: null) does NOT fabricate eligible: true
 *     (c) Unrelated historical records in storage remain untouched
 *  7. Client mergeShadowLogsFromServer preserves original boolean eligibility & exclusionReason
 *  8. Worker D1 mergeIncomingShadowLogWorker preserves original boolean eligibility & exclusionReason,
 *     guards against legacy client already_bet overwrite, and safely populates null legacy records
 *
 * Run with: npx tsx scripts/test-eligibility-preservation.ts
 */

import assert from 'node:assert/strict';
import type { CandidateLeg, SavedBet, ShadowLegLog } from '../src/types';
import { buildAutoMultis, type InsightsResult } from '../src/lib/analytics';
import {
  formatShadowLogsCsv,
  getAllShadowLogs,
  mergeShadowLogsFromServer,
  recordShadowBetPlaced,
  recordShadowBuildOutcome,
  recordShadowLogs,
  saveShadowLogs,
} from '../src/lib/shadowLog';
import { computeShadowPerformanceReport } from '../src/lib/performanceAnalytics';
import { mergeIncomingShadowLogWorker } from '../worker/closingLogic';

function installMemoryLocalStorage() {
  const store = new Map<string, string>();
  const storage = {
    get length() {
      return store.size;
    },
    clear() {
      store.clear();
    },
    getItem(key: string) {
      return store.has(key) ? store.get(key)! : null;
    },
    key(index: number) {
      return Array.from(store.keys())[index] ?? null;
    },
    removeItem(key: string) {
      store.delete(key);
    },
    setItem(key: string, value: string) {
      store.set(key, String(value));
    },
  };
  (globalThis as unknown as { localStorage: Storage }).localStorage = storage as Storage;
  return store;
}

function makeCand(overrides: Partial<CandidateLeg> & { pid: string; name: string }): CandidateLeg {
  const sel = overrides.sel ?? 20;
  return {
    team: overrides.team ?? 'BOS',
    stat: overrides.stat ?? 'PTS',
    lines: overrides.lines ?? [sel],
    sel,
    n: overrides.n ?? [24, 25, 23, 27, 26],
    w: overrides.w ?? [],
    woOn: overrides.woOn ?? false,
    small: overrides.small ?? false,
    inj: overrides.inj ?? '',
    v: overrides.v ?? [24, 25, 23, 27, 26, 22, 24, 25, 23, 25],
    odds: overrides.odds !== undefined ? overrides.odds : 1.9,
    offered: overrides.offered ?? true,
    bookmakerKey: overrides.bookmakerKey ?? 'sportsbet',
    bookmakerTitle: overrides.bookmakerTitle ?? 'Sportsbet',
    avgMin5: overrides.avgMin5 ?? 34,
    eid: overrides.eid ?? '401800100',
    game: overrides.game ?? 'BOS @ LAL',
    start: overrides.start ?? '2026-12-18T03:00:00.000Z',
    ...overrides,
  };
}

function makeShadowFromCand(c: CandidateLeg, overrides: Partial<ShadowLegLog> = {}): ShadowLegLog {
  const eid = c.eid || '401800100';
  return {
    id: `${eid}|${c.pid}|${c.stat}|${c.sel}`,
    pid: c.pid,
    name: c.name,
    team: c.team,
    stat: c.stat,
    line: c.sel,
    odds: c.odds ?? null,
    offered: c.offered ?? true,
    priceAtBuild: c.odds ?? null,
    bookmaker: c.bookmakerTitle ?? 'Sportsbet',
    modelProb: 0.65,
    streak: c.v.length,
    last5: c.v.slice(0, 5),
    last10: c.v.slice(0, 10),
    withoutValues: c.w,
    avgMin5: c.avgMin5 ?? 34,
    b2b: false,
    outPlayers: [],
    hoursToTip: 3,
    avgDivLine: 1.2,
    game: c.game || 'BOS @ LAL',
    eid,
    start: c.start || '2026-12-18T03:00:00.000Z',
    createdAt: Date.now(),
    schemaVersion: 2,
    ...overrides,
  };
}

const emptyInsights: InsightsResult = {
  map: {},
  bad: [],
  good: [],
};

// Trigger low-minutes warning filter via insights map lookup
const lowMinInsights: InsightsResult = {
  map: {
    'p|pLow|PTS': {
      k: 'p|pLow|PTS',
      lab: 'Low Avg Mins',
      n: 6,
      hit: 2,
      imp: 55,
      e: -0.22,
    },
  },
  bad: [],
  good: [],
};

async function main() {
  installMemoryLocalStorage();

  // ------------------------------------------------------------------
  // Scenario 1 & 2: Eligible build -> bet placed -> subsequent build
  // ------------------------------------------------------------------
  {
    localStorage.clear();
    const highV = [32, 32, 32, 32, 32, 32, 32, 32, 32, 32];
    const modV = [22, 22, 22, 22, 22, 22, 22, 22, 22, 22];
    const c1 = makeCand({ pid: 'p1', name: 'Player One', stat: 'PTS', sel: 20, odds: 1.5, v: highV });
    const c2 = makeCand({ pid: 'p2', name: 'Player Two', stat: 'REB', sel: 20, odds: 1.5, v: highV });
    const c3 = makeCand({ pid: 'p3', name: 'Player Three', stat: 'AST', sel: 20, odds: 1.5, v: highV });
    const c4 = makeCand({ pid: 'p4', name: 'Player Four', stat: 'PTS', sel: 20, odds: 1.5, v: modV });
    const c5 = makeCand({ pid: 'p5', name: 'Player Five', stat: 'REB', sel: 20, odds: 1.5, v: modV });

    recordShadowLogs([c1, c2, c3, c4, c5].map((c) => makeShadowFromCand(c)));

    const build1 = buildAutoMultis([c1, c2, c3, c4, c5], 1, [], emptyInsights, {
      learnOverride: false,
      maxLegs: 3,
      buildTimestamp: 1000,
    });
    assert.equal(build1.multis.length, 1);
    recordShadowBuildOutcome(build1.evaluations, build1.multis, 1000);

    const p1AfterBuild1 = getAllShadowLogs().find((l) => l.pid === 'p1')!;
    assert.equal(p1AfterBuild1.eligible, true);
    assert.equal(p1AfterBuild1.exclusionReason, null);
    assert.equal(p1AfterBuild1.includedInMulti, true);

    // Scenario 1: Place bet containing p1, p2, p3
    const savedBet: SavedBet = {
      id: 9001,
      upd: 2000,
      game: 'BOS @ LAL',
      eid: '401800100',
      start: '2026-12-18T03:00:00.000Z',
      stake: 10,
      odds: 3.37,
      status: 'pending',
      legs: build1.multis[0].legs.map((l) => ({
        pid: l.pid,
        name: l.name,
        stat: l.stat,
        line: l.sel,
        odds: l.odds ?? 1.5,
        res: null,
        eid: l.eid,
        start: l.start,
      })),
    };
    recordShadowBetPlaced(savedBet, '401800100');

    const p1AfterPlace = getAllShadowLogs().find((l) => l.pid === 'p1')!;
    assert.equal(p1AfterPlace.eligible, true, 'Scenario 1: placing bet must keep original eligible=true');
    assert.equal(p1AfterPlace.exclusionReason, null, 'Scenario 1: placing bet must keep exclusionReason=null');
    assert.equal(p1AfterPlace.placed, true);
    assert.equal(p1AfterPlace.alreadyBet, true);

    // Scenario 2: Subsequent build runs with savedBet active
    const build2 = buildAutoMultis([c1, c2, c3, c4, c5], 5, [savedBet], emptyInsights, {
      learnOverride: false,
      maxLegs: 3,
      buildTimestamp: 3000,
    });
    assert.equal(build2.summary.alreadyBetCount, 3, 'Multi builder still excludes already-bet players');
    assert.equal(build2.multis.length, 0, 'Only 2 unbet players remain, so no 3-leg multi built');
    recordShadowBuildOutcome(build2.evaluations, build2.multis, 3000);

    const p1AfterBuild2 = getAllShadowLogs().find((l) => l.pid === 'p1')!;
    assert.equal(p1AfterBuild2.eligible, true, 'Scenario 2: subsequent build must NOT flip eligible to false');
    assert.equal(p1AfterBuild2.exclusionReason, null, 'Scenario 2: subsequent build must NOT replace exclusionReason with already_bet');
    assert.equal(p1AfterBuild2.alreadyBet, true, 'Scenario 2: alreadyBet tracked separately');
    assert.equal(
      p1AfterBuild2.placementExclusionReason,
      'Player already included in a saved bet on this slate'
    );

    const p4AfterBuild1And2 = getAllShadowLogs().find((l) => l.pid === 'p4')!;
    assert.equal(p4AfterBuild1And2.eligible, true);
    assert.equal(
      p4AfterBuild1And2.exclusionReason,
      'Not selected in generated multi combinations',
      'Original non-selected reason must be preserved across later builds'
    );
  }

  // ------------------------------------------------------------------
  // Scenario 3 & 4: Originally excluded by history -> later build & manual bet
  // ------------------------------------------------------------------
  {
    localStorage.clear();
    const cLowMin = makeCand({ pid: 'pLow', name: 'Bench Guard', avgMin5: 18, odds: 1.85 });
    recordShadowLogs([makeShadowFromCand(cLowMin)]);

    const build1 = buildAutoMultis([cLowMin], 1, [], lowMinInsights, {
      learnOverride: true,
      buildTimestamp: 1000,
    });
    recordShadowBuildOutcome(build1.evaluations, build1.multis, 1000);

    const afterBuild1 = getAllShadowLogs()[0];
    assert.equal(afterBuild1.eligible, false);
    assert.equal(afterBuild1.exclusionReason, 'History filter: Low Avg Mins');

    // Scenario 3: Subsequent build with Learn toggled OFF (now evaluates eligible: true)
    const build2 = buildAutoMultis([cLowMin], 1, [], lowMinInsights, {
      learnOverride: false,
      buildTimestamp: 2000,
    });
    recordShadowBuildOutcome(build2.evaluations, build2.multis, 2000);
    const afterBuild2 = getAllShadowLogs()[0];
    assert.equal(afterBuild2.eligible, false, 'Scenario 3: subsequent build must NOT overwrite eligible=false');
    assert.equal(afterBuild2.exclusionReason, 'History filter: Low Avg Mins');

    // Scenario 4: User manually bets the excluded selection
    const manualBet: SavedBet = {
      id: 9002,
      upd: 3000,
      game: 'BOS @ LAL',
      eid: '401800100',
      start: '2026-12-18T03:00:00.000Z',
      stake: 5,
      odds: 1.85,
      status: 'pending',
      legs: [
        {
          pid: 'pLow',
          name: 'Bench Guard',
          stat: 'PTS',
          line: 20,
          odds: 1.85,
          res: null,
          eid: '401800100',
        },
      ],
    };
    recordShadowBetPlaced(manualBet, '401800100');
    const afterManualPlace = getAllShadowLogs()[0];
    assert.equal(afterManualPlace.eligible, false, 'Scenario 4: placing bet must NOT flip eligible=false to true');
    assert.equal(
      afterManualPlace.exclusionReason,
      'History filter: Low Avg Mins',
      'Scenario 4: placing bet must NOT clear original exclusionReason'
    );
    assert.equal(afterManualPlace.placed, true);
    assert.equal(afterManualPlace.alreadyBet, true);
  }

  // ------------------------------------------------------------------
  // Scenario 5: Below min odds / ruled out -> later odds/status change
  // ------------------------------------------------------------------
  {
    localStorage.clear();
    const cShort = makeCand({ pid: 'pShort', name: 'Heavy Fav', odds: 1.12 });
    recordShadowLogs([makeShadowFromCand(cShort)]);

    const build1 = buildAutoMultis([cShort], 1, [], emptyInsights, { buildTimestamp: 1000 });
    recordShadowBuildOutcome(build1.evaluations, build1.multis, 1000);
    assert.equal(getAllShadowLogs()[0].eligible, false);
    assert.equal(getAllShadowLogs()[0].exclusionReason, 'Odds $1.12 below $1.20 minimum');

    // Later odds drift to 1.35 and second build runs
    const cShortLater = makeCand({ pid: 'pShort', name: 'Heavy Fav', odds: 1.35 });
    const build2 = buildAutoMultis([cShortLater], 1, [], emptyInsights, { buildTimestamp: 2000 });
    recordShadowBuildOutcome(build2.evaluations, build2.multis, 2000);
    assert.equal(getAllShadowLogs()[0].eligible, false);
    assert.equal(getAllShadowLogs()[0].exclusionReason, 'Odds $1.12 below $1.20 minimum');
  }

  // ------------------------------------------------------------------
  // Scenario 6: Legacy/unbuilt record (eligible: null) & unrelated legacy preservation
  // ------------------------------------------------------------------
  {
    localStorage.clear();
    const legacyUntouched: ShadowLegLog = makeShadowFromCand(
      makeCand({ pid: 'pHist', name: 'Historical Player' }),
      {
        id: '401700001|pHist|PTS|20',
        eid: '401700001',
        eligible: null,
        exclusionReason: null,
      }
    );
    const legacyUnbuiltAlreadyBet: ShadowLegLog = makeShadowFromCand(
      makeCand({ pid: 'pUnbuilt', name: 'First Eval After Bet', stat: 'REB', sel: 8, odds: 1.75 }),
      {
        eligible: null,
        exclusionReason: null,
      }
    );
    const legacyManualBetTarget: ShadowLegLog = makeShadowFromCand(
      makeCand({ pid: 'pManualNull', name: 'Manual Null', stat: 'AST', sel: 4, odds: 1.8 }),
      {
        eligible: null,
        exclusionReason: null,
      }
    );
    saveShadowLogs([legacyUntouched, legacyUnbuiltAlreadyBet, legacyManualBetTarget]);

    // Existing saved bet on pUnbuilt's player ID before any build ever evaluated pUnbuilt
    const priorBet: SavedBet = {
      id: 9003,
      upd: 1500,
      game: 'BOS @ LAL',
      eid: '401800100',
      start: '2026-12-18T03:00:00.000Z',
      stake: 10,
      odds: 2.0,
      status: 'pending',
      legs: [{ pid: 'pUnbuilt', name: 'First Eval After Bet', stat: 'PTS', line: 22, odds: 2.0, res: null, eid: '401800100' }],
    };

    // (a) First build evaluates pUnbuilt (which already has a saved bet on the slate)
    const cUnbuilt = makeCand({ pid: 'pUnbuilt', name: 'First Eval After Bet', stat: 'REB', sel: 8, odds: 1.75 });
    const build1 = buildAutoMultis([cUnbuilt], 1, [priorBet], emptyInsights, {
      learnOverride: false,
      buildTimestamp: 2000,
    });
    recordShadowBuildOutcome(build1.evaluations, build1.multis, 2000);

    const updatedUnbuilt = getAllShadowLogs().find((l) => l.pid === 'pUnbuilt')!;
    assert.equal(updatedUnbuilt.eligible, true, 'Scenario 6a: first valid evaluation populates true original eligibility');
    assert.equal(updatedUnbuilt.exclusionReason, null);
    assert.equal(updatedUnbuilt.alreadyBet, true, 'Scenario 6a: alreadyBet recorded separately');
    assert.equal(
      updatedUnbuilt.placementExclusionReason,
      'Player already included in a saved bet on this slate'
    );

    // (b) Manual bet placed on unbuilt record (eligible: null) -> must NOT invent eligible: true
    const manualNullBet: SavedBet = {
      id: 9004,
      upd: 2100,
      game: 'BOS @ LAL',
      eid: '401800100',
      start: '2026-12-18T03:00:00.000Z',
      stake: 10,
      odds: 1.8,
      status: 'pending',
      legs: [{ pid: 'pManualNull', name: 'Manual Null', stat: 'AST', line: 4, odds: 1.8, res: null, eid: '401800100' }],
    };
    recordShadowBetPlaced(manualNullBet, '401800100');
    const afterManualNull = getAllShadowLogs().find((l) => l.pid === 'pManualNull')!;
    assert.equal(afterManualNull.eligible, null, 'Scenario 6b: bet placement alone must not fabricate eligible=true');
    assert.equal(afterManualNull.alreadyBet, true);
    assert.equal(afterManualNull.placed, true);

    // (c) Unrelated historical record untouched
    const histAfter = getAllShadowLogs().find((l) => l.id === '401700001|pHist|PTS|20')!;
    assert.equal(histAfter.eligible, null);
    assert.equal(histAfter.alreadyBet, undefined);
  }

  // ------------------------------------------------------------------
  // Scenario 7: Client mergeShadowLogsFromServer + analytics + CSV
  // ------------------------------------------------------------------
  {
    localStorage.clear();
    const orig = makeShadowFromCand(makeCand({ pid: 'pSync', name: 'Sync Guard' }), {
      eligible: true,
      exclusionReason: null,
    });
    saveShadowLogs([orig]);

    mergeShadowLogsFromServer([
      {
        ...orig,
        eligible: false,
        exclusionReason: 'Player already included in a saved bet on this slate',
        alreadyBet: true,
        placementExclusionReason: 'Player already included in a saved bet on this slate',
      },
    ]);

    const merged = getAllShadowLogs()[0];
    assert.equal(merged.eligible, true, 'Scenario 7: client server-merge must preserve existing boolean eligible');
    assert.equal(merged.exclusionReason, null);
    assert.equal(merged.alreadyBet, true);
    assert.equal(merged.placementExclusionReason, 'Player already included in a saved bet on this slate');

    const perf = computeShadowPerformanceReport([merged]);
    assert.equal(perf.eligibleCount, 1);
    assert.equal(perf.excludedCount, 0);
    assert.equal(perf.excludedAlreadyBetCount, 1);

    const csv = formatShadowLogsCsv([merged]);
    assert.ok(csv.includes('Already Bet'));
    assert.ok(csv.includes('Placement Exclusion Reason'));
  }

  // ------------------------------------------------------------------
  // Scenario 8: Worker D1 mergeIncomingShadowLogWorker immutability
  // ------------------------------------------------------------------
  {
    const base = makeShadowFromCand(makeCand({ pid: 'pW1', name: 'Worker One' }), {
      eligible: true,
      exclusionReason: null,
    });

    // 8a. Existing eligible:true cannot be overwritten by incoming eligible:false (even already_bet or other)
    const mergedEligible = mergeIncomingShadowLogWorker(
      base,
      {
        ...base,
        eligible: false,
        exclusionReason: 'Player already included in a saved bet on this slate',
      },
      false,
      Date.now()
    );
    assert.equal(mergedEligible.log.eligible, true, 'Scenario 8a: Worker D1 merge must keep original eligible=true');
    assert.equal(mergedEligible.log.exclusionReason, null);
    assert.equal(mergedEligible.log.alreadyBet, true);
    assert.equal(
      mergedEligible.log.placementExclusionReason,
      'Player already included in a saved bet on this slate'
    );

    // 8b. Existing excluded record cannot be flipped to true or cleared
    const baseExcluded = makeShadowFromCand(makeCand({ pid: 'pW2', name: 'Worker Two' }), {
      eligible: false,
      exclusionReason: 'History filter: Low Avg Mins',
    });
    const mergedExcluded = mergeIncomingShadowLogWorker(
      baseExcluded,
      {
        ...baseExcluded,
        eligible: true,
        exclusionReason: null,
        placed: true,
        placedBetId: 777,
      },
      false,
      Date.now()
    );
    assert.equal(mergedExcluded.log.eligible, false, 'Scenario 8b: Worker D1 merge must keep original eligible=false');
    assert.equal(mergedExcluded.log.exclusionReason, 'History filter: Low Avg Mins');
    assert.equal(mergedExcluded.log.placed, true);

    // 8c. Legacy null record safely accepts first valid evaluation, while rejecting legacy already_bet overwrite
    const baseNull = makeShadowFromCand(makeCand({ pid: 'pW3', name: 'Worker Three' }), {
      eligible: null,
      exclusionReason: null,
    });
    const blockedAlreadyBet = mergeIncomingShadowLogWorker(
      baseNull,
      {
        ...baseNull,
        eligible: false,
        exclusionReason: 'Player already included in a saved bet on this slate',
      },
      false,
      Date.now()
    );
    assert.equal(blockedAlreadyBet.log.eligible, null, 'Scenario 8c: legacy already_bet alone must not poison null eligible');
    assert.equal(blockedAlreadyBet.log.alreadyBet, true);

    const populated = mergeIncomingShadowLogWorker(
      blockedAlreadyBet.log,
      {
        ...baseNull,
        eligible: true,
        exclusionReason: null,
      },
      false,
      Date.now()
    );
    assert.equal(populated.log.eligible, true, 'Scenario 8c: first valid evaluation safely populates null eligible');
    assert.equal(populated.log.alreadyBet, true);
  }

  console.log('ALL 8 ELIGIBILITY PRESERVATION SCENARIO TESTS PASSED');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
