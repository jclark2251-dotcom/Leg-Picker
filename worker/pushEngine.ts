import { fmtAuDateTime } from '../src/lib/dates';
import { buildLegMissReview } from '../src/lib/missReview';
import type { BoxPlayerStat, BoxScoreResult, SavedBet, SavedLeg } from '../src/types';
import {
  DEFAULT_FIREBASE_DATABASE_ID,
  DEFAULT_FIREBASE_PROJECT_ID,
  deleteUserSubscriptionWithIdToken,
  FirestoreRestClient,
  queryUserSubscriptionsWithIdToken,
} from './firestore';
import type {
  PushMessagePayload,
  PushSubscriptionDoc,
  WorkerEnv,
  WorkerNotificationStateDoc,
  WorkerPendingBet,
  WorkerUserNotificationPrefs,
} from './types';
import { sendWebPushNotification } from './webpush';

const ESPN_BASE = 'https://site.api.espn.com/apis/site/v2/sports/basketball/nba';
const STATE_DOC_ID = 'worker';
const LOCK_DOC_PATH = 'systemState/cronWorkerLock';
const LOCK_TTL_MS = 90_000;
const DEDUPE_RETENTION_MS = 14 * 86_400_000;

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

export interface EvaluatedBetResult {
  settledBet?: SavedBet;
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
  workingBet.legs.forEach((leg, idx) => {
    if (leg.res === 'void') return;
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
    if (bx && bx.state !== 'pre' && playerStat && !playerStat.dnp) {
      const currentVal = playerStat[leg.stat];
      if (currentVal >= leg.line) {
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
  });

  // 2. Automatic settlement when all legs have event IDs and every event is final
  const legEids = workingBet.legs.map((l) => l.eid || workingBet.eid || '');
  if (legEids.some((id) => !id)) {
    return { notifications, stateChanged };
  }
  const uniqueEids = Array.from(new Set(legEids));
  if (uniqueEids.some((eid) => !eventDataByEid.get(eid)?.boxscore.done)) {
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

  if (!liveLegs.length) {
    workingBet.status = 'void';
    workingBet.odds = 1.0;
  } else if (liveLegs.some((l) => l.res === false)) {
    workingBet.status = 'lost';
  } else {
    workingBet.status = 'won';
    if (hasVoid) {
      workingBet.odds = recalculateBetOddsWorker(workingBet.legs, workingBet.odds);
    }
  }
  workingBet.upd = nowMs;

  if (workingBet.status === 'won') {
    const wonDedupeKey = `won|${workingBet.id}`;
    if (!state.sentKeys[wonDedupeKey]) {
      state.sentKeys[wonDedupeKey] = nowMs;
      stateChanged = true;
      if (prefs.notifyBetWon) {
        const voidedNames = workingBet.legs.filter((l) => l.res === 'void').map((l) => l.name);
        const body = hasVoid
          ? `${workingBet.game}: ${voidedNames.join(', ')} voided. Won at adjusted $${Number(workingBet.odds).toFixed(2)}.`
          : `${workingBet.game}: every leg hit ($${Number(workingBet.odds).toFixed(2)}).`;
        notifications.push({
          ttlSeconds: 86400,
          payload: {
            title: hasVoid ? 'Bet won (Void adjusted) 💰' : 'Bet won 💰',
            body,
            icon: '/pwa-192x192.png',
            badge: '/pwa-192x192.png',
            tag: `won-${workingBet.id}`,
            url: `/?tab=bets&betId=${workingBet.id}&type=won`,
            betId: workingBet.id,
            eid: workingBet.eid,
            type: 'won',
            renotify: true,
          },
        });
      }
    }
  }

  return {
    settledBet: workingBet,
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

export async function dispatchUserNotifications(
  db: FirestoreRestClient,
  uid: string,
  subs: PushSubscriptionDoc[],
  notifications: Array<{ payload: PushMessagePayload; ttlSeconds: number }>,
  vapid: { publicKey: string; privateKey: string; subject: string } | null
): Promise<{ sent: number; failed: number; removed: number }> {
  if (!vapid || !subs.length || !notifications.length) {
    return { sent: 0, failed: 0, removed: 0 };
  }

  let sent = 0;
  let failed = 0;
  const expiredSubIds = new Set<string>();

  for (const item of notifications) {
    await Promise.all(
      subs.map(async (sub) => {
        if (expiredSubIds.has(sub.subId)) return;
        const result = await sendWebPushNotification(sub, item.payload, vapid, item.ttlSeconds);
        if (result.ok) {
          sent++;
        } else {
          failed++;
          if (result.expired) {
            expiredSubIds.add(sub.subId);
          }
        }
      })
    );
  }

  for (const subId of expiredSubIds) {
    await db.deleteDocument(`users/${uid}/pushSubscriptions/${subId}`).catch(() => {});
  }

  return { sent, failed, removed: expiredSubIds.size };
}

export interface CronRunSummary {
  skipped?: boolean;
  reason?: string;
  usersChecked: number;
  pendingBetsChecked: number;
  betsSettled: number;
  pushesSent: number;
  pushesFailed: number;
  expiredRemoved: number;
}

export async function runBackgroundNotificationsCycle(
  env: WorkerEnv,
  scheduledTime = Date.now()
): Promise<CronRunSummary> {
  if (memoryCronRunning) {
    return {
      skipped: true,
      reason: 'in_memory_lock',
      usersChecked: 0,
      pendingBetsChecked: 0,
      betsSettled: 0,
      pushesSent: 0,
      pushesFailed: 0,
      expiredRemoved: 0,
    };
  }
  if (!env.FIREBASE_SERVICE_ACCOUNT_JSON) {
    return {
      skipped: true,
      reason: 'missing_service_account',
      usersChecked: 0,
      pendingBetsChecked: 0,
      betsSettled: 0,
      pushesSent: 0,
      pushesFailed: 0,
      expiredRemoved: 0,
    };
  }

  memoryCronRunning = true;
  const db = new FirestoreRestClient(env);
  const runId = `${scheduledTime}-${Math.random().toString(36).slice(2, 8)}`;
  let acquiredLock = false;

  try {
    const nowMs = Date.now();
    const lockDoc = await db
      .getDocument<{ lockedUntil?: number; runId?: string }>(LOCK_DOC_PATH)
      .catch(() => null);
    if (lockDoc?.data?.lockedUntil && Number(lockDoc.data.lockedUntil) > nowMs) {
      return {
        skipped: true,
        reason: 'firestore_lease_active',
        usersChecked: 0,
        pendingBetsChecked: 0,
        betsSettled: 0,
        pushesSent: 0,
        pushesFailed: 0,
        expiredRemoved: 0,
      };
    }

    await db
      .setDocument(LOCK_DOC_PATH, {
        lockedUntil: nowMs + LOCK_TTL_MS,
        runId,
        updatedAt: new Date(nowMs),
      })
      .catch(() => {});
    acquiredLock = true;

    const userDocs = await db.listCollection<Record<string, unknown>>('users', 100);
    const pendingByUser: Array<{
      uid: string;
      prefs: WorkerUserNotificationPrefs;
      bets: WorkerPendingBet[];
    }> = [];
    const neededEids = new Set<string>();

    for (const userDoc of userDocs) {
      const uid = userDoc.id;
      const betDocs = await db.queryEqual<Record<string, unknown>>(
        `users/${uid}`,
        'bets',
        'status',
        'pending',
        250
      );
      const pendingBets: WorkerPendingBet[] = [];

      for (const bDoc of betDocs) {
        const d = bDoc.data;
        if (d.del === true) continue;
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

        if (bet.eid) neededEids.add(bet.eid);
        for (const l of bet.legs) {
          if (l.eid) neededEids.add(l.eid);
        }
      }

      if (!pendingBets.length) continue;

      const uData = userDoc.data;
      pendingByUser.push({
        uid,
        prefs: {
          uid,
          notifyTargetReached: uData.notifyTargetReached !== false,
          notifyPlayerUnavailable: uData.notifyPlayerUnavailable !== false,
          notifyBetWon: uData.notifyBetWon !== false,
        },
        bets: pendingBets,
      });
    }

    if (!pendingByUser.length) {
      return {
        usersChecked: userDocs.length,
        pendingBetsChecked: 0,
        betsSettled: 0,
        pushesSent: 0,
        pushesFailed: 0,
        expiredRemoved: 0,
      };
    }

    const leagueInjuries = await fetchLeagueInjuries();
    const eventDataByEid = new Map<string, EventSnapshotData>();
    const preGameTeamIds = new Set<string>();

    await Promise.all(
      Array.from(neededEids).map(async (eid) => {
        try {
          const raw = await fetchJsonWithTimeout<RawSummary>(`${ESPN_BASE}/summary?event=${encodeURIComponent(eid)}`);
          const snap = parseEspnSummary(raw);
          eventDataByEid.set(eid, snap);
          if (snap.boxscore.state === 'pre') {
            snap.teamIds.forEach((tid) => preGameTeamIds.add(tid));
          }
        } catch {
          // Skip unavailable event temporarily
        }
      })
    );

    const rosterInjuries = new Map<string, string>();
    await Promise.all(
      Array.from(preGameTeamIds).map(async (tid) => {
        const tmInj = await fetchTeamRosterInjuries(tid);
        tmInj.forEach((status, pid) => {
          if (!rosterInjuries.has(pid)) rosterInjuries.set(pid, status);
        });
      })
    );

    const vapid = getVapidConfig(env);
    let pendingBetsChecked = 0;
    let betsSettled = 0;
    let pushesSent = 0;
    let pushesFailed = 0;
    let expiredRemoved = 0;

    for (const userEntry of pendingByUser) {
      const { uid, prefs, bets } = userEntry;
      pendingBetsChecked += bets.length;

      const stateDoc = await db
        .getDocument<{ sentKeys?: Record<string, number>; playerStatuses?: Record<string, string> }>(
          `users/${uid}/notificationState/${STATE_DOC_ID}`
        )
        .catch(() => null);

      const state: WorkerNotificationStateDoc = {
        sentKeys: { ...(stateDoc?.data?.sentKeys || {}) },
        playerStatuses: { ...(stateDoc?.data?.playerStatuses || {}) },
      };

      const subDocs = await db
        .listCollection<Record<string, unknown>>(`users/${uid}/pushSubscriptions`, 50)
        .catch(() => []);
      const subs: PushSubscriptionDoc[] = subDocs
        .map((s) => ({
          subId: s.id,
          ownerId: String(s.data.ownerId || uid),
          endpoint: String(s.data.endpoint || ''),
          p256dh: String(s.data.p256dh || ''),
          auth: String(s.data.auth || ''),
        }))
        .filter((s) => Boolean(s.endpoint && s.p256dh && s.auth));

      const queuedNotifications: Array<{ payload: PushMessagePayload; ttlSeconds: number }> = [];
      let userStateChanged = false;
      const stillPendingBetIds = new Set<number>();

      for (const bet of bets) {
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
          await db.setDocument(
            `users/${uid}/bets/${bet.betDocId}`,
            {
              status: result.settledBet.status,
              odds: result.settledBet.odds,
              legs: result.settledBet.legs,
              upd: result.settledBet.upd || nowMs,
              updatedAt: new Date(nowMs),
            },
            ['status', 'odds', 'legs', 'upd', 'updatedAt']
          );
          betsSettled++;
        } else {
          stillPendingBetIds.add(bet.id);
        }
      }

      if (pruneNotificationState(state, stillPendingBetIds, nowMs)) {
        userStateChanged = true;
      }

      if (queuedNotifications.length && subs.length && vapid) {
        const sendStats = await dispatchUserNotifications(db, uid, subs, queuedNotifications, vapid);
        pushesSent += sendStats.sent;
        pushesFailed += sendStats.failed;
        expiredRemoved += sendStats.removed;
      }

      if (userStateChanged) {
        await db.setDocument(`users/${uid}/notificationState/${STATE_DOC_ID}`, {
          sentKeys: state.sentKeys,
          playerStatuses: state.playerStatuses,
          updatedAt: new Date(nowMs),
        });
      }
    }

    return {
      usersChecked: userDocs.length,
      pendingBetsChecked,
      betsSettled,
      pushesSent,
      pushesFailed,
      expiredRemoved,
    };
  } finally {
    if (acquiredLock) {
      await db
        .setDocument(LOCK_DOC_PATH, {
          lockedUntil: 0,
          runId,
          updatedAt: new Date(),
        })
        .catch(() => {});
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
  if (!endpoint.startsWith('https://') || !p256dh || !auth) return null;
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
  const databaseId = (env.FIREBASE_DATABASE_ID || DEFAULT_FIREBASE_DATABASE_ID).trim();

  let subDocs: Array<{ id: string; data: Record<string, unknown> }> = [];
  if (env.FIREBASE_SERVICE_ACCOUNT_JSON) {
    const db = new FirestoreRestClient(env);
    subDocs = await db
      .listCollection<Record<string, unknown>>(`users/${uid}/pushSubscriptions`, 50)
      .catch(() => []);
  } else if (idToken) {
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
    if (sub.endpoint.startsWith('https://') && sub.p256dh && sub.auth) {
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

export async function sendTestPushToSubscriptions(params: {
  env: WorkerEnv;
  uid: string;
  subs: PushSubscriptionDoc[];
  idToken?: string;
  delaySeconds?: number;
}): Promise<{ sent: number; failed: number; removed: number; totalSubs: number }> {
  const { env, uid, subs, idToken, delaySeconds = 0 } = params;
  const vapid = getVapidConfig(env);
  if (!vapid) {
    throw new Error('VAPID_PUBLIC_KEY and VAPID_PRIVATE_KEY must be configured in Cloudflare Secrets');
  }
  if (!subs.length) {
    return { sent: 0, failed: 0, removed: 0, totalSubs: 0 };
  }

  const payload = buildTestPushPayload(uid, delaySeconds);
  let sent = 0;
  let failed = 0;
  const expiredSubIds = new Set<string>();

  await Promise.all(
    subs.map(async (sub) => {
      const result = await sendWebPushNotification(sub, payload, vapid, 300);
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

  if (expiredSubIds.size > 0) {
    if (env.FIREBASE_SERVICE_ACCOUNT_JSON) {
      const db = new FirestoreRestClient(env);
      for (const subId of expiredSubIds) {
        await db.deleteDocument(`users/${uid}/pushSubscriptions/${subId}`).catch(() => {});
      }
    } else if (idToken) {
      const projectId = getExpectedFirebaseProjectId(env);
      const databaseId = (env.FIREBASE_DATABASE_ID || DEFAULT_FIREBASE_DATABASE_ID).trim();
      for (const subId of expiredSubIds) {
        await deleteUserSubscriptionWithIdToken(projectId, databaseId, uid, subId, idToken).catch(
          () => {}
        );
      }
    }
  }

  return { sent, failed, removed: expiredSubIds.size, totalSubs: subs.length };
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

export function getExpectedFirebaseProjectId(env: WorkerEnv): string {
  return (env.FIREBASE_PROJECT_ID || DEFAULT_FIREBASE_PROJECT_ID).trim();
}
