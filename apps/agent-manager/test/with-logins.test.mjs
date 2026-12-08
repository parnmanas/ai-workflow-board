// `awb-agent-manager with-logins -- <command>`: a running session's env is
// fixed at spawn, so a password-manager login added/edited/revoked later used
// to stay invisible until restart. Pinned here, through the built binary:
//   - the server is asked at run time with the caller's AWB_URL/AWB_API_KEY
//   - inherited PERSONAL_VAULT_* is replaced by the current grants (a revoked
//     login is removed, an edited one updated, a new one added)
//   - only personal logins are touched; other credential env is not injected
//   - values never reach the wrapper's own output
//   - it fails closed (command not run) when the server cannot be asked
//   - the command's exit code is passed through

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test, { after } from 'node:test';

const main = fileURLToPath(new URL('../dist/main.js', import.meta.url));
const KEPT = 'PERSONAL_VAULT_' + 'A'.repeat(32);
const REVOKED = 'PERSONAL_VAULT_' + 'B'.repeat(32);
const ADDED = 'PERSONAL_VAULT_' + 'C'.repeat(32);
const KEY = 'awb_test_host_key';

let reply = { status: 200, body: {} };
const requests = [];
const server = createServer((req, res) => {
  requests.push({ url: req.url, key: req.headers['x-agent-key'] });
  res.writeHead(reply.status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(reply.body));
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const url = `http://127.0.0.1:${server.address().port}`;
const home = await mkdtemp(join(tmpdir(), 'awb-with-logins-'));

after(async () => {
  server.close();
  await rm(home, { recursive: true, force: true });
});

// Minimal env so this test never sees the real session's logins or config.
function baseEnv(extra = {}) {
  const env = { PATH: process.env.PATH, HOME: home, USERPROFILE: home, APPDATA: home, XDG_CONFIG_HOME: home, ...extra };
  if (process.env.SYSTEMROOT) env.SYSTEMROOT = process.env.SYSTEMROOT;
  return env;
}

function run(args, env) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [main, 'with-logins', ...args], { env, windowsHide: true });
    let stdout = '', stderr = '';
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

const PRINT_VAULT = `process.stdout.write(JSON.stringify(Object.fromEntries(Object.entries(process.env).filter(([k]) => k.startsWith('PERSONAL_VAULT_') || k === 'GOOGLE_CLIENT_ID'))))`;

test('runs the command with the logins granted now, not the launch-time ones', async () => {
  requests.length = 0;
  reply = { status: 200, body: { env: {
    [KEPT + '_USERNAME']: 'kept-user', [KEPT + '_PASSWORD']: 'edited-secret',
    [ADDED + '_USERNAME']: 'added-user', [ADDED + '_PASSWORD']: 'added-secret',
    GOOGLE_CLIENT_ID: 'not-a-login',
  }, skipped: [] } };
  const env = baseEnv({
    AWB_URL: url, AWB_API_KEY: KEY,
    [KEPT + '_USERNAME']: 'kept-user', [KEPT + '_PASSWORD']: 'launch-secret',
    [REVOKED + '_USERNAME']: 'revoked-user', [REVOKED + '_PASSWORD']: 'revoked-secret',
  });
  const result = await run(['--', process.execPath, '-e', PRINT_VAULT], env);
  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), {
    [KEPT + '_USERNAME']: 'kept-user', [KEPT + '_PASSWORD']: 'edited-secret',
    [ADDED + '_USERNAME']: 'added-user', [ADDED + '_PASSWORD']: 'added-secret',
  });
  assert.equal(requests.length, 1);
  assert.equal(requests[0].key, KEY);
  const asked = new URL(requests[0].url, url);
  assert.equal(asked.pathname, '/api/agent-manager/agent-env');
  assert.equal(asked.searchParams.has('account_id'), false, 'no account_id: the server uses the key account');
  assert.match(result.stderr, /with-logins: 2 current login\(s\)/);
  for (const secret of ['edited-secret', 'added-secret', 'launch-secret', 'revoked-secret']) {
    assert.ok(!result.stderr.includes(secret), 'wrapper output must not carry login values');
  }
});

test('does not run the command when the server cannot be asked', async () => {
  reply = { status: 403, body: { error: 'denied' } };
  const marker = join(home, 'ran');
  const env = baseEnv({ AWB_URL: url, AWB_API_KEY: KEY, [KEPT + '_PASSWORD']: 'launch-secret' });
  const result = await run(['--', process.execPath, '-e', `require('fs').writeFileSync(${JSON.stringify(marker)}, '1')`], env);
  assert.equal(result.code, 1);
  assert.match(result.stderr, /could not read current logins \(HTTP 403\)\. The command was not run\./);
  assert.equal(existsSync(marker), false);
});

test('passes the exit code through and rejects a missing command', async () => {
  reply = { status: 200, body: { env: {}, skipped: [] } };
  const env = baseEnv({ AWB_URL: url, AWB_API_KEY: KEY });
  assert.equal((await run(['--', process.execPath, '-e', 'process.exit(7)'], env)).code, 7);
  const usage = await run(['--'], env);
  assert.equal(usage.code, 2);
  assert.match(usage.stderr, /Usage: awb-agent-manager with-logins -- <command>/);
});
