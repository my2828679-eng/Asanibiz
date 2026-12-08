/**
 * Dual-Compatible Session & Business Isolation Service
 * Uses WebCrypto HMAC-SHA256 tokens + D1/SQLite `auth_sessions` revocation registry.
 * Enforces strict business-level authorization: never trusts unverified client x-business-id.
 */

import type { PlatformDatabase } from './contracts.ts';
import {
  AUTH_COOKIE_NAMES,
  type AdminClaims,
  type AuthRole,
  type SessionClaims,
  sha256Hex,
  signTokenPayload,
  verifyTokenPayload,
} from './authCrypto.ts';

const DEFAULT_SESSION_TTL_SECONDS = 7 * 24 * 60 * 60; // 7 days

function genAuthId(prefix: string): string {
  return `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 9)}`;
}

/**
 * Dual-compatible PBKDF2-SHA256 verification (matches Node crypto & Worker WebCrypto formats).
 */
export async function verifyStoredPinHash(pin: string, storedHash: string): Promise<boolean> {
  if (!storedHash) return false;
  if (storedHash.startsWith('pbkdf2_sha256$')) {
    const parts = storedHash.split('$');
    if (parts.length !== 3) return false;
    const saltHex = parts[1];
    const expectedHex = parts[2];
    const saltBytes = new Uint8Array(saltHex.length / 2);
    for (let i = 0; i < saltHex.length; i += 2) {
      saltBytes[i / 2] = parseInt(saltHex.slice(i, i + 2), 16);
    }
    const baseKey = await globalThis.crypto.subtle.importKey(
      'raw',
      new TextEncoder().encode(pin),
      { name: 'PBKDF2' },
      false,
      ['deriveBits']
    );
    const derivedBits = await globalThis.crypto.subtle.deriveBits(
      { name: 'PBKDF2', salt: saltBytes, iterations: 100000, hash: 'SHA-256' },
      baseKey,
      256
    );
    const derivedHex = Array.from(new Uint8Array(derivedBits), (b) => b.toString(16).padStart(2, '0')).join('');
    if (derivedHex.length !== expectedHex.length) return false;
    let diff = 0;
    for (let i = 0; i < derivedHex.length; i++) {
      diff |= derivedHex.charCodeAt(i) ^ expectedHex.charCodeAt(i);
    }
    return diff === 0;
  }
  return storedHash === pin;
}

export async function hashPinPbkdf2(pin: string): Promise<string> {
  const saltBytes = new Uint8Array(16);
  globalThis.crypto.getRandomValues(saltBytes);
  const saltHex = Array.from(saltBytes, (b) => b.toString(16).padStart(2, '0')).join('');
  const baseKey = await globalThis.crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(pin),
    { name: 'PBKDF2' },
    false,
    ['deriveBits']
  );
  const derivedBits = await globalThis.crypto.subtle.deriveBits(
    { name: 'PBKDF2', salt: saltBytes, iterations: 100000, hash: 'SHA-256' },
    baseKey,
    256
  );
  const derivedHex = Array.from(new Uint8Array(derivedBits), (b) => b.toString(16).padStart(2, '0')).join('');
  return `pbkdf2_sha256$${saltHex}$${derivedHex}`;
}

export async function issueBusinessSession(
  db: PlatformDatabase,
  params: {
    businessId: string;
    userId?: string;
    role?: AuthRole;
    pinProtected: boolean;
    secret: string;
    ttlSeconds?: number;
  }
): Promise<{
  sessionToken: string;
  sid: string;
  businessId: string;
  userId: string;
  role: AuthRole;
  pinProtected: boolean;
  expiresAt: string;
}> {
  const sid = genAuthId('sess');
  const userId = params.userId || `usr_${params.businessId}_owner`;
  const role: AuthRole = params.role || 'owner';
  const ttl = params.ttlSeconds ?? DEFAULT_SESSION_TTL_SECONDS;
  const nowMs = Date.now();
  const expMs = nowMs + ttl * 1000;
  const nowIso = new Date(nowMs).toISOString();
  const expiresAt = new Date(expMs).toISOString();

  const claims: SessionClaims = {
    sid,
    businessId: params.businessId,
    userId,
    role,
    pinProtected: params.pinProtected,
    iat: nowMs,
    exp: expMs,
  };

  const sessionToken = await signTokenPayload(claims, params.secret);
  const tokenHash = await sha256Hex(sessionToken);

  await db.execute(
    `INSERT INTO auth_sessions (
      id, business_id, user_id, role, pin_protected, token_hash,
      created_at, expires_at, last_seen_at, revoked_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
    [
      sid,
      params.businessId,
      userId,
      role,
      params.pinProtected ? 1 : 0,
      tokenHash,
      nowIso,
      expiresAt,
      nowIso,
    ]
  );

  return {
    sessionToken,
    sid,
    businessId: params.businessId,
    userId,
    role,
    pinProtected: params.pinProtected,
    expiresAt,
  };
}

export async function verifyBusinessRequestAccess(
  db: PlatformDatabase,
  params: {
    token: string | null;
    requestedBusinessId?: string | null;
    secret: string;
  }
): Promise<SessionClaims> {
  if (!params.token) {
    throw Object.assign(
      new Error('Authentication required. Provide a valid session token via Authorization header or session cookie.'),
      { statusCode: 401 }
    );
  }

  const claims = await verifyTokenPayload<SessionClaims>(params.token, params.secret);
  if (!claims || !claims.businessId || !claims.sid) {
    throw Object.assign(new Error('Invalid or expired session token. Please re-authenticate.'), {
      statusCode: 401,
    });
  }

  // Enforce tenant match BEFORE any query on another business
  if (params.requestedBusinessId && params.requestedBusinessId !== claims.businessId) {
    throw Object.assign(
      new Error(`Forbidden: session for "${claims.businessId}" cannot access "${params.requestedBusinessId}".`),
      { statusCode: 403 }
    );
  }

  // Verify session is active in auth_sessions registry
  const sessionRow = await db.queryFirst<{
    id: string;
    business_id: string;
    expires_at: string;
    revoked_at: string | null;
    pin_protected: number;
  }>(
    'SELECT id, business_id, expires_at, revoked_at, pin_protected FROM auth_sessions WHERE id = ? LIMIT 1',
    [claims.sid]
  );

  if (!sessionRow || sessionRow.revoked_at || sessionRow.expires_at <= new Date().toISOString()) {
    throw Object.assign(new Error('Session revoked or expired. Please sign in again.'), {
      statusCode: 401,
    });
  }

  // If the business has an owner PIN configured, deny non-PIN sessions
  const ownerRow = await db.queryFirst<{ password_hash: string | null }>(
    "SELECT password_hash FROM users WHERE business_id = ? AND role = 'owner' LIMIT 1",
    [claims.businessId]
  );

  if (ownerRow?.password_hash && !claims.pinProtected) {
    throw Object.assign(
      new Error('Shop security PIN verification required to access this business.'),
      { statusCode: 401, pinRequired: true }
    );
  }

  return claims;
}

export async function revokeBusinessSession(
  db: PlatformDatabase,
  sid: string
): Promise<void> {
  await db.execute('UPDATE auth_sessions SET revoked_at = ? WHERE id = ?', [
    new Date().toISOString(),
    sid,
  ]);
}

export async function revokeUnpinnedSessions(
  db: PlatformDatabase,
  businessId: string
): Promise<void> {
  await db.execute(
    'UPDATE auth_sessions SET revoked_at = ? WHERE business_id = ? AND pin_protected = 0 AND revoked_at IS NULL',
    [new Date().toISOString(), businessId]
  );
}

export async function issueAdminSession(params: {
  email: string;
  name: string;
  secret: string;
  ttlSeconds?: number;
}): Promise<{ adminToken: string; expiresAt: string; email: string; name: string }> {
  const nowMs = Date.now();
  const ttl = params.ttlSeconds ?? 12 * 60 * 60;
  const expMs = nowMs + ttl * 1000;
  const claims: AdminClaims = {
    sid: genAuthId('adm_sess'),
    email: params.email,
    name: params.name,
    role: 'admin',
    iat: nowMs,
    exp: expMs,
  };
  const adminToken = await signTokenPayload(claims, params.secret);
  return {
    adminToken,
    expiresAt: new Date(expMs).toISOString(),
    email: params.email,
    name: params.name,
  };
}

export async function verifyAdminRequestAccess(
  token: string | null,
  secret: string
): Promise<AdminClaims> {
  if (!token) {
    throw Object.assign(new Error('Admin authentication required.'), { statusCode: 401 });
  }
  const claims = await verifyTokenPayload<AdminClaims>(token, secret);
  if (!claims || claims.role !== 'admin') {
    throw Object.assign(new Error('Invalid or expired admin session.'), { statusCode: 401 });
  }
  return claims;
}

export { AUTH_COOKIE_NAMES };
