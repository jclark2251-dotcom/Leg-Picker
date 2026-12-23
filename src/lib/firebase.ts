import { initializeApp } from 'firebase/app';
import {
  browserLocalPersistence,
  browserPopupRedirectResolver,
  browserSessionPersistence,
  getAuth,
  GoogleAuthProvider,
  indexedDBLocalPersistence,
  initializeAuth,
  onAuthStateChanged,
  setPersistence,
  signInWithPopup,
  signOut,
  User,
} from 'firebase/auth';
import {
  collection,
  deleteDoc,
  doc,
  getDoc,
  getDocFromServer,
  getDocs,
  getFirestore,
  initializeFirestore,
  limit,
  onSnapshot,
  query,
  serverTimestamp,
  setDoc,
  Timestamp,
  updateDoc,
  where,
  writeBatch,
} from 'firebase/firestore';
import firebaseConfig from '../../firebase-applet-config.json';
import type {
  CachedBoxscoreDoc,
  GameLogEntry,
  MissReason,
  PlayerInfo,
  SavedBet,
  SavedLeg,
  ScheduleDoc,
  TeamDayDoc,
  ThemeMode,
} from '../types';
import { hasConfirmedBoxscoreStats } from './shadowLog';

const app = initializeApp(firebaseConfig);
export const db = (() => {
  try {
    return initializeFirestore(
      app,
      { experimentalAutoDetectLongPolling: true },
      firebaseConfig.firestoreDatabaseId
    );
  } catch {
    return getFirestore(app, firebaseConfig.firestoreDatabaseId);
  }
})();
export const auth = (() => {
  try {
    return initializeAuth(app, {
      persistence: [indexedDBLocalPersistence, browserLocalPersistence, browserSessionPersistence],
      popupRedirectResolver: browserPopupRedirectResolver,
    });
  } catch {
    return getAuth(app);
  }
})();

export async function getFirebaseIdToken(): Promise<string | null> {
  const user = auth.currentUser;
  if (!user) return null;
  try {
    return await user.getIdToken();
  } catch {
    return null;
  }
}

export function getFirebaseRefreshTokenForBackgroundPush(): string | null {
  const user = auth.currentUser;
  if (!user) return null;
  const rt = typeof user.refreshToken === 'string' ? user.refreshToken.trim() : '';
  return rt || null;
}

export enum OperationType {
  CREATE = 'create',
  UPDATE = 'update',
  DELETE = 'delete',
  LIST = 'list',
  GET = 'get',
  WRITE = 'write',
}

export interface FirestoreErrorInfo {
  error: string;
  operationType: OperationType;
  path: string | null;
  authInfo: {
    userId?: string | null;
    email?: string | null;
    emailVerified?: boolean | null;
    isAnonymous?: boolean | null;
    tenantId?: string | null;
    providerInfo?: Array<{
      providerId?: string | null;
      email?: string | null;
    }>;
  };
}

export function handleFirestoreError(
  error: unknown,
  operationType: OperationType,
  path: string | null
): never {
  const errInfo: FirestoreErrorInfo = {
    error: error instanceof Error ? error.message : String(error),
    authInfo: {
      userId: auth.currentUser?.uid,
      email: auth.currentUser?.email,
      emailVerified: auth.currentUser?.emailVerified,
      isAnonymous: auth.currentUser?.isAnonymous,
      tenantId: auth.currentUser?.tenantId,
      providerInfo:
        auth.currentUser?.providerData?.map((provider) => ({
          providerId: provider.providerId,
          email: provider.email,
        })) || [],
    },
    operationType,
    path,
  };
  console.error('Firestore Error: ', JSON.stringify(errInfo));
  throw new Error(JSON.stringify(errInfo));
}

async function testConnection() {
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    return;
  }
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      await getDocFromServer(doc(db, 'test', 'connection'));
      return;
    } catch (error) {
      const code = (error as { code?: string } | null)?.code;
      const isOfflineOrUnavailable =
        code === 'unavailable' ||
        (error instanceof Error && error.message.includes('the client is offline'));
      if (!isOfflineOrUnavailable) {
        // Server responded (e.g. expected permission-denied on test/connection), confirming reachability.
        return;
      }
      if (attempt === 0) {
        await new Promise((resolve) => setTimeout(resolve, 1500));
        continue;
      }
      if (typeof navigator === 'undefined' || navigator.onLine !== false) {
        console.warn('Firestore backend temporarily unavailable; continuing in offline mode.');
      }
    }
  }
}
if (typeof window !== 'undefined') {
  window.setTimeout(() => {
    void testConnection();
  }, 500);
} else {
  void testConnection();
}

export interface UserProfileSettings {
  displayName?: string;
  photoUrl?: string;
  startingBankroll: number;
  stakePct: number;
  learnOn: boolean;
  confSizeOn: boolean;
  maxLegs?: number;
  alertsOn: boolean;
  notifyTargetReached?: boolean;
  notifyAllLegsHit?: boolean;
  notifyPlayerUnavailable?: boolean;
  notifyBetWon?: boolean;
  notifyBetLost?: boolean;
  notifyBetVoid?: boolean;
  notifyWeeklyReview?: boolean;
  photosOn: boolean;
  themeMode: ThemeMode;
  sheetUrl?: string;
  sheetToken?: string;
  ntfyTopic?: string;
}

const clampStr = (val: string | undefined | null, maxLen: number): string | undefined => {
  if (typeof val !== 'string') return undefined;
  const trimmed = val.trim();
  return trimmed ? trimmed.slice(0, maxLen) : undefined;
};

const clampNum = (val: unknown, min: number, max: number, fallback: number): number => {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
};

function sanitizeProfileFields(input: UserProfileSettings, uid: string): Record<string, unknown> {
  const out: Record<string, unknown> = {
    ownerId: uid,
    startingBankroll: clampNum(input.startingBankroll, 0, 10000000, 0),
    stakePct: clampNum(input.stakePct, 0.1, 100, 2),
    learnOn: Boolean(input.learnOn),
    confSizeOn: Boolean(input.confSizeOn),
    maxLegs: Math.round(clampNum(input.maxLegs, 3, 8, 4)),
    alertsOn: Boolean(input.alertsOn),
    notifyTargetReached: input.notifyTargetReached !== false,
    notifyAllLegsHit: input.notifyAllLegsHit !== false,
    notifyPlayerUnavailable: input.notifyPlayerUnavailable !== false,
    notifyBetWon: input.notifyBetWon !== false,
    notifyBetLost: input.notifyBetLost !== false,
    notifyBetVoid: input.notifyBetVoid !== false,
    notifyWeeklyReview: input.notifyWeeklyReview !== false,
    photosOn: Boolean(input.photosOn),
    themeMode: input.themeMode === 'light' || input.themeMode === 'dark' ? input.themeMode : 'system',
  };

  const displayName = clampStr(input.displayName, 80);
  if (displayName) out.displayName = displayName;
  const photoUrl = clampStr(input.photoUrl, 500);
  if (photoUrl) out.photoUrl = photoUrl;
  const sheetUrl = clampStr(input.sheetUrl, 500);
  if (sheetUrl !== undefined) out.sheetUrl = sheetUrl;
  const sheetToken = clampStr(input.sheetToken, 128);
  if (sheetToken !== undefined) out.sheetToken = sheetToken;
  const ntfyTopic = clampStr(input.ntfyTopic, 128);
  if (ntfyTopic !== undefined) out.ntfyTopic = ntfyTopic;

  return out;
}

const VALID_MISS_REASONS = new Set<MissReason>([
  'low_minutes',
  'blowout',
  'foul_trouble',
  'close_miss',
  'just_missed',
]);

function sanitizeLeg(l: SavedLeg): SavedLeg {
  const clean: SavedLeg = {
    pid: String(l.pid || '').slice(0, 40),
    name: String(l.name || 'Player').slice(0, 60),
    stat: l.stat,
    line: clampNum(l.line, 0, 200, 1),
    odds: clampNum(l.odds, 0, 10000, 0),
    res: l.res === true || l.res === false || l.res === 'void' ? l.res : null,
  };
  if (l.act != null && Number.isFinite(Number(l.act))) clean.act = Number(l.act);
  if (l.k != null && Number.isFinite(Number(l.k))) clean.k = Number(l.k);
  if (l.m != null && Number.isFinite(Number(l.m))) clean.m = Number(l.m);
  if (l.avgMin != null && Number.isFinite(Number(l.avgMin)) && Number(l.avgMin) > 0) {
    clean.avgMin = Number(Number(l.avgMin).toFixed(1));
  }
  if (l.missReason && VALID_MISS_REASONS.has(l.missReason)) {
    clean.missReason = l.missReason;
  }
  if (l.actMin != null && Number.isFinite(Number(l.actMin))) {
    clean.actMin = Number(Number(l.actMin).toFixed(1));
  }
  if (l.fouls != null && Number.isFinite(Number(l.fouls))) {
    clean.fouls = Math.max(0, Math.round(Number(l.fouls)));
  }
  if (l.gameMargin != null && Number.isFinite(Number(l.gameMargin))) {
    clean.gameMargin = Math.max(0, Math.round(Number(l.gameMargin)));
  }
  const eid = clampStr(l.eid, 40);
  if (eid) clean.eid = eid;
  const game = clampStr(l.game, 40);
  if (game) clean.game = game;
  const start = clampStr(l.start, 40);
  if (start) clean.start = start;
  return clean;
}

function sanitizeBetPayload(bet: SavedBet, uid: string): Record<string, unknown> {
  const safeLegs = (bet.legs || []).slice(0, 12).map(sanitizeLeg);
  const safeStatus =
    bet.status === 'won' || bet.status === 'lost' || bet.status === 'void' ? bet.status : 'pending';

  const out: Record<string, unknown> = {
    ownerId: uid,
    betId: Math.max(1, Math.round(Number(bet.id) || Date.now())),
    game: (String(bet.game || 'Game').trim() || 'Game').slice(0, 80),
    stake: clampNum(bet.stake, 0, 1000000, 0),
    odds: clampNum(bet.odds, 0, 100000, 1),
    status: safeStatus,
    legs: safeLegs.length
      ? safeLegs
      : [{ pid: '0', name: 'Leg', stat: 'PTS', line: 1, odds: 1, res: null }],
  };

  if (bet.upd != null && Number.isFinite(Number(bet.upd))) out.upd = Math.max(0, Number(bet.upd));
  const eid = clampStr(bet.eid, 40);
  if (eid) out.eid = eid;
  const start = clampStr(bet.start, 40);
  if (start) out.start = start;
  if (bet.calc != null && Number.isFinite(Number(bet.calc))) out.calc = Math.max(0, Number(bet.calc));
  if (bet.conf != null && Number.isFinite(Number(bet.conf))) {
    out.conf = clampNum(bet.conf, 0, 100, 50);
  }
  if (typeof bet.del === 'boolean') out.del = bet.del;

  return out;
}

export async function setAuthPersistence(rememberMe: boolean): Promise<void> {
  if (rememberMe) {
    try {
      await setPersistence(auth, indexedDBLocalPersistence);
      return;
    } catch {
      // Fall back to localStorage persistence if IndexedDB is unavailable
    }
    try {
      await setPersistence(auth, browserLocalPersistence);
    } catch {
      // ignore storage persistence fallback
    }
    return;
  }
  try {
    await setPersistence(auth, browserSessionPersistence);
  } catch {
    // ignore storage persistence fallback
  }
}

export async function signInWithGoogle(rememberMe = true): Promise<User> {
  await setAuthPersistence(rememberMe);
  const provider = new GoogleAuthProvider();
  const cred = await signInWithPopup(auth, provider);
  return cred.user;
}

export async function signOutUser(): Promise<void> {
  await signOut(auth);
}

export function subscribeAuth(cb: (user: User | null) => void): () => void {
  return onAuthStateChanged(auth, cb);
}

export async function ensureUserProfile(
  user: User,
  localDefaults: UserProfileSettings
): Promise<void> {
  const path = `users/${user.uid}`;
  const ref = doc(db, 'users', user.uid);
  try {
    const snap = await getDoc(ref);
    if (!snap.exists()) {
      const payload = sanitizeProfileFields(
        {
          ...localDefaults,
          displayName: user.displayName || localDefaults.displayName,
          photoUrl: user.photoURL || localDefaults.photoUrl,
        },
        user.uid
      );
      await setDoc(ref, {
        ...payload,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    }
  } catch (error) {
    const code = (error as { code?: string } | null)?.code;
    const msg = error instanceof Error ? error.message : String(error);
    if (code === 'unavailable' || msg.includes('the client is offline')) {
      console.warn('Firestore profile check deferred while client is offline.');
      return;
    }
    handleFirestoreError(error, OperationType.WRITE, path);
  }
}

export async function updateUserProfilePatch(
  uid: string,
  patch: Partial<UserProfileSettings>
): Promise<void> {
  const path = `users/${uid}`;
  const ref = doc(db, 'users', uid);
  const safePatch: Record<string, unknown> = {
    updatedAt: serverTimestamp(),
  };

  if (patch.displayName !== undefined) safePatch.displayName = clampStr(patch.displayName, 80) || '';
  if (patch.photoUrl !== undefined) safePatch.photoUrl = clampStr(patch.photoUrl, 500) || '';
  if (patch.startingBankroll !== undefined) {
    safePatch.startingBankroll = clampNum(patch.startingBankroll, 0, 10000000, 0);
  }
  if (patch.stakePct !== undefined) safePatch.stakePct = clampNum(patch.stakePct, 0.1, 100, 2);
  if (patch.learnOn !== undefined) safePatch.learnOn = Boolean(patch.learnOn);
  if (patch.confSizeOn !== undefined) safePatch.confSizeOn = Boolean(patch.confSizeOn);
  if (patch.maxLegs !== undefined) safePatch.maxLegs = Math.round(clampNum(patch.maxLegs, 3, 8, 4));
  if (patch.alertsOn !== undefined) safePatch.alertsOn = Boolean(patch.alertsOn);
  if (patch.notifyTargetReached !== undefined) {
    safePatch.notifyTargetReached = Boolean(patch.notifyTargetReached);
  }
  if (patch.notifyAllLegsHit !== undefined) {
    safePatch.notifyAllLegsHit = Boolean(patch.notifyAllLegsHit);
  }
  if (patch.notifyPlayerUnavailable !== undefined) {
    safePatch.notifyPlayerUnavailable = Boolean(patch.notifyPlayerUnavailable);
  }
  if (patch.notifyBetWon !== undefined) safePatch.notifyBetWon = Boolean(patch.notifyBetWon);
  if (patch.notifyBetLost !== undefined) safePatch.notifyBetLost = Boolean(patch.notifyBetLost);
  if (patch.notifyBetVoid !== undefined) safePatch.notifyBetVoid = Boolean(patch.notifyBetVoid);
  if (patch.notifyWeeklyReview !== undefined) {
    safePatch.notifyWeeklyReview = Boolean(patch.notifyWeeklyReview);
  }
  if (patch.photosOn !== undefined) safePatch.photosOn = Boolean(patch.photosOn);
  if (patch.themeMode !== undefined) {
    safePatch.themeMode =
      patch.themeMode === 'light' || patch.themeMode === 'dark' ? patch.themeMode : 'system';
  }
  if (patch.sheetUrl !== undefined) safePatch.sheetUrl = clampStr(patch.sheetUrl, 500) || '';
  if (patch.sheetToken !== undefined) safePatch.sheetToken = clampStr(patch.sheetToken, 128) || '';
  if (patch.ntfyTopic !== undefined) safePatch.ntfyTopic = clampStr(patch.ntfyTopic, 128) || '';

  try {
    await updateDoc(ref, safePatch);
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, path);
  }
}

export function subscribeToUserProfile(
  uid: string,
  onData: (profile: UserProfileSettings) => void,
  onError: (err: Error) => void
): () => void {
  const path = `users/${uid}`;
  const ref = doc(db, 'users', uid);
  return onSnapshot(
    ref,
    (snap) => {
      if (!snap.exists()) return;
      const d = snap.data() as Record<string, unknown>;
      onData({
        displayName: typeof d.displayName === 'string' ? d.displayName : undefined,
        photoUrl: typeof d.photoUrl === 'string' ? d.photoUrl : undefined,
        startingBankroll: Number(d.startingBankroll) || 0,
        stakePct: Number(d.stakePct) || 2,
        learnOn: d.learnOn !== false,
        confSizeOn: d.confSizeOn !== false,
        maxLegs: d.maxLegs != null ? Math.round(clampNum(d.maxLegs, 3, 8, 4)) : undefined,
        alertsOn: d.alertsOn !== false,
        notifyTargetReached: d.notifyTargetReached !== false,
        notifyAllLegsHit: d.notifyAllLegsHit !== false,
        notifyPlayerUnavailable: d.notifyPlayerUnavailable !== false,
        notifyBetWon: d.notifyBetWon !== false,
        notifyBetLost: d.notifyBetLost !== false,
        notifyBetVoid: d.notifyBetVoid !== false,
        notifyWeeklyReview: d.notifyWeeklyReview !== false,
        photosOn: d.photosOn !== false,
        themeMode: d.themeMode === 'light' || d.themeMode === 'dark' ? d.themeMode : 'system',
        sheetUrl: typeof d.sheetUrl === 'string' ? d.sheetUrl : '',
        sheetToken: typeof d.sheetToken === 'string' ? d.sheetToken : '',
        ntfyTopic: typeof d.ntfyTopic === 'string' ? d.ntfyTopic : '',
      });
    },
    (error) => {
      try {
        handleFirestoreError(error, OperationType.GET, path);
      } catch (wrapped) {
        onError(wrapped as Error);
      }
    }
  );
}

export function subscribeToUserBets(
  uid: string,
  onData: (bets: SavedBet[]) => void,
  onError: (err: Error) => void
): () => void {
  const path = `users/${uid}/bets`;
  const q = query(collection(db, 'users', uid, 'bets'), where('ownerId', '==', uid), limit(250));
  return onSnapshot(
    q,
    (snap) => {
      const list: SavedBet[] = snap.docs
        .map((docSnap) => {
          const d = docSnap.data() as Record<string, unknown>;
          const created = d.createdAt instanceof Timestamp ? d.createdAt.toMillis() : undefined;
          const bet: SavedBet = {
            id: Number(d.betId) || Number(docSnap.id) || created || Date.now(),
            upd: d.upd != null ? Number(d.upd) : undefined,
            game: String(d.game || 'Game'),
            eid: typeof d.eid === 'string' ? d.eid : undefined,
            start: typeof d.start === 'string' ? d.start : undefined,
            stake: Number(d.stake) || 0,
            odds: Number(d.odds) || 0,
            status:
              d.status === 'won' || d.status === 'lost' || d.status === 'void'
                ? d.status
                : 'pending',
            calc: d.calc != null ? Number(d.calc) : undefined,
            conf: d.conf != null ? Number(d.conf) : undefined,
            del: d.del === true ? true : undefined,
            legs: Array.isArray(d.legs) ? (d.legs as SavedLeg[]) : [],
          };
          return bet;
        })
        .sort((a, b) => b.id - a.id);
      onData(list);
    },
    (error) => {
      try {
        handleFirestoreError(error, OperationType.LIST, path);
      } catch (wrapped) {
        onError(wrapped as Error);
      }
    }
  );
}

export async function saveUserBetToCloud(uid: string, bet: SavedBet, isExisting = false): Promise<void> {
  const betDocId = String(Math.max(1, Math.round(bet.id)));
  const path = `users/${uid}/bets/${betDocId}`;
  const ref = doc(db, 'users', uid, 'bets', betDocId);
  const payload = sanitizeBetPayload(bet, uid);

  try {
    if (isExisting) {
      const { ownerId: _o, betId: _b, ...updatable } = payload;
      await updateDoc(ref, {
        ...updatable,
        updatedAt: serverTimestamp(),
      });
    } else {
      await setDoc(ref, {
        ...payload,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    }
  } catch (error) {
    if (isExisting && (error as { code?: string })?.code === 'not-found') {
      try {
        await setDoc(ref, {
          ...payload,
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
        return;
      } catch (retryErr) {
        handleFirestoreError(retryErr, OperationType.CREATE, path);
      }
    }
    handleFirestoreError(error, isExisting ? OperationType.UPDATE : OperationType.CREATE, path);
  }
}

export async function batchUpsertUserBetsToCloud(
  uid: string,
  bets: SavedBet[],
  existingIds: Set<number>
): Promise<void> {
  if (!bets.length) return;
  const path = `users/${uid}/bets`;
  try {
    const chunkSize = 350;
    for (let i = 0; i < bets.length; i += chunkSize) {
      const batch = writeBatch(db);
      const slice = bets.slice(i, i + chunkSize);
      slice.forEach((b) => {
        const docId = String(Math.max(1, Math.round(b.id)));
        const ref = doc(db, 'users', uid, 'bets', docId);
        const payload = sanitizeBetPayload(b, uid);
        if (existingIds.has(b.id)) {
          const { ownerId: _o, betId: _b, ...updatable } = payload;
          batch.update(ref, {
            ...updatable,
            updatedAt: serverTimestamp(),
          });
        } else {
          batch.set(ref, {
            ...payload,
            createdAt: serverTimestamp(),
            updatedAt: serverTimestamp(),
          });
        }
      });
      await batch.commit();
    }
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, path);
  }
}

function toMillisSafe(val: unknown): number {
  if (val instanceof Timestamp) return val.toMillis();
  if (val && typeof val === 'object' && 'toDate' in val && typeof (val as { toDate: () => Date }).toDate === 'function') {
    try {
      return (val as { toDate: () => Date }).toDate().getTime();
    } catch {
      // Fall through
    }
  }
  if (val && typeof val === 'object' && 'seconds' in val && typeof (val as { seconds: number }).seconds === 'number') {
    return (val as { seconds: number }).seconds * 1000;
  }
  if (typeof val === 'number' && Number.isFinite(val)) return val;
  return 0;
}

function sanitizeRosterList(list: PlayerInfo[]): Array<{ id: string; name: string; st: string }> {
  return (list || []).slice(0, 30).map((p) => ({
    id: String(p.id || '').slice(0, 30),
    name: String(p.name || '').slice(0, 60),
    st: String(p.st || '').slice(0, 40),
  }));
}

function sanitizeGamelogsMap(
  logs: Record<string, GameLogEntry[]>
): Record<string, GameLogEntry[]> {
  const out: Record<string, GameLogEntry[]> = {};
  const entries = Object.entries(logs || {}).slice(0, 30);
  for (const [pid, arr] of entries) {
    const cleanPid = String(pid || '').slice(0, 30);
    if (!cleanPid) continue;
    out[cleanPid] = (Array.isArray(arr) ? arr : []).slice(0, 25).map((g) => ({
      id: String(g.id || '').slice(0, 30),
      d: String(g.d || '').slice(0, 40),
      MIN: Number(g.MIN) || 0,
      PTS: Number(g.PTS) || 0,
      AST: Number(g.AST) || 0,
      REB: Number(g.REB) || 0,
      '3PM': Number(g['3PM']) || 0,
      BLK: Number(g.BLK) || 0,
      STL: Number(g.STL) || 0,
    }));
  }
  return out;
}

export async function getFirestoreTeamDay(docId: string): Promise<TeamDayDoc | null> {
  if (!auth.currentUser || !/^[a-zA-Z0-9_\-]+$/.test(docId)) return null;
  try {
    const snap = await getDoc(doc(db, 'teamDay', docId));
    if (!snap.exists()) return null;
    const d = snap.data() as Record<string, unknown>;
    return {
      docId: String(d.docId || docId),
      teamId: String(d.teamId || ''),
      day: String(d.day || ''),
      abbr: String(d.abbr || ''),
      name: String(d.name || ''),
      roster: Array.isArray(d.roster) ? (d.roster as PlayerInfo[]) : [],
      gamelogs: (d.gamelogs && typeof d.gamelogs === 'object'
        ? d.gamelogs
        : {}) as Record<string, GameLogEntry[]>,
      updatedAt: toMillisSafe(d.updatedAt),
    };
  } catch {
    return null;
  }
}

export async function saveFirestoreTeamDay(data: TeamDayDoc): Promise<void> {
  if (!auth.currentUser) return;
  const docId = `${data.day}_${data.teamId}`;
  if (!/^[a-zA-Z0-9_\-]{1,40}$/.test(docId)) return;
  try {
    const ref = doc(db, 'teamDay', docId);
    const snap = await getDoc(ref);
    const payload = {
      docId,
      teamId: String(data.teamId).slice(0, 20),
      day: String(data.day).slice(0, 10),
      abbr: (String(data.abbr || data.teamId).trim() || 'NBA').slice(0, 10),
      name: (String(data.name || data.abbr || data.teamId).trim() || 'Team').slice(0, 60),
      roster: sanitizeRosterList(data.roster),
      gamelogs: sanitizeGamelogsMap(data.gamelogs),
      updatedAt: serverTimestamp(),
    };
    if (snap.exists()) {
      const { docId: _d, teamId: _t, day: _dy, ...updatable } = payload;
      await updateDoc(ref, updatable);
    } else {
      await setDoc(ref, payload);
    }
  } catch {
    // Non-fatal shared cache write
  }
}

export async function getFirestoreSchedule(teamId: string): Promise<ScheduleDoc | null> {
  if (!auth.currentUser || !/^[a-zA-Z0-9_\-]{1,20}$/.test(teamId)) return null;
  try {
    const snap = await getDoc(doc(db, 'schedules', teamId));
    if (!snap.exists()) return null;
    const d = snap.data() as Record<string, unknown>;
    return {
      teamId: String(d.teamId || teamId),
      abbr: typeof d.abbr === 'string' ? d.abbr : '',
      events: Array.isArray(d.events) ? (d.events as ScheduleDoc['events']) : [],
      updatedAt: toMillisSafe(d.updatedAt),
    };
  } catch {
    return null;
  }
}

export async function saveFirestoreSchedule(data: ScheduleDoc): Promise<void> {
  if (!auth.currentUser) return;
  const teamId = String(data.teamId || '').slice(0, 20);
  if (!/^[a-zA-Z0-9_\-]{1,20}$/.test(teamId)) return;
  try {
    const ref = doc(db, 'schedules', teamId);
    const snap = await getDoc(ref);
    const events = (data.events || []).slice(0, 150).map((e) => ({
      id: String(e.id || '').slice(0, 30),
      date: String(e.date || '').slice(0, 40),
      completed: Boolean(e.completed),
    }));
    const payload: Record<string, unknown> = {
      teamId,
      events,
      updatedAt: serverTimestamp(),
    };
    if (data.abbr) payload.abbr = String(data.abbr).slice(0, 10);
    if (snap.exists()) {
      const { teamId: _t, ...updatable } = payload;
      await updateDoc(ref, updatable);
    } else {
      await setDoc(ref, payload);
    }
  } catch {
    // Non-fatal shared cache write
  }
}

export async function getFirestoreBoxscore(eid: string): Promise<CachedBoxscoreDoc | null> {
  if (!auth.currentUser || !/^[a-zA-Z0-9_\-]{1,40}$/.test(eid)) return null;
  try {
    const snap = await getDoc(doc(db, 'boxscores', eid));
    if (!snap.exists()) return null;
    const d = snap.data() as Record<string, unknown>;
    if (d.done !== true) return null;
    return {
      eid: String(d.eid || eid),
      done: true,
      state: String(d.state || 'post'),
      detail: String(d.detail || ''),
      score: String(d.score || ''),
      margin: typeof d.margin === 'number' && Number.isFinite(d.margin) ? d.margin : undefined,
      m: (d.m && typeof d.m === 'object' ? d.m : {}) as CachedBoxscoreDoc['m'],
      updatedAt: toMillisSafe(d.updatedAt),
    };
  } catch {
    return null;
  }
}

export async function saveFirestoreBoxscore(data: CachedBoxscoreDoc): Promise<void> {
  if (!auth.currentUser || !hasConfirmedBoxscoreStats(data)) return;
  const eid = String(data.eid || '').slice(0, 40);
  if (!/^[a-zA-Z0-9_\-]{1,40}$/.test(eid)) return;
  try {
    const ref = doc(db, 'boxscores', eid);
    const snap = await getDoc(ref);
    if (snap.exists()) return; // Finished boxscores are immutable
    const safeM: CachedBoxscoreDoc['m'] = {};
    for (const [pid, stat] of Object.entries(data.m || {}).slice(0, 60)) {
      safeM[String(pid).slice(0, 30)] = {
        dnp: Boolean(stat.dnp),
        MIN: Number(stat.MIN) || 0,
        PF: Number(stat.PF) || 0,
        PTS: Number(stat.PTS) || 0,
        AST: Number(stat.AST) || 0,
        REB: Number(stat.REB) || 0,
        '3PM': Number(stat['3PM']) || 0,
        BLK: Number(stat.BLK) || 0,
        STL: Number(stat.STL) || 0,
      };
    }
    const payload: Record<string, unknown> = {
      eid,
      done: true,
      state: String(data.state || 'post').slice(0, 20),
      detail: String(data.detail || '').slice(0, 60),
      score: String(data.score || '').slice(0, 60),
      m: safeM,
      updatedAt: serverTimestamp(),
    };
    if (typeof data.margin === 'number' && Number.isFinite(data.margin)) {
      payload.margin = Math.max(0, Math.round(data.margin));
    }
    await setDoc(ref, payload);
  } catch {
    // Non-fatal shared cache write
  }
}

export interface PushSubscriptionInput {
  subId: string;
  endpoint: string;
  p256dh: string;
  auth: string;
  platform: string;
  userAgent: string;
}

const TRUSTED_WEB_PUSH_HOSTS = [
  'fcm.googleapis.com',
  'android.apis.google.com',
  'updates.push.services.mozilla.com',
  'push.services.mozilla.com',
  'notify.windows.com',
  'push.apple.com',
  'mozaws.net',
  'push.api.opera.com',
  'samsungapps.com',
  'push.samsungosp.com',
] as const;

function isAllowedPushEndpointClient(rawUrl: string): boolean {
  try {
    const trimmed = String(rawUrl || '').trim();
    if (!trimmed || trimmed.length > 1000) return false;
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:') return false;
    if (parsed.username || parsed.password || parsed.port) return false;
    const host = parsed.hostname.toLowerCase();
    return TRUSTED_WEB_PUSH_HOSTS.some((d) => host === d || host.endsWith(`.${d}`));
  } catch {
    return false;
  }
}

export async function savePushSubscriptionToCloud(
  uid: string,
  input: PushSubscriptionInput
): Promise<void> {
  const subId = String(input.subId || '').slice(0, 64);
  if (!/^[a-zA-Z0-9_\-]+$/.test(subId)) {
    throw new Error('Invalid push subscription ID');
  }
  const path = `users/${uid}/pushSubscriptions/${subId}`;
  const ref = doc(db, 'users', uid, 'pushSubscriptions', subId);
  const endpoint = String(input.endpoint || '').trim().slice(0, 1000);
  if (!isAllowedPushEndpointClient(endpoint)) {
    throw new Error('Untrusted or invalid Web Push endpoint');
  }
  const p256dh = String(input.p256dh || '').trim().slice(0, 200);
  const authKey = String(input.auth || '').trim().slice(0, 100);
  const platform = String(input.platform || 'web').trim().slice(0, 20) || 'web';
  const userAgent = String(input.userAgent || '').trim().slice(0, 200) || 'web';

  try {
    const q = query(
      collection(db, 'users', uid, 'pushSubscriptions'),
      where('ownerId', '==', uid),
      where('subId', '==', subId),
      limit(1)
    );
    const snap = await getDocs(q);
    if (!snap.empty) {
      const existingRef = snap.docs[0].ref;
      await updateDoc(existingRef, {
        endpoint,
        p256dh,
        auth: authKey,
        platform,
        userAgent,
        updatedAt: serverTimestamp(),
      });
    } else {
      await setDoc(ref, {
        ownerId: uid,
        subId,
        endpoint,
        p256dh,
        auth: authKey,
        platform,
        userAgent,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    }
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, path);
  }
}

export async function deletePushSubscriptionFromCloud(uid: string, subId: string): Promise<void> {
  if (!/^[a-zA-Z0-9_\-]{1,64}$/.test(subId)) return;
  const path = `users/${uid}/pushSubscriptions/${subId}`;
  const ref = doc(db, 'users', uid, 'pushSubscriptions', subId);
  try {
    await deleteDoc(ref);
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, path);
  }
}

export interface StoredPushSubscriptionDoc {
  subId: string;
  endpoint: string;
  p256dh: string;
  auth: string;
  platform?: string;
  userAgent?: string;
  createdAtMs?: number;
  updatedAtMs?: number;
}

export async function getStoredPushSubscriptionsFromCloud(
  uid: string
): Promise<StoredPushSubscriptionDoc[]> {
  if (!uid || !auth.currentUser || auth.currentUser.uid !== uid) return [];
  const path = `users/${uid}/pushSubscriptions`;
  try {
    const q = query(
      collection(db, 'users', uid, 'pushSubscriptions'),
      where('ownerId', '==', uid)
    );
    const snap = await getDocs(q);
    return snap.docs.map((d) => {
      const data = d.data();
      return {
        subId: d.id,
        endpoint: String(data.endpoint || '').trim(),
        p256dh: String(data.p256dh || '').trim(),
        auth: String(data.auth || '').trim(),
        platform: typeof data.platform === 'string' ? data.platform : undefined,
        userAgent: typeof data.userAgent === 'string' ? data.userAgent : undefined,
        createdAtMs: toMillisSafe(data.createdAt),
        updatedAtMs: toMillisSafe(data.updatedAt),
      };
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.LIST, path);
  }
}



