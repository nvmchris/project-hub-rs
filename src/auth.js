// Password hashing and signed session cookies. Uses only Node's built-in
// crypto: scrypt for the password, HMAC-SHA256 for tamper-proof session
// cookies. No external dependencies.
import { scryptSync, randomBytes, timingSafeEqual, createHmac } from 'node:crypto';

const SCRYPT_KEYLEN = 64;
const COOKIE_NAME = 'hub_session';
const SESSION_TTL_MS = 1000 * 60 * 60 * 24 * 14; // 14 days

// Derive a salted scrypt hash, stored as "salt:hash" (both hex).
export function hashPassword(password) {
  const salt = randomBytes(16).toString('hex');
  const hash = scryptSync(password, salt, SCRYPT_KEYLEN).toString('hex');
  return `${salt}:${hash}`;
}

export function verifyPassword(password, stored) {
  const [salt, hash] = String(stored).split(':');
  if (!salt || !hash) return false;
  const expected = Buffer.from(hash, 'hex');
  const actual = scryptSync(password, salt, SCRYPT_KEYLEN);
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}

export function newSessionSecret() {
  return randomBytes(32).toString('hex');
}

// A session token is "expiry.signature". The signature covers the expiry so
// the client cannot extend its own session.
export function createSessionToken(secret) {
  const expiry = String(Date.now() + SESSION_TTL_MS);
  const sig = sign(expiry, secret);
  return `${expiry}.${sig}`;
}

export function verifySessionToken(token, secret) {
  if (!token) return false;
  const dot = token.lastIndexOf('.');
  if (dot < 0) return false;
  const expiry = token.slice(0, dot);
  const sig = token.slice(dot + 1);
  const expected = sign(expiry, secret);
  if (sig.length !== expected.length) return false;
  if (!timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) return false;
  return Number(expiry) > Date.now();
}

function sign(value, secret) {
  return createHmac('sha256', secret).update(value).digest('hex');
}

export function parseCookies(header = '') {
  const out = {};
  for (const part of header.split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

export function sessionCookie(token) {
  // HttpOnly so page scripts can't read it; SameSite=Lax is fine for a
  // single-origin launcher; no Secure flag because traffic rides the
  // encrypted tailnet (WireGuard) rather than TLS.
  const maxAge = Math.floor(SESSION_TTL_MS / 1000);
  return `${COOKIE_NAME}=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${maxAge}`;
}

export function clearCookie() {
  return `${COOKIE_NAME}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0`;
}

export { COOKIE_NAME };
