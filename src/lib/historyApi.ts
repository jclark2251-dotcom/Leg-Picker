import type {
  HistoryOverviewResponse,
  HistoryPlayerGamesResponse,
  HistoryPlayerListResponse,
  HistoryPlayerProfileResponse,
  HistoryPlayerSort,
} from '../types';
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

function isObjectRecord(raw: unknown): raw is Record<string, unknown> {
  return Boolean(raw) && typeof raw === 'object' && !Array.isArray(raw);
}

function isValidOverviewResponse(raw: unknown): raw is HistoryOverviewResponse {
  if (!isObjectRecord(raw)) return false;
  if (!isObjectRecord(raw.totals)) return false;
  if (!isObjectRecord(raw.queue)) return false;
  if (!isObjectRecord(raw.playerRecords)) return false;
  if (!Array.isArray(raw.seasons)) return false;
  return true;
}

function isValidPlayerListResponse(raw: unknown): raw is HistoryPlayerListResponse {
  if (!isObjectRecord(raw)) return false;
  if (!Array.isArray(raw.items)) return false;
  if (typeof raw.total !== 'number' || typeof raw.page !== 'number') return false;
  return true;
}

function isValidPlayerProfileResponse(raw: unknown): raw is HistoryPlayerProfileResponse {
  if (!isObjectRecord(raw)) return false;
  if (!isObjectRecord(raw.player) || typeof raw.player.playerId !== 'string') return false;
  if (!Array.isArray(raw.availableSeasons)) return false;
  if (!isObjectRecord(raw.summary)) return false;
  return true;
}

function isValidPlayerGamesResponse(raw: unknown): raw is HistoryPlayerGamesResponse {
  if (!isObjectRecord(raw)) return false;
  if (typeof raw.playerId !== 'string') return false;
  if (!Array.isArray(raw.items)) return false;
  if (typeof raw.total !== 'number' || typeof raw.page !== 'number') return false;
  return true;
}

export interface HistoryRequestOptions {
  signal?: AbortSignal;
  getToken?: () => Promise<string | null>;
  fetchImpl?: typeof fetch;
}

export type FetchHistoryOverviewOptions = HistoryRequestOptions;

async function fetchHistoryJson<T>(
  path: string,
  validate: (raw: unknown) => raw is T,
  opts?: HistoryRequestOptions
): Promise<T> {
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
    res = await doFetch(path, {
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
      if (isObjectRecord(parsed)) {
        payload = parsed;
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

  if (!validate(payload)) {
    throw new HistoryApiError(
      'Historical database response was invalid or unavailable in this environment.',
      'unavailable',
      res.status,
      'invalid_response'
    );
  }

  return payload;
}

export async function fetchHistoryOverview(
  opts?: HistoryRequestOptions
): Promise<HistoryOverviewResponse> {
  return fetchHistoryJson('/api/history/overview', isValidOverviewResponse, opts);
}

export async function fetchHistoryPlayers(
  params?: {
    query?: string;
    sort?: HistoryPlayerSort;
    page?: number;
    pageSize?: number;
  },
  opts?: HistoryRequestOptions
): Promise<HistoryPlayerListResponse> {
  const sp = new URLSearchParams();
  if (params?.query && params.query.trim()) {
    sp.set('q', params.query.trim());
  }
  if (params?.sort) {
    sp.set('sort', params.sort);
  }
  if (params?.page !== undefined) {
    sp.set('page', String(params.page));
  }
  if (params?.pageSize !== undefined) {
    sp.set('pageSize', String(params.pageSize));
  }
  const qs = sp.toString();
  return fetchHistoryJson(
    qs ? `/api/history/players?${qs}` : '/api/history/players',
    isValidPlayerListResponse,
    opts
  );
}

export async function fetchHistoryPlayerProfile(
  playerId: string,
  params?: {
    seasonYear?: number | null;
  },
  opts?: HistoryRequestOptions
): Promise<HistoryPlayerProfileResponse> {
  const trimmedId = String(playerId || '').trim();
  if (!/^\d{1,20}$/.test(trimmedId)) {
    throw new HistoryApiError('Invalid player ID.', 'error', 400, 'invalid_player_id');
  }
  const sp = new URLSearchParams();
  if (params?.seasonYear !== undefined && params.seasonYear !== null) {
    sp.set('seasonYear', String(params.seasonYear));
  }
  const qs = sp.toString();
  const base = `/api/history/players/${encodeURIComponent(trimmedId)}`;
  return fetchHistoryJson(
    qs ? `${base}?${qs}` : base,
    isValidPlayerProfileResponse,
    opts
  );
}

export async function fetchHistoryPlayerGames(
  playerId: string,
  params?: {
    seasonYear?: number | null;
    page?: number;
    pageSize?: number;
  },
  opts?: HistoryRequestOptions
): Promise<HistoryPlayerGamesResponse> {
  const trimmedId = String(playerId || '').trim();
  if (!/^\d{1,20}$/.test(trimmedId)) {
    throw new HistoryApiError('Invalid player ID.', 'error', 400, 'invalid_player_id');
  }
  const sp = new URLSearchParams();
  if (params?.seasonYear !== undefined && params.seasonYear !== null) {
    sp.set('seasonYear', String(params.seasonYear));
  }
  if (params?.page !== undefined) {
    sp.set('page', String(params.page));
  }
  if (params?.pageSize !== undefined) {
    sp.set('pageSize', String(params.pageSize));
  }
  const qs = sp.toString();
  const base = `/api/history/players/${encodeURIComponent(trimmedId)}/games`;
  return fetchHistoryJson(
    qs ? `${base}?${qs}` : base,
    isValidPlayerGamesResponse,
    opts
  );
}

