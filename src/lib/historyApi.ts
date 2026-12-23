import type { HistoryOverviewResponse } from '../types';
import { getFirebaseIdToken } from './firebase';

export type HistoryApiErrorKind = 'auth' | 'unavailable' | 'network' | 'error';

export class HistoryApiError extends Error {
  readonly kind: HistoryApiErrorKind;
  readonly status: number | null;
  readonly code: string;

  constructor(
    message: string,
    kind: HistoryApiErrorKind,
    status: number | null,
    code: string
  ) {
    super(message);
    this.name = 'HistoryApiError';
    this.kind = kind;
    this.status = status;
    this.code = code;
  }
}

export function isHistoryOverviewEmpty(data: HistoryOverviewResponse): boolean {
  return (
    data.totals.gamesCollected === 0 &&
    data.totals.playerGameRows === 0 &&
    data.queue.totalQueued === 0 &&
    data.lastSuccessfulImport === null &&
    data.latestRun === null
  );
}

function isValidOverviewResponse(raw: unknown): raw is HistoryOverviewResponse {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
  const obj = raw as Record<string, unknown>;
  if (!obj.totals || typeof obj.totals !== 'object') return false;
  if (!obj.queue || typeof obj.queue !== 'object') return false;
  if (!obj.playerRecords || typeof obj.playerRecords !== 'object') return false;
  if (!Array.isArray(obj.seasons)) return false;
  return true;
}

export interface FetchHistoryOverviewOptions {
  signal?: AbortSignal;
  getToken?: () => Promise<string | null>;
  fetchImpl?: typeof fetch;
}

export async function fetchHistoryOverview(
  opts?: FetchHistoryOverviewOptions
): Promise<HistoryOverviewResponse> {
  const resolveToken = opts?.getToken ?? getFirebaseIdToken;
  const token = await resolveToken();
  if (!token) {
    throw new HistoryApiError(
      'Sign in with a verified email to access Stats Lab.',
      'auth',
      401,
      'auth_required'
    );
  }

  const doFetch = opts?.fetchImpl ?? fetch;
  let res: Response;
  try {
    res = await doFetch('/api/history/overview', {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/json',
      },
      signal: opts?.signal,
    });
  } catch (err) {
    if (err instanceof Error && err.name === 'AbortError') {
      throw err;
    }
    throw new HistoryApiError(
      'Could not reach the Stats Lab service. Check your connection and try again.',
      'network',
      null,
      'network_error'
    );
  }

  const rawText = await res.text().catch(() => '');
  let payload: Record<string, unknown> | null = null;
  if (rawText) {
    try {
      const parsed = JSON.parse(rawText) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        payload = parsed as Record<string, unknown>;
      }
    } catch {
      payload = null;
    }
  }

  if (!res.ok) {
    const serverMsg =
      typeof payload?.error === 'string' && payload.error.trim()
        ? payload.error.trim()
        : `Request failed (HTTP ${res.status})`;
    const serverCode =
      typeof payload?.code === 'string' && payload.code.trim()
        ? payload.code.trim()
        : `http_${res.status}`;

    if (res.status === 401 || res.status === 403) {
      throw new HistoryApiError(serverMsg, 'auth', res.status, serverCode);
    }
    if (res.status === 503 || serverCode === 'history_db_unavailable') {
      throw new HistoryApiError(serverMsg, 'unavailable', res.status, serverCode);
    }
    throw new HistoryApiError(serverMsg, 'error', res.status, serverCode);
  }

  if (!isValidOverviewResponse(payload)) {
    throw new HistoryApiError(
      'Historical database response was invalid or unavailable in this environment.',
      'unavailable',
      res.status,
      'invalid_response'
    );
  }

  return payload;
}
