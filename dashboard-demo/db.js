const path = require('path');
const fs = require('fs');
const { DatabaseSync } = require('node:sqlite');

const DB_DIR = path.join(__dirname, 'data');
// Eén SQLite database voor TTN-uplinks, projecten, materialen en gebruikers.
const DB_PATH = process.env.RM_GPS_DB_PATH
  ? path.resolve(process.env.RM_GPS_DB_PATH)
  : path.resolve(__dirname, '..', 'Hardware', 'data', 'gps_tracking.db');
fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });

fs.mkdirSync(DB_DIR, { recursive: true });
const db = new DatabaseSync(DB_PATH);

db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA busy_timeout = 10000;
  PRAGMA foreign_keys = ON;

  CREATE TABLE IF NOT EXISTS events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    dedup_key TEXT UNIQUE NOT NULL, dev_eui TEXT NOT NULL,
    device_id TEXT NOT NULL, received_at TEXT NOT NULL,
    gps_time TEXT, gps_valid INTEGER NOT NULL,
    latitude REAL, longitude REAL, event_type TEXT NOT NULL,
    motion INTEGER NOT NULL, battery_v REAL,
    satellites INTEGER, payload_version TEXT, f_cnt INTEGER, session TEXT,
    CHECK (gps_valid IN (0, 1)),
    CHECK (gps_valid = 1 OR (latitude IS NULL AND longitude IS NULL))
  );
  CREATE INDEX IF NOT EXISTS idx_events_eui_received
    ON events(dev_eui, received_at DESC, id DESC);

  CREATE TABLE IF NOT EXISTS projects (
    project_number TEXT PRIMARY KEY,
    project TEXT UNIQUE NOT NULL,
    plaats TEXT NOT NULL,
    lat REAL NOT NULL,
    lon REAL NOT NULL,
    radius_km REAL NOT NULL DEFAULT 3.0,
    status TEXT NOT NULL DEFAULT 'Actief',
    created_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS trackers (
    id TEXT PRIMARY KEY,
    dev_eui TEXT UNIQUE NOT NULL,
    materiaal TEXT NOT NULL,
    type TEXT NOT NULL,
    bordcode TEXT,
    project TEXT,
    locatie_naam TEXT,
    lat REAL,
    lon REAL,
    laatst_bijgewerkt TEXT,
    last_gps_at TEXT,
    batterij_pct INTEGER,
    batterij_spanning REAL
  );

  CREATE TABLE IF NOT EXISTS tracker_history (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    tracker_id TEXT NOT NULL,
    tijd TEXT NOT NULL,
    plaats TEXT NOT NULL,
    lat REAL NOT NULL,
    lon REAL NOT NULL,
    FOREIGN KEY (tracker_id) REFERENCES trackers(id) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS project_assignments (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    tracker_id TEXT NOT NULL,
    project_number TEXT,
    project_name TEXT NOT NULL,
    assigned_at TEXT NOT NULL,
    unassigned_at TEXT,
    note TEXT
  );

  CREATE TABLE IF NOT EXISTS users (
    phone TEXT PRIMARY KEY,
    name TEXT NOT NULL DEFAULT '',
    role TEXT NOT NULL DEFAULT 'user',
    totp_secret TEXT NOT NULL,
    is_paired INTEGER NOT NULL DEFAULT 0,
    active INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL,
    last_login_at TEXT
  );

  CREATE TABLE IF NOT EXISTS audit_logs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    timestamp TEXT NOT NULL,
    actor_phone TEXT NOT NULL,
    actor_name TEXT,
    action TEXT NOT NULL,
    details TEXT NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_history_tracker ON tracker_history(tracker_id, tijd);
  CREATE INDEX IF NOT EXISTS idx_assign_tracker ON project_assignments(tracker_id, assigned_at);
  CREATE INDEX IF NOT EXISTS idx_audit_ts ON audit_logs(timestamp DESC);
`);

// NOOIT tabellen weggooien bij een schema-update: GPS-historie moet blijven.
function ensureSchemaUpToDate() {
  const columns = db.prepare('PRAGMA table_info(projects)').all().map(row => row.name);
  if (!columns.includes('project_number')) {
    throw new Error('Oud projectenschema aangetroffen. Maak een back-up en migreer voordat je opstart; data wordt niet verwijderd.');
  }
  const trackerColumns = db.prepare('PRAGMA table_info(trackers)').all().map(row => row.name);
  if (!trackerColumns.includes('notes')) {
    db.exec("ALTER TABLE trackers ADD COLUMN notes TEXT NOT NULL DEFAULT ''");
  }
}
ensureSchemaUpToDate();

function normalizeDevEui(raw) {
  return String(raw || '').toUpperCase().replace(/[^A-F0-9]/g, '');
}

function isValidDevEui(devEui) {
  return /^[A-F0-9]{16}$/.test(devEui);
}

function nextProjectNumber() {
  const rows = db.prepare('SELECT project_number FROM projects').all();
  let maxNum = 0;
  for (const r of rows) {
    const m = /^PRJ-(\d+)$/.exec(r.project_number || '');
    if (m) maxNum = Math.max(maxNum, Number(m[1]));
  }
  return `PRJ-${String(maxNum + 1).padStart(4, '0')}`;
}

function getAllData() {
  const snapshot = getLiveSnapshot();
  const projects = Object.fromEntries(snapshot.projects.map(p => [
    p.project,
    { projectNumber: p.projectNumber, plaats: p.plaats, lat: p.lat, lon: p.lon,
      radiusKm: p.radiusKm, status: p.status, createdAt: p.createdAt }
  ]));
  const assignments = db.prepare(
    'SELECT project_number AS projectNumber,project_name AS projectName,assigned_at AS assignedAt,unassigned_at AS unassignedAt,note FROM project_assignments WHERE tracker_id=? ORDER BY assigned_at DESC LIMIT 20');
  return {
    projects,
    trackers: snapshot.trackers.map(t => ({
      ...t, assignments: t.registered ? assignments.all(t.id) : []
    }))
  };
}

// Project- en materiaalregistratie + TTN-telemetrie worden hier gecombineerd.
// Het Python-proces schrijft de ruwe, ongewijzigde events en live JSON.
// Er is géén tweede kopie van GPS-metingen in tracker_history nodig.
function getLiveSnapshot() {
  const livePath = process.env.RM_LIVE_JSON_PATH
    ? path.resolve(process.env.RM_LIVE_JSON_PATH)
    : path.join(__dirname, 'data', 'live-trackers.json');
  let incoming = { trackers: [] };
  try { incoming = JSON.parse(fs.readFileSync(livePath, 'utf8')); }
  catch (err) { if (err.code !== 'ENOENT') console.warn('Ongeldige live snapshot:', err.message); }
  const byEui = new Map();
  for (const t of Array.isArray(incoming.trackers) ? incoming.trackers : []) {
    if (t && isValidDevEui(normalizeDevEui(t.devEui))) {
      byEui.set(normalizeDevEui(t.devEui), { ...t });
    }
  }

  // Herstel zichtbaarheid na een checkout waarbij het JSON-bestand ontbreekt.
  if (!byEui.size) {
    const seen = db.prepare('SELECT DISTINCT dev_eui FROM events').all();
    const last = db.prepare(
      'SELECT received_at, event_type, battery_v FROM events WHERE dev_eui=? ORDER BY received_at DESC, id DESC LIMIT 1');
    const gps = db.prepare(
      'SELECT latitude, longitude, COALESCE(gps_time,received_at) AS fix_at FROM events WHERE dev_eui=? AND gps_valid=1 ORDER BY received_at DESC,id DESC LIMIT 1');
    for (const { dev_eui: eui } of seen) {
      const current = last.get(eui), position = gps.get(eui);
      byEui.set(eui, {
        id: 'TTN-' + eui, devEui: eui,
        lat: position ? position.latitude : null,
        lon: position ? position.longitude : null,
        laatsteGpsFix: position ? position.fix_at : null,
        laatstBijgewerkt: current.received_at,
        locatieNaam: current.event_type === 'beweging' ? 'Beweging gedetecteerd (TTN)' : 'GPS via TTN',
        batterijPct: null, batterijSpanning: current.battery_v,
        history: []
      });
    }
  }

  const registered = db.prepare(
    'SELECT id,dev_eui AS devEui,materiaal,type,bordcode,project,notes FROM trackers ORDER BY id').all();
  const registeredEuis = new Set();
  for (const t of registered) {
    const eui = normalizeDevEui(t.devEui);
    registeredEuis.add(eui);
    const raw = byEui.get(eui) || {};
    byEui.set(eui, {
      ...raw, ...t, devEui: eui,
      lat: raw.lat ?? null, lon: raw.lon ?? null,
      laatstBijgewerkt: raw.laatstBijgewerkt || null,
      laatsteGpsFix: raw.laatsteGpsFix || null,
      batterijPct: raw.batterijPct ?? null,
      batterijSpanning: raw.batterijSpanning ?? null,
      history: Array.isArray(raw.history) ? raw.history : [],
      locatieNaam: raw.locatieNaam || 'Nog geen TTN-melding'
    });
  }

  const projects = db.prepare(
    'SELECT project_number AS projectNumber,project,plaats,lat,lon,radius_km AS radiusKm,status,created_at AS createdAt FROM projects ORDER BY project'
  ).all();

  const trackers = [...byEui.values()].map(t => ({
    ...t, devEui: normalizeDevEui(t.devEui),
    id: t.id || 'TTN-' + normalizeDevEui(t.devEui),
    materiaal: t.materiaal || 'Niet gekoppeld',
    type: t.type || 'Onbekend',
    project: t.project || '',
    registered: registeredEuis.has(normalizeDevEui(t.devEui))
  }));
  return { version: 1, projects, trackers };
}

function getTtnDeviceId(devEui) {
  const clean = normalizeDevEui(devEui);
  if (!isValidDevEui(clean)) return null;
  const row = db.prepare('SELECT device_id FROM events WHERE dev_eui = ? ORDER BY received_at DESC, id DESC LIMIT 1').get(clean);
  return row?.device_id || null;
}

function getUnregisteredTrackers() {
  const live = getLiveSnapshot();
  return live.trackers.filter(t => !t.registered)
    .map(t => ({ devEui: t.devEui, laatstBijgewerkt: t.laatstBijgewerkt || null,
                 locatieNaam: t.locatieNaam, gpsBeschikbaar: t.lat != null && t.lon != null }));
}

function createProject({ project, plaats, lat, lon, radiusKm }) {
  const name = String(project || '').trim();
  const loc = String(plaats || '').trim();
  const latNum = Number(lat);
  const lonNum = Number(lon);
  const radNum = Number(radiusKm);

  if (!name) throw new Error('Projectnaam is verplicht.');
  if (!loc) throw new Error('Projectlocatie is verplicht.');
  if (!Number.isFinite(latNum) || latNum < -90 || latNum > 90) {
    throw new Error('Latitude moet een geldig getal tussen -90 en 90 zijn.');
  }
  if (!Number.isFinite(lonNum) || lonNum < -180 || lonNum > 180) {
    throw new Error('Longitude moet een geldig getal tussen -180 en 180 zijn.');
  }
  if (!Number.isFinite(radNum) || radNum <= 0) {
    throw new Error('Geofence-radius moet een positief getal zijn.');
  }

  const dup = db.prepare('SELECT project_number FROM projects WHERE LOWER(project) = LOWER(?)').get(name);
  if (dup) throw new Error(`Er bestaat al een project met de naam "${name}".`);

  const projectNumber = nextProjectNumber();
  const createdAt = new Date().toISOString();

  db.prepare(
    `INSERT INTO projects (project_number, project, plaats, lat, lon, radius_km, status, created_at)
     VALUES (?, ?, ?, ?, ?, ?, 'Actief', ?)`
  ).run(projectNumber, name, loc, latNum, lonNum, radNum, createdAt);

  return { projectNumber, project: name, plaats: loc, lat: latNum, lon: lonNum, radiusKm: radNum, status: 'Actief' };
}

function updateProject(projectNumber, { project, plaats, lat, lon, radiusKm, status }) {
  const existing = db.prepare('SELECT * FROM projects WHERE project_number = ?').get(projectNumber);
  if (!existing) throw new Error('Project niet gevonden.');

  const name = String(project ?? existing.project).trim();
  const loc = String(plaats ?? existing.plaats).trim();
  const latNum = Number(lat ?? existing.lat);
  const lonNum = Number(lon ?? existing.lon);
  const radNum = Number(radiusKm ?? existing.radius_km);
  const nextStatus = status === 'Afgerond' ? 'Afgerond' : 'Actief';

  if (!name) throw new Error('Projectnaam is verplicht.');
  if (!loc) throw new Error('Projectlocatie is verplicht.');
  if (!Number.isFinite(latNum) || latNum < -90 || latNum > 90) throw new Error('Ongeldige latitude.');
  if (!Number.isFinite(lonNum) || lonNum < -180 || lonNum > 180) throw new Error('Ongeldige longitude.');
  if (!Number.isFinite(radNum) || radNum <= 0) throw new Error('Geofence-radius moet een positief getal zijn.');

  const conflict = db
    .prepare('SELECT project_number FROM projects WHERE LOWER(project) = LOWER(?) AND project_number != ?')
    .get(name, projectNumber);
  if (conflict) throw new Error(`Projectnaam "${name}" is al in gebruik.`);

  const nowIso = new Date().toISOString();
  db.exec('BEGIN');
  try {
    db.prepare(
      `UPDATE projects
       SET project = ?, plaats = ?, lat = ?, lon = ?, radius_km = ?, status = ?
       WHERE project_number = ?`
    ).run(name, loc, latNum, lonNum, radNum, nextStatus, projectNumber);

    if (name !== existing.project) {
      db.prepare('UPDATE trackers SET project = ? WHERE project = ?').run(name, existing.project);
      db.prepare('UPDATE project_assignments SET project_name = ? WHERE project_number = ?').run(name, projectNumber);
    }

    if (nextStatus === 'Afgerond' && existing.status !== 'Afgerond') {
      db.prepare(
        `UPDATE project_assignments
         SET unassigned_at = ?, note = COALESCE(note, '') || ' (Project afgerond)'
         WHERE project_number = ? AND unassigned_at IS NULL`
      ).run(nowIso, projectNumber);
    }
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }

  return { projectNumber, project: name, plaats: loc, lat: latNum, lon: lonNum, radiusKm: radNum, status: nextStatus };
}

function createTracker({ id, devEui, type, bordcode, project, materiaal, notes }) {
  const matId = String(id || '').trim();
  const cleanEui = normalizeDevEui(devEui);
  const matType = String(type || '').trim();
  const code = String(bordcode || '').trim();
  const projName = project ? String(project).trim() : null;
  const extraNotes = String(notes || '').trim().slice(0, 2000);

  if (!matId) throw new Error('Uniek materiaalnummer / materiaal-ID is verplicht.');
  if (!matType) throw new Error('Materiaaltype is verplicht.');
  if (!isValidDevEui(cleanEui)) {
    throw new Error('DevEUI moet uit exact 16 hexadecimale tekens bestaan (0-9, A-F).');
  }

  const dupId = db.prepare('SELECT id FROM trackers WHERE LOWER(id) = LOWER(?)').get(matId);
  if (dupId) throw new Error(`Materiaal-ID "${matId}" bestaat al.`);

  const dupEui = db.prepare('SELECT id, materiaal FROM trackers WHERE UPPER(dev_eui) = ?').get(cleanEui);
  if (dupEui) {
    throw new Error(`DevEUI ${cleanEui} is al gekoppeld aan ${dupEui.materiaal} (${dupEui.id}).`);
  }

  let projRow = null;
  if (projName) {
    projRow = db.prepare('SELECT project_number, project, status FROM projects WHERE project = ?').get(projName);
    if (!projRow) throw new Error(`Project "${projName}" bestaat niet.`);
  }

  const displayName = String(materiaal || '').trim().slice(0, 200) || (matType === 'Verkeersbord' && code ? `Bord ${code} (${matId})` : `${matType} (${matId})`);
  const nowIso = new Date().toISOString();

  db.exec('BEGIN');
  try {
    db.prepare(
      `INSERT INTO trackers (id, dev_eui, materiaal, type, bordcode, project, notes, locatie_naam, lat, lon, laatst_bijgewerkt, last_gps_at, batterij_pct, batterij_spanning)
       VALUES (?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, NULL, NULL, NULL, NULL)`
    ).run(matId, cleanEui, displayName, matType, code || null, projRow ? projRow.project : null, extraNotes);

    if (projRow) {
      db.prepare(
        `INSERT INTO project_assignments (tracker_id, project_number, project_name, assigned_at, note)
         VALUES (?, ?, ?, ?, 'Geregistreerd en gekoppeld')`
      ).run(matId, projRow.project_number, projRow.project, nowIso);
    }
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }

  return { id: matId, devEui: cleanEui, materiaal: displayName, type: matType, bordcode: code, project: projRow ? projRow.project : null, notes: extraNotes };
}

function updateTracker(currentId, input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('Ongeldige trackerwijziging.');
  const old = db.prepare('SELECT * FROM trackers WHERE id = ?').get(currentId);
  if (!old) throw new Error('Materiaal/tracker niet gevonden.');
  const clean = (value, limit) => String(value ?? '').trim().slice(0, limit);
  const id = clean(input.id ?? old.id, 100);
  const devEui = normalizeDevEui(input.devEui ?? old.dev_eui);
  const materiaal = clean(input.materiaal ?? old.materiaal, 200);
  const type = clean(input.type ?? old.type, 80);
  const bordcode = clean(input.bordcode ?? old.bordcode, 40);
  const project = clean(input.project === undefined ? old.project : input.project, 120);
  const notes = clean(input.notes ?? old.notes, 2000);
  if (!id || !materiaal || !type || !isValidDevEui(devEui)) {
    throw new Error('Materiaal-ID, naam, type en geldig DevEUI zijn verplicht.');
  }
  const duplicate = db.prepare(
    'SELECT id FROM trackers WHERE (LOWER(id)=LOWER(?) OR UPPER(dev_eui)=?) AND id<>?'
  ).get(id, devEui, old.id);
  if (duplicate) throw new Error('Materiaal-ID of DevEUI is al gekoppeld.');
  const proj = project
    ? db.prepare('SELECT project_number,project,status FROM projects WHERE project=?').get(project)
    : null;
  if (project && !proj) throw new Error('Project bestaat niet.');
  if (proj && proj.status === 'Afgerond' && proj.project !== old.project) {
    throw new Error('Project is afgerond.');
  }
  const changedProject = (proj?.project || '') !== (old.project || '');
  const nowIso = new Date().toISOString();
  db.exec('BEGIN');
  try {
    // Defer FK validation until after the tracker ID and its history keys have changed.
    db.exec('PRAGMA defer_foreign_keys = ON');
    db.prepare('UPDATE trackers SET id=?,dev_eui=?,materiaal=?,type=?,bordcode=?,project=?,notes=? WHERE id=?')
      .run(id, devEui, materiaal, type, bordcode || null, proj?.project || null, notes, old.id);
    if (id !== old.id) {
      db.prepare('UPDATE tracker_history SET tracker_id=? WHERE tracker_id=?').run(id, old.id);
      db.prepare('UPDATE project_assignments SET tracker_id=? WHERE tracker_id=?').run(id, old.id);
    }
    if (changedProject) {
      db.prepare('UPDATE project_assignments SET unassigned_at=? WHERE tracker_id=? AND unassigned_at IS NULL')
        .run(nowIso, id);
      if (proj) db.prepare('INSERT INTO project_assignments(tracker_id,project_number,project_name,assigned_at,note) VALUES(?,?,?,?,?)')
        .run(id, proj.project_number, proj.project, nowIso, 'Project gewijzigd bij bewerken tracker');
    }
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
  return { id, devEui, materiaal, type, bordcode, project:proj?.project||null, notes };
}

function assignTrackerToProject(trackerId, targetProjectName, note = 'Overgeplaatst') {
  const tracker = db.prepare('SELECT * FROM trackers WHERE id = ?').get(trackerId);
  if (!tracker) throw new Error('Materiaal/tracker niet gevonden.');

  const nowIso = new Date().toISOString();
  let targetProj = null;

  if (targetProjectName) {
    targetProj = db.prepare('SELECT project_number, project FROM projects WHERE project = ?').get(targetProjectName);
    if (!targetProj) throw new Error(`Doelproject "${targetProjectName}" niet gevonden.`);
  }

  db.exec('BEGIN');
  try {
    db.prepare(
      'UPDATE project_assignments SET unassigned_at = ? WHERE tracker_id = ? AND unassigned_at IS NULL'
    ).run(nowIso, trackerId);

    db.prepare('UPDATE trackers SET project = ? WHERE id = ?').run(targetProj ? targetProj.project : null, trackerId);

    if (targetProj) {
      db.prepare(
        `INSERT INTO project_assignments (tracker_id, project_number, project_name, assigned_at, note)
         VALUES (?, ?, ?, ?, ?)`
      ).run(trackerId, targetProj.project_number, targetProj.project, nowIso, note);
    }
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }

  return { trackerId, project: targetProj ? targetProj.project : null };
}

function importBulk({ projects = {}, trackers = [] }) {
  const upsertProject = db.prepare(`
    INSERT INTO projects (project_number, project, plaats, lat, lon, radius_km, status, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(project) DO UPDATE SET
      plaats = excluded.plaats,
      lat = excluded.lat,
      lon = excluded.lon,
      radius_km = excluded.radius_km
  `);

  const upsertTracker = db.prepare(`
    INSERT INTO trackers (id, dev_eui, materiaal, type, bordcode, project, locatie_naam, lat, lon, laatst_bijgewerkt, last_gps_at, batterij_pct, batterij_spanning)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      dev_eui = excluded.dev_eui,
      materiaal = excluded.materiaal,
      type = excluded.type,
      bordcode = excluded.bordcode,
      project = excluded.project
      -- Live GPS/contact/battery columns remain unchanged on existing trackers.
  `);

  const insertHistory = db.prepare(
    'INSERT INTO tracker_history (tracker_id, tijd, plaats, lat, lon) VALUES (?, ?, ?, ?, ?)'
  );

  const nowIso = new Date().toISOString();
  db.exec('BEGIN');
  try {
    for (const [name, p] of Object.entries(projects)) {
      const existing = db.prepare('SELECT project_number FROM projects WHERE project = ?').get(name);
      const projNum = existing ? existing.project_number : nextProjectNumber();
      upsertProject.run(
        projNum,
        name,
        p.plaats || name,
        Number(p.lat),
        Number(p.lon),
        Number(p.radiusKm) || 3.0,
        p.status || 'Actief',
        p.createdAt || nowIso
      );
    }

    for (const t of trackers) {
      const cleanEui = normalizeDevEui(t.devEui);
      if (!cleanEui) continue;
      const hasCoords = t.lat != null && t.lon != null && t.lat !== '' && t.lon !== '' &&
        Number.isFinite(Number(t.lat)) && Number.isFinite(Number(t.lon)) &&
        Math.abs(Number(t.lat)) <= 90 && Math.abs(Number(t.lon)) <= 180 &&
        !(Number(t.lat) === 0 && Number(t.lon) === 0);
      upsertTracker.run(
        t.id,
        cleanEui,
        t.materiaal,
        t.type,
        t.bordcode || null,
        t.project || null,
        hasCoords ? t.locatieNaam || null : null,
        hasCoords ? Number(t.lat) : null,
        hasCoords ? Number(t.lon) : null,
        t.laatstBijgewerkt || null,
        hasCoords ? t.lastGpsAt || t.laatstBijgewerkt || null : null,
        t.batterijPct != null ? Number(t.batterijPct) : null,
        t.batterijSpanning != null ? Number(t.batterijSpanning) : null
      );
      if (Object.prototype.hasOwnProperty.call(t, 'notes')) {
        db.prepare('UPDATE trackers SET notes=? WHERE id=?')
          .run(String(t.notes || '').trim().slice(0, 2000), t.id);
      }

      // Importhistorie alleen initialiseren als deze tracker nog geen geschiedenis heeft.
      if (hasCoords && Array.isArray(t.history) && t.history.length > 0 &&
          !db.prepare('SELECT 1 FROM tracker_history WHERE tracker_id = ? LIMIT 1').get(t.id)) {
        for (const h of t.history) {
          if (h.tijd && Number.isFinite(Number(h.lat)) && Number.isFinite(Number(h.lon)))
            insertHistory.run(t.id, h.tijd, h.plaats || 'Excel', Number(h.lat), Number(h.lon));
        }
      }
    }
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }

  return { projectsCount: Object.keys(projects).length, trackersCount: trackers.length };
}

function recordUplink({ devEui, lat, lon, batterijPct, batterijSpanning, locatieNaam }) {
  const cleanEui = normalizeDevEui(devEui);
  if (!cleanEui) throw new Error('devEui ontbreekt');

  const nowIso = new Date().toISOString();
  const existing = db.prepare('SELECT id, materiaal, type, project FROM trackers WHERE UPPER(dev_eui) = ?').get(cleanEui);
  if (!existing) {
    throw new Error(`Onbekende DevEUI ${cleanEui}. Registreer dit materiaal eerst in het dashboard.`);
  }

  const hasValidGps =
    lat != null &&
    lon != null &&
    Number.isFinite(Number(lat)) &&
    Number.isFinite(Number(lon)) &&
    !(Number(lat) === 0 && Number(lon) === 0);

  const plaats = hasValidGps ? locatieNaam || `${Number(lat).toFixed(5)}, ${Number(lon).toFixed(5)}` : null;

  if (hasValidGps) {
    db.prepare(
      `UPDATE trackers
       SET lat = ?, lon = ?, locatie_naam = ?, laatst_bijgewerkt = ?, last_gps_at = ?,
           batterij_pct = COALESCE(?, batterij_pct),
           batterij_spanning = COALESCE(?, batterij_spanning)
       WHERE id = ?`
    ).run(Number(lat), Number(lon), plaats, nowIso, nowIso, batterijPct ?? null, batterijSpanning ?? null, existing.id);

    db.prepare('INSERT INTO tracker_history (tracker_id, tijd, plaats, lat, lon) VALUES (?, ?, ?, ?, ?)').run(
      existing.id,
      nowIso,
      plaats,
      Number(lat),
      Number(lon)
    );
  } else {
    db.prepare(
      `UPDATE trackers
       SET laatst_bijgewerkt = ?,
           batterij_pct = COALESCE(?, batterij_pct),
           batterij_spanning = COALESCE(?, batterij_spanning)
       WHERE id = ?`
    ).run(nowIso, batterijPct ?? null, batterijSpanning ?? null, existing.id);
  }

  return { trackerId: existing.id, devEui: cleanEui, laatstBijgewerkt: nowIso, hasValidGps };
}

// Gebruikers- & telefoonnummerbeheer (Admin Dashboard)
function normalizeDutchPhone(raw) {
  let digits = String(raw || '').replace(/[\s\-().]/g, '');
  if (digits.startsWith('+31')) digits = '0' + digits.slice(3);
  else if (digits.startsWith('0031')) digits = '0' + digits.slice(4);
  return digits;
}

function isValidDutchPhone(phone) {
  return /^0\d{9}$/.test(phone);
}

function ensureInitialAdmin(phone, totpSecret, isPaired = false) {
  const clean = normalizeDutchPhone(phone);
  const existing = db.prepare('SELECT phone FROM users WHERE phone = ?').get(clean);
  if (existing) return;
  db.prepare(
    `INSERT INTO users (phone, name, role, totp_secret, is_paired, active, created_at)
     VALUES (?, 'Hoofdbeheerder', 'admin', ?, ?, 1, ?)`
  ).run(clean, totpSecret, isPaired ? 1 : 0, new Date().toISOString());
}

function getUserByPhone(phone) {
  const clean = normalizeDutchPhone(phone);
  const row = db
    .prepare(
      `SELECT phone, name, role, totp_secret AS totpSecret, is_paired AS isPaired,
              active, created_at AS createdAt, last_login_at AS lastLoginAt
       FROM users WHERE phone = ?`
    )
    .get(clean);
  if (!row) return null;
  return { ...row, isPaired: Boolean(row.isPaired), active: Boolean(row.active) };
}

function listUsers() {
  return db
    .prepare(
      `SELECT phone, name, role, is_paired AS isPaired, active,
              created_at AS createdAt, last_login_at AS lastLoginAt
       FROM users
       ORDER BY role ASC, created_at ASC`
    )
    .all()
    .map((u) => ({ ...u, isPaired: Boolean(u.isPaired), active: Boolean(u.active) }));
}

function normalizeRole(role) {
  if (role === 'admin' || role === 'viewer') return role;
  return 'user';
}

function logAudit({ actorPhone, actorName = '', action, details }) {
  db.prepare(
    `INSERT INTO audit_logs (timestamp, actor_phone, actor_name, action, details)
     VALUES (?, ?, ?, ?, ?)`
  ).run(new Date().toISOString(), String(actorPhone || 'systeem'), String(actorName || ''), String(action), String(details));
}

function listAuditLogs(limit = 100) {
  const safeLimit = Math.max(1, Math.min(500, Number(limit) || 100));
  return db
    .prepare(
      `SELECT id, timestamp, actor_phone AS actorPhone, actor_name AS actorName, action, details
       FROM audit_logs
       ORDER BY id DESC
       LIMIT ?`
    )
    .all(safeLimit);
}

function createUser({ phone, name, role, totpSecret }) {
  const clean = normalizeDutchPhone(phone);
  if (!isValidDutchPhone(clean)) {
    throw new Error('Voer een geldig Nederlands telefoonnummer in (10 cijfers, bijv. 0612345678).');
  }
  const dup = db.prepare('SELECT phone FROM users WHERE phone = ?').get(clean);
  if (dup) throw new Error(`Telefoonnummer ${clean} bestaat al.`);

  const cleanName = String(name || '').trim() || 'Medewerker';
  const cleanRole = normalizeRole(role);
  const createdAt = new Date().toISOString();

  db.prepare(
    `INSERT INTO users (phone, name, role, totp_secret, is_paired, active, created_at)
     VALUES (?, ?, ?, ?, 0, 1, ?)`
  ).run(clean, cleanName, cleanRole, totpSecret, createdAt);

  return { phone: clean, name: cleanName, role: cleanRole, isPaired: false, active: true, createdAt };
}

function updateUser(phone, { name, role, active }) {
  const clean = normalizeDutchPhone(phone);
  const existing = getUserByPhone(clean);
  if (!existing) throw new Error('Gebruiker niet gevonden.');

  const nextName = name !== undefined ? String(name).trim() || existing.name : existing.name;
  const nextRole = role !== undefined ? normalizeRole(role) : existing.role;
  const nextActive = active !== undefined ? (active ? 1 : 0) : existing.active ? 1 : 0;

  db.prepare('UPDATE users SET name = ?, role = ?, active = ? WHERE phone = ?').run(
    nextName,
    nextRole,
    nextActive,
    clean
  );
  return getUserByPhone(clean);
}

function resetUserTotp(phone, newSecret) {
  const clean = normalizeDutchPhone(phone);
  const existing = getUserByPhone(clean);
  if (!existing) throw new Error('Gebruiker niet gevonden.');
  db.prepare('UPDATE users SET totp_secret = ?, is_paired = 0 WHERE phone = ?').run(newSecret, clean);
  return { phone: clean, isPaired: false };
}

function markUserPairedAndLogin(phone) {
  const clean = normalizeDutchPhone(phone);
  const nowIso = new Date().toISOString();
  db.prepare('UPDATE users SET is_paired = 1, last_login_at = ? WHERE phone = ?').run(nowIso, clean);
}

function deleteUser(phone) {
  const clean = normalizeDutchPhone(phone);
  const existing = getUserByPhone(clean);
  if (!existing) throw new Error('Gebruiker niet gevonden.');
  db.prepare('DELETE FROM users WHERE phone = ?').run(clean);
  return { deleted: clean };
}

module.exports = {
  DB_PATH,
  normalizeDutchPhone,
  ensureInitialAdmin,
  getUserByPhone,
  listUsers,
  createUser,
  updateUser,
  resetUserTotp,
  markUserPairedAndLogin,
  deleteUser,
  logAudit,
  listAuditLogs,
  getAllData,
  getLiveSnapshot,
  getUnregisteredTrackers,
  getTtnDeviceId,
  createProject,
  updateProject,
  createTracker,
  updateTracker,
  assignTrackerToProject,
  importBulk,
  recordUplink,
  close: () => db.close()
};
