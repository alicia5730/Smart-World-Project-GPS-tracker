#!/usr/bin/env node
/**
 * Restore a lost one-time Authenticator activation code for an UNPAIRED Cloudflare admin.
 * Uses your existing authorized Wrangler session. It never writes secrets to disk,
 * never changes the admin's TOTP seed, and never resets an already paired account.
 * Run inside cloudflare/: node scripts/renew-activation.mjs
 */
import { createHash, randomBytes } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createInterface } from 'node:readline/promises';
import { stdin, stdout, stderr, exit } from 'node:process';

// Run Wrangler's JavaScript entrypoint with Node directly. Never use shell:true:
// Windows CMD re-parses SQL arguments containing spaces/quotes and turns a
// single --command value into many CLI parameters (and triggers DEP0190).
const projectDir = fileURLToPath(new URL('../', import.meta.url));
const wranglerEntry = fileURLToPath(new URL('../node_modules/wrangler/bin/wrangler.js', import.meta.url));

function d1(command) {
  if (!existsSync(wranglerEntry)) {
    throw new Error('Wrangler ontbreekt in cloudflare/node_modules. Voer eerst npm.cmd install --include=dev uit.');
  }
  const args = [wranglerEntry, 'd1', 'execute', 'DB', '--remote', '--json', '--command', command];
  const proc = spawnSync(process.execPath, args, {
    cwd: projectDir,
    encoding: 'utf8',
    windowsHide: true,
    shell: false,
    timeout: 90000,
    maxBuffer: 2 * 1024 * 1024,
  });
  if (proc.error || proc.status !== 0) {
    throw new Error(`D1-opdracht mislukt: ${proc.error?.message || proc.stderr?.trim() || 'onbekende fout'}`);
  }
  let parsed;
  try { parsed = JSON.parse(proc.stdout.trim()); }
  catch { throw new Error('D1 gaf geen geldige JSON terug. Controleer je Wrangler-versie en verbinding.'); }
  const response = Array.isArray(parsed) ? parsed[0] : parsed;
  if (!response || response.success === false || !Array.isArray(response.results)) {
    throw new Error('D1 bevestigde de opdracht niet.');
  }
  return response;
}

const ui = createInterface({ input: stdin, output: stdout });
try {
  console.log('RM GPS Cloud – vergeten activatiecode herstellen');
  console.log('Dit verandert NIET je wachtwoorden, TOTP-sleutel of projecten.');
  const phone = (await ui.question('Telefoonnummer van je bestaande adminaccount (06...): ')).trim();
  if (!/^0\d{9}$/.test(phone)) throw new Error('Voer een Nederlands telefoonnummer van 10 cijfers in (06...).');
  const found = d1(`SELECT phone,name,role,is_paired FROM users WHERE phone='${phone}' LIMIT 1;`).results[0];
  if (!found) throw new Error('Dit account staat niet in de online D1-database. Er is niets gewijzigd.');
  if (found.role !== 'admin') throw new Error('Dit script is alleen bedoeld voor het bestaande adminaccount. Er is niets gewijzigd.');
  if (Number(found.is_paired) !== 0) {
    console.log('Dit account is al gekoppeld! Log direct in met je Authenticator-code.');
    exit(0);
  }
  console.log(`Bestaande beheerder gevonden: ${found.name}.`);
  const confirmed = (await ui.question('Een NIEUWE activatiecode voor dit account maken? (ja/nee): ')).trim().toLowerCase();
  if (confirmed !== 'ja') { console.log('Geannuleerd; er is niets gewijzigd.'); exit(0); }
  const token = randomBytes(32).toString('base64url');
  // Match src/totp.js sha256(): base64url(SHA-256(raw token UTF-8))
  const hash = createHash('sha256').update(token, 'utf8').digest('base64url');
  const expires = Math.floor(Date.now() / 1000) + 24 * 60 * 60;
  const sql = `INSERT INTO auth_enrollments (phone,token_hash,expires_at) ` +
    `SELECT phone,'${hash}',${expires} FROM users ` +
    `WHERE phone='${phone}' AND role='admin' AND is_paired=0 ` +
    'ON CONFLICT(phone) DO UPDATE SET token_hash=excluded.token_hash,expires_at=excluded.expires_at;';
  const result = d1(sql);
  if (Number(result.meta?.changes || 0) !== 1) {
    throw new Error('D1 bevestigde geen nieuwe activatiecode. Er wordt geen code getoond.');
  }
  console.log('\nGELUKT! Nieuwe eenmalige activatiecode (24 uur geldig):');
  console.log(token);
  console.log('\nKopieer hem NU naar je wachtwoordmanager. Deel hem niet in chat of screenshots.');
  console.log('Open daarna je bestaande dashboard, vul je telefoonnummer in en gebruik');
  console.log('deze activatiecode plus je 6-cijferige Authenticator-code.');
} catch (error) {
  console.error('\nHerstel niet uitgevoerd:', error.message);
  process.exitCode = 1;
} finally { ui.close(); }