import { BoxScoreResult, ShadowLegLog, StatKey } from '../types';
import { buildLegMissReview } from './missReview';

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
    } else {
      const nextOdds = l.odds > 0 && !(prev.odds > 0) ? l.odds : prev.odds;
      const nextPriceAtBuild = prev.priceAtBuild || (nextOdds > 0 ? nextOdds : undefined);
      const nextBookmaker = l.bookmaker || prev.bookmaker;
      map.set(l.id, {
        ...prev,
        odds: nextOdds,
        priceAtBuild: nextPriceAtBuild,
        bookmaker: nextBookmaker,
      });
    }
  });
  saveShadowLogs(Array.from(map.values()));
}

export function updateShadowLogOdds(
  eid: string,
  pid: string,
  stat: StatKey,
  line: number,
  odds: number,
  bookmaker?: string
): void {
  if (!eid || !(odds > 0)) return;
  const id = `${eid}|${pid}|${stat}|${line}`;
  const logs = getAllShadowLogs();
  let changed = false;
  logs.forEach((l) => {
    if (l.id === id) {
      if (l.odds !== odds) {
        l.odds = odds;
        changed = true;
      }
      if (!l.priceAtBuild || l.priceAtBuild <= 0) {
        l.priceAtBuild = odds;
        l.implied = 1 / odds;
        changed = true;
      }
      if (bookmaker && !l.bookmaker) {
        l.bookmaker = bookmaker;
        changed = true;
      }
    }
  });
  if (changed) {
    saveShadowLogs(logs);
  }
}

export function applyShadowClosingPrices(
  eid: string,
  prices: Array<{ pid?: string; normPlayer?: string; stat: StatKey; line: number; closingPrice: number; bookmaker?: string }>
): void {
  if (!eid || !prices.length) return;
  const logs = getAllShadowLogs();
  let changed = false;
  const normalize = (s: string) =>
    String(s || '')
      .toLowerCase()
      .normalize('NFD')
      .replace(/[^a-z ]/g, '')
      .replace(/ (jr|sr|ii|iii|iv)$/, '')
      .trim();

  logs.forEach((l) => {
    if (l.eid !== eid) return;
    const normLogName = normalize(l.name);
    const match = prices.find(
      (p) =>
        p.stat === l.stat &&
        p.line === l.line &&
        ((p.pid && p.pid === l.pid) || (p.normPlayer && p.normPlayer === normLogName))
    );
    if (!match || !(match.closingPrice > 0)) return;
    if (l.closingPrice !== match.closingPrice) {
      l.closingPrice = match.closingPrice;
      l.closingImplied = 1 / match.closingPrice;
      if (match.bookmaker && !l.bookmaker) {
        l.bookmaker = match.bookmaker;
      }
      const buildPrice = l.priceAtBuild || (l.odds > 0 ? l.odds : undefined);
      if (buildPrice && buildPrice > 0) {
        l.clv = buildPrice / match.closingPrice - 1;
        l.implied = 1 / buildPrice;
      }
      if (l.settled && (l.res === true || l.res === false)) {
        const refPrice = buildPrice || match.closingPrice;
        if (refPrice > 0) {
          l.implied = 1 / refPrice;
          l.edge = (l.res ? 1 : 0) - l.implied;
        }
      }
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
    if (l.eid === eid && (!l.settled || (l.res === false && !l.missReason))) {
      const a = bx.m[l.pid];
      if (!a || a.dnp) {
        l.res = 'void';
        l.act = null;
      } else {
        l.act = a[l.stat];
        const hit = a[l.stat] >= l.line;
        l.res = hit;
        if (!hit) {
          const rev = buildLegMissReview(a[l.stat], l.line, a, bx, l.avgMin5);
          l.missReason = rev.missReason;
          l.actMin = rev.actMin;
          l.fouls = rev.fouls;
          l.gameMargin = rev.gameMargin;
        }
        const refPrice = l.priceAtBuild || (l.odds > 0 ? l.odds : l.closingPrice);
        if (refPrice && refPrice > 0) {
          l.implied = 1 / refPrice;
          l.edge = (hit ? 1 : 0) - l.implied;
        }
        if (l.closingPrice && l.closingPrice > 0) {
          l.closingImplied = 1 / l.closingPrice;
          const buildP = l.priceAtBuild || (l.odds > 0 ? l.odds : 0);
          if (buildP > 0) {
            l.clv = buildP / l.closingPrice - 1;
          }
        }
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
      'Price At Build',
      'Closing Price',
      'Bookmaker',
      'Implied Prob',
      'Edge',
      'CLV',
      'Streak',
      'Last 5',
      'Last 10',
      'Without Values',
      'Avg Min 5',
      'Actual Min',
      'Fouls',
      'Margin',
      'Miss Reason',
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
    const buildP = l.priceAtBuild || (l.odds > 0 ? l.odds : null);
    const imp = l.implied ?? (buildP && buildP > 0 ? 1 / buildP : null);
    const edge =
      l.edge ??
      ((l.res === true || l.res === false) && imp != null ? (l.res ? 1 : 0) - imp : null);
    const clv =
      l.clv ??
      (buildP && buildP > 0 && l.closingPrice && l.closingPrice > 0
        ? buildP / l.closingPrice - 1
        : null);
    rows.push([
      l.start ? l.start.slice(0, 10) : '',
      l.game,
      l.name,
      l.team,
      l.stat,
      l.line,
      l.odds,
      l.priceAtBuild ?? '',
      l.closingPrice ?? '',
      l.bookmaker ?? '',
      imp != null ? imp.toFixed(4) : '',
      edge != null ? edge.toFixed(4) : '',
      clv != null ? clv.toFixed(4) : '',
      l.streak,
      l.last5.join(';'),
      l.last10.join(';'),
      l.withoutValues.join(';'),
      l.avgMin5.toFixed(1),
      l.actMin ?? '',
      l.fouls ?? '',
      l.gameMargin ?? '',
      l.missReason ?? '',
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
