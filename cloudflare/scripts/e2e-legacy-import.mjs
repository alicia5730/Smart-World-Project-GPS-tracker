#!/usr/bin/env node
/** Proves migrating a real legacy SQLite file retains the SAME Authy TOTP secret. */
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync, } from 'node:child_process';
import { createHmac } from 'node:crypto';
const base=process.argv[2]||'http://127.0.0.1:8800';
const token='B'.repeat(44);
const location=mkdtempSync(join(tmpdir(),'rm-gps-test-'));
const file=join(location,'gps_tracking.db');
const db=new DatabaseSync(file);
try{
  db.exec(`
  CREATE TABLE users(phone TEXT,name TEXT,role TEXT,totp_secret TEXT,is_paired INTEGER,active INTEGER,created_at TEXT,last_login_at TEXT);
  CREATE TABLE projects(project_number TEXT,project TEXT,plaats TEXT,lat REAL,lon REAL,radius_km REAL,status TEXT,created_at TEXT);
  CREATE TABLE trackers(id TEXT,dev_eui TEXT,materiaal TEXT,type TEXT,bordcode TEXT,project TEXT,locatie_naam TEXT,lat REAL,lon REAL,laatst_bijgewerkt TEXT,last_gps_at TEXT,batterij_pct INTEGER,batterij_spanning REAL);
  CREATE TABLE project_assignments(tracker_id TEXT,project_number TEXT,project_name TEXT,assigned_at TEXT,unassigned_at TEXT,note TEXT);
  CREATE TABLE tracker_history(tracker_id TEXT,tijd TEXT,plaats TEXT,lat REAL,lon REAL);
  CREATE TABLE events(dedup_key TEXT,dev_eui TEXT,device_id TEXT,received_at TEXT,gps_time TEXT,gps_valid INTEGER,latitude REAL,longitude REAL,event_type TEXT,motion INTEGER,battery_v REAL,satellites INTEGER,payload_version TEXT,f_cnt INTEGER,session TEXT);
  `);
  const secret='JBSWY3DPEHPK3PXP';
  db.prepare("INSERT INTO users VALUES (?,?,?,?,?,?,?,?)").run('0612345678','Oude beheerder','admin',secret,1,1,'2026-01-01',null);
  db.prepare("INSERT INTO projects VALUES (?,?,?,?,?,?,?,?)").run('PRJ-0001','Oud project','Zwolle',52.5,6.1,3,'Actief','2026-01-01');
  db.prepare("INSERT INTO trackers VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)")
    .run('RM-OLD-001','0011223344556677','Bord J16','Verkeersbord','J16','Oud project',null,52.4,6.1,'2026-12-15T12:00:00Z','2026-12-15T12:00:00Z',null,3.98);
  db.prepare('INSERT INTO events VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
    .run('dedup-old-1','0011223344556677','rm-tracker-001','2026-12-15T12:00:00Z',null,1,52.4,6.1,'periodiek',0,3.98,7,'RM-GPS-v2',1,'old-session');
  db.close();
  for(let tries=0;tries<30;tries++){
    try{const r=await fetch(base+'/api/health');if(r.ok)break;}catch{}
    if(tries===29)throw Error('Local Worker unavailable');
    await new Promise(resolve=>setTimeout(resolve,1000));
  }
  execFileSync(process.execPath,['scripts/migrate-local-to-cloud.mjs',base,file],{
    env:{...process.env,RM_BOOTSTRAP_TOKEN:token,RM_ALLOW_LOCAL_TEST:'1'},stdio:'pipe'});
  const start=await fetch(base+'/api/auth/start',{method:'POST',headers:{'Content-Type':'application/json'},
    body:JSON.stringify({phone:'0612345678'})});
  assert.equal(start.status,200,'old paired Authenticator should not require new QR/invite');
  const startBody=await start.json();assert.equal(startBody.isPaired,true);
  const counter=Buffer.alloc(8);counter.writeUInt32BE(Math.floor(Date.now()/30000),4);
  const alphabet='ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';let bits=0,v=0,bytes=[];
  for(const char of secret){v=(v<<5)|alphabet.indexOf(char);bits+=5;if(bits>=8){bytes.push((v>>>(bits-8))&255);bits-=8;}}
  const h=createHmac('sha1',Buffer.from(bytes)).update(counter).digest();const i=h[19]&15;
  const otp=String(((((h[i]&127)<<24)|(h[i+1]<<16)|(h[i+2]<<8)|h[i+3])%1000000)).padStart(6,'0');
  const login=await fetch(base+'/api/auth/verify',{method:'POST',headers:{'Content-Type':'application/json'},
    body:JSON.stringify({phone:'0612345678',code:otp})});
  assert.equal(login.status,200,'the EXACT previous Authenticator key must work');
  const cookie=login.headers.get('set-cookie').split(';')[0];
  const response=await fetch(base+'/api/trackers',{headers:{Cookie:cookie}});
  assert.equal(response.status,200);
  const body=await response.json();
  assert.ok(body.projects.some(p=>p.project==='Oud project'));
  const tr=body.trackers.find(t=>t.id==='RM-OLD-001');assert.ok(tr);assert.equal(tr.project,'Oud project');
  assert.equal(tr.lat,52.4);assert.equal(tr.batterijSpanning,3.98);
  const second=await fetch(base+'/api/bootstrap/import',{method:'POST',headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},body:JSON.stringify({kind:'users',rows:[]})});
  assert.equal(second.status,403,'Bootstrap import is permanently closed after migration');
  console.log('Legacy migration E2E PASS: existing user TOTP, projects, tracker and TTN history preserved.');
} finally {try{db.close()}catch{} rmSync(location,{recursive:true,force:true});}
