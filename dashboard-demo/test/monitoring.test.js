const assert = require('node:assert/strict');
const { test } = require('node:test');
const m = require('../monitoring');

test('GPS coordinates: reject impossible, zero and missing points', () => {
  assert.equal(m.validCoordinates(52.36, 5.35), true);
  assert.equal(m.validCoordinates(91, 5.35), false);
  assert.equal(m.validCoordinates(null, 5.35), false);
  assert.equal(m.validCoordinates(0, 0), false);
});

test('motion: unchanged point is stationary; nearby point is measured in metres', () => {
  assert.equal(m.distanceMeters(52.36, 5.35, 52.36, 5.35), 0);
  const metres = m.distanceMeters(52.36, 5.35, 52.36018, 5.35);
  assert.ok(metres > 19 && metres < 21);
});

test('health: reporting cadence is 30 hours by default', () => {
  const now = Date.parse('2026-12-15T12:00:00Z');
  assert.equal(m.healthStatus(null, now), 'unknown');
  assert.equal(m.healthStatus('2026-12-14T12:00:00Z', now), 'active');
  assert.equal(m.healthStatus('2026-12-13T12:00:00Z', now), 'inactive');
});

test('zone crossings: known location inside/outside a circular project', () => {
  const project = { lat: 52.36, lon: 5.35, radius_km: 0.1 };
  assert.equal(m.outsideZone(project, 52.36, 5.35), false);
  assert.equal(m.outsideZone(project, 52.362, 5.35), true);
  assert.equal(m.outsideZone(project, null, null), null);
});
