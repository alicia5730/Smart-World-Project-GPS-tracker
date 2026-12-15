#!/usr/bin/env node
/**
 * Eenmalig lokaal account toevoegen/bevorderen in DEZELFDE SQLite als TTN.
 *
 * Gebruik vanaf dashboard-demo:
 *   node add-admin.js 0612345678 "Voorbeeld Medewerker"
 *
 * Geen telefoonnummers, TOTP-sleutels of wachtwoorden in de Git-repository.
 * Vereist beheerderstoegang tot de computer en de lokale SQLite-database.
 */
'use strict';
const crypto = require('node:crypto');
const db = require('./db');

function base32(buffer) {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let bits = 0, value = 0, out = '';
  for (const byte of buffer) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += alphabet[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits) out += alphabet[(value << (5 - bits)) & 31];
  return out;
}

try {
  const [phone, ...nameWords] = process.argv.slice(2);
  const name = nameWords.join(' ').trim();
  const normalized = db.normalizeDutchPhone(phone);
  if (!/^0\d{9}$/.test(normalized) || !name || name.length > 120) {
    console.error('Gebruik: node add-admin.js 0612345678 "Voornaam Achternaam"');
    process.exitCode = 1;
  } else {
    const existing = db.getUserByPhone(normalized);
    if (existing) {
      db.updateUser(normalized, { name, role: 'admin', active: true });
      console.log('Bestaand account heeft nu adminrechten. Authenticator-koppeling is behouden.');
      db.logAudit({
        actorPhone: 'local-cli',
        action: 'LOCAL_ADMIN_UPDATED',
        details: 'Bestaand lokaal account gepromoveerd tot admin'
      });
    } else {
      db.createUser({
        phone: normalized,
        name,
        role: 'admin',
        totpSecret: base32(crypto.randomBytes(20))
      });
      console.log('Nieuw adminaccount aangemaakt.');
      db.logAudit({
        actorPhone: 'local-cli',
        action: 'LOCAL_ADMIN_CREATED',
        details: 'Nieuw lokaal adminaccount aangemaakt'
      });
    }
    console.log('Naam:', name);
    console.log('Telefoon:', normalized);
    console.log('Rol: admin');
    console.log('Database:', db.DB_PATH);
    console.log('Open http://localhost:8080 en meld je aan met dit telefoonnummer.');
    console.log('Bij eerste login verschijnt de Authenticator-QR-code, alleen via localhost.');
    console.log('Een bestaande Authenticator wordt niet gereset.');
  }
} catch (error) {
  console.error('Admin registreren mislukt:', error.message);
  process.exitCode = 1;
} finally {
  db.close();
}
