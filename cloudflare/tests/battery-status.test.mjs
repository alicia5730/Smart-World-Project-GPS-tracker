import { test } from 'node:test';
import assert from 'node:assert/strict';
import { batteryPercentage, batteryStatus } from '../src/battery-status.js';

test('indicative curve matches firmware and real uplinks', () => {
  for (const [v,p] of [[3.3,0],[3.5,5],[3.6,10],[3.7,20],[3.734,27],[3.85,50],[4.2,100],[4.4,100]]) {
    assert.equal(batteryPercentage(v),p);
  }
  assert.match(batteryStatus(3.7), /Laag.*20% geschat/);
  assert.match(batteryStatus(3.6), /Kritiek/);
  assert.match(batteryStatus(3.994), /Goed.*geschat/);
});
test('invalid ADC values remain unknown, not empty batteries', () => {
  for (const v of [null,undefined,'',0,4.954,4.5,NaN,Infinity,true,[]]) {
    assert.equal(batteryPercentage(v),null);
    assert.equal(batteryStatus(v),'Onbekend');
  }
});
