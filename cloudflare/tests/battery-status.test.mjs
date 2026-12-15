import { test } from 'node:test';
import assert from 'node:assert/strict';
import { batteryStatus } from '../src/battery-status.js';

test('uncalibrated battery voltage never creates a fake percentage', () => {
  assert.equal(batteryStatus(3.994), 'Spanning gemeten (ongekalibreerd)');
  assert.match(batteryStatus(3.146), /Lage spanningsmeting.*controleren/);
  assert.equal(batteryStatus(null), 'Onbekend');
  assert.equal(batteryStatus(''), 'Onbekend');
  assert.equal(batteryStatus(0), 'Onbekend');
  assert.equal(batteryStatus(4.5), 'Onbekend');
});
