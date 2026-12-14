import { hasAlerted, isAlertsOn } from './storage';

let audioCtx: AudioContext | null = null;

export function resumeAudioContext(): void {
  try {
    const Ctor =
      window.AudioContext ||
      (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    if (!Ctor) return;
    if (!audioCtx) audioCtx = new Ctor();
    if (audioCtx.state === 'suspended') {
      void Promise.resolve(audioCtx.resume()).catch(() => {});
    }
  } catch {
    // ignore
  }
}

export function playBeep(): void {
  try {
    const Ctor =
      window.AudioContext ||
      (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    if (!Ctor) return;
    const c = audioCtx || (audioCtx = new Ctor());
    const o = c.createOscillator();
    const g = c.createGain();
    o.connect(g);
    g.connect(c.destination);
    o.frequency.value = 880;
    g.gain.value = 0.08;
    o.start();
    o.stop(c.currentTime + 0.18);
  } catch {
    // ignore
  }
}

export function clearAppBadge(): void {
  try {
    const nav = navigator as Navigator & { clearAppBadge?: () => Promise<void> };
    if (typeof nav.clearAppBadge === 'function') {
      void Promise.resolve(nav.clearAppBadge()).catch(() => {});
    }
  } catch {
    // ignore
  }
}

export function setAppBadge(count = 1): void {
  try {
    const nav = navigator as Navigator & { setAppBadge?: (n: number) => Promise<void> };
    if (typeof nav.setAppBadge === 'function') {
      void Promise.resolve(nav.setAppBadge(count)).catch(() => {});
    }
  } catch {
    // ignore
  }
}

export async function sendBrowserNotification(title: string, body: string): Promise<boolean> {
  try {
    if (!('Notification' in window) || Notification.permission !== 'granted') {
      return false;
    }
    const opts = {
      body,
      icon: '/pwa-192x192.png',
      tag: title + body,
    };

    if ('serviceWorker' in navigator && navigator.serviceWorker) {
      try {
        const reg = await Promise.race([
          navigator.serviceWorker.ready,
          new Promise<null>((resolve) => setTimeout(() => resolve(null), 1000)),
        ]);
        if (reg && typeof reg.showNotification === 'function') {
          await reg.showNotification(title, opts);
          return true;
        }
      } catch {
        // fall through to window.Notification
      }
    }

    try {
      new Notification(title, opts);
      return true;
    } catch {
      return false;
    }
  } catch {
    return false;
  }
}

export interface TriggerAlertOptions {
  enabled?: boolean;
  useWebPush?: boolean;
  dispatchPush?: () => Promise<{ sent?: number; deduped?: boolean } | void>;
}

export function triggerAlert(
  dedupeKey: string | null,
  title: string,
  body: string,
  kind: 'ok' | 'bad',
  onBanner: (title: string, body: string, kind: 'ok' | 'bad') => void,
  options?: TriggerAlertOptions
): void {
  if (options?.enabled === false) return;
  if (dedupeKey && hasAlerted(dedupeKey)) return;

  const inAppAlertsOn = isAlertsOn();
  if (inAppAlertsOn) {
    onBanner(title, body, kind);
    playBeep();
    setAppBadge(1);
  }

  if (options?.useWebPush && options.dispatchPush) {
    void Promise.resolve(options.dispatchPush())
      .then((res) => {
        if ((!res || (!res.sent && !res.deduped)) && inAppAlertsOn) {
          void sendBrowserNotification(title, body);
        }
      })
      .catch(() => {
        if (inAppAlertsOn) {
          void sendBrowserNotification(title, body);
        }
      });
    return;
  }

  if (inAppAlertsOn) {
    void sendBrowserNotification(title, body);
  }
}
