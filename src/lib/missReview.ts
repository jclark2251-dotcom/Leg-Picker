import type { BoxPlayerStat, BoxScoreResult, MissReason, SavedBet, SavedLeg, ShadowLegLog } from '../types';

export const MISS_REASON_LABELS: Record<MissReason, string> = {
  low_minutes: 'low minutes',
  blowout: 'blowouts',
  foul_trouble: 'foul trouble',
  close_miss: 'close',
  just_missed: 'just missed',
};

export function parseMarginFromScore(score?: string): number | undefined {
  if (!score) return undefined;
  const nums = String(score).match(/\d+/g);
  if (!nums || nums.length < 2) return undefined;
  const a = Number(nums[0]);
  const b = Number(nums[nums.length - 1]);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return undefined;
  return Math.abs(a - b);
}

export function extractBoxscoreMargin(bx?: Pick<BoxScoreResult, 'margin' | 'score'> | null): number | undefined {
  if (!bx) return undefined;
  if (typeof bx.margin === 'number' && Number.isFinite(bx.margin)) {
    return bx.margin;
  }
  return parseMarginFromScore(bx.score);
}

export interface MissClassificationInput {
  actual: number;
  line: number;
  actMin?: number;
  avgMin?: number;
  fouls?: number;
  gameMargin?: number;
}

export interface MissClassificationResult {
  missReason: MissReason;
  actMin?: number;
  avgMin?: number;
  fouls?: number;
  gameMargin?: number;
}

export function classifyMissedLeg(input: MissClassificationInput): MissClassificationResult {
  const actMin = typeof input.actMin === 'number' && Number.isFinite(input.actMin) ? input.actMin : undefined;
  const avgMin = typeof input.avgMin === 'number' && Number.isFinite(input.avgMin) && input.avgMin > 0
    ? Number(input.avgMin.toFixed(1))
    : undefined;
  const fouls = typeof input.fouls === 'number' && Number.isFinite(input.fouls) ? input.fouls : undefined;
  const gameMargin =
    typeof input.gameMargin === 'number' && Number.isFinite(input.gameMargin) ? input.gameMargin : undefined;

  let missReason: MissReason = 'just_missed';
  if (actMin !== undefined && avgMin !== undefined && actMin < avgMin * 0.7) {
    missReason = 'low_minutes';
  } else if (
    gameMargin !== undefined &&
    gameMargin >= 20 &&
    actMin !== undefined &&
    avgMin !== undefined &&
    actMin < avgMin * 0.85
  ) {
    missReason = 'blowout';
  } else if (fouls !== undefined && fouls >= 5) {
    missReason = 'foul_trouble';
  } else if (input.actual === input.line - 1) {
    missReason = 'close_miss';
  }

  return {
    missReason,
    actMin,
    avgMin,
    fouls,
    gameMargin,
  };
}

export function buildLegMissReview(
  actual: number,
  line: number,
  boxStat: BoxPlayerStat | undefined,
  boxScore: BoxScoreResult | undefined,
  avgMin?: number
): MissClassificationResult {
  const gameMargin = extractBoxscoreMargin(boxScore);
  return classifyMissedLeg({
    actual,
    line,
    actMin: boxStat?.MIN,
    avgMin,
    fouls: boxStat?.PF,
    gameMargin,
  });
}

export function formatMissReviewLine(leg: Pick<SavedLeg, 'name' | 'stat' | 'line' | 'act' | 'missReason' | 'actMin' | 'avgMin' | 'fouls' | 'gameMargin'>): string {
  const gotStr = leg.act != null ? String(leg.act) : '—';
  const prefix = `${leg.name} ${leg.stat} ${leg.line}: got ${gotStr}.`;
  const minPart =
    leg.actMin != null && leg.avgMin != null && leg.avgMin > 0
      ? `Played ${Math.round(leg.actMin)} min vs ${Math.round(leg.avgMin)} avg.`
      : leg.actMin != null
        ? `Played ${Math.round(leg.actMin)} min.`
        : '';

  switch (leg.missReason) {
    case 'low_minutes':
      return minPart ? `${prefix} ${minPart}` : `${prefix} Low minutes.`;
    case 'blowout':
      return `${prefix} Blowout (${leg.gameMargin ?? 20}+ pt margin${leg.actMin != null ? `, ${Math.round(leg.actMin)} min` : ''}${leg.avgMin ? ` vs ${Math.round(leg.avgMin)} avg` : ''}).`;
    case 'foul_trouble':
      return `${prefix} Foul trouble (${leg.fouls ?? 5} fouls${leg.actMin != null ? `, ${Math.round(leg.actMin)} min` : ''}).`;
    case 'close_miss':
      return `${prefix} Close miss (by 1${leg.actMin != null ? `, ${Math.round(leg.actMin)} min` : ''}).`;
    case 'just_missed':
    default:
      return minPart ? `${prefix} Just missed (${minPart.replace(/\.$/, '')}).` : `${prefix} Just missed.`;
  }
}

export function buildMissSummaryLine(bets: SavedBet[]): string | null {
  const missedLegs: SavedLeg[] = [];
  bets.forEach((b) => {
    if (b.del) return;
    b.legs.forEach((l) => {
      if (l.res === false) missedLegs.push(l);
    });
  });
  if (!missedLegs.length) return null;

  const reviewed = missedLegs.filter((l) => Boolean(l.missReason));
  if (!reviewed.length) return null;

  const counts: Record<MissReason, number> = {
    low_minutes: 0,
    blowout: 0,
    foul_trouble: 0,
    close_miss: 0,
    just_missed: 0,
  };
  reviewed.forEach((l) => {
    if (l.missReason && counts[l.missReason] != null) {
      counts[l.missReason]++;
    }
  });

  const total = reviewed.length;
  const order: MissReason[] = ['low_minutes', 'blowout', 'foul_trouble', 'close_miss', 'just_missed'];
  const parts: string[] = [];
  order.forEach((reason) => {
    const c = counts[reason];
    if (!c) return;
    const label =
      reason === 'blowout' && c === 1
        ? 'blowout'
        : MISS_REASON_LABELS[reason];
    if (!parts.length) {
      parts.push(`${c} of ${total} ${label}`);
    } else {
      parts.push(`${c} ${label}`);
    }
  });

  if (!parts.length) return null;
  return `Misses: ${parts.join(', ')}`;
}

export function wilson95(hits: number, n: number): { ciLow: number; ciHigh: number } {
  if (n <= 0) return { ciLow: 0, ciHigh: 0 };
  const z = 1.959963984540054;
  const p = hits / n;
  const z2 = z * z;
  const denom = 1 + z2 / n;
  const center = (p + z2 / (2 * n)) / denom;
  const half = (z * Math.sqrt((p * (1 - p) + z2 / (4 * n)) / n)) / denom;
  return {
    ciLow: Math.max(0, center - half),
    ciHigh: Math.min(1, center + half),
  };
}

export type ShadowLegMissSummary = Pick<ShadowLegLog, 'missReason' | 'actMin' | 'fouls' | 'gameMargin'>;
