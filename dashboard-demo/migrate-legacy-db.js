// Eenmalige, NIET-destructieve migratie van de oude dashboard-demo/data/rm-trackers.db
// naar de centrale Hardware/data/gps_tracking.db.
// Stop Python en Node vooraf. Neem een kopie van db + -wal + -shm.
// Alleen administratie (projecten, materialen, accounts, audit) wordt overgenomen;
// oude demo-/handmatige GPS-geschiedenis NIET: TTN 'events' is de echte bron.
const fs = require('fs');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');

const source = path.resolve(process.argv[2] ||
  path.join(__dirname, 'data', 'rm-trackers.db'));
const target = path.resolve(__dirname, '..', 'Hardware', 'data', 'gps_tracking.db');

if (!fs.existsSync(source)) {
  console.error('Bronbestand ontbreekt: ' + source);
  process.exitCode = 1;
} else if (source === target) {
  console.error('Bron en doel mogen niet gelijk zijn.');
  process.exitCode = 1;
} else {
  // Initialiseert eventuele ontbrekende admin-tabellen zonder bestaande TTN-events aan te raken.
  require('./db');
  const oldDb = new DatabaseSync(source, { readOnly: true });
  const unified = new DatabaseSync(target);
  unified.exec('PRAGMA foreign_keys=ON; PRAGMA busy_timeout=10000;');
  const sourceTables = new Set(oldDb.prepare(
    "SELECT name FROM sqlite_master WHERE type='table'").all().map(row => row.name));
  const destinationTables = new Set(unified.prepare(
    "SELECT name FROM sqlite_master WHERE type='table'").all().map(row => row.name));
  const tables = ['projects', 'trackers', 'users', 'project_assignments', 'audit_logs'];
  // tracker_history wordt bewust niet geïmporteerd: mogelijk demodata.
  let completed = false;
  try {
    unified.exec('BEGIN IMMEDIATE');
    for (const table of tables) {
      if (!sourceTables.has(table) || !destinationTables.has(table)) continue;
      const sourceColumns = oldDb.prepare('PRAGMA table_info(' + table + ')').all()
        .map(row => row.name);
      const targetColumns = new Set(unified.prepare('PRAGMA table_info(' + table + ')').all()
        .map(row => row.name));
      const columns = sourceColumns.filter(name => targetColumns.has(name));
      if (!columns.length) continue;
      const names = columns.map(name => '"' + name + '"').join(',');
      const marks = columns.map(() => '?').join(',');
      const insert = unified.prepare(
        'INSERT OR IGNORE INTO "' + table + '" (' + names + ') VALUES (' + marks + ')');
      let imported = 0, skipped = 0;
      for (const row of oldDb.prepare('SELECT * FROM "' + table + '"').all()) {
        // Lege/dummy DevEUI mag nooit als echte TTN-tracker worden ingevoerd.
        if (table === 'trackers' && !/^[0-9A-Fa-f]{16}$/.test(String(row.dev_eui || ''))) {
          skipped++;
          continue;
        }
        try {
          const info = insert.run(...columns.map(name => row[name]));
          imported += Number(info.changes);
          if (!Number(info.changes)) skipped++;
        } catch (error) {
          console.warn(table + ': rij overgeslagen: ' + error.message);
          skipped++;
        }
      }
      console.log(table + ': ' + imported + ' toegevoegd, ' + skipped + ' overgeslagen (bestaande records behouden)');
    }
    unified.exec('COMMIT');
    completed = true;
    console.log('Migratie gelukt naar ' + target);
    console.log('TTN events en GPS-geschiedenis in gps_tracking.db zijn ongewijzigd.');
  } catch (err) {
    unified.exec('ROLLBACK');
    console.error('Migratie afgebroken zonder wijzigingen:', err.message);
    process.exitCode = 1;
  } finally {
    unified.close();
    oldDb.close();
    if (!completed) console.error('Controleer back-up en probeer opnieuw.');
  }
}
