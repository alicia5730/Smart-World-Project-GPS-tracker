#!/usr/bin/env node
/**
 * One-time no-password-in-Git migration of ORIGINAL local SQLite to D1.
 * Preserves all existing admin/employee Authenticator TOTP secrets and pairing status.
 * SECURITY: run on your own trusted PC, HTTPS ONLY, keep token in environment.
 * Only works when the cloud users table is empty. NEVER commit/share a DB export.
 * Usage (Windows cmd.exe):
 *   set RM_BOOTSTRAP_TOKEN=<token from `wrangler secret put BOOTSTRAP_TOKEN`>
 *   node scripts/migrate-local-to-cloud.mjs https://YOUR.workers.dev ../Hardware/data/gps_tracking.db
 */
import { DatabaseSync } from 'node:sqlite';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';

const [remote,filename] = process.argv.slice(2);
const token=process.env.RM_BOOTSTRAP_TOKEN;
if(!remote||!filename||!token){
  console.error('Gebruik: RM_BOOTSTRAP_TOKEN=... node scripts/migrate-local-to-cloud.mjs https://<worker>.workers.dev ../Hardware/data/gps_tracking.db');
  process.exit(2);
}
const origin = new URL(remote);
const localTest = process.env.RM_ALLOW_LOCAL_TEST === '1' && origin.protocol === 'http:' && ['127.0.0.1', 'localhost'].includes(origin.hostname);
if (!localTest && (origin.protocol!=='https:' || !origin.hostname.endsWith('.workers.dev'))){
  console.error('Alleen HTTPS workers.dev is toegestaan voor export van TOTP-sleutels.'); process.exit(2);
}
const absolute=resolve(filename);
if(!existsSync(absolute))throw new Error('Lokale SQLite-database bestaat niet.');
const db=new DatabaseSync(absolute,{open:true,readOnly:true});
const tables=new Set(db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(r=>r.name));
if(!tables.has('users'))throw new Error('Geen users-tabel. Geen Authenticator-gegevens om veilig te migreren.');
const rows=table=>tables.has(table)?db.prepare('SELECT * FROM '+table).all():[];
const batches=[
  ['projects',rows('projects')],['trackers',rows('trackers')],
  ['assignments',rows('project_assignments')],['history',rows('tracker_history')],
  ['events',rows('events')],['users',rows('users')]
];
const users=batches.at(-1)[1];
if(!users.some(u=>u.role==='admin'&&u.active))throw new Error('Geen actieve admin in lokale database: import wordt uit veiligheid afgebroken.');
if(users.length>60)throw new Error('Meer dan 60 gebruikers: vraag om batchmigratie; niet gedeeltelijk importeren.');
console.log('Overzicht lokale records (geen wachtwoorden):');
for(const [kind,data] of batches)console.log(`${kind}: ${data.length}`);
console.log('TTN events en Authenticator-sleutels blijven bewaard; er wordt niets lokaal gewist.');
for(const [kind,data] of batches){
  if(!data.length)continue;
  // Users must be the FINAL request, to permanently close bootstrap access.
  for(let start=0;start<data.length;start+=60){
    const group=data.slice(start,start+60);
    const response=await fetch(new URL('/api/bootstrap/import',origin),{
      method:'POST',headers:{'Content-Type':'application/json','Authorization':'Bearer '+token},
      body:JSON.stringify({kind,rows:group})
    });
    const output=await response.json().catch(()=>({}));
    if(!response.ok||!output.ok)throw new Error(`${kind} import gestopt met HTTP ${response.status}: ${output.error||'onbekend'}`);
    console.log(`${kind}: ${start+group.length}/${data.length}`);
  }
}
db.close();
console.log('Klaar: originele projecten, apparaten, gebeurtenissen en Authenticator-accounts zijn geïmporteerd.');
console.log('Controleer je dashboard via HTTPS en verwijder daarna BOOTSTRAP_TOKEN uit Cloudflare.');
