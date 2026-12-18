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
    assert.equal(p1AfterPlace.placedBetId, 9001);
    assert.equal(p1AfterPlace.includedInMulti, true, 'Scenario 1: placed from suggested multi keeps includedInMulti=true');
    assert.equal(p1AfterPlace.alreadyBet, undefined, 'Scenario 1: placing bet alone must NOT overload alreadyBet');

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
    assert.equal(afterManualPlace.placedBetId, 9002);
    assert.equal(afterManualPlace.includedInMulti, false, 'Scenario 4: manual bet without suggestedMultiId must have includedInMulti=false');
    assert.equal(afterManualPlace.alreadyBet, undefined, 'Scenario 4: manual bet alone must NOT set alreadyBet');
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
    assert.equal(afterManualNull.placed, true);
    assert.equal(afterManualNull.placedBetId, 9004);
    assert.equal(afterManualNull.includedInMulti, false);
    assert.equal(afterManualNull.alreadyBet, undefined);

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
    assert.ok(csv.includes('Already Bet Excluded'));
    assert.ok(csv.includes('Actual Bet Placed'));
    assert.ok(csv.includes('Included in Multi'));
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
    assert.equal(mergedExcluded.log.includedInMulti, false);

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

  // Helper to parse CSV rows into header -> value maps
  const parseCsvRows = (csvText: string) => {
    const lines = csvText.trim().split('\n');
    const parseLine = (line: string) => {
      const out: string[] = [];
      let cur = '';
      let inQ = false;
      for (let i = 0; i < line.length; i++) {
        const ch = line[i];
        if (ch === '"') {
          if (inQ && line[i + 1] === '"') {
            cur += '"';
            i++;
          } else {
            inQ = !inQ;
          }
        } else if (ch === ',' && !inQ) {
          out.push(cur);
          cur = '';
        } else {
          cur += ch;
        }
      }
      out.push(cur);
      return out;
    };
    const headers = parseLine(lines[0]);
    return lines.slice(1).map((line) => {
      const vals = parseLine(line);
      const row: Record<string, string> = {};
      headers.forEach((h, i) => {
        row[h] = vals[i] ?? '';
      });
      return row;
    });
  };

  // ------------------------------------------------------------------
  // Stage 1 Scenario A: Manual placement after Auto Build non-selection
  // ------------------------------------------------------------------
  {
    localStorage.clear();
    const highV = [32, 32, 32, 32, 32, 32, 32, 32, 32, 32];
    const modV = [22, 22, 22, 22, 22, 22, 22, 22, 22, 22];
    const c1 = makeCand({ pid: 'pa1', name: 'Star A1', stat: 'PTS', sel: 20, odds: 1.5, v: highV });
    const c2 = makeCand({ pid: 'pa2', name: 'Star A2', stat: 'REB', sel: 20, odds: 1.5, v: highV });
    const c3 = makeCand({ pid: 'pa3', name: 'Star A3', stat: 'AST', sel: 20, odds: 1.5, v: highV });
    const c4 = makeCand({ pid: 'pa4', name: 'Leftover Manual', stat: 'PTS', sel: 20, odds: 1.5, v: modV });
    const c5 = makeCand({ pid: 'pa5', name: 'Leftover Five', stat: 'REB', sel: 20, odds: 1.5, v: modV });

    recordShadowLogs([c1, c2, c3, c4, c5].map((c) => makeShadowFromCand(c)));
    const build1 = buildAutoMultis([c1, c2, c3, c4, c5], 1, [], emptyInsights, {
      learnOverride: false,
      maxLegs: 3,
      buildTimestamp: 10000,
    });
    recordShadowBuildOutcome(build1.evaluations, build1.multis, 10000);

    const beforePlace = getAllShadowLogs().find((l) => l.pid === 'pa4')!;
    assert.equal(beforePlace.eligible, true);
    assert.equal(beforePlace.exclusionReason, 'Not selected in generated multi combinations');
    assert.equal(beforePlace.includedInMulti, false);
    assert.equal(beforePlace.suggestedMultiId, null);

    // Manually place Leftover Manual without suggestedMultiId
    const manualBet: SavedBet = {
      id: 9101,
      upd: 11000,
      game: 'BOS @ LAL',
      eid: '401800100',
      start: '2026-12-18T03:00:00.000Z',
      stake: 15,
      odds: 1.5,
      status: 'pending',
      legs: [{ pid: 'pa4', name: 'Leftover Manual', stat: 'PTS', line: 20, odds: 1.5, res: null, eid: '401800100' }],
    };
    recordShadowBetPlaced(manualBet, '401800100');

    const afterPlace = getAllShadowLogs().find((l) => l.pid === 'pa4')!;
    assert.equal(afterPlace.eligible, true, 'Stage 1A: model eligibility preserved');
    assert.equal(afterPlace.placed, true, 'Stage 1A: placed flag recorded');
    assert.equal(afterPlace.placedBetId, 9101, 'Stage 1A: actual bet ID recorded');
    assert.equal(afterPlace.includedInMulti, false, 'Stage 1A: must NOT set includedInMulti=true without suggestedMultiId');
    assert.equal(afterPlace.suggestedMultiId, null);
    assert.equal(afterPlace.alreadyBet, undefined, 'Stage 1A: manual placement must NOT masquerade as alreadyBet');
    assert.equal(afterPlace.exclusionReason, null, 'Stage 1A: stale multi non-selection must not remain as active exclusionReason');
    assert.equal(
      afterPlace.multiNonSelectionReason,
      'Not selected in generated multi combinations',
      'Stage 1A: original non-selection reason preserved separately'
    );

    const rows = parseCsvRows(formatShadowLogsCsv([afterPlace]));
    assert.equal(rows[0]['Eligible'], 'Yes');
    assert.equal(rows[0]['Exclusion Reason'], '');
    assert.equal(rows[0]['Included in Multi'], 'No');
    assert.equal(rows[0]['Suggested Multi ID'], '');
    assert.equal(rows[0]['Actual Bet Placed'], 'Yes');
    assert.equal(rows[0]['Actual Bet ID'], '9101');
    assert.equal(rows[0]['Already Bet Excluded'], 'No');
    assert.equal(rows[0]['Multi Non-Selection Reason'], 'Not selected in generated multi combinations');

    const report = computeShadowPerformanceReport([afterPlace]);
    assert.equal(report.eligibleCount, 1);
    assert.equal(report.excludedCount, 0);
    assert.equal(report.includedInMultiCount, 0);
    assert.equal(report.placedCount, 1);
    assert.equal(report.excludedAlreadyBetCount, 0);
  }

  // ------------------------------------------------------------------
  // Stage 1 Scenario B: Initially unpriced -> priced re-evaluation
  // ------------------------------------------------------------------
  {
    localStorage.clear();
    const unpricedEligibleTarget = makeCand({
      pid: 'pb1',
      name: 'Unpriced Later Good',
      stat: 'PTS',
      sel: 15,
      odds: null,
      offered: false,
    });
    const unpricedTooShortTarget = makeCand({
      pid: 'pb2',
      name: 'Unpriced Later Short',
      stat: 'REB',
      sel: 6,
      odds: null,
      offered: false,
    });

    recordShadowLogs([
      makeShadowFromCand(unpricedEligibleTarget),
      makeShadowFromCand(unpricedTooShortTarget),
    ]);

    const build1 = buildAutoMultis([unpricedEligibleTarget, unpricedTooShortTarget], 1, [], emptyInsights, {
      learnOverride: false,
      buildTimestamp: 20000,
    });
    recordShadowBuildOutcome(build1.evaluations, build1.multis, 20000);

    const pb1After1 = getAllShadowLogs().find((l) => l.pid === 'pb1')!;
    const pb2After1 = getAllShadowLogs().find((l) => l.pid === 'pb2')!;
    assert.equal(pb1After1.eligible, false);
    assert.equal(pb1After1.exclusionReason, 'Unpriced (no bookmaker or manual odds)');
    assert.equal(pb2After1.eligible, false);
    assert.equal(pb2After1.exclusionReason, 'Unpriced (no bookmaker or manual odds)');

    // Valid odds arrive for both (one >= $1.20 eligible, one $1.10 below minimum)
    const pricedGood = makeCand({
      pid: 'pb1',
      name: 'Unpriced Later Good',
      stat: 'PTS',
      sel: 15,
      odds: 1.75,
      offered: true,
    });
    const pricedShort = makeCand({
      pid: 'pb2',
      name: 'Unpriced Later Short',
      stat: 'REB',
      sel: 6,
      odds: 1.1,
      offered: true,
    });
    const companion1 = makeCand({ pid: 'pb3', name: 'Companion A', stat: 'AST', sel: 5, odds: 1.6 });
    const companion2 = makeCand({ pid: 'pb4', name: 'Companion B', stat: '3PM', sel: 2, odds: 1.8 });
    recordShadowLogs([makeShadowFromCand(companion1), makeShadowFromCand(companion2)]);

    const build2 = buildAutoMultis([pricedGood, pricedShort, companion1, companion2], 1, [], emptyInsights, {
      learnOverride: false,
      maxLegs: 3,
      buildTimestamp: 21000,
    });
    recordShadowBuildOutcome(build2.evaluations, build2.multis, 21000);

    const pb1After2 = getAllShadowLogs().find((l) => l.pid === 'pb1')!;
    assert.equal(pb1After2.eligible, true, 'Stage 1B: previously unpriced selection re-evaluated to eligible=true');
    assert.equal(pb1After2.exclusionReason, null);
    assert.equal(pb1After2.includedInMulti, true);
    assert.ok(pb1After2.suggestedMultiId);
    assert.equal(pb1After2.priceAtBuild, 1.75);

    const pb2After2 = getAllShadowLogs().find((l) => l.pid === 'pb2')!;
    assert.equal(pb2After2.eligible, false, 'Stage 1B: re-evaluation respects $1.20 minimum odds rule');
    assert.equal(pb2After2.exclusionReason, 'Odds $1.10 below $1.20 minimum');

    // Subsequent build 3 after pb2 drifted to 1.45 MUST keep below_min_odds locked!
    const pricedShortDrifted = makeCand({ ...pricedShort, odds: 1.45 });
    const build3 = buildAutoMultis([pricedShortDrifted], 1, [], emptyInsights, {
      learnOverride: false,
      buildTimestamp: 22000,
    });
    recordShadowBuildOutcome(build3.evaluations, build3.multis, 22000);
    const pb2After3 = getAllShadowLogs().find((l) => l.pid === 'pb2')!;
    assert.equal(pb2After3.eligible, false, 'Stage 1B: once non-unpriced exclusion recorded, remains preserved');
    assert.equal(pb2After3.exclusionReason, 'Odds $1.10 below $1.20 minimum');

    // Worker D1 merge also accepts unpriced -> priced re-evaluation without reverting
    const workerReeval = mergeIncomingShadowLogWorker(pb1After1, pb1After2, false, 21500);
    assert.equal(workerReeval.log.eligible, true);
    assert.equal(workerReeval.log.exclusionReason, null);
    assert.equal(workerReeval.log.includedInMulti, true);
  }

  // ------------------------------------------------------------------
  // Stage 1 Scenario C: Already-bet exclusion persists across Auto Builds
  // ------------------------------------------------------------------
  {
    localStorage.clear();
    const otherMarketSamePlayer = makeCand({
      pid: 'pc1',
      name: 'Double Market Guy',
      stat: 'REB',
      sel: 10,
      odds: 1.85,
    });
    recordShadowLogs([makeShadowFromCand(otherMarketSamePlayer)]);

    const activeBetSamePlayer: SavedBet = {
      id: 9201,
      upd: 30000,
      game: 'BOS @ LAL',
      eid: '401800100',
      start: '2026-12-18T03:00:00.000Z',
      stake: 10,
      odds: 1.9,
      status: 'pending',
      legs: [{ pid: 'pc1', name: 'Double Market Guy', stat: 'PTS', line: 24, odds: 1.9, res: null, eid: '401800100' }],
    };

    const build1 = buildAutoMultis([otherMarketSamePlayer], 1, [activeBetSamePlayer], emptyInsights, {
      learnOverride: false,
      buildTimestamp: 31000,
    });
    assert.equal(build1.summary.alreadyBetCount, 1);
    recordShadowBuildOutcome(build1.evaluations, build1.multis, 31000);

    const pcAfter1 = getAllShadowLogs()[0];
    assert.equal(pcAfter1.eligible, true);
    assert.equal(pcAfter1.exclusionReason, null);
    assert.equal(pcAfter1.alreadyBet, true);
    assert.equal(pcAfter1.placementExclusionReason, 'Player already included in a saved bet on this slate');
    assert.equal(pcAfter1.placed, null);

    // Even if another Auto Build runs later, already_bet exclusion remains recorded
    const build2 = buildAutoMultis([otherMarketSamePlayer], 1, [], emptyInsights, {
      learnOverride: false,
      buildTimestamp: 32000,
    });
    recordShadowBuildOutcome(build2.evaluations, build2.multis, 32000);
    const pcAfter2 = getAllShadowLogs()[0];
    assert.equal(pcAfter2.alreadyBet, true, 'Stage 1C: alreadyBet exclusion must not be cleared');
    assert.equal(pcAfter2.placementExclusionReason, 'Player already included in a saved bet on this slate');

    const rows = parseCsvRows(formatShadowLogsCsv([pcAfter2]));
    assert.equal(rows[0]['Eligible'], 'Yes');
    assert.equal(rows[0]['Actual Bet Placed'], 'No');
    assert.equal(rows[0]['Already Bet Excluded'], 'Yes');
    assert.equal(rows[0]['Placement Exclusion Reason'], 'Player already included in a saved bet on this slate');
  }

  // ------------------------------------------------------------------
  // Stage 1 Scenario D: Historical record compatibility (no record rewrite)
  // ------------------------------------------------------------------
  {
    const historicalContradictory: ShadowLegLog = {
      id: '401700999|hist1|PTS|20',
      pid: 'hist1',
      name: 'Historical Manual',
      team: 'DEN',
      stat: 'PTS',
      line: 20,
      odds: 1.72,
      priceAtBuild: 1.72,
      offered: true,
      modelProb: 0.64,
      streak: 7,
      last5: [22, 24, 21, 25, 23],
      last10: [22, 24, 21, 25, 23, 20, 21, 22, 26, 20],
      withoutValues: [],
      avgMin5: 34,
      b2b: false,
      outPlayers: [],
      hoursToTip: 3,
      avgDivLine: 1.15,
      game: 'DEN @ PHX',
      eid: '401700999',
      start: '2026-12-10T03:00:00.000Z',
      createdAt: 1765300000000,
      eligible: true,
      exclusionReason: 'Not selected in generated multi combinations',
      includedInMulti: true,
      suggestedMultiId: null,
      placed: true,
      placedBetId: 8888,
      alreadyBet: true,
      schemaVersion: 2,
    };

    const historicalSnapshotBefore = JSON.stringify(historicalContradictory);
    const rows = parseCsvRows(formatShadowLogsCsv([historicalContradictory]));
    // Original object was not mutated/rewritten
    assert.equal(JSON.stringify(historicalContradictory), historicalSnapshotBefore);

    assert.equal(rows[0]['Eligible'], 'Yes');
    assert.equal(rows[0]['Exclusion Reason'], '', 'Stage 1D: CSV suppresses stale multi non-selection on historical placed leg');
    assert.equal(rows[0]['Included in Multi'], 'No', 'Stage 1D: CSV does not report historical manual bet as in suggested multi');
    assert.equal(rows[0]['Suggested Multi ID'], '');
    assert.equal(rows[0]['Actual Bet Placed'], 'Yes');
    assert.equal(rows[0]['Actual Bet ID'], '8888');
    assert.equal(rows[0]['Already Bet Excluded'], 'No', 'Stage 1D: CSV does not treat historical placement alreadyBet=true without placementExclusionReason as already_bet exclusion');
    assert.equal(rows[0]['Multi Non-Selection Reason'], 'Not selected in generated multi combinations');

    const report = computeShadowPerformanceReport([historicalContradictory]);
    assert.equal(report.eligibleCount, 1);
    assert.equal(report.includedInMultiCount, 0);
    assert.equal(report.placedCount, 1);
    assert.equal(report.excludedAlreadyBetCount, 0);
  }

  // ------------------------------------------------------------------
  // Stage 1 Scenario E: Existing placement preservation across Auto Build
  // ------------------------------------------------------------------
  {
    localStorage.clear();
    const placedManualCand = makeCand({ pid: 'pe1', name: 'Already Placed Manual', stat: 'PTS', sel: 19, odds: 1.8 });
    const initialLog = makeShadowFromCand(placedManualCand);
    recordShadowLogs([initialLog]);

    const firstBuild = buildAutoMultis([placedManualCand], 1, [], emptyInsights, {
      learnOverride: false,
      buildTimestamp: 40000,
    });
    recordShadowBuildOutcome(firstBuild.evaluations, firstBuild.multis, 40000);

    const manualBet: SavedBet = {
      id: 9500,
      upd: 41000,
      game: 'BOS @ LAL',
      eid: '401800100',
      start: '2026-12-18T03:00:00.000Z',
      stake: 20,
      odds: 1.8,
      status: 'pending',
      legs: [{ pid: 'pe1', name: 'Already Placed Manual', stat: 'PTS', line: 19, odds: 1.8, res: null, eid: '401800100' }],
    };
    recordShadowBetPlaced(manualBet, '401800100');

    // Subsequent Auto Build processes same candidate (even alongside new multis)
    const cOther1 = makeCand({ pid: 'pe2', name: 'Other 1', stat: 'REB', sel: 8, odds: 1.5 });
    const cOther2 = makeCand({ pid: 'pe3', name: 'Other 2', stat: 'AST', sel: 6, odds: 1.5 });
    const secondBuild = buildAutoMultis([placedManualCand, cOther1, cOther2], 1, [manualBet], emptyInsights, {
      learnOverride: false,
      maxLegs: 3,
      buildTimestamp: 42000,
    });
    recordShadowBuildOutcome(secondBuild.evaluations, secondBuild.multis, 42000);

    const afterSecond = getAllShadowLogs().find((l) => l.pid === 'pe1')!;
    assert.equal(afterSecond.placed, true, 'Stage 1E: placed preserved');
    assert.equal(afterSecond.placedBetId, 9500, 'Stage 1E: placedBetId preserved');
    assert.equal(afterSecond.includedInMulti, false, 'Stage 1E: manual placement remains false for includedInMulti');
    assert.equal(afterSecond.suggestedMultiId, null);
    assert.equal(afterSecond.eligible, true);
    assert.equal(afterSecond.exclusionReason, null);
    assert.equal(afterSecond.multiNonSelectionReason, 'Not selected in generated multi combinations');
  }

  // ------------------------------------------------------------------
  // Stage 1 Scenario F: Genuine suggested multi retains ID & multi status
  // ------------------------------------------------------------------
  {
    localStorage.clear();
    const highV = [32, 32, 32, 32, 32, 32, 32, 32, 32, 32];
    const f1 = makeCand({ pid: 'pf1', name: 'Suggested 1', stat: 'PTS', sel: 20, odds: 1.5, v: highV });
    const f2 = makeCand({ pid: 'pf2', name: 'Suggested 2', stat: 'REB', sel: 10, odds: 1.5, v: highV });
    const f3 = makeCand({ pid: 'pf3', name: 'Suggested 3', stat: 'AST', sel: 7, odds: 1.5, v: highV });
    recordShadowLogs([f1, f2, f3].map((c) => makeShadowFromCand(c)));

    const build1 = buildAutoMultis([f1, f2, f3], 1, [], emptyInsights, {
      learnOverride: false,
      maxLegs: 3,
      buildTimestamp: 50000,
    });
    assert.equal(build1.multis.length, 1);
    const expectedMid = build1.multis[0].suggestedMultiId!;
    assert.ok(expectedMid);
    recordShadowBuildOutcome(build1.evaluations, build1.multis, 50000);

    const suggestedBet: SavedBet = {
      id: 9600,
      upd: 51000,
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
      })),
    };
    recordShadowBetPlaced(suggestedBet, '401800100');

    const logs = getAllShadowLogs();
    logs.forEach((l) => {
      assert.equal(l.eligible, true);
      assert.equal(l.exclusionReason, null);
      assert.equal(l.includedInMulti, true, 'Stage 1F: genuine suggested multi keeps includedInMulti=true');
      assert.equal(l.suggestedMultiId, expectedMid, 'Stage 1F: genuine suggestedMultiId preserved');
      assert.equal(l.placed, true);
      assert.equal(l.placedBetId, 9600);
      assert.equal(l.alreadyBet, undefined);
    });

    const rows = parseCsvRows(formatShadowLogsCsv(logs));
    assert.equal(rows[0]['Included in Multi'], 'Yes');
    assert.equal(rows[0]['Suggested Multi ID'], expectedMid);
    assert.equal(rows[0]['Actual Bet Placed'], 'Yes');
    assert.equal(rows[0]['Actual Bet ID'], '9600');
    assert.equal(rows[0]['Already Bet Excluded'], 'No');

    const report = computeShadowPerformanceReport(logs);
    assert.equal(report.includedInMultiCount, 3);
    assert.equal(report.uniqueSuggestedMultisCount, 1);
    assert.equal(report.placedCount, 3);
    assert.equal(report.uniquePlacedBetsCount, 1);
    assert.equal(report.excludedAlreadyBetCount, 0);
  }

  console.log('ALL ELIGIBILITY PRESERVATION & STAGE 1 DATA-INTEGRITY TESTS PASSED');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
