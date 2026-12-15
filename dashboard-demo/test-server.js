// Start de echte server in een geïsoleerde tijdelijke SQLite database.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

test('Dashboard draait, SQLite wordt niet openbaar en oude webhook is uit', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rm-gps-http-'));
  const child = spawn(process.execPath, [path.join(__dirname, 'server.js')], {
    cwd: __dirname,
    env: { ...process.env, HOST: '127.0.0.1', PORT: '0',
      RM_GPS_DB_PATH: path.join(dir, 'gps_tracking.db'),
      RM_AUTH_CONFIG_PATH: path.join(dir, '.auth-config.json') },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  let stdout = '', stderr = '';
  child.stdout.on('data', chunk => { stdout += String(chunk); });
  child.stderr.on('data', chunk => { stderr += String(chunk); });
  const timeout = Date.now() + 15000;
  try {
    let port = null;
    while (Date.now() < timeout) {
      const match = stdout.match(/http:\/\/127\.0\.0\.1:(\d+)/);
      if (match) { port = Number(match[1]); break; }
      if (child.exitCode != null) throw new Error('Node-server gestopt: ' + stderr);
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    assert.ok(port, 'Node server kon niet starten: ' + stderr);
    const base = 'http://127.0.0.1:' + port;
    const unauthorized = await fetch(base + '/api/trackers');
    assert.equal(unauthorized.status, 401);
    const secret = await fetch(base + '/data/rm-trackers.db');
    assert.equal(secret.status, 404); // Niet beschikbaar: database staat buiten statische whitelist
    const blocked = await fetch(base + '/api/lorawan/uplink', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ devEui: '70B3D57ED0000001', lat: 1, lon: 1 })
    });
    assert.equal(blocked.status, 410);
    const usb = await fetch(base + '/tracker-usb.js');
    assert.equal(usb.status, 200);
    const styles = await fetch(base + '/styles.css');
    assert.equal(styles.status, 200);
    const disallowed = await fetch(base + '/db.js');
    assert.equal(disallowed.status, 404);
    const configs = await fetch(base + '/.auth-config.json');
    assert.equal(configs.status, 404);
  } finally {
    child.kill('SIGTERM');
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
