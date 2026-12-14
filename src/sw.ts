import { cacheNames, clientsClaim } from 'workbox-core';
import { CacheableResponsePlugin } from 'workbox-cacheable-response';
import { ExpirationPlugin } from 'workbox-expiration';
import { cleanupOutdatedCaches, createHandlerBoundToURL, precacheAndRoute, type PrecacheEntry } from 'workbox-precaching';
import { NavigationRoute, registerRoute } from 'workbox-routing';
import { CacheFirst } from 'workbox-strategies';
import {
  recordFallbackSwDiagnostic,
  recordPushDiagnostic,
  SW_DIAG_VERSION,
} from './lib/pushDiagnostics';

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
  data?: { type?: string; requestId?: string };
  ports?: readonly MessagePort[];
  source?: { postMessage(message: unknown): void } | null;
}

interface SwGlobalScope {
  location: Location;
  skipWaiting(): Promise<void>;
  clients: {
    matchAll(options?: { type?: 'window' | 'worker' | 'sharedworker' | 'all'; includeUncontrolled?: boolean }): Promise<SwWindowClient[]>;
    openWindow(url: string): Promise<SwWindowClient | null>;
  };
  registration: ServiceWorkerRegistration;
  addEventListener(type: 'install', listener: (event: SwExtendableEvent) => void): void;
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

swSelf.addEventListener('install', (event) => {
  event.waitUntil(swSelf.skipWaiting());
});

async function broadcastToWindowClients(message: unknown): Promise<void> {
  try {
    const clients = await swSelf.clients.matchAll({
      type: 'window',
      includeUncontrolled: true,
    });
    for (const client of clients) {
      client.postMessage(message);
    }
  } catch {
    // Ignore client broadcast errors when no window clients are reachable
  }
}

function replyToMessageSender(
  replyPort: MessagePort | null,
  source: { postMessage(message: unknown): void } | null | undefined,
  payload: unknown
): void {
  if (replyPort) {
    try {
      replyPort.postMessage(payload);
    } catch {
      // Ignore port errors and fall back to source/broadcast
    }
  }
  if (source && typeof source.postMessage === 'function') {
    try {
      source.postMessage(payload);
    } catch {
      // Ignore source errors
    }
  }
}

swSelf.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'SKIP_WAITING') {
    void swSelf.skipWaiting();
    return;
  }

  if (event.data && event.data.type === 'DIAG_PING') {
    const requestId = typeof event.data.requestId === 'string' ? event.data.requestId : '';
    const replyPort = event.ports && event.ports.length > 0 ? event.ports[0] : null;
    const pingPayload = {
      type: 'DIAG_PING_RESULT',
      requestId,
      swVersion: SW_DIAG_VERSION,
      timestamp: Date.now(),
    };
    replyToMessageSender(replyPort, event.source, pingPayload);
    event.waitUntil(broadcastToWindowClients(pingPayload));
    return;
  }

  if (event.data && event.data.type === 'DIAG_LOG_TEST') {
    const requestId = typeof event.data.requestId === 'string' ? event.data.requestId : '';
    const replyPort = event.ports && event.ports.length > 0 ? event.ports[0] : null;
    const source = event.source;
    const receivedAt = Date.now();

    // Send immediate ACK before touching IndexedDB so client knows SW received the message
    const ackPayload = {
      type: 'DIAG_LOG_TEST_ACK',
      requestId,
      swVersion: SW_DIAG_VERSION,
      receivedAt,
    };
    replyToMessageSender(replyPort, source, ackPayload);

    event.waitUntil(
      (async () => {
        await broadcastToWindowClients(ackPayload);

        let res: { ok: boolean; id?: number; error?: string };
        try {
          res = await recordPushDiagnostic({
            timestamp: receivedAt,
            dateStr: new Date(receivedAt).toISOString(),
            source: 'sw_message_test',
            hasData: true,
            dataType: 'json',
            parseSuccess: true,
            title: `[SW Log Test] IndexedDB write verified (${SW_DIAG_VERSION})`,
            bodyPreview: 'Diagnostic write triggered by SW message event (no push sent).',
            showNotificationCalled: false,
            showNotificationSuccess: false,
          });
        } catch (err) {
          res = {
            ok: false,
            error: err instanceof Error ? `${err.name}: ${err.message}` : String(err),
          };
        }

        if (!res.ok) {
          await recordFallbackSwDiagnostic({
            timestamp: receivedAt,
            dateStr: new Date(receivedAt).toISOString(),
            source: 'sw_message_test',
            stage: 'message_test_write',
            title: '[SW Log Test]',
            idbOk: false,
            idbError: res.error,
          });
        }

        const replyPayload = {
          type: 'DIAG_LOG_TEST_RESULT',
          requestId,
          workerReceived: true,
          swVersion: SW_DIAG_VERSION,
          idbWritten: res.ok,
          ok: res.ok,
          id: res.id,
          error: res.error,
          timestamp: Date.now(),
        };
        replyToMessageSender(replyPort, source, replyPayload);
        await broadcastToWindowClients(replyPayload);
      })()
    );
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

function safeAssetUrl(rawPath: string | undefined, fallbackPath: string): string {
  try {
    const parsed = new URL(rawPath || fallbackPath, swSelf.location.origin);
    if (parsed.origin !== swSelf.location.origin) {
      return new URL(fallbackPath, swSelf.location.origin).href;
    }
    return parsed.href;
  } catch {
    return new URL(fallbackPath, swSelf.location.origin).href;
  }
}

swSelf.addEventListener('push', (event) => {
  event.waitUntil(
    (async () => {
      const receivedAt = Date.now();
      let title = 'Leg Picker';
      let showSuccess = false;
      let fallbackSuccess = false;
      let showError = '';
      let fallbackError = '';
      let diagErrors: string[] = [];

      try {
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

        title = payload.title || 'Leg Picker';
        const body = payload.body || 'Tap to view your saved bets in Leg Picker.';
        const url = payload.url || '/?tab=bets';

        const iconUrl = safeAssetUrl(payload.icon, '/pwa-192x192.png');
        const badgeUrl = safeAssetUrl(payload.badge, '/pwa-192x192.png');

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

        // 1. Log push receipt immediately into IndexedDB
        const receiptLog = await recordPushDiagnostic({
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
        });

        if (!receiptLog.ok) {
          const errMsg = `Receipt IDB write failed: ${receiptLog.error || 'unknown error'}`;
          diagErrors.push(errMsg);
          await recordFallbackSwDiagnostic({
            timestamp: receivedAt,
            dateStr: new Date(receivedAt).toISOString(),
            source: 'sw_push_event',
            stage: 'receipt',
            title,
            idbOk: false,
            idbError: errMsg,
          });
        }

        let fallbackAttempted = false;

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
        const resultTs = Date.now();
        const finalLog = await recordPushDiagnostic({
          timestamp: resultTs,
          dateStr: new Date(resultTs).toISOString(),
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
        });

        if (!finalLog.ok) {
          const errMsg = `Result IDB write failed: ${finalLog.error || 'unknown error'}`;
          diagErrors.push(errMsg);
          await recordFallbackSwDiagnostic({
            timestamp: resultTs,
            dateStr: new Date(resultTs).toISOString(),
            source: 'sw_push_event',
            stage: 'display_result',
            title,
            showSuccess: showSuccess || fallbackSuccess,
            showError: showError || fallbackError || undefined,
            idbOk: false,
            idbError: errMsg,
          });
        }
      } catch (unexpectedErr) {
        const msg = unexpectedErr instanceof Error ? `${unexpectedErr.name}: ${unexpectedErr.message}` : String(unexpectedErr);
        diagErrors.push(`Push handler error: ${msg}`);
        await recordFallbackSwDiagnostic({
          timestamp: Date.now(),
          dateStr: new Date().toISOString(),
          source: 'sw_push_event',
          stage: 'unexpected_error',
          title,
          showSuccess: showSuccess || fallbackSuccess,
          showError: msg,
          idbOk: false,
          idbError: msg,
        });
      }

      // 3. Report push event & any IndexedDB logging failure to open window clients
      await broadcastToWindowClients({
        type: 'SW_PUSH_EVENT_DIAGNOSTIC',
        timestamp: receivedAt,
        title,
        showSuccess: showSuccess || fallbackSuccess,
        error: showError || fallbackError || undefined,
        diagLogOk: diagErrors.length === 0,
        diagLogError: diagErrors.length > 0 ? diagErrors.join(' | ') : undefined,
      });
    })()
  );
});

swSelf.addEventListener('notificationclick', (event) => {
  event.notification.close();

  const data = event.notification.data || {};
  const rawUrl = typeof data.url === 'string' && data.url ? data.url : '/?tab=bets';
  let targetUrl = new URL('/?tab=bets', swSelf.location.origin).href;
  try {
    const parsed = new URL(rawUrl, swSelf.location.origin);
    if (parsed.origin === swSelf.location.origin) {
      targetUrl = parsed.href;
    }
  } catch {
    // keep safe fallback
  }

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
