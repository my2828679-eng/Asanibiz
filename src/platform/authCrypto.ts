/**
 * Dual-Compatible WebCrypto Authentication, Session Token & Hashing Helpers
 * Works identically in Cloudflare Workers and Node.js 22+ with ZERO Node-only imports.
 */

export type AuthRole = 'owner' | 'manager' | 'cashier' | 'staff' | 'admin';

export interface SessionClaims {
  sid: string;
  businessId: string;
  userId: string;
  role: AuthRole;
  pinProtected: boolean;
  iat: number;
  exp: number;
}

export interface AdminClaims {
  sid: string;
  email: string;
  name: string;
  role: 'admin';
  iat: number;
  exp: number;
}

const SESSION_COOKIE_NAME = 'asanibiz_session';
const ADMIN_COOKIE_NAME = 'asanibiz_admin_session';

// Process-wide dev/preview ephemeral secret if AUTH_SESSION_SECRET env is omitted




function bytesToBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function base64UrlToBytes(input: string): Uint8Array {
  const normalized = input.replace(/-/g, '+').replace(/_/g, '/');
  const padLen = (4 - (normalized.length % 4)) % 4;
  const padded = normalized + '='.repeat(padLen);
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

export async function sha256Hex(data: Uint8Array | string): Promise<string> {
  const bytes = typeof data === 'string' ? new TextEncoder().encode(data) : data;
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const digest = await globalThis.crypto.subtle.digest('SHA-256', copy.buffer);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

async function importHmacKey(secret: string, usage: 'sign' | 'verify'): Promise<CryptoKey> {
  const keyBytes = new TextEncoder().encode(secret);
  return globalThis.crypto.subtle.importKey(
    'raw',
    keyBytes,
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    [usage]
  );
}

export async function signTokenPayload<T extends { iat: number; exp: number }>(
  claims: T,
  secret: string
): Promise<string> {
  const payloadBytes = new TextEncoder().encode(JSON.stringify(claims));
  const payloadB64 = bytesToBase64Url(payloadBytes);
  const signingInput = `v1.${payloadB64}`;
  const key = await importHmacKey(secret, 'sign');
  const sigBuf = await globalThis.crypto.subtle.sign('HMAC', key, new TextEncoder().encode(signingInput));
  const sigB64 = bytesToBase64Url(new Uint8Array(sigBuf));
  return `${signingInput}.${sigB64}`;
}

export async function verifyTokenPayload<T extends { iat: number; exp: number }>(
  token: string,
  secret: string
): Promise<T | null> {
  if (!token || typeof token !== 'string') return null;
  const parts = token.trim().split('.');
  if (parts.length !== 3 || parts[0] !== 'v1') return null;

  const signingInput = `${parts[0]}.${parts[1]}`;
  let sigBytes: Uint8Array;
  let payloadBytes: Uint8Array;
  try {
    sigBytes = base64UrlToBytes(parts[2]);
    payloadBytes = base64UrlToBytes(parts[1]);
  } catch {
    return null;
  }

  try {
    const key = await importHmacKey(secret, 'verify');
    const sigCopy = new Uint8Array(sigBytes.byteLength);
    sigCopy.set(sigBytes);
    const ok = await globalThis.crypto.subtle.verify(
      'HMAC',
      key,
      sigCopy.buffer,
      new TextEncoder().encode(signingInput)
    );
    if (!ok) return null;

    const claims = JSON.parse(new TextDecoder().decode(payloadBytes)) as T;
    if (!claims || typeof claims.exp !== 'number' || claims.exp <= Date.now()) {
      return null;
    }
    return claims;
  } catch {
    return null;
  }
}

export function parseCookies(cookieHeader: string | null | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!cookieHeader || typeof cookieHeader !== 'string') return out;
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (key) {
      try {
        out[key] = decodeURIComponent(val);
      } catch {
        out[key] = val;
      }
    }
  }
  return out;
}

export function extractSessionToken(
  getHeader: (name: string) => string | null | undefined,
  cookieName: string = SESSION_COOKIE_NAME
): string | null {
  const auth = getHeader('authorization') || '';
  if (auth.toLowerCase().startsWith('bearer ')) {
    const bearer = auth.slice(7).trim();
    if (bearer) return bearer;
  }
  const explicit = cookieName === ADMIN_COOKIE_NAME
    ? getHeader('x-asanibiz-admin-session')
    : getHeader('x-asanibiz-session');
  if (explicit && explicit.trim()) return explicit.trim();

  const cookies = parseCookies(getHeader('cookie'));
  return cookies[cookieName] || null;
}

export function buildAuthCookieHeader(
  token: string,
  options: { cookieName?: string; maxAgeSeconds?: number; isSecure?: boolean } = {}
): string {
  const name = options.cookieName || SESSION_COOKIE_NAME;
  const maxAge = options.maxAgeSeconds ?? 7 * 24 * 60 * 60;
  const secureFlag = options.isSecure ? '; Secure' : '';
  return `${name}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secureFlag}`;
}

export function buildClearCookieHeader(cookieName: string = SESSION_COOKIE_NAME, isSecure: boolean = false): string {
  const secureFlag = isSecure ? '; Secure' : '';
  return `${cookieName}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${secureFlag}`;
}

export const AUTH_COOKIE_NAMES = {
  BUSINESS: SESSION_COOKIE_NAME,
  ADMIN: ADMIN_COOKIE_NAME,
} as const;

let _ephemeralSecret: string | null = null;
function getEphemeralSecret() {
  if (!_ephemeralSecret) {
    const bytes = new Uint8Array(32);
    globalThis.crypto.getRandomValues(bytes);
    _ephemeralSecret = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  }
  return _ephemeralSecret;
}

export function resolveSessionSecret(envSecret?: string): string {
  const cleaned = typeof envSecret === 'string' ? envSecret.trim() : '';
  if (cleaned.length >= 16) return cleaned;
  return getEphemeralSecret();
}
