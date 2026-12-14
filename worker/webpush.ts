import type { PushMessagePayload, PushSubscriptionDoc } from './types';

const TEXT_ENCODER = new TextEncoder();

const TRUSTED_WEB_PUSH_HOSTS = [
  'fcm.googleapis.com',
  'android.apis.google.com',
  'updates.push.services.mozilla.com',
  'push.services.mozilla.com',
  'notify.windows.com',
  'push.apple.com',
  'mozaws.net',
  'push.api.opera.com',
  'samsungapps.com',
  'push.samsungosp.com',
] as const;

export function isAllowedWebPushEndpoint(rawUrl: string): boolean {
  try {
    const trimmed = String(rawUrl || '').trim();
    if (!trimmed || trimmed.length > 1000) return false;
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:') return false;
    if (parsed.username || parsed.password || parsed.port) return false;
    const host = parsed.hostname.toLowerCase();
    if (!host || /^(\d{1,3}\.){3}\d{1,3}$/.test(host) || host.includes(':')) return false;
    return TRUSTED_WEB_PUSH_HOSTS.some(
      (allowed) => host === allowed || host.endsWith(`.${allowed}`)
    );
  } catch {
    return false;
  }
}

export function base64UrlEncode(data: Uint8Array | ArrayBuffer): string {
  const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
  let bin = '';
  for (let i = 0; i < bytes.length; i++) {
    bin += String.fromCharCode(bytes[i]);
  }
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function base64UrlDecode(str: string): Uint8Array {
  const norm = str.replace(/-/g, '+').replace(/_/g, '/');
  const pad = norm.length % 4 === 0 ? '' : '='.repeat(4 - (norm.length % 4));
  const bin = atob(norm + pad);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) {
    out[i] = bin.charCodeAt(i);
  }
  return out;
}

function concatBytes(...chunks: Uint8Array[]): Uint8Array {
  const total = chunks.reduce((sum, c) => sum + c.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

async function hmacSha256(keyBytes: Uint8Array, data: Uint8Array): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey(
    'raw',
    toArrayBuffer(keyBytes),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const sig = await crypto.subtle.sign('HMAC', key, toArrayBuffer(data));
  return new Uint8Array(sig);
}

let cachedVapidSignerKey: { cacheKey: string; key: CryptoKey } | null = null;

async function importVapidPrivateKey(publicKeyB64: string, privateKeyB64: string): Promise<CryptoKey> {
  const cacheKey = `${publicKeyB64}:${privateKeyB64}`;
  if (cachedVapidSignerKey && cachedVapidSignerKey.cacheKey === cacheKey) {
    return cachedVapidSignerKey.key;
  }

  const pubBytes = base64UrlDecode(publicKeyB64);
  const privBytes = base64UrlDecode(privateKeyB64);
  if (pubBytes.length !== 65 || pubBytes[0] !== 0x04) {
    throw new Error('Invalid VAPID public key: expected 65-byte uncompressed P-256 point');
  }
  if (privBytes.length !== 32) {
    throw new Error('Invalid VAPID private key: expected 32-byte P-256 scalar');
  }

  const jwk: JsonWebKey = {
    kty: 'EC',
    crv: 'P-256',
    x: base64UrlEncode(pubBytes.subarray(1, 33)),
    y: base64UrlEncode(pubBytes.subarray(33, 65)),
    d: base64UrlEncode(privBytes),
    ext: true,
  };

  const key = await crypto.subtle.importKey(
    'jwk',
    jwk,
    { name: 'ECDSA', namedCurve: 'P-256' },
    false,
    ['sign']
  );
  cachedVapidSignerKey = { cacheKey, key };
  return key;
}

export async function createVapidAuthHeader(
  endpoint: string,
  vapidPublicKey: string,
  vapidPrivateKey: string,
  vapidSubject: string,
  nowSec = Math.floor(Date.now() / 1000)
): Promise<string> {
  if (!isAllowedWebPushEndpoint(endpoint)) {
    throw new Error('Untrusted or invalid Web Push endpoint');
  }
  const parsedUrl = new URL(endpoint);

  const header = base64UrlEncode(TEXT_ENCODER.encode(JSON.stringify({ typ: 'JWT', alg: 'ES256' })));
  const payload = base64UrlEncode(
    TEXT_ENCODER.encode(
      JSON.stringify({
        aud: parsedUrl.origin,
        exp: nowSec + 12 * 3600,
        sub: vapidSubject,
      })
    )
  );
  const unsignedToken = `${header}.${payload}`;
  const signingKey = await importVapidPrivateKey(vapidPublicKey, vapidPrivateKey);
  const signature = await crypto.subtle.sign(
    { name: 'ECDSA', hash: 'SHA-256' },
    signingKey,
    TEXT_ENCODER.encode(unsignedToken)
  );
  const jwt = `${unsignedToken}.${base64UrlEncode(signature)}`;
  return `vapid t=${jwt}, k=${vapidPublicKey}`;
}

export async function encryptWebPushPayload(
  payloadJson: string,
  uaPublicB64: string,
  authSecretB64: string
): Promise<Uint8Array> {
  const uaPublicBytes = base64UrlDecode(uaPublicB64);
  const authSecretBytes = base64UrlDecode(authSecretB64);
  if (uaPublicBytes.length !== 65 || uaPublicBytes[0] !== 0x04) {
    throw new Error('Invalid subscription p256dh key');
  }
  if (authSecretBytes.length !== 16) {
    throw new Error('Invalid subscription auth secret');
  }

  const asKeyPair = (await crypto.subtle.generateKey(
    { name: 'ECDH', namedCurve: 'P-256' },
    true,
    ['deriveBits']
  )) as CryptoKeyPair;

  const asPublicRaw = new Uint8Array(await crypto.subtle.exportKey('raw', asKeyPair.publicKey));
  const uaPublicKey = await crypto.subtle.importKey(
    'raw',
    toArrayBuffer(uaPublicBytes),
    { name: 'ECDH', namedCurve: 'P-256' },
    false,
    []
  );

  const sharedSecret = new Uint8Array(
    await crypto.subtle.deriveBits(
      { name: 'ECDH', public: uaPublicKey },
      asKeyPair.privateKey,
      256
    )
  );

  // RFC 8291 Section 3.3: Derive Input Keying Material (IKM)
  const keyInfo = concatBytes(
    TEXT_ENCODER.encode('WebPush: info\0'),
    uaPublicBytes,
    asPublicRaw
  );
  const prkKey = await hmacSha256(authSecretBytes, sharedSecret);
  const ikm = (await hmacSha256(prkKey, concatBytes(keyInfo, new Uint8Array([0x01])))).subarray(0, 32);

  // RFC 8188: Derive CEK and NONCE from random 16-byte salt
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const prk = await hmacSha256(salt, ikm);
  const cekInfo = concatBytes(TEXT_ENCODER.encode('Content-Encoding: aes128gcm\0'), new Uint8Array([0x01]));
  const nonceInfo = concatBytes(TEXT_ENCODER.encode('Content-Encoding: nonce\0'), new Uint8Array([0x01]));

  const cek = (await hmacSha256(prk, cekInfo)).subarray(0, 16);
  const nonce = (await hmacSha256(prk, nonceInfo)).subarray(0, 12);

  const plaintext = concatBytes(TEXT_ENCODER.encode(payloadJson), new Uint8Array([0x02]));
  const aesKey = await crypto.subtle.importKey(
    'raw',
    toArrayBuffer(cek),
    { name: 'AES-GCM', length: 128 },
    false,
    ['encrypt']
  );

  const ciphertext = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv: toArrayBuffer(nonce), tagLength: 128 },
      aesKey,
      toArrayBuffer(plaintext)
    )
  );

  // RFC 8188 Header: salt (16B) || rs (4B big-endian = 4096) || idlen (1B = 65) || keyid (65B)
  const header = new Uint8Array(16 + 4 + 1 + asPublicRaw.length);
  header.set(salt, 0);
  const dv = new DataView(header.buffer);
  dv.setUint32(16, 4096, false);
  header[20] = asPublicRaw.length;
  header.set(asPublicRaw, 21);

  return concatBytes(header, ciphertext);
}

export interface WebPushSendResult {
  ok: boolean;
  status: number;
  expired: boolean;
  error?: string;
}

export async function sendWebPushNotification(
  sub: Pick<PushSubscriptionDoc, 'endpoint' | 'p256dh' | 'auth'>,
  payload: PushMessagePayload,
  vapid: { publicKey: string; privateKey: string; subject: string },
  ttlSeconds = 3600
): Promise<WebPushSendResult> {
  try {
    if (!isAllowedWebPushEndpoint(sub.endpoint)) {
      return { ok: false, status: 400, expired: true, error: 'Untrusted or invalid push endpoint' };
    }

    const bodyBytes = await encryptWebPushPayload(JSON.stringify(payload), sub.p256dh, sub.auth);
    const authorization = await createVapidAuthHeader(
      sub.endpoint,
      vapid.publicKey,
      vapid.privateKey,
      vapid.subject
    );

    const res = await fetch(sub.endpoint, {
      method: 'POST',
      headers: {
        Authorization: authorization,
        'Content-Encoding': 'aes128gcm',
        'Content-Type': 'application/octet-stream',
        TTL: String(Math.max(60, Math.round(ttlSeconds))),
        Urgency: 'high',
      },
      body: toArrayBuffer(bodyBytes),
    });

    const expired = res.status === 404 || res.status === 410;
    if (!res.ok) {
      const msg = await res.text().catch(() => '');
      return {
        ok: false,
        status: res.status,
        expired,
        error: msg || `Push service HTTP ${res.status}`,
      };
    }

    return { ok: true, status: res.status, expired: false };
  } catch (err) {
    return {
      ok: false,
      status: 0,
      expired: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}
