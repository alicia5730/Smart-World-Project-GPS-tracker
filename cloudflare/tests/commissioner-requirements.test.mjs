import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { batteryStatus } from '../src/battery-status.js';

const ui = readFileSync(new URL('../public/live-data.js', import.meta.url), 'utf8');
const start = ui.indexOf('  evaluateTrackerStatus = function (t, referenceNowMs) {');
const end = ui.indexOf('\n  };', start);
assert.ok(start !== -1 && end !== -1, 'Expected live status function');
const script = ui.slice(start, end + 5);
const sandbox = {
  PROJECTS: { Zeewolde: { lat: 52.33, lon: 5.52, radiusKm: 3 } },
  haversineKm: () => 0,
  coords: () => true,
  evaluateTrackerStatus: null,
  Date,
  Number
};
runInNewContext(script, sandbox);
const now = Date.parse('2026-12-15T20:00:00Z');
const make = (voltage, lastSeen='2026-12-15T19:50:00Z') => ({
  lat: 52.33, lon: 5.52, project: 'Zeewolde',
  laatstBijgewerkt: lastSeen, batterijSpanning: voltage,
  batterijPct: null, batterijStatus: batteryStatus(voltage)
});

test('low RAW voltage is visible as indicative warning, not a percent', () => {
  const r = sandbox.evaluateTrackerStatus(make(3.14), now);
  assert.equal(r.status, 'low_battery');
  assert.match(r.melding, /ongekalibreerd/);
  assert.match(r.melding, /3[.,]14 V/);
  assert.equal(r.batterijPct, null);
});
test('normal RAW voltage is not considered empty', () => {
  assert.equal(sandbox.evaluateTrackerStatus(make(3.99), now).status, 'ok');
});
test('unknown battery is not displayed as 100 percent', () => {
  assert.equal(sandbox.evaluateTrackerStatus(make(null), now).status, 'ok');
});
test('missing contact has higher priority than battery warning', () => {
  const r=sandbox.evaluateTrackerStatus(make(3.14,'2026-12-14T08:00:00Z'),now);
  assert.equal(r.status,'offline');
});

const fw=readFileSync(new URL('../../Hardware/sketch_nov10a/RM_GPS_TTN_Display/RM_GPS_TTN_Display.ino',import.meta.url),'utf8');
test('firmware schedules 12h independently from motion and includes battery in uplinks',()=>{
  assert.match(fw,/REPORT_12H = 12UL \* 60UL \* 60UL \* 1000UL/);
  assert.match(fw,/if \(firstAccepted \|\| \(reason == 1 && periodicDue\)\)/);
  assert.match(fw,/rmEncodeV2\([\s\S]*?measuredBatteryMv, sats, reason, appData\)/);
  assert.match(fw,/appDataSize = 18/);
});
