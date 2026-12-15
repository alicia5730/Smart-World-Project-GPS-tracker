const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const QRCode = require('qrcode');
const db = require('./db');

const PORT = process.env.PORT || 8080;
const HOST = process.env.HOST || '127.0.0.1'; // bind lokaal; externe hosting vereist HTTPS
const ALLOWED_PHONE = '0683143242';
const INITIAL_ADMIN_PHONE = '0683143242';
const CONFIG_PATH = path.join(__dirname, '.auth-config.json');
const SESSION_COOKIE = 'rm_sso_session';
const REMEMBER_PHONE_COOKIE = 'rm_remembered_phone';
const SESSION_TTL_MS = 8 * 60 * 60 * 1000; // 8 uur
const LIVE_DATA_PATH = path.join(__dirname, "data", "live-trackers.json");
const sseClients = new Set();

// Bij een atomische JSON-snapshotvervanging krijgen open dashboards direct een hint.
// De browser haalt vervolgens alleen JSON op; pagina/kaart blijven intact.
fs.watchFile(LIVE_DATA_PATH, { interval: 1000 }, (now, before) => {
  if (now.mtimeMs === before.mtimeMs && now.size === before.size) return;
  for (const response of sseClients) {
    try { response.write('event: trackers\\ndata: {}\\n\\n'.replace(/\\n/g, '\n')); }
    catch (_) { sseClients.delete(response); }
  }
});
const REMEMBER_PHONE_TTL_SEC = 14 * 24 * 60 * 60; // 14 dagen

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.json': 'application/json; charset=utf-8'
};

// Base32 helpers voor RFC 6238 TOTP (Google / Microsoft Authenticator)
const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

function toBase32(buffer) {
  let bits = 0;
  let value = 0;
  let output = '';
  for (const byte of buffer) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      output += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) {
    output += BASE32_ALPHABET[(value << (5 - bits)) & 31];
  }
  return output;
}

function fromBase32(base32) {
  const clean = base32.toUpperCase().replace(/[^A-Z2-7]/g, '');
  let bits = 0;
  let value = 0;
  const bytes = [];
  for (const char of clean) {
    const idx = BASE32_ALPHABET.indexOf(char);
    if (idx === -1) continue;
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return Buffer.from(bytes);
}

function generateTotp(secretBase32, counter) {
  const key = fromBase32(secretBase32);
  const buf = Buffer.alloc(8);
  buf.writeBigUInt64BE(BigInt(counter));
  const hmac = crypto.createHmac('sha1', key).update(buf).digest();
  const offset = hmac[hmac.length - 1] & 0x0f;
  const code =
    ((hmac[offset] & 0x7f) << 24) |
    ((hmac[offset + 1] & 0xff) << 16) |
    ((hmac[offset + 2] & 0xff) << 8) |
    (hmac[offset + 3] & 0xff);
  return String(code % 1000000).padStart(6, '0');
}

function verifyTotp(secretBase32, token) {
  const clean = String(token || '').replace(/\s+/g, '');
  if (!/^\d{6}$/.test(clean)) return false;
  const nowStep = Math.floor(Date.now() / 1000 / 30);
  // Sta ±1 tijdstap (30s) toe voor kleine klokafwijkingen
  for (const delta of [-1, 0, 1]) {
    if (generateTotp(secretBase32, nowStep + delta) === clean) {
      return true;
    }
  }
  return false;
}

function loadOrCreateAuthConfig() {
  if (fs.existsSync(CONFIG_PATH)) {
    try {
      return JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
    } catch {
      // Hermaak bij corrupt bestand
    }
  }
  const config = {
    phone: INITIAL_ADMIN_PHONE,
    totpSecret: toBase32(crypto.randomBytes(20)),
    sessionSecret: crypto.randomBytes(32).toString('hex'),
    isPaired: false
  };
  fs.writeFileSync(CONFIG_PATH, JSON.stringify(config, null, 2), 'utf8');
  return config;
}

let authConfig = loadOrCreateAuthConfig();
const otpFailures = new Map();

function isLoopback(req) {
  return ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress);
}
function otpBlocked(req) {
  const ip = req.socket.remoteAddress || 'unknown';
  const attempts = (otpFailures.get(ip) || []).filter(t => Date.now() - t < 15 * 60 * 1000);
  otpFailures.set(ip, attempts);
  return attempts.length >= 8;
}
function otpFailed(req) {
  const ip = req.socket.remoteAddress || 'unknown';
  const attempts = (otpFailures.get(ip) || []).filter(t => Date.now() - t < 15 * 60 * 1000);
  attempts.push(Date.now());
  otpFailures.set(ip, attempts);
}
function otpSucceeded(req) {
  otpFailures.delete(req.socket.remoteAddress || 'unknown');
}
db.ensureInitialAdmin(INITIAL_ADMIN_PHONE, authConfig.totpSecret, authConfig.isPaired);

function normalizeDutchPhone(raw) {
  return db.normalizeDutchPhone(raw);
}

function signSession(phone) {
  const exp = Date.now() + SESSION_TTL_MS;
  const payload = Buffer.from(JSON.stringify({ phone, exp })).toString('base64url');
  const sig = crypto
    .createHmac('sha256', authConfig.sessionSecret)
    .update(payload)
    .digest('base64url');
  return `${payload}.${sig}`;
}

function parseSessionFromReq(req) {
  const cookieHeader = req.headers.cookie || '';
  const match = cookieHeader
    .split(';')
    .map((c) => c.trim())
    .find((c) => c.startsWith(`${SESSION_COOKIE}=`));
  if (!match) return null;

  const token = match.slice(SESSION_COOKIE.length + 1);
  const [payload, sig] = token.split('.');
  if (!payload || !sig) return null;

  const expectedSig = crypto
    .createHmac('sha256', authConfig.sessionSecret)
    .update(payload)
    .digest('base64url');

  const sigBuf = Buffer.from(sig);
  const expBuf = Buffer.from(expectedSig);
  if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
    return null;
  }

  try {
    const data = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    if (!data.exp || Date.now() > data.exp) return null;
    const user = db.getUserByPhone(data.phone);
    if (!user || !user.active) return null;
    return { phone: user.phone, name: user.name, role: user.role, exp: data.exp };
  } catch {
    return null;
  }
}

function sendJson(res, status, data, extraHeaders = {}) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...extraHeaders
  });
  res.end(JSON.stringify(data));
}

function readJsonBody(req, maxBytes = 16 * 1024) {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', (chunk) => {
      body += chunk;
      if (body.length > maxBytes) {
        reject(new Error('Payload te groot'));
        req.destroy();
      }
    });
    req.on('end', () => {
      try {
        resolve(body ? JSON.parse(body) : {});
      } catch {
        reject(new Error('Ongeldige JSON'));
      }
    });
  });
}

const server = http.createServer(async (req, res) => {
  let urlPath;
  try { urlPath = decodeURIComponent((req.url || '/').split('?')[0]); }
  catch (_) { return sendJson(res, 400, { error: 'Ongeldige URL' }); }

  // API endpoints
  if (urlPath === '/api/me' && req.method === 'GET') {
    const session = parseSessionFromReq(req);
    if (!session) return sendJson(res, 401, { authenticated: false });
    return sendJson(res, 200, {
      authenticated: true,
      phone: session.phone,
      name: session.name,
      role: session.role
    });
  }

  if (urlPath === '/api/auth/start' && req.method === 'POST') {
    try {
      const { phone } = await readJsonBody(req);
      const user = db.getUserByPhone(phone);
      if (!user || !user.active) {
        return sendJson(res, 403, {
          ok: false,
          error: 'Onbekend of geblokkeerd telefoonnummer. Neem contact op met een beheerder.'
        });
      }

      // De QR-secret mag nooit opnieuw via een onbeveiligde publieke API uitlekken.
      // Eerste koppeling alleen vanuit de browser op dezelfde computer.
      if (!authConfig.isPaired && !isLoopback(req)) {
        return sendJson(res, 403, { ok: false, error: 'Eerste Authenticator-koppeling kan alleen via localhost.' });
      }
      const otpauthUrl = `otpauth://totp/RM%20Verkeerstechniek:${ALLOWED_PHONE}?secret=${authConfig.totpSecret}&issuer=RM%20Verkeerstechniek`;
      const needsSetup = !authConfig.isPaired && isLoopback(req);
      const otpauthUrl = `otpauth://totp/RM%20Verkeerstechniek:${user.phone}?secret=${user.totpSecret}&issuer=RM%20Verkeerstechniek`;
      const needsSetup = !user.isPaired;
      const qrDataUrl = needsSetup ? await QRCode.toDataURL(otpauthUrl, { width: 200, margin: 1 }) : null;

      return sendJson(res, 200, {
        ok: true,
        phone: user.phone,
        name: user.name,
        isPaired: user.isPaired,
        qrDataUrl,
        manualSecret: needsSetup ? user.totpSecret : null
      });
    } catch (err) {
      return sendJson(res, 400, { ok: false, error: err.message });
    }
  }

  if (urlPath === '/api/auth/verify' && req.method === 'POST') {
    try {
      const { phone, code } = await readJsonBody(req);
      const user = db.getUserByPhone(phone);
      if (!user || !user.active) {
        return sendJson(res, 403, { ok: false, error: 'Niet geautoriseerd telefoonnummer.' });
      }
      if (otpBlocked(req)) {
        return sendJson(res, 429, { ok: false, error: 'Te veel pogingen. Probeer over 15 minuten opnieuw.' });
      }
      if (!verifyTotp(authConfig.totpSecret, code)) {
        otpFailed(req);
      if (!verifyTotp(user.totpSecret, code)) {
        return sendJson(res, 401, {
          ok: false,
          error: 'Ongeldige 6-cijferige code. Controleer je Authenticator-app.'
        });
      }
      otpSucceeded(req);

      db.markUserPairedAndLogin(user.phone);
      db.logAudit({
        actorPhone: user.phone,
        actorName: user.name,
        action: 'LOGIN',
        details: `Ingelogd via Authenticator SSO (${user.role})`
      });
      const sessionToken = signSession(user.phone);
      return sendJson(
        res,
        200,
        { ok: true, phone: user.phone, name: user.name, role: user.role },
        {
          'Set-Cookie': [
            `${SESSION_COOKIE}=${sessionToken}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${Math.floor(
              SESSION_TTL_MS / 1000
            )}`,
            `${REMEMBER_PHONE_COOKIE}=${encodeURIComponent(
              user.phone
            )}; SameSite=Lax; Path=/; Max-Age=${REMEMBER_PHONE_TTL_SEC}`
          ]
        }
      );
    } catch (err) {
      return sendJson(res, 400, { ok: false, error: err.message });
    }
  }

  if (urlPath === '/api/auth/logout' && req.method === 'POST') {
    return sendJson(
      res,
      200,
      { ok: true },
      { 'Set-Cookie': `${SESSION_COOKIE}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0` }
    );
  }

  // Geauthenticeerde JSON API: geen externe Excel-download nodig voor live-updates.
  if (urlPath === '/api/trackers' && req.method === 'GET') {
    if (!parseSessionFromReq(req)) return sendJson(res, 401, { error: 'Inloggen vereist' });
    return fs.readFile(LIVE_DATA_PATH, (err, payload) => {
      if (err) {
        if (err.code === 'ENOENT') return sendJson(res, 200, { version: 1, trackers: [] });
        return sendJson(res, 503, { error: 'Livegegevens tijdelijk onbeschikbaar' });
      }
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff'
      });
      return res.end(payload);
    });
  }

  // Server-Sent Events: meld wijzigingen, zonder HTML, tabel of kaart te herladen.
  if (urlPath === '/api/live' && req.method === 'GET') {
    if (!parseSessionFromReq(req)) return sendJson(res, 401, { error: 'Inloggen vereist' });
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      'Connection': 'keep-alive',
      'X-Accel-Buffering': 'no'
    });
    res.write('retry: 3000\\n\\n'.replace(/\\n/g, '\n'));
    sseClients.add(res);
    const ping = setInterval(() => {
      if (!res.destroyed) res.write(': keepalive\\n\\n'.replace(/\\n/g, '\n'));
    }, 25000);
    req.on('close', () => { clearInterval(ping); sseClients.delete(res); });
    return;
  }

  // Gevoelige trackerdata alleen achter een ingelogde sessie beschikbaar.
  if (urlPath.startsWith('/data/') && !parseSessionFromReq(req)) {
    return sendJson(res, 401, { error: 'Inloggen vereist' });
  }
  // Het ruwe live JSON-bestand is alleen via de API te openen.
  if (urlPath === '/data/live-trackers.json') {
    return sendJson(res, 403, { error: 'Gebruik /api/trackers' });
  }

  // Alleen noodzakelijke dashboardsources serveren. Geen node_modules,
  // authenticatiebestanden, back-ups, interne data of andere lokale bestanden.
  const allowedPage = new Set(['/', '/index.html', '/styles.css', '/app.js', '/live-data.js', '/favicon.ico']);
  const allowedAsset = urlPath.startsWith('/assets/') && /\.(?:svg|png|jpe?g|webp)$/i.test(urlPath);
  const allowedExcel = urlPath === '/data/trackers.xlsx';
  if (!allowedPage.has(urlPath) && !allowedAsset && !allowedExcel) {
    return sendJson(res, 404, { error: 'Niet gevonden' });
  }
  // Statische bestanden serveren
  const safePath = urlPath === '/' ? '/index.html' : urlPath;
  const filePath = path.normalize(path.join(__dirname, safePath));
  if ((filePath !== __dirname && !filePath.startsWith(__dirname + path.sep)) ||
      filePath.endsWith('.auth-config.json') || filePath.includes(path.sep + '.git' + path.sep)) {
  // Admin API: Telefoonnummers & gebruikers beheren
  if (urlPath === '/api/admin/users' && req.method === 'GET') {
    const session = parseSessionFromReq(req);
    if (!session) return sendJson(res, 401, { error: 'Inloggen vereist.' });
    if (session.role !== 'admin') return sendJson(res, 403, { error: 'Alleen beheerders hebben toegang.' });
    return sendJson(res, 200, { ok: true, users: db.listUsers() });
  }

  if (urlPath === '/api/admin/audit-logs' && req.method === 'GET') {
    const session = parseSessionFromReq(req);
    if (!session) return sendJson(res, 401, { error: 'Inloggen vereist.' });
    if (session.role !== 'admin') return sendJson(res, 403, { error: 'Alleen beheerders hebben toegang.' });
    return sendJson(res, 200, { ok: true, logs: db.listAuditLogs(100) });
  }

  if (urlPath === '/api/admin/users' && req.method === 'POST') {
    const session = parseSessionFromReq(req);
    if (!session) return sendJson(res, 401, { error: 'Inloggen vereist.' });
    if (session.role !== 'admin') return sendJson(res, 403, { error: 'Alleen beheerders hebben toegang.' });
    try {
      const body = await readJsonBody(req);
      const created = db.createUser({
        phone: body.phone,
        name: body.name,
        role: body.role,
        totpSecret: toBase32(crypto.randomBytes(20))
      });
      db.logAudit({
        actorPhone: session.phone,
        actorName: session.name,
        action: 'USER_CREATED',
        details: `Gebruiker ${created.phone} (${created.name}) toegevoegd met rol ${created.role}`
      });
      return sendJson(res, 201, { ok: true, user: created });
    } catch (err) {
      return sendJson(res, 400, { ok: false, error: err.message });
    }
  }

  if (urlPath.startsWith('/api/admin/users/') && urlPath.endsWith('/reset-totp') && req.method === 'POST') {
    const session = parseSessionFromReq(req);
    if (!session) return sendJson(res, 401, { error: 'Inloggen vereist.' });
    if (session.role !== 'admin') return sendJson(res, 403, { error: 'Alleen beheerders hebben toegang.' });
    try {
      const targetPhone = decodeURIComponent(
        urlPath.slice('/api/admin/users/'.length, -'/reset-totp'.length)
      );
      const updated = db.resetUserTotp(targetPhone, toBase32(crypto.randomBytes(20)));
      db.logAudit({
        actorPhone: session.phone,
        actorName: session.name,
        action: 'USER_QR_RESET',
        details: `Authenticator QR gereset voor ${updated.phone}`
      });
      return sendJson(res, 200, { ok: true, ...updated });
    } catch (err) {
      return sendJson(res, 400, { ok: false, error: err.message });
    }
  }

  if (urlPath.startsWith('/api/admin/users/') && req.method === 'PUT') {
    const session = parseSessionFromReq(req);
    if (!session) return sendJson(res, 401, { error: 'Inloggen vereist.' });
    if (session.role !== 'admin') return sendJson(res, 403, { error: 'Alleen beheerders hebben toegang.' });
    try {
      const targetPhone = normalizeDutchPhone(decodeURIComponent(urlPath.slice('/api/admin/users/'.length)));
      const body = await readJsonBody(req);
      if (targetPhone === session.phone && (body.active === false || (body.role && body.role !== 'admin'))) {
        return sendJson(res, 400, { ok: false, error: 'Je kunt je eigen beheerdersaccount niet blokkeren of degraderen.' });
      }
      const updated = db.updateUser(targetPhone, body);
      db.logAudit({
        actorPhone: session.phone,
        actorName: session.name,
        action: 'USER_UPDATED',
        details: `Gebruiker ${updated.phone} bijgewerkt (naam: ${updated.name}, rol: ${updated.role}, actief: ${updated.active ? 'ja' : 'nee'})`
      });
      return sendJson(res, 200, { ok: true, user: updated });
    } catch (err) {
      return sendJson(res, 400, { ok: false, error: err.message });
    }
  }

  if (urlPath.startsWith('/api/admin/users/') && req.method === 'DELETE') {
    const session = parseSessionFromReq(req);
    if (!session) return sendJson(res, 401, { error: 'Inloggen vereist.' });
    if (session.role !== 'admin') return sendJson(res, 403, { error: 'Alleen beheerders hebben toegang.' });
    try {
      const targetPhone = normalizeDutchPhone(decodeURIComponent(urlPath.slice('/api/admin/users/'.length)));
      if (targetPhone === session.phone) {
        return sendJson(res, 400, { ok: false, error: 'Je kunt je eigen account niet verwijderen.' });
      }
      const result = db.deleteUser(targetPhone);
      db.logAudit({
        actorPhone: session.phone,
        actorName: session.name,
        action: 'USER_DELETED',
        details: `Gebruiker ${targetPhone} verwijderd`
      });
      return sendJson(res, 200, { ok: true, ...result });
    } catch (err) {
      return sendJson(res, 400, { ok: false, error: err.message });
    }
  }

  // SQLite Data API (beveiligd achter SSO-sessie)
  if (urlPath === '/api/data' && req.method === 'GET') {
    const session = parseSessionFromReq(req);
    if (!session) return sendJson(res, 401, { error: 'Inloggen vereist.' });
    return sendJson(res, 200, db.getAllData());
  }

  if (urlPath === '/api/import' && req.method === 'POST') {
    const session = parseSessionFromReq(req);
    if (!session) return sendJson(res, 401, { error: 'Inloggen vereist.' });
    if (session.role === 'viewer') return sendJson(res, 403, { ok: false, error: 'Alleen-lezen accounts mogen geen gegevens importeren.' });
    try {
      const payload = await readJsonBody(req, 10 * 1024 * 1024);
      const result = db.importBulk(payload);
      db.logAudit({
        actorPhone: session.phone,
        actorName: session.name,
        action: 'EXCEL_IMPORT',
        details: `Excel geïmporteerd (${result.projectsCount} projecten, ${result.trackersCount} trackers)`
      });
      return sendJson(res, 200, { ok: true, ...result });
    } catch (err) {
      return sendJson(res, 400, { ok: false, error: err.message });
    }
  }

  // US-01: Project aanmaken
  if (urlPath === '/api/projects' && req.method === 'POST') {
    const session = parseSessionFromReq(req);
    if (!session) return sendJson(res, 401, { error: 'Inloggen vereist.' });
    if (session.role === 'viewer') return sendJson(res, 403, { ok: false, error: 'Alleen-lezen accounts mogen geen projecten aanmaken.' });
    try {
      const body = await readJsonBody(req);
      const created = db.createProject(body);
      db.logAudit({
        actorPhone: session.phone,
        actorName: session.name,
        action: 'PROJECT_CREATED',
        details: `Project ${created.project} (${created.projectNumber}) aangemaakt`
      });
      return sendJson(res, 201, { ok: true, project: created });
    } catch (err) {
      return sendJson(res, 400, { ok: false, error: err.message });
    }
  }

  // US-03: Project bijwerken / afronden
  if (urlPath.startsWith('/api/projects/') && req.method === 'PUT') {
    const session = parseSessionFromReq(req);
    if (!session) return sendJson(res, 401, { error: 'Inloggen vereist.' });
    if (session.role === 'viewer') return sendJson(res, 403, { ok: false, error: 'Alleen-lezen accounts mogen geen projecten wijzigen.' });
    try {
      const projectNumber = decodeURIComponent(urlPath.slice('/api/projects/'.length));
      const body = await readJsonBody(req);
      const updated = db.updateProject(projectNumber, body);
      db.logAudit({
        actorPhone: session.phone,
        actorName: session.name,
        action: 'PROJECT_UPDATED',
        details: `Project ${updated.project} (${updated.projectNumber}) bijgewerkt — status: ${updated.status}`
      });
      return sendJson(res, 200, { ok: true, project: updated });
    } catch (err) {
      return sendJson(res, 400, { ok: false, error: err.message });
    }
  }

  // US-02: Materiaal + GPS-tracker registreren
  if (urlPath === '/api/trackers' && req.method === 'POST') {
    const session = parseSessionFromReq(req);
    if (!session) return sendJson(res, 401, { error: 'Inloggen vereist.' });
    if (session.role === 'viewer') return sendJson(res, 403, { ok: false, error: 'Alleen-lezen accounts mogen geen materialen toevoegen.' });
    try {
      const body = await readJsonBody(req);
      const created = db.createTracker(body);
      db.logAudit({
        actorPhone: session.phone,
        actorName: session.name,
        action: 'TRACKER_CREATED',
        details: `Materiaal ${created.materiaal} (${created.devEui}) geregistreerd${created.project ? ` op ${created.project}` : ''}`
      });
      return sendJson(res, 201, { ok: true, tracker: created });
    } catch (err) {
      return sendJson(res, 400, { ok: false, error: err.message });
    }
  }

  // US-03: Materiaal koppelen, ontkoppelen of overplaatsen
  if (urlPath.startsWith('/api/trackers/') && urlPath.endsWith('/assign') && req.method === 'POST') {
    const session = parseSessionFromReq(req);
    if (!session) return sendJson(res, 401, { error: 'Inloggen vereist.' });
    if (session.role === 'viewer') return sendJson(res, 403, { ok: false, error: 'Alleen-lezen accounts mogen geen materialen verplaatsen.' });
    try {
      const trackerId = decodeURIComponent(
        urlPath.slice('/api/trackers/'.length, -'/assign'.length)
      );
      const body = await readJsonBody(req);
      const updated = db.assignTrackerToProject(trackerId, body.project || null, body.note || 'Bijgewerkt');
      db.logAudit({
        actorPhone: session.phone,
        actorName: session.name,
        action: 'TRACKER_ASSIGNED',
        details: `Materiaal ${trackerId} ${updated.project ? `gekoppeld aan ${updated.project}` : 'ontkoppeld'}`
      });
      return sendJson(res, 200, { ok: true, ...updated });
    } catch (err) {
      return sendJson(res, 400, { ok: false, error: err.message });
    }
  }

  // LoRaWAN Webhook (ondersteunt zowel JSON als TTN v3 10-byte base64 payload)
  if (urlPath === '/api/lorawan/uplink' && req.method === 'POST') {
    try {
      const body = await readJsonBody(req, 64 * 1024);
      const devEui = body.devEui || body?.end_device_ids?.dev_eui;
      let lat = body.lat;
      let lon = body.lon;
      let batterijPct = body.batterijPct;

      const frmPayload = body?.uplink_message?.frm_payload;
      if (frmPayload && (lat == null || lon == null)) {
        const buf = Buffer.from(frmPayload, 'base64');
        if (buf.length >= 9) {
          const rawLat = buf.readInt32BE(0) / 1e6;
          const rawLon = buf.readInt32BE(4) / 1e6;
          if (!(rawLat === 0 && rawLon === 0)) {
            lat = rawLat;
            lon = rawLon;
          }
          batterijPct = buf.readUInt8(8);
        }
      }

      const saved = db.recordUplink({
        devEui,
        lat,
        lon,
        batterijPct,
        batterijSpanning: body.batterijSpanning,
        locatieNaam: body.locatieNaam
      });
      return sendJson(res, 200, { ok: true, ...saved });
    } catch (err) {
      return sendJson(res, 400, { ok: false, error: err.message });
    }
  }

  // Bescherm het Excel-databestand achter de SSO-sessie
  if (urlPath === '/data/trackers.xlsx') {
    const session = parseSessionFromReq(req);
    if (!session) {
      return sendJson(res, 401, { error: 'Inloggen vereist om trackerdata te openen.' });
    }
  }

  // Statische bestanden serveren (blokkeer config & SQLite databasebestanden)
  const safePath = urlPath === '/' ? '/index.html' : urlPath;
  const filePath = path.normalize(path.join(__dirname, safePath));
  if (
    !filePath.startsWith(__dirname) ||
    filePath.endsWith('.auth-config.json') ||
    filePath.includes('.db')
  ) {
    res.writeHead(403);
    return res.end('Forbidden');
  }

  fs.readFile(filePath, (err, content) => {
    if (err) {
      res.writeHead(404);
      return res.end('Not found');
    }
    const ext = path.extname(filePath).toLowerCase();
    res.writeHead(200, { 'Content-Type': MIME_TYPES[ext] || 'application/octet-stream' });
    res.end(content);
  });
});

server.listen(PORT, HOST, () => {
  console.log(`RM Verkeerstechniek Dashboard + gratis TOTP SSO draait op http://${HOST}:${PORT}`);
});
