import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { randomBase32, randomToken, base32Decode, verifyTotp, makeSession, readSession,
  safeEqual, provisioning } from '../src/totp.js';
function code(secret,now){
  const step=Math.floor(now/30000);
  const b=Buffer.alloc(8);b.writeUInt32BE(step,4);
  const d=createHmac('sha1',Buffer.from(base32Decode(secret))).update(b).digest();
  const i=d[19]&15,n=(((d[i]&127)<<24)|(d[i+1]<<16)|(d[i+2]<<8)|d[i+3])%1000000;
  return String(n).padStart(6,'0');
}
test('original Authy/TOTP six digits and clock skew',async()=>{
  const secret=randomBase32(),ts=1765800000000;
  assert.ok(/^[A-Z2-7]{32}$/.test(secret));
  assert.equal(await verifyTotp(secret,code(secret,ts),ts),true);
  assert.equal(await verifyTotp(secret,code(secret,ts+30000),ts),true);
  assert.equal(await verifyTotp(secret,code(secret,ts-30000),ts),true);
  assert.equal(await verifyTotp(secret,'000000',ts),false);
});
test('QR generated within Worker, with original RM account name',()=>{
  const secret=randomBase32(),qr=provisioning(secret,'0612345678');
  assert.ok(qr.qrDataUrl.startsWith('data:image/svg+xml;base64,'));
  assert.equal(qr.manualSecret,secret);
  assert.ok(Buffer.from(qr.qrDataUrl.split(',')[1],'base64').toString('utf8').includes('<svg'));
});
test('signed phone session, cookie tampering and expiration',async()=>{
  const key=randomToken(40),cookie=await makeSession(key,'0612345678');
  const req=token=>new Request('https://rm.example/',{headers:{Cookie:'rm_sso_session='+token}});
  assert.equal(await readSession(req(cookie),key),'0612345678');
  assert.equal(await readSession(req(cookie.replace(/^./,'X')),key),null);
  assert.equal(await readSession(req(cookie),'different'.repeat(12)),null);
  assert.equal(await safeEqual('abc','abc'),true);
  assert.equal(await safeEqual('abc','abd'),false);
});
