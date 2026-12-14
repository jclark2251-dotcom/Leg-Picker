export interface StoredBiometricConfig {
  uid: string;
  email: string;
  displayName: string;
  photoURL?: string;
  credentialId: string;
  enabled: boolean;
  lockOnOpen?: boolean;
  autoLockOnHide: boolean;
  userConfiguredLockOpts?: boolean;
  createdAt: number;
}

export interface LastAccountInfo {
  uid: string;
  email: string;
  displayName: string;
  photoURL?: string;
}

const BIOMETRIC_KEY = 'lp_biometric_v1';
const REMEMBER_ME_KEY = 'lp_remember_me_v2';
const LAST_ACCOUNT_KEY = 'lp_last_account_v1';

function toBase64Url(buf: ArrayBuffer | Uint8Array): string {
  const bytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  let bin = '';
  for (let i = 0; i < bytes.length; i++) {
    bin += String.fromCharCode(bytes[i]);
  }
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function fromBase64Url(str: string): Uint8Array {
  const norm = str.replace(/-/g, '+').replace(/_/g, '/');
  const pad = norm.length % 4 === 0 ? '' : '='.repeat(4 - (norm.length % 4));
  const bin = atob(norm + pad);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) {
    bytes[i] = bin.charCodeAt(i);
  }
  return bytes;
}

export function getRememberMePref(): boolean {
  try {
    const raw = localStorage.getItem(REMEMBER_ME_KEY);
    return raw === null ? true : raw === '1';
  } catch {
    return true;
  }
}

export function setRememberMePref(remember: boolean): void {
  try {
    localStorage.setItem(REMEMBER_ME_KEY, remember ? '1' : '0');
  } catch {
    // ignore storage failures
  }
}

export function getLastAccount(): LastAccountInfo | null {
  try {
    const raw = localStorage.getItem(LAST_ACCOUNT_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<LastAccountInfo>;
    if (!parsed.uid || !parsed.email) return null;
    return {
      uid: String(parsed.uid),
      email: String(parsed.email),
      displayName: String(parsed.displayName || parsed.email),
      photoURL: parsed.photoURL ? String(parsed.photoURL) : undefined,
    };
  } catch {
    return null;
  }
}

export function saveLastAccount(info: LastAccountInfo): void {
  try {
    localStorage.setItem(LAST_ACCOUNT_KEY, JSON.stringify(info));
  } catch {
    // ignore
  }
}

export function clearLastAccount(): void {
  try {
    localStorage.removeItem(LAST_ACCOUNT_KEY);
  } catch {
    // ignore
  }
}

export function isWebAuthnAvailable(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof window.PublicKeyCredential !== 'undefined' &&
    typeof navigator !== 'undefined' &&
    Boolean(navigator.credentials?.create) &&
    Boolean(navigator.credentials?.get)
  );
}

export async function checkPlatformBiometricAvailable(): Promise<boolean> {
  if (!isWebAuthnAvailable()) return false;
  try {
    if (typeof PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable !== 'function') {
      return false;
    }
    return await PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable();
  } catch {
    return false;
  }
}

export function getBiometricLabel(): string {
  if (typeof navigator === 'undefined') return 'Face ID / Biometrics';
  const ua = navigator.userAgent || '';
  if (/iPhone|iPad|iPod/i.test(ua)) return 'Face ID / Touch ID';
  if (/Macintosh|Mac OS X/i.test(ua)) return 'Touch ID';
  if (/Android/i.test(ua)) return 'Fingerprint / Face Unlock';
  if (/Windows/i.test(ua)) return 'Windows Hello';
  return 'Face ID / Biometrics';
}

export function getStoredBiometric(uid?: string): StoredBiometricConfig | null {
  try {
    const raw = localStorage.getItem(BIOMETRIC_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<StoredBiometricConfig>;
    if (!parsed.uid || !parsed.credentialId || !parsed.enabled) return null;
    if (uid && parsed.uid !== uid) return null;
    const userConfiguredLockOpts = parsed.userConfiguredLockOpts === true;
    const lockOnOpen = userConfiguredLockOpts ? Boolean(parsed.lockOnOpen) : false;
    const autoLockOnHide = userConfiguredLockOpts ? Boolean(parsed.autoLockOnHide) : false;
    const config: StoredBiometricConfig = {
      uid: String(parsed.uid),
      email: String(parsed.email || ''),
      displayName: String(parsed.displayName || parsed.email || 'User'),
      photoURL: parsed.photoURL ? String(parsed.photoURL) : undefined,
      credentialId: String(parsed.credentialId),
      enabled: Boolean(parsed.enabled),
      lockOnOpen,
      autoLockOnHide,
      userConfiguredLockOpts: true,
      createdAt: Number(parsed.createdAt) || Date.now(),
    };
    if (!userConfiguredLockOpts && (parsed.lockOnOpen || parsed.autoLockOnHide)) {
      try {
        localStorage.setItem(BIOMETRIC_KEY, JSON.stringify(config));
      } catch {
        // ignore storage errors
      }
    }
    return config;
  } catch {
    return null;
  }
}

export function setStoredBiometricLockOnOpen(
  uid: string,
  lockOnOpen: boolean
): StoredBiometricConfig | null {
  const existing = getStoredBiometric(uid);
  if (!existing) return null;
  const updated: StoredBiometricConfig = {
    ...existing,
    lockOnOpen,
    userConfiguredLockOpts: true,
  };
  try {
    localStorage.setItem(BIOMETRIC_KEY, JSON.stringify(updated));
  } catch {
    // ignore
  }
  return updated;
}

export function setStoredBiometricAutoLock(uid: string, autoLockOnHide: boolean): StoredBiometricConfig | null {
  const existing = getStoredBiometric(uid);
  if (!existing) return null;
  const updated: StoredBiometricConfig = {
    ...existing,
    autoLockOnHide,
    userConfiguredLockOpts: true,
  };
  try {
    localStorage.setItem(BIOMETRIC_KEY, JSON.stringify(updated));
  } catch {
    // ignore
  }
  return updated;
}

export function disableBiometric(uid?: string): void {
  try {
    if (!uid) {
      localStorage.removeItem(BIOMETRIC_KEY);
      return;
    }
    const existing = getStoredBiometric(uid);
    if (existing) {
      localStorage.removeItem(BIOMETRIC_KEY);
    }
  } catch {
    // ignore
  }
}

function formatBiometricError(err: unknown): Error {
  const name = (err as { name?: string })?.name || '';
  const msg = (err as { message?: string })?.message || '';
  if (name === 'NotAllowedError') {
    if (/permissions policy|not allowed in this document/i.test(msg)) {
      return new Error(
        'Face ID / Biometrics cannot run inside an embedded preview frame. Open your live Cloudflare URL directly to use it.'
      );
    }
    return new Error('Verification was cancelled or timed out. Try again or use Google sign-in.');
  }
  if (name === 'SecurityError') {
    return new Error('Face ID requires a secure HTTPS page on your own domain.');
  }
  if (name === 'InvalidStateError' || name === 'NotSupportedError') {
    return new Error('Biometric unlock is not available in this browser.');
  }
  return new Error(msg || 'Biometric verification failed.');
}

export async function enrollBiometric(user: {
  uid: string;
  email: string | null;
  displayName: string | null;
  photoURL: string | null;
}): Promise<StoredBiometricConfig> {
  if (!isWebAuthnAvailable()) {
    throw new Error('This browser does not support Face ID or biometric passkeys.');
  }

  const challenge = new Uint8Array(32);
  crypto.getRandomValues(challenge);
  const userBytes = new TextEncoder().encode(user.uid.slice(0, 64));

  try {
    const credential = (await navigator.credentials.create({
      publicKey: {
        challenge,
        rp: {
          name: 'Leg Picker',
          id: window.location.hostname,
        },
        user: {
          id: userBytes,
          name: user.email || user.uid,
          displayName: user.displayName || user.email || 'Leg Picker User',
        },
        pubKeyCredParams: [
          { alg: -7, type: 'public-key' },
          { alg: -257, type: 'public-key' },
        ],
        authenticatorSelection: {
          authenticatorAttachment: 'platform',
          userVerification: 'required',
          residentKey: 'preferred',
        },
        timeout: 60000,
        attestation: 'none',
      },
    })) as PublicKeyCredential | null;

    if (!credential) {
      throw new Error('Could not create biometric key.');
    }

    const config: StoredBiometricConfig = {
      uid: user.uid,
      email: user.email || '',
      displayName: user.displayName || user.email || 'Leg Picker User',
      photoURL: user.photoURL || undefined,
      credentialId: toBase64Url(credential.rawId),
      enabled: true,
      lockOnOpen: false,
      autoLockOnHide: false,
      userConfiguredLockOpts: true,
      createdAt: Date.now(),
    };
    localStorage.setItem(BIOMETRIC_KEY, JSON.stringify(config));
    return config;
  } catch (err) {
    throw formatBiometricError(err);
  }
}

export async function verifyBiometric(uid: string): Promise<boolean> {
  if (!isWebAuthnAvailable()) {
    throw new Error('This browser does not support Face ID or biometric passkeys.');
  }
  const stored = getStoredBiometric(uid);
  if (!stored) {
    throw new Error('No biometric passkey saved on this device.');
  }

  const challenge = new Uint8Array(32);
  crypto.getRandomValues(challenge);
  const idBytes = fromBase64Url(stored.credentialId);

  try {
    const assertion = await navigator.credentials.get({
      publicKey: {
        challenge,
        rpId: window.location.hostname,
        allowCredentials: [
          {
            id: idBytes.buffer as ArrayBuffer,
            type: 'public-key',
            transports: ['internal'],
          },
        ],
        userVerification: 'required',
        timeout: 60000,
      },
    });
    if (!assertion) {
      throw new Error('Biometric verification did not complete.');
    }
    return true;
  } catch (err) {
    throw formatBiometricError(err);
  }
}
