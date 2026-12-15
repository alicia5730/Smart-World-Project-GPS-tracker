'use strict';
// Veilige diagnose: opent alleen-lezen, voert GEEN writes of migrations uit.
// Gebruik op de computer waar dashboard-demo/server.js draait:
// node diagnose-trackers.js
const { DatabaseSync } = require('node:sqlite');
const fs = require('node:fs');
const path = require('node:path');
const dbPath = process.env.RM_TRACKERS_DB || path.join(__dirname, 'data', 'rm-trackers.db');
if (!fs.existsSync(dbPath)) {
  console.error('Geen database op:', dbPath);
  process.exitCode = 1;
} else {
  let db;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name IN ('projects','trackers','tracker_history')").all().map(row => row.name);
    console.log('Database:', dbPath);
    console.log('Tabellen:', tables.join(', ') || '(geen)');
    if (tables.includes('trackers')) {
      const total = db.prepare('SELECT COUNT(*) AS count FROM trackers').get().count;
      console.log('Trackers in database:', total);
      const rows = db.prepare('SELECT id, materiaal, project, laatst_bijgewerkt FROM trackers ORDER BY id LIMIT 30').all();
      console.table(rows);
      if (total > 30) console.log('Er zijn meer trackers; alleen eerste 30 getoond.');
    }
    if (tables.includes('tracker_history')) {
      console.log('GPS-historie records:', db.prepare('SELECT COUNT(*) AS count FROM tracker_history').get().count);
    }
  } catch (error) {
    console.error('Diagnose mislukt:', error.message);
    process.exitCode = 1;
  } finally {
    if (db) db.close();
  }
}
