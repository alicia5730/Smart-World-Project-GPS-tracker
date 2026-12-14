const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const QRCode = require('qrcode');

const PORT = process.env.PORT || 8080;
const HOST = process.env.HOST || '127.0.0.1'; // bind lokaal; externe hosting vereist HTTPS
const ALLOWED_PHONE = '0683143242';
const CONFIG_PATH = path.join(__dirname, '.auth-config.json');
const SESSION_COOKIE = 'rm_sso_session';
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
    phone: ALLOWED_PHONE,
    totpSecret: toBase32(crypto.randomBytes(20)),
    sessionSecret: crypto.randomBytes(32).toString('hex'),
    isPaired: false
  };
  fs.writeFileSync(CONFIG_PATH, JSON.stringify(config, null, 2), 'utf8');
  return config;
}

function saveAuthConfig(config) {
  fs.writeFileSync(CONFIG_PATH, JSON.stringify(config, null, 2), 'utf8');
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

function normalizeDutchPhone(raw) {
  let digits = String(raw || '').replace(/[\s\-().]/g, '');
  if (digits.startsWith('+31')) digits = '0' + digits.slice(3);
  else if (digits.startsWith('0031')) digits = '0' + digits.slice(4);
  return digits;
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
    if (!data.exp || Date.now() > data.exp || data.phone !== ALLOWED_PHONE) return null;
    return data;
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

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', (chunk) => {
      body += chunk;
      if (body.length > 16 * 1024) {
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
    return sendJson(res, 200, { authenticated: true, phone: session.phone });
  }

  if (urlPath === '/api/auth/start' && req.method === 'POST') {
    try {
      const { phone, showQr } = await readJsonBody(req);
      const normalized = normalizeDutchPhone(phone);
      if (normalized !== ALLOWED_PHONE) {
        return sendJson(res, 403, {
          ok: false,
          error: 'Onbekend of niet-geautoriseerd telefoonnummer. Alleen geautoriseerde gebruikers hebben toegang.'
        });
      }

      // De QR-secret mag nooit opnieuw via een onbeveiligde publieke API uitlekken.
      // Eerste koppeling alleen vanuit de browser op dezelfde computer.
      if (!authConfig.isPaired && !isLoopback(req)) {
        return sendJson(res, 403, { ok: false, error: 'Eerste Authenticator-koppeling kan alleen via localhost.' });
      }
      const otpauthUrl = `otpauth://totp/RM%20Verkeerstechniek:${ALLOWED_PHONE}?secret=${authConfig.totpSecret}&issuer=RM%20Verkeerstechniek`;
      const needsSetup = !authConfig.isPaired && isLoopback(req);
      const qrDataUrl = needsSetup ? await QRCode.toDataURL(otpauthUrl, { width: 200, margin: 1 }) : null;

      return sendJson(res, 200, {
        ok: true,
        phone: ALLOWED_PHONE,
        isPaired: authConfig.isPaired,
        qrDataUrl,
        manualSecret: needsSetup ? authConfig.totpSecret : null
      });
    } catch (err) {
      return sendJson(res, 400, { ok: false, error: err.message });
    }
  }

  if (urlPath === '/api/auth/verify' && req.method === 'POST') {
    try {
      const { phone, code } = await readJsonBody(req);
      if (normalizeDutchPhone(phone) !== ALLOWED_PHONE) {
        return sendJson(res, 403, { ok: false, error: 'Niet geautoriseerd telefoonnummer.' });
      }
      if (otpBlocked(req)) {
        return sendJson(res, 429, { ok: false, error: 'Te veel pogingen. Probeer over 15 minuten opnieuw.' });
      }
      if (!verifyTotp(authConfig.totpSecret, code)) {
        otpFailed(req);
        return sendJson(res, 401, {
          ok: false,
          error: 'Ongeldige 6-cijferige code. Controleer je Authenticator-app.'
        });
      }
      otpSucceeded(req);

      if (!authConfig.isPaired) {
        authConfig.isPaired = true;
        saveAuthConfig(authConfig);
      }

      const sessionToken = signSession(ALLOWED_PHONE);
      return sendJson(
        res,
        200,
        { ok: true, phone: ALLOWED_PHONE },
        {
          'Set-Cookie': `${SESSION_COOKIE}=${sessionToken}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${Math.floor(
            SESSION_TTL_MS / 1000
          )}`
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
  const allowedAsset = urlPath.startsWith('/assets/') && /\\.(?:svg|png|jpe?g|webp)$/i.test(urlPath);
  const allowedExcel = urlPath === '/data/trackers.xlsx';
  if (!allowedPage.has(urlPath) && !allowedAsset && !allowedExcel) {
    return sendJson(res, 404, { error: 'Niet gevonden' });
  }
  // Statische bestanden serveren
  const safePath = urlPath === '/' ? '/index.html' : urlPath;
  const filePath = path.normalize(path.join(__dirname, safePath));
  if ((filePath !== __dirname && !filePath.startsWith(__dirname + path.sep)) ||
      filePath.endsWith('.auth-config.json') || filePath.includes(path.sep + '.git' + path.sep)) {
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
