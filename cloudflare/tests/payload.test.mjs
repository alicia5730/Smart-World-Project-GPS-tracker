import { test } from 'node:test';
import assert from 'node:assert/strict';
import { decodeRmPayload, parseTtnUplink } from '../src/payload.js';
import { createSession, hasSession, safeEqual } from '../src/auth.js';

function sample({ fix = true, reason = 2, motion = true, voltage = 3994 } = {}) {
  const b = new Uint8Array(18), view = new DataView(b.buffer);
  b[0] = 2; b[1] = (fix ? 1 : 0) | (motion ? 2 : 0) | (voltage ? 4 : 0);
  view.setInt32(2, fix ? 52090123 : 0, false);
  view.setInt32(6, fix ? 5123456 : 0, false);
  view.setUint32(10, fix ? 1765800000 : 0, false);
  view.setUint16(14, voltage, false); b[16] = fix ? 9 : 0; b[17] = reason;
  return btoa(String.fromCharCode(...b));
}
function envelope(payload = sample()) {
  return { end_device_ids: {
    device_id: 'rm-tracker-001', dev_eui: '0011223344556677',
    application_ids: { application_id: 'rm-project' },
  }, uplink_message: { f_port: 2, frm_payload: payload,
    f_cnt: 7, session_key_id: 'session-one', received_at: '2025-12-15T16:00:00Z' } };
}
test('v2 byte layout equals Arduino encoder (big endian)', () => {
  const x = decodeRmPayload(sample(), 2);
  assert.equal(x.payload_version, 'RM-GPS-v2');
  assert.equal(x.latitude, 52.090123); assert.equal(x.longitude, 5.123456);
  assert.equal(x.battery_v, 3.994); assert.equal(x.satellites, 9);
  assert.equal(x.event_type, 'beweging'); assert.equal(x.motion, true);
  assert.equal(x.gps_time, new Date(1765800000 * 1000).toISOString());
});
test('motion without fix never produces a fake 0,0 location', () => {
  const x = decodeRmPayload(sample({ fix: false }), 2);
  assert.equal(x.latitude, null); assert.equal(x.longitude, null); assert.equal(x.gps_time, null);
  assert.equal(x.event_type, 'beweging'); assert.equal(x.battery_v, 3.994);
});
test('v1 fallback and invalid data rejects', () => {
  const b = new Uint8Array(14); b[0] = 1; b[1] = 0;
  assert.equal(decodeRmPayload(btoa(String.fromCharCode(...b)), 2).battery_v, null);
  assert.throws(() => decodeRmPayload(sample(), 1), /FPort/);
  assert.throws(() => decodeRmPayload(sample({ reason: 7 }), 2), /reden/);
  assert.throws(() => decodeRmPayload('this is not base64', 2), /base64/);
});
test('TTN envelope validates identity and produces stable idempotency key', async () => {
  const a = await parseTtnUplink(envelope(), 'rm-project');
  const b = await parseTtnUplink(envelope(), 'rm-project');
  assert.equal(a.dedup_key, b.dedup_key);
  assert.equal(a.dedup_key.length, 64);
  assert.equal(a.dev_eui, '0011223344556677');
  await assert.rejects(parseTtnUplink(envelope(), 'different-app'), /applicatie/);
  const missing = envelope(); delete missing.end_device_ids.dev_eui;
  await assert.rejects(parseTtnUplink(missing, 'rm-project'), /DevEUI/);
});
test('cookie session is signed; modified tokens are rejected', async () => {
  const secret = 'a'.repeat(48);
  const session = await createSession(secret);
  const makeRequest = token => new Request('https://rm.example/', { headers: { Cookie: `rm_session=${token}` } });
  assert.equal(await hasSession(makeRequest(session), secret), true);
  assert.equal(await hasSession(makeRequest(session.replace(/^./, 'X')), secret), false);
  assert.equal(await hasSession(makeRequest(session), 'different'.repeat(6)), false);
  assert.equal(await safeEqual('abc', 'abc'), true);
  assert.equal(await safeEqual('abc', 'abd'), false);
});
