// Geïsoleerde integratietest: Node-admin leest exact dezelfde SQLite-events als Python.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rm-gps-test-'));
process.env.RM_GPS_DB_PATH = path.join(dir, 'gps_tracking.db');
process.env.RM_LIVE_JSON_PATH = path.join(dir, 'live-trackers.json');
const db = require('./db');

test('Gedeelde TTN events + projectregistratie + onbekende tracker', () => {
  try {
    const created = db.createProject({
      project: 'Test Zeewolde', plaats: 'Zeewolde',
      lat: 52.33, lon: 5.54, radiusKm: 3
    });
    assert.equal(created.projectNumber, 'PRJ-0001');

    // Zelfde schema en datamodel als Python connect_db()/save_event().
    const sqlite = new DatabaseSync(db.DB_PATH);
    try {
      sqlite.prepare(
        'INSERT INTO events (dedup_key,dev_eui,device_id,received_at,gps_valid,latitude,longitude,event_type,motion) VALUES (?,?,?,?,?,?,?,?,?)'
      ).run('ttn-1', '70B3D57ED0000001', 'rm-tracker-001', '2026-12-15T11:00:00Z',
            0, null, null, 'beweging', 1);
      sqlite.prepare(
        'INSERT INTO events (dedup_key,dev_eui,device_id,received_at,gps_valid,latitude,longitude,event_type,motion) VALUES (?,?,?,?,?,?,?,?,?)'
      ).run('ttn-2', '70B3D57ED0000002', 'rm-tracker-002', '2026-12-15T11:01:00Z',
            1, 52.334, 5.544, 'periodiek', 0);
    } finally { sqlite.close(); }

    // Zonder live JSON haalt Node echte events uit dezelfde SQLite.
    const unknown = db.getUnregisteredTrackers();
    assert.equal(unknown.length, 2);
    assert.equal(unknown.find(x => x.devEui.endsWith('0002')).gpsBeschikbaar, true);

    db.createTracker({
      id: 'J16-001', devEui: '70B3D57ED0000001',
      type: 'Verkeersbord', bordcode: 'J16', project: 'Test Zeewolde'
    });
    assert.equal(db.getUnregisteredTrackers().length, 1);
    let live = db.getLiveSnapshot();
    let registered = live.trackers.find(t => t.id === 'J16-001');
    assert.equal(registered.project, 'Test Zeewolde');
    assert.equal(registered.lat, null);
    assert.equal(registered.laatstBijgewerkt, '2026-12-15T11:00:00Z');
    assert.equal(live.projects[0].projectNumber, 'PRJ-0001');

    // De snelle Python-JSON wordt gemengd met administratie en wist GPS niet.
    fs.writeFileSync(process.env.RM_LIVE_JSON_PATH, JSON.stringify({
      version: 1, projects: [],
      trackers: [
        { devEui: '70B3D57ED0000001', id: 'TTN-70B3D57ED0000001',
          lat: null, lon: null, laatstBijgewerkt: '2026-12-15T11:20:00Z',
          locatieNaam: 'Beweging gedetecteerd (TTN)', history: [] },
        { devEui: '70B3D57ED0000002', id: 'TTN-70B3D57ED0000002',
          lat: 52.334, lon: 5.544, laatstBijgewerkt: '2026-12-15T11:01:00Z',
          laatsteGpsFix: '2026-12-15T11:01:00Z', history: [] }
      ]
    }));
    live = db.getLiveSnapshot();
    registered = live.trackers.find(t => t.id === 'J16-001');
    assert.equal(registered.laatstBijgewerkt, '2026-12-15T11:20:00Z');
    assert.equal(registered.type, 'Verkeersbord');
    assert.equal(live.trackers.find(t => t.devEui.endsWith('0002')).lat, 52.334);

    const change = db.assignTrackerToProject('J16-001', null);
    assert.equal(change.project, null);
    assert.equal(db.getAllData().trackers.find(t => t.id === 'J16-001').project, '');

    // Bewerken: alle metadata, hernummering, project en historiek blijven consistent.
    const historyDb = new DatabaseSync(db.DB_PATH);
    try {
      historyDb.prepare('INSERT INTO tracker_history(tracker_id,tijd,plaats,lat,lon) VALUES(?,?,?,?,?)')
        .run('J16-001', '2026-12-14T08:00:00Z', 'Zeewolde', 52.3, 5.5);
    } finally { historyDb.close(); }
    const edited = db.updateTracker('J16-001', {
      id: 'J16-002', devEui: '70B3D57ED0000001', type: 'Afzethek',
      materiaal: 'Afzethek zuid', bordcode: '', project: 'Test Zeewolde',
      notes: 'Let op: materiaal verplaatst door klant'
    });
    assert.equal(edited.id, 'J16-002');
    assert.equal(edited.notes, 'Let op: materiaal verplaatst door klant');
    assert.equal(edited.project, 'Test Zeewolde');
    const changed = db.getLiveSnapshot().trackers.find(t => t.id === 'J16-002');
    assert.equal(changed.type, 'Afzethek');
    assert.equal(changed.materiaal, 'Afzethek zuid');
    assert.equal(changed.laatstBijgewerkt, '2026-12-15T11:20:00Z');
    assert.equal(changed.notes, edited.notes);
    const checkDb = new DatabaseSync(db.DB_PATH);
    try {
      assert.equal(checkDb.prepare('SELECT tracker_id FROM tracker_history').get().tracker_id, 'J16-002');
      assert.equal(checkDb.prepare('SELECT COUNT(*) AS n FROM project_assignments WHERE tracker_id=? AND unassigned_at IS NULL').get('J16-002').n, 1);
    } finally { checkDb.close(); }
    db.createTracker({ id: 'OTHER', devEui: '70B3D57ED0000002', type: 'Afzethek' });
    assert.throws(() => db.updateTracker('J16-002', { id: 'OTHER' }), /al gekoppeld/);
    assert.throws(() => db.updateTracker('J16-002', { devEui: '70B3D57ED0000002' }), /al gekoppeld/);
    assert.throws(() => db.updateTracker('J16-002', { devEui: 'geen geldige eui' }), /geldig DevEUI/);
    assert.equal(db.getAllData().trackers.find(t => t.id === 'J16-002').notes, edited.notes);
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
