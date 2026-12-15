import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

// TTN/D1 must retain UTC; only the browser's presentation uses NL local time.
for (const path of ['../public/app.js', '../../dashboard-demo/app.js']) {
  const full = new URL(path, import.meta.url);
  const source = readFileSync(full, 'utf8');
  const start = source.indexOf('function formatDateTime(isoString) {');
  const end = source.indexOf('\nfunction formatHoursAgo(', start);
  assert.ok(start !== -1 && end > start, 'Missing time formatter in ' + path);
  const fn = runInNewContext(source.slice(start, end) + '\nformatDateTime', { Date });
  test(path + ' shows CET during winter and CEST during summer', () => {
    const winter = fn('2026-12-15T22:53:26.418Z');
    assert.match(winter, /23:53/);
    const summer = fn('2026-06-15T22:53:26.418Z');
    assert.match(summer, /00:53/);
    assert.match(summer, /16-06-2026|16\/06\/2026/);
  });
  test(path + ' does not fabricate times for invalid input', () => {
    assert.equal(fn(''), 'Nog geen contact');
    assert.equal(fn('not a timestamp'), 'Onbekend tijdstip');
  });
}
