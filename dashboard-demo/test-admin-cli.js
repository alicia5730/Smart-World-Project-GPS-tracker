const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { DatabaseSync } = require('node:sqlite');

test('lokale CLI maakt admin aan en is veilig herhaalbaar', () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'rm-gps-admin-'));
  const dest = path.join(temp, 'gps_tracking.db');
  const args = ['0612345678', 'Test Medewerker'];
  try {
    for (let i = 0; i < 2; i++) {
      const result = spawnSync(process.execPath, [path.join(__dirname, 'add-admin.js'), ...args], {
        encoding: 'utf8',
        env: { ...process.env, RM_GPS_DB_PATH: dest }
      });
      assert.equal(result.status, 0, result.stderr);
      assert.match(result.stdout, /Rol: admin/);
      assert.doesNotMatch(result.stdout, /secret|AppKey/i);
    }
    const sqlite = new DatabaseSync(dest, { readOnly: true });
    try {
      const u = sqlite.prepare('SELECT phone,name,role,is_paired,totp_secret,active FROM users').all();
      assert.equal(u.length, 1);
      assert.equal(u[0].phone, '0612345678');
      assert.equal(u[0].name, 'Test Medewerker');
      assert.equal(u[0].role, 'admin');
      assert.equal(u[0].is_paired, 0);
      assert.equal(u[0].active, 1);
      assert.match(u[0].totp_secret, /^[A-Z2-7]+$/);
    } finally { sqlite.close(); }
  } finally { fs.rmSync(temp, { recursive: true, force: true }); }
});
