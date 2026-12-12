import {
  deletePushSubscriptionFromCloud,
  getFirebaseIdToken,
  getFirebaseRefreshTokenForBackgroundPush,
  savePushSubscriptionToCloud,
} from './firebase';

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
  getPushDiagnostics,
  type PushDiagnosticEvent,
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

export interface ClientPushDiagnosticsInfo {
  isIOS: boolean;
  isStandalone: boolean;
  notificationPermission: NotificationPermission | 'unsupported';
  serviceWorkerSupported: boolean;
  pushManagerSupported: boolean;
  activeServiceWorker: boolean;
  serviceWorkerScope?: string;
  hasSubscription: boolean;
  subId?: string;
  endpointHost?: string;
  maskedEndpoint?: string;
  hasP256dh?: boolean;
  hasAuth?: boolean;
}

export async function inspectClientPushDiagnostics(): Promise<ClientPushDiagnosticsInfo> {
  const env = getPushEnvironmentState();
  const reg = await getReadyRegistration();
  let sub: PushSubscription | null = null;
  try {
    sub = reg?.pushManager ? await reg.pushManager.getSubscription() : null;
  } catch {
    sub = null;
  }

  let subId = '';
  let endpointHost = '';
  let maskedEndpoint = '';
  let hasP256dh = false;
  let hasAuth = false;

  if (sub) {
    subId = await computeSubId(sub.endpoint);
    try {
      const u = new URL(sub.endpoint);
      endpointHost = u.hostname;
      const endPart = sub.endpoint.slice(-10);
      maskedEndpoint = `https://${u.hostname}/...${endPart}`;
    } catch {
      maskedEndpoint = 'https://...';
    }
    hasP256dh = Boolean(sub.getKey('p256dh'));
    hasAuth = Boolean(sub.getKey('auth'));
  }

  return {
    isIOS: env.isIOS,
    isStandalone: env.isStandalone,
    notificationPermission: env.permission,
    serviceWorkerSupported: typeof navigator !== 'undefined' && 'serviceWorker' in navigator,
    pushManagerSupported: typeof window !== 'undefined' && 'PushManager' in window,
    activeServiceWorker: Boolean(reg?.active),
    serviceWorkerScope: reg?.scope,
    hasSubscription: Boolean(sub),
    subId: subId || undefined,
    endpointHost: endpointHost || undefined,
    maskedEndpoint: maskedEndpoint || undefined,
    hasP256dh,
    hasAuth,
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
