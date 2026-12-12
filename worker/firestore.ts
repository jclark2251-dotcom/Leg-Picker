import { base64UrlDecode, base64UrlEncode } from './webpush';
import type { WorkerEnv } from './types';

export const DEFAULT_FIREBASE_PROJECT_ID = 'yodeling-spark-p8kj5';
export const DEFAULT_FIREBASE_DATABASE_ID = 'ai-studio-legpicker-00bf46d0-3cd5-4c49-bcf9-814bafc0528b';

interface ServiceAccountJson {
  client_email: string;
  private_key: string;
  project_id?: string;
}

export interface FirestoreValue {
  nullValue?: null;
  booleanValue?: boolean;
  integerValue?: string;
  doubleValue?: number;
  timestampValue?: string;
  stringValue?: string;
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

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

function pemToPkcs8Der(pem: string): ArrayBuffer {
  const cleaned = pem
    .replace(/\\n/g, '\n')
    .replace(/-----BEGIN [^-]+-----/g, '')
    .replace(/-----END [^-]+-----/g, '')
    .replace(/\s+/g, '');
  const bin = atob(cleaned);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) {
    bytes[i] = bin.charCodeAt(i);
  }
  return toArrayBuffer(bytes);
}

let cachedOAuthToken: { cacheKey: string; token: string; expiresAt: number } | null = null;

function parseServiceAccount(rawJson: string): ServiceAccountJson {
  const parsed = JSON.parse(rawJson) as Partial<ServiceAccountJson>;
  if (!parsed.client_email || !parsed.private_key) {
    throw new Error('FIREBASE_SERVICE_ACCOUNT_JSON must contain client_email and private_key');
  }
  return parsed as ServiceAccountJson;
}

export async function getGoogleAccessToken(env: WorkerEnv): Promise<{ token: string; projectId: string }> {
  const raw = env.FIREBASE_SERVICE_ACCOUNT_JSON;
  if (!raw) {
    throw new Error('FIREBASE_SERVICE_ACCOUNT_JSON secret is not configured');
  }
  const sa = parseServiceAccount(raw);
  const projectId = env.FIREBASE_PROJECT_ID || sa.project_id || DEFAULT_FIREBASE_PROJECT_ID;
  const cacheKey = `${projectId}:${sa.client_email}`;

  if (cachedOAuthToken && cachedOAuthToken.cacheKey === cacheKey && Date.now() < cachedOAuthToken.expiresAt - 60_000) {
    return { token: cachedOAuthToken.token, projectId };
  }

  const now = Math.floor(Date.now() / 1000);
  const header = base64UrlEncode(TEXT_ENCODER.encode(JSON.stringify({ alg: 'RS256', typ: 'JWT' })));
  const claimSet = base64UrlEncode(
    TEXT_ENCODER.encode(
      JSON.stringify({
        iss: sa.client_email,
        scope: 'https://www.googleapis.com/auth/datastore',
        aud: 'https://oauth2.googleapis.com/token',
        iat: now,
        exp: now + 3600,
      })
    )
  );
  const unsigned = `${header}.${claimSet}`;
  const signingKey = await crypto.subtle.importKey(
    'pkcs8',
    pemToPkcs8Der(sa.private_key),
    { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', signingKey, TEXT_ENCODER.encode(unsigned));
  const assertion = `${unsigned}.${base64UrlEncode(sig)}`;

  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion,
    }),
  });

  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(`OAuth token exchange failed (${res.status}): ${errText}`);
  }

  const data = (await res.json()) as { access_token: string; expires_in?: number };
  cachedOAuthToken = {
    cacheKey,
    token: data.access_token,
    expiresAt: Date.now() + (Number(data.expires_in) || 3600) * 1000,
  };
  return { token: data.access_token, projectId };
}

export function fromFirestoreValue(val: FirestoreValue | undefined): unknown {
  if (!val) return undefined;
  if ('nullValue' in val) return null;
  if ('booleanValue' in val) return Boolean(val.booleanValue);
  if ('integerValue' in val) return Number(val.integerValue);
  if ('doubleValue' in val) return Number(val.doubleValue);
  if ('stringValue' in val) return String(val.stringValue);
  if ('timestampValue' in val) return String(val.timestampValue);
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

export function fromFirestoreDoc<T = Record<string, unknown>>(doc: FirestoreDocument): { id: string; data: T } {
  const parts = doc.name.split('/');
  const id = parts[parts.length - 1] || '';
  const data: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(doc.fields || {})) {
    data[k] = fromFirestoreValue(v);
  }
  return { id, data: data as T };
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

export class FirestoreRestClient {
  private env: WorkerEnv;
  private databaseId: string;

  constructor(env: WorkerEnv) {
    this.env = env;
    this.databaseId = env.FIREBASE_DATABASE_ID || DEFAULT_FIREBASE_DATABASE_ID;
  }

  private async baseUrl(): Promise<{ url: string; token: string }> {
    const { token, projectId } = await getGoogleAccessToken(this.env);
    return {
      url: `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/databases/${encodeURIComponent(this.databaseId)}/documents`,
      token,
    };
  }

  async getDocument<T = Record<string, unknown>>(docPath: string): Promise<{ id: string; data: T } | null> {
    const { url, token } = await this.baseUrl();
    const res = await fetch(`${url}/${docPath}`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    if (res.status === 404) return null;
    if (!res.ok) {
      const msg = await res.text().catch(() => '');
      throw new Error(`Firestore GET ${docPath} failed (${res.status}): ${msg}`);
    }
    const doc = (await res.json()) as FirestoreDocument;
    return fromFirestoreDoc<T>(doc);
  }

  async listCollection<T = Record<string, unknown>>(
    collectionPath: string,
    pageSize = 100
  ): Promise<Array<{ id: string; data: T }>> {
    const { url, token } = await this.baseUrl();
    const results: Array<{ id: string; data: T }> = [];
    let pageToken = '';

    do {
      const params = new URLSearchParams({ pageSize: String(pageSize) });
      if (pageToken) params.set('pageToken', pageToken);
      const res = await fetch(`${url}/${collectionPath}?${params.toString()}`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      if (res.status === 404) break;
      if (!res.ok) {
        const msg = await res.text().catch(() => '');
        throw new Error(`Firestore LIST ${collectionPath} failed (${res.status}): ${msg}`);
      }
      const body = (await res.json()) as {
        documents?: FirestoreDocument[];
        nextPageToken?: string;
      };
      for (const doc of body.documents || []) {
        results.push(fromFirestoreDoc<T>(doc));
      }
      pageToken = body.nextPageToken || '';
    } while (pageToken);

    return results;
  }

  async queryEqual<T = Record<string, unknown>>(
    parentDocPath: string,
    collectionId: string,
    fieldPath: string,
    value: string | number | boolean,
    maxResults = 250
  ): Promise<Array<{ id: string; data: T }>> {
    const { url, token } = await this.baseUrl();
    const queryParent = parentDocPath ? `${url}/${parentDocPath}` : url;
    const res = await fetch(`${queryParent}:runQuery`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        structuredQuery: {
          from: [{ collectionId }],
          where: {
            fieldFilter: {
              field: { fieldPath },
              op: 'EQUAL',
              value: toFirestoreValue(value),
            },
          },
          limit: maxResults,
        },
      }),
    });
    if (!res.ok) {
      const msg = await res.text().catch(() => '');
      throw new Error(`Firestore QUERY ${parentDocPath}/${collectionId} failed (${res.status}): ${msg}`);
    }
    const rows = (await res.json()) as Array<{ document?: FirestoreDocument }>;
    const out: Array<{ id: string; data: T }> = [];
    for (const row of rows) {
      if (row.document) {
        out.push(fromFirestoreDoc<T>(row.document));
      }
    }
    return out;
  }

  async setDocument(docPath: string, fields: Record<string, unknown>, maskFields?: string[]): Promise<void> {
    const { url, token } = await this.baseUrl();
    const params = new URLSearchParams();
    if (maskFields && maskFields.length > 0) {
      for (const f of maskFields) {
        params.append('updateMask.fieldPaths', f);
      }
    }
    const qs = params.toString();
    const res = await fetch(`${url}/${docPath}${qs ? `?${qs}` : ''}`, {
      method: 'PATCH',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        fields: toFirestoreFields(fields),
      }),
    });
    if (!res.ok) {
      const msg = await res.text().catch(() => '');
      throw new Error(`Firestore PATCH ${docPath} failed (${res.status}): ${msg}`);
    }
  }

  async deleteDocument(docPath: string): Promise<void> {
    const { url, token } = await this.baseUrl();
    const res = await fetch(`${url}/${docPath}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${token}` },
    });
    if (!res.ok && res.status !== 404) {
      const msg = await res.text().catch(() => '');
      throw new Error(`Firestore DELETE ${docPath} failed (${res.status}): ${msg}`);
    }
  }
}

export async function queryUserSubscriptionsWithIdToken(
  projectId: string,
  databaseId: string,
  uid: string,
  idToken: string
): Promise<Array<{ id: string; data: Record<string, unknown> }>> {
  const baseUrl = `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/databases/${encodeURIComponent(databaseId)}/documents`;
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
    const msg = await res.text().catch(() => '');
    throw new Error(`Firestore subscription query failed (${res.status}): ${msg}`);
  }
  const rows = (await res.json()) as Array<{ document?: FirestoreDocument }>;
  const out: Array<{ id: string; data: Record<string, unknown> }> = [];
  for (const row of rows) {
    if (row.document) {
      out.push(fromFirestoreDoc<Record<string, unknown>>(row.document));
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
  if (!/^[a-zA-Z0-9_\-]{1,64}$/.test(subId)) return;
  const baseUrl = `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/databases/${encodeURIComponent(databaseId)}/documents`;
  const res = await fetch(
    `${baseUrl}/users/${encodeURIComponent(uid)}/pushSubscriptions/${encodeURIComponent(subId)}`,
    {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${idToken}` },
    }
  );
  if (!res.ok && res.status !== 404) {
    const msg = await res.text().catch(() => '');
    throw new Error(`Firestore subscription delete failed (${res.status}): ${msg}`);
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
): Promise<{ uid: string; email?: string }> {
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

  return { uid: payload.sub, email: payload.email };
}
