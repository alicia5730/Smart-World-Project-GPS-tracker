'use strict';
// Lokaal herstel van eigen admin-login. Alleen uitvoeren op de dashboardserver
// met toestemming van de eigenaar, terwijl server.js is gestopt.
// Raakt projecten, trackers, geschiedenis en andere accounts niet aan.
const { DatabaseSync } = require('node:sqlite');
const { randomBytes } = require('node:crypto');
const { existsSync } = require('node:fs');
const { join } = require('node:path');
const readline = require('node:readline/promises');

const dbFile = join(__dirname, 'data', 'rm-trackers.db');
const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
function base32(bytes) {
  let bits = 0, number = 0, result = '';
  for (const byte of bytes) {
    number = (number << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      result += alphabet[(number >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits) result += alphabet[(number << (5 - bits)) & 31];
  return result;
}
function normalizePhone(raw) {
  let phone = String(raw).replace(/[\s\-().]/g, '');
  if (phone.startsWith('+31')) phone = '0' + phone.slice(3);
  else if (phone.startsWith('0031')) phone = '0' + phone.slice(4);
  return phone;
}

async function main() {
  if (process.argv[2] !== '--recover-admin') {
    throw new Error('Gebruik: node herstel-admin.js --recover-admin');
  }
  if (!existsSync(dbFile)) {
    throw new Error('Database ontbreekt. Herstel eerst rm-trackers.db uit je backup; script maakt geen nieuwe database.');
  }
  const input = readline.createInterface({ input: process.stdin, output: process.stdout });
  let phone;
  try {
    console.log('ADMIN HERSTEL - alleen uitvoeren op je eigen dashboardcomputer.');
    console.log('Stop eerst server.js en maak een backup van data inclusief -wal en -shm.');
    phone = normalizePhone(await input.question('Vul je eigen Nederlandse telefoonnummer in: '));
    if (!/^0\d{9}$/.test(phone)) throw new Error('Ongeldig telefoonnummer. Gebruik 06xxxxxxxx.');
    const answer = (await input.question('Herstel admin-login voor dit nummer? Typ HERSTEL: ')).trim();
    if (answer !== 'HERSTEL') {
      console.log('Geannuleerd; niets gewijzigd.');
      return;
    }
  } finally { input.close(); }

  const db = new DatabaseSync(dbFile, { readOnly: false });
  try {
    const hasUsers = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='users'").get();
    if (!hasUsers) throw new Error('Geen users-tabel; verkeerde database?');
    const secret = base32(randomBytes(20));
    const current = db.prepare('SELECT phone FROM users WHERE phone = ?').get(phone);
    db.exec('BEGIN IMMEDIATE');
    try {
      if (current) {
        db.prepare("UPDATE users SET role = 'admin', active = 1, totp_secret = ?, is_paired = 0 WHERE phone = ?").run(secret, phone);
      } else {
        db.prepare("INSERT INTO users (phone, name, role, totp_secret, is_paired, active, created_at) VALUES (?, 'Beheerder', 'admin', ?, 0, 1, ?)").run(phone, secret, new Date().toISOString());
      }
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
    console.log('Admin-login hersteld voor nummer eindigend op ' + phone.slice(-2) + '.');
    console.log('Start node server.js opnieuw. Voer je nummer in en scan de NIEUWE QR-code in Authenticator.');
    console.log('De oude TOTP-code voor dit nummer is niet langer geldig. Geen andere accounts of trackers aangepast.');
  } finally { db.close(); }
}

main().catch(error => { console.error('Herstel mislukt:', error.message); process.exitCode = 1; });
