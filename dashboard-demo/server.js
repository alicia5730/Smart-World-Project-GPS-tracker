const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const QRCode = require('qrcode');
const db = require('./db');

const PORT = process.env.PORT || 8080;
const ALLOWED_PHONE = '0683143242';
const CONFIG_PATH = path.join(__dirname, '.auth-config.json');
const SESSION_COOKIE = 'rm_sso_session';
const SESSION_TTL_MS = 8 * 60 * 60 * 1000; // 8 uur

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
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
  const urlPath = (req.url || '/').split('?')[0];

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

      const otpauthUrl = `otpauth://totp/RM%20Verkeerstechniek:${ALLOWED_PHONE}?secret=${authConfig.totpSecret}&issuer=RM%20Verkeerstechniek`;
      const needsSetup = !authConfig.isPaired || Boolean(showQr);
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
      if (!verifyTotp(authConfig.totpSecret, code)) {
        return sendJson(res, 401, {
          ok: false,
          error: 'Ongeldige 6-cijferige code. Controleer je Authenticator-app.'
        });
      }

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

  // SQLite Data API (beveiligd achter SSO-sessie)
  if (urlPath === '/api/data' && req.method === 'GET') {
    const session = parseSessionFromReq(req);
    if (!session) return sendJson(res, 401, { error: 'Inloggen vereist.' });
    return sendJson(res, 200, db.getAllData());
  }

  if (urlPath === '/api/import' && req.method === 'POST') {
    const session = parseSessionFromReq(req);
    if (!session) return sendJson(res, 401, { error: 'Inloggen vereist.' });
    try {
      const payload = await readJsonBody(req, 10 * 1024 * 1024);
      const result = db.importBulk(payload);
      return sendJson(res, 200, { ok: true, ...result });
    } catch (err) {
      return sendJson(res, 400, { ok: false, error: err.message });
    }
  }

  // US-01: Project aanmaken
  if (urlPath === '/api/projects' && req.method === 'POST') {
    const session = parseSessionFromReq(req);
    if (!session) return sendJson(res, 401, { error: 'Inloggen vereist.' });
    try {
      const body = await readJsonBody(req);
      const created = db.createProject(body);
      return sendJson(res, 201, { ok: true, project: created });
    } catch (err) {
      return sendJson(res, 400, { ok: false, error: err.message });
    }
  }

  // US-03: Project bijwerken / afronden
  if (urlPath.startsWith('/api/projects/') && req.method === 'PUT') {
    const session = parseSessionFromReq(req);
    if (!session) return sendJson(res, 401, { error: 'Inloggen vereist.' });
    try {
      const projectNumber = decodeURIComponent(urlPath.slice('/api/projects/'.length));
      const body = await readJsonBody(req);
      const updated = db.updateProject(projectNumber, body);
      return sendJson(res, 200, { ok: true, project: updated });
    } catch (err) {
      return sendJson(res, 400, { ok: false, error: err.message });
    }
  }

  // US-02: Materiaal + GPS-tracker registreren
  if (urlPath === '/api/trackers' && req.method === 'POST') {
    const session = parseSessionFromReq(req);
    if (!session) return sendJson(res, 401, { error: 'Inloggen vereist.' });
    try {
      const body = await readJsonBody(req);
      const created = db.createTracker(body);
      return sendJson(res, 201, { ok: true, tracker: created });
    } catch (err) {
      return sendJson(res, 400, { ok: false, error: err.message });
    }
  }

  // US-03: Materiaal koppelen, ontkoppelen of overplaatsen
  if (urlPath.startsWith('/api/trackers/') && urlPath.endsWith('/assign') && req.method === 'POST') {
    const session = parseSessionFromReq(req);
    if (!session) return sendJson(res, 401, { error: 'Inloggen vereist.' });
    try {
      const trackerId = decodeURIComponent(
        urlPath.slice('/api/trackers/'.length, -'/assign'.length)
      );
      const body = await readJsonBody(req);
      const updated = db.assignTrackerToProject(trackerId, body.project || null, body.note || 'Bijgewerkt');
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

server.listen(PORT, () => {
  console.log(`RM Verkeerstechniek Dashboard + gratis TOTP SSO draait op http://localhost:${PORT}`);
});
