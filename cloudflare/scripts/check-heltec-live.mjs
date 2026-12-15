#!/usr/bin/env node
/**
 * Read-only live TTN -> Cloudflare D1 diagnostic. No TTN keys, no SQL writes.
 * Usage from cloudflare/: node scripts/check-heltec-live.mjs [--watch]
 * `--watch` compares fresh D1 event IDs for 90 s, detecting genuine new writes
 * rather than counting historical events imported from the old local SQLite.
 * Run with Wrangler logged into the right Cloudflare account.
 */
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';

const root = fileURLToPath(new URL('../', import.meta.url));
const wrangler = fileURLToPath(new URL('../node_modules/wrangler/bin/wrangler.js', import.meta.url));
const watch = process.argv.slice(2).includes('--watch');
if (!existsSync(wrangler)) {
  console.error('Wrangler ontbreekt. Voer in cloudflare eerst npm.cmd install --include=dev uit.');
  process.exit(1);
}
const query = sql => {
  const args = [wrangler, 'd1', 'execute', 'DB', '--remote', '--json', '--command', sql];
  // No shell: Windows would split the SQL at spaces into invalid CLI arguments.
  const child = spawnSync(process.execPath, args, { cwd: root, encoding: 'utf8', windowsHide: true,
    shell: false, timeout: 50000, maxBuffer: 2 * 1024 * 1024 });
  if (child.error || child.status !== 0) {
    throw new Error('D1 kon niet worden uitgelezen: ' + (child.error?.message || child.stderr?.trim() || 'onbekend'));
  }
  let parsed;
  try { parsed = JSON.parse(child.stdout.trim()); }
  catch { throw new Error('Wrangler gaf geen JSON terug. Controleer de D1-binding en je Wrangler-login.'); }
  const result = Array.isArray(parsed) ? parsed[0] : parsed;
  if (!result || result.success === false || !Array.isArray(result.results))
    throw new Error('D1 reageerde niet met geldige query-resultaten.');
  return result.results;
};

const latestSQL = `SELECT id,application_id,device_id,dev_eui,received_at,event_type,gps_valid,battery_v,f_cnt
  FROM events ORDER BY id DESC LIMIT 5`;
const idSQL = 'SELECT COALESCE(MAX(id),0) AS last_id, COUNT(*) AS count FROM events';
function showLast(row) {
  if (!row) { console.log('Geen gebeurtenissen opgeslagen.'); return; }
  const date = new Date(row.received_at);
  console.log('Laatste D1-event:', Number.isNaN(date.getTime()) ? row.received_at : date.toISOString());
  console.log('Device ID:', row.device_id, '| DevEUI:', row.dev_eui);
  console.log('TTN Application ID:', row.application_id, '| Fcnt:', row.f_cnt);
  console.log('Type:', row.event_type, '| GPS-fix:', Number(row.gps_valid)===1 ? 'JA' : 'NEE',
    '| Batterij:', row.battery_v == null ? 'niet gemeten' : `${Number(row.battery_v).toFixed(3)} V (ruw)`);
  if (!Number.isNaN(date.getTime())) {
    const ageMinutes = Math.round((Date.now() - date.getTime()) / 60000);
    console.log('Leeftijd:', ageMinutes, 'minuten (oud of geïmporteerd event bewijst geen nieuwe TTN-uplink).');
  }
}

try {
  console.log('RM GPS – echte D1-ontvangst controleren (ALLEEN LEZEN)');
  const initial = query(idSQL)[0];
  const baseId = Number(initial?.last_id || 0);
  console.log('Events in D1 vóór test:', Number(initial?.count || 0));
  showLast(query(latestSQL)[0]);
  if (watch) {
    console.log('\nLIVE TEST (maximaal 90 seconden): zorg dat Heltec gejoind is; beweeg de tracker één keer.');
    console.log('Gebruik TTN Live Data ter bevestiging: een D1-event bewijst geen radioverbinding op zichzelf.');
    let found = null;
    for (let i=0;i<18;i++) {
      await sleep(5000);
      const rows = query(latestSQL);
      found = rows.find(row=>Number(row.id)>baseId);
      if (found) break;
      console.log('Controle '+(i+1)+'/18: nog geen nieuwe D1-meting (laatste event-id: '+(rows[0]?.id??0)+').');
    }
    if (found) {
      console.log('\nPASS: Een NIEUW event is in D1 opgeslagen tijdens deze test.');
      showLast(found);
      console.log('Controleer hetzelfde device en de nieuwe frame counter in TTN Live Data.');
    } else {
      console.log('\nNIET BEWEZEN: geen nieuw D1-event in de meetperiode.');
      console.log('Als TTN Live Data wel een verse uplink toont: controleer TTN webhook Basic Auth, Application ID en Worker-logs.');
      console.log('Als TTN Live Data geen uplink toont: debug eerst LoRaWAN TX/radio, niet het dashboard.');
      process.exitCode = 2;
    }
  } else console.log('\nVoor een nieuwe live ontvangsttest: node scripts/check-heltec-live.mjs --watch');
} catch(e) { console.error('\nTESTFOUT:',e.message); process.exitCode=1; }