import firebaseAppletConfig from '../firebase-applet-config.json';
import type { SavedLeg } from '../src/types';
import { base64UrlDecode } from './webpush';
import type { WorkerEnv } from './types';

export const DEFAULT_FIREBASE_PROJECT_ID =
  firebaseAppletConfig.projectId || 'yodeling-spark-p8kj5';
export const DEFAULT_FIREBASE_DATABASE_ID =
  firebaseAppletConfig.firestoreDatabaseId || 'ai-studio-legpicker-00bf46d0-3cd5-4c49-bcf9-814bafc0528b';
export const DEFAULT_FIREBASE_WEB_API_KEY = firebaseAppletConfig.apiKey || '';

export interface FirestoreValue {
  nullValue?: null;
  booleanValue?: boolean;
  integerValue?: string;
  doubleValue?: number;
  timestampValue?: string;
  stringValue?: string;
  referenceValue?: string;
  arrayValue?: { values?: FirestoreValue[] };
  mapValue?: { fields?: Record<string, FirestoreValue> };
}

export interface FirestoreDocument {
  name: string;
  fields?: Record<string, FirestoreValue>;
  createTime?: string;
  updateTime?: string;
}

const TEXT_ENCODER = new TextEncoder();
const VALID_DOC_ID_RE = /^[a-zA-Z0-9_\-]{1,128}$/;

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

export class FirebaseTokenExchangeError extends Error {
  readonly code: string;
  readonly permanentRevoked: boolean;

  constructor(code: string, message: string, permanentRevoked: boolean) {
    super(message);
    this.name = 'FirebaseTokenExchangeError';
    this.code = code;
    this.permanentRevoked = permanentRevoked;
  }
}

export class FirestoreHttpError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = 'FirestoreHttpError';
    this.status = status;
  }
}

export function getExpectedFirebaseProjectId(env: WorkerEnv): string {
  return (env.FIREBASE_PROJECT_ID || DEFAULT_FIREBASE_PROJECT_ID).trim();
}

export function getExpectedFirebaseDatabaseId(env: WorkerEnv): string {
  return (env.FIREBASE_DATABASE_ID || DEFAULT_FIREBASE_DATABASE_ID).trim();
}

export function getFirebaseWebApiKey(env: WorkerEnv): string {
  return (env.FIREBASE_WEB_API_KEY || DEFAULT_FIREBASE_WEB_API_KEY).trim();
}

function firestoreDocumentsBaseUrl(projectId: string, databaseId: string): string {
  return `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/databases/${encodeURIComponent(databaseId)}/documents`;
}

export function fromFirestoreValue(val: FirestoreValue | undefined): unknown {
  if (!val) return undefined;
  if ('nullValue' in val) return null;
  if ('booleanValue' in val) return Boolean(val.booleanValue);
  if ('integerValue' in val) return Number(val.integerValue);
  if ('doubleValue' in val) return Number(val.doubleValue);
  if ('stringValue' in val) return String(val.stringValue);
  if ('timestampValue' in val) return String(val.timestampValue);
  if ('referenceValue' in val) return String(val.referenceValue);
  if ('arrayValue' in val) {
    return (val.arrayValue?.values || []).map((v) => fromFirestoreValue(v));
  }
  if ('mapValue' in val) {
    const out: Record<string, unknown> = {};
    const fields = val.mapValue?.fields || {};
    for (const [k, v] of Object.entries(fields)) {
      out[k] = fromFirestoreValue(v);
    }
    return out;
  }
  return undefined;
}

export function fromFirestoreDoc<T = Record<string, unknown>>(doc: FirestoreDocument): { id: string; name: string; data: T } {
  const parts = doc.name.split('/');
  const id = parts[parts.length - 1] || '';
  const data: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(doc.fields || {})) {
    data[k] = fromFirestoreValue(v);
  }
  return { id, name: doc.name, data: data as T };
}

export function toFirestoreValue(val: unknown): FirestoreValue {
  if (val === null || val === undefined) {
    return { nullValue: null };
  }
  if (val instanceof Date) {
    return { timestampValue: val.toISOString() };
  }
  if (typeof val === 'boolean') {
    return { booleanValue: val };
  }
  if (typeof val === 'number') {
    if (!Number.isFinite(val)) return { doubleValue: 0 };
    if (Number.isInteger(val)) return { integerValue: String(val) };
    return { doubleValue: val };
  }
  if (typeof val === 'string') {
    return { stringValue: val };
  }
  if (Array.isArray(val)) {
    return { arrayValue: { values: val.map((item) => toFirestoreValue(item)) } };
  }
  if (typeof val === 'object') {
    const fields: Record<string, FirestoreValue> = {};
    for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
      if (v !== undefined) {
        fields[k] = toFirestoreValue(v);
      }
    }
    return { mapValue: { fields } };
  }
  return { stringValue: String(val) };
}

export function toFirestoreFields(obj: Record<string, unknown>): Record<string, FirestoreValue> {
  const fields: Record<string, FirestoreValue> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (v !== undefined) {
      fields[k] = toFirestoreValue(v);
    }
  }
  return fields;
}

const PERMANENT_REFRESH_ERRORS = new Set([
  'TOKEN_EXPIRED',
  'USER_DISABLED',
  'USER_NOT_FOUND',
  'INVALID_REFRESH_TOKEN',
  'REVOKED_REFRESH_TOKEN',
  'INVALID_GRANT',
  'PROJECT_NUMBER_MISMATCH',
]);

export async function exchangeFirebaseRefreshToken(params: {
  refreshToken: string;
  apiKey: string;
  expectedUid: string;
}): Promise<{ idToken: string; refreshToken: string; expiresAtMs: number }> {
  const { refreshToken, apiKey, expectedUid } = params;
  if (!apiKey) {
    throw new FirebaseTokenExchangeError('MISSING_API_KEY', 'FIREBASE_WEB_API_KEY is not configured', false);
  }
  const res = await fetch(
    `https://securetoken.googleapis.com/v1/token?key=${encodeURIComponent(apiKey)}`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'refresh_token',
        refresh_token: refreshToken,
      }),
    }
  );

  if (!res.ok) {
    let errorCode = `HTTP_${res.status}`;
    try {
      const errBody = (await res.json()) as { error?: { message?: string } };
      if (errBody?.error?.message) {
        errorCode = String(errBody.error.message).split(':')[0].trim();
      }
    } catch {
      // Ignore parse error; never log request body
    }
    const isPermanent =
      PERMANENT_REFRESH_ERRORS.has(errorCode) || res.status === 400 || res.status === 401;
    throw new FirebaseTokenExchangeError(
      errorCode,
      `Firebase token refresh rejected (${errorCode})`,
      isPermanent
    );
  }

  const data = (await res.json()) as {
    id_token?: string;
    refresh_token?: string;
    expires_in?: string | number;
    user_id?: string;
  };
  if (!data.id_token) {
    throw new FirebaseTokenExchangeError('EMPTY_ID_TOKEN', 'Token response missing id_token', false);
  }
  if (data.user_id && data.user_id !== expectedUid) {
    throw new FirebaseTokenExchangeError('UID_MISMATCH', 'Refreshed token UID mismatch', true);
  }

  const expiresInSec = Number(data.expires_in) || 3600;
  return {
    idToken: data.id_token,
    refreshToken: data.refresh_token || refreshToken,
    expiresAtMs: Date.now() + expiresInSec * 1000,
  };
}

export async function getUserProfileWithIdToken(
  projectId: string,
  databaseId: string,
  uid: string,
  idToken: string
): Promise<{ id: string; data: Record<string, unknown> } | null> {
  if (!VALID_DOC_ID_RE.test(uid)) {
    throw new Error('Invalid UID');
  }
  const baseUrl = firestoreDocumentsBaseUrl(projectId, databaseId);
  const res = await fetch(`${baseUrl}/users/${encodeURIComponent(uid)}`, {
    headers: { Authorization: `Bearer ${idToken}` },
  });
  if (res.status === 404) return null;
  if (!res.ok) {
    throw new FirestoreHttpError(res.status, `Firestore GET users/${uid} failed (${res.status})`);
  }
  const doc = (await res.json()) as FirestoreDocument;
  return fromFirestoreDoc<Record<string, unknown>>(doc);
}

export async function updateUserOddsApiKeyWithIdToken(
  projectId: string,
  databaseId: string,
  uid: string,
  oddsApiKey: string,
  idToken: string
): Promise<void> {
  if (!VALID_DOC_ID_RE.test(uid)) {
    throw new Error('Invalid UID');
  }
  const cleanKey = oddsApiKey.trim();
  if (cleanKey.length > 128) {
    throw new Error('Odds API key must be 128 characters or fewer');
  }
  const baseUrl = firestoreDocumentsBaseUrl(projectId, databaseId);
  const docName = `projects/${projectId}/databases/${databaseId}/documents/users/${uid}`;

  const res = await fetch(`${baseUrl}:commit`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${idToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      writes: [
        {
          update: {
            name: docName,
            fields: toFirestoreFields({ oddsApiKey: cleanKey }),
          },
          updateMask: {
            fieldPaths: ['oddsApiKey'],
          },
          updateTransforms: [
            {
              fieldPath: 'updatedAt',
              setToServerValue: 'REQUEST_TIME',
            },
          ],
        },
      ],
    }),
  });

  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new FirestoreHttpError(
      res.status,
      `Firestore update oddsApiKey failed (${res.status}): ${errText.slice(0, 200)}`
    );
  }
}

export async function queryUserPendingBetsWithIdToken(
  projectId: string,
  databaseId: string,
  uid: string,
  idToken: string
): Promise<{ docs: Array<{ id: string; data: Record<string, unknown> }>; subrequestsUsed: number }> {
  if (!VALID_DOC_ID_RE.test(uid)) {
    throw new Error('Invalid UID');
  }
  const baseUrl = firestoreDocumentsBaseUrl(projectId, databaseId);
  let subrequestsUsed = 0;

  // Attempt filtered query (ownerId == uid AND status == 'pending') which honors rules
  subrequestsUsed++;
  const compoundRes = await fetch(`${baseUrl}/users/${encodeURIComponent(uid)}:runQuery`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${idToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      structuredQuery: {
        from: [{ collectionId: 'bets' }],
        where: {
          compositeFilter: {
            op: 'AND',
            filters: [
              {
                fieldFilter: {
                  field: { fieldPath: 'ownerId' },
                  op: 'EQUAL',
                  value: { stringValue: uid },
                },
              },
              {
                fieldFilter: {
                  field: { fieldPath: 'status' },
                  op: 'EQUAL',
                  value: { stringValue: 'pending' },
                },
              },
            ],
          },
        },
        limit: 250,
      },
    }),
  });

  if (compoundRes.ok) {
    const rows = (await compoundRes.json()) as Array<{ document?: FirestoreDocument }>;
    const docs: Array<{ id: string; data: Record<string, unknown> }> = [];
    for (const row of rows) {
      if (row.document) {
        const parsed = fromFirestoreDoc<Record<string, unknown>>(row.document);
        docs.push({ id: parsed.id, data: parsed.data });
      }
    }
    return { docs, subrequestsUsed };
  }

  const errBody = await compoundRes.text().catch(() => '');
  const needsFallback =
    compoundRes.status === 400 && /FAILED_PRECONDITION|index/i.test(errBody);
  if (!needsFallback) {
    if (compoundRes.status === 404) return { docs: [], subrequestsUsed };
    throw new FirestoreHttpError(
      compoundRes.status,
      `Firestore pending bets query failed (${compoundRes.status})`
    );
  }

  // Fallback using guaranteed single-field index (ownerId == uid, orderBy __name__ DESC) with cursor pagination
  const docs: Array<{ id: string; data: Record<string, unknown> }> = [];
  let cursorName: string | null = null;
  const maxPages = 4;

  for (let page = 0; page < maxPages; page++) {
    subrequestsUsed++;
    const structuredQuery: Record<string, unknown> = {
      from: [{ collectionId: 'bets' }],
      where: {
        fieldFilter: {
          field: { fieldPath: 'ownerId' },
          op: 'EQUAL',
          value: { stringValue: uid },
        },
      },
      orderBy: [{ field: { fieldPath: '__name__' }, direction: 'DESCENDING' }],
      limit: 250,
    };
    if (cursorName) {
      structuredQuery.startAt = {
        values: [{ referenceValue: cursorName }],
        before: false,
      };
    }

    const pageRes = await fetch(`${baseUrl}/users/${encodeURIComponent(uid)}:runQuery`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${idToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ structuredQuery }),
    });

    if (pageRes.status === 404) break;
    if (!pageRes.ok) {
      throw new FirestoreHttpError(
        pageRes.status,
        `Firestore bets fallback query failed (${pageRes.status})`
      );
    }

    const rows = (await pageRes.json()) as Array<{ document?: FirestoreDocument }>;
    let pageCount = 0;
    let lastDocName = '';
    for (const row of rows) {
      if (!row.document) continue;
      pageCount++;
      lastDocName = row.document.name;
      const parsed = fromFirestoreDoc<Record<string, unknown>>(row.document);
      if (parsed.data.status === 'pending' && parsed.data.del !== true) {
        docs.push({ id: parsed.id, data: parsed.data });
      }
    }
    if (pageCount < 250 || !lastDocName) break;
    cursorName = lastDocName;
  }

  return { docs, subrequestsUsed };
}

export async function queryUserRecentBetsForWeeklyReviewWithIdToken(
  projectId: string,
  databaseId: string,
  uid: string,
  idToken: string
): Promise<Array<{ id: string; data: Record<string, unknown> }>> {
  if (!VALID_DOC_ID_RE.test(uid)) {
    throw new Error('Invalid UID');
  }
  const baseUrl = firestoreDocumentsBaseUrl(projectId, databaseId);
  const res = await fetch(`${baseUrl}/users/${encodeURIComponent(uid)}:runQuery`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${idToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      structuredQuery: {
        from: [{ collectionId: 'bets' }],
        where: {
          fieldFilter: {
            field: { fieldPath: 'ownerId' },
            op: 'EQUAL',
            value: { stringValue: uid },
          },
        },
        orderBy: [{ field: { fieldPath: '__name__' }, direction: 'DESCENDING' }],
        limit: 200,
      },
    }),
  });
  if (res.status === 404) return [];
  if (!res.ok) {
    throw new FirestoreHttpError(
      res.status,
      `Firestore recent bets query failed (${res.status})`
    );
  }
  const rows = (await res.json()) as Array<{ document?: FirestoreDocument }>;
  const docs: Array<{ id: string; data: Record<string, unknown> }> = [];
  for (const row of rows) {
    if (row.document) {
      const parsed = fromFirestoreDoc<Record<string, unknown>>(row.document);
      docs.push({ id: parsed.id, data: parsed.data });
    }
  }
  return docs;
}

export async function queryUserSubscriptionsWithIdToken(
  projectId: string,
  databaseId: string,
  uid: string,
  idToken: string
): Promise<Array<{ id: string; data: Record<string, unknown> }>> {
  if (!VALID_DOC_ID_RE.test(uid)) {
    throw new Error('Invalid UID');
  }
  const baseUrl = firestoreDocumentsBaseUrl(projectId, databaseId);
  const res = await fetch(`${baseUrl}/users/${encodeURIComponent(uid)}:runQuery`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${idToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      structuredQuery: {
        from: [{ collectionId: 'pushSubscriptions' }],
        where: {
          fieldFilter: {
            field: { fieldPath: 'ownerId' },
            op: 'EQUAL',
            value: { stringValue: uid },
          },
        },
        limit: 50,
      },
    }),
  });
  if (res.status === 404) return [];
  if (!res.ok) {
    throw new FirestoreHttpError(
      res.status,
      `Firestore subscription query failed (${res.status})`
    );
  }
  const rows = (await res.json()) as Array<{ document?: FirestoreDocument }>;
  const out: Array<{ id: string; data: Record<string, unknown> }> = [];
  for (const row of rows) {
    if (row.document) {
      const parsed = fromFirestoreDoc<Record<string, unknown>>(row.document);
      out.push({ id: parsed.id, data: parsed.data });
    }
  }
  return out;
}

export async function deleteUserSubscriptionWithIdToken(
  projectId: string,
  databaseId: string,
  uid: string,
  subId: string,
  idToken: string
): Promise<void> {
  if (!VALID_DOC_ID_RE.test(uid) || !/^[a-zA-Z0-9_\-]{1,64}$/.test(subId)) return;
  const baseUrl = firestoreDocumentsBaseUrl(projectId, databaseId);
  const res = await fetch(
    `${baseUrl}/users/${encodeURIComponent(uid)}/pushSubscriptions/${encodeURIComponent(subId)}`,
    {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${idToken}` },
    }
  );
  if (!res.ok && res.status !== 404) {
    throw new FirestoreHttpError(
      res.status,
      `Firestore subscription delete failed (${res.status})`
    );
  }
}

export interface BetSettlementCommitItem {
  betDocId: string;
  status: 'won' | 'lost' | 'void';
  odds: number;
  legs: SavedLeg[];
  upd: number;
}

export async function commitBetSettlementsWithIdToken(
  projectId: string,
  databaseId: string,
  uid: string,
  settlements: BetSettlementCommitItem[],
  idToken: string
): Promise<void> {
  if (!settlements.length) return;
  if (!VALID_DOC_ID_RE.test(uid)) {
    throw new Error('Invalid UID');
  }

  const baseUrl = firestoreDocumentsBaseUrl(projectId, databaseId);
  const docPrefix = `projects/${projectId}/databases/${databaseId}/documents/users/${uid}/bets`;

  const writes = settlements.map((s) => {
    if (!VALID_DOC_ID_RE.test(s.betDocId)) {
      throw new Error(`Invalid bet document ID: ${s.betDocId}`);
    }
    return {
      update: {
        name: `${docPrefix}/${s.betDocId}`,
        fields: toFirestoreFields({
          status: s.status,
          odds: s.odds,
          legs: s.legs,
          upd: s.upd,
        }),
      },
      updateMask: {
        fieldPaths: ['status', 'odds', 'legs', 'upd'],
      },
      updateTransforms: [
        {
          fieldPath: 'updatedAt',
          setToServerValue: 'REQUEST_TIME',
        },
      ],
    };
  });

  const res = await fetch(`${baseUrl}:commit`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${idToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ writes }),
  });

  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new FirestoreHttpError(
      res.status,
      `Firestore commit settlement failed (${res.status}): ${errText.slice(0, 200)}`
    );
  }
}

interface GoogleJwk extends JsonWebKey {
  kid: string;
}

let cachedGoogleJwks: { keys: GoogleJwk[]; expiresAt: number } | null = null;

async function getFirebasePublicJwks(): Promise<GoogleJwk[]> {
  if (cachedGoogleJwks && Date.now() < cachedGoogleJwks.expiresAt) {
    return cachedGoogleJwks.keys;
  }
  const res = await fetch(
    'https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com'
  );
  if (!res.ok) {
    throw new Error(`Could not fetch Firebase JWKs (${res.status})`);
  }
  const cacheControl = res.headers.get('cache-control') || '';
  const maxAgeMatch = cacheControl.match(/max-age=(\d+)/);
  const ttlMs = (maxAgeMatch ? Number(maxAgeMatch[1]) : 3600) * 1000;
  const body = (await res.json()) as { keys?: GoogleJwk[] };
  const keys = body.keys || [];
  cachedGoogleJwks = { keys, expiresAt: Date.now() + ttlMs };
  return keys;
}

export async function verifyFirebaseIdToken(
  idToken: string,
  expectedProjectId: string
): Promise<{ uid: string; email?: string; emailVerified: boolean; expMs: number }> {
  const parts = idToken.split('.');
  if (parts.length !== 3) {
    throw new Error('Malformed Firebase ID token');
  }
  const [headerB64, payloadB64, sigB64] = parts;
  const header = JSON.parse(new TextDecoder().decode(base64UrlDecode(headerB64))) as {
    alg?: string;
    kid?: string;
  };
  const payload = JSON.parse(new TextDecoder().decode(base64UrlDecode(payloadB64))) as {
    aud?: string;
    iss?: string;
    sub?: string;
    exp?: number;
    iat?: number;
    email?: string;
    email_verified?: boolean;
  };

  if (header.alg !== 'RS256' || !header.kid) {
    throw new Error('Unsupported token algorithm');
  }
  const nowSec = Math.floor(Date.now() / 1000);
  if (!payload.sub || payload.aud !== expectedProjectId) {
    throw new Error('Invalid token audience or subject');
  }
  if (payload.iss !== `https://securetoken.google.com/${expectedProjectId}`) {
    throw new Error('Invalid token issuer');
  }
  if (!payload.exp || payload.exp <= nowSec) {
    throw new Error('Token expired');
  }

  const jwks = await getFirebasePublicJwks();
  const matching = jwks.find((k) => k.kid === header.kid);
  if (!matching) {
    throw new Error('Signing key not found');
  }

  const key = await crypto.subtle.importKey(
    'jwk',
    matching,
    { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
    false,
    ['verify']
  );

  const valid = await crypto.subtle.verify(
    'RSASSA-PKCS1-v1_5',
    key,
    toArrayBuffer(base64UrlDecode(sigB64)),
    toArrayBuffer(TEXT_ENCODER.encode(`${headerB64}.${payloadB64}`))
  );
  if (!valid) {
    throw new Error('Invalid token signature');
  }

  return {
    uid: payload.sub,
    email: payload.email,
    emailVerified: payload.email_verified !== false,
    expMs: payload.exp * 1000,
  };
}
