// RFC 6238 / RFC 4226 TOTP compatible with the original dashboard (SHA1, 30s, 6 digits).
// Never log the base32 secret, TOTP code, cookie or one-time invitation token.
import qrGenerator from 'qrcode-generator';
const enc = new TextEncoder();
const b64url = value => btoa(String.fromCharCode(...new Uint8Array(value)))
  .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');

export function randomToken(bytes = 32) {
  return b64url(crypto.getRandomValues(new Uint8Array(bytes)));
}
export function randomBase32(bytes = 20) {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  const raw = crypto.getRandomValues(new Uint8Array(bytes));
  let bits = 0, value = 0, result = '';
  for (const byte of raw) {
    value = (value << 8) | byte; bits += 8;
    while (bits >= 5) { result += alphabet[(value >>> (bits - 5)) & 31]; bits -= 5; }
  }
  if (bits) result += alphabet[(value << (5 - bits)) & 31];
  return result;
}
export function base32Decode(text) {
  if (!/^[A-Z2-7]{16,128}$/.test(String(text || ''))) throw new Error('Ongeldige TOTP-sleutel');
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let bits = 0, value = 0; const result = [];
  for (const char of text) {
    value = (value << 5) | alphabet.indexOf(char); bits += 5;
    if (bits >= 8) { result.push((value >>> (bits - 8)) & 255); bits -= 8; }
  }
  return new Uint8Array(result);
}
export async function sha256(text) {
  return b64url(await crypto.subtle.digest('SHA-256', enc.encode(text)));
}
export async function safeEqual(left, right) {
  if (typeof left !== 'string' || typeof right !== 'string') return false;
  const [a, b] = await Promise.all([crypto.subtle.digest('SHA-256', enc.encode(left)), crypto.subtle.digest('SHA-256', enc.encode(right))]);
  const aa = new Uint8Array(a), bb = new Uint8Array(b);
  let mismatch = 0;
  for (let i = 0; i < aa.length; i++) mismatch |= aa[i] ^ bb[i];
  return mismatch === 0;
}
export async function verifyTotp(secret, token, nowMs = Date.now()) {
  if (!/^\d{6}$/.test(String(token || ''))) return false;
  const key = await crypto.subtle.importKey('raw', base32Decode(secret), { name: 'HMAC', hash: 'SHA-1' }, false, ['sign']);
  const window = Math.floor(nowMs / 30000);
  let ok = 0;
  for (const step of [window - 1, window, window + 1]) {
    const counter = new Uint8Array(8);
    new DataView(counter.buffer).setUint32(4, step, false);
    const hmac = new Uint8Array(await crypto.subtle.sign('HMAC', key, counter));
    const n = hmac[19] & 15;
    const code = (((hmac[n] & 127) << 24) | (hmac[n + 1] << 16) | (hmac[n + 2] << 8) | hmac[n + 3]) % 1000000;
    ok |= Number(String(code).padStart(6, '0') === token);
  }
  return ok === 1;
}
async function hmac(secret, text) {
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return b64url(await crypto.subtle.sign('HMAC', key, enc.encode(text)));
}
const SESSION_AGE = 8 * 60 * 60;
export async function makeSession(secret, phone) {
  const data = b64url(enc.encode(JSON.stringify({ phone, exp: Math.floor(Date.now()/1000) + SESSION_AGE, nonce: randomToken(16) })));
  return `${data}.${await hmac(secret, data)}`;
}
export async function readSession(request, secret) {
  if (typeof secret !== 'string' || secret.length < 32) return null;
  const cookie = (request.headers.get('Cookie') || '').split(';').map(x => x.trim())
    .find(x => x.startsWith('rm_sso_session='));
  if (!cookie) return null;
  const token = cookie.slice('rm_sso_session='.length);
  const sep = token.lastIndexOf('.');
  if (sep < 1 || token.length > 700) return null;
  const payload = token.slice(0, sep), signature = token.slice(sep + 1);
  if (!await safeEqual(signature, await hmac(secret, payload))) return null;
  try {
    const data = JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(payload.replace(/-/g,'+').replace(/_/g,'/')), x => x.charCodeAt(0))));
    const now = Math.floor(Date.now() / 1000);
    if (typeof data.phone !== 'string' || !/^0\d{9}$/.test(data.phone) ||
      !Number.isInteger(data.exp) || data.exp <= now || data.exp > now + SESSION_AGE) return null;
    return data.phone;
  } catch { return null; }
}
export function sessionCookie(request, token) {
  const local = ['127.0.0.1','localhost'].includes(new URL(request.url).hostname);
  return `rm_sso_session=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${SESSION_AGE}${local ? '' : '; Secure'}`;
}
export function clearCookie(request) {
  const local = ['127.0.0.1','localhost'].includes(new URL(request.url).hostname);
  return `rm_sso_session=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0${local ? '' : '; Secure'}`;
}
export function normalizePhone(phone) {
  let digits = String(phone || '').replace(/[\s\-().]/g, '');
  if (digits.startsWith('+31')) digits = '0' + digits.slice(3);
  else if (digits.startsWith('0031')) digits = '0' + digits.slice(4);
  return digits;
}
export function isDutchPhone(phone) { return /^0\d{9}$/.test(phone); }
export function provisioning(secret, phone) {
  const uri = `otpauth://totp/RM%20Verkeerstechniek:${encodeURIComponent(phone)}?secret=${secret}&issuer=RM%20Verkeerstechniek&algorithm=SHA1&digits=6&period=30`;
  // QR is built inside the Worker. It is never transmitted to an external QR service.
  const qr = qrGenerator(0, 'M'); qr.addData(uri); qr.make();
  const svg = qr.createSvgTag({ cellSize: 5, margin: 3 });
  return { qrDataUrl: `data:image/svg+xml;base64,${btoa(svg)}`, manualSecret: secret };
}
