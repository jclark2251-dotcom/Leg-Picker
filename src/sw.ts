import { cacheNames, clientsClaim } from 'workbox-core';
import { CacheableResponsePlugin } from 'workbox-cacheable-response';
import { ExpirationPlugin } from 'workbox-expiration';
import { cleanupOutdatedCaches, createHandlerBoundToURL, precacheAndRoute, type PrecacheEntry } from 'workbox-precaching';
import { NavigationRoute, registerRoute } from 'workbox-routing';
import { CacheFirst } from 'workbox-strategies';

interface SwWindowClient {
  url: string;
  focused?: boolean;
  focus(): Promise<SwWindowClient>;
  navigate?(url: string): Promise<SwWindowClient | null>;
  postMessage(message: unknown): void;
}

interface SwNotificationData {
  url?: string;
  betId?: number | string;
  pid?: string;
  eid?: string;
  type?: string;
}

interface SwExtendableEvent extends Event {
  waitUntil(f: Promise<unknown>): void;
}

interface SwPushEvent extends SwExtendableEvent {
  data?: {
    json(): unknown;
    text(): string;
  } | null;
}

interface SwNotificationClickEvent extends SwExtendableEvent {
  action: string;
  notification: Notification & {
    data?: SwNotificationData;
    close(): void;
  };
}

interface SwExtendableMessageEvent extends SwExtendableEvent {
  data?: { type?: string };
}

interface SwGlobalScope {
  location: Location;
  skipWaiting(): Promise<void>;
  clients: {
    matchAll(options?: { type?: 'window' | 'worker' | 'sharedworker' | 'all'; includeUncontrolled?: boolean }): Promise<SwWindowClient[]>;
    openWindow(url: string): Promise<SwWindowClient | null>;
  };
  registration: ServiceWorkerRegistration;
  addEventListener(type: 'message', listener: (event: SwExtendableMessageEvent) => void): void;
  addEventListener(type: 'push', listener: (event: SwPushEvent) => void): void;
  addEventListener(type: 'notificationclick', listener: (event: SwNotificationClickEvent) => void): void;
}

declare global {
  interface Window {
    __WB_MANIFEST: Array<PrecacheEntry | string>;
  }
}

const swSelf = self as unknown as SwGlobalScope;

// Preserve VitePWA registerType: 'autoUpdate' behavior
void swSelf.skipWaiting();
clientsClaim();

swSelf.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'SKIP_WAITING') {
    void swSelf.skipWaiting();
  }
});

cleanupOutdatedCaches();
precacheAndRoute(self.__WB_MANIFEST);

// SPA navigation fallback, preserving /api/ exclusion
try {
  registerRoute(
    new NavigationRoute(createHandlerBoundToURL('/index.html'), {
      denylist: [/^\/api\//],
    })
  );
} catch {
  // Ignore when index.html isn't in manifest (e.g. dev mode)
}

registerRoute(
  ({ url }) => /^https:\/\/fonts\.googleapis\.com$/i.test(url.origin),
  new CacheFirst({
    cacheName: 'google-fonts-cache',
    plugins: [
      new ExpirationPlugin({
        maxEntries: 10,
        maxAgeSeconds: 60 * 60 * 24 * 365,
      }),
      new CacheableResponsePlugin({
        statuses: [0, 200],
      }),
    ],
  })
);

registerRoute(
  ({ url }) => /^https:\/\/fonts\.gstatic\.com$/i.test(url.origin),
  new CacheFirst({
    cacheName: 'gstatic-fonts-cache',
    plugins: [
      new ExpirationPlugin({
        maxEntries: 10,
        maxAgeSeconds: 60 * 60 * 24 * 365,
      }),
      new CacheableResponsePlugin({
        statuses: [0, 200],
      }),
    ],
  })
);

interface PushNotificationPayload {
  title?: string;
  body?: string;
  icon?: string;
  badge?: string;
  tag?: string;
  url?: string;
  betId?: number | string;
  pid?: string;
  eid?: string;
  type?: string;
  renotify?: boolean;
}

swSelf.addEventListener('push', (event) => {
  let payload: PushNotificationPayload = {};
  if (event.data) {
    try {
      const parsed = event.data.json();
      if (parsed && typeof parsed === 'object') {
        payload = parsed as PushNotificationPayload;
      }
    } catch {
      try {
        payload = { body: event.data.text() };
      } catch {
        payload = {};
      }
    }
  }

  const title = payload.title || 'Leg Picker';
  const body = payload.body || 'Tap to view your saved bets in Leg Picker.';
  const url = payload.url || '/?tab=bets';

  const options: NotificationOptions & { renotify?: boolean } = {
    body,
    icon: payload.icon || '/pwa-192x192.png',
    badge: payload.badge || '/pwa-192x192.png',
    tag: payload.tag || `${payload.type || 'lp'}-${payload.betId || 'general'}-${payload.pid || ''}`,
    renotify: Boolean(payload.renotify),
    data: {
      url,
      betId: payload.betId,
      pid: payload.pid,
      eid: payload.eid,
      type: payload.type,
    },
  };

  event.waitUntil(swSelf.registration.showNotification(title, options));
});

swSelf.addEventListener('notificationclick', (event) => {
  event.notification.close();

  const data = event.notification.data || {};
  const rawUrl = typeof data.url === 'string' && data.url ? data.url : '/?tab=bets';
  const targetUrl = new URL(rawUrl, swSelf.location.origin).href;

  event.waitUntil(
    (async () => {
      const windowClients = await swSelf.clients.matchAll({
        type: 'window',
        includeUncontrolled: true,
      });

      for (const client of windowClients) {
        if (client.url.startsWith(swSelf.location.origin)) {
          await client.focus();
          client.postMessage({
            type: 'NOTIFICATION_CLICK',
            url: targetUrl,
            betId: data.betId,
            pid: data.pid,
            eid: data.eid,
            notifType: data.type,
          });
          return;
        }
      }

      if (typeof swSelf.clients.openWindow === 'function') {
        await swSelf.clients.openWindow(targetUrl);
      }
    })()
  );
});

// Keep cacheNames imported cleanly so tree-shaking doesn't strip Workbox core defaults
void cacheNames;
