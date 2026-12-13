export interface PushDiagnosticEvent {
  id?: number;
  timestamp: number;
  dateStr: string;
  source: 'sw_push_event' | 'sw_message_test' | 'sw_notification_click' | 'client_check';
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

export interface PushDiagnosticWriteResult {
  ok: boolean;
  id?: number;
  error?: string;
}

export interface PushDiagnosticReadResult {
  events: PushDiagnosticEvent[];
  error?: string;
}

export interface FallbackSwDiagnosticEntry {
  timestamp: number;
  dateStr: string;
  source: 'sw_push_event' | 'sw_message_test';
  stage: string;
  title?: string;
  showSuccess?: boolean;
  showError?: string;
  idbOk: boolean;
  idbError?: string;
}

export const SW_DIAG_VERSION = '2026-12-13-v3';

const DB_NAME = 'lp_push_diag_db';
const DB_VERSION = 1;
const STORE_NAME = 'events';
const IDB_OP_TIMEOUT_MS = 4000;
const FALLBACK_CACHE_NAME = 'lp_push_diag_fallback_v1';
const FALLBACK_CACHE_KEY = '/__lp_push_diag_fallback.json';

function formatError(err: unknown): string {
  if (err instanceof Error) {
    return `${err.name}: ${err.message}`;
  }
  return String(err || 'Unknown IndexedDB error');
}

function openDiagDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      reject(new Error('IndexedDB not supported in this context'));
      return;
    }
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        reject(new Error(`IndexedDB open timed out after ${IDB_OP_TIMEOUT_MS}ms`));
      }
    }, IDB_OP_TIMEOUT_MS);

    const finishResolve = (db: IDBDatabase) => {
      if (settled) {
        try {
          db.close();
        } catch {
          // Ignore
        }
        return;
      }
      settled = true;
      clearTimeout(timer);
      resolve(db);
    };

    const finishReject = (err: unknown) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    };

    let request: IDBOpenDBRequest;
    try {
      request = indexedDB.open(DB_NAME, DB_VERSION);
    } catch (err) {
      finishReject(err);
      return;
    }
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        db.createObjectStore(STORE_NAME, { keyPath: 'id', autoIncrement: true });
      }
    };
    request.onblocked = () => {
      finishReject(new Error('IndexedDB open blocked by another active connection'));
    };
    request.onsuccess = () => {
      const db = request.result;
      db.onversionchange = () => {
        try {
          db.close();
        } catch {
          // Ignore close errors
        }
      };
      finishResolve(db);
    };
    request.onerror = () => {
      finishReject(request.error || new Error('Failed to open IndexedDB'));
    };
  });
}

export async function recordPushDiagnostic(
  event: Omit<PushDiagnosticEvent, 'id'>
): Promise<PushDiagnosticWriteResult> {
  let db: IDBDatabase | null = null;
  try {
    db = await openDiagDb();
    const database = db;
    const insertedId = await new Promise<number | undefined>((resolve, reject) => {
      let settled = false;
      let assignedId: number | undefined;
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          reject(new Error(`IndexedDB write transaction timed out after ${IDB_OP_TIMEOUT_MS}ms`));
        }
      }, IDB_OP_TIMEOUT_MS);

      const okResolve = (val: number | undefined) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(val);
      };
      const failReject = (err: unknown) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(err);
      };

      const tx = database.transaction(STORE_NAME, 'readwrite');
      const store = tx.objectStore(STORE_NAME);
      const req = store.add(event);
      req.onsuccess = () => {
        const rawKey = req.result;
        if (typeof rawKey === 'number' && Number.isFinite(rawKey)) {
          assignedId = rawKey;
        }
      };
      req.onerror = () => failReject(req.error || new Error('IndexedDB store.add failed'));
      tx.oncomplete = () => okResolve(assignedId);
      tx.onerror = () => failReject(tx.error || new Error('IndexedDB write transaction failed'));
      tx.onabort = () => failReject(tx.error || new Error('IndexedDB write transaction aborted'));
    });

    // Best-effort prune beyond 30 entries; never fail the primary write result if pruning fails
    await new Promise<void>((resolve) => {
      try {
        const tx = database.transaction(STORE_NAME, 'readwrite');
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
        tx.onabort = () => resolve();
      } catch {
        resolve();
      }
    });

    return { ok: true, id: insertedId };
  } catch (err) {
    const errorMsg = formatError(err);
    console.error('Failed to record push diagnostic:', errorMsg);
    return { ok: false, error: errorMsg };
  } finally {
    if (db) {
      try {
        db.close();
      } catch {
        // Ignore close errors
      }
    }
  }
}

export async function readPushDiagnostics(limitCount = 20): Promise<PushDiagnosticReadResult> {
  let db: IDBDatabase | null = null;
  try {
    db = await openDiagDb();
    const database = db;
    const events = await new Promise<PushDiagnosticEvent[]>((resolve, reject) => {
      const tx = database.transaction(STORE_NAME, 'readonly');
      const store = tx.objectStore(STORE_NAME);
      const req = store.getAll();
      req.onsuccess = () => {
        const list = (req.result || []) as PushDiagnosticEvent[];
        list.sort((a, b) => b.timestamp - a.timestamp);
        resolve(list.slice(0, limitCount));
      };
      req.onerror = () => reject(req.error || new Error('IndexedDB getAll failed'));
      tx.onerror = () => reject(tx.error || new Error('IndexedDB read transaction failed'));
      tx.onabort = () => reject(tx.error || new Error('IndexedDB read transaction aborted'));
    });
    return { events };
  } catch (err) {
    const errorMsg = formatError(err);
    console.error('Failed to read push diagnostics:', errorMsg);
    return { events: [], error: errorMsg };
  } finally {
    if (db) {
      try {
        db.close();
      } catch {
        // Ignore close errors
      }
    }
  }
}

export async function getPushDiagnostics(limitCount = 20): Promise<PushDiagnosticEvent[]> {
  const res = await readPushDiagnostics(limitCount);
  return res.events;
}

export async function clearPushDiagnostics(): Promise<{ ok: boolean; error?: string }> {
  let db: IDBDatabase | null = null;
  try {
    db = await openDiagDb();
    const database = db;
    await new Promise<void>((resolve, reject) => {
      const tx = database.transaction(STORE_NAME, 'readwrite');
      const store = tx.objectStore(STORE_NAME);
      const req = store.clear();
      req.onerror = () => reject(req.error || new Error('IndexedDB clear failed'));
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error || new Error('IndexedDB clear transaction failed'));
      tx.onabort = () => reject(tx.error || new Error('IndexedDB clear transaction aborted'));
    });
    await clearFallbackSwDiagnostics();
    return { ok: true };
  } catch (err) {
    const errorMsg = formatError(err);
    console.error('Failed to clear push diagnostics:', errorMsg);
    return { ok: false, error: errorMsg };
  } finally {
    if (db) {
      try {
        db.close();
      } catch {
        // Ignore close errors
      }
    }
  }
}

export async function recordFallbackSwDiagnostic(
  entry: FallbackSwDiagnosticEntry
): Promise<void> {
  try {
    if (typeof caches === 'undefined') return;
    const cache = await caches.open(FALLBACK_CACHE_NAME);
    const existing = await getFallbackSwDiagnostics();
    const next = [entry, ...existing].slice(0, 10);
    await cache.put(
      FALLBACK_CACHE_KEY,
      new Response(JSON.stringify(next), {
        headers: { 'Content-Type': 'application/json' },
      })
    );
  } catch (err) {
    console.error('Failed to record fallback SW diagnostic:', formatError(err));
  }
}

export async function getFallbackSwDiagnostics(): Promise<FallbackSwDiagnosticEntry[]> {
  try {
    if (typeof caches === 'undefined') return [];
    const cache = await caches.open(FALLBACK_CACHE_NAME);
    const res = await cache.match(FALLBACK_CACHE_KEY);
    if (!res) return [];
    const parsed = (await res.json()) as unknown;
    return Array.isArray(parsed) ? (parsed as FallbackSwDiagnosticEntry[]) : [];
  } catch {
    return [];
  }
}

export async function clearFallbackSwDiagnostics(): Promise<void> {
  try {
    if (typeof caches === 'undefined') return;
    const cache = await caches.open(FALLBACK_CACHE_NAME);
    await cache.delete(FALLBACK_CACHE_KEY);
  } catch {
    // Ignore
  }
}
