import { test } from 'node:test';
import assert from 'node:assert/strict';
import { copyFileSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const original = fileURLToPath(new URL('../scripts/renew-activation.mjs', import.meta.url));

test('lost admin activation: Wrangler receives entire SQL as one argument without shell', { timeout: 30000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), 'rm-activation-win-'));
  try {
    const script = join(root, 'scripts', 'renew-activation.mjs');
    const mock = join(root, 'node_modules', 'wrangler', 'bin', 'wrangler.js');
    mkdirSync(dirname(script), { recursive: true });
    mkdirSync(dirname(mock), { recursive: true });
    copyFileSync(original, script);
    const capture = join(root, 'sql-args.jsonl');
    writeFileSync(mock, String.raw`
const fs = require('node:fs');
const args = process.argv.slice(2);
fs.appendFileSync(process.env.RM_TEST_CAPTURE, JSON.stringify(args) + '\n');
const index = args.indexOf('--command');
if (index < 0 || !args[index + 1]) process.exit(2);
const query = args[index + 1];
let response;
if (query.startsWith('SELECT phone,name,role,is_paired FROM users')) {
  response = [{ success: true, results: [{ phone: '0612345678', name: 'Test Admin', role: 'admin', is_paired: 0 }], meta: { changes: 0 } }];
} else if (query.startsWith('INSERT INTO auth_enrollments')) {
  response = [{ success: true, results: [], meta: { changes: 1 } }];
} else { process.stderr.write('Unexpected SQL'); process.exit(3); }
process.stdout.write(JSON.stringify(response));
`);
    const child = spawn(process.execPath, [script], {
      cwd: root,
      stdio: ['pipe', 'pipe', 'pipe'],
      shell: false,
      env: { ...process.env, RM_TEST_CAPTURE: capture },
    });
    let output = '', errors = '', phoneSent = false, confirmSent = false;
    child.stdout.on('data', chunk => {
      output += chunk.toString();
      if (!phoneSent && output.includes('Telefoonnummer van je bestaande adminaccount')) {
        phoneSent = true;
        child.stdin.write('0612345678\n');
      }
      if (!confirmSent && output.includes('Een NIEUWE activatiecode voor dit account')) {
        confirmSent = true;
        child.stdin.write('ja\n');
      }
    });
    child.stderr.on('data', chunk => { errors += chunk.toString(); });
    const timer = setTimeout(() => child.kill(), 20000);
    const code = await new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('close', resolve);
    });
    clearTimeout(timer);
    assert.equal(code, 0, `Activation recovery failed: ${errors}\n${output}`);
    assert.match(output, /GELUKT! Nieuwe eenmalige activatiecode/);
    const commands = readFileSync(capture, 'utf8').trim().split('\n').map(JSON.parse);
    assert.equal(commands.length, 2);
    for (const args of commands) {
      const idx = args.indexOf('--command');
      assert.notEqual(idx, -1);
      assert.equal(idx, args.length - 2, 'SQL must remain one --command value');
      assert.match(args[idx + 1], /WHERE phone='0612345678'/);
      assert.match(args[idx + 1], / FROM users /);
    }
    assert.match(commands[1].at(-1), /ON CONFLICT\(phone\) DO UPDATE/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});