import { test } from 'node:test';
import assert from 'node:assert/strict';
import { queueScreen } from '../src/screen-downlink.js';

const env = { TTN_APPLICATION_ID:'rm-gps', TTN_DOWNLINK_API_KEY:'fake-for-test' };
test('screen downlinks are only 2 bytes on port 3 and use TTN queue', async () => {
  for (const [enabled, payload] of [[true,'0QE='],[false,'0QA=']]) {
    let request;
    const mock = async (url, opts) => {
      request = { url: String(url), ...opts };
      return { ok:true, status:200 };
    };
    const result = await queueScreen(env,'rm-tracker-001',enabled,mock);
    assert.equal(result.queued,true);
    assert.match(request.url,/\/api\/v3\/as\/applications\/rm-gps\/devices\/rm-tracker-001\/down\/push$/);
    assert.equal(request.headers.Authorization,'Bearer fake-for-test');
    assert.deepEqual(JSON.parse(request.body).downlinks,[{
      f_port:3,frm_payload:payload,priority:'NORMAL',confirmed:false
    }]);
  }
});
test('screen command never runs without a server-side TTN API key or valid device', async () => {
  let calls=0;
  const mock=async()=>{ calls++;return {ok:true}; };
  await assert.rejects(queueScreen({...env,TTN_DOWNLINK_API_KEY:''},'rm-tracker-001',true,mock),/TTN_DOWNLINK_API_KEY/);
  await assert.rejects(queueScreen(env,'../evil',true,mock),/device ID ongeldig/);
  assert.equal(calls,0);
});
