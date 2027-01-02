// Personal vault logins are requested per use, through the built binary:
//   with-logins --login <id> -- <command>
//     - asks the server for exactly these logins with the caller's
//       AWB_URL/AWB_API_KEY and its session context, and the reason given
//     - the child gets only the issued logins plus AWB_VAULT_GRANT; inherited
//       PERSONAL_VAULT_* (an older launch-time grant) never reaches it
//     - values never reach the wrapper's own output
//     - fails closed (command not run) when the server refuses or is unreachable
//     - passes the command's exit code through
//   with-logins --login <id> --payment <request id> -- <command>
//     - presents the owner's approval for a card, a bank account or an
//       approve-each-use login; the child gets every field the server issued
//       and AWB_VAULT_PAYMENT, and a refusal says why in words
//   vault-otp --login <id>
//     - run inside that command: presents AWB_VAULT_GRANT, prints only the code
//     - refuses outside a with-logins command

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
const LOGIN = '11111111-2222-4333-8444-555555555555';
const PREFIX = 'PERSONAL_VAULT_' + LOGIN.replaceAll('-', '').toUpperCase();
const STALE = 'PERSONAL_VAULT_' + 'B'.repeat(32);
const KEY = 'awb_test_host_key';
const TOKEN = 'grant-token-fixture-000000000000000';

let replies = {};
const requests = [];
const server = createServer((req, res) => {
  let raw = '';
  req.on('data', (chunk) => { raw += chunk; });
  req.on('end', () => {
    requests.push({ url: req.url, key: req.headers['x-agent-key'], body: raw ? JSON.parse(raw) : null });
    const reply = replies[req.url] ?? { status: 404, body: { error: 'Not Found' } };
    res.writeHead(reply.status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(typeof reply.body === 'function' ? reply.body(JSON.parse(raw)) : reply.body));
  });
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
    const child = spawn(process.execPath, [main, ...args], { env, windowsHide: true });
    let stdout = '', stderr = '';
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

const issued = {
  status: 200,
  body: { env: { [PREFIX + '_USERNAME']: 'issued-user', [PREFIX + '_PASSWORD']: 'issued-secret', GOOGLE_CLIENT_ID: 'not-a-login' },
    token: TOKEN, expires_at: new Date(Date.now() + 60_000).toISOString(), logins: [{ id: LOGIN, otp: true }] },
};

// The child prints which vault values it holds and the code vault-otp gave it.
const CHILD = `
const { execFileSync } = require('node:child_process');
const vault = Object.fromEntries(Object.entries(process.env).filter(([k]) => k.startsWith('PERSONAL_VAULT_') || k === 'GOOGLE_CLIENT_ID' || k === 'AWB_VAULT_GRANT'));
const code = execFileSync(process.execPath, [${JSON.stringify(main)}, 'vault-otp', '--login', ${JSON.stringify(LOGIN)}], { encoding: 'utf8' });
process.stdout.write(JSON.stringify({ vault, code }));
`;

test('requests the named logins when the command runs and hands codes to that command only', async () => {
  requests.length = 0;
  replies = {
    '/api/agent-manager/vault/logins': issued,
    '/api/agent-manager/vault/otp': { status: 200, body: (body) => ({ code: body.token === TOKEN ? '492039' : '000000', expires_at: new Date().toISOString() }) },
  };
  const env = baseEnv({
    AWB_URL: url, AWB_API_KEY: KEY, AWB_SESSION_ID: 'session-fixture', AWB_SESSION_CLI: 'claude',
    [STALE + '_USERNAME']: 'stale-user', [STALE + '_PASSWORD']: 'stale-secret', AWB_VAULT_GRANT: 'inherited-grant',
  });
  const result = await run(['with-logins', '--login', LOGIN, '--reason', 'payment sign-in', '--', process.execPath, '-e', CHILD], env);
  assert.equal(result.code, 0, result.stderr);
  const { vault, code } = JSON.parse(result.stdout);
  assert.deepEqual(vault, { [PREFIX + '_USERNAME']: 'issued-user', [PREFIX + '_PASSWORD']: 'issued-secret', AWB_VAULT_GRANT: TOKEN });
  assert.equal(code, '492039\n');
  const [issue, otp] = requests;
  assert.equal(issue.url, '/api/agent-manager/vault/logins');
  assert.equal(issue.key, KEY);
  assert.deepEqual(issue.body, { logins: [LOGIN], reason: 'payment sign-in', session_id: 'session-fixture', cli: 'claude', command: process.execPath.split(/[\\/]/).pop() });
  assert.equal(otp.url, '/api/agent-manager/vault/otp');
  assert.deepEqual(otp.body, { token: TOKEN, login: LOGIN });
  assert.match(result.stderr, /with-logins: 1 login\(s\) issued and logged; 1 with one-time codes via vault-otp/);
  for (const secret of ['issued-secret', 'stale-secret', TOKEN, '492039']) {
    assert.ok(!result.stderr.includes(secret), 'wrapper output must not carry values');
  }
});

test('does not run the command when the server refuses or cannot be reached', async () => {
  const marker = join(home, 'ran');
  const touch = ['--', process.execPath, '-e', `require('fs').writeFileSync(${JSON.stringify(marker)}, '1')`];
  replies = { '/api/agent-manager/vault/logins': { status: 403, body: { error: 'vault_login_not_granted', denied: [LOGIN] } } };
  const refused = await run(['with-logins', '--login', LOGIN, ...touch], baseEnv({ AWB_URL: url, AWB_API_KEY: KEY }));
  assert.equal(refused.code, 1);
  assert.match(refused.stderr, new RegExp(`not issued \\(HTTP 403 vault_login_not_granted: login\\(s\\) ${LOGIN}\\)\\. The command was not run\\.`));
  replies = {};
  const old = await run(['with-logins', '--login', LOGIN, ...touch], baseEnv({ AWB_URL: url, AWB_API_KEY: KEY }));
  assert.equal(old.code, 1);
  assert.match(old.stderr, /no on-demand vault route/);
  const down = await run(['with-logins', '--login', LOGIN, ...touch], baseEnv({ AWB_URL: 'http://127.0.0.1:9', AWB_API_KEY: KEY }));
  assert.equal(down.code, 1);
  assert.equal(existsSync(marker), false);
});

test('vault-otp works only inside a with-logins command and reports refusals', async () => {
  replies = { '/api/agent-manager/vault/otp': { status: 403, body: { error: 'vault_otp_refused', reason: 'grant_expired' } } };
  const outside = await run(['vault-otp', '--login', LOGIN], baseEnv({ AWB_URL: url, AWB_API_KEY: KEY }));
  assert.equal(outside.code, 1);
  assert.match(outside.stderr, /no AWB_VAULT_GRANT/);
  const expired = await run(['vault-otp', '--login', LOGIN], baseEnv({ AWB_URL: url, AWB_API_KEY: KEY, AWB_VAULT_GRANT: TOKEN }));
  assert.equal(expired.code, 1);
  assert.equal(expired.stdout, '');
  assert.match(expired.stderr, /vault-otp: no code \(HTTP 403 vault_otp_refused: grant_expired\)/);
  assert.equal((await run(['vault-otp'], baseEnv())).code, 2);
});

test('passes the exit code through and needs at least one login and a command', async () => {
  replies = { '/api/agent-manager/vault/logins': issued };
  const env = baseEnv({ AWB_URL: url, AWB_API_KEY: KEY });
  assert.equal((await run(['with-logins', '--login', LOGIN, '--', process.execPath, '-e', 'process.exit(7)'], env)).code, 7);
  for (const args of [['--', process.execPath], ['--login', LOGIN, '--'], ['--login', LOGIN], ['--unknown', 'x', '--', 'node']]) {
    const usage = await run(['with-logins', ...args], env);
    assert.equal(usage.code, 2, args.join(' '));
    assert.match(usage.stderr, /Usage: awb-agent-manager with-logins --login <id>/);
  }
});

test('presents approved payments for a card and explains a refusal', async () => {
  const PAYMENT = '99999999-8888-4777-8666-555555555555';
  const SHOW = `process.stdout.write(JSON.stringify(Object.fromEntries(Object.entries(process.env).filter(([k]) => k.startsWith('PERSONAL_VAULT_') || k.startsWith('AWB_VAULT_')))))`;
  requests.length = 0;
  replies = { '/api/agent-manager/vault/logins': { status: 200, body: {
    env: { [PREFIX + '_CARD_NUMBER']: '4242424242424242', [PREFIX + '_CARD_EXP_MONTH']: '04', [PREFIX + '_CARD_EXP_YEAR']: '2031', [PREFIX + '_CARD_CVC']: '737',
      [PREFIX + '_BILLING_POSTAL']: '10115', 'PERSONAL_VAULT_SHORT_CARD_NUMBER': 'not-a-login' },
    token: TOKEN, expires_at: new Date(Date.now() + 60_000).toISOString(), logins: [{ id: LOGIN }],
  } } };
  const env = baseEnv({ AWB_URL: url, AWB_API_KEY: KEY, AWB_VAULT_PAYMENT: 'inherited-request', [STALE + '_CARD_CVC']: '000' });
  const paid = await run(['with-logins', '--login', LOGIN, '--payment', PAYMENT, '--', process.execPath, '-e', SHOW], env);
  assert.equal(paid.code, 0, paid.stderr);
  assert.deepEqual(requests[0].body, { logins: [LOGIN], payments: [PAYMENT], command: process.execPath.split(/[\\/]/).pop() });
  assert.deepEqual(JSON.parse(paid.stdout), {
    [PREFIX + '_CARD_NUMBER']: '4242424242424242', [PREFIX + '_CARD_EXP_MONTH']: '04', [PREFIX + '_CARD_EXP_YEAR']: '2031', [PREFIX + '_CARD_CVC']: '737',
    [PREFIX + '_BILLING_POSTAL']: '10115', AWB_VAULT_GRANT: TOKEN, AWB_VAULT_PAYMENT: PAYMENT,
  });
  assert.match(paid.stderr, /1 approved payment\(s\) used — report each with `awb-agent-manager vault-pay result/);
  for (const secret of ['4242424242424242', '737', TOKEN]) assert.ok(!paid.stderr.includes(secret), 'wrapper output must not carry values');

  // Without --payment nothing about payments is sent or set.
  replies = { '/api/agent-manager/vault/logins': issued };
  requests.length = 0;
  const plain = await run(['with-logins', '--login', LOGIN, '--', process.execPath, '-e', SHOW], env);
  assert.equal(plain.code, 0, plain.stderr);
  assert.equal('payments' in requests[0].body, false);
  assert.equal('AWB_VAULT_PAYMENT' in JSON.parse(plain.stdout), false);

  const marker = join(home, 'paid');
  const touch = ['--', process.execPath, '-e', `require('fs').writeFileSync(${JSON.stringify(marker)}, '1')`];
  for (const [reason, words] of [
    ['payment_required', /its owner approves each use: ask with `vault-pay request`, then pass --payment <request id>/],
    ['payment_not_approved', /the owner has not approved that payment yet/], ['payment_declined', /the owner declined that payment/],
    ['payment_cancelled', /withdrawn or ended/], ['payment_expired', /ran out of time; ask again/],
    ['payment_used', /already used; one approval releases the values once/],
  ]) {
    replies = { '/api/agent-manager/vault/logins': { status: 403, body: { error: 'vault_login_not_granted', denied: [LOGIN], reasons: { [LOGIN]: reason } } } };
    const refused = await run(['with-logins', '--login', LOGIN, '--payment', PAYMENT, ...touch], env);
    assert.equal(refused.code, 1, reason);
    assert.match(refused.stderr, words);
    assert.match(refused.stderr, /The command was not run\./);
  }
  replies = { '/api/agent-manager/vault/logins': { status: 403, body: { error: 'vault_payment_mismatch', denied: [], reasons: {}, payments: [PAYMENT] } } };
  const stray = await run(['with-logins', '--login', LOGIN, '--payment', PAYMENT, ...touch], env);
  assert.equal(stray.code, 1);
  assert.match(stray.stderr, new RegExp(`vault_payment_mismatch: payment\\(s\\) ${PAYMENT} belong to none of these logins`));
  assert.equal(existsSync(marker), false);
  // A request ID is an ID: anything else is a mistake caught before the server is asked.
  const before = requests.length;
  const typo = await run(['with-logins', '--login', LOGIN, '--payment', 'approved', ...touch], env);
  assert.equal(typo.code, 2);
  assert.equal(requests.length, before);
});
