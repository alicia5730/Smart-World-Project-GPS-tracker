// Pilot authentication: one operator password, HMAC-signed HttpOnly session cookie.
// Move to per-user identity (Cloudflare Access / enterprise SSO) before multi-customer use.
const SESSION_SECONDS = 8 * 60 * 60;
const LOCK_SECONDS = 15 * 60;
const MAX_FAILED = 5;
const enc = new TextEncoder();

export function secretsConfigured(env) {
  return typeof env.DASHBOARD_PASSWORD === 'string' && env.DASHBOARD_PASSWORD.length >= 16 &&
    typeof env.SESSION_SECRET === 'string' && env.SESSION_SECRET.length >= 32 &&
    typeof env.TTN_WEBHOOK_PASSWORD === 'string' && env.TTN_WEBHOOK_PASSWORD.length >= 24 &&
    ![env.DASHBOARD_PASSWORD, env.SESSION_SECRET, env.TTN_WEBHOOK_PASSWORD].some(v => /^(PASTE_|REPLACE_)/.test(v));
}

export async function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  // Compare constant-length digests; don't early-exit on matched prefixes.
  const [da, db] = await Promise.all([
    crypto.subtle.digest('SHA-256', enc.encode(a)),
    crypto.subtle.digest('SHA-256', enc.encode(b)),
  ]);
  const x = new Uint8Array(da), y = new Uint8Array(db);
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i] ^ y[i];
  return diff === 0;
}

const base64url = bytes => btoa(String.fromCharCode(...new Uint8Array(bytes)))
  .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');

async function hmac(secret, message) {
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return base64url(await crypto.subtle.sign('HMAC', key, enc.encode(message)));
}

export async function createSession(secret) {
  const nonce = base64url(crypto.getRandomValues(new Uint8Array(20)));
  const expiresAt = Math.floor(Date.now() / 1000) + SESSION_SECONDS;
  const message = `${nonce}.${expiresAt}`;
  return `${message}.${await hmac(secret, message)}`;
}

export async function hasSession(request, secret) {
  if (!secret) return false;
  const cookie = (request.headers.get('Cookie') || '').split(';')
    .map(x => x.trim()).find(x => x.startsWith('rm_session='));
  if (!cookie) return false;
  const value = cookie.slice('rm_session='.length);
  const match = /^([A-Za-z0-9_-]{20,60})\.(\d{10})\.([A-Za-z0-9_-]{43})$/.exec(value);
  if (!match) return false;
  if (Number(match[2]) <= Math.floor(Date.now() / 1000)) return false;
  // Limit tokens whose expiry is arbitrarily far into the future.
  if (Number(match[2]) > Math.floor(Date.now() / 1000) + SESSION_SECONDS) return false;
  return safeEqual(match[3], await hmac(secret, `${match[1]}.${match[2]}`));
}

export function sessionCookie(request, value) {
  const isLocal = ['localhost', '127.0.0.1'].includes(new URL(request.url).hostname);
  return `rm_session=${value}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${SESSION_SECONDS}${isLocal ? '' : '; Secure'}`;
}

export function clearCookie(request) {
  const isLocal = ['localhost', '127.0.0.1'].includes(new URL(request.url).hostname);
  return `rm_session=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0${isLocal ? '' : '; Secure'}`;
}

async function clientHash(request, secret) {
  // Avoid storing raw addresses in the database, and avoid letting clients set a bypass key.
  const ip = request.headers.get('CF-Connecting-IP') || 'local-or-unknown';
  const digest = await crypto.subtle.digest('SHA-256', enc.encode(`${secret}:${ip}`));
  return Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('');
}

export async function checkPassword(request, env, submitted) {
  const client = await clientHash(request, env.SESSION_SECRET);
  const now = Math.floor(Date.now() / 1000);
  const record = await env.DB.prepare('SELECT blocked_until FROM login_attempts WHERE client_hash = ?')
    .bind(client).first();
  if (record && record.blocked_until > now) return { ok: false, limited: true };
  if (await safeEqual(submitted, env.DASHBOARD_PASSWORD)) {
    await env.DB.prepare('DELETE FROM login_attempts WHERE client_hash=?').bind(client).run();
    return { ok: true, limited: false };
  }
  await env.DB.prepare(`INSERT INTO login_attempts(client_hash, failed_count, last_failed_at, blocked_until)
    VALUES (?, 1, ?, 0)
    ON CONFLICT(client_hash) DO UPDATE SET
    failed_count = CASE WHEN excluded.last_failed_at - login_attempts.last_failed_at >= ? THEN 1 ELSE login_attempts.failed_count+1 END,
    last_failed_at = excluded.last_failed_at,
    blocked_until = CASE WHEN (CASE WHEN excluded.last_failed_at - login_attempts.last_failed_at >= ? THEN 1 ELSE login_attempts.failed_count+1 END) >= ? THEN excluded.last_failed_at + ? ELSE 0 END`)
    .bind(client, now, LOCK_SECONDS, LOCK_SECONDS, MAX_FAILED, LOCK_SECONDS).run();
  return { ok: false, limited: false };
}
