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

import { recordPushDiagnostic } from './lib/pushDiagnostics';

swSelf.addEventListener('push', (event) => {
  event.waitUntil(
    (async () => {
      const receivedAt = Date.now();
      let payload: PushNotificationPayload = {};
      let parseSuccess = false;
      let dataType: 'json' | 'text' | 'empty' = 'empty';

      if (event.data) {
        dataType = 'text';
        try {
          const parsed = event.data.json();
          if (parsed && typeof parsed === 'object') {
            payload = parsed as PushNotificationPayload;
            parseSuccess = true;
            dataType = 'json';
          }
        } catch {
          try {
            payload = { body: event.data.text() };
            dataType = 'text';
          } catch {
            payload = {};
          }
        }
      }

      const title = payload.title || 'Leg Picker';
      const body = payload.body || 'Tap to view your saved bets in Leg Picker.';
      const url = payload.url || '/?tab=bets';

      const iconUrl = new URL(payload.icon || '/pwa-192x192.png', swSelf.location.origin).href;
      const badgeUrl = new URL(payload.badge || '/pwa-192x192.png', swSelf.location.origin).href;

      const options: NotificationOptions & { renotify?: boolean } = {
        body,
        icon: iconUrl,
        badge: badgeUrl,
        tag: payload.tag || `${payload.type || 'lp'}-${payload.betId || 'general'}-${payload.pid || ''}`,
        data: {
          url,
          betId: payload.betId,
          pid: payload.pid,
          eid: payload.eid,
          type: payload.type,
        },
      };

      if (typeof payload.renotify === 'boolean') {
        options.renotify = payload.renotify;
      }

      let showSuccess = false;
      let showError = '';
      let fallbackAttempted = false;
      let fallbackSuccess = false;
      let fallbackError = '';

      // 1. Log push receipt immediately into IndexedDB
      await recordPushDiagnostic({
        timestamp: receivedAt,
        dateStr: new Date(receivedAt).toISOString(),
        source: 'sw_push_event',
        hasData: Boolean(event.data),
        dataType,
        parseSuccess,
        title: `[Received] ${title}`,
        bodyPreview: (body || 'Handler entered').slice(0, 100),
        tag: options.tag,
        showNotificationCalled: false,
        showNotificationSuccess: false,
      }).catch(() => {});

      try {
        await swSelf.registration.showNotification(title, options);
        showSuccess = true;
      } catch (err) {
        showSuccess = false;
        showError = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
        console.error('showNotification primary call failed:', showError);

        // Fallback: try minimal notification options (strip icon/badge/tag/renotify)
        fallbackAttempted = true;
        try {
          await swSelf.registration.showNotification(title, {
            body,
            data: { url },
          });
          fallbackSuccess = true;
        } catch (fbErr) {
          fallbackSuccess = false;
          fallbackError = fbErr instanceof Error ? `${fbErr.name}: ${fbErr.message}` : String(fbErr);
          console.error('showNotification minimal fallback failed:', fallbackError);
        }
      }

      // 2. Record display result into IndexedDB
      await recordPushDiagnostic({
        timestamp: Date.now(),
        dateStr: new Date().toISOString(),
        source: 'sw_push_event',
        hasData: Boolean(event.data),
        dataType,
        parseSuccess,
        title,
        bodyPreview: body.slice(0, 100),
        tag: options.tag,
        showNotificationCalled: true,
        showNotificationSuccess: showSuccess,
        showNotificationError: showError || undefined,
        fallbackAttempted,
        fallbackSuccess,
        fallbackError: fallbackError || undefined,
      }).catch(() => {});

      // Notify any currently open window clients
      try {
        const clients = await swSelf.clients.matchAll({ type: 'window' });
        for (const client of clients) {
          client.postMessage({
            type: 'SW_PUSH_EVENT_DIAGNOSTIC',
            timestamp: receivedAt,
            title,
            showSuccess: showSuccess || fallbackSuccess,
            error: showError || fallbackError || undefined,
          });
        }
      } catch {
        // Ignore client message errors
      }
    })()
  );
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
