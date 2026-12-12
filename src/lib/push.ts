import {
  deletePushSubscriptionFromCloud,
  getFirebaseIdToken,
  savePushSubscriptionToCloud,
} from './firebase';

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

async function computeSubId(endpoint: string): Promise<string> {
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

export async function syncExistingPushSubscription(uid: string): Promise<boolean> {
  try {
    const sub = await getCurrentPushSubscription();
    if (!sub) return false;
    await persistBrowserSubscription(uid, sub);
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
  return { subId };
}

export async function disableBackgroundPush(uid: string): Promise<void> {
  const sub = await getCurrentPushSubscription();
  if (!sub) return;
  const subId = await computeSubId(sub.endpoint);
  await sub.unsubscribe().catch(() => {});
  await deletePushSubscriptionFromCloud(uid, subId);
}

export interface BackgroundPushTestResult {
  scheduled: boolean;
  delaySeconds: number;
  scheduledFor?: number;
  sent: number;
  failed: number;
  totalSubs: number;
}

export async function sendBackgroundPushTest(
  delaySeconds = 60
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
  };
}
