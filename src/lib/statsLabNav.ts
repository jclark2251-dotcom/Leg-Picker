export interface StatsLabPlayerNavEntry {
  kind: 'player';
  playerId: string;
  seasonYear: number | null;
  scrollY: number;
}

export interface StatsLabGameNavEntry {
  kind: 'game';
  eventId: string;
  scrollY: number;
}

export interface StatsLabModelLabNavEntry {
  kind: 'model_lab';
  scrollY: number;
}

export type StatsLabNavEntry =
  | StatsLabPlayerNavEntry
  | StatsLabGameNavEntry
  | StatsLabModelLabNavEntry;

export function getActiveStatsLabEntry(
  stack: StatsLabNavEntry[]
): StatsLabNavEntry | null {
  return stack.length > 0 ? stack[stack.length - 1] : null;
}

export function getPreviousStatsLabEntry(
  stack: StatsLabNavEntry[]
): StatsLabNavEntry | null {
  return stack.length > 1 ? stack[stack.length - 2] : null;
}

export function pushStatsLabPlayer(
  stack: StatsLabNavEntry[],
  playerId: string,
  currentScrollY = 0
): StatsLabNavEntry[] {
  const safeScroll = Number.isFinite(currentScrollY) && currentScrollY > 0 ? currentScrollY : 0;
  const top = getActiveStatsLabEntry(stack);
  if (top?.kind === 'player' && top.playerId === playerId) {
    return stack;
  }
  const updated =
    stack.length > 0
      ? stack.map((entry, idx) =>
          idx === stack.length - 1 ? { ...entry, scrollY: safeScroll } : entry
        )
      : [];
  return [
    ...updated,
    {
      kind: 'player',
      playerId,
      seasonYear: null,
      scrollY: 0,
    },
  ];
}

export function pushStatsLabGame(
  stack: StatsLabNavEntry[],
  eventId: string,
  currentScrollY = 0
): StatsLabNavEntry[] {
  const safeScroll = Number.isFinite(currentScrollY) && currentScrollY > 0 ? currentScrollY : 0;
  const top = getActiveStatsLabEntry(stack);
  if (top?.kind === 'game' && top.eventId === eventId) {
    return stack;
  }
  const updated =
    stack.length > 0
      ? stack.map((entry, idx) =>
          idx === stack.length - 1 ? { ...entry, scrollY: safeScroll } : entry
        )
      : [];
  return [
    ...updated,
    {
      kind: 'game',
      eventId,
      scrollY: 0,
    },
  ];
}

export function pushStatsLabModelLab(
  stack: StatsLabNavEntry[],
  currentScrollY = 0
): StatsLabNavEntry[] {
  const safeScroll = Number.isFinite(currentScrollY) && currentScrollY > 0 ? currentScrollY : 0;
  const top = getActiveStatsLabEntry(stack);
  if (top?.kind === 'model_lab') {
    return stack;
  }
  const updated =
    stack.length > 0
      ? stack.map((entry, idx) =>
          idx === stack.length - 1 ? { ...entry, scrollY: safeScroll } : entry
        )
      : [];
  return [
    ...updated,
    {
      kind: 'model_lab',
      scrollY: 0,
    },
  ];
}

export function updateTopStatsLabPlayerSeason(
  stack: StatsLabNavEntry[],
  seasonYear: number | null
): StatsLabNavEntry[] {
  if (stack.length === 0) return stack;
  const top = stack[stack.length - 1];
  if (top.kind !== 'player' || top.seasonYear === seasonYear) {
    return stack;
  }
  return stack.map((entry, idx) =>
    idx === stack.length - 1 && entry.kind === 'player'
      ? { ...entry, seasonYear }
      : entry
  );
}

export function popStatsLabNav(stack: StatsLabNavEntry[]): StatsLabNavEntry[] {
  if (stack.length === 0) return stack;
  return stack.slice(0, -1);
}

export function getStatsLabHeaderTitle(stack: StatsLabNavEntry[]): string {
  const top = getActiveStatsLabEntry(stack);
  if (top?.kind === 'player') return 'Player Profile';
  if (top?.kind === 'game') return 'Game Details';
  if (top?.kind === 'model_lab') return 'Model Performance Lab';
  return 'Stats Lab';
}

export function getStatsLabBackLabel(stack: StatsLabNavEntry[]): string {
  const top = getActiveStatsLabEntry(stack);
  const prev = getPreviousStatsLabEntry(stack);
  if (top?.kind === 'model_lab') {
    return 'Back to Stats Lab';
  }
  if (top?.kind === 'player') {
    if (prev?.kind === 'game') return 'Back to Game';
    if (prev?.kind === 'player') return 'Back to Player';
    return 'Back to Players';
  }
  if (top?.kind === 'game') {
    if (prev?.kind === 'player') return 'Back to Player';
    if (prev?.kind === 'game') return 'Back to Game';
    return 'Back to Games';
  }
  return 'Back';
}
