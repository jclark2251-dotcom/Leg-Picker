export interface PushDiagnosticEvent {
  id?: number;
  timestamp: number;
  dateStr: string;
  source: 'sw_push_event' | 'sw_notification_click' | 'client_check';
  hasData: boolean;
  dataType?: 'json' | 'text' | 'empty';
  parseSuccess: boolean;
  title?: string;
  bodyPreview?: string;
  tag?: string;
  showNotificationCalled: boolean;
  showNotificationSuccess: boolean;
  showNotificationError?: string;
  fallbackAttempted?: boolean;
  fallbackSuccess?: boolean;
  fallbackError?: string;
}

const DB_NAME = 'lp_push_diag_db';
const DB_VERSION = 1;
const STORE_NAME = 'events';

function openDiagDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      reject(new Error('IndexedDB not supported in this environment'));
      return;
    }
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        db.createObjectStore(STORE_NAME, { keyPath: 'id', autoIncrement: true });
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error || new Error('Failed to open IndexedDB'));
  });
}

export async function recordPushDiagnostic(
  event: Omit<PushDiagnosticEvent, 'id'>
): Promise<void> {
  try {
    const db = await openDiagDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      const store = tx.objectStore(STORE_NAME);
      const req = store.add(event);
      req.onsuccess = () => resolve();
      req.onerror = () => reject(req.error);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });

    // Prune old records beyond 30 to conserve storage
    await new Promise<void>((resolve) => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      const store = tx.objectStore(STORE_NAME);
      const countReq = store.count();
      countReq.onsuccess = () => {
        const count = countReq.result;
        if (count > 30) {
          const openCursor = store.openCursor();
          let deleted = 0;
          const toDelete = count - 30;
          openCursor.onsuccess = () => {
            const cursor = openCursor.result;
            if (cursor && deleted < toDelete) {
              cursor.delete();
              deleted++;
              cursor.continue();
            }
          };
        }
      };
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    });
  } catch (err) {
    // Non-fatal: diagnostics should never break push delivery
    console.warn('Failed to record push diagnostic:', err);
  }
}

export async function getPushDiagnostics(limitCount = 20): Promise<PushDiagnosticEvent[]> {
  try {
    const db = await openDiagDb();
    return await new Promise<PushDiagnosticEvent[]>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const store = tx.objectStore(STORE_NAME);
      const req = store.getAll();
      req.onsuccess = () => {
        const list = (req.result || []) as PushDiagnosticEvent[];
        list.sort((a, b) => b.timestamp - a.timestamp);
        resolve(list.slice(0, limitCount));
      };
      req.onerror = () => reject(req.error);
    });
  } catch {
    return [];
  }
}

export async function clearPushDiagnostics(): Promise<void> {
  try {
    const db = await openDiagDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      const store = tx.objectStore(STORE_NAME);
      const req = store.clear();
      req.onsuccess = () => resolve();
      req.onerror = () => reject(req.error);
    });
  } catch {
    // Ignore
  }
}
