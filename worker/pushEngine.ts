import { addDays, auDay, betDay, fmtAuDateTime, weekStart } from '../src/lib/dates';
import { buildLegMissReview } from '../src/lib/missReview';
import type { BoxPlayerStat, BoxScoreResult, SavedBet, SavedLeg } from '../src/types';
import { decryptUserSecret, encryptUserSecret } from './crypto';
import {
  flushCronCycleMutations,
  loadRoundRobinCronBatch,
  type UserCycleMutation,
} from './d1';
import {
  type BetSettlementCommitItem,
  commitBetSettlementsWithIdToken,
  deleteUserSubscriptionWithIdToken,
  exchangeFirebaseRefreshToken,
  FirebaseTokenExchangeError,
  FirestoreHttpError,
  getExpectedFirebaseDatabaseId,
  getExpectedFirebaseProjectId,
  getFirebaseWebApiKey,
  getUserProfileWithIdToken,
  queryUserPendingBetsWithIdToken,
  queryUserRecentBetsForWeeklyReviewWithIdToken,
  queryUserSubscriptionsWithIdToken,
} from './firestore';
import type {
  PushMessagePayload,
  PushSubscriptionDoc,
  WorkerEnv,
  WorkerNotificationStateDoc,
  WorkerPendingBet,
  WorkerSubrequestBudget,
  WorkerUserNotificationPrefs,
} from './types';
import { isAllowedWebPushEndpoint, sendWebPushNotification } from './webpush';

const ESPN_BASE = 'https://site.api.espn.com/apis/site/v2/sports/basketball/nba';
const LOCK_TTL_MS = 90_000;
const DEDUPE_RETENTION_MS = 14 * 86_400_000;
const TOKEN_REFRESH_BUFFER_MS = 5 * 60_000;
const SUBREQUEST_HARD_CAP = 44; // Cloudflare Free limit is 50; reserve margin for final D1 batch
const MAX_USERS_PER_TICK = 6;
const USER_FETCH_BATCH_LIMIT = 25;

let memoryCronRunning = false;

export function recalculateBetOddsWorker(legs: SavedLeg[], fallbackOdds: number): number {
  const liveLegs = legs.filter((l) => l.res !== 'void');
  if (!liveLegs.length) return 1.0;
  if (liveLegs.length === legs.length) return fallbackOdds;
  const activeProduct = liveLegs.reduce(
    (acc, l) => acc * (Number(l.odds) > 1 ? Number(l.odds) : 1),
    1
  );
  return Math.max(1.01, parseFloat(activeProduct.toFixed(2)));
}

export function classifyUnavailableStatus(rawStatus?: string): '' | 'out' | 'doubtful' {
  const st = String(rawStatus || '').trim();
  if (!st) return '';
  if (/\b(out|susp|suspended|inactive|dnp|injured reserve)\b/i.test(st) || /out|susp/i.test(st)) {
    return 'out';
  }
  if (/doubtful/i.test(st)) {
    return 'doubtful';
  }
  return '';
}

interface RawInjuryEntry {
  athlete?: {
    id?: string | number;
    uid?: string;
    links?: Array<{ href?: string }>;
    headshot?: { href?: string };
  };
  status?: string;
  type?: { description?: string };
  details?: { fantasyStatus?: { description?: string; displayDescription?: string } };
}

function extractAthleteId(athlete?: RawInjuryEntry['athlete']): string {
  if (!athlete) return '';
  if (athlete.id != null && String(athlete.id).trim()) return String(athlete.id).trim();
  if (athlete.uid) {
    const m = String(athlete.uid).match(/~a:(\d+)/);
    if (m) return m[1];
  }
  for (const link of athlete.links || []) {
    const href = link?.href || '';
    const m = href.match(/\/id\/(\d+)/) || href.match(/~a:(\d+)/);
    if (m) return m[1];
  }
  if (athlete.headshot?.href) {
    const m = athlete.headshot.href.match(/\/(\d+)\.png/);
    if (m) return m[1];
  }
  return '';
}

function extractInjuryStatus(entry: RawInjuryEntry): string {
  return (
    entry.status ||
    entry.details?.fantasyStatus?.displayDescription ||
    entry.type?.description ||
    ''
  ).trim();
}

interface RawSummary {
  header?: {
    competitions?: Array<{
      status?: { type?: { completed?: boolean; state?: string; shortDetail?: string; detail?: string } };
      competitors?: Array<{ team?: { id?: string | number; abbreviation?: string }; score?: string }>;
    }>;
  };
  injuries?: Array<{ injuries?: RawInjuryEntry[] }>;
  boxscore?: {
    players?: Array<{
      team?: { id?: string | number };
      statistics?: Array<{
        labels?: string[];
        athletes?: Array<{
          athlete?: { id?: string | number };
          stats?: string[];
          didNotPlay?: boolean;
        }>;
      }>;
    }>;
  };
}

export interface EventSnapshotData {
  boxscore: BoxScoreResult;
  eventInjuries: Map<string, string>;
  teamIds: string[];
}

export function parseEspnSummary(j: RawSummary): EventSnapshotData {
  const comp = j.header?.competitions?.[0];
  const t = comp?.status?.type || {};
  const done = t.completed === true || t.state === 'post';
  const comps = comp?.competitors || [];
  const score = comps.map((c) => `${c.team?.abbreviation || ''} ${c.score || 0}`).join(' - ');
  const margin =
    comps.length >= 2
      ? Math.abs((parseFloat(String(comps[0]?.score || '0')) || 0) - (parseFloat(String(comps[1]?.score || '0')) || 0))
      : undefined;

  const teamIds = comps
    .map((c) => (c.team?.id != null ? String(c.team.id) : ''))
    .filter(Boolean);

  const m: Record<string, BoxPlayerStat> = {};
  (j.boxscore?.players || []).forEach((tm) => {
    const tid = tm.team?.id != null ? String(tm.team.id) : '';
    if (tid && !teamIds.includes(tid)) teamIds.push(tid);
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

  const eventInjuries = new Map<string, string>();
  (j.injuries || []).forEach((tm) => {
    (tm.injuries || []).forEach((entry) => {
      const pid = extractAthleteId(entry.athlete);
      const status = extractInjuryStatus(entry);
      if (pid && status) eventInjuries.set(pid, status);
    });
  });

  return {
    boxscore: {
      done,
      m,
      state: t.state || '',
      detail: t.shortDetail || t.detail || '',
      score,
      margin,
    },
    eventInjuries,
    teamIds,
  };
}

async function fetchJsonWithTimeout<T>(url: string, timeoutMs = 10_000): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { signal: controller.signal });
    if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
    return (await res.json()) as T;
  } finally {
    clearTimeout(timer);
  }
}

async function fetchLeagueInjuries(): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  try {
    const raw = await fetchJsonWithTimeout<{ injuries?: Array<{ injuries?: RawInjuryEntry[] }> }>(
      `${ESPN_BASE}/injuries`
    );
    (raw.injuries || []).forEach((tm) => {
      (tm.injuries || []).forEach((entry) => {
        const pid = extractAthleteId(entry.athlete);
        const st = extractInjuryStatus(entry);
        if (pid && st) out.set(pid, st);
      });
    });
  } catch {
    // Non-fatal; event summaries and team rosters still provide coverage
  }
  return out;
}

async function fetchTeamRosterInjuries(teamId: string): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  try {
    const raw = await fetchJsonWithTimeout<{
      athletes?: Array<{ id?: string | number; injuries?: Array<{ status?: string }> }>;
    }>(`${ESPN_BASE}/teams/${encodeURIComponent(teamId)}/roster`);
    (raw.athletes || []).forEach((a) => {
      if (a.id == null) return;
      const st = a.injuries?.find((x) => x?.status)?.status;
      if (st) out.set(String(a.id), String(st).trim());
    });
  } catch {
    // Ignore non-fatal roster fetch error
  }
  return out;
}

export type SettledBetStatus = 'won' | 'lost' | 'void';

export interface EvaluatedBetResult {
  settledBet?: SavedBet & { status: SettledBetStatus };
  settledHasVoid?: boolean;
  notifications: Array<{ payload: PushMessagePayload; ttlSeconds: number }>;
  stateChanged: boolean;
}

export function evaluatePendingBet(params: {
  bet: SavedBet;
  prefs: WorkerUserNotificationPrefs;
  eventDataByEid: Map<string, EventSnapshotData>;
  leagueInjuries: Map<string, string>;
  rosterInjuries: Map<string, string>;
  state: WorkerNotificationStateDoc;
  nowMs: number;
}): EvaluatedBetResult {
  const { bet, prefs, eventDataByEid, leagueInjuries, rosterInjuries, state, nowMs } = params;
  const notifications: Array<{ payload: PushMessagePayload; ttlSeconds: number }> = [];
  let stateChanged = false;

  const workingBet: SavedBet = {
    ...bet,
    legs: bet.legs.map((l) => ({ ...l })),
  };

  // 1. Check live target reached & pre-game/live player availability per leg
  let activeLegsCount = 0;
  let startedLegsCount = 0;
  let hitLegsCount = 0;

  workingBet.legs.forEach((leg, idx) => {
    if (leg.res === 'void') return;
    activeLegsCount++;
    const legEid = leg.eid || workingBet.eid || '';
    const legGame = leg.game || workingBet.game;
    const legStart = leg.start || workingBet.start;
    const snap = legEid ? eventDataByEid.get(legEid) : undefined;
    const bx = snap?.boxscore;
    const playerStat = bx?.m[leg.pid];

    // Availability status: event summary injuries -> league injuries -> roster injuries -> live DNP
    const rawInjury =
      (legEid ? snap?.eventInjuries.get(leg.pid) : undefined) ||
      leagueInjuries.get(leg.pid) ||
      rosterInjuries.get(leg.pid) ||
      (bx && bx.state !== 'pre' && playerStat?.dnp ? 'Out (DNP)' : '');

    const bucket = classifyUnavailableStatus(rawInjury);
    const statusKey = `${workingBet.id}|${leg.pid}`;
    const prevBucket = state.playerStatuses[statusKey];
    const unavailDedupeKey = bucket ? `unavail|${workingBet.id}|${leg.pid}|${bucket}` : '';

    if (bucket) {
      if (prevBucket !== bucket) {
        state.playerStatuses[statusKey] = bucket;
        stateChanged = true;
      }
      if (unavailDedupeKey && !state.sentKeys[unavailDedupeKey]) {
        state.sentKeys[unavailDedupeKey] = nowMs;
        stateChanged = true;
        if (prefs.notifyPlayerUnavailable) {
          const tipAu = legStart ? fmtAuDateTime(legStart) : '';
          notifications.push({
            ttlSeconds: 3600,
            payload: {
              title: 'Player unavailable ⚠️',
              body: `${leg.name} is ${rawInjury} (${legGame}${tipAu ? ` · ${tipAu}` : ''}).`,
              icon: '/pwa-192x192.png',
              badge: '/pwa-192x192.png',
              tag: `unavail-${workingBet.id}-${leg.pid}`,
              url: `/?tab=bets&betId=${workingBet.id}&pid=${encodeURIComponent(leg.pid)}&type=unavailable`,
              betId: workingBet.id,
              pid: leg.pid,
              eid: legEid || undefined,
              type: 'unavailable',
              renotify: true,
            },
          });
        }
      }
    } else if (prevBucket) {
      // Player returned to available; clear bucket & out dedupe so a future re-scratch is caught
      state.playerStatuses[statusKey] = '';
      delete state.sentKeys[`unavail|${workingBet.id}|${leg.pid}|out`];
      delete state.sentKeys[`unavail|${workingBet.id}|${leg.pid}|doubtful`];
      stateChanged = true;
    } else if (prevBucket === undefined) {
      state.playerStatuses[statusKey] = '';
      stateChanged = true;
    }

    // Live / completed player target reached
    if (bx && bx.state !== 'pre') {
      startedLegsCount++;
      if (playerStat && !playerStat.dnp) {
        const currentVal = playerStat[leg.stat];
        if (currentVal >= leg.line) {
          hitLegsCount++;
          const targetDedupeKey = `target|${workingBet.id}|${idx}|${leg.pid}|${leg.stat}|${leg.line}`;
          if (!state.sentKeys[targetDedupeKey]) {
            state.sentKeys[targetDedupeKey] = nowMs;
            stateChanged = true;
            if (prefs.notifyTargetReached) {
              notifications.push({
                ttlSeconds: 3600,
                payload: {
                  title: 'Target reached ✅',
                  body: `${leg.name} reached ${leg.line}+ ${leg.stat} (now ${currentVal}) in ${legGame}.`,
                  icon: '/pwa-192x192.png',
                  badge: '/pwa-192x192.png',
                  tag: `target-${workingBet.id}-${idx}-${leg.pid}`,
                  url: `/?tab=bets&betId=${workingBet.id}&pid=${encodeURIComponent(leg.pid)}&type=target`,
                  betId: workingBet.id,
                  pid: leg.pid,
                  eid: legEid || undefined,
                  type: 'target',
                },
              });
            }
          }
        }
      }
    }
  });

  // 2. Check if all legs have hit while still awaiting final buzzer, or settle when all games are final
  const legEids = workingBet.legs.map((l) => l.eid || workingBet.eid || '');
  const hasAllEids = !legEids.some((id) => !id);
  const uniqueEids = hasAllEids ? Array.from(new Set(legEids)) : [];
  const allDone = hasAllEids && !uniqueEids.some((eid) => !eventDataByEid.get(eid)?.boxscore.done);

  if (!allDone && startedLegsCount > 0 && activeLegsCount > 0 && hitLegsCount === activeLegsCount) {
    const allHitDedupeKey = `allhit|${workingBet.id}`;
    if (!state.sentKeys[allHitDedupeKey]) {
      state.sentKeys[allHitDedupeKey] = nowMs;
      stateChanged = true;
      if (prefs.notifyAllLegsHit) {
        notifications.push({
          ttlSeconds: 3600,
          payload: {
            title: 'Every leg has hit 🎉',
            body: `${workingBet.game} is looking good. Waiting for the final buzzer.`,
            icon: '/pwa-192x192.png',
            badge: '/pwa-192x192.png',
            tag: `allhit-${workingBet.id}`,
            url: `/?tab=bets&betId=${workingBet.id}&type=all_hit`,
            betId: workingBet.id,
            eid: workingBet.eid,
            type: 'all_hit',
            renotify: true,
          },
        });
      }
    }
  }

  if (!allDone) {
    return { notifications, stateChanged };
  }

  workingBet.legs.forEach((l) => {
    const legEid = l.eid || workingBet.eid || '';
    const bx = eventDataByEid.get(legEid)?.boxscore;
    const a = bx?.m[l.pid];
    if (!a || a.dnp) {
      l.res = 'void';
      l.act = null;
    } else {
      l.act = a[l.stat];
      const hit = a[l.stat] >= l.line;
      l.res = hit;
      if (!hit) {
        const rev = buildLegMissReview(a[l.stat], l.line, a, bx, l.avgMin);
        l.missReason = rev.missReason;
        l.actMin = rev.actMin;
        if (rev.avgMin !== undefined) l.avgMin = rev.avgMin;
        if (rev.fouls !== undefined) l.fouls = rev.fouls;
        if (rev.gameMargin !== undefined) l.gameMargin = rev.gameMargin;
      }
    }
  });

  const liveLegs = workingBet.legs.filter((l) => l.res !== 'void');
  const hasVoid = liveLegs.length < workingBet.legs.length;

  let settledStatus: SettledBetStatus;
  if (!liveLegs.length) {
    settledStatus = 'void';
    workingBet.odds = 1.0;
  } else if (liveLegs.some((l) => l.res === false)) {
    settledStatus = 'lost';
  } else {
    settledStatus = 'won';
    if (hasVoid) {
      workingBet.odds = recalculateBetOddsWorker(workingBet.legs, workingBet.odds);
    }
  }
  const settledBet: SavedBet & { status: SettledBetStatus } = {
    ...workingBet,
    status: settledStatus,
    upd: nowMs,
  };

  if (settledBet.status === 'won') {
    const wonDedupeKey = `won|${settledBet.id}`;
    if (!state.sentKeys[wonDedupeKey]) {
      state.sentKeys[wonDedupeKey] = nowMs;
      stateChanged = true;
      if (prefs.notifyBetWon) {
        const voidedNames = settledBet.legs.filter((l) => l.res === 'void').map((l) => l.name);
        const body = hasVoid
          ? `${settledBet.game}: ${voidedNames.join(', ')} voided. Won at adjusted $${Number(settledBet.odds).toFixed(2)}.`
          : `${settledBet.game}: every leg hit ($${Number(settledBet.odds).toFixed(2)}).`;
        notifications.push({
          ttlSeconds: 86400,
          payload: {
            title: hasVoid ? 'Bet won (Void adjusted) 💰' : 'Bet won 💰',
            body,
            icon: '/pwa-192x192.png',
            badge: '/pwa-192x192.png',
            tag: `won-${settledBet.id}`,
            url: `/?tab=bets&betId=${settledBet.id}&type=won`,
            betId: settledBet.id,
            eid: settledBet.eid,
            type: 'won',
            renotify: true,
          },
        });
      }
    }
  } else if (settledBet.status === 'lost') {
    const lostDedupeKey = `lost|${settledBet.id}`;
    if (!state.sentKeys[lostDedupeKey]) {
      state.sentKeys[lostDedupeKey] = nowMs;
      stateChanged = true;
      if (prefs.notifyBetLost) {
        const miss = settledBet.legs
          .filter((l) => l.res === false)
          .map((l) => `${l.name} ${l.stat} ${l.line}+ (got ${l.act})`);
        const body = `${settledBet.game}${miss.length ? `: ${miss.join(', ')}` : ': missed target'}`;
        notifications.push({
          ttlSeconds: 86400,
          payload: {
            title: 'Bet lost ❌',
            body,
            icon: '/pwa-192x192.png',
            badge: '/pwa-192x192.png',
            tag: `lost-${settledBet.id}`,
            url: `/?tab=bets&betId=${settledBet.id}&type=lost`,
            betId: settledBet.id,
            eid: settledBet.eid,
            type: 'lost',
            renotify: true,
          },
        });
      }
    }
  } else if (settledBet.status === 'void') {
    const voidDedupeKey = `void|${settledBet.id}`;
    if (!state.sentKeys[voidDedupeKey]) {
      state.sentKeys[voidDedupeKey] = nowMs;
      stateChanged = true;
      if (prefs.notifyBetVoid) {
        const voidedNames = settledBet.legs.filter((l) => l.res === 'void').map((l) => l.name);
        const body = `${settledBet.game}: ${voidedNames.length ? voidedNames.join(', ') : 'Player'} did not play. Stake refunded.`;
        notifications.push({
          ttlSeconds: 86400,
          payload: {
            title: 'Bet voided (Refund) ⚪',
            body,
            icon: '/pwa-192x192.png',
            badge: '/pwa-192x192.png',
            tag: `void-${settledBet.id}`,
            url: `/?tab=bets&betId=${settledBet.id}&type=void`,
            betId: settledBet.id,
            eid: settledBet.eid,
            type: 'void',
            renotify: true,
          },
        });
      }
    }
  }

  return {
    settledBet,
    settledHasVoid: hasVoid,
    notifications,
    stateChanged,
  };
}

function pruneNotificationState(
  state: WorkerNotificationStateDoc,
  activePendingBetIds: Set<number>,
  nowMs: number
): boolean {
  let pruned = false;
  for (const [k, ts] of Object.entries(state.sentKeys)) {
    if (typeof ts !== 'number' || nowMs - ts > DEDUPE_RETENTION_MS) {
      delete state.sentKeys[k];
      pruned = true;
    }
  }
  for (const k of Object.keys(state.playerStatuses)) {
    const betIdStr = k.split('|')[0];
    const betIdNum = Number(betIdStr);
    if (!activePendingBetIds.has(betIdNum)) {
      delete state.playerStatuses[k];
      pruned = true;
    }
  }
  return pruned;
}

export function getVapidConfig(env: WorkerEnv): { publicKey: string; privateKey: string; subject: string } | null {
  const publicKey = (env.VAPID_PUBLIC_KEY || '').trim();
  const privateKey = (env.VAPID_PRIVATE_KEY || '').trim();
  const subject = (env.VAPID_SUBJECT || 'mailto:alerts@legpicker.app').trim();
  if (!publicKey || !privateKey) return null;
  return { publicKey, privateKey, subject };
}

export function getBackgroundCronReadiness(env: WorkerEnv): {
  vapidConfigured: boolean;
  cronConfigured: boolean;
} {
  const vapidConfigured = Boolean(getVapidConfig(env));
  const cronConfigured = Boolean(
    vapidConfigured &&
      env.DB &&
      (env.TOKEN_ENCRYPTION_KEY || '').trim() &&
      getFirebaseWebApiKey(env)
  );
  return { vapidConfigured, cronConfigured };
}

export async function dispatchUserNotificationsWithIdToken(params: {
  projectId: string;
  databaseId: string;
  uid: string;
  idToken: string;
  subs: PushSubscriptionDoc[];
  notifications: Array<{ payload: PushMessagePayload; ttlSeconds: number }>;
  vapid: { publicKey: string; privateKey: string; subject: string } | null;
  remainingSubrequests: () => number;
  consumeSubrequest: (count?: number) => void;
}): Promise<{ sent: number; failed: number; removed: number; deferredNotifications: number }> {
  const {
    projectId,
    databaseId,
    uid,
    idToken,
    subs,
    notifications,
    vapid,
    remainingSubrequests,
    consumeSubrequest,
  } = params;

  if (!vapid || !subs.length || !notifications.length) {
    return { sent: 0, failed: 0, removed: 0, deferredNotifications: 0 };
  }

  let sent = 0;
  let failed = 0;
  let deferredNotifications = 0;
  const expiredSubIds = new Set<string>();

  for (const item of notifications) {
    const activeSubs = subs.filter((s) => !expiredSubIds.has(s.subId));
    if (!activeSubs.length) break;
    if (remainingSubrequests() < activeSubs.length) {
      deferredNotifications++;
      continue;
    }

    consumeSubrequest(activeSubs.length);
    await Promise.all(
      activeSubs.map(async (sub) => {
        const result = await sendWebPushNotification(sub, item.payload, vapid, item.ttlSeconds);
        if (result.ok) {
          sent++;
        } else {
          failed++;
          if (result.expired && /^[a-zA-Z0-9_\-]{1,64}$/.test(sub.subId)) {
            expiredSubIds.add(sub.subId);
          }
        }
      })
    );
  }

  for (const subId of expiredSubIds) {
    if (remainingSubrequests() < 1) break;
    consumeSubrequest(1);
    await deleteUserSubscriptionWithIdToken(projectId, databaseId, uid, subId, idToken).catch(
      () => {}
    );
  }

  return { sent, failed, removed: expiredSubIds.size, deferredNotifications };
}

export interface CronRunSummary {
  skipped?: boolean;
  reason?: string;
  partial: boolean;
  totalActiveUsers: number;
  usersChecked: number;
  deferredUsers: number;
  deferredEvents: number;
  staleAuthMarked: number;
  pendingBetsChecked: number;
  betsSettled: number;
  pushesSent: number;
  pushesFailed: number;
  expiredRemoved: number;
}

function emptyCronSummary(reason?: string, skipped = false): CronRunSummary {
  return {
    skipped,
    reason,
    partial: false,
    totalActiveUsers: 0,
    usersChecked: 0,
    deferredUsers: 0,
    deferredEvents: 0,
    staleAuthMarked: 0,
    pendingBetsChecked: 0,
    betsSettled: 0,
    pushesSent: 0,
    pushesFailed: 0,
    expiredRemoved: 0,
  };
}

function prioritizeEventIds(
  neededEids: Set<string>,
  eventEarliestStartMs: Map<string, number>
): string[] {
  return Array.from(neededEids).sort((a, b) => {
    const ta = eventEarliestStartMs.get(a) ?? Number.MAX_SAFE_INTEGER;
    const tb = eventEarliestStartMs.get(b) ?? Number.MAX_SAFE_INTEGER;
    return ta - tb;
  });
}

export async function runBackgroundNotificationsCycle(
  env: WorkerEnv,
  scheduledTime = Date.now(),
  options?: { budget?: WorkerSubrequestBudget }
): Promise<CronRunSummary> {
  if (memoryCronRunning) {
    return emptyCronSummary('in_memory_lock', true);
  }
  if (!env.DB) {
    return emptyCronSummary('missing_d1_binding', true);
  }
  const encryptionKey = (env.TOKEN_ENCRYPTION_KEY || '').trim();
  if (!encryptionKey) {
    return emptyCronSummary('missing_token_encryption_key', true);
  }
  const webApiKey = getFirebaseWebApiKey(env);
  if (!webApiKey) {
    return emptyCronSummary('missing_firebase_web_api_key', true);
  }

  memoryCronRunning = true;
  const d1 = env.DB;
  const projectId = getExpectedFirebaseProjectId(env);
  const databaseId = getExpectedFirebaseDatabaseId(env);
  const runId = `${scheduledTime}-${Math.random().toString(36).slice(2, 8)}`;

  const budget = options?.budget;
  let subrequestsUsed = budget ? budget.used : 0;
  const cap = budget ? budget.limit : SUBREQUEST_HARD_CAP;
  const consumeSubrequest = (count = 1) => {
    subrequestsUsed += count;
    if (budget) budget.used += count;
  };
  const remainingSubrequests = () => Math.max(0, cap - (budget ? budget.used : subrequestsUsed));

  let lockAcquired = false;
  const mutationsByUid = new Map<string, UserCycleMutation>();
  const getMutation = (uid: string): UserCycleMutation => {
    let m = mutationsByUid.get(uid);
    if (!m) {
      m = { uid };
      mutationsByUid.set(uid, m);
    }
    return m;
  };

  try {
    const nowMs = Date.now();
    // loadRoundRobinCronBatch uses 2 db.batch() calls
    consumeSubrequest(2);
    const batch = await loadRoundRobinCronBatch(d1, {
      nowMs,
      lockTtlMs: LOCK_TTL_MS,
      runId,
      batchLimit: USER_FETCH_BATCH_LIMIT,
    });

    if (batch.lockActive) {
      const skippedSummary = emptyCronSummary('d1_lease_active', true);
      skippedSummary.totalActiveUsers = batch.totalActiveUsers;
      return skippedSummary;
    }
    lockAcquired = true;

    if (!batch.users.length) {
      await flushCronCycleMutations(d1, {
        mutations: [],
        runId,
        lastStatus: 'ok:0_users',
        nowMs: Date.now(),
      });
      lockAcquired = false;
      return emptyCronSummary();
    }

    const pendingByUser: Array<{
      uid: string;
      idToken: string;
      prefs: WorkerUserNotificationPrefs;
      bets: WorkerPendingBet[];
      subs: PushSubscriptionDoc[];
      needsWeeklyReview: boolean;
    }> = [];

    const sydneyDay = auDay(new Date(nowMs));
    const sydneyDow = new Date(`${sydneyDay}T12:00:00Z`).getUTCDay();
    const sydneyHourRaw = Number(
      new Intl.DateTimeFormat('en-AU', {
        timeZone: 'Australia/Sydney',
        hour: '2-digit',
        hour12: false,
      }).format(new Date(nowMs))
    );
    const sydneyHour = Number.isFinite(sydneyHourRaw) ? (sydneyHourRaw === 24 ? 0 : sydneyHourRaw) : 0;
    const currentWeekStart = weekStart(sydneyDay);
    const wkDedupeKey = `wk|${currentWeekStart}`;
    const isMondayWindow = sydneyDow === 1 && sydneyHour >= 8;

    const neededEids = new Set<string>();
    const eventEarliestStartMs = new Map<string, number>();

    let usersAttempted = 0;
    let usersChecked = 0;
    let staleAuthMarked = 0;

    // Reserve headroom for ESPN fetches, bet commits, push sends, and final D1 flush
    const PHASE1_MIN_REMAINING_AFTER_USER = 14;

    for (const row of batch.users) {
      if (usersAttempted >= MAX_USERS_PER_TICK) break;
      if (remainingSubrequests() < PHASE1_MIN_REMAINING_AFTER_USER + 3) break;

      usersAttempted++;
      const uid = row.uid;
      const mut = getMutation(uid);

      if (!row.encrypted_refresh_token) {
        mut.clearDisabled = { reason: 'missing_refresh_token' };
        continue;
      }

      let refreshToken = '';
      try {
        refreshToken = await decryptUserSecret(row.encrypted_refresh_token, encryptionKey, uid);
      } catch {
        mut.markAuthStale = { reason: 'decrypt_refresh_failed' };
        staleAuthMarked++;
        continue;
      }

      let idToken = '';
      let usedCachedIdToken = false;
      if (
        row.encrypted_id_token &&
        Number(row.id_token_expires_at) > nowMs + TOKEN_REFRESH_BUFFER_MS
      ) {
        try {
          idToken = await decryptUserSecret(row.encrypted_id_token, encryptionKey, uid);
          usedCachedIdToken = Boolean(idToken);
        } catch {
          idToken = '';
        }
      }

      const refreshUserIdToken = async (): Promise<string | null> => {
        if (remainingSubrequests() < 1) return null;
        consumeSubrequest(1);
        try {
          const refreshed = await exchangeFirebaseRefreshToken({
            refreshToken,
            apiKey: webApiKey,
            expectedUid: uid,
          });
          refreshToken = refreshed.refreshToken;
          const [encRefresh, encId] = await Promise.all([
            encryptUserSecret(refreshed.refreshToken, encryptionKey, uid),
            encryptUserSecret(refreshed.idToken, encryptionKey, uid),
          ]);
          mut.updatedTokens = {
            encryptedRefreshToken: encRefresh,
            encryptedIdToken: encId,
            idTokenExpiresAt: refreshed.expiresAtMs,
          };
          return refreshed.idToken;
        } catch (err) {
          if (err instanceof FirebaseTokenExchangeError && err.permanentRevoked) {
            mut.markAuthStale = { reason: err.code };
            staleAuthMarked++;
            return null;
          }
          // Transient error: leave last_checked_at un-advanced so user stays at front of queue
          throw err;
        }
      };

      try {
        if (!idToken) {
          const fresh = await refreshUserIdToken();
          if (!fresh) continue;
          idToken = fresh;
          usedCachedIdToken = false;
        }

        const runFirestoreUserReads = async (token: string) => {
          consumeSubrequest(1);
          const profileDoc = await getUserProfileWithIdToken(projectId, databaseId, uid, token);
          const betsResult = await queryUserPendingBetsWithIdToken(
            projectId,
            databaseId,
            uid,
            token
          );
          consumeSubrequest(betsResult.subrequestsUsed);
          return { profileDoc, betDocs: betsResult.docs };
        };

        let userReads: {
          profileDoc: { id: string; data: Record<string, unknown> } | null;
          betDocs: Array<{ id: string; data: Record<string, unknown> }>;
        };

        try {
          userReads = await runFirestoreUserReads(idToken);
        } catch (err) {
          if (err instanceof FirestoreHttpError && err.status === 401 && usedCachedIdToken) {
            const fresh = await refreshUserIdToken();
            if (!fresh) continue;
            idToken = fresh;
            usedCachedIdToken = false;
            userReads = await runFirestoreUserReads(idToken);
          } else {
            throw err;
          }
        }

        const pendingBets: WorkerPendingBet[] = [];
        for (const bDoc of userReads.betDocs) {
          const d = bDoc.data;
          if (d.del === true || d.status !== 'pending') continue;
          const bet: WorkerPendingBet = {
            betDocId: bDoc.id,
            id: Number(d.betId) || Number(bDoc.id) || 0,
            upd: d.upd != null ? Number(d.upd) : undefined,
            game: String(d.game || 'Game'),
            eid: typeof d.eid === 'string' ? d.eid : undefined,
            start: typeof d.start === 'string' ? d.start : undefined,
            stake: Number(d.stake) || 0,
            odds: Number(d.odds) || 1,
            status: 'pending',
            calc: d.calc != null ? Number(d.calc) : undefined,
            conf: d.conf != null ? Number(d.conf) : undefined,
            legs: Array.isArray(d.legs) ? (d.legs as SavedLeg[]) : [],
          };
          if (!bet.id || !bet.legs.length) continue;
          pendingBets.push(bet);
        }

        const uData = userReads.profileDoc?.data || {};
        const prefs: WorkerUserNotificationPrefs = {
          uid,
          notifyTargetReached: uData.notifyTargetReached !== false,
          notifyAllLegsHit: uData.notifyAllLegsHit !== false,
          notifyPlayerUnavailable: uData.notifyPlayerUnavailable !== false,
          notifyBetWon: uData.notifyBetWon !== false,
          notifyBetLost: uData.notifyBetLost !== false,
          notifyBetVoid: uData.notifyBetVoid !== false,
          notifyWeeklyReview: uData.notifyWeeklyReview !== false,
        };
        const userState = batch.statesByUid.get(uid) || { sentKeys: {}, playerStatuses: {} };
        const needsWeeklyReview =
          isMondayWindow && prefs.notifyWeeklyReview && !userState.sentKeys[wkDedupeKey];

        if (!pendingBets.length && !needsWeeklyReview) {
          usersChecked++;
          mut.advanceCheckedAt = nowMs;
          continue;
        }

        if (remainingSubrequests() < 1) {
          // Do not advance last_checked_at so this user is processed first next tick
          usersAttempted--;
          break;
        }

        consumeSubrequest(1);
        const subDocs = await queryUserSubscriptionsWithIdToken(projectId, databaseId, uid, idToken);
        const subs: PushSubscriptionDoc[] = subDocs
          .map((s) => ({
            subId: s.id,
            ownerId: String(s.data.ownerId || uid),
            endpoint: String(s.data.endpoint || '').trim(),
            p256dh: String(s.data.p256dh || '').trim(),
            auth: String(s.data.auth || '').trim(),
          }))
          .filter((s) => Boolean(isAllowedWebPushEndpoint(s.endpoint) && s.p256dh && s.auth));

        if (!subs.length) {
          // Safety net: if user deleted all subscriptions in Firestore, clear stored credentials in D1 at flush
          mut.clearDisabled = { reason: 'no_active_subscriptions' };
          usersChecked++;
          continue;
        }

        for (const bet of pendingBets) {
          const betStartMs = bet.start ? Date.parse(bet.start) : Number.MAX_SAFE_INTEGER;
          const safeBetStart = Number.isFinite(betStartMs) ? betStartMs : Number.MAX_SAFE_INTEGER;
          if (bet.eid) {
            neededEids.add(bet.eid);
            const prev = eventEarliestStartMs.get(bet.eid) ?? Number.MAX_SAFE_INTEGER;
            if (safeBetStart < prev) eventEarliestStartMs.set(bet.eid, safeBetStart);
          }
          for (const l of bet.legs) {
            if (l.eid) {
              neededEids.add(l.eid);
              const lStartMs = l.start ? Date.parse(l.start) : safeBetStart;
              const safeLStart = Number.isFinite(lStartMs) ? lStartMs : safeBetStart;
              const prev = eventEarliestStartMs.get(l.eid) ?? Number.MAX_SAFE_INTEGER;
              if (safeLStart < prev) eventEarliestStartMs.set(l.eid, safeLStart);
            }
          }
        }

        pendingByUser.push({
          uid,
          idToken,
          prefs,
          bets: pendingBets,
          subs,
          needsWeeklyReview,
        });
      } catch (err) {
        if (err instanceof FirestoreHttpError && err.status === 401) {
          mut.markAuthStale = { reason: 'firestore_401' };
          staleAuthMarked++;
        } else {
          console.error(`Background check transient error for user ${uid}:`, err);
        }
      }
    }

    let deferredUsers = Math.max(0, batch.totalActiveUsers - usersAttempted);
    let deferredEvents = 0;

    if (!pendingByUser.length) {
      const partial = deferredUsers > 0;
      await flushCronCycleMutations(d1, {
        mutations: Array.from(mutationsByUid.values()),
        runId,
        lastStatus: partial ? `partial:deferred_users=${deferredUsers}` : 'ok:idle',
        nowMs: Date.now(),
      });
      lockAcquired = false;
      return {
        partial,
        totalActiveUsers: batch.totalActiveUsers,
        usersChecked,
        deferredUsers,
        deferredEvents: 0,
        staleAuthMarked,
        pendingBetsChecked: 0,
        betsSettled: 0,
        pushesSent: 0,
        pushesFailed: 0,
        expiredRemoved: 0,
      };
    }

    // Reserve subrequests for Phase 3 (settlement commits + weekly review checks + pushes)
    const phase3Reserved = Math.min(14, Math.max(3, pendingByUser.length * 2));

    let leagueInjuries = new Map<string, string>();
    if (neededEids.size > 0 && remainingSubrequests() > phase3Reserved) {
      consumeSubrequest(1);
      leagueInjuries = await fetchLeagueInjuries();
    }

    const prioritizedEids = prioritizeEventIds(neededEids, eventEarliestStartMs);
    const eventDataByEid = new Map<string, EventSnapshotData>();
    const deferredEventIds = new Set<string>();
    const preGameTeamIds = new Set<string>();

    const availableForEvents = Math.max(0, remainingSubrequests() - phase3Reserved);
    const eidsToFetch = prioritizedEids.slice(0, availableForEvents);
    for (const skippedEid of prioritizedEids.slice(availableForEvents)) {
      deferredEventIds.add(skippedEid);
      deferredEvents++;
    }

    if (eidsToFetch.length > 0) {
      consumeSubrequest(eidsToFetch.length);
      await Promise.all(
        eidsToFetch.map(async (eid) => {
          try {
            const raw = await fetchJsonWithTimeout<RawSummary>(
              `${ESPN_BASE}/summary?event=${encodeURIComponent(eid)}`
            );
            const snap = parseEspnSummary(raw);
            eventDataByEid.set(eid, snap);
            if (snap.boxscore.state === 'pre') {
              snap.teamIds.forEach((tid) => preGameTeamIds.add(tid));
            }
          } catch {
            deferredEventIds.add(eid);
            deferredEvents++;
          }
        })
      );
    }

    const rosterInjuries = new Map<string, string>();
    const availableForRosters = Math.max(0, remainingSubrequests() - phase3Reserved);
    const teamIdsToFetch = Array.from(preGameTeamIds).slice(0, availableForRosters);
    if (teamIdsToFetch.length > 0) {
      consumeSubrequest(teamIdsToFetch.length);
      await Promise.all(
        teamIdsToFetch.map(async (tid) => {
          const tmInj = await fetchTeamRosterInjuries(tid);
          tmInj.forEach((status, pid) => {
            if (!rosterInjuries.has(pid)) rosterInjuries.set(pid, status);
          });
        })
      );
    }

    const vapid = getVapidConfig(env);
    let pendingBetsChecked = 0;
    let betsSettled = 0;
    let pushesSent = 0;
    let pushesFailed = 0;
    let expiredRemoved = 0;
    let deferredNotificationsCount = 0;

    for (const userEntry of pendingByUser) {
      const { uid, idToken, prefs, bets, subs } = userEntry;
      const mut = getMutation(uid);
      const state = batch.statesByUid.get(uid) || { sentKeys: {}, playerStatuses: {} };

      const queuedNotifications: Array<{ payload: PushMessagePayload; ttlSeconds: number }> = [];
      const settlementCommits: BetSettlementCommitItem[] = [];
      const betIdByDocId = new Map<string, number>();
      const stillPendingBetIds = new Set<number>();
      let userStateChanged = false;
      let userHadDeferredWork = false;

      for (const bet of bets) {
        const betEids = new Set<string>();
        if (bet.eid) betEids.add(bet.eid);
        for (const l of bet.legs) {
          if (l.eid) betEids.add(l.eid);
        }

        const missingRequiredEvent = Array.from(betEids).some((eid) => deferredEventIds.has(eid));
        if (missingRequiredEvent) {
          userHadDeferredWork = true;
          stillPendingBetIds.add(bet.id);
          continue;
        }

        pendingBetsChecked++;
        const result = evaluatePendingBet({
          bet,
          prefs,
          eventDataByEid,
          leagueInjuries,
          rosterInjuries,
          state,
          nowMs,
        });

        if (result.stateChanged) userStateChanged = true;
        if (result.notifications.length) {
          queuedNotifications.push(...result.notifications);
        }

        if (result.settledBet) {
          betIdByDocId.set(bet.betDocId, bet.id);
          settlementCommits.push({
            betDocId: bet.betDocId,
            status: result.settledBet.status,
            odds: result.settledBet.odds,
            legs: result.settledBet.legs,
            upd: result.settledBet.upd || nowMs,
          });
        } else {
          stillPendingBetIds.add(bet.id);
        }
      }

      if (settlementCommits.length > 0) {
        if (remainingSubrequests() >= 1) {
          consumeSubrequest(1);
          try {
            await commitBetSettlementsWithIdToken(
              projectId,
              databaseId,
              uid,
              settlementCommits,
              idToken
            );
            betsSettled += settlementCommits.length;
          } catch (err) {
            console.error(`Settlement commit failed for user ${uid}:`, err);
            userHadDeferredWork = true;
            for (const s of settlementCommits) {
              stillPendingBetIds.add(betIdByDocId.get(s.betDocId) ?? (Number(s.betDocId) || 0));
            }
          }
        } else {
          userHadDeferredWork = true;
          for (const s of settlementCommits) {
            stillPendingBetIds.add(betIdByDocId.get(s.betDocId) ?? (Number(s.betDocId) || 0));
          }
        }
      }

      if (userEntry.needsWeeklyReview && !state.sentKeys[wkDedupeKey]) {
        if (remainingSubrequests() >= 1) {
          consumeSubrequest(1);
          try {
            const recentDocs = await queryUserRecentBetsForWeeklyReviewWithIdToken(
              projectId,
              databaseId,
              uid,
              idToken
            );
            const prevWs = addDays(currentWeekStart, -7);
            const prevWe = addDays(prevWs, 6);
            const lastWeekBets: Array<{ status: string; stake: number; odds: number }> = [];
            for (const bDoc of recentDocs) {
              const d = bDoc.data;
              if (d.del === true) continue;
              const startStr = typeof d.start === 'string' ? d.start : undefined;
              const betNumId = Number(d.betId) || Number(bDoc.id) || 0;
              const bd = betDay(startStr, betNumId);
              if (bd >= prevWs && bd <= prevWe) {
                lastWeekBets.push({
                  status: String(d.status || 'pending'),
                  stake: Number(d.stake) || 0,
                  odds: Number(d.odds) || 1,
                });
              }
            }
            state.sentKeys[wkDedupeKey] = nowMs;
            userStateChanged = true;
            if (lastWeekBets.length > 0 && prefs.notifyWeeklyReview) {
              const settledWeekBets = lastWeekBets.filter(
                (b) => b.status === 'won' || b.status === 'lost'
              );
              const pl = settledWeekBets.reduce(
                (sum, b) => sum + (b.status === 'won' ? b.stake * (b.odds - 1) : -b.stake),
                0
              );
              const plStr = `${pl < 0 ? '-' : ''}$${Math.abs(pl).toFixed(2)}`;
              queuedNotifications.push({
                ttlSeconds: 86400,
                payload: {
                  title: 'Your weekly review is ready',
                  body: `Last week: ${plStr} from ${settledWeekBets.length} settled bets.`,
                  icon: '/pwa-192x192.png',
                  badge: '/pwa-192x192.png',
                  tag: `wk-${currentWeekStart}`,
                  url: '/?tab=home&type=weekly_review',
                  type: 'weekly_review',
                  renotify: true,
                },
              });
            }
          } catch (err) {
            console.error(`Weekly review check failed for user ${uid}:`, err);
          }
        } else {
          userHadDeferredWork = true;
        }
      }

      if (pruneNotificationState(state, stillPendingBetIds, nowMs)) {
        userStateChanged = true;
      }

      if (queuedNotifications.length && subs.length && vapid) {
        const sendStats = await dispatchUserNotificationsWithIdToken({
          projectId,
          databaseId,
          uid,
          idToken,
          subs,
          notifications: queuedNotifications,
          vapid,
          remainingSubrequests,
          consumeSubrequest,
        });
        pushesSent += sendStats.sent;
        pushesFailed += sendStats.failed;
        expiredRemoved += sendStats.removed;
        if (sendStats.deferredNotifications > 0) {
          deferredNotificationsCount += sendStats.deferredNotifications;
          userHadDeferredWork = true;
        }
      }

      if (userStateChanged) {
        mut.notificationState = state;
      }

      if (!userHadDeferredWork) {
        usersChecked++;
        mut.advanceCheckedAt = nowMs;
      } else {
        deferredUsers++;
      }
    }

    const partial = deferredUsers > 0 || deferredEvents > 0 || deferredNotificationsCount > 0;
    const statusLabel = partial
      ? `partial:du=${deferredUsers},de=${deferredEvents},dn=${deferredNotificationsCount}`
      : `ok:checked=${usersChecked},settled=${betsSettled},sent=${pushesSent}`;

    if (partial) {
      console.warn('Cron run reached Free plan subrequest budget; remaining work deferred to next tick:', {
        totalActiveUsers: batch.totalActiveUsers,
        usersChecked,
        deferredUsers,
        deferredEvents,
        deferredNotificationsCount,
        subrequestsUsed,
      });
    }

    await flushCronCycleMutations(d1, {
      mutations: Array.from(mutationsByUid.values()),
      runId,
      lastStatus: statusLabel,
      nowMs: Date.now(),
    });
    lockAcquired = false;

    return {
      partial,
      totalActiveUsers: batch.totalActiveUsers,
      usersChecked,
      deferredUsers,
      deferredEvents,
      staleAuthMarked,
      pendingBetsChecked,
      betsSettled,
      pushesSent,
      pushesFailed,
      expiredRemoved,
    };
  } finally {
    if (lockAcquired) {
      await flushCronCycleMutations(d1, {
        mutations: [],
        runId,
        lastStatus: 'error_released',
        nowMs: Date.now(),
      }).catch(() => {});
    }
    memoryCronRunning = false;
  }
}

export interface TestSubscriptionInput {
  subId?: string;
  endpoint?: string;
  p256dh?: string;
  auth?: string;
}

function normalizeTestSubscription(
  raw: TestSubscriptionInput | null | undefined,
  uid: string
): PushSubscriptionDoc | null {
  if (!raw) return null;
  const endpoint = String(raw.endpoint || '').trim();
  const p256dh = String(raw.p256dh || '').trim();
  const auth = String(raw.auth || '').trim();
  if (!isAllowedWebPushEndpoint(endpoint) || !p256dh || !auth) return null;
  const subId = String(raw.subId || '').trim() || 'device_current';
  return { subId, ownerId: uid, endpoint, p256dh, auth };
}

export async function resolveUserTestPushSubscriptions(params: {
  env: WorkerEnv;
  uid: string;
  idToken?: string;
  fallbackSub?: TestSubscriptionInput | null;
}): Promise<PushSubscriptionDoc[]> {
  const { env, uid, idToken, fallbackSub } = params;
  const byEndpoint = new Map<string, PushSubscriptionDoc>();

  const projectId = getExpectedFirebaseProjectId(env);
  const databaseId = getExpectedFirebaseDatabaseId(env);

  let subDocs: Array<{ id: string; data: Record<string, unknown> }> = [];
  if (idToken) {
    subDocs = await queryUserSubscriptionsWithIdToken(projectId, databaseId, uid, idToken).catch(
      () => []
    );
  }

  for (const s of subDocs) {
    const sub: PushSubscriptionDoc = {
      subId: s.id,
      ownerId: String(s.data.ownerId || uid),
      endpoint: String(s.data.endpoint || '').trim(),
      p256dh: String(s.data.p256dh || '').trim(),
      auth: String(s.data.auth || '').trim(),
    };
    if (isAllowedWebPushEndpoint(sub.endpoint) && sub.p256dh && sub.auth) {
      byEndpoint.set(sub.endpoint, sub);
    }
  }

  const normalizedFallback = normalizeTestSubscription(fallbackSub, uid);
  if (normalizedFallback && !byEndpoint.has(normalizedFallback.endpoint)) {
    byEndpoint.set(normalizedFallback.endpoint, normalizedFallback);
  }

  return Array.from(byEndpoint.values());
}

export function buildTestPushPayload(uid: string, delaySeconds = 0): PushMessagePayload {
  const nowStr = fmtAuDateTime(new Date().toISOString());
  const timingNote =
    delaySeconds >= 60
      ? `Background notifications are active (delivered 1m after test at ${nowStr}).`
      : delaySeconds > 0
        ? `Background notifications are active (delivered ${delaySeconds}s after test at ${nowStr}).`
        : `Background notifications are active (${nowStr}).`;
  return {
    title: 'Leg Picker push test 🔔',
    body: timingNote,
    icon: '/pwa-192x192.png',
    badge: '/pwa-192x192.png',
    tag: `test-${uid}-${Date.now()}`,
    url: '/?tab=bets',
    type: 'test',
    renotify: true,
  };
}

export interface PushTestAttemptDetail {
  subId: string;
  status: number;
  ok: boolean;
  expired: boolean;
  error?: string;
}

export interface TestPushExecutionResult {
  sent: number;
  failed: number;
  removed: number;
  totalSubs: number;
  attempts: PushTestAttemptDetail[];
}

export async function sendCustomPushToSubscriptions(params: {
  env: WorkerEnv;
  uid: string;
  subs: PushSubscriptionDoc[];
  payload: PushMessagePayload;
  ttlSeconds?: number;
  idToken?: string;
}): Promise<TestPushExecutionResult> {
  const { env, uid, subs, payload, ttlSeconds = 3600, idToken } = params;
  const vapid = getVapidConfig(env);
  if (!vapid) {
    throw new Error('VAPID_PUBLIC_KEY and VAPID_PRIVATE_KEY must be configured in Cloudflare Secrets');
  }
  if (!subs.length) {
    return { sent: 0, failed: 0, removed: 0, totalSubs: 0, attempts: [] };
  }

  let sent = 0;
  let failed = 0;
  const expiredSubIds = new Set<string>();
  const attempts: PushTestAttemptDetail[] = [];

  await Promise.all(
    subs.map(async (sub) => {
      const result = await sendWebPushNotification(sub, payload, vapid, ttlSeconds);
      attempts.push({
        subId: sub.subId,
        status: result.status,
        ok: result.ok,
        expired: result.expired,
        error: result.error,
      });
      if (result.ok) {
        sent++;
      } else {
        failed++;
        if (result.expired && /^[a-zA-Z0-9_\-]{1,64}$/.test(sub.subId)) {
          expiredSubIds.add(sub.subId);
        }
      }
    })
  );

  if (expiredSubIds.size > 0 && idToken) {
    const projectId = getExpectedFirebaseProjectId(env);
    const databaseId = getExpectedFirebaseDatabaseId(env);
    for (const subId of expiredSubIds) {
      await deleteUserSubscriptionWithIdToken(projectId, databaseId, uid, subId, idToken).catch(
        () => {}
      );
    }
  }

  return { sent, failed, removed: expiredSubIds.size, totalSubs: subs.length, attempts };
}

export async function sendTestPushToSubscriptions(params: {
  env: WorkerEnv;
  uid: string;
  subs: PushSubscriptionDoc[];
  idToken?: string;
  delaySeconds?: number;
}): Promise<TestPushExecutionResult> {
  const { env, uid, subs, idToken, delaySeconds = 0 } = params;
  const payload = buildTestPushPayload(uid, delaySeconds);
  return sendCustomPushToSubscriptions({
    env,
    uid,
    subs,
    payload,
    ttlSeconds: 300,
    idToken,
  });
}

export async function sendTestPushToUser(
  env: WorkerEnv,
  uid: string,
  idToken?: string,
  fallbackSub?: TestSubscriptionInput | null
): Promise<{ sent: number; failed: number; removed: number; totalSubs: number }> {
  const subs = await resolveUserTestPushSubscriptions({ env, uid, idToken, fallbackSub });
  return sendTestPushToSubscriptions({ env, uid, subs, idToken, delaySeconds: 0 });
}
