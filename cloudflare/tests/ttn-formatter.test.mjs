import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

const source=readFileSync(new URL('../../Hardware/data/TTN_decoder_v2.js',import.meta.url),'utf8');
// TTN uses ECMAScript 5.1: catch common syntax incompatibilities.
test('TTN formatter stays ES5.1-compatible and implements decodeUplink',()=>{
  assert.doesNotMatch(source,/\\b(?:const|let)\\s+\\w+|=>|\\?\\.|\\bimport\\s|\\bexport\\s/);
  assert.match(source,/function decodeUplink\\(input\\)/);
});
const decode=runInNewContext(source+'\\ndecodeUplink',Object.create(null));

function sample(version=2,fix=true){
  const b=new Uint8Array(version===2?18:14);
  const v=new DataView(b.buffer);
  b[0]=version;b[1]=version===2?(fix?7:6):(fix?1:0);
  v.setInt32(2,fix?52090123:0,false);
  v.setInt32(6,fix?5123456:0,false);
  v.setUint32(10,fix?1765800000:0,false);
  if(version===2){v.setUint16(14,3994,false);b[16]=9;b[17]=2;}
  return Array.from(b);
}
test('TTN v2 18 bytes exposes motion, GPS, battery and satellites',()=>{
  const r=decode({bytes:sample(),fPort:2});
  assert.equal(r.data.payload_version,'RM-GPS-v2');
  assert.equal(r.data.gps_valid,true);
  assert.equal(r.data.latitude,52.090123);
  assert.equal(r.data.longitude,5.123456);
  assert.equal(r.data.motion,true);
  assert.equal(r.data.event_type,'beweging');
  assert.equal(r.data.battery_v,3.994);
  assert.equal(r.data.gps_satellites,9);
});
test('TTN v1 14-byte payload still decodes',()=>{
  const r=decode({bytes:sample(1),fPort:2});
  assert.equal(r.data.payload_version,'RM-GPS-v1');
  assert.equal(r.data.latitude,52.090123);
  assert.equal(r.data.motion,false);
});
test('TTN v2 without fix never invents coordinates',()=>{
  const r=decode({bytes:sample(2,false),fPort:2});
  assert.equal(r.data.gps_valid,false);
  assert.equal(r.data.latitude,null);
  assert.equal(r.data.longitude,null);
  assert.equal(r.data.motion,true);
});
test('TTN formatter rejects wrong port, wrong length and unknown reason',()=>{
  assert.match(decode({bytes:sample(),fPort:1}).errors[0],/FPort/);
  assert.ok(decode({bytes:sample().slice(0,14),fPort:2}).errors);
  const bad=sample();bad[17]=9;
  assert.ok(decode({bytes:bad,fPort:2}).errors);
});
