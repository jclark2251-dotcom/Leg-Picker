import { BoxScoreResult, ShadowLegLog, StatKey } from '../types';
import { buildLegMissReview } from './missReview';

export function cleanPrice(v: unknown): number | null {
  const n = typeof v === 'number' ? v : Number(v);
  return Number.isFinite(n) && n > 0 ? n : null;
}

export function sanitizeShadowLog(l: ShadowLegLog): ShadowLegLog {
  const odds = cleanPrice(l.odds);
  const priceAtBuild = cleanPrice(l.priceAtBuild);
  const closingPrice = cleanPrice(l.closingPrice);
  let offered = l.offered;
  if (offered !== true && offered !== false) {
    if (closingPrice != null || (Boolean(l.bookmaker) && (odds != null || priceAtBuild != null))) {
      offered = true;
    }
  }
  return {
    ...l,
    odds,
    priceAtBuild,
    closingPrice,
    offered,
  };
}

export function isShadowLegOffered(l: Pick<ShadowLegLog, 'offered' | 'odds' | 'priceAtBuild' | 'closingPrice' | 'bookmaker'>): boolean {
  if (l.offered === true) return true;
  if (l.offered === false) return false;
  const hasBkPrice =
    cleanPrice(l.closingPrice) != null ||
    (Boolean(l.bookmaker) && (cleanPrice(l.priceAtBuild) != null || cleanPrice(l.odds) != null));
  return hasBkPrice;
}

export function getAllShadowLogs(): ShadowLegLog[] {
  try {
    const raw = JSON.parse(localStorage.getItem('shadow_logs') || '[]') as ShadowLegLog[];
    if (!Array.isArray(raw)) return [];
    return raw.map(sanitizeShadowLog);
  } catch {
    return [];
  }
}

export function saveShadowLogs(logs: ShadowLegLog[]): void {
  try {
    const cleaned = logs.slice(-1000).map(sanitizeShadowLog);
    localStorage.setItem('shadow_logs', JSON.stringify(cleaned));
  } catch {
    // ignore
  }
}

export function recordShadowLogs(newLogs: ShadowLegLog[]): void {
  const existing = getAllShadowLogs();
  const map = new Map<string, ShadowLegLog>();
  existing.forEach((l) => map.set(l.id, l));
  newLogs.forEach((raw) => {
    const l = sanitizeShadowLog(raw);
    const prev = map.get(l.id);
    if (!prev) {
      map.set(l.id, l);
    } else {
      const nextOdds = l.odds != null && prev.odds == null ? l.odds : prev.odds;
      const nextPriceAtBuild = cleanPrice(prev.priceAtBuild) ?? cleanPrice(l.priceAtBuild) ?? cleanPrice(nextOdds);
      const nextBookmaker = l.bookmaker || prev.bookmaker;
      const nextOffered =
        l.offered === true || prev.offered === true
          ? true
          : l.offered === false || prev.offered === false
            ? false
            : undefined;
      map.set(l.id, {
        ...prev,
        odds: nextOdds,
        offered: nextOffered,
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
  odds: number | null,
  bookmaker?: string,
  offered?: boolean
): void {
  if (!eid) return;
  const safeOdds = cleanPrice(odds);
  if (safeOdds == null && offered === undefined) return;
  const id = `${eid}|${pid}|${stat}|${line}`;
  const logs = getAllShadowLogs();
  let changed = false;
  logs.forEach((l) => {
    if (l.id === id) {
      if (safeOdds != null && l.odds !== safeOdds) {
        l.odds = safeOdds;
        changed = true;
      }
      if (safeOdds != null && cleanPrice(l.priceAtBuild) == null) {
        l.priceAtBuild = safeOdds;
        l.implied = 1 / safeOdds;
        changed = true;
      }
      if (bookmaker && !l.bookmaker) {
        l.bookmaker = bookmaker;
        changed = true;
      }
      if (offered === true && l.offered !== true) {
        l.offered = true;
        changed = true;
      } else if (offered === false && l.offered !== true && l.offered !== false) {
        l.offered = false;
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
  prices: Array<{ pid?: string; normPlayer?: string; stat: StatKey; line: number; closingPrice: number; bookmaker?: string }>,
  capturedStats?: StatKey[]
): void {
  if (!eid || (!prices.length && !capturedStats?.length)) return;
  const logs = getAllShadowLogs();
  let changed = false;
  const normalize = (s: string) =>
    String(s || '')
      .toLowerCase()
      .normalize('NFD')
      .replace(/[^a-z ]/g, '')
      .replace(/ (jr|sr|ii|iii|iv)$/, '')
      .trim();

  const capturedSet = new Set<StatKey>(capturedStats || []);

  logs.forEach((l) => {
    if (l.eid !== eid) return;
    const normLogName = normalize(l.name);
    const match = prices.find(
      (p) =>
        p.stat === l.stat &&
        p.line === l.line &&
        ((p.pid && p.pid === l.pid) || (p.normPlayer && p.normPlayer === normLogName))
    );
    if (!match || !(match.closingPrice > 0)) {
      if (capturedSet.has(l.stat) && l.offered === undefined) {
        l.offered = false;
        changed = true;
      }
      return;
    }
    if (l.offered !== true) {
      l.offered = true;
      changed = true;
    }
    if (l.closingPrice !== match.closingPrice) {
      l.closingPrice = match.closingPrice;
      l.closingImplied = 1 / match.closingPrice;
      if (match.bookmaker && !l.bookmaker) {
        l.bookmaker = match.bookmaker;
      }
      const buildPrice = cleanPrice(l.priceAtBuild) ?? cleanPrice(l.odds);
      if (buildPrice != null) {
        l.clv = buildPrice / match.closingPrice - 1;
        l.implied = 1 / buildPrice;
      }
      if (l.settled && (l.res === true || l.res === false)) {
        const refPrice = buildPrice ?? match.closingPrice;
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

export function settleShadowLogs(eid: string, bx: BoxScoreResult): number {
  if (!eid || !bx.done) return 0;
  const logs = getAllShadowLogs();
  let settledCount = 0;
  let changed = false;
  logs.forEach((l) => {
    // Match strictly by ESPN event id (never by game name text)
    if (l.eid === eid && (!l.settled || l.res == null || (l.res === false && !l.missReason))) {
      const wasPending = !l.settled || l.res == null;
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
        const refPrice = cleanPrice(l.priceAtBuild) ?? cleanPrice(l.odds) ?? cleanPrice(l.closingPrice);
        if (refPrice != null) {
          l.implied = 1 / refPrice;
          l.edge = (hit ? 1 : 0) - l.implied;
        }
        const cp = cleanPrice(l.closingPrice);
        if (cp != null) {
          l.closingImplied = 1 / cp;
          const buildP = cleanPrice(l.priceAtBuild) ?? cleanPrice(l.odds);
          if (buildP != null) {
            l.clv = buildP / cp - 1;
          }
        }
      }
      l.settled = true;
      changed = true;
      if (wasPending) settledCount++;
    }
  });
  if (changed) {
    saveShadowLogs(logs);
  }
  return settledCount;
}

export function getOverduePendingShadowEids(minAgeHours = 4, nowMs = Date.now()): string[] {
  const cutoffMs = minAgeHours * 3600 * 1000;
  const eids = new Set<string>();
  for (const l of getAllShadowLogs()) {
    if (l.settled && l.res != null) continue;
    if (!l.eid || !/^\d{1,20}$/.test(l.eid)) continue;
    const startMs = l.start ? Date.parse(l.start) : NaN;
    const refMs = Number.isFinite(startMs) ? startMs : l.createdAt;
    if (Number.isFinite(refMs) && nowMs - refMs >= cutoffMs) {
      eids.add(l.eid);
    }
  }
  return Array.from(eids);
}

export function mergeShadowLogsFromServer(serverLogs: ShadowLegLog[]): boolean {
  if (!serverLogs.length) return false;
  const local = getAllShadowLogs();
  const byId = new Map<string, ShadowLegLog>();
  local.forEach((l) => byId.set(l.id, l));
  let changed = false;

  for (const raw of serverLogs) {
    if (!raw?.id) continue;
    const s = sanitizeShadowLog(raw);
    const prev = byId.get(s.id);
    if (!prev) continue;

    const nextClosing = cleanPrice(s.closingPrice) ?? cleanPrice(prev.closingPrice);
    const nextPriceAtBuild = cleanPrice(prev.priceAtBuild) ?? cleanPrice(s.priceAtBuild);
    const nextOdds = cleanPrice(prev.odds) ?? cleanPrice(s.odds);
    const nextOffered =
      prev.offered === true || s.offered === true
        ? true
        : s.offered === false
          ? prev.offered ?? false
          : prev.offered;

    const merged: ShadowLegLog = {
      ...prev,
      odds: nextOdds,
      priceAtBuild: nextPriceAtBuild,
      closingPrice: nextClosing,
      offered: nextOffered,
      bookmaker: prev.bookmaker || s.bookmaker,
      closingImplied: s.closingImplied ?? prev.closingImplied,
      clv: s.clv ?? prev.clv,
      implied: prev.implied ?? s.implied,
      edge: s.edge ?? prev.edge,
      res: s.settled && s.res != null ? s.res : prev.res,
      act: s.settled && s.act !== undefined ? s.act : prev.act,
      settled: Boolean(prev.settled || s.settled),
      missReason: s.missReason ?? prev.missReason,
      actMin: s.actMin ?? prev.actMin,
      fouls: s.fouls ?? prev.fouls,
      gameMargin: s.gameMargin ?? prev.gameMargin,
    };

    if (JSON.stringify(merged) !== JSON.stringify(prev)) {
      byId.set(s.id, merged);
      changed = true;
    }
  }

  if (changed) {
    saveShadowLogs(Array.from(byId.values()));
  }
  return changed;
}

export function formatShadowLogsCsv(logsInput: ShadowLegLog[]): string {
  const logs = logsInput.map(sanitizeShadowLog);
  const q = (v: unknown) => {
    const raw = String(v == null ? '' : v);
    const neutralized =
      /^[=+\-@\t\r]/.test(raw) && !/^-\d+(\.\d+)?$/.test(raw) ? `'${raw}` : raw;
    return `"${neutralized.replace(/"/g, '""')}"`;
  };
  const rows: Array<Array<unknown>> = [
    [
      'Date',
      'Game',
      'Player',
      'Team',
      'Stat',
      'Line',
      'Offered',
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
    const oddsVal = cleanPrice(l.odds);
    const buildVal = cleanPrice(l.priceAtBuild);
    const closingVal = cleanPrice(l.closingPrice);
    const buildP = buildVal ?? oddsVal;
    const imp = l.implied ?? (buildP != null ? 1 / buildP : null);
    const edge =
      l.edge ??
      ((l.res === true || l.res === false) && imp != null ? (l.res ? 1 : 0) - imp : null);
    const clv =
      l.clv ??
      (buildP != null && closingVal != null ? buildP / closingVal - 1 : null);
    rows.push([
      l.start ? l.start.slice(0, 10) : '',
      l.game,
      l.name,
      l.team,
      l.stat,
      l.line,
      isShadowLegOffered(l) ? 'Yes' : 'No',
      oddsVal ?? '',
      buildVal ?? '',
      closingVal ?? '',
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

export function exportShadowLogCsv(): string {
  return formatShadowLogsCsv(getAllShadowLogs());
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
