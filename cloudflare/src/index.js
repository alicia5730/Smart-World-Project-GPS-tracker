import { parseTtnUplink } from './payload.js';
import { safeEqual, secretsConfigured, hasSession, createSession, sessionCookie, clearCookie, checkPassword } from './auth.js';

const JSON_HEADERS = {
  'Content-Type': 'application/json; charset=utf-8',
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
};
function json(obj, status = 200, headers = {}) {
  return new Response(JSON.stringify(obj), { status, headers: { ...JSON_HEADERS, ...headers } });
}
function noStore(response) {
  const headers = new Headers(response.headers);
  headers.set('Cache-Control', 'no-store');
  headers.set('X-Content-Type-Options', 'nosniff');
  headers.set('Referrer-Policy', 'no-referrer');
  headers.set('X-Frame-Options', 'DENY');
  headers.set('Content-Security-Policy', "default-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'; object-src 'none'; script-src 'self' https://unpkg.com; style-src 'self' https://unpkg.com; img-src 'self' data: https://*.tile.openstreetmap.org https://unpkg.com; connect-src 'self'");
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}
function sameOrigin(request) {
  const origin = request.headers.get('Origin');
  return !origin || origin === new URL(request.url).origin;
}
function configured(env) {
  return Boolean(env.DB && env.ASSETS && secretsConfigured(env) &&
    env.TTN_APPLICATION_ID && !env.TTN_APPLICATION_ID.startsWith('REPLACE_'));
}

async function inbound(request, env) {
  const expected = `Basic ${btoa(`ttn-ingest:${env.TTN_WEBHOOK_PASSWORD}`)}`;
  if (!await safeEqual(request.headers.get('Authorization') || '', expected)) {
    return json({ error: 'Geen toegang' }, 401, { 'WWW-Authenticate': 'Basic realm="TTN webhook"' });
  }
  if (!/application\/json/i.test(request.headers.get('Content-Type') || '')) return json({ error: 'JSON vereist' }, 415);
  if (Number(request.headers.get('Content-Length') || 0) > 16000) return json({ error: 'Body te groot' }, 413);
  const text = await request.text();
  if (text.length > 16000) return json({ error: 'Body te groot' }, 413);
  let payload;
  try { payload = JSON.parse(text); }
  catch { return json({ error: 'Ongeldige JSON' }, 400); }
  let record;
  try { record = await parseTtnUplink(payload, env.TTN_APPLICATION_ID); }
  catch (error) { return json({ error: error.message }, 422); }
  const result = await env.DB.prepare(`INSERT OR IGNORE INTO events
    (dedup_key, application_id, dev_eui, device_id, received_at, gps_time, gps_valid,
     latitude, longitude, event_type, motion, battery_v, satellites, payload_version, f_cnt, session)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).bind(
    record.dedup_key, record.application_id, record.dev_eui, record.device_id,
    record.received_at, record.gps_time, record.gps_valid, record.latitude,
    record.longitude, record.event_type, record.motion, record.battery_v,
    record.satellites, record.payload_version, record.f_cnt, record.session,
  ).run();
  // D1 trigger updates tracker_state atomically, but only on fresh event inserts.
  return json({ ok: true, inserted: (result.meta?.changes || 0) > 0 });
}

function getLimit(raw, fallback, max) {
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 ? Math.min(n, max) : fallback;
}
async function trackers(url, env) {
  const limit = getLimit(url.searchParams.get('limit'), 100, 200);
  const cursor = (url.searchParams.get('cursor') || '').toUpperCase();
  if (cursor && !/^[0-9A-F]{16}$/.test(cursor)) return json({ error: 'Ongeldige cursor' }, 400);
  const query = (url.searchParams.get('q') || '').trim();
  if (query.length > 64) return json({ error: 'Zoekterm te lang' }, 400);
  const search = `%${query.replace(/[\\%_]/g, '\\$&')}%`;
  const result = await env.DB.prepare(`SELECT dev_eui AS devEui, device_id AS deviceId,
    last_seen_at AS lastSeenAt, last_event_type AS eventType, last_motion AS motion,
    last_battery_v AS batteryV, last_satellites AS satellites,
    last_gps_at AS lastGpsAt, latitude, longitude, total_events AS totalEvents
    FROM tracker_state WHERE dev_eui > ?
      AND (? = '' OR dev_eui LIKE ? ESCAPE '\\' OR device_id LIKE ? ESCAPE '\\')
    ORDER BY dev_eui ASC LIMIT ?`).bind(cursor, query, search, search, limit + 1).all();
  const rows = result.results || [];
  const items = rows.slice(0, limit);
  return json({ trackers: items, nextCursor: rows.length > limit ? items.at(-1).devEui : null });
}
async function events(eui, url, env) {
  const limit = getLimit(url.searchParams.get('limit'), 25, 100);
  const result = await env.DB.prepare(`SELECT received_at AS receivedAt,
    gps_time AS gpsTime, gps_valid AS gpsValid, latitude, longitude,
    event_type AS eventType, motion, battery_v AS batteryV,
    satellites, payload_version AS payloadVersion, f_cnt AS frameCounter
    FROM events WHERE dev_eui=? ORDER BY received_at DESC, id DESC LIMIT ?`)
    .bind(eui, limit).all();
  return json({ events: result.results || [] });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url), path = url.pathname;
    if (path === '/api/health' && request.method === 'GET') return json({ ok: true, service: 'rm-gps-cloud' });
    if (!configured(env)) return json({ error: 'Cloudflare setup ontbreekt: controleer D1, TTN_APPLICATION_ID en drie Wrangler secrets' }, 503);
    try {
      if (path === '/api/ttn/uplink' || path === '/api/ttn/uplink/') {
        if (request.method !== 'POST') return json({ error: 'POST vereist' }, 405);
        return await inbound(request, env);
      }
      if (path === '/api/login' && request.method === 'POST') {
        if (!sameOrigin(request)) return json({ error: 'Onjuist Origin' }, 403);
        if (Number(request.headers.get('Content-Length') || 0) > 1024) return json({ error: 'Body te groot' }, 413);
        const body = await request.text();
        if (body.length > 1024) return json({ error: 'Body te groot' }, 413);
        let password;
        try { password = JSON.parse(body).password; } catch { return json({ error: 'Ongeldige JSON' }, 400); }
        if (typeof password !== 'string' || password.length > 256) return json({ error: 'Ongeldig wachtwoord' }, 400);
        const result = await checkPassword(request, env, password);
        if (result.limited) return json({ error: 'Te veel pogingen. Probeer over 15 minuten opnieuw.' }, 429);
        if (!result.ok) return json({ error: 'Wachtwoord onjuist' }, 401);
        return json({ ok: true }, 200, { 'Set-Cookie': sessionCookie(request, await createSession(env.SESSION_SECRET)) });
      }
      const authenticated = await hasSession(request, env.SESSION_SECRET);
      if (path === '/api/logout' && request.method === 'POST') {
        if (!sameOrigin(request)) return json({ error: 'Onjuist Origin' }, 403);
        return json({ ok: true }, 200, { 'Set-Cookie': clearCookie(request) });
      }
      if (path === '/api/me') return authenticated ? json({ authenticated: true }) : json({ authenticated: false }, 401);
      if (path.startsWith('/api/')) {
        if (!authenticated) return json({ error: 'Inloggen vereist' }, 401);
        if (request.method !== 'GET') return json({ error: 'Methode niet toegestaan' }, 405);
        if (path === '/api/trackers') return await trackers(url, env);
        const match = /^\/api\/trackers\/([A-Fa-f0-9]{16})\/events$/.exec(path);
        if (match) return await events(match[1].toUpperCase(), url, env);
        return json({ error: 'Niet gevonden' }, 404);
      }
      if (request.method !== 'GET' && request.method !== 'HEAD') return json({ error: 'Methode niet toegestaan' }, 405);
      if ((path === '/' || path === '/index.html') && !authenticated) {
        return Response.redirect(new URL('/login.html', request.url), 302);
      }
      if (path === '/login.html' && authenticated) return Response.redirect(new URL('/', request.url), 302);
      return noStore(await env.ASSETS.fetch(request));
    } catch (error) {
      // Do not leak credentials, raw uplink data or SQL details to public callers.
      console.error('RM cloud request failed:', error?.name || 'Error');
      return json({ error: 'Interne fout; controleer Worker logs' }, 500);
    }
  },
};
