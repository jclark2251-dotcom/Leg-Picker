import {
  deletePushSubscriptionFromCloud,
  getFirebaseIdToken,
  getFirebaseRefreshTokenForBackgroundPush,
  getStoredPushSubscriptionsFromCloud,
  savePushSubscriptionToCloud,
  type StoredPushSubscriptionDoc,
} from './firebase';
import { SW_DIAG_VERSION } from './pushDiagnostics';

const PENDING_UNREGISTER_KEY = 'lp_pending_push_unregister';

interface PendingUnregisterRecord {
  uid: string;
  subId: string;
  reason: 'disabled' | 'signout';
  ts: number;
}

export interface PushEnvironmentState {
  supported: boolean;
  isIOS: boolean;
  isStandalone: boolean;
  permission: NotificationPermission | 'unsupported';
}

export function getPushEnvironmentState(): PushEnvironmentState {
  if (typeof window === 'undefined' || typeof navigator === 'undefined') {
    return { supported: false, isIOS: false, isStandalone: false, permission: 'unsupported' };
  }
  const isIOS = /iphone|ipad|ipod/i.test(navigator.userAgent);
  const isStandalone =
    window.matchMedia('(display-mode: standalone)').matches ||
    (navigator as unknown as { standalone?: boolean }).standalone === true;
  const supported =
    'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
  const permission: NotificationPermission | 'unsupported' =
    'Notification' in window ? Notification.permission : 'unsupported';

  return { supported, isIOS, isStandalone, permission };
}

function urlBase64ToUint8Array(base64String: string): Uint8Array<ArrayBuffer> {
  const padding = '='.repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
  const rawData = atob(base64);
  const outputArray = new Uint8Array(new ArrayBuffer(rawData.length));
  for (let i = 0; i < rawData.length; i++) {
    outputArray[i] = rawData.charCodeAt(i);
  }
  return outputArray;
}

function arrayBufferToBase64Url(buf: ArrayBuffer | null): string {
  if (!buf) return '';
  const bytes = new Uint8Array(buf);
  let bin = '';
  for (let i = 0; i < bytes.length; i++) {
    bin += String.fromCharCode(bytes[i]);
  }
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export {
  clearPushDiagnostics,
  getFallbackSwDiagnostics,
  getPushDiagnostics,
  readPushDiagnostics,
  SW_DIAG_VERSION,
  type FallbackSwDiagnosticEntry,
  type PushDiagnosticEvent,
  type PushDiagnosticReadResult,
} from './pushDiagnostics';

export async function computeSubId(endpoint: string): Promise<string> {
  const data = new TextEncoder().encode(endpoint);
  const hashBuffer = await crypto.subtle.digest('SHA-256', data);
  const bytes = new Uint8Array(hashBuffer);
  let hex = '';
  for (let i = 0; i < 16; i++) {
    hex += bytes[i].toString(16).padStart(2, '0');
  }
  return `sub_${hex}`;
}

function detectPlatformLabel(): string {
  if (typeof navigator === 'undefined') return 'web';
  const ua = navigator.userAgent.toLowerCase();
  if (/iphone|ipad|ipod/.test(ua)) return 'ios';
  if (/android/.test(ua)) return 'android';
  return 'desktop';
}

export async function fetchVapidConfig(): Promise<{ publicKey: string; configured: boolean }> {
  const envPublic = String(import.meta.env.VITE_VAPID_PUBLIC_KEY || '').trim();
  try {
    const res = await fetch('/api/push/public-key', { cache: 'no-store' });
    if (res.ok) {
      const data = (await res.json()) as { publicKey?: string; configured?: boolean };
      const key = (data.publicKey || envPublic).trim();
      return { publicKey: key, configured: Boolean(key && data.configured !== false) };
    }
  } catch {
    // Fall back to build-time VITE_VAPID_PUBLIC_KEY if offline
  }
  return { publicKey: envPublic, configured: Boolean(envPublic) };
}

async function getReadyRegistration(): Promise<ServiceWorkerRegistration | null> {
  if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) return null;
  try {
    const existing = await navigator.serviceWorker.getRegistration();
    if (existing) return existing;
    const allRegs = await navigator.serviceWorker.getRegistrations().catch(() => []);
    if (allRegs.length > 0) return allRegs[0];
    const ready = await Promise.race([
      navigator.serviceWorker.ready,
      new Promise<null>((resolve) => setTimeout(() => resolve(null), 2500)),
    ]);
    return ready;
  } catch {
    return null;
  }
}

export async function getCurrentPushSubscription(): Promise<PushSubscription | null> {
  const env = getPushEnvironmentState();
  if (!env.supported) return null;
  const reg = await getReadyRegistration();
  if (!reg || !reg.pushManager) return null;
  try {
    return await reg.pushManager.getSubscription();
  } catch {
    return null;
  }
}

export interface StoredCloudSubSummary {
  subIdPrefix: string;
  endpointHost: string;
  platform?: string;
  createdAtMs?: number;
  updatedAtMs?: number;
  isCurrentDevice: boolean;
}

export interface SwWorkerSlotInfo {
  present: boolean;
  scriptURL?: string;
  scriptPath?: string;
  state?: string;
}

export interface ClientPushDiagnosticsInfo {
  isIOS: boolean;
  isStandalone: boolean;
  notificationPermission: NotificationPermission | 'unsupported';
  serviceWorkerSupported: boolean;
  pushManagerSupported: boolean;
  activeServiceWorker: boolean;
  serviceWorkerState?: string;
  serviceWorkerScope?: string;
  serviceWorkerScriptPath?: string;
  swRegistrationCount: number;
  controllerWorker: SwWorkerSlotInfo;
  activeWorker: SwWorkerSlotInfo;
  waitingWorker: SwWorkerSlotInfo;
  installingWorker: SwWorkerSlotInfo;
  controllerMatchesActive: boolean;
  hasRegistration: boolean;
  hasSubscription: boolean;
  subLookupError?: string;
  subId?: string;
  endpointHost?: string;
  hasP256dh?: boolean;
  hasAuth?: boolean;
  p256dhByteLength?: number;
  authByteLength?: number;
  vapidKeyMatches?: 'match' | 'mismatch' | 'unknown';
  storedMatchStatus: 'match' | 'mismatch' | 'missing_in_cloud' | 'no_browser_sub' | 'signed_out';
  endpointMatches?: boolean;
  p256dhMatches?: boolean;
  authMatches?: boolean;
  storedEndpointHost?: string;
  storedPlatform?: string;
  storedCreatedAtMs?: number;
  storedUpdatedAtMs?: number;
  cloudSubCount?: number;
  cloudLookupError?: string;
  cloudSubsSummary?: StoredCloudSubSummary[];
}

function safeHostname(rawUrl: string): string {
  try {
    return new URL(rawUrl).hostname || 'unknown';
  } catch {
    return 'unknown';
  }
}

function describeWorkerSlot(worker: ServiceWorker | null | undefined): SwWorkerSlotInfo {
  if (!worker) return { present: false };
  let scriptPath: string | undefined;
  try {
    scriptPath = new URL(worker.scriptURL).pathname;
  } catch {
    scriptPath = undefined;
  }
  return {
    present: true,
    scriptURL: worker.scriptURL,
    scriptPath,
    state: worker.state,
  };
}

export async function inspectClientPushDiagnostics(uid?: string): Promise<ClientPushDiagnosticsInfo> {
  const env = getPushEnvironmentState();
  const reg = await getReadyRegistration();
  let swRegistrationCount = 0;
  try {
    if (typeof navigator !== 'undefined' && 'serviceWorker' in navigator) {
      const regs = await navigator.serviceWorker.getRegistrations();
      swRegistrationCount = regs.length;
    }
  } catch {
    swRegistrationCount = reg ? 1 : 0;
  }

  const controllerWorker = describeWorkerSlot(
    typeof navigator !== 'undefined' && 'serviceWorker' in navigator
      ? navigator.serviceWorker.controller
      : null
  );
  const activeWorker = describeWorkerSlot(reg?.active);
  const waitingWorker = describeWorkerSlot(reg?.waiting);
  const installingWorker = describeWorkerSlot(reg?.installing);
  const controllerMatchesActive = Boolean(
    controllerWorker.present &&
      activeWorker.present &&
      controllerWorker.scriptURL === activeWorker.scriptURL &&
      controllerWorker.state === activeWorker.state
  );

  const serviceWorkerScriptPath = activeWorker.scriptPath;

  let sub: PushSubscription | null = null;
  let subLookupError: string | undefined;
  if (!reg) {
    subLookupError = 'No ServiceWorkerRegistration found for this origin.';
  } else if (!reg.pushManager) {
    subLookupError = 'registration.pushManager is unavailable in this context.';
  } else {
    try {
      sub = await reg.pushManager.getSubscription();
    } catch (err) {
      sub = null;
      subLookupError = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
    }
  }

  let subId = '';
  let endpointHost = '';
  let hasP256dh = false;
  let hasAuth = false;
  let p256dhByteLength: number | undefined;
  let authByteLength: number | undefined;
  let browserP256dh = '';
  let browserAuth = '';
  let vapidKeyMatches: 'match' | 'mismatch' | 'unknown' = 'unknown';

  if (sub) {
    subId = await computeSubId(sub.endpoint);
    endpointHost = safeHostname(sub.endpoint);
    const p256dhBuf = sub.getKey('p256dh');
    const authBuf = sub.getKey('auth');
    hasP256dh = Boolean(p256dhBuf);
    hasAuth = Boolean(authBuf);
    p256dhByteLength = p256dhBuf ? p256dhBuf.byteLength : undefined;
    authByteLength = authBuf ? authBuf.byteLength : undefined;
    browserP256dh = arrayBufferToBase64Url(p256dhBuf);
    browserAuth = arrayBufferToBase64Url(authBuf);

    try {
      const appKeyBuf = sub.options?.applicationServerKey ?? null;
      const appKeyB64 = arrayBufferToBase64Url(appKeyBuf);
      if (appKeyB64) {
        const vapidCfg = await fetchVapidConfig();
        if (vapidCfg.publicKey) {
          vapidKeyMatches = appKeyB64 === vapidCfg.publicKey ? 'match' : 'mismatch';
        }
      }
    } catch {
      vapidKeyMatches = 'unknown';
    }
  }

  let storedMatchStatus: ClientPushDiagnosticsInfo['storedMatchStatus'] = uid
    ? sub
      ? 'missing_in_cloud'
      : 'no_browser_sub'
    : 'signed_out';
  let endpointMatches: boolean | undefined;
  let p256dhMatches: boolean | undefined;
  let authMatches: boolean | undefined;
  let storedEndpointHost: string | undefined;
  let storedPlatform: string | undefined;
  let storedCreatedAtMs: number | undefined;
  let storedUpdatedAtMs: number | undefined;
  let cloudSubCount: number | undefined;
  let cloudLookupError: string | undefined;
  let cloudSubsSummary: StoredCloudSubSummary[] | undefined;

  if (uid) {
    try {
      const cloudSubs: StoredPushSubscriptionDoc[] = await getStoredPushSubscriptionsFromCloud(uid);
      cloudSubCount = cloudSubs.length;
      cloudSubsSummary = cloudSubs.map((s) => ({
        subIdPrefix: `${s.subId.slice(0, 12)}…`,
        endpointHost: safeHostname(s.endpoint),
        platform: s.platform,
        createdAtMs: s.createdAtMs || undefined,
        updatedAtMs: s.updatedAtMs || undefined,
        isCurrentDevice: Boolean(sub && (s.subId === subId || s.endpoint === sub.endpoint)),
      }));

      if (sub) {
        const matchedDoc =
          cloudSubs.find((s) => s.subId === subId) ||
          cloudSubs.find((s) => s.endpoint === sub.endpoint);

        if (matchedDoc) {
          endpointMatches = matchedDoc.endpoint === sub.endpoint;
          p256dhMatches = Boolean(browserP256dh && matchedDoc.p256dh === browserP256dh);
          authMatches = Boolean(browserAuth && matchedDoc.auth === browserAuth);
          storedEndpointHost = safeHostname(matchedDoc.endpoint);
          storedPlatform = matchedDoc.platform;
          storedCreatedAtMs = matchedDoc.createdAtMs || undefined;
          storedUpdatedAtMs = matchedDoc.updatedAtMs || undefined;
          storedMatchStatus =
            endpointMatches && p256dhMatches && authMatches ? 'match' : 'mismatch';
        } else {
          storedMatchStatus = 'missing_in_cloud';
        }
      }
    } catch (err) {
      cloudLookupError = err instanceof Error ? err.message : 'Could not inspect cloud subscriptions';
    }
  }

  return {
    isIOS: env.isIOS,
    isStandalone: env.isStandalone,
    notificationPermission: env.permission,
    serviceWorkerSupported: typeof navigator !== 'undefined' && 'serviceWorker' in navigator,
    pushManagerSupported: typeof window !== 'undefined' && 'PushManager' in window,
    activeServiceWorker: Boolean(reg?.active),
    serviceWorkerState: reg?.active?.state,
    serviceWorkerScope: reg?.scope,
    serviceWorkerScriptPath,
    swRegistrationCount,
    controllerWorker,
    activeWorker,
    waitingWorker,
    installingWorker,
    controllerMatchesActive,
    hasRegistration: Boolean(reg),
    hasSubscription: Boolean(sub),
    subLookupError,
    subId: subId || undefined,
    endpointHost: endpointHost || undefined,
    hasP256dh,
    hasAuth,
    p256dhByteLength,
    authByteLength,
    vapidKeyMatches,
    storedMatchStatus,
    endpointMatches,
    p256dhMatches,
    authMatches,
    storedEndpointHost,
    storedPlatform,
    storedCreatedAtMs,
    storedUpdatedAtMs,
    cloudSubCount,
    cloudLookupError,
    cloudSubsSummary,
  };
}

async function persistBrowserSubscription(uid: string, sub: PushSubscription): Promise<string> {
  const p256dh = arrayBufferToBase64Url(sub.getKey('p256dh'));
  const auth = arrayBufferToBase64Url(sub.getKey('auth'));
  if (!sub.endpoint || !p256dh || !auth) {
    throw new Error('Browser returned an incomplete push subscription.');
  }
  const subId = await computeSubId(sub.endpoint);
  await savePushSubscriptionToCloud(uid, {
    subId,
    endpoint: sub.endpoint,
    p256dh,
    auth,
    platform: detectPlatformLabel(),
    userAgent: typeof navigator !== 'undefined' ? navigator.userAgent.slice(0, 200) : 'web',
  });
  return subId;
}

function readPendingUnregister(): PendingUnregisterRecord | null {
  if (typeof window === 'undefined') return null;
  try {
    const raw = window.localStorage.getItem(PENDING_UNREGISTER_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<PendingUnregisterRecord>;
    if (!parsed || typeof parsed.uid !== 'string' || !parsed.uid) return null;
    return {
      uid: parsed.uid,
      subId: typeof parsed.subId === 'string' ? parsed.subId : '',
      reason: parsed.reason === 'signout' ? 'signout' : 'disabled',
      ts: Number(parsed.ts) || Date.now(),
    };
  } catch {
    return null;
  }
}

function writePendingUnregister(record: PendingUnregisterRecord | null): void {
  if (typeof window === 'undefined') return;
  try {
    if (!record) {
      window.localStorage.removeItem(PENDING_UNREGISTER_KEY);
    } else {
      window.localStorage.setItem(PENDING_UNREGISTER_KEY, JSON.stringify(record));
    }
  } catch {
    // Ignore storage quota/privacy mode errors
  }
}

async function fetchWithTimeout(
  url: string,
  init: RequestInit,
  timeoutMs = 5000
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function postUnregisterWithRetry(
  idToken: string,
  payload: { uid: string; subId?: string; reason: 'disabled' | 'signout'; unregisterAll?: boolean }
): Promise<{ ok: boolean; status: number }> {
  let lastStatus = 0;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const res = await fetchWithTimeout(
        '/api/push/unregister',
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${idToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(payload),
        },
        4500
      );
      lastStatus = res.status;
      if (res.ok) {
        return { ok: true, status: res.status };
      }
      if (res.status >= 400 && res.status < 500 && res.status !== 408 && res.status !== 429) {
        return { ok: false, status: res.status };
      }
    } catch {
      lastStatus = 0;
    }
    if (attempt === 0) {
      await new Promise((r) => setTimeout(r, 450));
    }
  }
  return { ok: false, status: lastStatus };
}

export async function flushPendingPushUnregister(uid: string): Promise<boolean> {
  const pending = readPendingUnregister();
  if (!pending || pending.uid !== uid) return false;
  const idToken = await getFirebaseIdToken();
  if (!idToken) return false;
  const result = await postUnregisterWithRetry(idToken, {
    uid,
    subId: pending.subId,
    reason: pending.reason,
    unregisterAll: pending.reason === 'signout',
  });
  if (result.ok) {
    writePendingUnregister(null);
    return true;
  }
  return false;
}

async function registerBackgroundAuth(uid: string): Promise<void> {
  const idToken = await getFirebaseIdToken();
  const refreshToken = getFirebaseRefreshTokenForBackgroundPush();
  if (!idToken || !refreshToken) {
    throw new Error('Active sign-in session is required to enable background notifications.');
  }
  const res = await fetchWithTimeout(
    '/api/push/register',
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${idToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ uid, refreshToken }),
    },
    8000
  );
  if (!res.ok) {
    const err = (await res.json().catch(() => ({}))) as { error?: string };
    throw new Error(err.error || `Could not register background notifications (${res.status}).`);
  }
  const pending = readPendingUnregister();
  if (pending && pending.uid === uid) {
    writePendingUnregister(null);
  }
}

export async function syncExistingPushSubscription(uid: string): Promise<boolean> {
  try {
    const pending = readPendingUnregister();
    if (pending && pending.uid === uid) {
      await flushPendingPushUnregister(uid);
      return false;
    }
    if (typeof Notification === 'undefined' || Notification.permission !== 'granted') {
      return false;
    }
    const sub = await getCurrentPushSubscription();
    if (!sub) return false;
    await persistBrowserSubscription(uid, sub);
    await registerBackgroundAuth(uid);
    return true;
  } catch {
    return false;
  }
}

export async function enableBackgroundPush(uid: string): Promise<{ subId: string }> {
  const env = getPushEnvironmentState();
  if (env.isIOS && !env.isStandalone) {
    throw new Error('On iPhone/iPad, tap Share -> Add to Home Screen first, then open the installed app to enable background push.');
  }
  if (!env.supported) {
    throw new Error('Background push notifications are not supported in this browser.');
  }

  let perm = Notification.permission;
  if (perm === 'default') {
    perm = await Notification.requestPermission();
  }
  if (perm !== 'granted') {
    throw new Error('Notification permission was not granted.');
  }

  const reg = await getReadyRegistration();
  if (!reg || !reg.pushManager) {
    throw new Error('Service worker is not active yet. Reload the app once and try again.');
  }

  const { publicKey } = await fetchVapidConfig();
  if (!publicKey) {
    throw new Error('VAPID public key is not configured on this deployment yet.');
  }

  const expectedKey = urlBase64ToUint8Array(publicKey);
  let sub = await reg.pushManager.getSubscription();
  const createdNewSub = !sub;

  // If existing subscription used an older applicationServerKey, replace it cleanly
  if (sub?.options?.applicationServerKey) {
    const currentKeyB64 = arrayBufferToBase64Url(sub.options.applicationServerKey);
    if (currentKeyB64 && currentKeyB64 !== publicKey) {
      await sub.unsubscribe().catch(() => {});
      sub = null;
    }
  }

  if (!sub) {
    sub = await reg.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: expectedKey,
    });
  }

  const subId = await persistBrowserSubscription(uid, sub);
  try {
    await registerBackgroundAuth(uid);
  } catch (err) {
    // Roll back partial opt-in so UI and Firestore never pretend background push is registered
    await deletePushSubscriptionFromCloud(uid, subId).catch(() => {});
    if (createdNewSub) {
      await sub.unsubscribe().catch(() => {});
    }
    throw err;
  }
  return { subId };
}

export async function disableBackgroundPush(uid: string): Promise<void> {
  const idToken = await getFirebaseIdToken();
  const sub = await getCurrentPushSubscription();
  const subId = sub ? await computeSubId(sub.endpoint) : '';

  if (sub) {
    await sub.unsubscribe().catch(() => {});
  }
  if (subId) {
    await deletePushSubscriptionFromCloud(uid, subId).catch(() => {});
  }

  if (!idToken) {
    writePendingUnregister({ uid, subId, reason: 'disabled', ts: Date.now() });
    throw new Error('Signed-in session missing; background cleanup will finish when you sign back in.');
  }

  const res = await postUnregisterWithRetry(idToken, {
    uid,
    subId,
    reason: 'disabled',
  });
  if (!res.ok) {
    writePendingUnregister({ uid, subId, reason: 'disabled', ts: Date.now() });
    throw new Error(
      'This device was unsubscribed, but the server could not be reached. Background cleanup will retry automatically when back online.'
    );
  }

  const pending = readPendingUnregister();
  if (pending && pending.uid === uid) {
    writePendingUnregister(null);
  }
}

export async function unregisterBackgroundOnSignOut(
  uid: string
): Promise<{ unregistered: boolean }> {
  const idToken = await getFirebaseIdToken();
  const sub = await getCurrentPushSubscription();
  const subId = sub ? await computeSubId(sub.endpoint) : '';

  if (sub) {
    await sub.unsubscribe().catch(() => {});
  }
  if (subId) {
    await deletePushSubscriptionFromCloud(uid, subId).catch(() => {});
  }

  if (!idToken) {
    writePendingUnregister({ uid, subId, reason: 'signout', ts: Date.now() });
    return { unregistered: false };
  }

  const res = await postUnregisterWithRetry(idToken, {
    uid,
    subId,
    reason: 'signout',
    unregisterAll: true,
  });

  if (!res.ok) {
    writePendingUnregister({ uid, subId, reason: 'signout', ts: Date.now() });
    return { unregistered: false };
  }

  const pending = readPendingUnregister();
  if (pending && pending.uid === uid) {
    writePendingUnregister(null);
  }
  return { unregistered: true };
}

export interface PushDeliveryAttempt {
  subId: string;
  status: number;
  ok: boolean;
  expired: boolean;
  error?: string;
}

export interface BackgroundPushTestResult {
  scheduled: boolean;
  delaySeconds: number;
  scheduledFor?: number;
  sent: number;
  failed: number;
  totalSubs: number;
  attempts?: PushDeliveryAttempt[];
  error?: string;
}

export interface PushTestResultDisplay {
  timestamp: number;
  totalSubs: number;
  sent: number;
  failed: number;
  attempts: PushDeliveryAttempt[];
  error?: string;
}

export async function fetchBackgroundPushTestStatus(): Promise<{ lastResult?: unknown } | null> {
  const token = await getFirebaseIdToken();
  if (!token) return null;
  try {
    const res = await fetch('/api/push/test/status', {
      headers: { Authorization: `Bearer ${token}` },
    });
    if (res.ok) {
      return (await res.json()) as { lastResult?: unknown };
    }
  } catch {
    // Ignore
  }
  return null;
}

export async function sendBackgroundPushTest(
  delaySeconds = 10
): Promise<BackgroundPushTestResult> {
  const token = await getFirebaseIdToken();
  if (!token) {
    throw new Error('Sign in required to send a background push test.');
  }

  let currentSubPayload: {
    subId: string;
    endpoint: string;
    p256dh: string;
    auth: string;
  } | undefined;
  try {
    const sub = await getCurrentPushSubscription();
    if (sub) {
      const p256dh = arrayBufferToBase64Url(sub.getKey('p256dh'));
      const auth = arrayBufferToBase64Url(sub.getKey('auth'));
      if (sub.endpoint && p256dh && auth) {
        currentSubPayload = {
          subId: await computeSubId(sub.endpoint),
          endpoint: sub.endpoint,
          p256dh,
          auth,
        };
      }
    }
  } catch {
    // Firestore subscription lookup will still be used server-side
  }

  const res = await fetch('/api/push/test', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      delaySeconds,
      subscription: currentSubPayload,
    }),
  });
  const payload = (await res.json().catch(() => ({}))) as {
    scheduled?: boolean;
    delaySeconds?: number;
    scheduledFor?: number;
    sent?: number;
    failed?: number;
    totalSubs?: number;
    attempts?: PushDeliveryAttempt[];
    error?: string;
  };
  if (!res.ok) {
    throw new Error(payload.error || `Push test failed (${res.status})`);
  }
  return {
    scheduled: Boolean(payload.scheduled),
    delaySeconds: Number(payload.delaySeconds) || 0,
    scheduledFor: payload.scheduledFor != null ? Number(payload.scheduledFor) : undefined,
    sent: Number(payload.sent) || 0,
    failed: Number(payload.failed) || 0,
    totalSubs: Number(payload.totalSubs) || 0,
    attempts: Array.isArray(payload.attempts) ? payload.attempts : undefined,
  };
}

export type AppPushNotificationType =
  | 'target'
  | 'all_hit'
  | 'unavailable'
  | 'won'
  | 'lost'
  | 'void'
  | 'weekly_review'
  | 'test';

export interface SendAppPushInput {
  type: AppPushNotificationType;
  title: string;
  body: string;
  url?: string;
  tag?: string;
  dedupeKey?: string;
  betId?: number;
  pid?: string;
  eid?: string;
  renotify?: boolean;
  ttlSeconds?: number;
}

export interface AppPushSendResult {
  ok: boolean;
  deduped?: boolean;
  sent: number;
  failed: number;
  totalSubs: number;
  attempts?: PushDeliveryAttempt[];
  error?: string;
}

export async function sendAppPushNotification(
  input: SendAppPushInput
): Promise<AppPushSendResult> {
  const token = await getFirebaseIdToken();
  if (!token) {
    return { ok: false, sent: 0, failed: 0, totalSubs: 0, error: 'Not signed in' };
  }

  let currentSubPayload: {
    subId: string;
    endpoint: string;
    p256dh: string;
    auth: string;
  } | undefined;
  try {
    const sub = await getCurrentPushSubscription();
    if (sub) {
      const p256dh = arrayBufferToBase64Url(sub.getKey('p256dh'));
      const auth = arrayBufferToBase64Url(sub.getKey('auth'));
      if (sub.endpoint && p256dh && auth) {
        currentSubPayload = {
          subId: await computeSubId(sub.endpoint),
          endpoint: sub.endpoint,
          p256dh,
          auth,
        };
      }
    }
  } catch {
    // Firestore subscription lookup will still be used server-side
  }

  try {
    const res = await fetchWithTimeout(
      '/api/push/send',
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          ...input,
          subscription: currentSubPayload,
        }),
      },
      8000
    );
    const payload = (await res.json().catch(() => ({}))) as {
      ok?: boolean;
      deduped?: boolean;
      sent?: number;
      failed?: number;
      totalSubs?: number;
      attempts?: PushDeliveryAttempt[];
      error?: string;
    };
    if (!res.ok) {
      return {
        ok: false,
        sent: 0,
        failed: 1,
        totalSubs: 0,
        error: payload.error || `Push send failed (${res.status})`,
      };
    }
    return {
      ok: Boolean(payload.ok),
      deduped: Boolean(payload.deduped),
      sent: Number(payload.sent) || 0,
      failed: Number(payload.failed) || 0,
      totalSubs: Number(payload.totalSubs) || 0,
      attempts: Array.isArray(payload.attempts) ? payload.attempts : undefined,
    };
  } catch (err) {
    return {
      ok: false,
      sent: 0,
      failed: 1,
      totalSubs: 0,
      error: err instanceof Error ? err.message : 'Push send failed',
    };
  }
}

export interface SwDiagnosticLogTestResult {
  ok: boolean;
  id?: number;
  error?: string;
  timestamp: number;
  controller: SwWorkerSlotInfo;
  activeWorker: SwWorkerSlotInfo;
  waitingWorker: SwWorkerSlotInfo;
  installingWorker: SwWorkerSlotInfo;
  registrationScope?: string;
  targetUsed: 'registration.active' | 'none';
  workerReceivedMessage: boolean;
  idbWritten: boolean;
  responseReturned: boolean;
  swVersion?: string;
  expectedSwVersion: string;
  roundTripMs?: number;
}

export async function forceServiceWorkerUpdate(): Promise<{
  ok: boolean;
  message: string;
}> {
  if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) {
    return { ok: false, message: 'Service Worker API is not supported.' };
  }
  const reg = await getReadyRegistration();
  if (!reg) {
    return { ok: false, message: 'No Service Worker registration found for this origin.' };
  }
  try {
    await reg.update();
    if (reg.waiting) {
      reg.waiting.postMessage({ type: 'SKIP_WAITING' });
      await new Promise((r) => setTimeout(r, 800));
      return {
        ok: true,
        message: 'Found a waiting Service Worker and sent SKIP_WAITING. Re-run Test SW Logger or reload once.',
      };
    }
    if (reg.installing) {
      const installing = reg.installing;
      const finalState = await new Promise<string>((resolve) => {
        const timer = window.setTimeout(() => resolve(installing.state), 2500);
        installing.addEventListener('statechange', () => {
          if (installing.state === 'activated' || installing.state === 'installed' || installing.state === 'redundant') {
            window.clearTimeout(timer);
            resolve(installing.state);
          }
        });
      });
      if (finalState === 'installed') {
        try {
          installing.postMessage({ type: 'SKIP_WAITING' });
        } catch {
          // Ignore if already activating
        }
        await new Promise((r) => setTimeout(r, 500));
      }
      return {
        ok: true,
        message: `New Service Worker downloaded (state: ${finalState}). Re-run Test SW Logger now.`,
      };
    }
    return {
      ok: true,
      message: 'Checked /sw.js for updates; registration.active is already the latest worker served to this PWA.',
    };
  } catch (err) {
    return {
      ok: false,
      message: err instanceof Error ? err.message : 'Service Worker update check failed.',
    };
  }
}

export async function testSwDiagnosticLogging(): Promise<SwDiagnosticLogTestResult> {
  const startedAt = Date.now();
  const emptySlot: SwWorkerSlotInfo = { present: false };

  if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) {
    return {
      ok: false,
      error: 'Service Worker API is not supported in this context.',
      timestamp: startedAt,
      controller: emptySlot,
      activeWorker: emptySlot,
      waitingWorker: emptySlot,
      installingWorker: emptySlot,
      targetUsed: 'none',
      workerReceivedMessage: false,
      idbWritten: false,
      responseReturned: false,
      expectedSwVersion: SW_DIAG_VERSION,
    };
  }

  let reg = await getReadyRegistration();
  if (!reg) {
    const allRegs = await navigator.serviceWorker.getRegistrations().catch(() => []);
    reg = allRegs[0] ?? null;
  }

  const controllerSlot = describeWorkerSlot(navigator.serviceWorker.controller);
  const activeSlot = describeWorkerSlot(reg?.active);
  const waitingSlot = describeWorkerSlot(reg?.waiting);
  const installingSlot = describeWorkerSlot(reg?.installing);
  const activeWorker = reg?.active || null;

  if (!reg || !activeWorker) {
    return {
      ok: false,
      error: !reg
        ? 'No ServiceWorkerRegistration exists for this page.'
        : `registration.active is null (controller: ${controllerSlot.present ? controllerSlot.state : 'null'}, waiting: ${waitingSlot.present ? waitingSlot.state : 'none'}, installing: ${installingSlot.present ? installingSlot.state : 'none'}).`,
      timestamp: startedAt,
      controller: controllerSlot,
      activeWorker: activeSlot,
      waitingWorker: waitingSlot,
      installingWorker: installingSlot,
      registrationScope: reg?.scope,
      targetUsed: 'none',
      workerReceivedMessage: false,
      idbWritten: false,
      responseReturned: false,
      expectedSwVersion: SW_DIAG_VERSION,
    };
  }

  const requestId = `diag_${startedAt}_${Math.random().toString(36).slice(2, 8)}`;

  return await new Promise<SwDiagnosticLogTestResult>((resolve) => {
    let settled = false;
    let workerReceivedMessage = false;
    let swVersion: string | undefined;
    const channel = typeof MessageChannel !== 'undefined' ? new MessageChannel() : null;

    const cleanup = () => {
      window.clearTimeout(timer);
      navigator.serviceWorker.removeEventListener('message', onSwMessage);
      if (channel) {
        channel.port1.onmessage = null;
        try {
          channel.port1.close();
        } catch {
          // Ignore
        }
      }
    };

    const finish = (result: SwDiagnosticLogTestResult) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(result);
    };

    const handlePayload = (raw: unknown) => {
      if (!raw || typeof raw !== 'object') return;
      const data = raw as {
        type?: string;
        requestId?: string;
        ok?: boolean;
        id?: number;
        error?: string;
        timestamp?: number;
        swVersion?: string;
        workerReceived?: boolean;
        idbWritten?: boolean;
      };
      if (data.requestId !== requestId) return;

      if (data.type === 'DIAG_LOG_TEST_ACK') {
        workerReceivedMessage = true;
        if (typeof data.swVersion === 'string') swVersion = data.swVersion;
        return;
      }

      if (data.type !== 'DIAG_LOG_TEST_RESULT') return;

      workerReceivedMessage = true;
      if (typeof data.swVersion === 'string') swVersion = data.swVersion;
      const idbWritten = Boolean(data.idbWritten ?? data.ok);

      finish({
        ok: Boolean(data.ok),
        id: typeof data.id === 'number' ? data.id : undefined,
        error: typeof data.error === 'string' ? data.error : undefined,
        timestamp: Number(data.timestamp) || Date.now(),
        controller: controllerSlot,
        activeWorker: activeSlot,
        waitingWorker: waitingSlot,
        installingWorker: installingSlot,
        registrationScope: reg.scope,
        targetUsed: 'registration.active',
        workerReceivedMessage: true,
        idbWritten,
        responseReturned: true,
        swVersion,
        expectedSwVersion: SW_DIAG_VERSION,
        roundTripMs: Date.now() - startedAt,
      });
    };

    const onSwMessage = (event: MessageEvent) => handlePayload(event.data);
    navigator.serviceWorker.addEventListener('message', onSwMessage);

    if (channel) {
      channel.port1.onmessage = (event) => handlePayload(event.data);
      if (typeof channel.port1.start === 'function') {
        channel.port1.start();
      }
    }

    const timer = window.setTimeout(() => {
      const controllerNote = controllerSlot.present
        ? `controller=${controllerSlot.scriptPath || controllerSlot.scriptURL} (${controllerSlot.state})`
        : 'controller=null';
      const activeNote = `active=${activeSlot.scriptPath || activeSlot.scriptURL} (${activeSlot.state})`;
      const waitingNote = waitingSlot.present
        ? `, waiting=${waitingSlot.scriptPath || waitingSlot.scriptURL} (${waitingSlot.state})`
        : '';

      const detailedError = workerReceivedMessage
        ? `Service Worker (${swVersion || 'unknown version'}) received DIAG_LOG_TEST via registration.active, but IndexedDB write did not return a completion response within 8000ms (${controllerNote}; ${activeNote}${waitingNote}).`
        : `Sent DIAG_LOG_TEST to registration.active (${activeNote}; ${controllerNote}${waitingNote}), but received neither ACK nor result within 8000ms. This indicates the currently active /sw.js in the iPhone PWA is an older cached build without DIAG_LOG_TEST, or WebKit suspended the worker before delivering the message. Tap "Check SW Update" above to inspect/update /sw.js.`;

      finish({
        ok: false,
        error: detailedError,
        timestamp: Date.now(),
        controller: controllerSlot,
        activeWorker: activeSlot,
        waitingWorker: waitingSlot,
        installingWorker: installingSlot,
        registrationScope: reg.scope,
        targetUsed: 'registration.active',
        workerReceivedMessage,
        idbWritten: false,
        responseReturned: false,
        swVersion,
        expectedSwVersion: SW_DIAG_VERSION,
        roundTripMs: Date.now() - startedAt,
      });
    }, 8000);

    try {
      if (channel) {
        activeWorker.postMessage({ type: 'DIAG_LOG_TEST', requestId }, [channel.port2]);
      } else {
        activeWorker.postMessage({ type: 'DIAG_LOG_TEST', requestId });
      }
    } catch (err) {
      finish({
        ok: false,
        error: `postMessage to registration.active threw: ${err instanceof Error ? err.message : String(err)}`,
        timestamp: Date.now(),
        controller: controllerSlot,
        activeWorker: activeSlot,
        waitingWorker: waitingSlot,
        installingWorker: installingSlot,
        registrationScope: reg.scope,
        targetUsed: 'registration.active',
        workerReceivedMessage: false,
        idbWritten: false,
        responseReturned: false,
        expectedSwVersion: SW_DIAG_VERSION,
        roundTripMs: Date.now() - startedAt,
      });
    }
  });
}


