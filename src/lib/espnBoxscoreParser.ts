import type { BoxPlayerStat, BoxScoreResult } from '../types';

export type ParsedPlayerStatus = 'played' | 'dnp' | 'unknown';
export type EspnSeasonType = 2 | 3 | 5;

export interface RawEspnTeamRef {
  id?: string | number;
  uid?: string;
  slug?: string;
  abbreviation?: string;
  displayName?: string;
  shortDisplayName?: string;
  location?: string;
  name?: string;
}

export interface RawEspnTeamStatistic {
  name?: string;
  displayValue?: string | number | null;
  label?: string;
  abbreviation?: string;
}

export interface RawEspnAthleteStatsEntry {
  active?: boolean;
  starter?: boolean;
  didNotPlay?: boolean;
  reason?: string;
  ejected?: boolean;
  athlete?: {
    id?: string | number;
    uid?: string;
    displayName?: string;
    shortName?: string;
    position?: {
      abbreviation?: string;
      name?: string;
      displayName?: string;
    };
  };
  stats?: string[];
}

export interface RawEspnSummary {
  header?: {
    id?: string | number;
    gameNote?: string;
    season?: {
      year?: number | string;
      type?: number | string;
      current?: boolean;
    };
    competitions?: Array<{
      id?: string | number;
      date?: string;
      series?: Array<{
        type?: string;
        title?: string;
        description?: string;
      }>;
      status?: {
        type?: {
          id?: string | number;
          name?: string;
          state?: string;
          completed?: boolean;
          description?: string;
          shortDetail?: string;
          detail?: string;
        };
      };
      competitors?: Array<{
        id?: string | number;
        homeAway?: string;
        winner?: boolean;
        score?: string | number;
        team?: RawEspnTeamRef;
      }>;
    }>;
  };
  // Present on ESPN summary responses; intentionally ignored for historical player classification.
  injuries?: unknown;
  boxscore?: {
    teams?: Array<{
      team?: RawEspnTeamRef;
      homeAway?: string;
      displayOrder?: number;
      statistics?: RawEspnTeamStatistic[];
    }>;
    players?: Array<{
      team?: RawEspnTeamRef;
      statistics?: Array<{
        labels?: string[];
        names?: string[];
        keys?: string[];
        totals?: string[];
        athletes?: RawEspnAthleteStatsEntry[];
      }>;
    }>;
  };
}

export interface ParsedTeamGameStats {
  teamId: string;
  oppTeamId: string;
  abbr: string;
  displayName: string;
  slug: string | null;
  isHome: boolean;
  pointsFor: number | null;
  pointsAgainst: number | null;
  fgm: number | null;
  fga: number | null;
  fgPct: number | null;
  tpm: number | null;
  tpa: number | null;
  tpPct: number | null;
  ftm: number | null;
  fta: number | null;
  ftPct: number | null;
  reb: number | null;
  oreb: number | null;
  dreb: number | null;
  ast: number | null;
  stl: number | null;
  blk: number | null;
  playerTurnovers: number | null;
  teamTurnovers: number | null;
  totalTurnovers: number | null;
  fouls: number | null;
  technicalFouls: number | null;
  totalTechnicalFouls: number | null;
  flagrantFouls: number | null;
  turnoverPoints: number | null;
  fastBreakPoints: number | null;
  pointsInPaint: number | null;
  largestLead: number | null;
  hasTeamStats: boolean;
}

export interface ParsedPlayerGameRow {
  playerId: string;
  fullName: string;
  position: string | null;
  teamId: string;
  oppTeamId: string;
  isHome: boolean;
  playerStatus: ParsedPlayerStatus;
  didNotPlay: boolean | null;
  starter: boolean | null;
  ejected: boolean | null;
  /** Stored purely as raw ESPN metadata. NEVER use for classification. */
  espnActiveFlag: boolean | null;
  /** NULL for 'played'. Retained only for 'dnp' and 'unknown'. */
  rawReason: string | null;
  /** Retained only when raw MIN string is non-standard (e.g. '--', '0', '0:00', 'MM:SS', malformed). */
  minRaw: string | null;
  /** True when labels[] is non-empty and stats.length === labels.length (false for 'dnp'). */
  structureComplete: boolean;
  /** True when structureComplete is true AND all required player statistics parsed cleanly (false for 'dnp'). */
  valuesComplete: boolean;
  /** Required stat fields that were missing or failed strict parsing (empty for 'dnp'). */
  missingRequiredFields: string[];
  /** Optional stat fields that were missing or failed strict parsing (empty for 'dnp'). */
  missingOptionalFields: string[];
  /** Structural alignment alias (matches Phase 1 DB stats_complete for 'played' rows). */
  statsComplete: boolean;
  min: number | null;
  pts: number | null;
  fgm: number | null;
  fga: number | null;
  tpm: number | null;
  tpa: number | null;
  ftm: number | null;
  fta: number | null;
  reb: number | null;
  oreb: number | null;
  dreb: number | null;
  ast: number | null;
  tov: number | null;
  stl: number | null;
  blk: number | null;
  pf: number | null;
  plusMinus: number | null;
}

export interface BoxscoreCompletenessInfo {
  totalPlayers: number;
  playedCount: number;
  dnpCount: number;
  unknownCount: number;
  /** Non-DNP rows whose stats array length did not match labels length. */
  incompleteStatRows: number;
  /** Non-DNP rows where structureComplete=true but one or more required stat values failed to parse. */
  incompleteValueRows: number;
  /** Non-DNP rows where one or more optional stat values were missing/malformed. */
  rowsWithMissingOptional: number;
  /** Teams missing a boxscore.players entry or missing statistics[0]. */
  missingPlayerStatGroups: number;
  /** Teams whose statistics[0].athletes array is missing or empty. */
  emptyAthleteLists: number;
  /** Duplicate non-empty athlete IDs encountered within the same game. */
  duplicatePlayerIds: number;
  /** Athlete entries present in boxscore.players with a missing/blank athlete.id. */
  missingPlayerIds: number;
  hasTeamsWithStats: boolean;
  hasSufficientPlayers: boolean;
  isComplete: boolean;
  needsReview: boolean;
}

interface LegacySummaryProjection {
  done: boolean;
  state: string;
  detail: string;
  score: string;
  margin: number | undefined;
  m: Record<string, BoxPlayerStat>;
}

export interface ParsedEspnGameSummary {
  eventId: string;
  gameDateUtc: string | null;
  gameDayUs: string | null;
  /** Ending-year convention matching ESPN header.season.year (e.g. 2021-22 -> 2022). */
  seasonYear: number | null;
  /** 2 = Regular Season, 3 = Playoffs, 5 = Play-In. */
  seasonType: EspnSeasonType | null;
  isCupFinal: boolean;
  statusName: string;
  statusState: string;
  statusDetail: string;
  completed: boolean;
  /**
   * Game finality strictly reflects official game status and core game metadata.
   * It is intentionally independent of player-count or player-stat completeness.
   */
  isHistoricalFinal: boolean;
  completeness: BoxscoreCompletenessInfo;
  gameNote: string | null;
  seriesDesc: string | null;
  homeTeamId: string | null;
  awayTeamId: string | null;
  homeScore: number | null;
  awayScore: number | null;
  margin: number | null;
  winnerTeamId: string | null;
  teams: ParsedTeamGameStats[];
  players: ParsedPlayerGameRow[];
  teamIds: string[];
  warnings: string[];
  /** Exact projection used by toLegacyBoxScoreResult() to preserve existing live parity. */
  legacy: LegacySummaryProjection;
}

const MISSING_TOKEN_RE = /^(?:|-|--|\u2013|\u2014|n\/a)$/i;
const STRICT_NON_NEG_INT_RE = /^\d+$/;
const STRICT_SIGNED_INT_RE = /^[+-]?\d+$/;
const STRICT_NON_NEG_DEC_RE = /^\d+(?:\.\d+)?$/;
const STRICT_MM_SS_RE = /^(\d+):([0-5]\d)$/;
const STRICT_MADE_ATT_RE = /^(\d+)-(\d+)$/;
const CUP_NOTE_RE = /in-season tournament|nba cup/i;

/**
 * Required vs optional player boxscore fields for valuesComplete:
 *   - Required (core prop & shooting stats):
 *     min, pts, reb, ast, stl, blk, fgm, fga, tpm, tpa, ftm, fta
 *   - Optional (supplemental / historically inconsistent stats):
 *     oreb, dreb, tov, pf, plusMinus
 */
export const REQUIRED_PLAYER_STAT_FIELDS = [
  'min',
  'pts',
  'reb',
  'ast',
  'stl',
  'blk',
  'fgm',
  'fga',
  'tpm',
  'tpa',
  'ftm',
  'fta',
] as const;

export const OPTIONAL_PLAYER_STAT_FIELDS = [
  'oreb',
  'dreb',
  'tov',
  'pf',
  'plusMinus',
] as const;

function normalizeRawToken(raw: unknown): string | null {
  if (raw === null || raw === undefined) return null;
  const trimmed = String(raw).trim();
  if (!trimmed || MISSING_TOKEN_RE.test(trimmed)) return null;
  return trimmed;
}

export function parseStrictNonNegInt(raw: unknown): number | null {
  const token = normalizeRawToken(raw);
  if (!token || !STRICT_NON_NEG_INT_RE.test(token)) return null;
  const n = Number(token);
  return Number.isSafeInteger(n) && n >= 0 ? n : null;
}

export function parseStrictSignedInt(raw: unknown): number | null {
  const token = normalizeRawToken(raw);
  if (!token || !STRICT_SIGNED_INT_RE.test(token)) return null;
  const n = Number(token);
  return Number.isSafeInteger(n) ? n : null;
}

export function parseStrictNonNegDecimal(raw: unknown): number | null {
  const token = normalizeRawToken(raw);
  if (!token || !STRICT_NON_NEG_DEC_RE.test(token)) return null;
  const n = Number(token);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

export function parseStrictMinutes(raw: unknown): { value: number | null; rawOverride: string | null } {
  if (raw === null || raw === undefined) return { value: null, rawOverride: null };
  const trimmed = String(raw).trim();
  if (!trimmed) return { value: null, rawOverride: null };
  if (MISSING_TOKEN_RE.test(trimmed)) return { value: null, rawOverride: trimmed };

  if (STRICT_NON_NEG_DEC_RE.test(trimmed)) {
    const n = Number(trimmed);
    if (!Number.isFinite(n) || n < 0) return { value: null, rawOverride: trimmed };
    return { value: n, rawOverride: n === 0 ? trimmed : null };
  }

  const mmss = trimmed.match(STRICT_MM_SS_RE);
  if (mmss) {
    const mins = Number(mmss[1]);
    const secs = Number(mmss[2]);
    const val = Math.round((mins + secs / 60) * 100) / 100;
    return { value: val, rawOverride: trimmed };
  }

  return { value: null, rawOverride: trimmed };
}

export function parseMadeAttempted(raw: unknown): { made: number | null; att: number | null } {
  const token = normalizeRawToken(raw);
  if (!token) return { made: null, att: null };
  const m = token.match(STRICT_MADE_ATT_RE);
  if (!m) return { made: null, att: null };
  const made = Number(m[1]);
  const att = Number(m[2]);
  if (!Number.isSafeInteger(made) || !Number.isSafeInteger(att) || made < 0 || att < 0) {
    return { made: null, att: null };
  }
  return { made, att };
}

function parseStrictPct(raw: unknown): number | null {
  const n = parseStrictNonNegDecimal(raw);
  if (n === null || n < 0 || n > 100) return null;
  return n;
}

function parseSeasonYear(raw: unknown): number | null {
  const n = parseStrictNonNegInt(raw);
  if (n === null || n < 2000 || n > 2100) return null;
  return n;
}

function parseSeasonType(raw: unknown): EspnSeasonType | null {
  const n = parseStrictNonNegInt(raw);
  if (n === 2 || n === 3 || n === 5) return n;
  return null;
}

function parseIsoDateUtc(raw: unknown): { iso: string | null; day: string | null } {
  if (typeof raw !== 'string') return { iso: null, day: null };
  const trimmed = raw.trim();
  if (!trimmed) return { iso: null, day: null };
  const ms = Date.parse(trimmed);
  if (!Number.isFinite(ms)) return { iso: null, day: null };
  return { iso: trimmed, day: new Date(ms).toISOString().slice(0, 10) };
}

function safeAt(arr: string[], idx: number): string | undefined {
  if (idx < 0 || idx >= arr.length) return undefined;
  return arr[idx];
}

function buildLegacyPlayerStat(
  x: string[],
  didNotPlay: boolean | undefined,
  minIdx: number,
  pfIdx: number,
  ix: (label: string) => number
): BoxPlayerStat {
  // Exact match to existing parsers in src/lib/espn.ts, worker/pushEngine.ts, and server.ts:
  //   dnp = !x.length || a.didNotPlay === true
  const dnp = !x.length || didNotPlay === true;
  return {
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
}

function parseTeamStatsEntry(
  rawTeam: NonNullable<NonNullable<RawEspnSummary['boxscore']>['teams']>[number] | undefined,
  teamId: string,
  oppTeamId: string,
  isHome: boolean,
  abbr: string,
  displayName: string,
  slug: string | null,
  pointsFor: number | null,
  pointsAgainst: number | null
): ParsedTeamGameStats {
  const byName = new Map<string, string | number | null | undefined>();
  for (const s of rawTeam?.statistics || []) {
    if (s?.name) byName.set(String(s.name), s.displayValue);
  }
  const get = (name: string) => byName.get(name);
  const fg = parseMadeAttempted(get('fieldGoalsMade-fieldGoalsAttempted'));
  const tp = parseMadeAttempted(get('threePointFieldGoalsMade-threePointFieldGoalsAttempted'));
  const ft = parseMadeAttempted(get('freeThrowsMade-freeThrowsAttempted'));

  return {
    teamId,
    oppTeamId,
    abbr,
    displayName,
    slug,
    isHome,
    pointsFor,
    pointsAgainst,
    fgm: fg.made,
    fga: fg.att,
    fgPct: parseStrictPct(get('fieldGoalPct')),
    tpm: tp.made,
    tpa: tp.att,
    tpPct: parseStrictPct(get('threePointFieldGoalPct')),
    ftm: ft.made,
    fta: ft.att,
    ftPct: parseStrictPct(get('freeThrowPct')),
    reb: parseStrictNonNegInt(get('totalRebounds')),
    oreb: parseStrictNonNegInt(get('offensiveRebounds')),
    dreb: parseStrictNonNegInt(get('defensiveRebounds')),
    ast: parseStrictNonNegInt(get('assists')),
    stl: parseStrictNonNegInt(get('steals')),
    blk: parseStrictNonNegInt(get('blocks')),
    playerTurnovers: parseStrictNonNegInt(get('turnovers')),
    teamTurnovers: parseStrictNonNegInt(get('teamTurnovers')),
    totalTurnovers: parseStrictNonNegInt(get('totalTurnovers')),
    fouls: parseStrictNonNegInt(get('fouls')),
    technicalFouls: parseStrictNonNegInt(get('technicalFouls')),
    totalTechnicalFouls: parseStrictNonNegInt(get('totalTechnicalFouls')),
    flagrantFouls: parseStrictNonNegInt(get('flagrantFouls')),
    turnoverPoints: parseStrictNonNegInt(get('turnoverPoints')),
    fastBreakPoints: parseStrictNonNegInt(get('fastBreakPoints')),
    pointsInPaint: parseStrictNonNegInt(get('pointsInPaint')),
    largestLead: parseStrictNonNegInt(get('largestLead')),
    hasTeamStats: (rawTeam?.statistics?.length || 0) > 0,
  };
}

export function parseEspnSummaryDetailed(
  raw: RawEspnSummary,
  fallbackEventId = ''
): ParsedEspnGameSummary {
  const warnings: string[] = [];
  const comp = raw?.header?.competitions?.[0];
  const statusType = comp?.status?.type || {};

  const eventId = String(comp?.id ?? raw?.header?.id ?? fallbackEventId ?? '').trim();
  const { iso: gameDateUtc, day: gameDayUs } = parseIsoDateUtc(comp?.date);
  const seasonYear = parseSeasonYear(raw?.header?.season?.year);
  const seasonType = parseSeasonType(raw?.header?.season?.type);
  const statusName = String(statusType.name || '').trim();
  const statusState = String(statusType.state || '').trim();
  const statusDetail = String(statusType.shortDetail || statusType.detail || '').trim();
  const completed = statusType.completed === true;

  const gameNoteRaw = typeof raw?.header?.gameNote === 'string' ? raw.header.gameNote.trim() : '';
  const gameNote = gameNoteRaw || null;
  const isCupFinal = seasonType === 2 && Boolean(gameNote && CUP_NOTE_RE.test(gameNote));

  const playoffSeries = (comp?.series || []).find((s) => s?.type === 'playoff');
  const seriesDescRaw =
    typeof playoffSeries?.description === 'string' ? playoffSeries.description.trim() : '';
  const seriesDesc = seriesDescRaw || null;

  // Competitors & scores
  const comps = comp?.competitors || [];
  const legacyScore = comps
    .map((c) => `${c.team?.abbreviation || ''} ${c.score || 0}`)
    .join(' - ');
  const legacyMargin =
    comps.length >= 2
      ? Math.abs(
          (parseFloat(String(comps[0]?.score || '0')) || 0) -
            (parseFloat(String(comps[1]?.score || '0')) || 0)
        )
      : undefined;
  const legacyDone = statusType.completed === true || statusType.state === 'post';

  const teamIds: string[] = [];
  const pushTeamId = (id: unknown) => {
    const s = id != null ? String(id).trim() : '';
    if (s && !teamIds.includes(s)) teamIds.push(s);
  };
  for (const c of comps) pushTeamId(c.team?.id ?? c.id);

  const homeComp = comps.find((c) => String(c.homeAway || '').toLowerCase() === 'home');
  const awayComp = comps.find((c) => String(c.homeAway || '').toLowerCase() === 'away');
  const homeTeamId = homeComp ? String(homeComp.team?.id ?? homeComp.id ?? '').trim() || null : null;
  const awayTeamId = awayComp ? String(awayComp.team?.id ?? awayComp.id ?? '').trim() || null : null;
  const homeScore = homeComp ? parseStrictNonNegInt(homeComp.score) : null;
  const awayScore = awayComp ? parseStrictNonNegInt(awayComp.score) : null;
  const margin =
    homeScore !== null && awayScore !== null ? Math.abs(homeScore - awayScore) : null;

  let winnerTeamId: string | null = null;
  if (homeComp?.winner === true && homeTeamId) winnerTeamId = homeTeamId;
  else if (awayComp?.winner === true && awayTeamId) winnerTeamId = awayTeamId;
  else if (homeScore !== null && awayScore !== null && homeTeamId && awayTeamId) {
    if (homeScore > awayScore) winnerTeamId = homeTeamId;
    else if (awayScore > homeScore) winnerTeamId = awayTeamId;
  }

  // Team boxscore stats mapped by ESPN statistics[].name
  const rawBoxTeamsById = new Map<
    string,
    NonNullable<NonNullable<RawEspnSummary['boxscore']>['teams']>[number]
  >();
  for (const bt of raw?.boxscore?.teams || []) {
    const id = bt?.team?.id != null ? String(bt.team.id).trim() : '';
    if (id) rawBoxTeamsById.set(id, bt);
  }

  const teams: ParsedTeamGameStats[] = [];
  if (homeTeamId && awayTeamId && homeTeamId !== awayTeamId) {
    const hRaw = rawBoxTeamsById.get(homeTeamId);
    const aRaw = rawBoxTeamsById.get(awayTeamId);
    teams.push(
      parseTeamStatsEntry(
        hRaw,
        homeTeamId,
        awayTeamId,
        true,
        String(homeComp?.team?.abbreviation || hRaw?.team?.abbreviation || '').trim(),
        String(homeComp?.team?.displayName || hRaw?.team?.displayName || '').trim(),
        hRaw?.team?.slug || homeComp?.team?.slug || null,
        homeScore,
        awayScore
      ),
      parseTeamStatsEntry(
        aRaw,
        awayTeamId,
        homeTeamId,
        false,
        String(awayComp?.team?.abbreviation || aRaw?.team?.abbreviation || '').trim(),
        String(awayComp?.team?.displayName || aRaw?.team?.displayName || '').trim(),
        aRaw?.team?.slug || awayComp?.team?.slug || null,
        awayScore,
        homeScore
      )
    );
  }

  // Player stats (NEVER consult raw.injuries or athlete.active for classification)
  const legacyM: Record<string, BoxPlayerStat> = {};
  const players: ParsedPlayerGameRow[] = [];
  const seenPlayerIds = new Set<string>();
  const seenBoxPlayerTeamIds = new Set<string>();
  let playedCount = 0;
  let dnpCount = 0;
  let unknownCount = 0;
  let incompleteStatRows = 0;
  let incompleteValueRows = 0;
  let rowsWithMissingOptional = 0;
  let missingPlayerStatGroups = 0;
  let emptyAthleteLists = 0;
  let duplicatePlayerIds = 0;
  let missingPlayerIds = 0;

  for (const tm of raw?.boxscore?.players || []) {
    const teamId = tm?.team?.id != null ? String(tm.team.id).trim() : '';
    pushTeamId(teamId);
    if (teamId) seenBoxPlayerTeamIds.add(teamId);
    const st = tm?.statistics?.[0];
    if (!st) {
      missingPlayerStatGroups++;
      warnings.push(`team_${teamId || 'unknown'}_missing_player_stats_group`);
      continue;
    }

    const athletes = Array.isArray(st.athletes) ? st.athletes : [];
    if (athletes.length === 0) {
      emptyAthleteLists++;
      warnings.push(`team_${teamId || 'unknown'}_empty_athlete_list`);
      continue;
    }

    const labels = Array.isArray(st.labels) ? st.labels : [];
    const ix = (k: string) => labels.indexOf(k);
    const minIdx = ix('MIN');
    const ptsIdx = ix('PTS');
    const fgIdx = ix('FG');
    const tpIdx = ix('3PT');
    const ftIdx = ix('FT');
    const rebIdx = ix('REB');
    const astIdx = ix('AST');
    const toIdx = ix('TO');
    const stlIdx = ix('STL');
    const blkIdx = ix('BLK');
    const orebIdx = ix('OREB');
    const drebIdx = ix('DREB');
    const pfIdx = ix('PF') >= 0 ? ix('PF') : ix('FOULS');
    const pmIdx = ix('+/-');

    if (labels.length > 0 && (minIdx < 0 || ptsIdx < 0 || rebIdx < 0 || astIdx < 0)) {
      warnings.push(`team_${teamId || 'unknown'}_missing_core_labels`);
    }

    const oppTeamId =
      teamId && homeTeamId && awayTeamId
        ? teamId === homeTeamId
          ? awayTeamId
          : teamId === awayTeamId
            ? homeTeamId
            : ''
        : '';
    const isHome = Boolean(teamId && homeTeamId && teamId === homeTeamId);

    for (let athleteIdx = 0; athleteIdx < athletes.length; athleteIdx++) {
      const a = athletes[athleteIdx];
      const x = Array.isArray(a.stats) ? a.stats : [];
      const rawAthleteId = a?.athlete?.id;
      const playerId = rawAthleteId != null ? String(rawAthleteId).trim() : '';
      if (!playerId) {
        if (rawAthleteId) {
          // Exact legacy parity: existing live parsers check `if (!a.athlete?.id) return;`
          legacyM[String(rawAthleteId)] = buildLegacyPlayerStat(x, a.didNotPlay, minIdx, pfIdx, ix);
        }
        missingPlayerIds++;
        warnings.push(`team_${teamId || 'unknown'}_missing_player_id_at_${athleteIdx}`);
        continue;
      }

      if (seenPlayerIds.has(playerId)) {
        duplicatePlayerIds++;
        warnings.push(`duplicate_player_id_${playerId}`);
      } else {
        seenPlayerIds.add(playerId);
      }

      // Always compute legacy projection identically to existing live parsers
      legacyM[playerId] = buildLegacyPlayerStat(x, a.didNotPlay, minIdx, pfIdx, ix);

      const fullName = String(a?.athlete?.displayName || a?.athlete?.shortName || '').trim();
      const posRaw = String(a?.athlete?.position?.abbreviation || '').trim();
      const position = posRaw || null;
      const didNotPlay = typeof a.didNotPlay === 'boolean' ? a.didNotPlay : null;
      const starter = typeof a.starter === 'boolean' ? a.starter : null;
      const ejected = typeof a.ejected === 'boolean' ? a.ejected : null;
      const espnActiveFlag = typeof a.active === 'boolean' ? a.active : null;
      const trimmedReason = typeof a.reason === 'string' && a.reason.trim() ? a.reason.trim() : null;

      // Classify strictly per approved rules
      if (didNotPlay === true && x.length === 0) {
        dnpCount++;
        players.push({
          playerId,
          fullName,
          position,
          teamId,
          oppTeamId,
          isHome,
          playerStatus: 'dnp',
          didNotPlay: true,
          starter,
          ejected,
          espnActiveFlag,
          rawReason: trimmedReason,
          minRaw: null,
          structureComplete: false,
          valuesComplete: false,
          missingRequiredFields: [],
          missingOptionalFields: [],
          statsComplete: false,
          min: null,
          pts: null,
          fgm: null,
          fga: null,
          tpm: null,
          tpa: null,
          ftm: null,
          fta: null,
          reb: null,
          oreb: null,
          dreb: null,
          ast: null,
          tov: null,
          stl: null,
          blk: null,
          pf: null,
          plusMinus: null,
        });
        continue;
      }

      const structureComplete = labels.length > 0 && x.length === labels.length;
      if (!structureComplete) {
        incompleteStatRows++;
        warnings.push(`player_${playerId}_stats_length_${x.length}_expected_${labels.length}`);
      }

      const minParsed = parseStrictMinutes(safeAt(x, minIdx));
      const fg = parseMadeAttempted(safeAt(x, fgIdx));
      const tp = parseMadeAttempted(safeAt(x, tpIdx));
      const ft = parseMadeAttempted(safeAt(x, ftIdx));

      const pts = structureComplete ? parseStrictNonNegInt(safeAt(x, ptsIdx)) : null;
      const reb = structureComplete ? parseStrictNonNegInt(safeAt(x, rebIdx)) : null;
      const oreb = structureComplete ? parseStrictNonNegInt(safeAt(x, orebIdx)) : null;
      const dreb = structureComplete ? parseStrictNonNegInt(safeAt(x, drebIdx)) : null;
      const ast = structureComplete ? parseStrictNonNegInt(safeAt(x, astIdx)) : null;
      const tov = structureComplete ? parseStrictNonNegInt(safeAt(x, toIdx)) : null;
      const stl = structureComplete ? parseStrictNonNegInt(safeAt(x, stlIdx)) : null;
      const blk = structureComplete ? parseStrictNonNegInt(safeAt(x, blkIdx)) : null;
      const pf = structureComplete ? parseStrictNonNegInt(safeAt(x, pfIdx)) : null;
      const plusMinus = structureComplete ? parseStrictSignedInt(safeAt(x, pmIdx)) : null;
      const fgm = structureComplete ? fg.made : null;
      const fga = structureComplete ? fg.att : null;
      const tpm = structureComplete ? tp.made : null;
      const tpa = structureComplete ? tp.att : null;
      const ftm = structureComplete ? ft.made : null;
      const fta = structureComplete ? ft.att : null;

      const missingRequiredFields: string[] = [];
      const missingOptionalFields: string[] = [];
      if (structureComplete) {
        if (minParsed.value === null) missingRequiredFields.push('min');
        if (pts === null) missingRequiredFields.push('pts');
        if (reb === null) missingRequiredFields.push('reb');
        if (ast === null) missingRequiredFields.push('ast');
        if (stl === null) missingRequiredFields.push('stl');
        if (blk === null) missingRequiredFields.push('blk');
        if (fgm === null) missingRequiredFields.push('fgm');
        if (fga === null) missingRequiredFields.push('fga');
        if (tpm === null) missingRequiredFields.push('tpm');
        if (tpa === null) missingRequiredFields.push('tpa');
        if (ftm === null) missingRequiredFields.push('ftm');
        if (fta === null) missingRequiredFields.push('fta');

        if (oreb === null) missingOptionalFields.push('oreb');
        if (dreb === null) missingOptionalFields.push('dreb');
        if (tov === null) missingOptionalFields.push('tov');
        if (pf === null) missingOptionalFields.push('pf');
        if (plusMinus === null) missingOptionalFields.push('plusMinus');
      }

      const valuesComplete = structureComplete && missingRequiredFields.length === 0;
      if (structureComplete && !valuesComplete) {
        incompleteValueRows++;
        warnings.push(`player_${playerId}_missing_or_invalid_required_${missingRequiredFields.join(',')}`);
      }
      if (missingOptionalFields.length > 0) {
        rowsWithMissingOptional++;
        warnings.push(`player_${playerId}_missing_optional_${missingOptionalFields.join(',')}`);
      }

      const isPlayed =
        didNotPlay === false &&
        structureComplete &&
        minParsed.value !== null &&
        minParsed.value > 0;

      if (isPlayed) {
        playedCount++;
        players.push({
          playerId,
          fullName,
          position,
          teamId,
          oppTeamId,
          isHome,
          playerStatus: 'played',
          didNotPlay: false,
          starter,
          ejected,
          espnActiveFlag,
          // Discard misleading "COACH'S DECISION" on players who actually played
          rawReason: null,
          minRaw: minParsed.rawOverride,
          structureComplete: true,
          valuesComplete,
          missingRequiredFields,
          missingOptionalFields,
          statsComplete: true,
          min: minParsed.value,
          pts,
          fgm,
          fga,
          tpm,
          tpa,
          ftm,
          fta,
          reb,
          oreb,
          dreb,
          ast,
          tov,
          stl,
          blk,
          pf,
          plusMinus,
        });
      } else {
        unknownCount++;
        if (didNotPlay === true && x.length > 0) {
          warnings.push(`player_${playerId}_dnp_true_with_nonempty_stats`);
        } else if (didNotPlay === false && x.length === 0) {
          warnings.push(`player_${playerId}_dnp_false_with_empty_stats`);
        } else if (didNotPlay === null) {
          warnings.push(`player_${playerId}_missing_did_not_play`);
        } else if (didNotPlay === false && (minParsed.value === null || minParsed.value === 0)) {
          warnings.push(`player_${playerId}_nonpositive_or_missing_min_${minParsed.rawOverride || 'null'}`);
        }
        players.push({
          playerId,
          fullName,
          position,
          teamId,
          oppTeamId,
          isHome,
          playerStatus: 'unknown',
          didNotPlay,
          starter,
          ejected,
          espnActiveFlag,
          rawReason: trimmedReason,
          minRaw: minParsed.rawOverride,
          structureComplete,
          valuesComplete,
          missingRequiredFields,
          missingOptionalFields,
          statsComplete: structureComplete,
          min: minParsed.value,
          pts,
          fgm,
          fga,
          tpm,
          tpa,
          ftm,
          fta,
          reb,
          oreb,
          dreb,
          ast,
          tov,
          stl,
          blk,
          pf,
          plusMinus,
        });
      }
    }
  }

  // Flag any game team absent from boxscore.players[]
  for (const tid of [homeTeamId, awayTeamId]) {
    if (tid && !seenBoxPlayerTeamIds.has(tid)) {
      missingPlayerStatGroups++;
      warnings.push(`team_${tid}_missing_from_boxscore_players`);
    }
  }

  // Game finality is strictly decoupled from player-count and stat completeness.
  const isHistoricalFinal =
    completed === true &&
    statusName === 'STATUS_FINAL' &&
    gameDateUtc !== null &&
    seasonYear !== null &&
    seasonType !== null &&
    teams.length === 2 &&
    teams[0].teamId !== teams[1].teamId &&
    homeScore !== null &&
    awayScore !== null;

  const hasTeamsWithStats = teams.length === 2 && teams.every((t) => t.hasTeamStats);
  const hasSufficientPlayers = players.length >= 10 && playedCount >= 6;
  if (players.length < 10) warnings.push(`low_player_count_${players.length}`);
  if (playedCount < 6) warnings.push(`low_played_count_${playedCount}`);
  if (!hasTeamsWithStats) warnings.push('missing_team_stats');

  const isComplete =
    hasSufficientPlayers &&
    unknownCount === 0 &&
    incompleteStatRows === 0 &&
    incompleteValueRows === 0 &&
    missingPlayerStatGroups === 0 &&
    emptyAthleteLists === 0 &&
    duplicatePlayerIds === 0 &&
    missingPlayerIds === 0 &&
    hasTeamsWithStats;
  const needsReview = isHistoricalFinal && !isComplete;

  return {
    eventId,
    gameDateUtc,
    gameDayUs,
    seasonYear,
    seasonType,
    isCupFinal,
    statusName,
    statusState,
    statusDetail,
    completed,
    isHistoricalFinal,
    completeness: {
      totalPlayers: players.length,
      playedCount,
      dnpCount,
      unknownCount,
      incompleteStatRows,
      incompleteValueRows,
      rowsWithMissingOptional,
      missingPlayerStatGroups,
      emptyAthleteLists,
      duplicatePlayerIds,
      missingPlayerIds,
      hasTeamsWithStats,
      hasSufficientPlayers,
      isComplete,
      needsReview,
    },
    gameNote,
    seriesDesc,
    homeTeamId,
    awayTeamId,
    homeScore,
    awayScore,
    margin,
    winnerTeamId,
    teams,
    players,
    teamIds,
    warnings,
    legacy: {
      done: legacyDone,
      state: statusState,
      detail: statusDetail,
      score: legacyScore,
      margin: legacyMargin,
      m: legacyM,
    },
  };
}

/**
 * Exact compatibility projection matching the existing live parsers in:
 *   - src/lib/espn.ts (fetchBoxscoreDirect)
 *   - worker/pushEngine.ts (parseEspnSummary)
 *   - server.ts (getBoxscoreServer)
 *
 * Intentionally does NOT apply the stricter historical player classification
 * or historical finality gate.
 */
export function toLegacyBoxScoreResult(parsed: ParsedEspnGameSummary): BoxScoreResult {
  const m: Record<string, BoxPlayerStat> = {};
  for (const [pid, stat] of Object.entries(parsed.legacy.m)) {
    m[pid] = { ...stat };
  }
  return {
    done: parsed.legacy.done,
    m,
    state: parsed.legacy.state,
    detail: parsed.legacy.detail,
    score: parsed.legacy.score,
    margin: parsed.legacy.margin,
  };
}
