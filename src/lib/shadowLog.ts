import { BoxScoreResult, ShadowLegLog, StatKey } from '../types';

export function getAllShadowLogs(): ShadowLegLog[] {
  try {
    return JSON.parse(localStorage.getItem('shadow_logs') || '[]') as ShadowLegLog[];
  } catch {
    return [];
  }
}

export function saveShadowLogs(logs: ShadowLegLog[]): void {
  try {
    localStorage.setItem('shadow_logs', JSON.stringify(logs.slice(-1000)));
  } catch {
    // ignore
  }
}

export function recordShadowLogs(newLogs: ShadowLegLog[]): void {
  const existing = getAllShadowLogs();
  const map = new Map<string, ShadowLegLog>();
  existing.forEach((l) => map.set(l.id, l));
  newLogs.forEach((l) => {
    const prev = map.get(l.id);
    if (!prev) {
      map.set(l.id, l);
    } else if (l.odds > 0 && !(prev.odds > 0)) {
      map.set(l.id, { ...prev, odds: l.odds });
    }
  });
  saveShadowLogs(Array.from(map.values()));
}

export function updateShadowLogOdds(eid: string, pid: string, stat: StatKey, line: number, odds: number): void {
  if (!eid || !(odds > 0)) return;
  const id = `${eid}|${pid}|${stat}|${line}`;
  const logs = getAllShadowLogs();
  let changed = false;
  logs.forEach((l) => {
    if (l.id === id && l.odds !== odds) {
      l.odds = odds;
      changed = true;
    }
  });
  if (changed) {
    saveShadowLogs(logs);
  }
}

export function settleShadowLogs(eid: string, bx: BoxScoreResult): void {
  if (!bx.done) return;
  const logs = getAllShadowLogs();
  let changed = false;
  logs.forEach((l) => {
    if (l.eid === eid && !l.settled) {
      const a = bx.m[l.pid];
      if (!a || a.dnp) {
        l.res = 'void';
        l.act = null;
      } else {
        l.act = a[l.stat];
        l.res = a[l.stat] >= l.line;
      }
      l.settled = true;
      changed = true;
    }
  });
  if (changed) {
    saveShadowLogs(logs);
  }
}

export function exportShadowLogCsv(): string {
  const logs = getAllShadowLogs();
  const q = (v: unknown) => `"${String(v == null ? '' : v).replace(/"/g, '""')}"`;
  const rows: Array<Array<unknown>> = [
    [
      'Date',
      'Game',
      'Player',
      'Team',
      'Stat',
      'Line',
      'Odds',
      'Streak',
      'Last 5',
      'Last 10',
      'Without Values',
      'Avg Min 5',
      'Spread',
      'B2B',
      'Opp Def %',
      'Out Players',
      'Hours to Tip',
      'Avg/Line',
      'Result',
      'Actual',
      'Settled',
    ],
  ];
  logs.forEach((l) => {
    rows.push([
      l.start ? l.start.slice(0, 10) : '',
      l.game,
      l.name,
      l.team,
      l.stat,
      l.line,
      l.odds,
      l.streak,
      l.last5.join(';'),
      l.last10.join(';'),
      l.withoutValues.join(';'),
      l.avgMin5.toFixed(1),
      l.spread ?? '',
      l.b2b ? 'Yes' : 'No',
      l.oppDef != null ? l.oppDef.toFixed(2) : '',
      l.outPlayers.join(';'),
      l.hoursToTip.toFixed(1),
      l.avgDivLine.toFixed(2),
      l.res === true ? 'Hit' : l.res === false ? 'Miss' : l.res === 'void' ? 'Void' : 'Pending',
      l.act ?? '',
      l.settled ? 'Yes' : 'No',
    ]);
  });
  return rows.map((r) => r.map(q).join(',')).join('\n');
}

export function downloadShadowLogCsv(): void {
  const csv = exportShadowLogCsv();
  const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `shadow-log-${new Date().toISOString().slice(0, 10)}.csv`;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}
