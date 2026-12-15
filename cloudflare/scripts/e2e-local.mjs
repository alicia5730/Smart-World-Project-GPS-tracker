#!/usr/bin/env node
/** End-to-end TTN HTTP JSON -> real local Wrangler Worker -> D1 -> ORIGINAL dashboard API.
 * No real TTN secrets. Real TTN radio delivery must be separately verified after deployment.
 */
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
const base=process.argv[2]||'http://127.0.0.1:8799';
const bootstrap='B'.repeat(44),webhook='W'.repeat(42);
function req(path,{method='GET',body,token,session,auth}={}){
  const headers={};if(body!==undefined)headers['Content-Type']='application/json';
  if(token)headers['Authorization']='Bearer '+token;
  if(auth)headers['Authorization']='Basic '+btoa(`ttn-ingest:${webhook}`);
  if(session)headers['Cookie']=session;
  return fetch(base+path,{method,headers,body:body===undefined?undefined:JSON.stringify(body)});
}
const json=async r=>r.json();
function totp(secret){
  const abc='ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';let bits=0,v=0,bytes=[];
  for(const c of secret){v=(v<<5)|abc.indexOf(c);bits+=5;if(bits>=8){bytes.push((v>>>(bits-8))&255);bits-=8;}}
  const buf=Buffer.alloc(8);buf.writeUInt32BE(Math.floor(Date.now()/30000),4);
  const digest=createHmac('sha1',Buffer.from(bytes)).update(buf).digest();
  const offset=digest[19]&15;
  const n=((((digest[offset]&127)<<24)|(digest[offset+1]<<16)|(digest[offset+2]<<8)|digest[offset+3])%1000000);
  return String(n).padStart(6,'0');
}
function envelope({fix=true,reason=2,counter=7,time=new Date(),latitude=52.090123,longitude=5.123456}={}){
  const bytes=new Uint8Array(18),v=new DataView(bytes.buffer);
  bytes[0]=2;bytes[1]=(fix?1:0)|(reason===2?2:0)|4;
  v.setInt32(2,fix?Math.round(latitude*1000000):0,false);
  v.setInt32(6,fix?Math.round(longitude*1000000):0,false);
  v.setUint32(10,fix?Math.floor(time.getTime()/1000):0,false);
  v.setUint16(14,3994,false);bytes[16]=fix?8:0;bytes[17]=reason;
  return {end_device_ids:{dev_eui:'0011223344556677',device_id:'rm-tracker-001',application_ids:{application_id:'rm-project'}},
    uplink_message:{f_port:2,frm_payload:btoa(String.fromCharCode(...bytes)),f_cnt:counter,
      session_key_id:'test-session',received_at:time.toISOString()}};
}
async function main(){
  console.log('E2E: Worker bereikbaarheid');
  for(let tries=0;tries<30;tries++){
    try{const r=await req('/api/health');if(r.ok)break;}catch{}
    if(tries===29)throw Error('Wrangler Worker niet gestart');
    await new Promise(resolve=>setTimeout(resolve,1000));
  }
  assert.equal((await req('/api/trackers')).status,401,'Geen openbare trackerdata');
  // OSM requires Referer on image requests. Cloudflare may not send
  // 'no-referrer' for the dashboard's HTML/JS: OSM returns blocked tiles.
  const dashboard=await req('/');
  assert.equal(dashboard.status,200,'original dashboard remains accessible');
  assert.equal(dashboard.headers.get('referrer-policy'),'strict-origin-when-cross-origin',
    'OSM tile requests must receive a Referer identifying the website');
  const js=await req('/app.js');
  assert.equal(js.status,200,'original dashboard app JS available');
  assert.equal(js.headers.get('referrer-policy'),'strict-origin-when-cross-origin');
  assert.match(await js.text(),/https:\/\/tile\.openstreetmap\.org\/\{z\}\/\{x\}\/\{y\}\.png/,
    'canonical OpenStreetMap tile URL used');
  console.log('E2E: aanmaken eerste admin + QR');
  const bootstrapRes=await req('/api/bootstrap/admin',{method:'POST',token:bootstrap,body:{phone:'0612345678',name:'Test Beheerder'}});
  assert.equal(bootstrapRes.status,201,'bootstrap admin failed');
  const first=await bootstrapRes.json();
  assert.ok(first?.qrDataUrl?.startsWith('data:image/svg+xml;base64,'),'QR generated on server');
  assert.ok(first.activationCode?.length>=32);
  const begin=await json(await req('/api/auth/start',{method:'POST',body:{phone:'0612345678',activationCode:first.activationCode}}));
  assert.equal(begin.ok,true);
  const login=await req('/api/auth/verify',{method:'POST',body:{phone:'0612345678',code:totp(first.manualSecret),activationCode:first.activationCode}});
  assert.equal(login.status,200,'admin TOTP login failed');
  const cookie=login.headers.get('set-cookie').split(';')[0];
  const me=await json(await req('/api/me',{session:cookie}));
  assert.equal(me.role,'admin');
  assert.equal((await req('/api/bootstrap/admin',{method:'POST',token:bootstrap,body:{phone:'0612345679'}})).status,403,'Bootstrap gesloten');
  console.log('E2E: projecten en materiaalregistratie');
  let r=await req('/api/projects',{method:'POST',session:cookie,body:{project:'Project N305',plaats:'Zeewolde',lat:52.33,lon:5.54,radiusKm:2.5}});
  assert.equal(r.status,201,'resource creation failed');
  r=await req('/api/trackers',{method:'POST',session:cookie,body:{id:'RM-MAT-0001',type:'Verkeersbord',bordcode:'J16',devEui:'0011223344556677',project:'Project N305'}});
  assert.equal(r.status,201,'resource creation failed');
  console.log('E2E: TTN unauthorized / valid / duplicate / motion no fix');
  const gps=envelope({fix:true,reason:1,counter:7,time:new Date(Date.now()-60000)});
  assert.equal((await req('/api/ttn/uplink',{method:'POST',body:gps})).status,401);
  r=await req('/api/ttn/uplink',{method:'POST',auth:true,body:gps});assert.equal(r.status,200,'TTN ingestion failed');
  const inserted=await r.json();assert.equal(inserted.inserted,true);
  const dup=await json(await req('/api/ttn/uplink',{method:'POST',auth:true,body:gps}));assert.equal(dup.inserted,false);
  const motion=envelope({fix:false,reason:2,counter:8});
  r=await req('/api/ttn/uplink',{method:'POST',auth:true,body:motion});assert.equal(r.status,200,'TTN ingestion failed');
  const snap=await json(await req('/api/trackers',{session:cookie}));
  const t=snap.trackers.find(t=>t.devEui==='0011223344556677');
  assert.ok(t,'TTN tracker shows in original dashboard API');
  assert.equal(t.id,'RM-MAT-0001');assert.equal(t.project,'Project N305');
  assert.equal(t.lat,52.090123);assert.equal(t.lon,5.123456);
  assert.equal(t.locatieNaam,'Beweging gedetecteerd (TTN)');assert.equal(t.batterijSpanning,3.994);
  const events=await json(await req('/api/trackers/0011223344556677/events',{session:cookie}));
  assert.equal(events.events.length,2);assert.equal(events.history.length,1);
  assert.equal(snap.movementAlerts.length,0,'no movement alarm on the first GPS fix');
  assert.equal(typeof t.lastTtnContact,'string','health uses real TTN receipt, not Excel time');
  console.log('E2E: two consistent >10m fixes trigger a persisted GPS-change alert');
  const moved1=envelope({fix:true,reason:1,counter:9,
    time:new Date(Date.now()+1000),latitude:52.09035,longitude:5.123456});
  r=await req('/api/ttn/uplink',{method:'POST',auth:true,body:moved1});
  assert.equal(r.status,200,'first moved GPS fix rejected');
  let movementSnap=await json(await req('/api/trackers',{session:cookie}));
  assert.equal(movementSnap.movementAlerts.length,0,'single GPS jump must not raise a false alert');
  const moved2=envelope({fix:true,reason:1,counter:10,
    time:new Date(Date.now()+60000),latitude:52.090351,longitude:5.123457});
  r=await req('/api/ttn/uplink',{method:'POST',auth:true,body:moved2});
  assert.equal(r.status,200,'second moved GPS fix rejected');
  movementSnap=await json(await req('/api/trackers',{session:cookie}));
  assert.equal(movementSnap.movementAlerts.length,1,'confirmed movement alert missing in D1');
  assert.ok(movementSnap.movementAlerts[0].distanceM>=20,'travelled metres incorrect');
  assert.ok(movementSnap.trackers[0].lastMovementMeters>=20,'movement state not in dashboard API');
  const movedDup=await json(await req('/api/ttn/uplink',{method:'POST',auth:true,body:moved2}));
  assert.equal(movedDup.inserted,false,'duplicate must not create another movement');
  movementSnap=await json(await req('/api/trackers',{session:cookie}));
  assert.equal(movementSnap.movementAlerts.length,1,'duplicate movement alert persisted');
  console.log('E2E: admin role and create employee');
  const employee=await json(await req('/api/admin/users',{method:'POST',session:cookie,body:{phone:'0612345679',name:'Medewerker',role:'viewer'}}));
  assert.equal(employee.ok,true);assert.ok(employee.activationCode?.length>20);
  const start=await json(await req('/api/auth/start',{method:'POST',body:{phone:'0612345679',activationCode:employee.activationCode}}));
  assert.ok(start.qrDataUrl);
  const other=await req('/api/auth/verify',{method:'POST',body:{phone:'0612345679',code:totp(start.manualSecret),activationCode:employee.activationCode}});
  assert.equal(other.status,200,'viewer login failed');
  const readonlyCookie=other.headers.get('set-cookie').split(';')[0];
  assert.equal((await req('/api/projects',{method:'POST',session:readonlyCookie,body:{project:'Verboden'}})).status,403);
  assert.equal((await req('/api/admin/users',{session:readonlyCookie})).status,403);
  console.log('E2E succesvol: QR/TOTP, rollen, TTN webhook, D1, idempotency, bevestigde GPS-verplaatsingen.');
}
main().catch(e=>{console.error('E2E FAILED',e);process.exit(1);});
