import { test } from 'node:test';
import assert from 'node:assert/strict';
import { distanceMeters, assessPositionChange, MOVEMENT_THRESHOLD_M } from '../src/tracker-movement.js';
const at='2026-12-15T20:00:00.000Z';
const baseline={baseline_lat:52.3754,baseline_lon:5.2497,last_received_at:at,
  candidate_lat:null,candidate_lon:null,candidate_at:null};
test('10m movement threshold excludes small GPS jitter',()=>{
  assert.equal(MOVEMENT_THRESHOLD_M,10);
  assert.ok(distanceMeters(52.3754,5.2497,52.375445,5.2497)<10);
  assert.equal(assessPositionChange(baseline,{latitude:52.375445,longitude:5.2497,
    received_at:'2026-12-15T20:05:00.000Z'}).action,'stable');
});
test('one jump is only a candidate, next consistent GPS fix confirms change',()=>{
  const first={latitude:52.3756,longitude:5.2497,received_at:'2026-12-15T20:05:00.000Z'};
  const a=assessPositionChange(baseline,first);
  assert.equal(a.action,'candidate');
  const second=assessPositionChange({...baseline,last_received_at:first.received_at,
    candidate_lat:first.latitude,candidate_lon:first.longitude,candidate_at:first.received_at},
    {latitude:52.375601,longitude:5.249701,received_at:'2026-12-15T20:08:00.000Z'});
  assert.equal(second.action,'alert');
  assert.ok(second.meters >= 20);
});
test('inconsistent GPS jump does not produce an alert',()=>{
  const prior={...baseline,candidate_lat:52.3756,candidate_lon:5.2497,
    candidate_at:'2026-12-15T20:05:00.000Z',
    last_received_at:'2026-12-15T20:05:00.000Z'};
  assert.equal(assessPositionChange(prior,
    {latitude:52.3754,longitude:5.25,received_at:'2026-12-15T20:08:00.000Z'}).action,'candidate');
});
test('duplicates or out-of-order updates cannot issue movement alerts',()=>{
  assert.equal(assessPositionChange(baseline,
    {latitude:52.38,longitude:5.25,received_at:at}).action,'ignore');
  assert.equal(assessPositionChange(baseline,
    {latitude:52.38,longitude:5.25,received_at:'2026-12-15T19:00:00.000Z'}).action,'ignore');
});
test('invalid coordinates are not distance estimates',()=>{
  assert.equal(distanceMeters(null,5.1,52,5.2),null);
});
