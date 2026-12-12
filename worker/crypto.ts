import { base64UrlDecode, base64UrlEncode } from './webpush';

const TEXT_ENCODER = new TextEncoder();
const TEXT_DECODER = new TextDecoder();
const ENVELOPE_VERSION = 'v1';

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

export function decodeEncryptionKeyBytes(rawKey: string): Uint8Array {
  const trimmed = rawKey.trim();
  if (!trimmed) {
    throw new Error('TOKEN_ENCRYPTION_KEY secret is not configured');
  }

  // Support 64-char hex or 32-byte base64 / base64url
  if (/^[0-9a-fA-F]{64}$/.test(trimmed)) {
    const out = new Uint8Array(32);
    for (let i = 0; i < 32; i++) {
      out[i] = parseInt(trimmed.slice(i * 2, i * 2 + 2), 16);
    }
    return out;
  }

  const decoded = base64UrlDecode(trimmed);
  if (decoded.length !== 32) {
    throw new Error('TOKEN_ENCRYPTION_KEY must decode to 32 bytes (256-bit AES key)');
  }
  return decoded;
}

let cachedAesKey: { raw: string; key: CryptoKey } | null = null;

async function importAesGcmKey(rawKey: string): Promise<CryptoKey> {
  if (cachedAesKey && cachedAesKey.raw === rawKey) {
    return cachedAesKey.key;
  }
  const keyBytes = decodeEncryptionKeyBytes(rawKey);
  const key = await crypto.subtle.importKey(
    'raw',
    toArrayBuffer(keyBytes),
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  );
  cachedAesKey = { raw: rawKey, key };
  return key;
}

export async function encryptUserSecret(
  plaintext: string,
  rawKey: string,
  uid: string
): Promise<string> {
  if (!plaintext) {
    throw new Error('Cannot encrypt empty secret');
  }
  const key = await importAesGcmKey(rawKey);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const aad = TEXT_ENCODER.encode(`uid:${uid}`);
  const ciphertext = new Uint8Array(
    await crypto.subtle.encrypt(
      {
        name: 'AES-GCM',
        iv: toArrayBuffer(iv),
        additionalData: toArrayBuffer(aad),
        tagLength: 128,
      },
      key,
      toArrayBuffer(TEXT_ENCODER.encode(plaintext))
    )
  );
  return `${ENVELOPE_VERSION}.${base64UrlEncode(iv)}.${base64UrlEncode(ciphertext)}`;
}

export async function decryptUserSecret(
  envelope: string,
  rawKey: string,
  uid: string
): Promise<string> {
  const parts = envelope.split('.');
  if (parts.length !== 3 || parts[0] !== ENVELOPE_VERSION) {
    throw new Error('Invalid encrypted token format');
  }
  const key = await importAesGcmKey(rawKey);
  const iv = base64UrlDecode(parts[1]);
  const ciphertext = base64UrlDecode(parts[2]);
  if (iv.length !== 12 || ciphertext.length < 17) {
    throw new Error('Corrupt encrypted token envelope');
  }
  const aad = TEXT_ENCODER.encode(`uid:${uid}`);
  const plaintext = await crypto.subtle.decrypt(
    {
      name: 'AES-GCM',
      iv: toArrayBuffer(iv),
      additionalData: toArrayBuffer(aad),
      tagLength: 128,
    },
    key,
    toArrayBuffer(ciphertext)
  );
  return TEXT_DECODER.decode(plaintext);
}

export function constantTimeEqual(a: string, b: string): boolean {
  const aBytes = TEXT_ENCODER.encode(a);
  const bBytes = TEXT_ENCODER.encode(b);
  const len = Math.max(aBytes.length, bBytes.length);
  let diff = aBytes.length ^ bBytes.length;
  for (let i = 0; i < len; i++) {
    diff |= (aBytes[i] ?? 0) ^ (bBytes[i] ?? 0);
  }
  return diff === 0;
}
