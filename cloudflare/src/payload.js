// Compatible with Hardware/data/rm_payload.py and rm_payload_v2.h.
// RM-GPS v1: 14 bytes; v2: 18 bytes; all numbers big-endian, FPort 2.
const REASONS = { 1: 'periodiek', 2: 'beweging', 3: 'opstart' };

function timeToIso(value, field) {
  if (typeof value !== 'string' || !/(Z|[+-]\d{2}:\d{2})$/i.test(value)) {
    throw new Error(`${field}: UTC/tijdzone ontbreekt`);
  }
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) throw new Error(`${field}: ongeldig tijdstip`);
  return date.toISOString();
}

export function decodeRmPayload(encoded, port) {
  if (port !== 2) throw new Error('RM-GPS verwacht FPort 2');
  if (typeof encoded !== 'string' || !encoded || !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded) || encoded.length % 4 !== 0) {
    throw new Error('Geen geldige base64-payload');
  }
  let raw;
  try { raw = Uint8Array.from(atob(encoded), c => c.charCodeAt(0)); }
  catch { throw new Error('Ongeldige base64-payload'); }
  const v = raw[0];
  if (!((v === 1 && raw.length === 14) || (v === 2 && raw.length === 18))) {
    throw new Error('Onbekend RM-GPS payloadformaat');
  }
  const flags = raw[1];
  if ((flags & (v === 1 ? ~1 : ~7)) !== 0) throw new Error('Onbekende statusvlaggen');
  const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
  const gpsValid = Boolean(flags & 1);
  const latitude = gpsValid ? view.getInt32(2, false) / 1e6 : null;
  const longitude = gpsValid ? view.getInt32(6, false) / 1e6 : null;
  if (gpsValid && (Math.abs(latitude) > 90 || Math.abs(longitude) > 180)) {
    throw new Error('GPS-coordinaten buiten bereik');
  }
  const gpsSeconds = view.getUint32(10, false);
  const reason = v === 2 ? REASONS[raw[17]] : 'periodiek';
  if (!reason) throw new Error('Ongeldige berichtreden');
  const batteryMv = v === 2 ? view.getUint16(14, false) : 0;
  return {
    payload_version: `RM-GPS-v${v}`,
    gps_valid: gpsValid,
    latitude, longitude,
    gps_time: gpsValid && gpsSeconds ? new Date(gpsSeconds * 1000).toISOString() : null,
    motion: v === 2 ? Boolean(flags & 2) : false,
    event_type: reason,
    battery_v: v === 2 && (flags & 4) && batteryMv >= 2500 && batteryMv <= 4400 ? batteryMv / 1000 : null,
    satellites: v === 2 ? (raw[16] || null) : null,
  };
}

async function sha256(value) {
  const data = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return Array.from(new Uint8Array(data), b => b.toString(16).padStart(2, '0')).join('');
}

export async function parseTtnUplink(event, expectedApplicationId) {
  if (!event || typeof event !== 'object' || Array.isArray(event)) throw new Error('TTN JSON-object vereist');
  const ids = event.end_device_ids || {};
  const applicationId = ids.application_ids?.application_id;
  if (!expectedApplicationId || applicationId !== expectedApplicationId) {
    throw new Error('Onbekende TTN-applicatie');
  }
  const devEui = String(ids.dev_eui || '').toUpperCase();
  const deviceId = ids.device_id;
  if (!/^[0-9A-F]{16}$/.test(devEui) || typeof deviceId !== 'string' ||
      !/^[a-zA-Z0-9_-]{1,64}$/.test(deviceId)) throw new Error('Onjuist DevEUI of device-ID');
  const up = event.uplink_message;
  if (!up || typeof up !== 'object') throw new Error('TTN uplink_message ontbreekt');
  const decoded = decodeRmPayload(up.frm_payload, up.f_port);
  const received = timeToIso(up.received_at || event.received_at, 'received_at');
  const gpsTime = decoded.gps_time;
  if (gpsTime && new Date(gpsTime).getTime() > new Date(received).getTime() + 300000) {
    throw new Error('GPS-tijd ligt te ver in de toekomst');
  }
  const frame = up.f_cnt ?? 0;
  if (!Number.isSafeInteger(frame) || frame < 0) throw new Error('Ongeldige frameteller');
  const session = typeof up.session_key_id === 'string' ? up.session_key_id.slice(0, 256) : '';
  const dedupKey = await sha256(JSON.stringify([applicationId, devEui, session || received, frame, up.frm_payload]));
  return {
    dedup_key: dedupKey, application_id: applicationId, dev_eui: devEui,
    device_id: deviceId, received_at: received, gps_time: gpsTime,
    gps_valid: decoded.gps_valid ? 1 : 0,
    latitude: decoded.latitude, longitude: decoded.longitude,
    event_type: decoded.event_type, motion: decoded.motion ? 1 : 0,
    battery_v: decoded.battery_v, satellites: decoded.satellites,
    payload_version: decoded.payload_version, f_cnt: frame, session,
  };
}
