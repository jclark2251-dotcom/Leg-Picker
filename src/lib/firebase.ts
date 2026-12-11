import { initializeApp } from 'firebase/app';
import {
  browserLocalPersistence,
  browserSessionPersistence,
  getAuth,
  getRedirectResult,
  GoogleAuthProvider,
  onAuthStateChanged,
  setPersistence,
  signInWithPopup,
  signInWithRedirect,
  signOut,
  User,
} from 'firebase/auth';
import {
  collection,
  doc,
  getDoc,
  getDocFromServer,
  getFirestore,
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
import type { SavedBet, SavedLeg, ThemeMode } from '../types';

const app = initializeApp(firebaseConfig);
export const db = getFirestore(app, firebaseConfig.firestoreDatabaseId);
export const auth = getAuth(app);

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
  try {
    await getDocFromServer(doc(db, 'test', 'connection'));
  } catch (error) {
    if (error instanceof Error && error.message.includes('the client is offline')) {
      console.error('Please check your Firebase configuration.');
    }
  }
}
void testConnection();

export interface UserProfileSettings {
  displayName?: string;
  photoUrl?: string;
  startingBankroll: number;
  stakePct: number;
  learnOn: boolean;
  confSizeOn: boolean;
  alertsOn: boolean;
  photosOn: boolean;
  themeMode: ThemeMode;
  oddsApiKey?: string;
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
    alertsOn: Boolean(input.alertsOn),
    photosOn: Boolean(input.photosOn),
    themeMode: input.themeMode === 'light' || input.themeMode === 'dark' ? input.themeMode : 'system',
  };

  const displayName = clampStr(input.displayName, 80);
  if (displayName) out.displayName = displayName;
  const photoUrl = clampStr(input.photoUrl, 500);
  if (photoUrl) out.photoUrl = photoUrl;
  const oddsApiKey = clampStr(input.oddsApiKey, 128);
  if (oddsApiKey !== undefined) out.oddsApiKey = oddsApiKey;
  const sheetUrl = clampStr(input.sheetUrl, 500);
  if (sheetUrl !== undefined) out.sheetUrl = sheetUrl;
  const sheetToken = clampStr(input.sheetToken, 128);
  if (sheetToken !== undefined) out.sheetToken = sheetToken;
  const ntfyTopic = clampStr(input.ntfyTopic, 128);
  if (ntfyTopic !== undefined) out.ntfyTopic = ntfyTopic;

  return out;
}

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

export interface GoogleSignInOptions {
  rememberMe?: boolean;
  loginHint?: string;
  forceSelectAccount?: boolean;
}

export async function signInWithGoogle(options: GoogleSignInOptions = {}): Promise<User> {
  const { rememberMe = true, loginHint, forceSelectAccount = true } = options;
  await setPersistence(auth, rememberMe ? browserLocalPersistence : browserSessionPersistence);
  const provider = new GoogleAuthProvider();
  const params: Record<string, string> = {};
  if (forceSelectAccount) {
    params.prompt = 'select_account';
  }
  if (loginHint) {
    params.login_hint = loginHint;
  }
  if (Object.keys(params).length > 0) {
    provider.setCustomParameters(params);
  }
  try {
    const popupPromise = signInWithPopup(auth, provider);
    const timeoutPromise = new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error('Popup timed out or blocked')), 10000)
    );
    const cred = await Promise.race([popupPromise, timeoutPromise]);
    return cred.user;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (
      msg.includes('timed out') ||
      msg.includes('popup-blocked') ||
      msg.includes('cancelled-popup-request') ||
      msg.includes('unauthorized-domain')
    ) {
      await signInWithRedirect(auth, provider);
      const redirectCred = await getRedirectResult(auth);
      if (redirectCred?.user) {
        return redirectCred.user;
      }
      throw new Error('Redirect sign-in initiated. Please complete sign-in.');
    }
    throw err;
  }
}

export async function checkRedirectResult(): Promise<User | null> {
  try {
    const cred = await getRedirectResult(auth);
    return cred?.user || null;
  } catch {
    return null;
  }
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
  if (patch.alertsOn !== undefined) safePatch.alertsOn = Boolean(patch.alertsOn);
  if (patch.photosOn !== undefined) safePatch.photosOn = Boolean(patch.photosOn);
  if (patch.themeMode !== undefined) {
    safePatch.themeMode =
      patch.themeMode === 'light' || patch.themeMode === 'dark' ? patch.themeMode : 'system';
  }
  if (patch.oddsApiKey !== undefined) safePatch.oddsApiKey = clampStr(patch.oddsApiKey, 128) || '';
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
        alertsOn: d.alertsOn !== false,
        photosOn: d.photosOn !== false,
        themeMode: d.themeMode === 'light' || d.themeMode === 'dark' ? d.themeMode : 'system',
        oddsApiKey: typeof d.oddsApiKey === 'string' ? d.oddsApiKey : '',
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
